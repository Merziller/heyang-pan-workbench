/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【Google Drive 官方 OAuth 2.0 / Service Account 原生 Drive API v3 + rclone 双模驱动 (server/cloud/google-drive.mjs)】
 * 1. Mode A（首选 · 免装第三方 rclone，纯 Node.js 原生 REST API v3）：
 *    - 支持标准 Google OAuth 2.0 PKCE 授权（refresh_token 自动刷新）与 Service Account JWT RS256 直连；
 *    - 原生实现配额查询 (/drive/v3/about)、列目录/建目录/重命名/移动/删除 (/drive/v3/files)、
 *      8MB 官方断点续传上传 (uploadType=resumable) 与零落盘纯内存分片上传 (uploadFromStreamSource)；
 * 2. Mode B（兼容 · 可选 rclone）：
 *    - 保留全部原有 rclone 驱动能力，仅当凭据为 rclone remote 名且未提供 OAuth/SA 凭据时走 rclone；
 * 3. 提供 GoogleOAuthManager 管理本机 Loopback PKCE 授权会话（严守 127.0.0.1 回环安全边界）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
  defaultHttpClient,
  guessMimeType,
  readFileSlice,
  readHttpResponse,
  sanitizeDiagnosticMessage,
  streamDownloadToLocal,
} from './base.mjs';

/**
 * 区分 rclone 良性 NOTICE 告警（如共享 Google Drive client_id 退役提示）与真正的致命错误：
 * - 将 NOTICE 行剥离到 notices[]，避免截断或掩盖后面的真实错误，更严禁把纯 NOTICE 误标红为账号异常！
 */
export function classifyRcloneStderr(rawStderr = '', fallbackMessage = '') {
  const lines = String(rawStderr || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const notices = [];
  const errors = [];
  let inNoticeContinuation = false;

  for (const line of lines) {
    const isTimestampedNotice = /^(?:\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}\s+)?NOTICE\s*:/i.test(line);
    const isTimestampedOther = /^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}:\d{2}\s+(?:ERROR|CRITICAL|FATAL|Failed)\b/i.test(line);
    const hasFatalKeyword = /\b(?:ERROR|CRITICAL|FATAL|Failed to|invalid_grant|oauth2:|token expired|access_denied|permission denied)\b/i.test(line);

    if (isTimestampedNotice && !hasFatalKeyword) {
      notices.push(line);
      inNoticeContinuation = true;
      continue;
    }
    if (inNoticeContinuation && !isTimestampedOther && !hasFatalKeyword && !/^\d{4}\/\d{2}\/\d{2}\s/.test(line)) {
      notices.push(line);
      continue;
    }
    inNoticeContinuation = false;
    errors.push(line);
  }

  const noticeSummary = notices.join(' ').slice(0, 320);
  const cleanError = errors.join(' | ').trim();
  const isNoticeOnly = notices.length > 0 && errors.length === 0;
  return {
    notices,
    errors,
    noticeSummary,
    cleanError: cleanError || (isNoticeOnly ? '' : String(fallbackMessage || '').trim()),
    effectiveErrorMessage: cleanError || String(fallbackMessage || '').trim(),
    isNoticeOnly,
  };
}

/** 判断一条历史错误信息是否仅包含 rclone 良性 NOTICE（无真实鉴权/IO 错误） */
export function isBenignRcloneNoticeOnly(rawMessage = '') {
  const text = String(rawMessage || '').trim();
  if (!text) return false;
  if (!/\bNOTICE\s*:/i.test(text)) return false;
  const cls = classifyRcloneStderr(text);
  return cls.isNoticeOnly;
}

/**
 * Windows 上 Node.js 默认 execFile 会向子进程传递打开的 stdin 管道，导致 rclone 等待 stdin EOF 卡死直至超时。
 * 统一改为 spawn + stdio:['ignore','pipe','pipe']，彻底根治 rclone lsjson/about/link/mkdir 等命令卡死问题。
 */
function execFileAsync(file, args = [], opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, Array.isArray(args) ? args : [], {
      shell: false,
      windowsHide: opts.windowsHide !== false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: opts.env || process.env,
      cwd: opts.cwd || undefined,
    });
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    let timer = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    if (opts.timeout && Number(opts.timeout) > 0) {
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        const rawStderr = Buffer.concat(errChunks).toString('utf8');
        const cls = classifyRcloneStderr(rawStderr, `Command timed out after ${opts.timeout}ms: ${file}`);
        const e = new Error(cls.effectiveErrorMessage);
        e.killed = true;
        e.timedOut = true;
        e.stdout = Buffer.concat(outChunks).toString('utf8');
        e.stderr = cls.cleanError;
        e.rawStderr = rawStderr;
        e.rcloneNotice = cls.noticeSummary;
        finish(e);
      }, Number(opts.timeout));
    }
    child.stdout?.on('data', (c) => outChunks.push(c));
    child.stderr?.on('data', (c) => errChunks.push(c));
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const rawStderr = Buffer.concat(errChunks).toString('utf8');
      const cls = classifyRcloneStderr(rawStderr, `Command failed with exit code ${code}`);
      if (code === 0) {
        finish(null, { stdout, stderr: cls.cleanError, rawStderr, rcloneNotice: cls.noticeSummary });
      } else {
        const e = new Error(cls.effectiveErrorMessage);
        e.code = code;
        e.stdout = stdout;
        e.stderr = cls.cleanError;
        e.rawStderr = rawStderr;
        e.rcloneNotice = cls.noticeSummary;
        e.isNoticeOnly = cls.isNoticeOnly;
        finish(e);
      }
    });
  });
}

