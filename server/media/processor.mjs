/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【全品类本地扫描、清洗、原生 ZIP、FFmpeg 合成与热文件夹引擎 (server/media/processor.mjs)】
 * 1. 全品类扫描识别：courseware | ppt | document | toolkit | video_series | archive | other；
 * 2. 广告文件自动识别与安全清洗（支持移至回收区或删除）；
 * 3. 纯原生 Node.js (node:zlib + CRC32) UTF-8 ZIP 打包器，零第三方依赖；
 * 4. FFmpeg / FFprobe 自动 PATH 探测（绝不硬编码任何个人路径），多集视频无损 +faststart 合并或兼容转码（实时进度+动态超时）；
 * 5. 热文件夹（Hot Folder）监听与定时兜底扫描服务。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isCloudAdFileName, sanitizeDiagnosticMessage } from '../cloud/base.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const execFileAsync = promisify(execFile);

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.avi', '.flv', '.ts', '.m4v', '.webm']);
const PPT_EXTS = new Set(['.ppt', '.pptx', '.key']);
const DOC_EXTS = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.txt', '.md', '.epub', '.csv']);
const ARCHIVE_EXTS = new Set(['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg', '.heic', '.heif', '.avif', '.ico', '.tif', '.tiff', '.raw', '.cr2', '.nef', '.dng']);
const AUDIO_EXTS = new Set(['.mp3', '.flac', '.wav', '.aac', '.m4a', '.ogg', '.opus', '.wma', '.ape', '.alac', '.aiff', '.mid', '.midi']);
const TOOLKIT_EXTS = new Set(['.js', '.mjs', '.ts', '.py', '.sh', '.json', '.yml', '.yaml', '.psd', '.ai', '.sketch', '.fig', '.ttf', '.otf', '.cube']);

/** 下载中临时/半成品后缀列表（防删半成品铁律） */
export const INCOMPLETE_DOWNLOAD_SUFFIXES = Object.freeze([
  '.crdownload',
  '.part',
  '.tmp',
  '.aria2',
  '.downloading',
  '.!qb',
  '.td',
  '.td.cfg',
  '.xltd',
  '.xltd.cfg',
  '.bc!',
  '.opdownload',
  '.filepart',
]);

/** 判断文件名是否为未下载完成的临时半成品文件 */
export function isIncompleteDownloadFile(filePath) {
  const name = path.basename(String(filePath || '')).trim().toLowerCase();
  if (!name) return false;
  return INCOMPLETE_DOWNLOAD_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function normalizePathForCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.replace(/[\\/]+$/, '').toLowerCase() : resolved.replace(/\/+$/, '') || '/';
}

function isSameOrChildPath(candidate, baseDir) {
  const c = normalizePathForCompare(candidate);
  const b = normalizePathForCompare(baseDir);
  if (!c || !b) return false;
  if (c === b) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return c.startsWith(b.endsWith(sep) ? b : `${b}${sep}`);
}

/**
 * 铁律 4：系统目录与工坊自身目录保护锁。
 * 硬拒绝删除盘符根目录、Windows/Program Files/Users 等系统目录、用户主目录本身以及工坊源码/数据目录。
 */
export function assertSafeLocalDeleteTarget(targetPath, { protectedRoots = [] } = {}) {
  const raw = String(targetPath || '').trim();
  if (!raw) {
    return { safe: false, code: 'EMPTY_DELETE_PATH', message: '删除路径不能为空' };
  }
  const resolved = path.resolve(raw);
  const parsed = path.parse(resolved);

  // 1. 盘符根目录保护（如 C:\, D:\, E:\, /）
  const normResolved = normalizePathForCompare(resolved);
  const normRoot = normalizePathForCompare(parsed.root);
  if (normResolved === normRoot || /^[a-z]:$/i.test(normResolved) || resolved === parsed.root) {
    return {
      safe: false,
      code: 'PROTECTED_DRIVE_ROOT',
      message: `系统目录保护锁：严禁删除盘符或文件系统根目录 (${resolved})`,
    };
  }

  // 2. Windows / POSIX 系统目录保护
  if (process.platform === 'win32') {
    const winSystemRoots = [
      path.join(parsed.root, 'Windows'),
      path.join(parsed.root, 'Program Files'),
      path.join(parsed.root, 'Program Files (x86)'),
      path.join(parsed.root, 'ProgramData'),
      path.join(parsed.root, 'System Volume Information'),
      path.join(parsed.root, '$Recycle.Bin'),
      path.join(parsed.root, 'Recovery'),
    ];
    for (const sysDir of winSystemRoots) {
      if (isSameOrChildPath(resolved, sysDir) || isSameOrChildPath(sysDir, resolved)) {
        return {
          safe: false,
          code: 'PROTECTED_SYSTEM_DIR',
          message: `系统目录保护锁：严禁删除系统目录 (${resolved})`,
        };
      }
    }
    const usersDir = path.join(parsed.root, 'Users');
    if (normalizePathForCompare(resolved) === normalizePathForCompare(usersDir)) {
      return {
        safe: false,
        code: 'PROTECTED_USERS_ROOT',
        message: `系统目录保护锁：严禁删除 Users 根目录 (${resolved})`,
      };
    }
    // 禁止直接删除任意用户主目录根本身（如 C:\Users\<name>）
    const relFromUsers = path.relative(usersDir, resolved);
    if (relFromUsers && !relFromUsers.startsWith('..') && !path.isAbsolute(relFromUsers) && !relFromUsers.includes(path.sep)) {
      return {
        safe: false,
        code: 'PROTECTED_USER_HOME',
        message: `系统目录保护锁：严禁直接删除用户主目录 (${resolved})`,
      };
    }
  } else {
    const posixProtected = ['/etc', '/usr', '/bin', '/sbin', '/var', '/boot', '/root', '/System', '/Library', '/Applications', '/home', '/Users'];
    for (const sysDir of posixProtected) {
      if (isSameOrChildPath(resolved, sysDir) || isSameOrChildPath(sysDir, resolved)) {
        return {
          safe: false,
          code: 'PROTECTED_SYSTEM_DIR',
          message: `系统目录保护锁：严禁删除系统目录 (${resolved})`,
        };
      }
    }
  }

  // 3. 当前用户家目录本身保护
  const homeDir = os.homedir();
  if (homeDir && normalizePathForCompare(resolved) === normalizePathForCompare(homeDir)) {
    return {
      safe: false,
      code: 'PROTECTED_HOME_DIR',
      message: `系统目录保护锁：严禁删除用户主目录 (${resolved})`,
    };
  }

  // 4. 工坊自身目录 / 数据目录 / 显式保护根目录（含双向防误删：不能删保护目录内部，也不能删保护目录的父级祖先！）
  for (const root of protectedRoots || []) {
    if (!root) continue;
    const pRoot = path.resolve(String(root));
    if (isSameOrChildPath(resolved, pRoot) || isSameOrChildPath(pRoot, resolved)) {
      return {
        safe: false,
        code: 'PROTECTED_WORKBENCH_DIR',
        message: `系统目录保护锁：严禁删除工坊自身目录或数据目录 (${resolved})`,
      };
    }
  }

  return { safe: true, resolvedPath: resolved };
}

/**
 * 采集本地文件或目录的不可变快照（文件列表、大小与 mtimeMs），用于静默稳定期与上传前后一致性校验。
 */
export function captureLocalTargetSnapshot(targetPath) {
  const resolved = path.resolve(String(targetPath || '').trim());
  if (!fs.existsSync(resolved)) {
    return { exists: false, targetPath: resolved, files: [], tempFiles: [], totalBytes: 0, latestMtimeMs: 0 };
  }
  const st = fs.statSync(resolved);
  const files = [];
  const tempFiles = [];
  let totalBytes = 0;
  let latestMtimeMs = st.mtimeMs;

  const inspect = (full) => {
    const fStat = fs.statSync(full);
    if (!fStat.isFile()) return;
    if (fStat.mtimeMs > latestMtimeMs) latestMtimeMs = fStat.mtimeMs;
    if (isIncompleteDownloadFile(full)) {
      tempFiles.push(full);
    }
    files.push({ path: full, size: fStat.size, mtimeMs: Math.trunc(fStat.mtimeMs) });
    totalBytes += fStat.size;
  };

  if (st.isFile()) {
    inspect(resolved);
  } else if (st.isDirectory()) {
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '.heyang_trash' || ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile()) inspect(full);
      }
    };
    walk(resolved);
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    exists: true,
    isDirectory: st.isDirectory(),
    targetPath: resolved,
    files,
    tempFiles,
    totalBytes,
    latestMtimeMs,
  };
}

/** 比对上传前后的本地快照是否完全一致（防上传中途文件被改写或追加） */
export function snapshotsMatch(before, after) {
  if (!before?.exists || !after?.exists) return false;
  if (before.totalBytes !== after.totalBytes) return false;
  if (before.files.length !== after.files.length) return false;
  for (let i = 0; i < before.files.length; i++) {
    const a = before.files[i];
    const b = after.files[i];
    if (a.path !== b.path || a.size !== b.size || a.mtimeMs !== b.mtimeMs) return false;
  }
  return true;
}

/**
 * 铁律 2：检测本地文件或目录是否已完成下载并处于静默稳定期。
 */
