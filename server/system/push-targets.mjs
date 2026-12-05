/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【外部站点 / Webhook 多目标通用推送中心 (server/system/push-targets.mjs)】
 * 1. 面向开源用户提供多目标自定义推送配置 CRUD（自定义 Webhook / 禾杨 OPC 总控台 / 自建 Pan-Relay / 飞书多维表 / 钉钉 AI 表格）；
 * 2. 所有鉴权 Token 统一走 AES-256-GCM 加密存储（绝不明文返回响应体），严格限制仅允许 http:// / https:// 协议防 SSRF；
 * 3. 100% 向下兼容旧 preferences.opc 配置：未配置 pushTargets 时自动映射为默认 heyang_opc 目标；
 * 4. 物理安全铁律：仅允许推送商业资料库 (library_items) 公开数据，严禁接触或推送任何私密隔离舱数据。
 */
import { createId, nowIso } from '../db/database.mjs';
import { buildCredentialHint } from '../cloud/vault.mjs';
import { defaultHttpClient, readHttpResponse, sanitizeDiagnosticMessage } from '../cloud/base.mjs';
import { formatShareBytesHuman } from '../cloud/link-checker.mjs';

export const PUSH_TARGET_PRESETS = Object.freeze([
  { id: 'custom_webhook', name: '自定义 Webhook JSON', description: '向任意自建站点、CMS、Automation 或 HTTP 接口推送标准 JSON 或自定义模板' },
  { id: 'heyang_pan_hub', name: '禾杨聚合搜盘站 (so.heyangai.com)', description: '输出标准聚合站 POST /api/ingest 载荷，完整透传大合集内层 subItems、别名与容量元数据' },
  { id: 'heyang_opc', name: '禾杨 OPC 总控台协议', description: '输出标准 Archive Handoff Manifest v1（兼容旧版 OPC 协同端点）' },
  { id: 'pan_relay_private', name: '自建 Pan-Relay 私有库', description: '适配通用私有转存/导航站入库 JSON 格式' },
  { id: 'feishu_bitable', name: '飞书多维表 Webhook', description: '输出飞书多维表格 / 自动化流程兼容 fields 字段结构' },
  { id: 'dingtalk_aitable', name: '钉钉 AI 表格 Webhook', description: '输出钉钉多维表 / AI 表格兼容 records 字段结构' },
]);

const VALID_PRESET_IDS = new Set(PUSH_TARGET_PRESETS.map((p) => p.id));
const VALID_METHODS = new Set(['POST', 'PUT']);
const VALID_AUTH_TYPES = new Set(['none', 'bearer', 'header']);

export function validatePushEndpointUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return { ok: false, message: '推送目标地址 (endpoint) 不能为空' };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, message: '推送目标地址不是合法的 URL（需以 http:// 或 https:// 开头）' };
  }
  const proto = String(parsed.protocol || '').toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') {
    return { ok: false, message: `安全拦截：禁止使用 ${proto} 协议，仅允许 http:// 或 https://` };
  }
  if (!parsed.hostname) {
    return { ok: false, message: '推送目标地址缺少合法主机名' };
  }
  return { ok: true, url: parsed.toString() };
}

function normalizeCustomHeaders(raw) {
  if (!raw) return {};
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const cleanKey = String(k || '').trim();
    if (!cleanKey || /^host$|^content-length$/i.test(cleanKey)) continue;
    out[cleanKey] = String(v ?? '').trim();
  }
  return out;
}

function normalizePushSubItems(item) {
  const raw = Array.isArray(item?.subItems)
    ? item.subItems
    : Array.isArray(item?.sub_items)
      ? item.sub_items
      : [];
  const out = [];
  const seen = new Set();
  for (const s of raw) {
    const clean = String(s || '').trim();
    if (!clean) continue;
    const k = clean.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(clean);
    if (out.length >= 3000) break;
  }
  return out;
}

