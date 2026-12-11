# 禾杨云盘工坊（Heyang CloudDrive Studio）后端 API 与模块契约

> Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）  
> 微信：`Merziller` | QQ：`1411574209` | 邮箱：`k26789228@gmail.com`

---

## 1. 运行基础与双前缀路由规范

- **运行时**：纯原生 Node.js ESM (`>=22.13`)，零第三方 npm 运行时依赖（使用 `node:sqlite`, `node:http`, `node:crypto`, `node:fs`, `node:zlib`, `node:child_process`, `fetch`）。
- **默认地址**：`http://127.0.0.1:43120`
- **双前缀等价挂载**：全部 REST 与 SSE 接口同时挂载在：
  - `/api/*`（独立桌面/浏览器/MCP 直连）
  - `/api/pan-workbench/*`（DSH Cordis 同源透传）
- **静态资源托管**：
  - `/` 托管 `web/`
  - `/api/pan-workbench/ui/*` 托管 `web/`，并自动向 `index.html` 注入 `window.__HEYANG_PAN_API_BASE__="/api/pan-workbench"` 以便 DSH iframe 无缝嵌入。
- **可选访问鉴权**：当设置环境变量 `PAN_ACCESS_TOKEN` 时，除 `GET /api/health` 与静态前端资源外，所有 API/SSE 校验 `Authorization: Bearer <token>`、`X-Pan-Token: <token>` 或查询参数 `?token=` / `?access_token=`。

### 环境变量一览

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `PAN_PORT` | `43120` | HTTP/SSE 监听端口 |
| `HOST` / `PAN_HOST` | `127.0.0.1` | HTTP 监听主机 |
| `PAN_DATA_DIR` | `./data` | 主数据库、隔离库与 AES 主密钥目录 |
| `PAN_WEB_DIR` | `./web` | 前端静态文件目录 |
| `PAN_ACCESS_TOKEN` | `""` | 服务器/NAS 部署访问令牌 |
| `PAN_DEPLOY_MODE` | `local` | 部署形态：`local \| spare-laptop \| server \| nas` |
| `PAN_HOT_FOLDER` | `""` | 初始热文件夹路径 |
| `PAN_DISABLE_ISOLATION` | `""` | 设为 `1`/`true` 强制禁用私密隔离舱 |
| `PAN_MASTER_KEY` | 自动生成 | 可选自定义 AES-256-GCM 主密钥（不设则自动持久化至 `${PAN_DATA_DIR}/.master.key`） |
| `FFMPEG_BIN` / `FFPROBE_BIN` / `RCLONE_BIN` | PATH 自动探测 | 可选自定义二进制路径，绝不硬编码个人目录 |

### Node / DSH 导出签名 (`server/http-server.mjs`)

- `createPanWorkbenchRuntime(options)`：创建完整运行时上下文（`db`, `vault`, `pool`, `searchGateway`, `library`, `isolationVault`, `tasks`, `hotFolder`, `agent`, `eventBus`, `close`）。
- `createPanWorkbenchServer(options)`：创建原生 `http.Server` 实例，提供 `listen()`, `close()`, `handleRequest`, `handleFetch`。
- `handlePanWorkbenchRequest(req, resOrOpts, maybeOpts)`：双态兼容处理器：
  - 传入 Web `Request`（无 Node `res`）返回 `Promise<Response>`（含 SSE `ReadableStream`），直接适配 DSH `ctx.connection.fetch`；
  - 传入 Node `(IncomingMessage, ServerResponse)` 直接处理写入。
- `handlePanWorkbenchFetch(request, opts)`：标准 Web Fetch `Request -> Promise<Response>`。

---

## 2. REST API 端点全表

以下路径均同时支持 `/api/...` 与 `/api/pan-workbench/...`。

### 2.1 系统与偏好

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 返回服务健康状态、`deployMode`、`isLoopback`、`isolation`、`tools (ffmpeg/ffprobe/rclone)`、`hotFolder`、`stats` |
| `GET` | `/api/preferences` | 获取全部脱敏偏好设置（含 `skin`, `theme`, `deployMode`, `deleteLocalAfterUpload`, `localStableSeconds`, `autoCleanupEmptyDirs`, `reclaimedBytesTotal` [只读], `crossDiskMaxBytes` [默认 20GB], `hotFolder`, `opc`, `complianceFilter`, `agent`, `relay`） |
| `PUT` | `/api/preferences` | 更新偏好（`skin: orbital\|depot\|prism`，`theme: dark\|light`，`crossDiskMaxBytes` 最小 64MB，`deleteLocalAfterUpload` 默认 `false`；忽略外部对只读计数 `reclaimedBytesTotal` 的修改；`opc.token` 自动走 AES-256-GCM 加密） |
| `GET` | `/api/events` | SSE 事件流：首帧 `hello`，实时推送 `topology.pulse`（含跨盘桥接 `fromProvider/toProvider/stage/speedBps` 与 AI Agent `source:'agent', agentActive, toolName, stage:1..5, provider, providers, label, bytesPerSec`）、`task.update`（含 `localDeleted`, `reclaimedBytes`）、`agent.event`、`hotfolder.detected`、`pool.quota`、`library.update`、`isolation.update` |
| `GET` | `/api/deploy/profiles` | 获取 4 形态部署档案（本机 / 空闲笔记本 / 服务器 Docker / NAS Docker）与当前激活态 |
| `POST` | `/api/demo/seed` | 显式写入带 `isDemo: true` 标记的示例资料库数据（开机默认保持干净） |
| `POST` | `/api/demo/clear` | 一键清空全部 `isDemo: true` 示例数据 |

### 2.2 通道 1 · 智能双轨跨盘进货（同盘 0 流量秒转 + 异构跨盘流式桥接）

> **轨道 A（同盘秒转）**：源链接网盘与勾选目标网盘一致时，走云端零流量秒转存换链。  
> **轨道 B（跨盘流式桥接）**：源网盘与目标网盘不同时，先通过源盘账号转存到 `/HeyangPan_Bridge_Tmp/<jobId>/`，校验 `待桥接总大小 <= min(本机剩余空间 * 50%, preferences.crossDiskMaxBytes 默认 20GB)` 防爆盘熔断后，流式下载到 `data/tmp-bridge/<jobId>/` 并推送到全部异构目标网盘（夸克/百度/UC/迅雷/阿里/移动/Google Drive `rclone`）创建真实分享链；无论成功或失败都在 `finally` 物理清空本地临时中转目录与源盘临时区，保证零残留。同一资源产出的全部网盘分享链与 Google Drive 冷备自动聚合写入同一条 `library_items` + 多条 `library_links`。

