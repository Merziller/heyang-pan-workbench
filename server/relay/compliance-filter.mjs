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

export function normalizeComplianceConfig(raw = {}) {
  const customKeywords = Array.isArray(raw.customKeywords)
    ? raw.customKeywords.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  return {
    enabled: raw.enabled !== false,
    blockAdult: raw.blockAdult !== false,
    blockPiracy: raw.blockPiracy !== false,
    customKeywords,
  };
}

/** 评估单条文本或资源条目是否通过商用合规检查 */
export function evaluateCompliance(input, rawConfig = {}) {
  const config = normalizeComplianceConfig(rawConfig);
  if (!config.enabled) {
    return { allowed: true, matchedRules: [], reason: '' };
  }

  const text =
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

  const matchedRules = [];
  if (config.blockAdult) {
    for (const rule of ADULT_OR_ILLEGAL_PATTERNS) {
      if (rule.re.test(text)) {
        matchedRules.push({ id: rule.id, label: rule.label, group: 'adult_or_illegal' });
      }
    }
  }
  if (config.blockPiracy) {
    for (const rule of PIRACY_PATTERNS) {
      if (rule.re.test(text)) {
        matchedRules.push({ id: rule.id, label: rule.label, group: 'piracy' });
      }
    }
  }
  for (const kw of config.customKeywords) {
    if (text.toLowerCase().includes(kw.toLowerCase())) {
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
