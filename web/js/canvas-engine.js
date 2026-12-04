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
    this.agentBoost = 0;
  }
  get c() { return this.e.colors; }
  get pans() { return this.e.data.pans; }
  get agent() { return this.e.data.agent; }
  get bridge() { return this.e.data.bridge; }
  resize() {}
  pulse() {}
  onAgentState() {}
  busy() { return this.packets.length > 0 || this.agent.active || this.agentBoost > 0.04 || this.bridge.active; }
  /** 网盘索引（strict=true 时找不到返回 -1） */
  indexOf(panId, strict = false) {
    if (panId) {
      const i = this.pans.findIndex((p) => p.id === panId);
      if (i >= 0) return i;
    }
    if (strict) return -1;
    return Math.floor(Math.random() * Math.max(1, this.pans.length));
  }
  label(ctx, text, x, y, color, size = 10, align = 'center', weight = 600) {
    ctx.font = `${weight} ${size}px ${this.e.fontMono}`;
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }
  /** 极简胶囊标签（用于画布中枢浮现当前领航/跨盘任务） */
  drawTagPill(ctx, text, cx, cy, { bg, border, fg, dotColor, font } = {}) {
    if (!text) return;
    ctx.save();
    ctx.font = font || `700 10px ${this.e.fontBody}`;
    const tw = ctx.measureText(text).width;
    const padX = dotColor ? 10 : 8;
    const dotW = dotColor ? 10 : 0;
    const w = Math.min(this.e.w - 24, tw + padX * 2 + dotW);
    const h = 20;
    const x = clamp(cx - w / 2, 12, this.e.w - w - 12);
    const y = clamp(cy - h / 2, 6, this.e.h - h - 6);
    roundRect(ctx, x, y, w, h, h / 2);
    ctx.fillStyle = bg || rgba(this.c.bg, 0.88);
    ctx.fill();
    ctx.strokeStyle = border || rgba(this.c.c2, 0.85);
    ctx.lineWidth = 1;
    ctx.stroke();
    if (dotColor) {
      ctx.fillStyle = dotColor;
      ctx.beginPath();
      ctx.arc(x + 9, y + h / 2, 2.8, 0, TAU);
      ctx.fill();
    }
    ctx.fillStyle = fg || this.c.c2;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + padX + dotW - (dotColor ? 2 : 0), y + h / 2 + 0.5);
    ctx.restore();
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
    this.hubRipples = [];
    this.beams = [];
    this.agentScanIdx = 0;
    this.agentTick = 0;
    this.rippleTick = 0;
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

  spawnRipple(color, maxR = 68) {
    if (this.hubRipples.length > 10) this.hubRipples.shift();
    this.hubRipples.push({ r: 8, maxR, life: 1, color: color || this.c.c2 });
  }

  spawnBeam(laneIdx, { color, inbound = false, delay = 0 } = {}) {
    if (laneIdx < 0 || laneIdx >= this.pans.length) return;
    if (this.beams.length > 24) this.beams.shift();
    this.beams.push({ lane: laneIdx, life: 1, delay, color: color || this.c.c2, inbound });
  }

  spawnBridgeFlow(fromId, toId, colorIn, colorOut) {
    const fi = this.indexOf(fromId, true);
    const ti = this.indexOf(toId, true);
    if (fi >= 0) {
      this.spawnBeam(fi, { color: colorIn || this.c.c3, inbound: true });
      for (let k = 0; k < 3; k++) {
        this.packets.push({ lane: fi, t: -k * 0.1, speed: 0.95 + k * 0.08, dir: -1, color: colorIn || this.c.c3, big: true });
      }
      this.flash.set(fi, 1);
    }
    this.spawnRipple(colorOut || this.c.c2, 74);
    if (ti >= 0) {
      this.spawnBeam(ti, { color: colorOut || this.c.c2, inbound: false, delay: 0.14 });
      for (let k = 0; k < 3; k++) {
        this.packets.push({ lane: ti, t: -0.22 - k * 0.11, speed: 0.95 + k * 0.08, dir: 1, color: colorOut || this.c.c2, big: true });
      }
      this.flash.set(ti, 1);
    }
  }

  onAgentState(ag) {
    if (!ag || !ag.active || !this.pans.length) return;
    this.spawnRipple(this.c.c2, 82);
    if (ag.fromProvider && ag.toProvider && ag.fromProvider !== ag.toProvider) {
      this.spawnBridgeFlow(ag.fromProvider, ag.toProvider, this.c.c3, this.c.c2);
      return;
    }
    const targets = Array.isArray(ag.providers) && ag.providers.length
      ? ag.providers.map((id) => this.indexOf(id, true)).filter((i) => i >= 0)
      : this.pans.map((_, i) => i);
    const burst = targets.slice(0, 9);
    burst.forEach((idx, k) => {
      this.spawnBeam(idx, { color: this.c.c2, delay: k * 0.07 });
      this.packets.push({ lane: idx, t: -k * 0.07, speed: 0.95 + Math.random() * 0.25, dir: 1, color: this.c.c2, big: true });
      this.flash.set(idx, 1);
    });
  }

  pulse(ev) {
    const n = this.pans.length;
    if (!n) return;
    const isAgent = ev.source === 'agent' || ev.kind === 'agent';
    const colMain = isAgent ? this.c.c2 : ev.kind === 'warn' ? this.c.c3 : this.c.c1;

    // 跨盘桥接：源盘 → 中枢 → 目标盘
    if (ev.fromProvider && ev.toProvider && ev.fromProvider !== ev.toProvider) {
      this.spawnBridgeFlow(ev.fromProvider, ev.toProvider, this.c.c3, isAgent ? this.c.c2 : this.c.c1);
      this.history[this.history.length - 1] = clamp(this.history[this.history.length - 1] + 0.55, 0, 1);
      return;
    }

    // 多盘连发（如 Agent 全盘巡检）
    if (Array.isArray(ev.providers) && ev.providers.length > 0) {
      this.spawnRipple(colMain, 78);
      ev.providers.slice(0, 9).forEach((pid, k) => {
        const idx = this.indexOf(pid, true);
        if (idx < 0) return;
        this.spawnBeam(idx, { color: colMain, delay: k * 0.06 });
        this.packets.push({ lane: idx, t: -k * 0.06, speed: 0.85 + Math.random() * 0.3, dir: ev.inbound ? -1 : 1, color: colMain, big: isAgent });
        this.flash.set(idx, 1);
      });
      this.history[this.history.length - 1] = clamp(this.history[this.history.length - 1] + 0.5, 0, 1);
      return;
    }

    const i = this.indexOf(ev.pan);
    const count = clamp(Math.round(ev.strength || 1), 1, 4);
    if (isAgent) {
      this.spawnRipple(this.c.c2, 72);
      this.spawnBeam(i, { color: this.c.c2, inbound: Boolean(ev.inbound) });
    }
    for (let k = 0; k < count; k++) {
      this.packets.push({
        lane: i,
        t: -k * 0.11,
        speed: (isAgent ? 0.88 : 0.55) + Math.random() * 0.35,
        dir: ev.inbound ? -1 : 1,
        color: colMain,
        big: isAgent,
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
    const ag = this.agent;
    const br = this.bridge;
    const boostTarget = ag.active ? 1 : br.active ? 0.65 : 0;
    this.agentBoost = lerp(this.agentBoost, boostTarget, clamp(dt * 5, 0, 1));
    const ab = this.agentBoost;

    // Agent 激活期间持续发射放射状能量脉冲与扩散波纹
    if (ag.active && n > 0) {
      this.agentTick += dt;
      this.rippleTick += dt;
      if (this.rippleTick >= 0.65) {
        this.rippleTick = 0;
        this.spawnRipple(c.c2, 76);
      }
      if (this.agentTick >= 0.2) {
        this.agentTick = 0;
        if (ag.fromProvider && ag.toProvider && ag.fromProvider !== ag.toProvider) {
          this.spawnBridgeFlow(ag.fromProvider, ag.toProvider, c.c3, c.c2);
        } else {
          const list = Array.isArray(ag.providers) && ag.providers.length
            ? ag.providers.map((id) => this.indexOf(id, true)).filter((i) => i >= 0)
            : null;
          const idx = list && list.length ? list[this.agentScanIdx % list.length] : (this.agentScanIdx % n);
          this.agentScanIdx++;
          this.spawnBeam(idx, { color: c.c2 });
          this.packets.push({ lane: idx, t: 0, speed: 0.96, dir: 1, color: c.c2, big: true });
          this.packets.push({ lane: idx, t: -0.16, speed: 0.88, dir: -1, color: c.c1, big: false });
          this.flash.set(idx, 1);
        }
      }
    } else if (br.active && n > 0) {
      this.agentTick += dt;
      if (this.agentTick >= 0.55) {
        this.agentTick = 0;
        this.spawnBridgeFlow(br.fromProvider, br.toProvider, c.c3, c.c2);
      }
    }

    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, w, h);

    // 背景精密刻度网格
    ctx.strokeStyle = rgba(ab > 0.2 ? c.c2 : c.line, ab > 0.2 ? 0.08 + ab * 0.06 : 0.45);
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
    if (this.histTimer > 0.3) {
      this.histTimer = 0;
      this.history.shift();
      const base = 0.06 + act * 0.42 + ab * 0.38 + Math.min(0.28, this.packets.length * 0.04);
      this.history.push(clamp(base + Math.random() * 0.1, 0, 1));
    }

    if (L.compact) {
      this.frameCompact(ctx, t, dt, L);
      return;
    }

    const sweepCol = ab > 0.15 ? c.c2 : c.c1;

    // 轨道环
    ctx.save();
    ctx.setLineDash([2, 5]);
    for (const k of [0.38, 0.7, 1]) {
      ctx.strokeStyle = rgba(sweepCol, (k === 1 ? 0.28 : 0.16) + ab * 0.18);
      ctx.lineWidth = 1 + ab * 0.35;
      ctx.beginPath();
      ctx.ellipse(L.cx, L.cy, L.rx * k, L.ry * k, 0, 0, TAU);
      ctx.stroke();
    }
    ctx.restore();

    // 雷达扫频（Agent 激活时提速并切换高亮青翡翠色）
    this.sweep = (this.sweep + dt * (0.7 + act * 1.5 + ab * 2.4)) % TAU;
    ctx.save();
    ctx.translate(L.cx, L.cy);
    ctx.scale(1, L.ry / L.rx);
    if (ctx.createConicGradient) {
      const g = ctx.createConicGradient(this.sweep - 1.25, 0, 0);
      g.addColorStop(0, rgba(sweepCol, 0));
      g.addColorStop(0.19, rgba(sweepCol, (this.e.theme === 'light' ? 0.14 : 0.24) + act * 0.14 + ab * 0.22));
      g.addColorStop(0.2, rgba(sweepCol, 0));
      g.addColorStop(1, rgba(sweepCol, 0));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, L.rx, 0, TAU);
      ctx.fill();
    }
    ctx.strokeStyle = rgba(sweepCol, 0.78 + ab * 0.22);
    ctx.lineWidth = 1.2 + ab * 1.1;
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
      const isBridgeFrom = br.active && p.id === br.fromProvider;
      const isBridgeTo = br.active && p.id === br.toProvider;
      const laneCol = isBridgeFrom ? c.c3 : (isBridgeTo || (ab > 0.2 && f > 0.1)) ? c.c2 : (p.kind === 'cold' ? c.c2 : c.c1);
      ctx.strokeStyle = p.online === false && f < 0.1 ? rgba(c.text, 0.18) : rgba(laneCol, 0.16 + f * 0.65 + (isBridgeFrom || isBridgeTo ? 0.45 : 0));
      ctx.lineWidth = 1 + f * 1.6 + (isBridgeFrom || isBridgeTo ? 1.1 : 0);
      if (p.kind === 'cold' && !isBridgeTo) ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(ln.x0, ln.y0);
      ctx.quadraticCurveTo(ln.cx, ln.cy, ln.x1, ln.y1);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // 放射状能量脉冲光束
    const keepBeams = [];
    for (const bm of this.beams) {
      if (bm.delay > 0) { bm.delay -= dt; keepBeams.push(bm); continue; }
      bm.life -= dt * 2.1;
      if (bm.life <= 0) continue;
      keepBeams.push(bm);
      const ln = this.lane(bm.lane % Math.max(1, n), n, L, t);
      ctx.save();
      ctx.strokeStyle = rgba(bm.color, bm.life * 0.85);
      ctx.lineWidth = 2.4 * bm.life + 0.8;
      ctx.shadowColor = bm.color;
      ctx.shadowBlur = 10 * bm.life;
      ctx.beginPath();
      ctx.moveTo(ln.x0, ln.y0);
      ctx.quadraticCurveTo(ln.cx, ln.cy, ln.x1, ln.y1);
      ctx.stroke();
      ctx.restore();
    }
    this.beams = keepBeams;

    // 中心扩散光环
    const keepRipples = [];
    for (const rp of this.hubRipples) {
      rp.life -= dt * 1.1;
      rp.r += dt * (rp.maxR * 1.05);
      if (rp.life <= 0) continue;
      keepRipples.push(rp);
      ctx.strokeStyle = rgba(rp.color, rp.life * 0.72);
      ctx.lineWidth = 1.6 * rp.life + 0.5;
      ctx.beginPath();
      ctx.ellipse(L.cx, L.cy, rp.r, rp.r * (L.ry / L.rx), 0, 0, TAU);
      ctx.stroke();
    }
    this.hubRipples = keepRipples;

    // 数据包
    this.drawPackets(ctx, dt, L, t);

    // 航站楼
    for (let i = 0; i < n; i++) this.drawTerminal(ctx, i, n, L, t, dt);

    // 中枢
    this.drawHub(ctx, L, t, act, ab);

    // 中心领航/跨盘状态标签
    if (ag.active && ag.label) {
      this.drawTagPill(ctx, `AI 领航 · ${ag.label}`, L.cx, Math.min(h - 16, L.cy + 36), {
        bg: rgba(c.bg, 0.9),
        border: rgba(c.c2, 0.9),
        fg: c.c2,
        dotColor: c.c2,
      });
    } else if (br.active && br.label) {
      this.drawTagPill(ctx, br.label, L.cx, Math.min(h - 16, L.cy + 36), {
        bg: rgba(c.bg, 0.9),
        border: rgba(c.c3, 0.9),
        fg: c.c1,
        dotColor: c.c3,
      });
    }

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
      const trailLen = pk.big ? 7 : 5;
      for (let k = trailLen; k >= 0; k--) {
        const tt = clamp(pk.t - k * 0.024, 0, 1);
        const u = pk.dir > 0 ? tt : 1 - tt;
        const [x, y] = quadPoint(ln.x0, ln.y0, ln.cx, ln.cy, ln.x1, ln.y1, u);
        ctx.fillStyle = rgba(pk.color, k === 0 ? 1 : Math.max(0.08, 0.56 - k * 0.075));
        ctx.beginPath();
        ctx.arc(x, y, k === 0 ? (pk.big ? 3.2 : 2.6) : Math.max(0.9, (pk.big ? 2.4 : 2) - k * 0.22), 0, TAU);
        ctx.fill();
        if (k === 0) {
          ctx.fillStyle = rgba(pk.color, pk.big ? 0.3 : 0.22);
          ctx.beginPath();
          ctx.arc(x, y, pk.big ? 9.5 : 7, 0, TAU);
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
    if (f > 0) { f = Math.max(0, f - dt * 1.25); this.flash.set(i, f); }
    const off = p.online === false;
    const usage = p.total > 0 ? clamp(p.used / p.total, 0, 1) : -1;
    const isBridgeFrom = this.bridge.active && p.id === this.bridge.fromProvider;
    const isBridgeTo = this.bridge.active && p.id === this.bridge.toProvider;
    const ring = isBridgeFrom ? c.c3 : isBridgeTo ? c.c2 : (this.agentBoost > 0.25 && f > 0.15) ? c.c2 : off ? rgba(c.text, 0.5) : usage > 0.92 ? c.c3 : p.kind === 'cold' ? c.c2 : c.c1;

    if (f > 0 || isBridgeFrom || isBridgeTo) {
      const glowF = Math.max(f, isBridgeFrom || isBridgeTo ? 0.75 : 0);
      ctx.fillStyle = rgba(ring, 0.26 * glowF);
      ctx.beginPath();
      ctx.arc(x, y, 13 + glowF * 10, 0, TAU);
      ctx.fill();
      // 光环扩散圈
      ctx.strokeStyle = rgba(ring, 0.7 * glowF);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(x, y, 12 + (1 - glowF) * 14, 0, TAU);
      ctx.stroke();
    }
    ctx.fillStyle = rgba(c.bg, 0.92);
    ctx.strokeStyle = rgba(ring, 0.92);
    ctx.lineWidth = f > 0.2 ? 1.8 : 1.3;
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
      ctx.strokeStyle = rgba(c.c2, 0.55);
      ctx.beginPath();
      ctx.arc(x, y, 16, t * 0.4, t * 0.4 + TAU * 0.75);
      ctx.stroke();
      ctx.restore();
    } else {
      roundRect(ctx, x - 9, y - 9, 18, 18, 4);
      ctx.fill();
      ctx.stroke();
    }
    this.label(ctx, p.mark, x, y + 0.5, off && f < 0.1 ? rgba(c.text, 0.6) : ring, 9.5, 'center', 800);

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
    this.label(ctx, p.short, x, ly, rgba(c.text, off && f < 0.1 ? 0.5 : 0.95), L.narrow ? 9 : 9.5, 'center', 600);
    if (usage >= 0) {
      const bw = 26;
      const by = below ? Math.min(h - (L.narrow ? 11 : 21), ly + 8) : Math.max(4, ly - 10);
      ctx.fillStyle = rgba(c.line, 1);
      ctx.fillRect(x - bw / 2, by, bw, 3);
      ctx.fillStyle = usage > 0.92 ? c.c3 : p.kind === 'cold' ? c.c2 : c.c1;
      ctx.fillRect(x - bw / 2, by, bw * usage, 3);
    }
  }

  drawHub(ctx, L, t, act, ab = 0) {
    const c = this.c;
    const { cx, cy } = L;
    const breathe = 0.5 + 0.5 * Math.sin(t * (2.2 + ab * 4.5));
    const coreCol = ab > 0.15 ? c.c2 : c.c1;
    const glowR = 34 + ab * 22 + breathe * ab * 8;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, glowR);
    g.addColorStop(0, rgba(coreCol, 0.4 + act * 0.25 + ab * 0.35));
    g.addColorStop(0.55, rgba(c.c1, ab * 0.18));
    g.addColorStop(1, rgba(coreCol, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, glowR, 0, TAU);
    ctx.fill();

    // 旋转刻度环
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(t * (0.35 + ab * 1.4));
    ctx.strokeStyle = rgba(coreCol, 0.72 + ab * 0.25);
    ctx.lineWidth = 1 + ab * 0.5;
    ctx.beginPath();
    const scaleR = 1 + ab * 0.22;
    for (let k = 0; k < 36; k++) {
      const a = (k / 36) * TAU;
      const r0 = (k % 9 === 0 ? 13 : 16) * scaleR;
      ctx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      ctx.lineTo(Math.cos(a) * 18 * scaleR, Math.sin(a) * 18 * scaleR);
    }
    ctx.stroke();
    ctx.restore();

    // Agent 激活时叠加反向外虚环
    if (ab > 0.08) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-t * 1.9);
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = rgba(c.c2, ab * 0.85);
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(0, 0, 24 + breathe * 3.5, 0, TAU);
      ctx.stroke();
      ctx.restore();
    }

    ctx.strokeStyle = rgba(c.c2, 0.82 + ab * 0.18);
    ctx.lineWidth = 1.4 + ab * 0.8;
    ctx.beginPath();
    ctx.arc(cx, cy, 8 + ab * 3.2 + breathe * (1.5 + ab * 2.2), 0, TAU);
    ctx.stroke();
    ctx.fillStyle = c.c2;
    ctx.beginPath();
    ctx.arc(cx, cy, 3.2 + ab * 2.1, 0, TAU);
    ctx.fill();

    // 十字准星
    ctx.strokeStyle = rgba(coreCol, 0.55 + ab * 0.35);
    ctx.lineWidth = 1 + ab * 0.4;
    const arm0 = 21 + ab * 5;
    const arm1 = 28 + ab * 7;
    ctx.beginPath();
    ctx.moveTo(cx - arm1, cy); ctx.lineTo(cx - arm0, cy);
    ctx.moveTo(cx + arm0, cy); ctx.lineTo(cx + arm1, cy);
    ctx.moveTo(cx, cy - arm1); ctx.lineTo(cx, cy - arm0);
    ctx.moveTo(cx, cy + arm0); ctx.lineTo(cx, cy + arm1);
    ctx.stroke();
  }

  drawHistogram(ctx, x, yBottom, w, hMax) {
    const c = this.c;
    const n = this.history.length;
    const bw = w / n;
    for (let i = 0; i < n; i++) {
      const v = this.history[i];
      const bh = Math.max(1.5, v * hMax);
      ctx.fillStyle = rgba(i === n - 1 || this.agentBoost > 0.3 ? c.c2 : c.c1, 0.25 + 0.65 * (i / n));
      ctx.fillRect(x + i * bw, yBottom - bh, Math.max(1, bw - 1.5), bh);
    }
    this.label(ctx, this.agent.active ? 'AI PILOT BUS' : 'THROUGHPUT', x, yBottom - hMax - 7, rgba(this.agent.active ? c.c2 : c.text, 0.78), 8, 'left', 700);
  }

  frameCompact(ctx, t, dt, L) {
    const c = this.c;
    const n = this.pans.length;
    const { w } = this.e;
    const y = L.cy;
    const col = this.agentBoost > 0.15 ? c.c2 : c.c1;
    ctx.strokeStyle = rgba(col, 0.32 + this.agentBoost * 0.28);
    ctx.lineWidth = 1 + this.agentBoost * 0.6;
    ctx.beginPath();
    ctx.moveTo(32, y);
    ctx.lineTo(w - 20, y);
    ctx.stroke();
    // 扫描线
    const sx = 32 + ((t * (120 + this.agentBoost * 160)) % Math.max(40, w - 52));
    const g = ctx.createLinearGradient(sx - 60, 0, sx, 0);
    g.addColorStop(0, rgba(col, 0));
    g.addColorStop(1, rgba(col, 0.38 + this.agentBoost * 0.28));
    ctx.fillStyle = g;
    ctx.fillRect(sx - 60, y - 9, 60, 18);
    // 中枢
    ctx.fillStyle = c.c2;
    ctx.beginPath();
    ctx.arc(32, y, 4 + this.agentBoost * 1.6, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = rgba(col, 0.8);
    ctx.beginPath();
    ctx.arc(32, y, 8 + Math.sin(t * (3 + this.agentBoost * 5)) * 2, 0, TAU);
    ctx.stroke();
    this.drawPackets(ctx, dt, L, t);
    for (let i = 0; i < n; i++) {
      const p = this.pans[i];
      const [x] = this.nodePos(i, n, L, t);
      let f = this.flash.get(i) || 0;
      if (f > 0) { f = Math.max(0, f - dt * 1.4); this.flash.set(i, f); }
      ctx.fillStyle = p.online === false && f < 0.1 ? rgba(c.text, 0.4) : rgba(this.agentBoost > 0.2 && f > 0.1 ? c.c2 : p.kind === 'cold' ? c.c2 : c.c1, 0.6 + f * 0.4);
      ctx.beginPath();
      ctx.arc(x, y, 3 + f * 2.5, 0, TAU);
      ctx.fill();
      if (w > 600) this.label(ctx, p.short, x + 7, y - 9, rgba(c.text, 0.78), 8.5, 'left', 600);
    }
  }
}