| 方法 | 路径 | 请求体 / 参数 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/sources` | — | 列出用户配置的全部搜索源（绝不内置第三方搜盘站） |
| `POST` | `/api/sources` | `{ name, type, baseUrl, apiKey?, headers?, mapping?, priority?, timeoutMs? }` | 新增源：`pan_relay \| pansou_json \| custom_json \| local_manifest`（`pan_relay` 协议原生兼容 `/api/search_stream?keyword=` SSE 实时流、`/api/v1/search` / `/api/search` JSON 与净化 HTML 回退） |
| `PATCH` | `/api/sources/:id` | 部分更新字段 | 修改搜索源 |
| `DELETE` | `/api/sources/:id` | — | 删除搜索源 |
| `POST` | `/api/sources/:id/test` | `{ keyword? }` | 真实探测搜索源连通性与延迟（`pan_relay` 源强制校验 `/api/search_stream?keyword=test` 或标准 JSON 搜索端点，绝不以首页 HTML 200 误报成功） |
| `POST` | `/api/discover/search` | `{ query, category?, providers?, sourceIds?, checkLinks?, limit? }` | 多源并发聚合搜索 + 商用合规过滤（返回 `filteredOutCount`、`filteredReasons`、`totalMatched`）+ 纯文本标题去 HTML 标签 + 规范化去重与网盘优先排序 + 可选测活；每条记录含 `title`、`provider`、`shareUrl`、`passcode`/`passCode`、`sizeText`、`updatedAt` |
| `POST` | `/api/discover/check-links` | `{ links: [{ url, passcode? }] }` | 13 网盘免登录批量测活（反假绿灯：429/5xx/超时一律 `unknown`） |
| `POST` | `/api/discover/relay` | 单条 `{ shareUrl, passcode?, title?, targetProviders?, coldBackupGoogle?, saveToLibrary? }` 或批量 `{ items, targetProviders?, coldBackupGoogle?, crossDiskBridge?, async? }` | 智能双轨同步：同盘走云端 0 流量秒转，异构盘走 `CrossDiskBridgeEngine` 流式跨盘桥接，聚合产出多盘链接入同一条资料库记录 |

### 2.3 通道 2 · 本地直传入库、加工与循环腾空间（四道防误删门禁）

> 支持「上传校验通过后自动删除本地源文件」循环腾空间模式，严格落实四道铁律：① 默认关闭（`deleteLocalAfterUpload: false`）；② 忽略 `.crdownload/.part/.tmp/.aria2/.downloading/.!qb/.td/.xltd` 下载中半成品并校验静默稳定期 `stableSeconds`；③ 必须全部指定目标网盘均返回 `verified: true` 与远端 `fileId`/路径回执且上传期间本地文件未变动，任一目标失败或取消均硬拦截绝不删源；④ 系统目录保护锁硬拒绝盘符根目录、`Windows`/`Program Files`/`Users` 及工坊自身目录。每次成功删源写入 `audit_logs` 并经 SSE `task.update` 推送 `localDeleted: true, reclaimedBytes`。

| 方法 | 路径 | 请求体 / 参数 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/ingest/space-stats` | `?path=`（可选） | 返回当前热文件夹/本地磁盘真实总容量、剩余可用字节、使用率、累计释放字节 `reclaimedBytesTotal` 与删源策略态 |
| `POST` | `/api/ingest/scan-local` | `{ path, extraAdPatterns? }` | 扫描本地目录/文件，识别全品类分布、待清洗广告文件与多集视频分组，附带 FFmpeg 探测态 |
| `POST` | `/api/ingest/clean-ads` | `{ path, files?, mode?: 'quarantine'\|'delete' }` | 清洗本地广告/引流垃圾文件（默认移至 `.heyang_trash`） |
| `POST` | `/api/ingest/merge-video` | `{ files: string[], outputPath?, mode?: 'copy'\|'transcode' }` | FFmpeg 无损 `+faststart` 合并或兼容转码多集视频 |
| `POST` | `/api/ingest/upload` | `{ path, title?, targetProviders, cleanAds?, packZip?, mergeVideos?, mergeMode?, deleteLocalAfterUpload?, stableSeconds?, cleanupEmptyDirs?, saveToLibrary? }` | 创建异步本地加工 + 原生 ZIP + 多盘直传/Google 冷备任务（支持四道门禁安全删源，返回 `202` 与 `task`） |
| `POST` | `/api/ingest/hotfolder/toggle` | `{ enabled?, dir?, pollIntervalSec?, deleteLocalAfterUpload?, stableSeconds?, cleanupEmptyDirs?, autoUpload?, targetProviders?, scanExisting? }` | 启停热文件夹监听与“边下边传边删腾空间”循环接管模式 |

### 2.4 任务队列

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/tasks` | 查询持久化任务列表（支持 `?status=&limit=`） |
| `GET` | `/api/tasks/:id` | 查询单个任务详情 |
| `POST` | `/api/tasks/:id/pause` | 暂停任务 |
| `POST` | `/api/tasks/:id/resume` | 恢复任务 |
| `POST` | `/api/tasks/:id/retry` | 重试任务 |
| `POST` | `/api/tasks/:id/cancel` | 取消任务 |

### 2.5 SyncPan 多盘资料库与分发

| 方法 | 路径 | 请求体 / 参数 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/library` | `?q=&category=&provider=&health=&limit=` | 别名/标签/关键词/分类/网盘/健康态检索 |
| `POST` | `/api/library` | `{ title, aliases?, category?, tags?, summary?, links? }` | 新增资料条目 |
| `GET` | `/api/library/:id` | — | 获取资料详情 |
| `PATCH` | `/api/library/:id` | 部分字段 / `links` / `addLinks` | 更新资料 |
| `DELETE` | `/api/library/:id` | — | 删除资料 |
| `POST` | `/api/library/import` | `{ format?: 'auto'\|'text'\|'csv'\|'json', content, defaultCategory? }` | 批量文本链接自动提取、CSV 或 JSON 导入 |
| `POST` | `/api/library/export` | `{ format?: 'json'\|'syncpan'\|'csv'\|'markdown'\|'promo', ids? }` | 多格式导出（兼容 `promo` 纯文本多盘推广文案导出） |
| `POST` | `/api/library/check-all` | `{ itemIds?, concurrency? }` | 一键批量测活全库链接并更新死链状态 |
| `POST` | `/api/library/promo-copy` | `{ itemIds?, style?: 'clean'\|'wechat'\|'community', footer? }` | 一键生成多盘推广文案 |
| `POST` | `/api/library/:id/heal` | `{ targetProviders?, autoCheck? }` | 死链真实测活与自动补链（优先级：本地原件直传 → 同盘存活链秒转 → 异构存活链跨盘流式桥接恢复并落库） |
| `POST` | `/api/library/:id/handoff-opc` | `{ push?: boolean }` | 生成并可选推送 OPC `Archive Handoff Manifest v1`（仅商业公开库） |

### 2.6 8+1+扩展网盘号池管理

