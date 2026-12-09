#!/usr/bin/env node
/**
 * 禾杨云盘工坊 · 形态 1：本机日常工作站启动器 (Local Desktop / Zero-Window Daemon)
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyBundledBinaryEnv, resolveBundledPaths } from './bootstrap-deps.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
export const REPO_ROOT = path.resolve(__dirname, '..')

export function resolveNodeExecPath() {
  const bundled = resolveBundledPaths(REPO_ROOT)
  if (fs.existsSync(bundled.node)) return bundled.node
  return process.execPath
}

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

export function resolveDefaultLogDir() {
  const normalizedRoot = REPO_ROOT.replace(/\\/g, '/').toLowerCase()
  if (normalizedRoot.includes('/node_modules/')) {
    return path.join(os.homedir(), '.heyang-pan-workbench', 'logs')
  }
  return path.join(REPO_ROOT, 'logs')
}

function parseArgs(argv) {
  const opts = {
    host: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT || 43120),
    open: false,
    daemon: false,
    foreground: false,
    hotFolder: process.env.PAN_HOT_FOLDER || '',
    dataDir: '',
    deployMode: process.env.PAN_DEPLOY_MODE || 'local',
  }
  let rawDataDir = ''
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--open') opts.open = true
    else if (arg === '--no-open') opts.open = false
    else if (arg === '--daemon' || arg === '--bg') opts.daemon = true
    else if (arg === '--foreground' || arg === '--fg') opts.foreground = true
    else if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]) || 43120
    } else if (arg.startsWith('--port=')) {
      opts.port = Number(arg.slice(7)) || 43120
    } else if (arg === '--host' && argv[i + 1]) {
      opts.host = argv[++i]
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice(7)
    } else if (arg === '--hot-folder' && argv[i + 1]) {
      opts.hotFolder = argv[++i]
    } else if (arg.startsWith('--hot-folder=')) {
      opts.hotFolder = arg.slice(13)
    } else if (arg === '--data-dir' && argv[i + 1]) {
      rawDataDir = argv[++i]
    } else if (arg.startsWith('--data-dir=')) {
      rawDataDir = arg.slice(11)
    } else if (arg === '--mode' && argv[i + 1]) {
      opts.deployMode = argv[++i]
    } else if (arg.startsWith('--mode=')) {
      opts.deployMode = arg.slice(7)
    }
  }
  opts.dataDir = resolveDefaultDataDir(rawDataDir)
  return opts
}

export async function probeWorkbenchHealth(baseUrl, timeoutMs = 1500) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/health`, {
      signal: ctrl.signal,
      headers: { Accept: 'application/json' },
    })
    if (!res.ok) return { alive: false, portOccupiedByOther: false, status: res.status }
    const data = await res.json().catch(() => null)
    const isHeyangPan = Boolean(
      data &&
        data.ok !== false &&
        String(data.service || '').trim() === 'heyang-pan-workbench',
    )
    return {
      alive: isHeyangPan,
      portOccupiedByOther: !isHeyangPan,
      status: res.status,
      data,
    }
  } catch {
    return { alive: false, portOccupiedByOther: false, status: 0 }
  } finally {
    clearTimeout(timer)
  }
}

export function openUrlInBrowser(url) {
  try {
    if (process.platform === 'win32') {
      // 使用 rundll32 url.dll 杜绝 CMD 黑框闪屏
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.unref()
      return true
    }
    if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' })
      child.unref()
      return true
    }
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
    child.unref()
    return true
  } catch {
    return false
  }
}

export async function waitUntilHealthy(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const probe = await probeWorkbenchHealth(baseUrl, 1200)
    if (probe.alive) return probe
    await new Promise((r) => setTimeout(r, 300))
  }
  return { alive: false, status: 0 }
}

export async function ensureLocalDaemonRunning(options = {}) {
  const host = options.host || process.env.HOST || '127.0.0.1'
  const port = Number(options.port || process.env.PORT || 43120)
  const deployMode = options.deployMode || process.env.PAN_DEPLOY_MODE || 'local'
  const probeHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  const baseUrl = `http://${probeHost}:${port}`

  const existing = await probeWorkbenchHealth(baseUrl, 1200)
  if (existing.alive) {
    return { started: false, alreadyRunning: true, url: baseUrl, health: existing.data }
  }
  if (existing.portOccupiedByOther) {
    return {
      started: false,
      alreadyRunning: false,
      portOccupiedByOther: true,
      url: baseUrl,
      health: existing.data || null,
    }
  }

  const dataDir = resolveDefaultDataDir(options.dataDir)
  const logDir = resolveDefaultLogDir()
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(logDir, { recursive: true })
  applyBundledBinaryEnv({ rootDir: REPO_ROOT, dataDir })

  const outLog = fs.openSync(path.join(logDir, 'workbench-daemon.log'), 'a')
  const env = {
    ...process.env,
    HOST: host,
    PORT: String(port),
    PAN_DATA_DIR: dataDir,
    PAN_WEB_DIR: path.join(REPO_ROOT, 'web'),
    PAN_DEPLOY_MODE: deployMode,
  }
  if (options.hotFolder) env.PAN_HOT_FOLDER = options.hotFolder
  if (options.accessToken) env.PAN_ACCESS_TOKEN = options.accessToken

  const child = spawn(
    resolveNodeExecPath(),
    [
      __filename,
      '--foreground',
      '--no-open',
      '--host',
      host,
      '--port',
      String(port),
      '--mode',
      deployMode,
      '--data-dir',
      dataDir,
    ],
    {
      cwd: REPO_ROOT,
      env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outLog, outLog],
    },
  )
  child.unref()
  fs.closeSync(outLog)

  try {
    fs.writeFileSync(path.join(dataDir, 'workbench.pid'), `${child.pid}\n`, 'utf8')
  } catch {}

  const ready = await waitUntilHealthy(baseUrl, options.waitMs || 15000)
  return {
    started: ready.alive,
    alreadyRunning: false,
    pid: child.pid,
    url: baseUrl,
    health: ready.data || null,
  }
}

async function runForeground(opts) {
  applyBundledBinaryEnv({ rootDir: REPO_ROOT, dataDir: opts.dataDir })
  process.env.HOST = opts.host
  process.env.PORT = String(opts.port)
  process.env.PAN_DATA_DIR = opts.dataDir
  process.env.PAN_WEB_DIR = path.join(REPO_ROOT, 'web')
  process.env.PAN_DEPLOY_MODE = opts.deployMode
  if (opts.hotFolder) process.env.PAN_HOT_FOLDER = opts.hotFolder

  fs.mkdirSync(opts.dataDir, { recursive: true })

  const probeHost = opts.host === '0.0.0.0' || opts.host === '::' ? '127.0.0.1' : opts.host
  const baseUrl = `http://${probeHost}:${opts.port}`
  const existing = await probeWorkbenchHealth(baseUrl, 1000)
  if (existing.alive) {
    process.stdout.write(`[禾杨云盘工坊] 检测到工作台已在运行：${baseUrl}\n`)
    if (opts.open) openUrlInBrowser(baseUrl)
    return
  }
  if (existing.portOccupiedByOther) {
    throw new Error(`端口 ${opts.port} 已被其他本地服务占用，并非禾杨云盘工坊 (${baseUrl})`)
  }

  const httpServerMod = await import('../server/http-server.mjs')
  if (typeof httpServerMod.createPanWorkbenchServer !== 'function') {
    throw new Error('server/http-server.mjs 未导出 createPanWorkbenchServer')
  }

  const created = await httpServerMod.createPanWorkbenchServer({
    host: opts.host,
    port: opts.port,
    dataDir: opts.dataDir,
    webDir: path.join(REPO_ROOT, 'web'),
    deployMode: opts.deployMode,
    hotFolder: opts.hotFolder || undefined,
  })

  const server = created?.server || created
  if (server && typeof server.listen === 'function' && !server.listening) {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(opts.port, opts.host, () => {
        server.off('error', reject)
        resolve()
      })
    })
  }

  try {
    fs.writeFileSync(path.join(opts.dataDir, 'workbench.pid'), `${process.pid}\n`, 'utf8')
  } catch {}

  process.stdout.write(
    `[禾杨云盘工坊] 已启动 (${opts.deployMode}) -> ${baseUrl}\n`,
  )
  if (opts.open) {
    openUrlInBrowser(baseUrl)
  }

  const shutdown = async () => {
    try {
      if (typeof created?.close === 'function') await created.close()
      else if (server && typeof server.close === 'function') server.close()
    } catch {}
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false
  const a = path.resolve(process.argv[1])
  const b = path.resolve(__filename)
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b
})()

if (isDirectRun) {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.daemon && !opts.foreground) {
    const result = await ensureLocalDaemonRunning(opts)
    if (result.portOccupiedByOther) {
      process.stderr.write(`[禾杨云盘工坊] 端口 ${opts.port} 已被其他服务占用，无法启动 (${result.url})\n`)
      process.exit(2)
    }
    if (!result.started && !result.alreadyRunning) {
      process.stderr.write(`[禾杨云盘工坊] 后台守护启动超时，请查看 logs/workbench-daemon.log\n`)
      process.exit(1)
    }
    process.stdout.write(
      result.alreadyRunning
        ? `[禾杨云盘工坊] 工作台已在运行 -> ${result.url}\n`
        : `[禾杨云盘工坊] 已静默启动后台守护 (PID ${result.pid}) -> ${result.url}\n`,
    )
    if (opts.open) openUrlInBrowser(result.url)
    process.exit(0)
  } else {
    await runForeground(opts)
  }
}
