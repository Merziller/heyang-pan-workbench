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
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';
import { buildCredentialHint } from '../cloud/vault.mjs';
import { DEFAULT_BROWSER_UA, defaultHttpClient, readHeader, readHttpResponse, trimTrailingSlash } from '../cloud/base.mjs';
import {
  batchProbeShareLinks,
  detectNetdiskProvider,
  extractLinksFromText,
  parseShareUrlMultiDisk,
} from '../cloud/link-checker.mjs';
import { filterCompliantItems } from './compliance-filter.mjs';

export const VALID_SOURCE_TYPES = Object.freeze(['pan_relay', 'pansou_json', 'custom_json', 'local_manifest']);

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

/** 清理分享链接尾部孤立查询符号 */
function cleanShareUrl(rawUrl = '') {
  return String(rawUrl || '')
    .trim()
    .replace(/[?&]+$/, '');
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

export class SearchGateway {
  constructor({ db, vault, httpClient = null, eventBus = null } = {}) {
    this.db = db;
    this.vault = vault;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this.eventBus = eventBus;
  }

  _serializeSource(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      baseUrl: row.base_url,
      hasApiKey: Boolean(row.api_key_enc),
      apiKeyHint: row.api_key_hint || '',
      headers: safeJsonParse(row.headers_json, {}),
      mapping: safeJsonParse(row.mapping_json, {}),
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
    const name = String(input.name || `${type} 搜索源`).trim();
    const baseUrl = String(input.baseUrl || input.base_url || '').trim();
    if (!baseUrl) {
      throw new Error('搜索源地址 (baseUrl) 或本地清单路径不能为空');
    }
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
        JSON.stringify(input.headers || {}),
        JSON.stringify(input.mapping || {}),
        input.enabled === false ? 0 : 1,
        Number(input.priority ?? 10),
        Math.max(1000, Number(input.timeoutMs ?? input.timeout_ms ?? 12000)),
        ts,
        ts
      );

    this.db.logAudit({ actor: 'user', action: 'source.create', target: id, detail: { name, type } });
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
        patch.baseUrl !== undefined ? String(patch.baseUrl).trim() : row.base_url,
        apiKeyEnc,
        apiKeyHint,
        patch.headers !== undefined ? JSON.stringify(patch.headers || {}) : row.headers_json,
        patch.mapping !== undefined ? JSON.stringify(patch.mapping || {}) : row.mapping_json,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled,
        patch.priority !== undefined ? Number(patch.priority) : row.priority,
        patch.timeoutMs !== undefined ? Math.max(1000, Number(patch.timeoutMs)) : row.timeout_ms,
        nowIso(),
        id
      );

    return this._serializeSource(this.getSourceRow(id));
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

  async _queryOneSource(row, keyword) {
    const started = Date.now();
    try {
      let hits = [];
      if (row.type === 'pan_relay') hits = await this._queryPanRelay(row, keyword);
      else if (row.type === 'pansou_json') hits = await this._queryPanSouJson(row, keyword);
      else if (row.type === 'custom_json') hits = await this._queryCustomJson(row, keyword);
      else if (row.type === 'local_manifest') hits = await this._queryLocalManifest(row, keyword);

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

  async testSource(id, { keyword = 'Python' } = {}) {
    const row = this.getSourceRow(id);
    if (!row) return { ok: false, message: '搜索源不存在' };
    const res = await this._queryOneSource(row, keyword);
    return {
      ok: res.ok,
      source: this._serializeSource(this.getSourceRow(id)),
      sampleCount: res.count,
      latencyMs: res.latencyMs,
      error: res.error || '',
    };
  }

  /** 多源并发聚合搜索 + 合规守门 + 去重 + 可选并发测活 */
  async search({
    query = '',
    category = 'all',
    providers = [],
    sourceIds = [],
    checkLinks = false,
    limit = 60,
  } = {}) {
    const keyword = String(query || '').trim();
    if (!keyword) {
      return { ok: true, query: '', items: [], filteredOutCount: 0, sourceStats: [], message: '请输入搜索关键词' };
    }

    const complianceCfg = this.db.getPreference('complianceFilter');
    // 查询词本身也做商用合规校验
    const queryFiltered = filterCompliantItems([{ title: keyword }], complianceCfg);
    if (queryFiltered.filteredOutCount > 0) {
      return {
        ok: true,
        query: keyword,
        items: [],
        filteredOutCount: 1,
        filteredReasons: queryFiltered.filteredReasons,
        sourceStats: [],
        blockedByCompliance: true,
        message: '搜索关键词触发商用合规过滤规则，已拦截',
      };
    }

    let sourceRows = this.db.db
      .prepare('SELECT * FROM search_sources WHERE enabled = 1 ORDER BY priority ASC, created_at ASC')
      .all();
    if (Array.isArray(sourceIds) && sourceIds.length > 0) {
      const allow = new Set(sourceIds);
      sourceRows = sourceRows.filter((r) => allow.has(r.id));
    }

    if (sourceRows.length === 0) {
      return {
        ok: true,
        query: keyword,
        items: [],
        filteredOutCount: 0,
        sourceStats: [],
        message: '尚未配置或启用任何搜索源，请在「搜索源设置」添加 Pan-Relay、PanSou、自定义 JSON 或本地清单源',
      };
    }

    const settled = await Promise.all(sourceRows.map((row) => this._queryOneSource(row, keyword)));
    const rawHits = [];
    const sourceStats = [];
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

    // URL 规范化去重
    const dedupMap = new Map();
    for (const hit of rawHits) {
      const key = buildDedupKey(hit.shareUrl);
      if (!dedupMap.has(key)) dedupMap.set(key, hit);
    }
    let items = [...dedupMap.values()];

    // 商用合规过滤
    const compliant = filterCompliantItems(items, complianceCfg);
    items = compliant.items.map(stripInternalHitFields);

    // 优先展示真实主流网盘结果，磁力/未知类型排在后面（保持原始相对顺序）
    const netdiskItems = [];
    const otherItems = [];
    for (const it of items) {
      if (isPriorityNetdiskProvider(it.provider)) netdiskItems.push(it);
      else otherItems.push(it);
    }
    items = [...netdiskItems, ...otherItems];

    // 品类 & 网盘过滤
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
      items = items.filter((it) => providerSet.has(it.provider));
    }

    const totalMatched = items.length;
    items = items.slice(0, Math.max(1, Math.min(200, Number(limit || 60))));

    if (checkLinks && items.length > 0) {
      const probes = await batchProbeShareLinks(
        items.map((it) => ({ shareUrl: it.shareUrl, passcode: it.passcode })),
        { httpClient: this.httpClient, concurrency: 5 }
      );
      items = items.map((it, idx) => ({
        ...it,
        checkStatus: probes[idx]?.status || 'unknown',
        alive: probes[idx]?.alive ?? null,
        checkReason: probes[idx]?.reason || '',
      }));
    }

    if (this.eventBus) {
      this.eventBus.emit('topology.pulse', {
        type: 'search_completed',
        query: keyword,
        count: items.length,
        filteredOutCount: compliant.filteredOutCount,
      });
    }

    return {
      ok: true,
      query: keyword,
      items,
      total: items.length,
      totalMatched,
      filteredOutCount: compliant.filteredOutCount,
      filteredReasons: compliant.filteredReasons,
      sourceStats,
    };
  }
}
