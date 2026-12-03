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
import { DEFAULT_BROWSER_UA, defaultHttpClient, readHttpResponse, trimTrailingSlash } from '../cloud/base.mjs';
import { batchProbeShareLinks, detectNetdiskProvider, extractLinksFromText } from '../cloud/link-checker.mjs';
import { filterCompliantItems } from './compliance-filter.mjs';

export const VALID_SOURCE_TYPES = Object.freeze(['pan_relay', 'pansou_json', 'custom_json', 'local_manifest']);

const CATEGORY_RULES = [
  { id: 'ppt', re: /(ppt|pptx|演示文稿|幻灯片|汇报模板|述职)/i },
  { id: 'courseware', re: /(课件|教案|教材|讲义|网课|训练营|公开课|真题|题库|考研|考公|笔记)/i },
  { id: 'document', re: /(pdf|文档|手册|电子书|白皮书|论文|合同|规范|指南|epub|docx|excel)/i },
  { id: 'toolkit', re: /(软件|工具包|插件|脚本|源码|模板|素材|字体|笔刷|工作流|mcp|skill|comfyui|python|docker)/i },
  { id: 'video_series', re: /(视频|合集|教程视频|mp4|mkv|全集|纪录片|课程视频)/i },
  { id: 'archive', re: /(合集包|压缩包|资料库|zip|7z|归档)/i },
];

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

function normalizeSearchHit(raw, { sourceId, sourceName } = {}) {
  const shareUrl = String(raw.shareUrl || raw.share_url || raw.url || raw.link || '').trim();
  if (!shareUrl) return null;
  const provider = String(raw.provider || raw.cloud || raw.type || detectNetdiskProvider(shareUrl)).trim().toLowerCase();
  const title = String(raw.title || raw.name || raw.note || '未命名资源').trim();
  const passcode = String(raw.passcode || raw.password || raw.pwd || raw.code || '').trim();
  return {
    id: createId('hit'),
    title,
    shareUrl,
    passcode,
    provider: provider === 'unknown' ? detectNetdiskProvider(shareUrl) : provider,
    category: inferResourceCategory(title, raw.category || raw.type_name || ''),
    sizeText: String(raw.sizeText || raw.size_text || raw.size || '').trim(),
    updatedAt: String(raw.updatedAt || raw.datetime || raw.time || '').trim(),
    sourceId,
    sourceName,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    checkStatus: 'unchecked',
    alive: null,
  };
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

  _buildHeaders(row) {
    const custom = safeJsonParse(row.headers_json, {});
    const headers = {
      Accept: 'application/json, text/event-stream, text/html;q=0.8',
      'User-Agent': DEFAULT_BROWSER_UA,
      ...custom,
    };
    if (row.api_key_enc) {
      const key = this.vault.decrypt(row.api_key_enc);
      if (key && !headers.Authorization && !headers['X-API-Key']) {
        headers.Authorization = /^Bearer\s+/i.test(key) ? key : `Bearer ${key}`;
      }
    }
    return headers;
  }

  async _queryPanRelay(row, keyword) {
    const base = trimTrailingSlash(row.base_url);
    const headers = this._buildHeaders(row);
    const timeoutMs = Number(row.timeout_ms || 12000);

    // 1. 优先尝试 /api/v1/search JSON
    try {
      const url = new URL(`${base}/api/v1/search`);
      url.searchParams.set('kw', keyword);
      url.searchParams.set('q', keyword);
      const raw = await this.httpClient(url.toString(), { method: 'GET', headers, timeoutMs });
      const parsed = await readHttpResponse(raw);
      if (parsed.ok && parsed.json) {
        const list =
          parsed.json?.data?.results ||
          parsed.json?.data?.list ||
          parsed.json?.results ||
          parsed.json?.items ||
          (Array.isArray(parsed.json?.data) ? parsed.json.data : Array.isArray(parsed.json) ? parsed.json : []);
        if (Array.isArray(list)) {
          return list
            .map((item) => normalizeSearchHit(item, { sourceId: row.id, sourceName: row.name }))
            .filter(Boolean);
        }
      }
    } catch {
      // fall through to stream
    }

    // 2. 兼容 /api/v1/search/stream SSE
    try {
      const streamUrl = new URL(`${base}/api/v1/search/stream`);
      streamUrl.searchParams.set('kw', keyword);
      const raw = await this.httpClient(streamUrl.toString(), { method: 'GET', headers, timeoutMs });
      const parsed = await readHttpResponse(raw);
      if (parsed.ok && parsed.text.includes('data:')) {
        const hits = [];
        for (const line of parsed.text.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          const payload = safeJsonParse(line.slice(5).trim(), null);
          if (!payload) continue;
          const arr = Array.isArray(payload) ? payload : Array.isArray(payload.items) ? payload.items : [payload];
          for (const item of arr) {
            const h = normalizeSearchHit(item, { sourceId: row.id, sourceName: row.name });
            if (h) hits.push(h);
          }
        }
        if (hits.length > 0) return hits;
      }
    } catch {
      // fall through to form html
    }

    // 3. 网页表单回退
    const htmlUrl = new URL(base);
    htmlUrl.searchParams.set('q', keyword);
    const raw = await this.httpClient(htmlUrl.toString(), { method: 'GET', headers, timeoutMs });
    const parsed = await readHttpResponse(raw);
    if (!parsed.ok) throw new Error(`HTTP ${parsed.status}`);
    return extractLinksFromText(parsed.text).map((item) =>
      normalizeSearchHit(
        { title: item.inferredTitle || `${keyword} (${item.provider})`, shareUrl: item.shareUrl, passcode: item.passcode, provider: item.provider },
        { sourceId: row.id, sourceName: row.name }
      )
    ).filter(Boolean);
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

  async testSource(id, { keyword = 'Python 课件' } = {}) {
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

    // URL 去重
    const dedupMap = new Map();
    for (const hit of rawHits) {
      if (!dedupMap.has(hit.shareUrl)) dedupMap.set(hit.shareUrl, hit);
    }
    let items = [...dedupMap.values()];

    // 合规过滤
    const compliant = filterCompliantItems(items, complianceCfg);
    items = compliant.items;

    // 品类 & 网盘过滤
    const catFilter = String(category || 'all').trim().toLowerCase();
    if (catFilter && catFilter !== 'all') {
      items = items.filter((it) => it.category === catFilter);
    }
    const providerSet = new Set(
      (Array.isArray(providers) ? providers : []).map((p) => String(p || '').trim().toLowerCase()).filter(Boolean)
    );
    if (providerSet.size > 0) {
      items = items.filter((it) => providerSet.has(it.provider));
    }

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
      filteredOutCount: compliant.filteredOutCount,
      filteredReasons: compliant.filteredReasons,
      sourceStats,
    };
  }
}
