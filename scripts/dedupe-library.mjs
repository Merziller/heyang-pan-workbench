#!/usr/bin/env node
/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【资料库安全幂等去重合并与 size_bytes=0 回填工具 (scripts/dedupe-library.mjs)】
 * 1. 默认 --dry-run 模式：强制以 SQLite { readOnly: true } 打开数据库，物理上 0 写入，仅输出详细合并计划与零体积回填预览；
 * 2. 显式 --apply 模式（务必在冷备 data/heyang-pan.db 后执行）：
 *    - 在单次 BEGIN IMMEDIATE ... COMMIT 事务内，按「归一化标题 + 规范化分享链/源链并查集」合并重复组；
 *    - 完整保留存活多盘链接、提取码、中文剪贴板口令 (clipboard_token)、标签、别名、大合集内层 subItems 与来源链接集合；
 *    - 自动解析 meta.sizeText 或可选通过免登录测活 (--probe-zero-size) 回填 size_bytes=0 的记录；
 *    - 100% 幂等：重复执行第二次时 mergedGroups=0、deletedDuplicateItems=0。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { nowIso, safeJsonParse } from '../server/db/database.mjs';
import {
  buildShareDedupeKeys,
  canonicalizeShareUrl,
  formatShareBytesHuman,
  probeShareLinkMultiDisk,
} from '../server/cloud/link-checker.mjs';
import { normalizeLibraryTitleForDedupe, normalizeSubItems } from '../server/library/store.mjs';
import { extractSizeFromText, parseSizeTextToBytes } from '../server/relay/search-gateway.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DB_PATH = path.resolve(__dirname, '..', 'data', 'heyang-pan.db');

function normalizeArr(raw) {
  const parsed = typeof raw === 'string' ? safeJsonParse(raw, []) : raw;
  if (!Array.isArray(parsed)) return [];
  return [...new Set(parsed.map((x) => String(x || '').trim()).filter(Boolean))];
}

function normalizeMeta(raw) {
  const parsed = typeof raw === 'string' ? safeJsonParse(raw, {}) : raw;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {};
}

function scoreSurvivorCandidate(item, links = []) {
  const aliveLinks = links.filter(
    (l) => l.share_url && (l.status === 'alive' || l.alive === 1) && !l.is_void
  ).length;
  const nonDeadLinks = links.filter((l) => l.status !== 'dead' && !l.is_void).length;
  const subCount = normalizeSubItems(safeJsonParse(item.sub_items_json, [])).length;
  const size = Math.max(0, Number(item.size_bytes || 0));
  return {
    isNotDemo: item.is_demo ? 0 : 1,
    aliveLinks,
    nonDeadLinks,
    totalLinks: links.length,
    hasSize: size > 0 ? 1 : 0,
    size,
    subCount,
    createdAt: String(item.created_at || '9999'),
  };
}

function compareSurvivors(a, b) {
  if (b.score.isNotDemo !== a.score.isNotDemo) return b.score.isNotDemo - a.score.isNotDemo;
  if (b.score.aliveLinks !== a.score.aliveLinks) return b.score.aliveLinks - a.score.aliveLinks;
  if (b.score.nonDeadLinks !== a.score.nonDeadLinks) return b.score.nonDeadLinks - a.score.nonDeadLinks;
  if (b.score.totalLinks !== a.score.totalLinks) return b.score.totalLinks - a.score.totalLinks;
  if (b.score.hasSize !== a.score.hasSize) return b.score.hasSize - a.score.hasSize;
  if (b.score.size !== a.score.size) return b.score.size - a.score.size;
  if (b.score.subCount !== a.score.subCount) return b.score.subCount - a.score.subCount;
  return a.score.createdAt.localeCompare(b.score.createdAt);
}

/**
 * 在只读或读写 SQLite 实例上规划资料库去重合并与零体积回填方案（纯读取，不改库）
 */
