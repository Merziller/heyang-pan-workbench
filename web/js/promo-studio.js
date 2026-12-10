/**
 * 禾杨云盘工坊 · 7 大平台高定排版模板工坊 & 合规群机器人定时推送面板
 * 对接：
 *   - GET/POST /api/promo/templates, PUT/DELETE /api/promo/templates/:id, POST /api/promo/render
 *   - GET/POST /api/autopost/tasks, PUT/DELETE /api/autopost/tasks/:id, POST /api/autopost/tasks/:id/run-now, GET /api/autopost/logs
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { get, post, put, del, asList } from './api.js';
import { icon } from './icons.js';
import { esc, openModal, toast, toastError, busy, copyText, badge, switchEl, confirmDialog, debounce, empty, formData } from './ui.js';
import { CATEGORIES, panInfo, linkStatus, pick, fmtRel } from './domain.js';

const DEFAULT_BLOCKS = [
  { id: 'title', label: '资源标题', enabled: true },
  { id: 'summary', label: '亮点简介', enabled: true },
  { id: 'catalog', label: '资源目录 / 品类', enabled: true },
  { id: 'links', label: '多网盘链接区块', enabled: true },
  { id: 'passcode_tip', label: '独立提取码行', enabled: true },
  { id: 'hashtags', label: '#话题标签#', enabled: true },
  { id: 'footer', label: '工作室引流尾注', enabled: true },
];

const FALLBACK_TEMPLATES = [
  { id: 'tpl_builtin_xiaohongshu', platform: 'xiaohongshu', name: '小红书 · 合规口令引导（零裸链防限流）', isBuiltin: true, linkStyle: 'xhs_safe_guide', hashtags: ['#宝藏资料', '#效率神器', '#自我提升'], footerText: '小红书正文禁发网盘裸链：已整理无广纯净版，看置顶评论区或搜对应口令自取，先收藏防走丢。', blocks: DEFAULT_BLOCKS },
  { id: 'tpl_builtin_douyin', platform: 'douyin', name: '抖音 · 中文口令自动跳转', isBuiltin: true, linkStyle: 'douyin_clipboard_token', hashtags: ['#抖音干货', '#效率工具', '#宝藏资源'], footerText: '复制上方完整中文口令后直接打开夸克或迅雷 App，系统将自动弹窗跳转转存（建议先转存防失效）。', blocks: DEFAULT_BLOCKS },
  { id: 'tpl_builtin_xianyu', platform: 'xianyu', name: '闲鱼 · 0.01元两人小刀合规版', isBuiltin: true, linkStyle: 'xianyu_micro_knife', hashtags: ['#学习资料', '#效率工具包'], footerText: '拍下系统自动发网盘提取通道（支持 0.01 元两人小刀拼团福利）；全程闲鱼站内交付，严禁站外导流。', blocks: DEFAULT_BLOCKS },
  { id: 'tpl_builtin_bilibili', platform: 'bilibili', name: 'B站 · 蓝字短域 / CC字幕合规引导', isBuiltin: true, linkStyle: 'bili_safe_guide', hashtags: ['#教程资料', '#配套源码'], footerText: 'B站正文直发网盘裸链易被吞评折叠：请看视频右上角 CC 字幕口令，或置顶评论区蓝字通道领取，三连防迷路。', blocks: DEFAULT_BLOCKS },
  { id: 'tpl_builtin_qq_group', platform: 'qq_group', name: 'QQ 群 · 清爽直达', isBuiltin: true, linkStyle: 'bullet', hashtags: ['#效率资料', '#学习合集'], footerText: '—— 禾杨云盘工坊整理 · 链接失效请群内反馈秒补链', blocks: DEFAULT_BLOCKS },
  { id: 'tpl_builtin_wechat', platform: 'wechat', name: '微信朋友圈 · 亲和推荐', isBuiltin: true, linkStyle: 'compact', hashtags: ['#干货分享', '#高效学习'], footerText: '多网盘已做好镜像容灾，需要的朋友直接保存，随时取用。', blocks: DEFAULT_BLOCKS },
  { id: 'tpl_builtin_zhihu', platform: 'zhihu', name: '知乎 · 结构化专栏', isBuiltin: true, linkStyle: 'markdown', hashtags: ['#知识库', '#工具推荐'], footerText: '以上资料均经过合规整理与多盘容灾，建议收藏后按需自取。', blocks: DEFAULT_BLOCKS },
  { id: 'tpl_builtin_tieba', platform: 'tieba', name: '百度贴吧 · 顶楼合集', isBuiltin: true, linkStyle: 'numbered', hashtags: ['#资源分享', '#干货整理'], footerText: '整理不易，需要其他网盘镜像可在评论区留言补链。', blocks: DEFAULT_BLOCKS },
  { id: 'tpl_builtin_weibo', platform: 'weibo', name: '微博 · 话题短推', isBuiltin: true, linkStyle: 'compact', hashtags: ['#学习资料#', '#办公效率#', '#干货分享#'], footerText: '转存不迷路，建议先保存到自己网盘防失效。', blocks: DEFAULT_BLOCKS },
];

const BOT_CHANNELS = [
  { id: 'onebot_qq', name: 'OneBot v11 / NapCat QQ 群机器人', urlLabel: 'OneBot HTTP 根地址（自动拼接 /send_group_msg）', urlPlaceholder: 'http://127.0.0.1:3000', needGroup: true, secretLabel: 'Access Token（可选）' },
  { id: 'wecom', name: '企业微信群机器人', urlLabel: '企业微信 Webhook URL', urlPlaceholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...', needGroup: false, secretLabel: '附加密钥（可选）' },
  { id: 'dingtalk', name: '钉钉群机器人', urlLabel: '钉钉 Webhook URL', urlPlaceholder: 'https://oapi.dingtalk.com/robot/send?access_token=...', needGroup: false, secretLabel: '加签 Secret（SEC...，可选）' },
  { id: 'feishu', name: '飞书群机器人', urlLabel: '飞书 Webhook URL', urlPlaceholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...', needGroup: false, secretLabel: '签名校验 Secret（可选）' },
];

function normBlocks(raw) {
  if (!Array.isArray(raw) || !raw.length) return DEFAULT_BLOCKS.map((b) => ({ ...b }));
  return raw.map((b) => {
    if (typeof b === 'string') {
      const id = b === 'passcode' ? 'passcode_tip' : b;
      const def = DEFAULT_BLOCKS.find((d) => d.id === id) || { id, label: id, enabled: true };
      return { ...def, enabled: true };
    }
    const rawId = String(b.id || b.key || b.type || '');
    const id = rawId === 'passcode' ? 'passcode_tip' : rawId;
    const def = DEFAULT_BLOCKS.find((d) => d.id === id);
    return {
      id: id || 'block',
      label: b.label || b.name || (def ? def.label : id),
      enabled: b.enabled !== false,
    };
  });
}

function normTemplate(t) {
  const id = String(pick(t, 'id', 'platform', 'key') || '');
  const fb = FALLBACK_TEMPLATES.find((x) => x.id === id || x.platform === t?.platform);
  const rawTags = pick(t, 'hashtags', 'tags');
  const hashtags = Array.isArray(rawTags)
    ? rawTags.map((x) => String(x).trim()).filter(Boolean)
    : typeof rawTags === 'string'
      ? rawTags.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean)
      : (fb ? fb.hashtags : []);
  return {
    id,
    platform: String(pick(t, 'platform', 'channel', 'id') || id),
    name: String(pick(t, 'name', 'title', 'label') || fb?.name || id),
    builtin: Boolean(t?.isBuiltin ?? t?.builtin ?? fb?.isBuiltin),
    hashtags,
    footerText: String(pick(t, 'footerText', 'footer', 'signature', 'suffix') ?? fb?.footerText ?? ''),
    linkStyle: String(pick(t, 'linkStyle') || 'list'),
    blocks: normBlocks(pick(t, 'blocks', 'sections', 'layout')),
  };
}

/** 离线本地爆款文案兜底渲染 */
function renderLocalFallback(items, tpl) {
  const lines = [];
  const enabledBlocks = tpl.blocks.filter((b) => b.enabled);
  const hasPassBlock = enabledBlocks.some((x) => x.id === 'passcode_tip' || x.id === 'passcode');
  const openers = {
    xiaohongshu: '熬夜整理完毕！这份高口碑合集终于配齐多网盘无广纯净版（防限流不放裸链）：',
    douyin: '【抖音粉丝专属】复制下方中文口令打开夸克/迅雷 App 即可自动弹窗保存：',
    xianyu: '【0.01元两人小刀福利】全套无广整理版自动发货（仅站内沟通交付）：',
    wechat: '最近不少人私信找这份整理版，我把广告垃圾清干净并做好了多盘备份，直接自取：',
    qq_group: '【群内福利上新】已清洗原站广告并完成多网盘容灾备份，大家按需转存：',
    zhihu: '做了一轮系统化梳理，已剔除冗余引流文件并铺设多网盘镜像，方便长期查阅：',
    bilibili: '视频同款完整资料已整理打包放好（见视频 CC 字幕口令或置顶区引导），记得三连防迷路：',
    tieba: '【顶楼长期维护合集】全套目录清晰无垃圾广告，失效可回帖随时补链：',
    weibo: '高能干货合集整理好了，多网盘备用通道已就位，建议先转存到自己盘里：',
  };
  if (openers[tpl.platform]) {
    lines.push(openers[tpl.platform], '');
  }
  const zeroRawLinkPlatforms = new Set(['xiaohongshu', 'bilibili', 'douyin', 'xianyu']);
  for (const it of items) {
    const alive = (it.links || []).filter((l) => linkStatus(l.status).cls !== 'danger' && l.provider !== 'google');
    for (const blk of enabledBlocks) {
      if (blk.id === 'title') lines.push(`【${it.title}】`);
      else if (blk.id === 'summary') lines.push(it.note || '核心亮点：已清洗引流垃圾文件 · 目录结构清晰完整 · 多网盘备份防失效');
      else if (blk.id === 'catalog') lines.push(`分类：${it.category || '精选资料'}${it.aliases?.length ? ` · 关键词：${it.aliases.join(' / ')}` : ''}`);
      else if (blk.id === 'links') {
        if (zeroRawLinkPlatforms.has(tpl.platform)) {
          const pans = [...new Set(alive.map((l) => panInfo(l.provider).short))].join(' / ') || '夸克 / 百度 / 迅雷';
          if (tpl.platform === 'douyin') {
            const tokens = alive.filter((l) => l.clipboardToken).map((l) => `${panInfo(l.provider).short}口令：${l.clipboardToken}`);
            lines.push(tokens.length ? tokens.join('\n') : `支持网盘：${pans}（复制口令打开对应网盘 App 自动跳转）`);
          } else if (tpl.platform === 'xianyu') {
            lines.push(`发货方式：闲鱼站内拍下 0.01 元两人小刀自动发 ${pans} 提取通道`);
            lines.push('【免责声明】本商品仅提供公开免费学习工具/模板的收集整理检索服务，不售卖任何受版权保护的影视剧或盗版课程。');
          } else if (tpl.platform === 'bilibili') {
            lines.push(`领取方式：已同步 ${pans}，请开启视频右上角【CC字幕】查看专属口令，或见置顶评论区短域引导`);
          } else {
            lines.push(`领取方式：已同步 ${pans}，正文不放外链防吞，请看置顶评论区口令或主页置顶指引自取`);
          }
        } else if (alive.length) {
          lines.push('多网盘领取通道：');
          for (const l of alive) {
            lines.push(`- ${panInfo(l.provider).name}：${l.url}${!hasPassBlock && l.passcode ? `（提取码：${l.passcode}）` : ''}`);
          }
        }
      } else if (blk.id === 'passcode_tip' || blk.id === 'passcode') {
        const pwds = alive.filter((l) => l.passcode).map((l) => `${panInfo(l.provider).short}提取码：${l.passcode}`);
        if (pwds.length) lines.push(pwds.join(' ｜ '));
      }
    }
    lines.push('');
  }
  if (enabledBlocks.some((b) => b.id === 'hashtags') && tpl.hashtags.length) {
    lines.push(tpl.hashtags.map((h) => (h.startsWith('#') ? h : `#${h}`)).join(' '));
  }
  if (enabledBlocks.some((b) => b.id === 'footer') && tpl.footerText) {
    lines.push(tpl.footerText);
  }
  return lines.join('\n').trim();
}