export function checkLocalTargetStability(targetPath, { stableSeconds = 10, previousSnapshot = null } = {}) {
  const snap = captureLocalTargetSnapshot(targetPath);
  if (!snap.exists) {
    return { stable: false, code: 'FILE_NOT_FOUND', message: '目标路径不存在', snapshot: snap };
  }
  if (snap.tempFiles.length > 0) {
    return {
      stable: false,
      code: 'INCOMPLETE_DOWNLOAD_TEMP',
      message: `检测到未完成的下载临时文件（如 ${path.basename(snap.tempFiles[0])}），已跳过`,
      tempFiles: snap.tempFiles,
      snapshot: snap,
    };
  }
  if (snap.files.length === 0) {
    return { stable: false, code: 'EMPTY_TARGET', message: '目标目录内无有效文件', snapshot: snap };
  }
  if (previousSnapshot && !snapshotsMatch(previousSnapshot, snap)) {
    return {
      stable: false,
      code: 'FILE_STILL_CHANGING',
      message: '目标文件体积或修改时间仍在变化，疑似正在写入中',
      snapshot: snap,
    };
  }
  const reqSec = Math.max(0, Number(stableSeconds ?? 10));
  const quietMs = Date.now() - snap.latestMtimeMs;
  if (reqSec > 0 && quietMs < reqSec * 1000) {
    return {
      stable: false,
      code: 'STABILITY_WAIT_REQUIRED',
      quietSeconds: Math.max(0, Math.round(quietMs / 100) / 10),
      requiredSeconds: reqSec,
      message: `文件静默时长不足（当前 ${Math.max(0, Math.round(quietMs / 1000))}s < 要求 ${reqSec}s），等待下载落盘稳定`,
      snapshot: snap,
    };
  }
  return {
    stable: true,
    code: 'STABLE',
    quietSeconds: Math.max(0, Math.round(quietMs / 100) / 10),
    requiredSeconds: reqSec,
    snapshot: snap,
  };
}

/**
 * 铁律 5：检测目标待删路径是否与其他进行中/排队中任务存在同目录或父子目录重叠（并发防误删锁）。
 */
export function findConflictingActiveTaskPath(targetPath, activeTaskPaths = []) {
  if (!targetPath || !Array.isArray(activeTaskPaths) || activeTaskPaths.length === 0) return null;
  const resolvedTarget = path.resolve(String(targetPath));
  for (const entry of activeTaskPaths) {
    const rawPath = typeof entry === 'string' ? entry : String(entry?.path || entry?.dirPath || entry?.localPath || '').trim();
    if (!rawPath) continue;
    const otherResolved = path.resolve(rawPath);
    if (isSameOrChildPath(resolvedTarget, otherResolved) || isSameOrChildPath(otherResolved, resolvedTarget)) {
      return {
        taskId: typeof entry === 'object' ? String(entry?.taskId || entry?.id || '') : '',
        title: typeof entry === 'object' ? String(entry?.title || '') : '',
        status: typeof entry === 'object' ? String(entry?.status || 'running') : 'running',
        path: otherResolved,
      };
    }
  }
  return null;
}

/**
 * 执行带五道防误删门禁的本地源文件安全删除（默认关闭 / 静默稳定期 / 全目标回执 / 系统目录保护 / 并发任务锁）。
 */
export function safeDeleteVerifiedLocalSource({
  targetPath,
  preSnapshot,
  uploadResults = [],
  expectedProviders = [],
  enabled = false,
  cleanupEmptyDirs = true,
  stopCleanupAtDir = '',
  protectedRoots = [],
  extraArtifactsToDelete = [],
  activeTaskPaths = [],
} = {}) {
  // 铁律 1：默认关闭，未显式开启绝不删除
  if (enabled !== true) {
    return { deleted: false, reclaimedBytes: 0, code: 'DELETE_DISABLED', message: '未开启上传后自动删源（默认关闭），已保留本地源文件' };
  }

  // 铁律 4：系统目录与工坊自身目录保护锁
  const pathGuard = assertSafeLocalDeleteTarget(targetPath, { protectedRoots });
  if (!pathGuard.safe) {
    return { deleted: false, reclaimedBytes: 0, code: pathGuard.code, message: pathGuard.message };
  }

  // 铁律 5：并发任务锁 — 若存在其他进行中/排队中任务正读写同一目录或其父子目录，硬拦截删源防止中断其他上传
  const concurrentConflict = findConflictingActiveTaskPath(pathGuard.resolvedPath, activeTaskPaths);
  if (concurrentConflict) {
    return {
      deleted: false,
      reclaimedBytes: 0,
      code: 'CONCURRENT_TASK_ACTIVE',
      conflictingTaskId: concurrentConflict.taskId,
      conflictingPath: concurrentConflict.path,
      message: '检测到另一进行中任务正在使用同一本地目录，已自动暂缓删源防止中断其他上传',
    };
  }

  // 铁律 3：全目标上传回执 100% 校验门禁
  const targets = Array.isArray(expectedProviders) ? expectedProviders.filter(Boolean) : [];
  if (targets.length === 0) {
    return {
      deleted: false,
      reclaimedBytes: 0,
      code: 'NO_REMOTE_TARGET',
      message: '全目标校验拦截：未指定任何远程网盘上传目标，严禁在无云端回执时删除本地源文件',
    };
  }

  const receipts = [];
  for (const prov of targets) {
    const matched = (uploadResults || []).find((r) => r && r.provider === prov);
    const up = matched?.upload || matched;
    const remoteRef = up?.fid || up?.fs_id || up?.remote_path || matched?.share?.shareUrl || '';
    const isVerified = Boolean(matched?.ok && (up?.verified !== false) && remoteRef);
    if (!isVerified) {
      return {
        deleted: false,
        reclaimedBytes: 0,
        code: 'UPLOAD_VERIFICATION_FAILED',
        failedProvider: prov,
        message: `全目标校验拦截：目标网盘 [${prov}] 上传未通过完整性/回执校验（${matched?.message || '缺少远端 fileId/路径回执'}），已硬拦截绝不删除本地文件`,
      };
    }
    receipts.push({
      provider: prov,
      accountId: matched.accountId || '',
      remoteRef: String(remoteRef),
      shareUrl: matched.share?.shareUrl || '',
    });
  }

  // 铁律 2 + 铁律 3 联防：复核本地文件在上传期间未被改动且不含下载临时文件
  const postSnapshot = captureLocalTargetSnapshot(pathGuard.resolvedPath);
  if (!postSnapshot.exists) {
    return { deleted: false, reclaimedBytes: 0, code: 'ALREADY_MISSING', message: '本地源文件已不存在' };
  }
  if (postSnapshot.tempFiles.length > 0) {
    return {
      deleted: false,
      reclaimedBytes: 0,
      code: 'INCOMPLETE_DOWNLOAD_TEMP',
      message: '上传期间发现下载中临时文件，已中止删除保护半成品',
    };
  }
  if (preSnapshot && !snapshotsMatch(preSnapshot, postSnapshot)) {
    return {
      deleted: false,
      reclaimedBytes: 0,
      code: 'LOCAL_MODIFIED_DURING_UPLOAD',
      message: '上传期间检测到本地源文件体积或修改时间发生变化，已硬拦截绝不删除',
    };
  }

  // 通过全部四道安全门禁，正式删除并统计真实释放字节
  let reclaimedBytes = postSnapshot.totalBytes;
  const deletedPaths = [pathGuard.resolvedPath];
  fs.rmSync(pathGuard.resolvedPath, { recursive: true, force: true });

  // 同步清理本次流程生成的临时打包产物（如临时 ZIP）
  for (const extra of extraArtifactsToDelete || []) {
    if (!extra) continue;
    const extraResolved = path.resolve(String(extra));
    if (extraResolved === pathGuard.resolvedPath || !fs.existsSync(extraResolved)) continue;
    const extraGuard = assertSafeLocalDeleteTarget(extraResolved, { protectedRoots });
    if (extraGuard.safe) {
      const st = fs.statSync(extraResolved);
      if (st.isFile()) reclaimedBytes += st.size;
      fs.rmSync(extraResolved, { recursive: true, force: true });
      deletedPaths.push(extraResolved);
    }
  }

  // 可选向上清理已变空的子目录（止步于热文件夹根或受保护目录）
  const cleanedEmptyDirs = [];
  if (cleanupEmptyDirs) {
    const stopBoundary = stopCleanupAtDir ? normalizePathForCompare(stopCleanupAtDir) : '';
    let currDir = path.dirname(pathGuard.resolvedPath);
    for (let depth = 0; depth < 6; depth++) {
      if (!currDir || !fs.existsSync(currDir)) break;
      if (stopBoundary && normalizePathForCompare(currDir) === stopBoundary) break;
      const dirGuard = assertSafeLocalDeleteTarget(currDir, { protectedRoots });
      if (!dirGuard.safe) break;
      try {
        const entries = fs.readdirSync(currDir);
        if (entries.length === 0) {
          fs.rmdirSync(currDir);
          cleanedEmptyDirs.push(currDir);
          currDir = path.dirname(currDir);
        } else {
          break;
        }
      } catch {
        break;
      }
    }
  }

  return {
    deleted: true,
    code: 'LOCAL_DELETED_VERIFIED',
    reclaimedBytes,
    deletedFilesCount: postSnapshot.files.length,
    deletedPaths,
    cleanedEmptyDirs,
    remoteReceipts: receipts,
  };
}

/** 读取指定目录所在磁盘分区的真实剩余空间（使用 Node 原生 fs.statfsSync） */
export function getDiskSpaceStats(targetDir) {
  const candidate = path.resolve(String(targetDir || process.cwd()));
  let probePath = candidate;
  while (probePath && !fs.existsSync(probePath)) {
    const parent = path.dirname(probePath);
    if (parent === probePath) break;
    probePath = parent;
  }
  if (!probePath || !fs.existsSync(probePath)) {
    probePath = process.cwd();
  }
  try {
    const s = fs.statfsSync(probePath);
    const bsize = Number(s.bsize || 4096);
    const totalBytes = Number(s.blocks || 0) * bsize;
    const freeBytes = Number(s.bavail ?? s.bfree ?? 0) * bsize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usagePercent = totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10) : 0;
    return {
      ok: true,
      path: probePath,
      totalBytes,
      usedBytes,
      freeBytes,
      usagePercent,
    };
  } catch (err) {
    return {
      ok: false,
      path: probePath,
      totalBytes: 0,
      usedBytes: 0,
      freeBytes: 0,
      usagePercent: 0,
      error: String(err?.message || err),
    };
  }
}