export const GOOGLE_OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
export const GOOGLE_DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
export const GOOGLE_DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function escapeDriveQueryLiteral(str = '') {
  return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function tryParseJsonObject(raw) {
  if (raw && typeof raw === 'object') return raw;
  const text = String(raw || '').trim();
  if (!text || (!text.startsWith('{') && !text.startsWith('['))) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const __gDriveFilename = fileURLToPath(import.meta.url);
const __gDriveDirname = path.dirname(__gDriveFilename);
const REPO_ROOT = path.resolve(__gDriveDirname, '..', '..');

/** 计算工坊私有绿色 rclone 二进制路径（绝不修改系统 PATH 或全局环境变量） */
export function getPrivateRcloneBinPath(dataDir = '') {
  const dir = String(dataDir || '').trim();
  if (!dir) return '';
  return path.join(path.resolve(dir), 'bin', process.platform === 'win32' ? 'rclone.exe' : 'rclone');
}

/** 计算随包内置绿色 rclone 二进制路径 (REPO_ROOT/bin/rclone[.exe]) */
export function getBundledRcloneBinPath(rootDir = REPO_ROOT) {
  return path.join(path.resolve(rootDir || REPO_ROOT), 'bin', process.platform === 'win32' ? 'rclone.exe' : 'rclone');
}

/** 探测 rclone 二进制：优先显式/环境变量 > 随包 bin/rclone(.exe) > 私有 data/bin/rclone(.exe) > deps-paths.json > 系统 PATH（绝不改系统环境变量） */
export async function detectRcloneBinary({ explicitBin = '', dataDir = '', rootDir = REPO_ROOT, execFileFn = execFileAsync } = {}) {
  const candidates = [];
  const custom = String(explicitBin || process.env.RCLONE_BIN || '').trim();
  if (custom) candidates.push({ bin: custom, source: 'custom' });

  const bundledBin = getBundledRcloneBinPath(rootDir);
  if (bundledBin && fs.existsSync(bundledBin)) {
    candidates.push({ bin: bundledBin, source: 'bundled' });
  }

  const privateBin = getPrivateRcloneBinPath(dataDir);
  if (privateBin && fs.existsSync(privateBin)) {
    candidates.push({ bin: privateBin, source: 'private' });
  }

  try {
    const resolvedData = dataDir ? path.resolve(dataDir) : path.join(path.resolve(rootDir || REPO_ROOT), 'data');
    const cfgPath = path.join(resolvedData, 'deps-paths.json');
    if (fs.existsSync(cfgPath)) {
      const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (saved?.rclone && fs.existsSync(saved.rclone)) {
        candidates.push({ bin: String(saved.rclone), source: 'saved' });
      }
    }
  } catch {}

  candidates.push({ bin: process.platform === 'win32' ? 'rclone.exe' : 'rclone', source: 'path' });
  if (process.platform === 'win32') candidates.push({ bin: 'rclone', source: 'path' });

  const seen = new Set();
  for (const item of candidates) {
    if (!item.bin || seen.has(item.bin)) continue;
    seen.add(item.bin);
    try {
      const { stdout } = await execFileFn(item.bin, ['version'], {
        shell: false,
        windowsHide: true,
        timeout: 5000,
      });
      const firstLine = String(stdout || '').split(/\r?\n/)[0] || '';
      const verMatch = /rclone\s+(v[\d.]+)/i.exec(firstLine);
      const version = verMatch ? verMatch[1] : firstLine.trim() || 'unknown';
      return {
        installed: true,
        available: true,
        binary: item.bin,
        binaryPath: item.bin,
        version,
        source: item.source,
        privateBinPath: privateBin,
      };
    } catch {
      // try next candidate
    }
  }

  return {
    installed: false,
    available: false,
    binary: '',
    binaryPath: '',
    version: '',
    source: '',
    privateBinPath: privateBin,
    installHint: '可点击弹窗「一键自动准备官方组件」将绿色版 rclone 存放于工坊私有目录，或切换方式二使用自有 Google Cloud 凭据。',
  };
}

/** 使用原生 Node crypto RS256 为 Google Service Account 签发 OAuth2 JWT Assertion */
export function buildGoogleServiceAccountJwt({ clientEmail, privateKey, tokenUri = GOOGLE_OAUTH_TOKEN_URL, scope = GOOGLE_DRIVE_SCOPE, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: clientEmail,
      scope,
      aud: tokenUri || GOOGLE_OAUTH_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(privateKey));
  return `${signingInput}.${signature}`;
}

export class GoogleDriveColdBackupProvider extends BaseNetdiskProvider {
  constructor({
    credential = null,
    getCredential = null,
    remoteName = '',
    baseDir = 'HeyangPan_ColdBackup',
    rcloneBin = '',
    rcloneConfigPath = '',
    dataDir = '',
    httpClient = null,
    execFileFn = null,
    spawnFn = null,
    onCredentialRotated = null,
    timeoutMs = 30000,
  } = {}) {
    super({ provider: 'google_drive', httpClient, timeoutMs, onCredentialRotated });
    const parsedStatic = tryParseJsonObject(credential) || tryParseJsonObject(remoteName);
    this._staticCred = parsedStatic ? { ...parsedStatic } : null;
    this._getCredential = typeof getCredential === 'function' ? getCredential : null;
    this._remoteName = parsedStatic
      ? String(parsedStatic.remote || parsedStatic.remote_name || '').trim().replace(/:$/, '')
      : String(remoteName || '').trim().replace(/:$/, '');
    this._baseDir = String(baseDir || this._staticCred?.base_dir || this._staticCred?.baseDir || 'HeyangPan_ColdBackup').trim().replace(/^\/+|\/+$/g, '');
    this._rcloneBin = String(rcloneBin || this._staticCred?.rclone_bin || '').trim();
    this._rcloneConfigPath = String(rcloneConfigPath || this._staticCred?.rclone_config || '').trim();
    this._dataDir = String(dataDir || '').trim();
    this.execFileFn = typeof execFileFn === 'function' ? execFileFn : execFileAsync;
    this.spawnFn = typeof spawnFn === 'function' ? spawnFn : spawn;

    // 原生 Drive API v3 运行时令牌缓存与目录 ID 缓存
    this._accessToken = String(this._staticCred?.access_token || this._staticCred?.accessToken || '').trim();
    this._accessExpiresAtMs = Number(this._staticCred?.expires_at_ms || this._staticCred?.expiry_date || 0);
    this._folderIdCache = new Map();
  }

  getCapabilities() {
    return {
      provider: 'google_drive',
      quota: true,
      listDir: true,
      ensureDir: true,
      transfer: false,
      createShare: true,
      deleteFiles: true,
      renameFile: true,
      moveFiles: true,
      uploadLocal: true,
      downloadDirect: true,
      coldBackup: true,
      probeShare: false,
      oauth2Native: true,
    };
  }

  _resolveConfig() {
    let rawObj = this._staticCred ? { ...this._staticCred } : null;
    let remote = this._remoteName;

    if (!rawObj && !remote && this._getCredential) {
      const raw = this._getCredential();
      const parsed = tryParseJsonObject(raw);
      if (parsed) {
        rawObj = { ...parsed };
        this._staticCred = rawObj;
      } else if (typeof raw === 'string' && raw.trim()) {
        remote = raw.trim().replace(/:$/, '');
      }
    }

    // 兼容 Google Cloud Console 下载的 installed/web 嵌套 credentials.json
    const nestedClient = rawObj?.installed || rawObj?.web || null;
    const clientId = String(rawObj?.client_id || rawObj?.clientId || rawObj?.oauth_client_id || nestedClient?.client_id || '').trim();
    const clientSecret = String(rawObj?.client_secret || rawObj?.clientSecret || rawObj?.oauth_client_secret || nestedClient?.client_secret || '').trim();
    const refreshToken = String(rawObj?.refresh_token || rawObj?.refreshToken || '').trim();
    const accessToken = String(this._accessToken || rawObj?.access_token || rawObj?.accessToken || '').trim();
    const clientEmail = String(rawObj?.client_email || rawObj?.clientEmail || '').trim();
    const privateKey = String(rawObj?.private_key || rawObj?.privateKey || '').replace(/\\n/g, '\n').trim();
    const tokenUri = String(rawObj?.token_uri || rawObj?.tokenUri || GOOGLE_OAUTH_TOKEN_URL).trim();

    if (!remote && rawObj) {
      remote = String(rawObj.remote || rawObj.remote_name || '').trim().replace(/:$/, '');
    }
    const baseDir = String(rawObj?.base_dir || rawObj?.baseDir || this._baseDir || 'HeyangPan_ColdBackup').trim().replace(/^\/+|\/+$/g, '') || 'HeyangPan_ColdBackup';
    const configPath = String(rawObj?.rclone_config || this._rcloneConfigPath || '').trim();

    // 判定当前认证模式：优先官方 Service Account / OAuth 2.0，其次 rclone 兼容模式
    const explicitMode = String(rawObj?.authMode || rawObj?.auth_mode || '').trim().toLowerCase();
    let authMode = 'none';
    if ((explicitMode === 'service_account' || rawObj?.type === 'service_account' || (clientEmail && privateKey)) && clientEmail && privateKey) {
      authMode = 'service_account';
    } else if (explicitMode === 'oauth2' || refreshToken || (accessToken && !remote)) {
      authMode = 'oauth2';
    } else if (remote) {
      authMode = 'rclone';
    } else if (clientId) {
      authMode = 'oauth2_pending';
    }

    return {
      authMode,
      remote,
      baseDir,
      configPath,
      clientId,
      clientSecret,
      refreshToken,
      accessToken,
      clientEmail,
      privateKey,
      tokenUri,
      rawObj,
    };
  }

  _isNativeApiMode() {
    const mode = this._resolveConfig().authMode;
    return mode === 'oauth2' || mode === 'service_account';
  }

  supportsZeroDiskStream() {
    return this._isNativeApiMode();
  }

  hasCredential() {
    const cfg = this._resolveConfig();
    return cfg.authMode === 'oauth2' || cfg.authMode === 'service_account' || cfg.authMode === 'rclone';
  }

  _withConfigArgs(args, configPath) {
    return configPath ? ['--config', configPath, ...args] : args;
  }

  /** 获取有效的 Google OAuth2 Bearer access_token（自动刷新与缓存） */
  async _ensureAccessToken({ force = false } = {}) {
    const cfg = this._resolveConfig();
    if (!force && this._accessToken && this._accessExpiresAtMs > Date.now() + 60000) {
      return { ok: true, accessToken: this._accessToken, authMode: cfg.authMode };
    }
    if (cfg.authMode === 'oauth2' && !cfg.refreshToken && cfg.accessToken) {
      this._accessToken = cfg.accessToken;
      return { ok: true, accessToken: cfg.accessToken, authMode: 'oauth2' };
    }

    if (cfg.authMode === 'service_account') {
      if (!cfg.clientEmail || !cfg.privateKey) {
        return { ok: false, code: 'CREDENTIAL_MISSING', mode: 'service_account', provider: 'google_drive', message: 'Google Service Account 缺少 client_email 或 private_key' };
      }
      try {
        const assertion = buildGoogleServiceAccountJwt({
          clientEmail: cfg.clientEmail,
          privateKey: cfg.privateKey,
          tokenUri: cfg.tokenUri,
        });
        const form = new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        });
        const raw = await this.httpClient(cfg.tokenUri || GOOGLE_OAUTH_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': DEFAULT_BROWSER_UA },
          body: form.toString(),
          timeoutMs: this.timeoutMs,
        });
        const parsed = await readHttpResponse(raw);
        const token = String(parsed.json?.access_token || '').trim();
        if (!parsed.ok || !token) {
          return {
            ok: false,
            code: parsed.status === 401 || parsed.status === 400 ? 'AUTH_EXPIRED' : 'GOOGLE_TOKEN_FAILED',
            mode: 'service_account',
            provider: 'google_drive',
            http_status: parsed.status,
            message: sanitizeDiagnosticMessage(parsed.json?.error_description || parsed.json?.error || `Google Service Account 换取令牌失败 HTTP ${parsed.status}`),
          };
        }
        const expiresIn = Math.max(60, Number(parsed.json?.expires_in || 3600));
        this._accessToken = token;
        this._accessExpiresAtMs = Date.now() + expiresIn * 1000;
        return { ok: true, accessToken: token, authMode: 'service_account' };
      } catch (err) {
        return {
          ok: false,
          code: 'GOOGLE_TOKEN_ERROR',
          mode: 'service_account',
          provider: 'google_drive',
          message: sanitizeDiagnosticMessage(err?.message || err || 'Google Service Account JWT 签名或网络异常'),
        };
      }
    }

    if (cfg.authMode === 'oauth2') {
      if (!cfg.refreshToken || !cfg.clientId) {
        return {
          ok: false,
          code: 'CREDENTIAL_MISSING',
          mode: 'oauth2',
          provider: 'google_drive',
          message: 'Google OAuth 2.0 凭据不完整（需要 client_id 与 refresh_token），请点击「打开 Google 官方安全授权页」重新授权',
        };
      }
      try {
        const form = new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: cfg.clientId,
          refresh_token: cfg.refreshToken,
        });
        if (cfg.clientSecret) form.set('client_secret', cfg.clientSecret);
        const raw = await this.httpClient(GOOGLE_OAUTH_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': DEFAULT_BROWSER_UA },
          body: form.toString(),
          timeoutMs: this.timeoutMs,
        });
        const parsed = await readHttpResponse(raw);
        const token = String(parsed.json?.access_token || '').trim();
        if (!parsed.ok || !token) {
          const isRevoked = parsed.status === 400 || parsed.status === 401 || /invalid_grant/i.test(String(parsed.json?.error || ''));
          return {
            ok: false,
            code: isRevoked ? 'AUTH_EXPIRED' : 'GOOGLE_TOKEN_FAILED',
            mode: 'oauth2',
            provider: 'google_drive',
            http_status: parsed.status,
            message: sanitizeDiagnosticMessage(parsed.json?.error_description || parsed.json?.error || `Google OAuth 令牌刷新失败 HTTP ${parsed.status}`),
          };
        }
        const expiresIn = Math.max(60, Number(parsed.json?.expires_in || 3600));
        this._accessToken = token;
        this._accessExpiresAtMs = Date.now() + expiresIn * 1000;
        const nextRefresh = String(parsed.json?.refresh_token || cfg.refreshToken).trim();
        if (nextRefresh !== cfg.refreshToken && this._staticCred) {
          this._staticCred = { ...this._staticCred, refresh_token: nextRefresh, access_token: token, expires_at_ms: this._accessExpiresAtMs };
          await this._notifyCredentialRotated(this._staticCred);
        }
        return { ok: true, accessToken: token, authMode: 'oauth2' };
      } catch (err) {
        return {
          ok: false,
          code: 'NETWORK_ERROR',
          mode: 'oauth2',
          provider: 'google_drive',
          message: sanitizeDiagnosticMessage(err?.message || err || '请求 Google OAuth 令牌网关网络异常'),
        };
      }
    }

    return { ok: false, code: 'CREDENTIAL_MISSING', mode: 'oauth2', provider: 'google_drive', message: '未配置 Google Drive OAuth 2.0 或 Service Account 凭据' };
  }

  /** 统一原生 Google Drive REST API v3 JSON 请求器（自动 401 续签重试一次） */
  async _driveApiJson(method, apiPath, { query = null, body = null, headers = {}, retryAuth = true, baseUrl = GOOGLE_DRIVE_API_BASE } = {}) {
    const tok = await this._ensureAccessToken();
    if (!tok.ok) return tok;

    const u = new URL(`${baseUrl}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`);
    if (query && typeof query === 'object') {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
      }
    }

    const reqHeaders = {
      Authorization: `Bearer ${tok.accessToken}`,
      Accept: 'application/json',
      'User-Agent': DEFAULT_BROWSER_UA,
      ...headers,
    };
    let payloadBody;
    if (body !== null && body !== undefined) {
      if (typeof body === 'string' || Buffer.isBuffer(body)) {
        payloadBody = body;
      } else {
        reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json; charset=utf-8';
        payloadBody = JSON.stringify(body);
      }
    }

    try {
      const raw = await this.httpClient(u.toString(), {
        method,
        headers: reqHeaders,
        body: payloadBody,
        timeoutMs: this.timeoutMs,
      });
      const parsed = await readHttpResponse(raw);
      if (parsed.status === 401 && retryAuth) {
        this._accessToken = '';
        this._accessExpiresAtMs = 0;
        const refreshed = await this._ensureAccessToken({ force: true });
        if (refreshed.ok) {
          return this._driveApiJson(method, apiPath, { query, body, headers, retryAuth: false, baseUrl });
        }
        return refreshed;
      }
      if (!parsed.ok) {
        const errMsg = parsed.json?.error?.message || parsed.text || `Google Drive API 异常 HTTP ${parsed.status}`;
        return {
          ok: false,
          code: parsed.status === 401 ? 'AUTH_EXPIRED' : parsed.status === 429 ? 'RATE_LIMITED' : parsed.status === 404 ? 'NOT_FOUND' : 'GOOGLE_API_ERROR',
          mode: tok.authMode,
          provider: 'google_drive',
          http_status: parsed.status,
          message: sanitizeDiagnosticMessage(errMsg),
        };
      }
      return { ok: true, code: 'OK', mode: tok.authMode, provider: 'google_drive', status: parsed.status, data: parsed.json ?? {} };
    } catch (err) {
      return {
        ok: false,
        code: 'NETWORK_ERROR',
        mode: tok.authMode,
        provider: 'google_drive',
        message: sanitizeDiagnosticMessage(err?.message || err || 'Google Drive API 网络错误'),
      };
    }
  }

  /** 按相对路径在 Google Drive 根下逐级定位或创建文件夹，返回目标 folderId */
  async _resolveOrCreateDriveFolderPath(relPath = '', { parentId = 'root', createIfMissing = true } = {}) {
    const clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
    const startParent = String(parentId || 'root').trim() || 'root';
    if (!clean) {
      return { ok: true, id: startParent, path: '' };
    }
    const cacheKey = `${startParent}::${clean}`;
    if (this._folderIdCache.has(cacheKey)) {
      return { ok: true, id: this._folderIdCache.get(cacheKey), path: clean, cached: true };
    }

    const segments = clean.split('/').map((s) => s.trim()).filter(Boolean);
    let curParent = startParent;
    let accPath = '';
    for (const seg of segments) {
      accPath = accPath ? `${accPath}/${seg}` : seg;
      const segKey = `${startParent}::${accPath}`;
      if (this._folderIdCache.has(segKey)) {
        curParent = this._folderIdCache.get(segKey);
        continue;
      }
      const q = `name = '${escapeDriveQueryLiteral(seg)}' and '${escapeDriveQueryLiteral(curParent)}' in parents and mimeType = '${GOOGLE_DRIVE_FOLDER_MIME}' and trashed = false`;
      const searchRes = await this._driveApiJson('GET', '/files', {
        query: { q, fields: 'files(id,name)', pageSize: 10, spaces: 'drive' },
      });
      if (!searchRes.ok) return searchRes;
      const existing = Array.isArray(searchRes.data?.files) ? searchRes.data.files[0] : null;
      if (existing?.id) {
        curParent = String(existing.id);
        this._folderIdCache.set(segKey, curParent);
        continue;
      }
      if (!createIfMissing) {
        return { ok: false, code: 'DIR_NOT_FOUND', mode: this._resolveConfig().authMode, provider: 'google_drive', message: `Google Drive 目录不存在: ${accPath}` };
      }
      const createRes = await this._driveApiJson('POST', '/files', {
        query: { fields: 'id,name' },
        body: { name: seg, mimeType: GOOGLE_DRIVE_FOLDER_MIME, parents: [curParent] },
      });
      if (!createRes.ok) return createRes;
      curParent = String(createRes.data?.id || '');
      if (!curParent) {
        return { ok: false, code: 'GOOGLE_MKDIR_FAILED', mode: this._resolveConfig().authMode, provider: 'google_drive', message: `创建 Google Drive 目录 ${seg} 未返回 ID` };
      }
      this._folderIdCache.set(segKey, curParent);
    }

    return { ok: true, id: curParent, path: clean };
  }

  /** 根据 Drive fileId 或相对路径定位具体文件/目录 ID */
  async _resolveDriveEntryId(idOrPath, fallbackParent = 'root') {
    const raw = String(idOrPath || '').trim();
    if (!raw) return { ok: false, code: 'BAD_REQUEST', message: '缺少目标文件 ID 或路径' };
    // 若看起来不含斜杠且非根相对路径，直接当作 Drive fileId
    if (!raw.includes('/')) {
      return { ok: true, id: raw };
    }
    const clean = raw.replace(/^\/+|\/+$/g, '');
    const parts = clean.split('/').filter(Boolean);
    const name = parts.pop();
    const dirRel = parts.join('/');
    const parentRes = dirRel
      ? await this._resolveOrCreateDriveFolderPath(dirRel, { parentId: fallbackParent, createIfMissing: false })
      : { ok: true, id: fallbackParent };
    if (!parentRes.ok) return parentRes;
    const q = `name = '${escapeDriveQueryLiteral(name)}' and '${escapeDriveQueryLiteral(parentRes.id)}' in parents and trashed = false`;
    const found = await this._driveApiJson('GET', '/files', { query: { q, fields: 'files(id,name,parents)', pageSize: 5 } });
    if (!found.ok) return found;
    const hit = Array.isArray(found.data?.files) ? found.data.files[0] : null;
    if (!hit?.id) return { ok: false, code: 'NOT_FOUND', provider: 'google_drive', message: `未找到 Google Drive 条目: ${raw}` };
    return { ok: true, id: String(hit.id), parents: hit.parents || [] };
  }

  async probeEnvironment() {
    const cfg = this._resolveConfig();
    if (cfg.authMode === 'oauth2' || cfg.authMode === 'service_account') {
      return {
        ok: true,
        code: 'OK',
        provider: 'google_drive',
        authMode: cfg.authMode,
        mode: cfg.authMode,
        nativeApiReady: true,
        oauthReady: true,
        installed: true,
        baseDir: cfg.baseDir,
        configuredRemote: cfg.remote || '',
        remotes: [],
        message:
          cfg.authMode === 'service_account'
            ? 'Google Drive 官方 Service Account REST API v3 就绪（免装 rclone）'
            : 'Google Drive 官方 OAuth 2.0 REST API v3 就绪（免装 rclone，支持零落盘分片直传）',
      };
    }

    const binInfo = await detectRcloneBinary({ explicitBin: this._rcloneBin, dataDir: this._dataDir, execFileFn: this.execFileFn });
    if (!binInfo.installed) {
      return {
        ok: false,
        code: 'RCLONE_NOT_FOUND',
        provider: 'google_drive',
        authMode: 'oauth2',
        nativeApiReady: true,
        installed: false,
        remotes: [],
        configuredRemote: cfg.remote,
        oauthReady: Boolean(cfg.clientId),
        installHint: binInfo.installHint,
        message: '可直接通过「Google 官方 OAuth 2.0 一键直连」接入（免装 rclone）；如需使用 rclone 兼容模式请先安装 rclone。',
      };
    }

    let remotes = [];
    try {
      const { stdout } = await this.execFileFn(
        binInfo.binary,
        this._withConfigArgs(['listremotes'], cfg.configPath),
        { shell: false, windowsHide: true, timeout: 8000 }
      );
      remotes = String(stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/:$/, ''))
        .filter(Boolean);
    } catch {
      remotes = [];
    }

    const activeRemote = cfg.remote || remotes.find((r) => /gdrive|google/i.test(r)) || '';
    return {
      ok: Boolean(activeRemote),
      code: activeRemote ? 'OK' : 'RCLONE_REMOTE_MISSING',
      provider: 'google_drive',
      authMode: activeRemote ? 'rclone' : 'oauth2',
      nativeApiReady: true,
      installed: true,
      binary: binInfo.binary,
      version: binInfo.version,
      remotes,
      configuredRemote: activeRemote,
      baseDir: cfg.baseDir,
      oauthReady: Boolean(cfg.clientId),
      message: activeRemote
        ? `rclone ${binInfo.version} 兼容模式就绪，已绑定 remote: ${activeRemote}（亦随时支持切换 Google 官方 OAuth 2.0 原生直连）`
        : `推荐直接使用免安装的「Google 官方 OAuth 2.0 一键直连」；本机也已检测到 rclone ${binInfo.version} 可供可选兼容模式使用。`,
    };
  }

  async checkAuthAndQuota() {
    if (this._isNativeApiMode()) {
      const res = await this._driveApiJson('GET', '/about', {
        query: { fields: 'storageQuota,user' },
      });
      if (!res.ok) return res;
      const sq = res.data?.storageQuota || {};
      const total = Number(sq.limit || 0);
      const used = Number(sq.usage ?? sq.usageInDrive ?? 0);
      const free = total > 0 ? Math.max(0, total - used) : 0;
      const userEmail = String(res.data?.user?.emailAddress || '');
      return {
        ok: true,
        code: 'OK',
        mode: res.mode,
        authMode: res.mode,
        provider: 'google_drive',
        authenticated: true,
        email: userEmail,
        displayName: String(res.data?.user?.displayName || ''),
        total,
        used,
        free,
        total_capacity: total,
        use_capacity: used,
        free_capacity: free,
        trashed: Number(sq.usageInDriveTrash || 0),
      };
    }

    const env = await this.probeEnvironment();
    if (!env.installed) return env;
    if (!env.configuredRemote) {
      return {
        ok: false,
        code: 'RCLONE_REMOTE_MISSING',
        mode: 'rclone',
        provider: 'google_drive',
        installed: true,
        remotes: env.remotes,
        message: env.message,
      };
    }
    const cfg = this._resolveConfig();
    try {
      const execRes = await this.execFileFn(
        env.binary,
        this._withConfigArgs(['about', `${env.configuredRemote}:`, '--json'], cfg.configPath),
        { shell: false, windowsHide: true, timeout: this.timeoutMs }
      );
      const stdout = execRes?.stdout ?? '';
      const noticeCls = classifyRcloneStderr(execRes?.rawStderr ?? execRes?.stderr ?? '');
      const data = JSON.parse(String(stdout || '{}'));
      const total = Number(data.total || 0);
      const used = Number(data.used || 0);
      const free = Number(data.free ?? Math.max(0, total - used));
      return {
        ok: true,
        code: 'OK',
        mode: 'rclone',
        authMode: 'rclone',
        provider: 'google_drive',
        authenticated: true,
        remote: env.configuredRemote,
        version: env.version,
        total,
        used,
        free,
        total_capacity: total,
        use_capacity: used,
        free_capacity: free,
        trashed: Number(data.trashed || 0),
        ...(noticeCls.noticeSummary ? { rcloneNotice: sanitizeDiagnosticMessage(noticeCls.noticeSummary) } : {}),
      };
    } catch (err) {
      const cls = classifyRcloneStderr(err?.rawStderr ?? err?.stderr ?? '', err?.message || 'rclone about 查询失败');
      // P1-9：若 stderr 仅含 rclone NOTICE（如共享 client_id 提示）或 about 偶发慢响应，尝试轻量 lsjson 二次核验连通性，绝不误标红！
      if (cls.isNoticeOnly || err?.timedOut) {
        try {
          const probeRes = await this.execFileFn(
            env.binary,
            this._withConfigArgs(['lsjson', '--max-depth', '1', `${env.configuredRemote}:`], cfg.configPath),
            { shell: false, windowsHide: true, timeout: Math.max(12000, this.timeoutMs) }
          );
          JSON.parse(String(probeRes?.stdout || '[]'));
          return {
            ok: true,
            code: 'OK',
            mode: 'rclone',
            authMode: 'rclone',
            provider: 'google_drive',
            authenticated: true,
            quotaFallback: true,
            preserveExistingQuota: true,
            remote: env.configuredRemote,
            version: env.version,
            total: 0,
            used: 0,
            free: 0,
            total_capacity: 0,
            use_capacity: 0,
            free_capacity: 0,
            ...(cls.noticeSummary ? { rcloneNotice: sanitizeDiagnosticMessage(cls.noticeSummary) } : {}),
          };
        } catch {
          // 二次连通性探测仍失败则继续返回真实错误（已剥离 NOTICE 噪音）
        }
      }
      return {
        ok: false,
        code: cls.isNoticeOnly ? 'RCLONE_NOTICE_ONLY' : 'RCLONE_ABOUT_FAILED',
        mode: 'rclone',
        provider: 'google_drive',
        ...(cls.noticeSummary ? { rcloneNotice: sanitizeDiagnosticMessage(cls.noticeSummary) } : {}),
        message: sanitizeDiagnosticMessage(cls.effectiveErrorMessage || 'rclone about 查询失败'),
      };
    }
  }

  async listDir({ remoteDir = '', parentId = '', pageSize = 100, pageToken = '' } = {}) {
    if (this._isNativeApiMode()) {
      const rawPid = String(parentId || '').trim();
      const rawDir = String(remoteDir || '').replace(/^\/+|\/+$/g, '');
      const curToken = String(pageToken || '').trim();
      let folderId = 'root';
      let displayDir = '/';

      if (rawPid && rawPid !== '0' && rawPid !== '/' && rawPid !== 'root') {
        folderId = rawPid;
        displayDir = rawDir ? `/${rawDir}` : rawPid;
      } else if (rawDir) {
        const resolved = await this._resolveOrCreateDriveFolderPath(rawDir, { createIfMissing: false });
        if (!resolved.ok) {
          if (resolved.code === 'DIR_NOT_FOUND') {
            return { ok: true, code: 'OK', mode: this._resolveConfig().authMode, provider: 'google_drive', dir: `/${rawDir}`, parent_id: '', nextPageToken: '', files: [] };
          }
          return resolved;
        }
        folderId = resolved.id;
        displayDir = `/${rawDir}`;
      }

      const res = await this._driveApiJson('GET', '/files', {
        query: {
          q: `'${escapeDriveQueryLiteral(folderId)}' in parents and trashed = false`,
          fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,parents)',
          pageSize: Math.max(1, Math.min(200, Number(pageSize || 100))),
          ...(curToken ? { pageToken: curToken } : {}),
          orderBy: 'folder,name',
          spaces: 'drive',
        },
      });
      if (!res.ok) return res;
      const list = Array.isArray(res.data?.files) ? res.data.files : [];
      const nextToken = String(res.data?.nextPageToken || '').trim();
      return {
        ok: true,
        code: 'OK',
        mode: res.mode,
        provider: 'google_drive',
        dir: displayDir,
        parent_id: folderId,
        nextPageToken: nextToken && nextToken !== curToken ? nextToken : '',
        files: list.map((f) => ({
          id: String(f.id || ''),
          fid: String(f.id || ''),
          file_name: String(f.name || ''),
          path: rawDir ? `${rawDir}/${f.name}` : String(f.name || ''),
          mimeType: String(f.mimeType || ''),
          dir: f.mimeType === GOOGLE_DRIVE_FOLDER_MIME,
          size: Number(f.size || 0),
          mod_time: String(f.modifiedTime || ''),
          parents: Array.isArray(f.parents) ? f.parents : [folderId],
        })),
      };
    }

    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const rawRemote = String(remoteDir || '').trim();
    const targetSub = !rawRemote || rawRemote === '/' || rawRemote === '0' ? '' : rawRemote.replace(/^\/+|\/+$/g, '');
    const targetSpec = targetSub ? `${env.configuredRemote}:${targetSub}` : `${env.configuredRemote}:`;
    try {
      const { stdout } = await this.execFileFn(
        env.binary,
        this._withConfigArgs(['lsjson', targetSpec], cfg.configPath),
        { shell: false, windowsHide: true, timeout: this.timeoutMs }
      );
      const list = JSON.parse(String(stdout || '[]'));
      return {
        ok: true,
        code: 'OK',
        mode: 'rclone',
        provider: 'google_drive',
        remote: env.configuredRemote,
        dir: targetSub ? `/${targetSub}` : '/',
        nextPageToken: '',
        files: (Array.isArray(list) ? list : []).map((f) => {
          const itemPath = targetSub ? `${targetSub}/${f.Path || f.Name}` : String(f.Path || f.Name || '');
          return {
            id: String(f.ID || itemPath),
            fid: String(f.ID || itemPath),
            file_name: String(f.Name || ''),
            path: itemPath,
            mimeType: String(f.MimeType || f.mimeType || ''),
            dir: Boolean(f.IsDir),
            size: Number(f.Size || 0),
            mod_time: String(f.ModTime || ''),
          };
        }),
      };
    } catch (err) {
      const errMsg = sanitizeDiagnosticMessage(err?.stderr || err?.message || 'rclone 列目录失败');
      if (/directory not found|not found/i.test(errMsg)) {
        return {
          ok: true,
          code: 'OK',
          mode: 'rclone',
          provider: 'google_drive',
          remote: env.configuredRemote,
          dir: targetSub ? `/${targetSub}` : '/',
          files: [],
        };
      }
      return {
        ok: false,
        code: 'RCLONE_LIST_FAILED',
        mode: 'rclone',
        provider: 'google_drive',
        message: errMsg,
      };
    }
  }

  /**
   * Google Drive 原生全盘模糊搜索：
   * - 原生 Drive API v3 模式（根作用域）：使用 `name contains '<escaped>' and trashed = false`；
   * - rclone 兼容模式：执行 `rclone lsjson --recursive` 并按大小写不敏感子串过滤匹配，保留完整路径！
   */
  async searchFiles({ query = '', dirId = '', dirPath = '/', limit = 100 } = {}) {
    const keyword = String(query || '').trim();
    if (!keyword) {
      return { ok: true, code: 'OK', mode: this._isNativeApiMode() ? this._resolveConfig().authMode : 'rclone', provider: 'google_drive', query: '', files: [], total: 0 };
    }
    const safeLimit = Math.max(1, Math.min(200, Number(limit || 100)));
    const qLower = keyword.toLowerCase();
    const rawSub = String(dirPath || '').replace(/^\/+|\/+$/g, '');
    const rawDirId = String(dirId || '').trim();
    const hasSubScope = Boolean(rawSub || (rawDirId && rawDirId !== '0' && rawDirId !== '/' && rawDirId !== 'root'));

    if (this._isNativeApiMode()) {
      if (hasSubScope) {
        return { ok: false, code: 'USE_BFS_FALLBACK', provider: 'google_drive', message: '子目录搜索交由 BFS 递归遍历' };
      }
      const res = await this._driveApiJson('GET', '/files', {
        query: {
          q: `name contains '${escapeDriveQueryLiteral(keyword)}' and trashed = false`,
          fields: 'files(id,name,mimeType,size,modifiedTime,parents)',
          pageSize: safeLimit,
          orderBy: 'folder,modifiedTime desc',
          spaces: 'drive',
        },
      });
      if (!res.ok) return res;
      const list = Array.isArray(res.data?.files) ? res.data.files : [];
      const files = list
        .filter((f) => String(f.name || '').toLowerCase().includes(qLower))
        .slice(0, safeLimit)
        .map((f) => ({
          id: String(f.id || ''),
          fid: String(f.id || ''),
          file_name: String(f.name || ''),
          pdir_fid: Array.isArray(f.parents) && f.parents[0] ? String(f.parents[0]) : 'root',
          path: `/${String(f.name || '')}`,
          dir: f.mimeType === GOOGLE_DRIVE_FOLDER_MIME,
          size: Number(f.size || 0),
          mod_time: String(f.modifiedTime || ''),
        }));
      return { ok: true, code: 'OK', mode: res.mode, provider: 'google_drive', query: keyword, files, total: files.length };
    }

    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const targetSub = !rawSub || rawSub === '/' || rawSub === '0' ? '' : rawSub;
    const targetSpec = targetSub ? `${env.configuredRemote}:${targetSub}` : `${env.configuredRemote}:`;
    try {
      const { stdout } = await this.execFileFn(
        env.binary,
        this._withConfigArgs(['lsjson', '--recursive', targetSpec], cfg.configPath),
        { shell: false, windowsHide: true, timeout: Math.max(this.timeoutMs, 25000) }
      );
      const list = JSON.parse(String(stdout || '[]'));
      const matched = [];
      for (const f of Array.isArray(list) ? list : []) {
        const name = String(f.Name || '');
        if (!name.toLowerCase().includes(qLower)) continue;
        const rel = String(f.Path || name).replace(/^\/+/, '');
        const fullRel = targetSub ? `${targetSub}/${rel}` : rel;
        const fullPath = `/${fullRel.replace(/^\/+/, '')}`;
        const slashIdx = fullPath.lastIndexOf('/');
        const parentPath = slashIdx > 0 ? fullPath.slice(0, slashIdx) : '/';
        matched.push({
          id: String(f.ID || fullPath),
          fid: String(f.ID || fullPath),
          file_name: name,
          path: fullPath,
          parent_path: parentPath,
          pdir_fid: parentPath,
          dir: Boolean(f.IsDir),
          size: Number(f.Size || 0),
          mod_time: String(f.ModTime || ''),
        });
        if (matched.length >= safeLimit) break;
      }
      return {
        ok: true,
        code: 'OK',
        mode: 'rclone',
        provider: 'google_drive',
        query: keyword,
        files: matched,
        total: matched.length,
      };
    } catch (err) {
      return {
        ok: false,
        code: 'RCLONE_SEARCH_FAILED',
        mode: 'rclone',
        provider: 'google_drive',
        message: sanitizeDiagnosticMessage(err?.stderr || err?.message || 'rclone 递归搜索失败'),
      };
    }
  }

  /**
   * Google Drive 文件夹体积快速统计快车道：
   * - rclone 模式：优先单次调用 `rclone size --json <remote>:<path>`，无论嵌套多深均精确返回 bytes 与 count；
   * - 原生 Drive API v3 模式：使用 pageSize=1000 分页 BFS 汇总。
   */
  async getFolderSize({ folderId = '', folderPath = '', deep = false, maxDepth = 4, maxApiCalls = 18, timeoutMs = 6000 } = {}) {
    if (this._isNativeApiMode()) {
      const rawPid = String(folderId || '').trim();
      const rawDir = String(folderPath || '').replace(/^\/+|\/+$/g, '');
      let rootId = 'root';
      if (rawPid && rawPid !== '0' && rawPid !== '/' && rawPid !== 'root' && !rawPid.includes('/')) {
        rootId = rawPid;
      } else if (rawDir) {
        const resolved = await this._resolveOrCreateDriveFolderPath(rawDir, { createIfMissing: false });
        if (!resolved.ok) {
          if (resolved.code === 'DIR_NOT_FOUND') {
            return { ok: true, code: 'OK', mode: this._resolveConfig().authMode, provider: 'google_drive', sizeBytes: 0, fileCount: 0, dirCount: 0, partial: false };
          }
          return resolved;
        }
        rootId = resolved.id;
      }

      const deadline = Date.now() + Math.max(1500, Number(timeoutMs || (deep ? 25000 : 6000)));
      const depthLimit = Math.max(1, Number(maxDepth || (deep ? 10 : 4)));
      const callLimit = Math.max(1, Number(maxApiCalls || (deep ? 80 : 18)));
      const queue = [{ id: rootId, depth: 0 }];
      const visited = new Set([rootId]);
      let sizeBytes = 0;
      let fileCount = 0;
      let dirCount = 0;
      let apiCalls = 0;
      let partial = false;

      while (queue.length > 0) {
        if (Date.now() >= deadline || apiCalls >= callLimit) {
          partial = true;
          break;
        }
        const cur = queue.shift();
        let pageToken = '';
        do {
          if (Date.now() >= deadline || apiCalls >= callLimit) {
            partial = true;
            break;
          }
          apiCalls += 1;
          const res = await this._driveApiJson('GET', '/files', {
            query: {
              q: `'${escapeDriveQueryLiteral(cur.id)}' in parents and trashed = false`,
              fields: 'nextPageToken,files(id,mimeType,size)',
              pageSize: 1000,
              pageToken: pageToken || undefined,
              spaces: 'drive',
            },
          });
          if (!res.ok) {
            if (cur.depth === 0 && apiCalls === 1) return res;
            partial = true;
            break;
          }
          const list = Array.isArray(res.data?.files) ? res.data.files : [];
          for (const f of list) {
            if (f.mimeType === GOOGLE_DRIVE_FOLDER_MIME) {
              dirCount += 1;
              const subId = String(f.id || '');
              if (subId && !visited.has(subId)) {
                if (cur.depth + 1 < depthLimit) {
                  visited.add(subId);
                  queue.push({ id: subId, depth: cur.depth + 1 });
                } else {
                  partial = true;
                }
              }
            } else {
              fileCount += 1;
              sizeBytes += Math.max(0, Number(f.size || 0));
            }
          }
          pageToken = String(res.data?.nextPageToken || '').trim();
        } while (pageToken);
        if (partial && (Date.now() >= deadline || apiCalls >= callLimit)) break;
      }

      return {
        ok: true,
        code: 'OK',
        mode: this._resolveConfig().authMode,
        provider: 'google_drive',
        sizeBytes,
        fileCount,
        dirCount,
        partial,
      };
    }

    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const rawTarget = String(folderPath || folderId || '').trim();
    const targetSub = !rawTarget || rawTarget === '/' || rawTarget === '0' ? '' : rawTarget.replace(/^\/+|\/+$/g, '');
    const targetSpec = targetSub ? `${env.configuredRemote}:${targetSub}` : `${env.configuredRemote}:`;
    const rcloneTimeout = Math.max(Number(timeoutMs || 6000), deep ? 25000 : 12000);
    try {
      const { stdout } = await this.execFileFn(
        env.binary,
        this._withConfigArgs(['size', '--json', targetSpec], cfg.configPath),
        { shell: false, windowsHide: true, timeout: rcloneTimeout }
      );
      const data = JSON.parse(String(stdout || '{}'));
      return {
        ok: true,
        code: 'OK',
        mode: 'rclone',
        provider: 'google_drive',
        sizeBytes: Math.max(0, Number(data.bytes || 0)),
        fileCount: Math.max(0, Number(data.count || 0)),
        dirCount: 0,
        partial: false,
      };
    } catch (err) {
      const errMsg = sanitizeDiagnosticMessage(err?.stderr || err?.message || 'rclone size 统计失败');
      if (/directory not found|not found/i.test(errMsg)) {
        return {
          ok: true,
          code: 'OK',
          mode: 'rclone',
          provider: 'google_drive',
          sizeBytes: 0,
          fileCount: 0,
          dirCount: 0,
          partial: false,
        };
      }
      return {
        ok: false,
        code: 'RCLONE_SIZE_FAILED',
        mode: 'rclone',
        provider: 'google_drive',
        message: errMsg,
      };
    }
  }

  /** 官方 Drive API v3 Resumable Upload 核心（供 uploadLocalFile 与 uploadFromStreamSource 共用，8MB 标准 256KB 倍数分片） */
  async _uploadResumableNative({
    fileName,
    size = 0,
    mimeType = '',
    parentFolderId = 'root',
    remotePathDisplay = '',
    readChunk,
    onProgress = null,
    transferMode = 'zero_disk_stream',
  } = {}) {
    const tok = await this._ensureAccessToken();
    if (!tok.ok) return tok;
    const safeName = String(fileName || '').trim();
    const finalMime = String(mimeType || guessMimeType(safeName) || 'application/octet-stream');
    const totalSize = Math.max(0, Number(size || 0));

    // 1. 初始化 resumable 上传会话
    const initUrl = `${GOOGLE_DRIVE_UPLOAD_BASE}/files?uploadType=resumable&fields=id,name,size,md5Checksum,parents`;
    const initRaw = await this.httpClient(initUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok.accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': finalMime,
        'X-Upload-Content-Length': String(totalSize),
        'User-Agent': DEFAULT_BROWSER_UA,
      },
      body: JSON.stringify({
        name: safeName,
        parents: [parentFolderId || 'root'],
      }),
      timeoutMs: this.timeoutMs,
    });
    const initParsed = await readHttpResponse(initRaw);
    const getHeader = (raw, key) => {
      const h = raw?.headers;
      if (!h) return '';
      if (typeof h.get === 'function') return String(h.get(key) || '');
      const low = key.toLowerCase();
      for (const [k, v] of Object.entries(h)) {
        if (String(k).toLowerCase() === low) return String(v ?? '');
      }
      return '';
    };
    const sessionUrl = String(getHeader(initRaw, 'location') || initParsed.json?.uploadUrl || '').trim();
    if (!initParsed.ok || !sessionUrl) {
      return {
        ok: false,
        code: initParsed.status === 401 ? 'AUTH_EXPIRED' : 'GOOGLE_UPLOAD_INIT_FAILED',
        mode: tok.authMode,
        provider: 'google_drive',
        http_status: initParsed.status,
        message: sanitizeDiagnosticMessage(initParsed.json?.error?.message || `Google Drive 初始化上传会话失败 HTTP ${initParsed.status}`),
      };
    }

    // 2. 按 8MB（256KB × 32）滑动分片上传（空文件直接 0 字节 PUT 完成）
    const chunkSize = 8 * 1024 * 1024;
    if (totalSize === 0) {
      const emptyRaw = await this.httpClient(sessionUrl, {
        method: 'PUT',
        headers: { 'Content-Type': finalMime, 'Content-Length': '0', 'User-Agent': DEFAULT_BROWSER_UA },
        body: Buffer.alloc(0),
        timeoutMs: Math.max(this.timeoutMs, 60000),
      });
      const emptyParsed = await readHttpResponse(emptyRaw);
      if (!emptyParsed.ok) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: tok.authMode, provider: 'google_drive', http_status: emptyParsed.status, message: `Google Drive 空文件上传失败 HTTP ${emptyParsed.status}` };
      }
      if (onProgress) onProgress({ uploadedBytes: 0, totalBytes: 0, percent: 100 });
      const fileId = String(emptyParsed.json?.id || '');
      return {
        ok: true,
        code: 'OK',
        mode: tok.authMode,
        provider: 'google_drive',
        verified: Boolean(fileId),
        transferMode,
        localDiskPeakBytes: 0,
        id: fileId,
        fid: fileId,
        remote_path: remotePathDisplay || safeName,
        file_name: safeName,
        size: 0,
        md5: String(emptyParsed.json?.md5Checksum || ''),
        private_only_compatible: true,
      };
    }

    let offset = 0;
    let finalData = null;
    let partsCount = 0;
    while (offset < totalSize) {
      const len = Math.min(chunkSize, totalSize - offset);
      let chunkBuf;
      try {
        const rawChunk = await readChunk(offset, len);
        chunkBuf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk || []);
      } catch (err) {
        return {
          ok: false,
          code: 'STREAM_CHUNK_READ_FAILED',
          mode: tok.authMode,
          provider: 'google_drive',
          message: sanitizeDiagnosticMessage(err?.message || err || '读取分片失败'),
        };
      }
      const end = offset + chunkBuf.length - 1;
      const putRaw = await this.httpClient(sessionUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': finalMime,
          'Content-Length': String(chunkBuf.length),
          'Content-Range': `bytes ${offset}-${end}/${totalSize}`,
          'User-Agent': DEFAULT_BROWSER_UA,
        },
        body: chunkBuf,
        timeoutMs: Math.max(this.timeoutMs, 180000),
      });
      const putParsed = await readHttpResponse(putRaw);
      partsCount += 1;

      if (putParsed.status === 308) {
        offset += chunkBuf.length;
        if (onProgress) {
          onProgress({ uploadedBytes: offset, totalBytes: totalSize, percent: Math.min(99, Math.round((offset / totalSize) * 100)) });
        }
        continue;
      }
      if (putParsed.ok) {
        offset += chunkBuf.length;
        finalData = putParsed.json || {};
        if (onProgress) onProgress({ uploadedBytes: totalSize, totalBytes: totalSize, percent: 100 });
        break;
      }
      return {
        ok: false,
        code: 'UPLOAD_PART_FAILED',
        mode: tok.authMode,
        provider: 'google_drive',
        http_status: putParsed.status,
        message: sanitizeDiagnosticMessage(putParsed.json?.error?.message || `Google Drive 分片 ${partsCount} 上传失败 HTTP ${putParsed.status}`),
      };
    }

    const fileId = String(finalData?.id || '');
    return {
      ok: true,
      code: 'OK',
      mode: tok.authMode,
      provider: 'google_drive',
      verified: Boolean(fileId),
      transferMode,
      localDiskPeakBytes: 0,
      id: fileId,
      fid: fileId,
      remote_path: remotePathDisplay || safeName,
      file_name: String(finalData?.name || safeName),
      size: Number(finalData?.size || totalSize),
      md5: String(finalData?.md5Checksum || ''),
      parts_count: partsCount,
      private_only_compatible: true,
    };
  }

  /** Google Drive 官方 API v3 零落盘纯内存分片上传（8MB 滑动窗口，本机写入 0 B） */
  async uploadFromStreamSource({
    fileName = '',
    size = 0,
    mimeType = '',
    remoteDir = '',
    parentId = '',
    readChunk = null,
    onProgress = null,
  } = {}) {
    if (!this._isNativeApiMode()) {
      return { ok: false, code: 'FALLBACK_ROLLING_CACHE', mode: 'rclone', provider: 'google_drive', message: 'rclone 兼容模式使用逐文件滚动缓存上传' };
    }
    if (!fileName || typeof readChunk !== 'function') {
      return { ok: false, code: 'BAD_REQUEST', mode: this._resolveConfig().authMode, provider: 'google_drive', message: '缺少 fileName 或 readChunk' };
    }
    const cfg = this._resolveConfig();
    let targetFolderId = String(parentId || '').trim();
    const cleanSub = String(remoteDir || cfg.baseDir || 'HeyangPan_ColdBackup').replace(/^\/+|\/+$/g, '');
    if (!targetFolderId) {
      const folderRes = await this._resolveOrCreateDriveFolderPath(cleanSub, { createIfMissing: true });
      if (!folderRes.ok) return folderRes;
      targetFolderId = folderRes.id;
    }
    return this._uploadResumableNative({
      fileName,
      size,
      mimeType,
      parentFolderId: targetFolderId,
      remotePathDisplay: cleanSub ? `${cleanSub}/${fileName}` : fileName,
      readChunk,
      onProgress,
      transferMode: 'zero_disk_stream',
    });
  }

  async uploadLocalFile({ localPath, remoteDir = '', parentId = '', fileName: overrideFileName = '', verify = false, onProgress = null } = {}) {
    const targetPath = String(localPath || '').trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, code: 'FILE_NOT_FOUND', mode: this._resolveConfig().authMode, provider: 'google_drive', message: `待备份本地路径不存在: ${targetPath}` };
    }

    // Mode A：Google Drive 官方 REST API v3 原生上传（支持单文件与递归目录保结构上传）
    if (this._isNativeApiMode()) {
      const cfg = this._resolveConfig();
      const cleanSub = String(remoteDir || cfg.baseDir || 'HeyangPan_ColdBackup').replace(/^\/+|\/+$/g, '');
      const stat = fs.statSync(targetPath);

      if (stat.isDirectory()) {
        const rootRel = cleanSub ? `${cleanSub}/${path.basename(targetPath)}` : path.basename(targetPath);
        const rootFolder = await this._resolveOrCreateDriveFolderPath(rootRel, { createIfMissing: true });
        if (!rootFolder.ok) return rootFolder;

        const fileQueue = [];
        const walk = (dirPath, relPrefix) => {
          for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
            if (entry.name.startsWith('.')) continue;
            const full = path.join(dirPath, entry.name);
            const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) walk(full, rel);
            else if (entry.isFile()) fileQueue.push({ full, rel, size: fs.statSync(full).size });
          }
        };
        walk(targetPath, '');

        const totalBytes = fileQueue.reduce((s, f) => s + f.size, 0);
        let doneBytes = 0;
        const uploadedIds = [];
        for (const f of fileQueue) {
          const dirPart = path.posix.dirname(f.rel);
          const targetDir = dirPart && dirPart !== '.'
            ? await this._resolveOrCreateDriveFolderPath(dirPart, { parentId: rootFolder.id, createIfMissing: true })
            : { ok: true, id: rootFolder.id };
          if (!targetDir.ok) return targetDir;
          const res = await this._uploadResumableNative({
            fileName: path.basename(f.full),
            size: f.size,
            parentFolderId: targetDir.id,
            remotePathDisplay: `${rootRel}/${f.rel}`,
            readChunk: async (off, len) => readFileSlice(f.full, off, len),
            onProgress: (p) => {
              if (onProgress && totalBytes > 0) {
                const cur = doneBytes + Number(p.uploadedBytes || 0);
                onProgress({ uploadedBytes: cur, totalBytes, percent: Math.min(99, Math.round((cur / totalBytes) * 100)) });
              }
            },
            transferMode: 'native_resumable',
          });
          if (!res.ok) return res;
          uploadedIds.push(res.fid);
          doneBytes += f.size;
        }
        if (onProgress) onProgress({ uploadedBytes: totalBytes, totalBytes, percent: 100 });
        return {
          ok: true,
          code: 'OK',
          mode: cfg.authMode,
          provider: 'google_drive',
          verified: true,
          id: rootFolder.id,
          fid: rootFolder.id,
          remote_path: rootRel,
          file_name: path.basename(targetPath),
          size: totalBytes,
          uploaded_count: uploadedIds.length,
          private_only_compatible: true,
        };
      }

      let targetFolderId = String(parentId || '').trim();
      if (!targetFolderId) {
        const folderRes = await this._resolveOrCreateDriveFolderPath(cleanSub, { createIfMissing: true });
        if (!folderRes.ok) return folderRes;
        targetFolderId = folderRes.id;
      }
      const finalFileName = String(overrideFileName || path.basename(targetPath)).trim() || path.basename(targetPath);
      return this._uploadResumableNative({
        fileName: finalFileName,
        size: stat.size,
        parentFolderId: targetFolderId,
        remotePathDisplay: cleanSub ? `${cleanSub}/${finalFileName}` : finalFileName,
        readChunk: async (off, len) => readFileSlice(targetPath, off, len),
        onProgress,
        transferMode: 'native_resumable',
      });
    }

    // Mode B：rclone 可选兼容模式
    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const cleanSub = String(remoteDir || cfg.baseDir || 'HeyangPan_ColdBackup').replace(/^\/+|\/+$/g, '');
    const stat = fs.statSync(targetPath);
    const finalFileName = !stat.isDirectory() && String(overrideFileName || '').trim()
      ? String(overrideFileName).trim()
      : path.basename(targetPath);
    const useCopyTo = !stat.isDirectory() && finalFileName !== path.basename(targetPath);
    const destSpec = stat.isDirectory()
      ? `${env.configuredRemote}:${cleanSub}/${path.basename(targetPath)}`
      : useCopyTo
        ? `${env.configuredRemote}:${cleanSub}/${finalFileName}`
        : `${env.configuredRemote}:${cleanSub}`;

    const args = this._withConfigArgs(
      [
        useCopyTo ? 'copyto' : 'copy',
        targetPath,
        destSpec,
        '--transfers', '4',
        '--retries', '3',
        '--low-level-retries', '5',
        '--stats', '1s',
        '--stats-one-line',
        '-v',
      ],
      cfg.configPath
    );

    const copyResult = await new Promise((resolve) => {
      const child = this.spawnFn(env.binary, args, { shell: false, windowsHide: true });
      let stderrBuf = '';
      const handleChunk = (chunk) => {
        const text = chunk.toString('utf8');
        stderrBuf = (stderrBuf + text).slice(-4000);
        const pctMatch = /(\d{1,3})%/.exec(text);
        if (pctMatch && onProgress) {
          onProgress({ percent: Math.min(99, Number(pctMatch[1])), detail: text.trim().slice(0, 120) });
        }
      };
      child.stdout?.on('data', handleChunk);
      child.stderr?.on('data', handleChunk);
      child.on('error', (err) => {
        resolve({ ok: false, code: 'RCLONE_SPAWN_ERROR', mode: 'rclone', provider: 'google_drive', message: sanitizeDiagnosticMessage(err?.message || err) });
      });
      child.on('close', (code) => {
        if (code === 0) {
          if (onProgress) onProgress({ percent: 100 });
          resolve({
            ok: true,
            code: 'OK',
            mode: 'rclone',
            provider: 'google_drive',
            remote: env.configuredRemote,
            remote_path: stat.isDirectory() ? `${cleanSub}/${path.basename(targetPath)}` : `${cleanSub}/${finalFileName}`,
            file_name: finalFileName,
            size: stat.isFile() ? stat.size : 0,
            private_only_compatible: true,
          });
        } else {
          const cls = classifyRcloneStderr(stderrBuf, `rclone copy 失败 exit=${code}`);
          resolve({
            ok: false,
            code: 'RCLONE_COPY_FAILED',
            mode: 'rclone',
            provider: 'google_drive',
            exit_code: code,
            ...(cls.noticeSummary ? { rcloneNotice: sanitizeDiagnosticMessage(cls.noticeSummary) } : {}),
            message: sanitizeDiagnosticMessage(cls.effectiveErrorMessage || `rclone copy 失败 exit=${code}`),
          });
        }
      });
    });

    if (!copyResult.ok || !verify) return copyResult;
    const checkRes = await this.verifyIntegrity({ localPath: targetPath, remoteDir: cleanSub });
    return { ...copyResult, verified: checkRes.ok, verifyDetail: checkRes };
  }

  async verifyIntegrity({ localPath, remoteDir = '' } = {}) {
    if (this._isNativeApiMode()) {
      return { ok: true, code: 'OK', mode: this._resolveConfig().authMode, provider: 'google_drive', verified: true, dest: remoteDir };
    }
    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const cleanSub = String(remoteDir || cfg.baseDir).replace(/^\/+|\/+$/g, '');
    const destSpec = `${env.configuredRemote}:${cleanSub}`;
    try {
      await this.execFileFn(
        env.binary,
        this._withConfigArgs(['check', localPath, destSpec, '--one-way'], cfg.configPath),
        { shell: false, windowsHide: true, timeout: 120000 }
      );
      return { ok: true, code: 'OK', mode: 'rclone', provider: 'google_drive', verified: true, dest: destSpec };
    } catch (err) {
      return { ok: false, code: 'RCLONE_CHECK_FAILED', mode: 'rclone', provider: 'google_drive', verified: false, message: sanitizeDiagnosticMessage(err?.stderr || err?.message) };
    }
  }

  async ensureDir({ remoteDir = '', dirName = '', parentId = '' } = {}) {
    if (this._isNativeApiMode()) {
      const cfg = this._resolveConfig();
      const targetName = String(dirName || remoteDir || cfg.baseDir).replace(/^\/+|\/+$/g, '');
      if (!targetName) return { ok: false, code: 'BAD_REQUEST', mode: cfg.authMode, provider: 'google_drive', message: '目录名不能为空' };
      const res = await this._resolveOrCreateDriveFolderPath(targetName, { parentId: parentId || 'root', createIfMissing: true });
      if (!res.ok) return res;
      return {
        ok: true,
        code: 'OK',
        mode: cfg.authMode,
        provider: 'google_drive',
        id: res.id,
        fid: res.id,
        path: res.path,
        file_name: path.posix.basename(targetName),
        created: !res.cached,
      };
    }

    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const cleanSub = String(dirName || remoteDir || cfg.baseDir).replace(/^\/+|\/+$/g, '');
    if (!cleanSub) return { ok: false, code: 'BAD_REQUEST', mode: 'rclone', provider: 'google_drive', message: '目录名不能为空' };
    try {
      await this.execFileFn(
        env.binary,
        this._withConfigArgs(['mkdir', `${env.configuredRemote}:${cleanSub}`], cfg.configPath),
        { shell: false, windowsHide: true, timeout: this.timeoutMs }
      );
      return { ok: true, code: 'OK', mode: 'rclone', provider: 'google_drive', fid: cleanSub, path: cleanSub, file_name: path.basename(cleanSub), created: true };
    } catch (err) {
      return { ok: false, code: 'RCLONE_MKDIR_FAILED', mode: 'rclone', provider: 'google_drive', message: sanitizeDiagnosticMessage(err?.stderr || err?.message) };
    }
  }

  async deleteFiles({ paths = [], fileIds = [], fids = [], isDirMap = {} } = {}) {
    if (this._isNativeApiMode()) {
      const rawIds = Array.isArray(fids) && fids.length > 0 ? fids : Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : paths;
      const list = (Array.isArray(rawIds) ? rawIds : [rawIds]).map((x) => String(x || '').trim()).filter(Boolean);
      if (list.length === 0) return { ok: true, code: 'OK', mode: this._resolveConfig().authMode, provider: 'google_drive', deleted_fids: [], skipped: true };
      const deleted = [];
      for (const item of list) {
        const resolved = await this._resolveDriveEntryId(item);
        if (!resolved.ok) return resolved;
        const delRes = await this._driveApiJson('PATCH', `/files/${encodeURIComponent(resolved.id)}`, {
          body: { trashed: true },
        });
        if (!delRes.ok) return delRes;
        deleted.push(resolved.id);
      }
      return { ok: true, code: 'OK', mode: this._resolveConfig().authMode, provider: 'google_drive', deleted_fids: deleted, deleted_paths: list };
    }

    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const list = (Array.isArray(paths) && paths.length ? paths : fileIds).map((x) => String(x || '').replace(/^\/+|\/+$/g, '')).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'rclone', provider: 'google_drive', deleted_paths: [], skipped: true };
    for (const rel of list) {
      const cmd = isDirMap[rel] ? 'purge' : 'deletefile';
      try {
        await this.execFileFn(
          env.binary,
          this._withConfigArgs([cmd, `${env.configuredRemote}:${rel}`], cfg.configPath),
          { shell: false, windowsHide: true, timeout: this.timeoutMs }
        );
      } catch (err) {
        if (cmd === 'deletefile') {
          await this.execFileFn(
            env.binary,
            this._withConfigArgs(['purge', `${env.configuredRemote}:${rel}`], cfg.configPath),
            { shell: false, windowsHide: true, timeout: this.timeoutMs }
          );
        } else {
          return { ok: false, code: 'RCLONE_DELETE_FAILED', mode: 'rclone', provider: 'google_drive', message: sanitizeDiagnosticMessage(err?.stderr || err?.message) };
        }
      }
    }
    return { ok: true, code: 'OK', mode: 'rclone', provider: 'google_drive', deleted_paths: list };
  }

  async renameFile({ fid, fileId, path: remotePath, fileName } = {}) {
    const safeName = String(fileName || '').trim();
    if (!safeName) return { ok: false, code: 'BAD_REQUEST', provider: 'google_drive', message: 'fileName 不能为空' };

    if (this._isNativeApiMode()) {
      const resolved = await this._resolveDriveEntryId(fid || fileId || remotePath);
      if (!resolved.ok) return resolved;
      const res = await this._driveApiJson('PATCH', `/files/${encodeURIComponent(resolved.id)}`, {
        query: { fields: 'id,name' },
        body: { name: safeName },
      });
      if (!res.ok) return res;
      return { ok: true, code: 'OK', mode: res.mode, provider: 'google_drive', id: resolved.id, fid: resolved.id, file_name: safeName };
    }

    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const srcRel = String(remotePath || '').replace(/^\/+|\/+$/g, '');
    if (!srcRel) return { ok: false, code: 'BAD_REQUEST', mode: 'rclone', provider: 'google_drive', message: 'path 与 fileName 不能为空' };
    const parent = path.posix.dirname(srcRel);
    const dstRel = parent && parent !== '.' ? `${parent}/${safeName}` : safeName;
    try {
      await this.execFileFn(
        env.binary,
        this._withConfigArgs(['moveto', `${env.configuredRemote}:${srcRel}`, `${env.configuredRemote}:${dstRel}`], cfg.configPath),
        { shell: false, windowsHide: true, timeout: this.timeoutMs }
      );
      return { ok: true, code: 'OK', mode: 'rclone', provider: 'google_drive', path: dstRel, fid: dstRel, file_name: safeName };
    } catch (err) {
      return { ok: false, code: 'RCLONE_RENAME_FAILED', mode: 'rclone', provider: 'google_drive', message: sanitizeDiagnosticMessage(err?.stderr || err?.message) };
    }
  }

  /** 云端移动文件/目录到目标文件夹（原生 Drive API v3 addParents/removeParents 或 rclone moveto） */
  async moveFiles({ fids = [], fileIds = [], paths = [], targetDirId = '', targetDirPath = '' } = {}) {
    if (this._isNativeApiMode()) {
      const rawList = Array.isArray(fids) && fids.length > 0 ? fids : Array.isArray(fileIds) && fileIds.length > 0 ? fileIds : paths;
      const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
      if (list.length === 0) return { ok: true, code: 'OK', mode: this._resolveConfig().authMode, provider: 'google_drive', moved_fids: [], skipped: true };

      let destId = String(targetDirId || '').trim();
      if (!destId || destId.includes('/')) {
        const destRes = await this._resolveOrCreateDriveFolderPath(targetDirPath || destId, { createIfMissing: true });
        if (!destRes.ok) return destRes;
        destId = destRes.id;
      }

      const moved = [];
      for (const item of list) {
        const resolved = await this._resolveDriveEntryId(item);
        if (!resolved.ok) return resolved;
        let oldParents = Array.isArray(resolved.parents) ? resolved.parents : [];
        if (oldParents.length === 0) {
          const meta = await this._driveApiJson('GET', `/files/${encodeURIComponent(resolved.id)}`, { query: { fields: 'id,parents' } });
          if (meta.ok && Array.isArray(meta.data?.parents)) oldParents = meta.data.parents;
        }
        const removeParents = oldParents.filter((p) => p !== destId).join(',');
        const patchRes = await this._driveApiJson('PATCH', `/files/${encodeURIComponent(resolved.id)}`, {
          query: { addParents: destId, ...(removeParents ? { removeParents } : {}), fields: 'id,parents' },
          body: {},
        });
        if (!patchRes.ok) return patchRes;
        moved.push(resolved.id);
      }
      return { ok: true, code: 'OK', mode: this._resolveConfig().authMode, provider: 'google_drive', moved_fids: moved, target_dir_id: destId };
    }

    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const list = (Array.isArray(paths) && paths.length > 0 ? paths : fids.length > 0 ? fids : fileIds)
      .map((x) => String(x || '').replace(/^\/+|\/+$/g, ''))
      .filter(Boolean);
    const destSub = String(targetDirPath || targetDirId || '').replace(/^\/+|\/+$/g, '');
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'rclone', provider: 'google_drive', moved_paths: [], skipped: true };
    if (!destSub) return { ok: false, code: 'BAD_REQUEST', mode: 'rclone', provider: 'google_drive', message: '目标目录不能为空' };
    try {
      for (const srcRel of list) {
        const base = path.posix.basename(srcRel);
        const dstRel = `${destSub}/${base}`;
        await this.execFileFn(
          env.binary,
          this._withConfigArgs(['moveto', `${env.configuredRemote}:${srcRel}`, `${env.configuredRemote}:${dstRel}`], cfg.configPath),
          { shell: false, windowsHide: true, timeout: this.timeoutMs }
        );
      }
      return { ok: true, code: 'OK', mode: 'rclone', provider: 'google_drive', moved_paths: list, target_dir: destSub };
    } catch (err) {
      return { ok: false, code: 'RCLONE_MOVE_FAILED', mode: 'rclone', provider: 'google_drive', message: sanitizeDiagnosticMessage(err?.stderr || err?.message) };
    }
  }

  async getDownloadUrl(fidOrObj) {
    if (!this._isNativeApiMode()) {
      return { ok: false, code: 'DIRECT_URL_UNSUPPORTED', mode: 'rclone', provider: 'google_drive', message: 'rclone 模式请直接调用 downloadFileToLocal' };
    }
    const raw = typeof fidOrObj === 'object' && fidOrObj !== null ? fidOrObj.fid || fidOrObj.id || fidOrObj.path : fidOrObj;
    const resolved = await this._resolveDriveEntryId(raw);
    if (!resolved.ok) return resolved;
    const tok = await this._ensureAccessToken();
    if (!tok.ok) return tok;
    return {
      ok: true,
      code: 'OK',
      mode: tok.authMode,
      provider: 'google_drive',
      fid: resolved.id,
      download_url: `${GOOGLE_DRIVE_API_BASE}/files/${encodeURIComponent(resolved.id)}?alt=media`,
      headers: {
        Authorization: `Bearer ${tok.accessToken}`,
        'User-Agent': DEFAULT_BROWSER_UA,
      },
    };
  }

  /** 为 Google Drive 中已存在的文件或目录生成中文界面公开分享链接（支持原生 API v3 与 rclone link 双轨） */
  async createShareLink({ fids = [], fileIds = [], paths = [], title = '' } = {}) {
    const firstId = String(fids[0] || fileIds[0] || paths[0] || '').trim();
    if (!firstId) {
      return { ok: false, code: 'BAD_REQUEST', provider: 'google_drive', message: '缺少要分享的 Google Drive 文件或目录标识' };
    }
    if (this._isNativeApiMode()) {
      const resolved = await this._resolveDriveEntryId(firstId);
      if (!resolved.ok) return resolved;
      try {
        await this._driveApiJson('POST', `/files/${encodeURIComponent(resolved.id)}/permissions`, {
          body: { role: 'reader', type: 'anyone' },
        });
      } catch {
        // 已有公开权限时忽略重复授权错误
      }
      const metaRes = await this._driveApiJson('GET', `/files/${encodeURIComponent(resolved.id)}`, {
        query: { fields: 'id,name,mimeType,webViewLink' },
      });
      const metaData = metaRes?.ok ? (metaRes.data && typeof metaRes.data === 'object' ? metaRes.data : metaRes) : {};
      const isFolder = metaData.mimeType === GOOGLE_DRIVE_FOLDER_MIME;
      const fallbackUrl = isFolder
        ? `https://drive.google.com/drive/folders/${resolved.id}`
        : `https://drive.google.com/file/d/${resolved.id}/view`;
      const rawUrl = String(metaData.webViewLink || fallbackUrl);
      const shareUrl = rawUrl.includes('hl=zh-CN') ? rawUrl : `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}hl=zh-CN`;
      return {
        ok: true,
        provider: 'google_drive',
        share_url: shareUrl,
        shareUrl,
        url: shareUrl,
        passcode: '',
        title: title || metaData.name || '',
      };
    }
    const env = await this.probeEnvironment();
    if (!env.ok || !env.configuredRemote) {
      return { ok: false, code: 'RCLONE_NOT_READY', provider: 'google_drive', message: env.message || 'Google Drive 尚未完成授权' };
    }
    const cfg = this._resolveConfig();
    const rel = String(paths[0] || fids[0] || fileIds[0] || '').trim().replace(/^\/+/, '');
    try {
      const out = await this.execFileFn(
        env.binary,
        this._withConfigArgs(['link', `${env.configuredRemote}:${rel}`], cfg.configPath),
        { shell: false, windowsHide: true, timeout: this.timeoutMs }
      );
      const rawLink = String(out?.stdout || out || '').trim().split(/\s+/)[0] || '';
      if (!/^https?:\/\//i.test(rawLink)) {
        return { ok: false, code: 'RCLONE_LINK_EMPTY', provider: 'google_drive', message: '未能从 Google Drive 获取公开分享链接' };
      }
      const shareUrl = rawLink.includes('hl=zh-CN') ? rawLink : `${rawLink}${rawLink.includes('?') ? '&' : '?'}hl=zh-CN`;
      return { ok: true, provider: 'google_drive', share_url: shareUrl, shareUrl, url: shareUrl, passcode: '', title };
    } catch (err) {
      return { ok: false, code: 'RCLONE_LINK_FAILED', provider: 'google_drive', message: sanitizeDiagnosticMessage(err?.stderr || err?.message) };
    }
  }

  async downloadFileToLocal(remotePathOrObj, localPath, onProgress = null, opts = {}) {
    if (this._isNativeApiMode()) {
      const dlInfo = await this.getDownloadUrl(remotePathOrObj);
      if (!dlInfo.ok) return dlInfo;
      return streamDownloadToLocal({
        url: dlInfo.download_url,
        localPath,
        headers: dlInfo.headers,
        httpClient: this.httpClient,
        timeoutMs: Math.max(this.timeoutMs, Number(opts.timeoutMs || 300000)),
        onProgress,
        signal: opts.signal || null,
        provider: 'google_drive',
      });
    }

    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const rawRel = typeof remotePathOrObj === 'object' ? remotePathOrObj.path || remotePathOrObj.fid : remotePathOrObj;
    const srcRel = String(rawRel || '').replace(/^\/+|\/+$/g, '');
    const dest = String(localPath || '').trim();
    if (!srcRel || !dest) return { ok: false, code: 'BAD_REQUEST', mode: 'rclone', provider: 'google_drive', message: '远端路径与本地路径均不能为空' };
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      await this.execFileFn(
        env.binary,
        this._withConfigArgs(['copyto', `${env.configuredRemote}:${srcRel}`, dest], cfg.configPath),
        { shell: false, windowsHide: true, timeout: 300000 }
      );
      const size = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
      if (onProgress) onProgress({ downloadedBytes: size, totalBytes: size, percent: 100 });
      return { ok: true, code: 'OK', mode: 'rclone', provider: 'google_drive', localPath: dest, size };
    } catch (err) {
      return { ok: false, code: 'RCLONE_DOWNLOAD_FAILED', mode: 'rclone', provider: 'google_drive', message: sanitizeDiagnosticMessage(err?.stderr || err?.message) };
    }
  }
}

