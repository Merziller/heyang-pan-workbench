/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【SyncPan 风格多盘资料库与分发引擎 (server/library/store.mjs)】
 * 1. 多盘链接聚合、自定义分类、别名/标签/关键词全文检索；
 * 2. 支持纯文本链接混排、CSV、JSON 批量自动识别导入与多格式导出；
 * 3. 一键全库测活、死链补链（优先本机源文件/存活网盘通过号池补链）；
 * 4. 一键生成多盘推广文案（简洁版/公众号版/社群版）；
 * 5. OPC Archive Handoff Manifest v1 生成与可选推送（仅公开合规商业库，绝不触碰私密隔离舱）。
 */
import fs from 'node:fs';
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';
import { batchProbeShareLinks, detectNetdiskProvider, extractLinksFromText } from '../cloud/link-checker.mjs';
import { getProviderMeta } from '../cloud/registry.mjs';
import { defaultHttpClient, readHttpResponse } from '../cloud/base.mjs';
import { inferResourceCategory } from '../relay/search-gateway.mjs';

function normalizeStringArray(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map((s) => String(s || '').trim()).filter(Boolean))];
  if (typeof raw === 'string' && raw.trim()) {
    return [...new Set(raw.split(/[,，;\n]+/).map((s) => s.trim()).filter(Boolean))];
  }
  return [];
}

function parseSimpleCsv(csvText) {
  const lines = String(csvText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const splitRow = (line) => {
    const cols = [];
    let curr = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"' && line[i + 1] === '"') {
        curr += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        cols.push(curr.trim());
        curr = '';
      } else {
        curr += ch;
      }
    }
    cols.push(curr.trim());
    return cols;
  };

  const first = splitRow(lines[0]).map((h) => h.toLowerCase());
  const hasHeader = first.some((h) => ['title', 'name', 'url', 'share_url', 'shareurl', '标题', '链接'].includes(h));
  const startIdx = hasHeader ? 1 : 0;
  const headers = hasHeader ? first : ['title', 'url', 'passcode', 'category', 'aliases'];

  const rows = [];
  for (let i = startIdx; i < lines.length; i++) {
    const cols = splitRow(lines[i]);
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] || '';
    });
    rows.push(obj);
  }
  return rows;
}

export class LibraryStore {
  constructor({ db, vault, pool, httpClient = null, eventBus = null } = {}) {
    this.db = db;
    this.vault = vault;
    this.pool = pool;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this.eventBus = eventBus;
  }

