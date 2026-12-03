# AGENTS.md — 禾杨云盘工坊 (`heyang-pan-workbench`) 协作与开发约束

> **Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）**  
> **微信**: `Merziller` | **QQ**: `1411574209` | **邮箱**: `k26789228@gmail.com`

本文件供 **Codex / Claude Code / Antigravity / Cursor / WorkBuddy / OpenClaw / DSH** 等智能体在阅读、调用或二次开发本仓库时遵循。

## 1. 架构分层

- `server/`：纯原生 Node.js ESM (`>=22.13`) 零第三方依赖后端内核（`node:sqlite`、6 国内网盘纯 HTTP 协议 + Google Drive `rclone` 冷备、SWRR 商业号池、本地去广告/ZIP/FFmpeg 加工、SyncPan 资料库、四重私密隔离舱、真 AI Agent 运行时、双前缀 `/api/*` & `/api/pan-workbench/*` HTTP/SSE 服务）。
- `web/`：零构建原生 ES Modules + CSS 前端，内置 3 套世界观动态画布皮肤（`orbital` / `depot` / `prism`）× 明暗双境，自动识别 `window.__HEYANG_PAN_API_BASE__` 与 `?embed=dsh|mcp`。
- `hosts/dsh/` + `index.js` + `cordis.patch.yml`：壳 1 — DSH Cordis 原生左侧栏插件（路由注册、`webui` 前端模块、对话流工具与 `tool.call.toolview` 卡片）。
- `hosts/mcp/` + `bin/heyang-pan-mcp.mjs` + `bin/heyang-pan-cli.mjs`：壳 2（Antigravity SEP-1865 MCP Apps，资源 `ui://heyang-pan/app.html`）+ 壳 3（通用 Stdio / Streamable HTTP MCP + CLI）。
- `deploy/` + `scripts/` + `*.bat` / `start-workbench.vbs`：4 形态部署（本机零黑窗 / 空闲笔记本 24h 节点 / 云服务器 Docker / NAS Docker）与开源发布门禁 `scripts/release-guard.mjs`。

## 2. 调用本工具时的首选方式

1. 优先通过已挂载的 MCP Server (`heyang-pan-workbench`) 调用工具，无需手动起服务（MCP Server 会自动探测并静默按需拉起 `:43120` 守护进程）。
2. 在无 MCP 环境下，直接使用 `node ./bin/heyang-pan-cli.mjs <studio|doctor|search|pool|guard>`。
3. 如需在 Antigravity 中向用户展示可视化面板，调用 `open_workbench({})` 即可在侧边栏 (`aux_pane`) 或全局入口 (`global`) 打开 `ui://heyang-pan/app.html`。

## 3. 工程与开源合规红线

1. **零第三方运行时 npm 依赖**：保持 `server/`、`hosts/`、`bin/`、`scripts/` 与 `web/` 全部基于 Node.js 22.13+ 与浏览器原生能力。
2. **禁止硬编码敏感信息与本机路径**：禁止写入真实 Cookie/Token/BDUSS/rclone token、私人称呼、或任何开发者本机绝对路径；所有运行时数据与加密保险箱主密钥只落在 `.gitignore` 忽略的 `data/` 目录。
3. **禁止涉黄/盗版爬虫与静默广告植入**：绝不新增任何盗版影视/涉黄爬取模块，绝不硬编码第三方搜盘站 URL，绝不在转存或上传中静默塞入推广广告文件。
4. **Windows 批处理脚本铁律**：所有 `.bat` / `.cmd` 文件必须严格保持纯 ASCII 字符与 CRLF (`\r\n`) 行尾，防止在中文 Windows GBK 终端乱码中断。
5. **修改后必跑验证**：
   ```bash
   node ./scripts/release-guard.mjs
   node --test tests/backend.test.mjs
   node ./bin/heyang-pan-cli.mjs doctor
   ```
