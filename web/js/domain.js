/**
 * 禾杨云盘工坊 · 领域常量与数据规整
 * 网盘矩阵、资源品类、状态映射与格式化工具
 */

/** 8+1+扩展网盘（颜色仅用于角标区分，不代表官方品牌色） */
export const PANS = [
  { id: 'quark', name: '夸克网盘', short: '夸克', mark: 'Q', color: '#5B6CFF', kind: 'relay' },
  { id: 'baidu', name: '百度网盘', short: '百度', mark: 'B', color: '#2F7BFF', kind: 'relay' },
  { id: 'uc', name: 'UC 网盘', short: 'UC', mark: 'U', color: '#F28A1C', kind: 'relay' },
  { id: 'xunlei', name: '迅雷云盘', short: '迅雷', mark: 'X', color: '#1E9BEB', kind: 'relay' },
  { id: 'aliyun', name: '阿里云盘', short: '阿里', mark: 'A', color: '#7A5CFA', kind: 'relay' },
  { id: 'caiyun', name: '移动云盘', short: '移动', mark: 'M', color: '#13B0C9', kind: 'relay' },
  { id: 'google', api: 'google_drive', name: 'Google Drive', short: 'GDrive', mark: 'G', color: '#2EA36B', kind: 'cold' },
  { id: 'pan123', api: '123pan', name: '123 云盘', short: '123', mark: '1', color: '#3D8BFD', kind: 'check' },
  { id: 'lanzou', name: '蓝奏云', short: '蓝奏', mark: 'L', color: '#3AAE7A', kind: 'check' },
  { id: 'tianyi', name: '天翼云盘', short: '天翼', mark: 'T', color: '#E0473A', kind: 'check' },
  { id: 'pan115', api: '115', name: '115 网盘', short: '115', mark: '5', color: '#3271E8', kind: 'check' },
  { id: 'guangya', name: '光鸭云盘', short: '光鸭', mark: 'Y', color: '#E89B2D', kind: 'check' },
  { id: 'wukong', name: '悟空网盘', short: '悟空', mark: 'W', color: '#EA6B35', kind: 'check' },
  { id: 'pikpak', name: 'PikPak', short: 'PikPak', mark: 'P', color: '#3988FF', kind: 'check' },
  { id: 'feijipan', name: '小飞机网盘', short: '小飞机', mark: 'F', color: '#27A599', kind: 'check' },
];

const ALIAS = {
  quark: 'quark', kuake: 'quark', '夸克': 'quark', '夸克网盘': 'quark',
  baidu: 'baidu', bdpan: 'baidu', baidupan: 'baidu', '百度': 'baidu', '百度网盘': 'baidu',
  uc: 'uc', ucpan: 'uc', ucdrive: 'uc', fastuc: 'uc', 'uc网盘': 'uc',
  xunlei: 'xunlei', thunder: 'xunlei', '迅雷': 'xunlei', '迅雷云盘': 'xunlei', '迅雷网盘': 'xunlei',
  aliyun: 'aliyun', alipan: 'aliyun', aliyundrive: 'aliyun', ali: 'aliyun', '阿里': 'aliyun', '阿里云盘': 'aliyun', '阿里网盘': 'aliyun',
  caiyun: 'caiyun', mobile: 'caiyun', '139': 'caiyun', yun139: 'caiyun', cmcc: 'caiyun', '移动': 'caiyun', '移动云盘': 'caiyun', '中国移动云盘': 'caiyun', '和彩云': 'caiyun',
  google: 'google', gdrive: 'google', google_drive: 'google', googledrive: 'google', 'google-drive': 'google',
  pan123: 'pan123', '123': 'pan123', '123pan': 'pan123', yun123: 'pan123', '123592': 'pan123', '123云盘': 'pan123', '123 云盘': 'pan123', '123网盘': 'pan123',
  lanzou: 'lanzou', lanzoui: 'lanzou', lanzoux: 'lanzou', ilanzou: 'lanzou', '蓝奏': 'lanzou', '蓝奏云': 'lanzou',
  tianyi: 'tianyi', cloud189: 'tianyi', '189': 'tianyi', ctyun: 'tianyi', '天翼': 'tianyi', '天翼云盘': 'tianyi',
  pan115: 'pan115', '115': 'pan115', anxia: 'pan115', '115网盘': 'pan115', '115生活': 'pan115',
  guangya: 'guangya', guangyapan: 'guangya', '光鸭': 'guangya', '光鸭云盘': 'guangya',
  wukong: 'wukong', wukongwp: 'wukong', wukongpan: 'wukong', '悟空': 'wukong', '悟空网盘': 'wukong',
  pikpak: 'pikpak', mypikpak: 'pikpak',
  feijipan: 'feijipan', feiji: 'feijipan', '小飞机': 'feijipan', '小飞机网盘': 'feijipan', '飞极': 'feijipan', '飞极网盘': 'feijipan',
};

export function panId(raw) {
  if (!raw) return '';
  const k = String(raw).toLowerCase().replace(/\s+/g, '');
  return ALIAS[k] || k;
}

