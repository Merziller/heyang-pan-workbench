/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【多网盘纯 HTTP 客户端公共底座 (server/cloud/base.mjs)】
 * 纯 Node >=22.13 原生 fetch / node:crypto / node:fs 实现，零第三方依赖：
 * 1. 统一 HTTP 响应解析、凭据脱敏、Cookie 合并、文件哈希与分片读取；
 * 2. 文件头 Magic Bytes 嗅探、广告垃圾文件名检测与标题噪音清洗；
 * 3. BaseNetdiskProvider 能力声明与 token 原子轮换回调钩子 (onCredentialRotated)。
 *
 * 协议与调度设计参考 MIT 开源项目 ucmao/pan-relay（详见根目录 NOTICE.md），
 * 严禁静默插广逻辑与涉黄/盗版爬虫逻辑。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const SAFE_COMMON_EXTS = Object.freeze(
  new Set([
    '.zip', '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.mp4', '.mkv', '.mov', '.mp3', '.wav',
    '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt', '.txt', '.md', '.epub', '.csv', '.json',
    '.7z', '.tar', '.gz', '.svg',
  ])
);

export const BANNED_AD_OR_EXEC_EXTS = Object.freeze(
  new Set(['.url', '.lnk', '.exe', '.msi', '.bat', '.cmd', '.scr', '.vbs', '.ps1', '.apk', '.dmg'])
);

export const CLOUD_AD_NAME_PATTERNS = [
  /更多(资源|资料|福利|课程|合集)/i,
  /(加微|微信群|扫码进群|公众号关注|防失联|最新地址|备用链接|永久地址|资源获取说明)/i,
  /(免责声明|引流|代理加盟|兼职副业广告|推广说明|赞助说明)/i,
  /^[-_【\[]*(福利|广告|必看|说明|声明|教程指引).*\.(html?|txt|png|jpe?g|gif|webp)$/i,
  /^广告.*\.(png|jpe?g|gif|webp|txt|html?)$/i,
];

export const AD_TEXT_OR_IMAGE_EXTS = Object.freeze(
  new Set(['.html', '.htm', '.txt', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'])
);

const TITLE_AD_NOISE_PATTERNS = [
  /【[^】]*(加微|公众号|免费领|防失联|整理不易|转发|全网首发|扫码)[^】]*】/gi,
  /\[[^\]]*(加微|公众号|免费领|防失联|扫码)[^\]]*\]/gi,
  /(vx|wechat|微信号?)[:：\s]*[a-z0-9_-]{5,}/gi,
  /https?:\/\/\S+/gi,
];

export const MIME_BY_EXT = Object.freeze({
  '.zip': 'application/zip',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
});

/** 默认带超时控制的原生 fetch 客户端 */
export async function defaultHttpClient(url, options = {}) {
  const timeoutMs = Math.max(500, Number(options.timeoutMs || 15000));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body,
      redirect: options.redirect || 'follow',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export function delay(ms) {
  const wait = Math.max(0, Number(ms || 0));
  if (wait === 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, wait));
}

export function trimTrailingSlash(u) {
  return String(u || '').replace(/\/+$/, '');
}

export function guessMimeType(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

/** 生成 4 位网盘提取码（避开易混淆字符 0/O/1/I/l） */
export function generatePasscode4() {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(4);
  let out = '';
  for (let i = 0; i < 4; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

/** 清理资源标题中的引流噪音 */
export function cleanResourceTitle(rawTitle) {
  let out = String(rawTitle || '').trim();
  for (const re of TITLE_AD_NOISE_PATTERNS) {
    out = out.replace(re, ' ');
  }
  return out.replace(/\s{2,}/g, ' ').replace(/^[\s\-_|]+|[\s\-_|]+$/g, '').trim() || '未命名资料包';
}

/** 判断文件名是否为纯引流广告或高危垃圾文件 */
export function isCloudAdFileName(fileName, extraPatterns = []) {
  const name = String(fileName || '').trim();
  if (!name) return false;
  const ext = path.extname(name).toLowerCase();
  if (BANNED_AD_OR_EXEC_EXTS.has(ext)) return true;

  const patterns = [...CLOUD_AD_NAME_PATTERNS];
  for (const raw of extraPatterns || []) {
    if (raw instanceof RegExp) {
      patterns.push(raw);
    } else if (typeof raw === 'string' && raw.trim()) {
      const escaped = raw.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      patterns.push(new RegExp(escaped, 'i'));
    }
  }

  if (!patterns.some((re) => re.test(name))) return false;
  if (AD_TEXT_OR_IMAGE_EXTS.has(ext)) return true;
  const base = ext ? name.slice(0, -ext.length) : name;
  const stripped = cleanResourceTitle(base);
  return stripped === '未命名资料包' || patterns.some((re) => re.test(stripped));
}

/** 通过文件头 Magic Bytes 嗅探真实类型 */
export function sniffMagicBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { detected: 'empty', safeForPromo: false };
  }
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    return { detected: 'pe_executable', safeForPromo: false, danger: true };
  }
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return { detected: 'elf_executable', safeForPromo: false, danger: true };
  }
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)) {
    return { detected: 'zip_or_ooxml', safeForPromo: true };
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { detected: 'pdf', safeForPromo: true };
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { detected: 'png', safeForPromo: true };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { detected: 'jpeg', safeForPromo: true };
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return { detected: 'mp4_isobmff', safeForPromo: true };
  }
  if (!buf.includes(0x00)) {
    return { detected: 'plain_text', safeForPromo: true };
  }
  return { detected: 'binary', safeForPromo: true };
}

