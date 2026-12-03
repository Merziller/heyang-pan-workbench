/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【13 网盘免登录通用测活与批量链接提取引擎 (server/cloud/link-checker.mjs)】
 * 覆盖：夸克 / 百度 / UC / 迅雷 / 阿里 / 移动 / 123 / 蓝奏 / 天翼 / 115 / 光鸭 / 悟空 / PikPak。
 * 1. 无需登录凭据即可判定链接状态：alive / dead / needs_pwd / unknown；
 * 2. 严守反假绿灯铁律：429 频控、5xx 波动或网络超时一律返回 status='unknown' (alive: null)；
 * 3. 内置 SingleFlight 并发去重，并支持从任意文本自动提取网盘 URL + 提取码。
 */
import { DEFAULT_BROWSER_UA, defaultHttpClient, readHttpResponse, sanitizeDiagnosticMessage } from './base.mjs';
import { parseQuarkShareUrl } from './quark.mjs';
import { parseBaiduShareUrl } from './baidu.mjs';
import { parseXunleiShareUrl } from './xunlei.mjs';
import { parseUcShareUrl } from './uc.mjs';
import { parseAliyunShareUrl } from './aliyun.mjs';
import { parseCaiyunShareUrl } from './caiyun.mjs';

const DEAD_TEXT_RE =
  /(文件已失效|分享已取消|分享链接不存在|页面不存在|内容违规|因违规无法访问|资源已删除|链接已过期|来晚了|文件取消分享了|啊哦，你所访问的页面不存在|分享的文件已经被取消|此链接分享内容可能因为涉及侵权|share_not_found|ShareLink\.NotFound|ShareLink\.Expired|ShareLink\.Cancelled|ShareLink\.Forbidden|41004|41008|41010|41011)/i;

const NEEDS_PWD_RE = /(请输入提取码|提取码错误|需要提取码|请输入访问码|passcode|41009|ShareLink\.PassCode)/i;

const inflightProbes = new Map();

/** 识别 13 种常见网盘分享链接所属平台 */
export function detectNetdiskProvider(shareUrl) {
  const s = String(shareUrl || '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (s.includes('pan.quark.cn/s/')) return 'quark';
  if (s.includes('drive.uc.cn/s/')) return 'uc';
  if (s.includes('pan.baidu.com/s/') || s.includes('pan.baidu.com/share/init')) return 'baidu';
  if (s.includes('pan.xunlei.com/s/')) return 'xunlei';
  if (s.includes('aliyundrive.com/s/') || s.includes('alipan.com/s/')) return 'aliyun';
  if (s.includes('yun.139.com/') || s.includes('caiyun.139.com/')) return 'caiyun';
  if (
    s.includes('123pan.com/s/') ||
    s.includes('123pan.cn/s/') ||
    s.includes('123684.com/s/') ||
    s.includes('123865.com/s/') ||
    s.includes('123912.com/s/')
  ) {
    return '123pan';
  }
  if (/lanzou[a-z0-9]*\.com\//i.test(s) || /lanzn\.com\//i.test(s)) return 'lanzou';
  if (s.includes('cloud.189.cn/t/') || s.includes('cloud.189.cn/web/share')) return 'tianyi';
  if (s.includes('115.com/s/') || s.includes('115cdn.com/s/') || s.includes('anxia.com/s/')) return '115';
  if (s.includes('guangyapan.com/') || s.includes('pan.guangya.') || s.includes('guangya.cn/s/')) return 'guangya';
  if (s.includes('wukongwp.com/') || s.includes('pan.wkbrowser.com/') || s.includes('wukongpan.com/')) return 'wukong';
  if (s.includes('mypikpak.com/s/')) return 'pikpak';
  if (s.includes('drive.google.com/')) return 'google_drive';
  return 'unknown';
}

export function parseShareUrlMultiDisk(shareUrl) {
  const provider = detectNetdiskProvider(shareUrl);
  if (provider === 'quark') return { provider, ...parseQuarkShareUrl(shareUrl) };
  if (provider === 'uc') return { provider, ...parseUcShareUrl(shareUrl) };
  if (provider === 'baidu') return { provider, ...parseBaiduShareUrl(shareUrl) };
  if (provider === 'xunlei') return { provider, ...parseXunleiShareUrl(shareUrl) };
  if (provider === 'aliyun') return { provider, ...parseAliyunShareUrl(shareUrl) };
  if (provider === 'caiyun') return { provider, ...parseCaiyunShareUrl(shareUrl) };
  const pwdMatch = /[?&](?:pwd|passcode|password|code|extract)=([A-Za-z0-9]{4,8})/i.exec(String(shareUrl || ''));
  return { provider, ok: provider !== 'unknown', passcode: pwdMatch ? pwdMatch[1] : '' };
}

/** 从任意混排文本中批量提取网盘链接与提取码 */
export function extractLinksFromText(rawText) {
  const text = String(rawText || '');
  const lines = text.split(/\r?\n/);
  const urlRe = /https?:\/\/[^\s"'<>，。；、）】]+/gi;
  const pwdHintRe = /(?:提取码|密码|访问码|pwd|code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})/i;
  const results = [];
  const seen = new Set();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const matches = line.match(urlRe);
    if (!matches) continue;
    const context = `${line} ${lines[i + 1] || ''}`;
    const linePwd = pwdHintRe.exec(context)?.[1] || '';

    for (const rawUrl of matches) {
      const cleanUrl = rawUrl.replace(/[.,;!?)\]}]+$/, '');
      const parsed = parseShareUrlMultiDisk(cleanUrl);
      if (parsed.provider === 'unknown') continue;
      if (seen.has(cleanUrl)) continue;
      seen.add(cleanUrl);

      // 尽量从同一行 URL 前或上一行推断标题
      let inferredTitle = line
        .replace(rawUrl, '')
        .replace(pwdHintRe, '')
        .replace(/^(?:链接|地址|夸克|百度|迅雷|UC|阿里|移动|123|蓝奏|天翼|115|光鸭|悟空)[:：\s-]*/i, '')
        .trim();
      if (!inferredTitle && i > 0 && !urlRe.test(lines[i - 1])) {
        inferredTitle = lines[i - 1].replace(/^[\d.\-*•#\s]+/, '').trim();
      }

      results.push({
        provider: parsed.provider,
        shareUrl: cleanUrl,
        passcode: parsed.passcode || linePwd || '',
        inferredTitle: inferredTitle.slice(0, 120),
      });
    }
  }
  return results;
}

