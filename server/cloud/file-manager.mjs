/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【在线跨网盘文件管理器：目录浏览 / 建目录 / 安全删除 / 实时预览批量重命名 / 勾选批量下载 (server/cloud/file-manager.mjs)】
 * 统一封装 7 大网盘（夸克/百度/UC/阿里/迅雷/移动/Google Drive），纯原生零第三方依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { cleanResourceTitle, isCloudAdFileName, sanitizeDiagnosticMessage } from './base.mjs';
import { formatShareBytesHuman, inspectShareContents } from './link-checker.mjs';
import { classifyFileCategory, extractSeriesBaseName } from '../media/processor.mjs';

const ILLEGAL_FILENAME_RE = /[<>:"/\\|?*\x00-\x1f]/;

const SUBITEM_SYSTEM_OR_AUX_NAMES = new Set([
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  '__macosx',
  '@eadir',
  'system volume information',
  '$recycle.bin',
  'sub',
  'subs',
  'subtitle',
  'subtitles',
  '字幕',
  '中文字幕',
  '外挂字幕',
  'poster',
  'posters',
  'cover',
  'covers',
  '封面',
  '海报',
  'image',
  'images',
  'img',
  'imgs',
  'pic',
  'pics',
  'font',
  'fonts',
  '字体',
  'sample',
  'samples',
  'extra',
  'extras',
  '花絮',
  '预告',
  '预告片',
  '先导片',
  '彩蛋',
  '特典',
  '附件',
  '素材',
  '00_官方说明与福利',
]);

const SUBITEM_BRAND_KIT_RE = /^00[_-].*(?:说明|福利|二维码|进群|海报|关注|防失联|推广)/i;

const SUBITEM_MEANINGLESS_FRAGMENT_RE =
  /^(?:(?:\d{1,4}(?:[-_~]\d{1,4})?)|(?:(?:ep?|episode|vol|part|pt|cd|disc|disk|ch|chapter|season|s|p|sp|ova|oad|op|ed|pv|cm|ncop|nced)\s*[-_.#]?\s*\d{0,4}(?:\s*[-_~]\s*\d{1,4})?)|(?:s\d{1,2}\s*e\d{1,4}(?:\s*[-_~]\s*e?\d{1,4})?)|(?:第?\s*[0-9一二三四五六七八九十百千万零两]+\s*[-_~至到]?\s*[0-9一二三四五六七八九十百千万零两]*\s*[集话期讲课章部季卷回节篇册番])|(?:上集|下集|中集|全集|合集|完结|大结局|番外\d*|特别篇\d*|剧场版|正片|未删减|蓝光|原盘|高码率|国语|粤语|日语|英语|中字|双语|简中|繁中|4k|2k|1080p|720p|2160p|hdr|hdr10|60fps|120fps|hevc|x265|x264|h264|h265|aac|flac|mp4|mkv|avi|ts))$/i;

const SUBITEM_STRIP_EXT_RE =
  /\.(?:mp4|mkv|avi|mov|flv|wmv|ts|m4v|webm|rmvb|iso|pdf|docx?|xlsx?|pptx?|txt|md|epub|mobi|azw3|zip|rar|7z|tar|gz|bz2|xz|mp3|flac|wav|m4a|aac|ogg|srt|ass|ssa|vtt|jpg|jpeg|png|webp|gif|bmp|nfo|sfv|torrent|apk|dmg|exe|msi)$/i;

/**
 * 清洗并筛选合集内层子作品名：
 * - 自动过滤广告垃圾文件、系统隐藏文件、纯字幕/海报辅助目录与纯分集碎片（如 01.mp4 / 第1集.mp4 / EP02 / 4K）；
 * - 若文件名带剧名+分集号（如 "吞噬星空 第01集.mp4"），提炼出核心作品名 "吞噬星空" 方便去重检索；
 * - 无效碎片返回空字符串 ''。
 */
const SUBITEM_INSTALLER_EXT_RE = /\.(?:exe|msi|dmg|apk)$/i;

export function cleanSubItemName(rawName = '', { isDir = false } = {}) {
  const original = String(rawName || '').trim();
  if (!original) return '';
  if (original.startsWith('.') && original.length <= 24) return '';
  if (SUBITEM_BRAND_KIT_RE.test(original)) return '';
  if (!isDir) {
    // 工具软件合集内的正常安装包（如 xxx-setup.exe/.dmg/.apk/.msi）不能被当作高危执行广告误杀，仅检查去后缀后的名称是否命中引流广告词
    if (SUBITEM_INSTALLER_EXT_RE.test(original)) {
      const stemCheck = original.replace(SUBITEM_INSTALLER_EXT_RE, '').trim();
      if (isCloudAdFileName(`${stemCheck}.txt`)) return '';
    } else if (isCloudAdFileName(original)) {
      return '';
    }
  }
  if (isDir && isCloudAdFileName(`${original}.txt`)) return '';

  const origLower = original.toLowerCase();
  if (SUBITEM_SYSTEM_OR_AUX_NAMES.has(origLower)) return '';

  let candidate = original;
  if (!isDir) {
    // 先尝试从带分集号的文件名提取核心作品名（如 "吞噬星空 第01集.mp4" -> "吞噬星空"）
    const seriesName = extractSeriesBaseName(original, { isDir: false });
    if (seriesName && seriesName.length >= 2) {
      candidate = seriesName;
    } else {
      candidate = original.replace(SUBITEM_STRIP_EXT_RE, '').trim();
    }
  }

  // 剔除引流广告噪音（但不让 cleanResourceTitle 把合法短作品名替换成占位词）
  const adCleaned = cleanResourceTitle(candidate);
  if (adCleaned && adCleaned !== '未命名资料包') {
    candidate = adCleaned;
  }

  candidate = candidate
    .replace(/^[\s\-_·•]+|[\s\-_·•]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!candidate || candidate.length < 2) return '';
  const candLower = candidate.toLowerCase();
  if (SUBITEM_SYSTEM_OR_AUX_NAMES.has(candLower)) return '';
  if (SUBITEM_MEANINGLESS_FRAGMENT_RE.test(candidate)) return '';
  // 纯数字或标点组合视为碎片
  if (/^[\d\s\-_.#()（）[\]【】]+$/.test(candidate)) return '';
  return candidate.slice(0, 120);
}

const FOLDER_SIZE_CACHE_TTL_MS = 5 * 60 * 1000;
const FOLDER_SIZE_CACHE_MAX_ENTRIES = 2000;
const FOLDER_SIZE_MAX_BATCH = 30;
const FOLDER_SIZE_CONCURRENCY = 3;
const FOLDER_SIZE_NORMAL_LIMITS = Object.freeze({ maxDepth: 4, maxApiCalls: 18, timeoutMs: 6000 });
const FOLDER_SIZE_DEEP_LIMITS = Object.freeze({ maxDepth: 10, maxApiCalls: 80, timeoutMs: 25000 });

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
  constructor({ db, pool, tasks, brandKit = null, library = null, pushTargets = null, eventBus = null, httpClient = null } = {}) {
    this.db = db;
    this.pool = pool;
    this.tasks = tasks;
    this.brandKit = brandKit;
    this.library = library;
    this.pushTargets = pushTargets;
    this.eventBus = eventBus;
    this.httpClient = typeof httpClient === 'function' ? httpClient : null;
    this._folderSizeCache = new Map();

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
      res = await client.listDir({ remoteDir: sub, parentId: isRootAlias ? '' : rawDirId, pageSize: size });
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
        mimeType: String(f.mimeType || ''),
        phase: String(f.phase || ''),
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

  /**
   * 05 云盘管理「全盘深度模糊搜索」：
   * 1. 优先调用各网盘原生搜索 API（夸克/UC /file/search、百度 /api/search?recursion=1、阿里 /adrive/v3/file/search、Google Drive /files 或 rclone lsjson --recursive 等）；
   * 2. 若某网盘原生搜索失败、暂不支持或需要在指定子目录范围下精确搜索，自动优雅降级为受控 BFS 多层递归遍历搜索（默认最高 8 层深度）；
   * 3. 全链路严格大小写不敏感模糊匹配（toLowerCase().includes(q.toLowerCase())），并标准化返回 id/name/isDir/size/path/parentId/parentPath/updatedAt。
   */
  async searchFiles({
    accountId,
    query = '',
    dirId = '',
    dirPath = '/',
    limit = 100,
    maxDepth = 8,
    maxApiCalls = 80,
    timeoutMs = 15000,
  } = {}) {
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return resolved;
    const { row, account, client } = resolved;
    const provider = row.provider;
    const aid = String(account.id || row.id || accountId || '').trim();
    const cleanQuery = String(query || '').trim();
    const safeLimit = Math.max(1, Math.min(200, Number(limit || 100)));

    if (!cleanQuery) {
      return {
        ok: true,
        accountId: aid,
        provider,
        query: '',
        strategy: 'native_search',
        entries: [],
        items: [],
        total: 0,
        truncated: false,
      };
    }

    const qLower = cleanQuery.toLowerCase();
    const qTokens = qLower.split(/\s+/).filter(Boolean);
    const matchesQuery = (name) => {
      const low = String(name || '').toLowerCase();
      if (!low) return false;
      if (low.includes(qLower)) return true;
      return qTokens.length > 1 && qTokens.every((tok) => low.includes(tok));
    };

    const rawDirId = String(dirId ?? '').trim();
    const rawDirPath = String(dirPath || '/').trim() || '/';
    const cleanDirPath = rawDirPath === '/' ? '/' : `/${rawDirPath.replace(/^\/+|\/+$/g, '')}`;
    const isRootDirId = rawDirId === '' || rawDirId === '0' || rawDirId === '/' || rawDirId === 'root';
    const isRootDirPath = cleanDirPath === '/';
    const isRootScope = isRootDirId && isRootDirPath;

    const rootDirIdForProvider =
      provider === 'baidu'
        ? '/'
        : provider === 'aliyun'
          ? 'root'
          : provider === 'caiyun'
            ? '/'
            : provider === 'xunlei'
              ? ''
              : provider === 'google_drive'
                ? 'root'
                : '0';

    const startDirId =
      provider === 'baidu'
        ? cleanDirPath
        : isRootDirId
          ? rootDirIdForProvider
          : rawDirId;

    const formatEntry = (f, { fallbackParentId = '', fallbackParentPath = '/' } = {}) => {
      const fid = String(f.fid || f.file_id || f.id || f.fs_id || f.path || '').trim();
      const name = String(f.file_name || f.server_filename || f.name || '').trim();
      const isDir = Boolean(f.dir || f.isdir || f.isDir);
      const sizeBytes = Math.max(0, Number(f.size ?? f.sizeBytes ?? 0));
      let fullPath = String(f.path || '').trim();
      let parentPath = String(f.parent_path || f.parentPath || '').trim();
      const parentId = String(f.pdir_fid ?? f.parent_file_id ?? f.parent_id ?? f.parentId ?? fallbackParentId ?? '').trim();

      if (fullPath) {
        if (!fullPath.startsWith('/')) fullPath = `/${fullPath}`;
        if (!parentPath) {
          const idx = fullPath.lastIndexOf('/');
          parentPath = idx > 0 ? fullPath.slice(0, idx) : '/';
        }
      } else {
        if (!parentPath) {
          if (fallbackParentPath) {
            parentPath = fallbackParentPath;
          } else if (!parentId || parentId === '0' || parentId === 'root' || parentId === '/') {
            parentPath = '/';
          } else {
            parentPath = '';
          }
        }
        const normalizedParent = parentPath === '/' ? '' : parentPath.replace(/\/+$/, '');
        fullPath = parentPath ? `${normalizedParent}/${name}` : `/${name}`;
      }

      const rawTs = Number(f.updated_at || 0);
      const updatedAt = rawTs
        ? new Date(rawTs < 1e12 ? rawTs * 1000 : rawTs).toISOString()
        : String(f.mod_time || f.updatedAt || '');

      const isRootParent = !parentId || parentId === '0' || parentId === 'root' || parentId === '/';
      const prot = detectSystemProtectedEntry(
        { ...f, path: fullPath, isDir, dir: isDir },
        { provider, isRoot: parentPath === '/' || isRootParent }
      );

      return {
        id: fid,
        fid,
        fileId: fid,
        fsId: f.fs_id ?? null,
        name,
        isDir,
        size: sizeBytes,
        sizeBytes,
        path: fullPath,
        parentId: parentId || (parentPath === '/' ? rootDirIdForProvider : ''),
        parentPath: parentPath || (isRootParent ? '/' : ''),
        updatedAt,
        formatType: String(f.format_type || ''),
        mimeType: String(f.mimeType || f.mime_type || ''),
        phase: String(f.phase || ''),
        systemProtected: prot.systemProtected,
        renameDisabled: prot.renameDisabled,
        deleteDisabled: prot.deleteDisabled,
        protectedReason: prot.protectedReason,
      };
    };

    const sortEntries = (list) => {
      list.sort((a, b) => {
        const aExact = a.name.toLowerCase() === qLower ? 1 : 0;
        const bExact = b.name.toLowerCase() === qLower ? 1 : 0;
        if (aExact !== bExact) return bExact - aExact;
        if (a.isDir !== b.isDir) return Number(b.isDir) - Number(a.isDir);
        const aDepth = (a.path.match(/\//g) || []).length;
        const bDepth = (b.path.match(/\//g) || []).length;
        if (aDepth !== bDepth) return aDepth - bDepth;
        return a.name.localeCompare(b.name, 'zh-CN');
      });
      return list;
    };

    // 1. 优先尝试原生搜索（根目录全盘搜索，或百度/Google Drive rclone 支持指定目录作用域原生搜索）
    const nativeSupportsScope = isRootScope || provider === 'baidu' || provider === 'google_drive';
    if (typeof client.searchFiles === 'function' && nativeSupportsScope) {
      let nativeRes = null;
      try {
        nativeRes = await client.searchFiles({
          query: cleanQuery,
          dirId: startDirId,
          dirPath: cleanDirPath,
          limit: safeLimit,
        });
      } catch (err) {
        nativeRes = { ok: false, code: 'NATIVE_SEARCH_EXCEPTION', message: sanitizeDiagnosticMessage(err?.message || err) };
      }

      if (nativeRes?.ok) {
        const rawList = Array.isArray(nativeRes.files) ? nativeRes.files : Array.isArray(nativeRes.entries) ? nativeRes.entries : [];
        const dedup = new Set();
        const entries = [];
        for (const f of rawList) {
          const name = String(f.file_name || f.server_filename || f.name || '').trim();
          if (!matchesQuery(name)) continue;
          const entry = formatEntry(f, { fallbackParentId: '', fallbackParentPath: '' });
          const key = `${entry.id || ''}::${entry.path}`;
          if (dedup.has(key)) continue;
          dedup.add(key);
          entries.push(entry);
          if (entries.length >= safeLimit) break;
        }
        sortEntries(entries);
        return {
          ok: true,
          accountId: aid,
          provider,
          query: cleanQuery,
          strategy: 'native_search',
          entries,
          items: entries,
          total: entries.length,
          upstreamTotal: Number(nativeRes.total ?? entries.length),
          truncated: entries.length >= safeLimit,
        };
      }

      // 凭据本身失效直接透传错误，避免无效降级扫描
      if (nativeRes?.code === 'AUTH_EXPIRED' || nativeRes?.code === 'CREDENTIAL_MISSING') {
        return {
          ok: false,
          status: 400,
          code: nativeRes.code,
          message: nativeRes.message || '网盘账号登录态已失效，无法执行全盘搜索',
        };
      }
    }

    // 2. 自动优雅降级：受控 BFS 多层递归遍历搜索（默认最深 8 层、大小写不敏感子串模糊匹配）
    const depthLimit = Math.max(1, Math.min(12, Number(maxDepth || 8)));
    const callLimit = Math.max(6, Math.min(200, Number(maxApiCalls || 80)));
    const deadline = Date.now() + Math.max(2000, Number(timeoutMs || 15000));

    const rootVisitKey =
      provider === 'baidu' || provider === 'google_drive'
        ? cleanDirPath || startDirId || '/'
        : startDirId || cleanDirPath || '0';
    const queue = [{ id: startDirId, path: cleanDirPath, depth: 0 }];
    const visited = new Set([rootVisitKey]);
    const entries = [];
    const seenResult = new Set();
    let apiCalls = 0;
    let scannedDirs = 0;
    let truncated = false;

    while (queue.length > 0 && entries.length < safeLimit) {
      if (Date.now() >= deadline || apiCalls >= callLimit) {
        truncated = true;
        break;
      }
      const cur = queue.shift();
      scannedDirs += 1;
      let page = 1;
      let marker = '';
      let pageCursor = '';
      let keepPaging = true;

      while (keepPaging && entries.length < safeLimit) {
        if (Date.now() >= deadline || apiCalls >= callLimit) {
          truncated = true;
          break;
        }
        apiCalls += 1;
        let pageRes;
        try {
          pageRes = await this._listPageForFolderSize({
            client,
            provider,
            dirId: cur.id,
            dirPath: cur.path,
            page,
            marker,
            pageCursor,
          });
        } catch (err) {
          pageRes = { ok: false, message: sanitizeDiagnosticMessage(err?.message || err) };
        }

        if (!pageRes?.ok) {
          if (cur.depth === 0 && page === 1 && apiCalls === 1) {
            return {
              ok: false,
              status: 400,
              code: pageRes?.code || 'SEARCH_FAILED',
              message: pageRes?.message || '全盘深度搜索失败',
            };
          }
          truncated = true;
          break;
        }

        const files = Array.isArray(pageRes.files) ? pageRes.files : [];
        for (const f of files) {
          const isDir = Boolean(f.dir || f.isdir);
          const childName = String(f.file_name || f.server_filename || f.name || '').trim();
          const childId = String(f.fid || f.file_id || f.id || f.fs_id || f.path || '').trim();
          const parentBase = cur.path === '/' ? '' : cur.path.replace(/\/+$/, '');
          const rawChildPath = String(f.path || '').trim();
          const childPath = rawChildPath
            ? (rawChildPath.startsWith('/') ? rawChildPath : `/${rawChildPath}`)
            : `${parentBase}/${childName}`;

          if (matchesQuery(childName)) {
            const entry = formatEntry(
              { ...f, path: childPath, pdir_fid: cur.id, parent_path: cur.path },
              { fallbackParentId: cur.id, fallbackParentPath: cur.path }
            );
            const rKey = `${entry.id || ''}::${entry.path}`;
            if (!seenResult.has(rKey)) {
              seenResult.add(rKey);
              entries.push(entry);
              if (entries.length >= safeLimit) {
                truncated = true;
                break;
              }
            }
          }

          if (isDir) {
            const prot = detectSystemProtectedEntry({ ...f, path: childPath, isDir: true }, { provider, isRoot: cur.path === '/' });
            if (prot.systemProtected) continue;
            const visitKey = provider === 'baidu' || provider === 'google_drive' ? childPath || childId : childId || childPath;
            if (visitKey && !visited.has(visitKey)) {
              if (cur.depth + 1 < depthLimit) {
                visited.add(visitKey);
                queue.push({ id: childId, path: childPath, depth: cur.depth + 1 });
              } else {
                truncated = true;
              }
            }
          }
        }

        if (pageRes.hasMore && entries.length < safeLimit) {
          page = pageRes.nextPage;
          marker = pageRes.nextMarker;
          pageCursor = pageRes.nextCursor;
        } else {
          keepPaging = false;
        }
      }
    }

    sortEntries(entries);
    return {
      ok: true,
      accountId: aid,
      provider,
      query: cleanQuery,
      strategy: 'deep_bfs',
      entries,
      items: entries,
      total: entries.length,
      scannedDirs,
      maxDepth: depthLimit,
      truncated,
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
    this.invalidateFolderSizeCache(accountId);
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
    this.invalidateFolderSizeCache(accountId);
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

    if (succeeded > 0) {
      this.invalidateFolderSizeCache(accountId);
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
    if (totalAttachedCount > 0) {
      this.invalidateFolderSizeCache(payload.accountId);
    }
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

    this.invalidateFolderSizeCache(accountId);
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
   * 全层深度递归采集合集文件夹（或多选目录/文件集合）下每一层的子目录名、有效作品文件名与总容量：
   * - 不限文件体积大小（1 KB 到 10 TB 全量递归），支持最深 maxDepth（默认 12 层）全层遍历，严格用 visitedIds 防环路；
   * - 自动过滤广告垃圾文件与纯分集碎片（如 01.mp4 / 第1集.mp4），按层级由浅入深去重汇总，默认上限 3000 项；
   * - 兼容单文件夹对象或「合集模式」多选条目数组。
   */
  async collectCollectionSubItems(
    accountId,
    folderEntry,
    { maxDepth = 12, maxItems = 3000, maxApiCalls = 120, timeoutMs = 25000, includeRootDirs = false } = {}
  ) {
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) {
      return {
        ok: false,
        code: resolved.code,
        message: resolved.message,
        subItems: [],
        totalSizeBytes: 0,
        sizeText: '',
        scannedDirs: 0,
        scannedFiles: 0,
        maxDepthReached: 0,
        partial: false,
      };
    }

    const { row, client } = resolved;
    const provider = row.provider;
    const aid = String(row.id || accountId || '').trim();
    const depthLimit = Math.max(1, Math.min(20, Number(maxDepth || 12)));
    const itemLimit = Math.max(1, Math.min(5000, Number(maxItems || 3000)));
    const callLimit = Math.max(4, Math.min(300, Number(maxApiCalls || 120)));
    const deadline = Date.now() + Math.max(2000, Number(timeoutMs || 25000));

    const rawEntries = Array.isArray(folderEntry) ? folderEntry : folderEntry ? [folderEntry] : [];
    const dirsByDepth = [];
    const filesByDepth = [];
    const pushBucket = (buckets, depth, val) => {
      if (!buckets[depth]) buckets[depth] = [];
      buckets[depth].push(val);
    };

    const queue = [];
    const visitedIds = new Set();

    let totalSizeBytes = 0;
    let cachedFloorBytes = 0;
    let scannedDirs = 0;
    let scannedFiles = 0;
    let maxDepthReached = 0;
    let apiCalls = 0;
    let partial = false;

    for (const raw of rawEntries) {
      if (!raw || typeof raw !== 'object') continue;
      const fid = String(raw.fid || raw.fileId || raw.id || '').trim();
      const rawPath = String(raw.path || '').trim();
      const name = String(raw.name || raw.file_name || raw.server_filename || '').trim();
      const isDir = Boolean(raw.isDir ?? raw.dir ?? raw.isdir);
      const entryBytes = Math.max(0, Number(raw.sizeBytes || raw.size || 0));

      if (!isDir) {
        scannedFiles += 1;
        totalSizeBytes += entryBytes;
        const cleaned = cleanSubItemName(name, { isDir: false });
        if (cleaned) pushBucket(filesByDepth, 0, cleaned);
        continue;
      }

      if (includeRootDirs) {
        const cleanedDir = cleanSubItemName(name, { isDir: true });
        if (cleanedDir) pushBucket(dirsByDepth, 0, cleanedDir);
      }

      const folderKey = fid || rawPath;
      const cached = folderKey ? this._readFolderSizeCache(aid, folderKey, false) : null;
      if (cached && Number(cached.sizeBytes || 0) > 0) {
        cachedFloorBytes += Number(cached.sizeBytes || 0);
      } else if (entryBytes > 0) {
        cachedFloorBytes += entryBytes;
      }

      const visitKey = provider === 'baidu' || provider === 'google_drive' ? rawPath || fid : fid || rawPath;
      if (visitKey && !visitedIds.has(visitKey)) {
        visitedIds.add(visitKey);
        queue.push({ id: fid, path: rawPath, depth: 0 });
      }
    }

    while (queue.length > 0) {
      if (Date.now() >= deadline || apiCalls >= callLimit) {
        partial = true;
        break;
      }
      const cur = queue.shift();
      if (cur.depth + 1 > maxDepthReached) maxDepthReached = cur.depth + 1;
      let page = 1;
      let marker = '';
      let pageCursor = '';
      let keepPaging = true;

      while (keepPaging) {
        if (Date.now() >= deadline || apiCalls >= callLimit) {
          partial = true;
          break;
        }
        apiCalls += 1;
        let pageRes;
        try {
          pageRes = await this._listPageForFolderSize({
            client,
            provider,
            dirId: cur.id,
            dirPath: cur.path,
            page,
            marker,
            pageCursor,
          });
        } catch (err) {
          pageRes = { ok: false, message: err?.message || String(err) };
        }
        if (!pageRes?.ok) {
          partial = true;
          break;
        }

        const files = Array.isArray(pageRes.files) ? pageRes.files : [];
        if (pageRes.truncatedNoNextToken) partial = true;

        for (const f of files) {
          const isDir = Boolean(f.dir || f.isdir);
          const childName = String(f.file_name || f.server_filename || f.name || '').trim();
          const childId = String(f.fid || f.file_id || f.id || f.fs_id || f.path || '').trim();
          const childPath =
            String(f.path || '').trim() ||
            (provider === 'baidu' || provider === 'google_drive'
              ? `${String(cur.path || '/').replace(/\/+$/, '')}/${childName}`
              : '');

          if (!isDir) {
            scannedFiles += 1;
            totalSizeBytes += Math.max(0, Number(f.size || 0));
            const cleaned = cleanSubItemName(childName, { isDir: false });
            if (cleaned) pushBucket(filesByDepth, cur.depth, cleaned);
            continue;
          }

          scannedDirs += 1;
          const prot = detectSystemProtectedEntry({ ...f, path: childPath }, { provider, isRoot: false });
          if (prot.systemProtected) continue;

          const cleanedDir = cleanSubItemName(childName, { isDir: true });
          if (cleanedDir) pushBucket(dirsByDepth, cur.depth, cleanedDir);

          const visitKey = provider === 'baidu' || provider === 'google_drive' ? childPath || childId : childId || childPath;
          if (visitKey && !visitedIds.has(visitKey) && cur.depth + 1 < depthLimit) {
            visitedIds.add(visitKey);
            queue.push({ id: childId, path: childPath, depth: cur.depth + 1 });
          } else if (visitKey && !visitedIds.has(visitKey) && cur.depth + 1 >= depthLimit) {
            partial = true;
          }
        }

        if (pageRes.hasMore) {
          page = pageRes.nextPage;
          marker = pageRes.nextMarker;
          pageCursor = pageRes.nextCursor;
        } else {
          keepPaging = false;
        }
      }
    }

    // 由浅入深汇总全部层级（优先各层子目录名，再各层有效作品文件名，确保深层子作品绝不丢失）
    const subItems = [];
    const seenNames = new Set();
    const appendFrom = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const name of arr) {
        const key = name.toLowerCase();
        if (seenNames.has(key)) continue;
        seenNames.add(key);
        subItems.push(name);
        if (subItems.length >= itemLimit) return;
      }
    };
    const totalLevels = Math.max(dirsByDepth.length, filesByDepth.length);
    for (let d = 0; d < totalLevels && subItems.length < itemLimit; d++) {
      appendFrom(dirsByDepth[d]);
    }
    for (let d = 0; d < totalLevels && subItems.length < itemLimit; d++) {
      appendFrom(filesByDepth[d]);
    }

    const finalBytes = Math.max(totalSizeBytes, cachedFloorBytes);
    return {
      ok: true,
      subItems,
      totalSizeBytes: finalBytes,
      sizeText: finalBytes > 0 ? formatShareBytesHuman(finalBytes) : '',
      scannedDirs,
      scannedFiles,
      maxDepthReached,
      partial,
    };
  }

  /**
   * 通过免登录分享目录树全层深度递归钻取（inspectShareContents）采集分享链下全部层级的子作品名与总容量（不限体积，默认 maxDepth=12 / maxItems=3000 / maxApiCalls=120 / timeoutMs=25000）。
   */
  async _collectSubItemsFromShareLink(
    link,
    { maxDepth = 12, maxItems = 3000, maxApiCalls = 120, timeoutMs = 25000 } = {}
  ) {
    const shareUrl = String(link?.shareUrl || link?.url || '').trim();
    if (!shareUrl) return { ok: false, subItems: [], totalSizeBytes: 0, scannedDirs: 0, scannedFiles: 0, maxDepthReached: 0 };

    const depthLimit = Math.max(1, Math.min(20, Number(maxDepth || 12)));
    const itemLimit = Math.max(1, Math.min(5000, Number(maxItems || 3000)));
    const callLimit = Math.max(2, Math.min(300, Number(maxApiCalls || 120)));
    const deadline = Date.now() + Math.max(2000, Number(timeoutMs || 25000));

    const rootRes = await inspectShareContents({
      shareUrl,
      passcode: link.passcode || '',
      provider: link.provider || '',
      dirId: '',
      dirPath: '',
      pool: this.pool,
      httpClient: this.httpClient,
    });
    if (!rootRes?.ok) {
      return { ok: false, message: rootRes?.message || '分享目录树读取失败', subItems: [], totalSizeBytes: 0, scannedDirs: 0, scannedFiles: 0, maxDepthReached: 0 };
    }

    let apiCalls = 1;
    let totalSizeBytes = Math.max(0, Number(rootRes.totalSizeBytes || 0));
    let scannedBytes = 0;
    let scannedDirs = 0;
    let scannedFiles = 0;
    let maxDepthReached = 1;

    const rootItems = Array.isArray(rootRes.items) ? rootRes.items : [];
    const dirsByDepth = [];
    const filesByDepth = [];
    const pushBucket = (buckets, depth, val) => {
      if (!buckets[depth]) buckets[depth] = [];
      buckets[depth].push(val);
    };

    const queue = [];
    const visitedIds = new Set();

    // 若分享根下只有 1 个外层总文件夹（最常见的大合集分享结构），自动将其视为深度 0 穿透展开全层子树
    const singleWrapperDir = rootItems.length === 1 && rootItems[0].isDir ? rootItems[0] : null;
    if (singleWrapperDir) {
      const wKey = singleWrapperDir.fid || singleWrapperDir.path;
      if (wKey) {
        visitedIds.add(wKey);
        queue.push({ dirId: singleWrapperDir.fid, dirPath: singleWrapperDir.path, depth: 0 });
      }
    } else {
      for (const it of rootItems) {
        if (!it.isDir) {
          scannedFiles += 1;
          scannedBytes += Math.max(0, Number(it.sizeBytes || 0));
          const c = cleanSubItemName(it.name, { isDir: false });
          if (c) pushBucket(filesByDepth, 0, c);
        } else {
          scannedDirs += 1;
          const c = cleanSubItemName(it.name, { isDir: true });
          if (c) pushBucket(dirsByDepth, 0, c);
          const k = it.fid || it.path;
          if (k && !visitedIds.has(k) && depthLimit > 1) {
            visitedIds.add(k);
            queue.push({ dirId: it.fid, dirPath: it.path, depth: 1 });
          }
        }
      }
    }

    while (queue.length > 0 && apiCalls < callLimit && Date.now() < deadline) {
      const cur = queue.shift();
      if (cur.depth + 1 > maxDepthReached) maxDepthReached = cur.depth + 1;
      apiCalls += 1;
      const subRes = await inspectShareContents({
        shareUrl,
        passcode: link.passcode || '',
        provider: link.provider || rootRes.provider || '',
        dirId: cur.dirId,
        dirPath: cur.dirPath,
        pool: this.pool,
        httpClient: this.httpClient,
      });
      if (!subRes?.ok) continue;
      for (const it of subRes.items || []) {
        if (!it.isDir) {
          scannedFiles += 1;
          scannedBytes += Math.max(0, Number(it.sizeBytes || 0));
          const c = cleanSubItemName(it.name, { isDir: false });
          if (c) pushBucket(filesByDepth, cur.depth, c);
        } else {
          scannedDirs += 1;
          const c = cleanSubItemName(it.name, { isDir: true });
          if (c) pushBucket(dirsByDepth, cur.depth, c);
          const k = it.fid || it.path;
          if (k && !visitedIds.has(k) && cur.depth + 1 < depthLimit) {
            visitedIds.add(k);
            queue.push({ dirId: it.fid, dirPath: it.path, depth: cur.depth + 1 });
          }
        }
      }
    }

    const subItems = [];
    const seen = new Set();
    const appendFrom = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const name of arr) {
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        subItems.push(name);
        if (subItems.length >= itemLimit) return;
      }
    };
    const totalLevels = Math.max(dirsByDepth.length, filesByDepth.length);
    for (let d = 0; d < totalLevels && subItems.length < itemLimit; d++) {
      appendFrom(dirsByDepth[d]);
    }
    for (let d = 0; d < totalLevels && subItems.length < itemLimit; d++) {
      appendFrom(filesByDepth[d]);
    }

    const finalBytes = Math.max(totalSizeBytes, scannedBytes);
    return {
      ok: true,
      provider: rootRes.provider || link.provider || '',
      subItems,
      totalSizeBytes: finalBytes,
      sizeText: finalBytes > 0 ? formatShareBytesHuman(finalBytes) : '',
      scannedDirs,
      scannedFiles,
      maxDepthReached,
    };
  }

  /**
   * 手动刷新资料库已有合集条目的全层内层子作品索引与容量（不限体积，默认全层递归 maxDepth=12 / maxItems=3000）：
   * 1. 优先复用建链时记录的云盘源目录 (meta.sourceAccountId + meta.sourceEntries) 全层递归扫描；
   * 2. 无源目录或源目录失效时，自动免登录递归钻取资料库公开分享链树 (inspectShareContents) 采集全部嵌套子作品；
   * 3. 同步写回 library_items.sub_items_json / size_bytes / aliases（并入前 30 核心作品名），可选立即推送外部聚合站。
   */
  async refreshLibraryItemIndex(
    itemId,
    { maxDepth = 12, maxItems = 3000, maxApiCalls = 120, timeoutMs = 25000, autoPush = false, pushTargetIds = [] } = {}
  ) {
    if (!this.library || typeof this.library.getItem !== 'function') {
      return { ok: false, status: 500, code: 'LIBRARY_UNAVAILABLE', message: '资料库模块未就绪' };
    }
    const cleanId = String(itemId || '').trim();
    const item = this.library.getItem(cleanId);
    if (!item) {
      return { ok: false, status: 404, code: 'ITEM_NOT_FOUND', message: '资料不存在' };
    }

    let collected = null;
    let indexSource = '';
    const errors = [];

    const meta = item.meta && typeof item.meta === 'object' ? item.meta : {};
    if (meta.sourceAccountId && Array.isArray(meta.sourceEntries) && meta.sourceEntries.length > 0) {
      const dirRes = await this.collectCollectionSubItems(meta.sourceAccountId, meta.sourceEntries, {
        maxDepth,
        maxItems,
        maxApiCalls,
        timeoutMs,
        includeRootDirs: meta.sourceEntries.length > 1,
      });
      if (dirRes.ok && (dirRes.subItems.length > 0 || dirRes.totalSizeBytes > 0)) {
        collected = dirRes;
        indexSource = 'cloud_source_dir';
      } else if (dirRes.message) {
        errors.push(`源目录扫描：${dirRes.message}`);
      }
    }

    if (!collected) {
      const shareLinks = (item.links || []).filter(
        (l) => l.status !== 'dead' && !l.isVoid && l.status !== 'saved_no_share' && Boolean(String(l.shareUrl || '').trim())
      );
      for (const lnk of shareLinks) {
        const treeRes = await this._collectSubItemsFromShareLink(lnk, { maxDepth, maxItems, maxApiCalls, timeoutMs });
        if (treeRes.ok && (treeRes.subItems.length > 0 || treeRes.totalSizeBytes > 0)) {
          collected = treeRes;
          indexSource = `share_tree:${treeRes.provider || lnk.provider || 'unknown'}`;
          break;
        }
        if (treeRes.message) errors.push(`${lnk.provider || '分享链'}：${treeRes.message}`);
      }
    }

    if (!collected) {
      return {
        ok: false,
        status: 400,
        code: 'REFRESH_INDEX_FAILED',
        message: errors.length > 0
          ? `刷新内层索引未获取到子作品列表（${errors.join('；')}）`
          : '该资料缺少可访问的云盘源目录或公开分享链，无法刷新内层索引',
      };
    }

    const titleLower = String(item.title || '').trim().toLowerCase();
    const cleanedSubItems = (collected.subItems || []).filter((s) => String(s || '').trim().toLowerCase() !== titleLower);
    const nextSizeBytes = Math.max(Number(item.sizeBytes || 0), Number(collected.totalSizeBytes || 0));
    const nextSizeText = nextSizeBytes > 0 ? formatShareBytesHuman(nextSizeBytes) : String(item.sizeText || '');
    const mergedAliases = [...new Set([...(Array.isArray(item.aliases) ? item.aliases : []), ...cleanedSubItems.slice(0, 30)])];

    const updatedItem = this.library.updateItem(cleanId, {
      subItems: cleanedSubItems,
      aliases: mergedAliases,
      sizeBytes: nextSizeBytes,
      sizeText: nextSizeText,
      fileCount: Math.max(Number(item.fileCount || 0), Number(collected.scannedFiles || 0)),
      meta: {
        ...meta,
        sizeText: nextSizeText,
        collectionCount: cleanedSubItems.length,
        maxDepthReached: Number(collected.maxDepthReached || 0),
        lastIndexedAt: new Date().toISOString(),
        indexSource,
      },
    });

    if (this.eventBus) {
      this.eventBus.emit('library.update', {
        action: 'index_refreshed',
        itemId: cleanId,
        subItemsCount: cleanedSubItems.length,
      });
    }

    let pushResult = null;
    if (autoPush && this.pushTargets && typeof this.pushTargets.pushLibraryItem === 'function') {
      try {
        pushResult = await this.pushTargets.pushLibraryItem(cleanId, {
          targetIds: Array.isArray(pushTargetIds) ? pushTargetIds : [],
        });
      } catch (err) {
        pushResult = { ok: false, message: sanitizeDiagnosticMessage(err?.message || err) };
      }
    }

    return {
      ok: true,
      itemId: cleanId,
      source: indexSource,
      subItems: cleanedSubItems,
      subItemsCount: cleanedSubItems.length,
      collectionCount: cleanedSubItems.length,
      maxDepthReached: Number(collected.maxDepthReached || 0),
      sizeBytes: nextSizeBytes,
      sizeText: nextSizeText,
      pushed: Boolean(pushResult?.ok),
      pushMessage: pushResult?.message || '',
      item: updatedItem,
      message: `已完成全层深度索引刷新：共收录 ${cleanedSubItems.length} 项子作品${nextSizeText ? `（总容量 ${nextSizeText}）` : ''}${pushResult?.ok ? ' · 已同步推送聚合站' : ''}`,
    };
  }

  /**
   * 一键全库刷新资料库条目的全层内层子作品索引与体积，并可选批量推送同步外部聚合站：
   * - onlyEmpty=false（默认）刷新全部条目；onlyEmpty=true 仅补全尚无内层索引的历史老条目；
   * - syncPushTargets=true 时，自动将刷新出内层索引的条目批量推送同步至默认已启用的外部聚合站（如 https://so.heyangai.com）。
   */
  async refreshAllLibraryIndexes({
    syncPushTargets = false,
    onlyEmpty = false,
    itemIds = [],
    pushTargetIds = [],
    maxDepth = 12,
    maxItems = 3000,
    maxApiCalls = 120,
    timeoutMs = 25000,
  } = {}) {
    if (!this.library || typeof this.library.listItems !== 'function') {
      return { ok: false, status: 500, code: 'LIBRARY_UNAVAILABLE', message: '资料库模块未就绪' };
    }

    const wantOnlyEmpty = Boolean(onlyEmpty);
    const wantSyncPush = Boolean(syncPushTargets);
    const allItems = this.library.listItems({ limit: 5000 }).items || [];
    const allowIds = Array.isArray(itemIds) && itemIds.length > 0 ? new Set(itemIds.map((x) => String(x || '').trim()).filter(Boolean)) : null;
    const scopedItems = allowIds ? allItems.filter((it) => allowIds.has(it.id)) : allItems;

    const total = scopedItems.length;
    let refreshed = 0;
    let skipped = 0;
    let failed = 0;
    let pushed = 0;
    let totalSubItems = 0;
    const details = [];
    const refreshedEntriesForPush = [];

    for (const it of scopedItems) {
      const existingCount = Array.isArray(it.subItems) ? it.subItems.length : 0;
      if (wantOnlyEmpty && existingCount > 0) {
        skipped += 1;
        details.push({
          itemId: it.id,
          title: it.title,
          ok: true,
          skipped: true,
          subItemsCount: existingCount,
          sizeBytes: Number(it.sizeBytes || 0),
          sizeText: String(it.sizeText || ''),
          source: 'existing',
          pushed: false,
          pushMessage: '',
          message: `已有 ${existingCount} 项内层索引，按 onlyEmpty 策略跳过`,
        });
        continue;
      }

      try {
        const r = await this.refreshLibraryItemIndex(it.id, {
          maxDepth,
          maxItems,
          maxApiCalls,
          timeoutMs,
          autoPush: false,
        });
        if (r?.ok) {
          refreshed += 1;
          const cnt = Number(r.subItemsCount || 0);
          totalSubItems += cnt;
          const detailRow = {
            itemId: it.id,
            title: it.title,
            ok: true,
            skipped: false,
            subItemsCount: cnt,
            sizeBytes: Number(r.sizeBytes || 0),
            sizeText: String(r.sizeText || ''),
            source: String(r.source || ''),
            pushed: false,
            pushMessage: '',
            message: r.message || `已收录 ${cnt} 项内层作品`,
          };
          details.push(detailRow);
          if (wantSyncPush && cnt > 0) {
            refreshedEntriesForPush.push(detailRow);
          }
        } else {
          failed += 1;
          details.push({
            itemId: it.id,
            title: it.title,
            ok: false,
            skipped: false,
            subItemsCount: existingCount,
            sizeBytes: Number(it.sizeBytes || 0),
            sizeText: String(it.sizeText || ''),
            source: '',
            pushed: false,
            pushMessage: '',
            message: r?.message || '刷新内层索引失败',
          });
        }
      } catch (err) {
        failed += 1;
        details.push({
          itemId: it.id,
          title: it.title,
          ok: false,
          skipped: false,
          subItemsCount: existingCount,
          sizeBytes: Number(it.sizeBytes || 0),
          sizeText: String(it.sizeText || ''),
          source: '',
          pushed: false,
          pushMessage: '',
          message: sanitizeDiagnosticMessage(err?.message || err || '刷新内层索引异常'),
        });
      }
    }

    let pushWarning = '';
    if (wantSyncPush && refreshedEntriesForPush.length > 0) {
      if (!this.pushTargets || typeof this.pushTargets.pushLibraryItem !== 'function') {
        pushWarning = '外部推送模块未就绪，已跳过聚合站同步';
      } else {
        const configuredTargets = typeof this.pushTargets.listTargets === 'function'
          ? this.pushTargets.listTargets().filter((t) => t.enabled !== false)
          : [];
        if (configuredTargets.length === 0 && (!Array.isArray(pushTargetIds) || pushTargetIds.length === 0)) {
          pushWarning = '尚未配置已启用的外部推送站点，已完成本地索引刷新';
        } else {
          for (const row of refreshedEntriesForPush) {
            try {
              const pRes = await this.pushTargets.pushLibraryItem(row.itemId, {
                targetIds: Array.isArray(pushTargetIds) ? pushTargetIds : [],
              });
              row.pushed = Boolean(pRes?.ok);
              row.pushMessage = String(pRes?.message || '');
              if (pRes?.ok) pushed += 1;
            } catch (err) {
              row.pushed = false;
              row.pushMessage = sanitizeDiagnosticMessage(err?.message || err || '推送聚合站异常');
            }
          }
        }
      }
    }

    if (this.db && typeof this.db.logAudit === 'function') {
      this.db.logAudit({
        actor: 'user',
        action: 'library.refresh_all_index',
        target: 'library',
        detail: { total, refreshed, skipped, failed, totalSubItems, pushed, onlyEmpty: wantOnlyEmpty, syncPushTargets: wantSyncPush },
      });
    }
    if (this.eventBus) {
      this.eventBus.emit('library.update', {
        action: 'batch_index_refreshed',
        total,
        refreshed,
        skipped,
        failed,
        totalSubItems,
        pushed,
      });
    }

    return {
      ok: true,
      total,
      refreshed,
      skipped,
      totalSubItems,
      pushed,
      failed,
      syncPushTargets: wantSyncPush,
      onlyEmpty: wantOnlyEmpty,
      ...(pushWarning ? { pushWarning } : {}),
      details,
      message: `全库索引刷新完成：共扫描 ${total} 条，成功刷新 ${refreshed} 条（累计收录 ${totalSubItems} 项内层作品）${skipped ? `，跳过已有 ${skipped} 条` : ''}${wantSyncPush ? `，已同步推送聚合站 ${pushed} 条` : ''}${failed ? `，${failed} 条暂无法提取` : ''}`,
    };
  }

  /** 兼容命名别名：createShareAndIngest -> shareAndIndexEntries */
  async createShareAndIngest(options = {}) {
    return this.shareAndIndexEntries(options);
  }

  /**
   * 严格零回退枚举自有网盘选中条目（单文件 / 文件夹 / 多选混合）：
   * 1. 严禁复用任何驱动的 listSavedFiles()，空目录绝不回退扫描父目录或根目录；
   * 2. 复用 _listPageForFolderSize 的 7 大网盘完整分页能力；
   * 3. 祖先目录折叠去重 + 自动过滤 systemProtected 系统保护条目；
   * 4. 百度完整保留 { fs_id, fid, path, file_name, size }；
   * 5. 迅雷自动过滤未完成离线项 (phase !== 'PHASE_TYPE_COMPLETE')；
   * 6. Google Drive 自动过滤 application/vnd.google-apps.* 非二进制项并汇总 warning。
   */
  async enumerateOwnedEntries({
    accountId = '',
    provider = '',
    items = [],
    maxDepth = 20,
    maxFiles = 5000,
    cleanAds = false,
  } = {}) {
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return { ...resolved, files: [], totalBytes: 0, warnings: [] };
    const { row, account, client } = resolved;
    const effectiveProvider = String(provider || row.provider || '').trim().toLowerCase();
    const aid = String(account?.id || row.id || accountId || '').trim();
    const depthLimit = Math.max(1, Math.min(50, Number(maxDepth || 20)));
    const fileLimit = Math.max(1, Math.min(20000, Number(maxFiles || 5000)));
    const rawItems = Array.isArray(items) ? items : [];

    if (rawItems.length === 0) {
      return {
        ok: false,
        status: 400,
        code: 'ITEMS_REQUIRED',
        message: '请至少选择 1 个文件或文件夹',
        accountId: aid,
        provider: effectiveProvider,
        files: [],
        totalBytes: 0,
        warnings: [],
      };
    }

    const normPosixPath = (rawP = '') => {
      const s = String(rawP || '').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
      if (!s) return '';
      if (s === '/') return '/';
      return s.replace(/\/+$/, '');
    };
    const isPathBased = effectiveProvider === 'baidu' || effectiveProvider === 'google_drive';
    const entryIdentityKey = (fid, p) => {
      if (effectiveProvider === 'baidu') return p || fid;
      return fid || p;
    };

    const warnings = [];
    const skippedProtectedNames = [];
    const emptyDirsSkipped = [];
    let skippedUnsupportedCount = 0;

    const dedupSelected = new Map();
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object') continue;
      let fid = String(raw.fid ?? raw.fileId ?? raw.id ?? raw.fsId ?? raw.fs_id ?? '').trim();
      let rawPath = normPosixPath(raw.path || '');
      if (effectiveProvider === 'baidu' && !rawPath && fid.startsWith('/')) {
        rawPath = normPosixPath(fid);
      }
      if (!fid && rawPath) fid = rawPath;
      const fsId = raw.fsId ?? raw.fs_id ?? fid;
      const isDir = Boolean(raw.isDir ?? raw.dir ?? raw.isdir);
      const name = String(
        raw.name || raw.file_name || raw.server_filename || (rawPath && rawPath !== '/' ? path.posix.basename(rawPath) : '') || fid
      ).trim();
      const mimeType = String(raw.mimeType || raw.mime_type || '').trim();
      const phase = String(raw.phase || '').trim();
      const parentId = String(raw.parentId || raw.parent_id || raw.pdirFid || raw.pdir_fid || '').trim();
      const size = Math.max(0, Number(raw.sizeBytes ?? raw.size ?? 0));

      const prot = detectSystemProtectedEntry(
        { ...raw, fid, path: rawPath, name, file_name: name, isDir, dir: isDir },
        { provider: effectiveProvider, isRoot: Boolean(raw.isRoot || raw.isRootChild) }
      );
      if (prot.systemProtected) {
        skippedProtectedNames.push(name || fid);
        warnings.push(`已自动跳过系统保护条目：${name || fid}`);
        continue;
      }

      if (!fid && !rawPath) {
        warnings.push(`已跳过缺少有效标识的条目：${name || '未命名'}`);
        continue;
      }

      // 绝对禁止将根目录或空 fid 当文件夹展开（防整盘扫描灾难）
      if (isDir) {
        const isRootFid = fid === '' || fid === '0' || fid === '/' || fid === 'root';
        if (rawPath === '/' || (isRootFid && (!rawPath || rawPath === '/'))) {
          warnings.push(`不支持直接选择网盘根目录，请进入具体文件夹后勾选：${name || '/'}`);
          continue;
        }
      }

      if (!isDir && effectiveProvider === 'xunlei' && phase && phase.toUpperCase() !== 'PHASE_TYPE_COMPLETE') {
        skippedUnsupportedCount += 1;
        warnings.push(`已跳过未完成的迅雷离线任务文件：${name}（${phase}）`);
        continue;
      }
      if (!isDir && effectiveProvider === 'google_drive' && mimeType.toLowerCase().startsWith('application/vnd.google-apps.')) {
        skippedUnsupportedCount += 1;
        warnings.push(`已跳过 Google 在线文档/快捷方式（不支持直接下载）：${name}`);
        continue;
      }

      const key = `${isDir ? 'D' : 'F'}:${entryIdentityKey(fid, rawPath)}`;
      if (!dedupSelected.has(key)) {
        dedupSelected.set(key, {
          fid,
          id: fid,
          fsId,
          fs_id: fsId,
          path: rawPath,
          name,
          isDir,
          size,
          mimeType,
          phase,
          parentId,
        });
      }
    }

    const selectedEntries = [...dedupSelected.values()];
    if (selectedEntries.length === 0) {
      return {
        ok: true,
        accountId: aid,
        provider: effectiveProvider,
        files: [],
        totalBytes: 0,
        selectedRoots: [],
        emptyDirsSkipped,
        skippedProtectedCount: skippedProtectedNames.length,
        skippedProtectedNames,
        skippedUnsupportedCount,
        truncated: false,
        maxDepthExceeded: false,
        maxFilesExceeded: false,
        warnings,
        message: warnings[0] || '所选条目中不包含可跨盘传输的文件',
      };
    }

    // 第一阶段：按已知 path 与 parentId 做祖先目录预折叠，浅层目录优先
    const rawDirs = selectedEntries
      .filter((e) => e.isDir)
      .sort((a, b) => {
        const da = a.path ? a.path.split('/').filter(Boolean).length : 999;
        const db = b.path ? b.path.split('/').filter(Boolean).length : 999;
        return da - db;
      });
    const rawFiles = selectedEntries.filter((e) => !e.isDir);

    const dirPaths = rawDirs.map((d) => d.path).filter((p) => p && p !== '/');
    const dirFids = new Set(rawDirs.map((d) => d.fid).filter(Boolean));
    const hasPathAncestor = (itemPath, selfPath = '') => {
      if (!itemPath) return false;
      for (const dp of dirPaths) {
        if (dp === selfPath || dp === itemPath) continue;
        if (itemPath.startsWith(`${dp}/`)) return true;
      }
      return false;
    };

    const rootDirs = rawDirs.filter((d) => !hasPathAncestor(d.path, d.path) && !(d.parentId && dirFids.has(d.parentId) && d.parentId !== d.fid));
    const rootStandaloneFiles = rawFiles.filter((f) => !hasPathAncestor(f.path, '') && !(f.parentId && dirFids.has(f.parentId)));

    // 建立 rootDir key -> index 索引，支持在无 path/parentId 的网盘中按遍历发现结果动态折叠祖先
    const rootDirKeyToIdx = new Map();
    rootDirs.forEach((d, idx) => {
      const k = entryIdentityKey(d.fid, d.path);
      if (k) rootDirKeyToIdx.set(k, idx);
    });

    const rootStates = rootDirs.map((d, idx) => ({
      idx,
      entry: d,
      files: [],
      foldedIntoIdx: -1,
      foldedRelPrefix: '',
    }));

    const seenFileKeys = new Set();
    let totalCollectedCount = 0;
    let truncated = false;
    let maxDepthExceeded = false;
    let maxFilesExceeded = false;

    for (let rIdx = 0; rIdx < rootStates.length; rIdx += 1) {
      const rState = rootStates[rIdx];
      if (rState.foldedIntoIdx >= 0) continue;
      if (totalCollectedCount >= fileLimit) {
        maxFilesExceeded = true;
        truncated = true;
        break;
      }

      const rootDir = rState.entry;
      const rootVisitKey = entryIdentityKey(rootDir.fid, rootDir.path);
      const queue = [{ id: rootDir.fid, path: rootDir.path, relPrefix: rootDir.name, depth: 0 }];
      const localVisitedDirs = new Set(rootVisitKey ? [rootVisitKey] : []);
      let rootHadSubDirs = false;
      let rootFirstPageFailed = null;

      while (queue.length > 0) {
        if (totalCollectedCount >= fileLimit) {
          maxFilesExceeded = true;
          truncated = true;
          break;
        }
        const cur = queue.shift();
        let page = 1;
        let marker = '';
        let pageCursor = '';
        const seenCursors = new Set();
        let keepPaging = true;

        for (let pageLoop = 0; pageLoop < 200 && keepPaging; pageLoop += 1) {
          let pageRes;
          try {
            pageRes = await this._listPageForFolderSize({
              client,
              provider: effectiveProvider,
              dirId: cur.id,
              dirPath: cur.path,
              page,
              marker,
              pageCursor,
            });
          } catch (err) {
            pageRes = { ok: false, code: 'LIST_DIR_EXCEPTION', message: sanitizeDiagnosticMessage(err?.message || err) };
          }

          if (!pageRes?.ok) {
            if (cur.depth === 0 && pageLoop === 0) {
              rootFirstPageFailed = pageRes;
            } else {
              warnings.push(`读取子目录「${cur.relPrefix}」失败：${sanitizeDiagnosticMessage(pageRes?.message || '目录读取异常')}`);
            }
            break;
          }

          const pageFiles = Array.isArray(pageRes.files) ? pageRes.files : [];
          for (const f of pageFiles) {
            const isChildDir = Boolean(f.dir || f.isdir);
            const childName = String(f.file_name || f.server_filename || f.name || '').trim();
            if (!childName) continue;
            const childId = String(f.fid || f.file_id || f.id || f.fs_id || f.path || '').trim();
            const childPath = normPosixPath(
              String(f.path || '').trim() ||
                (isPathBased && cur.path ? `${cur.path === '/' ? '' : cur.path}/${childName}` : '')
            );
            const childRel = cur.relPrefix ? `${cur.relPrefix}/${childName}` : childName;
            const childMime = String(f.mimeType || f.mime_type || '').trim();
            const childPhase = String(f.phase || '').trim();

            const prot = detectSystemProtectedEntry(
              { ...f, fid: childId, path: childPath, name: childName, file_name: childName, isDir: isChildDir, dir: isChildDir },
              { provider: effectiveProvider, isRoot: false }
            );
            if (prot.systemProtected) {
              skippedProtectedNames.push(childRel);
              warnings.push(`已跳过系统保护条目：${childRel}`);
              continue;
            }

            if (!isChildDir) {
              if (effectiveProvider === 'xunlei' && childPhase && childPhase.toUpperCase() !== 'PHASE_TYPE_COMPLETE') {
                skippedUnsupportedCount += 1;
                warnings.push(`已跳过未完成的迅雷离线任务文件：${childRel}（${childPhase}）`);
                continue;
              }
              if (effectiveProvider === 'google_drive' && childMime.toLowerCase().startsWith('application/vnd.google-apps.')) {
                skippedUnsupportedCount += 1;
                warnings.push(`已跳过 Google 在线文档/快捷方式（不支持直接下载）：${childRel}`);
                continue;
              }
              if (cleanAds && isCloudAdFileName(childName)) continue;

              const fKey = entryIdentityKey(childId, childPath) || childRel;
              if (seenFileKeys.has(fKey)) continue;
              if (totalCollectedCount >= fileLimit) {
                maxFilesExceeded = true;
                truncated = true;
                warnings.push(`待传输文件数已达到单次上限 ${fileLimit} 个，已停止继续扫描`);
                break;
              }
              seenFileKeys.add(fKey);
              totalCollectedCount += 1;
              rState.files.push({
                fid: childId,
                id: childId,
                fs_id: f.fs_id ?? childId,
                fsId: f.fs_id ?? childId,
                path: childPath,
                file_name: childName,
                name: childName,
                size: Math.max(0, Number(f.size || 0)),
                relativePath: childRel,
                relPath: childRel,
                mimeType: childMime,
                phase: childPhase,
                fromDir: true,
                rootDirName: rootDir.name,
              });
              continue;
            }

            rootHadSubDirs = true;
            const childVisitKey = entryIdentityKey(childId, childPath);
            if (!childVisitKey || localVisitedDirs.has(childVisitKey)) continue;
            localVisitedDirs.add(childVisitKey);

            // 动态祖先折叠：若该子目录同时也在用户顶层选中列表里
            const matchedOtherRootIdx = rootDirKeyToIdx.get(childVisitKey);
            if (matchedOtherRootIdx !== undefined && matchedOtherRootIdx !== rIdx) {
              const otherState = rootStates[matchedOtherRootIdx];
              if (otherState.foldedIntoIdx < 0) {
                const subRootRelPrefix = cur.relPrefix; // 父前缀，加上 otherState.entry.name 正好等于 childRel
                otherState.foldedIntoIdx = rIdx;
                otherState.foldedRelPrefix = subRootRelPrefix;
                // 若该子目录之前已作为独立根扫描完毕，直接将其文件归并进当前祖先目录，避免重复 API 请求
                if (matchedOtherRootIdx < rIdx) {
                  for (const movedFile of otherState.files) {
                    const nextRel = subRootRelPrefix ? `${subRootRelPrefix}/${movedFile.relativePath}` : movedFile.relativePath;
                    rState.files.push({
                      ...movedFile,
                      relativePath: nextRel,
                      relPath: nextRel,
                      rootDirName: rootDir.name,
                    });
                  }
                  otherState.files = [];
                  continue;
                }
              }
            }

            if (cur.depth + 1 > depthLimit) {
              maxDepthExceeded = true;
              truncated = true;
              warnings.push(`目录「${childRel}」超过最大递归深度 ${depthLimit} 层，已停止继续深入`);
              continue;
            }
            queue.push({ id: childId, path: childPath, relPrefix: childRel, depth: cur.depth + 1 });
          }

          if (maxFilesExceeded) break;

          if (pageRes.hasMore) {
            const nextTokenKey = `${pageRes.nextPage}:${pageRes.nextMarker}:${pageRes.nextCursor}`;
            if (seenCursors.has(nextTokenKey)) {
              keepPaging = false;
            } else {
              seenCursors.add(nextTokenKey);
              page = pageRes.nextPage;
              marker = pageRes.nextMarker;
              pageCursor = pageRes.nextCursor;
            }
          } else {
            keepPaging = false;
          }
        }
      }

      if (rootFirstPageFailed) {
        return {
          ok: false,
          status: 400,
          code: rootFirstPageFailed.code || 'ENUMERATE_DIR_FAILED',
          message: rootFirstPageFailed.message || `读取文件夹「${rootDir.name}」失败`,
          accountId: aid,
          provider: effectiveProvider,
          files: [],
          totalBytes: 0,
          warnings,
        };
      }

      if (rState.files.length === 0) {
        emptyDirsSkipped.push(rootDir.name);
        warnings.push(
          rootHadSubDirs
            ? `文件夹「${rootDir.name}」内没有可直接跨盘下载的文件（空目录或仅含不支持项），已自动跳过`
            : `空文件夹「${rootDir.name}」不含任何文件，已自动跳过`
        );
      }
    }

    // 汇总有效顶层根目录与已枚举子文件
    const collectedFiles = [];
    const effectiveRootDirs = [];
    for (const rState of rootStates) {
      if (rState.foldedIntoIdx >= 0) continue;
      effectiveRootDirs.push(rState.entry);
      collectedFiles.push(...rState.files);
    }

    // 追加独立勾选的非目录文件（已在文件夹遍历中收集过的文件自动去重）
    const effectiveStandaloneFiles = [];
    for (const f of rootStandaloneFiles) {
      if (cleanAds && isCloudAdFileName(f.name)) continue;
      const fKey = entryIdentityKey(f.fid, f.path) || f.name;
      if (seenFileKeys.has(fKey)) continue;
      if (collectedFiles.length >= fileLimit) {
        maxFilesExceeded = true;
        truncated = true;
        warnings.push(`待传输文件数已达到单次上限 ${fileLimit} 个，已停止继续添加`);
        break;
      }
      seenFileKeys.add(fKey);
      effectiveStandaloneFiles.push(f);
      collectedFiles.push({
        fid: f.fid,
        id: f.fid,
        fs_id: f.fs_id ?? f.fid,
        fsId: f.fs_id ?? f.fid,
        path: f.path,
        file_name: f.name,
        name: f.name,
        size: f.size,
        relativePath: f.name,
        relPath: f.name,
        mimeType: f.mimeType,
        phase: f.phase,
        fromDir: false,
        rootDirName: '',
      });
    }

    const selectedRoots = [...effectiveRootDirs, ...effectiveStandaloneFiles];
    const totalBytes = collectedFiles.reduce((s, f) => s + Math.max(0, Number(f.size || 0)), 0);
    return {
      ok: true,
      accountId: aid,
      provider: effectiveProvider,
      files: collectedFiles,
      totalBytes,
      selectedRoots,
      hasDirectory: effectiveRootDirs.length > 0,
      emptyDirsSkipped,
      skippedProtectedCount: skippedProtectedNames.length,
      skippedProtectedNames,
      skippedUnsupportedCount,
      truncated,
      maxDepthExceeded,
      maxFilesExceeded,
      warnings: [...new Set(warnings)],
      message:
        collectedFiles.length > 0
          ? `已枚举 ${collectedFiles.length} 个可跨盘文件（共 ${formatShareBytesHuman(totalBytes)}）`
          : warnings[0] || '所选文件夹为空目录，无可跨盘发送的文件',
    };
  }

  /**
   * 为网盘中已存在的历史文件或文件夹直接生成分享链接，并自动收录写入「03 资料库」（默认不限体积全层深度递归采集子作品名并可选推送外部聚合站）。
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
    indexSubItems = true,
    maxIndexDepth = 12,
    maxIndexItems = 3000,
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
    const shouldIndexSubItems = indexSubItems !== false;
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
    let totalSubItemsIndexed = 0;

    for (const grp of groups) {
      const fids = grp.entries.map((e) => e.fid);
      const fsIds = grp.entries.map((e) => e.fsId || e.fid);
      const paths = grp.entries.map((e) => e.path || e.name).filter(Boolean);
      const baseBytes = grp.entries.reduce((s, e) => s + Number(e.sizeBytes || 0), 0);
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
        let subItems = [];
        let finalBytes = baseBytes;
        let finalFileCount = grp.entries.length;
        const hasDirOrMulti = grp.entries.some((e) => e.isDir) || grp.entries.length > 1;

        if (shouldIndexSubItems && hasDirOrMulti) {
          try {
            const idxRes = await this.collectCollectionSubItems(account.id, grp.entries, {
              maxDepth: maxIndexDepth,
              maxItems: maxIndexItems,
              includeRootDirs: shareMode === 'bundle',
            });
            if (idxRes?.ok) {
              const grpTitleLow = String(grp.title || '').trim().toLowerCase();
              subItems = (idxRes.subItems || []).filter((s) => String(s || '').trim().toLowerCase() !== grpTitleLow);
              finalBytes = Math.max(baseBytes, Number(idxRes.totalSizeBytes || 0));
              finalFileCount = Math.max(grp.entries.length, Number(idxRes.scannedFiles || 0));
            }
          } catch {
            // 内层索引扫描异常绝不阻断主建链与入库流程
          }
        }
        const finalSizeText = finalBytes > 0 ? formatShareBytesHuman(finalBytes) : '';
        totalSubItemsIndexed += subItems.length;

        let libraryItem = null;
        let pushResult = null;

        if (addToLibrary !== false && this.library && typeof this.library.createItem === 'function') {
          const itemCategory = String(category || '').trim() || classifyFileCategory(grp.title) || 'other';
          const coreAliases = subItems.slice(0, 30);
          libraryItem = this.library.createItem({
            title: grp.title,
            aliases: coreAliases,
            subItems,
            category: itemCategory,
            summary: String(summary || '').trim(),
            sourceType: 'cloud_existing',
            sizeBytes: finalBytes,
            sizeText: finalSizeText,
            fileCount: finalFileCount,
            meta: {
              sourceAccountId: account.id,
              sourceProvider: provider,
              sourceEntries: grp.entries.map((e) => ({
                fid: e.fid,
                path: e.path,
                name: e.name,
                isDir: Boolean(e.isDir),
                sizeBytes: Number(e.sizeBytes || 0),
              })),
              sizeText: finalSizeText,
              collectionCount: subItems.length,
              lastIndexedAt: shouldIndexSubItems && hasDirOrMulti ? new Date().toISOString() : null,
            },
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
          subItemsCount: subItems.length,
          subItemsPreview: subItems.slice(0, 10),
          sizeBytes: finalBytes,
          sizeText: finalSizeText,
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
      totalSubItemsIndexed,
      pushedCount,
      skippedProtectedCount: skippedProtected.length,
      results,
      message:
        succeededCount > 0
          ? `已成功生成 ${succeededCount}/${results.length} 条真实分享链接${indexedCount ? `并收录入资料库` : ''}${totalSubItemsIndexed ? `（自动索引 ${totalSubItemsIndexed} 项内层作品）` : ''}${pushedCount ? ` · 已自动推送 ${pushedCount} 条上架外部聚合站` : ''}${failedCount ? `（${failedCount} 项失败）` : ''}`
          : results[0]?.message || '生成分享链接失败，请检查该网盘登录态或文件分享权限',
    };
  }

  /** 按 accountId 清理文件夹体积内存缓存（建目录/删除/重命名/移动/投放品牌件后自动调用） */
  invalidateFolderSizeCache(accountId = '') {
    if (!this._folderSizeCache) return 0;
    const aid = String(accountId || '').trim();
    if (!aid) {
      const count = this._folderSizeCache.size;
      this._folderSizeCache.clear();
      return count;
    }
    const prefix = `${aid}:`;
    let removed = 0;
    for (const key of this._folderSizeCache.keys()) {
      if (key.startsWith(prefix)) {
        this._folderSizeCache.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  _readFolderSizeCache(accountId, folderKey, deep) {
    if (!this._folderSizeCache) return null;
    const now = Date.now();
    const readValid = (k) => {
      const hit = this._folderSizeCache.get(k);
      if (!hit) return null;
      if (hit.expiresAt <= now) {
        this._folderSizeCache.delete(k);
        return null;
      }
      return hit.value;
    };

    const primaryKey = `${accountId}:${folderKey}:${deep ? 1 : 0}`;
    const primary = readValid(primaryKey);
    if (primary) return { ...primary, cached: true };

    if (!deep) {
      const deepHit = readValid(`${accountId}:${folderKey}:1`);
      if (deepHit) return { ...deepHit, cached: true };
    } else {
      const normalHit = readValid(`${accountId}:${folderKey}:0`);
      if (normalHit && normalHit.partial === false) {
        return { ...normalHit, cached: true };
      }
    }
    return null;
  }

  _writeFolderSizeCache(accountId, folderKey, deep, value) {
    if (!this._folderSizeCache || !value || value.error) return;
    const now = Date.now();
    if (this._folderSizeCache.size >= FOLDER_SIZE_CACHE_MAX_ENTRIES) {
      let pruned = 0;
      for (const [k, v] of this._folderSizeCache.entries()) {
        if (v.expiresAt <= now || pruned < 200) {
          this._folderSizeCache.delete(k);
          pruned += 1;
        }
        if (this._folderSizeCache.size < FOLDER_SIZE_CACHE_MAX_ENTRIES - 100) break;
      }
    }
    const cacheKey = `${accountId}:${folderKey}:${deep ? 1 : 0}`;
    this._folderSizeCache.set(cacheKey, {
      expiresAt: now + FOLDER_SIZE_CACHE_TTL_MS,
      value: { ...value, cached: false },
    });
  }

  async _listPageForFolderSize({ client, provider, dirId = '', dirPath = '/', page = 1, marker = '', pageCursor = '' } = {}) {
    if (provider === 'baidu') {
      const targetDir = String(dirPath || dirId || '/').startsWith('/')
        ? String(dirPath || dirId || '/')
        : `/${String(dirPath || dirId || '')}`;
      const res = await client.listDir({ dir: targetDir, page, num: 200 });
      if (!res?.ok) return res;
      const files = Array.isArray(res.files) ? res.files : [];
      return {
        ok: true,
        files,
        hasMore: files.length >= 200,
        nextPage: page + 1,
        nextMarker: '',
        nextCursor: '',
        truncatedNoNextToken: false,
      };
    }
    if (provider === 'aliyun') {
      const pid = !dirId || dirId === '0' || dirId === '/' ? 'root' : dirId;
      const res = await client.listDir({ parentFileId: pid, limit: 200, marker });
      if (!res?.ok) return res;
      const files = Array.isArray(res.files) ? res.files : [];
      const nextMarker = String(res.next_marker || '').trim();
      return {
        ok: true,
        files,
        hasMore: Boolean(nextMarker && nextMarker !== marker),
        nextPage: page + 1,
        nextMarker,
        nextCursor: '',
        truncatedNoNextToken: false,
      };
    }
    if (provider === 'caiyun') {
      const pid = !dirId || dirId === '0' || dirId === 'root' ? '/' : dirId;
      const res = await client.listDir({ parentFileId: pid, pageSize: 200, pageCursor });
      if (!res?.ok) return res;
      const files = Array.isArray(res.files) ? res.files : [];
      const nextCursor = String(res.next_cursor || '').trim();
      return {
        ok: true,
        files,
        hasMore: Boolean(nextCursor && nextCursor !== pageCursor),
        nextPage: page + 1,
        nextMarker: '',
        nextCursor,
        truncatedNoNextToken: false,
      };
    }
    if (provider === 'xunlei') {
      const pid = dirId === '0' || dirId === '/' || dirId === 'root' ? '' : dirId;
      const curToken = String(pageCursor || '').trim();
      const res = await client.listDir({ parentId: pid, limit: 200, pageToken: curToken });
      if (!res?.ok) return res;
      const files = Array.isArray(res.files) ? res.files : [];
      const nextToken = String(res.next_page_token || res.nextPageToken || '').trim();
      const hasMore = Boolean(nextToken && nextToken !== curToken);
      return {
        ok: true,
        files,
        hasMore,
        nextPage: page + 1,
        nextMarker: '',
        nextCursor: hasMore ? nextToken : '',
        truncatedNoNextToken: false,
      };
    }
    if (provider === 'google_drive') {
      const cleanPath = String(dirPath || '').replace(/^\/+|\/+$/g, '');
      const curToken = String(pageCursor || '').trim();
      const res = await client.listDir({ remoteDir: cleanPath, parentId: dirId, pageSize: 200, pageToken: curToken });
      if (!res?.ok) return res;
      const files = Array.isArray(res.files) ? res.files : [];
      const nextToken = String(res.nextPageToken || res.next_page_token || '').trim();
      const hasMore = Boolean(nextToken && nextToken !== curToken);
      return {
        ok: true,
        files,
        hasMore,
        nextPage: page + 1,
        nextMarker: '',
        nextCursor: hasMore ? nextToken : '',
        truncatedNoNextToken: false,
      };
    }
    // quark / uc
    const pid = !dirId || dirId === '/' || dirId === 'root' ? '0' : dirId;
    const res = await client.listDir({ pdirFid: pid, page, size: 200 });
    if (!res?.ok) return res;
    const files = Array.isArray(res.files) ? res.files : [];
    const total = Number(res.total ?? files.length);
    const hasMore = files.length >= 200 && page * 200 < total;
    return {
      ok: true,
      files,
      hasMore,
      nextPage: page + 1,
      nextMarker: '',
      nextCursor: '',
      truncatedNoNextToken: false,
    };
  }

  async _computeSingleFolderSize({ client, provider, folder, deep = false, limits = FOLDER_SIZE_NORMAL_LIMITS } = {}) {
    const id = String(folder?.id || folder?.fid || folder?.fileId || '').trim();
    const rawPath = String(folder?.path || '').trim();
    const resultBase = {
      id: id || rawPath,
      path: rawPath,
      sizeBytes: 0,
      sizeText: '0 B',
      fileCount: 0,
      dirCount: 0,
      partial: false,
      cached: false,
      error: '',
    };

    if (!id && !rawPath) {
      return { ...resultBase, error: '缺少目录标识 (id/path)' };
    }

    // 1. Google Drive 专属快车道（优先 rclone size --json，原生 Drive API v3 走 pageSize=1000 批量统计）
    if (provider === 'google_drive' && typeof client.getFolderSize === 'function') {
      try {
        const gd = await client.getFolderSize({
          folderId: id,
          folderPath: rawPath,
          deep,
          maxDepth: limits.maxDepth,
          maxApiCalls: limits.maxApiCalls,
          timeoutMs: limits.timeoutMs,
        });
        if (gd?.ok) {
          const bytes = Math.max(0, Number(gd.sizeBytes || 0));
          return {
            ...resultBase,
            sizeBytes: bytes,
            sizeText: formatShareBytesHuman(bytes),
            fileCount: Math.max(0, Number(gd.fileCount || 0)),
            dirCount: Math.max(0, Number(gd.dirCount || 0)),
            partial: Boolean(gd.partial),
          };
        }
        return {
          ...resultBase,
          error: sanitizeDiagnosticMessage(gd?.message || 'Google Drive 目录体积统计失败'),
        };
      } catch (err) {
        return {
          ...resultBase,
          error: sanitizeDiagnosticMessage(err?.message || err || 'Google Drive 目录体积统计异常'),
        };
      }
    }

    const deadline = Date.now() + Math.max(1500, Number(limits.timeoutMs || 6000));

    // 2. 百度网盘专属快车道：优先 /api/listall?recursion=1 一次分页拉扁平后代列表
    if (provider === 'baidu' && typeof client.listAllRecursive === 'function') {
      const targetDir = `/${String(rawPath || id || '/').replace(/^\/+|\/+$/g, '')}`;
      let start = 0;
      let calls = 0;
      let sizeBytes = 0;
      let fileCount = 0;
      let dirCount = 0;
      let partial = false;
      let fastOk = true;
      let fatalError = '';

      while (true) {
        if (Date.now() >= deadline || calls >= limits.maxApiCalls) {
          partial = true;
          break;
        }
        calls += 1;
        let res;
        try {
          res = await client.listAllRecursive({ dir: targetDir, limit: 1000, start });
        } catch (err) {
          res = { ok: false, code: 'NETWORK_ERROR', message: err?.message || String(err) };
        }
        if (!res?.ok) {
          if (calls === 1) {
            if (res?.code === 'AUTH_EXPIRED' || res?.code === 'RATE_LIMITED' || res?.code === 'CREDENTIAL_MISSING') {
              fatalError = sanitizeDiagnosticMessage(res?.message || '百度目录统计失败');
            }
            fastOk = false;
          } else {
            partial = true;
          }
          break;
        }
        const list = Array.isArray(res.files) ? res.files : [];
        for (const f of list) {
          const isDir = Boolean(f.dir || f.isdir);
          if (isDir) {
            if (String(f.path || '').replace(/\/+$/, '') !== targetDir.replace(/\/+$/, '')) {
              dirCount += 1;
            }
          } else {
            fileCount += 1;
            sizeBytes += Math.max(0, Number(f.size || 0));
          }
        }
        if (!res.has_more || list.length === 0) break;
        const nextStart = Number(res.cursor || start + list.length);
        if (!Number.isFinite(nextStart) || nextStart <= start) {
          partial = true;
          break;
        }
        start = nextStart;
      }

      if (fatalError) {
        return { ...resultBase, error: fatalError };
      }
      if (fastOk) {
        return {
          ...resultBase,
          path: rawPath || targetDir,
          sizeBytes,
          sizeText: formatShareBytesHuman(sizeBytes),
          fileCount,
          dirCount,
          partial,
        };
      }
      // 第一页非鉴权类错误时，无缝回退到下方通用 listDir BFS 统计
    }

    // 3. 通用轻量 BFS 并发统计（夸克 / UC / 百度回退 / 阿里 / 移动 / 迅雷）
    const rootNode = {
      id,
      path: rawPath || (provider === 'baidu' ? `/${id.replace(/^\/+|\/+$/g, '')}` : ''),
      depth: 0,
    };
    const rootVisitKey = provider === 'baidu' || provider === 'google_drive' ? rootNode.path || rootNode.id : rootNode.id || rootNode.path;
    const queue = [rootNode];
    const visited = new Set([rootVisitKey]);
    let sizeBytes = 0;
    let fileCount = 0;
    let dirCount = 0;
    let apiCalls = 0;
    let partial = false;

    while (queue.length > 0) {
      if (Date.now() >= deadline || apiCalls >= limits.maxApiCalls) {
        partial = true;
        break;
      }
      const cur = queue.shift();
      let page = 1;
      let marker = '';
      let pageCursor = '';
      let keepPaging = true;

      while (keepPaging) {
        if (Date.now() >= deadline || apiCalls >= limits.maxApiCalls) {
          partial = true;
          break;
        }
        apiCalls += 1;
        let pageRes;
        try {
          pageRes = await this._listPageForFolderSize({
            client,
            provider,
            dirId: cur.id,
            dirPath: cur.path,
            page,
            marker,
            pageCursor,
          });
        } catch (err) {
          pageRes = { ok: false, message: err?.message || String(err) };
        }

        if (!pageRes?.ok) {
          // 根目标目录首请求失败直接返回该目录错误；子目录异常单点容错不中断整体统计
          if (cur.depth === 0 && page === 1 && apiCalls === 1) {
            return {
              ...resultBase,
              error: sanitizeDiagnosticMessage(pageRes?.message || '读取目录列表失败'),
            };
          }
          partial = true;
          break;
        }

        const files = Array.isArray(pageRes.files) ? pageRes.files : [];
        if (pageRes.truncatedNoNextToken) partial = true;

        for (const f of files) {
          const isDir = Boolean(f.dir || f.isdir);
          if (!isDir) {
            fileCount += 1;
            sizeBytes += Math.max(0, Number(f.size || 0));
            continue;
          }
          dirCount += 1;
          const childName = String(f.file_name || f.server_filename || f.name || '').trim();
          const childId = String(f.fid || f.file_id || f.id || f.fs_id || f.path || '').trim();
          const childPath =
            String(f.path || '').trim() ||
            (provider === 'baidu' || provider === 'google_drive'
              ? `${String(cur.path || '/').replace(/\/+$/, '')}/${childName}`
              : '');
          const visitKey = provider === 'baidu' || provider === 'google_drive' ? childPath || childId : childId || childPath;

          // 系统受保护目录单点跳过，不阻断正常统计
          const prot = detectSystemProtectedEntry({ ...f, path: childPath }, { provider, isRoot: false });
          if (prot.systemProtected) {
            partial = true;
            continue;
          }

          if (visitKey && !visited.has(visitKey)) {
            if (cur.depth + 1 < limits.maxDepth) {
              visited.add(visitKey);
              queue.push({ id: childId, path: childPath, depth: cur.depth + 1 });
            } else {
              partial = true;
            }
          }
        }

        if (pageRes.hasMore) {
          page = pageRes.nextPage;
          marker = pageRes.nextMarker;
          pageCursor = pageRes.nextCursor;
        } else {
          keepPaging = false;
        }
      }

      if (partial && (Date.now() >= deadline || apiCalls >= limits.maxApiCalls)) {
        break;
      }
    }

    return {
      ...resultBase,
      sizeBytes,
      sizeText: formatShareBytesHuman(sizeBytes),
      fileCount,
      dirCount,
      partial,
    };
  }

  /**
   * 批量异步统计多个云盘文件夹的真实大小与文件数量（全部 7 大网盘通用）：
   * - 5 分钟 TTL 内存缓存（增删改移动自动失效）；
   * - 并发度限流 3，单次最多处理 30 个目录；
   * - Google Drive 优先 rclone size --json 快车道；百度优先 /api/listall?recursion=1 快车道；
   * - 常规模式 (maxDepth=4, maxApiCalls=18, 6000ms) 与深度模式 deep=true (maxDepth=10, maxApiCalls=80, 25000ms)。
   */
  async computeFolderSizes({ accountId = '', folders = [], deep = false } = {}) {
    const resolved = this._resolveAccountAndClient(accountId);
    if (!resolved.ok) return resolved;
    const { row, client } = resolved;
    const provider = row.provider;
    const aid = String(row.id || accountId || '').trim();
    const isDeep = Boolean(deep);
    const limits = isDeep ? FOLDER_SIZE_DEEP_LIMITS : FOLDER_SIZE_NORMAL_LIMITS;

    const rawList = Array.isArray(folders) ? folders : [];
    const normalized = [];
    const seenKeys = new Set();
    for (const f of rawList) {
      if (!f || typeof f !== 'object') continue;
      const id = String(f.id || f.fid || f.fileId || '').trim();
      const folderPath = String(f.path || '').trim();
      const name = String(f.name || f.file_name || '').trim();
      const key = id || folderPath;
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      normalized.push({ key, id, path: folderPath, name });
      if (normalized.length >= FOLDER_SIZE_MAX_BATCH) break;
    }

    const results = {};
    const pending = [];

    for (const item of normalized) {
      const cached = this._readFolderSizeCache(aid, item.key, isDeep);
      if (cached) {
        results[item.key] = {
          ...cached,
          id: item.id || cached.id || item.key,
          path: item.path || cached.path || '',
          cached: true,
        };
      } else {
        pending.push(item);
      }
    }

    if (pending.length > 0) {
      let cursor = 0;
      const workerCount = Math.min(FOLDER_SIZE_CONCURRENCY, pending.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < pending.length) {
          const idx = cursor;
          cursor += 1;
          const target = pending[idx];
          try {
            const stat = await this._computeSingleFolderSize({
              client,
              provider,
              folder: target,
              deep: isDeep,
              limits,
            });
            results[target.key] = stat;
            if (!stat.error) {
              this._writeFolderSizeCache(aid, target.key, isDeep, stat);
            }
          } catch (err) {
            results[target.key] = {
              id: target.id || target.key,
              path: target.path,
              sizeBytes: 0,
              sizeText: '0 B',
              fileCount: 0,
              dirCount: 0,
              partial: false,
              cached: false,
              error: sanitizeDiagnosticMessage(err?.message || err || '统计文件夹体积失败'),
            };
          }
        }
      });
      await Promise.all(workers);
    }

    return {
      ok: true,
      accountId: aid,
      provider,
      deep: isDeep,
      results,
    };
  }
}
