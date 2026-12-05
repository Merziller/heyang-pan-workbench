#!/usr/bin/env node
/**
 * 禾杨云盘工坊 · 零第三方依赖自动依赖自举器 (Zero-Dep Dependency Bootstrapper)
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 *
 * 适用范围：GitHub 源码克隆 / DSH 插件 / Antigravity (AGY) 插件 / Claude Code / Codex / Cursor / Windows 全内置绿色版
 * 功能：
 *   1. 启动前同步注入随包内置运行时 (runtime/node/node.exe, bin/ffmpeg.exe, bin/ffprobe.exe, bin/rclone.exe) 到当前进程环境
 *   2. 按优先级自动探测 ffmpeg / ffprobe / rclone：环境变量 > 随包 bin/ > data/bin/ > deps-paths.json > PATH > 常见目录
 *   3. 缺失时支持一键从官方可靠镜像源下载便携版并解压至本地 bin/ 目录，自动记录路径配置（纯原生 Node.js ESM，零第三方 npm 依赖）
 *
 * CLI 用法：
 *   node scripts/bootstrap-deps.mjs --check [--json]
 *   node scripts/bootstrap-deps.mjs --install [--only ffmpeg,rclone] [--silent] [--force] [--json]
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

export const REPO_ROOT = path.resolve(__dirname, '..')
const IS_WIN = process.platform === 'win32'

export function resolveDataDir(rootDir = REPO_ROOT, overrideDir = '') {
  const candidate = String(overrideDir || process.env.PAN_DATA_DIR || '').trim()
  if (candidate && !/\$\{[^}]+\}/.test(candidate)) {
    return path.resolve(candidate)
  }
  const normalizedRoot = path.resolve(rootDir).replace(/\\/g, '/').toLowerCase()
  if (normalizedRoot.includes('/node_modules/')) {
    return path.join(os.homedir(), '.heyang-pan-workbench', 'data')
  }
  return path.join(path.resolve(rootDir), 'data')
}

export function resolveInstallBinDir(rootDir = REPO_ROOT, dataDir = '', overrideDir = '') {
  if (overrideDir && String(overrideDir).trim()) {
    return path.resolve(String(overrideDir).trim())
  }
  const resolvedRoot = path.resolve(rootDir)
  const normalizedRoot = resolvedRoot.replace(/\\/g, '/').toLowerCase()
  if (normalizedRoot.includes('/node_modules/')) {
    return path.join(resolveDataDir(resolvedRoot, dataDir), 'bin')
  }
  return path.join(resolvedRoot, 'bin')
}

export function resolveBundledPaths(rootDir = REPO_ROOT, dataDir = '') {
  const root = path.resolve(rootDir)
  const resolvedData = resolveDataDir(root, dataDir)
  const ext = IS_WIN ? '.exe' : ''
  const bundledBinDir = path.join(root, 'bin')
  const privateBinDir = path.join(resolvedData, 'bin')
  const bundledNodeDir = IS_WIN
    ? path.join(root, 'runtime', 'node')
    : path.join(root, 'runtime', 'node', 'bin')

  return {
    rootDir: root,
    dataDir: resolvedData,
    bundledBinDir,
    privateBinDir,
    bundledNodeDir,
    depsConfigPath: path.join(resolvedData, 'deps-paths.json'),
    node: path.join(bundledNodeDir, `node${ext}`),
    ffmpeg: path.join(bundledBinDir, `ffmpeg${ext}`),
    ffprobe: path.join(bundledBinDir, `ffprobe${ext}`),
    rclone: path.join(bundledBinDir, `rclone${ext}`),
    privateFfmpeg: path.join(privateBinDir, `ffmpeg${ext}`),
    privateFfprobe: path.join(privateBinDir, `ffprobe${ext}`),
    privateRclone: path.join(privateBinDir, `rclone${ext}`),
  }
}

export function readDepsPathsConfig(configPath) {
  try {
    if (!configPath || !fs.existsSync(configPath)) return {}
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function writeDepsPathsConfig(configPath, data = {}) {
  try {
    if (!configPath) return false
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    const prev = readDepsPathsConfig(configPath)
    const next = {
      ...prev,
      ...data,
      updatedAt: new Date().toISOString(),
    }
    fs.writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

function getCommonBinaryDirs() {
  const home = os.homedir()
  const dirs = []
  if (IS_WIN) {
    const localApp = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files'
    const progData = process.env.ProgramData || 'C:\\ProgramData'
    dirs.push(
      path.join(home, '.local', 'bin'),
      path.join(home, 'scoop', 'shims'),
      path.join(localApp, 'Programs', 'ffmpeg', 'bin'),
      path.join(localApp, 'Microsoft', 'WinGet', 'Links'),
      path.join(progFiles, 'ffmpeg', 'bin'),
      path.join(progFiles, 'rclone'),
      path.join(progData, 'chocolatey', 'bin'),
      'C:\\ffmpeg\\bin',
      'D:\\video_tools\\ffmpeg',
      'C:\\rclone',
    )
  } else if (process.platform === 'darwin') {
    dirs.push(
      '/opt/homebrew/bin',
      '/usr/local/bin',
      path.join(home, '.local', 'bin'),
      '/usr/bin',
    )
  } else {
    dirs.push(
      path.join(home, '.local', 'bin'),
      '/usr/local/bin',
      '/usr/bin',
      '/snap/bin',
    )
  }
  return dirs
}

function isFileSafe(filePath) {
  try {
    return Boolean(filePath) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

/**
 * 同步将随包便携二进制路径注入当前进程环境（绝不修改系统全局环境变量）
 * 供 server/index.mjs、scripts/start-local.mjs、scripts/start-spare-laptop.mjs 等入口零开销调用。
 */
