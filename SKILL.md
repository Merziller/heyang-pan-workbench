---
name: heyang-pan-workbench
description: >-
  禾杨云盘工坊 (Heyang CloudDrive Studio · 禾杨智绘出品) — 全品类多网盘资源聚合搜盘、免登录测活、8+1 多网盘（夸克/百度/UC/迅雷/阿里/移动 + Google Drive rclone 冷备 + 123/蓝奏测活）号池轮询换链、本地文件去广告清洗/ZIP/FFmpeg 合并与热文件夹上传、SyncPan 多盘资料库与死链补链、以及可视化三皮肤动态工作台（DSH Cordis / Antigravity SEP-1865 MCP Apps / Claude Code / Codex / Cursor / WorkBuddy / OpenClaw）。当用户需要搜盘找资源、批量测活网盘链接、转存换链、整理上传本地课件/PPT/软件/视频、巡检多网盘号池空间或生成多盘推广文案时使用。
---

# 禾杨云盘工坊 · 通用多智能体 Skill

> **版权署名**：`Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）`  
> **联系方式**：微信 `Merziller` | QQ `1411574209` | 邮箱 `k26789228@gmail.com`

## 适用场景

当用户提出以下任一需求时，优先调用 `heyang-pan-workbench` 的 MCP 工具或 CLI：

1. **搜盘与测活**：按关键词搜索已配置的合规聚合源（Pan-Relay / PanSou / 自定义 JSON），或批量免登录检测夸克/百度/UC/迅雷/阿里/移动/123/蓝奏链接存活状态。
2. **商业号池转存换链**：把外部合规资源链接一键转存到商业推广号池生成自有分享链，可选顺手冷备到 Google Drive。
3. **本地全品类加工与多盘上传**：扫描本地目录（课件/PPT/文档/工具包/多集视频），自动清洗垃圾广告文件、打包 ZIP 或 FFmpeg 合并多集视频，分发上传至多个网盘。
4. **SyncPan 资料库运维**：检索资料库、批量测活巡检、对失效链接一键补链、一键生成多盘推广文案。
5. **号池水位与空间清理**：巡检 8+1 网盘账号容量液位、清理临时转存区防止容量熔断。
6. **可视化交互工作台**：在 Antigravity 侧边栏/全局视图、DSH 左侧栏或系统浏览器中打开完整三皮肤工作台（轨道云港 / 天工物流枢 / 琉璃星图）。

## 双通道进货区分（调用前先辨别路径）

1. **通道 1 · 云端秒级转存换链（零占用本地硬盘）**：
   - 当资源已有外部网盘分享链接时，使用 `search_resources` → `check_links` → `relay_to_pool`，直接在云端由商业号池完成转存并生成推广链，**绝不下载到本地硬盘**。
2. **通道 2 · 本地直传入库 & 校验后自动删源循环腾空间**：
   - 当资源需要先下载到本地电脑再传网盘时，使用 `scan_local_folder` → `ingest_local_upload` 或 `watch_and_cycle_folder`（配合 `set_local_cleanup_policy` 开关与查询释放空间），实现“边下 → 边洗白上传 → 全部目标网盘校验成功后删源释放硬盘”的循环流水线。
   - **四道防误删安全门禁**：① `deleteLocalAfterUpload` 默认 `false`；② 自动忽略 `.crdownload`/`.part`/`.tmp`/`.aria2`/`.downloading`/`.!qb`/`.td`/`.xltd` 临时后缀并等待 `stableSeconds`（默认 10s）静默稳定期；③ 全部目标网盘上传回执 100% `verified: true` 且上传期间本地文件未改动才删源，任一失败硬拦截；④ 硬拒绝删除盘符根目录、系统目录及工坊自身目录。

## 核心 MCP 工具清单（16 工具，入参全容错，自动拉起 `:43120` 守护进程）

