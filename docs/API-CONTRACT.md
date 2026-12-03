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
| `GET` | `/api/preferences` | 获取全部脱敏偏好设置（含 `skin`, `theme`, `deployMode`, `deleteLocalAfterUpload`, `localStableSeconds`, `autoCleanupEmptyDirs`, `reclaimedBytesTotal` [只读], `hotFolder`, `opc`, `complianceFilter`, `agent`, `relay`） |
| `PUT` | `/api/preferences` | 更新偏好（`skin: orbital\|depot\|prism`，`theme: dark\|light`，`deleteLocalAfterUpload` 默认 `false`；忽略外部对只读计数 `reclaimedBytesTotal` 的修改；`opc.token` 自动走 AES-256-GCM 加密） |
| `GET` | `/api/events` | SSE 事件流：首帧 `hello`，实时推送 `topology.pulse`、`task.update`（含 `localDeleted`, `reclaimedBytes`）、`agent.event`、`hotfolder.detected`、`pool.quota`、`library.update`、`isolation.update` |
| `GET` | `/api/deploy/profiles` | 获取 4 形态部署档案（本机 / 空闲笔记本 / 服务器 Docker / NAS Docker）与当前激活态 |
| `POST` | `/api/demo/seed` | 显式写入带 `isDemo: true` 标记的示例资料库数据（开机默认保持干净） |
| `POST` | `/api/demo/clear` | 一键清空全部 `isDemo: true` 示例数据 |

### 2.2 通道 1 · 云端直转存进货（零占用本地硬盘）

> 从外部配置搜索源获取分享链后，直接在云端号池完成转存并替换为推广分享链，全程不经过本地硬盘下载或上传。

| 方法 | 路径 | 请求体 / 参数 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/sources` | — | 列出用户配置的全部搜索源（绝不内置第三方搜盘站） |
| `POST` | `/api/sources` | `{ name, type, baseUrl, apiKey?, headers?, mapping?, priority?, timeoutMs? }` | 新增源：`pan_relay \| pansou_json \| custom_json \| local_manifest`（`pan_relay` 协议原生兼容 `/api/search_stream?keyword=` SSE 实时流、`/api/v1/search` / `/api/search` JSON 与净化 HTML 回退） |
| `PATCH` | `/api/sources/:id` | 部分更新字段 | 修改搜索源 |
| `DELETE` | `/api/sources/:id` | — | 删除搜索源 |
| `POST` | `/api/sources/:id/test` | `{ keyword? }` | 测试搜索源连通性与延迟 |
| `POST` | `/api/discover/search` | `{ query, category?, providers?, sourceIds?, checkLinks?, limit? }` | 多源并发聚合搜索 + 商用合规过滤（返回 `filteredOutCount`、`filteredReasons`、`totalMatched`）+ 纯文本标题去 HTML 标签 + 规范化去重与网盘优先排序 + 可选测活；每条记录含 `title`、`provider`、`shareUrl`、`passcode`/`passCode`、`sizeText`、`updatedAt` |
| `POST` | `/api/discover/check-links` | `{ links: [{ url, passcode? }] }` | 13 网盘免登录批量测活（反假绿灯：429/5xx/超时一律 `unknown`） |
| `POST` | `/api/discover/relay` | 单条 `{ shareUrl, passcode?, title?, saveToLibrary? }` 或批量 `{ items, async? }` | 通过 SWRR 号池云端秒级转存去广换新分享链（零本地占盘） |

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
| `POST` | `/api/library/export` | `{ format?: 'json'\|'syncpan'\|'csv'\|'markdown', ids? }` | 多格式导出 |
| `POST` | `/api/library/check-all` | `{ itemIds?, concurrency? }` | 一键批量测活全库链接并更新死链状态 |
| `POST` | `/api/library/promo-copy` | `{ itemIds?, style?: 'clean'\|'wechat'\|'community', footer? }` | 一键生成多盘推广文案 |
| `POST` | `/api/library/:id/heal` | `{ targetProviders? }` | 死链自动补链（优先本地原件直传或存活源同盘换链） |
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
| `POST` | `/api/pool/cleanup-temp` | `{ accountId?, forceAll? }` | 按 TTL 清理临时转存区释放空间 |
| `GET` | `/api/pool/login-guides` | — | 返回 7 大网盘（夸克/百度/UC/迅雷/阿里/移动/Google Drive）官方登录页 URL、关键凭证字段说明、小白 3 步图文指引、一键控制台复制脚本，以及本机浏览器探测态 `browserLoginAvailable`（双前缀 `/api/pan-workbench/pool/login-guides` 等价） |
| `POST` | `/api/pool/browser-login/start` | `{ provider, label?, name?, accountId?, role?, tier?, weight?, minFreeBytes? }` | **仅限本机 `127.0.0.1` loopback 可用（非本机或服务器模式返回 `403`）**：以可见桌面窗口 + 独立临时用户目录 + 随机本地 CDP 端口启动 Edge/Chrome 打开该网盘官方登录页，后台轮询检测手动扫码登录态；成功后自动写入 AES-256-GCM 凭据保险箱、自动探活同步真实容量、自动关闭临时浏览器并彻底删除临时目录 |
| `GET` | `/api/pool/browser-login/status` | `?sessionId=`（可选） | **仅限本机 loopback（非本机 `403`）**：查询当前或指定扫码登录会话的脱敏进度状态（`starting \| waiting_login \| extracting \| probing \| succeeded \| failed \| cancelled \| timeout`），绝不返回任何明文 Cookie/Token |
| `POST` | `/api/pool/browser-login/extract` | `{ sessionId? }` | **仅限本机 loopback（非本机 `403`）**：用户点击「我已登录，立即读取」触发强制读取；若拿到有效凭据则立刻加密入库、自动探活并关闭清理临时浏览器，若尚未登录完成则保持窗口开启并提示重试 |
| `POST` | `/api/pool/browser-login/cancel` | `{ sessionId? }` | **仅限本机 loopback（非本机 `403`）**：取消扫码登录，立刻终止临时浏览器进程并彻底递归删除临时 profile 目录 |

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
| `GET` | `/api/agent/tools` | 获取已注册的 15 个真实后端工具定义（含 `set_local_cleanup_policy` 与 `watch_and_cycle_folder`，不含任何私密隔离舱工具） |
| `POST` | `/api/agent/chat` | `{ sessionId?, message, model? }` 执行多轮真实 Function Calling / JSON ReAct 降级调用并实时广播 SSE `agent.event` |
| `GET` | `/api/agent/sessions` | 列出历史会话 |
| `GET` | `/api/agent/sessions/:id` | 查看会话完整消息记录 |
| `DELETE` | `/api/agent/sessions/:id` | 删除会话 |
