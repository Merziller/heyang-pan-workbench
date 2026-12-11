#!/usr/bin/env node
/**
 * 禾杨云盘工坊 · Win64 全内置免安装绿色版打包脚本 (Full-Portable Green ZIP Builder)
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 *
 * 功能：
 *   1. 严格通过 release-guard.mjs 全仓安全扫描（0 data/ 0 密钥 0 个人路径 0 studio-video*）
 *   2. 仅白名单拷贝干净源码 + 硬内置便携二进制：
 *      - runtime/node/node.exe
 *      - bin/ffmpeg.exe
 *      - bin/ffprobe.exe
 *      - bin/rclone.exe
 *   3. 对暂存发布目录二次运行 release-guard.mjs 确保 0 泄露
 *   4. 打包生成 UTF-8 兼容 ZIP 与 SHA256SUMS.txt
 *
 * 用法：
 *   node scripts/build-portable-green-zip.mjs [--out <zipPath>] [--node <path>] [--ffmpeg <path>] [--ffprobe <path>] [--rclone <path>]
 */

import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runReleaseGuard } from './release-guard.mjs'
import { detectDependencies } from './bootstrap-deps.mjs'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')

const EXCLUDED_NAMES = new Set([
  '.git',
  'data',
  'logs',
  '.tmp',
  'tmp',
  'inbox',
  'staging',
  'exports',
  'dist',
  'node_modules',
  'studio-video',
  'studio-video-v2',
  'studio-video-v3',
  'release-media',
  'runtime',
  '.env',
  'rclone.conf',
  'vault.key',
  '.vault.key',
  'SHA256SUMS.txt',
])

function parseArgs(argv) {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
  const version = String(pkg.version || '1.2.0')
  const opts = {
    version,
    out: path.join(REPO_ROOT, 'dist', `heyang-pan-workbench-v${version}-win64-portable-full.zip`),
    nodeBin: process.env.PORTABLE_NODE_BIN || '',
    ffmpegBin: process.env.PORTABLE_FFMPEG_BIN || '',
    ffprobeBin: process.env.PORTABLE_FFPROBE_BIN || '',
    rcloneBin: process.env.PORTABLE_RCLONE_BIN || '',
    stageRoot: path.join(REPO_ROOT, '.tmp', 'portable-build'),
    keepStage: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i])
    else if (a === '--node' && argv[i + 1]) opts.nodeBin = path.resolve(argv[++i])
    else if (a === '--ffmpeg' && argv[i + 1]) opts.ffmpegBin = path.resolve(argv[++i])
    else if (a === '--ffprobe' && argv[i + 1]) opts.ffprobeBin = path.resolve(argv[++i])
    else if (a === '--rclone' && argv[i + 1]) opts.rcloneBin = path.resolve(argv[++i])
    else if (a === '--stage' && argv[i + 1]) opts.stageRoot = path.resolve(argv[++i])
    else if (a === '--keep-stage') opts.keepStage = true
  }
  return { opts, pkg }
}

function shouldSkipEntry(relPosix, name) {
  if (EXCLUDED_NAMES.has(name)) return true
  if (/\.(db|db-wal|db-shm|sqlite|sqlite3|log|pid|tgz|zip|cookie|token)$/i.test(name)) return true
  if (relPosix.startsWith('bin/') && /\.(exe)$/i.test(name)) return true
  if (name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini') return true
  return false
}

function copyCleanTree(srcDir, destDir, rootRef = srcDir) {
  fs.mkdirSync(destDir, { recursive: true })
  const entries = fs.readdirSync(srcDir, { withFileTypes: true })
  for (const ent of entries) {
    const srcFull = path.join(srcDir, ent.name)
    const relPosix = path.relative(rootRef, srcFull).replace(/\\/g, '/')
    if (shouldSkipEntry(relPosix, ent.name)) continue
    const destFull = path.join(destDir, ent.name)
    if (ent.isDirectory()) {
      copyCleanTree(srcFull, destFull, rootRef)
    } else if (ent.isFile()) {
      fs.copyFileSync(srcFull, destFull)
    }
  }
}

function verifyBinary(filePath, args, label) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`缺失便携二进制 ${label}: ${filePath || '(未定位)'}`)
  }
  const out = execFileSync(filePath, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10000,
    windowsHide: true,
  })
  const firstLine = String(out || '').split(/\r?\n/).find((l) => l.trim()) || 'ok'
  const sizeMb = (fs.statSync(filePath).size / 1048576).toFixed(2)
  return { filePath, version: firstLine.trim(), sizeMb }
}

function resolveFileInPath(exeName) {
  try {
    const out = execFileSync('where.exe', [exeName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    })
    const first = String(out || '').split(/\r?\n/).map((s) => s.trim()).find((p) => p && fs.existsSync(p))
    return first || ''
  } catch {
    return ''
  }
}