| 工具名 | 通道 | 用途 | 关键参数（均可选） |
| :--- | :--- | :--- | :--- |
| `open_workbench` | 通用 | 打开可视化工作台（Antigravity `aux_pane` / `global` 入口）并获取健康总览 | `tab`, `skin`, `openBrowser` |
| `search_resources` | 通道 1 | 多源并发搜盘 + 商用合规过滤（零占盘） | `query`, `category`, `provider`, `limit` |
| `check_links` | 通道 1 | 12+ 网盘批量免登录测活 | `links` 或 `url` |
| `relay_to_pool` | 通道 1 | 商业号池云端直转存换链（零占盘，可选冷备 Google Drive） | `items` 或 `shareUrl` + `title`, `targetProviders`, `coldBackupGoogle` |
| `scan_local_folder` | 通道 2 | 扫描本地目录全品类分布、垃圾广告文件与多集视频 | `dirPath` |
| `ingest_local_upload` | 通道 2 | 去广告清洗 + ZIP/FFmpeg 加工 + 多盘上传（可选校验后删源） | `dirPath`, `title`, `cleanAds`, `packZip`, `mergeVideos`, `targetProviders`, `deleteLocalAfterUpload`, `stableSeconds`, `cleanupEmptyDirs` |
| `set_local_cleanup_policy` | 通道 2 | 开关/查询「传完校验自动删源腾空间」策略与累计释放空间 | `deleteLocalAfterUpload`, `stableSeconds`, `autoCleanupEmptyDirs` |
| `watch_and_cycle_folder` | 通道 2 | 一键开启/关闭热文件夹「边下边传边删腾空间」循环流水线 | `enabled`, `dirPath`, `deleteLocalAfterUpload`, `stableSeconds`, `cleanupEmptyDirs`, `targetProviders` |
| `list_library` | 资料库 | 查询 SyncPan 多盘资料库 | `query`, `category`, `status` |
| `export_library` | 资料库 | 导出资料库或生成多网盘推广文案 | `ids`, `format` (`promo`/`markdown`/`csv`/`json`) |
| `heal_library_item` | 资料库 | 对失效资料条目的死链一键补链 | `id`, `targetProviders` |
| `check_library_health` | 资料库 | 资料库全量链接批量测活巡检 | 无 |
| `pool_overview` | 号池 | 查看 8+1 网盘能力矩阵与账号池容量水位 | 无 |
| `cleanup_temp_space` | 号池 | 清理商业号池过期临时转存目录释放空间 | `provider` |
| `share_cloud_files` | 云盘管理 | 为网盘里已有历史文件/自行转存目录一键生成分享链并自动收录资料库 | `accountId`, `items`, `mode`, `title`, `passcode`, `autoIndex`, `autoPush` |
| `agent_chat` | 领航 | 委托内置真 AI Agent 自动串联复杂云盘编排任务 | `message`, `sessionId` |
| `list_tasks` | 任务 | 查看加工/上传/转存任务队列与实时进度 | `status` |

## 推荐标准操作流

1. **首次使用或遇连接异常**：先运行 `node ./bin/heyang-pan-cli.mjs doctor` 或调用 `open_workbench({})` 确认 `:43120` 守护在线。
2. **通道 1（零占盘云端进货闭环）**：`search_resources` → `check_links` → 筛选存活项后调用 `relay_to_pool` → `export_library({ format: "promo" })`。
3. **通道 2（本地上传 & 循环腾空间闭环）**：`scan_local_folder` 确认品类与待清洗垃圾文件 → 按用户意愿配置 `deleteLocalAfterUpload` 与 `stableSeconds` → `ingest_local_upload` 或 `watch_and_cycle_folder` → `set_local_cleanup_policy({})` 查看累计已释放空间。
4. **日常巡检闭环**：`pool_overview` + `check_library_health` → 发现空间紧张调 `cleanup_temp_space`，发现死链调 `heal_library_item`。

## 合规与安全铁律（Agent 必须严格遵守）

- **严禁擅自开启自动删除本地源文件**：`deleteLocalAfterUpload` 必须保持默认 `false`，**仅当用户明确要求**“上传完自动删除本地文件/循环腾空间”时才可传 `true`，并向用户确认目标目录非系统目录。
- **严禁绕过四重私密隔离舱**：本机私密隔离舱（`personal-vault.db`）仅供用户在本地界面手动管理，Agent 严禁尝试将其内容转为公开分享链、写入商业号池或推送至外部系统。
- **严禁抓取涉黄/盗版资源**：若搜索词触发合规过滤，如实告知用户已被合规守门员拦截，切勿尝试绕过。
- **严禁索要或打印明文 Cookie/Token**：引导用户在工作台网页端（通过 AES-256-GCM 加密保险箱）安全录入凭据，不要在对话日志中明文回显敏感凭据。