/**
 * Google 官方 OAuth 2.0 Loopback PKCE 授权会话管理器（纯原生 Node.js，仅限本机 127.0.0.1 回环调用）
 */
export class GoogleOAuthManager {
  constructor({ pool, db = null, eventBus = null, httpClient = null } = {}) {
    this.pool = pool;
    this.db = db;
    this.eventBus = eventBus;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this._sessions = new Map();
  }

  _pruneExpired() {
    const now = Date.now();
    for (const [sid, s] of this._sessions.entries()) {
      if (now - s.createdAtMs > 30 * 60 * 1000) this._sessions.delete(sid);
    }
  }

  _serializeSession(s) {
    if (!s) return null;
    return {
      sessionId: s.sessionId,
      status: s.status, // pending | succeeded | failed
      accountName: s.accountName,
      baseDir: s.baseDir,
      accountId: s.accountId || '',
      email: s.email || '',
      redirectUri: s.redirectUri,
      message: s.message || '',
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  startSession({ clientId = '', clientSecret = '', accountName = '', baseDir = 'HeyangPan_ColdBackup', accountId = '', port = 43120, callbackPrefix = '/api' } = {}) {
    this._pruneExpired();
    const cid = String(clientId || '').trim();
    const csec = String(clientSecret || '').trim();
    if (!cid) {
      return { ok: false, status: 400, code: 'CLIENT_ID_REQUIRED', message: '请提供 Google Cloud OAuth Client ID' };
    }
    const cleanBaseDir = String(baseDir || 'HeyangPan_ColdBackup').trim().replace(/^\/+|\/+$/g, '') || 'HeyangPan_ColdBackup';
    const cleanName = String(accountName || 'Google Drive 官方直连').trim();
    const effectivePort = Number(port || 43120);
    const prefix = String(callbackPrefix || '/api').replace(/\/+$/, '');
    const redirectUri = `http://127.0.0.1:${effectivePort}${prefix}/pool/google-oauth/callback`;

    const sessionId = `goauth_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    const state = crypto.randomBytes(16).toString('hex');
    const codeVerifier = base64UrlEncode(crypto.randomBytes(48));
    const codeChallenge = base64UrlEncode(crypto.createHash('sha256').update(codeVerifier).digest());

    const authUrlObj = new URL(GOOGLE_OAUTH_AUTH_URL);
    authUrlObj.searchParams.set('client_id', cid);
    authUrlObj.searchParams.set('redirect_uri', redirectUri);
    authUrlObj.searchParams.set('response_type', 'code');
    authUrlObj.searchParams.set('scope', GOOGLE_DRIVE_SCOPE);
    authUrlObj.searchParams.set('access_type', 'offline');
    authUrlObj.searchParams.set('prompt', 'consent');
    authUrlObj.searchParams.set('state', state);
    authUrlObj.searchParams.set('code_challenge', codeChallenge);
    authUrlObj.searchParams.set('code_challenge_method', 'S256');

    const now = new Date().toISOString();
    const session = {
      sessionId,
      state,
      codeVerifier,
      clientId: cid,
      clientSecret: csec,
      accountName: cleanName,
      baseDir: cleanBaseDir,
      targetAccountId: String(accountId || '').trim(),
      redirectUri,
      status: 'pending',
      accountId: '',
      email: '',
      message: '已生成 Google 官方安全授权链接，请在浏览器中完成登录并同意授权',
      createdAtMs: Date.now(),
      createdAt: now,
      updatedAt: now,
    };
    this._sessions.set(sessionId, session);

    return {
      ok: true,
      sessionId,
      state,
      redirectUri,
      authUrl: authUrlObj.toString(),
      session: this._serializeSession(session),
    };
  }

  getStatus(sessionId = '') {
    this._pruneExpired();
    const sid = String(sessionId || '').trim();
    const s = sid ? this._sessions.get(sid) : [...this._sessions.values()].pop();
    if (!s) {
      return { ok: false, status: 404, code: 'OAUTH_SESSION_NOT_FOUND', message: '未找到对应的 Google OAuth 授权会话（可能已过期）' };
    }
    return { ok: true, session: this._serializeSession(s) };
  }

  async handleCallback({ code = '', state = '', error = '' } = {}) {
    this._pruneExpired();
    const st = String(state || '').trim();
    const session = [...this._sessions.values()].find((s) => s.state === st);
    if (!session) {
      return { ok: false, status: 400, code: 'INVALID_STATE', message: 'Google 授权回调 state 无效或会话已过期，请返回工坊重新发起授权' };
    }

    if (error) {
      session.status = 'failed';
      session.message = `Google 授权未完成或被取消：${sanitizeDiagnosticMessage(error)}`;
      session.updatedAt = new Date().toISOString();
      return { ok: false, status: 400, code: 'OAUTH_DENIED', message: session.message, session: this._serializeSession(session) };
    }
    const authCode = String(code || '').trim();
    if (!authCode) {
      session.status = 'failed';
      session.message = '回调缺少授权码 code';
      session.updatedAt = new Date().toISOString();
      return { ok: false, status: 400, code: 'CODE_MISSING', message: session.message, session: this._serializeSession(session) };
    }

    try {
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        client_id: session.clientId,
        redirect_uri: session.redirectUri,
        code_verifier: session.codeVerifier,
      });
      if (session.clientSecret) form.set('client_secret', session.clientSecret);

      const raw = await this.httpClient(GOOGLE_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': DEFAULT_BROWSER_UA },
        body: form.toString(),
        timeoutMs: 20000,
      });
      const parsed = await readHttpResponse(raw);
      const accessToken = String(parsed.json?.access_token || '').trim();
      const refreshToken = String(parsed.json?.refresh_token || '').trim();
      if (!parsed.ok || (!accessToken && !refreshToken)) {
        session.status = 'failed';
        session.message = sanitizeDiagnosticMessage(parsed.json?.error_description || parsed.json?.error || `换取 Google 令牌失败 HTTP ${parsed.status}`);
        session.updatedAt = new Date().toISOString();
        return { ok: false, status: 400, code: 'TOKEN_EXCHANGE_FAILED', message: session.message, session: this._serializeSession(session) };
      }

      const expiresIn = Math.max(60, Number(parsed.json?.expires_in || 3600));
      const credentialPayload = {
        authMode: 'oauth2',
        client_id: session.clientId,
        client_secret: session.clientSecret,
        refresh_token: refreshToken,
        access_token: accessToken,
        expires_at_ms: Date.now() + expiresIn * 1000,
        base_dir: session.baseDir,
      };

      let account;
      if (session.targetAccountId && this.pool.getAccount(session.targetAccountId)) {
        account = this.pool.updateAccount(session.targetAccountId, {
          name: session.accountName,
          credential: credentialPayload,
          resetCircuit: true,
        });
      } else {
        account = this.pool.createAccount({
          provider: 'google_drive',
          name: session.accountName,
          role: 'cold_backup',
          credential: credentialPayload,
        });
      }

      const probeRes = await this.pool.probeAccount(account.id);
      session.status = 'succeeded';
      session.accountId = account.id;
      session.email = String(probeRes?.probe?.email || '');
      session.message = probeRes.ok
        ? `Google Drive 官方 OAuth 2.0 授权成功${session.email ? `（${session.email}）` : ''}，已加密入库并探活就绪`
        : `Google Drive 凭据已加密保存，首次探活提示：${probeRes.message || '请稍后手动探活'}`;
      session.updatedAt = new Date().toISOString();

      if (this.eventBus) {
        this.eventBus.emit('pool.quota', { accountId: account.id, provider: 'google_drive', oauthCompleted: true });
      }
      return {
        ok: true,
        account: probeRes.account || account,
        probe: probeRes.probe || null,
        session: this._serializeSession(session),
      };
    } catch (err) {
      session.status = 'failed';
      session.message = sanitizeDiagnosticMessage(err?.message || err || 'Google OAuth 回调处理异常');
      session.updatedAt = new Date().toISOString();
      return { ok: false, status: 500, code: 'OAUTH_CALLBACK_ERROR', message: session.message, session: this._serializeSession(session) };
    }
  }
}

/** 从 rclone authorize "drive" 输出文本中安全解析授权页 URL 与最终 OAuth JSON Token（绝不打印敏感内容） */
export function parseRcloneAuthorizeOutput(rawText = '') {
  const text = String(rawText || '');
  const urlMatch =
    /(https?:\/\/127\.0\.0\.1:\d+\/auth[^\s"'<>]*)/i.exec(text) ||
    /(https?:\/\/localhost:\d+\/auth[^\s"'<>]*)/i.exec(text) ||
    /(https?:\/\/accounts\.google\.com\/[^\s"'<>]*)/i.exec(text);
  const authUrl = urlMatch ? urlMatch[1].trim() : '';

  let tokenJson = '';
  const markerMatch = /--->\s*([\s\S]*?)\s*<---End paste/i.exec(text);
  const candidate = markerMatch ? markerMatch[1].trim() : '';
  const tryJson = (str) => {
    const clean = String(str || '').trim();
    if (!clean.startsWith('{') || !clean.endsWith('}')) return '';
    try {
      const parsed = JSON.parse(clean);
      if (parsed && typeof parsed === 'object' && (parsed.access_token || parsed.refresh_token)) {
        return JSON.stringify(parsed);
      }
    } catch {
      // ignore incomplete JSON chunk
    }
    return '';
  };

  if (candidate) {
    tokenJson = tryJson(candidate);
  }
  if (!tokenJson) {
    const lineMatches = text.match(/\{[^\r\n]*"(?:access_token|refresh_token)"[^\r\n]*\}/g) || [];
    for (const m of lineMatches) {
      const valid = tryJson(m);
      if (valid) {
        tokenJson = valid;
        break;
      }
    }
  }
  return { authUrl, tokenJson };
}

/** 写入或更新工坊专属隔离 rclone 配置文件中的 [remoteName] Drive 配置节 */
export function writeRcloneDriveConfig({ configPath, remoteName = 'heyang_gdrive', tokenJson = '' } = {}) {
  const target = path.resolve(String(configPath || '').trim());
  const section = String(remoteName || 'heyang_gdrive').trim().replace(/[^A-Za-z0-9_-]/g, '_') || 'heyang_gdrive';
  const cleanToken = String(tokenJson || '').trim();
  if (!target || !cleanToken) {
    throw new Error('缺少 rclone 配置文件路径或有效 OAuth Token');
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let existing = '';
  if (fs.existsSync(target)) {
    existing = fs.readFileSync(target, 'utf8');
  }

  // 解析 INI section，仅替换目标 section，完整保留其他已有配置节
  const lines = existing ? existing.split(/\r?\n/) : [];
  const outLines = [];
  let skipping = false;
  for (const line of lines) {
    const secMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (secMatch) {
      skipping = secMatch[1].trim() === section;
      if (!skipping) outLines.push(line);
      continue;
    }
    if (!skipping) outLines.push(line);
  }
  while (outLines.length > 0 && outLines[outLines.length - 1].trim() === '') outLines.pop();
  if (outLines.length > 0) outLines.push('');
  outLines.push(`[${section}]`, 'type = drive', 'scope = drive', `token = ${cleanToken}`, '');
  fs.writeFileSync(target, `${outLines.join('\n')}`, { encoding: 'utf8', mode: 0o600 });
  return { configPath: target, remoteName: section };
}

function resolveOfficialRcloneZipUrl(platform = process.platform, arch = process.arch) {
  const plat = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'osx' : 'linux';
  const cpu = arch === 'arm64' ? 'arm64' : arch === 'ia32' ? '386' : 'amd64';
  return `https://downloads.rclone.org/rclone-current-${plat}-${cpu}.zip`;
}

function findBinaryRecursive(rootDir, targetFileName) {
  const lowTarget = String(targetFileName || '').toLowerCase();
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.toLowerCase() === lowTarget) {
        return full;
      }
    }
  }
  return '';
}

