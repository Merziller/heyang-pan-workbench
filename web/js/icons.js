/**
 * 禾杨云盘工坊 · 自绘线性单色 SVG 图标库
 * 统一 24×24 视框、1.65px 描边、圆头圆角，随 currentColor 着色。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */

const P = {
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.4-4.4"/>',
  radar: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><path d="M12 12 18 6"/><circle cx="12" cy="12" r="1" />',
  upload: '<path d="M12 15V4"/><path d="m7.5 8.5 4.5-4.5 4.5 4.5"/><path d="M4.5 15v3a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3"/>',
  download: '<path d="M12 4v11"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M4.5 15v3a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3"/>',
  folder: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  folderScan: '<path d="M3.5 17V7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2V11"/><circle cx="16.5" cy="16" r="3"/><path d="m21 20.5-2.3-2.3"/><path d="M3.5 17a2 2 0 0 0 2 2H11"/>',
  library: '<rect x="4" y="4" width="4" height="16" rx="1"/><rect x="10" y="4" width="4" height="16" rx="1"/><path d="m16.2 5.2 3.8-1 3 15.4"/><path d="M16.2 5.2 19.6 20"/>',
  grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
  list: '<path d="M9 6.5h11M9 12h11M9 17.5h11"/><circle cx="5" cy="6.5" r=".9"/><circle cx="5" cy="12" r=".9"/><circle cx="5" cy="17.5" r=".9"/>',
  pool: '<ellipse cx="12" cy="6" rx="7.5" ry="2.8"/><path d="M4.5 6v6c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8V6"/><path d="M4.5 12v6c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8v-6"/>',
  agent: '<path d="M12 3.5 13.9 9l5.6 1.1-5.6 1.9L12 17.5 10.1 12 4.5 10.1 10.1 9z"/><path d="M18.5 15.5 19.3 18l2.2.6-2.2.8-.8 2.1-.7-2.1-2.3-.8 2.3-.6z"/>',
  bot: '<rect x="4.5" y="8" width="15" height="11" rx="3"/><path d="M12 4.5V8"/><circle cx="12" cy="3.8" r=".8"/><circle cx="9.3" cy="13.2" r="1.1"/><circle cx="14.7" cy="13.2" r="1.1"/><path d="M2.5 12.5v3M21.5 12.5v3"/>',
  lock: '<rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/><path d="M12 14.2v2.4"/>',
  unlock: '<rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 7.6-1.7"/><path d="M12 14.2v2.4"/>',
  shield: '<path d="M12 3.5 19 6v5.5c0 4.3-3 7.6-7 9-4-1.4-7-4.7-7-9V6z"/><path d="m9 12 2.2 2.2L15.5 10"/>',
  shieldOff: '<path d="M12 3.5 19 6v5.5c0 4.3-3 7.6-7 9-4-1.4-7-4.7-7-9V6z"/><path d="M9.5 9.5 14.5 14.5M14.5 9.5l-5 5"/>',
  sun: '<circle cx="12" cy="12" r="3.8"/><path d="M12 2.8v2M12 19.2v2M2.8 12h2M19.2 12h2M5.5 5.5l1.4 1.4M17.1 17.1l1.4 1.4M5.5 18.5l1.4-1.4M17.1 6.9l1.4-1.4"/>',
  moon: '<path d="M19.5 14.5A7.8 7.8 0 0 1 9.5 4.5a7.8 7.8 0 1 0 10 10z"/>',
  maximize: '<path d="M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15"/>',
  minimize: '<path d="M9 4.5V9H4.5M19.5 9H15V4.5M15 19.5V15h4.5M4.5 15H9v4.5"/>',
  panelRight: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M14.5 4.5v15"/><path d="m8 10 2 2-2 2"/>',
  panelClose: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M14.5 4.5v15"/><path d="m10 10-2 2 2 2"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  minus: '<path d="M6 12h12"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4h-4"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2"/>',
  unlink: '<path d="M14.5 15.7 13 17.3a4 4 0 0 1-5.7-5.7l1.6-1.6"/><path d="M9.5 8.3 11 6.7a4 4 0 0 1 5.7 5.7L15 14"/><path d="M4 4l16 16"/>',
  heal: '<rect x="3.2" y="9" width="17.6" height="6" rx="3" transform="rotate(-45 12 12)"/><path d="M12 10.2v.01M10.2 12v.01M13.8 12v.01M12 13.8v.01"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>',
  send: '<path d="M20.5 3.5 10 14"/><path d="m20.5 3.5-6.5 17-4-6.5-6.5-4z"/>',
  play: '<path d="M7.5 5.2v13.6L19 12z"/>',
  pause: '<path d="M8.5 5.5v13M15.5 5.5v13"/>',
  retry: '<path d="M4.5 12a7.5 7.5 0 0 0 13 5.1"/><path d="M19.5 12a7.5 7.5 0 0 0-13-5.1"/><path d="M6.5 3.5v3.4h3.4M17.5 20.5v-3.4h-3.4"/>',
  stop: '<rect x="5.5" y="5.5" width="13" height="13" rx="2"/>',
  trash: '<path d="M4.5 7h15"/><path d="M9.5 7V4.8h5V7"/><path d="M6.5 7l.9 12.2a1.5 1.5 0 0 0 1.5 1.3h6.2a1.5 1.5 0 0 0 1.5-1.3L17.5 7"/><path d="M10.2 11v6M13.8 11v6"/>',
  sliders: '<path d="M5 6.5h8M17 6.5h2M5 12h3M12 12h7M5 17.5h10M19 17.5h0"/><circle cx="15" cy="6.5" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="17" cy="17.5" r="2"/>',
  filter: '<path d="M4 5.5h16l-6.2 7.3v5.2l-3.6 1.8v-7z"/>',
  zap: '<path d="M13 3 5 13.5h6.5L11 21l8-10.5h-6.5z"/>',
  cloud: '<path d="M7 18.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.5 1.5 3.8 3.8 0 0 1-.4 7.5z"/>',
  snow: '<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9"/><path d="m9.5 4.5 2.5 2 2.5-2M9.5 19.5l2.5-2 2.5 2"/>',
  drive: '<rect x="3.5" y="13" width="17" height="6.5" rx="2"/><path d="M3.5 15.5 6.5 6a2 2 0 0 1 1.9-1.5h7.2A2 2 0 0 1 17.5 6l3 9.5"/><path d="M16.5 16.3h.01M13.5 16.3h.01"/>',
  laptop: '<rect x="5" y="5" width="14" height="10" rx="1.5"/><path d="M3 18.5h18l-1.5-3.5h-15z"/>',
  monitor: '<rect x="3.5" y="4.5" width="17" height="11.5" rx="2"/><path d="M9 20h6M12 16v4"/>',
  container: '<path d="M12 3.5 20 8v8l-8 4.5L4 16V8z"/><path d="M4 8l8 4.5L20 8M12 12.5v8"/>',
  nas: '<rect x="5" y="3.5" width="14" height="17" rx="2"/><path d="M8.5 7.5h7M8.5 11h7"/><circle cx="12" cy="16" r="1.6"/>',
  server: '<rect x="4" y="4" width="16" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="16" height="6.5" rx="1.5"/><path d="M7.5 7.3h.01M7.5 16.8h.01M11 7.3h5M11 16.8h5"/>',
  alert: '<path d="M12 4 21 19.5H3z"/><path d="M12 10v4.2M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.8h.01"/>',
  okCircle: '<circle cx="12" cy="12" r="8.5"/><path d="m8.3 12.2 2.6 2.6 5-5.2"/>',
  xCircle: '<circle cx="12" cy="12" r="8.5"/><path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  film: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M7.5 4.5v15M16.5 4.5v15M3.5 9h4M3.5 15h4M16.5 9h4M16.5 15h4"/>',
  slides: '<rect x="3.5" y="4.5" width="17" height="11.5" rx="1.5"/><path d="M12 16v3.5M8.5 20h7"/><path d="M8 12.5V10M11.5 12.5V8M15 12.5v-3"/>',
  book: '<path d="M4.5 5.5c2.8-1 5.3-.8 7.5.8v13c-2.2-1.6-4.7-1.8-7.5-.8z"/><path d="M19.5 5.5c-2.8-1-5.3-.8-7.5.8v13c2.2-1.6 4.7-1.8 7.5-.8z"/>',
  doc: '<path d="M6.5 3.5h7l4 4v13h-11z"/><path d="M13.5 3.5v4h4M9 12h6M9 15.5h6"/>',
  package: '<path d="m12 3.5 8 4.2v8.6l-8 4.2-8-4.2V7.7z"/><path d="m4 7.7 8 4.3 8-4.3M12 12v8.5M8 5.6l8 4.3"/>',
  template: '<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M3.5 9h17M9.5 9v11"/>',
  archive: '<rect x="3.5" y="4.5" width="17" height="4.5" rx="1"/><path d="M5 9v9.5a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5V9"/><path d="M10 13h4"/>',
  sparkle: '<path d="M12 4v4M12 16v4M4 12h4M16 12h4M6.6 6.6l2.2 2.2M15.2 15.2l2.2 2.2M6.6 17.4l2.2-2.2M15.2 8.8l2.2-2.2"/>',
  terminal: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="m7.5 9.5 3 2.5-3 2.5M12.5 15h4"/>',
  chevronDown: '<path d="m6.5 9.5 5.5 5.5 5.5-5.5"/>',
  chevronLeft: '<path d="m14.5 6.5-5.5 5.5 5.5 5.5"/>',
  chevronRight: '<path d="m9.5 6.5 5.5 5.5-5.5 5.5"/>',
  chevronUp: '<path d="m6.5 14.5 5.5-5.5 5.5 5.5"/>',
  arrowRight: '<path d="M4.5 12h15M14 6.5l5.5 5.5-5.5 5.5"/>',
  externalLink: '<path d="M14 4.5h5.5V10"/><path d="M10.5 13.5 19.5 4.5"/><path d="M18 13.5V18a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18V7.5A1.5 1.5 0 0 1 6 6h4.5"/>',
  help: '<circle cx="12" cy="12" r="8.5"/><path d="M9.4 9.3a2.7 2.7 0 0 1 5.2.9c0 1.8-2.6 2.2-2.6 3.8"/><path d="M12 17.4h.01"/>',
  qrCode: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2.5v2.5H14zM18.5 14H20v2M14 18.5h2v1.5M18 18h2v2"/><path d="M7 7h.01M17 7h.01M7 17h.01"/>',
  importIco: '<path d="M12 3.5v11M7.5 10l4.5 4.5 4.5-4.5"/><path d="M4.5 17v1.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V17"/>',
  exportIco: '<path d="M12 14.5v-11M7.5 8 12 3.5 16.5 8"/><path d="M4.5 17v1.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V17"/>',
  wand: '<path d="m4 20 11-11"/><path d="m13.5 7.5 3 3"/><path d="M17.5 3.5v3M16 5h3M20 9.5v2M19 10.5h2M10 3.5v2M9 4.5h2"/>',
  broom: '<path d="M14.5 3.5 11 10"/><path d="M7.5 10.5h7.5l2.5 9.5H4.5z"/><path d="M8.5 15.5 8 20M12 15.5V20M15 15.5l.8 4.5"/>',
  activity: '<path d="M3.5 12h4l2.5-6.5 4 13 2.5-6.5h4"/>',
  gauge: '<path d="M4.5 17a8 8 0 1 1 15 0"/><path d="m12 13 4-4.5"/><circle cx="12" cy="13.5" r="1.3"/>',
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.6 5.4 3.6 8.5s-1.1 5.9-3.6 8.5c-2.5-2.6-3.6-5.4-3.6-8.5S9.5 6.1 12 3.5z"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8.5-8.5M16.5 6.5l2.5 2.5M14 9l2 2"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  layers: '<path d="m12 4 8.5 4.5L12 13 3.5 8.5z"/><path d="m3.5 12.5 8.5 4.5 8.5-4.5M3.5 16.5 12 21l8.5-4.5"/>',
  merge: '<circle cx="6.5" cy="5.5" r="2"/><circle cx="6.5" cy="18.5" r="2"/><circle cx="17.5" cy="12" r="2"/><path d="M6.5 7.5v9M6.5 9.5c0 2.5 3 2.5 9 2.5"/>',
  scissors: '<circle cx="6.5" cy="7" r="2.5"/><circle cx="6.5" cy="17" r="2.5"/><path d="M8.6 8.5 19.5 17M8.6 15.5 19.5 7"/>',
  flame: '<path d="M12 20.5c-3.6 0-6-2.5-6-5.8 0-3.6 3-5.5 3.5-9.2 2.6 1.6 3.6 3.8 3.8 5.8.8-.7 1.3-1.8 1.4-3 1.9 1.6 3.3 4 3.3 6.4 0 3.3-2.4 5.8-6 5.8z"/>',
  orbit: '<circle cx="12" cy="12" r="2.6"/><ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(-25 12 12)"/><circle cx="19.4" cy="8.6" r="1.2"/>',
  crate: '<rect x="3.5" y="6.5" width="17" height="13" rx="1"/><path d="M3.5 10.5h17M9.5 6.5V4.5h5v2"/><path d="M8 14.5h3"/>',
  gem: '<path d="M7 4.5h10l3.5 5L12 20 3.5 9.5z"/><path d="M3.5 9.5h17M9.5 4.5 8 9.5l4 10.5 4-10.5-1.5-5"/>',
  chat: '<path d="M5.5 5h13a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H11l-4.5 3.5V17h-1a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/>',
  user: '<circle cx="12" cy="8.5" r="3.8"/><path d="M4.5 20c1.2-3.6 4-5.5 7.5-5.5s6.3 1.9 7.5 5.5"/>',
  tool: '<path d="M14.5 6.5a4 4 0 0 0 5 5L12 19a2.1 2.1 0 0 1-3-3l7.5-7.5"/><path d="M14.5 6.5 17 4l3 3-2.5 2.5"/>',
  more: '<circle cx="5.5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="18.5" cy="12" r="1"/>',
  signal: '<path d="M5 19.5v-3M9.7 19.5v-6.5M14.3 19.5v-10M19 19.5V5"/>',
  brain: '<path d="M9 4.5a3 3 0 0 0-3 3 3 3 0 0 0-1.5 5.3A3.2 3.2 0 0 0 8 18.5a2.5 2.5 0 0 0 4 .5V6a2.5 2.5 0 0 0-3-1.5z"/><path d="M15 4.5a3 3 0 0 1 3 3 3 3 0 0 1 1.5 5.3 3.2 3.2 0 0 1-3.5 5.7 2.5 2.5 0 0 1-4 .5"/>',
  database: '<ellipse cx="12" cy="6" rx="7" ry="2.5"/><path d="M5 6v12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V6M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>',
  route: '<circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M8 18h7.5a3 3 0 0 0 0-6h-7a3 3 0 0 1 0-6H16"/>',
  hash: '<path d="M9.5 4 8 20M16 4l-1.5 16M4.5 9h15.5M4 15h15.5"/>',
  tag: '<path d="M3.5 12.3V4.5h7.8l9.2 9.2-7.8 7.8z"/><circle cx="8" cy="9" r="1.4"/>',
  rocket: '<path d="M14.5 4.5c3-1 5-1 5-1s0 2-1 5L13 14l-3-3z"/><path d="M10 11 6.5 10 4 12.5l3.5 1M13 14l1 3.5 2.5-2.5-1-3.5"/><path d="M7 17c-1.5.5-2.5 2.5-2.5 2.5S6.5 18.5 7 17z"/>',
  power: '<path d="M12 3.5V11"/><path d="M7 6.5a7 7 0 1 0 10 0"/>',
  wifi: '<path d="M3.5 9a12 12 0 0 1 17 0M6.5 12.3a7.7 7.7 0 0 1 11 0M9.5 15.5a3.4 3.4 0 0 1 5 0"/><circle cx="12" cy="18.6" r=".9"/>',
  smartphone: '<rect x="6.5" y="3" width="11" height="18" rx="2.2"/><path d="M10.5 6h3M12 17.5h.01"/>',
  bell: '<path d="M6.5 15.5V10a5.5 5.5 0 0 1 11 0v5.5l1.8 2H4.7z"/><path d="M9.8 19.5a2.4 2.4 0 0 0 4.4 0"/>',
  folderPlus: '<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.5 13.5h5"/>',
  edit: '<path d="M15.5 5.5 18.5 8.5 8.5 18.5H5.5v-3z"/><path d="m13.5 7.5 3 3"/>',
  arrowUp: '<path d="M12 19V5M6.5 10.5 12 5l5.5 5.5"/>',
  arrowDown: '<path d="M12 5v14M6.5 13.5 12 19l5.5-5.5"/>',
  hardDrive: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 14h17"/><circle cx="8" cy="16.8" r=".8"/><circle cx="11.5" cy="16.8" r=".8"/>',
  telegram: '<path d="M20.5 4.5 3.5 11.2l5.8 2 2.2 6.3 3.4-3.7 4.4 3.2z"/><path d="M9.3 13.2 20.5 4.5"/>',
  coins: '<circle cx="9.5" cy="9.5" r="5.5"/><path d="M9.5 7v5M8 8.3h3"/><path d="M15.1 9.8a5.5 5.5 0 1 1-5.3 9.2"/>',
  award: '<circle cx="12" cy="8.5" r="5"/><path d="m9 12.8-1.2 7.2 4.2-2.2 4.2 2.2-1.2-7.2"/>',
  paperclip: '<path d="m19.5 11.5-7.8 7.8a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.6 1.6 0 0 1-2.3-2.3l7.4-7.4"/>',
  image: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="9.5" r="1.5"/><path d="m20.5 15.5-4.8-4.5-6.2 6-2.5-2.3-3.5 3.3"/>',
};

