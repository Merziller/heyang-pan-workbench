/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【中国移动云盘纯 HTTP 适配器 (server/cloud/caiyun.mjs)】
 * 协议参考 MIT 开源项目 ucmao/pan-relay（详见 NOTICE.md），原生 node:crypto AES-128-CBC + mcloud-sign。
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
  truncateNameByUtf8Bytes,
  unconfiguredResult,
} from './base.mjs';

export const CAIYUN_DEFAULT_PERSONAL_BASE_URL = 'https://personal-kd-njs.yun.139.com';
export const CAIYUN_DEFAULT_SHARE_BASE_URL = 'https://share-kd-njs.yun.139.com';
export const CAIYUN_DEFAULT_ORCH_BASE_URL = 'https://yun.139.com';
export const CAIYUN_DEFAULT_AES_KEY = 'PVGDwmcvfs1uV3d1';

export function randomAlphaNum(length = 16) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += chars[bytes[i] % chars.length];
  return out;
}

function normalizeAes128KeyOrIv(raw, fallback) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || fallback), 'utf8');
  if (buf.length === 16) return buf;
  const out = Buffer.alloc(16);
  buf.copy(out, 0, 0, Math.min(16, buf.length));
  return out;
}

export function aes128CbcEncryptBase64(plainData, keyStr = CAIYUN_DEFAULT_AES_KEY, ivStr = keyStr) {
  const key = normalizeAes128KeyOrIv(keyStr, CAIYUN_DEFAULT_AES_KEY);
  const iv = normalizeAes128KeyOrIv(ivStr, CAIYUN_DEFAULT_AES_KEY);
  const text = typeof plainData === 'string' ? plainData : JSON.stringify(plainData);
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([cipher.update(Buffer.from(text, 'utf8')), cipher.final()]).toString('base64');
}

