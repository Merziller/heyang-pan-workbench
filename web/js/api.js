/**
 * 禾杨云盘工坊 · API / SSE 客户端
 * - 自动识别基础前缀：window.__HEYANG_PAN_API_BASE__ > ?api= > 路径推断（/api/pan-workbench）> /api
 * - 支持服务器 / NAS 部署的访问令牌（localStorage 持久化，Bearer 头 + SSE 查询参数）
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */

const TOKEN_KEY = 'heyang-pan.accessToken';

function resolveBase() {
  try {
    const injected = window.__HEYANG_PAN_API_BASE__;
    if (typeof injected === 'string' && injected.trim()) return injected.trim().replace(/\/+$/, '');
    const qs = new URLSearchParams(location.search);
    const q = qs.get('api');
    if (q && /^(\/|https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/)/i.test(q)) return q.replace(/\/+$/, '');
    if (/\/api\/pan-workbench(\/|$)/.test(location.pathname)) return '/api/pan-workbench';
    if (location.protocol === 'file:') return 'http://127.0.0.1:43120/api';
  } catch { /* 忽略 */ }
  return '/api';
}

export const API_BASE = resolveBase();

export class ApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

export function getToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; }
}
export function setToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* 忽略 */ }
}

/** 手机扫码携带 ?token=... 自动落盘并立即擦除地址栏参数，防止截图/历史泄露 */
export function consumeUrlToken() {
  try {
    const url = new URL(location.href);
    const t = (url.searchParams.get('token') || url.searchParams.get('access_token') || '').trim();
    if (!t) return '';
    setToken(t);
    url.searchParams.delete('token');
    url.searchParams.delete('access_token');
    const clean = `${url.pathname}${url.search}${url.hash}`;
    history.replaceState(null, '', clean);
    return t;
  } catch {
    return '';
  }
}

consumeUrlToken();

let unauthorizedHandler = null;
/** 注册 401 处理器（弹出访问令牌输入） */
export function onUnauthorized(fn) { unauthorizedHandler = fn; }

function buildUrl(path, query) {
  const p = path.startsWith('/') ? path : `/${path}`;
  let url = API_BASE + p;
  if (query && typeof query === 'object') {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      qs.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    const s = qs.toString();
    if (s) url += (url.includes('?') ? '&' : '?') + s;
  }
  return url;
}

/** 解包统一响应：{ ok, data } / { success, data } → data；否则原样返回 */
export function unwrap(json) {
  if (json && typeof json === 'object' && !Array.isArray(json) && 'data' in json && ('ok' in json || 'success' in json || 'code' in json)) {
    return json.data;
  }
  return json;
}

function extractError(json, status) {
  if (!json) return `请求失败（HTTP ${status}）`;
  if (typeof json === 'string') return json.slice(0, 200);
  const e = json.error;
  if (typeof e === 'string') return json.message && json.message !== e ? `${json.message}` : e;
  if (e && typeof e === 'object') return e.message || e.code || `请求失败（HTTP ${status}）`;
  return json.message || json.msg || `请求失败（HTTP ${status}）`;
}

/**
 * 发起 API 请求
 * @param {string} path 以 / 开头的接口路径（不含基础前缀）
 * @param {{method?:string, body?:any, query?:object, signal?:AbortSignal, timeout?:number, raw?:boolean}} [opts]
 */
export async function api(path, opts = {}) {
  const { method = 'GET', body, query, signal, timeout = 30000, raw = false, allowFail = false } = opts;
  const headers = { Accept: 'application/json' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const ctrl = new AbortController();
  const timer = timeout > 0 ? setTimeout(() => ctrl.abort(new DOMException('请求超时', 'TimeoutError')), timeout) : null;
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
  }
  let res;
  try {
    res = await fetch(buildUrl(path, query), { method, headers, body: payload, signal: ctrl.signal, credentials: 'same-origin' });
  } catch (err) {
    if (timer) clearTimeout(timer);
    const aborted = err && (err.name === 'AbortError' || err.name === 'TimeoutError');
    throw new ApiError(aborted ? '请求超时或已取消' : '无法连接禾杨云盘工坊引擎，请确认本机服务已启动', 0, null);
  }
  if (timer) clearTimeout(timer);
  const ct = res.headers.get('content-type') || '';
  let json = null;
  if (ct.includes('application/json')) {
    try { json = await res.json(); } catch { json = null; }
  } else {
    const text = await res.text().catch(() => '');
    json = text ? { message: text } : null;
  }
  if (res.status === 401 && unauthorizedHandler) unauthorizedHandler();
  const softFail = res.ok && allowFail;
  if (!res.ok || (!softFail && ((json && json.ok === false) || (json && json.success === false)))) {
    throw new ApiError(extractError(json, res.status), res.status, json);
  }
  return raw ? json : unwrap(json);
}

export const get = (path, query, opts) => api(path, { ...opts, query });
export const post = (path, body = {}, opts) => api(path, { ...opts, method: 'POST', body });
export const put = (path, body = {}, opts) => api(path, { ...opts, method: 'PUT', body });
export const patch = (path, body = {}, opts) => api(path, { ...opts, method: 'PATCH', body });
export const del = (path, opts) => api(path, { ...opts, method: 'DELETE' });

export function buildApiUrl(path, query) {
  return buildUrl(path, query);
}

