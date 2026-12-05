/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【阿里云盘纯 HTTP 适配器 (server/cloud/aliyun.mjs)】
 * 协议参考 MIT 开源项目 ucmao/pan-relay（详见 NOTICE.md），纯 Node >=22.13 原生 fetch 实现。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
  computeFileHashes,
  guessMimeType,
  isCloudAdFileName,
  readFileSlice,
  readHttpResponse,
  sanitizeDiagnosticMessage,
  streamDownloadToLocal,
  trimTrailingSlash,
  unconfiguredResult,
} from './base.mjs';

export const ALIYUN_DEFAULT_AUTH_BASE_URL = 'https://auth.alipan.com';
export const ALIYUN_DEFAULT_API_BASE_URL = 'https://api.alipan.com';

/** 计算阿里云盘秒传校验字节区间（proof_version = v1） */
export function computeAliyunProofRange(accessToken = '', totalSize = 0) {
  const size = Math.max(0, Number(totalSize || 0));
  if (size <= 0) return { offset: 0, length: 0 };
  const md5Hex = crypto.createHash('md5').update(String(accessToken || ''), 'utf8').digest('hex').slice(0, 16);
  const offset = Number(BigInt(`0x${md5Hex}`) % BigInt(size));
  const length = Math.min(8, Math.max(0, size - offset));
  return { offset, length };
}

