/**
 * 禾杨云盘工坊 · 动态视觉引擎（Canvas 2D）
 *
 * 三套世界观渲染器：
 *  - OrbitalRenderer  轨道云港：60fps 多盘航道雷达拓扑（中枢 → 各网盘航站楼，雷达扫频、数据包沿航道穿梭、吞吐液位柱）
 *  - DepotRenderer    天工物流枢：五段自动化分拣流水线（传送带刻度、包裹脉冲、工位负载仪表、机械臂分拣）
 *  - PrismRenderer    琉璃星图：柔光流体极光光场 + 星轨连线（运行时星轨点亮流动）
 *
 * 低功耗：空闲时降至约 30fps；页面不可见 / 画布离屏时暂停；尊重 prefers-reduced-motion。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */

const TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

/* ---------------- 颜色工具 ---------------- */
const colorCache = new Map();
function parseColor(c) {
  if (colorCache.has(c)) return colorCache.get(c);
  let out = [128, 128, 128, 1];
  const s = String(c || '').trim();
  if (s.startsWith('#')) {
    let h = s.slice(1);
    if (h.length === 3) h = h.split('').map((x) => x + x).join('');
    const n = parseInt(h.slice(0, 6), 16);
    out = [(n >> 16) & 255, (n >> 8) & 255, n & 255, h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
  } else {
    const m = s.match(/rgba?\(([^)]+)\)/i);
    if (m) {
      const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      out = [p[0] || 0, p[1] || 0, p[2] || 0, p[3] === undefined ? 1 : p[3]];
    }
  }
  colorCache.set(c, out);
  return out;
}
function rgba(c, a = 1) {
  const [r, g, b, a0] = parseColor(c);
  return `rgba(${r | 0},${g | 0},${b | 0},${clamp(a * a0, 0, 1).toFixed(3)})`;
}

