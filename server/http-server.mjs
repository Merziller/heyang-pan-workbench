/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【禾杨云盘工坊统一 HTTP / SSE 内核服务 (server/http-server.mjs)】
 * 1. 双前缀全量挂载：/api/* 与 /api/pan-workbench/* 完全等价；
 * 2. 托管 web/ 静态资源（含 / 与 /api/pan-workbench/ui/*，为 DSH 同源 iframe 自动注入 API 前缀）；
 * 3. 双态导出 handlePanWorkbenchRequest：
 *    - 传入 Web Standard Request（无 Node res）：直接返回 Promise<Response>（支持 SSE ReadableStream，供 DSH ctx.connection.fetch 直连）；
 *    - 传入 Node (req, res)：直接写入 ServerResponse；
 * 4. 完整覆盖健康检查、偏好设置、SSE 实时广播、搜索源、发现/测活/换链、本地加工/热文件夹、任务队列、
 *    SyncPan 资料库、8+1 号池、4 形态部署档案、四重私密隔离舱、真 AI Agent 与显式演示数据。
 */
import EventEmitter from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PanDatabase, nowIso } from './db/database.mjs';
import { CredentialVault, buildCredentialHint } from './cloud/vault.mjs';
import {
  batchProbeShareLinks,
  canonicalizeShareUrl,
  detectNetdiskProvider,
  inspectShareContents,
} from './cloud/link-checker.mjs';
import { detectRcloneBinary, GoogleOAuthManager, GoogleRcloneAuthManager } from './cloud/google-drive.mjs';
import { BrowserLoginManager } from './cloud/browser-login.mjs';
import { CloudFileManager, detectSystemProtectedEntry } from './cloud/file-manager.mjs';
import { getProviderMeta } from './cloud/registry.mjs';
import { AccountPoolManager } from './relay/pool.mjs';
import {
  BRIDGE_CACHE_MODES,
  CrossDiskBridgeEngine,
  MAX_BRIDGE_DISK_THRESHOLD_GB,
  MIN_BRIDGE_DISK_THRESHOLD_GB,
  classifySavedNoShareError,
  normalizeBridgeConfig,
  validateBridgeTempDir,
} from './relay/cross-disk-bridge.mjs';
import { SearchGateway } from './relay/search-gateway.mjs';
import { RemoteAccessManager } from './system/remote-access.mjs';
import { BackupMigrateManager } from './system/backup-migrate.mjs';
import { PushTargetsManager, PUSH_TARGET_PRESETS } from './system/push-targets.mjs';
import { NotificationManager } from './notify/notifier.mjs';
import { PromoAndAutoPostManager } from './promo/templates-and-scheduler.mjs';
import { sanitizeXunleiKeywordDir } from './cloud/base.mjs';
import { BrandKitManager } from './media/brand-kit.mjs';
import {
  HotFolderWatcher,
  captureLocalTargetSnapshot,
  checkLocalTargetStability,
  cleanLocalAdFiles,
  createZipArchive,
  detect7zBinary,
  detectFfmpegTools,
  getDiskSpaceStats,
  inferArchiveFolderName,
  mergeVideoSeries,
  repackageLocalTarget,
  safeDeleteVerifiedLocalSource,
  scanLocalTarget,
} from './media/processor.mjs';
import { LibraryStore, VIP_REVENUE_THRESHOLD_BYTES, buildOwnedSourceFingerprint } from './library/store.mjs';
import { PersonalIsolationVault, isLoopbackAddress } from './isolation/personal-vault.mjs';
import { TaskQueueManager } from './tasks/queue.mjs';
import { PanAgentRuntime } from './agent/runtime.mjs';
import { resolveBundledPaths } from '../scripts/bootstrap-deps.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');
const WORKBENCH_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(DEFAULT_REPO_ROOT, 'package.json'), 'utf8'));
    return String(pkg?.version || '1.1.1');
  } catch {
    return '1.1.1';
  }
})();

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
});

const SSE_EVENTS = [
  'topology.pulse',
  'discover.progress',
  'task.update',
  'agent.event',
  'hotfolder.detected',
  'pool.quota',
  'library.update',
  'isolation.update',
];

const DEPLOY_PROFILES = Object.freeze([
  {
    id: 'local',
    name: '本机桌面工坊',
    badge: '默认形态',
    isolationAllowed: true,
    authRequired: false,
    description: '适合个人 Windows/macOS 本机运行，默认仅监听 127.0.0.1:43120，支持四重私密隔离舱与本机 Magpie / BYOK 多模型网关。',
    command: '双击 一键启动禾杨云盘工坊.bat 或运行 npm start',
  },
  {
    id: 'spare-laptop',
    name: '空闲笔记本 7×24 挂机节点',
    badge: 'SSD缓存 + 大盘成品',
    isolationAllowed: true,
    authRequired: false,
    description: '适合旧笔记本接通电源持续跑热文件夹接管、多集视频 FFmpeg 合成与批量多盘上传。',
    command: '双击 空闲笔记本启动.bat 或运行 node scripts/start-spare-laptop.mjs',
  },
  {
    id: 'server',
    name: '云服务器 Docker 远程节点',
    badge: '强制 Token · 关闭隔离舱',
    isolationAllowed: false,
    authRequired: true,
    description: '公网/内网服务器部署，强制 PAN_ACCESS_TOKEN 鉴权，并自动禁用本机私密隔离舱保障安全边界。',
    command: 'docker compose -f deploy/server/docker-compose.yml up -d',
  },
  {
    id: 'nas',
    name: '群晖 / 威联通 / 飞牛 NAS 节点',
    badge: '热文件夹自动归档',
    isolationAllowed: false,
    authRequired: true,
    description: '挂载 NAS /data/inbox 热文件夹与 /data/vault 保险箱目录，局域网拖入即自动清洗并分发多网盘。',
    command: 'docker compose -f deploy/nas/docker-compose.nas.yml up -d',
  },
]);

function normalizeHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') {
    headers.forEach((v, k) => {
      out[String(k).toLowerCase()] = String(v);
    });
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    out[String(k).toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
  }
  return out;
}

function makeJsonResponse(data, status = 200, extraHeaders = {}) {
  return {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
    body: JSON.stringify(data),
  };
}

function makeBinaryResponse(buffer, contentType = 'application/octet-stream', status = 200, extraHeaders = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  return {
    status,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Content-Length': String(buf.length),
      ...extraHeaders,
    },
    body: buf,
  };
}

function makeHtmlResponse(html, status = 200, extraHeaders = {}) {
  return {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
    body: String(html || ''),
  };
}

/** 剥离 /api/pan-workbench 或 /api 双前缀 */
function normalizeApiRoute(pathname) {
  if (pathname === '/api/pan-workbench/ui' || pathname.startsWith('/api/pan-workbench/ui/')) {
    return { kind: 'ui_static', subPath: pathname.slice('/api/pan-workbench/ui'.length) || '/index.html', injectPrefix: '/api/pan-workbench' };
  }
  if (pathname === '/api/pan-workbench' || pathname.startsWith('/api/pan-workbench/')) {
    return { kind: 'api', apiPath: pathname.slice('/api/pan-workbench'.length) || '/' };
  }
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return { kind: 'api', apiPath: pathname.slice('/api'.length) || '/' };
  }
  return { kind: 'static', subPath: pathname === '/' ? '/index.html' : pathname, injectPrefix: '' };
}

function sanitizePreferencesForClient(prefs) {
  const copy = structuredClone(prefs || {});
  if (copy.opc) {
    copy.opc = {
      enabled: Boolean(copy.opc.enabled),
      endpoint: copy.opc.endpoint || '',
      tokenConfigured: Boolean(copy.opc.tokenEnc),
      tokenHint: copy.opc.tokenHint || '',
    };
  }
  if (copy.agent) {
    const cleanProfiles = {};
    if (copy.agent.profiles && typeof copy.agent.profiles === 'object') {
      for (const [k, p] of Object.entries(copy.agent.profiles)) {
        cleanProfiles[k] = {
          baseUrl: p?.baseUrl || '',
          model: p?.model || '',
          hasApiKey: Boolean(p?.apiKeyEnc),
          apiKeyMasked: p?.apiKeyMasked || p?.apiKeyHint || '',
        };
      }
    }
    const activePreset = copy.agent.providerPreset || 'magpie';
    const activeSlot = cleanProfiles[activePreset];
    copy.agent = {
      providerPreset: activePreset,
      baseUrl: activeSlot ? activeSlot.baseUrl : String(copy.agent.baseUrl || ''),
      model: activeSlot ? activeSlot.model : String(copy.agent.model || ''),
      hasApiKey: activeSlot ? activeSlot.hasApiKey : Boolean(copy.agent.apiKeyEnc),
      apiKeyHint: activeSlot ? activeSlot.apiKeyMasked : (copy.agent.apiKeyMasked || copy.agent.apiKeyHint || ''),
      apiKeyMasked: activeSlot ? activeSlot.apiKeyMasked : (copy.agent.apiKeyMasked || copy.agent.apiKeyHint || ''),
      profiles: cleanProfiles,
      temperature: Number(copy.agent.temperature ?? 0.2),
      maxSteps: Number(copy.agent.maxSteps || 6),
    };
  }
  if (copy.remoteAccess) {
    copy.remoteAccess = {
      enabled: Boolean(copy.remoteAccess.enabled),
      publicUrl: copy.remoteAccess.publicUrl || '',
      selectedLanIp: copy.remoteAccess.selectedLanIp || '',
      accessTokenEnabled: Boolean(copy.remoteAccess.mobileTokenEnc),
      maskedToken: copy.remoteAccess.mobileTokenHint || '',
      bindHost: copy.remoteAccess.bindHost || '127.0.0.1',
    };
  }
  if (copy.notifyConfig) {
    copy.notifyConfig = {
      enabled: Boolean(copy.notifyConfig.enabled),
      events: copy.notifyConfig.events || {},
    };
  }
  if (Array.isArray(copy.pushTargets)) {
    copy.pushTargets = copy.pushTargets.map((t) => {
      if (!t || typeof t !== 'object') return t;
      const { tokenEnc, ...rest } = t;
      return {
        ...rest,
        hasToken: Boolean(tokenEnc),
      };
    });
  }
  return copy;
}

