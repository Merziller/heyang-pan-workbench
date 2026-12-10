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
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createId } from '../db/database.mjs';
import {
  DEFAULT_BROWSER_UA,
  PUBLISHED_CLOUD_ROOT,
  createRemoteChunkReader,
  delay,
  fetchWithManualRedirects,
  guessMimeType,
  readFileSlice,
  sanitizeDiagnosticMessage,
  streamComputeSourceHashes,
  truncateNameByUtf8Bytes,
} from '../cloud/base.mjs';
import { detectNetdiskProvider } from '../cloud/link-checker.mjs';
import { getProviderMeta } from '../cloud/registry.mjs';
import { CloudFileManager, cleanSubItemName } from '../cloud/file-manager.mjs';
import { assertSafeLocalDeleteTarget, getDiskSpaceStats } from '../media/processor.mjs';

export const DEFAULT_CROSS_DISK_MAX_BYTES = 20 * 1024 * 1024 * 1024; // 20 GiB
export const BRIDGE_CLOUD_TEMP_ROOT = 'HeyangPan_Bridge_Tmp';
export const SINGLE_PULL_RAM_MAX_BYTES = 48 * 1024 * 1024; // <= 48MB 单次拉取进内存并发扇出（0 B 落盘）
export const BRIDGE_PIPELINE_SMALL_FILE_MAX_BYTES = 32 * 1024 * 1024; // <= 32MB 文件支持 2 路流水线并发
export const BRIDGE_FILE_CONCURRENCY = 2;

export const BRIDGE_CACHE_MODES = Object.freeze(['smart', 'staged_disk', 'zero_disk']);
export const DEFAULT_BRIDGE_CACHE_MODE = 'smart';
export const DEFAULT_BRIDGE_DISK_THRESHOLD_GB = 50;
export const MIN_BRIDGE_DISK_THRESHOLD_GB = 0.5;
export const MAX_BRIDGE_DISK_THRESHOLD_GB = 2000;
export const STAGED_DISK_SAFETY_MARGIN_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB 磁盘安全余量
export const STAGED_DOWNLOAD_CONCURRENCY = 3; // 整包暂存模式源盘 3 路并发高速拉取
export const STAGED_UPLOAD_SMALL_FILE_CONCURRENCY = 2; // 单目标盘内小文件 2 路并发直传

function sanitizeFileName(rawName = '', fallback = 'file') {
  return truncateNameByUtf8Bytes(String(rawName || ''), 180, { preserveExt: true, fallback });
}

export function formatBytesHuman(bytes = 0) {
  const n = Math.max(0, Number(bytes || 0));
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function normalizePathCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.replace(/[\\/]+$/, '').toLowerCase() : resolved.replace(/\/+$/, '') || '/';
}

/** 校验用户自定义跨盘临时缓存目录安全性（拒绝盘符根、系统目录、用户主目录根、相对路径或普通文件） */
export function validateBridgeTempDir(rawDir = '', { protectedRoots = [], dataDir = '' } = {}) {
  const trimmed = String(rawDir ?? '').trim();
  if (!trimmed) return { ok: true, value: '' };
  if (trimmed.includes('\0')) {
    return { ok: false, code: 'INVALID_BRIDGE_TEMP_DIR', message: '缓存目录路径包含非法空字符' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, code: 'INVALID_BRIDGE_TEMP_DIR', message: '自定义缓存目录必须填写绝对路径（如 D:\\PanBridgeCache 或 /data/pan-cache）' };
  }
  const resolved = path.resolve(trimmed);
  const sysCheck = assertSafeLocalDeleteTarget(resolved, { protectedRoots: [] });
  if (!sysCheck.safe) {
    return {
      ok: false,
      code: sysCheck.code || 'PROTECTED_BRIDGE_TEMP_DIR',
      message: `自定义缓存目录不安全：${sysCheck.message}`,
    };
  }
  const normResolved = normalizePathCompare(resolved);
  const normDataDir = dataDir ? normalizePathCompare(dataDir) : '';
  const sep = process.platform === 'win32' ? '\\' : '/';
  for (const root of Array.isArray(protectedRoots) ? protectedRoots : []) {
    if (!root) continue;
    const normRoot = normalizePathCompare(root);
    if (!normRoot) continue;
    // 严禁把受保护根目录本体（或其父目录）设成缓存目录
    if (normResolved === normRoot || normRoot.startsWith(`${normResolved}${sep}`)) {
      return {
        ok: false,
        code: 'PROTECTED_BRIDGE_TEMP_DIR',
        message: `安全保护：禁止将工坊程序或数据根目录设为缓存目录 (${resolved})`,
      };
    }
    // 允许位于 dataDir 下的专用缓存子目录，但不允许直接污染源码目录内部
    if (normDataDir && normRoot !== normDataDir && normResolved.startsWith(`${normRoot}${sep}`) && !normResolved.startsWith(`${normDataDir}${sep}`)) {
      return {
        ok: false,
        code: 'PROTECTED_BRIDGE_TEMP_DIR',
        message: `安全保护：请不要将缓存目录放在工坊程序目录内部 (${resolved})`,
      };
    }
  }
  try {
    if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
      return {
        ok: false,
        code: 'INVALID_BRIDGE_TEMP_DIR',
        message: `指定路径不是目录：${resolved}`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      code: 'INVALID_BRIDGE_TEMP_DIR',
      message: `无法访问缓存目录：${sanitizeDiagnosticMessage(err?.message || err)}`,
    };
  }
  return { ok: true, value: resolved };
}

/** 统一解析双模跨盘缓存策略与目标目录实时磁盘可用空间 */
export function normalizeBridgeConfig({
  db = null,
  dataDir = '',
  overrides = {},
  protectedRoots = [],
  getDiskSpaceFn = getDiskSpaceStats,
} = {}) {
  const baseDataDir = path.resolve(dataDir || db?.dataDir || path.join(process.cwd(), 'data'));
  const defaultTempDir = path.join(baseDataDir, 'tmp-bridge');

  const rawMode = String(
    overrides?.bridgeCacheMode !== undefined && overrides?.bridgeCacheMode !== ''
      ? overrides.bridgeCacheMode
      : db?.getPreference?.('bridgeCacheMode') ?? DEFAULT_BRIDGE_CACHE_MODE
  )
    .trim()
    .toLowerCase();
  const bridgeCacheMode = BRIDGE_CACHE_MODES.includes(rawMode) ? rawMode : DEFAULT_BRIDGE_CACHE_MODE;

  const rawGbSource =
    overrides?.bridgeDiskThresholdGb !== undefined && overrides?.bridgeDiskThresholdGb !== null && overrides?.bridgeDiskThresholdGb !== ''
      ? overrides.bridgeDiskThresholdGb
      : db?.getPreference?.('bridgeDiskThresholdGb') ?? DEFAULT_BRIDGE_DISK_THRESHOLD_GB;
  const parsedGb = Number(rawGbSource);
  const bridgeDiskThresholdGb = Number.isFinite(parsedGb)
    ? Math.max(MIN_BRIDGE_DISK_THRESHOLD_GB, Math.min(MAX_BRIDGE_DISK_THRESHOLD_GB, Math.round(parsedGb * 100) / 100))
    : DEFAULT_BRIDGE_DISK_THRESHOLD_GB;

  const rawTempDir = String(
    overrides?.bridgeTempDir !== undefined
      ? overrides.bridgeTempDir
      : db?.getPreference?.('bridgeTempDir') ?? ''
  ).trim();
  const dirCheck = validateBridgeTempDir(rawTempDir, { protectedRoots, dataDir: baseDataDir });
  const bridgeTempDir = dirCheck.ok ? dirCheck.value : '';
  const resolvedTempDir = bridgeTempDir || defaultTempDir;

  const diskProbeFn = typeof getDiskSpaceFn === 'function' ? getDiskSpaceFn : getDiskSpaceStats;
  const diskStats = diskProbeFn(resolvedTempDir) || {};
  const freeDiskBytes = Math.max(0, Number(diskStats.freeBytes || 0));
  const totalDiskBytes = Math.max(0, Number(diskStats.totalBytes || 0));

  return {
    bridgeCacheMode,
    bridgeDiskThresholdGb,
    thresholdBytes: Math.round(bridgeDiskThresholdGb * 1024 * 1024 * 1024),
    bridgeTempDir,
    resolvedTempDir,
    defaultTempDir,
    freeDiskBytes,
    freeDiskText: formatBytesHuman(freeDiskBytes),
    totalDiskBytes,
    totalDiskText: formatBytesHuman(totalDiskBytes),
    minThresholdGb: MIN_BRIDGE_DISK_THRESHOLD_GB,
    maxThresholdGb: MAX_BRIDGE_DISK_THRESHOLD_GB,
    safetyMarginBytes: STAGED_DISK_SAFETY_MARGIN_BYTES,
  };
}

/** 统一归类「文件已存盘但建链受网盘官方限制」的优雅状态（saved_no_share） */
export function classifySavedNoShareError(shareRes = null, providerName = '') {
  if (!shareRes || typeof shareRes !== 'object') return null;
  const code = String(shareRes.code || shareRes.shareError?.code || '').trim();
  const apiCode = String(shareRes.api_code || shareRes.shareError?.api_code || '').trim();
  const rawMsg = String(shareRes.message || shareRes.shareError?.message || '').trim();
  const blob = `${code} ${apiCode} ${rawMsg}`;

  if (
    code === 'ALIYUN_SHARE_DAILY_LIMIT' ||
    /share_link\s*create\s*daily\s*limit\s*exceeded|DailyLimitExceeded|daily[\s_.-]*limit/i.test(blob)
  ) {
    return {
      code: 'ALIYUN_SHARE_DAILY_LIMIT',
      needRealName: false,
      dailyLimitExceeded: true,
      lastReason: 'saved_no_share_daily_limit',
      shortLabel: '已存盘（今日建链达上限）',
      message: '文件已安全存入阿里云盘（今日公开分享建链已达阿里官方每日上限，明日可在 05 云盘管理一键补建链）',
    };
  }
  if (
    code === 'ALIYUN_SHARE_EXT_FORBIDDEN' ||
    /with extension .* share not allowed|FileExtensionNotSupported|ShareLinkForbidden/i.test(blob)
  ) {
    return {
      code: 'ALIYUN_SHARE_EXT_FORBIDDEN',
      needRealName: false,
      dailyLimitExceeded: false,
      lastReason: 'saved_no_share_ext_forbidden',
      shortLabel: '已存盘（阿里禁分享此后缀）',
      message: rawMsg || '阿里云盘官方禁止公开分享该类型文件后缀（如 .zip/.rar/.exe），文件已安全存入您的阿里云盘',
    };
  }
  if (
    code === 'UC_REAL_NAME_REQUIRED' ||
    code === 'CAIYUN_REAL_NAME_REQUIRED' ||
    /未实名|实名认证/.test(blob)
  ) {
    return {
      code: code || 'UC_REAL_NAME_REQUIRED',
      needRealName: true,
      dailyLimitExceeded: false,
      lastReason: 'saved_no_share_need_realname',
      shortLabel: '已存盘（待实名建链）',
      message: rawMsg || `${providerName || '目标网盘'} 文件已存盘，完成实名认证后可补建公开分享链`,
    };
  }
  return null;
}

/** 单遍流式计算本地已下载文件的全量哈希（MD5 / SHA1 / SHA256 / 4MB blockMd5List），供秒传兜底使用 */
async function computeLocalFileFullHashes(localPath, blockSize = 4 * 1024 * 1024) {
  const blkSize = Math.max(64 * 1024, Number(blockSize || 4 * 1024 * 1024));
  const fullMd5 = crypto.createHash('md5');
  const fullSha1 = crypto.createHash('sha1');
  const fullSha256 = crypto.createHash('sha256');
  const blockMd5List = [];
  let curBlockHash = crypto.createHash('md5');
  let curBlockBytes = 0;
  let totalBytes = 0;

  await new Promise((resolve, reject) => {
    const rs = fs.createReadStream(localPath);
    rs.on('error', reject);
    rs.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      totalBytes += buf.length;
      fullMd5.update(buf);
      fullSha1.update(buf);
      fullSha256.update(buf);
      let pos = 0;
      while (pos < buf.length) {
        const take = Math.min(buf.length - pos, blkSize - curBlockBytes);
        curBlockHash.update(pos === 0 && take === buf.length ? buf : buf.subarray(pos, pos + take));
        curBlockBytes += take;
        pos += take;
        if (curBlockBytes >= blkSize) {
          blockMd5List.push(curBlockHash.digest('hex'));
          curBlockHash = crypto.createHash('md5');
          curBlockBytes = 0;
        }
      }
    });
    rs.on('end', resolve);
  });

  if (curBlockBytes > 0 || blockMd5List.length === 0) {
    blockMd5List.push(curBlockHash.digest('hex'));
  }
  return {
    size: totalBytes,
    md5: fullMd5.digest('hex'),
    sha1: fullSha1.digest('hex'),
    sha256: fullSha256.digest('hex'),
    blockMd5List,
  };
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

/**
 * 单次拉取源盘直链流并同步计算全量哈希（MD5 / SHA1 / SHA256 / 4MB blockMd5List）：
 * - RAM 模式（localPath 为空且文件 <= maxRamBytes）：0 B 落盘，返回内存 Buffer 供所有异构目标盘并发扇出复用；
 * - Disk 模式（传入 localPath）：用于 >48MB 大文件多目标盘并发扇出，只从源盘拉取一次落到单文件临时缓存，上传完立刻秒删。
 */
async function singlePullSourceWithHashes({
  url,
  headers = {},
  httpClient,
  blockSize = 4 * 1024 * 1024,
  timeoutMs = 300000,
  signal = null,
  provider = 'unknown',
  maxRamBytes = SINGLE_PULL_RAM_MAX_BYTES,
  localPath = '',
  onProgress = null,
} = {}) {
  const safeUrl = String(url || '').trim();
  if (!safeUrl) {
    return { ok: false, code: 'DOWNLOAD_URL_MISSING', provider, message: '源盘直链为空' };
  }
  const blkSize = Math.max(64 * 1024, Number(blockSize || 4 * 1024 * 1024));
  const diskMode = Boolean(localPath);
  const startedAt = Date.now();
  let ws = null;

  const cleanupDisk = () => {
    if (ws) {
      try {
        ws.destroy();
      } catch {
        // ignore
      }
      ws = null;
    }
    if (diskMode && localPath) {
      try {
        if (fs.existsSync(localPath)) fs.unlinkSync(localPath);
      } catch {
        // ignore
      }
    }
  };

  try {
    const reqHeaders = { ...(headers || {}) };
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'user-agent')) {
      reqHeaders['User-Agent'] = DEFAULT_BROWSER_UA;
    }
    const { raw, finalUrl, cookie } = await fetchWithManualRedirects(safeUrl, {
      method: 'GET',
      headers: reqHeaders,
      httpClient,
      timeoutMs: Math.max(15000, Number(timeoutMs || 300000)),
      signal: signal || undefined,
    });
    const status = Number(raw?.status ?? (raw?.ok ? 200 : 500));
    if (status < 200 || status >= 300) {
      if (raw?.body && typeof raw.body.cancel === 'function') {
        await raw.body.cancel().catch(() => {});
      }
      return {
        ok: false,
        code: status === 401 || status === 403 ? 'AUTH_EXPIRED' : 'STREAM_HASH_HTTP_ERROR',
        provider,
        http_status: status,
        message: `源盘直链拉取失败 HTTP ${status}`,
      };
    }

    const getHdr = (name) => {
      const h = raw?.headers;
      if (!h) return '';
      if (typeof h.get === 'function') return String(h.get(name) || '');
      const low = name.toLowerCase();
      for (const [k, v] of Object.entries(h)) {
        if (String(k).toLowerCase() === low) return String(v ?? '');
      }
      return '';
    };
    const totalHeader = Number(getHdr('content-length') || 0);
    if (!diskMode && maxRamBytes > 0 && totalHeader > maxRamBytes) {
      if (raw?.body && typeof raw.body.cancel === 'function') {
        await raw.body.cancel().catch(() => {});
      }
      return { ok: false, code: 'RAM_LIMIT_EXCEEDED', provider, size: totalHeader };
    }

    if (diskMode) {
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      ws = fs.createWriteStream(localPath);
    }

    const fullMd5 = crypto.createHash('md5');
    const fullSha1 = crypto.createHash('sha1');
    const fullSha256 = crypto.createHash('sha256');
    const blockMd5List = [];
    let curBlockHash = crypto.createHash('md5');
    let curBlockBytes = 0;
    let totalBytes = 0;
    let lastReportAt = 0;
    const ramChunks = [];

    const consumeChunk = async (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) return;
      totalBytes += buf.length;
      if (!diskMode && maxRamBytes > 0 && totalBytes > maxRamBytes) {
        const err = new Error('RAM_LIMIT_EXCEEDED');
        err.code = 'RAM_LIMIT_EXCEEDED';
        throw err;
      }

      fullMd5.update(buf);
      fullSha1.update(buf);
      fullSha256.update(buf);

      let pos = 0;
      while (pos < buf.length) {
        const take = Math.min(buf.length - pos, blkSize - curBlockBytes);
        curBlockHash.update(pos === 0 && take === buf.length ? buf : buf.subarray(pos, pos + take));
        curBlockBytes += take;
        pos += take;
        if (curBlockBytes >= blkSize) {
          blockMd5List.push(curBlockHash.digest('hex'));
          curBlockHash = crypto.createHash('md5');
          curBlockBytes = 0;
        }
      }

      if (diskMode) {
        if (!ws.write(buf)) {
          await new Promise((resolve, reject) => {
            const onErr = (e) => {
              ws.off('drain', onDrain);
              reject(e);
            };
            const onDrain = () => {
              ws.off('error', onErr);
              resolve();
            };
            ws.once('error', onErr);
            ws.once('drain', onDrain);
          });
        }
      } else {
        ramChunks.push(buf);
      }

      const now = Date.now();
      if (typeof onProgress === 'function' && (now - lastReportAt >= 180 || (totalHeader > 0 && totalBytes >= totalHeader))) {
        lastReportAt = now;
        const elapsed = Math.max(0.05, (now - startedAt) / 1000);
        onProgress({
          phase: 'pulling',
          hashedBytes: totalBytes,
          downloadedBytes: totalBytes,
          totalBytes: totalHeader || totalBytes,
          percent: totalHeader > 0 ? Math.min(100, Math.round((totalBytes / totalHeader) * 100)) : 50,
          speedBps: Math.round(totalBytes / elapsed),
        });
      }
    };

    if (raw?.body && typeof raw.body.getReader === 'function') {
      const reader = raw.body.getReader();
      try {
        while (true) {
          if (signal?.aborted) throw new Error('任务已取消');
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) await consumeChunk(value);
        }
      } catch (err) {
        await reader.cancel().catch(() => {});
        throw err;
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    } else if (raw?.body && typeof raw.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of raw.body) {
        if (signal?.aborted) throw new Error('任务已取消');
        if (chunk) await consumeChunk(chunk);
      }
    } else {
      let buf;
      if (typeof raw?.arrayBuffer === 'function') buf = Buffer.from(await raw.arrayBuffer());
      else if (Buffer.isBuffer(raw?.body)) buf = raw.body;
      else if (typeof raw?.text === 'function') buf = Buffer.from(await raw.text(), 'utf8');
      else if (Buffer.isBuffer(raw?.data)) buf = raw.data;
      else buf = Buffer.from(String(raw?.data ?? ''), 'utf8');
      await consumeChunk(buf);
    }

    if (diskMode && ws) {
      await new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.end(() => resolve());
      });
      ws = null;
    }

    if (curBlockBytes > 0 || blockMd5List.length === 0) {
      blockMd5List.push(curBlockHash.digest('hex'));
    }

    const elapsed = Math.max(0.05, (Date.now() - startedAt) / 1000);
    const buffer = diskMode ? null : ramChunks.length === 1 ? ramChunks[0] : Buffer.concat(ramChunks, totalBytes);
    return {
      ok: true,
      code: 'OK',
      mode: diskMode ? 'disk' : 'ram',
      provider,
      buffer,
      localPath: diskMode ? localPath : '',
      size: totalBytes,
      md5: fullMd5.digest('hex'),
      sha1: fullSha1.digest('hex'),
      sha256: fullSha256.digest('hex'),
      blockMd5List,
      finalUrl: finalUrl || safeUrl,
      ...(cookie ? { resolvedCookie: cookie } : {}),
      speedBps: Math.round(totalBytes / elapsed),
      localDiskPeakBytes: diskMode ? totalBytes : 0,
    };
  } catch (err) {
    cleanupDisk();
    if (err?.code === 'RAM_LIMIT_EXCEEDED') {
      return { ok: false, code: 'RAM_LIMIT_EXCEEDED', provider };
    }
    return {
      ok: false,
      code: signal?.aborted ? 'CANCELLED' : 'STREAM_HASH_ERROR',
      provider,
      message: sanitizeDiagnosticMessage(err?.message || err || '单次拉取源盘直链流失败'),
    };
  }
}

