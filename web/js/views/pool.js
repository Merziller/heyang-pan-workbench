/**
 * 工作舱 04 · 网盘号池 & 多账号矩阵
 */
import { get, post, patch, del, asList, browserLoginApi } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, empty, openModal, confirmDialog, badge, switchEl, formData, copyText } from '../ui.js';
import { PANS, panId, panInfo, fmtBytes, fmtRel, pick, pct, isAccountOnline, isAccountLowSpace } from '../domain.js';

const CAP_NAME = {
  direct_upload: '本地直传',
  relay_transfer: '转存换链',
  share_link: '分享链',
  quota_check: '容量探测',
  cold_backup: '大空间冷备',
  link_check_only: '免登录测活',
};
const GROUP = {
  domestic_core: { name: '纯 HTTP 直传 + 转存', cls: 'accent', icon: 'zap' },
  cold_backup: { name: '大空间冷备', cls: 'ok', icon: 'snow' },
  extended_probe: { name: '免登录测活', cls: 'muted', icon: 'activity' },
};

/** 支持本机辅助扫码一键登录的主力网盘 */
const BROWSER_LOGIN_PROVIDERS = new Set(['quark', 'baidu', 'uc', 'xunlei', 'aliyun', 'caiyun']);

/** 离线 / 兜底分网盘取凭据指引（在线优先消费 GET /api/pool/login-guides） */
const FALLBACK_LOGIN_GUIDES = {
  quark: {
    provider: 'quark',
    name: '夸克网盘',
    loginUrl: 'https://pan.quark.cn/',
    credentialLabel: '网页版 Cookie',
    requiredFields: ['Cookie（含登录态）'],
    supportsBrowserLogin: true,
    steps: [
      '点击下方按钮打开夸克网盘网页版并使用手机 App 扫码登录。',
      '登录进入文件列表后，按 F12 打开开发者工具并切换到 Console（控制台）面板。',
      '粘贴下方提取命令回车，浏览器会自动把 Cookie 复制到剪贴板，再粘贴到上方文本框即可。',
    ],
    consoleCommand: 'copy(document.cookie)',
    hint: '粘贴夸克网盘网页版 Cookie',
  },
  baidu: {
    provider: 'baidu',
    name: '百度网盘',
    loginUrl: 'https://pan.baidu.com/',
    credentialLabel: '网页版 Cookie（含 BDUSS / STOKEN）',
    requiredFields: ['BDUSS', 'STOKEN'],
    supportsBrowserLogin: true,
    steps: [
      '打开百度网盘网页版并扫码或账号密码登录，确认已进入「全部文件」页。',
      '按 F12 打开开发者工具 → Network（网络），刷新页面后点选任意 pan.baidu.com 请求。',
      '在 Request Headers 中复制完整 Cookie（需包含 BDUSS 与 STOKEN），或直接使用上方「本机扫码一键登录」自动读取。',
    ],
    consoleCommand: 'copy(document.cookie)',
    hint: '粘贴百度网盘完整 Cookie（需包含 BDUSS 与 STOKEN；推荐使用方式一扫码自动读取 HttpOnly Cookie）',
  },
  uc: {
    provider: 'uc',
    name: 'UC 网盘',
    loginUrl: 'https://drive.uc.cn/',
    credentialLabel: '网页版 Cookie',
    requiredFields: ['Cookie（含登录态）'],
    supportsBrowserLogin: true,
    steps: [
      '打开 UC 网盘网页版并使用手机扫码完成登录。',
      '进入网盘主界面后，按 F12 打开开发者工具切换到 Console（控制台）。',
      '执行下方命令一键复制 Cookie，并粘贴到上方凭据输入框保存。',
    ],
    consoleCommand: 'copy(document.cookie)',
    hint: '粘贴 UC 网盘网页版 Cookie',
  },
  xunlei: {
    provider: 'xunlei',
    name: '迅雷云盘',
    loginUrl: 'https://pan.xunlei.com/',
    credentialLabel: 'Cookie / refresh_token',
    requiredFields: ['refresh_token 或登录态 Cookie'],
    supportsBrowserLogin: true,
    steps: [
      '打开迅雷云盘网页版并完成手机扫码登录。',
      '按 F12 打开开发者工具 → Console（控制台）。',
      '执行下方命令提取登录凭据并复制到剪贴板，粘贴到上方凭据输入框即可。',
    ],
    consoleCommand: 'copy(document.cookie)',
    hint: '粘贴迅雷 refresh_token 或完整登录态 Cookie',
  },
  aliyun: {
    provider: 'aliyun',
    name: '阿里云盘',
    loginUrl: 'https://www.alipan.com/',
    credentialLabel: 'refresh_token',
    requiredFields: ['refresh_token'],
    supportsBrowserLogin: true,
    steps: [
      '打开阿里云盘网页版并扫码登录进入首页。',
      '按 F12 打开开发者工具 → Console（控制台）。',
      '执行下方一键命令直接复制 refresh_token（若浏览器限制粘贴，先输入 allow pasting 回车），粘贴至上方输入框。',
    ],
    consoleCommand: "copy(JSON.parse(localStorage.getItem('token') || '{}').refresh_token || '')",
    hint: '粘贴阿里云盘 refresh_token',
  },
  caiyun: {
    provider: 'caiyun',
    name: '移动云盘',
    loginUrl: 'https://yun.139.com/',
    credentialLabel: 'Authorization 令牌 / Cookie',
    requiredFields: ['Authorization', 'Cookie'],
    supportsBrowserLogin: true,
    steps: [
      '打开中国移动云盘网页版并登录进入文件列表。',
      '按 F12 打开开发者工具，在 Network 请求头中找到 Authorization 或在 Console 执行下方命令。',
      '复制令牌或 Cookie 并粘贴至上方输入框（推荐使用方式一扫码自动提取）。',
    ],
    consoleCommand: 'copy(document.cookie)',
    hint: '粘贴移动云盘 Authorization 令牌或完整 Cookie',
  },
  google_drive: {
    provider: 'google_drive',
    name: 'Google Drive',
    loginUrl: 'https://console.cloud.google.com/apis/credentials?hl=zh-CN',
    credentialLabel: 'Google 官方 OAuth 2.0 / Service Account / rclone',
    requiredFields: ['Client ID & Client Secret（或 Service Account JSON / rclone remote）'],
    supportsBrowserLogin: false,
    steps: [
      '方式一（推荐 · 免装 rclone）：在 Google Cloud Console 创建 OAuth 桌面应用凭据或导入 credentials.json，点击「打开 Google 官方安全授权页」即可一键授权直连官方 Drive API v3。',
      '也可在方式一内展开直接粘贴 Google Cloud Service Account JSON（JWT RS256 零依赖直连）。',
      '方式二（可选兼容）：如本机已安装配置好 rclone，可直接切换至 rclone 兼容模式填写 remote 名称（如 gdrive:）。',
    ],
    consoleCommand: 'rclone config',
    hint: '填写 rclone remote 名称（如 gdrive:）或粘贴 Google Service Account JSON',
  },
};

function safeExternalUrl(raw) {
  const u = String(raw || '').trim();
  return /^https?:\/\//i.test(u) ? u : '';
}

function normalizeGuide(raw, providerId) {
  const fb = FALLBACK_LOGIN_GUIDES[providerId] || {
    provider: providerId,
    name: panInfo(providerId).name,
    loginUrl: '',
    credentialLabel: '登录凭据',
    requiredFields: [],
    supportsBrowserLogin: BROWSER_LOGIN_PROVIDERS.has(providerId),
    steps: ['登录对应网盘网页版后，打开浏览器开发者工具复制凭据并粘贴至上方文本框。'],
    consoleCommand: 'copy(document.cookie)',
    hint: '粘贴该网盘的登录凭据',
  };
  if (!raw || typeof raw !== 'object') return fb;
  const rawSteps = Array.isArray(raw.steps)
    ? raw.steps
    : Array.isArray(raw.manualSteps)
      ? raw.manualSteps
      : Array.isArray(raw.instructions)
        ? raw.instructions
        : fb.steps;
  const steps = rawSteps.map((s) => {
    if (typeof s === 'string') return { title: '', detail: s };
    const title = String(pick(s, 'title') || '').trim();
    const detail = String(pick(s, 'detail', 'text', 'desc', 'description') || '').trim();
    if (!title && !detail) return null;
    if (title && detail && detail.startsWith(`${title}：`)) return { title, detail: detail.slice(title.length + 1).trim() };
    return { title, detail: detail || title };
  }).filter(Boolean);
  const rawFields = Array.isArray(raw.requiredFields)
    ? raw.requiredFields
    : Array.isArray(raw.fields)
      ? raw.fields
      : Array.isArray(raw.cookieKeys)
        ? raw.cookieKeys
        : Array.isArray(raw.credentialFields)
          ? raw.credentialFields
          : fb.requiredFields;
  return {
    provider: providerId,
    name: pick(raw, 'name', 'title', 'label') || fb.name,
    loginUrl: safeExternalUrl(pick(raw, 'loginUrl', 'url', 'officialUrl', 'webUrl')) || fb.loginUrl,
    credentialLabel: pick(raw, 'credentialLabel', 'credentialField', 'authLabel', 'fieldLabel') || fb.credentialLabel,
    requiredFields: rawFields.map((x) => (typeof x === 'string' ? x : pick(x, 'key', 'name', 'label') || '')).filter(Boolean),
    supportsBrowserLogin: raw.supportsBrowserLogin !== undefined ? Boolean(raw.supportsBrowserLogin) : fb.supportsBrowserLogin,
    browserLoginLabel: pick(raw, 'browserLoginLabel') || '',
    steps: steps.length ? steps : fb.steps.map((t) => ({ title: '', detail: t })),
    consoleCommand: pick(raw, 'consoleScript', 'consoleCommand', 'copyScript', 'copyCommand', 'script', 'command') || fb.consoleCommand,
    hint: pick(raw, 'hint', 'placeholder', 'credentialHint', 'summary', 'note') || fb.hint,
    note: pick(raw, 'tips', 'note', 'warning') || '',
  };
}

let cachedGuidesMap = null;
let cachedBrowserMeta = { available: undefined, name: '' };
async function fetchLoginGuidesMap() {
  if (cachedGuidesMap) return cachedGuidesMap;
  try {
    const res = await get('/pool/login-guides', undefined, { timeout: 10000 });
    if (res && typeof res === 'object') {
      if (res.browserLoginAvailable !== undefined) cachedBrowserMeta.available = Boolean(res.browserLoginAvailable);
      else if (res.browser && res.browser.available !== undefined) cachedBrowserMeta.available = Boolean(res.browser.available);
      if (res.browser && res.browser.name) cachedBrowserMeta.name = String(res.browser.name);
    }
    const map = {};
    const list = asList(res, 'guides', 'providers');
    if (list.length) {
      for (const item of list) {
        const key = String(pick(item, 'provider', 'id', 'key') || '');
        if (key) map[key] = item;
      }
    } else if (res && typeof res === 'object') {
      const obj = (res.guidesByProvider && typeof res.guidesByProvider === 'object')
        ? res.guidesByProvider
        : (res.guides && typeof res.guides === 'object' && !Array.isArray(res.guides))
          ? res.guides
          : res;
      for (const [k, v] of Object.entries(obj)) {
        if (v && typeof v === 'object') map[k] = v;
      }
    }
    if (Object.keys(map).length) cachedGuidesMap = map;
    return map;
  } catch {
    return {};
  }
}