/** 输出 SVG 图标字符串 */
export function icon(name, cls = '') {
  const body = P[name] || P.info;
  return `<svg class="ico ${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${body}</svg>`;
}

export const ICON_NAMES = Object.keys(P);

/** 复选框内勾 / 半选标记 */
export const CHECK_MARKS = '<svg class="ck-on" viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg><svg class="ck-mid" viewBox="0 0 24 24"><path d="M6 12h12"/></svg>';

/**
 * 品牌徽标：随皮肤切换世界观
 * - orbital：轨道云港 —— 云体被椭圆航道环绕，信标卫星
 * - depot：天工物流枢 —— 切角集装箱与分拣箭头
 * - prism：琉璃星图 —— 多面棱镜与星点
 */
export function brandMark(skin) {
  if (skin === 'depot') {
    return `<svg viewBox="0 0 40 40" fill="none" stroke-linecap="square" stroke-linejoin="miter">
      <path d="M4 4h26l6 6v26H4z" fill="var(--accent)" stroke="none"/>
      <path d="M10 15h20M10 21h20M10 27h12" stroke="var(--on-accent)" stroke-width="2.4"/>
      <path d="m25 25 4 2-4 2" stroke="var(--on-accent)" stroke-width="2.2"/>
      <text x="6.5" y="11.5" font-family="var(--font-mono)" font-size="5.5" font-weight="800" fill="var(--on-accent)">HY</text>
    </svg>`;
  }
  if (skin === 'prism') {
    return `<svg viewBox="0 0 40 40" fill="none">
      <defs>
        <linearGradient id="bm-pr" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="var(--accent-2)"/>
          <stop offset=".55" stop-color="var(--accent)"/>
          <stop offset="1" stop-color="var(--cv-3)"/>
        </linearGradient>
      </defs>
      <path d="M20 3.5 34.5 12v16L20 36.5 5.5 28V12z" fill="url(#bm-pr)" opacity=".22"/>
      <path d="M20 3.5 34.5 12v16L20 36.5 5.5 28V12z" stroke="url(#bm-pr)" stroke-width="1.65"/>
      <path d="M5.5 12 20 20l14.5-8M20 20v16.5" stroke="url(#bm-pr)" stroke-width="1.65" opacity=".8"/>
      <circle cx="20" cy="20" r="2.4" fill="#fff"/>
      <circle cx="29" cy="8.5" r="1.1" fill="var(--accent-2)"/>
    </svg>`;
  }
  return `<svg viewBox="0 0 40 40" fill="none" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="20" cy="20" r="17" stroke="var(--line-2)" stroke-width="1.2" stroke-dasharray="2 3"/>
    <path d="M11.5 24.5a5 5 0 0 1 2.2-9.4 7.2 7.2 0 0 1 13.6 2.1 3.7 3.7 0 0 1-.5 7.3z" stroke="var(--accent)" stroke-width="1.8"/>
    <ellipse cx="20" cy="21" rx="16" ry="5.2" transform="rotate(-16 20 21)" stroke="var(--accent-2)" stroke-width="1.4"/>
    <circle cx="34.3" cy="16.4" r="2" fill="var(--accent-2)"/>
    <path d="M20 2v3M20 35v3M2 20h3M35 20h3" stroke="var(--accent)" stroke-width="1.2"/>
  </svg>`;
}