export function applyBundledBinaryEnv({ rootDir = REPO_ROOT, dataDir = '' } = {}) {
  const paths = resolveBundledPaths(rootDir, dataDir)
  const saved = readDepsPathsConfig(paths.depsConfigPath)
  const applied = {
    ffmpeg: '',
    ffprobe: '',
    rclone: '',
    pathPrepended: [],
  }

  const pickAndSet = (envKey, candidates) => {
    const existing = String(process.env[envKey] || '').trim()
    if (existing) return existing
    for (const c of candidates) {
      if (isFileSafe(c)) {
        process.env[envKey] = c
        return c
      }
    }
    return ''
  }

  applied.ffmpeg = pickAndSet('FFMPEG_BIN', [paths.ffmpeg, saved.ffmpeg])
  applied.ffprobe = pickAndSet('FFPROBE_BIN', [paths.ffprobe, saved.ffprobe])
  applied.rclone = pickAndSet('RCLONE_BIN', [paths.rclone, saved.rclone])

  const sep = IS_WIN ? ';' : ':'
  const curPath = String(process.env.PATH || '')
  const curParts = curPath.split(sep).filter(Boolean)
  const curLower = new Set(curParts.map((p) => (IS_WIN ? p.toLowerCase() : p)))
  const toPrepend = []

  for (const dir of [paths.bundledNodeDir, paths.bundledBinDir, paths.privateBinDir]) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        const key = IS_WIN ? dir.toLowerCase() : dir
        if (!curLower.has(key)) {
          toPrepend.push(dir)
          curLower.add(key)
        }
      }
    } catch {}
  }

  if (toPrepend.length > 0) {
    process.env.PATH = [...toPrepend, ...curParts].join(sep)
    applied.pathPrepended = toPrepend
  }

  return applied
}

async function probeBinaryCandidates(candidates, versionArgs, versionRegex, execFileFn = execFileAsync) {
  const seen = new Set()
  for (const item of candidates) {
    const bin = String(item?.bin || '').trim()
    if (!bin) continue
    const dedupKey = IS_WIN ? bin.toLowerCase() : bin
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)

    // 带路径分隔符的候选先判存在性，免去无效 spawn 开销
    if ((bin.includes('/') || bin.includes('\\')) && !isFileSafe(bin)) {
      continue
    }

    try {
      const { stdout } = await execFileFn(bin, versionArgs, {
        shell: false,
        windowsHide: true,
        timeout: 5000,
      })
      const firstLine = String(stdout || '').split(/\r?\n/).find((l) => l.trim()) || ''
      const match = versionRegex.exec(firstLine)
      return {
        installed: true,
        available: true,
        binary: bin,
        binaryPath: bin,
        version: match ? match[1] : firstLine.trim().slice(0, 80),
        source: item.source || 'path',
      }
    } catch {
      // try next candidate
    }
  }
  return {
    installed: false,
    available: false,
    binary: '',
    binaryPath: '',
    version: '',
    source: '',
  }
}