export async function planLibraryDedupe(sqliteDb, { probeZeroSize = false, httpClient = null } = {}) {
  const items = sqliteDb.prepare('SELECT * FROM library_items ORDER BY created_at ASC').all();
  const allLinks = sqliteDb.prepare('SELECT * FROM library_links ORDER BY created_at ASC').all();

  const linksByItem = new Map();
  for (const it of items) linksByItem.set(it.id, []);
  for (const lk of allLinks) {
    if (!linksByItem.has(lk.item_id)) linksByItem.set(lk.item_id, []);
    linksByItem.get(lk.item_id).push(lk);
  }

  // 并查集归并同归一化标题 & 同分享链/同源链的条目
  const parent = new Map(items.map((it) => [it.id, it.id]));
  const find = (x) => {
    let cur = x;
    while (parent.get(cur) !== cur) cur = parent.get(cur);
    let walk = x;
    while (parent.get(walk) !== cur) {
      const nxt = parent.get(walk);
      parent.set(walk, cur);
      walk = nxt;
    }
    return cur;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const firstByTitleKey = new Map();
  const firstByUrlKey = new Map();

  for (const it of items) {
    const tKey = normalizeLibraryTitleForDedupe(it.title);
    if (tKey && tKey.length >= 2) {
      if (firstByTitleKey.has(tKey)) {
        union(firstByTitleKey.get(tKey), it.id);
      } else {
        firstByTitleKey.set(tKey, it.id);
      }
    }

    const meta = normalizeMeta(it.meta_json);
    const candidateUrls = [
      meta.sourceShareUrl,
      ...(Array.isArray(meta.sourceShareUrls) ? meta.sourceShareUrls : []),
      ...(linksByItem.get(it.id) || []).map((l) => l.share_url),
    ]
      .map((u) => String(u || '').trim())
      .filter(Boolean);

    for (const u of candidateUrls) {
      for (const uk of buildShareDedupeKeys(u)) {
        if (firstByUrlKey.has(uk)) {
          union(firstByUrlKey.get(uk), it.id);
        } else {
          firstByUrlKey.set(uk, it.id);
        }
      }
    }
  }

  const components = new Map();
  for (const it of items) {
    const root = find(it.id);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(it);
  }

  const mergeGroups = [];
  const survivorSizeMap = new Map();

  for (const group of components.values()) {
    const scored = group.map((it) => ({
      item: it,
      links: linksByItem.get(it.id) || [],
      score: scoreSurvivorCandidate(it, linksByItem.get(it.id) || []),
    }));
    scored.sort(compareSurvivors);
    const primary = scored[0];
    const duplicates = scored.slice(1);

    let maxSizeBytes = Math.max(...scored.map((s) => Math.max(0, Number(s.item.size_bytes || 0))));
    const maxFileCount = Math.max(...scored.map((s) => Math.max(0, Number(s.item.file_count || 0))));

    // 离线尝试从 meta.sizeText / title / summary 推断体积
    if (maxSizeBytes <= 0) {
      for (const s of scored) {
        const m = normalizeMeta(s.item.meta_json);
        if (m.sizeText) {
          const parsed = parseSizeTextToBytes(String(m.sizeText));
          if (parsed.sizeBytes > 0) {
            maxSizeBytes = parsed.sizeBytes;
            break;
          }
        }
        const inferred = extractSizeFromText(`${s.item.title || ''} ${s.item.summary || ''}`);
        if (inferred.sizeBytes > 0) {
          maxSizeBytes = inferred.sizeBytes;
          break;
        }
      }
    }

    survivorSizeMap.set(primary.item.id, {
      item: primary.item,
      allScored: scored,
      maxSizeBytes,
      maxFileCount,
    });

    if (duplicates.length > 0) {
      const mergedTags = [...new Set(scored.flatMap((s) => normalizeArr(s.item.tags_json)))];
      const mergedAliases = [
        ...new Set([
          ...scored.flatMap((s) => normalizeArr(s.item.aliases_json)),
          ...duplicates
            .map((d) => String(d.item.title || '').trim())
            .filter((t) => t && t !== primary.item.title),
        ]),
      ];
      const mergedSubItems = normalizeSubItems(
        scored.flatMap((s) => normalizeSubItems(safeJsonParse(s.item.sub_items_json, [])))
      );
      const bestSummary =
        scored
          .map((s) => String(s.item.summary || '').trim())
          .filter(Boolean)
          .sort((a, b) => b.length - a.length)[0] || '';

      const mergedMeta = {};
      const srcUrls = [];
      for (const s of [...scored].reverse()) {
        const m = normalizeMeta(s.item.meta_json);
        if (m.sourceShareUrl) srcUrls.push(canonicalizeShareUrl(m.sourceShareUrl));
        if (Array.isArray(m.sourceShareUrls)) {
          srcUrls.push(...m.sourceShareUrls.map((u) => canonicalizeShareUrl(u)));
        }
        Object.assign(mergedMeta, m);
      }
      const uniqueSrcUrls = [...new Set(srcUrls.filter(Boolean))];
      if (uniqueSrcUrls.length > 0) {
        mergedMeta.sourceShareUrls = uniqueSrcUrls;
        if (!mergedMeta.sourceShareUrl) mergedMeta.sourceShareUrl = uniqueSrcUrls[0];
      }
      if (mergedSubItems.length > 0) mergedMeta.collectionCount = mergedSubItems.length;

      // 合并链接（按分享码/规范化 URL 去重，补全缺失提取码、clipboard_token 与 remote_path）
      const allGroupLinks = scored.flatMap((s) => s.links);
      const keptLinks = [];
      const seenUrlKeyToLink = new Map();
      const savedNoShareByProv = new Map();

      for (const lk of allGroupLinks) {
        const shareUrl = lk.share_url ? canonicalizeShareUrl(lk.share_url) : '';
        if (shareUrl) {
          const keys = buildShareDedupeKeys(shareUrl);
          const hitExisting = keys.map((k) => seenUrlKeyToLink.get(k)).find(Boolean);
          if (hitExisting) {
            if (!hitExisting.passcode && lk.passcode) hitExisting.passcode = lk.passcode;
            if (!hitExisting.clipboard_token && lk.clipboard_token) hitExisting.clipboard_token = lk.clipboard_token;
            if (!hitExisting.remote_path && lk.remote_path) hitExisting.remote_path = lk.remote_path;
            if ((hitExisting.status === 'unknown' || hitExisting.status === 'dead') && lk.status === 'alive') {
              hitExisting.status = lk.status;
              hitExisting.alive = lk.alive;
              hitExisting.is_void = 0;
            }
          } else {
            const copy = { ...lk, share_url: shareUrl };
            keptLinks.push(copy);
            for (const k of keys) seenUrlKeyToLink.set(k, copy);
          }
        } else if (lk.status === 'saved_no_share') {
          if (!savedNoShareByProv.has(lk.provider)) {
            const copy = { ...lk };
            savedNoShareByProv.set(lk.provider, copy);
            keptLinks.push(copy);
          }
        }
      }

      // 若同一网盘已有存活公开链，剔除同盘冗余 saved_no_share 占位行
      const providersWithPublicUrl = new Set(
        keptLinks.filter((l) => l.share_url && l.status !== 'dead' && !l.is_void).map((l) => l.provider)
      );
      const finalLinks = keptLinks.filter(
        (l) => !(l.status === 'saved_no_share' && !l.share_url && providersWithPublicUrl.has(l.provider))
      );

      const backedUpRow = scored.find((s) => s.item.google_backup_status === 'backed_up');
      const localPathRow = scored.find((s) => String(s.item.local_path || '').trim());

      mergeGroups.push({
        normalizedKey: normalizeLibraryTitleForDedupe(primary.item.title),
        survivorId: primary.item.id,
        survivorTitle: primary.item.title,
        duplicateIds: duplicates.map((d) => d.item.id),
        duplicateTitles: duplicates.map((d) => d.item.title),
        totalRowsInGroup: scored.length,
        beforeLinkCount: allGroupLinks.length,
        afterLinkCount: finalLinks.length,
        mergedPatch: {
          tags: mergedTags,
          aliases: mergedAliases,
          subItems: mergedSubItems,
          summary: bestSummary,
          sizeBytes: maxSizeBytes,
          fileCount: maxFileCount,
          meta: mergedMeta,
          googleBackupStatus: backedUpRow ? 'backed_up' : primary.item.google_backup_status,
          googleBackupPath: backedUpRow ? backedUpRow.item.google_backup_path : primary.item.google_backup_path,
          localPath: localPathRow ? localPathRow.item.local_path : primary.item.local_path,
          finalLinks,
        },
      });
    }
  }

  // 回填 size_bytes = 0（支持离线 meta.sizeText 解析 + 可选在线免登录测活探测）
  const sizeBackfills = [];
  for (const [survivorId, info] of survivorSizeMap.entries()) {
    const mergeEntry = mergeGroups.find((g) => g.survivorId === survivorId);
    const currentDbSize = Math.max(0, Number(info.item.size_bytes || 0));
    let nextSize = mergeEntry ? mergeEntry.mergedPatch.sizeBytes : info.maxSizeBytes;
    let nextFileCount = mergeEntry ? mergeEntry.mergedPatch.fileCount : info.maxFileCount;
    let source = nextSize > currentDbSize ? 'merged_or_offline_meta' : '';

    if (nextSize <= 0 && probeZeroSize) {
      const candidateLinks = mergeEntry
        ? mergeEntry.mergedPatch.finalLinks
        : info.allScored.flatMap((s) => s.links);
      for (const lk of candidateLinks) {
        if (!lk.share_url || lk.status === 'dead' || lk.is_void) continue;
        const probed = await probeShareLinkMultiDisk(lk.share_url, {
          passcode: lk.passcode || '',
          httpClient,
          timeoutMs: 6000,
        }).catch(() => null);
        if (probed && Number(probed.sizeBytes || 0) > 0) {
          nextSize = Number(probed.sizeBytes);
          nextFileCount = Math.max(nextFileCount, Number(probed.fileCount || 0));
          source = `live_probe:${lk.provider}`;
          if (mergeEntry) {
            mergeEntry.mergedPatch.sizeBytes = nextSize;
            mergeEntry.mergedPatch.fileCount = nextFileCount;
            mergeEntry.mergedPatch.meta.sizeText = formatShareBytesHuman(nextSize);
          }
          break;
        }
      }
    }

    if (nextSize > 0 && currentDbSize <= 0) {
      sizeBackfills.push({
        itemId: survivorId,
        title: info.item.title,
        beforeSizeBytes: currentDbSize,
        afterSizeBytes: nextSize,
        afterSizeText: formatShareBytesHuman(nextSize),
        afterFileCount: nextFileCount,
        source: source || 'backfill',
      });
    }
  }

  const deletedDuplicateItems = mergeGroups.reduce((sum, g) => sum + g.duplicateIds.length, 0);
  return {
    totalItemsBefore: items.length,
    totalItemsAfter: items.length - deletedDuplicateItems,
    totalLinksBefore: allLinks.length,
    mergedGroupsCount: mergeGroups.length,
    deletedDuplicateItems,
    sizeBackfillCount: sizeBackfills.length,
    mergeGroups: mergeGroups.map(({ mergedPatch, ...summary }) => ({
      ...summary,
      afterSizeBytes: mergedPatch.sizeBytes,
      afterTagsCount: mergedPatch.tags.length,
      _patch: mergedPatch,
    })),
    sizeBackfills,
  };
}

/**
 * 执行资料库去重合并（dryRun=true 时严格以 readOnly 打开 SQLite，零写入风险）
 */
export async function runLibraryDedupeOnFile(
  dbPath = DEFAULT_DB_PATH,
  { dryRun = true, probeZeroSize = false, httpClient = null } = {}
) {
  const resolvedPath = path.resolve(dbPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`目标 SQLite 数据库文件不存在: ${resolvedPath}`);
  }

  const sqliteDb = new DatabaseSync(resolvedPath, dryRun ? { readOnly: true } : {});
  try {
    if (!dryRun) {
      sqliteDb.exec('PRAGMA foreign_keys = ON;');
      sqliteDb.exec('PRAGMA busy_timeout = 5000;');
      // 确保老库具备 clipboard_token / sub_items_json / meta_json 列
      const itemCols = sqliteDb.prepare('PRAGMA table_info(library_items)').all();
      if (!itemCols.some((c) => c.name === 'sub_items_json')) {
        sqliteDb.exec("ALTER TABLE library_items ADD COLUMN sub_items_json TEXT NOT NULL DEFAULT '[]';");
      }
      if (!itemCols.some((c) => c.name === 'meta_json')) {
        sqliteDb.exec("ALTER TABLE library_items ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}';");
      }
      const linkCols = sqliteDb.prepare('PRAGMA table_info(library_links)').all();
      if (!linkCols.some((c) => c.name === 'clipboard_token')) {
        sqliteDb.exec("ALTER TABLE library_links ADD COLUMN clipboard_token TEXT NOT NULL DEFAULT '';");
      }
    }

    const plan = await planLibraryDedupe(sqliteDb, { probeZeroSize, httpClient });
    if (dryRun) {
      return {
        ok: true,
        mode: 'dry-run',
        readOnlyVerified: true,
        dbPath: resolvedPath,
        ...plan,
        mergeGroups: plan.mergeGroups.map(({ _patch, ...rest }) => rest),
      };
    }

    const ts = nowIso();
    sqliteDb.exec('BEGIN IMMEDIATE;');
    try {
      const updateItemStmt = sqliteDb.prepare(`
        UPDATE library_items
        SET aliases_json = ?, tags_json = ?, summary = ?, local_path = ?,
            size_bytes = ?, file_count = ?, sub_items_json = ?, meta_json = ?,
            google_backup_status = ?, google_backup_path = ?, updated_at = ?
        WHERE id = ?
      `);
      const deleteLinksForItemStmt = sqliteDb.prepare('DELETE FROM library_links WHERE item_id = ?');
      const insertLinkStmt = sqliteDb.prepare(`
        INSERT INTO library_links (
          id, item_id, provider, share_url, passcode, clipboard_token, account_id,
          status, alive, is_void, http_status, last_reason, remote_path,
          last_checked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const deleteItemStmt = sqliteDb.prepare('DELETE FROM library_items WHERE id = ?');
      const hasAutopostTasks = Boolean(
        sqliteDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='autopost_tasks'")
          .get()
      );
      const updateAutopostLastItemStmt = hasAutopostTasks
        ? sqliteDb.prepare('UPDATE autopost_tasks SET last_item_id = ? WHERE last_item_id = ?')
        : null;

      for (const grp of plan.mergeGroups) {
        const p = grp._patch;
        if (p.sizeBytes > 0 && !p.meta.sizeText) {
          p.meta.sizeText = formatShareBytesHuman(p.sizeBytes);
        }
        updateItemStmt.run(
          JSON.stringify(p.aliases),
          JSON.stringify(p.tags),
          p.summary,
          p.localPath || '',
          p.sizeBytes,
          p.fileCount,
          JSON.stringify(p.subItems),
          JSON.stringify(p.meta),
          p.googleBackupStatus || 'none',
          p.googleBackupPath || '',
          ts,
          grp.survivorId
        );

        for (const dupId of grp.duplicateIds) {
          if (updateAutopostLastItemStmt) {
            updateAutopostLastItemStmt.run(grp.survivorId, dupId);
          }
          deleteLinksForItemStmt.run(dupId);
          deleteItemStmt.run(dupId);
        }

        deleteLinksForItemStmt.run(grp.survivorId);
        for (const lk of p.finalLinks) {
          insertLinkStmt.run(
            lk.id,
            grp.survivorId,
            lk.provider || 'unknown',
            lk.share_url || '',
            lk.passcode || '',
            lk.clipboard_token || '',
            lk.account_id || '',
            lk.status || 'unknown',
            lk.alive ?? null,
            lk.is_void ? 1 : 0,
            Number(lk.http_status || 0),
            lk.last_reason || '',
            lk.remote_path || '',
            lk.last_checked_at || null,
            lk.created_at || ts,
            ts
          );
        }
      }

      // 独立回填非重复组的 size_bytes = 0 条目
      const mergedSurvivorIds = new Set(plan.mergeGroups.map((g) => g.survivorId));
      for (const bf of plan.sizeBackfills) {
        if (mergedSurvivorIds.has(bf.itemId)) continue;
        const row = sqliteDb.prepare('SELECT meta_json FROM library_items WHERE id = ?').get(bf.itemId);
        if (!row) continue;
        const m = normalizeMeta(row.meta_json);
        m.sizeText = bf.afterSizeText;
        sqliteDb
          .prepare(
            'UPDATE library_items SET size_bytes = ?, file_count = MAX(file_count, ?), meta_json = ?, updated_at = ? WHERE id = ?'
          )
          .run(bf.afterSizeBytes, bf.afterFileCount, JSON.stringify(m), ts, bf.itemId);
      }

      sqliteDb.exec('COMMIT;');
    } catch (txErr) {
      try {
        sqliteDb.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw txErr;
    }

    const totalLinksAfter = Number(sqliteDb.prepare('SELECT COUNT(*) AS c FROM library_links').get()?.c || 0);
    return {
      ok: true,
      mode: 'apply',
      dbPath: resolvedPath,
      ...plan,
      totalLinksAfter,
      mergeGroups: plan.mergeGroups.map(({ _patch, ...rest }) => rest),
    };
  } finally {
    sqliteDb.close();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const applyMode = args.includes('--apply');
  const dryRun = !applyMode;
  const probeZeroSize = args.includes('--no-probe')
    ? false
    : applyMode || args.includes('--probe-zero-size') || args.includes('--probe');
  let dbPath = DEFAULT_DB_PATH;
  const dbFlagIdx = args.indexOf('--db');
  if (dbFlagIdx >= 0 && args[dbFlagIdx + 1]) {
    dbPath = path.resolve(args[dbFlagIdx + 1]);
  }

  const report = await runLibraryDedupeOnFile(dbPath, { dryRun, probeZeroSize });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error('[dedupe-library] 执行失败:', err?.message || err);
    process.exitCode = 1;
  });
}