/** CRC32 查找表（供原生 ZIP 打包器使用） */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Buffer(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 高风险 .mkv 伪装母号封禁警示文案 */
export const MKV_DISGUISE_RISK_WARNING =
  '【母号封禁高风险警示】将加密压缩包伪装为 .mkv 视频后缀属于高危对抗手段，一旦被夸克/百度/阿里视频转码抽帧识破，极易直接连坐封禁分享母号！默认严禁开启；若确需对极易被吞小号测试使用，请绝勿使用个人主力号或高权重结算母号！';

function createZipCryptoState(password = '') {
  let k0 = 0x12345678;
  let k1 = 0x23456789;
  let k2 = 0x34567890;
  const updateKeys = (byteVal) => {
    const b = byteVal & 0xff;
    k0 = (CRC32_TABLE[(k0 ^ b) & 0xff] ^ (k0 >>> 8)) >>> 0;
    k1 = (Math.imul((k1 + (k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    k2 = (CRC32_TABLE[(k2 ^ (k1 >>> 24)) & 0xff] ^ (k2 >>> 8)) >>> 0;
  };
  const streamByte = () => {
    const temp = ((k2 | 2) & 0xffff) >>> 0;
    return (Math.imul(temp, temp ^ 1) >>> 8) & 0xff;
  };
  const pwdBuf = Buffer.from(String(password || ''), 'utf8');
  for (let i = 0; i < pwdBuf.length; i++) {
    updateKeys(pwdBuf[i]);
  }
  return { updateKeys, streamByte };
}

/**
 * 纯原生 PKWARE Traditional ZipCrypto 加密器（兼容 WinRAR / 7-Zip / Bandizip / macOS / Windows，零外部依赖）。
 * 第 12 字节按 PKWARE APPNOTE 标准写入 (crc32 >>> 24) & 0xff 供解压器校验密码正确性。
 */
export function zipCryptoEncryptBuffer(payloadBuf, password, crc32Val, headerRand11 = null) {
  const state = createZipCryptoState(password);
  const rand11 =
    Buffer.isBuffer(headerRand11) && headerRand11.length === 11
      ? headerRand11
      : crypto.randomBytes(11);
  const checkByte = (Number(crc32Val) >>> 24) & 0xff;
  const out = Buffer.allocUnsafe(12 + payloadBuf.length);

  for (let i = 0; i < 11; i++) {
    const pt = rand11[i];
    const k = state.streamByte();
    out[i] = pt ^ k;
    state.updateKeys(pt);
  }
  {
    const pt = checkByte;
    const k = state.streamByte();
    out[11] = pt ^ k;
    state.updateKeys(pt);
  }
  for (let i = 0; i < payloadBuf.length; i++) {
    const pt = payloadBuf[i];
    const k = state.streamByte();
    out[12 + i] = pt ^ k;
    state.updateKeys(pt);
  }
  return out;
}

/**
 * 纯原生 PKWARE Traditional ZipCrypto 解密器（供自检与单元测试闭环校验密码及数据完整性）。
 */
export function zipCryptoDecryptBuffer(cipherBuf, password, expectedCrc32 = null) {
  if (!Buffer.isBuffer(cipherBuf) || cipherBuf.length < 12) {
    throw new Error('ZipCrypto 数据长度不足 12 字节');
  }
  const state = createZipCryptoState(password);
  const header = Buffer.allocUnsafe(12);
  for (let i = 0; i < 12; i++) {
    const k = state.streamByte();
    const pt = cipherBuf[i] ^ k;
    state.updateKeys(pt);
    header[i] = pt;
  }
  if (expectedCrc32 !== null && expectedCrc32 !== undefined) {
    const expectedCheck = (Number(expectedCrc32) >>> 24) & 0xff;
    if (header[11] !== expectedCheck) {
      const err = new Error('ZIP 密码错误（CRC 校验字节不匹配）');
      err.code = 'ZIP_WRONG_PASSWORD';
      throw err;
    }
  }
  const plainPayload = Buffer.allocUnsafe(cipherBuf.length - 12);
  for (let i = 12; i < cipherBuf.length; i++) {
    const k = state.streamByte();
    const pt = cipherBuf[i] ^ k;
    state.updateKeys(pt);
    plainPayload[i - 12] = pt;
  }
  return plainPayload;
}

const CATEGORY_DEFAULT_FOLDER = Object.freeze({
  video_series: '视频合集',
  ppt: 'PPT模板',
  courseware: '教学课件',
  document: '文档资料',
  toolkit: '工具软件',
  archive: '压缩归档',
  image: '图片素材',
  audio: '音频资料',
  other: '通用资料',
});

/** 从单文件名或剧集名智能剥离集数/分辨率后缀，提取公共系列主标题（供热文件夹归类与云盘智能整理共用） */
export function extractSeriesBaseName(rawName = '', { isDir = false } = {}) {
  let name = String(rawName || '').trim();
  if (!name) return '';
  if (!isDir) {
    const ext = path.extname(name);
    if (ext && ext.length <= 12) name = name.slice(0, -ext.length);
  }
  // 去掉常见压制/画质括号噪声
  name = name
    .replace(/[\[【(（]\s*(?:4K|8K|2160P|1080P|720P|HDR|HEVC|H\.?26[45]|WEB-?DL|BluRay|BD|HD|国语|中字|双语|字幕|完结|全集|无删减|高清|超清)\s*[\]】)）]/gi, ' ')
    .replace(/\b(?:4K|8K|2160P|1080P|720P|WEB-?DL|BluRay|HEVC|H\.?26[45]|AAC|FLAC)\b/gi, ' ')
    .trim();

  // 剥离尾部常见分集/分讲/分节序号
  const epPatterns = [
    /[\s._\-·•]*第\s*\d{1,4}\s*[集话期讲章节回课部季卷].*$/i,
    /[\s._\-·•]*S\d{1,2}\s*[._\-]?\s*E\d{1,4}.*$/i,
    /[\s._\-·•]*(?:EP|E|Part|Ch|Chapter|Lesson|Vol|Lecture|P)\s*[._\-]?\s*\d{1,4}(?:[\s._\-].*)?$/i,
    /[\s._\-·•]+(?:上|中|下|前篇|后篇|番外|先导片|预告|花絮)$/i,
    /[\s._\-·•]+\d{1,4}$/,
    /\s*[(\[【（]\s*\d{1,4}\s*[)\]】）]$/,
  ];
  let stripped = name;
  let matchedEpisode = false;
  for (let round = 0; round < 3; round++) {
    let changed = false;
    for (const re of epPatterns) {
      const next = stripped.replace(re, '').trim();
      if (next && next !== stripped) {
        stripped = next;
        matchedEpisode = true;
        changed = true;
      }
    }
    if (!changed) break;
  }

  stripped = stripped.replace(/[\s._\-·•【】\[\]()（）]+$/g, '').replace(/^[\s._\-·•]+/g, '').trim();
  if (!matchedEpisode) return '';
  if (stripped.length < 2 || /^\d+$/.test(stripped)) return '';
  return stripped.slice(0, 80);
}

/**
 * 热文件夹智能归档目录名推导：
 * 1. 若位于 hotFolderRoot/<子目录>/... 下，直接复用顶级子目录名（如「凡人修仙传」）；
 * 2. 若散落在热文件夹根目录且带分集特征，自动剥离集数归入系列主标题文件夹；
 * 3. 若本身是目录直接取目录名；否则回退到品类中文目录（如「视频合集」/「文档资料」）。
 */
export function inferArchiveFolderName(filePath = '', hotFolderRoot = '') {
  const cleanTarget = String(filePath || '').trim();
  if (!cleanTarget) return '通用资料';
  const sanitizeSeg = (s) =>
    String(s || '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .trim()
      .slice(0, 80);

  let isDir = false;
  try {
    if (fs.existsSync(cleanTarget)) isDir = fs.statSync(cleanTarget).isDirectory();
  } catch {
    isDir = false;
  }

  const cleanRoot = String(hotFolderRoot || '').trim();
  if (cleanRoot) {
    const rel = path.relative(path.resolve(cleanRoot), path.resolve(cleanTarget));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const segs = rel.split(/[\\/]+/).filter(Boolean);
      if (segs.length >= 2) {
        const topDir = sanitizeSeg(segs[0]);
        if (topDir) return topDir;
      }
      if (segs.length === 1 && isDir) {
        const selfDir = sanitizeSeg(segs[0]);
        if (selfDir) return selfDir;
      }
    }
  }

  const baseName = path.basename(cleanTarget);
  if (isDir) {
    return sanitizeSeg(baseName) || '通用资料';
  }
  const series = extractSeriesBaseName(baseName, { isDir: false });
  if (series) return sanitizeSeg(series);
  const cat = classifyFileCategory(cleanTarget);
  return CATEGORY_DEFAULT_FOLDER[cat] || '通用资料';
}

/** 分类单个文件所属品类 */
export function classifyFileCategory(filePath) {
  const name = path.basename(String(filePath || ''));
  const ext = path.extname(name).toLowerCase();
  if (PPT_EXTS.has(ext)) return 'ppt';
  if (VIDEO_EXTS.has(ext)) return 'video_series';
  if (ARCHIVE_EXTS.has(ext)) return 'archive';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (/(课件|教案|讲义|习题|试卷|真题|教材)/i.test(name)) return 'courseware';
  if (DOC_EXTS.has(ext)) return 'document';
  if (TOOLKIT_EXTS.has(ext)) return 'toolkit';
  return 'other';
}

/** 扫描本地目录或文件：产出全品类分布、待清洗广告文件、多集视频分组 */
export function scanLocalTarget(targetPath, { extraAdPatterns = [], maxFiles = 5000 } = {}) {
  const resolved = path.resolve(String(targetPath || '').trim());
  if (!resolved || !fs.existsSync(resolved)) {
    throw new Error(`目标本地路径不存在: ${targetPath}`);
  }
  const rootStat = fs.statSync(resolved);
  const files = [];
  const adCandidates = [];
  const categoryStats = {
    courseware: 0,
    ppt: 0,
    document: 0,
    toolkit: 0,
    video_series: 0,
    archive: 0,
    image: 0,
    audio: 0,
    other: 0,
  };
  const videosByDir = new Map();
  let totalSizeBytes = 0;

  const inspectFile = (fullPath) => {
    if (files.length >= maxFiles) return;
    const st = fs.statSync(fullPath);
    if (!st.isFile()) return;
    const relPath = rootStat.isDirectory() ? path.relative(resolved, fullPath).replace(/\\/g, '/') : path.basename(fullPath);
    const fileName = path.basename(fullPath);
    const ext = path.extname(fileName).toLowerCase();
    const isAd = isCloudAdFileName(fileName, extraAdPatterns);
    const category = classifyFileCategory(fullPath);

    const record = {
      path: fullPath,
      relPath,
      name: fileName,
      ext,
      sizeBytes: st.size,
      mtime: st.mtime.toISOString(),
      category,
      isAd,
    };
    files.push(record);
    totalSizeBytes += st.size;
    categoryStats[category] = (categoryStats[category] || 0) + 1;

    if (isAd) {
      adCandidates.push({
        path: fullPath,
        relPath,
        name: fileName,
        sizeBytes: st.size,
        reason: '匹配常见引流/广告/声明文件规则',
      });
    }
    if (VIDEO_EXTS.has(ext) && !isAd) {
      const dirKey = path.dirname(fullPath);
      if (!videosByDir.has(dirKey)) videosByDir.set(dirKey, []);
      videosByDir.get(dirKey).push(record);
    }
  };

  if (rootStat.isFile()) {
    inspectFile(resolved);
  } else if (rootStat.isDirectory()) {
    const walk = (dir) => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (files.length >= maxFiles) break;
        if (ent.name === '.heyang_trash' || ent.name === '.git' || ent.name === 'node_modules') continue;
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile()) inspectFile(full);
      }
    };
    walk(resolved);
  }

  // 生成多集视频序列分组（同目录 >= 2 个视频文件即视为可合并合集）
  const videoSeriesGroups = [];
  const naturalCmp = (a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
  for (const [dirPath, list] of videosByDir.entries()) {
    list.sort(naturalCmp);
    if (list.length >= 2) {
      videoSeriesGroups.push({
        dirPath,
        seriesName: path.basename(dirPath),
        episodeCount: list.length,
        totalSizeBytes: list.reduce((s, f) => s + f.sizeBytes, 0),
        files: list.map((f) => ({ path: f.path, name: f.name, sizeBytes: f.sizeBytes })),
      });
    }
  }

  // 推断主品类
  let primaryCategory = 'other';
  const baseName = path.basename(resolved);
  if (/(课件|教案|网课|训练营|讲义)/i.test(baseName)) {
    primaryCategory = 'courseware';
  } else {
    const sorted = Object.entries(categoryStats).sort((a, b) => b[1] - a[1]);
    if (sorted[0] && sorted[0][1] > 0) primaryCategory = sorted[0][0];
  }

  return {
    targetPath: resolved,
    name: baseName,
    isDirectory: rootStat.isDirectory(),
    primaryCategory,
    totalFiles: files.length,
    totalSizeBytes,
    categoryStats,
    adCandidates,
    videoSeriesGroups,
    files: files.slice(0, 500),
    truncated: files.length > 500,
  };
}

/** 清洗本地广告文件（默认安全移至 .heyang_trash，不误伤正常文件） */
export function cleanLocalAdFiles({ targetPath, files = null, mode = 'quarantine', extraAdPatterns = [] } = {}) {
  const resolved = path.resolve(String(targetPath || '').trim());
  const candidates =
    Array.isArray(files) && files.length > 0
      ? files.map((f) => (typeof f === 'string' ? path.resolve(f) : path.resolve(f.path)))
      : scanLocalTarget(resolved, { extraAdPatterns }).adCandidates.map((c) => c.path);

  const rootDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
  const trashDir = path.join(rootDir, '.heyang_trash');
  const cleaned = [];
  const errors = [];

  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    try {
      if (mode === 'delete') {
        fs.unlinkSync(filePath);
        cleaned.push({ path: filePath, action: 'deleted' });
      } else {
        fs.mkdirSync(trashDir, { recursive: true });
        const dest = path.join(trashDir, `${Date.now()}_${path.basename(filePath)}`);
        fs.renameSync(filePath, dest);
        cleaned.push({ path: filePath, movedTo: dest, action: 'quarantined' });
      }
    } catch (err) {
      errors.push({ path: filePath, error: String(err?.message || err) });
    }
  }

  return { ok: errors.length === 0, mode, cleanedCount: cleaned.length, cleaned, errors, trashDir: mode === 'quarantine' ? trashDir : '' };
}

/** 内置零依赖 32-bit ZIP 安全体积上限（1.8 GiB），超限自动切换或提示安装 7-Zip，彻底杜绝 2 GiB Buffer 崩溃 */
export const MAX_NATIVE_ZIP_BYTES = Math.floor(1.8 * 1024 * 1024 * 1024);

/** 将时间戳转换为合法的 MS-DOS 16-bit modTime / modDate（避免 0 值导致 Python zipfile 解析出 1980-00-00 报错） */
export function toDosDateTime(dateInput = Date.now()) {
  const dt =
    dateInput instanceof Date
      ? dateInput
      : new Date(Number.isFinite(Number(dateInput)) ? Number(dateInput) : Date.now());
  const validDt = Number.isNaN(dt.getTime()) ? new Date() : dt;
  const year = Math.max(1980, Math.min(2107, validDt.getFullYear()));
  const month = Math.max(1, Math.min(12, validDt.getMonth() + 1));
  const day = Math.max(1, Math.min(31, validDt.getDate()));
  const hours = Math.max(0, Math.min(23, validDt.getHours()));
  const minutes = Math.max(0, Math.min(59, validDt.getMinutes()));
  const seconds = Math.max(0, Math.min(29, Math.floor(validDt.getSeconds() / 2)));
  const dosTime = ((hours << 11) | (minutes << 5) | seconds) & 0xffff;
  const dosDate = (((year - 1980) << 9) | (month << 5) | day) & 0xffff;
  return { dosTime, dosDate };
}

function scanCleanSourceEntries(resolvedSrc, { excludeAdFiles = true, extraAdPatterns = [], ignorePath = '' } = {}) {
  const st = fs.statSync(resolvedSrc);
  if (st.isFile()) {
    return {
      isFile: true,
      totalBytes: st.size,
      entries: [{ fullPath: resolvedSrc, relPath: path.basename(resolvedSrc), size: st.size, mtimeMs: st.mtimeMs }],
    };
  }
  const entries = [];
  let totalBytes = 0;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.heyang_trash' || ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ignorePath && full === ignorePath) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        if (excludeAdFiles && isCloudAdFileName(ent.name, extraAdPatterns)) continue;
        const fst = fs.statSync(full);
        const rel = path.relative(resolvedSrc, full).replace(/\\/g, '/');
        entries.push({ fullPath: full, relPath: rel, size: fst.size, mtimeMs: fst.mtimeMs });
        totalBytes += fst.size;
      }
    }
  };
  walk(resolvedSrc);
  return { isFile: false, totalBytes, entries };
}

