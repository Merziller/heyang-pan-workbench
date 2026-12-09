#!/usr/bin/env node
/**
 * 禾杨云盘工坊 · 形态 2：空闲笔记本 24h 挂机节点启动器 (Spare Laptop LAN Node)
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 *
 * 特性：
 *   - 监听 0.0.0.0:43120，方便局域网主力电脑 / 手机浏览器随时远程巡检与发单
 *   - 自动持久化生成高强度访问令牌 (data/spare-laptop.token)，避免局域网无鉴权裸奔
 *   - 自动初始化热文件夹 (./inbox)，拖入本地资源即可自动洗白、合并与多盘分发
 *   - 内置轻量防休眠提示与守护模式，配合 空闲笔记本启动.bat 零黑窗开机自启
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  REPO_ROOT,
  ensureLocalDaemonRunning,
  openUrlInBrowser,
  probeWorkbenchHealth,
} from './start-local.mjs'
import { applyBundledBinaryEnv } from './bootstrap-deps.mjs'

const __filename = fileURLToPath(import.meta.url)

function parseArgs(argv) {
  const opts = {
    host: process.env.HOST || '0.0.0.0',
    port: Number(process.env.PORT || 43120),
    open: false,
    daemon: false,
    foreground: false,
    hotFolder: process.env.PAN_HOT_FOLDER || path.join(REPO_ROOT, 'inbox'),
    dataDir: process.env.PAN_DATA_DIR || path.join(REPO_ROOT, 'data'),
    accessToken: process.env.PAN_ACCESS_TOKEN || '',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--open') opts.open = true
    else if (arg === '--no-open') opts.open = false
    else if (arg === '--daemon' || arg === '--bg') opts.daemon = true
    else if (arg === '--foreground' || arg === '--fg') opts.foreground = true
    else if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]) || 43120
    else if (arg === '--host' && argv[i + 1]) opts.host = argv[++i]
    else if (arg === '--hot-folder' && argv[i + 1]) opts.hotFolder = argv[++i]
    else if (arg === '--token' && argv[i + 1]) opts.accessToken = argv[++i]
  }
  return opts
}

function resolveOrCreateLanToken(dataDir, explicitToken) {
  if (explicitToken && explicitToken.trim()) return explicitToken.trim()
  fs.mkdirSync(dataDir, { recursive: true })
  const tokenPath = path.join(dataDir, 'spare-laptop.token')
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim()
    if (existing.length >= 16) return existing
  }
  const generated = `hypan_${crypto.randomBytes(18).toString('hex')}`
  fs.writeFileSync(tokenPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 })
  return generated
}

function listLanUrls(port) {
  const urls = []
  const ifaces = os.networkInterfaces()
  for (const entries of Object.values(ifaces)) {
    for (const item of entries || []) {
      if (item && item.family === 'IPv4' && !item.internal) {
        urls.push(`http://${item.address}:${port}`)
      }
    }
  }
  return urls
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  applyBundledBinaryEnv({ rootDir: REPO_ROOT, dataDir: opts.dataDir })
  fs.mkdirSync(opts.dataDir, { recursive: true })
  fs.mkdirSync(opts.hotFolder, { recursive: true })

  const accessToken = resolveOrCreateLanToken(opts.dataDir, opts.accessToken)
  const localUrl = `http://127.0.0.1:${opts.port}`
  const lanUrls = listLanUrls(opts.port)

  const existing = await probeWorkbenchHealth(localUrl, 1000)
  if (existing.alive) {
    process.stdout.write(`[禾杨云盘工坊 · 挂机节点] 服务已在运行 -> ${localUrl}\n`)
    for (const u of lanUrls) {
      process.stdout.write(`  局域网访问：${u}\n`)
    }
    process.stdout.write(`  热文件夹：${opts.hotFolder}\n`)
    if (opts.open) openUrlInBrowser(localUrl)
    return
  }

  if (opts.daemon && !opts.foreground) {
    const res = await ensureLocalDaemonRunning({
      host: opts.host,
      port: opts.port,
      deployMode: 'spare-laptop',
      dataDir: opts.dataDir,
      hotFolder: opts.hotFolder,
      accessToken,
    })
    if (!res.started && !res.alreadyRunning) {
      process.stderr.write('[禾杨云盘工坊 · 挂机节点] 启动超时，请检查 logs/workbench-daemon.log\n')
      process.exit(1)
    }
    process.stdout.write(`[禾杨云盘工坊 · 挂机节点] 静默常驻已启动 -> ${localUrl}\n`)
    for (const u of lanUrls) {
      process.stdout.write(`  局域网访问：${u}\n`)
    }
    process.stdout.write(`  热文件夹：${opts.hotFolder}\n`)
    process.stdout.write(`  局域网访问令牌已保存于：${path.join(opts.dataDir, 'spare-laptop.token')}\n`)
    if (opts.open) openUrlInBrowser(localUrl)
    return
  }

  process.env.HOST = opts.host
  process.env.PORT = String(opts.port)
  process.env.PAN_DATA_DIR = opts.dataDir
  process.env.PAN_WEB_DIR = path.join(REPO_ROOT, 'web')
  process.env.PAN_DEPLOY_MODE = 'spare-laptop'
  process.env.PAN_HOT_FOLDER = opts.hotFolder
  process.env.PAN_ACCESS_TOKEN = accessToken

  const httpServerMod = await import('../server/http-server.mjs')
  const created = await httpServerMod.createPanWorkbenchServer({
    host: opts.host,
    port: opts.port,
    dataDir: opts.dataDir,
    webDir: path.join(REPO_ROOT, 'web'),
    deployMode: 'spare-laptop',
    hotFolder: opts.hotFolder,
    accessToken,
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

  process.stdout.write('============================================================\n')
  process.stdout.write(' 禾杨云盘工坊 · 空闲笔记本 24h 挂机节点已上线\n')
  process.stdout.write(` 本机地址：${localUrl}\n`)
  for (const u of lanUrls) {
    process.stdout.write(` 局域网地址：${u}\n`)
  }
  process.stdout.write(` 热文件夹：${opts.hotFolder}\n`)
  process.stdout.write(` 令牌文件：${path.join(opts.dataDir, 'spare-laptop.token')}\n`)
  process.stdout.write(' 提示：建议在系统电源设置中将「合盖不休眠 / 接通电源永不睡眠」打开。\n')
  process.stdout.write('============================================================\n')

  if (opts.open) openUrlInBrowser(localUrl)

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

main().catch((err) => {
  process.stderr.write(`[禾杨云盘工坊 · 挂机节点] 启动失败：${err?.stack || err}\n`)
  process.exit(1)
})
