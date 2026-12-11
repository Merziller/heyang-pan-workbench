/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【真 AI Agent Function Calling 运行时 (server/agent/runtime.mjs)】
 * 1. 支持本机网关 Magpie http://127.0.0.1:3425/v1（自由选用挂载的任意免费号池或付费模型，严格锁模执行），
 *    同时支持切换 https://api.heyangai.com/v1 与 BYOK（API Key 经 AES-256-GCM 加密入库）；
 * 2. 自动剥离 <escape>...</escape> 伪标签与分离 <think>...</think> 推理链；
 * 3. 双模真实工具调用：优先原生 OpenAI `tools` Function Calling；上游不支持时自动优雅降级为严格 JSON ReAct 工具调度循环；
 * 4. 注册全量 38 个真实后端工具（含一键全自动变现流水线 auto_monetize_pipeline），全程通过 SSE `agent.event` 实时广播 thinking / tool_call / tool_result / answer；
 * 5. 安全硬约束：严禁注册或访问私密隔离舱 (personal-vault.db) 任何读写/外发接口、明文凭据导出或高危删文件接口。
 */
import path from 'node:path';
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';
import { buildCredentialHint } from '../cloud/vault.mjs';
import { defaultHttpClient, readHttpResponse, trimTrailingSlash } from '../cloud/base.mjs';
import {
  batchProbeShareLinks,
  detectNetdiskProvider,
  formatShareBytesHuman,
  inspectShareContents,
} from '../cloud/link-checker.mjs';
import { getProviderMeta } from '../cloud/registry.mjs';
import {
  BRIDGE_CACHE_MODES,
  MAX_BRIDGE_DISK_THRESHOLD_GB,
  MIN_BRIDGE_DISK_THRESHOLD_GB,
  normalizeBridgeConfig,
  validateBridgeTempDir,
} from '../relay/cross-disk-bridge.mjs';
import { cleanLocalAdFiles, mergeVideoSeries, scanLocalTarget } from '../media/processor.mjs';
import { PushTargetsManager } from '../system/push-targets.mjs';

/** 将搜索源严格脱敏为 Agent 可读结构（严禁回传明文 apiKey / cookie） */
function sanitizeSearchSourceForAgent(src) {
  if (!src || typeof src !== 'object') return null;
  return {
    id: String(src.id || ''),
    name: String(src.name || ''),
    type: String(src.type || ''),
    baseUrl: String(src.baseUrl || ''),
    enabled: src.enabled !== false,
    priority: Number(src.priority || 10),
    hasApiKey: Boolean(src.hasApiKey),
    hasCookie: Boolean(src.hasCookie),
    lastStatus: String(src.lastStatus || 'unknown'),
    lastLatencyMs: Number(src.lastLatencyMs || 0),
    lastError: String(src.lastError || ''),
  };
}

/** 从目录树或文件列表中提取干净的子作品名索引（剔除广告/占位符） */
function extractCleanSubItems(rawItems = [], maxCount = 30) {
  const out = [];
  const seen = new Set();
  const adRe = /(?:加微信|关注公众号|扫码进群|免责声明|广告|防失联|群二维码|更多资源|获取密码|解压密码|\.txt$|\.url$|\.html?$)/i;
  for (const it of Array.isArray(rawItems) ? rawItems : []) {
    const rawName = typeof it === 'string' ? it : String(it?.name || it?.file_name || it?.title || '');
    const clean = rawName
      .trim()
      .replace(/\.(?:mp4|mkv|avi|mov|flv|wmv|pdf|pptx?|docx?|xlsx?|zip|rar|7z|epub|mobi)$/i, '')
      .trim();
    if (!clean || clean.length < 2 || adRe.test(rawName)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxCount) break;
  }
  return out;
}

/** 将外部推送目标严格脱敏为 Agent 可读结构（严禁回传 token / apiKey / secret / customHeaders） */
function sanitizePushTargetForAgent(target) {
  if (!target || typeof target !== 'object') return null;
  let baseUrl = '';
  try {
    const parsed = new URL(String(target.endpoint || ''));
    baseUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    baseUrl = String(target.endpoint || '');
  }
  const lastStatus =
    target.lastTestOk === true
      ? 'connected'
      : target.lastTestOk === false
        ? 'error'
        : target.lastPushAt
          ? 'pushed'
          : 'untested';
  return {
    id: String(target.id || ''),
    name: String(target.name || ''),
    baseUrl,
    protocol: String(target.preset || 'custom_webhook'),
    method: String(target.method || 'POST'),
    enabled: target.enabled !== false,
    isDefault: Boolean(target.isDefault),
    hasToken: Boolean(target.hasToken),
    lastStatus,
    lastTestAt: target.lastTestAt || null,
    lastPushAt: target.lastPushAt || null,
  };
}

/** 智能解析外部推送目标（支持 targetId 精确匹配、targetName 站点名/域名模糊匹配、未传时选默认或首个启用站） */
function resolvePushTargetForAgent(targets = [], { targetId = '', targetName = '' } = {}) {
  const list = Array.isArray(targets) ? targets : [];
  const enabledList = list.filter((t) => t && t.enabled !== false);
  const cleanId = String(targetId || '').trim();
  const cleanName = String(targetName || '').trim();

  if (cleanId) {
    const hit = list.find((t) => String(t.id || '') === cleanId);
    if (!hit) return { target: null, reason: `未找到 ID 为 ${cleanId} 的外部推送站点` };
    if (hit.enabled === false) return { target: hit, disabled: true, reason: `推送站点「${hit.name}」当前已停用` };
    return { target: hit, matchedBy: 'targetId' };
  }

  if (cleanName) {
    const norm = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/[\s·•\-_—–/|.,:：()（）【】\[\]「」《》]+/g, '');
    const rawLower = cleanName.toLowerCase();
    const normKey = norm(cleanName);
    const tokens = [
      ...new Set(
        [
          ...(rawLower.match(/[a-z0-9.-]{2,}/g) || []),
          ...(normKey.match(/[\u4e00-\u9fa5]{2}/g) || []),
        ].filter(Boolean)
      ),
    ];

    const scoreCandidate = (t) => {
      const nameStr = String(t.name || '');
      const endpointStr = String(t.endpoint || '').toLowerCase();
      const normName = norm(nameStr);
      const normEndpoint = norm(endpointStr);
      let score = 0;
      if (normName && normName === normKey) score = Math.max(score, 100);
      if (normName && normKey && (normName.includes(normKey) || (normKey.length >= 2 && normKey.includes(normName)))) {
        score = Math.max(score, 88);
      }
      if (endpointStr && (endpointStr.includes(rawLower) || (normKey && normEndpoint.includes(normKey)))) {
        score = Math.max(score, 85);
      }
      if (tokens.length > 0) {
        const hay = `${nameStr.toLowerCase()} ${endpointStr} ${String(t.preset || '').toLowerCase()}`;
        let hits = 0;
        for (const tk of tokens) {
          if (hay.includes(tk)) hits++;
        }
        if (hits > 0) {
          score = Math.max(score, Math.round(40 + (hits / tokens.length) * 40));
        }
      }
      // 泛称「聚合网页 / 聚合搜盘 / 外部站 / 导航站 / 默认站」向含聚合/搜盘/默认站点加权
      if (/聚合|搜盘|网页|外部|导航|默认|站点/.test(cleanName)) {
        if (/聚合|搜盘|so\.|heyang|导航|opc/i.test(`${nameStr} ${endpointStr}`)) {
          score = Math.max(score, 65);
        } else if (t.isDefault) {
          score = Math.max(score, 55);
        }
      }
      return score;
    };

    const pickBest = (pool) => {
      let best = null;
      let bestScore = 0;
      for (const t of pool) {
        const sc = scoreCandidate(t);
        if (sc > bestScore || (sc === bestScore && sc > 0 && t.isDefault && !best?.isDefault)) {
          bestScore = sc;
          best = t;
        }
      }
      return bestScore > 0 ? best : null;
    };

    const enabledBest = pickBest(enabledList);
    if (enabledBest) return { target: enabledBest, matchedBy: 'targetName' };
    if (enabledList.length === 1 && /聚合|网页|外部|站点|搜盘|默认/.test(cleanName)) {
      return { target: enabledList[0], matchedBy: 'single_enabled_fallback' };
    }
    const anyBest = pickBest(list);
    if (anyBest && anyBest.enabled === false) {
      return { target: anyBest, disabled: true, reason: `推送站点「${anyBest.name}」当前已停用，请在外部推送中心启用后再试` };
    }
    return { target: null, reason: `未匹配到名为「${cleanName}」的外部推送站点` };
  }

  const def = enabledList.find((t) => t.isDefault) || enabledList[0] || null;
  if (!def) return { target: null, reason: '当前没有已启用的外部推送站点' };
  return { target: def, matchedBy: def.isDefault ? 'default' : 'first_enabled' };
}