function resolvePushSizeMeta(item) {
  const sizeBytes = Math.max(0, Number(item?.sizeBytes ?? item?.size_bytes ?? 0));
  const rawText = String(item?.sizeText ?? item?.size_text ?? '').trim();
  const sizeText = rawText || (sizeBytes > 0 ? formatShareBytesHuman(sizeBytes) : '');
  return { sizeBytes, sizeText };
}

function renderCustomBodyTemplate(templateStr, item, activeLinks) {
  const first = activeLinks[0] || {};
  const subItems = normalizePushSubItems(item);
  const aliases = Array.isArray(item.aliases) ? item.aliases : [];
  const { sizeBytes, sizeText } = resolvePushSizeMeta(item);
  const vars = {
    id: String(item.id || ''),
    title: String(item.title || ''),
    category: String(item.category || ''),
    summary: String(item.summary || ''),
    first_url: String(first.shareUrl || ''),
    passcode: String(first.passcode || ''),
    provider: String(first.provider || ''),
    links_json: JSON.stringify(activeLinks),
    tags_json: JSON.stringify(Array.isArray(item.tags) ? item.tags : []),
    aliases_json: JSON.stringify(aliases),
    sub_items_json: JSON.stringify(subItems),
    size_bytes: String(sizeBytes),
    size_text: sizeText,
    collection_count: String(subItems.length),
    generated_at: nowIso(),
  };

  const escapeForJsonString = (val) =>
    JSON.stringify(String(val ?? '')).slice(1, -1);

  const trimmed = String(templateStr || '').trim();
  const rendered = trimmed.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
    if (!(key in vars)) return match;
    if (key.endsWith('_json')) return vars[key];
    return escapeForJsonString(vars[key]);
  });

  try {
    return { body: JSON.stringify(JSON.parse(rendered)), contentType: 'application/json; charset=utf-8' };
  } catch {
    const plainRendered = trimmed.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) =>
      key in vars ? vars[key] : match
    );
    return { body: plainRendered, contentType: 'application/json; charset=utf-8' };
  }
}

