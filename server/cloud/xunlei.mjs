/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【迅雷云盘纯 HTTP 适配器 (server/cloud/xunlei.mjs)】
 * 协议参考 MIT 开源项目 ucmao/pan-relay（详见 NOTICE.md），纯 Node >=22.13 原生实现。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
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

export const XUNLEI_DEFAULT_AUTH_BASE_URL = 'https://xluser-ssl.xunlei.com';
export const XUNLEI_DEFAULT_API_BASE_URL = 'https://api-pan.xunlei.com';
export const XUNLEI_DEFAULT_CLIENT_ID = 'Xqp0kJBXWhwaTpB6';
export const XUNLEI_CLIENT_VERSION = '1.45.0';
export const XUNLEI_PACKAGE_NAME = 'pan.xunlei.com';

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
  salts = null,
  algorithms = null,
} = {}) {
  const effectiveSalts =
    Array.isArray(algorithms) && algorithms.length > 0
      ? algorithms
      : Array.isArray(salts) && salts.length > 0
        ? salts
        : XUNLEI_CAPTCHA_SALTS;
  const ts = String(timestamp);
  let digest = `${clientId}${clientVersion}${packageName}${deviceId}${ts}`;
  for (const salt of effectiveSalts) {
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

/**
 * 标准 Aliyun OSS V1 HMAC-SHA1 请求签名（纯 Node 零依赖，供迅雷 STS OSS 直传与分片上传共用）
 */
export function signAliyunOssV1Request({
  method = 'PUT',
  bucket = '',
  key = '',
  endpoint = '',
  accessKeyId = '',
  accessKeySecret = '',
  securityToken = '',
  contentType = '',
  contentMd5 = '',
  subresource = '',
  date = '',
  extraOssHeaders = {},
} = {}) {
  const upperMethod = String(method || 'PUT').toUpperCase();
  const cleanBucket = String(bucket || '').trim();
  const cleanKey = String(key || '').replace(/^\/+/, '');
  const cleanEndpoint = String(endpoint || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const host = cleanBucket && !cleanEndpoint.startsWith(`${cleanBucket}.`) ? `${cleanBucket}.${cleanEndpoint}` : cleanEndpoint;
  const encodedKey = cleanKey.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  const querySuffix = subresource ? `?${subresource.replace(/^\?/, '')}` : '';
  const url = `https://${host}/${encodedKey}${querySuffix}`;

  const dateStr = String(date || new Date().toUTCString());
  const ossHeaderMap = new Map();
  ossHeaderMap.set('x-oss-date', dateStr);
  if (securityToken) ossHeaderMap.set('x-oss-security-token', String(securityToken).trim());
  for (const [k, v] of Object.entries(extraOssHeaders || {})) {
    const lk = String(k || '').toLowerCase().trim();
    if (lk.startsWith('x-oss-') && v !== undefined && v !== null) {
      ossHeaderMap.set(lk, String(v).trim());
    }
  }
  const sortedOssKeys = [...ossHeaderMap.keys()].sort();
  const canonicalOssHeaders = sortedOssKeys.map((k) => `${k}:${ossHeaderMap.get(k)}\n`).join('');
  const canonicalResource = `/${cleanBucket}/${cleanKey}${querySuffix}`;
  const stringToSign = [upperMethod, String(contentMd5 || ''), String(contentType || ''), dateStr, `${canonicalOssHeaders}${canonicalResource}`].join('\n');
  const signature = crypto.createHmac('sha1', String(accessKeySecret || '')).update(stringToSign, 'utf8').digest('base64');

  const headers = {
    Date: dateStr,
    'x-oss-date': dateStr,
    Authorization: `OSS ${String(accessKeyId || '').trim()}:${signature}`,
    ...(securityToken ? { 'x-oss-security-token': String(securityToken).trim() } : {}),
    ...(contentType ? { 'Content-Type': contentType } : {}),
    ...(contentMd5 ? { 'Content-MD5': contentMd5 } : {}),
  };
  for (const [k, v] of Object.entries(extraOssHeaders || {})) {
    if (v !== undefined && v !== null) headers[k] = String(v).trim();
  }
  return { url, host, headers, stringToSign, signature, canonicalResource };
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
    pollIntervalMs = 300,
    maxPollAttempts = 80,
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
    const resolvedCid = String(this._staticCred?.client_id || clientId || XUNLEI_DEFAULT_CLIENT_ID).trim();
    this._clientId = resolvedCid === 'Xqp0kJBXWhwatpB6' ? XUNLEI_DEFAULT_CLIENT_ID : resolvedCid;
    this._userId = String(userId || this._staticCred?.user_id || '').trim();
    this._captchaToken = String(this._staticCred?.captcha_token || '').trim();
    // 迅雷 captcha_token 默认有效周期约 300s，缺失显式过期时间时按 240s 估算以提前无感续签（不再误设 25 分钟）
    this._captchaExpiresAtMs = Number(this._staticCred?.captcha_expires_at_ms || (this._captchaToken ? Date.now() + 240 * 1000 : 0));
    this._captchaTokenAction = '';
    this._captchaTokensByAction = new Map();
    this._captchaSign = String(this._staticCred?.captcha_sign || '').trim();
    this._captchaTimestamp = String(this._staticCred?.captcha_timestamp || '').trim();
    const rawAlgs = this._staticCred?.algorithms || this._staticCred?.captcha_algorithms;
    this._algorithms = Array.isArray(rawAlgs) ? rawAlgs.map((s) => String(s || '')).filter(Boolean) : [];
    this._clientVersion = String(this._staticCred?.client_version || XUNLEI_CLIENT_VERSION).trim() || XUNLEI_CLIENT_VERSION;
    this._packageName = String(this._staticCred?.package_name || XUNLEI_PACKAGE_NAME).trim() || XUNLEI_PACKAGE_NAME;
    this.authBaseUrl = trimTrailingSlash(authBaseUrl || XUNLEI_DEFAULT_AUTH_BASE_URL);
    this.apiBaseUrl = trimTrailingSlash(apiBaseUrl || XUNLEI_DEFAULT_API_BASE_URL);
    this.pollIntervalMs = Math.max(0, Number(pollIntervalMs ?? 300));
    this.maxPollAttempts = Math.max(1, Number(maxPollAttempts || 80));
  }

  _buildPersistedCredential(extra = {}) {
    return {
      refresh_token: this._refreshToken,
      access_token: this._accessToken,
      device_id: this._deviceId,
      client_id: this._clientId,
      user_id: this._userId,
      ...(this._accessExpiresAtMs ? { expires_at_ms: this._accessExpiresAtMs } : {}),
      ...(this._captchaToken ? { captcha_token: this._captchaToken, captcha_expires_at_ms: this._captchaExpiresAtMs } : {}),
      ...(this._captchaSign ? { captcha_sign: this._captchaSign } : {}),
      ...(this._captchaTimestamp ? { captcha_timestamp: this._captchaTimestamp } : {}),
      ...(this._algorithms.length > 0 ? { algorithms: [...this._algorithms] } : {}),
      ...(this._clientVersion ? { client_version: this._clientVersion } : {}),
      ...(this._packageName ? { package_name: this._packageName } : {}),
      ...extra,
    };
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
    let deviceId = this._deviceId;
    let clientId = this._clientId;
    let userId = this._userId;

    if (!refreshToken && !accessToken && this._getCredential) {
      const raw = this._getCredential();
      if (raw && typeof raw === 'object') {
        refreshToken = String(raw.refresh_token || raw.refreshToken || '').trim();
        accessToken = String(raw.access_token || raw.accessToken || '').trim();
        if (raw.device_id) deviceId = String(raw.device_id).trim();
        if (raw.client_id) {
          const cid = String(raw.client_id).trim();
          clientId = cid === 'Xqp0kJBXWhwatpB6' ? XUNLEI_DEFAULT_CLIENT_ID : cid;
        }
        if (raw.user_id) userId = String(raw.user_id).trim();
        if (raw.expires_at_ms && !this._accessExpiresAtMs) this._accessExpiresAtMs = Number(raw.expires_at_ms || 0);
        if (raw.captcha_token && !this._captchaToken) {
          this._captchaToken = String(raw.captcha_token).trim();
          this._captchaExpiresAtMs = Number(raw.captcha_expires_at_ms || Date.now() + 240 * 1000);
        }
        if (raw.captcha_sign && !this._captchaSign) this._captchaSign = String(raw.captcha_sign).trim();
        if (raw.captcha_timestamp && !this._captchaTimestamp) this._captchaTimestamp = String(raw.captcha_timestamp).trim();
        const rawAlgs = raw.algorithms || raw.captcha_algorithms;
        if (Array.isArray(rawAlgs) && rawAlgs.length > 0 && this._algorithms.length === 0) {
          this._algorithms = rawAlgs.map((s) => String(s || '')).filter(Boolean);
        }
        if (raw.client_version) this._clientVersion = String(raw.client_version).trim() || XUNLEI_CLIENT_VERSION;
        if (raw.package_name) this._packageName = String(raw.package_name).trim() || XUNLEI_PACKAGE_NAME;
      } else if (typeof raw === 'string' && raw.trim()) {
        refreshToken = raw.trim();
      }
      if (refreshToken) this._refreshToken = refreshToken;
      if (accessToken) this._accessToken = accessToken;
      if (deviceId) this._deviceId = deviceId;
      if (clientId) this._clientId = clientId;
      if (userId) this._userId = userId;
    }

    return {
      refreshToken,
      accessToken,
      deviceId,
      clientId,
      userId,
      captchaSign: this._captchaSign,
      captchaTimestamp: this._captchaTimestamp,
      algorithms: this._algorithms,
      clientVersion: this._clientVersion || XUNLEI_CLIENT_VERSION,
      packageName: this._packageName || XUNLEI_PACKAGE_NAME,
    };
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
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          'User-Agent': DEFAULT_BROWSER_UA,
          'X-Client-Id': mat.clientId,
          'X-Device-Id': mat.deviceId,
          Origin: 'https://pan.xunlei.com',
          Referer: 'https://pan.xunlei.com/',
        },
        body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: mat.refreshToken, client_id: mat.clientId }),
        timeoutMs: this.timeoutMs,
      });
      const parsed = await readHttpResponse(raw);
      const payload = parsed.json || {};
      if (
        parsed.status === 401 ||
        parsed.status === 403 ||
        payload.error === 'invalid_grant' ||
        Number(payload.error_code) === 4126 ||
        /has been refresh|invalid_grant|expired/i.test(String(payload.error_description || ''))
      ) {
        return {
          ok: false,
          code: 'AUTH_EXPIRED',
          mode: 'live_http',
          provider: 'xunlei',
          http_status: parsed.status,
          message: '迅雷 refresh_token 已失效或已被轮换，请在号池点击「本机扫码一键登录」重新同步',
        };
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

      await this._notifyCredentialRotated(
        this._buildPersistedCredential({
          expires_at_ms: expiresAtMs,
          refresh_token_rotated: rotated,
        })
      );

      return { ok: true, access_token: this._accessToken, rotated };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'xunlei', message: sanitizeDiagnosticMessage(err?.message || err) };
    }
  }

  async ensureCaptchaToken({ action = 'GET:/drive/v1/about', force = false, _retriedAuth = false } = {}) {
    const mat = this._resolveCredentialMaterial();
    const actionKey = String(action || 'GET:/drive/v1/about').trim();
    const PROACTIVE_MARGIN_MS = 60 * 1000;
    const now = Date.now();

    if (!force) {
      const actionCached = this._captchaTokensByAction.get(actionKey);
      if (actionCached && actionCached.token && actionCached.expiresAtMs > now + PROACTIVE_MARGIN_MS) {
        return { ok: true, captcha_token: actionCached.token, cached: true, action: actionKey };
      }
      // 通用初始令牌（尚未绑定特定 action 或同为读操作）在有效期内可复用；
      // 若通用令牌仅由 GET 刷出且当前为写操作（POST/PATCH/DELETE）且具备续签元数据，则主动为写操作申请独立最新令牌
      const isWriteAction = /^(?:POST|PATCH|PUT|DELETE):/i.test(actionKey);
      const canRenewWrite = Boolean(
        (Array.isArray(mat.algorithms) && mat.algorithms.length > 0) || (mat.captchaSign && mat.captchaTimestamp)
      );
      const sameOrGeneralAction =
        !this._captchaTokenAction ||
        this._captchaTokenAction === actionKey ||
        (!isWriteAction && !canRenewWrite) ||
        (!isWriteAction && /^GET:/i.test(this._captchaTokenAction));
      if (this._captchaToken && this._captchaExpiresAtMs > now + PROACTIVE_MARGIN_MS && sameOrGeneralAction) {
        return { ok: true, captcha_token: this._captchaToken, cached: true, action: actionKey };
      }
    }

    // 构建合法签名尝试序列：
    // 1. 若凭据含有效 algorithms 链式盐，按当前实时毫秒时间戳计算全新 captcha_sign（绝不复用过期时间戳）；
    // 2. 否则优先使用扫码登录时从官方网页合法捕获的 (captcha_sign, captcha_timestamp) 向 /v1/shield/captcha/init 正常续签；
    // 3. 兜底使用内置默认盐按当前实时时间戳签名；
    // 若服务端返回交互式人机验证 url，严格遵守合规底线绝不绕过，直接诚实上报并提示用户重扫或分批续传。
    const signCandidates = [];
    const hasCustomAlgorithms = Array.isArray(mat.algorithms) && mat.algorithms.length > 0;
    const hasCapturedSessionMeta = Boolean(mat.captchaSign && mat.captchaTimestamp);
    if (hasCustomAlgorithms) {
      const freshTs = String(Date.now());
      signCandidates.push({
        source: 'dynamic_algorithms',
        timestamp: freshTs,
        captchaSign: computeXunleiCaptchaSign({
          clientId: mat.clientId,
          clientVersion: mat.clientVersion,
          packageName: mat.packageName,
          deviceId: mat.deviceId,
          timestamp: freshTs,
          algorithms: mat.algorithms,
        }),
      });
    }
    if (hasCapturedSessionMeta) {
      signCandidates.push({
        source: 'captured_session_meta',
        timestamp: mat.captchaTimestamp,
        captchaSign: mat.captchaSign,
      });
    }
    if (!hasCustomAlgorithms) {
      const fallbackTs = String(Date.now());
      signCandidates.push({
        source: 'default_salts',
        timestamp: fallbackTs,
        captchaSign: computeXunleiCaptchaSign({
          clientId: mat.clientId,
          clientVersion: mat.clientVersion,
          packageName: mat.packageName,
          deviceId: mat.deviceId,
          timestamp: fallbackTs,
        }),
      });
    }

    let lastStatus = 0;
    let lastError = '';
    let lastSign = signCandidates[0]?.captchaSign || '';

    for (let ci = 0; ci < signCandidates.length; ci++) {
      const cand = signCandidates[ci];
      lastSign = cand.captchaSign;
      try {
        const raw = await this.httpClient(`${this.authBaseUrl}/v1/shield/captcha/init`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json;charset=UTF-8',
            'User-Agent': DEFAULT_BROWSER_UA,
            'X-Client-Id': mat.clientId,
            'X-Device-Id': mat.deviceId,
            ...(mat.accessToken ? { Authorization: `Bearer ${mat.accessToken}` } : {}),
            Origin: 'https://pan.xunlei.com',
            Referer: 'https://pan.xunlei.com/',
          },
          body: JSON.stringify({
            client_id: mat.clientId,
            action: actionKey,
            device_id: mat.deviceId,
            // 强制刷新时严禁把已失效的旧 captcha_token 回传给服务端，统一传空串换全新令牌
            captcha_token: force ? '' : this._captchaToken || '',
            meta: {
              captcha_sign: cand.captchaSign,
              client_version: mat.clientVersion || XUNLEI_CLIENT_VERSION,
              package_name: mat.packageName || XUNLEI_PACKAGE_NAME,
              timestamp: cand.timestamp,
              user_id: mat.userId,
            },
          }),
          timeoutMs: this.timeoutMs,
        });
        const parsed = await readHttpResponse(raw);
        lastStatus = parsed.status;
        lastError = String(parsed.json?.error_description || parsed.json?.error || '');

        if (parsed.status === 401 && !_retriedAuth && mat.refreshToken) {
          const refreshed = await this.refreshAccessToken({ force: true });
          if (refreshed.ok) {
            return this.ensureCaptchaToken({ action: actionKey, force: true, _retriedAuth: true });
          }
        }

        const challengeUrl = String(parsed.json?.url || '').trim();
        const token = String(parsed.json?.captcha_token || '').trim();
        if (challengeUrl) {
          // 服务端要求人工交互校验，严禁尝试任何绕过，直接诚实上报并提示分批或重扫同步
          return {
            ok: false,
            code: 'CAPTCHA_REQUIRED',
            requiresInteractiveSession: true,
            captcha_token: '',
            captcha_sign: cand.captchaSign,
            message: '迅雷连续写入超过会话风控周期后服务端要求人工验证（已上传文件支持补传秒跳过，建议稍后补跑或在号池点迅雷「重新扫码同步」刷新会话令牌）',
          };
        }

        if (parsed.ok && token) {
          const expiresInSec = Math.max(60, Number(parsed.json?.expires_in || 300));
          const expiresAtMs = Date.now() + expiresInSec * 1000;
          this._captchaToken = token;
          this._captchaExpiresAtMs = expiresAtMs;
          this._captchaTokenAction = actionKey;
          this._captchaTokensByAction.set(actionKey, { token, expiresAtMs });
          if (cand.source === 'dynamic_algorithms') {
            this._captchaSign = cand.captchaSign;
            this._captchaTimestamp = cand.timestamp;
          }
          if (mat.refreshToken || mat.accessToken) {
            await this._notifyCredentialRotated(this._buildPersistedCredential()).catch(() => {});
          }
          return {
            ok: true,
            captcha_token: token,
            captcha_sign: cand.captchaSign,
            expires_in: expiresInSec,
            expires_at_ms: expiresAtMs,
            sign_source: cand.source,
          };
        }

        // 若首个候选命中 invalid captcha_sign / 400，继续尝试下一候选签名方案
        if (parsed.status === 400 && ci + 1 < signCandidates.length) {
          continue;
        }
      } catch (err) {
        lastError = sanitizeDiagnosticMessage(err?.message || err);
      }
    }

    if (force) {
      return {
        ok: false,
        code: 'CAPTCHA_INIT_FAILED',
        http_status: lastStatus,
        captcha_token: '',
        captcha_sign: lastSign,
        message: sanitizeDiagnosticMessage(lastError || '迅雷刷新会话令牌失败'),
      };
    }
    return {
      ok: Boolean(this._captchaToken),
      code: this._captchaToken ? 'OK' : 'CAPTCHA_INIT_FAILED',
      http_status: lastStatus,
      captcha_token: this._captchaToken || '',
      captcha_sign: lastSign,
      ...(this._captchaToken ? {} : { message: sanitizeDiagnosticMessage(lastError || '迅雷获取会话令牌失败') }),
    };
  }

  async _requestJson(method, endpointPath, { query = {}, body = null, headers = {}, retryAuth = true, retryCaptcha = true } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const tokenRes = await this.refreshAccessToken();
    if (!tokenRes.ok) return tokenRes;

    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const actionKey = `${String(method || 'GET').toUpperCase()}:${cleanPath}`;
    const captchaRes = await this.ensureCaptchaToken({ action: actionKey });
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
      Origin: 'https://pan.xunlei.com',
      Referer: 'https://pan.xunlei.com/',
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
        if (refreshed.ok) {
          this._captchaExpiresAtMs = 0;
          this._captchaTokensByAction.delete(actionKey);
          return this._requestJson(method, endpointPath, { query, body, headers, retryAuth: false, retryCaptcha });
        }
        return refreshed;
      }
      if (parsed.status === 401 || parsed.status === 403) {
        return { ok: false, code: 'AUTH_EXPIRED', mode: 'live_http', provider: 'xunlei', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.error_description || `迅雷鉴权失败 HTTP ${parsed.status}`) };
      }
      if (parsed.status === 429) {
        return { ok: false, code: 'RATE_LIMITED', mode: 'live_http', provider: 'xunlei', http_status: 429, message: '迅雷触发频控 HTTP 429' };
      }

      // 精准识别真正的风控/会话令牌失效错误：
      // 严禁将 gRPC INVALID_ARGUMENT (error_code=3，如文件名非法/参数错) 或非 captcha 的 FAILED_PRECONDITION (error_code=9) 一刀切误报为 CAPTCHA_REQUIRED！
      const errStr = String(payload?.error || '').toLowerCase();
      const errDesc = String(payload?.error_description || payload?.message || '');
      const errCodeNum = Number(payload?.error_code || 0);
      const isCaptchaErr =
        Boolean(payload) &&
        (errStr === 'captcha_required' ||
          errStr === 'captcha_invalid' ||
          /captcha|验证码/i.test(`${errStr} ${errDesc}`) ||
          (errCodeNum === 9 && (!errStr || errStr.includes('captcha'))));

      if (isCaptchaErr) {
        if (retryCaptcha) {
          this._captchaExpiresAtMs = 0;
          this._captchaTokensByAction.delete(actionKey);
          let nextCap = await this.ensureCaptchaToken({ action: actionKey, force: true });
          // 长任务中若 access_token 与 captcha_token 同时陈旧导致首次续签失败，联动强刷 access_token 后再续签一次
          if (!nextCap.ok && !nextCap.requiresInteractiveSession && retryAuth && mat.refreshToken) {
            const refreshed = await this.refreshAccessToken({ force: true });
            if (refreshed.ok) {
              nextCap = await this.ensureCaptchaToken({ action: actionKey, force: true });
            }
          }
          if (nextCap.ok && !nextCap.requiresInteractiveSession && nextCap.captcha_token) {
            return this._requestJson(method, endpointPath, { query, body, headers, retryAuth: false, retryCaptcha: false });
          }
          if (nextCap.requiresInteractiveSession) {
            return {
              ok: false,
              code: 'CAPTCHA_REQUIRED',
              requiresInteractiveSession: true,
              mode: 'live_http',
              provider: 'xunlei',
              http_status: parsed.status,
              message: nextCap.message || '迅雷连续写入触发人机验证，请在号池点击迅雷「重新扫码同步」后点补同步（已传文件会自动跳过）',
            };
          }
        }
        return {
          ok: false,
          code: 'CAPTCHA_REQUIRED',
          mode: 'live_http',
          provider: 'xunlei',
          http_status: parsed.status,
          message: '迅雷写入接口需要最新网页会话令牌（当前账号仅支持浏览目录，如需上传/转存请在号池点击迅雷「重新扫码同步」）',
        };
      }
      if (!parsed.ok || (payload && payload.error)) {
        const rawErrMsg = String(payload?.error_description || payload?.message || payload?.error || `迅雷接口异常 HTTP ${parsed.status}`);
        const isDaily1GbLimit = /daily.*limit|upload.*limit|quota.*exceed|1\s*g(?:b|ib)|上传.*限额|今日.*上传.*上限/i.test(
          `${errStr} ${rawErrMsg}`
        );
        return {
          ok: false,
          code: isDaily1GbLimit ? 'XUNLEI_DAILY_UPLOAD_LIMIT_1GB' : 'XUNLEI_API_ERROR',
          mode: 'live_http',
          provider: 'xunlei',
          http_status: parsed.status,
          upstream_error: payload?.error || '',
          upstream_error_code: payload?.error_code ?? null,
          message: isDaily1GbLimit
            ? `迅雷网页/API 通道触发每日 1GB 上传限额（${sanitizeDiagnosticMessage(rawErrMsg)}），大体积合集建议优先走迅雷同盘转存或次日再传`
            : sanitizeDiagnosticMessage(rawErrMsg),
        };
      }
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', http_status: parsed.status, data: payload ?? {} };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'xunlei', message: sanitizeDiagnosticMessage(err?.message || err) };
    }
  }

  async checkAuthAndQuota() {
    const res = await this._requestJson('GET', '/drive/v1/about');
    if (res.ok) {
      const quota = res.data?.quota || {};
      const total = Number(quota.limit ?? res.data?.total ?? 0);
      const used = Number(quota.usage ?? res.data?.used ?? 0);
      const free = Math.max(0, total - used);

      // 消灭「探活全绿但一写入就报需要最新网页会话令牌」假绿灯：
      // 对写入动作 POST:/drive/v1/files 做一次无害会话令牌校验/刷新并落库
      let writeCapable = true;
      let writeWarning = '';
      const mat = this._resolveCredentialMaterial();
      const hasRenewMeta = Boolean(
        (Array.isArray(mat.algorithms) && mat.algorithms.length > 0) || (mat.captchaSign && mat.captchaTimestamp)
      );
      const writeCap = await this.ensureCaptchaToken({ action: 'POST:/drive/v1/files', force: false });
      if (!writeCap.ok || !writeCap.captcha_token || writeCap.requiresInteractiveSession) {
        writeCapable = false;
        writeWarning = writeCap.requiresInteractiveSession
          ? '目录正常 · 写入触发风控，请重新扫码同步'
          : '目录正常 · 缺少可续签写入令牌，上传前请重新扫码同步';
      } else if (!hasRenewMeta && this._captchaExpiresAtMs <= Date.now() + 60 * 1000) {
        writeCapable = false;
        writeWarning = '目录正常 · 会话令牌即将过期且缺少续签签名，请重新扫码同步';
      }

      return {
        ok: true,
        code: 'OK',
        mode: 'live_http',
        provider: 'xunlei',
        authenticated: true,
        quotaFallback: false,
        writeCapable,
        writeWarning,
        total_capacity: total,
        use_capacity: used,
        free_capacity: free,
        total,
        used,
        free,
      };
    }
    // 迅雷 /drive/v1/about 强制校验短效 X-Captcha-Token，但 /drive/v1/files 仅需 OAuth Bearer access_token 即可正常浏览；
    // 当配额接口受短效风控令牌限制时，立即通过 listDir 探测真实登录态，存活则保活 active 并保留已有配额，同时透传明确 writeWarning 提醒！
    if (res.code === 'CAPTCHA_REQUIRED') {
      const dirProbe = await this.listDir({ parentId: '', limit: 1 });
      if (dirProbe?.ok) {
        return {
          ok: true,
          code: 'OK',
          mode: 'live_http',
          provider: 'xunlei',
          authenticated: true,
          quotaFallback: true,
          preserveExistingQuota: true,
          writeCapable: false,
          writeWarning: '目录正常 · 写入会话令牌失效，请重新扫码同步',
          total_capacity: 0,
          use_capacity: 0,
          free_capacity: 0,
          total: 0,
          used: 0,
          free: 0,
          message: '迅雷账号目录浏览正常（写入/转存需要最新网页会话令牌，请在号池点击迅雷「重新扫码同步」）',
        };
      }
    }
    return res;
  }

  async listDir({ parentId = '', limit = 100, pageToken = '' } = {}) {
    const rawPid = String(parentId ?? '').trim();
    const normalizedPid = rawPid === '0' || rawPid === '/' || rawPid === 'root' ? '' : rawPid;
    const curToken = String(pageToken || '').trim();
    const res = await this._requestJson('GET', '/drive/v1/files', {
      query: { parent_id: normalizedPid, limit: Math.max(1, Math.min(200, Number(limit || 100))), page_token: curToken, filters: JSON.stringify({ trashed: { eq: false } }) },
    });
    if (!res.ok) return res;
    const files = Array.isArray(res.data?.files) ? res.data.files : [];
    const nextToken = String(res.data?.next_page_token || '').trim();
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'xunlei',
      parent_id: normalizedPid,
      next_page_token: nextToken && nextToken !== curToken ? nextToken : '',
      files: files.map((f) => ({
        id: String(f.id || ''),
        fid: String(f.id || ''),
        file_name: String(f.name || ''),
        parent_id: String(f.parent_id || normalizedPid),
        dir: f.kind === 'drive#folder',
        size: Number(f.size || 0),
        phase: String(f.phase || ''),
        hash: String(f.hash || ''),
        created_time: String(f.created_time || ''),
        modified_time: String(f.modified_time || ''),
        mod_time: String(f.modified_time || f.created_time || ''),
        updated_at: String(f.modified_time || f.created_time || ''),
        folder_type: String(f.folder_type || ''),
        writable: f.writable !== false,
        system: Boolean(f.system),
      })),
    };
  }

  /** 迅雷原生搜索尝试（若服务端不支持 name contains 过滤则返回错误，由 file-manager 自动降级 BFS） */
  async searchFiles({ query = '', limit = 100, pageToken = '' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const keyword = String(query || '').trim();
    if (!keyword) {
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', query: '', files: [], total: 0 };
    }
    const safeLimit = Math.max(1, Math.min(200, Number(limit || 100)));
    const res = await this._requestJson('GET', '/drive/v1/files', {
      query: {
        limit: safeLimit,
        page_token: pageToken || '',
        filters: JSON.stringify({ trashed: { eq: false }, name: { contains: keyword } }),
      },
    });
    if (!res.ok) return res;
    const files = Array.isArray(res.data?.files) ? res.data.files : [];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'xunlei',
      query: keyword,
      files: files.map((f) => ({
        id: String(f.id || ''),
        fid: String(f.id || ''),
        file_name: String(f.name || ''),
        parent_id: String(f.parent_id || ''),
        pdir_fid: String(f.parent_id || ''),
        dir: f.kind === 'drive#folder',
        size: Number(f.size || 0),
        mod_time: String(f.modified_time || f.created_time || ''),
        folder_type: String(f.folder_type || ''),
        writable: f.writable !== false,
        system: Boolean(f.system),
      })),
      total: files.length,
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
      if (i + 1 < maxAttempts) {
        const stepMs = intervalMs > 0 && i >= 10 ? Math.max(intervalMs, 1000) : intervalMs;
        if (stepMs > 0) await delay(stepMs);
      }
    }
    return { ok: false, code: 'TASK_TIMEOUT', mode: 'live_http', provider: 'xunlei', task_id: tid, message: '迅雷任务超时' };
  }

  async transferShareUrl({
    shareUrl,
    passcode = '',
    toParentId = '',
    cleanAds = true,
    selectedFids = [],
    pollDelaysMs = [400, 900, 1600],
  } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const parsed = parseXunleiShareUrl(shareUrl);
    if (!parsed.ok) return { ok: false, code: 'INVALID_SHARE_URL', mode: 'live_http', provider: 'xunlei', message: '无效的迅雷分享链接' };
    const effectivePass = String(passcode || parsed.passcode || '').trim();
    const selList = Array.isArray(selectedFids) ? selectedFids.filter(Boolean) : [];
    let fileIds = [];
    let shareTitle = '';
    const expectedSourceNames = [];
    if (selList.length > 0) {
      let needFetchNames = false;
      for (const s of selList) {
        const fid = typeof s === 'object' ? String(s.fid || s.id || s.fileId || '').trim() : String(s || '').trim();
        if (!fid) continue;
        fileIds.push(fid);
        const sName = typeof s === 'object' ? String(s.name || s.file_name || s.fileName || '').trim() : '';
        if (sName) expectedSourceNames.push(sName);
        else needFetchNames = true;
      }
      if (needFetchNames && fileIds.length > 0) {
        try {
          const detailRes = await this._requestJson('GET', '/drive/v1/share', { query: { share_id: parsed.shareId, pass_code: effectivePass, limit: 100 } });
          if (detailRes?.ok) {
            shareTitle = String(detailRes.data?.title || '');
            const allFiles = Array.isArray(detailRes.data?.files) ? detailRes.data.files : [];
            const nameById = new Map(allFiles.map((f) => [String(f.id || ''), String(f.name || '').trim()]));
            for (const fid of fileIds) {
              const mapped = nameById.get(fid);
              if (mapped && !expectedSourceNames.includes(mapped)) expectedSourceNames.push(mapped);
            }
          }
        } catch {
          // 忽略可选源文件名补查失败（无源文件名时差集回退保持 Fail-Closed）
        }
      }
    } else {
      const detailRes = await this._requestJson('GET', '/drive/v1/share', { query: { share_id: parsed.shareId, pass_code: effectivePass, limit: 100 } });
      if (!detailRes.ok) return detailRes;
      shareTitle = String(detailRes.data?.title || '');
      const allFiles = Array.isArray(detailRes.data?.files) ? detailRes.data.files : [];
      const targetFiles = cleanAds ? allFiles.filter((f) => !isCloudAdFileName(f.name)) : allFiles;
      fileIds = targetFiles.map((f) => String(f.id || '')).filter(Boolean);
      for (const f of targetFiles) {
        const srcName = String(f.name || '').trim();
        if (srcName) expectedSourceNames.push(srcName);
      }
      if (!shareTitle && targetFiles[0]?.name) shareTitle = String(targetFiles[0].name);
    }
    if (fileIds.length === 0) return { ok: false, code: 'EMPTY_SHARE', mode: 'live_http', provider: 'xunlei', message: '迅雷分享文件列表为空或已失效' };

    const targetParentId = String(toParentId || '');
    const sourceIdSet = new Set(fileIds.map(String));
    const snapshotTargetDir = async (maxSnapPages = 5) => {
      const collected = [];
      let pageToken = '';
      for (let p = 1; p <= maxSnapPages; p += 1) {
        const res = await this.listDir({ parentId: targetParentId, limit: 200, pageToken });
        if (!res?.ok || !Array.isArray(res.files)) return p === 1 ? null : collected;
        collected.push(...res.files);
        pageToken = String(res.next_page_token || '').trim();
        if (!pageToken || res.files.length < 200) break;
      }
      return collected;
    };

    const beforeIdSet = new Set();
    try {
      const preFiles = await snapshotTargetDir(5);
      if (Array.isArray(preFiles)) {
        for (const f of preFiles) {
          if (f.id) beforeIdSet.add(String(f.id));
        }
      }
    } catch {
      // ignore pre-snapshot failure
    }

    const restoreRes = await this._requestJson('POST', '/drive/v1/share/restore', {
      body: { share_id: parsed.shareId, pass_code: effectivePass, file_ids: fileIds, parent_id: targetParentId, ancestor_ids: [] },
    });
    if (!restoreRes.ok) return restoreRes;

    const taskId = String(restoreRes.data?.restore_task_id || restoreRes.data?.task_id || '').trim();
    let taskData = restoreRes.data || {};
    if (taskId) {
      const polled = await this.pollTask(taskId);
      if (!polled.ok) return polled;
      taskData = polled.data || taskData;
    }

    const rawCandidateIds = Array.isArray(taskData?.file_ids)
      ? taskData.file_ids.map(String)
      : Array.isArray(taskData?.params?.file_ids)
        ? taskData.params.file_ids.map(String)
        : Array.isArray(restoreRes.data?.file_ids)
          ? restoreRes.data.file_ids.map(String)
          : taskData?.file_id
            ? [String(taskData.file_id)]
            : [];

    // 过滤掉与源分享他人 fileIds 完全重复的回显 ID
    let savedIds = rawCandidateIds.filter((id) => id && !sourceIdSet.has(id));
    let landedTopEntries = [];

    if (savedIds.length === 0 || cleanAds) {
      const delays = Array.isArray(pollDelaysMs) ? pollDelaysMs : [400, 900, 1600];
      const savedIdSet = new Set(savedIds);
      for (let attempt = 0; attempt <= delays.length; attempt += 1) {
        const postFiles = await snapshotTargetDir(5);
        if (Array.isArray(postFiles) && postFiles.length > 0) {
          const fresh = postFiles.filter((f) => {
            const fid = String(f.id || f.fid || '');
            if (!fid || sourceIdSet.has(fid)) return false;
            if (savedIdSet.size > 0) return savedIdSet.has(fid);
            if (beforeIdSet.has(fid)) return false;
            return doesCloudEntryMatchSourceNames(f.file_name || f.name, expectedSourceNames);
          });
          if (fresh.length > 0) {
            landedTopEntries = fresh;
            if (savedIds.length === 0) {
              savedIds = fresh.map((f) => String(f.id || f.fid)).filter(Boolean);
            }
            break;
          }
        }
        if (savedIds.length > 0) break;
        if (attempt < delays.length && delays[attempt] > 0) {
          await delay(delays[attempt]);
        }
      }
    }

    // P1-2：严禁回退拿源盘他人 fileIds 调用 createShareLink
    if (savedIds.length === 0) {
      return {
        ok: false,
        code: 'XUNLEI_RESTORE_ID_UNRESOLVED',
        mode: 'live_http',
        provider: 'xunlei',
        share_id: parsed.shareId,
        to_parent_id: targetParentId,
        message: '迅雷异步转存尚未返回我方盘内新文件 ID，已拒绝拿他人源 fileIds 建链',
      };
    }

    // 递归清理已转存文件夹内的深层引流广告
    const cleanedAdFids = [];
    if (cleanAds && landedTopEntries.some((f) => f.dir)) {
      const adIds = new Set();
      const scanXlSubtree = async (dirId, depth) => {
        if (!dirId || depth > 4) return;
        const sub = await this.listDir({ parentId: dirId, limit: 200 });
        if (!sub?.ok || !Array.isArray(sub.files)) return;
        for (const it of sub.files) {
          const id = String(it.id || it.fid || '');
          if (!id) continue;
          if (!it.dir && isCloudAdFileName(it.file_name)) {
            adIds.add(id);
          } else if (it.dir && depth < 4) {
            await scanXlSubtree(id, depth + 1);
          }
        }
      };
      for (const top of landedTopEntries) {
        if (top.dir) await scanXlSubtree(String(top.id || top.fid), 1);
      }
      if (adIds.size > 0) {
        const delRes = await this.deleteFiles({ fileIds: [...adIds] });
        if (delRes?.ok) cleanedAdFids.push(...adIds);
      }
    }

    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'xunlei',
      share_id: parsed.shareId,
      share_title: shareTitle,
      to_parent_id: targetParentId,
      source_file_ids: fileIds,
      saved_fids: savedIds,
      cleaned_ad_fids: cleanedAdFids,
      task_id: taskId,
    };
  }

  async createShareLink({ fileIds = [], fids = [], title = '', passcode = '', expirationDays = -1 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'xunlei', message: 'fileIds 不能为空' };
    // P1-4：去掉硬写 WithPassCodeInLink:'true'，提取并持久化迅雷中文剪贴板口令
    const res = await this._requestJson('POST', '/drive/v1/share', {
      body: {
        file_ids: list,
        share_to: 'copy',
        params: { subscribe_push: 'false' },
        title: String(title || '').trim(),
        restore_limit: '-1',
        expiration_days: String(expirationDays),
        ...(passcode ? { pass_code: String(passcode).trim() } : {}),
      },
    });
    if (!res.ok) return res;
    const d = res.data || {};
    const shareUrl = String(d.share_url || (d.share_id ? `https://pan.xunlei.com/s/${d.share_id}` : '')).trim();
    if (!shareUrl) return { ok: false, code: 'XUNLEI_SHARE_URL_MISSING', mode: 'live_http', provider: 'xunlei', message: '迅雷未返回有效 share_url' };
    let clipboardToken = '';
    for (const k of ['clipboard_token', 'share_text', 'pass_code_token', 'kouling', 'command', 'copy_text', '口令']) {
      const val = String(d[k] || '').trim();
      if (val) {
        clipboardToken = val;
        break;
      }
    }
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'xunlei',
      share_id: String(d.share_id || ''),
      share_url: shareUrl,
      passcode: String(d.pass_code || passcode || ''),
      clipboard_token: clipboardToken,
    };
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

  async moveFiles({ fileIds = [], fids = [], toParentId = '', targetDirId = '' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const rawList = Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', moved_fids: [], skipped: true };
    const rawDest = String(targetDirId || toParentId || '').trim();
    const destId = rawDest === '0' || rawDest === '/' || rawDest === 'root' ? '' : rawDest;
    const res = await this._requestJson('POST', '/drive/v1/files:batchMove', {
      body: { ids: list, to: { parent_id: destId } },
    });
    if (!res.ok) return res;
    const taskId = String(res.data?.task_id || '').trim();
    if (taskId) {
      const polled = await this.pollTask(taskId);
      if (!polled.ok) return polled;
    }
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', moved_fids: list, to_parent_id: destId, task_id: taskId };
  }

  /** 统一执行迅雷 OSS STS 签名直传（<=10MB 单 PUT，>10MB 标准 OSS Multipart 分片）或兼容预签名 upload_url */
  async _uploadToXunleiStorage({ params = {}, directUploadUrl = '', size = 0, mimeType = 'application/octet-stream', readSliceFn, onProgress = null } = {}) {
    const totalSize = Math.max(0, Number(size || 0));
    const hasOssSts = Boolean(
      params?.access_key_id && params?.access_key_secret && params?.bucket && params?.key && params?.endpoint
    );
    const hasHttpDirectUrl = /^https?:\/\//i.test(String(directUploadUrl || '').trim());

    if (!hasOssSts && !hasHttpDirectUrl) {
      return { ok: false, code: 'XUNLEI_UPLOAD_URL_MISSING', mode: 'live_http', provider: 'xunlei', message: '迅雷预上传未返回有效的 OSS 凭据或上传地址' };
    }

    // 路径 A：测试 Mock 或服务端直接给了完整 https:// 预签名 upload_url
    if (!hasOssSts && hasHttpDirectUrl) {
      const fileBuf = totalSize > 0 ? await readSliceFn(0, totalSize) : Buffer.alloc(0);
      const putHeaders = {
        'Content-Type': mimeType,
        ...(params.security_token ? { 'x-oss-security-token': params.security_token } : {}),
        ...(params.authorization ? { Authorization: params.authorization } : {}),
      };
      const putRaw = await this.httpClient(String(directUploadUrl).trim(), {
        method: 'PUT',
        headers: putHeaders,
        body: fileBuf,
        timeoutMs: Math.max(this.timeoutMs, 180000),
      });
      const putParsed = await readHttpResponse(putRaw);
      if (!putParsed.ok) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'xunlei', http_status: putParsed.status, message: `迅雷文件上传失败 HTTP ${putParsed.status}` };
      }
      if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
      return { ok: true, partsCount: 1 };
    }

    // 路径 B：真实迅雷 Aliyun OSS STS 签名直传（<=10MB 单 PUT；>10MB 标准 OSS Multipart）
    const ossBase = {
      bucket: String(params.bucket).trim(),
      key: String(params.key).trim(),
      endpoint: String(params.endpoint).trim(),
      accessKeyId: String(params.access_key_id).trim(),
      accessKeySecret: String(params.access_key_secret).trim(),
      securityToken: String(params.security_token || '').trim(),
    };
    const SINGLE_PUT_MAX = 10 * 1024 * 1024;

    const putWithRetry = async (url, reqOpts, maxAttempts = 2) => {
      let lastParsed = null;
      let lastErr = null;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const raw = await this.httpClient(url, reqOpts);
          const parsed = await readHttpResponse(raw);
          lastParsed = parsed;
          if (parsed.ok) return { ok: true, parsed };
          if (parsed.status >= 500 && attempt + 1 < maxAttempts) {
            await delay(300 * (attempt + 1));
            continue;
          }
          return { ok: false, parsed };
        } catch (err) {
          lastErr = err;
          if (attempt + 1 < maxAttempts) {
            await delay(300 * (attempt + 1));
            continue;
          }
        }
      }
      if (lastParsed) return { ok: false, parsed: lastParsed };
      throw lastErr || new Error('迅雷 OSS 请求异常');
    };

    if (totalSize <= SINGLE_PUT_MAX) {
      const fileBuf = totalSize > 0 ? await readSliceFn(0, totalSize) : Buffer.alloc(0);
      const signed = signAliyunOssV1Request({
        ...ossBase,
        method: 'PUT',
        contentType: mimeType,
      });
      const putRes = await putWithRetry(signed.url, {
        method: 'PUT',
        headers: signed.headers,
        body: fileBuf,
        timeoutMs: Math.max(this.timeoutMs, 180000),
      });
      if (!putRes.ok) {
        const putParsed = putRes.parsed;
        return {
          ok: false,
          code: 'UPLOAD_PART_FAILED',
          mode: 'live_http',
          provider: 'xunlei',
          http_status: putParsed.status,
          message: `迅雷 OSS 上传失败 HTTP ${putParsed.status}${putParsed.text ? ` (${sanitizeDiagnosticMessage(putParsed.text).slice(0, 120)})` : ''}`,
        };
      }
      if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
      return { ok: true, partsCount: 1 };
    }

    // >10MB 标准 Aliyun OSS Multipart Upload (Initiate -> UploadPart -> CompleteMultipartUpload)
    const initSigned = signAliyunOssV1Request({
      ...ossBase,
      method: 'POST',
      contentType: mimeType,
      subresource: 'uploads',
    });
    const initRaw = await this.httpClient(initSigned.url, {
      method: 'POST',
      headers: initSigned.headers,
      body: '',
      timeoutMs: Math.max(this.timeoutMs, 30000),
    });
    const initParsed = await readHttpResponse(initRaw);
    const uploadIdMatch = /<UploadId>([^<]+)<\/UploadId>/i.exec(initParsed.text || '');
    const uploadId = uploadIdMatch ? uploadIdMatch[1].trim() : '';
    if (!initParsed.ok || !uploadId) {
      return {
        ok: false,
        code: 'OSS_MULTIPART_INIT_FAILED',
        mode: 'live_http',
        provider: 'xunlei',
        http_status: initParsed.status,
        message: `迅雷 OSS 分片初始化失败 HTTP ${initParsed.status}`,
      };
    }

    const partSize = Math.max(10 * 1024 * 1024, Math.ceil(totalSize / 9000));
    const totalParts = Math.max(1, Math.ceil(totalSize / partSize));
    const uploadedParts = [];
    let uploadedBytes = 0;

    for (let i = 0; i < totalParts; i++) {
      const partNumber = i + 1;
      const offset = i * partSize;
      const sliceLen = Math.min(partSize, Math.max(0, totalSize - offset));
      const chunkBuf = sliceLen > 0 ? await readSliceFn(offset, sliceLen) : Buffer.alloc(0);
      const partSigned = signAliyunOssV1Request({
        ...ossBase,
        method: 'PUT',
        contentType: 'application/octet-stream',
        subresource: `partNumber=${partNumber}&uploadId=${uploadId}`,
      });
      const partRes = await putWithRetry(partSigned.url, {
        method: 'PUT',
        headers: partSigned.headers,
        body: chunkBuf,
        timeoutMs: Math.max(this.timeoutMs, 180000),
      });
      const partParsed = partRes.parsed;
      if (!partRes.ok) {
        return {
          ok: false,
          code: 'UPLOAD_PART_FAILED',
          mode: 'live_http',
          provider: 'xunlei',
          part_number: partNumber,
          http_status: partParsed.status,
          message: `迅雷 OSS 分片 ${partNumber}/${totalParts} 上传失败 HTTP ${partParsed.status}`,
        };
      }
      const etag = String(partParsed.etag || '').replace(/^"|"$/g, '');
      uploadedParts.push({ partNumber, etag });
      uploadedBytes += chunkBuf.length;
      if (onProgress) {
        onProgress({
          uploadedBytes,
          totalBytes: totalSize,
          percent: totalSize > 0 ? Math.min(99, Math.round((uploadedBytes / totalSize) * 100)) : 99,
        });
      }
    }

    const partsXml = uploadedParts
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${p.etag}"</ETag></Part>`)
      .join('');
    const completeXml = `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`;
    const completeMd5 = crypto.createHash('md5').update(completeXml, 'utf8').digest('base64');
    const compSigned = signAliyunOssV1Request({
      ...ossBase,
      method: 'POST',
      contentType: 'application/xml',
      contentMd5: completeMd5,
      subresource: `uploadId=${uploadId}`,
    });
    const compRaw = await this.httpClient(compSigned.url, {
      method: 'POST',
      headers: compSigned.headers,
      body: completeXml,
      timeoutMs: Math.max(this.timeoutMs, 60000),
    });
    const compParsed = await readHttpResponse(compRaw);
    if (!compParsed.ok) {
      return {
        ok: false,
        code: 'OSS_MULTIPART_COMPLETE_FAILED',
        mode: 'live_http',
        provider: 'xunlei',
        http_status: compParsed.status,
        message: `迅雷 OSS 分片合并失败 HTTP ${compParsed.status}`,
      };
    }
    if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
    return { ok: true, partsCount: uploadedParts.length };
  }

  async uploadLocalFile({ localPath, toParentId = '', fileName = '', onProgress = null } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const targetPath = String(localPath || '').trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, code: 'FILE_NOT_FOUND', mode: 'live_http', provider: 'xunlei', message: `待上传本地文件不存在: ${targetPath}` };
    }
    const finalName = String(fileName || path.basename(targetPath)).trim();
    const finalMime = guessMimeType(finalName);
    const { size, sha1 } = await computeFileHashes(targetPath);

    const createRes = await this._requestJson('POST', '/drive/v1/files', {
      body: {
        kind: 'drive#file',
        name: finalName,
        parent_id: String(toParentId || ''),
        size,
        hash: sha1.toUpperCase(),
        upload_type: 'UPLOAD_TYPE_RESUMABLE',
        objProvider: { provider: 'ALIYUN' },
      },
    });
    if (!createRes.ok) return createRes;

    const d = createRes.data || {};
    const fileObj = d.file || d;
    const fileId = String(fileObj.id || '').trim();
    const resumable = d.resumable || {};
    const params = resumable.params || {};
    const directUploadUrl = String(d.upload_url || params.upload_url || (/^https?:\/\//i.test(String(params.endpoint || '')) ? params.endpoint : '')).trim();
    const hasOssSts = Boolean(params?.access_key_id && params?.access_key_secret && params?.bucket && params?.key && params?.endpoint);

    if (String(d.upload_type || '').toUpperCase() === 'UPLOAD_TYPE_UNKNOWN' || fileObj.phase === 'PHASE_TYPE_COMPLETE' || (!hasOssSts && !directUploadUrl)) {
      if (fileId && (fileObj.phase === 'PHASE_TYPE_COMPLETE' || d.rapid_upload === true || String(d.upload_type || '').toUpperCase() === 'UPLOAD_TYPE_UNKNOWN')) {
        if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
        return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', rapid_upload: true, id: fileId, fid: fileId, file_name: finalName, size, sha1 };
      }
      return { ok: false, code: 'XUNLEI_UPLOAD_URL_MISSING', mode: 'live_http', provider: 'xunlei', message: '迅雷预上传未返回可写 OSS 参数或上传地址' };
    }

    const upRes = await this._uploadToXunleiStorage({
      params,
      directUploadUrl,
      size,
      mimeType: finalMime,
      readSliceFn: async (offset, len) => readFileSlice(targetPath, offset, len),
      onProgress,
    });
    if (!upRes.ok) return upRes;

    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'xunlei',
      rapid_upload: false,
      id: fileId,
      fid: fileId,
      file_name: finalName,
      size,
      sha1,
      parts_count: upRes.partsCount || 1,
    };
  }

  /** 迅雷零落盘纯内存分片直传（SHA1 优先秒传 + OSS V1 签名直传 / 大文件 Multipart 分片） */
  async uploadFromStreamSource({
    fileName = '',
    size = 0,
    sha1 = '',
    mimeType = '',
    toParentId = '',
    readChunk = null,
    onProgress = null,
  } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const finalName = String(fileName || '').trim();
    if (!finalName || !sha1 || typeof readChunk !== 'function') {
      return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'xunlei', message: '迅雷零落盘上传缺少 fileName/sha1 或 readChunk' };
    }
    const totalSize = Math.max(0, Number(size || 0));
    const finalMime = String(mimeType || guessMimeType(finalName));

    const createRes = await this._requestJson('POST', '/drive/v1/files', {
      body: {
        kind: 'drive#file',
        name: finalName,
        parent_id: String(toParentId || ''),
        size: totalSize,
        hash: sha1.toUpperCase(),
        upload_type: 'UPLOAD_TYPE_RESUMABLE',
        objProvider: { provider: 'ALIYUN' },
      },
    });
    if (!createRes.ok) return createRes;

    const d = createRes.data || {};
    const fileObj = d.file || d;
    const fileId = String(fileObj.id || '').trim();
    const resumable = d.resumable || {};
    const params = resumable.params || {};
    const directUploadUrl = String(d.upload_url || params.upload_url || (/^https?:\/\//i.test(String(params.endpoint || '')) ? params.endpoint : '')).trim();
    const hasOssSts = Boolean(params?.access_key_id && params?.access_key_secret && params?.bucket && params?.key && params?.endpoint);

    if (String(d.upload_type || '').toUpperCase() === 'UPLOAD_TYPE_UNKNOWN' || fileObj.phase === 'PHASE_TYPE_COMPLETE' || (!hasOssSts && !directUploadUrl)) {
      if (fileId && (fileObj.phase === 'PHASE_TYPE_COMPLETE' || d.rapid_upload === true || String(d.upload_type || '').toUpperCase() === 'UPLOAD_TYPE_UNKNOWN')) {
        if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
        return {
          ok: true,
          code: 'OK',
          mode: 'live_http',
          provider: 'xunlei',
          rapid_upload: true,
          transferMode: 'zero_disk_instant',
          localDiskPeakBytes: 0,
          id: fileId,
          fid: fileId,
          file_name: finalName,
          size: totalSize,
          sha1,
        };
      }
      return { ok: false, code: 'XUNLEI_UPLOAD_URL_MISSING', mode: 'live_http', provider: 'xunlei', message: '迅雷预上传未返回可写 OSS 参数或上传地址' };
    }

    // 仅当无 OSS STS 且走单 URL PUT 超过 128MB 时才回退滚动缓存；标准 OSS STS 支持任意大文件 10MB 滑动内存 Multipart！
    const MAX_SINGLE_PUT_RAM = 128 * 1024 * 1024;
    if (!hasOssSts && totalSize > MAX_SINGLE_PUT_RAM) {
      return {
        ok: false,
        code: 'FALLBACK_ROLLING_CACHE',
        mode: 'live_http',
        provider: 'xunlei',
        message: '迅雷单文件超过 128MB 且未命中秒传，自动切入逐文件滚动中转',
      };
    }

    let upRes;
    try {
      upRes = await this._uploadToXunleiStorage({
        params,
        directUploadUrl,
        size: totalSize,
        mimeType: finalMime,
        readSliceFn: async (offset, len) => {
          const rawChunk = len > 0 ? await readChunk(offset, len) : Buffer.alloc(0);
          return Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk || []);
        },
        onProgress,
      });
    } catch (err) {
      return {
        ok: false,
        code: 'STREAM_CHUNK_READ_FAILED',
        mode: 'live_http',
        provider: 'xunlei',
        message: sanitizeDiagnosticMessage(err?.message || err || '读取迅雷零落盘流失败'),
      };
    }
    if (!upRes.ok) return upRes;

    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'xunlei',
      rapid_upload: false,
      transferMode: 'zero_disk_stream',
      localDiskPeakBytes: 0,
      id: fileId,
      fid: fileId,
      file_name: finalName,
      size: totalSize,
      sha1,
      parts_count: upRes.partsCount || 1,
    };
  }

  async listSavedFiles({ parentId = '', savedFids = [], cleanAds = true, maxDepth = 4 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const files = [];
    const allowedSet = Array.isArray(savedFids) && savedFids.length > 0 ? new Set(savedFids.map(String)) : null;

    const walk = async (dirId, prefix, depth, filterSet) => {
      if (depth > maxDepth) return { ok: true };
      let pageToken = '';
      const seenTokens = new Set();
      for (let pageIdx = 0; pageIdx < 100; pageIdx += 1) {
        if (pageToken) {
          if (seenTokens.has(pageToken)) break;
          seenTokens.add(pageToken);
        }
        const listed = await this.listDir({ parentId: dirId, limit: 200, pageToken });
        if (!listed.ok) return listed;
        for (const f of listed.files || []) {
          if (filterSet && !filterSet.has(String(f.id || f.fid))) continue;
          if (!f.dir && f.phase && String(f.phase).toUpperCase() !== 'PHASE_TYPE_COMPLETE') continue;
          if (cleanAds && !f.dir && isCloudAdFileName(f.file_name)) continue;
          const relPath = prefix ? `${prefix}/${f.file_name}` : f.file_name;
          if (f.dir) {
            const sub = await walk(f.id || f.fid, relPath, depth + 1, null);
            if (!sub.ok) return sub;
          } else {
            files.push({ fid: String(f.id || f.fid), id: String(f.id || f.fid), file_name: String(f.file_name), relPath, size: Number(f.size || 0) });
          }
        }
        const nextToken = String(listed.next_page_token || '').trim();
        if (!nextToken || nextToken === pageToken) break;
        pageToken = nextToken;
      }
      return { ok: true };
    };

    const walked = await walk(String(parentId || ''), '', 0, allowedSet);
    if (!walked.ok) return walked;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'xunlei', files, totalBytes: files.reduce((s, f) => s + Number(f.size || 0), 0) };
  }

  async getDownloadUrl(fid) {
    if (!this.hasCredential()) return unconfiguredResult('xunlei');
    const id = typeof fid === 'object' && fid !== null ? String(fid.id || fid.fid || '').trim() : String(fid || '').trim();
    if (!id) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'xunlei', message: 'fileId 不能为空' };
    const res = await this._requestJson('GET', `/drive/v1/files/${encodeURIComponent(id)}`);
    if (!res.ok) return res;
    const d = res.data || {};
    const downloadUrl = String(d.web_content_link || d.download_url || d.medias?.[0]?.link?.url || '').trim();
    if (!downloadUrl) return { ok: false, code: 'XUNLEI_DOWNLOAD_URL_MISSING', mode: 'live_http', provider: 'xunlei', message: '迅雷云盘未返回有效文件下载直链' };
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'xunlei',
      fid: id,
      file_name: String(d.name || ''),
      size: Number(d.size || 0),
      download_url: downloadUrl,
      headers: {
        'User-Agent': DEFAULT_BROWSER_UA,
        Referer: 'https://pan.xunlei.com/',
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
      provider: 'xunlei',
    });
  }
}
