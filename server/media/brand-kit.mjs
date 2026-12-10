/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【可控品牌配套件 / 推广附件批量附带引擎 (server/media/brand-kit.mjs)】
 * 1. 默认关闭 (enabled: false)、零硬编码推广文件，100% 由用户自主开启并维护自有品牌二维码/海报/说明卡；
 * 2. 严格安全格式白名单 (.png/.jpg/.jpeg/.webp/.pdf/.txt/.md/.docx)，绝不篡改真实文件后缀防夸克变空链；
 * 3. 支持两种资产来源：登记本地文件路径 (local_file) 与在线创建纯文本/Markdown 说明卡 (text_card，落盘至 data/brand-kit/)；
 * 4. 支持三种放置策略：root_pinned（默认 00_ 置顶根目录）/ root_original（根目录原名）/ subfolder（自定义子目录）；
 * 5. 提供跨 7 大网盘云端目录投放（含 replaceSamePrefix 换新群码覆盖旧件）、ZIP 零拷贝附带条目生成、
 *    母本路径防误删保护清单，并严格落实私密隔离舱永久硬跳过红线。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createId, nowIso } from '../db/database.mjs';
import { sanitizeDiagnosticMessage } from '../cloud/base.mjs';

export const ALLOWED_BRAND_KIT_EXTS = Object.freeze([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.pdf',
  '.txt',
  '.md',
  '.docx',
]);

const ALLOWED_EXT_SET = new Set(ALLOWED_BRAND_KIT_EXTS);
const TEXT_CARD_EXT_SET = new Set(['.txt', '.md']);

export const BRAND_KIT_PLACEMENTS = Object.freeze(['root_pinned', 'root_original', 'subfolder']);

export const DEFAULT_BRAND_KIT_CONFIG = Object.freeze({
  enabled: false,
  placement: 'root_pinned',
  subfolderName: '00_官方说明与福利',
  pinnedPrefix: '00_',
  applyOnRelay: true,
  applyOnLocalIngest: true,
  skipGoogleColdBackup: true,
  replaceSamePrefix: false,
  geiliTokenDirEnabled: false,
  geiliTokenDirName: '',
});

