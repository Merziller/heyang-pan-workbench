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

/** 统一人类可读体积格式化（如 466.14 GB / 12.8 MB / 512.0 KB） */
export function formatShareBytesHuman(bytes = 0) {
  const n = Math.max(0, Number(bytes || 0));
  if (n >= 1024 ** 4) return `${(n / 1024 ** 4).toFixed(2)} TB`;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return n > 0 ? `${n} B` : '0 B';
}

/** 将 Unix 秒/毫秒时间戳或日期字符串统一标准化为 YYYY-MM-DD（无效值返回空串） */
export function normalizeShareTimestamp(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw === 'number' || /^\d{10,13}$/.test(String(raw).trim())) {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return '';
    const ms = num < 1e12 ? num * 1000 : num;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    const y = d.getFullYear();
    if (y < 2000 || y > 2099) return '';
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  const str = String(raw).trim();
  const ymd = /(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/.exec(str);
  if (ymd) {
    const y = Number(ymd[1]);
    const mo = Number(ymd[2]);
    const da = Number(ymd[3]);
    if (y >= 2000 && y <= 2099 && mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
      return `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
    }
  }
  const parsedMs = Date.parse(str);
  if (Number.isFinite(parsedMs)) {
    const d = new Date(parsedMs);
    const y = d.getFullYear();
    if (y >= 2000 && y <= 2099) {
      return `${y}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }
  }
  return '';
}

function extractMetaFromPublicHtml(html = '') {
  const text = String(html || '');
  if (!text) return { sizeBytes: 0, sizeText: '', fileCount: 0, updatedAt: '' };
  let sizeBytes = 0;
  let fileCount = 0;
  let updatedAt = '';

  // 1. 尝试从内嵌 JSON 提取 size / total_size / file_size
  const sizeMatches = [...text.matchAll(/"(?:total_size|file_size|size)"\s*:\s*(\d{3,15})/gi)];
  if (sizeMatches.length > 0) {
    // 优先 total_size，否则取最大单值或累加 file list size（上限 50 项防误加页内无关数字）
    const totalHit = text.match(/"total_size"\s*:\s*(\d{3,15})/i);
    if (totalHit) {
      sizeBytes = Number(totalHit[1] || 0);
    } else {
      sizeBytes = sizeMatches.slice(0, 50).reduce((acc, m) => acc + Number(m[1] || 0), 0);
    }
  }
  const countHit = text.match(/"(?:file_num|file_count|fileCount|totalCount)"\s*:\s*(\d{1,6})/i);
  if (countHit) fileCount = Number(countHit[1] || 0);

  // 2. 尝试提取分享时间 / 修改时间
  const timeHit =
    text.match(/"(?:share_time|server_mtime|updated_at|updatedAt|create_time|created_at|createdAt|ctime)"\s*:\s*"?(\d{10,13}|20\d{2}[-/]\d{1,2}[-/]\d{1,2}[^"]*)"?/i) ||
    text.match(/(?:分享时间|更新时间|发布时间)[:：\s]*(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2})/);
  if (timeHit) {
    updatedAt = normalizeShareTimestamp(timeHit[1]);
  }

  return {
    sizeBytes,
    sizeText: sizeBytes > 0 ? formatShareBytesHuman(sizeBytes) : '',
    fileCount,
    updatedAt,
  };
}

function matchShareItemKeyword(name = '', keyword = '') {
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw) return false;
  const target = String(name || '').toLowerCase();
  const tokens = kw.split(/[\s,，、/+_-]+/).filter((t) => t.length >= 1);
  if (tokens.length === 0) return false;
  return tokens.every((tok) => target.includes(tok)) || target.includes(kw);
}

