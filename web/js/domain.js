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
];

const ALIAS = {
  quark: 'quark', kuake: 'quark', '夸克': 'quark',
  baidu: 'baidu', bdpan: 'baidu', baidupan: 'baidu', '百度': 'baidu',
  uc: 'uc', ucpan: 'uc', ucdrive: 'uc',
  xunlei: 'xunlei', thunder: 'xunlei', '迅雷': 'xunlei',
  aliyun: 'aliyun', alipan: 'aliyun', aliyundrive: 'aliyun', ali: 'aliyun', '阿里': 'aliyun',
  caiyun: 'caiyun', mobile: 'caiyun', '139': 'caiyun', yun139: 'caiyun', cmcc: 'caiyun', '移动': 'caiyun',
  google: 'google', gdrive: 'google', google_drive: 'google', googledrive: 'google', 'google-drive': 'google',
  pan123: 'pan123', '123': 'pan123', '123pan': 'pan123', yun123: 'pan123',
  lanzou: 'lanzou', lanzoui: 'lanzou', lanzoux: 'lanzou', '蓝奏': 'lanzou',
  tianyi: 'tianyi', cloud189: 'tianyi', '189': 'tianyi', ctyun: 'tianyi',
  pan115: 'pan115', '115': 'pan115',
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
    paused: ['warn', '已暂停'], done: ['ok', '已完成'], completed: ['ok', '已完成'], success: ['ok', '已完成'], succeeded: ['ok', '已完成'],
    failed: ['danger', '失败'], error: ['danger', '失败'], cancelled: ['muted', '已取消'], canceled: ['muted', '已取消'],
  };
  const m = map[s] || ['muted', raw || '未知'];
  return { cls: m[0], text: m[1], key: s };
}

export function isTaskActive(t) {
  const s = String(t?.status || '').toLowerCase();
  return ['queued', 'pending', 'waiting', 'running', 'processing', 'uploading', 'transferring', 'paused'].includes(s);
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
  return {
    raw: r,
    id: String(pick(r, 'id', 'resultId', 'uid') ?? `${i}-${url || rawUrl}`),
    title,
    url,
    rawUrl,
    password: sanitizeText(pick(r, 'password', 'pwd', 'code', 'extractCode', 'passcode', 'passCode') || '', 24),
    provider: panId(provider),
    category: pick(r, 'category', 'cat', 'kind') || 'other',
    size: pick(r, 'sizeBytes', 'bytes', 'size'),
    sizeText: sanitizeText(pick(r, 'sizeText', 'size_text') || '', 40),
    source: sanitizeText(pick(r, 'source', 'sourceName', 'source_name', 'origin', 'channel') || '', 60),
    time: sanitizeText(pick(r, 'datetime', 'publishedAt', 'updatedAt', 'time', 'date') || '', 40),
    status: pick(r, 'checkStatus', 'linkStatus', 'status', 'check.status', 'health') ?? (r && r.alive === true ? 'alive' : r && r.alive === false ? 'dead' : undefined),
    blocked: Boolean(pick(r, 'blocked', 'filtered')),
  };
}

export function guessPanFromUrl(url) {
  const u = String(url || '').toLowerCase();
  if (u.includes('quark.cn')) return 'quark';
  if (u.includes('baidu.com')) return 'baidu';
  if (u.includes('uc.cn') || u.includes('ucdrive')) return 'uc';
  if (u.includes('xunlei.com')) return 'xunlei';
  if (u.includes('alipan.com') || u.includes('aliyundrive.com')) return 'aliyun';
  if (u.includes('139.com') || u.includes('caiyun')) return 'caiyun';
  if (u.includes('123pan') || u.includes('123684') || u.includes('123912') || u.includes('123865')) return 'pan123';
  if (u.includes('lanzou') || u.includes('lanzn') || u.includes('ilanzou')) return 'lanzou';
  if (u.includes('cloud.189.cn')) return 'tianyi';
  if (u.includes('115.com') || u.includes('115cdn')) return 'pan115';
  if (u.includes('drive.google.com')) return 'google';
  return '';
}

export function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}
