---
name: heyang-pan-workbench
description: >-
  禾杨云盘工坊 (Heyang CloudDrive Studio · 禾杨智绘出品 · v1.2.0) — 全品类多网盘资源聚合搜盘（含通用 PanBot SPA /u/<uid> 自动适配）、50GB 双模与自有网盘跨盘转存、12 层全层级递归内层检索、免登录测活、8+1 多网盘（夸克/百度/UC/迅雷/阿里/移动 + Google Drive 官方 OAuth 2.0 / rclone 冷备 + 123/蓝奏测活）号池轮询换链、本地去广告清洗/8MB 流式 ZipCrypto 防吞分卷/FFmpeg 合并与热文件夹循环腾空间、SyncPan 多盘资料库与 6 大变现利器 + 9 大平台排版工坊、一键全自动变现流水线 (`auto_monetize_pipeline`)、AI Agent 严格用户锁模、Win11 零黑窗启动器 (`HeyangPanLauncher.exe`) 与三皮肤动态工作台（DSH Cordis 28/28 工具卡片 / Antigravity SEP-1865 MCP Apps 35 工具 / Claude Code / Codex / Cursor / WorkBuddy / OpenClaw）。当用户需要搜盘找资源、批量测活、智能跨盘转存换链、深度检索网盘目录、整理上传本地文件、资料库幂等去重、巡检号池或全自动变现分发时使用。
---

# 禾杨云盘工坊 · 通用多智能体 Skill (`v1.2.0`)

> **版权署名**：`Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）`  
> **联系方式**：微信 `Merziller` | QQ `1411574209` | 邮箱 `k26789228@gmail.com`

## 零门槛自动依赖自举（小白免配环境）

- 工坊本体零第三方 npm 运行时依赖，启动时自动优先识别随包内置的 `runtime/node/node.exe`、`bin/ffmpeg.exe`、`bin/ffprobe.exe`、`bin/rclone.exe`，Windows 11 下可通过原生 Win32 GUI 启动器 `HeyangPanLauncher.exe`（源码 `scripts/launcher.cs`，`powershell -ExecutionPolicy Bypass -File scripts\build-launcher.ps1` 编译）实现 0 黑窗启动。
- 在 GitHub 克隆或任意智能体插件目录下，如需多集视频合成（FFmpeg）或 rclone 兼容模式，可直接执行：
  - 检测环境：`node ./scripts/bootstrap-deps.mjs --check`（或 `node ./bin/heyang-pan-cli.mjs doctor`）
  - 一键补齐：`npm run setup-deps`（或 `node ./scripts/bootstrap-deps.mjs --install`），自动从官方可靠镜像下载便携版解压至本地 `bin/` 并保存路径配置。
- 未安装 `ffmpeg` 不影响搜盘/转存/建链；未安装 `rclone` 仍可直接使用工坊内置 Google Drive 官方 OAuth 2.0 REST API v3。

## 适用场景

当用户提出以下任一需求时，优先调用 `heyang-pan-workbench` 的 MCP 工具或 CLI：

1. **搜盘、钻取与测活**：多源并发搜盘（Pan-Relay SSE / PanSou / 通用 PanBot SPA `/u/<uid>` & `/s/<code>` 自动适配，默认 20s 探测超时 / 3 跳个人资源站 `custom_html` / Telegram 公开频道），12 层全层级递归内层目录钻取（`inspect_share_tree`）及 12+ 网盘批量免登录测活。
2. **50GB 智能双模 + 自有网盘跨盘转存 & 6 大变现利器**：`relay_to_pool` 与 05 云盘管理自有文件跨盘转存 (`/api/files/cross-disk-transfer`) 协同，支持默认 50GB 整包高速暂存与零落盘流式直传；内置 6 大变现利器（迅雷右豹 4 字关键词防 0 计费硬拦、0 流量同盘自愈、`>800MB` 高分成提示、8MB 流式 ZipCrypto 加密分卷防吞重打包、违禁短剧/闲鱼敏感词与版权双拦、9 大平台高定排版模板工坊）；旗舰工具 `auto_monetize_pipeline` 一键串联全流程。
3. **本地全品类加工与多盘上传**：扫描本地目录（课件/PPT/文档/工具包/多集视频），去广告清洗、ZIP/ZipCrypto 分卷重打包、FFmpeg 合并、品牌配套件（Brand Kit）附加及五道防误删并发锁循环腾空间。
4. **7/7 在线网盘管理与 SyncPan 资料库运维**：浏览/检索网盘历史目录（`list_cloud_files`）、一键建链入库（`share_cloud_files`）、自有网盘跨盘转存、批量改名（`batch_rename_cloud_files`）、统计体积（`get_folder_sizes`）、死链补链（`heal_library_item`）、安全幂等去重回填（`node scripts/dedupe-library.mjs [--apply]`）与外部站点推送（`push_to_external_site`）。
5. **严格用户锁模 AI Agent & 可视化交互工作台**：AI Agent 三预设分槽独立记忆，强制锁死用户所选模型绝不静默漂移；支持在 Antigravity 侧边栏/全局视图、DSH 左侧栏或系统浏览器中打开完整三皮肤工作台（轨道云港 / 天工物流枢 / 琉璃星图）。