/** 识别常见多网盘分享链接所属平台（覆盖 6 核心盘 + 扩展盘与镜像域名） */
export function detectNetdiskProvider(shareUrl) {
  const s = String(shareUrl || '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (s.includes('pan.quark.cn/s/')) return 'quark';
  if (s.includes('drive.uc.cn/s/') || /(?:^|\/\/)fast\.uc\.cn(?:\/|$)/i.test(s)) return 'uc';
  if (
    s.includes('pan.baidu.com/s/') ||
    s.includes('yun.baidu.com/s/') ||
    s.includes('pan.baidu.com/share/init') ||
    s.includes('pan.baidu.com/share/link') ||
    s.includes('yun.baidu.com/share/init') ||
    s.includes('yun.baidu.com/share/link')
  ) {
    return 'baidu';
  }
  if (s.includes('pan.xunlei.com/s/')) return 'xunlei';
  if (s.includes('aliyundrive.com/s/') || s.includes('alipan.com/s/')) return 'aliyun';
  if (s.includes('yun.139.com/') || s.includes('caiyun.139.com/')) return 'caiyun';
  if (
    s.includes('123pan.com/s/') ||
    s.includes('123pan.cn/s/') ||
    s.includes('123684.com/s/') ||
    s.includes('123865.com/s/') ||
    s.includes('123912.com/s/') ||
    /(?:^|\/\/|\.)123592\.com\//i.test(s) ||
    /(?:^|\/\/|\.)mshare\.123pan\.cn(?:\/|$)/i.test(s)
  ) {
    return '123pan';
  }
  if (/(?:^|\/\/|\.)(?:i?lanzou[a-z0-9]*|lanzn)\.com\//i.test(s)) return 'lanzou';
  if (s.includes('cloud.189.cn/t/') || s.includes('cloud.189.cn/web/share')) return 'tianyi';
  if (s.includes('115.com/s/') || s.includes('115cdn.com/s/') || s.includes('anxia.com/s/')) return '115';
  if (s.includes('guangyapan.com/') || s.includes('pan.guangya.') || s.includes('guangya.cn/s/')) return 'guangya';
  if (s.includes('wukongwp.com/') || s.includes('pan.wkbrowser.com/') || s.includes('wukongpan.com/')) return 'wukong';
  if (s.includes('mypikpak.com/s/')) return 'pikpak';
  if (/(?:^|\/\/|\.)feijipan\.com\//i.test(s)) return 'feijipan';
  if (s.includes('drive.google.com/')) return 'google_drive';
  return 'unknown';
}

export function parseShareUrlMultiDisk(shareUrl) {
  const raw = String(shareUrl || '').trim();
  const provider = detectNetdiskProvider(raw);
  const hashPwdMatch = /#(?:提取码|密码|访问码|提取密码|口令|pwd|code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})/i.exec(raw);
  const hashPwd = hashPwdMatch ? hashPwdMatch[1] : '';
  if (provider === 'quark') {
    const r = parseQuarkShareUrl(raw);
    return { provider, ...r, passcode: r.passcode || hashPwd };
  }
  if (provider === 'uc') {
    const r = parseUcShareUrl(raw);
    return { provider, ...r, passcode: r.passcode || hashPwd };
  }
  if (provider === 'baidu') {
    const r = parseBaiduShareUrl(raw);
    return { provider, ...r, passcode: r.passcode || hashPwd };
  }
  if (provider === 'xunlei') {
    const r = parseXunleiShareUrl(raw);
    return { provider, ...r, passcode: r.passcode || hashPwd };
  }
  if (provider === 'aliyun') {
    const r = parseAliyunShareUrl(raw);
    return { provider, ...r, passcode: r.passcode || hashPwd };
  }
  if (provider === 'caiyun') {
    const r = parseCaiyunShareUrl(raw);
    return { provider, ...r, passcode: r.passcode || hashPwd };
  }
  const pwdMatch = /[?&](?:pwd|passcode|password|code|extract)=([A-Za-z0-9]{4,8})/i.exec(raw);
  return { provider, ok: provider !== 'unknown', passcode: pwdMatch ? pwdMatch[1] : hashPwd };
}

/** 清理分享链接尾部标点及非路由伪 hash（如 ?pwd=h5ad# 或 #密码:coda），保留移动云盘等合法 #/ SPA 路由 */
export function sanitizeExtractedShareUrl(rawUrl = '') {
  let u = String(rawUrl || '')
    .trim()
    .replace(/[.,;!?)\]}]+$/, '');
  const hashIdx = u.indexOf('#');
  if (hashIdx >= 0) {
    const hashPart = u.slice(hashIdx);
    // 保留 #/list/share、#/w/i/... 等 SPA 路径型 hash，其余伪锚点（孤立 #、#密码:...、#提取码:...）一律剔除
    if (!/^#\//.test(hashPart)) {
      u = u.slice(0, hashIdx);
    } else {
      // 保留 SPA 路由本体，仅剥离追加在末尾的 #提取码:... 伪片段
      const cleanedHash = hashPart.replace(/#(?:提取码|密码|访问码|提取密码|口令|pwd|code)\s*[:：=]?\s*[A-Za-z0-9]{4,8}.*$/i, '');
      u = u.slice(0, hashIdx) + cleanedHash;
    }
  }
  return u.replace(/[?&]+$/, '');
}

const PASSCODE_OR_TRACK_PARAMS = new Set([
  'pwd',
  'passcode',
  'password',
  'code',
  'extract',
  'share_pwd',
  'pass_code',
  'passwd',
  'entry',
  'from',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
]);

/**
 * 规范化网盘分享 URL（严保 Base62 path/query 大小写敏感 + 保留移动云盘 #/ SPA 路由，仅小写 scheme 与 host）
 */
export function canonicalizeShareUrl(rawUrl = '', { stripPasscodeParams = false } = {}) {
  const cleaned = sanitizeExtractedShareUrl(rawUrl);
  if (!cleaned) return '';
  try {
    const u = new URL(cleaned);
    const protocol = u.protocol.toLowerCase();
    const hostname = u.hostname.toLowerCase();
    const isDefaultPort = (protocol === 'https:' && u.port === '443') || (protocol === 'http:' && u.port === '80');
    const portPart = u.port && !isDefaultPort ? `:${u.port}` : '';
    const hasSpaHash = Boolean(u.hash && /^#\//.test(u.hash));
    let pathname = u.pathname || '/';
    if (!hasSpaHash && pathname.length > 1) pathname = pathname.replace(/\/+$/, '');

    let searchPart = '';
    if (u.search) {
      const entries = [];
      for (const [k, v] of u.searchParams.entries()) {
        if (stripPasscodeParams && PASSCODE_OR_TRACK_PARAMS.has(k.toLowerCase())) continue;
        entries.push([k, v]);
      }
      if (stripPasscodeParams) {
        entries.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
      }
      if (entries.length > 0) {
        const sp = new URLSearchParams();
        for (const [k, v] of entries) sp.append(k, v);
        searchPart = `?${sp.toString()}`;
      }
    }

    let hashPart = '';
    if (u.hash && /^#\//.test(u.hash)) {
      hashPart = u.hash;
      if (stripPasscodeParams) {
        const qIdx = hashPart.indexOf('?');
        if (qIdx > 1) {
          const hashPath = hashPart.slice(0, qIdx).replace(/\/+$/, '');
          const hashSp = new URLSearchParams(hashPart.slice(qIdx + 1));
          const kept = [];
          for (const [k, v] of hashSp.entries()) {
            if (PASSCODE_OR_TRACK_PARAMS.has(k.toLowerCase())) continue;
            kept.push([k, v]);
          }
          kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
          if (kept.length > 0) {
            const nextSp = new URLSearchParams();
            for (const [k, v] of kept) nextSp.append(k, v);
            hashPart = `${hashPath}?${nextSp.toString()}`;
          } else {
            hashPart = hashPath;
          }
        } else {
          hashPart = hashPart.replace(/\/+$/, '');
        }
      }
    }

    return `${protocol}//${hostname}${portPart}${pathname}${searchPart}${hashPart}`;
  } catch {
    return cleaned;
  }
}

/**
 * 构建网盘分享链的全局去重身份键列表（含规范化 URL 键 + 分享码键，严格保留 Base62 大小写敏感）
 */
export function buildShareDedupeKeys(rawUrl = '') {
  const keys = [];
  const normUrl = canonicalizeShareUrl(rawUrl, { stripPasscodeParams: true });
  if (normUrl) keys.push(`url::${normUrl}`);
  const parsed = parseShareUrlMultiDisk(rawUrl);
  if (parsed.provider && parsed.provider !== 'unknown') {
    let code = '';
    if ((parsed.provider === 'quark' || parsed.provider === 'uc') && parsed.ok && parsed.pwdId) {
      code = parsed.pwdId;
    } else if (parsed.provider === 'baidu' && parsed.ok && parsed.surl) {
      code = parsed.surl;
    } else if ((parsed.provider === 'xunlei' || parsed.provider === 'aliyun') && parsed.ok && parsed.shareId) {
      code = parsed.shareId;
    } else if (parsed.provider === 'caiyun' && parsed.ok && parsed.linkId) {
      code = parsed.linkId;
    } else if (parsed.provider === '123pan') {
      const m = /(?:123pan\.(?:com|cn)|123684\.com|123865\.com|123912\.com|123592\.com|mshare\.123pan\.cn)\/s\/([A-Za-z0-9_-]{4,64})/i.exec(
        String(rawUrl || '')
      );
      if (m) code = m[1];
    }
    if (code) keys.push(`code::${parsed.provider}::${code}`);
  }
  return [...new Set(keys)];
}

/** 从任意混排文本中批量提取网盘链接与提取码 */
export function extractLinksFromText(rawText) {
  const text = String(rawText || '');
  const lines = text.split(/\r?\n/);
  const urlRe = /https?:\/\/[^\s"'<>，。；、）】]+/gi;
  const pwdHintRe = /(?:提取码|密码|访问码|提取密码|口令|pwd|code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})/i;
  const results = [];
  const seen = new Set();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const matches = line.match(urlRe);
    if (!matches) continue;
    const context = `${line} ${lines[i + 1] || ''}`;
    const linePwd = pwdHintRe.exec(context)?.[1] || '';

    for (const rawUrl of matches) {
      const rawTrimmed = rawUrl.replace(/[.,;!?)\]}]+$/, '');
      const parsed = parseShareUrlMultiDisk(rawTrimmed);
      if (parsed.provider === 'unknown') continue;
      const cleanUrl = sanitizeExtractedShareUrl(rawTrimmed);
      const dedupeUrl = canonicalizeShareUrl(cleanUrl, { stripPasscodeParams: true }) || cleanUrl;
      if (!cleanUrl || seen.has(dedupeUrl)) continue;
      seen.add(dedupeUrl);

      // 尽量从同一行 URL 前或上一行推断标题
      let inferredTitle = line
        .replace(rawUrl, '')
        .replace(pwdHintRe, '')
        .replace(/^(?:链接|地址|下载地址|夸克|百度|迅雷|UC|阿里|移动|123|蓝奏|天翼|115|光鸭|悟空|小飞机|飞极)[:：\s-]*/i, '')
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
  const apiBase = isUc
    ? 'https://pc-api.uc.cn/1/clouddrive'
    : 'https://drive-pc.quark.cn/1/clouddrive';
  const qs = isUc ? 'pr=UCBrowser&fr=pc' : 'pr=ucpro&fr=pc';
  const apiUrl = `${apiBase}/share/sharepage/token?${qs}`;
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
      let title = String(payload.data?.title || '');
      let sizeBytes = Number(payload.data?.size || 0);
      let fileCount = Number(payload.data?.file_num || 0);
      let rootItemsCount = 0;
      let updatedAt = normalizeShareTimestamp(
        payload.data?.updated_at || payload.data?.created_at || payload.data?.share_time || ''
      );

      // 顺手拉取分享根目录摘要以汇总真实体积、文件数与分享时间，并精准识别“原文件已删/空分享”（如夸克 status=3 且 list=[]）
      try {
        const stoken = String(payload.data.stoken).trim().replace(/ /g, '+');
        const detailPath = isUc ? '/share/sharepage/v2/detail' : '/share/sharepage/detail';
        const detUrl = `${apiBase}${detailPath}?${qs}&pwd_id=${encodeURIComponent(pwdId)}&stoken=${encodeURIComponent(stoken)}&pdir_fid=0&force=0&_page=1&_size=100&_fetch_banner=0&_fetch_share=1&_fetch_total=1`;
        const detRaw = await httpClient(detUrl, {
          method: 'GET',
          headers: { Accept: 'application/json', Referer: referer, 'User-Agent': DEFAULT_BROWSER_UA },
          timeoutMs: Math.min(timeoutMs, 5000),
        });
        const detParsed = await readHttpResponse(detRaw);
        const detData = detParsed.json?.data || {};
        const hasExplicitList = Array.isArray(detData.list);
        const detList = hasExplicitList ? detData.list : [];
        const detCode = Number(detParsed.json?.code ?? 0);

        if (detParsed.ok && detCode === 0) {
          const shareStatus = detData.share?.status;
          const metaTotal = detParsed.json?.metadata?._total;
          const isShareStatusDead = shareStatus !== undefined && shareStatus !== null && Number(shareStatus) !== 1;
          const isEmptyList =
            (hasExplicitList && detList.length === 0) ||
            (metaTotal !== undefined && metaTotal !== null && Number(metaTotal) === 0);

          if (!title) title = String(detData.share?.title || detList[0]?.file_name || '');

          if (isShareStatusDead || isEmptyList) {
            return {
              ok: true,
              provider,
              status: 'dead',
              alive: false,
              is_void: true,
              sourceDeleted: true,
              http_status: detParsed.status,
              title,
              sizeBytes: 0,
              sizeText: '',
              fileCount: 0,
              rootItemsCount: 0,
              shareStatus: shareStatus !== undefined && shareStatus !== null ? Number(shareStatus) : null,
              reason: 'source_file_deleted_or_empty',
              detailMessage: '原文件已从网盘删除或分享内容为空',
            };
          }

          rootItemsCount = detList.length;
          const shareSize = Number(detData.share?.size || 0);
          const summed = detList.reduce((acc, f) => acc + Number(f.size || 0), 0);
          sizeBytes = Math.max(sizeBytes, shareSize || summed);
          fileCount = Math.max(fileCount, Number(detData.share?.file_num || metaTotal || detList.length || 0));
          if (!updatedAt) {
            updatedAt = normalizeShareTimestamp(
              detData.share?.updated_at ||
                detData.share?.created_at ||
                detData.share?.first_file?.updated_at ||
                detList[0]?.updated_at ||
                detList[0]?.created_at ||
                ''
            );
          }
        } else if ([41004, 41008, 41010, 41011, 41006].includes(detCode) || DEAD_TEXT_RE.test(String(detParsed.json?.message || ''))) {
          return {
            ok: true,
            provider,
            status: 'dead',
            alive: false,
            is_void: true,
            sourceDeleted: true,
            api_code: detCode,
            http_status: detParsed.status,
            title,
            reason: 'source_file_deleted_or_empty',
            detailMessage: sanitizeDiagnosticMessage(detParsed.json?.message || '原文件已从网盘删除或分享已失效'),
          };
        }
      } catch {
        // ignore transient detail enrichment network failures
      }

      return {
        ok: true,
        provider,
        status: 'alive',
        alive: true,
        is_void: false,
        http_status: parsed.status,
        title,
        sizeBytes,
        sizeText: sizeBytes > 0 ? formatShareBytesHuman(sizeBytes) : '',
        fileCount,
        rootItemsCount,
        ...(updatedAt ? { updatedAt, publishedAt: updatedAt } : {}),
        reason: 'anonymous_token_verified',
      };
    }
    if (code === 41009 || /提取码|passcode/i.test(String(payload.message || ''))) {
      const hadPwd = Boolean(String(passcode || '').trim());
      return {
        ok: true,
        provider,
        status: 'needs_pwd',
        alive: null,
        is_void: false,
        passcode_required: true,
        ...(hadPwd ? { passcode_incorrect: true } : {}),
        http_status: parsed.status,
        reason: hadPwd ? 'passcode_incorrect' : 'passcode_required',
      };
    }
    if ([41004, 41008, 41010, 41011, 41006].includes(code) || DEAD_TEXT_RE.test(String(payload.message || ''))) {
      return { ok: true, provider, status: 'dead', alive: false, is_void: true, api_code: code, http_status: parsed.status, reason: sanitizeDiagnosticMessage(payload.message || `api_code_${code}`) };
    }
  }
  return { ok: false, provider, status: 'unknown', alive: null, is_void: false, http_status: parsed.status, reason: 'inconclusive_response' };
}

