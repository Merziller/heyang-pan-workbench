#!/usr/bin/env node
/**
 * 禾杨云盘工坊 · 壳 3：统一命令行入口 (`heyang-pan`)
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 *
 * 支持子命令：
 *   studio [--open] [--port 43120] [--host 127.0.0.1] [--daemon|--fg] [--mode local|spare-laptop]
 *   doctor [--json]
 *   mcp    [--http] [--mcp-port 43121]
 *   search <关键词> [--category ...] [--provider ...] [--limit 20] [--json]
 *   pool   [--cleanup] [--json]
 *   guard  [--json]
 *   status | stop | help
 */

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMcpHttpServer, startMcpStdioServer } from '../hosts/mcp/server.mjs'
import { runReleaseGuard } from '../scripts/release-guard.mjs'
import {
  applyBundledBinaryEnv,
  detectDependencies,
  installDependencies,
} from '../scripts/bootstrap-deps.mjs'
import {
  REPO_ROOT,
  ensureLocalDaemonRunning,
  openUrlInBrowser,
  probeWorkbenchHealth,
  resolveDefaultDataDir,
  resolveNodeExecPath,
} from '../scripts/start-local.mjs'

const __filename = fileURLToPath(import.meta.url)

function printHelp() {
  process.stdout.write(`禾杨云盘工坊 (Heyang CloudDrive Studio) CLI v1.1.1
Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）

用法：
  heyang-pan <命令> [选项]

命令：
  studio [--open] [--port 43120] [--fg]   启动可视化工作台（默认 Windows 零黑窗后台守护）
  doctor [--json]                         全项环境体检（Node/SQLite/FFmpeg/rclone/服务/Magpie）
  setup-deps [--check|--install] [--json] 自动探测或一键安装便携版 FFmpeg / rclone 至本地 bin/
  mcp    [--http] [--mcp-port 43121]      启动 MCP Server（默认 Stdio，可选 Streamable HTTP）
  setup  <dsh|agy|claude|codex|chatgpt|workbuddy> [--json]  输出指定智能体客户端的零错误安装配置
  search <关键词> [--provider ...]        调用本机工坊通道 1 聚合搜盘（云端直转存零占盘）
  pool   [--cleanup] [--json]             查看 8+1 网盘号池水位，或 --cleanup 清理临时转存区
  space  [--json]                         查看通道 2 本地磁盘余量与传完自动删源累计释放空间
  guard  [--json]                         运行全仓开源发布安全门禁扫描
  status                                  查看本机工坊运行状态
  stop                                    停止本机后台守护进程
  help                                    显示本帮助信息
`)
}

function probeBinary(cmd, args = ['-version']) {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
      windowsHide: true,
    })
    const firstLine = String(out || '').split(/\r?\n/).find((l) => l.trim()) || 'ok'
    return { installed: true, version: firstLine.trim().slice(0, 80) }
  } catch {
    return { installed: false, version: '' }
  }
}

async function probeUrl(url, timeoutMs = 1500) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ctrl.signal })
    return { reachable: res.ok, status: res.status }
  } catch {
    return { reachable: false, status: 0 }
  } finally {
    clearTimeout(timer)
  }
}