function buildCandidatesForTool(toolName, envKey, paths, saved) {
  const ext = IS_WIN ? '.exe' : ''
  const fileName = `${toolName}${ext}`
  const list = []

  const envVal = String(process.env[envKey] || '').trim()
  if (envVal) list.push({ bin: envVal, source: 'env' })

  if (paths[toolName]) list.push({ bin: paths[toolName], source: 'bundled' })

  const privKey = `private${toolName[0].toUpperCase()}${toolName.slice(1)}`
  if (paths[privKey]) list.push({ bin: paths[privKey], source: 'private' })

  if (saved && saved[toolName]) list.push({ bin: saved[toolName], source: 'saved' })

  list.push({ bin: fileName, source: 'path' })
  if (IS_WIN) list.push({ bin: toolName, source: 'path' })

  for (const dir of getCommonBinaryDirs()) {
    list.push({ bin: path.join(dir, fileName), source: 'common' })
  }

  return list
}

export async function detectDependencies({
  rootDir = REPO_ROOT,
  dataDir = '',
  execFileFn = execFileAsync,
} = {}) {
  const paths = resolveBundledPaths(rootDir, dataDir)
  const saved = readDepsPathsConfig(paths.depsConfigPath)

  const nodeMajor = Number(process.versions.node.split('.')[0])
  const nodeMinor = Number(process.versions.node.split('.')[1])
  const nodeOk = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 13)
  const bundledNodeExists = isFileSafe(paths.node)
  const execResolved = path.resolve(process.execPath)
  const bundledNodeResolved = path.resolve(paths.node)
  const runningBundledNode =
    bundledNodeExists &&
    (IS_WIN
      ? execResolved.toLowerCase() === bundledNodeResolved.toLowerCase()
      : execResolved === bundledNodeResolved)

  const [ffmpeg, ffprobe, rclone] = await Promise.all([
    probeBinaryCandidates(
      buildCandidatesForTool('ffmpeg', 'FFMPEG_BIN', paths, saved),
      ['-version'],
      /version\s+([^\s]+)/i,
      execFileFn,
    ),
    probeBinaryCandidates(
      buildCandidatesForTool('ffprobe', 'FFPROBE_BIN', paths, saved),
      ['-version'],
      /version\s+([^\s]+)/i,
      execFileFn,
    ),
    probeBinaryCandidates(
      buildCandidatesForTool('rclone', 'RCLONE_BIN', paths, saved),
      ['version'],
      /rclone\s+(v[\d.]+)/i,
      execFileFn,
    ),
  ])

  return {
    ok: nodeOk,
    allOptionalReady: ffmpeg.installed && ffprobe.installed && rclone.installed,
    platform: process.platform,
    arch: process.arch,
    rootDir: paths.rootDir,
    dataDir: paths.dataDir,
    installBinDir: resolveInstallBinDir(paths.rootDir, paths.dataDir),
    depsConfigPath: paths.depsConfigPath,
    node: {
      installed: true,
      ok: nodeOk,
      version: process.versions.node,
      required: '>=22.13.0',
      binary: process.execPath,
      bundled: runningBundledNode,
      bundledAvailable: bundledNodeExists,
      bundledPath: bundledNodeExists ? paths.node : '',
    },
    ffmpeg,
    ffprobe,
    rclone,
  }
}

function getDownloadSources(tool) {
  const plat = process.platform
  const arch = process.arch

  if (tool === 'rclone') {
    const rPlat = plat === 'win32' ? 'windows' : plat === 'darwin' ? 'osx' : 'linux'
    const rArch = arch === 'arm64' ? 'arm64' : arch === 'ia32' ? '386' : 'amd64'
    return {
      archiveType: 'zip',
      urls: [
        `https://downloads.rclone.org/rclone-current-${rPlat}-${rArch}.zip`,
      ],
      githubRepo: 'rclone/rclone',
      githubAssetPattern: new RegExp(`rclone-v[\\d.]+-${rPlat}-${rArch}\\.zip$`, 'i'),
      manualHint: '请访问 https://rclone.org/downloads/ 下载便携压缩包，将 rclone 可执行文件放入工坊 bin/ 目录（或直接使用工坊内置 Google Drive 官方 OAuth 2.0，免装 rclone）。',
    }
  }

  if (tool === 'ffmpeg') {
    if (plat === 'win32') {
      const btbnName = arch === 'arm64'
        ? 'ffmpeg-master-latest-winarm64-gpl.zip'
        : 'ffmpeg-master-latest-win64-gpl.zip'
      return {
        archiveType: 'zip',
        urls: [
          'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
          `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/${btbnName}`,
        ],
        manualHint: '请访问 https://www.gyan.dev/ffmpeg/builds/ 下载 ffmpeg-release-essentials.zip，解压其中的 ffmpeg.exe 与 ffprobe.exe 放入工坊 bin/ 目录。',
      }
    }
    if (plat === 'linux') {
      const btbnName = arch === 'arm64'
        ? 'ffmpeg-master-latest-linuxarm64-gpl.tar.xz'
        : 'ffmpeg-master-latest-linux64-gpl.tar.xz'
      return {
        archiveType: 'tar.xz',
        urls: [
          `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/${btbnName}`,
        ],
        manualHint: '请通过系统包管理器安装（如 sudo apt install -y ffmpeg 或 sudo dnf install -y ffmpeg），或将静态编译的 ffmpeg/ffprobe 放入工坊 bin/ 目录。',
      }
    }
    return {
      archiveType: 'zip',
      urls: [
        'https://evermeet.cx/ffmpeg/getrelease/zip',
      ],
      extraFfprobeUrls: [
        'https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip',
      ],
      manualHint: 'macOS 推荐执行 brew install ffmpeg，或从 https://evermeet.cx/ffmpeg/ 下载静态二进制放入工坊 bin/ 目录。',
    }
  }

  return null
}