/* =====================================================================
   7 大平台高定排版模板工坊模态
   ===================================================================== */
export function openPromoStudioModal(items, ctx) {
  const safeItems = Array.isArray(items) && items.length ? items : [];
  let templates = FALLBACK_TEMPLATES.map(normTemplate);
  let activeId = templates[0].id;
  let draft = structuredClone(templates[0]);

  openModal({
    title: `9 大平台合规排版模板工坊 · ${safeItems.length} 份资料`,
    icon: 'wand',
    wide: true,
    body: '<div data-promo-studio><div class="empty"><span class="spinner"></span></div></div>',
    foot: `
      <button type="button" class="btn ghost" data-ps="download">${icon('download', 'sm')}导出 .txt</button>
      <span class="spacer"></span>
      <button type="button" class="btn ghost" data-close>关闭</button>
      <button type="button" class="btn primary" data-ps="copy">${icon('copy', 'sm')}一键复制排版文案</button>`,
    onMount: (m) => {
      const host = m.querySelector('[data-promo-studio]');
      const copyBtn = m.querySelector('[data-ps="copy"]');

      const renderPreviewText = async () => {
        const ta = host.querySelector('[data-ps-preview]');
        const countEl = host.querySelector('[data-ps-chars]');
        const warnBox = host.querySelector('[data-ps-compliance]');
        if (!ta) return;
        let text = '';
        let blockedMsg = '';
        let warningMsg = '';
        try {
          const r = await post('/promo/render', {
            templateId: activeId,
            platform: draft.platform,
            itemIds: safeItems.map((x) => x.id),
            customTemplate: {
              id: draft.id,
              name: draft.name,
              platform: draft.platform,
              blocks: draft.blocks,
              hashtags: draft.hashtags,
              footerText: draft.footerText,
              linkStyle: draft.linkStyle || 'list',
            },
          }, { timeout: 15000, allowFail: true, raw: true }).catch((err) => err?.payload || null);
          if (r && r.ok === false) {
            blockedMsg = r.message || '当前内容触发平台合规风控硬拦截，禁止生成发布文案';
          } else if (r) {
            text = typeof r === 'string' ? r : pick(r, 'text', 'content', 'rendered', 'copy') || '';
            warningMsg = String(r.complianceWarning || '');
          }
        } catch { text = ''; }
        if (blockedMsg) {
          ta.value = `【合规风控硬拦截】\n${blockedMsg}`;
          if (copyBtn) copyBtn.disabled = true;
          if (warnBox) {
            warnBox.hidden = false;
            warnBox.className = 'notice danger';
            warnBox.innerHTML = `${icon('shieldOff')}<div><b>平台风控硬拦截：</b>${esc(blockedMsg)}</div>`;
          }
          if (countEl) countEl.textContent = '已拦截';
          return;
        }
        if (copyBtn) copyBtn.disabled = false;
        if (!text) text = renderLocalFallback(safeItems, draft);
        ta.value = text;
        if (warnBox) {
          if (warningMsg) {
            warnBox.hidden = false;
            warnBox.className = 'notice warn';
            warnBox.innerHTML = `${icon('alert')}<div><b>平台合规提醒：</b>${esc(warningMsg)}</div>`;
          } else {
            warnBox.hidden = true;
            warnBox.innerHTML = '';
          }
        }
        if (countEl) countEl.textContent = `${text.length} 字`;
      };
      const debouncedPreview = debounce(renderPreviewText, 180);

      const renderStudio = () => {
        const curTpl = templates.find((x) => x.id === activeId) || templates[0];
        host.innerHTML = `
          <div class="chips promo-platform-bar" role="tablist" aria-label="选择发布平台模板">
            ${templates.map((t) => `<button type="button" class="chip" role="tab" data-ps-tpl="${esc(t.id)}" aria-pressed="${t.id === activeId}">${icon(t.builtin ? 'template' : 'sparkle')}${esc(t.name)}</button>`).join('')}
          </div>

          <div class="promo-studio-grid mt">
            <div class="stack" style="gap:10px">
              <div class="panel">
                <div class="panel-head"><h3>${icon('layers')}内容块开关与排序</h3><span class="panel-sub">自由组合排版顺序</span></div>
                <div class="panel-body tight stack" style="gap:6px" data-ps-blocks>
                  ${draft.blocks.map((b, idx) => `
                    <div class="promo-block-row ${b.enabled ? '' : 'off'}">
                      <label class="switch inline small" style="flex:1"><input type="checkbox" data-ps-blk-toggle="${idx}" ${b.enabled ? 'checked' : ''}/><span class="track"></span><span class="sw-title">${esc(b.label)}</span></label>
                      <button type="button" class="icon-btn sm bare" data-ps-move="${idx}" data-dir="-1" ${idx === 0 ? 'disabled' : ''} title="上移" aria-label="上移">${icon('arrowUp', 'sm')}</button>
                      <button type="button" class="icon-btn sm bare" data-ps-move="${idx}" data-dir="1" ${idx === draft.blocks.length - 1 ? 'disabled' : ''} title="下移" aria-label="下移">${icon('arrowDown', 'sm')}</button>
                    </div>`).join('')}
                </div>
              </div>

              <div class="panel">
                <div class="panel-head"><h3>${icon('tag')}话题标签与模板保存</h3></div>
                <div class="panel-body stack">
                  <label class="field"><span>#话题标签#（空格或逗号分隔）</span><input class="input" name="psHashtags" value="${esc(draft.hashtags.join(' '))}" placeholder="#学习资料 #办公效率" /></label>
                  <label class="field"><span>工作室引流尾注</span><input class="input" name="psFooter" value="${esc(draft.footerText)}" placeholder="链接失效请留言补链" /></label>
                  <label class="field"><span>自定义模板名</span>
                    <div class="input-group">
                      <input class="input" name="psTplName" value="${esc(draft.name)}" placeholder="保存为我的专属模板" />
                      <button type="button" class="btn sm secondary" data-ps="save-tpl">${icon('check', 'sm')}保存模板</button>
                    </div>
                  </label>
                  ${!curTpl.builtin ? `<div><button type="button" class="btn xs danger" data-ps="del-tpl">${icon('trash', 'sm')}删除此自定义模板</button></div>` : ''}
                </div>
              </div>
            </div>

            <div class="panel promo-preview-panel">
              <div class="panel-head">
                <h3>${icon('eye')}实时排版预览</h3>
                <span class="panel-sub mono" data-ps-chars>—</span>
                <div class="panel-actions">
                  <button type="button" class="btn xs ghost" data-ps="refresh">${icon('refresh', 'sm')}重新渲染</button>
                </div>
              </div>
              <div class="panel-body" style="flex:1;display:flex;flex-direction:column;gap:8px">
                <div data-ps-compliance hidden></div>
                <textarea class="textarea promo-preview-ta" rows="16" data-ps-preview spellcheck="false"></textarea>
                <div class="tiny muted">已自动剔除失效链接与冷备私有链；小红书/B站/抖音/闲鱼默认采用零裸链合规引流排版。</div>
              </div>
            </div>
          </div>`;

        host.querySelector('input[name=psHashtags]')?.addEventListener('input', (e) => {
          draft.hashtags = e.target.value.split(/[\s,，]+/).map((x) => x.trim()).filter(Boolean);
          debouncedPreview();
        });
        host.querySelector('input[name=psFooter]')?.addEventListener('input', (e) => {
          draft.footerText = e.target.value;
          debouncedPreview();
        });
        host.querySelector('input[name=psTplName]')?.addEventListener('input', (e) => {
          draft.name = e.target.value;
        });
        renderPreviewText();
      };

      const loadTemplates = async () => {
        try {
          const res = await get('/promo/templates', undefined, { timeout: 10000 });
          const list = asList(res, 'templates', 'items').map(normTemplate);
          if (list.length) {
            templates = list;
            if (!templates.some((x) => x.id === activeId)) activeId = templates[0].id;
            draft = structuredClone(templates.find((x) => x.id === activeId) || templates[0]);
          }
        } catch { /* 离线沿用内置 7 套模板 */ }
        renderStudio();
      };

      host.addEventListener('change', (e) => {
        const idxAttr = e.target.getAttribute('data-ps-blk-toggle');
        if (idxAttr !== null) {
          const i = Number(idxAttr);
          if (draft.blocks[i]) {
            draft.blocks[i].enabled = e.target.checked;
            e.target.closest('.promo-block-row')?.classList.toggle('off', !e.target.checked);
            renderPreviewText();
          }
        }
      });

      m.addEventListener('click', async (e) => {
        const tplBtn = e.target.closest('[data-ps-tpl]');
        if (tplBtn) {
          activeId = tplBtn.dataset.psTpl;
          const hit = templates.find((x) => x.id === activeId);
          if (hit) draft = structuredClone(hit);
          renderStudio();
          return;
        }
        const moveBtn = e.target.closest('[data-ps-move]');
        if (moveBtn) {
          const i = Number(moveBtn.dataset.psMove);
          const dir = Number(moveBtn.dataset.dir);
          const j = i + dir;
          if (j >= 0 && j < draft.blocks.length) {
            const tmp = draft.blocks[i];
            draft.blocks[i] = draft.blocks[j];
            draft.blocks[j] = tmp;
            renderStudio();
          }
          return;
        }
        const actBtn = e.target.closest('[data-ps]');
        if (!actBtn) return;
        const act = actBtn.dataset.ps;
        if (act === 'refresh') {
          renderPreviewText();
        } else if (act === 'copy') {
          const text = host.querySelector('[data-ps-preview]')?.value || '';
          const ok = await copyText(text);
          toast(ok ? '高定排版文案已复制' : '复制失败，请手动复制', `${draft.name} · ${text.length} 字`, ok ? 'ok' : 'warn');
        } else if (act === 'download') {
          const text = host.querySelector('[data-ps-preview]')?.value || '';
          const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = `禾杨云盘工坊-${draft.platform || 'promo'}-${new Date().toISOString().slice(0, 10)}.txt`;
          document.body.appendChild(a);
          a.click();
          setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 400);
          toast('已导出推广文案文件', a.download, 'ok');
        } else if (act === 'save-tpl') {
          const name = (host.querySelector('input[name=psTplName]')?.value || '').trim() || `${draft.name}（自定义）`;
          const cur = templates.find((x) => x.id === activeId);
          await busy(actBtn, async () => {
            try {
              const payload = {
                name,
                platform: draft.platform,
                blocks: draft.blocks,
                hashtags: draft.hashtags,
                footerText: draft.footerText,
                linkStyle: draft.linkStyle || 'list',
              };
              let saved;
              if (cur && !cur.builtin) {
                saved = await put(`/promo/templates/${encodeURIComponent(cur.id)}`, payload);
              } else {
                saved = await post('/promo/templates', payload);
              }
              const tplObj = normTemplate((saved && (saved.template || saved)) || payload);
              if (tplObj.id) activeId = tplObj.id;
              toast('自定义排版模板已保存', name, 'ok');
              await loadTemplates();
            } catch (err) { toastError(err, '保存模板失败'); }
          });
        } else if (act === 'del-tpl') {
          const cur = templates.find((x) => x.id === activeId);
          if (!cur || cur.builtin) return;
          if (!(await confirmDialog({ title: '删除自定义模板', message: `确定删除「${cur.name}」吗？`, okText: '删除', danger: true }))) return;
          await busy(actBtn, async () => {
            try {
              await del(`/promo/templates/${encodeURIComponent(cur.id)}`);
              activeId = templates[0].id;
              toast('已删除自定义模板', cur.name, 'ok');
              await loadTemplates();
            } catch (err) { toastError(err, '删除失败'); }
          });
        }
      });

      loadTemplates();
    },
  });
}

