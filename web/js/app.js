/**
 * 禾杨云盘工坊 · 前端入口
 * 指挥带（品牌 / 动态画布 / 皮肤与明暗切换 / 驾驶舱 / 私密隔舱）+ 四大工作舱路由 + SSE 事件中枢
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { get, put, connectEvents, onUnauthorized, setToken, getToken, API_BASE, asList } from './api.js';
import { state, bus, SKINS, setSkin, setTheme, persist } from './store.js';
import { icon, brandMark } from './icons.js';
import { $, esc, delegate, toast, openModal, debounce } from './ui.js';
import { PANS, panId, pick, isTaskActive, fmtSpeed } from './domain.js';
import { StageEngine } from './canvas-engine.js';
import { mountCockpit } from './agent.js';
import { openVault } from './vault.js';
import { openGuideModal } from './guide.js';
import discoverView from './views/discover.js';
import ingestView from './views/ingest.js';
import libraryView from './views/library.js';
import poolView from './views/pool.js';

const VIEWS = [discoverView, ingestView, libraryView, poolView];
const app = $('#app');
const deck = $('#deck');
let current = null;
let engine = null;
let cockpit = null;
let events = null;
let throughput = 0;

/* ---------------------------------------------------------------------
   指挥带：品牌、标签、控制区
   --------------------------------------------------------------------- */
const SKIN_STAGE_TITLE = {
  orbital: 'ORBITAL CLOUDPORT · 多盘航道雷达拓扑',
  depot: 'KINETIC DEPOT · 自动化分拣流水线',
  prism: 'PRISM ATLAS · 极光星图',
};

function renderBrand() {
  $('#brandMark').innerHTML = brandMark(state.skin);
  const s = SKINS.find((x) => x.id === state.skin);
  $('#brandSub').textContent = `${s ? s.en : 'Heyang CloudDrive Studio'} · 禾杨智绘`;
}

function renderTabs() {
  const tabs = $('#tabs');
  tabs.innerHTML = VIEWS.map((v) => `
    <a class="tab" role="tab" href="#${v.id}" data-tab="${v.id}" aria-selected="false" aria-controls="deck" title="${esc(v.title)}">
      ${icon(v.icon)}
      <span class="tab-no">${v.no}</span>
      <span class="tab-label"><span class="tab-label-short">${esc(v.short)}</span><span class="tab-label-long">${esc(v.long ? ` · ${v.long}` : '')}</span></span>
      <span class="tab-count" data-count="${v.id}" hidden></span>
    </a>`).join('');
}

function renderControls() {
  const el = $('#bandControls');
  el.innerHTML = `
    <div class="seg skin-seg" role="group" aria-label="世界观皮肤">
      ${SKINS.map((s) => `<button type="button" data-act="skin" data-skin="${s.id}" aria-pressed="${s.id === state.skin}" title="皮肤 ${s.key} · ${esc(s.name)}（${esc(s.en)}）"><span class="seg-key">${s.key}</span><span class="seg-label">${esc(s.name)}</span></button>`).join('')}
    </div>
    <button type="button" class="theme-toggle" data-act="theme" aria-label="切换明暗双境" title="明暗双境切换">
      <span class="knob"></span>${icon('moon', 'ico-moon')}${icon('sun', 'ico-sun')}
    </button>
    <button type="button" class="icon-btn guide-btn" data-act="guide" title="新手使用指南" aria-label="新手使用指南">${icon('help')}</button>
    <button type="button" class="icon-btn hide-mobile" data-act="stage" aria-pressed="${state.stageCompact}" title="折叠 / 展开动态引擎画布">${icon(state.stageCompact ? 'chevronDown' : 'chevronUp')}</button>
    <button type="button" class="icon-btn vault-btn" data-act="vault" title="本机私密隔舱" aria-label="本机私密隔舱" hidden>${icon('lock')}</button>
    <button type="button" class="icon-btn" data-act="cockpit" aria-pressed="false" title="AI Agent 驾驶舱" aria-label="AI Agent 驾驶舱">${icon('agent')}<span class="dot" hidden></span></button>
    <button type="button" class="icon-btn hide-mobile" data-act="cockpit-full" title="全屏 AI Agent 驾驶舱" aria-label="全屏 AI Agent 驾驶舱">${icon('maximize')}</button>`;
  syncControls();
}