export function buildPushPayloadForPreset(preset, item, { bodyTemplate = '' } = {}) {
  const activeLinks = (Array.isArray(item.links) ? item.links : [])
    .filter((l) => l.status !== 'dead' && !l.isVoid)
    .map((l) => ({
      provider: l.provider,
      shareUrl: l.shareUrl,
      passcode: l.passcode || '',
      status: l.status || 'alive',
    }));

  if (String(bodyTemplate || '').trim()) {
    return renderCustomBodyTemplate(bodyTemplate, item, activeLinks);
  }

  const first = activeLinks[0] || {};
  const generatedAt = nowIso();
  const pid = VALID_PRESET_IDS.has(preset) ? preset : 'custom_webhook';
  const subItems = normalizePushSubItems(item);
  const aliases = Array.isArray(item.aliases) ? item.aliases : [];
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const { sizeBytes, sizeText } = resolvePushSizeMeta(item);
  const collectionCount = subItems.length;

  if (pid === 'heyang_pan_hub') {
    const payload = {
      schema: 'heyang-pan-hub-ingest/v1',
      source: 'heyang-pan-workbench',
      generatedAt,
      id: item.id,
      title: item.title,
      aliases,
      subItems,
      collectionCount,
      sizeBytes,
      sizeText,
      fileCount: Number(item.fileCount || 0),
      category: item.category || '',
      tags,
      summary: item.summary || '',
      links: activeLinks,
      item: {
        id: item.id,
        title: item.title,
        aliases,
        subItems,
        collectionCount,
        sizeBytes,
        sizeText,
        fileCount: Number(item.fileCount || 0),
        category: item.category || '',
        tags,
        summary: item.summary || '',
        links: activeLinks,
      },
    };
    return { body: JSON.stringify(payload), contentType: 'application/json; charset=utf-8', payload };
  }

  if (pid === 'heyang_opc') {
    const manifest = {
      schema: 'heyang-opc-archive-handoff/v1',
      manifestVersion: '1.0',
      generatedAt,
      producer: 'heyang-pan-workbench@1.0.0',
      visibility: 'commercial_public',
      item: {
        id: item.id,
        title: item.title,
        aliases,
        subItems,
        collectionCount,
        category: item.category || '',
        tags,
        summary: item.summary || '',
        sizeBytes,
        sizeText,
        fileCount: Number(item.fileCount || 0),
        googleBackupStatus: item.googleBackupStatus || 'none',
        links: activeLinks,
      },
    };
    return { body: JSON.stringify(manifest), contentType: 'application/json; charset=utf-8', payload: manifest };
  }

  if (pid === 'pan_relay_private') {
    const payload = {
      source: 'heyang-pan-workbench',
      generatedAt,
      id: item.id,
      title: item.title,
      aliases,
      subItems,
      collectionCount,
      sizeBytes,
      sizeText,
      category: item.category || '',
      tags,
      summary: item.summary || '',
      provider: first.provider || '',
      url: first.shareUrl || '',
      passcode: first.passcode || '',
      links: activeLinks,
    };
    return { body: JSON.stringify(payload), contentType: 'application/json; charset=utf-8', payload };
  }

  if (pid === 'feishu_bitable') {
    const payload = {
      fields: {
        标题: item.title,
        分类: item.category || '',
        主链接: first.shareUrl || '',
        提取码: first.passcode || '',
        网盘列表: activeLinks.map((l) => `${l.provider}: ${l.shareUrl}${l.passcode ? ` (${l.passcode})` : ''}`).join('\n'),
        标签: tags.join(', '),
        合集容量: sizeText,
        内层作品数: collectionCount,
        内层作品清单: subItems.slice(0, 50).join('\n'),
        冷备状态: item.googleBackupStatus || 'none',
        更新时间: generatedAt,
      },
    };
    return { body: JSON.stringify(payload), contentType: 'application/json; charset=utf-8', payload };
  }

  if (pid === 'dingtalk_aitable') {
    const payload = {
      records: [
        {
          fields: {
            标题: item.title,
            分类: item.category || '',
            主链接: first.shareUrl || '',
            提取码: first.passcode || '',
            全部链接: activeLinks.map((l) => `${l.provider}: ${l.shareUrl}${l.passcode ? ` (${l.passcode})` : ''}`).join('\n'),
            标签: tags.join(', '),
            合集容量: sizeText,
            内层作品数: collectionCount,
            内层作品清单: subItems.slice(0, 50).join('\n'),
            冷备状态: item.googleBackupStatus || 'none',
            更新时间: generatedAt,
          },
        },
      ],
    };
    return { body: JSON.stringify(payload), contentType: 'application/json; charset=utf-8', payload };
  }

  // custom_webhook 默认标准开放 JSON（顶层与 item 双向透传 subItems / aliases / sizeBytes / sizeText / collectionCount，无缝兼容聚合站 POST /api/ingest）
  const payload = {
    event: 'heyang.library.push',
    schema: 'heyang-library-webhook/v1',
    generatedAt,
    producer: 'heyang-pan-workbench@1.0.0',
    visibility: 'commercial_public',
    title: item.title,
    category: item.category || '',
    summary: item.summary || '',
    aliases,
    subItems,
    collectionCount,
    sizeBytes,
    sizeText,
    item: {
      id: item.id,
      title: item.title,
      aliases,
      subItems,
      collectionCount,
      category: item.category || '',
      summary: item.summary || '',
      sizeBytes,
      sizeText,
      fileCount: Number(item.fileCount || 0),
    },
    links: activeLinks,
    tags,
    googleBackup: {
      status: item.googleBackupStatus || 'none',
      path: item.googleBackupPath || '',
    },
  };
  return { body: JSON.stringify(payload), contentType: 'application/json; charset=utf-8', payload };
}

