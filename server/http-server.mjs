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
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PanDatabase, nowIso } from './db/database.mjs';
import { CredentialVault, buildCredentialHint } from './cloud/vault.mjs';
import { batchProbeShareLinks } from './cloud/link-checker.mjs';
import { detectRcloneBinary } from './cloud/google-drive.mjs';
import { BrowserLoginManager } from './cloud/browser-login.mjs';
import { AccountPoolManager } from './relay/pool.mjs';
import { SearchGateway } from './relay/search-gateway.mjs';
import {
  HotFolderWatcher,
  captureLocalTargetSnapshot,
  checkLocalTargetStability,
  cleanLocalAdFiles,
  createZipArchive,
  detectFfmpegTools,
  getDiskSpaceStats,
  mergeVideoSeries,
  safeDeleteVerifiedLocalSource,
  scanLocalTarget,
} from './media/processor.mjs';
import { LibraryStore } from './library/store.mjs';
import { PersonalIsolationVault, isLoopbackAddress } from './isolation/personal-vault.mjs';
import { TaskQueueManager } from './tasks/queue.mjs';
import { PanAgentRuntime } from './agent/runtime.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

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
    description: '适合个人 Windows/macOS 本机运行，默认仅监听 127.0.0.1:43120，支持四重私密隔离舱与本机 Magpie 免费模型。',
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
    copy.agent = {
      providerPreset: copy.agent.providerPreset || 'magpie',
      baseUrl: copy.agent.baseUrl || 'http://127.0.0.1:3425/v1',
      model: copy.agent.model || '',
      hasApiKey: Boolean(copy.agent.apiKeyEnc),
      apiKeyHint: copy.agent.apiKeyHint || '',
      temperature: Number(copy.agent.temperature ?? 0.2),
      maxSteps: Number(copy.agent.maxSteps || 6),
    };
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
  const pool = new AccountPoolManager({
    db,
    vault,
    eventBus,
    httpClient: options.httpClient,
    execFileFn: options.execFileFn,
    spawnFn: options.spawnFn,
    providerFactory: options.providerFactory,
  });
  const browserLogin = new BrowserLoginManager({
    pool,
    db,
    eventBus,
    detectBrowserFn: options.detectBrowserFn,
    findPortFn: options.findPortFn,
    spawnFn: options.browserSpawnFn,
    cdpReaderFn: options.cdpReaderFn,
    pollIntervalMs: options.browserLoginPollMs,
    defaultTimeoutMs: options.browserLoginTimeoutMs,
  });
  const searchGateway = new SearchGateway({ db, vault, httpClient: options.httpClient, eventBus });
  const library = new LibraryStore({ db, vault, pool, httpClient: options.httpClient, eventBus });
  const isolationVault = new PersonalIsolationVault({
    dataDir,
    vaultPath: options.isolationDbPath,
    deployMode,
    disabled: options.disableIsolation,
    execFileFn: options.execFileFn,
    spawnFn: options.spawnFn,
  });
  const tasks = new TaskQueueManager({ db, eventBus });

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
      tasks.createTask({
        type: 'local_ingest',
        title: `热文件夹循环上传：${detected.name}`,
        payload: {
          path: detected.path,
          title: detected.name,
          targetProviders: targets,
          cleanAds: hotPref.autoCleanAds !== false,
          packZip: Boolean(hotPref.autoZip),
          mergeVideos: Boolean(hotPref.autoMergeVideo),
          mergeMode: hotPref.mergeMode || 'copy',
          deleteLocalAfterUpload: Boolean(detected.deleteLocalAfterUpload),
          stableSeconds: Number(detected.stableSeconds ?? hotPref.stableSeconds ?? 10),
          cleanupEmptyDirs: detected.cleanupEmptyDirs !== false,
          stopCleanupAtDir: detected.dir,
          fromHotFolder: true,
        },
      });
    },
  });

  // 统一本地全品类加工与多盘上传任务处理器（含四道防误删门禁：默认关闭/静默稳定期/全目标100%校验/系统目录保护锁）
  const runLocalIngestPipeline = async (payload = {}, ctx = null) => {
    const report = (patch) => (ctx ? ctx.report(patch) : null);
    const localPath = String(payload.path || payload.localPath || '').trim();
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

    let uploadArtifactPath = localPath;
    let zipInfo = null;
    if (payload.packZip || (fs.statSync(localPath).isDirectory() && (payload.targetProviders || []).some((p) => p === 'quark' || p === 'baidu'))) {
      report({ progress: 65, stage: 'packing_zip' });
      zipInfo = createZipArchive({ sourcePath: localPath, excludeAdFiles: payload.cleanAds !== false });
      uploadArtifactPath = zipInfo.outputZipPath;
    }

    const targets = Array.isArray(payload.targetProviders) ? payload.targetProviders.map((p) => String(p).trim().toLowerCase()).filter(Boolean) : [];
    const uploadResults = [];
    const createdLinks = [];
    let googleBackupStatus = 'none';
    let googleBackupPath = '';

    for (let i = 0; i < targets.length; i++) {
      if (ctx?.isCancelled()) {
        return {
          ok: false,
          code: 'CANCELLED',
          message: '任务已取消，已保护本地源文件不被删除',
          uploadResults,
          localDeleted: false,
          reclaimedBytes: 0,
        };
      }
      const provider = targets[i];
      report({ progress: 70 + Math.round((i / Math.max(1, targets.length)) * 24), stage: `uploading_${provider}` });

      const targetFile = provider === 'google_drive' && !payload.packZip ? localPath : uploadArtifactPath;
      const up = await pool.uploadLocalFile({
        localPath: targetFile,
        provider,
        remoteDir: payload.remoteDir || '/HeyangPan_Archive',
        createShare: provider !== 'google_drive',
        title: payload.title || scan.name,
        onProgress: (p) => {
          const pct = 70 + Math.round(((i + (p.percent || 0) / 100) / Math.max(1, targets.length)) * 24);
          report({ progress: Math.min(94, pct), stage: `uploading_${provider}` });
        },
      });
      uploadResults.push(up);
      if (up.ok && up.share?.shareUrl) {
        createdLinks.push({ provider, shareUrl: up.share.shareUrl, passcode: up.share.passcode, accountId: up.accountId, status: 'alive', alive: true });
      }
      if (up.ok && provider === 'google_drive') {
        googleBackupStatus = 'backed_up';
        googleBackupPath = up.upload?.remote_path || '';
      }
    }

    const allTargetsSucceeded = targets.length === 0 || uploadResults.every((r) => r && r.ok && r.verified !== false);

    // 铁律 1~4 综合门禁：上传校验全部通过后才允许执行本地源文件安全删除
    let cleanupReport = { deleted: false, reclaimedBytes: 0, code: 'DELETE_DISABLED', message: '未开启上传后自动删源' };
    if (deleteLocalAfterUpload) {
      report({ progress: 96, stage: 'verifying_and_cleaning_local' });
      cleanupReport = safeDeleteVerifiedLocalSource({
        targetPath: localPath,
        preSnapshot,
        uploadResults,
        expectedProviders: targets,
        enabled: true,
        cleanupEmptyDirs,
        stopCleanupAtDir: payload.stopCleanupAtDir || hotFolder.dir || '',
        protectedRoots,
        extraArtifactsToDelete: zipInfo?.outputZipPath ? [zipInfo.outputZipPath] : [],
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
      libraryItem = library.createItem({
        title: String(payload.title || scan.name).trim(),
        category: payload.category || scan.primaryCategory,
        sourceType: 'local_ingest',
        localPath: cleanupReport.deleted ? '' : uploadArtifactPath,
        sizeBytes: zipInfo ? zipInfo.sizeBytes : scan.totalSizeBytes,
        fileCount: scan.totalFiles,
        googleBackupStatus,
        googleBackupPath,
        links: createdLinks,
      });
    }

    const finalPayload = {
      ok: allTargetsSucceeded,
      code: allTargetsSucceeded ? 'OK' : 'PARTIAL_OR_UPLOAD_FAILED',
      message: allTargetsSucceeded
        ? cleanupReport.deleted
          ? `全部网盘上传校验通过，已安全删除本地源并释放 ${cleanupReport.reclaimedBytes} 字节`
          : '本地加工与上传已完成'
        : `部分或全部目标网盘上传失败，已硬拦截保留本地源文件（${cleanupReport.message}）`,
      scan: { name: scan.name, primaryCategory: scan.primaryCategory, totalFiles: scan.totalFiles, totalSizeBytes: scan.totalSizeBytes },
      cleanedAds,
      mergedVideos,
      zipInfo,
      uploadResults,
      libraryItem,
      localDeleted: Boolean(cleanupReport.deleted),
      reclaimedBytes: Number(cleanupReport.reclaimedBytes || 0),
      reclaimedBytesTotal: Number(db.getPreference('reclaimedBytesTotal') || 0),
      deletePolicy: {
        requested: deleteLocalAfterUpload,
        stableSeconds,
        cleanupEmptyDirs,
        code: cleanupReport.code,
        message: cleanupReport.message,
        remoteReceipts: cleanupReport.remoteReceipts || [],
      },
    };
    return finalPayload;
  };

  tasks.registerExecutor('local_ingest', runLocalIngestPipeline);
  tasks.registerExecutor('batch_relay', async (payload = {}, ctx) => {
    const items = Array.isArray(payload.items) ? payload.items : [];
    const results = [];
    for (let i = 0; i < items.length; i++) {
      if (ctx.isCancelled()) return { ok: false, code: 'CANCELLED', message: '批量换链任务已取消', results };
      const it = items[i];
      ctx.report({ progress: Math.round((i / Math.max(1, items.length)) * 95), stage: `relaying_${i + 1}_of_${items.length}` });
      const res = await pool.relayShareUrl({
        shareUrl: it.shareUrl || it.url,
        passcode: it.passcode || '',
        provider: it.provider || '',
        title: it.title || '',
        cleanAds: payload.cleanAds !== false,
      });
      if (res.ok && payload.saveToLibrary !== false) {
        library.createItem({
          title: it.title || res.title || '换链资料',
          category: it.category || '',
          sourceType: 'relay',
          links: [{ provider: res.provider, shareUrl: res.shareUrl, passcode: res.passcode, accountId: res.accountId, status: 'alive', alive: true }],
        });
      }
      results.push({ input: it, ...res });
    }
    return { ok: results.some((r) => r.ok) || items.length === 0, total: items.length, succeeded: results.filter((r) => r.ok).length, results };
  });

  function configureHotFolder(opts = {}) {
    const pref = db.getPreference('hotFolder') || {};
    const isCycle = opts.mode === 'cycle';
    const wantEnabled = opts.enabled !== undefined ? Boolean(opts.enabled) : isCycle ? true : !hotFolder.enabled;
    const dir = String(opts.dir ?? pref.dir ?? '').trim();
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
    const isLoopback = isLoopbackOverride === true ? true : isLoopbackAddress(remoteAddress, reqHeaders);
    const currentDeployMode = db.getPreference('deployMode') || deployMode;

    // 鉴权门禁（仅当设置 PAN_ACCESS_TOKEN 时启用，放行 /health）
    if (accessToken && apiPath !== '/health') {
      const authHeader = reqHeaders.authorization || '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const headerToken = reqHeaders['x-pan-token'] || '';
      const queryToken = query.get('token') || query.get('access_token') || '';
      if (bearer !== accessToken && headerToken !== accessToken && queryToken !== accessToken) {
        return makeJsonResponse({ ok: false, code: 'UNAUTHORIZED', message: '访问令牌无效或缺失，请提供正确的 PAN_ACCESS_TOKEN' }, 401);
      }
    }

    try {
      // 1. 健康检查
      if (method === 'GET' && apiPath === '/health') {
        const [ffmpegTools, rcloneInfo] = await Promise.all([
          detectFfmpegTools({ execFileFn: options.execFileFn }),
          detectRcloneBinary({ execFileFn: options.execFileFn }),
        ]);
        const isoGate = isolationVault.assertAccessAllowed({ remoteAddress, headers: reqHeaders, deployMode: currentDeployMode });
        return makeJsonResponse({
          ok: true,
          status: 'healthy',
          service: 'heyang-pan-workbench',
          productName: '禾杨云盘工坊',
          version: '1.0.0',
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
            ffmpeg: ffmpegTools.ffmpeg,
            ffprobe: ffmpegTools.ffprobe,
            rclone: rcloneInfo,
          },
          stats: db.getStats(),
          timestamp: nowIso(),
        });
      }

      // 2. 偏好设置
      if (apiPath === '/preferences') {
        if (method === 'GET') {
          return makeJsonResponse({ ok: true, preferences: sanitizePreferencesForClient(db.getAllPreferences()) });
        }
        if (method === 'PUT' || method === 'PATCH') {
          const patch = { ...(body || {}) };
          // 只读统计字段：禁止外部请求直接伪造篡改累计已释放字节
          delete patch.reclaimedBytesTotal;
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
          return makeJsonResponse({ ok: true, preferences: sanitizePreferencesForClient(updated) });
        }
      }

      // 3. 搜索源管理
      if (apiPath === '/sources') {
        if (method === 'GET') {
          return makeJsonResponse({ ok: true, sources: searchGateway.listSources() });
        }
        if (method === 'POST') {
          const source = searchGateway.createSource(body || {});
          return makeJsonResponse({ ok: true, source }, 201);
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
          const source = searchGateway.updateSource(sid, body || {});
          return source ? makeJsonResponse({ ok: true, source }) : makeJsonResponse({ ok: false, message: '搜索源不存在' }, 404);
        }
        if (method === 'DELETE') {
          const deleted = searchGateway.deleteSource(sid);
          return deleted ? makeJsonResponse({ ok: true, deletedId: sid }) : makeJsonResponse({ ok: false, message: '搜索源不存在' }, 404);
        }
      }

      // 4. 发现搜索、测活与换链
      if (method === 'POST' && apiPath === '/discover/search') {
        const res = await searchGateway.search(body || {});
        return makeJsonResponse(res);
      }
      if (method === 'POST' && apiPath === '/discover/check-links') {
        const links = Array.isArray(body?.links) ? body.links : body?.url ? [{ url: body.url, passcode: body.passcode || '' }] : [];
        const results = await batchProbeShareLinks(links, { httpClient: options.httpClient, concurrency: Number(body?.concurrency || 5) });
        return makeJsonResponse({ ok: true, count: results.length, results });
      }
      if (method === 'POST' && apiPath === '/discover/relay') {
        if (Array.isArray(body?.items) && body.items.length > 0) {
          if (body.async === true) {
            const task = tasks.createTask({
              type: 'batch_relay',
              title: `批量转存换链 (${body.items.length} 项)`,
              payload: body,
            });
            return makeJsonResponse({ ok: true, queued: true, task }, 202);
          }
          const results = [];
          for (const it of body.items) {
            const r = await pool.relayShareUrl({
              shareUrl: it.shareUrl || it.url,
              passcode: it.passcode || '',
              provider: it.provider || '',
              title: it.title || '',
              cleanAds: body.cleanAds !== false,
            });
            if (r.ok && body.saveToLibrary !== false) {
              library.createItem({
                title: it.title || r.title || '转存资料',
                category: it.category || '',
                sourceType: 'relay',
                links: [{ provider: r.provider, shareUrl: r.shareUrl, passcode: r.passcode, accountId: r.accountId, status: 'alive', alive: true }],
              });
            }
            results.push({ input: it, ...r });
          }
          return makeJsonResponse({ ok: results.some((r) => r.ok), total: results.length, succeeded: results.filter((r) => r.ok).length, results });
        }

        const res = await pool.relayShareUrl({
          shareUrl: body?.shareUrl || body?.url || '',
          passcode: body?.passcode || '',
          provider: body?.provider || '',
          title: body?.title || '',
          requiredBytes: Number(body?.requiredBytes || 0),
          cleanAds: body?.cleanAds !== false,
        });
        if (res.ok && body?.saveToLibrary) {
          const item = library.createItem({
            title: body?.title || res.title || '转存资料',
            category: body?.category || '',
            sourceType: 'relay',
            links: [{ provider: res.provider, shareUrl: res.shareUrl, passcode: res.passcode, accountId: res.accountId, status: 'alive', alive: true }],
          });
          res.libraryItem = item;
        }
        return makeJsonResponse(res, res.ok ? 200 : 400);
      }

      // 5. 本地全品类加工与热文件夹
      if (method === 'POST' && apiPath === '/ingest/scan-local') {
        const target = String(body?.path || body?.targetPath || '').trim();
        if (!target) return makeJsonResponse({ ok: false, message: '请提供本地目录或文件路径 path' }, 400);
        const scan = scanLocalTarget(target, { extraAdPatterns: body?.extraAdPatterns || [] });
        const ffmpegTools = await detectFfmpegTools({ execFileFn: options.execFileFn });
        return makeJsonResponse({ ok: true, ...scan, ffmpeg: ffmpegTools });
      }
      if (method === 'POST' && apiPath === '/ingest/clean-ads') {
        const res = cleanLocalAdFiles({
          targetPath: body?.path || body?.targetPath || '',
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
        const target = String(body?.path || body?.localPath || '').trim();
        if (!target) return makeJsonResponse({ ok: false, message: '请提供待上传路径 path' }, 400);
        const task = tasks.createTask({
          type: 'local_ingest',
          title: `本地加工上传：${body?.title || path.basename(target)}`,
          payload: body || {},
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
            health: query.get('health') || '',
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
      if (method === 'POST' && apiPath === '/library/promo-copy') {
        return makeJsonResponse(library.generatePromoCopy(body || {}));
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
        if (method === 'POST' && apiPath === '/pool/browser-login/extract') {
          const res = await browserLogin.extractNow(body?.sessionId || body?.id || query.get('sessionId') || query.get('id') || '');
          return makeJsonResponse(res, res.status || (res.ok ? 200 : 400));
        }
        if (method === 'POST' && apiPath === '/pool/browser-login/cancel') {
          const res = await browserLogin.cancelSession(body?.sessionId || body?.id || query.get('sessionId') || query.get('id') || '');
          return makeJsonResponse(res);
        }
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
        return makeJsonResponse(await agent.probeModelGateway());
      }
      if (method === 'GET' && apiPath === '/agent/tools') {
        const tools = agent.getToolSpecs();
        return makeJsonResponse({ ok: true, tools, count: tools.length });
      }
      if (method === 'POST' && apiPath === '/agent/chat') {
        const res = await agent.chat(body || {});
        return makeJsonResponse(res, res.ok ? 200 : 502);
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
      if (accessToken) {
        const hdrs = normalizeHeaders(req.headers);
        const bearer = (hdrs.authorization || '').replace(/^Bearer\s+/i, '').trim();
        const qTok = urlObj.searchParams.get('token') || urlObj.searchParams.get('access_token') || '';
        if (bearer !== accessToken && hdrs['x-pan-token'] !== accessToken && qTok !== accessToken) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders });
          res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', message: 'SSE 鉴权失败' }));
          return true;
        }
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
        version: '1.0.0',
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
    const remoteAddress = String(reqOpts.remoteAddress || (reqOpts.isLoopback ? '127.0.0.1' : '127.0.0.1'));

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
          push('hello', { service: 'heyang-pan-workbench', version: '1.0.0', connectedAt: nowIso(), hostMode: reqOpts.hostMode || 'fetch' });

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
      isLoopbackOverride: reqOpts.isLoopback === true ? true : null,
    });
    return new Response(result.body, { status: result.status, headers: result.headers });
  }

  function close() {
    void browserLogin.disposeAll();
    hotFolder.stop();
    isolationVault.close();
    db.close();
  }

  return {
    repoRoot,
    dataDir,
    webDir,
    eventBus,
    db,
    vault,
    pool,
    browserLogin,
    searchGateway,
    library,
    isolationVault,
    tasks,
    hotFolder,
    agent,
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
        server.listen(listenPort, listenHost, () => {
          server.off('error', reject);
          const addr = server.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
          resolve({ host: listenHost, port: actualPort, url: `http://${listenHost}:${actualPort}` });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => {
          runtime.close();
          resolve();
        });
      });
    },
  };
}
