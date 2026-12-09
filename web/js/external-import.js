/**
 * 禾杨云盘工坊 · 外部网盘链接批量解析器 (web/js/external-import.js)
 * 支持 JSON（intel-bureau-netdisk-manifest/v1 / heyang-syncpan-library/v1 / 通用数组）、CSV、TXT 混排文本；
 * 严保 Base62 path/query 大小写与移动云盘 #/ SPA 路由，清晰标注 6 核心盘可转存换链 vs 扩展盘仅测活。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { PANS, apiPanId, guessPanFromUrl, isCoreRelayPan, panId, sanitizeText } from './domain.js';

const KNOWN_PAN_IDS = new Set(PANS.map((p) => p.id));
const CORE_CSV_HEADERS = new Set(['title', 'name', 'url', 'share_url', 'shareurl', '标题', '链接', '链接地址']);
const STRIP_DEDUPE_PARAMS = new Set([
  'pwd', 'passcode', 'password', 'code', 'extract', 'share_pwd', 'pass_code', 'passwd',
  'entry', 'from', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
]);

function normalizeStrList(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map((x) => sanitizeText(x, 80)).filter(Boolean))];
  if (typeof raw === 'string' && raw.trim()) {
    return [...new Set(raw.split(/[,，;|\n]+/).map((x) => sanitizeText(x, 80)).filter(Boolean))];
  }
  return [];
}

/** 清理分享链接尾部标点与非路由伪 hash，保留移动云盘等合法 #/ SPA 路由 */
export function sanitizeExternalShareUrl(rawUrl = '') {
  let u = String(rawUrl || '')
    .trim()
    .replace(/[.,;!?)\]}]+$/, '');
  const hashIdx = u.indexOf('#');
  if (hashIdx >= 0) {
    const hashPart = u.slice(hashIdx);
    if (!/^#\//.test(hashPart)) {
      u = u.slice(0, hashIdx);
    } else {
      u = u.slice(0, hashIdx) + hashPart.replace(/#(?:提取码|密码|访问码|提取密码|口令|pwd|code)\s*[:：=]?\s*[A-Za-z0-9]{4,8}.*$/i, '');
    }
  }
  return u.replace(/[?&]+$/, '');
}

/** 规范化网盘分享 URL（仅小写 scheme/host，严保 Base62 大小写敏感与 #/ SPA 路由） */
export function canonicalizeExternalShareUrl(rawUrl = '', { stripPasscodeParams = false } = {}) {
  const cleaned = sanitizeExternalShareUrl(rawUrl);
  if (!cleaned) return '';
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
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
        if (stripPasscodeParams && STRIP_DEDUPE_PARAMS.has(k.toLowerCase())) continue;
        entries.push([k, v]);
      }
      if (stripPasscodeParams) entries.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
      if (entries.length) {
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
          const hp = hashPart.slice(0, qIdx).replace(/\/+$/, '');
          const hsp = new URLSearchParams(hashPart.slice(qIdx + 1));
          const kept = [];
          for (const [k, v] of hsp.entries()) {
            if (STRIP_DEDUPE_PARAMS.has(k.toLowerCase())) continue;
            kept.push([k, v]);
          }
          kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
          if (kept.length) {
            const nsp = new URLSearchParams();
            for (const [k, v] of kept) nsp.append(k, v);
            hashPart = `${hp}?${nsp.toString()}`;
          } else {
            hashPart = hp;
          }
        } else {
          hashPart = hashPart.replace(/\/+$/, '');
        }
      }
    }
    return `${protocol}//${hostname}${portPart}${pathname}${searchPart}${hashPart}`;
  } catch {
    return '';
  }
}

function extractPasscodeFromUrl(rawUrl = '') {
  const s = String(rawUrl || '');
  const qm = /[?&](?:pwd|passcode|password|code|extract|share_pwd|pass_code|passwd)=([A-Za-z0-9]{4,8})/i.exec(s);
  if (qm) return qm[1];
  const hm = /#(?:提取码|密码|访问码|提取密码|口令|pwd|code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})/i.exec(s);
  return hm ? hm[1] : '';
}

