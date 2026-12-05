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

/**
 * 纯原生 Node.js 标准 ZIP 归档器（Deflate + UTF-8 文件名 + CRC32，零外部依赖）。
 */
export function createZipArchive({ sourcePath, outputZipPath = '', excludeAdFiles = true, extraAdPatterns = [], extraEntries = [] } = {}) {
  const resolvedSrc = path.resolve(String(sourcePath || '').trim());
  if (!resolvedSrc || !fs.existsSync(resolvedSrc)) {
    throw new Error(`打包源路径不存在: ${sourcePath}`);
  }
  const srcStat = fs.statSync(resolvedSrc);
  const outPath = path.resolve(
    outputZipPath || path.join(path.dirname(resolvedSrc), `${path.basename(resolvedSrc, path.extname(resolvedSrc))}_archive.zip`)
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const entries = [];
  const usedZipNames = new Set();

  // 优先附加用户显式指定的可控品牌配套件条目（豁免第三方去广告过滤，不修改原始源目录）
  for (const extra of Array.isArray(extraEntries) ? extraEntries : []) {
    if (!extra || !extra.fullPath || !extra.zipName) continue;
    const extraFull = path.resolve(String(extra.fullPath));
    const cleanZipName = String(extra.zipName).replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!cleanZipName || !fs.existsSync(extraFull) || !fs.statSync(extraFull).isFile()) continue;
    if (usedZipNames.has(cleanZipName.toLowerCase())) continue;
    usedZipNames.add(cleanZipName.toLowerCase());
    entries.push({ fullPath: extraFull, zipName: cleanZipName });
  }

  if (srcStat.isFile()) {
    const baseName = path.basename(resolvedSrc);
    if (!usedZipNames.has(baseName.toLowerCase())) {
      usedZipNames.add(baseName.toLowerCase());
      entries.push({ fullPath: resolvedSrc, zipName: baseName });
    }
  } else {
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === '.heyang_trash' || ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (full === outPath) continue;
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile()) {
          if (excludeAdFiles && isCloudAdFileName(ent.name, extraAdPatterns)) continue;
          const rel = path.relative(resolvedSrc, full).replace(/\\/g, '/');
          if (usedZipNames.has(rel.toLowerCase())) continue;
          usedZipNames.add(rel.toLowerCase());
          entries.push({ fullPath: full, zipName: rel });
        }
      }
    };
    walk(resolvedSrc);
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const rawData = fs.readFileSync(entry.fullPath);
    const compressed = zlib.deflateRawSync(rawData, { level: 6 });
    const useDeflate = compressed.length < rawData.length;
    const payload = useDeflate ? compressed : rawData;
    const method = useDeflate ? 8 : 0;
    const crc = crc32Buffer(rawData);
    const nameBuf = Buffer.from(entry.zipName, 'utf8');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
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

  const finalBuf = Buffer.concat([...localParts, ...centralParts, eocd]);
  fs.writeFileSync(outPath, finalBuf);

  return {
    ok: true,
    outputZipPath: outPath,
    entryCount: entries.length,
    sizeBytes: finalBuf.length,
  };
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