/**
 * 纯原生 Node.js 标准 ZIP 归档器（Deflate + UTF-8 文件名 + CRC32 + 合法 DOS 时间戳 + 可选 ZipCrypto 密码加密，零外部依赖）。
 * - 入口严格判空（杜绝 path.resolve('') 误打包 process.cwd()）；
 * - 单文件或累计 ≥1.8 GiB 时主动抛 ZIP_SIZE_LIMIT_EXCEEDED，杜绝 >2GiB ERR_FS_FILE_TOO_LARGE 崩溃；
 * - 流式 fd 写出归档，不将整包拼成超大单 Buffer。
 */
export function createZipArchive({
  sourcePath,
  outputZipPath = '',
  excludeAdFiles = true,
  extraAdPatterns = [],
  extraEntries = [],
  password = '',
  maxZipBytes = MAX_NATIVE_ZIP_BYTES,
} = {}) {
  const rawSource = String(sourcePath ?? '').trim();
  if (!rawSource) {
    const err = new Error('打包源路径不能为空');
    err.code = 'SOURCE_REQUIRED';
    throw err;
  }
  const resolvedSrc = path.resolve(rawSource);
  if (!fs.existsSync(resolvedSrc)) {
    const err = new Error(`打包源路径不存在: ${sourcePath}`);
    err.code = 'SOURCE_NOT_FOUND';
    throw err;
  }
  const outPath = path.resolve(
    outputZipPath || path.join(path.dirname(resolvedSrc), `${path.basename(resolvedSrc, path.extname(resolvedSrc))}_archive.zip`)
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const zipPassword = String(password || '');
  const isEncrypted = zipPassword.length > 0;
  const effectiveMaxBytes =
    Number.isFinite(Number(maxZipBytes)) && Number(maxZipBytes) > 0
      ? Math.trunc(Number(maxZipBytes))
      : MAX_NATIVE_ZIP_BYTES;

  const entries = [];
  const usedZipNames = new Set();

  // 优先附加用户显式指定的可控品牌配套件条目（豁免第三方去广告过滤，不修改原始源目录）
  for (const extra of Array.isArray(extraEntries) ? extraEntries : []) {
    if (!extra || !extra.fullPath || !extra.zipName) continue;
    const extraFull = path.resolve(String(extra.fullPath));
    const cleanZipName = String(extra.zipName).replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!cleanZipName || !fs.existsSync(extraFull)) continue;
    const est = fs.statSync(extraFull);
    if (!est.isFile()) continue;
    if (usedZipNames.has(cleanZipName.toLowerCase())) continue;
    usedZipNames.add(cleanZipName.toLowerCase());
    entries.push({ fullPath: extraFull, zipName: cleanZipName, size: est.size, mtimeMs: est.mtimeMs });
  }

  const scanned = scanCleanSourceEntries(resolvedSrc, { excludeAdFiles, extraAdPatterns, ignorePath: outPath });
  for (const item of scanned.entries) {
    if (usedZipNames.has(item.relPath.toLowerCase())) continue;
    usedZipNames.add(item.relPath.toLowerCase());
    entries.push({ fullPath: item.fullPath, zipName: item.relPath, size: item.size, mtimeMs: item.mtimeMs });
  }

  let totalUncompressedBytes = 0;
  for (const entry of entries) {
    totalUncompressedBytes += entry.size;
    if (entry.size >= effectiveMaxBytes || totalUncompressedBytes >= effectiveMaxBytes) {
      const err = new Error(
        `内置零依赖 ZIP 归档体积已超过安全上限（${(effectiveMaxBytes / 1024 ** 3).toFixed(2)} GiB），大体积合集请使用 7-Zip (.7z) 模式打包`
      );
      err.code = 'ZIP_SIZE_LIMIT_EXCEEDED';
      throw err;
    }
  }

  const centralParts = [];
  let offset = 0;
  const gpFlags = isEncrypted ? (0x0800 | 0x0001) : 0x0800;
  const outFd = fs.openSync(outPath, 'w');
  let totalWrittenBytes = 0;

  try {
    for (const entry of entries) {
      const rawData = fs.readFileSync(entry.fullPath);
      const compressed = zlib.deflateRawSync(rawData, { level: 6 });
      const useDeflate = compressed.length < rawData.length;
      const rawPayload = useDeflate ? compressed : rawData;
      const method = useDeflate ? 8 : 0;
      const crc = crc32Buffer(rawData);
      const payload = isEncrypted ? zipCryptoEncryptBuffer(rawPayload, zipPassword, crc) : rawPayload;
      const nameBuf = Buffer.from(entry.zipName, 'utf8');
      const { dosTime, dosDate } = toDosDateTime(entry.mtimeMs || Date.now());

      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4); // version needed
      localHeader.writeUInt16LE(gpFlags, 6); // UTF-8 (+ Encrypted bit 0)
      localHeader.writeUInt16LE(method, 8);
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(payload.length, 18);
      localHeader.writeUInt32LE(rawData.length, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28);

      fs.writeSync(outFd, localHeader);
      fs.writeSync(outFd, nameBuf);
      fs.writeSync(outFd, payload);

      const centralHeader = Buffer.alloc(46);
      centralHeader.writeUInt32LE(0x02014b50, 0);
      centralHeader.writeUInt16LE(20, 4);
      centralHeader.writeUInt16LE(20, 6);
      centralHeader.writeUInt16LE(gpFlags, 8); // UTF-8 (+ Encrypted bit 0)
      centralHeader.writeUInt16LE(method, 10);
      centralHeader.writeUInt16LE(dosTime, 12);
      centralHeader.writeUInt16LE(dosDate, 14);
      centralHeader.writeUInt32LE(crc, 16);
      centralHeader.writeUInt32LE(payload.length, 20);
      centralHeader.writeUInt32LE(rawData.length, 24);
      centralHeader.writeUInt16LE(nameBuf.length, 28);
      centralHeader.writeUInt16LE(0, 30);
      centralHeader.writeUInt16LE(0, 32);
      centralHeader.writeUInt16LE(0, 34);
      centralHeader.writeUInt16LE(0, 36);
      centralHeader.writeUInt32LE(0, 38);
      centralHeader.writeUInt32LE(offset, 42);

      centralParts.push(centralHeader, nameBuf);
      offset += localHeader.length + nameBuf.length + payload.length;
    }

    const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    for (const part of centralParts) {
      fs.writeSync(outFd, part);
    }
    fs.writeSync(outFd, eocd);
    totalWrittenBytes = offset + centralSize + eocd.length;
  } finally {
    fs.closeSync(outFd);
  }

  return {
    ok: true,
    outputZipPath: outPath,
    entryCount: entries.length,
    sizeBytes: totalWrittenBytes,
    encrypted: isEncrypted,
  };
}

