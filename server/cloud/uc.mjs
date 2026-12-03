/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【UC 网盘纯 HTTP 适配器 (server/cloud/uc.mjs)】
 * 协议参考 MIT 开源项目 ucmao/pan-relay（详见 NOTICE.md），纯 Node >=22.13 原生 fetch 实现。
 */
import path from 'node:path';
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
  cleanResourceTitle,
  delay,
  isCloudAdFileName,
  readHttpResponse,
  sanitizeDiagnosticMessage,
  trimTrailingSlash,
  unconfiguredResult,
} from './base.mjs';

export const UC_DEFAULT_BASE_URL = 'https://pc-api.uc.cn/1/clouddrive';

export function parseUcShareUrl(shareUrl) {
  const raw = String(shareUrl || '').trim();
  const m = /drive\.uc\.cn\/s\/([A-Za-z0-9_-]{6,64})/i.exec(raw);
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
    pollIntervalMs = 200,
    maxPollAttempts = 30,
    timeoutMs = 15000,
    onCredentialRotated = null,
  } = {}) {
    super({ provider: 'uc', httpClient, timeoutMs, onCredentialRotated });
    this._staticCookie = String(cookie || '').trim();
    this._getCookie = typeof getCookie === 'function' ? getCookie : null;
    this.baseUrl = trimTrailingSlash(baseUrl || UC_DEFAULT_BASE_URL);
    this.pollIntervalMs = Math.max(0, Number(pollIntervalMs ?? 200));
    this.maxPollAttempts = Math.max(1, Number(maxPollAttempts || 30));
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
        return { ok: false, code: 'UPSTREAM_ERROR', mode: 'live_http', provider: 'uc', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.message || `UC 返回异常 HTTP ${parsed.status}`) };
      }
      const bizCode = Number(payload.code ?? 0);
      if (bizCode !== 0) {
        const isAuth = bizCode === 31001 || bizCode === 41001 || /login|auth|cookie/i.test(String(payload.message || ''));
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
      files: files.map((f) => ({ fid: String(f.fid || ''), file_name: String(f.file_name || ''), pdir_fid: String(f.pdir_fid || pdirFid || '0'), dir: Boolean(f.dir || f.file_type === 0), size: Number(f.size || 0) })),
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
      if (retryIndex + 1 < maxAttempts) await delay(intervalMs);
    }
    return { ok: false, code: 'TASK_TIMEOUT', mode: 'live_http', provider: 'uc', task_id: tid, message: 'UC 异步任务超时' };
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

  async transferShareUrl({ shareUrl, passcode = '', toPdirFid = '0', cleanAds = true, autoRename = false } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('uc');
    const parsed = parseUcShareUrl(shareUrl);
    if (!parsed.ok) return { ok: false, code: 'INVALID_SHARE_URL', mode: 'live_http', provider: 'uc', message: '无效的 UC 网盘分享链接' };

    const effectivePasscode = String(passcode || parsed.passcode || '').trim();
    const tokenRes = await this._requestJson('POST', '/share/sharepage/token', { body: { pwd_id: parsed.pwdId, passcode: effectivePasscode } });
    if (!tokenRes.ok) return tokenRes;
    const normalizedStoken = String(tokenRes.data?.stoken || '').trim().replace(/ /g, '+');
    if (!normalizedStoken) return { ok: false, code: 'UC_STOKEN_MISSING', mode: 'live_http', provider: 'uc', message: 'UC 分享校验未返回 stoken' };

    const detailRes = await this._requestJson('GET', '/share/sharepage/v2/detail', {
      query: { pwd_id: parsed.pwdId, stoken: normalizedStoken, pdir_fid: '0', force: 0, _page: 1, _size: 50, _fetch_banner: 0, _fetch_share: 1, _fetch_total: 1, _sort: 'file_type:asc,updated_at:desc' },
    });
    if (!detailRes.ok) return detailRes;
    const shareFiles = Array.isArray(detailRes.data?.list) ? detailRes.data.list : [];
    if (shareFiles.length === 0) return { ok: false, code: 'EMPTY_SHARE', mode: 'live_http', provider: 'uc', message: 'UC 分享列表为空或已失效' };

    const fidList = shareFiles.map((f) => String(f.fid || '')).filter(Boolean);
    const fidTokenList = shareFiles.map((f) => String(f.share_fid_token || ''));

    const saveRes = await this._requestJson('POST', '/share/sharepage/save', {
      body: { fid_list: fidList, fid_token_list: fidTokenList, to_pdir_fid: String(toPdirFid || '0'), pwd_id: parsed.pwdId, stoken: normalizedStoken, pdir_fid: '0', scene: 'link' },
    });
    if (!saveRes.ok) return saveRes;

    const taskId = String(saveRes.data?.task_id || '').trim();
    let taskData = saveRes.data || {};
    if (taskId && !saveRes.data?.finish) {
      const polled = await this.pollTask(taskId);
      if (!polled.ok) return polled;
      taskData = polled.data || {};
    }

    const savedTopFids = Array.isArray(taskData?.save_as?.save_as_top_fids)
      ? taskData.save_as.save_as_top_fids.map(String)
      : Array.isArray(taskData?.affected_replace_fids)
        ? taskData.affected_replace_fids.map(String)
        : [];

    const cleanedAdFids = [];
    const renamedFiles = [];
    if (cleanAds || autoRename) {
      const scanDirFid = savedTopFids.length === 1 && shareFiles.length === 1 && Boolean(shareFiles[0].dir) ? savedTopFids[0] : String(toPdirFid || '0');
      const listed = await this.listDir({ pdirFid: scanDirFid, page: 1, size: 100 });
      if (listed.ok) {
        const adFids = [];
        for (const f of listed.files) {
          if (cleanAds && isCloudAdFileName(f.file_name)) {
            adFids.push(f.fid);
            continue;
          }
          if (autoRename) {
            const ext = f.dir ? '' : path.extname(f.file_name);
            const base = ext ? f.file_name.slice(0, -ext.length) : f.file_name;
            const cleanedBase = cleanResourceTitle(base);
            const nextName = `${cleanedBase}${ext}`;
            if (cleanedBase && nextName !== f.file_name) {
              const rn = await this.renameFile({ fid: f.fid, fileName: nextName });
              if (rn.ok) renamedFiles.push({ fid: f.fid, old_name: f.file_name, new_name: nextName });
            }
          }
        }
        if (adFids.length > 0) {
          const del = await this.deleteFiles({ fids: adFids });
          if (del.ok) cleanedAdFids.push(...del.deleted_fids);
        }
      }
    }

    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'uc',
      pwd_id: parsed.pwdId,
      to_pdir_fid: String(toPdirFid || '0'),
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
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'uc', share_id: shareId, pwd_id: String(d.pwd_id || ''), share_url: shareUrl, passcode: String(d.passcode ?? cleanPass ?? ''), title: String(d.title || title || '') };
  }

  async uploadLocalFile() {
    return { ok: false, code: 'CAPABILITY_UNSUPPORTED', mode: 'live_http', provider: 'uc', message: 'UC 适配器支持云端同盘转存、分享链生成与容量探活，暂不直传本地文件' };
  }
}