async function probeQuarkOrUc({ provider, pwdId, passcode, httpClient, timeoutMs }) {
  const isUc = provider === 'uc';
  const apiUrl = isUc
    ? 'https://pc-api.uc.cn/1/clouddrive/share/sharepage/token?pr=UCBrowser&fr=pc'
    : 'https://drive-pc.quark.cn/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc';
  const referer = isUc ? 'https://drive.uc.cn/' : 'https://pan.quark.cn/';

  const raw = await httpClient(apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: 'application/json', Referer: referer, 'User-Agent': DEFAULT_BROWSER_UA },
    body: JSON.stringify({ pwd_id: pwdId, passcode: passcode || '' }),
    timeoutMs,
  });
  const parsed = await readHttpResponse(raw);
  const payload = parsed.json;

  if (parsed.status === 404 || parsed.status === 410) {
    return { ok: true, provider, status: 'dead', alive: false, is_void: true, http_status: parsed.status, reason: `http_${parsed.status}` };
  }
  if (parsed.status === 429 || parsed.status >= 500) {
    return { ok: false, provider, status: 'unknown', alive: null, is_void: false, http_status: parsed.status, reason: `http_${parsed.status}_inconclusive` };
  }
  if (payload && typeof payload === 'object') {
    const code = Number(payload.code ?? 0);
    if (code === 0 && payload.data?.stoken) {
      return { ok: true, provider, status: 'alive', alive: true, is_void: false, http_status: parsed.status, title: String(payload.data?.title || ''), reason: 'anonymous_token_verified' };
    }
    if (code === 41009 || /提取码|passcode/i.test(String(payload.message || ''))) {
      return { ok: true, provider, status: 'needs_pwd', alive: true, is_void: false, passcode_required: true, http_status: parsed.status, reason: 'passcode_required' };
    }
    if ([41004, 41008, 41010, 41011, 41006].includes(code) || DEAD_TEXT_RE.test(String(payload.message || ''))) {
      return { ok: true, provider, status: 'dead', alive: false, is_void: true, api_code: code, http_status: parsed.status, reason: sanitizeDiagnosticMessage(payload.message || `api_code_${code}`) };
    }
  }
  return { ok: false, provider, status: 'unknown', alive: null, is_void: false, http_status: parsed.status, reason: 'inconclusive_response' };
}

async function probeAliyun({ shareId, httpClient, timeoutMs }) {
  const raw = await httpClient('https://api.aliyundrive.com/adrive/v3/share_link/get_share_by_anonymous', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: 'application/json', Referer: 'https://www.alipan.com/', 'User-Agent': DEFAULT_BROWSER_UA },
    body: JSON.stringify({ share_id: shareId }),
    timeoutMs,
  });
  const parsed = await readHttpResponse(raw);
  const payload = parsed.json || {};
  if (parsed.status === 429 || parsed.status >= 500) {
    return { ok: false, provider: 'aliyun', status: 'unknown', alive: null, is_void: false, http_status: parsed.status, reason: `http_${parsed.status}_inconclusive` };
  }
  if (parsed.status === 404 || /NotFound|Expired|Cancelled|Forbidden/i.test(String(payload.code || ''))) {
    return { ok: true, provider: 'aliyun', status: 'dead', alive: false, is_void: true, http_status: parsed.status, reason: String(payload.code || `http_${parsed.status}`) };
  }
  if (parsed.ok && (payload.share_name || Array.isArray(payload.file_infos))) {
    return { ok: true, provider: 'aliyun', status: 'alive', alive: true, is_void: false, http_status: parsed.status, title: String(payload.share_name || ''), reason: 'anonymous_share_verified' };
  }
  return { ok: false, provider: 'aliyun', status: 'unknown', alive: null, is_void: false, http_status: parsed.status, reason: 'inconclusive_response' };
}

