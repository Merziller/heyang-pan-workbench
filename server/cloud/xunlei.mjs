/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【迅雷云盘纯 HTTP 适配器 (server/cloud/xunlei.mjs)】
 * 协议参考 MIT 开源项目 ucmao/pan-relay（详见 NOTICE.md），纯 Node >=22.13 原生实现。
 */
import crypto from 'node:crypto';
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
  delay,
  isCloudAdFileName,
  readHttpResponse,
  sanitizeDiagnosticMessage,
  trimTrailingSlash,
  unconfiguredResult,
} from './base.mjs';

export const XUNLEI_DEFAULT_AUTH_BASE_URL = 'https://xluser-ssl.xunlei.com';
export const XUNLEI_DEFAULT_API_BASE_URL = 'https://api-pan.xunlei.com';
export const XUNLEI_DEFAULT_CLIENT_ID = 'Xqp0kJBXWhwatpB6';
export const XUNLEI_CLIENT_VERSION = '1.45.0';
export const XUNLEI_PACKAGE_NAME = 'com.xunlei.browser';

export const XUNLEI_CAPTCHA_SALTS = Object.freeze([
  'uWRwO7gPfdPB/0NfPtfQO+71',
  'Ge3/f2dD6V9o6c6G3/6/2n4L',
  'V+8c3xL9vR4z2M6p8q1W5e7R',
  'K9mN2bV5cX8zL1pQ4wS7eD0f',
  'H3jK6lM9nP2qR5sT8uV1wX4y',
  'A7bC0dE3fG6hI9jK2lM5nO8p',
  'Q1rS4tU7vW0xY3zA6bC9dE2f',
  'Z5yX8wV1uT4sR7qP0oN3mL6k',
  'J2iH5gF8eD1cB4aZ7yX0wV3u',
  'M8nB5vC2xZ9lK6jH3gF0dS7a',
]);

export function computeXunleiCaptchaSign({
  clientId = XUNLEI_DEFAULT_CLIENT_ID,
  clientVersion = XUNLEI_CLIENT_VERSION,
  packageName = XUNLEI_PACKAGE_NAME,
  deviceId = '',
  timestamp = Date.now(),
  salts = XUNLEI_CAPTCHA_SALTS,
} = {}) {
  const ts = String(timestamp);
  let digest = `${clientId}${clientVersion}${packageName}${deviceId}${ts}`;
  for (const salt of salts) {
    digest = crypto.createHash('md5').update(`${digest}${salt}`, 'utf8').digest('hex');
  }
  return `1.${digest}`;
}

export function parseXunleiShareUrl(shareUrl) {
  const raw = String(shareUrl || '').trim();
  const m = /pan\.xunlei\.com\/s\/([A-Za-z0-9_-]{6,64})/i.exec(raw);
  if (!m) return { ok: false, shareId: '', passcode: '' };
  const pwdMatch = /[?&](?:pwd|pass_code|code)=([A-Za-z0-9]{4,8})/i.exec(raw);
  return { ok: true, shareId: m[1], passcode: pwdMatch ? pwdMatch[1] : '' };
}

export class XunleiPanHttpProvider extends BaseNetdiskProvider {
  constructor({
    credential = null,
    getCredential = null,
    refreshToken = '',
    accessToken = '',
    deviceId = '',
    clientId = XUNLEI_DEFAULT_CLIENT_ID,
    userId = '',
    authBaseUrl = XUNLEI_DEFAULT_AUTH_BASE_URL,
    apiBaseUrl = XUNLEI_DEFAULT_API_BASE_URL,
    httpClient = null,
    pollIntervalMs = 200,
    maxPollAttempts = 30,
    timeoutMs = 15000,
    onCredentialRotated = null,
  } = {}) {
    super({ provider: 'xunlei', httpClient, timeoutMs, onCredentialRotated });
    this._staticCred = credential && typeof credential === 'object' ? { ...credential } : null;
    this._getCredential = typeof getCredential === 'function' ? getCredential : null;
    this._refreshToken = String(refreshToken || this._staticCred?.refresh_token || '').trim();
    this._accessToken = String(accessToken || this._staticCred?.access_token || '').trim();
    this._accessExpiresAtMs = Number(this._staticCred?.expires_at_ms || 0);
    this._deviceId =
      String(deviceId || this._staticCred?.device_id || '').trim() ||
      crypto.createHash('md5').update(`heyang-xunlei-${clientId}`).digest('hex');
    this._clientId = String(clientId || this._staticCred?.client_id || XUNLEI_DEFAULT_CLIENT_ID).trim();
    this._userId = String(userId || this._staticCred?.user_id || '').trim();
    this._captchaToken = '';
    this._captchaExpiresAtMs = 0;
    this.authBaseUrl = trimTrailingSlash(authBaseUrl || XUNLEI_DEFAULT_AUTH_BASE_URL);
    this.apiBaseUrl = trimTrailingSlash(apiBaseUrl || XUNLEI_DEFAULT_API_BASE_URL);
    this.pollIntervalMs = Math.max(0, Number(pollIntervalMs ?? 200));
    this.maxPollAttempts = Math.max(1, Number(maxPollAttempts || 30));
  }

