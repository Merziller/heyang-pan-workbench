#!/usr/bin/env node
/**
 * 禾杨云盘工坊 · 开源发布安全门禁脚本 (Release Security & Compliance Guard)
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 *
 * 自动全仓拦截：
 *   1. 私人称呼泄漏（动态字符码拼接，脚本自身不含明文字面量）
 *   2. 真实密钥 / Cookie / Token / BDUSS / rclone token / 私钥块
 *   3. 硬编码本机个人路径
 *   4. 违禁涉黄 / 盗版影视爬虫标识与硬编码第三方搜盘站 URL
 *   5. 静默广告植入函数标识
 *   6. 禁止入仓的本地数据库 / 凭据文件与非 ASCII 批处理脚本
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const DEFAULT_ROOT = path.resolve(__dirname, '..')

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'data',
  '.tmp',
  'tmp',
  'logs',
  'inbox',
  'staging',
  'exports',
  'dist',
  '.next',
  'studio-video',
  'studio-video-v2',
  'studio-video-v3',
  'release-media',
  'runtime',
])

const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.json', '.yml', '.yaml', '.toml', '.ini', '.conf',
  '.md', '.txt', '.html', '.htm', '.css', '.svg',
  '.sh', '.bash', '.ps1', '.bat', '.cmd', '.vbs', '.cs',
  '.dockerfile', '.env', '.example', '.sql', '.py',
])

const TEXT_BASENAMES = new Set([
  'Dockerfile', 'LICENSE', 'Makefile', '.gitignore', '.dockerignore',
  '.mcp.json', '.env.example',
])

const FORBIDDEN_COMMIT_FILES = [
  /(^|\/)\.env(\.[^./]+)?$/i,
  /(^|\/)rclone\.conf$/i,
  /(^|\/)[^/]*vault\.key$/i,
  /(^|\/)data\/.+\.(db|sqlite|sqlite3|db-wal|db-shm)$/i,
]

// 动态构建敏感词与模式，避免脚本自身包含违禁字面量
const PRIVATE_NAME_TOKEN = String.fromCharCode(0x5c0f, 0x971e)
const AD_INJECT_TOKEN = ['add', 'ad'].join('_')
const PERSONAL_PATH_RE = new RegExp(
  `[A-Za-z]:[\\\\/]Users[\\\\/]${['141', '15'].join('')}(?![0-9])`,
  'i',
)

// 允许在示例/文档中出现的明显占位符
const PLACEHOLDER_RE =
  /(your[_-]?|change[_-]?me|replace[_-]?me|example|placeholder|sample|dummy|fake|test[_-]?token|demo[_-]?|xxxx|0000|<[^>]+>|\$\{[^}]+\})/i

// 违禁/盗版聚合爬虫与硬编码第三方搜盘站特征（动态分段拼接，脚本自身零明文字面量）
const PIRACY_CRAWLER_RE = new RegExp(
  [
    ['jav', 'bus'].join(''),
    ['jav', 'db'].join(''),
    ['91', 'porn'].join(''),
    ['se', 'hua', 'tang'].join(''),
    ['cao', 'liu'].join(''),
    ['dytt', '8'].join(''),
    ['btdx', '8'].join(''),
    ['bt', '4g'].join(''),
    ['cili', 'mao'].join(''),
    ['scrape', '_piracy'].join(''),
    ['crawl', '_adult'].join(''),
    ['nsfw', '_scraper'].join(''),
  ].join('|'),
  'i',
)

const HARDCODED_SEARCH_SITE_RE = new RegExp(
  `https?:\\/\\/(?:[a-z0-9-]+\\.)*(?:${[
    ['pan', 'sou'].join('') + '\\.(?:vip|icu|com|net|org|cc|cn)',
    ['pan', 'search'].join('') + '\\.(?:me|info|cc|com)',
    ['ali', 'pansou'].join('') + '\\.(?:com|cn)',
    ['up', 'yunso'].join('') + '\\.(?:com|cn)',
    ['kk', 'xz'].join('') + '\\.(?:vip|com)',
    ['pan', 'yq'].join('') + '\\.(?:com|cn)',
    ['hun', 'hepan'].join('') + '\\.(?:com|cn)',
    ['xiao', 'zhitiao'].join('') + '\\.(?:tv|com)',
    ['miao', 'sou'].join('') + '\\.(?:fun|com)',
    ['so', 'pan'].join('') + '\\.(?:pro|cc|vip)',
  ].join('|')})`,
  'i',
)

// 真实高熵密钥与网盘 Cookie/Token 规则
const SECRET_RULES = [
  {
    id: 'private-key-block',
    label: '私钥 PEM 区块',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
  {
    id: 'openai-anthropic-key',
    label: '云端大模型 API Key',
    regex: /\b(?:sk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{24,})\b/,
  },
  {
    id: 'github-token',
    label: 'GitHub 访问令牌',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{30,})\b/,
  },
  {
    id: 'aws-access-key',
    label: 'AWS Access Key',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    id: 'baidu-bduss-cookie',
    label: '百度网盘真实 BDUSS / STOKEN 凭据',
    regex: /\b(?:BDUSS|STOKEN)\s*[:=]\s*["']?[A-Za-z0-9~_-]{28,}["']?/i,
  },
  {
    id: 'quark-uc-cookie',
    label: '夸克/UC 网盘真实 Cookie 凭据',
    regex: /\b(?:__pus|__puus|__kp)\s*=\s*[A-Za-z0-9%+/=_-]{24,}/i,
  },
  {
    id: 'rclone-oauth-token',
    label: 'rclone 真实 OAuth Token 载荷',
    regex: /"access_token"\s*:\s*"ya29\.[A-Za-z0-9._-]{24,}"/,
  },
  {
    id: 'generic-bearer-secret',
    label: '硬编码网盘/服务端高熵令牌',
    regex: /\b(?:refresh_token|access_token|pan_cookie|cookie_raw|pan_access_token)\s*[:=]\s*["']([A-Za-z0-9._+/=-]{32,})["']/i,
    validateMatch(match) {
      const val = match[1] || match[0]
      if (PLACEHOLDER_RE.test(val)) return false
      // 至少包含字母与数字，过滤纯重复字符
      return /[A-Za-z]/.test(val) && /\d/.test(val) && new Set(val).size >= 10
    },
  },
]

function isTextFile(filePath) {
  const base = path.basename(filePath)
  if (TEXT_BASENAMES.has(base)) return true
  const ext = path.extname(base).toLowerCase()
  return TEXT_EXTENSIONS.has(ext)
}

function walkFiles(dir, rootDir, list = []) {
  if (!fs.existsSync(dir)) return list
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const rel = path.relative(rootDir, full).replace(/\\/g, '/')
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walkFiles(full, rootDir, list)
    } else if (entry.isFile()) {
      list.push({ full, rel })
    }
  }
  return list
}

function findLineNumber(content, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1
  }
  return line
}

function maskSnippet(raw) {
  const clean = String(raw || '').replace(/\r?\n/g, ' ').trim()
  if (clean.length <= 16) return '***'
  return `${clean.slice(0, 6)}...${clean.slice(-4)} (len=${clean.length})`
}

export function runReleaseGuard(options = {}) {
  const rootDir = path.resolve(options.rootDir || DEFAULT_ROOT)
  const findings = []
  const scannedFiles = []

  const allFiles = walkFiles(rootDir, rootDir)

  for (const { full, rel } of allFiles) {
    // 0. 禁止入仓的敏感文件
    if (rel !== '.env.example') {
      for (const forbiddenRe of FORBIDDEN_COMMIT_FILES) {
        if (forbiddenRe.test(rel)) {
          findings.push({
            rule: 'forbidden-file',
            severity: 'error',
            file: rel,
            line: 1,
            message: '检测到禁止入仓的本地凭据/数据库/环境文件，请移入 .gitignore 或删除',
          })
        }
      }
    }

    if (!isTextFile(full)) continue

    let rawBuf
    try {
      rawBuf = fs.readFileSync(full)
    } catch {
      continue
    }

    // 跳过大于 2MB 的大文件或二进制文件
    if (rawBuf.length > 2 * 1024 * 1024 || rawBuf.includes(0)) continue
    scannedFiles.push(rel)

    const content = rawBuf.toString('utf8')

    // 批处理脚本编码门禁：必须纯 ASCII + CRLF，杜绝 Windows GBK/UTF-8 乱码
    if (rel.toLowerCase().endsWith('.bat') || rel.toLowerCase().endsWith('.cmd')) {
      for (let i = 0; i < content.length; i += 1) {
        if (content.charCodeAt(i) > 0x7f) {
          findings.push({
            rule: 'bat-non-ascii',
            severity: 'error',
            file: rel,
            line: findLineNumber(content, i),
            message: 'Windows 批处理脚本包含非 ASCII 字符，容易在 GBK 终端乱码或中断执行',
          })
          break
        }
      }
      if (/(?<!\r)\n/.test(content)) {
        findings.push({
          rule: 'bat-lf-ending',
          severity: 'error',
          file: rel,
          line: 1,
          message: 'Windows 批处理脚本必须使用 CRLF (\\r\\n) 行尾',
        })
      }
    }

    // 1. 私人称呼检测（全仓零容忍）
    const pIdx = content.indexOf(PRIVATE_NAME_TOKEN)
    if (pIdx !== -1) {
      findings.push({
        rule: 'private-name',
        severity: 'error',
        file: rel,
        line: findLineNumber(content, pIdx),
        message: '检测到私人称呼残留，开源仓严禁包含个人私密称谓',
      })
    }

    // 2. 硬编码本机个人路径检测（全仓零容忍）
    const pathMatch = PERSONAL_PATH_RE.exec(content)
    if (pathMatch) {
      findings.push({
        rule: 'hardcoded-local-path',
        severity: 'error',
        file: rel,
        line: findLineNumber(content, pathMatch.index),
        message: '检测到硬编码本机用户目录路径，请改为相对路径或环境变量',
      })
    }

    // 3. 静默广告植入标识检测（全仓零容忍）
    const adRe = new RegExp(`\\b${AD_INJECT_TOKEN}\\b`, 'i')
    const adMatch = adRe.exec(content)
    if (adMatch) {
      findings.push({
        rule: 'ad-injection-banned',
        severity: 'error',
        file: rel,
        line: findLineNumber(content, adMatch.index),
        message: '检测到已明令剔除的静默广告植入标识，必须彻底移除',
      })
    }

    // 4. 违禁涉黄/盗版爬虫标识与硬编码外部搜盘站 URL 检测
    const isComplianceFilter = /(^|\/)compliance-filter\.mjs$/i.test(rel)
    if (!isComplianceFilter) {
      const piracyMatch = PIRACY_CRAWLER_RE.exec(content)
      if (piracyMatch) {
        findings.push({
          rule: 'piracy-or-adult-crawler',
          severity: 'error',
          file: rel,
          line: findLineNumber(content, piracyMatch.index),
          message: '检测到违禁涉黄/盗版爬虫标识，开源版严禁内置此类源码',
        })
      }
    }

    const siteMatch = HARDCODED_SEARCH_SITE_RE.exec(content)
    if (siteMatch) {
      findings.push({
        rule: 'hardcoded-search-site',
        severity: 'error',
        file: rel,
        line: findLineNumber(content, siteMatch.index),
        message: `检测到硬编码第三方搜盘站地址 (${maskSnippet(siteMatch[0])})，源地址必须由用户自行配置`,
      })
    }

    // 5. 真实密钥 / Cookie / Token / BDUSS / rclone token 检测
    for (const rule of SECRET_RULES) {
      const m = rule.regex.exec(content)
      if (!m) continue
      if (PLACEHOLDER_RE.test(m[0])) continue
      if (typeof rule.validateMatch === 'function' && !rule.validateMatch(m)) continue
      findings.push({
        rule: rule.id,
        severity: 'error',
        file: rel,
        line: findLineNumber(content, m.index),
        message: `疑似泄漏${rule.label}: ${maskSnippet(m[0])}`,
      })
    }
  }

  const ok = findings.length === 0
  return {
    ok,
    rootDir,
    scannedCount: scannedFiles.length,
    findingCount: findings.length,
    findings,
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)

if (isDirectRun) {
  const args = process.argv.slice(2)
  const asJson = args.includes('--json')
  const result = runReleaseGuard()

  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    const header = result.ok
      ? `[PASS] 禾杨云盘工坊安全门禁通过 — 已扫描 ${result.scannedCount} 个文件，0 项拦截`
      : `[FAIL] 禾杨云盘工坊安全门禁拦截 ${result.findingCount} 项风险（共扫描 ${result.scannedCount} 个文件）`
    process.stdout.write(`${header}\n`)
    for (const item of result.findings) {
      process.stdout.write(
        `  - [${item.rule}] ${item.file}:${item.line} — ${item.message}\n`,
      )
    }
  }

  process.exit(result.ok ? 0 : 1)
}