/* =====================================================================
   Tab 3 子标签：合规群机器人定时推送面板
   ===================================================================== */
export function mountAutopostPane(el) {
  let tasks = [];
  let logs = [];
  let templates = FALLBACK_TEMPLATES.map(normTemplate);

  const channelLabel = (ch) => (BOT_CHANNELS.find((x) => x.id === ch) || { name: ch || '群机器人' }).name;
  const fmtHour = (h, fb) => {
    const n = Number(h);
    if (!Number.isFinite(n)) return `${String(fb).padStart(2, '0')}:00`;
    return `${String(Math.max(0, Math.min(23, Math.trunc(n)))).padStart(2, '0')}:00`;
  };
  const parseHour = (val, fb) => {
    const s = String(val ?? '').trim();
    const m = /^(\d{1,2})/.exec(s);
    if (!m) return fb;
    return Math.max(0, Math.min(23, Number(m[1])));
  };

  const render = () => {
    el.innerHTML = `
      <div class="notice">${icon('shield')}<div><b>合规群机器人定时推送边界声明：</b>仅支持官方 Webhook / 标准协议群机器人（OneBot v11 / NapCat QQ 群机器人、企业微信群、钉钉群、飞书群），严禁模拟脚本刷小红书 / 知乎 / 贴吧；所有推送仅读取公开合规资料库，绝不触碰本机私密隔离舱。</div></div>

      <div class="panel mt">
        <div class="panel-head">
          <h3>${icon('clock')}定时推送任务队列</h3>
          <span class="panel-sub">共 ${tasks.length} 个任务 · 启用 ${tasks.filter((t) => t.enabled !== false).length} 个</span>
          <div class="panel-actions">
            <button type="button" class="btn sm" data-ap="reload">${icon('refresh', 'sm')}刷新</button>
            <button type="button" class="btn sm primary" data-ap="add">${icon('plus', 'sm')}新建定时推送</button>
          </div>
        </div>
        <div class="panel-body flush">
          ${tasks.length ? `<div class="list">${tasks.map((t) => `
            <div class="list-row" data-apid="${esc(t.id)}">
              <div class="file-ico">${icon('send')}</div>
              <div style="min-width:0">
                <div class="row nowrap" style="gap:8px">
                  <span class="row-title">${esc(t.name || '未命名推送任务')}</span>
                  ${t.enabled !== false ? badge('调度中', 'ok live') : badge('已暂停', 'muted')}
                  ${t.lastStatus === 'failed' ? badge(`上次失败${t.retryCount ? ` · 重试 ${t.retryCount}` : ''}`, 'danger plain') : ''}
                </div>
                <div class="row-meta">
                  <span>${esc(t.platformName || channelLabel(t.platform || t.channel))}</span>
                  ${t.targetId ? `<span class="mono">群 ${esc(t.targetId)}</span>` : ''}
                  ${t.endpointHint ? `<span class="mono">${esc(t.endpointHint)}</span>` : ''}
                  <span>模板 ${esc(templates.find((x) => x.id === t.templateId)?.name || t.templateId || 'QQ 群')}</span>
                  <span class="mono">每 ${esc(t.intervalMinutes ?? 60)} 分钟</span>
                  <span class="mono">${esc(fmtHour(t.activeHoursStart, 9))}~${esc(fmtHour(t.activeHoursEnd, 22))}</span>
                  ${t.lastRunAt ? `<span>最近 ${esc(fmtRel(t.lastRunAt))}</span>` : ''}
                </div>
                ${t.lastError ? `<div class="tiny mt-s" style="color:var(--danger)">${esc(t.lastError)}</div>` : ''}
              </div>
              <div class="row-side">
                <label class="switch inline" title="启用 / 暂停"><input type="checkbox" data-ap-toggle="${esc(t.id)}" ${t.enabled !== false ? 'checked' : ''}/><span class="track"></span></label>
                <button type="button" class="btn xs secondary" data-ap="run-now" data-id="${esc(t.id)}">${icon('zap', 'sm')}立即发一条测试</button>
                <button type="button" class="icon-btn sm bare" data-ap="edit" data-id="${esc(t.id)}" title="编辑" aria-label="编辑">${icon('sliders', 'sm')}</button>
                <button type="button" class="icon-btn sm bare" data-ap="del" data-id="${esc(t.id)}" title="删除" aria-label="删除">${icon('trash', 'sm')}</button>
              </div>
            </div>`).join('')}</div>`
            : empty({
                ic: 'send',
                title: '还没有群机器人定时推送任务',
                desc: '创建一个 OneBot QQ 群 / 企微 / 钉钉 / 飞书群定时推送任务，自动按排版模板向社群分发资料库合规资源。',
                action: `<button type="button" class="btn primary" data-ap="add">${icon('plus', 'sm')}创建第一个定时推送</button>`,
              })}
        </div>
      </div>

      <div class="panel mt">
        <div class="panel-head"><h3>${icon('list')}最近发送记录与重试状态</h3><span class="panel-sub">最新 ${logs.length} 条</span></div>
        <div class="panel-body flush">
          ${logs.length ? `<div class="tbl-wrap" style="max-height:300px"><table class="tbl">
            <thead><tr><th>时间</th><th>任务 / 渠道</th><th>推送资料</th><th>状态 / 重试</th><th>回执信息</th></tr></thead>
            <tbody>${logs.map((l) => {
              const ok = l.status === 'sent' || (l.ok !== false && l.status !== 'failed');
              return `<tr>
              <td class="small muted mono" style="white-space:nowrap">${esc(fmtRel(pick(l, 'createdAt', 'sentAt', 'timestamp')))}</td>
              <td class="small">${esc(l.taskName || channelLabel(l.platform || l.channel))}</td>
              <td class="small ellipsis" style="max-width:220px">${esc(pick(l, 'itemTitle', 'title') || '测试推送')}</td>
              <td>${ok ? badge('已送达', 'ok') : badge(`失败${l.attempts > 1 ? ` · 重试 ${l.attempts} 次` : ''}`, 'danger')}</td>
              <td class="tiny muted ellipsis" style="max-width:260px" title="${esc(pick(l, 'error', 'message') || '')}">${esc(pick(l, 'error', 'message') || (ok ? 'OK' : '发送失败'))}</td>
            </tr>`;
            }).join('')}</tbody></table></div>`
            : '<div class="empty"><div class="empty-desc">暂无发送记录，点击任务旁的「立即发一条测试」即可实时检验推送链路。</div></div>'}
        </div>
      </div>`;
  };

  const openTaskModal = (existing = null) => {
    const editing = Boolean(existing);
    const chInit = existing?.platform || existing?.channel || 'wecom';
    const startInit = existing?.activeHoursStart ?? 9;
    const endInit = existing?.activeHoursEnd ?? 22;
    openModal({
      title: editing ? `编辑定时推送 · ${existing.name}` : '新建合规群机器人定时推送',
      icon: 'send',
      wide: true,
      body: `<form class="stack" data-ap-form autocomplete="off">
        <div class="grid grid-2">
          <label class="field"><span>任务名称</span><input class="input" name="name" value="${esc(existing?.name || '')}" placeholder="例如：学习资料 QQ 群每日精选" required /></label>
          <label class="field"><span>合规群机器人协议</span>
            <select class="select" name="platform">${BOT_CHANNELS.map((c) => `<option value="${c.id}" ${c.id === chInit ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
          </label>
        </div>
        <label class="field">
          <span data-ap-url-lbl>机器人接口 / Webhook 地址 ${existing?.hasEndpoint ? `<span class="badge plain ok">已加密保存 ${esc(existing.endpointHint || '')}</span>` : ''}</span>
          <input class="input mono" name="endpoint" value="" placeholder="${existing?.hasEndpoint ? '已加密保存，留空保持不变；输入新地址可替换' : 'https://...'}" ${editing && existing?.hasEndpoint ? '' : 'required'} />
        </label>
        <div class="grid grid-2">
          <label class="field" data-ap-group-field ${chInit === 'onebot_qq' ? '' : 'hidden'}><span>QQ 群号（OneBot 必填，多群逗号分隔）</span><input class="input mono" name="targetId" value="${esc(existing?.targetId || '')}" placeholder="例如：123456789" /></label>
          <label class="field"><span data-ap-secret-lbl>密钥 / 加签 Secret（可选，加密保存）</span><input class="input mono" name="secret" type="password" placeholder="${existing?.hasSecret ? '留空保持已保存密钥不变' : '留空表示不启用签名'}" /></label>
        </div>
        <div class="grid grid-2">
          <label class="field"><span>排版模板</span>
            <select class="select" name="templateId">${templates.map((t) => `<option value="${esc(t.id)}" ${t.id === existing?.templateId ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
          </label>
          <label class="field"><span>资料品类筛选</span>
            <select class="select" name="categoryFilter">${CATEGORIES.map((c) => `<option value="${c.id}" ${c.id === (existing?.categoryFilter || 'all') ? 'selected' : ''}>${esc(c.id === 'all' ? '全部合规品类' : c.name)}</option>`).join('')}</select>
          </label>
        </div>
        <div class="grid grid-3">
          <label class="field"><span>推送间隔（分钟）</span><input class="input" type="number" name="intervalMinutes" min="5" max="1440" value="${esc(existing?.intervalMinutes ?? 60)}" /></label>
          <label class="field"><span>活跃时段起（0~23 时）</span><input class="input mono" type="number" name="activeHoursStart" min="0" max="23" value="${esc(startInit)}" /></label>
          <label class="field"><span>活跃时段止（0~23 时）</span><input class="input mono" type="number" name="activeHoursEnd" min="0" max="23" value="${esc(endInit)}" /></label>
        </div>
      </form>`,
      foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-ap-save>${icon('check', 'sm')}${editing ? '保存修改' : '创建并启用'}</button>`,
      onMount: (m, close) => {
        const form = m.querySelector('[data-ap-form]');
        const chSel = form.querySelector('[name=platform]');
        const syncChannelUI = () => {
          const meta = BOT_CHANNELS.find((c) => c.id === chSel.value) || BOT_CHANNELS[0];
          const urlLbl = form.querySelector('[data-ap-url-lbl]');
          urlLbl.innerHTML = `${esc(meta.urlLabel)} ${existing?.hasEndpoint ? `<span class="badge plain ok">已加密保存 ${esc(existing.endpointHint || '')}</span>` : ''}`;
          form.querySelector('[name=endpoint]').placeholder = existing?.hasEndpoint ? '已加密保存，留空保持不变；输入新地址可替换' : meta.urlPlaceholder;
          form.querySelector('[data-ap-group-field]').hidden = !meta.needGroup;
          form.querySelector('[data-ap-secret-lbl]').textContent = meta.secretLabel;
        };
        chSel.addEventListener('change', syncChannelUI);
        syncChannelUI();
        m.querySelector('[data-ap-save]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
          const d = formData(form);
          const ep = String(d.endpoint || '').trim();
          if (!d.name?.trim() || (!editing && !ep)) { toast('请填写任务名称和接口地址', '', 'warn'); return; }
          if (d.platform === 'onebot_qq' && !String(d.targetId || '').trim()) {
            toast('请填写 OneBot QQ 群号', '', 'warn');
            return;
          }
          const body = {
            name: d.name.trim(),
            platform: d.platform,
            targetId: String(d.targetId || '').trim(),
            templateId: d.templateId,
            categoryFilter: d.categoryFilter || 'all',
            intervalMinutes: Number(d.intervalMinutes || 60),
            activeHoursStart: parseHour(d.activeHoursStart, 9),
            activeHoursEnd: parseHour(d.activeHoursEnd, 22),
            enabled: existing ? existing.enabled !== false : true,
          };
          if (ep) body.endpoint = ep;
          if (d.secret) body.secret = d.secret;
          try {
            if (editing) await put(`/autopost/tasks/${encodeURIComponent(existing.id)}`, body);
            else await post('/autopost/tasks', body);
            toast(editing ? '推送任务已更新' : '推送任务已创建', body.name, 'ok');
            close();
            load();
          } catch (err) { toastError(err, '保存定时推送任务失败'); }
        }));
      },
    });
  };

  const load = async () => {
    try {
      const [tRes, lRes, tplRes] = await Promise.all([
        get('/autopost/tasks', undefined, { timeout: 10000 }).catch(() => ({})),
        get('/autopost/logs', { limit: 30 }, { timeout: 10000 }).catch(() => ({})),
        get('/promo/templates', undefined, { timeout: 10000 }).catch(() => ({})),
      ]);
      tasks = asList(tRes, 'tasks', 'items');
      logs = asList(lRes, 'logs', 'items');
      const tplList = asList(tplRes, 'templates', 'items').map(normTemplate);
      if (tplList.length) templates = tplList;
    } catch { /* 离线兜底 */ }
    render();
  };

  const onClick = async (e) => {
    const b = e.target.closest('[data-ap]');
    if (!b) return;
    const act = b.dataset.ap;
    if (act === 'reload') busy(b, load);
    else if (act === 'add') openTaskModal(null);
    else if (act === 'edit') {
      const t = tasks.find((x) => String(x.id) === String(b.dataset.id));
      if (t) openTaskModal(t);
    } else if (act === 'del') {
      const t = tasks.find((x) => String(x.id) === String(b.dataset.id));
      if (!t || !(await confirmDialog({ title: '删除定时推送任务', message: `确定删除「${t.name}」吗？`, okText: '删除', danger: true }))) return;
      try { await del(`/autopost/tasks/${encodeURIComponent(t.id)}`); toast('已删除推送任务', t.name, 'ok'); load(); } catch (err) { toastError(err); }
    } else if (act === 'run-now') {
      await busy(b, async () => {
        try {
          const r = await post(`/autopost/tasks/${encodeURIComponent(b.dataset.id)}/run-now`, {}, { timeout: 30000, allowFail: true });
          if (r && r.ok === false) toast('测试推送未送达', pick(r, 'message', 'error') || '请检查群机器人地址或密钥', 'warn', 4200);
          else toast('测试推送已发送', pick(r, 'message') || '请在目标群查看效果', 'ok', 3600);
          load();
        } catch (err) { toastError(err, '测试推送失败'); }
      });
    }
  };

  const onChange = async (e) => {
    const tg = e.target.closest('[data-ap-toggle]');
    if (!tg) return;
    const id = tg.dataset.apToggle;
    try {
      await put(`/autopost/tasks/${encodeURIComponent(id)}`, { enabled: tg.checked });
      toast(tg.checked ? '定时推送已启用' : '定时推送已暂停', '', 'ok', 1600);
      load();
    } catch (err) { tg.checked = !tg.checked; toastError(err); }
  };

  el.addEventListener('click', onClick);
  el.addEventListener('change', onChange);
  load();

  return {
    reload: load,
    destroy() {
      el.removeEventListener('click', onClick);
      el.removeEventListener('change', onChange);
    },
  };
}