/** 对字符串中的潜在凭据片段做脱敏，严禁明文泄漏 */
export function sanitizeDiagnosticMessage(raw) {
  return String(raw || '')
    .replace(
      /(BDUSS|STOKEN|__pus|__puus|Cookie|Authorization|refresh_token|access_token|auth_token|X-Captcha-Token|api_key|token)\s*[:=]\s*[^\s;,&"']+/gi,
      '$1=[REDACTED]'
    )
    .slice(0, 400);
}

/** 提取响应头（兼容 Headers 实例与普通对象） */
export function readHeader(res, name) {
  const target = String(name || '').toLowerCase();
  const headers = res?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(target) || headers.get(name) || '');
  }
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) {
      return Array.isArray(v) ? v.join('; ') : String(v || '');
    }
  }
  return '';
}

/** 提取全部 Set-Cookie 值 */
export function readSetCookies(res) {
  const headers = res?.headers;
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie().filter(Boolean);
  }
  const single = readHeader(res, 'set-cookie');
  return single ? [single] : [];
}

/** 解析 Cookie 字符串为 Map */
export function parseCookieMap(cookieStr) {
  const map = new Map();
  for (const seg of String(cookieStr || '').split(';')) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    if (k) map.set(k, v);
  }
  return map;
}

/** 合并 Cookie 键值对 */
export function mergeCookieString(baseCookie, extraPairs = {}) {
  const map = parseCookieMap(baseCookie);
  for (const [k, v] of Object.entries(extraPairs)) {
    if (k && v !== undefined && v !== null && String(v) !== '') {
      map.set(k, String(v));
    }
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** 规范化读取 fetch 或 Mock 响应 */
export async function readHttpResponse(res) {
  if (!res || typeof res !== 'object') {
    return { ok: false, status: 0, text: '', json: null, headers: null, setCookies: [], etag: '' };
  }
  const status = Number(res.status ?? (res.ok ? 200 : 500));
  const isOk = typeof res.ok === 'boolean' ? res.ok : status >= 200 && status < 300;
  let text = '';
  let json = null;

  if (typeof res.text === 'function') {
    try {
      text = await res.text();
    } catch {
      text = '';
    }
    if (text && (text.trim().startsWith('{') || text.trim().startsWith('['))) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
  } else if (typeof res.json === 'function') {
    try {
      json = await res.json();
      text = JSON.stringify(json);
    } catch {
      json = null;
    }
  } else if (res.data !== undefined) {
    json = typeof res.data === 'object' ? res.data : null;
    text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
  }

  return {
    ok: isOk,
    status,
    text,
    json,
    headers: res.headers || null,
    setCookies: readSetCookies(res),
    etag: readHeader(res, 'etag'),
  };
}

export function unconfiguredResult(provider, detail = '') {
  return {
    ok: false,
    code: 'CREDENTIAL_MISSING',
    mode: 'unconfigured',
    provider,
    message: detail || `${provider} 网盘凭据未配置，已拒绝伪造链接或假绿灯`,
  };
}

/** 计算本地文件大小与 MD5 / SHA1 */
export async function computeFileHashes(localPath) {
  const stat = fs.statSync(localPath);
  if (!stat.isFile()) {
    throw new Error(`目标路径不是普通文件: ${localPath}`);
  }
  const md5Hash = crypto.createHash('md5');
  const sha1Hash = crypto.createHash('sha1');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(localPath);
    stream.on('data', (chunk) => {
      md5Hash.update(chunk);
      sha1Hash.update(chunk);
    });
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return {
    size: stat.size,
    md5: md5Hash.digest('hex'),
    sha1: sha1Hash.digest('hex'),
  };
}

/** 读取文件指定偏移区间字节 */
export function readFileSlice(localPath, offset, length) {
  const fd = fs.openSync(localPath, 'r');
  try {
    const buf = Buffer.alloc(length);
    let totalRead = 0;
    while (totalRead < length) {
      const n = fs.readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    return totalRead === length ? buf : buf.subarray(0, totalRead);
  } finally {
    fs.closeSync(fd);
  }
}

/** 多网盘纯 HTTP 适配器统一基类 */
export class BaseNetdiskProvider {
  constructor({
    provider = 'unknown',
    httpClient = null,
    timeoutMs = 15000,
    onCredentialRotated = null,
  } = {}) {
    this.provider = provider;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this.timeoutMs = Math.max(500, Number(timeoutMs || 15000));
    this.onCredentialRotated = typeof onCredentialRotated === 'function' ? onCredentialRotated : null;
  }

  getCapabilities() {
    return {
      provider: this.provider,
      quota: true,
      listDir: true,
      ensureDir: true,
      transfer: true,
      createShare: true,
      deleteFiles: true,
      renameFile: true,
      uploadLocal: false,
      probeShare: true,
    };
  }

  async _notifyCredentialRotated(rotatedCredential) {
    if (!this.onCredentialRotated || !rotatedCredential) return;
    await this.onCredentialRotated({
      provider: this.provider,
      ...rotatedCredential,
      rotated_at: new Date().toISOString(),
    });
  }
}