  _serializeLink(row) {
    return {
      id: row.id,
      itemId: row.item_id,
      provider: row.provider,
      providerName: getProviderMeta(row.provider)?.name || row.provider,
      shareUrl: row.share_url,
      passcode: row.passcode || '',
      accountId: row.account_id || '',
      status: row.status || 'unknown',
      alive: row.alive === null || row.alive === undefined ? null : Boolean(row.alive),
      isVoid: Boolean(row.is_void),
      httpStatus: Number(row.http_status || 0),
      lastReason: row.last_reason || '',
      lastCheckedAt: row.last_checked_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  _hydrateItems(itemRows) {
    if (!itemRows.length) return [];
    const ids = itemRows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(',');
    const linkRows = this.db.db
      .prepare(`SELECT * FROM library_links WHERE item_id IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...ids);

    const linksByItem = new Map();
    for (const lr of linkRows) {
      if (!linksByItem.has(lr.item_id)) linksByItem.set(lr.item_id, []);
      linksByItem.get(lr.item_id).push(this._serializeLink(lr));
    }

    return itemRows.map((row) => {
      const links = linksByItem.get(row.id) || [];
      const deadCount = links.filter((l) => l.status === 'dead' || l.isVoid).length;
      const aliveCount = links.filter((l) => l.status === 'alive' || l.status === 'needs_pwd' || l.alive === true).length;
      const healthStatus =
        links.length === 0
          ? 'no_links'
          : deadCount === 0 && aliveCount > 0
            ? 'healthy'
            : deadCount > 0 && aliveCount > 0
              ? 'degraded'
              : deadCount > 0
                ? 'dead'
                : 'unchecked';

      return {
        id: row.id,
        title: row.title,
        aliases: safeJsonParse(row.aliases_json, []),
        category: row.category || 'other',
        tags: safeJsonParse(row.tags_json, []),
        summary: row.summary || '',
        sourceType: row.source_type || 'manual',
        localPath: row.local_path || '',
        sizeBytes: Number(row.size_bytes || 0),
        fileCount: Number(row.file_count || 0),
        googleBackupStatus: row.google_backup_status || 'none',
        googleBackupPath: row.google_backup_path || '',
        opcHandoffStatus: row.opc_handoff_status || 'none',
        opcHandoffAt: row.opc_handoff_at || null,
        isDemo: Boolean(row.is_demo),
        links,
        healthStatus,
        deadLinkCount: deadCount,
        aliveLinkCount: aliveCount,
        providers: [...new Set(links.map((l) => l.provider))],
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
  }

  getItem(id) {
    const row = this.db.db.prepare('SELECT * FROM library_items WHERE id = ?').get(String(id || '').trim());
    if (!row) return null;
    return this._hydrateItems([row])[0];
  }

  listItems({ query = '', category = 'all', provider = '', health = '', limit = 100 } = {}) {
    let sql = 'SELECT * FROM library_items WHERE 1=1';
    const params = [];
    if (category && category !== 'all') {
      sql += ' AND category = ?';
      params.push(String(category).trim().toLowerCase());
    }
    sql += ' ORDER BY updated_at DESC LIMIT ?';
    params.push(Math.max(1, Math.min(500, Number(limit || 100))));

    const rows = this.db.db.prepare(sql).all(...params);
    let items = this._hydrateItems(rows);

    const kw = String(query || '').trim().toLowerCase();
    if (kw) {
      items = items.filter((it) => {
        const hay = [it.title, it.summary, it.category, ...it.aliases, ...it.tags, ...it.links.map((l) => l.shareUrl)]
          .join(' ')
          .toLowerCase();
        return hay.includes(kw);
      });
    }
    if (provider) {
      const pLower = String(provider).trim().toLowerCase();
      items = items.filter((it) => it.providers.includes(pLower));
    }
    if (health && health !== 'all') {
      items = items.filter((it) => it.healthStatus === health);
    }

    const categories = {};
    for (const it of items) {
      categories[it.category] = (categories[it.category] || 0) + 1;
    }

    return {
      items,
      total: items.length,
      categories,
      deadItemsCount: items.filter((i) => i.deadLinkCount > 0).length,
    };
  }

  createItem(input = {}) {
    const title = String(input.title || '').trim();
    if (!title) throw new Error('资料标题 (title) 不能为空');

    const id = createId('lib');
    const ts = nowIso();
    const category = inferResourceCategory(title, input.category || '');
    const aliases = normalizeStringArray(input.aliases);
    const tags = normalizeStringArray(input.tags);

    this.db.db
      .prepare(
        `INSERT INTO library_items (
          id, title, aliases_json, category, tags_json, summary, source_type, local_path,
          size_bytes, file_count, google_backup_status, google_backup_path, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        title,
        JSON.stringify(aliases),
        category,
        JSON.stringify(tags),
        String(input.summary || '').trim(),
        String(input.sourceType || 'manual').trim(),
        String(input.localPath || '').trim(),
        Math.max(0, Number(input.sizeBytes || 0)),
        Math.max(0, Number(input.fileCount || 0)),
        String(input.googleBackupStatus || 'none').trim(),
        String(input.googleBackupPath || '').trim(),
        input.isDemo ? 1 : 0,
        ts,
        ts
      );

    const links = Array.isArray(input.links) ? input.links : [];
    for (const link of links) {
      this.addLinkToItem(id, link);
    }

    this.db.logAudit({ actor: 'user', action: 'library.item.create', target: id, detail: { title, category } });
    return this.getItem(id);
  }

  addLinkToItem(itemId, link = {}) {
    const shareUrl = String(link.shareUrl || link.share_url || link.url || '').trim();
    if (!shareUrl) return null;
    const provider = String(link.provider || detectNetdiskProvider(shareUrl)).trim().toLowerCase();
    const existing = this.db.db
      .prepare('SELECT id FROM library_links WHERE item_id = ? AND share_url = ?')
      .get(itemId, shareUrl);
    if (existing) return existing.id;

    const id = createId('lnk');
    const ts = nowIso();
    this.db.db
      .prepare(
        `INSERT INTO library_links (
          id, item_id, provider, share_url, passcode, account_id, status, alive, is_void, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        itemId,
        provider,
        shareUrl,
        String(link.passcode || link.pwd || '').trim(),
        String(link.accountId || link.account_id || '').trim(),
        String(link.status || 'unknown'),
        link.alive === undefined || link.alive === null ? null : link.alive ? 1 : 0,
        link.isVoid ? 1 : 0,
        ts,
        ts
      );
    return id;
  }

  updateItem(id, patch = {}) {
    const existing = this.db.db.prepare('SELECT * FROM library_items WHERE id = ?').get(id);
    if (!existing) return null;

    const nextTitle = patch.title !== undefined ? String(patch.title).trim() || existing.title : existing.title;
    const nextAliases = patch.aliases !== undefined ? JSON.stringify(normalizeStringArray(patch.aliases)) : existing.aliases_json;
    const nextCategory = patch.category !== undefined ? inferResourceCategory(nextTitle, patch.category) : existing.category;
    const nextTags = patch.tags !== undefined ? JSON.stringify(normalizeStringArray(patch.tags)) : existing.tags_json;
    const nextSummary = patch.summary !== undefined ? String(patch.summary).trim() : existing.summary;
    const nextLocalPath = patch.localPath !== undefined ? String(patch.localPath).trim() : existing.local_path;
    const nextGoogleStatus = patch.googleBackupStatus !== undefined ? String(patch.googleBackupStatus) : existing.google_backup_status;
    const nextGooglePath = patch.googleBackupPath !== undefined ? String(patch.googleBackupPath) : existing.google_backup_path;

    this.db.db
      .prepare(
        `UPDATE library_items
         SET title = ?, aliases_json = ?, category = ?, tags_json = ?, summary = ?,
             local_path = ?, google_backup_status = ?, google_backup_path = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nextTitle, nextAliases, nextCategory, nextTags, nextSummary, nextLocalPath, nextGoogleStatus, nextGooglePath, nowIso(), id);

    if (Array.isArray(patch.links)) {
      this.db.db.prepare('DELETE FROM library_links WHERE item_id = ?').run(id);
      for (const l of patch.links) this.addLinkToItem(id, l);
    } else if (Array.isArray(patch.addLinks)) {
      for (const l of patch.addLinks) this.addLinkToItem(id, l);
    }

    return this.getItem(id);
  }

  deleteItem(id) {
    const existing = this.db.db.prepare('SELECT id FROM library_items WHERE id = ?').get(id);
    if (!existing) return false;
    this.db.db.prepare('DELETE FROM library_items WHERE id = ?').run(id);
    this.db.logAudit({ actor: 'user', action: 'library.item.delete', target: id });
    return true;
  }

  /** 批量导入（自动识别纯文本链接混排 / CSV / JSON） */
  importBatch({ format = 'auto', content = '', items = null, defaultCategory = '' } = {}) {
    const imported = [];
    let parsedRecords = [];

    if (Array.isArray(items)) {
      parsedRecords = items;
    } else {
      const raw = String(content || '').trim();
      if (!raw) return { ok: false, importedCount: 0, items: [], message: '导入内容不能为空' };

      const fmt = String(format || 'auto').toLowerCase();
      if (fmt === 'json' || (fmt === 'auto' && (raw.startsWith('[') || raw.startsWith('{')))) {
        const obj = JSON.parse(raw);
        parsedRecords = Array.isArray(obj) ? obj : Array.isArray(obj.items) ? obj.items : [obj];
      } else if (fmt === 'csv' || (fmt === 'auto' && raw.includes(',') && raw.split(/\r?\n/).length >= 2 && /https?:\/\//i.test(raw) && !raw.includes('链接：'))) {
        const rows = parseSimpleCsv(raw);
        parsedRecords = rows
          .map((r) => ({
            title: r.title || r.name || r['标题'] || '未命名导入资料',
            category: r.category || r['分类'] || defaultCategory,
            aliases: normalizeStringArray(r.aliases || r['别名'] || ''),
            tags: normalizeStringArray(r.tags || r['标签'] || ''),
            links: (r.url || r.share_url || r.shareurl || r['链接'])
              ? [{ shareUrl: r.url || r.share_url || r.shareurl || r['链接'], passcode: r.passcode || r.pwd || r['提取码'] || '' }]
              : [],
          }))
          .filter((r) => r.links.length > 0 || r.title !== '未命名导入资料');
      } else {
        // 混排纯文本自动按标题归组多盘链接
        const extracted = extractLinksFromText(raw);
        const grouped = new Map();
        for (const ext of extracted) {
          const key = ext.inferredTitle || `资料_${ext.provider}_${grouped.size + 1}`;
          if (!grouped.has(key)) {
            grouped.set(key, { title: key, category: defaultCategory, links: [] });
          }
          grouped.get(key).links.push({
            provider: ext.provider,
            shareUrl: ext.shareUrl,
            passcode: ext.passcode,
          });
        }
        parsedRecords = [...grouped.values()];
      }
    }

    for (const rec of parsedRecords) {
      const title = String(rec.title || rec.name || '').trim();
      const rawLinks = Array.isArray(rec.links)
        ? rec.links
        : rec.shareUrl || rec.url
          ? [{ shareUrl: rec.shareUrl || rec.url, passcode: rec.passcode || rec.pwd || '', provider: rec.provider || '' }]
          : [];
      if (!title && rawLinks.length === 0) continue;

      const created = this.createItem({
        title: title || `未命名资料_${Date.now().toString(36)}`,
        aliases: rec.aliases || [],
        category: rec.category || defaultCategory || '',
        tags: rec.tags || [],
        summary: rec.summary || '',
        sourceType: 'import',
        links: rawLinks,
      });
      imported.push(created);
    }

    return { ok: true, importedCount: imported.length, items: imported };
  }

  /** 导出资料库（json / syncpan / csv / markdown） */
  exportLibrary({ format = 'json', ids = [] } = {}) {
    let items = this.listItems({ limit: 500 }).items;
    if (Array.isArray(ids) && ids.length > 0) {
      const allow = new Set(ids);
      items = items.filter((i) => allow.has(i.id));
    }

    const fmt = String(format || 'json').toLowerCase();
    if (fmt === 'syncpan') {
      return {
        ok: true,
        format: 'syncpan',
        contentType: 'application/json; charset=utf-8',
        data: {
          schema: 'heyang-syncpan-library/v1',
          exportedAt: nowIso(),
          total: items.length,
          items: items.map((it) => ({
            id: it.id,
            title: it.title,
            aliases: it.aliases,
            category: it.category,
            tags: it.tags,
            summary: it.summary,
            googleBackupStatus: it.googleBackupStatus,
            links: it.links.map((l) => ({
              provider: l.provider,
              shareUrl: l.shareUrl,
              passcode: l.passcode,
              status: l.status,
            })),
          })),
        },
      };
    }

    if (fmt === 'csv') {
      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = ['title,category,provider,share_url,passcode,status,aliases'];
      for (const it of items) {
        if (it.links.length === 0) {
          lines.push([it.title, it.category, '', '', '', it.healthStatus, it.aliases.join('|')].map(esc).join(','));
        } else {
          for (const l of it.links) {
            lines.push([it.title, it.category, l.provider, l.shareUrl, l.passcode, l.status, it.aliases.join('|')].map(esc).join(','));
          }
        }
      }
      return { ok: true, format: 'csv', contentType: 'text/csv; charset=utf-8', content: lines.join('\n'), total: items.length };
    }

    if (fmt === 'markdown') {
      const md = this.generatePromoCopy({ itemIds: items.map((i) => i.id), style: 'clean' }).text;
      return { ok: true, format: 'markdown', contentType: 'text/markdown; charset=utf-8', content: md, total: items.length };
    }

    return { ok: true, format: 'json', contentType: 'application/json; charset=utf-8', data: { exportedAt: nowIso(), total: items.length, items } };
  }

  /** 一键批量测活全库或指定资料的所有网盘链接 */
  async checkAllLinks({ itemIds = [], concurrency = 5 } = {}) {
    let rows;
    if (Array.isArray(itemIds) && itemIds.length > 0) {
      const placeholders = itemIds.map(() => '?').join(',');
      rows = this.db.db.prepare(`SELECT * FROM library_links WHERE item_id IN (${placeholders})`).all(...itemIds);
    } else {
      rows = this.db.db.prepare('SELECT * FROM library_links').all();
    }

    if (rows.length === 0) {
      return { ok: true, checkedCount: 0, aliveCount: 0, deadCount: 0, unknownCount: 0, results: [] };
    }

    const probes = await batchProbeShareLinks(
      rows.map((r) => ({ shareUrl: r.share_url, passcode: r.passcode })),
      { concurrency, httpClient: this.httpClient }
    );

    const ts = nowIso();
    const updateStmt = this.db.db.prepare(
      `UPDATE library_links
       SET status = ?, alive = ?, is_void = ?, http_status = ?, last_reason = ?, last_checked_at = ?, updated_at = ?
       WHERE id = ?`
    );

    let aliveCount = 0;
    let deadCount = 0;
    let unknownCount = 0;
    const results = [];

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const p = probes[i] || { status: 'unknown', alive: null, is_void: false, http_status: 0, reason: 'probe_empty' };
      const aliveVal = p.alive === null || p.alive === undefined ? null : p.alive ? 1 : 0;
      updateStmt.run(p.status, aliveVal, p.is_void ? 1 : 0, Number(p.http_status || 0), String(p.reason || ''), ts, ts, r.id);

      if (p.status === 'alive' || p.status === 'needs_pwd') aliveCount++;
      else if (p.status === 'dead') deadCount++;
      else unknownCount++;

      results.push({ linkId: r.id, itemId: r.item_id, provider: r.provider, shareUrl: r.share_url, ...p });
    }

    if (this.eventBus) {
      this.eventBus.emit('topology.pulse', {
        type: 'library_health_checked',
        checkedCount: rows.length,
        aliveCount,
        deadCount,
        unknownCount,
      });
    }

    return { ok: true, checkedCount: rows.length, aliveCount, deadCount, unknownCount, results };
  }

  /**
   * 死链补链：
   * 1. 若存在本地源文件，优先通过号池直传并生成新分享链；
   * 2. 若存在同盘或其他存活链接，尝试对缺失/死链网盘进行号池转存补链；
   * 3. 均不可行时返回清晰缺失诊断，绝不伪造补链成功。
   */
  async healItem(id, { targetProviders = [] } = {}) {
    const item = this.getItem(id);
    if (!item) return { ok: false, code: 'ITEM_NOT_FOUND', message: '资料不存在' };

    const deadLinks = item.links.filter((l) => l.status === 'dead' || l.isVoid);
    const providersToHeal =
      Array.isArray(targetProviders) && targetProviders.length > 0
        ? targetProviders.map((p) => String(p).toLowerCase())
        : [...new Set(deadLinks.map((l) => l.provider))];

    if (providersToHeal.length === 0) {
      return { ok: true, healedCount: 0, message: '该资料当前无已标记失效的死链，无需补链', item };
    }

    const healed = [];
    const failed = [];

    for (const provider of providersToHeal) {
      if (item.localPath && fs.existsSync(item.localPath)) {
        const up = await this.pool.uploadLocalFile({
          localPath: item.localPath,
          provider,
          createShare: true,
          title: item.title,
        });
        if (up.ok && up.share?.shareUrl) {
          this.db.db.prepare('DELETE FROM library_links WHERE item_id = ? AND provider = ? AND (status = ? OR is_void = 1)').run(item.id, provider, 'dead');
          this.addLinkToItem(item.id, {
            provider,
            shareUrl: up.share.shareUrl,
            passcode: up.share.passcode,
            accountId: up.accountId,
            status: 'alive',
            alive: true,
          });
          healed.push({ provider, via: 'local_reupload', shareUrl: up.share.shareUrl, passcode: up.share.passcode });
          continue;
        }
        failed.push({ provider, reason: up.message || '本地直传补链失败' });
        continue;
      }

      // 尝试同盘存活备用链转存换新链
      const aliveSame = item.links.find((l) => l.provider === provider && (l.status === 'alive' || l.alive === true));
      if (aliveSame) {
        const rel = await this.pool.relayShareUrl({
          shareUrl: aliveSame.shareUrl,
          passcode: aliveSame.passcode,
          provider,
          title: item.title,
        });
        if (rel.ok) {
          this.db.db.prepare('DELETE FROM library_links WHERE item_id = ? AND provider = ? AND (status = ? OR is_void = 1)').run(item.id, provider, 'dead');
          this.addLinkToItem(item.id, {
            provider,
            shareUrl: rel.shareUrl,
            passcode: rel.passcode,
            accountId: rel.accountId,
            status: 'alive',
            alive: true,
          });
          healed.push({ provider, via: 'same_disk_relay', shareUrl: rel.shareUrl, passcode: rel.passcode });
          continue;
        }
        failed.push({ provider, reason: rel.message || '号池转存补链失败' });
      } else {
        failed.push({ provider, reason: '缺少本地副本或同盘存活源链，请补充本地文件或先从冷备取回后重试' });
      }
    }

    return {
      ok: healed.length > 0,
      healedCount: healed.length,
      healed,
      failed,
      item: this.getItem(item.id),
    };
  }

  /** 一键生成多盘推广文案（支持简洁清单 / 公众号排版 / 社群转化） */
  generatePromoCopy({ itemIds = [], style = 'clean', footer = '' } = {}) {
    let items = this.listItems({ limit: 200 }).items;
    if (Array.isArray(itemIds) && itemIds.length > 0) {
      const allow = new Set(itemIds);
      items = items.filter((i) => allow.has(i.id));
    }

    const blocks = items.map((item, idx) => {
      const activeLinks = item.links.filter((l) => l.status !== 'dead' && !l.isVoid);
      const linkLines = activeLinks.map((l) => {
        const pname = getProviderMeta(l.provider)?.name || l.provider;
        const pwdPart = l.passcode ? `（提取码：${l.passcode}）` : '';
        return style === 'community' ? `- 【${pname}】${l.shareUrl} ${pwdPart}` : `  · ${pname}：${l.shareUrl}${pwdPart}`;
      });

      if (style === 'wechat') {
        return [
          `### ${idx + 1}. ${item.title}`,
          item.summary ? `> ${item.summary}` : '',
          ...linkLines,
        ]
          .filter(Boolean)
          .join('\n');
      }

      if (style === 'community') {
        return [`【${item.title}】`, ...linkLines, '提示：建议先转存到个人网盘再查看，防止原链失效。'].join('\n');
      }

      return [`${idx + 1}. ${item.title}`, ...(linkLines.length ? linkLines : ['  · 暂无可用分享链接'])].join('\n');
    });

    const tail = footer ? `\n\n${String(footer).trim()}` : '';
    return {
      ok: true,
      style,
      itemCount: items.length,
      text: blocks.join('\n\n') + tail,
    };
  }

  /**
   * 构造并可选推送 OPC Archive Handoff Manifest v1。
   * 仅从商业公开资料库 library_items 读取，物理隔离绝不包含任何私密隔离舱数据。
   */
  async handoffToOpc(id, { push = true } = {}) {
    const item = this.getItem(id);
    if (!item) return { ok: false, code: 'ITEM_NOT_FOUND', message: '资料不存在' };

    const manifest = {
      schema: 'heyang-opc-archive-handoff/v1',
      manifestVersion: '1.0',
      generatedAt: nowIso(),
      producer: 'heyang-pan-workbench@1.0.0',
      visibility: 'commercial_public',
      item: {
        id: item.id,
        title: item.title,
        aliases: item.aliases,
        category: item.category,
        tags: item.tags,
        summary: item.summary,
        sizeBytes: item.sizeBytes,
        fileCount: item.fileCount,
        googleBackupStatus: item.googleBackupStatus,
        links: item.links
          .filter((l) => l.status !== 'dead' && !l.isVoid)
          .map((l) => ({
            provider: l.provider,
            shareUrl: l.shareUrl,
            passcode: l.passcode,
            status: l.status,
          })),
      },
    };

    const opcPref = this.db.getPreference('opc') || {};
    const endpoint = String(opcPref.endpoint || '').trim();
    if (!push || !opcPref.enabled || !endpoint) {
      return {
        ok: true,
        pushed: false,
        reason: endpoint ? 'OPC 推送开关未启用，已生成标准 Manifest v1 供手工交接' : '未配置 OPC 接收端点，已生成标准 Manifest v1 供手工交接',
        manifest,
      };
    }

    const headers = { 'Content-Type': 'application/json; charset=utf-8' };
    if (opcPref.tokenEnc) {
      try {
        const token = this.vault.decrypt(opcPref.tokenEnc);
        if (token) headers.Authorization = /^Bearer\s+/i.test(token) ? token : `Bearer ${token}`;
      } catch {
        // ignore
      }
    }

    try {
      const raw = await this.httpClient(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(manifest),
        timeoutMs: 15000,
      });
      const parsed = await readHttpResponse(raw);
      if (!parsed.ok) {
        return { ok: false, pushed: false, httpStatus: parsed.status, message: `OPC 推送失败 HTTP ${parsed.status}`, manifest };
      }

      const ts = nowIso();
      this.db.db
        .prepare('UPDATE library_items SET opc_handoff_status = ?, opc_handoff_at = ?, updated_at = ? WHERE id = ?')
        .run('pushed', ts, ts, item.id);
      this.db.logAudit({ actor: 'user', action: 'library.handoff_opc', target: item.id, detail: { endpoint } });

      return { ok: true, pushed: true, httpStatus: parsed.status, response: parsed.json, manifest, item: this.getItem(item.id) };
    } catch (err) {
      return { ok: false, pushed: false, message: String(err?.message || err), manifest };
    }
  }
}