async function resolveGithubFallbackUrl(repo, assetPattern) {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15000)
    try {
      const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'heyang-pan-workbench-bootstrap',
          Accept: 'application/vnd.github+json',
        },
      })
      if (!res.ok) return ''
      const data = await res.json()
      const hit = (data?.assets || []).find((a) => assetPattern.test(String(a?.name || '')))
      return hit?.browser_download_url || ''
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return ''
  }
}

async function downloadFileWithProgress(url, destPath, { timeoutMs = 180000, onProgress = null } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'User-Agent': 'heyang-pan-workbench-bootstrap/1.1.1' },
    })
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim())
    }
    const totalBytes = Number(res.headers.get('content-length') || 0)
    let downloadedBytes = 0
    let lastReportAt = 0

    fs.mkdirSync(path.dirname(destPath), { recursive: true })
    const out = fs.createWriteStream(destPath)
    const nodeStream = Readable.fromWeb(res.body)
    nodeStream.on('data', (chunk) => {
      downloadedBytes += chunk.length
      const now = Date.now()
      if (typeof onProgress === 'function' && (now - lastReportAt >= 400 || (totalBytes > 0 && downloadedBytes >= totalBytes))) {
        lastReportAt = now
        onProgress({
          downloadedBytes,
          totalBytes,
          percent: totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : -1,
        })
      }
    })
    await pipeline(nodeStream, out)
    return { ok: true, bytes: downloadedBytes }
  } catch (err) {
    try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath) } catch {}
    return { ok: false, error: err?.name === 'AbortError' ? '下载超时' : (err?.message || String(err)) }
  } finally {
    clearTimeout(timer)
  }
}

