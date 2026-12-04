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
  /^(?:点击(?:下载|查看|访问|进入|获取)|立即(?:下载|获取|查看|访问)|安全下载\w*|高速下载\w*|普通下载\w*|免费下载\w*|本地下载\w*|网盘(?:链接|地址|下载)|(?:夸克|百度|UC|迅雷|阿里|移动|123|蓝奏|天翼|115)?(?:网盘|云盘)?(?:链接|地址|下载|分享)?|下载地址|资源链接|提取链接|点此(?:下载|访问)|夸克网盘|百度网盘|UC网盘|迅雷云盘|阿里云盘|移动云盘|123云盘|蓝奏云|天翼云盘|链接|地址|下载|打开|查看)[:：\s-]*$/i;

const FOLLOW_UP_DOWNLOAD_TEXT_RE =
  /(?:立即下载|点击下载|安全下载|高速下载|网盘下载|普通下载|免费下载|本地下载|点此下载|进入下载|查看下载|下载资源|下载地址|获取(?:链接|地址|资源)|网盘地址|提取链接|download)/i;

const FOLLOW_UP_DOWNLOAD_URL_RE =
  /(?:^|[/_.-])(?:down|download|downfile|softdown|filedown|geturl|getlink|getdown|dl|go|jump|redirect|out|link)(?:[._/?=-]|\d|$)/i;

const FOLLOW_UP_EXCLUDE_TEXT_RE =
  /(?:开通|充值|购买|代理|客服|咨询|联系|版权|声明|注册|登录|登入|首页|返回|查看更多|查看所有|上一|下一|广告|推广|免责|投诉|举报|失效|报错|告诉我们)/i;

const SITE_TRANSIENT_ERROR_RE =
  /(?:数据库连接出错|conn\.asp|ODBC\s*Driver|Microsoft\s+JET\s+Database|SQL\s*Server\s*(?:不存在|拒绝)|502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout|网站(?:正在)?维护|系统(?:正在)?维护|服务器(?:正在)?维护|系统升级中|访问过于频繁|请求过于频繁|站点暂停访问)/i;