/* =====================================================================
   B · 天工物流枢：五段自动化分拣流水线
   ===================================================================== */
const DEPOT_STATIONS = [
  { code: 'B1', name: '搜源入料', en: 'INTAKE' },
  { code: 'B2', name: '合规质检', en: 'QC' },
  { code: 'B3', name: '去广 / 合成加工', en: 'PROCESS' },
  { code: 'B4', name: '多盘分拣', en: 'SORT' },
  { code: 'B5', name: '换链与冷备', en: 'DISPATCH' },
];
/** 1..5 阶段或字符串 kind → 0..4 工位索引 */
function resolveStationIndex(stage, kind) {
  if (typeof stage === 'number' && Number.isFinite(stage)) {
    if (stage >= 1 && stage <= 5) return Math.round(stage) - 1;
    if (stage === 0) return 0;
  }
  const k = String(kind || stage || '').toLowerCase();
  if (/search|discover|source|intake/.test(k)) return 0;
  if (/check|probe|compliance|health|quota|pool_overview/.test(k)) return 1;
  if (/clean|merge|process|ingest|scan|zip|ffmpeg|hotfolder|temp/.test(k)) return 2;
  if (/relay|upload|transfer|sort|bridge|cross/.test(k)) return 3;
  if (/share|link|backup|heal|cold|handoff|done|complete|promo|library/.test(k)) return 4;
  return 0;
}