/** 自动探测 7-Zip 二进制（优先 7Z_BIN > 随包 bin/ > data/bin/ > 系统 PATH > 标准 Program Files 位置） */
export async function detect7zBinary({ execFileFn = execFileAsync, rootDir = REPO_ROOT, dataDir = '' } = {}) {
  const isWin = process.platform === 'win32';
  const resolvedRoot = path.resolve(rootDir || REPO_ROOT);
  const resolvedData = dataDir ? path.resolve(dataDir) : path.join(resolvedRoot, 'data');
  const candidates = [];

  const envBin = String(process.env.SEVENZIP_BIN || process.env['7Z_BIN'] || '').trim();
  if (envBin) candidates.push({ bin: envBin, source: 'env' });

  for (const name of isWin ? ['7z.exe', '7za.exe'] : ['7z', '7za', '7zz']) {
    const bundled = path.join(resolvedRoot, 'bin', name);
    if (fs.existsSync(bundled)) candidates.push({ bin: bundled, source: 'bundled' });
    const priv = path.join(resolvedData, 'bin', name);
    if (fs.existsSync(priv)) candidates.push({ bin: priv, source: 'private' });
  }
  for (const name of isWin ? ['7z.exe', '7za.exe'] : ['7z', '7za', '7zz']) {
    candidates.push({ bin: name, source: 'path' });
  }
  if (isWin) {
    const commonWin = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', '7-Zip', '7z.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', '7-Zip', '7z.exe'),
    ];
    for (const c of commonWin) {
      if (fs.existsSync(c)) candidates.push({ bin: c, source: 'common' });
    }
  } else {
    for (const c of ['/opt/homebrew/bin/7z', '/opt/homebrew/bin/7zz', '/usr/local/bin/7z', '/usr/bin/7z']) {
      if (fs.existsSync(c)) candidates.push({ bin: c, source: 'common' });
    }
  }

  const seen = new Set();
  for (const item of candidates) {
    const key = isWin ? item.bin.toLowerCase() : item.bin;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const { stdout } = await execFileFn(item.bin, ['i'], {
        shell: false,
        windowsHide: true,
        timeout: 4000,
      });
      const firstLine = String(stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) || '7-Zip';
      return { installed: true, binary: item.bin, version: firstLine, source: item.source };
    } catch {
      // try next
    }
  }
  return { installed: false, binary: '', version: '', source: '' };
}

/** 生成《初次下载使用说明.txt》引导文本（防网盘在线解压吞链 + 分卷/双层密码/后缀改回指引） */
export function buildRepackageReadmeText({
  title = '',
  format = 'zip',
  password = '',
  doubleLayerPassword = '',
  innerArchiveName = '',
  disguiseMkv = false,
  originalExt = '.zip',
  splitVolumeCount = 1,
  includeOuterPassword = true,
  customNote = '',
} = {}) {
  const lines = [
    '====================================================',
    `《初次下载使用说明》${title ? ` · ${title}` : ''}`,
    '====================================================',
    '',
    '【重要防失效铁律：严禁在网盘内直接在线解压！】',
    '1. 请务必先将文件完整下载到电脑或手机本地，再使用解压软件打开；',
    '   在网盘网页或 App 内直接点击“在线解压/在线播放”不仅会报错，还会直接导致资源被系统和谐失效！',
    '2. 推荐免费无广告解压工具：',
    '   - 电脑端（Windows / macOS）：7-Zip 或 Bandizip',
    '   - 手机端（Android / iOS）：ZArchiver 或 解压专家',
  ];

  let stepIdx = 3;
  if (disguiseMkv) {
    lines.push(
      `${stepIdx++}. 【改回真实后缀】本文件启用了防吞保护后缀（.mkv），下载到本地后，请先重命名把末尾的“.mkv”改回“${originalExt || `.${format}`}”，再右键解压（切勿用视频播放器直接打开）！`
    );
  }
  if (splitVolumeCount > 1) {
    lines.push(
      `${stepIdx++}. 【多卷合并解压】本资源较大，已切分为 ${splitVolumeCount} 个分卷（.001 ~ .${String(splitVolumeCount).padStart(3, '0')}）。请将同目录下全部分卷完整下载到同一个本地文件夹后，用 7-Zip / Bandizip 直接右键打开第一个“.001”文件即可自动合并解压！`
    );
  }
  if (includeOuterPassword && password) {
    lines.push(`${stepIdx++}. 【外层解压密码】：${password}`);
  }
  if (doubleLayerPassword) {
    lines.push(
      `${stepIdx++}. 【内层核心包解压密码】解压外层后会看到内层包${innerArchiveName ? `（${innerArchiveName}）` : ''}，请继续用密码「${doubleLayerPassword}」解压即可获得完整原文件。`
    );
  }
  if (customNote && String(customNote).trim()) {
    lines.push('', '【补充说明】', String(customNote).trim());
  }
  lines.push('', '祝您使用愉快！');
  return lines.join('\r\n');
}

/**
 * 8MB 流式文件分卷器（0 全量 readFileSync，峰值内存 ≤ 8MB，原生支持 10GB–50GB+ 超大归档切分 .001/.002）。
 */
