/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【UC 网盘纯 HTTP 适配器 (server/cloud/uc.mjs)】
 * 协议参考 MIT 开源项目 ucmao/pan-relay（详见 NOTICE.md），纯 Node >=22.13 原生 fetch 实现。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
  PURE_AD_SHORTCUT_EXTS,
  cleanResourceTitle,
  computeFileHashes,
  delay,
  doesCloudEntryMatchSourceNames,
  guessMimeType,
  isCloudAdFileName,
  readFileSlice,
  readHttpResponse,
  sanitizeDiagnosticMessage,
  streamDownloadToLocal,
  trimTrailingSlash,
  unconfiguredResult,
} from './base.mjs';

export const UC_DEFAULT_BASE_URL = 'https://pc-api.uc.cn/1/clouddrive';
export const UC_CLIENT_DOWNLOAD_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';

export function parseUcShareUrl(shareUrl) {
  const raw = String(shareUrl || '').trim();
  const m = /(?:drive|fast)\.uc\.cn\/s\/([A-Za-z0-9_-]{6,64})/i.exec(raw);
  if (!m) return { ok: false, pwdId: '', passcode: '' };
  const pwdMatch = /[?&]pwd=([A-Za-z0-9]{4,8})/i.exec(raw);
  return { ok: true, pwdId: m[1], passcode: pwdMatch ? pwdMatch[1] : '' };
}

export class UcPanHttpProvider extends BaseNetdiskProvider {
  constructor({
    cookie = '',
    getCookie = null,
    baseUrl = UC_DEFAULT_BASE_URL,
    httpClient = null,
    pollIntervalMs = 300,
    maxPollAttempts = 120,
    timeoutMs = 15000,
    onCredentialRotated = null,
  } = {}) {
    super({ provider: 'uc', httpClient, timeoutMs, onCredentialRotated });
    this._staticCookie = String(cookie || '').trim();
    this._getCookie = typeof getCookie === 'function' ? getCookie : null;
    this.baseUrl = trimTrailingSlash(baseUrl || UC_DEFAULT_BASE_URL);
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
    if (this._staticCookie) return this._staticCookie;
    if (this._getCookie) {
      const raw = this._getCookie();
      if (raw && typeof raw === 'object') return String(raw.cookie || raw.uc_cookie || '').trim();
      return String(raw || '').trim();
    }
    return '';
  }

  hasCredential() {
    return Boolean(this._resolveCookie());
  }

