/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【9 大平台高定排版模板工坊 & 合规群机器人定时推送队列 (server/promo/templates-and-scheduler.mjs)】
 * 1. 内置 9 大平台专属专业排版模板：QQ 群 / 百度贴吧 / 微博 / 知乎 / 腾讯频道 / B站 / 小红书 / 抖音 / 闲鱼；
 *    支持自由开关与排序内容块、自动生成合规 #话题标签#、CRUD 自定义模板与实时渲染预览；
 * 2. 合规群机器人定时推送队列：严禁模拟脚本刷第三方内容平台，仅支持标准合规机器人协议
 *    （OneBot v11 / NapCat QQ 群机器人 HTTP API、企业微信群、钉钉群、飞书群），
 *    带发送窗口、间隔轮播资料库合规公开条目、失败自动重试（最多 3 次）与持久化推送日志。
 */
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';
import { buildCredentialHint } from '../cloud/vault.mjs';
import { getProviderMeta } from '../cloud/registry.mjs';
import { defaultHttpClient, delay, readHttpResponse, sanitizeDiagnosticMessage, trimTrailingSlash } from '../cloud/base.mjs';
import { computeDingtalkSign, computeFeishuSign } from '../notify/notifier.mjs';
import { evaluateXianyuCopyrightCompliance, stripComplianceObfuscation } from '../relay/compliance-filter.mjs';

export const PROMO_PLATFORMS = Object.freeze([
  { id: 'qq_group', name: 'QQ 群' },
  { id: 'tieba', name: '百度贴吧' },
  { id: 'weibo', name: '微博' },
  { id: 'zhihu', name: '知乎' },
  { id: 'qq_channel', name: '腾讯频道' },
  { id: 'bilibili', name: 'B站' },
  { id: 'xiaohongshu', name: '小红书' },
  { id: 'douyin', name: '抖音' },
  { id: 'xianyu', name: '闲鱼' },
]);

/** 闲鱼站外引流高危敏感词硬拦截正则（结合 stripComplianceObfuscation 防零宽字符与中插标点变体绕过） */
export const XIANYU_SENSITIVE_CONTACT_RE =
  /(微信|威信|薇信|微信号|加微|加v|加V|\bv[*·•._\-~|/\\]*x\b|\bw[*·•._\-~|/\\]*x\b|v信|we[*·•._\-~|/\\]*chat|qq号?|\bq[*·•._\-~|/\\]*q\b|企鹅号?|扣扣|加q|加群|微信群|qq群|公众号|私信加|站外交易|转账发你)/gi;

export const XIANYU_MANDATORY_DISCLAIMER =
  '【免责声明】本店仅提供公开效率工具与个人学习资料整理检索服务，标价 0.01 元仅为人工收集整理耗时补贴，资料版权归原作者所有，严禁用于商业用途；拍下即默认知悉，闲鱼聊天框自动发货。';

/** 校验闲鱼商品文案安全性（站外联系方式敏感词 + 影视/微短剧版权双重硬拦截） */
export function validateXianyuPromoSafety({ item = null, textToCheck = '', complianceConfig = {} } = {}) {
  if (item) {
    const copyrightCheck = evaluateXianyuCopyrightCompliance(item, complianceConfig);
    if (!copyrightCheck.allowed) {
      return {
        ok: false,
        blocked: true,
        code: 'XIANYU_COPYRIGHT_BLOCKED',
        blockedWords: copyrightCheck.matchedRules.map((r) => r.label),
        message: copyrightCheck.message,
      };
    }
  }
  const combinedRaw = `${item?.title || ''} ${item?.summary || ''} ${textToCheck || ''}`;
  const { clean, deobfuscated } = stripComplianceObfuscation(combinedRaw);
  const rawHits = [
    ...(clean.match(XIANYU_SENSITIVE_CONTACT_RE) || []),
    ...(deobfuscated.match(XIANYU_SENSITIVE_CONTACT_RE) || []),
  ];
  const hits = [...new Set(rawHits.map((w) => w.trim()).filter(Boolean))];
  if (hits.length > 0) {
    return {
      ok: false,
      blocked: true,
      code: 'XIANYU_SENSITIVE_WORD_BLOCKED',
      blockedWords: hits,
      message: `闲鱼站外引流敏感词硬拦截：检测到违规词（${hits.join('、')}），发布将触发闲鱼风控禁言扣分！请先删除微信/QQ等站外引导词。`,
    };
  }
  return { ok: true, blocked: false, code: 'OK', blockedWords: [], message: '' };
}

export const AUTOPOST_BOT_PLATFORMS = Object.freeze([
  { id: 'onebot_qq', name: 'OneBot v11 / NapCat QQ 群机器人' },
  { id: 'wecom', name: '企业微信群机器人' },
  { id: 'dingtalk', name: '钉钉群机器人' },
  { id: 'feishu', name: '飞书群机器人' },
]);

const CATEGORY_HASHTAGS = Object.freeze({
  courseware: ['学习课件', '干货教程', '效率提升'],
  ppt: ['PPT模板', '职场办公', '述职汇报'],
  document: ['电子资料', '精选文档', '知识库'],
  toolkit: ['效率工具', '开源工具包', '生产力'],
  video_series: ['精选合集', '教程视频', '高清资料'],
  archive: ['合集归档', '精选资料包'],
  other: ['资料分享', '云盘精选'],
});