/** 列出目标目录已完整存在的文件映射（file_name -> entry），支持 7 大网盘完整分页，供补传时同名同大小完整文件秒跳过 */
async function listTargetDirExistingMap(client, provider, { dirId = '', dirPath = '/' } = {}) {
  const map = new Map();
  if (!client || typeof client.listDir !== 'function') return map;
  try {
    let page = 1;
    let marker = '';
    let pageToken = '';
    let pageCursor = '';
    const seenTokens = new Set();
    const seenPageSigs = new Set();

    for (let pageLoop = 0; pageLoop < 50; pageLoop += 1) {
      let listed = null;
      if (provider === 'xunlei') {
        listed = await client.listDir({ parentId: dirId || '', limit: 200, pageToken });
      } else if (provider === 'baidu') {
        listed = await client.listDir({ dir: dirPath || '/', page, num: 200 });
      } else if (provider === 'aliyun') {
        listed = await client.listDir({ parentFileId: dirId || 'root', limit: 200, marker });
      } else if (provider === 'caiyun') {
        listed = await client.listDir({ parentFileId: dirId || '/', pageSize: 200, pageCursor });
      } else if (provider === 'google_drive') {
        const cleanDir = String(dirPath || '').replace(/^\/+|\/+$/g, '');
        const cleanPid = dirId && !String(dirId).includes('/') ? String(dirId) : '';
        listed = await client.listDir({ remoteDir: cleanDir, parentId: cleanPid, pageSize: 200, pageToken });
      } else if (provider === 'quark' || provider === 'uc') {
        listed = await client.listDir({ pdirFid: dirId || '0', page, size: 200 });
      } else {
        break;
      }

      if (!listed?.ok || !Array.isArray(listed.files) || listed.files.length === 0) break;

      const sig = listed.files
        .slice(0, 3)
        .map((x) => `${x?.fid || x?.file_id || x?.id || ''}:${x?.file_name || x?.name || ''}`)
        .join('|');
      if (pageLoop > 0 && sig && seenPageSigs.has(sig)) break;
      if (sig) seenPageSigs.add(sig);

      for (const f of listed.files) {
        if (!f || f.dir) continue;
        const name = String(f.file_name || f.name || '').trim();
        const size = Number(f.size || 0);
        if (!name || size <= 0) continue;
        // 迅雷额外确认文件阶段已完成，避免误跳过残缺半成品
        if (provider === 'xunlei' && f.phase && String(f.phase).toUpperCase() !== 'PHASE_TYPE_COMPLETE') continue;
        const fid = String(f.fid || f.file_id || f.id || f.fs_id || '').trim();
        if (!fid && !f.path) continue;
        if (!map.has(name)) {
          map.set(name, {
            fid,
            fsId: f.fs_id ?? fid,
            size,
            phase: String(f.phase || ''),
            remotePath: String(f.path || `${String(dirPath || '').replace(/\/+$/, '')}/${name}`),
          });
        }
      }

      if (provider === 'xunlei') {
        const next = String(listed.next_page_token || listed.nextPageToken || '').trim();
        if (!next || next === pageToken || seenTokens.has(next)) break;
        seenTokens.add(next);
        pageToken = next;
      } else if (provider === 'google_drive') {
        const next = String(listed.nextPageToken || listed.next_page_token || '').trim();
        if (!next || next === pageToken || seenTokens.has(next)) break;
        seenTokens.add(next);
        pageToken = next;
      } else if (provider === 'aliyun') {
        const next = String(listed.next_marker || '').trim();
        if (!next || next === marker || seenTokens.has(next)) break;
        seenTokens.add(next);
        marker = next;
      } else if (provider === 'caiyun') {
        const next = String(listed.next_cursor || '').trim();
        if (!next || next === pageCursor || seenTokens.has(next)) break;
        seenTokens.add(next);
        pageCursor = next;
      } else if (provider === 'baidu') {
        if (listed.files.length < 200) break;
        page += 1;
      } else {
        // quark / uc
        const total = listed.total !== undefined ? Number(listed.total) : null;
        if (listed.files.length < 200 || (total !== null && Number.isFinite(total) && page * 200 >= total)) break;
        page += 1;
      }
    }
  } catch {
    // 列目录异常不影响正常上传，安全忽略
  }
  return map;
}

export class CrossDiskBridgeEngine {
  constructor({ db, pool, dataDir, eventBus = null, brandKit = null, fileManager = null, getDiskSpaceFn = getDiskSpaceStats } = {}) {
    this.db = db;
    this.pool = pool;
    this.dataDir = path.resolve(dataDir || db?.dataDir || path.join(process.cwd(), 'data'));
    this.tmpBridgeRoot = path.join(this.dataDir, 'tmp-bridge');
    this.eventBus = eventBus;
    this.brandKit = brandKit;
    this.fileManager = fileManager || null;
    this.getDiskSpaceFn = typeof getDiskSpaceFn === 'function' ? getDiskSpaceFn : getDiskSpaceStats;
  }

  setFileManager(fileManager) {
    this.fileManager = fileManager || null;
  }

  _getFileManager() {
    if (this.fileManager) return this.fileManager;
    return new CloudFileManager({
      db: this.db,
      pool: this.pool,
      brandKit: this.brandKit,
      eventBus: this.eventBus,
    });
  }

  /**
   * 校验指定 accountId 在号池中是否仍然存活可用：
   * 若用户在号池删除旧账号并重新扫码添加新号，旧任务/补传任务中残留的已删 accountId 会自动清空回退为 ''，
   * 由号池自动切换至当前最新在线账号！
   */
  _resolveEffectiveAccountId(provider, requestedAccountId = '') {
    const cleanId = String(requestedAccountId || '').trim();
    if (!cleanId || cleanId === 'auto') return '';
    if (!this.pool) return cleanId;
    const pid = String(provider || '').trim().toLowerCase();
    try {
      if (typeof this.pool.getAccountRow === 'function') {
        const row = this.pool.getAccountRow(cleanId);
        if (!row) return '';
        if (pid && String(row.provider || '').trim().toLowerCase() !== pid) return '';
        if (!row.enabled || !row.credential_enc) return '';
        if (['error', 'auth_expired', 'unconfigured', 'circuit_open'].includes(String(row.status || '').toLowerCase())) {
          return '';
        }
        if (row.circuit_open_until && Date.parse(row.circuit_open_until) > Date.now()) {
          return '';
        }
        return cleanId;
      }
      if (typeof this.pool.getAccount === 'function') {
        const acc = this.pool.getAccount(cleanId);
        if (!acc || !acc.enabled || !acc.hasCredential) return '';
        if (pid && String(acc.provider || '').trim().toLowerCase() !== pid) return '';
        if (acc.circuitOpen || ['error', 'auth_expired', 'unconfigured', 'circuit_open'].includes(String(acc.status || '').toLowerCase())) {
          return '';
        }
        return cleanId;
      }
    } catch {
      return '';
    }
    return cleanId;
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
    attachGeiliTokenDir = undefined,
    geiliTokenDirName = '',
    enforceXunleiKeywordDir = true,
    allowUnconfiguredXunleiKeyword = false,
    privateOnly = false,
    bridgeCacheMode = '',
    bridgeDiskThresholdGb = undefined,
    bridgeTempDir = '',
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

    // P1-5：若目标网盘包含迅雷且开启强制右豹 4 字目录校验，前置一次性硬拦截防 0 计费
    if (allTargets.includes('xunlei') && !privateOnly && typeof this.pool?.validateXunleiPublishPreflight === 'function') {
      const xlPre = this.pool.validateXunleiPublishPreflight({
        accountId: this._resolveEffectiveAccountId('xunlei', accountIdMap.xunlei),
        provider: 'xunlei',
        privateOnly,
        createShare: true,
        enforceKeywordDir: enforceXunleiKeywordDir !== false,
        allowUnconfiguredXunleiKeyword,
      });
      if (!xlPre.ok) {
        return {
          ok: false,
          partial: false,
          code: xlPre.code || 'XUNLEI_KEYWORD_DIR_REQUIRED',
          provider: 'xunlei',
          xunleiKeywordDirVerified: false,
          message: xlPre.message,
          warnings: xlPre.warnings || [],
          links: [],
          trackResults: [],
          targetResults: [],
          perProvider: {},
          errors: [{ provider: 'xunlei', code: xlPre.code, message: xlPre.message }],
        };
      }
    }

    // 解析智能双模配置（支持单次覆盖参数，未传则读取 settings/preferences 表配置）
    const bridgeCfg = normalizeBridgeConfig({
      db: this.db,
      dataDir: this.dataDir,
      overrides: {
        ...(bridgeCacheMode ? { bridgeCacheMode } : {}),
        ...(bridgeDiskThresholdGb !== undefined && bridgeDiskThresholdGb !== null && bridgeDiskThresholdGb !== ''
          ? { bridgeDiskThresholdGb }
          : {}),
        ...(bridgeTempDir ? { bridgeTempDir } : {}),
      },
      getDiskSpaceFn: this.getDiskSpaceFn,
    });
    const effectiveTmpRoot = bridgeCfg.resolvedTempDir || this.tmpBridgeRoot;

    // 维护所有目标盘的实时进度表（支持每盘独立进度推送到 SSE 任务中心）
    const livePerProvider = {};
    for (const tp of allTargets) {
      const pMeta = getProviderMeta(tp);
      livePerProvider[tp] = {
        provider: tp,
        providerName: pMeta?.name || tp,
        track: tp === srcProvider ? 'A_same_disk' : 'B_cross_disk',
        status: 'waiting',
        ok: false,
        progress: 0,
        completedFiles: 0,
        totalFiles: 0,
        uploadedBytes: 0,
        totalBytes: 0,
        speedBps: 0,
        currentFile: '',
        transferMode: tp === srcProvider ? 'same_disk_instant' : '',
        localDiskPeakBytes: 0,
        message: '等待中',
      };
    }

    const snapshotPerProvider = () => {
      const snap = {};
      for (const [k, v] of Object.entries(livePerProvider)) {
        snap[k] = { ...v };
      }
      return snap;
    };

    let activeTransferMode = sameDiskTargets.length > 0 && crossDiskTargets.length === 0 ? 'same_disk_instant' : '';
    let latestDownloadProgress = null;
    let bridgeFallbackNotice = '';
    let bridgeStrategy = {
      requestedMode: bridgeCfg.bridgeCacheMode,
      effectiveMode: bridgeCfg.bridgeCacheMode,
      thresholdGb: bridgeCfg.bridgeDiskThresholdGb,
      thresholdBytes: bridgeCfg.thresholdBytes,
      diskFreeBytes: bridgeCfg.freeDiskBytes,
      resolvedTempDir: effectiveTmpRoot,
      fallbackReason: '',
    };
    let lastLiveEmitAt = 0;

    const report = (patch, { force = false } = {}) => {
      if (typeof onProgress !== 'function') return;
      const now = Date.now();
      if (!force && patch && patch._throttled && now - lastLiveEmitAt < 100) return;
      lastLiveEmitAt = now;
      const { _throttled, ...cleanPatch } = patch || {};
      onProgress({
        targetProviders: allTargets,
        perProvider: snapshotPerProvider(),
        ...(activeTransferMode ? { transferMode: activeTransferMode } : {}),
        ...(latestDownloadProgress ? { downloadProgress: { ...latestDownloadProgress } } : {}),
        ...(bridgeFallbackNotice ? { notice: bridgeFallbackNotice } : {}),
        diskPeakBytes: localDiskPeakBytes,
        localDiskPeakBytes,
        ...cleanPatch,
      });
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
    let trackALandedContext = null;
    let reusedTrackASource = false;
    let xunleiKeywordDirVerified = false;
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
      livePerProvider[srcProvider] = {
        ...livePerProvider[srcProvider],
        status: 'running',
        progress: 20,
        transferMode: 'same_disk_instant',
        message: '同盘云端秒转中...',
      };
      report({ progress: 12, stage: `same_disk_relay_${srcProvider}`, currentProvider: srcProvider, speedBps: 0 }, { force: true });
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
        accountId: this._resolveEffectiveAccountId(srcProvider, accountIdMap[srcProvider]),
        selectedFids: normalizedSelectedFids,
        title: resolvedTitle,
        cleanAds,
        attachBrandKit,
        brandKitAssetIds,
        brandKitPlacement,
        attachGeiliTokenDir,
        geiliTokenDirName,
        enforceXunleiKeywordDir,
        allowUnconfiguredXunleiKeyword,
        privateOnly,
        jobId: safeJobId,
      });