export function aes128CbcDecryptBase64(cipherBase64, keyStr = CAIYUN_DEFAULT_AES_KEY, ivStr = keyStr) {
  const key = normalizeAes128KeyOrIv(keyStr, CAIYUN_DEFAULT_AES_KEY);
  const iv = normalizeAes128KeyOrIv(ivStr, CAIYUN_DEFAULT_AES_KEY);
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([
    decipher.update(Buffer.from(String(cipherBase64 || '').trim(), 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function computeCaiyunMcloudSign(bodyObj = {}, { timestamp = '', randStr = '' } = {}) {
  // 移动云盘网关按 UTC+8 北京时间校验 mcloud-sign 时间戳
  const ts =
    String(timestamp || '').trim() ||
    new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  const rand = String(randStr || '').trim() || randomAlphaNum(16);
  const encoded = encodeURIComponent(canonicalJson(bodyObj || {}));
  const sortedChars = encoded.split('').sort().join('');
  const b64 = Buffer.from(sortedChars, 'utf8').toString('base64');
  const part1 = crypto.createHash('md5').update(b64, 'utf8').digest('hex');
  const part2 = crypto.createHash('md5').update(`${ts}:${rand}`, 'utf8').digest('hex');
  const sig = crypto.createHash('md5').update(`${part1}${part2}`, 'utf8').digest('hex').toUpperCase();
  return { timestamp: ts, randStr: rand, signature: sig, headerValue: `${ts},${rand},${sig}` };
}

export function parseCaiyunShareUrl(shareUrl) {
  const raw = String(shareUrl || '').trim();
  const m =
    /yun\.139\.com\/shareweb\/#\/w\/i\/([A-Za-z0-9_-]{6,64})/i.exec(raw) ||
    /caiyun\.139\.com\/(?:m|w)\/i\??\/?([A-Za-z0-9_-]{6,64})/i.exec(raw) ||
    /yun\.139\.com\/link\/w\/i\/([A-Za-z0-9_-]{6,64})/i.exec(raw);
  if (!m) return { ok: false, linkId: '', passcode: '' };
  const pwdMatch = /[?&](?:pwd|passwd|code)=([A-Za-z0-9]{4,8})/i.exec(raw);
  return { ok: true, linkId: m[1], passcode: pwdMatch ? pwdMatch[1] : '' };
}

function extractAccountFromBasicAuth(authToken) {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(String(authToken || '').trim());
  if (!m) return '';
  try {
    const parts = Buffer.from(m[1], 'base64').toString('utf8').split(':');
    return parts.length >= 2 ? parts[1] : '';
  } catch {
    return '';
  }
}

export class CaiyunPanHttpProvider extends BaseNetdiskProvider {
  constructor({
    credential = null,
    getCredential = null,
    authToken = '',
    account = '',
    cookie = '',
    personalBaseUrl = CAIYUN_DEFAULT_PERSONAL_BASE_URL,
    shareBaseUrl = CAIYUN_DEFAULT_SHARE_BASE_URL,
    httpClient = null,
    timeoutMs = 15000,
    onCredentialRotated = null,
  } = {}) {
    super({ provider: 'caiyun', httpClient, timeoutMs, onCredentialRotated });
    this._staticCred = credential && typeof credential === 'object' ? { ...credential } : null;
    this._getCredential = typeof getCredential === 'function' ? getCredential : null;
    this._authToken = String(authToken || this._staticCred?.auth_token || this._staticCred?.authorization || '').trim();
    this._account = String(account || this._staticCred?.account || '').trim();
    this._cookie = String(cookie || this._staticCred?.cookie || '').trim();
    this._mcloudSkey = String(this._staticCred?.mcloud_skey || '').trim();
    this._mcloudClient = String(this._staticCred?.mcloud_client || '').trim();
    this._mcloudChannel = String(this._staticCred?.mcloud_channel || '').trim();
    this._deviceInfo = String(this._staticCred?.x_deviceinfo || '').trim();
    this.personalBaseUrl = trimTrailingSlash(personalBaseUrl || CAIYUN_DEFAULT_PERSONAL_BASE_URL);
    this.shareBaseUrl = trimTrailingSlash(shareBaseUrl || CAIYUN_DEFAULT_SHARE_BASE_URL);
    this.orchBaseUrl = CAIYUN_DEFAULT_ORCH_BASE_URL;
    this._knownFolderIds = new Set();
  }

  getCapabilities() {
    return {
      ...super.getCapabilities(),
      uploadLocal: true,
      downloadDirect: true,
    };
  }

  _resolveAuthMaterial() {
    let authToken = this._authToken;
    let account = this._account;
    let cookie = this._cookie;
    let mcloudSkey = this._mcloudSkey;
    let mcloudClient = this._mcloudClient;
    let mcloudChannel = this._mcloudChannel;
    let deviceInfo = this._deviceInfo;
    if (!authToken && this._getCredential) {
      const raw = this._getCredential();
      if (raw && typeof raw === 'object') {
        authToken = String(raw.auth_token || raw.authorization || raw.token || '').trim();
        account = String(raw.account || account || '').trim();
        cookie = String(raw.cookie || cookie || '').trim();
        mcloudSkey = String(raw.mcloud_skey || mcloudSkey || '').trim();
        mcloudClient = String(raw.mcloud_client || mcloudClient || '').trim();
        mcloudChannel = String(raw.mcloud_channel || mcloudChannel || '').trim();
        deviceInfo = String(raw.x_deviceinfo || deviceInfo || '').trim();
      } else if (typeof raw === 'string' && raw.trim()) {
        authToken = raw.trim();
      }
      if (authToken) this._authToken = authToken;
      if (account) this._account = account;
      if (cookie) this._cookie = cookie;
      if (mcloudSkey) this._mcloudSkey = mcloudSkey;
      if (mcloudClient) this._mcloudClient = mcloudClient;
      if (mcloudChannel) this._mcloudChannel = mcloudChannel;
      if (deviceInfo) this._deviceInfo = deviceInfo;
    }
    if (!account && cookie) {
      const mAcc = /(?:^|;\s*)ORCHES-C-ACCOUNT=([^;]+)/i.exec(cookie);
      if (mAcc) account = decodeURIComponent(mAcc[1]).trim();
    }
    if (!authToken && cookie) {
      const mTok = /(?:^|;\s*)ORCHES-C-TOKEN=([^;]+)/i.exec(cookie);
      if (mTok) {
        const rawTok = decodeURIComponent(mTok[1]).trim();
        authToken = account ? `Basic ${Buffer.from(`pc:${account}:${rawTok}`, 'utf8').toString('base64')}` : rawTok;
      }
    }
    if (authToken && !/^Basic\s+/i.test(authToken) && !/^Bearer\s+/i.test(authToken)) {
      if (account && authToken.includes('|')) {
        authToken = `Basic ${Buffer.from(`pc:${account}:${authToken}`, 'utf8').toString('base64')}`;
      } else {
        authToken = `Basic ${authToken}`;
      }
    }
    if (!account && authToken) account = extractAccountFromBasicAuth(authToken);
    return { authToken, account, cookie, mcloudSkey, mcloudClient, mcloudChannel, deviceInfo };
  }

  hasCredential() {
    const auth = this._resolveAuthMaterial();
    return Boolean(auth.authToken || auth.cookie);
  }

  _buildCaiyunHeaders(bodyObj, auth, { isHcy = true } = {}) {
    const sign = computeCaiyunMcloudSign(bodyObj);
    const baseHeaders = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json;charset=UTF-8',
      Authorization: auth.authToken,
      'mcloud-sign': sign.headerValue,
      'mcloud-channel': auth.mcloudChannel || '1000101',
      'mcloud-client': auth.mcloudClient || '10701',
      'mcloud-route': '001',
      'mcloud-version': '7.14.0',
      'x-m4c-caller': 'PC',
      'x-m4c-src': '10002',
      'x-inner-ntwk': '2',
      'x-yun-svc-type': '1',
      'x-SvcType': '1',
      'x-yun-module-type': '100',
      'x-yun-app-channel': '10000034',
      'x-yun-channel-source': '10000034',
      'x-huawei-channelSrc': '10000034',
      'x-yun-api-version': 'v1',
      'x-yun-client-info': auth.deviceInfo || '||9|7.14.0|chrome|131.0.0.0|||windows 10||zh-CN|||Y2hyb21l||',
      'x-deviceinfo': auth.deviceInfo || '||9|12.27.0|chrome|131.0.0.0|||windows 10||zh-CN|||',
      'INNER-HCY-ROUTER-HTTPS': '1',
      'CMS-DEVICE': 'default',
      'User-Agent': DEFAULT_BROWSER_UA,
      Referer: 'https://yun.139.com/w/',
      Origin: 'https://yun.139.com',
    };
    if (!isHcy) {
      if (auth.mcloudSkey) baseHeaders['mcloud-skey'] = auth.mcloudSkey;
      if (auth.cookie) baseHeaders.Cookie = auth.cookie;
    }
    return baseHeaders;
  }

  async _requestPersonal(endpointPath, bodyObj = {}, { baseUrl = this.personalBaseUrl, isHcy = true } = {}) {
    const auth = this._resolveAuthMaterial();
    if (!auth.authToken) return unconfiguredResult('caiyun', '未配置移动云盘 auth_token');
    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const url = `${trimTrailingSlash(baseUrl || this.personalBaseUrl)}${cleanPath}`;
    const headers = this._buildCaiyunHeaders(bodyObj, auth, { isHcy });
    try {
      const raw = await this.httpClient(url, { method: 'POST', headers, body: JSON.stringify(bodyObj), timeoutMs: this.timeoutMs });
      const parsed = await readHttpResponse(raw);
      const payload = parsed.json;
      if (parsed.status === 401 || parsed.status === 403) {
        return { ok: false, code: 'AUTH_EXPIRED', mode: 'live_http', provider: 'caiyun', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.message || `移动云盘鉴权失败 HTTP ${parsed.status}`) };
      }
      if (parsed.status === 429) return { ok: false, code: 'RATE_LIMITED', mode: 'live_http', provider: 'caiyun', http_status: 429, message: '移动云盘触发频控 HTTP 429' };
      if (!parsed.ok || !payload || typeof payload !== 'object') {
        return { ok: false, code: 'UPSTREAM_ERROR', mode: 'live_http', provider: 'caiyun', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.message || `移动云盘异常 HTTP ${parsed.status}`) };
      }
      if (payload.success === false || (payload.code && payload.code !== '0000' && payload.code !== 0 && payload.code !== '0')) {
        const isAuth = /auth|token|login|10001|04000005|401/i.test(String(payload.code || '') + String(payload.message || ''));
        return { ok: false, code: isAuth ? 'AUTH_EXPIRED' : 'CAIYUN_API_ERROR', mode: 'live_http', provider: 'caiyun', api_code: payload.code, http_status: parsed.status, message: sanitizeDiagnosticMessage(payload.message || `移动云盘错误 code=${payload.code}`) };
      }
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', http_status: parsed.status, data: payload.data ?? payload };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'caiyun', message: sanitizeDiagnosticMessage(err?.message || err) };
    }
  }

  async checkAuthAndQuota() {
    const auth = this._resolveAuthMaterial();
    if (!auth.authToken) return unconfiguredResult('caiyun', '未配置移动云盘 auth_token');

    // 1. 优先调用现网标准 orchestration getDiskInfo（支持实盘直接返回 MB 容量）
    const isDefaultHost = this.personalBaseUrl === CAIYUN_DEFAULT_PERSONAL_BASE_URL;
    if (isDefaultHost && auth.account) {
      const orchRes = await this._requestPersonal(
        '/orchestration/personalCloud/user/v1.0/getDiskInfo',
        { commonAccountInfo: { account: auth.account, accountType: 1 } },
        { baseUrl: this.orchBaseUrl, isHcy: false }
      );
      if (orchRes.ok && orchRes.data?.diskInfo) {
        const di = orchRes.data.diskInfo;
        const diskSizeRaw = Number(di.diskSize || 0);
        const freeSizeRaw = Number(di.freeDiskSize ?? 0);
        // 移动云盘 diskInfo 字段单位为 MB（例如 10240 = 10GB）
        const unit = diskSizeRaw > 0 && diskSizeRaw < 1e9 ? 1024 * 1024 : 1;
        const total = Math.round(diskSizeRaw * unit);
        const free = Math.max(0, Math.min(total || Infinity, Math.round(freeSizeRaw * unit)));
        const used = Math.max(0, total - free);
        return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', authenticated: true, total_capacity: total, use_capacity: used, free_capacity: free, total, used, free };
      }
    }

    // 2. 兼容 /hcy/file/getDiskInfo（用于单测或旧版网关）
    const res = await this._requestPersonal('/hcy/file/getDiskInfo', { commonAccountInfo: { account: auth.account } });
    if (!res.ok) return res;
    const d = res.data || {};
    const cap = d.cloudCapacityInfo || d.personalDiskCapacity || d.diskCapacity || d;
    const total = Number(d.totalSize ?? d.total_size ?? cap.totalSize ?? cap.total_size ?? 0);
    const used = Number(d.usedSize ?? d.used_size ?? cap.usedSize ?? cap.used_size ?? 0);
    const free = Math.max(0, total - used);
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', authenticated: true, total_capacity: total, use_capacity: used, free_capacity: free, total, used, free };
  }

  async listDir({ parentFileId = '/', pageSize = 100, pageCursor = '' } = {}) {
    const rawPid = String(parentFileId ?? '').trim();
    const normalizedPid = !rawPid || rawPid === '0' || rawPid === 'root' ? '/' : rawPid;
    const res = await this._requestPersonal('/hcy/file/list', {
      parentFileId: normalizedPid,
      pageInfo: { pageSize: Math.max(1, Math.min(200, Number(pageSize || 100))), pageCursor: String(pageCursor || '') },
      orderBy: 'updated_at',
      orderDirection: 'DESC',
    });
    if (!res.ok) return res;
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    for (const f of items) {
      if (f.type === 'folder' && (f.fileId || f.id)) {
        this._knownFolderIds.add(String(f.fileId || f.id));
      }
    }
    const nextCursor = String(res.data?.nextPageCursor || res.data?.nextCursor || res.data?.pageInfo?.pageCursor || '');
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'caiyun',
      parent_file_id: normalizedPid,
      next_cursor: nextCursor && nextCursor !== String(pageCursor || '') ? nextCursor : '',
      files: items.map((f) => ({
        file_id: String(f.fileId || f.id || ''),
        fid: String(f.fileId || f.id || ''),
        file_name: String(f.name || ''),
        dir: f.type === 'folder',
        size: Number(f.size || 0),
        systemDir: Boolean(f.systemDir || f.system_dir),
      })),
    };
  }

  /** 移动云盘原生全盘搜索尝试：POST /hcy/file/search（失败时由 file-manager 自动降级 BFS） */
  async searchFiles({ query = '', parentFileId = '/', limit = 100, pageCursor = '' } = {}) {
    const auth = this._resolveAuthMaterial();
    if (!auth.authToken) return unconfiguredResult('caiyun', '未配置移动云盘 auth_token');
    const keyword = String(query || '').trim();
    if (!keyword) {
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', query: '', files: [], total: 0 };
    }
    const rawPid = String(parentFileId ?? '').trim();
    const normalizedPid = !rawPid || rawPid === '0' || rawPid === 'root' ? '/' : rawPid;
    const safeLimit = Math.max(1, Math.min(200, Number(limit || 100)));
    const res = await this._requestPersonal('/hcy/file/search', {
      keyword,
      parentFileId: normalizedPid,
      pageInfo: { pageSize: safeLimit, pageCursor: String(pageCursor || '') },
    });
    if (!res.ok) return res;
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'caiyun',
      query: keyword,
      files: items.map((f) => ({
        file_id: String(f.fileId || f.id || ''),
        fid: String(f.fileId || f.id || ''),
        file_name: String(f.name || ''),
        pdir_fid: String(f.parentFileId || normalizedPid),
        dir: f.type === 'folder',
        size: Number(f.size || 0),
        mod_time: String(f.updatedAt || f.updated_at || ''),
        systemDir: Boolean(f.systemDir || f.system_dir),
      })),
      total: items.length,
    };
  }

  async ensureDir({ parentFileId = '/', dirName = '' } = {}) {
    const safeRaw = String(dirName || '').trim();
    if (!safeRaw) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'caiyun', message: 'dirName 不能为空' };
    const segments = safeRaw
      .split('/')
      .map((s) => truncateNameByUtf8Bytes(s.trim(), 180, { preserveExt: false, fallback: '' }))
      .filter(Boolean);
    let currentPid = String(parentFileId || '/');
    let last = null;
    for (const seg of segments) {
      const listed = await this.listDir({ parentFileId: currentPid, pageSize: 200 });
      if (!listed.ok) return listed;
      const found = listed.files.find((f) => f.dir && f.file_name === seg);
      if (found) {
        currentPid = found.file_id;
        if (found.file_id) this._knownFolderIds.add(String(found.file_id));
        last = { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', file_id: found.file_id, fid: found.file_id, file_name: seg, created: false };
      } else {
        const created = await this._requestPersonal('/hcy/file/create', { parentFileId: currentPid, name: seg, type: 'folder', fileRenameMode: 'refuse' });
        if (!created.ok) return created;
        const newId = String(created.data?.fileId || created.data?.id || '');
        currentPid = newId;
        if (newId) this._knownFolderIds.add(newId);
        last = { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', file_id: newId, fid: newId, file_name: seg, created: true };
      }
    }
    return last;
  }

  async transferShareUrl({ shareUrl, passcode = '', toParentFileId = '/', cleanAds = true, aesKey = '', selectedFids = [] } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('caiyun');
    const parsed = parseCaiyunShareUrl(shareUrl);
    if (!parsed.ok) return { ok: false, code: 'INVALID_SHARE_URL', mode: 'live_http', provider: 'caiyun', message: '无效的移动云盘分享链接' };

    const effectivePwd = String(passcode || parsed.passcode || '').trim();
    const sessionKey = String(aesKey || '').trim() || randomAlphaNum(16);
    const reqInner = { getOutLinkInfoReq: { account: '', linkID: parsed.linkId, passwd: effectivePwd, caSrt: 1, coSrt: 1, srtDr: 0, bNum: 1, pCaID: 'root', eNum: 100 } };
    const encryptedPayload = aes128CbcEncryptBase64(reqInner, sessionKey, sessionKey);

    let shareInfo;
    try {
      const raw = await this.httpClient(`${this.shareBaseUrl}/yun-share/richlifeApp/devapp/IOutLink/getOutLinkInfoV6`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', 'User-Agent': DEFAULT_BROWSER_UA, Referer: 'https://yun.139.com/shareweb/', 'x-svctype': '1', 'x-encrypt-key': sessionKey },
        body: JSON.stringify({ encrypted: encryptedPayload, key: sessionKey }),
        timeoutMs: this.timeoutMs,
      });
      const resParsed = await readHttpResponse(raw);
      if (!resParsed.ok) return { ok: false, code: resParsed.status === 429 ? 'RATE_LIMITED' : 'CAIYUN_SHARE_QUERY_FAILED', mode: 'live_http', provider: 'caiyun', http_status: resParsed.status, message: `移动云盘查询分享失败 HTTP ${resParsed.status}` };
      shareInfo = resParsed.json?.encrypted && typeof resParsed.json.encrypted === 'string'
        ? JSON.parse(aes128CbcDecryptBase64(resParsed.json.encrypted, sessionKey, sessionKey))
        : resParsed.json || {};
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'caiyun', message: sanitizeDiagnosticMessage(err?.message || err) };
    }

    const dataObj = shareInfo?.data || shareInfo || {};
    const allItems = [
      ...(Array.isArray(dataObj.caLst) ? dataObj.caLst : []).map((c) => ({ id: String(c.path || c.caID || ''), name: String(c.caName || ''), dir: true })),
      ...(Array.isArray(dataObj.coLst) ? dataObj.coLst : []).map((c) => ({ id: String(c.path || c.coID || ''), name: String(c.coName || ''), dir: false })),
    ].filter((x) => x.id);
    const selList = Array.isArray(selectedFids) ? selectedFids.filter(Boolean) : [];
    const targetItems =
      selList.length > 0
        ? selList.map((s) => ({
            id: typeof s === 'object' ? String(s.fid || s.fileId || s.id || '') : String(s || ''),
            name: typeof s === 'object' ? String(s.name || '') : '',
          })).filter((x) => x.id)
        : cleanAds
          ? allItems.filter((it) => !isCloudAdFileName(it.name))
          : allItems;
    if (targetItems.length === 0) return { ok: false, code: 'EMPTY_SHARE', mode: 'live_http', provider: 'caiyun', message: '移动云盘分享文件列表为空或已失效' };

    const saveRes = await this._requestPersonal('/hcy/file/batchSave', { linkID: parsed.linkId, passwd: effectivePwd, toParentFileId: String(toParentFileId || '/'), fileIdList: targetItems.map((i) => i.id) });
    if (!saveRes.ok) return saveRes;

    const savedIds = Array.isArray(saveRes.data?.savedFileIds)
      ? saveRes.data.savedFileIds.map(String)
      : Array.isArray(saveRes.data?.fileIdList)
        ? saveRes.data.fileIdList.map(String)
        : targetItems.map((i) => i.id);

    return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', link_id: parsed.linkId, to_parent_file_id: String(toParentFileId || '/'), source_fids: targetItems.map((i) => i.id), saved_fids: savedIds };
  }

  async createShareLink({ fileIds = [], fids = [], title = '', passcode = '', period = 0, isDir = undefined } = {}) {
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'caiyun', message: 'fileIds 不能为空' };

    const auth = this._resolveAuthMaterial();
    const isDefaultHost = this.personalBaseUrl === CAIYUN_DEFAULT_PERSONAL_BASE_URL;
    const dedicatedName = truncateNameByUtf8Bytes(String(title || '禾杨云盘资料').trim(), 120, { preserveExt: true, fallback: '禾杨云盘资料' });

    // 1. 现网标准移动云盘建外链端点：/orchestration/personalCloud-rebuild/outlink/v1.0/getOutLink
    if (isDefaultHost && auth.account) {
      let caIDLst = [];
      let coIDLst = [];
      if (isDir === true) {
        caIDLst = [...list];
      } else if (isDir === false) {
        coIDLst = [...list];
      } else {
        for (const id of list) {
          if (this._knownFolderIds.has(id)) caIDLst.push(id);
          else coIDLst.push(id);
        }
      }

      const callOutlink = async (caIds, coIds, effPeriod) => {
        const periodNum = Math.max(0, Number(effPeriod || 0));
        return this._requestPersonal(
          '/orchestration/personalCloud-rebuild/outlink/v1.0/getOutLink',
          {
            getOutLinkReq: {
              account: auth.account,
              caIDLst: caIds,
              coIDLst: coIds,
              dedicatedName,
              encrypt: 1,
              periodUnit: 1,
              period: periodNum,
              pubType: 1,
              subLinkType: 0,
              commonAccountInfo: { account: auth.account, accountType: 1 },
            },
          },
          { baseUrl: this.orchBaseUrl, isHcy: false }
        );
      };

      const extractOutlink = (res) => {
        if (!res?.ok) return { ok: false, res };
        const resultObj = res.data?.result || {};
        const rCode = String(resultObj.resultCode ?? '0');
        const rDesc = String(resultObj.resultDesc || res.data?.message || '').trim();
        const setArr = Array.isArray(res.data?.getOutLinkRes?.getOutLinkResSet) ? res.data.getOutLinkRes.getOutLinkResSet : [];
        const entry = setArr[0] || res.data?.getOutLinkRes || res.data || {};
        const shareUrl = String(entry.linkUrl || entry.linkUrlMin || entry.shareUrl || '').trim();
        const linkId = String(entry.linkID || entry.linkId || '').trim();
        const pwd = String(entry.passwd ?? passcode ?? '').trim();
        if (rCode === '0' && shareUrl) {
          return { ok: true, link_id: linkId, share_url: shareUrl, passcode: pwd };
        }
        return { ok: false, resultCode: rCode, resultDesc: rDesc, res };
      };

      // 优先尝试永久（period=0，若传入正天数则按天数）；若服务端不支持 period=0 自动降级 30 天；若目录/文件类型猜测相反则翻转重试 1 次
      let first = extractOutlink(await callOutlink(caIDLst, coIDLst, period));
      if (!first.ok && Number(period || 0) === 0 && /period|有效|期限|参数/i.test(String(first.resultDesc || first.res?.message || ''))) {
        first = extractOutlink(await callOutlink(caIDLst, coIDLst, 30));
      }
      if (!first.ok && isDir === undefined && list.length > 0 && (caIDLst.length === 0 || coIDLst.length === 0)) {
        const flippedCa = caIDLst.length > 0 ? [] : [...list];
        const flippedCo = coIDLst.length > 0 ? [] : [...list];
        const second = extractOutlink(await callOutlink(flippedCa, flippedCo, Number(period || 0) || 30));
        if (second.ok) first = second;
      }

      if (first.ok) {
        return {
          ok: true,
          code: 'OK',
          mode: 'live_http',
          provider: 'caiyun',
          link_id: first.link_id,
          share_url: first.share_url,
          passcode: first.passcode,
        };
      }

      const errText = sanitizeDiagnosticMessage(first.resultDesc || first.res?.message || `移动云盘建外链失败 (code=${first.resultCode || first.res?.http_status || 'unknown'})`);
      const isRealName = /实名|real.?name|认证/i.test(errText);
      return {
        ok: false,
        code: isRealName ? 'CAIYUN_REAL_NAME_REQUIRED' : 'CAIYUN_SHARE_FAILED',
        mode: 'live_http',
        provider: 'caiyun',
        api_code: first.resultCode || first.res?.api_code || '',
        http_status: first.res?.http_status || 200,
        message: isRealName ? '该移动云盘账号尚未完成实名认证，无法创建公开分享链' : errText,
      };
    }

    // 2. 兼容自定义测试桩或旧网关 /hcy/share/create
    const res = await this._requestPersonal('/hcy/share/create', { fileIdList: list, title: dedicatedName, passwd: String(passcode || '').trim(), period: Number(period || 0) });
    if (!res.ok) {
      const errText = sanitizeDiagnosticMessage(res.message || '移动云盘建外链失败');
      const isRealName = /实名|real.?name|认证/i.test(errText);
      return { ...res, code: isRealName ? 'CAIYUN_REAL_NAME_REQUIRED' : (res.code || 'CAIYUN_SHARE_FAILED') };
    }
    const linkId = String(res.data?.linkID || res.data?.linkId || '').trim();
    const shareUrl = String(res.data?.shareUrl || res.data?.url || (linkId ? `https://yun.139.com/shareweb/#/w/i/${linkId}` : '')).trim();
    if (!shareUrl) return { ok: false, code: 'CAIYUN_SHARE_URL_MISSING', mode: 'live_http', provider: 'caiyun', message: '移动云盘未返回有效分享链接' };
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', link_id: linkId, share_url: shareUrl, passcode: String(res.data?.passwd ?? passcode ?? '') };
  }

  async deleteFiles({ fileIds = [], fids = [] } = {}) {
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', deleted_fids: [], skipped: true };
    const res = await this._requestPersonal('/hcy/recyclebin/batchTrash', { fileIds: list });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', deleted_fids: list };
  }

  async renameFile({ fileId, fid, fileName } = {}) {
    const id = String(fileId || fid || '').trim();
    const safeName = truncateNameByUtf8Bytes(String(fileName || '').trim(), 180, { preserveExt: true, fallback: '' });
    if (!id || !safeName) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'caiyun', message: 'fileId 与 fileName 不能为空' };
    const res = await this._requestPersonal('/hcy/file/update', { fileId: id, name: safeName });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', fid: id, file_name: safeName };
  }

  async moveFiles({ fileIds = [], fids = [], toParentFileId = '/', targetDirId = '' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('caiyun');
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', moved_fids: [], skipped: true };
    const rawDest = String(targetDirId || toParentFileId || '/').trim();
    const destId = !rawDest || rawDest === '0' || rawDest === 'root' ? '/' : rawDest;
    const res = await this._requestPersonal('/hcy/file/batchMove', { fileIds: list, toParentFileId: destId });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', moved_fids: list, to_parent_file_id: destId };
  }

  async uploadLocalFile({ localPath, toParentFileId = '/', fileName = '', onProgress = null } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('caiyun');
    const targetPath = String(localPath || '').trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, code: 'FILE_NOT_FOUND', mode: 'live_http', provider: 'caiyun', message: `待上传本地文件不存在: ${targetPath}` };
    }
    const finalName = truncateNameByUtf8Bytes(String(fileName || path.basename(targetPath)).trim(), 180, { preserveExt: true, fallback: 'file' });
    const finalMime = guessMimeType(finalName);
    const { size, sha1, sha256 } = await computeFileHashes(targetPath);
    const contentHashUpper = String(sha256 || '').toUpperCase();
    const partSize = 10 * 1024 * 1024;
    const totalParts = Math.max(1, Math.ceil(size / partSize));
    const partInfos = Array.from({ length: totalParts }, (_, i) => ({
      partNumber: i + 1,
      partSize: Math.min(partSize, Math.max(0, size - i * partSize)),
    }));

    const createRes = await this._requestPersonal('/hcy/file/create', {
      parentFileId: String(toParentFileId || '/'),
      name: finalName,
      type: 'file',
      size,
      contentHash: contentHashUpper,
      contentHashAlgorithm: 'SHA256',
      fileRenameMode: 'auto_rename',
      partInfos,
    });
    if (!createRes.ok) return createRes;

    const d = createRes.data || {};
    const fileId = String(d.fileId || d.id || '').trim();
    if (d.rapidUpload === true) {
      if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', rapid_upload: true, file_id: fileId, fid: fileId, file_name: finalName, size, sha1, sha256 };
    }

    const uploadId = String(d.uploadId || '').trim();
    const returnedParts = Array.isArray(d.partInfos) ? d.partInfos : [];
    if (!fileId || !uploadId || returnedParts.length === 0) {
      return { ok: false, code: 'CAIYUN_UPLOAD_PRE_INCOMPLETE', mode: 'live_http', provider: 'caiyun', message: '移动云盘预上传未返回完整分片参数' };
    }

    let uploadedBytes = 0;
    for (let i = 0; i < returnedParts.length; i++) {
      const partUrl = String(returnedParts[i]?.uploadUrl || '').trim();
      const offset = i * partSize;
      const sliceLen = Math.min(partSize, Math.max(0, size - offset));
      const chunkBuf = sliceLen > 0 ? readFileSlice(targetPath, offset, sliceLen) : Buffer.alloc(0);
      const putRaw = await this.httpClient(partUrl, {
        method: 'PUT',
        headers: { 'Content-Type': finalMime },
        body: chunkBuf,
        timeoutMs: Math.max(this.timeoutMs, 60000),
      });
      const putParsed = await readHttpResponse(putRaw);
      if (!putParsed.ok) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'caiyun', part_number: i + 1, http_status: putParsed.status, message: `移动云盘分片 ${i + 1}/${returnedParts.length} 上传失败 HTTP ${putParsed.status}` };
      }
      uploadedBytes += chunkBuf.length;
      if (onProgress) onProgress({ uploadedBytes, totalBytes: size, percent: size > 0 ? Math.min(99, Math.round((uploadedBytes / size) * 100)) : 99 });
    }

    const completeRes = await this._requestPersonal('/hcy/file/complete', {
      fileId,
      uploadId,
      contentHash: contentHashUpper,
      contentHashAlgorithm: 'SHA256',
    });
    if (!completeRes.ok) return completeRes;
    if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'caiyun',
      rapid_upload: false,
      file_id: String(completeRes.data?.fileId || fileId),
      fid: String(completeRes.data?.fileId || fileId),
      file_name: finalName,
      size,
      sha1,
      sha256,
      parts_count: returnedParts.length,
    };
  }

  /**
   * 零落盘纯内存分片上传（Zero-Disk Stream Upload）：
   * 本地硬盘写入 0 B，使用真实 64 位 SHA256 优先尝试移动云盘秒传，未命中则按 10MB 分片从内存流逐片 PUT 直传。
   */
  async uploadFromStreamSource({
    fileName = '',
    size = 0,
    sha256 = '',
    sha1 = '',
    mimeType = '',
    toParentFileId = '/',
    readChunk = null,
    onProgress = null,
  } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('caiyun');
    const finalName = truncateNameByUtf8Bytes(String(fileName || 'stream_file').trim(), 180, { preserveExt: true, fallback: 'file' });
    const finalMime = String(mimeType || guessMimeType(finalName));
    const totalSize = Math.max(0, Number(size || 0));
    const emptySha256 = 'E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855';
    const contentHashUpper = String(sha256 || (totalSize === 0 ? emptySha256 : '')).trim().toUpperCase();
    if (!contentHashUpper || contentHashUpper.length !== 64) {
      return { ok: false, code: 'SHA256_REQUIRED', mode: 'live_http', provider: 'caiyun', message: '移动云盘零落盘上传需要 64 位 SHA256 哈希' };
    }
    const partSize = 10 * 1024 * 1024;
    const totalParts = Math.max(1, Math.ceil(totalSize / partSize));
    const partInfos = Array.from({ length: totalParts }, (_, i) => ({
      partNumber: i + 1,
      partSize: Math.min(partSize, Math.max(0, totalSize - i * partSize)),
    }));

    const createRes = await this._requestPersonal('/hcy/file/create', {
      parentFileId: String(toParentFileId || '/'),
      name: finalName,
      type: 'file',
      size: totalSize,
      contentHash: contentHashUpper,
      contentHashAlgorithm: 'SHA256',
      fileRenameMode: 'auto_rename',
      partInfos,
    });
    if (!createRes.ok) return createRes;

    const d = createRes.data || {};
    const fileId = String(d.fileId || d.id || '').trim();
    if (d.rapidUpload === true) {
      if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
      return {
        ok: true,
        code: 'OK',
        mode: 'live_http',
        provider: 'caiyun',
        transferMode: 'zero_disk_instant',
        localDiskPeakBytes: 0,
        rapid_upload: true,
        file_id: fileId,
        fid: fileId,
        file_name: finalName,
        size: totalSize,
        sha1,
        sha256: contentHashUpper.toLowerCase(),
      };
    }

    if (typeof readChunk !== 'function') {
      return { ok: false, code: 'STREAM_READER_MISSING', mode: 'live_http', provider: 'caiyun', message: '零落盘上传缺少分片读取器 readChunk' };
    }
    const uploadId = String(d.uploadId || '').trim();
    const returnedParts = Array.isArray(d.partInfos) ? d.partInfos : [];
    if (!fileId || !uploadId || returnedParts.length === 0) {
      return { ok: false, code: 'CAIYUN_UPLOAD_PRE_INCOMPLETE', mode: 'live_http', provider: 'caiyun', message: '移动云盘预上传未返回完整分片参数' };
    }

    let uploadedBytes = 0;
    for (let i = 0; i < returnedParts.length; i++) {
      const partUrl = String(returnedParts[i]?.uploadUrl || '').trim();
      const offset = i * partSize;
      const sliceLen = Math.min(partSize, Math.max(0, totalSize - offset));
      const chunkBuf = sliceLen > 0 ? await readChunk(offset, sliceLen) : Buffer.alloc(0);
      const putRaw = await this.httpClient(partUrl, {
        method: 'PUT',
        headers: { 'Content-Type': finalMime },
        body: chunkBuf,
        timeoutMs: Math.max(this.timeoutMs, 60000),
      });
      const putParsed = await readHttpResponse(putRaw);
      if (!putParsed.ok) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'caiyun', part_number: i + 1, http_status: putParsed.status, message: `移动云盘分片 ${i + 1}/${returnedParts.length} 零落盘上传失败 HTTP ${putParsed.status}` };
      }
      uploadedBytes += chunkBuf.length;
      if (onProgress) onProgress({ uploadedBytes, totalBytes: totalSize, percent: totalSize > 0 ? Math.min(99, Math.round((uploadedBytes / totalSize) * 100)) : 99 });
    }

    const completeRes = await this._requestPersonal('/hcy/file/complete', {
      fileId,
      uploadId,
      contentHash: contentHashUpper,
      contentHashAlgorithm: 'SHA256',
    });
    if (!completeRes.ok) return completeRes;
    if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'caiyun',
      transferMode: 'zero_disk_stream',
      localDiskPeakBytes: 0,
      rapid_upload: false,
      file_id: String(completeRes.data?.fileId || fileId),
      fid: String(completeRes.data?.fileId || fileId),
      file_name: finalName,
      size: totalSize,
      sha1,
      sha256: contentHashUpper.toLowerCase(),
      parts_count: returnedParts.length,
    };
  }

  async listSavedFiles({ parentFileId = '/', savedFids = [], cleanAds = true, maxDepth = 4 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('caiyun');
    const files = [];
    const allowedSet = Array.isArray(savedFids) && savedFids.length > 0 ? new Set(savedFids.map(String)) : null;

    const walk = async (dirId, prefix, depth, filterSet) => {
      if (depth > maxDepth) return { ok: true };
      const listed = await this.listDir({ parentFileId: dirId, pageSize: 200 });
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

    const walked = await walk(String(parentFileId || '/'), '', 0, allowedSet);
    if (!walked.ok) return walked;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', files, totalBytes: files.reduce((s, f) => s + Number(f.size || 0), 0) };
  }

  async getDownloadUrl(fid) {
    if (!this.hasCredential()) return unconfiguredResult('caiyun');
    const fileId = typeof fid === 'object' && fid !== null ? String(fid.file_id || fid.fid || '').trim() : String(fid || '').trim();
    if (!fileId) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'caiyun', message: 'fileId 不能为空' };
    const auth = this._resolveAuthMaterial();
    const res = await this._requestPersonal('/hcy/file/getDownloadUrl', {
      fileId,
      commonAccountInfo: { account: auth.account },
    });
    if (!res.ok) return res;
    const d = res.data || {};
    const downloadUrl = String(d.downloadUrl || d.redrUrl || d.cdnUrl || d.url || '').trim();
    if (!downloadUrl) return { ok: false, code: 'CAIYUN_DOWNLOAD_URL_MISSING', mode: 'live_http', provider: 'caiyun', message: '移动云盘未返回有效文件下载直链' };
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'caiyun',
      fid: fileId,
      download_url: downloadUrl,
      headers: {
        'User-Agent': DEFAULT_BROWSER_UA,
        Referer: 'https://yun.139.com/w/',
        ...(auth.cookie ? { Cookie: auth.cookie } : {}),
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
      provider: 'caiyun',
    });
  }
}