/** 将读取到的校验区间字节编码为阿里云盘 proof_code (Base64) */
export function encodeAliyunProofCode(sliceBuf) {
  if (!sliceBuf || sliceBuf.length === 0) return '';
  return (Buffer.isBuffer(sliceBuf) ? sliceBuf : Buffer.from(sliceBuf)).toString('base64');
}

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
    this._resourceDriveId = String(this._staticCred?.resource_drive_id || '').trim();
    this._driveId = String(driveId || this._resourceDriveId || this._staticCred?.drive_id || this._staticCred?.default_drive_id || '').trim();
    this._accessExpiresAtMs = Number(this._staticCred?.expires_at_ms || 0);
    this._resourceDriveChecked = Boolean(this._resourceDriveId);
    this.authBaseUrl = trimTrailingSlash(authBaseUrl || ALIYUN_DEFAULT_AUTH_BASE_URL);
    this.apiBaseUrl = trimTrailingSlash(apiBaseUrl || ALIYUN_DEFAULT_API_BASE_URL);
  }

  getCapabilities() {
    return {
      ...super.getCapabilities(),
      uploadLocal: true,
      downloadDirect: true,
    };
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
        if (raw.resource_drive_id) {
          this._resourceDriveId = String(raw.resource_drive_id).trim();
          this._resourceDriveChecked = true;
        }
        driveId = String(raw.resource_drive_id || raw.drive_id || raw.default_drive_id || driveId || '').trim();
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

  /** 查询新版 user.alipan.com 获取允许公开分享的资源库 resource_drive_id（备份盘默认禁止外链分享） */
  async _ensureResourceDriveId(accessToken) {
    if (this._resourceDriveChecked || !accessToken) return this._driveId;
    if (this.apiBaseUrl !== ALIYUN_DEFAULT_API_BASE_URL) {
      this._resourceDriveChecked = true;
      return this._driveId;
    }
    this._resourceDriveChecked = true;
    try {
      const raw = await this.httpClient('https://user.alipan.com/v2/user/get', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json;charset=UTF-8',
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': DEFAULT_BROWSER_UA,
          Referer: 'https://www.alipan.com/',
        },
        body: '{}',
        timeoutMs: Math.min(this.timeoutMs, 8000),
      });
      const parsed = await readHttpResponse(raw);
      const resDrive = String(parsed.json?.resource_drive_id || '').trim();
      if (parsed.ok && resDrive) {
        this._resourceDriveId = resDrive;
        this._driveId = resDrive;
        if (this._refreshToken || this._accessToken) {
          await this._notifyCredentialRotated({
            refresh_token: this._refreshToken,
            access_token: this._accessToken,
            drive_id: resDrive,
            resource_drive_id: resDrive,
            default_drive_id: String(parsed.json?.default_drive_id || resDrive),
            expires_at_ms: this._accessExpiresAtMs,
            refresh_token_rotated: false,
          }).catch(() => {});
        }
      }
    } catch {
      // 网络波动时保留原 driveId，不阻断主流程
    }
    return this._driveId;
  }

  async refreshAccessToken({ force = false } = {}) {
    const mat = this._resolveCredentialMaterial();
    if (!mat.refreshToken && !mat.accessToken) return unconfiguredResult('aliyun', '未配置阿里云盘 refresh_token');
    if (!force && mat.accessToken && this._accessExpiresAtMs > Date.now() + 60000 && mat.driveId) {
      await this._ensureResourceDriveId(mat.accessToken);
      return { ok: true, access_token: mat.accessToken, drive_id: this._driveId || mat.driveId, rotated: false };
    }
    if (!mat.refreshToken) {
      await this._ensureResourceDriveId(mat.accessToken);
      return { ok: true, access_token: mat.accessToken, drive_id: this._driveId || mat.driveId, rotated: false };
    }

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
      if (parsed.status === 429) {
        return {
          ok: false,
          code: 'RATE_LIMITED',
          mode: 'live_http',
          provider: 'aliyun',
          api_code: payload?.code || '',
          http_status: 429,
          data: payload ?? {},
          message: sanitizeDiagnosticMessage(payload?.message || '阿里云盘触发频控 HTTP 429'),
        };
      }
      const nextAccess = String(payload.access_token || '').trim();
      const nextRefresh = String(payload.refresh_token || mat.refreshToken).trim();
      const nextDriveId = String(payload.resource_drive_id || this._resourceDriveId || payload.default_drive_id || payload.drive_id || mat.driveId || '').trim();
      if (!parsed.ok || !nextAccess) {
        return { ok: false, code: 'UPSTREAM_ERROR', mode: 'live_http', provider: 'aliyun', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload.message || '阿里云盘刷新失败') };
      }
      const expiresAtMs = Date.now() + Math.max(60, Number(payload.expires_in || 7200)) * 1000;
      const rotated = nextRefresh !== mat.refreshToken;
      this._accessToken = nextAccess;
      this._refreshToken = nextRefresh;
      this._driveId = nextDriveId;
      if (payload.resource_drive_id) {
        this._resourceDriveId = String(payload.resource_drive_id).trim();
        this._resourceDriveChecked = true;
      }
      this._accessExpiresAtMs = expiresAtMs;
      await this._ensureResourceDriveId(this._accessToken);

      await this._notifyCredentialRotated({
        refresh_token: this._refreshToken,
        access_token: this._accessToken,
        drive_id: this._driveId,
        ...(this._resourceDriveId ? { resource_drive_id: this._resourceDriveId } : {}),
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
      if (parsed.status === 401) {
        return { ok: false, code: 'AUTH_EXPIRED', mode: 'live_http', provider: 'aliyun', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.message || `阿里云盘鉴权失败 HTTP ${parsed.status}`) };
      }
      if (parsed.status === 403) {
        const isTokenAuthErr = /AccessToken|TokenExpired|Unauthorized|RefreshToken/i.test(`${payload?.code || ''} ${payload?.message || ''}`);
        return {
          ok: false,
          code: isTokenAuthErr ? 'AUTH_EXPIRED' : 'ALIYUN_FORBIDDEN',
          mode: 'live_http',
          provider: 'aliyun',
          api_code: payload?.code || '',
          http_status: parsed.status,
          message: sanitizeDiagnosticMessage(payload?.message || '阿里云盘拒绝该操作（请确认文件在资源库中且格式支持外链分享）'),
        };
      }
      if (parsed.status === 429) {
        return {
          ok: false,
          code: 'RATE_LIMITED',
          mode: 'live_http',
          provider: 'aliyun',
          api_code: payload?.code || '',
          http_status: 429,
          data: payload ?? {},
          message: sanitizeDiagnosticMessage(payload?.message || '阿里云盘触发频控 HTTP 429'),
        };
      }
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
    const rawPid = String(parentFileId ?? '').trim();
    const normalizedPid = !rawPid || rawPid === '0' || rawPid === '/' ? 'root' : rawPid;
    const res = await this._requestJson('POST', '/adrive/v3/file/list', {
      body: { drive_id: this._driveId, parent_file_id: normalizedPid, limit: Math.max(1, Math.min(200, Number(limit || 100))), marker, all: false },
    });
    if (!res.ok) return res;
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'aliyun',
      drive_id: this._driveId,
      parent_file_id: normalizedPid,
      next_marker: String(res.data?.next_marker || ''),
      files: items.map((f) => ({ file_id: String(f.file_id || ''), fid: String(f.file_id || ''), file_name: String(f.name || ''), dir: f.type === 'folder', size: Number(f.size || 0) })),
    };
  }

  /** 阿里云盘原生全盘搜索：POST /adrive/v3/file/search */
  async searchFiles({ query = '', limit = 100, marker = '' } = {}) {
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const keyword = String(query || '').trim();
    if (!keyword) {
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', query: '', files: [], total: 0 };
    }
    const escaped = keyword.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const safeLimit = Math.max(1, Math.min(100, Number(limit || 100)));
    const res = await this._requestJson('POST', '/adrive/v3/file/search', {
      body: {
        drive_id: this._driveId,
        limit: safeLimit,
        query: `name match '${escaped}'`,
        order_by: 'updated_at DESC',
        ...(marker ? { marker } : {}),
      },
    });
    if (!res.ok) return res;
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    const files = items.map((f) => ({
      file_id: String(f.file_id || ''),
      fid: String(f.file_id || ''),
      file_name: String(f.name || ''),
      pdir_fid: String(f.parent_file_id || 'root'),
      parent_file_id: String(f.parent_file_id || 'root'),
      dir: f.type === 'folder',
      size: Number(f.size || 0),
      updated_at: f.updated_at ? Date.parse(f.updated_at) || 0 : 0,
      mod_time: String(f.updated_at || ''),
    }));
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'aliyun',
      drive_id: this._driveId,
      query: keyword,
      next_marker: String(res.data?.next_marker || ''),
      files,
      total: files.length,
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

  async transferShareUrl({ shareUrl, passcode = '', toParentFileId = 'root', cleanAds = true, selectedFids = [] } = {}) {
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
    const selList = Array.isArray(selectedFids) ? selectedFids.filter(Boolean) : [];
    const targetItems =
      selList.length > 0
        ? selList.map((s) => ({
            file_id: typeof s === 'object' ? String(s.fid || s.file_id || s.fileId || '') : String(s || ''),
            name: typeof s === 'object' ? String(s.name || '') : '',
          })).filter((x) => x.file_id)
        : cleanAds
          ? allItems.filter((f) => !isCloudAdFileName(f.name))
          : allItems;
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
      headers: { 'x-canary': 'client=web,app=adrive,version=v4.9.0' },
      body: { drive_id: this._driveId, file_id_list: list, share_pwd: String(passcode || '').trim(), expiration: String(expiration || ''), share_name: String(title || '').trim() },
    });
    if (!res.ok) {
      const errBlob = `${res.code || ''} ${res.api_code || ''} ${res.message || ''} ${res.data?.code || ''} ${res.data?.message || ''}`;
      if (/share_link\s*create\s*daily\s*limit\s*exceeded|DailyLimitExceeded|daily[\s_.-]*limit/i.test(errBlob)) {
        return {
          ok: false,
          code: 'ALIYUN_SHARE_DAILY_LIMIT',
          mode: 'live_http',
          provider: 'aliyun',
          api_code: res.api_code || res.data?.code || '',
          http_status: res.http_status || 429,
          message: '文件已安全存入阿里云盘（今日公开分享建链已达阿里官方每日上限，明日可在 05 云盘管理一键补建链）',
        };
      }
      if (/with extension .* share not allowed|FileExtensionNotSupported|ShareLinkForbidden/i.test(errBlob)) {
        return {
          ok: false,
          code: 'ALIYUN_SHARE_EXT_FORBIDDEN',
          mode: 'live_http',
          provider: 'aliyun',
          http_status: res.http_status || 400,
          message: '阿里云盘官方禁止公开分享该类型文件后缀（如 .zip/.rar/.exe），文件已安全存入您的阿里云盘',
        };
      }
      return res;
    }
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

  async moveFiles({ fileIds = [], fids = [], toParentFileId = 'root', targetDirId = '' } = {}) {
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', moved_fids: [], skipped: true };
    const destId = String(targetDirId || toParentFileId || 'root').trim() || 'root';
    const moved = [];
    for (const fileId of list) {
      const res = await this._requestJson('POST', '/adrive/v2/file/move', {
        body: { drive_id: this._driveId, file_id: fileId, to_parent_file_id: destId, auto_rename: true },
      });
      if (!res.ok) return res;
      moved.push(fileId);
    }
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', moved_fids: moved, to_parent_file_id: destId };
  }

  async uploadLocalFile({ localPath, toParentFileId = 'root', fileName = '', onProgress = null } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('aliyun');
    const targetPath = String(localPath || '').trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, code: 'FILE_NOT_FOUND', mode: 'live_http', provider: 'aliyun', message: `待上传本地文件不存在: ${targetPath}` };
    }
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;

    const finalName = String(fileName || path.basename(targetPath)).trim();
    const { size, sha1 } = await computeFileHashes(targetPath);
    const partSize = 10 * 1024 * 1024;
    const totalParts = Math.max(1, Math.ceil(size / partSize));
    const partInfoList = Array.from({ length: totalParts }, (_, i) => ({ part_number: i + 1 }));

    const effectiveToken = String(tokenRes.access_token || this._accessToken || '');
    const proofRange = computeAliyunProofRange(effectiveToken, size);
    const proofBuf = proofRange.length > 0 ? readFileSlice(targetPath, proofRange.offset, proofRange.length) : Buffer.alloc(0);
    const proofCode = encodeAliyunProofCode(proofBuf);

    const baseCreateBody = {
      drive_id: this._driveId,
      parent_file_id: String(toParentFileId || 'root'),
      name: finalName,
      type: 'file',
      check_name_mode: 'auto_rename',
      size,
      part_info_list: partInfoList,
    };

    let createRes = await this._requestJson('POST', '/adrive/v2/file/createWithFolders', {
      body: {
        ...baseCreateBody,
        content_hash: sha1.toUpperCase(),
        content_hash_name: 'sha1',
        proof_code: proofCode,
        proof_version: 'v1',
      },
    });
    if (!createRes.ok && /proof|PreHashMatched|Rapid/i.test(`${createRes.code || ''} ${createRes.message || ''}`)) {
      // 若秒传 proof 校验受上游策略限制，自动降级为不带 content_hash 的纯分片直传保底
      createRes = await this._requestJson('POST', '/adrive/v2/file/createWithFolders', {
        body: baseCreateBody,
      });
    }
    if (!createRes.ok) return createRes;

    const d = createRes.data || {};
    const fileId = String(d.file_id || '').trim();
    if (d.rapid_upload === true) {
      if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', rapid_upload: true, file_id: fileId, fid: fileId, file_name: finalName, size, sha1 };
    }

    const uploadId = String(d.upload_id || '').trim();
    const returnedParts = Array.isArray(d.part_info_list) ? d.part_info_list : [];
    if (!fileId || !uploadId || returnedParts.length === 0) {
      return { ok: false, code: 'ALIYUN_UPLOAD_PRE_INCOMPLETE', mode: 'live_http', provider: 'aliyun', message: '阿里云盘预上传未返回完整分片 URL' };
    }

    let uploadedBytes = 0;
    for (let i = 0; i < returnedParts.length; i++) {
      const partUrl = String(returnedParts[i]?.upload_url || '').trim();
      const offset = i * partSize;
      const sliceLen = Math.min(partSize, Math.max(0, size - offset));
      const chunkBuf = sliceLen > 0 ? readFileSlice(targetPath, offset, sliceLen) : Buffer.alloc(0);
      // 阿里云盘 OSS 预签名 URL 的 Content-Type 签名为空字符串，严禁传 Content-Type 头，否则必报 403 SignatureDoesNotMatch
      const putRaw = await this.httpClient(partUrl, {
        method: 'PUT',
        headers: {},
        body: chunkBuf,
        timeoutMs: Math.max(this.timeoutMs, 60000),
      });
      const putParsed = await readHttpResponse(putRaw);
      if (!putParsed.ok) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'aliyun', part_number: i + 1, http_status: putParsed.status, message: `阿里云盘分片 ${i + 1}/${returnedParts.length} 上传失败 HTTP ${putParsed.status}` };
      }
      uploadedBytes += chunkBuf.length;
      if (onProgress) onProgress({ uploadedBytes, totalBytes: size, percent: size > 0 ? Math.min(99, Math.round((uploadedBytes / size) * 100)) : 99 });
    }

    const completeRes = await this._requestJson('POST', '/v2/file/complete', {
      body: { drive_id: this._driveId, file_id: fileId, upload_id: uploadId },
    });
    if (!completeRes.ok) return completeRes;
    if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'aliyun',
      rapid_upload: false,
      file_id: String(completeRes.data?.file_id || fileId),
      fid: String(completeRes.data?.file_id || fileId),
      file_name: finalName,
      size,
      sha1,
      parts_count: returnedParts.length,
    };
  }

  /** 阿里云盘零落盘纯内存分片直传（SHA1 优先秒传 + 10MB 滑动内存分片 PUT） */
  async uploadFromStreamSource({
    fileName = '',
    size = 0,
    sha1 = '',
    mimeType = '',
    toParentFileId = 'root',
    readChunk = null,
    onProgress = null,
  } = {}) {
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const finalName = String(fileName || '').trim();
    if (!finalName || !sha1 || typeof readChunk !== 'function') {
      return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'aliyun', message: '阿里云盘零落盘上传缺少 fileName/sha1 或 readChunk' };
    }
    const totalSize = Math.max(0, Number(size || 0));
    const partSize = 10 * 1024 * 1024;
    const totalParts = Math.max(1, Math.ceil(totalSize / partSize));
    const partInfoList = Array.from({ length: totalParts }, (_, i) => ({ part_number: i + 1 }));

    const effectiveToken = String(tokenRes.access_token || this._accessToken || '');
    const proofRange = computeAliyunProofRange(effectiveToken, totalSize);
    let proofCode = '';
    if (proofRange.length > 0) {
      try {
        const rawProof = await readChunk(proofRange.offset, proofRange.length);
        proofCode = encodeAliyunProofCode(rawProof);
      } catch {
        proofCode = '';
      }
    }

    const baseCreateBody = {
      drive_id: this._driveId,
      parent_file_id: String(toParentFileId || 'root'),
      name: finalName,
      type: 'file',
      check_name_mode: 'auto_rename',
      size: totalSize,
      part_info_list: partInfoList,
    };

    let createRes = await this._requestJson('POST', '/adrive/v2/file/createWithFolders', {
      body: {
        ...baseCreateBody,
        content_hash: sha1.toUpperCase(),
        content_hash_name: 'sha1',
        proof_code: proofCode,
        proof_version: 'v1',
      },
    });
    if (!createRes.ok && /proof|PreHashMatched|Rapid/i.test(`${createRes.code || ''} ${createRes.message || ''}`)) {
      createRes = await this._requestJson('POST', '/adrive/v2/file/createWithFolders', {
        body: baseCreateBody,
      });
    }
    if (!createRes.ok) return createRes;

    const d = createRes.data || {};
    const fileId = String(d.file_id || '').trim();
    if (d.rapid_upload === true) {
      if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
      return {
        ok: true,
        code: 'OK',
        mode: 'live_http',
        provider: 'aliyun',
        rapid_upload: true,
        transferMode: 'zero_disk_instant',
        localDiskPeakBytes: 0,
        file_id: fileId,
        fid: fileId,
        file_name: finalName,
        size: totalSize,
        sha1,
      };
    }

    const uploadId = String(d.upload_id || '').trim();
    const returnedParts = Array.isArray(d.part_info_list) ? d.part_info_list : [];
    if (!fileId || !uploadId || returnedParts.length === 0) {
      return { ok: false, code: 'ALIYUN_UPLOAD_PRE_INCOMPLETE', mode: 'live_http', provider: 'aliyun', message: '阿里云盘预上传未返回完整分片 URL' };
    }

    let uploadedBytes = 0;
    for (let i = 0; i < returnedParts.length; i++) {
      const partUrl = String(returnedParts[i]?.upload_url || '').trim();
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
          provider: 'aliyun',
          part_number: i + 1,
          message: sanitizeDiagnosticMessage(err?.message || err || `读取阿里云盘零落盘分片 ${i + 1} 失败`),
        };
      }
      // 阿里云盘 OSS 预签名 URL 签名 Content-Type 为空字符串，禁止传 Content-Type 防止 403 SignatureDoesNotMatch
      const putRaw = await this.httpClient(partUrl, {
        method: 'PUT',
        headers: {},
        body: chunkBuf,
        timeoutMs: Math.max(this.timeoutMs, 120000),
      });
      const putParsed = await readHttpResponse(putRaw);
      if (!putParsed.ok) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'aliyun', part_number: i + 1, http_status: putParsed.status, message: `阿里云盘零落盘分片 ${i + 1}/${returnedParts.length} 上传失败 HTTP ${putParsed.status}` };
      }
      uploadedBytes += chunkBuf.length;
      if (onProgress) onProgress({ uploadedBytes, totalBytes: totalSize, percent: totalSize > 0 ? Math.min(99, Math.round((uploadedBytes / totalSize) * 100)) : 99 });
    }

    const completeRes = await this._requestJson('POST', '/v2/file/complete', {
      body: { drive_id: this._driveId, file_id: fileId, upload_id: uploadId },
    });
    if (!completeRes.ok) return completeRes;
    if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'aliyun',
      rapid_upload: false,
      transferMode: 'zero_disk_stream',
      localDiskPeakBytes: 0,
      file_id: String(completeRes.data?.file_id || fileId),
      fid: String(completeRes.data?.file_id || fileId),
      file_name: finalName,
      size: totalSize,
      sha1,
      parts_count: returnedParts.length,
    };
  }

  async listSavedFiles({ parentFileId = 'root', savedFids = [], cleanAds = true, maxDepth = 4 } = {}) {
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const files = [];
    const allowedSet = Array.isArray(savedFids) && savedFids.length > 0 ? new Set(savedFids.map(String)) : null;

    const walk = async (dirId, prefix, depth, filterSet) => {
      if (depth > maxDepth) return { ok: true };
      const listed = await this.listDir({ parentFileId: dirId, limit: 200 });
      if (!listed.ok) return listed;
      for (const f of listed.files || []) {
        if (filterSet && !filterSet.has(String(f.file_id || f.fid))) continue;
        if (cleanAds && !f.dir && isCloudAdFileName(f.file_name)) continue;
        const relPath = prefix ? `${prefix}/${f.file_name}` : f.file_name;
        if (f.dir) {
          const sub = await walk(f.file_id || f.fid, relPath, depth + 1, null);
          if (!sub.ok) return sub;
        } else {
          files.push({ fid: String(f.file_id || f.fid), file_id: String(f.file_id || f.fid), file_name: String(f.file_name), relPath, size: Number(f.size || 0) });
        }
      }
      return { ok: true };
    };

    const walked = await walk(String(parentFileId || 'root'), '', 0, allowedSet);
    if (!walked.ok) return walked;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'aliyun', files, totalBytes: files.reduce((s, f) => s + Number(f.size || 0), 0) };
  }

  async getDownloadUrl(fid) {
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;
    const fileId = typeof fid === 'object' && fid !== null ? String(fid.file_id || fid.fid || '').trim() : String(fid || '').trim();
    if (!fileId) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'aliyun', message: 'file_id 不能为空' };
    const res = await this._requestJson('POST', '/v2/file/get_download_url', {
      body: { drive_id: this._driveId, file_id: fileId, expire_sec: 14400 },
    });
    if (!res.ok) return res;
    const downloadUrl = String(res.data?.url || res.data?.download_url || '').trim();
    if (!downloadUrl) return { ok: false, code: 'ALIYUN_DOWNLOAD_URL_MISSING', mode: 'live_http', provider: 'aliyun', message: '阿里云盘未返回有效文件下载直链' };
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'aliyun',
      fid: fileId,
      size: Number(res.data?.size || 0),
      download_url: downloadUrl,
      headers: {
        Referer: 'https://www.alipan.com/',
        'User-Agent': DEFAULT_BROWSER_UA,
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
      provider: 'aliyun',
    });
  }
}