export const BUILTIN_PROMO_TEMPLATES = Object.freeze([
  {
    id: 'tpl_builtin_qq_group',
    platform: 'qq_group',
    name: 'QQ 群 · 紧凑高转化公告版',
    linkStyle: 'compact',
    hashtags: ['群内干货', '建议先转存'],
    footerText: '提示：请先转存到个人网盘再打开，防原链失效。如需更多合集可在群内留言。',
    blocks: [
      { id: 'title', label: '资源标题', enabled: true },
      { id: 'summary', label: '亮点简介', enabled: true },
      { id: 'links', label: '多网盘链接区块', enabled: true },
      { id: 'passcode_tip', label: '提取码核对提示', enabled: true },
      { id: 'footer', label: '工作室引流尾注', enabled: true },
      { id: 'catalog', label: '资源目录信息', enabled: false },
      { id: 'hashtags', label: '话题标签', enabled: false },
    ],
  },
  {
    id: 'tpl_builtin_tieba',
    platform: 'tieba',
    name: '百度贴吧 · 防吞楼清晰分层版',
    linkStyle: 'spaced',
    hashtags: ['资料分享', '实用合集'],
    footerText: '整理不易，先转存再查看，链接失效请楼中楼反馈补链。',
    blocks: [
      { id: 'title', label: '资源标题', enabled: true },
      { id: 'summary', label: '亮点简介', enabled: true },
      { id: 'catalog', label: '资源目录信息', enabled: true },
      { id: 'links', label: '多网盘链接区块', enabled: true },
      { id: 'passcode_tip', label: '提取码核对提示', enabled: true },
      { id: 'footer', label: '工作室引流尾注', enabled: true },
      { id: 'hashtags', label: '话题标签', enabled: false },
    ],
  },
  {
    id: 'tpl_builtin_weibo',
    platform: 'weibo',
    name: '微博 · 短平快话题分发版',
    linkStyle: 'inline',
    hashtags: ['效率资料', '网盘干货', '办公学习'],
    footerText: '转评赞收藏防走丢，先转存网盘慢慢看。',
    blocks: [
      { id: 'hashtags', label: '话题标签', enabled: true },
      { id: 'title', label: '资源标题', enabled: true },
      { id: 'summary', label: '亮点简介', enabled: true },
      { id: 'links', label: '多网盘链接区块', enabled: true },
      { id: 'footer', label: '工作室引流尾注', enabled: true },
      { id: 'catalog', label: '资源目录信息', enabled: false },
      { id: 'passcode_tip', label: '提取码核对提示', enabled: false },
    ],
  },
  {
    id: 'tpl_builtin_zhihu',
    platform: 'zhihu',
    name: '知乎 · 专业结构化知识卡片版',
    linkStyle: 'markdown',
    hashtags: ['知识管理', '效率工具', '学习资料'],
    footerText: '以上资料均已人工核验目录结构与多盘备份，建议转存后系统化归档。',
    blocks: [
      { id: 'title', label: '资源标题', enabled: true },
      { id: 'summary', label: '亮点简介', enabled: true },
      { id: 'catalog', label: '资源目录信息', enabled: true },
      { id: 'links', label: '多网盘链接区块', enabled: true },
      { id: 'passcode_tip', label: '提取码核对提示', enabled: true },
      { id: 'footer', label: '工作室引流尾注', enabled: true },
      { id: 'hashtags', label: '话题标签', enabled: true },
    ],
  },
  {
    id: 'tpl_builtin_qq_channel',
    platform: 'qq_channel',
    name: '腾讯频道 · Markdown 精华帖版',
    linkStyle: 'markdown',
    hashtags: ['频道精华', '多盘同步'],
    footerText: '本帖由禾杨云盘工坊多盘同步归档，点击任意网盘通道均可获取。',
    blocks: [
      { id: 'title', label: '资源标题', enabled: true },
      { id: 'summary', label: '亮点简介', enabled: true },
      { id: 'catalog', label: '资源目录信息', enabled: true },
      { id: 'links', label: '多网盘链接区块', enabled: true },
      { id: 'hashtags', label: '话题标签', enabled: true },
      { id: 'footer', label: '工作室引流尾注', enabled: true },
      { id: 'passcode_tip', label: '提取码核对提示', enabled: false },
    ],
  },
  {
    id: 'tpl_builtin_bilibili',
    platform: 'bilibili',
    name: 'B站 · 置顶评论与CC字幕合规引导版',
    linkStyle: 'bili_safe_guide',
    hashtags: ['学习资料', '实用工具', '效率干货'],
    footerText: '本期配套课件与工具通道已置顶在评论区一楼及右上角 CC 字幕指引，一键三连防迷路！',
    blocks: [
      { id: 'title', label: '资源标题', enabled: true },
      { id: 'catalog', label: '资源目录信息', enabled: true },
      { id: 'links', label: '置顶评论/CC字幕合规引导', enabled: true },
      { id: 'footer', label: '工作室引流尾注', enabled: true },
      { id: 'hashtags', label: '话题标签', enabled: true },
      { id: 'passcode_tip', label: '提取码核对提示', enabled: false },
      { id: 'summary', label: '亮点简介', enabled: false },
    ],
  },
  {
    id: 'tpl_builtin_xiaohongshu',
    platform: 'xiaohongshu',
    name: '小红书 · 口令/评论区零裸链防限流版',
    linkStyle: 'xhs_safe_guide',
    hashtags: ['学习干货', '职场办公', '效率神器', '宝藏资料'],
    footerText: '已整理好全套高清目录，需要的小伙伴先点赞收藏，按上方口令或置顶评论区领~',
    blocks: [
      { id: 'title', label: '资源标题', enabled: true },
      { id: 'summary', label: '亮点简介', enabled: true },
      { id: 'catalog', label: '资源目录信息', enabled: true },
      { id: 'links', label: '口令/置顶评论安全引导', enabled: true },
      { id: 'footer', label: '工作室引流尾注', enabled: true },
      { id: 'hashtags', label: '话题标签', enabled: true },
      { id: 'passcode_tip', label: '提取码核对提示', enabled: false },
    ],
  },
  {
    id: 'tpl_builtin_douyin',
    platform: 'douyin',
    name: '抖音 · 夸克/迅雷中文口令自动跳转版',
    linkStyle: 'douyin_clipboard_token',
    hashtags: ['效率神器', '实用工具', '干货分享', '宝藏资源'],
    footerText: '长按复制整段中文口令，打开夸克或迅雷 App 自动弹窗直达转存，无需手敲网址！',
    blocks: [
      { id: 'title', label: '资源标题', enabled: true },
      { id: 'summary', label: '亮点简介', enabled: true },
      { id: 'catalog', label: '资源目录信息', enabled: true },
      { id: 'links', label: '中文剪贴板口令直达区', enabled: true },
      { id: 'footer', label: '口令使用引导', enabled: true },
      { id: 'hashtags', label: '话题标签', enabled: true },
      { id: 'passcode_tip', label: '提取码核对提示', enabled: false },
    ],
  },
  {
    id: 'tpl_builtin_xianyu',
    platform: 'xianyu',
    name: '闲鱼 · 0.01元两人小刀合规秒发版',
    linkStyle: 'xianyu_knife',
    hashtags: ['学习资料', '效率模板', '自动发货'],
    footerText: XIANYU_MANDATORY_DISCLAIMER,
    blocks: [
      { id: 'title', label: '商品标题', enabled: true },
      { id: 'summary', label: '资料卖点与两人小刀说明', enabled: true },
      { id: 'catalog', label: '目录规格清单', enabled: true },
      { id: 'links', label: '0.01元小刀与自动发货说明', enabled: true },
      { id: 'footer', label: '合规免责声明', enabled: true },
      { id: 'hashtags', label: '搜索标签', enabled: false },
      { id: 'passcode_tip', label: '提取码核对提示', enabled: false },
    ],
  },
]);