export class PushTargetsManager {
  constructor({ db, vault, library, eventBus = null, httpClient = null } = {}) {
    this.db = db;
    this.vault = vault;
    this.library = library;
    this.eventBus = eventBus;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
  }

  _readRawTargets() {
    const stored = this.db.getPreference('pushTargets');
    if (Array.isArray(stored) && stored.length > 0) {
      return { list: stored, fromLegacyOpc: false };
    }
    // 向下兼容旧版 preferences.opc：若已配置旧 OPC 端点且尚未建立 pushTargets，自动映射为一条默认目标
    const opc = this.db.getPreference('opc') || {};
    const opcEndpoint = String(opc.endpoint || '').trim();
    if (opc.enabled && opcEndpoint) {
      return {
        list: [
          {
            id: 'legacy_opc_default',
            name: '禾杨 OPC 总控台（兼容旧配置）',
            preset: 'heyang_opc',
            endpoint: opcEndpoint,
            method: 'POST',
            authType: opc.tokenEnc ? 'bearer' : 'none',
            authHeaderName: 'Authorization',
            tokenEnc: opc.tokenEnc || '',
            tokenHint: opc.tokenHint || '',
            customHeaders: {},
            bodyTemplate: '',
            isDefault: true,
            enabled: true,
            legacyOpc: true,
            createdAt: nowIso(),
            updatedAt: nowIso(),
          },
        ],
        fromLegacyOpc: true,
      };
    }
    return { list: [], fromLegacyOpc: false };
  }

  _saveRawTargets(list) {
    const normalized = Array.isArray(list) ? list.filter((t) => t && !t.legacyOpc) : [];
    // 确保最多只有一个 isDefault
    let defaultSeen = false;
    for (const t of normalized) {
      if (t.isDefault && !defaultSeen) {
        defaultSeen = true;
      } else if (t.isDefault) {
        t.isDefault = false;
      }
    }
    if (!defaultSeen && normalized.length > 0) {
      const firstEnabled = normalized.find((t) => t.enabled !== false) || normalized[0];
      firstEnabled.isDefault = true;
    }
    this.db.setPreference('pushTargets', normalized);
    return normalized;
  }

  _serialize(raw) {
    if (!raw) return null;
    return {
      id: raw.id,
      name: String(raw.name || ''),
      preset: VALID_PRESET_IDS.has(raw.preset) ? raw.preset : 'custom_webhook',
      endpoint: String(raw.endpoint || ''),
      method: VALID_METHODS.has(String(raw.method || 'POST').toUpperCase()) ? String(raw.method || 'POST').toUpperCase() : 'POST',
      authType: VALID_AUTH_TYPES.has(raw.authType) ? raw.authType : 'none',
      authHeaderName: String(raw.authHeaderName || (raw.authType === 'header' ? 'X-Api-Key' : 'Authorization')),
      hasToken: Boolean(raw.tokenEnc),
      tokenHint: String(raw.tokenHint || ''),
      customHeaders: normalizeCustomHeaders(raw.customHeaders),
      bodyTemplate: String(raw.bodyTemplate || ''),
      isDefault: Boolean(raw.isDefault),
      enabled: raw.enabled !== false,
      legacyOpc: Boolean(raw.legacyOpc),
      createdAt: raw.createdAt || null,
      updatedAt: raw.updatedAt || null,
      lastTestAt: raw.lastTestAt || null,
      lastTestOk: raw.lastTestOk ?? null,
      lastPushAt: raw.lastPushAt || null,
    };
  }

  listTargets() {
    const { list } = this._readRawTargets();
    return list.map((t) => this._serialize(t));
  }

  getTargetRaw(id) {
    const tid = String(id || '').trim();
    if (!tid) return null;
    const { list } = this._readRawTargets();
    return list.find((t) => t.id === tid) || null;
  }

