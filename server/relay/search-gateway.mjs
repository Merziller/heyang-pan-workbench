/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【多源并发搜索聚合网关 (server/relay/search-gateway.mjs)】
 * 1. 绝不在代码中硬编码任何第三方搜盘站点 URL，全部搜索源由用户显式配置；
 * 2. 支持 4 类标准源：
 *    - pan_relay: 兼容 Pan-Relay /api/v1/search、/api/v1/search/stream 及网页表单回退
 *    - pansou_json: 兼容 PanSou JSON 接口
 *    - custom_json: 简易点路径/JMESPath 字段提取
 *    - local_manifest: 本地 JSON 清单文件检索
 * 3. 内置商用合规守门员（记录 filteredOutCount）、结果去重、品类识别与可选批量免登录测活。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';
import { buildCredentialHint } from '../cloud/vault.mjs';
import { DEFAULT_BROWSER_UA, defaultHttpClient, readHeader, readHttpResponse, trimTrailingSlash } from '../cloud/base.mjs';
import {
  batchProbeShareLinks,
  detectNetdiskProvider,
  extractLinksFromText,
  formatShareBytesHuman,
  normalizeShareTimestamp,
  parseShareUrlMultiDisk,
  sanitizeExtractedShareUrl,
} from '../cloud/link-checker.mjs';
import { filterCompliantItems } from './compliance-filter.mjs';

export const VALID_SOURCE_TYPES = Object.freeze([
  'pan_relay',
  'pansou_json',
  'custom_json',
  'custom_html',
  'local_manifest',
  'telegram_channels',
]);

export const VALID_CUSTOM_CHARSETS = Object.freeze(['auto', 'utf-8', 'gbk']);
export const VALID_CUSTOM_QUERY_ENCODINGS = Object.freeze(['auto', 'utf-8', 'gbk', 'asp_escape']);

const COMMON_SEARCH_QUERY_PARAMS = Object.freeze([
  'keyword',
  'keywords',
  'kw',
  'q',
  'query',
  's',
  'wd',
  'word',
  'key',
  'search',
  'searchword',
  'searchkey',
  'k',
  'title',
  'name',
  'text',
]);

const GENERIC_LINK_LABELS_RE =
  /^(?:请?点击(?:下面|下方|这里|此处|按钮)?(?:连[接结]|链接|地址|网盘)?(?:下载|查看|访问|进入|获取|打开|保存)?|点此(?:下面|下方)?(?:连[接结]|链接|地址)?(?:下载|访问|获取|查看|打开)?|立即(?:下载|获取|查看|访问|转存|保存)|安全下载\w*|高速下载\w*|普通下载\w*|免费下载\w*|本地下载\w*|备用(?:下载|链接|地址|线路)\w*|线路\s*\d+|下载(?:地址|链接|连[接结]|通道|线路|资源|文件)?\s*\d*|网盘(?:链接|连[接结]|地址|下载|提取)|(?:夸克|百度|UC|迅雷|阿里|移动|123|蓝奏|天翼|115)?(?:网盘|云盘)?(?:链接|连[接结]|地址|下载|分享|提取)?|资源(?:链接|连[接结]|地址|下载)|提取(?:链接|连[接结]|地址)|夸克网盘|百度网盘|UC网盘|迅雷云盘|阿里云盘|移动云盘|123云盘|蓝奏云|天翼云盘|链接|连[接结]|地址|下载|打开|查看|进入|直达)[:：\s\-—·!！。.]*$/i;

const FOLLOW_UP_DOWNLOAD_TEXT_RE =
  /(?:立即下载|点击下载|安全下载|高速下载|网盘下载|普通下载|免费下载|本地下载|点此下载|进入下载|查看下载|下载资源|下载地址|获取(?:链接|地址|资源)|网盘地址|提取链接|download)/i;

const FOLLOW_UP_DOWNLOAD_URL_RE =
  /(?:^|[/_.-])(?:down|download|downfile|softdown|filedown|geturl|getlink|getdown|dl|go|jump|redirect|out|link)(?:[._/?=-]|\d|$)/i;

const FOLLOW_UP_EXCLUDE_TEXT_RE =
  /(?:开通|充值|购买|代理|客服|咨询|联系|版权|声明|注册|登录|登入|首页|返回|查看更多|查看所有|上一|下一|广告|推广|免责|投诉|举报|失效|报错|告诉我们)/i;

const WAF_RATE_LIMIT_STRONG_RE =
  /(?:您的请求过于频繁|已被网站管理员设置拦截|请登录安全狗|网站安全狗|厦门服云信息科技|触发[^\n]{0,12}CC[^\n]{0,12}防护|CC攻击拦截|宝塔防火墙[^\n]{0,20}拦截|Attention Required!\s*\|\s*Cloudflare|Just a moment\.\.\.)/i;

const WAF_RATE_LIMIT_SHORT_RE =
  /(?:访问过于频繁|请求过于频繁|操作过于频繁|频率过快|IP已被(?:暂时)?限制|Too Many Requests)/i;

const SITE_TRANSIENT_ERROR_RE =
  /(?:数据库连接出错|conn\.asp|ODBC\s*Driver|Microsoft\s+JET\s+Database|SQL\s*Server\s*(?:不存在|拒绝)|502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout|网站(?:正在)?维护|系统(?:正在)?维护|服务器(?:正在)?维护|系统升级中|站点暂停访问)/i;

/**
 * 专门识别网站安全狗 / 宝塔 WAF / Cloudflare / HTTP 429 等 CC 频控拦截页，
 * 一旦命中立即全局急停熔断，绝不再补发后续请求加长封禁倒计时。
 */
export function detectWafRateLimitError(html = '', status = 0) {
  if (Number(status) === 429) {
    return '目标站点返回 HTTP 429 请求过于频繁，已立即急停保护 IP，请等待 10~30 分钟后再试';
  }
  const raw = String(html || '');
  if (!raw) return '';
  const plain = stripHtmlTags(raw).slice(0, 3000);
  if (!plain) return '';
  // 若页面本身已出现真实网盘分享链接，说明是正常内容页而非拦截页
  if (extractLinksFromText(raw.slice(0, 8000)).length > 0) return '';
  if (WAF_RATE_LIMIT_STRONG_RE.test(plain) && plain.length <= 2400) {
    return '触发目标站防火墙频控保护（如安全狗 CC 拦截：您的请求过于频繁），已立即急停保护 IP，请暂停访问等待 10~30 分钟自动恢复';
  }
  if (plain.length <= 800 && WAF_RATE_LIMIT_SHORT_RE.test(plain)) {
    return `触发目标站请求频控限制：${plain.slice(0, 100)}（已急停保护 IP，请稍后再试）`;
  }
  return '';
}

/**
 * 双编码安全识别 WAF 拦截页（兼顾 GBK 老站 + UTF-8 安全狗/宝塔/Cloudflare 防火墙插页，防止强制 GBK 解码漏判 UTF-8 拦截页）
 */
function detectWafFromBuffer(buffer, contentType, primaryDecodedText, status = 0) {
  const err1 = detectWafRateLimitError(primaryDecodedText, status);
  if (err1) return err1;
  if (buffer && buffer.length > 0 && buffer.length <= 250000) {
    const autoText = decodeHtmlBuffer(buffer, contentType, 'auto').text;
    if (autoText && autoText !== primaryDecodedText) {
      const err2 = detectWafRateLimitError(autoText, status);
      if (err2) return err2;
    }
    const utf8Text = Buffer.from(buffer).toString('utf8');
    if (utf8Text && utf8Text !== primaryDecodedText && utf8Text !== autoText) {
      const err3 = detectWafRateLimitError(utf8Text, status);
      if (err3) return err3;
    }
  }
  return '';
}

/** 从搜索列表页中提取总条数提示（如“总数：101”、“共找到约101条”） */
export function extractTotalCountHint(html = '') {
  const plain = stripHtmlTags(String(html || '').slice(0, 25000));
  if (!plain) return 0;
  const patterns = [
    /共找到约?\s*(\d{1,6})\s*条/i,
    /总数[：:\s]*(\d{1,6})\b/i,
    /找到相关(?:结果|资源|记录)约?\s*(\d{1,6})/i,
    /共\s*(\d{1,6})\s*(?:条|个|项)(?:结果|记录|资源|数据)/i,
  ];
  for (const re of patterns) {
    const m = plain.match(re);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return 0;
}

/** 判断目标 URL 是否为非本机公网地址（公网站点执行温和护号节流，本机 127.0.0.1 测试不额外拖慢） */
function isPublicThrottleTarget(rawUrl = '') {
  try {
    const host = new URL(String(rawUrl || '')).hostname.toLowerCase();
    return host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]';
  } catch {
    return false;
  }
}

/** 检测目标站点自身返回的短错误页 / 数据库维护页 / 防火墙拦截页，避免静默显示 0 条空白结果 */
export function detectSiteTransientError(html = '', status = 0) {
  const wafErr = detectWafRateLimitError(html, status);
  if (wafErr) return wafErr;
  const plain = stripHtmlTags(String(html || ''));
  if (!plain || plain.length > 800) return '';
  if (SITE_TRANSIENT_ERROR_RE.test(plain)) {
    return plain.slice(0, 120);
  }
  return '';
}

const DETAIL_EXCLUDE_URL_RE =
  /(?:^|\/)(?:login|signin|sign-in|register|signup|sign-up|logout|signout|auth|passport|user|member|account|profile|vip|pay|recharge|cart|order|about|contact|help|privacy|terms|sitemap|rss|feed|tag|tags|category|cat|search|index\.php\?m=user)(?:[/?#.]|$)|[?&](?:action|act|do|op|m)=(?:login|logout|register|user|member)|[?&](?:page|p|pn|paged)=\d+/i;

const DETAIL_EXCLUDE_EXT_RE =
  /\.(?:css|js|mjs|json|xml|ico|png|jpe?g|gif|webp|svg|bmp|woff2?|ttf|eot|otf|mp3|wav|flac|mp4|mkv|avi|mov|zip|rar|7z|tar|gz|pdf|exe|dmg|apk)(?:[?#]|$)/i;

const DETAIL_EXCLUDE_TEXT_RE =
  /^(?:首页|主页|返回首页|登录|注册|退出|注销|会员中心|个人中心|忘记密码|充值|开通VIP|上一页|下一页|首页|末页|尾页|返回|更多|全部|帮助|联系我们|关于我们|\d+)$/i;

const MULTI_PART_TLD_SET = new Set([
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'co.uk',
  'org.uk',
  'co.jp',
  'com.hk',
  'com.tw',
]);

let cachedUnicodeToGbkMap = null;

function getUnicodeToGbkMap() {
  if (cachedUnicodeToGbkMap) return cachedUnicodeToGbkMap;
  const map = new Map();
  const pairs = [];
  for (let b1 = 0x81; b1 <= 0xfe; b1 += 1) {
    for (let b2 = 0x40; b2 <= 0xfe; b2 += 1) {
      if (b2 === 0x7f) continue;
      pairs.push(b1, b2, 0x00);
    }
  }
  const decoder = new TextDecoder('gb18030');
  const decoded = decoder.decode(new Uint8Array(pairs)).split('\0');
  let idx = 0;
  for (let b1 = 0x81; b1 <= 0xfe; b1 += 1) {
    for (let b2 = 0x40; b2 <= 0xfe; b2 += 1) {
      if (b2 === 0x7f) continue;
      const ch = decoded[idx++] || '';
      if (ch && ch !== '\uFFFD' && !map.has(ch)) {
        map.set(ch, [b1, b2]);
      }
    }
  }
  cachedUnicodeToGbkMap = map;
  return map;
}

export function normalizeCustomCharset(raw = 'auto') {
  const s = String(raw || 'auto').trim().toLowerCase();
  if (s === 'gbk' || s === 'gb2312' || s === 'gb18030' || s === 'cp936' || s === 'x-gbk') return 'gbk';
  if (s === 'utf-8' || s === 'utf8') return 'utf-8';
  return 'auto';
}

export function normalizeCustomQueryEncoding(raw = 'auto') {
  const s = String(raw || 'auto').trim().toLowerCase();
  if (s === 'asp_escape' || s === 'asp_unicode' || s === 'escape' || s === 'unicode_escape' || s === '%u') return 'asp_escape';
  if (s === 'gbk' || s === 'gb2312' || s === 'gb18030' || s === 'cp936') return 'gbk';
  if (s === 'utf-8' || s === 'utf8') return 'utf-8';
  return 'auto';
}

/** 传统 ASP / JS escape() 风格 %uXXXX 编码（非 ASCII 字符编为大写 %uXXXX，如 小说推文 -> %u5C0F%u8BF4%u63A8%u6587） */
export function encodeAspUnicodeEscape(str = '') {
  const s = String(str || '');
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      s[i] === '@' ||
      s[i] === '*' ||
      s[i] === '_' ||
      s[i] === '+' ||
      s[i] === '-' ||
      s[i] === '.' ||
      s[i] === '/'
    ) {
      out += s[i];
    } else if (code < 0x100) {
      out += `%${code.toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      out += `%u${code.toString(16).toUpperCase().padStart(4, '0')}`;
    }
  }
  return out;
}

/** 解码传统 ASP / JS escape() 风格 %uXXXX 与 %XX 编码 */
export function decodeAspUnicodeEscape(str = '') {
  const s = String(str || '').replace(/\+/g, ' ');
  return s
    .replace(/%u([0-9a-fA-F]{4})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/%([0-9a-fA-F]{2})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/** 零依赖按目标编码对搜索关键词进行 URL 编码（支持 UTF-8、GBK/GB18030 与传统 ASP %uXXXX） */
export function encodeKeywordForCharset(keyword = '', charset = 'utf-8') {
  const str = String(keyword || '');
  if (!str) return '';
  const queryEnc = normalizeCustomQueryEncoding(charset);
  if (queryEnc === 'asp_escape') {
    return encodeAspUnicodeEscape(str);
  }
  if (queryEnc !== 'gbk') {
    return encodeURIComponent(str);
  }
  const gbkMap = getUnicodeToGbkMap();
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (/[A-Za-z0-9\-_.~]/.test(ch)) {
      out += ch;
    } else if (cp < 0x80) {
      out += `%${cp.toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      const pair = gbkMap.get(ch);
      if (pair) {
        out += `%${pair[0].toString(16).toUpperCase().padStart(2, '0')}%${pair[1].toString(16).toUpperCase().padStart(2, '0')}`;
      } else {
        out += encodeURIComponent(ch);
      }
    }
  }
  return out;
}

function decodePercentToBytes(raw = '') {
  const str = String(raw || '').replace(/\+/g, ' ');
  const bytes = [];
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === '%' && i + 2 < str.length && /^[0-9a-fA-F]{2}$/.test(str.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(str.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const encoded = Buffer.from(str[i], 'utf8');
      for (const b of encoded) bytes.push(b);
    }
  }
  return new Uint8Array(bytes);
}

function detectCharsetFromPercentValue(rawVal = '') {
  const s = String(rawVal || '');
  if (/%u[0-9a-fA-F]{4}/i.test(s)) return 'asp_escape';
  if (!/%[89a-fA-F][0-9a-fA-F]/.test(s)) return 'auto';
  const bytes = decodePercentToBytes(s);
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return 'utf-8';
  } catch {
    return 'gbk';
  }
}

function decodePercentValueForComparison(rawVal = '') {
  const candidates = [];
  if (/%u[0-9a-fA-F]{4}/i.test(String(rawVal || ''))) {
    candidates.push({ charset: 'asp_escape', text: decodeAspUnicodeEscape(rawVal) });
  }
  const bytes = decodePercentToBytes(rawVal);
  try {
    candidates.push({ charset: 'utf-8', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) });
  } catch {
    // not valid utf-8
  }
  try {
    candidates.push({ charset: 'gbk', text: new TextDecoder('gb18030').decode(bytes) });
  } catch {
    // ignore
  }
  return candidates;
}

/** 自动识别 HTTP Header / HTML meta charset 并使用原生 TextDecoder（UTF-8 / GB18030）无乱码解码 */
export function decodeHtmlBuffer(input, contentType = '', preferredCharset = 'auto') {
  if (typeof input === 'string') {
    return { text: input, charset: normalizeCustomCharset(preferredCharset) === 'gbk' ? 'gbk' : 'utf-8' };
  }
  const buf =
    input instanceof Uint8Array
      ? input
      : input instanceof ArrayBuffer
        ? new Uint8Array(input)
        : Buffer.isBuffer(input)
          ? input
          : new Uint8Array(0);
  if (buf.byteLength === 0) {
    return { text: '', charset: normalizeCustomCharset(preferredCharset) === 'gbk' ? 'gbk' : 'utf-8' };
  }

  const pref = normalizeCustomCharset(preferredCharset);
  if (pref === 'gbk') {
    return { text: new TextDecoder('gb18030').decode(buf), charset: 'gbk' };
  }
  if (pref === 'utf-8') {
    return { text: new TextDecoder('utf-8').decode(buf), charset: 'utf-8' };
  }

  // 1. 检查 HTTP Content-Type header
  const ctMatch = /charset\s*=\s*["']?([A-Za-z0-9._-]+)/i.exec(String(contentType || ''));
  if (ctMatch) {
    const norm = normalizeCustomCharset(ctMatch[1]);
    if (norm === 'gbk') return { text: new TextDecoder('gb18030').decode(buf), charset: 'gbk' };
    if (norm === 'utf-8') return { text: new TextDecoder('utf-8').decode(buf), charset: 'utf-8' };
  }

  // 2. 检查 HTML 前 4KB 的 <meta charset=...> 或 <meta http-equiv="Content-Type" ...>
  const headAscii = Buffer.from(buf.subarray(0, Math.min(buf.byteLength, 4096))).toString('latin1');
  const metaMatch =
    /<meta\b[^>]*\bcharset\s*=\s*["']?\s*([A-Za-z0-9._-]+)/i.exec(headAscii) ||
    /<meta\b[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([A-Za-z0-9._-]+)/i.exec(headAscii);
  if (metaMatch) {
    const norm = normalizeCustomCharset(metaMatch[1]);
    if (norm === 'gbk') return { text: new TextDecoder('gb18030').decode(buf), charset: 'gbk' };
    if (norm === 'utf-8') return { text: new TextDecoder('utf-8').decode(buf), charset: 'utf-8' };
  }

  // 3. 严格 UTF-8 试解，若遇非法字节序列则自动回退 GB18030（兼容 GBK/GB2312）
  try {
    const utf8Text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text: utf8Text, charset: 'utf-8' };
  } catch {
    return { text: new TextDecoder('gb18030').decode(buf), charset: 'gbk' };
  }
}

function isPrivateOrLoopbackHost(hostname = '') {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m172 = /^172\.(\d{1,3})\./.exec(h);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^(?:fc|fd|fe80)/i.test(h)) return true;
  return false;
}

function getRegistrableDomain(hostname = '') {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':')) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return h;
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_TLD_SET.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

function isAllowedDetailUrl(candidateUrl, baseUrl) {
  let cand;
  let base;
  try {
    cand = new URL(candidateUrl);
    base = new URL(baseUrl);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(cand.protocol)) return false;
  if (isPrivateOrLoopbackHost(base.hostname)) {
    return cand.host.toLowerCase() === base.host.toLowerCase();
  }
  if (isPrivateOrLoopbackHost(cand.hostname)) {
    return false;
  }
  const baseDom = getRegistrableDomain(base.hostname);
  const candDom = getRegistrableDomain(cand.hostname);
  return cand.hostname.toLowerCase() === base.hostname.toLowerCase() || (Boolean(baseDom) && baseDom === candDom);
}

/**
 * 纯函数：把用户粘贴的搜索结果页 URL（连同可选示例词）自动转换为含 `{keyword}` 占位符的搜索模板。
 * 兼容 UTF-8、GBK 百分号编码、传统 ASP `%uXXXX`（escape）编码、URL 路径段及常见搜索查询参数。
 */
export function inferSearchUrlTemplate(rawUrl = '', sampleKeyword = '') {
  const input = String(rawUrl || '').trim();
  const sample = String(sampleKeyword || '').trim();
  if (!input) {
    return { ok: false, template: '', siteUrl: '', detectedCharset: 'auto', queryEncoding: 'auto', matchedBy: 'empty', isHomepageLike: false };
  }

  const normalizedInput = input.replace(/\{query\}/gi, '{keyword}');
  if (/\{keyword\}/i.test(normalizedInput)) {
    const fixed = normalizedInput.replace(/\{keyword\}/gi, '{keyword}');
    let siteUrl = '';
    try {
      siteUrl = new URL(fixed.replaceAll('{keyword}', 'test')).origin;
    } catch {
      siteUrl = '';
    }
    return { ok: true, template: fixed, siteUrl, detectedCharset: 'auto', queryEncoding: 'auto', matchedBy: 'placeholder', isHomepageLike: false };
  }

  let parsed;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    return { ok: false, template: '', siteUrl: '', detectedCharset: 'auto', queryEncoding: 'auto', matchedBy: 'invalid_url', isHomepageLike: false };
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { ok: false, template: '', siteUrl: '', detectedCharset: 'auto', queryEncoding: 'auto', matchedBy: 'invalid_protocol', isHomepageLike: false };
  }

  const siteUrl = parsed.origin;
  const rawQuery = parsed.search ? parsed.search.slice(1) : '';
  const hasNonAsciiSample = /[^\x00-\x7f]/.test(sample);

  // 1. 优先用 sampleKeyword 在原始 query 参数中做精确匹配（同时识别 ASP %uXXXX / GBK / UTF-8）
  if (sample && rawQuery) {
    const pairs = rawQuery.split('&');
    const aspEnc = encodeAspUnicodeEscape(sample).toLowerCase();
    const utf8Enc = encodeURIComponent(sample).toLowerCase();
    const gbkEnc = encodeKeywordForCharset(sample, 'gbk').toLowerCase();
    const sampleLower = sample.toLowerCase();
    for (let i = 0; i < pairs.length; i += 1) {
      const seg = pairs[i];
      const eqIdx = seg.indexOf('=');
      if (eqIdx <= 0) continue;
      const k = seg.slice(0, eqIdx);
      const rawVal = seg.slice(eqIdx + 1);
      const rawLower = rawVal.toLowerCase();
      const rawPlusNorm = rawLower.replace(/\+/g, '%20');

      let matchedEnc = '';
      if (hasNonAsciiSample && (rawLower === aspEnc || rawPlusNorm === aspEnc)) {
        matchedEnc = 'asp_escape';
      } else if (rawLower === gbkEnc || rawPlusNorm === gbkEnc) {
        matchedEnc = hasNonAsciiSample ? 'gbk' : 'auto';
      } else if (rawLower === utf8Enc || rawPlusNorm === utf8Enc) {
        matchedEnc = hasNonAsciiSample ? 'utf-8' : 'auto';
      } else if (rawLower === sampleLower) {
        matchedEnc = 'auto';
      } else {
        const decodedList = decodePercentValueForComparison(rawVal);
        const found = decodedList.find((d) => d.text.trim().toLowerCase() === sampleLower);
        if (found) matchedEnc = hasNonAsciiSample ? found.charset : 'auto';
      }

      if (matchedEnc) {
        const nextPairs = [...pairs];
        nextPairs[i] = `${k}={keyword}`;
        const template = `${parsed.origin}${parsed.pathname}?${nextPairs.join('&')}`;
        const detectedCharset = matchedEnc === 'asp_escape' ? 'auto' : matchedEnc;
        return {
          ok: true,
          template,
          siteUrl,
          detectedCharset,
          queryEncoding: matchedEnc,
          matchedBy: 'sample_query_param',
          matchedParam: k,
          isHomepageLike: false,
        };
      }
    }
  }

  // 2. 用 sampleKeyword 在 URL 路径中匹配（如 /search/Python.html）
  if (sample && parsed.pathname && parsed.pathname !== '/') {
    const aspEnc = encodeAspUnicodeEscape(sample);
    const utf8Enc = encodeURIComponent(sample);
    const gbkEnc = encodeKeywordForCharset(sample, 'gbk');
    const rawPath = parsed.pathname;
    const checks = [
      ...(hasNonAsciiSample ? [{ needle: aspEnc, enc: 'asp_escape' }] : []),
      { needle: gbkEnc, enc: hasNonAsciiSample ? 'gbk' : 'auto' },
      { needle: utf8Enc, enc: hasNonAsciiSample ? 'utf-8' : 'auto' },
      { needle: sample, enc: 'auto' },
    ];
    for (const c of checks) {
      if (!c.needle) continue;
      const idx = rawPath.toLowerCase().indexOf(c.needle.toLowerCase());
      if (idx >= 0) {
        const nextPath = `${rawPath.slice(0, idx)}{keyword}${rawPath.slice(idx + c.needle.length)}`;
        const template = `${parsed.origin}${nextPath}${parsed.search}`;
        return {
          ok: true,
          template,
          siteUrl,
          detectedCharset: c.enc === 'asp_escape' ? 'auto' : c.enc,
          queryEncoding: c.enc,
          matchedBy: 'sample_path',
          isHomepageLike: false,
        };
      }
    }
  }

  // 3. 自动匹配常见搜索查询参数名（无需用户填示例词也能自动推导，并从 %uXXXX / %XX 判断编码）
  if (rawQuery) {
    const pairs = rawQuery.split('&');
    for (const paramName of COMMON_SEARCH_QUERY_PARAMS) {
      const idx = pairs.findIndex((seg) => {
        const eqIdx = seg.indexOf('=');
        return eqIdx > 0 && seg.slice(0, eqIdx).toLowerCase() === paramName;
      });
      if (idx >= 0) {
        const seg = pairs[idx];
        const eqIdx = seg.indexOf('=');
        const k = seg.slice(0, eqIdx);
        const rawVal = seg.slice(eqIdx + 1);
        const detectedEnc = detectCharsetFromPercentValue(rawVal);
        const nextPairs = [...pairs];
        nextPairs[idx] = `${k}={keyword}`;
        const template = `${parsed.origin}${parsed.pathname}?${nextPairs.join('&')}`;
        return {
          ok: true,
          template,
          siteUrl,
          detectedCharset: detectedEnc === 'asp_escape' ? 'auto' : detectedEnc,
          queryEncoding: detectedEnc,
          matchedBy: 'common_query_param',
          matchedParam: k,
          isHomepageLike: false,
        };
      }
    }
  }

  return {
    ok: false,
    template: '',
    siteUrl,
    detectedCharset: 'auto',
    queryEncoding: 'auto',
    matchedBy: 'none',
    isHomepageLike: !rawQuery && (parsed.pathname === '/' || /^\/index\.(?:html?|asp|aspx|php|jsp)$/i.test(parsed.pathname)),
  };
}

function readHtmlAttr(tagAttrs = '', attrName = '') {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const m = re.exec(String(tagAttrs || ''));
  return decodeHtmlEntities(String(m?.[1] ?? m?.[2] ?? m?.[3] ?? '')).trim();
}

/** 从网站首页 HTML 的 <form> 搜索框自动探测搜索 URL 模板 */
export function detectSearchFormFromHtml(html = '', pageUrl = '') {
  const raw = String(html || '');
  if (!raw || !pageUrl) return null;
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let best = null;
  let m;
  while ((m = formRe.exec(raw)) !== null) {
    const formAttrs = m[1] || '';
    const body = m[2] || '';
    const method = (readHtmlAttr(formAttrs, 'method') || 'GET').toUpperCase();
    const actionRaw = readHtmlAttr(formAttrs, 'action') || pageUrl;
    const acceptCharset = readHtmlAttr(formAttrs, 'accept-charset');

    const inputRe = /<input\b([^>]*)>/gi;
    let im;
    let searchFieldName = '';
    let score = 0;
    const hiddenParams = [];

    while ((im = inputRe.exec(body)) !== null) {
      const iAttrs = im[1] || '';
      const iType = (readHtmlAttr(iAttrs, 'type') || 'text').toLowerCase();
      const iName = readHtmlAttr(iAttrs, 'name');
      const iVal = readHtmlAttr(iAttrs, 'value');
      const iPlaceholder = readHtmlAttr(iAttrs, 'placeholder');
      if (!iName) continue;
      if (iType === 'hidden') {
        hiddenParams.push([iName, iVal]);
        continue;
      }
      if (['submit', 'button', 'image', 'reset', 'checkbox', 'radio', 'password', 'file'].includes(iType)) {
        continue;
      }
      let curScore = 0;
      if (iType === 'search') curScore += 60;
      if (COMMON_SEARCH_QUERY_PARAMS.includes(iName.toLowerCase())) curScore += 55;
      else if (/search|query|key|kw|word|title|so/i.test(iName)) curScore += 35;
      if (/搜索|查找|搜盘|关键词|资源|输入/i.test(iPlaceholder)) curScore += 40;
      if (/search|so|find/i.test(actionRaw)) curScore += 25;
      if (method === 'GET') curScore += 15;
      if (curScore > score) {
        score = curScore;
        searchFieldName = iName;
      }
    }

    if (!searchFieldName || score < 35) continue;
    let actionUrl;
    try {
      actionUrl = new URL(actionRaw, pageUrl);
    } catch {
      continue;
    }
    if (!['http:', 'https:'].includes(actionUrl.protocol)) continue;
    if (!isAllowedDetailUrl(actionUrl.toString(), pageUrl)) continue;

    const queryParts = [];
    for (const [k, v] of actionUrl.searchParams.entries()) {
      if (k.toLowerCase() !== searchFieldName.toLowerCase()) {
        queryParts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
      }
    }
    for (const [hk, hv] of hiddenParams) {
      if (hk.toLowerCase() !== searchFieldName.toLowerCase()) {
        queryParts.push(`${encodeURIComponent(hk)}=${encodeURIComponent(hv)}`);
      }
    }
    queryParts.push(`${encodeURIComponent(searchFieldName)}={keyword}`);
    const template = `${actionUrl.origin}${actionUrl.pathname}?${queryParts.join('&')}`;
    const candidate = {
      template,
      method,
      searchParam: searchFieldName,
      acceptCharset: normalizeCustomCharset(acceptCharset),
      score,
    };
    if (!best || candidate.score > best.score) best = candidate;
  }
  return best;
}