function formatSizeReadable(bytes = 0) {
  const n = Number(bytes || 0);
  if (n <= 0) return '';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function normalizeHashtagList(raw = []) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\r\n,，;\s]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').replace(/^#+|#+$/g, '').trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
  }
  return out;
}

export class PromoAndAutoPostManager {
  constructor({ db, vault, library, eventBus = null, httpClient = null, startTimer = true } = {}) {
    this.db = db;
    this.vault = vault;
    this.library = library;
    this.eventBus = eventBus;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this._timer = null;

    this._seedBuiltinTemplates();
    if (startTimer) {
      this._startSchedulerLoop();
    }
  }

  _seedBuiltinTemplates() {
    const stmt = this.db.db.prepare(
      `INSERT OR IGNORE INTO promo_templates (
        id, platform, name, is_builtin, blocks_json, hashtags_json, footer_text, link_style, created_at, updated_at
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`
    );
    const ts = nowIso();
    for (const tpl of BUILTIN_PROMO_TEMPLATES) {
      stmt.run(
        tpl.id,
        tpl.platform,
        tpl.name,
        JSON.stringify(tpl.blocks),
        JSON.stringify(tpl.hashtags),
        tpl.footerText,
        tpl.linkStyle,
        ts,
        ts
      );
    }

    // 幂等升级老库中未手动改名过的旧版小红书/B站违规模板（移除正文直塞网盘裸链旧样式）
    try {
      if (this.db.getPreference('promoSafeTemplatesV2Migrated') !== true) {
        const xhsBuiltin = BUILTIN_PROMO_TEMPLATES.find((t) => t.id === 'tpl_builtin_xiaohongshu');
        const biliBuiltin = BUILTIN_PROMO_TEMPLATES.find((t) => t.id === 'tpl_builtin_bilibili');
        if (xhsBuiltin) {
          this.db.db
            .prepare(
              `UPDATE promo_templates
               SET name = ?, blocks_json = ?, footer_text = ?, link_style = ?, updated_at = ?
               WHERE id = 'tpl_builtin_xiaohongshu' AND is_builtin = 1 AND link_style = 'card'`
            )
            .run(xhsBuiltin.name, JSON.stringify(xhsBuiltin.blocks), xhsBuiltin.footerText, xhsBuiltin.linkStyle, ts);
        }
        if (biliBuiltin) {
          this.db.db
            .prepare(
              `UPDATE promo_templates
               SET name = ?, blocks_json = ?, footer_text = ?, link_style = ?, updated_at = ?
               WHERE id = 'tpl_builtin_bilibili' AND is_builtin = 1 AND link_style = 'bullet'`
            )
            .run(biliBuiltin.name, JSON.stringify(biliBuiltin.blocks), biliBuiltin.footerText, biliBuiltin.linkStyle, ts);
        }
        this.db.setPreference('promoSafeTemplatesV2Migrated', true);
      }
    } catch {
      // ignore on read-only db
    }
  }