  createTarget(input = {}) {
    const name = String(input.name || '').trim();
    if (!name) return { ok: false, status: 400, code: 'NAME_REQUIRED', message: '推送目标名称不能为空' };
    const urlCheck = validatePushEndpointUrl(input.endpoint);
    if (!urlCheck.ok) return { ok: false, status: 400, code: 'INVALID_ENDPOINT', message: urlCheck.message };

    const preset = VALID_PRESET_IDS.has(input.preset) ? input.preset : 'custom_webhook';
    const method = VALID_METHODS.has(String(input.method || 'POST').toUpperCase())
      ? String(input.method || 'POST').toUpperCase()
      : 'POST';
    const authType = VALID_AUTH_TYPES.has(input.authType) ? input.authType : 'none';
    const authHeaderName = String(input.authHeaderName || (authType === 'header' ? 'X-Api-Key' : 'Authorization')).trim();
    const rawToken = String(input.token || '').trim();
    const tokenEnc = rawToken ? this.vault.encrypt(rawToken) : '';
    const tokenHint = rawToken ? buildCredentialHint(rawToken) : '';

    const stored = Array.isArray(this.db.getPreference('pushTargets')) ? [...this.db.getPreference('pushTargets')] : [];
    const ts = nowIso();
    const isDefault = input.isDefault !== undefined ? Boolean(input.isDefault) : stored.length === 0;
    if (isDefault) {
      for (const existing of stored) existing.isDefault = false;
    }

    const record = {
      id: createId('psh'),
      name,
      preset,
      endpoint: urlCheck.url,
      method,
      authType,
      authHeaderName,
      tokenEnc,
      tokenHint,
      customHeaders: normalizeCustomHeaders(input.customHeaders),
      bodyTemplate: String(input.bodyTemplate || ''),
      isDefault,
      enabled: input.enabled !== false,
      createdAt: ts,
      updatedAt: ts,
      lastTestAt: null,
      lastTestOk: null,
      lastPushAt: null,
    };

    stored.push(record);
    this._saveRawTargets(stored);
    this.db.logAudit({ actor: 'user', action: 'push_target.create', target: record.id, detail: { name, preset } });
    return { ok: true, target: this._serialize(record) };
  }

  updateTarget(id, patch = {}) {
    const tid = String(id || '').trim();
    const stored = Array.isArray(this.db.getPreference('pushTargets')) ? [...this.db.getPreference('pushTargets')] : [];
    const idx = stored.findIndex((t) => t.id === tid);
    if (idx === -1) {
      return { ok: false, status: 404, code: 'TARGET_NOT_FOUND', message: '推送目标不存在' };
    }

    const cur = { ...stored[idx] };
    if (patch.name !== undefined) {
      const nextName = String(patch.name || '').trim();
      if (!nextName) return { ok: false, status: 400, code: 'NAME_REQUIRED', message: '推送目标名称不能为空' };
      cur.name = nextName;
    }
    if (patch.endpoint !== undefined) {
      const urlCheck = validatePushEndpointUrl(patch.endpoint);
      if (!urlCheck.ok) return { ok: false, status: 400, code: 'INVALID_ENDPOINT', message: urlCheck.message };
      cur.endpoint = urlCheck.url;
    }
    if (patch.preset !== undefined && VALID_PRESET_IDS.has(patch.preset)) cur.preset = patch.preset;
    if (patch.method !== undefined && VALID_METHODS.has(String(patch.method).toUpperCase())) cur.method = String(patch.method).toUpperCase();
    if (patch.authType !== undefined && VALID_AUTH_TYPES.has(patch.authType)) cur.authType = patch.authType;
    if (patch.authHeaderName !== undefined) cur.authHeaderName = String(patch.authHeaderName || '').trim() || 'Authorization';
    if (patch.customHeaders !== undefined) cur.customHeaders = normalizeCustomHeaders(patch.customHeaders);
    if (patch.bodyTemplate !== undefined) cur.bodyTemplate = String(patch.bodyTemplate || '');
    if (patch.enabled !== undefined) cur.enabled = Boolean(patch.enabled);

    if (patch.clearToken === true) {
      cur.tokenEnc = '';
      cur.tokenHint = '';
    } else if (typeof patch.token === 'string' && patch.token.trim()) {
      const cleanTok = patch.token.trim();
      cur.tokenEnc = this.vault.encrypt(cleanTok);
      cur.tokenHint = buildCredentialHint(cleanTok);
    }

    if (patch.isDefault === true) {
      for (const item of stored) item.isDefault = false;
      cur.isDefault = true;
    } else if (patch.isDefault === false) {
      cur.isDefault = false;
    }

    cur.updatedAt = nowIso();
    stored[idx] = cur;
    this._saveRawTargets(stored);
    this.db.logAudit({ actor: 'user', action: 'push_target.update', target: tid, detail: { name: cur.name, preset: cur.preset } });
    return { ok: true, target: this._serialize(cur) };
  }