class DepotRenderer extends BaseRenderer {
  constructor(engine) {
    super(engine);
    this.phase = 0;
    this.load = [0.1, 0.1, 0.1, 0.1, 0.1];
    this.idleTimer = 1.2;
    this.agentTick = 0;
    this.pkgIdx = 0;
    this.arm = 0;
    this.stationCmd = ['', '', '', '', ''];
  }

  geo(w, h) {
    const compact = h < 80;
    const m = 16;
    const beltY = compact ? h / 2 + 4 : h * 0.74;
    const gap = Math.max(8, w * 0.012);
    const sw = (w - m * 2 - gap * 4) / 5;
    const top = compact ? 0 : Math.max(40, h * 0.27);
    return { compact, m, beltY, gap, sw, top, x0: 8, x1: w - 8 };
  }

  stationX(i, G) { return G.m + i * (G.sw + G.gap); }

  spawnPackageAt(stIdx, { pan, fromPan, toPan, fast = false } = {}) {
    const G = this.geo(this.e.w, this.e.h);
    const p = toPan || pan || (this.pans.length ? this.pans[this.pkgIdx++ % this.pans.length] : null);
    this.packets.push({
      x: this.stationX(stIdx, G) + (stIdx === 0 ? -16 : 6),
      v: (fast ? 130 : 72) + Math.random() * 34,
      color: p ? p.color : this.c.c1,
      fromColor: fromPan ? fromPan.color : '',
      mark: p ? p.mark : 'H',
      fromMark: fromPan ? fromPan.mark : '',
      sorted: stIdx >= 3 || Boolean(toPan) || fast,
      bridge: Boolean(fromPan && toPan && fromPan.id !== toPan.id),
      rot: (Math.random() - 0.5) * 0.1,
    });
  }