function syncControls() {
  document.querySelectorAll('[data-act="skin"]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.skin === state.skin)));
  const stageBtn = document.querySelector('[data-act="stage"]');
  if (stageBtn) {
    stageBtn.setAttribute('aria-pressed', String(state.stageCompact));
    stageBtn.innerHTML = icon(state.stageCompact ? 'chevronDown' : 'chevronUp');
  }
  const ck = document.querySelector('[data-act="cockpit"]');
  if (ck) ck.setAttribute('aria-pressed', String(isCockpitOpen()));
  const vb = document.querySelector('[data-act="vault"]');
  if (vb) {
    vb.hidden = !state.isLoopback;
    vb.innerHTML = icon(state.vault.unlocked ? 'unlock' : 'lock');
    vb.setAttribute('aria-pressed', String(Boolean(state.vault.unlocked)));
    vb.title = state.vault.unlocked ? '本机私密隔舱（已解锁）' : '本机私密隔舱（已上锁）';
  }
}

function isMobile() { return window.matchMedia('(max-width: 900px)').matches; }
function isCockpitOpen() { return isMobile() ? app.classList.contains('cockpit-mobile-open') : !app.classList.contains('cockpit-closed'); }

function setCockpit(open, { full } = {}) {
  if (isMobile()) {
    app.classList.toggle('cockpit-mobile-open', open);
  } else {
    app.classList.toggle('cockpit-closed', !open);
    state.cockpitOpen = open;
    if (!state.embed) persist.set('heyang-pan.cockpitOpen', open ? '1' : '0');
  }
  if (full !== undefined) {
    state.cockpitFull = full && open;
    app.classList.toggle('cockpit-full', state.cockpitFull);
  } else if (!open) {
    state.cockpitFull = false;
    app.classList.remove('cockpit-full');
  }
  syncControls();
  bus.emit('cockpit:layout', { open, full: state.cockpitFull });
  if (open) setTimeout(() => cockpit && cockpit.focus(), 60);
}

/* ---------------------------------------------------------------------
   皮肤 / 明暗
   --------------------------------------------------------------------- */
const savePrefs = debounce(() => {
  put('/preferences', { skin: state.skin, theme: state.theme }).catch(() => { /* 离线时仅本地持久化 */ });
}, 600);

bus.on('appearance', ({ skin, theme }) => {
  renderBrand();
  syncControls();
  renderHud();
  // 等待 CSS 变量生效后再读画布色板
  requestAnimationFrame(() => engine && engine.setSkin(skin, theme));
  savePrefs();
  postToHost({ type: 'heyang-pan:appearance', skin, theme });
});

function postToHost(msg) {
  try { if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*'); } catch { /* 忽略 */ }
}

window.addEventListener('message', (ev) => {
  const d = ev.data;
  if (!d || typeof d !== 'object') return;
  if (d.type === 'heyang-pan:set-appearance' || d.type === 'heyang-pan:theme') {
    if (d.skin) setSkin(d.skin, { silent: true });
    if (d.theme) setTheme(d.theme, { silent: true });
    renderBrand();
    syncControls();
    renderHud();
    requestAnimationFrame(() => engine && engine.setSkin(state.skin, state.theme));
  }
});

/* ---------------------------------------------------------------------
   路由与分区精准定位
   --------------------------------------------------------------------- */
let pendingFocus = null;
let focusRetryTimer = null;
let focusCompensateTimer = null;

function focusSection(sectionId, toastTitle = '', toastMsg = '') {
  if (!sectionId) return;
  clearTimeout(focusRetryTimer);
  clearTimeout(focusCompensateTimer);
  let tries = 0;

  const locate = () => {
    const target = document.getElementById(sectionId);
    if (!target) {
      if (tries++ < 15) focusRetryTimer = setTimeout(locate, 55);
      return;
    }
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    clearTimeout(target._flashTimer);
    target.classList.remove('focus-flash');
    void target.offsetWidth;
    target.classList.add('focus-flash');
    target._flashTimer = setTimeout(() => target.classList.remove('focus-flash'), 2150);
    if (toastTitle) toast(toastTitle, toastMsg || '', 'ok', 2400);

    // 异步数据撑高上方区域时，做一次静默视觉居中补偿
    focusCompensateTimer = setTimeout(() => {
      const live = document.getElementById(sectionId);
      if (!live) return;
      const rect = live.getBoundingClientRect();
      const vh = window.innerHeight || document.documentElement.clientHeight;
      if (rect.top < 60 || rect.bottom > vh - 20) {
        live.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 450);
  };

  requestAnimationFrame(() => requestAnimationFrame(locate));
}

function navigateTo(id, opts = {}) {
  const { section, toastTitle, toastMsg, exitCockpitFull, closeMobileCockpit } = opts || {};
  if (exitCockpitFull && state.cockpitFull) {
    setCockpit(true, { full: false });
  }
  if (closeMobileCockpit && isMobile() && isCockpitOpen()) {
    setCockpit(false);
  }
  const targetId = VIEWS.some((v) => v.id === id) ? id : VIEWS[0].id;
  if (section) {
    pendingFocus = { tabId: targetId, sectionId: section, toastTitle, toastMsg };
  }
  const nextHash = `#${targetId}`;
  if (location.hash !== nextHash) {
    location.hash = nextHash;
  }
  // 无论 hash 是否发生变化都立即路由，保证同期定位生效
  if (current && current.id === targetId) {
    if (pendingFocus && pendingFocus.tabId === targetId) {
      const pf = pendingFocus;
      pendingFocus = null;
      focusSection(pf.sectionId, pf.toastTitle, pf.toastMsg);
    }
  } else {
    route();
  }
}

function route() {
  const id = (location.hash || '').replace(/^#\/?/, '').split('?')[0] || 'discover';
  const view = VIEWS.find((v) => v.id === id) || VIEWS[0];
  if (current && current.id === view.id) {
    if (pendingFocus && pendingFocus.tabId === view.id) {
      const pf = pendingFocus;
      pendingFocus = null;
      focusSection(pf.sectionId, pf.toastTitle, pf.toastMsg);
    }
    return;
  }
  if (current && current.inst && current.inst.unmount) {
    try { current.inst.unmount(); } catch (err) { console.warn(err); }
  }
  document.querySelectorAll('[data-tab]').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.tab === view.id)));
  deck.innerHTML = '';
  const host = document.createElement('section');
  host.className = `view view-${view.id}`;
  host.setAttribute('aria-label', view.title);
  deck.appendChild(host);
  deck.scrollTop = 0;
  current = { id: view.id, inst: null };
  try {
    current.inst = view.mount(host, ctx) || {};
  } catch (err) {
    console.error(err);
    host.innerHTML = `<div class="notice danger">${icon('alert')}<div>工作舱加载失败：${esc(err.message)}</div></div>`;
  }
  document.title = `${view.title} · 禾杨云盘工坊`;
  if (pendingFocus && pendingFocus.tabId === view.id) {
    const pf = pendingFocus;
    pendingFocus = null;
    focusSection(pf.sectionId, pf.toastTitle, pf.toastMsg);
  }
}

/* ---------------------------------------------------------------------
   HUD
   --------------------------------------------------------------------- */
function renderHud() {
  const hud = $('#stageHud');
  const active = state.tasks.filter(isTaskActive).length;
  const pans = engine ? engine.data.pans : [];
  const online = pans.filter((p) => p.online === true).length;
  const sseCls = state.sse === 'open' ? 'on' : state.sse === 'connecting' ? 'warn' : 'off';
  const sseText = state.sse === 'open' ? '引擎在线' : state.sse === 'connecting' ? '正在接入' : state.online ? '事件流重连中' : '引擎离线';
  hud.innerHTML = `
    <div class="hud-group">
      <span class="hud-title">${esc(SKIN_STAGE_TITLE[state.skin] || '')}</span>
    </div>
    <div class="hud-group right">
      <span class="hud-chip"><span class="led ${sseCls}"></span>${esc(sseText)}</span>
      <span class="hud-chip">活跃任务 <b>${active}</b></span>
      <span class="hud-chip">在线网盘 <b>${online}</b>/${pans.length}</span>
      ${throughput > 0 ? `<span class="hud-chip">吞吐 <b>${esc(fmtSpeed(throughput))}</b></span>` : ''}
    </div>`;
  const count = document.querySelector('[data-count="ingest"]');
  if (count) { count.hidden = active === 0; count.textContent = String(active); }
}

/* ---------------------------------------------------------------------
   数据装载
   --------------------------------------------------------------------- */
function defaultPans() {
  return PANS.filter((p) => !['tianyi', 'pan115'].includes(p.id)).map((p) => ({ id: p.id, short: p.short, mark: p.mark, color: p.color, kind: p.kind, online: undefined, used: 0, total: 0 }));
}

/** 从号池总览中合成画布网盘数据 */
function pansFromOverview(ov) {
  const base = defaultPans();
  if (!ov) return base;
  const providers = asList(ov, 'providers', 'drives', 'pans', 'matrix');
  if (!providers.length) return base;
  const map = new Map(base.map((p) => [p.id, p]));
  for (const pv of providers) {
    const id = panId(pick(pv, 'id', 'provider', 'key', 'type'));
    // 画布只展示 8+1 核心航站楼，其余扩展测活网盘在号池矩阵中完整呈现
    if (!id || !map.has(id)) continue;
    const def = PANS.find((p) => p.id === id);
    const accounts = Number(pick(pv, 'activeCount', 'activeAccounts', 'enabledAccounts') ?? (Array.isArray(pv.accounts) ? pv.accounts.length : 0));
    const healthy = pick(pv, 'online', 'healthy', 'available', 'ready');
    const probeOnly = pv.group === 'extended_probe' || (Array.isArray(pv.capabilities) && pv.capabilities.includes('link_check_only'));
    const entry = map.get(id) || { id, short: def ? def.short : id, mark: def ? def.mark : id.slice(0, 1).toUpperCase(), color: def ? def.color : '#888', kind: def ? def.kind : 'check' };
    entry.used = Number(pick(pv, 'quotaUsedBytes', 'usedBytes', 'used') || 0);
    entry.total = Number(pick(pv, 'quotaTotalBytes', 'totalBytes', 'total') || 0);
    entry.online = healthy !== undefined ? Boolean(healthy) : accounts > 0 || probeOnly || (id === 'google' && Boolean(pick(pv, 'environment.available', 'environment.rcloneAvailable', 'environment.ok')));
    map.set(id, entry);
  }
  return [...map.values()];
}

async function loadHealth() {
  try {
    const h = await get('/health', undefined, { timeout: 8000 });
    state.health = h || {};
    state.online = true;
    state.isLoopback = Boolean(pick(h, 'isLoopback', 'loopback', 'request.isLoopback', 'isolation.loopback'));
    const unlocked = pick(h, 'isolationUnlocked', 'isolation.unlocked', 'vaultUnlocked');
    if (unlocked !== undefined) state.vault.unlocked = Boolean(unlocked);
  } catch (err) {
    state.online = false;
    state.health = null;
    if (err.status !== 401) {
      toast('引擎暂未连接', `无法访问 ${API_BASE}/health，请先启动禾杨云盘工坊本机服务（默认端口 43120）。界面已以离线模式加载。`, 'warn', 7000);
    }
  }
  syncControls();
  bus.emit('health', state.health);
}

async function loadPrefs() {
  try {
    const p = await get('/preferences');
    state.prefs = (p && (p.preferences || p)) || {};
    const qs = new URLSearchParams(location.search);
    const hasLocalSkin = persist.get('heyang-pan.skin', null) !== null;
    const hasLocalTheme = persist.get('heyang-pan.theme', null) !== null;
    const skin = qs.get('skin') || (!hasLocalSkin ? state.prefs.skin : null);
    const theme = qs.get('theme') || (!hasLocalTheme ? state.prefs.theme : null);
    if (skin && skin !== state.skin) setSkin(skin, { silent: true });
    if (theme && theme !== state.theme) setTheme(theme, { silent: true });
    renderBrand();
    syncControls();
    renderHud();
    engine && engine.setSkin(state.skin, state.theme);
    bus.emit('prefs', state.prefs);
  } catch { /* 离线 */ }
}

async function loadTasks() {
  try {
    const res = await get('/tasks', { limit: 100 });
    state.tasks = asList(res, 'tasks');
    bus.emit('tasks', state.tasks);
    updateActivity();
  } catch { /* 离线 */ }
}

async function loadPool() {
  try {
    const ov = await get('/pool/overview');
    state.poolOverview = ov;
    engine && engine.setPans(pansFromOverview(ov));
    bus.emit('pool', ov);
    renderHud();
  } catch { /* 离线 */ }
}

async function loadVaultStatus() {
  if (!state.isLoopback) return;
  try {
    const s = await get('/isolation/status');
    state.vault = { ...state.vault, ...(s || {}), unlocked: Boolean(pick(s, 'unlocked', 'isUnlocked')), available: true };
  } catch { state.vault.available = false; }
  syncControls();
  bus.emit('vault', state.vault);
}

function updateActivity() {
  const active = state.tasks.filter((t) => String(t.status || '').toLowerCase() === 'running' || ['processing', 'uploading', 'transferring'].includes(String(t.status || '').toLowerCase())).length;
  engine && engine.setActivity(Math.min(1, active / 4 + (cockpit && cockpit.running ? 0.35 : 0)));
  throughput = state.tasks.reduce((s, t) => s + (Number(pick(t, 'speed', 'bytesPerSecond', 'rate')) || 0), 0);
  renderHud();
}

/* ---------------------------------------------------------------------
   SSE 事件中枢
   --------------------------------------------------------------------- */
function eventPan(d) {
  return panId(pick(d, 'pan', 'provider', 'target', 'panId', 'drive', 'cloud', 'task.provider', 'task.target', 'data.provider'));
}

function handleEvent(type, data) {
  const d = data || {};
  switch (type) {
    case 'hello':
      if (d.isLoopback !== undefined) { state.isLoopback = Boolean(d.isLoopback); syncControls(); }
      break;
    case 'topology.pulse': {
      const pans = Array.isArray(d.pans) ? d.pans : Array.isArray(d.providers) ? d.providers : null;
      if (pans) pans.forEach((p) => engine && engine.pulse({ pan: panId(typeof p === 'string' ? p : pick(p, 'id', 'provider')), kind: d.kind || 'topology', strength: 1 }));
      else engine && engine.pulse({ pan: eventPan(d), kind: d.kind || d.type || d.stage || 'topology', strength: Number(d.strength || d.count || 1), inbound: d.direction === 'in' || d.direction === 'inbound' });
      break;
    }
    case 'task.update': {
      const t = d.task || d;
      if (t && t.id !== undefined) {
        const i = state.tasks.findIndex((x) => String(x.id) === String(t.id));
        if (i >= 0) state.tasks[i] = { ...state.tasks[i], ...t };
        else state.tasks.unshift(t);
        if (state.tasks.length > 200) state.tasks.length = 200;
        bus.emit('tasks', state.tasks);
        updateActivity();
        const st = String(t.status || '').toLowerCase();
        engine && engine.pulse({ pan: eventPan(t), kind: pick(t, 'kind', 'type', 'stage') || 'task', strength: st === 'running' ? 1 : 2 });
        if (['done', 'completed', 'success', 'succeeded'].includes(st) && d.notify !== false) {
          toast('任务完成', String(pick(t, 'title', 'name', 'label') || t.id), 'ok');
        } else if (['failed', 'error'].includes(st)) {
          toast('任务失败', String(pick(t, 'error', 'message', 'title', 'name') || t.id), 'error');
        }
      }
      break;
    }
    case 'agent.event':
      engine && engine.pulse({ pan: eventPan(d.args || d.input || d), kind: 'agent', strength: 1 });
      break;
    case 'hotfolder.detected':
      toast('热文件夹发现新资料', String(pick(d, 'path', 'name', 'file') || '已加入加工队列'), 'info');
      engine && engine.pulse({ kind: 'ingest', strength: 2 });
      break;
    case 'pool.quota':
      if (state.poolOverview && d) loadPool();
      engine && engine.pulse({ pan: eventPan(d), kind: 'quota' });
      break;
    case 'isolation.update':
      loadVaultStatus();
      break;
    default:
      break;
  }
  bus.emit('sse', { type, data: d });
  if (current && current.inst && current.inst.onEvent) {
    try { current.inst.onEvent(type, d); } catch (err) { console.warn(err); }
  }
}

/* ---------------------------------------------------------------------
   访问令牌（服务器 / NAS 部署）
   --------------------------------------------------------------------- */
let tokenModalOpen = false;
onUnauthorized(() => {
  if (tokenModalOpen) return;
  tokenModalOpen = true;
  openModal({
    title: '需要访问令牌',
    icon: 'key',
    body: `<p class="dim" style="margin-top:0">当前工坊部署在服务器或 NAS 上，已启用访问令牌鉴权。请输入部署时配置的访问令牌（仅保存在本浏览器）。</p>
      <label class="field"><span>访问令牌</span><input class="input mono" type="password" name="token" autocomplete="off" value="${esc(getToken())}" placeholder="请输入访问令牌" /></label>`,
    foot: '<button class="btn ghost" data-close>稍后</button><button class="btn primary" data-save>保存并重连</button>',
    onMount: (m, close) => {
      const save = () => {
        setToken(m.querySelector('input[name=token]').value.trim());
        close();
        boot(true);
      };
      m.querySelector('[data-save]').addEventListener('click', save);
      m.querySelector('input').addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
    },
    onClose: () => { tokenModalOpen = false; },
  });
});

/* ---------------------------------------------------------------------
   上下文
   --------------------------------------------------------------------- */
const ctx = {
  state,
  bus,
  openVault: () => openVault(ctx),
  openGuide: () => openGuideModal(ctx),
  openAgent: (prompt) => { setCockpit(true); if (prompt && cockpit) cockpit.send(prompt); },
  refreshTasks: loadTasks,
  refreshPool: loadPool,
  refreshVault: loadVaultStatus,
  pulse: (ev) => engine && engine.pulse(ev),
  navigate: navigateTo,
  focusSection,
};

/* ---------------------------------------------------------------------
   启动
   --------------------------------------------------------------------- */
async function boot(reconnect = false) {
  await loadHealth();
  await Promise.all([loadPrefs(), loadTasks(), loadPool(), loadVaultStatus()]);
  if (cockpit) cockpit.reload();
  if (reconnect && events) events.reconnect();
  if (current && current.inst && current.inst.refresh) current.inst.refresh();
}

function init() {
  renderBrand();
  renderTabs();
  renderControls();

  if (state.embed) {
    app.classList.add('cockpit-closed');
    if (state.embed === 'mcp') state.stageCompact = true;
  } else if (!state.cockpitOpen || window.innerWidth < 1100) {
    app.classList.add('cockpit-closed');
  }
  app.classList.toggle('stage-compact', state.stageCompact);

  engine = new StageEngine($('#stageCanvas'));
  engine.setPans(defaultPans());
  engine.setSkin(state.skin, state.theme);
  engine.start();

  cockpit = mountCockpit($('#cockpit'), {
    ...ctx,
    close: () => setCockpit(false),
    toggleFull: () => setCockpit(true, { full: !state.cockpitFull }),
    onRunning: (running) => {
      const dot = document.querySelector('[data-act="cockpit"] .dot');
      if (dot) dot.hidden = !running;
      updateActivity();
    },
    onFinished: () => {
      bus.emit('data:refresh');
      loadTasks();
      loadPool();
      if (current && current.inst && current.inst.refresh) current.inst.refresh();
    },
  });

  delegate(document.querySelector('.band'), {
    skin: (b) => setSkin(b.dataset.skin),
    theme: () => setTheme(state.theme === 'dark' ? 'light' : 'dark'),
    guide: () => openGuideModal(ctx),
    stage: () => {
      state.stageCompact = !state.stageCompact;
      persist.set('heyang-pan.stageCompact', state.stageCompact ? '1' : '0');
      app.classList.toggle('stage-compact', state.stageCompact);
      syncControls();
    },
    vault: () => openVault(ctx),
    cockpit: () => setCockpit(!isCockpitOpen()),
    'cockpit-full': () => setCockpit(true, { full: !state.cockpitFull }),
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.cockpitFull && !document.querySelector('.modal-backdrop')) setCockpit(true, { full: false });
    if (e.altKey && /^[1-4]$/.test(e.key)) { e.preventDefault(); location.hash = `#${VIEWS[Number(e.key) - 1].id}`; }
  });

  window.addEventListener('hashchange', route);
  route();
  renderHud();

  events = connectEvents(handleEvent, (s) => { state.sse = s; renderHud(); });
  boot();

  // 低频兜底轮询（SSE 不可用时保持数据新鲜）
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (state.sse !== 'open') { loadTasks(); if (!state.online) loadHealth(); }
  }, 15000);
  setInterval(() => { if (document.visibilityState === 'visible') loadPool(); }, 120000);
}

init();