## 双通道进货区分（调用前先辨别路径）

1. **通道 1 · 云端转存 & 智能双模跨盘换链**：
   - 资源已有外部网盘分享链时，使用 `search_resources` → `check_links` → `inspect_share_tree`（可选精准选文件）→ `relay_to_pool`（或一步到位 `auto_monetize_pipeline`），可通过 `get_bridge_policy` / `update_bridge_policy` 在 50GB 高速暂存与零落盘纯内存流式之间灵活配置。
2. **通道 2 · 本地直传入库 & 五道防误删并发锁循环腾空间**：
   - 资源需本地加工或热文件夹接管时，使用 `scan_local_folder` → `ingest_local_upload` 或 `watch_and_cycle_folder`（配合 `set_local_cleanup_policy`）。
   - **五道防误删安全门禁**：① `deleteLocalAfterUpload` 默认 `false`；② 跳过下载临时后缀并等 `stableSeconds`（默认 10s）稳定期；③ 全目标网盘上传 100% `verified: true` 且文件未变更；④ 硬拒绝删除盘符根/系统目录/工坊自身目录；⑤ 任务并发锁防止删掉其他进行中任务的源文件。

## 核心 MCP 工具全集（35 工具，入参全容错，自动拉起 `:43120` 守护进程）

| 分类 | 工具名 | 用途说明 |
| :--- | :--- | :--- |
| **旗舰一键** | `auto_monetize_pipeline` | **一键全自动变现流水线**：串联搜盘→测活→跨盘转存→入库→多平台文案→可选推送外部聚合站 |
| **工作台** | `open_workbench` | 打开可视化三皮肤工作台（Antigravity `aux_pane` / `global`）并获取健康总览 |
| **通道 1 搜盘** | `search_resources`, `check_links`, `inspect_share_tree`, `manage_sources` | 多源合规搜盘、12+ 盘免登录测活、分享链 12 层目录树钻取与高亮、增删查搜盘源 |
| **通道 1 跨盘** | `relay_to_pool`, `get_bridge_policy`, `update_bridge_policy` | 同盘秒转 + 50GB 双模/零落盘跨盘同步、读写跨盘缓存策略与阈值 |
| **通道 2 本地** | `scan_local_folder`, `ingest_local_upload`, `set_local_cleanup_policy`, `watch_and_cycle_folder` | 本地全品类扫描、去广告/ZIP/FFmpeg 合并上传、删源策略与热文件夹循环腾空间 |
| **05 云盘管理** | `list_cloud_files`, `share_cloud_files`, `batch_rename_cloud_files`, `get_folder_sizes` | 在线浏览 7 大网盘目录、历史文件一键建链入库、批量改名（支持拼音首字母）、目录体积统计 |
| **03 资料库与推广** | `list_library`, `update_library_item`, `export_library`, `heal_library_item`, `check_library_health`, `render_platform_promo` | 多盘资料库查改导出、全库测活、0 流量同盘自愈与跨盘补链、9 大自媒体平台爆款排版文案渲染（含抖音/闲鱼合规拦截） |
| **外部推送与品牌** | `list_push_targets`, `push_to_external_site`, `configure_brand_kit`, `batch_attach_brand_kit` | 推送资料库至自有聚合搜盘站/Webhook、管理可控品牌配套件（默认关闭） |
| **04 号池与系统** | `pool_overview`, `probe_pool_accounts`, `cleanup_temp_space`, `list_tasks`, `retry_failed_task`, `send_test_notification`, `export_backup_summary` | 号池全景与探活、临时区回收、任务进度查询与失败增量补跑、多渠道通知测试、加密备份总览 |
| **AI 领航** | `agent_chat` | 委托内置 38 工具真 AI Agent 领航驾驶舱自主编排多步任务 |

## 合规与安全铁律（Agent 必须严格遵守）

- **严禁擅自开启自动删除本地源文件**：`deleteLocalAfterUpload` 必须保持默认 `false`，**仅当用户明确要求**时才可传 `true`，并确认非系统目录。
- **严禁绕过物理四重私密隔离舱**：本机私密隔离舱（`personal-vault.db`）仅供本地界面手动解锁使用，严禁外发或转为公开分享链。
- **严禁抓取涉黄/盗版资源**：触发合规守门员拦截时如实告知用户，绝不尝试绕过。
- **严禁索要或回显明文 Cookie/Token**：引导用户在网页端经 AES-256-GCM 加密保险箱安全录入或扫码登录。
