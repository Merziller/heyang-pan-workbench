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

/** 纯外链跳转快捷方式与屏保木马后缀（永久硬拦截，任何模式下均不可放行） */
export const PURE_AD_SHORTCUT_EXTS = Object.freeze(
  new Set(['.url', '.lnk', '.scr', '.hta'])
);

/** 软件/游戏/移动端安装包与脚本后缀（默认放行，仅命中广告/恶意名正则或显式传 allowExecutablePackages=false 时拦截） */
export const SOFTWARE_PACKAGE_EXTS = Object.freeze(
  new Set(['.exe', '.msi', '.apk', '.dmg', '.bat', '.cmd', '.ps1', '.vbs'])
);

/** 向后兼容导出：仅指向永久硬拦截的纯快捷方式/屏保后缀，不再误杀正常 .exe/.apk/.msi/.dmg 安装包 */
export const BANNED_AD_OR_EXEC_EXTS = PURE_AD_SHORTCUT_EXTS;

/** 云端物理双区目录常量：对外发布建链区 vs 跨盘一次性临时过桥区 */
export const PUBLISHED_CLOUD_ROOT = 'HeyangPan_Published';
export const BRIDGE_TMP_CLOUD_ROOT = 'HeyangPan_Bridge_Tmp';
export const LEGACY_TEMP_CLOUD_ROOT = 'HeyangPan_Temp';

export const CLOUD_AD_NAME_PATTERNS = [
  /更多(资源|资料|福利|课程|合集)/i,
  /(加微|微信群|扫码进群|公众号关注|防失联|最新地址|备用链接|永久地址|资源获取说明)/i,
  /(免责声明|引流群|推广引流|关注公众号引流|代理加盟|兼职副业广告|推广说明|赞助说明)/i,
  /(免费领取|限时领取|点击领取|扫码领取|内部福利|白嫖福利|进群领取|加群获取|点击安装领|破解器引流|激活工具加群)/i,
  /(木马|病毒|盗号|勒索|外挂引流|trojan|malware)/i,
  /^[-_【\[]*(福利|广告|必看|说明|声明|教程指引).*\.(html?|txt|png|jpe?g|gif|webp)$/i,
  /^广告.*\.(png|jpe?g|gif|webp|txt|html?)$/i,
];

export const AD_TEXT_OR_IMAGE_EXTS = Object.freeze(
  new Set(['.html', '.htm', '.txt', '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'])
);

/** 明确属于正经课程/资料/归档/工程文件的后缀，绝不因文件名出现普通业务词被误判为广告 */
export const SAFE_CONTENT_EXTS = Object.freeze(
  new Set([
    '.mp4', '.mkv', '.mov', '.avi', '.flv', '.wmv', '.webm', '.ts', '.m4v',
    '.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.epub', '.mobi', '.md', '.csv', '.json',
    '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz',
    '.psd', '.ai', '.prproj', '.aep', '.xmind', '.fig', '.sketch',
  ])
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

/**
 * 按 UTF-8 字节上限安全截断文件/文件夹名称（防移动云盘 255 字节硬限报错）：
 * - 完整保留扩展名（默认 preserveExt=true）；
 * - 按 Unicode 码点累加字节，绝不切破中文/多字节 UTF-8 字符；
 * - 同步清理非法路径控制字符与首尾空白。
 */
export function truncateNameByUtf8Bytes(rawName = '', maxBytes = 180, { preserveExt = true, fallback = 'unnamed' } = {}) {
  const limit = Math.max(16, Number(maxBytes || 180));
  const clean = String(rawName || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return fallback;
  if (Buffer.byteLength(clean, 'utf8') <= limit) return clean;

  let ext = '';
  let stem = clean;
  if (preserveExt) {
    const rawExt = path.extname(clean);
    if (rawExt && rawExt.length <= 24 && Buffer.byteLength(rawExt, 'utf8') <= Math.floor(limit / 3) && rawExt !== clean) {
      ext = rawExt;
      stem = clean.slice(0, -rawExt.length);
    }
  }

  const extBytes = Buffer.byteLength(ext, 'utf8');
  const maxStemBytes = Math.max(1, limit - extBytes);
  let acc = '';
  let used = 0;
  for (const ch of stem) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > maxStemBytes) break;
    acc += ch;
    used += chBytes;
  }
  const finalStem = acc.replace(/[\s.]+$/g, '').trim() || fallback;
  const candidate = `${finalStem}${ext}`;
  if (Buffer.byteLength(candidate, 'utf8') <= limit) return candidate;
  return finalStem.slice(0, Math.min(finalStem.length, 32)) || fallback;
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

/**
 * 判断文件名是否为纯引流广告或高危垃圾文件：
 * - PURE_AD_SHORTCUT_EXTS (.url/.lnk/.scr/.hta) 永久硬拦截；
 * - SOFTWARE_PACKAGE_EXTS (.exe/.msi/.apk/.dmg/.bat/.cmd/.ps1/.vbs) 默认放行，
 *   仅在文件名命中广告/恶意诱饵正则（如 扫码进群.exe / 木马.exe）或显式传 allowExecutablePackages=false 时拦截。
 */
export function isCloudAdFileName(fileName, extraPatterns = [], options = {}) {
  const name = String(fileName || '').trim();
  if (!name) return false;
  const ext = path.extname(name).toLowerCase();
  if (PURE_AD_SHORTCUT_EXTS.has(ext)) return true;

  let extraList = [];
  let opts = options && typeof options === 'object' ? options : {};
  if (Array.isArray(extraPatterns)) {
    extraList = extraPatterns;
  } else if (extraPatterns && typeof extraPatterns === 'object') {
    opts = extraPatterns;
  }
  const allowExecutablePackages = opts.allowExecutablePackages !== false;
  if (SOFTWARE_PACKAGE_EXTS.has(ext) && !allowExecutablePackages) {
    return true;
  }

  const patterns = [...CLOUD_AD_NAME_PATTERNS];
  for (const raw of extraList) {
    if (raw instanceof RegExp) {
      patterns.push(raw);
    } else if (typeof raw === 'string' && raw.trim()) {
      const escaped = raw.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      patterns.push(new RegExp(escaped, 'i'));
    }
  }

  if (!patterns.some((re) => re.test(name))) return false;
  if (AD_TEXT_OR_IMAGE_EXTS.has(ext)) return true;
  if (SOFTWARE_PACKAGE_EXTS.has(ext)) return true;
  // 正经音视频、PDF/Office 文档、压缩包、设计工程文件严禁因含“引流/福利/资源”等业务词汇被误杀
  if (SAFE_CONTENT_EXTS.has(ext)) {
    const base = ext ? name.slice(0, -ext.length) : name;
    const stripped = cleanResourceTitle(base);
    return stripped === '未命名资料包';
  }
  const base = ext ? name.slice(0, -ext.length) : name;
  const stripped = cleanResourceTitle(base);
  return stripped === '未命名资料包' || patterns.some((re) => re.test(stripped));
}

/** 通过文件头 Magic Bytes 嗅探真实类型（默认放行合法软件安装包，传 allowExecutablePackages=false 时标记拦截） */
export function sniffMagicBytes(buf, { allowExecutablePackages = true } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { detected: 'empty', safeForPromo: false };
  }
  const allowExec = allowExecutablePackages !== false;
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) {
    return { detected: 'pe_executable', isExecutable: true, safeForPromo: allowExec, danger: !allowExec };
  }
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    return { detected: 'elf_executable', isExecutable: true, safeForPromo: allowExec, danger: !allowExec };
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

/** 云端文件有效时间戳最小合理下界（2015-01-01T00:00:00Z），防止 1 / 2026 / 1970 年异常值触发秒删 */
export const MIN_VALID_CLOUD_EPOCH_MS = Date.UTC(2015, 0, 1);

const STRICT_CLOUD_DATE_STR_RE =
  /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d{1,9})?(?:\s*(?:Z|UTC|GMT|[+-]\d{2}:?\d{2}))?)?$/i;