export function panInfo(raw) {
  const id = panId(raw);
  return PANS.find((p) => p.id === id) || { id, name: String(raw || '未知网盘'), short: String(raw || '未知'), mark: String(raw || '?').slice(0, 1).toUpperCase(), color: '#8A94A6', kind: 'check' };
}

/** 前端网盘 id → 后端驱动 id */
export function apiPanId(raw) {
  const p = PANS.find((x) => x.id === panId(raw));
  return p ? (p.api || p.id) : String(raw || '');
}

/** 主力六盘（纯 HTTP 直传 + 转存） */
export const RELAY_PANS = PANS.filter((p) => p.kind === 'relay');
export const CORE_RELAY_PAN_IDS = new Set(RELAY_PANS.map((p) => p.id));
export function isCoreRelayPan(raw) {
  return CORE_RELAY_PAN_IDS.has(panId(raw));
}
/** 搜索筛选网盘 */
export const FILTER_PANS = PANS.filter((p) => ['quark', 'baidu', 'uc', 'xunlei', 'aliyun', 'caiyun', 'pan123', 'lanzou'].includes(p.id));

/** 资源品类 */
export const CATEGORIES = [
  { id: 'all', name: '全部', icon: 'layers' },
  { id: 'courseware', name: '课件', icon: 'book' },
  { id: 'ppt', name: 'PPT', icon: 'slides' },
  { id: 'document', name: '技术文档', icon: 'doc' },
  { id: 'toolkit', name: '软件工具', icon: 'package' },
  { id: 'template', name: '模板素材', icon: 'template' },
  { id: 'video', name: '合规视频', icon: 'film' },
];

const CAT_EXTRA = {
  video_series: { name: '多集视频', icon: 'film' },
  archive: { name: '压缩包', icon: 'archive' },
  other: { name: '其他', icon: 'doc' },
  software: { name: '软件工具', icon: 'package' },
};

export function catInfo(id) {
  const k = String(id || 'other').toLowerCase();
  const c = CATEGORIES.find((x) => x.id === k);
  if (c) return c;
  if (CAT_EXTRA[k]) return { id: k, ...CAT_EXTRA[k] };
  return { id: k, name: id || '其他', icon: 'doc' };
}

export const CAT_COLORS = {
  courseware: 'var(--accent)',
  ppt: 'var(--warn)',
  document: 'var(--ok)',
  toolkit: 'var(--accent-2)',
  template: '#B57BFF',
  video: 'var(--danger)',
  video_series: 'var(--danger)',
  archive: '#8A94A6',
  other: 'var(--text-3)',
};

/** 链接状态 → 徽章 */
export function linkStatus(raw) {
  const s = String(raw ?? '').toLowerCase();
  if (['ok', 'alive', 'valid', 'live', 'active', 'true', 'healthy'].includes(s)) return { cls: 'ok', text: '有效' };
  if (s === 'saved_no_share') return { cls: 'muted', text: '已存盘待实名' };
  if (['dead', 'invalid', 'expired', 'broken', 'false', 'deleted', 'banned'].includes(s)) return { cls: 'danger', text: '失效' };
  if (['checking', 'pending', 'running', 'queued'].includes(s)) return { cls: 'accent live', text: '测活中' };
  if (['locked', 'need_password', 'needs_pwd', 'password', 'pwd'].includes(s)) return { cls: 'warn', text: '需提取码' };
  if (s === 'unknown') return { cls: 'muted', text: '状态未知' };
  if (['unsupported', 'unknown_provider'].includes(s)) return { cls: 'muted', text: '暂不支持' };
  if (['error', 'failed', 'timeout'].includes(s)) return { cls: 'warn', text: '测活异常' };
  return { cls: 'muted', text: '未测活' };
}

/** 任务状态 */
export function taskStatus(raw) {
  const s = String(raw || '').toLowerCase();
  const map = {
    queued: ['muted', '排队中'], pending: ['muted', '排队中'], waiting: ['muted', '等待中'],
    running: ['accent live', '进行中'], processing: ['accent live', '加工中'], uploading: ['accent live', '上传中'], transferring: ['accent live', '转存中'],
    paused: ['warn', '已暂停'],
    interrupted: ['warn', '重启中断'],
    partial: ['warn', '部分成功'], partial_success: ['warn', '部分成功'],
    done: ['ok', '已完成'], completed: ['ok', '已完成'], success: ['ok', '已完成'], succeeded: ['ok', '已完成'],
    failed: ['danger', '失败'], error: ['danger', '失败'], cancelled: ['muted', '已取消'], canceled: ['muted', '已取消'],
  };
  const m = map[s] || ['muted', raw || '未知'];
  return { cls: m[0], text: m[1], key: s };
}

export function isTaskActive(t) {
  const s = String(t?.status || '').toLowerCase();
  return ['queued', 'pending', 'waiting', 'running', 'processing', 'uploading', 'transferring', 'paused'].includes(s);
}