| 方法 | 路径 | 请求体 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/pool/overview` | — | 8+1+扩展网盘全景能力矩阵、配额汇总与 Google Drive `rclone` 环境态 |
| `GET` | `/api/pool/accounts` | `?provider=` | 列出号池账号（凭据永远脱敏，仅返回 `hasCredential` 与 `credentialHint`） |
| `POST` | `/api/pool/accounts` | `{ provider, name, credential, role?, tier?, weight?, minFreeBytes?, tempDir?, tempTtlHours? }` | 添加账号（AES-256-GCM 加密存储） |
| `PATCH` | `/api/pool/accounts/:id` | 部分更新 / `resetCircuit: true` | 更新账号配置或凭据 |
| `DELETE` | `/api/pool/accounts/:id` | — | 删除账号 |
| `POST` | `/api/pool/accounts/:id/probe` | — | 实时探活鉴权与配额 |
| `POST` | `/api/pool/probe-all` | `{ provider? }` | 批量探活全部或指定网盘已配置凭据的号池账号 |
| `POST` | `/api/pool/cleanup-temp` | `{ accountId?, provider?, forceAll? }` | 按 TTL 清理临时转存区释放空间 |
| `GET` | `/api/pool/login-guides` | — | 返回 7 大网盘（夸克/百度/UC/迅雷/阿里/移动/Google Drive）官方登录页 URL、关键凭证字段说明、小白 3 步图文指引、一键控制台复制脚本，以及本机浏览器探测态 `browserLoginAvailable`（双前缀 `/api/pan-workbench/pool/login-guides` 等价） |
| `POST` | `/api/pool/browser-login/start` | `{ provider, label?, name?, accountId?, role?, tier?, weight?, minFreeBytes? }` | **仅限本机 `127.0.0.1` loopback 可用（非本机或服务器模式返回 `403`）**：Windows 下通过 PowerShell `Start-Process -WindowStyle Normal` 强弹前台可见桌面 Edge/Chrome 窗并 Win32 `SetForegroundWindow` 置顶，打开官方登录页；后台轮询 CDP 自动提取完整 `HttpOnly` Cookie/Token 加密入库、探活并清理 |
| `GET` | `/api/pool/browser-login/status` | `?sessionId=`（可选） | **仅限本机 loopback（非本机 `403`）**：查询当前或指定扫码登录会话的脱敏进度状态（含 `windowHandle`/`windowVisible`/`qrAvailable`），绝不返回任何明文 Cookie/Token |
| `POST` | `/api/pool/browser-login/focus` | `{ sessionId? }` | **仅限本机 loopback（非本机 `403`）**：通过 Win32 `ShowWindow` + `SetForegroundWindow` 将桌面临时登录浏览器窗口再次恢复并置顶到前台 |
| `GET` | `/api/pool/browser-login/qr` | `?sessionId=&refresh=1&raw=1` | **仅限本机 loopback（非本机 `403`）**：双保险第二道防线——通过本机 CDP `Page.captureScreenshot` 智能定位并裁剪官方登录二维码返回 `{ ok, dataUrl, pageUrl, strategy, width, height, updatedAt }`（传 `?raw=1` 直接返回 `image/png` 二进制流） |
| `POST` | `/api/pool/browser-login/extract` | `{ sessionId? }` | **仅限本机 loopback（非本机 `403`）**：用户点击「我已登录，立即读取」触发强制读取；若拿到有效凭据则立刻加密入库、自动探活并关闭清理临时浏览器，若尚未登录完成则保持窗口开启并提示重试 |
| `POST` | `/api/pool/browser-login/cancel` | `{ sessionId? }` | **仅限本机 loopback（非本机 `403`）**：取消扫码登录，通过 CDP `Browser.close` + 进程兜底清理彻底关闭临时浏览器并删除临时 profile 目录 |

### 2.7 四重安全私密隔离舱（仅 loopback 可访问）

> 非 `127.0.0.1`/`::1` 请求、带远程代理转发头、`deployMode=server` 或 `PAN_DISABLE_ISOLATION=1` 时全部返回 `403`。未解锁时读写返回 `423`。物理存储在独立库 `data/personal-vault.db`，代码级硬禁止公开分享、商业号池、资料库与 OPC 同步及 AI Agent 访问。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/isolation/status` | 查询隔离舱可用性、锁状态与四重安全声明 |
| `POST` | `/api/isolation/unlock` | `{ passcode?, setPasscode?, ttlMinutes? }` 手动解锁 |
| `POST` | `/api/isolation/lock` | 手动立即上锁 |
| `GET` | `/api/isolation/items` | 获取私密收藏列表（需已解锁） |
| `POST` | `/api/isolation/items` | 新增私密收藏（强制 `privateOnly=true`，任何试图分享/公开字段直接 `403`） |
| `DELETE` | `/api/isolation/items/:id` | 删除私密收藏 |
| `POST` | `/api/isolation/backup-google` | `{ itemId?, localPath?, remote?, remoteDir? }` 独立冷备至个人 Google Drive 私密目录 |

### 2.8 真 AI Agent 运行时

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/agent/config` | 获取当前 AI 网关与预设列表（默认本机免费 Magpie `http://127.0.0.1:3425/v1`，支持 `api.heyangai.com` 与 BYOK） |
| `PUT` | `/api/agent/config` | 更新模型配置（API Key 经 AES-256-GCM 加密） |
| `GET` | `/api/agent/probe` | 探测模型网关连通性与可用模型列表 |
| `GET` | `/api/agent/tools` | 获取已注册的 19 个真实后端工具定义（含 `batch_rename_cloud_files`, `render_platform_promo`, `send_test_notification`, `export_backup_summary`，不含任何私密隔离舱工具） |
| `POST` | `/api/agent/chat` | `{ sessionId?, message, model? }` 执行多轮真实 Function Calling / JSON ReAct 降级调用并实时广播 SSE `agent.event` 与 `topology.pulse` |
| `GET` | `/api/agent/sessions` | 列出历史会话 |
| `GET` | `/api/agent/sessions/:id` | 查看会话完整消息记录 |
| `DELETE` | `/api/agent/sessions/:id` | 删除会话 |

### 2.9 免 Token Telegram 公开频道聚合 & 私有库优先置顶

| 方法 | 路径 | 请求体 / 参数 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/sources/telegram/import-channels` | `{ sourceId?, name?, text?, channels?, proxyUrl?, mode?: 'merge'\|'replace' }` | 批量粘贴解析 `@xxx` / `https://t.me/xxx` / `https://t.me/s/xxx` 公开频道用户名并去重（零内置灰产频道） |
| `POST` | `/api/discover/search` | `{ query, prioritizeLibrary?: true, ... }` | `prioritizeLibrary` 默认 `true`：优先检索本地合规资料库并打标 `fromPrivateLibrary: true, badge: '私有收益库'` 排在最顶部，随后并发聚合外源与 Telegram 公开频道 |

### 2.10 在线网盘文件管理（目录浏览 / 批量重命名 / 批量下载）

| 方法 | 路径 | 请求体 / 参数 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/files/list` | `?accountId=&dirId=&dirPath=&page=&size=` | 跨 7 大网盘（夸克/百度/UC/阿里/迅雷/移动/Google Drive）列出云端目录文件与文件夹 |
| `POST` | `/api/files/mkdir` | `{ accountId, parentDirId?, parentDirPath?, name }` | 在云端当前目录新建子文件夹 |
| `POST` | `/api/files/delete` | `{ accountId, items: [{ fid, path?, isDir? }] }` | 安全删除选定远端文件（硬拦截根目录） |
| `POST` | `/api/files/batch-rename/preview` | `{ items, rules: { prefix?, suffix?, find?, replace?, useRegex?, stripAds?, sequence? } }` | 实时生成 `{ before, after, changed, conflict, conflictReason }[]` 预览与重名冲突检测 |
| `POST` | `/api/files/batch-rename/apply` | `{ accountId, items?, rules?, previews? }` | 真实调用目标网盘 API 逐条应用批量重命名并返回逐条回执 |
| `POST` | `/api/files/batch-download` | `{ accountId, files: [{ fid, path?, name, sizeBytes? }], localDir }` | 创建异步云端批量下载任务（返回 `202` + `task`），流式落盘并实时广播 `task.update` + `topology.pulse` |

### 2.11 局域网 / 公网手机扫码远程操控

| 方法 | 路径 | 请求体 / 参数 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/remote/info` | — | 自动探测局域网 IPv4、返回 `lanUrls`、`publicUrl`、`accessTokenEnabled`、`maskedToken`、`mobileUrl` 与纯原生离线高清 `qrSvg`（绝不调外部二维码 API） |
| `PUT` | `/api/remote/config` | `{ enabled?, publicUrl?, selectedLanIp?, rotateToken?, clearToken? }` | 启停手机远程操控、配置公网/穿透域名、轮换 32 位 AES 加密访问令牌并支持无重启热启用局域网监听 |

### 2.12 多渠道实时通知推送