export function splitFileIntoVolumes(filePath, volumeBytes) {
  const chunkLimit = Math.max(64 * 1024, Math.trunc(Number(volumeBytes) || 0));
  const stat = fs.statSync(filePath);
  if (stat.size <= chunkLimit) {
    return [filePath];
  }
  const STREAM_BUF_SIZE = Math.min(8 * 1024 * 1024, chunkLimit);
  const ioBuf = Buffer.allocUnsafe(STREAM_BUF_SIZE);
  const volumePaths = [];
  const inFd = fs.openSync(filePath, 'r');
  let remainingTotal = stat.size;
  let readOffset = 0;
  let partIdx = 1;
  try {
    while (remainingTotal > 0) {
      const volSize = Math.min(chunkLimit, remainingTotal);
      const volPath = `${filePath}.${String(partIdx).padStart(3, '0')}`;
      volumePaths.push(volPath);
      const outFd = fs.openSync(volPath, 'w');
      let writtenForVol = 0;
      try {
        while (writtenForVol < volSize) {
          const toRead = Math.min(STREAM_BUF_SIZE, volSize - writtenForVol);
          const bytesRead = fs.readSync(inFd, ioBuf, 0, toRead, readOffset);
          if (bytesRead <= 0) break;
          fs.writeSync(outFd, ioBuf, 0, bytesRead);
          readOffset += bytesRead;
          writtenForVol += bytesRead;
          remainingTotal -= bytesRead;
        }
      } finally {
        fs.closeSync(outFd);
      }
      partIdx += 1;
    }
  } finally {
    fs.closeSync(inFd);
  }
  fs.unlinkSync(filePath);
  return volumePaths;
}

/**
 * 金风细雨楼利器 ③：可选防吞链本地重打包器
 * - 支持带密压缩（ZIP 原生零依赖 / 7z 自动探测加密文件名 `-mhe=on`）；
 * - 支持双层嵌套密码（外层包 + 内层带密包，7z 双层自动剥除 outer_payload 外壳）；
 * - 支持 ≥10GB 超大包流式自动分卷（7z 原生 `-v` 或 8MB 流式 `.001/.002` 切分，>1.8 GiB 自动优先 7z）；
 * - 自动生成《初次下载使用说明.txt》（既内嵌到外层包，也可输出同级伴随说明文件）；
 * - 高风险 `.mkv` 后缀伪装默认关闭，且未传 `confirmMkvRisk: true` 时强制硬拦截并提示母号封禁风险！
 */
