/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【中国移动云盘纯 HTTP 适配器 (server/cloud/caiyun.mjs)】
 * 协议参考 MIT 开源项目 ucmao/pan-relay（详见 NOTICE.md），原生 node:crypto AES-128-CBC + mcloud-sign。
 */
import crypto from 'node:crypto';
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
  isCloudAdFileName,
  readHttpResponse,
  sanitizeDiagnosticMessage,
  trimTrailingSlash,
  unconfiguredResult,
} from './base.mjs';

export const CAIYUN_DEFAULT_PERSONAL_BASE_URL = 'https://personal-kd-njs.yun.139.com';
export const CAIYUN_DEFAULT_SHARE_BASE_URL = 'https://share-kd-njs.yun.139.com';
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
  const ts =
    String(timestamp || '').trim() ||
    new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14).replace(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/, '$1-$2-$3 $4:$5:$6');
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
    this._authToken = String(authToken || this._staticCred?.auth_token || '').trim();
    this._account = String(account || this._staticCred?.account || '').trim();
    this._cookie = String(cookie || this._staticCred?.cookie || '').trim();
    this.personalBaseUrl = trimTrailingSlash(personalBaseUrl || CAIYUN_DEFAULT_PERSONAL_BASE_URL);
    this.shareBaseUrl = trimTrailingSlash(shareBaseUrl || CAIYUN_DEFAULT_SHARE_BASE_URL);
  }

  _resolveAuthMaterial() {
    let authToken = this._authToken;
    let account = this._account;
    let cookie = this._cookie;
    if (!authToken && this._getCredential) {
      const raw = this._getCredential();
      if (raw && typeof raw === 'object') {
        authToken = String(raw.auth_token || raw.authorization || raw.token || '').trim();
        account = String(raw.account || account || '').trim();
        cookie = String(raw.cookie || cookie || '').trim();
      } else if (typeof raw === 'string' && raw.trim()) {
        authToken = raw.trim();
      }
      if (authToken) this._authToken = authToken;
      if (account) this._account = account;
      if (cookie) this._cookie = cookie;
    }
    if (authToken && !/^Basic\s+/i.test(authToken) && !/^Bearer\s+/i.test(authToken)) authToken = `Basic ${authToken}`;
    if (!account && authToken) account = extractAccountFromBasicAuth(authToken);
    return { authToken, account, cookie };
  }

  hasCredential() {
    return Boolean(this._resolveAuthMaterial().authToken);
  }

  async _requestPersonal(endpointPath, bodyObj = {}) {
    const auth = this._resolveAuthMaterial();
    if (!auth.authToken) return unconfiguredResult('caiyun', '未配置移动云盘 auth_token');
    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const url = `${this.personalBaseUrl}${cleanPath}`;
    const sign = computeCaiyunMcloudSign(bodyObj);
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json;charset=UTF-8',
      Authorization: auth.authToken,
      'mcloud-sign': sign.headerValue,
      'mcloud-channel': '1000101',
      'mcloud-client': '10701',
      'x-deviceinfo': '||9|12.27.0|chrome|131.0.0.0|||windows 10||zh-CN|||',
      'User-Agent': DEFAULT_BROWSER_UA,
      Referer: 'https://yun.139.com/w/',
      ...(auth.cookie ? { Cookie: auth.cookie } : {}),
    };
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
        const isAuth = /auth|token|login|10001|401/i.test(String(payload.code || '') + String(payload.message || ''));
        return { ok: false, code: isAuth ? 'AUTH_EXPIRED' : 'CAIYUN_API_ERROR', mode: 'live_http', provider: 'caiyun', api_code: payload.code, http_status: parsed.status, message: sanitizeDiagnosticMessage(payload.message || `移动云盘错误 code=${payload.code}`) };
      }
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', http_status: parsed.status, data: payload.data ?? payload };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'caiyun', message: sanitizeDiagnosticMessage(err?.message || err) };
    }
  }

  async checkAuthAndQuota() {
    const res = await this._requestPersonal('/hcy/file/getDiskInfo', { commonAccountInfo: { account: this._resolveAuthMaterial().account } });
    if (!res.ok) return res;
    const d = res.data || {};
    const total = Number(d.totalSize ?? d.total_size ?? d.cloudCapacityInfo?.totalSize ?? 0);
    const used = Number(d.usedSize ?? d.used_size ?? d.cloudCapacityInfo?.usedSize ?? 0);
    const free = Math.max(0, total - used);
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', authenticated: true, total_capacity: total, use_capacity: used, free_capacity: free, total, used, free };
  }

  async listDir({ parentFileId = '/', pageSize = 100 } = {}) {
    const res = await this._requestPersonal('/hcy/file/list', {
      parentFileId: String(parentFileId || '/'),
      pageInfo: { pageSize: Math.max(1, Math.min(200, Number(pageSize || 100))), pageCursor: '' },
      orderBy: 'updated_at',
      orderDirection: 'DESC',
    });
    if (!res.ok) return res;
    const items = Array.isArray(res.data?.items) ? res.data.items : [];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'caiyun',
      parent_file_id: String(parentFileId || '/'),
      files: items.map((f) => ({ file_id: String(f.fileId || f.id || ''), fid: String(f.fileId || f.id || ''), file_name: String(f.name || ''), dir: f.type === 'folder', size: Number(f.size || 0) })),
    };
  }

  async ensureDir({ parentFileId = '/', dirName = '' } = {}) {
    const safeRaw = String(dirName || '').trim();
    if (!safeRaw) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'caiyun', message: 'dirName 不能为空' };
    const segments = safeRaw.split('/').map((s) => s.trim()).filter(Boolean);
    let currentPid = String(parentFileId || '/');
    let last = null;
    for (const seg of segments) {
      const listed = await this.listDir({ parentFileId: currentPid, pageSize: 200 });
      if (!listed.ok) return listed;
      const found = listed.files.find((f) => f.dir && f.file_name === seg);
      if (found) {
        currentPid = found.file_id;
        last = { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', file_id: found.file_id, fid: found.file_id, file_name: seg, created: false };
      } else {
        const created = await this._requestPersonal('/hcy/file/create', { parentFileId: currentPid, name: seg, type: 'folder', fileRenameMode: 'refuse' });
        if (!created.ok) return created;
        const newId = String(created.data?.fileId || created.data?.id || '');
        currentPid = newId;
        last = { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', file_id: newId, fid: newId, file_name: seg, created: true };
      }
    }
    return last;
  }

  async transferShareUrl({ shareUrl, passcode = '', toParentFileId = '/', cleanAds = true, aesKey = '' } = {}) {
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
    const targetItems = cleanAds ? allItems.filter((it) => !isCloudAdFileName(it.name)) : allItems;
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

  async createShareLink({ fileIds = [], fids = [], title = '', passcode = '', period = 0 } = {}) {
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'caiyun', message: 'fileIds 不能为空' };
    const res = await this._requestPersonal('/hcy/share/create', { fileIdList: list, title: String(title || '').trim(), passwd: String(passcode || '').trim(), period: Number(period || 0) });
    if (!res.ok) return res;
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
    const safeName = String(fileName || '').trim();
    if (!id || !safeName) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'caiyun', message: 'fileId 与 fileName 不能为空' };
    const res = await this._requestPersonal('/hcy/file/update', { fileId: id, name: safeName });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'caiyun', fid: id, file_name: safeName };
  }

  async uploadLocalFile() {
    return { ok: false, code: 'CAPABILITY_UNSUPPORTED', mode: 'live_http', provider: 'caiyun', message: '移动云盘适配器支持同盘转存、分享与配额探测，暂不直传本地文件' };
  }
}
