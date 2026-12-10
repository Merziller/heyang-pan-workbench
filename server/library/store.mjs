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
import {
  batchProbeShareLinks,
  buildShareDedupeKeys,
  canonicalizeShareUrl,
  detectNetdiskProvider,
  extractLinksFromText,
  formatShareBytesHuman,
  parseShareUrlMultiDisk,
} from '../cloud/link-checker.mjs';
import { getProviderMeta } from '../cloud/registry.mjs';
import {
  PUBLISHED_CLOUD_ROOT,
  buildPublishedCloudDir,
  cleanResourceTitle,
  defaultHttpClient,
  readHttpResponse,
  truncateNameByUtf8Bytes,
} from '../cloud/base.mjs';
import { inferResourceCategory } from '../relay/search-gateway.mjs';

export const VIP_REVENUE_THRESHOLD_BYTES = 800 * 1024 * 1024; // 800 MiB（网盘 30%~35% 会员分成体积门槛）
export const LARGE_COLLECTION_THRESHOLD_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB 高转化拉新大合集门槛

/**
 * P1-7 资料库标题归一化去重键生成：
 * - 剥离引流噪音、尾部“夸克网盘下载链接/百度云盘分享”等平台尾巴、尾部自动短哈希（如 -9b8d1f61dd7a）；
 * - 忽略书名号/括号/标点/空格与大小写差异，使同源重复标题稳定收敛至唯一键。
 */
export function normalizeLibraryTitleForDedupe(rawTitle = '') {
  const raw = String(rawTitle || '').trim();
  if (!raw) return '';
  let s = cleanResourceTitle(raw);
  if (s === '未命名资料包') s = raw;
  s = s
    .replace(
      /(?:[\s\-_|【\[(（]*(?:夸克|百度|阿里|阿里云|迅雷|UC|移动|中国移动|123|天翼|蓝奏|115)?(?:网盘|云盘)?(?:免费|高清)?(?:下载|分享|获取|提取|转存)?(?:链接|地址|入口|合集链接)[\s\-_|】\])）]*)+$/gi,
      ''
    )
    .replace(/(?:[-_][0-9a-f]{8,16})+$/gi, '')
    .replace(/[《》〈〉【】\[\]()（）「」『』"'‘’“”、，。,.!！?？:：;；·\-_|/\\+\s]+/g, '')
    .toLowerCase();
  return s.length >= 2 ? s : raw.replace(/\s+/g, '').toLowerCase();
}

function normalizeStringArray(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map((s) => String(s || '').trim()).filter(Boolean))];
  if (typeof raw === 'string' && raw.trim()) {
    return [...new Set(raw.split(/[,，;\n]+/).map((s) => s.trim()).filter(Boolean))];
  }
  return [];
}

export function buildOwnedSourceFingerprint(sourceAccountId = '', sourceEntries = []) {
  const aid = String(sourceAccountId || '').trim();
  const list = Array.isArray(sourceEntries) ? sourceEntries : [];
  if (!aid || list.length === 0) return '';
  const tokens = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const fid = String(e.fid ?? e.fileId ?? e.id ?? e.fsId ?? e.fs_id ?? '').trim();
    const rawPath = String(e.path || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
    const key = fid || rawPath || String(e.name || e.file_name || '').trim();
    if (key) tokens.push(key);
  }
  if (tokens.length === 0) return '';
  const uniqueSorted = [...new Set(tokens)].sort();
  return `${aid}::${uniqueSorted.join('|')}`;
}

export function normalizeSubItems(raw, { maxItems = 3000 } = {}) {
  const limit = Math.max(1, Math.min(5000, Number(maxItems || 3000)));
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string' && raw.trim()) {
    list = raw.split(/[\r\n]+/).flatMap((line) => (line.includes('、') && line.length > 80 ? line.split('、') : [line]));
  }
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function normalizeMetaObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    const parsed = safeJsonParse(raw, {});
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

function findMatchedSubItem(subItems = [], queryLower = '', tokens = []) {
  if (!Array.isArray(subItems) || subItems.length === 0 || !queryLower) return '';
  for (const sub of subItems) {
    const s = String(sub || '');
    if (s.toLowerCase().includes(queryLower)) return s;
  }
  if (tokens.length > 1) {
    for (const sub of subItems) {
      const s = String(sub || '');
      const low = s.toLowerCase();
      if (tokens.every((t) => low.includes(t))) return s;
    }
  }
  return '';
}

const STANDARD_CSV_CORE_HEADERS = new Set(['title', 'name', 'url', 'share_url', 'shareurl', '标题', '链接', '链接地址']);

const IMPORT_PROVIDER_ALIASES = {
  quark: 'quark', kuake: 'quark', '夸克': 'quark', '夸克网盘': 'quark',
  baidu: 'baidu', bdpan: 'baidu', baidupan: 'baidu', '百度': 'baidu', '百度网盘': 'baidu',
  uc: 'uc', ucpan: 'uc', ucdrive: 'uc', fastuc: 'uc', 'uc网盘': 'uc',
  xunlei: 'xunlei', thunder: 'xunlei', '迅雷': 'xunlei', '迅雷云盘': 'xunlei', '迅雷网盘': 'xunlei',
  aliyun: 'aliyun', alipan: 'aliyun', aliyundrive: 'aliyun', ali: 'aliyun', '阿里': 'aliyun', '阿里云盘': 'aliyun', '阿里网盘': 'aliyun',
  caiyun: 'caiyun', mobile: 'caiyun', '139': 'caiyun', yun139: 'caiyun', cmcc: 'caiyun', '移动': 'caiyun', '移动云盘': 'caiyun', '中国移动云盘': 'caiyun', '和彩云': 'caiyun',
  google: 'google_drive', gdrive: 'google_drive', google_drive: 'google_drive', googledrive: 'google_drive', 'google-drive': 'google_drive',
  '123pan': '123pan', pan123: '123pan', '123': '123pan', yun123: '123pan', '123592': '123pan', '123云盘': '123pan', '123网盘': '123pan',
  lanzou: 'lanzou', lanzoui: 'lanzou', lanzoux: 'lanzou', ilanzou: 'lanzou', '蓝奏': 'lanzou', '蓝奏云': 'lanzou',
  tianyi: 'tianyi', cloud189: 'tianyi', '189': 'tianyi', ctyun: 'tianyi', '天翼': 'tianyi', '天翼云盘': 'tianyi',
  '115': '115', pan115: '115', anxia: '115', '115网盘': '115', '115生活': '115',
  guangya: 'guangya', guangyapan: 'guangya', '光鸭': 'guangya', '光鸭云盘': 'guangya',
  wukong: 'wukong', wukongwp: 'wukong', wukongpan: 'wukong', '悟空': 'wukong', '悟空网盘': 'wukong',
  pikpak: 'pikpak', mypikpak: 'pikpak',
  feijipan: 'feijipan', feiji: 'feijipan', '小飞机': 'feijipan', '小飞机网盘': 'feijipan', '飞极': 'feijipan', '飞极网盘': 'feijipan',
};
const KNOWN_NETDISK_IMPORT_PROVIDERS = new Set(Object.values(IMPORT_PROVIDER_ALIASES));

function normalizeImportProvider(rawProvider = '', shareUrl = '') {
  const parsed = shareUrl ? parseShareUrlMultiDisk(shareUrl) : null;
  if (parsed && parsed.provider && parsed.provider !== 'unknown') {
    return parsed.provider;
  }
  const clean = String(rawProvider || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!clean) return '';
  if (IMPORT_PROVIDER_ALIASES[clean]) return IMPORT_PROVIDER_ALIASES[clean];
  return clean;
}

