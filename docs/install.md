# 多宿主接入与四形态部署完整指南 — 禾杨云盘工坊 (`v1.2.0`)

> **出品方**：绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）  
> **联系方式**：微信 `Merziller` | QQ `1411574209` | 邮箱 `k26789228@gmail.com`  
> **官方仓库**：`https://github.com/Merziller/heyang-pan-workbench`（MIT License）

本指南覆盖 **8 大 AI 宿主平台**（DSH `>= 0.2.2-rc.5` / Antigravity / Claude Code & Claude Desktop / OpenAI Codex & ChatGPT / WorkBuddy / Cursor / OpenClaw）与 **4 种运行形态**（本机日常 / 空闲笔记本 / 云服务器 / NAS）。

> **一键生成精准配置**：克隆仓库后运行 `node ./bin/heyang-pan-cli.mjs setup <dsh|agy|claude|codex|chatgpt|workbuddy|all>`，即可自动输出带当前机器真实绝对路径的配置片段，避免路径转义出错。

---

## 一、环境准备（零依赖秒启）

- **必选**：Node.js `>= 22.13.0`（内置 `node:sqlite` 与原生 `fetch`，**无需 `npm install`**；若使用 Windows 全内置免安装绿色版则已硬内置 `runtime/node/node.exe`、`bin/ffmpeg.exe`、`bin/ffprobe.exe`、`bin/rclone.exe`，零环境双击即开）。
- **自动依赖自举（推荐小白一键补齐）**：
  - 运行 `npm run setup-deps`（或 `node ./scripts/bootstrap-deps.mjs --install`），自动探测并从官方可靠镜像源下载便携版 `ffmpeg` / `ffprobe` / `rclone` 解压至本地 `bin/` 目录并记录路径配置；
  - 也可仅运行 `node ./scripts/bootstrap-deps.mjs --check` 查看当前环境状态；
  - 本机免费 Magpie (`http://127.0.0.1:3425/v1`) 或任意 OpenAI 兼容模型（用于内置 38 工具严格锁模 AI Agent 驾驶舱，三预设分槽记忆，绝不静默漂移或偷切模型）。
- **v1.2.0 重点能力速览**：Win11 零黑窗原生 GUI 启动器 `HeyangPanLauncher.exe`、自有网盘跨盘转存 (`/api/files/cross-disk-transfer`)、通用 PanBot SPA (`/u/<uid>` & `/s/<code>`) 自动适配（默认 20s 探测超时）、6 大变现利器（迅雷右豹 4 字关键词防 0 计费硬拦 / 0 流量同盘自愈 / `>800MB` 高分成提示 / 8MB 流式 ZipCrypto 分卷防吞 / 违禁短剧与闲鱼双拦 / 9 大平台排版工坊）及 `scripts/dedupe-library.mjs` 幂等去重工具。

克隆并运行环境体检：
```bash
git clone https://github.com/Merziller/heyang-pan-workbench.git
cd heyang-pan-workbench
node ./bin/heyang-pan-cli.mjs doctor
```

---

## 二、多宿主接入配置（三壳全兼容）

### 1. DeepSeek Harness (DSH `>= 0.2.2-rc.5`) — 左侧栏原生插件（壳 1）

通过 DSH 插件市场或命令行一键安装：
```bash
dsh plugin --profile web add https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.2.0/heyang-pan-workbench-1.2.0.tgz
```
安装完成后：
- 左侧插件栏自动出现「**禾杨云盘工坊**」图标（基于 `package.json` `exports["./client"]` 加载 `hosts/dsh/client.js`，已补全全部 28/28 工具卡片与新增路由），点击即可全屏无缝展开完整三皮肤工作台（走 `ctx.webServer.register({ kind: 'prefix', path: '/api/pan-workbench' })` 并向下兼容 `connection.fetch`）；
- 对话流内自动注册 **28 个 Cordis 工具**（全部满足 `output: { schema, render }` 契约，含旗舰 `pan_auto_monetize_pipeline`），并以精美卡片渲染结果；
- 当安装在 `node_modules` 内时，SQLite 数据库与 AES-256-GCM 加密保险箱自动持久化至 `~/.heyang-pan-workbench/data`，升级插件不丢数据。

### 2. Antigravity (AGY) — SEP-1865 MCP Apps 原生插件（壳 2）

仓库根目录已内置标准 Antigravity 插件结构（`plugin.json`、`mcp_config.json`、`assets/icon.png`、`skills/heyang-pan-workbench/SKILL.md`），直接把仓库复制或软链接至 `~/.gemini/config/plugins/heyang-pan-workbench/` 即可自动热加载，无需手写配置！