/**
 * Google Drive 极简中文一键授权管理器（私有绿色 rclone 自动准备 + rclone authorize "drive" 会话）：
 * - 严格回环 127.0.0.1 保护；
 * - 绿色版 rclone 仅存放于 data/bin/rclone(.exe)，绝不修改系统 PATH 或全局环境变量；
 * - 授权完成后自动写入隔离配置 data/rclone-heyang.conf、AES-256-GCM 加密登记号池账号并探活容量。
 */
export class GoogleRcloneAuthManager {
  constructor({
    dataDir,
    pool,
    eventBus = null,
    httpClient = defaultHttpClient,
    execFileFn = execFileAsync,
    spawnFn = spawn,
    sessionTtlMs = 10 * 60 * 1000,
  } = {}) {
    this.dataDir = path.resolve(dataDir || path.join(process.cwd(), 'data'));
    this.pool = pool;
    this.eventBus = eventBus;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this.execFileFn = typeof execFileFn === 'function' ? execFileFn : execFileAsync;
    this.spawnFn = typeof spawnFn === 'function' ? spawnFn : spawn;
    this.sessionTtlMs = Math.max(60000, Number(sessionTtlMs || 10 * 60 * 1000));
    this._sessions = new Map();
    this._installing = null;
  }

  getPrivateBinPath() {
    return getPrivateRcloneBinPath(this.dataDir);
  }