      if (relayRes.ok) {
        if (!resolvedTitle && relayRes.title) resolvedTitle = relayRes.title;
        if (srcProvider === 'xunlei' && relayRes.xunleiKeywordDirVerified) {
          xunleiKeywordDirVerified = true;
        }
        // P1-6：记录轨道 A 已落盘上下文，供轨道 B 直接零重复转存复用！
        if (relayRes.accountId) {
          trackALandedContext = {
            accountId: relayRes.accountId,
            savedDirId: relayRes.savedDirId || '',
            savedDirPath: relayRes.savedDirPath || relayRes.remotePath || '',
            savedFids: Array.isArray(relayRes.baseSavedFids)
              ? relayRes.baseSavedFids
              : Array.isArray(relayRes.savedFids)
                ? relayRes.savedFids
                : [],
            savedPaths: Array.isArray(relayRes.savedPaths) ? relayRes.savedPaths : [],
            brandKitUploadedFids: Array.isArray(relayRes.brandKitUploadedFids) ? relayRes.brandKitUploadedFids : [],
          };
        }
        if (Array.isArray(relayRes.brandKitAttached) && relayRes.brandKitAttached.length > 0) {
          brandKitAttached.push(...relayRes.brandKitAttached.map((a) => ({ ...a, provider: relayRes.provider, track: 'A_same_disk' })));
        }
        if (Array.isArray(relayRes.brandKitWarnings) && relayRes.brandKitWarnings.length > 0) {
          brandKitWarnings.push(...relayRes.brandKitWarnings);
        }
        if (relayRes.savedNoShare || !relayRes.shareUrl) {
          const classified = classifySavedNoShareError(relayRes, srcMeta?.name || srcProvider);
          const isDailyLimit = classified?.code === 'ALIYUN_SHARE_DAILY_LIMIT';
          const isExtForbidden = classified?.code === 'ALIYUN_SHARE_EXT_FORBIDDEN';
          const needRealName = classified ? Boolean(classified.needRealName) : relayRes.needRealName !== false;
          const lastReason = classified?.lastReason || (isExtForbidden ? 'saved_no_share_ext_forbidden' : 'saved_no_share_need_realname');
          const code = classified?.code || (relayRes.shareError?.code || 'UC_REAL_NAME_REQUIRED');
          const msg = classified
            ? (isDailyLimit ? classified.message : classified.shortLabel)
            : (relayRes.message || '已存盘（待实名建链）');
          aggregatedLinks.push({
            provider: relayRes.provider,
            shareUrl: '',
            passcode: '',
            clipboardToken: '',
            accountId: relayRes.accountId || '',
            status: 'saved_no_share',
            savedNoShare: true,
            alive: null,
            isVoid: false,
            lastReason,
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
            clipboardToken: '',
            accountId: relayRes.accountId,
            remotePath: relayRes.remotePath || '',
            xunleiKeywordDirVerified: Boolean(relayRes.xunleiKeywordDirVerified),
            code,
            message: msg,
            brandKitAttached: relayRes.brandKitAttached || [],
          });
          livePerProvider[srcProvider] = {
            ...livePerProvider[srcProvider],
            ok: true,
            status: 'saved_no_share',
            savedNoShare: true,
            needRealName,
            progress: 100,
            shareUrl: '',
            accountId: relayRes.accountId || '',
            remotePath: relayRes.remotePath || '',
            code,
            message: classified?.shortLabel || msg,
          };
        } else {
          aggregatedLinks.push({
            provider: relayRes.provider,
            shareUrl: relayRes.shareUrl,
            passcode: relayRes.passcode || '',
            clipboardToken: relayRes.clipboardToken || '',
            accountId: relayRes.accountId || '',
            remotePath: relayRes.remotePath || '',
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
            clipboardToken: relayRes.clipboardToken || '',
            remotePath: relayRes.remotePath || '',
            xunleiKeywordDirVerified: Boolean(relayRes.xunleiKeywordDirVerified),
            accountId: relayRes.accountId,
            brandKitAttached: relayRes.brandKitAttached || [],
          });
          livePerProvider[srcProvider] = {
            ...livePerProvider[srcProvider],
            ok: true,
            status: 'succeeded',
            progress: 100,
            shareUrl: relayRes.shareUrl,
            passcode: relayRes.passcode || '',
            clipboardToken: relayRes.clipboardToken || '',
            accountId: relayRes.accountId || '',
            remotePath: relayRes.remotePath || '',
            code: 'OK',
            message: '同盘秒转并建链成功',
          };
        }
      } else {
        const msg = relayRes.message || `${srcMeta?.name || srcProvider} 同盘秒转存失败`;
        errors.push({ track: 'A_same_disk', provider: srcProvider, code: relayRes.code || 'RELAY_FAILED', message: msg });
        trackResults.push({ track: 'A_same_disk', provider: srcProvider, ok: false, code: relayRes.code, message: msg });
        livePerProvider[srcProvider] = {
          ...livePerProvider[srcProvider],
          ok: false,
          status: 'failed',
          progress: 100,
          code: relayRes.code || 'RELAY_FAILED',
          message: msg,
        };
      }
      report({ progress: crossDiskTargets.length > 0 ? 16 : 95, stage: `same_disk_done_${srcProvider}`, currentProvider: srcProvider, speedBps: 0 }, { force: true });
    }

    // ==================== 轨道 B：异构跨盘桥接（智能双模：整包高速暂存独立多盘队列 / 零落盘单拉并发扇出） ====================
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
          livePerProvider[t] = { ...livePerProvider[t], ok: false, status: 'failed', code: 'SOURCE_DOWNLOAD_UNSUPPORTED', message: msg };
        }
      } else {
        const srcPreferredId = this._resolveEffectiveAccountId(srcProvider, accountIdMap[srcProvider]);
        const trackARow =
          trackALandedContext?.accountId && typeof this.pool.getAccountRow === 'function'
            ? this.pool.getAccountRow(trackALandedContext.accountId)
            : null;
        // P0-1 + P1-6：若轨道 A 已成功转存则直接复用轨道 A 账号；否则跨盘源端优先挑选 pool_role='bridge_only' 的过桥洗包专用号！
        const srcAccountRow =
          trackARow ||
          this.pool.selectNextAccount(srcProvider, { preferredAccountId: srcPreferredId, purpose: 'source_bridge' }) ||
          (srcPreferredId ? this.pool.selectNextAccount(srcProvider, { preferredAccountId: '', purpose: 'source_bridge' }) : null);
        if (!srcAccountRow) {
          const msg = `跨盘桥接需要先在「号池节点」添加至少 1 个源网盘（${srcMeta.name}）账号以获取高速下载直链`;
          for (const t of crossDiskTargets) {
            errors.push({ track: 'B_cross_disk', provider: t, code: 'SOURCE_ACCOUNT_REQUIRED', message: msg });
            trackResults.push({ track: 'B_cross_disk', provider: t, ok: false, code: 'SOURCE_ACCOUNT_REQUIRED', message: msg });
            livePerProvider[t] = { ...livePerProvider[t], ok: false, status: 'failed', code: 'SOURCE_ACCOUNT_REQUIRED', message: msg };
          }
        } else {
          const srcClient = this.pool._createClientForRow(srcAccountRow);
          const localJobDir = path.join(effectiveTmpRoot, safeJobId);
          const cloudTempRelDir = `${BRIDGE_CLOUD_TEMP_ROOT}/${safeJobId}`;
          cleanup.localDir = localJobDir;
          cleanup.sourceTempDir = `/${cloudTempRelDir}`;
          cleanup.localCleaned = false;
          cleanup.sourceTempCleaned = false;

          let parentTempDirRes = null;
          let tempDirRes = null;
          let transferRes = null;

          this.pool?.registerActiveBridgeJob?.(safeJobId);
          try {
            let filesToBridge = [];

            // P1-6：优先直接复用轨道 A 已落盘结果，彻底消除同一源分享链在同盘+跨盘双轨中重复转存 2 次！
            if (trackARow && trackALandedContext && typeof srcClient.listSavedFiles === 'function') {
              const bkSet = new Set((trackALandedContext.brandKitUploadedFids || []).map(String));
              const reuseListArg =
                srcProvider === 'baidu'
                  ? {
                      dir: trackALandedContext.savedDirPath || '/',
                      savedPaths: trackALandedContext.savedPaths || [],
                      savedFids: (trackALandedContext.savedFids || []).filter((id) => !bkSet.has(String(id))),
                      cleanAds,
                    }
                  : srcProvider === 'xunlei'
                    ? {
                        parentId: trackALandedContext.savedDirId || '',
                        savedFids: (trackALandedContext.savedFids || []).filter((id) => !bkSet.has(String(id))),
                        cleanAds,
                      }
                    : srcProvider === 'aliyun' || srcProvider === 'caiyun'
                      ? {
                          parentFileId: trackALandedContext.savedDirId || (srcProvider === 'aliyun' ? 'root' : '/'),
                          savedFids: (trackALandedContext.savedFids || []).filter((id) => !bkSet.has(String(id))),
                          cleanAds,
                        }
                      : {
                          pdirFid: trackALandedContext.savedDirId || '0',
                          savedFids: (trackALandedContext.savedFids || []).filter((id) => !bkSet.has(String(id))),
                          cleanAds,
                        };
              const reusedListed = await srcClient.listSavedFiles(reuseListArg).catch(() => null);
              if (reusedListed?.ok && Array.isArray(reusedListed.files) && reusedListed.files.length > 0) {
                filesToBridge = reusedListed.files.filter((f) => !bkSet.has(String(f.fid || f.fs_id || f.id || '')));
                if (filesToBridge.length > 0) {
                  reusedTrackASource = true;
                  cleanup.sourceTempDir = trackALandedContext.savedDirPath || '';
                  cleanup.sourceTempCleaned = true;
                  totalSizeBytes = Number(reusedListed.totalBytes || filesToBridge.reduce((s, f) => s + Number(f.size || 0), 0));
                }
              }
            }

            // 仅当轨道 A 未执行（纯跨盘）或未复用成功时，才在源盘创建 /HeyangPan_Bridge_Tmp/<jobId>/ 执行一次性过桥转存
            if (!reusedTrackASource) {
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
                  ? { shareUrl: cleanUrl, passcode, toDir: tempDirRes?.dir || `/${cloudTempRelDir}`, cleanAds, selectedFids: normalizedSelectedFids }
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
              filesToBridge = Array.isArray(savedListRes.files) ? savedListRes.files : [];
              if (filesToBridge.length === 0) {
                throw Object.assign(new Error('源盘临时区未检测到可桥接的有效文件（可能全为广告文件或空目录）'), {
                  code: 'EMPTY_BRIDGE_FILES',
                });
              }
              totalSizeBytes = Number(savedListRes.totalBytes || filesToBridge.reduce((s, f) => s + Number(f.size || 0), 0));
            }

            totalFileCount = filesToBridge.length;
            const archiveBaseName = sanitizeFileName(resolvedTitle || `HeyangBridge_${safeJobId}`, safeJobId);
            const targetSpecs = crossDiskTargets.map((tp) => ({
              provider: tp,
              preferredAccountId: this._resolveEffectiveAccountId(tp, accountIdMap[tp]),
              resultKey: tp,
            }));

            const pipeRes = await this._executeCrossDiskPipeline({
              srcProvider,
              srcMeta,
              srcAccountRow,
              srcClient,
              filesToBridge,
              totalSizeBytes,
              resolvedTitle,
              archiveBaseName,
              jobId: safeJobId,
              useDedicatedRootDir: filesToBridge.length > 1,
              targetSpecs,
              createShareLinks: true,
              attachBrandKit,
              brandKitAssetIds,
              brandKitPlacement,
              attachGeiliTokenDir,
              geiliTokenDirName,
              privateOnly,
              bridgeCfg,
              effectiveTmpRoot,
              localJobDir,
              sourceIsOwned: false,
              skipSourceTempCleanup: reusedTrackASource,
              livePerProvider,
              aggregatedLinks,
              trackResults,
              errors,
              brandKitAttached,
              brandKitWarnings,
              report,
              isCancelled,
              onProgressState: (patch) => {
                if (patch.localDiskPeakBytes !== undefined) localDiskPeakBytes = patch.localDiskPeakBytes;
                if (patch.activeTransferMode !== undefined) activeTransferMode = patch.activeTransferMode;
                if (patch.latestDownloadProgress !== undefined) latestDownloadProgress = patch.latestDownloadProgress;
                if (patch.bridgeFallbackNotice !== undefined) bridgeFallbackNotice = patch.bridgeFallbackNotice;
                if (patch.bridgeStrategy !== undefined) bridgeStrategy = patch.bridgeStrategy;
              },
            });
            if (pipeRes.googleBackupStatus) googleBackupStatus = pipeRes.googleBackupStatus;
            if (pipeRes.googleBackupPath) googleBackupPath = pipeRes.googleBackupPath;
            if (pipeRes.xunleiKeywordDirVerified) xunleiKeywordDirVerified = true;
          } catch (err) {
            const code = err?.code || 'CROSS_DISK_BRIDGE_ERROR';
            const message = sanitizeDiagnosticMessage(err?.message || err || '跨盘桥接失败');
            for (const targetProvider of crossDiskTargets) {
              if (!trackResults.some((r) => r.track === 'B_cross_disk' && r.provider === targetProvider)) {
                errors.push({ track: 'B_cross_disk', provider: targetProvider, code, message });
                trackResults.push({ track: 'B_cross_disk', provider: targetProvider, ok: false, code, message });
                livePerProvider[targetProvider] = {
                  ...livePerProvider[targetProvider],
                  ok: false,
                  status: 'failed',
                  progress: 100,
                  speedBps: 0,
                  code,
                  message,
                };
              }
            }
          } finally {
            // B6. 强制物理删除本次任务本地临时目录；若复用了轨道 A 发布区文件则严禁删除源盘，仅在创建过 /HeyangPan_Bridge_Tmp 时清理源盘过桥区
            report({ progress: 97, stage: 'bridge_cleaning_tmp', speedBps: 0 }, { force: true });
            cleanup.localCleaned = await removeDirForceWithRetry(localJobDir);
            if (reusedTrackASource) {
              cleanup.sourceTempCleaned = true;
            } else {
              cleanup.sourceTempCleaned = await this._cleanupSourceCloudTemp(srcClient, srcProvider, {
                parentTempDirRes,
                tempDirRes,
                savedFids: transferRes?.saved_fids || [],
                savedPaths: transferRes?.saved_paths || [],
                tempDirPath: `/${cloudTempRelDir}`,
              });
            }
            this.pool?.unregisterActiveBridgeJob?.(safeJobId);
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
      const liveSnap = livePerProvider[tr.provider] || {};
      const finalTotalFiles = Number(tr.fileCount || liveSnap.totalFiles || totalFileCount || 0);
      const finalCompletedFiles = tr.ok ? finalTotalFiles : Number(liveSnap.completedFiles || 0);
      perProvider[tr.provider] = {
        provider: tr.provider,
        providerName: pMeta?.name || tr.provider,
        track: tr.track,
        ok: Boolean(tr.ok),
        status: tr.ok ? (tr.savedNoShare ? 'saved_no_share' : 'succeeded') : 'failed',
        savedNoShare: Boolean(tr.savedNoShare),
        needRealName: Boolean(tr.needRealName),
        progress: tr.ok ? 100 : Number(liveSnap.progress || 0),
        completedFiles: finalCompletedFiles,
        totalFiles: finalTotalFiles,
        uploadedBytes: tr.ok ? Number(liveSnap.totalBytes || totalSizeBytes || 0) : Number(liveSnap.uploadedBytes || 0),
        totalBytes: Number(liveSnap.totalBytes || totalSizeBytes || 0),
        speedBps: 0,
        currentFile: '',
        transferMode: tr.transferMode || (tr.track === 'A_same_disk' ? 'same_disk_instant' : ''),
        localDiskPeakBytes: Number(tr.localDiskPeakBytes || 0),
        preserveStructure: true,
        shareUrl: tr.shareUrl || '',
        passcode: tr.passcode || '',
        clipboardToken: tr.clipboardToken || '',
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
      livePerProvider[tr.provider] = { ...perProvider[tr.provider] };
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
      if (crossSucceeded.some((r) => r.transferMode === 'staged_disk_parallel')) {
        transferMode = 'staged_disk_parallel';
      } else if (crossSucceeded.some((r) => r.transferMode === 'rolling_file_cache')) {
        transferMode = 'rolling_file_cache';
      } else if (crossSucceeded.some((r) => r.transferMode === 'zero_disk_stream')) {
        transferMode = 'zero_disk_stream';
      } else {
        transferMode = 'zero_disk_instant';
      }
    } else if (crossDiskTargets.length > 0 && sameDiskTargets.length === 0) {
      transferMode =
        activeTransferMode === 'staged_disk_parallel'
          ? 'staged_disk_parallel'
          : localDiskPeakBytes > 0
            ? 'rolling_file_cache'
            : 'zero_disk_stream';
    }

    const firstSuccessLink = aggregatedLinks[0] || null;
    const quarkLink = aggregatedLinks.find((l) => l.provider === 'quark' && l.clipboardToken);
    const xunleiLink = aggregatedLinks.find((l) => l.provider === 'xunlei' && l.clipboardToken);
    const summaryMsg = ok
      ? partial
        ? `部分目标同步成功：成功 ${succeededTracks.length}/${trackResults.length}（${errors.map((e) => `${getProviderMeta(e.provider)?.name || e.provider}：${e.message}`).join('；')}）`
        : `同步完成：成功产出 ${aggregatedLinks.length} 条网盘链${googleBackupStatus === 'backed_up' ? ' + Google Drive 冷备' : ''}${transferMode === 'staged_disk_parallel' ? '（整包暂存 · 独立多盘并发）' : localDiskPeakBytes === 0 && crossSucceeded.length > 0 ? '（零落盘 0 B）' : ''}`
      : errors[0]?.message || '转存/跨盘桥接失败';

    report(
      {
        progress: 100,
        stage: ok ? (partial ? 'partial' : 'completed') : 'failed',
        speedBps: 0,
        transferMode,
        perProvider,
        diskPeakBytes: localDiskPeakBytes,
        localDiskPeakBytes,
      },
      { force: true }
    );

    return {
      ok,
      partial,
      allTargetsSucceeded,
      code: ok ? (partial ? 'PARTIAL_SUCCESS' : 'OK') : errors[0]?.code || 'BRIDGE_FAILED',
      mode,
      transferMode,
      diskPeakBytes: localDiskPeakBytes,
      localDiskPeakBytes,
      bridgeStrategy,
      ...(bridgeFallbackNotice ? { bridgeFallbackNotice } : {}),
      preserveStructure: true,
      jobId: safeJobId,
      sourceProvider: srcProvider,
      targetProviders: allTargets,
      sameDiskTargets,
      crossDiskTargets,
      title: resolvedTitle || '跨盘同步资料',
      sizeBytes: totalSizeBytes,
      totalBytes: totalSizeBytes,
      below800MbWarning: Boolean(totalSizeBytes > 0 && totalSizeBytes < 800 * 1024 * 1024),
      xunleiKeywordDirVerified,
      quarkClipboardToken: String(quarkLink?.clipboardToken || ''),
      xunleiClipboardToken: String(xunleiLink?.clipboardToken || ''),
      reusedTrackASource,
      fileCount: totalFileCount,
      // 兼容单链消费方字段
      provider: firstSuccessLink?.provider || allTargets[0] || srcProvider,
      shareUrl: firstSuccessLink?.shareUrl || '',
      passcode: firstSuccessLink?.passcode || '',
      clipboardToken: firstSuccessLink?.clipboardToken || '',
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

  /**
   * 公共核心跨盘下载 / 校验 / 上传 / 分享 / 品牌件投放流水线（供公开分享跨盘与自有网盘跨盘共同复用）：
   * - 支持智能双模（50GB 阈值 `staged_disk_parallel` 与 `zero_disk_stream`）+ 单文件流动缓存降级 + Google Drive rclone `DIRECT_URL_UNSUPPORTED` 平滑回退 `downloadFileToLocal`；
   * - 支持自定义 `targetBaseDir`、`useDedicatedRootDir`、同品牌多账号区分 `resultKey`、以及 `createShareLinks = false` 纯私有同步。
   */
  async _executeCrossDiskPipeline({
    srcProvider,
    srcMeta,
    srcAccountRow,
    srcClient,
    filesToBridge = [],
    totalSizeBytes = 0,
    resolvedTitle = '',
    archiveBaseName = '',
    jobId = '',
    useDedicatedRootDir = false,
    targetSpecs = [],
    excludeAccountIds = [],
    targetBaseDir = '',
    createShareLinks = true,
    passcode = '',
    attachBrandKit = undefined,
    brandKitAssetIds = null,
    brandKitPlacement = '',
    attachGeiliTokenDir = undefined,
    geiliTokenDirName = '',
    privateOnly = false,
    bridgeCfg,
    effectiveTmpRoot,
    localJobDir,
    sourceIsOwned = false,
    skipSourceTempCleanup = false,
    livePerProvider,
    aggregatedLinks,
    trackResults,
    errors,
    brandKitAttached,
    brandKitWarnings,
    report,
    isCancelled = () => false,
    onProgressState = null,
  } = {}) {
    const totalFileCount = filesToBridge.length;
    const effectiveSkipSourceCleanup = Boolean(sourceIsOwned || skipSourceTempCleanup);
    const excludeSet = new Set((Array.isArray(excludeAccountIds) ? excludeAccountIds : []).map(String).filter(Boolean));
    let localDiskPeakBytes = 0;
    let activeTransferMode = '';
    let latestDownloadProgress = null;
    let bridgeFallbackNotice = '';
    let bridgeStrategy = null;
    let googleBackupStatus = 'none';
    let googleBackupPath = '';

    const syncState = (patch) => {
      if (patch.localDiskPeakBytes !== undefined) localDiskPeakBytes = patch.localDiskPeakBytes;
      if (patch.activeTransferMode !== undefined) activeTransferMode = patch.activeTransferMode;
      if (patch.latestDownloadProgress !== undefined) latestDownloadProgress = patch.latestDownloadProgress;
      if (patch.bridgeFallbackNotice !== undefined) bridgeFallbackNotice = patch.bridgeFallbackNotice;
      if (patch.bridgeStrategy !== undefined) bridgeStrategy = patch.bridgeStrategy;
      if (typeof onProgressState === 'function') onProgressState(patch);
    };

    // B2.5 前置目标账号与剩余容量预检
    const targetStates = [];
    for (const spec of targetSpecs) {
      const tp = spec.provider;
      const resultKey = spec.resultKey || tp;
      const tMeta = getProviderMeta(tp);
      const preferredAccountId = this._resolveEffectiveAccountId(tp, spec.preferredAccountId);

      if (spec.explicitAccountId && excludeSet.has(String(spec.explicitAccountId))) {
        const msg = '禁止将文件跨盘传回当前同一个来源账号，请选择其他网盘或同品牌其他账号';
        errors.push({ track: 'B_cross_disk', provider: tp, resultKey, accountId: spec.explicitAccountId, code: 'SAME_ACCOUNT_FORBIDDEN', message: msg });
        trackResults.push({ track: 'B_cross_disk', provider: tp, resultKey, accountId: spec.explicitAccountId, ok: false, code: 'SAME_ACCOUNT_FORBIDDEN', message: msg });
        livePerProvider[resultKey] = { ...livePerProvider[resultKey], ok: false, status: 'failed', totalFiles: totalFileCount, totalBytes: totalSizeBytes, code: 'SAME_ACCOUNT_FORBIDDEN', message: msg };
        continue;
      }

      if (typeof this.pool.inspectTargetQuotaCapacity === 'function') {
        const cap = this.pool.inspectTargetQuotaCapacity(tp, {
          requiredBytes: totalSizeBytes,
          preferredAccountId,
          excludeIds: [...excludeSet],
          purpose: createShareLinks && tp !== 'google_drive' ? 'publish_share' : 'any',
        });
        if (!cap.hasAccount) {
          const isSameBrandBlocked = sourceIsOwned && tp === srcProvider;
          const code = isSameBrandBlocked ? 'SAME_ACCOUNT_FORBIDDEN' : 'NO_AVAILABLE_ACCOUNT';
          const msg = isSameBrandBlocked
            ? `号池中暂无其他可用的 ${tMeta?.name || tp} 账号，不能传回同一来源账号`
            : `号池中暂无可用的 ${tMeta?.name || tp} 账号（请先在「号池节点」添加并探活就绪）`;
          errors.push({ track: 'B_cross_disk', provider: tp, resultKey, code, message: msg });
          trackResults.push({ track: 'B_cross_disk', provider: tp, resultKey, ok: false, code, message: msg });
          livePerProvider[resultKey] = { ...livePerProvider[resultKey], ok: false, status: 'failed', totalFiles: totalFileCount, totalBytes: totalSizeBytes, code, message: msg };
          continue;
        }
        if (cap.knownQuota && !cap.enough && totalSizeBytes > 0) {
          const msg = `目标网盘（${tMeta?.name || tp}）可用空间 ${formatBytesHuman(cap.maxFreeBytes)} 不足待跨盘资源体积 ${formatBytesHuman(totalSizeBytes)}，已提前熔断拦截防止盲下载`;
          errors.push({
            track: 'B_cross_disk',
            provider: tp,
            resultKey,
            code: 'TARGET_DISK_QUOTA_EXCEEDED',
            message: msg,
            requiredBytes: totalSizeBytes,
            freeBytes: cap.maxFreeBytes,
          });
          trackResults.push({
            track: 'B_cross_disk',
            provider: tp,
            resultKey,
            ok: false,
            code: 'TARGET_DISK_QUOTA_EXCEEDED',
            message: msg,
            requiredBytes: totalSizeBytes,
            freeBytes: cap.maxFreeBytes,
          });
          livePerProvider[resultKey] = { ...livePerProvider[resultKey], ok: false, status: 'failed', totalFiles: totalFileCount, totalBytes: totalSizeBytes, code: 'TARGET_DISK_QUOTA_EXCEEDED', message: msg };
          continue;
        }
      }

      const targetPurpose = createShareLinks && tp !== 'google_drive' ? 'publish_share' : 'any';
      const targetRow =
        this.pool.selectNextAccount(tp, { preferredAccountId, excludeIds: [...excludeSet], purpose: targetPurpose }) ||
        (!spec.explicitAccountId && preferredAccountId
          ? this.pool.selectNextAccount(tp, { preferredAccountId: '', excludeIds: [...excludeSet], purpose: targetPurpose })
          : null);
      if (!targetRow || excludeSet.has(String(targetRow.id))) {
        const msg = `号池中暂无可用的 ${tMeta?.name || tp} 账号（请先在「号池节点」添加并探活就绪）`;
        errors.push({ track: 'B_cross_disk', provider: tp, resultKey, code: 'NO_AVAILABLE_ACCOUNT', message: msg });
        trackResults.push({ track: 'B_cross_disk', provider: tp, resultKey, ok: false, code: 'NO_AVAILABLE_ACCOUNT', message: msg });
        livePerProvider[resultKey] = { ...livePerProvider[resultKey], ok: false, status: 'failed', totalFiles: totalFileCount, totalBytes: totalSizeBytes, code: 'NO_AVAILABLE_ACCOUNT', message: msg };
        continue;
      }

      const targetClient = this.pool._createClientForRow(targetRow);
      if (!targetClient || (typeof targetClient.uploadFromStreamSource !== 'function' && typeof targetClient.uploadLocalFile !== 'function')) {
        const msg = `${tMeta?.name || tp} 驱动暂不支持直传写入`;
        errors.push({ track: 'B_cross_disk', provider: tp, resultKey, code: 'CAPABILITY_UNSUPPORTED', message: msg });
        trackResults.push({ track: 'B_cross_disk', provider: tp, resultKey, ok: false, code: 'CAPABILITY_UNSUPPORTED', message: msg });
        livePerProvider[resultKey] = { ...livePerProvider[resultKey], ok: false, status: 'failed', totalFiles: totalFileCount, totalBytes: totalSizeBytes, code: 'CAPABILITY_UNSUPPORTED', message: msg };
        continue;
      }

      const canZeroDisk =
        typeof srcClient.getDownloadUrl === 'function' &&
        typeof targetClient.uploadFromStreamSource === 'function' &&
        (typeof targetClient.supportsZeroDiskStream !== 'function' || targetClient.supportsZeroDiskStream());

      const effectivePrivateOnly = Boolean(privateOnly || !createShareLinks);
      const brandPlan =
        this.brandKit && !effectivePrivateOnly
          ? this.brandKit.resolveAttachPlan({
              scene: 'relay',
              override: attachBrandKit,
              provider: tp,
              privateOnly: effectivePrivateOnly,
              assetIds: brandKitAssetIds,
              placement: brandKitPlacement,
            })
          : { shouldAttach: false, assets: [] };

      const xunleiKeywordDir =
        tp === 'xunlei' && createShareLinks && !effectivePrivateOnly && typeof this.pool?.resolveEffectiveXunleiKeywordDir === 'function'
          ? this.pool.resolveEffectiveXunleiKeywordDir(targetRow)
          : '';

      targetStates.push({
        provider: tp,
        resultKey,
        meta: tMeta,
        row: targetRow,
        client: targetClient,
        canZeroDisk,
        brandPlan,
        xunleiKeywordDir,
        rootDirId: tp === 'aliyun' ? 'root' : tp === 'caiyun' ? '/' : tp === 'xunlei' ? '' : '0',
        rootDirPath: tp === 'google_drive' ? 'HeyangPan_ColdBackup' : `/${PUBLISHED_CLOUD_ROOT}`,
        shareRootDirId: '',
        shareRootDirFsId: '',
        shareRootDirPath: '',
        dirCache: new Map(),
        dirPromises: new Map(),
        existingDirPromises: new Map(),
        uploadedItems: [],
        skippedExistingCount: 0,
        completedFiles: 0,
        uploadedBytes: 0,
        inFlightBytes: new Map(),
        startedAt: 0,
        hadStagedDiskParallel: false,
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
      report({ progress: 92, stage: 'bridge_targets_preflight_blocked', speedBps: 0 }, { force: true });
      return {
        targetStates,
        googleBackupStatus,
        googleBackupPath,
        localDiskPeakBytes,
        activeTransferMode,
        bridgeFallbackNotice,
        bridgeStrategy,
        skipSourceTempCleanup: effectiveSkipSourceCleanup,
      };
    }

    // ==================== 智能双模决策引擎 ====================
    const diskStats = this.getDiskSpaceFn(effectiveTmpRoot);
    const diskFreeBytes = Math.max(0, Number(diskStats?.freeBytes || 0));
    const prefCrossMax = Number(this.db?.getPreference?.('crossDiskMaxBytes') || DEFAULT_CROSS_DISK_MAX_BYTES);
    const quota = computeBridgeCacheLimit({
      freeBytes: diskFreeBytes,
      crossDiskMaxBytes: prefCrossMax,
    });

    const thresholdBytes = bridgeCfg.thresholdBytes;
    const requestedCacheMode = bridgeCfg.bridgeCacheMode;
    const wantStagedDisk =
      requestedCacheMode === 'staged_disk' ||
      (requestedCacheMode === 'smart' && totalSizeBytes <= thresholdBytes);
    const requiredStagedBytes = totalSizeBytes + STAGED_DISK_SAFETY_MARGIN_BYTES;
    const hasEnoughDiskForStaged = diskFreeBytes >= requiredStagedBytes;
    const useStagedDiskParallel = wantStagedDisk && hasEnoughDiskForStaged;

    bridgeStrategy = {
      requestedMode: requestedCacheMode,
      effectiveMode: useStagedDiskParallel ? 'staged_disk_parallel' : 'zero_disk',
      thresholdGb: bridgeCfg.bridgeDiskThresholdGb,
      thresholdBytes,
      diskFreeBytes,
      requiredStagedBytes,
      resolvedTempDir: effectiveTmpRoot,
      fallbackReason: '',
    };

    if (wantStagedDisk && !hasEnoughDiskForStaged) {
      bridgeFallbackNotice = '当前磁盘可用空间不足整包暂存，已自动切回零落盘流式引擎';
      bridgeStrategy.fallbackReason = 'INSUFFICIENT_DISK_FOR_STAGED';
      activeTransferMode = 'zero_disk_stream';
      syncState({ bridgeStrategy, bridgeFallbackNotice, activeTransferMode });
      report(
        {
          progress: 27,
          stage: 'bridge_fallback_zero_disk',
          transferMode: 'zero_disk_stream',
          notice: bridgeFallbackNotice,
          speedBps: 0,
        },
        { force: true }
      );
    } else if (useStagedDiskParallel) {
      activeTransferMode = 'staged_disk_parallel';
      syncState({ bridgeStrategy, activeTransferMode });
    } else {
      activeTransferMode = 'zero_disk_stream';
      syncState({ bridgeStrategy, activeTransferMode });
    }

    // 传统滚动单文件熔断保护：在零落盘降级通道或用户显式收紧 crossDiskMaxBytes 时拦截无流式能力目标的超大单文件
    const needsRollingInitially = targetStates.some((st) => !st.canZeroDisk);
    const maxSingleFileBytes = filesToBridge.reduce((m, f) => Math.max(m, Number(f.size || 0)), 0);
    const strictRollingLimitActive = !useStagedDiskParallel || (requestedCacheMode !== 'staged_disk' && prefCrossMax < DEFAULT_CROSS_DISK_MAX_BYTES);
    if (needsRollingInitially && strictRollingLimitActive && maxSingleFileBytes > quota.limitBytes) {
      const msg = `跨盘临时缓存熔断保护触发：待滚动中转单文件体积 ${formatBytesHuman(maxSingleFileBytes)} 超过安全上限 ${formatBytesHuman(quota.limitBytes)}（min(本机剩余空间的 50%=${formatBytesHuman(quota.halfFreeBytes)}, 配置上限=${formatBytesHuman(quota.configuredMaxBytes)})），已中断防止爆盘`;
      throw Object.assign(new Error(msg), { code: 'BRIDGE_DISK_QUOTA_EXCEEDED', quota, totalSizeBytes, maxSingleFileBytes });
    }

    // 初始化所有活跃跨盘目标的实时进度元数据
    for (const st of targetStates) {
      livePerProvider[st.resultKey] = {
        ...livePerProvider[st.resultKey],
        provider: st.provider,
        providerName: livePerProvider[st.resultKey]?.providerName || st.meta?.name || st.provider,
        accountId: st.row.id,
        accountName: st.row.name || '',
        status: 'waiting',
        progress: 0,
        completedFiles: 0,
        totalFiles: filesToBridge.length,
        uploadedBytes: 0,
        totalBytes: totalSizeBytes,
        speedBps: 0,
        currentFile: '',
        transferMode: useStagedDiskParallel ? 'staged_disk_parallel' : 'zero_disk_stream',
        message: useStagedDiskParallel ? '待上传（源盘整包拉取中）' : '准备中',
      };
    }

    const computeOverallCrossProgress = () => {
      if (targetStates.length === 0) return 90;
      const sumPct = targetStates.reduce((acc, s) => {
        const lp = livePerProvider[s.resultKey];
        if (!lp) return acc;
        if (['succeeded', 'saved_no_share', 'synced_private', 'failed'].includes(lp.status)) return acc + 100;
        return acc + Math.max(0, Math.min(99, Number(lp.progress || 0)));
      }, 0);
      const avgPct = sumPct / targetStates.length;
      return useStagedDiskParallel
        ? Math.min(96, 58 + Math.round(avgPct * 0.38))
        : Math.min(95, 28 + Math.round(avgPct * 0.67));
    };

    const computeAggregateUploadSpeed = () =>
      targetStates.reduce((acc, s) => {
        const lp = livePerProvider[s.resultKey];
        return acc + (lp && lp.status === 'running' ? Number(lp.speedBps || 0) : 0);
      }, 0);

    const updateTargetLiveProgress = (st, patch = {}, { force = false, stageOverride = '' } = {}) => {
      if (!st) return;
      const prev = livePerProvider[st.resultKey] || {};
      const inFlightSum = [...st.inFlightBytes.values()].reduce((a, b) => a + Number(b || 0), 0);
      const curUploaded = Math.min(totalSizeBytes || Number.MAX_SAFE_INTEGER, st.uploadedBytes + inFlightSum);
      const elapsed = st.startedAt > 0 ? Math.max(0.05, (Date.now() - st.startedAt) / 1000) : 0.05;
      const computedSpeed = st.startedAt > 0 ? Math.round(curUploaded / elapsed) : 0;
      const computedPct =
        totalSizeBytes > 0
          ? Math.min(99, Math.round((curUploaded / totalSizeBytes) * 100))
          : Math.min(99, Math.round((st.completedFiles / Math.max(1, filesToBridge.length)) * 100));

      const nextStatus = patch.status || (st.failed ? 'failed' : prev.status || 'running');
      const nextPct = patch.progress !== undefined ? patch.progress : nextStatus === 'running' ? computedPct : prev.progress || 0;
      const nextCompleted = patch.completedFiles !== undefined ? patch.completedFiles : st.completedFiles;
      const nextTransferMode = patch.transferMode || prev.transferMode || (useStagedDiskParallel ? 'staged_disk_parallel' : 'zero_disk_stream');
      const nextMsg =
        patch.message !== undefined
          ? patch.message
          : nextStatus === 'running'
            ? `上传中 ${nextCompleted}/${filesToBridge.length} (${nextPct}%)`
            : prev.message || '';

      livePerProvider[st.resultKey] = {
        ...prev,
        provider: st.provider,
        providerName: prev.providerName || st.meta?.name || st.provider,
        accountId: st.row.id,
        accountName: st.row.name || '',
        track: 'B_cross_disk',
        status: nextStatus,
        progress: nextPct,
        completedFiles: nextCompleted,
        totalFiles: filesToBridge.length,
        uploadedBytes: patch.uploadedBytes !== undefined ? patch.uploadedBytes : curUploaded,
        totalBytes: totalSizeBytes,
        speedBps: patch.speedBps !== undefined ? patch.speedBps : nextStatus === 'running' ? computedSpeed : 0,
        currentFile: patch.currentFile !== undefined ? patch.currentFile : prev.currentFile || '',
        transferMode: nextTransferMode,
        localDiskPeakBytes: Math.max(Number(prev.localDiskPeakBytes || 0), Number(st.localDiskPeakBytes || 0)),
        message: nextMsg,
        ...patch,
      };

      report(
        {
          progress: computeOverallCrossProgress(),
          stage: stageOverride || (useStagedDiskParallel ? 'staged_uploading' : `bridge_uploading_${st.provider}`),
          speedBps: computeAggregateUploadSpeed(),
          currentProvider: st.provider,
          currentFile: livePerProvider[st.resultKey].currentFile,
          fileIndex: nextCompleted,
          fileTotal: filesToBridge.length,
          _throttled: !force,
        },
        { force }
      );
    };

    const customBaseSegs = String(targetBaseDir || '')
      .split(/[\\/]+/)
      .map((s) => sanitizeFileName(s, ''))
      .filter(Boolean);

    const nowYm = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
    const fallbackJobSlug = sanitizeFileName(archiveBaseName || jobId || 'pub_item', 'pub_item');

    // B3. 为每个目标盘准备基准目录（P0-2 + P1-5：对外发布统一落 /HeyangPan_Published/<YYYY-MM>/<slug>/，迅雷右豹号落 /<4字右豹目录>/<slug>/）
    const initTargetRoot = async (st) => {
      let baseSegs;
      if (customBaseSegs.length > 0) {
        baseSegs = customBaseSegs;
      } else if (st.provider === 'google_drive') {
        baseSegs = ['HeyangPan_ColdBackup'];
      } else if (st.provider === 'xunlei' && st.xunleiKeywordDir) {
        baseSegs = useDedicatedRootDir ? [st.xunleiKeywordDir] : [st.xunleiKeywordDir, fallbackJobSlug];
      } else {
        baseSegs = useDedicatedRootDir
          ? [PUBLISHED_CLOUD_ROOT, nowYm]
          : [PUBLISHED_CLOUD_ROOT, nowYm, fallbackJobSlug];
      }

      let curDirId = st.rootDirId;
      let curDirPath = st.provider === 'google_drive' ? '' : '/';
      for (const seg of baseSegs) {
        const baseRes = await ensureProviderChildDir(st.client, st.provider, {
          parentId: curDirId,
          parentPath: curDirPath,
          dirName: seg,
        });
        if (!baseRes.ok) {
          st.failed = true;
          st.failCode = baseRes.code || 'TARGET_DIR_FAILED';
          st.failMessage = baseRes.message || `创建目标目录 ${seg} 失败`;
          return;
        }
        curDirId = baseRes.dirId ?? curDirId;
        curDirPath = baseRes.dirPath || (curDirPath === '/' || !curDirPath ? `${curDirPath}${seg}` : `${curDirPath}/${seg}`);
      }
      st.rootDirId = curDirId;
      st.rootDirPath = curDirPath;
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
        let pending = st.dirPromises.get(nextKey);
        if (!pending) {
          const pId = curDirId;
          const pPath = curDirPath;
          pending = ensureProviderChildDir(st.client, st.provider, {
            parentId: pId,
            parentPath: pPath,
            dirName: seg,
          }).then((created) => {
            if (created?.ok) {
              const resolved = {
                dirId: created.dirId ?? pId,
                dirPath: created.dirPath || `${pPath}/${seg}`,
              };
              st.dirCache.set(nextKey, resolved);
              return { ok: true, ...resolved };
            }
            st.dirPromises.delete(nextKey);
            return created;
          });
          st.dirPromises.set(nextKey, pending);
        }
        const created = await pending;
        if (!created?.ok) return created;
        curDirId = created.dirId;
        curDirPath = created.dirPath;
        curKey = nextKey;
      }
      return { ok: true, dirId: curDirId, dirPath: curDirPath };
    };

    const getTargetExistingFiles = (st, relDirKey, targetDir) => {
      if (st.existingDirPromises.has(relDirKey)) {
        return st.existingDirPromises.get(relDirKey);
      }
      const p = listTargetDirExistingMap(st.client, st.provider, {
        dirId: targetDir.dirId,
        dirPath: targetDir.dirPath,
      }).catch(() => new Map());
      st.existingDirPromises.set(relDirKey, p);
      return p;
    };

    const buildFidParam = (f) => {
      if (srcProvider === 'baidu') {
        return { fs_id: f.fs_id, fid: f.fid, path: f.path, file_name: f.file_name, size: f.size };
      }
      if (srcProvider === 'google_drive') {
        return { fid: f.fid, id: f.id || f.fid, path: f.path || f.relPath, file_name: f.file_name, size: f.size };
      }
      return f.fid;
    };

    await Promise.all(targetStates.map((st) => initTargetRoot(st)));

    let completedFileCount = 0;

    const pullSourceWithCandidates = async ({ dlInfo, fidParam, mode = 'ram', localPath = '', onProgressCb = null }) => {
      let activeDl = dlInfo;
      let pullRes = null;
      let activeUrl = '';
      let activeHeaders = {};

      const runOnce = async (url, headers) => {
        if (mode === 'hash_only') {
          return streamComputeSourceHashes({
            url,
            headers,
            httpClient: srcClient.httpClient,
            blockSize: 4 * 1024 * 1024,
            provider: srcProvider,
            onProgress: onProgressCb,
          });
        }
        return singlePullSourceWithHashes({
          url,
          headers,
          httpClient: srcClient.httpClient,
          blockSize: 4 * 1024 * 1024,
          provider: srcProvider,
          maxRamBytes: SINGLE_PULL_RAM_MAX_BYTES,
          localPath: mode === 'disk' ? localPath : '',
          onProgress: onProgressCb,
        });
      };

      const streamCandidates = [
        { url: activeDl.download_url, headers: activeDl.headers || {} },
        ...(Array.isArray(activeDl.fallback_urls)
          ? activeDl.fallback_urls.map((fb) => ({ url: fb.url, headers: fb.headers || activeDl.headers || {} }))
          : []),
      ];

      for (let ci = 0; ci < streamCandidates.length; ci++) {
        const cand = streamCandidates[ci];
        pullRes = await runOnce(cand.url, cand.headers);
        if (pullRes?.ok) {
          activeUrl = cand.url;
          activeHeaders = {
            ...cand.headers,
            ...(pullRes.resolvedCookie ? { Cookie: pullRes.resolvedCookie } : {}),
          };
          break;
        }
        if (pullRes?.code === 'RAM_LIMIT_EXCEEDED') break;
        if (![401, 403, 410, 412].includes(Number(pullRes?.http_status || 0))) break;
      }

      if (!pullRes?.ok && pullRes?.code !== 'RAM_LIMIT_EXCEEDED' && [401, 403, 412].includes(Number(pullRes?.http_status || 0))) {
        const freshDl = await srcClient.getDownloadUrl(fidParam, { retryAttempt: 1, refreshSession: true }).catch(() => null);
        if (freshDl?.ok && freshDl.download_url) {
          const retryRes = await runOnce(freshDl.download_url, freshDl.headers || {});
          pullRes = retryRes;
          if (retryRes?.ok) {
            activeDl = freshDl;
            activeUrl = freshDl.download_url;
            activeHeaders = {
              ...(freshDl.headers || {}),
              ...(retryRes.resolvedCookie ? { Cookie: retryRes.resolvedCookie } : {}),
            };
          }
        }
      }

      return { dlInfo: activeDl, pullRes, activeUrl, activeHeaders };
    };

    // 统一单目标盘收尾器
    const finalizeSingleTarget = async (st) => {
      const tp = st.provider;
      const out = {
        link: null,
        trackResult: null,
        error: null,
        attached: [],
        warnings: [],
        googleBackup: null,
      };
      if (st.failed || st.uploadedItems.length === 0) {
        const msg = st.failMessage || `同步到 ${st.meta?.name || tp} 失败`;
        const code = st.failCode || 'TARGET_UPLOAD_FAILED';
        out.error = { track: 'B_cross_disk', provider: tp, resultKey: st.resultKey, accountId: st.row.id, code, message: msg };
        out.trackResult = { track: 'B_cross_disk', provider: tp, resultKey: st.resultKey, accountId: st.row.id, accountName: st.row.name || '', ok: false, code, message: msg };
        updateTargetLiveProgress(
          st,
          { ok: false, status: 'failed', progress: 100, speedBps: 0, code, message: msg },
          { force: true, stageOverride: `bridge_target_failed_${tp}` }
        );
        return out;
      }

      const targetTransferMode = st.hadStagedDiskParallel
        ? 'staged_disk_parallel'
        : st.hadRollingCache
          ? 'rolling_file_cache'
          : st.hadZeroDiskStream
            ? 'zero_disk_stream'
            : 'zero_disk_instant';
      const targetPeakBytes =
        st.hadStagedDiskParallel || st.hadRollingCache ? Number(st.localDiskPeakBytes || 0) : 0;

      let targetAttached = [];
      let bkRes = null;
      let geiliDirId = '';
      let geiliDirFsId = '';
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
        if (targetAttached.length > 0) out.attached.push(...targetAttached);
        if (Array.isArray(bkRes.warnings) && bkRes.warnings.length > 0) {
          out.warnings.push(...bkRes.warnings);
        }
      }

      // 利器 ④：给梨加速器右豹 PC 口令空目录一键夹带
      if (
        this.brandKit &&
        createShareLinks &&
        !privateOnly &&
        tp !== 'google_drive' &&
        typeof this.brandKit.ensureGeiliTokenDirInRemote === 'function'
      ) {
        const geiliRes = await this.brandKit.ensureGeiliTokenDirInRemote({
          client: st.client,
          provider: tp,
          dirId: st.shareRootDirId || st.rootDirId,
          dirPath: st.shareRootDirPath || st.rootDirPath,
          override: attachGeiliTokenDir,
          customDirName: geiliTokenDirName,
          privateOnly,
        });
        if (geiliRes?.created && geiliRes.dirId) {
          geiliDirId = String(geiliRes.dirId);
          geiliDirFsId = geiliRes.fsId || geiliRes.dirId;
          const geiliMeta = {
            kind: 'geili_token_dir',
            displayName: geiliRes.dirName,
            fileName: geiliRes.dirName,
            fid: geiliDirId,
            remotePath: geiliRes.dirPath,
            provider: tp,
            track: 'B_cross_disk',
            mode: 'remote_dir',
          };
          targetAttached.push(geiliMeta);
          out.attached.push(geiliMeta);
        } else if (geiliRes?.warning) {
          out.warnings.push(geiliRes.warning);
        }
      }

      if (tp === 'google_drive') {
        const gdPath =
          st.uploadedItems.length === 1
            ? String(st.uploadedItems[0].remotePath || '')
            : String(st.shareRootDirPath || st.rootDirPath || '');
        out.googleBackup = { status: 'backed_up', path: gdPath };
        out.trackResult = {
          track: 'B_cross_disk',
          provider: 'google_drive',
          resultKey: st.resultKey,
          ok: true,
          coldBackup: true,
          privateSync: !createShareLinks,
          transferMode: targetTransferMode,
          localDiskPeakBytes: targetPeakBytes,
          preserveStructure: true,
          fileCount: st.uploadedItems.length,
          skippedExistingCount: st.skippedExistingCount || 0,
          remotePath: gdPath,
          accountId: st.row.id,
          accountName: st.row.name || '',
          brandKitAttached: targetAttached,
        };
        updateTargetLiveProgress(
          st,
          {
            ok: true,
            status: !createShareLinks ? 'synced_private' : 'succeeded',
            privateSync: !createShareLinks,
            progress: 100,
            completedFiles: filesToBridge.length,
            uploadedBytes: totalSizeBytes,
            speedBps: 0,
            transferMode: targetTransferMode,
            localDiskPeakBytes: targetPeakBytes,
            remotePath: gdPath,
            accountId: st.row.id,
            code: 'OK',
            message: !createShareLinks ? 'Google Drive 私密同步完成' : 'Google Drive 冷备完成',
          },
          { force: true, stageOverride: 'bridge_target_done_google_drive' }
        );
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
        return out;
      }

      // 纯私有跨盘搬家/冷备模式：绝不创建任何公开分享链！
      if (!createShareLinks) {
        const savedRemoteDir = st.shareRootDirPath || st.rootDirPath || st.uploadedItems[0]?.remotePath || '';
        out.trackResult = {
          track: 'B_cross_disk',
          provider: tp,
          resultKey: st.resultKey,
          ok: true,
          privateSync: true,
          status: 'synced_private',
          transferMode: targetTransferMode,
          localDiskPeakBytes: targetPeakBytes,
          preserveStructure: true,
          fileCount: st.uploadedItems.length,
          skippedExistingCount: st.skippedExistingCount || 0,
          shareUrl: '',
          passcode: '',
          accountId: st.row.id,
          accountName: st.row.name || '',
          remoteDir: savedRemoteDir,
          remotePath: savedRemoteDir,
          remotePaths: st.uploadedItems.map((it) => it.remotePath),
          brandKitAttached: targetAttached,
        };
        updateTargetLiveProgress(
          st,
          {
            ok: true,
            status: 'synced_private',
            privateSync: true,
            progress: 100,
            completedFiles: filesToBridge.length,
            uploadedBytes: totalSizeBytes,
            speedBps: 0,
            transferMode: targetTransferMode,
            localDiskPeakBytes: targetPeakBytes,
            remotePath: savedRemoteDir,
            accountId: st.row.id,
            code: 'OK',
            message: `私密同步 · ${filesToBridge.length}/${filesToBridge.length}`,
          },
          { force: true, stageOverride: `bridge_target_done_${tp}` }
        );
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
          label: `跨盘私密同步完成 · ${st.meta?.name || tp}`,
        });
        return out;
      }

      // 组装待分享目标 ID：文件夹或合集且拥有顶层专属目录 ID 时，直接整目录一键分享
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
        if (geiliDirId) {
          shareFids = [geiliDirId, ...shareFids];
          shareFsIds = [geiliDirFsId || geiliDirId, ...shareFsIds];
        }
      }

      let share = null;
      let savedNoShareReason = null;
      const cleanPwd = String(passcode || '').trim().slice(0, 8);
      if (st.meta?.capabilities?.includes('share_link') && shareFids.length > 0 && typeof st.client.createShareLink === 'function') {
        const shareRes = await st.client.createShareLink({
          fids: shareFids,
          fsIds: shareFsIds,
          fileIds: shareFids,
          title: resolvedTitle || st.uploadedItems[0].fileName || archiveBaseName,
          ...(cleanPwd ? { passcode: cleanPwd, pwd: cleanPwd } : {}),
          isDir: Boolean(useDedicatedRootDir && st.shareRootDirId),
        });
        const resolvedShareUrl = String(shareRes?.share_url || shareRes?.shareUrl || shareRes?.url || '').trim();
        if (shareRes?.ok && resolvedShareUrl) {
          share = {
            shareUrl: resolvedShareUrl,
            passcode: String(shareRes.passcode || cleanPwd || ''),
            clipboardToken: String(shareRes.clipboard_token || '').trim(),
          };
        } else {
          const classified = classifySavedNoShareError(shareRes, st.meta?.name || tp);
          if (classified) {
            if (classified.code === 'ALIYUN_SHARE_DAILY_LIMIT' && typeof this.pool?.tripCircuit === 'function') {
              this.pool.tripCircuit(st.row.id, {
                reason: classified.message || '阿里云盘触发每日公开分享建链上限，已自动冷却切换备用号',
                cooldownMinutes: 360,
              });
            }
            savedNoShareReason = classified;
          } else {
            const msg = shareRes?.message || `${st.meta?.name || tp} 上传成功但未能创建公开分享链`;
            const code = shareRes?.code || 'TARGET_SHARE_MISSING';
            out.error = { track: 'B_cross_disk', provider: tp, resultKey: st.resultKey, accountId: st.row.id, code, message: msg };
            out.trackResult = { track: 'B_cross_disk', provider: tp, resultKey: st.resultKey, accountId: st.row.id, accountName: st.row.name || '', ok: false, code, message: msg };
            updateTargetLiveProgress(
              st,
              { ok: false, status: 'failed', progress: 100, speedBps: 0, code, message: msg },
              { force: true, stageOverride: `bridge_target_failed_${tp}` }
            );
            return out;
          }
        }
      }

      if (savedNoShareReason) {
        const savedRemoteDir = st.shareRootDirPath || st.rootDirPath || st.uploadedItems[0]?.remotePath || '';
        const isDailyLimit = savedNoShareReason.code === 'ALIYUN_SHARE_DAILY_LIMIT';
        out.link = {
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
        };
        out.trackResult = {
          track: 'B_cross_disk',
          provider: tp,
          resultKey: st.resultKey,
          ok: true,
          savedNoShare: true,
          needRealName: Boolean(savedNoShareReason.needRealName),
          status: 'saved_no_share',
          transferMode: targetTransferMode,
          localDiskPeakBytes: targetPeakBytes,
          preserveStructure: true,
          fileCount: st.uploadedItems.length,
          skippedExistingCount: st.skippedExistingCount || 0,
          shareUrl: '',
          passcode: '',
          accountId: st.row.id,
          accountName: st.row.name || '',
          remoteDir: savedRemoteDir,
          remotePath: savedRemoteDir,
          remotePaths: st.uploadedItems.map((it) => it.remotePath),
          code: savedNoShareReason.code,
          message: isDailyLimit ? savedNoShareReason.message : (savedNoShareReason.shortLabel || '已存盘（待实名建链）'),
          brandKitAttached: targetAttached,
        };
        updateTargetLiveProgress(
          st,
          {
            ok: true,
            status: 'saved_no_share',
            savedNoShare: true,
            needRealName: Boolean(savedNoShareReason.needRealName),
            progress: 100,
            completedFiles: filesToBridge.length,
            uploadedBytes: totalSizeBytes,
            speedBps: 0,
            transferMode: targetTransferMode,
            localDiskPeakBytes: targetPeakBytes,
            remotePath: savedRemoteDir,
            accountId: st.row.id,
            code: savedNoShareReason.code,
            message: savedNoShareReason.shortLabel || savedNoShareReason.message,
          },
          { force: true, stageOverride: `bridge_target_done_${tp}` }
        );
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
          label: `跨盘已存盘 · ${st.meta?.name || tp}（${isDailyLimit ? '今日建链达上限' : savedNoShareReason.needRealName ? '待实名建链' : '禁分享后缀'}）`,
        });
        return out;
      }

      if (!share?.shareUrl) {
        const msg = `${st.meta?.name || tp} 上传成功但未能创建公开分享链`;
        out.error = { track: 'B_cross_disk', provider: tp, resultKey: st.resultKey, accountId: st.row.id, code: 'TARGET_SHARE_MISSING', message: msg };
        out.trackResult = { track: 'B_cross_disk', provider: tp, resultKey: st.resultKey, accountId: st.row.id, accountName: st.row.name || '', ok: false, code: 'TARGET_SHARE_MISSING', message: msg };
        updateTargetLiveProgress(
          st,
          { ok: false, status: 'failed', progress: 100, speedBps: 0, code: 'TARGET_SHARE_MISSING', message: msg },
          { force: true, stageOverride: `bridge_target_failed_${tp}` }
        );
        return out;
      }

      out.link = {
        provider: tp,
        shareUrl: share.shareUrl,
        passcode: share.passcode || '',
        clipboardToken: share.clipboardToken || '',
        accountId: st.row.id || '',
        remotePath: st.shareRootDirPath || st.rootDirPath || '',
        status: 'alive',
        alive: true,
      };
      out.trackResult = {
        track: 'B_cross_disk',
        provider: tp,
        resultKey: st.resultKey,
        ok: true,
        transferMode: targetTransferMode,
        localDiskPeakBytes: targetPeakBytes,
        preserveStructure: true,
        fileCount: st.uploadedItems.length,
        skippedExistingCount: st.skippedExistingCount || 0,
        shareUrl: share.shareUrl,
        passcode: share.passcode || '',
        clipboardToken: share.clipboardToken || '',
        xunleiKeywordDirVerified: tp === 'xunlei' ? Boolean(st.xunleiKeywordDir) : false,
        accountId: st.row.id,
        accountName: st.row.name || '',
        remoteDir: st.shareRootDirPath || st.rootDirPath,
        remotePath: st.shareRootDirPath || st.rootDirPath,
        remotePaths: st.uploadedItems.map((it) => it.remotePath),
        brandKitAttached: targetAttached,
      };
      updateTargetLiveProgress(
        st,
        {
          ok: true,
          status: 'succeeded',
          progress: 100,
          completedFiles: filesToBridge.length,
          uploadedBytes: totalSizeBytes,
          speedBps: 0,
          transferMode: targetTransferMode,
          localDiskPeakBytes: targetPeakBytes,
          shareUrl: share.shareUrl,
          passcode: share.passcode || '',
          accountId: st.row.id,
          remotePath: st.shareRootDirPath || st.rootDirPath,
          code: 'OK',
          message: `成功 · ${filesToBridge.length}/${filesToBridge.length}`,
        },
        { force: true, stageOverride: `bridge_target_done_${tp}` }
      );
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
      return out;
    };

    let finalizedList = [];

    if (useStagedDiskParallel) {
      // ==================== 模式 1：staged_disk_parallel（整包 3 路高速暂存 + 独立多盘全速并发队列） ====================
      const preparedFiles = filesToBridge.map((f, fi) => {
        const relParts = String(f.relPath || f.relativePath || f.file_name || `file_${fi + 1}`)
          .split(/[\\/]+/)
          .map((seg, idx, arr) => sanitizeFileName(seg, idx === arr.length - 1 ? `file_${fi + 1}` : `dir_${idx}`))
          .filter(Boolean);
        const safeFileName = relParts[relParts.length - 1] || sanitizeFileName(f.file_name, `file_${fi + 1}`);
        const relDirParts = relParts.slice(0, -1);
        const relDirKey = relDirParts.join('/');
        const expectedSize = Math.max(0, Number(f.size || 0));
        return {
          fi,
          f,
          relParts,
          safeFileName,
          relDirParts,
          relDirKey,
          mimeType: guessMimeType(safeFileName),
          expectedSize,
          fidParam: buildFidParam(f),
          localPath: path.join(localJobDir, ...relParts),
        };
      });

      const uniqueRelDirs = new Map();
      for (const item of preparedFiles) {
        if (!uniqueRelDirs.has(item.relDirKey)) uniqueRelDirs.set(item.relDirKey, item.relDirParts);
      }

      const targetDirMaps = new Map();
      const preSkippedByState = new Map();
      await Promise.all(
        targetStates.map(async (st) => {
          targetDirMaps.set(st, new Map());
          preSkippedByState.set(st, new Map());
          if (st.failed) return;
          for (const [relDirKey, relDirParts] of uniqueRelDirs.entries()) {
            if (st.failed) break;
            const targetDir = await ensureTargetRelDir(st, relDirParts);
            if (!targetDir?.ok) {
              st.failed = true;
              st.failCode = targetDir?.code || 'TARGET_SUBDIR_FAILED';
              st.failMessage = targetDir?.message || '创建目标子目录失败';
              updateTargetLiveProgress(
                st,
                { ok: false, status: 'failed', progress: 100, code: st.failCode, message: st.failMessage },
                { force: true }
              );
              break;
            }
            targetDirMaps.get(st).set(relDirKey, targetDir);
            const existingMap = await getTargetExistingFiles(st, relDirKey, targetDir);
            for (const item of preparedFiles) {
              if (item.relDirKey !== relDirKey || item.expectedSize <= 0) continue;
              const existing = existingMap.get(item.safeFileName);
              if (existing && Number(existing.size || 0) === item.expectedSize) {
                preSkippedByState.get(st).set(item.fi, existing);
              }
            }
          }
        })
      );

      const aliveStatesAfterPreflight = targetStates.filter((s) => !s.failed);
      const filesNeedingDownload = preparedFiles.filter((item) =>
        aliveStatesAfterPreflight.some((st) => !preSkippedByState.get(st)?.has(item.fi))
      );

      const stagedFileMeta = new Map();
      let stagedDiskBytes = 0;
      const downloadTotalBytes = filesNeedingDownload.reduce((s, it) => s + it.expectedSize, 0);
      let doneDlFiles = 0;
      let doneDlBytes = 0;
      const inFlightDlBytes = new Map();
      const dlStartedAt = Date.now();
      let lastDlReportAt = 0;

      const reportStagedDownload = (currentFileName = '', { force = false } = {}) => {
        const now = Date.now();
        if (!force && now - lastDlReportAt < 100) return;
        lastDlReportAt = now;
        const activeBytes = [...inFlightDlBytes.values()].reduce((a, b) => a + Number(b || 0), 0);
        const downloadedBytes = Math.min(downloadTotalBytes || Number.MAX_SAFE_INTEGER, doneDlBytes + activeBytes);
        const elapsed = Math.max(0.05, (now - dlStartedAt) / 1000);
        const speedBps = Math.round(downloadedBytes / elapsed);
        const percent =
          filesNeedingDownload.length === 0
            ? 100
            : downloadTotalBytes > 0
              ? Math.min(100, Math.round((downloadedBytes / downloadTotalBytes) * 100))
              : Math.min(100, Math.round((doneDlFiles / filesNeedingDownload.length) * 100));
        latestDownloadProgress = {
          completedFiles: doneDlFiles,
          totalFiles: filesNeedingDownload.length,
          downloadedBytes,
          totalBytes: downloadTotalBytes,
          percent,
          speedBps,
          currentFile: currentFileName,
        };
        syncState({ latestDownloadProgress });
        const overallPct = Math.min(58, 28 + Math.round(percent * 0.3));
        report(
          {
            progress: overallPct,
            stage: 'staged_downloading',
            speedBps,
            transferMode: 'staged_disk_parallel',
            downloadProgress: { ...latestDownloadProgress },
            currentFile: currentFileName,
            fileIndex: doneDlFiles,
            fileTotal: filesNeedingDownload.length,
          },
          { force }
        );
      };

      if (filesNeedingDownload.length > 0 && aliveStatesAfterPreflight.length > 0) {
        fs.mkdirSync(localJobDir, { recursive: true });
        reportStagedDownload(filesNeedingDownload[0].safeFileName, { force: true });

        const downloadOneStagedFile = async (item) => {
          if (isCancelled()) throw Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });
          fs.mkdirSync(path.dirname(item.localPath), { recursive: true });

          const onDlProg = (p) => {
            const dlBytes = Math.max(0, Number(p?.downloadedBytes ?? p?.hashedBytes ?? 0));
            inFlightDlBytes.set(item.fi, dlBytes);
            reportStagedDownload(item.safeFileName, { force: false });
            const speedBps = Number(p?.speedBps || latestDownloadProgress?.speedBps || 0);
            this._emitPulse({
              type: 'bridge_downloading',
              fromProvider: srcProvider,
              toProvider: aliveStatesAfterPreflight[0].provider,
              provider: srcProvider,
              providers: [srcProvider, ...aliveStatesAfterPreflight.map((s) => s.provider)],
              stage: 3,
              transferMode: 'staged_disk_parallel',
              localDiskPeakBytes: Math.max(localDiskPeakBytes, stagedDiskBytes + dlBytes),
              speedBps,
              bytesPerSec: speedBps,
              progress: Math.min(58, 28 + Math.round((latestDownloadProgress?.percent || 0) * 0.3)),
              label: `整包高速暂存拉取 · ${srcMeta.name} (${doneDlFiles}/${filesNeedingDownload.length})`,
            });
          };

          let meta = null;
          if (typeof srcClient.getDownloadUrl === 'function') {
            let dlInfo = null;
            try {
              dlInfo = await srcClient.getDownloadUrl(item.fidParam);
            } catch (err) {
              dlInfo = { ok: false, code: 'SOURCE_STREAM_FAILED', message: sanitizeDiagnosticMessage(err?.message || err) };
            }
            if (dlInfo?.ok && dlInfo.download_url) {
              const pulled = await pullSourceWithCandidates({
                dlInfo,
                fidParam: item.fidParam,
                mode: 'disk',
                localPath: item.localPath,
                onProgressCb: onDlProg,
              });
              if (pulled.pullRes?.ok) {
                meta = {
                  localPath: item.localPath,
                  size: Number(pulled.pullRes.size || item.expectedSize || 0),
                  md5: pulled.pullRes.md5,
                  sha1: pulled.pullRes.sha1,
                  sha256: pulled.pullRes.sha256,
                  blockMd5List: pulled.pullRes.blockMd5List,
                };
              } else if (typeof srcClient.downloadFileToLocal !== 'function') {
                throw Object.assign(
                  new Error(pulled.pullRes?.message || `从 ${srcMeta.name} 拉取 ${item.safeFileName} 失败`),
                  { code: pulled.pullRes?.code || 'SOURCE_DOWNLOAD_FAILED' }
                );
              }
            } else if (typeof srcClient.downloadFileToLocal !== 'function') {
              throw Object.assign(
                new Error(dlInfo?.message || `获取 ${srcMeta.name} 下载直链失败`),
                { code: dlInfo?.code || 'SOURCE_STREAM_FAILED' }
              );
            }
          }

          // 兜底（含 Google Drive rclone DIRECT_URL_UNSUPPORTED）：调用 downloadFileToLocal 并单遍补算哈希
          if (!meta) {
            if (typeof srcClient.downloadFileToLocal !== 'function') {
              throw Object.assign(new Error(`源盘 ${srcMeta.name} 缺少文件下载能力`), { code: 'SOURCE_DOWNLOAD_UNSUPPORTED' });
            }
            const dlRes = await srcClient.downloadFileToLocal(item.fidParam, item.localPath, onDlProg);
            if (!dlRes?.ok) {
              throw Object.assign(new Error(dlRes?.message || `从 ${srcMeta.name} 下载 ${item.safeFileName} 失败`), {
                code: dlRes?.code || 'SOURCE_DOWNLOAD_FAILED',
              });
            }
            const hashes = await computeLocalFileFullHashes(item.localPath);
            meta = {
              localPath: item.localPath,
              size: Number(hashes.size || dlRes.size || item.expectedSize || 0),
              md5: hashes.md5,
              sha1: hashes.sha1,
              sha256: hashes.sha256,
              blockMd5List: hashes.blockMd5List,
            };
          }

          inFlightDlBytes.delete(item.fi);
          doneDlFiles += 1;
          doneDlBytes += meta.size;
          stagedDiskBytes += meta.size;
          localDiskPeakBytes = Math.max(localDiskPeakBytes, stagedDiskBytes);
          syncState({ localDiskPeakBytes });
          stagedFileMeta.set(item.fi, meta);
          reportStagedDownload(item.safeFileName, { force: true });
        };

        let nextDlIdx = 0;
        let dlErr = null;
        const dlWorker = async () => {
          while (!dlErr) {
            if (isCancelled()) {
              dlErr = Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });
              return;
            }
            const idx = nextDlIdx++;
            if (idx >= filesNeedingDownload.length) return;
            try {
              await downloadOneStagedFile(filesNeedingDownload[idx]);
            } catch (err) {
              if (!dlErr) dlErr = err;
              return;
            }
          }
        };
        const workerCount = Math.min(STAGED_DOWNLOAD_CONCURRENCY, filesNeedingDownload.length);
        await Promise.all(Array.from({ length: workerCount }, () => dlWorker()));
        if (dlErr) throw dlErr;
      } else {
        reportStagedDownload('', { force: true });
      }

      const runStagedTargetPipeline = async (st) => {
        if (st.failed) {
          return finalizeSingleTarget(st);
        }
        st.startedAt = Date.now();
        st.hadStagedDiskParallel = true;
        st.localDiskPeakBytes = stagedDiskBytes;

        const skippedMap = preSkippedByState.get(st) || new Map();
        const dirMap = targetDirMaps.get(st) || new Map();
        const pendingForTarget = [];

        for (const item of preparedFiles) {
          const targetDir = dirMap.get(item.relDirKey) || { dirId: st.rootDirId, dirPath: st.rootDirPath };
          const existing = skippedMap.get(item.fi);
          if (existing) {
            st.hadRapidUpload = true;
            st.skippedExistingCount += 1;
            st.completedFiles += 1;
            st.uploadedBytes += item.expectedSize;
            st.uploadedItems.push({
              fid: existing.fid,
              fsId: existing.fsId ?? existing.fid,
              remotePath: existing.remotePath || `${targetDir.dirPath}/${item.safeFileName}`,
              fileName: item.safeFileName,
              size: item.expectedSize,
              rapidUpload: true,
              skippedExisting: true,
              transferMode: 'staged_disk_parallel',
            });
          } else {
            pendingForTarget.push({ item, targetDir });
          }
        }

        updateTargetLiveProgress(
          st,
          {
            status: 'running',
            transferMode: 'staged_disk_parallel',
            currentFile: pendingForTarget[0]?.item?.safeFileName || preparedFiles[0]?.safeFileName || '',
            message:
              pendingForTarget.length === 0
                ? `已存在秒跳过 ${st.completedFiles}/${filesToBridge.length}${createShareLinks ? '，正在建链...' : ''}`
                : `上传中 ${st.completedFiles}/${filesToBridge.length} (${totalSizeBytes > 0 ? Math.min(99, Math.round((st.uploadedBytes / totalSizeBytes) * 100)) : 0}%)`,
          },
          { force: true, stageOverride: 'staged_uploading' }
        );

        const uploadOneToStagedTarget = async ({ item, targetDir }) => {
          if (st.failed) return;
          if (isCancelled()) throw Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });
          const meta = stagedFileMeta.get(item.fi);
          if (!meta || !fs.existsSync(meta.localPath)) {
            st.failed = true;
            st.failCode = 'STAGED_FILE_MISSING';
            st.failMessage = `本地暂存文件缺失：${item.safeFileName}`;
            updateTargetLiveProgress(st, { ok: false, status: 'failed', code: st.failCode, message: st.failMessage }, { force: true });
            return;
          }

          const onTargetFileProgress = (p) => {
            const upBytes = Math.max(0, Number(p?.uploadedBytes ?? (p?.percent ? Math.round((p.percent / 100) * meta.size) : 0)));
            st.inFlightBytes.set(item.fi, Math.min(meta.size, upBytes));
            updateTargetLiveProgress(
              st,
              {
                status: 'running',
                currentFile: item.safeFileName,
                transferMode: 'staged_disk_parallel',
              },
              { force: false, stageOverride: 'staged_uploading' }
            );
            const lp = livePerProvider[st.resultKey];
            this._emitPulse({
              type: 'bridge_uploading',
              fromProvider: srcProvider,
              toProvider: st.provider,
              provider: st.provider,
              providers: [srcProvider, st.provider],
              stage: 4,
              transferMode: 'staged_disk_parallel',
              localDiskPeakBytes: stagedDiskBytes,
              speedBps: lp?.speedBps || 0,
              bytesPerSec: lp?.speedBps || 0,
              progress: lp?.progress || 0,
              label: `独立多盘全速直传 · ${st.meta?.name || st.provider} (${st.completedFiles}/${filesToBridge.length})`,
            });
          };

          let upRes = null;
          const preferStreamWithPrecomputedHash =
            typeof st.client.uploadFromStreamSource === 'function' &&
            (typeof st.client.supportsZeroDiskStream !== 'function' || st.client.supportsZeroDiskStream());

          if (preferStreamWithPrecomputedHash) {
            const localReadChunk = async (offset, len) => {
              const s = Math.max(0, Number(offset || 0));
              const l = Math.max(0, Number(len || 0));
              return l > 0 ? readFileSlice(meta.localPath, s, l) : Buffer.alloc(0);
            };
            upRes = await uploadStreamToTargetDir(st.client, st.provider, {
              fileName: item.safeFileName,
              size: meta.size,
              md5: meta.md5,
              sha1: meta.sha1,
              sha256: meta.sha256,
              blockMd5List: meta.blockMd5List,
              mimeType: item.mimeType,
              dirId: targetDir.dirId,
              dirPath: targetDir.dirPath,
              readChunk: localReadChunk,
              onProgress: onTargetFileProgress,
            });
            if (
              !upRes?.ok &&
              (upRes?.code === 'FALLBACK_ROLLING_CACHE' || upRes?.code === 'STREAM_CHUNK_READ_FAILED') &&
              typeof st.client.uploadLocalFile === 'function'
            ) {
              upRes = await uploadLocalFileToTargetDir(st.client, st.provider, {
                localPath: meta.localPath,
                dirId: targetDir.dirId,
                dirPath: targetDir.dirPath,
                fileName: item.safeFileName,
                onProgress: onTargetFileProgress,
              });
            }
          } else if (typeof st.client.uploadLocalFile === 'function') {
            upRes = await uploadLocalFileToTargetDir(st.client, st.provider, {
              localPath: meta.localPath,
              dirId: targetDir.dirId,
              dirPath: targetDir.dirPath,
              fileName: item.safeFileName,
              onProgress: onTargetFileProgress,
            });
          } else {
            upRes = { ok: false, code: 'CAPABILITY_UNSUPPORTED', message: `${st.meta?.name || st.provider} 不支持上传接口` };
          }

          st.inFlightBytes.delete(item.fi);

          if (!upRes?.ok || upRes.verified === false) {
            if (!st.failed) {
              st.failed = true;
              st.failCode = upRes?.code || 'TARGET_UPLOAD_FAILED';
              st.failMessage = upRes?.message || `上传到 ${st.meta?.name || st.provider} 失败`;
              updateTargetLiveProgress(
                st,
                { ok: false, status: 'failed', progress: 100, speedBps: 0, code: st.failCode, message: st.failMessage },
                { force: true, stageOverride: `bridge_target_failed_${st.provider}` }
              );
            }
            return;
          }

          const isInstant = Boolean(upRes.rapid_upload || upRes.transferMode === 'zero_disk_instant');
          if (isInstant) st.hadRapidUpload = true;
          const remoteId = String(upRes.fid || upRes.file_id || upRes.fs_id || upRes.id || upRes.remote_path || '').trim();
          st.uploadedItems.push({
            fid: remoteId,
            fsId: upRes.fs_id ?? remoteId,
            remotePath: String(upRes.remote_path || `${targetDir.dirPath}/${item.safeFileName}`),
            fileName: item.safeFileName,
            size: meta.size,
            rapidUpload: isInstant,
            transferMode: 'staged_disk_parallel',
          });
          st.completedFiles += 1;
          st.uploadedBytes += meta.size;
          updateTargetLiveProgress(
            st,
            {
              status: 'running',
              currentFile: item.safeFileName,
              transferMode: 'staged_disk_parallel',
            },
            { force: true, stageOverride: 'staged_uploading' }
          );
        };

        try {
          const targetInFlight = new Set();
          for (const entry of pendingForTarget) {
            if (st.failed) break;
            if (isCancelled()) throw Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });
            const isLarge = entry.item.expectedSize > BRIDGE_PIPELINE_SMALL_FILE_MAX_BYTES;
            if (isLarge && targetInFlight.size > 0) {
              await Promise.all([...targetInFlight]);
              if (st.failed) break;
            }
            while (targetInFlight.size >= STAGED_UPLOAD_SMALL_FILE_CONCURRENCY) {
              await Promise.race([...targetInFlight]);
              if (st.failed) break;
            }
            if (st.failed) break;
            const p = uploadOneToStagedTarget(entry)
              .catch((err) => {
                if (err?.code === 'CANCELLED') throw err;
                if (!st.failed) {
                  st.failed = true;
                  st.failCode = err?.code || 'TARGET_UPLOAD_FAILED';
                  st.failMessage = sanitizeDiagnosticMessage(err?.message || err || `上传到 ${st.meta?.name || st.provider} 异常`);
                  updateTargetLiveProgress(
                    st,
                    { ok: false, status: 'failed', progress: 100, speedBps: 0, code: st.failCode, message: st.failMessage },
                    { force: true }
                  );
                }
              })
              .finally(() => {
                targetInFlight.delete(p);
              });
            targetInFlight.add(p);
            if (isLarge) {
              await p;
            }
          }
          if (targetInFlight.size > 0) {
            await Promise.all([...targetInFlight]);
          }
        } catch (err) {
          if (err?.code === 'CANCELLED') throw err;
          if (!st.failed) {
            st.failed = true;
            st.failCode = err?.code || 'TARGET_UPLOAD_FAILED';
            st.failMessage = sanitizeDiagnosticMessage(err?.message || err || `上传到 ${st.meta?.name || st.provider} 异常`);
          }
        }

        return finalizeSingleTarget(st);
      };

      finalizedList = await Promise.all(targetStates.map((st) => runStagedTargetPipeline(st)));
    } else {
      // ==================== 模式 2：零落盘单拉并发扇出引擎 ====================
      const processSingleFile = async (fi) => {
        if (isCancelled()) {
          throw Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });
        }
        const activeStates = targetStates.filter((s) => !s.failed);
        if (activeStates.length === 0) return;

        const f = filesToBridge[fi];
        const relParts = String(f.relPath || f.relativePath || f.file_name || `file_${fi + 1}`)
          .split(/[\\/]+/)
          .map((seg, idx, arr) => sanitizeFileName(seg, idx === arr.length - 1 ? `file_${fi + 1}` : `dir_${idx}`))
          .filter(Boolean);
        const safeFileName = relParts[relParts.length - 1] || sanitizeFileName(f.file_name, `file_${fi + 1}`);
        const relDirParts = relParts.slice(0, -1);
        const relDirKey = relDirParts.join('/');
        const mimeType = guessMimeType(safeFileName);
        const expectedSize = Math.max(0, Number(f.size || 0));
        const fidParam = buildFidParam(f);

        const fileBasePct = 28 + Math.round((completedFileCount / Math.max(1, filesToBridge.length)) * 62);
        const fileSpanPct = Math.max(2, Math.round(62 / Math.max(1, filesToBridge.length)));

        const targetDirByState = new Map();
        const pendingTargets = [];
        await Promise.all(
          activeStates.map(async (st) => {
            if (st.failed) return;
            if (!st.startedAt) st.startedAt = Date.now();
            const targetDir = await ensureTargetRelDir(st, relDirParts);
            if (!targetDir?.ok) {
              if (!st.failed) {
                st.failed = true;
                st.failCode = targetDir?.code || 'TARGET_SUBDIR_FAILED';
                st.failMessage = targetDir?.message || '创建目标子目录失败';
                updateTargetLiveProgress(st, { ok: false, status: 'failed', progress: 100, code: st.failCode, message: st.failMessage }, { force: true });
              }
              return;
            }
            targetDirByState.set(st, targetDir);

            if (expectedSize > 0) {
              const existingMap = await getTargetExistingFiles(st, relDirKey, targetDir);
              const existing = existingMap.get(safeFileName);
              if (existing && Number(existing.size || 0) === expectedSize) {
                st.hadRapidUpload = true;
                st.skippedExistingCount += 1;
                st.completedFiles += 1;
                st.uploadedBytes += expectedSize;
                st.uploadedItems.push({
                  fid: existing.fid,
                  fsId: existing.fsId ?? existing.fid,
                  remotePath: existing.remotePath || `${targetDir.dirPath}/${safeFileName}`,
                  fileName: safeFileName,
                  size: expectedSize,
                  rapidUpload: true,
                  skippedExisting: true,
                  transferMode: 'zero_disk_instant',
                });
                updateTargetLiveProgress(
                  st,
                  { status: 'running', currentFile: safeFileName, transferMode: 'zero_disk_instant' },
                  { force: true, stageOverride: 'bridge_skipped_existing' }
                );
                return;
              }
            }
            pendingTargets.push(st);
          })
        );

        if (pendingTargets.length === 0) {
          completedFileCount += 1;
          const pct = Math.min(94, 28 + Math.round((completedFileCount / Math.max(1, filesToBridge.length)) * 62));
          report({
            progress: pct,
            stage: 'bridge_skipped_existing',
            speedBps: 0,
            currentFile: safeFileName,
            fileIndex: completedFileCount,
            fileTotal: filesToBridge.length,
          }, { force: true });
          return;
        }

        const zeroDiskTargets = pendingTargets.filter((s) => s.canZeroDisk && !s.failed);
        const rollingTargets = pendingTargets.filter((s) => !s.canZeroDisk && !s.failed);
        const fallbackToRollingTargets = [];
        const fallbackStreamFromLocalTargets = [];
        const singleLocalPath = path.join(localJobDir, ...relParts);
        let localFilePrepared = false;
        let localFileBytes = 0;

        const uploadToZeroDiskTarget = async (st, { effSize, md5, sha1, sha256, blockMd5List, readChunk, transferSourceMode = 'zero_disk_stream', diskPeak = 0 }) => {
          if (st.failed) return;
          if (isCancelled()) throw Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });
          if (!st.startedAt) st.startedAt = Date.now();
          const targetDir = targetDirByState.get(st);
          const upStartedAt = Date.now();
          updateTargetLiveProgress(
            st,
            { status: 'running', currentFile: safeFileName, transferMode: transferSourceMode },
            { force: false, stageOverride: `bridge_zero_disk_upload_${st.provider}` }
          );
          const upRes = await uploadStreamToTargetDir(st.client, st.provider, {
            fileName: safeFileName,
            size: effSize,
            md5,
            sha1,
            sha256,
            blockMd5List,
            mimeType,
            dirId: targetDir.dirId,
            dirPath: targetDir.dirPath,
            readChunk,
            onProgress: (p) => {
              const elapsed = Math.max(0.05, (Date.now() - upStartedAt) / 1000);
              const speedBps = p.uploadedBytes ? Math.round(Number(p.uploadedBytes) / elapsed) : 0;
              const pct = Math.min(94, fileBasePct + Math.round(fileSpanPct * (0.35 + ((p.percent || 0) / 100) * 0.65)));
              const upBytes = Math.max(0, Number(p?.uploadedBytes ?? (p?.percent ? Math.round((p.percent / 100) * effSize) : 0)));
              st.inFlightBytes.set(fi, Math.min(effSize, upBytes));
              updateTargetLiveProgress(
                st,
                { status: 'running', speedBps, currentFile: safeFileName, transferMode: transferSourceMode },
                { force: false, stageOverride: `bridge_zero_disk_upload_${st.provider}` }
              );
              this._emitPulse({
                type: 'bridge_uploading',
                fromProvider: srcProvider,
                toProvider: st.provider,
                provider: st.provider,
                providers: [srcProvider, st.provider],
                stage: 4,
                transferMode: transferSourceMode,
                localDiskPeakBytes: diskPeak,
                speedBps,
                bytesPerSec: speedBps,
                progress: pct,
                label: `并发扇出直传 · ${srcMeta.name} → ${st.meta?.name || st.provider}`,
              });
            },
          });
          st.inFlightBytes.delete(fi);

          if (upRes?.ok) {
            const isInstant = Boolean(upRes.rapid_upload || upRes.transferMode === 'zero_disk_instant');
            if (isInstant) {
              st.hadRapidUpload = true;
            } else if (transferSourceMode === 'rolling_file_cache') {
              st.hadRollingCache = true;
              st.localDiskPeakBytes = Math.max(st.localDiskPeakBytes, diskPeak);
            } else {
              st.hadZeroDiskStream = true;
            }
            const remoteId = String(upRes.fid || upRes.file_id || upRes.fs_id || upRes.id || upRes.remote_path || '').trim();
            st.uploadedItems.push({
              fid: remoteId,
              fsId: upRes.fs_id ?? remoteId,
              remotePath: String(upRes.remote_path || `${targetDir.dirPath}/${safeFileName}`),
              fileName: safeFileName,
              size: effSize,
              rapidUpload: isInstant,
              transferMode: isInstant ? 'zero_disk_instant' : transferSourceMode,
            });
            st.completedFiles += 1;
            st.uploadedBytes += effSize;
            updateTargetLiveProgress(
              st,
              { status: 'running', currentFile: safeFileName, transferMode: isInstant ? 'zero_disk_instant' : transferSourceMode },
              { force: true, stageOverride: `bridge_zero_disk_upload_${st.provider}` }
            );
          } else if (
            (upRes?.code === 'FALLBACK_ROLLING_CACHE' || upRes?.code === 'STREAM_CHUNK_READ_FAILED') &&
            typeof srcClient.downloadFileToLocal === 'function' &&
            typeof st.client.uploadLocalFile === 'function'
          ) {
            fallbackToRollingTargets.push(st);
          } else if (!st.failed) {
            st.failed = true;
            st.failCode = upRes?.code || 'TARGET_UPLOAD_FAILED';
            st.failMessage = upRes?.message || `零落盘直传 ${st.meta?.name || st.provider} 失败`;
            updateTargetLiveProgress(
              st,
              { ok: false, status: 'failed', progress: 100, speedBps: 0, code: st.failCode, message: st.failMessage },
              { force: true, stageOverride: `bridge_target_failed_${st.provider}` }
            );
          }
        };

        const uploadToRollingTarget = async (st, localPathToSend, fileBytes) => {
          if (st.failed) return;
          if (isCancelled()) throw Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });
          if (!st.startedAt) st.startedAt = Date.now();
          const targetDir = targetDirByState.get(st);
          const upStartedAt = Date.now();
          updateTargetLiveProgress(
            st,
            { status: 'running', currentFile: safeFileName, transferMode: 'rolling_file_cache' },
            { force: false, stageOverride: `bridge_uploading_${st.provider}` }
          );
          const upRes = await uploadLocalFileToTargetDir(st.client, st.provider, {
            localPath: localPathToSend,
            dirId: targetDir.dirId,
            dirPath: targetDir.dirPath,
            fileName: safeFileName,
            onProgress: (p) => {
              const elapsed = Math.max(0.05, (Date.now() - upStartedAt) / 1000);
              const speedBps = p.uploadedBytes ? Math.round(Number(p.uploadedBytes) / elapsed) : 0;
              const pct = Math.min(94, fileBasePct + Math.round(fileSpanPct * (0.45 + ((p.percent || 0) / 100) * 0.55)));
              const upBytes = Math.max(0, Number(p?.uploadedBytes ?? (p?.percent ? Math.round((p.percent / 100) * fileBytes) : 0)));
              st.inFlightBytes.set(fi, Math.min(fileBytes, upBytes));
              updateTargetLiveProgress(
                st,
                { status: 'running', speedBps, currentFile: safeFileName, transferMode: 'rolling_file_cache' },
                { force: false, stageOverride: `bridge_uploading_${st.provider}` }
              );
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
                label: `跨盘并发扇出 · ${srcMeta.name} → ${st.meta?.name || st.provider}`,
              });
            },
          });
          st.inFlightBytes.delete(fi);

          if (!upRes?.ok || upRes.verified === false) {
            if (!st.failed) {
              st.failed = true;
              st.failCode = upRes?.code || 'TARGET_UPLOAD_FAILED';
              st.failMessage = upRes?.message || `上传到 ${st.meta?.name || st.provider} 失败`;
              updateTargetLiveProgress(
                st,
                { ok: false, status: 'failed', progress: 100, speedBps: 0, code: st.failCode, message: st.failMessage },
                { force: true, stageOverride: `bridge_target_failed_${st.provider}` }
              );
            }
            return;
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
          st.completedFiles += 1;
          st.uploadedBytes += fileBytes;
          updateTargetLiveProgress(
            st,
            { status: 'running', currentFile: safeFileName, transferMode: 'rolling_file_cache' },
            { force: true, stageOverride: `bridge_uploading_${st.provider}` }
          );
        };

        try {
          // ---------- B4-A. 单次拉取 + 多目标盘并发扇出主通道 ----------
          if (zeroDiskTargets.length > 0) {
            let dlInfo = null;
            try {
              dlInfo = await srcClient.getDownloadUrl(fidParam);
            } catch (err) {
              dlInfo = { ok: false, code: 'SOURCE_STREAM_FAILED', message: sanitizeDiagnosticMessage(err?.message || err) };
            }

            if (!dlInfo?.ok || !dlInfo.download_url) {
              for (const st of zeroDiskTargets) {
                if (typeof srcClient.downloadFileToLocal === 'function' && typeof st.client.uploadLocalFile === 'function') {
                  fallbackToRollingTargets.push(st);
                } else if (typeof srcClient.downloadFileToLocal === 'function' && typeof st.client.uploadFromStreamSource === 'function') {
                  fallbackStreamFromLocalTargets.push(st);
                } else if (!st.failed) {
                  st.failed = true;
                  st.failCode = dlInfo?.code || 'SOURCE_STREAM_FAILED';
                  st.failMessage = dlInfo?.message || `零落盘读取源文件 ${safeFileName} 失败`;
                }
              }
            } else {
              const pullProgressCb = (p) => {
                const speedBps = Number(p.speedBps || 0);
                const pct = Math.min(92, fileBasePct + Math.round(((p.percent || 0) / 100) * fileSpanPct * 0.35));
                report({
                  progress: pct,
                  stage: `bridge_zero_disk_hash_${srcProvider}`,
                  speedBps,
                  currentFile: safeFileName,
                  fileIndex: Math.min(filesToBridge.length, completedFileCount + 1),
                  fileTotal: filesToBridge.length,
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
                  speedBps,
                  bytesPerSec: speedBps,
                  progress: pct,
                  label: `单次流式拉取与哈希 ${srcMeta.name}（0 B 落盘）`,
                });
              };

              let handledZeroDisk = false;

              if (expectedSize <= SINGLE_PULL_RAM_MAX_BYTES) {
                const ramRes = await pullSourceWithCandidates({
                  dlInfo,
                  fidParam,
                  mode: 'ram',
                  onProgressCb: pullProgressCb,
                });
                if (ramRes.pullRes?.ok && ramRes.pullRes.buffer) {
                  handledZeroDisk = true;
                  let fileBuf = ramRes.pullRes.buffer;
                  const effSize = Number(ramRes.pullRes.size || expectedSize || 0);
                  const memReadChunk = async (offset, len) => {
                    const s = Math.max(0, Number(offset || 0));
                    const l = Math.max(0, Number(len || 0));
                    if (l === 0 || !fileBuf) return Buffer.alloc(0);
                    return fileBuf.subarray(s, Math.min(fileBuf.length, s + l));
                  };

                  await Promise.all(
                    zeroDiskTargets.map((st) =>
                      uploadToZeroDiskTarget(st, {
                        effSize,
                        md5: ramRes.pullRes.md5,
                        sha1: ramRes.pullRes.sha1,
                        sha256: ramRes.pullRes.sha256,
                        blockMd5List: ramRes.pullRes.blockMd5List,
                        readChunk: memReadChunk,
                        transferSourceMode: 'zero_disk_stream',
                        diskPeak: 0,
                      })
                    )
                  );

                  const needFromBuf = [...rollingTargets, ...fallbackToRollingTargets].filter((s) => !s.failed);
                  if (needFromBuf.length > 0) {
                    if (effSize > quota.limitBytes) {
                      const msg = `跨盘临时缓存熔断保护触发：单文件 ${safeFileName} 体积 ${formatBytesHuman(effSize)} 超过安全上限 ${formatBytesHuman(quota.limitBytes)}，已中断防止爆盘`;
                      throw Object.assign(new Error(msg), { code: 'BRIDGE_DISK_QUOTA_EXCEEDED', quota, totalSizeBytes });
                    }
                    fs.mkdirSync(path.dirname(singleLocalPath), { recursive: true });
                    fs.writeFileSync(singleLocalPath, fileBuf);
                    localFilePrepared = true;
                    localFileBytes = effSize;
                    localDiskPeakBytes = Math.max(localDiskPeakBytes, effSize);
                    syncState({ localDiskPeakBytes });
                  }
                  fileBuf = null;
                } else if (ramRes.pullRes?.code !== 'RAM_LIMIT_EXCEEDED') {
                  handledZeroDisk = true;
                  for (const st of zeroDiskTargets) {
                    if (typeof srcClient.downloadFileToLocal === 'function' && typeof st.client.uploadLocalFile === 'function') {
                      fallbackToRollingTargets.push(st);
                    } else if (!st.failed) {
                      st.failed = true;
                      st.failCode = ramRes.pullRes?.code || 'SOURCE_STREAM_FAILED';
                      st.failMessage = ramRes.pullRes?.message || `零落盘读取源文件 ${safeFileName} 失败`;
                    }
                  }
                }
              }

              if (!handledZeroDisk && pendingTargets.length >= 2 && expectedSize <= quota.limitBytes) {
                const diskRes = await pullSourceWithCandidates({
                  dlInfo,
                  fidParam,
                  mode: 'disk',
                  localPath: singleLocalPath,
                  onProgressCb: pullProgressCb,
                });
                if (diskRes.pullRes?.ok) {
                  handledZeroDisk = true;
                  localFilePrepared = true;
                  const effSize = Number(diskRes.pullRes.size || expectedSize || 0);
                  localFileBytes = effSize;
                  localDiskPeakBytes = Math.max(localDiskPeakBytes, effSize);
                  syncState({ localDiskPeakBytes });
                  const diskReadChunk = async (offset, len) => {
                    const s = Math.max(0, Number(offset || 0));
                    const l = Math.max(0, Number(len || 0));
                    return l > 0 ? readFileSlice(singleLocalPath, s, l) : Buffer.alloc(0);
                  };
                  await Promise.all(
                    zeroDiskTargets.map((st) =>
                      uploadToZeroDiskTarget(st, {
                        effSize,
                        md5: diskRes.pullRes.md5,
                        sha1: diskRes.pullRes.sha1,
                        sha256: diskRes.pullRes.sha256,
                        blockMd5List: diskRes.pullRes.blockMd5List,
                        readChunk: diskReadChunk,
                        transferSourceMode: 'rolling_file_cache',
                        diskPeak: effSize,
                      })
                    )
                  );
                } else {
                  handledZeroDisk = true;
                  for (const st of zeroDiskTargets) {
                    if (typeof srcClient.downloadFileToLocal === 'function' && typeof st.client.uploadLocalFile === 'function') {
                      fallbackToRollingTargets.push(st);
                    } else if (!st.failed) {
                      st.failed = true;
                      st.failCode = diskRes.pullRes?.code || 'SOURCE_STREAM_FAILED';
                      st.failMessage = diskRes.pullRes?.message || `大文件单次拉取 ${safeFileName} 失败`;
                    }
                  }
                }
              }

              if (!handledZeroDisk) {
                const hashOut = await pullSourceWithCandidates({
                  dlInfo,
                  fidParam,
                  mode: 'hash_only',
                  onProgressCb: pullProgressCb,
                });
                if (!hashOut.pullRes?.ok) {
                  for (const st of zeroDiskTargets) {
                    if (typeof srcClient.downloadFileToLocal === 'function' && typeof st.client.uploadLocalFile === 'function') {
                      fallbackToRollingTargets.push(st);
                    } else if (!st.failed) {
                      st.failed = true;
                      st.failCode = hashOut.pullRes?.code || 'SOURCE_STREAM_FAILED';
                      st.failMessage = hashOut.pullRes?.message || `零落盘读取源文件 ${safeFileName} 失败`;
                    }
                  }
                } else {
                  const effSize = Number(hashOut.pullRes.size || expectedSize || 0);
                  await Promise.all(
                    zeroDiskTargets.map(async (st) => {
                      const reader = createRemoteChunkReader({
                        initialUrl: hashOut.activeUrl || hashOut.dlInfo.download_url,
                        headers: Object.keys(hashOut.activeHeaders).length > 0 ? hashOut.activeHeaders : hashOut.dlInfo.headers || {},
                        getFreshUrl: () => srcClient.getDownloadUrl(fidParam, { retryAttempt: 1, refreshSession: true }),
                        totalSize: effSize,
                        httpClient: srcClient.httpClient,
                      });
                      try {
                        await uploadToZeroDiskTarget(st, {
                          effSize,
                          md5: hashOut.pullRes.md5,
                          sha1: hashOut.pullRes.sha1,
                          sha256: hashOut.pullRes.sha256,
                          blockMd5List: hashOut.pullRes.blockMd5List,
                          readChunk: reader.readChunk,
                          transferSourceMode: 'zero_disk_stream',
                          diskPeak: 0,
                        });
                      } finally {
                        await reader.close();
                      }
                    })
                  );
                }
              }
            }
          }

          // ---------- B4-B. 逐文件滚动中转降级通道（含 DIRECT_URL_UNSUPPORTED 本地流兜底） ----------
          const needRollingTargets = [...new Set([...rollingTargets, ...fallbackToRollingTargets])].filter((s) => !s.failed);
          const needLocalStreamTargets = [...new Set(fallbackStreamFromLocalTargets)].filter((s) => !s.failed);
          if (needRollingTargets.length > 0 || needLocalStreamTargets.length > 0) {
            if (!localFilePrepared) {
              if (expectedSize > quota.limitBytes) {
                const msg = `跨盘临时缓存熔断保护触发：单文件 ${safeFileName} 体积 ${formatBytesHuman(expectedSize)} 超过安全上限 ${formatBytesHuman(quota.limitBytes)}，已中断防止爆盘`;
                throw Object.assign(new Error(msg), { code: 'BRIDGE_DISK_QUOTA_EXCEEDED', quota, totalSizeBytes });
              }
              fs.mkdirSync(localJobDir, { recursive: true });
              fs.mkdirSync(path.dirname(singleLocalPath), { recursive: true });

              const dlRes = await srcClient.downloadFileToLocal(fidParam, singleLocalPath, (p) => {
                const speedBps = Number(p.speedBps || 0);
                const pct = Math.min(92, fileBasePct + Math.round(((p.percent || 0) / 100) * fileSpanPct * 0.45));
                report({ progress: pct, stage: `bridge_downloading_${srcProvider}`, speedBps, currentFile: safeFileName });
                this._emitPulse({
                  type: 'bridge_downloading',
                  fromProvider: srcProvider,
                  toProvider: (needRollingTargets[0] || needLocalStreamTargets[0]).provider,
                  provider: srcProvider,
                  providers: [srcProvider, ...[...needRollingTargets, ...needLocalStreamTargets].map((s) => s.provider)],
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
              localFilePrepared = true;
              localFileBytes = Number(dlRes.size || (fs.existsSync(singleLocalPath) ? fs.statSync(singleLocalPath).size : 0) || expectedSize || 0);
              localDiskPeakBytes = Math.max(localDiskPeakBytes, localFileBytes);
              syncState({ localDiskPeakBytes });
            }

            if (needRollingTargets.length > 0) {
              await Promise.all(needRollingTargets.map((st) => uploadToRollingTarget(st, singleLocalPath, localFileBytes)));
            }
            if (needLocalStreamTargets.length > 0) {
              const localHashes = await computeLocalFileFullHashes(singleLocalPath);
              const effSize = Number(localHashes.size || localFileBytes || expectedSize || 0);
              const localReadChunk = async (offset, len) => {
                const s = Math.max(0, Number(offset || 0));
                const l = Math.max(0, Number(len || 0));
                return l > 0 ? readFileSlice(singleLocalPath, s, l) : Buffer.alloc(0);
              };
              await Promise.all(
                needLocalStreamTargets.map((st) =>
                  uploadToZeroDiskTarget(st, {
                    effSize,
                    md5: localHashes.md5,
                    sha1: localHashes.sha1,
                    sha256: localHashes.sha256,
                    blockMd5List: localHashes.blockMd5List,
                    readChunk: localReadChunk,
                    transferSourceMode: 'rolling_file_cache',
                    diskPeak: effSize,
                  })
                )
              );
            }
          }
        } finally {
          if (localFilePrepared) {
            try {
              if (fs.existsSync(singleLocalPath)) fs.rmSync(singleLocalPath, { force: true });
            } catch {
              // 仍由外层 finally 兜底清理整个 localJobDir
            }
          }
        }

        completedFileCount += 1;
      };

      if (filesToBridge.length <= 1) {
        for (let fi = 0; fi < filesToBridge.length; fi++) {
          await processSingleFile(fi);
        }
      } else {
        const inFlight = new Set();
        let pipelineErr = null;
        for (let fi = 0; fi < filesToBridge.length; fi++) {
          if (pipelineErr) throw pipelineErr;
          if (isCancelled()) {
            throw Object.assign(new Error('跨盘桥接任务已取消'), { code: 'CANCELLED' });
          }
          if (targetStates.every((s) => s.failed)) break;

          const fSize = Math.max(0, Number(filesToBridge[fi]?.size || 0));
          const isLargeFile = fSize > BRIDGE_PIPELINE_SMALL_FILE_MAX_BYTES;
          if (isLargeFile && inFlight.size > 0) {
            await Promise.all([...inFlight]);
            if (pipelineErr) throw pipelineErr;
          }
          while (inFlight.size >= BRIDGE_FILE_CONCURRENCY) {
            await Promise.race([...inFlight]);
            if (pipelineErr) throw pipelineErr;
          }

          const p = processSingleFile(fi)
            .catch((err) => {
              if (!pipelineErr) pipelineErr = err;
            })
            .finally(() => {
              inFlight.delete(p);
            });
          inFlight.add(p);

          if (isLargeFile) {
            await p;
            if (pipelineErr) throw pipelineErr;
          }
        }
        if (inFlight.size > 0) {
          await Promise.all([...inFlight]);
        }
        if (pipelineErr) throw pipelineErr;
      }

      finalizedList = await Promise.all(targetStates.map((st) => finalizeSingleTarget(st)));
    }

    for (const fin of finalizedList) {
      if (fin.attached.length > 0) brandKitAttached.push(...fin.attached);
      if (fin.warnings.length > 0) brandKitWarnings.push(...fin.warnings);
      if (fin.googleBackup) {
        googleBackupStatus = fin.googleBackup.status;
        googleBackupPath = fin.googleBackup.path;
      }
      if (fin.link) aggregatedLinks.push(fin.link);
      if (fin.error) errors.push(fin.error);
      if (fin.trackResult) trackResults.push(fin.trackResult);
    }

    const xunleiKeywordDirVerified = finalizedList.some((f) => Boolean(f.trackResult?.xunleiKeywordDirVerified));
    return {
      targetStates,
      googleBackupStatus,
      googleBackupPath,
      localDiskPeakBytes,
      activeTransferMode,
      bridgeFallbackNotice,
      bridgeStrategy,
      xunleiKeywordDirVerified,
      skipSourceTempCleanup: effectiveSkipSourceCleanup,
    };
  }

  /** 解析自有网盘跨盘目标账号列表（严禁 sourceAccountId === targetAccountId，允许同品牌不同 accountId） */
  _resolveOwnedTargetSpecs({
    sourceAccountId = '',
    srcProvider = '',
    targetAccounts = [],
    targetAccountIds = null,
    targetProviders = [],
    coldBackupGoogle = false,
    previousPerProvider = null,
  } = {}) {
    const specs = [];
    const seenAccountIds = new Set();

    const addExplicitAccount = (rawId, rawProvider = '') => {
      const aid = String(rawId || '').trim();
      if (!aid) return { ok: true };
      if (aid === sourceAccountId) {
        return {
          ok: false,
          code: 'SAME_ACCOUNT_FORBIDDEN',
          message: '禁止将文件跨盘传回当前同一个来源账号，请选择其他网盘或同品牌其他账号',
        };
      }
      if (seenAccountIds.has(aid)) return { ok: true };
      const row = this.pool?.getAccountRow ? this.pool.getAccountRow(aid) : this.pool?.getAccount?.(aid);
      if (!row) {
        return { ok: false, code: 'TARGET_ACCOUNT_NOT_FOUND', message: `目标网盘账号不存在 (${aid})` };
      }
      const tp = String(rawProvider || row.provider || '').trim().toLowerCase();
      if (!tp) {
        return { ok: false, code: 'PROVIDER_UNSUPPORTED', message: `目标账号 ${row.name || aid} 网盘类型未知` };
      }
      seenAccountIds.add(aid);
      specs.push({
        provider: tp,
        preferredAccountId: aid,
        explicitAccountId: aid,
        accountName: String(row.name || ''),
        resultKey: tp,
      });
      return { ok: true };
    };

    if (Array.isArray(targetAccounts) && targetAccounts.length > 0) {
      for (const entry of targetAccounts) {
        const aid = typeof entry === 'string' ? entry : entry?.accountId ?? entry?.id;
        const prov = typeof entry === 'object' && entry ? String(entry.provider || '').trim().toLowerCase() : '';
        if (!String(aid || '').trim() && prov) {
          specs.push({ provider: prov, preferredAccountId: '', explicitAccountId: '', accountName: '', resultKey: prov });
          continue;
        }
        const res = addExplicitAccount(aid, prov);
        if (!res.ok) return res;
      }
    } else if (Array.isArray(targetAccountIds) && targetAccountIds.length > 0) {
      for (const aid of targetAccountIds) {
        const res = addExplicitAccount(aid, '');
        if (!res.ok) return res;
      }
    } else {
      const accountIdMap = targetAccountIds && typeof targetAccountIds === 'object' ? targetAccountIds : {};
      const provList = [];
      const seenProv = new Set();
      for (const p of Array.isArray(targetProviders) ? targetProviders : []) {
        const pid = String(p || '').trim().toLowerCase();
        if (!pid || seenProv.has(pid)) continue;
        seenProv.add(pid);
        provList.push(pid);
      }
      if (coldBackupGoogle && !seenProv.has('google_drive')) {
        seenProv.add('google_drive');
        provList.push('google_drive');
      }
      for (const tp of provList) {
        const explicitId = String(accountIdMap[tp] || '').trim();
        if (explicitId && explicitId !== 'auto') {
          if (explicitId === sourceAccountId) {
            return {
              ok: false,
              code: 'SAME_ACCOUNT_FORBIDDEN',
              message: '禁止将文件跨盘传回当前同一个来源账号，请选择其他网盘或同品牌其他账号',
            };
          }
          const res = addExplicitAccount(explicitId, tp);
          if (!res.ok) return res;
        } else {
          specs.push({
            provider: tp,
            preferredAccountId: '',
            explicitAccountId: '',
            accountName: '',
            resultKey: tp,
          });
        }
      }
    }

    if (specs.length === 0) {
      return { ok: false, code: 'NO_TARGET_PROVIDER', message: '请至少选择一个目标网盘账号' };
    }

    // 若存在同品牌多个目标账号（例如夸克 B + 夸克 C），或增量补跑时 previousPerProvider 已含有 `${provider}#` 兄弟键且 explicitAccountId 非空，保持 `${provider}#${accountId}` 隔离键，绝不覆盖
    const providerCounts = new Map();
    for (const s of specs) {
      providerCounts.set(s.provider, (providerCounts.get(s.provider) || 0) + 1);
    }
    const prevPrefixedBrands = new Set(
      previousPerProvider && typeof previousPerProvider === 'object'
        ? Object.keys(previousPerProvider)
            .filter((k) => k.includes('#'))
            .map((k) => String(k.split('#')[0] || '').trim().toLowerCase())
            .filter(Boolean)
        : []
    );
    specs.forEach((s, idx) => {
      if ((providerCounts.get(s.provider) || 0) > 1 || (s.explicitAccountId && prevPrefixedBrands.has(s.provider))) {
        s.resultKey = `${s.provider}#${s.explicitAccountId || idx}`;
      } else {
        s.resultKey = s.provider;
      }
    });

    return { ok: true, specs };
  }

  /**
   * 05 云盘管理「自有已存文件/文件夹直接跨盘转存到其他网盘（含同品牌不同账号）」核心引擎：
   * 1. 硬锁源盘绝对只读（`sourceIsOwned = true` / `skipSourceTempCleanup = true`），绝不删除/移动/修改源网盘任何文件；
   * 2. 使用 `enumerateOwnedEntries` 零回退枚举选中条目，空目录绝不回退扫描父目录或根目录；
   * 3. `createShareLinks === false` 时严禁调用任何 `createShareLink`（零垃圾分享链、零隐私暴露）；
   * 4. 只要选中包含文件夹（即使仅 1 个文件）强制 `useDedicatedRootDir = true` 保留原目录名。
   */
  async bridgeOwnedEntriesToTargets({
    sourceAccountId = '',
    items = [],
    entries = [],
    targetAccounts = [],
    targetProviders = [],
    targetAccountIds = null,
    coldBackupGoogle = false,
    targetBaseDir = '',
    title = '',
    createShareLinks = true,
    includeSourceShareLink = true,
    skipSourceShareCreation = false,
    passcode = '',
    cleanAds = false,
    attachBrandKit = undefined,
    brandKitAssetIds = null,
    brandKitPlacement = '',
    attachGeiliTokenDir = undefined,
    geiliTokenDirName = '',
    enforceXunleiKeywordDir = true,
    allowUnconfiguredXunleiKeyword = false,
    privateOnly = false,
    bridgeCacheMode = '',
    bridgeDiskThresholdGb = undefined,
    bridgeTempDir = '',
    maxDepth = 20,
    maxFiles = 5000,
    allowTruncated = false,
    previousPerProvider = null,
    jobId = '',
    onProgress = null,
    isCancelled = () => false,
  } = {}) {
    const cleanSourceAccountId = String(sourceAccountId || '').trim();
    if (!cleanSourceAccountId) {
      return {
        ok: false,
        partial: false,
        code: 'SOURCE_ACCOUNT_REQUIRED',
        message: '请先选择来源网盘账号 (sourceAccountId)',
        links: [],
        trackResults: [],
        targetResults: [],
        perProvider: {},
        errors: [],
      };
    }

    const srcAccountRow = this.pool?.getAccountRow ? this.pool.getAccountRow(cleanSourceAccountId) : null;
    if (!srcAccountRow || !srcAccountRow.credential_enc) {
      return {
        ok: false,
        partial: false,
        code: srcAccountRow ? 'SOURCE_CREDENTIAL_MISSING' : 'SOURCE_ACCOUNT_NOT_FOUND',
        message: srcAccountRow ? `来源账号「${srcAccountRow.name}」尚未配置有效凭据` : '来源网盘账号不存在',
        links: [],
        trackResults: [],
        targetResults: [],
        perProvider: {},
        errors: [],
      };
    }

    const srcProvider = String(srcAccountRow.provider || '').trim().toLowerCase();
    const srcMeta = getProviderMeta(srcProvider);
    if (!srcMeta || !srcMeta.capabilities.includes('direct_download')) {
      return {
        ok: false,
        partial: false,
        code: 'SOURCE_DOWNLOAD_UNSUPPORTED',
        message: `来源网盘（${srcMeta?.name || srcProvider}）暂不支持直链下载，无法作为跨盘源`,
        links: [],
        trackResults: [],
        targetResults: [],
        perProvider: {},
        errors: [],
      };
    }

    const rawItems = Array.isArray(items) && items.length > 0 ? items : Array.isArray(entries) ? entries : [];
    if (rawItems.length === 0) {
      return {
        ok: false,
        partial: false,
        code: 'ITEMS_REQUIRED',
        message: '请至少选择 1 个要跨盘发送的文件或文件夹',
        links: [],
        trackResults: [],
        targetResults: [],
        perProvider: {},
        errors: [],
      };
    }

    const targetSpecRes = this._resolveOwnedTargetSpecs({
      sourceAccountId: cleanSourceAccountId,
      srcProvider,
      targetAccounts,
      targetAccountIds,
      targetProviders,
      coldBackupGoogle,
      previousPerProvider,
    });
    if (!targetSpecRes.ok) {
      return {
        ok: false,
        partial: false,
        code: targetSpecRes.code,
        message: targetSpecRes.message,
        links: [],
        trackResults: [],
        targetResults: [],
        perProvider: {},
        errors: [],
      };
    }

    const targetSpecs = targetSpecRes.specs;
    const targetProvidersList = [...new Set(targetSpecs.map((s) => s.provider))];
    const safeJobId = String(jobId || createId('obrg')).replace(/[^A-Za-z0-9_-]/g, '');
    const wantShareLinks = createShareLinks !== false;
    const sourceIsOwned = true;
    const skipSourceTempCleanup = true;
    let xunleiKeywordDirVerified = false;

    if (
      wantShareLinks &&
      !privateOnly &&
      targetProvidersList.includes('xunlei') &&
      typeof this.pool?.validateXunleiPublishPreflight === 'function'
    ) {
      const xlSpec = targetSpecs.find((s) => s.provider === 'xunlei');
      const xlPre = this.pool.validateXunleiPublishPreflight({
        accountId: this._resolveEffectiveAccountId('xunlei', xlSpec?.preferredAccountId || xlSpec?.explicitAccountId || ''),
        provider: 'xunlei',
        privateOnly,
        createShare: true,
        enforceKeywordDir: enforceXunleiKeywordDir !== false,
        allowUnconfiguredXunleiKeyword,
      });
      if (!xlPre.ok) {
        return {
          ok: false,
          partial: false,
          code: xlPre.code || 'XUNLEI_KEYWORD_DIR_REQUIRED',
          provider: 'xunlei',
          xunleiKeywordDirVerified: false,
          message: xlPre.message,
          warnings: xlPre.warnings || [],
          links: [],
          trackResults: [],
          targetResults: [],
          perProvider: {},
          errors: [{ provider: 'xunlei', code: xlPre.code, message: xlPre.message }],
        };
      }
    }

    const bridgeCfg = normalizeBridgeConfig({
      db: this.db,
      dataDir: this.dataDir,
      overrides: {
        ...(bridgeCacheMode ? { bridgeCacheMode } : {}),
        ...(bridgeDiskThresholdGb !== undefined && bridgeDiskThresholdGb !== null && bridgeDiskThresholdGb !== ''
          ? { bridgeDiskThresholdGb }
          : {}),
        ...(bridgeTempDir ? { bridgeTempDir } : {}),
      },
      getDiskSpaceFn: this.getDiskSpaceFn,
    });
    const effectiveTmpRoot = bridgeCfg.resolvedTempDir || this.tmpBridgeRoot;
    const localJobDir = path.join(effectiveTmpRoot, safeJobId);

    // 1. 严格零回退枚举源网盘已选文件/文件夹
    const fm = this._getFileManager();
    const enumRes = await fm.enumerateOwnedEntries({
      accountId: cleanSourceAccountId,
      provider: srcProvider,
      items: rawItems,
      maxDepth,
      maxFiles,
      cleanAds: Boolean(cleanAds),
    });

    if (!enumRes?.ok) {
      return {
        ok: false,
        partial: false,
        code: enumRes?.code || 'ENUMERATE_FAILED',
        message: enumRes?.message || '枚举待跨盘文件失败',
        warnings: enumRes?.warnings || [],
        links: [],
        trackResults: [],
        targetResults: [],
        perProvider: {},
        errors: [],
      };
    }

    if (enumRes.truncated && !allowTruncated) {
      return {
        ok: false,
        partial: false,
        code: 'ENUMERATION_LIMIT_EXCEEDED',
        truncated: true,
        maxDepthExceeded: Boolean(enumRes.maxDepthExceeded),
        maxFilesExceeded: Boolean(enumRes.maxFilesExceeded),
        fileCount: enumRes.files.length,
        warnings: enumRes.warnings || [],
        message: (enumRes.warnings && enumRes.warnings.join('；')) || '所选目录层级或文件数量超出单次安全上限，已停止防止遗漏',
        links: [],
        trackResults: [],
        targetResults: [],
        perProvider: {},
        errors: [],
      };
    }

    if (!Array.isArray(enumRes.files) || enumRes.files.length === 0) {
      return {
        ok: false,
        partial: false,
        code: 'EMPTY_OWNED_ENTRIES',
        warnings: enumRes.warnings || [],
        emptyDirsSkipped: enumRes.emptyDirsSkipped || [],
        message: enumRes.message || '所选文件夹为空目录（或无可跨盘下载的文件），未扫描父目录，已停止',
        links: [],
        trackResults: [],
        targetResults: [],
        perProvider: {},
        errors: [],
      };
    }

    const selectedRoots = Array.isArray(enumRes.selectedRoots) ? enumRes.selectedRoots : [];
    const singleDirRoot = selectedRoots.length === 1 && selectedRoots[0].isDir ? selectedRoots[0] : null;
    const useDedicatedRootDir = Boolean(enumRes.hasDirectory || selectedRoots.length > 1 || enumRes.files.length > 1);
    const defaultTitle = singleDirRoot
      ? singleDirRoot.name
      : selectedRoots.length === 1
        ? selectedRoots[0].name
        : `${selectedRoots[0]?.name || enumRes.files[0].file_name} 等 ${selectedRoots.length || enumRes.files.length} 项`;
    const resolvedTitle = String(title || '').trim() || defaultTitle;
    const archiveBaseName = sanitizeFileName(resolvedTitle || `HeyangBridge_${safeJobId}`, safeJobId);

    // 若用户只选了 1 个文件夹（哪怕里面仅有 1 个文件），以文件夹作为顶层专属目录并剥离重复前缀，防止双层嵌套
    const filesToBridge = enumRes.files.map((f) => {
      let rel = String(f.relativePath || f.relPath || f.file_name || '');
      if (singleDirRoot && rel.startsWith(`${singleDirRoot.name}/`)) {
        rel = rel.slice(singleDirRoot.name.length + 1);
      }
      return {
        ...f,
        relPath: rel || f.file_name,
        relativePath: rel || f.file_name,
      };
    });

    const totalSizeBytes = Number(enumRes.totalBytes || filesToBridge.reduce((s, f) => s + Number(f.size || 0), 0));
    const totalFileCount = filesToBridge.length;
    const livePerProvider = {};
    const hasDupProv = new Set();
    const provSeen = new Set();
    for (const spec of targetSpecs) {
      if (provSeen.has(spec.provider)) hasDupProv.add(spec.provider);
      provSeen.add(spec.provider);
    }
    for (const spec of targetSpecs) {
      const pMeta = getProviderMeta(spec.provider);
      const displayLabel = hasDupProv.has(spec.provider) && spec.accountName
        ? `${pMeta?.name || spec.provider} (${spec.accountName})`
        : (pMeta?.name || spec.provider);
      livePerProvider[spec.resultKey] = {
        provider: spec.provider,
        providerName: displayLabel,
        accountId: spec.explicitAccountId || '',
        accountName: spec.accountName || '',
        track: 'B_cross_disk',
        status: 'waiting',
        ok: false,
        progress: 0,
        completedFiles: 0,
        totalFiles: totalFileCount,
        uploadedBytes: 0,
        totalBytes: totalSizeBytes,
        speedBps: 0,
        currentFile: '',
        transferMode: '',
        localDiskPeakBytes: 0,
        message: '等待中',
      };
    }

    const snapshotPerProvider = () => {
      const snap = {};
      for (const [k, v] of Object.entries(livePerProvider)) snap[k] = { ...v };
      return snap;
    };

    let activeTransferMode = '';
    let latestDownloadProgress = null;
    let bridgeFallbackNotice = '';
    let bridgeStrategy = {
      requestedMode: bridgeCfg.bridgeCacheMode,
      effectiveMode: bridgeCfg.bridgeCacheMode,
      thresholdGb: bridgeCfg.bridgeDiskThresholdGb,
      thresholdBytes: bridgeCfg.thresholdBytes,
      diskFreeBytes: bridgeCfg.freeDiskBytes,
      resolvedTempDir: effectiveTmpRoot,
      fallbackReason: '',
    };
    let localDiskPeakBytes = 0;
    let lastLiveEmitAt = 0;

    const report = (patch, { force = false } = {}) => {
      if (typeof onProgress !== 'function') return;
      const now = Date.now();
      if (!force && patch && patch._throttled && now - lastLiveEmitAt < 100) return;
      lastLiveEmitAt = now;
      const { _throttled, ...cleanPatch } = patch || {};
      onProgress({
        fromProvider: srcProvider,
        sourceProvider: srcProvider,
        targetProviders: targetProvidersList,
        perProvider: snapshotPerProvider(),
        ...(activeTransferMode ? { transferMode: activeTransferMode } : {}),
        ...(latestDownloadProgress ? { downloadProgress: { ...latestDownloadProgress } } : {}),
        ...(bridgeFallbackNotice ? { notice: bridgeFallbackNotice } : {}),
        diskPeakBytes: localDiskPeakBytes,
        localDiskPeakBytes,
        ...cleanPatch,
      });
    };

    const aggregatedLinks = [];
    const trackResults = [];
    const errors = [];
    const brandKitAttached = [];
    const brandKitWarnings = [...(enumRes.warnings || [])];
    let googleBackupStatus = 'none';
    let googleBackupPath = '';
    const cleanup = {
      localDir: localJobDir,
      localCleaned: false,
      sourceTempDir: '',
      sourceTempCleaned: true,
      sourceReadOnlyPreserved: true,
    };

    const srcClient = this.pool._createClientForRow(srcAccountRow);
    try {
      report({ progress: 15, stage: 'bridge_checking_quota', speedBps: 0 }, { force: true });
      const pipeRes = await this._executeCrossDiskPipeline({
        srcProvider,
        srcMeta,
        srcAccountRow,
        srcClient,
        filesToBridge,
        totalSizeBytes,
        resolvedTitle,
        archiveBaseName,
        jobId: safeJobId,
        useDedicatedRootDir,
        targetSpecs,
        excludeAccountIds: [cleanSourceAccountId],
        targetBaseDir,
        createShareLinks: wantShareLinks,
        passcode,
        attachBrandKit,
        brandKitAssetIds,
        brandKitPlacement,
        attachGeiliTokenDir,
        geiliTokenDirName,
        privateOnly,
        bridgeCfg,
        effectiveTmpRoot,
        localJobDir,
        sourceIsOwned,
        skipSourceTempCleanup,
        livePerProvider,
        aggregatedLinks,
        trackResults,
        errors,
        brandKitAttached,
        brandKitWarnings,
        report,
        isCancelled,
        onProgressState: (patch) => {
          if (patch.localDiskPeakBytes !== undefined) localDiskPeakBytes = patch.localDiskPeakBytes;
          if (patch.activeTransferMode !== undefined) activeTransferMode = patch.activeTransferMode;
          if (patch.latestDownloadProgress !== undefined) latestDownloadProgress = patch.latestDownloadProgress;
          if (patch.bridgeFallbackNotice !== undefined) bridgeFallbackNotice = patch.bridgeFallbackNotice;
          if (patch.bridgeStrategy !== undefined) bridgeStrategy = patch.bridgeStrategy;
        },
      });
      if (pipeRes.googleBackupStatus) googleBackupStatus = pipeRes.googleBackupStatus;
      if (pipeRes.googleBackupPath) googleBackupPath = pipeRes.googleBackupPath;
      if (pipeRes.xunleiKeywordDirVerified) xunleiKeywordDirVerified = true;
    } catch (err) {
      const code = err?.code || 'CROSS_DISK_BRIDGE_ERROR';
      const message = sanitizeDiagnosticMessage(err?.message || err || '自有网盘跨盘转存失败');
      for (const spec of targetSpecs) {
        if (!trackResults.some((r) => (r.resultKey || r.provider) === spec.resultKey)) {
          errors.push({ track: 'B_cross_disk', provider: spec.provider, resultKey: spec.resultKey, code, message });
          trackResults.push({ track: 'B_cross_disk', provider: spec.provider, resultKey: spec.resultKey, ok: false, code, message });
          livePerProvider[spec.resultKey] = {
            ...livePerProvider[spec.resultKey],
            ok: false,
            status: 'failed',
            progress: 100,
            speedBps: 0,
            code,
            message,
          };
        }
      }
    } finally {
      // 源盘绝对只读铁律：仅清理本地临时落地目录，绝对禁止在源盘执行任何删除/移动/重命名！
      report({ progress: 97, stage: 'bridge_cleaning_tmp', speedBps: 0 }, { force: true });
      cleanup.localCleaned = await removeDirForceWithRetry(localJobDir);
      cleanup.sourceTempCleaned = true;
      cleanup.sourceReadOnlyPreserved = true;
    }

    const succeededTracks = trackResults.filter((r) => r.ok);
    const ok = succeededTracks.length > 0;
    const partial = ok && errors.length > 0;
    const allTargetsSucceeded = ok && errors.length === 0;

    // 当开启「顺手生成多盘公开分享链并入库」且至少 1 个目标成功时，按需补建源盘选中条目的公开分享链
    if (
      ok &&
      wantShareLinks &&
      includeSourceShareLink !== false &&
      !skipSourceShareCreation &&
      srcMeta?.capabilities?.includes('share_link') &&
      typeof srcClient.createShareLink === 'function' &&
      selectedRoots.length > 0
    ) {
      try {
        const cleanPwd = String(passcode || '').trim().slice(0, 8);
        const fids = selectedRoots.map((r) => r.fid).filter(Boolean);
        const fsIds = selectedRoots.map((r) => r.fsId || r.fid).filter((x) => x !== '' && x !== null && x !== undefined);
        const paths = selectedRoots.map((r) => r.path || r.name).filter(Boolean);
        if (fids.length > 0) {
          const srcShareRes = await srcClient.createShareLink({
            fids,
            fileIds: fids,
            fsIds,
            paths,
            title: resolvedTitle,
            ...(cleanPwd ? { passcode: cleanPwd, pwd: cleanPwd } : {}),
            ...(selectedRoots.length === 1 ? { isDir: Boolean(selectedRoots[0].isDir) } : {}),
          });
          const srcShareUrl = String(srcShareRes?.share_url || srcShareRes?.shareUrl || srcShareRes?.url || '').trim();
          if (srcShareRes?.ok && srcShareUrl) {
            if (srcProvider === 'xunlei' && this.pool?.resolveEffectiveXunleiKeywordDir?.(srcAccountRow)) {
              xunleiKeywordDirVerified = true;
            }
            aggregatedLinks.unshift({
              provider: srcProvider,
              shareUrl: srcShareUrl,
              passcode: String(srcShareRes.passcode || cleanPwd || ''),
              clipboardToken: String(srcShareRes.clipboard_token || '').trim(),
              accountId: cleanSourceAccountId,
              status: 'alive',
              alive: true,
              isSourceLink: true,
            });
          } else if (srcShareRes?.message) {
            brandKitWarnings.push(`源盘（${srcMeta?.name || srcProvider}）未生成分享链：${sanitizeDiagnosticMessage(srcShareRes.message)}`);
          }
        }
      } catch (srcShareErr) {
        brandKitWarnings.push(`源盘生成分享链跳过：${sanitizeDiagnosticMessage(srcShareErr?.message || srcShareErr)}`);
      }
    }

    const perProvider = {};
    for (const tr of trackResults) {
      const rKey = tr.resultKey || tr.provider;
      const pMeta = getProviderMeta(tr.provider);
      const liveSnap = livePerProvider[rKey] || {};
      const finalTotalFiles = Number(tr.fileCount || liveSnap.totalFiles || totalFileCount || 0);
      const finalCompletedFiles = tr.ok ? finalTotalFiles : Number(liveSnap.completedFiles || 0);
      const isPriv = Boolean(tr.privateSync || !wantShareLinks);
      perProvider[rKey] = {
        provider: tr.provider,
        providerName: liveSnap.providerName || pMeta?.name || tr.provider,
        track: tr.track,
        ok: Boolean(tr.ok),
        status: tr.ok ? (tr.savedNoShare ? 'saved_no_share' : isPriv ? 'synced_private' : 'succeeded') : 'failed',
        privateSync: Boolean(tr.ok && isPriv && !tr.savedNoShare),
        savedNoShare: Boolean(tr.savedNoShare),
        needRealName: Boolean(tr.needRealName),
        progress: tr.ok ? 100 : Number(liveSnap.progress || 0),
        completedFiles: finalCompletedFiles,
        totalFiles: finalTotalFiles,
        uploadedBytes: tr.ok ? Number(liveSnap.totalBytes || totalSizeBytes || 0) : Number(liveSnap.uploadedBytes || 0),
        totalBytes: Number(liveSnap.totalBytes || totalSizeBytes || 0),
        speedBps: 0,
        currentFile: '',
        transferMode: tr.transferMode || '',
        localDiskPeakBytes: Number(tr.localDiskPeakBytes || 0),
        preserveStructure: true,
        shareUrl: tr.shareUrl || '',
        passcode: tr.passcode || '',
        clipboardToken: tr.clipboardToken || '',
        accountId: tr.accountId || liveSnap.accountId || '',
        accountName: tr.accountName || liveSnap.accountName || '',
        coldBackup: Boolean(tr.coldBackup),
        remotePath: tr.remotePath || tr.remoteDir || '',
        code: tr.ok ? (tr.savedNoShare ? (tr.code || 'UC_REAL_NAME_REQUIRED') : 'OK') : tr.code || 'TARGET_FAILED',
        message: tr.ok
          ? tr.savedNoShare
            ? (tr.message || '已存盘（待实名建链）')
            : isPriv
              ? (tr.coldBackup ? 'Google Drive 私密同步完成' : '跨盘私密同步完成')
              : (tr.coldBackup ? 'Google Drive 冷备完成' : '跨盘并建链成功')
          : tr.message || '同步失败',
      };
      livePerProvider[rKey] = { ...perProvider[rKey] };
    }

    let transferMode = 'zero_disk_stream';
    if (succeededTracks.some((r) => r.transferMode === 'staged_disk_parallel')) {
      transferMode = 'staged_disk_parallel';
    } else if (succeededTracks.some((r) => r.transferMode === 'rolling_file_cache')) {
      transferMode = 'rolling_file_cache';
    } else if (succeededTracks.some((r) => r.transferMode === 'zero_disk_stream')) {
      transferMode = 'zero_disk_stream';
    } else if (succeededTracks.some((r) => r.transferMode === 'zero_disk_instant')) {
      transferMode = 'zero_disk_instant';
    } else if (activeTransferMode) {
      transferMode = activeTransferMode;
    }

    // 提炼内层作品索引供 03 资料库收录
    const subItems = [];
    const seenSub = new Set();
    const titleLow = resolvedTitle.toLowerCase();
    for (const f of filesToBridge) {
      const parts = String(f.relativePath || f.relPath || f.file_name || '').split(/[\\/]+/).filter(Boolean);
      for (let pi = 0; pi < parts.length; pi++) {
        const isLast = pi === parts.length - 1;
        const cleaned = cleanSubItemName(parts[pi], { isDir: !isLast });
        if (!cleaned) continue;
        const low = cleaned.toLowerCase();
        if (low === titleLow || seenSub.has(low)) continue;
        seenSub.add(low);
        subItems.push(cleaned);
        if (subItems.length >= 3000) break;
      }
      if (subItems.length >= 3000) break;
    }

    const firstSuccessLink = aggregatedLinks[0] || null;
    const quarkLink = aggregatedLinks.find((l) => l.provider === 'quark' && l.clipboardToken);
    const xunleiLink = aggregatedLinks.find((l) => l.provider === 'xunlei' && l.clipboardToken);
    const summaryMsg = ok
      ? partial
        ? `部分目标跨盘成功：成功 ${succeededTracks.length}/${trackResults.length}（${errors.map((e) => `${getProviderMeta(e.provider)?.name || e.provider}：${e.message}`).join('；')}）`
        : wantShareLinks
          ? `自有文件跨盘完成：成功产出 ${aggregatedLinks.length} 条公开分享链${googleBackupStatus === 'backed_up' ? ' + Google Drive 冷备' : ''}`
          : `自有文件私密跨盘完成：已安全同步至 ${succeededTracks.length} 个目标账号（未生成公开链接，源盘文件完好未动）`
      : errors[0]?.message || '自有网盘跨盘转存失败';

    report(
      {
        progress: 100,
        stage: ok ? (partial ? 'partial' : 'completed') : 'failed',
        speedBps: 0,
        transferMode,
        perProvider,
        diskPeakBytes: localDiskPeakBytes,
        localDiskPeakBytes,
      },
      { force: true }
    );

    return {
      ok,
      partial,
      allTargetsSucceeded,
      code: ok ? (partial ? 'PARTIAL_SUCCESS' : 'OK') : errors[0]?.code || 'BRIDGE_FAILED',
      mode: 'owned_cross_disk',
      transferMode,
      diskPeakBytes: localDiskPeakBytes,
      localDiskPeakBytes,
      bridgeStrategy,
      ...(bridgeFallbackNotice ? { bridgeFallbackNotice } : {}),
      preserveStructure: true,
      sourceIsOwned: true,
      skipSourceTempCleanup: true,
      createShareLinks: wantShareLinks,
      jobId: safeJobId,
      sourceAccountId: cleanSourceAccountId,
      sourceProvider: srcProvider,
      fromProvider: srcProvider,
      sourceEntries: selectedRoots.map((r) => ({
        fid: r.fid,
        fsId: r.fsId,
        path: r.path,
        name: r.name,
        isDir: Boolean(r.isDir),
        sizeBytes: Number(r.size || 0),
      })),
      subItems,
      targetProviders: targetProvidersList,
      title: resolvedTitle || '跨盘同步资料',
      sizeBytes: totalSizeBytes,
      fileCount: totalFileCount,
      provider: firstSuccessLink?.provider || targetProvidersList[0] || srcProvider,
      shareUrl: firstSuccessLink?.shareUrl || '',
      passcode: firstSuccessLink?.passcode || '',
      clipboardToken: String(
        firstSuccessLink?.clipboardToken || quarkLink?.clipboardToken || xunleiLink?.clipboardToken || ''
      ),
      quarkClipboardToken: String(quarkLink?.clipboardToken || ''),
      xunleiClipboardToken: String(xunleiLink?.clipboardToken || ''),
      xunleiKeywordDirVerified: Boolean(xunleiKeywordDirVerified),
      accountId: firstSuccessLink?.accountId || '',
      links: aggregatedLinks,
      perProvider,
      targetResults: trackResults,
      googleBackupStatus,
      googleBackupPath,
      brandKitAttached,
      brandKitWarnings,
      warnings: [...new Set(brandKitWarnings)],
      trackResults,
      errors,
      cleanup,
      message: summaryMsg,
    };
  }
}
