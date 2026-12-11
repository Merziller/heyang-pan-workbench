/**
 * 禾杨云盘工坊 · 壳 1：DSH Cordis 服务端桥接、静态托管兜底与核心工具注册
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const WEB_DIR = path.join(REPO_ROOT, 'web')
const CLIENT_JS_PATH = path.join(__dirname, 'client.js')
const PAW_ROUTE_PREFIX = '/api/pan-workbench'

export const name = 'heyang-pan-workbench'

/**
 * 解析持久化数据目录：
 * - 若显式指定非占位 PAN_DATA_DIR，优先采用；
 * - 若作为 npm/DSH 插件安装在 node_modules 内，自动落盘至用户主目录 ~/.heyang-pan-workbench/data，
 *   避免升级/重装插件时丢失 SQLite 资料库与加密保险箱；
 * - 本地开发目录或绿色便携目录保持 REPO_ROOT/data，兼容既有数据零迁移。
 */
export function resolveDefaultDataDir(overrideDir = '') {
  const candidate = String(overrideDir || process.env.PAN_DATA_DIR || '').trim()
  if (candidate && !/\$\{[^}]+\}/.test(candidate)) {
    return path.resolve(candidate)
  }
  const normalizedRoot = REPO_ROOT.replace(/\\/g, '/').toLowerCase()
  if (normalizedRoot.includes('/node_modules/')) {
    return path.join(os.homedir(), '.heyang-pan-workbench', 'data')
  }
  return path.join(REPO_ROOT, 'data')
}

export const AUTHOR_INFO = Object.freeze({
  productName: '禾杨云盘工坊',
  productNameEn: 'Heyang CloudDrive Studio',
  studio: '绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘）',
  author: 'Merziller（子墨）',
  wechat: 'Merziller',
  qq: '1411574209',
  email: 'k26789228@gmail.com',
  license: 'MIT',
  repository: 'https://github.com/Merziller/heyang-pan-workbench',
})

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

let cachedServerModPromise = null
async function loadServerModule() {
  if (!cachedServerModPromise) {
    cachedServerModPromise = import('../../server/http-server.mjs')
  }
  return cachedServerModPromise
}

function serveWebFallback(pathname) {
  const prefix = '/api/pan-workbench/ui'
  if (!pathname.startsWith(prefix)) return null
  let rel = pathname.slice(prefix.length) || '/index.html'
  if (rel === '/' || rel === '') rel = '/index.html'
  rel = decodeURIComponent(rel).replace(/^\/+/, '')
  const target = path.resolve(WEB_DIR, rel)
  if (!target.startsWith(WEB_DIR) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return null
  }
  const ext = path.extname(target).toLowerCase()
  const mime = MIME_MAP[ext] || 'application/octet-stream'
  if (ext === '.html') {
    let html = fs.readFileSync(target, 'utf8')
    if (!html.includes('__HEYANG_PAN_API_BASE__')) {
      const inject = '<script>window.__HEYANG_PAN_API_BASE__="/api/pan-workbench";</script>'
      html = html.includes('</head>') ? html.replace('</head>', `${inject}\n</head>`) : `${inject}\n${html}`
    }
    return new Response(html, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Cache-Control': 'no-store',
      },
    })
  }
  const buf = fs.readFileSync(target)
  return new Response(buf, {
    status: 200,
    headers: {
      'Content-Type': mime,
      'Cache-Control': 'no-cache',
    },
  })
}

/**
 * 统一 DSH `ctx.connection.fetch` 处理器：
 * 接收 Web Standard Request，透传至 `server/http-server.mjs` 的 `handlePanWorkbenchRequest`，
 * 并在需要时自动为 `/api/pan-workbench/ui/*` 提供同源 `web/` 静态兜底与 API 前缀注入。
 */
