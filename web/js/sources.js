/**
 * 禾杨云盘工坊 · 聚合搜索源管理（禾杨聚合 / PanSou JSON · 个人资源站小白向导 · Telegram 公开频道 · Pan-Relay · 自定义 REST · 本地清单）
 * 默认内置禾杨智绘官方聚合搜盘源（so.heyangai.com）开箱即用；个人资源站与会员凭据仅存本机 AES-256-GCM 加密。
 */
import { get, post, patch, del, asList } from './api.js';
import { icon } from './icons.js';
import { esc, openModal, delegate, toast, toastError, busy, badge, confirmDialog, formData, switchEl } from './ui.js';
import { fmtRel, pick } from './domain.js';
import { state } from './store.js';

export const SOURCE_TYPES = [
  {
    id: 'pansou_json',
    name: '禾杨聚合 / PanSou JSON',
    short: '禾杨聚合',
    tag: '推荐',
    tagCls: 'rec-primary plain',
    desc: '兼容禾杨智绘官方聚合站 (so.heyangai.com) 及标准 PanSou JSON 搜盘接口，免配置开箱即用',
    placeholder: 'https://so.heyangai.com',
    namePlaceholder: '例如：禾杨智绘 · 聚合搜盘 / 自建 PanSou',
    defaultPriority: 2,
    priorityHint: '推荐填 1~5（高优先级将在聚合搜盘时优先并发检索）',
  },
  {
    id: 'custom_html',
    name: '个人资源站 / 会员站（小白免写规则）',
    short: '个人资源站',
    tag: '零代码',
    tagCls: 'ok plain',
    desc: '自动识别网页编码与网盘链 · 零代码',
    placeholder: 'https://你的资源站/search?q=Python',
    namePlaceholder: '例如：我的个人资源站 / 会员课件站',
    defaultPriority: 10,
    priorityHint: '数值越小越优先参与聚合检索',
  },
  {
    id: 'telegram_channels',
    name: 'Telegram 公开频道（免 Token）',
    short: 'TG 公开频道',
    tag: '免 Token',
    tagCls: 'accent plain',
    desc: '免 Bot Token 纯 HTTP 抓取 t.me/s 公开频道消息，自动提取 12+ 网盘链与合规过滤',
    placeholder: 'https://t.me',
    namePlaceholder: '例如：Telegram 公开频道聚合',
    defaultPriority: 10,
    priorityHint: '数值越小越优先参与聚合检索',
  },
  {
    id: 'pan_relay',
    name: 'Pan-Relay 聚合',
    short: 'Pan-Relay',
    tag: 'SSE 流式',
    tagCls: 'muted plain',
    desc: '兼容 Pan-Relay /api/v1/search 与流式接口，自动网页表单回退',
    placeholder: 'http://127.0.0.1:8888',
    namePlaceholder: '例如：自建 Pan-Relay 聚合站',
    defaultPriority: 10,
    priorityHint: '数值越小越优先参与聚合检索',
  },
  {
    id: 'custom_json',
    name: '自定义 REST',
    short: '自定义 REST',
    tag: '',
    tagCls: 'muted plain',
    desc: '任意 JSON 接口，按点路径提取标题 / 链接 / 提取码',
    placeholder: 'https://你的搜索服务/api/search',
    namePlaceholder: '例如：我的内部 REST 检索接口',
    defaultPriority: 10,
    priorityHint: '数值越小越优先参与聚合检索',
  },
  {
    id: 'local_manifest',
    name: '本地清单',
    short: '本地清单',
    tag: '',
    tagCls: 'muted plain',
    desc: '检索本机 JSON 清单文件（离线资料目录）',
    placeholder: 'D:\\资料清单\\manifest.json',
    namePlaceholder: '例如：本机离线课件目录清单',
    defaultPriority: 10,
    priorityHint: '数值越小越优先参与聚合检索',
  },
];