| 方法 | 路径 | 请求体 / 参数 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/notify/config` | — | 获取 6 渠道（企微/钉钉/飞书/微信Server酱/PushPlus/自定义Webhook）脱敏配置与事件订阅 |
| `PUT` | `/api/notify/config` | `{ enabled?, channels?, events? }` | 更新配置（全部 Webhook URL/Secret/Token 走 AES-256-GCM 加密存库） |
| `POST` | `/api/notify/test` | `{ channel?, title?, message? }` | 真实发送一条实时测试通知并落盘推送日志 |
| `GET` | `/api/notify/logs` | `?limit=50` | 查询最近 50 条通知推送历史日志 |

### 2.13 一键数据完整备份与换机无损迁移

| 方法 | 路径 | 请求体 / 参数 | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/backup/export` | `{ includeCredentials?: boolean, passphrase?: string }` | 导出 `heyang-pan-backup/v1` 完整备份 JSON（带 SHA-256 校验；含凭据时强制 `passphrase >= 6` 并用 PBKDF2 + AES-256-GCM 端到端加密，严禁触碰私密隔离舱） |
| `POST` | `/api/backup/import` | `{ backupJson \| backup, passphrase?, mode: 'merge'\|'replace' }` | 校验完整性并解密凭据按新机本地保险箱重加密，在 SQLite 事务中无损合并或覆盖恢复 |

### 2.14 9 大平台高定排版模板工坊 & 合规群机器人定时推送队列

| 方法 | 路径 | 请求体 / 参数 | 说明 |
| --- | --- | --- | --- |
| `GET` / `POST` | `/api/promo/templates` | `{ platform, name, blocks, hashtags?, footerText?, linkStyle? }` | 列出内置 9 大平台模板（QQ群/贴吧/微博/知乎/腾讯频道/B站/小红书/抖音/闲鱼）或新建自定义模板 |
| `PUT` / `DELETE` | `/api/promo/templates/:id` | 部分更新字段 | 编辑模板内容块顺序/开关/标签或删除自定义模板 |
| `POST` | `/api/promo/render` | `{ templateId?, platform?, itemIds?, customTemplate?, extraHashtags? }` | 实时渲染平台专属推广文案 |
| `GET` / `POST` | `/api/autopost/tasks` | `{ name, enabled?, platform: 'onebot_qq'\|'wecom'\|'dingtalk'\|'feishu', targetId?, endpoint, secret?, templateId?, intervalMinutes?, activeHoursStart?, activeHoursEnd?, categoryFilter? }` | 管理合规群机器人定时推送任务（严禁模拟脚本刷平台） |
| `PUT` / `DELETE` | `/api/autopost/tasks/:id` | 部分更新字段 | 更新或删除定时推送任务 |
| `POST` | `/api/autopost/tasks/:id/run-now` | `{ itemId? }` | 立即向目标群机器人推送一条资料（内置最多 3 次自动重试） |
| `GET` | `/api/autopost/logs` | `?taskId=&limit=50` | 查询群机器人发送历史、重试次数与回执 |

### 16. 可控品牌配套件 / 推广附件批量附带引擎（Brand Kit）

> **开源合规与安全红线**：
> - 全局默认关闭 (`enabled: false`)、零硬编码推广文件，由用户完全自主维护；
> - 仅允许常见安全标准格式（`.png` / `.jpg` / `.jpeg` / `.webp` / `.pdf` / `.txt` / `.md` / `.docx`），绝不篡改原文件真实扩展名防夸克空链；
> - 私密隔离舱 (`personal-vault.db`) 永久硬跳过，严禁附带任何推广配套件；
> - Tab 2 自动删源四道防误删锁自动把全部品牌配套件母本加入保护清单，绝不误删母本；Google Drive 冷备在 `skipGoogleColdBackup: true`（默认）时自动跳过。

| 方法 | 路径 | 请求体 / 查询参数 | 响应说明 |
| --- | --- | --- | --- |
| `GET` | `/api/brand-kit` | — | 返回全局策略 `config`（`enabled`, `placement`, `subfolderName`, `pinnedPrefix`, `applyOnRelay`, `applyOnLocalIngest`, `skipGoogleColdBackup`, `replaceSamePrefix`）、`assets`、`enabledAssetCount`、`allowedExtensions` |
| `PUT` / `PATCH` | `/api/brand-kit` | `{ enabled?, placement?: "root_pinned"\|"root_original"\|"subfolder", subfolderName?, pinnedPrefix?, applyOnRelay?, applyOnLocalIngest?, skipGoogleColdBackup?, replaceSamePrefix? }` | 更新全局策略配置并返回最新状态 |
| `GET` | `/api/brand-kit/assets` | — | 列出全部品牌配套件资产与格式白名单 |
| `POST` | `/api/brand-kit/assets` | ① 本地文件：`{ kind: "local_file", localPath, displayName?, pinnedPrefix?, enabled? }`；② 在线文本卡：`{ kind: "text_card", fileName?, displayName?, content, pinnedPrefix?, enabled? }` | 新增配套件（文本卡自动落盘至 `data/brand-kit/`），返回 `201 { ok, asset, assets }` |
| `PATCH` / `PUT` | `/api/brand-kit/assets/:id` | `{ enabled?, sortOrder?, displayName?, pinnedPrefix?, fileName?, content?, localPath? }` | 启停、排序、改名或更新文本说明卡正文 |
| `DELETE` | `/api/brand-kit/assets/:id` | — | 删除记录（仅删 `data/brand-kit/` 下托管文本卡，绝不删除用户本地 `local_file` 母本） |
| `POST` | `/api/files/batch-attach-brand-kit` | `{ accountId, folders: [{ fid, path, name }], assetIds?, placement?, replaceSamePrefix? }` | 创建 `cloud_batch_brand_kit` 异步任务（`202`），一键批量向多个已有历史云端目录投放最新配套件（支持覆盖同前缀旧群码）并实时广播 `task.update` & `topology.pulse` |

**四大自动附带时机与单次覆盖字段 (`attachBrandKit`)**：
1. **Tab 2 本地上传 & 热文件夹 (`POST /api/ingest/upload`)**：去原站广告后、ZIP 打包/上传前按 `attachBrandKit ?? (enabled && applyOnLocalIngest)` 注入，回执含 `brandKitAttached`；
2. **Tab 1 同盘转存换链 (`POST /api/discover/relay`)**：源链转存至目录后、调用 `createShareLink` 建链前将启用配套件上传至目标目录并置顶建链，单件失败仅告警不阻断；
3. **Tab 1 跨盘桥接 (`POST /api/discover/relay`)**：本地中转打包/上传至异构目标盘时自动并入配套件（`skipGoogleColdBackup=true` 时跳过 Google Drive 纯冷备）；
4. **Tab 5 历史目录批量补加 (`POST /api/files/batch-attach-brand-kit`)**：异步批量向已有云端目录投放/更新配套件。

**AI Agent & MCP 新增工具**：`configure_brand_kit`、`batch_attach_brand_kit`。

### 17. 跨盘任务部分成功状态 (`partial`)、逐盘回执 (`perProvider`) 与多账号指定调度 (`targetAccountIds`)

- **任务队列终态扩展**：`tasks.status` 新增 `'partial'`（部分成功终态，写入 `finishedAt`），当 `batch_relay` 部分目标网盘成功、部分目标网盘失败时严格标为 `'partial'` 并填入失败摘要 `error`，杜绝假绿灯；
- **逐盘回执结构**：`batch_relay` 与 `POST /api/discover/relay` 统一返回：
  - `partial: boolean`、`allTargetsSucceeded: boolean`、`code: 'OK' | 'PARTIAL_SUCCESS' | '...'`
  - `perProvider: Record<provider, { provider, providerName, track, ok, status: 'succeeded'|'failed', shareUrl, passcode, accountId, coldBackup, remotePath, code, message }>`
  - `targetResults: Array<...>`、`links: Array<...>`、`errors: Array<...>`
