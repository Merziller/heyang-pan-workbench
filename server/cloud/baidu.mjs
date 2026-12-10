/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【百度网盘纯 HTTP 适配器 (server/cloud/baidu.mjs)】
 * 协议接口：https://pan.baidu.com/api/* 与 superfile2 分片直传，纯 Node >=22.13 原生实现。
 * 可选在 PATH 中自动探测 BaiduPCS-Go 加速大文件上传，未安装时自动回退原生 HTTP 分片上传。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
  PURE_AD_SHORTCUT_EXTS,
  SOFTWARE_PACKAGE_EXTS,
  delay,
  doesCloudEntryMatchSourceNames,
  isCloudAdFileName,
  mergeCookieString,
  parseCookieMap,
  readFileSlice,
  readHttpResponse,
  sanitizeDiagnosticMessage,
  streamDownloadToLocal,
  trimTrailingSlash,
  unconfiguredResult,
} from './base.mjs';

export const BAIDU_NETDISK_DOWNLOAD_UA = 'netdisk;P2SP;3.0.0.8;netdisk;11.12.3;PC;PC-Windows;10.0.19045';
export const BAIDU_DLINK_OFFICIAL_UA = 'pan.baidu.com';

const execFileAsync = promisify(execFile);

export const BAIDU_DEFAULT_BASE_URL = 'https://pan.baidu.com';
export const BAIDU_DEFAULT_PCS_BASE_URL = 'https://d.pcs.baidu.com';

/** 解析百度分享链接，提取 surl 与内嵌提取码（兼容 pan.baidu.com / yun.baidu.com 及 /share/init、/share/link） */
export function parseBaiduShareUrl(shareUrl) {
  const raw = String(shareUrl || '').trim();
  const pwdMatch = /[?&]pwd=([A-Za-z0-9]{4,8})/i.exec(raw);
  const pathMatch = /(?:pan|yun)\.baidu\.com\/s\/([A-Za-z0-9_-]{6,64})/i.exec(raw);
  if (pathMatch) {
    const shortId = pathMatch[1];
    const surl = shortId.startsWith('1') && shortId.length > 1 ? shortId.slice(1) : shortId;
    return { ok: true, shortId, surl, passcode: pwdMatch ? pwdMatch[1] : '' };
  }
  const qMatch = /[?&]surl=([A-Za-z0-9_-]{6,64})/i.exec(raw);
  if (qMatch) {
    const surl = qMatch[1];
    const shortId = surl.startsWith('1') ? surl : `1${surl}`;
    return { ok: true, shortId, surl, passcode: pwdMatch ? pwdMatch[1] : '' };
  }
  return { ok: false, shortId: '', surl: '', passcode: '' };
}

export class BaiduPanHttpProvider extends BaseNetdiskProvider {
  constructor({
    cookie = '',
    getCookie = null,
    bduss = '',
    stoken = '',
    bdstoken = '',
    baseUrl = BAIDU_DEFAULT_BASE_URL,
    pcsBaseUrl = BAIDU_DEFAULT_PCS_BASE_URL,
    httpClient = null,
    execFileFn = null,
    baiduPcsBin = '',
    timeoutMs = 15000,
    onCredentialRotated = null,
  } = {}) {
    super({ provider: 'baidu', httpClient, timeoutMs, onCredentialRotated });
    this._staticCookie = String(cookie || '').trim();
    this._staticBduss = String(bduss || '').trim();
    this._staticStoken = String(stoken || '').trim();
    this._cachedBdstoken = String(bdstoken || '').trim();
    this._getCookie = typeof getCookie === 'function' ? getCookie : null;
    this.baseUrl = trimTrailingSlash(baseUrl || BAIDU_DEFAULT_BASE_URL);
    this.pcsBaseUrl = trimTrailingSlash(pcsBaseUrl || BAIDU_DEFAULT_PCS_BASE_URL);
    this.execFileFn = typeof execFileFn === 'function' ? execFileFn : execFileAsync;
    this.baiduPcsBin = String(baiduPcsBin || process.env.BAIDUPCS_GO_BIN || '').trim();
  }

  getCapabilities() {
    return {
      ...super.getCapabilities(),
      uploadLocal: true,
      downloadDirect: true,
    };
  }

  _resolveAuthMaterial() {
    let cookie = this._staticCookie;
    let bduss = this._staticBduss;
    let stoken = this._staticStoken;
    let bdstoken = this._cachedBdstoken;

    if (!cookie && !bduss && this._getCookie) {
      const raw = this._getCookie();
      if (raw && typeof raw === 'object') {
        cookie = String(raw.cookie || raw.baidu_cookie || '').trim();
        bduss = String(raw.bduss || raw.BDUSS || '').trim();
        stoken = String(raw.stoken || raw.STOKEN || '').trim();
        if (!bdstoken && raw.bdstoken) bdstoken = String(raw.bdstoken).trim();
      } else {
        cookie = String(raw || '').trim();
      }
    }

    const cookieMap = parseCookieMap(cookie);
    if (!bduss) bduss = String(cookieMap.get('BDUSS') || '').trim();
    if (!stoken) stoken = String(cookieMap.get('STOKEN') || '').trim();
    if (bduss && !cookieMap.has('BDUSS')) cookie = mergeCookieString(cookie, { BDUSS: bduss });
    if (stoken && !cookieMap.has('STOKEN')) cookie = mergeCookieString(cookie, { STOKEN: stoken });

    return { cookie: cookie.trim(), bduss, stoken, bdstoken };
  }

  hasCredential() {
    return Boolean(this._resolveAuthMaterial().bduss);
  }

  _extractHeaderValue(raw, name) {
    const h = raw?.headers;
    if (!h) return '';
    if (typeof h.get === 'function') return String(h.get(name) || '').trim();
    const target = String(name).toLowerCase();
    for (const [k, v] of Object.entries(h)) {
      if (String(k).toLowerCase() === target) return String(Array.isArray(v) ? v[0] : v || '').trim();
    }
    return '';
  }

  _extractSetCookiePairs(raw) {
    const h = raw?.headers;
    let list = [];
    if (h && typeof h.getSetCookie === 'function') {
      list = h.getSetCookie();
    } else if (h) {
      const sc = typeof h.get === 'function' ? h.get('set-cookie') : h['set-cookie'] || h['Set-Cookie'];
      if (Array.isArray(sc)) list = sc;
      else if (typeof sc === 'string' && sc.trim()) list = [sc];
    }
    const out = {};
    for (const line of list) {
      const first = String(line || '').split(';')[0];
      const idx = first.indexOf('=');
      if (idx <= 0) continue;
      const k = first.slice(0, idx).trim();
      const v = first.slice(idx + 1).trim();
      if (k && v && v.toLowerCase() !== 'deleted') out[k] = v;
    }
    return out;
  }