/** 创建完整后端运行时实例（可独立用于单测、DSH 插件或 HTTP 守护进程） */
export function createPanWorkbenchRuntime(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const dataDir = path.resolve(options.dataDir || process.env.PAN_DATA_DIR || path.join(repoRoot, 'data'));
  const webDir = path.resolve(options.webDir || process.env.PAN_WEB_DIR || path.join(repoRoot, 'web'));
  const accessToken = String(options.accessToken ?? process.env.PAN_ACCESS_TOKEN ?? '').trim();
  const deployMode = String(options.deployMode || process.env.PAN_DEPLOY_MODE || 'local').trim().toLowerCase();

  const eventBus = new EventEmitter();
  eventBus.setMaxListeners(100);

  const db = new PanDatabase({ dataDir, dbPath: options.dbPath });
  const vault = new CredentialVault({ dataDir, masterKey: options.masterKey });
  const brandKit = new BrandKitManager({ db, dataDir, eventBus });
  const pool = new AccountPoolManager({
    db,
    vault,
    eventBus,
    httpClient: options.httpClient,
    execFileFn: options.execFileFn,
    spawnFn: options.spawnFn,
    providerFactory: options.providerFactory,
    brandKit,
  });
  const browserLogin = new BrowserLoginManager({
    pool,
    db,
    vault,
    eventBus,
    detectBrowserFn: options.detectBrowserFn,
    findPortFn: options.findPortFn,
    spawnFn: options.browserSpawnFn,
    cdpReaderFn: options.cdpReaderFn,
    cdpCommandFn: options.cdpCommandFn,
    cdpTargetsFn: options.cdpTargetsFn,
    qrCaptureFn: options.qrCaptureFn,
    focusWindowFn: options.focusWindowFn,
    execFileFn: options.execFileFn,
    pollIntervalMs: options.browserLoginPollMs,
    defaultTimeoutMs: options.browserLoginTimeoutMs,
  });
  const googleOAuth = new GoogleOAuthManager({
    pool,
    db,
    eventBus,
    httpClient: options.httpClient,
  });
  const googleRcloneAuth = new GoogleRcloneAuthManager({
    dataDir,
    pool,
    eventBus,
    httpClient: options.httpClient,
    execFileFn: options.execFileFn,
    spawnFn: options.spawnFn,
  });
  const crossDiskBridge = new CrossDiskBridgeEngine({
    db,
    pool,
    dataDir,
    eventBus,
    brandKit,
    getDiskSpaceFn: options.getDiskSpaceFn,
  });
  const searchGateway = new SearchGateway({ db, vault, httpClient: options.httpClient, eventBus });
  if (options.seedOfficialSource === true) {
    searchGateway.ensureOfficialDefaultSource();
  }
  const library = new LibraryStore({ db, vault, pool, crossDiskBridge, httpClient: options.httpClient, eventBus });
  searchGateway.setLibrary(library);
  const isolationVault = new PersonalIsolationVault({
    dataDir,
    vaultPath: options.isolationDbPath,
    deployMode,
    disabled: options.disableIsolation,
    execFileFn: options.execFileFn,
    spawnFn: options.spawnFn,
  });
  const tasks = new TaskQueueManager({ db, eventBus });
  const fileManager = new CloudFileManager({ db, pool, tasks, brandKit, eventBus, httpClient: options.httpClient });
  crossDiskBridge.setFileManager(fileManager);
  const remoteAccess = new RemoteAccessManager({
    db,
    vault,
    defaultHost: options.host || process.env.PAN_HOST || process.env.HOST || '127.0.0.1',
    defaultPort: Number(options.port ?? process.env.PAN_PORT ?? process.env.PORT ?? 43120),
    networkInterfacesFn: options.networkInterfacesFn,
  });
  const notifier = new NotificationManager({ db, vault, eventBus, httpClient: options.httpClient });
  const promoManager = new PromoAndAutoPostManager({
    db,
    vault,
    library,
    eventBus,
    httpClient: options.httpClient,
    startTimer: options.startAutoPostTimer !== false,
  });
  library.setPromoManager(promoManager);
  const backupManager = new BackupMigrateManager({ db, vault, notifier });
  const pushTargets = new PushTargetsManager({ db, vault, library, eventBus, httpClient: options.httpClient });
  library.setPushTargets(pushTargets);
  fileManager.setLibrary(library);
  fileManager.setPushTargets(pushTargets);
  let onToggleLanListener = null;

  const protectedRoots = [repoRoot, dataDir];

  function getSpaceStats(customPath = '') {
    const hotPref = db.getPreference('hotFolder') || {};
    const probeTarget = String(customPath || hotFolder.dir || hotPref.dir || dataDir || repoRoot).trim();
    const disk = getDiskSpaceStats(probeTarget);
    return {
      disk,
      reclaimedBytesTotal: Number(db.getPreference('reclaimedBytesTotal') || 0),
      deleteLocalAfterUpload: Boolean(db.getPreference('deleteLocalAfterUpload')),
      localStableSeconds: Number(db.getPreference('localStableSeconds') ?? 10),
      autoCleanupEmptyDirs: db.getPreference('autoCleanupEmptyDirs') !== false,
      hotFolder: hotFolder.getStatus(),
    };
  }

  const hotFolder = new HotFolderWatcher({
    eventBus,
    onDetected: (detected) => {
      if (!detected.autoUpload) return;
      const targets = Array.isArray(detected.targetProviders) ? detected.targetProviders.filter(Boolean) : [];
      if (targets.length === 0) return;
      const hotPref = db.getPreference('hotFolder') || {};
      // 源头防杂乱归档：按子目录名或剧名自动推导网盘归档文件夹（单文件归进 /HeyangPan_Archive/<剧名>，目录由 uploadLocalDirectory 自动以目录名建文件夹）
      const archiveFolder = inferArchiveFolderName(detected.path, detected.dir);
      const remoteDir = detected.isDirectory ? '/HeyangPan_Archive' : `/HeyangPan_Archive/${archiveFolder}`;
      tasks.createTask({
        type: 'local_ingest',
        title: `热文件夹自动归档上传：${detected.name}`,
        payload: {
          path: detected.path,
          title: detected.isDirectory ? detected.name : archiveFolder,
          remoteDir,
          inferredArchiveFolder: archiveFolder,
          targetProviders: targets,
          cleanAds: hotPref.autoCleanAds !== false,
          packZip: Boolean(hotPref.autoZip),
          mergeVideos: Boolean(hotPref.autoMergeVideo),
          mergeMode: hotPref.mergeMode || 'copy',
          deleteLocalAfterUpload: Boolean(detected.deleteLocalAfterUpload),
          stableSeconds: Number(detected.stableSeconds ?? hotPref.stableSeconds ?? 10),
          cleanupEmptyDirs: detected.cleanupEmptyDirs !== false,
          stopCleanupAtDir: detected.dir,
          attachBrandKit: hotPref.attachBrandKit,
          fromHotFolder: true,
        },
      });
    },
  });

  // 统一本地全品类加工与多盘上传任务处理器（含四道防误删门禁：默认关闭/静默稳定期/全目标100%校验/系统目录保护锁）
  const runLocalIngestPipeline = async (payload = {}, ctx = null) => {
    const report = (patch) => (ctx ? ctx.report(patch) : null);
    const localPath = String(payload.path || payload.dirPath || payload.localPath || payload.targetPath || '').trim();
    if (!localPath || !fs.existsSync(localPath)) {
      return { ok: false, code: 'FILE_NOT_FOUND', message: `本地路径不存在: ${localPath}` };
    }

    const prefDelete = Boolean(db.getPreference('deleteLocalAfterUpload'));
    const deleteLocalAfterUpload =
      payload.deleteLocalAfterUpload !== undefined ? Boolean(payload.deleteLocalAfterUpload) : prefDelete;
    const stableSeconds = Math.max(
      0,
      Number(payload.stableSeconds ?? db.getPreference('localStableSeconds') ?? 10)
    );
    const cleanupEmptyDirs =
      payload.cleanupEmptyDirs !== undefined
        ? Boolean(payload.cleanupEmptyDirs)
        : db.getPreference('autoCleanupEmptyDirs') !== false;

    // 铁律 2：半成品临时后缀拦截 & 静默稳定期校验
    report({ progress: 5, stage: 'verifying_stability' });
    const stability = checkLocalTargetStability(localPath, { stableSeconds });
    if (!stability.stable) {
      if (stability.code === 'INCOMPLETE_DOWNLOAD_TEMP' || deleteLocalAfterUpload) {
        return {
          ok: false,
          code: stability.code,
          message: stability.message,
          localDeleted: false,
          reclaimedBytes: 0,
        };
      }
    }

    report({ progress: 10, stage: 'scanning' });
    const scan = scanLocalTarget(localPath);
    let cleanedAds = null;
    if (payload.cleanAds !== false && scan.adCandidates.length > 0) {
      report({ progress: 22, stage: 'cleaning_ads' });
      cleanedAds = cleanLocalAdFiles({ targetPath: localPath, mode: payload.adCleanMode || 'quarantine' });
    }

    // 采集上传前不可变快照（清洗广告后的稳定状态，用于上传后防并发修改比对）
    const preSnapshot = captureLocalTargetSnapshot(localPath);

    let mergedVideos = [];
    if (payload.mergeVideos && scan.videoSeriesGroups.length > 0) {
      report({ progress: 35, stage: 'merging_video' });
      for (const grp of scan.videoSeriesGroups) {
        if (ctx?.isCancelled()) return { ok: false, code: 'CANCELLED', message: '任务已取消', localDeleted: false, reclaimedBytes: 0 };
        const mRes = await mergeVideoSeries({
          files: grp.files.map((f) => f.path),
          mode: payload.mergeMode === 'transcode' ? 'transcode' : 'copy',
          execFileFn: options.execFileFn,
          spawnFn: options.spawnFn,
          onProgress: (p) => report({ progress: Math.min(60, 35 + Math.round((p.percent || 0) * 0.25)), stage: 'merging_video' }),
        });
        mergedVideos.push({ seriesName: grp.seriesName, ...mRes });
      }
    }

    const targets = Array.isArray(payload.targetProviders) ? payload.targetProviders.map((p) => String(p).trim().toLowerCase()).filter(Boolean) : [];
    const targetAccountIdsEarly = payload.targetAccountIds && typeof payload.targetAccountIds === 'object' ? payload.targetAccountIds : {};
    const isPrivateOnly = Boolean(payload.privateOnly);
    const shouldEnforceXunleiKeywordDir = payload.enforceXunleiKeywordDir !== false;
    if (targets.includes('xunlei') && !isPrivateOnly && shouldEnforceXunleiKeywordDir) {
      const xlCheck = pool.validateXunleiPublishPreflight({
        accountId: String(targetAccountIdsEarly.xunlei || '').trim(),
        privateOnly: isPrivateOnly,
        enforceKeywordDir: true,
        allowUnconfiguredXunleiKeyword: Boolean(payload.allowUnconfiguredXunleiKeyword),
      });
      if (!xlCheck.ok) {
        return {
          ok: false,
          code: xlCheck.code || 'XUNLEI_KEYWORD_DIR_REQUIRED',
          message: xlCheck.message,
          localDeleted: false,
          reclaimedBytes: 0,
        };
      }
    }
    const targetBrandPlans = new Map();
    for (const provider of targets) {
      targetBrandPlans.set(
        provider,
        brandKit.resolveAttachPlan({
          scene: 'local_ingest',
          override: payload.attachBrandKit,
          provider,
          privateOnly: isPrivateOnly,
          assetIds: payload.brandKitAssetIds || null,
          placement: payload.brandKitPlacement || '',
        })
      );
    }

    const sourceIsDir = fs.statSync(localPath).isDirectory();
    // 仅当用户显式开启 packZip === true 且未开启防吞重打包（repackage.enabled）时才打包普通 ZIP；防吞重打包已自行生成归档/分卷目录，绝不叠加二次 packZip！
    const repackageEnabled = Boolean(payload.repackage && typeof payload.repackage === 'object' && payload.repackage.enabled);
    let shouldPackZip = Boolean(payload.packZip === true && !repackageEnabled);

    // 预初始化全部目标网盘的逐盘实时状态（若为增量补跑，完整保留先前已成功的盘回执）
    const previousPerProvider =
      payload.previousPerProvider && typeof payload.previousPerProvider === 'object' ? payload.previousPerProvider : {};
    const livePerProvider = {};
    for (const [prevP, prevInfo] of Object.entries(previousPerProvider)) {
      if (prevInfo && prevInfo.ok === true) {
        livePerProvider[prevP] = { ...prevInfo };
      }
    }
    for (const tp of targets) {
      livePerProvider[tp] = {
        provider: tp,
        ok: false,
        status: 'waiting',
        progress: 0,
        shareUrl: '',
        passcode: '',
        accountId: '',
        remotePath: '',
        code: 'WAITING',
        message: '排队等待上传',
      };
    }
    const displayTargets = Array.isArray(payload.originalTargetProviders) && payload.originalTargetProviders.length > 0
      ? [...new Set([...payload.originalTargetProviders, ...targets])]
      : [...new Set([...Object.keys(livePerProvider), ...targets])];

    const stagingRoot = path.join(dataDir, 'tmp-brand-stage', `ing_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
    let uploadArtifactPath = localPath;
    let effectiveLocalUploadDir = localPath;
    let effectiveSourceIsDir = sourceIsDir;
    let repackageInfo = null;
    let brandedZipInfo = null;
    let brandedZipMeta = [];
    let zipInfo = null;
    const brandKitAttached = [];
    const brandKitWarnings = [];
    const uploadResults = [];
    const createdLinks = [];
    let googleBackupStatus = 'none';
    let googleBackupPath = '';

    try {
      if (payload.repackage && typeof payload.repackage === 'object' && payload.repackage.enabled) {
        report({
          progress: 55,
          stage: 'repackaging_anti_swallow',
          targetProviders: targets,
          perProvider: livePerProvider,
        });
        const repackOutDir = path.join(stagingRoot, 'repackaged');
        const repRes = await repackageLocalTarget({
          sourcePath: localPath,
          outputDir: repackOutDir,
          archiveName: payload.repackage.archiveName || payload.title || scan.name,
          format: payload.repackage.format || 'zip',
          password: payload.repackage.password || '',
          doubleLayerPassword: payload.repackage.doubleLayerPassword || '',
          splitVolumeBytes: Number(payload.repackage.splitVolumeBytes || 0),
          generateReadme: payload.repackage.generateReadme !== false,
          includeOuterPasswordInSidecar: Boolean(payload.repackage.includeOuterPasswordInSidecar),
          readmeCustomNote: payload.repackage.readmeCustomNote || '',
          excludeAdFiles: payload.cleanAds !== false,
          disguiseMkv: Boolean(payload.repackage.disguiseMkv),
          confirmMkvRisk: Boolean(payload.repackage.confirmMkvRisk),
          execFileFn: options.execFileFn,
          rootDir: repoRoot,
          dataDir,
        });
        if (!repRes.ok) {
          return {
            ok: false,
            code: repRes.code || 'REPACKAGE_FAILED',
            message: repRes.message || '防吞重打包失败',
            riskWarning: repRes.riskWarning || '',
            localDeleted: false,
            reclaimedBytes: 0,
          };
        }
        repackageInfo = repRes;
        shouldPackZip = false;
        if (repRes.outputFiles.length > 1 || repRes.sidecarReadmePath) {
          effectiveLocalUploadDir = repRes.outputDir;
          effectiveSourceIsDir = true;
          uploadArtifactPath = repRes.outputDir;
        } else {
          effectiveSourceIsDir = false;
          uploadArtifactPath = repRes.primaryArchivePath;
        }
      }

      if (shouldPackZip && !repackageInfo) {
        report({
          progress: 60,
          stage: 'packing_zip',
          targetProviders: targets,
          perProvider: livePerProvider,
        });
        const firstBrandedPlan = [...targetBrandPlans.values()].find((p) => p?.shouldAttach);
        const needsCleanZip =
          !firstBrandedPlan ||
          targets.length === 0 ||
          targets.some((p) => !targetBrandPlans.get(p)?.shouldAttach && (p !== 'google_drive' || payload.packZip));

        if (needsCleanZip) {
          zipInfo = createZipArchive({ sourcePath: localPath, excludeAdFiles: payload.cleanAds !== false });
          uploadArtifactPath = zipInfo.outputZipPath;
        }
        if (firstBrandedPlan) {
          fs.mkdirSync(stagingRoot, { recursive: true });
          const baseZipName = `${path.basename(localPath, path.extname(localPath))}_brand_archive.zip`;
          const outBrandedZip = path.join(stagingRoot, baseZipName);
          const { extraEntries, attachedMeta } = brandKit.buildZipEntriesFromPlan(firstBrandedPlan);
          brandedZipInfo = createZipArchive({
            sourcePath: localPath,
            outputZipPath: outBrandedZip,
            excludeAdFiles: payload.cleanAds !== false,
            extraEntries,
          });
          brandedZipMeta = attachedMeta;
          if (!zipInfo) {
            uploadArtifactPath = brandedZipInfo.outputZipPath;
          }
        }
      }

      const targetAccountIds = payload.targetAccountIds && typeof payload.targetAccountIds === 'object' ? payload.targetAccountIds : {};
      const uploadBasePct = shouldPackZip ? 68 : 30;
      const uploadSpanPct = 95 - uploadBasePct;

      for (let i = 0; i < targets.length; i++) {
        if (ctx?.isCancelled()) {
          return {
            ok: false,
            code: 'CANCELLED',
            message: '任务已取消，已保护本地源文件不被删除',
            uploadResults,
            perProvider: livePerProvider,
            brandKitAttached,
            brandKitWarnings,
            localDeleted: false,
            reclaimedBytes: 0,
          };
        }
        const provider = targets[i];
        const targetBrandPlan = targetBrandPlans.get(provider) || { shouldAttach: false, assets: [] };
        livePerProvider[provider] = {
          ...livePerProvider[provider],
          status: 'uploading',
          progress: 0,
          code: 'UPLOADING',
          message: '正在上传中',
        };
        const providerStartPct = uploadBasePct + Math.round((i / Math.max(1, targets.length)) * uploadSpanPct);
        report({
          progress: providerStartPct,
          stage: `uploading_${provider}`,
          targetProviders: targets,
          currentProvider: provider,
          currentFile: path.basename(localPath),
          fileIndex: 1,
          fileTotal: sourceIsDir && !shouldPackZip ? scan.totalFiles : 1,
          perProvider: livePerProvider,
          speedBps: 0,
        });

        const useBrandedZip = Boolean(shouldPackZip && targetBrandPlan.shouldAttach && brandedZipInfo?.outputZipPath);
        const targetFile =
          provider === 'google_drive' && !payload.packZip && !repackageInfo && !targetBrandPlan.shouldAttach
            ? localPath
            : useBrandedZip
              ? brandedZipInfo.outputZipPath
              : uploadArtifactPath;
        const inlineBrandPlan = !useBrandedZip && targetBrandPlan.shouldAttach ? targetBrandPlan : null;
        const defaultRemoteDir =
          payload.remoteDir ||
          (provider === 'google_drive' ? 'HeyangPan_ColdBackup' : '/HeyangPan_Archive');

        const uploadStartAt = Date.now();
        let up;
        try {
          if (effectiveSourceIsDir && !shouldPackZip && provider !== 'google_drive') {
            up = await pool.uploadLocalDirectory({
              localDir: effectiveLocalUploadDir,
              provider,
              accountId: String(targetAccountIds[provider] || '').trim(),
              remoteDir: defaultRemoteDir,
              folderName: payload.folderName || path.basename(localPath),
              createShare: true,
              title: payload.title || scan.name,
              cleanAds: payload.cleanAds !== false,
              brandKitPlan: inlineBrandPlan,
              attachGeiliTokenDir: payload.attachGeiliTokenDir,
              geiliTokenDirName: payload.geiliTokenDirName || '',
              enforceXunleiKeywordDir: shouldEnforceXunleiKeywordDir,
              allowUnconfiguredXunleiKeyword: Boolean(payload.allowUnconfiguredXunleiKeyword),
              isCancelled: () => Boolean(ctx?.isCancelled?.()),
              onProgress: (p) => {
                const pPct = Math.min(100, Math.max(0, Number(p?.percent || 0)));
                const overall = uploadBasePct + Math.round(((i + pPct / 100) / Math.max(1, targets.length)) * uploadSpanPct);
                const speedBps = Number(p?.speedBps || 0);
                livePerProvider[provider] = {
                  ...livePerProvider[provider],
                  status: 'uploading',
                  progress: pPct,
                  currentFile: p?.currentFile || '',
                  fileIndex: Number(p?.fileIndex || 0),
                  fileTotal: Number(p?.fileTotal || scan.totalFiles || 0),
                };
                report({
                  progress: Math.min(95, overall),
                  stage: `uploading_${provider}`,
                  speedBps,
                  targetProviders: targets,
                  currentProvider: provider,
                  currentFile: p?.currentFile || '',
                  fileIndex: Number(p?.fileIndex || 0),
                  fileTotal: Number(p?.fileTotal || scan.totalFiles || 0),
                  perProvider: livePerProvider,
                });
              },
            });
          } else {
            up = await pool.uploadLocalFile({
              localPath: targetFile,
              provider,
              accountId: String(targetAccountIds[provider] || '').trim(),
              remoteDir: defaultRemoteDir,
              createShare: provider !== 'google_drive',
              title: payload.title || scan.name,
              brandKitPlan: inlineBrandPlan,
              attachGeiliTokenDir: payload.attachGeiliTokenDir,
              geiliTokenDirName: payload.geiliTokenDirName || '',
              enforceXunleiKeywordDir: shouldEnforceXunleiKeywordDir,
              allowUnconfiguredXunleiKeyword: Boolean(payload.allowUnconfiguredXunleiKeyword),
              onProgress: (p) => {
                const pPct = Math.min(100, Math.max(0, Number(p?.percent || 0)));
                const overall = uploadBasePct + Math.round(((i + pPct / 100) / Math.max(1, targets.length)) * uploadSpanPct);
                const elapsed = Math.max(0.05, (Date.now() - uploadStartAt) / 1000);
                const speedBps = Number(p?.speedBps || (p?.uploadedBytes ? Math.round(Number(p.uploadedBytes) / elapsed) : 0));
                livePerProvider[provider] = {
                  ...livePerProvider[provider],
                  status: 'uploading',
                  progress: pPct,
                };
                report({
                  progress: Math.min(95, overall),
                  stage: `uploading_${provider}`,
                  speedBps,
                  targetProviders: targets,
                  currentProvider: provider,
                  currentFile: path.basename(targetFile),
                  fileIndex: 1,
                  fileTotal: 1,
                  perProvider: livePerProvider,
                });
              },
            });
          }
        } catch (err) {
          // 单盘异常绝不中断其余网盘上传
          up = { ok: false, provider, code: 'UPLOAD_EXCEPTION', message: String(err?.message || err || '上传异常') };
        }
        up = up && typeof up === 'object' ? { provider, ...up } : { provider, ok: false, code: 'UPLOAD_FAILED', message: '上传失败' };
        uploadResults.push(up);

        const okFlag = Boolean(up && up.ok && up.verified !== false);
        const isSavedNoShare = Boolean(okFlag && provider !== 'google_drive' && !up?.share?.shareUrl && (up?.savedNoShare || up?.shareError));
        const classifiedNoShare = isSavedNoShare ? classifySavedNoShareError(up?.shareError || up, provider) : null;
        const isDailyLimitNoShare = Boolean(classifiedNoShare?.code === 'ALIYUN_SHARE_DAILY_LIMIT');
        const isExtForbiddenNoShare = Boolean(classifiedNoShare?.code === 'ALIYUN_SHARE_EXT_FORBIDDEN');
        const isRealNameNoShare = Boolean(classifiedNoShare?.needRealName);
        const savedNoShareMsg = isDailyLimitNoShare
          ? classifiedNoShare.message
          : isExtForbiddenNoShare
            ? '已存盘（阿里禁分享此后缀）'
            : isRealNameNoShare
              ? '已存盘（待实名建链）'
              : `已存盘（建链失败：${String(up?.shareError?.message || up?.shareError?.code || '未返回公开分享链')}）`;
        const savedNoShareReason = isDailyLimitNoShare
          ? 'saved_no_share_daily_limit'
          : isExtForbiddenNoShare
            ? 'saved_no_share_ext_forbidden'
            : isRealNameNoShare
              ? 'saved_no_share_need_realname'
              : String(up?.shareError?.code || 'saved_no_share_share_failed');
        const savedNoShareCode = classifiedNoShare?.code || up?.shareError?.code || 'SAVED_NO_SHARE';
        const providerRemotePath = up?.remotePath || up?.upload?.remote_path || '';
        livePerProvider[provider] = {
          provider,
          ok: okFlag,
          status: okFlag ? (isSavedNoShare ? 'saved_no_share' : 'succeeded') : 'failed',
          savedNoShare: isSavedNoShare,
          needRealName: isRealNameNoShare,
          progress: 100,
          shareUrl: up?.share?.shareUrl || '',
          passcode: up?.share?.passcode || '',
          accountId: up?.accountId || '',
          remotePath: providerRemotePath,
          code: okFlag ? (isSavedNoShare ? savedNoShareCode : 'OK') : up?.code || 'UPLOAD_FAILED',
          message: okFlag
            ? isSavedNoShare
              ? savedNoShareMsg
              : '上传并校验成功'
            : up?.message || '上传失败',
        };
        report({
          progress: Math.min(95, uploadBasePct + Math.round(((i + 1) / Math.max(1, targets.length)) * uploadSpanPct)),
          stage: `uploading_${provider}`,
          targetProviders: targets,
          currentProvider: provider,
          perProvider: livePerProvider,
          speedBps: 0,
        });

        if (up?.ok) {
          if (useBrandedZip) {
            brandKitAttached.push(
              ...brandedZipMeta.map((m) => ({ ...m, provider, mode: 'zip_embedded' }))
            );
          } else if (Array.isArray(up.brandKitAttached) && up.brandKitAttached.length > 0) {
            brandKitAttached.push(
              ...up.brandKitAttached.map((m) => ({ ...m, provider, mode: 'remote_dir' }))
            );
          }
          if (Array.isArray(up.brandKitWarnings) && up.brandKitWarnings.length > 0) {
            brandKitWarnings.push(...up.brandKitWarnings);
          }
        }
        if (up?.ok && up.share?.shareUrl) {
          createdLinks.push({
            provider,
            shareUrl: up.share.shareUrl,
            passcode: up.share.passcode || '',
            clipboardToken: up.share.clipboardToken || up.share.clipboard_token || '',
            accountId: up.accountId || '',
            remotePath: providerRemotePath,
            status: 'alive',
            alive: true,
          });
        } else if (isSavedNoShare) {
          createdLinks.push({
            provider,
            shareUrl: '',
            passcode: '',
            accountId: up.accountId || '',
            remotePath: providerRemotePath,
            status: 'saved_no_share',
            savedNoShare: true,
            alive: null,
            isVoid: false,
            lastReason: savedNoShareReason,
          });
        }
        if (up?.ok && provider === 'google_drive') {
          googleBackupStatus = 'backed_up';
          googleBackupPath = providerRemotePath;
        }
      }

      const succeededCount = uploadResults.filter((r) => r && r.ok && r.verified !== false).length;
      const failedCount = uploadResults.length - succeededCount;
      const allTargetsSucceeded = targets.length === 0 || failedCount === 0;
      const isPartial = !allTargetsSucceeded && succeededCount > 0;

      // 铁律 1~5 综合门禁：上传校验全部通过 + 无其他并发任务占用同一/父子目录后，才允许执行本地源文件安全删除（同时将全部品牌配套件母本加入不可删保护清单！）
      const effectiveProtectedRoots = [...protectedRoots, ...brandKit.getProtectedPaths()];
      let cleanupReport = { deleted: false, reclaimedBytes: 0, code: 'DELETE_DISABLED', message: '未开启上传后自动删源' };
      if (deleteLocalAfterUpload) {
        report({ progress: 96, stage: 'verifying_and_cleaning_local' });
        const currentTaskId = String(ctx?.task?.id || '').trim();
        const activeOtherTasks = [
          ...tasks.listTasks({ status: 'running', limit: 200 }),
          ...tasks.listTasks({ status: 'queued', limit: 200 }),
        ].filter((t) => t && t.id !== currentTaskId);
        const activeTaskPaths = activeOtherTasks
          .map((t) => ({
            taskId: t.id,
            title: t.title || '',
            status: t.status,
            path: String(t.payload?.path || t.payload?.dirPath || t.payload?.localPath || t.payload?.targetPath || '').trim(),
          }))
          .filter((x) => Boolean(x.path));
        cleanupReport = safeDeleteVerifiedLocalSource({
          targetPath: localPath,
          preSnapshot,
          uploadResults,
          expectedProviders: targets,
          enabled: true,
          cleanupEmptyDirs,
          stopCleanupAtDir: payload.stopCleanupAtDir || hotFolder.dir || '',
          protectedRoots: effectiveProtectedRoots,
          extraArtifactsToDelete: zipInfo?.outputZipPath ? [zipInfo.outputZipPath] : [],
          activeTaskPaths,
        });

        if (cleanupReport.deleted) {
          const prevReclaimed = Number(db.getPreference('reclaimedBytesTotal') || 0);
          const nextReclaimed = prevReclaimed + Number(cleanupReport.reclaimedBytes || 0);
          db.setPreference('reclaimedBytesTotal', nextReclaimed);
          db.logAudit({
            actor: payload.fromHotFolder ? 'hotfolder' : 'user',
            action: 'local.source.deleted',
            target: localPath,
            detail: {
              reclaimedBytes: cleanupReport.reclaimedBytes,
              reclaimedBytesTotal: nextReclaimed,
              deletedFilesCount: cleanupReport.deletedFilesCount,
              cleanedEmptyDirs: cleanupReport.cleanedEmptyDirs,
              remoteReceipts: cleanupReport.remoteReceipts,
            },
          });
          eventBus.emit('topology.pulse', {
            type: 'local_reclaimed',
            path: localPath,
            localDeleted: true,
            reclaimedBytes: cleanupReport.reclaimedBytes,
            reclaimedBytesTotal: nextReclaimed,
          });
        } else {
          db.logAudit({
            actor: payload.fromHotFolder ? 'hotfolder' : 'user',
            action: 'local.source.delete_blocked',
            target: localPath,
            detail: { code: cleanupReport.code, message: cleanupReport.message },
          });
        }
      }

      let libraryItem = null;
      if (payload.saveToLibrary !== false) {
        const candidateIngestTitle = String(payload.title || scan.name).trim();
        const mergeTargetId =
          String(payload.mergeIntoLibraryItemId || '').trim() ||
          (payload.dedupeByTitle === true && candidateIngestTitle
            ? library.findItemIdByNormalizedTitle(candidateIngestTitle)
            : '');
        if (mergeTargetId) {
          libraryItem = library.mergeLinksToItem(mergeTargetId, {
            links: createdLinks,
            googleBackupStatus,
            googleBackupPath,
            localPath: cleanupReport.deleted ? '' : undefined,
          });
        }
        if (!libraryItem) {
          libraryItem = library.createItem({
            title: candidateIngestTitle,
            category: payload.category || scan.primaryCategory,
            sourceType: 'local_ingest',
            localPath: cleanupReport.deleted ? '' : (zipInfo ? zipInfo.outputZipPath : localPath),
            sizeBytes: repackageInfo
              ? repackageInfo.totalSizeBytes
              : (brandedZipInfo || zipInfo)
                ? (brandedZipInfo || zipInfo).sizeBytes
                : scan.totalSizeBytes,
            fileCount: scan.totalFiles,
            googleBackupStatus,
            googleBackupPath,
            links: createdLinks,
          });
        }
      }

      const perProvider = {};
      for (const [prevP, prevInfo] of Object.entries(previousPerProvider)) {
        if (prevInfo && prevInfo.ok === true) {
          perProvider[prevP] = { ...prevInfo };
        }
      }
      for (const r of uploadResults) {
        if (!r || !r.provider) continue;
        const okFlag = Boolean(r.ok && r.verified !== false);
        const isSavedNoShare = Boolean(okFlag && r.provider !== 'google_drive' && !r.share?.shareUrl && (r.savedNoShare || r.shareError));
        const classifiedNoShare = isSavedNoShare ? classifySavedNoShareError(r.shareError || r, r.provider) : null;
        const isDailyLimitNoShare = Boolean(classifiedNoShare?.code === 'ALIYUN_SHARE_DAILY_LIMIT');
        const isExtForbiddenNoShare = Boolean(classifiedNoShare?.code === 'ALIYUN_SHARE_EXT_FORBIDDEN');
        const isRealNameNoShare = Boolean(classifiedNoShare?.needRealName);
        perProvider[r.provider] = {
          provider: r.provider,
          ok: okFlag,
          status: okFlag ? (isSavedNoShare ? 'saved_no_share' : 'succeeded') : 'failed',
          savedNoShare: isSavedNoShare,
          needRealName: isRealNameNoShare,
          progress: 100,
          shareUrl: r.share?.shareUrl || '',
          passcode: r.share?.passcode || '',
          accountId: r.accountId || '',
          remotePath: r.remotePath || r.upload?.remote_path || '',
          code: okFlag ? (isSavedNoShare ? (classifiedNoShare?.code || r.shareError?.code || 'SAVED_NO_SHARE') : 'OK') : r.code || 'UPLOAD_FAILED',
          message: okFlag
            ? isSavedNoShare
              ? isDailyLimitNoShare
                ? classifiedNoShare.message
                : isExtForbiddenNoShare
                  ? '已存盘（阿里禁分享此后缀）'
                  : isRealNameNoShare
                    ? '已存盘（待实名建链）'
                    : `已存盘（建链失败：${String(r.shareError?.message || r.shareError?.code || '未返回公开分享链')}）`
              : '上传并校验成功'
            : r.message || '上传失败',
        };
      }

      const mergedEntries = Object.values(perProvider);
      const mergedSucceededCount = mergedEntries.filter((e) => e && e.ok === true).length;
      const mergedFailedCount = mergedEntries.filter((e) => !e || e.ok !== true).length;
      const effectiveAllSucceeded = targets.length === 0 ? allTargetsSucceeded : mergedFailedCount === 0 && allTargetsSucceeded;
      const effectiveIsPartial = !effectiveAllSucceeded && mergedSucceededCount > 0;

      const localDeleteProtection = {
        enabled: deleteLocalAfterUpload,
        deleted: Boolean(cleanupReport.deleted),
        blocked: Boolean(deleteLocalAfterUpload && !cleanupReport.deleted),
        code: cleanupReport.code || (deleteLocalAfterUpload ? 'DELETE_BLOCKED' : 'DELETE_DISABLED'),
        reason: cleanupReport.message || '',
        reclaimedBytes: Number(cleanupReport.reclaimedBytes || 0),
      };

      const terminalStatus = effectiveAllSucceeded ? 'completed' : effectiveIsPartial ? 'partial' : 'failed';
      const finalPayload = {
        ok: effectiveAllSucceeded || effectiveIsPartial,
        partial: effectiveIsPartial,
        allTargetsSucceeded: effectiveAllSucceeded,
        status: terminalStatus,
        code: effectiveAllSucceeded ? 'OK' : effectiveIsPartial ? 'PARTIAL_SUCCESS' : 'UPLOAD_FAILED',
        message: effectiveAllSucceeded
          ? cleanupReport.deleted
            ? `全部网盘上传校验通过，已安全删除本地源并释放 ${cleanupReport.reclaimedBytes} 字节`
            : payload.retryOfTaskId
              ? '失败盘增量补传已全部完成，并已合并回原资料库条目'
              : '本地加工与上传已完成'
          : effectiveIsPartial
            ? deleteLocalAfterUpload
              ? `部分网盘上传成功（${mergedSucceededCount}/${displayTargets.length}），其余网盘失败；循环腾空间 4 道防误删锁已自动拦截，本地源文件 100% 完好保留`
              : `部分网盘上传成功（${mergedSucceededCount}/${displayTargets.length}），请查看逐盘回执`
            : deleteLocalAfterUpload
              ? `全部目标网盘上传失败，循环腾空间 4 道防误删锁已自动拦截，本地源文件完好保留（${cleanupReport.message}）`
              : '目标网盘上传失败，请检查号池状态后重试',
        targetProviders: displayTargets,
        retriedProviders: payload.retryOfTaskId ? targets : undefined,
        retryOfTaskId: payload.retryOfTaskId || '',
        preserveStructure: Boolean(sourceIsDir && !shouldPackZip),
        scan: {
          name: scan.name,
          primaryCategory: scan.primaryCategory,
          totalFiles: scan.totalFiles,
          totalSizeBytes: scan.totalSizeBytes,
          below800MbWarning: Boolean(scan.totalSizeBytes > 0 && scan.totalSizeBytes < VIP_REVENUE_THRESHOLD_BYTES),
        },
        below800MbWarning: Boolean(scan.totalSizeBytes > 0 && scan.totalSizeBytes < VIP_REVENUE_THRESHOLD_BYTES),
        xunleiKeywordDirVerified: uploadResults.some((r) => Boolean(r?.xunleiKeywordDirVerified)),
        quarkClipboardToken: String(
          createdLinks.find((l) => l.provider === 'quark' && l.clipboardToken)?.clipboardToken || ''
        ),
        repackageInfo,
        cleanedAds,
        mergedVideos,
        zipInfo: brandedZipInfo || zipInfo,
        brandKitAttached,
        brandKitWarnings,
        uploadResults,
        perProvider,
        links: createdLinks,
        libraryItem,
        localDeleted: Boolean(cleanupReport.deleted),
        reclaimedBytes: Number(cleanupReport.reclaimedBytes || 0),
        reclaimedBytesTotal: Number(db.getPreference('reclaimedBytesTotal') || 0),
        localDeleteProtection,
        deletePolicy: {
          requested: deleteLocalAfterUpload,
          stableSeconds,
          cleanupEmptyDirs,
          code: cleanupReport.code,
          message: cleanupReport.message,
          remoteReceipts: cleanupReport.remoteReceipts || [],
        },
      };
      report({
        progress: 100,
        speedBps: 0,
        stage: terminalStatus,
        targetProviders: displayTargets,
        perProvider,
      });
      return finalPayload;
    } finally {
      // 始终清理本次临时装配目录，零残留且绝不触碰用户原目录或品牌母本
      try {
        if (fs.existsSync(stagingRoot)) {
          fs.rmSync(stagingRoot, { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    }
  };

  /** 智能双轨单条目转存/跨盘桥接并自动聚合多盘链路至同一条资料库记录 */
  const executeDualTrackRelayItem = async (it = {}, payload = {}, { onProgress = null, isCancelled = () => false } = {}) => {
    const shareUrl = String(it.shareUrl || it.url || payload.shareUrl || payload.url || '').trim();
    const passcode = String(it.passcode ?? payload.passcode ?? '').trim();
    const rawTargets = Array.isArray(it.targetProviders) && it.targetProviders.length > 0
      ? it.targetProviders
      : Array.isArray(payload.targetProviders) && payload.targetProviders.length > 0
        ? payload.targetProviders
        : it.provider || payload.provider
          ? [it.provider || payload.provider]
          : [];
    const coldBackupGoogle = Boolean(it.coldBackupGoogle ?? payload.coldBackupGoogle);
    const attachBrandKit = it.attachBrandKit !== undefined ? it.attachBrandKit : payload.attachBrandKit;
    const targetAccountIds =
      it.targetAccountIds && typeof it.targetAccountIds === 'object'
        ? it.targetAccountIds
        : payload.targetAccountIds && typeof payload.targetAccountIds === 'object'
          ? payload.targetAccountIds
          : null;

    const res = await crossDiskBridge.bridgeShareToTargets({
      shareUrl,
      passcode,
      sourceProvider: it.sourceProvider || it.provider || '',
      targetProviders: rawTargets,
      targetAccountIds,
      selectedFids: Array.isArray(it.selectedFids) ? it.selectedFids : Array.isArray(payload.selectedFids) ? payload.selectedFids : [],
      coldBackupGoogle,
      title: it.title || payload.title || '',
      cleanAds: payload.cleanAds !== false,
      attachBrandKit,
      brandKitAssetIds: it.brandKitAssetIds || payload.brandKitAssetIds || null,
      brandKitPlacement: it.brandKitPlacement || payload.brandKitPlacement || '',
      attachGeiliTokenDir: it.attachGeiliTokenDir !== undefined ? it.attachGeiliTokenDir : payload.attachGeiliTokenDir,
      geiliTokenDirName: it.geiliTokenDirName ?? payload.geiliTokenDirName ?? '',
      enforceXunleiKeywordDir: (it.enforceXunleiKeywordDir ?? payload.enforceXunleiKeywordDir) !== false,
      allowUnconfiguredXunleiKeyword: Boolean(
        it.allowUnconfiguredXunleiKeyword ?? payload.allowUnconfiguredXunleiKeyword
      ),
      privateOnly: Boolean(it.privateOnly || payload.privateOnly),
      bridgeCacheMode: it.bridgeCacheMode ?? payload.bridgeCacheMode ?? '',
      bridgeDiskThresholdGb: it.bridgeDiskThresholdGb ?? payload.bridgeDiskThresholdGb,
      bridgeTempDir: it.bridgeTempDir ?? payload.bridgeTempDir ?? '',
      onProgress,
      isCancelled,
    });

    if (res.ok && payload.saveToLibrary !== false) {
      const normalizeTextList = (val) => {
        if (Array.isArray(val)) return [...new Set(val.map((x) => String(x || '').trim()).filter(Boolean))];
        if (typeof val === 'string' && val.trim()) {
          return [...new Set(val.split(/[,，;\n]+/).map((x) => x.trim()).filter(Boolean))];
        }
        return [];
      };
      const incomingTags = normalizeTextList(it.tags ?? payload.tags);
      const incomingAliases = normalizeTextList(it.aliases ?? payload.aliases);
      const incomingSummary = String(it.summary ?? payload.summary ?? '').trim();
      const mergedMeta = {
        ...(payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta) ? payload.meta : {}),
        ...(it.meta && typeof it.meta === 'object' && !Array.isArray(it.meta) ? it.meta : {}),
      };
      const canonicalSrcUrl = shareUrl ? canonicalizeShareUrl(shareUrl) : '';
      const srcProvider = String(
        it.sourceProvider || it.provider || payload.provider || (shareUrl ? detectNetdiskProvider(shareUrl) : '') || ''
      ).trim().toLowerCase();
      const srcLabel = String(it.source || payload.source || it.sourceName || payload.sourceName || '').trim();
      const srcId = String(it.sourceId || payload.sourceId || '').trim();
      if (canonicalSrcUrl && !mergedMeta.sourceShareUrl) mergedMeta.sourceShareUrl = canonicalSrcUrl;
      if (srcProvider && srcProvider !== 'unknown' && !mergedMeta.sourceProvider) mergedMeta.sourceProvider = srcProvider;
      if (srcLabel && !mergedMeta.source) mergedMeta.source = srcLabel;
      if (srcId && !mergedMeta.sourceId) mergedMeta.sourceId = srcId;
      if (canonicalSrcUrl) {
        const prevSrcUrls = Array.isArray(mergedMeta.sourceShareUrls) ? mergedMeta.sourceShareUrls : [];
        mergedMeta.sourceShareUrls = [
          ...new Set([...prevSrcUrls.map((u) => canonicalizeShareUrl(u)).filter(Boolean), canonicalSrcUrl]),
        ];
      }

      const resultLinks = Array.isArray(res.links) ? res.links : [];
      const mergeTargetId = String(it.mergeIntoLibraryItemId || payload.mergeIntoLibraryItemId || '').trim();
      const dedupeCandidates = [
        canonicalSrcUrl,
        ...resultLinks.map((l) => String(l?.shareUrl || l?.share_url || l?.url || '').trim()),
      ].filter(Boolean);
      const candidateTitle = String(it.title || payload.title || res.title || '').trim();
      const resolvedTargetId =
        mergeTargetId ||
        library.findItemIdByShareUrls(dedupeCandidates) ||
        (payload.dedupeByTitle !== false && candidateTitle ? library.findItemIdByNormalizedTitle(candidateTitle) : '') ||
        '';

      let item = null;
      if (resolvedTargetId) {
        const merged = library.mergeIntoExistingItem(resolvedTargetId, {
          tags: incomingTags,
          aliases: incomingAliases,
          summary: incomingSummary,
          meta: mergedMeta,
          sizeBytes: Number(res.sizeBytes || 0),
          fileCount: Number(res.fileCount || 0),
          googleBackupStatus: res.googleBackupStatus || 'none',
          googleBackupPath: res.googleBackupPath || '',
          links: resultLinks,
        });
        if (merged?.item) {
          item = merged.item;
          res.libraryAction = 'merged';
          eventBus.emit('library.update', { action: 'merged', itemId: item.id, mode: res.mode });
        }
      }
      if (!item) {
        item = library.createItem({
          title: it.title || payload.title || res.title || '跨盘同步资料',
          category: it.category || payload.category || '',
          tags: incomingTags,
          aliases: incomingAliases,
          summary: incomingSummary,
          meta: mergedMeta,
          sourceType: res.mode === 'same_disk_relay' ? 'relay' : 'cross_disk_bridge',
          sizeBytes: Number(res.sizeBytes || 0),
          fileCount: Number(res.fileCount || 0),
          googleBackupStatus: res.googleBackupStatus || 'none',
          googleBackupPath: res.googleBackupPath || '',
          links: resultLinks,
        });
        res.libraryAction = 'created';
        eventBus.emit('library.update', { action: 'created', itemId: item.id, mode: res.mode });
      }
      res.libraryItem = item;
    }
    const resolvedTotalBytes = Math.max(
      0,
      Number(res.totalBytes ?? res.sizeBytes ?? res.libraryItem?.sizeBytes ?? 0)
    );
    res.totalBytes = resolvedTotalBytes;
    res.below800MbWarning = Boolean(resolvedTotalBytes > 0 && resolvedTotalBytes < 800 * 1024 * 1024);
    res.xunleiKeywordDirVerified = Boolean(res.xunleiKeywordDirVerified);
    res.quarkClipboardToken = String(
      res.quarkClipboardToken ||
        (Array.isArray(res.links)
          ? res.links.find((l) => l.provider === 'quark' && l.clipboardToken)?.clipboardToken
          : '') ||
        ''
    );
    return res;
  };

  tasks.registerExecutor('local_ingest', runLocalIngestPipeline);
  tasks.registerExecutor('batch_relay', async (payload = {}, ctx) => {
    const items = Array.isArray(payload.items) ? payload.items : [];
    const results = [];
    const previousPerProvider =
      payload.previousPerProvider && typeof payload.previousPerProvider === 'object' ? payload.previousPerProvider : {};
    const liveTaskResult = {
      perProvider: {},
    };
    for (const [prevP, prevInfo] of Object.entries(previousPerProvider)) {
      if (prevInfo && prevInfo.ok === true) {
        liveTaskResult.perProvider[prevP] = { ...prevInfo };
      }
    }

    for (let i = 0; i < items.length; i++) {
      if (ctx.isCancelled()) return { ok: false, code: 'CANCELLED', message: '批量转存/跨盘桥接任务已取消', results };
      if (ctx.isPaused()) return { ok: true, paused: true, message: '任务已暂停', results };
      const it = items[i];
      const basePct = Math.round((i / Math.max(1, items.length)) * 95);
      const spanPct = Math.max(1, Math.round(95 / Math.max(1, items.length)));
      ctx.report({ progress: basePct, stage: `relaying_${i + 1}_of_${items.length}` });

      const res = await executeDualTrackRelayItem(it, payload, {
        isCancelled: () => ctx.isCancelled() || ctx.isPaused(),
        onProgress: (p = {}) => {
          const inner = Math.min(100, Math.max(0, Number(p.progress || 0)));
          const overall = Math.min(98, basePct + Math.round((inner / 100) * spanPct));
          if (p.perProvider && typeof p.perProvider === 'object') {
            liveTaskResult.perProvider = { ...liveTaskResult.perProvider, ...p.perProvider };
          }
          if (p.transferMode) liveTaskResult.transferMode = p.transferMode;
          if (p.downloadProgress) liveTaskResult.downloadProgress = { ...p.downloadProgress };
          if (p.diskPeakBytes !== undefined) {
            liveTaskResult.diskPeakBytes = Number(p.diskPeakBytes || 0);
            liveTaskResult.localDiskPeakBytes = Number(p.diskPeakBytes || 0);
          }
          if (p.notice) liveTaskResult.notice = String(p.notice);
          ctx.report({
            progress: overall,
            stage: p.stage || `relaying_${i + 1}_of_${items.length}`,
            speedBps: Number(p.speedBps || 0),
            ...(Array.isArray(p.targetProviders) ? { targetProviders: p.targetProviders } : {}),
            ...(p.currentProvider !== undefined ? { currentProvider: p.currentProvider } : {}),
            ...(p.currentFile !== undefined ? { currentFile: p.currentFile } : {}),
            ...(p.fileIndex !== undefined ? { fileIndex: p.fileIndex } : {}),
            ...(p.fileTotal !== undefined ? { fileTotal: p.fileTotal } : {}),
            perProvider: liveTaskResult.perProvider,
            result: { ...liveTaskResult },
          });
        },
      });
      results.push({ input: it, ...res });
    }
    const aggregateBatchRelaySummary = (resultsList, totalItems) => {
      const succeeded = resultsList.filter((r) => r.ok).length;
      const allLinks = [];
      const allTrackResults = [];
      const allErrors = [];
      const mergedPerProvider = {};
      for (const [prevP, prevInfo] of Object.entries(previousPerProvider)) {
        if (prevInfo && prevInfo.ok === true) {
          mergedPerProvider[prevP] = { ...prevInfo };
        }
      }
      let hasAnyPartialItem = false;
      let maxLocalDiskPeakBytes = 0;
      const seenTransferModes = new Set();

      for (const r of resultsList) {
        if (r.partial || r.code === 'PARTIAL_SUCCESS') hasAnyPartialItem = true;
        if (Number(r.localDiskPeakBytes || 0) > maxLocalDiskPeakBytes) {
          maxLocalDiskPeakBytes = Number(r.localDiskPeakBytes || 0);
        }
        if (r.transferMode) seenTransferModes.add(r.transferMode);
        if (Array.isArray(r.links)) allLinks.push(...r.links);
        if (Array.isArray(r.trackResults)) allTrackResults.push(...r.trackResults);
        if (Array.isArray(r.errors)) allErrors.push(...r.errors);
        if (r.perProvider && typeof r.perProvider === 'object') {
          for (const [prov, info] of Object.entries(r.perProvider)) {
            const prev = mergedPerProvider[prov];
            if (!prev || (!prev.ok && info.ok) || (prev.ok && !info.ok)) {
              mergedPerProvider[prov] = prev && prev.ok && !info.ok
                ? { ...info, partial: true, message: `${prev.message || '部分成功'}；${info.message || '部分失败'}` }
                : { ...info };
            }
          }
        }
      }

      const overallTransferMode = seenTransferModes.has('staged_disk_parallel')
        ? 'staged_disk_parallel'
        : seenTransferModes.has('rolling_file_cache')
          ? 'rolling_file_cache'
          : seenTransferModes.has('zero_disk_stream')
            ? 'zero_disk_stream'
            : seenTransferModes.has('zero_disk_instant')
              ? 'zero_disk_instant'
              : 'same_disk_instant';

      const mergedEntries = Object.values(mergedPerProvider);
      const anyMergedOk = mergedEntries.some((e) => e && e.ok === true);
      const anyMergedFail = mergedEntries.some((e) => !e || e.ok !== true);
      const ok = succeeded > 0 || anyMergedOk || totalItems === 0;
      const partial = ok && totalItems > 0 && (succeeded < totalItems || hasAnyPartialItem || allErrors.length > 0 || anyMergedFail);
      const code = !ok
        ? resultsList[0]?.code || 'ALL_RELAY_FAILED'
        : partial
          ? 'PARTIAL_SUCCESS'
          : 'OK';
      const errBrief = allErrors
        .slice(0, 3)
        .map((e) => `${e.provider ? `${e.provider}: ` : ''}${e.message || e.code || '失败'}`)
        .join('；');
      const message = !ok
        ? resultsList[0]?.message || '批量转存/跨盘桥接全部失败'
        : partial
          ? `批量双轨同步部分成功（${succeeded}/${totalItems} 项产出链路，存在失败目标：${errBrief || '详见逐盘回执'}）`
          : payload.retryOfTaskId
            ? '失败盘增量补同步已全部完成，并已合并回原资料库条目'
            : `批量双轨同步完成：成功 ${succeeded}/${totalItems} 项`;

      const displayTargets = Array.isArray(payload.originalTargetProviders) && payload.originalTargetProviders.length > 0
        ? [...new Set([...payload.originalTargetProviders, ...Object.keys(mergedPerProvider)])]
        : [...new Set([...(Array.isArray(payload.targetProviders) ? payload.targetProviders : []), ...Object.keys(mergedPerProvider)])];
      const firstLibItem = resultsList.find((r) => r?.libraryItem)?.libraryItem || null;

      return {
        ok,
        partial,
        allTargetsSucceeded: ok && !partial,
        code,
        message,
        targetProviders: displayTargets,
        retryOfTaskId: payload.retryOfTaskId || '',
        libraryItem: firstLibItem,
        transferMode: overallTransferMode,
        localDiskPeakBytes: maxLocalDiskPeakBytes,
        preserveStructure: true,
        total: totalItems,
        succeeded,
        failedCount: allErrors.length,
        links: allLinks,
        perProvider: mergedPerProvider,
        targetResults: allTrackResults,
        trackResults: allTrackResults,
        errors: allErrors,
        results: resultsList,
      };
    };

    return aggregateBatchRelaySummary(results, items.length);
  });

  tasks.registerExecutor('cloud_cross_disk', async (payload = {}, ctx) => {
    const sourceAccountId = String(payload.sourceAccountId || '').trim();
    const rawItems = Array.isArray(payload.items) && payload.items.length > 0
      ? payload.items
      : Array.isArray(payload.entries)
        ? payload.entries
        : [];
    const wantShareLinks = payload.createShareLinks !== false;
    const previousPerProvider =
      payload.previousPerProvider && typeof payload.previousPerProvider === 'object' ? payload.previousPerProvider : {};

    const liveTaskResult = {
      fromProvider: String(payload.sourceProvider || payload.fromProvider || '').trim().toLowerCase(),
      sourceProvider: String(payload.sourceProvider || payload.fromProvider || '').trim().toLowerCase(),
      sourceAccountId,
      perProvider: {},
    };
    for (const [prevKey, prevInfo] of Object.entries(previousPerProvider)) {
      if (prevInfo && prevInfo.ok === true) {
        liveTaskResult.perProvider[prevKey] = { ...prevInfo };
      }
    }

    const srcRow = sourceAccountId ? pool.getAccountRow(sourceAccountId) : null;
    const srcProvider = String(srcRow?.provider || payload.sourceProvider || '').trim().toLowerCase();
    if (srcProvider) {
      liveTaskResult.fromProvider = srcProvider;
      liveTaskResult.sourceProvider = srcProvider;
    }

    // 若 03 资料库已存在相同源指纹且已有有效源盘公开链，补传新网盘时避免重复调用源盘 createShareLink
    let existingSourceItemId = String(payload.mergeIntoLibraryItemId || '').trim();
    if (!existingSourceItemId && sourceAccountId && rawItems.length > 0) {
      existingSourceItemId = library.findItemIdBySourceFingerprint(sourceAccountId, rawItems) || '';
    }
    let skipSourceShareCreation = Boolean(payload.skipSourceShareCreation);
    if (!skipSourceShareCreation && existingSourceItemId && srcProvider) {
      const existingLibItem = library.getItem(existingSourceItemId);
      if (
        existingLibItem &&
        Array.isArray(existingLibItem.links) &&
        existingLibItem.links.some(
          (l) =>
            l &&
            l.provider === srcProvider &&
            (!l.accountId || l.accountId === sourceAccountId) &&
            l.shareUrl &&
            l.status !== 'dead' &&
            !l.isVoid
        )
      ) {
        skipSourceShareCreation = true;
      }
    }

    const res = await crossDiskBridge.bridgeOwnedEntriesToTargets({
      ...payload,
      sourceAccountId,
      items: rawItems,
      createShareLinks: wantShareLinks,
      skipSourceShareCreation,
      previousPerProvider,
      isCancelled: () => ctx.isCancelled() || ctx.isPaused(),
      onProgress: (p = {}) => {
        if (p.perProvider && typeof p.perProvider === 'object') {
          liveTaskResult.perProvider = { ...liveTaskResult.perProvider, ...p.perProvider };
        }
        if (p.transferMode) liveTaskResult.transferMode = p.transferMode;
        if (p.downloadProgress) liveTaskResult.downloadProgress = { ...p.downloadProgress };
        if (p.diskPeakBytes !== undefined) {
          liveTaskResult.diskPeakBytes = Number(p.diskPeakBytes || 0);
          liveTaskResult.localDiskPeakBytes = Number(p.diskPeakBytes || 0);
        }
        if (p.notice) liveTaskResult.notice = String(p.notice);
        ctx.report({
          progress: Math.min(98, Math.max(0, Number(p.progress || 0))),
          stage: p.stage || 'cloud_cross_disk',
          speedBps: Number(p.speedBps || 0),
          ...(Array.isArray(p.targetProviders) ? { targetProviders: p.targetProviders } : {}),
          ...(p.currentProvider !== undefined ? { currentProvider: p.currentProvider } : {}),
          ...(p.currentFile !== undefined ? { currentFile: p.currentFile } : {}),
          ...(p.fileIndex !== undefined ? { fileIndex: p.fileIndex } : {}),
          ...(p.fileTotal !== undefined ? { fileTotal: p.fileTotal } : {}),
          perProvider: liveTaskResult.perProvider,
          result: { ...liveTaskResult },
        });
      },
    });

    if (res.ok && wantShareLinks && payload.saveToLibrary !== false) {
      const normalizeTextList = (val) => {
        if (Array.isArray(val)) return [...new Set(val.map((x) => String(x || '').trim()).filter(Boolean))];
        if (typeof val === 'string' && val.trim()) {
          return [...new Set(val.split(/[,，;\n]+/).map((x) => x.trim()).filter(Boolean))];
        }
        return [];
      };
      const incomingTags = normalizeTextList(payload.tags);
      const incomingAliases = normalizeTextList(payload.aliases);
      const incomingSummary = String(payload.summary || '').trim();
      const sourceEntries = Array.isArray(res.sourceEntries) && res.sourceEntries.length > 0 ? res.sourceEntries : rawItems;
      const sourceFingerprint = buildOwnedSourceFingerprint(sourceAccountId, sourceEntries);
      const mergedMeta = {
        ...(payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta) ? payload.meta : {}),
        sourceAccountId,
        sourceProvider: res.sourceProvider || srcProvider,
        sourceEntries,
        ...(sourceFingerprint ? { sourceFingerprint } : {}),
        collectionCount: Array.isArray(res.subItems) ? res.subItems.length : 0,
        lastIndexedAt: new Date().toISOString(),
      };
      const resultLinks = Array.isArray(res.links) ? res.links : [];
      const dedupeUrls = resultLinks.map((l) => String(l?.shareUrl || l?.share_url || l?.url || '').trim()).filter(Boolean);
      const resolvedTargetId =
        String(payload.mergeIntoLibraryItemId || '').trim() ||
        library.findItemIdBySourceFingerprint(sourceAccountId, sourceEntries) ||
        library.findItemIdByShareUrls(dedupeUrls) ||
        '';

      let item = null;
      if (resolvedTargetId) {
        const merged = library.mergeIntoExistingItem(resolvedTargetId, {
          tags: incomingTags,
          aliases: incomingAliases,
          summary: incomingSummary,
          subItems: res.subItems || [],
          meta: mergedMeta,
          sizeBytes: Number(res.sizeBytes || 0),
          fileCount: Number(res.fileCount || 0),
          googleBackupStatus: res.googleBackupStatus || 'none',
          googleBackupPath: res.googleBackupPath || '',
          links: resultLinks,
        });
        if (merged?.item) {
          item = merged.item;
          res.libraryAction = 'merged';
          eventBus.emit('library.update', { action: 'merged', itemId: item.id, mode: 'owned_cross_disk' });
        }
      }
      if (!item) {
        item = library.createItem({
          title: payload.title || res.title || '自有跨盘资料',
          category: payload.category || '',
          tags: incomingTags,
          aliases: incomingAliases,
          summary: incomingSummary,
          subItems: res.subItems || [],
          meta: mergedMeta,
          sourceType: 'cloud_cross_disk',
          sizeBytes: Number(res.sizeBytes || 0),
          fileCount: Number(res.fileCount || 0),
          googleBackupStatus: res.googleBackupStatus || 'none',
          googleBackupPath: res.googleBackupPath || '',
          links: resultLinks,
        });
        res.libraryAction = 'created';
        eventBus.emit('library.update', { action: 'created', itemId: item.id, mode: 'owned_cross_disk' });
      }
      res.libraryItem = item;
    }

    // 合并之前已成功网盘回执（用于 /tasks/:id/retry-failed 增量补跑）
    const mergedPerProvider = {};
    for (const [prevKey, prevInfo] of Object.entries(previousPerProvider)) {
      if (prevInfo && prevInfo.ok === true) mergedPerProvider[prevKey] = { ...prevInfo };
    }
    if (res.perProvider && typeof res.perProvider === 'object') {
      for (const [k, v] of Object.entries(res.perProvider)) {
        mergedPerProvider[k] = { ...v };
      }
    }
    const mergedVals = Object.values(mergedPerProvider);
    const anyMergedOk = mergedVals.some((x) => x && x.ok === true);
    const anyMergedFail = mergedVals.some((x) => !x || x.ok !== true);
    const finalOk = Boolean(res.ok || anyMergedOk);
    const finalPartial = Boolean(finalOk && (res.partial || anyMergedFail));
    const displayTargets =
      Array.isArray(payload.originalTargetProviders) && payload.originalTargetProviders.length > 0
        ? [...new Set([...payload.originalTargetProviders, ...(res.targetProviders || [])])]
        : [...new Set([...(res.targetProviders || []), ...mergedVals.map((v) => v?.provider).filter(Boolean)])];

    return {
      ...res,
      ok: finalOk,
      partial: finalPartial,
      allTargetsSucceeded: finalOk && !finalPartial,
      code: !finalOk ? res.code || 'BRIDGE_FAILED' : finalPartial ? 'PARTIAL_SUCCESS' : 'OK',
      fromProvider: res.sourceProvider || srcProvider,
      sourceProvider: res.sourceProvider || srcProvider,
      sourceAccountId,
      targetProviders: displayTargets,
      perProvider: mergedPerProvider,
      retryOfTaskId: payload.retryOfTaskId || '',
      message:
        payload.retryOfTaskId && finalOk && !finalPartial
          ? '失败网盘增量补跑已全部完成，并已合并回原资料库条目'
          : res.message,
    };
  });

  function configureHotFolder(opts = {}) {
    const pref = db.getPreference('hotFolder') || {};
    const isCycle = opts.mode === 'cycle';
    const wantEnabled = opts.enabled !== undefined ? Boolean(opts.enabled) : isCycle ? true : !hotFolder.enabled;
    const dir = String(opts.dir ?? opts.dirPath ?? opts.path ?? pref.dir ?? '').trim();
    const pollIntervalSec = Math.max(2, Number(opts.pollIntervalSec ?? pref.pollIntervalSec ?? 15));
    const deleteLocalAfterUpload =
      opts.deleteLocalAfterUpload !== undefined
        ? Boolean(opts.deleteLocalAfterUpload)
        : isCycle
          ? true
          : Boolean(pref.deleteLocalAfterUpload ?? db.getPreference('deleteLocalAfterUpload'));
    const stableSeconds = Math.max(
      0,
      Number(opts.stableSeconds ?? opts.localStableSeconds ?? pref.stableSeconds ?? db.getPreference('localStableSeconds') ?? 10)
    );
    const cleanupEmptyDirs =
      opts.cleanupEmptyDirs !== undefined
        ? Boolean(opts.cleanupEmptyDirs)
        : pref.cleanupEmptyDirs !== false;
    const targetProviders = Array.isArray(opts.targetProviders)
      ? opts.targetProviders.map((p) => String(p).trim().toLowerCase()).filter(Boolean)
      : Array.isArray(pref.targetProviders)
        ? pref.targetProviders
        : [];
    const autoUpload =
      opts.autoUpload !== undefined
        ? Boolean(opts.autoUpload)
        : isCycle
          ? targetProviders.length > 0
          : Boolean(pref.autoUpload);

    if (!wantEnabled) {
      const stopped = hotFolder.stop();
      db.updatePreferences({
        hotFolder: {
          ...pref,
          enabled: false,
          dir,
          deleteLocalAfterUpload,
          stableSeconds,
          cleanupEmptyDirs,
          autoUpload,
          targetProviders,
        },
      });
      return { ok: true, ...stopped, spaceStats: getSpaceStats(dir) };
    }

    if (!dir) {
      return { ok: false, message: '开启热文件夹前必须指定本地目录 dir' };
    }

    const started = hotFolder.start({
      dir,
      pollIntervalSec,
      stableSeconds,
      deleteLocalAfterUpload,
      cleanupEmptyDirs,
      autoUpload,
      targetProviders,
      scanExisting: Boolean(opts.scanExisting || opts.scanNow),
    });

    if (started.ok) {
      db.updatePreferences({
        hotFolder: {
          ...pref,
          enabled: true,
          dir: started.dir,
          pollIntervalSec,
          deleteLocalAfterUpload,
          stableSeconds,
          cleanupEmptyDirs,
          autoUpload,
          targetProviders,
        },
      });
      if (isCycle) {
        db.updatePreferences({
          deleteLocalAfterUpload,
          localStableSeconds: stableSeconds,
          autoCleanupEmptyDirs: cleanupEmptyDirs,
        });
      }
      const detectedNow = opts.scanNow || opts.scanExisting ? hotFolder.pollOnce() : [];
      return {
        ...started,
        detectedNow,
        spaceStats: getSpaceStats(started.dir),
      };
    }
    return started;
  }

  const agent = new PanAgentRuntime({
    db,
    vault,
    pool,
    searchGateway,
    library,
    tasks,
    hotFolder,
    crossDiskBridge,
    fileManager,
    promoManager,
    brandKit,
    notifier,
    backupManager,
    eventBus,
    httpClient: options.httpClient,
    ingestHandler: async (args) => {
      const task = tasks.createTask({
        type: 'local_ingest',
        title: `本地加工上传：${args.title || path.basename(args.path || '文件')}`,
        payload: args,
      });
      return { ok: true, queued: true, task };
    },
    spaceStatsHandler: async () => getSpaceStats(),
    cycleFolderHandler: async (args) => configureHotFolder(args),
  });

  // 如果偏好里开启了热文件夹且目录有效，自动恢复监听
  const hotPref = db.getPreference('hotFolder');
  if (hotPref?.enabled && hotPref.dir && fs.existsSync(hotPref.dir)) {
    hotFolder.start({
      dir: hotPref.dir,
      pollIntervalSec: hotPref.pollIntervalSec || 15,
      stableSeconds: hotPref.stableSeconds ?? db.getPreference('localStableSeconds') ?? 10,
      deleteLocalAfterUpload: Boolean(hotPref.deleteLocalAfterUpload ?? db.getPreference('deleteLocalAfterUpload')),
      cleanupEmptyDirs: hotPref.cleanupEmptyDirs !== false,
      autoUpload: Boolean(hotPref.autoUpload),
      targetProviders: Array.isArray(hotPref.targetProviders) ? hotPref.targetProviders : [],
    });
  }

  // 加载显式示例演示数据（带明确 isDemo=true 标签，一键可清空，绝不伪造可用外网凭据）
  function seedDemoData() {
    clearDemoData();
    const demoItems = [
      {
        title: '【演示】Python 办公自动化与数据处理完整课件（含源码与PPT）',
        aliases: ['Python自动化课件', '数据分析实战'],
        category: 'courseware',
        tags: ['演示数据', 'Python', '课件', 'PPT'],
        summary: '本条为显式演示数据，展示多网盘聚合、别名检索与推广文案生成，可随时一键清空。',
        sizeBytes: 386 * 1024 * 1024,
        fileCount: 42,
        googleBackupStatus: 'backed_up',
        googleBackupPath: 'HeyangPan_ColdBackup/demo-python-courseware',
        isDemo: true,
        links: [
          { provider: 'quark', shareUrl: 'https://pan.quark.cn/s/demo0001python', passcode: 'hy01', status: 'unchecked' },
          { provider: 'baidu', shareUrl: 'https://pan.baidu.com/s/1demo0001python', passcode: 'py88', status: 'unchecked' },
        ],
      },
      {
        title: '【演示】企业年终述职与商业计划书精选 PPT 模板合集',
        aliases: ['述职PPT', 'BP模板'],
        category: 'ppt',
        tags: ['演示数据', 'PPT', '办公模板'],
        summary: '显式演示数据，演示多盘分发与健康状态巡检。',
        sizeBytes: 215 * 1024 * 1024,
        fileCount: 28,
        googleBackupStatus: 'none',
        isDemo: true,
        links: [
          { provider: 'quark', shareUrl: 'https://pan.quark.cn/s/demo0002pptpack', passcode: 'hy02', status: 'unchecked' },
          { provider: 'uc', shareUrl: 'https://drive.uc.cn/s/demo0002pptpack', passcode: 'uc22', status: 'unchecked' },
        ],
      },
      {
        title: '【演示】开源剪辑与 FFmpeg 批处理效率工具箱',
        aliases: ['FFmpeg工具包', '效率工具'],
        category: 'toolkit',
        tags: ['演示数据', '工具包', '音视频'],
        summary: '显式演示数据，演示工具包品类与多盘映射。',
        sizeBytes: 512 * 1024 * 1024,
        fileCount: 16,
        googleBackupStatus: 'backed_up',
        googleBackupPath: 'HeyangPan_ColdBackup/demo-toolkit',
        isDemo: true,
        links: [
          { provider: 'aliyun', shareUrl: 'https://www.alipan.com/s/demo0003toolkit', passcode: 'al03', status: 'unchecked' },
          { provider: '123pan', shareUrl: 'https://www.123pan.com/s/demo0003toolkit', passcode: '1234', status: 'unchecked' },
        ],
      },
    ];
    const created = demoItems.map((it) => library.createItem(it));
    eventBus.emit('library.update', { action: 'demo_seeded', count: created.length });
    return { ok: true, isDemo: true, seededCount: created.length, items: created };
  }

  function clearDemoData() {
    const infoItems = db.db.prepare('DELETE FROM library_items WHERE is_demo = 1').run();
    const infoAccounts = db.db.prepare('DELETE FROM pool_accounts WHERE is_demo = 1').run();
    eventBus.emit('library.update', { action: 'demo_cleared' });
    return {
      ok: true,
      clearedLibraryItems: Number(infoItems.changes || 0),
      clearedPoolAccounts: Number(infoAccounts.changes || 0),
    };
  }

  /** 核心统一 API 分发器（与传输层无关，Node HTTP 与 Web Fetch 共用） */
  async function dispatchApi({ method, apiPath, query, body, headers, remoteAddress, isLoopbackOverride = null }) {
    const reqHeaders = normalizeHeaders(headers);
    const isLoopback =
      isLoopbackOverride === true ? true : isLoopbackOverride === false ? false : isLoopbackAddress(remoteAddress, reqHeaders);
    const currentDeployMode = deployMode !== 'local' ? deployMode : db.getPreference('deployMode') || deployMode;

    // 鉴权门禁（PAN_ACCESS_TOKEN 全局门禁，以及非本机局域网/公网访问时的 mobileAccessToken 门禁，放行 /health）
    if (apiPath !== '/health') {
      const authHeader = reqHeaders.authorization || '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const headerToken = reqHeaders['x-pan-token'] || '';
      const queryToken = query.get('token') || query.get('access_token') || '';
      const suppliedToken = bearer || headerToken || queryToken;

      if (accessToken) {
        if (suppliedToken !== accessToken && !(remoteAccess.isRemoteEnabled() && remoteAccess.verifyRemoteToken(suppliedToken))) {
          return makeJsonResponse({ ok: false, code: 'UNAUTHORIZED', message: '访问令牌无效或缺失，请提供正确的 PAN_ACCESS_TOKEN' }, 401);
        }
      } else if (!isLoopback && remoteAccess.isRemoteEnabled() && remoteAccess.getActiveMobileToken()) {
        if (!remoteAccess.verifyRemoteToken(suppliedToken)) {
          return makeJsonResponse(
            { ok: false, code: 'REMOTE_TOKEN_REQUIRED', message: '远程手机访问鉴权失败，请重新扫描桌面端手机操控二维码或核对访问令牌' },
            401
          );
        }
      }
    }

    try {
      // 1. 健康检查
      if (method === 'GET' && apiPath === '/health') {
        const [ffmpegTools, rcloneInfo] = await Promise.all([
          detectFfmpegTools({ rootDir: repoRoot, dataDir, execFileFn: options.execFileFn }),
          detectRcloneBinary({ rootDir: repoRoot, dataDir, execFileFn: options.execFileFn }),
        ]);
        const bundledPaths = resolveBundledPaths(repoRoot, dataDir);
        const isBundledNode =
          fs.existsSync(bundledPaths.node) &&
          (process.platform === 'win32'
            ? path.resolve(process.execPath).toLowerCase() === path.resolve(bundledPaths.node).toLowerCase()
            : path.resolve(process.execPath) === path.resolve(bundledPaths.node));
        const isoGate = isolationVault.assertAccessAllowed({ remoteAddress, headers: reqHeaders, deployMode: currentDeployMode });
        return makeJsonResponse({
          ok: true,
          status: 'healthy',
          service: 'heyang-pan-workbench',
          productName: '禾杨云盘工坊',
          version: WORKBENCH_VERSION,
          deployMode: currentDeployMode,
          isLoopback,
          isolationAvailable: isoGate.ok,
          isolationUnlocked: isoGate.ok ? isolationVault.isUnlocked() : false,
          vaultUnlocked: isoGate.ok ? isolationVault.isUnlocked() : false,
          isolation: {
            loopback: isLoopback,
            available: isoGate.ok,
            unlocked: isoGate.ok ? isolationVault.isUnlocked() : false,
          },
          authEnabled: Boolean(accessToken),
          hotFolder: hotFolder.getStatus(),
          tools: {
            node: {
              installed: true,
              version: process.versions.node,
              binary: process.execPath,
              bundled: isBundledNode,
            },
            ffmpeg: ffmpegTools.ffmpeg,
            ffprobe: ffmpegTools.ffprobe,
            rclone: rcloneInfo,
          },
          stats: db.getStats(),
          timestamp: nowIso(),
        });
      }

      // 1.5 本机目录与文件可视化浏览（仅本机或已通过管理员鉴权的会话可用）
      if (method === 'GET' && apiPath === '/system/fs/browse') {
        const rawTarget = String(query.get('path') || '').trim();
        const mode = String(query.get('mode') || 'all').trim().toLowerCase() === 'dirs' ? 'dirs' : 'all';
        const extRaw = String(query.get('ext') || '').trim();
        const allowedExts = extRaw
          ? new Set(
              extRaw
                .split(',')
                .map((s) => s.trim().toLowerCase())
                .filter(Boolean)
                .map((s) => (s.startsWith('.') ? s : `.${s}`))
            )
          : null;

        const roots = [];
        if (process.platform === 'win32') {
          for (let code = 65; code <= 90; code++) {
            const drive = `${String.fromCharCode(code)}:\\`;
            try {
              if (fs.existsSync(drive)) {
                roots.push({ name: `${String.fromCharCode(code)}:`, path: drive, isDir: true });
              }
            } catch {
              // ignore inaccessible drive
            }
          }
        } else {
          roots.push({ name: '/', path: '/', isDir: true });
        }

        const homeDir = os.homedir();
        const shortcuts = [];
        for (const sc of [
          { name: '桌面', p: path.join(homeDir, 'Desktop') },
          { name: '下载', p: path.join(homeDir, 'Downloads') },
          { name: '文档', p: path.join(homeDir, 'Documents') },
          { name: '用户主目录', p: homeDir },
        ]) {
          try {
            if (sc.p && fs.existsSync(sc.p) && fs.statSync(sc.p).isDirectory()) {
              shortcuts.push({ name: sc.name, path: sc.p, isDir: true });
            }
          } catch {
            // ignore
          }
        }

        if (!rawTarget) {
          return makeJsonResponse({
            ok: true,
            currentPath: '',
            parentPath: '',
            mode,
            roots,
            shortcuts,
            entries: roots.map((r) => ({ name: r.name, path: r.path, isDir: true, sizeBytes: 0, ext: '', updatedAt: '' })),
          });
        }

        let resolvedPath = path.resolve(rawTarget);
        try {
          if (!fs.existsSync(resolvedPath)) {
            return makeJsonResponse({ ok: false, code: 'PATH_NOT_FOUND', message: `目录不存在: ${resolvedPath}`, roots, shortcuts }, 404);
          }
          const st = fs.statSync(resolvedPath);
          if (!st.isDirectory()) {
            resolvedPath = path.dirname(resolvedPath);
          }
        } catch (err) {
          return makeJsonResponse({ ok: false, code: 'PATH_INACCESSIBLE', message: `无权访问路径: ${err?.message || err}`, roots, shortcuts }, 403);
        }

        const parsedRoot = path.parse(resolvedPath).root;
        const parentPath = resolvedPath === parsedRoot ? '' : path.dirname(resolvedPath);
        const entries = [];
        try {
          const dirents = fs.readdirSync(resolvedPath, { withFileTypes: true });
          for (const d of dirents) {
            const fullPath = path.join(resolvedPath, d.name);
            let isDir = d.isDirectory();
            let sizeBytes = 0;
            let updatedAt = '';
            try {
              const st = fs.statSync(fullPath);
              isDir = st.isDirectory();
              sizeBytes = isDir ? 0 : Number(st.size || 0);
              updatedAt = st.mtime ? st.mtime.toISOString() : '';
            } catch {
              // 无权限访问的系统条目（如 System Volume Information）静默跳过，绝不抛 500
              continue;
            }
            if (mode === 'dirs' && !isDir) continue;
            const ext = isDir ? '' : path.extname(d.name).toLowerCase();
            if (!isDir && allowedExts && allowedExts.size > 0 && !allowedExts.has(ext)) continue;
            entries.push({ name: d.name, path: fullPath, isDir, sizeBytes, ext, updatedAt });
            if (entries.length >= 600) break;
          }
        } catch (err) {
          return makeJsonResponse({ ok: false, code: 'READ_DIR_FAILED', message: `无法读取目录内容: ${err?.message || err}`, currentPath: resolvedPath, parentPath, roots, shortcuts }, 403);
        }

        entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, 'zh-CN'));
        return makeJsonResponse({
          ok: true,
          currentPath: resolvedPath,
          parentPath,
          mode,
          roots,
          shortcuts,
          entries,
        });
      }

      // 2. 偏好设置（/preferences、/settings 及专用跨盘缓存策略端点 /settings/bridge，自动支持 /api 与 /api/pan-workbench 双前缀）
      const buildBridgeSettingsPayload = () => {
        const cfg = normalizeBridgeConfig({
          db,
          dataDir,
          protectedRoots,
          getDiskSpaceFn: options.getDiskSpaceFn,
        });
        return {
          ok: true,
          bridgeCacheMode: cfg.bridgeCacheMode,
          bridgeDiskThresholdGb: cfg.bridgeDiskThresholdGb,
          thresholdBytes: cfg.thresholdBytes,
          bridgeTempDir: cfg.bridgeTempDir,
          resolvedTempDir: cfg.resolvedTempDir,
          defaultTempDir: cfg.defaultTempDir,
          freeDiskBytes: cfg.freeDiskBytes,
          freeDiskText: cfg.freeDiskText,
          totalDiskBytes: cfg.totalDiskBytes,
          totalDiskText: cfg.totalDiskText,
          minThresholdGb: cfg.minThresholdGb,
          maxThresholdGb: cfg.maxThresholdGb,
          safetyMarginBytes: cfg.safetyMarginBytes,
        };
      };

      const validateAndNormalizeBridgePatch = (patchObj) => {
        if (patchObj.bridgeCacheMode !== undefined) {
          const modeVal = String(patchObj.bridgeCacheMode || '').trim().toLowerCase();
          if (!BRIDGE_CACHE_MODES.includes(modeVal)) {
            return {
              ok: false,
              message: `bridgeCacheMode 仅支持 ${BRIDGE_CACHE_MODES.join(' | ')}`,
            };
          }
          patchObj.bridgeCacheMode = modeVal;
        }
        if (patchObj.bridgeDiskThresholdGb !== undefined) {
          const numVal = Number(patchObj.bridgeDiskThresholdGb);
          if (!Number.isFinite(numVal) || numVal < MIN_BRIDGE_DISK_THRESHOLD_GB || numVal > MAX_BRIDGE_DISK_THRESHOLD_GB) {
            return {
              ok: false,
              message: `bridgeDiskThresholdGb 必须为 ${MIN_BRIDGE_DISK_THRESHOLD_GB} ~ ${MAX_BRIDGE_DISK_THRESHOLD_GB} GB 之间的数字`,
            };
          }
          patchObj.bridgeDiskThresholdGb = Math.round(numVal * 100) / 100;
        }
        if (patchObj.bridgeTempDir !== undefined) {
          const check = validateBridgeTempDir(patchObj.bridgeTempDir, { protectedRoots, dataDir });
          if (!check.ok) {
            return { ok: false, code: check.code || 'INVALID_BRIDGE_TEMP_DIR', message: check.message };
          }
          patchObj.bridgeTempDir = check.value;
        }
        return { ok: true };
      };

      if (apiPath === '/settings/bridge') {
        if (method === 'GET') {
          return makeJsonResponse(buildBridgeSettingsPayload());
        }
        if (method === 'PUT' || method === 'PATCH') {
          const raw = body && typeof body === 'object' ? body : {};
          const patch = {};
          if (raw.bridgeCacheMode !== undefined) patch.bridgeCacheMode = raw.bridgeCacheMode;
          if (raw.bridgeDiskThresholdGb !== undefined) patch.bridgeDiskThresholdGb = raw.bridgeDiskThresholdGb;
          if (raw.bridgeTempDir !== undefined) patch.bridgeTempDir = raw.bridgeTempDir;
          const valid = validateAndNormalizeBridgePatch(patch);
          if (!valid.ok) {
            return makeJsonResponse({ ok: false, code: valid.code || 'BAD_REQUEST', message: valid.message }, 400);
          }
          if (Object.keys(patch).length > 0) {
            db.updatePreferences(patch);
          }
          return makeJsonResponse(buildBridgeSettingsPayload());
        }
      }

      if (apiPath === '/preferences' || apiPath === '/settings') {
        if (method === 'GET') {
          const sanitized = sanitizePreferencesForClient(db.getAllPreferences());
          if (apiPath === '/settings') {
            const bridgeInfo = buildBridgeSettingsPayload();
            return makeJsonResponse({
              ...bridgeInfo,
              settings: sanitized,
              preferences: sanitized,
            });
          }
          return makeJsonResponse({ ok: true, preferences: sanitized });
        }
        if (method === 'PUT' || method === 'PATCH') {
          const patch = { ...(body || {}) };
          // 只读统计字段：禁止外部请求直接伪造篡改累计已释放字节
          delete patch.reclaimedBytesTotal;
          // 封死 /preferences 旁路篡改 AI 配置：必须经由 /api/agent/config (agent.updateConfig) 分槽加密校验
          delete patch.agent;
          if (patch.skin && !['orbital', 'depot', 'prism'].includes(patch.skin)) {
            return makeJsonResponse({ ok: false, message: '皮肤仅支持 orbital | depot | prism' }, 400);
          }
          if (patch.theme && !['dark', 'light'].includes(patch.theme)) {
            return makeJsonResponse({ ok: false, message: '主题仅支持 dark | light' }, 400);
          }
          if (patch.deleteLocalAfterUpload !== undefined) {
            patch.deleteLocalAfterUpload = Boolean(patch.deleteLocalAfterUpload);
          }
          if (patch.localStableSeconds !== undefined) {
            patch.localStableSeconds = Math.max(0, Number(patch.localStableSeconds));
          }
          if (patch.autoCleanupEmptyDirs !== undefined) {
            patch.autoCleanupEmptyDirs = Boolean(patch.autoCleanupEmptyDirs);
          }
          if (patch.crossDiskMaxBytes !== undefined) {
            patch.crossDiskMaxBytes = Math.max(64 * 1024 * 1024, Number(patch.crossDiskMaxBytes));
          }
          if (patch.xunleiKeywordDir !== undefined) {
            patch.xunleiKeywordDir = sanitizeXunleiKeywordDir(patch.xunleiKeywordDir);
          }
          if (patch.complianceFilter && typeof patch.complianceFilter === 'object') {
            const curComp = db.getPreference('complianceFilter');
            const incomingCf = { ...patch.complianceFilter };
            if (incomingCf.blockXianyuCopyright !== undefined || incomingCf.xianyuCopyrightBlock !== undefined) {
              const xianyuVal =
                incomingCf.blockXianyuCopyright !== undefined
                  ? Boolean(incomingCf.blockXianyuCopyright)
                  : Boolean(incomingCf.xianyuCopyrightBlock);
              incomingCf.blockXianyuCopyright = xianyuVal;
              incomingCf.xianyuCopyrightBlock = xianyuVal;
            }
            patch.complianceFilter = {
              ...(curComp && typeof curComp === 'object' ? curComp : {}),
              ...incomingCf,
            };
          }
          const bridgeValid = validateAndNormalizeBridgePatch(patch);
          if (!bridgeValid.ok) {
            return makeJsonResponse({ ok: false, code: bridgeValid.code || 'BAD_REQUEST', message: bridgeValid.message }, 400);
          }
          if (patch.opc && typeof patch.opc === 'object' && patch.opc.token !== undefined) {
            const rawTok = String(patch.opc.token || '').trim();
            patch.opc = {
              ...patch.opc,
              tokenEnc: rawTok ? vault.encrypt(rawTok) : '',
              tokenHint: rawTok ? buildCredentialHint(rawTok) : '',
            };
            delete patch.opc.token;
          }
          const updated = db.updatePreferences(patch);
          const sanitized = sanitizePreferencesForClient(updated);
          if (apiPath === '/settings') {
            const bridgeInfo = buildBridgeSettingsPayload();
            return makeJsonResponse({
              ...bridgeInfo,
              settings: sanitized,
              preferences: sanitized,
            });
          }
          return makeJsonResponse({ ok: true, preferences: sanitized });
        }
      }

      // 3. 搜索源管理
      if (apiPath === '/sources') {
        if (method === 'GET') {
          return makeJsonResponse({ ok: true, sources: searchGateway.listSources() });
        }
        if (method === 'POST') {
          const payload = { ...(body || {}) };
          if (payload.siteLoginSessionId && !String(payload.cookie || '').trim()) {
            const capturedCookie = browserLogin.getCapturedCustomSiteCookie(payload.siteLoginSessionId, { consume: true });
            if (!capturedCookie) {
              return makeJsonResponse(
                { ok: false, code: 'SITE_LOGIN_SESSION_EXPIRED', message: '网站登录态会话已过期或已使用，请重新点击「打开网站一键登录」提取登录态' },
                400
              );
            }
            payload.cookie = capturedCookie;
          }
          delete payload.siteLoginSessionId;
          const source = searchGateway.createSource(payload);
          return makeJsonResponse({ ok: true, source }, 201);
        }
      }
      if (method === 'POST' && apiPath === '/sources/telegram/import-channels') {
        const res = searchGateway.importTelegramChannels(body || {});
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }
      if (method === 'POST' && apiPath === '/sources/detect-html') {
        let cookieForDetect = String(body?.cookie || '').trim();
        if (!cookieForDetect && body?.siteLoginSessionId) {
          cookieForDetect = browserLogin.getCapturedCustomSiteCookie(body.siteLoginSessionId, { consume: false });
        }
        if (!cookieForDetect && body?.sourceId) {
          cookieForDetect = searchGateway.getDecryptedSourceCookie(body.sourceId);
        }
        const res = await searchGateway.detectHtmlSource({
          url: body?.url || body?.searchUrlTemplate || body?.baseUrl || '',
          sampleKeyword: body?.sampleKeyword || body?.keyword || '',
          cookie: cookieForDetect,
          charset: body?.charset || 'auto',
          queryEncoding: body?.queryEncoding || 'auto',
          timeoutMs: body?.timeoutMs,
        });
        return makeJsonResponse(res, typeof res.status === 'number' ? res.status : res.ok ? 200 : 400);
      }
      // 3.1 通用个人资源站 / 会员站本机 CDP 一键辅助登录提取 Cookie（严格 127.0.0.1 回环保护）
      if (apiPath === '/sources/site-login/start' || apiPath.startsWith('/sources/site-login/')) {
        if (!isLoopback || currentDeployMode === 'server') {
          return makeJsonResponse(
            {
              ok: false,
              code: 'LOOPBACK_ONLY',
              message: '安全策略：通用网站本机一键辅助登录提取 Cookie 仅允许 127.0.0.1 / ::1 本机直连使用（服务器远程模式已禁用）',
            },
            403
          );
        }
        if (method === 'POST' && apiPath === '/sources/site-login/start') {
          const res = await browserLogin.startCustomSiteSession(body || {});
          return makeJsonResponse(res, res.ok ? 200 : typeof res.status === 'number' ? res.status : 400);
        }
        const siteQrMatch = /^\/sources\/site-login\/([^/]+)\/qr$/.exec(apiPath);
        if (siteQrMatch && method === 'GET') {
          const sid = decodeURIComponent(siteQrMatch[1]);
          const refresh = query.get('refresh') === '1' || query.get('refresh') === 'true';
          const wantRaw = query.get('raw') === '1' || query.get('raw') === 'true';
          const res = await browserLogin.captureCustomSiteQr(sid, { refresh });
          if (wantRaw && res.ok && res.buffer) {
            return makeBinaryResponse(res.buffer, res.contentType || 'image/png', 200);
          }
          const { buffer: _omitBuf, ...jsonPayload } = res;
          return makeJsonResponse(jsonPayload, typeof res.status === 'number' ? res.status : res.ok ? 200 : 400);
        }
        const siteFocusMatch = /^\/sources\/site-login\/([^/]+)\/focus$/.exec(apiPath);
        if (siteFocusMatch && method === 'POST') {
          const res = await browserLogin.focusCustomSiteSession(decodeURIComponent(siteFocusMatch[1]));
          return makeJsonResponse(res, typeof res.status === 'number' ? res.status : res.ok ? 200 : 400);
        }
        const siteClickMatch = /^\/sources\/site-login\/([^/]+)\/click$/.exec(apiPath);
        if (siteClickMatch && method === 'POST') {
          const res = await browserLogin.clickCustomSiteAt(decodeURIComponent(siteClickMatch[1]), body || {});
          return makeJsonResponse(res, typeof res.status === 'number' ? res.status : res.ok ? 200 : 400);
        }
        const siteTypeMatch = /^\/sources\/site-login\/([^/]+)\/type$/.exec(apiPath);
        if (siteTypeMatch && method === 'POST') {
          const res = await browserLogin.typeCustomSiteText(decodeURIComponent(siteTypeMatch[1]), body || {});
          return makeJsonResponse(res, typeof res.status === 'number' ? res.status : res.ok ? 200 : 400);
        }
        const siteNavMatch = /^\/sources\/site-login\/([^/]+)\/navigate$/.exec(apiPath);
        if (siteNavMatch && method === 'POST') {
          const res = await browserLogin.navigateCustomSite(decodeURIComponent(siteNavMatch[1]), body || {});
          return makeJsonResponse(res, typeof res.status === 'number' ? res.status : res.ok ? 200 : 400);
        }
        const siteExtractMatch = /^\/sources\/site-login\/([^/]+)\/extract$/.exec(apiPath);
        if (siteExtractMatch && method === 'POST') {
          const res = await browserLogin.extractCustomSiteCookieNow(decodeURIComponent(siteExtractMatch[1]));
          return makeJsonResponse(res, typeof res.status === 'number' ? res.status : res.ok ? 200 : 400);
        }
        const siteIdMatch = /^\/sources\/site-login\/([^/]+)$/.exec(apiPath);
        if (siteIdMatch) {
          const sid = decodeURIComponent(siteIdMatch[1]);
          if (method === 'GET') {
            const res = await browserLogin.getCustomSiteSessionStatus(sid);
            return makeJsonResponse(res, res.ok ? 200 : typeof res.status === 'number' ? res.status : 404);
          }
          if (method === 'DELETE') {
            const res = await browserLogin.cancelCustomSiteSession(sid);
            return makeJsonResponse(res);
          }
        }
      }
      const srcTestMatch = /^\/sources\/([^/]+)\/test$/.exec(apiPath);
      if (srcTestMatch && method === 'POST') {
        const res = await searchGateway.testSource(decodeURIComponent(srcTestMatch[1]), body || {});
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }
      const srcIdMatch = /^\/sources\/([^/]+)$/.exec(apiPath);
      if (srcIdMatch) {
        const sid = decodeURIComponent(srcIdMatch[1]);
        if (method === 'PATCH' || method === 'PUT') {
          const patch = { ...(body || {}) };
          if (patch.siteLoginSessionId && !String(patch.cookie || '').trim()) {
            const capturedCookie = browserLogin.getCapturedCustomSiteCookie(patch.siteLoginSessionId, { consume: true });
            if (!capturedCookie) {
              return makeJsonResponse(
                { ok: false, code: 'SITE_LOGIN_SESSION_EXPIRED', message: '网站登录态会话已过期或已使用，请重新点击「打开网站一键登录」提取登录态' },
                400
              );
            }
            patch.cookie = capturedCookie;
          }
          delete patch.siteLoginSessionId;
          const source = searchGateway.updateSource(sid, patch);
          return source ? makeJsonResponse({ ok: true, source }) : makeJsonResponse({ ok: false, message: '搜索源不存在' }, 404);
        }
        if (method === 'DELETE') {
          const deleted = searchGateway.deleteSource(sid);
          return deleted ? makeJsonResponse({ ok: true, deletedId: sid }) : makeJsonResponse({ ok: false, message: '搜索源不存在' }, 404);
        }
      }

      // 4. 发现搜索、测活与换链
      if (method === 'POST' && apiPath === '/discover/search') {
        const payload = body || {};
        const searchId = String(payload.searchId || '').trim();
        const res = await searchGateway.search({ ...payload, searchId });
        return makeJsonResponse(res);
      }
      if (method === 'POST' && apiPath === '/discover/resolve-detail') {
        const res = await searchGateway.resolveCustomHtmlDetail(body || {});
        return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
      }
      if (method === 'POST' && apiPath === '/discover/next-page') {
        const res = await searchGateway.searchSourceNextPage(body || {});
        return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
      }
      if (method === 'POST' && apiPath === '/discover/check-links') {
        const links = Array.isArray(body?.links) ? body.links : body?.url ? [{ url: body.url, passcode: body.passcode || '' }] : [];
        const results = await batchProbeShareLinks(links, { httpClient: options.httpClient, concurrency: Number(body?.concurrency || 5) });
        return makeJsonResponse({ ok: true, count: results.length, results });
      }
      if (method === 'POST' && apiPath === '/discover/inspect-share') {
        const res = await inspectShareContents({
          shareUrl: body?.shareUrl || body?.url || '',
          passcode: body?.passcode || body?.pwd || '',
          provider: body?.provider || '',
          dirId: body?.dirId ?? '',
          dirPath: body?.dirPath ?? '',
          keyword: body?.keyword || '',
          pool,
          httpClient: options.httpClient,
        });
        return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
      }
      if (method === 'POST' && apiPath === '/discover/relay') {
        const payload = body || {};
        if (payload.enforceXunleiKeywordDir !== false && !payload.privateOnly) {
          const checkTargets = [
            ...(Array.isArray(payload.targetProviders) ? payload.targetProviders : []),
            ...(Array.isArray(payload.items)
              ? payload.items.flatMap((it) => {
                  if (it?.privateOnly || it?.enforceXunleiKeywordDir === false || it?.allowUnconfiguredXunleiKeyword) {
                    return [];
                  }
                  return Array.isArray(it?.targetProviders) ? it.targetProviders : [it?.provider];
                })
              : [payload.provider]),
          ]
            .map((p) => String(p || '').trim().toLowerCase())
            .filter(Boolean);
          if (checkTargets.includes('xunlei')) {
            const xlAccId = String(payload.targetAccountIds?.xunlei || '').trim();
            const pre = pool.validateXunleiPublishPreflight({
              accountId: xlAccId,
              privateOnly: Boolean(payload.privateOnly),
              enforceKeywordDir: true,
              allowUnconfiguredXunleiKeyword: Boolean(payload.allowUnconfiguredXunleiKeyword),
            });
            if (!pre.ok) {
              return makeJsonResponse(pre, 400);
            }
          }
        }
        if (Array.isArray(payload.items) && payload.items.length > 0) {
          if (payload.async === true) {
            const task = tasks.createTask({
              type: 'batch_relay',
              title: `智能双轨同步 (${payload.items.length} 项)`,
              payload,
            });
            return makeJsonResponse({ ok: true, queued: true, task }, 202);
          }
          const results = [];
          for (const it of payload.items) {
            const r = await executeDualTrackRelayItem(it, payload);
            results.push({ input: it, ...r });
          }
          const succeeded = results.filter((r) => r.ok).length;
          const allErrors = results.flatMap((r) => (Array.isArray(r.errors) ? r.errors : []));
          const allLinks = results.flatMap((r) => (Array.isArray(r.links) ? r.links : []));
          const allTrackResults = results.flatMap((r) => (Array.isArray(r.trackResults) ? r.trackResults : []));
          const perProvider = {};
          for (const r of results) {
            if (r.perProvider && typeof r.perProvider === 'object') {
              Object.assign(perProvider, r.perProvider);
            }
          }
          const partial = succeeded > 0 && (succeeded < results.length || allErrors.length > 0 || results.some((r) => r.partial));
          const sumTotalBytes = results.reduce((acc, r) => acc + Math.max(0, Number(r.totalBytes ?? r.sizeBytes ?? 0)), 0);
          const batchQuarkToken =
            results.map((r) => String(r.quarkClipboardToken || '').trim()).find(Boolean) ||
            allLinks.find((l) => l.provider === 'quark' && l.clipboardToken)?.clipboardToken ||
            '';
          const batchXlVerified = results.some((r) => Boolean(r.xunleiKeywordDirVerified));
          return makeJsonResponse({
            ok: succeeded > 0,
            partial,
            allTargetsSucceeded: succeeded > 0 && !partial,
            code: succeeded === 0 ? results[0]?.code || 'ALL_RELAY_FAILED' : partial ? 'PARTIAL_SUCCESS' : 'OK',
            total: results.length,
            succeeded,
            totalBytes: sumTotalBytes,
            below800MbWarning: Boolean(sumTotalBytes > 0 && sumTotalBytes < 800 * 1024 * 1024),
            xunleiKeywordDirVerified: batchXlVerified,
            quarkClipboardToken: String(batchQuarkToken),
            links: allLinks,
            perProvider,
            targetResults: allTrackResults,
            errors: allErrors,
            message:
              succeeded > 0
                ? partial
                  ? `部分同步成功 ${succeeded}/${results.length} 项（存在失败目标：${allErrors.map((e) => e.message).join('；')}）`
                  : `成功同步 ${succeeded}/${results.length} 项`
                : results[0]?.message || '转存/跨盘桥接失败',
            results,
          });
        }

        const singlePayload = {
          ...payload,
          saveToLibrary: Boolean(payload.saveToLibrary),
        };
        const res = await executeDualTrackRelayItem(
          {
            shareUrl: payload.shareUrl || payload.url || '',
            passcode: payload.passcode || '',
            provider: payload.provider || '',
            title: payload.title || '',
            category: payload.category || '',
            tags: payload.tags,
            aliases: payload.aliases,
            summary: payload.summary,
            meta: payload.meta,
            source: payload.source || payload.sourceName || '',
            sourceId: payload.sourceId || '',
          },
          singlePayload
        );
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }

      // 5. 本地全品类加工与热文件夹
      if (method === 'POST' && apiPath === '/ingest/scan-local') {
        const target = String(body?.path || body?.dirPath || body?.targetPath || '').trim();
        if (!target) return makeJsonResponse({ ok: false, message: '请提供本地目录或文件路径 path' }, 400);
        const scan = scanLocalTarget(target, { extraAdPatterns: body?.extraAdPatterns || [] });
        const [ffmpegTools, sevenZip] = await Promise.all([
          detectFfmpegTools({ rootDir: repoRoot, dataDir, execFileFn: options.execFileFn }),
          detect7zBinary({ rootDir: repoRoot, dataDir, execFileFn: options.execFileFn }),
        ]);
        const below800MbWarning = Boolean(
          scan.totalSizeBytes > 0 && scan.totalSizeBytes < VIP_REVENUE_THRESHOLD_BYTES
        );
        const volumeTierHint = below800MbWarning
          ? '当前资源体积不足 800MB，建议拼包扩容至 >800MB 以吃满网盘 30%~35% 会员开通分成（大合集推荐 ≥10GB）'
          : scan.totalSizeBytes >= 10 * 1024 * 1024 * 1024
            ? '≥10GB 高转存大合集（黄金会员分成档）'
            : scan.totalSizeBytes >= VIP_REVENUE_THRESHOLD_BYTES
              ? '已达 >800MB 会员分成门槛'
              : '';
        return makeJsonResponse({
          ok: true,
          ...scan,
          below800MbWarning,
          volumeTierHint,
          ffmpeg: ffmpegTools,
          sevenZip,
        });
      }
      if (method === 'POST' && apiPath === '/ingest/repackage') {
        const target = String(body?.path || body?.sourcePath || body?.targetPath || '').trim();
        if (!target) return makeJsonResponse({ ok: false, code: 'SOURCE_REQUIRED', message: '请提供待重打包路径 path' }, 400);
        const res = await repackageLocalTarget({
          sourcePath: target,
          outputDir: body?.outputDir || '',
          archiveName: body?.archiveName || '',
          format: body?.format || 'zip',
          password: body?.password || '',
          doubleLayerPassword: body?.doubleLayerPassword || '',
          splitVolumeBytes: Number(body?.splitVolumeBytes || 0),
          generateReadme: body?.generateReadme !== false,
          includeOuterPasswordInSidecar: Boolean(body?.includeOuterPasswordInSidecar),
          readmeCustomNote: body?.readmeCustomNote || '',
          excludeAdFiles: body?.excludeAdFiles !== false,
          disguiseMkv: Boolean(body?.disguiseMkv),
          confirmMkvRisk: Boolean(body?.confirmMkvRisk),
          allowZipFallback: body?.allowZipFallback !== false,
          execFileFn: options.execFileFn,
          rootDir: repoRoot,
          dataDir,
        });
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }
      if (method === 'POST' && apiPath === '/ingest/clean-ads') {
        const res = cleanLocalAdFiles({
          targetPath: body?.path || body?.dirPath || body?.targetPath || '',
          files: body?.files || null,
          mode: body?.mode || 'quarantine',
        });
        return makeJsonResponse(res);
      }
      if (method === 'POST' && apiPath === '/ingest/merge-video') {
        const res = await mergeVideoSeries({
          files: body?.files || [],
          outputPath: body?.outputPath || '',
          mode: body?.mode || 'copy',
          execFileFn: options.execFileFn,
          spawnFn: options.spawnFn,
        });
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }
      if (method === 'GET' && apiPath === '/ingest/space-stats') {
        const stats = getSpaceStats(query.get('path') || '');
        return makeJsonResponse({ ok: true, ...stats });
      }
      if (method === 'POST' && apiPath === '/ingest/upload') {
        const target = String(body?.path || body?.dirPath || body?.localPath || '').trim();
        if (!target) return makeJsonResponse({ ok: false, message: '请提供待上传路径 path' }, 400);
        const uploadTargets = Array.isArray(body?.targetProviders)
          ? body.targetProviders.map((p) => String(p || '').trim().toLowerCase())
          : [];
        if (body?.enforceXunleiKeywordDir !== false && !body?.privateOnly && uploadTargets.includes('xunlei')) {
          const pre = pool.validateXunleiPublishPreflight({
            accountId: String(body?.targetAccountIds?.xunlei || '').trim(),
            privateOnly: Boolean(body?.privateOnly),
            enforceKeywordDir: true,
            allowUnconfiguredXunleiKeyword: Boolean(body?.allowUnconfiguredXunleiKeyword),
          });
          if (!pre.ok) return makeJsonResponse(pre, 400);
        }
        const task = tasks.createTask({
          type: 'local_ingest',
          title: `本地加工上传：${body?.title || path.basename(target)}`,
          payload: { ...(body || {}), path: target },
        });
        return makeJsonResponse({ ok: true, task }, 202);
      }
      if (method === 'POST' && apiPath === '/ingest/hotfolder/toggle') {
        const res = configureHotFolder(body || {});
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }

      // 6. 任务队列
      if (method === 'GET' && apiPath === '/tasks') {
        const list = tasks.listTasks({ status: query.get('status') || '', limit: Number(query.get('limit') || 100) });
        return makeJsonResponse({ ok: true, tasks: list, total: list.length });
      }
      const taskRetryFailedMatch = /^\/tasks\/([^/]+)\/retry-failed$/.exec(apiPath);
      if (taskRetryFailedMatch && method === 'POST') {
        const tid = decodeURIComponent(taskRetryFailedMatch[1]);
        const origTask = tasks.getTask(tid);
        if (!origTask) return makeJsonResponse({ ok: false, code: 'TASK_NOT_FOUND', message: '任务不存在' }, 404);
        if (!['local_ingest', 'batch_relay', 'cloud_cross_disk'].includes(origTask.type)) {
          return makeJsonResponse({ ok: false, code: 'UNSUPPORTED_TASK_TYPE', message: `任务类型 ${origTask.type} 暂不支持按失败网盘增量补跑` }, 400);
        }

        const rawPer = origTask.result?.perProvider && typeof origTask.result.perProvider === 'object'
          ? origTask.result.perProvider
          : origTask.perProvider && typeof origTask.perProvider === 'object'
            ? origTask.perProvider
            : {};
        const explicitList = Array.isArray(body?.providers)
          ? [...new Set(body.providers.map((p) => String(p || '').trim().toLowerCase()).filter(Boolean))]
          : [];
        const rawEntries = Object.entries(rawPer);
        const failedKeys = explicitList.length > 0
          ? rawEntries
              .filter(([k, info]) => {
                const kLow = String(k).trim().toLowerCase();
                const pLow = String(info?.provider || k.split('#')[0] || '').trim().toLowerCase();
                return explicitList.includes(kLow) || explicitList.includes(pLow);
              })
              .map(([k]) => k)
          : rawEntries
              .filter(([, info]) => info && (info.ok !== true || info.status === 'failed'))
              .map(([k]) => k)
              .filter(Boolean);
        const failedProviders = explicitList.length > 0 && failedKeys.length === 0
          ? explicitList
          : [...new Set(
              (failedKeys.length > 0 ? failedKeys : []).map((k) => {
                const info = rawPer[k];
                return String(info?.provider || k.split('#')[0] || '').trim().toLowerCase();
              }).filter(Boolean)
            )];

        if (failedKeys.length === 0 && failedProviders.length === 0) {
          return makeJsonResponse({
            ok: false,
            code: 'NO_FAILED_PROVIDERS',
            message: '该任务当前没有失败的网盘，无需增量补跑',
          }, 400);
        }

        const previousPerProvider = {};
        const skippedSucceededProviders = [];
        const skippedDisplayLabels = [];
        const explicitPlainBrands = new Set(explicitList.filter((x) => !x.includes('#')));
        const failedKeyLowSet = new Set(failedKeys.map((k) => String(k).trim().toLowerCase()));
        for (const [k, info] of rawEntries) {
          const kLow = String(k).trim().toLowerCase();
          const pLow = String(info?.provider || k.split('#')[0] || '').trim().toLowerCase();
          const isMatchedFailed = k.includes('#')
            ? failedKeyLowSet.has(kLow) || explicitPlainBrands.has(pLow)
            : failedKeyLowSet.has(kLow) || failedKeyLowSet.has(pLow) || failedProviders.includes(pLow);
          if (info && info.ok === true && !isMatchedFailed) {
            previousPerProvider[k] = { ...info };
            skippedSucceededProviders.push(pLow || k);
            const baseLabel = getProviderMeta(pLow)?.name || pLow || k;
            skippedDisplayLabels.push(k.includes('#') && info.accountName ? `${baseLabel}(${info.accountName})` : baseLabel);
          }
        }

        const mergeIntoLibraryItemId = String(
          origTask.result?.libraryItem?.id ||
          (Array.isArray(origTask.result?.results) ? origTask.result.results.find((r) => r?.libraryItem?.id)?.libraryItem?.id : '') ||
          origTask.payload?.mergeIntoLibraryItemId ||
          ''
        ).trim();
        const originalTargetProviders = Array.isArray(origTask.targetProviders) && origTask.targetProviders.length > 0
          ? [...new Set([...origTask.targetProviders, ...rawEntries.map(([k, info]) => info?.provider || k.split('#')[0]).filter(Boolean)])]
          : [...new Set([...rawEntries.map(([k, info]) => info?.provider || k.split('#')[0]).filter(Boolean), ...failedProviders])];

        const fmtNames = (arr) => [...new Set(arr)].map((p) => getProviderMeta(p)?.name || p).join('、');
        const failedNames = fmtNames(failedProviders);
        const skippedNames = [...new Set(skippedDisplayLabels)].join('、');

        const nextPayload = {
          ...(origTask.payload || {}),
          targetProviders: failedProviders,
          coldBackupGoogle: failedProviders.includes('google_drive'),
          originalTargetProviders,
          previousPerProvider,
          mergeIntoLibraryItemId,
          retryOfTaskId: origTask.id,
        };
        if (origTask.type === 'cloud_cross_disk') {
          const origTargetAccounts = Array.isArray(origTask.payload?.targetAccounts) ? origTask.payload.targetAccounts : [];
          const keysToRetry = failedKeys.length > 0 ? failedKeys : failedProviders;
          const retryAccounts = [];
          for (const fk of keysToRetry) {
            const info = rawPer[fk] || {};
            const prov = String(info.provider || fk.split('#')[0] || '').trim().toLowerCase();
            let accId = String(info.accountId || (fk.includes('#') ? fk.split('#')[1] : '') || '').trim();
            if (!accId && origTargetAccounts.length > 0) {
              const matched = origTargetAccounts.find((ta) => String(ta?.provider || '').toLowerCase() === prov && ta?.accountId);
              if (matched) accId = String(matched.accountId || '').trim();
            }
            if (prov || accId) retryAccounts.push({ ...(accId ? { accountId: accId } : {}), ...(prov ? { provider: prov } : {}) });
          }
          if (retryAccounts.length > 0) {
            nextPayload.targetAccounts = retryAccounts;
          }
          delete nextPayload.targetAccountIds;
        }
        if (origTask.type === 'batch_relay' && Array.isArray(origTask.payload?.items)) {
          nextPayload.items = origTask.payload.items.map((it) => ({
            ...it,
            targetProviders: failedProviders,
            coldBackupGoogle: failedProviders.includes('google_drive'),
            mergeIntoLibraryItemId: it.mergeIntoLibraryItemId || mergeIntoLibraryItemId,
          }));
        }

        const baseTitle = String(origTask.title || '任务').replace(/（补跑[^）]*）$/, '').trim();
        const childTask = tasks.createTask({
          type: origTask.type,
          title: `${baseTitle}（补跑 ${failedNames}）`,
          payload: nextPayload,
        });
        db.logAudit({
          actor: 'user',
          action: 'tasks.retry_failed',
          target: childTask.id,
          detail: { retryOfTaskId: origTask.id, failedProviders, skippedSucceededProviders, mergeIntoLibraryItemId },
        });
        return makeJsonResponse({
          ok: true,
          task: childTask,
          retryOfTaskId: origTask.id,
          failedProviders,
          skippedSucceededProviders,
          mergeIntoLibraryItemId,
          message: `仅补跑 ${failedNames}${skippedNames ? `（已跳过成功的 ${skippedNames}，结果将合并回原资料库条目）` : ''}`,
        });
      }
      const taskActionMatch = /^\/tasks\/([^/]+)\/(pause|resume|retry|cancel)$/.exec(apiPath);
      if (taskActionMatch && method === 'POST') {
        const tid = decodeURIComponent(taskActionMatch[1]);
        const action = taskActionMatch[2];
        const task =
          action === 'pause'
            ? tasks.pauseTask(tid)
            : action === 'resume'
              ? tasks.resumeTask(tid)
              : action === 'retry'
                ? tasks.retryTask(tid)
                : tasks.cancelTask(tid);
        return task ? makeJsonResponse({ ok: true, task }) : makeJsonResponse({ ok: false, message: '任务不存在' }, 404);
      }
      const taskIdMatch = /^\/tasks\/([^/]+)$/.exec(apiPath);
      if (taskIdMatch && method === 'GET') {
        const task = tasks.getTask(decodeURIComponent(taskIdMatch[1]));
        return task ? makeJsonResponse({ ok: true, task }) : makeJsonResponse({ ok: false, message: '任务不存在' }, 404);
      }

      // 7. SyncPan 资料库
      if (apiPath === '/library') {
        if (method === 'GET') {
          const res = library.listItems({
            query: query.get('q') || query.get('query') || '',
            category: query.get('category') || 'all',
            provider: query.get('provider') || '',
            health: query.get('health') || query.get('status') || '',
            limit: Number(query.get('limit') || 100),
          });
          return makeJsonResponse({ ok: true, ...res });
        }
        if (method === 'POST') {
          const item = library.createItem(body || {});
          eventBus.emit('library.update', { action: 'created', itemId: item.id });
          return makeJsonResponse({ ok: true, item }, 201);
        }
      }
      if (method === 'POST' && apiPath === '/library/import') {
        const res = library.importBatch(body || {});
        if (res.ok) eventBus.emit('library.update', { action: 'imported', count: res.importedCount });
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }
      if (method === 'POST' && apiPath === '/library/export') {
        const res = library.exportLibrary(body || {});
        return makeJsonResponse(res);
      }
      if (method === 'POST' && apiPath === '/library/check-all') {
        const res = await library.checkAllLinks(body || {});
        eventBus.emit('library.update', { action: 'health_checked', deadCount: res.deadCount });
        return makeJsonResponse(res);
      }
      if (method === 'POST' && apiPath === '/library/cleanup-dead') {
        const res = library.cleanupDeadItems(body || {});
        return makeJsonResponse(res);
      }
      if (method === 'POST' && apiPath === '/library/promo-copy') {
        const promoRes = library.generatePromoCopy(body || {});
        return makeJsonResponse(promoRes, promoRes?.ok === false ? 400 : 200);
      }
      const libHealMatch = /^\/library\/([^/]+)\/heal$/.exec(apiPath);
      if (libHealMatch && method === 'POST') {
        const res = await library.healItem(decodeURIComponent(libHealMatch[1]), body || {});
        return makeJsonResponse(res, res.code === 'ITEM_NOT_FOUND' ? 404 : 200);
      }
      const libHandoffMatch = /^\/library\/([^/]+)\/handoff-opc$/.exec(apiPath);
      if (libHandoffMatch && method === 'POST') {
        const res = await library.handoffToOpc(decodeURIComponent(libHandoffMatch[1]), body || {});
        return makeJsonResponse(res, res.code === 'ITEM_NOT_FOUND' ? 404 : 200);
      }
      if (method === 'POST' && apiPath === '/library/batch-push') {
        const res = await pushTargets.batchPushLibraryItems(body || {});
        return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
      }
      const libPushMatch = /^\/library\/([^/]+)\/push$/.exec(apiPath);
      if (libPushMatch && method === 'POST') {
        const res = await pushTargets.pushLibraryItem(decodeURIComponent(libPushMatch[1]), body || {});
        return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
      }
      if (method === 'POST' && apiPath === '/library/refresh-all-index') {
        const res = await fileManager.refreshAllLibraryIndexes(body || {});
        return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
      }
      const libRefreshIdxMatch = /^\/library\/([^/]+)\/refresh-index$/.exec(apiPath);
      if (libRefreshIdxMatch && method === 'POST') {
        const res = await fileManager.refreshLibraryItemIndex(decodeURIComponent(libRefreshIdxMatch[1]), body || {});
        return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
      }

      // 7.5 外部站点 / Webhook 多目标自定义推送中心
      if (apiPath === '/push-targets') {
        if (method === 'GET') {
          return makeJsonResponse({
            ok: true,
            targets: pushTargets.listTargets(),
            presets: PUSH_TARGET_PRESETS,
          });
        }
        if (method === 'POST') {
          const res = pushTargets.createTarget(body || {});
          return makeJsonResponse(res, res.status || (res.ok ? 201 : 400));
        }
      }
      const pushTargetTestMatch = /^\/push-targets\/([^/]+)\/test$/.exec(apiPath);
      if (pushTargetTestMatch && method === 'POST') {
        const res = await pushTargets.testTarget(decodeURIComponent(pushTargetTestMatch[1]));
        return makeJsonResponse(res, res.status || 200);
      }
      const pushTargetIdMatch = /^\/push-targets\/([^/]+)$/.exec(apiPath);
      if (pushTargetIdMatch) {
        const tid = decodeURIComponent(pushTargetIdMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const res = pushTargets.updateTarget(tid, body || {});
          return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
        }
        if (method === 'DELETE') {
          const res = pushTargets.deleteTarget(tid);
          return makeJsonResponse(res, res.status || (res.ok ? 200 : 404));
        }
      }
      const libIdMatch = /^\/library\/([^/]+)$/.exec(apiPath);
      if (libIdMatch) {
        const lid = decodeURIComponent(libIdMatch[1]);
        if (method === 'GET') {
          const item = library.getItem(lid);
          return item ? makeJsonResponse({ ok: true, item }) : makeJsonResponse({ ok: false, message: '资料不存在' }, 404);
        }
        if (method === 'PATCH' || method === 'PUT') {
          const item = library.updateItem(lid, body || {});
          return item ? makeJsonResponse({ ok: true, item }) : makeJsonResponse({ ok: false, message: '资料不存在' }, 404);
        }
        if (method === 'DELETE') {
          const ok = library.deleteItem(lid);
          return ok ? makeJsonResponse({ ok: true, deletedId: lid }) : makeJsonResponse({ ok: false, message: '资料不存在' }, 404);
        }
      }

      // 8. 8+1 号池与配额管理
      if (method === 'GET' && apiPath === '/pool/overview') {
        const overview = await pool.getOverview({ includeEnvironment: query.get('skipEnv') !== '1' });
        return makeJsonResponse({ ok: true, ...overview });
      }
      if (method === 'GET' && apiPath === '/pool/login-guides') {
        const guides = browserLogin.getLoginGuides({
          isLoopback: isLoopback && currentDeployMode !== 'server',
        });
        return makeJsonResponse(guides);
      }
      if (apiPath.startsWith('/pool/browser-login/')) {
        if (!isLoopback || currentDeployMode === 'server') {
          return makeJsonResponse(
            {
              ok: false,
              code: 'LOOPBACK_ONLY',
              message: '安全策略：本机扫码一键登录仅允许 127.0.0.1 / ::1 本机直连使用（服务器远程模式已禁用）',
            },
            403
          );
        }
        if (method === 'POST' && apiPath === '/pool/browser-login/start') {
          const res = await browserLogin.startSession(body || {});
          return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
        }
        if (method === 'GET' && apiPath === '/pool/browser-login/status') {
          const res = browserLogin.getStatus(query.get('sessionId') || query.get('id') || '');
          return makeJsonResponse(res, res.ok ? 200 : res.status || 404);
        }
        if (method === 'POST' && apiPath === '/pool/browser-login/focus') {
          const res = await browserLogin.focusSession(body?.sessionId || body?.id || query.get('sessionId') || query.get('id') || '');
          return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
        }
        if (method === 'GET' && apiPath === '/pool/browser-login/qr') {
          const sid = query.get('sessionId') || query.get('id') || '';
          const refresh = query.get('refresh') === '1' || query.get('refresh') === 'true';
          const wantRaw = query.get('raw') === '1' || query.get('raw') === 'true';
          const res = await browserLogin.captureLoginQr(sid, { refresh });
          if (wantRaw && res.ok && res.buffer) {
            return makeBinaryResponse(res.buffer, res.contentType || 'image/png', 200);
          }
          const { buffer: _omitBuf, ...jsonPayload } = res;
          return makeJsonResponse(jsonPayload, res.status || (res.ok ? 200 : 400));
        }
        if (method === 'POST' && apiPath === '/pool/browser-login/extract') {
          const res = await browserLogin.extractNow(body?.sessionId || body?.id || query.get('sessionId') || query.get('id') || '');
          return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
        }
        if (method === 'POST' && apiPath === '/pool/browser-login/cancel') {
          const res = await browserLogin.cancelSession(body?.sessionId || body?.id || query.get('sessionId') || query.get('id') || '');
          return makeJsonResponse(res);
        }
      }
      // 8.5 Google Drive 官方 OAuth 2.0 Loopback PKCE 授权（仅本机 127.0.0.1 可调，免装 rclone）
      if (apiPath.startsWith('/pool/google-oauth/')) {
        if (!isLoopback || currentDeployMode === 'server') {
          return makeJsonResponse(
            {
              ok: false,
              code: 'LOOPBACK_ONLY',
              message: '安全策略：Google OAuth 2.0 本地回调授权仅允许本机 127.0.0.1 直连发起（服务器模式请使用 Service Account JSON 或在本地授权后迁移）',
            },
            403
          );
        }
        if (method === 'POST' && apiPath === '/pool/google-oauth/start') {
          const hostHdr = String(reqHeaders.host || '');
          const portFromHdr = Number(hostHdr.split(':')[1] || 0);
          const effectivePort = portFromHdr || remoteAccess.port || 43120;
          const res = googleOAuth.startSession({
            clientId: body?.clientId || body?.client_id || '',
            clientSecret: body?.clientSecret || body?.client_secret || '',
            accountName: body?.accountName || body?.name || '',
            baseDir: body?.baseDir || body?.base_dir || 'HeyangPan_ColdBackup',
            accountId: body?.accountId || '',
            port: effectivePort,
            callbackPrefix: '/api',
          });
          return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
        }
        if (method === 'GET' && apiPath === '/pool/google-oauth/status') {
          const res = googleOAuth.getStatus(query.get('sessionId') || query.get('id') || '');
          return makeJsonResponse(res, res.ok ? 200 : res.status || 404);
        }
        if (method === 'GET' && apiPath === '/pool/google-oauth/callback') {
          const cbRes = await googleOAuth.handleCallback({
            code: query.get('code') || '',
            state: query.get('state') || '',
            error: query.get('error') || '',
          });
          if (query.get('format') === 'json' || String(reqHeaders.accept || '').includes('application/json')) {
            return makeJsonResponse(cbRes, cbRes.ok ? 200 : cbRes.status || 400);
          }
          const escHtml = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
          const titleText = cbRes.ok ? 'Google Drive 官方授权成功' : 'Google Drive 授权未完成';
          const descText = cbRes.ok
            ? cbRes.session?.message || '已将加密凭据安全写入本机 AES-256-GCM 凭据保险箱并自动探活，现在可以关闭此页面返回禾杨云盘工坊。'
            : cbRes.message || '授权失败，请返回禾杨云盘工坊重新发起授权。';
          const badgeColor = cbRes.ok ? '#10b981' : '#ef4444';
          const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(titleText)} · 禾杨云盘工坊</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1120;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}.card{max-width:460px;padding:32px;border-radius:16px;background:#111c33;border:1px solid rgba(148,163,184,.25);box-shadow:0 24px 60px rgba(0,0,0,.45);text-align:center}.dot{display:inline-block;width:14px;height:14px;border-radius:50%;background:${badgeColor};margin-bottom:14px}h1{margin:0 0 12px;font-size:20px;color:#f8fafc}p{margin:0 0 22px;font-size:14px;line-height:1.65;color:#cbd5e1}button{padding:10px 22px;border-radius:10px;border:0;background:#38bdf8;color:#082f49;font-weight:600;cursor:pointer;font-size:14px}</style></head><body><div class="card"><span class="dot"></span><h1>${escHtml(titleText)}</h1><p>${escHtml(descText)}</p><button onclick="window.close()">关闭页面返回禾杨云盘工坊</button></div></body></html>`;
          return makeHtmlResponse(html, cbRes.ok ? 200 : cbRes.status || 400);
        }
      }
      // 8.6 Google Drive 极简中文一键登录（私有绿色 rclone 自动安装 + rclone authorize "drive"，严格回环 127.0.0.1 保护）
      if (apiPath.startsWith('/pool/google-rclone/')) {
        if (!isLoopback || currentDeployMode === 'server') {
          return makeJsonResponse(
            {
              ok: false,
              code: 'LOOPBACK_ONLY',
              message: '安全保护：Google Drive 官方组件安装与本机一键授权仅允许本机回环地址 (127.0.0.1) 调用',
            },
            403
          );
        }
        if (method === 'GET' && apiPath === '/pool/google-rclone/status') {
          const sid = query.get('sessionId') || query.get('id') || '';
          const res = await googleRcloneAuth.getStatus(sid);
          return makeJsonResponse(res, res.ok ? 200 : res.status || 404);
        }
        if (method === 'POST' && apiPath === '/pool/google-rclone/auto-install') {
          const res = await googleRcloneAuth.autoInstallRclone({
            downloadUrl: body?.downloadUrl || '',
          });
          return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
        }
        if (method === 'POST' && apiPath === '/pool/google-rclone/authorize') {
          const res = await googleRcloneAuth.startAuthorizeSession({
            accountName: body?.accountName || body?.name || 'Google Drive 冷备通道',
            baseDir: body?.baseDir || body?.base_dir || 'HeyangPan_ColdBackup',
            accountId: body?.accountId || '',
          });
          return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
        }
      }
      if (method === 'POST' && apiPath === '/pool/probe-all') {
        const res = await pool.probeAllAccounts({ provider: body?.provider || query.get('provider') || '' });
        return makeJsonResponse(res);
      }
      if (apiPath === '/pool/accounts') {
        if (method === 'GET') {
          const accounts = pool.listAccounts({ provider: query.get('provider') || '' });
          return makeJsonResponse({ ok: true, accounts, total: accounts.length });
        }
        if (method === 'POST') {
          const account = pool.createAccount(body || {});
          return makeJsonResponse({ ok: true, account }, 201);
        }
      }
      if (method === 'POST' && apiPath === '/pool/cleanup-temp') {
        const res = await pool.cleanupTempSpace(body || {});
        return makeJsonResponse(res);
      }
      if (method === 'POST' && apiPath === '/pool/xunlei-preflight') {
        const res = pool.validateXunleiPublishPreflight({
          accountId: String(body?.accountId || '').trim(),
          enforceKeywordDir: body?.enforceKeywordDir !== false,
          allowUnconfiguredXunleiKeyword: Boolean(body?.allowUnconfiguredXunleiKeyword),
        });
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }
      const accProbeMatch = /^\/pool\/accounts\/([^/]+)\/probe$/.exec(apiPath);
      if (accProbeMatch && method === 'POST') {
        const res = await pool.probeAccount(decodeURIComponent(accProbeMatch[1]));
        return makeJsonResponse(res, res.code === 'ACCOUNT_NOT_FOUND' ? 404 : 200);
      }
      const accIdMatch = /^\/pool\/accounts\/([^/]+)$/.exec(apiPath);
      if (accIdMatch) {
        const aid = decodeURIComponent(accIdMatch[1]);
        if (method === 'PATCH' || method === 'PUT') {
          const account = pool.updateAccount(aid, body || {});
          return account ? makeJsonResponse({ ok: true, account }) : makeJsonResponse({ ok: false, message: '账号不存在' }, 404);
        }
        if (method === 'DELETE') {
          const ok = pool.deleteAccount(aid);
          return ok ? makeJsonResponse({ ok: true, deletedId: aid }) : makeJsonResponse({ ok: false, message: '账号不存在' }, 404);
        }
      }

      // 9. 4 形态部署档案
      if (method === 'GET' && apiPath === '/deploy/profiles') {
        return makeJsonResponse({
          ok: true,
          activeMode: currentDeployMode,
          isLoopback,
          profiles: DEPLOY_PROFILES.map((p) => ({ ...p, active: p.id === currentDeployMode })),
        });
      }

      // 10. 四重安全私密隔离舱（全路径强制 loopback 门禁）
      if (apiPath.startsWith('/isolation')) {
        const gate = isolationVault.assertAccessAllowed({
          remoteAddress: isLoopback ? '127.0.0.1' : remoteAddress,
          headers: reqHeaders,
          deployMode: currentDeployMode,
        });
        if (!gate.ok) {
          return makeJsonResponse({ ok: false, code: gate.code, message: gate.message }, 403);
        }

        if (method === 'GET' && apiPath === '/isolation/status') {
          const st = isolationVault.getStatus({ remoteAddress: '127.0.0.1', headers: {}, deployMode: currentDeployMode });
          return makeJsonResponse(st, st.ok ? 200 : st.status || 403);
        }
        if (method === 'POST' && apiPath === '/isolation/unlock') {
          const res = isolationVault.unlock(body || {});
          if (res.ok) eventBus.emit('isolation.update', { unlocked: true });
          return makeJsonResponse(res, res.ok ? 200 : res.status || 401);
        }
        if (method === 'POST' && apiPath === '/isolation/lock') {
          const res = isolationVault.lock('manual_api');
          eventBus.emit('isolation.update', { unlocked: false });
          return makeJsonResponse(res);
        }
        if (apiPath === '/isolation/items') {
          if (method === 'GET') {
            const res = isolationVault.listItems();
            return makeJsonResponse(res, res.ok ? 200 : res.status || 423);
          }
          if (method === 'POST') {
            const res = isolationVault.addItem(body || {});
            return makeJsonResponse(res, res.ok ? 201 : res.status || 400);
          }
        }
        const isoDelMatch = /^\/isolation\/items\/([^/]+)$/.exec(apiPath);
        if (isoDelMatch && method === 'DELETE') {
          const res = isolationVault.deleteItem(decodeURIComponent(isoDelMatch[1]));
          return makeJsonResponse(res, res.ok ? 200 : res.status || 404);
        }
        if (method === 'POST' && apiPath === '/isolation/backup-google') {
          const res = await isolationVault.backupToGoogleDrive(body || {});
          return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
        }
        if (apiPath.includes('share')) {
          const denied = isolationVault.createPublicShareLink();
          return makeJsonResponse(denied, 403);
        }
      }

      // 11. 真 AI Agent 驾驶舱
      if (apiPath === '/agent/config') {
        if (method === 'GET') return makeJsonResponse({ ok: true, config: agent.getConfig() });
        if (method === 'PUT' || method === 'PATCH') return makeJsonResponse({ ok: true, config: agent.updateConfig(body || {}) });
      }
      if (method === 'GET' && apiPath === '/agent/probe') {
        const readonly = query.get('readonly') === '1' || query.get('readonly') === 'true';
        return makeJsonResponse(await agent.probeModelGateway({ persistToSlot: !readonly }));
      }
      if (method === 'POST' && apiPath === '/agent/test') {
        return makeJsonResponse(await agent.testSlotConnection(body || {}));
      }
      if (method === 'GET' && apiPath === '/agent/tools') {
        const tools = agent.getToolSpecs();
        return makeJsonResponse({ ok: true, tools, count: tools.length });
      }
      if (method === 'POST' && apiPath === '/agent/chat') {
        const res = await agent.chat(body || {});
        const errStatus = res.code === 'EMPTY_MESSAGE' || res.code === 'MODEL_NOT_CONFIGURED' ? 400 : 502;
        return makeJsonResponse(res, res.ok ? 200 : errStatus);
      }
      if (method === 'GET' && apiPath === '/agent/sessions') {
        const sessions = agent.listSessions({ limit: Number(query.get('limit') || 30) });
        return makeJsonResponse({ ok: true, sessions, total: sessions.length });
      }
      const sesMatch = /^\/agent\/sessions\/([^/]+)$/.exec(apiPath);
      if (sesMatch) {
        const sid = decodeURIComponent(sesMatch[1]);
        if (method === 'GET') {
          const session = agent.getSessionWithMessages(sid);
          return session ? makeJsonResponse({ ok: true, session }) : makeJsonResponse({ ok: false, message: '会话不存在' }, 404);
        }
        if (method === 'DELETE') {
          const ok = agent.deleteSession(sid);
          return ok ? makeJsonResponse({ ok: true, deletedId: sid }) : makeJsonResponse({ ok: false, message: '会话不存在' }, 404);
        }
      }

      // 12. 显式示例演示数据（开机默认干净）
      if (method === 'POST' && apiPath === '/demo/seed') {
        return makeJsonResponse(seedDemoData());
      }
      if (method === 'POST' && apiPath === '/demo/clear') {
        return makeJsonResponse(clearDemoData());
      }

      // 13. 在线网盘文件管理（跨盘目录浏览 / 全盘深度模糊搜索 / 建目录 / 删除 / 实时预览批量重命名 / 勾选批量下载到本地）
      if (method === 'GET' && apiPath === '/files/list') {
        const res = await fileManager.listDirectory({
          accountId: query.get('accountId') || '',
          dirId: query.get('dirId') || '',
          dirPath: query.get('dirPath') || '/',
          page: Number(query.get('page') || 1),
          size: Number(query.get('size') || 100),
        });
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }
      if (method === 'GET' && apiPath === '/files/search') {
        const res = await fileManager.searchFiles({
          accountId: query.get('accountId') || '',
          query: query.get('query') || query.get('q') || '',
          dirId: query.get('dirId') || '',
          dirPath: query.get('dirPath') || '/',
          limit: Number(query.get('limit') || 100),
          maxDepth: query.get('maxDepth') ? Number(query.get('maxDepth')) : undefined,
        });
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/folder-sizes') {
        const res = await fileManager.computeFolderSizes(body || {});
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/mkdir') {
        const res = await fileManager.createDirectory(body || {});
        return makeJsonResponse(res, res.ok ? 201 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/delete') {
        const res = await fileManager.deleteEntries(body || {});
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/batch-rename/preview') {
        const res = fileManager.previewBatchRename(body || {});
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }
      if (method === 'POST' && apiPath === '/files/batch-rename/apply') {
        const res = await fileManager.applyBatchRename(body || {});
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/batch-download') {
        const res = fileManager.createBatchDownloadTask(body || {});
        return makeJsonResponse(res, res.ok ? 202 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/batch-attach-brand-kit') {
        const res = fileManager.createBatchAttachBrandKitTask(body || {});
        return makeJsonResponse(res, res.ok ? 202 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/move') {
        const res = await fileManager.moveEntries(body || {});
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/organize/preview') {
        const res = await fileManager.organizeDirectory({ ...(body || {}), dryRun: true });
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/organize/apply') {
        const res = await fileManager.organizeDirectory({ ...(body || {}), dryRun: false });
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/share-and-index') {
        const res = await fileManager.shareAndIndexEntries(body || {});
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/files/cross-disk-transfer') {
        const payload = body || {};
        const sourceAccountId = String(payload.sourceAccountId || payload.accountId || '').trim();
        if (!sourceAccountId) {
          return makeJsonResponse({ ok: false, code: 'SOURCE_ACCOUNT_REQUIRED', message: '请提供来源网盘账号 (sourceAccountId)' }, 400);
        }
        const srcRow = pool.getAccountRow(sourceAccountId);
        if (!srcRow) {
          return makeJsonResponse({ ok: false, code: 'SOURCE_ACCOUNT_NOT_FOUND', message: '来源网盘账号不存在' }, 404);
        }
        if (!srcRow.credential_enc) {
          return makeJsonResponse({ ok: false, code: 'SOURCE_CREDENTIAL_MISSING', message: `来源账号「${srcRow.name}」尚未配置有效凭据` }, 400);
        }
        const srcProvider = String(srcRow.provider || '').trim().toLowerCase();
        const srcMeta = getProviderMeta(srcProvider);
        if (!srcMeta || !srcMeta.capabilities.includes('direct_download')) {
          return makeJsonResponse({
            ok: false,
            code: 'SOURCE_DOWNLOAD_UNSUPPORTED',
            message: `来源网盘（${srcMeta?.name || srcProvider}）暂不支持直链下载，无法作为跨盘源`,
          }, 400);
        }

        const rawItems = Array.isArray(payload.items) && payload.items.length > 0
          ? payload.items
          : Array.isArray(payload.entries)
            ? payload.entries
            : [];
        if (rawItems.length === 0) {
          return makeJsonResponse({ ok: false, code: 'ITEMS_REQUIRED', message: '请至少选择 1 个要跨盘发送的文件或文件夹' }, 400);
        }

        const transferableItems = rawItems.filter((it) => {
          if (!it || typeof it !== 'object') return false;
          const prot = detectSystemProtectedEntry(it, { provider: srcProvider, isRoot: Boolean(it.isRoot || it.isRootChild) });
          return !prot.systemProtected;
        });
        if (transferableItems.length === 0) {
          return makeJsonResponse({ ok: false, code: 'NO_TRANSFERABLE_ITEMS', message: '所选条目均为官方系统保护目录，不可跨盘转存' }, 400);
        }

        const specRes = crossDiskBridge._resolveOwnedTargetSpecs({
          sourceAccountId,
          srcProvider,
          targetAccounts: payload.targetAccounts,
          targetAccountIds: payload.targetAccountIds,
          targetProviders: payload.targetProviders,
          coldBackupGoogle: Boolean(payload.coldBackupGoogle),
        });
        if (!specRes.ok) {
          const status = specRes.code === 'TARGET_ACCOUNT_NOT_FOUND' ? 404 : 400;
          return makeJsonResponse({ ok: false, code: specRes.code, message: specRes.message }, status);
        }

        for (const spec of specRes.specs) {
          if (spec.explicitAccountId) {
            const tRow = pool.getAccountRow(spec.explicitAccountId);
            if (!tRow || !tRow.credential_enc) {
              return makeJsonResponse({
                ok: false,
                code: 'TARGET_CREDENTIAL_MISSING',
                message: `目标账号「${tRow?.name || spec.explicitAccountId}」尚未配置有效凭据`,
              }, 400);
            }
          } else {
            const cap = pool.inspectTargetQuotaCapacity(spec.provider, { excludeIds: [sourceAccountId] });
            if (!cap.hasAccount) {
              const isSameBrandOnly = spec.provider === srcProvider;
              return makeJsonResponse({
                ok: false,
                code: isSameBrandOnly ? 'SAME_ACCOUNT_FORBIDDEN' : 'NO_AVAILABLE_ACCOUNT',
                message: isSameBrandOnly
                  ? `当前 ${srcMeta.name} 品牌下暂无其他可用账号，不能传回同一来源账号`
                  : `号池中暂无可用的 ${getProviderMeta(spec.provider)?.name || spec.provider} 账号`,
              }, 400);
            }
          }
          const tMeta = getProviderMeta(spec.provider);
          if (!tMeta || !tMeta.capabilities.includes('direct_upload')) {
            return makeJsonResponse({
              ok: false,
              code: 'TARGET_UPLOAD_UNSUPPORTED',
              message: `目标网盘（${tMeta?.name || spec.provider}）暂不支持直传写入`,
            }, 400);
          }
        }

        const firstItemName = String(transferableItems[0]?.name || transferableItems[0]?.file_name || '选中资料').trim();
        const displayTitle = String(payload.title || '').trim() || (
          transferableItems.length === 1
            ? firstItemName
            : `${firstItemName} 等 ${transferableItems.length} 项`
        );
        const createShareLinks = payload.createShareLinks !== false;
        const shouldEnforceXlKw = payload.enforceXunleiKeywordDir !== false;
        const targetProviders = [...new Set(specRes.specs.map((s) => s.provider))];
        if (createShareLinks && !payload.privateOnly && shouldEnforceXlKw && targetProviders.includes('xunlei')) {
          const xlSpec = specRes.specs.find((s) => s.provider === 'xunlei');
          const pre = pool.validateXunleiPublishPreflight({
            accountId: String(xlSpec?.explicitAccountId || '').trim(),
            privateOnly: Boolean(payload.privateOnly),
            enforceKeywordDir: true,
            allowUnconfiguredXunleiKeyword: Boolean(payload.allowUnconfiguredXunleiKeyword),
          });
          if (!pre.ok) return makeJsonResponse(pre, 400);
        }
        const normalizedTargetAccounts = specRes.specs.map((s) => ({
          ...(s.explicitAccountId ? { accountId: s.explicitAccountId } : {}),
          provider: s.provider,
        }));

        const task = tasks.createTask({
          type: 'cloud_cross_disk',
          title: `自有跨盘：${displayTitle}`,
          payload: {
            sourceAccountId,
            sourceProvider: srcProvider,
            items: transferableItems,
            targetAccounts: normalizedTargetAccounts,
            targetProviders,
            targetBaseDir: String(payload.targetBaseDir || '').trim(),
            title: String(payload.title || '').trim(),
            summary: String(payload.summary || '').trim(),
            category: String(payload.category || '').trim(),
            tags: payload.tags || [],
            aliases: payload.aliases || [],
            passcode: String(payload.passcode || '').trim(),
            createShareLinks,
            saveToLibrary: createShareLinks && payload.saveToLibrary !== false,
            includeSourceShareLink: createShareLinks && payload.includeSourceShareLink !== false,
            cleanAds: Boolean(payload.cleanAds),
            attachBrandKit: payload.attachBrandKit,
            brandKitAssetIds: payload.brandKitAssetIds || null,
            brandKitPlacement: payload.brandKitPlacement || '',
            attachGeiliTokenDir: payload.attachGeiliTokenDir,
            geiliTokenDirName: payload.geiliTokenDirName || '',
            enforceXunleiKeywordDir: shouldEnforceXlKw,
            allowUnconfiguredXunleiKeyword: Boolean(payload.allowUnconfiguredXunleiKeyword),
            privateOnly: Boolean(payload.privateOnly || !createShareLinks),
            bridgeCacheMode: payload.bridgeCacheMode || '',
            bridgeDiskThresholdGb: payload.bridgeDiskThresholdGb,
            bridgeTempDir: payload.bridgeTempDir || '',
            maxDepth: payload.maxDepth,
            maxFiles: payload.maxFiles,
            allowTruncated: Boolean(payload.allowTruncated),
          },
        });
        db.logAudit({
          actor: 'user',
          action: 'files.cross_disk_transfer',
          target: task.id,
          detail: { sourceAccountId, sourceProvider: srcProvider, itemCount: transferableItems.length, targetProviders, createShareLinks },
        });
        return makeJsonResponse({ ok: true, queued: true, taskId: task.id, task }, 202);
      }

      // 13.5 可控品牌配套件 / 推广附件配置与资产管理（默认关闭、安全格式白名单、零硬编码文件）
      if (apiPath === '/brand-kit') {
        if (method === 'GET') {
          return makeJsonResponse(brandKit.getState());
        }
        if (method === 'PUT' || method === 'PATCH') {
          const res = brandKit.updateConfig(body || {});
          return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
        }
      }
      if (apiPath === '/brand-kit/assets') {
        if (method === 'GET') {
          return makeJsonResponse({
            ok: true,
            assets: brandKit.listAssets(),
            allowedExtensions: brandKit.getState().allowedExtensions,
          });
        }
        if (method === 'POST') {
          const res = brandKit.addAsset(body || {});
          return makeJsonResponse(res, res.ok ? 201 : res.status || 400);
        }
      }
      const brandAssetMatch = /^\/brand-kit\/assets\/([^/]+)$/.exec(apiPath);
      if (brandAssetMatch) {
        const assetId = decodeURIComponent(brandAssetMatch[1]);
        if (method === 'PATCH' || method === 'PUT') {
          const res = brandKit.updateAsset(assetId, body || {});
          return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
        }
        if (method === 'DELETE') {
          const res = brandKit.deleteAsset(assetId);
          return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
        }
      }

      // 14. 局域网 / 公网手机扫码远程操控（同时等价挂载 /remote/* 与 /system/remote-access）
      if (method === 'GET' && (apiPath === '/remote/info' || apiPath === '/system/remote-access')) {
        const hostHeader = String(reqHeaders.host || '');
        const [reqHost, reqPortStr] = hostHeader.split(':');
        const skipProbe = query.get('skipProbe') === '1';
        const info = await remoteAccess.getRemoteInfoWithProbe({
          requestHost: reqHost || '',
          requestPort: Number(reqPortStr || 0),
          probe: !skipProbe,
        });
        return makeJsonResponse(info);
      }
      if ((method === 'PUT' || method === 'PATCH') && (apiPath === '/remote/config' || apiPath === '/system/remote-access')) {
        const res = await remoteAccess.updateConfig(body || {}, { onToggleLanListener });
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }

      // 15. 多渠道实时通知推送
      if (apiPath === '/notify/config') {
        if (method === 'GET') return makeJsonResponse(notifier.getConfig());
        if (method === 'PUT' || method === 'PATCH') return makeJsonResponse(notifier.updateConfig(body || {}));
      }
      if (method === 'POST' && apiPath === '/notify/test') {
        const res = await notifier.sendTest(body || {});
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }
      if (method === 'GET' && apiPath === '/notify/logs') {
        return makeJsonResponse(notifier.listLogs({ limit: Number(query.get('limit') || 50) }));
      }

      // 16. 一键数据完整备份与换机无损迁移
      if (method === 'POST' && apiPath === '/backup/export') {
        const res = backupManager.exportBackup(body || {});
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }
      if (method === 'POST' && apiPath === '/backup/import') {
        const res = backupManager.importBackup(body || {});
        if (res.ok) eventBus.emit('library.update', { action: 'backup_restored', mode: res.mode });
        return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
      }

      // 17. 7 大平台高定排版模板工坊 & 合规群机器人定时推送队列
      if (apiPath === '/promo/templates') {
        if (method === 'GET') return makeJsonResponse(promoManager.listTemplates({ platform: query.get('platform') || '' }));
        if (method === 'POST') {
          const tpl = promoManager.createTemplate(body || {});
          return makeJsonResponse({ ok: true, template: tpl }, 201);
        }
      }
      if (method === 'POST' && apiPath === '/promo/render') {
        return makeJsonResponse(promoManager.renderPromo(body || {}));
      }
      const promoTplMatch = /^\/promo\/templates\/([^/]+)$/.exec(apiPath);
      if (promoTplMatch) {
        const tid = decodeURIComponent(promoTplMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const tpl = promoManager.updateTemplate(tid, body || {});
          return tpl ? makeJsonResponse({ ok: true, template: tpl }) : makeJsonResponse({ ok: false, message: '模板不存在' }, 404);
        }
        if (method === 'DELETE') {
          const res = promoManager.deleteTemplate(tid);
          return makeJsonResponse(res, res.ok ? 200 : res.status || 400);
        }
      }

      if (apiPath === '/autopost/tasks') {
        if (method === 'GET') return makeJsonResponse(promoManager.listAutoPostTasks());
        if (method === 'POST') {
          const task = promoManager.createAutoPostTask(body || {});
          return makeJsonResponse({ ok: true, task }, 201);
        }
      }
      if (method === 'GET' && apiPath === '/autopost/logs') {
        return makeJsonResponse(promoManager.listAutoPostLogs({ taskId: query.get('taskId') || '', limit: Number(query.get('limit') || 50) }));
      }
      const apRunMatch = /^\/autopost\/tasks\/([^/]+)\/run-now$/.exec(apiPath);
      if (apRunMatch && method === 'POST') {
        const res = await promoManager.runTaskNow(decodeURIComponent(apRunMatch[1]), body || {});
        return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
      }
      const apIdMatch = /^\/autopost\/tasks\/([^/]+)$/.exec(apiPath);
      if (apIdMatch) {
        const aid = decodeURIComponent(apIdMatch[1]);
        if (method === 'PUT' || method === 'PATCH') {
          const task = promoManager.updateAutoPostTask(aid, body || {});
          return task ? makeJsonResponse({ ok: true, task }) : makeJsonResponse({ ok: false, message: '定时推送任务不存在' }, 404);
        }
        if (method === 'DELETE') {
          const deleted = promoManager.deleteAutoPostTask(aid);
          return deleted ? makeJsonResponse({ ok: true, deletedId: aid }) : makeJsonResponse({ ok: false, message: '定时推送任务不存在' }, 404);
        }
      }

      return makeJsonResponse({ ok: false, code: 'NOT_FOUND', message: `未找到 API 路由: ${method} ${apiPath}` }, 404);
    } catch (err) {
      return makeJsonResponse(
        { ok: false, code: 'INTERNAL_ERROR', message: String(err?.message || err || '服务器内部异常') },
        err?.statusCode || 400
      );
    }
  }

  /** 读取 web/ 静态文件（自动防路径穿越，并在 /api/pan-workbench/ui/index.html 注入前缀） */
  function readStaticAsset(subPath, injectPrefix = '') {
    let rel = String(subPath || '/index.html');
    if (rel === '' || rel === '/') rel = '/index.html';
    rel = decodeURIComponent(rel).replace(/^\/+/, '');
    const resolved = path.resolve(webDir, rel);
    if (!resolved.startsWith(webDir) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      return null;
    }
    const ext = path.extname(resolved).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    if (ext === '.html') {
      let html = fs.readFileSync(resolved, 'utf8');
      if (injectPrefix && !html.includes('__HEYANG_PAN_API_BASE__')) {
        const tag = `<script>window.__HEYANG_PAN_API_BASE__=${JSON.stringify(injectPrefix)};</script>`;
        html = html.includes('</head>') ? html.replace('</head>', `${tag}\n</head>`) : `${tag}\n${html}`;
      }
      return { contentType, body: Buffer.from(html, 'utf8'), cacheControl: 'no-store' };
    }
    return { contentType, body: fs.readFileSync(resolved), cacheControl: 'no-cache' };
  }

  /** Node 原生 (req, res) 处理器 */
  async function handleNodeRequest(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    const urlObj = new URL(req.url || '/', `http://${req.headers?.host || '127.0.0.1'}`);
    const route = normalizeApiRoute(urlObj.pathname);
    const remoteAddress = req.socket?.remoteAddress || '127.0.0.1';

    // CORS 预检（兼容同机不同端口或 MCP App 面板调用）
    const origin = req.headers?.origin || '';
    const corsHeaders =
      origin && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)
        ? {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Pan-Token',
          }
        : {};

    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return true;
    }

    // 静态前端资源
    if (route.kind === 'static' || route.kind === 'ui_static') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders });
        res.end(JSON.stringify({ ok: false, message: 'Method Not Allowed' }));
        return true;
      }
      const asset = readStaticAsset(route.subPath, route.injectPrefix);
      if (!asset) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders });
        res.end('Not Found');
        return true;
      }
      res.writeHead(200, {
        'Content-Type': asset.contentType,
        'Cache-Control': asset.cacheControl,
        'Content-Length': asset.body.length,
        ...corsHeaders,
      });
      res.end(method === 'HEAD' ? undefined : asset.body);
      return true;
    }

    // SSE 实时事件流
    if (method === 'GET' && route.apiPath === '/events') {
      const hdrs = normalizeHeaders(req.headers);
      const sseLoopback = isLoopbackAddress(remoteAddress, hdrs);
      const bearer = (hdrs.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const qTok = urlObj.searchParams.get('token') || urlObj.searchParams.get('access_token') || '';
      const supplied = bearer || hdrs['x-pan-token'] || qTok;
      const blockedByEnvToken = Boolean(
        accessToken && supplied !== accessToken && !(remoteAccess.isRemoteEnabled() && remoteAccess.verifyRemoteToken(supplied))
      );
      const blockedByRemoteToken = Boolean(
        !accessToken && !sseLoopback && remoteAccess.isRemoteEnabled() && remoteAccess.getActiveMobileToken() && !remoteAccess.verifyRemoteToken(supplied)
      );
      if (blockedByEnvToken || blockedByRemoteToken) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders });
        res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', message: 'SSE 鉴权失败' }));
        return true;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...corsHeaders,
      });

      const writeEvent = (type, data) => {
        if (res.writableEnded) return;
        res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      writeEvent('hello', {
        service: 'heyang-pan-workbench',
        version: WORKBENCH_VERSION,
        connectedAt: nowIso(),
        hotFolder: hotFolder.getStatus(),
      });

      const listeners = [];
      for (const evtName of SSE_EVENTS) {
        const fn = (payload) => writeEvent(evtName, payload);
        eventBus.on(evtName, fn);
        listeners.push([evtName, fn]);
      }

      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(`: heartbeat ${Date.now()}\n\n`);
      }, 25000);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();

      const cleanup = () => {
        clearInterval(heartbeat);
        for (const [evtName, fn] of listeners) eventBus.off(evtName, fn);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return true;
    }

    // 解析 JSON Body
    let body = {};
    if (method !== 'GET' && method !== 'HEAD') {
      const chunks = [];
      let totalLen = 0;
      for await (const chunk of req) {
        totalLen += chunk.length;
        if (totalLen > 10 * 1024 * 1024) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders });
          res.end(JSON.stringify({ ok: false, message: '请求体超过 10MB 限制' }));
          return true;
        }
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks).toString('utf8').trim();
      if (rawBody) {
        try {
          body = JSON.parse(rawBody);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders });
          res.end(JSON.stringify({ ok: false, message: '非法 JSON 请求体' }));
          return true;
        }
      }
    }

    const result = await dispatchApi({
      method,
      apiPath: route.apiPath,
      query: urlObj.searchParams,
      body,
      headers: req.headers,
      remoteAddress,
    });

    res.writeHead(result.status, { ...result.headers, ...corsHeaders });
    res.end(result.body);
    return true;
  }

  /** Web Fetch Standard (Request) => Promise<Response> 处理器（供 DSH ctx.connection.fetch 直连） */
  async function handleFetchRequest(request, reqOpts = {}) {
    const method = String(request.method || 'GET').toUpperCase();
    const urlObj = new URL(request.url, 'http://127.0.0.1');
    const route = normalizeApiRoute(urlObj.pathname);
    const reqHeaders = normalizeHeaders(request.headers);
    const remoteAddress = String(reqOpts.remoteAddress || (reqOpts.isLoopback === false ? '203.0.113.1' : '127.0.0.1'));

    if (route.kind === 'static' || route.kind === 'ui_static') {
      const asset = readStaticAsset(route.subPath, route.injectPrefix);
      if (!asset) return new Response('Not Found', { status: 404 });
      return new Response(asset.body, {
        status: 200,
        headers: { 'Content-Type': asset.contentType, 'Cache-Control': asset.cacheControl },
      });
    }

    if (method === 'GET' && route.apiPath === '/events') {
      const encoder = new TextEncoder();
      let cleanup = () => {};
      const stream = new ReadableStream({
        start(controller) {
          const push = (type, data) => {
            try {
              controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
            } catch {
              cleanup();
            }
          };
          push('hello', { service: 'heyang-pan-workbench', version: WORKBENCH_VERSION, connectedAt: nowIso(), hostMode: reqOpts.hostMode || 'fetch' });

          const listeners = [];
          for (const evtName of SSE_EVENTS) {
            const fn = (payload) => push(evtName, payload);
            eventBus.on(evtName, fn);
            listeners.push([evtName, fn]);
          }
          const heartbeat = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(`: heartbeat ${Date.now()}\n\n`));
            } catch {
              cleanup();
            }
          }, 25000);
          if (typeof heartbeat.unref === 'function') heartbeat.unref();
          cleanup = () => {
            clearInterval(heartbeat);
            for (const [evtName, fn] of listeners) eventBus.off(evtName, fn);
          };
        },
        cancel() {
          cleanup();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
    }

    let body = {};
    if (method !== 'GET' && method !== 'HEAD') {
      const rawText = await request.text();
      if (rawText.trim()) {
        try {
          body = JSON.parse(rawText);
        } catch {
          return new Response(JSON.stringify({ ok: false, message: '非法 JSON 请求体' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
          });
        }
      }
    }

    const result = await dispatchApi({
      method,
      apiPath: route.apiPath,
      query: urlObj.searchParams,
      body,
      headers: reqHeaders,
      remoteAddress,
      isLoopbackOverride: typeof reqOpts.isLoopback === 'boolean' ? reqOpts.isLoopback : null,
    });
    return new Response(result.body, { status: result.status, headers: result.headers });
  }

  function close() {
    promoManager.stop();
    void browserLogin.disposeAll();
    googleRcloneAuth.shutdown();
    hotFolder.stop();
    isolationVault.close();
    db.close();
  }

  function setLanToggleHandler(fn) {
    onToggleLanListener = typeof fn === 'function' ? fn : null;
  }

  return {
    repoRoot,
    dataDir,
    webDir,
    eventBus,
    db,
    vault,
    pool,
    crossDiskBridge,
    browserLogin,
    googleOAuth,
    fileManager,
    searchGateway,
    library,
    isolationVault,
    tasks,
    hotFolder,
    remoteAccess,
    notifier,
    promoManager,
    brandKit,
    backupManager,
    pushTargets,
    agent,
    setLanToggleHandler,
    dispatchApi,
    handleNodeRequest,
    handleFetchRequest,
    close,
  };
}