- **前置目标容量预检**：跨盘桥接下载前预检各目标网盘可用剩余容量，超容立刻熔断返回 `TARGET_DISK_QUOTA_EXCEEDED` 避免盲下载，并在 `finally` 中清零源盘临时子目录及变空父目录 `/HeyangPan_Bridge_Tmp`；
- **同盘多账号调度 (`targetAccountIds`)**：`POST /api/discover/relay` 与 `POST /api/ingest/upload` 支持可选 `targetAccountIds?: Record<provider, accountId>`；指定具体账号时优先使用该账号，未指定或 `'auto'` 时走 SWRR 智能轮询。

### 18. 批量重命名「首字汉语拼音首字母索引前缀」(`rules.pinyinInitial`)

`POST /api/files/batch-rename/preview` 与 `POST /api/files/batch-rename/apply` 的 `rules` 新增：

```json
{
  "pinyinInitial": {
    "enabled": true,
    "separator": " ",
    "uppercase": true,
    "dedupeExisting": true,
    "nonLetterFallback": ""
  }
}
```

- 纯零依赖基于 Node 原生 ICU `zh-Hans-CN-u-co-pinyin` 分区与常见多音字映射；自动跳过开头装饰符号（`【】[]《》()` 等），`separator` 支持 `' '` / `'. '` / `'_'` / `'-'` / `'bracket'`（输出 `[A] `），`dedupeExisting` 智能剥离已有前缀防 `A A xxx` 重复。

### 19. 本机目录与文件可视化浏览 (`GET /api/system/fs/browse`)

| 方法 | 路径 | 查询参数 | 响应说明 |
| --- | --- | --- | --- |
| `GET` | `/api/system/fs/browse` | `?path=&mode=all\|dirs&ext=.png,.jpg,...` | `path` 为空时返回本机存在盘符 `roots` 与 `os.homedir()` 下实际存在的快捷目录 `shortcuts`；非空时返回 `{ ok, currentPath, parentPath, roots, shortcuts, entries: [{ name, path, isDir, sizeBytes, ext, updatedAt }] }`（文件夹排前，无权限系统项静默跳过不抛 500）。 |

### 20. 外部站点 / Webhook 多目标自定义推送中心（向下兼容 OPC）

| 方法 | 路径 | 请求体 / 说明 |
| --- | --- | --- |
| `GET` | `/api/push-targets` | 返回 `{ ok, targets, presets }`（Token 脱敏仅返 `hasToken` / `tokenHint`；若未配 `pushTargets` 且旧 `preferences.opc.enabled && endpoint` 已配置，自动兼容映射为 `legacy_opc_default`） |
| `POST` | `/api/push-targets` | 新增外部推送目标：`{ name, preset: 'custom_webhook'\|'heyang_opc'\|'pan_relay_private'\|'feishu_bitable'\|'dingtalk_aitable', endpoint, method?: 'POST'\|'PUT', authType?: 'none'\|'bearer'\|'header', authHeaderName?, token?, customHeaders?, bodyTemplate?, isDefault?, enabled? }`（仅允许 `http://` / `https://` 防 SSRF） |
| `PUT` / `PATCH` | `/api/push-targets/:id` | 更新外部推送目标配置或切换默认目标 |
| `DELETE` | `/api/push-targets/:id` | 删除外部推送目标 |
| `POST` | `/api/push-targets/:id/test` | 发送真实连通性测试请求并返回 HTTP 状态码与延迟 |
| `POST` | `/api/library/:id/push` | 推送单条商业资料到指定 `{ targetId?, targetIds? }`（不传则推默认目标），严禁接触私密隔离舱 |
| `POST` | `/api/library/batch-push` | 批量推送 `{ itemIds: string[], targetId?, targetIds? }` |

### 21. 分享真实体积汇总、目录树预览 (`POST /api/discover/inspect-share`) 与精准选文件转存 (`selectedFids`)

| 方法 | 路径 | 请求体 / 响应说明 |
| --- | --- | --- |
| `POST` | `/api/discover/check-links` | 夸克/UC/阿里免登录测活同步回传 `sizeBytes`、`sizeText`、`fileCount`、`rootItemsCount`（搜索网关 `POST /api/discover/search` 同步回填，不影响原有 `alive`/`status` 判定） |
| `POST` | `/api/discover/inspect-share` | **双前缀等价 (`/api/pan-workbench/discover/inspect-share`)**。请求 `{ shareUrl, passcode?, provider?, dirId?, dirPath?, keyword? }`；夸克/UC/阿里免登录逐级钻取，百度/迅雷自动复用号池已就绪账号；返回 `{ ok, provider, shareTitle, currentDirId, currentDirPath, items: [{ fid, fidToken, path, name, isDir, sizeBytes, sizeText, matched }], totalSizeBytes, totalSizeText, totalCount }`（命中 `keyword` 的条目打标 `matched: true`） |
| `POST` | `/api/discover/relay` | 单条或 `items[]` 新增可选 `selectedFids?: Array<string \| { fid, fidToken?, fs_id? }>`，传入时仅精准转存/跨盘同步用户勾选的文件或子目录，绝不整包搬运 |

### 22. Zero-Disk 零落盘纯内存分片管道与保原目录结构跨盘同步

`CrossDiskBridgeEngine`（轨道 B 异构跨盘）全面升级为 **零落盘纯内存分片管道 + 保原目录结构逐文件接力**（彻底告别强制打巨型 ZIP 与整包落盘爆盘）：
- **零落盘双阶段（夸克/百度/UC/阿里/迅雷互跨默认启用）**：
  - Pass 1（`streamComputeSourceHashes`）：边读源盘直链流边算 MD5/SHA1/4MB `blockMd5List`，写入本地硬盘 `0 B`；
  - 若目标盘命中秒传 → `transferMode: 'zero_disk_instant'`（`localDiskPeakBytes: 0`）；
  - 未命中秒传 → Pass 2（`createRemoteChunkReader` + `uploadFromStreamSource`）4MB~10MB 纯内存滑动分片直传（源 CDN 忽略 Range 返回 `200` 时自动切单连接顺序流式切片器，零重复下载）→ `transferMode: 'zero_disk_stream'`（`localDiskPeakBytes: 0`）；
- **逐文件滚动缓存降级（Google Drive `rclone` / 无流式上传能力的驱动）**：
  - 按单文件执行安全熔断校验，单文件下载上传后立即物理删除释放本机空间再处理下一文件 → `transferMode: 'rolling_file_cache'`；
- **保原目录结构**：多文件资源在目标盘创建专属顶层目录 `/HeyangPan_Bridge/<title>` 并递归 `ensureDir` 还原所有子目录树，最终对顶层目录统一建链；
- **新增回执字段**：`POST /api/discover/relay`、`batch_relay` 顶层与 `perProvider[provider]` 均返回 `transferMode: 'same_disk_instant' | 'zero_disk_instant' | 'zero_disk_stream' | 'rolling_file_cache'`、`localDiskPeakBytes: number`、`preserveStructure: true`。

### 23. Tab 5 系统受保护目录自动识别与硬保护 + 6 盘协议加固