若只做最小配置，也可在 `~/.gemini/config/plugins/heyang-pan-workbench/` 放入：
```json
{
  "mcpServers": {
    "heyang-pan-workbench": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/bin/heyang-pan-mcp.mjs"],
      "env": {
        "PAN_HOST": "127.0.0.1",
        "PAN_PORT": "43120",
        "PAN_DATA_DIR": "${PLUGIN_DATA}"
      }
    }
  }
}
```
接入后效果：
- Antigravity 侧边栏 `+` 菜单（`aux_pane`）与左侧全局导航（`global`）自动出现「**禾杨云盘工坊**」入口；
- 首次点击或对话调用 `open_workbench` 时，MCP Server 自动探测本机 `:43120`，未运行时静默无黑窗按需拉起；
- 支持「轻壳直控（走 `tools/call`）」与「完整三皮肤工坊」一键切换。

### 3. Claude Code & Claude Desktop（壳 3）

- **Claude Code（插件 / MCP 双模式）**：仓库内置 `.claude-plugin/plugin.json`（含 `assets/icon.png` 与 `skills/heyang-pan-workbench/`）及 `.mcp.json`（使用 `${CLAUDE_PLUGIN_ROOT}/bin/heyang-pan-mcp.mjs`，任意工作目录均可稳定启动）；也可一行命令全局注册：
  ```bash
  claude mcp add heyang-pan-workbench -- node "/path/to/heyang-pan-workbench/bin/heyang-pan-mcp.mjs"
  ```
- **Claude Desktop**：在 `claude_desktop_config.json` 中添加上述 `mcpServers` 配置即可启用 35 个严格 Schema 云盘工具（含 `auto_monetize_pipeline`）。

### 4. OpenAI Codex CLI & ChatGPT 客户端（壳 3）

- **Codex CLI / Codex App**：在 `~/.codex/config.toml` 中添加（所有工具均通过 OpenAI 严格 Function Calling JSON Schema 校验）：
  ```toml
  [mcp_servers.heyang_pan_workbench]
  command = "node"
  args = ["/path/to/heyang-pan-workbench/bin/heyang-pan-mcp.mjs"]

  [mcp_servers.heyang_pan_workbench.env]
  PAN_HOST = "127.0.0.1"
  PAN_PORT = "43120"
  ```
- **ChatGPT Desktop / Connectors（Streamable HTTP MCP）**：启动标准 Streamable HTTP 服务（支持 `POST/GET/DELETE /mcp`、`Mcp-Session-Id` 与 SSE 通道）：
  ```bash
  node ./bin/heyang-pan-mcp.mjs --http --mcp-port 43121
  # 本地端点：http://127.0.0.1:43121/mcp（远程接入请配合 Caddy/Nginx HTTPS 反代）
  ```

### 5. WorkBuddy / Cursor / Windsurf / Cline（壳 3）

- **WorkBuddy（`~/.workbuddy/mcp.json`）**：同时支持 Stdio 与 `streamableHttp` 两种接入方式：
  ```json
  {
    "mcpServers": {
      "heyang-pan-workbench": {
        "command": "node",
        "args": ["/path/to/heyang-pan-workbench/bin/heyang-pan-mcp.mjs"],
        "env": { "PAN_HOST": "127.0.0.1", "PAN_PORT": "43120" },
        "disabled": false
      }
    }
  }
  ```
  或使用 Streamable HTTP 模式：
  ```json
  {
    "mcpServers": {
      "heyang-pan-workbench": {
        "type": "streamableHttp",
        "url": "http://127.0.0.1:43121/mcp",
        "timeout": 30000,
        "disabled": false
      }
    }
  }
  ```

### 6. OpenClaw / 通用 Agent Skill（壳 3）

将本仓库目录链接至技能目录（或直接引用 `SKILL.md`），并配置 Stdio MCP 或调用 CLI：
```bash
node ./bin/heyang-pan-cli.mjs search "Python 办公自动化"
node ./bin/heyang-pan-cli.mjs pool --json
```

---

## 三、四形态部署指南

### 形态 1：本机日常工作站（Windows 11 原生零黑窗 / macOS / Linux）