async function cmdDoctor(args) {
  const asJson = args.includes('--json')
  applyBundledBinaryEnv({ rootDir: REPO_ROOT })
  const port = Number(process.env.PORT || 43120)
  const host = process.env.HOST || '127.0.0.1'
  const baseUrl = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`

  let sqliteOk = false
  try {
    await import('node:sqlite')
    sqliteOk = true
  } catch {
    sqliteOk = false
  }

  const [deps, workbench, magpie] = await Promise.all([
    detectDependencies({ rootDir: REPO_ROOT }),
    probeWorkbenchHealth(baseUrl, 1500),
    probeUrl('http://127.0.0.1:3425/v1/models', 1500),
  ])
  const nodeOk = deps.node.ok
  const ffmpeg = deps.ffmpeg
  const ffprobe = deps.ffprobe
  const rclone = deps.rclone

  const report = {
    ok: nodeOk && sqliteOk,
    node: deps.node,
    sqlite: { builtin: sqliteOk },
    tools: { ffmpeg, ffprobe, rclone },
    services: {
      workbench: { url: baseUrl, alive: workbench.alive, status: workbench.status },
      magpieGateway: { url: 'http://127.0.0.1:3425/v1', reachable: magpie.reachable },
      magpieFreeLlm: { url: 'http://127.0.0.1:3425/v1', reachable: magpie.reachable },
    },
    paths: {
      repoRoot: REPO_ROOT,
      serverEntryExists: fs.existsSync(path.join(REPO_ROOT, 'server', 'http-server.mjs')),
      webEntryExists: fs.existsSync(path.join(REPO_ROOT, 'web', 'index.html')),
    },
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    return
  }

  const mark = (ok) => (ok ? '[OK]' : '[--]')
  process.stdout.write('=== 禾杨云盘工坊 · 环境体检 (Doctor) ===\n')
  process.stdout.write(`${mark(nodeOk)} Node.js: v${process.versions.node} (${deps.node.bundled ? '随包内置' : '系统'}，要求 >= 22.13)\n`)
  process.stdout.write(`${mark(sqliteOk)} 原生 node:sqlite: ${sqliteOk ? '可用' : '不可用'}\n`)
  process.stdout.write(`${mark(ffmpeg.installed)} FFmpeg: ${ffmpeg.installed ? `${ffmpeg.version} [${ffmpeg.source}]` : '未检测到（可运行 npm run setup-deps 自动补齐）'}\n`)
  process.stdout.write(`${mark(ffprobe.installed)} FFprobe: ${ffprobe.installed ? `${ffprobe.version} [${ffprobe.source}]` : '未检测到'}\n`)
  process.stdout.write(`${mark(rclone.installed)} rclone: ${rclone.installed ? `${rclone.version} [${rclone.source}]` : '未检测到（可运行 npm run setup-deps 自动补齐；Google Drive 亦支持免装 OAuth 2.0）'}\n`)
  process.stdout.write(`${mark(workbench.alive)} 工作台服务 (${baseUrl}): ${workbench.alive ? '运行中' : '未启动（可执行 heyang-pan studio --open）'}\n`)
  process.stdout.write(`${mark(magpie.reachable)} 本机网关 Magpie (:3425): ${magpie.reachable ? '在线（支持免费号池与付费模型）' : '未运行（可在设置页切换其他模型）'}\n`)
}

async function cmdSetupDeps(args) {
  const asJson = args.includes('--json')
  const doInstall = args.includes('--install') || !args.includes('--check')
  const force = args.includes('--force')
  const silent = args.includes('--silent') || asJson
  if (doInstall) {
    const res = await installDependencies({ rootDir: REPO_ROOT, force, silent })
    if (asJson) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    process.exit(res.ok ? 0 : 1)
  }
  const status = await detectDependencies({ rootDir: REPO_ROOT })
  if (asJson) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
  } else {
    process.stdout.write(`FFmpeg: ${status.ffmpeg.installed ? status.ffmpeg.binary : '未安装'} | rclone: ${status.rclone.installed ? status.rclone.binary : '未安装'}\n`)
  }
}

async function cmdStudio(args) {
  let port = Number(process.env.PORT || 43120)
  let host = process.env.HOST || '127.0.0.1'
  let open = args.includes('--open')
  let foreground = args.includes('--fg') || args.includes('--foreground')
  let mode = 'local'

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--port' && args[i + 1]) port = Number(args[++i]) || port
    else if (args[i].startsWith('--port=')) port = Number(args[i].slice(7)) || port
    else if (args[i] === '--host' && args[i + 1]) host = args[++i]
    else if (args[i] === '--mode' && args[i + 1]) mode = args[++i]
  }

  const scriptFile =
    mode === 'spare-laptop'
      ? path.join(REPO_ROOT, 'scripts', 'start-spare-laptop.mjs')
      : path.join(REPO_ROOT, 'scripts', 'start-local.mjs')

  if (foreground) {
    const child = spawn(
      resolveNodeExecPath(),
      [scriptFile, '--foreground', '--host', host, '--port', String(port), ...(open ? ['--open'] : [])],
      { cwd: REPO_ROOT, stdio: 'inherit' },
    )
    child.on('exit', (code) => process.exit(code ?? 0))
    return
  }

  const res = await ensureLocalDaemonRunning({ host, port, deployMode: mode })
  if (!res.started && !res.alreadyRunning) {
    process.stderr.write('[禾杨云盘工坊] 启动守护失败，请查看 logs/workbench-daemon.log\n')
    process.exit(1)
  }
  process.stdout.write(
    res.alreadyRunning
      ? `[禾杨云盘工坊] 工作台已在运行：${res.url}\n`
      : `[禾杨云盘工坊] 已在后台启动 (PID ${res.pid})：${res.url}\n`,
  )
  if (open) openUrlInBrowser(res.url)
}

async function fetchLocalApi(apiPath, method = 'GET', body = undefined) {
  const port = Number(process.env.PORT || 43120)
  const host = process.env.PAN_HOST || '127.0.0.1'
  const ready = await ensureLocalDaemonRunning({ host, port })
  if (!ready.started && !ready.alreadyRunning) {
    throw new Error(`无法启动本机工作台服务 (http://${host}:${port})`)
  }
  const headers = { Accept: 'application/json' }
  if (process.env.PAN_ACCESS_TOKEN) {
    headers.Authorization = `Bearer ${process.env.PAN_ACCESS_TOKEN}`
  }
  const init = { method, headers }
  if (body !== undefined && method !== 'GET') {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const res = await fetch(`${ready.url}${apiPath}`, init)
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    return { ok: res.ok, status: res.status, text }
  }
}