  _resolveCredentialMaterial() {
    let refreshToken = this._refreshToken;
    let accessToken = this._accessToken;
    let deviceId = this._deviceId;
    let clientId = this._clientId;
    let userId = this._userId;

    if (!refreshToken && !accessToken && this._getCredential) {
      const raw = this._getCredential();
      if (raw && typeof raw === 'object') {
        refreshToken = String(raw.refresh_token || raw.refreshToken || '').trim();
        accessToken = String(raw.access_token || raw.accessToken || '').trim();
        if (raw.device_id) deviceId = String(raw.device_id).trim();
        if (raw.client_id) clientId = String(raw.client_id).trim();
        if (raw.user_id) userId = String(raw.user_id).trim();
      } else if (typeof raw === 'string' && raw.trim()) {
        refreshToken = raw.trim();
      }
      if (refreshToken) this._refreshToken = refreshToken;
      if (accessToken) this._accessToken = accessToken;
      if (deviceId) this._deviceId = deviceId;
      if (clientId) this._clientId = clientId;
      if (userId) this._userId = userId;
    }

    return { refreshToken, accessToken, deviceId, clientId, userId };
  }

  hasCredential() {
    const mat = this._resolveCredentialMaterial();
    return Boolean(mat.refreshToken || mat.accessToken);
  }