/** 确定性伪随机 */
function seeded(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quadPoint(x0, y0, cx, cy, x1, y1, t) {
  const u = 1 - t;
  return [u * u * x0 + 2 * u * t * cx + t * t * x1, u * u * y0 + 2 * u * t * cy + t * t * y1];
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/* =====================================================================
   渲染器基类
   ===================================================================== */
class BaseRenderer {
  constructor(engine) {
    this.e = engine;
    this.packets = [];
    this.flash = new Map();
  }
  get c() { return this.e.colors; }
  get pans() { return this.e.data.pans; }
  resize() {}
  pulse() {}
  busy() { return this.packets.length > 0; }
  /** 网盘索引 */
  indexOf(panId) {
    const i = this.pans.findIndex((p) => p.id === panId);
    return i >= 0 ? i : Math.floor(Math.random() * Math.max(1, this.pans.length));
  }
  label(ctx, text, x, y, color, size = 10, align = 'center', weight = 600) {
    ctx.font = `${weight} ${size}px ${this.e.fontMono}`;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }
}

/* =====================================================================
   A · 轨道云港：多盘航道雷达拓扑
   ===================================================================== */
class OrbitalRenderer extends BaseRenderer {
  constructor(engine) {
    super(engine);
    this.sweep = 0;
    this.history = new Array(28).fill(0.08);
    this.histTimer = 0;
    this.orbitPhase = -Math.PI / 2;
  }

  layout(w, h) {
    const compact = h < 80;
    const narrow = w < 520;
    const cx = w * 0.5;
    const cy = compact ? h / 2 : narrow ? h * 0.49 : h * 0.51;
    const rx = Math.max(40, Math.min(w * (narrow ? 0.39 : 0.36), w / 2 - (narrow ? 34 : 60)));
    const topSafe = narrow ? 28 : 30;
    const botSafe = narrow ? 28 : 42;
    const maxRy = Math.max(18, Math.min(cy - topSafe, h - botSafe - cy));
    const ry = Math.min(maxRy, h * (narrow ? 0.24 : 0.27));
    return { compact, narrow, cx, cy, rx, ry };
  }

  nodePos(i, n, L, t) {
    if (L.compact) {
      const x0 = 70;
      const x1 = this.e.w - 30;
      return [lerp(x0, x1, n <= 1 ? 0.5 : i / (n - 1)), L.cy];
    }
    const a = this.orbitPhase + (i / n) * TAU + t * 0.018;
    return [L.cx + Math.cos(a) * L.rx, L.cy + Math.sin(a) * L.ry];
  }

  lane(i, n, L, t) {
    const [x1, y1] = this.nodePos(i, n, L, t);
    if (L.compact) return { x0: 32, y0: L.cy, cx: (32 + x1) / 2, cy: L.cy, x1, y1 };
    const mx = (L.cx + x1) / 2;
    const my = (L.cy + y1) / 2;
    const dx = x1 - L.cx;
    const dy = y1 - L.cy;
    const len = Math.hypot(dx, dy) || 1;
    const bend = 0.14 * len;
    return { x0: L.cx, y0: L.cy, cx: mx - (dy / len) * bend, cy: my + (dx / len) * bend * 0.5, x1, y1 };
  }

  pulse(ev) {
    const n = this.pans.length;
    if (!n) return;
    const i = this.indexOf(ev.pan);
    const count = clamp(Math.round(ev.strength || 1), 1, 4);
    for (let k = 0; k < count; k++) {
      this.packets.push({
        lane: i,
        t: -k * 0.12,
        speed: 0.55 + Math.random() * 0.35,
        dir: ev.inbound ? -1 : 1,
        color: ev.kind === 'agent' ? this.c.c2 : ev.kind === 'warn' ? this.c.c3 : this.c.c1,
      });
    }
    this.flash.set(i, 1);
    this.history[this.history.length - 1] = clamp(this.history[this.history.length - 1] + 0.25 * count, 0, 1);
  }

  frame(ctx, t, dt) {
    const { w, h } = this.e;
    const c = this.c;
    const L = this.layout(w, h);
    const n = this.pans.length;
    const act = this.e.data.activity;

    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, w, h);

    // 背景精密刻度网格
    ctx.strokeStyle = rgba(c.line, 0.45);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0.5; x < w; x += 40) { ctx.moveTo(x, 0); ctx.lineTo(x, h); }
    for (let y = (h % 40) / 2 + 0.5; y < h; y += 40) { ctx.moveTo(0, y); ctx.lineTo(w, y); }
    ctx.stroke();

    // 底部刻度尺
    ctx.strokeStyle = rgba(c.text, 0.35);
    ctx.beginPath();
    for (let x = 0, k = 0; x < w; x += 8, k++) {
      const major = k % 10 === 0;
      ctx.moveTo(x + 0.5, h);
      ctx.lineTo(x + 0.5, h - (major ? 7 : 3));
    }
    ctx.stroke();
    if (!L.compact && !L.narrow) {
      for (let x = 0, k = 0; x < w; x += 80, k++) {
        if (k === 0) continue;
        this.label(ctx, String(k * 80).padStart(4, '0'), x, h - 13, rgba(c.text, 0.42), 8.5, 'center', 500);
      }
    }

    // 吞吐采样
    this.histTimer += dt;
    if (this.histTimer > 0.35) {
      this.histTimer = 0;
      this.history.shift();
      const base = 0.06 + act * 0.5 + this.packets.length * 0.05;
      this.history.push(clamp(base + Math.random() * 0.08, 0, 1));
    }

    if (L.compact) {
      this.frameCompact(ctx, t, dt, L);
      return;
    }

    // 轨道环
    ctx.save();
    ctx.setLineDash([2, 5]);
    for (const k of [0.38, 0.7, 1]) {
      ctx.strokeStyle = rgba(c.c1, k === 1 ? 0.28 : 0.16);
      ctx.beginPath();
      ctx.ellipse(L.cx, L.cy, L.rx * k, L.ry * k, 0, 0, TAU);
      ctx.stroke();
    }
    ctx.restore();

    // 雷达扫频
    this.sweep = (this.sweep + dt * (0.7 + act * 1.6)) % TAU;
    ctx.save();
    ctx.translate(L.cx, L.cy);
    ctx.scale(1, L.ry / L.rx);
    if (ctx.createConicGradient) {
      const g = ctx.createConicGradient(this.sweep - 1.1, 0, 0);
      g.addColorStop(0, rgba(c.c1, 0));
      g.addColorStop(0.17, rgba(c.c1, (this.e.theme === 'light' ? 0.1 : 0.2) + act * 0.15));
      g.addColorStop(0.175, rgba(c.c1, 0));
      g.addColorStop(1, rgba(c.c1, 0));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, L.rx, 0, TAU);
      ctx.fill();
    }
    ctx.strokeStyle = rgba(c.c1, 0.75);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(Math.cos(this.sweep) * L.rx, Math.sin(this.sweep) * L.rx);
    ctx.stroke();
    ctx.restore();

    // 航道
    for (let i = 0; i < n; i++) {
      const p = this.pans[i];
      const ln = this.lane(i, n, L, t);
      const f = this.flash.get(i) || 0;
      ctx.strokeStyle = p.online === false ? rgba(c.text, 0.18) : rgba(p.kind === 'cold' ? c.c2 : c.c1, 0.16 + f * 0.6);
      ctx.lineWidth = 1 + f * 1.2;
      if (p.kind === 'cold') ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(ln.x0, ln.y0);
      ctx.quadraticCurveTo(ln.cx, ln.cy, ln.x1, ln.y1);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 数据包
    this.drawPackets(ctx, dt, L, t);

    // 航站楼
    for (let i = 0; i < n; i++) this.drawTerminal(ctx, i, n, L, t, dt);

    // 中枢
    this.drawHub(ctx, L, t, act);

    // 吞吐液位柱（左下）
    if (w >= 760) this.drawHistogram(ctx, 18, h - 22, Math.min(150, w * 0.1), Math.min(34, h * 0.24));
  }

  drawPackets(ctx, dt, L, t) {
    const n = this.pans.length;
    const keep = [];
    for (const pk of this.packets) {
      pk.t += dt * pk.speed;
      if (pk.t > 1.02) { this.flash.set(pk.lane, 1); continue; }
      keep.push(pk);
      if (pk.t < 0) continue;
      const ln = this.lane(pk.lane % Math.max(1, n), n, L, t);
      for (let k = 5; k >= 0; k--) {
        const tt = clamp(pk.t - k * 0.025, 0, 1);
        const u = pk.dir > 0 ? tt : 1 - tt;
        const [x, y] = quadPoint(ln.x0, ln.y0, ln.cx, ln.cy, ln.x1, ln.y1, u);
        ctx.fillStyle = rgba(pk.color, k === 0 ? 1 : 0.5 - k * 0.08);
        ctx.beginPath();
        ctx.arc(x, y, k === 0 ? 2.6 : 2 - k * 0.25, 0, TAU);
        ctx.fill();
        if (k === 0) {
          ctx.fillStyle = rgba(pk.color, 0.22);
          ctx.beginPath();
          ctx.arc(x, y, 7, 0, TAU);
          ctx.fill();
        }
      }
    }
    this.packets = keep;
  }

  drawTerminal(ctx, i, n, L, t, dt) {
    const c = this.c;
    const p = this.pans[i];
    const [x, y] = this.nodePos(i, n, L, t);
    let f = this.flash.get(i) || 0;
    if (f > 0) { f = Math.max(0, f - dt * 1.4); this.flash.set(i, f); }
    const off = p.online === false;
    const usage = p.total > 0 ? clamp(p.used / p.total, 0, 1) : -1;
    const ring = off ? rgba(c.text, 0.5) : usage > 0.92 ? c.c3 : p.kind === 'cold' ? c.c2 : c.c1;

    if (f > 0) {
      ctx.fillStyle = rgba(ring, 0.25 * f);
      ctx.beginPath();
      ctx.arc(x, y, 12 + f * 8, 0, TAU);
      ctx.fill();
    }
    ctx.fillStyle = rgba(c.bg, 0.92);
    ctx.strokeStyle = rgba(ring, 0.9);
    ctx.lineWidth = 1.3;
    if (p.kind === 'cold') {
      // 深空冷备母舰：六边形
      ctx.beginPath();
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * TAU + Math.PI / 6;
        const px = x + Math.cos(a) * 11;
        const py = y + Math.sin(a) * 11;
        k ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.save();
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = rgba(c.c2, 0.5);
      ctx.beginPath();
      ctx.arc(x, y, 16, t * 0.4, t * 0.4 + TAU * 0.75);
      ctx.stroke();
      ctx.restore();
    } else {
      roundRect(ctx, x - 9, y - 9, 18, 18, 4);
      ctx.fill();
      ctx.stroke();
    }
    this.label(ctx, p.mark, x, y + 0.5, off ? rgba(c.text, 0.6) : ring, 9.5, 'center', 800);

    // 标签与液位（预留顶部与底部刻度安全区，防止裁切或与刻度数字/中枢重叠）
    const { h } = this.e;
    const minY = 10;
    const maxY = h - (L.narrow ? 12 : 22) - (usage >= 0 ? 11 : 0);
    const gap = p.kind === 'cold' ? 19 : L.narrow ? 15 : 17;
    let below = y > L.cy - 2;
    let ly = below ? y + gap : y - gap;
    if (below && ly > maxY) {
      const alt = y - gap;
      if (alt >= minY) { below = false; ly = alt; }
      else ly = maxY;
    } else if (!below && ly < minY) {
      ly = minY;
    }
    this.label(ctx, p.short, x, ly, rgba(c.text, off ? 0.5 : 0.95), L.narrow ? 9 : 9.5, 'center', 600);
    if (usage >= 0) {
      const bw = 26;
      const by = below ? Math.min(h - (L.narrow ? 11 : 21), ly + 8) : Math.max(4, ly - 10);
      ctx.fillStyle = rgba(c.line, 1);
      ctx.fillRect(x - bw / 2, by, bw, 3);
      ctx.fillStyle = usage > 0.92 ? c.c3 : p.kind === 'cold' ? c.c2 : c.c1;
      ctx.fillRect(x - bw / 2, by, bw * usage, 3);
    }
  }

  drawHub(ctx, L, t, act) {
    const c = this.c;
    const { cx, cy } = L;
    const breathe = 0.5 + 0.5 * Math.sin(t * 2.2);
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, 34);
    g.addColorStop(0, rgba(c.c1, 0.35 + act * 0.3));
    g.addColorStop(1, rgba(c.c1, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, 34, 0, TAU);
    ctx.fill();

    // 旋转刻度环
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(t * 0.35);
    ctx.strokeStyle = rgba(c.c1, 0.7);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let k = 0; k < 36; k++) {
      const a = (k / 36) * TAU;
      const r0 = k % 9 === 0 ? 13 : 16;
      ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      ctx.lineTo(Math.cos(a) * 18, Math.sin(a) * 18);
    }
    ctx.stroke();
    ctx.restore();

    ctx.strokeStyle = rgba(c.c2, 0.8);
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cx, cy, 8 + breathe * 1.5, 0, TAU);
    ctx.stroke();
    ctx.fillStyle = c.c2;
    ctx.beginPath();
    ctx.arc(cx, cy, 3.2, 0, TAU);
    ctx.fill();

    // 十字准星
    ctx.strokeStyle = rgba(c.c1, 0.55);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - 28, cy); ctx.lineTo(cx - 21, cy);
    ctx.moveTo(cx + 21, cy); ctx.lineTo(cx + 28, cy);
    ctx.moveTo(cx, cy - 28); ctx.lineTo(cx, cy - 21);
    ctx.moveTo(cx, cy + 21); ctx.lineTo(cx, cy + 28);
    ctx.stroke();
  }

  drawHistogram(ctx, x, yBottom, w, hMax) {
    const c = this.c;
    const n = this.history.length;
    const bw = w / n;
    for (let i = 0; i < n; i++) {
      const v = this.history[i];
      const bh = Math.max(1.5, v * hMax);
      ctx.fillStyle = rgba(i === n - 1 ? c.c2 : c.c1, 0.25 + 0.6 * (i / n));
      ctx.fillRect(x + i * bw, yBottom - bh, Math.max(1, bw - 1.5), bh);
    }
    this.label(ctx, 'THROUGHPUT', x, yBottom - hMax - 7, rgba(c.text, 0.6), 8, 'left', 600);
  }

  frameCompact(ctx, t, dt, L) {
    const c = this.c;
    const n = this.pans.length;
    const { w } = this.e;
    const y = L.cy;
    ctx.strokeStyle = rgba(c.c1, 0.3);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(32, y);
    ctx.lineTo(w - 20, y);
    ctx.stroke();
    // 扫描线
    const sx = 32 + ((t * 120) % (w - 52));
    const g = ctx.createLinearGradient(sx - 60, 0, sx, 0);
    g.addColorStop(0, rgba(c.c1, 0));
    g.addColorStop(1, rgba(c.c1, 0.35));
    ctx.fillStyle = g;
    ctx.fillRect(sx - 60, y - 9, 60, 18);
    // 中枢
    ctx.fillStyle = c.c2;
    ctx.beginPath();
    ctx.arc(32, y, 4, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = rgba(c.c1, 0.7);
    ctx.beginPath();
    ctx.arc(32, y, 8 + Math.sin(t * 3) * 1.5, 0, TAU);
    ctx.stroke();
    this.drawPackets(ctx, dt, L, t);
    for (let i = 0; i < n; i++) {
      const p = this.pans[i];
      const [x] = this.nodePos(i, n, L, t);
      let f = this.flash.get(i) || 0;
      if (f > 0) { f = Math.max(0, f - dt * 1.4); this.flash.set(i, f); }
      ctx.fillStyle = p.online === false ? rgba(c.text, 0.4) : rgba(p.kind === 'cold' ? c.c2 : c.c1, 0.6 + f * 0.4);
      ctx.beginPath();
      ctx.arc(x, y, 3 + f * 2, 0, TAU);
      ctx.fill();
      if (w > 600) this.label(ctx, p.short, x + 7, y - 9, rgba(c.text, 0.75), 8.5, 'left', 600);
    }
  }
}

