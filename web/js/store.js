/**
 * 禾杨云盘工坊 · 全局状态与事件总线
 */

const listeners = new Map();

export const bus = {
  on(evt, fn) {
    if (!listeners.has(evt)) listeners.set(evt, new Set());
    listeners.get(evt).add(fn);
    return () => listeners.get(evt)?.delete(fn);
  },
  off(evt, fn) { listeners.get(evt)?.delete(fn); },
  emit(evt, payload) {
    const set = listeners.get(evt);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(payload); } catch (err) { console.warn('[禾杨云盘工坊] 事件处理异常', evt, err); }
    }
  },
};

export const SKINS = [
  { id: 'orbital', key: 'A', name: '轨道云港', en: 'Orbital Cloudport', icon: 'orbit' },
  { id: 'depot', key: 'B', name: '天工物流枢', en: 'Kinetic Depot', icon: 'crate' },
  { id: 'prism', key: 'C', name: '琉璃星图', en: 'Prism Atlas', icon: 'gem' },
];

const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 忽略 */ } },
};

const root = document.documentElement;

export const state = {
  skin: root.getAttribute('data-skin') || 'orbital',
  theme: root.getAttribute('data-theme') || 'dark',
  embed: root.getAttribute('data-embed') || '',
  health: null,
  online: false,
  isLoopback: false,
  prefs: {},
  sse: 'connecting',
  vault: { unlocked: false, available: false },
  tasks: [],
  poolOverview: null,
  agentConfig: null,
  brandKit: null,
  pushTargets: null,
  bridgeSettings: null,
  stageCompact: LS.get('heyang-pan.stageCompact', '0') === '1',
  cockpitOpen: LS.get('heyang-pan.cockpitOpen', '1') !== '0',
  cockpitFull: false,
  libraryView: LS.get('heyang-pan.libraryView', 'cards'),
};

export const persist = LS;

export function setSkin(skin, { silent = false } = {}) {
  if (!SKINS.some((s) => s.id === skin)) return;
  state.skin = skin;
  root.setAttribute('data-skin', skin);
  LS.set('heyang-pan.skin', skin);
  if (!silent) bus.emit('appearance', { skin: state.skin, theme: state.theme });
}

export function setTheme(theme, { silent = false } = {}) {
  if (theme !== 'dark' && theme !== 'light') return;
  state.theme = theme;
  root.setAttribute('data-theme', theme);
  LS.set('heyang-pan.theme', theme);
  if (!silent) bus.emit('appearance', { skin: state.skin, theme: state.theme });
}
