/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【阿里云盘纯 HTTP 适配器 (server/cloud/aliyun.mjs)】
 * 协议参考 MIT 开源项目 ucmao/pan-relay（详见 NOTICE.md），纯 Node >=22.13 原生 fetch 实现。
 */
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
  isCloudAdFileName,
  readHttpResponse,
  sanitizeDiagnosticMessage,
  trimTrailingSlash,
  unconfiguredResult,
} from './base.mjs';

export const ALIYUN_DEFAULT_AUTH_BASE_URL = 'https://auth.aliyundrive.com';
export const ALIYUN_DEFAULT_API_BASE_URL = 'https://api.aliyundrive.com';

export function parseAliyunShareUrl(shareUrl) {
  const raw = String(shareUrl || '').trim();
  const m = /(?:aliyundrive\.com|alipan\.com)\/s\/([A-Za-z0-9_-]{6,64})/i.exec(raw);
  if (!m) return { ok: false, shareId: '', passcode: '' };
  const pwdMatch = /[?&](?:pwd|password|share_pwd)=([A-Za-z0-9]{4,8})/i.exec(raw);
  return { ok: true, shareId: m[1], passcode: pwdMatch ? pwdMatch[1] : '' };
}

export class AliyunPanHttpProvider extends BaseNetdiskProvider {
  constructor({
    credential = null,
    getCredential = null,
    refreshToken = '',
    accessToken = '',
    driveId = '',
    authBaseUrl = ALIYUN_DEFAULT_AUTH_BASE_URL,
    apiBaseUrl = ALIYUN_DEFAULT_API_BASE_URL,
    httpClient = null,
    timeoutMs = 15000,
    onCredentialRotated = null,
  } = {}) {
    super({ provider: 'aliyun', httpClient, timeoutMs, onCredentialRotated });
    this._staticCred = credential && typeof credential === 'object' ? { ...credential } : null;
    this._getCredential = typeof getCredential === 'function' ? getCredential : null;
    this._refreshToken = String(refreshToken || this._staticCred?.refresh_token || '').trim();
    this._accessToken = String(accessToken || this._staticCred?.access_token || '').trim();
    this._driveId = String(driveId || this._staticCred?.drive_id || this._staticCred?.default_drive_id || '').trim();
    this._accessExpiresAtMs = Number(this._staticCred?.expires_at_ms || 0);
    this.authBaseUrl = trimTrailingSlash(authBaseUrl || ALIYUN_DEFAULT_AUTH_BASE_URL);
    this.apiBaseUrl = trimTrailingSlash(apiBaseUrl || ALIYUN_DEFAULT_API_BASE_URL);
  }

  _resolveCredentialMaterial() {
    let refreshToken = this._refreshToken;
    let accessToken = this._accessToken;
    let driveId = this._driveId;
    if (!refreshToken && !accessToken && this._getCredential) {
      const raw = this._getCredential();
      if (raw && typeof raw === 'object') {
        refreshToken = String(raw.refresh_token || raw.refreshToken || '').trim();
        accessToken = String(raw.access_token || raw.accessToken || '').trim();
        driveId = String(raw.drive_id || raw.default_drive_id || raw.resource_drive_id || driveId || '').trim();
      } else if (typeof raw === 'string' && raw.trim()) {
        refreshToken = raw.trim();
      }
      if (refreshToken) this._refreshToken = refreshToken;
      if (accessToken) this._accessToken = accessToken;
      if (driveId) this._driveId = driveId;
    }
    return { refreshToken, accessToken, driveId };
  }

  hasCredential() {
    const mat = this._resolveCredentialMaterial();
    return Boolean(mat.refreshToken || mat.accessToken);
  }