/* =====================================================================
   B · 天工物流枢：五段自动化分拣流水线
   ===================================================================== */
const DEPOT_STATIONS = [
  { code: '01', name: '搜源入料', en: 'INTAKE' },
  { code: '02', name: '合规质检', en: 'QC' },
  { code: '03', name: '去广 / 合成加工', en: 'PROCESS' },
  { code: '04', name: '多盘分拣', en: 'SORT' },
  { code: '05', name: '换链与冷备', en: 'DISPATCH' },
];
/** 事件类型 → 工位（按关键词模糊匹配） */
function kindToStation(kind) {
  const k = String(kind || '').toLowerCase();
  if (/search|discover|source|intake/.test(k)) return 0;
  if (/check|probe|compliance|health|quota/.test(k)) return 1;
  if (/clean|merge|process|ingest|scan|zip|ffmpeg|hotfolder/.test(k)) return 2;
  if (/relay|upload|transfer|sort/.test(k)) return 3;
  if (/share|link|backup|heal|cold|handoff|done|complete/.test(k)) return 4;
  return 0;
}

class DepotRenderer extends BaseRenderer {
  constructor(engine) {
    super(engine);
    this.phase = 0;
    this.load = [0.1, 0.1, 0.1, 0.1, 0.1];
    this.idleTimer = 1.2;
    this.arm = 0;
  }

