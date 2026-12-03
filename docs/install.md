# 多宿主接入与四形态部署完整指南 — 禾杨云盘工坊 (`v1.0.0`)

> **出品方**：绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）  
> **联系方式**：微信 `Merziller` | QQ `1411574209` | 邮箱 `k26789228@gmail.com`  
> **官方仓库**：`https://github.com/Merziller/heyang-pan-workbench`（MIT License）

本指南覆盖 **7 大 AI 宿主平台**（DSH / Antigravity / Claude Code / Codex / Cursor / WorkBuddy / OpenClaw）与 **4 种运行形态**（本机日常 / 空闲笔记本 / 云服务器 / NAS）。

---

## 一、环境准备（零依赖秒启）

- **必选**：Node.js `>= 22.13.0`（内置 `node:sqlite` 与原生 `fetch`，**无需 `npm install`**）。
- **可选增强**：
  - `ffmpeg` / `ffprobe`（加入系统 `PATH` 即可解锁多集视频无损 `+faststart` 合并与兼容转码）；
  - `rclone`（加入系统 `PATH` 并配置 Google Drive remote 即可解锁大空间冷备）；
  - 本机免费 Magpie (`http://127.0.0.1:3425/v1`) 或任意 OpenAI 兼容模型（用于 AI Agent 驾驶舱）。

克隆并运行环境体检：
```bash
git clone https://github.com/Merziller/heyang-pan-workbench.git
cd heyang-pan-workbench
node ./bin/heyang-pan-cli.mjs doctor
```

---

## 二、多宿主接入配置（三壳全兼容）

### 1. DeepSeek Harness (DSH) — 左侧栏原生插件（壳 1）

通过 DSH 插件市场或命令行一键安装：
```bash
dsh plugin --profile desktop add github:Merziller/heyang-pan-workbench
```
安装完成后：
- 左侧插件栏自动出现「**禾杨云盘工坊**」图标，点击即可全屏无缝展开完整三皮肤工作台（同源 `/api/pan-workbench/ui/index.html?embed=dsh`，自动跟随 DSH 明暗主题）；
- 对话流内自动注册 12 个 Cordis 工具（搜盘、测活、换链、扫描、加工上传、资料库、号池、Agent 对话），并以精美卡片渲染结果。

### 2. Antigravity — SEP-1865 MCP Apps 原生侧边栏 & 全局视图（壳 2）

在 `~/.gemini/config/plugins/heyang-pan-workbench/` 创建插件目录，写入：

**`plugin.json`**：
```json
{
  "name": "heyang-pan-workbench",
  "description": "禾杨云盘工坊 · 多网盘聚合搜盘、洗白加工、8+1号池与AI Agent工作台"
}
```

**`mcp_config.json`**（请将路径替换为本仓库实际路径）：
```json
{
  "mcpServers": {
    "heyang-pan": {
      "command": "node",
      "args": ["/path/to/heyang-pan-workbench/bin/heyang-pan-mcp.mjs"],
      "env": {
        "PAN_HOST": "127.0.0.1",
        "PAN_PORT": "43120"
      }
    }
  }
}
```

接入后效果：
- Antigravity 侧边栏 `+` 菜单（`aux_pane`）与左侧全局导航（`global`）自动出现「**禾杨云盘工坊**」入口；
- 首次点击或对话调用 `open_workbench` 时，MCP Server 自动探测本机 `:43120`，未运行时静默无黑窗按需拉起；
- 支持「轻壳直控（走 `tools/call`）」与「完整三皮肤工坊」一键切换。

### 3. Claude Code（壳 3）

仓库内置 `.mcp.json` 与 `.claude-plugin/plugin.json`，直接打开目录即可识别，或全局注册：
```bash
claude mcp add heyang-pan-workbench -- node "/path/to/heyang-pan-workbench/bin/heyang-pan-mcp.mjs"
```

### 4. OpenAI Codex CLI（壳 3）

在 `~/.codex/config.toml` 中添加：
```toml
[mcp_servers.heyang_pan_workbench]
command = "node"
args = ["/path/to/heyang-pan-workbench/bin/heyang-pan-mcp.mjs"]
```
Codex 会自动读取仓库内的 `AGENTS.md` 与 `SKILL.md`。

### 5. Cursor / Windsurf / Cline / WorkBuddy（壳 3）

在对应客户端的 MCP 配置文件中添加：
```json
{
  "mcpServers": {
    "heyang-pan-workbench": {
      "command": "node",
      "args": ["/path/to/heyang-pan-workbench/bin/heyang-pan-mcp.mjs"]
    }
  }
}
```
如需以 Streamable HTTP 方式接入远程或隔离客户端，可运行：
```bash
node ./bin/heyang-pan-mcp.mjs --http --mcp-port 43121
# 端点：http://127.0.0.1:43121/mcp
```

### 6. OpenClaw / 通用 Agent Skill（壳 3）

将本仓库目录链接至技能目录（或直接引用 `SKILL.md`），并配置 Stdio MCP 或调用 CLI：
```bash
node ./bin/heyang-pan-cli.mjs search "Python 办公自动化"
node ./bin/heyang-pan-cli.mjs pool --json
```

---

## 三、四形态部署指南

### 形态 1：本机日常工作站（Windows 零黑窗 / macOS / Linux）

- **Windows**：直接双击根目录 **`一键启动禾杨云盘工坊.bat`**（自动委托 `start-workbench.vbs` 隐藏窗口拉起后台守护进程并自动打开浏览器 `http://127.0.0.1:43120`）。
- **macOS / Linux / 终端**：
  ```bash
  node ./bin/heyang-pan-cli.mjs studio --open
  # 停止后台服务：
  node ./bin/heyang-pan-cli.mjs stop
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

## 四、环境变量速查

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