async function cmdSearch(args) {
  const asJson = args.includes('--json')
  let category = 'all'
  let provider = ''
  let limit = 20
  const queryParts = []

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (a === '--json') continue
    if (a === '--category' && args[i + 1]) category = args[++i]
    else if (a === '--provider' && args[i + 1]) provider = args[++i]
    else if (a === '--limit' && args[i + 1]) limit = Number(args[++i]) || 20
    else if (!a.startsWith('--')) queryParts.push(a)
  }

  const query = queryParts.join(' ').trim()
  const data = await fetchLocalApi('/api/discover/search', 'POST', {
    query,
    category,
    provider,
    limit,
  })

  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    return
  }

  const items = Array.isArray(data?.results) ? data.results : Array.isArray(data?.items) ? data.items : []
  process.stdout.write(`搜盘关键词：「${query || '(全部)'}」 命中 ${items.length} 条`)
  if (data?.filteredOutCount) {
    process.stdout.write(`（合规拦截 ${data.filteredOutCount} 条）`)
  }
  process.stdout.write('\n')
  for (const [idx, item] of items.entries()) {
    process.stdout.write(
      `  ${idx + 1}. [${item.provider || '网盘'}] ${item.title || item.name || '未命名'} -> ${item.shareUrl || item.url || ''}\n`,
    )
  }
}

async function cmdPool(args) {
  const asJson = args.includes('--json')
  const doCleanup = args.includes('--cleanup')

  if (doCleanup) {
    const data = await fetchLocalApi('/api/pool/cleanup-temp', 'POST', {})
    process.stdout.write(asJson ? `${JSON.stringify(data, null, 2)}\n` : `[号池清理] ${data?.message || '已完成临时转存空间清理'}\n`)
    return
  }

  const data = await fetchLocalApi('/api/pool/overview', 'GET')
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    return
  }

  const accounts = Array.isArray(data?.accounts) ? data.accounts : []
  const providers = Array.isArray(data?.providers) ? data.providers : Array.isArray(data?.matrix) ? data.matrix : []
  process.stdout.write(`=== 禾杨云盘工坊 · 8+1 号池总览（已登记账号 ${accounts.length} 个 / 支持网盘 ${providers.length} 项） ===\n`)
  for (const acc of accounts) {
    process.stdout.write(
      `  - [${acc.provider}] ${acc.label || acc.name || acc.id} | 状态=${acc.status || 'ready'} | 权重=${acc.weight ?? 1}\n`,
    )
  }
  if (!accounts.length) {
    process.stdout.write('  尚未绑定商业号池账号，请执行 heyang-pan studio --open 在网页端添加。\n')
  }
}