/** 判定账号是否处于「空间偏低」提示态（与在线状态解耦：仍可浏览、仍可转存小资料） */
export function isAccountLowSpace(a) {
  if (!a || typeof a !== 'object') return false;
  if (a.lowSpace === true) return true;
  const st = String(a.status || '').toLowerCase();
  if (st === 'quota_low' || st === 'low_space') return true;
  const total = Number(a.quotaTotalBytes || 0);
  const free = Number(a.quotaFreeBytes || 0);
  const minFree = Number(a.minFreeBytes || 0);
  if (total > 0 && free >= 0 && minFree > 0 && free < minFree) return true;
  return false;
}

/** 统一判定账号是否已启用且鉴权在线（与顶栏「在线网盘 7/7」/ 04 号池 / 05 云盘管理 / 01 / 02 同口径；绝不因空间偏低踢出在线列表） */
export function isAccountOnline(a) {
  if (!a || a.enabled === false || a.hasCredential === false) return false;
  const st = String(a.status || '').toLowerCase();
  if (['error', 'auth_expired', 'invalid', 'failed', 'disabled'].includes(st)) return false;
  if (a.isOnline === true || ['ready', 'active', 'quota_low', 'low_space'].includes(st)) return true;
  if (a.isOnline === false) return false;
  if (a.circuitOpen && !isAccountLowSpace(a)) return false;
  return true;
}

/** 统一判定账号是否可用（与 isAccountOnline 保持 100% 同口径，空间偏低仍允许用户勾选小资料转存） */
export function isAccountReady(a) {
  return isAccountOnline(a);
}

/** 从号池总览聚合全部「已登录在线」的目标网盘分组（默认仅包含对外发链号 publish_share，过滤跨盘过桥洗包小号 bridge_only） */
export function getReadyTargetGroups(poolOverview, { includeBridgeOnly = false } = {}) {
  const accounts = Array.isArray(poolOverview?.accounts) ? poolOverview.accounts : [];
  const byPan = new Map();
  for (const a of accounts) {
    if (!isAccountOnline(a)) continue;
    const poolRole = String(a.poolRole || a.pool_role || 'publish_share').toLowerCase();
    if (!includeBridgeOnly && poolRole === 'bridge_only') continue;
    const pid = panId(pick(a, 'provider', 'pan', 'type'));
    if (!pid) continue;
    if (!byPan.has(pid)) byPan.set(pid, []);
    byPan.get(pid).push(a);
  }
  const makeGroup = (pan) => {
    const list = byPan.get(pan.id) || [];
    if (!list.length) return null;
    const totalFreeBytes = list.reduce((s, a) => s + Math.max(0, Number(a.quotaFreeBytes || 0)), 0);
    const totalQuotaBytes = list.reduce((s, a) => s + Math.max(0, Number(a.quotaTotalBytes || 0)), 0);
    const count = list.length;
    const lowSpace = list.every((a) => isAccountLowSpace(a));
    const freeStr = totalFreeBytes > 0 ? fmtBytes(totalFreeBytes) : '';
    const lowSpaceLabel = freeStr ? `余 ${freeStr}` : '空间偏低';
    const subText = lowSpace
      ? (freeStr ? `余 ${freeStr} · 适合小资料` : '空间偏低 · 适合小资料')
      : (count > 1
        ? `${count}号在线${freeStr ? ` · ${freeStr}` : ''}`
        : (freeStr || '在线就绪'));
    return {
      id: pan.id,
      apiId: apiPanId(pan.id),
      pan,
      accounts: list,
      count,
      totalFreeBytes,
      totalQuotaBytes,
      lowSpace,
      lowSpaceLabel,
      subText,
    };
  };
  const relayGroups = RELAY_PANS.map(makeGroup).filter(Boolean);
  const googlePan = PANS.find((p) => p.id === 'google');
  const googleGroup = googlePan ? makeGroup(googlePan) : null;
  const allGroups = [...relayGroups, ...(googleGroup ? [googleGroup] : [])];
  return {
    relayGroups,
    googleGroup,
    allGroups,
    totalReadyPans: allGroups.length,
    unconfiguredCount: (RELAY_PANS.length + 1) - allGroups.length,
  };
}