  geo(w, h) {
    const compact = h < 80;
    const m = 16;
    const beltY = compact ? h / 2 + 4 : h * 0.74;
    const gap = Math.max(8, w * 0.012);
    const sw = (w - m * 2 - gap * 4) / 5;
    const top = compact ? 0 : Math.max(42, h * 0.3);
    return { compact, m, beltY, gap, sw, top, x0: 8, x1: w - 8 };
  }

  stationX(i, G) { return G.m + i * (G.sw + G.gap); }

  pulse(ev) {
    const G = this.geo(this.e.w, this.e.h);
    const st = typeof ev.stage === 'number' ? clamp(ev.stage, 0, 4) : kindToStation(ev.kind || ev.stage);
    const count = clamp(Math.round(ev.strength || 1), 1, 3);
    const pan = this.pans.length ? this.pans[this.indexOf(ev.pan)] : null;
    for (let k = 0; k < count; k++) {
      this.packets.push({
        x: this.stationX(st, G) - k * 22 + (st === 0 ? -20 : 0),
        v: 70 + Math.random() * 30,
        color: pan ? pan.color : this.c.c1,
        mark: pan ? pan.mark : '',
        sorted: st >= 3,
        rot: (Math.random() - 0.5) * 0.12,
      });
    }
    this.load[st] = clamp(this.load[st] + 0.3 * count, 0, 1);
    this.flash.set(st, 1);
  }

  frame(ctx, t, dt) {
    const { w, h } = this.e;
    const c = this.c;
    const G = this.geo(w, h);
    const act = this.e.data.activity;
    const speed = 36 + act * 70 + Math.min(this.packets.length, 8) * 6;
    this.phase = (this.phase + dt * speed) % 24;

    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, w, h);