  deleteTarget(id) {
    const tid = String(id || '').trim();
    const stored = Array.isArray(this.db.getPreference('pushTargets')) ? [...this.db.getPreference('pushTargets')] : [];
    const next = stored.filter((t) => t.id !== tid);
    if (next.length === stored.length) {
      return { ok: false, status: 404, code: 'TARGET_NOT_FOUND', message: '推送目标不存在' };
    }
    this._saveRawTargets(next);
    this.db.logAudit({ actor: 'user', action: 'push_target.delete', target: tid });
    return { ok: true, deletedId: tid };
  }

  _buildRequestHeaders(rawTarget, contentType = 'application/json; charset=utf-8') {
    const headers = {
      'Content-Type': contentType,
      'User-Agent': 'Heyang-Pan-Workbench/1.0',
      ...normalizeCustomHeaders(rawTarget.customHeaders),
    };
    if (rawTarget.authType !== 'none' && rawTarget.tokenEnc) {
      let plain = '';
      try {
        plain = String(this.vault.decrypt(rawTarget.tokenEnc) || '').trim();
      } catch {
        plain = '';
      }
      if (plain) {
        if (rawTarget.authType === 'bearer') {
          headers.Authorization = /^Bearer\s+/i.test(plain) ? plain : `Bearer ${plain}`;
        } else if (rawTarget.authType === 'header') {
          const hName = String(rawTarget.authHeaderName || 'X-Api-Key').trim() || 'X-Api-Key';
          headers[hName] = plain;
        }
      }
    }
    return headers;
  }

  async testTarget(id) {
    const raw = this.getTargetRaw(id);
    if (!raw) return { ok: false, status: 404, code: 'TARGET_NOT_FOUND', message: '推送目标不存在' };
    const urlCheck = validatePushEndpointUrl(raw.endpoint);
    if (!urlCheck.ok) return { ok: false, status: 400, code: 'INVALID_ENDPOINT', message: urlCheck.message };

    const sampleItem = {
      id: 'test_ping_item',
      title: '禾杨云盘工坊连通性测试',
      aliases: [],
      category: '连通测试',
      tags: ['ping'],
      summary: '来自禾杨云盘工坊外部推送中心的真实连通测试请求',
      sizeBytes: 0,
      fileCount: 1,
      googleBackupStatus: 'none',
      googleBackupPath: '',
      links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/heyang_test_ping', passcode: '', status: 'alive' }],
    };

    const built = buildPushPayloadForPreset(raw.preset, sampleItem, { bodyTemplate: raw.bodyTemplate });
    const headers = this._buildRequestHeaders(raw, built.contentType);
    headers['X-Heyang-Event'] = 'heyang.push_target.test';

    const startedAt = Date.now();
    try {
      const resp = await this.httpClient(urlCheck.url, {
        method: raw.method || 'POST',
        headers,
        body: built.body,
        timeoutMs: 12000,
      });
      const parsed = await readHttpResponse(resp);
      const latencyMs = Date.now() - startedAt;
      const ok = Boolean(parsed.ok);

      if (!raw.legacyOpc) {
        const stored = Array.isArray(this.db.getPreference('pushTargets')) ? [...this.db.getPreference('pushTargets')] : [];
        const idx = stored.findIndex((t) => t.id === raw.id);
        if (idx >= 0) {
          stored[idx] = { ...stored[idx], lastTestAt: nowIso(), lastTestOk: ok };
          this._saveRawTargets(stored);
        }
      }

      this.db.logAudit({ actor: 'user', action: 'push_target.test', target: raw.id, detail: { ok, httpStatus: parsed.status, latencyMs } });
      return {
        ok,
        targetId: raw.id,
        name: raw.name,
        httpStatus: parsed.status,
        latencyMs,
        responsePreview: sanitizeDiagnosticMessage(parsed.text || '').slice(0, 240),
        message: ok
          ? `连通成功（HTTP ${parsed.status}，耗时 ${latencyMs}ms）`
          : `目标接口返回异常 HTTP ${parsed.status}：${sanitizeDiagnosticMessage(parsed.text || '').slice(0, 120)}`,
      };
    } catch (err) {
      return {
        ok: false,
        targetId: raw.id,
        name: raw.name,
        httpStatus: 0,
        latencyMs: Date.now() - startedAt,
        message: `连接失败：${sanitizeDiagnosticMessage(err?.message || err)}`,
      };
    }
  }