  _buildUrl(endpointPath, query = {}) {
    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const url = new URL(`${this.baseUrl}${cleanPath}`);
    url.searchParams.set('pr', 'UCBrowser');
    url.searchParams.set('fr', 'pc');
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async _requestJson(method, endpointPath, { query = {}, body = null, headers = {}, timeoutMs } = {}) {
    const cookie = this._resolveCookie();
    if (!cookie) return unconfiguredResult('uc', '未配置 UC 网盘 Cookie');
    const url = this._buildUrl(endpointPath, query);
    const reqHeaders = {
      Accept: 'application/json, text/plain, */*',
      Referer: 'https://drive.uc.cn/',
      Origin: 'https://drive.uc.cn',
      'User-Agent': DEFAULT_BROWSER_UA,
      Cookie: cookie,
      ...headers,
    };
    let reqBody;
    if (body !== null && body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json;charset=UTF-8';
      reqBody = typeof body === 'string' ? body : JSON.stringify(body);
    }

    try {
      const raw = await this.httpClient(url, { method, headers: reqHeaders, body: reqBody, timeoutMs: timeoutMs || this.timeoutMs });
      const parsed = await readHttpResponse(raw);
      const payload = parsed.json;
      if (parsed.status === 401 || parsed.status === 403) {
        return { ok: false, code: 'AUTH_EXPIRED', mode: 'live_http', provider: 'uc', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.message || `UC 鉴权失败 HTTP ${parsed.status}`) };
      }
      if (parsed.status === 429) {
        return { ok: false, code: 'RATE_LIMITED', mode: 'live_http', provider: 'uc', http_status: 429, message: 'UC 触发频控 HTTP 429' };
      }
      if (!parsed.ok || !payload || typeof payload !== 'object') {
        const rawMsg = String(payload?.message || parsed.text || '');
        if (/not\s+real\s+name/i.test(rawMsg)) {
          return {
            ok: false,
            code: 'UC_REAL_NAME_REQUIRED',
            mode: 'live_http',
            provider: 'uc',
            http_status: parsed.status,
            message: '该 UC 网盘账号尚未完成实名认证，UC 官方禁止创建公开分享链（请在 UC 网盘 App/官网完成实名认证后重试）',
          };
        }
        return { ok: false, code: 'UPSTREAM_ERROR', mode: 'live_http', provider: 'uc', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.message || `UC 返回异常 HTTP ${parsed.status}`) };
      }
      const bizCode = Number(payload.code ?? 0);
      if (bizCode !== 0) {
        const rawMsg = String(payload.message || '');
        if (/not\s+real\s+name/i.test(rawMsg)) {
          return {
            ok: false,
            code: 'UC_REAL_NAME_REQUIRED',
            mode: 'live_http',
            provider: 'uc',
            api_code: bizCode,
            http_status: parsed.status,
            message: '该 UC 网盘账号尚未完成实名认证，UC 官方禁止创建公开分享链（请在 UC 网盘 App/官网完成实名认证后重试）',
          };
        }
        const isAuth = bizCode === 31001 || bizCode === 41001 || /login|auth|cookie/i.test(rawMsg);
        return { ok: false, code: isAuth ? 'AUTH_EXPIRED' : 'UC_API_ERROR', mode: 'live_http', provider: 'uc', api_code: bizCode, http_status: parsed.status, message: sanitizeDiagnosticMessage(payload.message || `UC 错误 code=${bizCode}`) };
      }
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', http_status: parsed.status, data: payload.data ?? {}, metadata: payload.metadata ?? {} };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'uc', message: sanitizeDiagnosticMessage(err?.message || err) };
    }
  }

  async checkAuthAndQuota() {
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const memRes = await this._requestJson('GET', '/member', { query: { fetch_subscribe: 'true', _ch: 'home', fetch_identity: 'true' } });
    if (!memRes.ok) return memRes;
    const mem = memRes.data || {};
    const totalBytes = Number(mem.total_capacity ?? mem.total_size ?? 0);
    const usedBytes = Number(mem.use_capacity ?? mem.used_size ?? 0);
    const freeBytes = Math.max(0, totalBytes - usedBytes);
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', authenticated: true, total_capacity: totalBytes, use_capacity: usedBytes, free_capacity: freeBytes, total: totalBytes, used: usedBytes, free: freeBytes };
  }

  async listDir({ pdirFid = '0', page = 1, size = 50, sort = 'file_type:asc,updated_at:desc' } = {}) {
    const res = await this._requestJson('GET', '/file/sort', {
      query: { pdir_fid: String(pdirFid || '0'), _page: Math.max(1, Number(page || 1)), _size: Math.max(1, Math.min(200, Number(size || 50))), _fetch_total: 1, _fetch_sub_dirs: 0, _sort: sort },
    });
    if (!res.ok) return res;
    const files = Array.isArray(res.data?.list) ? res.data.list : [];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'uc',
      pdir_fid: String(pdirFid || '0'),
      files: files.map((f) => ({
        fid: String(f.fid || ''),
        file_name: String(f.file_name || ''),
        pdir_fid: String(f.pdir_fid || pdirFid || '0'),
        dir: Boolean(f.dir || f.file_type === 0),
        size: Number(f.size || 0),
        category: Number(f.category || 0),
        backup_source: Boolean(f.backup_source),
        dir_init_lock: Boolean(f.dir_init_lock),
        updated_at: Number(f.updated_at || f.update_time || f.l_updated_at || 0),
        created_at: Number(f.created_at || f.create_time || f.l_created_at || 0),
      })),
      total: Number(res.metadata?._total ?? files.length),
    };
  }

  /** UC 原生全盘极速搜索：GET /1/clouddrive/file/search */
  async searchFiles({ query = '', page = 1, limit = 100, sort = 'file_type:asc,updated_at:desc' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const keyword = String(query || '').trim();
    if (!keyword) {
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', query: '', files: [], total: 0 };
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
    const files = list.map((f) => ({
      fid: String(f.fid || ''),
      file_name: String(f.file_name || '').replace(/<\/?(?:em|hl)>/gi, ''),
      pdir_fid: String(f.pdir_fid ?? '0'),
      path: String(f.path || f.file_path || ''),
      parent_path: String(f.parent_path || ''),
      dir: Boolean(f.dir || f.file_type === 0),
      size: Number(f.size || 0),
      format_type: String(f.format_type || ''),
      category: Number(f.category || 0),
      backup_source: Boolean(f.backup_source),
      dir_init_lock: Boolean(f.dir_init_lock),
      updated_at: Number(f.updated_at || 0),
    }));
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'uc',
      query: keyword,
      files,
      total: Number(res.metadata?._total ?? files.length),
    };
  }

  async pollTask(taskId, { maxAttempts = this.maxPollAttempts, intervalMs = this.pollIntervalMs } = {}) {
    const tid = String(taskId || '').trim();
    if (!tid) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'uc', message: 'task_id 不能为空' };
    for (let retryIndex = 0; retryIndex < maxAttempts; retryIndex++) {
      const res = await this._requestJson('GET', '/task', { query: { task_id: tid, retry_index: retryIndex } });
      if (!res.ok) return res;
      const td = res.data || {};
      const status = Number(td.status ?? (td.finish ? 2 : 0));
      if (status === 2 || td.finish === true) return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', task_id: tid, attempts: retryIndex + 1, data: td };
      if (status === 3 || status < 0) return { ok: false, code: 'UC_TASK_FAILED', mode: 'live_http', provider: 'uc', task_id: tid, message: sanitizeDiagnosticMessage(td.message || `UC 任务失败`) };
      if (retryIndex + 1 < maxAttempts) {
        const stepMs = intervalMs > 0 && retryIndex >= 10 ? Math.max(intervalMs, 1000) : intervalMs;
        if (stepMs > 0) await delay(stepMs);
      }
    }
    return { ok: false, code: 'TASK_TIMEOUT', mode: 'live_http', provider: 'uc', task_id: tid, message: `UC 异步任务超时（已轮询 ${maxAttempts} 次）` };
  }

  async ensureDir({ pdirFid = '0', dirName } = {}) {
    const safeRaw = String(dirName || '').trim();
    if (!safeRaw) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'uc', message: 'dirName 不能为空' };
    const segments = safeRaw.split('/').map((s) => s.trim()).filter(Boolean);
    let currentPid = String(pdirFid || '0');
    let last = null;
    for (const seg of segments) {
      const listed = await this.listDir({ pdirFid: currentPid, page: 1, size: 200 });
      if (!listed.ok) return listed;
      const found = listed.files.find((f) => f.dir && f.file_name === seg);
      if (found) {
        currentPid = found.fid;
        last = { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', fid: found.fid, file_name: seg, created: false };
      } else {
        const created = await this._requestJson('POST', '/file', { body: { pdir_fid: currentPid, file_name: seg, dir_path: '', dir_init_lock: false } });
        if (!created.ok) return created;
        currentPid = String(created.data?.fid || '');
        last = { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', fid: currentPid, file_name: seg, created: true };
      }
    }
    return last;
  }

  async deleteFiles({ fids = [], fileIds = [] } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const rawList = Array.isArray(fids) && fids.length > 0 ? fids : fileIds;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', deleted_fids: [], skipped: true };
    const res = await this._requestJson('POST', '/file/delete', { body: { action_type: 2, filelist: list, exclude_fids: [] } });
    if (!res.ok) return res;
    if (res.data?.task_id && !res.data?.finish) {
      const polled = await this.pollTask(res.data.task_id);
      if (!polled.ok) return polled;
    }
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', deleted_fids: list, task_id: String(res.data?.task_id || '') };
  }

  async renameFile({ fid, fileId, fileName } = {}) {
    const safeFid = String(fid || fileId || '').trim();
    const safeName = String(fileName || '').trim();
    if (!safeFid || !safeName) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'uc', message: 'fid 与 fileName 不能为空' };
    const res = await this._requestJson('POST', '/file/rename', { body: { fid: safeFid, file_name: safeName } });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', fid: safeFid, file_name: safeName };
  }

  async moveFiles({ fids = [], fileIds = [], toPdirFid = '0', targetDirId = '' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const rawList = Array.isArray(fids) && fids.length > 0 ? fids : fileIds;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', moved_fids: [], skipped: true };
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
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', moved_fids: list, to_pdir_fid: destFid, task_id: taskId };
  }

  async transferShareUrl({ shareUrl, passcode = '', toPdirFid = '0', cleanAds = true, autoRename = false, selectedFids = [] } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const parsed = parseUcShareUrl(shareUrl);
    if (!parsed.ok) return { ok: false, code: 'INVALID_SHARE_URL', mode: 'live_http', provider: 'uc', message: '无效的 UC 网盘分享链接' };

    const effectivePasscode = String(passcode || parsed.passcode || '').trim();
    const tokenRes = await this._requestJson('POST', '/share/sharepage/token', { body: { pwd_id: parsed.pwdId, passcode: effectivePasscode } });
    if (!tokenRes.ok) return tokenRes;
    const normalizedStoken = String(tokenRes.data?.stoken || '').trim().replace(/ /g, '+');
    if (!normalizedStoken) return { ok: false, code: 'UC_STOKEN_MISSING', mode: 'live_http', provider: 'uc', message: 'UC 分享校验未返回 stoken' };

    const detailRes = await this._requestJson('GET', '/share/sharepage/v2/detail', {
      query: { pwd_id: parsed.pwdId, stoken: normalizedStoken, pdir_fid: '0', force: 0, _page: 1, _size: 100, _fetch_banner: 0, _fetch_share: 1, _fetch_total: 1, _sort: 'file_type:asc,updated_at:desc' },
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
    if (fidList.length === 0) return { ok: false, code: 'EMPTY_SHARE', mode: 'live_http', provider: 'uc', message: 'UC 分享列表为空或所选文件不存在' };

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
      body: { fid_list: fidList, fid_token_list: fidTokenList, to_pdir_fid: targetPdirFid, pwd_id: parsed.pwdId, stoken: normalizedStoken, pdir_fid: '0', scene: 'link' },
    });
    if (!saveRes.ok) return saveRes;

    const taskId = String(saveRes.data?.task_id || '').trim();
    let taskData = saveRes.data || {};
    if (taskId && !saveRes.data?.finish) {
      const polled = await this.pollTask(taskId);
      if (!polled.ok) return polled;
      taskData = polled.data || {};
    }

    let savedTopFids = (
      Array.isArray(taskData?.save_as?.save_as_top_fids)
        ? taskData.save_as.save_as_top_fids.map(String)
        : Array.isArray(taskData?.affected_replace_fids)
          ? taskData.affected_replace_fids.map(String)
          : []
    ).filter((fid) => fid && !sourceFidSet.has(fid));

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
        code: 'UC_SAVE_FID_UNRESOLVED',
        mode: 'live_http',
        provider: 'uc',
        pwd_id: parsed.pwdId,
        to_pdir_fid: targetPdirFid,
        task_id: taskId,
        message: 'UC 转存未返回新文件 fid 且无法在目标目录唯一确认归属，已拒绝跨任务盲选目录文件建链',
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
          if (fid && topSet.has(fid)) matchedTopEntries.push(f);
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
          if (topEntry.dir) await scanSubtree(fid, 1);
        }
      } else if (shareFiles.some((sf) => Boolean(sf.dir))) {
        for (const topFid of savedTopFids) {
          await scanSubtree(topFid, 1);
        }
      }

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
      provider: 'uc',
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
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const rawList = Array.isArray(fids) && fids.length > 0 ? fids : fileIds;
    const fidList = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (fidList.length === 0) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'uc', message: 'fids 不能为空' };
    const cleanPass = String(passcode || '').trim();
    const shareRes = await this._requestJson('POST', '/share', {
      body: { fid_list: fidList, title: String(title || '').trim(), url_type: cleanPass ? 2 : 1, expired_type: Number(expiredType || 1), ...(cleanPass ? { passcode: cleanPass } : {}) },
    });
    if (!shareRes.ok) return shareRes;
    let shareId = String(shareRes.data?.share_id || '').trim();
    if (!shareId && shareRes.data?.task_id) {
      const polled = await this.pollTask(shareRes.data.task_id);
      if (!polled.ok) return polled;
      shareId = String(polled.data?.share_id || '').trim();
    }
    if (!shareId) return { ok: false, code: 'UC_SHARE_ID_MISSING', mode: 'live_http', provider: 'uc', message: 'UC 未返回 share_id' };
    const pwdRes = await this._requestJson('POST', '/share/password', { body: { share_id: shareId } });
    if (!pwdRes.ok) return pwdRes;
    const d = pwdRes.data || {};
    const shareUrl = String(d.share_url || (d.pwd_id ? `https://drive.uc.cn/s/${d.pwd_id}` : '')).trim();
    if (!shareUrl) return { ok: false, code: 'UC_SHARE_URL_MISSING', mode: 'live_http', provider: 'uc', message: 'UC 未返回有效 share_url' };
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
      provider: 'uc',
      share_id: shareId,
      pwd_id: String(d.pwd_id || ''),
      share_url: shareUrl,
      passcode: String(d.passcode ?? cleanPass ?? ''),
      clipboard_token: clipboardToken,
      title: String(d.title || title || ''),
    };
  }

  async uploadLocalFile({ localPath, toPdirFid = '0', fileName = '', mimeType = '', onProgress = null } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const targetPath = String(localPath || '').trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, code: 'FILE_NOT_FOUND', mode: 'live_http', provider: 'uc', message: `待上传本地文件不存在: ${targetPath}` };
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
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', rapid_upload: true, fid: String(preData.fid || ''), task_id: String(preData.task_id || ''), file_name: finalFileName, size, md5, sha1 };
    }

    const taskId = String(preData.task_id || '').trim();
    const uploadId = String(preData.upload_id || '').trim();
    const objKey = String(preData.obj_key || '').trim();
    const authInfo = String(preData.auth_info || '');
    const bucket = String(preData.bucket || '');
    const rawUploadUrl = String(preData.upload_url || '').trim();
    const ossCallback = preData.callback || null;
    const partSize = Math.max(64 * 1024, Number(preRes.metadata?.part_size || preData.part_size || 4 * 1024 * 1024));

    if (taskId) {
      const hashRes = await this._requestJson('POST', '/file/update/hash', { body: { md5, sha1, task_id: taskId } });
      if (hashRes.ok && hashRes.data?.finish === true) {
        if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
        return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', rapid_upload: true, fid: String(hashRes.data?.fid || preData.fid || ''), task_id: taskId, file_name: finalFileName, size, md5, sha1 };
      }
    }

    if (!taskId || (!rawUploadUrl && !bucket)) {
      return { ok: false, code: 'UPLOAD_PRE_INCOMPLETE', mode: 'live_http', provider: 'uc', message: 'UC 预上传未返回完整分片参数' };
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

    const totalParts = Math.max(1, Math.ceil(size / partSize));
    const uploadedParts = [];
    let uploadedBytes = 0;

    for (let i = 0; i < totalParts; i++) {
      const partNumber = i + 1;
      const offset = i * partSize;
      const sliceLen = Math.min(partSize, Math.max(0, size - offset));
      const chunkBuf = sliceLen > 0 ? readFileSlice(targetPath, offset, sliceLen) : Buffer.alloc(0);
      const ossDate = new Date().toUTCString();
      const canonicalResource = `/${bucket || 'uc'}/${objKey}?partNumber=${partNumber}&uploadId=${uploadId}`;
      const authMeta = ['PUT', '', finalMime, ossDate, `x-oss-date:${ossDate}`, 'x-oss-user-agent:aliyun-sdk-js/6.6.1', canonicalResource].join('\n');

      const authRes = await this._requestJson('POST', '/file/upload/auth', {
        body: { auth_info: authInfo, auth_meta: authMeta, task_id: taskId, part_number: partNumber },
      });
      if (!authRes.ok) return authRes;

      const u = buildOssObjectUrl(String(authRes.data?.upload_url || '').trim());
      if (!u.searchParams.has('partNumber')) u.searchParams.set('partNumber', String(partNumber));
      if (uploadId && !u.searchParams.has('uploadId')) u.searchParams.set('uploadId', uploadId);
      const authKey = String(authRes.data?.auth_key || '').trim();

      const putRaw = await this.httpClient(u.toString(), {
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
      const putParsed = await readHttpResponse(putRaw);
      if (!putParsed.ok) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'uc', part_number: partNumber, http_status: putParsed.status, message: `UC 分片 ${partNumber}/${totalParts} 上传失败 HTTP ${putParsed.status}` };
      }
      const etag = String(putParsed.etag || putParsed.json?.etag || '').replace(/^"|"$/g, '');
      uploadedParts.push({ part_number: partNumber, etag, size: chunkBuf.length });
      uploadedBytes += chunkBuf.length;
      if (onProgress) onProgress({ uploadedBytes, totalBytes: size, percent: size > 0 ? Math.min(99, Math.round((uploadedBytes / size) * 100)) : 99 });
    }

    if (ossCallback && uploadId && objKey) {
      const partsXml = uploadedParts.map((pt) => `<Part><PartNumber>${pt.part_number}</PartNumber><ETag>"${pt.etag}"</ETag></Part>`).join('');
      const xmlBody = `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`;
      const contentMd5 = crypto.createHash('md5').update(xmlBody, 'utf8').digest('base64');
      const callbackB64 = Buffer.from(JSON.stringify(ossCallback), 'utf8').toString('base64');
      const ossDate = new Date().toUTCString();
      const canonicalResource = `/${bucket || 'uc'}/${objKey}?uploadId=${uploadId}`;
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
        return { ok: false, code: 'UPLOAD_COMMIT_FAILED', mode: 'live_http', provider: 'uc', http_status: commitParsed.status, message: `UC 分片合并失败 HTTP ${commitParsed.status}` };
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
      provider: 'uc',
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

  /** UC 零落盘纯内存分片直传（与夸克同系协议，含秒传探测 + OSS 滑动分片 + XML 合并） */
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
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const finalFileName = String(fileName || '').trim();
    if (!finalFileName || !md5 || !sha1 || typeof readChunk !== 'function') {
      return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'uc', message: 'UC 零落盘上传缺少 fileName/md5/sha1 或 readChunk' };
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
        provider: 'uc',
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
          provider: 'uc',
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
      return { ok: false, code: 'UPLOAD_PRE_INCOMPLETE', mode: 'live_http', provider: 'uc', message: 'UC 预上传未返回完整分片参数' };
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
          provider: 'uc',
          part_number: partNumber,
          message: sanitizeDiagnosticMessage(err?.message || err || `读取 UC 零落盘分片 ${partNumber} 失败`),
        };
      }

      const ossDate = new Date().toUTCString();
      const canonicalResource = `/${bucket || 'uc'}/${objKey}?partNumber=${partNumber}&uploadId=${uploadId}`;
      const authMeta = ['PUT', '', finalMime, ossDate, `x-oss-date:${ossDate}`, 'x-oss-user-agent:aliyun-sdk-js/6.6.1', canonicalResource].join('\n');

      const authRes = await this._requestJson('POST', '/file/upload/auth', {
        body: { auth_info: authInfo, auth_meta: authMeta, task_id: taskId, part_number: partNumber },
      });
      if (!authRes.ok) return authRes;

      const u = buildOssObjectUrl(String(authRes.data?.upload_url || '').trim());
      if (!u.searchParams.has('partNumber')) u.searchParams.set('partNumber', String(partNumber));
      if (uploadId && !u.searchParams.has('uploadId')) u.searchParams.set('uploadId', uploadId);
      const authKey = String(authRes.data?.auth_key || '').trim();

      const putRaw = await this.httpClient(u.toString(), {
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
      const putParsed = await readHttpResponse(putRaw);
      if (!putParsed.ok) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'uc', part_number: partNumber, http_status: putParsed.status, message: `UC 零落盘分片 ${partNumber}/${totalParts} 上传失败 HTTP ${putParsed.status}` };
      }
      const etag = String(putParsed.etag || putParsed.json?.etag || '').replace(/^"|"$/g, '');
      uploadedParts.push({ part_number: partNumber, etag, size: chunkBuf.length });
      uploadedBytes += chunkBuf.length;
      if (onProgress) onProgress({ uploadedBytes, totalBytes: totalSize, percent: totalSize > 0 ? Math.min(99, Math.round((uploadedBytes / totalSize) * 100)) : 99 });
    }

    if (ossCallback && uploadId && objKey) {
      const partsXml = uploadedParts.map((pt) => `<Part><PartNumber>${pt.part_number}</PartNumber><ETag>"${pt.etag}"</ETag></Part>`).join('');
      const xmlBody = `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`;
      const contentMd5 = crypto.createHash('md5').update(xmlBody, 'utf8').digest('base64');
      const callbackB64 = Buffer.from(JSON.stringify(ossCallback), 'utf8').toString('base64');
      const ossDate = new Date().toUTCString();
      const canonicalResource = `/${bucket || 'uc'}/${objKey}?uploadId=${uploadId}`;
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
        return { ok: false, code: 'UPLOAD_COMMIT_FAILED', mode: 'live_http', provider: 'uc', http_status: commitParsed.status, message: `UC 分片合并失败 HTTP ${commitParsed.status}` };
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
      provider: 'uc',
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

  async listSavedFiles({ pdirFid = '0', savedFids = [], cleanAds = true, maxDepth = 4 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const files = [];
    const allowedSet = Array.isArray(savedFids) && savedFids.length > 0 ? new Set(savedFids.map(String)) : null;

    const walk = async (dirFid, prefix, depth, filterSet) => {
      if (depth > maxDepth) return { ok: true };
      let page = 1;
      while (page <= 10) {
        const listed = await this.listDir({ pdirFid: dirFid, page, size: 100 });
        if (!listed.ok) return listed;
        for (const f of listed.files || []) {
          if (filterSet && !filterSet.has(String(f.fid))) continue;
          if (cleanAds && !f.dir && isCloudAdFileName(f.file_name)) continue;
          const relPath = prefix ? `${prefix}/${f.file_name}` : f.file_name;
          if (f.dir) {
            const sub = await walk(f.fid, relPath, depth + 1, null);
            if (!sub.ok) return sub;
          } else {
            files.push({ fid: String(f.fid), file_name: String(f.file_name), relPath, size: Number(f.size || 0), pdir_fid: String(f.pdir_fid || dirFid) });
          }
        }
        if ((listed.files || []).length < 100) break;
        page += 1;
      }
      return { ok: true };
    };

    const walked = await walk(String(pdirFid || '0'), '', 0, allowedSet);
    if (!walked.ok) return walked;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', files, totalBytes: files.reduce((s, f) => s + Number(f.size || 0), 0) };
  }

  async getDownloadUrl(fid) {
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const targetFid = typeof fid === 'object' && fid !== null ? String(fid.fid || fid.file_id || '').trim() : String(fid || '').trim();
    if (!targetFid) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'uc', message: 'fid 不能为空' };
    const res = await this._requestJson('POST', '/file/download', {
      query: { pr: 'UCBrowser', fr: 'pc' },
      headers: { 'User-Agent': UC_CLIENT_DOWNLOAD_UA },
      body: { fids: [targetFid] },
    });
    if (!res.ok) {
      if (/download\s*file\s*size\s*limit|size\s*limit/i.test(String(res.message || ''))) {
        return {
          ...res,
          code: 'UC_DOWNLOAD_SIZE_LIMIT',
          message: 'UC 官方对当前超大单文件直链导出有体积限制，建议缩小单文件体积、使用「选文件」勾选子文件或仅做 UC 同盘转存',
        };
      }
      return res;
    }
    const list = Array.isArray(res.data) ? res.data : Array.isArray(res.data?.list) ? res.data.list : res.data?.download_url ? [res.data] : [];
    const entry = list.find((item) => item && (item.download_url || item.url)) || list[0];
    const downloadUrl = String(entry?.download_url || entry?.url || '').trim();
    if (!downloadUrl) return { ok: false, code: 'UC_DOWNLOAD_URL_MISSING', mode: 'live_http', provider: 'uc', message: 'UC 网盘未返回有效文件下载直链' };
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'uc',
      fid: targetFid,
      file_name: String(entry?.file_name || ''),
      size: Number(entry?.size || 0),
      download_url: downloadUrl,
      headers: {
        Cookie: this._resolveCookie(),
        Referer: 'https://drive.uc.cn/',
        Origin: 'https://drive.uc.cn',
        'User-Agent': UC_CLIENT_DOWNLOAD_UA,
      },
    };
  }

  async downloadFileToLocal(fid, localPath, onProgress = null, opts = {}) {
    const dlInfo = await this.getDownloadUrl(fid);
    if (!dlInfo.ok) return dlInfo;
    return streamDownloadToLocal({
      url: dlInfo.download_url,
      localPath,
      headers: dlInfo.headers,
      httpClient: this.httpClient,
      timeoutMs: Math.max(this.timeoutMs, Number(opts.timeoutMs || 300000)),
      onProgress,
      signal: opts.signal || null,
      provider: 'uc',
    });
  }
}