/** 检测目标站点自身返回的短错误页 / 数据库维护页，避免静默显示 0 条空白结果 */
export function detectSiteTransientError(html = '') {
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

/**
 * 无规则智能 HTML 搜盘结果提取器（零 CSS 选择器）：
 * 从搜索结果页或详情页 HTML 中提取全部 12+ 种网盘链接、就近提取码与干净资源标题。
 */
export function parseCustomHtmlSearchResults(
  html = '',
  { pageUrl = '', keyword = '', sourceId = '', sourceName = '', fallbackTitle = '' } = {}
) {
  const rawHtml = String(html || '');
  if (!rawHtml) return [];
  const { pageHeading } = extractPageTitleFromHtml(rawHtml);
  const cleanedHtml = sanitizeHtmlForFallback(rawHtml);
  const bestFallbackTitle = stripHtmlTags(fallbackTitle || pageHeading || keyword || '').slice(0, 180);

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

    let title = '';
    if (anchorText && anchorText.length >= 2 && !/^https?:\/\/\S+$/i.test(anchorText) && !GENERIC_LINK_LABELS_RE.test(anchorText)) {
      title = anchorText;
    } else if (attrTitle && attrTitle.length >= 2 && !GENERIC_LINK_LABELS_RE.test(attrTitle)) {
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
    const hit = normalizeSearchHit(
      {
        title,
        shareUrl,
        passcode,
        provider,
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

    const hit = normalizeSearchHit(
      {
        title,
        shareUrl,
        passcode: item.passcode || '',
        provider: item.provider,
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
 * 第二层无规则候选详情页提取器：
 * 从搜索结果页提取最多 maxCount（默认 8）个同域详情页链接，严防 SSRF 与导航/分页/登录/静态资源噪声。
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

  const candidates = [];
  const seen = new Set([baseNormalized]);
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
    if (seen.has(fullUrl)) continue;
    if (!isAllowedDetailUrl(fullUrl, baseUrl)) continue;
    if (detectNetdiskProvider(fullUrl) !== 'unknown') continue;
    if (DETAIL_EXCLUDE_EXT_RE.test(resolved.pathname)) continue;
    if (DETAIL_EXCLUDE_URL_RE.test(`${resolved.pathname}${resolved.search}`)) continue;
    if (resolved.pathname === '/' && !resolved.search) continue;

    const rawText = stripHtmlTags(m[2]) || stripHtmlAttrTitle(m[1]);
    if (!rawText || rawText.length < 2 || DETAIL_EXCLUDE_TEXT_RE.test(rawText)) continue;

    // 若列表项同时有「点击下载」直达按钮，则向上下文借用真实资源标题，避免标题退化为“点击下载”
    let titleText = rawText;
    const isGenericActionLabel = GENERIC_LINK_LABELS_RE.test(rawText);
    if (isGenericActionLabel) {
      const beforeChunk = cleaned.slice(Math.max(0, m.index - 450), m.index);
      const prevAnchors = [...beforeChunk.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)]
        .map((am) => stripHtmlTags(am[1]))
        .filter((t) => t.length >= 4 && !GENERIC_LINK_LABELS_RE.test(t) && !DETAIL_EXCLUDE_TEXT_RE.test(t));
      if (prevAnchors.length > 0) {
        titleText = prevAnchors[prevAnchors.length - 1];
      }
    }

    let score = 0;
    const textLower = titleText.toLowerCase();
    for (const tk of kwTokens) {
      if (textLower.includes(tk)) score += 45;
    }
    if (/(?:detail|view|show|thread|post|article|topic|item|info|soft|res|down|read|content|zy|zyshow)/i.test(resolved.pathname)) {
      score += 30;
    }
    if (/(?:\/\d+(?:\.html?|\.php|\.asp|\.aspx)?$|[?&](?:id|tid|aid|nid|pid|softid|docid)=\d+)/i.test(`${resolved.pathname}${resolved.search}`)) {
      score += 35;
    }
    if (isGenericActionLabel && FOLLOW_UP_DOWNLOAD_URL_RE.test(`${resolved.pathname}${resolved.search}`)) {
      // 列表页直达下载页入口可直接少跳一层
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
    seen.add(fullUrl);
    candidates.push({ url: fullUrl, title: titleText.slice(0, 180), score });
  }

  // 同标题去重（若同一资源既有详情页又有“点击下载”直达页，保留得分最高的一条，减少无谓请求与护号防风控）
  candidates.sort((a, b) => b.score - a.score);
  const titleDedup = [];
  const seenTitles = new Set();
  for (const c of candidates) {
    const tk = c.title.toLowerCase().replace(/\s+/g, '');
    if (tk.length >= 6 && seenTitles.has(tk)) continue;
    if (tk.length >= 6) seenTitles.add(tk);
    titleDedup.push(c);
    if (titleDedup.length >= Math.max(1, Number(maxCount || 8))) break;
  }
  return titleDedup;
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
  const withoutTags = withoutBlocks.replace(/<\/?[a-z][^>]*>/gi, ' ').replace(/[<>]/g, ' ');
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
    const metaSize = extraMeta.sizeText || extraMeta.size_text || extraMeta.size || '';
    const metaDesc = extraMeta.description || extraMeta.search_card_text || '';
    const metaKeywords = extraMeta.keywords || '';
    const metaUpdated = extraMeta.updatetime || extraMeta.updatedAt || extraMeta.datetime || '';

    return {
      title: title || extraMeta.note || extraMeta.title || '',
      shareUrl,
      provider: netdiskName || extraMeta.downtype || '',
      passcode: String(metaPwd || '').trim(),
      sizeText: String(metaSize || '').trim(),
      updatedAt: updatedAt || String(metaUpdated || '').trim(),
      summary: description || String(metaDesc || '').trim(),
      keywords: String(metaKeywords || '').trim(),
      subSource: sourceTag,
      channelName,
    };
  }

  if (typeof item === 'object') {
    const shareUrl = item.shareUrl || item.share_url || item.url || item.link || item.href || '';
    if (!shareUrl) return null;
    return {
      title: item.title || item.name || item.note || item.fileName || '',
      shareUrl,
      provider: item.provider || item.netdisk_name || item.netdisk || item.pan || item.cloud || item.cloud_type || item.type || '',
      passcode: item.passCode || item.passcode || item.password || item.pwd || item.code || item.extractCode || '',
      sizeText: item.sizeText || item.size_text || item.size || '',
      updatedAt: item.updatedAt || item.updated_at || item.datetime || item.time || item.date || '',
      category: item.category || item.type_name || '',
      summary: item.summary || item.description || '',
      keywords: item.keywords || '',
      subSource: item.subSource || item.source || '',
      channelName: item.channelName || item.channel || '',
      tags: item.tags,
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
  const sizeText = stripHtmlTags(raw.sizeText || '').slice(0, 64);
  const updatedAt = stripHtmlTags(raw.updatedAt || '').slice(0, 64);
  const summary = stripHtmlTags(raw.summary || '').slice(0, 240);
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
    updatedAt,
    summary,
    sourceId,
    sourceName,
    subSource,
    channelName,
    tags: Array.isArray(raw.tags) ? raw.tags.map((t) => stripHtmlTags(String(t))).filter(Boolean) : [],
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
  priority: 100,
  timeoutMs: 12000,
});

export class SearchGateway {
  constructor({ db, vault, library = null, httpClient = null, eventBus = null } = {}) {
    this.db = db;
    this.vault = vault;
    this.library = library;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this.eventBus = eventBus;
  }

  /**
   * 仅首次启动预置官方公开合规聚合源（开源透明：一旦用户主动删除或关闭，重启绝不自动复活）。
   */
  ensureOfficialDefaultSource() {
    if (!this.db) return false;
    if (this.db.getPreference('officialDefaultSourceSeeded') === true) {
      return false;
    }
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
    }
    this.db.setPreference('officialDefaultSourceSeeded', true);
    return !existing;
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

    return {
      id: row.id,
      name: row.name,
      type: row.type,
      baseUrl: row.base_url,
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
        Math.max(1000, Number(input.timeoutMs ?? input.timeout_ms ?? 12000)),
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

  _extractHitsFromJsonPayload(payload, row) {
    if (!payload) return null;
    const out = [];
    const merged = payload?.data?.merged_by_type || payload?.merged_by_type;
    if (merged && typeof merged === 'object') {
      for (const [cloudType, entries] of Object.entries(merged)) {
        if (!Array.isArray(entries)) continue;
        for (const item of entries) {
          const hit = normalizeSearchHit(
            Array.isArray(item) ? item : { ...item, provider: item?.provider || cloudType },
            { sourceId: row.id, sourceName: row.name }
          );
          if (hit) out.push(hit);
        }
      }
      return out;
    }

    const list =
      payload?.data?.results ||
      payload?.data?.list ||
      payload?.data?.items ||
      payload?.results ||
      payload?.items ||
      payload?.list ||
      (Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : null);

    if (!Array.isArray(list)) return null;
    return list
      .map((item) => normalizeSearchHit(item, { sourceId: row.id, sourceName: row.name }))
      .filter(Boolean);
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
  async _querySseEndpoint(url, { headers, timeoutMs, row }) {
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

  async _queryPanRelay(row, keyword) {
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

    // 1. 标准 Pan-Relay SSE 搜索流接口：/api/search_stream?keyword=...
    if (!explicitJson) {
      const primaryStreamUrl = new URL(explicitStream ? base : `${apiRoot}/api/search_stream`);
      primaryStreamUrl.searchParams.set('keyword', keyword);
      const sseRes = await this._querySseEndpoint(primaryStreamUrl.toString(), {
        headers,
        timeoutMs: sseTimeoutMs,
        row,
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

    // 4. 净化版网页表单回退（严格剥离热搜按钮与脚本区，严禁输出任何 HTML 标签标题）
    const htmlUrl = new URL(base);
    htmlUrl.searchParams.set('keyword', keyword);
    htmlUrl.searchParams.set('q', keyword);
    const raw = await this.httpClient(htmlUrl.toString(), { method: 'GET', headers, timeoutMs: jsonTimeoutMs });
    const parsed = await readHttpResponse(raw);
    if (!parsed.ok) throw new Error(`HTTP ${parsed.status}`);
    return this._extractHitsFromSanitizedHtml(parsed.text, keyword, row);
  }

  async _queryPanSouJson(row, keyword) {
    const base = trimTrailingSlash(row.base_url);
    const headers = this._buildHeaders(row);
    const url = /\/api\/search$/i.test(base) ? new URL(base) : new URL(`${base}/api/search`);
    url.searchParams.set('kw', keyword);
    const raw = await this.httpClient(url.toString(), { method: 'GET', headers, timeoutMs: Number(row.timeout_ms || 12000) });
    const parsed = await readHttpResponse(raw);
    if (!parsed.ok || !parsed.json) throw new Error(`PanSou 接口返回异常 HTTP ${parsed.status}`);

    const out = [];
    const merged = parsed.json?.data?.merged_by_type;
    if (merged && typeof merged === 'object') {
      for (const [cloudType, entries] of Object.entries(merged)) {
        if (!Array.isArray(entries)) continue;
        for (const item of entries) {
          const hit = normalizeSearchHit(
            {
              title: item.note || item.title || item.name || keyword,
              shareUrl: item.url || item.shareUrl,
              passcode: item.password || item.pwd || '',
              provider: cloudType,
              updatedAt: item.datetime || '',
            },
            { sourceId: row.id, sourceName: row.name }
          );
          if (hit) out.push(hit);
        }
      }
      return out;
    }

    const list = parsed.json?.data?.list || parsed.json?.results || parsed.json?.data || [];
    return (Array.isArray(list) ? list : [])
      .map((item) => normalizeSearchHit(item, { sourceId: row.id, sourceName: row.name }))
      .filter(Boolean);
  }

  async _queryCustomJson(row, keyword) {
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

    const raw = await this.httpClient(targetUrl, { method, headers, body, timeoutMs: Number(row.timeout_ms || 12000) });
    const parsed = await readHttpResponse(raw);
    if (!parsed.ok || !parsed.json) throw new Error(`自定义 JSON 源异常 HTTP ${parsed.status}`);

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
  async _queryTelegramChannels(row, keyword) {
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

    const worker = async () => {
      while (cursor < channels.length) {
        const ch = channels[cursor++];
        const targetUrl = `${baseRoot}/${encodeURIComponent(ch)}?q=${encodeURIComponent(keyword)}`;
        try {
          const parsed = await fetchTextWithOptionalProxy(targetUrl, {
            headers,
            timeoutMs,
            proxyUrl,
            httpClient: this.httpClient,
          });
          if (!parsed.ok) {
            errors.push(`@${ch}: HTTP ${parsed.status}`);
            continue;
          }
          const chHits = parseTelegramChannelHtml(parsed.text, {
            channel: ch,
            sourceId: row.id,
            sourceName: row.name,
          });
          hits.push(...chHits);
        } catch (err) {
          errors.push(`@${ch}: ${String(err?.message || err)}`);
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (hits.length === 0 && errors.length === channels.length) {
      throw new Error(`全部 ${channels.length} 个 Telegram 频道均抓取失败（如在国内网络请配置代理 proxyUrl）：${errors[0]}`);
    }
    return hits;
  }

  /** 执行单次自定义网页站（custom_html）两层无规则搜索（第一层直出链 + 第二层最多 8 个同域详情页钻取） */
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
    { maxDetailPages = 8, preloadedPage = null } = {}
  ) {
    const cleanTemplate = String(template || '').trim();
    if (!cleanTemplate) {
      throw new Error('个人资源站搜索模板为空，请先配置或通过「智能生成规则」生成搜索 URL 模板');
    }

    const prefCharset = normalizeCustomCharset(charset);
    const prefQueryEnc = normalizeCustomQueryEncoding(queryEncoding);
    let effectiveSiteUrl = String(siteUrl || '').trim();
    if (!effectiveSiteUrl) {
      try {
        effectiveSiteUrl = new URL(cleanTemplate.replace(/\{keyword\}|\{query\}/gi, 'test')).origin;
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

    const runListFetch = async (effectiveQueryEnc) => {
      const reqUrl = buildCustomHtmlRequestUrl(cleanTemplate, keyword, effectiveQueryEnc);
      const fetched = await fetchBinaryHtml(reqUrl, {
        headers: reqHeaders,
        timeoutMs: Math.max(2000, Number(timeoutMs || 12000)),
        httpClient: this.httpClient,
      });
      if (!fetched.ok) {
        throw new Error(`个人资源站请求失败 HTTP ${fetched.status}`);
      }
      const decoded = decodeHtmlBuffer(fetched.buffer, fetched.contentType, prefCharset);
      return {
        reqUrl,
        finalUrl: fetched.finalUrl || reqUrl,
        html: decoded.text,
        detectedCharset: decoded.charset,
        usedQueryEncoding: effectiveQueryEnc,
      };
    };

    const hasAnyCandidateInPage = (pg) => {
      const probeDirect = parseCustomHtmlSearchResults(pg.html, {
        pageUrl: pg.finalUrl,
        keyword,
        sourceId,
        sourceName,
      });
      if (probeDirect.length > 0) return true;
      const probeDetails = extractCandidateDetailUrls(pg.html, pg.finalUrl, keyword, maxDetailPages);
      return probeDetails.length > 0;
    };

    let page = preloadedPage;
    if (!page) {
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

    // 若列表页直接命中站方维护 / 数据库异常短错页，立即显式抛错供前端展示真实原因
    const listSiteErr = detectSiteTransientError(page.html);
    if (listSiteErr) {
      throw new Error(`目标站点自身服务异常或维护中：${listSiteErr}`);
    }

    // 第一层：搜索结果页直接提取网盘链接
    const directHits = parseCustomHtmlSearchResults(page.html, {
      pageUrl: page.finalUrl,
      keyword,
      sourceId,
      sourceName,
    });

    const combined = [...directHits];
    const seenKeys = new Set(directHits.map((h) => buildDedupKey(h.shareUrl)));
    let detailHitsCount = 0;
    let detailFetchedCount = 0;
    let needsLoginHint = false;
    let cookieExpiredHint = false;
    let siteTransientError = '';
    const maxFollowHops = 3;

    // 第二~四层：直出链 < 3 且允许钻取详情页时，自动按“详情页 → 下载确认页 → 安全下载/最终链接页”最多 3 跳渐进追踪
    // 严格并发 <= 2 路 + 命中即停钻，保护用户的个人会员账号不触发高频风控或重复扣点
    if (directHits.length < 3 && followDetailPages !== false) {
      const detailCandidates = extractCandidateDetailUrls(page.html, page.finalUrl, keyword, maxDetailPages);
      if (detailCandidates.length > 0) {
        const concurrency = Math.min(2, detailCandidates.length);
        let cursor = 0;
        const detailTimeoutMs = Math.max(2000, Math.min(10000, Number(timeoutMs || 10000)));
        const loginGateRe = /请先登录|登录后查看|登录后下载|会员可见|仅限会员|需要登录|尚未登录|先登录好账户|点击登录/i;

        const worker = async () => {
          while (cursor < detailCandidates.length) {
            const cand = detailCandidates[cursor++];
            const visited = new Set([page.finalUrl || '']);
            // BFS/链式队列：每项 { url, referer, hop }，一旦本条资源提取到网盘链立刻停止继续深钻
            const queue = [{ url: cand.url, referer: page.finalUrl || reqHeaders.Referer, hop: 1 }];
            let foundForCandidate = false;

            while (queue.length > 0 && !foundForCandidate) {
              const step = queue.shift();
              if (!step || !step.url || visited.has(step.url) || step.hop > maxFollowHops) continue;
              visited.add(step.url);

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
                if (!fetchedStep.ok) continue;
                detailFetchedCount += 1;

                const stepFinalUrl = fetchedStep.finalUrl || step.url;
                // 若中转页直接 301/302 重定向到网盘分享链接，立即识别为有效命中
                const redirectProvider = detectNetdiskProvider(stepFinalUrl);
                if (redirectProvider && redirectProvider !== 'unknown') {
                  const parsedRedir = parseShareUrlMultiDisk(stepFinalUrl);
                  const cleanedRedir = cleanShareUrl(stepFinalUrl);
                  const rKey = buildDedupKey(cleanedRedir);
                  if (cleanedRedir && !seenKeys.has(rKey)) {
                    seenKeys.add(rKey);
                    const hit = normalizeSearchHit(
                      {
                        title: cand.title || keyword || '网盘资源',
                        shareUrl: cleanedRedir,
                        passcode: parsedRedir.passcode || '',
                        provider: redirectProvider,
                        summary: `来源页: ${step.url}`,
                        subSource: 'custom_html',
                      },
                      { sourceId, sourceName }
                    );
                    if (hit) {
                      combined.push(hit);
                      detailHitsCount += 1;
                      foundForCandidate = true;
                    }
                  }
                  continue;
                }

                const decodedStep = decodeHtmlBuffer(
                  fetchedStep.buffer,
                  fetchedStep.contentType,
                  prefCharset !== 'auto' ? prefCharset : page.detectedCharset || 'auto'
                );

                const stepTransientErr = detectSiteTransientError(decodedStep.text);
                if (stepTransientErr) {
                  if (!siteTransientError) siteTransientError = stepTransientErr;
                  continue;
                }

                const dHits = parseCustomHtmlSearchResults(decodedStep.text, {
                  pageUrl: stepFinalUrl,
                  keyword,
                  sourceId,
                  sourceName,
                  fallbackTitle: cand.title,
                });

                if (dHits.length > 0) {
                  for (const dh of dHits) {
                    const k = buildDedupKey(dh.shareUrl);
                    if (seenKeys.has(k)) continue;
                    seenKeys.add(k);
                    combined.push(dh);
                    detailHitsCount += 1;
                  }
                  foundForCandidate = true;
                  break;
                }

                if (loginGateRe.test(decodedStep.text)) {
                  if (!cookie) needsLoginHint = true;
                  else cookieExpiredHint = true;
                }

                // 未在本层直接发现网盘链时，提取同域「立即下载 / 安全下载 / iframe / 脚本跳转」继续下一跳
                if (step.hop < maxFollowHops) {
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
          }
        };
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
      }
    }

    return {
      hits: combined,
      directLinkCount: directHits.length,
      detailLinkCount: detailHitsCount,
      detailFetchedCount,
      detectedCharset: page.detectedCharset || 'utf-8',
      usedQueryEncoding: page.usedQueryEncoding || prefQueryEnc || 'auto',
      finalUrl: page.finalUrl,
      needsLoginHint,
      cookieExpiredHint,
      siteTransientError,
    };
  }

  async _queryCustomHtmlSource(row, keyword) {
    const mapping = safeJsonParse(row.mapping_json, {});
    const template = String(mapping.searchUrlTemplate || row.base_url || '').trim();
    const siteUrl = String(mapping.siteUrl || '').trim();
    const charset = normalizeCustomCharset(mapping.charset || 'auto');
    const queryEncoding = normalizeCustomQueryEncoding(mapping.queryEncoding || 'auto');
    const followDetailPages = mapping.followDetailPages !== false;
    const cookie = this._decryptSourceCookie(row);
    const customHeaders = this._buildHeaders(row);
    delete customHeaders.Cookie;
    delete customHeaders.cookie;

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
      { maxDetailPages: 6 }
    );
    if (result.hits.length === 0) {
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
    return result.hits;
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

  async _queryOneSource(row, keyword) {
    const started = Date.now();
    try {
      let hits = [];
      if (row.type === 'pan_relay') hits = await this._queryPanRelay(row, keyword);
      else if (row.type === 'pansou_json') hits = await this._queryPanSouJson(row, keyword);
      else if (row.type === 'custom_json') hits = await this._queryCustomJson(row, keyword);
      else if (row.type === 'custom_html') hits = await this._queryCustomHtmlSource(row, keyword);
      else if (row.type === 'local_manifest') hits = await this._queryLocalManifest(row, keyword);
      else if (row.type === 'telegram_channels') hits = await this._queryTelegramChannels(row, keyword);

      this.db.db
        .prepare('UPDATE search_sources SET last_status = ?, last_message = ?, last_checked_at = ? WHERE id = ?')
        .run('ok', `命中 ${hits.length} 条 (${Date.now() - started}ms)`, nowIso(), row.id);
      return { ok: true, sourceId: row.id, sourceName: row.name, count: hits.length, latencyMs: Date.now() - started, hits };
    } catch (err) {
      const msg = String(err?.message || err).slice(0, 240);
      this.db.db
        .prepare('UPDATE search_sources SET last_status = ?, last_message = ?, last_checked_at = ? WHERE id = ?')
        .run('error', msg, nowIso(), row.id);
      return { ok: false, sourceId: row.id, sourceName: row.name, count: 0, latencyMs: Date.now() - started, error: msg, hits: [] };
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
    const probeTimeoutMs = Math.max(2000, Math.min(10000, Number(row.timeout_ms || 10000)));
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
    const defaultProbeKw =
      row.type === 'custom_html'
        ? String(mapping?.sampleKeyword || '').trim() || 'Python'
        : 'test';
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

    const res = await this._queryOneSource(row, probeKw);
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

  /** 多源并发聚合搜索 + 私有库优先置顶 + 合规守门 + 去重 + 可选并发测活 */
  async search({
    query = '',
    category = 'all',
    providers = [],
    provider = '',
    sourceIds = [],
    checkLinks = false,
    prioritizeLibrary = true,
    limit = 60,
  } = {}) {
    const keyword = String(query || '').trim();
    if (!keyword) {
      return { ok: true, query: '', items: [], privateLibraryCount: 0, filteredOutCount: 0, sourceStats: [], message: '请输入搜索关键词' };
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
        query: keyword,
        items: [],
        privateLibraryCount: 0,
        filteredOutCount: 1,
        filteredReasons: queryFiltered.filteredReasons,
        sourceStats: [],
        blockedByCompliance: true,
        message: '搜索关键词触发商用合规过滤规则，已拦截',
      };
    }

    // 1. 私有库优先命中（排在结果最顶部，打标 fromPrivateLibrary: true, badge: '私有收益库'）
    const privateHits =
      prioritizeLibrary !== false
        ? this._searchPrivateLibraryHits(keyword, { category, providers: effectiveProviders })
        : [];
    const privateUrlKeys = new Set();
    for (const ph of privateHits) {
      privateUrlKeys.add(buildDedupKey(ph.shareUrl));
      for (const l of ph.allLinks || []) privateUrlKeys.add(buildDedupKey(l.shareUrl));
    }

    let sourceRows = this.db.db
      .prepare('SELECT * FROM search_sources WHERE enabled = 1 ORDER BY priority ASC, created_at ASC')
      .all();
    if (Array.isArray(sourceIds) && sourceIds.length > 0) {
      const allow = new Set(sourceIds);
      sourceRows = sourceRows.filter((r) => allow.has(r.id));
    }

    if (sourceRows.length === 0 && privateHits.length === 0) {
      return {
        ok: true,
        query: keyword,
        items: [],
        privateLibraryCount: 0,
        filteredOutCount: 0,
        sourceStats: [],
        message: '尚未配置或启用任何搜索源，请在「搜索源设置」添加 Pan-Relay、PanSou、Telegram 公开频道、自定义 JSON 或本地清单源',
      };
    }

    const settled = await Promise.all(sourceRows.map((row) => this._queryOneSource(row, keyword)));
    const rawHits = [];
    const sourceStats = [];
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
      });
      rawHits.push(...s.hits);
    }

    // URL 规范化去重（过滤已在私有收益库置顶出现的同链）
    const dedupMap = new Map();
    for (const hit of rawHits) {
      const key = buildDedupKey(hit.shareUrl);
      if (privateUrlKeys.has(key)) continue;
      if (!dedupMap.has(key)) dedupMap.set(key, hit);
    }
    let extItems = [...dedupMap.values()];

    // 商用合规过滤
    const compliant = filterCompliantItems(extItems, complianceCfg);
    extItems = compliant.items.map(stripInternalHitFields);

    // 优先展示真实主流网盘结果，磁力/未知类型排在后面（保持原始相对顺序）
    const netdiskItems = [];
    const otherItems = [];
    for (const it of extItems) {
      if (isPriorityNetdiskProvider(it.provider)) netdiskItems.push(it);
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
      extItems = extItems.filter((it) => providerSet.has(it.provider));
    }

    const totalMatched = privateHits.length + extItems.length;
    const maxItems = Math.max(1, Math.min(200, Number(limit || 60)));
    let items = [...privateHits, ...extItems].slice(0, maxItems);

    if (checkLinks && items.length > 0) {
      const probes = await batchProbeShareLinks(
        items.map((it) => ({ shareUrl: it.shareUrl, passcode: it.passcode })),
        { httpClient: this.httpClient, concurrency: 5 }
      );
      items = items.map((it, idx) => {
        const pr = probes[idx] || {};
        const nextSizeBytes = Number(pr.sizeBytes || it.sizeBytes || 0);
        const nextSizeText = String(pr.sizeText || it.sizeText || '');
        const nextFileCount = Number(pr.fileCount || it.fileCount || 0);
        const nextRootItemsCount = Number(pr.rootItemsCount || it.rootItemsCount || 0);
        return {
          ...it,
          checkStatus: pr.status || 'unknown',
          alive: pr.alive ?? null,
          checkReason: pr.reason || '',
          ...(nextSizeBytes > 0 ? { sizeBytes: nextSizeBytes } : {}),
          ...(nextSizeText ? { sizeText: nextSizeText } : {}),
          ...(nextFileCount > 0 ? { fileCount: nextFileCount } : {}),
          ...(nextRootItemsCount > 0 ? { rootItemsCount: nextRootItemsCount } : {}),
        };
      });
    }

    if (this.eventBus) {
      this.eventBus.emit('topology.pulse', {
        type: 'search_completed',
        query: keyword,
        count: items.length,
        privateLibraryCount: privateHits.length,
        filteredOutCount: compliant.filteredOutCount,
      });
    }

    return {
      ok: true,
      query: keyword,
      items,
      total: items.length,
      totalMatched,
      privateLibraryCount: privateHits.length,
      filteredOutCount: compliant.filteredOutCount,
      filteredReasons: compliant.filteredReasons,
      sourceStats,
    };
  }
}