  onAgentState(ag) {
    if (!ag || !ag.active) return;
    const st = clamp(typeof ag.stage === 'number' && ag.stage >= 0 ? ag.stage : resolveStationIndex(ag.stage, ag.tool), 0, 4);
    this.flash.set(st, 1);
    this.load[st] = Math.max(this.load[st], 0.88);
    if (ag.tool) this.stationCmd[st] = ag.tool;
    if (st >= 3 || ag.fromProvider) {
      this.arm = 1;
      this.flash.set(3, 1);
      this.load[3] = Math.max(this.load[3], 0.92);
    }
    const fromPan = ag.fromProvider ? this.pans.find((p) => p.id === ag.fromProvider) : null;
    const toPan = ag.toProvider ? this.pans.find((p) => p.id === ag.toProvider) : null;
    for (let k = 0; k < 3; k++) {
      const p = toPan || (this.pans.length ? this.pans[(this.pkgIdx + k) % this.pans.length] : null);
      this.spawnPackageAt(Math.max(0, st - (k > 0 ? 1 : 0)), { pan: p, fromPan, toPan, fast: true });
    }
  }

  pulse(ev) {
    const isAgent = ev.source === 'agent' || ev.kind === 'agent';
    const isBridge = Boolean(ev.fromProvider && ev.toProvider && ev.fromProvider !== ev.toProvider);
    const st = isBridge ? 3 : resolveStationIndex(ev.stage, ev.kind || ev.toolName);
    const count = clamp(Math.round(ev.strength || (isAgent ? 2 : 1)), 1, 3);
    const fromPan = ev.fromProvider ? this.pans.find((p) => p.id === ev.fromProvider) : null;
    const toPan = ev.toProvider ? this.pans.find((p) => p.id === ev.toProvider) : null;
    const pan = toPan || (this.pans.length ? this.pans[this.indexOf(ev.pan)] : null);
    for (let k = 0; k < count; k++) {
      this.spawnPackageAt(st, { pan, fromPan, toPan, fast: isAgent || isBridge });
    }
    this.load[st] = clamp(this.load[st] + (isAgent ? 0.45 : 0.3) * count, 0, 1);
    this.flash.set(st, 1);
    if (ev.toolName) this.stationCmd[st] = ev.toolName;
    if (isBridge || st === 3) {
      this.arm = 1;
      if (isBridge) {
        this.load[4] = clamp(this.load[4] + 0.45, 0, 1);
        this.flash.set(4, 1);
      }
    }
  }

