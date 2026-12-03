# 禾杨云盘工坊 · Heyang CloudDrive Studio

> **一套零第三方运行时依赖的纯原生 Node.js 多网盘资源聚合、洗白加工、8+1 号池自动换链与真 AI Agent 领航工作台。**  
> 一套内核同时原生适配 **DeepSeek Harness (DSH) 左侧栏工作台** · **Antigravity (SEP-1865 MCP Apps)** · **Claude Code / Codex / Cursor / WorkBuddy / OpenClaw** · **Windows 零黑窗本地应用 / 空闲笔记本 / 云服务器 / NAS 四形态部署**。

[![License: MIT](https://img.shields.io/badge/License-MIT-00E5FF.svg)](./LICENSE)
[![Node.js >=22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13%20ESM-10F29A.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Runtime%20Dependencies-0-FF8A2B.svg)](./package.json)

---

## 核心亮点与双通道架构

> **两条进货通道严格分离，绝不混淆**：
>
> | 通道 | 对应工作舱 | 适用场景 | 本机硬盘占用 | 核心安全机制 |
> | :--- | :--- | :--- | :--- | :--- |
> | **通道 1 · 云端秒级转存换链** | Tab 1 · 全网搜盘进货 | 从外部搜索源拿到分享链，经多账号池云端直接转存并换为自有推广链 | **零占用本地硬盘**（全程不经本机下载/上传） | 商用合规守门员 + 12+ 盘免登录测活 + SWRR 容量熔断 |
> | **通道 2 · 本地直传入库 & 循环腾空间** | Tab 2 · 本地上传与热文件夹 | 必须先下载到本地电脑再传网盘的课件/PPT/工具包/视频 | **支持传完校验自动删源释放磁盘（无限循环流水线）** | **四道防误删安全铁律**（默认关闭，绝不误删半成品或系统目录） |

### 通道 2「上传校验通过后自动删源（循环腾空间）」四道防误删铁律

针对小容量硬盘电脑或旧笔记本挂机场景，支持“边下载 → 热文件夹/AI Agent 自动接管 → 洗白加工并上传网盘 → 校验成功自动删本地源腾空间”的循环流水线，内置**四道硬保护**：

1. **默认关闭**：`deleteLocalAfterUpload` 默认为 `false`，未显式开启绝不删除任何本地文件；
2. **防删半成品（静默稳定期）**：自动跳过 `.crdownload` / `.part` / `.tmp` / `.aria2` / `.downloading` / `.!qb` / `.td` / `.xltd` 等下载临时文件，且要求文件体积与 `mtimeMs` 连续稳定 `>= localStableSeconds`（默认 10 秒，可自由调节）；
3. **全目标上传回执 100% 校验门禁**：必须所有指定目标网盘都返回真实成功上传回执（`verified: true` 并拿到远端 `fileId`/路径，且上传期间本地文件未被修改），任一目标失败或取消均**硬拦截绝不删源**；
4. **系统目录保护锁与审计日志**：硬拒绝删除盘符根目录（如 `C:\` / `D:\` / `E:\`）、`Windows` / `Program Files` / `Users` 系统目录及工坊自身目录；每次删除均写入审计日志并累计统计释放字节数 `reclaimedBytesTotal`。

### 核心能力清单

1. **全品类多网盘资源聚合进货 & 商用合规守门员（通道 1 · 零占盘）**
   - 支持用户自行配置 Pan-Relay（`/api/v1/search` & `/api/v1/search/stream`）、PanSou JSON、自定义 REST JSON、本地索引等多源并发聚合搜盘；
   - 默认启用商用合规过滤守门员，绝不内置涉黄/盗版爬虫，也不硬编码任何第三方搜盘站点地址。
2. **8+1+扩展网盘能力矩阵与 SWRR 商业号池**
   - **6 大国内网盘纯 HTTP 直传/转存/换链/容量探测**：夸克网盘、百度网盘、UC 网盘、迅雷云盘、阿里云盘、中国移动云盘；
   - **大空间冷备**：通过 `rclone` 无缝对接 Google Drive 大空间冷备与校验（未安装时优雅降级提示）；
   - **12+ 网盘免登录批量测活**：覆盖上述 6 盘及 123 云盘、蓝奏云、天翼云盘、115 等；
   - **平滑加权轮询 (SWRR) + 严格容量熔断 + 临时转存目录自动回收**，支持 401/429 自动故障切换。
3. **本地全品类洗白加工流水线 & 热文件夹循环腾空间（通道 2）**
   - 自动识别课件、PPT、技术文档、软件工具包、多集视频与归档包；
   - 自动清洗常见广告垃圾文件（彻底摒弃并剔除静默插广告行为）；
   - 支持 ZIP 归档、PATH 自动探测 FFmpeg/FFprobe 多集无损 `+faststart` 合并或兼容转码、以及热文件夹（Hot Folder）自动监听与上传校验后删源腾空间。
4. **SyncPan 风格多盘资料库 & 推广分发**
   - 多盘链接聚合管理、别名检索、批量文本/CSV/JSON 导入、全库批量测活、死链一键补链、多盘推广文案一键生成，以及可选标准 `Archive Handoff Manifest v1` 推送。
5. **物理四重私密隔离舱（仅本机 127.0.0.1 可用）**
   - 独立 SQLite 数据库 `data/personal-vault.db`、仅限本机 loopback 访问（非本机或服务器/NAS 模式一律 403）、手动解锁、代码级硬禁止生成公开分享链与进入商业号池。
6. **真 AI Agent 领航驾驶舱 + 3 套动态画布世界观皮肤 × 明暗双境**
   - 默认直连本机免费 Magpie (`http://127.0.0.1:3425/v1`)，亦支持 `https://api.heyangai.com/v1` 及任意 OpenAI 兼容 BYOK 模型，12+ 真实工具全链条 SSE 透明展示；
   - **皮肤 A《轨道云港 · Orbital Cloudport》**、**皮肤 B《天工物流枢 · Kinetic Depot》**、**皮肤 C《琉璃星图 · Prism Atlas》** × 暗境/明境 6 种视觉形态一键热切换。

---

## 三壳多宿主原生适配

| 宿主形态 | 接入壳层 | 交互体验 |
| :--- | :--- | :--- |
| **DeepSeek Harness (DSH)** | 壳 1：`index.js` + `cordis.patch.yml` + `hosts/dsh/*` | 左侧插件栏一键展开完整三皮肤工作台（同源 `/api/pan-workbench/ui/index.html?embed=dsh`）+ 对话流 12 工具精美卡片 |
| **Antigravity (SEP-1865)** | 壳 2：`hosts/mcp/server.mjs` + `hosts/mcp/app-shell.mjs` | 侧边栏 (`aux_pane`) 与全局导航 (`global`) 一键展开 `ui://heyang-pan/app.html` 交互面板，自动按需静默拉起 `:43120` |
| **Claude Code / Codex / Cursor / WorkBuddy / OpenClaw** | 壳 3：`bin/heyang-pan-mcp.mjs` + `bin/heyang-pan-cli.mjs` + `.mcp.json` + `SKILL.md` + `AGENTS.md` | 标准 Stdio / Streamable HTTP MCP 14 工具 + CLI 全命令行，零配置自动探测或拉起本地服务 |

---

## 快速上手（30 秒启动）

### 方式 A：Windows 零黑窗一键启动（本机日常版）
1. 确认已安装 **Node.js >= 22.13**（无需 `npm install`，零第三方运行时依赖）。
2. 双击根目录 **`一键启动禾杨云盘工坊.bat`**（自动通过 `start-workbench.vbs` 零黑窗静默后台启动并打开默认浏览器 `http://127.0.0.1:43120`）。

### 方式 B：命令行启动与体检
```bash
# 全项环境体检（Node / node:sqlite / FFmpeg / rclone / 服务 / Magpie）
node ./bin/heyang-pan-cli.mjs doctor

# 后台静默启动工作台并自动打开浏览器
node ./bin/heyang-pan-cli.mjs studio --open

# 查看 8+1 号池水位 / 清理临时转存区
node ./bin/heyang-pan-cli.mjs pool
node ./bin/heyang-pan-cli.mjs pool --cleanup

# 启动标准 Stdio MCP（或 --http 启动 Streamable HTTP）
node ./bin/heyang-pan-cli.mjs mcp

# 运行全仓安全发布门禁扫描
node ./scripts/release-guard.mjs
```

### 方式 C：四形态部署一览

| 形态 | 适用场景 | 启动方式 | 安全特性 |
| :--- | :--- | :--- | :--- |
| **1. 本机日常版** | 个人主力电脑日常使用 | 双击 `一键启动禾杨云盘工坊.bat` 或 `node scripts/start-local.mjs --daemon --open` | 仅监听 `127.0.0.1:43120`，开放本机四重私密隔离舱 |
| **2. 空闲笔记本 24h 节点** | 旧笔记本合盖挂机 / 局域网访问 | 双击 `空闲笔记本启动.bat` 或 `node scripts/start-spare-laptop.mjs --daemon --open` | 监听 `0.0.0.0:43120`，自动生成持久化局域网访问令牌与 `./inbox` 热文件夹 |
| **3. 云服务器 / VPS Docker** | 公网远程调度与团队号池 | `docker compose -f deploy/server/docker-compose.yml up -d --build` | 强制设置 `PAN_ACCESS_TOKEN`，自动设 `PAN_DISABLE_ISOLATION=1` 关闭私密隔离舱 |
| **4. 群晖 / 威联通 / 飞牛 NAS** | 家庭/工作室 NAS 热文件夹自动加工 | `docker compose -f deploy/nas/docker-compose.nas.yml up -d --build` | 挂载 `/data/inbox` 热文件夹与 `/data/vault` 加密保险箱卷，强制鉴权 |

> 详细的多宿主（DSH / Antigravity / Claude Code / Codex / Cursor / WorkBuddy / OpenClaw）安装步骤与 Docker 配置说明，请参阅 [多宿主安装与四形态部署指南 (`docs/install.md`)](./docs/install.md)。

---

## 安全与开源合规承诺

- **凭据保险箱**：所有网盘 Cookie / Refresh Token 均以本机随机生成的 AES-256-GCM 主密钥加密存储于 `data/`（已列入 `.gitignore`），API 返回永久脱敏。
- **纯净无广告、无违规爬虫**：参考 `ucmao/pan-relay` (MIT) 优秀调度与协议架构思路以纯原生 Node.js 洁净室重写，彻底剔除任何静默塞广告行为，严禁内置涉黄/盗版影视抓取爬虫。详阅 [NOTICE.md](./NOTICE.md)。
- **自动化发布门禁**：每次提交或发版前运行 `node scripts/release-guard.mjs`（或 `npm run guard`），自动拦截敏感密钥、本机硬编码路径、违规站点引用与非 ASCII 批处理脚本。

---

## 版权与联系

- **开源协议**：[MIT License](./LICENSE)
- **版权声明**：`Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）`
- **作者与技术支持**：
  - 微信：`Merziller`
  - QQ：`1411574209`
  - 邮箱：`k26789228@gmail.com`
  - 项目仓库：`https://github.com/Merziller/heyang-pan-workbench`
