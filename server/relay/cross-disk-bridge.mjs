/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【智能双轨跨盘同步桥接引擎 (server/relay/cross-disk-bridge.mjs)】
 * 彻底告别“仅同盘转存”与“全目录落地打巨型 ZIP 爆盘”限制，实现双轨 × 零落盘纯内存流式接力：
 * - 轨道 A（同盘 0 流量秒转存 `same_disk_instant`）：源网盘与目标网盘一致时，走云端秒转存换链（零本地占盘）；
 * - 轨道 B（异构跨盘桥接 — 零落盘优先 + 保原目录结构逐文件接力）：
 *   1. 用源盘号池将外部分享链（支持 `selectedFids` 精准选文件）转存到源盘临时区 `/HeyangPan_Bridge_Tmp/<jobId>/`；
 *   2. 前置异构目标盘剩余空间预检，容量不足立刻拦截绝不盲传；
 *   3. 零落盘纯内存分片管道（夸克/百度/UC/阿里/迅雷互跨默认启用）：
 *      - Pass 1（`streamComputeSourceHashes`）：边读源直链流边算 MD5/SHA1/4MB block_md5，本地硬盘写入 0 B；
 *      - 命中目标盘秒传 → `zero_disk_instant`（0 B 落盘、0 二次下载）；
 *      - 未命中秒传 → Pass 2（`createRemoteChunkReader` + `uploadFromStreamSource`）4MB~10MB 纯内存滑动窗口分片直传 → `zero_disk_stream`（0 B 落盘、恒定低内存）；
 *   4. 逐文件滚动中转降级（Google Drive `rclone` / 无流式上传能力的驱动）：
 *      - 单文件安全熔断校验 `file.size <= min(本机剩余空间 * 50%, crossDiskMaxBytes)`；
 *      - 逐文件下载 → 还原原始子目录树直传 → 传完该文件立刻物理删除释放本机空间再传下一文件（`rolling_file_cache`）；
 *   5. finally 硬保证：无论成功、失败还是熔断取消，彻底清空 `data/tmp-bridge/<jobId>/` 与源盘临时区（含变空的父目录）零残留！
 */
import fs from 'node:fs';
import path from 'node:path';
import { createId } from '../db/database.mjs';
import {
  createRemoteChunkReader,
  delay,
  guessMimeType,
  sanitizeDiagnosticMessage,
  streamComputeSourceHashes,
  truncateNameByUtf8Bytes,
} from '../cloud/base.mjs';
import { detectNetdiskProvider } from '../cloud/link-checker.mjs';
import { getProviderMeta } from '../cloud/registry.mjs';
import { getDiskSpaceStats } from '../media/processor.mjs';

export const DEFAULT_CROSS_DISK_MAX_BYTES = 20 * 1024 * 1024 * 1024; // 20 GiB
export const BRIDGE_CLOUD_TEMP_ROOT = 'HeyangPan_Bridge_Tmp';

function sanitizeFileName(rawName = '', fallback = 'file') {
  return truncateNameByUtf8Bytes(String(rawName || ''), 180, { preserveExt: true, fallback });
}