async function extractArchive(archivePath, extractDir, archiveType, execFileFn = execFileAsync) {
  fs.mkdirSync(extractDir, { recursive: true })
  if (archiveType === 'tar.xz') {
    await execFileFn('tar', ['-xJf', archivePath, '-C', extractDir], {
      shell: false,
      windowsHide: true,
      timeout: 180000,
    })
    return
  }
  if (IS_WIN) {
    const psCmd = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`
    await execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCmd],
      { shell: false, windowsHide: true, timeout: 180000 },
    )
    return
  }
  await execFileFn('unzip', ['-o', archivePath, '-d', extractDir], {
    shell: false,
    timeout: 180000,
  })
}

function findFilesRecursive(rootDir, targetNames) {
  const wanted = new Set(targetNames.map((n) => n.toLowerCase()))
  const found = new Map()
  const stack = [rootDir]
  while (stack.length > 0 && found.size < wanted.size) {
    const cur = stack.pop()
    let entries = []
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) {
        stack.push(full)
      } else if (ent.isFile()) {
        const low = ent.name.toLowerCase()
        if (wanted.has(low) && !found.has(low)) {
          found.set(low, full)
        }
      }
    }
  }
  return found
}

export async function installDependencies({
  rootDir = REPO_ROOT,
  dataDir = '',
  targetBinDir = '',
  targets = ['ffmpeg', 'rclone'],
  force = false,
  silent = false,
  onProgress = null,
  execFileFn = execFileAsync,
} = {}) {
  const log = (msg) => {
    if (typeof onProgress === 'function') onProgress({ message: msg })
    if (!silent) process.stdout.write(`${msg}\n`)
  }

  const paths = resolveBundledPaths(rootDir, dataDir)
  const binDir = resolveInstallBinDir(rootDir, dataDir, targetBinDir)
  const before = await detectDependencies({ rootDir, dataDir, execFileFn })
  const wanted = new Set((targets || ['ffmpeg', 'rclone']).map((t) => String(t).trim().toLowerCase()).filter(Boolean))
  const results = {}
  const ext = IS_WIN ? '.exe' : ''

  fs.mkdirSync(binDir, { recursive: true })

  for (const tool of ['ffmpeg', 'rclone']) {
    if (!wanted.has(tool)) continue

    const alreadyOk = tool === 'ffmpeg'
      ? (before.ffmpeg.installed && before.ffprobe.installed)
      : before.rclone.installed

    if (alreadyOk && !force) {
      const info = tool === 'ffmpeg' ? before.ffmpeg : before.rclone
      log(`[已就绪] ${tool} (${info.version || 'ok'}) -> ${info.binary} [来源: ${info.source}]`)
      results[tool] = { ok: true, skipped: true, binary: info.binary, version: info.version, source: info.source }
      continue
    }

    const src = getDownloadSources(tool)
    if (!src) {
      results[tool] = { ok: false, error: `不支持自动安装的组件: ${tool}` }
      continue
    }

    const candidateUrls = [...src.urls]
    if (src.githubRepo && src.githubAssetPattern) {
      const ghUrl = await resolveGithubFallbackUrl(src.githubRepo, src.githubAssetPattern)
      if (ghUrl && !candidateUrls.includes(ghUrl)) candidateUrls.push(ghUrl)
    }

    const tmpRoot = path.join(paths.dataDir, 'tmp-bootstrap', `${tool}_${Date.now().toString(36)}`)
    const archiveExt = src.archiveType === 'tar.xz' ? '.tar.xz' : '.zip'
    const archivePath = path.join(tmpRoot, `${tool}${archiveExt}`)
    const extractDir = path.join(tmpRoot, 'extract')

    let installedOk = false
    let lastError = '所有官方镜像均下载失败'

    try {
      for (const url of candidateUrls) {
        log(`[下载中] 正在从官方源获取便携版 ${tool}: ${url}`)
        let lastPct = -10
        const dl = await downloadFileWithProgress(url, archivePath, {
          onProgress: ({ downloadedBytes, totalBytes, percent }) => {
            if (!silent && percent >= 0 && percent - lastPct >= 10) {
              lastPct = percent
              const mb = (downloadedBytes / 1048576).toFixed(1)
              const totMb = (totalBytes / 1048576).toFixed(1)
              process.stdout.write(`  -> ${tool} 下载进度: ${percent}% (${mb}/${totMb} MB)\n`)
            }
          },
        })

        if (!dl.ok) {
          lastError = `${url} -> ${dl.error}`
          log(`[重试] 源不可用 (${dl.error})，尝试下一个官方镜像...`)
          continue
        }

        log(`[解压中] 正在提取 ${tool} 便携二进制至 ${binDir} ...`)
        await extractArchive(archivePath, extractDir, src.archiveType, execFileFn)

        const wantedBins = tool === 'ffmpeg' ? [`ffmpeg${ext}`, `ffprobe${ext}`] : [`rclone${ext}`]
        const found = findFilesRecursive(extractDir, wantedBins)

        if (tool === 'ffmpeg' && !found.has(`ffprobe${ext}`) && Array.isArray(src.extraFfprobeUrls)) {
          for (const pUrl of src.extraFfprobeUrls) {
            const pArchive = path.join(tmpRoot, 'ffprobe.zip')
            const pExtract = path.join(tmpRoot, 'extract-ffprobe')
            const pdl = await downloadFileWithProgress(pUrl, pArchive)
            if (pdl.ok) {
              await extractArchive(pArchive, pExtract, 'zip', execFileFn)
              const pFound = findFilesRecursive(pExtract, [`ffprobe${ext}`])
              if (pFound.has(`ffprobe${ext}`)) found.set(`ffprobe${ext}`, pFound.get(`ffprobe${ext}`))
              break
            }
          }
        }

        const primaryBinName = wantedBins[0].toLowerCase()
        if (!found.has(primaryBinName)) {
          lastError = `解压后未找到 ${wantedBins[0]}`
          continue
        }

        const installedPaths = {}
        for (const [lowName, srcFile] of found.entries()) {
          const destFile = path.join(binDir, lowName)
          fs.copyFileSync(srcFile, destFile)
          if (!IS_WIN) {
            try { fs.chmodSync(destFile, 0o755) } catch {}
          }
          installedPaths[lowName.replace(/\.exe$/i, '')] = destFile
        }

        installedOk = true
        results[tool] = { ok: true, installed: true, paths: installedPaths, url }
        log(`[完成] ${tool} 便携版已就绪: ${Object.values(installedPaths).join(', ')}`)
        break
      }
    } catch (err) {
      lastError = err?.message || String(err)
    } finally {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
    }

    if (!installedOk) {
      log(`[兜底提示] ${tool} 自动安装未完成（原因：${lastError}）。${src.manualHint}`)
      results[tool] = { ok: false, error: lastError, manualHint: src.manualHint }
    }
  }

  const after = await detectDependencies({ rootDir, dataDir, execFileFn })
  const savedPayload = {}
  if (after.ffmpeg.installed && isFileSafe(after.ffmpeg.binary)) savedPayload.ffmpeg = after.ffmpeg.binary
  if (after.ffprobe.installed && isFileSafe(after.ffprobe.binary)) savedPayload.ffprobe = after.ffprobe.binary
  if (after.rclone.installed && isFileSafe(after.rclone.binary)) savedPayload.rclone = after.rclone.binary
  if (Object.keys(savedPayload).length > 0) {
    writeDepsPathsConfig(paths.depsConfigPath, savedPayload)
  }

  applyBundledBinaryEnv({ rootDir, dataDir })

  return {
    ok: Object.values(results).every((r) => r.ok),
    results,
    status: after,
  }
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'check',
    json: false,
    silent: false,
    force: false,
    targets: ['ffmpeg', 'rclone'],
    targetBinDir: '',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--install' || arg === 'install') opts.mode = 'install'
    else if (arg === '--check' || arg === 'check') opts.mode = 'check'
    else if (arg === '--json') opts.json = true
    else if (arg === '--silent' || arg === '--quiet' || arg === '-q') opts.silent = true
    else if (arg === '--force') opts.force = true
    else if (arg === '--only' && argv[i + 1]) {
      opts.targets = argv[++i].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    } else if (arg.startsWith('--only=')) {
      opts.targets = arg.slice(7).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    } else if (arg === '--dir' && argv[i + 1]) {
      opts.targetBinDir = argv[++i]
    }
  }
  return opts
}

function printHumanCheck(status) {
  const mark = (ok) => (ok ? '[OK]' : '[缺失]')
  process.stdout.write('=== 禾杨云盘工坊 · 依赖自举环境体检 (Bootstrap Deps) ===\n')
  process.stdout.write(
    `${mark(status.node.ok)} Node.js : v${status.node.version} (${status.node.bundled ? '随包内置绿色运行时' : '系统运行时'}) -> ${status.node.binary}\n`,
  )
  process.stdout.write(
    `${mark(status.ffmpeg.installed)} FFmpeg  : ${status.ffmpeg.installed ? `${status.ffmpeg.version} [${status.ffmpeg.source}] -> ${status.ffmpeg.binary}` : '未安装（仅影响多集视频合并，可运行 npm run setup-deps 一键补齐）'}\n`,
  )
  process.stdout.write(
    `${mark(status.ffprobe.installed)} FFprobe : ${status.ffprobe.installed ? `${status.ffprobe.version} [${status.ffprobe.source}] -> ${status.ffprobe.binary}` : '未安装（随 FFmpeg 一并补齐）'}\n`,
  )
  process.stdout.write(
    `${mark(status.rclone.installed)} rclone  : ${status.rclone.installed ? `${status.rclone.version} [${status.rclone.source}] -> ${status.rclone.binary}` : '未安装（Google Drive 仍支持原生 OAuth 2.0 免装直连；也可运行 npm run setup-deps 补齐）'}\n`,
  )
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)

if (isDirectRun) {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.mode === 'install') {
    const out = await installDependencies({
      targets: opts.targets,
      targetBinDir: opts.targetBinDir,
      force: opts.force,
      silent: opts.silent || opts.json,
    })
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`)
    } else {
      printHumanCheck(out.status)
    }
    process.exit(out.ok ? 0 : 1)
  } else {
    const status = await detectDependencies()
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
    } else {
      printHumanCheck(status)
    }
    process.exit(status.ok ? 0 : 1)
  }
}