    // 工程分栏框线
    ctx.strokeStyle = rgba(c.line, 0.9);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0.5; x < w; x += 120) { ctx.moveTo(x, 0); ctx.lineTo(x, h); }
    ctx.stroke();

    // 闲时进料
    this.idleTimer -= dt;
    if (this.idleTimer <= 0) {
      this.idleTimer = 2.6 + Math.random() * 2.4 - act * 1.5;
      if (this.packets.length < 14) this.pulse({ kind: 'search', strength: 1, pan: this.pans.length ? this.pans[Math.floor(Math.random() * this.pans.length)].id : '' });
    }

    // 工位
    if (!G.compact) {
      for (let i = 0; i < 5; i++) this.drawStation(ctx, i, G, t, dt);
    }

    // 传送带
    this.drawBelt(ctx, G, t);

    // 包裹
    const keep = [];
    for (const pk of this.packets) {
      pk.x += dt * (pk.v * 0.4 + speed * 0.6);
      const st = this.stationAt(pk.x + 6, G);
      if (st >= 0) this.load[st] = clamp(this.load[st] + dt * 0.25, 0, 1);
      if (st >= 3 && !pk.sorted) { pk.sorted = true; this.flash.set(3, 1); this.arm = 1; }
      if (pk.x > G.x1 + 20) { this.flash.set(4, 1); continue; }
      keep.push(pk);
      this.drawPackage(ctx, pk, G);
    }
    this.packets = keep;

    // 负载衰减
    for (let i = 0; i < 5; i++) this.load[i] = Math.max(0.06 + act * 0.25, this.load[i] - dt * 0.12);

    if (G.compact) {
      for (let i = 0; i < 5; i++) {
        const x = this.stationX(i, G) + G.sw / 2;
        const f = this.flash.get(i) || 0;
        ctx.fillStyle = f > 0.1 ? c.c1 : rgba(c.text, 0.5);
        ctx.fillRect(x - 3, 6, 6, 6);
        if (w > 600) this.label(ctx, `${DEPOT_STATIONS[i].code} ${DEPOT_STATIONS[i].name}`, x + 7, 9.5, rgba(c.text, 0.8), 8.5, 'left', 700);
        if (f > 0) this.flash.set(i, Math.max(0, f - dt * 1.5));
      }
    }
  }

  stationAt(x, G) {
    for (let i = 0; i < 5; i++) {
      const sx = this.stationX(i, G);
      if (x >= sx && x <= sx + G.sw) return i;
    }
    return -1;
  }

  drawStation(ctx, i, G, t, dt) {
    const c = this.c;
    const s = DEPOT_STATIONS[i];
    const x = Math.round(this.stationX(i, G)) + 0.5;
    const y = Math.round(G.top) + 0.5;
    const sw = Math.round(G.sw);
    const sh = Math.round(G.beltY - 10 - G.top);
    let f = this.flash.get(i) || 0;
    if (f > 0) { f = Math.max(0, f - dt * 1.3); this.flash.set(i, f); }
    const load = this.load[i];
    const busy = load > 0.35;

    // 切角框
    const cut = 8;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + sw - cut, y);
    ctx.lineTo(x + sw, y + cut);
    ctx.lineTo(x + sw, y + sh);
    ctx.lineTo(x, y + sh);
    ctx.closePath();
    ctx.fillStyle = rgba(c.line, 0.35 + f * 0.3);
    ctx.fill();
    ctx.strokeStyle = f > 0.05 ? rgba(c.c1, 0.5 + f * 0.5) : rgba(c.text, 0.28);
    ctx.lineWidth = 1;
    ctx.stroke();

    // 编号牌
    ctx.fillStyle = c.c1;
    ctx.fillRect(x, y, 22, 14);
    this.label(ctx, s.code, x + 11, y + 7.5, this.e.colors.onAccent, 9.5, 'center', 800);
    const narrow = sw < 120;
    this.label(ctx, narrow ? s.en : s.name, x + 28, y + 7.5, rgba(c.c2, 0.95), narrow ? 8.5 : 10.5, 'left', 700);

    // 状态灯
    const blink = busy ? (Math.sin(t * 8 + i) > 0 ? 1 : 0.35) : 1;
    ctx.fillStyle = busy ? rgba(c.c3, blink) : rgba(this.e.colors.ok, 0.9);
    ctx.beginPath();
    ctx.arc(x + sw - 14, y + 7.5 + 3, 3, 0, TAU);
    ctx.fill();

    // 负载仪表（10 段）
    if (sh > 34) {
      const segs = 10;
      const gw = Math.min(sw - 16, 140);
      const segW = (gw - (segs - 1) * 2) / segs;
      const gy = y + sh - 12;
      const lit = Math.round(load * segs);
      for (let k = 0; k < segs; k++) {
        ctx.fillStyle = k < lit ? (k >= 8 ? c.c3 : c.c1) : rgba(c.text, 0.12);
        ctx.fillRect(x + 8 + k * (segW + 2), gy, segW, 5);
      }
      if (sw > 150) this.label(ctx, `${String(Math.round(load * 100)).padStart(2, '0')}%`, x + sw - 8, gy + 2.5, rgba(c.text, 0.7), 9, 'right', 700);
    }

    // 机械臂（04 分拣）
    if (i === 3 && sh > 30) {
      this.arm = Math.max(0, this.arm - dt * 1.2);
      const bx = x + sw * 0.72;
      const by = y + 22;
      const swing = Math.sin(t * (1.2 + this.arm * 5)) * (0.25 + this.arm * 0.5);
      const a1 = Math.PI / 2 + swing;
      const l1 = Math.min(18, sh * 0.35);
      const jx = bx + Math.cos(a1) * l1;
      const jy = by + Math.sin(a1) * l1;
      const a2 = a1 - swing * 1.6;
      const l2 = Math.min(14, sh * 0.3);
      const ex = jx + Math.cos(a2) * l2;
      const ey = jy + Math.sin(a2) * l2;
      ctx.strokeStyle = rgba(c.c2, 0.85);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(bx, by); ctx.lineTo(jx, jy); ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.fillStyle = c.c1;
      ctx.fillRect(bx - 4, by - 3, 8, 4);
      ctx.beginPath();
      ctx.arc(jx, jy, 2.2, 0, TAU);
      ctx.fill();
      ctx.lineWidth = 1;
    }
  }

  drawBelt(ctx, G, t) {
    const c = this.c;
    const y = Math.round(G.beltY) + 0.5;
    const { x0, x1 } = G;
    // 轨道
    ctx.fillStyle = rgba(c.line, 0.8);
    ctx.fillRect(x0, y - 6, x1 - x0, 12);
    ctx.strokeStyle = rgba(c.text, 0.45);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x0, y - 6); ctx.lineTo(x1, y - 6);
    ctx.moveTo(x0, y + 6); ctx.lineTo(x1, y + 6);
    ctx.stroke();
    // 移动刻度
    ctx.strokeStyle = rgba(c.text, 0.35);
    ctx.beginPath();
    for (let x = x0 + this.phase; x < x1; x += 24) {
      ctx.moveTo(x, y - 5); ctx.lineTo(x - 4, y + 5);
    }
    ctx.stroke();
    // 滚轮
    if (!G.compact) {
      for (let x = x0 + 12; x < x1; x += 48) {
        ctx.strokeStyle = rgba(c.text, 0.4);
        ctx.beginPath();
        ctx.arc(x, y + 12, 3.5, 0, TAU);
        ctx.stroke();
        const a = (this.phase / 24) * TAU;
        ctx.beginPath();
        ctx.moveTo(x, y + 12);
        ctx.lineTo(x + Math.cos(a) * 3.5, y + 12 + Math.sin(a) * 3.5);
        ctx.stroke();
      }
      // 斑马警示细纹
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, y + 18, 70, 4);
      ctx.rect(x1 - 70, y + 18, 70, 4);
      ctx.clip();
      ctx.fillStyle = rgba(c.c3, 0.85);
      for (let x = x0 - 10; x < x1 + 10; x += 8) {
        ctx.beginPath();
        ctx.moveTo(x, y + 22); ctx.lineTo(x + 4, y + 18); ctx.lineTo(x + 8, y + 18); ctx.lineTo(x + 4, y + 22);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  drawPackage(ctx, pk, G) {
    const c = this.c;
    const s = G.compact ? 9 : 13;
    const y = G.beltY - 6 - s;
    ctx.save();
    ctx.translate(pk.x, y + s / 2);
    ctx.rotate(pk.rot);
    if (pk.sorted) {
      ctx.fillStyle = pk.color;
      ctx.fillRect(-s / 2, -s / 2, s, s);
      if (!G.compact && pk.mark) this.label(ctx, pk.mark, 0, 0.5, '#fff', 8, 'center', 800);
    } else {
      ctx.fillStyle = rgba(c.bg, 1);
      ctx.fillRect(-s / 2, -s / 2, s, s);
      ctx.strokeStyle = c.c2;
      ctx.lineWidth = 1.2;
      ctx.strokeRect(-s / 2 + 0.5, -s / 2 + 0.5, s - 1, s - 1);
      ctx.beginPath();
      ctx.moveTo(-s / 2, 0); ctx.lineTo(s / 2, 0);
      ctx.stroke();
    }
    ctx.restore();
  }
}