  async refreshAccessToken({ force = false } = {}) {
    const mat = this._resolveCredentialMaterial();
    if (!mat.refreshToken && !mat.accessToken) return unconfiguredResult('aliyun', '未配置阿里云盘 refresh_token');
    if (!force && mat.accessToken && this._accessExpiresAtMs > Date.now() + 60000 && mat.driveId) {
      return { ok: true, access_token: mat.accessToken, drive_id: mat.driveId, rotated: false };
    }
    if (!mat.refreshToken) return { ok: true, access_token: mat.accessToken, drive_id: mat.driveId, rotated: false };

    try {
      const raw = await this.httpClient(`${this.authBaseUrl}/v2/account/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', 'User-Agent': DEFAULT_BROWSER_UA, Referer: 'https://www.alipan.com/' },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: mat.refreshToken }),
        timeoutMs: this.timeoutMs,
      });
      const parsed = await readHttpResponse(raw);
      const payload = parsed.json || {};
      if (parsed.status === 401 || parsed.status === 403 || /InvalidParameter\.RefreshToken|RefreshTokenExpired/i.test(String(payload.code || ''))) {
        return { ok: false, code: 'AUTH_EXPIRED', mode: 'live_http', provider: 'aliyun', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload.message || '阿里云盘 refresh_token 已失效') };
      }
      if (parsed.status === 429) return { ok: false, code: 'RATE_LIMITED', mode: 'live_http', provider: 'aliyun', http_status: 429, message: '阿里云盘触发频控 HTTP 429' };
      const nextAccess = String(payload.access_token || '').trim();
      const nextRefresh = String(payload.refresh_token || mat.refreshToken).trim();
      const nextDriveId = String(payload.resource_drive_id || payload.default_drive_id || payload.drive_id || mat.driveId || '').trim();
      if (!parsed.ok || !nextAccess) {
        return { ok: false, code: 'UPSTREAM_ERROR', mode: 'live_http', provider: 'aliyun', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload.message || '阿里云盘刷新失败') };
      }
      const expiresAtMs = Date.now() + Math.max(60, Number(payload.expires_in || 7200)) * 1000;
      const rotated = nextRefresh !== mat.refreshToken;
      this._accessToken = nextAccess;
      this._refreshToken = nextRefresh;
      this._driveId = nextDriveId;
      this._accessExpiresAtMs = expiresAtMs;

      await this._notifyCredentialRotated({
        refresh_token: this._refreshToken,
        access_token: this._accessToken,
        drive_id: this._driveId,
        default_drive_id: this._driveId,
        expires_at_ms: expiresAtMs,
        refresh_token_rotated: rotated,
      });

      return { ok: true, access_token: this._accessToken, drive_id: this._driveId, rotated };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'aliyun', message: sanitizeDiagnosticMessage(err?.message || err) };
    }
  }

  async _requestJson(method, endpointPath, { body = null, headers = {}, authRequired = true, retryAuth = true } = {}) {
    let authHeader = {};
    if (authRequired) {
      if (!this.hasCredential()) return unconfiguredResult('aliyun');
      const tokenRes = await this.refreshAccessToken();
      if (!tokenRes.ok) return tokenRes;
      authHeader = { Authorization: `Bearer ${tokenRes.access_token}` };
    }
    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const url = `${this.apiBaseUrl}${cleanPath}`;
    const reqHeaders = {
      Accept: 'application/json',
      'Content-Type': 'application/json;charset=UTF-8',
      'User-Agent': DEFAULT_BROWSER_UA,
      Referer: 'https://www.alipan.com/',
      Origin: 'https://www.alipan.com',
      ...authHeader,
      ...headers,
    };

    try {
      const raw = await this.httpClient(url, { method, headers: reqHeaders, body: body !== null && body !== undefined ? JSON.stringify(body) : undefined, timeoutMs: this.timeoutMs });
      const parsed = await readHttpResponse(raw);
      const payload = parsed.json;
      if (authRequired && parsed.status === 401 && retryAuth && this._refreshToken) {
        const refreshed = await this.refreshAccessToken({ force: true });
        if (refreshed.ok) return this._requestJson(method, endpointPath, { body, headers, authRequired, retryAuth: false });
        return refreshed;
      }
      if (parsed.status === 401 || parsed.status === 403) {
        return { ok: false, code: 'AUTH_EXPIRED', mode: 'live_http', provider: 'aliyun', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.message || `阿里云盘鉴权失败 HTTP ${parsed.status}`) };
      }
      if (parsed.status === 429) return { ok: false, code: 'RATE_LIMITED', mode: 'live_http', provider: 'aliyun', http_status: 429, message: '阿里云盘触发频控 HTTP 429' };
      if (!parsed.ok || (payload && payload.code && typeof payload.code === 'string' && payload.code !== 'OK')) {
        return { ok: false, code: 'ALIYUN_API_ERROR', mode: 'live_http', provider: 'aliyun', api_code: payload?.code || '', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.message || `阿里云盘接口异常 HTTP ${parsed.status}`) };
      }
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', http_status: parsed.status, data: payload ?? {} };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'aliyun', message: sanitizeDiagnosticMessage(err?.message || err) };
    }
  }

  async checkAuthAndQuota() {
    const res = await this._requestJson('POST', '/v2/databox/get_personal_info', { body: {} });
    if (!res.ok) return res;
    const info = res.data?.personal_space_info || res.data || {};
    const total = Number(info.total_size || 0);
    const used = Number(info.used_size || 0);
    const free = Math.max(0, total - used);
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', authenticated: true, drive_id: this._driveId, total_capacity: total, use_capacity: used, free_capacity: free, total, used, free };
  }

  async listDir({ parentFileId = 'root', limit = 100, marker = '' } = {}) {
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const res = await this._requestJson('POST', '/adrive/v3/file/list', {
      body: { drive_id: this._driveId, parent_file_id: String(parentFileId || 'root'), limit: Math.max(1, Math.min(200, Number(limit || 100))), marker, all: false },
    });
    if (!res.ok) return res;
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'aliyun',
      drive_id: this._driveId,
      parent_file_id: String(parentFileId || 'root'),
      files: items.map((f) => ({ file_id: String(f.file_id || ''), fid: String(f.file_id || ''), file_name: String(f.name || ''), dir: f.type === 'folder', size: Number(f.size || 0) })),
    };
  }

  async ensureDir({ parentFileId = 'root', dirName = '' } = {}) {
    const safeRaw = String(dirName || '').trim();
    if (!safeRaw) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'aliyun', message: 'dirName 不能为空' };
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const segments = safeRaw.split('/').map((s) => s.trim()).filter(Boolean);
    let currentPid = String(parentFileId || 'root');
    let last = null;
    for (const seg of segments) {
      const listed = await this.listDir({ parentFileId: currentPid, limit: 200 });
      if (!listed.ok) return listed;
      const found = listed.files.find((f) => f.dir && f.file_name === seg);
      if (found) {
        currentPid = found.file_id;
        last = { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', file_id: found.file_id, fid: found.file_id, file_name: seg, created: false };
      } else {
        const created = await this._requestJson('POST', '/adrive/v2/file/createWithFolders', {
          body: { drive_id: this._driveId, parent_file_id: currentPid, name: seg, check_name_mode: 'refuse', type: 'folder' },
        });
        if (!created.ok) return created;
        const newId = String(created.data?.file_id || '');
        currentPid = newId;
        last = { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', file_id: newId, fid: newId, file_name: seg, created: true };
      }
    }
    return last;
  }

  async transferShareUrl({ shareUrl, passcode = '', toParentFileId = 'root', cleanAds = true } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('aliyun');
    const parsed = parseAliyunShareUrl(shareUrl);
    if (!parsed.ok) return { ok: false, code: 'INVALID_SHARE_URL', mode: 'live_http', provider: 'aliyun', message: '无效的阿里云盘分享链接' };
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const effectivePwd = String(passcode || parsed.passcode || '').trim();

    const anonRes = await this._requestJson('POST', '/adrive/v3/share_link/get_share_by_anonymous', { body: { share_id: parsed.shareId }, authRequired: false });
    if (!anonRes.ok) return anonRes;

    const stRes = await this._requestJson('POST', '/v2/share_link/get_share_token', { body: { share_id: parsed.shareId, share_pwd: effectivePwd }, authRequired: false });
    if (!stRes.ok) return stRes;
    const shareToken = String(stRes.data?.share_token || '').trim();
    if (!shareToken) return { ok: false, code: 'ALIYUN_SHARE_TOKEN_MISSING', mode: 'live_http', provider: 'aliyun', message: '阿里云盘未返回 share_token' };

    const listRes = await this._requestJson('POST', '/adrive/v2/file/list_by_share', {
      body: { share_id: parsed.shareId, parent_file_id: 'root', limit: 100 },
      headers: { 'x-share-token': shareToken },
      authRequired: false,
    });
    if (!listRes.ok) return listRes;
    const allItems = Array.isArray(listRes.data?.items) ? listRes.data.items : [];
    const targetItems = cleanAds ? allItems.filter((f) => !isCloudAdFileName(f.name)) : allItems;
    if (targetItems.length === 0) return { ok: false, code: 'EMPTY_SHARE', mode: 'live_http', provider: 'aliyun', message: '阿里云盘分享文件列表为空或已失效' };

    const batchRequests = targetItems.map((item, idx) => ({
      id: String(idx),
      method: 'POST',
      url: '/file/copy',
      headers: { 'Content-Type': 'application/json', 'x-share-token': shareToken },
      body: { file_id: String(item.file_id), share_id: parsed.shareId, auto_rename: true, to_parent_file_id: String(toParentFileId || 'root'), to_drive_id: this._driveId },
    }));

    const batchRes = await this._requestJson('POST', '/adrive/v4/batch', { body: { requests: batchRequests, resource: 'file' }, headers: { 'x-share-token': shareToken } });
    if (!batchRes.ok) return batchRes;

    const responses = Array.isArray(batchRes.data?.responses) ? batchRes.data.responses : [];
    const savedFids = responses.filter((r) => Number(r.status) >= 200 && Number(r.status) < 300 && r.body?.file_id).map((r) => String(r.body.file_id));
    if (savedFids.length === 0 && responses.some((r) => Number(r.status) >= 400)) {
      const firstErr = responses.find((r) => Number(r.status) >= 400);
      return { ok: false, code: 'ALIYUN_BATCH_COPY_FAILED', mode: 'live_http', provider: 'aliyun', http_status: Number(firstErr?.status || 400), message: sanitizeDiagnosticMessage(firstErr?.body?.message || '阿里云盘批量转存失败') };
    }

    return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', share_id: parsed.shareId, share_title: String(anonRes.data?.share_name || targetItems[0]?.name || ''), to_parent_file_id: String(toParentFileId || 'root'), source_fids: targetItems.map((i) => String(i.file_id)), saved_fids: savedFids };
  }

  async createShareLink({ fileIds = [], fids = [], title = '', passcode = '', expiration = '' } = {}) {
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'aliyun', message: 'fileIds 不能为空' };
    const res = await this._requestJson('POST', '/adrive/v2/share_link/create', {
      body: { drive_id: this._driveId, file_id_list: list, share_pwd: String(passcode || '').trim(), expiration: String(expiration || ''), share_name: String(title || '').trim() },
    });
    if (!res.ok) return res;
    const shareUrl = String(res.data?.share_url || (res.data?.share_id ? `https://www.alipan.com/s/${res.data.share_id}` : '')).trim();
    if (!shareUrl) return { ok: false, code: 'ALIYUN_SHARE_URL_MISSING', mode: 'live_http', provider: 'aliyun', message: '阿里云盘未返回有效 share_url' };
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', share_id: String(res.data?.share_id || ''), share_url: shareUrl, passcode: String(res.data?.share_pwd ?? passcode ?? '') };
  }

  async deleteFiles({ fileIds = [], fids = [] } = {}) {
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', deleted_fids: [], skipped: true };
    const requests = list.map((fileId, idx) => ({ id: String(idx), method: 'POST', url: '/recyclebin/trash', headers: { 'Content-Type': 'application/json' }, body: { drive_id: this._driveId, file_id: fileId } }));
    const res = await this._requestJson('POST', '/adrive/v4/batch', { body: { requests, resource: 'file' } });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', deleted_fids: list };
  }

  async renameFile({ fileId, fid, fileName } = {}) {
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const id = String(fileId || fid || '').trim();
    const safeName = String(fileName || '').trim();
    if (!id || !safeName) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'aliyun', message: 'fileId 与 fileName 不能为空' };
    const res = await this._requestJson('POST', '/v3/file/update', { body: { drive_id: this._driveId, file_id: id, name: safeName, check_name_mode: 'refuse' } });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', fid: id, file_name: safeName };
  }

  async uploadLocalFile() {
    return { ok: false, code: 'CAPABILITY_UNSUPPORTED', mode: 'live_http', provider: 'aliyun', message: '阿里云盘适配器支持同盘转存、分享链与配额探测，暂不直传本地文件' };
  }
}
