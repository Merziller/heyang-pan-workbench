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
import { batchProbeShareLinks } from '../cloud/link-checker.mjs';
import { cleanLocalAdFiles, mergeVideoSeries, scanLocalTarget } from '../media/processor.mjs';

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
        description: '使用商业推广号池自动转存指定网盘分享链并生成新的推广分享链（带容量熔断与故障切换），可选入库。',
        parameters: {
          type: 'object',
          properties: {
            shareUrl: { type: 'string', description: '源网盘分享链接' },
            passcode: { type: 'string', description: '提取码（可选）' },
            title: { type: 'string', description: '资源标题' },
            saveToLibrary: { type: 'boolean', description: '换链成功后是否自动收录到多盘资料库' },
          },
          required: ['shareUrl'],
        },
        execute: async (args = {}) => {
          const res = await this.pool.relayShareUrl({
            shareUrl: args.shareUrl || args.url || '',
            passcode: args.passcode || '',
            title: args.title || '',
            cleanAds: args.cleanAds !== false,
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
        execute: async (args = {}) =>
          this.library.listItems({
            query: args.query || '',
            category: args.category || 'all',
            provider: args.provider || '',
            health: args.health || '',
            limit: Number(args.limit || 30),
          }),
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
        description: '为资料库条目一键生成多网盘推广文案（自动带提取码与平台标注）。',
        parameters: {
          type: 'object',
          properties: {
            itemIds: { type: 'array', items: { type: 'string' }, description: '可选资料 ID 列表' },
            style: { type: 'string', description: 'clean | wechat | community' },
          },
        },
        execute: async (args = {}) =>
          this.library.generatePromoCopy({
            itemIds: Array.isArray(args.itemIds) ? args.itemIds : [],
            style: args.style || 'clean',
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
    ];
  }

  getToolSpecs() {
    return this._tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }

  getConfig() {
    const raw = this.db.getPreference('agent') || {};
    return {
      providerPreset: raw.providerPreset || 'magpie',
      baseUrl: raw.baseUrl || AGENT_PRESETS.magpie.baseUrl,
      model: raw.model || '',
      hasApiKey: Boolean(raw.apiKeyEnc),
      apiKeyHint: raw.apiKeyHint || '',
      temperature: Number(raw.temperature ?? 0.2),
      maxSteps: Number(raw.maxSteps || 6),
      presets: Object.values(AGENT_PRESETS),
    };
  }

  updateConfig(patch = {}) {
    const current = this.db.getPreference('agent') || {};
    const presetKey = patch.providerPreset && AGENT_PRESETS[patch.providerPreset] ? patch.providerPreset : current.providerPreset || 'magpie';
    const preset = AGENT_PRESETS[presetKey];

    let nextBaseUrl = patch.baseUrl !== undefined ? String(patch.baseUrl).trim() : current.baseUrl || preset.baseUrl;
    if (!nextBaseUrl && preset.baseUrl) nextBaseUrl = preset.baseUrl;

    let apiKeyEnc = current.apiKeyEnc || '';
    let apiKeyHint = current.apiKeyHint || '';
    if (patch.apiKey !== undefined) {
      const k = String(patch.apiKey || '').trim();
      apiKeyEnc = k ? this.vault.encrypt(k) : '';
      apiKeyHint = k ? buildCredentialHint(k) : '';
    }

    const updated = {
      providerPreset: presetKey,
      baseUrl: trimTrailingSlash(nextBaseUrl || AGENT_PRESETS.magpie.baseUrl),
      model: patch.model !== undefined ? String(patch.model).trim() : current.model || '',
      apiKeyEnc,
      apiKeyHint,
      temperature: patch.temperature !== undefined ? Math.max(0, Math.min(1.5, Number(patch.temperature))) : Number(current.temperature ?? 0.2),
      maxSteps: patch.maxSteps !== undefined ? Math.max(1, Math.min(12, Number(patch.maxSteps))) : Number(current.maxSteps || 6),
    };
    this.db.setPreference('agent', updated);
    return this.getConfig();
  }

  _getAuthHeaders(rawConfig) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    let apiKey = '';
    if (rawConfig.apiKeyEnc) {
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

  /** 探测当前模型网关连通性与可用模型列表 */
  async probeModelGateway({ overrideConfig = null } = {}) {
    const raw = { ...(this.db.getPreference('agent') || {}), ...(overrideConfig || {}) };
    const baseUrl = trimTrailingSlash(raw.baseUrl || AGENT_PRESETS.magpie.baseUrl);
    const headers = this._getAuthHeaders(raw);
    try {
      const res = await this.httpClient(`${baseUrl}/models`, {
        method: 'GET',
        headers,
        timeoutMs: 5000,
      });
      const parsed = await readHttpResponse(res);
      if (!parsed.ok) {
        return { ok: false, reachable: false, baseUrl, status: parsed.status, models: [], selectedModel: raw.model || '', message: `模型网关返回 HTTP ${parsed.status}` };
      }
      const rawList = Array.isArray(parsed.json?.data)
        ? parsed.json.data
        : Array.isArray(parsed.json?.models)
          ? parsed.json.models
          : [];
      const models = rawList.map((m) => String(m.id || m.name || m)).filter(Boolean);
      const preferred =
        raw.model ||
        models.find((id) => id === 'gptfree-pool/gpt-6-luna') ||
        models.find((id) => /gpt-6-luna|free/i.test(id)) ||
        models[0] ||
        AGENT_PRESETS.magpie.defaultModel;

      return {
        ok: true,
        reachable: true,
        baseUrl,
        models,
        selectedModel: preferred,
      };
    } catch (err) {
      return {
        ok: false,
        reachable: false,
        baseUrl,
        models: [],
        selectedModel: raw.model || AGENT_PRESETS.magpie.defaultModel,
        message: `无法连接模型网关 (${baseUrl}): ${String(err?.message || err)}`,
      };
    }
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

    for (let step = 0; step < maxSteps; step++) {
      this._emit({
        sessionId: sid,
        type: 'thinking',
        step: step + 1,
        model: activeModel,
        mode: useNativeTools ? 'native_tools' : 'react_json_fallback',
        message: `第 ${step + 1} 轮分析中...`,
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

          this._emit({ sessionId: sid, type: 'tool_call', step: step + 1, toolName, arguments: parsedArgs });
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

          this._saveMessage({ sessionId: sid, role: 'tool', content: JSON.stringify(toolResult), toolName, toolResult });
          this._emit({ sessionId: sid, type: 'tool_result', step: step + 1, toolName, result: toolResult });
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
        this._emit({ sessionId: sid, type: 'tool_call', step: step + 1, mode: 'react', toolName: reactCall.name, arguments: reactCall.arguments });

        let toolResult;
        try {
          toolResult = await tool.execute(reactCall.arguments);
        } catch (e) {
          toolResult = { ok: false, error: String(e?.message || e) };
        }

        this._saveMessage({ sessionId: sid, role: 'tool', content: JSON.stringify(toolResult), toolName: reactCall.name, toolResult });
        this._emit({ sessionId: sid, type: 'tool_result', step: step + 1, mode: 'react', toolName: reactCall.name, result: toolResult });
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
  }
}