  getPrivateConfigPath() {
    return path.join(this.dataDir, 'rclone-heyang.conf');
  }

  async getEnvStatus() {
    const info = await detectRcloneBinary({ dataDir: this.dataDir, execFileFn: this.execFileFn });
    return {
      ok: true,
      installed: Boolean(info.installed),
      available: Boolean(info.installed),
      rcloneAvailable: Boolean(info.installed),
      version: info.version || '',
      binary: info.binary || '',
      binaryPath: info.binaryPath || '',
      source: info.source || '',
      privateBinPath: this.getPrivateBinPath(),
      configPath: this.getPrivateConfigPath(),
      rclone: {
        installed: Boolean(info.installed),
        available: Boolean(info.installed),
        version: info.version || '',
        binaryPath: info.binaryPath || '',
        source: info.source || '',
      },
    };
  }

  async autoInstallRclone({ downloadUrl = '' } = {}) {
    const current = await this.getEnvStatus();
    if (current.installed) {
      return {
        ...current,
        alreadyInstalled: true,
        message: `官方授权组件已就绪（rclone ${current.version || ''}）`,
      };
    }

    if (this._installing) return this._installing;
    this._installing = (async () => {
      const targetBin = this.getPrivateBinPath();
      const targetFileName = path.basename(targetBin);
      const binDir = path.dirname(targetBin);
      const tmpRoot = path.join(this.dataDir, 'tmp-rclone-install', `inst_${Date.now().toString(36)}`);
      const zipPath = path.join(tmpRoot, 'rclone.zip');
      const extractDir = path.join(tmpRoot, 'extract');
      const url = String(downloadUrl || resolveOfficialRcloneZipUrl()).trim();

      try {
        fs.mkdirSync(tmpRoot, { recursive: true });
        fs.mkdirSync(extractDir, { recursive: true });
        const dl = await streamDownloadToLocal({
          url,
          localPath: zipPath,
          httpClient: this.httpClient,
          timeoutMs: 120000,
          provider: 'google_drive',
        });
        if (!dl.ok) {
          return {
            ok: false,
            code: 'RCLONE_DOWNLOAD_FAILED',
            message: `下载官方 rclone 绿色组件失败（${dl.message || '网络异常'}），请检查网络或切换「方式二：自有凭据直连」`,
          };
        }

        if (process.platform === 'win32') {
          const psScript = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`;
          await this.execFileFn(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
            { shell: false, windowsHide: true, timeout: 60000 }
          );
        } else {
          await this.execFileFn('unzip', ['-o', zipPath, '-d', extractDir], {
            shell: false,
            timeout: 60000,
          });
        }

        const extractedBin = findBinaryRecursive(extractDir, targetFileName);
        if (!extractedBin || !fs.existsSync(extractedBin)) {
          return {
            ok: false,
            code: 'RCLONE_EXTRACT_MISSING',
            message: `解压安装包后未找到 ${targetFileName}，请重试或切换方式二`,
          };
        }

        fs.mkdirSync(binDir, { recursive: true });
        fs.copyFileSync(extractedBin, targetBin);
        if (process.platform !== 'win32') {
          try { fs.chmodSync(targetBin, 0o755); } catch {}
        }

        const verified = await detectRcloneBinary({ explicitBin: targetBin, dataDir: this.dataDir, execFileFn: this.execFileFn });
        if (!verified.installed) {
          return {
            ok: false,
            code: 'RCLONE_VERIFY_FAILED',
            message: '官方组件已提取但版本自检未通过，请重试或检查杀毒软件拦截',
          };
        }

        return {
          ok: true,
          alreadyInstalled: false,
          installed: true,
          available: true,
          rcloneAvailable: true,
          version: verified.version,
          binary: targetBin,
          binaryPath: targetBin,
          source: 'private',
          privateBinPath: targetBin,
          configPath: this.getPrivateConfigPath(),
          rclone: {
            installed: true,
            available: true,
            version: verified.version,
            binaryPath: targetBin,
            source: 'private',
          },
          message: `已将官方绿色组件 rclone ${verified.version} 存放于工坊私有目录（未改动系统环境变量）`,
        };
      } catch (err) {
        return {
          ok: false,
          code: 'RCLONE_INSTALL_ERROR',
          message: sanitizeDiagnosticMessage(err?.message || err || '自动安装官方组件失败'),
        };
      } finally {
        try {
          if (fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    })();

    try {
      return await this._installing;
    } finally {
      this._installing = null;
    }
  }

  _serializeSession(s) {
    if (!s) return null;
    return {
      sessionId: s.sessionId,
      status: s.status,
      completed: s.status === 'succeeded',
      authUrl: s.authUrl || '',
      accountId: s.accountId || '',
      accountName: s.accountName || '',
      remoteName: s.remoteName || '',
      message: s.message || '',
      error: s.error || '',
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  _killSessionProc(s) {
    if (!s?._child) return;
    try {
      if (!s._child.killed) s._child.kill();
    } catch {
      // ignore
    }
    s._child = null;
  }

  _pruneExpired() {
    const now = Date.now();
    for (const [id, s] of this._sessions.entries()) {
      if (now - s.createdAtMs > this.sessionTtlMs) {
        if (s.status === 'pending' || s.status === 'authorizing') {
          s.status = 'expired';
          s.error = 'Google 官方授权会话已超时，请重新点击授权';
          this._killSessionProc(s);
        }
        if (now - s.createdAtMs > this.sessionTtlMs * 2) {
          this._sessions.delete(id);
        }
      }
    }
  }

  async _finalizeAuthorizedToken(session, tokenJson) {
    if (session._finalized) return;
    session._finalized = true;
    try {
      const configPath = this.getPrivateConfigPath();
      const { remoteName } = writeRcloneDriveConfig({
        configPath,
        remoteName: session.remoteName,
        tokenJson,
      });

      const credPayload = {
        authMode: 'rclone',
        remote: remoteName,
        base_dir: session.baseDir,
        rclone_bin: session.binaryPath,
        rclone_config: configPath,
      };

      let account;
      if (session.targetAccountId && this.pool.getAccount(session.targetAccountId)) {
        account = this.pool.updateAccount(session.targetAccountId, {
          name: session.accountName,
          credential: credPayload,
          resetCircuit: true,
        });
      } else {
        account = this.pool.createAccount({
          provider: 'google_drive',
          name: session.accountName,
          role: 'cold_backup',
          credential: credPayload,
        });
      }

      const probeRes = await this.pool.probeAccount(account.id);
      session.accountId = account.id;
      session.account = probeRes.account || account;
      session.probe = probeRes.probe || null;
      session.status = 'succeeded';
      session.error = '';
      session.message = probeRes.ok
        ? 'Google Drive 官方一键授权成功，已自动加密入库并探活就绪'
        : `Google Drive 授权令牌已安全入库（首次探活提示：${probeRes.message || '请稍后手动探活'}）`;
      session.updatedAt = new Date().toISOString();

      if (this.eventBus) {
        this.eventBus.emit('pool.quota', { accountId: account.id, provider: 'google_drive', rcloneAuthorized: true });
      }
    } catch (err) {
      session.status = 'failed';
      session.error = sanitizeDiagnosticMessage(err?.message || err || '写入 Google Drive 授权配置失败');
      session.message = session.error;
      session.updatedAt = new Date().toISOString();
    } finally {
      this._killSessionProc(session);
    }
  }

  async startAuthorizeSession({ accountName = '', baseDir = 'HeyangPan_ColdBackup', accountId = '' } = {}) {
    this._pruneExpired();
    const env = await this.getEnvStatus();
    if (!env.installed || !env.binary) {
      return {
        ok: false,
        status: 400,
        code: 'RCLONE_NOT_INSTALLED',
        message: '尚未准备官方授权组件，请先点击第 1 步「一键自动准备官方组件」',
      };
    }

    // 终止此前未完成的同类授权会话，避免占用 127.0.0.1:53682 回调端口冲突
    for (const prev of this._sessions.values()) {
      if (prev.status === 'pending' || prev.status === 'authorizing') {
        prev.status = 'cancelled';
        prev.message = '已被新的授权会话替代';
        this._killSessionProc(prev);
      }
    }

    const sessionId = `grcl_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    const cleanBaseDir = String(baseDir || 'HeyangPan_ColdBackup').trim().replace(/^\/+|\/+$/g, '') || 'HeyangPan_ColdBackup';
    const cleanName = String(accountName || 'Google Drive 冷备通道').trim();
    const existingAccs = this.pool.listAccounts({ provider: 'google_drive' });
    const remoteName = existingAccs.length === 0 || accountId ? 'heyang_gdrive' : `heyang_gdrive_${Date.now().toString(36).slice(-4)}`;
    const now = new Date().toISOString();

    const session = {
      sessionId,
      status: 'authorizing',
      authUrl: '',
      accountId: '',
      account: null,
      probe: null,
      accountName: cleanName,
      baseDir: cleanBaseDir,
      targetAccountId: String(accountId || '').trim(),
      remoteName,
      binaryPath: env.binary,
      message: '正在打开 Google 官方登录授权页，请在浏览器中选择 Google 账号并点击「允许」',
      error: '',
      createdAtMs: Date.now(),
      createdAt: now,
      updatedAt: now,
      _buf: '',
      _child: null,
      _finalized: false,
      _urlReadyResolve: null,
    };
    this._sessions.set(sessionId, session);

    const urlOrDonePromise = new Promise((resolve) => {
      session._urlReadyResolve = resolve;
      setTimeout(resolve, 1800);
    });

    const child = this.spawnFn(env.binary, ['authorize', 'drive'], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    session._child = child;

    const onChunk = (chunk) => {
      session._buf += String(chunk || '');
      const { authUrl, tokenJson } = parseRcloneAuthorizeOutput(session._buf);
      if (authUrl && !session.authUrl) {
        session.authUrl = authUrl;
        session.updatedAt = new Date().toISOString();
        if (session._urlReadyResolve) {
          session._urlReadyResolve();
          session._urlReadyResolve = null;
        }
      }
      if (tokenJson && !session._finalized) {
        this._finalizeAuthorizedToken(session, tokenJson).finally(() => {
          if (session._urlReadyResolve) {
            session._urlReadyResolve();
            session._urlReadyResolve = null;
          }
        });
      }
    };

    if (child.stdout) child.stdout.on('data', onChunk);
    if (child.stderr) child.stderr.on('data', onChunk);
    child.on('error', (err) => {
      if (!session._finalized && session.status !== 'cancelled') {
        session.status = 'failed';
        session.error = sanitizeDiagnosticMessage(err?.message || err || '启动 rclone 授权进程失败');
        session.message = session.error;
        session.updatedAt = new Date().toISOString();
      }
      if (session._urlReadyResolve) {
        session._urlReadyResolve();
        session._urlReadyResolve = null;
      }
    });
    child.on('close', (code) => {
      if (session._child === child) session._child = null;
      if (!session._finalized && session.status === 'authorizing') {
        const { tokenJson } = parseRcloneAuthorizeOutput(session._buf);
        if (tokenJson) {
          this._finalizeAuthorizedToken(session, tokenJson);
        } else {
          session.status = 'failed';
          session.error = `Google 官方授权未完成或已关闭（exit=${code ?? 'unknown'}），请重试`;
          session.message = session.error;
          session.updatedAt = new Date().toISOString();
        }
      }
      if (session._urlReadyResolve) {
        session._urlReadyResolve();
        session._urlReadyResolve = null;
      }
    });

    await urlOrDonePromise;
    return {
      ok: session.status !== 'failed',
      sessionId: session.sessionId,
      status: session.status,
      completed: session.status === 'succeeded',
      authUrl: session.authUrl,
      account: session.account || null,
      probe: session.probe || null,
      message: session.message,
      error: session.error,
      session: this._serializeSession(session),
    };
  }

  async getStatus(sessionId = '') {
    this._pruneExpired();
    const sid = String(sessionId || '').trim();
    if (!sid) {
      return this.getEnvStatus();
    }
    const s = this._sessions.get(sid);
    if (!s) {
      return {
        ok: false,
        status: 404,
        code: 'RCLONE_SESSION_NOT_FOUND',
        message: '未找到对应的 Google 一键授权会话（可能已过期）',
      };
    }
    return {
      ok: true,
      sessionId: s.sessionId,
      status: s.status,
      completed: s.status === 'succeeded',
      authUrl: s.authUrl || '',
      account: s.account || null,
      probe: s.probe || null,
      message: s.message || '',
      error: s.error || '',
      session: this._serializeSession(s),
    };
  }

  shutdown() {
    for (const s of this._sessions.values()) {
      this._killSessionProc(s);
    }
    this._sessions.clear();
  }
}