export async function handleDshFetchRequest(request, opts = {}) {
  const url = new URL(request.url, 'http://127.0.0.1')
  try {
    const mod = await loadServerModule()
    const handler = mod.handlePanWorkbenchRequest || mod.handlePanWorkbenchFetch
    if (typeof handler === 'function') {
      const res = await handler(request, {
        ...opts,
        dataDir: resolveDefaultDataDir(opts.dataDir),
        webDir: opts.webDir || WEB_DIR,
        isLoopback: true,
        hostMode: 'dsh',
      })
      if (res instanceof Response) {
        if (res.status === 404 && url.pathname.startsWith('/api/pan-workbench/ui')) {
          const fallback = serveWebFallback(url.pathname)
          if (fallback) return fallback
        }
        return res
      }
    }
  } catch (err) {
    if (url.pathname.startsWith('/api/pan-workbench/ui')) {
      const fallback = serveWebFallback(url.pathname)
      if (fallback) return fallback
    }
    return new Response(
      JSON.stringify({
        ok: false,
        error: `禾杨云盘工坊内核请求失败: ${err?.message || String(err)}`,
      }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      },
    )
  }

  const fallback = serveWebFallback(url.pathname)
  if (fallback) return fallback

  return new Response(JSON.stringify({ ok: false, error: '未匹配的路由' }), {
    status: 404,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

async function callBackendJson(apiPath, method = 'GET', body = undefined) {
  const init = {
    method,
    headers: {
      Accept: 'application/json',
      'X-Forwarded-For': '127.0.0.1',
    },
  }
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    init.headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const req = new Request(`http://127.0.0.1${apiPath}`, init)
  const res = await handleDshFetchRequest(req)
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    return { ok: res.ok, status: res.status, text }
  }
}

export const DSH_ROUTES = [
  // 通配与静态前端资源
  { path: '/api/pan-workbench/*', methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] },
  { path: '/api/pan-workbench/ui', methods: ['GET'] },
  { path: '/api/pan-workbench/ui/', methods: ['GET'] },
  { path: '/api/pan-workbench/ui/index.html', methods: ['GET'] },
  { path: '/api/pan-workbench/ui/*', methods: ['GET'] },
  { path: '/api/pan-workbench/ui/:asset', methods: ['GET'] },
  { path: '/api/pan-workbench/ui/js/:asset', methods: ['GET'] },
  { path: '/api/pan-workbench/ui/js/views/:asset', methods: ['GET'] },
  { path: '/api/pan-workbench/ui/css/:asset', methods: ['GET'] },
  { path: '/api/pan-workbench/ui/assets/:asset', methods: ['GET'] },
  // 健康检查、偏好与实时 SSE
  { path: '/api/pan-workbench/health', methods: ['GET'] },
  { path: '/api/pan-workbench/preferences', methods: ['GET', 'PUT', 'PATCH'] },
  { path: '/api/pan-workbench/settings', methods: ['GET', 'PUT', 'PATCH'] },
  { path: '/api/pan-workbench/settings/bridge', methods: ['GET', 'PUT', 'PATCH'] },
  { path: '/api/pan-workbench/events', methods: ['GET'] },
  // 搜索源与搜盘进货
  { path: '/api/pan-workbench/sources', methods: ['GET', 'POST'] },
  { path: '/api/pan-workbench/sources/telegram/import-channels', methods: ['POST'] },
  { path: '/api/pan-workbench/sources/detect-html', methods: ['POST'] },
  { path: '/api/pan-workbench/sources/site-login/start', methods: ['POST'] },
  { path: '/api/pan-workbench/sources/site-login/:sessionId', methods: ['GET', 'DELETE'] },
  { path: '/api/pan-workbench/sources/site-login/:sessionId/qr', methods: ['GET'] },
  { path: '/api/pan-workbench/sources/site-login/:sessionId/focus', methods: ['POST'] },
  { path: '/api/pan-workbench/sources/site-login/:sessionId/click', methods: ['POST'] },
  { path: '/api/pan-workbench/sources/site-login/:sessionId/type', methods: ['POST'] },
  { path: '/api/pan-workbench/sources/site-login/:sessionId/navigate', methods: ['POST'] },
  { path: '/api/pan-workbench/sources/site-login/:sessionId/extract', methods: ['POST'] },
  { path: '/api/pan-workbench/sources/:id', methods: ['PATCH', 'PUT', 'DELETE'] },
  { path: '/api/pan-workbench/sources/:id/test', methods: ['POST'] },
  { path: '/api/pan-workbench/discover/search', methods: ['POST'] },
  { path: '/api/pan-workbench/discover/resolve-detail', methods: ['POST'] },
  { path: '/api/pan-workbench/discover/next-page', methods: ['POST'] },
  { path: '/api/pan-workbench/discover/check-links', methods: ['POST'] },
  { path: '/api/pan-workbench/discover/inspect-share', methods: ['POST'] },
  { path: '/api/pan-workbench/discover/relay', methods: ['POST'] },
  // 在线网盘文件管理（目录浏览/全盘检索/自有网盘跨盘转存/体积统计/建目录/删除/批量改名/批量下载）
  { path: '/api/pan-workbench/files/list', methods: ['GET'] },
  { path: '/api/pan-workbench/files/search', methods: ['GET'] },
  { path: '/api/pan-workbench/files/cross-disk-transfer', methods: ['POST'] },
  { path: '/api/pan-workbench/files/folder-sizes', methods: ['POST'] },
  { path: '/api/pan-workbench/files/mkdir', methods: ['POST'] },
  { path: '/api/pan-workbench/files/delete', methods: ['POST'] },
  { path: '/api/pan-workbench/files/batch-rename/preview', methods: ['POST'] },
  { path: '/api/pan-workbench/files/batch-rename/apply', methods: ['POST'] },
  { path: '/api/pan-workbench/files/batch-download', methods: ['POST'] },
  { path: '/api/pan-workbench/files/batch-attach-brand-kit', methods: ['POST'] },
  { path: '/api/pan-workbench/files/share-and-index', methods: ['POST'] },
  { path: '/api/pan-workbench/files/move', methods: ['POST'] },
  { path: '/api/pan-workbench/files/organize/preview', methods: ['POST'] },
  { path: '/api/pan-workbench/files/organize/apply', methods: ['POST'] },
  // 可控品牌配套件 / 推广附件配置与资产管理
  { path: '/api/pan-workbench/brand-kit', methods: ['GET', 'PUT', 'PATCH'] },
  { path: '/api/pan-workbench/brand-kit/assets', methods: ['GET', 'POST'] },
  { path: '/api/pan-workbench/brand-kit/assets/:id', methods: ['PATCH', 'PUT', 'DELETE'] },
  // 本地全品类加工上传与任务队列
  { path: '/api/pan-workbench/ingest/scan-local', methods: ['POST'] },
  { path: '/api/pan-workbench/ingest/repackage', methods: ['POST'] },
  { path: '/api/pan-workbench/ingest/clean-ads', methods: ['POST'] },
  { path: '/api/pan-workbench/ingest/merge-video', methods: ['POST'] },
  { path: '/api/pan-workbench/ingest/upload', methods: ['POST'] },
  { path: '/api/pan-workbench/ingest/hotfolder/toggle', methods: ['POST'] },
  { path: '/api/pan-workbench/ingest/space-stats', methods: ['GET'] },
  { path: '/api/pan-workbench/tasks', methods: ['GET'] },
  { path: '/api/pan-workbench/tasks/:id', methods: ['GET'] },
  { path: '/api/pan-workbench/tasks/:id/pause', methods: ['POST'] },
  { path: '/api/pan-workbench/tasks/:id/resume', methods: ['POST'] },
  { path: '/api/pan-workbench/tasks/:id/retry', methods: ['POST'] },
  { path: '/api/pan-workbench/tasks/:id/retry-failed', methods: ['POST'] },
  { path: '/api/pan-workbench/tasks/:id/cancel', methods: ['POST'] },
  // SyncPan 资料库与补链推广
  { path: '/api/pan-workbench/library', methods: ['GET', 'POST'] },
  { path: '/api/pan-workbench/library/:id', methods: ['GET', 'PATCH', 'DELETE'] },
  { path: '/api/pan-workbench/library/import', methods: ['POST'] },
  { path: '/api/pan-workbench/library/export', methods: ['POST'] },
  { path: '/api/pan-workbench/library/promo-copy', methods: ['POST'] },
  { path: '/api/pan-workbench/library/check-all', methods: ['POST'] },
  { path: '/api/pan-workbench/library/cleanup-dead', methods: ['POST'] },
  { path: '/api/pan-workbench/library/:id/heal', methods: ['POST'] },
  { path: '/api/pan-workbench/library/:id/handoff-opc', methods: ['POST'] },
  { path: '/api/pan-workbench/library/:id/push', methods: ['POST'] },
  { path: '/api/pan-workbench/library/batch-push', methods: ['POST'] },
  { path: '/api/pan-workbench/library/refresh-all-index', methods: ['POST'] },
  // 外部站点 / Webhook 多目标自定义推送中心
  { path: '/api/pan-workbench/push-targets', methods: ['GET', 'POST'] },
  { path: '/api/pan-workbench/push-targets/:id', methods: ['PUT', 'PATCH', 'DELETE'] },
  { path: '/api/pan-workbench/push-targets/:id/test', methods: ['POST'] },
  // 多网盘号池与容量熔断
  { path: '/api/pan-workbench/pool/overview', methods: ['GET'] },
  { path: '/api/pan-workbench/pool/accounts', methods: ['GET', 'POST'] },
  { path: '/api/pan-workbench/pool/accounts/:id', methods: ['PATCH', 'DELETE'] },
  { path: '/api/pan-workbench/pool/accounts/:id/probe', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/probe-all', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/cleanup-temp', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/xunlei-preflight', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/login-guides', methods: ['GET'] },
  { path: '/api/pan-workbench/pool/browser-login/start', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/browser-login/status', methods: ['GET'] },
  { path: '/api/pan-workbench/pool/browser-login/focus', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/browser-login/qr', methods: ['GET'] },
  { path: '/api/pan-workbench/pool/browser-login/extract', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/browser-login/cancel', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/google-oauth/start', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/google-oauth/callback', methods: ['GET'] },
  { path: '/api/pan-workbench/pool/google-oauth/status', methods: ['GET'] },
  { path: '/api/pan-workbench/pool/google-rclone/auto-install', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/google-rclone/authorize', methods: ['POST'] },
  { path: '/api/pan-workbench/pool/google-rclone/status', methods: ['GET'] },
  // 4 形态部署、私密隔离舱、AI Agent 与演示数据
  { path: '/api/pan-workbench/system/fs/browse', methods: ['GET'] },
  { path: '/api/pan-workbench/system/remote-access', methods: ['GET', 'PUT', 'PATCH'] },
  { path: '/api/pan-workbench/deploy/profiles', methods: ['GET'] },
  { path: '/api/pan-workbench/isolation/status', methods: ['GET'] },
  { path: '/api/pan-workbench/isolation/unlock', methods: ['POST'] },
  { path: '/api/pan-workbench/isolation/lock', methods: ['POST'] },
  { path: '/api/pan-workbench/isolation/items', methods: ['GET', 'POST'] },
  { path: '/api/pan-workbench/isolation/items/:id', methods: ['DELETE'] },
  { path: '/api/pan-workbench/isolation/backup-google', methods: ['POST'] },
  { path: '/api/pan-workbench/agent/config', methods: ['GET', 'PUT'] },
  { path: '/api/pan-workbench/agent/probe', methods: ['GET'] },
  { path: '/api/pan-workbench/agent/test', methods: ['POST'] },
  { path: '/api/pan-workbench/agent/tools', methods: ['GET'] },
  { path: '/api/pan-workbench/agent/chat', methods: ['POST'] },
  { path: '/api/pan-workbench/agent/sessions', methods: ['GET'] },
  { path: '/api/pan-workbench/agent/sessions/:id', methods: ['GET', 'DELETE'] },
  { path: '/api/pan-workbench/demo/seed', methods: ['POST'] },
  { path: '/api/pan-workbench/demo/clear', methods: ['POST'] },
  // 手机扫码远程操控、多渠道通知、备份迁移、9 大平台排版与合规群机器人定时推送
  { path: '/api/pan-workbench/remote/info', methods: ['GET'] },
  { path: '/api/pan-workbench/remote/config', methods: ['PUT'] },
  { path: '/api/pan-workbench/notify/config', methods: ['GET', 'PUT'] },
  { path: '/api/pan-workbench/notify/test', methods: ['POST'] },
  { path: '/api/pan-workbench/notify/logs', methods: ['GET'] },
  { path: '/api/pan-workbench/backup/export', methods: ['POST'] },
  { path: '/api/pan-workbench/backup/import', methods: ['POST'] },
  { path: '/api/pan-workbench/promo/templates', methods: ['GET', 'POST'] },
  { path: '/api/pan-workbench/promo/templates/:id', methods: ['PUT', 'DELETE'] },
  { path: '/api/pan-workbench/promo/render', methods: ['POST'] },
  { path: '/api/pan-workbench/autopost/tasks', methods: ['GET', 'POST'] },
  { path: '/api/pan-workbench/autopost/tasks/:id', methods: ['PUT', 'DELETE'] },
  { path: '/api/pan-workbench/autopost/tasks/:id/run-now', methods: ['POST'] },
  { path: '/api/pan-workbench/autopost/logs', methods: ['GET'] },
]

export const DSH_TOOL_NAMES = [
  'pan_search_resources',
  'pan_check_links',
  'pan_relay_to_pool',
  'pan_scan_local_folder',
  'pan_ingest_local_upload',
  'pan_set_local_cleanup_policy',
  'pan_watch_and_cycle_folder',
  'pan_list_library',
  'pan_export_promo_copy',
  'pan_heal_library_item',
  'pan_pool_overview',
  'pan_cleanup_temp_space',
  'pan_list_push_targets',
  'pan_push_to_external_site',
  'pan_inspect_share_tree',
  'pan_manage_sources',
  'pan_get_bridge_policy',
  'pan_update_bridge_policy',
  'pan_get_folder_sizes',
  'pan_probe_pool_accounts',
  'pan_list_tasks',
  'pan_retry_failed_task',
  'pan_update_library_item',
  'pan_list_cloud_files',
  'pan_share_cloud_files',
  'pan_auto_monetize_pipeline',
  'pan_agent_chat',
  'pan_open_workbench',
]

function sanitizeDshPushTarget(target) {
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

function matchDshPushTarget(targets = [], { targetId = '', targetName = '' } = {}) {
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

function buildCordisToolDefs() {
  return [
    {
      name: 'pan_search_resources',
      description: '在已配置的聚合搜索源（Pan-Relay / PanSou / 自定义 JSON / 本地索引）中按关键词搜盘，自动应用商用合规过滤。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词，例如“Python 办公自动化课件”' },
          category: { type: 'string', description: '可选品类：all|courseware|ppt|document|toolkit|video_series|archive' },
          provider: { type: 'string', description: '可选网盘过滤：quark|baidu|uc|xunlei|aliyun|caiyun|123|lanzou' },
          limit: { type: 'number', description: '最大返回条数（默认 20）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        return callBackendJson('/api/pan-workbench/discover/search', 'POST', {
          query: String(args.query || args.keyword || '').trim(),
          category: args.category || 'all',
          provider: args.provider || '',
          limit: Number(args.limit) || 20,
        })
      },
    },
    {
      name: 'pan_check_links',
      description: '批量免登录测活多网盘分享链接（支持夸克/百度/UC/迅雷/阿里/移动/123/蓝奏/天翼/115 等），返回存活状态与失效原因。',
      parameters: {
        type: 'object',
        properties: {
          links: {
            type: 'array',
            items: { type: 'string' },
            description: '待测活链接 URL 列表（也支持传单个 url 字符串）',
          },
          url: { type: 'string', description: '单个待测活链接' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const list = Array.isArray(args.links)
          ? args.links
          : args.url
            ? [String(args.url)]
            : []
        return callBackendJson('/api/pan-workbench/discover/check-links', 'POST', { links: list })
      },
    },
    {
      name: 'pan_relay_to_pool',
      description: '【通道 1 · 云端直转存，零占用本地硬盘】将选中的外部网盘链接直接通过商业号池在云端完成转存并生成自有推广分享链，全程不下载到本地，可选冷备 Google Drive。',
      parameters: {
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
              },
              additionalProperties: true,
            },
            description: '待转存条目列表 [{ title, shareUrl, provider, passcode }]',
          },
          shareUrl: { type: 'string', description: '快捷单条链接' },
          title: { type: 'string', description: '资源标题' },
          targetProviders: { type: 'array', items: { type: 'string' }, description: '目标网盘列表，如 ["quark","baidu"]' },
          coldBackupGoogle: { type: 'boolean', description: '是否同时冷备至 Google Drive' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const items = Array.isArray(args.items) && args.items.length
          ? args.items
          : args.shareUrl
            ? [{ title: args.title || '未命名资源', shareUrl: args.shareUrl, passcode: args.passcode || '' }]
            : []
        return callBackendJson('/api/pan-workbench/discover/relay', 'POST', {
          items,
          targetProviders: Array.isArray(args.targetProviders) ? args.targetProviders : ['quark'],
          coldBackupGoogle: Boolean(args.coldBackupGoogle),
        })
      },
    },
    {
      name: 'pan_scan_local_folder',
      description: '【通道 2 · 本地直传】扫描本地目录的全品类文件分布（课件/PPT/文档/软件工具/多集视频），自动识别垃圾广告文件与可合并视频系列。',
      parameters: {
        type: 'object',
        properties: {
          dirPath: { type: 'string', description: '本地目录路径' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        return callBackendJson('/api/pan-workbench/ingest/scan-local', 'POST', {
          dirPath: String(args.dirPath || args.path || '').trim(),
        })
      },
    },
    {
      name: 'pan_ingest_local_upload',
      description: '【通道 2 · 本地直传 & 可选删源腾空间】执行本地资源洗白加工（去广告文件 / ZIP 归档 / FFmpeg 多集视频合成）并分发上传到勾选的多个网盘。支持 deleteLocalAfterUpload（默认 false）：仅在忽略下载临时文件、通过静默稳定期、全部目标网盘上传校验 100% 成功且非系统目录时才删本地源释放磁盘空间。',
      parameters: {
        type: 'object',
        properties: {
          dirPath: { type: 'string', description: '本地目录或文件路径' },
          title: { type: 'string', description: '资料入库标题' },
          cleanAds: { type: 'boolean', description: '是否自动清理广告垃圾文件（默认 true）' },
          packZip: { type: 'boolean', description: '是否打包 ZIP 归档' },
          mergeVideos: { type: 'boolean', description: '是否 FFmpeg 合并多集视频' },
          targetProviders: { type: 'array', items: { type: 'string' }, description: '上传目标网盘数组' },
          deleteLocalAfterUpload: { type: 'boolean', description: '上传校验 100% 通过后是否自动删除本地源文件腾空间（默认 false，严禁未经用户同意擅自开启）' },
          stableSeconds: { type: 'number', description: '文件静默稳定等待秒数，防误删未下完半成品（默认 10）' },
          cleanupEmptyDirs: { type: 'boolean', description: '删源后是否清理产生的空子目录（默认 true）' },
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
          targetProviders: Array.isArray(args.targetProviders) ? args.targetProviders : ['quark'],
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
        return callBackendJson('/api/pan-workbench/ingest/upload', 'POST', payload)
      },
    },
    {
      name: 'pan_set_local_cleanup_policy',
      description: '查询或配置「本地上传校验通过后自动删除本地源文件（循环腾空间）」策略与静默等待秒数，并返回本机磁盘余量及累计已释放空间 (reclaimedBytesTotal)。',
      parameters: {
        type: 'object',
        properties: {
          deleteLocalAfterUpload: { type: 'boolean', description: '可选：是否开启上传校验成功后自动删源（默认 false）' },
          stableSeconds: { type: 'number', description: '可选：文件体积/mtime 静默稳定等待秒数（默认 10）' },
          autoCleanupEmptyDirs: { type: 'boolean', description: '可选：删源后是否清理空目录（默认 true）' },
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
        let preferences = null
        if (Object.keys(patch).length > 0) {
          preferences = await callBackendJson('/api/pan-workbench/preferences', 'PUT', patch)
        } else {
          preferences = await callBackendJson('/api/pan-workbench/preferences', 'GET')
        }
        const spaceStats = await callBackendJson('/api/pan-workbench/ingest/space-stats', 'GET')
        return {
          ok: true,
          updated: Object.keys(patch).length > 0,
          policy: patch,
          preferences,
          spaceStats,
        }
      },
    },
    {
      name: 'pan_watch_and_cycle_folder',
      description: '一键开启或关闭热文件夹「边下载 → 边洗白上传 → 校验成功自动删源腾空间」循环流水线（内置四道防误删铁律：忽略下载临时后缀 + 静默等待 + 全目标上传校验 + 禁删系统目录）。',
      parameters: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: '是否启用热文件夹循环监听（默认 true）' },
          dirPath: { type: 'string', description: '监听的本地下载目录路径' },
          deleteLocalAfterUpload: { type: 'boolean', description: '上传校验 100% 成功后自动删除本地源（默认 false）' },
          stableSeconds: { type: 'number', description: '下载完成后静默稳定等待秒数（默认 10）' },
          cleanupEmptyDirs: { type: 'boolean', description: '删源后是否清理空子目录（默认 true）' },
          targetProviders: { type: 'array', items: { type: 'string' }, description: '目标网盘列表，如 ["quark","google_drive"]' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const payload = {
          enabled: args.enabled !== false,
          dirPath: String(args.dirPath || args.path || '').trim(),
          deleteLocalAfterUpload: Boolean(args.deleteLocalAfterUpload),
          stableSeconds: args.stableSeconds !== undefined ? Number(args.stableSeconds) : 10,
          cleanupEmptyDirs: args.cleanupEmptyDirs !== false,
        }
        if (Array.isArray(args.targetProviders) && args.targetProviders.length) {
          payload.targetProviders = args.targetProviders
        }
        return callBackendJson('/api/pan-workbench/ingest/hotfolder/toggle', 'POST', payload)
      },
    },
    {
      name: 'pan_list_library',
      description: '查询 SyncPan 风格多盘资料库，支持按关键词、品类或链接健康状态筛选。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索词或别名' },
          category: { type: 'string', description: '品类过滤' },
          status: { type: 'string', description: '状态过滤：all|healthy|degraded|dead' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const qs = new URLSearchParams()
        if (args.query) qs.set('q', String(args.query))
        if (args.category) qs.set('category', String(args.category))
        if (args.status) qs.set('status', String(args.status))
        const suffix = qs.toString() ? `?${qs.toString()}` : ''
        return callBackendJson(`/api/pan-workbench/library${suffix}`, 'GET')
      },
    },
    {
      name: 'pan_export_promo_copy',
      description: '导出多盘资料库记录或一键生成多网盘推广文案（Markdown / 纯文本 / CSV / JSON）。',
      parameters: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'string' }, description: '可选资料 ID 列表（不填默认全部）' },
          format: { type: 'string', description: '导出格式：promo|markdown|csv|json（默认 promo）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        return callBackendJson('/api/pan-workbench/library/export', 'POST', {
          ids: Array.isArray(args.ids) ? args.ids : [],
          format: args.format || 'promo',
        })
      },
    },
    {
      name: 'pan_heal_library_item',
      description: '对资料库中失效的网盘链接触发一键补链或从健康盘重新转存修复。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '资料条目 ID' },
          targetProviders: { type: 'array', items: { type: 'string' }, description: '需补链的目标网盘' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const id = encodeURIComponent(String(args.id || '').trim())
        if (!id) return { ok: false, error: '请提供需要补链的资料 ID (id)' }
        return callBackendJson(`/api/pan-workbench/library/${id}/heal`, 'POST', {
          targetProviders: Array.isArray(args.targetProviders) ? args.targetProviders : [],
        })
      },
    },
    {
      name: 'pan_pool_overview',
      description: '查看 8+1 多网盘账号池总览、各盘容量液位、轮询权重与熔断健康状态。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: true,
      },
      async execute() {
        return callBackendJson('/api/pan-workbench/pool/overview', 'GET')
      },
    },
    {
      name: 'pan_cleanup_temp_space',
      description: '触发商业号池临时转存区过期文件清理，释放被占用的网盘空间。',
      parameters: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: '可选指定网盘，不填则清理全部已启用号池账号' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        return callBackendJson('/api/pan-workbench/pool/cleanup-temp', 'POST', {
          provider: args.provider || '',
        })
      },
    },
    {
      name: 'pan_list_push_targets',
      description:
        '查询已配置的外部推送站点与聚合网页清单（例如「禾杨智绘 · 聚合搜盘」so.heyangai.com、Webhook、飞书/钉钉表格等），严格脱敏不返回任何密钥。',
      parameters: {
        type: 'object',
        properties: {
          enabledOnly: { type: 'boolean', description: '可选：是否仅返回已启用的外部推送站点（默认 false）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const res = await callBackendJson('/api/pan-workbench/push-targets', 'GET')
        const rawList = Array.isArray(res?.targets) ? res.targets : []
        const filtered = args.enabledOnly === true ? rawList.filter((t) => t.enabled !== false) : rawList
        const targets = filtered.map((t) => sanitizeDshPushTarget(t)).filter(Boolean)
        return {
          ok: Boolean(res?.ok !== false),
          total: targets.length,
          enabledCount: targets.filter((t) => t.enabled).length,
          targets,
        }
      },
    },
    {
      name: 'pan_push_to_external_site',
      description:
        '将商业资料库条目或用户新贴的网盘分享链接真实推送至已配置的外部聚合站点/网页（如「禾杨智绘 · 聚合搜盘」so.heyangai.com）。支持站点名/域名模糊匹配；若提供 shareUrl 将自动入库或复用同链接条目（尊重用户指定 title）后再推送。',
      parameters: {
        type: 'object',
        properties: {
          targetId: { type: 'string', description: '可选：目标推送站点 ID' },
          targetName: { type: 'string', description: '可选：目标站点名称或域名关键词（如 禾杨智绘·聚合搜盘 / 聚合网页 / so.heyangai.com）' },
          libraryItemIds: {
            type: 'array',
            items: { type: 'string' },
            description: '可选：待推送的商业资料库条目 ID 列表',
          },
          query: { type: 'string', description: '可选：按关键词检索资料库匹配条目' },
          title: { type: 'string', description: '可选：资源正式名称/发布标题（尊重用户明确指定的标题）' },
          shareUrl: { type: 'string', description: '可选：网盘分享链接（未入库时自动收录进 03 资料库再推送）' },
          provider: { type: 'string', description: '可选：网盘类型（可由链接自动识别）' },
          passcode: { type: 'string', description: '可选：分享提取码' },
          category: { type: 'string', description: '可选：资料分类' },
          summary: { type: 'string', description: '可选：资料简介说明' },
          latest: { type: 'boolean', description: '可选：未指定具体条目时设为 true 推送资料库最新 1 条' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const listRes = await callBackendJson('/api/pan-workbench/push-targets', 'GET')
        const allTargets = Array.isArray(listRes?.targets) ? listRes.targets : []
        if (!allTargets.length) {
          return {
            ok: false,
            code: 'NO_PUSH_TARGET_CONFIGURED',
            message: '尚未配置外部推送站点，请先在外部推送中心添加站点后再推送。',
          }
        }
        const matched = matchDshPushTarget(allTargets, {
          targetId: args.targetId || '',
          targetName: args.targetName || '',
        })
        if (!matched.target || matched.disabled) {
          return {
            ok: false,
            code: matched.disabled ? 'PUSH_TARGET_DISABLED' : 'PUSH_TARGET_NOT_FOUND',
            message: matched.reason || '未找到匹配的可用外部推送站点',
            availableTargets: allTargets.map((t) => sanitizeDshPushTarget(t)),
          }
        }
        const target = matched.target
        const safeTarget = sanitizeDshPushTarget(target)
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
          await callBackendJson(`/api/pan-workbench/library/${encodeURIComponent(itemIds[0])}`, 'PATCH', patch)
        }

        const cleanUrl = String(args.shareUrl || args.url || '').trim()
        if (cleanUrl) {
          const qs = new URLSearchParams({ q: cleanUrl, limit: '30' })
          const found = await callBackendJson(`/api/pan-workbench/library?${qs.toString()}`, 'GET')
          const existing = (Array.isArray(found?.items) ? found.items : []).find((it) =>
            (it.links || []).some((l) => String(l.shareUrl || '').trim() === cleanUrl),
          )
          if (existing) {
            const patch = {}
            if (cleanTitle && cleanTitle !== existing.title) patch.title = cleanTitle
            if (cleanSummary && cleanSummary !== existing.summary) patch.summary = cleanSummary
            if (cleanCategory) patch.category = cleanCategory
            if (Object.keys(patch).length > 0) {
              await callBackendJson(`/api/pan-workbench/library/${encodeURIComponent(existing.id)}`, 'PATCH', patch)
            }
            if (!itemIds.includes(existing.id)) itemIds.push(existing.id)
            autoIndexedItems.push({
              id: existing.id,
              title: cleanTitle || existing.title,
              action: Object.keys(patch).length > 0 ? 'reused_and_updated' : 'reused',
            })
          } else {
            const created = await callBackendJson('/api/pan-workbench/library', 'POST', {
              title: cleanTitle || '网盘分享资料',
              category: cleanCategory,
              summary: cleanSummary,
              sourceType: 'dsh_push',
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
          const found = await callBackendJson(`/api/pan-workbench/library?${qs.toString()}`, 'GET')
          const items = Array.isArray(found?.items) ? found.items : []
          const exact = items.find((it) => String(it.title || '').trim().toLowerCase() === cleanQuery.toLowerCase())
          for (const it of exact ? [exact] : items) {
            if (it?.id && !itemIds.includes(it.id)) itemIds.push(it.id)
          }
        }

        if (!itemIds.length && cleanTitle) {
          const qs = new URLSearchParams({ q: cleanTitle, limit: '5' })
          const found = await callBackendJson(`/api/pan-workbench/library?${qs.toString()}`, 'GET')
          for (const it of Array.isArray(found?.items) ? found.items : []) {
            if (it?.id && !itemIds.includes(it.id)) itemIds.push(it.id)
          }
        }

        if (!itemIds.length && args.latest === true) {
          const latestRes = await callBackendJson('/api/pan-workbench/library?limit=1', 'GET')
          if (latestRes?.items?.[0]?.id) itemIds.push(latestRes.items[0].id)
        }

        if (!itemIds.length) {
          return {
            ok: false,
            code: 'NO_ITEMS_TO_PUSH',
            target: safeTarget,
            message: '未找到待推送的资料条目，请提供 libraryItemIds、query、shareUrl 或设置 latest: true。',
          }
        }

        if (itemIds.length === 1) {
          const pushRes = await callBackendJson(`/api/pan-workbench/library/${encodeURIComponent(itemIds[0])}/push`, 'POST', {
            targetId: target.id,
          })
          return {
            ok: Boolean(pushRes?.ok),
            written: Boolean(pushRes?.ok),
            target: safeTarget,
            totalItems: 1,
            succeededCount: pushRes?.ok ? 1 : 0,
            failedCount: pushRes?.ok ? 0 : 1,
            autoIndexedItems,
            result: pushRes,
            message: pushRes?.message || (pushRes?.ok ? `已推送至「${safeTarget.name}」` : `推送至「${safeTarget.name}」失败`),
          }
        }

        const batchRes = await callBackendJson('/api/pan-workbench/library/batch-push', 'POST', {
          itemIds,
          targetId: target.id,
        })
        return {
          ok: Boolean(batchRes?.ok),
          written: Boolean(batchRes?.ok),
          target: safeTarget,
          totalItems: batchRes?.total || itemIds.length,
          succeededCount: Number(batchRes?.succeeded || 0),
          failedCount: Number(batchRes?.failed || 0),
          autoIndexedItems,
          result: batchRes,
          message: batchRes?.message || '',
        }
      },
    },
    {
      name: 'pan_inspect_share_tree',
      description: '免登录钻取任意网盘分享链接内部目录树（夸克/百度/UC/阿里/迅雷），返回文件列表、子目录作品名清单 (subItems)、总大小及是否 ≥ 10GB 大合集标识。',
      parameters: {
        type: 'object',
        properties: {
          shareUrl: { type: 'string', description: '待钻取的网盘分享链接' },
          passcode: { type: 'string', description: '提取码（可选）' },
          provider: { type: 'string', description: '可选网盘类型' },
          dirId: { type: 'string', description: '可选子目录 ID' },
          dirPath: { type: 'string', description: '可选子目录路径' },
          keyword: { type: 'string', description: '可选筛选关键词' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const cleanUrl = String(args.shareUrl || args.url || '').trim()
        if (!cleanUrl) return { ok: false, code: 'INVALID_SHARE_URL', message: '请提供待钻取的网盘分享链接 shareUrl' }
        const res = await callBackendJson('/api/pan-workbench/discover/inspect-share', 'POST', {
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
        return {
          ...res,
          totalSizeBytes,
          isLargeCollection: totalSizeBytes >= 10 * 1024 * 1024 * 1024,
          subItems,
        }
      },
    },
    {
      name: 'pan_manage_sources',
      description: '管理已配置的聚合搜索源（158 / Pan-Relay / 禾杨智绘聚合搜盘等）：支持 action="list" 列出（脱敏）、"toggle" 启停、"test" 一键测通。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'list（默认）| toggle | test' },
          sourceId: { type: 'string', description: '搜索源 ID' },
          sourceName: { type: 'string', description: '搜索源名称关键词模糊匹配' },
          enabled: { type: 'boolean', description: 'toggle 时的目标状态' },
          keyword: { type: 'string', description: 'test 时的可选测试词' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const action = String(args.action || 'list').trim().toLowerCase()
        const listRes = await callBackendJson('/api/pan-workbench/sources', 'GET')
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
          return { ok: true, action: 'list', total: sources.length, enabledCount: sources.filter((s) => s.enabled).length, sources }
        }
        if (action === 'toggle') {
          const hit = findOne()
          if (!hit) return { ok: false, code: 'SOURCE_NOT_FOUND', message: '未找到匹配的聚合搜索源', sources: rawSources.map(sanitize) }
          const nextEnabled = args.enabled !== undefined ? Boolean(args.enabled) : !hit.enabled
          const upd = await callBackendJson(`/api/pan-workbench/sources/${encodeURIComponent(hit.id)}`, 'PATCH', { enabled: nextEnabled })
          return {
            ok: Boolean(upd?.ok),
            action: 'toggle',
            source: upd?.source ? sanitize(upd.source) : sanitize({ ...hit, enabled: nextEnabled }),
          }
        }
        if (action === 'test') {
          const hit = findOne()
          if (hit) {
            const tr = await callBackendJson(`/api/pan-workbench/sources/${encodeURIComponent(hit.id)}/test`, 'POST', { keyword: String(args.keyword || '').trim() })
            return { ok: Boolean(tr?.ok), action: 'test', source: sanitize(hit), result: tr }
          }
          const enabledSources = rawSources.filter((s) => s.enabled !== false)
          const results = []
          for (const s of enabledSources) {
            const tr = await callBackendJson(`/api/pan-workbench/sources/${encodeURIComponent(s.id)}/test`, 'POST', { keyword: String(args.keyword || '').trim() })
            results.push({ source: sanitize(s), ok: Boolean(tr?.ok), latencyMs: Number(tr?.latencyMs || 0), message: tr?.message || '' })
          }
          const passedCount = results.filter((r) => r.ok).length
          return { ok: passedCount > 0 || results.length === 0, action: 'test', testedCount: results.length, passedCount, results }
        }
        return { ok: false, code: 'INVALID_ACTION', message: 'action 仅支持 list | toggle | test' }
      },
    },
    {
      name: 'pan_get_bridge_policy',
      description: '查看智能跨盘双模缓存策略（smart | staged_disk | zero_disk）、阈值 bridgeDiskThresholdGb（默认 50GB）与实时磁盘剩余空间。',
      parameters: { type: 'object', properties: {}, additionalProperties: true },
      async execute() {
        return callBackendJson('/api/pan-workbench/settings/bridge', 'GET')
      },
    },
    {
      name: 'pan_update_bridge_policy',
      description: '修改并持久化智能跨盘双模缓存策略（smart | staged_disk | zero_disk）、阈值 bridgeDiskThresholdGb（1~500 GB）与安全临时缓存目录。',
      parameters: {
        type: 'object',
        properties: {
          bridgeCacheMode: { type: 'string', description: 'smart | staged_disk | zero_disk' },
          bridgeDiskThresholdGb: { type: 'number', description: '整包暂存上限阈值 GB（1~500，默认 50）' },
          bridgeTempDir: { type: 'string', description: '可选自定义临时缓存目录（空串恢复默认）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const patch = {}
        if (args.bridgeCacheMode !== undefined) patch.bridgeCacheMode = args.bridgeCacheMode
        if (args.bridgeDiskThresholdGb !== undefined) patch.bridgeDiskThresholdGb = Number(args.bridgeDiskThresholdGb)
        if (args.bridgeTempDir !== undefined) patch.bridgeTempDir = String(args.bridgeTempDir)
        return callBackendJson('/api/pan-workbench/settings/bridge', 'PUT', patch)
      },
    },
    {
      name: 'pan_get_folder_sizes',
      description: '异步统计指定网盘账号文件夹（或当前目录全部子文件夹）的真实大小与文件数，自动筛选 ≥ 10GB 高收益大合集。',
      parameters: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: '目标网盘账号 ID' },
          dirId: { type: 'string', description: '可选目录 ID' },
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
            description: '可选指定文件夹列表',
          },
          deep: { type: 'boolean', description: '是否深度递归统计（默认 false）' },
          minLargeGb: { type: 'number', description: '高收益大合集判定阈值 GB（默认 10）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const aid = String(args.accountId || '').trim()
        if (!aid) return { ok: false, code: 'ACCOUNT_ID_REQUIRED', message: '请提供目标网盘账号 ID (accountId)' }
        let folders = Array.isArray(args.folders) ? args.folders : []
        if (!folders.length) {
          const qs = new URLSearchParams({ accountId: aid })
          if (args.dirId) qs.set('dirId', String(args.dirId))
          if (args.dirPath) qs.set('dirPath', String(args.dirPath))
          const listed = await callBackendJson(`/api/pan-workbench/files/list?${qs.toString()}`, 'GET')
          if (!listed?.ok) return listed
          folders = (listed.items || [])
            .filter((it) => it?.isDir && !it?.systemProtected)
            .map((it) => ({ id: String(it.id || it.fid || ''), path: String(it.path || ''), name: String(it.name || '') }))
        }
        const res = await callBackendJson('/api/pan-workbench/files/folder-sizes', 'POST', { accountId: aid, folders, deep: Boolean(args.deep) })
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
        return { ...res, items: resultList, largeCollectionCount: largeCollections.length, largeCollections }
      },
    },
    {
      name: 'pan_probe_pool_accounts',
      description: '一键探活指定账号、指定网盘或全部 7 盘商业号池，实时汇报在线数、异常数与剩余空间。',
      parameters: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: '可选：仅探活指定账号 ID' },
          provider: { type: 'string', description: '可选：仅探活指定网盘' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const aid = String(args.accountId || '').trim()
        if (aid) {
          return callBackendJson(`/api/pan-workbench/pool/accounts/${encodeURIComponent(aid)}/probe`, 'POST', {})
        }
        return callBackendJson('/api/pan-workbench/pool/probe-all', 'POST', { provider: String(args.provider || '').trim() })
      },
    },
    {
      name: 'pan_list_tasks',
      description: '查询本地直传、跨盘转存、批量下载等后台任务队列与实时进度。',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', description: '可选状态过滤：running|queued|completed|failed' },
          limit: { type: 'number', description: '返回条数上限（默认 30）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const qs = new URLSearchParams()
        if (args.status) qs.set('status', String(args.status))
        if (args.limit) qs.set('limit', String(args.limit))
        return callBackendJson(`/api/pan-workbench/tasks${qs.toString() ? `?${qs.toString()}` : ''}`, 'GET')
      },
    },
    {
      name: 'pan_retry_failed_task',
      description: '查看失败/部分成功的任务并一键触发「仅补同步/补传失败盘」增量补跑，结果自动合并回原资料库条目。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '任务 ID；留空返回可补跑失败任务清单' },
          providers: { type: 'array', items: { type: 'string' }, description: '可选显式指定补跑网盘数组' },
          autoLatest: { type: 'boolean', description: '未传 taskId 时设为 true 自动补跑最近一条失败任务' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        let tid = String(args.taskId || '').trim()
        if (!tid) {
          const listRes = await callBackendJson('/api/pan-workbench/tasks?limit=50', 'GET')
          const retryable = (Array.isArray(listRes?.tasks) ? listRes.tasks : []).filter(
            (t) => ['local_ingest', 'batch_relay'].includes(t.type) && (t.status === 'failed' || Boolean(t?.result?.partial)),
          )
          if (args.autoLatest === true && retryable[0]?.id) {
            tid = retryable[0].id
          } else {
            return { ok: true, mode: 'list_retryable', count: retryable.length, tasks: retryable }
          }
        }
        return callBackendJson(`/api/pan-workbench/tasks/${encodeURIComponent(tid)}/retry-failed`, 'POST', {
          providers: Array.isArray(args.providers) ? args.providers : [],
        })
      },
    },
    {
      name: 'pan_update_library_item',
      description: '修改 03 资料库条目的标题、分类、简介、标签、别名/内层子作品索引 (aliases/subItems)，或执行清理失效死链条目 (action="cleanup_dead")。',
      parameters: {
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
          return callBackendJson('/api/pan-workbench/library/cleanup-dead', 'POST', {
            mode: args.cleanupMode || 'delete_dead_items',
            itemIds: Array.isArray(args.itemIds) ? args.itemIds : [],
          })
        }
        const id = String(args.itemId || args.id || '').trim()
        if (!id) return { ok: false, code: 'ITEM_ID_REQUIRED', message: '请提供资料条目 ID (itemId)' }
        const patch = {}
        if (args.title !== undefined) patch.title = String(args.title)
        if (args.category !== undefined) patch.category = String(args.category)
        if (args.summary !== undefined) patch.summary = String(args.summary)
        if (Array.isArray(args.tags)) patch.tags = args.tags
        if (Array.isArray(args.subItems)) {
          patch.subItems = [...new Set(args.subItems.map(String).filter(Boolean))].slice(0, 500)
        }
        if (Array.isArray(args.aliases) || Array.isArray(args.subItems)) {
          const existing = await callBackendJson(`/api/pan-workbench/library/${encodeURIComponent(id)}`, 'GET').catch(() => ({}))
          const baseAliases = !Array.isArray(args.aliases) && Array.isArray(existing?.item?.aliases) ? existing.item.aliases : []
          patch.aliases = [...new Set([...baseAliases, ...(args.aliases || []), ...(args.subItems || [])].map(String).filter(Boolean))]
        }
        return callBackendJson(`/api/pan-workbench/library/${encodeURIComponent(id)}`, 'PATCH', patch)
      },
    },
    {
      name: 'pan_list_cloud_files',
      description: '在线浏览指定商业号池网盘账号的云端目录文件列表。',
      parameters: {
        type: 'object',
        properties: {
          accountId: { type: 'string', description: '目标网盘账号 ID' },
          dirId: { type: 'string', description: '可选目录 ID' },
          dirPath: { type: 'string', description: '可选目录路径（默认 /）' },
          page: { type: 'number', description: '页码（默认 1）' },
          size: { type: 'number', description: '每页条数（默认 50）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const aid = String(args.accountId || '').trim()
        if (!aid) return { ok: false, code: 'ACCOUNT_ID_REQUIRED', message: '请提供账号 ID (accountId)' }
        const qs = new URLSearchParams({ accountId: aid, page: String(args.page || 1), size: String(args.size || 50) })
        if (args.dirId) qs.set('dirId', String(args.dirId))
        if (args.dirPath) qs.set('dirPath', String(args.dirPath))
        return callBackendJson(`/api/pan-workbench/files/list?${qs.toString()}`, 'GET')
      },
    },
    {
      name: 'pan_share_cloud_files',
      description: '将指定网盘账号中已有历史文件或目录一键生成分享链接并收录进 03 资料库（可选自动推送至聚合站）。',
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
              additionalProperties: true,
            },
            description: '待建链的文件或文件夹条目数组',
          },
          mode: { type: 'string', description: 'each（默认）| bundle' },
          title: { type: 'string', description: '资料库收录标题' },
          passcode: { type: 'string', description: '可选提取码' },
          autoIndex: { type: 'boolean', description: '是否自动收录进资料库（默认 true）' },
          autoPush: { type: 'boolean', description: '入库后是否自动推送至聚合搜盘站（默认 false）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        return callBackendJson('/api/pan-workbench/files/share-and-index', 'POST', {
          accountId: String(args.accountId || '').trim(),
          items: Array.isArray(args.items) ? args.items : [],
          mode: args.mode === 'bundle' ? 'bundle' : 'each',
          title: String(args.title || '').trim(),
          passcode: String(args.passcode || '').trim(),
          autoIndex: args.autoIndex !== false,
          autoPush: Boolean(args.autoPush),
        })
      },
    },
    {
      name: 'pan_auto_monetize_pipeline',
      description:
        '【旗舰一键全自动变现流水线】一条龙串联 5 大核心节点：多源搜盘+私有库优先+测活选优 → 智能双模跨盘转存换链并收录 03 资料库 → 自动推送至聚合网页（如「禾杨智绘 · 聚合搜盘」）→ 自动生成多平台推广文案 → 返回完整结构化战报回执。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '资源搜索关键词' },
          targetProviders: { type: 'array', items: { type: 'string' }, description: '目标分发网盘列表，留空自动选用全部在线主盘' },
          category: { type: 'string', description: '可选品类过滤' },
          customTitle: { type: 'string', description: '可选自定义发布标题' },
          pushToSite: { type: 'boolean', description: '是否自动推送上线至聚合网页（默认 true）' },
          targetSiteName: { type: 'string', description: '可选目标外部推送站名称或域名' },
          promoPlatforms: { type: 'array', items: { type: 'string' }, description: '推广文案平台数组，默认 ["xiaohongshu","qq_group","community"]' },
          checkLinks: { type: 'boolean', description: '是否对候选外部链接测活选优（默认 true）' },
          autoSelectBest: { type: 'boolean', description: '是否自动按存活度择优选链（默认 true）' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const query = String(args.query || '').trim()
        if (!query) return { ok: false, code: 'QUERY_REQUIRED', message: '请提供搜索关键词 query' }
        const wantPush = args.pushToSite !== false
        const wantCheck = args.checkLinks !== false
        const promoPlatforms =
          Array.isArray(args.promoPlatforms) && args.promoPlatforms.length > 0
            ? args.promoPlatforms.map(String)
            : ['xiaohongshu', 'qq_group', 'community']

        let targetProviders = Array.isArray(args.targetProviders) ? args.targetProviders.map((p) => String(p).toLowerCase()).filter(Boolean) : []
        if (!targetProviders.length) {
          const ov = await callBackendJson('/api/pan-workbench/pool/overview', 'GET').catch(() => ({}))
          targetProviders = [
            ...new Set(
              (Array.isArray(ov?.accounts) ? ov.accounts : [])
                .filter((a) => a && a.enabled !== false && a.hasCredential && a.provider !== 'google_drive' && a.status !== 'circuit_open')
                .map((a) => String(a.provider).toLowerCase()),
            ),
          ]
        }
        if (!targetProviders.length) targetProviders = ['quark', 'baidu']

        const libSearch = await callBackendJson(`/api/pan-workbench/library?q=${encodeURIComponent(query)}&limit=10`, 'GET').catch(() => ({}))
        const bestPrivate = (Array.isArray(libSearch?.items) ? libSearch.items : []).find(
          (it) => (it.links || []).some((l) => l.shareUrl && l.status !== 'dead' && !l.isVoid),
        )
        const disc = await callBackendJson('/api/pan-workbench/discover/search', 'POST', {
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
          return {
            ok: false,
            query,
            steps: { searchAndSelect: { status: 'failed', matchedCount: candidates.length } },
            message: `未找到「${query}」的可用存活资源`,
          }
        }

        const resolvedTitle = String(args.customTitle || selectedSource.title || query).trim()
        let subItems = []
        const inspectRes = await callBackendJson('/api/pan-workbench/discover/inspect-share', 'POST', {
          shareUrl: selectedSource.shareUrl,
          passcode: selectedSource.passcode || '',
        }).catch(() => ({}))
        if (inspectRes?.ok && Array.isArray(inspectRes.items)) {
          subItems = [...new Set(inspectRes.items.map((it) => String(it?.name || '').trim()).filter(Boolean))].slice(0, 30)
        }

        let relayStep = { status: 'reused', libraryItemId: libraryItem?.id || '' }
        if (!libraryItem || missingTargets.length > 0) {
          const relayRes = await callBackendJson('/api/pan-workbench/discover/relay', 'POST', {
            items: [{ title: resolvedTitle, shareUrl: selectedSource.shareUrl, passcode: selectedSource.passcode || '' }],
            targetProviders: missingTargets,
            saveToLibrary: true,
            mergeIntoLibraryItemId: libraryItem?.id || '',
          })
          const firstRes = Array.isArray(relayRes?.results) ? relayRes.results[0] : relayRes
          const itemId = firstRes?.libraryItem?.id || firstRes?.libraryItemId || libraryItem?.id || ''
          if (itemId) {
            if (subItems.length > 0 || args.customTitle) {
              await callBackendJson(`/api/pan-workbench/library/${encodeURIComponent(itemId)}`, 'PATCH', {
                ...(args.customTitle ? { title: resolvedTitle } : {}),
                ...(subItems.length > 0 ? { aliases: subItems, subItems } : {}),
              }).catch(() => ({}))
            }
            const refreshed = await callBackendJson(`/api/pan-workbench/library/${encodeURIComponent(itemId)}`, 'GET').catch(() => ({}))
            libraryItem = refreshed?.item || firstRes?.libraryItem || libraryItem
            relayStep = { status: relayRes?.partial ? 'partial' : 'succeeded', libraryItemId: itemId, links: relayRes?.links || [] }
          } else {
            return {
              ok: false,
              query,
              selectedSource,
              steps: { searchAndSelect: { status: 'succeeded' }, relayAndIndex: { status: 'failed', error: relayRes?.message || '' } },
              message: `跨盘转存失败：${relayRes?.message || '请检查号池登录状态'}`,
            }
          }
        }

        let sitePush = null
        let pushStep = { status: 'skipped' }
        if (wantPush && libraryItem?.id) {
          const ptRes = await callBackendJson('/api/pan-workbench/push-targets', 'GET').catch(() => ({}))
          const allTargets = Array.isArray(ptRes?.targets) ? ptRes.targets : []
          let matched = matchDshPushTarget(allTargets, { targetName: args.targetSiteName || '禾杨智绘 · 聚合搜盘' })
          if ((!matched.target || matched.disabled) && !args.targetSiteName) {
            matched = matchDshPushTarget(allTargets, {})
          }
          if (matched.target && !matched.disabled) {
            const pr = await callBackendJson(`/api/pan-workbench/library/${encodeURIComponent(libraryItem.id)}/push`, 'POST', { targetId: matched.target.id })
            sitePush = { ok: Boolean(pr?.ok), target: sanitizeDshPushTarget(matched.target), result: pr }
            pushStep = { status: pr?.ok ? 'succeeded' : 'failed', target: sitePush.target, message: pr?.message || '' }
          } else {
            pushStep = { status: 'skipped', reason: matched.reason || '未配置外部推送站' }
          }
        }

        const promos = []
        for (const plat of promoPlatforms) {
          const pr =
            plat === 'community'
              ? await callBackendJson('/api/pan-workbench/library/promo-copy', 'POST', { itemIds: [libraryItem.id], style: 'community' })
              : await callBackendJson('/api/pan-workbench/promo/render', 'POST', { platform: plat, itemIds: [libraryItem.id] })
          const text = String(pr?.text || '').trim()
          if (text) promos.push({ platform: plat, text })
        }

        return {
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
      },
    },
    {
      name: 'pan_agent_chat',
      description: '向禾杨云盘工坊内置真 AI Agent 驾驶舱发送自然语言指令，由其自动规划并执行搜盘、测活、加工、补链与空间巡检。',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '给云盘 Agent 的任务指令' },
          sessionId: { type: 'string', description: '可选会话 ID' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        return callBackendJson('/api/pan-workbench/agent/chat', 'POST', {
          message: String(args.message || args.prompt || '巡检全部网盘号池容量与资料库健康状态').trim(),
          sessionId: args.sessionId || undefined,
        })
      },
    },
    {
      name: 'pan_open_workbench',
      description: '返回禾杨云盘工坊工作台状态与入口地址，并在 DSH 中引导打开左侧栏完整可视化工作台。',
      parameters: {
        type: 'object',
        properties: {
          tab: { type: 'string', description: '目标舱页：discover|ingest|library|pool' },
          skin: { type: 'string', description: '皮肤：orbital|depot|prism' },
        },
        additionalProperties: true,
      },
      async execute(args = {}) {
        const health = await callBackendJson('/api/pan-workbench/health', 'GET')
        return {
          ok: true,
          product: AUTHOR_INFO.productName,
          uiPath: '/api/pan-workbench/ui/index.html?embed=dsh',
          tab: args.tab || 'discover',
          skin: args.skin || 'orbital',
          health,
          message: '请在 DSH 左侧插件栏点击「禾杨云盘工坊」图标，即可全屏展开三皮肤动态工作台。',
        }
      },
    },
  ]
}

/**
 * DSH 0.2.2-rc.5+ (@deepseek-ai/dsh-tools) 要求的同步工具输出投影：
 * render(args, value) => ContentBlock[]，同时兼容仅传入 value 的旧宿主调用。
 */
export function renderToolResultText(args, value) {
  const target = arguments.length >= 2 ? value : args
  let text = ''
  if (typeof target === 'string') {
    text = target
  } else if (target !== undefined) {
    try {
      text = JSON.stringify(target, null, 2)
    } catch {
      text = String(target)
    }
  }
  return [{ type: 'text', text: text || '""' }]
}

/**
 * Node http (IncomingMessage / ServerResponse) ↔ WHATWG Fetch (Request / Response) 桥接，
 * 供 DSH 0.2.2-rc.5+ `ctx.webServer.register({ kind: 'prefix', path: '/api/pan-workbench', handler })` 使用。
 * 完整支持普通 JSON/静态资源、multipart/二进制上传以及 SSE (`text/event-stream`) 实时推流与断连清理。
 */
export async function bridgePawHttpToFetch(req, res, opts = {}) {
  const abort = new AbortController()
  const onClose = () => {
    if (!res.writableEnded) abort.abort()
  }
  res.on('close', onClose)
  req.on('aborted', onClose)

  try {
    const method = String(req.method || 'GET').toUpperCase()
    const headers = {}
    for (const [k, v] of Object.entries(req.headers || {})) {
      if (typeof v === 'string') headers[k] = v
      else if (Array.isArray(v) && v.length > 0) headers[k] = v.join(', ')
    }
    if (!headers['x-forwarded-for']) headers['x-forwarded-for'] = '127.0.0.1'

    let bodyBuf = null
    if (method !== 'GET' && method !== 'HEAD') {
      const chunks = []
      for await (const chunk of req) {
        if (chunk && chunk.length > 0) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      if (chunks.length > 0) bodyBuf = Buffer.concat(chunks)
    }

    const hostHeader = headers.host || '127.0.0.1'
    const reqUrl = new URL(req.url || PAW_ROUTE_PREFIX, `http://${hostHeader}`)
    const reqInit = {
      method,
      headers,
      signal: abort.signal,
    }
    if (bodyBuf && bodyBuf.length > 0) reqInit.body = bodyBuf

    const request = new Request(reqUrl, reqInit)
    const response = await handleDshFetchRequest(request, opts)

    if (res.writableEnded || res.destroyed) return

    const outHeaders = {}
    for (const [k, v] of response.headers.entries()) {
      if (k.toLowerCase() === 'set-cookie') continue
      outHeaders[k] = v
    }
    if (typeof response.headers.getSetCookie === 'function') {
      const cookies = response.headers.getSetCookie()
      if (cookies.length > 0) outHeaders['set-cookie'] = cookies
    } else if (response.headers.has('set-cookie')) {
      outHeaders['set-cookie'] = response.headers.get('set-cookie')
    }

    res.writeHead(response.status, outHeaders)
    const contentType = String(response.headers.get('content-type') || '').toLowerCase()
    if (contentType.includes('text/event-stream') && typeof res.flushHeaders === 'function') {
      res.flushHeaders()
    }

    if (method === 'HEAD' || response.body === null) {
      res.end()
      return
    }

    const reader = response.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done || res.writableEnded || res.destroyed) break
        if (value && value.byteLength > 0) {
          if (!res.write(value)) {
            await new Promise((resolve) => {
              const finish = () => {
                res.off('drain', finish)
                res.off('close', finish)
                resolve()
              }
              res.once('drain', finish)
              res.once('close', finish)
            })
          }
        }
      }
    } catch (streamErr) {
      if (!abort.signal.aborted && streamErr?.name !== 'AbortError') {
        throw streamErr
      }
    } finally {
      try {
        await reader.cancel()
      } catch {}
    }
    if (!res.writableEnded) res.end()
  } catch (err) {
    if (abort.signal.aborted || err?.name === 'AbortError') {
      if (!res.writableEnded) {
        try { res.end() } catch {}
      }
      return
    }
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
    }
    if (!res.writableEnded) {
      res.end(
        JSON.stringify({
          ok: false,
          error: `禾杨云盘工坊 DSH 路由桥接异常: ${err?.message || String(err)}`,
        }),
      )
    }
  } finally {
    res.off('close', onClose)
    req.off('aborted', onClose)
  }
}

function attachPawWebServerRoute(ctx, ws, opts = {}) {
  if (!ws || typeof ws.register !== 'function') return false
  const registerFn = () =>
    ws.register({
      kind: 'prefix',
      path: PAW_ROUTE_PREFIX,
      handler: (req, res) => {
        void bridgePawHttpToFetch(req, res, opts)
      },
    })
  try {
    if (typeof ctx?.effect === 'function') {
      ctx.effect(registerFn, 'heyang-pan-workbench: /api/pan-workbench routes')
    } else {
      registerFn()
    }
    return true
  } catch {
    return false
  }
}

function registerPawWebServerRoutes(ctx, opts = {}) {
  let registered = false
  const tryAttach = (scopedCtx, ws) => {
    if (registered) return
    if (attachPawWebServerRoute(scopedCtx || ctx, ws, opts)) {
      registered = true
    }
  }
  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['webServer'], (innerCtx) => {
        tryAttach(innerCtx || ctx, innerCtx?.webServer)
      })
    }
  } catch {}
  if (!registered) {
    try {
      const directWs = ctx?.webServer
      if (directWs) tryAttach(ctx, directWs)
    } catch {}
  }
}