function parseCsvMatrix(csvText) {
  const clean = String(csvText || '').replace(/^\uFEFF/, '');
  if (!clean.trim()) return [];
  const rows = [];
  let row = [];
  let curr = '';
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { curr += '"'; i++; }
        else inQuotes = false;
      } else curr += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(curr.trim());
      curr = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(curr.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      curr = '';
    } else {
      curr += ch;
    }
  }
  row.push(curr.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function hasStandardCsvHeader(rawText) {
  const clean = String(rawText || '').replace(/^\uFEFF/, '').trimStart();
  if (!clean) return false;
  const eol = clean.search(/\r?\n/);
  const firstLine = eol >= 0 ? clean.slice(0, eol) : clean;
  if (!firstLine.includes(',') || /https?:\/\//i.test(firstLine)) return false;
  const parsed = parseCsvMatrix(firstLine);
  if (!parsed.length) return false;
  const cols = parsed[0].map((c) => c.trim().toLowerCase());
  return cols.length >= 2 && cols.some((h) => CORE_CSV_HEADERS.has(h));
}

function parseTextRecords(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const urlRe = /https?:\/\/[^\s"'<>，。；、）】]+/gi;
  const pwdRe = /(?:提取码|密码|访问码|提取密码|口令|pwd|code)\s*[:：=]?\s*([A-Za-z0-9]{4,8})/i;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const matches = line.match(urlRe);
    if (!matches) continue;
    const context = `${line} ${lines[i + 1] || ''}`;
    const ctxPwd = pwdRe.exec(context)?.[1] || '';
    for (const rawUrl of matches) {
      const trimmed = rawUrl.replace(/[.,;!?)\]}]+$/, '');
      const prov = guessPanFromUrl(trimmed);
      if (!prov) continue;
      let title = line
        .replace(rawUrl, '')
        .replace(pwdRe, '')
        .replace(/^(?:链接|地址|下载地址|夸克|百度|迅雷|UC|阿里|移动|123|蓝奏|天翼|115|光鸭|悟空|小飞机|飞极)[:：\s-]*/i, '')
        .trim();
      if (!title && i > 0 && !/https?:\/\//i.test(lines[i - 1])) {
        title = lines[i - 1].replace(/^[\d.\-*•#\s]+/, '').trim();
      }
      out.push({
        title: title.slice(0, 140) || `外部导入_${prov}`,
        shareUrl: trimmed,
        passcode: extractPasscodeFromUrl(trimmed) || ctxPwd || '',
        provider: prov,
      });
    }
  }
  return out;
}

/**
 * 解析外部导入的 JSON / CSV / TXT 混排文本为统一外部网盘链条目
 * @param {string} rawText
 * @param {'auto'|'json'|'csv'|'text'} [format='auto']
 */
export function parseExternalLinksInput(rawText, format = 'auto') {
  const raw = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!raw) {
    return { ok: false, detectedFormat: format, manifestSchema: '', items: [], coreCount: 0, extendedCount: 0, dedupedCount: 0, error: '请先粘贴或读取包含网盘链接的内容' };
  }

  const fmt = String(format || 'auto').toLowerCase();
  let detectedFormat = fmt;
  let manifestSchema = '';
  let rawEntries = [];

  try {
    const isJson = fmt === 'json' || (fmt === 'auto' && (raw.startsWith('{') || raw.startsWith('[')));
    const isStdCsv = hasStandardCsvHeader(raw);
    const isCsv = !isJson && (fmt === 'csv' || (fmt === 'auto' && (isStdCsv || (raw.includes(',') && raw.split(/\r?\n/).length >= 2 && /https?:\/\//i.test(raw) && !raw.includes('链接：')))));

    if (isJson) {
      detectedFormat = 'json';
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.schema === 'string') {
        manifestSchema = parsed.schema.trim();
      }
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.items)
          ? parsed.items
          : Array.isArray(parsed?.records)
            ? parsed.records
            : Array.isArray(parsed?.links) && !parsed.title
              ? parsed.links
              : [parsed];
      for (const rec of list) {
        if (typeof rec === 'string') {
          rawEntries.push({ shareUrl: rec });
          continue;
        }
        if (!rec || typeof rec !== 'object') continue;
        const baseMeta = {
          ...(rec.meta && typeof rec.meta === 'object' && !Array.isArray(rec.meta) ? rec.meta : {}),
        };
        if (manifestSchema && !baseMeta.manifestSchema) baseMeta.manifestSchema = manifestSchema;
        const srcLabel = sanitizeText(rec.source || rec.sourceGroup || rec.source_group || rec.sourceName || rec.group_name || rec.groupName || rec.origin || baseMeta.source || '', 80);
        if (srcLabel && !baseMeta.source) baseMeta.source = srcLabel;
        if ((rec.sourceGroup || rec.source_group) && !baseMeta.sourceGroup) baseMeta.sourceGroup = sanitizeText(rec.sourceGroup || rec.source_group, 80);
        if (rec.id && !baseMeta.externalId) baseMeta.externalId = String(rec.id);
        if ((rec.licenseGrade || rec.license_grade) && !baseMeta.licenseGrade) baseMeta.licenseGrade = String(rec.licenseGrade || rec.license_grade);
        if ((rec.discoveredAt || rec.discovered_at) && !baseMeta.discoveredAt) baseMeta.discoveredAt = String(rec.discoveredAt || rec.discovered_at);
        if (rec.mentionCount !== undefined && !baseMeta.mentionCount) baseMeta.mentionCount = Number(rec.mentionCount || 1);
        if (Array.isArray(rec.biz_tracks) && !baseMeta.bizTracks) baseMeta.bizTracks = rec.biz_tracks;

        const common = {
          title: sanitizeText(rec.title || rec.name || rec.note || '', 180),
          category: sanitizeText(rec.category || rec.cat || '', 40),
          tags: normalizeStrList(rec.tags || rec.biz_tracks || []),
          aliases: normalizeStrList(rec.aliases || []),
          summary: sanitizeText(rec.summary || rec.description || rec.context || '', 300),
          source: srcLabel,
          meta: baseMeta,
        };
        if (Array.isArray(rec.links) && rec.links.length > 0) {
          for (const l of rec.links) {
            if (typeof l === 'string') {
              rawEntries.push({ ...common, shareUrl: l });
            } else if (l && typeof l === 'object') {
              rawEntries.push({
                ...common,
                shareUrl: l.shareUrl || l.share_url || l.url || l.link || '',
                passcode: l.passcode || l.pwd || l.password || l.extract_code || rec.passcode || rec.pwd || '',
                provider: l.provider || rec.provider || '',
              });
            }
          }
        } else {
          rawEntries.push({
            ...common,
            shareUrl: rec.shareUrl || rec.share_url || rec.url || rec.link || '',
            passcode: rec.passcode || rec.pwd || rec.password || rec.extract_code || '',
            provider: rec.provider || rec.pan || rec.cloud || '',
          });
        }
      }
    } else if (isCsv) {
      detectedFormat = 'csv';
      const matrix = parseCsvMatrix(raw);
      if (matrix.length) {
        const first = matrix[0].map((h) => h.trim().toLowerCase());
        const hasHead = first.length >= 2 && !first.some((h) => /https?:\/\//i.test(h)) && first.some((h) => CORE_CSV_HEADERS.has(h));
        const headers = hasHead ? first : ['title', 'url', 'passcode', 'category', 'aliases'];
        const start = hasHead ? 1 : 0;
        for (let i = start; i < matrix.length; i++) {
          const row = {};
          headers.forEach((h, idx) => { row[h] = matrix[i][idx] || ''; });
          const shareUrl = row.url || row.share_url || row.shareurl || row['链接地址'] || row['链接'] || '';
          if (!shareUrl) continue;
          const srcLabel = sanitizeText(row.source || row.source_group || row.sourcegroup || row.origin || row['来源群'] || row['来源'] || '', 80);
          const rowMeta = {};
          if (srcLabel) rowMeta.source = srcLabel;
          const srcGroup = sanitizeText(row.source_group || row.sourcegroup || row['来源群'] || '', 80);
          if (srcGroup) rowMeta.sourceGroup = srcGroup;
          const licGrade = sanitizeText(row.license_grade || row.licensegrade || row['开源许可'] || row['许可'] || '', 32);
          if (licGrade) rowMeta.licenseGrade = licGrade;
          const discAt = sanitizeText(row.discovered_at || row.discoveredat || row['发现时间'] || '', 40);
          if (discAt) rowMeta.discoveredAt = discAt;
          rawEntries.push({
            title: sanitizeText(row.title || row.name || row['标题'] || '', 180),
            shareUrl,
            passcode: sanitizeText(row.passcode || row.pwd || row.extract_code || row['提取码'] || '', 24),
            provider: row.provider || row['来源平台'] || row['网盘'] || row['平台'] || '',
            category: sanitizeText(row.category || row['分类'] || '', 40),
            tags: normalizeStrList(row.tags || row['标签'] || ''),
            aliases: normalizeStrList(row.aliases || row['别名'] || ''),
            summary: sanitizeText(row.summary || row.description || row.note || row['中文简介'] || row['简介'] || row['说明'] || row['备注'] || '', 300),
            source: srcLabel,
            meta: rowMeta,
          });
        }
      }
    } else {
      detectedFormat = 'text';
      rawEntries = parseTextRecords(raw);
    }
  } catch (err) {
    return {
      ok: false,
      detectedFormat,
      manifestSchema: '',
      items: [],
      coreCount: 0,
      extendedCount: 0,
      dedupedCount: 0,
      error: `解析失败：${err?.message || String(err)}`,
    };
  }

  const byKey = new Map();
  let dedupedCount = 0;

  for (const entry of rawEntries) {
    const rawUrl = String(entry.shareUrl || entry.url || '').trim();
    const url = canonicalizeExternalShareUrl(rawUrl);
    if (!url) continue;
    const guessed = guessPanFromUrl(url);
    const prov = panId(guessed || entry.provider || '');
    if (!prov || !KNOWN_PAN_IDS.has(prov)) continue;
    const dedupeKey = canonicalizeExternalShareUrl(url, { stripPasscodeParams: true }) || url;
    const passcode = sanitizeText(entry.passcode || extractPasscodeFromUrl(rawUrl) || '', 24);
    const title = sanitizeText(entry.title || '', 180) || `外部网盘资源_${prov}`;
    const tags = normalizeStrList(entry.tags || []);
    const aliases = normalizeStrList(entry.aliases || []);
    const summary = sanitizeText(entry.summary || '', 300);
    const source = sanitizeText(entry.source || entry.meta?.source || '', 80);
    const meta = {
      ...(entry.meta && typeof entry.meta === 'object' && !Array.isArray(entry.meta) ? entry.meta : {}),
      ...(source ? { source } : {}),
    };

    if (byKey.has(dedupeKey)) {
      dedupedCount += 1;
      const prev = byKey.get(dedupeKey);
      if (!prev.passcode && passcode) prev.passcode = passcode;
      if (!prev.summary && summary) prev.summary = summary;
      if (prev.title.startsWith('外部网盘资源_') && !title.startsWith('外部网盘资源_')) prev.title = title;
      prev.tags = [...new Set([...prev.tags, ...tags])];
      prev.aliases = [...new Set([...prev.aliases, ...aliases])];
      prev.meta = { ...prev.meta, ...meta };
      continue;
    }

    byKey.set(dedupeKey, {
      id: `ext_${byKey.size + 1}`,
      title,
      url,
      passcode,
      provider: prov,
      apiProvider: apiPanId(prov),
      isCore: isCoreRelayPan(prov),
      category: sanitizeText(entry.category || '', 40) || 'other',
      tags,
      aliases,
      summary,
      source,
      meta,
      status: 'unchecked',
      sizeBytes: 0,
      sizeText: '',
      fileCount: 0,
      updatedAt: '',
    });
  }

  const items = [...byKey.values()];
  const coreCount = items.filter((x) => x.isCore).length;
  const extendedCount = items.length - coreCount;

  return {
    ok: items.length > 0,
    detectedFormat,
    manifestSchema,
    items,
    coreCount,
    extendedCount,
    dedupedCount,
    error: items.length ? '' : '未识别到有效网盘分享链接，请确认内容包含受支持的网盘 URL',
  };
}