async function cmdSpace(args) {
  const asJson = args.includes('--json')
  const [prefs, stats] = await Promise.all([
    fetchLocalApi('/api/preferences', 'GET'),
    fetchLocalApi('/api/ingest/space-stats', 'GET'),
  ])
  const payload = { preferences: prefs, spaceStats: stats }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
    return
  }
  const p = prefs?.preferences || prefs || {}
  const reclaimedMb = Number(stats?.reclaimedBytesTotal || 0) / (1024 * 1024)
  const freeGb = Number(stats?.freeBytes || 0) / (1024 * 1024 * 1024)
  process.stdout.write('=== 禾杨云盘工坊 · 通道 2 本地循环腾空间状态 ===\n')
  process.stdout.write(`  传完校验后自动删源：${p.deleteLocalAfterUpload ? '已开启（受四道防误删铁律保护）' : '已关闭（安全默认）'}\n`)
  process.stdout.write(`  静默稳定等待秒数：${p.localStableSeconds ?? 10}s\n`)
  process.stdout.write(`  累计已释放本地空间：${reclaimedMb.toFixed(2)} MB\n`)
  if (freeGb > 0) {
    process.stdout.write(`  当前磁盘可用空间：${freeGb.toFixed(2)} GB\n`)
  }
}

function cmdGuard(args) {
  const asJson = args.includes('--json')
  const result = runReleaseGuard({ rootDir: REPO_ROOT })
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    process.stdout.write(
      result.ok
        ? `[PASS] 安全门禁通过 — 扫描 ${result.scannedCount} 个文件，0 项问题\n`
        : `[FAIL] 安全门禁拦截 ${result.findingCount} 项风险（扫描 ${result.scannedCount} 个文件）\n`,
    )
    for (const f of result.findings) {
      process.stdout.write(`  - [${f.rule}] ${f.file}:${f.line} — ${f.message}\n`)
    }
  }
  process.exit(result.ok ? 0 : 1)
}

async function cmdStatus() {
  const port = Number(process.env.PORT || 43120)
  const baseUrl = `http://127.0.0.1:${port}`
  const probe = await probeWorkbenchHealth(baseUrl, 1200)
  if (probe.alive) {
    process.stdout.write(`[运行中] ${baseUrl} (${JSON.stringify(probe.data)})\n`)
  } else {
    process.stdout.write(`[未运行] ${baseUrl}\n`)
  }
}

function cmdStop() {
  const pidPath = path.join(resolveDefaultDataDir(), 'workbench.pid')
  if (!fs.existsSync(pidPath)) {
    process.stdout.write('未找到后台 PID 文件，无需停止。\n')
    return
  }
  const pid = Number(fs.readFileSync(pidPath, 'utf8').trim())
  if (pid > 0) {
    try {
      process.kill(pid, 'SIGTERM')
      process.stdout.write(`已发送停止信号至 PID ${pid}。\n`)
    } catch (err) {
      process.stdout.write(`进程 ${pid} 可能已退出 (${err?.message || err})。\n`)
    }
  }
  try {
    fs.unlinkSync(pidPath)
  } catch {}
}