function safeRegisterTool(ctx, def) {
  const tryTools = (scopedCtx, toolsSvc) => {
    if (!toolsSvc || typeof toolsSvc.register !== 'function') return false
    const registerCall = () =>
      toolsSvc.register({
        ...def,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: renderToolResultText,
        },
        timeoutMs: 300_000,
        isConcurrencySafe: () => true,
      })
    try {
      if (typeof scopedCtx?.effect === 'function') {
        scopedCtx.effect(registerCall, `heyang-pan-workbench: tool ${def.name}`)
      } else {
        registerCall()
      }
      return true
    } catch (err) {
      console.warn(`[heyang-pan-workbench] 工具「${def.name}」注册跳过: ${err?.message || err}`)
      return false
    }
  }
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['tools'], (innerCtx) => {
        tryTools(innerCtx || ctx, innerCtx?.tools)
      })
      return
    } catch {}
  }
  try {
    tryTools(ctx, ctx?.tools)
  } catch {}
}

export function apply(ctx, config = {}) {
  if (!ctx) return
  const opts = config && typeof config === 'object' ? config : {}

  // 1a. 优先注册 DSH 0.2.2-rc.5+ 官方 `ctx.webServer.register({ kind: 'prefix', path: '/api/pan-workbench' })`
  registerPawWebServerRoutes(ctx, opts)

  // 1b. 向下兼容早期 DSH `ctx.connection.fetch.register`
  const registerLegacyFetchRoutes = (connSvc) => {
    if (!connSvc?.fetch || typeof connSvc.fetch.register !== 'function') return
    for (const r of DSH_ROUTES) {
      try {
        connSvc.fetch.register({
          path: r.path,
          methods: r.methods,
          requestBody: 'buffered',
          fetch: (request) => handleDshFetchRequest(request, opts),
        })
      } catch {}
    }
  }

  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['connection'], (innerCtx) => registerLegacyFetchRoutes(innerCtx?.connection))
    } else if (ctx.connection) {
      registerLegacyFetchRoutes(ctx.connection)
    }
  } catch {}

  // 2. 向早期 DSH WebUI 注入前端插件模块（DSH 0.2.2-rc.5+ 主要通过 package.json exports["./client"] 自动加载）
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webui'], (innerCtx) => {
        innerCtx?.webui?.addStaticModule?.({
          id: 'heyang-pan-workbench',
          path: CLIENT_JS_PATH,
        })
      })
    } else if (ctx.webui?.addStaticModule) {
      ctx.webui.addStaticModule({
        id: 'heyang-pan-workbench',
        path: CLIENT_JS_PATH,
      })
    }
  } catch {}

  // 3. 向 DSH Cordis 注册全部 28 个核心对话流业务工具（完整提供 output.schema + output.render）
  for (const toolDef of buildCordisToolDefs()) {
    safeRegisterTool(ctx, toolDef)
  }
}

export { buildCordisToolDefs }
export default { name, apply, AUTHOR_INFO }