/** 本机双保险扫码登录专用客户端封装（桌面弹窗 + 实时官方二维码） */
export const browserLoginApi = {
  start: (payload) => post('/pool/browser-login/start', payload, { timeout: 30000 }),
  status: (sessionId) => get('/pool/browser-login/status', { sessionId }, { timeout: 10000, allowFail: true }),
  qr: (sessionId, { refresh = false } = {}) => get('/pool/browser-login/qr', { sessionId, refresh: refresh ? '1' : undefined, _t: Date.now() }, { timeout: 15000, allowFail: true }),
  focus: (sessionId) => post('/pool/browser-login/focus', { sessionId, id: sessionId }, { timeout: 10000, allowFail: true }),
  extract: (payload) => post('/pool/browser-login/extract', payload, { timeout: 45000, allowFail: true }),
  cancel: (sessionId) => post('/pool/browser-login/cancel', { sessionId, id: sessionId }, { timeout: 10000, allowFail: true }),
};

/** 分享链接目录树精准浏览（供 Tab 1 搜盘选文件转存） */
export const inspectShareApi = (payload) => post('/discover/inspect-share', payload, { timeout: 45000 });

/** 在线网盘目录大小批量异步统计（供 Tab 5 云盘管理「大小」列） */
export const folderSizesApi = (payload, opts = {}) => post('/files/folder-sizes', payload, { timeout: 45000, allowFail: true, ...opts });

/** 在线网盘全盘/目录深度模糊搜索（对接 GET /api/files/search） */
export const searchCloudFilesApi = ({ accountId, query, dirId, dirPath, limit = 100 } = {}, opts = {}) =>
  get('/files/search', { accountId, query, dirId, dirPath, limit }, { timeout: 45000, allowFail: true, ...opts });

/** 资料库批量全层递归刷新内层子作品索引（对接 POST /api/library/refresh-all-index） */
export const refreshAllLibraryIndexApi = ({ syncPushTargets = true, onlyEmpty = false } = {}, opts = {}) =>
  post('/library/refresh-all-index', { syncPushTargets: Boolean(syncPushTargets), onlyEmpty: Boolean(onlyEmpty) }, { timeout: 300000, allowFail: true, ...opts });

/** 智能跨盘双模缓存策略配置（对接 GET/PUT /api/settings/bridge，自动兼容 /api/settings） */
export const bridgeSettingsApi = {
  async get() {
    try {
      return await get('/settings/bridge', undefined, { timeout: 10000 });
    } catch (err) {
      if (err && (err.status === 404 || err.status === 405)) {
        return get('/settings', undefined, { timeout: 10000 });
      }
      throw err;
    }
  },
  async put(payload) {
    try {
      return await put('/settings/bridge', payload, { timeout: 15000 });
    } catch (err) {
      if (err && (err.status === 404 || err.status === 405)) {
        return put('/settings', payload, { timeout: 15000 });
      }
      throw err;
    }
  },
};

/** 从多种返回结构中取出数组 */
export function asList(res, ...keys) {
  if (Array.isArray(res)) return res;
  if (!res || typeof res !== 'object') return [];
  const tryKeys = keys.length ? keys : [];
  for (const k of [...tryKeys, 'items', 'list', 'results', 'rows', 'records', 'data']) {
    const v = res[k];
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const kk of ['items', 'list', 'results']) if (Array.isArray(v[kk])) return v[kk];
    }
  }
  return [];
}

/**
 * SSE 事件连接（自动重连，指数退避）
 * @param {(type:string, data:any)=>void} onEvent
 * @param {(status:'connecting'|'open'|'closed')=>void} onStatus
 */
export function connectEvents(onEvent, onStatus) {
  const TYPES = ['hello', 'topology.pulse', 'task.update', 'agent.event', 'hotfolder.detected', 'pool.quota', 'library.update', 'isolation.update', 'discover.progress', 'ping', 'heartbeat'];
  let es = null;
  let retry = 0;
  let stopped = false;
  let timer = null;

  const open = () => {
    if (stopped) return;
    onStatus && onStatus('connecting');
    const token = getToken();
    const url = buildUrl('/events', token ? { token } : undefined);
    try {
      es = new EventSource(url, { withCredentials: false });
    } catch {
      schedule();
      return;
    }
    es.onopen = () => { retry = 0; onStatus && onStatus('open'); };
    es.onerror = () => {
      onStatus && onStatus('closed');
      if (es) es.close();
      es = null;
      schedule();
    };
    const handle = (type) => (ev) => {
      let data = ev.data;
      try { data = JSON.parse(ev.data); } catch { /* 文本事件 */ }
      // 兼容统一信封 { type, data }
      if (type === 'message' && data && typeof data === 'object' && typeof data.type === 'string') {
        onEvent(data.type, data.data !== undefined ? data.data : data.payload !== undefined ? data.payload : data);
        return;
      }
      onEvent(type, data);
    };
    es.onmessage = handle('message');
    for (const t of TYPES) es.addEventListener(t, handle(t));
  };
  const schedule = () => {
    if (stopped) return;
    clearTimeout(timer);
    const wait = Math.min(15000, 1000 * Math.pow(1.7, retry++));
    timer = setTimeout(open, wait);
  };
  const onVis = () => {
    if (document.visibilityState === 'visible' && !es && !stopped) { retry = 0; clearTimeout(timer); open(); }
  };
  document.addEventListener('visibilitychange', onVis);
  open();
  return {
    close() {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVis);
      if (es) es.close();
    },
    reconnect() { if (es) es.close(); es = null; retry = 0; clearTimeout(timer); open(); },
  };
}
