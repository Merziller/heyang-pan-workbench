/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【在线跨网盘文件管理器：目录浏览 / 建目录 / 安全删除 / 实时预览批量重命名 / 勾选批量下载 (server/cloud/file-manager.mjs)】
 * 统一封装 7 大网盘（夸克/百度/UC/阿里/迅雷/移动/Google Drive），纯原生零第三方依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { cleanResourceTitle, sanitizeDiagnosticMessage } from './base.mjs';
import { classifyFileCategory, extractSeriesBaseName } from '../media/processor.mjs';

const ILLEGAL_FILENAME_RE = /[<>:"/\\|?*\x00-\x1f]/;

const PINYIN_COLLATOR = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { sensitivity: 'base' });

/** Node ICU zh-Hans-CN-u-co-pinyin 23 个汉语拼音声母分区实测最小边界字 */
const PINYIN_BOUNDARIES = Object.freeze([
  ['A', '吖'],
  ['B', '八'],
  ['C', '嚓'],
  ['D', '哒'],
  ['E', '妸'],
  ['F', '发'],
  ['G', '旮'],
  ['H', '哈'],
  ['J', '讥'],
  ['K', '咔'],
  ['L', '垃'],
  ['M', '妈'],
  ['N', '拿'],
  ['O', '喔'],
  ['P', '趴'],
  ['Q', '七'],
  ['R', '蚺'],
  ['S', '仨'],
  ['T', '他'],
  ['W', '挖'],
  ['X', '夕'],
  ['Y', '丫'],
  ['Z', '匝'],
]);

/** 常见剧名/资料名多音字与易错边界首字显式映射（零第三方依赖） */
const PINYIN_POLYPHONE_OVERRIDES = Object.freeze({
  阿: 'A',
  长: 'C',
  重: 'C',
  朝: 'C',
  藏: 'C',
  传: 'C',
  创: 'C',
  查: 'C',
  仇: 'C',
  单: 'D',
  调: 'D',
  都: 'D',
  还: 'H',
  解: 'J',
  降: 'J',
  觉: 'J',
  卡: 'K',
  乐: 'L',
  露: 'L',
  落: 'L',
  秘: 'M',
  模: 'M',
  娜: 'N',
  宁: 'N',
  嗯: 'N',
  哦: 'O',
  朴: 'P',
  胖: 'P',
  奇: 'Q',
  强: 'Q',
  圈: 'Q',
  区: 'Q',
  任: 'R',
  塞: 'S',
  舍: 'S',
  什: 'S',
  盛: 'S',
  省: 'S',
  数: 'S',
  说: 'S',
  宿: 'S',
  提: 'T',
  厦: 'X',
  行: 'X',
  血: 'X',
  咽: 'Y',
  叶: 'Y',
  殷: 'Y',
  约: 'Y',
  曾: 'Z',
  着: 'Z',
  折: 'Z',
  正: 'Z',
  只: 'Z',
  中: 'Z',
  种: 'Z',
  转: 'Z',
});

