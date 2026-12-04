/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【局域网 / 公网手机扫码远程操控引擎 & 纯零依赖 ISO/IEC 18004 QR SVG 编码器 (server/system/remote-access.mjs)】
 * 1. 自动探测本机局域网 IPv4（优先 192.168.* / 10.* / 172.16-31.*），支持自定义公网/穿透域名；
 * 2. 32 位高熵安全访问令牌（AES-256-GCM 加密存库），支持一键轮换与热启用局域网监听；
 * 3. 纯原生零依赖实现标准 ISO/IEC 18004 QR Code (Byte Mode, EC Level M, V1~V10) 并输出锐利高清 SVG，
 *    绝不调用任何外部二维码接口，杜绝内网地址与访问令牌外泄！
 */
import crypto from 'node:crypto';
import os from 'node:os';
import { buildCredentialHint } from '../cloud/vault.mjs';

// ==================== ISO/IEC 18004 QR Code (EC Level M, V1..V10) 纯原生编码器 ====================

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

const QR_M_SPECS = Object.freeze({
  1: { total: 26, ecPerBlock: 10, blocks: [[1, 16]], align: [] },
  2: { total: 44, ecPerBlock: 16, blocks: [[1, 28]], align: [6, 18] },
  3: { total: 70, ecPerBlock: 26, blocks: [[1, 44]], align: [6, 22] },
  4: { total: 100, ecPerBlock: 18, blocks: [[2, 32]], align: [6, 26] },
  5: { total: 134, ecPerBlock: 24, blocks: [[2, 43]], align: [6, 30] },
  6: { total: 172, ecPerBlock: 16, blocks: [[4, 27]], align: [6, 34] },
  7: { total: 196, ecPerBlock: 18, blocks: [[4, 31]], align: [6, 22, 38] },
  8: { total: 242, ecPerBlock: 22, blocks: [[2, 38], [2, 39]], align: [6, 24, 42] },
  9: { total: 292, ecPerBlock: 22, blocks: [[3, 36], [2, 37]], align: [6, 26, 46] },
  10: { total: 346, ecPerBlock: 26, blocks: [[4, 43], [1, 44]], align: [6, 28, 50] },
});

function computeFormatBits(maskPattern) {
  // EC Level M = 00, format5 = (00 << 3) | maskPattern
  const data = maskPattern & 7;
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= poly << (i - 12);
  }
  return (version << 12) | rem;
}

function selectVersion(byteLen) {
  for (let ver = 1; ver <= 10; ver++) {
    const spec = QR_M_SPECS[ver];
    const dataCap = spec.blocks.reduce((s, [cnt, dcw]) => s + cnt * dcw, 0);
    const countBits = ver <= 9 ? 8 : 16;
    const totalBitsNeeded = 4 + countBits + byteLen * 8;
    if (Math.ceil(totalBitsNeeded / 8) <= dataCap) return ver;
  }
  throw new Error(`二维码内容过长 (${byteLen} 字节，最大支持 213 字节)`);
}

function encodeDataCodewords(bytes, version) {
  const spec = QR_M_SPECS[version];
  const dataCap = spec.blocks.reduce((s, [cnt, dcw]) => s + cnt * dcw, 0);
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  pushBits(0b0100, 4); // Byte Mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = dataCap * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < dataCap) {
    codewords.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }

  // 分块计算 Reed-Solomon 纠错码并按列交错输出
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [cnt, dcw] of spec.blocks) {
    for (let b = 0; b < cnt; b++) {
      const slice = codewords.slice(offset, offset + dcw);
      offset += dcw;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeEc(slice, spec.ecPerBlock));
    }
  }

  const interleaved = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) interleaved.push(blk[i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) interleaved.push(ec[i]);
  }
  return interleaved;
}

function buildQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const version = selectVersion(bytes.length);
  const spec = QR_M_SPECS[version];
  const size = version * 4 + 17;
  const codewords = encodeDataCodewords(bytes, version);

  const base = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, val) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r][c] = val ? 1 : 0;
    isFunc[r][c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (tr, tc) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = tr + dr;
        const c = tc + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r, c, dark ? 1 : 0);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const alignPos = spec.align;
  for (let i = 0; i < alignPos.length; i++) {
    for (let j = 0; j < alignPos.length; j++) {
      const cr = alignPos[i];
      const cc = alignPos[j];
      if ((i === 0 && j === 0) || (i === 0 && j === alignPos.length - 1) || (i === alignPos.length - 1 && j === 0)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(cr + dr, cc + dc, dark ? 1 : 0);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    if (!isFunc[6][i]) setFunc(6, i, i % 2 === 0 ? 1 : 0);
    if (!isFunc[i][6]) setFunc(i, 6, i % 2 === 0 ? 1 : 0);
  }

  // Dark module & reserve format info positions
  setFunc(size - 8, 8, 1);
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFunc(8, i, 0);
    if (!isFunc[i][8]) setFunc(i, 8, 0);
  }
  for (let i = size - 8; i < size; i++) {
    if (!isFunc[8][i]) setFunc(8, i, 0);
    if (!isFunc[i][8]) setFunc(i, 8, 0);
  }

  // Version info (version >= 7)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // 蛇形放置数据与纠错比特
  let bitIdx = 0;
  const totalDataBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let dark = 0;
        if (bitIdx < totalDataBits) {
          dark = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        base[r][c] = dark;
      }
    }
  }

  const maskFn = (m, r, c) => {
    switch (m) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  };

  const applyFormat = (mat, mask) => {
    const bits = computeFormatBits(mask);
    for (let i = 0; i <= 5; i++) mat[8][i] = (bits >> (14 - i)) & 1;
    mat[8][7] = (bits >> 8) & 1;
    mat[8][8] = (bits >> 7) & 1;
    mat[7][8] = (bits >> 6) & 1;
    for (let i = 0; i <= 5; i++) mat[5 - i][8] = (bits >> (5 - i)) & 1;

    for (let i = 0; i < 8; i++) mat[8][size - 1 - i] = (bits >> i) & 1;
    for (let i = 0; i < 7; i++) mat[size - 7 + i][8] = (bits >> (14 - i)) & 1;
  };

  const penaltyScore = (mat) => {
    let score = 0;
    // Rule 1: adjacent runs >= 5
    for (let r = 0; r < size; r++) {
      let runLen = 1;
      for (let c = 1; c < size; c++) {
        if (mat[r][c] === mat[r][c - 1]) runLen += 1;
        else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    for (let c = 0; c < size; c++) {
      let runLen = 1;
      for (let r = 1; r < size; r++) {
        if (mat[r][c] === mat[r - 1][c]) runLen += 1;
        else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = mat[r][c];
        if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) score += 3;
      }
    }
    // Rule 4: dark ratio balance
    let darkCount = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (mat[r][c]) darkCount += 1;
    const ratioPct = (darkCount * 100) / (size * size);
    score += Math.floor(Math.abs(ratioPct - 50) / 5) * 10;
    return score;
  };

  let bestMatrix = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const candidate = base.map((row) => Int8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskFn(m, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    applyFormat(candidate, m);
    const sc = penaltyScore(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      bestMatrix = candidate;
    }
  }

  return { version, size, matrix: bestMatrix };
}

/** 纯原生零依赖生成高清 ISO/IEC 18004 QR Code SVG 字符串 */
export function generateQrSvg(text, { margin = 4, darkColor = '#0f172a', lightColor = '#ffffff' } = {}) {
  const { version, size, matrix } = buildQrMatrix(text);
  const quiet = Math.max(2, Number(margin || 4));
  const total = size + quiet * 2;
  const paths = [];
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (!matrix[r][c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < size && matrix[r][c]) c += 1;
      paths.push(`M${start + quiet},${r + quiet}h${c - start}v1h-${c - start}z`);
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="手机扫码远程操控二维码"><rect width="100%" height="100%" fill="${lightColor}"/><path d="${paths.join('')}" fill="${darkColor}"/></svg>`;
  return { svg, version, size, modules: size };
}

// ==================== 局域网 IP 探测与远程操控管理器 ====================

const VIRTUAL_IFACE_RE =
  /(?:vEthernet|VMware|VirtualBox|Hyper-?V|WSL|Clash|Mihomo|Tailscale|ZeroTier|Docker|Loopback|Pseudo|Meta|utun|Radmin|Hamachi|Npcap|VPN|WireGuard|OpenVPN|sing-?box)/i;
const PHYSICAL_IFACE_RE = /(?:WLAN|Wi-?Fi|Ethernet|以太网|无线|en0|eth0|wlan0|wlp|eno|enp)/i;

function ipv4Priority(ip) {
  if (/^192\.168\./.test(ip)) return 1;
  if (/^10\./.test(ip)) return 2;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 3;
  if (/^169\.254\./.test(ip)) return 9;
  return 5;
}

export function buildWindowsFirewallCommand(port = 43120) {
  const p = Math.max(1, Math.min(65535, Number(port || 43120)));
  return `netsh advfirewall firewall add rule name="HeyangPanWorkbench-${p}" dir=in action=allow protocol=TCP localport=${p}`;
}

export function detectLanIpv4Addresses(networkInterfacesFn = os.networkInterfaces) {
  const nets = networkInterfacesFn() || {};
  const list = [];
  const seen = new Set();
  for (const [ifaceName, addrs] of Object.entries(nets)) {
    const isVirtual = VIRTUAL_IFACE_RE.test(String(ifaceName || ''));
    const isPhysical = !isVirtual && PHYSICAL_IFACE_RE.test(String(ifaceName || ''));
    for (const addr of addrs || []) {
      const fam = typeof addr.family === 'number' ? addr.family === 4 : addr.family === 'IPv4';
      if (!fam || addr.internal) continue;
      const ip = String(addr.address || '').trim();
      if (!ip || seen.has(ip)) continue;
      if (/^169\.254\./.test(ip)) continue;
      seen.add(ip);
      list.push({
        ip,
        interfaceName: ifaceName,
        isVirtual,
        isPhysical,
        priority: ipv4Priority(ip),
      });
    }
  }
  // 真实物理网卡优先（WLAN/以太网），虚拟网卡统一降权排在最后
  list.sort(
    (a, b) =>
      Number(a.isVirtual) - Number(b.isVirtual) ||
      Number(b.isPhysical) - Number(a.isPhysical) ||
      a.priority - b.priority ||
      a.ip.localeCompare(b.ip)
  );
  return list;
}

export function generateRemoteAccessToken() {
  return crypto.randomBytes(16).toString('hex'); // 32-char secure hex token
}

export class RemoteAccessManager {
  constructor({ db, vault, defaultHost = '127.0.0.1', defaultPort = 43120, networkInterfacesFn = os.networkInterfaces } = {}) {
    this.db = db;
    this.vault = vault;
    this.bindHost = String(defaultHost || process.env.PAN_HOST || process.env.HOST || '127.0.0.1').trim();
    this.port = Number(defaultPort || process.env.PAN_PORT || process.env.PORT || 43120);
    this.networkInterfacesFn = networkInterfacesFn;
    this._lanListener = null;
    this._lanListenerHost = '';
    this._lanListenerPort = 0;
  }

  setServerBinding({ host, port } = {}) {
    if (host) this.bindHost = String(host).trim();
    if (port) this.port = Number(port);
  }

  attachLanListener(listenerObj, { host = '0.0.0.0', port = 0 } = {}) {
    this._lanListener = listenerObj;
    this._lanListenerHost = host;
    this._lanListenerPort = port;
  }

  _getPref() {
    const raw = this.db.getPreference('remoteAccess') || {};
    return {
      enabled: Boolean(raw.enabled),
      publicUrl: String(raw.publicUrl || '').trim().replace(/\/+$/, ''),
      selectedLanIp: String(raw.selectedLanIp || '').trim(),
      mobileTokenEnc: String(raw.mobileTokenEnc || ''),
      mobileTokenHint: String(raw.mobileTokenHint || ''),
      bindHost: String(raw.bindHost || this.bindHost || '127.0.0.1'),
    };
  }

  getActiveMobileToken() {
    const pref = this._getPref();
    if (!pref.mobileTokenEnc) return '';
    try {
      return String(this.vault.decrypt(pref.mobileTokenEnc) || '').trim();
    } catch {
      return '';
    }
  }

  verifyRemoteToken(candidate = '') {
    const active = this.getActiveMobileToken();
    if (!active) return false;
    const cand = String(candidate || '').trim();
    if (!cand || cand.length !== active.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(cand, 'utf8'), Buffer.from(active, 'utf8'));
    } catch {
      return false;
    }
  }

  isRemoteEnabled() {
    return this._getPref().enabled;
  }

  getRemoteInfo({ requestHost = '', requestPort = 0 } = {}) {
    const pref = this._getPref();
    const effectivePort = Number(requestPort || this.port || 43120);
    const lanAddrs = detectLanIpv4Addresses(this.networkInterfacesFn);
    const lanUrls = lanAddrs.map((a) => ({
      ip: a.ip,
      interfaceName: a.interfaceName,
      isVirtual: Boolean(a.isVirtual),
      isPhysical: Boolean(a.isPhysical),
      label: a.isVirtual ? `${a.interfaceName}（虚拟网卡）` : a.interfaceName,
      url: `http://${a.ip}:${effectivePort}`,
    }));

    const selectedLan =
      lanUrls.find((u) => u.ip === pref.selectedLanIp) ||
      lanUrls[0] ||
      { ip: '127.0.0.1', interfaceName: 'loopback', isVirtual: false, isPhysical: false, label: 'loopback', url: `http://127.0.0.1:${effectivePort}` };

    const token = this.getActiveMobileToken();
    const baseTargetUrl = pref.publicUrl || selectedLan.url;
    const mobileUrl = token
      ? `${baseTargetUrl}/?token=${encodeURIComponent(token)}`
      : `${baseTargetUrl}/`;

    let qrSvg = '';
    try {
      qrSvg = generateQrSvg(mobileUrl).svg;
    } catch {
      qrSvg = generateQrSvg(baseTargetUrl).svg;
    }

    const isLanBound =
      this.bindHost === '0.0.0.0' ||
      this.bindHost === '::' ||
      Boolean(this._lanListener) ||
      (requestHost && !['127.0.0.1', 'localhost', '::1'].includes(String(requestHost).toLowerCase()));

    const lanListenerActive = Boolean(this._lanListener) || this.bindHost === '0.0.0.0' || this.bindHost === '::';
    const firewallCommand = buildWindowsFirewallCommand(effectivePort);

    return {
      ok: true,
      enabled: pref.enabled,
      bindHost: this._lanListener ? this._lanListenerHost : this.bindHost,
      port: effectivePort,
      isLanBound,
      lanListenerActive,
      lanUrls: lanUrls.map((u) => u.url),
      lanInterfaces: lanUrls,
      selectedLanIp: selectedLan.ip,
      selectedLanUrl: selectedLan.url,
      publicUrl: pref.publicUrl,
      accessTokenEnabled: Boolean(token),
      maskedToken: pref.mobileTokenHint || (token ? buildCredentialHint(token) : ''),
      mobileUrl,
      qrSvg,
      firewallCommand,
      restartHint: lanListenerActive
        ? `当前服务已监听局域网接口 (${this._lanListener ? this._lanListenerHost : this.bindHost}:${effectivePort})，私密隔离舱与本机扫码取 Cookie 仍保持 127.0.0.1 物理隔离`
        : `当前主监听仅绑定 127.0.0.1:${effectivePort}。请开启「局域网手机远程操控」自动热启用局域网端口，或使用 PAN_HOST=0.0.0.0 PAN_PORT=${effectivePort} 重启服务。`,
    };
  }

  /** 带本机真实局域网连通性自检探针的远程操控信息（1500ms 超时，不修改防火墙） */
  async getRemoteInfoWithProbe({ requestHost = '', requestPort = 0, probe = true, fetchFn = globalThis.fetch } = {}) {
    const info = this.getRemoteInfo({ requestHost, requestPort });
    if (!probe || !info.lanListenerActive || !info.selectedLanIp || info.selectedLanIp === '127.0.0.1' || typeof fetchFn !== 'function') {
      return {
        ...info,
        selfReachable: false,
        selfProbeLatencyMs: 0,
        selfProbeError: !info.lanListenerActive ? '局域网监听端口尚未启动' : '无可用局域网 IPv4',
      };
    }
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    try {
      const resp = await fetchFn(`http://${info.selectedLanIp}:${info.port}/api/health`, {
        method: 'GET',
        signal: ctrl.signal,
      });
      const latencyMs = Date.now() - started;
      return {
        ...info,
        selfReachable: Boolean(resp?.ok),
        selfProbeLatencyMs: latencyMs,
        selfProbeError: resp?.ok ? '' : `HTTP ${resp?.status || 0}`,
      };
    } catch (err) {
      return {
        ...info,
        selfReachable: false,
        selfProbeLatencyMs: Date.now() - started,
        selfProbeError: String(err?.name === 'AbortError' ? '连接超时 (1500ms)' : err?.message || err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async updateConfig(patch = {}, { onToggleLanListener = null } = {}) {
    const current = this._getPref();
    const next = { ...current };

    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    if (patch.publicUrl !== undefined) {
      const clean = String(patch.publicUrl || '').trim().replace(/\/+$/, '');
      if (clean && !/^https?:\/\/[^/\s]+/i.test(clean)) {
        return { ok: false, status: 400, code: 'INVALID_PUBLIC_URL', message: '公网/内网穿透地址必须以 http:// 或 https:// 开头' };
      }
      next.publicUrl = clean;
    }
    if (patch.selectedLanIp !== undefined) {
      next.selectedLanIp = String(patch.selectedLanIp || '').trim();
    }

    let rotatedToken = '';
    if (patch.clearToken === true) {
      next.mobileTokenEnc = '';
      next.mobileTokenHint = '';
    } else if (patch.rotateToken === true || (next.enabled && !next.mobileTokenEnc)) {
      rotatedToken = generateRemoteAccessToken();
      next.mobileTokenEnc = this.vault.encrypt(rotatedToken);
      next.mobileTokenHint = buildCredentialHint(rotatedToken);
    }

    this.db.setPreference('remoteAccess', next);
    this.db.logAudit({
      actor: 'user',
      action: 'remote.config.update',
      target: 'remoteAccess',
      detail: { enabled: next.enabled, hasPublicUrl: Boolean(next.publicUrl), rotatedToken: Boolean(rotatedToken) },
    });

    let lanBindResult = null;
    if (typeof onToggleLanListener === 'function') {
      lanBindResult = await onToggleLanListener({
        enabled: next.enabled,
        port: this.port,
        selectedLanIp: next.selectedLanIp,
        rebind: patch.selectedLanIp !== undefined || patch.rebind === true,
      }).catch((err) => ({
        ok: false,
        message: String(err?.message || err),
      }));
    }

    const info = await this.getRemoteInfoWithProbe({ probe: next.enabled });
    return {
      ...info,
      tokenRotated: Boolean(rotatedToken),
      lanBindResult,
    };
  }
}
