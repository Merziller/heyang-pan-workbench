/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【商用合规守门员 (server/relay/compliance-filter.mjs)】
 * 1. 默认拦截涉黄/低俗、赌博诈骗以及明确侵权盗版词条；
 * 2. 支持用户通过偏好配置自定义拦截词与分项开关；
 * 3. 批量过滤后准确记录 filteredOutCount 与拦截原因摘要，确保商用安全合规。
 */

const ADULT_OR_ILLEGAL_PATTERNS = [
  {
    id: 'adult_cn',
    label: '低俗涉黄词条',
    re: /(色情|黄片|黃片|成人视频|成人影片|成人電影|日本成人|里番|裏番|无码|有码|無碼|有碼|番號|番号|騎兵|步兵|av女优|av女優|福利姬|约炮|約炮|裸聊|三级片|三級片|伦理片|情色|中出|porn|pornstar|xxx\b|\bnsfw\b|hentai|\bjav\b|javdb|javbus|onlyfans|squirt)/i,
  },
  {
    id: 'gambling_scam',
    label: '赌博诈骗词条',
    re: /(博彩|线上赌场|線上賭場|刷单返利|跑分|灰产教程|外挂破解卡密|木马免杀|社工库|暗网|色播|棋牌上下分|时时彩|六合彩特码|私彩)/i,
  },
];

const PIRACY_PATTERNS = [
  { id: 'piracy_cam', label: '盗摄枪版标识', re: /(枪版|TC清晰版|TS抢先版|HDTC|HDTS|CAMRIP|盗摄|影院偷拍|未删减流出)/i },
  { id: 'piracy_crack', label: '明确破解盗版软件', re: /(激活码生成器|注册机破解|去授权破解版|全套盗版影视库|蓝光原盘盗录|付费课程倒卖破解)/i },
  { id: 'piracy_leak', label: '非法泄露内容', re: /(内部泄密|付费专栏搬运破解|会员剧集全套免费看|全网vip电影免费下载)/i },
];

/** 利器 ⑤：广电总局通报下架微短剧默认黑名单（支持通过 preferences.complianceFilter.microDramaBlacklist 热更新追加） */
export const DEFAULT_NRTA_MICRO_DRAMA_BLACKLIST = Object.freeze([
  '拦婚赴安',
  '顶级沦陷',
  '顶级差距',
]);

/** 闲鱼渠道严禁上架的影视/微短剧/院线视听版权特征正则 */
const XIANYU_FILM_TV_COPYRIGHT_RE =
  /(电视剧|院线电影|微短剧|短剧全集|短剧合集|热门短剧|爽剧|全\d{2,3}集|第[一二三四五六七八九十\d]+季|未删减版|蓝光原盘|高清剧集|动漫全集|番剧全集|韩剧|美剧|日剧|泰剧|Netflix|爱奇艺独播|腾讯视频独播|优酷独播|芒果TV)/i;

const EDUCATIONAL_COURSE_ALLOW_RE =
  /(教程|课件|讲义|实战课|训练营|公开课|PPT模板|源码|编程|Python|Excel|思维导图|设计素材|办公自动化)/i;

const ZERO_WIDTH_AND_INVISIBLE_RE =
  /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufe00-\ufe0f]/g;

/**
 * 剥离零宽字符、全角变体（NFKC）与夹在中文/关键字之间的拆分混淆标点（防 `微\u200b信` / `微·信` / `拦*婚*赴*安` 绕过）。
 */
export function stripComplianceObfuscation(raw = '') {
  const nfkc = String(raw || '').normalize('NFKC').replace(ZERO_WIDTH_AND_INVISIBLE_RE, '');
  const deobfuscated = nfkc
    .replace(/([\u4e00-\u9fff])[\s*·•._\-~|/\\+➕]+(?=[\u4e00-\u9fffA-Za-z])/g, '$1')
    .replace(/([A-Za-z])[*·•._\-~|/\\+➕]+(?=[\u4e00-\u9fff])/g, '$1');
  return { clean: nfkc, deobfuscated };
}