- **系统受保护目录硬保护（`GET /api/files/list`、`POST /api/files/batch-rename/preview|apply`、`POST /api/files/delete`）**：
  - 自动识别夸克/UC「我的备份」（`backup_source === true || dir_init_lock === true || category === 20`）、迅雷系统目录（`folder_type` 为 `SAFE`/`RESTORE`/`DOWNLOAD` 等非普通目录、`system === true`、`writable === false`）、移动云盘系统目录（`systemDir === true` 如「我的应用收藏」）及百度 `/apps`；
  - `GET /api/files/list` 每条记录新增 `systemProtected: boolean`、`renameDisabled: boolean`、`deleteDisabled: boolean`、`protectedReason: string`；
  - `batch-rename/preview` 自动锁定受保护项并返回 `locked: true`、`skippedProtectedCount`、`skippedProtectedNames`；`batch-rename/apply` 自动跳过受保护项计入 `skipped` 与 `skippedProtectedCount`（绝不调远端重命名且不计入 `failed`）；`delete` 同样拦截/排除受保护系统目录；
- **6 盘根目录别名自动规范化**：`GET /api/files/list` 传入 `dirId: '0'` 自动映射阿里 `'root'`、迅雷 `''`、百度/移动 `'/'`、夸克/UC `'0'`；
- **百度 SVIP 容量公式修复**：`checkAuthAndQuota` 以 `free = Math.max(0, total - used)` 计算真实剩余容量，另保留 `free_tier_capacity`（原免费基础配额）；
- **中国移动云盘协议修复**：`mcloud-sign` 使用 UTC+8 北京时间并补齐 `x-yun-api-version: v1` 等全套 Web 头，容量查询使用现网 `getDiskInfo`（MB 自动换算字节），扫码登录严禁误抓 `sajs` 等普通非鉴权 Cookie。

### 24. Google Drive 官方 OAuth 2.0 / Service Account 原生 Drive API v3（免装 rclone）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/pool/google-oauth/start` | **仅本机 loopback（非本机 403）**。接收 `{ clientId, clientSecret?, accountName?, baseDir?, accountId? }`，生成 `state` + PKCE `code_challenge (S256)`，返回官方 Google 授权 URL `authUrl` 与 `sessionId` |
| `GET` | `/api/pool/google-oauth/callback` | **仅本机 loopback**。接收官方回调 `code` + `state`，向 `https://oauth2.googleapis.com/token` 换取 `refresh_token`，AES-256-GCM 加密入库并探活，返回中文成功 HTML 页（`?format=json` 返回 JSON） |
| `GET` | `/api/pool/google-oauth/status` | `?sessionId=` 轮询 OAuth 授权状态（严格脱敏不回传密钥） |

- `GoogleDriveColdBackupProvider` 支持 **Mode A（首选 · `oauth2` / `service_account` 原生 Drive API v3，8MB Resumable Upload + 零落盘 `uploadFromStreamSource`）** 与 **Mode B（可选兼容 · `rclone`）**；`GET /api/pool/login-guides` 同步主推官方 OAuth 2.0 一键直连。

### 25. 僵尸任务启动自愈、本地目录保结构上传、热文件夹自动归档与云盘在线智能整理

- **启动自愈 (`TaskQueueManager.reconcileInterruptedTasks`)**：服务启动自动将残留 `running`/`queued` 僵尸任务标为 `status: 'failed', stage: 'interrupted'` 并提示一键重试；
- **本地上传默认保原目录结构**：`POST /api/ingest/upload` 仅在 `packZip === true` 时打 ZIP；否则递归按源文件夹名在网盘建立同名目录逐文件上传，实时通过 SSE `task.update` 广播全部目标网盘 `targetProviders`、`perProvider`（`waiting | uploading | succeeded | failed`）、`currentProvider`、`currentFile`、`fileIndex/fileTotal`、`speedBps`；
- **热文件夹源头归类 (`inferArchiveFolderName`)**：按子目录名或剥离分集后缀后的系列主标题自动归入 `/HeyangPan_Archive/<归档目录名>`；
- **云端移动与智能整理**（全 7 盘均实现 `moveFiles`；自动排除 `systemProtected` 系统保护目录；AI Agent 同步新增 `organize_cloud_folder` 与 `move_cloud_files` 工具）：
  - `POST /api/files/move`：`{ accountId, items, targetDirId?, targetDirPath? }`
  - `POST /api/files/organize/preview` & `POST /api/files/organize/apply`：`{ accountId, dirId?, dirPath?, strategy: 'by_series'|'by_type'|'custom_folder', targetFolderName?, selectedFids? }`

### 26. 迅雷保活、局域网监听自恢复、AI 三槽分槽记忆、爆款推广文案与源删真测活清理

- **迅雷探活保活**：`/drive/v1/about` 返回 `CAPTCHA_REQUIRED` 时自动用 `listDir({ limit: 1 })` 探测 OAuth 登录态，存活则返回 `ok: true, quotaFallback: true, preserveExistingQuota: true`，`pool.probeAccount` 保持 `active` 绿灯并保留已有配额；
- **局域网手机扫码自恢复与诊断**：`GET /api/system/remote-access`（等价 `/api/remote/info`）新增虚拟网卡自动降权、`lanListenerActive`、1500ms 本机实测 `selfReachable` 与 Windows 防火墙放行命令 `firewallCommand`；`listen()` 启动时若 DB 中 `remoteAccess.enabled === true` 自动恢复局域网监听，切换 `selectedLanIp` 自动热重绑；
- **AI 三预设分槽加密记忆**：`GET/PUT /api/agent/config` 返回与持久化 `profiles.{magpie, heyangai, byok}`（每槽独立记忆 `baseUrl`, `model`, `hasApiKey`, `apiKeyMasked`），来回切换永不丢失 BYOK 配置；
- **爆款推广文案 + Agent ```promo 代码块**：`POST /api/library/promo-copy` 支持 9 大平台差异化高转化爆款文案并返回 `copyBlocks`；Agent System Prompt 强制使用 ```` ```promo ```` 代码块完整输出成品文案；
- **原文件已删真测活 & 一键清理失效资料**：夸克/UC/阿里/通用分享测活识别 `data.list = []` / `_total = 0` / `share.status !== 1` 精准判为 `status: 'dead', alive: false, sourceDeleted: true, reason: 'source_file_deleted_or_empty'`；新增 `POST /api/library/cleanup-dead`（支持 `mode: 'delete_dead_items' | 'prune_dead_links'`）与 `checkAllLinks` 返回 `deadItemIds`、`sourceDeletedCount`。

---

## 27. 生产全盘协议与体验加固契约（v2.4 · 阿里新主域 / 移动真 SHA256 / AI 三槽模型隔离 / 上传终态与 UC 已存盘待实名）

### 27.1 AI 模型配置三槽独立探测 (`POST /api/agent/test`)
- **路由**：`POST /api/agent/test` 与 `POST /api/pan-workbench/agent/test`（`GET /api/agent/probe` 继续兼容当前激活槽）。
- **请求体**：`{ providerPreset: 'magpie' | 'heyangai' | 'byok', baseUrl?, model?, apiKey? }`。
- **行为**：严格仅使用目标槽位参数探测 `${baseUrl}/models`，将探测得到的 `availableModels`、`connected`、`lastTestedAt` 仅写入 `profiles[targetPreset]` 并持久化，**绝不覆盖全局当前激活槽 `providerPreset`，也绝不污染其余两个槽位的 `availableModels`**。
- **响应**：`{ ok, reachable, preset, providerPreset, baseUrl, models, availableModels, selectedModel, connected, lastTestedAt, profiles, config }`。
- **`GET /api/agent/config`**：`profiles.{magpie, heyangai, byok}` 各自独立暴露 `{ baseUrl, model, hasApiKey, apiKeyHint, availableModels, connected, lastTestedAt }`；顶层 `availableModels` / `connected` 仅映射当前激活槽。