export default {
  id: 'pool',
  no: '04',
  icon: 'pool',
  short: '号池节点',
  long: '多账号',
  title: '网盘号池 · 多账号矩阵',
  mount(el, ctx) {
    const { state } = ctx;
    let overview = state.poolOverview;
    let highlightedAccId = '';
    let highlightClearTimer = null;

    el.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">${icon('pool', 'sm')}Bay 04 · Pool &amp; Accounts</div>
          <h1 class="view-title">网盘号池 · 多账号矩阵</h1>
          <p class="view-desc">8+1+扩展网盘全景状态矩阵，多账号平滑加权轮询、本机双保险扫码登录与容量熔断保护。</p>
        </div>
        <div class="view-actions">
          <button type="button" class="btn ghost" data-act="go-settings" title="前往独立的系统设置中心（引擎、部署、推送、品牌件、通知与备份）">${icon('sliders', 'sm')}系统设置</button>
          <button type="button" class="btn ghost" data-act="monetize" title="免费开通右豹官方多网盘拉新推广资质">${icon('coins', 'sm')}开通拉新资质</button>
          <button class="btn" data-act="probe-all">${icon('activity', 'sm')}一键探活</button>
          <button class="btn" data-act="cleanup">${icon('broom', 'sm')}清理临时转存区</button>
          <button class="btn primary" data-act="add-account">${icon('plus', 'sm')}添加账号</button>
        </div>
      </div>
      <div data-totals></div>
      <div class="section-label">${icon('grid', 'sm')}网盘全景状态矩阵</div>
      <div data-matrix></div>
      <div class="panel mt" id="pool-accounts-section">
        <div class="panel-head"><h3>${icon('key')}多账号池</h3><span class="panel-sub">凭据经 AES-256-GCM 加密保存，界面永远脱敏显示</span></div>
        <div class="panel-body flush" data-accounts></div>
      </div>`;

    const $ = (s) => el.querySelector(s);

    /* ---------- 号池总览 ---------- */
    function providers() {
      const list = asList(overview, 'providers');
      if (list.length) return list;
      return PANS.map((p) => ({ id: p.api || p.id, name: p.name, group: p.kind === 'relay' ? 'domestic_core' : p.kind === 'cold' ? 'cold_backup' : 'extended_probe', capabilities: [], accountCount: 0, activeCount: 0 }));
    }
    function accounts() { return asList(overview, 'accounts'); }

    function renderTotals() {
      const t = (overview && overview.totals) || {};
      const accs = accounts();
      const total = Number(t.quotaTotalBytes ?? accs.reduce((s, a) => s + Number(a.quotaTotalBytes || 0), 0));
      const used = Number(t.quotaUsedBytes ?? accs.reduce((s, a) => s + Number(a.quotaUsedBytes || 0), 0));
      const onlineCount = accs.length ? accs.filter(isAccountOnline).length : Number(t.onlineAccounts ?? t.activeAccounts ?? 0);
      const lowSpaceCount = accs.filter((a) => isAccountOnline(a) && isAccountLowSpace(a)).length;
      const circuitCount = accs.length
        ? accs.filter((a) => a.circuitOpen && !isAccountLowSpace(a)).length
        : Number(t.circuitOpenAccounts || 0);
      $('[data-totals]').innerHTML = `<div class="stat-strip">
        <div class="stat"><div class="stat-k">${icon('key', 'sm')}账号总数</div><div class="stat-v">${t.accountCount ?? accs.length}</div><div class="stat-foot">在线 ${onlineCount}${lowSpaceCount ? ` · 含 ${lowSpaceCount} 空间偏低` : ''}</div></div>
        <div class="stat"><div class="stat-k">${icon('zap', 'sm')}异常熔断</div><div class="stat-v" style="color:${circuitCount > 0 ? 'var(--warn)' : 'inherit'}">${circuitCount}</div><div class="stat-foot">401/429 或凭据异常自动切换</div></div>
        <div class="stat"><div class="stat-k">${icon('drive', 'sm')}号池总容量</div><div class="stat-v">${total ? fmtBytes(total) : '—'}</div><div class="stat-foot">已用 ${total ? fmtBytes(used) : '—'}</div></div>
        <div class="stat"><div class="stat-k">${icon('drive', 'sm')}剩余空间</div><div class="stat-v">${total ? fmtBytes(Math.max(0, total - used)) : '—'}</div><div class="stat-foot">${total ? `${(100 - pct(used, total)).toFixed(1)}% 可用` : '探活后显示'}</div></div>
      </div>`;
    }

    function renderMatrix() {
      const list = providers();
      const accs = accounts();
      $('[data-matrix]').innerHTML = `<div class="card-wall" style="grid-template-columns:repeat(auto-fill,minmax(250px,1fr))">${list.map((pv) => {
        const info = panInfo(pv.id);
        const g = GROUP[pv.group] || GROUP.extended_probe;
        const total = Number(pv.quotaTotalBytes || 0);
        const used = Number(pv.quotaUsedBytes || 0);
        const usage = pct(used, total);
        const caps = Array.isArray(pv.capabilities) ? pv.capabilities : [];
        const env = pv.environment;
        const probe = pv.group === 'extended_probe' || caps.includes('link_check_only');
        const pvAccs = accs.filter((a) => panId(a.provider) === panId(pv.id));
        const onlineAccs = pvAccs.filter(isAccountOnline);
        const onlineCnt = pvAccs.length ? onlineAccs.length : Number(pv.onlineCount ?? pv.activeCount ?? 0);
        const allOnlineLowSpace = onlineCnt > 0 && (onlineAccs.length ? onlineAccs.every(isAccountLowSpace) : Boolean(pv.lowSpace));
        const onlineFreeBytes = onlineAccs.reduce((s, a) => s + Math.max(0, Number(a.quotaFreeBytes || 0)), 0) || Math.max(0, total - used);
        const lowSpaceTag = allOnlineLowSpace ? badge(onlineFreeBytes > 0 ? `余 ${fmtBytes(onlineFreeBytes)}` : '空间偏低', 'warn plain') : '';
        const liquidCls = pv.group === 'cold_backup' ? 'cold' : (usage > 92 || allOnlineLowSpace) ? 'warn' : usage > 80 ? 'warn' : '';
        return `<article class="res-card matrix-card" style="--pan-c:${info.color}">
          <div class="rc-top">
            <span class="pan-dot-lg" style="--pan-c:${info.color}">${esc(info.mark)}</span>
            <div style="min-width:0;flex:1">
              <div class="rc-title" style="-webkit-line-clamp:1">${esc(pv.name || info.name)}</div>
              <div class="row-meta">${badge(g.name, `${g.cls} plain`)}</div>
            </div>
            <div class="acc-status-dual">${probe ? badge('免登录', 'muted') : onlineCnt > 0 ? `${badge('在线', 'ok')}${lowSpaceTag}` : pv.accountCount > 0 ? badge('不可用', 'warn') : badge('未接入', 'muted')}</div>
          </div>
          ${probe ? `<div class="muted small">${esc(pv.summary || '免登录链接识别、存活测活与资料库统一归集')}</div>` : `
          <div>
            <div class="row between small"><span class="muted">容量</span><span class="mono">${total ? `${fmtBytes(used)} / ${fmtBytes(total)}` : '待探活'}</span></div>
            <div class="liquid ${liquidCls} mt-s"><i style="--v:${total ? usage : 0}%"></i></div>
          </div>
          <div class="row small muted" style="gap:14px"><span>账号 <b class="mono" style="color:var(--text)">${onlineCnt}</b>/${pv.accountCount ?? pvAccs.length}</span>${allOnlineLowSpace ? `<span style="color:var(--warn)">空间偏低 · 适合小资料</span>` : ''}${!allOnlineLowSpace && pv.circuitOpenCount ? `<span style="color:var(--warn)">熔断 ${pv.circuitOpenCount}</span>` : ''}</div>`}
          ${pv.group === 'cold_backup' ? `<div class="small ${onlineCnt > 0 || pick(env, 'available', 'oauthAvailable', 'ok') ? '' : 'muted'}">${icon(onlineCnt > 0 ? 'okCircle' : 'cloud', 'sm')} ${esc(onlineCnt > 0 ? 'Google Drive 冷备通道在线 · 官方 OAuth 极简授权' : '大空间冷备 · 支持一键官方 OAuth 极简授权')}</div>` : ''}
          <div class="rc-pans">${caps.map((c) => `<span class="badge plain ${c === 'cold_backup' ? 'ok' : c === 'link_check_only' ? 'muted' : 'accent'}">${esc(CAP_NAME[c] || c)}</span>`).join('')}</div>
        </article>`;
      }).join('')}</div>`;
    }

    function accountStatus(a) {
      if (!a.enabled) return badge('已停用', 'muted');
      if (!a.hasCredential) return badge('未配置凭据', 'muted');
      const st = String(a.status || '').toLowerCase();
      if (['error', 'auth_expired', 'invalid', 'failed'].includes(st)) return badge('凭据失效', 'danger');
      if (a.circuitOpen && !isAccountLowSpace(a)) return badge('熔断中', 'warn');
      if (isAccountOnline(a)) {
        const low = isAccountLowSpace(a);
        const lowLabel = Number(a.quotaFreeBytes || 0) > 0 ? `余 ${fmtBytes(a.quotaFreeBytes)}` : '空间偏低';
        return low
          ? `<span class="acc-status-dual">${badge('在线', 'ok')}${badge(lowLabel, 'warn plain')}</span>`
          : badge('在线', 'ok');
      }
      return badge('不可用', 'warn');
    }

    function renderAccounts() {
      const list = accounts();
      if (!list.length) {
        $('[data-accounts]').innerHTML = empty({ ic: 'key', title: '号池中还没有账号', desc: '添加夸克 / 百度 / UC / 迅雷 / 阿里 / 移动推广小号或 Google Drive 冷备通道，工坊会自动平滑加权轮询并在容量不足时熔断切换。', action: `<button class="btn primary" data-act="add-account">${icon('plus', 'sm')}添加第一个账号</button>` });
        return;
      }
      $('[data-accounts]').innerHTML = `<div class="tbl-wrap"><table class="tbl">
        <thead><tr><th>网盘</th><th>账号</th><th>角色 / 层级</th><th class="num">权重</th><th>状态</th><th style="min-width:160px">容量</th><th>最近探活</th><th style="text-align:right">操作</th></tr></thead>
        <tbody>${list.map((a) => {
          const usage = Number(a.usagePercent ?? pct(a.quotaUsedBytes, a.quotaTotalBytes));
          const info = panInfo(a.provider);
          const isNew = highlightedAccId && String(a.id) === String(highlightedAccId);
          return `<tr data-aid="${esc(a.id)}" class="${isNew ? 'acc-just-added focus-flash' : ''}">
            <td><span class="pan-tag" style="--pan-c:${info.color}"><i>${esc(info.mark)}</i>${esc(info.short)}</span></td>
            <td><div class="row nowrap" style="gap:6px"><span class="row-title" style="max-width:200px">${esc(a.name)}</span>${isNew ? badge('刚刚导入', 'ok plain') : ''}${String(a.provider || '').toLowerCase() === 'xunlei' && a.xunleiKeywordDir ? badge(`右豹 /${a.xunleiKeywordDir}/`, 'accent plain') : ''}${String(a.provider || '').toLowerCase() === 'xunlei' && !a.xunleiKeywordDir && String(a.poolRole || a.pool_role || 'publish_share') !== 'bridge_only' ? badge('未绑右豹4字目录', 'warn plain') : ''}</div><div class="tiny muted mono">${esc(a.credentialHint || '—')}${a.isDemo ? ' · 演示' : ''}</div></td>
            <td class="small"><div>${esc(a.role === 'backup' ? '冷备' : a.role === 'promo' ? '推广' : a.role || '推广')} · T${esc(a.tier ?? 1)}</div><div class="mt-s">${String(a.poolRole || a.pool_role || 'publish_share') === 'bridge_only' ? badge('过桥洗包小号', 'warn plain') : badge('对外发链号', 'ok plain')}</div></td>
            <td class="num">${esc(a.weight ?? 10)}</td>
            <td>${accountStatus(a)}${(() => {
              const isReady = isAccountOnline(a);
              const quotaFallback = Boolean(pick(a, 'quotaFallback', 'probe.quotaFallback', 'meta.quotaFallback', 'lastProbe.quotaFallback'));
              const writeWarn = pick(a, 'writeWarning', 'probe.writeWarning', 'meta.writeWarning', 'lastProbe.writeWarning');
              const warnText = typeof writeWarn === 'string' && writeWarn.trim()
                ? writeWarn.trim()
                : '当前账号可读目录与容量，若上传或转存提示令牌过期，点击「编辑 → 本机扫码」重新同步网页会话即可';
              const parts = [];
              if (isReady && (quotaFallback || writeWarn)) {
                parts.push(`<div class="acc-write-hint" title="${esc(warnText)}">目录正常 · 写入若受限请重扫</div>`);
              }
              if (a.lastError) {
                parts.push(`<div class="tiny" style="color:var(--danger);max-width:200px" title="${esc(a.lastError)}">${esc(a.lastError).slice(0, 40)}</div>`);
              }
              return parts.join('');
            })()}</td>
            <td>${a.quotaTotalBytes ? `<div class="liquid ${usage > 92 ? 'danger' : usage > 80 ? 'warn' : ''}" style="height:8px"><i style="--v:${usage}%"></i></div><div class="tiny muted mono mt-s">${fmtBytes(a.quotaFreeBytes)} 可用 · 阈值 ${fmtBytes(a.minFreeBytes)}</div>` : '<span class="muted small">待探活</span>'}</td>
            <td class="small muted">${esc(fmtRel(a.lastProbedAt))}</td>
            <td style="text-align:right;white-space:nowrap">
              <button type="button" class="btn xs" data-act="probe" data-aid="${esc(a.id)}">${icon('activity', 'sm')}探活</button>
              <label class="switch inline" title="启用 / 停用" style="display:inline-flex;vertical-align:middle;margin:0 4px"><input type="checkbox" data-toggle-acc="${esc(a.id)}" ${a.enabled ? 'checked' : ''}/><span class="track"></span></label>
              <button type="button" class="icon-btn sm bare" data-act="edit-account" data-aid="${esc(a.id)}" title="编辑" aria-label="编辑">${icon('sliders', 'sm')}</button>
              <button type="button" class="icon-btn sm bare" data-act="del-account" data-aid="${esc(a.id)}" title="删除" aria-label="删除">${icon('trash', 'sm')}</button>
            </td>
          </tr>`;
        }).join('')}</tbody></table></div>`;
      if (highlightedAccId) {
        const row = el.querySelector(`tr[data-aid="${CSS.escape(String(highlightedAccId))}"]`);
        if (row) setTimeout(() => row.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
      }
    }

    /* ---------- 账号表单（双保险扫码登录：桌面弹窗 + 实时官方二维码 + 3 步取 Cookie 指引） ---------- */
    function accountModal(acc) {
      const editing = Boolean(acc);
      const provs = providers().filter((p) => !(p.group === 'extended_probe' || (p.capabilities || []).includes('link_check_only')));
      const list = provs.length ? provs : PANS.filter((p) => p.kind !== 'check').map((p) => ({ id: p.api || p.id, name: p.name }));
      let guidesMap = cachedGuidesMap || {};
      let activeSessionId = '';
      let pollTimer = null;
      let qrTimer = null;
      let qrFetching = false;
      let statusFetching = false;
      let modalClosed = false;
      let loginState = { phase: 'idle', message: '', detail: '', error: '', desktopIsolated: false, extractFeedback: null };
      let qrState = { loading: false, dataUrl: '', updatedAt: '', pageUrl: '', error: '' };
      let gdriveMode = 'quick'; // 'quick' (极简 2 步 rclone 一键登录) | 'advanced' (自有 Google Cloud 凭据 / Service Account)
      let gdriveDraft = { clientId: '', clientSecret: '', baseDir: 'HeyangPan_ColdBackup', serviceAccountJson: '', manualRemote: '' };
      let gdriveOAuth = { sessionId: '', authUrl: '', phase: 'idle', message: '', error: '' };
      const initGdEnv = providers().find((p) => p.id === 'google_drive')?.environment || null;
      let rcloneEnv = {
        checked: Boolean(initGdEnv && (initGdEnv.available !== undefined || initGdEnv.installed !== undefined)),
        loading: false,
        installing: false,
        installed: Boolean(initGdEnv && (initGdEnv.available || initGdEnv.installed)),
        version: String(pick(initGdEnv, 'version', 'rcloneVersion') || ''),
        binaryPath: String(pick(initGdEnv, 'binaryPath', 'path') || ''),
        source: String(pick(initGdEnv, 'source') || ''),
        error: '',
      };
      let rcloneAuth = { sessionId: '', authUrl: '', phase: 'idle', message: '', error: '' };
      let gdrivePollTimer = null;
      let gdrivePolling = false;
      let rclonePollTimer = null;
      let rclonePolling = false;

      const stopGdrivePolling = () => {
        if (gdrivePollTimer) { clearInterval(gdrivePollTimer); gdrivePollTimer = null; }
        gdrivePolling = false;
        if (rclonePollTimer) { clearInterval(rclonePollTimer); rclonePollTimer = null; }
        rclonePolling = false;
      };

      const GUIDE_BANNER_DEFAULT = '已为您在桌面弹出官方登录窗口，也可直接用手机扫描左侧二维码登录';
      const GUIDE_BANNER_ISOLATED = '当前服务运行在后台隔离会话中，请直接用手机扫描左侧实时高清二维码登录（如需桌面同步弹出浏览器窗口，可改用双击桌面『启动禾杨云盘工坊』启动）';
      const readDesktopIsolated = (payload, fallback = false) => {
        if (payload && typeof payload.desktopIsolated === 'boolean') return payload.desktopIsolated;
        if (payload && payload.session && typeof payload.session.desktopIsolated === 'boolean') return payload.session.desktopIsolated;
        return Boolean(fallback);
      };
      const guideBannerText = () => (loginState.desktopIsolated ? GUIDE_BANNER_ISOLATED : GUIDE_BANNER_DEFAULT);

      const fmtClock = (iso) => {
        const d = iso ? new Date(iso) : new Date();
        if (Number.isNaN(d.getTime())) return '';
        const pad = (x) => String(x).padStart(2, '0');
        return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      };

      const stopPolling = () => {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        if (qrTimer) { clearInterval(qrTimer); qrTimer = null; }
        qrFetching = false;
        statusFetching = false;
      };

      const cancelBrowserSession = async (silent = false) => {
        stopPolling();
        const sid = activeSessionId;
        activeSessionId = '';
        qrState = { loading: false, dataUrl: '', updatedAt: '', pageUrl: '', error: '' };
        if (!sid) return;
        try {
          await browserLoginApi.cancel(sid);
        } catch { /* 忽略取消异常 */ }
        if (!silent) {
          loginState = { phase: 'idle', message: '', detail: '', error: '', desktopIsolated: false, extractFeedback: null };
        }
      };

      openModal({
        title: editing ? `编辑账号 · ${acc.name}` : '添加号池账号',
        icon: 'key',
        wide: true,
        body: `<form class="stack" data-acc-form autocomplete="off">
          <div class="grid grid-2">
            <label class="field"><span>选择网盘</span><select class="select" name="provider" ${editing ? 'disabled' : ''}>${list.map((p) => `<option value="${esc(p.id)}" ${editing && p.id === acc.provider ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
            <label class="field"><span>账号备注名（可选）</span><input class="input" name="name" value="${esc(acc?.name || '')}" placeholder="例如：夸克推广 01" /></label>
          </div>

          <div class="grid grid-2">
            <label class="field">
              <span>三层号池隔离职责（防封母号核心）</span>
              <select class="select" name="poolRole">
                <option value="publish_share" ${(acc?.poolRole || acc?.pool_role || 'publish_share') !== 'bridge_only' ? 'selected' : ''}>对外发链结算号（存干净发布区 /HeyangPan_Published/ 赚拉新分成）</option>
                <option value="bridge_only" ${(acc?.poolRole || acc?.pool_role) === 'bridge_only' ? 'selected' : ''}>仅跨盘过桥洗包小号（只进临时过桥区洗外来包，绝不对外发链）</option>
              </select>
            </label>
            <label class="field" data-xl-kw-box ${(editing ? acc?.provider : list[0]?.id) === 'xunlei' ? '' : 'hidden'}>
              <span>右豹 4 字专属关键词目录（迅雷拉新必配防 0 计费）</span>
              <input class="input mono" name="xunleiKeywordDir" maxlength="32" value="${esc(acc?.xunleiKeywordDir || acc?.xunlei_keyword_dir || '')}" placeholder="例如：禾杨智库（留空则沿用系统全局右豹目录）" />
            </label>
          </div>

          <div data-browser-login-slot></div>

          <div class="login-way" data-manual-box>
            <div class="login-way-head">
              <div class="login-way-title" data-manual-title>${icon('key', 'sm')}方式二：手动粘贴 Cookie / Token</div>
              <span class="badge plain muted" data-cred-badge></span>
            </div>
            <label class="field mt-s">
              <span>凭据内容 ${editing && acc.hasCredential ? '<span class="badge plain ok">已加密保存</span>' : ''}</span>
              <textarea class="textarea" name="credential" rows="3" placeholder="${editing ? '留空保持原凭据不变；粘贴新凭据可覆盖更新' : ''}"></textarea>
              <span class="field-hint" data-auth-hint></span>
            </label>
            <div data-guide-slot class="mt-s"></div>
          </div>

          <details class="guide-box" ${editing ? 'open' : ''}>
            <summary>${icon('sliders', 'sm')}<span>高级号池参数（角色 / 层级 / 权重 / 熔断阈值 / 临时过桥区）</span></summary>
            <div class="guide-box-body stack">
              <div class="grid grid-3">
                <label class="field"><span>角色</span><select class="select" name="role"><option value="promo" ${acc?.role !== 'backup' ? 'selected' : ''}>推广号池</option><option value="backup" ${acc?.role === 'backup' ? 'selected' : ''}>冷备通道</option></select></label>
                <label class="field"><span>层级</span><input class="input" type="number" name="tier" min="1" max="9" value="${esc(acc?.tier ?? 1)}" /></label>
                <label class="field"><span>权重</span><input class="input" type="number" name="weight" min="1" max="100" value="${esc(acc?.weight ?? 10)}" /></label>
              </div>
              <div class="grid grid-3">
                <label class="field"><span>熔断阈值（GiB）</span><input class="input" type="number" name="minFreeGiB" min="0" step="1" value="${esc(acc ? Math.round(Number(acc.minFreeBytes || 0) / 1073741824) : 5)}" /></label>
                <label class="field"><span>临时过桥目录（发布区永不清理）</span><input class="input mono" name="tempDir" value="${esc(acc?.tempDir || '/HeyangPan_Bridge_Tmp')}" /></label>
                <label class="field"><span>过桥区保留（小时）</span><input class="input" type="number" name="tempTtlHours" min="1" value="${esc(acc?.tempTtlHours ?? 24)}" /></label>
              </div>
            </div>
          </details>

          <div class="notice">${icon('shield')}<div>凭据仅保存在本机数据目录并以 AES-256-GCM 加密，接口与日志中永远脱敏；请只使用你本人拥有或获授权的推广小号。</div></div>
        </form>`,
        foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-save>${icon('check', 'sm')}${editing ? '保存修改' : '保存手动凭据并添加'}</button>`,
        onClose: () => {
          modalClosed = true;
          stopGdrivePolling();
          cancelBrowserSession(true);
        },
        onMount: (m, close) => {
          const form = m.querySelector('[data-acc-form]');
          const sel = form.querySelector('[name=provider]');
          const nameInput = form.querySelector('[name=name]');
          const roleSel = form.querySelector('[name=role]');
          const browserSlot = m.querySelector('[data-browser-login-slot]');
          const manualBox = m.querySelector('[data-manual-box]');
          const guideSlot = m.querySelector('[data-guide-slot]');
          const manualTitle = m.querySelector('[data-manual-title]');
          const credBadge = m.querySelector('[data-cred-badge]');
          const authHint = m.querySelector('[data-auth-hint]');
          const saveBtn = m.querySelector('[data-save]');

          const currentGuide = () => {
            const pv = sel.value;
            return normalizeGuide(guidesMap[pv], pv);
          };

          const updateScanLiveNodes = () => {
            const box = browserSlot.querySelector('[data-qr-dual]');
            if (!box) return false;
            const msgEl = box.querySelector('[data-scan-msg]');
            const detEl = box.querySelector('[data-scan-detail]');
            const badgeEl = box.querySelector('[data-scan-badge]');
            const guideBannerEl = box.querySelector('[data-guide-banner-text]');
            if (guideBannerEl) guideBannerEl.textContent = guideBannerText();
            if (msgEl) msgEl.textContent = loginState.message || guideBannerText();
            if (detEl) {
              detEl.textContent = loginState.detail || '';
              detEl.hidden = !loginState.detail;
            }
            if (badgeEl) {
              badgeEl.textContent = loginState.phase === 'extracting' ? '正在提取探活' : loginState.phase === 'starting' ? '启动窗口中' : '等待扫码';
            }
            const img = box.querySelector('[data-qr-img]');
            const skel = box.querySelector('[data-qr-skel]');
            const skelText = box.querySelector('[data-qr-skel-text]');
            const meta = box.querySelector('[data-qr-meta]');
            const hasImg = Boolean(qrState.dataUrl);
            if (img) {
              if (hasImg && img.getAttribute('src') !== qrState.dataUrl) {
                img.src = qrState.dataUrl;
              }
              img.hidden = !hasImg;
            }
            if (skel) skel.hidden = hasImg;
            if (skelText) {
              skelText.textContent = qrState.error || '正在打开官方登录页并定位扫码二维码…';
            }
            if (meta) {
              meta.textContent = hasImg
                ? `实时同步 · ${fmtClock(qrState.updatedAt)} · 点击放大`
                : (qrState.loading ? '正在刷新实时画面…' : (qrState.error ? '点击右侧「刷新二维码」重试' : '每 1.5s 自动刷新'));
            }
            const focusBtn = box.querySelector('[data-bl="focus"]');
            const refreshBtn = box.querySelector('[data-bl="refresh-qr"]');
            const extractBtn = box.querySelector('[data-bl="extract"]');
            const ready = Boolean(activeSessionId);
            const extracting = loginState.phase === 'extracting';
            if (focusBtn) focusBtn.disabled = !ready;
            if (refreshBtn) refreshBtn.disabled = !ready || extracting;
            if (extractBtn) {
              extractBtn.disabled = !ready || extracting;
              extractBtn.classList.toggle('busy', extracting);
              extractBtn.innerHTML = extracting
                ? `<span class="spinner" style="width:14px;height:14px;border-width:2px" aria-hidden="true"></span>正在提取登录态…`
                : `${icon('check', 'sm')}我已扫码完成，立即提取`;
            }
            const fbSlot = box.querySelector('[data-extract-feedback]');
            if (fbSlot) {
              const fb = loginState.extractFeedback;
              if (fb && fb.message) {
                fbSlot.hidden = false;
                fbSlot.className = `notice ${fb.tone === 'danger' ? 'danger' : 'warn'} scan-feedback-banner mt-s`;
                fbSlot.innerHTML = `${icon('alert')}<div><b>${esc(fb.title || '暂未提取到登录态')}</b>${fb.code ? ` <span class="mono tiny">(${esc(fb.code)})</span>` : ''}<div class="small mt-s">${esc(fb.message)}</div></div>`;
              } else {
                fbSlot.hidden = true;
                fbSlot.innerHTML = '';
              }
            }
            return true;
          };

          const snapshotGdriveDraft = () => {
            const box = browserSlot.querySelector('[data-gdrive-oauth]');
            if (!box) return;
            const cid = box.querySelector('[name=gdClientId]');
            const csec = box.querySelector('[name=gdClientSecret]');
            const bdir = box.querySelector('[name=gdBaseDir]') || box.querySelector('[name=gdQuickBaseDir]');
            const sa = box.querySelector('[name=gdServiceAccount]');
            const mr = box.querySelector('[name=gdManualRemote]');
            if (cid) gdriveDraft.clientId = cid.value;
            if (csec) gdriveDraft.clientSecret = csec.value;
            if (bdir) gdriveDraft.baseDir = bdir.value;
            if (sa) gdriveDraft.serviceAccountJson = sa.value;
            if (mr) gdriveDraft.manualRemote = mr.value;
          };

          const applyRcloneEnvPayload = (raw) => {
            if (!raw || typeof raw !== 'object') return;
            const rc = (raw.rclone && typeof raw.rclone === 'object') ? raw.rclone : raw;
            const installed = Boolean(rc.installed ?? rc.available ?? rc.rcloneAvailable ?? raw.rcloneAvailable);
            const ver = String(pick(rc, 'version', 'rcloneVersion') || pick(raw, 'version', 'rcloneVersion') || '').trim();
            const bpath = String(pick(rc, 'binaryPath', 'path', 'binPath') || pick(raw, 'binaryPath', 'path') || '').trim();
            const src = String(pick(rc, 'source', 'location') || '').trim();
            rcloneEnv = {
              ...rcloneEnv,
              checked: true,
              loading: false,
              installing: false,
              installed,
              version: ver,
              binaryPath: bpath,
              source: src,
              error: '',
            };
          };

          const probeRcloneEnv = async (force = false) => {
            if (rcloneEnv.loading || rcloneEnv.installing) return;
            if (rcloneEnv.checked && !force) return;
            rcloneEnv = { ...rcloneEnv, loading: true, error: '' };
            renderGoogleDrivePanel({ preserveDom: true });
            try {
              const res = await get('/pool/google-rclone/status', undefined, { timeout: 10000, allowFail: true });
              if (modalClosed) return;
              if (res && (res.rclone || res.installed !== undefined || res.available !== undefined || res.rcloneAvailable !== undefined)) {
                applyRcloneEnvPayload(res);
              } else {
                rcloneEnv = { ...rcloneEnv, checked: true, loading: false };
              }
            } catch {
              rcloneEnv = { ...rcloneEnv, checked: true, loading: false };
            }
            if (!modalClosed && sel.value === 'google_drive') renderGoogleDrivePanel({ preserveDom: true });
          };

          const renderGoogleDrivePanel = ({ preserveDom = true } = {}) => {
            if (preserveDom) snapshotGdriveDraft();
            const isQuick = gdriveMode === 'quick';
            if (manualBox) manualBox.hidden = true;
            if (saveBtn) {
              saveBtn.innerHTML = isQuick
                ? `${icon('check', 'sm')}${editing ? '保存修改' : '保存手工 remote（可选）'}`
                : `${icon('check', 'sm')}${editing ? '保存修改 / Service Account' : '保存 Service Account 凭据'}`;
            }
            const oauthBusy = gdriveOAuth.phase === 'waiting' || gdriveOAuth.phase === 'starting';
            const rcloneAuthBusy = rcloneAuth.phase === 'waiting' || rcloneAuth.phase === 'starting';
            const callbackPort = Number(location.port || 43120) || 43120;
            const callbackUrl = `http://127.0.0.1:${callbackPort}/api/pool/google-oauth/callback`;
            const rcloneVerText = rcloneEnv.version
              ? (/^rclone/i.test(rcloneEnv.version) ? rcloneEnv.version : `rclone ${rcloneEnv.version}`)
              : 'rclone';
            browserSlot.innerHTML = `
              <div class="login-way recommended" data-gdrive-oauth>
                <div class="row between" style="gap:8px;flex-wrap:wrap">
                  <div class="login-way-title">${icon('snow', 'sm')}Google Drive 接入方式</div>
                  <div class="seg" data-gd-mode-seg role="tablist" aria-label="Google Drive 接入模式">
                    <button type="button" role="tab" data-gd-mode="quick" aria-pressed="${isQuick}">方式一：极简一键授权登录（推荐 · 免英文控制台）</button>
                    <button type="button" role="tab" data-gd-mode="advanced" aria-pressed="${!isQuick}">方式二：高级自有 Google Cloud 凭据（API v3）</button>
                  </div>
                </div>
                ${isQuick ? `
                  <div class="notice mt-s">${icon('shield')}<div><b>极简安全说明（零英文 Google Cloud 控制台 · 无需 Client ID）</b>：采用开源界 50k+ Stars 官方认证的 <code class="mono">rclone</code> 私有绿色组件直连 Google 官方 OAuth 2.0 授权页（与登录手机 Google Drive App 同等官方安全，绝不碰 Cookie 抓包、零封号风险；仅存放于工坊私有目录，不修改系统环境变量）。</div></div>
                  <div class="gd-quick-steps mt-s">
                    <div class="gd-qstep ${rcloneEnv.installed ? 'is-done' : 'is-active'}" data-gd-step="1">
                      <div class="gd-qstep-head">
                        <span class="guide-step-no mono">01</span>
                        <div style="min-width:0;flex:1">
                          <div class="row-title" style="font-size:13.5px">第 1 步 · 准备官方授权组件</div>
                          <div class="tiny muted">自动检测工坊私有目录绿色版 <code class="mono">rclone</code>，不改系统 PATH、不装任何流氓软件</div>
                        </div>
                        ${rcloneEnv.installed
                          ? `<span class="badge ok live" data-rclone-ready>${icon('check', 'sm')}已就绪 (${esc(rcloneVerText)})</span>`
                          : rcloneEnv.installing
                            ? `<span class="badge accent live"><span class="spinner" style="width:12px;height:12px"></span>下载准备中…</span>`
                            : rcloneEnv.loading
                              ? `<span class="badge muted">检测中…</span>`
                              : `<span class="badge warn">待准备</span>`}
                      </div>
                      ${rcloneEnv.installed ? `
                        <div class="tiny muted mt-s">官方授权组件已就绪${rcloneEnv.source === 'private' ? '（工坊私有目录绿色版）' : ''}，请直接进行下方第 2 步一键登录 Google 账号。</div>
                      ` : `
                        <div class="row mt-s" style="gap:8px;flex-wrap:wrap;align-items:center">
                          <button type="button" class="btn primary sm" data-gd="rclone-install" ${!state.isLoopback || rcloneEnv.installing ? 'disabled' : ''}>${rcloneEnv.installing ? '<span class="spinner" style="width:13px;height:13px"></span>正在自动下载官方组件…' : `${icon('download', 'sm')}一键自动准备官方组件（免手动安装）`}</button>
                          <button type="button" class="btn ghost xs" data-gd="rclone-recheck" ${rcloneEnv.loading || rcloneEnv.installing ? 'disabled' : ''}>${icon('refresh', 'sm')}重新检测</button>
                        </div>
                        ${rcloneEnv.installing ? `<div class="tiny muted mt-s">正在从官方下载绿色版 rclone 并解压到工坊私有目录（约 15~30 秒），完成后自动亮绿勾…</div>` : ''}
                        ${rcloneEnv.error ? `<div class="notice danger mt-s">${icon('alert')}<div>${esc(rcloneEnv.error)}</div></div>` : ''}
                      `}
                    </div>

                    <div class="gd-qstep ${rcloneEnv.installed ? 'is-active' : 'is-locked'}" data-gd-step="2">
                      <div class="gd-qstep-head">
                        <span class="guide-step-no mono">02</span>
                        <div style="min-width:0;flex:1">
                          <div class="row-title" style="font-size:13.5px">第 2 步 · 浏览器一键登录 Google 账号</div>
                          <div class="tiny muted">自动弹出 Google 官方登录授权页，选择您的谷歌账号并点「允许」即可自动加密入池并探活真实容量</div>
                        </div>
                      </div>
                      <div class="grid grid-2 mt-s">
                        <label class="field"><span>冷备根目录名</span><input class="input mono" name="gdQuickBaseDir" value="${esc(gdriveDraft.baseDir || 'HeyangPan_ColdBackup')}" placeholder="HeyangPan_ColdBackup" /></label>
                        <div class="field" style="justify-content:flex-end">
                          <span>官方授权登录</span>
                          <div class="row" style="gap:8px;flex-wrap:wrap">
                            <button type="button" class="btn primary" data-gd="rclone-auth" ${!state.isLoopback || !rcloneEnv.installed || rcloneAuthBusy ? 'disabled' : ''}>${rcloneAuthBusy ? '<span class="spinner" style="width:13px;height:13px"></span>等待浏览器授权完成…' : `${icon('externalLink', 'sm')}一键打开 Google 官方登录授权`}</button>
                            ${rcloneAuthBusy ? `<button type="button" class="btn sm ghost" data-gd="rclone-cancel">取消等待</button>` : ''}
                          </div>
                        </div>
                      </div>
                      ${!rcloneEnv.installed ? `<div class="tiny muted mt-s">请先完成上方「第 1 步 · 准备官方授权组件」，完成后此按钮立即点亮。</div>` : ''}
                      ${!state.isLoopback ? `<div class="notice warn mt-s">${icon('alert')}<div>一键浏览器授权仅在本机 127.0.0.1 访问时可用；远程服务器请切换到「方式二」粘贴 Service Account JSON 或在下方填写已配好的 rclone remote。</div></div>` : ''}
                      ${rcloneAuth.error ? `<div class="notice danger mt-s">${icon('alert')}<div>${esc(rcloneAuth.error)}</div></div>` : ''}
                      ${rcloneAuthBusy ? `
                        <div class="notice mt-s" data-rclone-auth-live>
                          <span class="spinner" aria-hidden="true" style="flex:none"></span>
                          <div style="flex:1;min-width:0">
                            <div><b>${esc(rcloneAuth.message || '已拉起 Google 官方登录页，请在浏览器选择账号并点击「允许」…')}</b></div>
                            <div class="small mt-s">授权同意后工坊将自动加密落盘并实时探活容量。${rcloneAuth.authUrl ? `<a class="btn xs secondary" href="${esc(rcloneAuth.authUrl)}" target="_blank" rel="noopener noreferrer" data-rclone-manual-url style="margin-left:8px">${icon('externalLink', 'sm')}若浏览器未自动打开，点击此处手动打开官方授权页</a>` : ''}</div>
                          </div>
                        </div>` : ''}
                    </div>
                  </div>
                  <details class="guide-box mt-s" ${gdriveDraft.manualRemote ? 'open' : ''}>
                    <summary>${icon('sliders', 'sm')}<span>已有本机 rclone remote？展开手工填入 remote 名称（可选）</span></summary>
                    <div class="guide-box-body stack">
                      <label class="field">
                        <span>rclone remote 名称（例如 <code class="mono">gdrive:</code>，填完后点底部保存按钮）</span>
                        <input class="input mono" name="gdManualRemote" value="${esc(gdriveDraft.manualRemote)}" placeholder="例如：gdrive: 或 heyang_gdrive:" />
                      </label>
                    </div>
                  </details>
                ` : `
                  <details class="guide-box gd-quickstart mt-s" open>
                    <summary>${icon('help', 'sm')}<span>高级模式 · 自有 Google Cloud 凭据 4 步指南（全部简体中文直达）</span></summary>
                    <div class="guide-box-body stack">
                      <ol class="guide-steps gd-steps">
                        <li>
                          <span class="guide-step-no mono">01</span>
                          <div class="gd-step-text">
                            <span>登录谷歌账号新建免费项目（随便起名如 <code class="mono">HeyangPan</code> 点创建）：</span>
                            <a class="btn xs secondary" href="https://console.cloud.google.com/projectcreate?hl=zh-CN" target="_blank" rel="noopener noreferrer">${icon('externalLink', 'sm')}打开 Google Cloud 建项目</a>
                          </div>
                        </li>
                        <li>
                          <span class="guide-step-no mono">02</span>
                          <div class="gd-step-text">
                            <span>在刚建好的项目中点蓝色「启用 / Enable」按钮打开官方网盘接口：</span>
                            <a class="btn xs secondary" href="https://console.cloud.google.com/apis/library/drive.googleapis.com?hl=zh-CN" target="_blank" rel="noopener noreferrer">${icon('externalLink', 'sm')}一键启用 Drive API</a>
                          </div>
                        </li>
                        <li>
                          <span class="guide-step-no mono">03</span>
                          <div class="gd-step-text">
                            <span>创建凭据 → 应用类型选 <b>「Web 应用」</b> → 在「已获授权的重定向 URI」粘贴右侧回调地址 → 点创建 → 点弹窗「下载 JSON」再点下方「导入 credentials.json」：</span>
                            <div class="row mt-s" style="gap:6px;flex-wrap:wrap;align-items:center">
                              <a class="btn xs secondary" href="https://console.cloud.google.com/apis/credentials/oauthclient?hl=zh-CN" target="_blank" rel="noopener noreferrer">${icon('externalLink', 'sm')}创建 OAuth 凭据</a>
                              <code class="mono tiny gd-cb-code" data-gd-callback-url title="${esc(callbackUrl)}">${esc(callbackUrl)}</code>
                              <button type="button" class="btn xs primary" data-gd="copy-callback" data-cb-url="${esc(callbackUrl)}">${icon('copy', 'sm')}一键复制回调地址</button>
                            </div>
                          </div>
                        </li>
                        <li>
                          <span class="guide-step-no mono">04</span>
                          <div class="gd-step-text">
                            <span>点击下方<b>「打开 Google 官方安全授权页」</b>，同意授权后自动回跳本机加密入池并探活！</span>
                          </div>
                        </li>
                      </ol>
                      <div class="gd-why-note tiny muted">${icon('shield', 'sm')} <span>适合有独立 Google Cloud 项目的进阶用户：纯原生 Drive REST API v3（免 rclone、支持零落盘内存分片上传与 Service Account 免交互直连），凭据仅 AES-256-GCM 加密存本机。</span></div>
                    </div>
                  </details>
                  <div class="row between mt-s" style="gap:8px;flex-wrap:wrap">
                    <span class="small muted">可直接导入下载的 <code class="mono">credentials.json</code> 自动回填，或手工粘贴下方两项：</span>
                    <div class="row" style="gap:6px">
                      <input type="file" accept=".json,application/json" data-gd-json-file hidden />
                      <button type="button" class="btn xs secondary" data-gd="import-json">${icon('importIco', 'sm')}导入 credentials.json</button>
                      <a class="btn xs ghost" href="https://console.cloud.google.com/apis/credentials?hl=zh-CN" target="_blank" rel="noopener noreferrer">${icon('externalLink', 'sm')}管理已有凭据</a>
                    </div>
                  </div>
                  <div class="grid grid-2 mt-s">
                    <label class="field"><span>OAuth Client ID</span><input class="input mono" name="gdClientId" value="${esc(gdriveDraft.clientId)}" placeholder="xxxx.apps.googleusercontent.com" /></label>
                    <label class="field"><span>OAuth Client Secret</span><input class="input mono" name="gdClientSecret" type="password" value="${esc(gdriveDraft.clientSecret)}" placeholder="GOCSPX-xxxxxxxx（本机加密存储）" /></label>
                  </div>
                  <div class="grid grid-2 mt-s">
                    <label class="field"><span>冷备根目录名</span><input class="input mono" name="gdBaseDir" value="${esc(gdriveDraft.baseDir || 'HeyangPan_ColdBackup')}" placeholder="HeyangPan_ColdBackup" /></label>
                    <div class="field" style="justify-content:flex-end">
                      <span>一键官方授权</span>
                      <div class="row" style="gap:8px">
                        <button type="button" class="btn primary" data-gd="start-oauth" ${!state.isLoopback || oauthBusy ? 'disabled' : ''}>${icon('externalLink', 'sm')}${oauthBusy ? '等待 Google 官方授权回调…' : '打开 Google 官方安全授权页'}</button>
                        ${oauthBusy ? `<button type="button" class="btn sm ghost" data-gd="cancel-oauth">取消等待</button>` : ''}
                      </div>
                    </div>
                  </div>
                  ${!state.isLoopback ? `<div class="notice warn mt-s">${icon('alert')}<div>OAuth 2.0 Loopback 回调仅在本机 127.0.0.1 访问时可用；远程节点可直接在下方粘贴 Service Account JSON。</div></div>` : ''}
                  ${gdriveOAuth.error ? `<div class="notice danger mt-s">${icon('alert')}<div>${esc(gdriveOAuth.error)}</div></div>` : ''}
                  ${oauthBusy ? `
                    <div class="notice mt-s">
                      <span class="spinner" aria-hidden="true" style="flex:none"></span>
                      <div style="flex:1;min-width:0">
                        <div><b>${esc(gdriveOAuth.message || '请在刚打开的 Google 官方页面完成授权并允许 Drive 访问')}</b></div>
                        <div class="small mt-s">授权后将自动回跳本机加密入池并探活。${gdriveOAuth.authUrl ? `<a href="${esc(gdriveOAuth.authUrl)}" target="_blank" rel="noopener noreferrer" style="margin-left:6px;text-decoration:underline">若浏览器拦截了弹窗，点此手动打开授权页</a>` : ''}</div>
                      </div>
                    </div>` : ''}
                  <details class="guide-box mt-s" ${gdriveDraft.serviceAccountJson ? 'open' : ''}>
                    <summary>${icon('key', 'sm')}<span>免交互直连：粘贴 Google Cloud Service Account JSON（可选 · JWT RS256 零依赖）</span></summary>
                    <div class="guide-box-body stack">
                      <label class="field">
                        <span>Service Account 密钥 JSON（粘贴后点击下方「保存 Service Account 凭据」）</span>
                        <textarea class="textarea mono small" name="gdServiceAccount" rows="4" placeholder='{"type": "service_account", "project_id": "...", "private_key": "...", "client_email": "..."}'>${esc(gdriveDraft.serviceAccountJson)}</textarea>
                      </label>
                    </div>
                  </details>
                `}
              </div>`;
          };

          const renderBrowserLogin = () => {
            const pv = sel.value;
            if (pv === 'google_drive') {
              renderGoogleDrivePanel();
              probeRcloneEnv(false);
              return;
            }
            if (manualBox) manualBox.hidden = false;
            if (saveBtn) saveBtn.innerHTML = `${icon('check', 'sm')}${editing ? '保存修改' : '保存手动凭据并添加'}`;
            const g = currentGuide();
            const canBrowser = BROWSER_LOGIN_PROVIDERS.has(pv) && g.supportsBrowserLogin !== false;
            if (!canBrowser) {
              browserSlot.innerHTML = '';
              return;
            }
            if (!state.isLoopback) {
              browserSlot.innerHTML = `<div class="notice">${icon('info')}<div><b>远程部署提示：</b>当前不是本机 127.0.0.1 访问，无法弹出本机桌面浏览器扫码；请直接使用下方「方式二：手动粘贴 Cookie / Token」。</div></div>`;
              return;
            }
            const busyPhase = ['starting', 'launching', 'waiting', 'extracting'].includes(loginState.phase);
            if (busyPhase && browserSlot.querySelector('[data-qr-dual]')) {
              updateScanLiveNodes();
              return;
            }
            const browserMissing = cachedBrowserMeta.available === false;
            const browserTag = cachedBrowserMeta.name ? `${cachedBrowserMeta.name} 就绪` : '双保险闭环';
            browserSlot.innerHTML = `
              <div class="login-way recommended">
                <div class="login-way-head">
                  <div class="login-way-title">${icon('qrCode', 'sm')}方式一（推荐小白）：本机扫码一键登录（免找 Cookie）</div>
                  <div class="row" style="gap:6px">
                    <span class="badge accent plain">双保险扫码</span>
                    <span class="badge ${browserMissing ? 'warn' : 'ok'} plain">${esc(browserMissing ? '未探测到浏览器' : browserTag)}</span>
                  </div>
                </div>
                <p class="muted small" style="margin:6px 0 0">${esc(g.browserLoginLabel || `强拉起可见桌面官方登录窗，同时在弹窗内实时同步「${g.name}」官方二维码画面；手机一扫即自动提取加密凭据与真实容量并自动清理临时窗口。`)}</p>
                ${browserMissing ? `<div class="notice warn mt-s">${icon('alert')}<div>本机未探测到 Edge 或 Chrome 可执行文件，安装浏览器后即可使用扫码一键登录；当前可直接使用下方方式二手动粘贴。</div></div>` : ''}
                ${busyPhase ? `
                  <div class="qr-dual-box mt-s" data-qr-dual>
                    <div class="qr-stage">
                      <div class="qr-frame" data-bl="zoom-qr" title="点击放大二维码画面">
                        <span class="qr-corner qr-tl" aria-hidden="true"></span>
                        <span class="qr-corner qr-tr" aria-hidden="true"></span>
                        <span class="qr-corner qr-bl" aria-hidden="true"></span>
                        <span class="qr-corner qr-br" aria-hidden="true"></span>
                        <div class="qr-skeleton" data-qr-skel>
                          <div class="qr-scanline" aria-hidden="true"></div>
                          ${icon('qrCode', 'xl')}
                          <span class="tiny muted" data-qr-skel-text>正在打开官方登录页并定位扫码二维码…</span>
                        </div>
                        <img class="qr-img" data-qr-img alt="${esc(g.name)}官方实时登录二维码" hidden />
                      </div>
                      <div class="qr-meta tiny muted mono" data-qr-meta>每 1.5s 自动刷新</div>
                    </div>
                    <div class="qr-panel">
                      <div class="qr-guide-banner">
                        ${icon('monitor', 'sm')}
                        <span data-guide-banner-text>${esc(guideBannerText())}</span>
                      </div>
                      <div class="scan-status-row mt-s">
                        <span class="spinner" aria-hidden="true"></span>
                        <div style="min-width:0;flex:1">
                          <div class="row-title" data-scan-msg>${esc(loginState.message || '正在打开官方登录页并定位扫码二维码…')}</div>
                          <div class="tiny muted" data-scan-detail>${esc(loginState.detail || '')}</div>
                        </div>
                        <span class="badge accent live" data-scan-badge>${loginState.phase === 'extracting' ? '正在提取探活' : loginState.phase === 'starting' ? '启动窗口中' : '等待扫码'}</span>
                      </div>
                      <div class="qr-actions mt-s">
                        <button type="button" class="btn sm secondary" data-bl="focus" ${activeSessionId ? '' : 'disabled'}>${icon('externalLink', 'sm')}置顶登录窗口</button>
                        <button type="button" class="btn sm" data-bl="refresh-qr" ${activeSessionId ? '' : 'disabled'}>${icon('refresh', 'sm')}刷新二维码</button>
                        <button type="button" class="btn sm primary ${loginState.phase === 'extracting' ? 'busy' : ''}" data-bl="extract" ${activeSessionId && loginState.phase !== 'extracting' ? '' : 'disabled'}>${loginState.phase === 'extracting' ? '<span class="spinner" style="width:14px;height:14px;border-width:2px" aria-hidden="true"></span>正在提取登录态…' : `${icon('check', 'sm')}我已扫码完成，立即提取`}</button>
                        <button type="button" class="btn sm ghost" data-bl="cancel">${icon('close', 'sm')}取消</button>
                      </div>
                      <div data-extract-feedback ${loginState.extractFeedback?.message ? '' : 'hidden'}></div>
                      ${g.loginUrl ? `<div class="row mt-s" style="justify-content:flex-end"><a class="tiny muted" href="${esc(g.loginUrl)}" target="_blank" rel="noopener noreferrer" data-bl-fallback>${icon('externalLink', 'sm')} 官方页独立打开（备用）</a></div>` : ''}
                    </div>
                  </div>
                ` : `
                  ${loginState.error ? `<div class="notice warn mt-s">${icon('alert')}<div>${esc(loginState.error)}</div></div>` : ''}
                  <div class="row mt-s">
                    <button type="button" class="btn primary" data-bl="start" ${browserMissing ? 'disabled' : ''}>${icon('qrCode', 'sm')}${editing ? `重新扫码更新「${esc(g.name)}」凭据` : `本机扫码一键登录「${esc(g.name)}」`}</button>
                    ${g.loginUrl ? `<a class="btn ghost sm" href="${esc(g.loginUrl)}" target="_blank" rel="noopener noreferrer">${icon('externalLink', 'sm')}先看官方登录页</a>` : ''}
                  </div>
                `}
              </div>`;
            if (busyPhase) updateScanLiveNodes();
          };

          const renderGuide = () => {
            const pv = sel.value;
            const xlKwBox = form.querySelector('[data-xl-kw-box]');
            if (xlKwBox) xlKwBox.hidden = pv !== 'xunlei';
            const g = currentGuide();
            const isGdrive = pv === 'google_drive';
            manualTitle.innerHTML = `${icon(isGdrive ? 'snow' : 'key', 'sm')}${isGdrive ? 'Google Drive · rclone / OAuth 凭据配置' : '方式二：手动粘贴 Cookie / Token'}`;
            credBadge.textContent = g.credentialLabel || '手动凭据';
            authHint.textContent = g.hint || '粘贴该网盘的登录凭据';
            if (isGdrive && !editing && roleSel) roleSel.value = 'backup';

            const summaryText = isGdrive
              ? 'Google Drive · rclone config 3 步配置指引'
              : `3 步图文取「${g.name}」凭据指引 + 一键复制控制台命令`;

            const guideLoginUrl = isGdrive && g.loginUrl && /console\.cloud\.google\.com/i.test(g.loginUrl) && !/[?&]hl=/i.test(g.loginUrl)
              ? `${g.loginUrl}${g.loginUrl.includes('?') ? '&' : '?'}hl=zh-CN`
              : g.loginUrl;
            guideSlot.innerHTML = `
              <details class="guide-box" ${isGdrive ? 'open' : ''}>
                <summary>${icon('help', 'sm')}<span>${esc(summaryText)}</span></summary>
                <div class="guide-box-body stack">
                  <div class="row between" style="gap:8px">
                    <div class="row" style="gap:6px">
                      ${g.requiredFields.map((f) => `<span class="badge plain accent">${esc(f)}</span>`).join('')}
                    </div>
                    ${guideLoginUrl ? `<a class="btn xs" href="${esc(guideLoginUrl)}" target="_blank" rel="noopener noreferrer">${icon('externalLink', 'sm')}打开${isGdrive ? ' Google Drive / 文档' : '官方登录页'}</a>` : ''}
                  </div>
                  <ol class="guide-steps">
                    ${g.steps.map((st, idx) => `<li><span class="guide-step-no mono">0${idx + 1}</span><span>${st.title ? `<b>${esc(st.title)}</b>：${esc(st.detail)}` : esc(st.detail)}</span></li>`).join('')}
                  </ol>
                  ${g.consoleCommand ? `
                    <div class="guide-cmd-box">
                      <div class="row between">
                        <span class="tiny muted mono">${isGdrive ? '终端配置命令' : '浏览器控制台一键提取命令'}</span>
                        <button type="button" class="btn xs" data-copy-guide-cmd="${esc(g.consoleCommand)}">${icon('copy', 'sm')}一键复制命令</button>
                      </div>
                      <pre class="code mt-s" style="max-height:92px">${esc(g.consoleCommand)}</pre>
                    </div>` : ''}
                  ${g.note ? `<div class="tiny muted">${esc(g.note)}</div>` : ''}
                </div>
              </details>`;
          };

          const fetchQrOnce = async (manual = false) => {
            if (modalClosed || !activeSessionId) return;
            if (qrFetching && !manual) return;
            qrFetching = true;
            qrState.loading = true;
            if (manual) updateScanLiveNodes();
            try {
              const r = await browserLoginApi.qr(activeSessionId, { refresh: manual });
              if (modalClosed || !activeSessionId) return;
              const imgUrl = pick(r, 'dataUrl', 'qrDataUrl', 'image', 'screenshot') || '';
              if (imgUrl && /^data:image\//i.test(imgUrl)) {
                qrState = {
                  loading: false,
                  dataUrl: imgUrl,
                  updatedAt: pick(r, 'updatedAt', 'capturedAt') || new Date().toISOString(),
                  pageUrl: pick(r, 'pageUrl', 'url') || '',
                  error: '',
                };
                if (manual) toast('二维码画面已刷新', '可直接用手机扫描登录', 'ok', 1600);
              } else {
                qrState.loading = false;
                qrState.error = pick(r, 'message', 'error') || '登录页正在加载中，稍候自动重试…';
                if (manual && qrState.error) toast('正在等待页面渲染', qrState.error, 'info', 2200);
              }
            } catch (err) {
              qrState.loading = false;
              qrState.error = err?.message || '获取二维码暂未就绪，稍候自动重试';
              if (manual) toastError(err, '刷新二维码失败');
            } finally {
              qrFetching = false;
              if (!modalClosed) updateScanLiveNodes();
            }
          };

          const handleLoginSuccess = async (payload) => {
            stopPolling();
            activeSessionId = '';
            const acct = payload?.account || payload?.data?.account || (payload?.session?.accountId ? { id: payload.session.accountId, name: payload.session.accountName, provider: sel.value } : null);
            if (acct && acct.id !== undefined) {
              const curD = formData(form);
              const extraPatch = {};
              if (curD.poolRole) extraPatch.poolRole = curD.poolRole;
              if (sel.value === 'xunlei' && curD.xunleiKeywordDir !== undefined) {
                extraPatch.xunleiKeywordDir = String(curD.xunleiKeywordDir || '').trim();
              }
              if (Object.keys(extraPatch).length > 0) {
                await patch(`/pool/accounts/${encodeURIComponent(acct.id)}`, extraPatch).catch(() => {});
              }
            }
            const freeBytes = pick(payload, 'quotaFreeBytes', 'account.quotaFreeBytes', 'probe.quotaFreeBytes', 'probe.freeBytes', 'quota.freeBytes');
            const totalBytes = pick(payload, 'quotaTotalBytes', 'account.quotaTotalBytes', 'probe.quotaTotalBytes', 'probe.totalBytes', 'quota.totalBytes');
            const accName = pick(payload, 'account.name', 'session.accountName', 'label', 'name') || nameInput.value.trim() || panInfo(sel.value).name;
            const quotaMsg = Number(totalBytes) > 0
              ? `真实剩余 ${fmtBytes(Number(freeBytes || 0))} / 总计 ${fmtBytes(Number(totalBytes))}`
              : (pick(payload, 'session.message', 'message') || '已加密写入号池并完成探活');
            if (acct && acct.id !== undefined) {
              highlightedAccId = String(acct.id);
              clearTimeout(highlightClearTimer);
              highlightClearTimer = setTimeout(() => { highlightedAccId = ''; }, 9000);
            }
            const okTitle = sel.value === 'google_drive' ? 'Google Drive 官方授权成功并已入池' : '扫码登录成功并已入池';
            toast(okTitle, `${accName} · ${quotaMsg}`, 'ok', 5200);
            if (!modalClosed) close();
            await reloadPool();
            if (acct && ctx.pulse) ctx.pulse({ pan: acct.provider || sel.value, kind: 'quota', strength: 3 });
          };

          const applyStatusPayload = async (r) => {
            if (!r || modalClosed) return;
            const st = String(pick(r, 'status', 'state', 'phase', 'session.status') || '').toLowerCase();
            const msg = pick(r, 'message', 'statusMessage', 'detail', 'session.message') || '';
            const errMsg = pick(r, 'error', 'lastError', 'session.error') || '';
            const isolated = readDesktopIsolated(r, loginState.desktopIsolated);
            if (['failed', 'error', 'cancelled', 'canceled', 'timeout', 'expired', 'closed'].includes(st)) {
              stopPolling();
              activeSessionId = '';
              qrState = { loading: false, dataUrl: '', updatedAt: '', pageUrl: '', error: '' };
              loginState = { phase: 'idle', message: '', detail: '', error: errMsg || msg || '扫码登录未完成或已取消，可重新启动或改用下方方式二。', desktopIsolated: false };
              renderBrowserLogin();
              return;
            }
            if (['succeeded', 'success', 'completed', 'done', 'saved', 'imported'].includes(st) || r.completed === true || (r.account && st !== 'waiting' && st !== 'waiting_login')) {
              await handleLoginSuccess(r);
              return;
            }
            loginState = {
              phase: st === 'extracting' || st === 'probing' ? 'extracting' : st === 'starting' ? 'starting' : 'waiting',
              message: msg || '等待手机扫码完成官方登录…',
              detail: '扫码成功后后台自动加密提取 HttpOnly Cookie 并探测真实剩余容量；若已进入网盘首页也可直接点击「我已扫码完成，立即提取」。',
              error: '',
              desktopIsolated: isolated,
              extractFeedback: loginState.extractFeedback,
            };
            renderBrowserLogin();
          };

          const startPolling = () => {
            stopPolling();
            // 立即抓首帧官方二维码 + 1.5s 周期同步
            fetchQrOnce(false);
            qrTimer = setInterval(() => {
              if (modalClosed || !activeSessionId || loginState.phase === 'extracting') return;
              fetchQrOnce(false);
            }, 1500);
            pollTimer = setInterval(async () => {
              if (modalClosed || !activeSessionId || statusFetching) return;
              statusFetching = true;
              try {
                const r = await browserLoginApi.status(activeSessionId);
                await applyStatusPayload(r);
              } catch { /* 轮询抖动时忽略单次失败 */ }
              finally { statusFetching = false; }
            }, 1500);
          };

          const syncProviderUI = () => {
            renderBrowserLogin();
            renderGuide();
          };

          sel.addEventListener('change', async () => {
            if (activeSessionId) await cancelBrowserSession(false);
            stopGdrivePolling();
            gdriveOAuth = { sessionId: '', authUrl: '', phase: 'idle', message: '', error: '' };
            rcloneAuth = { sessionId: '', authUrl: '', phase: 'idle', message: '', error: '' };
            loginState = { phase: 'idle', message: '', detail: '', error: '' };
            syncProviderUI();
          });

          m.addEventListener('change', async (e) => {
            if (e.target.matches('[data-gd-json-file]')) {
              const file = e.target.files && e.target.files[0];
              if (!file) return;
              try {
                const rawText = await file.text();
                const parsed = JSON.parse(rawText);
                if (parsed && parsed.type === 'service_account' && parsed.private_key && parsed.client_email) {
                  snapshotGdriveDraft();
                  gdriveDraft.serviceAccountJson = rawText;
                  renderGoogleDrivePanel({ preserveDom: false });
                  toast('已识别 Service Account JSON', parsed.client_email, 'ok', 2800);
                } else {
                  const cfg = parsed.installed || parsed.web || parsed;
                  const cid = String(cfg.client_id || cfg.clientId || '').trim();
                  const csec = String(cfg.client_secret || cfg.clientSecret || '').trim();
                  if (!cid) throw new Error('JSON 中未找到 client_id 或 service_account 字段');
                  snapshotGdriveDraft();
                  gdriveDraft.clientId = cid;
                  if (csec) gdriveDraft.clientSecret = csec;
                  renderGoogleDrivePanel({ preserveDom: false });
                  toast('已导入 Google OAuth 凭据', '点击「打开 Google 官方安全授权页」完成授权', 'ok', 2800);
                }
              } catch (err) {
                toast('解析 JSON 失败', err.message || '请确认导入的是 Google Cloud 官方下载的凭据 JSON', 'error', 4200);
              }
              e.target.value = '';
            }
          });

          m.addEventListener('click', async (e) => {
            const gdModeBtn = e.target.closest('[data-gd-mode]');
            if (gdModeBtn) {
              snapshotGdriveDraft();
              gdriveMode = gdModeBtn.dataset.gdMode === 'advanced' ? 'advanced' : 'quick';
              renderGoogleDrivePanel({ preserveDom: false });
              if (gdriveMode === 'quick') probeRcloneEnv(false);
              return;
            }
            const gdAct = e.target.closest('[data-gd]');
            if (gdAct) {
              const act = gdAct.dataset.gd;
              if (act === 'rclone-recheck') {
                await probeRcloneEnv(true);
                return;
              }
              if (act === 'rclone-install') {
                if (rcloneEnv.installing) return;
                rcloneEnv = { ...rcloneEnv, installing: true, error: '' };
                renderGoogleDrivePanel({ preserveDom: true });
                try {
                  const res = await post('/pool/google-rclone/auto-install', {}, { timeout: 180000 });
                  if (modalClosed) return;
                  if (res && res.ok === false) {
                    throw new Error(res.message || res.error || '自动下载官方组件未成功');
                  }
                  applyRcloneEnvPayload({ ...(res || {}), installed: true });
                  renderGoogleDrivePanel({ preserveDom: true });
                  toast('官方授权组件已就绪', rcloneEnv.version ? `rclone ${rcloneEnv.version} 已存放于工坊私有目录` : '请继续点击第 2 步一键打开 Google 登录', 'ok', 3600);
                } catch (err) {
                  if (modalClosed) return;
                  rcloneEnv = { ...rcloneEnv, installing: false, error: err?.message || '自动下载官方组件失败，请检查网络或切换方式二' };
                  renderGoogleDrivePanel({ preserveDom: true });
                  toastError(err, '自动准备官方组件失败');
                }
                return;
              }
              if (act === 'rclone-cancel') {
                stopGdrivePolling();
                rcloneAuth = { sessionId: '', authUrl: '', phase: 'idle', message: '', error: '' };
                renderGoogleDrivePanel({ preserveDom: true });
                return;
              }
              if (act === 'rclone-auth') {
                snapshotGdriveDraft();
                if (!rcloneEnv.installed) {
                  toast('请先完成第 1 步', '先点击「一键自动准备官方组件」再打开 Google 登录', 'warn', 2800);
                  return;
                }
                stopGdrivePolling();
                rcloneAuth = { sessionId: '', authUrl: '', phase: 'starting', message: '正在启动官方授权会话并打开 Google 登录页…', error: '' };
                renderGoogleDrivePanel({ preserveDom: true });
                try {
                  const res = await post('/pool/google-rclone/authorize', {
                    accountName: (nameInput.value || '').trim() || 'Google Drive 冷备通道',
                    baseDir: (gdriveDraft.baseDir || 'HeyangPan_ColdBackup').trim() || 'HeyangPan_ColdBackup',
                    accountId: editing ? acc.id : undefined,
                  }, { timeout: 30000 });
                  if (modalClosed) return;
                  const sess = (res && res.session && typeof res.session === 'object') ? res.session : res;
                  const sessionId = String(pick(sess, 'sessionId', 'id') || pick(res, 'sessionId', 'id') || '');
                  const authUrl = safeExternalUrl(pick(sess, 'authUrl', 'url', 'authorizeUrl') || pick(res, 'authUrl', 'url', 'authorizeUrl'));
                  const initPhase = String(pick(sess, 'status', 'state', 'phase') || '').toLowerCase();
                  if (['succeeded', 'success', 'completed', 'done', 'saved'].includes(initPhase) || res?.completed === true || res?.account) {
                    await handleLoginSuccess(res);
                    return;
                  }
                  if (!sessionId) throw new Error(pick(res, 'message', 'error') || '未获取到官方授权会话 ID');
                  rcloneAuth = {
                    sessionId,
                    authUrl,
                    phase: 'waiting',
                    message: pick(sess, 'message') || '已拉起 Google 官方登录页，请在浏览器选择账号并点击「允许」…',
                    error: '',
                  };
                  renderGoogleDrivePanel({ preserveDom: true });
                  if (authUrl) {
                    try { window.open(authUrl, '_blank', 'noopener,noreferrer'); } catch { /* 界面自带手动按钮 */ }
                  }
                  rclonePollTimer = setInterval(async () => {
                    if (modalClosed || !rcloneAuth.sessionId || rclonePolling) return;
                    rclonePolling = true;
                    try {
                      const st = await get('/pool/google-rclone/status', { sessionId: rcloneAuth.sessionId }, { timeout: 10000, allowFail: true });
                      if (modalClosed) return;
                      const stSess = (st && st.session && typeof st.session === 'object') ? st.session : st;
                      const phase = String(pick(stSess, 'status', 'state', 'phase') || '').toLowerCase();
                      const nextAuthUrl = safeExternalUrl(pick(stSess, 'authUrl', 'url', 'authorizeUrl') || pick(st, 'authUrl', 'url'));
                      const nextMsg = String(pick(stSess, 'message') || '');
                      if (['succeeded', 'success', 'completed', 'done', 'saved'].includes(phase) || st?.completed === true || st?.account) {
                        stopGdrivePolling();
                        await handleLoginSuccess(st);
                        return;
                      }
                      if (['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(phase)) {
                        stopGdrivePolling();
                        rcloneAuth = { sessionId: '', authUrl: '', phase: 'idle', message: '', error: pick(stSess, 'error', 'message') || pick(st, 'error', 'message') || 'Google 登录授权未完成，请重试' };
                        renderGoogleDrivePanel({ preserveDom: true });
                        return;
                      }
                      if ((nextAuthUrl && nextAuthUrl !== rcloneAuth.authUrl) || (nextMsg && nextMsg !== rcloneAuth.message)) {
                        const firstGotUrl = Boolean(nextAuthUrl && !rcloneAuth.authUrl);
                        rcloneAuth = { ...rcloneAuth, authUrl: nextAuthUrl || rcloneAuth.authUrl, message: nextMsg || rcloneAuth.message };
                        renderGoogleDrivePanel({ preserveDom: true });
                        if (firstGotUrl) {
                          try { window.open(nextAuthUrl, '_blank', 'noopener,noreferrer'); } catch { /* 忽略拦截 */ }
                        }
                      }
                    } catch { /* 忽略单次轮询抖动 */ }
                    finally { rclonePolling = false; }
                  }, 1500);
                } catch (err) {
                  if (modalClosed) return;
                  rcloneAuth = { sessionId: '', authUrl: '', phase: 'idle', message: '', error: err?.message || '启动 Google 官方授权失败' };
                  renderGoogleDrivePanel({ preserveDom: true });
                  toastError(err, '启动 Google 官方授权失败');
                }
                return;
              }
              if (act === 'import-json') {
                browserSlot.querySelector('[data-gd-json-file]')?.click();
                return;
              }
              if (act === 'copy-callback') {
                const cbUrl = gdAct.dataset.cbUrl || `http://127.0.0.1:${Number(location.port || 43120) || 43120}/api/pool/google-oauth/callback`;
                const ok = await copyText(cbUrl);
                toast(ok ? '回调地址已复制' : '复制失败', ok ? '粘贴到 Google Cloud「已获授权的重定向 URI」即可' : cbUrl, ok ? 'ok' : 'warn', 2800);
                return;
              }
              if (act === 'cancel-oauth') {
                stopGdrivePolling();
                gdriveOAuth = { sessionId: '', authUrl: '', phase: 'idle', message: '', error: '' };
                renderGoogleDrivePanel();
                return;
              }
              if (act === 'start-oauth') {
                snapshotGdriveDraft();
                const clientId = (gdriveDraft.clientId || '').trim();
                const clientSecret = (gdriveDraft.clientSecret || '').trim();
                const baseDir = (gdriveDraft.baseDir || 'HeyangPan_ColdBackup').trim();
                if (!clientId) {
                  toast('请先填写 Google Cloud Client ID', '或点击上方「导入 credentials.json」一键填入', 'warn', 3200);
                  return;
                }
                stopGdrivePolling();
                gdriveOAuth = { sessionId: '', authUrl: '', phase: 'starting', message: '正在创建 Google 官方 OAuth 2.0 PKCE 授权会话…', error: '' };
                renderGoogleDrivePanel();
                try {
                  const res = await post('/pool/google-oauth/start', {
                    clientId,
                    clientSecret,
                    accountName: (nameInput.value || '').trim() || 'Google Drive 冷备通道',
                    baseDir,
                    accountId: editing ? acc.id : undefined,
                  }, { timeout: 20000 });
                  const authUrl = safeExternalUrl(pick(res, 'authUrl', 'url', 'authorizeUrl'));
                  const sessionId = String(pick(res, 'sessionId', 'session.sessionId', 'id') || '');
                  if (!authUrl || !sessionId) throw new Error(pick(res, 'message', 'error') || '未获取到 Google 官方授权地址');
                  gdriveOAuth = { sessionId, authUrl, phase: 'waiting', message: '已打开 Google 官方安全授权页，请完成登录并同意授权…', error: '' };
                  renderGoogleDrivePanel();
                  try { window.open(authUrl, '_blank', 'noopener,noreferrer'); } catch { /* 忽略拦截，界面有手动链接 */ }
                  gdrivePollTimer = setInterval(async () => {
                    if (modalClosed || !gdriveOAuth.sessionId || gdrivePolling) return;
                    gdrivePolling = true;
                    try {
                      const st = await get('/pool/google-oauth/status', { sessionId: gdriveOAuth.sessionId }, { timeout: 10000, allowFail: true });
                      const sess = (st && st.session && typeof st.session === 'object') ? st.session : st;
                      const phase = String(pick(sess, 'status', 'state', 'phase') || '').toLowerCase();
                      if (['succeeded', 'success', 'completed', 'done', 'saved'].includes(phase) || st?.completed === true || st?.account) {
                        stopGdrivePolling();
                        await handleLoginSuccess(st);
                        return;
                      }
                      if (['failed', 'error', 'cancelled', 'expired'].includes(phase)) {
                        stopGdrivePolling();
                        gdriveOAuth = { sessionId: '', authUrl: '', phase: 'idle', message: '', error: pick(sess, 'error', 'message') || pick(st, 'error', 'message') || 'Google 授权未完成，请重试' };
                        renderGoogleDrivePanel();
                      }
                    } catch { /* 忽略单次轮询抖动 */ }
                    finally { gdrivePolling = false; }
                  }, 1500);
                } catch (err) {
                  gdriveOAuth = { sessionId: '', authUrl: '', phase: 'idle', message: '', error: err?.message || '启动 Google OAuth 授权失败' };
                  renderGoogleDrivePanel();
                  toastError(err, '启动 Google 官方授权失败');
                }
                return;
              }
            }
            const copyBtn = e.target.closest('[data-copy-guide-cmd]');
            if (copyBtn) {
              const ok = await copyText(copyBtn.dataset.copyGuideCmd);
              toast(ok ? '命令已复制' : '复制失败', ok ? '切到目标网盘页按 F12 → Console 粘贴回车即可' : '', ok ? 'ok' : 'warn', 2200);
              return;
            }
            const bl = e.target.closest('[data-bl]');
            if (!bl) return;
            const act = bl.dataset.bl;
            if (act === 'zoom-qr') {
              if (!qrState.dataUrl) return;
              openModal({
                title: `${currentGuide().name} · 高清官方扫码画面`,
                icon: 'qrCode',
                body: `<div style="display:flex;flex-direction:column;align-items:center;gap:12px">
                  <div class="qr-zoom-wrap"><img src="${esc(qrState.dataUrl)}" alt="官方登录二维码高清放大" /></div>
                  <div class="muted small">请使用「${esc(currentGuide().name)}」手机 App 扫一扫登录，扫码后可关闭此放大窗等待自动提取。</div>
                </div>`,
                foot: `<button type="button" class="btn primary" data-close>关闭放大</button>`,
              });
              return;
            }
            if (act === 'start') {
              const pv = sel.value;
              const d = formData(form);
              const label = nameInput.value.trim() || `${panInfo(pv).short}账号`;
              qrState = { loading: true, dataUrl: '', updatedAt: '', pageUrl: '', error: '' };
              loginState = { phase: 'starting', message: '正在拉起可见桌面官方登录窗并同步二维码…', detail: '请稍候，系统将创建干净临时窗口并自动置顶', error: '' };
              renderBrowserLogin();
              try {
                const r = await browserLoginApi.start({
                  provider: pv,
                  label,
                  name: label,
                  accountId: editing ? acc.id : undefined,
                  role: d.role || 'promo',
                  tier: d.tier,
                  weight: d.weight,
                  minFreeBytes: Math.round(Number(d.minFreeGiB || 0) * 1073741824),
                });
                activeSessionId = String(pick(r, 'sessionId', 'id', 'session.id') || '');
                if (!activeSessionId) {
                  await applyStatusPayload(r);
                  return;
                }
                const isolated = readDesktopIsolated(r, false);
                loginState = {
                  phase: 'waiting',
                  message: pick(r, 'message') || (isolated ? `已加载「${panInfo(pv).name}」官方登录二维码，请用手机扫描左侧二维码登录…` : `已拉起「${panInfo(pv).name}」官方登录窗口，请用手机扫码登录…`),
                  detail: '登录成功后自动写入 AES-256-GCM 凭据保险箱并探测真实容量',
                  error: '',
                  desktopIsolated: isolated,
                };
                renderBrowserLogin();
                startPolling();
              } catch (err) {
                activeSessionId = '';
                qrState = { loading: false, dataUrl: '', updatedAt: '', pageUrl: '', error: '' };
                loginState = { phase: 'idle', message: '', detail: '', error: err.message || '启动本机浏览器失败，请确认本机已安装 Edge 或 Chrome，或改用方式二手动粘贴。', desktopIsolated: false };
                renderBrowserLogin();
              }
            } else if (act === 'focus') {
              if (!activeSessionId) return;
              await busy(bl, async () => {
                try {
                  const r = await browserLoginApi.focus(activeSessionId);
                  const isolated = readDesktopIsolated(r, loginState.desktopIsolated);
                  if (isolated !== loginState.desktopIsolated) {
                    loginState.desktopIsolated = isolated;
                    updateScanLiveNodes();
                  }
                  if (r && r.ok === false) toast('置顶提示', pick(r, 'message', 'error') || '未能将桌面窗口置顶，可直接扫描左侧实时二维码', 'warn', 3200);
                  else if (isolated) toast('后台隔离会话提示', '当前服务运行在后台隔离会话中，请直接扫描左侧实时高清二维码登录', 'info', 3600);
                  else toast('已置顶官方登录窗口', '已将桌面浏览器窗口切换至最前台', 'ok', 2200);
                } catch (err) { toastError(err, '置顶窗口失败'); }
              });
            } else if (act === 'refresh-qr') {
              if (!activeSessionId) return;
              await busy(bl, () => fetchQrOnce(true));
            } else if (act === 'extract') {
              if (!activeSessionId || loginState.phase === 'extracting') return;
              const pv = sel.value;
              const label = nameInput.value.trim() || `${panInfo(pv).short}账号`;
              loginState = {
                ...loginState,
                phase: 'extracting',
                message: '正在安全提取登录态并探测真实剩余容量…',
                detail: '正在扫描官方会话 Cookie / Token 并执行真实探活，请稍候…',
                error: '',
                extractFeedback: null,
              };
              renderBrowserLogin();
              try {
                const r = await browserLoginApi.extract({
                  sessionId: activeSessionId,
                  id: activeSessionId,
                  provider: pv,
                  label,
                  name: label,
                });
                const isolated = readDesktopIsolated(r, loginState.desktopIsolated);
                const st = String(pick(r, 'status', 'state', 'phase', 'session.status') || '').toLowerCase();
                const succeeded = Boolean(
                  r && r.ok !== false && (
                    ['succeeded', 'success', 'completed', 'done', 'saved', 'imported'].includes(st)
                    || r.completed === true
                    || (r.account && st !== 'waiting' && st !== 'waiting_login')
                  )
                );
                if (succeeded) {
                  await applyStatusPayload(r);
                } else {
                  const code = String(pick(r, 'code', 'errorCode', 'session.code') || '');
                  const reason = String(pick(r, 'message', 'error', 'diagnostic', 'detail', 'session.message') || '尚未检测到完整登录态，请确认手机已点击「确认登录」且页面已进入网盘首页后重试。');
                  const tone = /FAIL|ERROR|EXPIRED|DENIED|PROBE/i.test(code) ? 'danger' : 'warn';
                  loginState = {
                    ...loginState,
                    phase: 'waiting',
                    desktopIsolated: isolated,
                    message: '尚未完成登录态提取，请查看下方诊断提示',
                    detail: '可点「刷新二维码」确认当前画面是否已进入网盘首页，再点「立即提取」',
                    error: '',
                    extractFeedback: {
                      tone,
                      code,
                      title: tone === 'danger' ? '提取 / 探活未通过' : '暂未检测到完整登录态',
                      message: reason,
                    },
                  };
                  renderBrowserLogin();
                  toast(tone === 'danger' ? '提取未通过' : '暂未检测到登录态', reason, tone === 'danger' ? 'error' : 'warn', 5600);
                }
              } catch (err) {
                const code = String(err?.payload?.code || '');
                const reason = err?.message || '提取登录态请求失败，请确认已在扫码后进入网盘首页再试。';
                loginState = {
                  ...loginState,
                  phase: 'waiting',
                  message: '本次提取未成功，请查看下方具体原因',
                  detail: '窗口与左侧二维码保持在线，你也可以随时取消改用方式二手动粘贴',
                  error: '',
                  extractFeedback: {
                    tone: 'danger',
                    code,
                    title: '立即提取失败',
                    message: reason,
                  },
                };
                renderBrowserLogin();
                toast('立即提取失败', reason, 'error', 5600);
              }
            } else if (act === 'cancel') {
              await cancelBrowserSession(false);
              renderBrowserLogin();
              toast('已取消扫码登录', '临时浏览器与目录已安全清理', 'info', 2000);
            }
          });

          syncProviderUI();
          fetchLoginGuidesMap().then((map) => {
            if (modalClosed) return;
            if (map && Object.keys(map).length) {
              guidesMap = map;
              syncProviderUI();
            }
          });

          m.querySelector('[data-save]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
            snapshotGdriveDraft();
            const d = formData(form);
            const body = {
              name: d.name || undefined,
              role: d.role,
              poolRole: d.poolRole || 'publish_share',
              xunleiKeywordDir: sel.value === 'xunlei' ? String(d.xunleiKeywordDir || '').trim() : undefined,
              tier: d.tier,
              weight: d.weight,
              minFreeBytes: Math.round(Number(d.minFreeGiB || 0) * 1073741824),
              tempDir: d.tempDir,
              tempTtlHours: d.tempTtlHours,
            };
            if (sel.value === 'google_drive' && gdriveMode === 'quick') {
              const mr = (gdriveDraft.manualRemote || '').trim();
              if (mr) {
                body.credential = mr;
              } else if (!editing) {
                toast('请点击上方第 2 步完成 Google 一键授权', '授权同意后会自动加密入池，无需手动点保存；如已有本机 rclone remote 可展开下方折叠区填写', 'warn', 4200);
                return;
              }
            } else if (sel.value === 'google_drive' && gdriveMode === 'advanced') {
              const sa = (gdriveDraft.serviceAccountJson || '').trim();
              if (sa) {
                try {
                  const parsed = JSON.parse(sa);
                  parsed.authMode = parsed.type === 'service_account' ? 'service_account' : (parsed.authMode || 'oauth2');
                  if (gdriveDraft.baseDir) parsed.baseDir = gdriveDraft.baseDir.trim();
                  body.credential = JSON.stringify(parsed);
                } catch {
                  toast('Service Account JSON 格式有误', '请粘贴完整的标准 JSON，或使用上方一键 OAuth 2.0 授权', 'warn', 3600);
                  return;
                }
              } else if (!editing) {
                toast('请先完成 Google 官方 OAuth 授权', '点击「打开 Google 官方安全授权页」，或展开粘贴 Service Account JSON', 'warn', 3600);
                return;
              }
            } else if (d.credential && d.credential.trim()) {
              body.credential = d.credential.trim();
            }
            try {
              if (editing) await patch(`/pool/accounts/${encodeURIComponent(acc.id)}`, body);
              else await post('/pool/accounts', { ...body, provider: sel.value });
              stopGdrivePolling();
              await cancelBrowserSession(true);
              toast(editing ? '账号已更新' : '账号已添加', d.name || panInfo(sel.value).name, 'ok');
              close();
              await reloadPool();
            } catch (err) { toastError(err, '保存账号失败'); }
          }));
        },
      });
    }

    /* ---------- 装载 ---------- */
    async function reloadPool() {
      try {
        overview = await get('/pool/overview');
        state.poolOverview = overview;
        ctx.refreshPool();
      } catch (err) {
        if (!overview) toastError(err, '读取号池失败');
      }
      renderTotals();
      renderMatrix();
      renderAccounts();
    }

    async function loadAll() {
      await reloadPool();
    }

    /* ---------- 事件 ---------- */
    const findAcc = (id) => accounts().find((a) => String(a.id) === String(id));
    const off = delegate(el, {
      'go-settings': () => ctx.navigate('settings'),
      'add-account': () => accountModal(null),
      'edit-account': (b) => { const a = findAcc(b.dataset.aid); if (a) accountModal(a); },
      'del-account': async (b) => {
        const a = findAcc(b.dataset.aid);
        if (!a || !(await confirmDialog({ title: '删除账号', message: `确定删除「${a.name}」吗？已加密的凭据将一并清除。`, okText: '删除', danger: true }))) return;
        try { await del(`/pool/accounts/${encodeURIComponent(a.id)}`); toast('账号已删除', a.name, 'ok'); reloadPool(); } catch (err) { toastError(err); }
      },
      probe: (b) => busy(b, async () => {
        try {
          const r = await post(`/pool/accounts/${encodeURIComponent(b.dataset.aid)}/probe`, {}, { timeout: 60000 });
          if (r && r.ok === false) toast('探活失败', r.message || '', 'error');
          else toast('探活成功', '容量与凭据状态已刷新', 'ok');
        } catch (err) { toastError(err, '探活失败'); }
        reloadPool();
      }),
      'probe-all': (b) => busy(b, async () => {
        const list = accounts().filter((a) => a.enabled && a.hasCredential);
        if (!list.length) { toast('没有可探活的账号', '请先添加并启用带凭据的账号', 'warn'); return; }
        ctx.pulse({ kind: 'probe', stage: 2, providers: [...new Set(list.map((a) => a.provider))], strength: 3 });
        try {
          const r = await post('/pool/probe-all', {}, { timeout: 120000, allowFail: true });
          const results = asList(r, 'results');
          const okCount = Number(pick(r, 'succeeded', 'okCount') ?? results.filter((x) => x.ok !== false).length);
          const totalCount = Number(pick(r, 'total', 'count') ?? (results.length || list.length));
          toast('一键全池探活完成', `${okCount}/${totalCount} 个账号状态正常`, okCount === totalCount ? 'ok' : 'warn');
        } catch {
          let ok = 0;
          await Promise.all(list.map(async (a) => {
            try { const r = await post(`/pool/accounts/${encodeURIComponent(a.id)}/probe`, {}, { timeout: 60000 }); if (!r || r.ok !== false) ok++; } catch { /* 单个失败不影响 */ }
          }));
          toast('一键全池探活完成', `${ok}/${list.length} 个账号正常`, ok === list.length ? 'ok' : 'warn');
        }
        reloadPool();
      }),
      cleanup: async (b) => {
        if (!(await confirmDialog({ title: '清理临时转存区', message: '将删除各账号临时转存目录中超过保留时长的文件，释放号池空间。确定执行吗？', okText: '立即清理', icon: 'broom' }))) return;
        busy(b, async () => {
          try {
            const r = await post('/pool/cleanup-temp', {}, { timeout: 180000 });
            const res = asList(r, 'results');
            const n = res.reduce((s, x) => s + Number(x.deletedCount || 0), 0);
            toast('临时转存区已清理', res.length ? `处理 ${res.length} 个账号，删除 ${n} 项` : (pick(r, 'message') || '已完成'), 'ok');
            reloadPool();
          } catch (err) { toastError(err, '清理失败'); }
        });
      },
      monetize: () => ctx.openMonetize && ctx.openMonetize(),
    });
    el.addEventListener('change', async (e) => {
      const t = e.target;
      if (t.matches('[data-toggle-acc]')) {
        try { await patch(`/pool/accounts/${encodeURIComponent(t.dataset.toggleAcc)}`, { enabled: t.checked }); reloadPool(); } catch (err) { t.checked = !t.checked; toastError(err); }
      }
    });

    if (overview) { renderTotals(); renderMatrix(); renderAccounts(); }
    loadAll();

    return {
      unmount() { off(); clearTimeout(highlightClearTimer); },
      refresh() { loadAll(); },
      onEvent(type) { if (type === 'pool.quota') reloadPool(); },
    };
  },
};