  /**
   * 百度网盘子域 SSO 自动自愈：
   * 当 BDUSS 有效但缺少 pan.baidu.com 域签发的 STOKEN / PANPSC（例如刚从 passport.baidu.com 扫码返回，
   * 或只填了 BDUSS）导致 /api/quota 等高敏接口报 HTTP 400 / errno -6「用户未登录」时，
   * 跟随 pan.baidu.com/disk/main 的标准 302 跳转链获取真正的网盘 STOKEN + PANPSC 并通过 onCredentialRotated 原子持久化。
   */
  async refreshPanSessionCookies() {
    const auth = this._resolveAuthMaterial();
    if (!auth.bduss) return { ok: false, rotated: false, message: '缺少 BDUSS，无法刷新百度网盘子域会话' };

    const jar = new Map(parseCookieMap(auth.cookie));
    jar.set('BDUSS', auth.bduss);
    const prevStoken = String(jar.get('STOKEN') || '');
    const prevPanPsc = String(jar.get('PANPSC') || '');
    // 先移除可能来自 passport.baidu.com 域的旧 STOKEN，让 pan.baidu.com 走完整 302 链签发网盘专用 STOKEN
    jar.delete('STOKEN');

    let curUrl = `${this.baseUrl}/disk/main`;
    let gotPanStoken = false;
    let gotPanPsc = false;
    try {
      for (let hop = 0; hop < 6; hop++) {
        const cookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
        const raw = await this.httpClient(curUrl, {
          method: 'GET',
          headers: {
            Cookie: cookieHeader,
            'User-Agent': DEFAULT_BROWSER_UA,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          },
          redirect: 'manual',
          timeoutMs: this.timeoutMs,
        });
        const status = Number(raw?.status || 0);
        const setPairs = this._extractSetCookiePairs(raw);
        let curHost = '';
        try {
          curHost = new URL(curUrl).hostname.toLowerCase();
        } catch {
          curHost = '';
        }
        const isPanHost = curHost === 'pan.baidu.com' || curHost === new URL(this.baseUrl).hostname.toLowerCase();
        for (const [k, v] of Object.entries(setPairs)) {
          jar.set(k, v);
          if (k === 'STOKEN' && isPanHost) gotPanStoken = true;
          if (k === 'PANPSC') gotPanPsc = true;
        }
        // 及时消费/取消响应体避免连接挂起
        if (raw && typeof raw.body?.cancel === 'function') {
          await raw.body.cancel().catch(() => {});
        }
        const loc = this._extractHeaderValue(raw, 'location');
        if (status >= 300 && status < 400 && loc) {
          curUrl = new URL(loc, curUrl).toString();
        } else {
          break;
        }
      }
    } catch (err) {
      return { ok: false, rotated: false, message: sanitizeDiagnosticMessage(err?.message || err) };
    }

    const nextStoken = String(jar.get('STOKEN') || '').trim();
    const nextPanPsc = String(jar.get('PANPSC') || '').trim();
    const changed = Boolean(
      (gotPanStoken && nextStoken) ||
      (gotPanPsc && nextPanPsc) ||
      (nextStoken && nextStoken !== prevStoken) ||
      (nextPanPsc && nextPanPsc !== prevPanPsc)
    );
    if (!changed) {
      return { ok: false, rotated: false, message: '百度 302 会话刷新未获得新的网盘 STOKEN/PANPSC' };
    }

    const mergedCookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    this._staticCookie = mergedCookie;
    this._staticBduss = String(jar.get('BDUSS') || auth.bduss);
    if (nextStoken) this._staticStoken = nextStoken;

    await this._notifyCredentialRotated({
      cookie: this._staticCookie,
      bduss: this._staticBduss,
      stoken: this._staticStoken,
      ...(this._cachedBdstoken ? { bdstoken: this._cachedBdstoken } : {}),
    });

    return { ok: true, rotated: true, hasPanStoken: Boolean(nextStoken), hasPanPsc: Boolean(nextPanPsc) };
  }