/* =====================================================================
   C · 琉璃星图：柔光流体极光 + 星轨
   ===================================================================== */
class PrismRenderer extends BaseRenderer {
  constructor(engine) {
    super(engine);
    this.stars = [];
    this.nodes = [];
    this.glow = 0;
  }

  resize(w, h) {
    const rnd = seeded(20260303);
    const count = Math.min(150, Math.round((w * h) / 2200));
    this.stars = Array.from({ length: count }, () => ({
      x: rnd() * w,
      y: rnd() * h,
      r: 0.4 + rnd() * 1.1,
      p: rnd() * TAU,
      s: 0.5 + rnd() * 1.5,
    }));
    this.layoutNodes(w, h);
  }

  layoutNodes(w, h) {
    const n = this.pans.length;
    const rnd = seeded(77 + n);
    const compact = h < 80;
    this.core = { x: w * 0.5, y: compact ? h / 2 : h * 0.55 };
    this.nodes = this.pans.map((p, i) => {
      const side = i % 2 === 0 ? -1 : 1;
      const rank = Math.floor(i / 2) + 1;
      const span = (w * 0.44) / Math.ceil(n / 2);
      const x = this.core.x + side * (rank * span - span * 0.35 + rnd() * span * 0.3);
      const y = compact ? h / 2 + (rnd() - 0.5) * 12 : h * (0.32 + rnd() * 0.5);
      return { x: clamp(x, 26, w - 26), y, id: p.id };
    });
    this.edges = [];
    for (let i = 0; i < this.nodes.length; i++) {
      const a = this.nodes[i];
      const near = this.nodes
        .map((b, j) => ({ j, d: Math.hypot(a.x - b.x, a.y - b.y) }))
        .filter((o) => o.j !== i)
        .sort((x, y) => x.d - y.d)
        .slice(0, 2);
      for (const o of near) if (o.j > i || !this.edges.some((e) => e[0] === o.j && e[1] === i)) this.edges.push([i, o.j]);
    }
    this.layoutKey = `${w}x${h}:${n}`;
  }

  pulse(ev) {
    if (!this.pans.length) return;
    const i = this.indexOf(ev.pan);
    this.packets.push({ node: i, t: 0, speed: 0.4 + Math.random() * 0.2, color: ev.kind === 'agent' ? this.c.c2 : ev.kind === 'warn' ? this.c.c3 : this.c.c1 });
    this.flash.set(i, 1);
    this.glow = Math.min(1, this.glow + 0.35);
  }

  frame(ctx, t, dt) {
    const { w, h } = this.e;
    const c = this.c;
    const dark = this.e.theme === 'dark';
    const act = this.e.data.activity;
    if (this.layoutKey !== `${w}x${h}:${this.pans.length}`) this.resize(w, h);
    this.glow = Math.max(0, this.glow - dt * 0.25);
    const energy = clamp(act * 0.6 + this.glow, 0, 1);

    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, w, h);