const RFC2822_CLOUD_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}:\d{2}(?:\s+(?:GMT|UTC|[+-]\d{4}))?$/i;

/**
 * 统一解析各网盘文件对象的修改/创建时间戳（毫秒）：
 * - 兼容 updated_at / mod_time / modified_time / mtime / server_mtime / local_mtime / created_at / created_time / ctime；
 * - 自动兼容秒级 Unix 时间戳 (<1e11)、毫秒级时间戳 (>=1e11)、纯数字字符串与严格 ISO/RFC2822 日期字符串；
 * - 负数串（"-1"）、垃圾串（"abc 1"）、极小正数（1 / "2026"）或低于 2015-01-01 下界的值一律返回 NaN（Fail-Closed）。
 */
export function parseCloudFileTimeMs(fileOrValue) {
  const normalizeEpochMs = (rawNum) => {
    if (!Number.isFinite(rawNum) || rawNum <= 0) return Number.NaN;
    const ms = rawNum < 1e11 ? Math.round(rawNum * 1000) : Math.round(rawNum);
    return ms >= MIN_VALID_CLOUD_EPOCH_MS ? ms : Number.NaN;
  };

  const parseSingle = (val) => {
    if (val === null || val === undefined || val === '' || typeof val === 'boolean') return Number.NaN;
    if (typeof val === 'number') {
      return normalizeEpochMs(val);
    }
    if (val instanceof Date) {
      const ms = val.getTime();
      return Number.isFinite(ms) && ms >= MIN_VALID_CLOUD_EPOCH_MS ? ms : Number.NaN;
    }
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed || trimmed === '0') return Number.NaN;
      if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        return normalizeEpochMs(num);
      }
      if (!STRICT_CLOUD_DATE_STR_RE.test(trimmed) && !RFC2822_CLOUD_DATE_RE.test(trimmed)) {
        return Number.NaN;
      }
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) && parsed >= MIN_VALID_CLOUD_EPOCH_MS ? parsed : Number.NaN;
    }
    return Number.NaN;
  };

  if (fileOrValue === null || fileOrValue === undefined) return Number.NaN;
  if (typeof fileOrValue !== 'object' || fileOrValue instanceof Date) {
    return parseSingle(fileOrValue);
  }

  const candidateFields = [
    'updated_at',
    'mod_time',
    'modified_time',
    'mtime',
    'server_mtime',
    'local_mtime',
    'update_time',
    'modify_time',
    'created_at',
    'created_time',
    'ctime',
    'create_time',
  ];
  for (const key of candidateFields) {
    if (!(key in fileOrValue)) continue;
    const ms = parseSingle(fileOrValue[key]);
    if (Number.isFinite(ms) && ms >= MIN_VALID_CLOUD_EPOCH_MS) return ms;
  }
  return Number.NaN;
}