  _resolveSelectedTargets({ targetId = '', targetIds = [] } = {}) {
    const { list } = this._readRawTargets();
    const enabledList = list.filter((t) => t.enabled !== false);
    const wantedIds = [];
    if (Array.isArray(targetIds)) {
      for (const id of targetIds) {
        const s = String(id || '').trim();
        if (s && !wantedIds.includes(s)) wantedIds.push(s);
      }
    }
    if (targetId) {
      const s = String(targetId).trim();
      if (s && !wantedIds.includes(s)) wantedIds.push(s);
    }

    if (wantedIds.length > 0) {
      return wantedIds.map((id) => list.find((t) => t.id === id)).filter(Boolean);
    }
    const def = enabledList.find((t) => t.isDefault) || enabledList[0];
    return def ? [def] : [];
  }

  /** 将商业资料库单条记录推送到一个或多个外部目标（绝不触碰私密隔离舱） */
  async pushLibraryItem(itemId, { targetId = '', targetIds = [] } = {}) {
    const item = this.library.getItem(itemId);
    if (!item) return { ok: false, status: 404, code: 'ITEM_NOT_FOUND', message: '资料不存在' };

    const selected = this._resolveSelectedTargets({ targetId, targetIds });
    if (selected.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NO_PUSH_TARGET_CONFIGURED',
        message: '尚未配置可用的外部推送目标，请前往「号池节点 · 外部推送中心」添加站点或 Webhook 后重试',
      };
    }

    const deliveries = [];
    for (const target of selected) {
      const urlCheck = validatePushEndpointUrl(target.endpoint);
      if (!urlCheck.ok) {
        deliveries.push({
          targetId: target.id,
          targetName: target.name,
          preset: target.preset,
          ok: false,
          code: 'INVALID_ENDPOINT',
          message: urlCheck.message,
        });
        continue;
      }

      const built = buildPushPayloadForPreset(target.preset, item, { bodyTemplate: target.bodyTemplate });
      const headers = this._buildRequestHeaders(target, built.contentType);
      headers['X-Heyang-Event'] = 'heyang.library.push';

      try {
        const resp = await this.httpClient(urlCheck.url, {
          method: target.method || 'POST',
          headers,
          body: built.body,
          timeoutMs: 15000,
        });
        const parsed = await readHttpResponse(resp);
        deliveries.push({
          targetId: target.id,
          targetName: target.name,
          preset: target.preset,
          ok: Boolean(parsed.ok),
          httpStatus: parsed.status,
          response: parsed.json ?? sanitizeDiagnosticMessage(parsed.text || '').slice(0, 200),
          message: parsed.ok
            ? `已推送至「${target.name}」(HTTP ${parsed.status})`
            : `推送至「${target.name}」失败 HTTP ${parsed.status}`,
        });
      } catch (err) {
        deliveries.push({
          targetId: target.id,
          targetName: target.name,
          preset: target.preset,
          ok: false,
          httpStatus: 0,
          message: `推送至「${target.name}」网络异常：${sanitizeDiagnosticMessage(err?.message || err)}`,
        });
      }
    }