/** 识别「禾杨智绘 · 聚合搜盘」官方推荐默认源 */
export function isOfficialHeyangSource(s) {
  if (!s || typeof s !== 'object') return false;
  if (s.isOfficialDefault === true) return true;
  const id = String(s.id || '').trim().toLowerCase();
  if (id === 'src_heyang_official_hub') return true;
  const rawUrl = String(s.baseUrl || s.config?.siteUrl || '').trim().toLowerCase();
  if (/^https?:\/\/so\.heyangai\.com(\/|:|\?|#|$)/i.test(rawUrl)) return true;
  return false;
}

/** 清洗并去重 Telegram 频道清单（支持 @xxx、https://t.me/xxx、https://t.me/s/xxx 混排） */
export function parseTelegramChannels(raw) {
  const tokens = String(raw || '').split(/[\r\n,，;；\s]+/).map((s) => s.trim()).filter(Boolean);
  const seen = new Set();
  const list = [];
  for (const tok of tokens) {
    let name = tok
      .replace(/^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\/(?:s\/)?/i, '')
      .replace(/^@+/, '')
      .replace(/[/?#].*$/, '')
      .trim();
    if (!/^[A-Za-z][A-Za-z0-9_]{3,63}$/.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(name);
  }
  return list;
}

const typeMeta = (t) => SOURCE_TYPES.find((x) => x.id === t) || { id: t, name: t, short: t };
const typeName = (t) => typeMeta(t).name;

function deriveSiteOrigin(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    return u.origin;
  } catch {
    return '';
  }
}

function statusBadge(s) {
  const st = String(s.lastStatus || 'idle');
  if (st === 'ok' || st === 'healthy') return badge('连通正常', 'ok');
  if (st === 'error' || st === 'failed') return badge('连通失败', 'danger');
  return badge('未测试', 'muted');
}

export function sourceRows(list) {
  if (!list.length) {
    return `<div class="empty">${icon('globe')}<div class="empty-title">还没有配置搜索源</div><div class="empty-desc">添加禾杨智绘聚合站（so.heyangai.com）、自建 PanSou / Pan-Relay、个人资源站 / 会员站、Telegram 公开频道、自定义 REST 接口或本地清单，工坊会并发聚合检索并自动执行商用合规过滤。</div></div>`;
  }
  const sorted = list
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const pa = Number.isFinite(Number(a.item?.priority)) ? Number(a.item.priority) : 10;
      const pb = Number.isFinite(Number(b.item?.priority)) ? Number(b.item.priority) : 10;
      if (pa !== pb) return pa - pb;
      const oa = isOfficialHeyangSource(a.item) ? 0 : 1;
      const ob = isOfficialHeyangSource(b.item) ? 0 : 1;
      if (oa !== ob) return oa - ob;
      return a.idx - b.idx;
    })
    .map((x) => x.item);
  return `<div class="list">${sorted.map((s) => {
    const chList = Array.isArray(s.channels) ? s.channels : Array.isArray(s.config?.channels) ? s.config.channels : [];
    const isHtml = s.type === 'custom_html';
    const isOfficial = isOfficialHeyangSource(s);
    const hasCookie = Boolean(s.hasCookie || s.config?.hasCookie);
    const cookieHint = String(s.cookieHint || s.config?.cookieHint || '');
    const subUrl = s.type === 'telegram_channels'
      ? `${chList.length} 个公开频道${s.proxyUrl || s.config?.proxyUrl ? ' · 已配代理' : ' · 直连'}`
      : isHtml
        ? (s.config?.searchUrlTemplate || s.config?.siteUrl || s.baseUrl || '')
        : (s.baseUrl || '');
    return `
    <div class="list-row ${isOfficial ? 'is-official-src' : ''}" data-id="${esc(s.id)}">
      <div class="file-ico ${isOfficial ? 'is-official' : ''}">${icon(s.type === 'local_manifest' ? 'doc' : s.type === 'telegram_channels' ? 'telegram' : isOfficial ? 'sparkle' : 'globe')}</div>
      <div style="min-width:0">
        <div class="row" style="gap:6px;flex-wrap:wrap">
          <span class="row-title">${esc(s.name)}</span>
          ${isOfficial ? `<span class="badge official plain" title="禾杨智绘官方默认聚合搜盘源，开箱即用；你可随时停用、编辑或删除">${icon('sparkle', 'sm')}官方推荐</span>` : ''}
          ${isHtml ? badge('个人资源站', 'accent plain') : ''}
          ${hasCookie ? `<span class="badge ok plain" title="${esc(cookieHint ? `本机 AES-256-GCM 加密凭据 (${cookieHint})` : '已保存本机加密登录态')}">${icon('shield', 'sm')}已含本机登录态</span>` : ''}
        </div>
        <div class="row-meta">
          <span class="mono ellipsis" style="max-width:280px" title="${esc(subUrl)}">${esc(subUrl)}</span>
          <span>${esc(isHtml ? '零代码网页解析' : typeName(s.type))}</span>
          <span>优先级 ${esc(s.priority ?? 10)}</span>
          ${s.hasApiKey ? `<span>${icon('key', 'sm')} 已配置密钥</span>` : ''}
          ${s.lastCheckedAt ? `<span>${esc(fmtRel(s.lastCheckedAt))}测试</span>` : ''}
        </div>
        ${s.lastMessage ? `<div class="row-meta">${esc(s.lastMessage)}</div>` : ''}
      </div>
      <div class="row-side">
        ${statusBadge(s)}
        <label class="switch inline" title="启用 / 停用"><input type="checkbox" data-act="src-toggle" data-id="${esc(s.id)}" ${s.enabled ? 'checked' : ''}/><span class="track"></span></label>
        <button type="button" class="btn xs" data-act="src-test" data-id="${esc(s.id)}">${icon('zap', 'sm')}测试连通</button>
        <button type="button" class="icon-btn sm bare" data-act="src-edit" data-id="${esc(s.id)}" title="编辑" aria-label="编辑">${icon('sliders', 'sm')}</button>
        <button type="button" class="icon-btn sm bare" data-act="src-del" data-id="${esc(s.id)}" title="删除" aria-label="删除">${icon('trash', 'sm')}</button>
      </div>
    </div>`;
  }).join('')}</div>`;
}

function sourceForm() {
  const def = SOURCE_TYPES[0];
  return `
    <form class="stack" data-form="src" autocomplete="off">
      <input type="hidden" name="editId" value="" />
      <div class="field">
        <span>选择搜索源类型</span>
        <div class="src-type-grid" data-src-type-cards role="radiogroup" aria-label="搜索源类型">
          ${SOURCE_TYPES.map((t, idx) => `
            <button type="button" class="src-type-card ${idx === 0 ? 'active is-recommended' : ''}" data-pick-src-type="${esc(t.id)}" aria-pressed="${idx === 0}">
              <div class="row between" style="gap:6px;width:100%">
                <span class="src-type-name">${esc(t.name)}</span>
                ${t.tag ? badge(t.tag, t.tagCls || 'accent plain') : ''}
              </div>
              <span class="src-type-desc">${esc(t.desc)}</span>
            </button>`).join('')}
        </div>
        <select class="select" name="type" hidden aria-hidden="true">${SOURCE_TYPES.map((t, idx) => `<option value="${t.id}" ${idx === 0 ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select>
      </div>

      <div class="grid grid-2">
        <label class="field"><span>源名称</span><input class="input" name="name" placeholder="${esc(def.namePlaceholder)}" required /></label>
        <label class="field"><span>优先级（越小越先）</span><input class="input" name="priority" type="number" min="1" max="99" value="${esc(def.defaultPriority ?? 10)}" /><span class="field-hint" data-priority-hint>${esc(def.priorityHint || '数值越小越优先参与聚合检索')}</span></label>
      </div>

      <label class="field" data-baseurl-field><span>接口地址 / 清单路径</span><input class="input mono" name="baseUrl" placeholder="${esc(def.placeholder)}" required /><span class="field-hint" data-type-desc>${esc(def.desc)}</span></label>

      <!-- 小白 2 步「个人资源站 / 会员站」接入向导（custom_html） -->
      <div class="stack html-source-box" data-html-box hidden>
        <div class="gd-quick-steps">
          <div class="gd-qstep is-active" data-html-step="1">
            <div class="gd-qstep-head">
              <span class="guide-step-no mono">01</span>
              <div style="min-width:0;flex:1">
                <div class="row-title" style="font-size:13.5px">第 1 步 · 粘贴网站搜索页网址（不用懂任何规则！）</div>
                <div class="tiny muted">无需懂 JSON、CSS 选择器或 GBK 编码：随便在该网站搜一个词，把地址栏整条复制进来点「智能生成规则」即可</div>
              </div>
            </div>
            <div class="stack mt-s" style="gap:8px">
              <label class="field">
                <span>随便搜一个词后的浏览器地址栏网址（或网站首页）</span>
                <input class="input mono" name="htmlRawUrl" placeholder="去该网站随便搜「Python」，把浏览器地址栏链接整条复制贴进来" />
              </label>
              <div class="row" style="gap:8px;align-items:flex-end;flex-wrap:wrap">
                <label class="field" style="flex:1;min-width:200px">
                  <span>你刚才搜的那个词（例如 Python，可选）</span>
                  <input class="input" name="htmlSampleKeyword" placeholder="例如：Python（留空也会自动探测搜索框）" />
                </label>
                <button type="button" class="btn primary" data-act="html-detect">${icon('wand', 'sm')}智能生成规则</button>
              </div>
              <div data-html-detect-result></div>
            </div>
          </div>

          <div class="gd-qstep" data-html-step="2">
            <div class="gd-qstep-head">
              <span class="guide-step-no mono">02</span>
              <div style="min-width:0;flex:1">
                <div class="row-title" style="font-size:13.5px">第 2 步 · 如果该站需要登录会员才看得到链接（可选 · 仅存本机加密）</div>
                <div class="tiny muted">免 F12 抄 Cookie：公开免登录站点可直接跳过本步，直接点下方「添加搜索源」</div>
              </div>
              <span data-html-cookie-badge></span>
            </div>
            <div class="notice mt-s">${icon('shield')}<div><b>隐私安全承诺：</b>凭据仅使用 <code class="mono">AES-256-GCM</code> 加密保存在您本机，绝不上传云端、绝不共享给他人，保护您的个人会员账号安全。</div></div>
            <div class="mt-s" data-site-login-slot></div>
          </div>
        </div>

        <details class="guide-box" data-html-advanced>
          <summary>${icon('sliders', 'sm')}<span>高级选项（模板微调 / 网页编码 / 详情页钻取 / 手工粘贴 Cookie）</span></summary>
          <div class="guide-box-body stack">
            <label class="field">
              <span>搜索 URL 模板（用 <code class="mono">{keyword}</code> 代表搜索词）</span>
              <input class="input mono" name="htmlTemplate" placeholder="例如：https://你的资源站/search?q={keyword}" />
            </label>
            <div class="grid grid-2">
              <label class="field">
                <span>网站首页 / 登录页网址（可选）</span>
                <input class="input mono" name="htmlSiteUrl" placeholder="例如：https://你的资源站/" />
              </label>
              <label class="field">
                <span>网页编码</span>
                <select class="select" name="htmlCharset">
                  <option value="auto" selected>自动识别 UTF-8 / GBK（推荐）</option>
                  <option value="utf-8">UTF-8</option>
                  <option value="gbk">GBK / GB2312 / GB18030（经典中文站）</option>
                </select>
              </label>
            </div>
            ${switchEl({ name: 'htmlFollowDetail', title: '自动钻取详情页提取网盘链接（默认开启）', desc: '当搜索列表页只显示标题与文章链接时，自动抓前 8 篇详情页提取网盘分享链与提取码', checked: true })}
            <label class="field">
              <span>手工粘贴 Cookie（可选 · 仅本机加密保存） <span data-html-manual-cookie-hint></span></span>
              <textarea class="textarea mono small" name="htmlManualCookie" rows="2" placeholder="通常请直接用上方一键登录免 F12；如已保存本机登录态，编辑时留空保持不变"></textarea>
            </label>
          </div>
        </details>
      </div>

      <!-- Telegram 公开频道配置区 -->
      <div class="stack tg-source-box" data-tg-box hidden>
        <div class="notice">${icon('shield')}<div><b>开源零内置任何灰产频道，请粘贴合规公开频道。</b>无需 Bot Token，直接通过公开网页流 <span class="mono">t.me/s/&lt;channel&gt;</span> 聚合提取 12+ 种网盘分享链并自动执行商用合规过滤。</div></div>
        <label class="field"><span>HTTP / HTTPS 代理地址（可选，国内环境建议填写）</span><input class="input mono" name="proxyUrl" placeholder="例如：http://127.0.0.1:7890（留空则直连）" /></label>
        <label class="field">
          <span>批量粘贴频道清单（支持 @xxx、https://t.me/xxx、https://t.me/s/xxx 换行或逗号混排）</span>
          <textarea class="textarea" name="tgChannelsText" rows="4" placeholder="@example_courseware&#10;https://t.me/s/example_ppt_share&#10;example_dev_docs"></textarea>
        </label>
        <div class="row between">
          <span class="small muted" data-tg-count>已识别 <b>0</b> 个有效去重频道</span>
          <div class="row" style="gap:6px">
            <button type="button" class="btn xs" data-act="tg-dedupe">${icon('filter', 'sm')}本地清洗去重</button>
            <button type="button" class="btn xs secondary" data-act="tg-quick-import">${icon('importIco', 'sm')}一键合并导入 TG 源</button>
          </div>
        </div>
        <div class="chips" data-tg-preview></div>
      </div>

      <label class="field" data-apikey-field><span>访问密钥（可选，加密保存）</span><input class="input mono" name="apiKey" type="password" placeholder="留空表示无需密钥 / 编辑时留空保持不变" /></label>

      <div class="stack" data-mapping hidden>
        <div class="section-label">字段映射（点路径）</div>
        <div class="grid grid-3">
          <label class="field"><span>列表路径</span><input class="input mono" name="itemsPath" placeholder="data.items" /></label>
          <label class="field"><span>标题字段</span><input class="input mono" name="titlePath" placeholder="title" /></label>
          <label class="field"><span>链接字段</span><input class="input mono" name="urlPath" placeholder="url" /></label>
          <label class="field"><span>提取码字段</span><input class="input mono" name="passcodePath" placeholder="passcode" /></label>
          <label class="field"><span>查询参数名</span><input class="input mono" name="queryParam" placeholder="q" /></label>
          <label class="field"><span>请求方式</span><select class="select" name="method"><option>GET</option><option>POST</option></select></label>
        </div>
      </div>
      <div class="row">
        <button type="submit" class="btn primary" data-submit-btn>${icon('plus', 'sm')}<span>添加搜索源</span></button>
        <button type="button" class="btn ghost sm" data-act="src-cancel-edit" hidden>取消编辑</button>
        <span class="muted small" data-form-tip>保存后可一键测试连通</span>
      </div>
    </form>`;
}

/** 打开搜索源管理模态 */
export function openSourcesModal({ onChange, editId = '' } = {}) {
  let modalClosed = false;
  let siteLoginPollTimer = null;
  let siteLoginPolling = false;
  let activeSiteLoginId = '';

  const stopSiteLoginPolling = () => {
    if (siteLoginPollTimer) { clearInterval(siteLoginPollTimer); siteLoginPollTimer = null; }
    siteLoginPolling = false;
  };

  const cancelSiteLoginSession = async (silent = true) => {
    stopSiteLoginPolling();
    const sid = activeSiteLoginId;
    activeSiteLoginId = '';
    if (!sid) return;
    try { await del(`/sources/site-login/${encodeURIComponent(sid)}`); } catch { /* 忽略清理错误 */ }
    if (!silent) toast('已取消网站辅助登录', '', 'info', 1800);
  };

  openModal({
    title: '聚合搜索源管理',
    icon: 'globe',
    wide: true,
    body: `
      <div class="notice">${icon('shield')}<div>默认预置<b>禾杨智绘 · 聚合搜盘（so.heyangai.com）</b>官方推荐源开箱即用，可随时停用、编辑或删除；工坊不内置任何第三方灰产源。所有检索结果均自动经过商用合规守门员过滤（涉黄 / 低俗 / 明确侵权内容自动拦截并计数）。</div></div>
      <div class="panel mt"><div class="panel-head"><h3>${icon('list')}已配置的搜索源</h3><div class="panel-actions"><button type="button" class="btn xs ghost" data-act="src-reload">${icon('refresh', 'sm')}刷新</button></div></div><div class="panel-body flush" data-src-list><div class="empty"><span class="spinner"></span></div></div></div>
      <div class="panel mt" data-src-form-panel><div class="panel-head"><h3 data-form-heading>${icon('plus')}添加搜索源</h3></div><div class="panel-body">${sourceForm()}</div></div>`,
    onClose: () => {
      modalClosed = true;
      cancelSiteLoginSession(true);
    },
    onMount: (m) => {
      const listEl = m.querySelector('[data-src-list]');
      const form = m.querySelector('[data-form="src"]');
      const typeSel = form.querySelector('[name=type]');
      const headingEl = form.querySelector('[data-form-heading]') || m.querySelector('[data-form-heading]');
      const submitBtn = form.querySelector('[data-submit-btn]');
      const cancelEditBtn = form.querySelector('[data-act="src-cancel-edit"]');
      const formTip = form.querySelector('[data-form-tip]');
      let sourcesCache = [];

      const tgBox = form.querySelector('[data-tg-box]');
      const tgTa = form.querySelector('[name=tgChannelsText]');
      const tgCountEl = form.querySelector('[data-tg-count]');
      const tgPreviewEl = form.querySelector('[data-tg-preview]');
      const htmlBox = form.querySelector('[data-html-box]');
      const htmlDetectResultEl = form.querySelector('[data-html-detect-result]');
      const htmlCookieBadgeEl = form.querySelector('[data-html-cookie-badge]');
      const htmlManualCookieHintEl = form.querySelector('[data-html-manual-cookie-hint]');
      const siteLoginSlotEl = form.querySelector('[data-site-login-slot]');
      const baseUrlField = form.querySelector('[data-baseurl-field]');
      const baseUrlInput = form.querySelector('[name=baseUrl]');
      const nameInput = form.querySelector('[name=name]');
      const priorityInput = form.querySelector('[name=priority]');
      const priorityHintEl = form.querySelector('[data-priority-hint]');
      const apiKeyField = form.querySelector('[data-apikey-field]');
      let priorityTouched = false;
      if (priorityInput) {
        priorityInput.addEventListener('input', () => { priorityTouched = true; });
      }

      let htmlState = {
        detected: null, // { title, charset, queryEncoding, searchUrlTemplate, siteUrl, sampleCount, needsLoginHint, message }
        savedHasCookie: false,
        savedCookieHint: '',
        siteLogin: {
          phase: 'idle', // idle | starting | waiting | extracting | captured
          sessionId: '',
          cookieHint: '',
          cookieCount: 0,
          screenshot: '',
          currentUrl: '',
          desktopIsolated: false,
          message: '',
          error: '',
        },
      };
      let zoomModalRef = null;

      const formatQueryEncLabel = (qe) => {
        const v = String(qe || '').toLowerCase();
        if (v === 'asp_escape') return 'ASP %u 检索';
        if (v === 'gbk') return 'GBK 检索';
        if (v === 'utf-8' || v === 'utf8') return 'UTF-8 检索';
        return '';
      };

      const renderHtmlDetectResult = () => {
        if (!htmlDetectResultEl) return;
        const d = htmlState.detected;
        if (!d) { htmlDetectResultEl.innerHTML = ''; return; }
        const csLabel = d.charset && d.charset !== 'auto' ? String(d.charset).toUpperCase() : '自动识别';
        const qeLabel = formatQueryEncLabel(d.queryEncoding);
        const encBadgeText = qeLabel ? `编码 ${csLabel} · ${qeLabel}` : `编码 ${csLabel}`;
        htmlDetectResultEl.innerHTML = `
          <div class="html-detect-card">
            <div class="row between" style="gap:8px;flex-wrap:wrap">
              <span class="small" style="color:var(--ok);font-weight:700">${icon('okCircle', 'sm')} 已智能识别规则${d.title ? ` · ${esc(d.title)}` : ''}</span>
              <div class="row" style="gap:6px">
                ${badge(encBadgeText, 'accent plain')}
                ${d.sampleCount !== undefined ? badge(`试拉命中 ${d.sampleCount} 条`, d.sampleCount > 0 ? 'ok plain' : 'muted plain') : ''}
                ${d.needsLoginHint ? badge('需登录可见链接 · 请看第 2 步', 'warn') : ''}
              </div>
            </div>
            ${d.searchUrlTemplate ? `<div class="mono tiny mt-s ellipsis" title="${esc(d.searchUrlTemplate)}" style="color:var(--text-2)">模板：${esc(d.searchUrlTemplate)}</div>` : ''}
            ${d.message ? `<div class="tiny muted mt-s">${esc(d.message)}</div>` : ''}
          </div>`;
      };

      const syncZoomModalLive = () => {
        if (!zoomModalRef || !zoomModalRef.el) return;
        const sl = htmlState.siteLogin;
        const img = zoomModalRef.el.querySelector('[data-zoom-img]');
        const ph = zoomModalRef.el.querySelector('[data-zoom-placeholder]');
        if (sl.screenshot && img) {
          img.src = sl.screenshot;
          img.hidden = false;
          if (ph) ph.hidden = true;
        }
        const urlInp = zoomModalRef.el.querySelector('[data-zoom-url]');
        if (urlInp && document.activeElement !== urlInp && sl.currentUrl) {
          urlInp.value = sl.currentUrl;
        }
        const stEl = zoomModalRef.el.querySelector('[data-zoom-status]');
        if (stEl) stEl.textContent = sl.message || '直接点击画面中的按钮（如「登录 / QQ登录」），页面会自动刷新';
        if (sl.phase === 'captured' && zoomModalRef.close) {
          const closeFn = zoomModalRef.close;
          zoomModalRef = null;
          closeFn();
        }
      };

      const renderSiteLoginUI = () => {
        const sl = htmlState.siteLogin;
        const hasCaptured = sl.phase === 'captured' && Boolean(sl.sessionId);
        if (htmlCookieBadgeEl) {
          if (hasCaptured) {
            htmlCookieBadgeEl.innerHTML = badge(`已捕获加密登录态${sl.cookieHint ? ` (${sl.cookieHint})` : ''}`, 'ok live');
          } else if (htmlState.savedHasCookie) {
            htmlCookieBadgeEl.innerHTML = badge(`已保存本机登录态${htmlState.savedCookieHint ? ` (${htmlState.savedCookieHint})` : ''}`, 'ok plain');
          } else {
            htmlCookieBadgeEl.innerHTML = badge('未配置（公开站可跳过）', 'muted plain');
          }
        }
        if (htmlManualCookieHintEl) {
          htmlManualCookieHintEl.innerHTML = htmlState.savedHasCookie
            ? badge(`已保存${htmlState.savedCookieHint ? ` ${htmlState.savedCookieHint}` : ''}，留空保持不变`, 'ok plain')
            : '';
        }
        if (!siteLoginSlotEl) return;
        if (!state.isLoopback) {
          siteLoginSlotEl.innerHTML = `<div class="tiny muted">当前为远程访问模式，无法在本机拉起浏览器辅助登录；如需携带个人站登录态，请展开下方「高级选项」手工粘贴 Cookie（仅加密存本机）。</div>`;
          return;
        }
        if (hasCaptured) {
          siteLoginSlotEl.innerHTML = `
            <div class="html-detect-card" data-site-login-captured>
              <div class="row between" style="gap:8px;flex-wrap:wrap">
                <span class="small" style="color:var(--ok);font-weight:700">${icon('okCircle', 'sm')} 已安全捕获加密登录态${sl.cookieCount ? `（含 ${sl.cookieCount} 项 Cookie / HttpOnly）` : ''}${sl.cookieHint ? ` · ${esc(sl.cookieHint)}` : ''}</span>
                <button type="button" class="btn xs ghost" data-act="html-site-login">${icon('refresh', 'sm')}重新登录提取</button>
              </div>
              <div class="tiny muted mt-s">明文 Cookie 全程不经过页面文本框，点击下方「${form.querySelector('[name=editId]')?.value ? '保存修改' : '添加搜索源'}」即自动 AES-256-GCM 加密落库。</div>
            </div>`;
          syncZoomModalLive();
          return;
        }
        if (sl.phase === 'starting' || sl.phase === 'waiting' || sl.phase === 'extracting') {
          const busyNow = sl.phase === 'starting' || sl.phase === 'extracting';
          const isolatedHint = sl.desktopIsolated
            ? `<div class="notice warn">${icon('info')}<div>当前后台服务处于隔离会话，可直接在下方实时画面中点击操作并扫码；双击桌面「启动禾杨云盘工坊」图标运行时将同步在桌面弹出本地 Edge 窗口。</div></div>`
            : '';
          siteLoginSlotEl.innerHTML = `
            <div class="site-login-live" data-site-login-live>
              <div class="site-login-shot-wrap">
                <div class="site-login-shot clickable" data-site-click-stage title="直接点击画面中的「登录 / QQ登录」按钮，或点右上角放大操作">
                  ${sl.screenshot
                    ? `<img src="${esc(sl.screenshot)}" alt="网站登录页实时可交互预览" data-site-click-img draggable="false" />`
                    : `<div class="site-shot-skeleton"><span class="spinner"></span><span class="tiny muted">正在拉取实时画面…</span></div>`}
                  <button type="button" class="btn xs primary site-shot-zoom-btn" data-act="html-site-zoom" title="放大交互 / 扫码">${icon('expand', 'sm')}放大交互 / 扫码</button>
                </div>
                <div class="tiny muted mt-s" style="text-align:center">直接点击画面中的「登录 / QQ登录」按钮，或点右上角放大操作</div>
              </div>
              <div class="stack" style="flex:1;min-width:220px;gap:8px">
                <div class="row" style="gap:8px">
                  <span class="spinner" aria-hidden="true" style="flex:none"></span>
                  <b class="small">${esc(sl.message || '已在桌面打开该网站登录页，请使用您的账号 / 扫码完成登录')}</b>
                </div>
                ${isolatedHint}
                <div class="tiny muted">完成登录后（看到个人主页或会员已登录状态），点击下方「我已登录，一键提取登录态」即可安全捕获 HttpOnly 登录态，全程免 F12。</div>
                ${sl.error ? `<div class="notice warn">${icon('alert')}<div>${esc(sl.error)}</div></div>` : ''}
                <div class="row" style="gap:8px;flex-wrap:wrap">
                  <button type="button" class="btn sm primary" data-act="html-site-extract" ${busyNow ? 'disabled' : ''}>${busyNow ? '<span class="spinner" style="width:12px;height:12px"></span>正在安全提取…' : `${icon('check', 'sm')}我已登录，一键提取登录态`}</button>
                  <button type="button" class="btn xs secondary" data-act="html-site-zoom" ${busyNow ? 'disabled' : ''}>${icon('expand', 'sm')}放大交互 / 扫码</button>
                  ${!sl.desktopIsolated ? `<button type="button" class="btn xs ghost" data-act="html-site-focus" ${busyNow ? 'disabled' : ''}>${icon('externalLink', 'sm')}置顶窗口</button>` : ''}
                  <button type="button" class="btn xs ghost" data-act="html-site-refresh" ${busyNow ? 'disabled' : ''}>${icon('refresh', 'sm')}刷新画面</button>
                  <button type="button" class="btn xs ghost" data-act="html-site-cancel">取消</button>
                </div>
              </div>
            </div>`;
          syncZoomModalLive();
          return;
        }
        siteLoginSlotEl.innerHTML = `
          <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
            <button type="button" class="btn primary sm" data-act="html-site-login">${icon('externalLink', 'sm')}打开网站一键登录并自动提取（免 F12）</button>
            <span class="tiny muted">支持直接点击实时画面进入「QQ 登录 / 扫码」页，完成后点提取即可</span>
          </div>
          ${sl.error ? `<div class="notice danger mt-s">${icon('alert')}<div>${esc(sl.error)}</div></div>` : ''}`;
      };

      const syncTgPreview = () => {
        const list = parseTelegramChannels(tgTa?.value || '');
        if (tgCountEl) tgCountEl.innerHTML = `已识别 <b>${list.length}</b> 个有效去重频道`;
        if (tgPreviewEl) {
          tgPreviewEl.innerHTML = list.slice(0, 24).map((ch) => `<span class="badge plain accent mono">@${esc(ch)}</span>`).join('')
            + (list.length > 24 ? `<span class="badge plain muted">+${list.length - 24} 个</span>` : '');
        }
        return list;
      };

      const syncTypeCards = () => {
        const cur = typeSel.value;
        form.querySelectorAll('[data-pick-src-type]').forEach((btn) => {
          const active = btn.dataset.pickSrcType === cur;
          btn.classList.toggle('active', active);
          btn.setAttribute('aria-pressed', String(active));
        });
      };

      const syncTypeHint = () => {
        const t = SOURCE_TYPES.find((x) => x.id === typeSel.value) || SOURCE_TYPES[0];
        const isTg = t.id === 'telegram_channels';
        const isHtml = t.id === 'custom_html';
        const isEditing = Boolean(form.querySelector('[name=editId]')?.value);
        syncTypeCards();
        baseUrlInput.placeholder = t.placeholder;
        baseUrlInput.required = !isTg && !isHtml;
        if (nameInput && t.namePlaceholder) nameInput.placeholder = t.namePlaceholder;
        if (priorityHintEl) priorityHintEl.textContent = t.priorityHint || '数值越小越优先参与聚合检索';
        if (!isEditing && !priorityTouched && priorityInput && t.defaultPriority !== undefined) {
          priorityInput.value = String(t.defaultPriority);
        }
        if (baseUrlField) baseUrlField.hidden = isTg || isHtml;
        if (tgBox) tgBox.hidden = !isTg;
        if (htmlBox) htmlBox.hidden = !isHtml;
        if (apiKeyField) apiKeyField.hidden = isTg || isHtml;
        form.querySelector('[data-type-desc]').textContent = t.desc;
        form.querySelector('[data-mapping]').hidden = t.id !== 'custom_json';
        if (isTg) syncTgPreview();
        if (isHtml) {
          renderHtmlDetectResult();
          renderSiteLoginUI();
        }
      };

      const resetHtmlState = () => {
        cancelSiteLoginSession(true);
        if (zoomModalRef && zoomModalRef.close) {
          const closeFn = zoomModalRef.close;
          zoomModalRef = null;
          closeFn();
        }
        htmlState = {
          detected: null,
          savedHasCookie: false,
          savedCookieHint: '',
          siteLogin: { phase: 'idle', sessionId: '', cookieHint: '', cookieCount: 0, screenshot: '', currentUrl: '', desktopIsolated: false, message: '', error: '' },
        };
        const fd = form.querySelector('[name=htmlFollowDetail]');
        if (fd) fd.checked = true;
        const cs = form.querySelector('[name=htmlCharset]');
        if (cs) cs.value = 'auto';
        renderHtmlDetectResult();
        renderSiteLoginUI();
      };

      const resetEdit = () => {
        form.reset();
        form.querySelector('[name=editId]').value = '';
        typeSel.value = SOURCE_TYPES[0].id;
        priorityTouched = false;
        resetHtmlState();
        headingEl.innerHTML = `${icon('plus')}添加搜索源`;
        submitBtn.innerHTML = `${icon('plus', 'sm')}<span>添加搜索源</span>`;
        cancelEditBtn.hidden = true;
        formTip.textContent = '保存后可一键测试连通';
        syncTypeHint();
      };

      const beginEdit = (id) => {
        const s = sourcesCache.find((x) => String(x.id) === String(id));
        if (!s) return;
        resetHtmlState();
        priorityTouched = true;
        form.querySelector('[name=editId]').value = String(s.id);
        form.querySelector('[name=name]').value = s.name || '';
        typeSel.value = s.type || 'pansou_json';
        baseUrlInput.value = s.baseUrl || '';
        form.querySelector('[name=apiKey]').value = '';
        form.querySelector('[name=priority]').value = String(s.priority ?? 10);
        const cfg = s.config || s.mapping || {};
        const proxyVal = s.proxyUrl || cfg.proxyUrl || '';
        const chs = Array.isArray(s.channels) ? s.channels : Array.isArray(cfg.channels) ? cfg.channels : [];
        if (form.querySelector('[name=proxyUrl]')) form.querySelector('[name=proxyUrl]').value = proxyVal;
        if (tgTa) tgTa.value = chs.map((c) => `@${String(c).replace(/^@/, '')}`).join('\n');
        if (s.type === 'custom_html') {
          const tpl = String(cfg.searchUrlTemplate || s.searchUrlTemplate || s.baseUrl || '');
          const siteUrl = String(cfg.siteUrl || s.siteUrl || deriveSiteOrigin(tpl) || '');
          const charset = String(cfg.charset || s.charset || 'auto');
          const followDetail = cfg.followDetailPages !== false;
          if (form.querySelector('[name=htmlRawUrl]')) form.querySelector('[name=htmlRawUrl]').value = tpl || siteUrl;
          if (form.querySelector('[name=htmlSampleKeyword]')) form.querySelector('[name=htmlSampleKeyword]').value = String(cfg.sampleKeyword || '');
          if (form.querySelector('[name=htmlTemplate]')) form.querySelector('[name=htmlTemplate]').value = tpl;
          if (form.querySelector('[name=htmlSiteUrl]')) form.querySelector('[name=htmlSiteUrl]').value = siteUrl;
          if (form.querySelector('[name=htmlCharset]')) form.querySelector('[name=htmlCharset]').value = charset;
          if (form.querySelector('[name=htmlFollowDetail]')) form.querySelector('[name=htmlFollowDetail]').checked = followDetail;
          if (form.querySelector('[name=htmlManualCookie]')) form.querySelector('[name=htmlManualCookie]').value = '';
          htmlState.savedHasCookie = Boolean(s.hasCookie || cfg.hasCookie);
          htmlState.savedCookieHint = String(s.cookieHint || cfg.cookieHint || '');
          if (tpl) {
            htmlState.detected = { title: s.name || '', charset, searchUrlTemplate: tpl, siteUrl, message: '已载入当前规则，如需调整可重新点击「智能生成规则」或展开高级选项' };
          }
        }
        const mp = s.mapping || {};
        for (const k of ['itemsPath', 'titlePath', 'urlPath', 'passcodePath', 'queryParam']) {
          const el = form.querySelector(`[name="${k}"]`);
          if (el) el.value = mp[k] || '';
        }
        const mEl = form.querySelector('[name=method]');
        if (mEl) mEl.value = mp.method || 'GET';
        syncTypeHint();
        headingEl.innerHTML = `${icon('sliders')}编辑搜索源 · ${esc(s.name || s.id)}`;
        submitBtn.innerHTML = `${icon('check', 'sm')}<span>保存修改</span>`;
        cancelEditBtn.hidden = false;
        formTip.textContent = s.type === 'custom_html'
          ? '修改后点击保存即可生效（本机加密登录态留空保持不变）'
          : '修改后点击保存即可生效（密钥留空保持不变）';
        m.querySelector('[data-src-form-panel]')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        form.querySelector('[name=name]')?.focus();
      };

      const load = async () => {
        try {
          const res = await get('/sources');
          sourcesCache = asList(res, 'sources');
          listEl.innerHTML = sourceRows(sourcesCache);
          if (editId) {
            const target = editId;
            editId = '';
            beginEdit(target);
          }
        } catch (err) {
          listEl.innerHTML = `<div class="empty">${icon('alert')}<div class="empty-title">读取搜索源失败</div><div class="empty-desc">${esc(err.message)}</div></div>`;
        }
      };

      const applySiteLoginStatus = (res) => {
        if (!res || modalClosed) return;
        const sess = (res.session && typeof res.session === 'object') ? res.session : res;
        const st = String(pick(sess, 'status', 'state', 'phase') || '').toLowerCase();
        const shot = String(pick(res, 'screenshot', 'dataUrl', 'qrDataUrl', 'session.screenshot', 'session.dataUrl') || '');
        const msg = String(pick(sess, 'message') || pick(res, 'message') || '');
        const hint = String(pick(sess, 'cookieHint') || pick(res, 'cookieHint') || '');
        const cnt = Number(pick(sess, 'cookieCount') || pick(res, 'cookieCount') || 0);
        const curUrl = String(pick(sess, 'currentUrl', 'pageUrl', 'url') || pick(res, 'currentUrl', 'pageUrl') || '');
        const isolated = typeof res.desktopIsolated === 'boolean'
          ? res.desktopIsolated
          : typeof sess.desktopIsolated === 'boolean'
            ? sess.desktopIsolated
            : htmlState.siteLogin.desktopIsolated;
        if (['captured', 'extracted', 'succeeded', 'success', 'completed', 'done'].includes(st) || res.hasCookie === true || sess.hasCookie === true) {
          stopSiteLoginPolling();
          htmlState.siteLogin = {
            phase: 'captured',
            sessionId: String(pick(sess, 'sessionId', 'id') || activeSiteLoginId),
            cookieHint: hint,
            cookieCount: cnt,
            screenshot: '',
            currentUrl: curUrl,
            desktopIsolated: isolated,
            message: msg || '已安全捕获加密登录态',
            error: '',
          };
          renderSiteLoginUI();
          return;
        }
        if (['failed', 'error', 'cancelled', 'canceled', 'closed', 'expired'].includes(st)) {
          stopSiteLoginPolling();
          activeSiteLoginId = '';
          htmlState.siteLogin = {
            phase: 'idle',
            sessionId: '',
            cookieHint: '',
            cookieCount: 0,
            screenshot: '',
            currentUrl: '',
            desktopIsolated: false,
            message: '',
            error: pick(sess, 'error', 'message') || '网站登录窗口已关闭或超时，请重试',
          };
          renderSiteLoginUI();
          return;
        }
        htmlState.siteLogin = {
          ...htmlState.siteLogin,
          phase: 'waiting',
          screenshot: shot || htmlState.siteLogin.screenshot,
          currentUrl: curUrl || htmlState.siteLogin.currentUrl,
          desktopIsolated: isolated,
          message: msg || htmlState.siteLogin.message,
        };
        renderSiteLoginUI();
      };

      const handleRemoteClickOnImg = async (imgEl, ev) => {
        if (!activeSiteLoginId || !imgEl) return;
        const rect = imgEl.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const xRatio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        const yRatio = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
        // 在点击位置渲染即时水波纹反馈
        const stage = imgEl.parentElement;
        if (stage) {
          const dot = document.createElement('span');
          dot.className = 'site-click-ripple';
          dot.style.left = `${(xRatio * 100).toFixed(2)}%`;
          dot.style.top = `${(yRatio * 100).toFixed(2)}%`;
          stage.appendChild(dot);
          setTimeout(() => dot.remove(), 650);
        }
        try {
          const r = await post(`/sources/site-login/${encodeURIComponent(activeSiteLoginId)}/click`, { xRatio, yRatio }, { timeout: 12000, allowFail: true });
          if (r && r.ok === false) {
            toast('点击未生效', r.message || r.error || '请稍候重试', 'warn', 2400);
            return;
          }
          setTimeout(() => pollSiteLoginOnce(true), 600);
        } catch (err) { toastError(err, '页面点击交互失败'); }
      };

      const doExtractSiteCookie = async (btn) => {
        if (!activeSiteLoginId) return;
        htmlState.siteLogin = { ...htmlState.siteLogin, phase: 'extracting', error: '' };
        renderSiteLoginUI();
        await busy(btn, async () => {
          try {
            const res = await post(`/sources/site-login/${encodeURIComponent(activeSiteLoginId)}/extract`, {}, { timeout: 20000, allowFail: true });
            if (res && res.ok === false) {
              htmlState.siteLogin = { ...htmlState.siteLogin, phase: 'waiting', error: res.message || res.error || '暂未检测到登录 Cookie，请确认已在页面完成登录后重试' };
              renderSiteLoginUI();
              toast('暂未检测到完整登录态', htmlState.siteLogin.error, 'warn', 3600);
              return;
            }
            applySiteLoginStatus({ ...res, status: 'captured', hasCookie: true });
            toast('已安全捕获加密登录态', '点击下方「添加/保存搜索源」即可加密落盘', 'ok', 3200);
          } catch (err) {
            htmlState.siteLogin = { ...htmlState.siteLogin, phase: 'waiting', error: err?.message || '提取登录态失败' };
            renderSiteLoginUI();
            toastError(err, '提取网站登录态失败');
          }
        });
      };

      const openSiteLoginZoomModal = () => {
        if (!activeSiteLoginId) return;
        const sl = htmlState.siteLogin;
        openModal({
          title: '高清交互登录与扫码窗口（点击画面操作 · 免 F12）',
          icon: 'expand',
          wide: true,
          body: `
            <div class="stack" style="gap:10px" data-zoom-root>
              <div class="input-group">
                <input class="input mono small" data-zoom-url value="${esc(sl.currentUrl || form.querySelector('[name=htmlSiteUrl]')?.value || form.querySelector('[name=htmlRawUrl]')?.value || '')}" placeholder="输入目标站内登录页网址（如 https://...）" aria-label="站内网址跳转" />
                <button type="button" class="btn sm secondary" data-z="nav">${icon('arrowRight', 'sm')}跳转页面</button>
                <button type="button" class="btn sm ghost" data-z="refresh">${icon('refresh', 'sm')}刷新画面</button>
              </div>
              <div class="site-zoom-stage" data-zoom-stage title="直接点击画面中的任意按钮（如「登录 / QQ 快捷登录」），点击后约 0.6 秒自动更新画面">
                <img data-zoom-img src="${esc(sl.screenshot || '')}" alt="网站高清实时交互画面" draggable="false" ${sl.screenshot ? '' : 'hidden'} />
                <div class="site-shot-skeleton" data-zoom-placeholder ${sl.screenshot ? 'hidden' : ''}><span class="spinner"></span><span class="small muted">正在拉取高清实时画面…</span></div>
              </div>
              <div class="tiny muted" data-zoom-status>${esc(sl.message || '直接点击画面中的按钮（如「登录 / QQ 快捷登录」秒出二维码手机直接扫码），支持下方快捷输入文本')}</div>
              <div class="input-group">
                <input class="input small" data-zoom-text placeholder="先点击上方画面中的输入框，再在此输入账号/文本并发送" aria-label="向当前页面输入框发送文本" />
                <label class="switch inline small" style="margin:0 6px"><input type="checkbox" data-zoom-enter /><span class="track"></span><span class="sw-title">附带回车</span></label>
                <button type="button" class="btn sm" data-z="type">${icon('send', 'sm')}发送文本</button>
              </div>
            </div>`,
          foot: `<button type="button" class="btn ghost" data-close>收起放大窗</button><button type="button" class="btn primary" data-z="extract">${icon('check', 'sm')}我已登录，一键提取登录态</button>`,
          onClose: () => { zoomModalRef = null; },
          onMount: (zm, closeZoom) => {
            zoomModalRef = { el: zm, close: closeZoom };
            const img = zm.querySelector('[data-zoom-img]');
            const urlInp = zm.querySelector('[data-zoom-url]');
            const txtInp = zm.querySelector('[data-zoom-text]');
            const enterCb = zm.querySelector('[data-zoom-enter]');

            img?.addEventListener('click', (ev) => handleRemoteClickOnImg(img, ev));

            const doNav = async (btn) => {
              const targetUrl = String(urlInp?.value || '').trim();
              if (!targetUrl || !activeSiteLoginId) return;
              await busy(btn, async () => {
                try {
                  const r = await post(`/sources/site-login/${encodeURIComponent(activeSiteLoginId)}/navigate`, { url: targetUrl }, { timeout: 20000, allowFail: true });
                  if (r && r.ok === false) toast('跳转失败', r.message || r.error || '', 'warn');
                  else setTimeout(() => pollSiteLoginOnce(true), 600);
                } catch (err) { toastError(err, '跳转页面失败'); }
              });
            };
            const doType = async (btn) => {
              const text = String(txtInp?.value || '');
              if (!text || !activeSiteLoginId) return;
              await busy(btn, async () => {
                try {
                  const r = await post(`/sources/site-login/${encodeURIComponent(activeSiteLoginId)}/type`, { text, pressEnter: Boolean(enterCb?.checked) }, { timeout: 12000, allowFail: true });
                  if (r && r.ok === false) toast('输入未生效', r.message || r.error || '', 'warn');
                  else {
                    if (txtInp) txtInp.value = '';
                    setTimeout(() => pollSiteLoginOnce(true), 600);
                  }
                } catch (err) { toastError(err, '发送文本失败'); }
              });
            };

            urlInp?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doNav(zm.querySelector('[data-z="nav"]')); } });
            txtInp?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doType(zm.querySelector('[data-z="type"]')); } });
            zm.addEventListener('click', (e) => {
              const zb = e.target.closest('[data-z]');
              if (!zb) return;
              const act = zb.dataset.z;
              if (act === 'nav') doNav(zb);
              else if (act === 'type') doType(zb);
              else if (act === 'refresh') busy(zb, () => pollSiteLoginOnce(true));
              else if (act === 'extract') doExtractSiteCookie(zb);
            });
            pollSiteLoginOnce(true);
          },
        });
      };

      const pollSiteLoginOnce = async (forceShot = false) => {
        if (modalClosed || !activeSiteLoginId || siteLoginPolling) return;
        siteLoginPolling = true;
        try {
          const sid = activeSiteLoginId;
          const r = await get(`/sources/site-login/${encodeURIComponent(sid)}`, undefined, { timeout: 10000, allowFail: true });
          applySiteLoginStatus(r);
          if (!modalClosed && activeSiteLoginId === sid && htmlState.siteLogin.phase === 'waiting') {
            const qr = await get(`/sources/site-login/${encodeURIComponent(sid)}/qr`, forceShot ? { refresh: '1' } : undefined, { timeout: 10000, allowFail: true });
            const shot = String(pick(qr, 'dataUrl', 'qrDataUrl', 'screenshot') || '');
            if (shot && /^data:image\//i.test(shot) && htmlState.siteLogin.phase === 'waiting') {
              htmlState.siteLogin.screenshot = shot;
              renderSiteLoginUI();
            }
          }
        } catch { /* 忽略单次轮询抖动 */ }
        finally { siteLoginPolling = false; }
      };

      load();

      form.addEventListener('click', (e) => {
        const clickImg = e.target.closest('[data-site-click-img]');
        if (clickImg) {
          handleRemoteClickOnImg(clickImg, e);
          return;
        }
        const card = e.target.closest('[data-pick-src-type]');
        if (!card) return;
        typeSel.value = card.dataset.pickSrcType;
        syncTypeHint();
      });
      typeSel.addEventListener('change', syncTypeHint);
      if (tgTa) tgTa.addEventListener('input', syncTgPreview);

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const d = formData(form);
        const eid = String(d.editId || '').trim();
        const isTg = d.type === 'telegram_channels';
        const isHtml = d.type === 'custom_html';
        const channels = isTg ? parseTelegramChannels(d.tgChannelsText) : [];
        if (isTg && !channels.length) {
          toast('请粘贴至少 1 个合规公开频道', '支持 @channel、https://t.me/channel 等格式', 'warn');
          tgTa?.focus();
          return;
        }
        let computedBaseUrl = isTg ? 'https://t.me/s' : String(d.baseUrl || '').trim();
        let htmlCfg = null;
        if (isHtml) {
          const rawUrl = String(d.htmlRawUrl || '').trim();
          const tpl = String(d.htmlTemplate || '').trim();
          const sampleKeyword = String(d.htmlSampleKeyword || '').trim();
          const siteUrl = String(d.htmlSiteUrl || '').trim() || deriveSiteOrigin(tpl || rawUrl);
          if (!rawUrl && !tpl && !siteUrl) {
            toast('请先在第 1 步粘贴网站搜索页网址', '去目标网站随便搜一个词，把浏览器地址栏链接复制进来即可', 'warn', 3200);
            form.querySelector('[name=htmlRawUrl]')?.focus();
            return;
          }
          computedBaseUrl = siteUrl || tpl || rawUrl;
          const charset = String(d.htmlCharset || 'auto').trim() || 'auto';
          const followDetailPages = Boolean(form.querySelector('[name=htmlFollowDetail]')?.checked ?? true);
          const queryEncoding = String(htmlState.detected?.queryEncoding || 'auto');
          htmlCfg = {
            searchUrlTemplate: tpl || rawUrl,
            rawSearchUrl: rawUrl,
            sampleKeyword,
            siteUrl,
            charset,
            queryEncoding,
            followDetailPages,
          };
        }
        const body = {
          name: String(d.name || '').trim() || (isHtml ? (htmlState.detected?.title || deriveSiteOrigin(computedBaseUrl).replace(/^https?:\/\//i, '') || '个人资源站') : ''),
          type: d.type,
          baseUrl: computedBaseUrl,
          priority: d.priority || 10,
        };
        if (isTg) {
          body.channels = channels;
          body.proxyUrl = (d.proxyUrl || '').trim();
          body.config = { channels, proxyUrl: body.proxyUrl };
          body.mapping = { channels, proxyUrl: body.proxyUrl };
        } else if (isHtml && htmlCfg) {
          body.searchUrlTemplate = htmlCfg.searchUrlTemplate;
          body.siteUrl = htmlCfg.siteUrl;
          body.sampleKeyword = htmlCfg.sampleKeyword;
          body.charset = htmlCfg.charset;
          body.queryEncoding = htmlCfg.queryEncoding;
          body.followDetailPages = htmlCfg.followDetailPages;
          body.config = { ...htmlCfg };
          const manualCookie = String(d.htmlManualCookie || '').trim();
          if (htmlState.siteLogin.phase === 'captured' && htmlState.siteLogin.sessionId) {
            body.siteLoginSessionId = htmlState.siteLogin.sessionId;
          } else if (manualCookie) {
            body.cookie = manualCookie;
          }
        }
        if (d.apiKey && !isHtml && !isTg) body.apiKey = d.apiKey;
        if (!eid) body.enabled = true;
        if (d.type === 'custom_json') {
          body.mapping = {};
          for (const k of ['itemsPath', 'titlePath', 'urlPath', 'passcodePath', 'queryParam', 'method']) if (d[k]) body.mapping[k] = d[k];
        }
        await busy(submitBtn, async () => {
          try {
            if (eid) {
              await patch(`/sources/${encodeURIComponent(eid)}`, body);
              toast('搜索源已更新', isTg ? `${body.name} · ${channels.length} 个频道` : body.name, 'ok');
            } else {
              await post('/sources', body);
              toast('搜索源已添加', isTg ? `${body.name} · ${channels.length} 个去重频道` : (isHtml ? `${body.name} · 零代码个人资源站已就绪` : body.name), 'ok');
            }
            activeSiteLoginId = '';
            resetEdit();
            await load();
            onChange && onChange();
          } catch (err) { toastError(err, eid ? '更新搜索源失败' : '添加搜索源失败'); }
        });
      });

      delegate(m, {
        'src-reload': load,
        'src-edit': (b) => beginEdit(b.dataset.id),
        'src-cancel-edit': resetEdit,
        'html-detect': async (b) => {
          const rawUrl = String(form.querySelector('[name=htmlRawUrl]')?.value || '').trim();
          const sampleKeyword = String(form.querySelector('[name=htmlSampleKeyword]')?.value || '').trim();
          if (!rawUrl) {
            toast('请先粘贴搜索结果页网址或网站首页', '在目标网站随便搜一个词，把地址栏整条链接贴到上方框中', 'warn', 3200);
            form.querySelector('[name=htmlRawUrl]')?.focus();
            return;
          }
          await busy(b, async () => {
            try {
              const manualCookie = String(form.querySelector('[name=htmlManualCookie]')?.value || '').trim();
              const eid = String(form.querySelector('[name=editId]')?.value || '').trim();
              const res = await post('/sources/detect-html', {
                url: rawUrl,
                sampleKeyword,
                sourceId: eid || undefined,
                siteLoginSessionId: htmlState.siteLogin.phase === 'captured' ? htmlState.siteLogin.sessionId : undefined,
                cookie: manualCookie || undefined,
              }, { timeout: 25000 });
              const detectedTpl = String(pick(res, 'searchUrlTemplate', 'template') || rawUrl);
              const detectedSite = String(pick(res, 'siteUrl', 'origin') || deriveSiteOrigin(detectedTpl || rawUrl));
              const detectedCharset = String(pick(res, 'charset', 'encoding') || 'auto').toLowerCase();
              const detectedTitle = String(pick(res, 'title', 'siteName', 'name') || '').trim();
              const sampleCount = pick(res, 'sampleCount', 'hitCount', 'count');
              if (form.querySelector('[name=htmlTemplate]')) form.querySelector('[name=htmlTemplate]').value = detectedTpl;
              if (form.querySelector('[name=htmlSiteUrl]') && detectedSite) form.querySelector('[name=htmlSiteUrl]').value = detectedSite;
              if (form.querySelector('[name=htmlCharset]') && ['auto', 'utf-8', 'gbk'].includes(detectedCharset)) {
                form.querySelector('[name=htmlCharset]').value = detectedCharset;
              }
              const nameEl = form.querySelector('[name=name]');
              if (nameEl && !nameEl.value.trim() && detectedTitle) nameEl.value = detectedTitle;
              htmlState.detected = {
                title: detectedTitle,
                charset: detectedCharset,
                queryEncoding: String(pick(res, 'queryEncoding') || ''),
                searchUrlTemplate: detectedTpl,
                siteUrl: detectedSite,
                sampleCount: sampleCount !== undefined ? Number(sampleCount) : undefined,
                needsLoginHint: Boolean(res?.needsLoginHint),
                message: pick(res, 'message') || '规则已自动生成，无需手写任何选择器',
              };
              renderHtmlDetectResult();
              toast('规则已智能生成', detectedTitle ? `${detectedTitle} · 编码 ${detectedCharset.toUpperCase()}` : '已自动生成搜索模板', 'ok', 2800);
            } catch (err) { toastError(err, '智能探测网页失败'); }
          });
        },
        'html-site-login': async (b) => {
          const rawUrl = String(form.querySelector('[name=htmlSiteUrl]')?.value || form.querySelector('[name=htmlRawUrl]')?.value || '').trim();
          const siteUrl = rawUrl || deriveSiteOrigin(form.querySelector('[name=htmlTemplate]')?.value || '');
          if (!siteUrl) {
            toast('请先在第 1 步粘贴网站网址', '填入该网站的首页或搜索页链接，工坊才知道要打开哪个登录页', 'warn', 3200);
            form.querySelector('[name=htmlRawUrl]')?.focus();
            return;
          }
          await cancelSiteLoginSession(true);
          htmlState.siteLogin = { phase: 'starting', sessionId: '', cookieHint: '', cookieCount: 0, screenshot: '', message: '正在本机启动独立安全浏览器打开该网站…', error: '' };
          renderSiteLoginUI();
          await busy(b, async () => {
            try {
              const res = await post('/sources/site-login/start', {
                siteUrl,
                name: String(form.querySelector('[name=name]')?.value || '').trim() || deriveSiteOrigin(siteUrl).replace(/^https?:\/\//i, ''),
              }, { timeout: 25000 });
              const sid = String(pick(res, 'sessionId', 'session.sessionId', 'id') || '');
              if (!sid) throw new Error(pick(res, 'message', 'error') || '未获取到登录会话 ID');
              activeSiteLoginId = sid;
              htmlState.siteLogin = {
                phase: 'waiting',
                sessionId: sid,
                cookieHint: '',
                cookieCount: 0,
                screenshot: String(pick(res, 'screenshot', 'dataUrl', 'session.screenshot') || ''),
                currentUrl: String(pick(res, 'currentUrl', 'session.currentUrl', 'siteUrl') || siteUrl),
                desktopIsolated: Boolean(res?.desktopIsolated ?? res?.session?.desktopIsolated),
                message: pick(res, 'message', 'session.message') || '已打开目标网站，可直接点击画面操作或扫码登录',
                error: '',
              };
              renderSiteLoginUI();
              stopSiteLoginPolling();
              pollSiteLoginOnce(true);
              siteLoginPollTimer = setInterval(pollSiteLoginOnce, 2000);
            } catch (err) {
              htmlState.siteLogin = { phase: 'idle', sessionId: '', cookieHint: '', cookieCount: 0, screenshot: '', currentUrl: '', desktopIsolated: false, message: '', error: err?.message || '启动网站登录窗口失败' };
              renderSiteLoginUI();
              toastError(err, '启动网站一键登录失败');
            }
          });
        },
        'html-site-extract': (b) => doExtractSiteCookie(b),
        'html-site-zoom': () => openSiteLoginZoomModal(),
        'html-site-focus': async (b) => {
          if (!activeSiteLoginId) return;
          await busy(b, async () => {
            try {
              const r = await post(`/sources/site-login/${encodeURIComponent(activeSiteLoginId)}/focus`, {}, { timeout: 10000, allowFail: true });
              toast(r?.ok === false ? '未找到桌面窗口' : '已置顶登录窗口', r?.message || '', r?.ok === false ? 'warn' : 'ok', 2000);
            } catch (err) { toastError(err, '置顶窗口失败'); }
          });
        },
        'html-site-refresh': async () => {
          await pollSiteLoginOnce(true);
          toast('已刷新网站登录画面与状态', '', 'info', 1400);
        },
        'html-site-cancel': async () => {
          await cancelSiteLoginSession(false);
          htmlState.siteLogin = { phase: 'idle', sessionId: '', cookieHint: '', cookieCount: 0, screenshot: '', message: '', error: '' };
          renderSiteLoginUI();
        },
        'tg-dedupe': () => {
          const finalList = parseTelegramChannels(tgTa?.value || '');
          if (tgTa) tgTa.value = finalList.map((c) => `@${c}`).join('\n');
          syncTgPreview();
          toast('频道清单清洗完成', `共保留 ${finalList.length} 个去重有效公开频道`, 'ok', 2200);
        },
        'tg-quick-import': async (b) => {
          const raw = tgTa?.value || '';
          const localList = parseTelegramChannels(raw);
          if (!localList.length) {
            toast('请先粘贴至少 1 个公开频道', '示例：@channel_name 或 https://t.me/s/channel_name', 'warn');
            tgTa?.focus();
            return;
          }
          await busy(b, async () => {
            try {
              const eid = String(form.querySelector('[name=editId]')?.value || '').trim();
              const r = await post('/sources/telegram/import-channels', {
                sourceId: eid || undefined,
                name: (form.querySelector('[name=name]')?.value || '').trim() || 'Telegram 公开频道聚合',
                text: raw,
                proxyUrl: (form.querySelector('[name=proxyUrl]')?.value || '').trim(),
                mode: 'merge',
              }, { timeout: 15000 });
              const total = Number(r?.totalChannels ?? localList.length);
              toast(r?.created ? '已创建 Telegram 公开频道源' : '已合并导入频道清单', `共收录 ${total} 个去重公开频道`, 'ok', 3200);
              resetEdit();
              await load();
              onChange && onChange();
            } catch (err) { toastError(err, '导入 Telegram 频道失败'); }
          });
        },
        'src-test': (b) => busy(b, async () => {
          try {
            const r = await post(`/sources/${encodeURIComponent(b.dataset.id)}/test`, {}, { allowFail: true });
            if (r && r.ok === false) toast('连通失败', r.error || r.message || '', 'error');
            else toast('连通正常', `样本 ${r?.sampleCount ?? 0} 条 · ${r?.latencyMs ?? '—'} ms`, 'ok');
          } catch (err) { toastError(err, '连通测试失败'); }
          await load();
        }),
        'src-del': async (b) => {
          if (!(await confirmDialog({ title: '删除搜索源', message: '删除后将不再从该源检索，确定删除吗？', okText: '删除', danger: true }))) return;
          try {
            if (form.querySelector('[name=editId]').value === b.dataset.id) resetEdit();
            await del(`/sources/${encodeURIComponent(b.dataset.id)}`);
            toast('已删除搜索源', '', 'ok');
            await load();
            onChange && onChange();
          } catch (err) { toastError(err); }
        },
      });
      m.addEventListener('change', async (e) => {
        const t = e.target.closest('[data-act="src-toggle"]');
        if (!t) return;
        try { await patch(`/sources/${encodeURIComponent(t.dataset.id)}`, { enabled: t.checked }); onChange && onChange(); } catch (err) { t.checked = !t.checked; toastError(err); }
      });
    },
  });
}