/**
 * 云端临时文件过期判定（Fail-Closed 安全铁律）：
 * - 仅当 forceBridgeTmp=true（明确强删一次性跨盘过桥临时目录）时无条件放行删除；
 * - 其余任何巡检清理场景，只要时间戳缺失、低于合理下界或 NaN，一律返回 false 拒绝删除！
 */
export function shouldExpireCloudTempEntry(entry, cutoffMs, { forceBridgeTmp = false } = {}) {
  if (forceBridgeTmp === true) return true;
  const ts = parseCloudFileTimeMs(entry);
  if (!Number.isFinite(ts) || ts < MIN_VALID_CLOUD_EPOCH_MS) return false;
  if (!Number.isFinite(cutoffMs) || cutoffMs < MIN_VALID_CLOUD_EPOCH_MS) return false;
  return ts < cutoffMs;
}

function isDuplicateRenamedStem(actualStem, expectedStem) {
  if (actualStem.length < expectedStem.length) return false;
  if (actualStem.slice(0, expectedStem.length).toLowerCase() !== expectedStem.toLowerCase()) {
    return false;
  }
  const suffix = actualStem.slice(expectedStem.length);
  if (!suffix) return true;
  return /^(?:\s*[(（[]\d{1,4}[)）\]]|\s*[-_]\s*副本(?:\s*[(（]\d{1,4}[)）])?|_\d{1,14})$/i.test(suffix);
}

/**
 * 校验转存后目标目录新增条目是否属于本次源分享顶层文件（兼容 (1) / - 副本 / _时间戳 重名后缀）：
 * - 并发转存同一父目录时，严禁把兄弟任务刚落地的文件捞入本次 savedTopFids 导致误删或串链；
 * - expectedSourceNames 为空时 Fail-Closed 返回 false。
 */
export function doesCloudEntryMatchSourceNames(entryName, expectedSourceNames = []) {
  const actual = String(entryName || '').trim();
  if (!actual || !Array.isArray(expectedSourceNames) || expectedSourceNames.length === 0) {
    return false;
  }
  const actualLower = actual.toLowerCase();
  for (const rawExpected of expectedSourceNames) {
    const expected = String(rawExpected || '').trim();
    if (!expected) continue;
    if (actualLower === expected.toLowerCase()) return true;

    const ext = path.extname(expected);
    const extLower = ext.toLowerCase();
    const stem = ext ? expected.slice(0, -ext.length) : expected;
    if (!stem) continue;

    if (extLower) {
      if (!actualLower.endsWith(extLower)) continue;
      const actualStem = actual.slice(0, actual.length - ext.length);
      if (isDuplicateRenamedStem(actualStem, stem)) return true;
    } else if (isDuplicateRenamedStem(actual, stem)) {
      return true;
    }
  }
  return false;
}