    // 极光光带
    ctx.save();
    ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
    const bands = [
      { col: c.c2, base: 0.42, amp: 0.2, k: 0.0042, s: 0.18, th: 0.34, a: dark ? 0.32 : 0.22 },
      { col: c.c1, base: 0.6, amp: 0.16, k: 0.0057, s: -0.13, th: 0.26, a: dark ? 0.26 : 0.2 },
      { col: c.c3, base: 0.3, amp: 0.14, k: 0.0033, s: 0.1, th: 0.22, a: dark ? 0.16 : 0.12 },
    ];
    const breathe = 0.82 + 0.18 * Math.sin(t * 0.45);
    for (const b of bands) {
      const alpha = b.a * breathe * (0.85 + energy * 0.6);
      const th = h * b.th;
      ctx.beginPath();
      const step = Math.max(12, w / 60);
      for (let x = -step; x <= w + step; x += step) {
        const y = h * b.base + Math.sin(x * b.k + t * b.s) * h * b.amp + Math.sin(x * b.k * 2.3 - t * b.s * 1.7) * h * b.amp * 0.4;
        x <= -step ? ctx.moveTo(x, y - th) : ctx.lineTo(x, y - th);
      }
      for (let x = w + step; x >= -step; x -= step) {
        const y = h * b.base + Math.sin(x * b.k + t * b.s) * h * b.amp + Math.sin(x * b.k * 2.3 - t * b.s * 1.7) * h * b.amp * 0.4;
        ctx.lineTo(x, y + th * 0.6);
      }
      ctx.closePath();
      const g = ctx.createLinearGradient(0, h * (b.base - b.th - b.amp), 0, h * (b.base + b.th + b.amp));
      g.addColorStop(0, rgba(b.col, 0));
      g.addColorStop(0.5, rgba(b.col, alpha));
      g.addColorStop(1, rgba(b.col, 0));
      ctx.fillStyle = g;
      ctx.fill();
    }
    ctx.restore();