function parseCsvMatrix(csvText) {
  const clean = String(csvText || '').replace(/^\uFEFF/, '');
  if (!clean.trim()) return [];
  const rows = [];
  let row = [];
  let curr = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          curr += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        curr += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(curr.trim());
      curr = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(curr.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      curr = '';
    } else {
      curr += ch;
    }
  }
  row.push(curr.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function hasStandardCsvHeader(csvText) {
  const clean = String(csvText || '').replace(/^\uFEFF/, '').trimStart();
  if (!clean) return false;
  const firstLineEnd = clean.search(/\r?\n/);
  const firstLine = firstLineEnd >= 0 ? clean.slice(0, firstLineEnd) : clean;
  if (!firstLine.includes(',') || /https?:\/\//i.test(firstLine)) return false;
  const parsed = parseCsvMatrix(firstLine);
  if (!parsed.length) return false;
  const cols = parsed[0].map((h) => h.trim().toLowerCase());
  if (cols.length < 2) return false;
  return cols.some((h) => STANDARD_CSV_CORE_HEADERS.has(h));
}

function parseCsvListField(raw) {
  if (Array.isArray(raw)) return normalizeStringArray(raw);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return [...new Set(raw.split(/[,，;|\n]+/).map((s) => s.trim()).filter(Boolean))];
}

function parseSimpleCsv(csvText) {
  const matrix = parseCsvMatrix(csvText);
  if (matrix.length === 0) return [];

  const first = matrix[0].map((h) => h.trim().toLowerCase());
  const hasHeader =
    first.length >= 2 &&
    !first.some((h) => /https?:\/\//i.test(h)) &&
    first.some((h) => STANDARD_CSV_CORE_HEADERS.has(h));
  const startIdx = hasHeader ? 1 : 0;
  const headers = hasHeader ? first : ['title', 'url', 'passcode', 'category', 'aliases'];

  const rows = [];
  for (let i = startIdx; i < matrix.length; i++) {
    const cols = matrix[i];
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = cols[idx] || '';
    });
    rows.push(obj);
  }
  return rows;
}

export class LibraryStore {
  constructor({ db, vault, pool, crossDiskBridge = null, pushTargets = null, httpClient = null, eventBus = null } = {}) {
    this.db = db;
    this.vault = vault;
    this.pool = pool;
    this.crossDiskBridge = crossDiskBridge;
    this.pushTargets = pushTargets;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this.eventBus = eventBus;
    this._ensureCollectionSchema();
  }

  setPushTargets(pushTargets) {
    this.pushTargets = pushTargets || null;
  }

  setPromoManager(promoManager) {
    this.promoManager = promoManager || null;
  }

  /** 幂等迁移 library_items 大合集索引扩展列（兼容老库 0 破坏） */
  _ensureCollectionSchema() {
    if (!this.db || !this.db.db) return;
    try {
      const cols = this.db.db.prepare('PRAGMA table_info(library_items)').all();
      const names = new Set(cols.map((c) => c.name));
      if (!names.has('sub_items_json')) {
        this.db.db.exec("ALTER TABLE library_items ADD COLUMN sub_items_json TEXT NOT NULL DEFAULT '[]';");
      }
      if (!names.has('meta_json')) {
        this.db.db.exec("ALTER TABLE library_items ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}';");
      }
    } catch {
      // ignore if already migrated
    }
  }

  _serializeLink(row) {
    const status = row.status || 'unknown';
    const lastReason = row.last_reason || '';
    const savedNoShare = status === 'saved_no_share' || lastReason === 'saved_no_share_need_realname';
    return {
      id: row.id,
      itemId: row.item_id,
      provider: row.provider,
      providerName: getProviderMeta(row.provider)?.name || row.provider,
      shareUrl: row.share_url || '',
      passcode: row.passcode || '',
      clipboardToken: row.clipboard_token || '',
      accountId: row.account_id || '',
      status,
      savedNoShare,
      remotePath: row.remote_path || '',
      alive: row.alive === null || row.alive === undefined ? null : Boolean(row.alive),
      isVoid: savedNoShare ? false : Boolean(row.is_void),
      httpStatus: Number(row.http_status || 0),
      lastReason,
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
      const deadCount = links.filter((l) => !l.savedNoShare && (l.status === 'dead' || l.isVoid)).length;
      const savedNoShareCount = links.filter((l) => l.savedNoShare || l.status === 'saved_no_share').length;
      const needsPwdCount = links.filter((l) => !l.savedNoShare && l.status === 'needs_pwd').length;
      // P1-1：needs_pwd 未通过提取码核验前绝不计为 alive 存活绿灯
      const aliveCount = links.filter((l) => l.status === 'alive' || l.alive === true).length;
      const healthyChannelCount = aliveCount + savedNoShareCount;
      const healthStatus =
        links.length === 0
          ? 'no_links'
          : deadCount === 0 && healthyChannelCount > 0
            ? 'healthy'
            : deadCount > 0 && healthyChannelCount > 0
              ? 'degraded'
              : deadCount > 0
                ? 'dead'
                : needsPwdCount > 0
                  ? 'needs_pwd'
                  : 'unchecked';

      const meta = normalizeMetaObject(row.meta_json);
      const rawSubItems = safeJsonParse(row.sub_items_json, null);
      const subItems = normalizeSubItems(
        Array.isArray(rawSubItems) && rawSubItems.length > 0 ? rawSubItems : meta.subItems || []
      );
      const sizeBytes = Math.max(0, Number(row.size_bytes || 0));
      const sizeText = sizeBytes > 0 ? formatShareBytesHuman(sizeBytes) : String(meta.sizeText || '').trim();
      const collectionCount = subItems.length;
      const below800MbWarning = Boolean(sizeBytes > 0 && sizeBytes < VIP_REVENUE_THRESHOLD_BYTES);
      const above800MbQualified = Boolean(sizeBytes >= VIP_REVENUE_THRESHOLD_BYTES);
      const is10GbCollection = Boolean(sizeBytes >= LARGE_COLLECTION_THRESHOLD_BYTES);
      const volumeTierHint =
        sizeBytes <= 0
          ? '体积待测活识别'
          : is10GbCollection
            ? '≥10GB 高转化拉新大合集（享 30%~35% 会员高分成）'
            : above800MbQualified
              ? '≥800MB 已达标 30%~35% 会员分成门槛'
              : '低于 800MB：建议与同类资料拼包扩容至 >800MB 拉升 30%~35% 会员分成';

      return {
        id: row.id,
        title: row.title,
        aliases: safeJsonParse(row.aliases_json, []),
        category: row.category || 'other',
        tags: safeJsonParse(row.tags_json, []),
        summary: row.summary || '',
        sourceType: row.source_type || 'manual',
        localPath: row.local_path || '',
        sizeBytes,
        sizeText,
        below800MbWarning,
        above800MbQualified,
        is10GbCollection,
        volumeTierHint,
        fileCount: Number(row.file_count || 0),
        subItems,
        collectionCount,
        subItemsCount: collectionCount,
        meta,
        googleBackupStatus: row.google_backup_status || 'none',
        googleBackupPath: row.google_backup_path || '',
        opcHandoffStatus: row.opc_handoff_status || 'none',
        opcHandoffAt: row.opc_handoff_at || null,
        isDemo: Boolean(row.is_demo),
        links,
        healthStatus,
        deadLinkCount: deadCount,
        aliveLinkCount: aliveCount,
        needsPwdLinkCount: needsPwdCount,
        savedNoShareCount,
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

  searchItems(query = '', options = {}) {
    return this.listItems({ ...(options || {}), query });
  }

  listItems({ query = '', category = 'all', provider = '', health = '', limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(5000, Number(limit || 100)));
    const kw = String(query || '').trim().toLowerCase();
    const hasPostFilter = Boolean(kw || provider || (health && health !== 'all'));

    let sql = 'SELECT * FROM library_items WHERE 1=1';
    const params = [];
    if (category && category !== 'all') {
      sql += ' AND category = ?';
      params.push(String(category).trim().toLowerCase());
    }
    sql += ' ORDER BY updated_at DESC';
    if (!hasPostFilter) {
      sql += ' LIMIT ?';
      params.push(safeLimit);
    }

    const rows = this.db.db.prepare(sql).all(...params);
    let items = this._hydrateItems(rows);

    if (kw) {
      const tokens = kw.split(/\s+/).filter(Boolean);
      const matched = [];
      for (const it of items) {
        const titleLow = String(it.title || '').toLowerCase();
        const titleHit = titleLow.includes(kw) || (tokens.length > 1 && tokens.every((t) => titleLow.includes(t)));
        const baseHay = [it.title, it.summary, it.category, ...it.aliases, ...it.tags, ...it.links.map((l) => l.shareUrl)]
          .join(' ')
          .toLowerCase();
        const baseHit = baseHay.includes(kw) || (tokens.length > 1 && tokens.every((t) => baseHay.includes(t)));
        const matchedSubItem = findMatchedSubItem(it.subItems, kw, tokens);
        if (!baseHit && !matchedSubItem) continue;
        const isCollectionMatch = Boolean(matchedSubItem && !titleHit);
        matched.push({
          ...it,
          matchedSubItem,
          isCollectionMatch,
          subItemsCount: it.subItems.length,
        });
      }
      items = matched;
    }
    if (provider) {
      const pLower = String(provider).trim().toLowerCase();
      items = items.filter((it) => it.providers.includes(pLower));
    }
    if (health && health !== 'all') {
      items = items.filter((it) => it.healthStatus === health);
    }
    if (hasPostFilter && items.length > safeLimit) {
      items = items.slice(0, safeLimit);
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
    const subItems = normalizeSubItems(input.subItems ?? input.sub_items ?? []);
    const sizeBytes = Math.max(0, Number(input.sizeBytes ?? input.size_bytes ?? 0));
    const sizeText = String(input.sizeText ?? input.size_text ?? '').trim() || (sizeBytes > 0 ? formatShareBytesHuman(sizeBytes) : '');
    const meta = normalizeMetaObject(input.meta ?? input.metaJson);
    if (sizeText) meta.sizeText = sizeText;
    if (subItems.length > 0) meta.collectionCount = subItems.length;

    this.db.db
      .prepare(
        `INSERT INTO library_items (
          id, title, aliases_json, category, tags_json, summary, source_type, local_path,
          size_bytes, file_count, sub_items_json, meta_json, google_backup_status, google_backup_path, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        sizeBytes,
        Math.max(0, Number(input.fileCount || 0)),
        JSON.stringify(subItems),
        JSON.stringify(meta),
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

    this.db.logAudit({ actor: 'user', action: 'library.item.create', target: id, detail: { title, category, subItemsCount: subItems.length } });
    return this.getItem(id);
  }

  _upsertLinkToItem(itemId, link = {}) {
    const rawShareUrl = String(link.shareUrl || link.share_url || link.url || '').trim();
    const shareUrl = rawShareUrl ? canonicalizeShareUrl(rawShareUrl) : '';
    const status = String(link.status || 'unknown').trim();
    const isSavedNoShare = status === 'saved_no_share' || link.savedNoShare === true;
    const parsedUrl = rawShareUrl ? parseShareUrlMultiDisk(rawShareUrl) : null;
    const provider = String(link.provider || (shareUrl ? detectNetdiskProvider(shareUrl) : '')).trim().toLowerCase();
    const passcode = String(link.passcode || link.pwd || link.password || link.extract_code || parsedUrl?.passcode || '').trim();
    const clipboardToken = String(link.clipboardToken || link.clipboard_token || '').trim();
    if (!shareUrl && !(isSavedNoShare && provider)) return { id: null, added: false, updated: false };

    const remotePath = String(link.remotePath || link.remote_path || '').trim();
    const lastReason = String(
      link.lastReason || link.last_reason || (isSavedNoShare ? 'saved_no_share_need_realname' : '')
    ).trim();
    const ts = nowIso();

    if (shareUrl) {
      let existing = this.db.db
        .prepare('SELECT * FROM library_links WHERE item_id = ? AND share_url = ?')
        .get(itemId, shareUrl);
      if (!existing) {
        const incomingKeys = new Set(buildShareDedupeKeys(shareUrl));
        if (incomingKeys.size > 0) {
          const siblings = this.db.db
            .prepare("SELECT * FROM library_links WHERE item_id = ? AND share_url != ''")
            .all(itemId);
          existing = siblings.find((row) =>
            buildShareDedupeKeys(row.share_url).some((k) => incomingKeys.has(k))
          ) || null;
        }
      }
      if (existing) {
        let updated = false;
        const nextPasscode = !String(existing.passcode || '').trim() && passcode ? passcode : existing.passcode;
        if (nextPasscode !== existing.passcode) updated = true;
        const nextClipToken =
          clipboardToken && clipboardToken !== String(existing.clipboard_token || '')
            ? clipboardToken
            : String(existing.clipboard_token || '');
        if (nextClipToken !== String(existing.clipboard_token || '')) updated = true;
        const nextRemotePath = !String(existing.remote_path || '').trim() && remotePath ? remotePath : String(existing.remote_path || '');
        if (nextRemotePath !== String(existing.remote_path || '')) updated = true;
        const canUpgradeStatus =
          (!existing.status || existing.status === 'unknown' || existing.status === 'unchecked') &&
          status &&
          status !== 'unknown' &&
          status !== 'unchecked';
        const nextStatus = canUpgradeStatus ? status : existing.status;
        if (nextStatus !== existing.status) updated = true;
        const nextAlive =
          canUpgradeStatus && link.alive !== undefined && link.alive !== null
            ? (link.alive ? 1 : 0)
            : existing.alive;
        if (updated) {
          this.db.db
            .prepare(
              'UPDATE library_links SET passcode = ?, clipboard_token = ?, remote_path = ?, status = ?, alive = ?, updated_at = ? WHERE id = ?'
            )
            .run(nextPasscode, nextClipToken, nextRemotePath, nextStatus, nextAlive, ts, existing.id);
        }
        return { id: existing.id, added: false, updated };
      }
    } else if (isSavedNoShare) {
      const existingSaved = this.db.db
        .prepare("SELECT id FROM library_links WHERE item_id = ? AND provider = ? AND status = 'saved_no_share'")
        .get(itemId, provider);
      if (existingSaved) {
        this.db.db
          .prepare('UPDATE library_links SET remote_path = ?, last_reason = ?, account_id = ?, updated_at = ? WHERE id = ?')
          .run(remotePath, lastReason, String(link.accountId || link.account_id || '').trim(), ts, existingSaved.id);
        return { id: existingSaved.id, added: false, updated: true };
      }
    }

    const id = createId('lnk');
    this.db.db
      .prepare(
        `INSERT INTO library_links (
          id, item_id, provider, share_url, passcode, clipboard_token, account_id, status, alive, is_void, last_reason, remote_path, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        itemId,
        provider || 'unknown',
        shareUrl,
        passcode,
        clipboardToken,
        String(link.accountId || link.account_id || '').trim(),
        isSavedNoShare ? 'saved_no_share' : status,
        isSavedNoShare ? null : (link.alive === undefined || link.alive === null ? null : link.alive ? 1 : 0),
        isSavedNoShare ? 0 : (link.isVoid ? 1 : 0),
        lastReason,
        remotePath,
        ts,
        ts
      );
    return { id, added: true, updated: false };
  }

  addLinkToItem(itemId, link = {}) {
    return this._upsertLinkToItem(itemId, link).id;
  }

  /** 构建全库分享链接与来源链接的规范化去重索引（严保 Base62 大小写 + 移动 #/ 路由） */
  _buildGlobalShareIndex() {
    const index = new Map();
    const linkRows = this.db.db
      .prepare("SELECT item_id, share_url FROM library_links WHERE share_url != ''")
      .all();
    for (const row of linkRows) {
      for (const key of buildShareDedupeKeys(row.share_url)) {
        if (!index.has(key)) index.set(key, row.item_id);
      }
    }
    const itemRows = this.db.db
      .prepare("SELECT id, meta_json FROM library_items WHERE meta_json != '{}' AND meta_json != ''")
      .all();
    for (const row of itemRows) {
      const meta = normalizeMetaObject(row.meta_json);
      const srcUrls = [];
      if (typeof meta.sourceShareUrl === 'string' && meta.sourceShareUrl.trim()) {
        srcUrls.push(meta.sourceShareUrl.trim());
      }
      if (Array.isArray(meta.sourceShareUrls)) {
        for (const u of meta.sourceShareUrls) {
          if (typeof u === 'string' && u.trim()) srcUrls.push(u.trim());
        }
      }
      for (const u of srcUrls) {
        for (const key of buildShareDedupeKeys(u)) {
          if (!index.has(key)) index.set(key, row.id);
        }
      }
    }
    return index;
  }

  /** 按规范化标题在资料库中定位已有条目 ID（P1-7 根治重复入库产生多行重复标题） */
  findItemIdByNormalizedTitle(rawTitle = '') {
    const key = normalizeLibraryTitleForDedupe(rawTitle);
    if (!key || key.length < 2) return null;
    const rows = this.db.db
      .prepare('SELECT id, title, size_bytes, is_demo, created_at FROM library_items ORDER BY is_demo ASC, size_bytes DESC, created_at ASC')
      .all();
    for (const r of rows) {
      if (normalizeLibraryTitleForDedupe(r.title) === key) {
        return r.id;
      }
    }
    return null;
  }

  /** 按规范化 URL 或分享码在全库查找已存在条目 ID */
  findItemIdByShareUrls(urls = []) {
    const list = (Array.isArray(urls) ? urls : [urls]).map((u) => String(u || '').trim()).filter(Boolean);
    if (!list.length) return null;
    const index = this._buildGlobalShareIndex();
    for (const u of list) {
      for (const key of buildShareDedupeKeys(u)) {
        if (index.has(key)) return index.get(key);
      }
    }
    return null;
  }

  /**
   * 按自有网盘来源指纹（sourceAccountId + sourceEntries）查找已存在资料库条目 ID：
   * 支持 `cloud_cross_disk` 写入的 `meta.sourceFingerprint`，
   * 以及 `05 云盘管理 -> 生成分享链并入库` 写入的 `meta.sourceAccountId + meta.sourceEntries`。
   */
  findItemIdBySourceFingerprint(sourceAccountId = '', sourceEntries = []) {
    let aid = '';
    let list = [];
    if (sourceAccountId && typeof sourceAccountId === 'object' && !Array.isArray(sourceAccountId)) {
      aid = String(sourceAccountId.sourceAccountId || sourceAccountId.accountId || '').trim();
      list = Array.isArray(sourceAccountId.sourceEntries)
        ? sourceAccountId.sourceEntries
        : Array.isArray(sourceAccountId.entries)
          ? sourceAccountId.entries
          : Array.isArray(sourceAccountId.items)
            ? sourceAccountId.items
            : [];
    } else {
      aid = String(sourceAccountId || '').trim();
      list = Array.isArray(sourceEntries) ? sourceEntries : [];
    }
    const targetFp = buildOwnedSourceFingerprint(aid, list);
    if (!targetFp) return null;

    const targetIdSet = new Set();
    const targetPathSet = new Set();
    for (const e of list) {
      if (!e || typeof e !== 'object') continue;
      const fid = String(e.fid ?? e.fileId ?? e.id ?? e.fsId ?? e.fs_id ?? '').trim();
      const rawPath = String(e.path || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
      if (fid) targetIdSet.add(fid);
      if (rawPath) targetPathSet.add(rawPath);
    }

    const rows = this.db.db
      .prepare("SELECT id, meta_json FROM library_items WHERE meta_json != '{}' AND meta_json != '' ORDER BY updated_at DESC")
      .all();
    for (const row of rows) {
      const meta = normalizeMetaObject(row.meta_json);
      if (meta.sourceFingerprint && String(meta.sourceFingerprint) === targetFp) {
        return row.id;
      }
      if (Array.isArray(meta.sourceFingerprints) && meta.sourceFingerprints.includes(targetFp)) {
        return row.id;
      }
      if (String(meta.sourceAccountId || '').trim() === aid && Array.isArray(meta.sourceEntries) && meta.sourceEntries.length > 0) {
        const rowFp = buildOwnedSourceFingerprint(aid, meta.sourceEntries);
        if (rowFp && rowFp === targetFp) return row.id;
        if (meta.sourceEntries.length === list.length) {
          const allMatch = meta.sourceEntries.every((me) => {
            const mFid = String(me?.fid ?? me?.fileId ?? me?.id ?? '').trim();
            const mPath = String(me?.path || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
            return (mFid && targetIdSet.has(mFid)) || (mPath && targetPathSet.has(mPath));
          });
          if (allMatch) return row.id;
        }
      }
    }
    return null;
  }

  /** 将新链接与元数据去重合并回已有资料库条目（合并 tags/aliases/links/meta 并补全缺失 summary/passcode） */
  mergeIntoExistingItem(
    itemId,
    {
      links = [],
      tags = [],
      aliases = [],
      summary = '',
      subItems = [],
      sizeBytes = 0,
      sizeText = '',
      fileCount = 0,
      meta = null,
      googleBackupStatus = '',
      googleBackupPath = '',
      localPath = undefined,
    } = {}
  ) {
    const cleanId = String(itemId || '').trim();
    if (!cleanId) return null;
    const existing = this.db.db.prepare('SELECT * FROM library_items WHERE id = ?').get(cleanId);
    if (!existing) return null;

    let changed = false;

    const existingTags = normalizeStringArray(safeJsonParse(existing.tags_json, []));
    const incomingTags = normalizeStringArray(tags);
    const mergedTags = [...new Set([...existingTags, ...incomingTags])];
    if (mergedTags.length !== existingTags.length) changed = true;

    const existingAliases = normalizeStringArray(safeJsonParse(existing.aliases_json, []));
    const incomingAliases = normalizeStringArray(aliases);
    const mergedAliases = [...new Set([...existingAliases, ...incomingAliases])];
    if (mergedAliases.length !== existingAliases.length) changed = true;

    const existingSummary = String(existing.summary || '').trim();
    const incomingSummary = String(summary || '').trim();
    const nextSummary = existingSummary || incomingSummary;
    if (nextSummary !== existingSummary) changed = true;

    const existingSubItems = normalizeSubItems(safeJsonParse(existing.sub_items_json, []));
    const incomingSubItems = normalizeSubItems(subItems);
    const mergedSubItems = incomingSubItems.length > 0
      ? normalizeSubItems([...existingSubItems, ...incomingSubItems])
      : existingSubItems;
    if (mergedSubItems.length !== existingSubItems.length) changed = true;

    const prevSizeBytes = Math.max(0, Number(existing.size_bytes || 0));
    const incSizeBytes = Math.max(0, Number(sizeBytes || 0));
    const nextSizeBytes = incSizeBytes > prevSizeBytes ? incSizeBytes : prevSizeBytes;
    if (nextSizeBytes !== prevSizeBytes) changed = true;

    const prevFileCount = Math.max(0, Number(existing.file_count || 0));
    const incFileCount = Math.max(0, Number(fileCount || 0));
    const nextFileCount = incFileCount > prevFileCount ? incFileCount : prevFileCount;
    if (nextFileCount !== prevFileCount) changed = true;

    const prevMeta = normalizeMetaObject(existing.meta_json);
    const nextMeta = { ...prevMeta };
    const incMeta = meta && typeof meta === 'object' && !Array.isArray(meta) ? normalizeMetaObject(meta) : {};
    for (const [k, v] of Object.entries(incMeta)) {
      if (v === undefined || v === null || v === '') continue;
      if (k === 'sourceShareUrls' && Array.isArray(v)) {
        const prevArr = Array.isArray(nextMeta.sourceShareUrls) ? nextMeta.sourceShareUrls : [];
        const mergedArr = [...new Set([...prevArr, ...v.map((x) => canonicalizeShareUrl(x)).filter(Boolean)])];
        if (mergedArr.length !== prevArr.length) {
          nextMeta.sourceShareUrls = mergedArr;
          changed = true;
        }
        continue;
      }
      if (JSON.stringify(nextMeta[k]) !== JSON.stringify(v)) {
        nextMeta[k] = v;
        changed = true;
      }
    }
    const cleanSizeText = String(sizeText || '').trim();
    if (!nextMeta.sizeText && (cleanSizeText || nextSizeBytes > 0)) {
      nextMeta.sizeText = cleanSizeText || formatShareBytesHuman(nextSizeBytes);
      changed = true;
    }
    if (mergedSubItems.length > 0 && nextMeta.collectionCount !== mergedSubItems.length) {
      nextMeta.collectionCount = mergedSubItems.length;
      changed = true;
    }

    const nextGoogleStatus = googleBackupStatus === 'backed_up' ? 'backed_up' : existing.google_backup_status;
    const nextGooglePath =
      googleBackupStatus === 'backed_up' && googleBackupPath ? String(googleBackupPath) : existing.google_backup_path;
    const nextLocalPath = localPath !== undefined && String(localPath).trim() ? String(localPath).trim() : existing.local_path;
    if (
      nextGoogleStatus !== existing.google_backup_status ||
      nextGooglePath !== existing.google_backup_path ||
      nextLocalPath !== existing.local_path
    ) {
      changed = true;
    }

    const list = Array.isArray(links) ? links : [];
    for (const l of list) {
      if (!l || typeof l !== 'object') continue;
      const shareUrl = String(l.shareUrl || l.share_url || l.url || '').trim();
      const provider = String(l.provider || (shareUrl ? detectNetdiskProvider(shareUrl) : '')).trim().toLowerCase();
      if (shareUrl && provider && l.status !== 'saved_no_share') {
        const delInfo = this.db.db
          .prepare(
            "DELETE FROM library_links WHERE item_id = ? AND provider = ? AND (status = 'saved_no_share' OR status = 'dead' OR is_void = 1)"
          )
          .run(cleanId, provider);
        if (delInfo && delInfo.changes > 0) changed = true;
      }
      const res = this._upsertLinkToItem(cleanId, l);
      if (res.added || res.updated) changed = true;
    }

    if (changed) {
      this.db.db
        .prepare(
          `UPDATE library_items
           SET aliases_json = ?, tags_json = ?, summary = ?, local_path = ?,
               size_bytes = ?, file_count = ?, sub_items_json = ?, meta_json = ?,
               google_backup_status = ?, google_backup_path = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          JSON.stringify(mergedAliases),
          JSON.stringify(mergedTags),
          nextSummary,
          nextLocalPath,
          nextSizeBytes,
          nextFileCount,
          JSON.stringify(mergedSubItems),
          JSON.stringify(nextMeta),
          nextGoogleStatus,
          nextGooglePath,
          nowIso(),
          cleanId
        );
    }

    return { item: this.getItem(cleanId), changed };
  }

  /** 将增量补跑产出的新网盘链接合并回已有资料库条目（绝不重复建卡；若同盘产出了有效公开链，自动升级替换旧的 saved_no_share / dead 记录） */
  mergeLinksToItem(itemId, { links = [], googleBackupStatus = '', googleBackupPath = '', localPath = undefined } = {}) {
    const cleanId = String(itemId || '').trim();
    if (!cleanId) return null;
    const existing = this.db.db.prepare('SELECT * FROM library_items WHERE id = ?').get(cleanId);
    if (!existing) return null;

    const list = Array.isArray(links) ? links : [];
    for (const l of list) {
      if (!l || typeof l !== 'object') continue;
      const shareUrl = String(l.shareUrl || l.share_url || l.url || '').trim();
      const provider = String(l.provider || (shareUrl ? detectNetdiskProvider(shareUrl) : '')).trim().toLowerCase();
      if (shareUrl && provider && l.status !== 'saved_no_share') {
        // 新产出了该盘有效公开分享链：清理同盘旧的 saved_no_share 或死链占位
        this.db.db
          .prepare("DELETE FROM library_links WHERE item_id = ? AND provider = ? AND (status = 'saved_no_share' OR status = 'dead' OR is_void = 1)")
          .run(cleanId, provider);
      }
      this.addLinkToItem(cleanId, l);
    }

    const nextGoogleStatus = googleBackupStatus === 'backed_up' ? 'backed_up' : existing.google_backup_status;
    const nextGooglePath = googleBackupStatus === 'backed_up' && googleBackupPath ? String(googleBackupPath) : existing.google_backup_path;
    const nextLocalPath = localPath !== undefined ? String(localPath) : existing.local_path;
    const ts = nowIso();
    this.db.db
      .prepare('UPDATE library_items SET google_backup_status = ?, google_backup_path = ?, local_path = ?, updated_at = ? WHERE id = ?')
      .run(nextGoogleStatus, nextGooglePath, nextLocalPath, ts, cleanId);

    const updated = this.getItem(cleanId);
    if (this.eventBus) {
      this.eventBus.emit('library.update', { action: 'merged_links', itemId: cleanId, addedCount: list.length });
    }
    return updated;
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
    const nextSizeBytes =
      patch.sizeBytes !== undefined || patch.size_bytes !== undefined
        ? Math.max(0, Number(patch.sizeBytes ?? patch.size_bytes ?? 0))
        : Math.max(0, Number(existing.size_bytes || 0));
    const nextFileCount =
      patch.fileCount !== undefined || patch.file_count !== undefined
        ? Math.max(0, Number(patch.fileCount ?? patch.file_count ?? 0))
        : Math.max(0, Number(existing.file_count || 0));
    const hasSubItemsPatch = patch.subItems !== undefined || patch.sub_items !== undefined;
    const existingSubItems = normalizeSubItems(safeJsonParse(existing.sub_items_json, []));
    const nextSubItemsArr = hasSubItemsPatch
      ? normalizeSubItems(patch.subItems ?? patch.sub_items ?? [])
      : existingSubItems;
    const nextSubItemsJson = JSON.stringify(nextSubItemsArr);

    const prevMeta = normalizeMetaObject(existing.meta_json);
    const patchMeta = patch.meta !== undefined ? normalizeMetaObject(patch.meta) : null;
    const nextMetaObj = patchMeta ? { ...prevMeta, ...patchMeta } : { ...prevMeta };
    if (patch.sizeText !== undefined || patch.size_text !== undefined) {
      nextMetaObj.sizeText = String(patch.sizeText ?? patch.size_text ?? '').trim();
    } else if (nextSizeBytes > 0) {
      nextMetaObj.sizeText = formatShareBytesHuman(nextSizeBytes);
    }
    if (hasSubItemsPatch) {
      nextMetaObj.collectionCount = nextSubItemsArr.length;
    }
    const nextMetaJson = JSON.stringify(nextMetaObj);

    const nextGoogleStatus = patch.googleBackupStatus !== undefined ? String(patch.googleBackupStatus) : existing.google_backup_status;
    const nextGooglePath = patch.googleBackupPath !== undefined ? String(patch.googleBackupPath) : existing.google_backup_path;

    this.db.db
      .prepare(
        `UPDATE library_items
         SET title = ?, aliases_json = ?, category = ?, tags_json = ?, summary = ?,
             local_path = ?, size_bytes = ?, file_count = ?, sub_items_json = ?, meta_json = ?,
             google_backup_status = ?, google_backup_path = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextTitle,
        nextAliases,
        nextCategory,
        nextTags,
        nextSummary,
        nextLocalPath,
        nextSizeBytes,
        nextFileCount,
        nextSubItemsJson,
        nextMetaJson,
        nextGoogleStatus,
        nextGooglePath,
        nowIso(),
        id
      );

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

  /** 批量导入（自动识别纯文本链接混排 / CSV / JSON；全局按规范化 URL + 分享码去重合并，严保 Base62 大小写与移动 #/ 路由） */
  importBatch({ format = 'auto', content = '', text = '', items = null, defaultCategory = '' } = {}) {
    let parsedRecords = [];
    let manifestSchema = '';

    if (Array.isArray(items)) {
      parsedRecords = items;
    } else {
      const raw = String(content || text || '').trim();
      if (!raw) {
        return {
          ok: false,
          added: 0,
          merged: 0,
          skipped: 0,
          importedCount: 0,
          mergedCount: 0,
          skippedCount: 0,
          items: [],
          message: '导入内容不能为空',
        };
      }

      const fmt = String(format || 'auto').toLowerCase();
      const isStandardCsv = hasStandardCsvHeader(raw);
      if (fmt === 'json' || (fmt === 'auto' && (raw.startsWith('[') || raw.startsWith('{')))) {
        const obj = JSON.parse(raw);
        if (obj && typeof obj === 'object' && !Array.isArray(obj) && typeof obj.schema === 'string') {
          manifestSchema = obj.schema.trim();
        }
        parsedRecords = Array.isArray(obj)
          ? obj
          : Array.isArray(obj.items)
            ? obj.items
            : Array.isArray(obj.records)
              ? obj.records
              : [obj];
      } else if (
        fmt === 'csv' ||
        (fmt === 'auto' &&
          (isStandardCsv ||
            (raw.includes(',') && raw.split(/\r?\n/).length >= 2 && /https?:\/\//i.test(raw) && !raw.includes('链接：'))))
      ) {
        const rows = parseSimpleCsv(raw);
        parsedRecords = rows
          .map((r) => {
            const hasLinkCol =
              Object.prototype.hasOwnProperty.call(r, 'url') ||
              Object.prototype.hasOwnProperty.call(r, 'share_url') ||
              Object.prototype.hasOwnProperty.call(r, 'shareurl') ||
              Object.prototype.hasOwnProperty.call(r, '链接地址') ||
              Object.prototype.hasOwnProperty.call(r, '链接');
            const rawShareUrl = String(r.url || r.share_url || r.shareurl || r['链接地址'] || r['链接'] || '').trim();
            const shareUrl = rawShareUrl && /^https?:\/\//i.test(rawShareUrl) ? canonicalizeShareUrl(rawShareUrl) : '';
            if (hasLinkCol && !shareUrl) return null;
            const passcode = r.passcode || r.pwd || r.extract_code || r['提取码'] || '';
            const rawPlat = r.provider || r['来源平台'] || r['网盘'] || r['平台'] || '';
            const provider = normalizeImportProvider(rawPlat, shareUrl);
            if (hasLinkCol && !KNOWN_NETDISK_IMPORT_PROVIDERS.has(provider)) return null;
            const source = r.source || r.source_group || r.sourcegroup || r.origin || r['来源群'] || r['来源'] || '';
            const csvMeta = {};
            if (source) csvMeta.source = source;
            if (r.source_group || r.sourcegroup || r['来源群']) {
              csvMeta.sourceGroup = r.source_group || r.sourcegroup || r['来源群'];
            }
            if (r.license_grade || r.licensegrade || r['开源许可'] || r['许可']) {
              csvMeta.licenseGrade = r.license_grade || r.licensegrade || r['开源许可'] || r['许可'];
            }
            if (r.discovered_at || r.discoveredat || r['发现时间']) {
              csvMeta.discoveredAt = r.discovered_at || r.discoveredat || r['发现时间'];
            }
            return {
              title: r.title || r.name || r['标题'] || '未命名导入资料',
              category: r.category || r['分类'] || defaultCategory,
              aliases: parseCsvListField(r.aliases || r['别名'] || ''),
              tags: parseCsvListField(r.tags || r['标签'] || ''),
              summary: r.summary || r.description || r.note || r['中文简介'] || r['简介'] || r['说明'] || r['备注'] || '',
              meta: csvMeta,
              links: shareUrl ? [{ shareUrl, passcode, provider }] : [],
            };
          })
          .filter((r) => Boolean(r) && (r.links.length > 0 || r.title !== '未命名导入资料'));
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

    const globalIndex = this._buildGlobalShareIndex();
    const indexItemLinks = (itemId, linkList = [], metaObj = {}) => {
      for (const l of linkList) {
        const u = String(l?.shareUrl || l?.share_url || l?.url || '').trim();
        if (!u) continue;
        for (const k of buildShareDedupeKeys(u)) {
          if (!globalIndex.has(k)) globalIndex.set(k, itemId);
        }
      }
      if (metaObj && typeof metaObj === 'object') {
        const srcs = [metaObj.sourceShareUrl, ...(Array.isArray(metaObj.sourceShareUrls) ? metaObj.sourceShareUrls : [])];
        for (const u of srcs) {
          if (!u) continue;
          for (const k of buildShareDedupeKeys(u)) {
            if (!globalIndex.has(k)) globalIndex.set(k, itemId);
          }
        }
      }
    };

    let added = 0;
    let merged = 0;
    let skipped = 0;
    const touchedById = new Map();

    for (const rawRec of parsedRecords) {
      const rec = typeof rawRec === 'string' ? { shareUrl: rawRec } : rawRec;
      if (!rec || typeof rec !== 'object') {
        skipped += 1;
        continue;
      }
      const title = String(rec.title || rec.name || '').trim();
      const singleUrl = String(rec.shareUrl || rec.share_url || rec.url || '').trim();
      const rawLinks = Array.isArray(rec.links) && rec.links.length > 0
        ? rec.links
        : singleUrl
          ? [
              {
                shareUrl: singleUrl,
                passcode: rec.passcode || rec.pwd || rec.extract_code || rec.password || '',
                provider: rec.provider || '',
              },
            ]
          : [];
      const normalizedLinks = rawLinks
        .map((l) => {
          const itemObj = typeof l === 'string' ? { shareUrl: l } : l;
          if (!itemObj || typeof itemObj !== 'object') return null;
          const u = String(itemObj.shareUrl || itemObj.share_url || itemObj.url || '').trim();
          const canonical = u ? canonicalizeShareUrl(u) : '';
          if (!canonical) return null;
          const parsed = parseShareUrlMultiDisk(u);
          return {
            ...itemObj,
            shareUrl: canonical,
            provider: normalizeImportProvider(itemObj.provider || '', canonical) || (parsed.provider && parsed.provider !== 'unknown' ? parsed.provider : ''),
            passcode: String(itemObj.passcode || itemObj.pwd || itemObj.extract_code || itemObj.password || parsed.passcode || '').trim(),
          };
        })
        .filter(Boolean);

      if (!title && normalizedLinks.length === 0) {
        skipped += 1;
        continue;
      }

      const recMeta = normalizeMetaObject(rec.meta ?? rec.metaJson);
      if (manifestSchema && !recMeta.manifestSchema) recMeta.manifestSchema = manifestSchema;
      if (rec.source && !recMeta.source) recMeta.source = String(rec.source).trim();
      if ((rec.sourceGroup || rec.source_group) && !recMeta.source) recMeta.source = String(rec.sourceGroup || rec.source_group).trim();
      if ((rec.sourceGroup || rec.source_group) && !recMeta.sourceGroup) recMeta.sourceGroup = String(rec.sourceGroup || rec.source_group).trim();
      if (rec.origin && !recMeta.source) recMeta.source = String(rec.origin).trim();
      if ((rec.licenseGrade || rec.license_grade) && !recMeta.licenseGrade) recMeta.licenseGrade = String(rec.licenseGrade || rec.license_grade).trim();
      if ((rec.discoveredAt || rec.discovered_at) && !recMeta.discoveredAt) recMeta.discoveredAt = String(rec.discoveredAt || rec.discovered_at).trim();
      if (rec.mentionCount !== undefined && recMeta.mentionCount === undefined) recMeta.mentionCount = Number(rec.mentionCount || 1);

      let matchedItemId = null;
      for (const l of normalizedLinks) {
        for (const k of buildShareDedupeKeys(l.shareUrl)) {
          if (globalIndex.has(k)) {
            matchedItemId = globalIndex.get(k);
            break;
          }
        }
        if (matchedItemId) break;
      }
      if (!matchedItemId && title) {
        matchedItemId = this.findItemIdByNormalizedTitle(title);
      }

      if (matchedItemId) {
        const mergeRes = this.mergeIntoExistingItem(matchedItemId, {
          links: normalizedLinks,
          tags: rec.tags || [],
          aliases: rec.aliases || [],
          summary: rec.summary || rec.description || rec.note || '',
          subItems: rec.subItems || rec.sub_items || [],
          sizeBytes: Number(rec.sizeBytes || rec.size_bytes || 0),
          sizeText: rec.sizeText || rec.size_text || '',
          meta: recMeta,
        });
        if (mergeRes?.item) {
          indexItemLinks(mergeRes.item.id, normalizedLinks, recMeta);
          if (mergeRes.changed) {
            merged += 1;
            touchedById.set(mergeRes.item.id, mergeRes.item);
          } else {
            skipped += 1;
          }
        } else {
          skipped += 1;
        }
        continue;
      }

      const created = this.createItem({
        title: title || `未命名资料_${Date.now().toString(36)}`,
        aliases: rec.aliases || [],
        subItems: rec.subItems || rec.sub_items || [],
        sizeBytes: Number(rec.sizeBytes || rec.size_bytes || 0),
        sizeText: rec.sizeText || rec.size_text || '',
        category: rec.category || defaultCategory || '',
        tags: rec.tags || [],
        summary: rec.summary || rec.description || rec.note || '',
        meta: recMeta,
        sourceType: 'import',
        links: normalizedLinks,
      });
      added += 1;
      touchedById.set(created.id, created);
      indexItemLinks(created.id, created.links, created.meta);
    }

    return {
      ok: true,
      added,
      merged,
      skipped,
      importedCount: added,
      mergedCount: merged,
      skippedCount: skipped,
      items: [...touchedById.values()],
    };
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
            subItems: it.subItems || [],
            collectionCount: (it.subItems || []).length,
            sizeBytes: Number(it.sizeBytes || 0),
            sizeText: it.sizeText || '',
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

    if (fmt === 'markdown' || fmt === 'promo' || fmt === 'text') {
      const md = this.generatePromoCopy({ itemIds: items.map((i) => i.id), style: fmt === 'promo' ? 'community' : 'clean' }).text;
      return {
        ok: true,
        format: fmt,
        contentType: fmt === 'markdown' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
        content: md,
        text: md,
        total: items.length,
      };
    }

    return { ok: true, format: 'json', contentType: 'application/json; charset=utf-8', data: { exportedAt: nowIso(), total: items.length, items } };
  }

  /** 一键批量测活全库或指定资料的所有网盘链接（自动跳过 saved_no_share 等无公开分享链的存盘记录） */
  async checkAllLinks({ itemIds = [], concurrency = 5 } = {}) {
    let allRows;
    if (Array.isArray(itemIds) && itemIds.length > 0) {
      const placeholders = itemIds.map(() => '?').join(',');
      allRows = this.db.db.prepare(`SELECT * FROM library_links WHERE item_id IN (${placeholders})`).all(...itemIds);
    } else {
      allRows = this.db.db.prepare('SELECT * FROM library_links').all();
    }

    const rows = allRows.filter((r) => r.status !== 'saved_no_share' && Boolean(String(r.share_url || '').trim()));
    const skippedSavedNoShareCount = allRows.length - rows.length;

    if (rows.length === 0) {
      return {
        ok: true,
        checkedCount: 0,
        aliveCount: 0,
        deadCount: 0,
        sourceDeletedCount: 0,
        unknownCount: 0,
        skippedSavedNoShareCount,
        deadItemIds: [],
        results: [],
      };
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
    let needsPwdCount = 0;
    let deadCount = 0;
    let unknownCount = 0;
    let sourceDeletedCount = 0;
    const results = [];
    const touchedItemIds = new Set();

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      touchedItemIds.add(r.item_id);
      const p = probes[i] || { status: 'unknown', alive: null, is_void: false, http_status: 0, reason: 'probe_empty' };
      const aliveVal = p.alive === null || p.alive === undefined ? null : p.alive ? 1 : 0;
      updateStmt.run(p.status, aliveVal, p.is_void ? 1 : 0, Number(p.http_status || 0), String(p.reason || ''), ts, ts, r.id);

      // 若测活顺带探测到了真实文件大小且主条目 size_bytes 仍为 0，自动回填修复 size_bytes=0
      if (Number(p.sizeBytes || 0) > 0) {
        try {
          const itemRow = this.db.db.prepare('SELECT size_bytes, file_count, meta_json FROM library_items WHERE id = ?').get(r.item_id);
          if (itemRow && Number(itemRow.size_bytes || 0) <= 0) {
            const nextMeta = normalizeMetaObject(itemRow.meta_json);
            nextMeta.sizeText = p.sizeText || formatShareBytesHuman(p.sizeBytes);
            this.db.db
              .prepare('UPDATE library_items SET size_bytes = ?, file_count = MAX(file_count, ?), meta_json = ?, updated_at = ? WHERE id = ?')
              .run(Number(p.sizeBytes), Number(p.fileCount || 0), JSON.stringify(nextMeta), ts, r.item_id);
          }
        } catch {
          // ignore size backfill failure
        }
      }

      if (p.status === 'alive' || p.alive === true) aliveCount++;
      else if (p.status === 'needs_pwd') needsPwdCount++;
      else if (p.status === 'dead') {
        deadCount++;
        if (p.sourceDeleted || p.reason === 'source_file_deleted_or_empty') sourceDeletedCount++;
      } else unknownCount++;

      results.push({ linkId: r.id, itemId: r.item_id, provider: r.provider, shareUrl: r.share_url, ...p });
    }

    // 汇总所有链接全部失效的资料条目 ID，方便前端高亮「一键清理失效资料」按钮
    const deadItemIds = [];
    for (const iid of touchedItemIds) {
      const item = this.getItem(iid);
      if (item && item.links.length > 0 && item.links.every((l) => l.status === 'dead' || l.isVoid)) {
        deadItemIds.push(iid);
      }
    }

    if (this.eventBus) {
      this.eventBus.emit('topology.pulse', {
        type: 'library_health_checked',
        checkedCount: rows.length,
        aliveCount,
        deadCount,
        sourceDeletedCount,
        unknownCount,
      });
    }

    return {
      ok: true,
      checkedCount: rows.length,
      aliveCount,
      needsPwdCount,
      deadCount,
      sourceDeletedCount,
      unknownCount,
      skippedSavedNoShareCount,
      deadItemIds,
      results,
    };
  }

  /** 一键清理失效资料（mode='delete_dead_items' 删除全部链接均失效的条目；mode='prune_dead_links' 仅剔除死链） */
  cleanupDeadItems({ mode = 'delete_dead_items', itemIds = [] } = {}) {
    const cleanMode = String(mode || 'delete_dead_items').trim().toLowerCase() === 'prune_dead_links'
      ? 'prune_dead_links'
      : 'delete_dead_items';
    const allowSet = Array.isArray(itemIds) && itemIds.length > 0 ? new Set(itemIds.map(String)) : null;

    if (cleanMode === 'prune_dead_links') {
      const allDeadLinks = this.db.db
        .prepare("SELECT id, item_id FROM library_links WHERE status = 'dead' OR is_void = 1")
        .all();
      const targetLinks = allowSet ? allDeadLinks.filter((l) => allowSet.has(l.item_id)) : allDeadLinks;
      if (targetLinks.length > 0) {
        const delStmt = this.db.db.prepare('DELETE FROM library_links WHERE id = ?');
        for (const l of targetLinks) delStmt.run(l.id);
        this.db.logAudit({ actor: 'user', action: 'library.cleanup_dead_links', target: 'library', detail: { count: targetLinks.length } });
        if (this.eventBus) this.eventBus.emit('library.update', { action: 'dead_links_pruned', count: targetLinks.length });
      }
      return {
        ok: true,
        mode: cleanMode,
        removedItemsCount: 0,
        removedItemIds: [],
        removedLinksCount: targetLinks.length,
        message: targetLinks.length > 0 ? `已清理 ${targetLinks.length} 条失效死链` : '当前资料库无失效死链',
      };
    }

    const allItems = this.listItems({ limit: 500 }).items;
    const deadItems = allItems.filter((it) => {
      if (allowSet && !allowSet.has(it.id)) return false;
      return it.links.length > 0 && it.links.every((l) => l.status === 'dead' || l.isVoid);
    });

    const removedItemIds = [];
    const removedTitles = [];
    let removedLinksCount = 0;
    const delItemStmt = this.db.db.prepare('DELETE FROM library_items WHERE id = ?');
    for (const it of deadItems) {
      removedLinksCount += it.links.length;
      removedItemIds.push(it.id);
      removedTitles.push(it.title);
      delItemStmt.run(it.id);
    }

    if (removedItemIds.length > 0) {
      this.db.logAudit({
        actor: 'user',
        action: 'library.cleanup_dead_items',
        target: 'library',
        detail: { removedItemsCount: removedItemIds.length, removedLinksCount },
      });
      if (this.eventBus) {
        this.eventBus.emit('library.update', { action: 'dead_items_cleaned', removedItemsCount: removedItemIds.length });
      }
    }

    return {
      ok: true,
      mode: cleanMode,
      removedItemsCount: removedItemIds.length,
      removedItemIds,
      removedTitles,
      removedLinksCount,
      message:
        removedItemIds.length > 0
          ? `已清理 ${removedItemIds.length} 条全部失效的资料（含 ${removedLinksCount} 条失效链接）`
          : '资料库中没有全部链接失效的资料，无需清理',
    };
  }

  /**
   * 利器 ①：吞链同盘 0 流量秒级自愈辅助器
   * 当仅公开分享链被平台审核吞掉（文件仍躺在我方号池云盘目录内）时：
   * 1. 通过 remotePath 或 meta.sourceEntries 在原账号盘内定位真实存活文件；
   * 2. 在 /HeyangPan_Published/<YYYY-MM>/（迅雷为 /<4字右豹目录>/）新建带微改名版号的干净目录，0 流量移动/复制或直接以盘内文件重建新公开链；
   * 3. 全程 0 下载/0 上传流量，秒级复活！
   */
  async _trySameDiskZeroTrafficSelfHeal(item, provider, deadForProvider = []) {
    if (!this.pool) return null;
    const candidateLinks = deadForProvider.filter((l) => l.lastReason !== 'source_file_deleted_or_empty');
    const meta = item.meta || {};
    let targetRow = null;
    let remotePathHint = '';

    for (const dl of candidateLinks) {
      if (dl.accountId) {
        const r = this.pool.getAccountRow?.(dl.accountId);
        if (r && r.enabled && r.credential_enc && String(r.provider).toLowerCase() === provider) {
          targetRow = r;
          remotePathHint = String(dl.remotePath || '').trim();
          break;
        }
      }
      if (!remotePathHint && dl.remotePath) remotePathHint = String(dl.remotePath).trim();
    }

    if (!targetRow && meta.sourceAccountId) {
      const r = this.pool.getAccountRow?.(String(meta.sourceAccountId));
      if (r && r.enabled && r.credential_enc && String(r.provider).toLowerCase() === provider) {
        targetRow = r;
      }
    }
    if (!targetRow) {
      targetRow = this.pool.selectNextAccount?.(provider, { purpose: 'publish_share', ignoreSpaceCheck: true }) || null;
    }
    if (!targetRow) return null;

    const client = this.pool._createClientForRow?.(targetRow);
    if (!client || typeof client.listDir !== 'function' || typeof client.createShareLink !== 'function') {
      return null;
    }

    const listProviderDir = async (dirId, dirPath) => {
      if (provider === 'baidu') return client.listDir({ dir: dirPath || '/', page: 1, num: 200 });
      if (provider === 'xunlei') return client.listDir({ parentId: dirId || '', limit: 200 });
      if (provider === 'aliyun' || provider === 'caiyun') {
        return client.listDir({ parentFileId: dirId || (provider === 'aliyun' ? 'root' : '/'), limit: 200, pageSize: 200 });
      }
      return client.listDir({ pdirFid: dirId || '0', page: 1, size: 200 });
    };

    let foundEntries = [];
    let resolvedOldDirPath = '';

    if (remotePathHint) {
      const normPath = `/${remotePathHint.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}`;
      if (provider === 'baidu') {
        const listed = await listProviderDir('', normPath).catch(() => null);
        if (listed?.ok && Array.isArray(listed.files) && listed.files.length > 0) {
          foundEntries = listed.files;
          resolvedOldDirPath = normPath;
        } else {
          // remotePath 本身可能是单文件完整路径，查其父目录定位该文件
          const slashIdx = normPath.lastIndexOf('/');
          const parentDir = slashIdx > 0 ? normPath.slice(0, slashIdx) : '/';
          const baseName = normPath.slice(slashIdx + 1);
          const parentListed = await listProviderDir('', parentDir).catch(() => null);
          const exact = (parentListed?.files || []).find((f) => String(f.file_name || f.server_filename || '') === baseName);
          if (exact) {
            foundEntries = [exact];
            resolvedOldDirPath = parentDir;
          }
        }
      } else {
        const segments = normPath.split('/').filter(Boolean);
        let curId = provider === 'aliyun' ? 'root' : provider === 'caiyun' ? '/' : provider === 'xunlei' ? '' : '0';
        let matchedEntry = null;
        let okWalk = segments.length > 0;
        for (let i = 0; i < segments.length; i += 1) {
          const listed = await listProviderDir(curId, '').catch(() => null);
          if (!listed?.ok || !Array.isArray(listed.files)) {
            okWalk = false;
            break;
          }
          const hit = listed.files.find((f) => String(f.file_name || f.name || '').trim() === segments[i]);
          if (!hit) {
            okWalk = false;
            break;
          }
          matchedEntry = hit;
          curId = String(hit.fid || hit.file_id || hit.id || '');
        }
        if (okWalk && matchedEntry) {
          if (matchedEntry.dir) {
            const sub = await listProviderDir(curId, '').catch(() => null);
            if (sub?.ok && Array.isArray(sub.files) && sub.files.length > 0) {
              foundEntries = sub.files;
              resolvedOldDirPath = normPath;
            }
          } else {
            foundEntries = [matchedEntry];
            resolvedOldDirPath = normPath;
          }
        }
      }
    }

    // 兜底检查 meta.sourceEntries 中记录的自有盘 fid
    if (foundEntries.length === 0 && String(meta.sourceAccountId || '') === targetRow.id && Array.isArray(meta.sourceEntries) && meta.sourceEntries.length > 0) {
      const fids = meta.sourceEntries
        .map((e) => String(e?.fid ?? e?.fileId ?? e?.id ?? e?.fs_id ?? '').trim())
        .filter(Boolean);
      if (fids.length > 0) {
        foundEntries = fids.map((fid, idx) => ({
          fid,
          fs_id: /^\d+$/.test(fid) ? Number(fid) : fid,
          id: fid,
          file_id: fid,
          file_name: String(meta.sourceEntries[idx]?.name || item.title || `item_${idx + 1}`),
          path: String(meta.sourceEntries[idx]?.path || ''),
        }));
      }
    }

    if (foundEntries.length === 0) return null;

    // 新建干净发布目录 + 微改名标题防同特征秒吞，执行 0 流量同盘移入/复制重建公开链
    const healTag = Date.now().toString(36).slice(-4);
    const cleanTitle = cleanResourceTitle(item.title) || item.title;
    const microRenamedTitle = `${truncateNameByUtf8Bytes(cleanTitle, 80, { preserveExt: false, fallback: '精选资料' })}_精选版_${healTag}`;
    const effXlKwDir = provider === 'xunlei' ? (this.pool.resolveEffectiveXunleiKeywordDir?.(targetRow) || '') : '';
    const freshPublishPath = buildPublishedCloudDir({
      provider,
      xunleiKeywordDir: effXlKwDir,
      slug: microRenamedTitle,
      jobId: `heal_${healTag}`,
    });

    let shareFids = foundEntries.map((f) => String(f.fid || f.file_id || f.id || f.fs_id || '')).filter(Boolean);
    let shareFsIds = foundEntries.map((f) => f.fs_id ?? f.fid ?? f.file_id ?? f.id).filter((x) => x !== undefined && x !== null && x !== '');
    let finalRemotePath = resolvedOldDirPath || remotePathHint || freshPublishPath;

    if (typeof client.ensureDir === 'function') {
      const freshDirRes = await client
        .ensureDir(provider === 'baidu' ? { dir: freshPublishPath } : { dirName: freshPublishPath.replace(/^\/+|\/+$/g, '') })
        .catch(() => null);
      if (freshDirRes?.ok) {
        const freshDirId = String(freshDirRes.fid || freshDirRes.file_id || freshDirRes.id || '').trim();
        const freshDirPath = String(freshDirRes.dir || freshDirRes.path || freshPublishPath);
        if (typeof client.copyFiles === 'function') {
          const cp = await client
            .copyFiles({
              fids: shareFids,
              fileIds: shareFids,
              paths: foundEntries.map((f) => f.path).filter(Boolean),
              targetDirId: freshDirId,
              toPdirFid: freshDirId,
              toParentId: freshDirId,
              targetDirPath: freshDirPath,
            })
            .catch(() => null);
          if (cp?.ok) {
            finalRemotePath = freshDirPath;
            if (Array.isArray(cp.copied_fids) && cp.copied_fids.length > 0) {
              shareFids = cp.copied_fids.map(String);
              shareFsIds = cp.copied_fids;
            } else if (freshDirId && !['0', '/', 'root'].includes(freshDirId)) {
              shareFids = [freshDirId];
              shareFsIds = [freshDirRes.fs_id || freshDirId];
            }
          }
        } else if (typeof client.moveFiles === 'function' && shareFids.length > 0) {
          const mv = await client
            .moveFiles({
              fids: shareFids,
              fileIds: shareFids,
              paths: foundEntries.map((f) => f.path).filter(Boolean),
              targetDirId: freshDirId,
              toPdirFid: freshDirId,
              toParentId: freshDirId,
              targetDirPath: freshDirPath,
            })
            .catch(() => null);
          if (mv?.ok) {
            finalRemotePath = freshDirPath;
            // 若单文件还支持微改名防哈希标题关联吞链，温和附加精选后缀（保持原扩展名不变！）
            if (foundEntries.length === 1 && !foundEntries[0].dir && typeof client.renameFile === 'function') {
              const origName = String(foundEntries[0].file_name || foundEntries[0].name || '').trim();
              const dotIdx = origName.lastIndexOf('.');
              const ext = dotIdx > 0 ? origName.slice(dotIdx) : '';
              const stem = dotIdx > 0 ? origName.slice(0, dotIdx) : origName;
              const nextFileName = `${truncateNameByUtf8Bytes(cleanResourceTitle(stem) || stem, 90, { preserveExt: false })}_${healTag}${ext}`;
              await client
                .renameFile({
                  fid: shareFids[0],
                  fileId: shareFids[0],
                  path: `${freshDirPath}/${origName}`,
                  fileName: nextFileName,
                })
                .catch(() => null);
            }
            if (freshDirId && !['0', '/', 'root'].includes(freshDirId) && foundEntries.length > 1) {
              shareFids = [freshDirId];
              shareFsIds = [freshDirRes.fs_id || freshDirId];
            }
          }
        }
      }
    }

    if (shareFids.length === 0) return null;
    const shareRes = await client.createShareLink({
      fids: shareFids,
      fsIds: shareFsIds,
      fileIds: shareFids,
      title: microRenamedTitle,
    });
    const newUrl = String(shareRes?.share_url || shareRes?.shareUrl || '').trim();
    if (!shareRes?.ok || !newUrl) return null;

    return {
      ok: true,
      provider,
      accountId: targetRow.id,
      shareUrl: newUrl,
      passcode: String(shareRes.passcode || ''),
      clipboardToken: String(shareRes.clipboard_token || ''),
      remotePath: finalRemotePath,
    };
  }

  /**
   * 死链补链（利器 ① 同盘 0 流量秒级自愈 + 本地原件直传 / 同盘秒转 / 异构跨盘桥接恢复 + 自动回推 so.heyangai.com）：
   * 0. 文件仍在盘、仅分享链被吞 → 0 流量同盘新建干净目录微改名秒级重建公开链；
   * 1. 存在本地源文件 → 通过号池直传并生成新分享链；
   * 2. 存在同盘存活备用链 → 同盘号池秒转存换新链；
   * 3. 存在异构网盘存活链且挂载跨盘桥接引擎 → 通过 CrossDiskBridgeEngine 流式跨盘桥接补链；
   * 4. 自愈成功后若已启用 so.heyangai.com (heyang_pan_hub) 推送目标，自动回推更新聚合站链接！
   */
  async healItem(id, { targetProviders = [], autoCheck = true, autoPushHub = true } = {}) {
    let item = this.getItem(id);
    if (!item) return { ok: false, code: 'ITEM_NOT_FOUND', message: '资料不存在' };

    const explicitTargets = Array.isArray(targetProviders)
      ? [...new Set(targetProviders.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean))]
      : [];

    let checkReport = null;
    const hasUnchecked = item.links.some((l) => !l.lastCheckedAt || l.status === 'unknown' || l.status === 'unchecked');
    const hasDead = item.links.some((l) => l.status === 'dead' || l.isVoid);
    if (autoCheck !== false && item.links.length > 0 && (hasUnchecked || (!hasDead && explicitTargets.length === 0))) {
      checkReport = await this.checkAllLinks({ itemIds: [item.id] });
      item = this.getItem(item.id);
    }

    const deadLinks = item.links.filter((l) => l.status === 'dead' || l.isVoid);
    const providersToHeal =
      explicitTargets.length > 0 ? explicitTargets : [...new Set(deadLinks.map((l) => l.provider))];

    if (providersToHeal.length === 0) {
      return {
        ok: true,
        healedCount: 0,
        checkedCount: checkReport?.checkedCount || 0,
        message: checkReport
          ? `已完成实测（共检测 ${checkReport.checkedCount} 条链接），全部存活无需补链`
          : '该资料当前无失效死链，无需补链',
        item,
      };
    }

    const healed = [];
    const failed = [];

    for (const provider of providersToHeal) {
      // 方案 0（利器 ①）：吞链同盘 0 流量秒级自愈（文件仍在盘内，仅公开链被吞）
      const deadForProv = deadLinks.filter((l) => l.provider === provider);
      const selfHealed = await this._trySameDiskZeroTrafficSelfHeal(item, provider, deadForProv).catch(() => null);
      if (selfHealed?.ok && selfHealed.shareUrl) {
        this.db.db.prepare('DELETE FROM library_links WHERE item_id = ? AND provider = ? AND (status = ? OR is_void = 1)').run(item.id, provider, 'dead');
        this.addLinkToItem(item.id, {
          provider,
          shareUrl: selfHealed.shareUrl,
          passcode: selfHealed.passcode,
          clipboardToken: selfHealed.clipboardToken,
          accountId: selfHealed.accountId,
          remotePath: selfHealed.remotePath,
          status: 'alive',
          alive: true,
        });
        healed.push({
          provider,
          via: 'same_disk_cloud_self_heal',
          zeroTraffic: true,
          shareUrl: selfHealed.shareUrl,
          passcode: selfHealed.passcode,
          clipboardToken: selfHealed.clipboardToken,
          remotePath: selfHealed.remotePath,
        });
        continue;
      }

      // 方案 1：本机源文件直传补链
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
            clipboardToken: up.share.clipboardToken || '',
            accountId: up.accountId,
            remotePath: up.remotePath || '',
            status: 'alive',
            alive: true,
          });
          healed.push({
            provider,
            via: 'local_reupload',
            shareUrl: up.share.shareUrl,
            passcode: up.share.passcode,
            clipboardToken: up.share.clipboardToken || '',
          });
          continue;
        }
        failed.push({ provider, reason: up.message || '本地直传补链失败' });
        continue;
      }

      // 方案 2：同盘存活备用链秒转存换新链（P1-1 + P2-5：仅使用真正已核验 alive 的存活链，或带有效提取码且未报 wrong_passcode 的备用链）
      const isWrongPwdReason = (reason = '') =>
        reason === 'wrong_passcode' || reason === 'passcode_incorrect';
      const aliveSame = item.links.find(
        (l) =>
          l.provider === provider &&
          !l.isVoid &&
          !isWrongPwdReason(l.lastReason) &&
          (l.status === 'alive' || l.alive === true || (l.status === 'needs_pwd' && Boolean(l.passcode)))
      );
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
            clipboardToken: rel.clipboardToken || '',
            accountId: rel.accountId,
            remotePath: rel.remotePath || '',
            status: 'alive',
            alive: true,
          });
          healed.push({
            provider,
            via: 'same_disk_relay',
            shareUrl: rel.shareUrl,
            passcode: rel.passcode,
            clipboardToken: rel.clipboardToken || '',
          });
          continue;
        }
        failed.push({ provider, reason: rel.message || '号池同盘转存补链失败' });
        continue;
      }

      // 方案 3：跨盘流式桥接恢复（从其他存活网盘桥接到当前死链网盘，排除 wrong_passcode 链接）
      const aliveOther = item.links.find(
        (l) =>
          l.provider !== provider &&
          !l.isVoid &&
          !isWrongPwdReason(l.lastReason) &&
          (l.status === 'alive' || l.alive === true || (l.status === 'needs_pwd' && Boolean(l.passcode)))
      );
      if (aliveOther && this.crossDiskBridge) {
        const bridged = await this.crossDiskBridge.bridgeShareToTargets({
          shareUrl: aliveOther.shareUrl,
          passcode: aliveOther.passcode,
          sourceProvider: aliveOther.provider,
          targetProviders: [provider],
          title: item.title,
          cleanAds: true,
        });
        const newLink = (bridged.links || []).find((l) => l.provider === provider);
        if (bridged.ok && newLink?.shareUrl) {
          this.db.db.prepare('DELETE FROM library_links WHERE item_id = ? AND provider = ? AND (status = ? OR is_void = 1)').run(item.id, provider, 'dead');
          this.addLinkToItem(item.id, {
            provider,
            shareUrl: newLink.shareUrl,
            passcode: newLink.passcode || '',
            clipboardToken: newLink.clipboardToken || '',
            accountId: newLink.accountId || '',
            remotePath: newLink.remotePath || '',
            status: 'alive',
            alive: true,
          });
          healed.push({
            provider,
            via: 'cross_disk_bridge',
            fromProvider: aliveOther.provider,
            shareUrl: newLink.shareUrl,
            passcode: newLink.passcode || '',
            clipboardToken: newLink.clipboardToken || '',
          });
          continue;
        }
        failed.push({ provider, reason: bridged.message || '跨盘桥接补链失败' });
      } else {
        failed.push({ provider, reason: '缺少盘内原文件、本地副本或其他存活网盘源链，请补充本地文件或先从冷备取回后重试' });
      }
    }

    let hubSyncResult = null;
    if (healed.length > 0) {
      this.db.db.prepare('UPDATE library_items SET updated_at = ? WHERE id = ?').run(nowIso(), item.id);
      if (this.eventBus) {
        this.eventBus.emit('library.update', { action: 'healed', itemId: item.id, healedCount: healed.length });
      }
      // 自愈后自动回推 so.heyangai.com 聚合搜盘站（若用户已配置并启用 heyang_pan_hub 推送目标）
      if (autoPushHub !== false && this.pushTargets && typeof this.pushTargets.listTargets === 'function') {
        try {
          const hubTargets = this.pushTargets
            .listTargets()
            .filter((t) => t.enabled && (t.preset === 'heyang_pan_hub' || /so\.heyangai\.com/i.test(String(t.endpoint || ''))));
          if (hubTargets.length > 0) {
            hubSyncResult = await this.pushTargets.pushLibraryItem(item.id, {
              targetIds: hubTargets.map((t) => t.id),
            });
          }
        } catch (err) {
          hubSyncResult = { ok: false, message: String(err?.message || err) };
        }
      }
    }

    return {
      ok: healed.length > 0,
      healedCount: healed.length,
      checkedCount: checkReport?.checkedCount || 0,
      healed,
      failed,
      ...(hubSyncResult ? { hubSync: hubSyncResult } : {}),
      message:
        healed.length > 0
          ? `已成功自愈补链 ${healed.length} 条（${healed.map((h) => `${h.provider}:${h.via}`).join(', ')}）${hubSyncResult?.ok ? ' · 已同步回推聚合站' : ''}`
          : failed.map((f) => `${f.provider}: ${f.reason}`).join('；') || '补链失败',
      item: this.getItem(item.id),
    };
  }

  /**
   * 一键生成高转化爆款多盘成品推广文案（支持 9 大平台 + 微信/通用排版）：
   * - 优先委托 PromoAndAutoPostManager.renderPromo，确保小红书/B站/抖音/闲鱼 100% 零裸链与闲鱼版权/站外引流敏感词硬拦截；
   * - 即使独立未挂载 promoManager 时，内置渲染分支亦同步执行零裸链引导与闲鱼合规硬拦截。
   */
  generatePromoCopy({ itemIds = [], style = 'clean', platform = '', tone = '', footer = '', customPrompt = '' } = {}) {
    let items = this.listItems({ limit: 200 }).items;
    if (Array.isArray(itemIds) && itemIds.length > 0) {
      const allow = new Set(itemIds);
      items = items.filter((i) => allow.has(i.id));
    } else {
      items = items.slice(0, 5);
    }

    const rawPlat = String(platform || style || 'community').trim().toLowerCase();
    const normPlat =
      rawPlat === 'xhs' || rawPlat === 'xiaohongshu'
        ? 'xiaohongshu'
        : rawPlat === 'qq' || rawPlat === 'qq_group' || rawPlat === 'community'
          ? 'qq_group'
          : rawPlat === 'qq_channel' || rawPlat === 'channel'
            ? 'qq_channel'
            : rawPlat === 'wechat' || rawPlat === 'moments' || rawPlat === 'wx'
              ? 'wechat'
              : rawPlat === 'zhihu'
                ? 'zhihu'
                : rawPlat === 'bilibili' || rawPlat === 'bili'
                  ? 'bilibili'
                  : rawPlat === 'tieba'
                    ? 'tieba'
                    : rawPlat === 'weibo'
                      ? 'weibo'
                      : rawPlat === 'douyin' || rawPlat === 'dy' || rawPlat === 'tiktok'
                        ? 'douyin'
                        : rawPlat === 'xianyu' || rawPlat === 'xy' || rawPlat === 'goofish'
                          ? 'xianyu'
                          : 'clean';

    const PLATFORM_LABELS = {
      xiaohongshu: '小红书种草笔记',
      qq_group: 'QQ群 / 社群转化公告',
      qq_channel: '腾讯频道结构化帖',
      wechat: '微信朋友圈 / 公众号排版',
      zhihu: '知乎深度推荐',
      bilibili: 'B站安全置顶 / CC字幕引导',
      tieba: '百度贴吧防吞楼版',
      weibo: '微博话题分发',
      douyin: '抖音中文口令直达版',
      xianyu: '闲鱼 0.01元两人小刀合规版',
      clean: '精致通用推广文案',
    };

    const STUDIO_DELEGATE_PLATFORMS = new Set([
      'xiaohongshu',
      'bilibili',
      'douyin',
      'xianyu',
      'qq_group',
      'qq_channel',
      'tieba',
      'weibo',
      'zhihu',
    ]);

    if (this.promoManager && typeof this.promoManager.renderPromo === 'function' && STUDIO_DELEGATE_PLATFORMS.has(normPlat)) {
      const baseTpl = this.promoManager.listTemplates?.({ platform: normPlat })?.templates?.[0] || null;
      const customNote = [String(customPrompt || '').trim(), String(footer || '').trim()].filter(Boolean).join('\n');
      const customTemplate =
        baseTpl && customNote
          ? {
              ...baseTpl,
              footerText: normPlat === 'xianyu' ? `${customNote}\n${baseTpl.footerText || ''}`.trim() : customNote,
            }
          : null;
      const delegated = this.promoManager.renderPromo({
        platform: normPlat,
        items,
        ...(customTemplate ? { customTemplate } : {}),
      });
      if (!delegated?.ok) {
        return {
          ...delegated,
          ok: false,
          style: style || normPlat,
          platform: normPlat,
          platformName: delegated?.platformName || PLATFORM_LABELS[normPlat] || normPlat,
          itemCount: items.length,
          copyBlocks: [],
          text: '',
        };
      }
      const copyBlocks = items.map((item) => {
        const single = this.promoManager.renderPromo({
          platform: normPlat,
          items: [item],
          ...(customTemplate ? { customTemplate } : {}),
        });
        return {
          itemId: item.id,
          title: item.title,
          platform: normPlat,
          platformName: delegated.platformName || PLATFORM_LABELS[normPlat] || '推广文案',
          tone: tone || '',
          text: String(single?.text || delegated.text || '').trim(),
        };
      });
      return {
        ok: true,
        style: style || normPlat,
        platform: normPlat,
        platformName: delegated.platformName || PLATFORM_LABELS[normPlat] || '推广文案',
        itemCount: items.length,
        copyBlocks,
        text: String(delegated.text || '').trim(),
      };
    }

    // 独立直调兜底：即使未挂载 promoManager，对闲鱼执行同等版权+站外引流敏感词硬拦截，对小红书/B站/抖音/闲鱼保持 0 裸链
    if (normPlat === 'xianyu') {
      const complianceCfg = this.db?.getPreference?.('complianceFilter') || {};
      const xianyuContactRe =
        /(微信|威信|薇信|微信号|加微|加v|加V|\bv[*·•._\-~|/\\]*x\b|\bw[*·•._\-~|/\\]*x\b|v信|we[*·•._\-~|/\\]*chat|qq号?|\bq[*·•._\-~|/\\]*q\b|企鹅号?|扣扣|加q|加群|微信群|qq群|公众号|私信加|站外交易|转账发你)/gi;
      const xianyuFilmRe =
        /(电视剧|院线电影|微短剧|短剧全集|短剧合集|热门短剧|爽剧|全\d{2,3}集|第[一二三四五六七八九十\d]+季|未删减版|蓝光原盘|高清剧集|动漫全集|番剧全集|韩剧|美剧|日剧|泰剧|Netflix|爱奇艺独播|腾讯视频独播|优酷独播|芒果TV)/i;
      const dramaBlacklist = Array.isArray(complianceCfg.microDramaBlacklist) && complianceCfg.microDramaBlacklist.length > 0
        ? complianceCfg.microDramaBlacklist
        : ['拦婚赴安', '顶级沦陷', '顶级差距'];
      const xianyuCopyrightOn =
        complianceCfg.blockXianyuCopyright !== undefined
          ? Boolean(complianceCfg.blockXianyuCopyright)
          : complianceCfg.xianyuCopyrightBlock !== undefined
            ? Boolean(complianceCfg.xianyuCopyrightBlock)
            : true;

      for (const item of items) {
        const rawCheck = `${item.title || ''} ${item.summary || ''} ${footer || ''} ${customPrompt || ''}`;
        const deobf = rawCheck
          .normalize('NFKC')
          .replace(/[\u00ad\u034f\u061c\u180b-\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufe00-\ufe0f]/g, '')
          .replace(/([\u4e00-\u9fff])[\s*·•._\-~|/\\+➕]+(?=[\u4e00-\u9fffA-Za-z])/g, '$1');
        const compactDrama = deobf.replace(/[《》〈〉【】\[\]()（）"'‘’“”\s*·•._\-~|/\\+]+/g, '').toLowerCase();
        if (complianceCfg.blockMicroDramaBlacklist !== false) {
          const hitDrama = dramaBlacklist.find((d) => {
            const tok = String(d || '').replace(/[《》\s·\-_]+/g, '').toLowerCase();
            return tok && compactDrama.includes(tok);
          });
          if (hitDrama) {
            return {
              ok: false,
              blocked: true,
              code: 'XIANYU_COPYRIGHT_BLOCKED',
              platform: 'xianyu',
              platformName: PLATFORM_LABELS.xianyu,
              blockedItemTitle: item.title,
              blockedWords: [`《${hitDrama}》`],
              message: `闲鱼版权/合规硬拦截：命中广电下架微短剧黑名单《${hitDrama}》！`,
              copyBlocks: [],
              text: '',
            };
          }
        }
        if (xianyuCopyrightOn && (String(item.category || '').toLowerCase() === 'video_series' || xianyuFilmRe.test(deobf))) {
          return {
            ok: false,
            blocked: true,
            code: 'XIANYU_COPYRIGHT_BLOCKED',
            platform: 'xianyu',
            platformName: PLATFORM_LABELS.xianyu,
            blockedItemTitle: item.title,
            blockedWords: ['影视/微短剧版权硬拦'],
            message: '闲鱼版权/合规硬拦截：闲鱼严禁上架违规短剧或受版权保护的影视资源！',
            copyBlocks: [],
            text: '',
          };
        }
        const contactHits = [...new Set((deobf.match(xianyuContactRe) || []).map((w) => w.trim()).filter(Boolean))];
        if (contactHits.length > 0) {
          return {
            ok: false,
            blocked: true,
            code: 'XIANYU_SENSITIVE_WORD_BLOCKED',
            platform: 'xianyu',
            platformName: PLATFORM_LABELS.xianyu,
            blockedItemTitle: item.title,
            blockedWords: contactHits,
            message: `闲鱼站外引流敏感词硬拦截：检测到违规词（${contactHits.join('、')}）！`,
            copyBlocks: [],
            text: '',
          };
        }
      }
    }

    const CATEGORY_META = {
      courseware: { label: '系统实战课件', hook: '别再东拼西凑找零散教程了！这套系统化整理好的全套干货直接省下你 90% 的踩坑时间', tags: ['学习干货', '效率提升', '实用教程'] },
      ppt: { label: '高颜值 PPT 模板合集', hook: '汇报答辩/商业计划书还在熬夜改排版？直接套这套精选模板，10 分钟搞定高级感呈现', tags: ['PPT模板', '职场办公', '汇报神器'] },
      document: { label: '精选文档与电子资料', hook: '全网高口碑精华文档一次性打包归档，结构清晰、即下即用，建议先存再慢慢消化', tags: ['知识库', '精选文档', '效率资料'] },
      toolkit: { label: '效率工具与实战源码包', hook: '真正能把日常重复活压成一键搞定的效率利器，已核验目录干净无捆绑广告', tags: ['效率工具', '生产力神器', '实用软件'] },
      video_series: { label: '高清完结视频合集', hook: '一口气刷完才过瘾！已按集数高清整理归档、去除杂乱广告，随时随地畅快追更', tags: ['高清合集', '精选推荐', '一口气看完'] },
      archive: { label: '全套精华合集归档', hook: '把最值得反复回看的核心内容整整齐齐归成一包，省去到处找失效链接的烦恼', tags: ['宝藏合集', '网盘干货', '建议收藏'] },
      other: { label: '精选多盘共享资料', hook: '刚整理完的一份高质量精选资料，目录清爽、多网盘同步备份防走丢', tags: ['宝藏资料', '网盘分享', '建议先转存'] },
    };

    const fmtSize = (bytes) => {
      const n = Number(bytes || 0);
      if (n <= 0) return '';
      if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
      if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
      if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${n} B`;
    };

    const detectQualityBadges = (item) => {
      const text = `${item.title || ''} ${item.summary || ''} ${(item.tags || []).join(' ')}`;
      const badges = [];
      if (/4K|2160P|HDR|蓝光/i.test(text)) badges.push('4K 超清画质');
      else if (/1080P|超清|高清/i.test(text)) badges.push('1080P 高清原画');
      if (/完结|全集|合集|全套/i.test(text)) badges.push('全套完整无删减');
      if (/源码|课件|PPT|笔记|讲义/i.test(text)) badges.push('配套课件与实操素材齐全');
      return badges;
    };

    const copyBlocks = items.map((item, idx) => {
      const catInfo = CATEGORY_META[item.category] || CATEGORY_META.other;
      const activeLinks = (item.links || []).filter(
        (l) => l.status !== 'dead' && !l.isVoid && l.status !== 'saved_no_share' && Boolean(String(l.shareUrl || '').trim())
      );
      const sizeStr = fmtSize(item.sizeBytes);
      const qualityBadges = detectQualityBadges(item);
      const providerNames = activeLinks.map((l) => getProviderMeta(l.provider)?.name || l.provider);

      // 构造 3~4 条结构化核心卖点
      const highlights = [];
      if (item.summary) highlights.push(item.summary);
      if (qualityBadges.length > 0) highlights.push(`内容规格：${qualityBadges.join(' · ')}`);
      const specParts = [];
      if (item.fileCount > 0) specParts.push(`共 ${item.fileCount} 项精选文件`);
      if (sizeStr) specParts.push(`总容量 ${sizeStr}`);
      specParts.push('已去广告清洗、保留清晰原目录结构');
      highlights.push(`归档整理：${specParts.join('，')}`);
      if (providerNames.length >= 2) {
        highlights.push(`多盘容灾：同步提供 ${providerNames.join(' / ')} ${providerNames.length} 大高速通道，按需任选不限速`);
      } else if (providerNames.length === 1) {
        highlights.push(`高速直达：已入驻 ${providerNames[0]} 专属高速通道，一键转存永久留档`);
      }
      if (customPrompt) highlights.push(`特别说明：${String(customPrompt).trim()}`);

      const linkLines = activeLinks.length > 0
        ? activeLinks.map((l) => {
            const pname = getProviderMeta(l.provider)?.name || l.provider;
            const cleanPwd = String(l.passcode || '').trim();
            const pwdPart = cleanPwd ? `（提取码：${cleanPwd}）` : '';
            if (normPlat === 'tieba') return `[${pname}]\n${l.shareUrl}${cleanPwd ? `\n提取码：${cleanPwd}` : ''}`;
            if (normPlat === 'zhihu' || normPlat === 'wechat') return `- **${pname}**：${l.shareUrl}${pwdPart}`;
            return `▸ ${pname}：${l.shareUrl}${pwdPart}`;
          })
        : ['▸ 暂无可用分享链接（请在资料库先补充或修复链接）'];

      const tagList = [...new Set([...(item.tags || []), ...catInfo.tags])].filter(Boolean).slice(0, 6);
      const hashtags =
        normPlat === 'weibo'
          ? tagList.map((t) => `#${t}#`).join(' ')
          : tagList.map((t) => `#${t}`).join(' ');

      const tokenLines = activeLinks
        .map((l) => {
          const pname = getProviderMeta(l.provider)?.name || l.provider;
          const cleanTok = String(l.clipboardToken || '').replace(/https?:\/\/\S+/gi, '').trim();
          return cleanTok ? `▸ ${pname}口令：${cleanTok}` : '';
        })
        .filter(Boolean);

      let bodyText = '';
      if (normPlat === 'xiaohongshu') {
        const safeGuideLines =
          tokenLines.length > 0
            ? tokenLines
            : [`▸ 已同步 ${providerNames.join(' / ') || '多网盘'}：请查看【置顶评论区】第一条，或按主页指引回复关键词「${String(item.title || '').slice(0, 8)}」领取口令`];
        bodyText = [
          `强烈建议先收藏！终于把《${item.title}》整套高清归档整理好了`,
          '',
          catInfo.hook,
          '',
          '【为什么强烈推荐这一版】',
          ...highlights.slice(0, 4).map((h, hi) => `${hi + 1}. ${h}`),
          '',
          '【口令 / 置顶评论领取方式】',
          ...safeGuideLines,
          '',
          '小贴士：复制中文口令打开网盘 App 自动弹窗转存，无需手敲网址！需要其他合集欢迎评论区留言~',
          hashtags,
        ].join('\n');
      } else if (normPlat === 'bilibili') {
        const biliGuideLines =
          tokenLines.length > 0
            ? [...tokenLines, '▸ 亦可查看本视频【置顶评论】第一条或开启播放器右下角【CC 字幕】获取通道指引']
            : [`▸ 已备好 ${providerNames.join(' / ') || '多网盘'} 高速备份：请查看本视频【置顶评论】第一条或开启【CC 字幕】获取完整口令`];
        bodyText = [
          `【本期配套/精选合集】${item.title}`,
          catInfo.hook,
          '',
          ...highlights.slice(0, 3).map((h) => `✔ ${h}`),
          '',
          '【领取指引（防吞零裸链）】',
          ...biliGuideLines,
          '',
          footer ? String(footer).replace(/https?:\/\/\S+/gi, '').trim() : '整理不易，觉得有帮助请一键三连支持持续更新！',
          hashtags,
        ].join('\n');
      } else if (normPlat === 'douyin') {
        const dyLines =
          tokenLines.length > 0
            ? tokenLines
            : [`▸ 已整理至 ${providerNames.join(' / ') || '夸克 / 迅雷'}：请查看评论区置顶口令，复制后打开网盘 App 自动弹窗直达`];
        bodyText = [
          `【${item.title}】`,
          catInfo.hook,
          '',
          ...dyLines,
          '长按复制整段中文口令，打开夸克或迅雷 App 自动弹窗直达转存！',
          hashtags,
        ].join('\n');
      } else if (normPlat === 'xianyu') {
        bodyText = [
          `【0.01元两人小刀秒发】${item.title} 全套整理版`,
          '玩法说明：标价即实付，支持【0.01 元两人小刀】互助秒成团！拍下后系统在闲鱼聊天框 24 小时全自动秒发网盘学习包。',
          ...highlights.slice(0, 3).map((h) => `· ${h}`),
          '【免责声明】本店仅提供公开效率工具与个人学习资料整理检索服务，标价 0.01 元仅为人工收集整理耗时补贴，资料版权归原作者所有，严禁用于商业用途；拍下即默认知悉，闲鱼聊天框自动发货。',
        ].join('\n');
      } else if (normPlat === 'qq_group') {
        bodyText = [
          `【群内精选上新】${item.title}`,
          `${catInfo.hook}`,
          '',
          '核心亮点：',
          ...highlights.slice(0, 4).map((h) => `· ${h}`),
          '',
          '领取入口（任选其一，建议先转存防失效）：',
          ...linkLines,
          '',
          footer ? String(footer).trim() : '温馨提示：链接若遇失效请随时在群里 @管理 极速补链，觉得好用记得帮转发支持！',
          hashtags,
        ].join('\n');
      } else if (normPlat === 'wechat') {
        bodyText = [
          `### ${items.length > 1 ? `${idx + 1}. ` : ''}${item.title}`,
          '',
          `> ${catInfo.hook}`,
          '',
          '**精选卖点一览**',
          ...highlights.slice(0, 4).map((h) => `- ${h}`),
          '',
          '**网盘领取通道**',
          ...linkLines,
          '',
          footer ? String(footer).trim() : '建议先保存至个人网盘再打开，方便随时查阅不走丢。',
        ].join('\n');
      } else if (normPlat === 'zhihu') {
        bodyText = [
          `### 实测整理推荐：${item.title}（${catInfo.label}）`,
          '',
          catInfo.hook,
          '',
          '**整理说明与核心亮点：**',
          ...highlights.slice(0, 4).map((h) => `- ${h}`),
          '',
          '**多网盘备份获取：**',
          ...linkLines,
          '',
          footer ? String(footer).trim() : '以上内容均已核验目录完整性与链接存活状态，欢迎点赞收藏防迷路。',
          hashtags,
        ].join('\n');
      } else if (normPlat === 'tieba') {
        bodyText = [
          `【资源分享】${item.title}`,
          catInfo.hook,
          '',
          ...highlights.slice(0, 3).map((h) => `- ${h}`),
          '',
          '多盘备用链接（防吞楼分层整理）：',
          ...linkLines,
          '',
          footer ? String(footer).trim() : '先转存再看防失效，挂了楼中楼踢我秒补！',
        ].join('\n');
      } else if (normPlat === 'weibo') {
        bodyText = [
          `${hashtags} 【${item.title}】`,
          `${catInfo.hook}。${highlights[0] || ''}`,
          ...linkLines,
          footer ? String(footer).trim() : '先转评赞收藏防走丢，建议立刻转存到个人网盘慢慢看！',
        ].join('\n');
      } else {
        bodyText = [
          `【${items.length > 1 ? `${idx + 1}. ` : ''}${item.title}】`,
          catInfo.hook,
          '',
          ...highlights.slice(0, 4).map((h) => `· ${h}`),
          '',
          '多网盘领取通道：',
          ...linkLines,
          '',
          footer ? String(footer).trim() : '提示：建议先转存到个人网盘再打开，防原链失效。',
          hashtags,
        ].join('\n');
      }

      return {
        itemId: item.id,
        title: item.title,
        platform: normPlat,
        platformName: PLATFORM_LABELS[normPlat] || '推广文案',
        tone: tone || '',
        text: bodyText.trim(),
      };
    });

    return {
      ok: true,
      style: style || normPlat,
      platform: normPlat,
      platformName: PLATFORM_LABELS[normPlat] || '推广文案',
      itemCount: items.length,
      copyBlocks,
      text: copyBlocks.map((b) => b.text).join('\n\n════════════════\n\n'),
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
        subItems: item.subItems || [],
        collectionCount: (item.subItems || []).length,
        category: item.category,
        tags: item.tags,
        summary: item.summary,
        sizeBytes: item.sizeBytes,
        sizeText: item.sizeText || '',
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