export async function repackageLocalTarget({
  sourcePath,
  outputDir = '',
  archiveName = '',
  format = 'zip',
  password = '',
  doubleLayerPassword = '',
  splitVolumeBytes = 0,
  generateReadme = true,
  includeOuterPasswordInSidecar = false,
  readmeCustomNote = '',
  excludeAdFiles = true,
  extraAdPatterns = [],
  disguiseMkv = false,
  confirmMkvRisk = false,
  allowZipFallback = true,
  maxZipBytes = MAX_NATIVE_ZIP_BYTES,
  execFileFn = execFileAsync,
  rootDir = REPO_ROOT,
  dataDir = '',
} = {}) {
  const rawSource = String(sourcePath ?? '').trim();
  if (!rawSource) {
    return { ok: false, code: 'SOURCE_REQUIRED', message: '重打包源路径不能为空' };
  }
  const resolvedSrc = path.resolve(rawSource);
  if (!fs.existsSync(resolvedSrc)) {
    return { ok: false, code: 'SOURCE_NOT_FOUND', message: `重打包源路径不存在: ${sourcePath}` };
  }

  // 安全红线：.mkv 伪装默认关闭，显式开启但未确认母号封禁风险时硬拦截！
  if (disguiseMkv === true && confirmMkvRisk !== true) {
    return {
      ok: false,
      code: 'MKV_DISGUISE_RISK_UNCONFIRMED',
      disguisedAsMkv: false,
      riskWarning: MKV_DISGUISE_RISK_WARNING,
      message: `${MKV_DISGUISE_RISK_WARNING}（如需继续，请显式传入 confirmMkvRisk: true）`,
    };
  }

  const effectiveMaxZipBytes =
    Number.isFinite(Number(maxZipBytes)) && Number(maxZipBytes) > 0
      ? Math.trunc(Number(maxZipBytes))
      : MAX_NATIVE_ZIP_BYTES;
  const sourceScan = scanCleanSourceEntries(resolvedSrc, { excludeAdFiles, extraAdPatterns });
  if (sourceScan.entries.length === 0) {
    return { ok: false, code: 'EMPTY_CLEAN_PAYLOAD', message: '去广告过滤后没有可打包的有效文件' };
  }
  const exceedsNativeZip =
    sourceScan.totalBytes >= effectiveMaxZipBytes ||
    sourceScan.entries.some((e) => e.size >= effectiveMaxZipBytes);

  const requestedFormat = String(format || 'zip').trim().toLowerCase() === '7z' ? '7z' : 'zip';
  let effectiveFormat = requestedFormat;
  const warnings = [];
  let sevenZip = { installed: false, binary: '' };

  if (requestedFormat === '7z' || exceedsNativeZip) {
    sevenZip = await detect7zBinary({ execFileFn, rootDir, dataDir });
    if (exceedsNativeZip) {
      if (sevenZip.installed) {
        if (effectiveFormat !== '7z') {
          effectiveFormat = '7z';
          warnings.push('源资源超过内置 ZIP 安全上限（1.8 GiB），已自动切换为 7-Zip (.7z) 大合集引擎。');
        }
      } else {
        return {
          ok: false,
          code: 'ZIP_SIZE_LIMIT_EXCEEDED',
          totalSourceBytes: sourceScan.totalBytes,
          maxZipBytes: effectiveMaxZipBytes,
          message: `源资源体积（${(sourceScan.totalBytes / 1024 ** 3).toFixed(2)} GiB）超过内置零依赖 ZIP 安全上限（${(effectiveMaxZipBytes / 1024 ** 3).toFixed(2)} GiB），且本机未检测到 7-Zip，请先安装 7-Zip 后再重打包超大合集。`,
        };
      }
    } else if (requestedFormat === '7z' && !sevenZip.installed) {
      if (!allowZipFallback) {
        return {
          ok: false,
          code: 'SEVENZIP_NOT_INSTALLED',
          message: '本机未检测到 7-Zip (7z)，无法生成 .7z 归档；请安装 7-Zip 或改用内置零依赖加密 ZIP。',
        };
      }
      effectiveFormat = 'zip';
      warnings.push('本机未检测到 7-Zip，已自动切换为内置零依赖加密 ZIP 归档。');
    }
  }

  const cleanBaseName = String(
    archiveName || path.basename(resolvedSrc, sourceScan.isFile ? path.extname(resolvedSrc) : '')
  )
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim() || '资源合集';

  const targetOutDir = path.resolve(
    outputDir || path.join(path.dirname(resolvedSrc), `${cleanBaseName}_防吞重打包`)
  );
  fs.mkdirSync(targetOutDir, { recursive: true });

  const outerPwd = String(password || '');
  const innerPwd = String(doubleLayerPassword || '');
  const useDoubleLayer = innerPwd.length > 0;
  const realExt = `.${effectiveFormat}`;
  const reqSplitBytes = Math.max(0, Math.trunc(Number(splitVolumeBytes) || 0));
  const tempWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heyang-repack-'));

  const run7zCleanDirectoryOrFile = async ({ archivePath, pwd, scan, extraFilePaths = [], splitBytesFor7z = 0 }) => {
    const args = ['a', '-t7z', '-mx=5', '-y'];
    if (pwd) {
      args.push(`-p${pwd}`, '-mhe=on');
    }
    if (splitBytesFor7z > 0) {
      args.push(`-v${splitBytesFor7z}b`);
    }
    if (scan.isFile) {
      args.push(archivePath, path.basename(resolvedSrc), ...extraFilePaths);
      await execFileFn(sevenZip.binary, args, {
        cwd: path.dirname(resolvedSrc),
        shell: false,
        windowsHide: true,
        timeout: 300000,
      });
    } else {
      const listFilePath = path.join(tempWorkDir, `7z_clean_list_${Date.now()}.txt`);
      fs.writeFileSync(listFilePath, scan.entries.map((e) => e.relPath).join('\n'), 'utf8');
      args.push('-scsUTF-8', archivePath, `@${listFilePath}`, ...extraFilePaths);
      await execFileFn(sevenZip.binary, args, {
        cwd: resolvedSrc,
        shell: false,
        windowsHide: true,
        timeout: 300000,
      });
    }
  };

  try {
    let stageSourcePath = resolvedSrc;
    let innerArchiveName = '';

    if (useDoubleLayer) {
      const innerDir = path.join(tempWorkDir, 'outer_payload');
      fs.mkdirSync(innerDir, { recursive: true });
      if (effectiveFormat === '7z' && sevenZip.installed) {
        innerArchiveName = `${cleanBaseName}_核心包.7z`;
        const inner7zPath = path.join(innerDir, innerArchiveName);
        await run7zCleanDirectoryOrFile({
          archivePath: inner7zPath,
          pwd: innerPwd,
          scan: sourceScan,
        });
      } else {
        innerArchiveName = `${cleanBaseName}_核心包.zip`;
        const innerZipPath = path.join(innerDir, innerArchiveName);
        createZipArchive({
          sourcePath: resolvedSrc,
          outputZipPath: innerZipPath,
          excludeAdFiles,
          extraAdPatterns,
          password: innerPwd,
          maxZipBytes: effectiveMaxZipBytes,
        });
      }
      stageSourcePath = innerDir;
    }

    let readmeTempPath = '';
    if (generateReadme !== false) {
      readmeTempPath = path.join(tempWorkDir, '初次下载使用说明.txt');
      const insideReadme = buildRepackageReadmeText({
        title: cleanBaseName,
        format: effectiveFormat,
        password: '', // 包内说明无需重复外层密码，重点写明内层密码与防在线解压
        doubleLayerPassword: innerPwd,
        innerArchiveName,
        disguiseMkv: false,
        originalExt: realExt,
        splitVolumeCount: 1,
        includeOuterPassword: false,
        customNote: readmeCustomNote,
      });
      fs.writeFileSync(readmeTempPath, insideReadme, 'utf8');
    }

    const baseArchiveName = `${cleanBaseName}${realExt}`;
    const baseArchivePath = path.join(targetOutDir, baseArchiveName);
    // 清理旧同名归档与旧分卷残留
    for (const oldName of fs.readdirSync(targetOutDir)) {
      if (
        oldName === baseArchiveName ||
        oldName.startsWith(`${baseArchiveName}.`) ||
        oldName === `${cleanBaseName}.mkv` ||
        oldName.startsWith(`${cleanBaseName}.mkv.`)
      ) {
        try {
          fs.unlinkSync(path.join(targetOutDir, oldName));
        } catch {
          // ignore
        }
      }
    }

    const useNative7zVolumes = Boolean(effectiveFormat === '7z' && sevenZip.installed && reqSplitBytes > 0 && !disguiseMkv);

    if (effectiveFormat === '7z' && sevenZip.installed) {
      if (useDoubleLayer) {
        const args = ['a', '-t7z', '-mx=5', '-y'];
        if (outerPwd) {
          args.push(`-p${outerPwd}`, '-mhe=on');
        }
        if (useNative7zVolumes) {
          args.push(`-v${reqSplitBytes}b`);
        }
        const payloadNames = [innerArchiveName];
        if (readmeTempPath) {
          const stagedReadme = path.join(stageSourcePath, '初次下载使用说明.txt');
          fs.copyFileSync(readmeTempPath, stagedReadme);
          payloadNames.push('初次下载使用说明.txt');
        }
        args.push(baseArchivePath, ...payloadNames);
        await execFileFn(sevenZip.binary, args, {
          cwd: stageSourcePath,
          shell: false,
          windowsHide: true,
          timeout: 300000,
        });
      } else {
        await run7zCleanDirectoryOrFile({
          archivePath: baseArchivePath,
          pwd: outerPwd,
          scan: sourceScan,
          extraFilePaths: readmeTempPath ? [readmeTempPath] : [],
          splitBytesFor7z: useNative7zVolumes ? reqSplitBytes : 0,
        });
      }
    } else {
      createZipArchive({
        sourcePath: stageSourcePath,
        outputZipPath: baseArchivePath,
        excludeAdFiles: !useDoubleLayer && excludeAdFiles,
        extraAdPatterns,
        extraEntries: readmeTempPath
          ? [{ fullPath: readmeTempPath, zipName: '初次下载使用说明.txt' }]
          : [],
        password: outerPwd,
        maxZipBytes: effectiveMaxZipBytes,
      });
    }

    let outputFiles = [];
    if (useNative7zVolumes) {
      const nativeVols = fs
        .readdirSync(targetOutDir)
        .filter((n) => n.startsWith(`${baseArchiveName}.`) && /^\.\d{3,}$/.test(n.slice(baseArchiveName.length)))
        .sort()
        .map((n) => path.join(targetOutDir, n));
      if (nativeVols.length > 0) {
        outputFiles = nativeVols;
      }
    }

    if (outputFiles.length === 0) {
      let finalPrimaryPath = baseArchivePath;
      if (disguiseMkv === true && confirmMkvRisk === true) {
        const mkvPath = path.join(targetOutDir, `${cleanBaseName}.mkv`);
        if (fs.existsSync(mkvPath)) fs.unlinkSync(mkvPath);
        fs.renameSync(baseArchivePath, mkvPath);
        finalPrimaryPath = mkvPath;
        warnings.push(MKV_DISGUISE_RISK_WARNING);
      }
      outputFiles = reqSplitBytes > 0 ? splitFileIntoVolumes(finalPrimaryPath, reqSplitBytes) : [finalPrimaryPath];
    }
    let sidecarReadmePath = '';
    if (generateReadme !== false) {
      sidecarReadmePath = path.join(targetOutDir, '初次下载使用说明.txt');
      const sidecarText = buildRepackageReadmeText({
        title: cleanBaseName,
        format: effectiveFormat,
        password: includeOuterPasswordInSidecar ? outerPwd : '',
        doubleLayerPassword: includeOuterPasswordInSidecar ? innerPwd : '',
        innerArchiveName,
        disguiseMkv: Boolean(disguiseMkv && confirmMkvRisk),
        originalExt: realExt,
        splitVolumeCount: outputFiles.length,
        includeOuterPassword: Boolean(includeOuterPasswordInSidecar && outerPwd),
        customNote: readmeCustomNote,
      });
      fs.writeFileSync(sidecarReadmePath, sidecarText, 'utf8');
    }

    const totalOutputBytes = outputFiles.reduce((sum, f) => sum + (fs.existsSync(f) ? fs.statSync(f).size : 0), 0);
    return {
      ok: true,
      code: 'OK',
      outputDir: targetOutDir,
      primaryArchivePath: outputFiles[0],
      outputFiles,
      sidecarReadmePath,
      format: effectiveFormat,
      encrypted: Boolean(outerPwd || innerPwd),
      doubleLayer: useDoubleLayer,
      splitVolumeCount: outputFiles.length,
      totalSizeBytes: totalOutputBytes,
      disguisedAsMkv: Boolean(disguiseMkv && confirmMkvRisk),
      riskWarning: disguiseMkv && confirmMkvRisk ? MKV_DISGUISE_RISK_WARNING : '',
      warnings,
    };
  } finally {
    try {
      fs.rmSync(tempWorkDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/** 自动探测 FFmpeg / FFprobe（优先环境变量 > 随包 bin/ > data/bin/ > deps-paths.json > 系统 PATH > 常见通用位置，绝不硬编码个人路径） */
export async function detectFfmpegTools({ execFileFn = execFileAsync, rootDir = REPO_ROOT, dataDir = '' } = {}) {
  const isWin = process.platform === 'win32';
  const ext = isWin ? '.exe' : '';
  const resolvedRoot = path.resolve(rootDir || REPO_ROOT);
  const resolvedData = dataDir ? path.resolve(dataDir) : path.join(resolvedRoot, 'data');

  let savedPaths = {};
  try {
    const cfgPath = path.join(resolvedData, 'deps-paths.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object') savedPaths = parsed;
    }
  } catch {}

  const probeBin = async (toolKey, envVar, defaultNames) => {
    const candidates = [];
    const envVal = String(process.env[envVar] || '').trim();
    if (envVal) candidates.push({ bin: envVal, source: 'env' });

    const bundledPath = path.join(resolvedRoot, 'bin', `${toolKey}${ext}`);
    if (fs.existsSync(bundledPath)) candidates.push({ bin: bundledPath, source: 'bundled' });

    const privatePath = path.join(resolvedData, 'bin', `${toolKey}${ext}`);
    if (fs.existsSync(privatePath)) candidates.push({ bin: privatePath, source: 'private' });

    const savedVal = String(savedPaths[toolKey] || '').trim();
    if (savedVal && fs.existsSync(savedVal)) candidates.push({ bin: savedVal, source: 'saved' });

    for (const name of defaultNames) {
      candidates.push({ bin: name, source: 'path' });
    }

    const home = os.homedir();
    const commonDirs = isWin
      ? [
          path.join(home, '.local', 'bin'),
          path.join(home, 'scoop', 'shims'),
          path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'ffmpeg', 'bin'),
          path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin'),
          'C:\\ffmpeg\\bin',
          'D:\\video_tools\\ffmpeg',
        ]
      : ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local', 'bin')];

    for (const dir of commonDirs) {
      const candidate = path.join(dir, `${toolKey}${ext}`);
      if (fs.existsSync(candidate)) candidates.push({ bin: candidate, source: 'common' });
    }

    const seen = new Set();
    for (const item of candidates) {
      const bin = item.bin;
      if (!bin) continue;
      const key = isWin ? bin.toLowerCase() : bin;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const { stdout } = await execFileFn(bin, ['-version'], {
          shell: false,
          windowsHide: true,
          timeout: 5000,
        });
        const firstLine = String(stdout || '').split(/\r?\n/)[0] || '';
        const verMatch = /version\s+([^\s]+)/i.exec(firstLine);
        return {
          installed: true,
          binary: bin,
          binaryPath: bin,
          version: verMatch ? verMatch[1] : firstLine.trim(),
          source: item.source,
        };
      } catch {
        // try next
      }
    }
    return { installed: false, binary: '', binaryPath: '', version: '', source: '' };
  };

  const [ffmpeg, ffprobe] = await Promise.all([
    probeBin('ffmpeg', 'FFMPEG_BIN', isWin ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg']),
    probeBin('ffprobe', 'FFPROBE_BIN', isWin ? ['ffprobe.exe', 'ffprobe'] : ['ffprobe']),
  ]);

  return {
    ffmpeg,
    ffprobe,
    ready: ffmpeg.installed,
    installHint: ffmpeg.installed
      ? ''
      : '未检测到 ffmpeg。可运行 npm run setup-deps（或 node scripts/bootstrap-deps.mjs --install）一键自动安装便携版 FFmpeg，或手动加入系统 PATH。',
  };
}

async function probeVideoDurationSec(filePath, ffprobeBin, execFileFn = execFileAsync) {
  if (!ffprobeBin) return 0;
  try {
    const { stdout } = await execFileFn(
      ffprobeBin,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { shell: false, windowsHide: true, timeout: 10000 }
    );
    const num = Number(String(stdout || '').trim());
    return Number.isFinite(num) && num > 0 ? num : 0;
  } catch {
    return 0;
  }
}

function parseFfmpegTimeSec(line) {
  const m = /time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(String(line || ''));
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/**
 * 多集视频合并：支持无损直拼 (+faststart) 或兼容 H.264/AAC 转码，带实时进度回调与动态超时。
 */
export async function mergeVideoSeries({
  files = [],
  outputPath = '',
  mode = 'copy',
  onProgress = null,
  execFileFn = execFileAsync,
  spawnFn = spawn,
} = {}) {
  const list = (Array.isArray(files) ? files : []).map((f) => path.resolve(typeof f === 'string' ? f : f.path)).filter((p) => fs.existsSync(p));
  if (list.length < 2) {
    return { ok: false, code: 'INSUFFICIENT_VIDEOS', message: '至少需要 2 个有效本地视频文件才能合并' };
  }

  const tools = await detectFfmpegTools({ execFileFn });
  if (!tools.ffmpeg.installed) {
    return { ok: false, code: 'FFMPEG_NOT_FOUND', message: tools.installHint, tools };
  }

  const outFile = path.resolve(
    outputPath || path.join(path.dirname(list[0]), `${path.basename(path.dirname(list[0]))}_merged.mp4`)
  );
  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  // 估算总时长与动态超时
  let totalDurationSec = 0;
  if (tools.ffprobe.installed) {
    for (const f of list) {
      totalDurationSec += await probeVideoDurationSec(f, tools.ffprobe.binary, execFileFn);
    }
  }
  const totalBytes = list.reduce((s, f) => s + fs.statSync(f).size, 0);
  const dynamicTimeoutMs = Math.max(
    120_000,
    Math.min(
      3_600_000,
      mode === 'transcode'
        ? Math.round((totalDurationSec || 600) * 4000)
        : Math.round((totalBytes / (1024 * 1024)) * 1500 + 60_000)
    )
  );

  const listFile = path.join(os.tmpdir(), `heyang_concat_${Date.now()}_${Math.random().toString(16).slice(2)}.txt`);
  const concatBody = list.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
  fs.writeFileSync(listFile, concatBody, 'utf8');

  const args =
    mode === 'transcode'
      ? [
          '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22',
          '-c:a', 'aac', '-b:a', '128k',
          '-movflags', '+faststart',
          outFile,
        ]
      : [
          '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
          '-c', 'copy',
          '-movflags', '+faststart',
          outFile,
        ];

  try {
    return await new Promise((resolve) => {
      const child = spawnFn(tools.ffmpeg.binary, args, { shell: false, windowsHide: true });
      let stderrTail = '';
      let killedByTimeout = false;

      const timer = setTimeout(() => {
        killedByTimeout = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, dynamicTimeoutMs);

      child.stderr?.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stderrTail = (stderrTail + text).slice(-4000);
        const sec = parseFfmpegTimeSec(text);
        if (sec !== null && onProgress) {
          const percent = totalDurationSec > 0 ? Math.min(99, Math.round((sec / totalDurationSec) * 100)) : 50;
          onProgress({ percent, processedSec: sec, totalDurationSec });
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, code: 'FFMPEG_SPAWN_ERROR', message: sanitizeDiagnosticMessage(err?.message || err) });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (killedByTimeout) {
          resolve({ ok: false, code: 'FFMPEG_TIMEOUT', message: `视频合成超过动态超时上限 (${Math.round(dynamicTimeoutMs / 1000)}s)` });
          return;
        }
        if (code === 0 && fs.existsSync(outFile)) {
          if (onProgress) onProgress({ percent: 100, processedSec: totalDurationSec, totalDurationSec });
          resolve({
            ok: true,
            code: 'OK',
            mode,
            outputPath: outFile,
            episodeCount: list.length,
            sizeBytes: fs.statSync(outFile).size,
            durationSec: totalDurationSec,
          });
        } else {
          resolve({
            ok: false,
            code: 'FFMPEG_FAILED',
            exitCode: code,
            message: sanitizeDiagnosticMessage(stderrTail || `ffmpeg 执行失败 exit=${code}`),
          });
        }
      });
    });
  } finally {
    try {
      fs.unlinkSync(listFile);
    } catch {
      // ignore cleanup error
    }
  }
}

/** 热文件夹（Hot Folder）定时/事件监听接管服务（内置半成品后缀过滤与静默稳定期检测） */
export class HotFolderWatcher {
  constructor({ eventBus = null, onDetected = null } = {}) {
    this.eventBus = eventBus;
    this.onDetected = typeof onDetected === 'function' ? onDetected : null;
    this.watcher = null;
    this.timer = null;
    this.dir = '';
    this.enabled = false;
    this.stableSeconds = 10;
    this.deleteLocalAfterUpload = false;
    this.cleanupEmptyDirs = true;
    this.autoUpload = false;
    this.targetProviders = [];
    this._knownEntries = new Set();
    this._pendingSnapshots = new Map();
  }

  start({
    dir,
    pollIntervalSec = 15,
    stableSeconds = 10,
    deleteLocalAfterUpload = false,
    cleanupEmptyDirs = true,
    autoUpload = false,
    targetProviders = [],
    scanExisting = false,
  } = {}) {
    this.stop();
    const cleanDir = String(dir || '').trim();
    if (!cleanDir) {
      return { ok: false, enabled: false, message: '热文件夹路径为空，无法启动监听' };
    }
    const resolved = path.resolve(cleanDir);
    fs.mkdirSync(resolved, { recursive: true });
    this.dir = resolved;
    this.enabled = true;
    this.stableSeconds = Math.max(0, Number(stableSeconds ?? 10));
    this.deleteLocalAfterUpload = Boolean(deleteLocalAfterUpload);
    this.cleanupEmptyDirs = cleanupEmptyDirs !== false;
    this.autoUpload = Boolean(autoUpload);
    this.targetProviders = Array.isArray(targetProviders) ? targetProviders.filter(Boolean) : [];
    this._pendingSnapshots.clear();

    if (!scanExisting) {
      this._snapshotExisting();
    } else {
      this._knownEntries.clear();
    }

    try {
      this.watcher = fs.watch(resolved, { persistent: false }, (_eventType, filename) => {
        if (filename) this._evaluateEntry(String(filename));
      });
      this.watcher.on('error', () => {
        // 交由定时扫描兜底
      });
    } catch {
      this.watcher = null;
    }

    const intervalMs = Math.max(2000, Number(pollIntervalSec || 15) * 1000);
    this.timer = setInterval(() => this.pollOnce(), intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();

    return {
      ok: true,
      enabled: true,
      dir: resolved,
      pollIntervalSec: intervalMs / 1000,
      stableSeconds: this.stableSeconds,
      deleteLocalAfterUpload: this.deleteLocalAfterUpload,
      cleanupEmptyDirs: this.cleanupEmptyDirs,
      autoUpload: this.autoUpload,
      targetProviders: this.targetProviders,
    };
  }

  _snapshotExisting() {
    this._knownEntries.clear();
    if (!this.dir || !fs.existsSync(this.dir)) return;
    for (const name of fs.readdirSync(this.dir)) {
      if (!name.startsWith('.') && !isIncompleteDownloadFile(name)) {
        this._knownEntries.add(name);
      }
    }
  }

  _evaluateEntry(name) {
    if (!name || name.startsWith('.') || this._knownEntries.has(name)) return null;
    if (isIncompleteDownloadFile(name)) return null;
    const fullPath = path.join(this.dir, name);
    if (!fs.existsSync(fullPath)) {
      this._pendingSnapshots.delete(name);
      return null;
    }

    const prev = this._pendingSnapshots.get(name) || null;
    const check = checkLocalTargetStability(fullPath, {
      stableSeconds: this.stableSeconds,
      previousSnapshot: prev,
    });

    if (!check.stable) {
      this._pendingSnapshots.set(name, check.snapshot);
      return null;
    }

    this._pendingSnapshots.delete(name);
    this._knownEntries.add(name);

    const payload = {
      name,
      path: fullPath,
      dir: this.dir,
      isDirectory: fs.statSync(fullPath).isDirectory(),
      sizeBytes: check.snapshot.totalBytes,
      stableSeconds: this.stableSeconds,
      deleteLocalAfterUpload: this.deleteLocalAfterUpload,
      cleanupEmptyDirs: this.cleanupEmptyDirs,
      autoUpload: this.autoUpload,
      targetProviders: this.targetProviders,
      detectedAt: new Date().toISOString(),
    };
    if (this.eventBus) this.eventBus.emit('hotfolder.detected', payload);
    if (this.onDetected) this.onDetected(payload);
    return payload;
  }

  pollOnce() {
    if (!this.enabled || !this.dir || !fs.existsSync(this.dir)) return [];
    const newlyStable = [];
    for (const name of fs.readdirSync(this.dir)) {
      if (name.startsWith('.') || this._knownEntries.has(name)) continue;
      const detected = this._evaluateEntry(name);
      if (detected) newlyStable.push(detected);
    }
    return newlyStable;
  }

  stop() {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this._pendingSnapshots.clear();
    this.enabled = false;
    return {
      ok: true,
      enabled: false,
      dir: this.dir,
      deleteLocalAfterUpload: this.deleteLocalAfterUpload,
      stableSeconds: this.stableSeconds,
      cleanupEmptyDirs: this.cleanupEmptyDirs,
      autoUpload: this.autoUpload,
      targetProviders: this.targetProviders,
    };
  }

  getStatus() {
    return {
      enabled: this.enabled,
      dir: this.dir,
      trackedCount: this._knownEntries.size,
      pendingCount: this._pendingSnapshots.size,
      stableSeconds: this.stableSeconds,
      deleteLocalAfterUpload: this.deleteLocalAfterUpload,
      cleanupEmptyDirs: this.cleanupEmptyDirs,
      autoUpload: this.autoUpload,
      targetProviders: this.targetProviders,
    };
  }
}