function extractPageTitleFromHtml(html = '') {
  const raw = String(html || '');
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(raw);
  const cleanTitle = stripHtmlTags(titleMatch?.[1] || '')
    .replace(/\s*[-_|·—–]\s*(?:首页|搜索结果|资源搜索|网盘搜索).*$/i, '')
    .trim();
  const cleanH1 = stripHtmlTags(h1Match?.[1] || '').trim();
  return {
    siteTitle: (cleanTitle || cleanH1 || '').slice(0, 80),
    pageHeading: (cleanH1 || cleanTitle || '').slice(0, 160),
  };
}

function extractNearbyPasscode(text = '') {
  const m = /(?:提取码|密码|访问码|提取密码|口令|pwd|passcode|code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})/i.exec(String(text || ''));
  return m ? m[1].trim() : '';
}

const SIZE_UNIT_MULTIPLIERS = Object.freeze({
  B: 1,
  K: 1024,
  KB: 1024,
  KIB: 1024,
  M: 1024 ** 2,
  MB: 1024 ** 2,
  MIB: 1024 ** 2,
  G: 1024 ** 3,
  GB: 1024 ** 3,
  GIB: 1024 ** 3,
  T: 1024 ** 4,
  TB: 1024 ** 4,
  TIB: 1024 ** 4,
});

function normalizeSizeUnitLabel(unit = '') {
  const u = String(unit || '').trim().toUpperCase();
  if (u === 'T' || u === 'TB' || u === 'TIB') return 'TB';
  if (u === 'G' || u === 'GB' || u === 'GIB') return 'GB';
  if (u === 'M' || u === 'MB' || u === 'MIB') return 'MB';
  if (u === 'K' || u === 'KB' || u === 'KIB') return 'KB';
  if (u === 'B') return 'B';
  return '';
}

/**
 * 将可读体积字符串或字节数解析为 { sizeBytes, sizeText }：
 * 支持：366 MB、1.46 GB、794 MB(56)、520KB、1.2G、350M、2.5T、或纯数字字节数。
 */
export function parseSizeTextToBytes(rawInput) {
  if (rawInput === undefined || rawInput === null || rawInput === '') {
    return { sizeBytes: 0, sizeText: '' };
  }
  if (typeof rawInput === 'number' && Number.isFinite(rawInput) && rawInput > 0) {
    const bytes = Math.round(rawInput);
    return { sizeBytes: bytes, sizeText: formatShareBytesHuman(bytes) };
  }
  const str = String(rawInput || '').trim();
  if (!str) return { sizeBytes: 0, sizeText: '' };
  if (/^\d{4,15}$/.test(str)) {
    const bytes = Number(str);
    return { sizeBytes: bytes, sizeText: formatShareBytesHuman(bytes) };
  }
  const m = /(\d+(?:\.\d{1,3})?)\s*(TB|GB|MB|KB|TiB|GiB|MiB|KiB|T|G|M|K|B)\b/i.exec(
    str.replace(/[（(]\s*\d+\s*[^)）]*[)）]/g, ' ')
  );
  if (!m) return { sizeBytes: 0, sizeText: '' };
  const val = Number.parseFloat(m[1]);
  const unitKey = String(m[2] || '').toUpperCase();
  const mult = SIZE_UNIT_MULTIPLIERS[unitKey] || 0;
  if (!Number.isFinite(val) || val <= 0 || !mult) return { sizeBytes: 0, sizeText: '' };
  const sizeBytes = Math.round(val * mult);
  if (sizeBytes <= 0) return { sizeBytes: 0, sizeText: '' };
  const normUnit = normalizeSizeUnitLabel(unitKey);
  const cleanNum = Number.isInteger(val) ? String(val) : String(val).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  return {
    sizeBytes,
    sizeText: normUnit ? `${cleanNum} ${normUnit}` : formatShareBytesHuman(sizeBytes),
  };
}

/**
 * 从单条文本（列表项块/标题/摘要/详情页）中安全提取资料体积 { sizeText, sizeBytes }：
 * - 优先匹配完整单位（TB/GB/MB/KB，兼容 794 MB(56)、520KB、1.46 GB）；
 * - 次优先匹配简写单字母单位（1.2G、350M、2.5G），严格排除 2K/4K/8K 分辨率与 3G/4G/5G 通信网络误报。
 */
export function extractSizeFromText(rawText = '') {
  const text = String(rawText || '').replace(/[\u00A0\u200B-\u200D\uFEFF]/g, ' ');
  if (!text.trim()) return { sizeBytes: 0, sizeText: '' };

  // 1. 显式标签优先（如 文件大小：1.46 GB / 资料体积: 366MB）
  const labeled = /(?:文件大小|资料大小|资源大小|压缩包大小|体积|大小|容量)[:：\s]*(\d+(?:\.\d{1,2})?\s*(?:TB|GB|MB|KB|TiB|GiB|MiB|KiB|T|G|M|K|B)(?:\s*[（(]\s*\d{1,5}\s*[)）])?)/i.exec(
    text
  );
  if (labeled) {
    const parsed = parseSizeTextToBytes(labeled[1]);
    if (parsed.sizeBytes >= 1024) return parsed;
  }

  // 2. 标准双字母单位（TB/GB/MB/KB，兼容 794 MB(56)）
  const fullRe = /(?<![A-Za-z0-9.])(\d+(?:\.\d{1,2})?)\s*(TB|GB|MB|KB|TiB|GiB|MiB|KiB)(?:\s*[（(]\s*\d{1,5}\s*[)）])?(?![A-Za-z])/gi;
  let fm;
  while ((fm = fullRe.exec(text)) !== null) {
    const val = Number.parseFloat(fm[1]);
    if (!Number.isFinite(val) || val <= 0 || val > 999999) continue;
    const parsed = parseSizeTextToBytes(`${fm[1]} ${fm[2]}`);
    if (parsed.sizeBytes >= 1024) return parsed;
  }

  // 3. 简写单字母单位（如 1.2G / 350M / 2.5G / 18G），防误判 4K/8K 与 4G/5G 网络词
  const shortRe = /(?<![A-Za-z0-9.])(\d+(?:\.\d{1,2})?)\s*([TGMK])(?![A-Za-z0-9]|Hz|bps|像素|屏|画质|超清|高清|蓝光|原盘|网络|通信|时代|手机|套餐|基站|频段|信号|内存条)/gi;
  let sm;
  while ((sm = shortRe.exec(text)) !== null) {
    const rawNum = sm[1];
    const val = Number.parseFloat(rawNum);
    const unit = String(sm[2] || '').toUpperCase();
    if (!Number.isFinite(val) || val <= 0 || val > 99999) continue;
    if (unit === 'K' && !rawNum.includes('.') && [2, 4, 6, 8].includes(val)) continue;
    if (unit === 'G' && !rawNum.includes('.') && [2, 3, 4, 5].includes(val)) {
      const around = text.slice(Math.max(0, sm.index - 8), Math.min(text.length, sm.index + sm[0].length + 12));
      if (/(?:wifi|无线|网络|移动|联通|电信|时代|基站|手机|通信|频段|双频|路由|网卡)/i.test(around)) continue;
    }
    if (unit === 'M' && val < 1) continue;
    if (unit === 'K' && val < 10) continue;
    const parsed = parseSizeTextToBytes(`${rawNum} ${unit}`);
    if (parsed.sizeBytes >= 1024) return parsed;
  }

  return { sizeBytes: 0, sizeText: '' };
}

/**
 * 从单条文本（列表项块/详情页）中安全提取发布/更新日期，统一格式化为 YYYY-MM-DD：
 * 支持：2025-07-02、2025/07/02、2025.07.02、2025年7月2日、2025-7-2。
 */