    // 星尘
    for (const s of this.stars) {
      const tw = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * s.s + s.p));
      ctx.fillStyle = dark ? `rgba(255,255,255,${(tw * 0.75).toFixed(3)})` : rgba(c.c2, tw * 0.45);
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r, 0, TAU);
      ctx.fill();
    }

    // 星轨连线
    ctx.lineWidth = 1;
    for (const [a, b] of this.edges) {
      const A = this.nodes[a];
      const B = this.nodes[b];
      if (!A || !B) continue;
      const lit = Math.max(this.flash.get(a) || 0, this.flash.get(b) || 0);
      ctx.strokeStyle = rgba(c.line, 0.9);
      if (lit > 0.05) ctx.strokeStyle = rgba(c.c1, 0.25 + lit * 0.5);
      ctx.beginPath();
      ctx.moveTo(A.x, A.y);
      ctx.lineTo(B.x, B.y);
      ctx.stroke();
    }
    // 核心到各星的柔线
    const core = this.core;
    ctx.save();
    ctx.setLineDash([1.5, 5]);
    for (let i = 0; i < this.nodes.length; i++) {
      const N = this.nodes[i];
      const f = this.flash.get(i) || 0;
      ctx.strokeStyle = rgba(c.c2, 0.12 + f * 0.5 + energy * 0.08);
      ctx.lineDashOffset = -t * 12;
      ctx.beginPath();
      ctx.moveTo(core.x, core.y);
      ctx.lineTo(N.x, N.y);
      ctx.stroke();
    }
    ctx.restore();

    // 流光彗星
    const keep = [];
    for (const pk of this.packets) {
      pk.t += dt * pk.speed;
      const N = this.nodes[pk.node];
      if (!N || pk.t >= 1) { this.flash.set(pk.node, 1); continue; }
      keep.push(pk);
      const e = 1 - Math.pow(1 - pk.t, 2);
      const x = lerp(core.x, N.x, e);
      const y = lerp(core.y, N.y, e);
      const tail = 0.12;
      const e2 = 1 - Math.pow(1 - Math.max(0, pk.t - tail), 2);
      const g = ctx.createLinearGradient(lerp(core.x, N.x, e2), lerp(core.y, N.y, e2), x, y);
      g.addColorStop(0, rgba(pk.color, 0));
      g.addColorStop(1, rgba(pk.color, 0.9));
      ctx.strokeStyle = g;
      ctx.lineWidth = 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(lerp(core.x, N.x, e2), lerp(core.y, N.y, e2));
      ctx.lineTo(x, y);
      ctx.stroke();
      const rg = ctx.createRadialGradient(x, y, 0, x, y, 9);
      rg.addColorStop(0, rgba(pk.color, 0.9));
      rg.addColorStop(1, rgba(pk.color, 0));
      ctx.fillStyle = rg;
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, TAU);
      ctx.fill();
    }
    this.packets = keep;
    ctx.lineWidth = 1;

    // 星座节点
    const compact = h < 80;
    for (let i = 0; i < this.nodes.length; i++) {
      const N = this.nodes[i];
      const p = this.pans[i];
      let f = this.flash.get(i) || 0;
      if (f > 0) { f = Math.max(0, f - dt * 0.9); this.flash.set(i, f); }
      const off = p.online === false;
      const r = (p.kind === 'cold' ? 4 : 3) + f * 2.5;
      const halo = ctx.createRadialGradient(N.x, N.y, 0, N.x, N.y, 14 + f * 10);
      halo.addColorStop(0, rgba(p.kind === 'cold' ? c.c2 : c.c1, off ? 0.1 : 0.35 + f * 0.4));
      halo.addColorStop(1, rgba(c.c1, 0));
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(N.x, N.y, 14 + f * 10, 0, TAU);
      ctx.fill();
      ctx.fillStyle = off ? rgba(c.text, 0.5) : dark ? '#FFFFFF' : rgba(c.c2, 1);
      ctx.beginPath();
      ctx.arc(N.x, N.y, r, 0, TAU);
      ctx.fill();
      if (!compact || w > 700) {
        ctx.font = `600 10px ${this.e.fontBody}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = rgba(c.text, off ? 0.5 : 0.92);
        ctx.fillText(p.short, N.x, compact ? N.y - 10 : N.y + 15);
      }
    }

    // 核心星
    const pulse = 0.5 + 0.5 * Math.sin(t * 1.4);
    const cg = ctx.createRadialGradient(core.x, core.y, 0, core.x, core.y, 26 + energy * 14);
    cg.addColorStop(0, rgba(dark ? '#FFFFFF' : c.c2, 0.85));
    cg.addColorStop(0.25, rgba(c.c2, 0.4 + energy * 0.3));
    cg.addColorStop(1, rgba(c.c1, 0));
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.arc(core.x, core.y, 26 + energy * 14, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = rgba(c.c1, 0.35 + pulse * 0.25);
    ctx.beginPath();
    ctx.arc(core.x, core.y, 11 + pulse * 3, 0, TAU);
    ctx.stroke();
  }
}

/* =====================================================================
   引擎
   ===================================================================== */
const RENDERERS = { orbital: OrbitalRenderer, depot: DepotRenderer, prism: PrismRenderer };

export class StageEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.t = 0;
    this.last = 0;
    this.raf = 0;
    this.running = false;
    this.visible = true;
    this.inView = true;
    this.skin = 'orbital';
    this.theme = 'dark';
    this.colors = {};
    this.fontMono = 'monospace';
    this.fontBody = 'sans-serif';
    this.data = { pans: [], activity: 0 };
    this.reduced = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
    this.renderer = null;

    this.loop = this.loop.bind(this);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas);
    this.onVis = () => {
      this.visible = document.visibilityState === 'visible';
      this.visible ? this.start() : this.stop();
    };
    document.addEventListener('visibilitychange', this.onVis);
    if ('IntersectionObserver' in window) {
      this.io = new IntersectionObserver((entries) => {
        this.inView = entries.some((e) => e.isIntersecting);
        this.inView ? this.start() : this.stop();
      });
      this.io.observe(canvas);
    }
    const onReduce = () => { this.reduced.matches ? this.stop() : this.start(); this.drawOnce(); };
    if (this.reduced.addEventListener) this.reduced.addEventListener('change', onReduce);
  }

  readColors() {
    const cs = getComputedStyle(document.documentElement);
    const v = (k, d) => (cs.getPropertyValue(k) || '').trim() || d;
    colorCache.clear();
    this.colors = {
      bg: v('--cv-bg', '#060B12'),
      c1: v('--cv-1', '#00E5FF'),
      c2: v('--cv-2', '#10F29A'),
      c3: v('--cv-3', '#FF8A2B'),
      line: v('--cv-line', 'rgba(120,190,230,.18)'),
      text: v('--cv-text', '#7FA3B8'),
      ok: v('--ok', '#10F29A'),
      onAccent: v('--on-accent', '#000'),
    };
    this.fontMono = v('--font-mono', 'monospace');
    this.fontBody = v('--font-body', 'sans-serif');
  }

  setSkin(skin, theme) {
    const changed = skin !== this.skin || !this.renderer;
    this.skin = RENDERERS[skin] ? skin : 'orbital';
    this.theme = theme;
    this.readColors();
    if (changed) {
      const R = RENDERERS[this.skin];
      this.renderer = new R(this);
      this.renderer.resize(this.w, this.h);
    }
    this.drawOnce();
  }

  setPans(pans) {
    this.data.pans = Array.isArray(pans) ? pans : [];
    if (this.renderer) this.renderer.resize(this.w, this.h);
    this.drawOnce();
  }

  setActivity(v) {
    this.data.activity = clamp(Number(v) || 0, 0, 1);
  }

  /** 触发数据脉冲：{ pan, kind, strength, stage, inbound } */
  pulse(ev = {}) {
    if (!this.renderer) return;
    this.renderer.pulse(ev);
    if (this.reduced.matches) this.drawOnce();
    else this.start();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (w === this.w && h === this.h && dpr === this.dpr) return;
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    if (this.renderer) this.renderer.resize(w, h);
    this.drawOnce();
  }

  drawOnce() {
    if (!this.renderer || !this.w) return;
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.renderer.frame(this.ctx, this.t, 0.016);
  }

  start() {
    if (this.running || !this.visible || !this.inView || this.reduced.matches) return;
    this.running = true;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.loop);
  }

  stop() {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  loop(now) {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.loop);
    const elapsed = now - this.last;
    const idle = this.data.activity < 0.05 && this.renderer && !this.renderer.busy();
    if (idle && elapsed < 31) return; // 空闲低功耗约 30fps
    const dt = Math.min(0.05, elapsed / 1000);
    this.last = now;
    this.t += dt;
    try {
      this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.renderer.frame(this.ctx, this.t, dt);
    } catch (err) {
      console.warn('[禾杨云盘工坊] 画布渲染异常', err);
      this.stop();
    }
  }

  destroy() {
    this.stop();
    this.ro.disconnect();
    this.io && this.io.disconnect();
    document.removeEventListener('visibilitychange', this.onVis);
  }
}