/** Agent 工具到 5 大工位 (B1~B5) 与网盘节点的精准映射表，驱动顶栏三套动态画布实时同步 */
export const AGENT_TOOL_TOPOLOGY_MAP = Object.freeze({
  search_resources: { stage: 1, label: '多源搜盘聚合', providers: ['quark', 'baidu', 'uc', 'aliyun'] },
  toggle_hotfolder: { stage: 1, label: '热文件夹监听调度', providers: ['local'] },
  check_links: { stage: 2, label: '免登录链接测活', providers: ['quark', 'baidu', 'aliyun'] },
  scan_local_folder: { stage: 2, label: '本地全品类扫描', providers: ['local'] },
  list_library: { stage: 2, label: '多盘资料库检索', providers: ['quark', 'baidu'] },
  check_library_health: { stage: 2, label: '资料库全量测活巡检', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei', 'caiyun'] },
  clean_local_ads: { stage: 3, label: '广告文件安全清洗', providers: ['local'] },
  merge_video_series: { stage: 3, label: 'FFmpeg 多集视频合成', providers: ['local'] },
  cleanup_temp_space: { stage: 3, label: '号池临时区空间清理', providers: ['quark', 'baidu', 'uc', 'xunlei', 'aliyun', 'caiyun'] },
  set_local_cleanup_policy: { stage: 3, label: '本地删源腾空间策略', providers: ['local'] },
  ingest_local_upload: { stage: 4, label: '本地多盘直传分拣', providers: ['quark', 'baidu', 'google_drive'] },
  pool_overview: { stage: 4, label: '全盘号池容量巡检', providers: ['quark', 'baidu', 'uc', 'xunlei', 'aliyun', 'caiyun', 'google_drive'] },
  watch_and_cycle_folder: { stage: 4, label: '循环腾空间流水线', providers: ['local', 'quark', 'google_drive'] },
  relay_to_pool: { stage: 5, label: '智能双轨跨盘同步', providers: ['quark', 'baidu'] },
  generate_promo_copy: { stage: 5, label: '多盘推广文案生成', providers: ['quark', 'baidu'] },
  batch_rename_cloud_files: { stage: 3, label: '云端批量重命名', providers: ['quark', 'baidu', 'uc', 'aliyun'] },
  render_platform_promo: { stage: 5, label: '9大平台高定文案排版', providers: ['quark', 'baidu'] },
  send_test_notification: { stage: 5, label: '多渠道实时通知测试', providers: ['hub'] },
  export_backup_summary: { stage: 4, label: '备份快照与换机摘要', providers: ['local'] },
  configure_brand_kit: { stage: 3, label: '品牌配套件策略配置', providers: ['local'] },
  batch_attach_brand_kit: { stage: 4, label: '云端目录批量附带品牌件', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei', 'caiyun'] },
  organize_cloud_folder: { stage: 3, label: '云端智能归类整理', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei', 'caiyun', 'google_drive'] },
  move_cloud_files: { stage: 3, label: '云端文件移动归档', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei', 'caiyun', 'google_drive'] },
  list_push_targets: { stage: 5, label: '外部推送站点查询', providers: ['hub'] },
  push_to_external_site: { stage: 5, label: '外部聚合站真实推送', providers: ['hub', 'quark', 'baidu'] },
  inspect_share_tree: { stage: 2, label: '免登录钻取分享目录树', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei'] },
  manage_sources: { stage: 1, label: '聚合搜索源管理与测通', providers: ['hub'] },
  get_bridge_policy: { stage: 3, label: '智能跨盘缓存策略查询', providers: ['local', 'hub'] },
  update_bridge_policy: { stage: 3, label: '智能跨盘缓存策略更新', providers: ['local', 'hub'] },
  get_folder_sizes: { stage: 2, label: '网盘目录体积统计', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei', 'caiyun'] },
  probe_pool_accounts: { stage: 4, label: '多盘号池一键探活', providers: ['quark', 'baidu', 'uc', 'xunlei', 'aliyun', 'caiyun', 'google_drive'] },
  list_tasks: { stage: 4, label: '任务队列进度查询', providers: ['hub'] },
  retry_failed_task: { stage: 4, label: '失败网盘增量补跑', providers: ['quark', 'baidu', 'uc', 'xunlei', 'aliyun', 'caiyun'] },
  update_library_item: { stage: 2, label: '资料库元数据与索引维护', providers: ['hub'] },
  heal_library_item: { stage: 5, label: '资料库死链一键补链', providers: ['quark', 'baidu', 'uc', 'aliyun'] },
  list_cloud_files: { stage: 2, label: '在线网盘目录浏览', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei', 'caiyun', 'google_drive'] },
  share_cloud_files: { stage: 5, label: '网盘已有文件建链入库', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei', 'caiyun'] },
  auto_monetize_pipeline: { stage: 5, label: '一键全自动变现流水线', providers: ['quark', 'baidu', 'uc', 'aliyun', 'hub'] },
});

export const AGENT_PRESETS = Object.freeze({
  magpie: {
    id: 'magpie',
    label: '本机网关 Magpie (:3425)',
    baseUrl: 'http://127.0.0.1:3425/v1',
    defaultModel: '',
    requiresApiKey: false,
  },
  heyangai: {
    id: 'heyangai',
    label: '禾杨智绘官方网关 (api.heyangai.com)',
    baseUrl: 'https://api.heyangai.com/v1',
    defaultModel: '',
    requiresApiKey: true,
  },
  byok: {
    id: 'byok',
    label: '自定义 OpenAI 兼容网关 (BYOK)',
    baseUrl: '',
    defaultModel: '',
    requiresApiKey: true,
  },
});

const SILENT_TOOLS_DROP_RE =
  /(未提供|没有提供|未返回.{0,14}(?:工具|接口)|暂不可调用|无法调用|不能调用|不支持调用|没有.{0,14}(?:工具|接口|权限|能力)|无法访问.{0,14}(?:工具|接口)|工具接口未|当前环境未|可执行接口|cannot\s+call|do\s+not\s+have\s+(?:access|the\s+tool)|no\s+tool(?:s)?\s+available|tool\s+is\s+not\s+available)/i;

/** 判断当前模型标识是否属于已知纯文本号池（仅对 gptfree-pool/ 等纯文本池默认使用 ReAct，其他模型一律默认走原生 OpenAI tools） */
export function shouldPreferReactMode({ model = '' } = {}) {
  const mdl = String(model || '').trim().toLowerCase();
  if (!mdl) return false;
  if (/(?:^|\/)(?:gptfree-pool|free-pool|web-pool)(?:\/|$)/i.test(mdl)) return true;
  return false;
}

const UI_PSEUDO_TAG_RE =
  /<\/?(?:badge|cite|turn_end|tool_use|tool_call|row|col|column|grid|grid-item|box|card|title|subtitle|text|metric|stat|stack|section|divider|list|list-item|chip|tag|pill|icon|callout|alert|panel|header|footer|kv|key|value|progress|banner|group|flex|spacer|button|link|label|caption|value-text)\b[^>]*>/gi;

/** 剥离模型伪标签（如 <escape>、<badge>、<row>/<grid>/<box>/<title> 等）并分离 <think>...</think> */
export function sanitizeModelOutput(rawText) {
  let text = String(rawText || '');
  const thoughts = [];

  // 提取 <think>...</think> 与 <antThinking>...</antThinking>
  text = text.replace(/<(?:think|antThinking)>([\s\S]*?)<\/(?:think|antThinking)>/gi, (_m, inner) => {
    const clean = String(inner || '').trim();
    if (clean) thoughts.push(clean);
    return '';
  });

  // 剥离 <escape> 与 </escape> 伪标签
  text = text.replace(/<\/?escape>/gi, '');

  // 剥离模型可能吐出的类 UI / JSX 布局伪标签，保留可读正文并整理多余空行
  text = text.replace(UI_PSEUDO_TAG_RE, '');
  text = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s{2,}(?=[-*•#\d]|\*\*)/, '').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');

  return {
    content: text.trim(),
    thinking: thoughts.join('\n').trim(),
  };
}

/** 提取文本中的所有平衡 JSON 对象片段，兼容带文字夹杂的 ReAct 回复 */
function extractBalancedJsonObjects(text) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          out.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return out;
}

/** 从 ReAct 纯文本回复中解析严格 JSON 工具调用指令 */
export function parseReactToolCall(text, allowedToolNames = null) {
  const cleaned = sanitizeModelOutput(text).content;
  if (!cleaned) return null;

  const candidates = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(cleaned)) !== null) {
    candidates.push(m[1].trim());
  }
  candidates.push(...extractBalancedJsonObjects(cleaned));

  const allowSet = Array.isArray(allowedToolNames) && allowedToolNames.length > 0 ? new Set(allowedToolNames) : null;

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      const toolName = parsed?.tool || parsed?.tool_name || parsed?.action || parsed?.name;
      if (typeof toolName === 'string' && toolName.trim() && toolName !== 'final_answer') {
        const cleanName = toolName.trim();
        if (allowSet && !allowSet.has(cleanName)) continue;
        const args = parsed.arguments ?? parsed.args ?? parsed.input ?? parsed.params ?? {};
        return {
          name: cleanName,
          arguments: typeof args === 'object' && args !== null ? args : {},
        };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export class PanAgentRuntime {
  constructor({
    db,
    vault,
    pool,
    searchGateway,
    library,
    tasks,
    hotFolder,
    crossDiskBridge = null,
    fileManager = null,
    promoManager = null,
    brandKit = null,
    notifier = null,
    backupManager = null,
    pushTargets = null,
    eventBus = null,
    httpClient = null,
    ingestHandler = null,
    spaceStatsHandler = null,
    cycleFolderHandler = null,
  } = {}) {
    this.db = db;
    this.vault = vault;
    this.pool = pool;
    this.searchGateway = searchGateway;
    this.library = library;
    this.tasks = tasks;
    this.hotFolder = hotFolder;
    this.crossDiskBridge = crossDiskBridge;
    this.fileManager = fileManager;
    this.promoManager = promoManager;
    this.brandKit = brandKit;
    this.notifier = notifier;
    this.backupManager = backupManager;
    this.eventBus = eventBus;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this.pushTargets =
      pushTargets ||
      (fileManager && fileManager.pushTargets) ||
      (db && vault && library
        ? new PushTargetsManager({ db, vault, library, eventBus, httpClient: this.httpClient })
        : null);
    this.ingestHandler = ingestHandler;
    this.spaceStatsHandler = spaceStatsHandler;
    this.cycleFolderHandler = cycleFolderHandler;
    this._tools = this._buildTools();
  }

  _emit(payload) {
    if (this.eventBus && typeof this.eventBus.emit === 'function') {
      this.eventBus.emit('agent.event', {
        timestamp: nowIso(),
        ...payload,
      });
    }
  }

  _emitTopologyPulse(payload) {
    if (this.eventBus && typeof this.eventBus.emit === 'function') {
      const speed = Number(payload.bytesPerSec ?? payload.speedBps ?? 0);
      this.eventBus.emit('topology.pulse', {
        timestamp: nowIso(),
        source: 'agent',
        agentActive: Boolean(payload.agentActive),
        phase: payload.phase || (payload.agentActive ? 'active' : 'idle'),
        sessionId: payload.sessionId || '',
        toolName: payload.toolName || '',
        stage: Number(payload.stage || 0),
        provider: payload.provider || (Array.isArray(payload.providers) && payload.providers[0]) || 'hub',
        fromProvider: payload.fromProvider || '',
        toProvider: payload.toProvider || '',
        providers: Array.isArray(payload.providers) ? payload.providers : [],
        label: payload.label || '',
        bytesPerSec: speed,
        speedBps: speed,
      });
    }
  }

  _resolveToolTopology(toolName, args = {}, result = null) {
    const meta = AGENT_TOOL_TOPOLOGY_MAP[toolName] || { stage: 2, label: toolName || 'AI 工具调度', providers: ['hub'] };
    const providerSet = new Set();
    let fromProvider = '';
    let toProvider = '';

    if (Array.isArray(args?.providers)) {
      for (const p of args.providers) if (p) providerSet.add(String(p).toLowerCase());
    }
    if (Array.isArray(args?.targetProviders)) {
      for (const p of args.targetProviders) if (p) providerSet.add(String(p).toLowerCase());
    }
    if (args?.coldBackupGoogle) providerSet.add('google_drive');
    if (args?.provider) providerSet.add(String(args.provider).toLowerCase());

    if (args?.shareUrl || args?.url) {
      const detected = detectNetdiskProvider(args.shareUrl || args.url);
      if (detected && detected !== 'unknown') {
        fromProvider = detected;
        providerSet.add(detected);
      }
    }
    if (Array.isArray(args?.links)) {
      for (const l of args.links) {
        const u = typeof l === 'string' ? l : l?.url || l?.shareUrl;
        const d = detectNetdiskProvider(u || '');
        if (d && d !== 'unknown') providerSet.add(d);
      }
    }
    if (result && typeof result === 'object') {
      if (result.sourceProvider) fromProvider = String(result.sourceProvider).toLowerCase();
      if (Array.isArray(result.targetProviders)) {
        for (const p of result.targetProviders) if (p) providerSet.add(String(p).toLowerCase());
      }
      if (Array.isArray(result.links)) {
        for (const l of result.links) if (l?.provider) providerSet.add(String(l.provider).toLowerCase());
      }
      if (Array.isArray(result.items)) {
        for (const it of result.items.slice(0, 12)) {
          if (it?.provider) providerSet.add(String(it.provider).toLowerCase());
          if (Array.isArray(it?.providers)) it.providers.forEach((p) => providerSet.add(String(p).toLowerCase()));
        }
      }
    }

    const providers = providerSet.size > 0 ? [...providerSet] : [...meta.providers];
    if (!toProvider && providers.length > 0) {
      toProvider = providers.find((p) => p !== fromProvider) || providers[0];
    }
    return {
      stage: meta.stage,
      label: meta.label,
      providers,
      provider: toProvider || providers[0] || 'hub',
      fromProvider,
      toProvider,
    };
  }

  _buildTools() {
    return [
      {
        name: 'search_resources',
        description: '调用已配置的多源聚合搜索引擎搜索合规网盘资源，可选附带免登录测活。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词' },
            category: { type: 'string', description: '品类过滤: all|courseware|ppt|document|toolkit|video_series|archive' },
            providers: { type: 'array', items: { type: 'string' }, description: '限定网盘列表如 ["quark","baidu"]' },
            checkLinks: { type: 'boolean', description: '是否同时执行免登录链接测活' },
          },
          required: ['query'],
        },
        execute: async (args = {}) =>
          this.searchGateway.search({
            query: args.query || '',
            category: args.category || 'all',
            providers: Array.isArray(args.providers) ? args.providers : [],
            checkLinks: Boolean(args.checkLinks),
            limit: Number(args.limit || 20),
          }),
      },
      {
        name: 'check_links',
        description: '对一批多网盘分享链接执行免登录存活测活（支持夸克/百度/UC/迅雷/阿里/移动/123/蓝奏/天翼/115/光鸭/悟空）。',
        parameters: {
          type: 'object',
          properties: {
            links: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  url: { type: 'string' },
                  passcode: { type: 'string' },
                },
              },
              description: '待测活链接列表',
            },
          },
          required: ['links'],
        },
        execute: async (args = {}) => {
          const list = Array.isArray(args.links) ? args.links : args.url ? [{ url: args.url, passcode: args.passcode || '' }] : [];
          const results = await batchProbeShareLinks(list, { httpClient: this.httpClient, concurrency: 5 });
          return { ok: true, count: results.length, results };
        },
      },
      {
        name: 'relay_to_pool',
        description: '使用智能双轨引擎将指定网盘分享链同步到同盘（0流量秒转）或异构多目标网盘（流式跨盘桥接，支持夸克/百度/UC/迅雷/阿里/移动/Google Drive 冷备），自动聚合写入资料库。',
        parameters: {
          type: 'object',
          properties: {
            shareUrl: { type: 'string', description: '源网盘分享链接' },
            passcode: { type: 'string', description: '提取码（可选）' },
            title: { type: 'string', description: '资源标题' },
            targetProviders: { type: 'array', items: { type: 'string' }, description: '目标网盘列表，如 ["quark","baidu"]' },
            coldBackupGoogle: { type: 'boolean', description: '是否同时冷备至 Google Drive' },
            attachBrandKit: { type: 'boolean', description: '可选：单次显式覆盖是否附带已启用的品牌配套件' },
            saveToLibrary: { type: 'boolean', description: '换链成功后是否自动收录到多盘资料库' },
          },
          required: ['shareUrl'],
        },
        execute: async (args = {}) => {
          const shareUrl = args.shareUrl || args.url || '';
          const targets = Array.isArray(args.targetProviders) ? args.targetProviders : [];
          if (this.crossDiskBridge && (targets.length > 0 || args.coldBackupGoogle)) {
            const bridged = await this.crossDiskBridge.bridgeShareToTargets({
              shareUrl,
              passcode: args.passcode || '',
              targetProviders: targets,
              coldBackupGoogle: Boolean(args.coldBackupGoogle),
              title: args.title || '',
              cleanAds: args.cleanAds !== false,
              attachBrandKit: args.attachBrandKit,
            });
            if (bridged.ok && args.saveToLibrary) {
              const item = this.library.createItem({
                title: args.title || bridged.title || '跨盘同步资料',
                sourceType: bridged.mode === 'same_disk_relay' ? 'relay' : 'cross_disk_bridge',
                sizeBytes: bridged.sizeBytes || 0,
                fileCount: bridged.fileCount || 0,
                googleBackupStatus: bridged.googleBackupStatus || 'none',
                googleBackupPath: bridged.googleBackupPath || '',
                links: bridged.links || [],
              });
              return { ...bridged, libraryItemId: item.id };
            }
            return bridged;
          }
          const res = await this.pool.relayShareUrl({
            shareUrl,
            passcode: args.passcode || '',
            title: args.title || '',
            cleanAds: args.cleanAds !== false,
            attachBrandKit: args.attachBrandKit,
          });
          if (res.ok && args.saveToLibrary) {
            const item = this.library.createItem({
              title: args.title || res.title || '转存资料',
              sourceType: 'relay',
              links: [{ provider: res.provider, shareUrl: res.shareUrl, passcode: res.passcode, accountId: res.accountId, status: 'alive', alive: true }],
            });
            return { ...res, libraryItemId: item.id };
          }
          return res;
        },
      },
      {
        name: 'scan_local_folder',
        description: '扫描本机目录或文件，自动识别全品类分布、引流广告文件和可合并的多集视频合集。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '待扫描的本地绝对路径' },
          },
          required: ['path'],
        },
        execute: async (args = {}) => {
          const target = String(args.path || args.targetPath || '').trim();
          if (!target) return { ok: false, message: '请提供待扫描的本地目录或文件路径' };
          return { ok: true, ...scanLocalTarget(target) };
        },
      },
      {
        name: 'clean_local_ads',
        description: '清理本地目录中识别到的常见广告/免责声明/引流垃圾文件（默认移至安全回收区 .heyang_trash）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '待清洗的本地目录路径' },
            mode: { type: 'string', description: 'quarantine（推荐，移至回收区）或 delete' },
          },
          required: ['path'],
        },
        execute: async (args = {}) => {
          const target = String(args.path || args.targetPath || '').trim();
          if (!target) return { ok: false, message: '请提供待清洗目录路径' };
          return cleanLocalAdFiles({ targetPath: target, mode: args.mode || 'quarantine' });
        },
      },
      {
        name: 'ingest_local_upload',
        description: '【本地直传通道】对本地目录/文件执行全品类清洗、可选 ZIP 打包或视频合成，并创建多网盘直传/冷备任务；支持开启上传校验通过后自动删除本地源文件以循环腾空间（默认关闭）。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '本地目录或文件路径' },
            title: { type: 'string', description: '资料标题' },
            targetProviders: { type: 'array', items: { type: 'string' }, description: '目标网盘如 ["quark","baidu","google_drive"]' },
            cleanAds: { type: 'boolean', description: '上传前是否先清洗广告文件' },
            packZip: { type: 'boolean', description: '是否先打包为标准 ZIP' },
            mergeVideos: { type: 'boolean', description: '是否先合并多集视频' },
            deleteLocalAfterUpload: { type: 'boolean', description: '全部目标网盘上传校验成功后是否自动删除本地源文件腾空间（默认 false）' },
            stableSeconds: { type: 'number', description: '文件静默稳定等待秒数（默认 10 秒，防误删下载中半成品）' },
            cleanupEmptyDirs: { type: 'boolean', description: '删源后是否清理空子目录（默认 true）' },
          },
          required: ['path'],
        },
        execute: async (args = {}) => {
          if (typeof this.ingestHandler === 'function') {
            return this.ingestHandler(args);
          }
          return { ok: false, message: '本地上传管线未挂载' };
        },
      },
      {
        name: 'merge_video_series',
        description: '使用本机 PATH 自动探测到的 FFmpeg 将多集视频无损 (+faststart) 合并或兼容转码为一个完整视频。',
        parameters: {
          type: 'object',
          properties: {
            files: { type: 'array', items: { type: 'string' }, description: '按顺序排列的视频文件路径列表' },
            outputPath: { type: 'string', description: '输出 MP4 文件路径（可选）' },
            mode: { type: 'string', description: 'copy（无损直拼）或 transcode（兼容转码）' },
          },
          required: ['files'],
        },
        execute: async (args = {}) =>
          mergeVideoSeries({
            files: Array.isArray(args.files) ? args.files : [],
            outputPath: args.outputPath || '',
            mode: args.mode === 'transcode' ? 'transcode' : 'copy',
          }),
      },
      {
        name: 'list_library',
        description: '查询本地 SyncPan 多盘资料库（支持关键词、别名、分类、网盘与死链健康态筛选）。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '关键词或别名' },
            category: { type: 'string', description: '分类筛选' },
            provider: { type: 'string', description: '网盘筛选' },
            health: { type: 'string', description: '健康态: all|healthy|degraded|dead|unchecked' },
          },
        },
        execute: async (args = {}) => {
          const res = this.library.listItems({
            query: args.query || '',
            category: args.category || 'all',
            provider: args.provider || '',
            health: args.health || '',
            limit: Number(args.limit || 30),
          });
          return {
            ...res,
            items: (res.items || []).map((it) => ({
              ...it,
              links: (it.links || []).map((l) => {
                const copy = { ...l };
                if (!copy.passcode) {
                  delete copy.passcode;
                  copy.noPasscodeRequired = true;
                }
                return copy;
              }),
            })),
          };
        },
      },
      {
        name: 'check_library_health',
        description: '批量巡检资料库中全部或指定资料的网盘分享链接存活状态，定位死链。',
        parameters: {
          type: 'object',
          properties: {
            itemIds: { type: 'array', items: { type: 'string' }, description: '可选指定资料 ID 列表，不填则巡检全库' },
          },
        },
        execute: async (args = {}) =>
          this.library.checkAllLinks({
            itemIds: Array.isArray(args.itemIds) ? args.itemIds : [],
          }),
      },
      {
        name: 'generate_promo_copy',
        description: '为资料库条目一键生成高转化爆款成品推广文案（自动结合标题、品类、规格与多网盘提取码，支持小红书/抖音/闲鱼/QQ群/腾讯频道/微信朋友圈/知乎/B站/贴吧/微博 9 大平台差异化话术，返回完整正文与 copyBlocks）。',
        parameters: {
          type: 'object',
          properties: {
            itemIds: { type: 'array', items: { type: 'string' }, description: '可选资料 ID 列表，不填则取最近资料' },
            platform: { type: 'string', description: '目标平台：xiaohongshu | qq_group | qq_channel | wechat | zhihu | bilibili | tieba | weibo | douyin | xianyu' },
            style: { type: 'string', description: '兼容风格参数：clean | wechat | community | xiaohongshu | zhihu | bilibili | tieba | weibo | douyin | xianyu' },
            tone: { type: 'string', description: '可选语气提示（如 干货种草 / 社群公告 / 专业测评）' },
            customPrompt: { type: 'string', description: '可选额外卖点或引流尾注说明' },
          },
        },
        execute: async (args = {}) =>
          this.library.generatePromoCopy({
            itemIds: Array.isArray(args.itemIds) ? args.itemIds : [],
            platform: args.platform || '',
            style: args.style || args.platform || 'community',
            tone: args.tone || '',
            customPrompt: args.customPrompt || '',
          }),
      },
      {
        name: 'pool_overview',
        description: '查询 8+1+扩展网盘号池全景状态、各盘剩余容量、熔断告警与 Google Drive rclone 环境就绪情况。',
        parameters: { type: 'object', properties: {} },
        execute: async () => this.pool.getOverview({ includeEnvironment: true }),
      },
      {
        name: 'cleanup_temp_space',
        description: '清理号池中指定账号或全部账号的临时转存目录，释放云端可用空间。',
        parameters: {
          type: 'object',
          properties: {
            accountId: { type: 'string', description: '可选账号 ID，留空则清理全部启用账号' },
            forceAll: { type: 'boolean', description: '是否忽略 TTL 强制清空临时区' },
          },
        },
        execute: async (args = {}) =>
          this.pool.cleanupTempSpace({
            accountId: args.accountId || '',
            forceAll: Boolean(args.forceAll),
          }),
      },
      {
        name: 'toggle_hotfolder',
        description: '开启、关闭或配置本地热文件夹自动监听接管（支持设置自动上传目标、静默稳定秒数与上传校验后自动删源腾空间）。',
        parameters: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', description: 'true 开启，false 关闭' },
            dir: { type: 'string', description: '热文件夹本地目录路径' },
            deleteLocalAfterUpload: { type: 'boolean', description: '上传校验通过后是否自动删除本地源（默认 false）' },
            stableSeconds: { type: 'number', description: '文件静默稳定等待秒数（默认 10）' },
            cleanupEmptyDirs: { type: 'boolean', description: '删源后自动清理空子目录（默认 true）' },
            autoUpload: { type: 'boolean', description: '检测到稳定文件后是否自动入队上传' },
            targetProviders: { type: 'array', items: { type: 'string' }, description: '自动上传目标网盘列表如 ["quark","google_drive"]' },
          },
        },
        execute: async (args = {}) => {
          if (typeof this.cycleFolderHandler === 'function') {
            return this.cycleFolderHandler({ ...args, mode: 'toggle' });
          }
          const pref = this.db.getPreference('hotFolder') || {};
          const nextDir = String(args.dir || pref.dir || '').trim();
          const wantEnabled = args.enabled !== undefined ? Boolean(args.enabled) : !this.hotFolder.enabled;
          if (!wantEnabled) {
            const stopped = this.hotFolder.stop();
            this.db.updatePreferences({ hotFolder: { ...pref, enabled: false } });
            return stopped;
          }
          if (!nextDir) return { ok: false, message: '请先指定热文件夹路径 dir' };
          const started = this.hotFolder.start({
            dir: nextDir,
            pollIntervalSec: pref.pollIntervalSec || 15,
            stableSeconds: args.stableSeconds ?? pref.stableSeconds ?? 10,
            deleteLocalAfterUpload: args.deleteLocalAfterUpload ?? pref.deleteLocalAfterUpload ?? false,
            cleanupEmptyDirs: args.cleanupEmptyDirs ?? pref.cleanupEmptyDirs ?? true,
            autoUpload: args.autoUpload ?? pref.autoUpload ?? false,
            targetProviders: Array.isArray(args.targetProviders) ? args.targetProviders : pref.targetProviders || [],
          });
          if (started.ok) {
            this.db.updatePreferences({
              hotFolder: {
                ...pref,
                enabled: true,
                dir: started.dir,
                stableSeconds: started.stableSeconds,
                deleteLocalAfterUpload: started.deleteLocalAfterUpload,
                cleanupEmptyDirs: started.cleanupEmptyDirs,
                autoUpload: started.autoUpload,
                targetProviders: started.targetProviders,
              },
            });
          }
          return started;
        },
      },
      {
        name: 'set_local_cleanup_policy',
        description: '配置或查询「本地上传校验通过后自动删除源文件（腾空间）」策略与累计已释放本地字节统计及本机磁盘剩余空间。',
        parameters: {
          type: 'object',
          properties: {
            deleteLocalAfterUpload: { type: 'boolean', description: '是否开启上传校验成功后自动删除本地源（默认 false）' },
            localStableSeconds: { type: 'number', description: '文件静默稳定等待秒数（默认 10）' },
            autoCleanupEmptyDirs: { type: 'boolean', description: '删源后是否清理空子目录（默认 true）' },
          },
        },
        execute: async (args = {}) => {
          const patch = {};
          if (args.deleteLocalAfterUpload !== undefined) patch.deleteLocalAfterUpload = Boolean(args.deleteLocalAfterUpload);
          if (args.localStableSeconds !== undefined) patch.localStableSeconds = Math.max(0, Number(args.localStableSeconds));
          if (args.stableSeconds !== undefined && patch.localStableSeconds === undefined) {
            patch.localStableSeconds = Math.max(0, Number(args.stableSeconds));
          }
          if (args.autoCleanupEmptyDirs !== undefined) patch.autoCleanupEmptyDirs = Boolean(args.autoCleanupEmptyDirs);
          if (Object.keys(patch).length > 0) {
            this.db.updatePreferences(patch);
            this.db.logAudit({ actor: 'agent', action: 'policy.local_cleanup.update', target: 'preferences', detail: patch });
          }
          if (typeof this.spaceStatsHandler === 'function') {
            return { ok: true, ...(await this.spaceStatsHandler()) };
          }
          return {
            ok: true,
            deleteLocalAfterUpload: Boolean(this.db.getPreference('deleteLocalAfterUpload')),
            localStableSeconds: Number(this.db.getPreference('localStableSeconds') ?? 10),
            autoCleanupEmptyDirs: Boolean(this.db.getPreference('autoCleanupEmptyDirs') ?? true),
            reclaimedBytesTotal: Number(this.db.getPreference('reclaimedBytesTotal') || 0),
          };
        },
      },
      {
        name: 'watch_and_cycle_folder',
        description: '一键开启并巡检「边下载 → 稳定检出 → 多盘上传校验 → 自动删源腾空间」热文件夹循环接管流水线。',
        parameters: {
          type: 'object',
          properties: {
            dir: { type: 'string', description: '要持续接管的本地下载/热文件夹目录路径' },
            targetProviders: { type: 'array', items: { type: 'string' }, description: '目标网盘列表如 ["quark","google_drive"]' },
            deleteLocalAfterUpload: { type: 'boolean', description: '是否开启上传校验成功后自动删源（循环模式建议 true）' },
            stableSeconds: { type: 'number', description: '下载静默稳定等待秒数（默认 10）' },
            cleanupEmptyDirs: { type: 'boolean', description: '删源后是否清理空子目录（默认 true）' },
            scanNow: { type: 'boolean', description: '开启后是否立即巡检一轮已稳定完成的文件' },
          },
        },
        execute: async (args = {}) => {
          if (typeof this.cycleFolderHandler === 'function') {
            return this.cycleFolderHandler({ ...args, mode: 'cycle' });
          }
          return { ok: false, message: '循环热文件夹控制器未挂载' };
        },
      },
      {
        name: 'batch_rename_cloud_files',
        description: '在线预览或真实执行指定网盘账号目录内文件的批量重命名（支持前缀/后缀/查找替换/去广告词/序号重排，默认仅预览 previewOnly=true）。',
        parameters: {
          type: 'object',
          properties: {
            accountId: { type: 'string', description: '目标网盘账号 ID' },
            dirId: { type: 'string', description: '目录 ID（夸克/UC/阿里/迅雷/移动）' },
            dirPath: { type: 'string', description: '目录路径（百度/Google Drive）' },
            rules: { type: 'object', description: '重命名规则 { prefix, suffix, find, replace, useRegex, stripAds, sequence }' },
            previewOnly: { type: 'boolean', description: '是否仅预览不落盘（默认 true）' },
          },
          required: ['accountId'],
        },
        execute: async (args = {}) => {
          if (!this.fileManager) return { ok: false, message: '在线文件管理器未挂载' };
          const listed = await this.fileManager.listDirectory({
            accountId: args.accountId,
            dirId: args.dirId || '',
            dirPath: args.dirPath || '/',
          });
          if (!listed.ok) return listed;
          if (args.previewOnly === false) {
            return this.fileManager.applyBatchRename({ accountId: args.accountId, items: listed.items, rules: args.rules || {} });
          }
          return this.fileManager.previewBatchRename({ items: listed.items, rules: args.rules || {} });
        },
      },
      {
        name: 'render_platform_promo',
        description: '使用 9 大平台专属高定排版模板（qq_group/tieba/weibo/zhihu/qq_channel/bilibili/xiaohongshu/douyin/xianyu）渲染多网盘推广文案。',
        parameters: {
          type: 'object',
          properties: {
            platform: { type: 'string', description: '平台：qq_group | tieba | weibo | zhihu | qq_channel | bilibili | xiaohongshu | douyin | xianyu' },
            templateId: { type: 'string', description: '可选自定义模板 ID' },
            itemIds: { type: 'array', items: { type: 'string' }, description: '可选资料 ID 列表' },
            extraHashtags: { type: 'array', items: { type: 'string' }, description: '可选附加话题标签' },
          },
        },
        execute: async (args = {}) => {
          if (!this.promoManager) return { ok: false, message: '排版模板工坊未挂载' };
          return this.promoManager.renderPromo({
            platform: args.platform || 'qq_group',
            templateId: args.templateId || '',
            itemIds: Array.isArray(args.itemIds) ? args.itemIds : [],
            extraHashtags: Array.isArray(args.extraHashtags) ? args.extraHashtags : [],
          });
        },
      },
      {
        name: 'send_test_notification',
        description: '向已配置的多渠道通知推送（企微/钉钉/飞书/Server酱/PushPlus/自定义Webhook）发送一条实时测试通知。',
        parameters: {
          type: 'object',
          properties: {
            channel: { type: 'string', description: '可选指定渠道：wecom|dingtalk|feishu|serverchan|pushplus|custom_webhook' },
            title: { type: 'string', description: '测试通知标题' },
            message: { type: 'string', description: '测试通知正文' },
          },
        },
        execute: async (args = {}) => {
          if (!this.notifier) return { ok: false, message: '通知引擎未挂载' };
          return this.notifier.sendTest({
            channel: args.channel || '',
            title: args.title || undefined,
            message: args.message || '',
          });
        },
      },
      {
        name: 'export_backup_summary',
        description: '生成当前商业资料库、号池节点、搜索源、排版模板与定时推送任务的备份快照统计摘要（不含任何明文凭据与私密隔离舱数据）。',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          if (!this.backupManager) return { ok: false, message: '备份迁移引擎未挂载' };
          const res = this.backupManager.exportBackup({ includeCredentials: false });
          return {
            ok: res.ok,
            filename: res.filename,
            schema: res.backup?.schema,
            exportedAt: res.backup?.exportedAt,
            checksumSha256: res.backup?.checksumSha256,
            counts: res.backup?.counts,
            includesCredentials: false,
          };
        },
      },
      {
        name: 'configure_brand_kit',
        description: '查询或配置「可控品牌配套件（Brand Kit，如群二维码/海报/文本说明卡）」的全局开关、放置策略与资产列表；默认关闭，传 {} 只读查看，严禁用于私密隔离舱。',
        parameters: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean', description: '总开关（默认 false）' },
            placement: { type: 'string', description: '放置位置：root_pinned（默认00_置顶根目录）| root_original | subfolder' },
            subfolderName: { type: 'string', description: 'subfolder 模式子目录名称（默认 00_官方说明与福利）' },
            applyOnRelay: { type: 'boolean', description: 'Tab 1 转存换链与跨盘桥接生成分享链前是否自动附带' },
            applyOnLocalIngest: { type: 'boolean', description: 'Tab 2 本地上传与热文件夹是否自动附带' },
            skipGoogleColdBackup: { type: 'boolean', description: '是否跳过 Google Drive 纯冷备（默认 true）' },
            replaceSamePrefix: { type: 'boolean', description: '批量换新群码时是否覆盖目标目录旧同前缀文件' },
            addTextCard: {
              type: 'object',
              description: '可选：顺手在线创建一张文本说明卡 { fileName, displayName, content, pinnedPrefix }',
            },
            addLocalFile: {
              type: 'object',
              description: '可选：顺手登记本地安全格式图片/PDF 文件 { localPath, displayName, pinnedPrefix }',
            },
          },
        },
        execute: async (args = {}) => {
          if (!this.brandKit) return { ok: false, message: '品牌配套件引擎未挂载' };
          const patch = {};
          for (const k of [
            'enabled',
            'placement',
            'subfolderName',
            'pinnedPrefix',
            'applyOnRelay',
            'applyOnLocalIngest',
            'skipGoogleColdBackup',
            'replaceSamePrefix',
          ]) {
            if (args[k] !== undefined) patch[k] = args[k];
          }
          let state = Object.keys(patch).length > 0 ? this.brandKit.updateConfig(patch) : this.brandKit.getState();
          if (!state.ok) return state;

          const addedAssets = [];
          if (args.addTextCard && typeof args.addTextCard === 'object') {
            const added = this.brandKit.addAsset({ kind: 'text_card', ...args.addTextCard });
            if (!added.ok) return added;
            addedAssets.push(added.asset);
          }
          if (args.addLocalFile && typeof args.addLocalFile === 'object') {
            const added = this.brandKit.addAsset({ kind: 'local_file', ...args.addLocalFile });
            if (!added.ok) return added;
            addedAssets.push(added.asset);
          }
          state = this.brandKit.getState();
          return { ...state, addedAssets };
        },
      },
      {
        name: 'batch_attach_brand_kit',
        description: '创建异步任务，一键将最新已启用的品牌配套件（群二维码/海报/说明卡）批量投放到指定网盘账号的多个已有历史云端目录（支持替换旧群码）。',
        parameters: {
          type: 'object',
          properties: {
            accountId: { type: 'string', description: '目标网盘账号 ID' },
            folders: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  fid: { type: 'string' },
                  path: { type: 'string' },
                  name: { type: 'string' },
                },
              },
              description: '待投放的云端历史目录列表 [{ fid, path, name }]',
            },
            assetIds: { type: 'array', items: { type: 'string' }, description: '可选：仅投放指定资产 ID 列表' },
            placement: { type: 'string', description: '可选：覆盖放置方式 root_pinned|root_original|subfolder' },
            subfolderName: { type: 'string', description: '可选：subfolder 模式单次覆盖子目录名' },
            replaceSamePrefix: { type: 'boolean', description: '可选：是否覆盖目录内同前缀/同名旧件' },
          },
          required: ['accountId', 'folders'],
        },
        execute: async (args = {}) => {
          if (!this.fileManager) return { ok: false, message: '在线文件管理器未挂载' };
          return this.fileManager.createBatchAttachBrandKitTask({
            accountId: args.accountId,
            folders: Array.isArray(args.folders) ? args.folders : [],
            assetIds: Array.isArray(args.assetIds) ? args.assetIds : null,
            placement: args.placement || '',
            subfolderName: args.subfolderName || '',
            replaceSamePrefix: args.replaceSamePrefix,
          });
        },
      },
      {
        name: 'organize_cloud_folder',
        description: '对指定云盘账号的目录执行智能整理归类（自动新建文件夹并归拢散落剧集/课件或按类型分类，自动跳过系统保护目录；默认 dryRun=true 先预览，确认后 dryRun=false 真实执行）。',
        parameters: {
          type: 'object',
          properties: {
            accountId: { type: 'string', description: '目标云盘账号 ID' },
            dirId: { type: 'string', description: '目录 ID（默认根目录）' },
            dirPath: { type: 'string', description: '目录路径（百度/Google Drive 适用，默认 /）' },
            strategy: { type: 'string', description: 'by_series（按剧名/系列归拢）| by_type（按文件类型）| custom_folder（归入自定义文件夹）' },
            targetFolderName: { type: 'string', description: 'strategy=custom_folder 时的目标新建文件夹名' },
            selectedFids: { type: 'array', items: { type: 'string' }, description: '可选：仅整理指定文件 ID 列表' },
            dryRun: { type: 'boolean', description: 'true 仅预览分组计划，false 真实建目录并移动归档' },
          },
          required: ['accountId'],
        },
        execute: async (args = {}) => {
          if (!this.fileManager) return { ok: false, message: '在线文件管理器未挂载' };
          return this.fileManager.organizeDirectory({
            accountId: args.accountId,
            dirId: args.dirId || '',
            dirPath: args.dirPath || '/',
            strategy: args.strategy || 'by_series',
            targetFolderName: args.targetFolderName || '',
            selectedFids: Array.isArray(args.selectedFids) ? args.selectedFids : [],
            dryRun: args.dryRun !== false,
          });
        },
      },
      {
        name: 'move_cloud_files',
        description: '将指定云盘账号中的一批文件或目录移动到指定目标文件夹（自动拦截系统受保护目录）。',
        parameters: {
          type: 'object',
          properties: {
            accountId: { type: 'string', description: '目标云盘账号 ID' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  fid: { type: 'string' },
                  path: { type: 'string' },
                  name: { type: 'string' },
                },
              },
              description: '待移动条目列表 [{ fid, path, name }]',
            },
            targetDirId: { type: 'string', description: '目标文件夹 ID' },
            targetDirPath: { type: 'string', description: '目标文件夹路径（百度/Google Drive）' },
          },
          required: ['accountId', 'items'],
        },
        execute: async (args = {}) => {
          if (!this.fileManager) return { ok: false, message: '在线文件管理器未挂载' };
          return this.fileManager.moveEntries({
            accountId: args.accountId,
            items: Array.isArray(args.items) ? args.items : [],
            targetDirId: args.targetDirId || '',
            targetDirPath: args.targetDirPath || '',
          });
        },
      },
      {
        name: 'list_push_targets',
        description:
          '查询本系统已配置的外部推送站点与聚合网页清单（例如「禾杨智绘 · 聚合搜盘」so.heyangai.com、自建 Pan-Relay、Webhook、飞书/钉钉表格等），严格脱敏不返回任何密钥。',
        parameters: {
          type: 'object',
          properties: {
            enabledOnly: { type: 'boolean', description: '可选：是否仅返回已启用的外部推送站点（默认 false）' },
          },
        },
        execute: async (args = {}) => {
          if (!this.pushTargets) return { ok: false, message: '外部推送中心未挂载' };
          const all = this.pushTargets.listTargets();
          const filtered = args.enabledOnly === true ? all.filter((t) => t.enabled !== false) : all;
          const targets = filtered.map((t) => sanitizePushTargetForAgent(t)).filter(Boolean);
          return {
            ok: true,
            total: targets.length,
            enabledCount: targets.filter((t) => t.enabled).length,
            targets,
          };
        },
      },
      {
        name: 'push_to_external_site',
        description:
          '将商业资料库条目或用户新贴的网盘分享链接真实推送至已配置的外部聚合站点/网页（如「禾杨智绘 · 聚合搜盘」so.heyangai.com）。支持按站点名或域名智能模糊匹配；若用户直接贴了 shareUrl 将自动安全收录入资料库（或复用同链接条目并按用户指定 title 更新标题）后再推送。',
        parameters: {
          type: 'object',
          properties: {
            targetId: { type: 'string', description: '可选：目标推送站点 ID（可先调用 list_push_targets 获取）' },
            targetName: {
              type: 'string',
              description: '可选：目标推送站点名称或域名关键词（如「禾杨智绘 · 聚合搜盘」「聚合网页」「so.heyangai.com」）；留空则自动选默认启用站',
            },
            libraryItemIds: {
              type: 'array',
              items: { type: 'string' },
              description: '可选：待推送的商业资料库条目 ID 列表',
            },
            query: { type: 'string', description: '可选：按关键词检索资料库匹配条目' },
            title: {
              type: 'string',
              description: '可选：资源正式标题（若用户明确指定名称，即使网盘原名是编号如 永04-000345 也按此标题入库/更新后推送）',
            },
            shareUrl: {
              type: 'string',
              description: '可选：直接提供的网盘分享链接（若尚未入库，将自动收录至 03 资料库后再推送）',
            },
            provider: { type: 'string', description: '可选：网盘类型（quark|baidu|uc|xunlei|aliyun|caiyun|123 等，可从 shareUrl 自动识别）' },
            passcode: { type: 'string', description: '可选：分享提取码' },
            category: { type: 'string', description: '可选：资料分类' },
            summary: { type: 'string', description: '可选：资料简介说明' },
            latest: { type: 'boolean', description: '可选：未指定具体条目时，设为 true 自动推送资料库最新入库的 1 条记录' },
          },
        },
        execute: async (args = {}) => {
          if (!this.pushTargets) return { ok: false, message: '外部推送中心未挂载' };
          const allTargets = this.pushTargets.listTargets();
          if (allTargets.length === 0) {
            return {
              ok: false,
              code: 'NO_PUSH_TARGET_CONFIGURED',
              message: '尚未配置外部推送站点，请前往「号池节点 · 外部推送中心」添加站点后再推送。',
            };
          }

          const resolved = resolvePushTargetForAgent(allTargets, {
            targetId: args.targetId || '',
            targetName: args.targetName || '',
          });
          if (!resolved.target || resolved.disabled) {
            return {
              ok: false,
              code: resolved.disabled ? 'PUSH_TARGET_DISABLED' : 'PUSH_TARGET_NOT_FOUND',
              message: resolved.reason || '未找到匹配的可用外部推送站点',
              availableTargets: allTargets.map((t) => sanitizePushTargetForAgent(t)),
            };
          }
          const chosenTarget = resolved.target;
          const safeTarget = sanitizePushTargetForAgent(chosenTarget);

          const itemIds = [];
          const autoIndexedItems = [];
          const cleanTitle = String(args.title || '').trim();
          const cleanSummary = String(args.summary || '').trim();
          const cleanCategory = String(args.category || '').trim();
          const cleanPasscode = String(args.passcode || '').trim();

          // 1. 直接指定 libraryItemIds（兼容 itemIds / itemId）
          const rawIds = Array.isArray(args.libraryItemIds)
            ? args.libraryItemIds
            : Array.isArray(args.itemIds)
              ? args.itemIds
              : args.itemId || args.libraryItemId
                ? [args.itemId || args.libraryItemId]
                : [];
          for (const rawId of rawIds) {
            const id = String(rawId || '').trim();
            if (id && !itemIds.includes(id)) itemIds.push(id);
          }
          if (itemIds.length === 1 && (cleanTitle || cleanSummary || cleanCategory)) {
            const patch = {};
            if (cleanTitle) patch.title = cleanTitle;
            if (cleanSummary) patch.summary = cleanSummary;
            if (cleanCategory) patch.category = cleanCategory;
            const existing = this.library.getItem(itemIds[0]);
            if (existing) {
              this.library.updateItem(existing.id, patch);
            }
          }

          // 2. 用户直接贴了 shareUrl：自动复用同链接资料或安全入库到 03 资料库（尊重用户指定的 title）
          const cleanUrl = String(args.shareUrl || args.url || '').trim();
          if (cleanUrl) {
            const detectedProvider = String(args.provider || detectNetdiskProvider(cleanUrl) || 'unknown')
              .trim()
              .toLowerCase();
            const searchRes = this.library.listItems({ query: cleanUrl, limit: 30 });
            const matchedExisting = (searchRes.items || []).find((it) =>
              (it.links || []).some((l) => String(l.shareUrl || '').trim() === cleanUrl)
            );
            if (matchedExisting) {
              const patch = {};
              if (cleanTitle && cleanTitle !== matchedExisting.title) patch.title = cleanTitle;
              if (cleanSummary && cleanSummary !== matchedExisting.summary) patch.summary = cleanSummary;
              if (cleanCategory) patch.category = cleanCategory;
              let effective = matchedExisting;
              if (Object.keys(patch).length > 0) {
                effective = this.library.updateItem(matchedExisting.id, patch) || matchedExisting;
              }
              if (cleanPasscode) {
                const targetLink = (effective.links || []).find((l) => String(l.shareUrl || '').trim() === cleanUrl);
                if (targetLink && !targetLink.passcode) {
                  this.db.db
                    .prepare('UPDATE library_links SET passcode = ?, updated_at = ? WHERE id = ?')
                    .run(cleanPasscode, nowIso(), targetLink.id);
                }
              }
              if (!itemIds.includes(effective.id)) itemIds.push(effective.id);
              autoIndexedItems.push({
                id: effective.id,
                title: effective.title,
                action: Object.keys(patch).length > 0 ? 'reused_and_updated' : 'reused',
              });
            } else {
              const createdTitle = cleanTitle || `网盘分享资料_${detectedProvider}`;
              const created = this.library.createItem({
                title: createdTitle,
                category: cleanCategory,
                summary: cleanSummary,
                sourceType: 'agent_push',
                links: [
                  {
                    provider: detectedProvider,
                    shareUrl: cleanUrl,
                    passcode: cleanPasscode,
                    status: 'alive',
                    alive: true,
                  },
                ],
              });
              if (this.eventBus) {
                this.eventBus.emit('library.update', { action: 'created', itemId: created.id });
              }
              if (!itemIds.includes(created.id)) itemIds.push(created.id);
              autoIndexedItems.push({ id: created.id, title: created.title, action: 'created' });
            }
          }

          // 3. 按关键词 query 在资料库检索
          const cleanQuery = String(args.query || '').trim();
          if (itemIds.length === 0 && cleanQuery) {
            const found = this.library.listItems({ query: cleanQuery, limit: 10 });
            const matched = found.items || [];
            const exact = matched.find((it) => String(it.title || '').trim().toLowerCase() === cleanQuery.toLowerCase());
            const picked = exact ? [exact] : matched;
            for (const it of picked) {
              if (!itemIds.includes(it.id)) itemIds.push(it.id);
            }
            if (picked.length === 1 && (cleanTitle || cleanSummary || cleanCategory)) {
              const patch = {};
              if (cleanTitle) patch.title = cleanTitle;
              if (cleanSummary) patch.summary = cleanSummary;
              if (cleanCategory) patch.category = cleanCategory;
              this.library.updateItem(picked[0].id, patch);
            }
          }

          // 4. 若仅传了 title（未传 shareUrl/query）或传了 latest: true
          if (itemIds.length === 0 && cleanTitle) {
            const byTitle = this.library.listItems({ query: cleanTitle, limit: 5 });
            for (const it of byTitle.items || []) {
              if (!itemIds.includes(it.id)) itemIds.push(it.id);
            }
          }
          if (itemIds.length === 0 && args.latest === true) {
            const latestRes = this.library.listItems({ limit: 1 });
            if (latestRes.items?.[0]?.id) {
              itemIds.push(latestRes.items[0].id);
            }
          }

          if (itemIds.length === 0) {
            return {
              ok: false,
              code: 'NO_ITEMS_TO_PUSH',
              target: safeTarget,
              message: '未找到待推送的资料条目；请提供 libraryItemIds、query、shareUrl，或设置 latest: true 推送最新一条入库资料。',
            };
          }

          // 5. 真实调用 pushTargets 推送至目标站
          if (itemIds.length === 1) {
            const pushRes = await this.pushTargets.pushLibraryItem(itemIds[0], { targetId: chosenTarget.id });
            const delivery = Array.isArray(pushRes.deliveries) ? pushRes.deliveries[0] : null;
            return {
              ok: Boolean(pushRes.ok),
              written: Boolean(pushRes.ok),
              partial: Boolean(pushRes.partial),
              target: safeTarget,
              matchedBy: resolved.matchedBy || 'auto',
              totalItems: 1,
              succeededCount: pushRes.ok ? 1 : 0,
              failedCount: pushRes.ok ? 0 : 1,
              autoIndexedItems,
              pushedItems: pushRes.item
                ? [{ id: pushRes.item.id, title: pushRes.item.title, linkCount: (pushRes.item.links || []).length }]
                : [{ id: itemIds[0] }],
              httpStatus: delivery?.httpStatus ?? null,
              siteResponse: delivery?.response ?? null,
              siteMessage: delivery?.message || pushRes.message || '',
              message: pushRes.message || (pushRes.ok ? `已推送至「${safeTarget.name}」` : `推送至「${safeTarget.name}」失败`),
            };
          }

          const batchRes = await this.pushTargets.batchPushLibraryItems({
            itemIds,
            targetId: chosenTarget.id,
          });
          const itemSummaries = (batchRes.results || []).map((r) => {
            const d = Array.isArray(r.deliveries) ? r.deliveries[0] : null;
            return {
              itemId: r.itemId,
              title: r.item?.title || '',
              ok: Boolean(r.ok),
              httpStatus: d?.httpStatus ?? null,
              siteResponse: d?.response ?? null,
              message: d?.message || r.message || '',
            };
          });
          return {
            ok: Boolean(batchRes.ok),
            written: Boolean(batchRes.ok),
            partial: Boolean(batchRes.partial),
            target: safeTarget,
            matchedBy: resolved.matchedBy || 'auto',
            totalItems: batchRes.total || itemIds.length,
            succeededCount: Number(batchRes.succeeded || 0),
            failedCount: Number(batchRes.failed || 0),
            autoIndexedItems,
            results: itemSummaries,
            siteMessage: batchRes.message || '',
            message: batchRes.message || '',
          };
        },
      },
      {
        name: 'inspect_share_tree',
        description:
          '免登录钻取任意网盘分享链接内部目录树（支持夸克/百度/UC/阿里/迅雷），返回文件列表、子目录作品名清单 (subItems)、总大小及是否 ≥ 10GB 大合集标识，便于精准选文件或评估收益价值。',
        parameters: {
          type: 'object',
          properties: {
            shareUrl: { type: 'string', description: '网盘分享链接' },
            passcode: { type: 'string', description: '提取码（可选）' },
            provider: { type: 'string', description: '可选网盘类型，默认从链接自动识别' },
            dirId: { type: 'string', description: '可选钻取子目录 ID（默认根目录）' },
            dirPath: { type: 'string', description: '可选钻取子目录路径（百度适用，默认 /）' },
            keyword: { type: 'string', description: '可选筛选关键词，高亮匹配条目' },
          },
          required: ['shareUrl'],
        },
        execute: async (args = {}) => {
          const cleanUrl = String(args.shareUrl || args.url || '').trim();
          if (!cleanUrl) return { ok: false, code: 'INVALID_SHARE_URL', message: '请提供待钻取的网盘分享链接 shareUrl' };
          const res = await inspectShareContents({
            shareUrl: cleanUrl,
            passcode: String(args.passcode || args.pwd || '').trim(),
            provider: String(args.provider || '').trim(),
            dirId: args.dirId ?? '',
            dirPath: args.dirPath ?? '',
            keyword: String(args.keyword || '').trim(),
            pool: this.pool,
            httpClient: this.httpClient,
          });
          if (!res?.ok) return res;
          const items = Array.isArray(res.items) ? res.items : [];
          const totalSizeBytes = Number(
            res.totalSizeBytes || items.reduce((acc, it) => acc + Math.max(0, Number(it?.sizeBytes || it?.size || 0)), 0)
          );
          const subItems = extractCleanSubItems(items, 40);
          return {
            ...res,
            totalSizeBytes,
            totalSizeText: res.totalSizeText || formatShareBytesHuman(totalSizeBytes),
            isLargeCollection: totalSizeBytes >= 10 * 1024 * 1024 * 1024,
            subItems,
            folderCount: items.filter((it) => it?.isDir).length,
            fileCount: items.filter((it) => !it?.isDir).length,
          };
        },
      },
      {
        name: 'manage_sources',
        description:
          '管理已配置的聚合搜盘源（如 158 / Pan-Relay / 禾杨智绘聚合搜盘 / 个人资源站）：支持 action="list" 列出全部源（脱敏）、"toggle" 启停指定源、"test" 一键测通指定源或全部启用源。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', description: '操作类型：list（默认）| toggle | test' },
            sourceId: { type: 'string', description: '目标搜索源 ID（toggle/test 时可选）' },
            sourceName: { type: 'string', description: '目标搜索源名称关键词模糊匹配（如 158 / 禾杨智绘 / Pan-Relay）' },
            enabled: { type: 'boolean', description: 'action=toggle 时的目标启停状态（留空则自动取反）' },
            keyword: { type: 'string', description: 'action=test 时的可选测试关键词' },
          },
        },
        execute: async (args = {}) => {
          if (!this.searchGateway) return { ok: false, message: '搜索网关未挂载' };
          const action = String(args.action || 'list').trim().toLowerCase();
          const allSources = this.searchGateway.listSources();
          const resolveSource = () => {
            const sid = String(args.sourceId || '').trim();
            if (sid) return allSources.find((s) => s.id === sid) || null;
            const sname = String(args.sourceName || args.name || '').trim().toLowerCase();
            if (!sname) return null;
            return (
              allSources.find((s) => String(s.name || '').toLowerCase() === sname) ||
              allSources.find((s) => `${s.name} ${s.baseUrl} ${s.type}`.toLowerCase().includes(sname)) ||
              null
            );
          };

          if (action === 'list') {
            const safeList = allSources.map((s) => sanitizeSearchSourceForAgent(s)).filter(Boolean);
            return {
              ok: true,
              action: 'list',
              total: safeList.length,
              enabledCount: safeList.filter((s) => s.enabled).length,
              sources: safeList,
            };
          }

          if (action === 'toggle') {
            const target = resolveSource();
            if (!target) {
              return {
                ok: false,
                code: 'SOURCE_NOT_FOUND',
                message: '未找到匹配的聚合搜索源，请提供正确的 sourceId 或 sourceName',
                sources: allSources.map((s) => sanitizeSearchSourceForAgent(s)),
              };
            }
            const nextEnabled = args.enabled !== undefined ? Boolean(args.enabled) : !target.enabled;
            const updated = this.searchGateway.updateSource(target.id, { enabled: nextEnabled });
            return {
              ok: Boolean(updated),
              action: 'toggle',
              source: sanitizeSearchSourceForAgent(updated),
              message: `搜索源「${target.name}」已${nextEnabled ? '启用' : '停用'}`,
            };
          }

          if (action === 'test') {
            const target = resolveSource();
            if (target) {
              const testRes = await this.searchGateway.testSource(target.id, { keyword: String(args.keyword || '').trim() });
              return {
                ok: Boolean(testRes?.ok),
                action: 'test',
                source: sanitizeSearchSourceForAgent(target),
                result: testRes,
              };
            }
            if (args.sourceId || args.sourceName) {
              return {
                ok: false,
                code: 'SOURCE_NOT_FOUND',
                message: '未找到匹配的聚合搜索源',
                sources: allSources.map((s) => sanitizeSearchSourceForAgent(s)),
              };
            }
            const targetsToTest = allSources.filter((s) => s.enabled !== false);
            const results = [];
            for (const src of targetsToTest) {
              const r = await this.searchGateway.testSource(src.id, { keyword: String(args.keyword || '').trim() });
              results.push({
                source: sanitizeSearchSourceForAgent(src),
                ok: Boolean(r?.ok),
                latencyMs: Number(r?.latencyMs || 0),
                count: Number(r?.count || r?.sampleCount || 0),
                message: r?.message || r?.error || '',
              });
            }
            const passedCount = results.filter((r) => r.ok).length;
            return {
              ok: passedCount > 0 || results.length === 0,
              action: 'test',
              testedCount: results.length,
              passedCount,
              failedCount: results.length - passedCount,
              results,
            };
          }

          return { ok: false, code: 'INVALID_ACTION', message: 'action 仅支持 list | toggle | test' };
        },
      },
      {
        name: 'get_bridge_policy',
        description:
          '查看智能跨盘双模缓存策略（smart 智能双模 | staged_disk 强制整包高速暂存 | zero_disk 强制零落盘）、单任务本地缓存上限阈值 (bridgeDiskThresholdGb，默认 50GB)、暂存目录与本机实时磁盘剩余空间。',
        parameters: { type: 'object', properties: {} },
        execute: async () => {
          const dataDir = this.crossDiskBridge?.dataDir || this.db?.dataDir || path.join(process.cwd(), 'data');
          const cfg = normalizeBridgeConfig({
            db: this.db,
            dataDir,
            protectedRoots: [dataDir],
            getDiskSpaceFn: this.crossDiskBridge?.getDiskSpaceFn,
          });
          return {
            ok: true,
            bridgeCacheMode: cfg.bridgeCacheMode,
            bridgeDiskThresholdGb: cfg.bridgeDiskThresholdGb,
            thresholdBytes: cfg.thresholdBytes,
            bridgeTempDir: cfg.bridgeTempDir,
            resolvedTempDir: cfg.resolvedTempDir,
            defaultTempDir: cfg.defaultTempDir,
            freeDiskBytes: cfg.freeDiskBytes,
            freeDiskText: cfg.freeDiskText,
            totalDiskBytes: cfg.totalDiskBytes,
            totalDiskText: cfg.totalDiskText,
            minThresholdGb: cfg.minThresholdGb,
            maxThresholdGb: cfg.maxThresholdGb,
            safetyMarginBytes: cfg.safetyMarginBytes,
          };
        },
      },
      {
        name: 'update_bridge_policy',
        description:
          '修改并持久化智能跨盘双模缓存策略（smart | staged_disk | zero_disk）、整包暂存阈值 bridgeDiskThresholdGb（1~500 GB，默认 50 GB）或自定义安全暂存目录 bridgeTempDir（自动拦截系统保护目录）。',
        parameters: {
          type: 'object',
          properties: {
            bridgeCacheMode: { type: 'string', description: '模式：smart（默认智能双模）| staged_disk（强制整包缓存）| zero_disk（强制零落盘）' },
            bridgeDiskThresholdGb: { type: 'number', description: '单任务整包暂存上限阈值（单位 GB，范围 1~500，默认 50）' },
            bridgeTempDir: { type: 'string', description: '可选：自定义跨盘临时缓存目录路径（传空串恢复默认）' },
          },
        },
        execute: async (args = {}) => {
          const dataDir = this.crossDiskBridge?.dataDir || this.db?.dataDir || path.join(process.cwd(), 'data');
          const patch = {};
          if (args.bridgeCacheMode !== undefined) {
            const modeVal = String(args.bridgeCacheMode || '').trim().toLowerCase();
            if (!BRIDGE_CACHE_MODES.includes(modeVal)) {
              return { ok: false, code: 'INVALID_BRIDGE_MODE', message: `bridgeCacheMode 仅支持 ${BRIDGE_CACHE_MODES.join(' | ')}` };
            }
            patch.bridgeCacheMode = modeVal;
          }
          if (args.bridgeDiskThresholdGb !== undefined) {
            const numVal = Number(args.bridgeDiskThresholdGb);
            if (!Number.isFinite(numVal) || numVal < MIN_BRIDGE_DISK_THRESHOLD_GB || numVal > MAX_BRIDGE_DISK_THRESHOLD_GB) {
              return {
                ok: false,
                code: 'INVALID_BRIDGE_THRESHOLD',
                message: `bridgeDiskThresholdGb 必须为 ${MIN_BRIDGE_DISK_THRESHOLD_GB} ~ ${MAX_BRIDGE_DISK_THRESHOLD_GB} GB 之间的数字`,
              };
            }
            patch.bridgeDiskThresholdGb = Math.round(numVal * 100) / 100;
          }
          if (args.bridgeTempDir !== undefined) {
            const check = validateBridgeTempDir(args.bridgeTempDir, { protectedRoots: [dataDir], dataDir });
            if (!check.ok) {
              return { ok: false, code: check.code || 'INVALID_BRIDGE_TEMP_DIR', message: check.message };
            }
            patch.bridgeTempDir = check.value;
          }
          if (Object.keys(patch).length > 0 && this.db) {
            this.db.updatePreferences(patch);
            this.db.logAudit({ actor: 'agent', action: 'settings.bridge.update', target: 'preferences', detail: patch });
          }
          const cfg = normalizeBridgeConfig({
            db: this.db,
            dataDir,
            protectedRoots: [dataDir],
            getDiskSpaceFn: this.crossDiskBridge?.getDiskSpaceFn,
          });
          return {
            ok: true,
            updated: Object.keys(patch).length > 0,
            bridgeCacheMode: cfg.bridgeCacheMode,
            bridgeDiskThresholdGb: cfg.bridgeDiskThresholdGb,
            thresholdBytes: cfg.thresholdBytes,
            bridgeTempDir: cfg.bridgeTempDir,
            resolvedTempDir: cfg.resolvedTempDir,
            freeDiskBytes: cfg.freeDiskBytes,
            freeDiskText: cfg.freeDiskText,
            totalDiskBytes: cfg.totalDiskBytes,
            totalDiskText: cfg.totalDiskText,
          };
        },
      },
      {
        name: 'get_folder_sizes',
        description:
          '异步统计指定网盘账号下若干文件夹（或当前目录全部文件夹）的真实总大小与文件数，自动标出 ≥ 10GB 高收益大合集，便于优先转存、建链与变现。',
        parameters: {
          type: 'object',
          properties: {
            accountId: { type: 'string', description: '目标网盘账号 ID（可先通过 pool_overview 查询）' },
            dirId: { type: 'string', description: '可选：未显式传 folders 时自动列出该目录 ID 下的所有文件夹统计' },
            dirPath: { type: 'string', description: '可选：未显式传 folders 时自动列出该路径下的所有文件夹统计（默认 /）' },
            folders: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  fid: { type: 'string' },
                  path: { type: 'string' },
                  name: { type: 'string' },
                },
              },
              description: '可选：指定待统计文件夹列表 [{ id/fid, path, name }]；留空则自动统计 dirId/dirPath 下全部子文件夹',
            },
            deep: { type: 'boolean', description: '是否启用深度递归统计（大目录耗时更久，默认 false）' },
            minLargeGb: { type: 'number', description: '可选：高收益大合集判定阈值（默认 10 GB）' },
          },
          required: ['accountId'],
        },
        execute: async (args = {}) => {
          if (!this.fileManager) return { ok: false, message: '在线文件管理器未挂载' };
          const accountId = String(args.accountId || '').trim();
          if (!accountId) return { ok: false, code: 'ACCOUNT_ID_REQUIRED', message: '请提供目标网盘账号 ID (accountId)' };
          let folders = Array.isArray(args.folders) ? args.folders : [];
          if (folders.length === 0) {
            const listed = await this.fileManager.listDirectory({
              accountId,
              dirId: String(args.dirId || ''),
              dirPath: String(args.dirPath || '/'),
              size: 100,
            });
            if (!listed?.ok) return listed;
            folders = (listed.items || [])
              .filter((it) => it?.isDir && !it?.systemProtected)
              .map((it) => ({
                id: String(it.id || it.fid || ''),
                path: String(it.path || ''),
                name: String(it.name || ''),
              }));
            if (folders.length === 0) {
              return {
                ok: true,
                accountId,
                results: [],
                largeCollections: [],
                message: '当前目录下没有可统计的非保护子文件夹',
              };
            }
          }
          const res = await this.fileManager.computeFolderSizes({
            accountId,
            folders,
            deep: Boolean(args.deep),
          });
          if (!res?.ok) return res;
          const minBytes = Math.max(0.1, Number(args.minLargeGb || 10)) * 1024 * 1024 * 1024;
          const nameByKey = new Map(
            folders.map((f) => [String(f.id || f.fid || f.path || '').trim(), String(f.name || f.file_name || '').trim()])
          );
          const rawResults = res.results;
          const resultList = Array.isArray(rawResults)
            ? rawResults
            : rawResults && typeof rawResults === 'object'
              ? Object.entries(rawResults).map(([k, v]) => ({
                  ...(v && typeof v === 'object' ? v : {}),
                  key: k,
                  name: String(v?.name || nameByKey.get(k) || nameByKey.get(String(v?.id || '')) || k),
                }))
              : [];
          const largeCollections = resultList
            .filter((r) => Number(r?.sizeBytes ?? r?.totalBytes ?? 0) >= minBytes)
            .sort((a, b) => Number(b.sizeBytes ?? b.totalBytes ?? 0) - Number(a.sizeBytes ?? a.totalBytes ?? 0));
          return {
            ...res,
            items: resultList,
            minLargeGb: Number(args.minLargeGb || 10),
            largeCollectionCount: largeCollections.length,
            largeCollections,
          };
        },
      },
      {
        name: 'probe_pool_accounts',
        description:
          '一键实时探活指定账号、指定网盘或全部 7 盘商业号池，刷新登录态与剩余容量配额并汇报在线数、异常数与总剩余空间。',
        parameters: {
          type: 'object',
          properties: {
            accountId: { type: 'string', description: '可选：仅探活指定账号 ID' },
            provider: { type: 'string', description: '可选：仅探活指定网盘（quark|baidu|uc|xunlei|aliyun|caiyun|google_drive），留空则探活全部号池' },
          },
        },
        execute: async (args = {}) => {
          if (!this.pool) return { ok: false, message: '号池管理器未挂载' };
          const aid = String(args.accountId || '').trim();
          if (aid) {
            const single = await this.pool.probeAccount(aid);
            return {
              ok: Boolean(single?.ok),
              mode: 'single',
              accountId: aid,
              ...single,
            };
          }
          const provider = String(args.provider || '').trim().toLowerCase();
          const probed = await this.pool.probeAllAccounts({ provider });
          const overview = await this.pool.getOverview({ includeEnvironment: false });
          const accounts = Array.isArray(overview?.accounts) ? overview.accounts : [];
          const filteredAccs = provider ? accounts.filter((a) => a.provider === provider) : accounts;
          const totalFreeBytes = filteredAccs.reduce(
            (acc, a) => acc + Math.max(0, Number(a.quotaFreeBytes ?? a.freeBytes ?? a.quota?.freeBytes ?? 0)),
            0
          );
          return {
            ...probed,
            mode: provider ? `provider:${provider}` : 'all',
            onlineCount: Number(probed.succeeded || 0),
            offlineCount: Number(probed.failed || 0),
            totalFreeBytes,
            totalFreeText: formatShareBytesHuman(totalFreeBytes),
          };
        },
      },
      {
        name: 'list_tasks',
        description: '查询后台任务队列（本地直传、智能跨盘同步、批量下载、批量品牌配套件等），支持按状态筛选并定位失败或部分成功的任务 ID。',
        parameters: {
          type: 'object',
          properties: {
            status: { type: 'string', description: '可选状态过滤：running | queued | completed | failed | partial | paused | cancelled' },
            limit: { type: 'number', description: '返回条数上限（默认 30）' },
          },
        },
        execute: async (args = {}) => {
          if (!this.tasks) return { ok: false, message: '任务队列未挂载' };
          const rawStatus = String(args.status || '').trim().toLowerCase();
          const list = this.tasks.listTasks({
            status: rawStatus === 'partial' ? '' : rawStatus,
            limit: Math.max(1, Math.min(100, Number(args.limit || 30))),
          });
          const filtered =
            rawStatus === 'partial'
              ? list.filter((t) => Boolean(t?.result?.partial) || t?.status === 'failed')
              : list;
          return {
            ok: true,
            total: filtered.length,
            tasks: filtered.map((t) => ({
              id: t.id,
              type: t.type,
              title: t.title,
              status: t.status,
              progress: t.progress,
              stage: t.stage,
              partial: Boolean(t?.result?.partial),
              error: t.error || '',
              failedProviders: Object.entries(t?.result?.perProvider || t?.perProvider || {})
                .filter(([, info]) => info && (info.ok !== true || info.status === 'failed'))
                .map(([p]) => p),
              updatedAt: t.updatedAt,
            })),
          };
        },
      },
      {
        name: 'retry_failed_task',
        description:
          '查看失败或部分成功的任务，并一键触发「仅补同步/补传失败网盘」增量补跑（自动跳过已成功的盘并将补跑新链合并回原资料库条目）。不传 taskId 时返回最近失败/部分成功任务清单。',
        parameters: {
          type: 'object',
          properties: {
            taskId: { type: 'string', description: '待增量补跑的任务 ID；留空且 autoLatest=false 时返回可补跑的失败任务列表' },
            providers: {
              type: 'array',
              items: { type: 'string' },
              description: '可选：显式指定要补跑的网盘列表，留空则自动识别该任务中所有失败盘',
            },
            autoLatest: { type: 'boolean', description: '可选：未传 taskId 时设为 true 自动对最近一条失败/部分成功任务触发增量补跑' },
          },
        },
        execute: async (args = {}) => {
          if (!this.tasks) return { ok: false, message: '任务队列未挂载' };
          const allTasks = this.tasks.listTasks({ limit: 50 });
          const extractFailedProviders = (task) => {
            const rawPer =
              task?.result?.perProvider && typeof task.result.perProvider === 'object'
                ? task.result.perProvider
                : task?.perProvider && typeof task.perProvider === 'object'
                  ? task.perProvider
                  : {};
            return Object.entries(rawPer)
              .filter(([, info]) => info && (info.ok !== true || info.status === 'failed'))
              .map(([p]) => String(p).trim().toLowerCase())
              .filter(Boolean);
          };

          const retryableList = allTasks
            .filter((t) => ['local_ingest', 'batch_relay'].includes(t.type))
            .map((t) => ({ task: t, failedProviders: extractFailedProviders(t) }))
            .filter(({ task, failedProviders }) => task.status === 'failed' || Boolean(task?.result?.partial) || failedProviders.length > 0);

          let targetId = String(args.taskId || '').trim();
          if (!targetId && args.autoLatest === true && retryableList.length > 0) {
            targetId = retryableList[0].task.id;
          }
          if (!targetId) {
            return {
              ok: true,
              mode: 'list_retryable',
              count: retryableList.length,
              tasks: retryableList.map(({ task, failedProviders }) => ({
                id: task.id,
                type: task.type,
                title: task.title,
                status: task.status,
                partial: Boolean(task?.result?.partial),
                failedProviders,
                error: task.error || '',
                updatedAt: task.updatedAt,
              })),
              message:
                retryableList.length > 0
                  ? `发现 ${retryableList.length} 条可增量补跑的失败/部分成功任务，请传入 taskId 或 autoLatest: true 触发补跑。`
                  : '当前没有失败或部分成功的可补跑任务。',
            };
          }

          const origTask = this.tasks.getTask(targetId);
          if (!origTask) return { ok: false, code: 'TASK_NOT_FOUND', message: `任务 ${targetId} 不存在` };
          if (!['local_ingest', 'batch_relay'].includes(origTask.type)) {
            return {
              ok: false,
              code: 'UNSUPPORTED_TASK_TYPE',
              message: `任务类型 ${origTask.type} 暂不支持按失败网盘增量补跑`,
            };
          }

          const rawPer =
            origTask.result?.perProvider && typeof origTask.result.perProvider === 'object'
              ? origTask.result.perProvider
              : origTask.perProvider && typeof origTask.perProvider === 'object'
                ? origTask.perProvider
                : {};
          const explicitList = Array.isArray(args.providers)
            ? [...new Set(args.providers.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean))]
            : [];
          const failedProviders = explicitList.length > 0 ? explicitList : extractFailedProviders(origTask);
          if (failedProviders.length === 0) {
            return { ok: false, code: 'NO_FAILED_PROVIDERS', message: '该任务当前没有失败的网盘，无需增量补跑' };
          }

          const previousPerProvider = {};
          const skippedSucceededProviders = [];
          const failedSet = new Set(failedProviders);
          for (const [p, info] of Object.entries(rawPer)) {
            if (info && info.ok === true && !failedSet.has(p)) {
              previousPerProvider[p] = { ...info };
              skippedSucceededProviders.push(p);
            }
          }
          const mergeIntoLibraryItemId = String(
            origTask.result?.libraryItem?.id ||
              (Array.isArray(origTask.result?.results) ? origTask.result.results.find((r) => r?.libraryItem?.id)?.libraryItem?.id : '') ||
              origTask.payload?.mergeIntoLibraryItemId ||
              ''
          ).trim();
          const originalTargetProviders =
            Array.isArray(origTask.targetProviders) && origTask.targetProviders.length > 0
              ? [...new Set([...origTask.targetProviders, ...Object.keys(rawPer)])]
              : [...new Set([...Object.keys(rawPer), ...failedProviders])];

          const fmtNames = (arr) => arr.map((p) => getProviderMeta(p)?.name || p).join('、');
          const failedNames = fmtNames(failedProviders);
          const skippedNames = fmtNames(skippedSucceededProviders);

          const nextPayload = {
            ...(origTask.payload || {}),
            targetProviders: failedProviders,
            coldBackupGoogle: failedProviders.includes('google_drive'),
            originalTargetProviders,
            previousPerProvider,
            mergeIntoLibraryItemId,
            retryOfTaskId: origTask.id,
          };
          if (origTask.type === 'batch_relay' && Array.isArray(origTask.payload?.items)) {
            nextPayload.items = origTask.payload.items.map((it) => ({
              ...it,
              targetProviders: failedProviders,
              coldBackupGoogle: failedProviders.includes('google_drive'),
              mergeIntoLibraryItemId: it.mergeIntoLibraryItemId || mergeIntoLibraryItemId,
            }));
          }

          const baseTitle = String(origTask.title || '任务').replace(/（补跑[^）]*）$/, '').trim();
          const childTask = this.tasks.createTask({
            type: origTask.type,
            title: `${baseTitle}（补跑 ${failedNames}）`,
            payload: nextPayload,
          });
          if (this.db) {
            this.db.logAudit({
              actor: 'agent',
              action: 'tasks.retry_failed',
              target: childTask.id,
              detail: { retryOfTaskId: origTask.id, failedProviders, skippedSucceededProviders, mergeIntoLibraryItemId },
            });
          }
          return {
            ok: true,
            task: childTask,
            retryOfTaskId: origTask.id,
            failedProviders,
            skippedSucceededProviders,
            mergeIntoLibraryItemId,
            message: `仅补跑 ${failedNames}${skippedNames ? `（已跳过成功的 ${skippedNames}，结果将合并回原资料库条目）` : ''}`,
          };
        },
      },
      {
        name: 'update_library_item',
        description:
          '修改 03 资料库条目的标题、分类、简介、标签、别名/内层子作品索引 (aliases / subItems)，或执行清理失效死链条目 (action="cleanup_dead")。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', description: '操作：update（默认，修改条目元数据）| cleanup_dead（清理死链条目或死链）' },
            itemId: { type: 'string', description: '资料库条目 ID（action=update 时优先使用）' },
            query: { type: 'string', description: '可选：未传 itemId 时按标题关键词定位单条资料' },
            title: { type: 'string', description: '新标题' },
            category: { type: 'string', description: '新分类（courseware|ppt|document|toolkit|video_series|archive|other）' },
            summary: { type: 'string', description: '新简介说明' },
            tags: { type: 'array', items: { type: 'string' }, description: '标签数组' },
            aliases: { type: 'array', items: { type: 'string' }, description: '搜索别名数组' },
            subItems: { type: 'array', items: { type: 'string' }, description: '内层子作品名索引数组（会自动去重并入 aliases 供搜盘检索命中）' },
            appendAliases: { type: 'boolean', description: 'true 时向现有别名/子作品追加而不覆盖（默认 true 当仅传 subItems 时）' },
            cleanupMode: { type: 'string', description: 'action=cleanup_dead 时：delete_dead_items（删除全死链条目，默认）| prune_dead_links（仅剔除失效链接）' },
            itemIds: { type: 'array', items: { type: 'string' }, description: 'action=cleanup_dead 时可选限定资料 ID 列表' },
          },
        },
        execute: async (args = {}) => {
          if (!this.library) return { ok: false, message: '资料库引擎未挂载' };
          const action = String(args.action || 'update').trim().toLowerCase();
          if (action === 'cleanup_dead') {
            const cleaned = this.library.cleanupDeadItems({
              mode: args.cleanupMode || 'delete_dead_items',
              itemIds: Array.isArray(args.itemIds) ? args.itemIds : [],
            });
            if (this.eventBus) {
              this.eventBus.emit('library.update', { action: 'cleanup_dead', deletedCount: cleaned?.deletedCount || 0 });
            }
            return cleaned;
          }

          let targetId = String(args.itemId || args.id || '').trim();
          if (!targetId && args.query) {
            const found = this.library.listItems({ query: String(args.query).trim(), limit: 5 });
            if (found.items?.length === 1) {
              targetId = found.items[0].id;
            } else if (found.items?.length > 1) {
              const exact = found.items.find((it) => it.title.toLowerCase() === String(args.query).trim().toLowerCase());
              targetId = exact ? exact.id : found.items[0].id;
            }
          }
          if (!targetId) {
            return { ok: false, code: 'ITEM_ID_REQUIRED', message: '请提供待修改的资料库条目 itemId 或 query' };
          }
          const existing = this.library.getItem(targetId);
          if (!existing) return { ok: false, code: 'ITEM_NOT_FOUND', message: `资料库条目 ${targetId} 不存在` };

          const patch = {};
          if (args.title !== undefined && String(args.title).trim()) patch.title = String(args.title).trim();
          if (args.category !== undefined && String(args.category).trim()) patch.category = String(args.category).trim();
          if (args.summary !== undefined) patch.summary = String(args.summary);
          if (Array.isArray(args.tags)) patch.tags = args.tags;

          const hasAliases = Array.isArray(args.aliases);
          const hasSubItems = Array.isArray(args.subItems);
          if (hasSubItems) {
            patch.subItems = [...new Set(args.subItems.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 500);
          }
          if (hasAliases || hasSubItems) {
            const shouldAppend =
              args.appendAliases !== undefined ? Boolean(args.appendAliases) : !hasAliases && hasSubItems;
            const merged = [
              ...(shouldAppend ? existing.aliases || [] : []),
              ...(hasAliases ? args.aliases : []),
              ...(hasSubItems ? args.subItems : []),
            ]
              .map((s) => String(s || '').trim())
              .filter(Boolean);
            patch.aliases = [...new Set(merged)].slice(0, 60);
          }

          const updated = this.library.updateItem(targetId, patch);
          if (this.eventBus) {
            this.eventBus.emit('library.update', { action: 'updated', itemId: targetId });
          }
          return {
            ok: Boolean(updated),
            item: updated,
            indexedSubItemsCount: Array.isArray(args.subItems) ? args.subItems.length : 0,
          };
        },
      },
      {
        name: 'heal_library_item',
        description: '检测资料库条目中失效或缺盘的网盘链接，自动从健康盘重新跨盘转存补链修复。',
        parameters: {
          type: 'object',
          properties: {
            itemId: { type: 'string', description: '资料库条目 ID' },
            targetProviders: { type: 'array', items: { type: 'string' }, description: '可选：指定要补链的目标网盘列表' },
            autoCheck: { type: 'boolean', description: '补链前是否先自动测活确认状态（默认 true）' },
          },
          required: ['itemId'],
        },
        execute: async (args = {}) => {
          if (!this.library) return { ok: false, message: '资料库引擎未挂载' };
          const id = String(args.itemId || args.id || '').trim();
          if (!id) return { ok: false, code: 'ITEM_ID_REQUIRED', message: '请提供资料条目 ID (itemId)' };
          return this.library.healItem(id, {
            targetProviders: Array.isArray(args.targetProviders) ? args.targetProviders : [],
            autoCheck: args.autoCheck !== false,
          });
        },
      },
      {
        name: 'list_cloud_files',
        description: '在线浏览指定商业号池网盘账号的云端目录文件列表，辅助定位历史大合集文件夹或待整理文件。',
        parameters: {
          type: 'object',
          properties: {
            accountId: { type: 'string', description: '目标网盘账号 ID' },
            dirId: { type: 'string', description: '目录 ID（夸克/UC/阿里/迅雷/移动适用）' },
            dirPath: { type: 'string', description: '目录路径（百度/Google Drive 适用，默认 /）' },
            page: { type: 'number', description: '页码（默认 1）' },
            size: { type: 'number', description: '每页条数（默认 50）' },
          },
          required: ['accountId'],
        },
        execute: async (args = {}) => {
          if (!this.fileManager) return { ok: false, message: '在线文件管理器未挂载' };
          return this.fileManager.listDirectory({
            accountId: String(args.accountId || '').trim(),
            dirId: String(args.dirId || ''),
            dirPath: String(args.dirPath || '/'),
            page: Number(args.page || 1),
            size: Math.min(100, Math.max(1, Number(args.size || 50))),
          });
        },
      },
      {
        name: 'share_cloud_files',
        description: '将指定网盘账号中已有的历史目录或文件一键生成分享链接并收录进 03 资料库（可选同时推送至聚合搜盘站）。',
        parameters: {
          type: 'object',
          properties: {
            accountId: { type: 'string', description: '目标网盘账号 ID' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  fid: { type: 'string' },
                  name: { type: 'string' },
                  path: { type: 'string' },
                  isDir: { type: 'boolean' },
                },
              },
              description: '待建链的文件或文件夹条目数组',
            },
            mode: { type: 'string', description: '建链模式：each（逐项建链，默认）| bundle（合集建链）' },
            title: { type: 'string', description: '资料库收录标题（可选）' },
            passcode: { type: 'string', description: '自定义提取码（可选）' },
            autoIndex: { type: 'boolean', description: '是否自动收录进 03 资料库（默认 true）' },
            autoPush: { type: 'boolean', description: '入库后是否自动推送至已启用的聚合搜盘站（默认 false）' },
          },
          required: ['accountId', 'items'],
        },
        execute: async (args = {}) => {
          if (!this.fileManager) return { ok: false, message: '在线文件管理器未挂载' };
          return this.fileManager.shareAndIndexEntries({
            accountId: String(args.accountId || '').trim(),
            items: Array.isArray(args.items) ? args.items : [],
            mode: args.mode === 'bundle' ? 'bundle' : 'each',
            title: String(args.title || '').trim(),
            passcode: String(args.passcode || '').trim(),
            autoIndex: args.autoIndex !== false,
            autoPush: Boolean(args.autoPush),
          });
        },
      },
      {
        name: 'auto_monetize_pipeline',
        description:
          '【旗舰一键全自动变现流水线】一条龙自动串联 5 大核心环节并驱动顶栏动态画布实时脉冲：Step 1 多源搜盘+私有库优先+免登录测活选优 → Step 2 智能双模（默认 ≤50GB 整包并发）跨盘转存换链并自动收录进 03 资料库（顺手索引内层子作品名）→ Step 3 自动推送上线至聚合网页（如「禾杨智绘 · 聚合搜盘」）→ Step 4 自动生成多平台爆款推广文案（默认小红书/QQ群/通用多盘文案）→ Step 5 一步返回完整结构化战报回执！',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '目标资源搜索关键词（如「Python 办公自动化课件」）' },
            targetProviders: {
              type: 'array',
              items: { type: 'string' },
              description: '目标分发网盘列表（如 ["quark","baidu","uc"]），留空则自动选用全部在线已登录商业号池主盘',
            },
            category: { type: 'string', description: '可选品类：all|courseware|ppt|document|toolkit|video_series|archive' },
            customTitle: { type: 'string', description: '可选自定义发布标题（留空沿用选中资源标题）' },
            pushToSite: { type: 'boolean', description: '是否自动推送至聚合网页/外部推送站（默认 true）' },
            targetSiteName: {
              type: 'string',
              description: '可选目标外部推送站名称或域名（如「禾杨智绘 · 聚合搜盘」/ so.heyangai.com，留空自动匹配聚合站或默认启用站）',
            },
            promoPlatforms: {
              type: 'array',
              items: { type: 'string' },
              description: '需要产出推广文案的目标平台数组，默认 ["xiaohongshu","qq_group","community"]',
            },
            checkLinks: { type: 'boolean', description: '是否对候选外部链接执行免登录存活测活选优（默认 true）' },
            autoSelectBest: { type: 'boolean', description: '是否自动按存活度、私有库复用与主盘优先级择优选链（默认 true）' },
          },
          required: ['query'],
        },
        execute: async (args = {}) => {
          const query = String(args.query || '').trim();
          if (!query) {
            return { ok: false, code: 'QUERY_REQUIRED', message: '请提供待变现资源的搜索关键词 query' };
          }
          const category = String(args.category || 'all').trim();
          const customTitle = String(args.customTitle || '').trim();
          const wantPush = args.pushToSite !== false;
          const targetSiteName = String(args.targetSiteName || '').trim();
          const wantCheck = args.checkLinks !== false;
          const autoSelectBest = args.autoSelectBest !== false;
          const promoPlatforms =
            Array.isArray(args.promoPlatforms) && args.promoPlatforms.length > 0
              ? [...new Set(args.promoPlatforms.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean))]
              : ['xiaohongshu', 'qq_group', 'community'];

          // 决定目标分发网盘列表
          let requestedTargets = Array.isArray(args.targetProviders)
            ? [...new Set(args.targetProviders.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean))]
            : [];
          if (requestedTargets.length === 0 && this.pool) {
            const allAccs = this.pool.listAccounts({});
            const onlineSet = new Set();
            for (const acc of allAccs) {
              if (!acc || acc.enabled === false || !acc.hasCredential) continue;
              if (acc.status === 'circuit_open' || acc.status === 'auth_expired') continue;
              if (acc.provider === 'google_drive') continue;
              onlineSet.add(String(acc.provider).toLowerCase());
            }
            requestedTargets = [...onlineSet];
          }
          if (requestedTargets.length === 0) {
            requestedTargets = ['quark', 'baidu'];
          }

          const steps = {
            searchAndSelect: { status: 'pending' },
            relayAndIndex: { status: 'pending' },
            pushToSite: { status: wantPush ? 'pending' : 'skipped' },
            generatePromo: { status: 'pending' },
          };

          // ========== Step 1：多源搜盘 + 私有收益库查重 + 测活选优 ==========
          this._emitTopologyPulse({
            agentActive: true,
            phase: 'tool_call',
            toolName: 'auto_monetize_pipeline',
            stage: 1,
            provider: requestedTargets[0] || 'hub',
            providers: requestedTargets,
            label: `流水线 Step 1 · 多源搜盘与测活选优「${query}」`,
            bytesPerSec: 0,
          });

          const privateSearch = this.library
            ? this.library.listItems({ query, category: category === 'all' ? 'all' : category, limit: 10 })
            : { items: [] };
          const privateCandidates = (privateSearch.items || []).filter((it) => (it.links || []).length > 0);
          const isConfirmedHealthyLink = (l) =>
            Boolean(
              l &&
                l.shareUrl &&
                !l.isVoid &&
                l.status !== 'dead' &&
                l.status !== 'needs_pwd' &&
                l.status !== 'saved_no_share' &&
                l.lastReason !== 'wrong_passcode' &&
                l.lastReason !== 'passcode_incorrect' &&
                (l.status === 'alive' || l.alive === true || l.status === 'unknown' || l.status === 'unchecked')
            );
          const bestPrivateItem =
            privateCandidates.find((it) => it.healthStatus === 'healthy' && it.aliveLinkCount > 0) ||
            privateCandidates.find((it) => (it.links || []).some(isConfirmedHealthyLink)) ||
            null;

          let searchRes = { ok: true, items: [], sourceStats: [] };
          if (this.searchGateway) {
            searchRes = await this.searchGateway.search({
              query,
              category,
              checkLinks: false,
              prioritizeLibrary: true,
              limit: 25,
            });
          }

          const rawCandidates = (Array.isArray(searchRes.items) ? searchRes.items : []).filter((it) =>
            Boolean(String(it?.shareUrl || it?.url || '').trim())
          );

          // 测活外部候选（最多前 8 条，避免拖慢整条流水线）
          let checkedCount = 0;
          const externalIndices = [];
          for (let i = 0; i < rawCandidates.length && externalIndices.length < 8; i++) {
            const c = rawCandidates[i];
            if (!c.fromLibrary && c.alive !== true && c.checkStatus !== 'alive') {
              externalIndices.push(i);
            }
          }
          if (wantCheck && externalIndices.length > 0) {
            this._emitTopologyPulse({
              agentActive: true,
              phase: 'tool_call',
              toolName: 'auto_monetize_pipeline',
              stage: 2,
              provider: 'hub',
              providers: requestedTargets,
              label: `流水线 Step 1 · 正在免登录测活 ${externalIndices.length} 条候选链接`,
              bytesPerSec: 0,
            });
            const probes = await batchProbeShareLinks(
              externalIndices.map((idx) => ({
                url: rawCandidates[idx].shareUrl || rawCandidates[idx].url,
                passcode: rawCandidates[idx].passcode || '',
              })),
              { httpClient: this.httpClient, concurrency: 5 }
            );
            checkedCount = probes.length;
            externalIndices.forEach((origIdx, pIdx) => {
              const pr = probes[pIdx] || {};
              rawCandidates[origIdx] = {
                ...rawCandidates[origIdx],
                checkStatus: pr.status || 'unknown',
                alive: pr.alive ?? null,
                checkReason: pr.reason || '',
                sizeBytes: Number(rawCandidates[origIdx].sizeBytes || pr.sizeBytes || 0),
                sizeText: rawCandidates[origIdx].sizeText || pr.sizeText || '',
              };
            });
          }

          const providerRank = { quark: 6, baidu: 5, uc: 4, aliyun: 3, xunlei: 2, caiyun: 1 };
          const scoreCandidate = (c) => {
            const p = String(c.provider || detectNetdiskProvider(c.shareUrl || c.url || '') || '').toLowerCase();
            let s = 0;
            if (c.fromLibrary) s += 40;
            if (c.alive === true || c.checkStatus === 'alive') s += 100;
            else if (c.checkStatus === 'needs_pwd') s -= (c.passcode || c.pwd ? 25 : 80);
            else if (c.alive === false || c.checkStatus === 'dead') s -= 200;
            else s += 15;
            if (requestedTargets.includes(p)) s += 15;
            s += providerRank[p] || 0;
            if (Number(c.sizeBytes || 0) > 0) s += 5;
            return s;
          };

          const sortedCandidates = autoSelectBest
            ? [...rawCandidates].sort((a, b) => scoreCandidate(b) - scoreCandidate(a))
            : rawCandidates;
          const aliveOrUsable = sortedCandidates.filter((c) => c.alive !== false && c.checkStatus !== 'dead');

          // 决定是否复用私有库（全覆盖 vs 缺盘补齐）或选取外部最优源
          let selectedSource = null;
          let reusedLibraryItem = null;
          let missingTargets = [...requestedTargets];

          if (bestPrivateItem) {
            const healthyLinks = (bestPrivateItem.links || []).filter(isConfirmedHealthyLink);
            if (healthyLinks.length > 0) {
              const coveredProviders = new Set(healthyLinks.map((l) => String(l.provider || '').toLowerCase()));
              const missing = requestedTargets.filter((tp) => !coveredProviders.has(tp));
              reusedLibraryItem = bestPrivateItem;
              missingTargets = missing;
              const anchorLink =
                healthyLinks.find((l) => l.status === 'alive' || l.alive === true) || healthyLinks[0];
              selectedSource = {
                title: bestPrivateItem.title,
                shareUrl: anchorLink?.shareUrl || '',
                passcode: anchorLink?.passcode || '',
                provider: anchorLink?.provider || detectNetdiskProvider(anchorLink?.shareUrl || ''),
                alive: Boolean(anchorLink?.alive === true || anchorLink?.status === 'alive') ? true : null,
                fromLibrary: true,
                libraryItemId: bestPrivateItem.id,
                coveredProviders: [...coveredProviders],
              };
            }
          }
          if (!selectedSource && aliveOrUsable.length > 0) {
            const top = aliveOrUsable[0];
            const url = String(top.shareUrl || top.url || '').trim();
            selectedSource = {
              title: String(top.title || query).trim(),
              shareUrl: url,
              passcode: String(top.passcode || top.pwd || '').trim(),
              provider: String(top.provider || detectNetdiskProvider(url) || '').toLowerCase(),
              alive: top.alive ?? null,
              checkStatus: top.checkStatus || (top.alive ? 'alive' : 'unknown'),
              sizeBytes: Number(top.sizeBytes || 0),
              sizeText: String(top.sizeText || ''),
              sourceName: String(top.sourceName || ''),
              fromLibrary: false,
            };
          }

          if (!selectedSource || !selectedSource.shareUrl) {
            steps.searchAndSelect = {
              status: 'failed',
              sourceCount: Array.isArray(searchRes.sourceStats) ? searchRes.sourceStats.length : 0,
              matchedCount: rawCandidates.length,
              checkedCount,
              reason: rawCandidates.length === 0 ? `全网聚合源与私有库均未命中「${query}」相关资源` : '命中候选经测活全部失效',
            };
            steps.relayAndIndex = { status: 'skipped', reason: '无可用存活源链接' };
            steps.pushToSite = { status: 'skipped', reason: '无可用入库条目' };
            steps.generatePromo = { status: 'skipped', reason: '无可用推广链接' };
            return {
              ok: false,
              partial: false,
              query,
              title: customTitle || query,
              steps,
              selectedSource: null,
              libraryItemId: '',
              newLinks: [],
              subItems: [],
              sitePush: null,
              promos: [],
              message: steps.searchAndSelect.reason,
            };
          }

          steps.searchAndSelect = {
            status: 'succeeded',
            sourceCount: Array.isArray(searchRes.sourceStats) ? searchRes.sourceStats.length : 0,
            matchedCount: rawCandidates.length,
            checkedCount,
            reusedLibrary: Boolean(reusedLibraryItem),
            missingTargets,
            selectedSource,
          };

          const resolvedTitle = customTitle || selectedSource.title || query;

          // ========== Step 2：智能双模跨盘转存换链 + 内层子作品索引 + 收录 03 资料库 ==========
          let libraryItem = reusedLibraryItem;
          let newLinks = [];
          let subItems = [];
          let bridgeStrategy = null;
          let relayMode = reusedLibraryItem && missingTargets.length === 0 ? 'reused_library' : '';
          let failedProviders = [];
          let succeededProviders = [];

          // 顺手免登录钻取源链接目录树，提取内层子作品清单供资料库索引（失败不阻断）
          try {
            const inspected = await inspectShareContents({
              shareUrl: selectedSource.shareUrl,
              passcode: selectedSource.passcode || '',
              provider: selectedSource.provider || '',
              pool: this.pool,
              httpClient: this.httpClient,
            });
            if (inspected?.ok && Array.isArray(inspected.items) && inspected.items.length > 0) {
              subItems = extractCleanSubItems(inspected.items, 30);
            }
          } catch {
            // ignore inspect errors
          }

          if (reusedLibraryItem && missingTargets.length === 0) {
            newLinks = (reusedLibraryItem.links || []).filter((l) => l.shareUrl && l.status !== 'dead' && !l.isVoid);
            succeededProviders = [...new Set(newLinks.map((l) => l.provider))];
            // 若指定了 customTitle 或提取到新子作品名，顺手补进资料库
            if (this.library && (customTitle || subItems.length > 0)) {
              const mergedAliases = [...new Set([...(reusedLibraryItem.aliases || []), ...subItems])].slice(0, 60);
              const mergedSubItems = [...new Set([...(reusedLibraryItem.subItems || []), ...subItems])].slice(0, 500);
              libraryItem =
                this.library.updateItem(reusedLibraryItem.id, {
                  ...(customTitle ? { title: customTitle } : {}),
                  ...(subItems.length > 0 ? { aliases: mergedAliases, subItems: mergedSubItems } : {}),
                }) || reusedLibraryItem;
            }
            steps.relayAndIndex = {
              status: 'reused',
              mode: 'reused_library',
              targetProviders: requestedTargets,
              succeededProviders,
              failedProviders: [],
              links: newLinks,
              subItems,
              libraryItemId: libraryItem.id,
              message: `私有收益库已有健康条目并已覆盖全部目标盘（${succeededProviders.join('、')}），直接复用零流量耗时。`,
            };
          } else {
            this._emitTopologyPulse({
              agentActive: true,
              phase: 'tool_call',
              toolName: 'auto_monetize_pipeline',
              stage: 4,
              fromProvider: selectedSource.provider || '',
              toProvider: missingTargets[0] || requestedTargets[0] || 'quark',
              provider: missingTargets[0] || 'quark',
              providers: [selectedSource.provider, ...missingTargets].filter(Boolean),
              label: `流水线 Step 2 · 智能双模跨盘转存换链 (${missingTargets.join('+')})`,
              bytesPerSec: Number(selectedSource.sizeBytes || 0),
            });

            let relayRes = null;
            try {
              if (this.crossDiskBridge) {
                relayRes = await this.crossDiskBridge.bridgeShareToTargets({
                  shareUrl: selectedSource.shareUrl,
                  passcode: selectedSource.passcode || '',
                  sourceProvider: selectedSource.provider || '',
                  targetProviders: missingTargets,
                  title: resolvedTitle,
                  cleanAds: true,
                });
              } else if (this.pool) {
                const single = await this.pool.relayShareUrl({
                  shareUrl: selectedSource.shareUrl,
                  passcode: selectedSource.passcode || '',
                  title: resolvedTitle,
                  cleanAds: true,
                });
                relayRes = single?.ok
                  ? {
                      ok: true,
                      mode: 'same_disk_relay',
                      title: single.title || resolvedTitle,
                      links: [
                        {
                          provider: single.provider,
                          shareUrl: single.shareUrl,
                          passcode: single.passcode || '',
                          accountId: single.accountId || '',
                          status: 'alive',
                          alive: true,
                        },
                      ],
                    }
                  : single;
              } else {
                relayRes = { ok: false, message: '跨盘引擎与号池均未挂载' };
              }
            } catch (err) {
              relayRes = { ok: false, message: String(err?.message || err || '跨盘转存异常') };
            }

            relayMode = String(relayRes?.mode || relayRes?.transferMode || 'cross_disk_bridge');
            bridgeStrategy = relayRes?.bridgeStrategy || null;
            const producedLinks = Array.isArray(relayRes?.links) ? relayRes.links : [];
            const relayFiles = Array.isArray(relayRes?.files) ? relayRes.files : [];
            if (relayFiles.length > 0) {
              subItems = [...new Set([...subItems, ...extractCleanSubItems(relayFiles, 30)])].slice(0, 30);
            }

            const perProv = relayRes?.perProvider && typeof relayRes.perProvider === 'object' ? relayRes.perProvider : {};
            failedProviders = Object.entries(perProv)
              .filter(([, info]) => info && info.ok !== true)
              .map(([p]) => p);
            succeededProviders = [...new Set(producedLinks.map((l) => String(l.provider || '').toLowerCase()).filter(Boolean))];

            if (producedLinks.length > 0 && this.library) {
              if (reusedLibraryItem) {
                libraryItem =
                  this.library.mergeLinksToItem(reusedLibraryItem.id, {
                    links: producedLinks,
                    googleBackupStatus: relayRes?.googleBackupStatus || '',
                    googleBackupPath: relayRes?.googleBackupPath || '',
                  }) || reusedLibraryItem;
                if (customTitle || subItems.length > 0) {
                  const mergedAliases = [...new Set([...(libraryItem.aliases || []), ...subItems])].slice(0, 60);
                  const mergedSubItems = [...new Set([...(libraryItem.subItems || []), ...subItems])].slice(0, 500);
                  libraryItem =
                    this.library.updateItem(libraryItem.id, {
                      ...(customTitle ? { title: customTitle } : {}),
                      ...(subItems.length > 0 ? { aliases: mergedAliases, subItems: mergedSubItems } : {}),
                    }) || libraryItem;
                }
              } else {
                libraryItem = this.library.createItem({
                  title: resolvedTitle,
                  category: category === 'all' ? '' : category,
                  aliases: subItems,
                  subItems,
                  summary: subItems.length > 0 ? `内含：${subItems.slice(0, 8).join('、')}` : '',
                  sourceType: 'auto_monetize_pipeline',
                  sizeBytes: Number(relayRes?.sizeBytes || selectedSource.sizeBytes || 0),
                  fileCount: Number(relayRes?.fileCount || subItems.length || 0),
                  googleBackupStatus: relayRes?.googleBackupStatus || 'none',
                  googleBackupPath: relayRes?.googleBackupPath || '',
                  links: producedLinks,
                });
              }
              if (this.eventBus) {
                this.eventBus.emit('library.update', { action: reusedLibraryItem ? 'updated' : 'created', itemId: libraryItem.id });
              }
              newLinks = libraryItem.links || producedLinks;
              steps.relayAndIndex = {
                status: failedProviders.length > 0 ? 'partial' : 'succeeded',
                mode: relayMode,
                bridgeStrategy,
                targetProviders: missingTargets,
                succeededProviders,
                failedProviders,
                links: newLinks,
                subItems,
                libraryItemId: libraryItem.id,
                message:
                  failedProviders.length > 0
                    ? `已完成 ${succeededProviders.join('、')} 转存并收录入资料库，失败盘：${failedProviders.join('、')}`
                    : `已完成 ${succeededProviders.join('、')} 跨盘转存换链并收录入 03 资料库`,
              };
            } else {
              steps.relayAndIndex = {
                status: 'failed',
                mode: relayMode,
                bridgeStrategy,
                targetProviders: missingTargets,
                succeededProviders: [],
                failedProviders: failedProviders.length > 0 ? failedProviders : missingTargets,
                links: [],
                subItems,
                libraryItemId: reusedLibraryItem?.id || '',
                error: relayRes?.message || relayRes?.errors?.[0]?.message || '跨盘转存未产出有效自有分享链',
              };
            }
          }

          if (!libraryItem) {
            steps.pushToSite = { status: 'skipped', reason: 'Step 2 未产出可入库的自有分享链，已跳过推送' };
            steps.generatePromo = { status: 'skipped', reason: 'Step 2 未产出可推广的自有分享链' };
            return {
              ok: false,
              partial: false,
              query,
              title: resolvedTitle,
              steps,
              selectedSource,
              libraryItemId: '',
              libraryTitle: resolvedTitle,
              newLinks: [],
              subItems,
              sitePush: null,
              promos: [],
              message: `Step 2 跨盘转存失败：${steps.relayAndIndex.error || '请检查目标网盘号池登录状态'}`,
            };
          }

          // ========== Step 3：自动推送至聚合网页 / 外部推送站 ==========
          let sitePush = null;
          if (wantPush) {
            this._emitTopologyPulse({
              agentActive: true,
              phase: 'tool_call',
              toolName: 'auto_monetize_pipeline',
              stage: 5,
              provider: 'hub',
              providers: ['hub', ...succeededProviders],
              label: `流水线 Step 3 · 推送上线至聚合搜盘网页`,
              bytesPerSec: 0,
            });
            if (!this.pushTargets) {
              steps.pushToSite = { status: 'skipped', reason: '外部推送中心未挂载' };
            } else {
              const allTargets = this.pushTargets.listTargets();
              if (allTargets.length === 0) {
                steps.pushToSite = { status: 'skipped', reason: '尚未配置外部推送站点' };
              } else {
                let resolved = resolvePushTargetForAgent(allTargets, {
                  targetName: targetSiteName || '禾杨智绘 · 聚合搜盘',
                });
                if ((!resolved.target || resolved.disabled) && !targetSiteName) {
                  resolved = resolvePushTargetForAgent(allTargets, {});
                }
                if (!resolved.target || resolved.disabled) {
                  steps.pushToSite = {
                    status: 'failed',
                    reason: resolved.reason || '未找到已启用的外部推送站点',
                  };
                } else {
                  const safeTarget = sanitizePushTargetForAgent(resolved.target);
                  const pushRes = await this.pushTargets.pushLibraryItem(libraryItem.id, { targetId: resolved.target.id });
                  const delivery = Array.isArray(pushRes?.deliveries) ? pushRes.deliveries[0] : null;
                  sitePush = {
                    ok: Boolean(pushRes?.ok),
                    written: Boolean(pushRes?.ok),
                    target: safeTarget,
                    httpStatus: delivery?.httpStatus ?? null,
                    siteResponse: delivery?.response ?? null,
                    message: delivery?.message || pushRes?.message || '',
                  };
                  steps.pushToSite = {
                    status: pushRes?.ok ? 'succeeded' : 'failed',
                    target: safeTarget,
                    httpStatus: sitePush.httpStatus,
                    written: sitePush.written,
                    message: sitePush.message,
                  };
                }
              }
            }
          }

          // ========== Step 4：多平台高定推广文案生成 ==========
          this._emitTopologyPulse({
            agentActive: true,
            phase: 'tool_call',
            toolName: 'auto_monetize_pipeline',
            stage: 5,
            provider: 'hub',
            providers: succeededProviders.length > 0 ? succeededProviders : requestedTargets,
            label: `流水线 Step 4 · 生成多平台爆款推广文案 (${promoPlatforms.join('/')})`,
            bytesPerSec: 0,
          });

          const promoPlatformLabelMap = {
            xiaohongshu: '小红书种草文案',
            qq_group: 'QQ 群直达文案',
            community: '通用多盘社群文案',
            wechat: '微信朋友圈 / 群推文案',
            zhihu: '知乎专栏文案',
            bilibili: 'B 站简介文案',
            tieba: '贴吧顶楼合集文案',
            weibo: '微博短推文案',
            qq_channel: '腾讯频道文案',
          };
          const promoTemplatePlatforms = new Set([
            'qq_group',
            'tieba',
            'weibo',
            'zhihu',
            'qq_channel',
            'bilibili',
            'xiaohongshu',
            'douyin',
            'xianyu',
          ]);
          const promos = [];
          const promoBlockedErrors = [];
          for (const plat of promoPlatforms) {
            let text = '';
            let wasBlocked = false;
            if (this.promoManager && promoTemplatePlatforms.has(plat)) {
              try {
                const rendered = this.promoManager.renderPromo({ platform: plat, itemIds: [libraryItem.id] });
                if (rendered?.blocked || rendered?.ok === false) {
                  wasBlocked = true;
                  promoBlockedErrors.push({ platform: plat, code: rendered.code, message: rendered.message });
                } else if (rendered?.ok && rendered.text) {
                  text = String(rendered.text).trim();
                }
              } catch {
                // fallback to library.generatePromoCopy
              }
            }
            if (!text && !wasBlocked && this.library) {
              const gen = this.library.generatePromoCopy({
                itemIds: [libraryItem.id],
                platform: plat === 'community' ? '' : plat,
                style: plat,
              });
              if (gen?.blocked || gen?.ok === false) {
                promoBlockedErrors.push({ platform: plat, code: gen.code, message: gen.message });
              } else {
                text = String(gen?.text || '').trim();
              }
            }
            if (text) {
              promos.push({
                platform: plat,
                label: promoPlatformLabelMap[plat] || plat,
                text,
              });
            }
          }
          steps.generatePromo = {
            status: promos.length > 0 ? 'succeeded' : 'failed',
            platforms: promos.map((p) => p.platform),
            count: promos.length,
            ...(promoBlockedErrors.length > 0 ? { blocked: promoBlockedErrors } : {}),
          };

          // ========== Step 5：完整结构化战报回执 ==========
          const pushFailed = wantPush && steps.pushToSite.status === 'failed';
          const partial =
            steps.relayAndIndex.status === 'partial' ||
            pushFailed ||
            promos.length < promoPlatforms.length;

          return {
            ok: true,
            partial,
            query,
            title: libraryItem.title,
            steps,
            selectedSource,
            libraryItemId: libraryItem.id,
            libraryTitle: libraryItem.title,
            newLinks: (libraryItem.links || newLinks).map((l) => {
              const copy = {
                provider: l.provider,
                shareUrl: l.shareUrl,
                status: l.status || 'alive',
              };
              if (l.passcode) copy.passcode = l.passcode;
              else copy.noPasscodeRequired = true;
              return copy;
            }),
            subItems,
            sitePush,
            promos,
            summary: [
              `「${libraryItem.title}」全自动变现流水线执行完毕`,
              `入库 ID：${libraryItem.id}（${(libraryItem.links || newLinks).length} 条有效网盘链）`,
              sitePush?.ok
                ? `已推送上线至「${sitePush.target?.name || '聚合站'}」`
                : steps.pushToSite.status === 'skipped'
                  ? `聚合站推送：${steps.pushToSite.reason || '已跳过'}`
                  : `聚合站推送失败：${steps.pushToSite.reason || steps.pushToSite.message || '请检查站点配置'}`,
              `已产出 ${promos.length} 套成品推广文案（${promos.map((p) => p.label).join(' / ')}）`,
            ].join('；'),
          };
        },
      },
    ];
  }

  getToolSpecs() {
    return this._tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  _resolveRawProfiles(raw = {}) {
    const existingProfiles = raw.profiles && typeof raw.profiles === 'object' ? raw.profiles : {};
    const legacyPreset = raw.providerPreset && AGENT_PRESETS[raw.providerPreset] ? raw.providerPreset : 'magpie';
    const normModels = (arr) =>
      Array.isArray(arr)
        ? [...new Set(arr.map((m) => String(typeof m === 'object' && m !== null ? m.id || m.name || '' : m || '').trim()).filter(Boolean))]
        : [];
    const out = {};
    for (const key of Object.keys(AGENT_PRESETS)) {
      const def = AGENT_PRESETS[key];
      const saved = existingProfiles[key] && typeof existingProfiles[key] === 'object' ? existingProfiles[key] : null;
      if (saved) {
        out[key] = {
          baseUrl: trimTrailingSlash(String(saved.baseUrl ?? def.baseUrl).trim()),
          model: String(saved.model ?? '').trim(),
          apiKeyEnc: String(saved.apiKeyEnc || ''),
          apiKeyMasked: String(saved.apiKeyMasked || saved.apiKeyHint || ''),
          availableModels: normModels(saved.availableModels),
          connected: typeof saved.connected === 'boolean' ? saved.connected : null,
          lastTestedAt: String(saved.lastTestedAt || ''),
        };
      } else if (key === legacyPreset && (raw.baseUrl || raw.model || raw.apiKeyEnc)) {
        out[key] = {
          baseUrl: trimTrailingSlash(String(raw.baseUrl ?? def.baseUrl).trim()),
          model: String(raw.model || '').trim(),
          apiKeyEnc: String(raw.apiKeyEnc || ''),
          apiKeyMasked: String(raw.apiKeyMasked || raw.apiKeyHint || ''),
          availableModels: normModels(raw.availableModels),
          connected: typeof raw.connected === 'boolean' ? raw.connected : null,
          lastTestedAt: String(raw.lastTestedAt || ''),
        };
      } else {
        out[key] = {
          baseUrl: trimTrailingSlash(def.baseUrl),
          model: '',
          apiKeyEnc: '',
          apiKeyMasked: '',
          availableModels: [],
          connected: null,
          lastTestedAt: '',
        };
      }
    }
    return out;
  }

  getConfig() {
    const raw = this.db.getPreference('agent') || {};
    const activePreset = raw.providerPreset && AGENT_PRESETS[raw.providerPreset] ? raw.providerPreset : 'magpie';
    const rawProfiles = this._resolveRawProfiles(raw);
    const activeSlot = rawProfiles[activePreset] || rawProfiles.magpie;

    const publicProfiles = {};
    for (const [k, slot] of Object.entries(rawProfiles)) {
      publicProfiles[k] = {
        baseUrl: slot.baseUrl || '',
        model: slot.model || '',
        hasApiKey: Boolean(slot.apiKeyEnc),
        apiKeyHint: slot.apiKeyMasked || '',
        apiKeyMasked: slot.apiKeyMasked || '',
        availableModels: Array.isArray(slot.availableModels) ? [...slot.availableModels] : [],
        connected: typeof slot.connected === 'boolean' ? slot.connected : null,
        lastTestedAt: slot.lastTestedAt || '',
      };
    }

    return {
      providerPreset: activePreset,
      baseUrl: activeSlot.baseUrl || '',
      model: activeSlot.model || '',
      hasApiKey: Boolean(activeSlot.apiKeyEnc),
      apiKeyHint: activeSlot.apiKeyMasked || '',
      apiKeyMasked: activeSlot.apiKeyMasked || '',
      availableModels: Array.isArray(activeSlot.availableModels) ? [...activeSlot.availableModels] : [],
      connected: typeof activeSlot.connected === 'boolean' ? activeSlot.connected : null,
      lastTestedAt: activeSlot.lastTestedAt || '',
      temperature: Number(raw.temperature ?? 0.2),
      maxSteps: Number(raw.maxSteps || 6),
      profiles: publicProfiles,
      presets: Object.values(AGENT_PRESETS),
    };
  }

  saveConfig(patch = {}) {
    return this.updateConfig(patch);
  }

  updateConfig(patch = {}) {
    const current = this.db.getPreference('agent') || {};
    const profiles = this._resolveRawProfiles(current);
    const presetKey =
      patch.providerPreset && AGENT_PRESETS[patch.providerPreset]
        ? patch.providerPreset
        : current.providerPreset && AGENT_PRESETS[current.providerPreset]
          ? current.providerPreset
          : 'magpie';
    const preset = AGENT_PRESETS[presetKey];

    // 可选同时保存其他槽位传入的 profiles 补丁（绝不丢失任何非当前槽位的加密密钥与已探测模型列表）
    if (patch.profiles && typeof patch.profiles === 'object') {
      for (const [k, pSlot] of Object.entries(patch.profiles)) {
        if (!AGENT_PRESETS[k] || !pSlot || typeof pSlot !== 'object') continue;
        const prev = profiles[k];
        let nextEnc = prev.apiKeyEnc || '';
        let nextMask = prev.apiKeyMasked || '';
        if (pSlot.clearApiKey === true) {
          nextEnc = '';
          nextMask = '';
        } else if (typeof pSlot.apiKey === 'string' && pSlot.apiKey.trim()) {
          const cleanK = pSlot.apiKey.trim();
          nextEnc = this.vault.encrypt(cleanK);
          nextMask = buildCredentialHint(cleanK);
        }
        profiles[k] = {
          baseUrl: pSlot.baseUrl !== undefined ? trimTrailingSlash(String(pSlot.baseUrl).trim()) : prev.baseUrl,
          model: pSlot.model !== undefined ? String(pSlot.model).trim() : prev.model,
          apiKeyEnc: nextEnc,
          apiKeyMasked: nextMask,
          availableModels: Array.isArray(pSlot.availableModels)
            ? [...new Set(pSlot.availableModels.map((x) => String(x || '').trim()).filter(Boolean))]
            : prev.availableModels || [],
          connected: typeof pSlot.connected === 'boolean' ? pSlot.connected : prev.connected ?? null,
          lastTestedAt: pSlot.lastTestedAt !== undefined ? String(pSlot.lastTestedAt || '') : prev.lastTestedAt || '',
        };
      }
    }

    const prevSlot = profiles[presetKey];
    const nextBaseUrl =
      patch.baseUrl !== undefined
        ? String(patch.baseUrl).trim()
        : prevSlot.baseUrl || '';

    let apiKeyEnc = prevSlot.apiKeyEnc || '';
    let apiKeyMasked = prevSlot.apiKeyMasked || '';
    if (patch.clearApiKey === true) {
      apiKeyEnc = '';
      apiKeyMasked = '';
    } else if (patch.apiKey !== undefined) {
      const k = String(patch.apiKey || '').trim();
      if (k) {
        apiKeyEnc = this.vault.encrypt(k);
        apiKeyMasked = buildCredentialHint(k);
      } else if (patch.providerPreset === undefined || patch.providerPreset === current.providerPreset) {
        // 明确在当前槽传空串 apiKey="" 且非切槽动作时清空（兼容历史单测）
        apiKeyEnc = '';
        apiKeyMasked = '';
      }
    }

    const nextModel = patch.model !== undefined ? String(patch.model).trim() : prevSlot.model || '';
    const finalSlot = {
      baseUrl: trimTrailingSlash(nextBaseUrl || ''),
      model: nextModel,
      apiKeyEnc,
      apiKeyMasked,
      availableModels: Array.isArray(prevSlot.availableModels) ? [...prevSlot.availableModels] : [],
      connected: typeof prevSlot.connected === 'boolean' ? prevSlot.connected : null,
      lastTestedAt: prevSlot.lastTestedAt || '',
    };
    profiles[presetKey] = finalSlot;

    const updated = {
      providerPreset: presetKey,
      baseUrl: finalSlot.baseUrl,
      model: finalSlot.model,
      apiKeyEnc: finalSlot.apiKeyEnc,
      apiKeyHint: finalSlot.apiKeyMasked,
      apiKeyMasked: finalSlot.apiKeyMasked,
      profiles,
      temperature: patch.temperature !== undefined ? Math.max(0, Math.min(1.5, Number(patch.temperature))) : Number(current.temperature ?? 0.2),
      maxSteps: patch.maxSteps !== undefined ? Math.max(1, Math.min(12, Number(patch.maxSteps))) : Number(current.maxSteps || 6),
    };
    this.db.setPreference('agent', updated);
    return this.getConfig();
  }

  _getAuthHeaders(rawConfig) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    let apiKey = String(rawConfig.rawApiKey || '').trim();
    if (!apiKey && rawConfig.apiKeyEnc) {
      try {
        apiKey = this.vault.decrypt(rawConfig.apiKeyEnc);
      } catch {
        apiKey = '';
      }
    }
    if (apiKey) {
      headers.Authorization = /^Bearer\s+/i.test(apiKey) ? apiKey : `Bearer ${apiKey}`;
    } else if (/127\.0\.0\.1|localhost/i.test(rawConfig.baseUrl || '')) {
      // 本机免鉴权网关兼容占位（未配置密钥时使用）
      headers.Authorization = 'Bearer magpie-local-free';
    }
    return headers;
  }

  /**
   * 探测指定预设槽位或当前激活槽位的模型网关连通性与可用模型列表：
   * - 严格按槽位隔离持久化 `profiles[targetPreset].availableModels` / `connected` / `lastTestedAt`；
   * - 绝不覆盖当前全局激活槽 `providerPreset`，也绝不污染另外两个预设槽！
   */
  async probeModelGateway({ overrideConfig = null, persistToSlot = true } = {}) {
    const current = this.db.getPreference('agent') || {};
    const profiles = this._resolveRawProfiles(current);
    const activePreset = current.providerPreset && AGENT_PRESETS[current.providerPreset] ? current.providerPreset : 'magpie';
    const reqPreset = String(overrideConfig?.providerPreset || overrideConfig?.provider || '').trim().toLowerCase();
    const targetPreset = reqPreset && AGENT_PRESETS[reqPreset] ? reqPreset : activePreset;
    const slot = profiles[targetPreset] || profiles.magpie;
    const presetMeta = AGENT_PRESETS[targetPreset];

    const effectiveBaseUrl = trimTrailingSlash(
      String(overrideConfig?.baseUrl !== undefined ? overrideConfig.baseUrl : slot.baseUrl || '').trim()
    );
    const effectiveModel = String(overrideConfig?.model !== undefined ? overrideConfig.model : slot.model || '').trim();
    const clearKey = overrideConfig?.clearApiKey === true;
    const rawApiKey = !clearKey && typeof overrideConfig?.apiKey === 'string' && overrideConfig.apiKey.trim()
      ? overrideConfig.apiKey.trim()
      : '';
    const effectiveApiKeyEnc = clearKey || rawApiKey ? '' : (overrideConfig?.apiKeyEnc || slot.apiKeyEnc || '');

    const persistSlotResult = (okFlag, modelsArr) => {
      if (!persistToSlot) return this.getConfig();
      const testedAt = nowIso();
      const dedupModels = [...new Set((modelsArr || []).map((x) => String(x || '').trim()).filter(Boolean))];
      profiles[targetPreset] = {
        ...slot,
        availableModels: okFlag ? dedupModels : (slot.availableModels || []),
        connected: Boolean(okFlag),
        lastTestedAt: testedAt,
      };
      const activeSlot = profiles[activePreset] || profiles.magpie;
      this.db.setPreference('agent', {
        ...current,
        providerPreset: activePreset,
        baseUrl: activeSlot.baseUrl,
        model: activeSlot.model,
        apiKeyEnc: activeSlot.apiKeyEnc,
        apiKeyHint: activeSlot.apiKeyMasked,
        apiKeyMasked: activeSlot.apiKeyMasked,
        profiles,
      });
      return this.getConfig();
    };

    if (!effectiveBaseUrl) {
      const cfg = persistSlotResult(false, []);
      return {
        ok: false,
        reachable: false,
        preset: targetPreset,
        providerPreset: targetPreset,
        baseUrl: '',
        models: [],
        availableModels: [],
        selectedModel: effectiveModel,
        connected: false,
        lastTestedAt: cfg.profiles[targetPreset]?.lastTestedAt || '',
        profiles: cfg.profiles,
        config: cfg,
        message: '请先填写模型网关 Base URL（例如 https://api.openai.com/v1）',
      };
    }

    const headers = this._getAuthHeaders({ baseUrl: effectiveBaseUrl, rawApiKey, apiKeyEnc: effectiveApiKeyEnc });
    try {
      const res = await this.httpClient(`${effectiveBaseUrl}/models`, {
        method: 'GET',
        headers,
        timeoutMs: 8000,
      });
      const parsed = await readHttpResponse(res);
      if (!parsed.ok) {
        const cfg = persistSlotResult(false, []);
        return {
          ok: false,
          reachable: false,
          preset: targetPreset,
          providerPreset: targetPreset,
          baseUrl: effectiveBaseUrl,
          status: parsed.status,
          models: [],
          availableModels: [],
          selectedModel: effectiveModel,
          connected: false,
          lastTestedAt: cfg.profiles[targetPreset]?.lastTestedAt || '',
          profiles: cfg.profiles,
          config: cfg,
          message: `模型网关返回 HTTP ${parsed.status}`,
        };
      }
      const rawList = Array.isArray(parsed.json?.data)
        ? parsed.json.data
        : Array.isArray(parsed.json?.models)
          ? parsed.json.models
          : [];
      const models = [...new Set(rawList.map((m) => String(m?.id || m?.name || m || '').trim()).filter(Boolean))];
      const modelExists = effectiveModel ? models.includes(effectiveModel) : null;
      let probeMessage = '';
      if (!effectiveModel) {
        probeMessage = models.length
          ? `网关已连通，拉取到 ${models.length} 个模型，请手动点选一个模型后再保存`
          : '网关已连通，但未返回可用模型列表，请手动输入模型名称后再保存';
      } else if (models.length > 0 && !modelExists) {
        probeMessage = `网关已连通（共 ${models.length} 个模型），但当前模型 "${effectiveModel}" 不在返回列表中，请核对模型名或从列表重新点选`;
      } else if (models.length === 0) {
        probeMessage = `网关已连通，但未返回模型列表；已原样保留当前配置模型 "${effectiveModel}"`;
      } else {
        probeMessage = `网关已连通，模型 "${effectiveModel}" 可用`;
      }

      const cfg = persistSlotResult(true, models);
      return {
        ok: true,
        reachable: true,
        preset: targetPreset,
        providerPreset: targetPreset,
        baseUrl: effectiveBaseUrl,
        models,
        availableModels: models,
        selectedModel: effectiveModel,
        modelExists,
        connected: true,
        lastTestedAt: cfg.profiles[targetPreset]?.lastTestedAt || '',
        profiles: cfg.profiles,
        config: cfg,
        message: probeMessage,
      };
    } catch (err) {
      const cfg = persistSlotResult(false, []);
      return {
        ok: false,
        reachable: false,
        preset: targetPreset,
        providerPreset: targetPreset,
        baseUrl: effectiveBaseUrl,
        models: [],
        availableModels: [],
        selectedModel: effectiveModel,
        connected: false,
        lastTestedAt: cfg.profiles[targetPreset]?.lastTestedAt || '',
        profiles: cfg.profiles,
        config: cfg,
        message: `无法连接模型网关 (${effectiveBaseUrl}): ${String(err?.message || err)}`,
      };
    }
  }

  /** 按指定槽位独立测试连通性（POST /api/agent/test），不覆盖全局激活槽，只更新目标槽 availableModels/connected */
  async testSlotConnection(input = {}) {
    return this.probeModelGateway({ overrideConfig: input || {}, persistToSlot: true });
  }

  listSessions({ limit = 30 } = {}) {
    const rows = this.db.db
      .prepare('SELECT * FROM agent_sessions ORDER BY updated_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(100, Number(limit || 30))));
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      model: r.model,
      providerUrl: r.provider_url,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getSessionWithMessages(sessionId) {
    const row = this.db.db.prepare('SELECT * FROM agent_sessions WHERE id = ?').get(sessionId);
    if (!row) return null;
    const msgs = this.db.db
      .prepare('SELECT * FROM agent_messages WHERE session_id = ? ORDER BY created_at ASC')
      .all(sessionId)
      .map((m) => ({
        id: m.id,
        sessionId: m.session_id,
        role: m.role,
        content: m.content,
        toolCalls: safeJsonParse(m.tool_calls_json, []),
        toolName: m.tool_name,
        toolResult: safeJsonParse(m.tool_result_json, null),
        createdAt: m.created_at,
      }));
    return {
      id: row.id,
      title: row.title,
      model: row.model,
      providerUrl: row.provider_url,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messages: msgs,
    };
  }

  deleteSession(sessionId) {
    const row = this.db.db.prepare('SELECT id FROM agent_sessions WHERE id = ?').get(sessionId);
    if (!row) return false;
    this.db.db.prepare('DELETE FROM agent_sessions WHERE id = ?').run(sessionId);
    return true;
  }

  _saveMessage({ sessionId, role, content = '', toolCalls = [], toolName = '', toolResult = null }) {
    const id = createId('msg');
    const ts = nowIso();
    this.db.db
      .prepare(
        `INSERT INTO agent_messages (id, session_id, role, content, tool_calls_json, tool_name, tool_result_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, sessionId, role, String(content || ''), JSON.stringify(toolCalls || []), String(toolName || ''), JSON.stringify(toolResult), ts);
    this.db.db.prepare('UPDATE agent_sessions SET updated_at = ? WHERE id = ?').run(ts, sessionId);
    return id;
  }

  async _callChatCompletions({ baseUrl, headers, model, messages, temperature, tools = null }) {
    const body = {
      model,
      messages,
      temperature,
      stream: false,
    };
    if (tools && tools.length > 0) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    const raw = await this.httpClient(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      timeoutMs: 45000,
    });
    return readHttpResponse(raw);
  }

  /**
   * 执行完整多轮真 AI Agent 对话与真实工具调用。
   */
  async chat({ sessionId = '', message = '', model: overrideModel = '' } = {}) {
    const userText = String(message || '').trim();
    if (!userText) {
      return { ok: false, code: 'EMPTY_MESSAGE', message: '消息内容不能为空' };
    }

    // 统一配置唯一真相源：100% 从 getConfig() / profiles[activePreset] 读取当前激活槽位配置，严禁再读扁平顶层字段
    const cfg = this.getConfig();
    const activePreset = cfg.providerPreset;
    const rawPref = this.db.getPreference('agent') || {};
    const rawProfiles = this._resolveRawProfiles(rawPref);
    const activeRawSlot = rawProfiles[activePreset] || {};
    const activePublicSlot = cfg.profiles?.[activePreset] || {};

    const baseUrl = trimTrailingSlash(activePublicSlot.baseUrl || '');
    const activeModel = String(overrideModel || activePublicSlot.model || '').trim();

    if (!baseUrl || !activeModel) {
      const errMsg = '当前通道尚未填写接口地址或选定具体模型，请先前往『06 系统设置 → AI 领航副驾驶』选择模型并保存';
      return {
        ok: false,
        code: 'MODEL_NOT_CONFIGURED',
        message: errMsg,
        error: errMsg,
        trace: [],
      };
    }

    const headers = this._getAuthHeaders({
      baseUrl,
      apiKeyEnc: String(activeRawSlot.apiKeyEnc || ''),
    });
    const maxSteps = Math.max(1, Math.min(12, Number(cfg.maxSteps || 6)));
    const temperature = Number(cfg.temperature ?? 0.2);

    // 创建或复用会话
    let sid = String(sessionId || '').trim();
    const existingSession = sid ? this.db.db.prepare('SELECT id FROM agent_sessions WHERE id = ?').get(sid) : null;
    if (!existingSession) {
      sid = createId('ses');
      const ts = nowIso();
      this.db.db
        .prepare('INSERT INTO agent_sessions (id, title, model, provider_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(sid, userText.slice(0, 32), activeModel, baseUrl, ts, ts);
    }

    this._saveMessage({ sessionId: sid, role: 'user', content: userText });

    const baseSystemPrompt = [
      '你是《禾杨云盘工坊》的真 AI 领航调度官，用简洁专业的简体中文回答用户问题并真实调度工具完成网盘业务操作。',
      '安全红线：绝对禁止尝试读取、泄露或外发本机私密隔离舱数据；严禁凭空编造网盘链接、空间容量或执行结果。',
      '输出规范：最终回答请仅使用纯简体中文与标准 Markdown（标题、无序列表、粗体），严禁输出 <badge>、<escape>、<row>、<grid>、<box>、<title> 等任何 XML/HTML/JSX 伪标签。',
      '推广文案输出铁律：当用户请求生成、润色或输出推广文案/种草笔记/社群发帖文案时，必须将完整成品推广文案原样包裹在 ```promo 代码块中呈现（每套风格或每份资料独立一块，保留吸引人开头、核心卖点、多网盘领取链接及话题标签），方便前端渲染一键复制卡片；严禁把成品文案压缩成“两条链接+统计表”！',
      '无提取码铁律：夸克等免提取码链接只要工具结果未返回非空 passcode（或标有 noPasscodeRequired: true），严禁在文案中出现“提取码”三个字（绝不允许写“提取码：资料库未提供 / 无 / 暂无 / 免填”），直接输出干净链接即可；仅当工具明确返回非空提取码（如百度 4 位码）时才附带“提取码：xxxx”。',
      '文案质感铁律：严禁往成品推广文案里塞入“并非本次核验 / 不代表实时更新 / 请支持正版 / 仅限授权范围 / 免责声明”等扫兴浇冷水废话，保持自然、高转化、拿来就能直接发小红书/微信群/朋友圈的精致质感。',
      '外部推送站点铁律：系统已内置 list_push_targets 与 push_to_external_site 真实工具。凡用户要求「把资料推给聚合网页 / 推给禾杨智绘·聚合搜盘 / 同步到外部站 / 投稿到导航站」，必须先调用 list_push_targets 查看已配置的外部站点（如「禾杨智绘 · 聚合搜盘」），再调用 push_to_external_site 执行真实推送并汇报目标站名、成功/失败数量及站点回执；严禁声称“没有该网站的专用投稿接口”或“不支持推送”！',
      '资源标题尊重铁律：当用户明确指定资源名称并要求入库或发布推送（即使网盘原分享名是编号如 永04-000345），应直接按用户指定的正式名称传入 title 执行工具调用（必要时在回执中温和提示确认），严禁因原分享名为编号而死板拒绝调用工具。',
      '全自动一键变现流水线铁律：系统已内置旗舰工具 auto_monetize_pipeline。凡用户说「帮我一键搜索 XXX、转存分享、推聚合网页并生成推广文案」或要求「一条龙搜盘转存+推聚合站+写文案 / 全自动变现」时，必须直接调用 auto_monetize_pipeline 一条龙完成【多源搜盘测活选优 → 智能双模跨盘转存入库 → 推送至聚合网页 → 生成多平台成品推广文案】全部 5 大环节，绝不中途推诿、拆分甩锅给用户或停在半路！拿到战报回执后，汇报各步结果并将 promos 中的每套成品文案原样放入独立 ```promo 代码块便于一键复制。',
    ].join('\n');

    const reactToolsBrief = this._tools
      .map((t) => {
        const propKeys = Object.keys(t.parameters?.properties || {});
        return `- ${t.name}(${propKeys.join(', ')}): ${t.description}`;
      })
      .join('\n');

    const reactSystemPrompt = [
      baseSystemPrompt,
      '',
      '【文本 JSON 指令调度协议 — 请严格遵守】',
      '本工作台宿主程序通过解析你输出的 JSON 文本来代你执行真实后端操作（无需原生 Function Calling 接口）。',
      '只要用户的请求涉及查询、巡检、搜索、测活、换链、扫描、上传、清理、热文件夹、推送外部聚合网页/站点、一键全自动搜盘转存推站写文案（直接调用 auto_monetize_pipeline）或修改本地/跨盘策略，你必须立刻只输出一条合法 JSON 指令，由宿主真实执行并在下一条消息将结果回传给你。',
      '格式：{"tool":"工具名","arguments":{}}',
      '示例1：当用户说“查看号池总览”时，你只需回复：{"tool":"pool_overview","arguments":{}}',
      '示例2：当用户说“帮我一键搜索 Python 自动化课件、转存分享、推聚合网页并生成推广文案”时，你只需回复：{"tool":"auto_monetize_pipeline","arguments":{"query":"Python 自动化课件","pushToSite":true}}',
      '严禁在未输出 JSON 指令前声称“没有接口”或“暂不可调用”。拿到宿主回传的真实结果后，再用简洁纯中文 Markdown 总结给用户。',
      '',
      '可用工具清单：',
      reactToolsBrief,
    ].join('\n');

    const openAiTools = this._tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));

    const toolNames = this._tools.map((t) => t.name);
    const preferReact = shouldPreferReactMode({
      providerPreset: activePreset,
      baseUrl,
      model: activeModel,
    });

    // 载入最近历史上下文（最多 10 条用户/助手消息）
    const historyRows = this.db.db
      .prepare("SELECT role, content FROM agent_messages WHERE session_id = ? AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT 10")
      .all(sid)
      .reverse();

    let useNativeTools = !preferReact;
    let toolsRejectRetried = false;
    let silentDropRetried = false;
    let reactNudgeRetried = false;

    const messages = [
      { role: 'system', content: useNativeTools ? baseSystemPrompt : reactSystemPrompt },
      ...historyRows.map((h) => ({ role: h.role, content: h.content })),
    ];

    const trace = [];
    let finalAnswer = '';

    try {
      this._emitTopologyPulse({
        agentActive: true,
        phase: 'thinking',
        sessionId: sid,
        toolName: '',
        stage: 1,
        provider: 'hub',
        providers: ['quark', 'baidu', 'uc', 'aliyun'],
        label: 'AI 领航规划调度',
        bytesPerSec: 0,
      });

      for (let step = 0; step < maxSteps; step++) {
        this._emit({
          sessionId: sid,
          type: 'thinking',
          step: step + 1,
          model: activeModel,
          mode: useNativeTools ? 'native_tools' : 'react_json_fallback',
          message: `第 ${step + 1} 轮分析中...`,
        });
        this._emitTopologyPulse({
          agentActive: true,
          phase: 'thinking',
          sessionId: sid,
          toolName: '',
          stage: step === 0 ? 1 : 2,
          provider: 'hub',
          providers: ['quark', 'baidu', 'uc', 'aliyun'],
          label: `第 ${step + 1} 轮推理规划`,
          bytesPerSec: 0,
        });

        let res;
        try {
          res = await this._callChatCompletions({
            baseUrl,
            headers,
            model: activeModel,
            messages,
            temperature,
            tools: useNativeTools ? openAiTools : null,
          });
        } catch (err) {
          const errMsg = `无法连接当前通道的模型网关 (${baseUrl})：${String(err?.message || err)}。请前往「06 系统设置 → AI 领航副驾驶」确认接口地址、服务状态或切换模型通道。`;
          this._emit({ sessionId: sid, type: 'error', message: errMsg });
          return { ok: false, sessionId: sid, model: activeModel, error: errMsg, trace };
        }

        // 降级路径 A：仅当上游 400/422/500 错误消息明确指向不支持 tools/tool_choice/function_calling 时才切严格 JSON ReAct 重试 1 次（排除通用 invalid_request_error 误判）
        if (!res.ok && useNativeTools && !toolsRejectRetried && (res.status === 400 || res.status === 422 || res.status === 500)) {
          const rawErrMsg = res.json?.error?.message ?? res.json?.message ?? res.text ?? '';
          const rawErrCode = res.json?.error?.code ?? res.json?.code ?? '';
          const errDetail = `${rawErrCode} ${rawErrMsg}`.toLowerCase();
          const mentionsToolParam = /(?:^|[^a-z0-9])(?:tools|tool_choice|tool[_\s-]?use|tool[_\s-]?calling|function[_\s-]?calling|functions)(?:$|[^a-z0-9])/i.test(errDetail);
          const indicatesUnsupported = /(?:unsupported|not[\s_]+support(?:ed)?|doesn'?t[\s_]+support|does[\s_]+not[\s_]+support|no\s+endpoints?\s+found\s+that\s+support|(?:unknown|unrecognized|unexpected|invalid|disallowed|unsupported)\s+(?:request\s+)?(?:field|param(?:eter)?|argument|property|key|option)|extra[\s_]+(?:inputs|fields)[\s_]+(?:are[\s_]+)?not[\s_]+permitted|not[\s_]+(?:permitted|allowed)|disabled|unavailable|不支持|不兼容|未开启工具|禁用|不允许)/i.test(errDetail);
          if (mentionsToolParam && indicatesUnsupported) {
            toolsRejectRetried = true;
            useNativeTools = false;
            messages[0] = { role: 'system', content: reactSystemPrompt };
            this._emit({ sessionId: sid, type: 'thinking', step: step + 1, message: '模型不支持原生 tools 参数，已自动切换为严格 JSON ReAct 工具模式重试' });
            step--;
            continue;
          }
        }

        if (!res.ok || !res.json) {
          const errMsg = `模型接口异常 HTTP ${res.status}：${String(res.json?.error?.message || res.text || '').slice(0, 240)}`;
          this._emit({ sessionId: sid, type: 'error', message: errMsg });
          return { ok: false, sessionId: sid, model: activeModel, error: errMsg, trace };
        }

        const choice = res.json?.choices?.[0];
        const msg = choice?.message || {};
        const cleaned = sanitizeModelOutput(msg.content || '');
        if (cleaned.thinking) {
          this._emit({ sessionId: sid, type: 'thinking', step: step + 1, content: cleaned.thinking });
        }

        // 情况 1：原生 OpenAI tool_calls
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
          messages.push({
            role: 'assistant',
            content: cleaned.content || '',
            tool_calls: msg.tool_calls,
          });

          for (const tc of msg.tool_calls) {
            const toolName = String(tc.function?.name || '').trim();
            const rawArgStr = sanitizeModelOutput(tc.function?.arguments || '{}').content;
            const parsedArgs = safeJsonParse(rawArgStr, {});
            const tool = this._tools.find((t) => t.name === toolName);
            const preTopo = this._resolveToolTopology(toolName, parsedArgs, null);

            this._emit({ sessionId: sid, type: 'tool_call', step: step + 1, toolName, arguments: parsedArgs, label: preTopo.label, stage: preTopo.stage });
            this._emitTopologyPulse({
              agentActive: true,
              phase: 'tool_call',
              sessionId: sid,
              toolName,
              ...preTopo,
              bytesPerSec: 0,
            });

            let toolResult;
            if (!tool) {
              toolResult = { ok: false, error: `未知或受限工具: ${toolName}` };
            } else {
              try {
                toolResult = await tool.execute(parsedArgs);
              } catch (e) {
                toolResult = { ok: false, error: String(e?.message || e) };
              }
            }

            const postTopo = this._resolveToolTopology(toolName, parsedArgs, toolResult);
            this._saveMessage({ sessionId: sid, role: 'tool', content: JSON.stringify(toolResult), toolName, toolResult });
            this._emit({ sessionId: sid, type: 'tool_result', step: step + 1, toolName, result: toolResult, label: postTopo.label, stage: postTopo.stage });
            this._emitTopologyPulse({
              agentActive: true,
              phase: 'tool_result',
              sessionId: sid,
              toolName,
              ...postTopo,
              label: `${postTopo.label} · 已完成`,
              bytesPerSec: Number(toolResult?.sizeBytes || 0),
            });
            trace.push({ step: step + 1, mode: 'native', toolName, arguments: parsedArgs, result: toolResult });

            messages.push({
              role: 'tool',
              tool_call_id: tc.id || createId('call'),
              name: toolName,
              content: JSON.stringify(toolResult).slice(0, 12000),
            });
          }
          continue;
        }

        // 情况 2：ReAct JSON 文本工具调用解析（直接命中或降级命中）
        const reactCall = parseReactToolCall(cleaned.content, toolNames);
        if (reactCall) {
          const tool = this._tools.find((t) => t.name === reactCall.name);
          const preTopo = this._resolveToolTopology(reactCall.name, reactCall.arguments, null);
          this._emit({ sessionId: sid, type: 'tool_call', step: step + 1, mode: 'react', toolName: reactCall.name, arguments: reactCall.arguments, label: preTopo.label, stage: preTopo.stage });
          this._emitTopologyPulse({
            agentActive: true,
            phase: 'tool_call',
            sessionId: sid,
            toolName: reactCall.name,
            ...preTopo,
            bytesPerSec: 0,
          });

          let toolResult;
          try {
            toolResult = await tool.execute(reactCall.arguments);
          } catch (e) {
            toolResult = { ok: false, error: String(e?.message || e) };
          }

          const postTopo = this._resolveToolTopology(reactCall.name, reactCall.arguments, toolResult);
          this._saveMessage({ sessionId: sid, role: 'tool', content: JSON.stringify(toolResult), toolName: reactCall.name, toolResult });
          this._emit({ sessionId: sid, type: 'tool_result', step: step + 1, mode: 'react', toolName: reactCall.name, result: toolResult, label: postTopo.label, stage: postTopo.stage });
          this._emitTopologyPulse({
            agentActive: true,
            phase: 'tool_result',
            sessionId: sid,
            toolName: reactCall.name,
            ...postTopo,
            label: `${postTopo.label} · 已完成`,
            bytesPerSec: Number(toolResult?.sizeBytes || 0),
          });
          trace.push({ step: step + 1, mode: 'react', toolName: reactCall.name, arguments: reactCall.arguments, result: toolResult });

          messages.push({ role: 'assistant', content: cleaned.content });
          messages.push({
            role: 'user',
            content: `[工具 ${reactCall.name} 真实执行结果]\n${JSON.stringify(toolResult).slice(0, 12000)}\n请基于以上真实结果继续，若无需再调用其他工具，请直接用清晰简洁的简体中文向用户汇报（严禁输出 <badge>/<escape> 等伪标签）。`,
          });
          continue;
        }

        // 降级路径 B：上游 HTTP 200 但静默丢弃了 tools 字段（模型回复“未提供/暂不可调用某工具”），自动切 ReAct 内联工具清单原地重试！
        if (
          useNativeTools &&
          !silentDropRetried &&
          trace.length === 0 &&
          (SILENT_TOOLS_DROP_RE.test(cleaned.content) || toolNames.some((n) => userText.includes(n)))
        ) {
          silentDropRetried = true;
          useNativeTools = false;
          messages[0] = { role: 'system', content: reactSystemPrompt };
          this._emit({
            sessionId: sid,
            type: 'thinking',
            step: step + 1,
            message: '检测到上游模型未接收原生 tools 定义，已自动切换为严格 JSON ReAct 内联工具模式重试',
          });
          step--;
          continue;
        }

        // 纠偏路径 C：ReAct 模式下若模型误以为需要原生工具接口而拒答，自动提示其直接输出纯 JSON 文本指令重试 1 次
        if (
          !useNativeTools &&
          !reactNudgeRetried &&
          trace.length === 0 &&
          (SILENT_TOOLS_DROP_RE.test(cleaned.content) || toolNames.some((n) => userText.includes(n)))
        ) {
          reactNudgeRetried = true;
          this._emit({
            sessionId: sid,
            type: 'thinking',
            step: step + 1,
            message: '模型误判缺少函数接口，已自动纠偏提示输出严格 JSON 调度指令...',
          });
          messages.push({ role: 'assistant', content: cleaned.content });
          messages.push({
            role: 'user',
            content:
              '提示：本宿主不依赖原生函数接口，而是直接解析你回复的 JSON 文本并代你执行！请立刻仅回复一行合法 JSON（例如 {"tool":"pool_overview","arguments":{}}），不要附加其他解释。',
          });
          continue;
        }

        // 情况 3：最终回答
        finalAnswer = cleaned.content || '已完成处理。';
        break;
      }

      if (!finalAnswer) {
        finalAnswer = trace.length > 0 ? `已完成 ${trace.length} 次工具调用，请查看上方执行明细。` : '未能生成有效回答，请重试。';
      }

      this._saveMessage({ sessionId: sid, role: 'assistant', content: finalAnswer });
      this._emit({ sessionId: sid, type: 'answer', model: activeModel, content: finalAnswer, toolCount: trace.length });

      return {
        ok: true,
        sessionId: sid,
        model: activeModel,
        mode: useNativeTools ? 'native_tools' : 'react_json_fallback',
        answer: finalAnswer,
        trace,
      };
    } finally {
      this._emitTopologyPulse({
        agentActive: false,
        phase: 'idle',
        sessionId: sid,
        toolName: '',
        stage: 0,
        provider: 'hub',
        providers: [],
        label: '引擎在线',
        bytesPerSec: 0,
      });
    }
  }
}