async function probeAliyun({ shareId, httpClient, timeoutMs }) {
  const raw = await httpClient('https://api.alipan.com/adrive/v3/share_link/get_share_by_anonymous', {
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
    const hasExplicitInfos = Array.isArray(payload.file_infos);
    const fileInfos = hasExplicitInfos ? payload.file_infos : [];
    const fileCount = Number(payload.file_count ?? fileInfos.length ?? 0);
    if (hasExplicitInfos && fileInfos.length === 0 && fileCount === 0) {
      return {
        ok: true,
        provider: 'aliyun',
        status: 'dead',
        alive: false,
        is_void: true,
        sourceDeleted: true,
        http_status: parsed.status,
        title: String(payload.share_name || ''),
        sizeBytes: 0,
        sizeText: '',
        fileCount: 0,
        rootItemsCount: 0,
        reason: 'source_file_deleted_or_empty',
        detailMessage: '原文件已从阿里云盘删除或分享内容为空',
      };
    }
    const sizeBytes = fileInfos.reduce((sum, f) => sum + Number(f.size || 0), 0);
    const updatedAt = normalizeShareTimestamp(
      payload.updated_at || payload.created_at || fileInfos[0]?.updated_at || fileInfos[0]?.created_at || ''
    );
    return {
      ok: true,
      provider: 'aliyun',
      status: 'alive',
      alive: true,
      is_void: false,
      http_status: parsed.status,
      title: String(payload.share_name || ''),
      sizeBytes,
      sizeText: sizeBytes > 0 ? formatShareBytesHuman(sizeBytes) : '',
      fileCount,
      rootItemsCount: fileInfos.length,
      ...(updatedAt ? { updatedAt, publishedAt: updatedAt } : {}),
      reason: 'anonymous_share_verified',
    };
  }
  return { ok: false, provider: 'aliyun', status: 'unknown', alive: null, is_void: false, http_status: parsed.status, reason: 'inconclusive_response' };
}

const EMPTY_OR_SOURCE_DELETED_HTML_RE =
  /(?:分享的文件已经被取消|分享内容为空|文件已被删除|来晚了.*文件已删除|原文件已删除|分享已取消|此链接分享内容可能因为涉及侵权)/i;

async function probeBaidu({ parsed, passcode = '', shareUrl, httpClient, timeoutMs }) {
  const effectivePwd = String(passcode || parsed?.passcode || '').trim();
  const buildBaiduAliveFromListData = (data, httpStatus, reason = 'anonymous_share_list_verified') => {
    if (!Array.isArray(data?.list) || data.list.length === 0) {
      return {
        ok: true,
        provider: 'baidu',
        status: 'dead',
        alive: false,
        is_void: true,
        sourceDeleted: true,
        http_status: httpStatus,
        title: String(data?.title || ''),
        sizeBytes: 0,
        sizeText: '',
        fileCount: 0,
        rootItemsCount: 0,
        reason: 'source_file_deleted_or_empty',
        detailMessage: '原文件已从百度网盘删除或分享内容为空',
      };
    }
    const sizeBytes = data.list.reduce((sum, f) => sum + Number(f.size || 0), 0);
    const updatedAt = normalizeShareTimestamp(
      data.ctime ||
        data.share_time ||
        data.list[0]?.server_mtime ||
        data.list[0]?.local_mtime ||
        data.list[0]?.server_ctime ||
        ''
    );
    return {
      ok: true,
      provider: 'baidu',
      status: 'alive',
      alive: true,
      is_void: false,
      http_status: httpStatus,
      title: String(data.title || data.list[0]?.server_filename || ''),
      sizeBytes,
      sizeText: sizeBytes > 0 ? formatShareBytesHuman(sizeBytes) : '',
      fileCount: data.list.length,
      rootItemsCount: data.list.length,
      ...(updatedAt ? { updatedAt, publishedAt: updatedAt } : {}),
      reason,
    };
  };

  // 优先调用百度免登录公开 /share/list 接口；若需提取码且已提供 passcode，自动调 /share/verify 验证 BDCLND 后二次拉取列表！
  if (parsed?.ok && parsed.surl) {
    try {
      const listUrl = `https://pan.baidu.com/share/list?shorturl=${encodeURIComponent(parsed.surl)}&root=1&page=1&num=100&web=1&channel=chunlei`;
      const raw = await httpClient(listUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/json, text/plain, */*',
          Referer: `https://pan.baidu.com/s/${parsed.shortId}`,
          'User-Agent': DEFAULT_BROWSER_UA,
        },
        timeoutMs: Math.min(timeoutMs, 5000),
      });
      const res = await readHttpResponse(raw);
      if (res.status === 429 || res.status >= 500) {
        return { ok: false, provider: 'baidu', status: 'unknown', alive: null, is_void: false, http_status: res.status, reason: `http_${res.status}_inconclusive` };
      }
      const data = res.json;
      if (data && typeof data === 'object' && data.errno !== undefined) {
        const errno = Number(data.errno);
        if (errno === 0 && Array.isArray(data.list)) {
          return buildBaiduAliveFromListData(data, res.status, 'anonymous_share_list_verified');
        }
        if (errno === -9 || errno === -62) {
          if (effectivePwd) {
            const verifyUrl = `https://pan.baidu.com/share/verify?surl=${encodeURIComponent(parsed.surl)}&t=${Date.now()}&channel=chunlei&web=1&clienttype=0`;
            const formBody = new URLSearchParams({ pwd: effectivePwd, vcode: '', vcode_str: '' }).toString();
            const vRaw = await httpClient(verifyUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                Accept: 'application/json, text/plain, */*',
                Referer: `https://pan.baidu.com/share/init?surl=${encodeURIComponent(parsed.surl)}`,
                'User-Agent': DEFAULT_BROWSER_UA,
              },
              body: formBody,
              timeoutMs: Math.min(timeoutMs, 5000),
            });
            const vRes = await readHttpResponse(vRaw);
            if (vRes.status === 429 || vRes.status >= 500) {
              return {
                ok: false,
                provider: 'baidu',
                status: 'unknown',
                alive: null,
                is_void: false,
                http_status: vRes.status,
                reason: `http_${vRes.status}_inconclusive`,
              };
            }
            const vData = vRes.json || {};
            const vErrno = Number(vData.errno ?? -1);
            if (vErrno === 0) {
              let bdclnd = '';
              for (const sc of vRes.setCookies || []) {
                const m = /(?:^|;\s*)BDCLND=([^;]+)/i.exec(sc);
                if (m) {
                  bdclnd = m[1].trim();
                  break;
                }
              }
              if (!bdclnd && vData.randsk) {
                bdclnd = encodeURIComponent(String(vData.randsk));
              }
              if (bdclnd) {
                const verifiedRaw = await httpClient(listUrl, {
                  method: 'GET',
                  headers: {
                    Accept: 'application/json, text/plain, */*',
                    Cookie: `BDCLND=${bdclnd}`,
                    Referer: `https://pan.baidu.com/s/${parsed.shortId}`,
                    'User-Agent': DEFAULT_BROWSER_UA,
                  },
                  timeoutMs: Math.min(timeoutMs, 5000),
                });
                const verifiedRes = await readHttpResponse(verifiedRaw);
                if (verifiedRes.status === 429 || verifiedRes.status >= 500) {
                  return {
                    ok: false,
                    provider: 'baidu',
                    status: 'unknown',
                    alive: null,
                    is_void: false,
                    http_status: verifiedRes.status,
                    reason: `http_${verifiedRes.status}_inconclusive`,
                  };
                }
                const verifiedData = verifiedRes.json;
                if (verifiedData && typeof verifiedData === 'object') {
                  const listErrno = Number(verifiedData.errno ?? -1);
                  if (listErrno === 0 && Array.isArray(verifiedData.list)) {
                    return buildBaiduAliveFromListData(verifiedData, verifiedRes.status, 'passcode_verified_share_list');
                  }
                  if ([105, 145, -7, -12, -21].includes(listErrno)) {
                    return {
                      ok: true,
                      provider: 'baidu',
                      status: 'dead',
                      alive: false,
                      is_void: true,
                      http_status: verifiedRes.status,
                      reason: `baidu_errno_${listErrno}`,
                    };
                  }
                }
                return {
                  ok: false,
                  provider: 'baidu',
                  status: 'unknown',
                  alive: null,
                  is_void: false,
                  http_status: verifiedRes.status,
                  reason: 'baidu_verified_list_inconclusive',
                };
              }
            } else if (vErrno === -9 || vErrno === -12 || vErrno === -62) {
              return {
                ok: true,
                provider: 'baidu',
                status: 'needs_pwd',
                alive: null,
                is_void: false,
                passcode_required: true,
                passcode_incorrect: true,
                http_status: vRes.status,
                reason: 'wrong_passcode',
              };
            } else if ([105, 145, -7, -21].includes(vErrno)) {
              return {
                ok: true,
                provider: 'baidu',
                status: 'dead',
                alive: false,
                is_void: true,
                http_status: vRes.status,
                reason: `baidu_verify_errno_${vErrno}`,
              };
            } else {
              return {
                ok: false,
                provider: 'baidu',
                status: 'unknown',
                alive: null,
                is_void: false,
                http_status: vRes.status,
                reason: vRes.json ? `baidu_verify_errno_${vErrno}` : 'baidu_verify_non_json',
              };
            }
          }
          return {
            ok: true,
            provider: 'baidu',
            status: 'needs_pwd',
            alive: null,
            is_void: false,
            passcode_required: true,
            http_status: res.status,
            reason: 'passcode_required',
          };
        }
        if (errno === -12 || errno === -7 || errno === 105 || errno === 145 || errno === -21) {
          return {
            ok: true,
            provider: 'baidu',
            status: 'dead',
            alive: false,
            is_void: true,
            http_status: res.status,
            reason: `baidu_errno_${errno}`,
          };
        }
      }
    } catch {
      // 忽略异常回退公开 HTML 测活
    }
  }
  return probeByPublicHtml({ provider: 'baidu', shareUrl, httpClient, timeoutMs });
}