async function probeByPublicHtml({ provider, shareUrl, httpClient, timeoutMs }) {
  const raw = await httpClient(shareUrl, {
    method: 'GET',
    headers: { 'User-Agent': DEFAULT_BROWSER_UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' },
    timeoutMs,
  });
  const parsed = await readHttpResponse(raw);
  if (parsed.status === 404 || parsed.status === 410) {
    return { ok: true, provider, status: 'dead', alive: false, is_void: true, http_status: parsed.status, reason: `http_${parsed.status}` };
  }
  if (parsed.status === 429 || parsed.status === 403 || parsed.status >= 500) {
    return { ok: false, provider, status: 'unknown', alive: null, is_void: false, http_status: parsed.status, reason: `http_${parsed.status}_inconclusive` };
  }
  if (parsed.status >= 200 && parsed.status < 400) {
    if (DEAD_TEXT_RE.test(parsed.text)) {
      return { ok: true, provider, status: 'dead', alive: false, is_void: true, http_status: parsed.status, reason: 'page_dead_marker' };
    }
    if (NEEDS_PWD_RE.test(parsed.text)) {
      return { ok: true, provider, status: 'needs_pwd', alive: true, is_void: false, passcode_required: true, http_status: parsed.status, reason: 'passcode_page_detected' };
    }
    return { ok: true, provider, status: 'alive', alive: true, is_void: false, http_status: parsed.status, reason: 'http_200_alive' };
  }
  return { ok: false, provider, status: 'unknown', alive: null, is_void: false, http_status: parsed.status, reason: `http_${parsed.status}` };
}

/** 免登录通用多网盘分享链接测活 */
export async function probeShareLinkMultiDisk(
  shareUrl,
  { passcode = '', httpClient = null, timeoutMs = 6000, singleFlight = true } = {}
) {
  const cleanUrl = String(shareUrl || '').trim();
  if (!cleanUrl) {
    return { ok: false, provider: 'unknown', status: 'unknown', alive: null, is_void: false, http_status: 0, reason: 'missing_url' };
  }
  const client = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
  const parsed = parseShareUrlMultiDisk(cleanUrl);
  const effectivePwd = String(passcode || parsed.passcode || '').trim();
  const sfKey = singleFlight && !httpClient ? `${cleanUrl}::${effectivePwd}` : '';
  if (sfKey && inflightProbes.has(sfKey)) return inflightProbes.get(sfKey);

  const run = (async () => {
    try {
      if (parsed.provider === 'quark' || parsed.provider === 'uc') {
        if (!parsed.ok) return { ok: false, provider: parsed.provider, status: 'dead', alive: false, is_void: true, http_status: 0, reason: 'invalid_url' };
        return await probeQuarkOrUc({ provider: parsed.provider, pwdId: parsed.pwdId, passcode: effectivePwd, httpClient: client, timeoutMs });
      }
      if (parsed.provider === 'aliyun') {
        if (!parsed.ok) return { ok: false, provider: 'aliyun', status: 'dead', alive: false, is_void: true, http_status: 0, reason: 'invalid_url' };
        return await probeAliyun({ shareId: parsed.shareId, httpClient: client, timeoutMs });
      }
      if (parsed.provider === 'unknown') {
        return { ok: false, provider: 'unknown', status: 'unknown', alive: null, is_void: false, http_status: 0, reason: 'unsupported_provider' };
      }
      return await probeByPublicHtml({ provider: parsed.provider, shareUrl: cleanUrl, httpClient: client, timeoutMs });
    } catch (err) {
      return { ok: false, provider: parsed.provider, status: 'unknown', alive: null, is_void: false, http_status: 0, reason: sanitizeDiagnosticMessage(err?.message || err || 'probe_network_error') };
    }
  })();

  if (sfKey) {
    inflightProbes.set(sfKey, run);
    run.finally(() => inflightProbes.delete(sfKey));
  }
  return run;
}

/** 批量测活（内置并发上限，防止打满上游限流） */
export async function batchProbeShareLinks(links = [], { concurrency = 5, httpClient = null, timeoutMs = 6000 } = {}) {
  const list = Array.isArray(links) ? links : [];
  const limit = Math.max(1, Math.min(12, Number(concurrency || 5)));
  const results = new Array(list.length);
  let cursor = 0;

  async function worker() {
    while (cursor < list.length) {
      const idx = cursor++;
      const entry = typeof list[idx] === 'string' ? { url: list[idx], passcode: '' } : list[idx] || {};
      const url = String(entry.shareUrl || entry.url || '').trim();
      const passcode = String(entry.passcode || entry.pwd || '').trim();
      const probed = await probeShareLinkMultiDisk(url, { passcode, httpClient, timeoutMs });
      results[idx] = { url, passcode, ...probed };
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, () => worker()));
  return results;
}