// 供 DSH 无状态模块按需复用的默认运行时单例（按 dataDir 缓存）
const defaultRuntimeCache = new Map();
function getSharedRuntime(opts = {}) {
  const key = path.resolve(opts.dataDir || process.env.PAN_DATA_DIR || path.join(DEFAULT_REPO_ROOT, 'data'));
  if (!defaultRuntimeCache.has(key)) {
    defaultRuntimeCache.set(key, createPanWorkbenchRuntime(opts));
  }
  return defaultRuntimeCache.get(key);
}

/** Web Standard Request => Promise<Response> 快捷入口 */
export async function handlePanWorkbenchFetch(request, opts = {}) {
  const runtime = opts.runtime || getSharedRuntime(opts);
  return runtime.handleFetchRequest(request, opts);
}

/**
 * 双态统一导出（给 DSH ctx.connection.fetch 与自定义 Node HTTP 宿主无缝复用）：
 * - handlePanWorkbenchRequest(webRequest, opts) => Promise<Response>
 * - handlePanWorkbenchRequest(nodeReq, nodeRes, opts) => Promise<boolean>
 */
export async function handlePanWorkbenchRequest(req, resOrOpts = undefined, maybeOpts = {}) {
  const isNodeResponse = resOrOpts && typeof resOrOpts.writeHead === 'function' && typeof resOrOpts.end === 'function';
  if (isNodeResponse) {
    const runtime = maybeOpts?.runtime || getSharedRuntime(maybeOpts || {});
    return runtime.handleNodeRequest(req, resOrOpts);
  }
  const opts = resOrOpts && typeof resOrOpts === 'object' ? resOrOpts : {};
  return handlePanWorkbenchFetch(req, opts);
}