async function probeXunlei({ parsed, passcode = '', shareUrl, httpClient, timeoutMs }) {
  if (!parsed?.ok || !parsed.shareId) {
    return { ok: false, provider: 'xunlei', status: 'dead', alive: false, is_void: true, http_status: 0, reason: 'invalid_url' };
  }
  const effectivePwd = String(passcode || parsed.passcode || '').trim();
  try {
    const apiUrl = `https://api-pan.xunlei.com/drive/v1/share?share_id=${encodeURIComponent(parsed.shareId)}&pass_code=${encodeURIComponent(effectivePwd)}&limit=100&thumbnail_size=SIZE_SMALL`;
    const raw = await httpClient(apiUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Client-Id': 'Xqp0kJBXWhwaTpB6',
        Referer: 'https://pan.xunlei.com/',
        'User-Agent': DEFAULT_BROWSER_UA,
      },
      timeoutMs: Math.min(timeoutMs, 5000),
    });
    const res = await readHttpResponse(raw);
    if (res.status === 429 || res.status >= 500) {
      return { ok: false, provider: 'xunlei', status: 'unknown', alive: null, is_void: false, http_status: res.status, reason: `http_${res.status}_inconclusive` };
    }
    if (res.status === 404 || res.status === 410) {
      return { ok: true, provider: 'xunlei', status: 'dead', alive: false, is_void: true, http_status: res.status, reason: `http_${res.status}` };
    }
    const payload = res.json;
    if (payload && typeof payload === 'object') {
      const shareStatus = String(payload.share_status || '').toUpperCase();
      const errBlob = `${payload.error || ''} ${payload.error_description || ''} ${payload.share_status_text || ''} ${shareStatus}`;

      if (/captcha/i.test(errBlob)) {
        return probeByPublicHtml({ provider: 'xunlei', shareUrl, httpClient, timeoutMs });
      }
      if (
        /PASS_CODE|PASSCODE|密码|提取码/i.test(errBlob) &&
        !/OK|VERIFIED/i.test(shareStatus)
      ) {
        return {
          ok: true,
          provider: 'xunlei',
          status: 'needs_pwd',
          alive: null,
          is_void: false,
          passcode_required: true,
          ...(effectivePwd ? { passcode_incorrect: true } : {}),
          http_status: res.status,
          reason: effectivePwd ? 'passcode_incorrect' : 'passcode_required',
        };
      }
      if (
        /DELETED|EXPIRED|FORBIDDEN|CANCELED|CANCELLED|NOT_FOUND|SENSITIVE|VIOLATION/i.test(shareStatus) ||
        /file_not_found|share_not_found|share_expired|share_deleted/i.test(errBlob) ||
        DEAD_TEXT_RE.test(errBlob)
      ) {
        return {
          ok: true,
          provider: 'xunlei',
          status: 'dead',
          alive: false,
          is_void: true,
          http_status: res.status,
          reason: sanitizeDiagnosticMessage(shareStatus || payload.error || 'xunlei_share_dead'),
        };
      }
      if (Array.isArray(payload.files)) {
        if (payload.files.length === 0) {
          return {
            ok: true,
            provider: 'xunlei',
            status: 'dead',
            alive: false,
            is_void: true,
            sourceDeleted: true,
            http_status: res.status,
            title: String(payload.title || ''),
            sizeBytes: 0,
            sizeText: '',
            fileCount: 0,
            rootItemsCount: 0,
            reason: 'source_file_deleted_or_empty',
            detailMessage: '原文件已从迅雷云盘删除或分享内容为空',
          };
        }
        const sizeBytes = payload.files.reduce((sum, f) => sum + Number(f.size || 0), 0);
        const updatedAt = normalizeShareTimestamp(
          payload.create_time || payload.files[0]?.modified_time || payload.files[0]?.created_time || ''
        );
        return {
          ok: true,
          provider: 'xunlei',
          status: 'alive',
          alive: true,
          is_void: false,
          http_status: res.status,
          title: String(payload.title || payload.files[0]?.name || ''),
          sizeBytes,
          sizeText: sizeBytes > 0 ? formatShareBytesHuman(sizeBytes) : '',
          fileCount: Number(payload.restore_count_limit ? payload.files.length : payload.file_num || payload.files.length),
          rootItemsCount: payload.files.length,
          ...(updatedAt ? { updatedAt, publishedAt: updatedAt } : {}),
          reason: effectivePwd ? 'passcode_verified_xunlei_share' : 'anonymous_xunlei_share_verified',
        };
      }
    }
  } catch {
    // 回退公开 HTML 测活
  }
  return probeByPublicHtml({ provider: 'xunlei', shareUrl, httpClient, timeoutMs });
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
    if (EMPTY_OR_SOURCE_DELETED_HTML_RE.test(parsed.text)) {
      return {
        ok: true,
        provider,
        status: 'dead',
        alive: false,
        is_void: true,
        sourceDeleted: true,
        http_status: parsed.status,
        reason: 'source_file_deleted_or_empty',
        detailMessage: '原文件已从网盘删除或分享内容为空',
      };
    }
    if (DEAD_TEXT_RE.test(parsed.text)) {
      return { ok: true, provider, status: 'dead', alive: false, is_void: true, http_status: parsed.status, reason: 'page_dead_marker' };
    }
    if (NEEDS_PWD_RE.test(parsed.text)) {
      return { ok: true, provider, status: 'needs_pwd', alive: null, is_void: false, passcode_required: true, http_status: parsed.status, reason: 'passcode_page_detected' };
    }
    const meta = extractMetaFromPublicHtml(parsed.text);
    return {
      ok: true,
      provider,
      status: 'alive',
      alive: true,
      is_void: false,
      http_status: parsed.status,
      ...(meta.sizeBytes > 0 ? { sizeBytes: meta.sizeBytes, sizeText: meta.sizeText } : {}),
      ...(meta.fileCount > 0 ? { fileCount: meta.fileCount } : {}),
      ...(meta.updatedAt ? { updatedAt: meta.updatedAt, publishedAt: meta.updatedAt } : {}),
      reason: 'http_200_alive',
    };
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
        if (!parsed.ok) {
          if (parsed.provider === 'uc' && /(?:^|\/\/)fast\.uc\.cn(?:\/|$)/i.test(cleanUrl)) {
            return await probeByPublicHtml({ provider: 'uc', shareUrl: cleanUrl, httpClient: client, timeoutMs });
          }
          return { ok: false, provider: parsed.provider, status: 'dead', alive: false, is_void: true, http_status: 0, reason: 'invalid_url' };
        }
        return await probeQuarkOrUc({ provider: parsed.provider, pwdId: parsed.pwdId, passcode: effectivePwd, httpClient: client, timeoutMs });
      }
      if (parsed.provider === 'aliyun') {
        if (!parsed.ok) return { ok: false, provider: 'aliyun', status: 'dead', alive: false, is_void: true, http_status: 0, reason: 'invalid_url' };
        return await probeAliyun({ shareId: parsed.shareId, httpClient: client, timeoutMs });
      }
      if (parsed.provider === 'baidu') {
        return await probeBaidu({ parsed, passcode: effectivePwd, shareUrl: cleanUrl, httpClient: client, timeoutMs });
      }
      if (parsed.provider === 'xunlei') {
        return await probeXunlei({ parsed, passcode: effectivePwd, shareUrl: cleanUrl, httpClient: client, timeoutMs });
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

/** 批量测活（内置并发上限，防止打满上游限流；支持可选 onItemDone 实时进度回调） */
export async function batchProbeShareLinks(links = [], { concurrency = 5, httpClient = null, timeoutMs = 6000, onItemDone = null } = {}) {
  const list = Array.isArray(links) ? links : [];
  const limit = Math.max(1, Math.min(12, Number(concurrency || 5)));
  const results = new Array(list.length);
  let cursor = 0;
  let doneCount = 0;

  async function worker() {
    while (cursor < list.length) {
      const idx = cursor++;
      const entry = typeof list[idx] === 'string' ? { url: list[idx], passcode: '' } : list[idx] || {};
      const url = String(entry.shareUrl || entry.url || '').trim();
      const passcode = String(entry.passcode || entry.pwd || '').trim();
      const probed = await probeShareLinkMultiDisk(url, { passcode, httpClient, timeoutMs });
      const resItem = { url, passcode, ...probed };
      results[idx] = resItem;
      doneCount += 1;
      if (typeof onItemDone === 'function') {
        try {
          onItemDone({ index: idx, doneCount, total: list.length, result: resItem });
        } catch {
          // 忽略进度回调异常，绝不阻断测活流程
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, () => worker()));
  return results;
}

/**
 * 分享目录树精准浏览引擎（支持夸克/UC/阿里云盘免登录逐级展开，百度/迅雷优先复用已就绪源盘账号，移动云盘支持加密分享查询）：
 * 返回：{ ok, provider, shareTitle, currentDirId, currentDirPath, items: [{ fid, fidToken, path, name, isDir, sizeBytes, sizeText, matched }], totalSizeBytes, totalSizeText, totalCount }
 */
export async function inspectShareContents({
  shareUrl,
  passcode = '',
  provider = '',
  dirId = '',
  dirPath = '',
  keyword = '',
  pool = null,
  httpClient = null,
  timeoutMs = 12000,
} = {}) {
  const cleanUrl = String(shareUrl || '').trim();
  if (!cleanUrl) {
    return { ok: false, status: 400, code: 'INVALID_SHARE_URL', message: '请提供有效的网盘分享链接 (shareUrl)' };
  }
  const client = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
  const parsed = parseShareUrlMultiDisk(cleanUrl);
  const pid = String(provider || parsed.provider || 'unknown').trim().toLowerCase();
  const effectivePwd = String(passcode || parsed.passcode || '').trim();

  const finalize = ({ shareTitle = '', currentDirId = '0', currentDirPath = '/', rawItems = [], shareTotalBytes = 0, shareTotalCount = 0 } = {}) => {
    const items = rawItems.map((it) => {
      const sizeBytes = Math.max(0, Number(it.sizeBytes || 0));
      const name = String(it.name || '');
      return {
        fid: String(it.fid || ''),
        fidToken: String(it.fidToken || ''),
        path: String(it.path || ''),
        name,
        isDir: Boolean(it.isDir),
        sizeBytes,
        sizeText: it.isDir && sizeBytes === 0 ? '文件夹' : formatShareBytesHuman(sizeBytes),
        matched: matchShareItemKeyword(name, keyword),
      };
    });
    items.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, 'zh-CN'));
    const summed = items.reduce((s, it) => s + Number(it.sizeBytes || 0), 0);
    const totalSizeBytes = shareTotalBytes > 0 && (!dirId || dirId === '0' || dirId === 'root' || dirId === '/') ? shareTotalBytes : summed;
    return {
      ok: true,
      provider: pid,
      shareUrl: cleanUrl,
      shareTitle: String(shareTitle || items[0]?.name || '网盘分享内容'),
      currentDirId: String(currentDirId),
      currentDirPath: String(currentDirPath || '/'),
      items,
      totalSizeBytes,
      totalSizeText: formatShareBytesHuman(totalSizeBytes),
      totalCount: Number(shareTotalCount || items.length),
      matchedCount: items.filter((i) => i.matched).length,
    };
  };

  try {
    // 1. 夸克 / UC：免登录即可逐级展开分享目录树（返回 fid + fidToken 供精准选文件转存）
    if (pid === 'quark' || pid === 'uc') {
      if (!parsed.ok || !parsed.pwdId) {
        return { ok: false, status: 400, code: 'INVALID_SHARE_URL', message: `无效的 ${pid === 'uc' ? 'UC' : '夸克'} 分享链接` };
      }
      const isUc = pid === 'uc';
      const apiBase = isUc ? 'https://pc-api.uc.cn/1/clouddrive' : 'https://drive-pc.quark.cn/1/clouddrive';
      const qs = isUc ? 'pr=UCBrowser&fr=pc' : 'pr=ucpro&fr=pc';
      const referer = isUc ? 'https://drive.uc.cn/' : 'https://pan.quark.cn/';

      const tokRaw = await client(`${apiBase}/share/sharepage/token?${qs}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: 'application/json', Referer: referer, 'User-Agent': DEFAULT_BROWSER_UA },
        body: JSON.stringify({ pwd_id: parsed.pwdId, passcode: effectivePwd }),
        timeoutMs,
      });
      const tokParsed = await readHttpResponse(tokRaw);
      const tokPayload = tokParsed.json || {};
      if (!tokParsed.ok || Number(tokPayload.code ?? 0) !== 0 || !tokPayload.data?.stoken) {
        const isPwd = Number(tokPayload.code) === 41009 || /提取码|passcode/i.test(String(tokPayload.message || ''));
        return {
          ok: false,
          status: 400,
          code: isPwd ? 'PASSCODE_REQUIRED' : 'SHARE_INSPECT_FAILED',
          message: isPwd ? '该分享需要正确提取码才能查看文件列表' : sanitizeDiagnosticMessage(tokPayload.message || '读取分享令牌失败或链接已失效'),
        };
      }
      const stoken = String(tokPayload.data.stoken).trim().replace(/ /g, '+');
      const targetDirId = String(dirId || '').trim() || '0';
      const detailPath = isUc ? '/share/sharepage/v2/detail' : '/share/sharepage/detail';
      const detUrl = `${apiBase}${detailPath}?${qs}&pwd_id=${encodeURIComponent(parsed.pwdId)}&stoken=${encodeURIComponent(stoken)}&pdir_fid=${encodeURIComponent(targetDirId)}&force=0&_page=1&_size=200&_fetch_banner=0&_fetch_share=1&_fetch_total=1&_sort=file_type:asc,file_name:asc`;
      const detRaw = await client(detUrl, {
        method: 'GET',
        headers: { Accept: 'application/json', Referer: referer, 'User-Agent': DEFAULT_BROWSER_UA },
        timeoutMs,
      });
      const detParsed = await readHttpResponse(detRaw);
      const detPayload = detParsed.json || {};
      if (!detParsed.ok || Number(detPayload.code ?? 0) !== 0) {
        return {
          ok: false,
          status: 400,
          code: 'SHARE_DETAIL_FAILED',
          message: sanitizeDiagnosticMessage(detPayload.message || '读取分享目录内容失败'),
        };
      }
      const detData = detPayload.data || {};
      const list = Array.isArray(detData.list) ? detData.list : [];
      return finalize({
        shareTitle: String(detData.share?.title || tokPayload.data?.title || ''),
        currentDirId: targetDirId,
        currentDirPath: dirPath || '/',
        shareTotalBytes: Number(detData.share?.size || 0),
        shareTotalCount: Number(detPayload.metadata?._total ?? detData.share?.file_num ?? list.length),
        rawItems: list.map((f) => ({
          fid: String(f.fid || ''),
          fidToken: String(f.share_fid_token || ''),
          name: String(f.file_name || ''),
          isDir: Boolean(f.dir || f.file_type === 0),
          sizeBytes: Number(f.size || 0),
        })),
      });
    }

    // 2. 阿里云盘：免登录逐级浏览分享目录树
    if (pid === 'aliyun') {
      if (!parsed.ok || !parsed.shareId) {
        return { ok: false, status: 400, code: 'INVALID_SHARE_URL', message: '无效的阿里云盘分享链接' };
      }
      const anonRaw = await client('https://api.alipan.com/adrive/v3/share_link/get_share_by_anonymous', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: 'application/json', Referer: 'https://www.alipan.com/', 'User-Agent': DEFAULT_BROWSER_UA },
        body: JSON.stringify({ share_id: parsed.shareId }),
        timeoutMs,
      });
      const anonParsed = await readHttpResponse(anonRaw);
      const shareTitle = String(anonParsed.json?.share_name || '');

      const stRaw = await client('https://api.alipan.com/v2/share_link/get_share_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=UTF-8', Accept: 'application/json', Referer: 'https://www.alipan.com/', 'User-Agent': DEFAULT_BROWSER_UA },
        body: JSON.stringify({ share_id: parsed.shareId, share_pwd: effectivePwd }),
        timeoutMs,
      });
      const stParsed = await readHttpResponse(stRaw);
      const shareToken = String(stParsed.json?.share_token || '').trim();
      if (!stParsed.ok || !shareToken) {
        return {
          ok: false,
          status: 400,
          code: 'SHARE_INSPECT_FAILED',
          message: sanitizeDiagnosticMessage(stParsed.json?.message || '阿里云盘分享已失效或需要正确提取码'),
        };
      }
      const targetDirId = !dirId || dirId === '0' || dirId === '/' ? 'root' : String(dirId);
      const listRaw = await client('https://api.alipan.com/adrive/v2/file/list_by_share', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          Accept: 'application/json',
          'x-share-token': shareToken,
          Referer: 'https://www.alipan.com/',
          'User-Agent': DEFAULT_BROWSER_UA,
        },
        body: JSON.stringify({ share_id: parsed.shareId, parent_file_id: targetDirId, limit: 200 }),
        timeoutMs,
      });
      const listParsed = await readHttpResponse(listRaw);
      if (!listParsed.ok) {
        return { ok: false, status: 400, code: 'SHARE_DETAIL_FAILED', message: sanitizeDiagnosticMessage(listParsed.json?.message || '读取阿里云盘分享目录失败') };
      }
      const list = Array.isArray(listParsed.json?.items) ? listParsed.json.items : [];
      return finalize({
        shareTitle,
        currentDirId: targetDirId,
        currentDirPath: dirPath || '/',
        rawItems: list.map((f) => ({
          fid: String(f.file_id || ''),
          name: String(f.name || ''),
          isDir: f.type === 'folder',
          sizeBytes: Number(f.size || 0),
        })),
      });
    }

    // 3. 百度网盘：优先复用已就绪百度账号（或免登录）查看分享目录树
    if (pid === 'baidu') {
      if (!parsed.ok || !parsed.surl) {
        return { ok: false, status: 400, code: 'INVALID_SHARE_URL', message: '无效的百度网盘分享链接' };
      }
      const bdRow = pool?.selectNextAccount ? pool.selectNextAccount('baidu') : null;
      const bdClient = bdRow && pool?._createClientForRow ? pool._createClientForRow(bdRow) : null;
      const targetPath = String(dirPath || (dirId && String(dirId).startsWith('/') ? dirId : '')).trim();
      const isRoot = !targetPath || targetPath === '/';

      if (bdClient && typeof bdClient._requestJson === 'function') {
        const extraCookies = {};
        if (effectivePwd) {
          const verifyRes = await bdClient._requestJson('POST', '/share/verify', {
            query: { surl: parsed.surl, t: Date.now() },
            headers: { Referer: `${bdClient.baseUrl}/share/init?surl=${parsed.surl}` },
            form: { pwd: effectivePwd, vcode: '', vcode_str: '' },
          });
          if (verifyRes.ok) {
            for (const sc of verifyRes.setCookies || []) {
              const m = /(?:^|;\s*)BDCLND=([^;]+)/i.exec(sc);
              if (m) {
                extraCookies.BDCLND = m[1].trim();
                break;
              }
            }
            if (!extraCookies.BDCLND && verifyRes.data?.randsk) {
              extraCookies.BDCLND = encodeURIComponent(String(verifyRes.data.randsk));
            }
          }
        }
        const listRes = await bdClient._requestJson('GET', '/share/list', {
          query: isRoot
            ? { shorturl: parsed.surl, root: 1, page: 1, num: 200 }
            : { shorturl: parsed.surl, root: 0, dir: targetPath, page: 1, num: 200 },
          headers: { Referer: `${bdClient.baseUrl}/s/${parsed.shortId}` },
          extraCookies,
        });
        if (!listRes.ok) {
          return { ok: false, status: 400, code: listRes.code || 'SHARE_DETAIL_FAILED', message: listRes.message || '读取百度分享目录失败' };
        }
        const list = Array.isArray(listRes.data?.list) ? listRes.data.list : [];
        return finalize({
          shareTitle: String(listRes.data?.title || list[0]?.server_filename || ''),
          currentDirId: isRoot ? '/' : targetPath,
          currentDirPath: isRoot ? '/' : targetPath,
          rawItems: list.map((f) => ({
            fid: String(f.fs_id ?? ''),
            path: String(f.path || ''),
            name: String(f.server_filename || ''),
            isDir: Number(f.isdir || 0) === 1,
            sizeBytes: Number(f.size || 0),
          })),
        });
      }

      const raw = await client(
        `https://pan.baidu.com/share/list?shorturl=${encodeURIComponent(parsed.surl)}&root=${isRoot ? 1 : 0}${!isRoot ? `&dir=${encodeURIComponent(targetPath)}` : ''}&page=1&num=200&web=1&channel=chunlei`,
        { method: 'GET', headers: { Accept: 'application/json', Referer: `https://pan.baidu.com/s/${parsed.shortId}`, 'User-Agent': DEFAULT_BROWSER_UA }, timeoutMs }
      );
      const p = await readHttpResponse(raw);
      if (!p.ok || Number(p.json?.errno ?? -1) !== 0) {
        return { ok: false, status: 400, code: 'SHARE_INSPECT_FAILED', message: '查看该百度分享目录需要在号池登录百度账号或提供正确提取码' };
      }
      const list = Array.isArray(p.json?.list) ? p.json.list : [];
      return finalize({
        shareTitle: String(p.json?.title || list[0]?.server_filename || ''),
        currentDirId: isRoot ? '/' : targetPath,
        currentDirPath: isRoot ? '/' : targetPath,
        rawItems: list.map((f) => ({
          fid: String(f.fs_id ?? ''),
          path: String(f.path || ''),
          name: String(f.server_filename || ''),
          isDir: Number(f.isdir || 0) === 1,
          sizeBytes: Number(f.size || 0),
        })),
      });
    }

    // 4. 迅雷云盘：复用已就绪迅雷账号浏览分享目录树
    if (pid === 'xunlei') {
      if (!parsed.ok || !parsed.shareId) {
        return { ok: false, status: 400, code: 'INVALID_SHARE_URL', message: '无效的迅雷分享链接' };
      }
      const xlRow = pool?.selectNextAccount ? pool.selectNextAccount('xunlei') : null;
      const xlClient = xlRow && pool?._createClientForRow ? pool._createClientForRow(xlRow) : null;
      if (!xlClient) {
        return { ok: false, status: 400, code: 'SOURCE_ACCOUNT_REQUIRED', message: '预览迅雷分享目录树需要先在号池登录至少 1 个迅雷云盘账号' };
      }
      const parentId = !dirId || dirId === '0' || dirId === '/' || dirId === 'root' ? '' : String(dirId);
      const res = await xlClient._requestJson('GET', '/drive/v1/share', {
        query: { share_id: parsed.shareId, pass_code: effectivePwd, parent_id: parentId, limit: 200 },
      });
      if (!res.ok) {
        return { ok: false, status: 400, code: res.code || 'SHARE_DETAIL_FAILED', message: res.message || '读取迅雷分享目录失败' };
      }
      const files = Array.isArray(res.data?.files) ? res.data.files : [];
      return finalize({
        shareTitle: String(res.data?.title || files[0]?.name || ''),
        currentDirId: parentId,
        currentDirPath: dirPath || '/',
        rawItems: files.map((f) => ({
          fid: String(f.id || ''),
          name: String(f.name || ''),
          isDir: f.kind === 'drive#folder',
          sizeBytes: Number(f.size || 0),
        })),
      });
    }

    return { ok: false, status: 400, code: 'INSPECT_UNSUPPORTED', message: `暂不支持在线展开 ${pid} 分享目录树，可直接整链转存` };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      code: 'SHARE_INSPECT_ERROR',
      message: sanitizeDiagnosticMessage(err?.message || err || '读取分享目录树失败'),
    };
  }
}
