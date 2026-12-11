# 禾杨云盘工坊 · Heyang CloudDrive Studio

> **一套零第三方运行时依赖的纯原生 Node.js 多网盘资源聚合、洗白加工、8+1 号池自动换链与真 AI Agent 领航工作台。**  
> 一套内核同时原生适配 **DeepSeek Harness (DSH) 左侧栏工作台** · **Antigravity (SEP-1865 MCP Apps)** · **Claude Code / Codex / Cursor / WorkBuddy / OpenClaw** · **Windows 零黑窗本地应用 / 空闲笔记本 / 云服务器 / NAS 四形态部署**。

[![License: MIT](https://img.shields.io/badge/License-MIT-00E5FF.svg)](./LICENSE)
[![Node.js >=22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13%20ESM-10F29A.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Runtime%20Dependencies-0-FF8A2B.svg)](./package.json)
[![Version](https://img.shields.io/badge/Version-v1.2.0-00E5FF.svg)](https://github.com/Merziller/heyang-pan-workbench/releases/tag/v1.2.0)
[![V3 Video Demos](https://img.shields.io/badge/HD%20V3%20Video%20Tutorials-Release%20v1.1.1-7C5CFF.svg)](https://github.com/Merziller/heyang-pan-workbench/releases/tag/v1.1.1)
[![DSH Plugin](https://img.shields.io/badge/DSH%20Plugin-0.2.2--rc.5%2B-0EA5E9.svg)](./docs/awesome-dsh-plugin-entry.yml)

> **v1.2.0 重磅发布**：全面升级 **Win11 零黑窗原生启动器 (`HeyangPanLauncher.exe`)**、**自有网盘跨盘转存**、**AI Agent 严格用户锁模**、**通用 PanBot SPA (`/u/<uid>`) 自动适配**、**6 大变现利器 + 9 大平台排版工坊**、**DSH 28/28 工具卡片全覆盖** 与 **幂等去重脚本 (`scripts/dedupe-library.mjs`)** — 前往 [GitHub Release v1.2.0](https://github.com/Merziller/heyang-pan-workbench/releases/tag/v1.2.0) 下载最新版绿色包与 DSH 插件包！  
> **全功能实拍宣传片与 14 分钟零基础保姆级完整教程（V3 母带，托管于 Release v1.1.1）**：  
> [① 品牌宣传片 (`01-promo-trailer.mp4`)](https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.1.1/01-promo-trailer.mp4) · [② 八大能力全景介绍 (`02-feature-showcase.mp4`)](https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.1.1/02-feature-showcase.mp4) · [③ 零基础保姆级完整教程 (`03-complete-tutorial.mp4`)](https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.1.1/03-complete-tutorial.mp4) · [④ 三合一旗舰典藏版 (`00-all-in-one-showcase-tutorial.mp4`)](https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.1.1/00-all-in-one-showcase-tutorial.mp4) — [查看完整视频导航与下载](#v3-全功能实拍宣传片与保姆级教程)

![禾杨云盘工坊 · 轨道云港暗境主界面](./docs/screenshots/01-orbital-dark-discover.png)

---

## V3 全功能实拍宣传片与保姆级教程

全部 4 支 V3 视频均基于实机界面逐镜录制，配备 **1080p 30fps 真界面实拍 + 统一女声解说 + `-16.0 LUFS` 广电响度母带（0 异常静默）**，托管于 GitHub Release（不占源码仓库体积，可高速直下）：

| 编号 | 视频名称 | 文件名 | 规格与时长 | 适合人群 | 核心内容速览 | 直下入口 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **01** | **品牌旗舰宣传片** | `01-promo-trailer.mp4` | 1080p 30fps · 01:20 (39.0 MB) | 80 秒快速了解产品全貌 | 三皮肤动态画布 × AI Agent 38 工具联动、50GB 双模跨盘引擎、12 层递归全盘检索、05 云盘管理建链与全客户端生态速览 | [下载 / 观看](https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.1.1/01-promo-trailer.mp4) |
| **02** | **八大核心能力全景** | `02-feature-showcase.mp4` | 1080p 30fps · 06:54 (159.9 MB) | 评估架构与核心能力的用户 | 三皮肤实时切换、50GB 智能双模跨盘、7/7 网盘解耦与 12 层递归检索、五道并发锁循环腾空间、05 云盘建链改名与物理四重隔离舱 | [下载 / 观看](https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.1.1/02-feature-showcase.mp4) |
| **03** | **零基础保姆级完整教程** | `03-complete-tutorial.mp4` | 1080p 30fps · 14:07 (286.3 MB) | 零基础首次上手的新手用户 | 逐模块保姆级精讲：小白免依赖一键启动、7/7 网盘扫码登录、搜盘雷达与 3 跳资源站、本地洗白上传、05 云盘管理、06 六大设置抽屉、AI `auto_monetize_pipeline` 与多宿主接入 | [下载 / 观看](https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.1.1/03-complete-tutorial.mp4) |
| **04** | **三合一旗舰典藏版** | `00-all-in-one-showcase-tutorial.mp4` | 1080p 30fps · 22:45 (495.8 MB) | 一次看全或离线收藏的用户 | 附电影级章节片头卡，无损整合「品牌宣传片 + 八大能力全景 + 14 分钟保姆级完整教程」三大篇章 | [下载 / 观看](https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.1.1/00-all-in-one-showcase-tutorial.mp4) |

> 前往 **[GitHub Release v1.2.0](https://github.com/Merziller/heyang-pan-workbench/releases/tag/v1.2.0)** 下载 **Win64 全内置免安装绿色版 (`heyang-pan-workbench-v1.2.0-win64-portable-full.zip`，硬内置 Node + FFmpeg + FFprobe + rclone，双击 0 环境即开)**、`SHA256SUMS.txt` 及 DSH `0.2.2-rc.5+` 插件预构建包 (`heyang-pan-workbench-1.2.0.tgz`)。

---

## 界面全景与三皮肤动态画布预览

内置 **3 套动态画布世界观皮肤 × 暗境 / 明境 = 6 种视觉形态**，顶栏一键热切换，全站采用纯线性 SVG 图标与统一语义配色变量。

### 1. 三套世界观皮肤 × 明暗双境

| 暗境形态 (Dark) | 明境形态 (Light) |
| :---: | :---: |
| ![皮肤 A 轨道云港 · 暗境 · 全网搜盘换链](./docs/screenshots/01-orbital-dark-discover.png)<br>**皮肤 A《轨道云港 · Orbital Cloudport》暗境** — Tab 1 全网搜盘进货、商用合规拦截统计与免登录批量测活 | ![皮肤 A 轨道云港 · 明境 · 全网搜盘换链](./docs/screenshots/02-orbital-light-discover.png)<br>**皮肤 A《轨道云港 · Orbital Cloudport》明境** — 通道 1 零占盘云端转存换链与批量勾选操作 |
| ![皮肤 B 天工物流枢 · 暗境 · 上传加工与循环删源](./docs/screenshots/03-depot-dark-ingest-autodelete.png)<br>**皮肤 B《天工物流枢 · Kinetic Depot》暗境** — Tab 2 本地广告文件清洗、FFmpeg 多集无损合并、热文件夹接管与四道防误删静默期配置 | ![皮肤 B 天工物流枢 · 明境 · 多盘资料库与分发](./docs/screenshots/04-depot-light-library.png)<br>**皮肤 B《天工物流枢 · Kinetic Depot》明境** — Tab 3 SyncPan 风格多盘资料库、死链预警与 Google Drive 冷备覆盖看板 |
| ![皮肤 C 琉璃星图 · 暗境 · 8+1 号池矩阵](./docs/screenshots/05-prism-dark-pool-matrix.png)<br>**皮肤 C《琉璃星图 · Prism Atlas》暗境** — Tab 4 8+1+扩展网盘全景状态矩阵、总容量水位与 SWRR 熔断监测 | ![皮肤 C 琉璃星图 · 明境 · 号池与 AI 驾驶舱联动](./docs/screenshots/06-prism-light-pool.png)<br>**皮肤 C《琉璃星图 · Prism Atlas》明境** — 多网盘号池实时巡检联动右侧 AI 领航驾驶舱工具调用回执 |

### 2. 小白零门槛上手：本机扫码一键加网盘 & 6 步新手指南

| 本机扫码一键登录（免找 Cookie） | 6 步交互式新手使用指南 |
| :---: | :---: |
| ![本机扫码一键登录加网盘弹窗](./docs/screenshots/07-qr-browser-login-guide.png)<br>**小白友好 · 扫码一键加网盘** — 自动探测本机 Edge/Chrome，独立临时沙箱打开官方登录页扫码直取凭据（AES-256-GCM 加密入库后立刻销毁临时目录），附 7 大网盘 3 步图文与一键复制控制台指引 | ![6 步交互式新手使用指南](./docs/screenshots/08-beginner-interactive-guide.png)<br>**顶栏一键呼出 · 6 步全流程指南** — 覆盖接入搜索源、扫码加号池、双通道与删源铁律、资料库分发、AI 驾驶舱与多宿主接入，每张卡片均支持「立刻前往」一键直达 |

### 3. 真 AI Agent 领航驾驶舱 & 物理四重私密隔离舱

| AI 领航驾驶舱（全屏透明工具链） | 物理四重本机私密隔离舱 |
| :---: | :---: |
| ![AI 领航驾驶舱全屏工具调用时间线](./docs/screenshots/09-ai-agent-cockpit-timeline.png)<br>**真 AI Agent 领航驾驶舱** — 居中展开可滚轮/拖拽/箭头横滑快捷指令条，15 个真实工具全链条 SSE 实时呈现思考、参数、回执与结构化巡检报告，一键直达 AI 模型配置 | ![本机物理四重私密隔离舱](./docs/screenshots/10-local-private-vault.png)<br>**物理四重私密隔离舱（仅 `127.0.0.1`）** — 独立 SQLite 保险箱、手动解锁、代码级硬禁止生成任何分享链或流入商业库，支持个人 Google Drive 私密目录冷备 |

---

## 核心亮点与双通道架构

> **两条进货通道严格分离，绝不混淆**：
>
> | 通道 | 对应工作舱 | 适用场景 | 本机硬盘占用 | 核心安全机制 |
> | :--- | :--- | :--- | :--- | :--- |
> | **通道 1 · 云端秒级转存换链** | Tab 1 · 全网搜盘进货 | 从外部搜索源拿到分享链，经多账号池云端直接转存并换为自有推广链 | **零占用本地硬盘**（全程不经本机下载/上传） | 商用合规守门员 + 12+ 盘免登录测活 + SWRR 容量熔断 |
> | **通道 2 · 本地直传入库 & 循环腾空间** | Tab 2 · 本地上传与热文件夹 | 必须先下载到本地电脑再传网盘的课件/PPT/工具包/视频 | **支持传完校验自动删源释放磁盘（无限循环流水线）** | **四道防误删安全铁律**（默认关闭，绝不误删半成品或系统目录） |

### 通道 2「上传校验通过后自动删源（循环腾空间）」四道防误删铁律

针对小容量硬盘电脑或旧笔记本挂机场景，支持“边下载 → 热文件夹 / AI Agent 自动接管 → 洗白加工并上传网盘 → 校验成功自动删本地源腾空间”的循环流水线，内置**四道硬保护**：

1. **默认关闭**：`deleteLocalAfterUpload` 默认为 `false`，未显式开启绝不删除任何本地文件；
2. **防删半成品（静默稳定期）**：自动跳过 `.crdownload` / `.part` / `.tmp` / `.aria2` / `.downloading` / `.!qb` / `.td` / `.xltd` 等下载临时文件，且要求文件体积与 `mtimeMs` 连续稳定 `>= localStableSeconds`（默认 10 秒，可自由调节）；
3. **全目标上传回执 100% 校验门禁**：必须所有指定目标网盘都返回真实成功上传回执（`verified: true` 并拿到远端 `fileId`/路径，且上传期间本地文件未被修改），任一目标失败或取消均**硬拦截绝不删源**；
4. **系统目录保护锁与审计日志**：硬拒绝删除盘符根目录（如 `C:\` / `D:\` / `E:\`）、`Windows` / `Program Files` / `Users` 系统目录及工坊自身目录；每次删除均写入审计日志并累计统计释放字节数 `reclaimedBytesTotal`。

### 核心能力清单

1. **全品类多网盘资源聚合进货 & 商用合规守门员（通道 1 · 零占盘）**
   - 原生支持标准 Pan-Relay 流式 SSE 检索（`/api/search_stream?keyword=...`，同时兼容 `/api/v1/search`、`/api/search`、`/api/v1/search/stream`）、PanSou JSON、自定义 REST JSON、**通用 PanBot SPA 分享站 (`/u/<uid>` & `/s/<code>`，零硬编码域名，默认 20s 探测超时)** 与本地索引多源并发搜盘；
   - 默认启用商用合规过滤守门员与纯文本安全渲染，绝不内置涉黄/盗版爬虫，也不硬编码任何第三方搜盘站点地址。
2. **8+1+扩展网盘能力矩阵、小白扫码加号池与 SWRR 商业调度**
   - **6 大国内网盘纯 HTTP 直传/转存/换链/容量探测**：夸克网盘、百度网盘、UC 网盘、迅雷云盘、阿里云盘、中国移动云盘；
   - **本机扫码一键登录（免手动找 Cookie）**：仅限本机 `127.0.0.1` 环回调用（非本机或服务器/NAS 模式硬拦截 `403`），自动启动独立临时浏览器配置打开官方登录页，扫码完成后自动提取凭据 AES-256-GCM 加密入库、自动探活同步真实容量，并立刻关闭浏览器彻底销毁临时目录；同时提供 7 大网盘（含 Google Drive `rclone config`）3 步图文与一键复制控制台命令指引；
   - **大空间冷备**：通过 `rclone` 无缝对接 Google Drive 大空间冷备与校验（未安装时优雅降级提示）；
   - **12+ 网盘免登录批量测活**：覆盖上述 6 盘及 123 云盘、蓝奏云、天翼云盘、115、光鸭、悟空、PikPak 等；
   - **平滑加权轮询 (SWRR) + 严格容量熔断 + 临时转存目录自动回收**，支持 401/429 自动故障切换。
3. **本地全品类洗白加工流水线 & 热文件夹循环腾空间（通道 2）**
   - 自动识别课件、PPT、技术文档、软件工具包、多集视频与归档包；
   - 自动清洗常见广告垃圾文件（彻底摒弃并剔除静默插广告行为）；
   - 支持 ZIP 归档、PATH 自动探测 FFmpeg/FFprobe 多集无损 `+faststart` 合并或兼容转码、以及热文件夹（Hot Folder）自动监听与上传校验后删源腾空间。
4. **SyncPan 风格多盘资料库、6 大变现利器 & 9 大平台高定排版工坊**
   - 多盘链接聚合管理、别名检索、批量文本/CSV/JSON 导入、全库批量测活、死链一键补链与标准 `Archive Handoff Manifest v1` 推送；内置 **`scripts/dedupe-library.mjs`** 幂等安全去重与 `size_bytes=0` 回填工具（默认 `--dry-run` 只读预览，`--apply` 事务合并）；
   - **6 大变现利器**：① 迅雷发链前右豹 4 字关键词目录硬拦预检（`/api/pool/xunlei-preflight` 防 0 计费）；② 0 流量同盘自愈补链；③ `>800MB` 高分成会员收益提示；④ 8MB 流式 ZipCrypto 加密分卷防吞重打包（`/api/ingest/repackage`）；⑤ 违禁短剧与闲鱼站外引流/版权双重硬拦截；⑥ **9 大平台高定排版模板工坊**（QQ 群 / 百度贴吧 / 微博 / 知乎 / 腾讯频道 / B站 / 小红书 / 抖音 / 闲鱼，含小红书/B站/抖音/闲鱼防限流零裸链模式）。
5. **物理四重私密隔离舱（仅本机 `127.0.0.1` 可用）**
   - 独立 SQLite 数据库 `data/personal-vault.db`、仅限本机 loopback 访问（非本机或服务器/NAS 模式一律 403）、手动解锁、代码级硬禁止生成公开分享链与进入商业号池。
6. **真 AI Agent 领航驾驶舱（38 工具 · 严格用户锁模）+ 50GB 双模与自有网盘跨盘转存 + 12 层递归检索**
   - **50GB 智能双模跨盘 + 自有网盘跨盘转存**：除外部链接转存外，支持在 05 云盘管理中直接把已存自有网盘文件跨盘分发至其他号池网盘（`/api/files/cross-disk-transfer`）；默认 50GB 整包高速暂存 + 独立多盘全速队列，超过阈值或磁盘余量偏低自动无缝切换零落盘纯内存分片直传；
   - **7/7 在线解耦与 12 层全层级递归内层检索**：支持夸克/百度/UC/迅雷/阿里/移动/Google Drive 7 盘全盘深度模糊搜索、公开分享链全层目录树钻取，以及一键全库刷新内层索引并同步外部聚合站；
   - **严格用户锁模 AI Agent（38 工具）**：内置旗舰 **「一键全自动变现流水线 (`auto_monetize_pipeline`)」**，三预设分槽独立加密记忆（本机 Magpie / 禾杨云端 / BYOK），**强制只执行用户手动选定的模型，绝不静默漂移或偷切模型**，全链条 SSE 透明展示；
   - **Win11 零黑窗原生启动器 (`HeyangPanLauncher.exe`) & 自动依赖自举**：采用纯 C# (`scripts/launcher.cs`) 调用 Windows 内置 `.NET Framework 4.x csc.exe` 编译为 Win32 GUI 子系统（`PE Subsystem=2`），在 Win11 + Windows Terminal 默认终端环境下彻底做到 **0 黑窗、0 `conhost.exe`、0 `WindowsTerminal.exe`**；配合 `scripts/bootstrap-deps.mjs` 实现依赖零门槛自举。

---

## 三壳多宿主原生适配

| 宿主形态 | 接入壳层 | 交互体验 |
| :--- | :--- | :--- |
| **DeepSeek Harness (DSH)** | 壳 1：`index.js` + `cordis.patch.yml` + `hosts/dsh/*` | 左侧插件栏一键展开完整三皮肤工作台（同源 `/api/pan-workbench/ui/index.html?embed=dsh`）+ 对话流 **28 个原生渲染业务工具**（含 `pan_auto_monetize_pipeline`） |
| **Antigravity (SEP-1865)** | 壳 2：`hosts/mcp/server.mjs` + `hosts/mcp/app-shell.mjs` | 侧边栏 (`aux_pane`) 与全局导航 (`global`) 一键展开 `ui://heyang-pan/app.html` 交互面板 + **35 个严格 Schema MCP 工具**，自动按需静默拉起 `:43120` |
| **Claude Code / Codex / Cursor / WorkBuddy / OpenClaw** | 壳 3：`bin/heyang-pan-mcp.mjs` + `bin/heyang-pan-cli.mjs` + `.mcp.json` + `SKILL.md` + `AGENTS.md` | 标准 Stdio / Streamable HTTP MCP **35 工具** + CLI 全命令行 + `npm run setup-deps` 自动依赖自举，零配置自动探测或拉起本地服务 |

### DeepSeek Harness (DSH) 与五大智能体客户端一键安装

```bash
# 方式 1：安装 GitHub Release v1.2.0 预构建 tarball（完整兼容 DSH 0.2.2-rc.5+，28/28 工具卡片全覆盖）
dsh plugin --profile web add https://github.com/Merziller/heyang-pan-workbench/releases/download/v1.2.0/heyang-pan-workbench-1.2.0.tgz

# 方式 2：从 GitHub 仓库安装
dsh plugin --profile web add github:Merziller/heyang-pan-workbench

# 方式 3：五大 AI 客户端一键生成接入配置（Antigravity / Claude / Codex / ChatGPT / WorkBuddy / DSH）
node ./bin/heyang-pan-cli.mjs setup all

# 方式 4（可选）：一键自动下载便携版 FFmpeg / rclone 至本地 bin/ 目录（零第三方依赖）
npm run setup-deps
```

---

## 快速上手（30 秒零依赖启动）

### 方式 A：Windows 全内置免安装绿色版（强烈推荐小白 · 真正 0 环境双击即开！）
1. 从 [GitHub Release v1.2.0](https://github.com/Merziller/heyang-pan-workbench/releases/tag/v1.2.0) 下载 **`heyang-pan-workbench-v1.2.0-win64-portable-full.zip`**（已硬内置 `runtime/node/node.exe`、`bin/ffmpeg.exe`、`bin/ffprobe.exe`、`bin/rclone.exe` 与原生 Win32 GUI 零黑窗启动器 `HeyangPanLauncher.exe`）。
2. 解压至任意目录，**无需安装 Node.js、无需配 PATH、无需 `npm install`**，直接双击根目录 **`HeyangPanLauncher.exe`** 或 **`一键启动禾杨云盘工坊.bat`**（Win11 26H2+ 下零黑窗静默启动后台并自动打开浏览器 `http://127.0.0.1:43120`）。
3. **透明可验证构建（零外置 SDK）**：`HeyangPanLauncher.exe` 由开源代码 [`scripts/launcher.cs`](./scripts/launcher.cs) 通过 Windows 自带 `.NET Framework 4.x csc.exe` 编译生成，支持随时本地重编验证：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\build-launcher.ps1
   ```
   - 当前随仓产物 SHA-256：`7C08BDE224A2824B96F2F040A5FD0EBC8BFE107688B52E825AB74336B3852748`

### 方式 B：源码仓库 / 插件模式一键启动与自动依赖自举
```bash
# 1. 检测依赖环境（自动优先识别随包 runtime/node/ 与 bin/）
node ./scripts/bootstrap-deps.mjs --check

# 2. 若缺 FFmpeg 或 rclone，一键从官方源自动下载便携版至本地 bin/（也可跳过，不影响基础功能）
npm run setup-deps

# 3. 全项环境体检（Node / node:sqlite / FFmpeg / rclone / 服务 / Magpie）
node ./bin/heyang-pan-cli.mjs doctor

# 4. 后台静默启动工作台并自动打开浏览器
node ./bin/heyang-pan-cli.mjs studio --open

# 5. 查看 8+1 号池水位 / 清理临时转存区
node ./bin/heyang-pan-cli.mjs pool
node ./bin/heyang-pan-cli.mjs pool --cleanup

# 6. 启动标准 Stdio MCP（或 --http 启动 Streamable HTTP）
node ./bin/heyang-pan-cli.mjs mcp

# 7. 资料库安全幂等去重与零体积回填（默认 --dry-run 只读预览，确认后加 --apply 执行）
node ./scripts/dedupe-library.mjs
node ./scripts/dedupe-library.mjs --apply

# 8. 运行全仓安全发布门禁扫描（含 scripts/launcher.cs）
node ./scripts/release-guard.mjs
```

### 方式 C：四形态部署一览

| 形态 | 适用场景 | 启动方式 | 安全特性 |
| :--- | :--- | :--- | :--- |
| **1. 本机日常版** | 个人主力电脑日常使用 | 双击 `HeyangPanLauncher.exe` / `一键启动禾杨云盘工坊.bat` 或 `node scripts/start-local.mjs --daemon --open` | 仅监听 `127.0.0.1:43120`，Win11 零黑窗，开放本机扫码登录与四重私密隔离舱 |
| **2. 空闲笔记本 24h 节点** | 旧笔记本合盖挂机 / 局域网访问 | 双击 `空闲笔记本启动.bat` 或 `node scripts/start-spare-laptop.mjs --daemon --open` | 监听 `0.0.0.0:43120`，自动生成持久化局域网访问令牌与 `./inbox` 热文件夹 |
| **3. 云服务器 / VPS Docker** | 公网远程调度与团队号池 | `docker compose -f deploy/server/docker-compose.yml up -d --build` | 强制设置 `PAN_ACCESS_TOKEN`，自动设 `PAN_DISABLE_ISOLATION=1` 关闭私密隔离舱与本机扫码接口 |
| **4. 群晖 / 威联通 / 飞牛 NAS** | 家庭/工作室 NAS 热文件夹自动加工 | `docker compose -f deploy/nas/docker-compose.nas.yml up -d --build` | 挂载 `/data/inbox` 热文件夹与 `/data/vault` 加密保险箱卷，强制鉴权 |

> 详细的多宿主（DSH / Antigravity / Claude Code / Codex / Cursor / WorkBuddy / OpenClaw）安装步骤与 Docker 配置说明，请参阅 [多宿主安装与四形态部署指南 (`docs/install.md`)](./docs/install.md) 与 [API 契约文档 (`docs/API-CONTRACT.md`)](./docs/API-CONTRACT.md)。

---

## 安全与开源合规承诺

- **凭据保险箱**：所有网盘 Cookie / Refresh Token 均以本机随机生成的 AES-256-GCM 主密钥加密存储于 `data/`（已列入 `.gitignore`），API 返回与日志永久脱敏。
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