const ILLEGAL_NAME_CHARS_RE = /[<>:"/\\|?*\x00-\x1f]/g;

/** 清洗「给梨加速器」右豹 PC 口令空目录名（自动将半角英文冒号转为中文全角冒号 `：`，防跨平台目录创建报错） */
export function sanitizeGeiliTokenDirName(raw = '') {
  return String(raw || '')
    .replace(/:/g, '：')
    .replace(ILLEGAL_NAME_CHARS_RE, '')
    .replace(/\.\.+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function sanitizeSegment(raw = '', fallback = '') {
  const cleaned = String(raw || '')
    .replace(ILLEGAL_NAME_CHARS_RE, '_')
    .replace(/\.\.+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 120) || fallback;
}

function sanitizePrefix(raw = '00_') {
  const cleaned = String(raw ?? '')
    .replace(ILLEGAL_NAME_CHARS_RE, '')
    .replace(/\.\.+/g, '')
    .trim();
  return cleaned.slice(0, 24);
}

function isInsideDir(filePath, dirPath) {
  const rel = path.relative(path.resolve(dirPath), path.resolve(filePath));
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeRemoteDirPath(raw = '/') {
  const clean = String(raw || '/').trim().replace(/\\/g, '/');
  if (!clean || clean === '/') return '/';
  return `/${clean.replace(/^\/+|\/+$/g, '')}`;
}

export class BrandKitManager {
  constructor({ db, dataDir = '', eventBus = null } = {}) {
    this.db = db;
    this.dataDir = path.resolve(dataDir || db?.dataDir || path.join(process.cwd(), 'data'));
    this.kitDir = path.join(this.dataDir, 'brand-kit');
    this.eventBus = eventBus;
  }

  _ensureKitDir() {
    fs.mkdirSync(this.kitDir, { recursive: true });
    return this.kitDir;
  }

  _normalizeConfig(raw = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const placement = BRAND_KIT_PLACEMENTS.includes(src.placement)
      ? src.placement
      : DEFAULT_BRAND_KIT_CONFIG.placement;
    const subfolderName = sanitizeSegment(
      src.subfolderName ?? src.subFolderName ?? DEFAULT_BRAND_KIT_CONFIG.subfolderName,
      DEFAULT_BRAND_KIT_CONFIG.subfolderName
    );
    const pinnedPrefix =
      src.pinnedPrefix !== undefined
        ? sanitizePrefix(src.pinnedPrefix)
        : DEFAULT_BRAND_KIT_CONFIG.pinnedPrefix;

    return {
      enabled: Boolean(src.enabled),
      placement,
      subfolderName,
      pinnedPrefix: pinnedPrefix || '00_',
      applyOnRelay: src.applyOnRelay !== undefined ? Boolean(src.applyOnRelay) : DEFAULT_BRAND_KIT_CONFIG.applyOnRelay,
      applyOnLocalIngest:
        src.applyOnLocalIngest !== undefined
          ? Boolean(src.applyOnLocalIngest)
          : DEFAULT_BRAND_KIT_CONFIG.applyOnLocalIngest,
      skipGoogleColdBackup:
        src.skipGoogleColdBackup !== undefined
          ? Boolean(src.skipGoogleColdBackup)
          : DEFAULT_BRAND_KIT_CONFIG.skipGoogleColdBackup,
      replaceSamePrefix:
        src.replaceSamePrefix !== undefined
          ? Boolean(src.replaceSamePrefix)
          : DEFAULT_BRAND_KIT_CONFIG.replaceSamePrefix,
      geiliTokenDirEnabled:
        src.geiliTokenDirEnabled !== undefined
          ? Boolean(src.geiliTokenDirEnabled)
          : DEFAULT_BRAND_KIT_CONFIG.geiliTokenDirEnabled,
      geiliTokenDirName:
        src.geiliTokenDirName !== undefined
          ? sanitizeGeiliTokenDirName(src.geiliTokenDirName)
          : DEFAULT_BRAND_KIT_CONFIG.geiliTokenDirName,
    };
  }

  getConfigOnly() {
    const stored = this.db?.getPreference?.('brandKit') || {};
    return this._normalizeConfig(stored);
  }

  _serializeAsset(row) {
    if (!row) return null;
    const resolvedPath = String(row.local_path || '');
    const exists = Boolean(resolvedPath && fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile());
    const sizeBytes = exists ? Number(fs.statSync(resolvedPath).size || 0) : Number(row.size_bytes || 0);
    let content = '';
    if (row.kind === 'text_card' && exists) {
      try {
        content = fs.readFileSync(resolvedPath, 'utf8');
      } catch {
        content = '';
      }
    }
    const targetPreview = this.resolveTargetName(
      {
        fileName: row.file_name,
        pinnedPrefix: row.pinned_prefix,
      },
      this.getConfigOnly()
    );
    return {
      id: row.id,
      kind: row.kind,
      displayName: row.display_name,
      fileName: row.file_name,
      localPath: resolvedPath,
      pinnedPrefix: row.pinned_prefix || '00_',
      ext: row.ext || path.extname(row.file_name || '').toLowerCase(),
      sizeBytes,
      exists,
      content: row.kind === 'text_card' ? content : undefined,
      contentPreview: row.kind === 'text_card' ? content.slice(0, 160) : '',
      targetFileNamePreview: targetPreview.zipName,
      enabled: Boolean(row.enabled),
      sortOrder: Number(row.sort_order ?? 10),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listAssets({ enabledOnly = false, assetIds = null, existingOnly = false } = {}) {
    let sql = 'SELECT * FROM brand_kit_assets WHERE 1=1';
    const params = [];
    if (enabledOnly) {
      sql += ' AND enabled = 1';
    }
    sql += ' ORDER BY sort_order ASC, created_at ASC';
    const rows = this.db.db.prepare(sql).all(...params);
    let list = rows.map((r) => this._serializeAsset(r));
    if (Array.isArray(assetIds) && assetIds.length > 0) {
      const idSet = new Set(assetIds.map((x) => String(x || '').trim()).filter(Boolean));
      list = list.filter((a) => idSet.has(a.id));
    }
    if (existingOnly) {
      list = list.filter((a) => a.exists);
    }
    return list;
  }

  getAsset(id) {
    const row = this.db.db.prepare('SELECT * FROM brand_kit_assets WHERE id = ?').get(String(id || '').trim());
    return this._serializeAsset(row);
  }

  getState() {
    const config = this.getConfigOnly();
    const assets = this.listAssets();
    const enabledAssets = assets.filter((a) => a.enabled && a.exists);
    const brandKit = {
      ...config,
      assets,
      enabledAssetCount: enabledAssets.length,
      totalAssetCount: assets.length,
    };
    return {
      ok: true,
      brandKit,
      config,
      assets,
      enabledAssetCount: enabledAssets.length,
      totalAssetCount: assets.length,
      allowedExtensions: [...ALLOWED_BRAND_KIT_EXTS],
      placements: [...BRAND_KIT_PLACEMENTS],
      kitDir: this.kitDir,
    };
  }

  updateConfig(patch = {}) {
    const current = this.getConfigOnly();
    const input = patch && typeof patch === 'object' ? patch : {};
    if (input.placement !== undefined && !BRAND_KIT_PLACEMENTS.includes(input.placement)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_PLACEMENT',
        message: `placement 仅支持 ${BRAND_KIT_PLACEMENTS.join(' | ')}`,
      };
    }
    const merged = this._normalizeConfig({ ...current, ...input });
    this.db.setPreference('brandKit', merged);
    this.db.logAudit({
      actor: 'user',
      action: 'brand_kit.config.update',
      target: 'brandKit',
      detail: merged,
    });
    return this.getState();
  }

  /** 新增配套件资产：支持 local_file（登记本地安全格式文件）与 text_card（在线创建 .txt/.md 说明卡） */
  addAsset(input = {}) {
    const raw = input && typeof input === 'object' ? input : {};
    const inferredKind =
      raw.kind ||
      (raw.content !== undefined && !raw.localPath && !raw.path ? 'text_card' : 'local_file');
    const kind = String(inferredKind).trim().toLowerCase();
    if (kind !== 'local_file' && kind !== 'text_card') {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_ASSET_KIND',
        message: 'kind 仅支持 local_file 或 text_card',
      };
    }

    const cfg = this.getConfigOnly();
    const id = createId('bka');
    const ts = nowIso();
    const pinnedPrefix =
      raw.pinnedPrefix !== undefined
        ? sanitizePrefix(raw.pinnedPrefix)
        : cfg.pinnedPrefix || '00_';
    const enabled = raw.enabled === false ? 0 : 1;
    const maxSortRow = this.db.db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM brand_kit_assets').get();
    const sortOrder =
      raw.sortOrder !== undefined && Number.isFinite(Number(raw.sortOrder))
        ? Number(raw.sortOrder)
        : Number(maxSortRow?.m || 0) + 10;

    let fileName = '';
    let displayName = '';
    let localPath = '';
    let ext = '';
    let sizeBytes = 0;

    if (kind === 'local_file') {
      const candidatePath = String(raw.localPath || raw.path || '').trim();
      if (!candidatePath) {
        return { ok: false, status: 400, code: 'LOCAL_PATH_REQUIRED', message: '请提供本地配套件文件路径 localPath' };
      }
      const resolved = path.resolve(candidatePath);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return { ok: false, status: 400, code: 'FILE_NOT_FOUND', message: `本地配套件文件不存在或不是普通文件: ${resolved}` };
      }
      ext = path.extname(resolved).toLowerCase();
      if (!ALLOWED_EXT_SET.has(ext)) {
        return {
          ok: false,
          status: 400,
          code: 'UNSUPPORTED_EXTENSION',
          message: `安全格式限制：仅允许 ${ALLOWED_BRAND_KIT_EXTS.join(' / ')} 格式（绝不改后缀防夸克空链），当前后缀为 ${ext || '(无)'}`,
        };
      }
      localPath = resolved;
      const origBase = path.basename(resolved);
      if (raw.fileName) {
        const cleanBase = sanitizeSegment(raw.fileName, origBase);
        const targetExt = path.extname(cleanBase).toLowerCase();
        // 严禁篡改真实文件后缀，若自定义文件名未带原后缀则自动补回原后缀
        fileName = targetExt === ext ? cleanBase : `${targetExt ? cleanBase.slice(0, -targetExt.length) : cleanBase}${ext}`;
      } else {
        fileName = origBase;
      }
      displayName = String(raw.displayName || '').trim() || path.basename(fileName, ext);
      sizeBytes = Number(fs.statSync(resolved).size || 0);
    } else {
      const content = String(raw.content ?? '');
      if (!content.trim()) {
        return { ok: false, status: 400, code: 'EMPTY_TEXT_CONTENT', message: '文本说明卡片内容 content 不能为空' };
      }
      const rawName = sanitizeSegment(raw.fileName || raw.displayName || '官方福利与说明.txt', '官方福利与说明.txt');
      let parsedExt = path.extname(rawName).toLowerCase();
      if (!parsedExt) {
        fileName = `${rawName}.txt`;
        parsedExt = '.txt';
      } else if (!TEXT_CARD_EXT_SET.has(parsedExt)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_TEXT_CARD_EXT',
          message: '在线文本说明卡仅支持 .txt 或 .md 后缀',
        };
      } else {
        fileName = rawName;
      }
      ext = parsedExt;
      displayName = String(raw.displayName || '').trim() || path.basename(fileName, ext);
      this._ensureKitDir();
      const diskFileName = `${id}_${fileName}`;
      localPath = path.join(this.kitDir, diskFileName);
      fs.writeFileSync(localPath, content, 'utf8');
      sizeBytes = Buffer.byteLength(content, 'utf8');
    }

    this.db.db
      .prepare(
        `INSERT INTO brand_kit_assets (
          id, kind, display_name, file_name, local_path, pinned_prefix, ext, size_bytes, enabled, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, kind, displayName, fileName, localPath, pinnedPrefix, ext, sizeBytes, enabled, sortOrder, ts, ts);

    this.db.logAudit({
      actor: 'user',
      action: 'brand_kit.asset.add',
      target: id,
      detail: { kind, displayName, fileName, ext },
    });

    const asset = this.getAsset(id);
    const state = this.getState();
    return {
      ok: true,
      asset,
      assets: state.assets,
      brandKit: state.brandKit,
    };
  }

  /** 更新配套件资产（启停 / 排序 / 改名 / 前缀 / 文本说明卡内容 / 更换本地路径） */
  updateAsset(id, patch = {}) {
    const aid = String(id || '').trim();
    const row = this.db.db.prepare('SELECT * FROM brand_kit_assets WHERE id = ?').get(aid);
    if (!row) {
      return { ok: false, status: 404, code: 'ASSET_NOT_FOUND', message: '品牌配套件不存在' };
    }
    const p = patch && typeof patch === 'object' ? patch : {};

    let nextDisplayName = p.displayName !== undefined ? String(p.displayName).trim() || row.display_name : row.display_name;
    let nextFileName = row.file_name;
    let nextLocalPath = row.local_path;
    let nextExt = row.ext || path.extname(row.file_name || '').toLowerCase();
    let nextSizeBytes = Number(row.size_bytes || 0);
    const nextPinnedPrefix = p.pinnedPrefix !== undefined ? sanitizePrefix(p.pinnedPrefix) : row.pinned_prefix;
    const nextEnabled = p.enabled !== undefined ? (p.enabled ? 1 : 0) : row.enabled;
    const nextSortOrder =
      p.sortOrder !== undefined && Number.isFinite(Number(p.sortOrder)) ? Number(p.sortOrder) : row.sort_order;

    if (row.kind === 'local_file' && p.localPath !== undefined) {
      const resolved = path.resolve(String(p.localPath || '').trim());
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return { ok: false, status: 400, code: 'FILE_NOT_FOUND', message: `本地配套件文件不存在: ${resolved}` };
      }
      const newExt = path.extname(resolved).toLowerCase();
      if (!ALLOWED_EXT_SET.has(newExt)) {
        return {
          ok: false,
          status: 400,
          code: 'UNSUPPORTED_EXTENSION',
          message: `安全格式限制：仅允许 ${ALLOWED_BRAND_KIT_EXTS.join(' / ')} 格式`,
        };
      }
      nextLocalPath = resolved;
      nextExt = newExt;
      nextSizeBytes = Number(fs.statSync(resolved).size || 0);
      if (p.fileName === undefined) {
        nextFileName = path.basename(resolved);
      }
    }

    if (p.fileName !== undefined && String(p.fileName).trim()) {
      const cleaned = sanitizeSegment(p.fileName, row.file_name);
      const candExt = path.extname(cleaned).toLowerCase();
      if (row.kind === 'text_card') {
        const effExt = candExt && TEXT_CARD_EXT_SET.has(candExt) ? candExt : nextExt || '.txt';
        const stem = candExt ? cleaned.slice(0, -candExt.length) : cleaned;
        nextFileName = `${stem}${effExt}`;
        nextExt = effExt;
      } else {
        // 本地二进制文件绝不修改真实扩展名
        const stem = candExt ? cleaned.slice(0, -candExt.length) : cleaned;
        nextFileName = `${stem}${nextExt}`;
      }
    }

    if (row.kind === 'text_card' && p.content !== undefined) {
      const content = String(p.content ?? '');
      if (!content.trim()) {
        return { ok: false, status: 400, code: 'EMPTY_TEXT_CONTENT', message: '文本说明卡内容不能为空' };
      }
      this._ensureKitDir();
      if (!nextLocalPath || !isInsideDir(nextLocalPath, this.kitDir)) {
        nextLocalPath = path.join(this.kitDir, `${aid}_${nextFileName}`);
      }
      fs.writeFileSync(nextLocalPath, content, 'utf8');
      nextSizeBytes = Buffer.byteLength(content, 'utf8');
    }

    this.db.db
      .prepare(
        `UPDATE brand_kit_assets
         SET display_name = ?, file_name = ?, local_path = ?, pinned_prefix = ?, ext = ?, size_bytes = ?,
             enabled = ?, sort_order = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextDisplayName,
        nextFileName,
        nextLocalPath,
        nextPinnedPrefix,
        nextExt,
        nextSizeBytes,
        nextEnabled,
        nextSortOrder,
        nowIso(),
        aid
      );

    this.db.logAudit({
      actor: 'user',
      action: 'brand_kit.asset.update',
      target: aid,
      detail: { displayName: nextDisplayName, fileName: nextFileName, enabled: Boolean(nextEnabled), sortOrder: nextSortOrder },
    });

    const state = this.getState();
    return {
      ok: true,
      asset: this.getAsset(aid),
      assets: state.assets,
      brandKit: state.brandKit,
    };
  }

  /** 删除配套件记录（仅清理托管在 data/brand-kit/ 下的文本卡文件，绝不删用户本地 local_file 母本） */
  deleteAsset(id) {
    const aid = String(id || '').trim();
    const row = this.db.db.prepare('SELECT * FROM brand_kit_assets WHERE id = ?').get(aid);
    if (!row) {
      return { ok: false, status: 404, code: 'ASSET_NOT_FOUND', message: '品牌配套件不存在' };
    }
    this.db.db.prepare('DELETE FROM brand_kit_assets WHERE id = ?').run(aid);
    if (row.kind === 'text_card' && row.local_path && isInsideDir(row.local_path, this.kitDir)) {
      try {
        if (fs.existsSync(row.local_path)) fs.unlinkSync(row.local_path);
      } catch {
        // ignore
      }
    }
    this.db.logAudit({
      actor: 'user',
      action: 'brand_kit.asset.delete',
      target: aid,
      detail: { kind: row.kind, fileName: row.file_name },
    });
    const state = this.getState();
    return { ok: true, deletedId: aid, assets: state.assets, brandKit: state.brandKit };
  }

  /**
   * 汇总所有需要被本地自动删源防误删锁保护的路径（涵盖 data/brand-kit 与用户登记的全部 local_file 母本）。
   */
  getProtectedPaths() {
    const set = new Set([this.kitDir]);
    const rows = this.db.db.prepare('SELECT local_path FROM brand_kit_assets').all();
    for (const r of rows) {
      if (r?.local_path) set.add(path.resolve(String(r.local_path)));
    }
    return [...set];
  }

  /** 计算配套件在目标网盘/ZIP 内的落地文件名与子目录 */
  resolveTargetName(asset, configOverride = null, placementOverride = '') {
    const cfg = configOverride ? this._normalizeConfig(configOverride) : this.getConfigOnly();
    const placement = BRAND_KIT_PLACEMENTS.includes(placementOverride) ? placementOverride : cfg.placement;
    const rawFileName = sanitizeSegment(asset.fileName || path.basename(asset.localPath || 'brand_asset.txt'), 'brand_asset.txt');
    const prefix = sanitizePrefix(asset.pinnedPrefix !== undefined ? asset.pinnedPrefix : cfg.pinnedPrefix || '00_') || '00_';

    if (placement === 'root_pinned') {
      const finalName = prefix && !rawFileName.toLowerCase().startsWith(prefix.toLowerCase())
        ? `${prefix}${rawFileName}`
        : rawFileName;
      return {
        placement,
        subfolder: '',
        fileName: finalName,
        zipName: finalName,
        prefix,
      };
    }

    if (placement === 'subfolder') {
      const sub = sanitizeSegment(cfg.subfolderName || DEFAULT_BRAND_KIT_CONFIG.subfolderName, DEFAULT_BRAND_KIT_CONFIG.subfolderName);
      return {
        placement,
        subfolder: sub,
        fileName: rawFileName,
        zipName: `${sub}/${rawFileName}`,
        prefix,
      };
    }

    return {
      placement: 'root_original',
      subfolder: '',
      fileName: rawFileName,
      zipName: rawFileName,
      prefix: '',
    };
  }

  /**
   * 核心开关判定：
   * - 私密隔离舱 (privateOnly=true) 永久硬跳过绝不附带；
   * - Google Drive 冷备在 skipGoogleColdBackup=true（默认）时自动跳过；
   * - 单次覆盖 override (true/false) 优先于全局开关，不传则跟随全局总开关 + 环节开关；
   * - 必须至少存在 1 个已启用且磁盘上真实存在的配套件资产。
   */
  resolveAttachPlan({
    scene = 'relay',
    override = undefined,
    provider = '',
    privateOnly = false,
    assetIds = null,
    placement = '',
    subfolderName = '',
    forceManual = false,
  } = {}) {
    const baseCfg = this.getConfigOnly();
    const cfg = subfolderName
      ? this._normalizeConfig({ ...baseCfg, subfolderName })
      : baseCfg;
    const pid = String(provider || '').trim().toLowerCase();

    if (privateOnly === true) {
      return { shouldAttach: false, reason: 'ISOLATION_FORBIDDEN', config: cfg, placement: cfg.placement, assets: [] };
    }

    if (!forceManual && pid === 'google_drive' && cfg.skipGoogleColdBackup) {
      return { shouldAttach: false, reason: 'SKIP_GOOGLE_COLD_BACKUP', config: cfg, placement: cfg.placement, assets: [] };
    }

    let enabledForCall = false;
    if (forceManual) {
      enabledForCall = true;
    } else if (override === false) {
      enabledForCall = false;
    } else if (override === true) {
      enabledForCall = true;
    } else if (cfg.enabled) {
      enabledForCall = scene === 'local_ingest' ? Boolean(cfg.applyOnLocalIngest) : Boolean(cfg.applyOnRelay);
    }

    if (!enabledForCall) {
      return { shouldAttach: false, reason: 'DISABLED', config: cfg, placement: cfg.placement, assets: [] };
    }

    const candidates = this.listAssets({
      enabledOnly: !(Array.isArray(assetIds) && assetIds.length > 0),
      assetIds,
      existingOnly: true,
    });

    if (candidates.length === 0) {
      return { shouldAttach: false, reason: 'NO_ACTIVE_ASSETS', config: cfg, placement: cfg.placement, assets: [] };
    }

    const effectivePlacement = BRAND_KIT_PLACEMENTS.includes(placement) ? placement : cfg.placement;
    const plannedAssets = candidates.map((asset) => {
      const target = this.resolveTargetName(asset, cfg, effectivePlacement);
      return {
        ...asset,
        targetFileName: target.fileName,
        targetSubfolder: target.subfolder,
        targetZipName: target.zipName,
        targetPlacement: target.placement,
        targetPrefix: target.prefix,
      };
    });

    return {
      shouldAttach: true,
      reason: 'ACTIVE',
      config: cfg,
      placement: effectivePlacement,
      subfolderName: effectivePlacement === 'subfolder' ? cfg.subfolderName : '',
      replaceSamePrefix: Boolean(cfg.replaceSamePrefix),
      assets: plannedAssets,
    };
  }

  /** 构建传给 createZipArchive({ extraEntries }) 的零拷贝条目与附带回执清单 */
  buildZipEntriesFromPlan(plan) {
    if (!plan?.shouldAttach || !Array.isArray(plan.assets) || plan.assets.length === 0) {
      return { extraEntries: [], attachedMeta: [] };
    }
    const extraEntries = plan.assets.map((a) => ({
      fullPath: a.localPath,
      zipName: a.targetZipName,
    }));
    const attachedMeta = plan.assets.map((a) => ({
      assetId: a.id,
      kind: a.kind,
      displayName: a.displayName,
      fileName: a.targetFileName,
      zipPath: a.targetZipName,
      placement: a.targetPlacement,
      subfolder: a.targetSubfolder || '',
      sizeBytes: a.sizeBytes,
    }));
    return { extraEntries, attachedMeta };
  }

  /**
   * 统一将一批已计划的品牌配套件投放至指定网盘账号的目标云端目录。
   * 支持 7 大网盘（quark/baidu/uc/aliyun/xunlei/caiyun/google_drive）、subfolder 子目录、replaceSamePrefix 替换旧件。
   * 单件失败仅记入 warnings，绝不阻断主转存/主上传流程。
   */
  async uploadPlanToRemoteDir({
    client,
    provider,
    dirId = '',
    dirPath = '/',
    plan,
    replaceSamePrefix = undefined,
  } = {}) {
    if (!plan?.shouldAttach || !Array.isArray(plan.assets) || plan.assets.length === 0) {
      return {
        ok: true,
        attached: [],
        warnings: [],
        uploadedFids: [],
        uploadedFsIds: [],
        subfolderFid: '',
        subfolderPath: '',
        replacedCount: 0,
      };
    }

    const pid = String(provider || '').trim().toLowerCase();
    if (!client || typeof client.uploadLocalFile !== 'function') {
      return {
        ok: false,
        attached: [],
        warnings: [{ code: 'UPLOAD_UNSUPPORTED', message: `${pid} 驱动不支持上传品牌配套件` }],
        uploadedFids: [],
        uploadedFsIds: [],
        subfolderFid: '',
        subfolderPath: '',
        replacedCount: 0,
      };
    }

    const cfg = plan.config || this.getConfigOnly();
    const shouldReplace = replaceSamePrefix !== undefined ? Boolean(replaceSamePrefix) : Boolean(cfg.replaceSamePrefix);
    const warnings = [];
    const attached = [];
    const uploadedFids = [];
    const uploadedFsIds = [];
    let replacedCount = 0;

    let uploadDirId = String(dirId || '').trim();
    let uploadDirPath = normalizeRemoteDirPath(dirPath || '/');
    let subfolderFid = '';
    let subfolderPath = '';

    // 1. 如为 subfolder 模式，先在目标目录下创建/定位品牌子目录
    if (plan.placement === 'subfolder' && plan.subfolderName) {
      const subName = plan.subfolderName;
      try {
        if (typeof client.ensureDir === 'function') {
          let subRes;
          if (pid === 'baidu') {
            const base = uploadDirPath === '/' ? '' : uploadDirPath;
            subRes = await client.ensureDir({ dir: `${base}/${subName}` });
          } else if (pid === 'google_drive') {
            const base = String(dirPath || '').replace(/^\/+|\/+$/g, '');
            subRes = await client.ensureDir({ dirName: base ? `${base}/${subName}` : subName });
          } else if (pid === 'aliyun') {
            subRes = await client.ensureDir({ parentFileId: uploadDirId || 'root', dirName: subName });
          } else if (pid === 'caiyun') {
            subRes = await client.ensureDir({ parentFileId: uploadDirId || '/', dirName: subName });
          } else if (pid === 'xunlei') {
            subRes = await client.ensureDir({ parentId: uploadDirId || '', dirName: subName });
          } else {
            subRes = await client.ensureDir({ pdirFid: uploadDirId || '0', dirName: subName });
          }
          if (subRes?.ok) {
            subfolderFid = String(subRes.fid || subRes.file_id || subRes.id || subRes.fs_id || '').trim();
            subfolderPath = String(subRes.dir || subRes.path || `${uploadDirPath === '/' ? '' : uploadDirPath}/${subName}`);
            if (subfolderFid) uploadDirId = subfolderFid;
            if (subfolderPath) uploadDirPath = normalizeRemoteDirPath(subfolderPath);
          } else {
            warnings.push({
              code: subRes?.code || 'SUBFOLDER_CREATE_FAILED',
              message: `创建品牌配套件子目录 ${subName} 失败：${subRes?.message || '已回退投放至根目录'}`,
            });
          }
        }
      } catch (err) {
        warnings.push({
          code: 'SUBFOLDER_CREATE_ERROR',
          message: `创建品牌配套件子目录异常：${sanitizeDiagnosticMessage(err?.message || err)}`,
        });
      }
    }

    // 2. 若开启 replaceSamePrefix，先检测目标目录内同名或同前缀旧文件并安全删除以便换新码
    if (shouldReplace && typeof client.listDir === 'function' && typeof client.deleteFiles === 'function') {
      try {
        let listed = null;
        if (pid === 'baidu') {
          listed = await client.listDir({ dir: uploadDirPath, page: 1, num: 200 });
        } else if (pid === 'google_drive') {
          const sub = uploadDirPath === '/' ? '' : uploadDirPath.replace(/^\/+|\/+$/g, '');
          listed = await client.listDir({ remoteDir: sub });
        } else if (pid === 'aliyun') {
          listed = await client.listDir({ parentFileId: uploadDirId || 'root', limit: 200 });
        } else if (pid === 'caiyun') {
          listed = await client.listDir({ parentFileId: uploadDirId || '/', pageSize: 200 });
        } else if (pid === 'xunlei') {
          listed = await client.listDir({ parentId: uploadDirId || '', limit: 200 });
        } else {
          listed = await client.listDir({ pdirFid: uploadDirId || '0', page: 1, size: 200 });
        }

        if (listed?.ok && Array.isArray(listed.files) && listed.files.length > 0) {
          const targetNamesLower = new Set(plan.assets.map((a) => a.targetFileName.toLowerCase()));
          const activePrefixes = [...new Set(plan.assets.map((a) => String(a.targetPrefix || '').toLowerCase()).filter(Boolean))];
          const targetExts = new Set(plan.assets.map((a) => String(a.ext || '').toLowerCase()).filter(Boolean));

          const obsolete = listed.files.filter((f) => {
            if (f.dir || f.isdir) return false;
            const fname = String(f.file_name || f.server_filename || f.name || '').trim();
            if (!fname) return false;
            const lower = fname.toLowerCase();
            if (targetNamesLower.has(lower)) return true;
            const fext = path.extname(lower);
            if (activePrefixes.some((pfx) => lower.startsWith(pfx)) && (targetExts.size === 0 || targetExts.has(fext))) {
              return true;
            }
            return false;
          });

          if (obsolete.length > 0) {
            const delRes =
              pid === 'baidu' || pid === 'google_drive'
                ? await client.deleteFiles({
                    paths: obsolete.map((f) => String(f.path || `${uploadDirPath === '/' ? '' : uploadDirPath}/${f.file_name || f.server_filename}`)),
                  })
                : await client.deleteFiles({
                    fids: obsolete.map((f) => String(f.fid || f.file_id || f.id || '')).filter(Boolean),
                    fileIds: obsolete.map((f) => String(f.fid || f.file_id || f.id || '')).filter(Boolean),
                  });
            if (delRes?.ok) {
              replacedCount = obsolete.length;
            }
          }
        }
      } catch (err) {
        warnings.push({
          code: 'REPLACE_OLD_CHECK_WARN',
          message: `检测旧品牌配套件时出现告警（不影响上传新件）：${sanitizeDiagnosticMessage(err?.message || err)}`,
        });
      }
    }

    // 3. 逐件上传配套件，单件失败只记录告警不阻断
    for (const asset of plan.assets) {
      if (!asset.localPath || !fs.existsSync(asset.localPath)) {
        warnings.push({
          assetId: asset.id,
          displayName: asset.displayName,
          code: 'ASSET_FILE_MISSING',
          message: `配套件本地母本不存在，已跳过：${asset.fileName}`,
        });
        continue;
      }

      try {
        let upRes;
        if (pid === 'baidu') {
          upRes = await client.uploadLocalFile({
            localPath: asset.localPath,
            remoteDir: uploadDirPath || '/',
            fileName: asset.targetFileName,
          });
        } else if (pid === 'google_drive') {
          const cleanSub = uploadDirPath === '/' ? '' : uploadDirPath.replace(/^\/+|\/+$/g, '');
          upRes = await client.uploadLocalFile({
            localPath: asset.localPath,
            remoteDir: cleanSub,
            fileName: asset.targetFileName,
          });
        } else if (pid === 'aliyun' || pid === 'caiyun') {
          upRes = await client.uploadLocalFile({
            localPath: asset.localPath,
            toParentFileId: uploadDirId || (pid === 'aliyun' ? 'root' : '/'),
            fileName: asset.targetFileName,
          });
        } else if (pid === 'xunlei') {
          upRes = await client.uploadLocalFile({
            localPath: asset.localPath,
            toParentId: uploadDirId || '',
            fileName: asset.targetFileName,
          });
        } else {
          // quark / uc
          upRes = await client.uploadLocalFile({
            localPath: asset.localPath,
            toPdirFid: uploadDirId || '0',
            fileName: asset.targetFileName,
          });
        }

        if (upRes?.ok) {
          const fid = String(upRes.fid || upRes.file_id || upRes.id || upRes.fs_id || upRes.remote_path || '').trim();
          const fsId = upRes.fs_id ?? upRes.fid ?? '';
          if (fid) uploadedFids.push(fid);
          if (fsId !== '' && fsId !== null && fsId !== undefined) uploadedFsIds.push(fsId);
          attached.push({
            assetId: asset.id,
            kind: asset.kind,
            displayName: asset.displayName,
            fileName: asset.targetFileName,
            placement: plan.placement,
            subfolder: plan.placement === 'subfolder' ? plan.subfolderName : '',
            fid,
            fsId: fsId || '',
            remotePath: String(upRes.remote_path || `${uploadDirPath === '/' ? '' : uploadDirPath}/${asset.targetFileName}`),
            sizeBytes: asset.sizeBytes,
          });
        } else {
          warnings.push({
            assetId: asset.id,
            displayName: asset.displayName,
            fileName: asset.targetFileName,
            code: upRes?.code || 'ASSET_UPLOAD_FAILED',
            message: upRes?.message || `配套件 ${asset.targetFileName} 上传失败`,
          });
        }
      } catch (err) {
        warnings.push({
          assetId: asset.id,
          displayName: asset.displayName,
          fileName: asset.targetFileName,
          code: 'ASSET_UPLOAD_ERROR',
          message: sanitizeDiagnosticMessage(err?.message || err || '配套件上传异常'),
        });
      }
    }

    return {
      ok: attached.length > 0 || warnings.length === 0,
      attached,
      warnings,
      uploadedFids,
      uploadedFsIds,
      subfolderFid,
      subfolderPath,
      replacedCount,
    };
  }

  /**
   * 利器 ④：「给梨加速器」右豹 PC 拉新口令空目录一键夹带
   * - 例如配置目录名 `永久vip兑换码：xxx`，游戏/软件大包转存或发布时一键在分享顶层目录生成该空文件夹（白捡 ¥3.5/单 PC 拉新）；
   * - 严守私密隔离舱红线（privateOnly=true 永久硬跳过）与 Google Drive 冷备跳过策略。
   */
  resolveGeiliTokenDirPlan({
    override = undefined,
    customDirName = '',
    provider = '',
    privateOnly = false,
  } = {}) {
    const cfg = this.getConfigOnly();
    const pid = String(provider || '').trim().toLowerCase();
    if (privateOnly === true) {
      return { shouldCreate: false, reason: 'ISOLATION_FORBIDDEN', dirName: '' };
    }
    if (pid === 'google_drive' && cfg.skipGoogleColdBackup) {
      return { shouldCreate: false, reason: 'SKIP_GOOGLE_COLD_BACKUP', dirName: '' };
    }
    const explicitName = sanitizeGeiliTokenDirName(customDirName);
    const dirName = explicitName || sanitizeGeiliTokenDirName(cfg.geiliTokenDirName);
    const enabled =
      override === false
        ? false
        : override === true || Boolean(explicitName)
          ? true
          : Boolean(cfg.geiliTokenDirEnabled);
    if (!enabled) {
      return { shouldCreate: false, reason: 'DISABLED', dirName };
    }
    if (!dirName) {
      return { shouldCreate: false, reason: 'EMPTY_TOKEN_DIR_NAME', dirName: '' };
    }
    return { shouldCreate: true, reason: 'ACTIVE', dirName };
  }

  async ensureGeiliTokenDirInRemote({
    client,
    provider,
    dirId = '',
    dirPath = '/',
    override = undefined,
    customDirName = '',
    privateOnly = false,
  } = {}) {
    const plan = this.resolveGeiliTokenDirPlan({ override, customDirName, provider, privateOnly });
    if (!plan.shouldCreate) {
      return { ok: true, created: false, reason: plan.reason, dirName: plan.dirName };
    }
    if (!client || typeof client.ensureDir !== 'function') {
      return {
        ok: false,
        created: false,
        dirName: plan.dirName,
        warning: { code: 'ENSURE_DIR_UNSUPPORTED', message: `${provider} 驱动不支持创建口令空目录` },
      };
    }

    const pid = String(provider || '').trim().toLowerCase();
    const cleanBase = normalizeRemoteDirPath(dirPath || '/');
    try {
      let res;
      if (pid === 'baidu') {
        const target = `${cleanBase === '/' ? '' : cleanBase}/${plan.dirName}`;
        res = await client.ensureDir({ dir: target });
      } else if (pid === 'aliyun') {
        res = await client.ensureDir({ parentFileId: dirId || 'root', dirName: plan.dirName });
      } else if (pid === 'caiyun') {
        res = await client.ensureDir({ parentFileId: dirId || '/', dirName: plan.dirName });
      } else if (pid === 'xunlei') {
        res = await client.ensureDir({ parentId: dirId || '', dirName: plan.dirName });
      } else if (pid === 'google_drive') {
        const sub = cleanBase === '/' ? '' : cleanBase.replace(/^\/+|\/+$/g, '');
        res = await client.ensureDir({ dirName: sub ? `${sub}/${plan.dirName}` : plan.dirName });
      } else {
        res = await client.ensureDir({ pdirFid: dirId || '0', dirName: plan.dirName });
      }

      if (res?.ok) {
        const createdId = String(res.fid || res.file_id || res.id || res.fs_id || res.dir || res.path || '').trim();
        const createdPath = String(res.dir || res.path || `${cleanBase === '/' ? '' : cleanBase}/${plan.dirName}`);
        return {
          ok: true,
          created: true,
          dirName: plan.dirName,
          dirId: createdId,
          fsId: res.fs_id ?? createdId,
          dirPath: createdPath,
        };
      }
      return {
        ok: false,
        created: false,
        dirName: plan.dirName,
        warning: {
          code: res?.code || 'GEILI_DIR_CREATE_FAILED',
          message: `创建口令空目录「${plan.dirName}」失败：${res?.message || '未知错误'}`,
        },
      };
    } catch (err) {
      return {
        ok: false,
        created: false,
        dirName: plan.dirName,
        warning: {
          code: 'GEILI_DIR_CREATE_ERROR',
          message: `创建口令空目录异常：${sanitizeDiagnosticMessage(err?.message || err)}`,
        },
      };
    }
  }
}