export function extractDateFromText(rawText = '') {
  const text = String(rawText || '').replace(/[\u00A0\u200B-\u200D\uFEFF]/g, ' ');
  if (!text.trim()) return '';

  const validateAndFormat = (yStr, mStr, dStr) => {
    const y = Number.parseInt(yStr, 10);
    const mo = Number.parseInt(mStr, 10);
    const da = Number.parseInt(dStr, 10);
    if (y < 2000 || y > 2099 || mo < 1 || mo > 12 || da < 1 || da > 31) return '';
    return `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
  };

  // 1. 显式标签优先（发布时间/更新时间/日期/上传时间）
  const labeled = /(?:发布时间|更新时间|上传时间|收录时间|发布日期|更新日期|时间|日期)[:：\s]*(20\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/.exec(
    text
  );
  if (labeled) {
    const d = validateAndFormat(labeled[1], labeled[2], labeled[3]);
    if (d) return d;
  }

  // 2. 标准 YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD / YYYY年M月D日
  const re = /(?<!\d)(20\d{2})(?:[-/.](\d{1,2})[-/.](\d{1,2})|年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?)(?!\d)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const d = validateAndFormat(m[1], m[2] || m[4], m[3] || m[5]);
    if (d) return d;
  }
  return '';
}

/** 从详情页 HTML 中提取页级资料体积与发布日期（优先显式字段标注区） */
function extractPageMetaFromHtml(cleanedHtml = '') {
  const text = decodeHtmlEntities(
    String(cleanedHtml || '')
      .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/td|\/h[1-6]|\/dd|\/dt)\b[^>]*>/gi, '\n')
      .replace(/<\/?[a-z][^>]*>/gi, ' ')
  )
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[ \t\f\v]+/g, ' ');
  const headSlice = text.slice(0, 3500);
  const size = extractSizeFromText(headSlice);
  const publishedAt = extractDateFromText(headSlice);
  return {
    sizeBytes: size.sizeBytes,
    sizeText: size.sizeText,
    publishedAt,
    updatedAt: publishedAt,
  };
}

/**
 * 精准定位列表页中单个条目（<tr> / <li> / <article> / <dl> / 单条 <div>）的严格块级 HTML 片段，
 * 绝不跨条目边界向相邻条借取标题、日期或体积！
 */
function extractStrictItemContainerHtml(html = '', index = 0, endIndex = 0) {
  const s = String(html || '');
  const len = s.length;
  if (!s) return '';

  const containerTags = ['tr', 'li', 'article', 'dl'];
  for (const tag of containerTags) {
    const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
    const closeRe = new RegExp(`</${tag}\\s*>`, 'gi');

    const backStart = Math.max(0, index - 2400);
    const beforeStr = s.slice(backStart, index);
    let lastOpenOffset = -1;
    let om;
    while ((om = openRe.exec(beforeStr)) !== null) {
      lastOpenOffset = om.index;
    }
    if (lastOpenOffset < 0) continue;

    // 确认 lastOpenOffset 到 index 之间没有同标签的闭合标签（说明我们确实在该容器内部）
    const openToAnchor = beforeStr.slice(lastOpenOffset);
    closeRe.lastIndex = 0;
    if (closeRe.test(openToAnchor)) continue;

    const absStart = backStart + lastOpenOffset;
    const afterStr = s.slice(endIndex, Math.min(len, endIndex + 2400));
    closeRe.lastIndex = 0;
    const cm = closeRe.exec(afterStr);
    if (!cm) continue;

    // 检查从 endIndex 到该闭合标签前是否又开启了嵌套同标签；允许轻量内容但不允许超过 3200 字符的大表格容器
    const absEnd = endIndex + cm.index + cm[0].length;
    if (absEnd - absStart <= 3600) {
      return s.slice(absStart, absEnd);
    }
  }

  // 回退：严格限定在最近的 </div> / </li> / </tr> / </article> / </section> / </dl> 块分隔边界内
  const blockBoundaryRe = /<\/(?:li|tr|div|article|section|dl|dd|dt|table)\b[^>]*>/gi;
  const rawBefore = s.slice(Math.max(0, index - 680), index);
  const rawAfter = s.slice(endIndex, Math.min(len, endIndex + 680));
  const beforeParts = rawBefore.split(blockBoundaryRe);
  const scopedBefore = beforeParts[beforeParts.length - 1] || '';
  const scopedAfter = rawAfter.split(blockBoundaryRe)[0] || '';
  return `${scopedBefore}${s.slice(index, endIndex)}${scopedAfter}`;
}

/**
 * 从搜索结果页或详情页 HTML 中提取全部 12+ 种网盘链接、就近提取码、干净资源标题、发布时间与资料体积。
 */
export function parseCustomHtmlSearchResults(
  html = '',
  { pageUrl = '', keyword = '', sourceId = '', sourceName = '', fallbackTitle = '', fallbackMeta = null } = {}
) {
  const rawHtml = String(html || '');
  if (!rawHtml) return [];
  const { pageHeading } = extractPageTitleFromHtml(rawHtml);
  const cleanedHtml = sanitizeHtmlForFallback(rawHtml);
  const pageMeta = extractPageMetaFromHtml(cleanedHtml);
  const baseFallbackMeta = fallbackMeta && typeof fallbackMeta === 'object' ? fallbackMeta : {};
  const fbSizeParsed =
    Number(baseFallbackMeta.sizeBytes || 0) > 0
      ? {
          sizeBytes: Number(baseFallbackMeta.sizeBytes),
          sizeText: String(baseFallbackMeta.sizeText || formatShareBytesHuman(Number(baseFallbackMeta.sizeBytes))),
        }
      : parseSizeTextToBytes(baseFallbackMeta.sizeText || '');
  const fbDate = normalizeShareTimestamp(baseFallbackMeta.publishedAt || baseFallbackMeta.updatedAt || '') ||
    extractDateFromText(baseFallbackMeta.publishedAt || baseFallbackMeta.updatedAt || '');

  const resolveHitMeta = (localContainerHtml = '') => {
    const localText = localContainerHtml ? stripHtmlTags(localContainerHtml) : '';
    const localSize = localText ? extractSizeFromText(localText) : { sizeBytes: 0, sizeText: '' };
    const localDate = localText ? extractDateFromText(localText) : '';
    // 优先级：搜索页透传(fallbackMeta) > 当前链接同块上下文 > 详情页正文头部元信息
    const sizeBytes = fbSizeParsed.sizeBytes || localSize.sizeBytes || pageMeta.sizeBytes || 0;
    const sizeText =
      (fbSizeParsed.sizeBytes > 0 ? fbSizeParsed.sizeText : '') ||
      localSize.sizeText ||
      pageMeta.sizeText ||
      (sizeBytes > 0 ? formatShareBytesHuman(sizeBytes) : '');
    const publishedAt = fbDate || localDate || pageMeta.publishedAt || '';
    return { sizeBytes, sizeText, publishedAt, updatedAt: publishedAt };
  };
  const cleanExplicitFallback = stripHtmlTags(fallbackTitle || '').trim();
  const hasExplicitFallback = Boolean(
    cleanExplicitFallback &&
      cleanExplicitFallback.length >= 4 &&
      !GENERIC_LINK_LABELS_RE.test(cleanExplicitFallback) &&
      !DETAIL_EXCLUDE_TEXT_RE.test(cleanExplicitFallback)
  );
  const cleanHeading =
    pageHeading && !GENERIC_LINK_LABELS_RE.test(pageHeading) && !DETAIL_EXCLUDE_TEXT_RE.test(pageHeading)
      ? pageHeading
      : '';
  const bestFallbackTitle = stripHtmlTags(
    (hasExplicitFallback ? cleanExplicitFallback : cleanHeading || cleanExplicitFallback || keyword || '')
  ).slice(0, 180);

  const hits = [];
  const seen = new Set();

  // 1. 优先提取 <a href="网盘分享链"> 与上下文提取码（兼容 ?pwd=xxxx# 及 #密码:xxxx）
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(cleanedHtml)) !== null) {
    const hrefRaw = readHtmlAttr(m[1], 'href');
    if (!hrefRaw || !/^https?:\/\//i.test(hrefRaw)) continue;
    const parsedHref = parseShareUrlMultiDisk(hrefRaw);
    const shareUrl = cleanShareUrl(hrefRaw);
    const provider = parsedHref.provider !== 'unknown' ? parsedHref.provider : detectNetdiskProvider(shareUrl);
    if (!provider || provider === 'unknown') continue;
    const key = buildDedupKey(shareUrl);
    if (seen.has(key)) continue;

    const anchorText = stripHtmlTags(m[2]);
    const attrTitle = stripHtmlAttrTitle(m[1]);
    const afterSnippet = stripHtmlTags(cleanedHtml.slice(m.index + m[0].length, m.index + m[0].length + 220));
    const beforeSnippet = stripHtmlTags(cleanedHtml.slice(Math.max(0, m.index - 220), m.index));
    const passcode =
      parsedHref.passcode ||
      extractNearbyPasscode(`${anchorText} ${afterSnippet}`) ||
      extractNearbyPasscode(beforeSnippet);

    const anchorUsable =
      anchorText &&
      anchorText.length >= 2 &&
      !/^https?:\/\/\S+$/i.test(anchorText) &&
      !GENERIC_LINK_LABELS_RE.test(anchorText) &&
      !(hasExplicitFallback && (anchorText.length <= 14 || /(?:点击|下面|下方|连接|链接|下载|地址|提取|网盘|线路)/i.test(anchorText)));
    const attrUsable =
      attrTitle &&
      attrTitle.length >= 2 &&
      !GENERIC_LINK_LABELS_RE.test(attrTitle) &&
      !(hasExplicitFallback && (attrTitle.length <= 14 || /(?:点击|下面|下方|连接|链接|下载|地址|提取|网盘|线路)/i.test(attrTitle)));

    let title = '';
    if (anchorUsable) {
      title = anchorText;
    } else if (attrUsable) {
      title = attrTitle;
    } else if (bestFallbackTitle) {
      title = bestFallbackTitle;
    } else {
      const beforeLines = beforeSnippet
        .split(/[\r\n|｜]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2 && !GENERIC_LINK_LABELS_RE.test(s));
      title = beforeLines[beforeLines.length - 1] || keyword || '网盘资源';
    }

    seen.add(key);
    const localBlockHtml = extractStrictItemContainerHtml(cleanedHtml, m.index, m.index + m[0].length);
    const meta = resolveHitMeta(localBlockHtml);
    const hit = normalizeSearchHit(
      {
        title,
        shareUrl,
        passcode,
        provider,
        sizeText: meta.sizeText,
        sizeBytes: meta.sizeBytes,
        publishedAt: meta.publishedAt,
        updatedAt: meta.updatedAt,
        summary: pageUrl ? `来源页: ${pageUrl}` : '',
        subSource: 'custom_html',
      },
      { sourceId, sourceName }
    );
    if (hit) hits.push(hit);
  }

  // 1.5 提取 <input value="网盘分享链"> 等“一键复制”表单框中的网盘链接
  const inputValRe = /<input\b[^>]*\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>/gi;
  let im;
  while ((im = inputValRe.exec(cleanedHtml)) !== null) {
    const valRaw = decodeHtmlEntities(im[1] ?? im[2] ?? '').trim();
    if (!valRaw || !/https?:\/\//i.test(valRaw)) continue;
    const afterSnippet = stripHtmlTags(cleanedHtml.slice(im.index + im[0].length, im.index + im[0].length + 180));
    const localBlockHtml = extractStrictItemContainerHtml(cleanedHtml, im.index, im.index + im[0].length);
    const meta = resolveHitMeta(localBlockHtml);
    for (const item of extractLinksFromText(`${valRaw} ${afterSnippet}`)) {
      const shareUrl = cleanShareUrl(item.shareUrl);
      const key = buildDedupKey(shareUrl);
      if (!shareUrl || seen.has(key)) continue;
      seen.add(key);
      const hit = normalizeSearchHit(
        {
          title: bestFallbackTitle || keyword || '网盘资源',
          shareUrl,
          passcode: item.passcode || '',
          provider: item.provider,
          sizeText: meta.sizeText,
          sizeBytes: meta.sizeBytes,
          publishedAt: meta.publishedAt,
          updatedAt: meta.updatedAt,
          summary: pageUrl ? `来源页: ${pageUrl}` : '',
          subSource: 'custom_html',
        },
        { sourceId, sourceName }
      );
      if (hit) hits.push(hit);
    }
  }

  // 2. 纯文本按块级换行提取（严格保留行边界，防止同一页多个网盘链接的提取码互相串台）
  const plainWithLines = decodeHtmlEntities(
    cleanedHtml
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/td|\/h[1-6]|\/dd|\/dt)\b[^>]*>/gi, '\n')
      .replace(/<\/?[a-z][^>]*>/gi, ' ')
      .replace(/[<>]/g, ' ')
  )
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  const plainLines = plainWithLines.split('\n');
  for (const item of extractLinksFromText(plainWithLines)) {
    const shareUrl = cleanShareUrl(item.shareUrl);
    const key = buildDedupKey(shareUrl);
    if (!shareUrl || seen.has(key)) continue;
    seen.add(key);

    const inferred = stripHtmlTags(item.inferredTitle || '');
    const hasExplicitFallback = Boolean(fallbackTitle && stripHtmlTags(fallbackTitle).length >= 4 && !GENERIC_LINK_LABELS_RE.test(stripHtmlTags(fallbackTitle)));
    const useInferred =
      !hasExplicitFallback &&
      inferred &&
      inferred.length >= 2 &&
      !/^https?:\/\/\S+$/i.test(inferred) &&
      !GENERIC_LINK_LABELS_RE.test(inferred);
    const title = useInferred ? inferred : bestFallbackTitle || keyword || '网盘资源';
    const matchedLine = plainLines.find((ln) => ln.includes(shareUrl)) || '';
    const meta = resolveHitMeta(matchedLine);

    const hit = normalizeSearchHit(
      {
        title,
        shareUrl,
        passcode: item.passcode || '',
        provider: item.provider,
        sizeText: meta.sizeText,
        sizeBytes: meta.sizeBytes,
        publishedAt: meta.publishedAt,
        updatedAt: meta.updatedAt,
        summary: pageUrl ? `来源页: ${pageUrl}` : '',
        subSource: 'custom_html',
      },
      { sourceId, sourceName }
    );
    if (hit) hits.push(hit);
  }

  return hits;
}

function stripHtmlAttrTitle(attrs = '') {
  return stripHtmlTags(readHtmlAttr(attrs, 'title') || '');
}

/**
 * 从 URL 中提取资源数字 ID（如 ?id=9003、/course/9003.html、/down_12345.asp），
 * 刻意忽略单数字页码/频道参数（如 m=2、page=1），用于将同条目的“点击下载”按钮精准绑定到真实主标题。
 */
function extractNumericResourceId(urlObj) {
  if (!urlObj) return '';
  const searchStr = String(urlObj.search || '');
  const qMatch = searchStr.match(/[?&](?:id|tid|aid|nid|pid|softid|docid|rid|did|zyid|infoid|articleid|itemid)=(\d{2,})\b/i);
  if (qMatch) return qMatch[1];
  const pathStr = String(urlObj.pathname || '');
  const pMatch = pathStr.match(/(?:\/|[-_])(\d{2,})(?:\.(?:html?|php|aspx?|jsp))?$/i);
  if (pMatch) return pMatch[1];
  return '';
}

/**
 * 第二层无规则候选详情页提取器：
 * 从搜索结果页提取最多 maxCount（默认 8）个同域详情页链接，严防 SSRF 与导航/分页/登录/静态资源噪声。
 * 支持：同数字 ID 精准绑定主标题 + 严守块级容器边界防跨条目串标题 + 同资源 ID 去重护号。
 */
export function extractCandidateDetailUrls(html = '', baseUrl = '', keyword = '', maxCount = 8) {
  const rawHtml = String(html || '');
  if (!rawHtml || !baseUrl) return [];
  const cleaned = sanitizeHtmlForFallback(rawHtml).replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, ' ');
  let baseObj;
  try {
    baseObj = new URL(baseUrl);
  } catch {
    return [];
  }
  const baseNormalized = `${baseObj.origin}${baseObj.pathname}${baseObj.search}`;
  const kwTokens = String(keyword || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 1);

  const rawEntries = [];
  const seenUrls = new Set([baseNormalized]);
  const idToRealTitle = new Map();
  const idToMeta = new Map();
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;

  while ((m = anchorRe.exec(cleaned)) !== null) {
    const hrefRaw = readHtmlAttr(m[1], 'href');
    if (!hrefRaw || /^(?:#|javascript:|mailto:|tel:|data:)/i.test(hrefRaw)) continue;
    let resolved;
    try {
      resolved = new URL(hrefRaw, baseUrl);
    } catch {
      continue;
    }
    resolved.hash = '';
    const fullUrl = resolved.toString();
    if (seenUrls.has(fullUrl)) continue;
    if (!isAllowedDetailUrl(fullUrl, baseUrl)) continue;
    if (detectNetdiskProvider(fullUrl) !== 'unknown') continue;
    if (DETAIL_EXCLUDE_EXT_RE.test(resolved.pathname)) continue;
    if (DETAIL_EXCLUDE_URL_RE.test(`${resolved.pathname}${resolved.search}`)) continue;
    if (resolved.pathname === '/' && !resolved.search) continue;

    const rawText = stripHtmlTags(m[2]) || stripHtmlAttrTitle(m[1]);
    if (!rawText || rawText.length < 2 || DETAIL_EXCLUDE_TEXT_RE.test(rawText)) continue;

    seenUrls.add(fullUrl);
    const isGenericActionLabel = GENERIC_LINK_LABELS_RE.test(rawText);
    const itemId = extractNumericResourceId(resolved);

    // 在当前条目的严格块级容器边界内提取发布日期与资料体积（绝不跨 </tr> / </li> / </div> 串台！）
    const containerHtml = extractStrictItemContainerHtml(cleaned, m.index, m.index + m[0].length);
    let safeContainerHtml = containerHtml;
    // 防御校验：若提取到的块包含多个不同资源 ID（外层大容器），自动收窄到当前锚点紧邻块级分隔符内
    const idsInContainer = new Set();
    for (const am of containerHtml.matchAll(/<a\b([^>]*)>/gi)) {
      const h = readHtmlAttr(am[1], 'href');
      if (!h) continue;
      try {
        const rid = extractNumericResourceId(new URL(h, baseUrl));
        if (rid) idsInContainer.add(rid);
      } catch {
        // ignore
      }
    }
    if (idsInContainer.size > 1) {
      const tightBoundaryRe = /<\/(?:li|tr|div|article|section|dl|dd|dt|table)\b[^>]*>/gi;
      const beforeChunk = cleaned.slice(Math.max(0, m.index - 480), m.index).split(tightBoundaryRe).pop() || '';
      const afterChunk = cleaned.slice(m.index + m[0].length, Math.min(cleaned.length, m.index + m[0].length + 480)).split(tightBoundaryRe)[0] || '';
      safeContainerHtml = `${beforeChunk}${m[0]}${afterChunk}`;
    }
    const containerText = stripHtmlTags(safeContainerHtml);
    const entryDate = extractDateFromText(containerText);
    const entrySize = extractSizeFromText(containerText);

    if (itemId && (entryDate || entrySize.sizeBytes > 0)) {
      const prevMeta = idToMeta.get(itemId) || { publishedAt: '', sizeText: '', sizeBytes: 0 };
      idToMeta.set(itemId, {
        publishedAt: prevMeta.publishedAt || entryDate || '',
        sizeText: prevMeta.sizeText || entrySize.sizeText || '',
        sizeBytes: prevMeta.sizeBytes || entrySize.sizeBytes || 0,
      });
    }

    // 记录同一资源 ID 对应的真实主标题（优先更长且含搜索关键词的真实标题）
    if (itemId && !isGenericActionLabel && rawText.length >= 4) {
      const prev = idToRealTitle.get(itemId);
      const curHasKw = kwTokens.some((tk) => rawText.toLowerCase().includes(tk));
      const prevHasKw = prev ? kwTokens.some((tk) => prev.toLowerCase().includes(tk)) : false;
      if (!prev || (curHasKw && !prevHasKw) || (curHasKw === prevHasKw && rawText.length > prev.length)) {
        idToRealTitle.set(itemId, rawText.slice(0, 180));
      }
    }

    rawEntries.push({
      fullUrl,
      resolved,
      rawText,
      isGenericActionLabel,
      itemId,
      index: m.index,
      endIndex: m.index + m[0].length,
      publishedAt: entryDate,
      sizeText: entrySize.sizeText,
      sizeBytes: entrySize.sizeBytes,
    });
  }

  // 补充基于「相邻不同资源主锚点独占区间」提取日期与体积：
  // 兼容外层为多层嵌套 <div>（如标题在 .list_top、简介在 .attribute、日期与大小在 .list_bottom）的通用卡片结构，
  // 严格止步于下一条不同资源主标题链接之前，100% 免疫跨条目串台且零硬编码任何域名或 class！
  const mainAnchors = rawEntries
    .filter((e) => !e.isGenericActionLabel && e.rawText.length >= 4)
    .sort((a, b) => a.index - b.index);
  for (const entry of rawEntries) {
    if (entry.publishedAt && entry.sizeBytes > 0) continue;
    const nextDifferent = mainAnchors.find(
      (a) =>
        a.index > entry.endIndex &&
        ((entry.itemId && a.itemId && a.itemId !== entry.itemId) || (!entry.itemId && a.fullUrl !== entry.fullUrl) || (entry.itemId && !a.itemId && a.fullUrl !== entry.fullUrl))
    );
    const sliceEnd = Math.min(cleaned.length, entry.endIndex + 1600, nextDifferent ? nextDifferent.index : cleaned.length);
    if (sliceEnd <= entry.endIndex) continue;
    const cardSliceText = stripHtmlTags(cleaned.slice(entry.index, sliceEnd));
    const sliceDate = entry.publishedAt || extractDateFromText(cardSliceText);
    const sliceSize = entry.sizeBytes > 0 ? { sizeBytes: entry.sizeBytes, sizeText: entry.sizeText } : extractSizeFromText(cardSliceText);
    if (sliceDate) entry.publishedAt = sliceDate;
    if (sliceSize.sizeBytes > 0) {
      entry.sizeBytes = sliceSize.sizeBytes;
      entry.sizeText = sliceSize.sizeText;
    }
    if (entry.itemId && (entry.publishedAt || entry.sizeBytes > 0)) {
      const prevMeta = idToMeta.get(entry.itemId) || { publishedAt: '', sizeText: '', sizeBytes: 0 };
      idToMeta.set(entry.itemId, {
        publishedAt: prevMeta.publishedAt || entry.publishedAt || '',
        sizeText: prevMeta.sizeText || entry.sizeText || '',
        sizeBytes: prevMeta.sizeBytes || entry.sizeBytes || 0,
      });
    }
  }

  const blockBoundaryRe = /<\/(?:li|tr|div|article|section|dl|dd|dt|table)\b[^>]*>/gi;
  const pickRealTitles = (chunk) =>
    [...String(chunk || '').matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)]
      .map((am) => stripHtmlTags(am[1]))
      .filter((t) => t.length >= 4 && !GENERIC_LINK_LABELS_RE.test(t) && !DETAIL_EXCLUDE_TEXT_RE.test(t));

  const candidates = [];
  for (const entry of rawEntries) {
    const { fullUrl, resolved, rawText, isGenericActionLabel, itemId, index, endIndex } = entry;
    let titleText = rawText;

    if (isGenericActionLabel) {
      // 1) 最优先：按资源数字 ID 在全页精准绑定对应主标题（100% 免疫 float:right / 多列布局串台）
      if (itemId && idToRealTitle.has(itemId)) {
        titleText = idToRealTitle.get(itemId);
      } else {
        // 2) 次优先：严守当前列表项块级容器边界（绝不跨 </div> / </li> / </tr> 偷借上一条的标题）
        const rawBefore = cleaned.slice(Math.max(0, index - 520), index);
        const rawAfter = cleaned.slice(endIndex, Math.min(cleaned.length, endIndex + 520));
        const beforeParts = rawBefore.split(blockBoundaryRe);
        const scopedBefore = beforeParts[beforeParts.length - 1] || '';
        const scopedAfter = rawAfter.split(blockBoundaryRe)[0] || '';

        const prevAnchors = pickRealTitles(scopedBefore);
        const nextAnchors = pickRealTitles(scopedAfter);
        const matchKw = (arr) =>
          arr.find((t) => kwTokens.length > 0 && kwTokens.some((tk) => t.toLowerCase().includes(tk)));
        titleText =
          matchKw([...prevAnchors].reverse()) ||
          matchKw(nextAnchors) ||
          prevAnchors[prevAnchors.length - 1] ||
          nextAnchors[0] ||
          rawText;
      }
    }

    let score = 0;
    let kwHitCount = 0;
    const textLower = titleText.toLowerCase();
    for (const tk of kwTokens) {
      if (textLower.includes(tk)) {
        score += 45;
        kwHitCount += 1;
      }
    }
    if (/(?:detail|view|show|thread|post|article|topic|item|info|soft|res|down|read|content|zy|zyshow)/i.test(resolved.pathname)) {
      score += 30;
    }
    if (itemId || /(?:\/\d+(?:\.html?|\.php|\.asp|\.aspx)?$|[?&](?:id|tid|aid|nid|pid|softid|docid)=\d+)/i.test(`${resolved.pathname}${resolved.search}`)) {
      score += 35;
    }
    if (isGenericActionLabel && FOLLOW_UP_DOWNLOAD_URL_RE.test(`${resolved.pathname}${resolved.search}`)) {
      // 列表页直达下载页入口可直接少跳一层（且已精准绑定真实主标题）
      score += 18;
    }
    if (titleText.length >= 4 && titleText.length <= 120) score += 20;
    else if (titleText.length > 120) score += 5;
    if (resolved.pathname === baseObj.pathname && resolved.search !== baseObj.search) {
      // 同路径但不同 query 参数（比如 detail.asp?id=1 vs search.asp?page=2）
      if (/[?&](?:id|tid|aid|docid|rid)=/i.test(resolved.search)) score += 25;
      else score -= 30;
    }

    if (score <= 15) continue;
    const sharedMeta = itemId ? idToMeta.get(itemId) : null;
    const finalDate = entry.publishedAt || sharedMeta?.publishedAt || '';
    const finalSizeBytes = entry.sizeBytes || sharedMeta?.sizeBytes || 0;
    const finalSizeText = entry.sizeText || sharedMeta?.sizeText || (finalSizeBytes > 0 ? formatShareBytesHuman(finalSizeBytes) : '');
    candidates.push({
      url: fullUrl,
      title: titleText.slice(0, 180),
      score,
      itemId,
      kwMatched: kwHitCount > 0,
      publishedAt: finalDate,
      updatedAt: finalDate,
      sizeText: finalSizeText,
      sizeBytes: finalSizeBytes,
    });
  }

  // 若搜索结果页中已有明确命中关键词的条目，则自动剔除未命中任何关键词的侧边栏/推荐噪声链接；
  // 仅当整页无标题直接命中关键词（例如拼音/同义词/编号检索）时兜底保留全部候选。
  const hasKwMatched = kwTokens.length > 0 && candidates.some((c) => c.kwMatched);
  const filteredCandidates = hasKwMatched ? candidates.filter((c) => c.kwMatched) : candidates;

  // 同资源去重（同 itemId 优先保留得分最高的一条；无 itemId 时再按真实主标题去重，减少无谓请求并杜绝漏条）
  filteredCandidates.sort((a, b) => b.score - a.score);
  const deduped = [];
  const seenIds = new Set();
  const seenTitles = new Set();
  for (const c of filteredCandidates) {
    if (c.itemId) {
      if (seenIds.has(c.itemId)) continue;
      seenIds.add(c.itemId);
    } else {
      const tk = c.title.toLowerCase().replace(/\s+/g, '');
      if (tk.length >= 6 && !GENERIC_LINK_LABELS_RE.test(c.title) && seenTitles.has(tk)) continue;
      if (tk.length >= 6 && !GENERIC_LINK_LABELS_RE.test(c.title)) seenTitles.add(tk);
    }
    deduped.push({
      url: c.url,
      title: c.title,
      score: c.score,
      ...(c.publishedAt ? { publishedAt: c.publishedAt, updatedAt: c.updatedAt } : {}),
      ...(c.sizeText ? { sizeText: c.sizeText } : {}),
      ...(c.sizeBytes > 0 ? { sizeBytes: c.sizeBytes } : {}),
    });
    if (deduped.length >= Math.max(1, Number(maxCount || 8))) break;
  }
  return deduped;
}

/**
 * 按父页面字符集解析链接（遵循 WHATWG/浏览器标准：GBK 页面内带有未编码中文 query 的分页链接按 GBK 百分号编码，避免 Node new URL() 强转 UTF-8 导致老站第 2 页乱码）。
 */
function resolveUrlWithPageCharset(rawHref = '', baseUrl = '', pageCharset = 'utf-8') {
  const decodedHref = decodeHtmlEntities(String(rawHref || '').trim());
  if (!decodedHref || /^(?:#|javascript:|mailto:|tel:|data:|about:)/i.test(decodedHref)) return null;
  let prepared = decodedHref;
  if (normalizeCustomCharset(pageCharset) === 'gbk') {
    const qIdx = prepared.indexOf('?');
    if (qIdx >= 0) {
      const hashIdx = prepared.indexOf('#', qIdx);
      const prefix = prepared.slice(0, qIdx + 1);
      const queryPart = hashIdx >= 0 ? prepared.slice(qIdx + 1, hashIdx) : prepared.slice(qIdx + 1);
      const hashPart = hashIdx >= 0 ? prepared.slice(hashIdx) : '';
      if (/[^\x00-\x7f]/.test(queryPart)) {
        const gbkQuery = queryPart.replace(/[^\x00-\x7f]+/g, (seg) => encodeKeywordForCharset(seg, 'gbk'));
        prepared = `${prefix}${gbkQuery}${hashPart}`;
      }
    }
  }
  try {
    const resolved = new URL(prepared, baseUrl);
    resolved.hash = '';
    return resolved;
  } catch {
    return null;
  }
}

/** 从搜索页 URL 提取当前页码（默认第 1 页） */
function extractPageNumberFromUrl(urlObj) {
  if (!urlObj) return 1;
  const searchStr = String(urlObj.search || '');
  const qm = searchStr.match(/[?&](?:page|p|pn|paged|pageno|pageindex|curpage|cp|pg)=(\d+)\b/i);
  if (qm) return Math.max(1, Number.parseInt(qm[1], 10) || 1);
  const pathStr = String(urlObj.pathname || '');
  const pm = pathStr.match(/(?:\/page[/_-]|[_-]p)(\d+)(?:\/|\.(?:html?|php|aspx?|jsp)|$)/i);
  if (pm) return Math.max(1, Number.parseInt(pm[1], 10) || 1);
  return 1;
}

/**
 * 通用多页搜索结果「下一页」链接提取器（零硬编码域名）：
 * 自动识别 `<link rel="next">`、「下一页 / 下页 / Next / › / »」链接以及相邻页码 `currentPage + 1`；
 * 支持 GBK 页面内中文 query 编码保真，并严格阻断跨站 SSRF、非分页路径跳转与末页死循环。
 */
export function extractNextSearchPageUrl(html = '', currentPageUrl = '', { visited = new Set(), pageCharset = 'utf-8' } = {}) {
  const rawHtml = String(html || '');
  if (!rawHtml || !currentPageUrl) return '';
  let baseObj;
  try {
    baseObj = new URL(currentPageUrl);
  } catch {
    return '';
  }
  const currentNormalized = `${baseObj.origin}${baseObj.pathname}${baseObj.search}`;
  const currentPageNum = extractPageNumberFromUrl(baseObj);
  const nextPageNum = currentPageNum + 1;
  const cleaned = sanitizeHtmlForFallback(rawHtml);

  const candidates = [];
  const consider = (rawHref, rawText = '', relAttr = '') => {
    const resolved = resolveUrlWithPageCharset(rawHref, currentPageUrl, pageCharset);
    if (!resolved) return;
    const fullUrl = resolved.toString();
    if (fullUrl === currentNormalized || visited.has(fullUrl)) return;
    if (!isAllowedDetailUrl(fullUrl, currentPageUrl)) return;
    if (detectNetdiskProvider(fullUrl) !== 'unknown') return;
    if (DETAIL_EXCLUDE_EXT_RE.test(resolved.pathname)) return;

    const hasPageParam = /[?&](?:page|p|pn|paged|pageno|pageindex|curpage|cp|pg)=\d+/i.test(resolved.search)
      || /(?:\/page[/_-]|[_-]p)\d+(?:\/|\.(?:html?|php|aspx?|jsp)|$)/i.test(resolved.pathname);
    const sameSearchPath = resolved.pathname.toLowerCase() === baseObj.pathname.toLowerCase();
    const targetPageNum = hasPageParam ? extractPageNumberFromUrl(resolved) : 0;

    // 已到末页时，部分站点“下一页”仍指向当前页或第 1 页，必须硬拦截防死循环
    if (hasPageParam && targetPageNum <= currentPageNum) return;
    // 既不同路径也不带页码参数的普通导航链接，绝不误判为下一页
    if (!hasPageParam && !sameSearchPath) return;

    const cleanText = stripHtmlTags(rawText).replace(/^[\[\(【（\s]+|[\]\)】）\s]+$/g, '');
    const relLower = String(relAttr || '').toLowerCase();
    if (/(?:上一页|上页|前页|首页|第一页|末页|尾页|prev|previous|first|last)/i.test(cleanText)) return;

    let score = 0;
    if (/\bnext\b/.test(relLower) && (hasPageParam || sameSearchPath)) {
      score = 120;
    } else if (/^(?:下一页|下页|后页|下頁|next(?:\s*page)?|›|»|>)$/i.test(cleanText)) {
      score = hasPageParam ? 105 : 90;
    } else if (
      hasPageParam &&
      targetPageNum === nextPageNum &&
      (cleanText === String(nextPageNum) || cleanText === `第${nextPageNum}页` || sameSearchPath)
    ) {
      score = 80;
    }

    if (score < 75) return;
    if (sameSearchPath) score += 10;
    if (targetPageNum === nextPageNum) score += 15;
    candidates.push({ url: fullUrl, score });
  };

  // 1. <link rel="next" href="...">
  const linkRe = /<link\b([^>]*)>/gi;
  let lm;
  while ((lm = linkRe.exec(rawHtml)) !== null) {
    const rel = readHtmlAttr(lm[1], 'rel');
    if (/\bnext\b/i.test(rel)) {
      consider(readHtmlAttr(lm[1], 'href'), '', rel);
    }
  }

  // 2. <a href="...">下一页 / 2 / Next</a>
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let am;
  while ((am = anchorRe.exec(cleaned)) !== null) {
    const hrefRaw = readHtmlAttr(am[1], 'href');
    if (!hrefRaw) continue;
    const rel = readHtmlAttr(am[1], 'rel');
    const titleAttr = readHtmlAttr(am[1], 'title');
    const innerText = stripHtmlTags(am[2]) || stripHtmlTags(titleAttr);
    consider(hrefRaw, innerText, rel);
  }

  if (candidates.length === 0) return '';
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].url;
}

/**
 * 通用多跳下载入口提取器（零硬编码任何域名）：
 * 当详情页本身未直接输出网盘链接时，自动识别同域「立即下载 / 安全下载 / 点击下载」按钮、
 * 嵌页 <iframe> 下载框架、表单 <form action> 以及 onclick / 脚本跳转 URL，用于最多 3 跳的渐进追踪。
 */
export function extractFollowUpDownloadUrls(html = '', pageUrl = '', { visited = new Set(), maxCount = 3 } = {}) {
  const rawHtml = String(html || '');
  if (!rawHtml || !pageUrl) return [];

  let baseObj;
  try {
    baseObj = new URL(pageUrl);
  } catch {
    return [];
  }
  const baseNormalized = `${baseObj.origin}${baseObj.pathname}${baseObj.search}`;
  const cleaned = sanitizeHtmlForFallback(rawHtml).replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, ' ');

  const results = [];
  const localSeen = new Set([baseNormalized]);

  const tryPush = (rawHref, score, label = '') => {
    const href = decodeHtmlEntities(String(rawHref || '').trim());
    if (!href || /^(?:#|javascript:|mailto:|tel:|data:|about:)/i.test(href)) return;
    let resolved;
    try {
      resolved = new URL(href, pageUrl);
    } catch {
      return;
    }
    resolved.hash = '';
    const fullUrl = resolved.toString();
    if (localSeen.has(fullUrl) || visited.has(fullUrl)) return;
    // 允许同域中转页；若本身直接就是网盘链接则也会由 parseCustomHtmlSearchResults 处理
    if (detectNetdiskProvider(fullUrl) !== 'unknown') return;
    if (!isAllowedDetailUrl(fullUrl, pageUrl)) return;
    if (DETAIL_EXCLUDE_EXT_RE.test(resolved.pathname)) return;
    if (DETAIL_EXCLUDE_URL_RE.test(`${resolved.pathname}${resolved.search}`)) return;
    if (resolved.pathname === '/' && !resolved.search) return;

    localSeen.add(fullUrl);
    results.push({ url: fullUrl, score, label: String(label || '').slice(0, 60) });
  };

  // 1. <a href="..."> 下载动作按钮/链接
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(cleaned)) !== null) {
    const attrs = m[1] || '';
    const href = readHtmlAttr(attrs, 'href');
    const text = stripHtmlTags(m[2]) || stripHtmlAttrTitle(attrs);
    const classOrId = `${readHtmlAttr(attrs, 'class')} ${readHtmlAttr(attrs, 'id')}`;
    if (text && FOLLOW_UP_EXCLUDE_TEXT_RE.test(text) && !FOLLOW_UP_DOWNLOAD_TEXT_RE.test(text)) continue;

    let score = 0;
    if (FOLLOW_UP_DOWNLOAD_TEXT_RE.test(text)) score += 70;
    if (/(?:安全下载|立即下载|网盘下载|高速下载|下载地址|获取链接)/i.test(text)) score += 25;
    if (FOLLOW_UP_DOWNLOAD_URL_RE.test(href)) score += 45;
    if (/(?:down|download|dl-btn|btn-down)/i.test(classOrId)) score += 25;
    if (score >= 45) {
      tryPush(href, score, text || '下载入口');
    }
  }

  // 2. <iframe src="..."> 同域下载中转框架
  const iframeRe = /<iframe\b([^>]*)>/gi;
  while ((m = iframeRe.exec(cleaned)) !== null) {
    const src = readHtmlAttr(m[1], 'src');
    if (!src) continue;
    if (FOLLOW_UP_DOWNLOAD_URL_RE.test(src) || /(?:pan|soft|file|show|url|link)/i.test(src)) {
      tryPush(src, 80, 'iframe下载框架');
    }
  }

  // 3. <form action="..."> 下载确认表单（仅限 GET 或无敏感写副作用的下载动作）
  const formRe = /<form\b([^>]*)>/gi;
  while ((m = formRe.exec(cleaned)) !== null) {
    const action = readHtmlAttr(m[1], 'action');
    const method = (readHtmlAttr(m[1], 'method') || 'GET').toUpperCase();
    if (method === 'GET' && action && FOLLOW_UP_DOWNLOAD_URL_RE.test(action)) {
      tryPush(action, 55, '下载表单');
    }
  }

  // 4. onclick / 内联脚本中的显式同域下载跳转（window.open / location.href / ajax url）
  const jsJumpRe =
    /(?:window\.open|location\.href\s*=|location\.replace|openDownload|downUrl\s*=|\$\.(?:get|load))\s*\(?\s*["']([^"'\s<>]+)["']/gi;
  while ((m = jsJumpRe.exec(rawHtml)) !== null) {
    const candidate = m[1] || '';
    if (FOLLOW_UP_DOWNLOAD_URL_RE.test(candidate)) {
      tryPush(candidate, 65, '脚本下载跳转');
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, Math.max(1, Number(maxCount || 3)));
}

/** 获取原始字节 HTML 响应（防止 GBK 站点字节被提前按 UTF-8 破坏） */
async function fetchBinaryHtml(targetUrl, { headers = {}, timeoutMs = 12000, httpClient = defaultHttpClient } = {}) {
  const raw = await httpClient(targetUrl, {
    method: 'GET',
    headers,
    timeoutMs,
    redirect: 'follow',
  });
  const status = Number(raw?.status ?? 200);
  const ok = raw?.ok !== undefined ? Boolean(raw.ok) : status >= 200 && status < 300;
  const contentType = readHeader(raw?.headers, 'content-type') || '';
  const finalUrl = String(raw?.url || targetUrl);

  let buffer = null;
  if (Buffer.isBuffer(raw?.buffer)) {
    buffer = raw.buffer;
  } else if (raw?.buffer instanceof Uint8Array) {
    buffer = Buffer.from(raw.buffer);
  } else if (typeof raw?.arrayBuffer === 'function') {
    const ab = await raw.arrayBuffer();
    buffer = Buffer.from(ab);
  } else if (Buffer.isBuffer(raw?.body)) {
    buffer = raw.body;
  } else if (raw?.body instanceof Uint8Array) {
    buffer = Buffer.from(raw.body);
  } else if (typeof raw?.text === 'function') {
    const t = await raw.text();
    buffer = Buffer.from(String(t || ''), 'utf8');
  } else if (typeof raw?.body === 'string') {
    buffer = Buffer.from(raw.body, 'utf8');
  } else {
    buffer = Buffer.alloc(0);
  }

  return { ok, status, contentType, finalUrl, buffer, headers: raw?.headers || {} };
}

function buildCustomHtmlRequestUrl(template = '', keyword = '', charset = 'utf-8') {
  const tpl = String(template || '').trim();
  const encoded = encodeKeywordForCharset(keyword, charset);
  if (/\{keyword\}|\{query\}/i.test(tpl)) {
    return tpl.replace(/\{keyword\}|\{query\}/gi, encoded);
  }
  const sep = tpl.includes('?') ? '&' : '?';
  return `${tpl}${sep}keyword=${encoded}`;
}

/**
 * 批量清洗并去重 Telegram 公开频道用户名清单（支持 @xxx / https://t.me/xxx / https://t.me/s/xxx / 换行逗号混排）。
 * 开源版严格零硬编码任何第三方或灰产频道，所有频道必须由用户显式导入。
 */
export function parseTelegramChannelList(input = '') {
  const rawTokens = Array.isArray(input)
    ? input.flatMap((v) => String(v || '').split(/[\r\n,，;；\s]+/))
    : String(input || '').split(/[\r\n,，;；\s]+/);

  const channels = [];
  const invalid = [];
  const seen = new Set();

  for (const raw of rawTokens) {
    const token = String(raw || '').trim();
    if (!token) continue;
    let candidate = token
      .replace(/^https?:\/\/(?:t\.me|telegram\.me|telegram\.dog)\/(?:s\/)?/i, '')
      .replace(/^(?:t\.me|telegram\.me|telegram\.dog)\/(?:s\/)?/i, '')
      .replace(/^@+/, '')
      .split(/[/?#]/)[0]
      .trim();

    if (/^[A-Za-z][A-Za-z0-9_]{3,63}$/.test(candidate)) {
      const lower = candidate.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        channels.push(candidate);
      }
    } else {
      invalid.push(token);
    }
  }
  return { channels, invalid };
}

/** 原生零依赖可选 HTTP/HTTPS 代理请求（支持 CONNECT HTTPS 隧道，绝不引入第三方代理库） */
async function fetchTextWithOptionalProxy(targetUrl, { headers = {}, timeoutMs = 12000, proxyUrl = '', httpClient = defaultHttpClient } = {}) {
  const cleanProxy = String(proxyUrl || '').trim();
  if (httpClient !== defaultHttpClient || !cleanProxy) {
    const raw = await httpClient(targetUrl, {
      method: 'GET',
      headers,
      timeoutMs,
      ...(cleanProxy ? { proxyUrl: cleanProxy } : {}),
    });
    return readHttpResponse(raw);
  }

  const target = new URL(targetUrl);
  const proxy = new URL(cleanProxy);
  const effectiveTimeout = Math.max(1500, Number(timeoutMs || 12000));
  const proxyAuth =
    proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : '';

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => done(new Error(`代理抓取超时 (${effectiveTimeout}ms)`)), effectiveTimeout);

    if (target.protocol === 'https:') {
      const targetPort = Number(target.port || 443);
      const connectReq = http.request({
        host: proxy.hostname,
        port: Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80)),
        method: 'CONNECT',
        path: `${target.hostname}:${targetPort}`,
        headers: {
          Host: `${target.hostname}:${targetPort}`,
          ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
        },
      });
      connectReq.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          done(new Error(`代理 CONNECT 隧道建立失败 HTTP ${res.statusCode}`));
          return;
        }
        const tlsSocket = tls.connect({ socket, servername: target.hostname });
        const req = https.request(
          {
            hostname: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method: 'GET',
            headers: { Host: target.host, ...headers },
            createConnection: () => tlsSocket,
          },
          (resp) => {
            const chunks = [];
            resp.on('data', (c) => chunks.push(c));
            resp.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              const status = Number(resp.statusCode || 0);
              done(null, { ok: status >= 200 && status < 300, status, text, json: null, headers: resp.headers || {} });
            });
          }
        );
        req.on('error', (err) => done(err));
        req.end();
      });
      connectReq.on('error', (err) => done(err));
      connectReq.end();
    } else {
      const req = http.request(
        {
          host: proxy.hostname,
          port: Number(proxy.port || 80),
          method: 'GET',
          path: target.toString(),
          headers: {
            Host: target.host,
            ...headers,
            ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
          },
        },
        (resp) => {
          const chunks = [];
          resp.on('data', (c) => chunks.push(c));
          resp.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = Number(resp.statusCode || 0);
            done(null, { ok: status >= 200 && status < 300, status, text, json: null, headers: resp.headers || {} });
          });
        }
      );
      req.on('error', (err) => done(err));
      req.end();
    }
  });
}

/** 解析 https://t.me/s/<channel>?q=<keyword> 公开频道 HTML 中的消息与 12+ 种网盘链接 */
export function parseTelegramChannelHtml(html = '', { channel = '', sourceId = '', sourceName = '' } = {}) {
  const rawHtml = String(html || '');
  if (!rawHtml) return [];
  const hits = [];
  const seen = new Set();

  // 按 tgme_widget_message_wrap 分块解析，无Wrap时回退全文
  const blocks = rawHtml.split(/<div\b[^>]*class\s*=\s*["'][^"']*tgme_widget_message_wrap[^"']*["'][^>]*>/i);
  const segments = blocks.length > 1 ? blocks.slice(1) : [rawHtml];

  for (const seg of segments) {
    const timeMatch = /<time\b[^>]*datetime\s*=\s*["']([^"']+)["'][^>]*>/i.exec(seg);
    const publishedAt = timeMatch ? timeMatch[1].trim() : '';

    const textDivMatch = /<div\b[^>]*class\s*=\s*["'][^"']*tgme_widget_message_text[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(seg);
    const bodyHtml = textDivMatch ? textDivMatch[1] : seg;

    // 保留换行语义的纯文本（供首行标题与提取码上下文提取）
    const plainWithLines = stripHtmlTags(bodyHtml.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(?:p|div|li)>/gi, '\n'));
    const lines = plainWithLines
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^https?:\/\/\S+$/i.test(l));
    const fallbackTitle = (lines[0] || `Telegram @${channel} 分享资源`).replace(/^(?:名称|标题|资源)[:：\s]*/i, '').slice(0, 180);

    // 提取消息内全部 <a href> 完整链接（防 TG 显示缩写截断）并拼回上下文一起解析提取码
    const hrefs = [];
    const aRe = /<a\b[^>]*href\s*=\s*["'](https?:\/\/[^"'\s<>]+)["'][^>]*>/gi;
    let am;
    while ((am = aRe.exec(bodyHtml)) !== null) {
      const u = cleanShareUrl(decodeHtmlEntities(am[1]));
      if (u && detectNetdiskProvider(u) !== 'unknown') hrefs.push(u);
    }

    const combinedText = `${plainWithLines}\n${hrefs.join('\n')}`;
    const extracted = extractLinksFromText(combinedText);
    for (const item of extracted) {
      const shareUrl = cleanShareUrl(item.shareUrl);
      const key = buildDedupKey(shareUrl);
      if (!shareUrl || seen.has(key)) continue;
      seen.add(key);

      const candidateTitle =
        item.inferredTitle && item.inferredTitle.length >= 2 && !/^https?:\/\//i.test(item.inferredTitle)
          ? item.inferredTitle
          : fallbackTitle;

      const hit = normalizeSearchHit(
        {
          title: candidateTitle,
          shareUrl,
          passcode: item.passcode || '',
          provider: item.provider,
          updatedAt: publishedAt,
          summary: plainWithLines.slice(0, 220),
          subSource: `tg:@${channel}`,
          channelName: `@${channel}`,
        },
        { sourceId, sourceName }
      );
      if (hit) hits.push(hit);
    }
  }
  return hits;
}

const CATEGORY_RULES = [
  { id: 'ppt', re: /(ppt|pptx|演示文稿|幻灯片|汇报模板|述职)/i },
  { id: 'courseware', re: /(课件|教案|教材|讲义|网课|训练营|公开课|真题|题库|考研|考公|笔记|教程)/i },
  { id: 'document', re: /(pdf|文档|手册|电子书|白皮书|论文|合同|规范|指南|epub|docx|excel|小说)/i },
  { id: 'toolkit', re: /(软件|工具包|插件|脚本|源码|模板|素材|字体|笔刷|工作流|mcp|skill|comfyui|python|docker)/i },
  { id: 'video_series', re: /(视频|合集|教程视频|mp4|mkv|全集|纪录片|课程视频|动漫|漫剧|短剧|番剧|季全|1080p|4k)/i },
  { id: 'archive', re: /(合集包|压缩包|资料库|zip|7z|归档)/i },
];

const HTML_ENTITY_MAP = Object.freeze({
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&middot;': '·',
  '&mdash;': '—',
  '&ndash;': '–',
  '&hellip;': '…',
});

/** 解码常见 HTML 实体 */
export function decodeHtmlEntities(raw = '') {
  return String(raw || '')
    .replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp|middot|mdash|ndash|hellip);/gi, (m) => HTML_ENTITY_MAP[m.toLowerCase()] ?? m)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

/** 严格去除所有 HTML 标签与脚本样式区块，输出干净纯文本 */
export function stripHtmlTags(raw = '') {
  const withoutBlocks = String(raw || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  // 行内强调/高亮标签（如搜索命中词 <font color=red>关键词</font> / <em> / <b> / <strong>）直接剥离，不插入多余空格撕裂中文标题；
  // 保留 <span> 标签作为空格分隔，避免相邻 <span class="time">2025-07-02</span><span class="size">500 MB</span> 粘连成 2025-07-02500 MB！
  const withoutInline = withoutBlocks.replace(/<\/?(?:font|em|b|strong|mark|i|u)\b[^>]*>/gi, '');
  const withoutTags = withoutInline.replace(/<\/?[a-z][^>]*>/gi, ' ').replace(/[<>]/g, ' ');
  return decodeHtmlEntities(withoutTags)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 规范化网盘提供方标识（URL 识别优先，其次匹配中英文网盘名称） */
export function normalizeProviderName(rawProvider = '', shareUrl = '') {
  const cleanUrl = String(shareUrl || '').trim();
  const byUrl = detectNetdiskProvider(cleanUrl);
  if (byUrl && byUrl !== 'unknown') return byUrl;
  if (/^magnet:\?/i.test(cleanUrl)) return 'magnet';

  const text = String(rawProvider || '').trim().toLowerCase();
  if (!text) return 'unknown';
  if (text.includes('夸克') || text.includes('quark') || text.includes('kuake')) return 'quark';
  if (text.includes('百度') || text.includes('baidu') || text.includes('bdpan')) return 'baidu';
  if (text === 'uc' || text.includes('uc网盘') || text.includes('uc云盘') || text.includes('ucdrive')) return 'uc';
  if (text.includes('迅雷') || text.includes('xunlei') || text.includes('thunder')) return 'xunlei';
  if (text.includes('阿里') || text.includes('aliyun') || text.includes('alipan')) return 'aliyun';
  if (text.includes('移动') || text.includes('彩云') || text.includes('139') || text.includes('caiyun') || text.includes('cmcc')) return 'caiyun';
  if (text.includes('123')) return '123pan';
  if (text.includes('蓝奏') || text.includes('lanzou')) return 'lanzou';
  if (text.includes('天翼') || text.includes('189') || text.includes('tianyi') || text.includes('ctyun')) return 'tianyi';
  if (text.includes('115')) return '115';
  if (text.includes('光鸭') || text.includes('guangya')) return 'guangya';
  if (text.includes('悟空') || text.includes('wukong')) return 'wukong';
  if (text.includes('pikpak')) return 'pikpak';
  if (text.includes('google') || text.includes('gdrive') || text.includes('谷歌')) return 'google_drive';
  if (text.includes('磁力') || text.includes('magnet') || text.includes('bt')) return 'magnet';
  return text === '其他' || text === 'other' ? 'unknown' : text;
}

/** 清理分享链接尾部孤立查询符号及非 SPA 路由伪 hash（如 ?pwd=h5ad# / #密码:coda） */
function cleanShareUrl(rawUrl = '') {
  return sanitizeExtractedShareUrl(rawUrl);
}

/** 构造 URL 去重键（规范化尾部无效符号，保留移动云盘等有效 hash 路由） */
function buildDedupKey(shareUrl = '') {
  return cleanShareUrl(shareUrl).replace(/#\/list\/share$/i, '');
}

/**
 * 将标准 Pan-Relay 元组或对象记录规整为统一原始对象。
 * 标准 Pan-Relay SSE 元组结构：
 * [sourceTag, title, url, netdiskName, updatedAt, description, coverUrl, channelKind, channelId, channelName, extraMeta]
 */
export function parsePanRelayRecord(item) {
  if (!item) return null;
  if (Array.isArray(item)) {
    const sourceTag = String(item[0] || '').trim();
    const title = String(item[1] || '').trim();
    const shareUrl = String(item[2] || '').trim();
    const netdiskName = String(item[3] || '').trim();
    const updatedAt = String(item[4] || '').trim();
    const description = String(item[5] || '').trim();
    const channelName = String(item[9] || '').trim();
    const extraMeta = item[10] && typeof item[10] === 'object' ? item[10] : {};
    if (!shareUrl) return null;

    const metaPwd =
      extraMeta.passCode ||
      extraMeta.passcode ||
      extraMeta.password ||
      extraMeta.pwd ||
      extraMeta.code ||
      extraMeta.pa ||
      extraMeta.link_attributes?.pa ||
      '';
    const metaSize =
      extraMeta.sizeText ||
      extraMeta.size_text ||
      extraMeta.file_size_text ||
      extraMeta.size ||
      extraMeta.file_size ||
      extraMeta.fileSize ||
      extraMeta.sizeBytes ||
      '';
    const metaSizeBytes = Number(extraMeta.sizeBytes || extraMeta.size_bytes || (typeof extraMeta.size === 'number' ? extraMeta.size : 0) || 0);
    const metaDesc = extraMeta.description || extraMeta.search_card_text || '';
    const metaKeywords = extraMeta.keywords || '';
    const metaUpdated =
      extraMeta.updatetime ||
      extraMeta.updatedAt ||
      extraMeta.updated_at ||
      extraMeta.publishedAt ||
      extraMeta.published_at ||
      extraMeta.datetime ||
      extraMeta.create_time ||
      '';
    const finalUpdated = updatedAt || String(metaUpdated || '').trim();

    return {
      title: title || extraMeta.note || extraMeta.title || '',
      shareUrl,
      provider: netdiskName || extraMeta.downtype || '',
      passcode: String(metaPwd || '').trim(),
      sizeText: typeof metaSize === 'number' ? '' : String(metaSize || '').trim(),
      sizeBytes: metaSizeBytes > 0 ? metaSizeBytes : 0,
      publishedAt: finalUpdated,
      updatedAt: finalUpdated,
      summary: description || String(metaDesc || '').trim(),
      keywords: String(metaKeywords || '').trim(),
      subSource: sourceTag,
      channelName,
    };
  }

  if (typeof item === 'object') {
    const shareUrl = item.shareUrl || item.share_url || item.url || item.link || item.href || '';
    if (!shareUrl) return null;
    const rawSizeField = item.sizeText || item.size_text || item.file_size_text || item.size || item.file_size || item.fileSize || '';
    const rawSizeBytes = Number(item.sizeBytes || item.size_bytes || (typeof item.size === 'number' ? item.size : 0) || 0);
    const rawUpdated =
      item.publishedAt ||
      item.published_at ||
      item.updatedAt ||
      item.updated_at ||
      item.datetime ||
      item.time ||
      item.date ||
      item.createdAt ||
      item.created_at ||
      '';
    return {
      title: item.title || item.name || item.note || item.fileName || '',
      shareUrl,
      provider: item.provider || item.netdisk_name || item.netdisk || item.pan || item.cloud || item.cloud_type || item.type || '',
      passcode: item.passCode || item.passcode || item.password || item.pwd || item.code || item.extractCode || '',
      sizeText: typeof rawSizeField === 'number' ? '' : String(rawSizeField || '').trim(),
      sizeBytes: rawSizeBytes > 0 ? rawSizeBytes : 0,
      publishedAt: String(item.publishedAt || item.published_at || rawUpdated || '').trim(),
      updatedAt: String(item.updatedAt || item.updated_at || rawUpdated || '').trim(),
      category: item.category || item.type_name || '',
      summary: item.summary || item.description || '',
      keywords: item.keywords || '',
      subSource: item.subSource || item.source || '',
      channelName: item.channelName || item.channel || '',
      tags: item.tags,
      subItems: Array.isArray(item.subItems) ? item.subItems : Array.isArray(item.sub_items) ? item.sub_items : [],
      subItemsCount: Number(item.subItemsCount ?? item.collectionCount ?? (Array.isArray(item.subItems) ? item.subItems.length : 0)),
      fileCount: Number(item.fileCount ?? item.file_count ?? 0),
      isCollectionMatch: Boolean(item.isCollectionMatch),
      matchedSubItem: String(item.matchedSubItem || ''),
      collectionTitle: String(item.collectionTitle || ''),
    };
  }
  return null;
}

/** 净化 HTML 回退内容：彻底剥离脚本、样式、导航、页脚以及热搜按钮区域 */
export function sanitizeHtmlForFallback(rawHtml = '') {
  return String(rawHtml || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, ' ')
    // 严格剔除热搜/推荐词按钮与热搜容器，杜绝热搜区干扰正常搜索结果
    .replace(/<button\b[^>]*class\s*=\s*["'][^"']*(?:hot-word|hot-search|recommend-word|hot-tag)[^"']*["'][^>]*>[\s\S]*?<\/button>/gi, ' ')
    .replace(/<button\b[^>]*data-keyword\s*=\s*["'][^"']*["'][^>]*>[\s\S]*?<\/button>/gi, ' ')
    .replace(/<(?:div|section|aside|ul)\b[^>]*(?:id|class)\s*=\s*["'][^"']*(?:hot-search|hot-word|hot-words|hot-list|recommend-search)[^"']*["'][^>]*>[\s\S]*?<\/(?:div|section|aside|ul)>/gi, ' ');
}

export function inferResourceCategory(title = '', hint = '') {
  const explicit = String(hint || '').trim().toLowerCase();
  if (['courseware', 'ppt', 'document', 'toolkit', 'video_series', 'archive', 'other'].includes(explicit)) {
    return explicit;
  }
  const text = `${title} ${hint}`;
  for (const r of CATEGORY_RULES) {
    if (r.re.test(text)) return r.id;
  }
  // 兼容 heyang-pan-hub (so.heyangai.com) 的三大垂直分区编码
  if (explicit === 'biz_media') return 'courseware';
  if (explicit === 'novel_comic') return 'document';
  if (explicit === 'ai_office') return 'document';
  return 'other';
}

/** 简易点路径/数组下标提取器（如 data.items、result[0].list） */
export function extractByPath(obj, expr = '') {
  const pathStr = String(expr || '').trim();
  if (!pathStr || pathStr === '.') return obj;
  const tokens = pathStr
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean);
  let curr = obj;
  for (const tok of tokens) {
    if (curr === null || curr === undefined) return undefined;
    curr = curr[tok];
  }
  return curr;
}

function normalizeSearchHit(rawInput, { sourceId, sourceName } = {}) {
  const raw = parsePanRelayRecord(rawInput);
  if (!raw) return null;
  const shareUrl = cleanShareUrl(raw.shareUrl);
  if (!shareUrl) return null;

  const provider = normalizeProviderName(raw.provider, shareUrl);
  const parsedUrl = parseShareUrlMultiDisk(shareUrl);
  const rawTitle = stripHtmlTags(raw.title || '');
  const title = rawTitle && !/^https?:\/\/\S+$/i.test(rawTitle) ? rawTitle.slice(0, 220) : '未命名资源';
  const passcode = stripHtmlTags(raw.passcode || parsedUrl.passcode || '').slice(0, 16);
  const summary = stripHtmlTags(raw.summary || '').slice(0, 240);

  // 体积统一规整：显式 sizeBytes / sizeText 优先；缺失时自动从标题与摘要补全（如 1.2GB / 350M / 2.5G）
  let sizeBytes = Math.max(0, Number(raw.sizeBytes || 0));
  let sizeText = stripHtmlTags(raw.sizeText || '').slice(0, 64);
  if (sizeText) {
    const parsedSz = parseSizeTextToBytes(sizeText);
    if (parsedSz.sizeBytes > 0) {
      if (!sizeBytes) sizeBytes = parsedSz.sizeBytes;
      sizeText = parsedSz.sizeText || sizeText;
    }
  } else if (sizeBytes > 0) {
    sizeText = formatShareBytesHuman(sizeBytes);
  } else {
    const inferredSz = extractSizeFromText(`${title} ${summary}`);
    if (inferredSz.sizeBytes > 0) {
      sizeBytes = inferredSz.sizeBytes;
      sizeText = inferredSz.sizeText;
    }
  }

  // 日期统一规整：publishedAt / updatedAt 互补，缺失时从摘要安全提取显式日期
  const rawPub = stripHtmlTags(raw.publishedAt || raw.updatedAt || '').slice(0, 64);
  const rawUpd = stripHtmlTags(raw.updatedAt || raw.publishedAt || '').slice(0, 64);
  const normPub = normalizeShareTimestamp(rawPub) || extractDateFromText(rawPub) || rawPub;
  const normUpd = normalizeShareTimestamp(rawUpd) || extractDateFromText(rawUpd) || rawUpd;
  const fallbackSummaryDate = !normPub && !normUpd ? extractDateFromText(summary) : '';
  const publishedAt = normPub || normUpd || fallbackSummaryDate;
  const updatedAt = normUpd || normPub || fallbackSummaryDate;

  const keywords = stripHtmlTags(raw.keywords || '').slice(0, 240);
  const subSource = stripHtmlTags(raw.subSource || '').slice(0, 64);
  const channelName = stripHtmlTags(raw.channelName || '').slice(0, 80);

  return {
    id: createId('hit'),
    title,
    shareUrl,
    passcode,
    passCode: passcode,
    provider,
    category: inferResourceCategory(title, raw.category || ''),
    sizeText,
    ...(sizeBytes > 0 ? { sizeBytes } : {}),
    publishedAt,
    updatedAt,
    summary,
    sourceId,
    sourceName,
    subSource,
    channelName,
    tags: Array.isArray(raw.tags) ? raw.tags.map((t) => stripHtmlTags(String(t))).filter(Boolean) : [],
    ...(Array.isArray(raw.subItems) && raw.subItems.length > 0 ? { subItems: raw.subItems.slice(0, 200) } : {}),
    ...(Number(raw.subItemsCount || 0) > 0 ? { subItemsCount: Number(raw.subItemsCount) } : {}),
    ...(Number(raw.fileCount || 0) > 0 ? { fileCount: Number(raw.fileCount) } : {}),
    ...(raw.isCollectionMatch ? { isCollectionMatch: true } : {}),
    ...(raw.matchedSubItem ? { matchedSubItem: stripHtmlTags(raw.matchedSubItem).slice(0, 160) } : {}),
    ...(raw.collectionTitle ? { collectionTitle: stripHtmlTags(raw.collectionTitle).slice(0, 180) } : {}),
    checkStatus: 'unchecked',
    alive: null,
    _complianceKeywords: keywords,
  };
}

function stripInternalHitFields(hit) {
  if (!hit || typeof hit !== 'object') return hit;
  const { _complianceKeywords: _ignore, ...clean } = hit;
  return clean;
}

function isPriorityNetdiskProvider(provider = '') {
  return Boolean(provider && provider !== 'unknown' && provider !== 'magnet');
}

export const OFFICIAL_DEFAULT_HUB_SOURCE = Object.freeze({
  id: 'src_heyang_official_hub',
  name: '禾杨智绘 · 聚合搜盘（官方默认·可随时关闭/改删）',
  type: 'pansou_json',
  baseUrl: 'https://so.heyangai.com',
  priority: 1,
  timeoutMs: 12000,
  isOfficialDefault: true,
  recommended: true,
});

export function parsePanBotShareSiteUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    const cleanPath = u.pathname.replace(/\/+$/, '');
    const m = cleanPath.match(/^\/(u|s)\/([A-Za-z0-9_-]{3,48})$/);
    if (!m) return null;
    return {
      origin: u.origin,
      mode: m[1] === 'u' ? 'user' : 'code',
      id: m[2],
      canonicalUrl: `${u.origin}/${m[1]}/${m[2]}`,
    };
  } catch {
    return null;
  }
}

function normalizePanBotDriveType(rawType = '') {
  const t = String(rawType || '').trim().toLowerCase();
  if (t === 'cmcc' || t === '139' || t === 'mobile') return 'caiyun';
  if (t === 'alipan' || t === 'ali') return 'aliyun';
  if (t === 'pan115') return '115';
  if (t === 'pan123') return '123';
  return t;
}

function splitPanBotTitleAndSummary(rawTitle = '', rawDesc = '') {
  const lines = String(rawTitle || '')
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter((x) => x && !/^[-_=*~·—•=+]{2,}$/.test(x));
  const title = (lines[0] || String(rawTitle || '').trim()).slice(0, 220);
  const extra = lines.slice(1).join(' ');
  const summary = [extra, String(rawDesc || '').trim()].filter(Boolean).join(' ').slice(0, 240);
  return { title, summary };
}

export class SearchGateway {
  constructor({ db, vault, library = null, httpClient = null, eventBus = null } = {}) {
    this.db = db;
    this.vault = vault;
    this.library = library;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this.eventBus = eventBus;
    this._detailResolveCache = new Map();
    this._panBotCodeCache = new Map();
  }

  /**
   * 仅首次启动预置官方公开合规聚合源（开源透明：一旦用户主动删除或关闭，重启绝不自动复活）。
   * 幂等迁移：若老库中现存 src_heyang_official_hub 的 priority 仍为旧默认 100，仅将其提升为 1（绝不触碰 enabled 或其他源）。
   */
  ensureOfficialDefaultSource() {
    if (!this.db) return false;
    let seeded = false;
    if (this.db.getPreference('officialDefaultSourceSeeded') !== true) {
      const existing = this.db.db
        .prepare('SELECT id FROM search_sources WHERE id = ? OR base_url = ? LIMIT 1')
        .get(OFFICIAL_DEFAULT_HUB_SOURCE.id, OFFICIAL_DEFAULT_HUB_SOURCE.baseUrl);
      if (!existing) {
        const ts = nowIso();
        this.db.db
          .prepare(
            `INSERT INTO search_sources
             (id, name, type, base_url, api_key_enc, api_key_hint, headers_json, mapping_json, enabled, priority, timeout_ms, last_status, last_message, created_at, updated_at)
             VALUES (?, ?, ?, ?, '', '', '{}', '{"officialDefault":true}', 1, ?, ?, 'idle', '官方公共合规资料聚合源（可随时停用、编辑或删除）', ?, ?)`
          )
          .run(
            OFFICIAL_DEFAULT_HUB_SOURCE.id,
            OFFICIAL_DEFAULT_HUB_SOURCE.name,
            OFFICIAL_DEFAULT_HUB_SOURCE.type,
            OFFICIAL_DEFAULT_HUB_SOURCE.baseUrl,
            OFFICIAL_DEFAULT_HUB_SOURCE.priority,
            OFFICIAL_DEFAULT_HUB_SOURCE.timeoutMs,
            ts,
            ts
          );
        seeded = true;
      }
      this.db.setPreference('officialDefaultSourceSeeded', true);
    }

    if (this.db.getPreference('officialDefaultSourcePriorityV2Migrated') !== true) {
      this.db.db
        .prepare('UPDATE search_sources SET priority = ?, updated_at = ? WHERE id = ? AND priority = 100')
        .run(OFFICIAL_DEFAULT_HUB_SOURCE.priority, nowIso(), OFFICIAL_DEFAULT_HUB_SOURCE.id);
      this.db.setPreference('officialDefaultSourcePriorityV2Migrated', true);
    }

    return seeded;
  }

  setLibrary(library) {
    this.library = library;
  }

  _serializeSource(row) {
    if (!row) return null;
    const rawMapping = safeJsonParse(row.mapping_json, {});
    const { cookieEnc: _omitCookieEnc, cookie: _omitPlainCookie, ...safeMapping } = rawMapping || {};
    const channels = Array.isArray(safeMapping?.channels) ? safeMapping.channels : [];
    const proxyUrl = String(safeMapping?.proxyUrl || '').trim();
    const hasCookie = Boolean(rawMapping?.cookieEnc);
    const cookieHint = String(rawMapping?.cookieHint || '').trim();
    const searchUrlTemplate = String(
      safeMapping?.searchUrlTemplate || (row.type === 'custom_html' ? row.base_url : '')
    ).trim();
    const siteUrl = String(safeMapping?.siteUrl || '').trim();
    const charset = normalizeCustomCharset(safeMapping?.charset || 'auto');
    const queryEncoding = normalizeCustomQueryEncoding(safeMapping?.queryEncoding || 'auto');
    const followDetailPages = safeMapping?.followDetailPages !== false;
    const sampleKeyword = String(safeMapping?.sampleKeyword || '').trim();
    const safeHeaders = safeJsonParse(row.headers_json, {});
    if (safeHeaders && typeof safeHeaders === 'object') {
      delete safeHeaders.Cookie;
      delete safeHeaders.cookie;
    }

    const configView =
      row.type === 'custom_html'
        ? {
            searchUrlTemplate,
            siteUrl,
            charset,
            queryEncoding,
            followDetailPages,
            sampleKeyword,
            hasCookie,
            cookieHint,
          }
        : row.type === 'telegram_channels'
          ? { channels, proxyUrl }
          : safeMapping;

    const isOfficialDefault =
      row.id === OFFICIAL_DEFAULT_HUB_SOURCE.id ||
      Boolean(safeMapping?.officialDefault) ||
      trimTrailingSlash(String(row.base_url || '')).toLowerCase() === OFFICIAL_DEFAULT_HUB_SOURCE.baseUrl;
    const recommended = isOfficialDefault || Boolean(safeMapping?.recommended);

    return {
      id: row.id,
      name: row.name,
      type: row.type,
      baseUrl: row.base_url,
      isOfficialDefault,
      recommended,
      hasApiKey: Boolean(row.api_key_enc),
      apiKeyHint: row.api_key_hint || '',
      hasCookie,
      cookieHint,
      searchUrlTemplate,
      siteUrl,
      charset,
      queryEncoding,
      followDetailPages,
      sampleKeyword,
      headers: safeHeaders,
      mapping: safeMapping,
      config: configView,
      channels,
      channelCount: channels.length,
      proxyUrl,
      enabled: Boolean(row.enabled),
      priority: Number(row.priority || 10),
      timeoutMs: Number(row.timeout_ms || 12000),
      lastStatus: row.last_status || 'idle',
      lastMessage: row.last_message || '',
      lastCheckedAt: row.last_checked_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  _decryptSourceCookie(row) {
    if (!row) return '';
    const mapping = safeJsonParse(row.mapping_json, {});
    if (mapping?.cookieEnc) {
      try {
        return String(this.vault.decrypt(mapping.cookieEnc) || '').trim();
      } catch {
        return '';
      }
    }
    return '';
  }

  /** 安全读取已有搜索源的本机解密 Cookie（仅限进程内部调用，严禁返回给前端或写日志） */
  getDecryptedSourceCookie(id) {
    return this._decryptSourceCookie(this.getSourceRow(id));
  }

  listSources({ enabledOnly = false } = {}) {
    const sql = enabledOnly
      ? 'SELECT * FROM search_sources WHERE enabled = 1 ORDER BY priority ASC, created_at ASC'
      : 'SELECT * FROM search_sources ORDER BY priority ASC, created_at ASC';
    return this.db.db.prepare(sql).all().map((r) => this._serializeSource(r));
  }

  getSourceRow(id) {
    return this.db.db.prepare('SELECT * FROM search_sources WHERE id = ?').get(String(id || '').trim()) || null;
  }

  createSource(input = {}) {
    const type = String(input.type || 'pan_relay').trim().toLowerCase();
    if (!VALID_SOURCE_TYPES.includes(type)) {
      throw new Error(`不支持的搜索源类型: ${type}（可选: ${VALID_SOURCE_TYPES.join(', ')}）`);
    }
    const cfg = input.config && typeof input.config === 'object' ? input.config : {};
    const mapping = {
      ...(input.mapping && typeof input.mapping === 'object' ? input.mapping : {}),
    };
    delete mapping.cookie;
    delete mapping.cookieEnc;

    const rawBaseUrl = String(input.baseUrl || input.base_url || '').trim();
    let baseUrl = type === 'telegram_channels' ? rawBaseUrl || 'https://t.me/s' : rawBaseUrl;
    const rawHeaders = { ...(input.headers && typeof input.headers === 'object' ? input.headers : {}) };
    const headerCookie = String(rawHeaders.Cookie || rawHeaders.cookie || '').trim();
    delete rawHeaders.Cookie;
    delete rawHeaders.cookie;

    if (type === 'telegram_channels') {
      const parsedChannels = parseTelegramChannelList(input.channels ?? input.channelsText ?? cfg.channels ?? mapping.channels ?? []);
      mapping.channels = parsedChannels.channels;
      if (input.proxyUrl !== undefined || cfg.proxyUrl !== undefined) {
        mapping.proxyUrl = String(input.proxyUrl ?? cfg.proxyUrl ?? '').trim();
      }
    } else if (type === 'custom_html') {
      const sampleKeyword = String(input.sampleKeyword ?? cfg.sampleKeyword ?? mapping.sampleKeyword ?? '').trim();
      let tpl = String(input.searchUrlTemplate ?? cfg.searchUrlTemplate ?? mapping.searchUrlTemplate ?? rawBaseUrl).trim();
      let siteUrl = String(input.siteUrl ?? cfg.siteUrl ?? mapping.siteUrl ?? '').trim();
      let charset = normalizeCustomCharset(input.charset ?? cfg.charset ?? mapping.charset ?? 'auto');
      let queryEncoding = normalizeCustomQueryEncoding(input.queryEncoding ?? cfg.queryEncoding ?? mapping.queryEncoding ?? 'auto');

      if (tpl && !/\{keyword\}|\{query\}/i.test(tpl)) {
        const inferred = inferSearchUrlTemplate(tpl, sampleKeyword);
        if (inferred.ok && inferred.template) {
          tpl = inferred.template;
          if (!siteUrl && inferred.siteUrl) siteUrl = inferred.siteUrl;
          if (charset === 'auto' && inferred.detectedCharset && inferred.detectedCharset !== 'auto') {
            charset = inferred.detectedCharset;
          }
          if (queryEncoding === 'auto' && inferred.queryEncoding && inferred.queryEncoding !== 'auto') {
            queryEncoding = inferred.queryEncoding;
          }
        }
      } else if (tpl) {
        tpl = tpl.replace(/\{query\}/gi, '{keyword}');
      }
      if (!siteUrl && tpl) {
        try {
          siteUrl = new URL(tpl.replaceAll('{keyword}', 'test')).origin;
        } catch {
          siteUrl = '';
        }
      }
      if (!tpl && siteUrl) tpl = siteUrl;
      if (!tpl) {
        throw new Error('个人资源站搜索模板或网站地址不能为空');
      }
      if (!/^https?:\/\//i.test(tpl)) {
        throw new Error('个人资源站地址必须以 http:// 或 https:// 开头');
      }

      baseUrl = tpl;
      mapping.searchUrlTemplate = tpl;
      mapping.siteUrl = siteUrl;
      mapping.charset = charset;
      mapping.queryEncoding = queryEncoding;
      mapping.followDetailPages =
        input.followDetailPages !== undefined
          ? Boolean(input.followDetailPages)
          : cfg.followDetailPages !== undefined
            ? Boolean(cfg.followDetailPages)
            : mapping.followDetailPages !== false;
      if (sampleKeyword) mapping.sampleKeyword = sampleKeyword;

      const rawCookie = String(input.cookie ?? cfg.cookie ?? headerCookie ?? '').trim();
      if (rawCookie) {
        mapping.cookieEnc = this.vault.encrypt(rawCookie);
        mapping.cookieHint = buildCredentialHint(rawCookie);
      }
    }

    if (!baseUrl) {
      throw new Error('搜索源地址 (baseUrl) 或本地清单路径不能为空');
    }

    const name = String(
      input.name ||
        (type === 'telegram_channels'
          ? 'Telegram 公开频道聚合'
          : type === 'custom_html'
            ? '个人资源站'
            : `${type} 搜索源`)
    ).trim();

    const id = createId('src');
    const ts = nowIso();
    const apiKey = String(input.apiKey || input.api_key || '').trim();
    const apiKeyEnc = apiKey ? this.vault.encrypt(apiKey) : '';
    const apiKeyHint = apiKey ? buildCredentialHint(apiKey) : '';

    this.db.db
      .prepare(
        `INSERT INTO search_sources (
          id, name, type, base_url, api_key_enc, api_key_hint, headers_json, mapping_json,
          enabled, priority, timeout_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        name,
        type,
        baseUrl,
        apiKeyEnc,
        apiKeyHint,
        JSON.stringify(rawHeaders),
        JSON.stringify(mapping),
        input.enabled === false ? 0 : 1,
        Number(input.priority ?? 10),
        Math.max(
          1000,
          Number(input.timeoutMs ?? input.timeout_ms ?? (parsePanBotShareSiteUrl(baseUrl) ? 20000 : 12000))
        ),
        ts,
        ts
      );

    this.db.logAudit({ actor: 'user', action: 'source.create', target: id, detail: { name, type, hasCookie: Boolean(mapping.cookieEnc) } });
    return this._serializeSource(this.getSourceRow(id));
  }

  updateSource(id, patch = {}) {
    const row = this.getSourceRow(id);
    if (!row) return null;
    const type = patch.type ? String(patch.type).trim().toLowerCase() : row.type;
    if (!VALID_SOURCE_TYPES.includes(type)) throw new Error(`不支持的搜索源类型: ${type}`);

    let apiKeyEnc = row.api_key_enc;
    let apiKeyHint = row.api_key_hint;
    if (patch.apiKey !== undefined || patch.api_key !== undefined) {
      const rawKey = String(patch.apiKey ?? patch.api_key ?? '').trim();
      apiKeyEnc = rawKey ? this.vault.encrypt(rawKey) : '';
      apiKeyHint = rawKey ? buildCredentialHint(rawKey) : '';
    }

    const existingMapping = safeJsonParse(row.mapping_json, {});
    const cfg = patch.config && typeof patch.config === 'object' ? patch.config : {};
    const nextMapping = patch.mapping !== undefined ? { ...(patch.mapping || {}) } : { ...existingMapping };
    delete nextMapping.cookie;
    if (existingMapping.cookieEnc && !nextMapping.cookieEnc) {
      nextMapping.cookieEnc = existingMapping.cookieEnc;
      nextMapping.cookieHint = existingMapping.cookieHint || '';
    }

    let nextHeadersJson = row.headers_json;
    let headerCookie = '';
    if (patch.headers !== undefined) {
      const cleanHdr = { ...(patch.headers || {}) };
      headerCookie = String(cleanHdr.Cookie || cleanHdr.cookie || '').trim();
      delete cleanHdr.Cookie;
      delete cleanHdr.cookie;
      nextHeadersJson = JSON.stringify(cleanHdr);
    }

    let nextBaseUrl = patch.baseUrl !== undefined ? String(patch.baseUrl).trim() : row.base_url;

    if (type === 'telegram_channels') {
      if (patch.channels !== undefined || patch.channelsText !== undefined) {
        const parsed = parseTelegramChannelList(patch.channels ?? patch.channelsText ?? []);
        nextMapping.channels = parsed.channels;
      }
      if (patch.proxyUrl !== undefined) {
        nextMapping.proxyUrl = String(patch.proxyUrl || '').trim();
      }
    } else if (type === 'custom_html') {
      const sampleKeyword =
        patch.sampleKeyword !== undefined || cfg.sampleKeyword !== undefined
          ? String(patch.sampleKeyword ?? cfg.sampleKeyword ?? '').trim()
          : String(existingMapping.sampleKeyword || '').trim();
      let tpl =
        patch.searchUrlTemplate !== undefined || cfg.searchUrlTemplate !== undefined
          ? String(patch.searchUrlTemplate ?? cfg.searchUrlTemplate ?? '').trim()
          : String(existingMapping.searchUrlTemplate || nextBaseUrl || '').trim();
      let siteUrl =
        patch.siteUrl !== undefined || cfg.siteUrl !== undefined
          ? String(patch.siteUrl ?? cfg.siteUrl ?? '').trim()
          : String(existingMapping.siteUrl || '').trim();
      let charset =
        patch.charset !== undefined || cfg.charset !== undefined
          ? normalizeCustomCharset(patch.charset ?? cfg.charset ?? 'auto')
          : normalizeCustomCharset(existingMapping.charset || 'auto');
      let queryEncoding =
        patch.queryEncoding !== undefined || cfg.queryEncoding !== undefined
          ? normalizeCustomQueryEncoding(patch.queryEncoding ?? cfg.queryEncoding ?? 'auto')
          : normalizeCustomQueryEncoding(existingMapping.queryEncoding || 'auto');

      if (tpl && !/\{keyword\}|\{query\}/i.test(tpl)) {
        const inferred = inferSearchUrlTemplate(tpl, sampleKeyword);
        if (inferred.ok && inferred.template) {
          tpl = inferred.template;
          if (!siteUrl && inferred.siteUrl) siteUrl = inferred.siteUrl;
          if (charset === 'auto' && inferred.detectedCharset && inferred.detectedCharset !== 'auto') {
            charset = inferred.detectedCharset;
          }
          if (queryEncoding === 'auto' && inferred.queryEncoding && inferred.queryEncoding !== 'auto') {
            queryEncoding = inferred.queryEncoding;
          }
        }
      } else if (tpl) {
        tpl = tpl.replace(/\{query\}/gi, '{keyword}');
      }
      if (!siteUrl && tpl) {
        try {
          siteUrl = new URL(tpl.replaceAll('{keyword}', 'test')).origin;
        } catch {
          siteUrl = '';
        }
      }
      if (tpl) {
        nextBaseUrl = tpl;
        nextMapping.searchUrlTemplate = tpl;
      }
      nextMapping.siteUrl = siteUrl;
      nextMapping.charset = charset;
      nextMapping.queryEncoding = queryEncoding;
      if (patch.followDetailPages !== undefined || cfg.followDetailPages !== undefined) {
        nextMapping.followDetailPages = Boolean(patch.followDetailPages ?? cfg.followDetailPages);
      } else if (nextMapping.followDetailPages === undefined) {
        nextMapping.followDetailPages = existingMapping.followDetailPages !== false;
      }
      nextMapping.sampleKeyword = sampleKeyword;

      if (patch.clearCookie === true) {
        delete nextMapping.cookieEnc;
        delete nextMapping.cookieHint;
      } else {
        const rawCookie = String(patch.cookie ?? cfg.cookie ?? headerCookie ?? '').trim();
        if (rawCookie) {
          nextMapping.cookieEnc = this.vault.encrypt(rawCookie);
          nextMapping.cookieHint = buildCredentialHint(rawCookie);
        }
      }
    }

    this.db.db
      .prepare(
        `UPDATE search_sources
         SET name = ?, type = ?, base_url = ?, api_key_enc = ?, api_key_hint = ?,
             headers_json = ?, mapping_json = ?, enabled = ?, priority = ?, timeout_ms = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name !== undefined ? String(patch.name).trim() || row.name : row.name,
        type,
        nextBaseUrl,
        apiKeyEnc,
        apiKeyHint,
        nextHeadersJson,
        JSON.stringify(nextMapping),
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled,
        patch.priority !== undefined ? Number(patch.priority) : row.priority,
        patch.timeoutMs !== undefined ? Math.max(1000, Number(patch.timeoutMs)) : row.timeout_ms,
        nowIso(),
        id
      );

    return this._serializeSource(this.getSourceRow(id));
  }

  /** 批量粘贴/导入 Telegram 公开频道清单（自动清洗 @xxx / t.me/xxx / t.me/s/xxx 并去重） */
  importTelegramChannels({ sourceId = '', name = 'Telegram 公开频道聚合', text = '', channels = null, proxyUrl = undefined, mode = 'merge' } = {}) {
    const parsed = parseTelegramChannelList(channels ?? text ?? '');
    if (parsed.channels.length === 0 && mode !== 'replace') {
      return {
        ok: false,
        code: 'NO_VALID_CHANNELS',
        message: '未解析到有效的 Telegram 公开频道用户名（示例：@channel_name 或 https://t.me/s/channel_name）',
        invalid: parsed.invalid,
      };
    }

    let row = sourceId ? this.getSourceRow(sourceId) : null;
    if (!row && !sourceId) {
      row = this.db.db.prepare("SELECT * FROM search_sources WHERE type = 'telegram_channels' ORDER BY created_at ASC LIMIT 1").get() || null;
    }

    if (!row) {
      const created = this.createSource({
        name: String(name || 'Telegram 公开频道聚合').trim(),
        type: 'telegram_channels',
        baseUrl: 'https://t.me/s',
        channels: parsed.channels,
        proxyUrl: proxyUrl !== undefined ? String(proxyUrl || '').trim() : '',
        enabled: true,
      });
      return {
        ok: true,
        created: true,
        source: created,
        importedCount: parsed.channels.length,
        totalChannels: created.channels.length,
        channels: created.channels,
        invalid: parsed.invalid,
      };
    }

    const existingMapping = safeJsonParse(row.mapping_json, {});
    const existingChannels = Array.isArray(existingMapping.channels) ? existingMapping.channels : [];
    const merged =
      mode === 'replace'
        ? parsed.channels
        : parseTelegramChannelList([...existingChannels, ...parsed.channels]).channels;

    const updated = this.updateSource(row.id, {
      channels: merged,
      ...(proxyUrl !== undefined ? { proxyUrl: String(proxyUrl || '').trim() } : {}),
      enabled: true,
    });
    return {
      ok: true,
      created: false,
      source: updated,
      importedCount: parsed.channels.length,
      addedCount: Math.max(0, merged.length - existingChannels.length),
      totalChannels: updated.channels.length,
      channels: updated.channels,
      invalid: parsed.invalid,
    };
  }

  deleteSource(id) {
    const row = this.getSourceRow(id);
    if (!row) return false;
    this.db.db.prepare('DELETE FROM search_sources WHERE id = ?').run(id);
    this.db.logAudit({ actor: 'user', action: 'source.delete', target: id });
    return true;
  }

  _buildHeaders(row, extra = {}) {
    const custom = safeJsonParse(row.headers_json, {});
    const headers = {
      Accept: 'application/json, text/event-stream, text/html;q=0.8',
      'User-Agent': DEFAULT_BROWSER_UA,
      ...custom,
      ...extra,
    };
    if (row.api_key_enc) {
      const key = this.vault.decrypt(row.api_key_enc);
      if (key && !headers.Authorization && !headers['X-API-Key']) {
        headers.Authorization = /^Bearer\s+/i.test(key) ? key : `Bearer ${key}`;
      }
    }
    return headers;
  }

  _extractHitsFromJsonPayload(payload, row, fallbackKeyword = '') {
    if (!payload) return null;
    const out = [];
    const seenKeys = new Set();
    const pushHit = (hit) => {
      if (!hit || !hit.shareUrl) return;
      const k = buildDedupKey(hit.shareUrl);
      if (seenKeys.has(k)) return;
      seenKeys.add(k);
      out.push(hit);
    };

    // 1. 优先支持 heyang-pan-hub (so.heyangai.com) 的分组多盘 items[{ title, subItems, sizeBytes, links: [...] }] 结构
    const groupedItems = payload?.data?.items || payload?.items;
    let sawStructuredContainer = false;
    if (Array.isArray(groupedItems)) {
      sawStructuredContainer = true;
      for (const item of groupedItems) {
        if (!item || typeof item !== 'object') continue;
        if (Array.isArray(item.links) && item.links.length > 0) {
          for (const lk of item.links) {
            if (!lk || lk.status === 'dead') continue;
            const linkUrl = lk.shareUrl || lk.share_url || lk.url || '';
            if (!linkUrl) continue;
            const hit = normalizeSearchHit(
              {
                title: item.title || item.name || fallbackKeyword,
                shareUrl: linkUrl,
                passcode: lk.passcode || lk.pwd || lk.password || '',
                provider: lk.provider || '',
                category: item.category || '',
                summary: item.summary || item.description || '',
                sizeBytes: Number(item.sizeBytes || item.size_bytes || 0),
                sizeText: item.sizeText || item.size_text || '',
                fileCount: Number(item.fileCount || item.file_count || 0),
                tags: Array.isArray(item.tags) ? item.tags : [],
                subItems: Array.isArray(item.subItems) ? item.subItems : [],
                subItemsCount: Number(item.subItemsCount ?? item.collectionCount ?? 0),
                isCollectionMatch: Boolean(item.isCollectionMatch),
                matchedSubItem: item.matchedSubItem || '',
                collectionTitle: item.collectionTitle || '',
                updatedAt: item.updatedAt || item.createdAt || '',
                subSource: item.source || 'heyang_pan_hub',
              },
              { sourceId: row.id, sourceName: row.name }
            );
            if (hit) {
              if (item.id) hit.hubResourceId = String(item.id);
              pushHit(hit);
            }
          }
        } else {
          const hit = normalizeSearchHit(item, { sourceId: row.id, sourceName: row.name });
          pushHit(hit);
        }
      }
    }

    // 2. 兼容 PanSou / heyang-pan-hub 的 merged_by_type 分网盘字典（完整保留 sizeBytes/subItems/isCollectionMatch 等全部字段）
    const merged = payload?.data?.merged_by_type || payload?.merged_by_type;
    if (merged && typeof merged === 'object') {
      sawStructuredContainer = true;
      for (const [cloudType, entries] of Object.entries(merged)) {
        if (!Array.isArray(entries)) continue;
        for (const item of entries) {
          const normalizedRaw = Array.isArray(item)
            ? item
            : {
                ...item,
                title: item?.title || item?.note || item?.name || fallbackKeyword,
                shareUrl: item?.url || item?.shareUrl || item?.share_url || '',
                passcode: item?.password || item?.passcode || item?.pwd || '',
                provider: item?.provider || cloudType,
                updatedAt: item?.datetime || item?.updatedAt || item?.updated_at || '',
              };
          const hit = normalizeSearchHit(normalizedRaw, { sourceId: row.id, sourceName: row.name });
          pushHit(hit);
        }
      }
    }

    if (sawStructuredContainer) {
      return out;
    }

    const list =
      payload?.data?.results ||
      payload?.data?.list ||
      payload?.results ||
      payload?.list ||
      (Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : null);

    if (!Array.isArray(list)) return null;
    for (const item of list) {
      pushHit(normalizeSearchHit(item, { sourceId: row.id, sourceName: row.name }));
    }
    return out;
  }

  _collectSsePayloadItems(payload, row, { hitsByKey, completeHits }) {
    if (!payload) return { isComplete: false };
    const isComplete = payload?.type === 'complete' || payload?.event === 'complete' || payload?.done === true;

    const extracted = this._extractHitsFromJsonPayload(payload, row);
    const batch = Array.isArray(extracted)
      ? extracted
      : !isComplete
        ? [normalizeSearchHit(payload, { sourceId: row.id, sourceName: row.name })].filter(Boolean)
        : [];

    if (isComplete && batch.length > 0) {
      completeHits.length = 0;
      completeHits.push(...batch);
    } else {
      for (const h of batch) {
        const key = buildDedupKey(h.shareUrl);
        if (!hitsByKey.has(key)) hitsByKey.set(key, h);
      }
    }
    return { isComplete };
  }

  /**
   * 标准 SSE 流式读取器：
   * - 逐条解析 `data: {...}`，遇到 `type: "complete"` 立刻收敛返回；
   * - 到达 timeoutMs 时优雅结束流并返回所有已到达的结果，绝不因超时抛错而丢弃结果。
   */
  async _querySseEndpoint(url, { headers, timeoutMs, row, onStreamProgress = null }) {
    const controller = new AbortController();
    const effectiveTimeout = Math.max(1000, Number(timeoutMs || 15000));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, effectiveTimeout);

    const hitsByKey = new Map();
    const completeHits = [];
    let connectedSse = false;
    let lastNotifiedCount = 0;

    const notifyStreamIfGrown = () => {
      if (typeof onStreamProgress !== 'function') return;
      const curCount = Math.max(hitsByKey.size, completeHits.length);
      if (curCount <= lastNotifiedCount) return;
      lastNotifiedCount = curCount;
      const allVals = completeHits.length > 0 ? completeHits : [...hitsByKey.values()];
      const lastHit = allVals[allVals.length - 1];
      try {
        onStreamProgress({
          count: curCount,
          lastTitle: String(lastHit?.title || '').trim(),
        });
      } catch {
        // ignore progress callback error
      }
    };

    const finalize = (complete = false) => {
      const merged = [];
      const seen = new Set();
      for (const h of completeHits.length > 0 ? completeHits : [...hitsByKey.values()]) {
        const k = buildDedupKey(h.shareUrl);
        if (seen.has(k)) continue;
        seen.add(k);
        merged.push(h);
      }
      return { ok: true, connectedSse: true, complete, timedOut, hits: merged };
    };

    try {
      const reqHeaders = {
        ...headers,
        Accept: 'text/event-stream, application/json;q=0.9',
      };
      const raw =
        this.httpClient === defaultHttpClient
          ? await fetch(url, { method: 'GET', headers: reqHeaders, redirect: 'follow', signal: controller.signal })
          : await this.httpClient(url, { method: 'GET', headers: reqHeaders, timeoutMs: effectiveTimeout, signal: controller.signal });

      if (!raw || typeof raw !== 'object') {
        return { ok: false, connectedSse: false, status: 0, hits: [] };
      }
      const status = Number(raw.status ?? (raw.ok ? 200 : 500));
      const isOk = typeof raw.ok === 'boolean' ? raw.ok : status >= 200 && status < 300;
      if (!isOk) {
        return { ok: false, connectedSse: false, status, hits: [] };
      }

      const contentType = readHeader(raw, 'content-type').toLowerCase();
      if (contentType.includes('application/json')) {
        const parsed = await readHttpResponse(raw);
        const list = this._extractHitsFromJsonPayload(parsed.json, row);
        return list !== null
          ? { ok: true, connectedSse: false, complete: true, timedOut: false, hits: list }
          : { ok: false, connectedSse: false, status, hits: [] };
      }
      if (contentType.includes('text/html')) {
        return { ok: false, connectedSse: false, status, hits: [] };
      }

      // 流式读取标准 ReadableStream（真实 fetch）
      if (raw.body && typeof raw.body.getReader === 'function') {
        connectedSse = contentType.includes('text/event-stream');
        const reader = raw.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith('data:')) continue;
              connectedSse = true;
              const dataStr = trimmed.slice(5).trim();
              if (!dataStr || dataStr === '[DONE]') continue;
              const payload = safeJsonParse(dataStr, null);
              if (!payload) continue;
              const { isComplete } = this._collectSsePayloadItems(payload, row, { hitsByKey, completeHits });
              notifyStreamIfGrown();
              if (isComplete) {
                try {
                  await reader.cancel();
                } catch {
                  // ignore cancel error
                }
                return finalize(true);
              }
            }
          }
          // 处理流尾部无换行的最后一行
          const tail = buffer.trim();
          if (tail.startsWith('data:')) {
            connectedSse = true;
            const payload = safeJsonParse(tail.slice(5).trim(), null);
            if (payload) {
              this._collectSsePayloadItems(payload, row, { hitsByKey, completeHits });
            }
          }
        } catch (streamErr) {
          if (connectedSse || hitsByKey.size > 0 || completeHits.length > 0) {
            return finalize(false);
          }
          throw streamErr;
        }
        return connectedSse || hitsByKey.size > 0 || completeHits.length > 0
          ? finalize(true)
          : { ok: false, connectedSse: false, status, hits: [] };
      }

      // 兼容单测 Mock Response（无 body.getReader，提供 text()）
      const parsed = await readHttpResponse(raw);
      if (parsed.json) {
        const list = this._extractHitsFromJsonPayload(parsed.json, row);
        if (list !== null) return { ok: true, connectedSse: false, complete: true, timedOut: false, hits: list };
      }
      if (parsed.text.includes('data:')) {
        connectedSse = true;
        for (const line of parsed.text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = safeJsonParse(trimmed.slice(5).trim(), null);
          if (!payload) continue;
          const { isComplete } = this._collectSsePayloadItems(payload, row, { hitsByKey, completeHits });
          if (isComplete) return finalize(true);
        }
        return finalize(true);
      }
      return { ok: false, connectedSse: false, status, hits: [] };
    } catch {
      if (connectedSse || hitsByKey.size > 0 || completeHits.length > 0) {
        return finalize(false);
      }
      return { ok: false, connectedSse: false, status: 0, timedOut, hits: [] };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 从已净化的 HTML 中提取结果（彻底剔除热搜按钮/脚本，禁止任何 HTML 标签进入标题） */
  _extractHitsFromSanitizedHtml(rawHtml, keyword, row) {
    const cleanedHtml = sanitizeHtmlForFallback(rawHtml);
    const hits = [];
    const seen = new Set();

    // 1. 优先解析干净的 <a href="网盘链接">纯文本标题</a>
    const anchorRe = /<a\b[^>]*href\s*=\s*["'](https?:\/\/[^"'\s<>]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = anchorRe.exec(cleanedHtml)) !== null) {
      const shareUrl = cleanShareUrl(decodeHtmlEntities(m[1]));
      const provider = detectNetdiskProvider(shareUrl);
      if (provider === 'unknown') continue;
      const key = buildDedupKey(shareUrl);
      if (seen.has(key)) continue;

      const anchorText = stripHtmlTags(m[2]);
      if (!anchorText || /^https?:\/\/\S+$/i.test(anchorText)) continue;
      seen.add(key);

      const hit = normalizeSearchHit(
        { title: anchorText, shareUrl, provider },
        { sourceId: row.id, sourceName: row.name }
      );
      if (hit) hits.push(hit);
    }

    // 2. 文本区纯文本链接回退（剥离所有标签后再提取，严禁任何 HTML 标签成为标题）
    const plainText = stripHtmlTags(cleanedHtml.replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n'));
    for (const item of extractLinksFromText(plainText)) {
      const shareUrl = cleanShareUrl(item.shareUrl);
      const key = buildDedupKey(shareUrl);
      if (seen.has(key)) continue;
      const cleanTitle = stripHtmlTags(item.inferredTitle || '');
      // 如果只是网页角落的裸 URL 且没有任何有效说明文本，不误报为搜索结果
      if (!cleanTitle || /^https?:\/\/\S+$/i.test(cleanTitle)) continue;
      seen.add(key);

      const hit = normalizeSearchHit(
        { title: cleanTitle, shareUrl, passcode: item.passcode, provider: item.provider },
        { sourceId: row.id, sourceName: row.name }
      );
      if (hit) hits.push(hit);
    }

    return hits;
  }

  async _queryPanRelay(row, keyword, { onSourceProgress = null } = {}) {
    const base = trimTrailingSlash(row.base_url);
    const parsedBase = new URL(base);
    const origin = parsedBase.origin;
    const basePath = parsedBase.pathname.replace(/\/+$/, '');
    const apiRoot = basePath && !/\/api(?:\/|$)/i.test(basePath) ? `${origin}${basePath}` : origin;
    const headers = this._buildHeaders(row, { Referer: `${apiRoot}/` });
    const configuredTimeout = Number(row.timeout_ms || 15000);
    const sseTimeoutMs =
      this.httpClient === defaultHttpClient ? Math.max(12000, Math.min(30000, configuredTimeout)) : Math.max(1000, configuredTimeout);
    const jsonTimeoutMs = Math.max(2000, Math.min(15000, configuredTimeout));

    // 如果用户直接填了具体 API 路径，优先直连该路径
    const explicitStream = /\/api\/(?:v1\/)?search(?:_stream|\/stream)$/i.test(basePath);
    const explicitJson = /\/api\/(?:v1\/)?search$/i.test(basePath);

    const onStreamProgress =
      typeof onSourceProgress === 'function'
        ? ({ count, lastTitle }) =>
            onSourceProgress({
              count,
              lastTitle,
              message: `正在流式接收 [${row.name}] 结果（已收 ${count} 条）...`,
            })
        : null;

    // 1. 标准 Pan-Relay SSE 搜索流接口：/api/search_stream?keyword=...
    if (!explicitJson) {
      const primaryStreamUrl = new URL(explicitStream ? base : `${apiRoot}/api/search_stream`);
      primaryStreamUrl.searchParams.set('keyword', keyword);
      const sseRes = await this._querySseEndpoint(primaryStreamUrl.toString(), {
        headers,
        timeoutMs: sseTimeoutMs,
        row,
        onStreamProgress,
      });
      if (sseRes.ok) {
        return sseRes.hits;
      }
    }

    // 2. 标准 JSON 搜索接口：兼容 /api/v1/search 与 /api/search
    const jsonCandidates = explicitJson
      ? [base]
      : [`${apiRoot}/api/v1/search`, `${apiRoot}/api/search`];
    for (const ep of jsonCandidates) {
      try {
        const url = new URL(ep);
        url.searchParams.set('keyword', keyword);
        url.searchParams.set('kw', keyword);
        url.searchParams.set('q', keyword);
        const raw = await this.httpClient(url.toString(), { method: 'GET', headers, timeoutMs: jsonTimeoutMs });
        const parsed = await readHttpResponse(raw);
        if (parsed.ok && parsed.json) {
          const list = this._extractHitsFromJsonPayload(parsed.json, row);
          if (list !== null) return list;
        }
      } catch {
        // try next endpoint
      }
    }

    // 3. 兼容 v1 SSE 接口：/api/v1/search/stream?kw=...&keyword=...
    if (!explicitStream) {
      const v1StreamUrl = new URL(`${apiRoot}/api/v1/search/stream`);
      v1StreamUrl.searchParams.set('keyword', keyword);
      v1StreamUrl.searchParams.set('kw', keyword);
      const v1Res = await this._querySseEndpoint(v1StreamUrl.toString(), {
        headers,
        timeoutMs: sseTimeoutMs,
        row,
      });
      if (v1Res.ok) {
        return v1Res.hits;
      }
    }

    // 4. 通用 PanBot SPA 分享站协议自动兜底（/u/<uid> 或 /s/<code>，零硬编码域名）
    const panBotFallback = await this._tryQueryPanBotShareSite(row, keyword, { limit: 60, onSourceProgress });
    if (panBotFallback.matched) {
      return panBotFallback.hits;
    }

    // 5. 净化版网页表单回退（严格剥离热搜按钮与脚本区，严禁输出任何 HTML 标签标题）
    const htmlUrl = new URL(base);
    htmlUrl.searchParams.set('keyword', keyword);
    htmlUrl.searchParams.set('q', keyword);
    const raw = await this.httpClient(htmlUrl.toString(), { method: 'GET', headers, timeoutMs: jsonTimeoutMs });
    const parsed = await readHttpResponse(raw);
    if (!parsed.ok) throw new Error(`HTTP ${parsed.status}`);
    return this._extractHitsFromSanitizedHtml(parsed.text, keyword, row);
  }

  /**
   * 通用 PanBot 类 SPA 分享站（/u/<unique_id> 与 /s/<code>）公开 JSON 接口适配器：
   * 1. 不硬编码任何第三方域名，仅对符合标准路径规范且响应 /api/v1/users/<uid>/subscription-codes 或 /api/v1/subscription-codes/<code>/shares 的站点生效；
   * 2. 自动缓存站长公开订阅码列表 10 分钟、并发受控检索、过滤失效/违规条目并提取标题、提取码与网盘类型。
   */
  async _tryQueryPanBotShareSite(row, keyword = '', { limit = 60, onSourceProgress = null } = {}) {
    const targetInfo = parsePanBotShareSiteUrl(row?.base_url || '');
    if (!targetInfo) return { matched: false, hits: [], codeCount: 0 };

    const rawTimeout = Number(row?.timeout_ms || 0);
    const timeoutMs =
      rawTimeout > 0 && rawTimeout < 4000
        ? rawTimeout
        : Math.max(20000, Math.min(30000, rawTimeout || 20000));
    const visitorId = crypto.randomUUID();
    const headers = this._buildHeaders(row, {
      Accept: 'application/json, text/plain, */*',
      Referer: `${targetInfo.canonicalUrl}`,
      'X-Visitor-Id': visitorId,
    });

    let activeCodes = [];
    if (targetInfo.mode === 'user') {
      const cacheKey = `${targetInfo.origin}/u/${targetInfo.id}`;
      const cached = this._panBotCodeCache.get(cacheKey);
      if (cached && Date.now() - cached.ts < 10 * 60 * 1000 && Array.isArray(cached.codes)) {
        activeCodes = cached.codes;
      } else {
        const metaUrl = `${targetInfo.origin}/api/v1/users/${encodeURIComponent(targetInfo.id)}/subscription-codes`;
        try {
          const rawMeta = await this.httpClient(metaUrl, { method: 'GET', headers, timeoutMs });
          const parsedMeta = await readHttpResponse(rawMeta);
          const list = parsedMeta?.json?.data?.list;
          if (!parsedMeta?.ok || parsedMeta?.json?.code !== 200 || !Array.isArray(list)) {
            return { matched: false, hits: [], codeCount: 0 };
          }
          activeCodes = list
            .filter((item) => item && item.code && item.is_valid !== false && !item.is_expired && !item.is_banned)
            .map((item) => ({
              code: String(item.code).trim(),
              libraryName: String(item.library_name || item.share_title || '').trim(),
              categoryName: String(item.category_name || '').trim(),
            }))
            .filter((item) => item.code);
          this._panBotCodeCache.set(cacheKey, { ts: Date.now(), codes: activeCodes });
        } catch {
          return { matched: false, hits: [], codeCount: 0 };
        }
      }
      if (activeCodes.length === 0) {
        return { matched: true, hits: [], codeCount: 0, protocol: 'panbot_share_v1' };
      }
    } else {
      activeCodes = [{ code: targetInfo.id, libraryName: '', categoryName: '' }];
    }

    const cleanKw = String(keyword || '').trim();
    const targetLimit = Math.max(10, Math.min(120, Number(limit || 60)));
    const pageSize = cleanKw ? 20 : 8;
    const codesToQuery = cleanKw ? activeCodes : activeCodes.slice(0, 8);
    const concurrency = Math.min(8, Math.max(1, codesToQuery.length));
    let cursor = 0;
    let verifiedApi = targetInfo.mode === 'user';
    const seenUrls = new Set();
    const hits = [];

    const worker = async () => {
      while (cursor < codesToQuery.length) {
        if (hits.length >= targetLimit) break;
        const entry = codesToQuery[cursor++];
        const ep = new URL(`${targetInfo.origin}/api/v1/subscription-codes/${encodeURIComponent(entry.code)}/shares`);
        ep.searchParams.set('page', '1');
        ep.searchParams.set('page_size', String(pageSize));
        if (cleanKw) ep.searchParams.set('keyword', cleanKw);
        try {
          const raw = await this.httpClient(ep.toString(), { method: 'GET', headers, timeoutMs });
          const parsed = await readHttpResponse(raw);
          const rows = parsed?.json?.data?.list;
          if (!parsed?.ok || parsed?.json?.code !== 200 || !Array.isArray(rows)) continue;
          verifiedApi = true;
          for (const item of rows) {
            if (!item || !item.share_url) continue;
            const st = String(item.status || '').toLowerCase();
            if (st === 'invalid' || st === 'expired' || st === 'violated') continue;
            const cleanUrl = cleanShareUrl(item.share_url);
            if (!cleanUrl || seenUrls.has(cleanUrl)) continue;
            seenUrls.add(cleanUrl);
            const { title, summary } = splitPanBotTitleAndSummary(item.title, item.description);
            const tsVal = item.updated_at || item.refreshed_at || item.share_time || item.created_at || '';
            const hit = normalizeSearchHit(
              {
                title,
                summary,
                shareUrl: cleanUrl,
                passcode: String(item.passcode || '').trim(),
                provider: normalizePanBotDriveType(item.drive_type),
                sizeBytes: Number(item.total_size || 0),
                category: [entry.libraryName, item.category_name || entry.categoryName].filter(Boolean).join(' / '),
                updatedAt: tsVal ? String(tsVal) : '',
                publishedAt: item.created_at ? String(item.created_at) : '',
                subSource: 'panbot_share_v1',
                channelName: entry.libraryName || entry.categoryName || '',
                fileCount: Number(item.file_count || 0),
              },
              { sourceId: row.id, sourceName: row.name }
            );
            if (hit) hits.push(hit);
            if (hits.length >= targetLimit) break;
          }
          if (typeof onSourceProgress === 'function' && hits.length > 0) {
            onSourceProgress({
              count: hits.length,
              lastTitle: hits[hits.length - 1]?.title || '',
              message: `正在同步 [${row.name}] 公开资源库（已命中 ${hits.length} 条）...`,
            });
          }
        } catch {
          // 单个分类码失败不阻断其余分类库
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (!verifiedApi) return { matched: false, hits: [], codeCount: 0 };
    return {
      matched: true,
      hits: hits.slice(0, targetLimit),
      codeCount: activeCodes.length,
      protocol: 'panbot_share_v1',
    };
  }

  async _queryPanSouJson(row, keyword) {
    const base = trimTrailingSlash(row.base_url);
    const headers = this._buildHeaders(row);
    const isPanBotTarget = Boolean(parsePanBotShareSiteUrl(row.base_url));
    const timeoutMs = isPanBotTarget
      ? Math.max(20000, Number(row.timeout_ms || 20000))
      : Number(row.timeout_ms || 12000);
    const explicitApi = /\/api\/(?:v1\/)?search$/i.test(base);
    const candidates = explicitApi ? [base] : [`${base}/api/search`, `${base}/api/v1/search`];

    let lastStatus = 0;
    for (const ep of candidates) {
      const url = new URL(ep);
      url.searchParams.set('kw', keyword);
      if (keyword) {
        url.searchParams.set('q', keyword);
        url.searchParams.set('keyword', keyword);
      }
      const raw = await this.httpClient(url.toString(), { method: 'GET', headers, timeoutMs });
      const parsed = await readHttpResponse(raw);
      lastStatus = parsed.status;
      if (!parsed.ok || !parsed.json) continue;
      const extracted = this._extractHitsFromJsonPayload(parsed.json, row, keyword);
      if (Array.isArray(extracted)) return extracted;
    }
    const panBotRes = await this._tryQueryPanBotShareSite(row, keyword);
    if (panBotRes.matched) return panBotRes.hits;
    throw new Error(`PanSou / Hub JSON 接口返回异常 HTTP ${lastStatus}`);
  }

  async _queryCustomJson(row, keyword, { limit = 60, onSourceProgress = null } = {}) {
    const mapping = safeJsonParse(row.mapping_json, {});
    const method = String(mapping.method || 'GET').toUpperCase();
    const queryParam = String(mapping.queryParam || 'q');
    const headers = this._buildHeaders(row);
    let targetUrl = row.base_url;
    let body;

    if (targetUrl.includes('{query}')) {
      targetUrl = targetUrl.replaceAll('{query}', encodeURIComponent(keyword));
    } else if (method === 'GET') {
      const u = new URL(targetUrl);
      u.searchParams.set(queryParam, keyword);
      targetUrl = u.toString();
    } else {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      body = JSON.stringify({ [queryParam]: keyword, ...(mapping.extraBody || {}) });
    }

    const isPanBotTarget = Boolean(parsePanBotShareSiteUrl(row.base_url));
    const reqTimeoutMs = isPanBotTarget
      ? Math.max(20000, Number(row.timeout_ms || 20000))
      : Number(row.timeout_ms || 12000);
    const raw = await this.httpClient(targetUrl, { method, headers, body, timeoutMs: reqTimeoutMs });
    const parsed = await readHttpResponse(raw);
    if (!parsed.ok || !parsed.json) {
      const panBotRes = await this._tryQueryPanBotShareSite(row, keyword, { limit, onSourceProgress });
      if (panBotRes.matched) return panBotRes.hits;
      const ct = String(readHeader(parsed.headers, 'content-type') || '');
      const bodyHead = String(parsed.text || '').trim().slice(0, 200);
      if (parsed.ok && (/text\/html/i.test(ct) || /^<(?:!doctype|html|head|body)\b/i.test(bodyHead))) {
        throw new Error('目标地址返回的是 HTML 网页而非 JSON 接口（若为普通网页站请改选「个人网页源 custom_html」，若为单页 SPA 分享站需提供公开接口）');
      }
      throw new Error(`自定义 JSON 源异常 HTTP ${parsed.status}`);
    }

    const list = mapping.itemsPath ? extractByPath(parsed.json, mapping.itemsPath) : parsed.json;
    if (!Array.isArray(list)) return [];

    return list
      .map((item) => {
        const title = extractByPath(item, mapping.titlePath || 'title') ?? item.name;
        const shareUrl = extractByPath(item, mapping.urlPath || 'url') ?? item.shareUrl;
        const passcode = extractByPath(item, mapping.passcodePath || 'passcode') ?? item.pwd ?? '';
        const provider = extractByPath(item, mapping.providerPath || 'provider') ?? '';
        const size = extractByPath(item, mapping.sizePath || 'size') ?? '';
        const category = extractByPath(item, mapping.categoryPath || 'category') ?? '';
        return normalizeSearchHit(
          { title, shareUrl, passcode, provider, size, category },
          { sourceId: row.id, sourceName: row.name }
        );
      })
      .filter(Boolean);
  }

  async _queryLocalManifest(row, keyword) {
    const filePath = String(row.base_url || '').trim();
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error(`本地清单文件不存在: ${filePath}`);
    }
    const content = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(content);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.items) ? parsed.items : [];
    const kwLower = String(keyword || '').trim().toLowerCase();
    const matched = kwLower
      ? list.filter((it) => {
          const hay = [it.title, it.name, it.summary, it.category, ...(Array.isArray(it.tags) ? it.tags : [])]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return hay.includes(kwLower);
        })
      : list;

    return matched
      .map((item) => normalizeSearchHit(item, { sourceId: row.id, sourceName: row.name }))
      .filter(Boolean);
  }

  /** 免 Token 抓取 Telegram 公开频道网页 https://t.me/s/<channel>?q=<keyword> */
  async _queryTelegramChannels(row, keyword, { onSourceProgress = null } = {}) {
    const mapping = safeJsonParse(row.mapping_json, {});
    const channels = parseTelegramChannelList(mapping.channels || []).channels;
    if (channels.length === 0) {
      throw new Error('Telegram 公开频道列表为空，请先批量粘贴导入合规公开频道用户名');
    }
    const baseRoot = trimTrailingSlash(row.base_url || 'https://t.me/s');
    const proxyUrl = String(mapping.proxyUrl || '').trim();
    const timeoutMs = Math.max(2000, Number(row.timeout_ms || 12000));
    const headers = this._buildHeaders(row, {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    });

    const hits = [];
    const errors = [];
    const concurrency = Math.min(4, channels.length);
    let cursor = 0;
    let doneChannels = 0;

    const worker = async () => {
      while (cursor < channels.length) {
        const ch = channels[cursor++];
        const targetUrl = `${baseRoot}/${encodeURIComponent(ch)}?q=${encodeURIComponent(keyword)}`;
        let lastChTitle = '';
        try {
          const parsed = await fetchTextWithOptionalProxy(targetUrl, {
            headers,
            timeoutMs,
            proxyUrl,
            httpClient: this.httpClient,
          });
          if (!parsed.ok) {
            errors.push(`@${ch}: HTTP ${parsed.status}`);
          } else {
            const chHits = parseTelegramChannelHtml(parsed.text, {
              channel: ch,
              sourceId: row.id,
              sourceName: row.name,
            });
            if (chHits.length > 0) {
              lastChTitle = String(chHits[chHits.length - 1]?.title || '').trim();
            }
            hits.push(...chHits);
          }
        } catch (err) {
          errors.push(`@${ch}: ${String(err?.message || err)}`);
        } finally {
          doneChannels += 1;
          if (typeof onSourceProgress === 'function') {
            try {
              onSourceProgress({
                detailDone: doneChannels,
                detailTotal: channels.length,
                count: hits.length,
                lastTitle: lastChTitle,
                message: `正在扫频 [${row.name}] 公开频道 (${doneChannels}/${channels.length})...`,
              });
            } catch {
              // ignore callback error
            }
          }
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (hits.length === 0 && errors.length === channels.length) {
      throw new Error(`全部 ${channels.length} 个 Telegram 频道均抓取失败（如在国内网络请配置代理 proxyUrl）：${errors[0]}`);
    }
    return hits;
  }

  /** 执行单次自定义网页站（custom_html）搜索：支持方案A按页懒加载（每页仅1次请求）+ 按需提取 + WAF/CC急停熔断 */
  async _executeCustomHtmlSearch(
    {
      template,
      siteUrl = '',
      charset = 'auto',
      queryEncoding = 'auto',
      followDetailPages = true,
      cookie = '',
      headers = {},
      timeoutMs = 12000,
      sourceId = '',
      sourceName = '',
    },
    keyword,
    { maxDetailPages = 20, maxListPages = 1, lazyDetail = false, explicitPageUrl = '', preloadedPage = null, onDetailProgress = null } = {}
  ) {
    const cleanTemplate = String(template || '').trim();
    const cleanExplicitPageUrl = String(explicitPageUrl || '').trim();
    if (!cleanTemplate && !cleanExplicitPageUrl) {
      throw new Error('个人资源站搜索模板为空，请先配置或通过「智能生成规则」生成搜索 URL 模板');
    }

    const effectiveMaxDetailPages = Math.max(1, Math.min(100, Number(maxDetailPages || (lazyDetail ? 40 : 20))));
    const effectiveMaxListPages = lazyDetail ? 1 : Math.max(1, Math.min(5, Number(maxListPages || 1)));

    const prefCharset = normalizeCustomCharset(charset);
    const prefQueryEnc = normalizeCustomQueryEncoding(queryEncoding);
    let effectiveSiteUrl = String(siteUrl || '').trim();
    if (!effectiveSiteUrl) {
      try {
        const refBase = cleanExplicitPageUrl || cleanTemplate.replace(/\{keyword\}|\{query\}/gi, 'test');
        effectiveSiteUrl = new URL(refBase).origin;
      } catch {
        effectiveSiteUrl = '';
      }
    }

    const reqHeaders = {
      'User-Agent': DEFAULT_BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      ...(effectiveSiteUrl ? { Referer: `${trimTrailingSlash(effectiveSiteUrl)}/` } : {}),
      ...headers,
    };
    if (cookie) {
      reqHeaders.Cookie = cookie;
    }

    const fetchAndDecodeListPage = async (reqUrl, effectiveQueryEnc = prefQueryEnc) => {
      const fetched = await fetchBinaryHtml(reqUrl, {
        headers: reqHeaders,
        timeoutMs: Math.max(2000, Number(timeoutMs || 12000)),
        httpClient: this.httpClient,
      });
      const decoded = decodeHtmlBuffer(fetched.buffer || Buffer.alloc(0), fetched.contentType, prefCharset);
      const wafErr = detectWafFromBuffer(fetched.buffer, fetched.contentType, decoded.text, fetched.status);
      if (wafErr) {
        const err = new Error(wafErr);
        err.code = 'WAF_RATE_LIMITED';
        throw err;
      }
      if (!fetched.ok) {
        throw new Error(`个人资源站请求失败 HTTP ${fetched.status}`);
      }
      return {
        reqUrl,
        finalUrl: fetched.finalUrl || reqUrl,
        html: decoded.text,
        detectedCharset: decoded.charset,
        usedQueryEncoding: effectiveQueryEnc,
      };
    };

    const runListFetch = async (effectiveQueryEnc) => {
      const reqUrl = buildCustomHtmlRequestUrl(cleanTemplate, keyword, effectiveQueryEnc);
      return fetchAndDecodeListPage(reqUrl, effectiveQueryEnc);
    };

    const hasAnyCandidateInPage = (pg) => {
      const probeDirect = parseCustomHtmlSearchResults(pg.html, {
        pageUrl: pg.finalUrl,
        keyword,
        sourceId,
        sourceName,
      });
      if (probeDirect.length > 0) return true;
      const probeDetails = extractCandidateDetailUrls(pg.html, pg.finalUrl, keyword, effectiveMaxDetailPages);
      return probeDetails.length > 0;
    };

    let page = preloadedPage;
    if (!page) {
      if (cleanExplicitPageUrl) {
        page = await fetchAndDecodeListPage(cleanExplicitPageUrl, prefQueryEnc);
      } else {
        const initialQueryEnc =
          prefQueryEnc !== 'auto'
            ? prefQueryEnc
            : prefCharset === 'gbk'
              ? 'gbk'
              : 'utf-8';
        page = await runListFetch(initialQueryEnc);
        const hasNonAsciiKw = /[^\x00-\x7f]/.test(String(keyword || ''));
        const isAspTemplate = /\.asp(?:[/?#]|$)/i.test(cleanTemplate);

        // 自动模式双级兜底：中文 0 命中时，GBK 站自动试 gbk；若仍 0 命中且为经典 .asp / GBK 站，自动回退再试一次 ASP %uXXXX (asp_escape)！
        if (prefQueryEnc === 'auto' && hasNonAsciiKw && !hasAnyCandidateInPage(page)) {
          if (page.detectedCharset === 'gbk' && initialQueryEnc !== 'gbk') {
            page = await runListFetch('gbk');
          }
          if ((isAspTemplate || page.detectedCharset === 'gbk') && page.usedQueryEncoding !== 'asp_escape' && !hasAnyCandidateInPage(page)) {
            const aspPage = await runListFetch('asp_escape');
            if (hasAnyCandidateInPage(aspPage)) {
              page = aspPage;
            }
          }
        }
      }
    }

    // 若列表页直接命中 WAF 拦截 / 站方维护 / 数据库异常短错页，立即显式抛错供前端展示真实原因
    const listWafErr = detectWafRateLimitError(page.html, 200);
    if (listWafErr) {
      const err = new Error(listWafErr);
      err.code = 'WAF_RATE_LIMITED';
      throw err;
    }
    const listSiteErr = detectSiteTransientError(page.html, 200);
    if (listSiteErr) {
      throw new Error(`目标站点自身服务异常或维护中：${listSiteErr}`);
    }

    const totalHint = extractTotalCountHint(page.html);
    let currentPageNum = 1;
    try {
      currentPageNum = extractPageNumberFromUrl(new URL(page.finalUrl || page.reqUrl));
    } catch {
      currentPageNum = 1;
    }

    // 方案 A（按页快搜 + 点击再提取）：严格仅发 1 次列表请求，0 详情页预钻，100% 杜绝触发网站安全狗 / WAF 频控！
    if (lazyDetail) {
      const directHits = parseCustomHtmlSearchResults(page.html, {
        pageUrl: page.finalUrl,
        keyword,
        sourceId,
        sourceName,
      });
      const visitedListUrls = new Set([page.reqUrl, page.finalUrl].filter(Boolean));
      const nextPageUrl = extractNextSearchPageUrl(page.html, page.finalUrl, {
        visited: visitedListUrls,
        pageCharset: page.detectedCharset || prefCharset,
      });
      const combined = [...directHits];
      const seenLazyUrls = new Set();

      if (directHits.length < 3 && followDetailPages !== false) {
        const pageCandidates = extractCandidateDetailUrls(page.html, page.finalUrl, keyword, Math.max(40, effectiveMaxDetailPages));
        for (const cand of pageCandidates) {
          if (!cand.url || seenLazyUrls.has(cand.url)) continue;
          seenLazyUrls.add(cand.url);
          const stableHash = crypto
            .createHash('sha1')
            .update(`${sourceId || 'custom'}|${cand.url}`)
            .digest('hex')
            .slice(0, 14);
          combined.push({
            id: `lazy_${stableHash}`,
            title: cand.title || keyword || '个人资源站条目',
            shareUrl: '',
            passcode: '',
            passCode: '',
            provider: 'pending',
            category: inferResourceCategory(cand.title || '', ''),
            sizeText: cand.sizeText || '',
            ...(Number(cand.sizeBytes || 0) > 0 ? { sizeBytes: Number(cand.sizeBytes) } : {}),
            publishedAt: cand.publishedAt || cand.updatedAt || '',
            updatedAt: cand.updatedAt || cand.publishedAt || '',
            summary: '护号按需提取 · 点击「提取网盘链」或「转存」时再定向获取真实网盘链接',
            sourceId,
            sourceName,
            subSource: 'custom_html_lazy',
            channelName: sourceName || '个人资源站',
            tags: [],
            checkStatus: 'pending_resolve',
            alive: null,
            needsResolve: true,
            detailUrl: cand.url,
            listPageUrl: page.finalUrl || page.reqUrl || '',
          });
        }
      }

      return {
        hits: combined,
        directLinkCount: directHits.length,
        detailLinkCount: 0,
        detailFetchedCount: 0,
        listPagesFetched: 1,
        lazyDetail: true,
        pagination: {
          sourceId,
          sourceName,
          currentPage: currentPageNum,
          hasNextPage: Boolean(nextPageUrl),
          nextPageUrl: nextPageUrl || '',
          totalHint: totalHint || 0,
          fetchedInPage: combined.length,
        },
        detectedCharset: page.detectedCharset || 'utf-8',
        usedQueryEncoding: page.usedQueryEncoding || prefQueryEnc || 'auto',
        finalUrl: page.finalUrl,
        needsLoginHint: false,
        cookieExpiredHint: false,
        siteTransientError: '',
        wafTripped: false,
        wafError: '',
      };
    }

    // 兼容模式（测试或显式要求立即钻取）：保留多页与 3 跳追踪，但强制 WAF/CC 急停熔断器 + 公网温和护号节流！
    const combined = [];
    const seenKeys = new Set();
    const allDetailCandidates = [];
    const seenCandidateUrls = new Set();
    const seenCandidateIds = new Set();
    const seenCandidateTitles = new Set();
    const visitedListUrls = new Set();

    let directHitsTotal = 0;
    let listPagesFetched = 0;
    let curPage = page;
    let firstPageDirectCount = 0;
    let lastNextPageUrl = '';
    let wafTripped = false;
    let wafError = '';

    for (let pageIdx = 0; pageIdx < effectiveMaxListPages && curPage; pageIdx += 1) {
      listPagesFetched += 1;
      if (curPage.reqUrl) visitedListUrls.add(curPage.reqUrl);
      if (curPage.finalUrl) visitedListUrls.add(curPage.finalUrl);

      const pageDirectHits = parseCustomHtmlSearchResults(curPage.html, {
        pageUrl: curPage.finalUrl,
        keyword,
        sourceId,
        sourceName,
      });
      if (pageIdx === 0) firstPageDirectCount = pageDirectHits.length;

      let addedDirect = 0;
      for (const dh of pageDirectHits) {
        const k = buildDedupKey(dh.shareUrl);
        if (seenKeys.has(k)) continue;
        seenKeys.add(k);
        combined.push(dh);
        directHitsTotal += 1;
        addedDirect += 1;
      }

      let addedCands = 0;
      if (firstPageDirectCount < 3 && followDetailPages !== false && allDetailCandidates.length < effectiveMaxDetailPages) {
        const remaining = effectiveMaxDetailPages - allDetailCandidates.length;
        const pageCandidates = extractCandidateDetailUrls(curPage.html, curPage.finalUrl, keyword, remaining + 10);
        for (const cand of pageCandidates) {
          if (allDetailCandidates.length >= effectiveMaxDetailPages) break;
          if (!cand.url || seenCandidateUrls.has(cand.url)) continue;
          let candId = '';
          try {
            candId = extractNumericResourceId(new URL(cand.url));
          } catch {
            candId = '';
          }
          if (candId && seenCandidateIds.has(candId)) continue;
          const tk = String(cand.title || '').toLowerCase().replace(/\s+/g, '');
          if (!candId && tk.length >= 6 && !GENERIC_LINK_LABELS_RE.test(cand.title) && seenCandidateTitles.has(tk)) continue;

          seenCandidateUrls.add(cand.url);
          if (candId) seenCandidateIds.add(candId);
          if (tk.length >= 6 && !GENERIC_LINK_LABELS_RE.test(cand.title)) seenCandidateTitles.add(tk);
          allDetailCandidates.push({
            ...cand,
            listPageUrl: curPage.finalUrl || page.finalUrl,
          });
          addedCands += 1;
        }
      }

      lastNextPageUrl = extractNextSearchPageUrl(curPage.html, curPage.finalUrl, {
        visited: visitedListUrls,
        pageCharset: curPage.detectedCharset || prefCharset,
      });

      if (pageIdx > 0 && addedDirect === 0 && addedCands === 0) break;
      if (allDetailCandidates.length >= effectiveMaxDetailPages || combined.length >= effectiveMaxDetailPages) break;
      if (pageIdx + 1 >= effectiveMaxListPages || !lastNextPageUrl) break;

      try {
        const nextFetched = await fetchBinaryHtml(lastNextPageUrl, {
          headers: {
            ...reqHeaders,
            Referer: curPage.finalUrl || reqHeaders.Referer,
          },
          timeoutMs: Math.max(2000, Number(timeoutMs || 12000)),
          httpClient: this.httpClient,
        });
        const nextDecoded = decodeHtmlBuffer(
          nextFetched.buffer || Buffer.alloc(0),
          nextFetched.contentType,
          prefCharset !== 'auto' ? prefCharset : curPage.detectedCharset || 'auto'
        );
        const nextWafErr = detectWafFromBuffer(nextFetched.buffer, nextFetched.contentType, nextDecoded.text, nextFetched.status);
        if (nextWafErr) {
          wafTripped = true;
          wafError = nextWafErr;
          break;
        }
        if (!nextFetched.ok || detectSiteTransientError(nextDecoded.text, nextFetched.status)) break;
        curPage = {
          reqUrl: lastNextPageUrl,
          finalUrl: nextFetched.finalUrl || lastNextPageUrl,
          html: nextDecoded.text,
          detectedCharset: nextDecoded.charset || curPage.detectedCharset,
          usedQueryEncoding: curPage.usedQueryEncoding,
        };
      } catch {
        break;
      }
    }

    let detailHitsCount = 0;
    let detailFetchedCount = 0;
    let needsLoginHint = false;
    let cookieExpiredHint = false;
    let siteTransientError = '';
    const maxFollowHops = 3;
    const throttleMs = isPublicThrottleTarget(page.finalUrl || effectiveSiteUrl) ? 350 : 0;

    if (!wafTripped && firstPageDirectCount < 3 && followDetailPages !== false && allDetailCandidates.length > 0) {
      const concurrency = Math.min(2, allDetailCandidates.length);
      let cursor = 0;
      let detailDoneCount = 0;
      let liveDetailHitsCount = 0;
      const liveSeenDetailKeys = new Set(seenKeys);
      const detailTotal = allDetailCandidates.length;
      const detailTimeoutMs = Math.max(2000, Math.min(10000, Number(timeoutMs || 10000)));
      const loginGateRe = /请先登录|登录后查看|登录后下载|会员可见|仅限会员|需要登录|尚未登录|先登录好账户|点击登录/i;
      const resultsByCandidate = Array.from({ length: allDetailCandidates.length }, () => []);

      if (typeof onDetailProgress === 'function') {
        try {
          onDetailProgress({
            detailDone: 0,
            detailTotal,
            count: directHitsTotal,
            lastTitle: '',
            message: `正在追踪 [${sourceName || '个人资源站'}] 详情与下载链 (0/${detailTotal})...`,
          });
        } catch {
          // ignore callback error
        }
      }

      const worker = async () => {
        while (cursor < allDetailCandidates.length && !wafTripped) {
          const candIdx = cursor++;
          const cand = allDetailCandidates[candIdx];
          let effectiveTitle =
            cand.title && !GENERIC_LINK_LABELS_RE.test(cand.title) ? cand.title : '';
          const originListUrl = cand.listPageUrl || page.finalUrl || '';
          const visited = new Set([originListUrl]);
          const queue = [{ url: cand.url, referer: originListUrl || reqHeaders.Referer, hop: 1 }];
          let foundForCandidate = false;

          while (queue.length > 0 && !foundForCandidate && !wafTripped) {
            const step = queue.shift();
            if (!step || !step.url || visited.has(step.url) || step.hop > maxFollowHops) continue;
            visited.add(step.url);

            if (throttleMs > 0 && detailFetchedCount > 0) {
              await new Promise((r) => setTimeout(r, throttleMs));
              if (wafTripped) break;
            }

            try {
              const stepHeaders = {
                ...reqHeaders,
                ...(step.referer ? { Referer: step.referer } : {}),
              };
              const fetchedStep = await fetchBinaryHtml(step.url, {
                headers: stepHeaders,
                timeoutMs: detailTimeoutMs,
                httpClient: this.httpClient,
              });
              detailFetchedCount += 1;

              const decodedPreview = decodeHtmlBuffer(
                fetchedStep.buffer || Buffer.alloc(0),
                fetchedStep.contentType,
                prefCharset !== 'auto' ? prefCharset : page.detectedCharset || 'auto'
              );
              const stepWafErr = detectWafFromBuffer(fetchedStep.buffer, fetchedStep.contentType, decodedPreview.text, fetchedStep.status);
              if (stepWafErr) {
                wafTripped = true;
                wafError = stepWafErr;
                break;
              }
              if (!fetchedStep.ok) continue;

              const stepFinalUrl = fetchedStep.finalUrl || step.url;
              const redirectProvider = detectNetdiskProvider(stepFinalUrl);
              if (redirectProvider && redirectProvider !== 'unknown') {
                const parsedRedir = parseShareUrlMultiDisk(stepFinalUrl);
                const cleanedRedir = cleanShareUrl(stepFinalUrl);
                if (cleanedRedir) {
                  const hit = normalizeSearchHit(
                    {
                      title: effectiveTitle || cand.title || keyword || '网盘资源',
                      shareUrl: cleanedRedir,
                      passcode: parsedRedir.passcode || '',
                      provider: redirectProvider,
                      summary: `来源页: ${step.url}`,
                      subSource: 'custom_html',
                    },
                    { sourceId, sourceName }
                  );
                  if (hit) {
                    resultsByCandidate[candIdx].push(hit);
                    foundForCandidate = true;
                  }
                }
                continue;
              }

              const decodedStep = decodedPreview;
              const stepTransientErr = detectSiteTransientError(decodedStep.text, fetchedStep.status);
              if (stepTransientErr) {
                if (!siteTransientError) siteTransientError = stepTransientErr;
                continue;
              }

              const stepHeading = extractPageTitleFromHtml(decodedStep.text).pageHeading || '';
              if (
                stepHeading &&
                stepHeading.length >= 4 &&
                !GENERIC_LINK_LABELS_RE.test(stepHeading) &&
                !DETAIL_EXCLUDE_TEXT_RE.test(stepHeading) &&
                !/^(?:下载|文件下载|资源下载|提示|信息提示|搜索中心|跳转)/.test(stepHeading) &&
                (!effectiveTitle || effectiveTitle.length < 4)
              ) {
                effectiveTitle = stepHeading;
              }

              const dHits = parseCustomHtmlSearchResults(decodedStep.text, {
                pageUrl: stepFinalUrl,
                keyword,
                sourceId,
                sourceName,
                fallbackTitle: effectiveTitle || cand.title,
                fallbackMeta: {
                  sizeText: cand.sizeText || '',
                  sizeBytes: Number(cand.sizeBytes || 0),
                  publishedAt: cand.publishedAt || cand.updatedAt || '',
                  updatedAt: cand.updatedAt || cand.publishedAt || '',
                },
              });

              if (dHits.length > 0) {
                resultsByCandidate[candIdx].push(...dHits);
                foundForCandidate = true;
                break;
              }

              if (loginGateRe.test(decodedStep.text)) {
                if (!cookie) needsLoginHint = true;
                else cookieExpiredHint = true;
              }

              if (step.hop < maxFollowHops && !wafTripped) {
                const nextLinks = extractFollowUpDownloadUrls(decodedStep.text, stepFinalUrl, {
                  visited,
                  maxCount: 2,
                });
                for (const nl of nextLinks) {
                  if (!visited.has(nl.url)) {
                    queue.push({ url: nl.url, referer: stepFinalUrl, hop: step.hop + 1 });
                  }
                }
              }
            } catch {
              // 单跳失败不影响其他候选资源
            }
          }

          detailDoneCount += 1;
          let latestHitTitle = '';
          for (const hit of resultsByCandidate[candIdx]) {
            const hk = buildDedupKey(hit.shareUrl);
            if (!liveSeenDetailKeys.has(hk)) {
              liveSeenDetailKeys.add(hk);
              liveDetailHitsCount += 1;
            }
            if (hit.title) latestHitTitle = hit.title;
          }
          if (typeof onDetailProgress === 'function') {
            try {
              onDetailProgress({
                detailDone: detailDoneCount,
                detailTotal,
                count: directHitsTotal + liveDetailHitsCount,
                lastTitle: latestHitTitle || effectiveTitle || cand.title || '',
                message: `正在追踪 [${sourceName || '个人资源站'}] 详情与下载链 (${detailDoneCount}/${detailTotal})...`,
              });
            } catch {
              // ignore callback error
            }
          }
        }
      };
      await Promise.all(Array.from({ length: concurrency }, () => worker()));

      for (const bucket of resultsByCandidate) {
        for (const dh of bucket) {
          const k = buildDedupKey(dh.shareUrl);
          if (seenKeys.has(k)) continue;
          seenKeys.add(k);
          combined.push(dh);
          detailHitsCount += 1;
        }
      }
    }

    return {
      hits: combined,
      directLinkCount: directHitsTotal,
      detailLinkCount: detailHitsCount,
      detailFetchedCount,
      listPagesFetched,
      lazyDetail: false,
      pagination: {
        sourceId,
        sourceName,
        currentPage: currentPageNum,
        hasNextPage: Boolean(lastNextPageUrl),
        nextPageUrl: lastNextPageUrl || '',
        totalHint: totalHint || 0,
        fetchedInPage: combined.length,
      },
      detectedCharset: page.detectedCharset || 'utf-8',
      usedQueryEncoding: page.usedQueryEncoding || prefQueryEnc || 'auto',
      finalUrl: page.finalUrl,
      needsLoginHint,
      cookieExpiredHint,
      siteTransientError,
      wafTripped,
      wafError,
    };
  }

  /**
   * 方案 A 按需单条提取接口：仅在用户点击「提取网盘链 / 选文件 / 转存」时定向追踪这一条资源的最多 3 跳链接，
   * 内置 30 分钟本地内存缓存（重复点击 0 请求）与安全狗 / WAF 拦截识别，绝不批量扫站。
   */
  async resolveCustomHtmlDetail({
    sourceId = '',
    detailUrl = '',
    listPageUrl = '',
    title = '',
    keyword = '',
    sizeText = '',
    sizeBytes = 0,
    publishedAt = '',
    updatedAt = '',
    checkLink = false,
  } = {}) {
    const sid = String(sourceId || '').trim();
    const targetUrl = String(detailUrl || '').trim();
    if (!sid || !targetUrl) {
      return { ok: false, status: 400, code: 'BAD_REQUEST', message: '缺少 sourceId 或 detailUrl 参数' };
    }

    const row = this.getSourceRow(sid);
    if (!row || row.type !== 'custom_html') {
      return { ok: false, status: 404, code: 'SOURCE_NOT_FOUND', message: '对应的个人资源站搜索源不存在' };
    }

    const mapping = safeJsonParse(row.mapping_json, {});
    const template = String(mapping.searchUrlTemplate || row.base_url || '').trim();
    let siteUrl = String(mapping.siteUrl || '').trim();
    if (!siteUrl && template) {
      try {
        siteUrl = new URL(template.replace(/\{keyword\}|\{query\}/gi, 'test')).origin;
      } catch {
        siteUrl = '';
      }
    }
    if (!siteUrl || !isAllowedDetailUrl(targetUrl, siteUrl)) {
      return { ok: false, status: 400, code: 'SSRF_BLOCKED', message: '目标详情页地址与该资源站域名不匹配或属于禁止访问地址' };
    }

    const cacheKey = `${sid}|${targetUrl}`;
    const now = Date.now();
    const cached = this._detailResolveCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return {
        ok: true,
        cached: true,
        item: cached.item,
        items: cached.items,
      };
    }

    const prefCharset = normalizeCustomCharset(mapping.charset || 'auto');
    const cookie = this._decryptSourceCookie(row);
    const customHeaders = this._buildHeaders(row);
    delete customHeaders.Cookie;
    delete customHeaders.cookie;

    const safeReferer =
      listPageUrl && isAllowedDetailUrl(listPageUrl, siteUrl)
        ? listPageUrl
        : `${trimTrailingSlash(siteUrl)}/`;
    const reqHeaders = {
      'User-Agent': DEFAULT_BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Referer: safeReferer,
      ...customHeaders,
      ...(cookie ? { Cookie: cookie } : {}),
    };

    const timeoutMs = Math.max(2000, Math.min(12000, Number(row.timeout_ms || 10000)));
    const loginGateRe = /请先登录|登录后查看|登录后下载|会员可见|仅限会员|需要登录|尚未登录|先登录好账户|点击登录/i;
    let effectiveTitle = stripHtmlTags(title || '');
    if (GENERIC_LINK_LABELS_RE.test(effectiveTitle)) effectiveTitle = '';

    const visited = new Set([safeReferer]);
    const queue = [{ url: targetUrl, referer: safeReferer, hop: 1 }];
    const extractedHits = [];
    const seenKeys = new Set();
    let needsLoginHint = false;
    let cookieExpiredHint = false;
    let siteTransientError = '';
    let stepsFetched = 0;
    const throttleMs = isPublicThrottleTarget(targetUrl) ? 260 : 0;

    while (queue.length > 0 && extractedHits.length === 0) {
      const step = queue.shift();
      if (!step || !step.url || visited.has(step.url) || step.hop > 3) continue;
      visited.add(step.url);

      if (throttleMs > 0 && stepsFetched > 0) {
        await new Promise((r) => setTimeout(r, throttleMs));
      }

      let fetchedStep;
      try {
        fetchedStep = await fetchBinaryHtml(step.url, {
          headers: { ...reqHeaders, ...(step.referer ? { Referer: step.referer } : {}) },
          timeoutMs,
          httpClient: this.httpClient,
        });
      } catch (err) {
        siteTransientError = String(err?.message || err);
        continue;
      }
      stepsFetched += 1;

      const decodedStep = decodeHtmlBuffer(fetchedStep.buffer || Buffer.alloc(0), fetchedStep.contentType, prefCharset);
      const wafErr = detectWafFromBuffer(fetchedStep.buffer, fetchedStep.contentType, decodedStep.text, fetchedStep.status);
      if (wafErr) {
        return {
          ok: false,
          status: 429,
          code: 'WAF_RATE_LIMITED',
          message: wafErr,
        };
      }
      if (!fetchedStep.ok) continue;

      const stepFinalUrl = fetchedStep.finalUrl || step.url;
      const redirectProvider = detectNetdiskProvider(stepFinalUrl);
      if (redirectProvider && redirectProvider !== 'unknown') {
        const parsedRedir = parseShareUrlMultiDisk(stepFinalUrl);
        const cleanedRedir = cleanShareUrl(stepFinalUrl);
        const rKey = buildDedupKey(cleanedRedir);
        if (cleanedRedir && !seenKeys.has(rKey)) {
          seenKeys.add(rKey);
          const hit = normalizeSearchHit(
            {
              title: effectiveTitle || title || keyword || '网盘资源',
              shareUrl: cleanedRedir,
              passcode: parsedRedir.passcode || '',
              provider: redirectProvider,
              summary: `来源页: ${step.url}`,
              subSource: 'custom_html',
            },
            { sourceId: row.id, sourceName: row.name }
          );
          if (hit) extractedHits.push(stripInternalHitFields(hit));
        }
        break;
      }

      const stepTransientErr = detectSiteTransientError(decodedStep.text, fetchedStep.status);
      if (stepTransientErr) {
        if (!siteTransientError) siteTransientError = stepTransientErr;
        continue;
      }

      const stepHeading = extractPageTitleFromHtml(decodedStep.text).pageHeading || '';
      if (
        stepHeading &&
        stepHeading.length >= 4 &&
        !GENERIC_LINK_LABELS_RE.test(stepHeading) &&
        !DETAIL_EXCLUDE_TEXT_RE.test(stepHeading) &&
        !/^(?:下载|文件下载|资源下载|提示|信息提示|搜索中心|跳转)/.test(stepHeading) &&
        (!effectiveTitle || effectiveTitle.length < 4)
      ) {
        effectiveTitle = stepHeading;
      }

      const dHits = parseCustomHtmlSearchResults(decodedStep.text, {
        pageUrl: stepFinalUrl,
        keyword,
        sourceId: row.id,
        sourceName: row.name,
        fallbackTitle: effectiveTitle || title,
        fallbackMeta: {
          sizeText,
          sizeBytes: Number(sizeBytes || 0),
          publishedAt: publishedAt || updatedAt || '',
          updatedAt: updatedAt || publishedAt || '',
        },
      });
      if (dHits.length > 0) {
        for (const dh of dHits) {
          const k = buildDedupKey(dh.shareUrl);
          if (seenKeys.has(k)) continue;
          seenKeys.add(k);
          extractedHits.push(stripInternalHitFields(dh));
        }
        break;
      }

      if (loginGateRe.test(decodedStep.text)) {
        if (!cookie) needsLoginHint = true;
        else cookieExpiredHint = true;
      }

      if (step.hop < 3) {
        const nextLinks = extractFollowUpDownloadUrls(decodedStep.text, stepFinalUrl, {
          visited,
          maxCount: 2,
        });
        for (const nl of nextLinks) {
          if (!visited.has(nl.url)) {
            queue.push({ url: nl.url, referer: stepFinalUrl, hop: step.hop + 1 });
          }
        }
      }
    }

    if (extractedHits.length === 0) {
      if (siteTransientError) {
        return { ok: false, status: 502, code: 'SITE_ERROR', message: `目标站点异常：${siteTransientError}` };
      }
      if (needsLoginHint) {
        return { ok: false, status: 401, code: 'LOGIN_REQUIRED', message: '该资源需登录个人会员后可见网盘链接，请先在聚合源管理中一键登录提取登录态' };
      }
      if (cookieExpiredHint) {
        return { ok: false, status: 401, code: 'COOKIE_EXPIRED', message: '目标站仍提示需要登录（当前登录态可能已过期），请在聚合源管理中重新扫码更新登录态' };
      }
      return { ok: false, status: 404, code: 'NO_NETDISK_LINK', message: '未在该资源详情/下载页中解析到主流网盘分享链接（可能是站内直链压缩包或需站内积分确认）' };
    }

    let finalItems = extractedHits;
    if (checkLink && finalItems.length > 0) {
      try {
        const probes = await batchProbeShareLinks(
          finalItems.map((it) => ({ shareUrl: it.shareUrl, passcode: it.passcode })),
          { httpClient: this.httpClient, concurrency: 2 }
        );
        finalItems = finalItems.map((it, idx) => {
          const pr = probes[idx] || {};
          const nextSizeBytes = Number(it.sizeBytes || 0) > 0 ? Number(it.sizeBytes) : Number(pr.sizeBytes || 0);
          const nextSizeText = String(it.sizeText || pr.sizeText || (nextSizeBytes > 0 ? formatShareBytesHuman(nextSizeBytes) : ''));
          const nextUpdatedAt = String(it.updatedAt || it.publishedAt || pr.updatedAt || pr.publishedAt || '');
          const nextPublishedAt = String(it.publishedAt || it.updatedAt || pr.publishedAt || pr.updatedAt || '');
          return {
            ...it,
            checkStatus: pr.status || 'unknown',
            alive: pr.alive ?? null,
            checkReason: pr.reason || '',
            ...(nextSizeBytes > 0 ? { sizeBytes: nextSizeBytes } : {}),
            ...(nextSizeText ? { sizeText: nextSizeText } : {}),
            ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
            ...(nextPublishedAt ? { publishedAt: nextPublishedAt } : {}),
            ...(Number(pr.fileCount || 0) > 0 ? { fileCount: Number(pr.fileCount) } : {}),
            ...(Number(pr.rootItemsCount || 0) > 0 ? { rootItemsCount: Number(pr.rootItemsCount) } : {}),
          };
        });
      } catch {
        // 测活失败不阻断返回已提取的真实链接
      }
    }

    const primary = finalItems[0];
    if (this._detailResolveCache.size >= 500) {
      const oldestKey = this._detailResolveCache.keys().next().value;
      if (oldestKey) this._detailResolveCache.delete(oldestKey);
    }
    this._detailResolveCache.set(cacheKey, {
      item: primary,
      items: finalItems,
      expiresAt: now + 30 * 60 * 1000,
    });

    return {
      ok: true,
      cached: false,
      item: primary,
      items: finalItems,
      stepsFetched,
    };
  }

  /** 方案 A 手动加载个人资源站下一页（每次仅发 1 次列表请求，严格同域校验防 SSRF） */
  async searchSourceNextPage({
    sourceId = '',
    query = '',
    pageUrl = '',
    category = 'all',
    providers = [],
    checkLinks = false,
    lazyDetail = true,
  } = {}) {
    const sid = String(sourceId || '').trim();
    const targetPageUrl = String(pageUrl || '').trim();
    if (!sid || !targetPageUrl) {
      return { ok: false, status: 400, code: 'BAD_REQUEST', message: '缺少 sourceId 或 pageUrl 参数' };
    }
    const row = this.getSourceRow(sid);
    if (!row || row.type !== 'custom_html') {
      return { ok: false, status: 404, code: 'SOURCE_NOT_FOUND', message: '对应的个人资源站搜索源不存在' };
    }
    const mapping = safeJsonParse(row.mapping_json, {});
    const template = String(mapping.searchUrlTemplate || row.base_url || '').trim();
    let siteUrl = String(mapping.siteUrl || '').trim();
    if (!siteUrl && template) {
      try {
        siteUrl = new URL(template.replace(/\{keyword\}|\{query\}/gi, 'test')).origin;
      } catch {
        siteUrl = '';
      }
    }
    if (!siteUrl || !isAllowedDetailUrl(targetPageUrl, siteUrl)) {
      return { ok: false, status: 400, code: 'SSRF_BLOCKED', message: '下一页地址与该资源站域名不匹配或属于禁止访问地址' };
    }

    const started = Date.now();
    const cookie = this._decryptSourceCookie(row);
    const customHeaders = this._buildHeaders(row);
    delete customHeaders.Cookie;
    delete customHeaders.cookie;

    try {
      const execRes = await this._executeCustomHtmlSearch(
        {
          template,
          siteUrl,
          charset: normalizeCustomCharset(mapping.charset || 'auto'),
          queryEncoding: normalizeCustomQueryEncoding(mapping.queryEncoding || 'auto'),
          followDetailPages: mapping.followDetailPages !== false,
          cookie,
          headers: customHeaders,
          timeoutMs: Number(row.timeout_ms || 12000),
          sourceId: row.id,
          sourceName: row.name,
        },
        String(query || '').trim(),
        {
          maxDetailPages: lazyDetail ? 40 : 20,
          maxListPages: 1,
          lazyDetail: Boolean(lazyDetail),
          explicitPageUrl: targetPageUrl,
        }
      );

      const complianceCfg = this.db ? this.db.getPreference('complianceFilter') : null;
      const compliant = filterCompliantItems(execRes.hits, complianceCfg);
      let items = compliant.items.map(stripInternalHitFields);

      const catFilter = String(category || 'all').trim().toLowerCase();
      if (catFilter && catFilter !== 'all') {
        items = items.filter((it) => {
          if (catFilter === 'video') return it.category === 'video' || it.category === 'video_series';
          return it.category === catFilter;
        });
      }
      const providerSet = new Set(
        (Array.isArray(providers) ? providers : []).map((p) => String(p || '').trim().toLowerCase()).filter(Boolean)
      );
      if (providerSet.size > 0) {
        items = items.filter((it) => it.needsResolve || providerSet.has(it.provider));
      }

      if (checkLinks) {
        const directIndices = [];
        const probeInputs = [];
        items.forEach((it, idx) => {
          if (!it.needsResolve && it.shareUrl) {
            directIndices.push(idx);
            probeInputs.push({ shareUrl: it.shareUrl, passcode: it.passcode });
          }
        });
        if (probeInputs.length > 0) {
          const probes = await batchProbeShareLinks(probeInputs, { httpClient: this.httpClient, concurrency: 5 });
          directIndices.forEach((origIdx, pIdx) => {
            const it = items[origIdx];
            const pr = probes[pIdx] || {};
            const nextSizeBytes = Number(it.sizeBytes || 0) > 0 ? Number(it.sizeBytes) : Number(pr.sizeBytes || 0);
            const nextSizeText = String(it.sizeText || pr.sizeText || (nextSizeBytes > 0 ? formatShareBytesHuman(nextSizeBytes) : ''));
            const nextUpdatedAt = String(it.updatedAt || it.publishedAt || pr.updatedAt || pr.publishedAt || '');
            const nextPublishedAt = String(it.publishedAt || it.updatedAt || pr.publishedAt || pr.updatedAt || '');
            items[origIdx] = {
              ...it,
              checkStatus: pr.status || 'unknown',
              alive: pr.alive ?? null,
              checkReason: pr.reason || '',
              ...(nextSizeBytes > 0 ? { sizeBytes: nextSizeBytes } : {}),
              ...(nextSizeText ? { sizeText: nextSizeText } : {}),
              ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
              ...(nextPublishedAt ? { publishedAt: nextPublishedAt } : {}),
              ...(Number(pr.fileCount || 0) > 0 ? { fileCount: Number(pr.fileCount) } : {}),
              ...(Number(pr.rootItemsCount || 0) > 0 ? { rootItemsCount: Number(pr.rootItemsCount) } : {}),
            };
          });
        }
      }

      return {
        ok: true,
        sourceId: row.id,
        sourceName: row.name,
        items,
        count: items.length,
        filteredOutCount: compliant.filteredOutCount,
        pagination: execRes.pagination,
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      const code = err?.code === 'WAF_RATE_LIMITED' ? 'WAF_RATE_LIMITED' : 'NEXT_PAGE_ERROR';
      const status = code === 'WAF_RATE_LIMITED' ? 429 : 502;
      return {
        ok: false,
        status,
        code,
        message: String(err?.message || err),
        latencyMs: Date.now() - started,
      };
    }
  }

  async _queryCustomHtmlSource(row, keyword, { limit = 40, maxListPages = 1, lazyDetail = false, onSourceProgress = null } = {}) {
    const mapping = safeJsonParse(row.mapping_json, {});
    const template = String(mapping.searchUrlTemplate || row.base_url || '').trim();
    if (!template.includes('{keyword}') && !template.includes('{query}') && parsePanBotShareSiteUrl(template)) {
      const panBotRes = await this._tryQueryPanBotShareSite(
        { ...row, base_url: template },
        keyword,
        { limit: Math.max(20, Number(limit || 40)), onSourceProgress }
      );
      if (panBotRes.matched) {
        return { hits: panBotRes.hits, pagination: null, warning: '' };
      }
    }
    const siteUrl = String(mapping.siteUrl || '').trim();
    const charset = normalizeCustomCharset(mapping.charset || 'auto');
    const queryEncoding = normalizeCustomQueryEncoding(mapping.queryEncoding || 'auto');
    const followDetailPages = mapping.followDetailPages !== false;
    const cookie = this._decryptSourceCookie(row);
    const customHeaders = this._buildHeaders(row);
    delete customHeaders.Cookie;
    delete customHeaders.cookie;

    const maxDetailPages = lazyDetail
      ? Math.max(40, Math.min(100, Number(limit || 60)))
      : Math.max(10, Math.min(20, Number(limit || 15)));
    const effectiveListPages = lazyDetail ? 1 : Math.max(1, Math.min(3, Number(maxListPages || 1)));

    const result = await this._executeCustomHtmlSearch(
      {
        template,
        siteUrl,
        charset,
        queryEncoding,
        followDetailPages,
        cookie,
        headers: customHeaders,
        timeoutMs: Number(row.timeout_ms || 12000),
        sourceId: row.id,
        sourceName: row.name,
      },
      keyword,
      { maxDetailPages, maxListPages: effectiveListPages, lazyDetail, onDetailProgress: onSourceProgress }
    );
    if (result.hits.length === 0) {
      if (result.wafTripped && result.wafError) {
        const err = new Error(result.wafError);
        err.code = 'WAF_RATE_LIMITED';
        throw err;
      }
      if (result.siteTransientError) {
        throw new Error(`目标站点自身服务异常或维护中：${result.siteTransientError}`);
      }
      if (result.needsLoginHint) {
        throw new Error('目标站下载页需会员登录后可见网盘链接，请在聚合源管理中重新一键登录提取本机加密登录态');
      }
      if (result.cookieExpiredHint) {
        throw new Error('目标站下载页仍提示需要登录（当前登录态可能已过期），请在聚合源管理中点击该源的「登录态」重新扫码登录');
      }
    }
    return {
      hits: result.hits,
      pagination: result.pagination || null,
      warning: result.wafTripped ? result.wafError : '',
    };
  }

  /**
   * 小白第 1 步「智能生成规则」探测接口：
   * 接收用户粘贴的搜索结果页网址（或网站首页）+ 可选示例词 + 可选本机加密 Cookie，
   * 自动识别网页标题、UTF-8/GBK 编码、传统 ASP `%uXXXX` 查询编码、推导 `{keyword}` 搜索模板（含首页 `<form>` 探测），并试抓样本链接。
   */
  async detectHtmlSource({ url = '', sampleKeyword = '', cookie = '', charset = 'auto', queryEncoding = 'auto', timeoutMs = 12000 } = {}) {
    const rawUrl = String(url || '').trim();
    const sample = String(sampleKeyword || '').trim();
    if (!rawUrl) {
      return { ok: false, status: 400, code: 'URL_REQUIRED', message: '请粘贴目标网站的搜索结果页网址或首页网址' };
    }

    const normalizedUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    let parsedUrl;
    try {
      parsedUrl = new URL(normalizedUrl.replace(/\{keyword\}|\{query\}/gi, 'test'));
    } catch {
      return { ok: false, status: 400, code: 'INVALID_URL', message: '网址格式无效，请粘贴完整的 http:// 或 https:// 链接' };
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      return { ok: false, status: 400, code: 'INVALID_PROTOCOL', message: '仅支持 http:// 或 https:// 网页地址' };
    }

    const inferred = inferSearchUrlTemplate(normalizedUrl, sample);
    const prefQueryEnc = normalizeCustomQueryEncoding(queryEncoding);
    const initialFetchEnc =
      prefQueryEnc !== 'auto'
        ? prefQueryEnc
        : inferred.queryEncoding && inferred.queryEncoding !== 'auto'
          ? inferred.queryEncoding
          : inferred.detectedCharset === 'gbk'
            ? 'gbk'
            : 'utf-8';
    const fetchUrl = /\{keyword\}|\{query\}/i.test(normalizedUrl)
      ? buildCustomHtmlRequestUrl(normalizedUrl, sample || 'Python', initialFetchEnc)
      : normalizedUrl;

    const reqHeaders = {
      'User-Agent': DEFAULT_BROWSER_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Referer: `${parsedUrl.origin}/`,
      ...(cookie ? { Cookie: String(cookie).trim() } : {}),
    };

    let fetched;
    try {
      fetched = await fetchBinaryHtml(fetchUrl, {
        headers: reqHeaders,
        timeoutMs: Math.max(2000, Number(timeoutMs || 12000)),
        httpClient: this.httpClient,
      });
    } catch (err) {
      return {
        ok: false,
        status: 502,
        code: 'SITE_UNREACHABLE',
        message: `无法连接到目标网站：${String(err?.message || err)}`,
      };
    }

    if (!fetched.ok) {
      return {
        ok: false,
        status: 502,
        code: 'SITE_HTTP_ERROR',
        message: `目标网站返回 HTTP ${fetched.status}，请确认网址是否可访问或是否需要先登录会员`,
      };
    }

    const prefCharset = normalizeCustomCharset(charset);
    const decoded = decodeHtmlBuffer(fetched.buffer, fetched.contentType, prefCharset);
    const finalPageUrl = fetched.finalUrl || fetchUrl;
    const { siteTitle } = extractPageTitleFromHtml(decoded.text);

    let template = inferred.ok ? inferred.template : '';
    let matchedBy = inferred.matchedBy;
    let detectedCharset =
      prefCharset !== 'auto'
        ? prefCharset
        : decoded.charset === 'gbk' || inferred.detectedCharset === 'gbk'
          ? 'gbk'
          : 'utf-8';
    let detectedQueryEncoding =
      prefQueryEnc !== 'auto'
        ? prefQueryEnc
        : inferred.queryEncoding && inferred.queryEncoding !== 'auto'
          ? inferred.queryEncoding
          : detectedCharset;
    let formDetected = null;

    if (!template) {
      formDetected = detectSearchFormFromHtml(decoded.text, finalPageUrl);
      if (formDetected?.template) {
        template = formDetected.template;
        matchedBy = 'html_form';
        if (prefCharset === 'auto' && formDetected.acceptCharset === 'gbk') {
          detectedCharset = 'gbk';
          if (prefQueryEnc === 'auto') detectedQueryEncoding = 'gbk';
        }
      }
    }

    const siteUrl = inferred.siteUrl || parsedUrl.origin;
    let execRes = {
      hits: [],
      directLinkCount: 0,
      detailLinkCount: 0,
      detailFetchedCount: 0,
      usedQueryEncoding: detectedQueryEncoding,
      needsLoginHint: false,
    };

    const probeKeyword = sample || 'Python';
    if (template) {
      try {
        // 若用户贴的就是带查询词的结果页，直接复用当前已拉取的 HTML（免二次请求列表页）
        const reuseCurrentHtml = !formDetected && !/\{keyword\}|\{query\}/i.test(normalizedUrl);
        execRes = await this._executeCustomHtmlSearch(
          {
            template,
            siteUrl,
            charset: detectedCharset,
            queryEncoding: formDetected && prefQueryEnc === 'auto' ? 'auto' : detectedQueryEncoding,
            followDetailPages: true,
            cookie: String(cookie || '').trim(),
            timeoutMs: Math.max(2000, Number(timeoutMs || 12000)),
            sourceId: 'detect_preview',
            sourceName: siteTitle || parsedUrl.hostname,
          },
          probeKeyword,
          {
            maxDetailPages: 3,
            maxListPages: 1,
            preloadedPage: reuseCurrentHtml
              ? { reqUrl: fetchUrl, finalUrl: finalPageUrl, html: decoded.text, detectedCharset, usedQueryEncoding: detectedQueryEncoding }
              : null,
          }
        );
        if (prefQueryEnc === 'auto' && execRes.usedQueryEncoding === 'asp_escape') {
          detectedQueryEncoding = 'asp_escape';
        }
      } catch {
        // 试拉失败不阻断模板生成，继续返回已识别的站点名/编码/模板
      }
    }

    const complianceCfg = this.db ? this.db.getPreference('complianceFilter') : null;
    const compliant = filterCompliantItems(execRes.hits, complianceCfg);
    const samples = compliant.items.slice(0, 6).map(stripInternalHitFields);

    const csLabel = detectedCharset.toUpperCase();
    const parts = [
      detectedQueryEncoding === 'asp_escape' ? `已识别网页编码 ${csLabel} · ASP %u 检索` : `已识别网页编码 ${csLabel}`,
    ];
    if (template) {
      parts.push(formDetected ? '已自动从首页搜索框提取查询模板' : '已自动生成 {keyword} 搜索模板');
    } else {
      parts.push('未能自动识别搜索参数，建议先在该站搜一个词再粘贴结果页网址，或展开高级选项手工填入 {keyword}');
    }
    if (samples.length > 0) {
      parts.push(`试拉命中 ${samples.length} 条网盘样本`);
    } else if (execRes.needsLoginHint) {
      parts.push('详情页提示需要登录可见网盘链，请在下方第 2 步一键登录提取本机加密登录态');
    }

    return {
      ok: true,
      title: siteTitle || parsedUrl.hostname,
      siteTitle: siteTitle || parsedUrl.hostname,
      siteName: siteTitle || parsedUrl.hostname,
      siteUrl,
      searchUrlTemplate: template,
      template,
      templateInferred: Boolean(template),
      matchedBy,
      charset: detectedCharset,
      queryEncoding: detectedQueryEncoding,
      followDetailPages: true,
      hasCookie: Boolean(String(cookie || '').trim()),
      directLinkCount: execRes.directLinkCount,
      detailLinkCount: execRes.detailLinkCount,
      detailFetchedCount: execRes.detailFetchedCount,
      sampleCount: samples.length,
      samples,
      needsLoginHint: Boolean(execRes.needsLoginHint),
      message: parts.join(' · '),
    };
  }

  async _queryOneSource(row, keyword, { limit = 40, maxListPages = 1, lazyDetail = false, onSourceProgress = null } = {}) {
    const started = Date.now();
    try {
      let hits = [];
      let pagination = null;
      let warning = '';
      if (row.type === 'pan_relay') hits = await this._queryPanRelay(row, keyword, { onSourceProgress });
      else if (row.type === 'pansou_json') hits = await this._queryPanSouJson(row, keyword);
      else if (row.type === 'custom_json') hits = await this._queryCustomJson(row, keyword, { limit, onSourceProgress });
      else if (row.type === 'custom_html') {
        const customRes = await this._queryCustomHtmlSource(row, keyword, { limit, maxListPages, lazyDetail, onSourceProgress });
        hits = Array.isArray(customRes) ? customRes : (customRes?.hits || []);
        pagination = customRes?.pagination || null;
        warning = customRes?.warning || '';
      } else if (row.type === 'local_manifest') hits = await this._queryLocalManifest(row, keyword);
      else if (row.type === 'telegram_channels') hits = await this._queryTelegramChannels(row, keyword, { onSourceProgress });

      const statusMsg = warning
        ? `命中 ${hits.length} 条（${warning.slice(0, 80)}）`
        : `命中 ${hits.length} 条 (${Date.now() - started}ms)`;
      this.db.db
        .prepare('UPDATE search_sources SET last_status = ?, last_message = ?, last_checked_at = ? WHERE id = ?')
        .run('ok', statusMsg, nowIso(), row.id);
      return {
        ok: true,
        sourceId: row.id,
        sourceName: row.name,
        count: hits.length,
        latencyMs: Date.now() - started,
        hits,
        pagination,
        warning,
      };
    } catch (err) {
      const msg = String(err?.message || err).slice(0, 240);
      this.db.db
        .prepare('UPDATE search_sources SET last_status = ?, last_message = ?, last_checked_at = ? WHERE id = ?')
        .run('error', msg, nowIso(), row.id);
      return {
        ok: false,
        sourceId: row.id,
        sourceName: row.name,
        count: 0,
        latencyMs: Date.now() - started,
        error: msg,
        code: err?.code || '',
        hits: [],
        pagination: null,
        warning: '',
      };
    }
  }

  /**
   * 真实探测 Pan-Relay 流式/JSON 接口（严禁只 ping 首页 HTML 200 就报成功）
   */
  async _probePanRelayStream(row, keyword = 'test') {
    const base = trimTrailingSlash(row.base_url);
    const parsedBase = new URL(base);
    const origin = parsedBase.origin;
    const basePath = parsedBase.pathname.replace(/\/+$/, '');
    const apiRoot = basePath && !/\/api(?:\/|$)/i.test(basePath) ? `${origin}${basePath}` : origin;
    const headers = this._buildHeaders(row, { Referer: `${apiRoot}/` });
    const isPanBotSite = Boolean(parsePanBotShareSiteUrl(row.base_url));
    const probeTimeoutMs = isPanBotSite
      ? Math.max(2000, Math.min(4000, Number(row.timeout_ms || 4000)))
      : Math.max(2000, Math.min(10000, Number(row.timeout_ms || 10000)));
    const explicitStream = /\/api\/(?:v1\/)?search(?:_stream|\/stream)$/i.test(basePath);
    const explicitJson = /\/api\/(?:v1\/)?search$/i.test(basePath);

    // 1. 优先真实探测 /api/search_stream?keyword=test
    if (!explicitJson) {
      const primaryStreamUrl = new URL(explicitStream ? base : `${apiRoot}/api/search_stream`);
      primaryStreamUrl.searchParams.set('keyword', keyword);
      const sseRes = await this._querySseEndpoint(primaryStreamUrl.toString(), {
        headers,
        timeoutMs: probeTimeoutMs,
        row,
      });
      if (sseRes.ok) {
        return {
          ok: true,
          protocol: sseRes.connectedSse ? 'pan_relay_sse' : 'pan_relay_json',
          endpoint: primaryStreamUrl.toString(),
          hits: sseRes.hits,
        };
      }
    }

    // 2. 尝试标准 JSON 搜索接口 /api/v1/search 与 /api/search
    const jsonCandidates = explicitJson ? [base] : [`${apiRoot}/api/v1/search`, `${apiRoot}/api/search`];
    for (const ep of jsonCandidates) {
      try {
        const url = new URL(ep);
        url.searchParams.set('keyword', keyword);
        url.searchParams.set('kw', keyword);
        url.searchParams.set('q', keyword);
        const raw = await this.httpClient(url.toString(), { method: 'GET', headers, timeoutMs: probeTimeoutMs });
        const parsed = await readHttpResponse(raw);
        if (parsed.ok && parsed.json) {
          const list = this._extractHitsFromJsonPayload(parsed.json, row);
          if (list !== null) {
            return { ok: true, protocol: 'pan_relay_json', endpoint: url.toString(), hits: list };
          }
        }
      } catch {
        // try next endpoint
      }
    }

    // 3. 尝试 /api/v1/search/stream
    if (!explicitStream) {
      const v1StreamUrl = new URL(`${apiRoot}/api/v1/search/stream`);
      v1StreamUrl.searchParams.set('keyword', keyword);
      v1StreamUrl.searchParams.set('kw', keyword);
      const v1Res = await this._querySseEndpoint(v1StreamUrl.toString(), {
        headers,
        timeoutMs: probeTimeoutMs,
        row,
      });
      if (v1Res.ok) {
        return {
          ok: true,
          protocol: v1Res.connectedSse ? 'pan_relay_v1_sse' : 'pan_relay_json',
          endpoint: v1StreamUrl.toString(),
          hits: v1Res.hits,
        };
      }
    }

    const panBotRes = await this._tryQueryPanBotShareSite(row, keyword, { limit: 20 });
    if (panBotRes.matched) {
      return {
        ok: true,
        protocol: 'panbot_share_v1',
        endpoint: `${parsePanBotShareSiteUrl(row.base_url)?.origin || apiRoot}/api/v1`,
        hits: panBotRes.hits,
      };
    }

    return {
      ok: false,
      code: 'STREAM_API_UNREACHABLE',
      error: `未能连上 Pan-Relay 流式接口 ${apiRoot}/api/search_stream?keyword=${encodeURIComponent(keyword)}（目标仅返回普通 HTML 网页或接口不可达）`,
      hits: [],
    };
  }

  async testSource(id, { keyword = '' } = {}) {
    const row = this.getSourceRow(id);
    if (!row) return { ok: false, message: '搜索源不存在' };
    const started = Date.now();
    const mapping = safeJsonParse(row.mapping_json, {});
    const isPanBotSite = Boolean(parsePanBotShareSiteUrl(row.base_url));
    const isChineseHub =
      row.type === 'pansou_json' ||
      isPanBotSite ||
      Boolean(mapping?.officialDefault) ||
      /so\.heyangai\.com/i.test(String(row.base_url || ''));
    const defaultProbeKw =
      row.type === 'custom_html'
        ? String(mapping?.sampleKeyword || '').trim() || 'Python'
        : isChineseHub
          ? String(mapping?.sampleKeyword || '').trim() || 'AI'
          : 'test';
    const hasExplicitKw = Boolean(String(keyword || '').trim());
    const probeKw = String(keyword || defaultProbeKw).trim() || defaultProbeKw;

    if (row.type === 'pan_relay') {
      try {
        const probed = await this._probePanRelayStream(row, probeKw);
        const latencyMs = Date.now() - started;
        if (probed.ok) {
          this.db.db
            .prepare('UPDATE search_sources SET last_status = ?, last_message = ?, last_checked_at = ? WHERE id = ?')
            .run('ok', `流式连通 (${probed.protocol}) · 命中 ${probed.hits.length} 条 (${latencyMs}ms)`, nowIso(), row.id);
          return {
            ok: true,
            protocol: probed.protocol,
            endpoint: probed.endpoint,
            source: this._serializeSource(this.getSourceRow(id)),
            sampleCount: probed.hits.length,
            latencyMs,
            error: '',
          };
        }
        const errMsg = String(probed.error || 'Pan-Relay 流式接口探测失败').slice(0, 240);
        this.db.db
          .prepare('UPDATE search_sources SET last_status = ?, last_message = ?, last_checked_at = ? WHERE id = ?')
          .run('error', errMsg, nowIso(), row.id);
        return {
          ok: false,
          code: probed.code || 'STREAM_API_UNREACHABLE',
          source: this._serializeSource(this.getSourceRow(id)),
          sampleCount: 0,
          latencyMs,
          error: errMsg,
          message: errMsg,
        };
      } catch (err) {
        const errMsg = String(err?.message || err).slice(0, 240);
        this.db.db
          .prepare('UPDATE search_sources SET last_status = ?, last_message = ?, last_checked_at = ? WHERE id = ?')
          .run('error', errMsg, nowIso(), row.id);
        return {
          ok: false,
          code: 'STREAM_PROBE_ERROR',
          source: this._serializeSource(this.getSourceRow(id)),
          sampleCount: 0,
          latencyMs: Date.now() - started,
          error: errMsg,
          message: errMsg,
        };
      }
    }

    let res = await this._queryOneSource(row, probeKw, { limit: 12, maxListPages: 1, lazyDetail: false });
    // P1-8：若中文聚合站未显式传测试词且默认词未命中，补探一次空词全目录列表，防止把站内正常中文目录误报为「命中 0 条」
    if (res.ok && res.count === 0 && !hasExplicitKw && isChineseHub) {
      const catalogProbe = await this._queryOneSource(row, '', { limit: 20, maxListPages: 1, lazyDetail: false });
      if (catalogProbe.ok && catalogProbe.count > 0) {
        res = catalogProbe;
      }
    }
    return {
      ok: res.ok,
      source: this._serializeSource(this.getSourceRow(id)),
      sampleCount: res.count,
      latencyMs: res.latencyMs,
      error: res.error || '',
    };
  }

  /** 检索本地合规私有收益库并转为置顶命中记录 */
  _searchPrivateLibraryHits(keyword, { category = 'all', providers = [] } = {}) {
    if (!this.library || typeof this.library.listItems !== 'function') return [];
    const libRes = this.library.listItems({ query: keyword, category, limit: 30 });
    const providerSet = new Set((Array.isArray(providers) ? providers : []).map((p) => String(p || '').trim().toLowerCase()).filter(Boolean));
    const hits = [];
    for (const item of libRes.items || []) {
      const activeLinks = (item.links || []).filter((l) => l.status !== 'dead' && !l.isVoid);
      const candidates = activeLinks.length > 0 ? activeLinks : item.links || [];
      const chosen =
        providerSet.size > 0
          ? candidates.find((l) => providerSet.has(String(l.provider || '').toLowerCase()))
          : candidates[0];
      if (!chosen || !chosen.shareUrl) continue;
      hits.push({
        id: `libhit_${item.id}`,
        libraryItemId: item.id,
        fromPrivateLibrary: true,
        badge: '私有收益库',
        title: item.title,
        shareUrl: chosen.shareUrl,
        passcode: chosen.passcode || '',
        passCode: chosen.passcode || '',
        provider: chosen.provider || detectNetdiskProvider(chosen.shareUrl),
        category: item.category || 'other',
        sizeText: item.sizeBytes ? `${(item.sizeBytes / (1024 ** 2)).toFixed(1)} MB` : '',
        updatedAt: item.updatedAt || '',
        summary: item.summary || '',
        sourceId: 'private_library',
        sourceName: '本地私有收益库',
        subSource: 'library',
        channelName: '私有收益库',
        tags: Array.isArray(item.tags) ? item.tags : [],
        allLinks: activeLinks.map((l) => ({ provider: l.provider, shareUrl: l.shareUrl, passcode: l.passcode, status: l.status })),
        checkStatus: chosen.status || 'alive',
        alive: chosen.alive ?? (chosen.status === 'alive' ? true : null),
      });
    }
    return hits;
  }

  /** 多源并发聚合搜索 + 私有库优先置顶 + 合规守门 + 去重 + 可选并发测活（支持方案A lazyDetail 按页快搜、分页透传与 SSE discover.progress 实时广播） */
  async search({
    query = '',
    category = 'all',
    providers = [],
    provider = '',
    sourceIds = [],
    checkLinks = false,
    prioritizeLibrary = true,
    lazyDetail = false,
    limit = 60,
    searchId = '',
    onProgress = null,
  } = {}) {
    const resolvedSearchId = String(searchId || '').trim() || createId('srch');
    const searchStartedAt = Date.now();
    const keyword = String(query || '').trim();

    if (!keyword) {
      return {
        ok: true,
        searchId: resolvedSearchId,
        query: '',
        items: [],
        privateLibraryCount: 0,
        filteredOutCount: 0,
        sourceStats: [],
        pagination: [],
        message: '请输入搜索关键词',
      };
    }

    const effectiveProviders = Array.isArray(providers) && providers.length > 0
      ? providers
      : provider
        ? [provider]
        : [];

    const complianceCfg = this.db.getPreference('complianceFilter');
    // 查询词本身也做商用合规校验
    const queryFiltered = filterCompliantItems([{ title: keyword }], complianceCfg);
    if (queryFiltered.filteredOutCount > 0) {
      return {
        ok: true,
        searchId: resolvedSearchId,
        query: keyword,
        items: [],
        privateLibraryCount: 0,
        filteredOutCount: 1,
        filteredReasons: queryFiltered.filteredReasons,
        sourceStats: [],
        pagination: [],
        blockedByCompliance: true,
        message: '搜索关键词触发商用合规过滤规则，已拦截',
      };
    }

    let sourceRows = this.db.db
      .prepare('SELECT * FROM search_sources WHERE enabled = 1 ORDER BY priority ASC, created_at ASC')
      .all();
    const explicitSourceFilter = Array.isArray(sourceIds) && sourceIds.length > 0;
    if (explicitSourceFilter) {
      const allow = new Set(sourceIds);
      sourceRows = sourceRows.filter((r) => allow.has(r.id));
    }

    const includePrivateLib =
      prioritizeLibrary !== false &&
      (!explicitSourceFilter || sourceIds.includes('private_library')) &&
      this.library &&
      typeof this.library.listItems === 'function';
    const totalSources = sourceRows.length + (includePrivateLib ? 1 : 0);

    // 实时进度状态聚合器（保证 percent 单调递增、foundCount 实时累计、与前端雷达面板 100% 字节级对齐）
    const sourceProgressMap = new Map();
    if (includePrivateLib) {
      sourceProgressMap.set('private_library', {
        sourceId: 'private_library',
        sourceName: '本地私有收益库',
        sourceType: 'private_library',
        status: 'pending',
        count: 0,
        detailDone: 0,
        detailTotal: 0,
        latencyMs: 0,
        error: '',
      });
    }
    for (const row of sourceRows) {
      sourceProgressMap.set(row.id, {
        sourceId: row.id,
        sourceName: row.name,
        sourceType: row.type,
        status: 'pending',
        count: 0,
        detailDone: 0,
        detailTotal: 0,
        latencyMs: 0,
        error: '',
      });
    }

    let maxEmittedPercent = 0;
    let lastTitleGlobal = '';
    let aliveCountGlobal = 0;
    let checkedCountGlobal = 0;
    let totalToCheckGlobal = 0;
    let lastPulseAt = 0;

    const computeScanPercent = () => {
      const cap = checkLinks ? 75 : 95;
      const denom = Math.max(1, sourceProgressMap.size);
      let acc = 0;
      for (const st of sourceProgressMap.values()) {
        if (st.status === 'done' || st.status === 'error') {
          acc += 1;
        } else if (st.status === 'running') {
          if (st.detailTotal > 0) {
            acc += 0.1 + 0.85 * Math.min(1, st.detailDone / st.detailTotal);
          } else if (st.count > 0) {
            acc += 0.55;
          } else {
            acc += 0.12;
          }
        }
      }
      return Math.min(cap, Math.max(10, Math.round(10 + (acc / denom) * (cap - 10))));
    };

    const computeAggregates = () => {
      let foundSum = 0;
      let completedCount = 0;
      let detailDoneSum = 0;
      let detailTotalSum = 0;
      for (const st of sourceProgressMap.values()) {
        foundSum += Number(st.count || 0);
        if (st.status === 'done' || st.status === 'error') completedCount += 1;
        detailDoneSum += Number(st.detailDone || 0);
        detailTotalSum += Number(st.detailTotal || 0);
      }
      return { foundSum, completedCount, detailDoneSum, detailTotalSum };
    };

    const emitDiscoverProgress = ({
      phase,
      percent,
      message,
      source = null,
      foundCountOverride = null,
      detailDoneOverride = null,
      detailTotalOverride = null,
      lastTitle = '',
      forcePulse = false,
    }) => {
      if (lastTitle) lastTitleGlobal = String(lastTitle).slice(0, 120);
      const agg = computeAggregates();
      const rawPct = Number.isFinite(Number(percent)) ? Number(percent) : computeScanPercent();
      const clampedPct = phase === 'done' ? 100 : Math.min(99, Math.max(maxEmittedPercent, Math.round(rawPct)));
      maxEmittedPercent = clampedPct;

      const payload = {
        searchId: resolvedSearchId,
        query: keyword,
        phase,
        percent: clampedPct,
        message: String(message || ''),
        foundCount: foundCountOverride !== null ? Number(foundCountOverride) : agg.foundSum,
        aliveCount: aliveCountGlobal,
        totalSources,
        completedSources: agg.completedCount,
        detailDone: detailDoneOverride !== null ? Number(detailDoneOverride) : agg.detailDoneSum,
        detailTotal: detailTotalOverride !== null ? Number(detailTotalOverride) : agg.detailTotalSum,
        checkedCount: checkedCountGlobal,
        totalToCheck: totalToCheckGlobal,
        lastTitle: lastTitleGlobal,
        elapsedMs: Date.now() - searchStartedAt,
        source: source ? { ...source } : null,
      };

      if (typeof onProgress === 'function') {
        try {
          onProgress(payload);
        } catch {
          // 忽略外部进度回调异常
        }
      }
      if (this.eventBus) {
        this.eventBus.emit('discover.progress', payload);
        const nowTs = Date.now();
        if (forcePulse || nowTs - lastPulseAt >= 280) {
          lastPulseAt = nowTs;
          this.eventBus.emit('topology.pulse', {
            type: phase === 'done' ? 'search_completed' : 'search_progress',
            searchId: resolvedSearchId,
            query: keyword,
            phase,
            percent: payload.percent,
            count: payload.foundCount,
            foundCount: payload.foundCount,
            aliveCount: payload.aliveCount,
            stage: phase === 'checking' ? 2 : phase === 'done' ? 5 : 1,
            label: payload.message,
          });
        }
      }
    };

    // 阶段 0：init 立刻播报，消除前端苍白骨架等待感
    emitDiscoverProgress({
      phase: 'init',
      percent: 5,
      message: totalSources > 0 ? `正在并发连接 ${totalSources} 个聚合源扫频「${keyword}」...` : '正在初始化搜索源...',
      forcePulse: true,
    });

    // 1. 私有库优先命中（排在结果最顶部，打标 fromPrivateLibrary: true, badge: '私有收益库'）
    const privateHits = includePrivateLib
      ? this._searchPrivateLibraryHits(keyword, { category, providers: effectiveProviders })
      : [];
    if (includePrivateLib) {
      const privState = sourceProgressMap.get('private_library');
      if (privState) {
        privState.status = 'done';
        privState.count = privateHits.length;
        privState.latencyMs = Date.now() - searchStartedAt;
        emitDiscoverProgress({
          phase: 'source_done',
          message:
            privateHits.length > 0
              ? `[本地私有收益库] 优先命中 ${privateHits.length} 条`
              : '[本地私有收益库] 检索完成（0 条）',
          source: privState,
          lastTitle: privateHits[0]?.title || '',
        });
      }
    }

    // P1-8：仅将置顶私有库实际渲染出来的卡片主链接放入去重集，严禁将未展示的兄弟盘链接静默吞并，确保 so.heyangai.com 多盘链接完整展示！
    const privateUrlKeys = new Set();
    for (const ph of privateHits) {
      privateUrlKeys.add(buildDedupKey(ph.shareUrl));
    }

    if (sourceRows.length === 0 && privateHits.length === 0) {
      emitDiscoverProgress({
        phase: 'done',
        percent: 100,
        foundCountOverride: 0,
        message: '尚未配置或启用任何搜索源',
        forcePulse: true,
      });
      return {
        ok: true,
        searchId: resolvedSearchId,
        query: keyword,
        items: [],
        privateLibraryCount: 0,
        filteredOutCount: 0,
        sourceStats: [],
        pagination: [],
        message: '尚未配置或启用任何搜索源，请在「搜索源设置」添加 Pan-Relay、PanSou、Telegram 公开频道、自定义 JSON 或本地清单源',
      };
    }

    const maxItems = Math.max(1, Math.min(200, Number(limit || 60)));
    const settled = await Promise.all(
      sourceRows.map(async (row) => {
        const st = sourceProgressMap.get(row.id);
        if (st) {
          st.status = 'running';
          emitDiscoverProgress({
            phase: 'source_start',
            message: `正在并发扫频 [${row.name}]...`,
            source: st,
          });
        }

        const res = await this._queryOneSource(row, keyword, {
          limit: lazyDetail ? Math.max(40, maxItems) : Math.min(20, maxItems),
          maxListPages: 1,
          lazyDetail: Boolean(lazyDetail),
          onSourceProgress: (ev = {}) => {
            if (!st) return;
            if (ev.detailDone !== undefined) st.detailDone = Number(ev.detailDone || 0);
            if (ev.detailTotal !== undefined) st.detailTotal = Number(ev.detailTotal || 0);
            if (ev.count !== undefined) st.count = Math.max(st.count, Number(ev.count || 0));
            emitDiscoverProgress({
              phase: 'source_detail_progress',
              message:
                ev.message ||
                (st.detailTotal > 0
                  ? `正在追踪 [${row.name}] 详情与下载链 (${st.detailDone}/${st.detailTotal})...`
                  : `正在接收 [${row.name}] 实时结果 (${st.count} 条)...`),
              source: st,
              detailDoneOverride: st.detailDone,
              detailTotalOverride: st.detailTotal,
              lastTitle: ev.lastTitle || '',
            });
          },
        });

        if (st) {
          st.status = res.ok ? 'done' : 'error';
          st.count = Number(res.count || 0);
          st.latencyMs = Number(res.latencyMs || 0);
          st.error = String(res.error || '');
          const lastHitTitle = Array.isArray(res.hits) && res.hits.length > 0 ? String(res.hits[res.hits.length - 1]?.title || '') : '';
          emitDiscoverProgress({
            phase: 'source_done',
            message: res.ok
              ? `[${row.name}] 扫频完成 · 命中 ${st.count} 条`
              : `[${row.name}] 扫频异常：${st.error.slice(0, 60)}`,
            source: st,
            lastTitle: lastHitTitle,
            forcePulse: true,
          });
        }
        return res;
      })
    );

    const rawHits = [];
    const sourceStats = [];
    const pagination = [];
    if (privateHits.length > 0) {
      sourceStats.push({
        sourceId: 'private_library',
        sourceName: '私有收益库（优先置顶）',
        ok: true,
        count: privateHits.length,
        latencyMs: 0,
        error: '',
      });
    }
    for (const s of settled) {
      sourceStats.push({
        sourceId: s.sourceId,
        sourceName: s.sourceName,
        ok: s.ok,
        count: s.count,
        latencyMs: s.latencyMs,
        error: s.error || '',
        ...(s.code ? { code: s.code } : {}),
        ...(s.warning ? { warning: s.warning } : {}),
      });
      if (s.pagination) {
        pagination.push(s.pagination);
      }
      rawHits.push(...s.hits);
    }

    // URL 规范化去重（支持按需懒加载条目的 detailUrl 独立去重键，避免 shareUrl='' 互相吞并）
    const dedupMap = new Map();
    for (const hit of rawHits) {
      const key = hit.needsResolve
        ? `lazy:${hit.sourceId || ''}:${hit.detailUrl || hit.id}`
        : buildDedupKey(hit.shareUrl);
      if (!hit.needsResolve && privateUrlKeys.has(key)) continue;
      if (!dedupMap.has(key)) dedupMap.set(key, hit);
    }
    let extItems = [...dedupMap.values()];

    // 商用合规过滤
    const compliant = filterCompliantItems(extItems, complianceCfg);
    extItems = compliant.items.map(stripInternalHitFields);

    // 优先展示真实主流网盘结果与按需提取个人资源站条目，磁力/未知类型排在后面（保持原始相对顺序）
    const netdiskItems = [];
    const otherItems = [];
    for (const it of extItems) {
      if (it.needsResolve || isPriorityNetdiskProvider(it.provider)) netdiskItems.push(it);
      else otherItems.push(it);
    }
    extItems = [...netdiskItems, ...otherItems];

    // 品类 & 网盘过滤
    const catFilter = String(category || 'all').trim().toLowerCase();
    if (catFilter && catFilter !== 'all') {
      extItems = extItems.filter((it) => {
        if (catFilter === 'video') return it.category === 'video' || it.category === 'video_series';
        return it.category === catFilter;
      });
    }
    const providerSet = new Set(effectiveProviders.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean));
    if (providerSet.size > 0) {
      extItems = extItems.filter((it) => it.needsResolve || providerSet.has(it.provider));
    }

    const totalMatched = privateHits.length + extItems.length;
    let items = [...privateHits, ...extItems].slice(0, maxItems);

    if (checkLinks && items.length > 0) {
      const checkIndices = [];
      const checkInputs = [];
      items.forEach((it, idx) => {
        if (!it.needsResolve && it.shareUrl) {
          checkIndices.push(idx);
          checkInputs.push({ shareUrl: it.shareUrl, passcode: it.passcode });
        }
      });
      if (checkInputs.length > 0) {
        totalToCheckGlobal = checkInputs.length;
        checkedCountGlobal = 0;
        aliveCountGlobal = 0;
        emitDiscoverProgress({
          phase: 'checking',
          percent: 76,
          foundCountOverride: items.length,
          message: `正在并发测活 ${totalToCheckGlobal} 条网盘分享链 (0/${totalToCheckGlobal})...`,
          forcePulse: true,
        });
        const probes = await batchProbeShareLinks(checkInputs, {
          httpClient: this.httpClient,
          concurrency: 5,
          onItemDone: ({ index, doneCount, total, result }) => {
            checkedCountGlobal = doneCount;
            if (result?.alive === true || result?.status === 'alive') {
              aliveCountGlobal += 1;
            }
            const origItem = items[checkIndices[index]];
            const pct = Math.min(96, 76 + Math.round((doneCount / Math.max(1, total)) * 20));
            emitDiscoverProgress({
              phase: 'checking',
              percent: pct,
              foundCountOverride: items.length,
              lastTitle: origItem?.title || '',
              message: `正在测活网盘链接 (${doneCount}/${total} · 已确认有效 ${aliveCountGlobal} 条)...`,
            });
          },
        });
        checkIndices.forEach((origIdx, pIdx) => {
          const it = items[origIdx];
          const pr = probes[pIdx] || {};
          const nextSizeBytes = Number(it.sizeBytes || 0) > 0 ? Number(it.sizeBytes) : Number(pr.sizeBytes || 0);
          const nextSizeText = String(it.sizeText || pr.sizeText || (nextSizeBytes > 0 ? formatShareBytesHuman(nextSizeBytes) : ''));
          const nextFileCount = Number(pr.fileCount || it.fileCount || 0);
          const nextRootItemsCount = Number(pr.rootItemsCount || it.rootItemsCount || 0);
          const nextUpdatedAt = String(it.updatedAt || it.publishedAt || pr.updatedAt || pr.publishedAt || '');
          const nextPublishedAt = String(it.publishedAt || it.updatedAt || pr.publishedAt || pr.updatedAt || '');
          items[origIdx] = {
            ...it,
            checkStatus: pr.status || 'unknown',
            alive: pr.alive ?? null,
            checkReason: pr.reason || '',
            ...(nextSizeBytes > 0 ? { sizeBytes: nextSizeBytes } : {}),
            ...(nextSizeText ? { sizeText: nextSizeText } : {}),
            ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
            ...(nextPublishedAt ? { publishedAt: nextPublishedAt } : {}),
            ...(nextFileCount > 0 ? { fileCount: nextFileCount } : {}),
            ...(nextRootItemsCount > 0 ? { rootItemsCount: nextRootItemsCount } : {}),
          };
        });
      }
    }

    if (!checkLinks) {
      aliveCountGlobal = items.filter((it) => it.alive === true || it.checkStatus === 'alive').length;
    }

    emitDiscoverProgress({
      phase: 'done',
      percent: 100,
      foundCountOverride: items.length,
      lastTitle: items[0]?.title || lastTitleGlobal,
      message: `扫频完成 · 共发现 ${items.length} 条结果`,
      forcePulse: true,
    });

    if (this.eventBus) {
      this.eventBus.emit('topology.pulse', {
        type: 'search_completed',
        searchId: resolvedSearchId,
        query: keyword,
        count: items.length,
        privateLibraryCount: privateHits.length,
        filteredOutCount: compliant.filteredOutCount,
      });
    }

    return {
      ok: true,
      searchId: resolvedSearchId,
      query: keyword,
      items,
      total: items.length,
      totalMatched,
      privateLibraryCount: privateHits.length,
      filteredOutCount: compliant.filteredOutCount,
      filteredReasons: compliant.filteredReasons,
      sourceStats,
      pagination,
    };
  }
}
