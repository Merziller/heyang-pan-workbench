/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【夸克网盘纯 HTTP 适配器 (server/cloud/quark.mjs)】
 * 协议接口：https://drive-pc.quark.cn/1/clouddrive/*，纯 Node >=22.13 原生 fetch 实现。
 * 能力覆盖：鉴权配额、列目录、建目录、分享转存全链路、云端去广告/改名、秒传/分片上传、创建分享链。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
  PURE_AD_SHORTCUT_EXTS,
  SOFTWARE_PACKAGE_EXTS,
  cleanResourceTitle,
  computeFileHashes,
  delay,
  doesCloudEntryMatchSourceNames,
  extractSetCookiePairs,
  guessMimeType,
  isCloudAdFileName,
  mergeCookieString,
  readFileSlice,
  readHttpResponse,
  sanitizeDiagnosticMessage,
  streamDownloadToLocal,
  trimTrailingSlash,
  unconfiguredResult,
} from './base.mjs';

export const QUARK_DEFAULT_BASE_URL = 'https://drive-pc.quark.cn/1/clouddrive';
export const QUARK_CLIENT_DOWNLOAD_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';
export const QUARK_ALT_CLIENT_DOWNLOAD_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/3.14.2 Chrome/112.0.5615.165 Electron/24.1.3.8 Safari/537.36 Channel/pckk_other_ch';

/** 解析夸克分享链接，提取 pwd_id 与内嵌提取码 */
export function parseQuarkShareUrl(shareUrl) {
  const raw = String(shareUrl || '').trim();
  const m = /pan\.quark\.cn\/s\/([A-Za-z0-9_-]{6,64})/i.exec(raw);
  if (!m) {
    return { ok: false, pwdId: '', passcode: '' };
  }
  const pwdMatch = /[?&]pwd=([A-Za-z0-9]{4,8})/i.exec(raw);
  return {
    ok: true,
    pwdId: m[1],
    passcode: pwdMatch ? pwdMatch[1] : '',
  };
}

export class QuarkPanHttpProvider extends BaseNetdiskProvider {
  constructor({
    cookie = '',
    getCookie = null,
    baseUrl = QUARK_DEFAULT_BASE_URL,
    httpClient = null,
    pollIntervalMs = 300,
    maxPollAttempts = 120,
    timeoutMs = 15000,
    onCredentialRotated = null,
  } = {}) {
    super({ provider: 'quark', httpClient, timeoutMs, onCredentialRotated });
    this._staticCookie = String(cookie || '').trim();
    this._getCookie = typeof getCookie === 'function' ? getCookie : null;
    this._sessionCookiePairs = {};
    this.baseUrl = trimTrailingSlash(baseUrl || QUARK_DEFAULT_BASE_URL);
    this.pollIntervalMs = Math.max(0, Number(pollIntervalMs ?? 300));
    this.maxPollAttempts = Math.max(1, Number(maxPollAttempts || 120));
  }

  getCapabilities() {
    return {
      ...super.getCapabilities(),
      uploadLocal: true,
      downloadDirect: true,
    };
  }

  _resolveCookie() {
    let base = '';
    if (this._staticCookie) {
      base = this._staticCookie;
    } else if (this._getCookie) {
      const raw = this._getCookie();
      if (raw && typeof raw === 'object') {
        base = String(raw.cookie || raw.quark_cookie || '').trim();
      } else {
        base = String(raw || '').trim();
      }
    }
    if (!base) return '';
    if (this._sessionCookiePairs && Object.keys(this._sessionCookiePairs).length > 0) {
      return mergeCookieString(base, this._sessionCookiePairs);
    }
    return base;
  }

  hasCredential() {
    return Boolean(this._resolveCookie());
  }

  _buildUrl(endpointPath, query = {}) {
    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const url = new URL(`${this.baseUrl}${cleanPath}`);
    url.searchParams.set('pr', 'ucpro');
    url.searchParams.set('fr', 'pc');
    url.searchParams.set('uc_param_str', '');
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }

  async _requestJson(method, endpointPath, { query = {}, body = null, headers = {}, timeoutMs } = {}) {
    const cookie = this._resolveCookie();
    if (!cookie) {
      return unconfiguredResult('quark', '未配置夸克网盘 Cookie，已拒绝伪造执行');
    }
    const url = this._buildUrl(endpointPath, query);
    const reqHeaders = {
      Accept: 'application/json, text/plain, */*',
      Referer: 'https://pan.quark.cn/',
      Origin: 'https://pan.quark.cn',
      'User-Agent': DEFAULT_BROWSER_UA,
      Cookie: cookie,
      ...headers,
    };
    let reqBody;
    if (body !== null && body !== undefined) {
      if (!reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json;charset=UTF-8';
      }
      reqBody = typeof body === 'string' ? body : JSON.stringify(body);
    }

    try {
      const raw = await this.httpClient(url, {
        method,
        headers: reqHeaders,
        body: reqBody,
        timeoutMs: timeoutMs || this.timeoutMs,
      });
      const parsed = await readHttpResponse(raw);
      const setPairs = extractSetCookiePairs(parsed.setCookies);
      if (Object.keys(setPairs).length > 0) {
        this._sessionCookiePairs = { ...(this._sessionCookiePairs || {}), ...setPairs };
      }
      const payload = parsed.json;
      if (parsed.status === 401 || parsed.status === 403) {
        return {
          ok: false,
          code: 'AUTH_EXPIRED',
          mode: 'live_http',
          provider: 'quark',
          http_status: parsed.status,
          message: sanitizeDiagnosticMessage(payload?.message || `夸克接口鉴权失败 HTTP ${parsed.status}`),
        };
      }
      if (parsed.status === 429) {
        return {
          ok: false,
          code: 'RATE_LIMITED',
          mode: 'live_http',
          provider: 'quark',
          http_status: parsed.status,
          message: sanitizeDiagnosticMessage(payload?.message || '夸克接口触发频控 HTTP 429'),
        };
      }
      if (!parsed.ok || !payload || typeof payload !== 'object') {
        return {
          ok: false,
          code: 'UPSTREAM_ERROR',
          mode: 'live_http',
          provider: 'quark',
          http_status: parsed.status,
          message: sanitizeDiagnosticMessage(payload?.message || `夸克接口返回异常 HTTP ${parsed.status}`),
        };
      }
      const bizCode = Number(payload.code ?? 0);
      if (bizCode !== 0) {
        const isAuth = bizCode === 31001 || bizCode === 41001 || /login|auth|cookie/i.test(String(payload.message || ''));
        return {
          ok: false,
          code: isAuth ? 'AUTH_EXPIRED' : 'QUARK_API_ERROR',
          mode: 'live_http',
          provider: 'quark',
          api_code: bizCode,
          http_status: parsed.status,
          message: sanitizeDiagnosticMessage(payload.message || `夸克业务错误 code=${bizCode}`),
          raw_data: payload.data ?? null,
        };
      }
      return {
        ok: true,
        mode: 'live_http',
        provider: 'quark',
        http_status: parsed.status,
        data: payload.data ?? {},
        metadata: payload.metadata ?? {},
        setCookies: parsed.setCookies || [],
        setCookiePairs: setPairs,
        message: String(payload.message || 'ok'),
      };
    } catch (err) {
      return {
        ok: false,
        code: 'NETWORK_ERROR',
        mode: 'live_http',
        provider: 'quark',
        message: sanitizeDiagnosticMessage(err?.message || err || '夸克网络请求异常'),
      };
    }
  }

