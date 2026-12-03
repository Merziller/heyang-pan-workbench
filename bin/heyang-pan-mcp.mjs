#!/usr/bin/env node
/**
 * 禾杨云盘工坊 · 通用 MCP 服务可执行入口 (`heyang-pan-mcp`)
 * 兼容 Antigravity (SEP-1865 MCP Apps) / Claude Code / Codex / Cursor / WorkBuddy / OpenClaw
 *
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 */

import { startMcpHttpServer, startMcpStdioServer } from '../hosts/mcp/server.mjs'

const args = process.argv.slice(2)

if (args.includes('--http')) {
  let port = Number(process.env.MCP_HTTP_PORT || 43121)
  let host = process.env.MCP_HTTP_HOST || '127.0.0.1'
  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === '--mcp-port' || args[i] === '--port') && args[i + 1]) {
      port = Number(args[++i]) || port
    } else if (args[i] === '--host' && args[i + 1]) {
      host = args[++i]
    }
  }
  startMcpHttpServer({ host, port })
} else {
  startMcpStdioServer()
}
