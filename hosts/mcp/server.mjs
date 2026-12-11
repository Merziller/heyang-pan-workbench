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

import crypto from 'node:crypto'
import http from 'node:http'
import {
  ensureLocalDaemonRunning,
  openUrlInBrowser,
  probeWorkbenchHealth,
} from '../../scripts/start-local.mjs'
import { buildMcpAppHtml } from './app-shell.mjs'

export const SERVER_INFO = Object.freeze({
  name: 'heyang-pan-workbench',
  version: '1.2.0',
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

function sanitizePushTarget(target) {
  if (!target || typeof target !== 'object') return null
  let baseUrl = ''
  try {
    const u = new URL(String(target.endpoint || ''))
    baseUrl = `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    baseUrl = String(target.endpoint || '')
  }
  const lastStatus =
    target.lastTestOk === true
      ? 'connected'
      : target.lastTestOk === false
        ? 'error'
        : target.lastPushAt
          ? 'pushed'
          : 'untested'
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
  }
}

function matchPushTarget(targets = [], { targetId = '', targetName = '' } = {}) {
  const list = Array.isArray(targets) ? targets : []
  const enabledList = list.filter((t) => t && t.enabled !== false)
  const cleanId = String(targetId || '').trim()
  const cleanName = String(targetName || '').trim()
  if (cleanId) {
    const hit = list.find((t) => String(t.id || '') === cleanId)
    if (!hit) return { target: null, reason: `未找到 ID 为 ${cleanId} 的外部推送站点` }
    if (hit.enabled === false) return { target: hit, disabled: true, reason: `推送站点「${hit.name}」当前已停用` }
    return { target: hit }
  }
  if (cleanName) {
    const norm = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/[\s·•\-_—–/|.,:：()（）【】\[\]「」《》]+/g, '')
    const rawLower = cleanName.toLowerCase()
    const normKey = norm(cleanName)
    const tokens = [
      ...new Set([
        ...(rawLower.match(/[a-z0-9.-]{2,}/g) || []),
        ...(normKey.match(/[\u4e00-\u9fa5]{2}/g) || []),
      ]),
    ]
    const score = (t) => {
      const nameStr = String(t.name || '')
      const epStr = String(t.endpoint || '').toLowerCase()
      const normName = norm(nameStr)
      const normEp = norm(epStr)
      let sc = 0
      if (normName && normName === normKey) sc = Math.max(sc, 100)
      if (normName && normKey && (normName.includes(normKey) || (normKey.length >= 2 && normKey.includes(normName)))) {
        sc = Math.max(sc, 88)
      }
      if (epStr && (epStr.includes(rawLower) || (normKey && normEp.includes(normKey)))) sc = Math.max(sc, 85)
      if (tokens.length > 0) {
        const hay = `${nameStr.toLowerCase()} ${epStr} ${String(t.preset || '').toLowerCase()}`
        const hits = tokens.filter((tk) => hay.includes(tk)).length
        if (hits > 0) sc = Math.max(sc, Math.round(40 + (hits / tokens.length) * 40))
      }
      if (/聚合|搜盘|网页|外部|导航|默认|站点/.test(cleanName)) {
        if (/聚合|搜盘|so\.|heyang|导航|opc/i.test(`${nameStr} ${epStr}`)) sc = Math.max(sc, 65)
        else if (t.isDefault) sc = Math.max(sc, 55)
      }
      return sc
    }
    const pick = (pool) => {
      let best = null
      let bestScore = 0
      for (const t of pool) {
        const sc = score(t)
        if (sc > bestScore || (sc === bestScore && sc > 0 && t.isDefault && !best?.isDefault)) {
          bestScore = sc
          best = t
        }
      }
      return bestScore > 0 ? best : null
    }
    const hitEnabled = pick(enabledList)
    if (hitEnabled) return { target: hitEnabled }
    if (enabledList.length === 1 && /聚合|网页|外部|站点|搜盘|默认/.test(cleanName)) {
      return { target: enabledList[0] }
    }
    const hitAny = pick(list)
    if (hitAny && hitAny.enabled === false) {
      return { target: hitAny, disabled: true, reason: `推送站点「${hitAny.name}」当前已停用` }
    }
    return { target: null, reason: `未匹配到名为「${cleanName}」的外部推送站点` }
  }
  const def = enabledList.find((t) => t.isDefault) || enabledList[0] || null
  return def ? { target: def } : { target: null, reason: '当前没有已启用的外部推送站点' }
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
        '对夸克、百度、UC、迅雷、阿里、移动、123、蓝奏、天翼、115、光鸭、悟空、PikPak、小飞机等多网盘分享链接执行批量免登录测活。links 同时支持字符串数组与 { url, passcode } 对象数组。',
      inputSchema: {
        type: 'object',
        properties: {
          links: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                url: { type: 'string', description: '网盘分享链接' },
                passcode: { type: 'string', description: '提取码（可选）' },
              },
              additionalProperties: true,
            },
            description: '待测活分享链接数组，兼容 ["https://..."] 字符串数组与 [{ url, passcode }] 对象数组',
          },
          url: { type: 'string', description: '快捷单条链接' },
          passcode: { type: 'string', description: '快捷单条链接提取码（可选）' },
          concurrency: { type: 'number', description: '可选测活并发数（1-12，默认 5）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const rawList = Array.isArray(args.links)
          ? args.links
          : args.url || args.shareUrl
            ? [{ url: String(args.url || args.shareUrl), passcode: String(args.passcode || args.pwd || '') }]
            : []
        const links = []
        for (const entry of rawList) {
          if (!entry) continue
          if (typeof entry === 'string') {
            const u = entry.trim()
            if (u) links.push({ url: u, passcode: '' })
          } else if (typeof entry === 'object') {
            const u = String(entry.shareUrl || entry.share_url || entry.url || '').trim()
            if (!u) continue
            const passcode = String(entry.passcode || entry.pwd || entry.password || '').trim()
            links.push({ url: u, passcode })
          }
        }
        if (!links.length) {
          return asToolResult('未提供待测活链接，请在 links 或 url 参数中传入分享地址。', {
            ok: true,
            results: [],
            aliveCount: 0,
          })
        }
        const body = { links }
        if (Number.isFinite(Number(args.concurrency)) && Number(args.concurrency) > 0) {
          body.concurrency = Number(args.concurrency)
        }
        const res = await apiCall('/api/discover/check-links', 'POST', body)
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
        '【通道 1 · 云端直转存，零占用本地硬盘】将外部网盘分享链接通过 SWRR 商业号池直接在云端完成转存并换取自有推广分享链，全程不下载到本地磁盘，可选冷备至 Google Drive。批量多条或 async:true 时自动走后台异步队列返回 taskId 防超时。',
      inputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                shareUrl: { type: 'string' },
                provider: { type: 'string' },
                passcode: { type: 'string' },
                category: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                aliases: { type: 'array', items: { type: 'string' } },
                summary: { type: 'string' },
                meta: { type: 'object', additionalProperties: true },
              },
              additionalProperties: true,
            },
            description: '资源数组 [{ title, shareUrl, provider, passcode, tags, aliases, summary, meta }]',
          },
          shareUrl: { type: 'string', description: '单条转存链接' },
          title: { type: 'string', description: '资源标题' },
          passcode: { type: 'string', description: '提取码（可选）' },
          targetProviders: {
            type: 'array',
            items: { type: 'string' },
            description: '目标网盘数组，例如 ["quark","baidu"]',
          },
          async: {
            type: 'boolean',
            description: '是否走异步任务队列并返回 taskId（多条批量 items.length > 1 时默认 true，单条默认 false，可显式覆盖）',
          },
          saveToLibrary: { type: 'boolean', description: '转存成功后是否自动去重入库（默认 true）' },
          cleanAds: { type: 'boolean', description: '是否自动清洗网盘广告文件（默认 true）' },
          coldBackupGoogle: { type: 'boolean', description: '是否同时冷备到 Google Drive' },
          attachBrandKit: { type: 'boolean', description: '可选：单次覆盖是否附带已启用的品牌配套件' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const items = Array.isArray(args.items) && args.items.length
          ? args.items
          : args.shareUrl
            ? [{
                title: args.title || '未命名资源',
                shareUrl: String(args.shareUrl),
                passcode: args.passcode || '',
                ...(args.provider ? { provider: args.provider } : {}),
                ...(args.category ? { category: args.category } : {}),
                ...(args.tags !== undefined ? { tags: args.tags } : {}),
                ...(args.aliases !== undefined ? { aliases: args.aliases } : {}),
                ...(args.summary !== undefined ? { summary: args.summary } : {}),
                ...(args.meta !== undefined ? { meta: args.meta } : {}),
              }]
            : []
        if (!items.length) {
          return asToolResult('请提供 shareUrl 或 items 以执行云端号池转存换链。', { ok: false, error: '缺少待转存链接' })
        }
        const shouldAsync = typeof args.async === 'boolean' ? args.async : items.length > 1
        const payload = {
          items,
          targetProviders: Array.isArray(args.targetProviders) && args.targetProviders.length
            ? args.targetProviders
            : ['quark'],
          coldBackupGoogle: Boolean(args.coldBackupGoogle),
          async: shouldAsync,
        }
        if (typeof args.attachBrandKit === 'boolean') payload.attachBrandKit = args.attachBrandKit
        if (typeof args.saveToLibrary === 'boolean') payload.saveToLibrary = args.saveToLibrary
        if (typeof args.cleanAds === 'boolean') payload.cleanAds = args.cleanAds
        const res = await apiCall('/api/discover/relay', 'POST', payload)
        const taskId = res?.task?.id || res?.taskId || ''
        const structured = res && typeof res === 'object' && taskId && !res.taskId
          ? { ...res, taskId }
          : res
        const summary = shouldAsync && taskId
          ? `已加入异步转存换链队列（共 ${items.length} 条，taskId: ${taskId}），可通过 list_tasks 跟踪进度。`
          : `已提交 ${items.length} 条资源云端直转存换链任务（零占用本地硬盘）。`
        return asToolResult(summary, structured)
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
          attachBrandKit: {
            type: 'boolean',
            description: '可选：单次覆盖是否附带已启用的品牌配套件',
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
        if (typeof args.attachBrandKit === 'boolean') {
          payload.attachBrandKit = args.attachBrandKit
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
    {
      name: 'batch_rename_cloud_files',
      title: '云盘目录文件批量重命名',
      description: '预览或执行指定网盘账号目录内文件的批量重命名（支持前缀/后缀/查找替换/去广告词/序号重排），默认仅预览不修改远端。',
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: '目标网盘账号 ID' },
          dirId: { type: 'string', description: '目录 ID（可选）' },
          dirPath: { type: 'string', description: '目录路径（可选，默认 /）' },
          rules: { type: 'object', description: '重命名规则 { prefix, suffix, find, replace, useRegex, stripAds, sequence }' },
          previewOnly: { type: 'boolean', description: 'true 仅预览（默认），false 真实应用重命名' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const aid = String(args.accountId || '').trim()
        if (!aid) return asToolResult('请提供目标网盘账号 ID (accountId)。', { ok: false, error: '缺少 accountId' })
        const qs = new URLSearchParams({ accountId: aid })
        if (args.dirId) qs.set('dirId', String(args.dirId))
        if (args.dirPath) qs.set('dirPath', String(args.dirPath))
        const listed = await apiCall(`/api/files/list?${qs.toString()}`, 'GET')
        if (!listed?.ok) return asToolResult(listed?.message || '列目录失败', listed)
        const endpoint = args.previewOnly === false ? '/api/files/batch-rename/apply' : '/api/files/batch-rename/preview'
        const res = await apiCall(endpoint, 'POST', {
          accountId: aid,
          items: listed.items || [],
          rules: args.rules || {},
        })
        return asToolResult(
          args.previewOnly === false
            ? `批量重命名执行完毕：成功 ${res?.succeeded || 0}/${res?.total || 0}。`
            : `批量重命名预览生成完毕：计划变更 ${res?.changedCount || 0} 项，冲突 ${res?.conflictCount || 0} 项。`,
          res,
        )
      },
    },
    {
      name: 'render_platform_promo',
      title: '9 大平台高定排版文案生成',
      description: '使用 QQ 群 / 贴吧 / 微博 / 知乎 / 腾讯频道 / B站 / 小红书 / 抖音 / 闲鱼 9 大专属模板一键渲染资料库多网盘推广文案（内置闲鱼敏感词与版权硬拦截）。',
      inputSchema: {
        type: 'object',
        properties: {
          platform: { type: 'string', description: '平台：qq_group|tieba|weibo|zhihu|qq_channel|bilibili|xiaohongshu|douyin|xianyu' },
          templateId: { type: 'string', description: '可选自定义模板 ID' },
          itemIds: { type: 'array', items: { type: 'string' }, description: '可选资料 ID 数组' },
          extraHashtags: { type: 'array', items: { type: 'string' }, description: '可选附加话题标签' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const res = await apiCall('/api/promo/render', 'POST', {
          platform: args.platform || 'qq_group',
          templateId: args.templateId || '',
          itemIds: Array.isArray(args.itemIds) ? args.itemIds : [],
          extraHashtags: Array.isArray(args.extraHashtags) ? args.extraHashtags : [],
        })
        return asToolResult(res?.text || '文案渲染完成。', res)
      },
    },
    {
      name: 'send_test_notification',
      title: '发送多渠道实时测试通知',
      description: '通过企业微信/钉钉/飞书/微信 Server酱/PushPlus/自定义 Webhook 发送一条实时连通性测试通知。',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: '可选渠道：wecom|dingtalk|feishu|serverchan|pushplus|custom_webhook' },
          title: { type: 'string', description: '测试通知标题' },
          message: { type: 'string', description: '测试通知正文' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const res = await apiCall('/api/notify/test', 'POST', {
          channel: args.channel || '',
          title: args.title || undefined,
          message: args.message || '',
        })
        return asToolResult(res?.message || '测试通知已触发。', res)
      },
    },
    {
      name: 'export_backup_summary',
      title: '生成系统备份快照摘要',
      description: '生成当前商业资料库、多盘号池、搜索源、排版模板与定时推送任务的备份统计与完整性摘要（不含私密隔离舱与明文凭据）。',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
      async execute() {
        const res = await apiCall('/api/backup/export', 'POST', { includeCredentials: false })
        const counts = res?.backup?.counts || {}
        return asToolResult(
          `备份快照已校验：资料库 ${counts.libraryItems || 0} 条、链接 ${counts.libraryLinks || 0} 条、号池账号 ${counts.accounts || 0} 个、搜索源 ${counts.sources || 0} 个。`,
          {
            ok: Boolean(res?.ok),
            filename: res?.filename || '',
            schema: res?.backup?.schema || '',
            checksumSha256: res?.backup?.checksumSha256 || '',
            counts,
          },
        )
      },
    },
    {
      name: 'configure_brand_kit',
      title: '配置可控品牌配套件（Brand Kit）',
      description:
        '查询或更新「可控品牌配套件 / 推广附件（如群二维码、海报、纯文本说明卡）」的全局开关、放置方式（00_置顶根目录/原名根目录/独立子目录）与安全格式资产；默认关闭，传 {} 只读查看，严禁用于私密隔离舱。',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: '全局总开关（默认 false）' },
          placement: { type: 'string', description: '放置方式：root_pinned | root_original | subfolder' },
          subfolderName: { type: 'string', description: 'subfolder 模式子目录名（默认 00_官方说明与福利）' },
          applyOnRelay: { type: 'boolean', description: 'Tab 1 转存换链与跨盘桥接建链前自动附带' },
          applyOnLocalIngest: { type: 'boolean', description: 'Tab 2 本地上传与热文件夹自动附带' },
          skipGoogleColdBackup: { type: 'boolean', description: '是否跳过 Google Drive 纯冷备（默认 true）' },
          replaceSamePrefix: { type: 'boolean', description: '批量换新群码时是否覆盖同前缀旧件' },
          addTextCard: { type: 'object', description: '可选：在线新建文本说明卡 { fileName, displayName, content, pinnedPrefix }' },
          addLocalFile: { type: 'object', description: '可选：登记本地安全格式文件 { localPath, displayName, pinnedPrefix }' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const patch = {}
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
          if (args[k] !== undefined) patch[k] = args[k]
        }
        let state = Object.keys(patch).length > 0
          ? await apiCall('/api/brand-kit', 'PUT', patch)
          : await apiCall('/api/brand-kit', 'GET')
        if (args.addTextCard && typeof args.addTextCard === 'object') {
          await apiCall('/api/brand-kit/assets', 'POST', { kind: 'text_card', ...args.addTextCard })
          state = await apiCall('/api/brand-kit', 'GET')
        }
        if (args.addLocalFile && typeof args.addLocalFile === 'object') {
          await apiCall('/api/brand-kit/assets', 'POST', { kind: 'local_file', ...args.addLocalFile })
          state = await apiCall('/api/brand-kit', 'GET')
        }
        const cfg = state?.config || {}
        return asToolResult(
          `品牌配套件状态：${cfg.enabled ? '已开启' : '已关闭（安全默认）'}，放置策略 ${cfg.placement || 'root_pinned'}，已启用资产 ${state?.enabledAssetCount || 0} 件。`,
          state,
        )
      },
    },
    {
      name: 'batch_attach_brand_kit',
      title: '批量向云盘历史目录附带品牌配套件',
      description:
        '创建异步任务，将最新已启用的品牌配套件（如最新群二维码、海报、说明卡）一键批量投放到指定网盘账号的多个历史目录，支持 replaceSamePrefix 替换旧群码。',
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: '目标网盘账号 ID' },
          folders: {
            type: 'array',
            items: { type: 'object' },
            description: '云端目标目录数组 [{ fid, path, name }]',
          },
          assetIds: { type: 'array', items: { type: 'string' }, description: '可选：指定资产 ID 列表' },
          placement: { type: 'string', description: '可选：覆盖放置方式 root_pinned | root_original | subfolder' },
          subfolderName: { type: 'string', description: '可选：subfolder 模式单次覆盖子目录名' },
          replaceSamePrefix: { type: 'boolean', description: '可选：是否覆盖目标目录内同名/同前缀旧文件' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const res = await apiCall('/api/files/batch-attach-brand-kit', 'POST', {
          accountId: String(args.accountId || '').trim(),
          folders: Array.isArray(args.folders) ? args.folders : [],
          assetIds: Array.isArray(args.assetIds) ? args.assetIds : undefined,
          placement: args.placement || undefined,
          subfolderName: args.subfolderName || undefined,
          replaceSamePrefix: typeof args.replaceSamePrefix === 'boolean' ? args.replaceSamePrefix : undefined,
        })
        return asToolResult(
          res?.ok
            ? `已创建批量附带品牌配套件任务（${res.folderCount || 0} 个目录 · ${res.assetCount || 0} 件资产）。`
            : res?.message || '批量附带品牌配套件请求失败。',
          res,
        )
      },
    },
    {
      name: 'share_cloud_files',
      title: '网盘已有文件一键建链入库',
      description:
        '为指定网盘账号中已有的历史目录或自行保存文件直接生成分享链接，并自动收录至 SyncPan 多盘资料库，可选顺手推送至外部聚合搜盘站。',
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: '网盘账号 ID（可先通过 pool_overview 查询）' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                path: { type: 'string' },
                isDir: { type: 'boolean' },
              },
              additionalProperties: true,
            },
            description: '待建链的文件或文件夹条目数组',
          },
          mode: { type: 'string', description: '建链模式：each（逐项建链，默认）| bundle（合集建链）' },
          title: { type: 'string', description: '资料库收录标题（可选）' },
          passcode: { type: 'string', description: '自定义提取码（可选）' },
          autoIndex: { type: 'boolean', description: '是否自动收录进 03 资料库（默认 true）' },
          autoPush: { type: 'boolean', description: '入库后是否顺手推送至已启用的聚合搜盘站（默认 false）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const res = await apiCall('/api/files/share-and-index', 'POST', {
          accountId: String(args.accountId || '').trim(),
          items: Array.isArray(args.items) ? args.items : [],
          mode: args.mode === 'bundle' ? 'bundle' : 'each',
          title: String(args.title || '').trim(),
          passcode: String(args.passcode || '').trim(),
          autoIndex: args.autoIndex !== false,
          autoPush: Boolean(args.autoPush),
        })
        return asToolResult(
          res?.ok
            ? `已为 ${res.succeeded || res.results?.length || 0} 项网盘已有文件生成分享链${res.indexedCount ? `并收录入资料库 (${res.indexedCount} 条)` : ''}。`
            : res?.error || res?.message || '网盘已有文件建链失败。',
          res,
        )
      },
    },
    {
      name: 'list_push_targets',
      title: '查询外部推送站点清单',
      description:
        '列出所有已配置的外部推送站点与聚合网页（例如「禾杨智绘 · 聚合搜盘」so.heyangai.com、Webhook、飞书/钉钉表格等），严格脱敏不返回任何密钥。',
      inputSchema: {
        type: 'object',
        properties: {
          enabledOnly: { type: 'boolean', description: '可选：是否仅返回已启用的外部推送站点（默认 false）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const res = await apiCall('/api/push-targets', 'GET')
        const rawList = Array.isArray(res?.targets) ? res.targets : []
        const filtered = args.enabledOnly === true ? rawList.filter((t) => t.enabled !== false) : rawList
        const targets = filtered.map((t) => sanitizePushTarget(t)).filter(Boolean)
        const structured = {
          ok: Boolean(res?.ok !== false),
          total: targets.length,
          enabledCount: targets.filter((t) => t.enabled).length,
          targets,
        }
        return asToolResult(
          `已查询到 ${targets.length} 个外部推送站点（已启用 ${structured.enabledCount} 个）。`,
          structured,
        )
      },
    },
    {
      name: 'push_to_external_site',
      title: '推送资料至外部聚合站点',
      description:
        '将商业资料库条目或直接提供的网盘分享链接真实推送至外部聚合站点/网页（如「禾杨智绘 · 聚合搜盘」so.heyangai.com）。支持站点名/域名模糊匹配；若提供 shareUrl 将自动入库或复用同链接条目（尊重用户指定 title）后再推送。',
      inputSchema: {
        type: 'object',
        properties: {
          targetId: { type: 'string', description: '可选：目标推送站点 ID' },
          targetName: { type: 'string', description: '可选：目标站点名称或域名关键词（如 禾杨智绘·聚合搜盘 / 聚合网页 / so.heyangai.com）' },
          libraryItemIds: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：待推送的商业资料库条目 ID 列表',
          },
          query: { type: 'string', description: '可选：按关键词在资料库中检索待推送条目' },
          title: { type: 'string', description: '可选：资源正式名称/发布标题（尊重用户明确指定的标题）' },
          shareUrl: { type: 'string', description: '可选：网盘分享链接（未入库时自动收录进 03 资料库再推送）' },
          provider: { type: 'string', description: '可选：网盘类型（可由链接自动识别）' },
          passcode: { type: 'string', description: '可选：分享提取码' },
          category: { type: 'string', description: '可选：资料分类' },
          summary: { type: 'string', description: '可选：资料简介说明' },
          latest: { type: 'boolean', description: '可选：未指定条目时设为 true 推送资料库最新 1 条' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const listRes = await apiCall('/api/push-targets', 'GET')
        const allTargets = Array.isArray(listRes?.targets) ? listRes.targets : []
        if (!allTargets.length) {
          return asToolResult('尚未配置外部推送站点，请先在外部推送中心添加站点。', {
            ok: false,
            code: 'NO_PUSH_TARGET_CONFIGURED',
          })
        }
        const matched = matchPushTarget(allTargets, {
          targetId: args.targetId || '',
          targetName: args.targetName || '',
        })
        if (!matched.target || matched.disabled) {
          return asToolResult(matched.reason || '未找到匹配的可用外部推送站点。', {
            ok: false,
            code: matched.disabled ? 'PUSH_TARGET_DISABLED' : 'PUSH_TARGET_NOT_FOUND',
            message: matched.reason,
            availableTargets: allTargets.map((t) => sanitizePushTarget(t)),
          })
        }
        const target = matched.target
        const safeTarget = sanitizePushTarget(target)
        const itemIds = []
        const autoIndexedItems = []
        const cleanTitle = String(args.title || '').trim()
        const cleanSummary = String(args.summary || '').trim()
        const cleanCategory = String(args.category || '').trim()
        const cleanPasscode = String(args.passcode || '').trim()

        const rawIds = Array.isArray(args.libraryItemIds)
          ? args.libraryItemIds
          : Array.isArray(args.itemIds)
            ? args.itemIds
            : args.itemId || args.libraryItemId
              ? [args.itemId || args.libraryItemId]
              : []
        for (const id of rawIds) {
          const s = String(id || '').trim()
          if (s && !itemIds.includes(s)) itemIds.push(s)
        }
        if (itemIds.length === 1 && (cleanTitle || cleanSummary || cleanCategory)) {
          const patch = {}
          if (cleanTitle) patch.title = cleanTitle
          if (cleanSummary) patch.summary = cleanSummary
          if (cleanCategory) patch.category = cleanCategory
          await apiCall(`/api/library/${encodeURIComponent(itemIds[0])}`, 'PATCH', patch)
        }

        const cleanUrl = String(args.shareUrl || args.url || '').trim()
        if (cleanUrl) {
          const qs = new URLSearchParams({ q: cleanUrl, limit: '30' })
          const found = await apiCall(`/api/library?${qs.toString()}`, 'GET')
          const existing = (Array.isArray(found?.items) ? found.items : []).find((it) =>
            (it.links || []).some((l) => String(l.shareUrl || '').trim() === cleanUrl),
          )
          if (existing) {
            const patch = {}
            if (cleanTitle && cleanTitle !== existing.title) patch.title = cleanTitle
            if (cleanSummary && cleanSummary !== existing.summary) patch.summary = cleanSummary
            if (cleanCategory) patch.category = cleanCategory
            if (Object.keys(patch).length > 0) {
              await apiCall(`/api/library/${encodeURIComponent(existing.id)}`, 'PATCH', patch)
            }
            if (!itemIds.includes(existing.id)) itemIds.push(existing.id)
            autoIndexedItems.push({
              id: existing.id,
              title: cleanTitle || existing.title,
              action: Object.keys(patch).length > 0 ? 'reused_and_updated' : 'reused',
            })
          } else {
            const created = await apiCall('/api/library', 'POST', {
              title: cleanTitle || '网盘分享资料',
              category: cleanCategory,
              summary: cleanSummary,
              sourceType: 'mcp_push',
              links: [
                {
                  provider: String(args.provider || '').trim(),
                  shareUrl: cleanUrl,
                  passcode: cleanPasscode,
                  status: 'alive',
                  alive: true,
                },
              ],
            })
            if (created?.item?.id) {
              if (!itemIds.includes(created.item.id)) itemIds.push(created.item.id)
              autoIndexedItems.push({ id: created.item.id, title: created.item.title, action: 'created' })
            }
          }
        }

        const cleanQuery = String(args.query || '').trim()
        if (!itemIds.length && cleanQuery) {
          const qs = new URLSearchParams({ q: cleanQuery, limit: '10' })
          const found = await apiCall(`/api/library?${qs.toString()}`, 'GET')
          const items = Array.isArray(found?.items) ? found.items : []
          const exact = items.find((it) => String(it.title || '').trim().toLowerCase() === cleanQuery.toLowerCase())
          for (const it of exact ? [exact] : items) {
            if (it?.id && !itemIds.includes(it.id)) itemIds.push(it.id)
          }
        }

        if (!itemIds.length && cleanTitle) {
          const qs = new URLSearchParams({ q: cleanTitle, limit: '5' })
          const found = await apiCall(`/api/library?${qs.toString()}`, 'GET')
          for (const it of Array.isArray(found?.items) ? found.items : []) {
            if (it?.id && !itemIds.includes(it.id)) itemIds.push(it.id)
          }
        }

        if (!itemIds.length && args.latest === true) {
          const latestRes = await apiCall('/api/library?limit=1', 'GET')
          if (latestRes?.items?.[0]?.id) itemIds.push(latestRes.items[0].id)
        }

        if (!itemIds.length) {
          return asToolResult('未找到待推送的资料条目，请提供 libraryItemIds、query、shareUrl 或设置 latest: true。', {
            ok: false,
            code: 'NO_ITEMS_TO_PUSH',
            target: safeTarget,
          })
        }

        if (itemIds.length === 1) {
          const pushRes = await apiCall(`/api/library/${encodeURIComponent(itemIds[0])}/push`, 'POST', {
            targetId: target.id,
          })
          const structured = {
            ok: Boolean(pushRes?.ok),
            written: Boolean(pushRes?.ok),
            target: safeTarget,
            totalItems: 1,
            succeededCount: pushRes?.ok ? 1 : 0,
            failedCount: pushRes?.ok ? 0 : 1,
            autoIndexedItems,
            result: pushRes,
          }
          return asToolResult(
            pushRes?.message || (pushRes?.ok ? `已推送至「${safeTarget.name}」。` : `推送至「${safeTarget.name}」失败。`),
            structured,
          )
        }

        const batchRes = await apiCall('/api/library/batch-push', 'POST', {
          itemIds,
          targetId: target.id,
        })
        const structured = {
          ok: Boolean(batchRes?.ok),
          written: Boolean(batchRes?.ok),
          target: safeTarget,
          totalItems: batchRes?.total || itemIds.length,
          succeededCount: Number(batchRes?.succeeded || 0),
          failedCount: Number(batchRes?.failed || 0),
          autoIndexedItems,
          result: batchRes,
        }
        return asToolResult(
          batchRes?.message || `已向「${safeTarget.name}」批量推送 ${structured.succeededCount}/${structured.totalItems} 条资料。`,
          structured,
        )
      },
    },
    {
      name: 'inspect_share_tree',
      title: '免登录钻取分享目录树',
      description:
        '免登录钻取任意网盘分享链接内部目录树（夸克/百度/UC/阿里/迅雷），返回文件清单、子目录作品名 (subItems)、总大小及是否 ≥ 10GB 大合集标识。',
      inputSchema: {
        type: 'object',
        properties: {
          shareUrl: { type: 'string', description: '待钻取的网盘分享链接' },
          passcode: { type: 'string', description: '提取码（可选）' },
          provider: { type: 'string', description: '可选网盘类型，留空自动识别' },
          dirId: { type: 'string', description: '可选子目录 ID' },
          dirPath: { type: 'string', description: '可选子目录路径（百度适用）' },
          keyword: { type: 'string', description: '可选筛选关键词' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const cleanUrl = String(args.shareUrl || args.url || '').trim()
        if (!cleanUrl) return asToolResult('请提供分享链接 shareUrl。', { ok: false, code: 'INVALID_SHARE_URL' })
        const res = await apiCall('/api/discover/inspect-share', 'POST', {
          shareUrl: cleanUrl,
          passcode: String(args.passcode || args.pwd || '').trim(),
          provider: String(args.provider || '').trim(),
          dirId: args.dirId ?? '',
          dirPath: args.dirPath ?? '',
          keyword: String(args.keyword || '').trim(),
        })
        const items = Array.isArray(res?.items) ? res.items : []
        const totalSizeBytes = Number(
          res?.totalSizeBytes || items.reduce((acc, it) => acc + Math.max(0, Number(it?.sizeBytes || it?.size || 0)), 0),
        )
        const subItems = [...new Set(items.map((it) => String(it?.name || '').trim()).filter(Boolean))].slice(0, 40)
        const structured = {
          ...res,
          totalSizeBytes,
          isLargeCollection: totalSizeBytes >= 10 * 1024 * 1024 * 1024,
          subItems,
        }
        return asToolResult(
          res?.ok
            ? `目录树钻取完成：共 ${items.length} 项（总大小 ${res.totalSizeText || `${(totalSizeBytes / (1024 ** 3)).toFixed(2)} GB`}）。`
            : res?.message || '目录树钻取失败。',
          structured,
        )
      },
    },
    {
      name: 'manage_sources',
      title: '聚合搜盘源管理与一键测通',
      description:
        '查看全部已配置的聚合搜盘源（158 / Pan-Relay / 禾杨智绘聚合搜盘 / 个人资源站），支持 action="list" | "toggle" | "test" 启停某个源或一键测通（严格脱敏不返回密钥与 Cookie）。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', description: '操作：list（默认）| toggle | test' },
          sourceId: { type: 'string', description: '目标搜索源 ID' },
          sourceName: { type: 'string', description: '目标搜索源名称关键词模糊匹配' },
          enabled: { type: 'boolean', description: 'action=toggle 时的目标启停状态' },
          keyword: { type: 'string', description: 'action=test 时的测试关键词' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const action = String(args.action || 'list').trim().toLowerCase()
        const listRes = await apiCall('/api/sources', 'GET')
        const rawSources = Array.isArray(listRes?.sources) ? listRes.sources : []
        const sanitize = (s) => ({
          id: String(s?.id || ''),
          name: String(s?.name || ''),
          type: String(s?.type || ''),
          baseUrl: String(s?.baseUrl || ''),
          enabled: s?.enabled !== false,
          priority: Number(s?.priority || 10),
          hasApiKey: Boolean(s?.hasApiKey),
          hasCookie: Boolean(s?.hasCookie),
          lastStatus: String(s?.lastStatus || 'unknown'),
        })
        const findOne = () => {
          const sid = String(args.sourceId || '').trim()
          if (sid) return rawSources.find((s) => s.id === sid) || null
          const sn = String(args.sourceName || args.name || '').trim().toLowerCase()
          if (!sn) return null
          return (
            rawSources.find((s) => String(s.name || '').toLowerCase() === sn) ||
            rawSources.find((s) => `${s.name} ${s.baseUrl} ${s.type}`.toLowerCase().includes(sn)) ||
            null
          )
        }
        if (action === 'list') {
          const sources = rawSources.map(sanitize)
          return asToolResult(`共配置 ${sources.length} 个聚合搜索源（启用 ${sources.filter((s) => s.enabled).length} 个）。`, {
            ok: true,
            action: 'list',
            total: sources.length,
            enabledCount: sources.filter((s) => s.enabled).length,
            sources,
          })
        }
        if (action === 'toggle') {
          const hit = findOne()
          if (!hit) return asToolResult('未找到匹配的聚合搜索源。', { ok: false, code: 'SOURCE_NOT_FOUND', sources: rawSources.map(sanitize) })
          const nextEnabled = args.enabled !== undefined ? Boolean(args.enabled) : !hit.enabled
          const upd = await apiCall(`/api/sources/${encodeURIComponent(hit.id)}`, 'PATCH', { enabled: nextEnabled })
          return asToolResult(`搜索源「${hit.name}」已${nextEnabled ? '启用' : '停用'}。`, {
            ok: Boolean(upd?.ok),
            action: 'toggle',
            source: upd?.source ? sanitize(upd.source) : sanitize({ ...hit, enabled: nextEnabled }),
          })
        }
        if (action === 'test') {
          const hit = findOne()
          if (hit) {
            const tr = await apiCall(`/api/sources/${encodeURIComponent(hit.id)}/test`, 'POST', { keyword: String(args.keyword || '').trim() })
            return asToolResult(tr?.ok ? `搜索源「${hit.name}」测通成功。` : `搜索源「${hit.name}」测通失败。`, {
              ok: Boolean(tr?.ok),
              action: 'test',
              source: sanitize(hit),
              result: tr,
            })
          }
          const enabledSources = rawSources.filter((s) => s.enabled !== false)
          const results = []
          for (const s of enabledSources) {
            const tr = await apiCall(`/api/sources/${encodeURIComponent(s.id)}/test`, 'POST', { keyword: String(args.keyword || '').trim() })
            results.push({ source: sanitize(s), ok: Boolean(tr?.ok), latencyMs: Number(tr?.latencyMs || 0), message: tr?.message || '' })
          }
          const passedCount = results.filter((r) => r.ok).length
          return asToolResult(`已完成 ${results.length} 个启用搜索源测通：通过 ${passedCount} 个。`, {
            ok: passedCount > 0 || results.length === 0,
            action: 'test',
            testedCount: results.length,
            passedCount,
            results,
          })
        }
        return asToolResult('action 仅支持 list | toggle | test。', { ok: false, code: 'INVALID_ACTION' })
      },
    },
    {
      name: 'get_bridge_policy',
      title: '查看智能跨盘双模缓存策略',
      description: '查询智能跨盘双模缓存模式（smart | staged_disk | zero_disk）、阈值 bridgeDiskThresholdGb（默认 50 GB）及本机实时磁盘剩余空间。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: true },
      async execute() {
        const res = await apiCall('/api/settings/bridge', 'GET')
        return asToolResult(
          `当前跨盘缓存策略：${res?.bridgeCacheMode || 'smart'}，阈值 ${res?.bridgeDiskThresholdGb ?? 50} GB，可用磁盘 ${res?.freeDiskText || '未知'}。`,
          res,
        )
      },
    },
    {
      name: 'update_bridge_policy',
      title: '修改智能跨盘双模缓存策略',
      description: '修改并持久化跨盘双模缓存模式（smart | staged_disk | zero_disk）、阈值 bridgeDiskThresholdGb（1~500 GB）与安全临时缓存目录。',
      inputSchema: {
        type: 'object',
        properties: {
          bridgeCacheMode: { type: 'string', description: 'smart | staged_disk | zero_disk' },
          bridgeDiskThresholdGb: { type: 'number', description: '整包暂存上限阈值（GB，1~500，默认 50）' },
          bridgeTempDir: { type: 'string', description: '可选：自定义临时缓存目录（空串恢复默认）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const patch = {}
        if (args.bridgeCacheMode !== undefined) patch.bridgeCacheMode = args.bridgeCacheMode
        if (args.bridgeDiskThresholdGb !== undefined) patch.bridgeDiskThresholdGb = Number(args.bridgeDiskThresholdGb)
        if (args.bridgeTempDir !== undefined) patch.bridgeTempDir = String(args.bridgeTempDir)
        const res = await apiCall('/api/settings/bridge', 'PUT', patch)
        return asToolResult(
          res?.ok
            ? `跨盘缓存策略已更新：${res.bridgeCacheMode} / 阈值 ${res.bridgeDiskThresholdGb} GB。`
            : res?.message || '跨盘缓存策略更新失败。',
          res,
        )
      },
    },
    {
      name: 'get_folder_sizes',
      title: '异步统计网盘文件夹体积与高收益大合集',
      description: '统计指定网盘账号文件夹（或当前目录全部子文件夹）的真实总大小与文件数，自动筛选 ≥ 10GB 高收益大合集。',
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: '目标网盘账号 ID' },
          dirId: { type: 'string', description: '可选目录 ID（未传 folders 时自动列此目录）' },
          dirPath: { type: 'string', description: '可选目录路径（默认 /）' },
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
              additionalProperties: true,
            },
            description: '可选指定文件夹数组',
          },
          deep: { type: 'boolean', description: '是否深度递归统计（默认 false）' },
          minLargeGb: { type: 'number', description: '大合集判定阈值 GB（默认 10）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const aid = String(args.accountId || '').trim()
        if (!aid) return asToolResult('请提供目标网盘账号 ID (accountId)。', { ok: false, code: 'ACCOUNT_ID_REQUIRED' })
        let folders = Array.isArray(args.folders) ? args.folders : []
        if (!folders.length) {
          const qs = new URLSearchParams({ accountId: aid })
          if (args.dirId) qs.set('dirId', String(args.dirId))
          if (args.dirPath) qs.set('dirPath', String(args.dirPath))
          const listed = await apiCall(`/api/files/list?${qs.toString()}`, 'GET')
          if (!listed?.ok) return asToolResult(listed?.message || '读取目录失败。', listed)
          folders = (listed.items || [])
            .filter((it) => it?.isDir && !it?.systemProtected)
            .map((it) => ({ id: String(it.id || it.fid || ''), path: String(it.path || ''), name: String(it.name || '') }))
        }
        const res = await apiCall('/api/files/folder-sizes', 'POST', { accountId: aid, folders, deep: Boolean(args.deep) })
        const minBytes = Math.max(0.1, Number(args.minLargeGb || 10)) * 1024 * 1024 * 1024
        const nameByKey = new Map(folders.map((f) => [String(f.id || f.fid || f.path || '').trim(), String(f.name || '').trim()]))
        const rawResults = res?.results
        const resultList = Array.isArray(rawResults)
          ? rawResults
          : rawResults && typeof rawResults === 'object'
            ? Object.entries(rawResults).map(([k, v]) => ({
                ...(v && typeof v === 'object' ? v : {}),
                key: k,
                name: String(v?.name || nameByKey.get(k) || nameByKey.get(String(v?.id || '')) || k),
              }))
            : []
        const largeCollections = resultList.filter((r) => Number(r?.sizeBytes ?? r?.totalBytes ?? 0) >= minBytes)
        return asToolResult(
          `已完成 ${resultList.length} 个文件夹体积统计，发现 ${largeCollections.length} 个 ≥ ${args.minLargeGb || 10}GB 大合集。`,
          { ...res, items: resultList, largeCollectionCount: largeCollections.length, largeCollections },
        )
      },
    },
    {
      name: 'probe_pool_accounts',
      title: '一键探活多盘号池与剩余空间',
      description: '一键探活指定账号、指定网盘或全部 7 盘商业号池，实时汇报在线数、异常数与各盘剩余容量。',
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: '可选：仅探活指定账号 ID' },
          provider: { type: 'string', description: '可选：仅探活指定网盘（quark|baidu|uc|xunlei|aliyun|caiyun|google_drive）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const aid = String(args.accountId || '').trim()
        if (aid) {
          const res = await apiCall(`/api/pool/accounts/${encodeURIComponent(aid)}/probe`, 'POST', {})
          return asToolResult(res?.ok ? `账号 ${aid} 探活在线。` : `账号 ${aid} 探活失败。`, res)
        }
        const res = await apiCall('/api/pool/probe-all', 'POST', { provider: String(args.provider || '').trim() })
        return asToolResult(
          `号池探活完成：在线 ${res?.succeeded || 0}/${res?.total || 0} 个账号。`,
          res,
        )
      },
    },
    {
      name: 'retry_failed_task',
      title: '失败网盘增量补跑',
      description: '查看失败或部分成功任务并一键触发「仅补同步/补传失败盘」，自动跳过已成功盘并合并回原资料库条目。',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '待增量补跑的任务 ID；留空则返回失败任务清单' },
          providers: { type: 'array', items: { type: 'string' }, description: '可选：显式指定补跑网盘列表' },
          autoLatest: { type: 'boolean', description: '未传 taskId 时设为 true 自动补跑最近失败任务' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        let tid = String(args.taskId || '').trim()
        if (!tid) {
          const listRes = await apiCall('/api/tasks?limit=50', 'GET')
          const retryable = (Array.isArray(listRes?.tasks) ? listRes.tasks : []).filter(
            (t) => ['local_ingest', 'batch_relay'].includes(t.type) && (t.status === 'failed' || Boolean(t?.result?.partial)),
          )
          if (args.autoLatest === true && retryable[0]?.id) {
            tid = retryable[0].id
          } else {
            return asToolResult(`找到 ${retryable.length} 条可增量补跑的失败/部分成功任务。`, {
              ok: true,
              mode: 'list_retryable',
              count: retryable.length,
              tasks: retryable,
            })
          }
        }
        const res = await apiCall(`/api/tasks/${encodeURIComponent(tid)}/retry-failed`, 'POST', {
          providers: Array.isArray(args.providers) ? args.providers : [],
        })
        return asToolResult(res?.message || (res?.ok ? '已触发失败盘增量补跑。' : '增量补跑触发失败。'), res)
      },
    },
    {
      name: 'update_library_item',
      title: '资料库元数据维护与死链清理',
      description: '修改 03 资料库条目的标题、分类、简介、标签、别名/内层子作品索引 (aliases/subItems)，或执行清理失效死链条目 (action="cleanup_dead")。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'update（默认）| cleanup_dead' },
          itemId: { type: 'string', description: '资料库条目 ID' },
          title: { type: 'string', description: '新标题' },
          category: { type: 'string', description: '新分类' },
          summary: { type: 'string', description: '新简介' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签数组' },
          aliases: { type: 'array', items: { type: 'string' }, description: '搜索别名数组' },
          subItems: { type: 'array', items: { type: 'string' }, description: '内层子作品索引数组（自动并入 aliases）' },
          cleanupMode: { type: 'string', description: 'delete_dead_items | prune_dead_links' },
          itemIds: { type: 'array', items: { type: 'string' }, description: 'cleanup_dead 时可选限定条目 ID 列表' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const action = String(args.action || 'update').trim().toLowerCase()
        if (action === 'cleanup_dead') {
          const res = await apiCall('/api/library/cleanup-dead', 'POST', {
            mode: args.cleanupMode || 'delete_dead_items',
            itemIds: Array.isArray(args.itemIds) ? args.itemIds : [],
          })
          return asToolResult(res?.message || '死链清理完成。', res)
        }
        const id = String(args.itemId || args.id || '').trim()
        if (!id) return asToolResult('请提供资料条目 ID (itemId)。', { ok: false, code: 'ITEM_ID_REQUIRED' })
        const patch = {}
        if (args.title !== undefined) patch.title = String(args.title)
        if (args.category !== undefined) patch.category = String(args.category)
        if (args.summary !== undefined) patch.summary = String(args.summary)
        if (Array.isArray(args.tags)) patch.tags = args.tags
        if (Array.isArray(args.subItems)) {
          patch.subItems = [...new Set(args.subItems.map(String).filter(Boolean))].slice(0, 500)
        }
        if (Array.isArray(args.aliases) || Array.isArray(args.subItems)) {
          const existing = await apiCall(`/api/library/${encodeURIComponent(id)}`, 'GET').catch(() => ({}))
          const baseAliases = !Array.isArray(args.aliases) && Array.isArray(existing?.item?.aliases) ? existing.item.aliases : []
          patch.aliases = [...new Set([...baseAliases, ...(args.aliases || []), ...(args.subItems || [])].map(String).filter(Boolean))]
        }
        const res = await apiCall(`/api/library/${encodeURIComponent(id)}`, 'PATCH', patch)
        return asToolResult(res?.ok ? `资料库条目 ${id} 已更新。` : res?.message || '资料库更新失败。', res)
      },
    },
    {
      name: 'list_cloud_files',
      title: '在线浏览云盘目录文件',
      description: '浏览指定商业号池网盘账号的云端目录文件列表，辅助定位历史大合集文件夹或待整理文件。',
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: '目标网盘账号 ID' },
          dirId: { type: 'string', description: '目录 ID（可选）' },
          dirPath: { type: 'string', description: '目录路径（默认 /）' },
          page: { type: 'number', description: '页码（默认 1）' },
          size: { type: 'number', description: '每页条数（默认 50）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const aid = String(args.accountId || '').trim()
        if (!aid) return asToolResult('请提供账号 ID (accountId)。', { ok: false, code: 'ACCOUNT_ID_REQUIRED' })
        const qs = new URLSearchParams({ accountId: aid, page: String(args.page || 1), size: String(args.size || 50) })
        if (args.dirId) qs.set('dirId', String(args.dirId))
        if (args.dirPath) qs.set('dirPath', String(args.dirPath))
        const res = await apiCall(`/api/files/list?${qs.toString()}`, 'GET')
        return asToolResult(`目录读取完成：共 ${Array.isArray(res?.items) ? res.items.length : 0} 项。`, res)
      },
    },
    {
      name: 'auto_monetize_pipeline',
      title: '一键全自动变现流水线',
      description:
        '【旗舰一条龙变现流水线】自动串联 5 大核心环节：Step 1 多源搜盘+私有库优先+测活选优 → Step 2 智能双模跨盘转存换链并入库（顺手索引子作品）→ Step 3 自动推送上线至聚合网页（如「禾杨智绘 · 聚合搜盘」）→ Step 4 自动产出多平台爆款推广文案 → Step 5 返回完整结构化战报回执。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '待搜寻与变现的资源关键词' },
          targetProviders: { type: 'array', items: { type: 'string' }, description: '目标分发网盘数组，留空自动选全部在线主盘' },
          category: { type: 'string', description: '可选品类过滤' },
          customTitle: { type: 'string', description: '可选自定义发布标题' },
          pushToSite: { type: 'boolean', description: '是否自动推送上线至聚合网页（默认 true）' },
          targetSiteName: { type: 'string', description: '可选目标外部推送站名或域名' },
          promoPlatforms: { type: 'array', items: { type: 'string' }, description: '推广文案平台数组，默认 ["xiaohongshu","qq_group","community"]' },
          checkLinks: { type: 'boolean', description: '是否对候选外部链接测活选优（默认 true）' },
          autoSelectBest: { type: 'boolean', description: '是否自动按存活度择优选链（默认 true）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const query = String(args.query || '').trim()
        if (!query) return asToolResult('请提供搜索关键词 query。', { ok: false, code: 'QUERY_REQUIRED' })
        const wantPush = args.pushToSite !== false
        const wantCheck = args.checkLinks !== false
        const promoPlatforms =
          Array.isArray(args.promoPlatforms) && args.promoPlatforms.length > 0
            ? args.promoPlatforms.map(String)
            : ['xiaohongshu', 'qq_group', 'community']

        let targetProviders = Array.isArray(args.targetProviders) ? args.targetProviders.map((p) => String(p).toLowerCase()).filter(Boolean) : []
        if (!targetProviders.length) {
          const ov = await apiCall('/api/pool/overview', 'GET').catch(() => ({}))
          targetProviders = [
            ...new Set(
              (Array.isArray(ov?.accounts) ? ov.accounts : [])
                .filter((a) => a && a.enabled !== false && a.hasCredential && a.provider !== 'google_drive' && a.status !== 'circuit_open')
                .map((a) => String(a.provider).toLowerCase()),
            ),
          ]
        }
        if (!targetProviders.length) targetProviders = ['quark', 'baidu']

        // Step 1: 查私有库 + 多源搜盘 + 测活选优
        const libSearch = await apiCall(`/api/library?q=${encodeURIComponent(query)}&limit=10`, 'GET').catch(() => ({}))
        const bestPrivate = (Array.isArray(libSearch?.items) ? libSearch.items : []).find(
          (it) => (it.links || []).some((l) => l.shareUrl && l.status !== 'dead' && !l.isVoid),
        )
        const disc = await apiCall('/api/discover/search', 'POST', {
          query,
          category: args.category || 'all',
          checkLinks: wantCheck,
          limit: 20,
        })
        const candidates = (Array.isArray(disc?.items) ? disc.items : []).filter((it) => it?.shareUrl || it?.url)
        const aliveList = candidates.filter((it) => it.alive !== false && it.checkStatus !== 'dead')

        let selectedSource = null
        let libraryItem = null
        let missingTargets = [...targetProviders]
        if (bestPrivate) {
          const healthy = (bestPrivate.links || []).filter((l) => l.shareUrl && l.status !== 'dead' && !l.isVoid)
          const covered = new Set(healthy.map((l) => String(l.provider || '').toLowerCase()))
          missingTargets = targetProviders.filter((p) => !covered.has(p))
          libraryItem = bestPrivate
          selectedSource = {
            title: bestPrivate.title,
            shareUrl: healthy[0]?.shareUrl || '',
            passcode: healthy[0]?.passcode || '',
            provider: healthy[0]?.provider || '',
            fromLibrary: true,
          }
        } else if (aliveList.length > 0) {
          const top = aliveList.find((c) => c.alive === true || c.checkStatus === 'alive') || aliveList[0]
          selectedSource = {
            title: String(top.title || query),
            shareUrl: String(top.shareUrl || top.url),
            passcode: String(top.passcode || top.pwd || ''),
            provider: String(top.provider || ''),
            fromLibrary: false,
          }
        }

        if (!selectedSource?.shareUrl) {
          return asToolResult(`未找到「${query}」的可用存活资源，流水线已终止。`, {
            ok: false,
            query,
            steps: { searchAndSelect: { status: 'failed', matchedCount: candidates.length } },
          })
        }

        const resolvedTitle = String(args.customTitle || selectedSource.title || query).trim()
        let subItems = []
        const inspectRes = await apiCall('/api/discover/inspect-share', 'POST', {
          shareUrl: selectedSource.shareUrl,
          passcode: selectedSource.passcode || '',
        }).catch(() => ({}))
        if (inspectRes?.ok && Array.isArray(inspectRes.items)) {
          subItems = [...new Set(inspectRes.items.map((it) => String(it?.name || '').trim()).filter(Boolean))].slice(0, 30)
        }

        // Step 2: 跨盘转存入库（若私有库已全覆盖则直接复用）
        let relayStep = { status: 'reused', libraryItemId: libraryItem?.id || '' }
        if (!libraryItem || missingTargets.length > 0) {
          const relayRes = await apiCall('/api/discover/relay', 'POST', {
            items: [{ title: resolvedTitle, shareUrl: selectedSource.shareUrl, passcode: selectedSource.passcode || '' }],
            targetProviders: missingTargets,
            saveToLibrary: true,
            mergeIntoLibraryItemId: libraryItem?.id || '',
          })
          const firstRes = Array.isArray(relayRes?.results) ? relayRes.results[0] : relayRes
          const itemId = firstRes?.libraryItem?.id || firstRes?.libraryItemId || libraryItem?.id || ''
          if (itemId) {
            if (subItems.length > 0 || args.customTitle) {
              await apiCall(`/api/library/${encodeURIComponent(itemId)}`, 'PATCH', {
                ...(args.customTitle ? { title: resolvedTitle } : {}),
                ...(subItems.length > 0 ? { aliases: subItems, subItems } : {}),
              }).catch(() => ({}))
            }
            const refreshed = await apiCall(`/api/library/${encodeURIComponent(itemId)}`, 'GET').catch(() => ({}))
            libraryItem = refreshed?.item || firstRes?.libraryItem || libraryItem
            relayStep = { status: relayRes?.partial ? 'partial' : 'succeeded', libraryItemId: itemId, links: relayRes?.links || [] }
          } else {
            return asToolResult(`跨盘转存失败：${relayRes?.message || '请检查号池登录状态'}`, {
              ok: false,
              query,
              selectedSource,
              steps: { searchAndSelect: { status: 'succeeded' }, relayAndIndex: { status: 'failed', error: relayRes?.message || '' } },
            })
          }
        }

        // Step 3: 推送至聚合网页
        let sitePush = null
        let pushStep = { status: wantPush ? 'skipped' : 'skipped' }
        if (wantPush && libraryItem?.id) {
          const ptRes = await apiCall('/api/push-targets', 'GET').catch(() => ({}))
          const allTargets = Array.isArray(ptRes?.targets) ? ptRes.targets : []
          let matched = matchPushTarget(allTargets, { targetName: args.targetSiteName || '禾杨智绘 · 聚合搜盘' })
          if ((!matched.target || matched.disabled) && !args.targetSiteName) {
            matched = matchPushTarget(allTargets, {})
          }
          if (matched.target && !matched.disabled) {
            const pr = await apiCall(`/api/library/${encodeURIComponent(libraryItem.id)}/push`, 'POST', { targetId: matched.target.id })
            sitePush = { ok: Boolean(pr?.ok), target: sanitizePushTarget(matched.target), result: pr }
            pushStep = { status: pr?.ok ? 'succeeded' : 'failed', target: sitePush.target, message: pr?.message || '' }
          } else {
            pushStep = { status: 'skipped', reason: matched.reason || '未配置外部推送站' }
          }
        }

        // Step 4: 生成多平台推广文案
        const promos = []
        for (const plat of promoPlatforms) {
          const pr =
            plat === 'community'
              ? await apiCall('/api/library/promo-copy', 'POST', { itemIds: [libraryItem.id], style: 'community' })
              : await apiCall('/api/promo/render', 'POST', { platform: plat, itemIds: [libraryItem.id] })
          const text = String(pr?.text || '').trim()
          if (text) promos.push({ platform: plat, text })
        }

        const structured = {
          ok: true,
          query,
          title: libraryItem?.title || resolvedTitle,
          selectedSource,
          libraryItemId: libraryItem?.id || '',
          newLinks: libraryItem?.links || [],
          subItems,
          sitePush,
          promos,
          steps: {
            searchAndSelect: { status: 'succeeded', matchedCount: candidates.length },
            relayAndIndex: relayStep,
            pushToSite: pushStep,
            generatePromo: { status: promos.length > 0 ? 'succeeded' : 'failed', count: promos.length },
          },
        }
        return asToolResult(
          `全自动变现流水线完成：「${structured.title}」已入库 (${structured.libraryItemId})，推送状态：${pushStep.status}，生成 ${promos.length} 套推广文案。`,
          structured,
        )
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

      if (method === 'prompts/list') {
        return { jsonrpc: '2.0', id, result: { prompts: [] } }
      }

      if (method === 'logging/setLevel') {
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} }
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
  // 重定向 stray console.log/info/debug 到 stderr，确保 stdout 100% 纯净 JSON-RPC
  const writeStderrLog = (...args) => {
    process.stderr.write(
      `${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`,
    )
  }
  console.log = writeStderrLog
  console.info = writeStderrLog
  console.debug = writeStderrLog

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
 * 启动可选 Streamable HTTP 模式 MCP 服务（兼容 MCP 2025-03-26 / 2025-06-18：POST/GET/DELETE /mcp）
 */
export function startMcpHttpServer({ host = '127.0.0.1', port = 43121 } = {}) {
  const { handleRpc } = createMcpDispatcher()
  const activeSessions = new Set()

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port}`)
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version')
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id')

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

    if (url.pathname === '/mcp' || url.pathname === '/') {
      if (req.method === 'DELETE') {
        const sid = String(req.headers['mcp-session-id'] || '')
        if (sid) activeSessions.delete(sid)
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true }))
        return
      }

      if (req.method === 'GET') {
        const accept = String(req.headers.accept || '').toLowerCase()
        if (accept.includes('text/event-stream')) {
          const sid = String(req.headers['mcp-session-id'] || '') || crypto.randomUUID()
          activeSessions.add(sid)
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'Mcp-Session-Id': sid,
          })
          res.write(': heyang-pan-mcp stream ready\n\n')
          const keepAlive = setInterval(() => {
            if (!res.writableEnded) res.write(': ping\n\n')
          }, 25000)
          req.on('close', () => {
            clearInterval(keepAlive)
          })
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, transport: 'streamable-http', endpoint: '/mcp', server: SERVER_INFO }))
        return
      }

      if (req.method === 'POST') {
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

        let sessionId = String(req.headers['mcp-session-id'] || '')
        const messages = Array.isArray(parsed) ? parsed : [parsed]
        const isInit = messages.some((m) => m && m.method === 'initialize')
        if (isInit && !sessionId) {
          sessionId = crypto.randomUUID()
          activeSessions.add(sessionId)
        }

        const results = []
        for (const msg of messages) {
          const r = await handleRpc(msg)
          if (r) results.push(r)
        }

        const respHeaders = { 'Content-Type': 'application/json; charset=utf-8' }
        if (sessionId) respHeaders['Mcp-Session-Id'] = sessionId

        if (results.length === 0) {
          res.writeHead(202, sessionId ? { 'Mcp-Session-Id': sessionId } : {})
          res.end()
          return
        }

        const payload = Array.isArray(parsed) ? results : results[0]
        const accept = String(req.headers.accept || '').toLowerCase()
        if (accept.includes('text/event-stream') && !accept.includes('application/json')) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
          })
          res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
          return
        }

        res.writeHead(200, respHeaders)
        res.end(JSON.stringify(payload))
        return
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: '请使用 POST /mcp 发送 JSON-RPC 2.0 请求' }))
  })

  server.listen(port, host, () => {
    process.stderr.write(`[禾杨云盘工坊 MCP] Streamable HTTP 已监听 http://${host}:${port}/mcp\n`)
  })
  return server
}