/** 根据已勾选网盘与用户选择的账号映射，构建透传给后端的 targetAccountIds（仅指定单号时带上） */
export function buildTargetAccountIds(selectedPanIds, selectedMap, groups) {
  if (!selectedMap || typeof selectedMap !== 'object') return undefined;
  const selSet = new Set((selectedPanIds || []).map(panId).filter(Boolean));
  const out = {};
  for (const g of groups || []) {
    if (!selSet.has(g.id)) continue;
    const chosen = selectedMap[g.id];
    if (!chosen || chosen === 'auto') continue;
    if (g.accounts.some((a) => String(a.id) === String(chosen))) {
      out[g.apiId] = String(chosen);
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/* ---------------- 格式化 ---------------- */
export function fmtBytes(n, digits = 1) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '—';
  if (v < 1024) return `${v} B`;
  const u = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return `${x.toFixed(x >= 100 ? 0 : digits)} ${u[i]}`;
}

export function fmtNum(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v.toLocaleString('zh-CN');
}

export function fmtTime(t) {
  if (!t) return '—';
  const d = new Date(typeof t === 'number' && t < 1e12 ? t * 1000 : t);
  if (Number.isNaN(d.getTime())) return String(t);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 规范化资源发布/更新日期，统一输出 YYYY-MM-DD（杜绝乱码时间戳或 Invalid Date） */
export function fmtDateShort(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw === 'number' || /^\d{10,13}$/.test(String(raw).trim())) {
    const num = Number(String(raw).trim());
    if (!Number.isFinite(num) || num <= 0) return '';
    const ms = num < 1e11 ? num * 1000 : num;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime()) || d.getFullYear() < 2000 || d.getFullYear() > 2100) return '';
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  const s = sanitizeText(raw, 48);
  if (!s) return '';
  // 匹配 2025-07-02 / 2025/7/2 / 2025.07.02 / 2025年7月2日（含后接时间或 ISO T）
  const ymd = s.match(/\b(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/);
  if (ymd) {
    const y = Number(ymd[1]);
    const m = Number(ymd[2]);
    const d = Number(ymd[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  // 匹配合法的相对中文时间词（如 今天 / 昨天 / 3天前 / 2小时前）
  if (/^(刚刚|今天|昨天|前天|\d+\s*(分钟|小时|天|周|个月|年)前)$/.test(s)) {
    return s.replace(/\s+/g, '');
  }
  // 兜底交给 Date 解析（如 RFC 2822 或完整 ISO）
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime()) && parsed.getFullYear() >= 2000 && parsed.getFullYear() <= 2100) {
    const pad = (x) => String(x).padStart(2, '0');
    return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
  }
  return '';
}

export function fmtRel(t) {
  if (!t) return '—';
  const d = new Date(typeof t === 'number' && t < 1e12 ? t * 1000 : t);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (Number.isNaN(diff)) return String(t);
  if (diff < 45) return '刚刚';
  if (diff < 3600) return `${Math.round(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.round(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.round(diff / 86400)} 天前`;
  return fmtTime(t);
}

export function fmtSpeed(bps) {
  const v = Number(bps);
  if (!Number.isFinite(v) || v <= 0) return '';
  return `${fmtBytes(v)}/s`;
}

export function pct(v, total) {
  const a = Number(v);
  const b = Number(total);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= 0) return 0;
  return Math.max(0, Math.min(100, (a / b) * 100));
}

/** 从对象中取第一个存在的字段 */
export function pick(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (k.includes('.')) {
      const v = k.split('.').reduce((o, kk) => (o && typeof o === 'object' ? o[kk] : undefined), obj);
      if (v !== undefined && v !== null && v !== '') return v;
    } else if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
      return obj[k];
    }
  }
  return undefined;
}