  frame(ctx, t, dt) {
    const { w, h } = this.e;
    const c = this.c;
    const G = this.geo(w, h);
    const act = this.e.data.activity;
    const ag = this.agent;
    const br = this.bridge;
    const boostTarget = ag.active ? 1 : br.active ? 0.7 : 0;
    this.agentBoost = lerp(this.agentBoost, boostTarget, clamp(dt * 5, 0, 1));
    const ab = this.agentBoost;

    const activeSt = ag.active ? clamp(typeof ag.stage === 'number' && ag.stage >= 0 ? ag.stage : resolveStationIndex(ag.stage, ag.tool), 0, 4) : (br.active ? 3 : -1);
    if (ag.active && activeSt >= 0) {
      this.load[activeSt] = Math.max(this.load[activeSt], 0.8 + 0.14 * Math.sin(t * 7 + activeSt));
      this.flash.set(activeSt, Math.max(this.flash.get(activeSt) || 0, 0.85));
      if (ag.tool) this.stationCmd[activeSt] = ag.tool;
      // 机械臂高频精准抓取
      this.arm = Math.max(this.arm, 0.92);
      if (ag.fromProvider && ag.toProvider) {
        this.load[3] = Math.max(this.load[3], 0.9);
        this.load[4] = Math.max(this.load[4], 0.78);
        this.flash.set(3, 0.9);
        this.flash.set(4, 0.8);
      }
      this.agentTick += dt;
      if (this.agentTick >= 0.28) {
        this.agentTick = 0;
        const fromPan = ag.fromProvider ? this.pans.find((p) => p.id === ag.fromProvider) : null;
        const toPan = ag.toProvider ? this.pans.find((p) => p.id === ag.toProvider) : null;
        const list = Array.isArray(ag.providers) && ag.providers.length ? ag.providers : null;
        const chosen = toPan || (list ? this.pans.find((p) => p.id === list[this.pkgIdx % list.length]) : this.pans[this.pkgIdx % Math.max(1, this.pans.length)]);
        this.pkgIdx++;
        if (this.packets.length < 22) this.spawnPackageAt(0, { pan: chosen, fromPan, toPan, fast: true });
      }
    } else if (br.active) {
      this.arm = Math.max(this.arm, 0.88);
      this.load[3] = Math.max(this.load[3], 0.86);
      this.load[4] = Math.max(this.load[4], 0.75);
      this.flash.set(3, 0.85);
      this.flash.set(4, 0.7);
      this.agentTick += dt;
      if (this.agentTick >= 0.45) {
        this.agentTick = 0;
        const fromPan = this.pans.find((p) => p.id === br.fromProvider) || null;
        const toPan = this.pans.find((p) => p.id === br.toProvider) || null;
        if (this.packets.length < 18) this.spawnPackageAt(2, { pan: toPan, fromPan, toPan, fast: true });
      }
    }

    const speed = 36 + act * 70 + ab * 105 + Math.min(this.packets.length, 10) * 6;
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
    if (this.idleTimer <= 0 && !ag.active) {
      this.idleTimer = 2.6 + Math.random() * 2.4 - act * 1.5;
      if (this.packets.length < 14) this.pulse({ kind: 'search', strength: 1, pan: this.pans.length ? this.pans[Math.floor(Math.random() * this.pans.length)].id : '' });
    }

    // 工位
    if (!G.compact) {
      for (let i = 0; i < 5; i++) this.drawStation(ctx, i, G, t, dt, i === activeSt && ag.active);
    }

    // 传送带
    this.drawBelt(ctx, G, t, ab);

    // 包裹
    const keep = [];
    for (const pk of this.packets) {
      pk.x += dt * (pk.v * 0.45 + speed * 0.65);
      const st = this.stationAt(pk.x + 6, G);
      if (st >= 0) this.load[st] = clamp(this.load[st] + dt * 0.28, 0, 1);
      if (st >= 3 && !pk.sorted) { pk.sorted = true; this.flash.set(3, 1); this.arm = 1; }
      if (pk.x > G.x1 + 20) { this.flash.set(4, 1); continue; }
      keep.push(pk);
      this.drawPackage(ctx, pk, G);
    }
    this.packets = keep;

    // 负载衰减
    for (let i = 0; i < 5; i++) this.load[i] = Math.max(0.06 + act * 0.22 + (ag.active ? 0.16 : 0), this.load[i] - dt * 0.14);

    if (G.compact) {
      for (let i = 0; i < 5; i++) {
        const x = this.stationX(i, G) + G.sw / 2;
        const f = this.flash.get(i) || 0;
        ctx.fillStyle = (i === activeSt && ag.active) || f > 0.1 ? c.c1 : rgba(c.text, 0.5);
        ctx.fillRect(x - 3, 6, 6, 6);
        if (w > 600) this.label(ctx, `${DEPOT_STATIONS[i].code} ${DEPOT_STATIONS[i].name}`, x + 7, 9.5, rgba(c.text, 0.85), 8.5, 'left', 700);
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

  drawStation(ctx, i, G, t, dt, isAgentTarget = false) {
    const c = this.c;
    const s = DEPOT_STATIONS[i];
    const x = Math.round(this.stationX(i, G)) + 0.5;
    const y = Math.round(G.top) + 0.5;
    const sw = Math.round(G.sw);
    const sh = Math.round(G.beltY - 12 - G.top);
    let f = this.flash.get(i) || 0;
    if (f > 0) { f = Math.max(0, f - dt * 1.2); this.flash.set(i, f); }
    const load = this.load[i];
    const busy = load > 0.35 || isAgentTarget;

    // 切角框
    const cut = 8;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + sw - cut, y);
    ctx.lineTo(x + sw, y + cut);
    ctx.lineTo(x + sw, y + sh);
    ctx.lineTo(x, y + sh);
    ctx.closePath();
    ctx.fillStyle = isAgentTarget ? rgba(c.c1, 0.16 + 0.06 * Math.sin(t * 8)) : rgba(c.line, 0.35 + f * 0.32);
    ctx.fill();
    if (isAgentTarget) {
      ctx.shadowColor = c.c1;
      ctx.shadowBlur = 12;
      ctx.strokeStyle = c.c1;
      ctx.lineWidth = 2;
    } else {
      ctx.strokeStyle = f > 0.05 ? rgba(c.c1, 0.55 + f * 0.45) : rgba(c.text, 0.28);
      ctx.lineWidth = 1;
    }
    ctx.stroke();
    ctx.restore();

    // 顶部 5 颗工业灯阵（工位激活时流水高亮点亮）
    const ledCount = 5;
    const ledStart = x + sw - 12 - ledCount * 7;
    if (sw > 110) {
      for (let k = 0; k < ledCount; k++) {
        const lx = ledStart + k * 7;
        const ly = y - 4;
        const chase = Math.floor(t * 10) % ledCount;
        const lit = isAgentTarget ? (k <= chase ? 1 : 0.45) : f > 0.2 ? 0.75 : 0.15;
        ctx.fillStyle = isAgentTarget ? rgba(k === chase ? c.c3 : c.c1, lit) : rgba(c.c1, lit);
        ctx.fillRect(lx, ly, 4.5, 2.5);
      }
    }

    // 编号牌
    ctx.fillStyle = isAgentTarget ? c.c3 : c.c1;
    ctx.fillRect(x, y, 24, 14);
    this.label(ctx, s.code, x + 12, y + 7.5, this.e.colors.onAccent, 9, 'center', 800);
    const narrow = sw < 126;
    this.label(ctx, narrow ? s.en : s.name, x + 30, y + 7.5, rgba(c.c2, 0.96), narrow ? 8.5 : 10, 'left', 700);

    // 状态灯
    const blink = busy ? (Math.sin(t * (isAgentTarget ? 14 : 8) + i) > 0 ? 1 : 0.35) : 1;
    ctx.fillStyle = isAgentTarget ? rgba(c.c3, blink) : busy ? rgba(c.c1, blink) : rgba(this.e.colors.ok, 0.9);
    ctx.beginPath();
    ctx.arc(x + sw - 13, y + 10.5, isAgentTarget ? 3.5 : 3, 0, TAU);
    ctx.fill();

    // 工位内 Agent 指令代码显示
    if ((isAgentTarget || (this.agent.active && i === 3 && this.agent.fromProvider)) && sh > 44) {
      const cmdRaw = this.stationCmd[i] || this.agent.tool || 'agent_exec';
      const maxChars = Math.max(8, Math.floor((sw - 20) / 5.8));
      const cmdText = `CMD: ${cmdRaw}`.slice(0, maxChars);
      const cursor = Math.sin(t * 10) > 0 ? '_' : ' ';
      this.label(ctx, `${cmdText}${cursor}`, x + 8, y + 25, c.c1, 8.5, 'left', 700);
    }

    // 负载仪表（10 段）
    if (sh > 34) {
      const segs = 10;
      const gw = Math.min(sw - (sw > 150 ? 44 : 16), 140);
      const segW = Math.max(2, (gw - (segs - 1) * 2) / segs);
      const gy = y + sh - 11;
      const lit = Math.round(load * segs);
      for (let k = 0; k < segs; k++) {
        ctx.fillStyle = k < lit ? (k >= 8 ? c.c3 : c.c1) : rgba(c.text, 0.14);
        ctx.fillRect(x + 8 + k * (segW + 2), gy, segW, 5);
      }
      if (sw > 150) this.label(ctx, `${String(Math.round(load * 100)).padStart(2, '0')}%`, x + sw - 8, gy + 2.5, rgba(isAgentTarget ? c.c1 : c.text, 0.85), 9, 'right', 700);
    }

    // 机械臂（B4 分拣）
    if (i === 3 && sh > 30) {
      this.arm = Math.max(this.agent.active ? 0.85 : 0, this.arm - dt * 1.1);
      const bx = x + sw * 0.74;
      const by = y + 20;
      const swing = Math.sin(t * (1.2 + this.arm * 7.5)) * (0.25 + this.arm * 0.62);
      const a1 = Math.PI / 2 + swing;
      const l1 = Math.min(19, sh * 0.36);
      const jx = bx + Math.cos(a1) * l1;
      const jy = by + Math.sin(a1) * l1;
      const a2 = a1 - swing * 1.75;
      const l2 = Math.min(15, sh * 0.32);
      const ex = jx + Math.cos(a2) * l2;
      const ey = jy + Math.sin(a2) * l2;
      ctx.strokeStyle = this.arm > 0.5 ? c.c1 : rgba(c.c2, 0.85);
      ctx.lineWidth = this.arm > 0.5 ? 2.4 : 2;
      ctx.beginPath();
      ctx.moveTo(bx, by); ctx.lineTo(jx, jy); ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.fillStyle = c.c1;
      ctx.fillRect(bx - 4, by - 3, 8, 4);
      ctx.beginPath();
      ctx.arc(jx, jy, 2.4, 0, TAU);
      ctx.fill();
      // 末端抓取脉冲光点
      if (this.arm > 0.4) {
        ctx.fillStyle = rgba(c.c3, 0.45 + 0.55 * Math.abs(Math.sin(t * 14)));
        ctx.beginPath();
        ctx.arc(ex, ey, 3.2, 0, TAU);
        ctx.fill();
      }
      ctx.lineWidth = 1;
    }
  }

  drawBelt(ctx, G, t, ab = 0) {
    const c = this.c;
    const y = Math.round(G.beltY) + 0.5;
    const { x0, x1 } = G;
    // 轨道
    ctx.fillStyle = rgba(c.line, 0.82);
    ctx.fillRect(x0, y - 6, x1 - x0, 12);
    ctx.strokeStyle = ab > 0.2 ? rgba(c.c1, 0.72) : rgba(c.text, 0.45);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x0, y - 6); ctx.lineTo(x1, y - 6);
    ctx.moveTo(x0, y + 6); ctx.lineTo(x1, y + 6);
    ctx.stroke();
    // 移动刻度
    ctx.strokeStyle = ab > 0.2 ? rgba(c.c1, 0.55) : rgba(c.text, 0.35);
    ctx.beginPath();
    for (let x = x0 + this.phase; x < x1; x += 24) {
      ctx.moveTo(x, y - 5); ctx.lineTo(x - 4, y + 5);
    }
    ctx.stroke();
    // 滚轮
    if (!G.compact) {
      for (let x = x0 + 12; x < x1; x += 48) {
        ctx.strokeStyle = rgba(ab > 0.2 ? c.c1 : c.text, 0.48);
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
      ctx.fillStyle = rgba(c.c3, 0.88);
      for (let x = x0 - 10; x < x1 + 10; x += 8) {
        ctx.beginPath();
        ctx.moveTo(x, y + 22); ctx.lineTo(x + 4, y + 18); ctx.lineTo(x + 8, y + 18); ctx.lineTo(x + 4, y + 22);
        ctx.fill();
      }
      ctx.restore();
      // 底部跨盘/领航指令行
      if (this.agent.active && this.agent.label) {
        this.label(ctx, `AI PILOT // ${this.agent.label.toUpperCase()}`, (x0 + x1) / 2, y + 21, c.c1, 9, 'center', 700);
      } else if (this.bridge.active && this.bridge.label) {
        this.label(ctx, `BRIDGE // ${this.bridge.label}`, (x0 + x1) / 2, y + 21, c.c3, 9, 'center', 700);
      }
    }
  }

  drawPackage(ctx, pk, G) {
    const c = this.c;
    const s = G.compact ? 9 : pk.bridge ? 15 : 13;
    const y = G.beltY - 6 - s;
    ctx.save();
    ctx.translate(pk.x, y + s / 2);
    ctx.rotate(pk.rot);
    if (pk.sorted) {
      ctx.fillStyle = pk.color;
      ctx.fillRect(-s / 2, -s / 2, s, s);
      if (pk.bridge && pk.fromColor) {
        ctx.fillStyle = pk.fromColor;
        ctx.fillRect(-s / 2, -s / 2, s / 2, 3);
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 0.8;
      ctx.strokeRect(-s / 2 + 0.5, -s / 2 + 0.5, s - 1, s - 1);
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
    this.ripples = [];
    this.agentTick = 0;
    this.rippleTick = 0;
    this.cometIdx = 0;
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

  spawnRipple(color, maxR = 64) {
    if (this.ripples.length > 10) this.ripples.shift();
    this.ripples.push({ r: 10, maxR, life: 1, color: color || this.c.c1 });
  }

  spawnComet(nodeIdx, { dir = 1, color, delay = 0, big = false } = {}) {
    if (nodeIdx < 0 || nodeIdx >= this.nodes.length) return;
    this.packets.push({
      node: nodeIdx,
      t: -delay,
      dir,
      speed: (big ? 0.68 : 0.48) + Math.random() * 0.22,
      color: color || this.c.c1,
      big,
    });
  }

  spawnBridgeComets(fromId, toId) {
    const fi = this.indexOf(fromId, true);
    const ti = this.indexOf(toId, true);
    if (fi >= 0) {
      this.spawnComet(fi, { dir: -1, color: this.c.c3, big: true });
      this.flash.set(fi, 1);
    }
    this.spawnRipple(this.c.c1, 74);
    if (ti >= 0) {
      this.spawnComet(ti, { dir: 1, color: this.c.c1, delay: 0.16, big: true });
      this.spawnComet(ti, { dir: 1, color: this.c.c2, delay: 0.3, big: true });
      this.flash.set(ti, 1);
    }
    this.glow = 1;
  }

  onAgentState(ag) {
    if (!ag || !ag.active || !this.nodes.length) return;
    this.glow = 1;
    this.spawnRipple(this.c.c1, 76);
    this.spawnRipple(this.c.c3, 56);
    if (ag.fromProvider && ag.toProvider && ag.fromProvider !== ag.toProvider) {
      this.spawnBridgeComets(ag.fromProvider, ag.toProvider);
      return;
    }
    const list = Array.isArray(ag.providers) && ag.providers.length
      ? ag.providers.map((id) => this.indexOf(id, true)).filter((i) => i >= 0)
      : this.nodes.map((_, i) => i);
    list.slice(0, 9).forEach((idx, k) => {
      this.spawnComet(idx, { dir: 1, color: k % 2 === 0 ? this.c.c1 : this.c.c3, delay: k * 0.07, big: true });
      this.flash.set(idx, 1);
    });
  }

  pulse(ev) {
    if (!this.pans.length) return;
    const isAgent = ev.source === 'agent' || ev.kind === 'agent';
    if (ev.fromProvider && ev.toProvider && ev.fromProvider !== ev.toProvider) {
      this.spawnBridgeComets(ev.fromProvider, ev.toProvider);
      return;
    }
    if (Array.isArray(ev.providers) && ev.providers.length) {
      this.spawnRipple(this.c.c1, 70);
      ev.providers.slice(0, 9).forEach((pid, k) => {
        const idx = this.indexOf(pid, true);
        if (idx < 0) return;
        this.spawnComet(idx, { dir: ev.inbound ? -1 : 1, color: isAgent ? this.c.c1 : this.c.c2, delay: k * 0.06, big: isAgent });
        this.flash.set(idx, 1);
      });
      this.glow = Math.min(1, this.glow + 0.6);
      return;
    }
    const i = this.indexOf(ev.pan);
    this.spawnComet(i, {
      dir: ev.inbound ? -1 : 1,
      color: isAgent ? this.c.c1 : ev.kind === 'warn' ? this.c.c3 : this.c.c2,
      big: isAgent,
    });
    if (isAgent) this.spawnRipple(this.c.c2, 64);
    this.flash.set(i, 1);
    this.glow = Math.min(1, this.glow + (isAgent ? 0.55 : 0.35));
  }

  frame(ctx, t, dt) {
    const { w, h } = this.e;
    const c = this.c;
    const dark = this.e.theme === 'dark';
    const act = this.e.data.activity;
    const ag = this.agent;
    const br = this.bridge;
    if (this.layoutKey !== `${w}x${h}:${this.pans.length}`) this.resize(w, h);

    const boostTarget = ag.active ? 1 : br.active ? 0.65 : 0;
    this.agentBoost = lerp(this.agentBoost, boostTarget, clamp(dt * 4.5, 0, 1));
    const ab = this.agentBoost;

    if (ag.active && this.nodes.length) {
      this.glow = Math.max(this.glow, 0.85);
      this.rippleTick += dt;
      this.agentTick += dt;
      if (this.rippleTick >= 0.58) {
        this.rippleTick = 0;
        this.spawnRipple(this.cometIdx % 2 === 0 ? c.c1 : c.c3, 72);
      }
      if (this.agentTick >= 0.24) {
        this.agentTick = 0;
        if (ag.fromProvider && ag.toProvider && ag.fromProvider !== ag.toProvider) {
          this.spawnBridgeComets(ag.fromProvider, ag.toProvider);
        } else {
          const list = Array.isArray(ag.providers) && ag.providers.length
            ? ag.providers.map((id) => this.indexOf(id, true)).filter((i) => i >= 0)
            : null;
          const idx = list && list.length ? list[this.cometIdx % list.length] : (this.cometIdx % this.nodes.length);
          const col = [c.c1, c.c2, c.c3][this.cometIdx % 3];
          this.cometIdx++;
          this.spawnComet(idx, { dir: 1, color: col, big: true });
          this.flash.set(idx, 1);
        }
      }
    } else if (br.active && this.nodes.length) {
      this.agentTick += dt;
      if (this.agentTick >= 0.55) {
        this.agentTick = 0;
        this.spawnBridgeComets(br.fromProvider, br.toProvider);
      }
    }

    this.glow = Math.max(0, this.glow - dt * 0.25);
    const energy = clamp(act * 0.55 + this.glow * 0.65 + ab * 0.65, 0, 1.25);

    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, w, h);

    // 三重极光光带（Agent 激活时提亮加快流动）
    ctx.save();
    ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
    const flowMul = 1 + ab * 2.1;
    const bands = [
      { col: c.c2, base: 0.42, amp: 0.2 + ab * 0.05, k: 0.0042, s: 0.18 * flowMul, th: 0.34 + ab * 0.06, a: dark ? 0.34 : 0.24 },
      { col: c.c1, base: 0.6, amp: 0.16 + ab * 0.04, k: 0.0057, s: -0.14 * flowMul, th: 0.26 + ab * 0.06, a: dark ? 0.28 : 0.22 },
      { col: c.c3, base: 0.3, amp: 0.14 + ab * 0.04, k: 0.0033, s: 0.12 * flowMul, th: 0.22 + ab * 0.05, a: dark ? 0.19 : 0.14 },
    ];
    const breathe = 0.82 + 0.18 * Math.sin(t * (0.45 + ab * 1.4));
    for (const b of bands) {
      const alpha = b.a * breathe * (0.85 + energy * 0.58);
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
      const tw = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * s.s * (1 + ab * 0.8) + s.p));
      ctx.fillStyle = dark ? `rgba(255,255,255,${(tw * (0.75 + ab * 0.2)).toFixed(3)})` : rgba(c.c2, tw * (0.45 + ab * 0.2));
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.r * (1 + ab * 0.25), 0, TAU);
      ctx.fill();
    }

    // 星轨连线
    ctx.lineWidth = 1;
    for (const [a, b] of this.edges) {
      const A = this.nodes[a];
      const B = this.nodes[b];
      if (!A || !B) continue;
      const lit = Math.max(this.flash.get(a) || 0, this.flash.get(b) || 0);
      ctx.strokeStyle = lit > 0.05 ? rgba(c.c1, 0.28 + lit * 0.58) : rgba(c.line, 0.9);
      ctx.lineWidth = lit > 0.05 ? 1.4 : 1;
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
      ctx.strokeStyle = rgba(ab > 0.2 && f > 0.1 ? c.c1 : c.c2, 0.12 + f * 0.55 + energy * 0.1);
      ctx.lineWidth = 1 + f * 0.9;
      ctx.lineDashOffset = -t * (12 + ab * 26);
      ctx.beginPath();
      ctx.moveTo(core.x, core.y);
      ctx.lineTo(N.x, N.y);
      ctx.stroke();
    }
    ctx.restore();

    // 中枢星核爆发柔光波纹
    const keepRipples = [];
    for (const rp of this.ripples) {
      rp.life -= dt * 0.95;
      rp.r += dt * (rp.maxR * 0.95);
      if (rp.life <= 0) continue;
      keepRipples.push(rp);
      ctx.strokeStyle = rgba(rp.color, rp.life * 0.65);
      ctx.lineWidth = 1.8 * rp.life + 0.4;
      ctx.beginPath();
      ctx.arc(core.x, core.y, rp.r, 0, TAU);
      ctx.stroke();
    }
    this.ripples = keepRipples;

    // 拖尾绚丽彗星光轨（支持双向）
    const keep = [];
    for (const pk of this.packets) {
      pk.t += dt * pk.speed;
      const N = this.nodes[pk.node];
      if (!N || pk.t >= 1) {
        if (N) this.flash.set(pk.node, 1);
        continue;
      }
      keep.push(pk);
      if (pk.t < 0) continue;
      const dir = pk.dir === -1 ? -1 : 1;
      const sx = dir > 0 ? core.x : N.x;
      const sy = dir > 0 ? core.y : N.y;
      const tx = dir > 0 ? N.x : core.x;
      const ty = dir > 0 ? N.y : core.y;
      const e = 1 - Math.pow(1 - pk.t, 2);
      const x = lerp(sx, tx, e);
      const y = lerp(sy, ty, e);
      const tail = pk.big ? 0.26 : 0.14;
      const e2 = 1 - Math.pow(1 - Math.max(0, pk.t - tail), 2);
      const x2 = lerp(sx, tx, e2);
      const y2 = lerp(sy, ty, e2);
      const g = ctx.createLinearGradient(x2, y2, x, y);
      g.addColorStop(0, rgba(pk.color, 0));
      g.addColorStop(0.65, rgba(pk.color, pk.big ? 0.65 : 0.45));
      g.addColorStop(1, rgba(dark ? '#FFFFFF' : pk.color, 0.98));
      ctx.strokeStyle = g;
      ctx.lineWidth = pk.big ? 2.8 : 2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x, y);
      ctx.stroke();
      const rg = ctx.createRadialGradient(x, y, 0, x, y, pk.big ? 12 : 9);
      rg.addColorStop(0, rgba(dark ? '#FFFFFF' : pk.color, 0.95));
      rg.addColorStop(0.4, rgba(pk.color, 0.72));
      rg.addColorStop(1, rgba(pk.color, 0));
      ctx.fillStyle = rg;
      ctx.beginPath();
      ctx.arc(x, y, pk.big ? 12 : 9, 0, TAU);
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
      if (f > 0) { f = Math.max(0, f - dt * 0.85); this.flash.set(i, f); }
      const off = p.online === false;
      const isBridgeFrom = br.active && p.id === br.fromProvider;
      const isBridgeTo = br.active && p.id === br.toProvider;
      const glowCol = isBridgeFrom ? c.c3 : isBridgeTo ? c.c1 : p.kind === 'cold' ? c.c2 : c.c1;
      const boostF = Math.max(f, isBridgeFrom || isBridgeTo ? 0.8 : 0);
      const r = (p.kind === 'cold' ? 4 : 3) + boostF * 3;
      const halo = ctx.createRadialGradient(N.x, N.y, 0, N.x, N.y, 14 + boostF * 14);
      halo.addColorStop(0, rgba(glowCol, off && boostF < 0.1 ? 0.1 : 0.38 + boostF * 0.45));
      halo.addColorStop(1, rgba(glowCol, 0));
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(N.x, N.y, 14 + boostF * 14, 0, TAU);
      ctx.fill();
      ctx.fillStyle = off && boostF < 0.1 ? rgba(c.text, 0.5) : dark ? '#FFFFFF' : rgba(c.c2, 1);
      ctx.beginPath();
      ctx.arc(N.x, N.y, r, 0, TAU);
      ctx.fill();
      if (!compact || w > 700) {
        ctx.font = `600 10px ${this.e.fontBody}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = rgba(c.text, off && boostF < 0.1 ? 0.5 : 0.94);
        ctx.fillText(p.short, N.x, compact ? N.y - 10 : N.y + 15);
      }
    }

    // 核心星
    const pulse = 0.5 + 0.5 * Math.sin(t * (1.4 + ab * 3.8));
    const coreR = 26 + energy * 16 + ab * 12;
    const cg = ctx.createRadialGradient(core.x, core.y, 0, core.x, core.y, coreR);
    cg.addColorStop(0, rgba(dark ? '#FFFFFF' : c.c2, 0.9 + ab * 0.1));
    cg.addColorStop(0.28, rgba(c.c1, 0.42 + energy * 0.25));
    cg.addColorStop(0.6, rgba(c.c2, 0.16 + ab * 0.22));
    cg.addColorStop(1, rgba(c.c1, 0));
    ctx.fillStyle = cg;
    ctx.beginPath();
    ctx.arc(core.x, core.y, coreR, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = rgba(c.c1, 0.38 + pulse * 0.3 + ab * 0.25);
    ctx.lineWidth = 1 + ab * 0.8;
    ctx.beginPath();
    ctx.arc(core.x, core.y, 11 + pulse * 3.5 + ab * 4, 0, TAU);
    ctx.stroke();

    // Agent 激活时中枢十字星芒
    if (ab > 0.1) {
      const starLen = 14 + ab * 14 + pulse * 4;
      ctx.strokeStyle = rgba(dark ? '#FFFFFF' : c.c2, ab * 0.72);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(core.x - starLen, core.y); ctx.lineTo(core.x + starLen, core.y);
      ctx.moveTo(core.x, core.y - starLen * 0.7); ctx.lineTo(core.x, core.y + starLen * 0.7);
      ctx.stroke();
    }

    // 星核旁浮现当前领航任务或跨盘星轨标签
    if (!compact && ag.active && ag.label) {
      this.drawTagPill(ctx, `AI 领航 · ${ag.label}`, core.x, Math.max(24, core.y - 32), {
        bg: rgba(c.bg, dark ? 0.78 : 0.88),
        border: rgba(c.c1, 0.85),
        fg: dark ? '#F1F0FF' : c.c2,
        dotColor: c.c1,
      });
    } else if (!compact && br.active && br.label) {
      this.drawTagPill(ctx, br.label, core.x, Math.max(24, core.y - 32), {
        bg: rgba(c.bg, dark ? 0.78 : 0.88),
        border: rgba(c.c3, 0.85),
        fg: dark ? '#F1F0FF' : c.c2,
        dotColor: c.c3,
      });
    }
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
    this.data = {
      pans: [],
      activity: 0,
      agent: { active: false, tool: '', label: '', stage: -1, providers: [], fromProvider: '', toProvider: '' },
      bridge: { active: false, fromProvider: '', toProvider: '', label: '', until: 0 },
    };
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

  /** 设置 AI Agent 实时领航联动状态 */
  setAgentState(patch = {}) {
    const prev = this.data.agent;
    const active = patch.active !== undefined ? Boolean(patch.active) : prev.active;
    this.data.agent = active
      ? {
          active: true,
          tool: patch.tool ?? prev.tool ?? '',
          label: patch.label ?? prev.label ?? '指令推演规划',
          stage: patch.stage !== undefined ? patch.stage : prev.stage,
          providers: Array.isArray(patch.providers) ? patch.providers : prev.providers,
          fromProvider: patch.fromProvider ?? prev.fromProvider ?? '',
          toProvider: patch.toProvider ?? prev.toProvider ?? '',
        }
      : { active: false, tool: '', label: '', stage: -1, providers: [], fromProvider: '', toProvider: '' };
    if (active && this.renderer && this.renderer.onAgentState) {
      this.renderer.onAgentState(this.data.agent);
    }
    if (this.reduced.matches) this.drawOnce();
    else this.start();
  }

  /** 设置跨盘桥接流式光流展示态 */
  setBridgeState({ fromProvider = '', toProvider = '', label = '', duration = 4.8 } = {}) {
    if (!fromProvider || !toProvider || fromProvider === toProvider) return;
    this.data.bridge = {
      active: true,
      fromProvider,
      toProvider,
      label: label || `${fromProvider} → ${toProvider}`,
      until: this.t + duration,
    };
    if (this.reduced.matches) this.drawOnce();
    else this.start();
  }

  /** 触发数据脉冲：{ pan, providers, fromProvider, toProvider, source, agentActive, toolName, label, kind, strength, stage, inbound } */
  pulse(ev = {}) {
    if (!this.renderer) return;
    if (ev.fromProvider && ev.toProvider && ev.fromProvider !== ev.toProvider) {
      const fromP = this.data.pans.find((p) => p.id === ev.fromProvider);
      const toP = this.data.pans.find((p) => p.id === ev.toProvider);
      const bLabel = ev.label || `跨盘桥接 · ${fromP ? fromP.short : ev.fromProvider} → ${toP ? toP.short : ev.toProvider}`;
      this.setBridgeState({ fromProvider: ev.fromProvider, toProvider: ev.toProvider, label: bLabel });
    }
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
    if (this.data.bridge.active && this.t >= this.data.bridge.until) {
      this.data.bridge.active = false;
    }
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