function formatBytesHuman(bytes = 0) {
  const n = Math.max(0, Number(bytes || 0));
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

async function removeDirForceWithRetry(dirPath, attempts = 6) {
  if (!dirPath) return true;
  for (let i = 0; i < attempts; i++) {
    try {
      if (!fs.existsSync(dirPath)) return true;
      fs.rmSync(dirPath, { recursive: true, force: true });
      if (!fs.existsSync(dirPath)) return true;
    } catch {
      await delay(120 * (i + 1));
    }
  }
  return !fs.existsSync(dirPath);
}

/** 计算跨盘本地中转熔断上限：min(本机剩余空间 * 50%, crossDiskMaxBytes) */
export function computeBridgeCacheLimit({ freeBytes = 0, crossDiskMaxBytes = DEFAULT_CROSS_DISK_MAX_BYTES } = {}) {
  const configuredMax = Math.max(64 * 1024 * 1024, Number(crossDiskMaxBytes || DEFAULT_CROSS_DISK_MAX_BYTES));
  const diskFree = Math.max(0, Number(freeBytes || 0));
  if (diskFree <= 0) {
    return {
      limitBytes: configuredMax,
      diskFreeBytes: 0,
      halfFreeBytes: 0,
      configuredMaxBytes: configuredMax,
    };
  }
  const halfFreeBytes = Math.floor(diskFree * 0.5);
  return {
    limitBytes: Math.min(halfFreeBytes, configuredMax),
    diskFreeBytes: diskFree,
    halfFreeBytes,
    configuredMaxBytes: configuredMax,
  };
}

/** 统一调用各网盘驱动 ensureDir 创建/定位单级子目录 */
async function ensureProviderChildDir(client, provider, { parentId = '', parentPath = '/', dirName = '' } = {}) {
  const seg = truncateNameByUtf8Bytes(String(dirName || '').trim(), 180, { preserveExt: false, fallback: '' });
  if (!seg) return { ok: true, dirId: parentId, dirPath: parentPath };
  if (!client || typeof client.ensureDir !== 'function') {
    const joined = parentPath === '/' ? `/${seg}` : `${parentPath.replace(/\/+$/, '')}/${seg}`;
    return { ok: true, dirId: parentId, dirPath: joined, skippedEnsure: true };
  }

  let res;
  if (provider === 'baidu') {
    const cleanParent = String(parentPath || '/').replace(/\/+$/, '');
    const fullPath = `${cleanParent === '/' ? '' : cleanParent}/${seg}`;
    res = await client.ensureDir({ dir: fullPath });
    if (!res?.ok) return res || { ok: false, message: `创建百度目录 ${fullPath} 失败` };
    return {
      ok: true,
      dirId: String(res.fs_id || res.fid || ''),
      fsId: res.fs_id ?? '',
      dirPath: String(res.dir || res.path || fullPath),
    };
  }
  if (provider === 'google_drive') {
    const cleanParent = String(parentPath || '').replace(/^\/+|\/+$/g, '');
    const fullPath = cleanParent ? `${cleanParent}/${seg}` : seg;
    res = await client.ensureDir({ dirName: fullPath });
    if (!res?.ok) return res || { ok: false, message: `创建 Google Drive 目录 ${fullPath} 失败` };
    return { ok: true, dirId: fullPath, dirPath: fullPath };
  }
  if (provider === 'aliyun') {
    res = await client.ensureDir({ parentFileId: parentId || 'root', dirName: seg });
    if (!res?.ok) return res || { ok: false, message: `创建阿里云盘目录 ${seg} 失败` };
    const id = String(res.file_id || res.fid || 'root');
    return { ok: true, dirId: id, dirPath: `${parentPath.replace(/\/+$/, '')}/${seg}` };
  }
  if (provider === 'caiyun') {
    res = await client.ensureDir({ parentFileId: parentId || '/', dirName: seg });
    if (!res?.ok) return res || { ok: false, message: `创建移动云盘目录 ${seg} 失败` };
    const id = String(res.file_id || res.fid || '/');
    return { ok: true, dirId: id, dirPath: `${parentPath.replace(/\/+$/, '')}/${seg}` };
  }
  if (provider === 'xunlei') {
    res = await client.ensureDir({ parentId: parentId || '', dirName: seg });
    if (!res?.ok) return res || { ok: false, message: `创建迅雷目录 ${seg} 失败` };
    const id = String(res.id || res.fid || '');
    return { ok: true, dirId: id, dirPath: `${parentPath.replace(/\/+$/, '')}/${seg}` };
  }
  // quark / uc
  res = await client.ensureDir({ pdirFid: parentId || '0', dirName: seg });
  if (!res?.ok) return res || { ok: false, message: `创建目录 ${seg} 失败` };
  const id = String(res.fid || res.file_id || '0');
  return { ok: true, dirId: id, dirPath: `${parentPath.replace(/\/+$/, '')}/${seg}` };
}

/** 统一调用各网盘驱动的本地单文件上传（滚动降级通道使用） */
async function uploadLocalFileToTargetDir(client, provider, { localPath, dirId = '', dirPath = '/HeyangPan_Bridge', fileName = '', onProgress = null } = {}) {
  if (provider === 'baidu') {
    return client.uploadLocalFile({ localPath, remoteDir: dirPath || '/HeyangPan_Bridge', fileName, onProgress });
  }
  if (provider === 'google_drive') {
    const cleanDir = String(dirPath || 'HeyangPan_ColdBackup').replace(/^\/+|\/+$/g, '') || 'HeyangPan_ColdBackup';
    return client.uploadLocalFile({ localPath, remoteDir: cleanDir, fileName, onProgress });
  }
  if (provider === 'aliyun' || provider === 'caiyun') {
    return client.uploadLocalFile({
      localPath,
      toParentFileId: dirId || (provider === 'aliyun' ? 'root' : '/'),
      fileName,
      onProgress,
    });
  }
  if (provider === 'xunlei') {
    return client.uploadLocalFile({ localPath, toParentId: dirId || '', fileName, onProgress });
  }
  // quark / uc
  return client.uploadLocalFile({ localPath, toPdirFid: dirId || '0', fileName, onProgress });
}

/** 统一调用各网盘驱动的零落盘纯内存分片上传 */
async function uploadStreamToTargetDir(
  client,
  provider,
  { fileName, size, md5, sha1, sha256, blockMd5List, mimeType, dirId = '', dirPath = '/HeyangPan_Bridge', readChunk, onProgress = null } = {}
) {
  if (provider === 'baidu') {
    return client.uploadFromStreamSource({
      fileName,
      size,
      blockMd5List,
      remoteDir: dirPath || '/HeyangPan_Bridge',
      readChunk,
      onProgress,
    });
  }
  if (provider === 'aliyun') {
    return client.uploadFromStreamSource({
      fileName,
      size,
      sha1,
      mimeType,
      toParentFileId: dirId || 'root',
      readChunk,
      onProgress,
    });
  }
  if (provider === 'caiyun') {
    return client.uploadFromStreamSource({
      fileName,
      size,
      sha256,
      sha1,
      mimeType,
      toParentFileId: dirId || '/',
      readChunk,
      onProgress,
    });
  }
  if (provider === 'xunlei') {
    return client.uploadFromStreamSource({
      fileName,
      size,
      sha1,
      mimeType,
      toParentId: dirId || '',
      readChunk,
      onProgress,
    });
  }
  if (provider === 'google_drive') {
    return client.uploadFromStreamSource({
      fileName,
      size,
      mimeType,
      remoteDir: dirPath || 'HeyangPan_ColdBackup',
      parentId: dirId && !dirId.includes('/') ? dirId : '',
      readChunk,
      onProgress,
    });
  }
  // quark / uc
  return client.uploadFromStreamSource({
    fileName,
    size,
    md5,
    sha1,
    mimeType,
    toPdirFid: dirId || '0',
    readChunk,
    onProgress,
  });
}

export class CrossDiskBridgeEngine {
  constructor({ db, pool, dataDir, eventBus = null, brandKit = null, getDiskSpaceFn = getDiskSpaceStats } = {}) {
    this.db = db;
    this.pool = pool;
    this.dataDir = path.resolve(dataDir || db?.dataDir || path.join(process.cwd(), 'data'));
    this.tmpBridgeRoot = path.join(this.dataDir, 'tmp-bridge');
    this.eventBus = eventBus;
    this.brandKit = brandKit;
    this.getDiskSpaceFn = typeof getDiskSpaceFn === 'function' ? getDiskSpaceFn : getDiskSpaceStats;
  }

  setBrandKit(brandKit) {
    this.brandKit = brandKit;
  }

  _emitPulse(payload) {
    if (this.eventBus && typeof this.eventBus.emit === 'function') {
      this.eventBus.emit('topology.pulse', {
        source: 'bridge',
        ...payload,
      });
    }
  }

  _normalizeTargets({ sourceProvider, targetProviders = [], coldBackupGoogle = false } = {}) {
    const out = [];
    const seen = new Set();
    const rawList = Array.isArray(targetProviders) ? targetProviders : [];
    for (const p of rawList) {
      const pid = String(p || '').trim().toLowerCase();
      if (!pid || seen.has(pid)) continue;
      seen.add(pid);
      out.push(pid);
    }
    if (coldBackupGoogle && !seen.has('google_drive')) {
      seen.add('google_drive');
      out.push('google_drive');
    }
    if (out.length === 0 && sourceProvider && sourceProvider !== 'unknown') {
      out.push(sourceProvider);
    }
    return out;
  }

  async _cleanupSourceCloudTemp(
    srcClient,
    srcProvider,
    { parentTempDirRes = null, tempDirRes = null, savedFids = [], savedPaths = [], tempDirPath = '' } = {}
  ) {
    if (!srcClient || typeof srcClient.deleteFiles !== 'function') return false;
    let childDeleted = false;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (srcProvider === 'baidu') {
          const targets = [];
          if (tempDirRes?.dir || tempDirRes?.path || tempDirPath) {
            targets.push(String(tempDirRes?.dir || tempDirRes?.path || tempDirPath));
          } else if (Array.isArray(savedPaths) && savedPaths.length > 0) {
            targets.push(...savedPaths);
          }
          if (targets.length === 0) {
            childDeleted = true;
            break;
          }
          const del = await srcClient.deleteFiles({ paths: targets });
          if (del?.ok) {
            childDeleted = true;
            break;
          }
        } else {
          const dirId = String(tempDirRes?.fid || tempDirRes?.file_id || tempDirRes?.id || '').trim();
          const targetIds = dirId ? [dirId] : (Array.isArray(savedFids) ? savedFids : []).map(String).filter(Boolean);
          if (targetIds.length === 0) {
            childDeleted = true;
            break;
          }
          const del = await srcClient.deleteFiles({ fids: targetIds, fileIds: targetIds });
          if (del?.ok) {
            childDeleted = true;
            break;
          }
        }
        if (attempt === 0) await delay(400);
      }

      // 彻底清零：若父目录 /HeyangPan_Bridge_Tmp 已空，一并删除父目录，绝不在用户网盘根目录留空文件夹垃圾
      if (childDeleted && typeof srcClient.listDir === 'function') {
        try {
          if (srcProvider === 'baidu') {
            const parentPath = String(parentTempDirRes?.dir || parentTempDirRes?.path || `/${BRIDGE_CLOUD_TEMP_ROOT}`);
            const listed = await srcClient.listDir({ dir: parentPath, page: 1, num: 20 });
            if (listed?.ok && Array.isArray(listed.files) && listed.files.length === 0) {
              await srcClient.deleteFiles({ paths: [parentPath] }).catch(() => {});
            }
          } else {
            let parentId = String(parentTempDirRes?.fid || parentTempDirRes?.file_id || parentTempDirRes?.id || '').trim();
            if (!parentId) {
              const rootList =
                srcProvider === 'xunlei'
                  ? await srcClient.listDir({ parentId: '', limit: 100 })
                  : srcProvider === 'aliyun'
                    ? await srcClient.listDir({ parentFileId: 'root', limit: 100 })
                    : srcProvider === 'caiyun'
                      ? await srcClient.listDir({ parentFileId: '/', pageSize: 100 })
                      : await srcClient.listDir({ pdirFid: '0', page: 1, size: 100 });
              const found = (rootList?.files || []).find((f) => f.dir && f.file_name === BRIDGE_CLOUD_TEMP_ROOT);
              if (found) parentId = String(found.fid || found.file_id || found.id || '').trim();
            }
            if (parentId) {
              const listed =
                srcProvider === 'xunlei'
                  ? await srcClient.listDir({ parentId, limit: 20 })
                  : srcProvider === 'aliyun'
                    ? await srcClient.listDir({ parentFileId: parentId, limit: 20 })
                    : srcProvider === 'caiyun'
                      ? await srcClient.listDir({ parentFileId: parentId, pageSize: 20 })
                      : await srcClient.listDir({ pdirFid: parentId, page: 1, size: 20 });
              if (listed?.ok && Array.isArray(listed.files) && listed.files.length === 0) {
                await srcClient.deleteFiles({ fids: [parentId], fileIds: [parentId] }).catch(() => {});
              }
            }
          }
        } catch {
          // 忽略检查空父目录时的瞬态异常，不影响主清理判定
        }
      }
      return childDeleted;
    } catch {
      return childDeleted;
    }
  }

  /**
   * 智能双轨执行单条资源的同盘秒转 + 零落盘/保原目录结构异构跨盘桥接。
   * 同一资源产出的所有网盘分享链 + Google Drive 冷备信息均聚合返回，供调用方写入同一条 library_items。
   */
  async bridgeShareToTargets({
    shareUrl,
    passcode = '',
    sourceProvider = '',
    targetProviders = [],
    targetAccountIds = null,
    selectedFids = [],
    coldBackupGoogle = false,
    title = '',
    cleanAds = true,
    attachBrandKit = undefined,
    brandKitAssetIds = null,
    brandKitPlacement = '',
    privateOnly = false,
    jobId = '',
    onProgress = null,
    isCancelled = () => false,
  } = {}) {
    const cleanUrl = String(shareUrl || '').trim();
    if (!cleanUrl) {
      return {
        ok: false,
        partial: false,
        code: 'INVALID_SHARE_URL',
        message: '分享链接不能为空',
        links: [],
        trackResults: [],
        targetResults: [],
        perProvider: {},
        errors: [],
      };
    }

    const srcProvider = String(sourceProvider || detectNetdiskProvider(cleanUrl) || 'unknown').trim().toLowerCase();
    const srcMeta = getProviderMeta(srcProvider);
    const allTargets = this._normalizeTargets({ sourceProvider: srcProvider, targetProviders, coldBackupGoogle });
    const accountIdMap = targetAccountIds && typeof targetAccountIds === 'object' ? targetAccountIds : {};
    const normalizedSelectedFids = Array.isArray(selectedFids) ? selectedFids.filter(Boolean) : [];
    if (allTargets.length === 0) {
      return {
        ok: false,
        partial: false,
        code: 'NO_TARGET_PROVIDER',
        message: '请至少选择一个目标网盘',
        links: [],
        trackResults: [],
        targetResults: [],
        perProvider: {},
        errors: [],
      };
    }

    const sameDiskTargets = allTargets.filter((p) => p === srcProvider);
    const crossDiskTargets = allTargets.filter((p) => p !== srcProvider);
    const safeJobId = String(jobId || createId('brg')).replace(/[^A-Za-z0-9_-]/g, '');

    const report = (patch) => {
      if (typeof onProgress === 'function') onProgress(patch);
    };

    const aggregatedLinks = [];
    const trackResults = [];
    const errors = [];
    const brandKitAttached = [];
    const brandKitWarnings = [];
    let resolvedTitle = String(title || '').trim();
    let totalSizeBytes = 0;
    let totalFileCount = 0;
    let localDiskPeakBytes = 0;
    let googleBackupStatus = 'none';
    let googleBackupPath = '';
    const cleanup = {
      localDir: '',
      localCleaned: true,
      sourceTempDir: '',
      sourceTempCleaned: true,
    };

    // ==================== 轨道 A：同盘 0 流量秒转存 ====================
    if (sameDiskTargets.length > 0) {
      if (isCancelled()) {
        return { ok: false, code: 'CANCELLED', message: '任务已取消', links: [], trackResults, errors, brandKitAttached, brandKitWarnings };
      }
      report({ progress: 12, stage: `same_disk_relay_${srcProvider}`, speedBps: 0 });
      this._emitPulse({
        source: 'relay',
        type: 'same_disk_relay',
        fromProvider: srcProvider,
        toProvider: srcProvider,
        provider: srcProvider,
        providers: [srcProvider],
        stage: 5,
        speedBps: 0,
        bytesPerSec: 0,
        transferMode: 'same_disk_instant',
        localDiskPeakBytes: 0,
        label: `同盘云端秒转 · ${srcMeta?.name || srcProvider}`,
      });

      const relayRes = await this.pool.relayShareUrl({
        shareUrl: cleanUrl,
        passcode,
        provider: srcProvider,
        accountId: String(accountIdMap[srcProvider] || '').trim(),
        selectedFids: normalizedSelectedFids,
        title: resolvedTitle,
        cleanAds,
        attachBrandKit,
        brandKitAssetIds,
        brandKitPlacement,
        privateOnly,
      });

      if (relayRes.ok) {
        if (!resolvedTitle && relayRes.title) resolvedTitle = relayRes.title;
        if (Array.isArray(relayRes.brandKitAttached) && relayRes.brandKitAttached.length > 0) {
          brandKitAttached.push(...relayRes.brandKitAttached.map((a) => ({ ...a, provider: relayRes.provider, track: 'A_same_disk' })));
        }
        if (Array.isArray(relayRes.brandKitWarnings) && relayRes.brandKitWarnings.length > 0) {
          brandKitWarnings.push(...relayRes.brandKitWarnings);
        }
        if (relayRes.savedNoShare || !relayRes.shareUrl) {
          const isExtForbidden =
            relayRes.code === 'ALIYUN_SHARE_EXT_FORBIDDEN' ||
            relayRes.shareError?.code === 'ALIYUN_SHARE_EXT_FORBIDDEN';
          const needRealName = !isExtForbidden && relayRes.needRealName !== false;
          aggregatedLinks.push({
            provider: relayRes.provider,
            shareUrl: '',
            passcode: '',
            accountId: relayRes.accountId || '',
            status: 'saved_no_share',
            savedNoShare: true,
            alive: null,
            isVoid: false,
            lastReason: isExtForbidden ? 'saved_no_share_ext_forbidden' : 'saved_no_share_need_realname',
            remotePath: relayRes.remotePath || '',
          });
          trackResults.push({
            track: 'A_same_disk',
            provider: relayRes.provider,
            ok: true,
            savedNoShare: true,
            needRealName,
            status: 'saved_no_share',
            transferMode: 'same_disk_instant',
            localDiskPeakBytes: 0,
            shareUrl: '',
            passcode: '',
            accountId: relayRes.accountId,
            remotePath: relayRes.remotePath || '',
            code: isExtForbidden ? 'ALIYUN_SHARE_EXT_FORBIDDEN' : (relayRes.shareError?.code || 'UC_REAL_NAME_REQUIRED'),
            message: isExtForbidden ? '已存盘（阿里禁分享此后缀）' : (relayRes.message || '已存盘（待实名建链）'),
            brandKitAttached: relayRes.brandKitAttached || [],
          });
        } else {
          aggregatedLinks.push({
            provider: relayRes.provider,
            shareUrl: relayRes.shareUrl,
            passcode: relayRes.passcode || '',
            accountId: relayRes.accountId || '',
            status: 'alive',
            alive: true,
          });
          trackResults.push({
            track: 'A_same_disk',
            provider: relayRes.provider,
            ok: true,
            transferMode: 'same_disk_instant',
            localDiskPeakBytes: 0,
            shareUrl: relayRes.shareUrl,
            passcode: relayRes.passcode || '',
            accountId: relayRes.accountId,
            brandKitAttached: relayRes.brandKitAttached || [],
          });
        }
      } else {
        const msg = relayRes.message || `${srcMeta?.name || srcProvider} 同盘秒转存失败`;
        errors.push({ track: 'A_same_disk', provider: srcProvider, code: relayRes.code || 'RELAY_FAILED', message: msg });
        trackResults.push({ track: 'A_same_disk', provider: srcProvider, ok: false, code: relayRes.code, message: msg });
      }
    }

    // ==================== 轨道 B：异构跨盘桥接（零落盘优先 + 保原目录结构逐文件接力） ====================
    if (crossDiskTargets.length > 0) {
      if (isCancelled()) {
        return {
          ok: aggregatedLinks.length > 0,
          code: 'CANCELLED',
          message: '任务已取消',
          sourceProvider: srcProvider,
          targetProviders: allTargets,
          title: resolvedTitle,
          links: aggregatedLinks,
          trackResults,
          errors,
          cleanup,
        };
      }

      if (!srcMeta || !srcMeta.capabilities.includes('direct_download')) {
        const msg = `源链接所属网盘（${srcMeta?.name || srcProvider || '未知网盘'}）暂不支持直链提取，无法作为跨盘桥接源`;
        for (const t of crossDiskTargets) {
          errors.push({ track: 'B_cross_disk', provider: t, code: 'SOURCE_DOWNLOAD_UNSUPPORTED', message: msg });
          trackResults.push({ track: 'B_cross_disk', provider: t, ok: false, code: 'SOURCE_DOWNLOAD_UNSUPPORTED', message: msg });
        }
      } else {
        const srcAccountRow = this.pool.selectNextAccount(srcProvider, {
          preferredAccountId: String(accountIdMap[srcProvider] || '').trim(),
        });
        if (!srcAccountRow) {
          const msg = `跨盘桥接需要先在「号池节点」添加至少 1 个源网盘（${srcMeta.name}）账号以获取高速下载直链`;
          for (const t of crossDiskTargets) {
            errors.push({ track: 'B_cross_disk', provider: t, code: 'SOURCE_ACCOUNT_REQUIRED', message: msg });
            trackResults.push({ track: 'B_cross_disk', provider: t, ok: false, code: 'SOURCE_ACCOUNT_REQUIRED', message: msg });
          }
        } else {
          const srcClient = this.pool._createClientForRow(srcAccountRow);
          const localJobDir = path.join(this.tmpBridgeRoot, safeJobId);
          const cloudTempRelDir = `${BRIDGE_CLOUD_TEMP_ROOT}/${safeJobId}`;
          cleanup.localDir = localJobDir;
          cleanup.sourceTempDir = `/${cloudTempRelDir}`;
          cleanup.localCleaned = false;
          cleanup.sourceTempCleaned = false;

          let parentTempDirRes = null;
          let tempDirRes = null;
          let transferRes = null;

          try {
            // B1. 在源盘创建临时目录 /HeyangPan_Bridge_Tmp/<jobId>/ 并转存源分享链（支持 selectedFids）
            report({ progress: 18, stage: `bridge_source_transfer_${srcProvider}`, speedBps: 0 });
            this._emitPulse({
              type: 'bridge_source_transfer',
              fromProvider: srcProvider,
              toProvider: crossDiskTargets[0],
              provider: srcProvider,
              providers: [srcProvider, ...crossDiskTargets],
              stage: 1,
              speedBps: 0,
              bytesPerSec: 0,
              label: `跨盘拉取源盘临时区 · ${srcMeta.name}`,
            });

            if (typeof srcClient.ensureDir === 'function') {
              parentTempDirRes = await srcClient.ensureDir(
                srcProvider === 'baidu' ? { dir: `/${BRIDGE_CLOUD_TEMP_ROOT}` } : { dirName: BRIDGE_CLOUD_TEMP_ROOT }
              );
              if (!parentTempDirRes.ok) {
                throw Object.assign(new Error(parentTempDirRes.message || `创建源盘临时根目录 /${BRIDGE_CLOUD_TEMP_ROOT} 失败`), {
                  code: parentTempDirRes.code || 'SOURCE_TEMP_DIR_FAILED',
                });
              }
              tempDirRes = await srcClient.ensureDir(
                srcProvider === 'baidu'
                  ? { dir: `/${cloudTempRelDir}` }
                  : srcProvider === 'xunlei'
                    ? { parentId: parentTempDirRes.id || parentTempDirRes.fid || '', dirName: safeJobId }
                    : srcProvider === 'aliyun' || srcProvider === 'caiyun'
                      ? {
                          parentFileId: parentTempDirRes.file_id || parentTempDirRes.fid || (srcProvider === 'aliyun' ? 'root' : '/'),
                          dirName: safeJobId,
                        }
                      : { pdirFid: parentTempDirRes.fid || '0', dirName: safeJobId }
              );
              if (!tempDirRes.ok) {
                throw Object.assign(new Error(tempDirRes.message || `创建源盘临时目录 /${cloudTempRelDir} 失败`), {
                  code: tempDirRes.code || 'SOURCE_TEMP_DIR_FAILED',
                });
              }
            }

            const transferArg =
              srcProvider === 'baidu'
                ? { shareUrl: cleanUrl, passcode, toDir: tempDirRes?.dir || `/${cloudTempRelDir}`, selectedFids: normalizedSelectedFids }
                : srcProvider === 'xunlei'
                  ? { shareUrl: cleanUrl, passcode, toParentId: tempDirRes?.id || tempDirRes?.fid || '', cleanAds, selectedFids: normalizedSelectedFids }
                  : srcProvider === 'aliyun' || srcProvider === 'caiyun'
                    ? {
                        shareUrl: cleanUrl,
                        passcode,
                        toParentFileId: tempDirRes?.file_id || tempDirRes?.fid || (srcProvider === 'aliyun' ? 'root' : '/'),
                        cleanAds,
                        selectedFids: normalizedSelectedFids,
                      }
                    : { shareUrl: cleanUrl, passcode, toPdirFid: tempDirRes?.fid || '0', cleanAds, selectedFids: normalizedSelectedFids };

            transferRes = await srcClient.transferShareUrl(transferArg);
            if (!transferRes.ok) {
              throw Object.assign(new Error(transferRes.message || `${srcMeta.name} 源链转存至临时区失败`), {
                code: transferRes.code || 'SOURCE_TRANSFER_FAILED',
              });
            }
            if (!resolvedTitle && transferRes.share_title) resolvedTitle = transferRes.share_title;

            // B2. 递归列出源盘临时区全部文件（保留原始 relPath 相对子目录结构）
            report({ progress: 26, stage: 'bridge_checking_quota', speedBps: 0 });
            const listArg =
              srcProvider === 'baidu'
                ? {
                    dir: tempDirRes?.dir || `/${cloudTempRelDir}`,
                    savedPaths: transferRes.saved_paths || [],
                    savedFids: transferRes.saved_fids || [],
                    savedFidsInferred: Boolean(transferRes.saved_fids_inferred),
                    cleanAds,
                  }
                : srcProvider === 'xunlei'
                  ? { parentId: tempDirRes?.id || tempDirRes?.fid || '', savedFids: transferRes.saved_fids || [], cleanAds }
                  : srcProvider === 'aliyun' || srcProvider === 'caiyun'
                    ? {
                        parentFileId: tempDirRes?.file_id || tempDirRes?.fid || (srcProvider === 'aliyun' ? 'root' : '/'),
                        savedFids: transferRes.saved_fids || [],
                        cleanAds,
                      }
                    : { pdirFid: tempDirRes?.fid || '0', savedFids: transferRes.saved_fids || [], cleanAds };

            const savedListRes = await srcClient.listSavedFiles(listArg);
            if (!savedListRes.ok) {
              throw Object.assign(new Error(savedListRes.message || '读取源盘临时区文件列表失败'), {
                code: savedListRes.code || 'LIST_SAVED_FAILED',
              });
            }
            const filesToBridge = Array.isArray(savedListRes.files) ? savedListRes.files : [];
            if (filesToBridge.length === 0) {
              throw Object.assign(new Error('源盘临时区未检测到可桥接的有效文件（可能全为广告文件或空目录）'), {
                code: 'EMPTY_BRIDGE_FILES',
              });
            }

            totalSizeBytes = Number(savedListRes.totalBytes || filesToBridge.reduce((s, f) => s + Number(f.size || 0), 0));
            totalFileCount = filesToBridge.length;
            const archiveBaseName = sanitizeFileName(resolvedTitle || `HeyangBridge_${safeJobId}`, safeJobId);

            // B2.5 前置异构目标网盘账号与剩余容量预检
            const targetStates = [];
            for (const tp of crossDiskTargets) {
              const tMeta = getProviderMeta(tp);
              const preferredAccountId = String(accountIdMap[tp] || '').trim();
              if (typeof this.pool.inspectTargetQuotaCapacity === 'function') {
                const cap = this.pool.inspectTargetQuotaCapacity(tp, {
                  requiredBytes: totalSizeBytes,
                  preferredAccountId,
                });
                if (!cap.hasAccount) {
                  const msg = `号池中暂无可用的 ${tMeta?.name || tp} 账号（请先在「号池节点」添加并探活就绪）`;
                  errors.push({ track: 'B_cross_disk', provider: tp, code: 'NO_AVAILABLE_ACCOUNT', message: msg });
                  trackResults.push({ track: 'B_cross_disk', provider: tp, ok: false, code: 'NO_AVAILABLE_ACCOUNT', message: msg });
                  continue;
                }
                if (cap.knownQuota && !cap.enough && totalSizeBytes > 0) {
                  const msg = `目标网盘（${tMeta?.name || tp}）可用空间 ${formatBytesHuman(cap.maxFreeBytes)} 不足待跨盘资源体积 ${formatBytesHuman(totalSizeBytes)}，已提前熔断拦截防止盲下载`;
                  errors.push({
                    track: 'B_cross_disk',
                    provider: tp,
                    code: 'TARGET_DISK_QUOTA_EXCEEDED',
                    message: msg,
                    requiredBytes: totalSizeBytes,
                    freeBytes: cap.maxFreeBytes,
                  });
                  trackResults.push({
                    track: 'B_cross_disk',
                    provider: tp,
                    ok: false,
                    code: 'TARGET_DISK_QUOTA_EXCEEDED',
                    message: msg,
                    requiredBytes: totalSizeBytes,
                    freeBytes: cap.maxFreeBytes,
                  });
                  continue;
                }
              }

              const targetRow = this.pool.selectNextAccount(tp, { preferredAccountId });
              if (!targetRow) {
                const msg = `号池中暂无可用的 ${tMeta?.name || tp} 账号（请先在「号池节点」添加并探活就绪）`;
                errors.push({ track: 'B_cross_disk', provider: tp, code: 'NO_AVAILABLE_ACCOUNT', message: msg });
                trackResults.push({ track: 'B_cross_disk', provider: tp, ok: false, code: 'NO_AVAILABLE_ACCOUNT', message: msg });
                continue;
              }
              const targetClient = this.pool._createClientForRow(targetRow);
              if (!targetClient || (typeof targetClient.uploadFromStreamSource !== 'function' && typeof targetClient.uploadLocalFile !== 'function')) {
                const msg = `${tMeta?.name || tp} 驱动暂不支持直传写入`;
                errors.push({ track: 'B_cross_disk', provider: tp, code: 'CAPABILITY_UNSUPPORTED', message: msg });
                trackResults.push({ track: 'B_cross_disk', provider: tp, ok: false, code: 'CAPABILITY_UNSUPPORTED', message: msg });
                continue;
              }

              const canZeroDisk =
                typeof srcClient.getDownloadUrl === 'function' &&
                typeof targetClient.uploadFromStreamSource === 'function' &&
                (typeof targetClient.supportsZeroDiskStream !== 'function' || targetClient.supportsZeroDiskStream());

              const brandPlan =
                this.brandKit && !privateOnly
                  ? this.brandKit.resolveAttachPlan({
                      scene: 'relay',
                      override: attachBrandKit,
                      provider: tp,
                      privateOnly,
                      assetIds: brandKitAssetIds,
                      placement: brandKitPlacement,
                    })
                  : { shouldAttach: false, assets: [] };

              targetStates.push({
                provider: tp,
                meta: tMeta,
                row: targetRow,
                client: targetClient,
                canZeroDisk,
                brandPlan,
                rootDirId: tp === 'aliyun' ? 'root' : tp === 'caiyun' ? '/' : tp === 'xunlei' ? '' : '0',
                rootDirPath: tp === 'google_drive' ? 'HeyangPan_ColdBackup' : '/HeyangPan_Bridge',
                shareRootDirId: '',
                shareRootDirFsId: '',
                shareRootDirPath: '',
                dirCache: new Map(),
                uploadedItems: [],
                hadRapidUpload: false,
                hadZeroDiskStream: false,
                hadRollingCache: false,
                localDiskPeakBytes: 0,
                failed: false,
                failCode: '',
                failMessage: '',
              });
            }

            if (targetStates.length === 0) {
              report({ progress: 92, stage: 'bridge_targets_preflight_blocked', speedBps: 0 });
            } else {
              // 计算本地滚动中转安全配额（零落盘目标 0 B 占盘，绝不受本机硬盘容量限制；仅需落盘降级的单文件执行单文件熔断校验）
              const diskStats = this.getDiskSpaceFn(this.tmpBridgeRoot);
              const prefCrossMax = Number(this.db?.getPreference?.('crossDiskMaxBytes') || DEFAULT_CROSS_DISK_MAX_BYTES);
              const quota = computeBridgeCacheLimit({
                freeBytes: diskStats?.freeBytes || 0,
                crossDiskMaxBytes: prefCrossMax,
              });

              const needsRollingInitially = targetStates.some((st) => !st.canZeroDisk);
              const maxSingleFileBytes = filesToBridge.reduce((m, f) => Math.max(m, Number(f.size || 0)), 0);
              if (needsRollingInitially && maxSingleFileBytes > quota.limitBytes) {
                const msg = `跨盘临时缓存熔断保护触发：待滚动中转单文件体积 ${formatBytesHuman(maxSingleFileBytes)} 超过安全上限 ${formatBytesHuman(quota.limitBytes)}（min(本机剩余空间的 50%=${formatBytesHuman(quota.halfFreeBytes)}, 配置上限=${formatBytesHuman(quota.configuredMaxBytes)})），已中断防止爆盘`;
                throw Object.assign(new Error(msg), { code: 'BRIDGE_DISK_QUOTA_EXCEEDED', quota, totalSizeBytes, maxSingleFileBytes });
              }

              // B3. 为每个目标盘准备基准目录（多文件时建立独立顶层目录以保原目录结构，单文件直接放 /HeyangPan_Bridge）
              const useDedicatedRootDir = filesToBridge.length > 1;
              const initTargetRoot = async (st) => {
                const baseName = st.provider === 'google_drive' ? 'HeyangPan_ColdBackup' : 'HeyangPan_Bridge';
                const baseParentPath = st.provider === 'google_drive' ? '' : '/';
                const baseRes = await ensureProviderChildDir(st.client, st.provider, {
                  parentId: st.rootDirId,
                  parentPath: baseParentPath,
                  dirName: baseName,
                });
                if (!baseRes.ok) {
                  st.failed = true;
                  st.failCode = baseRes.code || 'TARGET_DIR_FAILED';
                  st.failMessage = baseRes.message || `创建目标目录 ${baseName} 失败`;
                  return;
                }
                st.rootDirId = baseRes.dirId ?? st.rootDirId;
                st.rootDirPath = baseRes.dirPath || st.rootDirPath;
                st.dirCache.set('', { dirId: st.rootDirId, dirPath: st.rootDirPath });

                if (useDedicatedRootDir) {
                  const subName = `${archiveBaseName}`;
                  const topRes = await ensureProviderChildDir(st.client, st.provider, {
                    parentId: st.rootDirId,
                    parentPath: st.rootDirPath,
                    dirName: subName,
                  });
                  if (!topRes.ok) {
                    st.failed = true;
                    st.failCode = topRes.code || 'TARGET_DIR_FAILED';
                    st.failMessage = topRes.message || `创建目标顶层目录 ${subName} 失败`;
                    return;
                  }
                  st.rootDirId = topRes.dirId ?? st.rootDirId;
                  st.rootDirPath = topRes.dirPath || `${st.rootDirPath}/${subName}`;
                  st.shareRootDirId = String(topRes.dirId || '');
                  st.shareRootDirFsId = topRes.fsId ?? topRes.dirId ?? '';
                  st.shareRootDirPath = st.rootDirPath;
                  st.dirCache.set('', { dirId: st.rootDirId, dirPath: st.rootDirPath });
                }
              };

              const ensureTargetRelDir = async (st, relDirParts) => {
                if (!Array.isArray(relDirParts) || relDirParts.length === 0) {
                  return { ok: true, dirId: st.rootDirId, dirPath: st.rootDirPath };
                }
                let curKey = '';
                let curDirId = st.rootDirId;
                let curDirPath = st.rootDirPath;
                for (const seg of relDirParts) {
                  const nextKey = curKey ? `${curKey}/${seg}` : seg;
                  if (st.dirCache.has(nextKey)) {
                    const cached = st.dirCache.get(nextKey);
                    curDirId = cached.dirId;
                    curDirPath = cached.dirPath;
                    curKey = nextKey;
                    continue;
                  }
                  const created = await ensureProviderChildDir(st.client, st.provider, {
                    parentId: curDirId,
                    parentPath: curDirPath,
                    dirName: seg,
                  });
                  if (!created.ok) return created;
                  curDirId = created.dirId ?? curDirId;
                  curDirPath = created.dirPath || `${curDirPath}/${seg}`;
                  st.dirCache.set(nextKey, { dirId: curDirId, dirPath: curDirPath });
                  curKey = nextKey;
                }
                return { ok: true, dirId: curDirId, dirPath: curDirPath };
              };

              for (const st of targetStates) {
                await initTargetRoot(st);
              }

              // B4. 逐文件接力管道（零落盘纯内存分片优先 + 逐文件滚动落盘秒删降级，100% 保留原始子目录树）
              let completedFileBytes = 0;

              for (let fi = 0; fi < filesToBridge.length; fi++) {
                if (isCancelled()) {
                  throw Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });
                }
                const activeStates = targetStates.filter((s) => !s.failed);
                if (activeStates.length === 0) break;

                const f = filesToBridge[fi];
                const relParts = String(f.relPath || f.file_name || `file_${fi + 1}`)
                  .split(/[\\/]+/)
                  .map((seg, idx, arr) => sanitizeFileName(seg, idx === arr.length - 1 ? `file_${fi + 1}` : `dir_${idx}`))
                  .filter(Boolean);
                const safeFileName = relParts[relParts.length - 1] || sanitizeFileName(f.file_name, `file_${fi + 1}`);
                const relDirParts = relParts.slice(0, -1);
                const mimeType = guessMimeType(safeFileName);
                const fidParam =
                  srcProvider === 'baidu'
                    ? { fs_id: f.fs_id, fid: f.fid, path: f.path, file_name: f.file_name, size: f.size }
                    : f.fid;

                const fileBasePct = 28 + Math.round((fi / Math.max(1, filesToBridge.length)) * 62);
                const fileSpanPct = Math.max(2, Math.round(62 / Math.max(1, filesToBridge.length)));

                const zeroDiskTargets = activeStates.filter((s) => s.canZeroDisk);
                const rollingTargets = activeStates.filter((s) => !s.canZeroDisk);
                const fallbackToRollingTargets = [];

                // ---------- B4-A. 零落盘纯内存分片管道（0 B 写盘，多零落盘目标共享 1 次 Pass 1 哈希） ----------
                if (zeroDiskTargets.length > 0) {
                  let dlInfo = null;
                  let hashRes = null;
                  let activeDownloadUrl = '';
                  let activeDownloadHeaders = {};
                  try {
                    dlInfo = await srcClient.getDownloadUrl(fidParam);
                    if (dlInfo?.ok && dlInfo.download_url) {
                      report({
                        progress: Math.min(92, fileBasePct + Math.round(fileSpanPct * 0.15)),
                        stage: `bridge_zero_disk_hash_${srcProvider}`,
                        speedBps: 0,
                      });
                      this._emitPulse({
                        type: 'bridge_zero_disk_hash',
                        fromProvider: srcProvider,
                        toProvider: zeroDiskTargets[0].provider,
                        provider: srcProvider,
                        providers: [srcProvider, ...zeroDiskTargets.map((s) => s.provider)],
                        stage: 3,
                        transferMode: 'zero_disk_stream',
                        localDiskPeakBytes: 0,
                        speedBps: 0,
                        bytesPerSec: 0,
                        label: `零落盘内存特征计算 · ${safeFileName}`,
                      });

                      const hashProgressCb = (p) => {
                        const speedBps = Number(p.speedBps || 0);
                        const pct = Math.min(92, fileBasePct + Math.round(((p.percent || 0) / 100) * fileSpanPct * 0.35));
                        report({ progress: pct, stage: `bridge_zero_disk_hash_${srcProvider}`, speedBps });
                        this._emitPulse({
                          type: 'bridge_zero_disk_hash',
                          fromProvider: srcProvider,
                          toProvider: zeroDiskTargets[0].provider,
                          provider: srcProvider,
                          providers: [srcProvider, ...zeroDiskTargets.map((s) => s.provider)],
                          stage: 3,
                          transferMode: 'zero_disk_stream',
                          localDiskPeakBytes: 0,
                          speedBps,
                          bytesPerSec: speedBps,
                          progress: pct,
                          label: `零落盘流式校验 ${srcMeta.name}（0 B 落盘）`,
                        });
                      };

                      const streamCandidates = [
                        { url: dlInfo.download_url, headers: dlInfo.headers || {} },
                        ...(Array.isArray(dlInfo.fallback_urls)
                          ? dlInfo.fallback_urls.map((fb) => ({ url: fb.url, headers: fb.headers || dlInfo.headers || {} }))
                          : []),
                      ];

                      for (let ci = 0; ci < streamCandidates.length; ci++) {
                        const cand = streamCandidates[ci];
                        hashRes = await streamComputeSourceHashes({
                          url: cand.url,
                          headers: cand.headers,
                          httpClient: srcClient.httpClient,
                          blockSize: 4 * 1024 * 1024,
                          provider: srcProvider,
                          onProgress: hashProgressCb,
                        });
                        if (hashRes?.ok) {
                          activeDownloadUrl = cand.url;
                          activeDownloadHeaders = {
                            ...cand.headers,
                            ...(hashRes.resolvedCookie ? { Cookie: hashRes.resolvedCookie } : {}),
                          };
                          break;
                        }
                        if (![401, 403, 410, 412].includes(Number(hashRes?.http_status || 0))) {
                          break;
                        }
                      }

                      // 若仍命中 412 / 403（如夸克临时签名 Cookie 失效或百度会话需刷新），主动刷新直链与 Cookie 重试一次 Pass 1
                      if (!hashRes?.ok && [401, 403, 412].includes(Number(hashRes?.http_status || 0))) {
                        const freshDl = await srcClient.getDownloadUrl(fidParam, { retryAttempt: 1, refreshSession: true }).catch(() => null);
                        if (freshDl?.ok && freshDl.download_url) {
                          const retryHash = await streamComputeSourceHashes({
                            url: freshDl.download_url,
                            headers: freshDl.headers || {},
                            httpClient: srcClient.httpClient,
                            blockSize: 4 * 1024 * 1024,
                            provider: srcProvider,
                            onProgress: hashProgressCb,
                          });
                          hashRes = retryHash;
                          if (retryHash?.ok) {
                            dlInfo = freshDl;
                            activeDownloadUrl = freshDl.download_url;
                            activeDownloadHeaders = {
                              ...(freshDl.headers || {}),
                              ...(retryHash.resolvedCookie ? { Cookie: retryHash.resolvedCookie } : {}),
                            };
                          }
                        }
                      }
                    }
                  } catch (err) {
                    hashRes = { ok: false, code: 'STREAM_HASH_ERROR', message: sanitizeDiagnosticMessage(err?.message || err) };
                  }

                  if (!dlInfo?.ok || !hashRes?.ok) {
                    // 源直链提取或 Pass 1 失败时，若源盘有 downloadFileToLocal 且目标有 uploadLocalFile，则优雅降级到逐文件滚动缓存
                    for (const st of zeroDiskTargets) {
                      if (typeof srcClient.downloadFileToLocal === 'function' && typeof st.client.uploadLocalFile === 'function') {
                        fallbackToRollingTargets.push(st);
                      } else {
                        st.failed = true;
                        st.failCode = hashRes?.code || dlInfo?.code || 'SOURCE_STREAM_FAILED';
                        st.failMessage = hashRes?.message || dlInfo?.message || `零落盘读取源文件 ${safeFileName} 失败`;
                      }
                    }
                  } else {
                    const effSize = Number(hashRes.size || f.size || 0);
                    for (let ti = 0; ti < zeroDiskTargets.length; ti++) {
                      const st = zeroDiskTargets[ti];
                      if (isCancelled()) throw Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });

                      const targetDir = await ensureTargetRelDir(st, relDirParts);
                      if (!targetDir.ok) {
                        st.failed = true;
                        st.failCode = targetDir.code || 'TARGET_SUBDIR_FAILED';
                        st.failMessage = targetDir.message || `创建目标子目录失败`;
                        continue;
                      }

                      const reader = createRemoteChunkReader({
                        initialUrl: activeDownloadUrl || dlInfo.download_url,
                        headers: Object.keys(activeDownloadHeaders).length > 0 ? activeDownloadHeaders : dlInfo.headers || {},
                        getFreshUrl: () => srcClient.getDownloadUrl(fidParam, { retryAttempt: 1, refreshSession: true }),
                        totalSize: effSize,
                        httpClient: srcClient.httpClient,
                      });
                      const upStartedAt = Date.now();
                      let upRes;
                      try {
                        upRes = await uploadStreamToTargetDir(st.client, st.provider, {
                          fileName: safeFileName,
                          size: effSize,
                          md5: hashRes.md5,
                          sha1: hashRes.sha1,
                          sha256: hashRes.sha256,
                          blockMd5List: hashRes.blockMd5List,
                          mimeType,
                          dirId: targetDir.dirId,
                          dirPath: targetDir.dirPath,
                          readChunk: reader.readChunk,
                          onProgress: (p) => {
                            const elapsed = Math.max(0.05, (Date.now() - upStartedAt) / 1000);
                            const speedBps = p.uploadedBytes ? Math.round(Number(p.uploadedBytes) / elapsed) : 0;
                            const pct = Math.min(94, fileBasePct + Math.round(fileSpanPct * (0.35 + ((p.percent || 0) / 100) * 0.65)));
                            report({ progress: pct, stage: `bridge_zero_disk_upload_${st.provider}`, speedBps });
                            this._emitPulse({
                              type: 'bridge_uploading',
                              fromProvider: srcProvider,
                              toProvider: st.provider,
                              provider: st.provider,
                              providers: [srcProvider, st.provider],
                              stage: 4,
                              transferMode: 'zero_disk_stream',
                              localDiskPeakBytes: 0,
                              speedBps,
                              bytesPerSec: speedBps,
                              progress: pct,
                              label: `零落盘分片接力 · ${srcMeta.name} → ${st.meta?.name || st.provider}`,
                            });
                          },
                        });
                      } finally {
                        await reader.close();
                      }

                      if (upRes?.ok) {
                        const isInstant = Boolean(upRes.rapid_upload || upRes.transferMode === 'zero_disk_instant');
                        if (isInstant) st.hadRapidUpload = true;
                        else st.hadZeroDiskStream = true;
                        const remoteId = String(upRes.fid || upRes.file_id || upRes.fs_id || upRes.id || upRes.remote_path || '').trim();
                        st.uploadedItems.push({
                          fid: remoteId,
                          fsId: upRes.fs_id ?? remoteId,
                          remotePath: String(upRes.remote_path || `${targetDir.dirPath}/${safeFileName}`),
                          fileName: safeFileName,
                          size: effSize,
                          rapidUpload: isInstant,
                          transferMode: isInstant ? 'zero_disk_instant' : 'zero_disk_stream',
                        });
                      } else if (
                        (upRes?.code === 'FALLBACK_ROLLING_CACHE' || upRes?.code === 'STREAM_CHUNK_READ_FAILED') &&
                        typeof srcClient.downloadFileToLocal === 'function' &&
                        typeof st.client.uploadLocalFile === 'function'
                      ) {
                        fallbackToRollingTargets.push(st);
                      } else {
                        st.failed = true;
                        st.failCode = upRes?.code || 'TARGET_UPLOAD_FAILED';
                        st.failMessage = upRes?.message || `零落盘直传 ${st.meta?.name || st.provider} 失败`;
                      }
                    }
                  }
                }

                // ---------- B4-B. 逐文件滚动中转降级通道（下载单文件 → 推送 → 立即秒删释放本机硬盘） ----------
                const needRollingTargets = [...rollingTargets, ...fallbackToRollingTargets].filter((s) => !s.failed);
                if (needRollingTargets.length > 0) {
                  if (Number(f.size || 0) > quota.limitBytes) {
                    const msg = `跨盘临时缓存熔断保护触发：单文件 ${safeFileName} 体积 ${formatBytesHuman(f.size)} 超过安全上限 ${formatBytesHuman(quota.limitBytes)}，已中断防止爆盘`;
                    throw Object.assign(new Error(msg), { code: 'BRIDGE_DISK_QUOTA_EXCEEDED', quota, totalSizeBytes });
                  }

                  fs.mkdirSync(localJobDir, { recursive: true });
                  const singleLocalPath = path.join(localJobDir, ...relParts);
                  fs.mkdirSync(path.dirname(singleLocalPath), { recursive: true });

                  try {
                    const dlRes = await srcClient.downloadFileToLocal(fidParam, singleLocalPath, (p) => {
                      const speedBps = Number(p.speedBps || 0);
                      const pct = Math.min(92, fileBasePct + Math.round(((p.percent || 0) / 100) * fileSpanPct * 0.45));
                      report({ progress: pct, stage: `bridge_downloading_${srcProvider}`, speedBps });
                      this._emitPulse({
                        type: 'bridge_downloading',
                        fromProvider: srcProvider,
                        toProvider: needRollingTargets[0].provider,
                        provider: srcProvider,
                        providers: [srcProvider, ...needRollingTargets.map((s) => s.provider)],
                        stage: 3,
                        transferMode: 'rolling_file_cache',
                        speedBps,
                        bytesPerSec: speedBps,
                        progress: pct,
                        label: `逐文件滚动拉取 ${srcMeta.name} → 缓存`,
                      });
                    });

                    if (!dlRes?.ok) {
                      throw Object.assign(new Error(dlRes?.message || `从 ${srcMeta.name} 下载 ${safeFileName} 失败`), {
                        code: dlRes?.code || 'SOURCE_DOWNLOAD_FAILED',
                      });
                    }
                    const fileBytes = Number(dlRes.size || (fs.existsSync(singleLocalPath) ? fs.statSync(singleLocalPath).size : 0) || f.size || 0);
                    localDiskPeakBytes = Math.max(localDiskPeakBytes, fileBytes);

                    for (const st of needRollingTargets) {
                      if (isCancelled()) throw Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });
                      const targetDir = await ensureTargetRelDir(st, relDirParts);
                      if (!targetDir.ok) {
                        st.failed = true;
                        st.failCode = targetDir.code || 'TARGET_SUBDIR_FAILED';
                        st.failMessage = targetDir.message || '创建目标子目录失败';
                        continue;
                      }
                      const upStartedAt = Date.now();
                      const upRes = await uploadLocalFileToTargetDir(st.client, st.provider, {
                        localPath: singleLocalPath,
                        dirId: targetDir.dirId,
                        dirPath: targetDir.dirPath,
                        fileName: safeFileName,
                        onProgress: (p) => {
                          const elapsed = Math.max(0.05, (Date.now() - upStartedAt) / 1000);
                          const speedBps = p.uploadedBytes ? Math.round(Number(p.uploadedBytes) / elapsed) : 0;
                          const pct = Math.min(94, fileBasePct + Math.round(fileSpanPct * (0.45 + ((p.percent || 0) / 100) * 0.55)));
                          report({ progress: pct, stage: `bridge_uploading_${st.provider}`, speedBps });
                          this._emitPulse({
                            type: 'bridge_uploading',
                            fromProvider: srcProvider,
                            toProvider: st.provider,
                            provider: st.provider,
                            providers: [srcProvider, st.provider],
                            stage: 4,
                            transferMode: 'rolling_file_cache',
                            localDiskPeakBytes,
                            speedBps,
                            bytesPerSec: speedBps,
                            progress: pct,
                            label: `跨盘滚动上传 · ${srcMeta.name} → ${st.meta?.name || st.provider}`,
                          });
                        },
                      });

                      if (!upRes?.ok || upRes.verified === false) {
                        st.failed = true;
                        st.failCode = upRes?.code || 'TARGET_UPLOAD_FAILED';
                        st.failMessage = upRes?.message || `上传到 ${st.meta?.name || st.provider} 失败`;
                        continue;
                      }
                      st.hadRollingCache = true;
                      st.localDiskPeakBytes = Math.max(st.localDiskPeakBytes, fileBytes);
                      const remoteId = String(upRes.fid || upRes.file_id || upRes.fs_id || upRes.id || upRes.remote_path || '').trim();
                      st.uploadedItems.push({
                        fid: remoteId,
                        fsId: upRes.fs_id ?? remoteId,
                        remotePath: String(upRes.remote_path || `${targetDir.dirPath}/${safeFileName}`),
                        fileName: safeFileName,
                        size: fileBytes,
                        rapidUpload: Boolean(upRes.rapid_upload),
                        transferMode: 'rolling_file_cache',
                      });
                    }
                  } finally {
                    // 逐文件传完立即物理删除本地临时文件释放硬盘空间，确保多文件不叠加占盘！
                    try {
                      if (fs.existsSync(singleLocalPath)) fs.rmSync(singleLocalPath, { force: true });
                    } catch {
                      // 仍由外层 finally 兜底清理整个 localJobDir
                    }
                  }
                }

                completedFileBytes += Number(f.size || 0);
              }

              // B5. 目标盘收尾：投放品牌配套件 + 统一创建分享链 + 汇总逐盘回执
              for (const st of targetStates) {
                const tp = st.provider;
                if (st.failed || st.uploadedItems.length === 0) {
                  const msg = st.failMessage || `同步到 ${st.meta?.name || tp} 失败`;
                  const code = st.failCode || 'TARGET_UPLOAD_FAILED';
                  errors.push({ track: 'B_cross_disk', provider: tp, code, message: msg });
                  trackResults.push({ track: 'B_cross_disk', provider: tp, ok: false, code, message: msg });
                  continue;
                }

                const targetTransferMode = st.hadRollingCache
                  ? 'rolling_file_cache'
                  : st.hadZeroDiskStream
                    ? 'zero_disk_stream'
                    : 'zero_disk_instant';
                const targetPeakBytes = st.hadRollingCache ? st.localDiskPeakBytes : 0;

                // 品牌配套件投放（严格尊重 skipGoogleColdBackup 与 privateOnly）
                let targetAttached = [];
                let bkRes = null;
                if (this.brandKit && st.brandPlan?.shouldAttach) {
                  bkRes = await this.brandKit.uploadPlanToRemoteDir({
                    client: st.client,
                    provider: tp,
                    dirId: st.shareRootDirId || st.rootDirId,
                    dirPath: st.shareRootDirPath || st.rootDirPath,
                    plan: st.brandPlan,
                  });
                  targetAttached = (bkRes.attached || []).map((m) => ({
                    ...m,
                    provider: tp,
                    track: 'B_cross_disk',
                    mode: 'remote_dir',
                  }));
                  if (targetAttached.length > 0) brandKitAttached.push(...targetAttached);
                  if (Array.isArray(bkRes.warnings) && bkRes.warnings.length > 0) {
                    brandKitWarnings.push(...bkRes.warnings);
                  }
                }

                if (tp === 'google_drive') {
                  googleBackupStatus = 'backed_up';
                  googleBackupPath =
                    st.uploadedItems.length === 1
                      ? String(st.uploadedItems[0].remotePath || '')
                      : String(st.shareRootDirPath || st.rootDirPath || '');
                  trackResults.push({
                    track: 'B_cross_disk',
                    provider: 'google_drive',
                    ok: true,
                    coldBackup: true,
                    transferMode: targetTransferMode,
                    localDiskPeakBytes: targetPeakBytes,
                    preserveStructure: true,
                    fileCount: st.uploadedItems.length,
                    remotePath: googleBackupPath,
                    accountId: st.row.id,
                    brandKitAttached: targetAttached,
                  });
                  this._emitPulse({
                    type: 'bridge_target_done',
                    fromProvider: srcProvider,
                    toProvider: tp,
                    provider: tp,
                    providers: [srcProvider, tp],
                    stage: 5,
                    transferMode: targetTransferMode,
                    localDiskPeakBytes: targetPeakBytes,
                    speedBps: 0,
                    bytesPerSec: 0,
                    label: `跨盘冷备完成 · ${st.meta?.name || tp}`,
                  });
                  continue;
                }

                // 组装待分享目标 ID：多文件且拥有顶层专属目录 ID 时，直接整目录一键分享（100% 保原目录树+品牌件）
                let shareFids = [];
                let shareFsIds = [];
                if (useDedicatedRootDir && st.shareRootDirId) {
                  shareFids = [st.shareRootDirId];
                  shareFsIds = [st.shareRootDirFsId || st.shareRootDirId];
                } else {
                  const mainFids = st.uploadedItems.map((it) => it.fid).filter(Boolean);
                  const mainFsIds = st.uploadedItems.map((it) => it.fsId || it.fid).filter((x) => x !== '' && x !== null && x !== undefined);
                  if (bkRes && st.brandPlan?.placement === 'subfolder' && bkRes.subfolderFid) {
                    shareFids = [bkRes.subfolderFid, ...mainFids];
                    shareFsIds = [bkRes.subfolderFid, ...mainFsIds];
                  } else if (bkRes && (bkRes.uploadedFids?.length > 0 || bkRes.uploadedFsIds?.length > 0)) {
                    shareFids = [...(bkRes.uploadedFids || []), ...mainFids];
                    shareFsIds = [...(bkRes.uploadedFsIds?.length > 0 ? bkRes.uploadedFsIds : bkRes.uploadedFids || []), ...mainFsIds];
                  } else {
                    shareFids = mainFids;
                    shareFsIds = mainFsIds;
                  }
                }

                let share = null;
                let savedNoShareReason = null;
                if (st.meta?.capabilities?.includes('share_link') && shareFids.length > 0 && typeof st.client.createShareLink === 'function') {
                  const shareRes = await st.client.createShareLink({
                    fids: shareFids,
                    fsIds: shareFsIds,
                    fileIds: shareFids,
                    title: resolvedTitle || st.uploadedItems[0].fileName || archiveBaseName,
                    isDir: Boolean(useDedicatedRootDir && st.shareRootDirId),
                  });
                  if (shareRes?.ok && shareRes.share_url) {
                    share = { shareUrl: shareRes.share_url, passcode: shareRes.passcode || '' };
                  } else if (
                    shareRes?.code === 'ALIYUN_SHARE_EXT_FORBIDDEN' ||
                    /with extension .* share not allowed|FileExtensionNotSupported|ShareLinkForbidden/i.test(String(shareRes?.message || ''))
                  ) {
                    savedNoShareReason = {
                      code: 'ALIYUN_SHARE_EXT_FORBIDDEN',
                      needRealName: false,
                      lastReason: 'saved_no_share_ext_forbidden',
                      shortLabel: '已存盘（阿里禁分享此后缀）',
                      message: shareRes?.message || '阿里云盘官方禁止公开分享该类型文件后缀（如 .zip/.rar/.exe），文件已安全存入您的阿里云盘',
                    };
                  } else if (
                    shareRes?.code === 'UC_REAL_NAME_REQUIRED' ||
                    shareRes?.code === 'CAIYUN_REAL_NAME_REQUIRED' ||
                    /未实名|实名认证/.test(String(shareRes?.message || ''))
                  ) {
                    savedNoShareReason = {
                      code: shareRes?.code || 'UC_REAL_NAME_REQUIRED',
                      needRealName: true,
                      lastReason: 'saved_no_share_need_realname',
                      shortLabel: '已存盘（待实名建链）',
                      message: shareRes?.message || `${st.meta?.name || tp} 文件已存盘，完成实名认证后可补建公开分享链`,
                    };
                  } else {
                    const msg = shareRes?.message || `${st.meta?.name || tp} 上传成功但未能创建公开分享链`;
                    errors.push({ track: 'B_cross_disk', provider: tp, code: shareRes?.code || 'TARGET_SHARE_MISSING', message: msg });
                    trackResults.push({ track: 'B_cross_disk', provider: tp, ok: false, code: shareRes?.code || 'TARGET_SHARE_MISSING', message: msg });
                    continue;
                  }
                }

                if (savedNoShareReason) {
                  const savedRemoteDir = st.shareRootDirPath || st.rootDirPath || st.uploadedItems[0]?.remotePath || '';
                  aggregatedLinks.push({
                    provider: tp,
                    shareUrl: '',
                    passcode: '',
                    accountId: st.row.id || '',
                    status: 'saved_no_share',
                    savedNoShare: true,
                    alive: null,
                    isVoid: false,
                    lastReason: savedNoShareReason.lastReason || 'saved_no_share_need_realname',
                    remotePath: savedRemoteDir,
                  });
                  trackResults.push({
                    track: 'B_cross_disk',
                    provider: tp,
                    ok: true,
                    savedNoShare: true,
                    needRealName: Boolean(savedNoShareReason.needRealName),
                    status: 'saved_no_share',
                    transferMode: targetTransferMode,
                    localDiskPeakBytes: targetPeakBytes,
                    preserveStructure: true,
                    fileCount: st.uploadedItems.length,
                    shareUrl: '',
                    passcode: '',
                    accountId: st.row.id,
                    remoteDir: savedRemoteDir,
                    remotePath: savedRemoteDir,
                    remotePaths: st.uploadedItems.map((it) => it.remotePath),
                    code: savedNoShareReason.code,
                    message: savedNoShareReason.shortLabel || '已存盘（待实名建链）',
                    brandKitAttached: targetAttached,
                  });
                  this._emitPulse({
                    type: 'bridge_target_done',
                    fromProvider: srcProvider,
                    toProvider: tp,
                    provider: tp,
                    providers: [srcProvider, tp],
                    stage: 5,
                    transferMode: targetTransferMode,
                    localDiskPeakBytes: targetPeakBytes,
                    speedBps: 0,
                    bytesPerSec: 0,
                    label: `跨盘已存盘 · ${st.meta?.name || tp}（${savedNoShareReason.needRealName ? '待实名建链' : '禁分享后缀'}）`,
                  });
                  continue;
                }

                if (!share?.shareUrl) {
                  const msg = `${st.meta?.name || tp} 上传成功但未能创建公开分享链`;
                  errors.push({ track: 'B_cross_disk', provider: tp, code: 'TARGET_SHARE_MISSING', message: msg });
                  trackResults.push({ track: 'B_cross_disk', provider: tp, ok: false, code: 'TARGET_SHARE_MISSING', message: msg });
                  continue;
                }

                aggregatedLinks.push({
                  provider: tp,
                  shareUrl: share.shareUrl,
                  passcode: share.passcode || '',
                  accountId: st.row.id || '',
                  status: 'alive',
                  alive: true,
                });
                trackResults.push({
                  track: 'B_cross_disk',
                  provider: tp,
                  ok: true,
                  transferMode: targetTransferMode,
                  localDiskPeakBytes: targetPeakBytes,
                  preserveStructure: true,
                  fileCount: st.uploadedItems.length,
                  shareUrl: share.shareUrl,
                  passcode: share.passcode || '',
                  accountId: st.row.id,
                  remoteDir: st.shareRootDirPath || st.rootDirPath,
                  remotePaths: st.uploadedItems.map((it) => it.remotePath),
                  brandKitAttached: targetAttached,
                });

                this._emitPulse({
                  type: 'bridge_target_done',
                  fromProvider: srcProvider,
                  toProvider: tp,
                  provider: tp,
                  providers: [srcProvider, tp],
                  stage: 5,
                  transferMode: targetTransferMode,
                  localDiskPeakBytes: targetPeakBytes,
                  speedBps: 0,
                  bytesPerSec: 0,
                  label: `跨盘建链完成 · ${st.meta?.name || tp}${targetPeakBytes === 0 ? '（零落盘）' : ''}`,
                });
              }
            }
          } catch (err) {
            const code = err?.code || 'CROSS_DISK_BRIDGE_ERROR';
            const message = sanitizeDiagnosticMessage(err?.message || err || '跨盘桥接失败');
            for (const targetProvider of crossDiskTargets) {
              if (!trackResults.some((r) => r.track === 'B_cross_disk' && r.provider === targetProvider)) {
                errors.push({ track: 'B_cross_disk', provider: targetProvider, code, message });
                trackResults.push({ track: 'B_cross_disk', provider: targetProvider, ok: false, code, message });
              }
            }
          } finally {
            // B6. 强制物理删除本地临时中转目录（零落盘时原本就未创建）+ 自动清理源盘临时区（含变空的父目录 /HeyangPan_Bridge_Tmp）
            report({ progress: 97, stage: 'bridge_cleaning_tmp', speedBps: 0 });
            cleanup.localCleaned = await removeDirForceWithRetry(localJobDir);
            cleanup.sourceTempCleaned = await this._cleanupSourceCloudTemp(srcClient, srcProvider, {
              parentTempDirRes,
              tempDirRes,
              savedFids: transferRes?.saved_fids || [],
              savedPaths: transferRes?.saved_paths || [],
              tempDirPath: `/${cloudTempRelDir}`,
            });
          }
        }
      }
    }

    const succeededTracks = trackResults.filter((r) => r.ok);
    const ok = succeededTracks.length > 0;
    const partial = ok && errors.length > 0;
    const allTargetsSucceeded = ok && errors.length === 0;
    const perProvider = {};
    for (const tr of trackResults) {
      const pMeta = getProviderMeta(tr.provider);
      perProvider[tr.provider] = {
        provider: tr.provider,
        providerName: pMeta?.name || tr.provider,
        track: tr.track,
        ok: Boolean(tr.ok),
        status: tr.ok ? (tr.savedNoShare ? 'saved_no_share' : 'succeeded') : 'failed',
        savedNoShare: Boolean(tr.savedNoShare),
        needRealName: Boolean(tr.needRealName),
        transferMode: tr.transferMode || (tr.track === 'A_same_disk' ? 'same_disk_instant' : ''),
        localDiskPeakBytes: Number(tr.localDiskPeakBytes || 0),
        preserveStructure: true,
        shareUrl: tr.shareUrl || '',
        passcode: tr.passcode || '',
        accountId: tr.accountId || '',
        coldBackup: Boolean(tr.coldBackup),
        remotePath: tr.remotePath || tr.remoteDir || '',
        code: tr.ok ? (tr.savedNoShare ? (tr.code || 'UC_REAL_NAME_REQUIRED') : 'OK') : tr.code || 'TARGET_FAILED',
        message: tr.ok
          ? tr.savedNoShare
            ? (tr.message || '已存盘（待实名建链）')
            : (tr.coldBackup ? 'Google Drive 冷备完成' : '同步并建链成功')
          : tr.message || '同步失败',
      };
    }

    const mode =
      sameDiskTargets.length > 0 && crossDiskTargets.length > 0
        ? 'dual_track'
        : crossDiskTargets.length > 0
          ? 'cross_disk_bridge'
          : 'same_disk_relay';

    // 综合计算本次任务的 transferMode
    const crossSucceeded = succeededTracks.filter((r) => r.track === 'B_cross_disk');
    let transferMode = 'same_disk_instant';
    if (crossSucceeded.length > 0) {
      if (crossSucceeded.some((r) => r.transferMode === 'rolling_file_cache')) {
        transferMode = 'rolling_file_cache';
      } else if (crossSucceeded.some((r) => r.transferMode === 'zero_disk_stream')) {
        transferMode = 'zero_disk_stream';
      } else {
        transferMode = 'zero_disk_instant';
      }
    } else if (crossDiskTargets.length > 0 && sameDiskTargets.length === 0) {
      transferMode = localDiskPeakBytes > 0 ? 'rolling_file_cache' : 'zero_disk_stream';
    }

    const firstSuccessLink = aggregatedLinks[0] || null;
    const summaryMsg = ok
      ? partial
        ? `部分目标同步成功：成功 ${succeededTracks.length}/${trackResults.length}（${errors.map((e) => `${getProviderMeta(e.provider)?.name || e.provider}：${e.message}`).join('；')}）`
        : `同步完成：成功产出 ${aggregatedLinks.length} 条网盘链${googleBackupStatus === 'backed_up' ? ' + Google Drive 冷备' : ''}${localDiskPeakBytes === 0 && crossSucceeded.length > 0 ? '（零落盘 0 B）' : ''}`
      : errors[0]?.message || '转存/跨盘桥接失败';

    report({ progress: 100, stage: ok ? (partial ? 'partial' : 'completed') : 'failed', speedBps: 0 });

    return {
      ok,
      partial,
      allTargetsSucceeded,
      code: ok ? (partial ? 'PARTIAL_SUCCESS' : 'OK') : errors[0]?.code || 'BRIDGE_FAILED',
      mode,
      transferMode,
      localDiskPeakBytes,
      preserveStructure: true,
      jobId: safeJobId,
      sourceProvider: srcProvider,
      targetProviders: allTargets,
      sameDiskTargets,
      crossDiskTargets,
      title: resolvedTitle || '跨盘同步资料',
      sizeBytes: totalSizeBytes,
      fileCount: totalFileCount,
      // 兼容单链消费方字段
      provider: firstSuccessLink?.provider || allTargets[0] || srcProvider,
      shareUrl: firstSuccessLink?.shareUrl || '',
      passcode: firstSuccessLink?.passcode || '',
      accountId: firstSuccessLink?.accountId || '',
      // 聚合多盘链路与逐盘回执
      links: aggregatedLinks,
      perProvider,
      targetResults: trackResults,
      googleBackupStatus,
      googleBackupPath,
      brandKitAttached,
      brandKitWarnings,
      trackResults,
      errors,
      cleanup,
      message: summaryMsg,
    };
  }
}