    const succeeded = deliveries.filter((d) => d.ok);
    const ok = succeeded.length > 0;
    const partial = ok && succeeded.length < deliveries.length;
    const ts = nowIso();

    if (ok) {
      const nextStatus = partial ? 'partial' : 'pushed';
      this.db.db
        .prepare('UPDATE library_items SET opc_handoff_status = ?, opc_handoff_at = ?, updated_at = ? WHERE id = ?')
        .run(nextStatus, ts, ts, item.id);

      const stored = Array.isArray(this.db.getPreference('pushTargets')) ? [...this.db.getPreference('pushTargets')] : [];
      let touched = false;
      for (const s of succeeded) {
        const idx = stored.findIndex((t) => t.id === s.targetId);
        if (idx >= 0) {
          stored[idx] = { ...stored[idx], lastPushAt: ts };
          touched = true;
        }
      }
      if (touched) this._saveRawTargets(stored);

      this.db.logAudit({
        actor: 'user',
        action: 'library.push_external',
        target: item.id,
        detail: {
          targets: deliveries.map((d) => ({ id: d.targetId, name: d.targetName, ok: d.ok, httpStatus: d.httpStatus })),
        },
      });
      if (this.eventBus) {
        this.eventBus.emit('library.update', { action: 'pushed', itemId: item.id, targets: succeeded.map((s) => s.targetName) });
      }
    }

    return {
      ok,
      partial,
      pushed: ok,
      itemId: item.id,
      succeededCount: succeeded.length,
      failedCount: deliveries.length - succeeded.length,
      deliveries,
      message: ok
        ? partial
          ? `部分推送成功（${succeeded.length}/${deliveries.length}）：${deliveries.map((d) => d.message).join('；')}`
          : `已成功推送至 ${succeeded.map((s) => `「${s.targetName}」`).join('、')}`
        : deliveries.map((d) => d.message).join('；') || '推送外部站点失败',
      item: this.library.getItem(item.id),
    };
  }

  /** 批量推送多条商业资料到指定外部目标 */
  async batchPushLibraryItems({ itemIds = [], targetId = '', targetIds = [] } = {}) {
    const ids = (Array.isArray(itemIds) ? itemIds : []).map((x) => String(x || '').trim()).filter(Boolean);
    if (ids.length === 0) {
      return { ok: false, status: 400, code: 'EMPTY_SELECTION', message: '请先选择至少一条要推送的资料' };
    }
    const selected = this._resolveSelectedTargets({ targetId, targetIds });
    if (selected.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NO_PUSH_TARGET_CONFIGURED',
        message: '尚未配置可用的外部推送目标，请前往「号池节点 · 外部推送中心」添加站点或 Webhook 后重试',
      };
    }

    const results = [];
    for (const id of ids) {
      const r = await this.pushLibraryItem(id, { targetIds: selected.map((t) => t.id) });
      results.push({ itemId: id, ...r });
    }
    const succeeded = results.filter((r) => r.ok).length;
    const partial = succeeded > 0 && (succeeded < results.length || results.some((r) => r.partial));
    return {
      ok: succeeded > 0,
      partial,
      total: ids.length,
      succeeded,
      failed: ids.length - succeeded,
      results,
      message:
        succeeded > 0
          ? partial
            ? `批量推送部分成功：${succeeded}/${ids.length} 条已推达外部站点`
            : `批量推送完成：${succeeded}/${ids.length} 条已全部推达外部站点`
          : results[0]?.message || '批量推送外部站点失败',
    };
  }
}