- **Windows（推荐）**：直接双击根目录 **`HeyangPanLauncher.exe`** 或 **`一键启动禾杨云盘工坊.bat`**（原生 Win32 GUI 启动器调用 `CreateProcessW + DETACHED_PROCESS` 彻底消除 Win11 + Windows Terminal 黑窗与 `conhost.exe` 残留，就绪后自动打开 `http://127.0.0.1:43120`；同时保留 `start-workbench.vbs` 兜底）。
  - **自行编译验证 `HeyangPanLauncher.exe`**（源码 [`scripts/launcher.cs`](../scripts/launcher.cs)，无需 Visual Studio，直接调用 Windows 自带 `.NET Framework 4.x csc.exe`）：
    ```powershell
    powershell -ExecutionPolicy Bypass -File scripts\build-launcher.ps1
    ```
  - **随仓产物 SHA-256**：`7C08BDE224A2824B96F2F040A5FD0EBC8BFE107688B52E825AB74336B3852748`
- **macOS / Linux / 终端**：
  ```bash
  node ./bin/heyang-pan-cli.mjs studio --open
  # 停止后台服务：
  node ./bin/heyang-pan-cli.mjs stop
  # 资料库安全幂等去重与零体积回填（默认只读预览，确认后加 --apply）：
  node ./scripts/dedupe-library.mjs
  node ./scripts/dedupe-library.mjs --apply
  ```
- **安全特性**：仅绑定 `127.0.0.1:43120`，允许在本机解锁「四重私密隔离舱」。

### 形态 2：空闲旧笔记本 24h 挂机节点

- **Windows**：双击根目录 **`空闲笔记本启动.bat`**（可将快捷方式放入 `shell:startup` 开机自启，并设置电源计划「接通电源合盖不休眠」）。
- **命令行**：
  ```bash
  node ./scripts/start-spare-laptop.mjs --daemon --open
  ```
- **安全与便利特性**：
  - 监听 `0.0.0.0:43120`，启动时打印局域网 IPv4 地址，主力电脑或手机可直接访问；
  - 自动在 `data/spare-laptop.token` 生成并持久化强访问令牌；
  - 自动创建并接管 `./inbox` 热文件夹。

### 形态 3：云服务器 / VPS（Docker Compose 生产模式）

1. 在项目根目录或 `deploy/server/` 下准备 `.env`：
   ```env
   PAN_ACCESS_TOKEN=请替换为至少32位随机强口令
   PAN_PUBLISH_ADDR=127.0.0.1
   PORT=43120
   ```
2. 构建并启动（内置 `ffmpeg` 与 `rclone`）：
   ```bash
   docker compose -f deploy/server/docker-compose.yml up -d --build
   ```
3. 配合 Nginx / Caddy 配置 HTTPS 反向代理到 `127.0.0.1:43120`（注意为 `/api/events` SSE 关闭 `proxy_buffering`）。
4. **安全强制项**：未设置 `PAN_ACCESS_TOKEN` 时 Compose 拒绝启动；强制注入 `PAN_DISABLE_ISOLATION=1` 关闭本机私密隔离舱。

### 形态 4：群晖 Synology / 威联通 QNAP / 飞牛 fnOS NAS

1. 在 NAS 上准备目录，例如 `/volume1/docker/heyang-pan/inbox`（热文件夹）与 `/volume1/docker/heyang-pan/vault`（资料库与加密保险箱）。
2. 在群晖 Container Manager / 飞牛 Docker Compose 中导入 `deploy/nas/docker-compose.nas.yml`，配置环境变量：
   ```env
   PAN_ACCESS_TOKEN=请替换为强口令
   NAS_INBOX_DIR=/volume1/docker/heyang-pan/inbox
   NAS_VAULT_DIR=/volume1/docker/heyang-pan/vault
   PORT=43120
   ```
3. 启动后，把本地课件、PPT、软件或视频直接拖进 NAS 共享文件夹 `inbox`，工坊将自动清洗广告文件、归档/合并并同步分发至商业号池与 Google Drive 冷备。

---

## 四、环境变量速查（完整模板见根目录 `.env.example`）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | HTTP 服务监听地址 |
| `PORT` | `43120` | HTTP 服务监听端口 |
| `PAN_DATA_DIR` | `./data` | SQLite 主库与 AES-256-GCM 保险箱存储目录 |
| `PAN_WEB_DIR` | `./web` | 前端静态资源目录 |
| `PAN_DEPLOY_MODE` | `local` | 运行形态：`local` / `spare-laptop` / `server` / `nas` |
| `PAN_ACCESS_TOKEN` | 空（本机免密） | 访问令牌（支持 `Authorization: Bearer`、`X-Pan-Token`、`?token=`） |
| `PAN_HOT_FOLDER` | 空 | 本地热文件夹监听路径 |
| `PAN_DISABLE_ISOLATION` | `0` | 设为 `1` 时强制关闭本机私密隔离舱（`server` / `nas` 自动开启） |
| `PAN_MASTER_KEY` | 自动生成存盘 | 可选自定义 32 字节保险箱主密钥 |