function normalizeDramaTitleToken(raw = '') {
  return stripComplianceObfuscation(raw)
    .deobfuscated.replace(/[《》〈〉【】\[\]()（）"'‘’“”\s*·•._\-~|/\\+]+/g, '')
    .trim()
    .toLowerCase();
}

export function normalizeComplianceConfig(raw = {}) {
  const customKeywords = Array.isArray(raw.customKeywords)
    ? raw.customKeywords.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const rawDramaList = Array.isArray(raw.microDramaBlacklist)
    ? raw.microDramaBlacklist.map((s) => String(s || '').replace(/[《》]/g, '').trim()).filter(Boolean)
    : typeof raw.microDramaBlacklist === 'string' && raw.microDramaBlacklist.trim()
      ? raw.microDramaBlacklist
          .split(/[\r\n,，;；、]+/)
          .map((s) => s.replace(/[《》]/g, '').trim())
          .filter(Boolean)
      : [];
  const mergedDramaBlacklist = [
    ...new Set([
      ...(raw.replaceDefaultMicroDramaBlacklist === true ? [] : DEFAULT_NRTA_MICRO_DRAMA_BLACKLIST),
      ...rawDramaList,
    ]),
  ];
  const explicitXianyuFlag =
    raw.blockXianyuCopyright !== undefined
      ? Boolean(raw.blockXianyuCopyright)
      : raw.xianyuCopyrightBlock !== undefined
        ? Boolean(raw.xianyuCopyrightBlock)
        : undefined;
  const isXianyuChannel = String(raw.channel || '').trim().toLowerCase() === 'xianyu';
  const effectiveXianyuBlock = isXianyuChannel
    ? explicitXianyuFlag !== undefined
      ? explicitXianyuFlag
      : true
    : Boolean(raw.enforceXianyuInAllChannels && explicitXianyuFlag !== false);
  return {
    enabled: raw.enabled !== false,
    channel: isXianyuChannel ? 'xianyu' : String(raw.channel || '').trim().toLowerCase(),
    blockAdult: raw.blockAdult !== false,
    blockPiracy: raw.blockPiracy !== false,
    blockMicroDramaBlacklist: raw.blockMicroDramaBlacklist !== false,
    blockXianyuCopyright: effectiveXianyuBlock,
    microDramaBlacklist: mergedDramaBlacklist,
    customKeywords,
  };
}

/** 评估面向闲鱼渠道的影视/微短剧版权硬拦截（尊重设置页显式关闭 blockXianyuCopyright: false） */
export function evaluateXianyuCopyrightCompliance(input, rawConfig = {}) {
  const config = normalizeComplianceConfig({ channel: 'xianyu', ...(rawConfig || {}) });
  const baseVerdict = evaluateCompliance(input, config);
  if (!baseVerdict.allowed) {
    return {
      allowed: false,
      code: 'XIANYU_COPYRIGHT_BLOCKED',
      matchedRules: baseVerdict.matchedRules,
      reason: baseVerdict.reason,
      message: `闲鱼版权/合规硬拦截：命中「${baseVerdict.reason}」，闲鱼严禁上架违规短剧或受版权保护的影视资源，强行发布极易触发售假侵权扣分封店！`,
    };
  }
  return { allowed: true, code: 'OK', matchedRules: [], reason: '', message: '' };
}

/** 评估单条文本或资源条目是否通过商用合规检查 */
export function evaluateCompliance(input, rawConfig = {}) {
  const config = normalizeComplianceConfig(rawConfig);
  if (!config.enabled) {
    return { allowed: true, matchedRules: [], reason: '' };
  }

  const rawText =
    typeof input === 'string'
      ? input
      : [
          input?.title,
          input?.name,
          input?.summary,
          input?.description,
          input?.keywords,
          input?._complianceKeywords,
          input?.subSource,
          input?.channelName,
          input?.category,
          Array.isArray(input?.tags) ? input.tags.join(' ') : '',
          input?.shareUrl || input?.url,
        ]
          .filter(Boolean)
          .join(' ');
  const { clean: cleanText, deobfuscated: text } = stripComplianceObfuscation(rawText);

  const matchedRules = [];
  if (config.blockAdult) {
    for (const rule of ADULT_OR_ILLEGAL_PATTERNS) {
      if (rule.re.test(cleanText) || rule.re.test(text)) {
        matchedRules.push({ id: rule.id, label: rule.label, group: 'adult_or_illegal' });
      }
    }
  }
  if (config.blockPiracy) {
    for (const rule of PIRACY_PATTERNS) {
      if (rule.re.test(cleanText) || rule.re.test(text)) {
        matchedRules.push({ id: rule.id, label: rule.label, group: 'piracy' });
      }
    }
  }
  if (config.blockMicroDramaBlacklist && config.microDramaBlacklist.length > 0) {
    const normText = normalizeDramaTitleToken(rawText);
    for (const drama of config.microDramaBlacklist) {
      const normDrama = normalizeDramaTitleToken(drama);
      if (normDrama && normText.includes(normDrama)) {
        matchedRules.push({
          id: `nrta_drama:${drama}`,
          label: `广电下架微短剧黑名单(《${drama}》)`,
          group: 'nrta_micro_drama',
        });
      }
    }
  }
  if (config.blockXianyuCopyright) {
    const itemCategory = typeof input === 'object' && input ? String(input.category || '').toLowerCase() : '';
    const isEduCourse = EDUCATIONAL_COURSE_ALLOW_RE.test(text) && !/(短剧|电视剧|院线电影|韩剧|美剧)/.test(text);
    if (!isEduCourse && (itemCategory === 'video_series' || XIANYU_FILM_TV_COPYRIGHT_RE.test(text))) {
      matchedRules.push({
        id: 'xianyu_film_tv_copyright',
        label: '闲鱼影视/微短剧版权硬拦',
        group: 'xianyu_copyright',
      });
    }
  }
  for (const kw of config.customKeywords) {
    const normKw = stripComplianceObfuscation(kw).deobfuscated.toLowerCase();
    if (normKw && (cleanText.toLowerCase().includes(normKw) || text.toLowerCase().includes(normKw))) {
      matchedRules.push({ id: `custom:${kw}`, label: `自定义拦截词(${kw})`, group: 'custom' });
    }
  }

  if (matchedRules.length > 0) {
    return {
      allowed: false,
      matchedRules,
      reason: matchedRules.map((r) => r.label).join('、'),
    };
  }
  return { allowed: true, matchedRules: [], reason: '' };
}

/** 批量过滤条目并返回留存清单与 filteredOutCount */
export function filterCompliantItems(items = [], rawConfig = {}) {
  const list = Array.isArray(items) ? items : [];
  const passed = [];
  const reasonCounts = {};
  let filteredOutCount = 0;

  for (const item of list) {
    const verdict = evaluateCompliance(item, rawConfig);
    if (verdict.allowed) {
      passed.push(item);
    } else {
      filteredOutCount += 1;
      for (const r of verdict.matchedRules) {
        reasonCounts[r.label] = (reasonCounts[r.label] || 0) + 1;
      }
    }
  }

  return {
    items: passed,
    filteredOutCount,
    filteredReasons: reasonCounts,
    totalInput: list.length,
  };
}