### 27.2 阿里云盘 / 移动云盘 / 迅雷云盘生产协议契约
- **阿里云盘**：默认鉴权与 API 主域统一迁移至 `https://auth.alipan.com` 与 `https://api.alipan.com`（含 `link-checker.mjs` 免登录测活与目录树钻取）。
- **中国移动云盘**：`computeFileHashes` 与 `streamComputeSourceHashes` 同步计算 64 位真实 `sha256`，`uploadLocalFile` 与零落盘 `uploadFromStreamSource` 统一传 `contentHash: sha256.toUpperCase(), contentHashAlgorithm: 'SHA256'`；目录段与文件名通过 `truncateNameByUtf8Bytes(name, 180)` 安全截断防 255 字节硬限。
- **迅雷云盘**：扫码阶段捕获官方 `/v1/shield/captcha/init` 会话元数据，刷新遇交互人机校验 `url` 时严格不绕过并返回明确重扫提示；账号对象暴露 `quotaFallback: boolean` 与 `writeWarning: string`（号池探活保活绿灯同时温和提示写入令牌状态）。

### 27.3 本地上传终态、`localDeleteProtection` 与资料库 `saved_no_share`
- **任务终态规范**：`local_ingest` / `batch_relay` 在 `completed` / `partial` / `failed` 终态统一将 `progress: 100, speedBps: 0`；多目标网盘部分成功（`>=1` 成功且有失败）记为 `status: 'partial', ok: true, partial: true, allTargetsSucceeded: false`。
- **循环腾空间安全保护回执**：`result.localDeleteProtection` 与任务序列化顶层 `task.localDeleteProtection` 始终返回 `{ enabled, deleted, blocked, code, reason, reclaimedBytes }`。
- **已存盘待实名链路 (`saved_no_share`)**：当网盘（如 UC）文件上传或转存成功、仅因未实名认证无法生成公开分享链时，`library_links` 仍记录该通道：`{ provider, shareUrl: '', status: 'saved_no_share', savedNoShare: true, remotePath, lastReason: 'saved_no_share_need_realname' }`；该状态不计入 `deadLinkCount`、不被外链测活误判、不被 `cleanup-dead` 误删、在推广文案渲染中自动跳过且无提取码链接绝不输出「提取码」字样。

---

## 28. 全盘上传建链协议闭环、增量补跑与 Google 一键授权契约（v2.5 · #282）

### 28.1 仅补跑失败网盘端点 (`POST /api/tasks/:id/retry-failed`)
- **路由**：`POST /api/tasks/:id/retry-failed` 与 `POST /api/pan-workbench/tasks/:id/retry-failed`（适用 `local_ingest` / `batch_relay` 任务）。
- **请求体（可选）**：`{ providers?: string[] }`；省略时自动提取原任务 `perProvider` 中 `ok !== true`（`status === 'failed'`）的失败目标网盘；若无失败盘返回 HTTP 400 `NO_FAILED_PROVIDERS`。
- **行为与合并语义**：
  - 创建增量补跑子任务，携带 `retryOfTaskId`、`mergeIntoLibraryItemId`、`previousPerProvider` 与 `originalTargetProviders`，**仅对失败盘执行上传或跨盘桥接，绝不重复转存/上传已经成功的网盘**；
  - 补跑产出新链路通过 `library.mergeLinksToItem` **合并回原资料库条目**（绝不新建重复资料卡；同盘若新出有效公开链自动替换旧 `saved_no_share`/`dead` 记录）；
  - 终态合并保留先前已成功盘与本次补跑盘回执，所有盘均成功时自动升级为 `status: 'completed'`。

### 28.2 Google Drive 极简中文一键登录（私有绿色 `rclone` · 严守 127.0.0.1 回环边界）
- `GET /api/pool/google-rclone/status`（无 `sessionId`）：优先探测工坊私有目录 `data/bin/rclone(.exe)`，其次系统 PATH（绝不修改系统环境变量），返回 `{ ok, installed, available, version, binaryPath, source, rclone }`；
- `POST /api/pool/google-rclone/auto-install`：仅回环 127.0.0.1，在用户点击后下载官方绿色版 `rclone` ZIP 并提取至私有 `data/bin/rclone(.exe)`，自检 `rclone version` 返回就绪；
- `POST /api/pool/google-rclone/authorize`：仅回环 127.0.0.1，调用私有 `rclone authorize "drive"` 拉起 Google 官方登录页，返回 `{ ok, sessionId, authUrl, status, session }`；
- `GET /api/pool/google-rclone/status?sessionId=...`：轮询授权进度，授权完成后自动写入隔离配置 `data/rclone-heyang.conf`、AES-256-GCM 加密登记号池账号并自动探活容量。

### 28.3 六盘上传/建链/导出协议加固摘要
- **阿里云盘**：自动从 `https://user.alipan.com/v2/user/get` 发现并绑定允许公开分享的资源库 `resource_drive_id`；`uploadLocalFile` / `uploadFromStreamSource` 计算并附带 `proof_code` (`proof_version: 'v1'`) 且自动降级兜底；OSS 预签名 PUT 传空 `headers: {}` 彻底消除 `403 SignatureDoesNotMatch`。
- **迅雷云盘**：纯 Node 零依赖标准 Aliyun OSS V1 HMAC-SHA1 签名直传（`<=10MB` 单 PUT、`>10MB` OSS Multipart 三段式分片），兼容本地与零落盘流式上传。
- **中国移动云盘**：升级现网 `POST https://yun.139.com/orchestration/personalCloud-rebuild/outlink/v1.0/getOutLink`（自动区分 `caIDLst` 目录与 `coIDLst` 文件建链），严格区分 `CAIYUN_REAL_NAME_REQUIRED` 与一般建链错误，非实名失败诚实标注 `已存盘（建链失败：<原因>）`。
- **夸克 / UC**：`getDownloadUrl` 使用官方桌面客户端 UA（`QUARK_CLIENT_DOWNLOAD_UA`），对 `download file size limit` 映射清晰中文操作建议。

---

## 29. 小白 2 步「个人资源站 / 会员站」零规则搜盘源契约（`type: 'custom_html'` · v2.6 · #286）

> **开源脱敏红线**：工坊绝不内置任何第三方资源站点地址或个人会员账号/Cookie；所有站点地址与登录态均由用户自行配置，Cookie 严格仅经本机 `AES-256-GCM` 加密保存于本机 SQLite，绝不上传、绝不共享、绝不通过 API 回传明文、绝不落盘日志。

### 29.1 搜索源类型 `custom_html` 扩展字段
- **创建 / 更新**：`POST /api/sources`、`PATCH /api/sources/:id`（同步支持 `/api/pan-workbench/*`）
- **配置字段**（同时支持顶层或 `config` 对象传入）：
  - `type`: `'custom_html'`
  - `searchUrlTemplate`: 含 `{keyword}` 占位符的搜索结果页模板（若直接粘贴结果页网址，后端自动通过 `inferSearchUrlTemplate` 推导）
  - `siteUrl`: 目标站点首页 / 登录页网址（可选，默认自动取模板 origin）
  - `charset`: `'auto' | 'utf-8' | 'gbk'`（默认 `'auto'`，原生零依赖 `TextDecoder('gb18030')` / `'utf-8'` 自动识别 HTTP Header、HTML `<meta charset>` 及字节序，GBK 查询词自动编码为 `%XX%YY`）
  - `followDetailPages`: `boolean`（默认 `true`，第一层直出网盘链 `< 3` 时自动提取同域前 8 个候选详情页低频并发钻取，严格过滤导航/登录/退出/分页/静态资源并防公网向私网 SSRF）
  - `sampleKeyword`: 可选测试样本关键词（便于「测试连通」一键命中真实样本）
  - `siteLoginSessionId`: 可选；通过本机 CDP 一键辅助登录捕获的会话 ID，保存源时后端原子消费并 `AES-256-GCM` 加密入库，明文 Cookie 全程不经过前端文本框
  - `cookie`: 可选手工粘贴 Cookie（仅本机加密落库；编辑时留空保持原加密 Cookie 不变；传 `clearCookie: true` 清空）
