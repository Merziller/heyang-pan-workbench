/**
 * 禾杨云盘工坊 · 壳 2 (Antigravity SEP-1865 MCP Apps) + 壳 3 (通用 Stdio / Streamable HTTP MCP)
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 *
 * 零第三方依赖原生 JSON-RPC 2.0 MCP Server：
 *   - 支持 Stdio（同时兼容 NDJSON 与 Content-Length 帧）及可选 Streamable HTTP
 *   - 自动探测本机 :43120 守护进程，未启动时静默按需拉起，无需用户手动先开服务
 *   - 声明 SEP-1865 MCP App 资源 ui://heyang-pan/app.html (text/html;profile=mcp-app)
 *   - 声明 Antigravity entrypoints (aux_pane + global) 实现侧边栏与全局入口一键展开
 *   - 暴露 14 个容错业务工具，所有参数均可选/容错，返回 content + structuredContent
 */

import http from 'node:http'
import {
  ensureLocalDaemonRunning,
  openUrlInBrowser,
  probeWorkbenchHealth,
} from '../../scripts/start-local.mjs'
import { buildMcpAppHtml } from './app-shell.mjs'

export const SERVER_INFO = Object.freeze({
  name: 'heyang-pan-workbench',
  version: '1.0.0',
  title: '禾杨云盘工坊 (Heyang CloudDrive Studio)',
})

export const APP_RESOURCE_URI = 'ui://heyang-pan/app.html'
export const APP_MIME_TYPE = 'text/html;profile=mcp-app'

function getTargetConfig() {
  const host = process.env.PAN_HOST || '127.0.0.1'
  const port = Number(process.env.PAN_PORT || process.env.PORT || 43120)
  const token = process.env.PAN_ACCESS_TOKEN || ''
  const origin = `http://${host}:${port}`
  return { host, port, token, origin }
}

function buildResourceMeta(port) {
  const origin1 = `http://127.0.0.1:${port}`
  const origin2 = `http://localhost:${port}`
  return {
    ui: {
      prefersBorder: false,
      csp: {
        connectDomains: [origin1, origin2],
        frameDomains: [origin1, origin2],
        resourceDomains: [origin1, origin2],
      },
    },
  }
}

async function ensureBackendReady() {
  const cfg = getTargetConfig()
  const probe = await probeWorkbenchHealth(cfg.origin, 1200)
  if (probe.alive) {
    return { ok: true, origin: cfg.origin, port: cfg.port, health: probe.data, autoStarted: false }
  }
  const launched = await ensureLocalDaemonRunning({
    host: cfg.host,
    port: cfg.port,
    deployMode: process.env.PAN_DEPLOY_MODE || 'local',
    waitMs: 15000,
  })
  return {
    ok: Boolean(launched.started || launched.alreadyRunning),
    origin: launched.url || cfg.origin,
    port: cfg.port,
    health: launched.health || null,
    autoStarted: Boolean(launched.started),
    pid: launched.pid || null,
  }
}