/** 净文本化：剥离不可见控制符、双向排版劫持符与外源偶发 HTML 标签，杜绝破坏前端排版 */
export function sanitizeText(v, maxLen = 240) {
  if (v === undefined || v === null) return '';
  const raw = String(v)
    // 移除 ASCII 控制符与 Unicode 双向文字覆写控制符
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  // 若外源误返 HTML 片段，剥离成对或孤立标签外壳但保留可读文本；剥离后若为空则回退原纯文本（由 esc() 转义显示）
  const stripped = raw.replace(/<\/?[a-zA-Z][\w:-]*(?:\s+[^<>]*)?\/?>/g, ' ').replace(/\s+/g, ' ').trim();
  const clean = stripped || raw;
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

/** 仅允许合法的 http / https 分享链接用于 <a href>，拦截 javascript: / data: 等危险协议 */
export function safeHttpUrl(raw) {
  const s = String(raw || '').replace(/[\u0000-\u001F\u007F\s]+/g, '').trim();
  if (!/^https?:\/\/[^\s<>"]+$/i.test(s)) return '';
  return s;
}

/** 规整搜索结果 */
export function normResult(r, i) {
  const rawUrl = String(pick(r, 'url', 'shareUrl', 'share_url', 'link', 'href') || '').trim();
  const url = safeHttpUrl(rawUrl);
  const provider = pick(r, 'provider', 'pan', 'cloud', 'cloudType', 'cloud_type', 'netdisk', 'type') || guessPanFromUrl(url || rawUrl);
  const title = sanitizeText(pick(r, 'title', 'name', 'note', 'fileName'), 220) || '未命名资源';
  const rawSizeBytes = Number(pick(r, 'sizeBytes', 'totalSizeBytes', 'bytes', 'check.sizeBytes', 'check.totalSizeBytes', 'meta.sizeBytes', 'size') ?? 0);
  const sizeBytes = Number.isFinite(rawSizeBytes) && rawSizeBytes > 0 ? rawSizeBytes : 0;
  const rawSizeText = sanitizeText(pick(r, 'sizeText', 'size_text', 'sizeStr', 'check.sizeText', 'meta.sizeText') || '', 40);
  const sizeText = rawSizeText || (sizeBytes > 0 ? fmtBytes(sizeBytes) : '');
  const rawFileCount = Number(pick(r, 'fileCount', 'file_count', 'rootItemsCount', 'itemCount', 'check.fileCount', 'check.rootItemsCount') ?? 0);
  const fileCount = Number.isFinite(rawFileCount) && rawFileCount > 0 ? rawFileCount : 0;
  const rawRootCount = Number(pick(r, 'rootItemsCount', 'check.rootItemsCount') ?? 0);
  const rootItemsCount = Number.isFinite(rawRootCount) && rawRootCount > 0 ? rawRootCount : 0;
  const rawPublishedAt = pick(r, 'publishedAt', 'published_at', 'publishTime', 'createdAt');
  const rawUpdatedAt = pick(r, 'updatedAt', 'updated_at', 'check.updatedAt', 'check.publishedAt', 'shareTime', 'datetime', 'time', 'date');
  const rawTimeVal = rawPublishedAt ?? rawUpdatedAt ?? '';
  const displayDate = fmtDateShort(rawPublishedAt) || fmtDateShort(rawUpdatedAt) || '';
  return {
    raw: r,
    id: String(pick(r, 'id', 'resultId', 'uid') ?? `${i}-${url || rawUrl}`),
    title,
    url,
    rawUrl,
    password: sanitizeText(pick(r, 'password', 'pwd', 'code', 'extractCode', 'passcode', 'passCode') || '', 24),
    provider: panId(provider),
    category: pick(r, 'category', 'cat', 'kind') || 'other',
    size: sizeBytes || pick(r, 'sizeBytes', 'bytes', 'size'),
    sizeBytes,
    sizeText,
    fileCount,
    rootItemsCount,
    source: sanitizeText(pick(r, 'source', 'sourceName', 'source_name', 'origin', 'channel') || '', 60),
    publishedAt: rawPublishedAt !== undefined && rawPublishedAt !== null ? sanitizeText(String(rawPublishedAt), 48) : '',
    updatedAt: rawUpdatedAt !== undefined && rawUpdatedAt !== null ? sanitizeText(String(rawUpdatedAt), 48) : '',
    displayDate,
    time: displayDate || sanitizeText(String(rawTimeVal || ''), 40),
    status: pick(r, 'checkStatus', 'linkStatus', 'status', 'check.status', 'health') ?? (r && r.alive === true ? 'alive' : r && r.alive === false ? 'dead' : undefined),
    blocked: Boolean(pick(r, 'blocked', 'filtered')),
    fromPrivateLibrary: Boolean(pick(r, 'fromPrivateLibrary', 'fromLibrary', 'isPrivateLibrary')),
    badge: sanitizeText(pick(r, 'badge', 'originBadge') || '', 30),
    libraryItemId: pick(r, 'libraryItemId', 'itemId') || '',
    sourceId: String(pick(r, 'sourceId', 'source_id') || ''),
    needsResolve: Boolean(pick(r, 'needsResolve', 'needs_resolve')),
    detailUrl: safeHttpUrl(String(pick(r, 'detailUrl', 'detail_url') || '')),
    listPageUrl: safeHttpUrl(String(pick(r, 'listPageUrl', 'list_page_url') || '')),
  };
}

export function guessPanFromUrl(url) {
  const u = String(url || '').toLowerCase();
  if (u.includes('pan.quark.cn/s/') || u.includes('quark.cn')) return 'quark';
  if (u.includes('pan.baidu.com/') || u.includes('yun.baidu.com/') || u.includes('baidu.com')) return 'baidu';
  if (u.includes('drive.uc.cn/') || /(?:^|\/\/)fast\.uc\.cn(?:\/|$)/i.test(u) || u.includes('uc.cn') || u.includes('ucdrive')) return 'uc';
  if (u.includes('xunlei.com')) return 'xunlei';
  if (u.includes('alipan.com') || u.includes('aliyundrive.com')) return 'aliyun';
  if (u.includes('yun.139.com') || u.includes('caiyun.139.com') || u.includes('139.com')) return 'caiyun';
  if (u.includes('123pan') || u.includes('123684') || u.includes('123912') || u.includes('123865') || u.includes('123592')) return 'pan123';
  if (/(?:^|\/\/|\.)(?:i?lanzou[a-z0-9]*|lanzn)\.com\//i.test(u) || u.includes('lanzou') || u.includes('lanzn')) return 'lanzou';
  if (u.includes('cloud.189.cn')) return 'tianyi';
  if (u.includes('115.com') || u.includes('115cdn.com') || u.includes('anxia.com')) return 'pan115';
  if (u.includes('guangyapan.com') || u.includes('pan.guangya.') || u.includes('guangya.cn')) return 'guangya';
  if (u.includes('wukongwp.com') || u.includes('pan.wkbrowser.com') || u.includes('wukongpan.com')) return 'wukong';
  if (u.includes('mypikpak.com')) return 'pikpak';
  if (/(?:^|\/\/|\.)feijipan\.com\//i.test(u)) return 'feijipan';
  if (u.includes('drive.google.com')) return 'google';
  return '';
}

export function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

/** AI Agent 工具中文名、工位映射（0~4 对应天工物流枢 B1~B5）与视觉特征 */
export const AGENT_TOOL_META = {
  search_resources: { label: '多源搜盘测活', code: 'search_resources', stage: 0, kind: 'search' },
  check_links: { label: '免登录批量测活', code: 'check_links', stage: 1, kind: 'check' },
  relay_to_pool: { label: '跨盘桥接同步', code: 'relay_to_pool', stage: 3, kind: 'relay', crossDisk: true },
  cross_disk_bridge: { label: '跨盘桥接同步', code: 'cross_disk_bridge', stage: 3, kind: 'cross_disk', crossDisk: true },
  scan_local_folder: { label: '本地目录扫描', code: 'scan_local_folder', stage: 2, kind: 'scan' },
  ingest_local_upload: { label: '本地加工多盘直传', code: 'ingest_local_upload', stage: 3, kind: 'ingest' },
  clean_local_ads: { label: '广告文件清洗', code: 'clean_local_ads', stage: 2, kind: 'clean' },
  merge_video_series: { label: 'FFmpeg 多集视频合成', code: 'merge_video_series', stage: 2, kind: 'merge' },
  list_library: { label: '资料库检索分析', code: 'list_library', stage: 4, kind: 'library' },
  check_library_health: { label: '资料库死链巡检', code: 'check_library_health', stage: 1, kind: 'check', allPans: true },
  heal_library_item: { label: '死链智能补链', code: 'heal_library_item', stage: 4, kind: 'heal', crossDisk: true },
  generate_promo_copy: { label: '多盘推广文案生成', code: 'generate_promo_copy', stage: 4, kind: 'share' },
  pool_overview: { label: '全盘号池巡检', code: 'pool_overview', stage: 1, kind: 'probe', allPans: true },
  cleanup_temp_space: { label: '临时转存区清理', code: 'cleanup_temp_space', stage: 2, kind: 'cleanup', allPans: true },
  toggle_hotfolder: { label: '热文件夹接管配置', code: 'toggle_hotfolder', stage: 2, kind: 'hotfolder' },
  set_local_cleanup_policy: { label: '循环腾空间策略配置', code: 'set_local_cleanup_policy', stage: 2, kind: 'clean' },
  watch_and_cycle_folder: { label: '热文件夹循环接管', code: 'watch_and_cycle_folder', stage: 2, kind: 'hotfolder' },
  get_space_stats: { label: '本地磁盘余量探测', code: 'get_space_stats', stage: 1, kind: 'quota' },
  batch_rename_cloud_files: { label: '云盘批量重命名', code: 'batch_rename_cloud_files', stage: 2, kind: 'process' },
  render_platform_promo: { label: '9大平台高定排版生成', code: 'render_platform_promo', stage: 4, kind: 'share' },
  send_test_notification: { label: '多渠道实时通知推送', code: 'send_test_notification', stage: 4, kind: 'share' },
  export_backup_summary: { label: '备份迁移状态核验', code: 'export_backup_summary', stage: 4, kind: 'library' },
  configure_brand_kit: { label: '品牌配套件策略配置', code: 'configure_brand_kit', stage: 2, kind: 'process' },
  batch_attach_brand_kit: { label: '批量投放品牌配套件', code: 'batch_attach_brand_kit', stage: 3, kind: 'upload' },
  organize_cloud_folder: { label: '云端目录智能整理', code: 'organize_cloud_folder', stage: 2, kind: 'process' },
  move_cloud_files: { label: '云端文件归类移动', code: 'move_cloud_files', stage: 2, kind: 'process' },
};

export function agentToolInfo(toolName, fallbackLabel = '') {
  const key = String(toolName || '').trim();
  if (key && AGENT_TOOL_META[key]) return AGENT_TOOL_META[key];
  const low = key.toLowerCase();
  if (/pool|account|quota/.test(low)) return { label: fallbackLabel || '全盘号池巡检', code: key || 'pool_inspect', stage: 1, kind: 'probe', allPans: true };
  if (/search|discover/.test(low)) return { label: fallbackLabel || '多源搜盘测活', code: key || 'search', stage: 0, kind: 'search' };
  if (/bridge|relay|transfer|cross/.test(low)) return { label: fallbackLabel || '跨盘桥接同步', code: key || 'bridge', stage: 3, kind: 'relay', crossDisk: true };
  if (/check|probe|health/.test(low)) return { label: fallbackLabel || '链路存活测活', code: key || 'check', stage: 1, kind: 'check' };
  if (/merge|clean|scan|hot|cycle|zip|temp/.test(low)) return { label: fallbackLabel || '本地加工处理', code: key || 'process', stage: 2, kind: 'process' };
  if (/upload|ingest/.test(low)) return { label: fallbackLabel || '多盘分拣直传', code: key || 'upload', stage: 3, kind: 'upload' };
  if (/library|promo|heal|backup|share|opc/.test(low)) return { label: fallbackLabel || '资料换链与冷备', code: key || 'dispatch', stage: 4, kind: 'share' };
  return { label: fallbackLabel || (key ? `工具 ${key}` : '指令推演规划'), code: key || 'agent_plan', stage: 0, kind: 'agent' };
}

/** 智能跨盘双模缓存策略预设（与后端 GET/PUT /api/settings/bridge 保持 100% 对齐） */
export const BRIDGE_MODES = [
  {
    id: 'smart',
    name: '智能双模（推荐）',
    short: '智能双模',
    icon: 'zap',
    desc: '≤ 阈值整包高速暂存并多盘独立全速并发上传（传完自动清空），超出自动切回零落盘引擎',
  },
  {
    id: 'staged_disk',
    name: '始终整包高速暂存',
    short: '整包暂存',
    icon: 'hardDrive',
    desc: '全部跨盘任务优先整包缓存到本地并多盘独立全速并发（硬盘余量不足时自动保护降级）',
  },
  {
    id: 'zero_disk',
    name: '始终零落盘纯内存',
    short: '零落盘',
    icon: 'route',
    desc: '0 B 硬盘占用，适合极小硬盘或纯内存环境',
  },
];

export const BRIDGE_THRESHOLD_PRESETS = [2, 10, 50, 100, 200];

export function normalizeBridgeSettings(raw) {
  const src = (raw && typeof raw === 'object') ? (raw.bridge || raw.settings || raw) : {};
  const rawMode = String(src.bridgeCacheMode || src.cacheMode || 'smart').trim().toLowerCase();
  const bridgeCacheMode = ['smart', 'staged_disk', 'zero_disk'].includes(rawMode) ? rawMode : 'smart';
  const rawGb = Number(src.bridgeDiskThresholdGb ?? src.diskThresholdGb ?? 50);
  const bridgeDiskThresholdGb = Number.isFinite(rawGb) ? Math.max(0.5, Math.min(2000, Math.round(rawGb * 10) / 10)) : 50;
  const bridgeTempDir = String(src.bridgeTempDir ?? src.tempDir ?? '').trim();
  const resolvedTempDir = String(src.resolvedTempDir || bridgeTempDir || '').trim();
  const freeDiskBytes = Number(src.freeDiskBytes ?? 0);
  const safeFreeBytes = Number.isFinite(freeDiskBytes) && freeDiskBytes > 0 ? freeDiskBytes : 0;
  const freeDiskText = String(src.freeDiskText || (safeFreeBytes > 0 ? fmtBytes(safeFreeBytes) : '')).trim();
  return {
    bridgeCacheMode,
    bridgeDiskThresholdGb,
    bridgeTempDir,
    resolvedTempDir,
    freeDiskBytes: safeFreeBytes,
    freeDiskText,
  };
}

export function formatBridgeStrategyText(cfg, overrideMode = '') {
  const norm = normalizeBridgeSettings(cfg);
  const mode = ['smart', 'staged_disk', 'zero_disk'].includes(overrideMode) ? overrideMode : norm.bridgeCacheMode;
  const gbText = Number.isInteger(norm.bridgeDiskThresholdGb)
    ? `${norm.bridgeDiskThresholdGb} GB`
    : `${norm.bridgeDiskThresholdGb.toFixed(1)} GB`;
  if (mode === 'staged_disk') {
    return `始终整包高速暂存（多盘独立并发 · 传完自动删）`;
  }
  if (mode === 'zero_disk') {
    return `始终零落盘纯内存（0 B 本地硬盘占用）`;
  }
  return `智能双模（≤ ${gbText} 整包高速暂存 · 传完自动删）`;
}

/** 跨盘传输模式元信息（双模整包暂存并发 / 零落盘流式 / 跨盘秒传） */
export const TRANSFER_MODE_META = {
  same_disk_instant: { id: 'same_disk_instant', label: '同盘云端秒转 · 0 流量', short: '同盘秒转', cls: 'ok', icon: 'zap' },
  staged_disk_parallel: { id: 'staged_disk_parallel', label: '整包暂存 · 独立多盘并发', short: '整包并发', cls: 'accent', icon: 'zap' },
  zero_disk_instant: { id: 'zero_disk_instant', label: '跨盘秒传 · 0 B 落盘', short: '跨盘秒传', cls: 'ok', icon: 'zap' },
  zero_disk_stream: { id: 'zero_disk_stream', label: '零落盘流式 · 0 B 落盘', short: '零落盘流式', cls: 'accent', icon: 'route' },
  zero_disk_ram: { id: 'zero_disk_ram', label: '零落盘流式 · 0 B 落盘', short: '零落盘流式', cls: 'accent', icon: 'route' },
  rolling_file_cache: { id: 'rolling_file_cache', label: '逐文件滚动缓存', short: '滚动缓存', cls: 'warn', icon: 'drive' },
};

export function transferModeInfo(mode) {
  const k = String(mode || '').trim().toLowerCase();
  return TRANSFER_MODE_META[k] || null;
}

/** 跨盘桥接 5 阶段定义 */
export const CROSS_DISK_STAGES = [
  { id: 'source_relay', label: '源盘秒转' },
  { id: 'stream_pull', label: '高速拉取/哈希' },
  { id: 'target_upload', label: '多盘独立并发上传' },
  { id: 'clean_cache', label: '清空缓存/零残留' },
  { id: 'links_ready', label: '产出多盘链接' },
];

/** 识别跨盘任务所处的阶段索引（0~4，-1 表示未开始） */
export function resolveCrossDiskStage(task) {
  const st = String(task?.status || '').toLowerCase();
  if (['done', 'completed', 'success', 'succeeded'].includes(st)) return 4;
  const raw = `${task?.stage || ''} ${task?.step || ''} ${task?.message || ''}`.toLowerCase();
  const prog = Number(task?.progress || 0);
  if (/bridge_target_done_/.test(raw)) return 2;
  if (/links?_ready|library|done|completed|finish|多盘链接|已入库|产出/.test(raw)) return 4;
  if (/staged_cleanup|clean|tmp|cache|purge|删除.*缓存|清理.*缓存|清理临时|释放内存|零残留/.test(raw)) return 3;
  if (/staged_uploading|upload|cold_backup|target|instant|目标盘|上传|冷备|秒传/.test(raw)) return 2;
  if (/staged_downloading|download|pull|fetch|stream|hash|拉取|下载|哈希/.test(raw)) return 1;
  if (/source|relay|save|转存|秒转|prepare|init/.test(raw)) return 0;
  if (prog >= 95) return 4;
  if (prog >= 82) return 3;
  if (prog >= 50) return 2;
  if (prog >= 20) return 1;
  if (prog > 0 || st === 'running') return 0;
  return -1;
}

/** 将后端机读 stage 翻译为清晰的中文提示 */
export function formatStageText(stage, fallback = '') {
  const s = String(stage || '').trim();
  if (!s) return fallback;
  if (/[\u4e00-\u9fa5]/.test(s)) return s;
  const low = s.toLowerCase();
  const upMatch = /^(?:bridge_)?uploading_(.+)$/.exec(low);
  if (upMatch) return `正在上传至 ${panInfo(upMatch[1]).name}`;
  const doneMatch = /^bridge_target_done_(.+)$/.exec(low);
  if (doneMatch) return `${panInfo(doneMatch[1]).name}已完成上传并建链`;
  const dlSeqMatch = /^downloading_(\d+)_of_(\d+)$/.exec(low);
  if (dlSeqMatch) return `正在下载第 ${dlSeqMatch[1]} / ${dlSeqMatch[2]} 个文件`;
  const dlMatch = /^(?:bridge_)?downloading_(.+)$/.exec(low);
  if (dlMatch) {
    const known = PANS.some((p) => p.id === panId(dlMatch[1]));
    return known ? `正在从 ${panInfo(dlMatch[1]).name} 高速拉取` : `正在读取 ${s.replace(/^(?:bridge_)?downloading_/i, '')}`;
  }
  const rlMatch = /^relaying_(\d+)_of_(\d+)$/.exec(low);
  if (rlMatch) return `正在同步第 ${rlMatch[1]} / ${rlMatch[2]} 项资源`;
  const map = {
    queued: '等待队列调度',
    verifying_stability: '静默稳定期与半成品校验中',
    scanning: '扫描本地文件与品类识别中',
    cleaning_ads: '正在清洗广告与引流垃圾文件',
    merging_video: 'FFmpeg 多集视频合成中',
    repackaging_anti_swallow: '防吞重打包（加密压缩 / 使用说明）生成中',
    packing_zip: '正在打包归档 ZIP',
    verifying_and_cleaning_local: '全目标校验通过，安全清理本地源中',
    source_relay: '源盘云端秒转至临时中转区',
    relay_source: '源盘云端秒转至临时中转区',
    bridge_source_relay: '源盘云端秒转至临时中转区',
    staged_downloading: '源盘整包高速并发拉取中（传完自动清空）',
    staged_uploading: '整包已就绪 · 多盘独立全速并发上传中',
    staged_disk_parallel: '整包高速暂存 · 多盘独立全速并发',
    staged_cleanup: '同步完成，正在清空本地暂存缓存（0 残留）',
    bridge_fallback_zero_disk: '当前磁盘可用空间不足整包暂存，已自动切回零落盘流式引擎',
    bridge_hashing: '纯内存流式计算文件哈希（0 B 落盘 · 尝试跨盘秒传）',
    zero_disk_hash: '纯内存流式计算文件哈希（0 B 落盘 · 尝试跨盘秒传）',
    zero_disk_instant: '命中目标盘跨盘秒传（0 B 上传 · 0 B 落盘）',
    zero_disk_stream: '零落盘纯内存滑动分片直传目标盘（0 B 本地硬盘占用）',
    zero_disk_ram: '零落盘纯内存滑动分片直传目标盘（0 B 本地硬盘占用）',
    rolling_file_cache: '逐文件滚动缓存搬运中（单文件校验后秒删）',
    bridge_downloading: '正在从源盘内存流式拉取（0 B 落盘优先）',
    downloading: '正在从源盘流式拉取',
    stream_pull: '正在从源盘内存流式拉取',
    bridge_uploading: '正在向异构目标网盘全速直传并生成分享链',
    uploading: '正在向目标网盘上传',
    bridge_cleanup: '同步校验完成，清理临时中转区与缓存残留',
    cleaning_cache: '同步校验完成，清理临时中转区与缓存残留',
    cleanup_cache: '同步校验完成，清理临时中转区与缓存残留',
    links_ready: '多盘链接已聚合写入资料库',
    completed: '任务已完成',
    done: '任务已完成',
  };
  return map[low] || fallback || s;
}