  async checkAuthAndQuota() {
    if (!this.hasCredential()) {
      return unconfiguredResult('quark', '未配置夸克网盘 Cookie');
    }
    const cfgRes = await this._requestJson('GET', '/config');
    if (!cfgRes.ok) return cfgRes;

    const memRes = await this._requestJson('GET', '/member', {
      query: { fetch_subscribe: 'true', _ch: 'home', fetch_identity: 'true' },
    });
    if (!memRes.ok) return memRes;

    const mem = memRes.data || {};
    const totalBytes = Number(mem.total_capacity ?? mem.total_size ?? 0);
    const usedBytes = Number(mem.use_capacity ?? mem.used_size ?? 0);
    const freeBytes = Math.max(0, totalBytes - usedBytes);
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'quark',
      authenticated: true,
      member_type: String(mem.member_type || mem.vip_type || 'NORMAL'),
      total_capacity: totalBytes,
      use_capacity: usedBytes,
      free_capacity: freeBytes,
      total: totalBytes,
      used: usedBytes,
      free: freeBytes,
      share_enable: Boolean(cfgRes.data?.share_enable ?? true),
    };
  }

  async listDir({ pdirFid = '0', page = 1, size = 50, sort = 'file_type:asc,updated_at:desc' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const res = await this._requestJson('GET', '/file/sort', {
      query: {
        pdir_fid: String(pdirFid || '0'),
        _page: Math.max(1, Number(page || 1)),
        _size: Math.max(1, Math.min(200, Number(size || 50))),
        _fetch_total: 1,
        _fetch_sub_dirs: 0,
        _sort: sort,
        fetch_all_file: 1,
        fetch_risk_file_name: 1,
      },
    });
    if (!res.ok) return res;
    const files = Array.isArray(res.data?.list) ? res.data.list : [];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'quark',
      pdir_fid: String(pdirFid || '0'),
      files: files.map((f) => ({
        fid: String(f.fid || ''),
        file_name: String(f.file_name || ''),
        pdir_fid: String(f.pdir_fid || pdirFid || '0'),
        dir: Boolean(f.dir || f.file_type === 0),
        size: Number(f.size || 0),
        format_type: String(f.format_type || ''),
        ban: Boolean(f.ban),
        category: Number(f.category || 0),
        backup_source: Boolean(f.backup_source),
        dir_init_lock: Boolean(f.dir_init_lock),
        updated_at: Number(f.updated_at || f.update_time || f.l_updated_at || 0),
        created_at: Number(f.created_at || f.create_time || f.l_created_at || 0),
      })),
      total: Number(res.metadata?._total ?? files.length),
    };
  }

  /** 夸克原生全盘极速搜索：GET /1/clouddrive/file/search */
  async searchFiles({ query = '', page = 1, limit = 100, sort = 'file_type:asc,updated_at:desc' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const keyword = String(query || '').trim();
    if (!keyword) {
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', query: '', files: [], total: 0 };
    }
    const safeLimit = Math.max(1, Math.min(200, Number(limit || 100)));
    const res = await this._requestJson('GET', '/file/search', {
      query: {
        q: keyword,
        _page: Math.max(1, Number(page || 1)),
        _size: safeLimit,
        _fetch_total: 1,
        _sort: sort,
        _is_hl: 0,
      },
    });
    if (!res.ok) return res;
    const list = Array.isArray(res.data?.list) ? res.data.list : [];
    const files = list.map((f) => {
      const cleanName = String(f.file_name || '').replace(/<\/?(?:em|hl)>/gi, '');
      const pdirFid = String(f.pdir_fid ?? '0');
      return {
        fid: String(f.fid || ''),
        file_name: cleanName,
        pdir_fid: pdirFid,
        path: String(f.path || f.file_path || ''),
        parent_path: String(f.parent_path || ''),
        dir: Boolean(f.dir || f.file_type === 0),
        size: Number(f.size || 0),
        format_type: String(f.format_type || ''),
        ban: Boolean(f.ban),
        category: Number(f.category || 0),
        backup_source: Boolean(f.backup_source),
        dir_init_lock: Boolean(f.dir_init_lock),
        updated_at: Number(f.updated_at || 0),
      };
    });

    // 最佳努力并发解析去重后的父目录真实路径（最多 15 个唯一 pdir_fid，失败静默忽略绝不阻塞搜索）
    const uniquePdirs = [...new Set(
      files
        .filter((f) => !f.path && !f.parent_path && f.pdir_fid && f.pdir_fid !== '0')
        .map((f) => f.pdir_fid)
    )].slice(0, 15);

    if (uniquePdirs.length > 0) {
      const pathByFid = new Map();
      const batchSize = 5;
      for (let i = 0; i < uniquePdirs.length; i += batchSize) {
        const chunk = uniquePdirs.slice(i, i + batchSize);
        await Promise.all(
          chunk.map(async (pid) => {
            if (pathByFid.has(pid)) return;
            try {
              const pRes = await this._requestJson('GET', '/file/sort', {
                query: { pdir_fid: pid, _page: 1, _size: 1, _fetch_full_path: 1, _fetch_total: 0 },
                timeoutMs: Math.min(this.timeoutMs, 4000),
              });
              const chain = Array.isArray(pRes?.data?.full_path) ? pRes.data.full_path : [];
              if (chain.length > 0) {
                let acc = '';
                for (const node of chain) {
                  const seg = String(node.file_name || '').trim();
                  if (!seg) continue;
                  acc = `${acc}/${seg}`;
                  if (node.fid) pathByFid.set(String(node.fid), acc);
                }
                if (acc) pathByFid.set(pid, acc);
              }
            } catch {
              // ignore path enrichment errors
            }
          })
        );
      }
      for (const f of files) {
        if (!f.parent_path && f.pdir_fid && pathByFid.has(f.pdir_fid)) {
          f.parent_path = pathByFid.get(f.pdir_fid);
          if (!f.path) f.path = `${f.parent_path}/${f.file_name}`;
        }
      }
    }

    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'quark',
      query: keyword,
      files,
      total: Number(res.metadata?._total ?? files.length),
    };
  }

  async pollTask(taskId, { maxAttempts = this.maxPollAttempts, intervalMs = this.pollIntervalMs } = {}) {
    const tid = String(taskId || '').trim();
    if (!tid) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'quark', message: 'task_id 不能为空' };
    for (let retryIndex = 0; retryIndex < maxAttempts; retryIndex++) {
      const res = await this._requestJson('GET', '/task', { query: { task_id: tid, retry_index: retryIndex } });
      if (!res.ok) return res;
      const td = res.data || {};
      const status = Number(td.status ?? (td.finish ? 2 : 0));
      if (status === 2 || td.finish === true) {
        return { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', task_id: tid, attempts: retryIndex + 1, data: td };
      }
      if (status === 3 || status < 0) {
        return {
          ok: false,
          code: 'QUARK_TASK_FAILED',
          mode: 'live_http',
          provider: 'quark',
          task_id: tid,
          attempts: retryIndex + 1,
          message: sanitizeDiagnosticMessage(td.message || td.error_msg || `夸克异步任务失败 status=${status}`),
          data: td,
        };
      }
      if (retryIndex + 1 < maxAttempts) {
        const stepMs = intervalMs > 0 && retryIndex >= 10 ? Math.max(intervalMs, 1000) : intervalMs;
        if (stepMs > 0) await delay(stepMs);
      }
    }
    return { ok: false, code: 'TASK_TIMEOUT', mode: 'live_http', provider: 'quark', task_id: tid, message: `夸克异步任务轮询超时（已轮询 ${maxAttempts} 次）` };
  }

  async createDir({ pdirFid = '0', fileName } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const safeName = String(fileName || '').trim();
    if (!safeName) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'quark', message: 'fileName 不能为空' };
    const res = await this._requestJson('POST', '/file', {
      body: { pdir_fid: String(pdirFid || '0'), file_name: safeName, dir_path: '', dir_init_lock: false },
    });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', fid: String(res.data?.fid || ''), file_name: safeName, pdir_fid: String(pdirFid || '0'), created: true };
  }

  async ensureDir({ pdirFid = '0', dirName } = {}) {
    const safeRaw = String(dirName || '').trim();
    if (!safeRaw) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'quark', message: 'dirName 不能为空' };
    const segments = safeRaw.split('/').map((s) => s.trim()).filter(Boolean);
    let currentPid = String(pdirFid || '0');
    let lastResult = null;
    for (const seg of segments) {
      const listed = await this.listDir({ pdirFid: currentPid, page: 1, size: 200 });
      if (!listed.ok) return listed;
      const found = listed.files.find((f) => f.dir && f.file_name === seg);
      if (found) {
        currentPid = found.fid;
        lastResult = { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', fid: found.fid, file_name: found.file_name, pdir_fid: found.pdir_fid || currentPid, created: false };
      } else {
        const created = await this.createDir({ pdirFid: currentPid, fileName: seg });
        if (!created.ok) return created;
        currentPid = created.fid;
        lastResult = created;
      }
    }
    return lastResult;
  }

  async deleteFiles({ fids = [], fileIds = [] } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const rawList = Array.isArray(fids) && fids.length > 0 ? fids : fileIds;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', deleted_fids: [], skipped: true };
    const res = await this._requestJson('POST', '/file/delete', {
      body: { action_type: 2, filelist: list, exclude_fids: [] },
    });
    if (!res.ok) return res;
    if (res.data?.task_id && !res.data?.finish) {
      const taskResult = await this.pollTask(res.data.task_id);
      if (!taskResult.ok) return taskResult;
    }
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', deleted_fids: list, task_id: String(res.data?.task_id || '') };
  }

  async renameFile({ fid, fileId, fileName } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const safeFid = String(fid || fileId || '').trim();
    const safeName = String(fileName || '').trim();
    if (!safeFid || !safeName) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'quark', message: 'fid 与 fileName 均不能为空' };
    const res = await this._requestJson('POST', '/file/rename', { body: { fid: safeFid, file_name: safeName } });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', fid: safeFid, file_name: safeName };
  }

  async moveFiles({ fids = [], fileIds = [], toPdirFid = '0', targetDirId = '' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const rawList = Array.isArray(fids) && fids.length > 0 ? fids : fileIds;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', moved_fids: [], skipped: true };
    const destFid = String(targetDirId || toPdirFid || '0').trim() || '0';
    const res = await this._requestJson('POST', '/file/move', {
      body: { action_type: 1, filelist: list, to_pdir_fid: destFid, exclude_fids: [] },
    });
    if (!res.ok) return res;
    const taskId = String(res.data?.task_id || '').trim();
    if (taskId && !res.data?.finish) {
      const pollRes = await this.pollTask(taskId);
      if (!pollRes.ok) return pollRes;
    }
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', moved_fids: list, to_pdir_fid: destFid, task_id: taskId };
  }

  async transferShareUrl({ shareUrl, passcode = '', toPdirFid = '0', cleanAds = true, autoRename = false, selectedFids = [] } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const parsed = parseQuarkShareUrl(shareUrl);
    if (!parsed.ok) {
      return { ok: false, code: 'INVALID_SHARE_URL', mode: 'live_http', provider: 'quark', message: '无效的夸克分享链接（期望 https://pan.quark.cn/s/<pwd_id>）' };
    }
    const effectivePasscode = String(passcode || parsed.passcode || '').trim();
    const tokenRes = await this._requestJson('POST', '/share/sharepage/token', {
      body: { pwd_id: parsed.pwdId, passcode: effectivePasscode },
    });
    if (!tokenRes.ok) return tokenRes;
    const stoken = String(tokenRes.data?.stoken || '').trim();
    if (!stoken) return { ok: false, code: 'QUARK_STOKEN_MISSING', mode: 'live_http', provider: 'quark', message: '夸克分享校验未返回 stoken' };

    const detailRes = await this._requestJson('GET', '/share/sharepage/detail', {
      query: {
        pwd_id: parsed.pwdId,
        stoken,
        pdir_fid: '0',
        force: 0,
        _page: 1,
        _size: 100,
        _fetch_banner: 0,
        _fetch_share: 1,
        _fetch_total: 1,
        _sort: 'file_type:asc,updated_at:desc',
      },
    });
    if (!detailRes.ok) return detailRes;
    const shareFiles = Array.isArray(detailRes.data?.list) ? detailRes.data.list : [];

    const selList = Array.isArray(selectedFids) ? selectedFids.filter(Boolean) : [];
    const rootByFid = new Map(shareFiles.map((f) => [String(f.fid || ''), f]));
    let fidList = [];
    let fidTokenList = [];
    const expectedSourceNames = [];
    if (selList.length > 0) {
      for (const s of selList) {
        const fid = typeof s === 'object' ? String(s.fid || s.fileId || '').trim() : String(s || '').trim();
        if (!fid) continue;
        const rootEntry = rootByFid.get(fid);
        const tok = (typeof s === 'object' ? String(s.fidToken || s.share_fid_token || '').trim() : '') || String(rootEntry?.share_fid_token || '');
        const srcName = (typeof s === 'object' ? String(s.file_name || s.fileName || s.name || '').trim() : '') || String(rootEntry?.file_name || '').trim();
        if (srcName) expectedSourceNames.push(srcName);
        fidList.push(fid);
        fidTokenList.push(tok);
      }
    } else {
      fidList = shareFiles.map((f) => String(f.fid || '')).filter(Boolean);
      fidTokenList = shareFiles.map((f) => String(f.share_fid_token || ''));
      for (const f of shareFiles) {
        const srcName = String(f.file_name || '').trim();
        if (srcName) expectedSourceNames.push(srcName);
      }
    }

    if (fidList.length === 0) {
      return { ok: false, code: 'EMPTY_SHARE', mode: 'live_http', provider: 'quark', pwd_id: parsed.pwdId, message: '夸克分享页文件列表为空或所选文件不存在' };
    }

    const targetPdirFid = String(toPdirFid || '0');
    const sourceFidSet = new Set(fidList.map(String));
    const snapshotTargetDir = async (maxSnapPages = 5) => {
      const collected = [];
      for (let p = 1; p <= maxSnapPages; p += 1) {
        const res = await this.listDir({ pdirFid: targetPdirFid, page: p, size: 200 });
        if (!res?.ok || !Array.isArray(res.files)) return p === 1 ? null : collected;
        collected.push(...res.files);
        const total = Number(res.total || 0);
        if (res.files.length < 200 || (total > 0 && collected.length >= total)) break;
      }
      return collected;
    };

    let beforeFidSet = null;
    try {
      const preFiles = await snapshotTargetDir(5);
      if (Array.isArray(preFiles)) {
        beforeFidSet = new Set(preFiles.map((f) => String(f.fid || '')).filter(Boolean));
      }
    } catch {
      beforeFidSet = null;
    }

    const saveRes = await this._requestJson('POST', '/share/sharepage/save', {
      body: {
        fid_list: fidList,
        fid_token_list: fidTokenList,
        to_pdir_fid: targetPdirFid,
        pwd_id: parsed.pwdId,
        stoken,
        pdir_fid: '0',
        scene: 'link',
      },
    });
    if (!saveRes.ok) return saveRes;

    const taskId = String(saveRes.data?.task_id || '').trim();
    let taskData = saveRes.data || {};
    if (taskId && !saveRes.data?.finish) {
      const pollRes = await this.pollTask(taskId);
      if (!pollRes.ok) return pollRes;
      taskData = pollRes.data || {};
    }

    let savedTopFids = (
      Array.isArray(taskData?.save_as?.save_as_top_fids)
        ? taskData.save_as.save_as_top_fids.map(String)
        : Array.isArray(taskData?.affected_replace_fids)
          ? taskData.affected_replace_fids.map(String)
          : []
    ).filter((fid) => fid && !sourceFidSet.has(fid));

    // 若接口未直接返回 save_as_top_fids，必须用分页快照差集 + 本次源文件名交集（兼容 (1) 重名后缀）严格归属，严禁误捞并发兄弟文件
    if (savedTopFids.length === 0 && beforeFidSet !== null) {
      const postFiles = await snapshotTargetDir(5);
      if (Array.isArray(postFiles)) {
        savedTopFids = postFiles
          .filter((f) => {
            const fid = String(f.fid || '').trim();
            if (!fid || beforeFidSet.has(fid) || sourceFidSet.has(fid)) return false;
            return doesCloudEntryMatchSourceNames(f.file_name, expectedSourceNames);
          })
          .map((f) => String(f.fid || '').trim())
          .filter(Boolean);
      }
    }

    if (savedTopFids.length === 0) {
      return {
        ok: false,
        code: 'QUARK_SAVE_FID_UNRESOLVED',
        mode: 'live_http',
        provider: 'quark',
        pwd_id: parsed.pwdId,
        to_pdir_fid: targetPdirFid,
        task_id: taskId,
        message: '夸克转存未返回新文件 fid 且无法在目标目录唯一确认归属，已拒绝跨任务盲选目录文件建链',
      };
    }

    const cleanedAdFids = [];
    const renamedFiles = [];
    if ((cleanAds || autoRename) && savedTopFids.length > 0) {
      const maxDepth = 5;
      const maxPages = 10;
      const adFidSet = new Set();
      const deletedTopFids = new Set();
      const topSet = new Set(savedTopFids);

      const maybeRenameEntry = async (entry) => {
        if (!autoRename || !entry?.file_name) return;
        const ext = entry.dir ? '' : path.extname(entry.file_name);
        const base = ext ? entry.file_name.slice(0, -ext.length) : entry.file_name;
        const cleanedBase = cleanResourceTitle(base);
        const nextName = `${cleanedBase}${ext}`;
        if (cleanedBase && cleanedBase !== '未命名资料包' && nextName !== entry.file_name) {
          const rn = await this.renameFile({ fid: entry.fid, fileName: nextName });
          if (rn.ok) renamedFiles.push({ fid: entry.fid, old_name: entry.file_name, new_name: nextName });
        }
      };

      const scanSubtree = async (dirFid, depth) => {
        if (!dirFid || depth > maxDepth) return;
        for (let page = 1; page <= maxPages; page += 1) {
          const subListed = await this.listDir({ pdirFid: dirFid, page, size: 100 });
          if (!subListed?.ok || !Array.isArray(subListed.files) || subListed.files.length === 0) break;
          for (const item of subListed.files) {
            const itemFid = String(item.fid || '').trim();
            if (!itemFid) continue;
            if (!item.dir && cleanAds && isCloudAdFileName(item.file_name)) {
              adFidSet.add(itemFid);
              continue;
            }
            await maybeRenameEntry(item);
            if (item.dir && depth < maxDepth) {
              await scanSubtree(itemFid, depth + 1);
            }
          }
          if (subListed.files.length < 100) break;
        }
      };

      const matchedTopEntries = [];
      for (let page = 1; page <= maxPages; page += 1) {
        const topListed = await this.listDir({ pdirFid: targetPdirFid, page, size: 100 });
        if (!topListed?.ok || !Array.isArray(topListed.files) || topListed.files.length === 0) break;
        for (const f of topListed.files) {
          const fid = String(f.fid || '').trim();
          if (fid && topSet.has(fid)) {
            matchedTopEntries.push(f);
          }
        }
        if (matchedTopEntries.length >= topSet.size || topListed.files.length < 100) break;
      }

      if (matchedTopEntries.length > 0) {
        for (const topEntry of matchedTopEntries) {
          const fid = String(topEntry.fid || '').trim();
          if (!topEntry.dir && cleanAds && isCloudAdFileName(topEntry.file_name)) {
            adFidSet.add(fid);
            deletedTopFids.add(fid);
            continue;
          }
          await maybeRenameEntry(topEntry);
          if (topEntry.dir) {
            await scanSubtree(fid, 1);
          }
        }
      } else {
        // 兼容目标父目录未返回列表但顶层转存本身为文件夹的场景（仅递归本次 savedTopFids 自身）
        const likelyDir = shareFiles.some((sf) => Boolean(sf.dir));
        if (likelyDir) {
          for (const topFid of savedTopFids) {
            await scanSubtree(topFid, 1);
          }
        }
      }

      // 防误杀兜底：绝不把本次转存的唯一顶层普通文件全部删空（纯快捷方式除外）
      if (deletedTopFids.size > 0 && deletedTopFids.size >= savedTopFids.length) {
        for (const topEntry of matchedTopEntries) {
          const ext = path.extname(String(topEntry.file_name || '')).toLowerCase();
          if (!PURE_AD_SHORTCUT_EXTS.has(ext)) {
            const fid = String(topEntry.fid || '').trim();
            adFidSet.delete(fid);
            deletedTopFids.delete(fid);
          }
        }
      }

      if (adFidSet.size > 0) {
        const del = await this.deleteFiles({ fids: [...adFidSet] });
        if (del.ok) {
          cleanedAdFids.push(...(del.deleted_fids || [...adFidSet]));
          if (deletedTopFids.size > 0) {
            savedTopFids = savedTopFids.filter((fid) => !deletedTopFids.has(fid));
          }
        }
      }
    }

    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'quark',
      pwd_id: parsed.pwdId,
      to_pdir_fid: targetPdirFid,
      share_title: String(detailRes.data?.share?.title || tokenRes.data?.title || shareFiles[0]?.file_name || ''),
      source_fids: fidList,
      saved_fids: savedTopFids,
      task_id: taskId,
      cleaned_ad_fids: cleanedAdFids,
      renamed_files: renamedFiles,
    };
  }

  async createShareLink({ fids = [], fileIds = [], title = '', passcode = '', expiredType = 1 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const rawList = Array.isArray(fids) && fids.length > 0 ? fids : fileIds;
    const fidList = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (fidList.length === 0) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'quark', message: 'fids 不能为空' };
    const cleanPass = String(passcode || '').trim();
    const shareRes = await this._requestJson('POST', '/share', {
      body: {
        fid_list: fidList,
        title: String(title || '').trim(),
        url_type: cleanPass ? 2 : 1,
        expired_type: Number(expiredType || 1),
        ...(cleanPass ? { passcode: cleanPass } : {}),
      },
    });
    if (!shareRes.ok) return shareRes;

    let shareId = String(shareRes.data?.share_id || '').trim();
    if (!shareId && shareRes.data?.task_id) {
      const pollRes = await this.pollTask(shareRes.data.task_id);
      if (!pollRes.ok) return pollRes;
      shareId = String(pollRes.data?.share_id || '').trim();
    }
    if (!shareId) return { ok: false, code: 'QUARK_SHARE_ID_MISSING', mode: 'live_http', provider: 'quark', message: '夸克创建分享未返回 share_id' };

    const pwdRes = await this._requestJson('POST', '/share/password', { body: { share_id: shareId } });
    if (!pwdRes.ok) return pwdRes;
    const d = pwdRes.data || {};
    const shareUrl = String(d.share_url || (d.pwd_id ? `https://pan.quark.cn/s/${d.pwd_id}` : '')).trim();
    if (!shareUrl) return { ok: false, code: 'QUARK_SHARE_URL_MISSING', mode: 'live_http', provider: 'quark', message: '夸克未返回有效 share_url' };
    let clipboardToken = '';
    for (const k of ['clipboard_token', 'share_pwd_token', 'passcode_token', 'share_key', 'kouling', 'command', '口令', 'share_text', 'copy_text']) {
      const val = String(d[k] || '').trim();
      if (val) {
        clipboardToken = val;
        break;
      }
    }
    if (!clipboardToken) {
      for (const v of Object.values(d)) {
        if (typeof v === 'string' && /\/~[^~\r\n]{4,}~(?:\/|[:：])?/.test(v)) {
          clipboardToken = v.trim();
          break;
        }
      }
    }
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'quark',
      share_id: shareId,
      pwd_id: String(d.pwd_id || parseQuarkShareUrl(shareUrl).pwdId || ''),
      share_url: shareUrl,
      passcode: String(d.passcode ?? cleanPass ?? ''),
      clipboard_token: clipboardToken,
      title: String(d.title || title || ''),
    };
  }

  async uploadLocalFile({ localPath, toPdirFid = '0', fileName = '', mimeType = '', onProgress = null } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const targetPath = String(localPath || '').trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, code: 'FILE_NOT_FOUND', mode: 'live_http', provider: 'quark', message: `待上传本地文件不存在: ${targetPath}` };
    }
    const finalFileName = String(fileName || path.basename(targetPath)).trim();
    const finalMime = String(mimeType || guessMimeType(finalFileName));
    const { size, md5, sha1 } = await computeFileHashes(targetPath);
    const nowMs = Date.now();

    const preRes = await this._requestJson('POST', '/file/upload/pre', {
      body: {
        ccp_hash_update: true,
        dir_name: '',
        file_name: finalFileName,
        format_type: finalMime,
        l_created_at: nowMs,
        l_updated_at: nowMs,
        pdir_fid: String(toPdirFid || '0'),
        size,
        md5,
        sha1,
      },
    });
    if (!preRes.ok) return preRes;

    const preData = preRes.data || {};
    if (preData.finish === true) {
      if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', rapid_upload: true, fid: String(preData.fid || ''), task_id: String(preData.task_id || ''), file_name: finalFileName, size, md5, sha1 };
    }

    const taskId = String(preData.task_id || '').trim();
    const uploadId = String(preData.upload_id || '').trim();
    const objKey = String(preData.obj_key || '').trim();
    const authInfo = String(preData.auth_info || '');
    const bucket = String(preData.bucket || '');
    const rawUploadUrl = String(preData.upload_url || '').trim();
    const ossCallback = preData.callback && typeof preData.callback === 'object' ? preData.callback : null;
    const partSize = Math.max(64 * 1024, Number(preRes.metadata?.part_size || preData.part_size || 4 * 1024 * 1024));

    if (taskId) {
      const hashRes = await this._requestJson('POST', '/file/update/hash', { body: { md5, sha1, task_id: taskId } });
      if (hashRes.ok && hashRes.data?.finish === true) {
        if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
        return { ok: true, code: 'OK', mode: 'live_http', provider: 'quark', rapid_upload: true, fid: String(hashRes.data?.fid || preData.fid || ''), task_id: taskId, file_name: finalFileName, size, md5, sha1 };
      }
    }

    if (!taskId || (!rawUploadUrl && !bucket)) {
      return { ok: false, code: 'UPLOAD_PRE_INCOMPLETE', mode: 'live_http', provider: 'quark', message: '夸克预上传未返回完整分片参数' };
    }

    const buildOssObjectUrl = (overrideUrl = '') => {
      if (overrideUrl) return new URL(overrideUrl);
      if (/^https?:\/\//i.test(rawUploadUrl)) {
        const parsedRaw = new URL(rawUploadUrl);
        if (/^(127\.0\.0\.1|localhost)$/i.test(parsedRaw.hostname)) return parsedRaw;
        const targetHost = bucket && !parsedRaw.hostname.startsWith(`${bucket}.`) ? `${bucket}.${parsedRaw.hostname}` : parsedRaw.hostname;
        return new URL(`https://${targetHost}/${objKey.replace(/^\/+/, '')}`);
      }
      const host = bucket && !rawUploadUrl.includes(bucket) ? `${bucket}.${rawUploadUrl}` : rawUploadUrl;
      return new URL(`https://${host}/${objKey.replace(/^\/+/, '')}`);
    };

    const resolvePartUploadUrl = (partNumber, authOverrideUrl = '') => {
      const u = buildOssObjectUrl(authOverrideUrl);
      if (!u.searchParams.has('partNumber')) u.searchParams.set('partNumber', String(partNumber));
      if (uploadId && !u.searchParams.has('uploadId')) u.searchParams.set('uploadId', uploadId);
      return u.toString();
    };

    const totalParts = Math.max(1, Math.ceil(size / partSize));
    const uploadedParts = [];
    let uploadedBytes = 0;

    for (let i = 0; i < totalParts; i++) {
      const partNumber = i + 1;
      const offset = i * partSize;
      const sliceLen = Math.min(partSize, Math.max(0, size - offset));
      const chunkBuf = sliceLen > 0 ? readFileSlice(targetPath, offset, sliceLen) : Buffer.alloc(0);
      const ossDate = new Date().toUTCString();
      const canonicalResource = `/${bucket || 'quark'}/${objKey}?partNumber=${partNumber}&uploadId=${uploadId}`;
      const authMeta = ['PUT', '', finalMime, ossDate, `x-oss-date:${ossDate}`, 'x-oss-user-agent:aliyun-sdk-js/6.6.1', canonicalResource].join('\n');

      const authRes = await this._requestJson('POST', '/file/upload/auth', {
        body: { auth_info: authInfo, auth_meta: authMeta, task_id: taskId, part_number: partNumber },
      });
      if (!authRes.ok) return authRes;

      const authKey = String(authRes.data?.auth_key || '').trim();
      const putUrl = resolvePartUploadUrl(partNumber, String(authRes.data?.upload_url || '').trim());

      let putParsed;
      try {
        const putRaw = await this.httpClient(putUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': finalMime,
            'x-oss-date': ossDate,
            'x-oss-user-agent': 'aliyun-sdk-js/6.6.1',
            ...(authKey ? { Authorization: authKey } : {}),
          },
          body: chunkBuf,
          timeoutMs: Math.max(this.timeoutMs, 60000),
        });
        putParsed = await readHttpResponse(putRaw);
      } catch (err) {
        return { ok: false, code: 'UPLOAD_PART_NETWORK_ERROR', mode: 'live_http', provider: 'quark', part_number: partNumber, message: sanitizeDiagnosticMessage(err?.message || err) };
      }
      if (!putParsed.ok) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'quark', part_number: partNumber, http_status: putParsed.status, message: `夸克分片 ${partNumber}/${totalParts} 失败 HTTP ${putParsed.status}` };
      }

      const etag = String(putParsed.etag || putParsed.json?.etag || '').replace(/^"|"$/g, '');
      uploadedParts.push({ part_number: partNumber, etag, size: chunkBuf.length });
      uploadedBytes += chunkBuf.length;
      if (onProgress) {
        onProgress({ uploadedBytes, totalBytes: size, percent: size > 0 ? Math.min(99, Math.round((uploadedBytes / size) * 100)) : 99 });
      }
    }

    if (ossCallback && uploadId && objKey) {
      const partsXml = uploadedParts.map((pt) => `<Part><PartNumber>${pt.part_number}</PartNumber><ETag>"${pt.etag}"</ETag></Part>`).join('');
      const xmlBody = `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`;
      const contentMd5 = crypto.createHash('md5').update(xmlBody, 'utf8').digest('base64');
      const callbackB64 = Buffer.from(JSON.stringify(ossCallback), 'utf8').toString('base64');
      const ossDate = new Date().toUTCString();
      const canonicalResource = `/${bucket || 'quark'}/${objKey}?uploadId=${uploadId}`;
      const commitMeta = ['POST', contentMd5, 'application/xml', ossDate, `x-oss-callback:${callbackB64}`, `x-oss-date:${ossDate}`, 'x-oss-user-agent:aliyun-sdk-js/6.6.1', canonicalResource].join('\n');

      const commitAuth = await this._requestJson('POST', '/file/upload/auth', {
        body: { auth_info: authInfo, auth_meta: commitMeta, task_id: taskId },
      });
      if (!commitAuth.ok) return commitAuth;

      const commitUrlObj = buildOssObjectUrl(String(commitAuth.data?.upload_url || '').trim());
      commitUrlObj.searchParams.set('uploadId', uploadId);
      const commitKey = String(commitAuth.data?.auth_key || '').trim();
      const commitRaw = await this.httpClient(commitUrlObj.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/xml',
          'Content-MD5': contentMd5,
          'x-oss-callback': callbackB64,
          'x-oss-date': ossDate,
          'x-oss-user-agent': 'aliyun-sdk-js/6.6.1',
          ...(commitKey ? { Authorization: commitKey } : {}),
        },
        body: xmlBody,
        timeoutMs: Math.max(this.timeoutMs, 60000),
      });
      const commitParsed = await readHttpResponse(commitRaw);
      if (!commitParsed.ok) {
        return { ok: false, code: 'UPLOAD_COMMIT_FAILED', mode: 'live_http', provider: 'quark', http_status: commitParsed.status, message: `夸克分片合并失败 HTTP ${commitParsed.status}` };
      }
    }

    const finishRes = await this._requestJson('POST', '/file/upload/finish', {
      body: { obj_key: objKey, task_id: taskId, md5, sha1, parts: uploadedParts },
    });
    if (!finishRes.ok) return finishRes;
    if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'quark',
      rapid_upload: false,
      fid: String(finishRes.data?.fid || preData.fid || ''),
      task_id: taskId,
      file_name: finalFileName,
      size,
      md5,
      sha1,
      parts_count: uploadedParts.length,
    };
  }

  /**
   * 夸克零落盘纯内存分片直传（本地写入 0 B，峰值内存恒定单分片大小）：
   * 1. /file/upload/pre + /file/update/hash 优先探测云端秒传（zero_disk_instant）；
   * 2. 未秒传则循环向 readChunk(offset, sliceLen) 拉取纯内存分片直传 OSS -> XML 合并 -> /file/upload/finish！
   */
  async uploadFromStreamSource({
    fileName = '',
    size = 0,
    md5 = '',
    sha1 = '',
    mimeType = '',
    toPdirFid = '0',
    readChunk = null,
    onProgress = null,
  } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const finalFileName = String(fileName || '').trim();
    if (!finalFileName || !md5 || !sha1 || typeof readChunk !== 'function') {
      return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'quark', message: '夸克零落盘上传缺少 fileName/md5/sha1 或 readChunk' };
    }
    const totalSize = Math.max(0, Number(size || 0));
    const finalMime = String(mimeType || guessMimeType(finalFileName));
    const nowMs = Date.now();

    const preRes = await this._requestJson('POST', '/file/upload/pre', {
      body: {
        ccp_hash_update: true,
        dir_name: '',
        file_name: finalFileName,
        format_type: finalMime,
        l_created_at: nowMs,
        l_updated_at: nowMs,
        pdir_fid: String(toPdirFid || '0'),
        size: totalSize,
        md5,
        sha1,
      },
    });
    if (!preRes.ok) return preRes;

    const preData = preRes.data || {};
    if (preData.finish === true) {
      if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
      return {
        ok: true,
        code: 'OK',
        mode: 'live_http',
        provider: 'quark',
        rapid_upload: true,
        transferMode: 'zero_disk_instant',
        localDiskPeakBytes: 0,
        fid: String(preData.fid || ''),
        task_id: String(preData.task_id || ''),
        file_name: finalFileName,
        size: totalSize,
        md5,
        sha1,
      };
    }

    const taskId = String(preData.task_id || '').trim();
    const uploadId = String(preData.upload_id || '').trim();
    const objKey = String(preData.obj_key || '').trim();
    const authInfo = String(preData.auth_info || '');
    const bucket = String(preData.bucket || '');
    const rawUploadUrl = String(preData.upload_url || '').trim();
    const ossCallback = preData.callback && typeof preData.callback === 'object' ? preData.callback : null;
    const partSize = Math.max(64 * 1024, Number(preRes.metadata?.part_size || preData.part_size || 4 * 1024 * 1024));

    if (taskId) {
      const hashRes = await this._requestJson('POST', '/file/update/hash', { body: { md5, sha1, task_id: taskId } });
      if (hashRes.ok && hashRes.data?.finish === true) {
        if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
        return {
          ok: true,
          code: 'OK',
          mode: 'live_http',
          provider: 'quark',
          rapid_upload: true,
          transferMode: 'zero_disk_instant',
          localDiskPeakBytes: 0,
          fid: String(hashRes.data?.fid || preData.fid || ''),
          task_id: taskId,
          file_name: finalFileName,
          size: totalSize,
          md5,
          sha1,
        };
      }
    }

    if (!taskId || (!rawUploadUrl && !bucket)) {
      return { ok: false, code: 'UPLOAD_PRE_INCOMPLETE', mode: 'live_http', provider: 'quark', message: '夸克预上传未返回完整分片参数' };
    }

    const buildOssObjectUrl = (overrideUrl = '') => {
      if (overrideUrl) return new URL(overrideUrl);
      if (/^https?:\/\//i.test(rawUploadUrl)) {
        const parsedRaw = new URL(rawUploadUrl);
        if (/^(127\.0\.0\.1|localhost)$/i.test(parsedRaw.hostname)) return parsedRaw;
        const targetHost = bucket && !parsedRaw.hostname.startsWith(`${bucket}.`) ? `${bucket}.${parsedRaw.hostname}` : parsedRaw.hostname;
        return new URL(`https://${targetHost}/${objKey.replace(/^\/+/, '')}`);
      }
      const host = bucket && !rawUploadUrl.includes(bucket) ? `${bucket}.${rawUploadUrl}` : rawUploadUrl;
      return new URL(`https://${host}/${objKey.replace(/^\/+/, '')}`);
    };

    const resolvePartUploadUrl = (partNumber, authOverrideUrl = '') => {
      const u = buildOssObjectUrl(authOverrideUrl);
      if (!u.searchParams.has('partNumber')) u.searchParams.set('partNumber', String(partNumber));
      if (uploadId && !u.searchParams.has('uploadId')) u.searchParams.set('uploadId', uploadId);
      return u.toString();
    };

    const totalParts = Math.max(1, Math.ceil(totalSize / partSize));
    const uploadedParts = [];
    let uploadedBytes = 0;

    for (let i = 0; i < totalParts; i++) {
      const partNumber = i + 1;
      const offset = i * partSize;
      const sliceLen = Math.min(partSize, Math.max(0, totalSize - offset));
      let chunkBuf;
      try {
        const rawChunk = sliceLen > 0 ? await readChunk(offset, sliceLen) : Buffer.alloc(0);
        chunkBuf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk || []);
      } catch (err) {
        return {
          ok: false,
          code: 'STREAM_CHUNK_READ_FAILED',
          mode: 'live_http',
          provider: 'quark',
          part_number: partNumber,
          message: sanitizeDiagnosticMessage(err?.message || err || `读取夸克零落盘分片 ${partNumber} 失败`),
        };
      }

      const ossDate = new Date().toUTCString();
      const canonicalResource = `/${bucket || 'quark'}/${objKey}?partNumber=${partNumber}&uploadId=${uploadId}`;
      const authMeta = ['PUT', '', finalMime, ossDate, `x-oss-date:${ossDate}`, 'x-oss-user-agent:aliyun-sdk-js/6.6.1', canonicalResource].join('\n');

      const authRes = await this._requestJson('POST', '/file/upload/auth', {
        body: { auth_info: authInfo, auth_meta: authMeta, task_id: taskId, part_number: partNumber },
      });
      if (!authRes.ok) return authRes;

      const authKey = String(authRes.data?.auth_key || '').trim();
      const putUrl = resolvePartUploadUrl(partNumber, String(authRes.data?.upload_url || '').trim());

      let putParsed;
      try {
        const putRaw = await this.httpClient(putUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': finalMime,
            'x-oss-date': ossDate,
            'x-oss-user-agent': 'aliyun-sdk-js/6.6.1',
            ...(authKey ? { Authorization: authKey } : {}),
          },
          body: chunkBuf,
          timeoutMs: Math.max(this.timeoutMs, 120000),
        });
        putParsed = await readHttpResponse(putRaw);
      } catch (err) {
        return { ok: false, code: 'UPLOAD_PART_NETWORK_ERROR', mode: 'live_http', provider: 'quark', part_number: partNumber, message: sanitizeDiagnosticMessage(err?.message || err) };
      }
      if (!putParsed.ok) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'quark', part_number: partNumber, http_status: putParsed.status, message: `夸克零落盘分片 ${partNumber}/${totalParts} 失败 HTTP ${putParsed.status}` };
      }

      const etag = String(putParsed.etag || putParsed.json?.etag || '').replace(/^"|"$/g, '');
      uploadedParts.push({ part_number: partNumber, etag, size: chunkBuf.length });
      uploadedBytes += chunkBuf.length;
      if (onProgress) {
        onProgress({ uploadedBytes, totalBytes: totalSize, percent: totalSize > 0 ? Math.min(99, Math.round((uploadedBytes / totalSize) * 100)) : 99 });
      }
    }

    if (ossCallback && uploadId && objKey) {
      const partsXml = uploadedParts.map((pt) => `<Part><PartNumber>${pt.part_number}</PartNumber><ETag>"${pt.etag}"</ETag></Part>`).join('');
      const xmlBody = `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`;
      const contentMd5 = crypto.createHash('md5').update(xmlBody, 'utf8').digest('base64');
      const callbackB64 = Buffer.from(JSON.stringify(ossCallback), 'utf8').toString('base64');
      const ossDate = new Date().toUTCString();
      const canonicalResource = `/${bucket || 'quark'}/${objKey}?uploadId=${uploadId}`;
      const commitMeta = ['POST', contentMd5, 'application/xml', ossDate, `x-oss-callback:${callbackB64}`, `x-oss-date:${ossDate}`, 'x-oss-user-agent:aliyun-sdk-js/6.6.1', canonicalResource].join('\n');

      const commitAuth = await this._requestJson('POST', '/file/upload/auth', {
        body: { auth_info: authInfo, auth_meta: commitMeta, task_id: taskId },
      });
      if (!commitAuth.ok) return commitAuth;

      const commitUrlObj = buildOssObjectUrl(String(commitAuth.data?.upload_url || '').trim());
      commitUrlObj.searchParams.set('uploadId', uploadId);
      const commitKey = String(commitAuth.data?.auth_key || '').trim();
      const commitRaw = await this.httpClient(commitUrlObj.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/xml',
          'Content-MD5': contentMd5,
          'x-oss-callback': callbackB64,
          'x-oss-date': ossDate,
          'x-oss-user-agent': 'aliyun-sdk-js/6.6.1',
          ...(commitKey ? { Authorization: commitKey } : {}),
        },
        body: xmlBody,
        timeoutMs: Math.max(this.timeoutMs, 120000),
      });
      const commitParsed = await readHttpResponse(commitRaw);
      if (!commitParsed.ok) {
        return { ok: false, code: 'UPLOAD_COMMIT_FAILED', mode: 'live_http', provider: 'quark', http_status: commitParsed.status, message: `夸克分片合并失败 HTTP ${commitParsed.status}` };
      }
    }

    const finishRes = await this._requestJson('POST', '/file/upload/finish', {
      body: { obj_key: objKey, task_id: taskId, md5, sha1, parts: uploadedParts },
    });
    if (!finishRes.ok) return finishRes;
    if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'quark',
      rapid_upload: false,
      transferMode: 'zero_disk_stream',
      localDiskPeakBytes: 0,
      fid: String(finishRes.data?.fid || preData.fid || ''),
      task_id: taskId,
      file_name: finalFileName,
      size: totalSize,
      md5,
      sha1,
      parts_count: uploadedParts.length,
    };
  }

  /** 递归列出已转存目录或文件清单（展开深层子目录、自动排除广告文件并防误杀兜底、汇总总字节） */
  async listSavedFiles({ pdirFid = '0', savedFids = [], cleanAds = true, maxDepth = 8 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const allNonDangerFiles = [];
    const filteredFiles = [];
    const allowedSet = Array.isArray(savedFids) && savedFids.length > 0 ? new Set(savedFids.map(String)) : null;

    const walk = async (dirFid, prefix, depth, filterSet) => {
      if (depth > maxDepth) return { ok: true };
      let page = 1;
      while (page <= 10) {
        const listed = await this.listDir({ pdirFid: dirFid, page, size: 100 });
        if (!listed.ok) return listed;
        for (const f of listed.files || []) {
          if (filterSet && !filterSet.has(String(f.fid))) continue;
          const relPath = prefix ? `${prefix}/${f.file_name}` : f.file_name;
          if (f.dir) {
            const sub = await walk(f.fid, relPath, depth + 1, null);
            if (!sub.ok) return sub;
          } else {
            const ext = path.extname(String(f.file_name || '')).toLowerCase();
            const isDanger =
              PURE_AD_SHORTCUT_EXTS.has(ext) ||
              (SOFTWARE_PACKAGE_EXTS.has(ext) && isCloudAdFileName(f.file_name));
            const item = {
              fid: String(f.fid),
              file_name: String(f.file_name),
              relPath,
              size: Number(f.size || 0),
              pdir_fid: String(f.pdir_fid || dirFid),
            };
            if (!isDanger) allNonDangerFiles.push(item);
            if (cleanAds && isCloudAdFileName(f.file_name)) continue;
            filteredFiles.push(item);
          }
        }
        if ((listed.files || []).length < 100) break;
        page += 1;
      }
      return { ok: true };
    };

    let walked = await walk(String(pdirFid || '0'), '', 0, allowedSet);
    if (!walked.ok) return walked;
    // 若严格按 savedFids 过滤未命中任何文件，回退扫描该独占临时目录全部文件
    if (filteredFiles.length === 0 && allNonDangerFiles.length === 0 && allowedSet) {
      walked = await walk(String(pdirFid || '0'), '', 0, null);
      if (!walked.ok) return walked;
    }

    const adFilterRelaxed = Boolean(cleanAds && filteredFiles.length === 0 && allNonDangerFiles.length > 0);
    const files = adFilterRelaxed ? allNonDangerFiles : filteredFiles;
    const totalBytes = files.reduce((sum, f) => sum + Number(f.size || 0), 0);
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'quark',
      files,
      totalBytes,
      ...(adFilterRelaxed ? { adFilterRelaxed: true } : {}),
    };
  }

  /** 调用夸克 /file/download 获取带最新 Set-Cookie（含 __puus）与一致桌面客户端 UA 鉴权的真实直链 */
  async getDownloadUrl(fid, { userAgent = '', retryAttempt = 0, refreshSession = false } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('quark');
    const targetFid = typeof fid === 'object' && fid !== null ? String(fid.fid || fid.file_id || '').trim() : String(fid || '').trim();
    if (!targetFid) {
      return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'quark', message: 'fid 不能为空' };
    }
    const effectiveUa =
      String(userAgent || '').trim() ||
      (retryAttempt === 0
        ? QUARK_CLIENT_DOWNLOAD_UA
        : retryAttempt === 1
          ? QUARK_ALT_CLIENT_DOWNLOAD_UA
          : DEFAULT_BROWSER_UA);

    // 412 重试时顺带触发一次轻探活，吸收服务端最新下发的 Set-Cookie
    if (refreshSession || retryAttempt > 0) {
      await this._requestJson('GET', '/config', {
        headers: { 'User-Agent': effectiveUa },
      }).catch(() => {});
    }

    const res = await this._requestJson('POST', '/file/download', {
      query: { pr: 'ucpro', fr: 'pc' },
      headers: {
        'User-Agent': effectiveUa,
        Referer: 'https://pan.quark.cn/',
        Origin: 'https://pan.quark.cn',
      },
      body: { fids: [targetFid] },
    });
    if (!res.ok) {
      if (/download\s*file\s*size\s*limit|size\s*limit/i.test(String(res.message || ''))) {
        return {
          ...res,
          code: 'QUARK_DOWNLOAD_SIZE_LIMIT',
          message: '夸克官方对当前超大单文件直链导出有体积限制，建议缩小单文件体积、使用「选文件」勾选子文件或仅做夸克同盘转存',
        };
      }
      return res;
    }
    const list = Array.isArray(res.data) ? res.data : Array.isArray(res.data?.list) ? res.data.list : res.data?.download_url ? [res.data] : [];
    const entry = list.find((item) => item && (item.download_url || item.url)) || list[0];
    const downloadUrl = String(entry?.download_url || entry?.url || '').trim();
    if (!downloadUrl) {
      return { ok: false, code: 'QUARK_DOWNLOAD_URL_MISSING', mode: 'live_http', provider: 'quark', message: '夸克未返回有效文件下载直链' };
    }
    // 严格合并 /file/download HTTP 响应返回的 Set-Cookie（含夸克临时下载签名 __puus），避免下载返回 412
    const mergedCookie = mergeCookieString(this._resolveCookie(), res.setCookiePairs || {});
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'quark',
      fid: targetFid,
      file_name: String(entry?.file_name || ''),
      size: Number(entry?.size || 0),
      download_url: downloadUrl,
      headers: {
        Cookie: mergedCookie,
        Referer: 'https://pan.quark.cn/',
        Origin: 'https://pan.quark.cn',
        'User-Agent': effectiveUa,
      },
    };
  }

  /** 将夸克云端文件流式下载到本地并实时回调字节进度与速率（支持 412 自动刷新 Cookie + 切换官方 UA 重试） */
  async downloadFileToLocal(fid, localPath, onProgress = null, opts = {}) {
    const uaAttempts = [QUARK_CLIENT_DOWNLOAD_UA, QUARK_ALT_CLIENT_DOWNLOAD_UA];
    let lastRes = null;
    for (let attempt = 0; attempt < uaAttempts.length; attempt++) {
      const dlInfo = await this.getDownloadUrl(fid, {
        userAgent: uaAttempts[attempt],
        retryAttempt: attempt,
        refreshSession: attempt > 0,
      });
      if (!dlInfo.ok) return dlInfo;
      const dlRes = await streamDownloadToLocal({
        url: dlInfo.download_url,
        localPath,
        headers: dlInfo.headers,
        httpClient: this.httpClient,
        timeoutMs: Math.max(this.timeoutMs, Number(opts.timeoutMs || 300000)),
        onProgress,
        signal: opts.signal || null,
        provider: 'quark',
      });
      if (dlRes.ok) return dlRes;
      lastRes = dlRes;
      // 命中 HTTP 412（前置条件/临时签名 Cookie 失效）或 403 时，刷新 Cookie 并切换官方客户端 UA 自动重试一次
      if ((dlRes.http_status === 412 || dlRes.http_status === 403) && attempt + 1 < uaAttempts.length) {
        const retryWait = opts.retryDelayMs !== undefined ? Math.max(0, Number(opts.retryDelayMs)) : 600;
        if (retryWait > 0) await delay(retryWait);
        continue;
      }
      return dlRes;
    }
    return lastRes || { ok: false, code: 'DOWNLOAD_HTTP_ERROR', provider: 'quark', message: '夸克文件直链下载失败' };
  }
}