async function apiCall(apiPath, method = 'GET', body = undefined) {
  const ready = await ensureBackendReady()
  if (!ready.ok) {
    return {
      ok: false,
      error: `无法连接或拉起本机禾杨云盘工坊守护进程 (${ready.origin})，请运行 node bin/heyang-pan-cli.mjs doctor 检查环境。`,
    }
  }
  const cfg = getTargetConfig()
  const headers = { Accept: 'application/json' }
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`
  const init = { method, headers }
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  try {
    const res = await fetch(`${ready.origin}${apiPath}`, init)
    const text = await res.text()
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object') return parsed
      return { ok: res.ok, data: parsed }
    } catch {
      return { ok: res.ok, status: res.status, text }
    }
  } catch (err) {
    return { ok: false, error: `请求后端失败: ${err?.message || String(err)}` }
  }
}

function asToolResult(summaryText, structured) {
  const safeStructured =
    structured && typeof structured === 'object' ? structured : { result: structured }
  const text = summaryText || JSON.stringify(safeStructured, null, 2)
  return {
    content: [{ type: 'text', text }],
    structuredContent: safeStructured,
  }
}

export function buildMcpTools() {
  const appMeta = {
    ui: { resourceUri: APP_RESOURCE_URI },
    'ui/resourceUri': APP_RESOURCE_URI,
    'com.google.antigravity/ui': {
      entrypoints: [
        { type: 'aux_pane', title: '禾杨云盘工坊' },
        { type: 'global', title: '禾杨云盘工坊' },
      ],
    },
  }

  return [
    {
      name: 'open_workbench',
      title: '禾杨云盘工坊',
      description:
        '启动或连接本机《禾杨云盘工坊》工作台（默认 http://127.0.0.1:43120），在 Antigravity 侧边栏/全局视图渲染可视化交互界面，并返回号池、资料库与服务健康概览。所有入参均可省略（{} 可直接调用）。',
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            description: '可选默认打开的工作舱：discover | ingest | library | pool',
          },
          skin: {
            type: 'string',
            description: '可选工作台皮肤：orbital | depot | prism',
          },
          openBrowser: {
            type: 'boolean',
            description: '可选是否在系统默认浏览器中同步打开完整三皮肤前端',
          },
        },
        additionalProperties: true,
      },
      _meta: appMeta,
      async execute(args = {}) {
        const ready = await ensureBackendReady()
        const [pool, lib] = ready.ok
          ? await Promise.all([
              apiCall('/api/pool/overview', 'GET').catch(() => ({})),
              apiCall('/api/library', 'GET').catch(() => ({})),
            ])
          : [{}, {}]

        const accounts = Array.isArray(pool?.accounts) ? pool.accounts : []
        const libItems = Array.isArray(lib?.items)
          ? lib.items
          : Array.isArray(lib?.library)
            ? lib.library
            : []

        if (args.openBrowser === true && ready.ok) {
          openUrlInBrowser(ready.origin)
        }

        const structured = {
          ok: ready.ok,
          daemonAlive: ready.ok,
          autoStarted: ready.autoStarted,
          url: ready.origin,
          port: ready.port,
          deployMode: ready.health?.deployMode || process.env.PAN_DEPLOY_MODE || 'local',
          tab: args.tab || 'discover',
          skin: args.skin || 'orbital',
          poolAccountCount: accounts.length,
          libraryCount: libItems.length,
          health: ready.health,
          message: ready.ok
            ? `禾杨云盘工坊已在线 (${ready.origin})，资料库 ${libItems.length} 条，号池账号 ${accounts.length} 个。`
            : `工作台守护进程未就绪 (${ready.origin})`,
        }
        return asToolResult(structured.message, structured)
      },
    },
    {
      name: 'search_resources',
      title: '全网聚合搜盘',
      description:
        '通过用户已配置的聚合源（Pan-Relay / PanSou / 自定义 JSON / 本地索引）搜索多网盘资源，内置商用合规守门员自动拦截违规词条。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词（可选，留空则返回推荐/最近列表）' },
          category: { type: 'string', description: '品类：all|courseware|ppt|document|toolkit|video_series|archive' },
          provider: { type: 'string', description: '网盘过滤：quark|baidu|uc|xunlei|aliyun|caiyun|123|lanzou' },
          limit: { type: 'number', description: '返回条数上限，默认 20' },
        },
        additionalProperties: true,
      },
      _meta: { ui: { resourceUri: APP_RESOURCE_URI } },
      async execute(args = {}) {
        const res = await apiCall('/api/discover/search', 'POST', {
          query: String(args.query || args.keyword || '').trim(),
          category: args.category || 'all',
          provider: args.provider || '',
          limit: Number(args.limit) || 20,
        })
        const count = Array.isArray(res?.results) ? res.results.length : Array.isArray(res?.items) ? res.items.length : 0
        const filtered = Number(res?.filteredOutCount || 0)
        return asToolResult(
          `搜盘完成：命中 ${count} 条结果${filtered > 0 ? `（合规守门员已拦截 ${filtered} 条）` : ''}。`,
          res,
        )
      },
    },
    {
      name: 'check_links',
      title: '多网盘免登录测活',
      description:
        '对夸克、百度、UC、迅雷、阿里、移动、123、蓝奏、天翼、115 等多网盘分享链接执行批量免登录测活。',
      inputSchema: {
        type: 'object',
        properties: {
          links: {
            type: 'array',
            items: { type: 'string' },
            description: '待测活分享链接数组',
          },
          url: { type: 'string', description: '快捷单条链接' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const links = Array.isArray(args.links)
          ? args.links.filter(Boolean).map(String)
          : args.url
            ? [String(args.url)]
            : []
        if (!links.length) {
          return asToolResult('未提供待测活链接，请在 links 或 url 参数中传入分享地址。', {
            ok: true,
            results: [],
            aliveCount: 0,
          })
        }
        const res = await apiCall('/api/discover/check-links', 'POST', { links })
        return asToolResult(
          `已完成 ${links.length} 条网盘链接测活。`,
          res,
        )
      },
    },
    {
      name: 'relay_to_pool',
      title: '商业号池云端直转存换链',
      description:
        '【通道 1 · 云端直转存，零占用本地硬盘】将外部网盘分享链接通过 SWRR 商业号池直接在云端完成转存并换取自有推广分享链，全程不下载到本地磁盘，可选冷备至 Google Drive。',
      inputSchema: {
        type: 'object',
        properties: {
          items: { type: 'array', description: '资源数组 [{ title, shareUrl, provider, passcode }]' },
          shareUrl: { type: 'string', description: '单条转存链接' },
          title: { type: 'string', description: '资源标题' },
          passcode: { type: 'string', description: '提取码（可选）' },
          targetProviders: {
            type: 'array',
            items: { type: 'string' },
            description: '目标网盘数组，例如 ["quark","baidu"]',
          },
          coldBackupGoogle: { type: 'boolean', description: '是否同时冷备到 Google Drive' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const items = Array.isArray(args.items) && args.items.length
          ? args.items
          : args.shareUrl
            ? [{ title: args.title || '未命名资源', shareUrl: String(args.shareUrl), passcode: args.passcode || '' }]
            : []
        if (!items.length) {
          return asToolResult('请提供 shareUrl 或 items 以执行云端号池转存换链。', { ok: false, error: '缺少待转存链接' })
        }
        const res = await apiCall('/api/discover/relay', 'POST', {
          items,
          targetProviders: Array.isArray(args.targetProviders) && args.targetProviders.length
            ? args.targetProviders
            : ['quark'],
          coldBackupGoogle: Boolean(args.coldBackupGoogle),
        })
        return asToolResult(`已提交 ${items.length} 条资源云端直转存换链任务（零占用本地硬盘）。`, res)
      },
    },
    {
      name: 'scan_local_folder',
      title: '本地全品类目录扫描',
      description:
        '【通道 2 · 本地直传】扫描指定本地文件夹，自动归类课件/PPT/文档/软件工具/多集视频，并检测可清洗广告垃圾文件与可合并视频系列。',
      inputSchema: {
        type: 'object',
        properties: {
          dirPath: { type: 'string', description: '本地目录路径（未填时扫描默认热文件夹或工作区）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const res = await apiCall('/api/ingest/scan-local', 'POST', {
          dirPath: String(args.dirPath || args.path || process.env.PAN_HOT_FOLDER || '').trim(),
        })
        return asToolResult('本地目录全品类扫描完成。', res)
      },
    },
    {
      name: 'ingest_local_upload',
      title: '本地洗白加工与多盘上传',
      description:
        '【通道 2 · 本地直传 & 可选校验后自动删源腾空间】对本地文件或目录执行去广告清洗、ZIP 打包、FFmpeg 多集视频合成，并分发上传至多个网盘。支持 deleteLocalAfterUpload（默认 false）：仅在忽略下载临时文件、通过静默稳定期、全部目标网盘上传回执 100% 校验成功且非系统目录时，才删除本地源释放磁盘空间。',
      inputSchema: {
        type: 'object',
        properties: {
          dirPath: { type: 'string', description: '待加工目录或文件路径' },
          title: { type: 'string', description: '资料入库标题' },
          cleanAds: { type: 'boolean', description: '自动清理广告文件（默认 true）' },
          packZip: { type: 'boolean', description: '自动打包 ZIP（默认 false）' },
          mergeVideos: { type: 'boolean', description: 'FFmpeg 多集合并（默认 false）' },
          targetProviders: { type: 'array', items: { type: 'string' }, description: '目标上传网盘列表' },
          deleteLocalAfterUpload: {
            type: 'boolean',
            description: '上传校验 100% 通过后是否自动删除本地源文件腾空间（默认 false，未经用户明确确认禁止开启）',
          },
          stableSeconds: {
            type: 'number',
            description: '文件静默稳定等待秒数，防止误删仍在下载中的半成品（默认 10）',
          },
          cleanupEmptyDirs: {
            type: 'boolean',
            description: '删源后是否自动清理留下的空子目录（默认 true）',
          },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const payload = {
          dirPath: String(args.dirPath || args.path || '').trim(),
          title: args.title || '',
          cleanAds: args.cleanAds !== false,
          packZip: Boolean(args.packZip),
          mergeVideos: Boolean(args.mergeVideos),
          targetProviders: Array.isArray(args.targetProviders) && args.targetProviders.length
            ? args.targetProviders
            : ['quark'],
        }
        if (typeof args.deleteLocalAfterUpload === 'boolean') {
          payload.deleteLocalAfterUpload = args.deleteLocalAfterUpload
        }
        if (args.stableSeconds !== undefined && args.stableSeconds !== null) {
          payload.stableSeconds = Number(args.stableSeconds)
        }
        if (typeof args.cleanupEmptyDirs === 'boolean') {
          payload.cleanupEmptyDirs = args.cleanupEmptyDirs
        }
        const res = await apiCall('/api/ingest/upload', 'POST', payload)
        const delHint = payload.deleteLocalAfterUpload ? '（已启用四道校验删源腾空间）' : ''
        return asToolResult(`本地洗白加工与上传任务已受理${delHint}。`, res)
      },
    },
    {
      name: 'set_local_cleanup_policy',
      title: '配置本地删源腾空间策略',
      description:
        '查询或更新「上传校验通过后自动删除本地源文件（循环腾空间）」持久化策略（deleteLocalAfterUpload 默认 false、stableSeconds 默认 10、autoCleanupEmptyDirs 默认 true），并返回当前磁盘余量与累计释放空间 (reclaimedBytesTotal)。传 {} 即可只读查看。',
      inputSchema: {
        type: 'object',
        properties: {
          deleteLocalAfterUpload: { type: 'boolean', description: '可选：开关上传校验通过后自动删除本地源（默认 false）' },
          stableSeconds: { type: 'number', description: '可选：防删半成品静默稳定秒数（默认 10）' },
          autoCleanupEmptyDirs: { type: 'boolean', description: '可选：删源后是否清理空子目录（默认 true）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const patch = {}
        if (typeof args.deleteLocalAfterUpload === 'boolean') {
          patch.deleteLocalAfterUpload = args.deleteLocalAfterUpload
        }
        if (args.stableSeconds !== undefined && args.stableSeconds !== null) {
          patch.localStableSeconds = Number(args.stableSeconds)
        } else if (args.localStableSeconds !== undefined && args.localStableSeconds !== null) {
          patch.localStableSeconds = Number(args.localStableSeconds)
        }
        if (typeof args.autoCleanupEmptyDirs === 'boolean') {
          patch.autoCleanupEmptyDirs = args.autoCleanupEmptyDirs
        } else if (typeof args.cleanupEmptyDirs === 'boolean') {
          patch.autoCleanupEmptyDirs = args.cleanupEmptyDirs
        }
        const preferences = Object.keys(patch).length > 0
          ? await apiCall('/api/preferences', 'PUT', patch)
          : await apiCall('/api/preferences', 'GET')
        const spaceStats = await apiCall('/api/ingest/space-stats', 'GET')
        const reclaimedMb = Number(spaceStats?.reclaimedBytesTotal || 0) / (1024 * 1024)
        const enabledVal =
          patch.deleteLocalAfterUpload ??
          preferences?.preferences?.deleteLocalAfterUpload ??
          preferences?.deleteLocalAfterUpload ??
          false
        const structured = {
          ok: true,
          updated: Object.keys(patch).length > 0,
          deleteLocalAfterUpload: Boolean(enabledVal),
          policy: patch,
          preferences,
          spaceStats,
        }
        return asToolResult(
          `本地删源腾空间策略：${enabledVal ? '已开启（受四道防误删保护）' : '已关闭（安全默认）'}；累计已释放本地空间 ${reclaimedMb.toFixed(1)} MB。`,
          structured,
        )
      },
    },
    {
      name: 'watch_and_cycle_folder',
      title: '热文件夹边传边删循环接管',
      description:
        '一键开启或关闭热文件夹「边下载 → 边洗白上传 → 全部目标网盘校验成功后自动删本地源腾空间」循环流水线。自动跳过 .crdownload/.part/.tmp/.aria2/.downloading/.!qb/.td/.xltd 等临时文件，等待静默稳定期并严格校验所有目标回执后才删源。',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: '是否启用循环热文件夹监听（默认 true）' },
          dirPath: { type: 'string', description: '待监听的本地下载目录路径' },
          deleteLocalAfterUpload: { type: 'boolean', description: '上传校验 100% 成功后自动删除本地源释放空间（默认 false）' },
          stableSeconds: { type: 'number', description: '文件下载完成后静默稳定等待秒数（默认 10）' },
          cleanupEmptyDirs: { type: 'boolean', description: '删源后是否清理空目录（默认 true）' },
          targetProviders: { type: 'array', items: { type: 'string' }, description: '目标网盘数组，例如 ["quark","google_drive"]' },
          cleanAds: { type: 'boolean', description: '自动清洗广告文件（默认 true）' },
          packZip: { type: 'boolean', description: '是否自动打包 ZIP' },
          mergeVideos: { type: 'boolean', description: '是否自动合并多集视频' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const payload = {
          enabled: args.enabled !== false,
          dirPath: String(args.dirPath || args.path || process.env.PAN_HOT_FOLDER || '').trim(),
          deleteLocalAfterUpload: Boolean(args.deleteLocalAfterUpload),
          stableSeconds: args.stableSeconds !== undefined ? Number(args.stableSeconds) : 10,
          cleanupEmptyDirs: args.cleanupEmptyDirs !== false,
          cleanAds: args.cleanAds !== false,
          packZip: Boolean(args.packZip),
          mergeVideos: Boolean(args.mergeVideos),
        }
        if (Array.isArray(args.targetProviders) && args.targetProviders.length) {
          payload.targetProviders = args.targetProviders
        }
        const res = await apiCall('/api/ingest/hotfolder/toggle', 'POST', payload)
        return asToolResult(
          payload.enabled
            ? `已开启热文件夹循环监听${payload.deleteLocalAfterUpload ? '（传完校验自动删源腾空间，静默等待 ' + payload.stableSeconds + 's）' : '（保留本地源文件）'}。`
            : '已停止热文件夹监听。',
          res,
        )
      },
    },
    {
      name: 'list_library',
      title: '查询多盘资料库',
      description:
        '按关键词、品类或健康状态查询 SyncPan 风格多盘资料库，返回每条资料的多网盘分享链与冷备状态。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '标题或别名搜索词' },
          category: { type: 'string', description: '品类过滤' },
          status: { type: 'string', description: '健康度：all|healthy|degraded|dead' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const qs = new URLSearchParams()
        if (args.query) qs.set('q', String(args.query))
        if (args.category) qs.set('category', String(args.category))
        if (args.status) qs.set('status', String(args.status))
        const res = await apiCall(`/api/library${qs.toString() ? `?${qs.toString()}` : ''}`, 'GET')
        const count = Array.isArray(res?.items) ? res.items.length : 0
        return asToolResult(`多盘资料库查询完成，共 ${count} 条记录。`, res)
      },
    },
    {
      name: 'export_library',
      title: '导出资料库与推广文案',
      description:
        '将多盘资料库导出为多网盘推广文案、Markdown、CSV 或 JSON，一键复制分发。',
      inputSchema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'string' }, description: '资料 ID 列表，留空导出全部' },
          format: { type: 'string', description: 'promo | markdown | csv | json（默认 promo）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const res = await apiCall('/api/library/export', 'POST', {
          ids: Array.isArray(args.ids) ? args.ids : [],
          format: args.format || 'promo',
        })
        return asToolResult(res?.content || res?.text || '资料库导出完成。', res)
      },
    },
    {
      name: 'heal_library_item',
      title: '资料库死链一键补链',
      description:
        '检测资料条目中已失效的网盘链接，并自动从健康网盘重新转存补齐推广链。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '资料 ID（未填时返回需要补链的提示）' },
          targetProviders: { type: 'array', items: { type: 'string' }, description: '指定补链网盘列表' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const id = encodeURIComponent(String(args.id || '').trim())
        if (!id) {
          return asToolResult('请提供需补链的资料 ID (id)，可先调用 list_library 获取。', {
            ok: false,
            error: '缺少参数 id',
          })
        }
        const res = await apiCall(`/api/library/${id}/heal`, 'POST', {
          targetProviders: Array.isArray(args.targetProviders) ? args.targetProviders : [],
        })
        return asToolResult(`已对资料 ${args.id} 触发补链流程。`, res)
      },
    },
    {
      name: 'check_library_health',
      title: '全库批量测活巡检',
      description: '对多盘资料库中的所有分享链接执行批量免登录测活，标出死链与降级条目。',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
      async execute() {
        const res = await apiCall('/api/library/check-all', 'POST', {})
        return asToolResult('已完成资料库全量链接健康巡检。', res)
      },
    },
    {
      name: 'pool_overview',
      title: '8+1 号池水位总览',
      description:
        '查看夸克、百度、UC、迅雷、阿里、移动与 Google Drive 冷备等 8+1 网盘能力矩阵、账号容量液位与熔断状态。',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
      async execute() {
        const res = await apiCall('/api/pool/overview', 'GET')
        const accCount = Array.isArray(res?.accounts) ? res.accounts.length : 0
        return asToolResult(`号池概览已刷新：当前登记 ${accCount} 个账号。`, res)
      },
    },
    {
      name: 'cleanup_temp_space',
      title: '清理号池临时转存空间',
      description: '清理各网盘商业号池的过期临时转存目录，恢复可用容量防止容量熔断。',
      inputSchema: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: '可选指定网盘名，留空则清理全部号池账号' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const res = await apiCall('/api/pool/cleanup-temp', 'POST', {
          provider: args.provider || '',
        })
        return asToolResult('临时转存空间清理流程已执行。', res)
      },
    },
    {
      name: 'agent_chat',
      title: '云盘 AI Agent 领航对话',
      description:
        '向《禾杨云盘工坊》内置真 AI Agent 发送自然语言任务，自动串联搜盘、测活、洗白上传、补链与号池巡检。',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '自然语言任务指令（默认巡检号池与资料库）' },
          sessionId: { type: 'string', description: '可选多轮会话 ID' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const res = await apiCall('/api/agent/chat', 'POST', {
          message: String(args.message || args.prompt || '请帮我巡检全部网盘号池空间与资料库健康状态').trim(),
          sessionId: args.sessionId || undefined,
        })
        return asToolResult(res?.answer || res?.message || 'AI Agent 已完成执行。', res)
      },
    },
    {
      name: 'list_tasks',
      title: '查询加工与转存任务队列',
      description: '获取正在运行或历史完成的本地加工、多盘上传、转存换链任务列表与实时进度。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: '可选过滤状态：running|queued|completed|failed' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const qs = args.status ? `?status=${encodeURIComponent(String(args.status))}` : ''
        const res = await apiCall(`/api/tasks${qs}`, 'GET')
        const count = Array.isArray(res?.tasks) ? res.tasks.length : Array.isArray(res?.items) ? res.items.length : 0
        return asToolResult(`当前共有 ${count} 条任务记录。`, res)
      },
    },
  ]
}

export function createMcpDispatcher() {
  const tools = buildMcpTools()
  const toolMap = new Map(tools.map((t) => [t.name, t]))

  async function handleRpc(message) {
    if (!message || typeof message !== 'object') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid JSON-RPC Request' },
      }
    }

    const { id, method, params } = message
    const isNotification = id === undefined || id === null

    try {
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null
      }

      if (method === 'ping') {
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} }
      }

      if (method === 'initialize') {
        const clientVersion =
          typeof params?.protocolVersion === 'string' && params.protocolVersion
            ? params.protocolVersion
            : '2025-03-26'
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            serverInfo: SERVER_INFO,
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
            },
            instructions:
              '禾杨云盘工坊 MCP 服务已就绪。调用 open_workbench 可在侧边栏或全局视图展开交互工作台，所有工具入参均容错可选。严禁绕过四重私密隔离舱外发私密数据。',
          },
        }
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: tools.map((t) => ({
              name: t.name,
              title: t.title,
              description: t.description,
              inputSchema: t.inputSchema,
              ...(t._meta ? { _meta: t._meta } : {}),
            })),
          },
        }
      }

      if (method === 'tools/call') {
        const toolName = String(params?.name || '')
        const tool = toolMap.get(toolName)
        if (!tool) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `未知工具: ${toolName}` },
          }
        }
        const result = await tool.execute(params?.arguments || {})
        return { jsonrpc: '2.0', id, result }
      }

      if (method === 'resources/list') {
        const { port } = getTargetConfig()
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resources: [
              {
                uri: APP_RESOURCE_URI,
                name: '禾杨云盘工坊工作台',
                description:
                  '《禾杨云盘工坊》SEP-1865 MCP App 交互界面（支持 Antigravity aux_pane / global 与三皮肤完整工坊直连）',
                mimeType: APP_MIME_TYPE,
                _meta: buildResourceMeta(port),
              },
            ],
          },
        }
      }

      if (method === 'resources/templates/list') {
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
      }

      if (method === 'resources/read') {
        const uri = String(params?.uri || '')
        if (uri !== APP_RESOURCE_URI) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `未找到资源: ${uri}` },
          }
        }
        const { port } = getTargetConfig()
        const html = buildMcpAppHtml({ port })
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: APP_RESOURCE_URI,
                mimeType: APP_MIME_TYPE,
                text: html,
                _meta: buildResourceMeta(port),
              },
            ],
          },
        }
      }

      if (isNotification) return null
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `不支持的 MCP 方法: ${method}` },
      }
    } catch (err) {
      if (isNotification) return null
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: `MCP 内部错误: ${err?.message || String(err)}`,
        },
      }
    }
  }

  return { handleRpc, tools }
}

/**
 * 启动 Stdio 模式 MCP 服务（同时兼容 NDJSON 与 Content-Length 帧）
 */
export function startMcpStdioServer() {
  // 重定向 stray console.log 到 stderr，确保 stdout 100% 纯净 JSON-RPC
  console.log = (...args) => {
    process.stderr.write(
      `${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`,
    )
  }

  const { handleRpc } = createMcpDispatcher()
  let buffer = Buffer.alloc(0)
  let useContentLength = false

  function writeFrame(payload) {
    const json = JSON.stringify(payload)
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, 'utf8')
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`)
    } else {
      process.stdout.write(`${json}\n`)
    }
  }

  async function processMessage(rawText) {
    const trimmed = rawText.trim()
    if (!trimmed) return
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      writeFrame({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'JSON Parse error' },
      })
      return
    }
    const resp = await handleRpc(parsed)
    if (resp) writeFrame(resp)
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      // 跳过前导空白
      let start = 0
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a || buffer[start] === 0x20 || buffer[start] === 0x09)) {
        start += 1
      }
      if (start > 0) buffer = buffer.subarray(start)
      if (buffer.length === 0) break

      // 判定是否为 Content-Length 帧
      const headPreview = buffer.subarray(0, Math.min(32, buffer.length)).toString('ascii')
      if (/^Content-Length:/i.test(headPreview)) {
        useContentLength = true
        const sepIdx = buffer.indexOf('\r\n\r\n')
        const sepLen = sepIdx !== -1 ? 4 : 2
        const headerEnd = sepIdx !== -1 ? sepIdx : buffer.indexOf('\n\n')
        if (headerEnd === -1) break
        const headerStr = buffer.subarray(0, headerEnd).toString('ascii')
        const m = /Content-Length:\s*(\d+)/i.exec(headerStr)
        if (!m) {
          buffer = buffer.subarray(headerEnd + sepLen)
          continue
        }
        const len = Number(m[1])
        const bodyStart = headerEnd + sepLen
        if (buffer.length < bodyStart + len) break
        const bodyText = buffer.subarray(bodyStart, bodyStart + len).toString('utf8')
        buffer = buffer.subarray(bodyStart + len)
        void processMessage(bodyText)
      } else {
        // NDJSON 按换行读取
        const nlIdx = buffer.indexOf(0x0a)
        if (nlIdx === -1) break
        const line = buffer.subarray(0, nlIdx).toString('utf8')
        buffer = buffer.subarray(nlIdx + 1)
        void processMessage(line)
      }
    }
  }

  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    drainBuffer()
  })
  process.stdin.on('end', () => {
    if (buffer.length > 0) {
      void processMessage(buffer.toString('utf8'))
    }
  })
}

/**
 * 启动可选 Streamable HTTP 模式 MCP 服务（POST /mcp）
 */
export function startMcpHttpServer({ host = '127.0.0.1', port = 43121 } = {}) {
  const { handleRpc } = createMcpDispatcher()
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port}`)
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id')

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/mcp/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, transport: 'streamable-http', server: SERVER_INFO }))
      return
    }

    if (req.method === 'POST' && (url.pathname === '/mcp' || url.pathname === '/')) {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const raw = Buffer.concat(chunks).toString('utf8')
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
        return
      }
      const resp = await handleRpc(parsed)
      if (!resp) {
        res.writeHead(202)
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(resp))
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: '请使用 POST /mcp 发送 JSON-RPC 2.0 请求' }))
  })

  server.listen(port, host, () => {
    process.stderr.write(`[禾杨云盘工坊 MCP] Streamable HTTP 已监听 http://${host}:${port}/mcp\n`)
  })
  return server
}