  _buildUrl(base, endpointPath, query = {}) {
    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const url = new URL(`${trimTrailingSlash(base)}${cleanPath}`);
    url.searchParams.set('clienttype', '0');
    url.searchParams.set('app_id', '250528');
    url.searchParams.set('web', '1');
    url.searchParams.set('channel', 'chunlei');
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async _requestJson(
    method,
    endpointPath,
    { base = this.baseUrl, query = {}, form = null, body = null, headers = {}, extraCookies = {}, timeoutMs, retrySession = true } = {}
  ) {
    const auth = this._resolveAuthMaterial();
    if (!auth.bduss) return unconfiguredResult('baidu', '未配置百度网盘 BDUSS/STOKEN Cookie');
    const finalCookie = mergeCookieString(auth.cookie, extraCookies);
    const url = this._buildUrl(base, endpointPath, query);
    const reqHeaders = {
      Accept: 'application/json, text/plain, */*',
      Referer: `${this.baseUrl}/disk/main`,
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': DEFAULT_BROWSER_UA,
      Cookie: finalCookie,
      ...headers,
    };

    let reqBody = body;
    if (form && typeof form === 'object') {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(form)) {
        if (v !== undefined && v !== null) params.set(k, String(v));
      }
      reqBody = params.toString();
      if (!reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      }
    }

    try {
      const raw = await this.httpClient(url, {
        method,
        headers: reqHeaders,
        body: reqBody,
        timeoutMs: timeoutMs || this.timeoutMs,
      });
      const parsed = await readHttpResponse(raw);
      const payload = parsed.json;
      const payloadErrno = payload && typeof payload === 'object' ? Number(payload.errno ?? payload.error_code ?? 0) : 0;
      const errText = String(payload?.errmsg || payload?.show_msg || parsed.text || '');
      const isHttpAuth =
        parsed.status === 401 ||
        parsed.status === 403 ||
        (parsed.status === 400 && (payloadErrno === -6 || payloadErrno === -9 || /用户未登录|not\s*login/i.test(errText)));

      if (isHttpAuth) {
        if (retrySession && auth.bduss) {
          const healed = await this.refreshPanSessionCookies();
          if (healed.ok) {
            return this._requestJson(method, endpointPath, { base, query, form, body, headers, extraCookies, timeoutMs, retrySession: false });
          }
        }
        return {
          ok: false,
          code: 'AUTH_EXPIRED',
          mode: 'live_http',
          provider: 'baidu',
          errno: payloadErrno || undefined,
          http_status: parsed.status,
          message: sanitizeDiagnosticMessage(payload?.errmsg || `百度鉴权失败 HTTP ${parsed.status}`),
        };
      }
      if (parsed.status === 429) {
        return { ok: false, code: 'RATE_LIMITED', mode: 'live_http', provider: 'baidu', http_status: 429, message: '百度接口触发频控 HTTP 429' };
      }
      if (!parsed.ok || !payload || typeof payload !== 'object') {
        return { ok: false, code: 'UPSTREAM_ERROR', mode: 'live_http', provider: 'baidu', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.errmsg || `百度接口返回异常 HTTP ${parsed.status}`) };
      }
      const errno = Number(payload.errno ?? payload.error_code ?? 0);
      if (errno !== 0) {
        const isAuth = errno === -6 || errno === -9 || /用户未登录|not\s*login/i.test(String(payload.errmsg || ''));
        if (isAuth && retrySession && auth.bduss) {
          const healed = await this.refreshPanSessionCookies();
          if (healed.ok) {
            return this._requestJson(method, endpointPath, { base, query, form, body, headers, extraCookies, timeoutMs, retrySession: false });
          }
        }
        return { ok: false, code: isAuth ? 'AUTH_EXPIRED' : 'BAIDU_API_ERROR', mode: 'live_http', provider: 'baidu', errno, http_status: parsed.status, message: sanitizeDiagnosticMessage(payload.errmsg || payload.show_msg || `百度接口错误 errno=${errno}`), data: payload };
      }
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', http_status: parsed.status, data: payload, setCookies: parsed.setCookies };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'baidu', message: sanitizeDiagnosticMessage(err?.message || err || '百度网盘网络请求异常') };
    }
  }

  async _ensureBdstoken() {
    const auth = this._resolveAuthMaterial();
    if (auth.bdstoken) return auth.bdstoken;
    const res = await this._requestJson('GET', '/api/gettemplatevariable', {
      query: { fields: JSON.stringify(['bdstoken', 'token', 'uk']) },
    });
    if (res.ok && res.data?.result?.bdstoken) {
      this._cachedBdstoken = String(res.data.result.bdstoken).trim();
      return this._cachedBdstoken;
    }
    return '';
  }

  async checkAuthAndQuota() {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const res = await this._requestJson('GET', '/api/quota', { query: { checkfree: 1, checkexpire: 1 } });
    if (!res.ok) return res;
    const d = res.data || {};
    const total = Number(d.total || 0);
    const used = Number(d.used || 0);
    // 百度 /api/quota 的 d.free 字段含义为“免费基础空间配额（通常 2TB）”，真实剩余空间必须按 total - used 计算
    const free = Math.max(0, total - used);
    const freeTierCapacity = Number(d.free || 0);
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'baidu',
      authenticated: true,
      total,
      used,
      free,
      total_capacity: total,
      use_capacity: used,
      free_capacity: free,
      free_tier_capacity: freeTierCapacity,
      expire: Boolean(d.expire),
    };
  }

  async listDir({ dir = '/', page = 1, num = 100, order = 'time', desc = 1 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const res = await this._requestJson('GET', '/api/list', {
      query: { dir: String(dir || '/'), page: Math.max(1, Number(page || 1)), num: Math.max(1, Math.min(200, Number(num || 100))), order, desc: Number(desc ? 1 : 0) },
    });
    if (!res.ok) return res;
    const files = Array.isArray(res.data?.list) ? res.data.list : [];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'baidu',
      dir: String(dir || '/'),
      files: files.map((f) => ({
        fs_id: f.fs_id,
        fid: String(f.fs_id || f.path || ''),
        path: String(f.path || ''),
        file_name: String(f.server_filename || ''),
        server_filename: String(f.server_filename || ''),
        dir: Number(f.isdir || 0) === 1,
        isdir: Number(f.isdir || 0) === 1,
        size: Number(f.size || 0),
        md5: String(f.md5 || ''),
        server_mtime: Number(f.server_mtime || 0),
        local_mtime: Number(f.local_mtime || 0),
        updated_at: Number(f.server_mtime || f.local_mtime || f.server_ctime || f.local_ctime || 0),
      })),
    };
  }

  /** 百度原生递归全盘搜索：GET /api/search?recursion=1 */
  async searchFiles({ query = '', dirPath = '/', dir = '', page = 1, limit = 100 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const keyword = String(query || '').trim();
    if (!keyword) {
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', query: '', files: [], total: 0 };
    }
    const rawDir = String(dirPath || dir || '/').trim() || '/';
    const cleanDir = rawDir === '/' ? '/' : `/${rawDir.replace(/^\/+|\/+$/g, '')}`;
    const safeLimit = Math.max(1, Math.min(200, Number(limit || 100)));
    const res = await this._requestJson('GET', '/api/search', {
      query: {
        recursion: 1,
        key: keyword,
        dir: cleanDir,
        page: Math.max(1, Number(page || 1)),
        num: safeLimit,
      },
    });
    if (!res.ok) return res;
    const list = Array.isArray(res.data?.list) ? res.data.list : [];
    const files = list.map((f) => ({
      fs_id: f.fs_id,
      fid: String(f.fs_id || f.path || ''),
      path: String(f.path || ''),
      file_name: String(f.server_filename || ''),
      server_filename: String(f.server_filename || ''),
      dir: Number(f.isdir || 0) === 1,
      isdir: Number(f.isdir || 0) === 1,
      size: Number(f.size || 0),
      updated_at: Number(f.server_mtime || f.local_mtime || 0),
    }));
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'baidu',
      dir: cleanDir,
      query: keyword,
      files,
      total: Number(res.data?.has_more ? files.length : files.length),
    };
  }

  /** 百度快车道：调用 /api/listall?recursion=1 单次分页快速拉取目录扁平后代列表（供文件夹体积统计加速） */
  async listAllRecursive({ dir = '/', limit = 1000, start = 0, order = 'time', desc = 1 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const cleanDir = `/${String(dir || '/').replace(/^\/+|\/+$/g, '')}`;
    const safeLimit = Math.max(1, Math.min(1000, Number(limit || 1000)));
    const safeStart = Math.max(0, Number(start || 0));
    const res = await this._requestJson('GET', '/api/listall', {
      query: {
        path: cleanDir,
        recursion: 1,
        limit: safeLimit,
        start: safeStart,
        order,
        desc: Number(desc ? 1 : 0),
      },
    });
    if (!res.ok) return res;
    const files = Array.isArray(res.data?.list) ? res.data.list : [];
    const hasMore = Boolean(Number(res.data?.has_more || 0));
    const cursor = Number(res.data?.cursor ?? safeStart + files.length);
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'baidu',
      dir: cleanDir,
      has_more: hasMore,
      cursor: Number.isFinite(cursor) ? cursor : safeStart + files.length,
      files: files.map((f) => ({
        fs_id: f.fs_id,
        fid: String(f.fs_id || f.path || ''),
        path: String(f.path || ''),
        file_name: String(f.server_filename || ''),
        dir: Number(f.isdir || 0) === 1,
        isdir: Number(f.isdir || 0) === 1,
        size: Number(f.size || 0),
      })),
    };
  }

  async ensureDir({ dir = '/HeyangPan_Archive', dirName = '' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const rawDir = String(dirName || dir || '/HeyangPan_Archive').trim();
    const cleanDir = `/${rawDir.replace(/^\/+|\/+$/g, '')}`;
    const bdstoken = await this._ensureBdstoken();
    const res = await this._requestJson('POST', '/api/create', {
      query: { a: 'commit', ...(bdstoken ? { bdstoken } : {}) },
      form: { path: cleanDir, isdir: '1', size: '0', block_list: '[]', rtype: '0' },
    });
    if (!res.ok && res.errno !== -8) return res;
    let fsId = res.data?.fs_id ?? '';
    // 若目录已存在（errno=-8）且未返回 fs_id，尝试查父目录反查精确 fs_id 供目录级建链使用
    if (!fsId && cleanDir !== '/') {
      try {
        const lastSlash = cleanDir.lastIndexOf('/');
        const parentPath = lastSlash <= 0 ? '/' : cleanDir.slice(0, lastSlash);
        const baseName = cleanDir.slice(lastSlash + 1);
        const listed = await this.listDir({ dir: parentPath, page: 1, num: 200 });
        if (listed?.ok && Array.isArray(listed.files)) {
          const hit = listed.files.find((f) => f.dir && (f.path === cleanDir || f.file_name === baseName));
          if (hit?.fs_id) fsId = hit.fs_id;
        }
      } catch {
        // 忽略反查瞬态异常
      }
    }
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'baidu',
      dir: cleanDir,
      path: String(res.data?.path || cleanDir),
      fs_id: fsId,
      fid: fsId ? String(fsId) : '',
      created: res.ok,
    };
  }

  async deleteFiles({ paths = [], fileIds = [] } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const rawList = Array.isArray(paths) && paths.length > 0 ? paths : fileIds;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', deleted_paths: [], skipped: true };
    const bdstoken = await this._ensureBdstoken();
    const res = await this._requestJson('POST', '/api/filemanager', {
      query: { opera: 'delete', async: 0, onnest: 'fail', ...(bdstoken ? { bdstoken } : {}) },
      form: { filelist: JSON.stringify(list) },
    });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', deleted_paths: list, taskid: res.data?.taskid ?? null };
  }

  async renameFile({ path: filePath, fileName } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const safePath = String(filePath || '').trim();
    const safeName = String(fileName || '').trim();
    if (!safePath || !safeName) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'baidu', message: 'path 与 fileName 不能为空' };
    const bdstoken = await this._ensureBdstoken();
    const res = await this._requestJson('POST', '/api/filemanager', {
      query: { opera: 'rename', async: 2, onnest: 'fail', ...(bdstoken ? { bdstoken } : {}) },
      form: { filelist: JSON.stringify([{ path: safePath, newname: safeName }]) },
    });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', path: safePath, file_name: safeName };
  }

  async moveFiles({ paths = [], items = [], destDir = '/', targetDirPath = '' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const cleanDest = `/${String(targetDirPath || destDir || '/').replace(/^\/+|\/+$/g, '')}`;
    const rawItems = Array.isArray(items) && items.length > 0 ? items : paths;
    const filelist = (Array.isArray(rawItems) ? rawItems : [rawItems])
      .map((entry) => {
        const srcPath = typeof entry === 'object' ? String(entry.path || '').trim() : String(entry || '').trim();
        if (!srcPath) return null;
        const newname = (typeof entry === 'object' ? String(entry.newname || entry.name || '').trim() : '') || path.posix.basename(srcPath);
        return { path: srcPath, dest: cleanDest, newname, ondup: 'newcopy' };
      })
      .filter(Boolean);
    if (filelist.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', moved_paths: [], skipped: true };
    const bdstoken = await this._ensureBdstoken();
    const res = await this._requestJson('POST', '/api/filemanager', {
      query: { opera: 'move', async: 2, onnest: 'fail', ...(bdstoken ? { bdstoken } : {}) },
      form: { filelist: JSON.stringify(filelist) },
    });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', moved_paths: filelist.map((f) => f.path), dest: cleanDest, taskid: res.data?.taskid ?? null };
  }

  async transferShareUrl({
    shareUrl,
    passcode = '',
    toDir = '/HeyangPan_Published',
    cleanAds = false,
    selectedFids = [],
    pollDelaysMs = [400, 900, 1600, 2500],
  } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const parsed = parseBaiduShareUrl(shareUrl);
    if (!parsed.ok) return { ok: false, code: 'INVALID_SHARE_URL', mode: 'live_http', provider: 'baidu', message: '无效的百度网盘分享链接' };

    const bdstoken = await this._ensureBdstoken();
    const effectivePwd = String(passcode || parsed.passcode || '').trim();
    const extraCookies = {};

    if (effectivePwd) {
      const verifyRes = await this._requestJson('POST', '/share/verify', {
        query: { surl: parsed.surl, t: Date.now(), ...(bdstoken ? { bdstoken } : {}) },
        headers: { Referer: `${this.baseUrl}/share/init?surl=${parsed.surl}` },
        form: { pwd: effectivePwd, vcode: '', vcode_str: '' },
      });
      if (!verifyRes.ok) return verifyRes;
      let bdclnd = '';
      for (const sc of verifyRes.setCookies || []) {
        const m = /(?:^|;\s*)BDCLND=([^;]+)/i.exec(sc);
        if (m) {
          bdclnd = m[1].trim();
          break;
        }
      }
      if (!bdclnd && verifyRes.data?.randsk) bdclnd = encodeURIComponent(String(verifyRes.data.randsk));
      if (bdclnd) extraCookies.BDCLND = bdclnd;
    }

    const listRes = await this._requestJson('GET', '/share/list', {
      query: { shorturl: parsed.surl, root: 1, page: 1, num: 100 },
      headers: { Referer: `${this.baseUrl}/s/${parsed.shortId}` },
      extraCookies,
    });
    if (!listRes.ok) return listRes;

    const shareId = String(listRes.data?.share_id || listRes.data?.shareid || '').trim();
    const uk = String(listRes.data?.uk || listRes.data?.share_uk || '').trim();
    const items = Array.isArray(listRes.data?.list) ? listRes.data.list : [];
    const itemByFsId = new Map(items.map((it) => [String(it.fs_id ?? ''), it]));
    const selList = Array.isArray(selectedFids) ? selectedFids.filter(Boolean) : [];
    const expectedSourceNames = [];
    let fsIds = [];
    if (selList.length > 0) {
      for (const s of selList) {
        const rawId = typeof s === 'object' ? s.fs_id ?? s.fid ?? s.fileId : s;
        if (rawId === undefined || rawId === null || String(rawId).trim() === '') continue;
        const normId = /^\d+$/.test(String(rawId)) ? Number(rawId) : rawId;
        fsIds.push(normId);
        const rootIt = itemByFsId.get(String(rawId));
        const srcName =
          (typeof s === 'object' ? String(s.server_filename || s.file_name || s.fileName || s.name || '').trim() : '') ||
          String(rootIt?.server_filename || (rootIt?.path ? path.posix.basename(String(rootIt.path)) : '')).trim();
        if (srcName) expectedSourceNames.push(srcName);
      }
    } else {
      fsIds = items.map((it) => it.fs_id).filter((id) => id !== undefined && id !== null);
      for (const it of items) {
        const srcName = String(it.server_filename || (it.path ? path.posix.basename(String(it.path)) : '')).trim();
        if (srcName) expectedSourceNames.push(srcName);
      }
    }
    if (!shareId || !uk || fsIds.length === 0) {
      return { ok: false, code: 'BAIDU_SHARE_DETAIL_INCOMPLETE', mode: 'live_http', provider: 'baidu', message: '百度分享页未返回完整文件清单' };
    }

    const targetDir = String(toDir || '/HeyangPan_Published').trim() || '/HeyangPan_Published';
    const sourceFsIdSet = new Set(fsIds.map((id) => String(id)));
    const snapshotTargetDir = async (maxSnapPages = 5) => {
      const collected = [];
      for (let p = 1; p <= maxSnapPages; p += 1) {
        const res = await this.listDir({ dir: targetDir, page: p, num: 200 });
        if (!res?.ok || !Array.isArray(res.files)) return p === 1 ? null : collected;
        collected.push(...res.files);
        if (res.files.length < 200) break;
      }
      return collected;
    };

    const beforeFsIdSet = new Set();
    const beforePathSet = new Set();
    try {
      const preFiles = await snapshotTargetDir(5);
      if (Array.isArray(preFiles)) {
        for (const f of preFiles) {
          if (f.fs_id !== undefined && f.fs_id !== null) beforeFsIdSet.add(String(f.fs_id));
          if (f.path) beforePathSet.add(String(f.path).replace(/\/+$/, ''));
        }
      }
    } catch {
      // 目标目录首次新建可能尚未存在
    }

    const transferRes = await this._requestJson('POST', '/share/transfer', {
      query: { shareid: shareId, from: uk, ondup: 'newcopy', async: 1, ...(bdstoken ? { bdstoken } : {}) },
      headers: { Referer: `${this.baseUrl}/s/${parsed.shortId}` },
      extraCookies,
      form: { fsidlist: JSON.stringify(fsIds), path: targetDir },
    });
    if (!transferRes.ok) return transferRes;

    const transferredList = Array.isArray(transferRes.data?.extra?.list) ? transferRes.data.extra.list : [];
    let savedFsIds = transferredList
      .map((it) => it.to_fs_id ?? (it.fs_id !== undefined && !sourceFsIdSet.has(String(it.fs_id)) ? it.fs_id : undefined))
      .filter((id) => id !== undefined && id !== null);
    let savedPaths = transferredList
      .map((it) => String(it.to || '').trim().replace(/\/+$/, ''))
      .filter(Boolean);

    // P1-2 + P0-2：异步转存未直接返回新 to_fs_id 时，必须用分页快照差集 + 本次源文件名交集轮询定位自有 fs_id，严禁拿源盘他人 fsIds 或并发兄弟任务文件建链！
    let resolvedTopEntries = [];
    if (savedFsIds.length === 0 || cleanAds) {
      const delays = Array.isArray(pollDelaysMs) ? pollDelaysMs : [400, 900, 1600, 2500];
      const savedPathSet = new Set(savedPaths);
      const savedFsIdSet = new Set(savedFsIds.map((id) => String(id)));
      for (let attempt = 0; attempt <= delays.length; attempt += 1) {
        const listedFiles = await snapshotTargetDir(5);
        if (Array.isArray(listedFiles) && listedFiles.length > 0) {
          const candidates = listedFiles.filter((f) => {
            const fidStr = String(f.fs_id ?? '');
            const normP = String(f.path || '').replace(/\/+$/, '');
            if (savedFsIdSet.size > 0 && savedFsIdSet.has(fidStr)) return true;
            if (savedPathSet.size > 0 && savedPathSet.has(normP)) return true;
            if (savedFsIdSet.size > 0 || savedPathSet.size > 0) return false;
            if (!beforeFsIdSet.has(fidStr) && !beforePathSet.has(normP) && !sourceFsIdSet.has(fidStr)) {
              return doesCloudEntryMatchSourceNames(f.file_name || f.server_filename, expectedSourceNames);
            }
            return false;
          });
          if (candidates.length > 0) {
            resolvedTopEntries = candidates;
            if (savedFsIds.length === 0) {
              savedFsIds = candidates.map((f) => f.fs_id).filter((id) => id !== undefined && id !== null);
            }
            if (savedPaths.length === 0) {
              savedPaths = candidates.map((f) => String(f.path || '').replace(/\/+$/, '')).filter(Boolean);
            }
            break;
          }
        }
        if (savedFsIds.length > 0) break;
        if (attempt < delays.length && delays[attempt] > 0) {
          await delay(delays[attempt]);
        }
      }
    }

    if (savedFsIds.length === 0) {
      return {
        ok: false,
        code: 'BAIDU_ASYNC_FSID_UNRESOLVED',
        mode: 'live_http',
        provider: 'baidu',
        surl: parsed.surl,
        to_dir: targetDir,
        message: '百度异步转存尚未返回我方盘内新 fs_id，已拒绝使用源分享他人 fileIds 建链',
      };
    }

    // P1-3：百度同盘转存接入 cleanAds 有界递归去广告
    const cleanedAdPaths = [];
    const cleanedAdFids = [];
    if (cleanAds && (resolvedTopEntries.length > 0 || savedPaths.length > 0)) {
      const adPathSet = new Set();
      const adFsIdSet = new Set();
      const deletedTopFsIds = new Set();
      const deletedTopPaths = new Set();

      const scanBaiduSubtree = async (dirPath, depth) => {
        if (!dirPath || depth > 5) return;
        for (let page = 1; page <= 10; page += 1) {
          const sub = await this.listDir({ dir: dirPath, page, num: 100 });
          if (!sub?.ok || !Array.isArray(sub.files) || sub.files.length === 0) break;
          for (const item of sub.files) {
            const p = String(item.path || '').replace(/\/+$/, '');
            if (!p) continue;
            if (!item.dir && isCloudAdFileName(item.file_name)) {
              adPathSet.add(p);
              if (item.fs_id !== undefined && item.fs_id !== null) adFsIdSet.add(String(item.fs_id));
            } else if (item.dir && depth < 5) {
              await scanBaiduSubtree(p, depth + 1);
            }
          }
          if (sub.files.length < 100) break;
        }
      };

      const topEntries =
        resolvedTopEntries.length > 0
          ? resolvedTopEntries
          : savedPaths.map((sp, i) => ({
              fs_id: savedFsIds[i],
              path: sp,
              file_name: path.posix.basename(sp),
              dir: !path.posix.extname(sp),
            }));

      for (const top of topEntries) {
        const normP = String(top.path || '').replace(/\/+$/, '');
        if (!normP) continue;
        if (!top.dir && isCloudAdFileName(top.file_name)) {
          adPathSet.add(normP);
          deletedTopPaths.add(normP);
          if (top.fs_id !== undefined && top.fs_id !== null) {
            adFsIdSet.add(String(top.fs_id));
            deletedTopFsIds.add(String(top.fs_id));
          }
        } else if (top.dir) {
          await scanBaiduSubtree(normP, 1);
        }
      }

      // 防误杀兜底：绝不把顶层唯一非快捷方式文件删成 0 项
      if (deletedTopFsIds.size > 0 && deletedTopFsIds.size >= savedFsIds.length) {
        for (const top of topEntries) {
          const ext = path.extname(String(top.file_name || '')).toLowerCase();
          if (!PURE_AD_SHORTCUT_EXTS.has(ext)) {
            const normP = String(top.path || '').replace(/\/+$/, '');
            const fidStr = String(top.fs_id ?? '');
            adPathSet.delete(normP);
            deletedTopPaths.delete(normP);
            adFsIdSet.delete(fidStr);
            deletedTopFsIds.delete(fidStr);
          }
        }
      }

      if (adPathSet.size > 0) {
        const delRes = await this.deleteFiles({ paths: [...adPathSet] });
        if (delRes?.ok) {
          cleanedAdPaths.push(...adPathSet);
          cleanedAdFids.push(...adFsIdSet);
          if (deletedTopFsIds.size > 0) {
            savedFsIds = savedFsIds.filter((id) => !deletedTopFsIds.has(String(id)));
          }
          if (deletedTopPaths.size > 0) {
            savedPaths = savedPaths.filter((p) => !deletedTopPaths.has(p));
          }
        }
      }
    }

    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'baidu',
      surl: parsed.surl,
      share_id: shareId,
      uk,
      to_dir: targetDir,
      share_title: String(listRes.data?.title || items[0]?.server_filename || ''),
      source_fs_ids: fsIds,
      saved_fids: savedFsIds,
      saved_fs_ids: savedFsIds,
      saved_fids_inferred: false,
      saved_paths: savedPaths,
      cleaned_ad_paths: cleanedAdPaths,
      cleaned_ad_fids: cleanedAdFids,
    };
  }

  async createShareLink({ fsIds = [], fids = [], pwd = '', passcode = '', period = 0 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const rawList = Array.isArray(fsIds) && fsIds.length > 0 ? fsIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).filter((id) => id !== undefined && id !== null && id !== '');
    if (list.length === 0) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'baidu', message: 'fsIds 不能为空' };

    const bdstoken = await this._ensureBdstoken();
    const rawPwd = pwd !== undefined && pwd !== '' ? pwd : passcode;
    // P1-4：未显式传提取码时严禁强塞 4 位随机密码，默认创建免提取码公开链接 (schannel=0)
    const effectivePwd = rawPwd === null || rawPwd === undefined ? '' : String(rawPwd).trim().slice(0, 4);
    const fidListJson = `[${list
      .map((id) => {
        const s = String(id).trim();
        return /^\d+$/.test(s) ? s : JSON.stringify(s);
      })
      .join(',')}]`;
    const res = await this._requestJson('POST', '/share/set', {
      query: { ...(bdstoken ? { bdstoken } : {}) },
      form: {
        fid_list: fidListJson,
        schannel: effectivePwd ? '4' : '0',
        channel_list: '[]',
        period: String(Number(period || 0)),
        ...(effectivePwd ? { pwd: effectivePwd } : {}),
      },
    });
    if (!res.ok) return res;
    const d = res.data || {};
    const shareUrl = String(d.link || d.shorturl || '').trim();
    if (!shareUrl) return { ok: false, code: 'BAIDU_SHARE_URL_MISSING', mode: 'live_http', provider: 'baidu', message: '百度未返回有效分享链接' };
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', share_id: d.shareid ?? d.share_id ?? '', share_url: shareUrl, passcode: String(d.pwd || effectivePwd || ''), period: Number(period || 0) };
  }

  async uploadLocalFile({ localPath, remoteDir = '/HeyangPan_Archive', fileName: overrideFileName = '', baiduPcsBin = '', preferHttp = false, onProgress = null } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const targetPath = String(localPath || '').trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, code: 'FILE_NOT_FOUND', mode: 'live_http', provider: 'baidu', message: `待上传本地文件不存在: ${targetPath}` };
    }
    const cleanRemoteDir = `/${String(remoteDir || '/HeyangPan_Archive').replace(/^\/+|\/+$/g, '')}`;
    const localBaseName = path.basename(targetPath);
    const fileName = String(overrideFileName || localBaseName).trim() || localBaseName;
    const remoteFilePath = `${cleanRemoteDir}/${fileName}`;

    const explicitBin = String(baiduPcsBin || this.baiduPcsBin || '').trim();
    if (!preferHttp && explicitBin && fileName === localBaseName) {
      try {
        const execRes = await this.execFileFn(explicitBin, ['upload', targetPath, cleanRemoteDir], {
          shell: false,
          windowsHide: true,
          timeout: 300000,
        });
        if (onProgress) onProgress({ percent: 100 });
        return {
          ok: true,
          code: 'OK',
          mode: 'baidupcs_go',
          engine: 'BaiduPCS-Go',
          provider: 'baidu',
          local_path: targetPath,
          remote_dir: cleanRemoteDir,
          remote_path: remoteFilePath,
          file_name: fileName,
          stdout_summary: sanitizeDiagnosticMessage(execRes?.stdout || ''),
        };
      } catch (err) {
        if (err?.code !== 'ENOENT' && !/ENOENT|not recognized|cannot find/i.test(String(err?.message || ''))) {
          return { ok: false, code: 'BAIDUPCS_UPLOAD_FAILED', mode: 'baidupcs_go', provider: 'baidu', message: sanitizeDiagnosticMessage(err?.stderr || err?.message) };
        }
      }
    }

    const stat = fs.statSync(targetPath);
    const size = stat.size;
    const chunkSize = 4 * 1024 * 1024;
    const totalParts = Math.max(1, Math.ceil(size / chunkSize));
    const blockMd5List = [];

    for (let i = 0; i < totalParts; i++) {
      const offset = i * chunkSize;
      const len = Math.min(chunkSize, Math.max(0, size - offset));
      const buf = len > 0 ? readFileSlice(targetPath, offset, len) : Buffer.alloc(0);
      blockMd5List.push(crypto.createHash('md5').update(buf).digest('hex'));
    }

    const bdstoken = await this._ensureBdstoken();
    const preRes = await this._requestJson('POST', '/api/precreate', {
      query: { ...(bdstoken ? { bdstoken } : {}) },
      form: { path: remoteFilePath, size: String(size), isdir: '0', autoinit: '1', rtype: '1', block_list: JSON.stringify(blockMd5List) },
    });
    if (!preRes.ok) return preRes;

    if (Number(preRes.data?.return_type || 0) === 2) {
      if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
      return { ok: true, code: 'OK', mode: 'live_http', engine: 'baidu_http_pcs', provider: 'baidu', rapid_upload: true, fs_id: preRes.data?.info?.fs_id ?? preRes.data?.fs_id ?? '', fid: String(preRes.data?.info?.fs_id ?? preRes.data?.fs_id ?? ''), remote_path: String(preRes.data?.info?.path || remoteFilePath), file_name: fileName, size, parts_count: totalParts };
    }

    const uploadId = String(preRes.data?.uploadid || '').trim();
    if (!uploadId) return { ok: false, code: 'BAIDU_PRECREATE_NO_UPLOADID', mode: 'live_http', provider: 'baidu', message: '百度 /api/precreate 未返回 uploadid' };

    const auth = this._resolveAuthMaterial();
    const uploadedMd5s = [];
    let uploadedBytes = 0;
    for (let partseq = 0; partseq < totalParts; partseq++) {
      const offset = partseq * chunkSize;
      const len = Math.min(chunkSize, Math.max(0, size - offset));
      const chunkBuf = len > 0 ? readFileSlice(targetPath, offset, len) : Buffer.alloc(0);

      const superUrl = new URL(`${this.pcsBaseUrl}/rest/2.0/pcs/superfile2`);
      superUrl.searchParams.set('method', 'upload');
      superUrl.searchParams.set('app_id', '250528');
      superUrl.searchParams.set('type', 'tmpfile');
      superUrl.searchParams.set('path', remoteFilePath);
      superUrl.searchParams.set('uploadid', uploadId);
      superUrl.searchParams.set('partseq', String(partseq));

      const partRaw = await this.httpClient(superUrl.toString(), {
        method: 'POST',
        headers: { Cookie: auth.cookie, 'User-Agent': DEFAULT_BROWSER_UA, 'Content-Type': 'application/octet-stream' },
        body: chunkBuf,
        timeoutMs: Math.max(this.timeoutMs, 60000),
      });
      const partParsed = await readHttpResponse(partRaw);
      if (!partParsed.ok || (partParsed.json && Number(partParsed.json.error_code ?? 0) !== 0)) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'baidu', partseq, http_status: partParsed.status, message: sanitizeDiagnosticMessage(partParsed.json?.error_msg || `百度分片 ${partseq} 失败`) };
      }
      uploadedMd5s.push(String(partParsed.json?.md5 || blockMd5List[partseq]));
      uploadedBytes += chunkBuf.length;
      if (onProgress) onProgress({ uploadedBytes, totalBytes: size, percent: size > 0 ? Math.min(99, Math.round((uploadedBytes / size) * 100)) : 99 });
    }

    const createRes = await this._requestJson('POST', '/api/create', {
      query: { ...(bdstoken ? { bdstoken } : {}) },
      form: { path: remoteFilePath, size: String(size), isdir: '0', rtype: '1', uploadid: uploadId, block_list: JSON.stringify(uploadedMd5s) },
    });
    if (!createRes.ok) return createRes;
    if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      engine: 'baidu_http_pcs',
      provider: 'baidu',
      rapid_upload: false,
      fs_id: createRes.data?.fs_id ?? '',
      fid: String(createRes.data?.fs_id ?? ''),
      remote_path: String(createRes.data?.path || remoteFilePath),
      file_name: fileName,
      md5: String(createRes.data?.md5 || ''),
      size: Number(createRes.data?.size || size),
      parts_count: totalParts,
    };
  }

  /**
   * 零落盘纯内存分片上传（本地写入 0 B，峰值内存恒定 ~4MB）：
   * 1. 先以 4MB blockMd5List 调 /api/precreate 探测跨盘秒传（return_type===2 直接秒传）；
   * 2. 未命中秒传则循环向 readChunk(offset, len) 拉取 4MB 纯内存分片直传 superfile2 -> /api/create 合并！
   */
  async uploadFromStreamSource({
    fileName = '',
    size = 0,
    blockMd5List = [],
    remoteDir = '/HeyangPan_Archive',
    readChunk = null,
    onProgress = null,
  } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const safeName = String(fileName || '').trim();
    if (!safeName) {
      return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'baidu', message: 'fileName 不能为空' };
    }
    if (typeof readChunk !== 'function') {
      return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'baidu', message: 'readChunk 分片读取器不能为空' };
    }
    const cleanBlockMd5s = Array.isArray(blockMd5List) ? blockMd5List.map(String).filter(Boolean) : [];
    if (cleanBlockMd5s.length === 0) {
      return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'baidu', message: '百度零落盘上传需要有效的 4MB blockMd5List' };
    }

    const totalSize = Math.max(0, Number(size || 0));
    const chunkSize = 4 * 1024 * 1024;
    const totalParts = Math.max(1, Math.ceil(totalSize / chunkSize));
    const normalizedDir = `/${String(remoteDir || '/HeyangPan_Archive').replace(/^\/+|\/+$/g, '')}`;
    const remoteFilePath = normalizedDir === '/' ? `/${safeName}` : `${normalizedDir}/${safeName}`;

    const bdstoken = await this._ensureBdstoken();
    const preRes = await this._requestJson('POST', '/api/precreate', {
      query: { ...(bdstoken ? { bdstoken } : {}) },
      form: {
        path: remoteFilePath,
        size: String(totalSize),
        isdir: '0',
        autoinit: '1',
        rtype: '1',
        block_list: JSON.stringify(cleanBlockMd5s),
      },
    });
    if (!preRes.ok) return preRes;

    if (Number(preRes.data?.return_type || 0) === 2) {
      const fsId = preRes.data?.info?.fs_id ?? preRes.data?.fs_id ?? '';
      if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
      return {
        ok: true,
        code: 'OK',
        mode: 'live_http',
        engine: 'baidu_http_pcs_zero_disk',
        provider: 'baidu',
        rapid_upload: true,
        transferMode: 'zero_disk_instant',
        localDiskPeakBytes: 0,
        fs_id: fsId,
        fid: String(fsId),
        remote_path: String(preRes.data?.info?.path || remoteFilePath),
        file_name: safeName,
        size: totalSize,
        parts_count: totalParts,
      };
    }

    const uploadId = String(preRes.data?.uploadid || '').trim();
    if (!uploadId) {
      return { ok: false, code: 'BAIDU_PRECREATE_NO_UPLOADID', mode: 'live_http', provider: 'baidu', message: '百度 /api/precreate 未返回 uploadid' };
    }

    const auth = this._resolveAuthMaterial();
    const uploadedMd5s = [];
    let uploadedBytes = 0;

    for (let partseq = 0; partseq < totalParts; partseq++) {
      const offset = partseq * chunkSize;
      const len = Math.min(chunkSize, Math.max(0, totalSize - offset));
      let chunkBuf;
      try {
        const rawChunk = len > 0 ? await readChunk(offset, len) : Buffer.alloc(0);
        chunkBuf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk || []);
      } catch (err) {
        return {
          ok: false,
          code: 'STREAM_CHUNK_READ_FAILED',
          mode: 'live_http',
          provider: 'baidu',
          partseq,
          message: sanitizeDiagnosticMessage(err?.message || err || `读取源分片 ${partseq} 失败`),
        };
      }

      const superUrl = new URL(`${this.pcsBaseUrl}/rest/2.0/pcs/superfile2`);
      superUrl.searchParams.set('method', 'upload');
      superUrl.searchParams.set('app_id', '250528');
      superUrl.searchParams.set('type', 'tmpfile');
      superUrl.searchParams.set('path', remoteFilePath);
      superUrl.searchParams.set('uploadid', uploadId);
      superUrl.searchParams.set('partseq', String(partseq));

      const partRaw = await this.httpClient(superUrl.toString(), {
        method: 'POST',
        headers: {
          Cookie: auth.cookie,
          'User-Agent': DEFAULT_BROWSER_UA,
          'Content-Type': 'application/octet-stream',
        },
        body: chunkBuf,
        timeoutMs: Math.max(this.timeoutMs, 120000),
      });
      const partParsed = await readHttpResponse(partRaw);
      if (!partParsed.ok || (partParsed.json && Number(partParsed.json.error_code ?? 0) !== 0)) {
        return {
          ok: false,
          code: 'UPLOAD_PART_FAILED',
          mode: 'live_http',
          provider: 'baidu',
          partseq,
          http_status: partParsed.status,
          message: sanitizeDiagnosticMessage(partParsed.json?.error_msg || `百度零落盘分片 ${partseq} 上传失败 HTTP ${partParsed.status}`),
        };
      }
      uploadedMd5s.push(String(partParsed.json?.md5 || cleanBlockMd5s[partseq] || ''));
      uploadedBytes += chunkBuf.length;
      if (onProgress) {
        onProgress({
          uploadedBytes,
          totalBytes: totalSize,
          percent: totalSize > 0 ? Math.min(99, Math.round((uploadedBytes / totalSize) * 100)) : 99,
        });
      }
    }

    const createRes = await this._requestJson('POST', '/api/create', {
      query: { ...(bdstoken ? { bdstoken } : {}) },
      form: {
        path: remoteFilePath,
        size: String(totalSize),
        isdir: '0',
        rtype: '1',
        uploadid: uploadId,
        block_list: JSON.stringify(uploadedMd5s),
      },
    });
    if (!createRes.ok) return createRes;
    if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      engine: 'baidu_http_pcs_zero_disk',
      provider: 'baidu',
      rapid_upload: false,
      transferMode: 'zero_disk_stream',
      localDiskPeakBytes: 0,
      fs_id: createRes.data?.fs_id ?? '',
      fid: String(createRes.data?.fs_id ?? ''),
      remote_path: String(createRes.data?.path || remoteFilePath),
      file_name: safeName,
      md5: String(createRes.data?.md5 || ''),
      size: Number(createRes.data?.size || totalSize),
      parts_count: totalParts,
    };
  }

  /**
   * 递归列出百度临时转存目录下的全部文件：
   * 1. 支持异步落盘短轮询重试（百度 /share/transfer?async=1 大文件夹/多文件异步入盘延迟）；
   * 2. 支持 saved_paths / target_dir 深层子目录递归遍历（默认 maxDepth=8）；
   * 3. 若 savedPaths/savedFids 过滤错配（如 async 未返回新 to_fs_id 或重名加后缀）自动放宽扫全临时目录；
   * 4. 广告过滤防误杀兜底：若过滤前存在非高危真实文件但全被广告规则滤空，自动放宽返回非高危文件。
   */
  async listSavedFiles({
    dir = '/',
    savedPaths = [],
    savedFids = [],
    savedFidsInferred = false,
    cleanAds = true,
    maxDepth = 8,
    retryDelaysMs = [800, 1500, 2500],
  } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const cleanRootDir = `/${String(dir || '/').replace(/^\/+|\/+$/g, '')}`;
    const normalizedSavedPaths = (Array.isArray(savedPaths) ? savedPaths : [])
      .map((p) => String(p || '').trim().replace(/\/+$/, ''))
      .filter(Boolean);
    const allowPathSet = normalizedSavedPaths.length > 0 ? new Set(normalizedSavedPaths) : null;
    const allowFidSet =
      !allowPathSet && !savedFidsInferred && Array.isArray(savedFids) && savedFids.length > 0
        ? new Set(savedFids.map(String))
        : null;

    const scanOnce = async (useFilter) => {
      const filteredFiles = [];
      const nonDangerFiles = [];
      const seenPaths = new Set();
      let rawEntryCount = 0;

      const walk = async (curDir, prefix, depth, applyFilter) => {
        if (depth > maxDepth) return { ok: true };
        let page = 1;
        while (page <= 10) {
          const listed = await this.listDir({ dir: curDir, page, num: 100 });
          if (!listed.ok) return listed;
          const entries = Array.isArray(listed.files) ? listed.files : [];
          rawEntryCount += entries.length;
          for (const f of entries) {
            const normPath = String(f.path || '').replace(/\/+$/, '');
            if (applyFilter && allowPathSet) {
              const matchedPath =
                allowPathSet.has(normPath) ||
                normalizedSavedPaths.some((sp) => normPath.startsWith(`${sp}/`) || sp.startsWith(`${normPath}/`));
              if (!matchedPath) continue;
            }
            if (applyFilter && allowFidSet && !allowFidSet.has(String(f.fs_id)) && !allowFidSet.has(String(f.fid))) {
              continue;
            }
            const relPath = prefix ? `${prefix}/${f.file_name}` : f.file_name;
            if (f.dir) {
              const sub = await walk(f.path, relPath, depth + 1, false);
              if (!sub.ok) return sub;
            } else {
              const dedupKey = normPath || String(f.fs_id || relPath);
              if (seenPaths.has(dedupKey)) continue;
              seenPaths.add(dedupKey);
              const ext = path.extname(String(f.file_name || '')).toLowerCase();
              const isDanger =
                PURE_AD_SHORTCUT_EXTS.has(ext) ||
                (SOFTWARE_PACKAGE_EXTS.has(ext) && isCloudAdFileName(f.file_name));
              const item = {
                fid: String(f.fs_id || f.path),
                fs_id: f.fs_id,
                path: String(f.path || ''),
                file_name: String(f.file_name || ''),
                relPath,
                size: Number(f.size || 0),
              };
              if (!isDanger) nonDangerFiles.push(item);
              if (cleanAds && isCloudAdFileName(f.file_name)) continue;
              filteredFiles.push(item);
            }
          }
          if (entries.length < 100) break;
          page += 1;
        }
        return { ok: true };
      };

      const walked = await walk(cleanRootDir, '', 0, useFilter);
      if (!walked.ok) return walked;

      // 若按 target_dir 扫出为空但 transfer 已明确返回 saved_paths，直接针对 saved_paths 中每个子目录补扫
      if (filteredFiles.length === 0 && nonDangerFiles.length === 0 && normalizedSavedPaths.length > 0) {
        for (const sp of normalizedSavedPaths) {
          if (sp === cleanRootDir) continue;
          const baseName = path.posix.basename(sp);
          const subWalk = await walk(sp, baseName, 1, false);
          if (!subWalk.ok) {
            // 若该 savedPath 本身是单个文件而非目录，listDir 可能报非目录错误，忽略继续
            continue;
          }
        }
      }

      return { ok: true, filteredFiles, nonDangerFiles, rawEntryCount };
    };

    const schedule = Array.isArray(retryDelaysMs) ? retryDelaysMs : [800, 1500, 2500];
    const maxAttempts = 1 + schedule.length;
    let lastScan = null;
    let pollAttempts = 0;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      pollAttempts = attempt + 1;
      let scan = await scanOnce(Boolean(allowPathSet || allowFidSet));
      if (!scan.ok) return scan;

      // 若带过滤扫不到文件但目录本身非空（或独占临时目录存在真实文件），立即放宽过滤全扫该目录
      if (
        scan.filteredFiles.length === 0 &&
        scan.nonDangerFiles.length === 0 &&
        Boolean(allowPathSet || allowFidSet) &&
        scan.rawEntryCount > 0
      ) {
        scan = await scanOnce(false);
        if (!scan.ok) return scan;
      }

      lastScan = scan;
      if (scan.filteredFiles.length > 0 || scan.nonDangerFiles.length > 0) {
        break;
      }

      // 异步落盘尚未完成（目录暂时为空），按退避策略短轮询重试
      if (attempt < schedule.length) {
        const waitMs = Math.max(0, Number(schedule[attempt] || 0));
        if (waitMs > 0) await delay(waitMs);
      }
    }

    const filteredFiles = lastScan?.filteredFiles || [];
    const nonDangerFiles = lastScan?.nonDangerFiles || [];
    const adFilterRelaxed = Boolean(cleanAds && filteredFiles.length === 0 && nonDangerFiles.length > 0);
    const files = adFilterRelaxed ? nonDangerFiles : filteredFiles;
    const totalBytes = files.reduce((sum, f) => sum + Number(f.size || 0), 0);
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'baidu',
      files,
      totalBytes,
      pollAttempts,
      ...(adFilterRelaxed ? { adFilterRelaxed: true } : {}),
    };
  }

  _buildPcsDirectDownloadUrl(targetPath) {
    const cleanPath = String(targetPath || '').trim();
    if (!cleanPath) return '';
    const u = new URL(`${this.pcsBaseUrl}/rest/2.0/pcs/file`);
    u.searchParams.set('method', 'download');
    u.searchParams.set('app_id', '250528');
    u.searchParams.set('path', cleanPath);
    return u.toString();
  }

  /**
   * 获取百度网盘高速直链（支持 locateDownload / filemetas dlink / PCS method=download 三重官方候选链，
   * 并针对 302 跳转与 User-Agent: pan.baidu.com / netdisk 做完整多策略兜底）。
   */
  async getDownloadUrl(fidOrPath, { preferDlink = false, refreshSession = false } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    if (refreshSession) {
      await this.refreshPanSessionCookies().catch(() => {});
    }
    const auth = this._resolveAuthMaterial();
    let targetPath = '';
    let targetFsId = '';
    let fileName = '';
    let size = 0;

    if (fidOrPath && typeof fidOrPath === 'object') {
      targetPath = String(fidOrPath.path || '').trim();
      targetFsId = String(fidOrPath.fs_id || fidOrPath.fid || '').trim();
      fileName = String(fidOrPath.file_name || '').trim();
      size = Number(fidOrPath.size || 0);
    } else {
      const raw = String(fidOrPath || '').trim();
      if (raw.startsWith('/')) targetPath = raw;
      else targetFsId = raw;
    }

    if (!targetPath && !targetFsId) {
      return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'baidu', message: 'fs_id 或 path 不能为空' };
    }

    const candidates = [];
    const seenCandKeys = new Set();
    const pushCandidate = (url, ua, strategy) => {
      const cleanU = String(url || '').trim();
      const cleanUa = String(ua || BAIDU_DLINK_OFFICIAL_UA).trim();
      if (!cleanU) return;
      const key = `${cleanU}::${cleanUa}`;
      if (seenCandKeys.has(key)) return;
      seenCandKeys.add(key);
      candidates.push({
        url: cleanU,
        strategy,
        headers: {
          'User-Agent': cleanUa,
          Cookie: auth.cookie,
          Referer: `${this.baseUrl}/disk/main`,
        },
      });
    };

    let locatedUrl = '';
    let filemetasDlink = '';

    // 1. 若未强制优先 dlink 且已知 path，尝试 locateDownload（保持与既有行为兼容）
    if (!preferDlink && targetPath) {
      const locateRes = await this._requestJson('GET', '/rest/2.0/pcs/file', {
        base: this.pcsBaseUrl,
        query: { method: 'locatedownload', path: targetPath, ver: '4.0' },
        headers: { 'User-Agent': BAIDU_NETDISK_DOWNLOAD_UA },
      });
      if (locateRes.ok) {
        const urls = Array.isArray(locateRes.data?.urls) ? locateRes.data.urls : [];
        const firstUrl = String(urls[0]?.url || locateRes.data?.dlink || '').trim();
        if (firstUrl) {
          locatedUrl = firstUrl;
          fileName = fileName || path.basename(targetPath);
          pushCandidate(firstUrl, BAIDU_NETDISK_DOWNLOAD_UA, 'locatedownload_netdisk_ua');
          pushCandidate(firstUrl, BAIDU_DLINK_OFFICIAL_UA, 'locatedownload_pan_ua');
        }
      }
    }

    // 2. 使用 /api/filemetas?dlink=1 获取官方 dlink（同时可反查 path/size）
    if (targetFsId && (!locatedUrl || preferDlink)) {
      const metaRes = await this._requestJson('GET', '/api/filemetas', {
        query: { dlink: '1', fsids: JSON.stringify([/^\d+$/.test(targetFsId) ? Number(targetFsId) : targetFsId]) },
      });
      if (!metaRes.ok && !locatedUrl && !targetPath) return metaRes;
      if (metaRes.ok) {
        const list = Array.isArray(metaRes.data?.info)
          ? metaRes.data.info
          : Array.isArray(metaRes.data?.list)
            ? metaRes.data.list
            : [];
        const info = list[0] || {};
        filemetasDlink = String(info.dlink || '').trim();
        targetPath = targetPath || String(info.path || '').trim();
        fileName = fileName || String(info.filename || info.server_filename || path.basename(targetPath || ''));
        size = size || Number(info.size || 0);
        if (filemetasDlink) {
          // 百度 filemetas dlink 官方要求 User-Agent: pan.baidu.com + Cookie + Referer，同时提供 netdisk UA 备选
          pushCandidate(filemetasDlink, BAIDU_DLINK_OFFICIAL_UA, 'filemetas_dlink_pan_ua');
          pushCandidate(filemetasDlink, BAIDU_NETDISK_DOWNLOAD_UA, 'filemetas_dlink_netdisk_ua');
        }
      }

      if (!locatedUrl && targetPath) {
        const locateRes = await this._requestJson('GET', '/rest/2.0/pcs/file', {
          base: this.pcsBaseUrl,
          query: { method: 'locatedownload', path: targetPath, ver: '4.0' },
          headers: { 'User-Agent': BAIDU_NETDISK_DOWNLOAD_UA },
        });
        if (locateRes.ok) {
          const urls = Array.isArray(locateRes.data?.urls) ? locateRes.data.urls : [];
          const firstUrl = String(urls[0]?.url || locateRes.data?.dlink || '').trim();
          if (firstUrl) {
            locatedUrl = firstUrl;
            pushCandidate(firstUrl, BAIDU_NETDISK_DOWNLOAD_UA, 'locatedownload_netdisk_ua');
            pushCandidate(firstUrl, BAIDU_DLINK_OFFICIAL_UA, 'locatedownload_pan_ua');
          }
        }
      }
    }

    // 3. PCS method=download 兜底直链（当 filemetas dlink / locatedownload 返回 403 时自动切换）
    if (targetPath) {
      const pcsDirectUrl = this._buildPcsDirectDownloadUrl(targetPath);
      if (pcsDirectUrl) {
        pushCandidate(pcsDirectUrl, BAIDU_DLINK_OFFICIAL_UA, 'pcs_download_pan_ua');
        pushCandidate(pcsDirectUrl, BAIDU_NETDISK_DOWNLOAD_UA, 'pcs_download_netdisk_ua');
      }
    }

    if (candidates.length === 0) {
      return { ok: false, code: 'BAIDU_DOWNLOAD_URL_MISSING', mode: 'live_http', provider: 'baidu', message: '百度网盘未返回有效文件下载直链' };
    }

    const primary = candidates[0];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'baidu',
      fid: targetFsId || targetPath,
      path: targetPath,
      file_name: fileName,
      size,
      download_url: primary.url,
      headers: primary.headers,
      strategy: primary.strategy,
      fallback_urls: candidates.slice(1),
    };
  }

  /** 将百度网盘文件流式写盘（自动处理 302 重定向保 UA/Cookie、403 自动切 UA + PCS 兜底 + 延迟重试） */
  async downloadFileToLocal(fidOrPath, localPath, onProgress = null, opts = {}) {
    const dlInfo = await this.getDownloadUrl(fidOrPath);
    if (!dlInfo.ok) return dlInfo;

    const attempts = [
      { url: dlInfo.download_url, headers: dlInfo.headers, strategy: dlInfo.strategy || 'primary' },
      ...(Array.isArray(dlInfo.fallback_urls) ? dlInfo.fallback_urls : []),
    ];
    const retryWaitMs = opts.retryDelayMs !== undefined ? Math.max(0, Number(opts.retryDelayMs)) : 1200;
    let lastRes = null;
    let sessionRefreshed = false;

    for (let i = 0; i < attempts.length; i++) {
      const cand = attempts[i];
      const res = await streamDownloadToLocal({
        url: cand.url,
        localPath,
        headers: cand.headers,
        httpClient: this.httpClient,
        timeoutMs: Math.max(this.timeoutMs, Number(opts.timeoutMs || 300000)),
        onProgress,
        signal: opts.signal || null,
        provider: 'baidu',
      });
      if (res.ok) return res;
      lastRes = res;

      // 仅在 HTTP 403/401/410/412 鉴权或策略拦截时继续切换 UA / PCS 兜底并做延迟重试
      if ([401, 403, 410, 412].includes(Number(res.http_status || 0))) {
        if (i + 1 < attempts.length) {
          if (retryWaitMs > 0) await delay(retryWaitMs);
          continue;
        }
        // 所有初始候选均 403 时，尝试刷新一次百度 pan.baidu.com 子域会话 Cookie 并重新走 PCS 兜底
        if (!sessionRefreshed) {
          sessionRefreshed = true;
          const healed = await this.refreshPanSessionCookies().catch(() => ({ ok: false }));
          if (healed?.ok) {
            if (retryWaitMs > 0) await delay(retryWaitMs);
            const freshInfo = await this.getDownloadUrl(fidOrPath, { preferDlink: true });
            if (freshInfo.ok) {
              const retryFresh = await streamDownloadToLocal({
                url: freshInfo.download_url,
                localPath,
                headers: freshInfo.headers,
                httpClient: this.httpClient,
                timeoutMs: Math.max(this.timeoutMs, Number(opts.timeoutMs || 300000)),
                onProgress,
                signal: opts.signal || null,
                provider: 'baidu',
              });
              if (retryFresh.ok) return retryFresh;
              lastRes = retryFresh;
            }
          }
        }
      }
      break;
    }

    return lastRes || { ok: false, code: 'DOWNLOAD_HTTP_ERROR', provider: 'baidu', message: '百度网盘文件直链下载失败' };
  }
}