const LEADING_DECORATION_RE = /^[\s【】[\]《》()（）「」『』<>〈〉{}·•—\-_~、，,。.!！?？:：;；"'‘’“”]+/;
const EXISTING_INITIAL_PREFIX_RE = /^(?:\[[A-Za-z#]\]\s*|[A-Za-z#](?:[\s._-]+))/;

/** 各网盘仅在根目录生效的官方不可重命名/不可删系统目录兜底集合（绝不误伤子目录或普通用户目录） */
const ROOT_SYSTEM_DIR_NAMES = Object.freeze({
  quark: new Set(['我的备份']),
  uc: new Set(['我的备份']),
  baidu: new Set(['apps', '我的应用数据']),
  xunlei: new Set(['超级保险箱', '我的转存', '我的资源']),
  caiyun: new Set(['我的应用收藏']),
  aliyun: new Set([]),
});

const PROVIDER_DISPLAY_NAMES = Object.freeze({
  quark: '夸克',
  uc: 'UC',
  baidu: '百度网盘',
  aliyun: '阿里云盘',
  xunlei: '迅雷云盘',
  caiyun: '中国移动云盘',
  google_drive: 'Google Drive',
});

/**
 * 识别网盘官方系统受保护目录（如夸克「我的备份」backup_source=true/category=20、迅雷 SAFE/RESTORE/DOWNLOAD、移动 systemDir=true、百度根 /apps）。
 * 优先使用官方 API 原始标志位，其次仅在 isRoot=true 时按精确系统目录名兜底。
 */
export function detectSystemProtectedEntry(entry = {}, { provider = '', isRoot = false } = {}) {
  const pid = String(provider || entry.provider || '').trim().toLowerCase();
  const pname = PROVIDER_DISPLAY_NAMES[pid] || pid || '网盘';
  const name = String(entry.file_name || entry.server_filename || entry.name || '').trim();
  const isDir = Boolean(entry.dir ?? entry.isdir ?? entry.isDir);
  const rawPath = String(entry.path || '').trim();

  if (entry.systemProtected || entry.renameDisabled || entry.deleteDisabled) {
    return {
      systemProtected: Boolean(entry.systemProtected ?? true),
      renameDisabled: Boolean(entry.renameDisabled ?? true),
      deleteDisabled: Boolean(entry.deleteDisabled ?? true),
      protectedReason: String(entry.protectedReason || `${pname}官方系统内置目录，网盘不支持重命名或删除`),
    };
  }

  let byApiFlag = false;
  let flagDetail = '';
  if (pid === 'quark' || pid === 'uc') {
    if (entry.backup_source === true || entry.dir_init_lock === true || Number(entry.category) === 20) {
      byApiFlag = true;
      flagDetail = `${pname}官方系统内置目录（如我的备份），网盘不支持重命名或删除`;
    }
  } else if (pid === 'caiyun') {
    if (entry.systemDir === true || entry.system_dir === true) {
      byApiFlag = true;
      flagDetail = '中国移动云盘官方系统内置目录，网盘不支持重命名或删除';
    }
  } else if (pid === 'xunlei') {
    const ftype = String(entry.folder_type || '').toUpperCase();
    if (entry.system === true || entry.writable === false || (ftype && ftype !== 'NORMAL' && ftype !== 'DEFAULT')) {
      byApiFlag = true;
      flagDetail = `迅雷云盘官方系统目录 (${ftype || 'SYSTEM'})，网盘不支持重命名或删除`;
    }
  } else if (pid === 'aliyun') {
    if (entry.system_dir === true || entry.locked === true) {
      byApiFlag = true;
      flagDetail = '阿里云盘官方受保护系统目录，不支持重命名或删除';
    }
  }

  const rootInfer = isRoot || (pid === 'baidu' && rawPath && /^\/[^/]+$/.test(rawPath));
  const rootSet = ROOT_SYSTEM_DIR_NAMES[pid];
  const byRootName = Boolean(isDir && rootInfer && rootSet && rootSet.has(name));

  if (byApiFlag || byRootName) {
    return {
      systemProtected: true,
      renameDisabled: true,
      deleteDisabled: true,
      protectedReason: flagDetail || `${pname}官方系统内置目录，网盘不支持重命名或删除`,
    };
  }

  return {
    systemProtected: false,
    renameDisabled: false,
    deleteDisabled: false,
    protectedReason: '',
  };
}

/** 剥离文件名开头已有的单字母索引前缀（如 "A xxx" / "A. xxx" / "A_xxx" / "[A] xxx"），绝不误伤普通英文单词 */
export function stripExistingInitialPrefix(stem = '') {
  let out = String(stem || '').trim();
  for (let i = 0; i < 3; i++) {
    const next = out.replace(EXISTING_INITIAL_PREFIX_RE, '').trim();
    if (!next || next === out) break;
    out = next;
  }
  return out;
}

/**
 * 纯零依赖获取资源名首个有效汉字的汉语拼音首字母（或英文字母首字母）。
 * 自动跳过开头装饰符号【】[]《》() 等；纯数字/符号开头时按 nonLetterFallback 返回（如 '#' 或 ''）。
 */
export function getPinyinInitial(text = '', { uppercase = true, nonLetterFallback = '' } = {}) {
  const cleaned = String(text || '').trim().replace(LEADING_DECORATION_RE, '');
  let letter = '';

  for (const ch of cleaned) {
    if (/[A-Za-z]/.test(ch)) {
      letter = ch.toUpperCase();
      break;
    }
    if (/[\u4e00-\u9fff]/.test(ch)) {
      if (PINYIN_POLYPHONE_OVERRIDES[ch]) {
        letter = PINYIN_POLYPHONE_OVERRIDES[ch];
        break;
      }
      for (let i = PINYIN_BOUNDARIES.length - 1; i >= 0; i--) {
        if (PINYIN_COLLATOR.compare(ch, PINYIN_BOUNDARIES[i][1]) >= 0) {
          letter = PINYIN_BOUNDARIES[i][0];
          break;
        }
      }
      if (!letter) letter = 'A';
      break;
    }
    // 遇到数字开头（如 "100集..." / "2026合集"）立刻按非字母兜底处理，不再往后错抓
    if (/[0-9]/.test(ch)) {
      letter = String(nonLetterFallback || '').trim();
      break;
    }
  }

  if (!letter && nonLetterFallback) {
    letter = String(nonLetterFallback).trim();
  }
  if (!letter) return '';
  return uppercase ? letter.toUpperCase() : letter.toLowerCase();
}

/**
 * 纯函数：根据批量重命名规则计算每条文件的预览结果与冲突检测。
 * 支持：去除广告词 / 查找替换（可选正则）/ 首字汉语拼音首字母索引前缀 / 统一前缀 / 统一后缀 / 序号重排（起始号 + 补零位数）
 */
export function buildBatchRenamePreview(items = [], rules = {}) {
  const list = Array.isArray(items) ? items : [];
  const cfg = rules && typeof rules === 'object' ? rules : {};
  const preserveExt = cfg.preserveExt !== false;
  const stripAds = Boolean(cfg.stripAds);
  const findText = String(cfg.find ?? '');
  const replaceText = String(cfg.replace ?? '');
  const useRegex = Boolean(cfg.useRegex);
  const caseSensitive = Boolean(cfg.caseSensitive);
  const prefix = String(cfg.prefix ?? '');
  const suffix = String(cfg.suffix ?? '');
  const pyCfg = cfg.pinyinInitial && typeof cfg.pinyinInitial === 'object' ? cfg.pinyinInitial : {};
  const pyEnabled = Boolean(pyCfg.enabled);
  const pySep = pyCfg.separator !== undefined && pyCfg.separator !== null ? String(pyCfg.separator) : ' ';
  const pyUppercase = pyCfg.uppercase !== false;
  const pyDedupe = pyCfg.dedupeExisting !== false;
  const pyFallback = pyCfg.nonLetterFallback !== undefined && pyCfg.nonLetterFallback !== null ? String(pyCfg.nonLetterFallback) : '';
  const seqCfg = cfg.sequence && typeof cfg.sequence === 'object' ? cfg.sequence : {};
  const seqEnabled = Boolean(seqCfg.enabled);
  const seqStart = Number.isFinite(Number(seqCfg.start)) ? Number(seqCfg.start) : 1;
  const seqPad = Math.max(1, Math.min(8, Number(seqCfg.padWidth ?? seqCfg.digits ?? 2)));
  const seqSep = seqCfg.separator !== undefined ? String(seqCfg.separator) : '_';
  const seqPos = ['prefix', 'suffix', 'replace'].includes(seqCfg.position) ? seqCfg.position : 'prefix';
  const seqTemplate = String(seqCfg.template || '').trim();

  let findRegex = null;
  let regexError = '';
  if (findText) {
    try {
      const flags = caseSensitive ? 'g' : 'gi';
      findRegex = useRegex
        ? new RegExp(findText, flags)
        : new RegExp(findText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    } catch (err) {
      regexError = `查找正则表达式无效: ${err?.message || err}`;
    }
  }

  if (regexError) {
    return {
      ok: false,
      code: 'INVALID_REGEX',
      message: regexError,
      total: list.length,
      changedCount: 0,
      conflictCount: list.length,
      previews: [],
    };
  }

  const rawPreviews = list.map((item, idx) => {
    const before = String(item.name || item.file_name || '').trim();
    const isDir = Boolean(item.isDir ?? item.dir);
    const prot = detectSystemProtectedEntry(item, {
      provider: cfg.provider || item.provider || '',
      isRoot: Boolean(cfg.isRoot || item.isRoot),
    });

    if (prot.renameDisabled || prot.systemProtected) {
      return {
        fid: String(item.fid || item.fileId || item.id || ''),
        path: String(item.path || ''),
        isDir,
        before,
        after: before,
        changed: false,
        conflict: false,
        conflictReason: '',
        locked: true,
        systemProtected: true,
        renameDisabled: true,
        deleteDisabled: prot.deleteDisabled,
        protectedReason: prot.protectedReason,
        skippedReason: prot.protectedReason,
      };
    }

    const ext = !isDir && preserveExt ? path.extname(before) : '';
    let stem = ext ? before.slice(0, -ext.length) : before;

    if (stripAds) {
      const cleaned = cleanResourceTitle(stem);
      if (cleaned && cleaned !== '未命名资料包') stem = cleaned;
    }

    if (findRegex) {
      stem = stem.replace(findRegex, replaceText);
    }

    if (prefix) stem = `${prefix}${stem}`;
    if (suffix) stem = `${stem}${suffix}`;

    if (seqEnabled) {
      const numStr = String(seqStart + idx).padStart(seqPad, '0');
      if (seqTemplate && seqTemplate.includes('{n}')) {
        stem = seqTemplate.replaceAll('{n}', numStr).replaceAll('{name}', stem);
      } else if (seqPos === 'replace') {
        stem = numStr;
      } else if (seqPos === 'suffix') {
        stem = `${stem}${seqSep}${numStr}`;
      } else {
        stem = `${numStr}${seqSep}${stem}`;
      }
    }

    if (pyEnabled) {
      const baseStem = pyDedupe ? stripExistingInitialPrefix(stem) : stem;
      const initial = getPinyinInitial(baseStem, { uppercase: pyUppercase, nonLetterFallback: pyFallback });
      if (initial) {
        stem = pySep === 'bracket' ? `[${initial}] ${baseStem}` : `${initial}${pySep}${baseStem}`;
      } else {
        stem = baseStem;
      }
    }

    stem = stem.replace(/\s{2,}/g, ' ').trim();
    const after = `${stem}${ext}`.trim();
    const changed = after !== before;
    let conflict = false;
    let conflictReason = '';
    if (!after || after === '.' || after === '..') {
      conflict = true;
      conflictReason = '重命名后的文件名为空或非法';
    } else if (ILLEGAL_FILENAME_RE.test(after)) {
      conflict = true;
      conflictReason = '文件名包含非法字符 (< > : " / \\ | ? *)';
    }

    return {
      fid: String(item.fid || item.fileId || item.id || ''),
      path: String(item.path || ''),
      isDir,
      before,
      after,
      changed,
      conflict,
      conflictReason,
      locked: false,
      systemProtected: false,
      renameDisabled: false,
      deleteDisabled: false,
      protectedReason: '',
      skippedReason: '',
    };
  });

  // 同目录重名冲突检测（不区分大小写；受保护锁定目录不报自身冲突，若普通目录撞名受保护目录则报普通目录冲突）
  const nameCounts = new Map();
  for (const p of rawPreviews) {
    const k = p.after.toLowerCase();
    nameCounts.set(k, (nameCounts.get(k) || 0) + 1);
  }
  for (const p of rawPreviews) {
    if (!p.locked && !p.conflict && nameCounts.get(p.after.toLowerCase()) > 1) {
      p.conflict = true;
      p.conflictReason = `与同批次其他文件重名冲突 (${p.after})`;
    }
  }

  const protectedEntries = rawPreviews.filter((p) => p.locked || p.systemProtected);
  return {
    ok: true,
    total: rawPreviews.length,
    changedCount: rawPreviews.filter((p) => p.changed && !p.conflict && !p.locked).length,
    conflictCount: rawPreviews.filter((p) => p.conflict).length,
    skippedProtectedCount: protectedEntries.length,
    skippedProtectedNames: protectedEntries.map((p) => p.before),
    previews: rawPreviews,
  };
}

function sanitizeLocalBaseName(raw = '', fallback = 'download_file') {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim();
  return cleaned.slice(0, 160) || fallback;
}

export class CloudFileManager {
  constructor({ db, pool, tasks, brandKit = null, library = null, pushTargets = null, eventBus = null } = {}) {
    this.db = db;
    this.pool = pool;
    this.tasks = tasks;
    this.brandKit = brandKit;
    this.library = library;
    this.pushTargets = pushTargets;
    this.eventBus = eventBus;

    if (this.tasks && typeof this.tasks.registerExecutor === 'function') {
      this.tasks.registerExecutor('cloud_batch_download', (payload, ctx) => this._executeBatchDownload(payload, ctx));
      this.tasks.registerExecutor('cloud_batch_brand_kit', (payload, ctx) => this._executeBatchAttachBrandKit(payload, ctx));
    }
  }

  setBrandKit(brandKit) {
    this.brandKit = brandKit;
  }

  setLibrary(library) {
    this.library = library;
  }

  setPushTargets(pushTargets) {
    this.pushTargets = pushTargets;
  }

  _emitPulse(payload) {
    if (this.eventBus && typeof this.eventBus.emit === 'function') {
      this.eventBus.emit('topology.pulse', {
        source: 'file_manager',
        ...payload,
      });
    }
  }

  _resolveAccountAndClient(accountId) {
    const aid = String(accountId || '').trim();
    if (!aid) return { ok: false, status: 400, code: 'ACCOUNT_ID_REQUIRED', message: '请先选择一个网盘账号 (accountId)' };
    const row = this.pool.getAccountRow(aid);
    if (!row) return { ok: false, status: 404, code: 'ACCOUNT_NOT_FOUND', message: '指定的网盘账号不存在' };
    if (!row.credential_enc) return { ok: false, status: 400, code: 'CREDENTIAL_MISSING', message: `账号「${row.name}」尚未配置有效凭据` };
    const client = this.pool._createClientForRow(row);
    if (!client) return { ok: false, status: 400, code: 'PROVIDER_UNSUPPORTED', message: `${row.provider} 暂不支持在线文件管理` };
    return { ok: true, row, account: this.pool.getAccount(aid), client };
  }

  /** 列出指定网盘账号目录文件与子目录 */
  async listDirectory({ accountId, dirId = '', dirPath = '/', page = 1, size = 100 } = {}) {
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return resolved;
    const { row, account, client } = resolved;
    const provider = row.provider;

    let res;
    const rawDirId = String(dirId ?? '').trim();
    const isRootAlias = rawDirId === '' || rawDirId === '0' || rawDirId === '/' || rawDirId === 'root';
    let currentDirId = rawDirId;
    let currentDirPath = String(dirPath || '/').trim() || '/';

    if (provider === 'baidu') {
      const targetDir = currentDirPath.startsWith('/') ? currentDirPath : `/${currentDirPath}`;
      currentDirPath = targetDir;
      currentDirId = targetDir;
      res = await client.listDir({ dir: targetDir, page, num: size });
    } else if (provider === 'google_drive') {
      const sub = currentDirPath === '/' ? '' : currentDirPath.replace(/^\/+|\/+$/g, '');
      res = await client.listDir({ remoteDir: sub });
    } else if (provider === 'aliyun') {
      currentDirId = isRootAlias ? 'root' : rawDirId;
      res = await client.listDir({ parentFileId: currentDirId, limit: size });
    } else if (provider === 'caiyun') {
      currentDirId = isRootAlias ? '/' : rawDirId;
      res = await client.listDir({ parentFileId: currentDirId, pageSize: size });
    } else if (provider === 'xunlei') {
      currentDirId = isRootAlias ? '' : rawDirId;
      res = await client.listDir({ parentId: currentDirId, limit: size });
    } else {
      // quark / uc
      currentDirId = isRootAlias ? '0' : rawDirId;
      res = await client.listDir({ pdirFid: currentDirId, page, size });
    }

    if (!res?.ok) {
      return { ok: false, status: 400, code: res?.code || 'LIST_DIR_FAILED', message: res?.message || '读取网盘目录失败' };
    }

    const isRootDir =
      provider === 'baidu' || provider === 'google_drive'
        ? currentDirPath === '/' || currentDirPath === ''
        : isRootAlias;

    const items = (res.files || []).map((f) => {
      const fid = String(f.fid || f.file_id || f.id || f.fs_id || f.path || '');
      const name = String(f.file_name || f.server_filename || f.name || '');
      const itemPath =
        f.path ||
        (provider === 'baidu' || provider === 'google_drive'
          ? `${currentDirPath === '/' ? '' : currentDirPath.replace(/\/+$/, '')}/${name}`
          : '');
      const rawTs = Number(f.updated_at || 0);
      const updatedAt = rawTs
        ? new Date(rawTs < 1e12 ? rawTs * 1000 : rawTs).toISOString()
        : String(f.mod_time || '');
      const prot = detectSystemProtectedEntry({ ...f, path: itemPath }, { provider, isRoot: isRootDir });
      return {
        fid,
        fileId: fid,
        fsId: f.fs_id ?? null,
        path: itemPath,
        name,
        isDir: Boolean(f.dir || f.isdir),
        sizeBytes: Number(f.size || 0),
        formatType: String(f.format_type || ''),
        updatedAt,
        isRootChild: isRootDir,
        systemProtected: prot.systemProtected,
        renameDisabled: prot.renameDisabled,
        deleteDisabled: prot.deleteDisabled,
        protectedReason: prot.protectedReason,
      };
    });

    // 文件夹排在前面，其次按名称排序
    items.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, 'zh-CN'));

    return {
      ok: true,
      account: { id: account.id, name: account.name, provider: account.provider, providerName: account.providerName },
      provider,
      currentDirId,
      currentDirPath,
      total: Number(res.total ?? items.length),
      items,
    };
  }

  /** 在网盘当前目录下新建子文件夹 */
  async createDirectory({ accountId, parentDirId = '', parentDirPath = '/', name = '' } = {}) {
    const safeName = String(name || '').trim();
    if (!safeName || ILLEGAL_FILENAME_RE.test(safeName)) {
      return { ok: false, status: 400, code: 'INVALID_DIR_NAME', message: '文件夹名称不能为空且不能包含非法字符' };
    }
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return resolved;
    const { row, client } = resolved;
    const provider = row.provider;

    let res;
    if (provider === 'baidu') {
      const base = String(parentDirPath || '/').replace(/\/+$/, '');
      res = await client.ensureDir({ dir: `${base}/${safeName}` });
    } else if (provider === 'google_drive') {
      const base = String(parentDirPath || '').replace(/^\/+|\/+$/g, '');
      res = await client.ensureDir({ dirName: base ? `${base}/${safeName}` : safeName });
    } else if (provider === 'aliyun') {
      res = await client.ensureDir({ parentFileId: String(parentDirId || 'root'), dirName: safeName });
    } else if (provider === 'caiyun') {
      res = await client.ensureDir({ parentFileId: String(parentDirId || '/'), dirName: safeName });
    } else if (provider === 'xunlei') {
      res = await client.ensureDir({ parentId: String(parentDirId || ''), dirName: safeName });
    } else if (typeof client.createDir === 'function') {
      res = await client.createDir({ pdirFid: String(parentDirId || '0'), fileName: safeName });
    } else {
      res = await client.ensureDir({ pdirFid: String(parentDirId || '0'), dirName: safeName });
    }

    if (!res?.ok) {
      return { ok: false, status: 400, code: res?.code || 'MKDIR_FAILED', message: res?.message || '新建文件夹失败' };
    }
    this.db.logAudit({ actor: 'user', action: 'files.mkdir', target: accountId, detail: { provider, name: safeName } });
    return {
      ok: true,
      provider,
      fid: String(res.fid || res.file_id || res.id || res.path || ''),
      path: String(res.path || res.dir || ''),
      name: safeName,
    };
  }

  /** 安全删除选定的远端文件/目录 */
  async deleteEntries({ accountId, items = [] } = {}) {
    const list = Array.isArray(items) ? items : [];
    if (list.length === 0) {
      return { ok: false, status: 400, code: 'EMPTY_SELECTION', message: '请先勾选至少一个待删除的云端文件或文件夹' };
    }
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return resolved;
    const { row, client } = resolved;
    const provider = row.provider;

    // 防误删根目录及官方受保护系统目录保护
    const deletable = [];
    const skippedProtectedNames = [];
    for (const it of list) {
      const p = String(it?.path || '').trim();
      const fid = String(it?.fid || it?.fileId || '').trim();
      if (p === '/' || fid === '0' || fid === 'root') {
        return { ok: false, status: 400, code: 'PROTECTED_REMOTE_ROOT', message: '安全保护：禁止删除网盘根目录' };
      }
      const prot = detectSystemProtectedEntry(it, { provider, isRoot: Boolean(it?.isRootChild || it?.isRoot) });
      if (prot.deleteDisabled || prot.systemProtected) {
        skippedProtectedNames.push(String(it?.name || it?.file_name || p || fid));
        continue;
      }
      deletable.push(it);
    }

    if (deletable.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'SYSTEM_PROTECTED_DIR',
        skippedProtectedCount: skippedProtectedNames.length,
        skippedProtectedNames,
        message: `所选条目均为官方系统受保护目录（${skippedProtectedNames.join('、')}），网盘不支持删除`,
      };
    }

    let res;
    if (provider === 'baidu') {
      const paths = deletable.map((i) => String(i.path || i.fid || '').trim()).filter(Boolean);
      res = await client.deleteFiles({ paths });
    } else if (provider === 'google_drive') {
      const paths = deletable.map((i) => String(i.path || i.fid || '').trim()).filter(Boolean);
      const isDirMap = Object.fromEntries(deletable.map((i) => [String(i.path || i.fid || '').replace(/^\/+|\/+$/g, ''), Boolean(i.isDir)]));
      res = await client.deleteFiles({ paths, isDirMap });
    } else {
      const fids = deletable.map((i) => String(i.fid || i.fileId || i.id || '').trim()).filter(Boolean);
      res = await client.deleteFiles({ fids, fileIds: fids });
    }

    if (!res?.ok) {
      return { ok: false, status: 400, code: res?.code || 'DELETE_FAILED', message: res?.message || '删除远端文件失败' };
    }
    this.db.logAudit({ actor: 'user', action: 'files.delete', target: accountId, detail: { provider, count: deletable.length, skippedProtected: skippedProtectedNames.length } });
    return {
      ok: true,
      provider,
      deletedCount: deletable.length,
      skippedProtectedCount: skippedProtectedNames.length,
      skippedProtectedNames,
      detail: res,
    };
  }

  /** 批量重命名实时预览 */
  previewBatchRename({ items = [], rules = {} } = {}) {
    return buildBatchRenamePreview(items, rules);
  }

  /** 批量重命名真实应用（逐条调用目标网盘 API 并汇总回执，自动排除官方系统受保护目录不计入失败） */
  async applyBatchRename({ accountId, items = [], rules = null, previews = null } = {}) {
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return resolved;
    const { row, client } = resolved;
    const provider = row.provider;
    if (typeof client.renameFile !== 'function') {
      return { ok: false, status: 400, code: 'RENAME_UNSUPPORTED', message: `${provider} 驱动暂不支持远端重命名` };
    }

    const plan = Array.isArray(previews) && previews.length > 0
      ? { ok: true, previews }
      : buildBatchRenamePreview(items, { ...(rules || {}), provider });
    if (!plan.ok) return { ...plan, status: 400 };

    const results = [];
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;
    let skippedProtectedCount = 0;
    const skippedProtectedNames = [];

    for (const p of plan.previews) {
      const prot = detectSystemProtectedEntry(p, { provider, isRoot: Boolean(p.isRootChild || p.isRoot) });
      if (p.locked || prot.renameDisabled || prot.systemProtected) {
        skipped += 1;
        skippedProtectedCount += 1;
        skippedProtectedNames.push(p.before);
        results.push({
          fid: p.fid,
          before: p.before,
          after: p.before,
          ok: true,
          skipped: true,
          systemProtected: true,
          skippedReason: p.skippedReason || prot.protectedReason,
          message: p.skippedReason || prot.protectedReason || '官方系统受保护目录，已自动跳过',
        });
        continue;
      }
      if (!p.changed) {
        skipped += 1;
        results.push({ fid: p.fid, before: p.before, after: p.after, ok: true, skipped: true, message: '名称无变化，已跳过' });
        continue;
      }
      if (p.conflict) {
        failed += 1;
        results.push({ fid: p.fid, before: p.before, after: p.after, ok: false, message: p.conflictReason || '存在重名或非法字符冲突' });
        continue;
      }

      try {
        const arg =
          provider === 'baidu' || provider === 'google_drive'
            ? { path: p.path || p.fid, fileName: p.after }
            : { fid: p.fid, fileId: p.fid, fileName: p.after };
        const rn = await client.renameFile(arg);
        if (rn?.ok) {
          succeeded += 1;
          results.push({ fid: p.fid, before: p.before, after: p.after, ok: true, message: '重命名成功' });
        } else {
          failed += 1;
          results.push({ fid: p.fid, before: p.before, after: p.after, ok: false, message: rn?.message || '重命名失败' });
        }
      } catch (err) {
        failed += 1;
        results.push({ fid: p.fid, before: p.before, after: p.after, ok: false, message: sanitizeDiagnosticMessage(err?.message || err) });
      }
    }

    this.db.logAudit({
      actor: 'user',
      action: 'files.batch_rename',
      target: accountId,
      detail: { provider, total: plan.previews.length, succeeded, failed, skipped, skippedProtectedCount },
    });
    this._emitPulse({
      type: 'batch_rename_done',
      provider,
      providers: [provider],
      stage: 3,
      label: `批量重命名完成 (${succeeded}/${plan.previews.length})`,
    });

    return {
      ok: failed === 0 || succeeded > 0,
      provider,
      total: plan.previews.length,
      succeeded,
      failed,
      skipped,
      skippedProtectedCount,
      skippedProtectedNames,
      results,
    };
  }

  /** 创建异步云端多文件批量下载到本地任务 */
  createBatchDownloadTask({ accountId, files = [], localDir = '' } = {}) {
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return resolved;
    const list = Array.isArray(files) ? files.filter((f) => f && !f.isDir) : [];
    if (list.length === 0) {
      return { ok: false, status: 400, code: 'NO_FILES_SELECTED', message: '请勾选至少 1 个云端文件进行下载' };
    }
    const targetDir = String(localDir || '').trim();
    if (!targetDir) {
      return { ok: false, status: 400, code: 'LOCAL_DIR_REQUIRED', message: '请指定本地保存目录 (localDir)' };
    }
    const resolvedDir = path.resolve(targetDir);
    fs.mkdirSync(resolvedDir, { recursive: true });

    const task = this.tasks.createTask({
      type: 'cloud_batch_download',
      title: `云盘批量下载（${resolved.account.providerName} · ${list.length} 个文件）`,
      payload: {
        accountId: resolved.account.id,
        provider: resolved.account.provider,
        localDir: resolvedDir,
        files: list.map((f) => ({
          fid: String(f.fid || f.fileId || f.id || ''),
          fs_id: f.fsId ?? f.fs_id ?? null,
          path: String(f.path || ''),
          name: String(f.name || f.file_name || 'unnamed'),
          sizeBytes: Number(f.sizeBytes || f.size || 0),
        })),
      },
    });
    return { ok: true, status: 202, queued: true, task };
  }

  async _executeBatchDownload(payload = {}, ctx) {
    const resolved = this._resolveAccountAndClient(payload.accountId);
    if (!resolved.ok) return resolved;
    const { row, client } = resolved;
    const provider = row.provider;
    if (typeof client.downloadFileToLocal !== 'function') {
      return { ok: false, code: 'DOWNLOAD_UNSUPPORTED', message: `${provider} 驱动暂不支持流式直链下载` };
    }

    const files = Array.isArray(payload.files) ? payload.files : [];
    const localDir = path.resolve(String(payload.localDir || ''));
    fs.mkdirSync(localDir, { recursive: true });

    const results = [];
    let totalDownloadedBytes = 0;

    for (let i = 0; i < files.length; i++) {
      if (ctx.isCancelled()) {
        return { ok: false, code: 'CANCELLED', message: '批量下载任务已取消', results };
      }
      if (ctx.isPaused()) {
        return { ok: true, paused: true, message: '批量下载任务已暂停', results };
      }
      const f = files[i];
      const safeName = sanitizeLocalBaseName(f.name, `file_${i + 1}`);
      let destPath = path.join(localDir, safeName);
      if (fs.existsSync(destPath)) {
        const ext = path.extname(safeName);
        const base = ext ? safeName.slice(0, -ext.length) : safeName;
        destPath = path.join(localDir, `${base}_${Date.now().toString(36)}${ext}`);
      }

      const basePct = Math.round((i / Math.max(1, files.length)) * 96);
      const spanPct = Math.max(1, Math.round(96 / Math.max(1, files.length)));
      ctx.report({ progress: basePct, stage: `downloading_${i + 1}_of_${files.length}` });

      const fidArg =
        provider === 'baidu'
          ? { fs_id: f.fs_id || f.fid, fid: f.fid, path: f.path, file_name: f.name, size: f.sizeBytes }
          : provider === 'google_drive'
            ? { path: f.path || f.fid, fid: f.fid }
            : f.fid;

      const dl = await client.downloadFileToLocal(fidArg, destPath, (p) => {
        const pct = Math.min(99, basePct + Math.round(((p.percent || 0) / 100) * spanPct));
        const speedBps = Number(p.speedBps || 0);
        ctx.report({ progress: pct, stage: `downloading_${safeName}`, speedBps });
        this._emitPulse({
          type: 'cloud_downloading',
          fromProvider: provider,
          toProvider: 'local',
          provider,
          providers: [provider, 'local'],
          stage: 3,
          speedBps,
          bytesPerSec: speedBps,
          label: `流式下载 ${safeName}`,
        });
      });

      if (dl.ok) {
        totalDownloadedBytes += Number(dl.size || 0);
        results.push({ fid: f.fid, name: f.name, localPath: destPath, size: Number(dl.size || 0), ok: true });
      } else {
        results.push({ fid: f.fid, name: f.name, ok: false, code: dl.code, message: dl.message || '下载失败' });
      }
    }

    const succeeded = results.filter((r) => r.ok).length;
    return {
      ok: succeeded > 0,
      code: succeeded === files.length ? 'OK' : succeeded > 0 ? 'PARTIAL_SUCCESS' : 'DOWNLOAD_FAILED',
      provider,
      localDir,
      total: files.length,
      succeeded,
      failed: files.length - succeeded,
      totalDownloadedBytes,
      results,
      message: `云盘批量下载完成：成功 ${succeeded}/${files.length} 个文件至 ${localDir}`,
    };
  }

  /**
   * 时机 4（Tab 5 云盘文件管理批量补加）：
   * 创建异步任务，一键将最新群二维码/海报/说明卡批量投放到多个已有历史云端目录（支持替换同前缀旧群码）。
   */
  createBatchAttachBrandKitTask({
    accountId,
    folders = [],
    assetIds = null,
    placement = '',
    subfolderName = '',
    replaceSamePrefix = undefined,
    privateOnly = false,
  } = {}) {
    if (privateOnly === true) {
      return {
        ok: false,
        status: 403,
        code: 'ISOLATION_FORBIDDEN',
        message: '代码级硬红线：私密隔离舱禁止附带任何品牌推广配套件',
      };
    }
    if (!this.brandKit) {
      return { ok: false, status: 500, code: 'BRAND_KIT_UNAVAILABLE', message: '品牌配套件引擎未挂载' };
    }
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return resolved;
    if (typeof resolved.client.uploadLocalFile !== 'function') {
      return {
        ok: false,
        status: 400,
        code: 'UPLOAD_UNSUPPORTED',
        message: `${resolved.account.providerName} 驱动暂不支持向目录投放品牌配套件`,
      };
    }

    const folderList = (Array.isArray(folders) ? folders : [])
      .map((f) => ({
        fid: String(f?.fid || f?.fileId || f?.id || '').trim(),
        path: String(f?.path || '').trim(),
        name: String(f?.name || f?.file_name || f?.path || f?.fid || '目标目录').trim(),
      }))
      .filter((f) => f.fid || f.path);

    if (folderList.length === 0) {
      return { ok: false, status: 400, code: 'NO_FOLDERS_SELECTED', message: '请先勾选至少 1 个云端目标目录 (folders)' };
    }

    const plan = this.brandKit.resolveAttachPlan({
      forceManual: true,
      provider: resolved.account.provider,
      assetIds: Array.isArray(assetIds) && assetIds.length > 0 ? assetIds : null,
      placement,
      subfolderName,
    });
    if (!plan.shouldAttach || plan.assets.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'NO_ACTIVE_BRAND_KIT_ASSETS',
        message: '尚未配置有效的品牌配套件资产，请先在「号池节点 · 品牌配套件」添加图片/海报或在线文本说明卡',
      };
    }

    const task = this.tasks.createTask({
      type: 'cloud_batch_brand_kit',
      title: `批量附带品牌配套件（${resolved.account.providerName} · ${folderList.length} 个目录 · ${plan.assets.length} 件）`,
      payload: {
        accountId: resolved.account.id,
        provider: resolved.account.provider,
        folders: folderList,
        assetIds: plan.assets.map((a) => a.id),
        placement: plan.placement,
        subfolderName: plan.subfolderName || subfolderName || '',
        replaceSamePrefix: replaceSamePrefix !== undefined ? Boolean(replaceSamePrefix) : plan.replaceSamePrefix,
      },
    });
    return {
      ok: true,
      status: 202,
      queued: true,
      folderCount: folderList.length,
      assetCount: plan.assets.length,
      placement: plan.placement,
      task,
    };
  }

  async _executeBatchAttachBrandKit(payload = {}, ctx) {
    if (!this.brandKit) {
      return { ok: false, code: 'BRAND_KIT_UNAVAILABLE', message: '品牌配套件引擎未挂载' };
    }
    const resolved = this._resolveAccountAndClient(payload.accountId);
    if (!resolved.ok) return resolved;
    const { row, client } = resolved;
    const provider = row.provider;
    const folders = Array.isArray(payload.folders) ? payload.folders : [];

    const plan = this.brandKit.resolveAttachPlan({
      forceManual: true,
      provider,
      assetIds: Array.isArray(payload.assetIds) && payload.assetIds.length > 0 ? payload.assetIds : null,
      placement: payload.placement || '',
      subfolderName: payload.subfolderName || '',
    });
    if (!plan.shouldAttach || plan.assets.length === 0) {
      return { ok: false, code: 'NO_ACTIVE_BRAND_KIT_ASSETS', message: '未找到可用的品牌配套件母本文件' };
    }

    const results = [];
    let totalAttachedCount = 0;
    let totalReplacedCount = 0;

    for (let i = 0; i < folders.length; i++) {
      if (ctx.isCancelled()) {
        return { ok: false, code: 'CANCELLED', message: '批量附带品牌配套件任务已取消', results };
      }
      if (ctx.isPaused()) {
        return { ok: true, paused: true, message: '批量附带品牌配套件任务已暂停', results };
      }

      const folder = folders[i];
      const pct = Math.min(96, Math.round(((i + 0.3) / Math.max(1, folders.length)) * 96));
      ctx.report({ progress: pct, stage: `attaching_brand_kit_${i + 1}_of_${folders.length}` });
      this._emitPulse({
        type: 'brand_kit_attaching',
        fromProvider: 'local',
        toProvider: provider,
        provider,
        providers: ['local', provider],
        stage: 4,
        label: `投放品牌配套件 → ${folder.name} (${i + 1}/${folders.length})`,
      });

      const res = await this.brandKit.uploadPlanToRemoteDir({
        client,
        provider,
        dirId: folder.fid || '',
        dirPath: folder.path || '/',
        plan,
        replaceSamePrefix: payload.replaceSamePrefix,
      });

      const folderOk = (res.attached || []).length > 0;
      totalAttachedCount += (res.attached || []).length;
      totalReplacedCount += Number(res.replacedCount || 0);
      results.push({
        fid: folder.fid,
        path: folder.path,
        name: folder.name,
        ok: folderOk,
        attachedCount: (res.attached || []).length,
        replacedCount: Number(res.replacedCount || 0),
        attached: res.attached || [],
        warnings: res.warnings || [],
      });
    }

    const succeededFolders = results.filter((r) => r.ok).length;
    this.db.logAudit({
      actor: 'user',
      action: 'files.batch_attach_brand_kit',
      target: payload.accountId,
      detail: {
        provider,
        totalFolders: folders.length,
        succeededFolders,
        totalAttachedCount,
        totalReplacedCount,
        placement: plan.placement,
      },
    });
    this._emitPulse({
      type: 'brand_kit_batch_done',
      provider,
      providers: [provider],
      stage: 5,
      label: `批量品牌件投放完成 (${succeededFolders}/${folders.length} 目录)`,
    });

    return {
      ok: succeededFolders > 0,
      code: succeededFolders === folders.length ? 'OK' : succeededFolders > 0 ? 'PARTIAL_SUCCESS' : 'BATCH_ATTACH_FAILED',
      provider,
      placement: plan.placement,
      totalFolders: folders.length,
      succeededFolders,
      failedFolders: folders.length - succeededFolders,
      totalAttachedCount,
      totalReplacedCount,
      results,
      message: `批量附带品牌配套件完成：成功投放 ${succeededFolders}/${folders.length} 个目录（共附带 ${totalAttachedCount} 件${totalReplacedCount > 0 ? `，替换旧件 ${totalReplacedCount} 件` : ''}）`,
    };
  }

  /** 将云端选定文件/目录移动到目标云端文件夹（自动拦截 systemProtected 系统保护目录） */
  async moveEntries({ accountId, items = [], targetDirId = '', targetDirPath = '' } = {}) {
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return resolved;
    const { row, client } = resolved;
    const provider = row.provider;
    if (typeof client.moveFiles !== 'function') {
      return { ok: false, status: 400, code: 'MOVE_UNSUPPORTED', message: `${provider} 暂不支持云端文件移动` };
    }

    const rawItems = Array.isArray(items) ? items : [];
    const safeItems = [];
    const skippedProtectedNames = [];
    for (const it of rawItems) {
      const prot = detectSystemProtectedEntry(it, { provider });
      if (prot.systemProtected) {
        skippedProtectedNames.push(String(it.name || it.file_name || it.fid || '系统目录'));
        continue;
      }
      safeItems.push(it);
    }

    if (safeItems.length === 0) {
      return {
        ok: false,
        status: 400,
        code: skippedProtectedNames.length > 0 ? 'PROTECTED_SYSTEM_DIR' : 'EMPTY_ITEMS',
        skippedProtectedCount: skippedProtectedNames.length,
        skippedProtectedNames,
        message:
          skippedProtectedNames.length > 0
            ? `已拦截受保护系统目录（${skippedProtectedNames.join('、')}），系统目录不可移动`
            : '请先勾选至少一个待移动的文件或目录',
      };
    }

    const fids = safeItems.map((it) => String(it.fid || it.id || it.fileId || '').trim()).filter(Boolean);
    const paths = safeItems.map((it) => String(it.path || '').trim()).filter(Boolean);

    let res;
    if (provider === 'baidu') {
      const cleanDest = `/${String(targetDirPath || targetDirId || '/').replace(/^\/+|\/+$/g, '')}`;
      res = await client.moveFiles({
        items: safeItems.map((it) => ({ path: it.path, newname: it.name || it.file_name || path.posix.basename(String(it.path || '')) })),
        paths,
        destDir: cleanDest,
        targetDirPath: cleanDest,
      });
    } else if (provider === 'google_drive') {
      res = await client.moveFiles({ fids, fileIds: fids, paths, targetDirId, targetDirPath });
    } else if (provider === 'aliyun') {
      res = await client.moveFiles({ fileIds: fids, fids, toParentFileId: targetDirId || 'root', targetDirId: targetDirId || 'root' });
    } else if (provider === 'caiyun') {
      res = await client.moveFiles({ fileIds: fids, fids, toParentFileId: targetDirId || '/', targetDirId: targetDirId || '/' });
    } else if (provider === 'xunlei') {
      res = await client.moveFiles({ fileIds: fids, fids, toParentId: targetDirId || '', targetDirId: targetDirId || '' });
    } else {
      res = await client.moveFiles({ fids, fileIds: fids, toPdirFid: targetDirId || '0', targetDirId: targetDirId || '0' });
    }

    if (!res?.ok) {
      return {
        ok: false,
        status: 400,
        code: res?.code || 'MOVE_FAILED',
        message: res?.message || '云端移动文件失败',
      };
    }

    this.db.logAudit({
      actor: 'user',
      action: 'files.move',
      target: accountId,
      detail: { provider, count: safeItems.length, targetDirId, targetDirPath, skippedProtectedCount: skippedProtectedNames.length },
    });
    this._emitPulse({
      type: 'files_moved',
      provider,
      providers: [provider],
      stage: 3,
      label: `云端移动归档 ${safeItems.length} 项`,
    });

    return {
      ok: true,
      provider,
      movedCount: safeItems.length,
      skippedProtectedCount: skippedProtectedNames.length,
      skippedProtectedNames,
      targetDirId,
      targetDirPath,
      message: `已将 ${safeItems.length} 项移动至目标目录${skippedProtectedNames.length > 0 ? `（已自动跳过 ${skippedProtectedNames.length} 个受保护系统目录）` : ''}`,
    };
  }

  /**
   * 云盘在线智能整理归类（预览 dryRun=true / 执行 dryRun=false）：
   * - strategy='by_series'：按剧名/系列公共前缀自动建文件夹归拢散落多集文件；
   * - strategy='by_type'：按文件类型自动分类（视频合集 / 文档课件 / 压缩归档 / 工具软件 / 图片素材 / 音频资料 / 其他文件）；
   * - strategy='custom_folder'：将已勾选或当前目录散落文件归入指定新建文件夹 targetFolderName。
   * 铁律：永远自动跳过 systemProtected 受保护系统目录！
   */
  async organizeDirectory({
    accountId,
    dirId = '',
    dirPath = '/',
    strategy = 'by_series',
    targetFolderName = '',
    selectedFids = [],
    dryRun = true,
  } = {}) {
    const listed = await this.listDirectory({ accountId, dirId, dirPath, page: 1, size: 200 });
    if (!listed.ok) return listed;

    const provider = listed.provider;
    const allItems = Array.isArray(listed.items) ? listed.items : [];
    const selectedSet = Array.isArray(selectedFids) && selectedFids.length > 0 ? new Set(selectedFids.map(String)) : null;

    const skippedProtectedNames = [];
    const candidates = [];
    for (const it of allItems) {
      if (it.systemProtected) {
        skippedProtectedNames.push(it.name);
        continue;
      }
      if (selectedSet && !selectedSet.has(String(it.fid)) && !selectedSet.has(String(it.path))) continue;
      candidates.push(it);
    }

    const mode = String(strategy || 'by_series').trim().toLowerCase();
    const groupsMap = new Map(); // folderName -> { folderName, reason, items: [] }
    const addGroupItem = (folderName, reason, item) => {
      const cleanFolder = String(folderName || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
      if (!cleanFolder) return;
      // 如果该文件夹已存在于候选列表自身且就是它自己，绝不把自己移进自己
      if (item.isDir && item.name === cleanFolder) return;
      if (!groupsMap.has(cleanFolder)) {
        groupsMap.set(cleanFolder, { folderName: cleanFolder, reason, items: [] });
      }
      groupsMap.get(cleanFolder).items.push({
        fid: item.fid,
        name: item.name,
        path: item.path,
        isDir: Boolean(item.isDir),
        sizeBytes: Number(item.sizeBytes || 0),
      });
    };

    if (mode === 'custom_folder') {
      const cleanName = String(targetFolderName || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
      if (!cleanName) {
        return { ok: false, status: 400, code: 'FOLDER_NAME_REQUIRED', message: '自定义归类模式请填写目标文件夹名称 (targetFolderName)' };
      }
      for (const it of candidates) {
        addGroupItem(cleanName, '自定义归类文件夹', it);
      }
    } else if (mode === 'by_type') {
      const TYPE_FOLDERS = {
        video_series: { name: '视频合集', reason: '按视频文件类型自动归类' },
        ppt: { name: '文档课件', reason: '按 PPT/演示文档自动归类' },
        courseware: { name: '文档课件', reason: '按教学课件自动归类' },
        document: { name: '文档课件', reason: '按电子文档自动归类' },
        archive: { name: '压缩包', reason: '按压缩归档文件自动归类' },
        toolkit: { name: '工具软件', reason: '按安装包/工具软件自动归类' },
        image: { name: '图片素材', reason: '按图片文件自动归类' },
        audio: { name: '音频资料', reason: '按音频文件自动归类' },
        other: { name: '其他文件', reason: '未归类普通文件整理' },
      };
      for (const it of candidates) {
        if (it.isDir) continue;
        const cat = classifyFileCategory(it.name);
        const target = TYPE_FOLDERS[cat] || TYPE_FOLDERS.other;
        addGroupItem(target.name, target.reason, it);
      }
    } else {
      // 默认 by_series：先按剧名/分集前缀归拢，再对含明显公共前缀（如 "xxx - yyy" / "xxx_yyy" 且 >=2 项）的散落文件按公共前缀归拢
      const ungroupedFiles = [];
      for (const it of candidates) {
        if (it.isDir) continue;
        const series = extractSeriesBaseName(it.name, { isDir: false });
        if (series) {
          addGroupItem(series, '按剧名/分集自动识别系列', it);
        } else {
          ungroupedFiles.push(it);
        }
      }

      // 对未命中分集规则的文件，再按常见分隔符前缀聚类（同前缀 >= 2 项才建文件夹）
      const prefixBuckets = new Map();
      for (const it of ungroupedFiles) {
        const stem = path.extname(it.name) ? it.name.slice(0, -path.extname(it.name).length) : it.name;
        const m = /^([^_\-\s·—]{2,28})(?:[_\-\s·—]+)/.exec(stem);
        if (m && m[1]) {
          const pfx = m[1].trim();
          if (!prefixBuckets.has(pfx)) prefixBuckets.set(pfx, []);
          prefixBuckets.get(pfx).push(it);
        }
      }
      for (const [pfx, items] of prefixBuckets.entries()) {
        if (items.length >= 2) {
          for (const it of items) addGroupItem(pfx, `按公共前缀「${pfx}」聚合 (${items.length} 项)`, it);
        }
      }
    }

    const groups = [...groupsMap.values()]
      .filter((g) => g.items.length > 0)
      .map((g) => ({ ...g, count: g.items.length }))
      .sort((a, b) => b.count - a.count || a.folderName.localeCompare(b.folderName, 'zh-CN'));
    const totalToMove = groups.reduce((s, g) => s + g.count, 0);

    if (dryRun !== false) {
      return {
        ok: true,
        dryRun: true,
        provider,
        accountId,
        currentDirId: listed.currentDirId,
        currentDirPath: listed.currentDirPath,
        strategy: mode,
        groups,
        groupCount: groups.length,
        totalToMove,
        skippedProtectedCount: skippedProtectedNames.length,
        skippedProtectedNames,
        message:
          totalToMove > 0
            ? `预览完成：计划整理 ${totalToMove} 项至 ${groups.length} 个文件夹${skippedProtectedNames.length > 0 ? `（已自动跳过 ${skippedProtectedNames.length} 个系统保护目录）` : ''}`
            : '当前目录未发现需要归类整理的散落文件',
      };
    }

    if (totalToMove === 0) {
      return {
        ok: true,
        dryRun: false,
        provider,
        strategy: mode,
        groups: [],
        movedCount: 0,
        createdFolders: [],
        skippedProtectedCount: skippedProtectedNames.length,
        skippedProtectedNames,
        message: '当前目录无需整理',
      };
    }

    const existingDirByName = new Map(allItems.filter((it) => it.isDir).map((it) => [it.name, it]));
    const results = [];
    let movedTotal = 0;
    const createdFolders = [];

    for (const grp of groups) {
      let targetDir = existingDirByName.get(grp.folderName) || null;
      let targetDirId = targetDir ? targetDir.fid : '';
      let targetDirPath = targetDir
        ? targetDir.path
        : listed.currentDirPath === '/'
          ? `/${grp.folderName}`
          : `${listed.currentDirPath.replace(/\/+$/, '')}/${grp.folderName}`;

      if (!targetDir) {
        const mk = await this.createDirectory({
          accountId,
          parentDirId: listed.currentDirId,
          parentDirPath: listed.currentDirPath,
          name: grp.folderName,
        });
        if (!mk.ok) {
          results.push({ folderName: grp.folderName, ok: false, count: grp.items.length, message: mk.message || '新建分类文件夹失败' });
          continue;
        }
        targetDirId = String(mk.fid || mk.folder?.fid || mk.folder?.id || '');
        targetDirPath = String(mk.path || mk.folder?.path || targetDirPath);
        createdFolders.push({ name: grp.folderName, fid: targetDirId, path: targetDirPath });
      }

      const mv = await this.moveEntries({
        accountId,
        items: grp.items,
        targetDirId,
        targetDirPath,
      });
      if (mv.ok) {
        movedTotal += mv.movedCount;
        results.push({ folderName: grp.folderName, ok: true, movedCount: mv.movedCount, targetDirId, targetDirPath });
      } else {
        results.push({ folderName: grp.folderName, ok: false, count: grp.items.length, message: mv.message || '移动失败' });
      }
    }

    const succeededGroups = results.filter((r) => r.ok).length;
    return {
      ok: succeededGroups > 0,
      dryRun: false,
      provider,
      accountId,
      strategy: mode,
      groupCount: groups.length,
      succeededGroups,
      failedGroups: groups.length - succeededGroups,
      movedCount: movedTotal,
      createdFolders,
      skippedProtectedCount: skippedProtectedNames.length,
      skippedProtectedNames,
      results,
      message: `云端整理完成：已将 ${movedTotal} 项归入 ${succeededGroups}/${groups.length} 个文件夹${skippedProtectedNames.length > 0 ? `（已保护跳过 ${skippedProtectedNames.length} 个系统目录）` : ''}`,
    };
  }

  /**
   * 为网盘中已存在的历史文件或文件夹直接生成分享链接，并自动收录写入「03 资料库」（可选顺手推送外部聚合站）。
   * 彻底补齐“用户自行保存/历史存量资料无法一键生成分享链并纳入拉新资料库”的闭环！
   */
  async shareAndIndexEntries({
    accountId = '',
    items = [],
    mode = 'each',
    title = '',
    category = '',
    summary = '',
    passcode = '',
    addToLibrary = true,
    autoPush = false,
    pushTargetIds = [],
  } = {}) {
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return resolved;
    const { row, account, client: driver } = resolved;
    const provider = row.provider;

    const rawItems = Array.isArray(items) ? items : [];
    if (!rawItems.length) {
      return { ok: false, status: 400, code: 'ITEMS_REQUIRED', message: '请至少勾选 1 个云端文件或文件夹再生成分享链接' };
    }

    const validItems = [];
    const skippedProtected = [];
    for (const raw of rawItems) {
      const prot = detectSystemProtectedEntry(raw, { provider, isRoot: Boolean(raw.isRoot) });
      if (prot.systemProtected) {
        skippedProtected.push(String(raw.name || raw.file_name || raw.fid || '系统目录'));
        continue;
      }
      const fid = String(raw.fid || raw.fileId || raw.fsId || raw.id || '').trim();
      const name = String(raw.name || raw.file_name || fid).trim();
      if (!fid) continue;
      validItems.push({
        fid,
        fsId: String(raw.fsId || fid),
        path: String(raw.path || '').trim(),
        name,
        isDir: Boolean(raw.isDir ?? raw.dir),
        sizeBytes: Math.max(0, Number(raw.sizeBytes || raw.size || 0)),
      });
    }

    if (!validItems.length) {
      return {
        ok: false,
        status: 400,
        code: 'NO_SHAREABLE_ITEMS',
        message: skippedProtected.length
          ? `所选条目均为官方系统保护目录（${skippedProtected.join('、')}），不可公开分享`
          : '未找到有效的可分享文件 ID',
      };
    }

    if (typeof driver.createShareLink !== 'function') {
      return {
        ok: false,
        status: 400,
        code: 'SHARE_NOT_SUPPORTED',
        message: `${PROVIDER_DISPLAY_NAMES[provider] || provider} 驱动暂未启用一键公开建链接口`,
      };
    }

    const shareMode = mode === 'bundle' && validItems.length > 1 ? 'bundle' : 'each';
    const groups =
      shareMode === 'bundle'
        ? [
            {
              title: String(title || '').trim() || cleanResourceTitle(validItems[0].name) || `${validItems[0].name} 等 ${validItems.length} 项合集`,
              entries: validItems,
            },
          ]
        : validItems.map((it) => ({
            title:
              validItems.length === 1 && String(title || '').trim()
                ? String(title).trim()
                : cleanResourceTitle(it.name) || it.name,
            entries: [it],
          }));

    const results = [];
    let succeededCount = 0;
    let indexedCount = 0;
    let pushedCount = 0;

    for (const grp of groups) {
      const fids = grp.entries.map((e) => e.fid);
      const fsIds = grp.entries.map((e) => e.fsId || e.fid);
      const paths = grp.entries.map((e) => e.path || e.name).filter(Boolean);
      const totalBytes = grp.entries.reduce((s, e) => s + Number(e.sizeBytes || 0), 0);
      const cleanPwd = String(passcode || '').trim().slice(0, 8);
      const singleIsDir = grp.entries.length === 1 ? grp.entries[0].isDir : undefined;

      try {
        const shareRes = await driver.createShareLink({
          fids,
          fileIds: fids,
          fsIds,
          paths,
          title: grp.title,
          passcode: cleanPwd,
          pwd: cleanPwd,
          ...(singleIsDir !== undefined ? { isDir: singleIsDir } : {}),
        });

        const shareUrl = String(shareRes?.share_url || shareRes?.shareUrl || shareRes?.url || '').trim();
        const finalPwd = String(shareRes?.passcode || shareRes?.pass_code || shareRes?.pwd || cleanPwd || '').trim();
        if (!shareRes?.ok || !shareUrl) {
          results.push({
            ok: false,
            title: grp.title,
            provider,
            message: sanitizeDiagnosticMessage(shareRes?.message || '网盘建链未返回有效分享链接'),
          });
          continue;
        }

        succeededCount += 1;
        let libraryItem = null;
        let pushResult = null;

        if (addToLibrary !== false && this.library && typeof this.library.createItem === 'function') {
          const itemCategory = String(category || '').trim() || classifyFileCategory(grp.title) || 'other';
          libraryItem = this.library.createItem({
            title: grp.title,
            category: itemCategory,
            summary: String(summary || '').trim(),
            sourceType: 'cloud_existing',
            sizeBytes: totalBytes,
            fileCount: grp.entries.length,
            links: [
              {
                provider,
                accountId: account.id,
                shareUrl,
                passcode: finalPwd,
                status: 'alive',
              },
            ],
          });
          if (libraryItem?.id) {
            indexedCount += 1;
            if (autoPush && this.pushTargets && typeof this.pushTargets.pushLibraryItem === 'function') {
              try {
                pushResult = await this.pushTargets.pushLibraryItem(libraryItem.id, {
                  targetIds: Array.isArray(pushTargetIds) ? pushTargetIds : [],
                });
                if (pushResult?.ok) pushedCount += 1;
              } catch (pushErr) {
                pushResult = { ok: false, message: sanitizeDiagnosticMessage(pushErr?.message || pushErr) };
              }
            }
          }
        }

        results.push({
          ok: true,
          title: grp.title,
          provider,
          accountId: account.id,
          shareUrl,
          passcode: finalPwd,
          libraryItemId: libraryItem?.id || '',
          pushed: Boolean(pushResult?.ok),
          pushMessage: pushResult?.message || '',
        });
      } catch (err) {
        results.push({
          ok: false,
          title: grp.title,
          provider,
          message: sanitizeDiagnosticMessage(err?.message || err),
        });
      }
    }

    if (this.eventBus && succeededCount > 0) {
      this.eventBus.emit('topology.pulse', {
        type: 'cloud_share_indexed',
        provider,
        stage: 5,
        count: succeededCount,
      });
    }

    const failedCount = results.length - succeededCount;
    return {
      ok: succeededCount > 0,
      provider,
      accountId: account.id,
      mode: shareMode,
      total: results.length,
      succeededCount,
      failedCount,
      indexedCount,
      pushedCount,
      skippedProtectedCount: skippedProtected.length,
      results,
      message:
        succeededCount > 0
          ? `已成功生成 ${succeededCount}/${results.length} 条真实分享链接${indexedCount ? `并收录入资料库` : ''}${pushedCount ? ` · 已自动推送 ${pushedCount} 条上架外部聚合站` : ''}${failedCount ? `（${failedCount} 项失败）` : ''}`
          : results[0]?.message || '生成分享链接失败，请检查该网盘登录态或文件分享权限',
    };
  }
}