function cmdSetup(args) {
  const target = String(args.find((a) => !a.startsWith('-')) || 'all').toLowerCase()
  const asJson = args.includes('--json')
  const mcpEntry = path.join(REPO_ROOT, 'bin', 'heyang-pan-mcp.mjs')
  const mcpEntryPosix = mcpEntry.replace(/\\/g, '/')
  const repoPosix = REPO_ROOT.replace(/\\/g, '/')

  const configs = {
    dsh: {
      client: 'DeepSeek Harness (DSH >= 0.2.2-rc.5)',
      command: 'dsh plugin --profile web add https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.1.1/heyang-pan-workbench-1.1.1.tgz',
      note: '已在 package.json 声明 exports["./client"]、webServer.register 路由与 28 个对话流工具 output.render（含 auto_monetize_pipeline）。',
    },
    agy: {
      client: 'Antigravity (SEP-1865 MCP Apps)',
      pluginDir: '~/.gemini/config/plugins/heyang-pan-workbench/',
      mcpConfig: {
        mcpServers: {
          'heyang-pan-workbench': {
            command: 'node',
            args: [mcpEntryPosix],
            env: { PAN_HOST: '127.0.0.1', PAN_PORT: '43120' },
          },
        },
      },
      note: '也可直接将整个仓库复制或软链接至 ~/.gemini/config/plugins/heyang-pan-workbench/（内置 plugin.json + mcp_config.json + assets/icon.png + skills/）。',
    },
    claude: {
      client: 'Claude Code & Claude Desktop',
      cliCommand: `claude mcp add heyang-pan-workbench -- node "${mcpEntryPosix}"`,
      desktopConfig: {
        mcpServers: {
          'heyang-pan-workbench': {
            command: 'node',
            args: [mcpEntryPosix],
            env: { PAN_HOST: '127.0.0.1', PAN_PORT: '43120' },
          },
        },
      },
      note: `Claude Code 插件校验命令：claude plugin validate "${repoPosix}"`,
    },
    codex: {
      client: 'OpenAI Codex CLI / Codex App',
      tomlSnippet: [
        '[mcp_servers.heyang_pan_workbench]',
        'command = "node"',
        `args = ["${mcpEntryPosix}"]`,
        '',
        '[mcp_servers.heyang_pan_workbench.env]',
        'PAN_HOST = "127.0.0.1"',
        'PAN_PORT = "43120"',
      ].join('\n'),
      note: '写入 ~/.codex/config.toml 即可启用 Stdio MCP，同时自动发现仓库 AGENTS.md 与 skills/heyang-pan-workbench/SKILL.md。',
    },
    chatgpt: {
      client: 'ChatGPT Desktop / Connectors (Streamable HTTP MCP)',
      startCommand: `node "${mcpEntryPosix}" --http --mcp-port 43121`,
      endpoint: 'http://127.0.0.1:43121/mcp',
      note: '支持标准 Streamable HTTP (POST/GET/DELETE /mcp + Mcp-Session-Id)。远程接入时配合 HTTPS 反向代理暴露即可。',
    },
    workbuddy: {
      client: 'WorkBuddy (~/.workbuddy/mcp.json)',
      stdioConfig: {
        mcpServers: {
          'heyang-pan-workbench': {
            command: 'node',
            args: [mcpEntryPosix],
            env: { PAN_HOST: '127.0.0.1', PAN_PORT: '43120' },
            disabled: false,
          },
        },
      },
      streamableHttpConfig: {
        mcpServers: {
          'heyang-pan-workbench': {
            type: 'streamableHttp',
            url: 'http://127.0.0.1:43121/mcp',
            timeout: 30000,
            disabled: false,
          },
        },
      },
      note: '支持在 ~/.workbuddy/mcp.json 中使用 Stdio 或 Streamable HTTP 任意一种方式接入，并将 skills/heyang-pan-workbench 同步至 WorkBuddy 技能目录。',
    },
  }

  const output = target === 'all' ? configs : configs[target]
  if (!output) {
    process.stderr.write(`未知客户端 "${target}"，可选：dsh | agy | claude | codex | chatgpt | workbuddy | all\n`)
    process.exit(1)
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
    return
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
}

async function main() {
  const [cmd = 'help', ...rest] = process.argv.slice(2)
  switch (cmd) {
    case 'studio':
    case 'start':
      await cmdStudio(rest)
      break
    case 'doctor':
      await cmdDoctor(rest)
      break
    case 'setup-deps':
      await cmdSetupDeps(rest)
      break
    case 'mcp':
      if (rest.includes('--http')) {
        let port = Number(process.env.MCP_HTTP_PORT || 43121)
        const idx = rest.findIndex((x) => x === '--mcp-port' || x === '--port')
        if (idx !== -1 && rest[idx + 1]) port = Number(rest[idx + 1]) || port
        startMcpHttpServer({ host: '127.0.0.1', port })
      } else {
        startMcpStdioServer()
      }
      break
    case 'search':
      await cmdSearch(rest)
      break
    case 'pool':
      await cmdPool(rest)
      break
    case 'space':
      await cmdSpace(rest)
      break
    case 'guard':
      cmdGuard(rest)
      break
    case 'status':
      await cmdStatus()
      break
    case 'stop':
      cmdStop()
      break
    case 'setup':
      cmdSetup(rest)
      break
    case 'help':
    case '--help':
    case '-h':
    default:
      printHelp()
      break
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)

if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`[heyang-pan] 执行失败：${err?.message || err}\n`)
    process.exit(1)
  })
}