- **脱敏响应字段**（`GET /api/sources`、`POST/PATCH /api/sources`）：
  - 始终剥离 `mapping.cookieEnc` / `cookie` 与 `headers.Cookie`；
  - 返回 `hasCookie: boolean`、`cookieHint: string`、`searchUrlTemplate`、`siteUrl`、`charset`、`followDetailPages`、`sampleKeyword` 及安全 `config` 视图。

### 29.2 智能网页规则探测 (`POST /api/sources/detect-html`)
- **路由**：`POST /api/sources/detect-html` 与 `POST /api/pan-workbench/sources/detect-html`
- **请求体**：`{ url, sampleKeyword?, siteLoginSessionId?, sourceId?, cookie?, charset? }`
- **行为**：
  1. 若粘贴的是带关键词的搜索结果页 URL（支持 UTF-8 / GBK 百分号编码与路径段），自动把关键词或常见搜索查询参数替换为 `{keyword}`；
  2. 若粘贴的是站点首页，自动抓取 HTML 并从 `<form>` 搜索框推导 `searchUrlTemplate`；
  3. 自动识别站点 `<title>` 与 UTF-8 / GBK 编码，试跑第一层提链与最多前 3 个同域详情页钻取（所有样本均过商用合规守门员过滤）。
- **响应**：`{ ok, title, siteTitle, siteUrl, searchUrlTemplate, template, templateInferred, matchedBy, charset, followDetailPages, hasCookie, directLinkCount, detailLinkCount, sampleCount, samples, needsLoginHint, message }`。

### 29.3 通用网站本机 CDP 一键辅助提取 Cookie（严格 127.0.0.1 回环保护）
> 非本机回环访问或 `PAN_DEPLOY_MODE=server` 模式下以下端点统一返回 **HTTP 403 `LOOPBACK_ONLY`**。

- `POST /api/sources/site-login/start`：`{ siteUrl, name? }` → 在本机前台可见独立临时浏览器（随机 127.0.0.1 CDP 端口 + 独立临时 profile 目录）打开目标网站，返回 `{ ok, sessionId, status: 'waiting_login', siteUrl, targetHost, message, session }`；
- `GET /api/sources/site-login/:sessionId`：查询会话状态（`waiting_login | captured | cancelled | timeout | failed`）、当前页面 URL、`hasCookie`、`cookieHint`、`cookieCount`（绝不返回明文 Cookie）；
- `GET /api/sources/site-login/:sessionId/qr`：可选返回当前登录页 CDP 截屏（支持 `?raw=1` 直接返 `image/png`）；
- `POST /api/sources/site-login/:sessionId/focus`：将目标网站登录浏览器窗口置顶至桌面前台；
- `POST /api/sources/site-login/:sessionId/extract`：用户登录完成后主动触发，通过本机 CDP 读取目标站点主域与当前域全量 Cookie（含 `HttpOnly`），立刻 `AES-256-GCM` 加密暂存于内存会话并**自动关闭临时浏览器、彻底删除临时 profile 目录**，返回 `{ ok, sessionId, status: 'captured', hasCookie: true, cookieHint, cookieCount, cookieNames, profileCleaned: true, message }`；
- `DELETE /api/sources/site-login/:sessionId`：取消登录，自动关窗、清理临时目录并销毁内存暂存凭据。

---

## 30. 收官精修契约（v2.7 · #293）

### 30.1 阿里云盘禁分享后缀优雅归类 (`ALIYUN_SHARE_EXT_FORBIDDEN` → `saved_no_share`)
- `aliyun.mjs` 的 `createShareLink` 命中 `/with extension .* share not allowed|FileExtensionNotSupported|ShareLinkForbidden/i` 时，返回 `code: 'ALIYUN_SHARE_EXT_FORBIDDEN'` 及中文说明（文件已安全存入阿里云盘，仅官方禁止公开分享该类后缀）；
- `pool.mjs`、`cross-disk-bridge.mjs` 与 `http-server.mjs` 将其统一归类为 `ok: true, status: 'saved_no_share', savedNoShare: true, needRealName: false, code: 'ALIYUN_SHARE_EXT_FORBIDDEN', message: '已存盘（阿里禁分享此后缀）'`，写入 `library_links`（`lastReason: 'saved_no_share_ext_forbidden'`），不计死链、不阻断循环腾空间删源。

### 30.2 循环腾空间第 5 道「并发任务锁」与迅雷合法续签持久化
- `safeDeleteVerifiedLocalSource` 新增铁律 5（`findConflictingActiveTaskPath`）：删源前自动核查其他 `running` / `queued` 任务（`id !== currentTaskId`）的本地路径；若存在同目录或父子目录重叠，硬拦截并返回 `code: 'CONCURRENT_TASK_ACTIVE'`，绝不中断其他上传任务；
- `xunlei.mjs` 的 `ensureCaptchaToken` 在合法续签获取新 `captcha_token` 时自动附带 `Authorization` 请求头并通过 `onCredentialRotated` 持久化写回 AES-256-GCM 凭据保险箱；遇服务端要求交互挑战 `url` 时绝不绕过，诚实回报并提示分批或重扫同步。

### 30.3 个人资源站 `custom_html` 支持传统 ASP `%uXXXX`（`escape`）编码
- 新增纯函数 `encodeAspUnicodeEscape` / `decodeAspUnicodeEscape` 与配置字段 `queryEncoding: 'auto' | 'utf-8' | 'gbk' | 'asp_escape'`；
- `inferSearchUrlTemplate` 与 `POST /api/sources/detect-html` 自动识别 `%uXXXX` 编码参数并回显 `queryEncoding: 'asp_escape'`；
- `auto` 模式下遇 `.asp` / GBK 站点中文检索 0 命中时，自动尝试 GBK 并在仍 0 命中时兜底试一次 `asp_escape`。

### 30.4 通用网站 `site-login` 可交互远程预览（仅 127.0.0.1 回环，严禁绕过 CAPTCHA）
- `GET /api/sources/site-login/:sessionId` 与 `GET /api/sources/site-login/:sessionId/qr` 新增返回 `desktopIsolated: boolean`、`currentUrl`、`viewport: { width, height }`，并支持点击弹出第三方登录窗/新 Tab 时自动追踪切换；
- 新增 3 个安全交互端点（双前缀 `/api/*` & `/api/pan-workbench/*`，非 loopback / `server` 模式一律 403 `LOOPBACK_ONLY`）：
  - `POST /api/sources/site-login/:sessionId/click`：`{ xRatio, yRatio }`（`0..1`）或 `{ x, y }`，按实时视口换算坐标触发点击并追踪新弹窗；
  - `POST /api/sources/site-login/:sessionId/type`：`{ text, pressEnter? }`，向焦点输入框发送文本（响应与日志严禁回传明文 `text`）；
  - `POST /api/sources/site-login/:sessionId/navigate`：`{ url }`，跳转至指定 `http/https` 登录页（禁止跳转非会话同域的本机/私网地址，防 SSRF 返回 400 `SSRF_BLOCKED`）。