/** 清洗并规范化迅雷右豹专属关键词目录名（去除斜杠与非法字符） */
export function sanitizeXunleiKeywordDir(raw = '') {
  return String(raw || '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\.\.+/g, '')
    .trim()
    .slice(0, 48);
}

/**
 * 构建对外发布建链区的云端目标路径：
 * - 迅雷配置了右豹专属关键词目录时：/<4字右豹目录>/<slug_or_jobId>（确保顶层即命中右豹关键词目录计费）；
 * - 其余全部网盘统一落入：/HeyangPan_Published/<YYYY-MM>/<slug_or_jobId>。
 */
export function buildPublishedCloudDir({
  provider = '',
  xunleiKeywordDir = '',
  jobId = '',
  slug = '',
  now = new Date(),
} = {}) {
  const pid = String(provider || '').trim().toLowerCase();
  const rawLeaf = String(slug || jobId || '').trim() || `pub_${Date.now().toString(36)}`;
  const safeLeaf = truncateNameByUtf8Bytes(rawLeaf, 96, { preserveExt: false, fallback: 'pub_item' });
  if (pid === 'xunlei') {
    const kwDir = sanitizeXunleiKeywordDir(xunleiKeywordDir);
    if (kwDir) {
      return `/${kwDir}/${safeLeaf}`;
    }
  }
  const d = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  return `/${PUBLISHED_CLOUD_ROOT}/${ym}/${safeLeaf}`;
}

/** 构建跨盘源端一次性临时过桥区路径：/HeyangPan_Bridge_Tmp/<jobId> */
export function buildBridgeTmpCloudDir(jobId = '') {
  const rawLeaf = String(jobId || '').trim() || `bridge_${Date.now().toString(36)}`;
  const safeLeaf = truncateNameByUtf8Bytes(rawLeaf, 96, { preserveExt: false, fallback: 'bridge_job' });
  return `/${BRIDGE_TMP_CLOUD_ROOT}/${safeLeaf}`;
}

/** 判断远程路径是否属于受保护的对外发布区（严禁临时空间巡检扫描或删除） */
export function isPublishedCloudPath(remotePath = '', { xunleiKeywordDirs = [] } = {}) {
  const norm = String(remotePath || '').trim().replace(/\\/g, '/');
  if (!norm || norm === '/') return true;
  const segments = norm.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  const topLower = segments[0].toLowerCase();
  if (
    topLower === PUBLISHED_CLOUD_ROOT.toLowerCase() ||
    topLower === 'heyangpan_archive' ||
    topLower === 'heyangpan_bridge'
  ) {
    return true;
  }
  for (const kw of xunleiKeywordDirs || []) {
    const clean = sanitizeXunleiKeywordDir(kw).toLowerCase();
    if (clean && topLower === clean) return true;
  }
  return false;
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

/** 计算本地文件大小与 MD5 / SHA1 / SHA256 */
export async function computeFileHashes(localPath) {
  const stat = fs.statSync(localPath);
  if (!stat.isFile()) {
    throw new Error(`目标路径不是普通文件: ${localPath}`);
  }
  const md5Hash = crypto.createHash('md5');
  const sha1Hash = crypto.createHash('sha1');
  const sha256Hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(localPath);
    stream.on('data', (chunk) => {
      md5Hash.update(chunk);
      sha1Hash.update(chunk);
      sha256Hash.update(chunk);
    });
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return {
    size: stat.size,
    md5: md5Hash.digest('hex'),
    sha1: sha1Hash.digest('hex'),
    sha256: sha256Hash.digest('hex'),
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

/** 提取 Set-Cookie 数组或响应中的 name=value 键值对（自动过滤 deleted/空值） */
export function extractSetCookiePairs(resOrList) {
  const list = Array.isArray(resOrList) ? resOrList : readSetCookies(resOrList);
  const out = {};
  for (const line of list) {
    const first = String(line || '').split(';')[0];
    const idx = first.indexOf('=');
    if (idx <= 0) continue;
    const k = first.slice(0, idx).trim();
    const v = first.slice(idx + 1).trim();
    if (k && v && v.toLowerCase() !== 'deleted') out[k] = v;
  }
  return out;
}

/** 从 headers 对象中按大小写不敏感读取并标准化保留键 */
function cloneHeadersCaseInsensitive(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null && String(v) !== '') {
      out[k] = String(v);
    }
  }
  return out;
}

function getHeaderCI(headers, name) {
  const target = String(name || '').toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) {
    if (String(k).toLowerCase() === target) return String(v || '');
  }
  return '';
}

function setHeaderCI(headers, name, value) {
  const target = String(name || '').toLowerCase();
  for (const k of Object.keys(headers)) {
    if (String(k).toLowerCase() === target) {
      delete headers[k];
    }
  }
  if (value !== undefined && value !== null && String(value) !== '') {
    headers[name] = String(value);
  }
}

function getRegistrableRootDomain(hostname = '') {
  const h = String(hostname || '').trim().toLowerCase();
  if (!h) return '';
  if (h === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(h)) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return h;
  return parts.slice(-2).join('.');
}

const TRUSTED_NETDISK_REDIRECT_GROUPS = [
  new Set(['quark.cn', 'uc.cn', 'ucweb.com', 'alicdn.com']),
  new Set(['baidu.com', 'baidupcs.com', 'bdstatic.com']),
  new Set(['alipan.com', 'aliyundrive.com', 'aliyuncs.com']),
  new Set(['xunlei.com', 'sandai.net']),
  new Set(['139.com', 'chinamobile.com', 'mcloud.139.com']),
];

function shouldKeepAuthHeadersOnRedirect(fromUrl, toUrl) {
  try {
    const a = new URL(fromUrl);
    const b = new URL(toUrl);
    const rootA = getRegistrableRootDomain(a.hostname);
    const rootB = getRegistrableRootDomain(b.hostname);
    if (!rootA || !rootB) return false;
    if (rootA === rootB) return true;
    for (const grp of TRUSTED_NETDISK_REDIRECT_GROUPS) {
      if (grp.has(rootA) && grp.has(rootB)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * 手动接管 301/302/303/307/308 重定向的通用直链拉取器：
 * - 彻底解决 Node 原生 fetch 在跨子域重定向（如 pan.quark.cn → dl-pc.quark.cn、d.pcs.baidu.com → *.baidupcs.com）
 *   自动剥离 Cookie / Referer / User-Agent 触发 HTTP 412 / HTTP 403 的顽疾；
 * - 每一跳自动合并响应返回的 Set-Cookie（如夸克临时下载签名 __puus），并及时释放中间跳响应体防连接泄漏。
 */
export async function fetchWithManualRedirects(
  url,
  {
    method = 'GET',
    headers = {},
    httpClient = defaultHttpClient,
    timeoutMs = 300000,
    signal = null,
    maxRedirects = 8,
    preserveHeadersOnRedirect = true,
  } = {}
) {
  let currentUrl = String(url || '').trim();
  const reqHeaders = cloneHeadersCaseInsensitive(headers);
  let currentCookie = getHeaderCI(reqHeaders, 'cookie');
  let curMethod = String(method || 'GET').toUpperCase();
  const visited = new Set();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (currentCookie) setHeaderCI(reqHeaders, 'Cookie', currentCookie);
    const raw = await httpClient(currentUrl, {
      method: curMethod,
      headers: { ...reqHeaders },
      redirect: 'manual',
      timeoutMs,
      signal: signal || undefined,
    });
    if (!raw || typeof raw !== 'object') {
      return { raw, finalUrl: currentUrl, hops: hop, cookie: currentCookie };
    }
    const setPairs = extractSetCookiePairs(raw);
    if (Object.keys(setPairs).length > 0) {
      currentCookie = mergeCookieString(currentCookie, setPairs);
    }

    const status = Number(raw.status ?? (raw.ok ? 200 : 500));
    const location = readHeader(raw, 'location').trim();
    if ([301, 302, 303, 307, 308].includes(status) && location && hop < maxRedirects) {
      let nextUrl = '';
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        return { raw, finalUrl: currentUrl, hops: hop, cookie: currentCookie };
      }
      if (!/^https?:\/\//i.test(nextUrl) || visited.has(nextUrl)) {
        return { raw, finalUrl: currentUrl, hops: hop, cookie: currentCookie };
      }
      // 释放中间跳转响应流，防止连接挂起
      if (raw.body && typeof raw.body.cancel === 'function') {
        await raw.body.cancel().catch(() => {});
      }
      visited.add(currentUrl);
      const keepAuth = preserveHeadersOnRedirect && shouldKeepAuthHeadersOnRedirect(currentUrl, nextUrl);
      if (!keepAuth) {
        // 跳转到非关联外域时主动清理 Cookie，避免凭据外泄
        currentCookie = '';
        for (const k of Object.keys(reqHeaders)) {
          if (k.toLowerCase() === 'cookie' || k.toLowerCase() === 'authorization') {
            delete reqHeaders[k];
          }
        }
      }
      if (status === 303 && curMethod !== 'HEAD') {
        curMethod = 'GET';
      }
      currentUrl = nextUrl;
      continue;
    }

    return { raw, finalUrl: currentUrl, hops: hop, cookie: currentCookie };
  }

  throw new Error(`直链重定向次数超过上限 (${maxRedirects})`);
}

/**
 * 通用流式直链下载器（纯 Node >=22.13 原生 fetch + fs.createWriteStream，零第三方依赖）：
 * - 内部走 fetchWithManualRedirects 手动接管 301/302/307/308 重定向，完整保留 Cookie/Referer/UA 并合并 Set-Cookie；
 * - 支持真实 ReadableStream、Node stream 及单测 Mock Response；
 * - 实时回调 { downloadedBytes, totalBytes, percent, speedBps }；
 * - 下载失败或取消时自动清理半成品文件。
 */
export async function streamDownloadToLocal({
  url,
  localPath,
  headers = {},
  httpClient = defaultHttpClient,
  timeoutMs = 300000,
  onProgress = null,
  signal = null,
  provider = 'unknown',
} = {}) {
  const targetUrl = String(url || '').trim();
  const destPath = String(localPath || '').trim();
  if (!targetUrl || !destPath) {
    return { ok: false, code: 'BAD_REQUEST', provider, message: '下载链接与本地目标路径均不能为空' };
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const startedAt = Date.now();
  let lastReportAt = 0;
  let downloadedBytes = 0;
  let totalBytes = 0;

  const emitProgress = (force = false) => {
    if (typeof onProgress !== 'function') return;
    const now = Date.now();
    if (!force && now - lastReportAt < 180) return;
    lastReportAt = now;
    const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
    const speedBps = Math.round(downloadedBytes / elapsedSec);
    const percent =
      totalBytes > 0
        ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
        : force
          ? 100
          : 0;
    onProgress({ downloadedBytes, totalBytes, percent, speedBps, bytesPerSec: speedBps });
  };

  const cleanupPartial = () => {
    try {
      if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
    } catch {
      // ignore cleanup error
    }
  };

  try {
    const reqHeaders = cloneHeadersCaseInsensitive(headers);
    if (!getHeaderCI(reqHeaders, 'user-agent')) {
      setHeaderCI(reqHeaders, 'User-Agent', DEFAULT_BROWSER_UA);
    }
    const { raw } = await fetchWithManualRedirects(targetUrl, {
      method: 'GET',
      headers: reqHeaders,
      httpClient,
      timeoutMs: Math.max(5000, Number(timeoutMs || 300000)),
      signal: signal || undefined,
    });

    if (!raw || typeof raw !== 'object') {
      return { ok: false, code: 'DOWNLOAD_EMPTY_RESPONSE', provider, message: '下载直链未返回有效响应' };
    }
    const status = Number(raw.status ?? (raw.ok ? 200 : 500));
    const isOk = typeof raw.ok === 'boolean' ? raw.ok : status >= 200 && status < 300;
    if (!isOk) {
      return {
        ok: false,
        code: status === 401 || status === 403 ? 'AUTH_EXPIRED' : status === 429 ? 'RATE_LIMITED' : 'DOWNLOAD_HTTP_ERROR',
        provider,
        http_status: status,
        message: `文件直链下载失败 HTTP ${status}`,
      };
    }

    const clHeader = readHeader(raw, 'content-length');
    totalBytes = Math.max(0, Number(clHeader || 0));

    // 路径 1：Web ReadableStream (Node 原生 fetch)
    if (raw.body && typeof raw.body.getReader === 'function') {
      const reader = raw.body.getReader();
      const ws = fs.createWriteStream(destPath);
      await new Promise((resolve, reject) => {
        ws.on('error', reject);
        (async () => {
          try {
            while (true) {
              if (signal?.aborted) {
                await reader.cancel().catch(() => {});
                throw new Error('下载任务已取消');
              }
              const { done, value } = await reader.read();
              if (done) break;
              const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
              downloadedBytes += buf.length;
              if (!ws.write(buf)) {
                await new Promise((r) => ws.once('drain', r));
              }
              emitProgress(false);
            }
            ws.end(() => resolve());
          } catch (err) {
            ws.destroy();
            reject(err);
          }
        })();
      });
    } else if (raw.body && typeof raw.body[Symbol.asyncIterator] === 'function') {
      // 路径 2：Node Readable AsyncIterable
      const ws = fs.createWriteStream(destPath);
      await new Promise((resolve, reject) => {
        ws.on('error', reject);
        (async () => {
          try {
            for await (const chunk of raw.body) {
              if (signal?.aborted) throw new Error('下载任务已取消');
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              downloadedBytes += buf.length;
              if (!ws.write(buf)) {
                await new Promise((r) => ws.once('drain', r));
              }
              emitProgress(false);
            }
            ws.end(() => resolve());
          } catch (err) {
            ws.destroy();
            reject(err);
          }
        })();
      });
    } else {
      // 路径 3：Mock Response (arrayBuffer / buffer / text / data)
      let buf;
      if (typeof raw.arrayBuffer === 'function') {
        buf = Buffer.from(await raw.arrayBuffer());
      } else if (Buffer.isBuffer(raw.body)) {
        buf = raw.body;
      } else if (typeof raw.text === 'function') {
        buf = Buffer.from(await raw.text(), 'utf8');
      } else if (Buffer.isBuffer(raw.data)) {
        buf = raw.data;
      } else {
        buf = Buffer.from(String(raw.data ?? ''), 'utf8');
      }
      fs.writeFileSync(destPath, buf);
      downloadedBytes = buf.length;
      if (!totalBytes) totalBytes = buf.length;
    }

    if (!totalBytes) totalBytes = downloadedBytes;
    emitProgress(true);
    const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
    return {
      ok: true,
      code: 'OK',
      provider,
      localPath: destPath,
      size: downloadedBytes,
      speedBps: Math.round(downloadedBytes / elapsedSec),
    };
  } catch (err) {
    cleanupPartial();
    return {
      ok: false,
      code: signal?.aborted ? 'CANCELLED' : 'DOWNLOAD_STREAM_ERROR',
      provider,
      message: sanitizeDiagnosticMessage(err?.message || err || '流式下载失败'),
    };
  }
}

/**
 * Pass 1 纯内存流式哈希计算器（本地硬盘写入 0 B，峰值内存恒定 < 16 MB）：
 * 边读源网盘直链流边同步计算整文件 MD5、SHA1 及每 4MB block_md5 列表，
 * 供目标网盘优先尝试跨盘秒传（zero_disk_instant）或随后走纯内存滑动分片直传（zero_disk_stream）。
 */
export async function streamComputeSourceHashes({
  url,
  headers = {},
  httpClient = defaultHttpClient,
  blockSize = 4 * 1024 * 1024,
  timeoutMs = 300000,
  onProgress = null,
  signal = null,
  provider = 'unknown',
} = {}) {
  const safeUrl = String(url || '').trim();
  if (!safeUrl) {
    return { ok: false, code: 'DOWNLOAD_URL_MISSING', provider, message: '源盘直链为空，无法执行纯内存流式哈希' };
  }
  const blkSize = Math.max(64 * 1024, Number(blockSize || 4 * 1024 * 1024));
  const startedAt = Date.now();

  try {
    const reqHeaders = cloneHeadersCaseInsensitive(headers);
    if (!getHeaderCI(reqHeaders, 'user-agent')) {
      setHeaderCI(reqHeaders, 'User-Agent', DEFAULT_BROWSER_UA);
    }
    const { raw, finalUrl, cookie } = await fetchWithManualRedirects(safeUrl, {
      method: 'GET',
      headers: reqHeaders,
      httpClient,
      timeoutMs: Math.max(15000, Number(timeoutMs || 300000)),
      signal: signal || undefined,
    });
    const status = Number(raw?.status ?? (raw?.ok ? 200 : 500));
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        code: status === 401 || status === 403 ? 'AUTH_EXPIRED' : 'STREAM_HASH_HTTP_ERROR',
        provider,
        http_status: status,
        message: `源盘直链读取失败 HTTP ${status}`,
      };
    }

    const getHdr = (name) => {
      const h = raw?.headers;
      if (!h) return '';
      if (typeof h.get === 'function') return String(h.get(name) || '');
      const low = name.toLowerCase();
      for (const [k, v] of Object.entries(h)) {
        if (String(k).toLowerCase() === low) return String(v ?? '');
      }
      return '';
    };

    const totalHeader = Number(getHdr('content-length') || 0);
    const acceptRanges = /bytes/i.test(getHdr('accept-ranges'));

    const fullMd5 = crypto.createHash('md5');
    const fullSha1 = crypto.createHash('sha1');
    const fullSha256 = crypto.createHash('sha256');
    const blockMd5List = [];
    let curBlockHash = crypto.createHash('md5');
    let curBlockBytes = 0;
    let totalBytes = 0;
    let lastReportAt = 0;

    const feedBuffer = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      fullMd5.update(buf);
      fullSha1.update(buf);
      fullSha256.update(buf);
      totalBytes += buf.length;

      let pos = 0;
      while (pos < buf.length) {
        const take = Math.min(buf.length - pos, blkSize - curBlockBytes);
        curBlockHash.update(pos === 0 && take === buf.length ? buf : buf.subarray(pos, pos + take));
        curBlockBytes += take;
        pos += take;
        if (curBlockBytes >= blkSize) {
          blockMd5List.push(curBlockHash.digest('hex'));
          curBlockHash = crypto.createHash('md5');
          curBlockBytes = 0;
        }
      }

      const now = Date.now();
      if (typeof onProgress === 'function' && (now - lastReportAt >= 200 || (totalHeader > 0 && totalBytes >= totalHeader))) {
        lastReportAt = now;
        const elapsed = Math.max(0.05, (now - startedAt) / 1000);
        onProgress({
          phase: 'hashing',
          hashedBytes: totalBytes,
          totalBytes: totalHeader || totalBytes,
          percent: totalHeader > 0 ? Math.min(100, Math.round((totalBytes / totalHeader) * 100)) : 50,
          speedBps: Math.round(totalBytes / elapsed),
        });
      }
    };

    if (raw?.body && typeof raw.body.getReader === 'function') {
      const reader = raw.body.getReader();
      try {
        while (true) {
          if (signal?.aborted) throw new Error('任务已取消');
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) feedBuffer(value);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    } else if (raw?.body && typeof raw.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of raw.body) {
        if (signal?.aborted) throw new Error('任务已取消');
        if (chunk) feedBuffer(chunk);
      }
    } else {
      let buf;
      if (typeof raw?.arrayBuffer === 'function') buf = Buffer.from(await raw.arrayBuffer());
      else if (Buffer.isBuffer(raw?.body)) buf = raw.body;
      else if (typeof raw?.text === 'function') buf = Buffer.from(await raw.text(), 'utf8');
      else if (Buffer.isBuffer(raw?.data)) buf = raw.data;
      else buf = Buffer.from(String(raw?.data ?? ''), 'utf8');
      feedBuffer(buf);
    }

    if (curBlockBytes > 0 || blockMd5List.length === 0) {
      blockMd5List.push(curBlockHash.digest('hex'));
    }

    const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000);
    return {
      ok: true,
      code: 'OK',
      provider,
      size: totalBytes,
      md5: fullMd5.digest('hex'),
      sha1: fullSha1.digest('hex'),
      sha256: fullSha256.digest('hex'),
      blockMd5List,
      acceptRanges,
      finalUrl: finalUrl || safeUrl,
      ...(cookie ? { resolvedCookie: cookie } : {}),
      speedBps: Math.round(totalBytes / elapsed),
      localDiskPeakBytes: 0,
    };
  } catch (err) {
    return {
      ok: false,
      code: signal?.aborted ? 'CANCELLED' : 'STREAM_HASH_ERROR',
      provider,
      message: sanitizeDiagnosticMessage(err?.message || err || '纯内存流式哈希计算失败'),
    };
  }
}