  _serializeTemplate(row) {
    if (!row) return null;
    const plat = PROMO_PLATFORMS.find((p) => p.id === row.platform);
    return {
      id: row.id,
      platform: row.platform,
      platformName: plat?.name || row.platform,
      name: row.name,
      isBuiltin: Boolean(row.is_builtin),
      blocks: safeJsonParse(row.blocks_json, []),
      hashtags: safeJsonParse(row.hashtags_json, []),
      footerText: row.footer_text || '',
      linkStyle: row.link_style || 'bullet',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listTemplates({ platform = '' } = {}) {
    let sql = 'SELECT * FROM promo_templates WHERE 1=1';
    const params = [];
    if (platform) {
      sql += ' AND platform = ?';
      params.push(String(platform).trim().toLowerCase());
    }
    sql += ' ORDER BY is_builtin DESC, created_at ASC';
    const templates = this.db.db.prepare(sql).all(...params).map((r) => this._serializeTemplate(r));
    return { ok: true, platforms: PROMO_PLATFORMS, templates, total: templates.length };
  }

  getTemplate(id) {
    const row = this.db.db.prepare('SELECT * FROM promo_templates WHERE id = ?').get(String(id || '').trim());
    return this._serializeTemplate(row);
  }

  createTemplate(input = {}) {
    const platform = String(input.platform || 'qq_group').trim().toLowerCase();
    const name = String(input.name || '').trim();
    if (!name) throw new Error('模板名称 (name) 不能为空');
    const id = createId('tpl');
    const ts = nowIso();
    const defaultBlocks = BUILTIN_PROMO_TEMPLATES.find((t) => t.platform === platform)?.blocks || BUILTIN_PROMO_TEMPLATES[0].blocks;
    const blocks = Array.isArray(input.blocks) && input.blocks.length > 0 ? input.blocks : defaultBlocks;
    const hashtags = normalizeHashtagList(input.hashtags || []);

    this.db.db
      .prepare(
        `INSERT INTO promo_templates (
          id, platform, name, is_builtin, blocks_json, hashtags_json, footer_text, link_style, created_at, updated_at
        ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        platform,
        name,
        JSON.stringify(blocks),
        JSON.stringify(hashtags),
        String(input.footerText ?? input.footer_text ?? '').trim(),
        String(input.linkStyle || input.link_style || 'bullet').trim(),
        ts,
        ts
      );
    return this.getTemplate(id);
  }

  updateTemplate(id, patch = {}) {
    const existing = this.db.db.prepare('SELECT * FROM promo_templates WHERE id = ?').get(String(id || '').trim());
    if (!existing) return null;
    const nextName = patch.name !== undefined ? String(patch.name).trim() || existing.name : existing.name;
    const nextPlatform = patch.platform !== undefined ? String(patch.platform).trim().toLowerCase() : existing.platform;
    const nextBlocks = Array.isArray(patch.blocks) ? JSON.stringify(patch.blocks) : existing.blocks_json;
    const nextTags = patch.hashtags !== undefined ? JSON.stringify(normalizeHashtagList(patch.hashtags)) : existing.hashtags_json;
    const nextFooter = patch.footerText !== undefined ? String(patch.footerText) : existing.footer_text;
    const nextLinkStyle = patch.linkStyle !== undefined ? String(patch.linkStyle) : existing.link_style;

    this.db.db
      .prepare(
        `UPDATE promo_templates
         SET platform = ?, name = ?, blocks_json = ?, hashtags_json = ?, footer_text = ?, link_style = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nextPlatform, nextName, nextBlocks, nextTags, nextFooter, nextLinkStyle, nowIso(), existing.id);
    return this.getTemplate(existing.id);
  }

  deleteTemplate(id) {
    const existing = this.db.db.prepare('SELECT * FROM promo_templates WHERE id = ?').get(String(id || '').trim());
    if (!existing) return { ok: false, status: 404, message: '模板不存在' };
    if (existing.is_builtin) return { ok: false, status: 400, message: '内置平台模板不可删除，支持直接编辑定制' };
    this.db.db.prepare('DELETE FROM promo_templates WHERE id = ?').run(existing.id);
    return { ok: true, deletedId: existing.id };
  }

  /** 按选定平台模板与内容块顺序实时渲染多盘推广文案 */
  renderPromo({ templateId = '', platform = '', itemIds = [], items: explicitItems = null, customTemplate = null, extraHashtags = [] } = {}) {
    let tpl = customTemplate && typeof customTemplate === 'object' ? customTemplate : null;
    if (!tpl && templateId) tpl = this.getTemplate(templateId);
    if (!tpl && platform) {
      const list = this.listTemplates({ platform }).templates;
      tpl = list[0] || null;
    }
    if (!tpl) tpl = this.listTemplates().templates[0];

    let items = [];
    if (Array.isArray(explicitItems) && explicitItems.length > 0) {
      items = explicitItems;
    } else {
      const all = this.library.listItems({ limit: 200 }).items;
      if (Array.isArray(itemIds) && itemIds.length > 0) {
        const allow = new Set(itemIds);
        items = all.filter((i) => allow.has(i.id));
      } else {
        items = all.slice(0, 5);
      }
    }

    const blocks = Array.isArray(tpl.blocks) ? tpl.blocks.filter((b) => b && b.enabled !== false) : [];
    const baseTags = normalizeHashtagList([...(tpl.hashtags || []), ...(extraHashtags || [])]);
    const platId = tpl.platform || platform || 'qq_group';
    const linkStyle = tpl.linkStyle || 'bullet';
    const complianceCfg = this.db?.getPreference?.('complianceFilter') || {};

    // 利器 ⑥：闲鱼渠道前置硬拦截（影视/微短剧版权 + 微信/QQ/vx 站外引流敏感词）
    if (platId === 'xianyu') {
      for (const item of items) {
        const safety = validateXianyuPromoSafety({
          item,
          textToCheck: `${tpl.footerText || ''} ${(extraHashtags || []).join(' ')}`,
          complianceConfig: complianceCfg,
        });
        if (!safety.ok) {
          return {
            ok: false,
            blocked: true,
            code: safety.code,
            platform: 'xianyu',
            platformName: '闲鱼',
            blockedItemTitle: item.title,
            blockedWords: safety.blockedWords,
            message: safety.message,
            text: '',
          };
        }
      }
    }

    const renderedItems = items.map((item, idx) => {
      const activeLinks = (item.links || []).filter((l) => l.status !== 'dead' && !l.isVoid && l.status !== 'saved_no_share' && Boolean(String(l.shareUrl || '').trim()));
      const parts = [];
      const passcodes = activeLinks.filter((l) => l.passcode).map((l) => `${getProviderMeta(l.provider)?.name || l.provider}: ${l.passcode}`);
      const autoTags = normalizeHashtagList([
        ...baseTags,
        ...(item.tags || []),
        ...(CATEGORY_HASHTAGS[item.category] || CATEGORY_HASHTAGS.other),
      ]).slice(0, 6);
      const tokenLinks = activeLinks.filter((l) => String(l.clipboardToken || '').trim());

      for (const blk of blocks) {
        if (blk.id === 'title') {
          if (platId === 'zhihu' || platId === 'qq_channel') {
            parts.push(`### ${items.length > 1 ? `${idx + 1}. ` : ''}${item.title}`);
          } else if (platId === 'xianyu') {
            parts.push(`【0.01元两人小刀秒发】${item.title} 全套整理版`);
          } else if (platId === 'xiaohongshu' || platId === 'douyin') {
            parts.push(`【${item.title}】`);
          } else {
            parts.push(`${items.length > 1 ? `${idx + 1}. ` : ''}【${item.title}】`);
          }
        } else if (blk.id === 'summary') {
          const fallbackHook =
            platId === 'xianyu'
              ? `${item.summary ? `${item.summary}\n` : ''}玩法说明：标价即实付，支持【0.01 元两人小刀】互助秒成团！拍下后系统在闲鱼聊天框 24 小时全自动秒发网盘学习包，无需等待人工回复。`
              : platId === 'xiaohongshu'
                ? `${item.summary ? `${item.summary}\n` : ''}【为什么强烈推荐这一版】全套高清整理归档、已去广告清洗、保留清晰原目录结构，零废话干货合集~`
                : item.summary ||
                  (platId === 'douyin'
                    ? '熬夜整理好的全套干货合集，目录干净无捆绑，复制口令打开网盘 App 自动弹窗转存！'
                    : platId === 'zhihu'
                      ? '已系统整理目录结构并同步多网盘容灾备份，建议转存后按章节高效查阅。'
                      : '高清完整归档，已清洗杂乱广告文件，多网盘高速直达，建议先一键转存防失效！');
          parts.push(platId === 'zhihu' ? `> ${fallbackHook}` : fallbackHook);
        } else if (blk.id === 'catalog') {
          const metaParts = [];
          if (item.fileCount) metaParts.push(`内含 ${item.fileCount} 项文件`);
          if (item.sizeBytes) metaParts.push(`总大小 ${formatSizeReadable(item.sizeBytes)}`);
          if (item.aliases?.length) metaParts.push(`别名：${item.aliases.join(' / ')}`);
          if (metaParts.length > 0) {
            parts.push(`▸ 资源规格：${metaParts.join(' ｜ ')}`);
          }
        } else if (blk.id === 'links') {
          if (linkStyle === 'xhs_safe_guide') {
            // 小红书合规零裸链引导：优先输出中文剪贴板口令（不含 https:// 网址），无口令时引导置顶评论区/个人简介关键词
            const providerNames = activeLinks.map((l) => getProviderMeta(l.provider)?.name || l.provider);
            const cleanTokens = tokenLinks
              .map((l) => ({
                pname: getProviderMeta(l.provider)?.name || l.provider,
                tok: String(l.clipboardToken || '').replace(/https?:\/\/\S+/gi, '').trim(),
              }))
              .filter((x) => x.tok);
            if (cleanTokens.length > 0) {
              parts.push(
                [
                  '▸ 免输网址口令直达（复制口令打开对应网盘 App 自动弹窗）：',
                  ...cleanTokens.map((x) => `  · ${x.pname}口令：${x.tok}`),
                  '▸ 备用入口：见【置顶评论区一楼】或主页合集置顶帖',
                ].join('\n')
              );
            } else {
              const pwdNotes = activeLinks
                .filter((l) => String(l.passcode || '').trim())
                .map((l) => `提取码：${String(l.passcode).trim()}`);
              const pwdTail = pwdNotes.length > 0 ? `（${pwdNotes.join(' / ')}）` : '';
              parts.push(
                `▸ 领取方式：已同步整理至${providerNames.length > 0 ? `（${providerNames.join(' / ')}）` : '多网盘'}${pwdTail}，防吞防限流完整口令已固定在【笔记下方置顶评论区】或评论区留言“求资料”直发`
              );
            }
          } else if (linkStyle === 'bili_safe_guide') {
            // B站合规零裸链引导：引导置顶评论区蓝链 / 中文口令 / CC字幕，简介正文绝不塞网盘裸链防退稿限流
            const providerNames = activeLinks.map((l) => getProviderMeta(l.provider)?.name || l.provider);
            parts.push(
              [
                `▸ 配套资料通道：已同步备份至 ${providerNames.length > 0 ? providerNames.join(' / ') : '夸克 / 百度 / 迅雷'} 多网盘`,
                '▸ 领取位置：请直接查看【视频下方置顶评论区一楼蓝链/口令】或开启【视频右上角 CC 字幕指引】一键转存',
              ].join('\n')
            );
          } else if (linkStyle === 'douyin_clipboard_token') {
            // 抖音：夸克/迅雷中文剪贴板口令自动跳转模板（0 裸网址防吞评）
            const cleanTokens = tokenLinks
              .map((l) => ({
                pname: getProviderMeta(l.provider)?.name || l.provider,
                tok: String(l.clipboardToken || '').replace(/https?:\/\/\S+/gi, '').trim(),
              }))
              .filter((x) => x.tok);
            if (cleanTokens.length > 0) {
              parts.push(
                [
                  '▸ 中文口令一键直达（复制整行打开 App 自动弹窗）：',
                  ...cleanTokens.map((x) => `  【${x.pname}口令】${x.tok}`),
                ].join('\n')
              );
            } else {
              const providerNames = activeLinks.map((l) => getProviderMeta(l.provider)?.name || l.provider);
              parts.push(
                `▸ 通道就绪：已上传 ${providerNames.length > 0 ? providerNames.join(' / ') : '夸克 / 迅雷'}（请先在工坊生成中文剪贴板口令，或引导粉丝群/置顶评论口令卡领取）`
              );
            }
          } else if (linkStyle === 'xianyu_knife') {
            // 闲鱼：0.01 元两人小刀 + 自动发货说明（严禁在商品详情贴外链或微信号）
            const providerNames = activeLinks.map((l) => getProviderMeta(l.provider)?.name || l.provider);
            parts.push(
              [
                `▸ 发货网盘：支持 ${providerNames.length > 0 ? providerNames.join(' / ') : '夸克 / 百度 / 迅雷'} 高速转存`,
                '▸ 发货时效：参与【0.01 元两人小刀】或直接拍下后，闲鱼对话框内系统全自动秒发，全天 24H 在线无需问在不在',
              ].join('\n')
            );
          } else if (activeLinks.length === 0) {
            parts.push('· 暂无可用分享链接');
          } else {
            const lines = activeLinks.map((l) => {
              const pname = getProviderMeta(l.provider)?.name || l.provider;
              const pwdPart = l.passcode ? `（提取码：${l.passcode}）` : '';
              if (linkStyle === 'markdown') return `- **${pname}**：${l.shareUrl} ${pwdPart}`.trim();
              if (linkStyle === 'spaced') return `[${pname}]\n${l.shareUrl}${pwdPart ? `\n提取码：${l.passcode}` : ''}`;
              if (linkStyle === 'inline') return `${pname} ${l.shareUrl}${pwdPart}`;
              if (linkStyle === 'card') return `▸ ${pname}通道：${l.shareUrl}${pwdPart}`;
              return `· ${pname}：${l.shareUrl}${pwdPart}`;
            });
            parts.push(lines.join('\n'));
          }
        } else if (blk.id === 'passcode_tip' && passcodes.length > 0 && !['xhs_safe_guide', 'bili_safe_guide', 'douyin_clipboard_token', 'xianyu_knife'].includes(linkStyle)) {
          parts.push(`提取码速查：${passcodes.join(' ｜ ')}`);
        } else if (blk.id === 'hashtags' && autoTags.length > 0) {
          const formattedTags =
            platId === 'weibo'
              ? autoTags.map((t) => `#${t}#`).join(' ')
              : autoTags.map((t) => `#${t}`).join(' ');
          parts.push(formattedTags);
        } else if (blk.id === 'footer') {
          const effFooter = platId === 'xianyu'
            ? (String(tpl.footerText || '').includes('免责声明') ? tpl.footerText : `${tpl.footerText ? `${tpl.footerText}\n` : ''}${XIANYU_MANDATORY_DISCLAIMER}`)
            : tpl.footerText;
          if (effFooter) parts.push(effFooter);
        }
      }
      return parts.filter(Boolean).join('\n');
    });

    const text = renderedItems.join('\n\n────────────────\n\n');
    if (platId === 'xianyu') {
      const postCheck = validateXianyuPromoSafety({ textToCheck: text, complianceConfig: complianceCfg });
      if (!postCheck.ok) {
        return {
          ok: false,
          blocked: true,
          code: postCheck.code,
          platform: 'xianyu',
          platformName: '闲鱼',
          blockedWords: postCheck.blockedWords,
          message: postCheck.message,
          text: '',
        };
      }
    }
    const hasRawUrlOnStrictPlat =
      (platId === 'xiaohongshu' || platId === 'bilibili' || platId === 'douyin') &&
      /https?:\/\/[^\s]+/i.test(text);

    return {
      ok: true,
      templateId: tpl.id || '',
      platform: platId,
      platformName: PROMO_PLATFORMS.find((p) => p.id === platId)?.name || platId,
      itemCount: items.length,
      ...(hasRawUrlOnStrictPlat
        ? {
            complianceWarning: '检测到当前自定义模板在小红书/B站/抖音正文中输出了裸网盘链接，易触发平台限流吞帖，建议切换为内置口令/置顶评论合规引导模板。',
          }
        : {}),
      text,
    };
  }

  // ==================== 合规群机器人定时推送队列 ====================

  _serializeAutoPostTask(row) {
    if (!row) return null;
    const plat = AUTOPOST_BOT_PLATFORMS.find((p) => p.id === row.platform);
    return {
      id: row.id,
      name: row.name,
      enabled: Boolean(row.enabled),
      platform: row.platform,
      platformName: plat?.name || row.platform,
      targetId: row.target_id || '',
      hasEndpoint: Boolean(row.endpoint_enc),
      endpointHint: row.endpoint_hint || '',
      hasSecret: Boolean(row.secret_enc),
      secretHint: row.secret_hint || '',
      templateId: row.template_id || '',
      intervalMinutes: Number(row.interval_minutes || 60),
      activeHoursStart: Number(row.active_hours_start ?? 9),
      activeHoursEnd: Number(row.active_hours_end ?? 22),
      categoryFilter: row.category_filter || 'all',
      lastItemId: row.last_item_id || '',
      lastRunAt: row.last_run_at || null,
      nextRunAt: row.next_run_at || null,
      retryCount: Number(row.retry_count || 0),
      lastStatus: row.last_status || 'idle',
      lastError: row.last_error || '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listAutoPostTasks() {
    const rows = this.db.db.prepare('SELECT * FROM autopost_tasks ORDER BY created_at DESC').all();
    return {
      ok: true,
      supportedPlatforms: AUTOPOST_BOT_PLATFORMS,
      tasks: rows.map((r) => this._serializeAutoPostTask(r)),
      total: rows.length,
    };
  }

  createAutoPostTask(input = {}) {
    const platform = String(input.platform || 'wecom').trim().toLowerCase();
    if (!AUTOPOST_BOT_PLATFORMS.some((p) => p.id === platform)) {
      throw new Error(`合规策略：仅支持标准群机器人协议 (${AUTOPOST_BOT_PLATFORMS.map((p) => p.id).join(' | ')})，严禁模拟脚本发帖`);
    }
    const name = String(input.name || '').trim();
    if (!name) throw new Error('推送任务名称 (name) 不能为空');

    const endpointRaw = String(input.endpoint || input.webhookUrl || '').trim();
    const secretRaw = String(input.secret || input.token || '').trim();
    const interval = Math.max(5, Math.min(1440, Number(input.intervalMinutes || 60)));
    const id = createId('apt');
    const ts = nowIso();
    const nextRunAt = input.enabled ? new Date(Date.now() + interval * 60 * 1000).toISOString() : null;

    this.db.db
      .prepare(
        `INSERT INTO autopost_tasks (
          id, name, enabled, platform, target_id, endpoint_enc, endpoint_hint, secret_enc, secret_hint,
          template_id, interval_minutes, active_hours_start, active_hours_end, category_filter,
          next_run_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        name,
        input.enabled ? 1 : 0,
        platform,
        String(input.targetId || input.groupId || '').trim(),
        endpointRaw ? this.vault.encrypt(endpointRaw) : '',
        endpointRaw ? buildCredentialHint(endpointRaw) : '',
        secretRaw ? this.vault.encrypt(secretRaw) : '',
        secretRaw ? buildCredentialHint(secretRaw) : '',
        String(input.templateId || 'tpl_builtin_qq_group').trim(),
        interval,
        Math.max(0, Math.min(23, Number(input.activeHoursStart ?? 9))),
        Math.max(0, Math.min(23, Number(input.activeHoursEnd ?? 22))),
        String(input.categoryFilter || 'all').trim(),
        nextRunAt,
        ts,
        ts
      );

    this.db.logAudit({ actor: 'user', action: 'autopost.task.create', target: id, detail: { name, platform } });
    return this._serializeAutoPostTask(this.db.db.prepare('SELECT * FROM autopost_tasks WHERE id = ?').get(id));
  }

  updateAutoPostTask(id, patch = {}) {
    const row = this.db.db.prepare('SELECT * FROM autopost_tasks WHERE id = ?').get(String(id || '').trim());
    if (!row) return null;

    const platform = patch.platform ? String(patch.platform).trim().toLowerCase() : row.platform;
    if (!AUTOPOST_BOT_PLATFORMS.some((p) => p.id === platform)) {
      throw new Error(`不支持的推送机器人协议: ${platform}`);
    }

    let endpointEnc = row.endpoint_enc;
    let endpointHint = row.endpoint_hint;
    if (patch.endpoint !== undefined || patch.webhookUrl !== undefined) {
      const raw = String(patch.endpoint ?? patch.webhookUrl ?? '').trim();
      endpointEnc = raw ? this.vault.encrypt(raw) : '';
      endpointHint = raw ? buildCredentialHint(raw) : '';
    }

    let secretEnc = row.secret_enc;
    let secretHint = row.secret_hint;
    if (patch.secret !== undefined || patch.token !== undefined) {
      const raw = String(patch.secret ?? patch.token ?? '').trim();
      secretEnc = raw ? this.vault.encrypt(raw) : '';
      secretHint = raw ? buildCredentialHint(raw) : '';
    }

    const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled;
    const interval = patch.intervalMinutes !== undefined ? Math.max(5, Math.min(1440, Number(patch.intervalMinutes))) : row.interval_minutes;
    const nextRunAt = enabled ? row.next_run_at || new Date(Date.now() + interval * 60 * 1000).toISOString() : null;

    this.db.db
      .prepare(
        `UPDATE autopost_tasks
         SET name = ?, enabled = ?, platform = ?, target_id = ?, endpoint_enc = ?, endpoint_hint = ?,
             secret_enc = ?, secret_hint = ?, template_id = ?, interval_minutes = ?,
             active_hours_start = ?, active_hours_end = ?, category_filter = ?, next_run_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name !== undefined ? String(patch.name).trim() || row.name : row.name,
        enabled,
        platform,
        patch.targetId !== undefined ? String(patch.targetId).trim() : row.target_id,
        endpointEnc,
        endpointHint,
        secretEnc,
        secretHint,
        patch.templateId !== undefined ? String(patch.templateId).trim() : row.template_id,
        interval,
        patch.activeHoursStart !== undefined ? Math.max(0, Math.min(23, Number(patch.activeHoursStart))) : row.active_hours_start,
        patch.activeHoursEnd !== undefined ? Math.max(0, Math.min(23, Number(patch.activeHoursEnd))) : row.active_hours_end,
        patch.categoryFilter !== undefined ? String(patch.categoryFilter).trim() : row.category_filter,
        nextRunAt,
        nowIso(),
        row.id
      );

    return this._serializeAutoPostTask(this.db.db.prepare('SELECT * FROM autopost_tasks WHERE id = ?').get(row.id));
  }

  deleteAutoPostTask(id) {
    const row = this.db.db.prepare('SELECT id FROM autopost_tasks WHERE id = ?').get(String(id || '').trim());
    if (!row) return false;
    this.db.db.prepare('DELETE FROM autopost_tasks WHERE id = ?').run(row.id);
    return true;
  }

  listAutoPostLogs({ taskId = '', limit = 50 } = {}) {
    let sql = 'SELECT * FROM autopost_logs WHERE 1=1';
    const params = [];
    if (taskId) {
      sql += ' AND task_id = ?';
      params.push(String(taskId).trim());
    }
    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(Math.max(1, Math.min(100, Number(limit || 50))));
    const rows = this.db.db.prepare(sql).all(...params);
    return {
      ok: true,
      total: rows.length,
      logs: rows.map((r) => ({
        id: r.id,
        taskId: r.task_id,
        taskName: r.task_name,
        platform: r.platform,
        itemId: r.item_id,
        itemTitle: r.item_title,
        status: r.status,
        attempts: Number(r.attempts || 1),
        httpStatus: Number(r.http_status || 0),
        error: r.error || '',
        previewText: r.preview_text || '',
        createdAt: r.created_at,
      })),
    };
  }

  _pickNextLibraryItem(row, explicitItemId = '') {
    if (explicitItemId) {
      return this.library.getItem(explicitItemId);
    }
    const all = this.library.listItems({ category: row.category_filter || 'all', limit: 200 }).items;
    const candidates = all.filter((it) => it.links.some((l) => l.status !== 'dead' && !l.isVoid));
    if (candidates.length === 0) return null;
    if (!row.last_item_id) return candidates[0];
    const idx = candidates.findIndex((c) => c.id === row.last_item_id);
    return candidates[(idx + 1) % candidates.length];
  }

  async _sendToBotProtocol(row, text) {
    const endpoint = row.endpoint_enc ? String(this.vault.decrypt(row.endpoint_enc) || '').trim() : '';
    const secret = row.secret_enc ? String(this.vault.decrypt(row.secret_enc) || '').trim() : '';
    if (!endpoint) {
      throw new Error('未配置群机器人 Webhook / OneBot HTTP API 地址');
    }

    if (row.platform === 'onebot_qq') {
      const targetIds = String(row.target_id || '')
        .split(/[,，;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (targetIds.length === 0) throw new Error('OneBot / NapCat 必须指定至少一个目标 QQ 群号 (targetId)');
      const apiUrl = `${trimTrailingSlash(endpoint)}/send_group_msg`;
      const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        ...(secret ? { Authorization: /^Bearer\s+/i.test(secret) ? secret : `Bearer ${secret}` } : {}),
      };
      let lastStatus = 200;
      for (const gid of targetIds) {
        const raw = await this.httpClient(apiUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ group_id: /^\d+$/.test(gid) ? Number(gid) : gid, message: text }),
          timeoutMs: 12000,
        });
        const parsed = await readHttpResponse(raw);
        lastStatus = parsed.status;
        if (!parsed.ok || (parsed.json && parsed.json.status === 'failed')) {
          throw new Error(parsed.json?.message || parsed.json?.wording || `OneBot 推送失败 HTTP ${parsed.status}`);
        }
      }
      return { ok: true, httpStatus: lastStatus };
    }

    if (row.platform === 'wecom') {
      const raw = await this.httpClient(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
        timeoutMs: 12000,
      });
      const parsed = await readHttpResponse(raw);
      if (!parsed.ok || (parsed.json && Number(parsed.json.errcode || 0) !== 0)) {
        throw new Error(parsed.json?.errmsg || `企业微信群推送失败 HTTP ${parsed.status}`);
      }
      return { ok: true, httpStatus: parsed.status };
    }

    if (row.platform === 'dingtalk') {
      let url = endpoint;
      if (secret) {
        const { timestamp, sign } = computeDingtalkSign(secret);
        url = `${url}${url.includes('?') ? '&' : '?'}timestamp=${timestamp}&sign=${sign}`;
      }
      const raw = await this.httpClient(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ msgtype: 'text', text: { content: text } }),
        timeoutMs: 12000,
      });
      const parsed = await readHttpResponse(raw);
      if (!parsed.ok || (parsed.json && Number(parsed.json.errcode || 0) !== 0)) {
        throw new Error(parsed.json?.errmsg || `钉钉群推送失败 HTTP ${parsed.status}`);
      }
      return { ok: true, httpStatus: parsed.status };
    }

    if (row.platform === 'feishu') {
      const signFields = secret ? computeFeishuSign(secret) : {};
      const raw = await this.httpClient(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ ...signFields, msg_type: 'text', content: { text } }),
        timeoutMs: 12000,
      });
      const parsed = await readHttpResponse(raw);
      if (!parsed.ok || (parsed.json && Number(parsed.json.code ?? parsed.json.StatusCode ?? 0) !== 0)) {
        throw new Error(parsed.json?.msg || `飞书群推送失败 HTTP ${parsed.status}`);
      }
      return { ok: true, httpStatus: parsed.status };
    }

    throw new Error(`不支持的推送协议: ${row.platform}`);
  }

  /** 立即执行一次合规群机器人推送（带最多 3 次自动重试与持久化历史） */
  async runTaskNow(id, { itemId = '', maxRetries = 3, retryDelayMs = 150 } = {}) {
    const row = this.db.db.prepare('SELECT * FROM autopost_tasks WHERE id = ?').get(String(id || '').trim());
    if (!row) return { ok: false, status: 404, code: 'TASK_NOT_FOUND', message: '定时推送任务不存在' };

    const item = this._pickNextLibraryItem(row, itemId);
    if (!item) {
      return {
        ok: false,
        status: 400,
        code: 'NO_LIBRARY_ITEM',
        message: '资料库中暂无含有效链接的合规公开资源可供推送，请先入库或补链',
      };
    }

    const rendered = this.renderPromo({
      templateId: row.template_id,
      platform: row.platform === 'onebot_qq' ? 'qq_group' : 'qq_channel',
      items: [item],
    });

    const totalTries = Math.max(1, Math.min(3, Number(maxRetries || 3)));
    let attempts = 0;
    let lastError = '';
    let httpStatus = 0;
    let ok = false;

    for (let i = 0; i < totalTries; i++) {
      attempts += 1;
      try {
        const sent = await this._sendToBotProtocol(row, rendered.text);
        httpStatus = sent.httpStatus || 200;
        ok = true;
        lastError = '';
        break;
      } catch (err) {
        lastError = sanitizeDiagnosticMessage(err?.message || err);
        if (i + 1 < totalTries) await delay(retryDelayMs * (i + 1));
      }
    }

    const ts = nowIso();
    const nextRun = row.enabled ? new Date(Date.now() + Number(row.interval_minutes || 60) * 60 * 1000).toISOString() : null;
    this.db.db
      .prepare(
        `UPDATE autopost_tasks
         SET last_item_id = ?, last_run_at = ?, next_run_at = ?, retry_count = ?, last_status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(ok ? item.id : row.last_item_id, ts, nextRun, ok ? 0 : attempts, ok ? 'sent' : 'failed', lastError, ts, row.id);

    const logId = createId('apl');
    this.db.db
      .prepare(
        `INSERT INTO autopost_logs (id, task_id, task_name, platform, item_id, item_title, status, attempts, http_status, error, preview_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(logId, row.id, row.name, row.platform, item.id, item.title, ok ? 'sent' : 'failed', attempts, httpStatus, lastError, rendered.text.slice(0, 600), ts);

    if (this.eventBus) {
      this.eventBus.emit('topology.pulse', {
        source: 'autopost',
        type: 'autopost_sent',
        stage: 5,
        provider: item.providers?.[0] || 'hub',
        providers: item.providers || [],
        label: ok ? `群机器人推送完成 · ${row.name}` : `群机器人推送失败 · ${row.name}`,
      });
    }

    return {
      ok,
      logId,
      attempts,
      httpStatus,
      error: lastError,
      item: { id: item.id, title: item.title },
      renderedText: rendered.text,
      task: this._serializeAutoPostTask(this.db.db.prepare('SELECT * FROM autopost_tasks WHERE id = ?').get(row.id)),
      message: ok ? `已成功通过 ${row.name} 推送「${item.title}」` : `重试 ${attempts} 次仍推送失败：${lastError}`,
    };
  }

  _isWithinActiveHours(startHour, endHour, nowHour = new Date().getHours()) {
    if (startHour === endHour) return true;
    if (startHour < endHour) return nowHour >= startHour && nowHour <= endHour;
    return nowHour >= startHour || nowHour <= endHour;
  }

  async tickDueTasks() {
    const nowMs = Date.now();
    const nowHour = new Date().getHours();
    const rows = this.db.db.prepare('SELECT * FROM autopost_tasks WHERE enabled = 1').all();
    for (const row of rows) {
      if (!this._isWithinActiveHours(Number(row.active_hours_start ?? 9), Number(row.active_hours_end ?? 22), nowHour)) continue;
      const dueMs = row.next_run_at ? Date.parse(row.next_run_at) : 0;
      if (dueMs && dueMs > nowMs) continue;
      await this.runTaskNow(row.id).catch(() => {});
    }
  }

  _startSchedulerLoop() {
    this._timer = setInterval(() => {
      void this.tickDueTasks();
    }, 60 * 1000);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}