async function resolvePortableBinaries(opts) {
  const detected = await detectDependencies({ rootDir: REPO_ROOT })
  const home = os.homedir()
  const pickFirstFile = (candidates) => {
    for (const c of candidates) {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c)
    }
    return ''
  }

  const nodeBin = pickFirstFile([
    opts.nodeBin,
    process.execPath,
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    resolveFileInPath('node.exe'),
  ])

  const ffmpegBin = pickFirstFile([
    opts.ffmpegBin,
    'D:\\video_tools\\ffmpeg\\ffmpeg.exe',
    detected.ffmpeg.binary && (detected.ffmpeg.binary.includes('\\') || detected.ffmpeg.binary.includes('/')) ? detected.ffmpeg.binary : '',
    resolveFileInPath('ffmpeg.exe'),
    path.join(home, '.local', 'bin', 'ffmpeg.exe'),
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
  ])

  const ffprobeBin = pickFirstFile([
    opts.ffprobeBin,
    'D:\\video_tools\\ffmpeg\\ffprobe.exe',
    detected.ffprobe.binary && (detected.ffprobe.binary.includes('\\') || detected.ffprobe.binary.includes('/')) ? detected.ffprobe.binary : '',
    resolveFileInPath('ffprobe.exe'),
    path.join(home, '.local', 'bin', 'ffprobe.exe'),
    'C:\\ffmpeg\\bin\\ffprobe.exe',
  ])

  const rcloneBin = pickFirstFile([
    opts.rcloneBin,
    path.join(REPO_ROOT, 'data', 'bin', 'rclone.exe'),
    detected.rclone.binary && (detected.rclone.binary.includes('\\') || detected.rclone.binary.includes('/')) ? detected.rclone.binary : '',
    resolveFileInPath('rclone.exe'),
    path.join(home, '.local', 'bin', 'rclone.exe'),
  ])

  return {
    node: verifyBinary(nodeBin, ['-v'], 'node.exe'),
    ffmpeg: verifyBinary(ffmpegBin, ['-version'], 'ffmpeg.exe'),
    ffprobe: verifyBinary(ffprobeBin, ['-version'], 'ffprobe.exe'),
    rclone: verifyBinary(rcloneBin, ['version'], 'rclone.exe'),
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024)
  try {
    let n = 0
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function createZipWindows(sourceDir, outZip) {
  fs.mkdirSync(path.dirname(outZip), { recursive: true })
  if (fs.existsSync(outZip)) fs.unlinkSync(outZip)
  const srcEsc = sourceDir.replace(/'/g, "''")
  const outEsc = outZip.replace(/'/g, "''")
  const psScript = [
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `[System.IO.Compression.ZipFile]::CreateFromDirectory('${srcEsc}', '${outEsc}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`,
  ].join('; ')
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
    { stdio: 'inherit', timeout: 600000, windowsHide: true },
  )
}

function buildQuickStartReadme(version, bins) {
  return [
    `================================================================`,
    ` 禾杨云盘工坊 (Heyang CloudDrive Studio) v${version}`,
    ` Win64 全内置免安装绿色版 · 双击 0 环境依赖即开`,
    `================================================================`,
    ``,
    `【极简 2 步上手】`,
    `1. 将本压缩包完整解压至任意不含特殊权限的目录（推荐 D:\\ 或 E:\\ 目录）。`,
    `2. 双击「HeyangPanLauncher.exe」或「一键启动禾杨云盘工坊.bat」即可零黑窗静默启动，自动打开浏览器工作台：`,
    `   http://127.0.0.1:43120`,
    `   （如需旧笔记本 24h 局域网挂机，双击「空闲笔记本启动.bat」）`,
    ``,
    `【本绿色版已硬内置全部运行时（无需单独安装任何环境）】`,
    `- Node.js 运行时 : runtime\\node\\node.exe (${bins.node.version})`,
    `- FFmpeg 视频合并: bin\\ffmpeg.exe (${bins.ffmpeg.version})`,
    `- FFprobe 媒体探测: bin\\ffprobe.exe (${bins.ffprobe.version})`,
    `- rclone 冷备组件 : bin\\rclone.exe (${bins.rclone.version})`,
    ``,
    `【数据安全与隐私说明】`,
    `- 首次启动后将在当前目录自动生成 data\\ 保存您的 SQLite 资料库与 AES-256-GCM 加密保险箱。`,
    `- 本绿色包出厂 0 个人数据、0 预置 Cookie/Token，所有网盘凭据仅保存在您本机加密存储。`,
    ``,
    `【开源协议与官方联系】`,
    `- License : MIT`,
    `- 出品方  : 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）`,
    `- 微信    : Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com`,
    `- GitHub  : https://github.com/Merziller/heyang-pan-workbench`,
    ``,
  ].join('\r\n')
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('Win64 全内置免安装绿色版打包脚本需在 Windows 环境执行')
  }

  const { opts, pkg } = parseArgs(process.argv.slice(2))

  process.stdout.write('[1/6] 执行源码仓 release-guard 安全门禁扫描...\n')
  const preGuard = runReleaseGuard({ rootDir: REPO_ROOT })
  if (!preGuard.ok) {
    process.stderr.write(`[FAIL] 源码仓安全门禁拦截 ${preGuard.findingCount} 项风险，已中止打包！\n`)
    for (const f of preGuard.findings) {
      process.stderr.write(`  - [${f.rule}] ${f.file}:${f.line} — ${f.message}\n`)
    }
    process.exit(1)
  }
  process.stdout.write(`  -> 通过 (${preGuard.scannedCount} 文件, 0 拦截)\n`)

  process.stdout.write('[2/6] 核实并验证 Win64 便携二进制组件...\n')
  const bins = await resolvePortableBinaries(opts)
  for (const [k, info] of Object.entries(bins)) {
    process.stdout.write(`  -> ${k.padEnd(8)}: ${info.version} (${info.sizeMb} MB) <- ${info.filePath}\n`)
  }

  process.stdout.write('[3/6] 组装干净暂存目录（仅白名单文件，0 data/ 0 密钥）...\n')
  const stageDir = path.join(opts.stageRoot, `stage_${Date.now().toString(36)}`)
  const bundleRoot = path.join(stageDir, `禾杨云盘工坊_v${opts.version}_Win64`)
  fs.rmSync(stageDir, { recursive: true, force: true })
  fs.mkdirSync(bundleRoot, { recursive: true })

  const whitelist = Array.isArray(pkg.files) ? pkg.files : []
  for (const item of whitelist) {
    const src = path.join(REPO_ROOT, item)
    if (!fs.existsSync(src)) continue
    const dest = path.join(bundleRoot, item)
    const stat = fs.statSync(src)
    if (stat.isDirectory()) {
      copyCleanTree(src, dest, REPO_ROOT)
    } else if (stat.isFile()) {
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(src, dest)
    }
  }
  // 确保 package.json 一定进入绿色包
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(bundleRoot, 'package.json'))

  // 硬内置便携运行时
  fs.mkdirSync(path.join(bundleRoot, 'runtime', 'node'), { recursive: true })
  fs.mkdirSync(path.join(bundleRoot, 'bin'), { recursive: true })
  fs.copyFileSync(bins.node.filePath, path.join(bundleRoot, 'runtime', 'node', 'node.exe'))
  fs.copyFileSync(bins.ffmpeg.filePath, path.join(bundleRoot, 'bin', 'ffmpeg.exe'))
  fs.copyFileSync(bins.ffprobe.filePath, path.join(bundleRoot, 'bin', 'ffprobe.exe'))
  fs.copyFileSync(bins.rclone.filePath, path.join(bundleRoot, 'bin', 'rclone.exe'))

  fs.writeFileSync(
    path.join(bundleRoot, '绿色免安装使用说明.txt'),
    buildQuickStartReadme(opts.version, bins),
    'utf8',
  )

  process.stdout.write('[4/6] 对暂存绿色包目录二次执行 release-guard 门禁校验...\n')
  const postGuard = runReleaseGuard({ rootDir: bundleRoot })
  if (!postGuard.ok) {
    process.stderr.write(`[FAIL] 暂存目录安全门禁拦截 ${postGuard.findingCount} 项风险！\n`)
    for (const f of postGuard.findings) {
      process.stderr.write(`  - [${f.rule}] ${f.file}:${f.line} — ${f.message}\n`)
    }
    fs.rmSync(stageDir, { recursive: true, force: true })
    process.exit(1)
  }
  // 额外硬断言：暂存包内绝不允许存在 data/ 或 .git/ 或 .env
  for (const forbidden of ['data', '.git', '.env', 'studio-video', 'studio-video-v2', 'studio-video-v3', 'release-media']) {
    if (fs.existsSync(path.join(bundleRoot, forbidden))) {
      throw new Error(`暂存包发现严禁目录/文件: ${forbidden}`)
    }
  }
  process.stdout.write(`  -> 二次门禁通过 (${postGuard.scannedCount} 文本文件, 0 拦截, 0 敏感残留)\n`)

  process.stdout.write(`[5/6] 正在压缩生成全内置绿色安装包 -> ${opts.out}\n`)
  createZipWindows(stageDir, opts.out)

  const zipStat = fs.statSync(opts.out)
  const zipHash = sha256File(opts.out)
  const shaPath = path.join(path.dirname(opts.out), 'SHA256SUMS.txt')
  const shaLine = `${zipHash}  ${path.basename(opts.out)}\n`
  fs.writeFileSync(shaPath, shaLine, 'utf8')

  process.stdout.write('[6/6] 清理暂存目录...\n')
  if (!opts.keepStage) {
    fs.rmSync(stageDir, { recursive: true, force: true })
  }

  const summary = {
    ok: true,
    version: opts.version,
    zipPath: opts.out,
    zipSizeBytes: zipStat.size,
    zipSizeMB: Number((zipStat.size / 1048576).toFixed(2)),
    sha256: zipHash,
    sha256File: shaPath,
    bundled: {
      node: bins.node.version,
      ffmpeg: bins.ffmpeg.version,
      ffprobe: bins.ffprobe.version,
      rclone: bins.rclone.version,
    },
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
}

main().catch((err) => {
  process.stderr.write(`[build-portable-green-zip] 打包失败: ${err?.stack || err}\n`)
  process.exit(1)
})