/**
 * Pass 2 纯内存滑动分片读取器（本地硬盘写入 0 B，RAM 恒定仅占单个分片 4MB~16MB）：
 * - 优先使用 HTTP Range (`bytes=start-end`) 精准按分片拉取（支持直链过期时调用 getFreshUrl 自动续签）；
 * - 若源 CDN 忽略 Range 返回 200 整文件流，原地自动切入单连接顺序流式切片器，零重复下载、零落盘！
 */
export function createRemoteChunkReader({
  initialUrl = '',
  headers = {},
  getFreshUrl = null,
  totalSize = 0,
  httpClient = defaultHttpClient,
  timeoutMs = 120000,
  signal = null,
} = {}) {
  let currentUrl = String(initialUrl || '').trim();
  let currentHeaders = { ...headers };
  let mode = 'range'; // 'range' | 'sequential'
  let seqReader = null;
  let seqPending = [];
  let seqPendingLen = 0;
  let seqCursor = 0;
  let seqEof = false;

  const closeSeq = async () => {
    if (seqReader) {
      try {
        await seqReader.cancel();
      } catch {
        // ignore
      }
      try {
        seqReader.releaseLock();
      } catch {
        // ignore
      }
      seqReader = null;
    }
    seqPending = [];
    seqPendingLen = 0;
  };

  const attachSequentialBody = (raw) => {
    mode = 'sequential';
    seqCursor = 0;
    seqPending = [];
    seqPendingLen = 0;
    seqEof = false;
    if (raw?.body && typeof raw.body.getReader === 'function') {
      seqReader = raw.body.getReader();
      return;
    }
    if (raw?.body && typeof raw.body[Symbol.asyncIterator] === 'function') {
      const iter = raw.body[Symbol.asyncIterator]();
      seqReader = {
        read: async () => iter.next(),
        cancel: async () => (typeof iter.return === 'function' ? iter.return() : undefined),
        releaseLock: () => {},
      };
      return;
    }
    // 兼容 Mock 响应（arrayBuffer/Buffer/text）
    seqReader = {
      _done: false,
      read: async () => {
        if (seqReader._done) return { done: true, value: undefined };
        seqReader._done = true;
        let buf;
        if (typeof raw?.arrayBuffer === 'function') buf = Buffer.from(await raw.arrayBuffer());
        else if (Buffer.isBuffer(raw?.body)) buf = raw.body;
        else if (typeof raw?.text === 'function') buf = Buffer.from(await raw.text(), 'utf8');
        else if (Buffer.isBuffer(raw?.data)) buf = raw.data;
        else buf = Buffer.from(String(raw?.data ?? ''), 'utf8');
        return { done: false, value: buf };
      },
      cancel: async () => {},
      releaseLock: () => {},
    };
  };

  const popSequentialBytes = async (count) => {
    while (seqPendingLen < count && !seqEof) {
      if (signal?.aborted) throw new Error('任务已取消');
      if (!seqReader) {
        const { raw } = await fetchWithManualRedirects(currentUrl, {
          method: 'GET',
          headers: currentHeaders,
          httpClient,
          timeoutMs: Math.max(30000, timeoutMs),
          signal: signal || undefined,
        });
        const status = Number(raw?.status ?? (raw?.ok ? 200 : 500));
        if (status < 200 || status >= 300) {
          throw new Error(`源盘顺序流式读取失败 HTTP ${status}`);
        }
        attachSequentialBody(raw);
      }
      const { done, value } = await seqReader.read();
      if (done) {
        seqEof = true;
        break;
      }
      if (value && value.byteLength > 0) {
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        seqPending.push(buf);
        seqPendingLen += buf.length;
      }
    }

    const toTake = Math.min(count, seqPendingLen);
    if (toTake === 0) return Buffer.alloc(0);

    const out = Buffer.allocUnsafe(toTake);
    let written = 0;
    while (written < toTake && seqPending.length > 0) {
      const head = seqPending[0];
      const need = toTake - written;
      if (head.length <= need) {
        head.copy(out, written);
        written += head.length;
        seqPending.shift();
      } else {
        head.copy(out, written, 0, need);
        seqPending[0] = head.subarray(need);
        written += need;
      }
    }
    seqPendingLen -= toTake;
    seqCursor += toTake;
    return out;
  };

  const readWholeResponseBuffer = async (raw) => {
    if (raw?.body && typeof raw.body.getReader === 'function') {
      const chunks = [];
      const reader = raw.body.getReader();
      try {
        while (true) {
          if (signal?.aborted) throw new Error('任务已取消');
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value));
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      return Buffer.concat(chunks);
    }
    if (raw?.body && typeof raw.body[Symbol.asyncIterator] === 'function') {
      const chunks = [];
      for await (const c of raw.body) {
        if (signal?.aborted) throw new Error('任务已取消');
        if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      return Buffer.concat(chunks);
    }
    if (typeof raw?.arrayBuffer === 'function') return Buffer.from(await raw.arrayBuffer());
    if (Buffer.isBuffer(raw?.body)) return raw.body;
    if (typeof raw?.text === 'function') return Buffer.from(await raw.text(), 'utf8');
    if (Buffer.isBuffer(raw?.data)) return raw.data;
    return Buffer.from(String(raw?.data ?? ''), 'utf8');
  };

  const readChunk = async (offset, length) => {
    const start = Math.max(0, Number(offset || 0));
    const len = Math.max(0, Number(length || 0));
    if (len === 0) return Buffer.alloc(0);

    if (mode === 'sequential') {
      if (start < seqCursor) {
        await closeSeq();
        seqCursor = 0;
      }
      if (start > seqCursor) {
        await popSequentialBytes(start - seqCursor);
      }
      return popSequentialBytes(len);
    }

    const end = totalSize > 0 ? Math.min(totalSize - 1, start + len - 1) : start + len - 1;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) throw new Error('任务已取消');
      if (!currentUrl && typeof getFreshUrl === 'function') {
        const fresh = await getFreshUrl();
        if (fresh?.ok && fresh.download_url) {
          currentUrl = fresh.download_url;
          currentHeaders = { ...(fresh.headers || currentHeaders) };
        }
      }

      const { raw } = await fetchWithManualRedirects(currentUrl, {
        method: 'GET',
        headers: {
          ...currentHeaders,
          Range: `bytes=${start}-${end}`,
        },
        httpClient,
        timeoutMs: Math.max(30000, timeoutMs),
        signal: signal || undefined,
      });
      const status = Number(raw?.status ?? (raw?.ok ? 200 : 500));

      if (status === 206) {
        const buf = await readWholeResponseBuffer(raw);
        return buf.length > len ? buf.subarray(0, len) : buf;
      }

      // 若源 CDN 忽略 Range 返回 200 整文件流：
      // - 当全文件恰好 <= len 且 start === 0 时直接返回；
      // - 否则无缝原地切换为单连接顺序流式切片器，零丢弃、零落盘！
      if (status === 200) {
        if (start === 0 && totalSize > 0 && totalSize <= len) {
          const buf = await readWholeResponseBuffer(raw);
          return buf.length > len ? buf.subarray(0, len) : buf;
        }
        attachSequentialBody(raw);
        if (start > 0) await popSequentialBytes(start);
        return popSequentialBytes(len);
      }

      if ((status === 401 || status === 403 || status === 410 || status === 412) && attempt === 0 && typeof getFreshUrl === 'function') {
        const fresh = await getFreshUrl();
        if (fresh?.ok && fresh.download_url) {
          currentUrl = fresh.download_url;
          currentHeaders = { ...(fresh.headers || currentHeaders) };
          continue;
        }
      }

      throw new Error(`源盘纯内存分片拉取失败 HTTP ${status} (bytes=${start}-${end})`);
    }
    throw new Error('源盘纯内存分片拉取重试耗尽');
  };

  return {
    readChunk,
    close: closeSeq,
    getMode: () => mode,
  };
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
      downloadDirect: false,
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