/** 创建完整可监听的 HTTP/SSE 服务器实例 */
export function createPanWorkbenchServer(options = {}) {
  const runtime = options.runtime || createPanWorkbenchRuntime(options);
  const server = http.createServer((req, res) => {
    runtime.handleNodeRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, message: String(err?.message || err) }));
      }
    });
  });

  const host = String(options.host || process.env.PAN_HOST || process.env.HOST || '127.0.0.1').trim();
  const port = Number(options.port ?? process.env.PAN_PORT ?? process.env.PORT ?? 43120);
  let activePort = port;
  let lanAuxServer = null;
  let lanAuxIp = '';

  const closeLanAux = async () => {
    if (!lanAuxServer) return;
    const s = lanAuxServer;
    lanAuxServer = null;
    lanAuxIp = '';
    runtime.remoteAccess.attachLanListener(null);
    await new Promise((r) => s.close(() => r()));
  };

  // 支持无重启热启用/关闭/切网卡热重绑局域网接口监听（若主服务仅绑定 127.0.0.1，则按选中 LAN IP 热拉起辅助 HTTP 监听）
  const toggleLanListener = async ({ enabled, port: targetPort = 0, selectedLanIp = '', rebind = false } = {}) => {
    const bindPort = Number(targetPort || activePort || port);
    if (!enabled) {
      await closeLanAux();
      return { ok: true, lanListenerActive: false };
    }
    if (host === '0.0.0.0' || host === '::') {
      return { ok: true, lanListenerActive: true, message: '主服务已监听 0.0.0.0，局域网设备可直接扫码连接' };
    }
    const info = runtime.remoteAccess.getRemoteInfo();
    const lanIp = String(selectedLanIp || info.selectedLanIp || '').trim();
    if (!lanIp || lanIp === '127.0.0.1') {
      return { ok: false, lanListenerActive: false, message: '未检测到可用局域网 IPv4，请检查网络或配置公网穿透地址' };
    }
    if (lanAuxServer && lanAuxIp === lanIp && !rebind) {
      return { ok: true, lanListenerActive: true, host: lanAuxIp, port: bindPort, message: '局域网辅助监听已在运行' };
    }
    if (lanAuxServer) {
      await closeLanAux();
    }
    try {
      const aux = http.createServer((req, res) => {
        runtime.handleNodeRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, message: String(err?.message || err) }));
          }
        });
      });
      await new Promise((resolve, reject) => {
        aux.once('error', reject);
        aux.listen(bindPort, lanIp, () => {
          aux.off('error', reject);
          resolve();
        });
      });
      lanAuxServer = aux;
      lanAuxIp = lanIp;
      runtime.remoteAccess.attachLanListener(aux, { host: lanIp, port: bindPort });
      return { ok: true, lanListenerActive: true, host: lanIp, port: bindPort, message: `已热启用局域网监听 http://${lanIp}:${bindPort}` };
    } catch (err) {
      return {
        ok: false,
        lanListenerActive: false,
        message: `热启用局域网监听失败 (${err?.message || err})，请使用 PAN_HOST=0.0.0.0 重启服务`,
      };
    }
  };

  runtime.setLanToggleHandler(toggleLanListener);

  return {
    server,
    runtime,
    host,
    port,
    handleRequest: (req, res) => runtime.handleNodeRequest(req, res),
    handleFetch: (request, opts) => runtime.handleFetchRequest(request, opts),
    listen(listenPort = port, listenHost = host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPort, listenHost, async () => {
          server.off('error', reject);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
          activePort = actualPort;
          runtime.remoteAccess.setServerBinding({ host: listenHost, port: actualPort });
          // 服务重启自恢复：若 DB 中已开启局域网手机远程操控，自动重新拉起局域网端口监听，彻底根治重启后手机 ERR_CONNECTION_REFUSED！
          let lanAutoBind = null;
          if (runtime.remoteAccess.isRemoteEnabled() && listenHost !== '0.0.0.0' && listenHost !== '::') {
            lanAutoBind = await toggleLanListener({ enabled: true, port: actualPort }).catch(() => null);
          }
          resolve({ host: listenHost, port: actualPort, url: `http://${listenHost}:${actualPort}`, lanAutoBind });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        const closeMain = () => {
          server.close(() => {
            runtime.close();
            resolve();
          });
        };
        if (lanAuxServer) {
          const s = lanAuxServer;
          lanAuxServer = null;
          s.close(() => closeMain());
        } else {
          closeMain();
        }
      });
    },
  };
}
