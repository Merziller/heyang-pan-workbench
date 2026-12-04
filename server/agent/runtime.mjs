/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【真 AI Agent Function Calling 运行时 (server/agent/runtime.mjs)】
 * 1. 默认连接本机免费 Magpie http://127.0.0.1:3425/v1（自动探测可用模型如 gptfree-pool/gpt-6-luna 或首选），
 *    同时支持切换 https://api.heyangai.com/v1 与 BYOK（API Key 经 AES-256-GCM 加密入库）；
 * 2. 自动剥离 <escape>...</escape> 伪标签与分离 <think>...</think> 推理链；
 * 3. 双模真实工具调用：优先原生 OpenAI `tools` Function Calling；上游不支持时自动优雅降级为严格 JSON ReAct 工具调度循环；
 * 4. 注册 13 个真实后端工具，全程通过 SSE `agent.event` 实时广播 thinking / tool_call / tool_result / answer；
 * 5. 安全硬约束：严禁注册或访问私密隔离舱 (personal-vault.db) 任何读写/外发接口。
 */
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';
import { buildCredentialHint } from '../cloud/vault.mjs';
import { defaultHttpClient, readHttpResponse, trimTrailingSlash } from '../cloud/base.mjs';
import { batchProbeShareLinks, detectNetdiskProvider } from '../cloud/link-checker.mjs';
import { cleanLocalAdFiles, mergeVideoSeries, scanLocalTarget } from '../media/processor.mjs';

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
  render_platform_promo: { stage: 5, label: '7大平台高定文案排版', providers: ['quark', 'baidu'] },
  send_test_notification: { stage: 5, label: '多渠道实时通知测试', providers: ['hub'] },
  export_backup_summary: { stage: 4, label: '备份快照与换机摘要', providers: ['local'] },
  configure_brand_kit: { stage: 3, label: '品牌配套件策略配置', providers: ['local'] },
  batch_attach_brand_kit: { stage: 4, label: '云端目录批量附带品牌件', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei', 'caiyun'] },
  organize_cloud_folder: { stage: 3, label: '云端智能归类整理', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei', 'caiyun', 'google_drive'] },
  move_cloud_files: { stage: 3, label: '云端文件移动归档', providers: ['quark', 'baidu', 'uc', 'aliyun', 'xunlei', 'caiyun', 'google_drive'] },
});