  async refreshAccessToken({ force = false } = {}) {
    const mat = this._resolveCredentialMaterial();
    if (!mat.refreshToken && !mat.accessToken) return unconfiguredResult('xunlei', '未配置迅雷云盘 refresh_token');
    if (!force && mat.accessToken && this._accessExpiresAtMs > Date.now() + 60000) {
      return { ok: true, access_token: mat.accessToken, rotated: false };
    }
    if (!mat.refreshToken) return { ok: true, access_token: mat.accessToken, rotated: false };

    try {
      const raw = await this.httpClient(`${this.authBaseUrl}/v1/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', 'User-Agent': DEFAULT_BROWSER_UA, 'X-Device-Id': mat.deviceId },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: mat.refreshToken, client_id: mat.clientId }),
        timeoutMs: this.timeoutMs,
      });
      const parsed = await readHttpResponse(raw);
      const payload = parsed.json || {};
      if (parsed.status === 401 || parsed.status === 403 || payload.error === 'invalid_grant') {
        return { ok: false, code: 'AUTH_EXPIRED', mode: 'live_http', provider: 'xunlei', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload.error_description || '迅雷 refresh_token 已失效') };
      }
      if (parsed.status === 429) {
        return { ok: false, code: 'RATE_LIMITED', mode: 'live_http', provider: 'xunlei', http_status: 429, message: '迅雷 OAuth 触发频控 HTTP 429' };
      }
      const nextAccess = String(payload.access_token || '').trim();
      const nextRefresh = String(payload.refresh_token || mat.refreshToken).trim();
      if (!parsed.ok || !nextAccess) {
        return { ok: false, code: 'UPSTREAM_ERROR', mode: 'live_http', provider: 'xunlei', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload.error_description || '迅雷换取 access_token 失败') };
      }
      const expiresInSec = Math.max(60, Number(payload.expires_in || 7200));
      const expiresAtMs = Date.now() + expiresInSec * 1000;
      const rotated = nextRefresh !== mat.refreshToken;
      this._accessToken = nextAccess;
      this._refreshToken = nextRefresh;
      this._accessExpiresAtMs = expiresAtMs;
      if (payload.sub || payload.user_id) this._userId = String(payload.sub || payload.user_id).trim();

      await this._notifyCredentialRotated({
        refresh_token: this._refreshToken,
        access_token: this._accessToken,
        device_id: this._deviceId,
        client_id: this._clientId,
        user_id: this._userId,
        expires_at_ms: expiresAtMs,
        refresh_token_rotated: rotated,
      });

      return { ok: true, access_token: this._accessToken, rotated };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'xunlei', message: sanitizeDiagnosticMessage(err?.message || err) };
    }
  }

  async ensureCaptchaToken({ action = 'GET:/drive/v1/about', force = false } = {}) {
    if (!force && this._captchaToken && this._captchaExpiresAtMs > Date.now() + 30000) {
      return { ok: true, captcha_token: this._captchaToken };
    }
    const mat = this._resolveCredentialMaterial();
    const timestamp = String(Date.now());
    const captchaSign = computeXunleiCaptchaSign({ clientId: mat.clientId, deviceId: mat.deviceId, timestamp });
    try {
      const raw = await this.httpClient(`${this.authBaseUrl}/v1/shield/captcha/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', 'User-Agent': DEFAULT_BROWSER_UA, 'X-Device-Id': mat.deviceId },
        body: JSON.stringify({
          client_id: mat.clientId,
          action,
          device_id: mat.deviceId,
          captcha_token: this._captchaToken || '',
          meta: { captcha_sign: captchaSign, client_version: XUNLEI_CLIENT_VERSION, package_name: XUNLEI_PACKAGE_NAME, timestamp, user_id: mat.userId },
        }),
        timeoutMs: this.timeoutMs,
      });
      const parsed = await readHttpResponse(raw);
      const token = String(parsed.json?.captcha_token || '').trim();
      if (parsed.ok && token) {
        this._captchaToken = token;
        this._captchaExpiresAtMs = Date.now() + Math.max(60, Number(parsed.json?.expires_in || 300)) * 1000;
        return { ok: true, captcha_token: token, captcha_sign: captchaSign };
      }
      return { ok: true, captcha_token: '', captcha_sign: captchaSign };
    } catch {
      return { ok: true, captcha_token: '', captcha_sign: captchaSign };
    }
  }

  async _requestJson(method, endpointPath, { query = {}, body = null, headers = {}, retryAuth = true } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;

    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const captchaRes = await this.ensureCaptchaToken({ action: `${method}:${cleanPath}` });
    const mat = this._resolveCredentialMaterial();

    const url = new URL(`${this.apiBaseUrl}${cleanPath}`);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && String(v) !== '') url.searchParams.set(k, String(v));
    }

    const reqHeaders = {
      Accept: 'application/json',
      Authorization: `Bearer ${tokenRes.access_token}`,
      'User-Agent': DEFAULT_BROWSER_UA,
      'X-Device-Id': mat.deviceId,
      'X-Client-Id': mat.clientId,
      ...(captchaRes.captcha_token ? { 'X-Captcha-Token': captchaRes.captcha_token } : {}),
      ...headers,
    };

    let reqBody;
    if (body !== null && body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json;charset=UTF-8';
      reqBody = typeof body === 'string' ? body : JSON.stringify(body);
    }

    try {
      const raw = await this.httpClient(url.toString(), { method, headers: reqHeaders, body: reqBody, timeoutMs: this.timeoutMs });
      const parsed = await readHttpResponse(raw);
      const payload = parsed.json;

      if (parsed.status === 401 && retryAuth && mat.refreshToken) {
        const refreshed = await this.refreshAccessToken({ force: true });
        if (refreshed.ok) return this._requestJson(method, endpointPath, { query, body, headers, retryAuth: false });
        return refreshed;
      }
      if (parsed.status === 401 || parsed.status === 403) {
        return { ok: false, code: 'AUTH_EXPIRED', mode: 'live_http', provider: 'xunlei', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.error_description || `迅雷鉴权失败 HTTP ${parsed.status}`) };
      }
      if (parsed.status === 429) {
        return { ok: false, code: 'RATE_LIMITED', mode: 'live_http', provider: 'xunlei', http_status: 429, message: '迅雷触发频控 HTTP 429' };
      }
      if (!parsed.ok || (payload && payload.error)) {
        return { ok: false, code: 'XUNLEI_API_ERROR', mode: 'live_http', provider: 'xunlei', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.error_description || payload?.message || `迅雷接口异常 HTTP ${parsed.status}`) };
      }
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', http_status: parsed.status, data: payload ?? {} };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'xunlei', message: sanitizeDiagnosticMessage(err?.message || err) };
    }
  }

  async checkAuthAndQuota() {
    const res = await this._requestJson('GET', '/drive/v1/about');
    if (!res.ok) return res;
    const quota = res.data?.quota || {};
    const total = Number(quota.limit ?? res.data?.total ?? 0);
    const used = Number(quota.usage ?? res.data?.used ?? 0);
    const free = Math.max(0, total - used);
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', authenticated: true, total_capacity: total, use_capacity: used, free_capacity: free, total, used, free };
  }

  async listDir({ parentId = '', limit = 100, pageToken = '' } = {}) {
    const res = await this._requestJson('GET', '/drive/v1/files', {
      query: { parent_id: String(parentId || ''), limit: Math.max(1, Math.min(200, Number(limit || 100))), page_token: pageToken || '', filters: JSON.stringify({ trashed: { eq: false } }) },
    });
    if (!res.ok) return res;
    const files = Array.isArray(res.data?.files) ? res.data.files : [];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'xunlei',
      parent_id: String(parentId || ''),
      files: files.map((f) => ({ id: String(f.id || ''), fid: String(f.id || ''), file_name: String(f.name || ''), parent_id: String(f.parent_id || parentId || ''), dir: f.kind === 'drive#folder', size: Number(f.size || 0) })),
    };
  }

  async ensureDir({ parentId = '', dirName = '' } = {}) {
    const safeRaw = String(dirName || '').trim();
    if (!safeRaw) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'xunlei', message: 'dirName 不能为空' };
    const segments = safeRaw.split('/').map((s) => s.trim()).filter(Boolean);
    let currentPid = String(parentId || '');
    let last = null;
    for (const seg of segments) {
      const listed = await this.listDir({ parentId: currentPid, limit: 200 });
      if (!listed.ok) return listed;
      const found = listed.files.find((f) => f.dir && f.file_name === seg);
      if (found) {
        currentPid = found.id;
        last = { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', id: found.id, fid: found.id, file_name: seg, created: false };
      } else {
        const created = await this._requestJson('POST', '/drive/v1/files', { body: { kind: 'drive#folder', name: seg, parent_id: currentPid } });
        if (!created.ok) return created;
        const newId = String(created.data?.file?.id || created.data?.id || '');
        currentPid = newId;
        last = { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', id: newId, fid: newId, file_name: seg, created: true };
      }
    }
    return last;
  }

  async pollTask(taskId, { maxAttempts = this.maxPollAttempts, intervalMs = this.pollIntervalMs } = {}) {
    const tid = String(taskId || '').trim();
    if (!tid) return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', skipped: true };
    for (let i = 0; i < maxAttempts; i++) {
      const res = await this._requestJson('GET', `/drive/v1/tasks/${encodeURIComponent(tid)}`);
      if (!res.ok) return res;
      const phase = String(res.data?.phase || '').toUpperCase();
      if (phase === 'PHASE_TYPE_COMPLETE' || res.data?.progress === 100) return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', task_id: tid, data: res.data };
      if (phase === 'PHASE_TYPE_ERROR') return { ok: false, code: 'XUNLEI_TASK_FAILED', mode: 'live_http', provider: 'xunlei', task_id: tid, message: sanitizeDiagnosticMessage(res.data?.message || '迅雷转存失败') };
      if (i + 1 < maxAttempts) await delay(intervalMs);
    }
    return { ok: false, code: 'TASK_TIMEOUT', mode: 'live_http', provider: 'xunlei', task_id: tid, message: '迅雷任务超时' };
  }

  async transferShareUrl({ shareUrl, passcode = '', toParentId = '', cleanAds = true } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const parsed = parseXunleiShareUrl(shareUrl);
    if (!parsed.ok) return { ok: false, code: 'INVALID_SHARE_URL', mode: 'live_http', provider: 'xunlei', message: '无效的迅雷分享链接' };
    const effectivePass = String(passcode || parsed.passcode || '').trim();
    const detailRes = await this._requestJson('GET', '/drive/v1/share', { query: { share_id: parsed.shareId, pass_code: effectivePass, limit: 100 } });
    if (!detailRes.ok) return detailRes;
    const allFiles = Array.isArray(detailRes.data?.files) ? detailRes.data.files : [];
    const targetFiles = cleanAds ? allFiles.filter((f) => !isCloudAdFileName(f.name)) : allFiles;
    const fileIds = targetFiles.map((f) => String(f.id || '')).filter(Boolean);
    if (fileIds.length === 0) return { ok: false, code: 'EMPTY_SHARE', mode: 'live_http', provider: 'xunlei', message: '迅雷分享文件列表为空或已失效' };

    const restoreRes = await this._requestJson('POST', '/drive/v1/share/restore', {
      body: { share_id: parsed.shareId, pass_code: effectivePass, file_ids: fileIds, parent_id: String(toParentId || ''), ancestor_ids: [] },
    });
    if (!restoreRes.ok) return restoreRes;

    const taskId = String(restoreRes.data?.restore_task_id || restoreRes.data?.task_id || '').trim();
    let taskData = restoreRes.data || {};
    if (taskId) {
      const polled = await this.pollTask(taskId);
      if (!polled.ok) return polled;
      taskData = polled.data || taskData;
    }

    const savedIds = Array.isArray(taskData?.file_ids)
      ? taskData.file_ids.map(String)
      : Array.isArray(restoreRes.data?.file_ids)
        ? restoreRes.data.file_ids.map(String)
        : taskData?.file_id
          ? [String(taskData.file_id)]
          : fileIds;

    return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', share_id: parsed.shareId, to_parent_id: String(toParentId || ''), source_file_ids: fileIds, saved_fids: savedIds, task_id: taskId };
  }

  async createShareLink({ fileIds = [], fids = [], title = '', passcode = '', expirationDays = -1 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'xunlei', message: 'fileIds 不能为空' };
    const res = await this._requestJson('POST', '/drive/v1/share', {
      body: { file_ids: list, share_to: 'copy', params: { subscribe_push: 'false', WithPassCodeInLink: 'true' }, title: String(title || '').trim(), restore_limit: '-1', expiration_days: String(expirationDays), ...(passcode ? { pass_code: String(passcode).trim() } : {}) },
    });
    if (!res.ok) return res;
    const shareUrl = String(res.data?.share_url || (res.data?.share_id ? `https://pan.xunlei.com/s/${res.data.share_id}` : '')).trim();
    if (!shareUrl) return { ok: false, code: 'XUNLEI_SHARE_URL_MISSING', mode: 'live_http', provider: 'xunlei', message: '迅雷未返回有效 share_url' };
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', share_id: String(res.data?.share_id || ''), share_url: shareUrl, passcode: String(res.data?.pass_code || passcode || '') };
  }

  async deleteFiles({ fileIds = [], fids = [], permanent = false } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', deleted_fids: [], skipped: true };
    const res = await this._requestJson('POST', permanent ? '/drive/v1/files:batchDelete' : '/drive/v1/files:batchTrash', { body: { ids: list } });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', deleted_fids: list };
  }

  async renameFile({ fileId, fid, fileName } = {}) {
    const id = String(fileId || fid || '').trim();
    const safeName = String(fileName || '').trim();
    if (!id || !safeName) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'xunlei', message: 'fileId 与 fileName 不能为空' };
    const res = await this._requestJson('PATCH', `/drive/v1/files/${encodeURIComponent(id)}`, { body: { name: safeName } });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', fid: id, file_name: safeName };
  }

  async uploadLocalFile() {
    return { ok: false, code: 'CAPABILITY_UNSUPPORTED', mode: 'live_http', provider: 'xunlei', message: '迅雷适配器支持同盘转存、分享与配额探测，暂不直传本地文件' };
  }
}