export const AGENT_PRESETS = Object.freeze({
  magpie: {
    id: 'magpie',
    label: '本机免费 Magpie (:3425)',
    baseUrl: 'http://127.0.0.1:3425/v1',
    defaultModel: 'gptfree-pool/gpt-6-luna',
    requiresApiKey: false,
  },
  heyangai: {
    id: 'heyangai',
    label: '禾杨智绘官方网关 (api.heyangai.com)',
    baseUrl: 'https://api.heyangai.com/v1',
    defaultModel: 'gpt-4o-mini',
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

/** 判断当前网关/模型是否属于会静默丢弃 OpenAI tools 字段的免费代理池 */
export function shouldPreferReactMode({ providerPreset = '', baseUrl = '', model = '' } = {}) {
  const preset = String(providerPreset || '').trim().toLowerCase();
  const url = String(baseUrl || '').trim().toLowerCase();
  const mdl = String(model || '').trim().toLowerCase();
  if (preset === 'magpie') return true;
  if (/127\.0\.0\.1:3425|localhost:3425/.test(url)) return true;
  if (/gptfree-pool|free-pool|web-pool/.test(mdl)) return true;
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
        description: '为资料库条目一键生成高转化爆款成品推广文案（自动结合标题、品类、规格与多网盘提取码，支持小红书/QQ群/微信朋友圈/知乎/B站/贴吧/微博 7 平台差异化话术，返回完整正文与 copyBlocks）。',
        parameters: {
          type: 'object',
          properties: {
            itemIds: { type: 'array', items: { type: 'string' }, description: '可选资料 ID 列表，不填则取最近资料' },
            platform: { type: 'string', description: '目标平台：xiaohongshu | qq_group | wechat | zhihu | bilibili | tieba | weibo' },
            style: { type: 'string', description: '兼容风格参数：clean | wechat | community | xiaohongshu | zhihu | bilibili | tieba | weibo' },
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
        description: '使用 7 大平台专属高定排版模板（qq_group/tieba/weibo/zhihu/qq_channel/bilibili/xiaohongshu）渲染多网盘推广文案。',
        parameters: {
          type: 'object',
          properties: {
            platform: { type: 'string', description: '平台：qq_group | tieba | weibo | zhihu | qq_channel | bilibili | xiaohongshu' },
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
          baseUrl: String(saved.baseUrl ?? def.baseUrl).trim(),
          model: String(saved.model ?? (key === 'magpie' ? '' : def.defaultModel)).trim(),
          apiKeyEnc: String(saved.apiKeyEnc || ''),
          apiKeyMasked: String(saved.apiKeyMasked || saved.apiKeyHint || ''),
          availableModels: normModels(saved.availableModels),
          connected: typeof saved.connected === 'boolean' ? saved.connected : null,
          lastTestedAt: String(saved.lastTestedAt || ''),
        };
      } else if (key === legacyPreset && (raw.baseUrl || raw.model || raw.apiKeyEnc)) {
        out[key] = {
          baseUrl: String(raw.baseUrl || def.baseUrl).trim(),
          model: String(raw.model || '').trim(),
          apiKeyEnc: String(raw.apiKeyEnc || ''),
          apiKeyMasked: String(raw.apiKeyMasked || raw.apiKeyHint || ''),
          availableModels: normModels(raw.availableModels),
          connected: typeof raw.connected === 'boolean' ? raw.connected : null,
          lastTestedAt: String(raw.lastTestedAt || ''),
        };
      } else {
        out[key] = {
          baseUrl: def.baseUrl,
          model: key === 'magpie' ? '' : def.defaultModel,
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
        baseUrl: slot.baseUrl || AGENT_PRESETS[k].baseUrl,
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
      baseUrl: activeSlot.baseUrl || AGENT_PRESETS[activePreset].baseUrl || AGENT_PRESETS.magpie.baseUrl,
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
    let nextBaseUrl =
      patch.baseUrl !== undefined
        ? String(patch.baseUrl).trim()
        : prevSlot.baseUrl || preset.baseUrl;
    if (!nextBaseUrl && preset.baseUrl) nextBaseUrl = preset.baseUrl;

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
      baseUrl: finalSlot.baseUrl || AGENT_PRESETS.magpie.baseUrl,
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
      // 本机 Magpie 等免鉴权代理兼容占位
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
      String(overrideConfig?.baseUrl !== undefined ? overrideConfig.baseUrl : slot.baseUrl || presetMeta.baseUrl || '').trim()
    );
    const effectiveModel = String(overrideConfig?.model !== undefined ? overrideConfig.model : slot.model || '').trim();
    const rawApiKey = typeof overrideConfig?.apiKey === 'string' && overrideConfig.apiKey.trim()
      ? overrideConfig.apiKey.trim()
      : '';
    const effectiveApiKeyEnc = rawApiKey ? '' : (overrideConfig?.apiKeyEnc || slot.apiKeyEnc || '');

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
      this.db.setPreference('agent', {
        ...current,
        providerPreset: activePreset,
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
      const preferred =
        effectiveModel ||
        (targetPreset === 'magpie'
          ? models.find((id) => id === 'gptfree-pool/gpt-6-luna') || models.find((id) => /gpt-6-luna|free/i.test(id)) || models[0] || AGENT_PRESETS.magpie.defaultModel
          : models[0] || presetMeta.defaultModel || '');

      const cfg = persistSlotResult(true, models);
      return {
        ok: true,
        reachable: true,
        preset: targetPreset,
        providerPreset: targetPreset,
        baseUrl: effectiveBaseUrl,
        models,
        availableModels: models,
        selectedModel: preferred,
        connected: true,
        lastTestedAt: cfg.profiles[targetPreset]?.lastTestedAt || '',
        profiles: cfg.profiles,
        config: cfg,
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
        selectedModel: effectiveModel || (targetPreset === 'magpie' ? AGENT_PRESETS.magpie.defaultModel : ''),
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

    const rawCfg = this.db.getPreference('agent') || {};
    const baseUrl = trimTrailingSlash(rawCfg.baseUrl || AGENT_PRESETS.magpie.baseUrl);
    const headers = this._getAuthHeaders(rawCfg);
    const maxSteps = Math.max(1, Math.min(12, Number(rawCfg.maxSteps || 6)));
    const temperature = Number(rawCfg.temperature ?? 0.2);

    // 解析真实可用模型
    let activeModel = String(overrideModel || rawCfg.model || '').trim();
    if (!activeModel) {
      const probed = await this.probeModelGateway({ overrideConfig: rawCfg });
      activeModel = probed.selectedModel || AGENT_PRESETS.magpie.defaultModel;
    }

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
      '只要用户的请求涉及查询、巡检、搜索、测活、换链、扫描、上传、清理、热文件夹或修改本地策略，你必须立刻只输出一条合法 JSON 指令，由宿主真实执行并在下一条消息将结果回传给你。',
      '格式：{"tool":"工具名","arguments":{}}',
      '示例：当用户说“查看号池总览”时，你只需回复：{"tool":"pool_overview","arguments":{}}',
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
      providerPreset: rawCfg.providerPreset,
      baseUrl,
      model: activeModel,
    });

    // 载入最近历史上下文（最多 10 条用户/助手消息）
    const historyRows = this.db.db
      .prepare("SELECT role, content FROM agent_messages WHERE session_id = ? AND role IN ('user','assistant') ORDER BY created_at DESC LIMIT 10")
      .all(sid)
      .reverse();

    let useNativeTools = !preferReact;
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
          const errMsg = `无法连接 AI 模型网关 (${baseUrl})：${String(err?.message || err)}。请在「模型设置」确认本机 Magpie (:3425) 已启动或切换到 api.heyangai.com / BYOK。`;
          this._emit({ sessionId: sid, type: 'error', message: errMsg });
          return { ok: false, sessionId: sid, model: activeModel, error: errMsg, trace };
        }

        // 降级路径 A：上游返回 400/422/500 明确拒绝 tools 参数 -> 自动切严格 JSON ReAct 重试
        if (!res.ok && useNativeTools && (res.status === 400 || res.status === 422 || res.status === 500)) {
          const errBody = String(res.text || '').toLowerCase();
          if (/tool|function|unsupported|not supported|invalid/i.test(errBody) || res.status === 400) {
            useNativeTools = false;
            messages[0] = { role: 'system', content: reactSystemPrompt };
            this._emit({ sessionId: sid, type: 'thinking', step: step + 1, message: '模型不支持原生 tools 字段，已自动切换为严格 JSON ReAct 工具模式' });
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
