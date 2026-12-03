/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【本机辅助扫码登录提取引擎与 7 大网盘新手指引 (server/cloud/browser-login.mjs)】
 * 1. 提供 7 大网盘（夸克/百度/UC/迅雷/阿里/移动/Google Drive）小白 3 步图文指引与一键控制台复制脚本；
 * 2. 仅限本机 127.0.0.1 loopback 可用：自动探测本机 Edge / Chrome，以可见桌面窗口 + 独立临时用户目录 + 随机本地 CDP 端口打开官方登录页；
 * 3. 用户手动扫码登录后，后台仅通过本机 CDP 读取登录态 Cookie / localStorage Token，直接写入 AES-256-GCM 凭据保险箱、自动探活获取真实空间、自动关闭临时浏览器并彻底删除临时目录；
 * 4. 100% 本地闭环，绝不将任何 Cookie / Token 发往外部或写入日志与响应体。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createId, nowIso } from '../db/database.mjs';
import { delay, sanitizeDiagnosticMessage } from './base.mjs';

export const BROWSER_LOGIN_PROVIDERS = Object.freeze(['quark', 'baidu', 'uc', 'xunlei', 'aliyun', 'caiyun']);

/** 7 大网盘官方登录页、关键凭证字段、小白 3 步图文指引与一键脚本 */
export const PROVIDER_LOGIN_GUIDES = Object.freeze(
  [
    {
      provider: 'quark',
      name: '夸克网盘',
      loginUrl: 'https://pan.quark.cn/',
      authType: 'cookie',
      credentialLabel: '夸克网页版 Cookie',
      hint: '粘贴夸克网盘网页版完整 Cookie（含 __puus / __pus）',
      supportsBrowserLogin: true,
      browserLoginLabel: '打开夸克网盘官网，手机夸克扫码一键自动导入',
      requiredFields: [
        {
          key: '__puus / __pus',
          label: '夸克网页版登录 Cookie',
          required: true,
          httpOnly: true,
          description: '扫码登录夸克网盘网页版后自动签发的会话 Cookie，用于云端转存、直传与配额查询。',
        },
      ],
      steps: [
        {
          step: 1,
          title: '打开夸克网盘官方网页并扫码登录',
          detail: '在浏览器中访问 https://pan.quark.cn/ ，使用手机夸克 App 扫描页面二维码完成登录，直到能看到你的网盘文件列表。',
        },
        {
          step: 2,
          title: '按 F12 打开开发者工具',
          detail: '在夸克网盘页面按键盘 F12（或右键空白处点击「检查」），切换到顶部「网络 (Network)」面板，刷新一次页面。',
        },
        {
          step: 3,
          title: '复制 Cookie 并粘贴回工坊',
          detail: '在网络面板点击任意一条 drive-pc.quark.cn 请求，在右侧「请求标头 (Request Headers)」中整行复制 Cookie 的值，粘贴到下方输入框保存即可。',
        },
      ],
      consoleScript: "copy(document.cookie); console.log('已尝试复制当前页面可见 Cookie；若缺少 __puus 请从 Network 请求头复制或使用一键扫码登录');",
      consoleScriptType: 'browser_console',
      tips: '夸克关键凭证 __puus 带有 HttpOnly 保护，浏览器控制台 document.cookie 可能读不全，强烈推荐直接点击上方「本机扫码一键登录」自动读取完整 Cookie！',
    },
    {
      provider: 'baidu',
      name: '百度网盘',
      loginUrl: 'https://pan.baidu.com/',
      authType: 'cookie',
      credentialLabel: '百度 Cookie（含 BDUSS / STOKEN）',
      hint: '粘贴百度网盘完整 Cookie（需包含 BDUSS 与 STOKEN）',
      supportsBrowserLogin: true,
      browserLoginLabel: '打开百度网盘官网，手机百度网盘扫码一键自动导入',
      requiredFields: [
        {
          key: 'BDUSS',
          label: '百度账号主会话凭证 (BDUSS)',
          required: true,
          httpOnly: true,
          description: '百度网盘核心身份凭证，配合 STOKEN 完成转存、上传与建链。',
        },
        {
          key: 'STOKEN',
          label: '网盘子域安全令牌 (STOKEN)',
          required: true,
          httpOnly: true,
          description: '访问 pan.baidu.com 首页后签发的网盘专用令牌，扫码后请等待跳转到文件主页。',
        },
      ],
      steps: [
        {
          step: 1,
          title: '打开百度网盘官网并扫码登录',
          detail: '访问 https://pan.baidu.com/ ，用百度网盘 App 扫码登录并进入「全部文件」主界面。',
        },
        {
          step: 2,
          title: '按 F12 打开网络面板',
          detail: '按 F12 打开开发者工具 → 切到「网络 (Network)」标签页 → 刷新页面，点击任意一条 pan.baidu.com/api/... 请求。',
        },
        {
          step: 3,
          title: '复制含 BDUSS 与 STOKEN 的完整 Cookie',
          detail: '在右侧「请求标头 (Request Headers)」里找到 Cookie 一行，完整复制后粘贴到工坊凭据框中即可（也可直接填 BDUSS=...; STOKEN=...）。',
        },
      ],
      consoleScript: "copy(document.cookie); console.log('已复制可见 Cookie；因 BDUSS 具 HttpOnly 保护，推荐用本机扫码一键登录或从 Network 请求头复制');",
      consoleScriptType: 'browser_console',
      tips: '百度网盘 BDUSS 属于 HttpOnly Cookie，使用上方「本机扫码一键登录」可直接从本机临时浏览器完整提取 BDUSS + STOKEN，无需手动翻 F12。',
    },
    {
      provider: 'uc',
      name: 'UC 网盘',
      loginUrl: 'https://drive.uc.cn/',
      authType: 'cookie',
      credentialLabel: 'UC 网盘 Cookie',
      hint: '粘贴 UC 网盘网页版完整 Cookie',
      supportsBrowserLogin: true,
      browserLoginLabel: '打开 UC 网盘官网，手机 UC 扫码一键自动导入',
      requiredFields: [
        {
          key: '__puus / __pus',
          label: 'UC 网盘网页版登录 Cookie',
          required: true,
          httpOnly: true,
          description: '登录 drive.uc.cn 后自动签发的会话凭证，用于同盘转存、分享与配额探测。',
        },
      ],
      steps: [
        {
          step: 1,
          title: '打开 UC 网盘官网并扫码登录',
          detail: '在浏览器打开 https://drive.uc.cn/ ，使用手机 UC 浏览器扫码登录直至进入网盘文件首页。',
        },
        {
          step: 2,
          title: '打开 F12 网络面板',
          detail: '按 F12 切到「网络 (Network)」，刷新页面并选中任意一条 pc-api.uc.cn 请求。',
        },
        {
          step: 3,
          title: '复制请求头 Cookie 粘贴保存',
          detail: '复制 Request Headers 中完整的 Cookie 值，回到工坊粘贴即可。',
        },
      ],
      consoleScript: "copy(document.cookie); console.log('已复制 UC 网盘可见 Cookie；推荐优先使用本机扫码一键登录自动读取完整会话');",
      consoleScriptType: 'browser_console',
      tips: '与夸克类似，使用「本机扫码一键登录」可自动拿到完整的 HttpOnly 会话凭证并立刻探活显示真实容量。',
    },
    {
      provider: 'xunlei',
      name: '迅雷云盘',
      loginUrl: 'https://pan.xunlei.com/',
      authType: 'oauth_refresh_token',
      credentialLabel: '迅雷 refresh_token',
      hint: '粘贴迅雷云盘 refresh_token（扫码一键登录可自动提取）',
      supportsBrowserLogin: true,
      browserLoginLabel: '打开迅雷云盘官网，手机迅雷扫码一键自动提取令牌',
      requiredFields: [
        {
          key: 'refresh_token',
          label: '迅雷 OAuth 刷新令牌 (refresh_token)',
          required: true,
          httpOnly: false,
          description: '登录迅雷云盘网页版后保存在浏览器 localStorage 中的刷新令牌，工坊支持自动轮换保活。',
        },
      ],
      steps: [
        {
          step: 1,
          title: '打开迅雷云盘官网并扫码登录',
          detail: '浏览器访问 https://pan.xunlei.com/ ，用手机迅雷 App 扫码登录并进入云盘主界面。',
        },
        {
          step: 2,
          title: '按 F12 切到控制台 (Console)',
          detail: '按 F12 打开开发者工具并切换到「控制台 (Console)」面板（若提示允许粘贴，请按提示输入 allow pasting 回车）。',
        },
        {
          step: 3,
          title: '运行一键复制脚本并粘贴回工坊',
          detail: '复制下方脚本粘贴到控制台回车，脚本会自动提取并复制 refresh_token，再粘贴到工坊凭据框即可。',
        },
      ],
      consoleScript:
        "(() => { for (const k of Object.keys(localStorage)) { if (k.startsWith('credentials_')) { try { const d = JSON.parse(localStorage.getItem(k)); if (d && d.refresh_token) { copy(d.refresh_token); console.log('已复制迅雷 refresh_token'); return; } } catch {} } } console.warn('未找到迅雷登录令牌，请确认已登录成功'); })();",
      consoleScriptType: 'browser_console',
      tips: '迅雷云盘凭据保存在页面 localStorage 中，既可直接点「本机扫码一键登录」自动提取，也可在 F12 控制台一键复制。',
    },
    {
      provider: 'aliyun',
      name: '阿里云盘',
      loginUrl: 'https://www.alipan.com/',
      authType: 'oauth_refresh_token',
      credentialLabel: '阿里云盘 refresh_token',
      hint: '粘贴阿里云盘 refresh_token（扫码一键登录可自动提取）',
      supportsBrowserLogin: true,
      browserLoginLabel: '打开阿里云盘官网，手机阿里云盘扫码一键自动提取令牌',
      requiredFields: [
        {
          key: 'refresh_token',
          label: '阿里云盘刷新令牌 (refresh_token)',
          required: true,
          httpOnly: false,
          description: '登录后保存在 localStorage.token 中的 refresh_token，工坊会自动刷新 access_token 与 drive_id。',
        },
      ],
      steps: [
        {
          step: 1,
          title: '打开阿里云盘官网并扫码登录',
          detail: '访问 https://www.alipan.com/ ，使用手机阿里云盘 App 扫码登录直到进入文件管理页。',
        },
        {
          step: 2,
          title: '按 F12 切到控制台 (Console)',
          detail: '按 F12 打开开发者工具，切换到「控制台 (Console)」标签页。',
        },
        {
          step: 3,
          title: '粘贴一键脚本自动复制 refresh_token',
          detail: '粘贴下方脚本并回车，即可自动把 refresh_token 复制到剪贴板，回到工坊粘贴即可。',
        },
      ],
      consoleScript:
        "(() => { try { const t = JSON.parse(localStorage.getItem('token') || '{}'); if (t.refresh_token) { copy(t.refresh_token); console.log('已复制阿里云盘 refresh_token'); } else { console.warn('未检测到 refresh_token，请确认已登录阿里云盘'); } } catch (e) { console.error(e); } })();",
      consoleScriptType: 'browser_console',
      tips: '阿里云盘 refresh_token 会自动轮换并持久化到 AES-256-GCM 凭据保险箱，建议优先使用「本机扫码一键登录」。',
    },
    {
      provider: 'caiyun',
      name: '中国移动云盘',
      loginUrl: 'https://yun.139.com/',
      authType: 'basic_token',
      credentialLabel: '移动云盘 Authorization 令牌',
      hint: '粘贴移动云盘 Basic Authorization 令牌或完整 Cookie',
      supportsBrowserLogin: true,
      browserLoginLabel: '打开移动云盘官网，手机扫码/验证码登录后一键提取',
      requiredFields: [
        {
          key: 'Authorization (Basic ...)',
          label: '移动云盘请求认证头 (Authorization)',
          required: true,
          httpOnly: false,
          description: '登录移动云盘网页版后接口请求头中的 Basic 令牌或 ORCHES-C-TOKEN 会话凭证。',
        },
      ],
      steps: [
        {
          step: 1,
          title: '打开中国移动云盘官网并登录',
          detail: '访问 https://yun.139.com/ ，使用中国移动云盘 App 扫码或手机号验证码登录并进入云盘首页。',
        },
        {
          step: 2,
          title: '按 F12 打开网络或控制台面板',
          detail: '按 F12 切到「网络 (Network)」，任意点击一个文件夹，选中 personal-kd-njs.yun.139.com 请求查看 Request Headers。',
        },
        {
          step: 3,
          title: '复制 Authorization 令牌并粘贴回工坊',
          detail: '复制请求头中以 Basic 开头的 Authorization 值（或在控制台运行下方脚本尝试提取），粘贴到工坊即可。',
        },
      ],
      consoleScript:
        "(() => { const m = document.cookie.match(/(?:^|;\\s*)ORCHES-C-TOKEN=([^;]+)/); const auth = localStorage.getItem('authorization') || sessionStorage.getItem('authorization') || ''; const val = auth || (m ? m[1] : document.cookie); copy(val); console.log('已复制移动云盘会话凭证'); })();",
      consoleScriptType: 'browser_console',
      tips: '若控制台脚本仅拿到 Cookie 而缺少 Basic Authorization，可在 F12 → Network 请求头中复制 Authorization，或直接用上方一键登录辅助提取。',
    },
    {
      provider: 'google_drive',
      name: 'Google Drive',
      loginUrl: 'https://drive.google.com/',
      authType: 'rclone_remote_or_oauth',
      credentialLabel: 'rclone remote 名称（如 gdrive:）',
      hint: '填写 rclone remote 名称（例如 gdrive:），角色建议选「冷备通道」',
      supportsBrowserLogin: false,
      browserLoginLabel: 'Google Drive 大空间冷备请通过标准 rclone config 授权',
      requiredFields: [
        {
          key: 'remote',
          label: 'rclone 远端名称（例如 gdrive:）',
          required: true,
          httpOnly: false,
          description: '通过 rclone config 绑定 Google Drive OAuth 后填写你的 remote 名称即可，凭据由本机 rclone 安全管理。',
        },
      ],
      steps: [
        {
          step: 1,
          title: '安装 rclone 命令行工具',
          detail: 'Windows 用户可在终端运行 winget install Rclone.Rclone（macOS 可用 brew install rclone），安装后重启工坊即可自动探测。',
        },
        {
          step: 2,
          title: '运行 rclone config 绑定 Google Drive',
          detail: '终端输入 rclone config → 输入 n 新建 remote（命名如 gdrive）→ 类型选 drive → 按提示在浏览器完成 Google 官方 OAuth 授权。',
        },
        {
          step: 3,
          title: '回到工坊填写 remote 名称保存',
          detail: '在凭据输入框填写 gdrive:（与你刚才创建的 remote 同名），保存后点击「探活」即可实时读取 Google Drive 总空间与剩余空间。',
        },
      ],
      consoleScript: 'rclone config',
      consoleScriptType: 'terminal_command',
      tips: 'Google Drive 通道专为大空间冷备与私密隔舱独立备份设计，支持断点续传与 rclone check 完整性校验。',
    },
  ].map((g) => ({
    ...g,
    steps: g.steps.map((s) => ({
      ...s,
      description: `${s.title}：${s.detail}`,
    })),
  }))
);

export const LOGIN_GUIDE_BY_PROVIDER = Object.freeze(
  Object.fromEntries(PROVIDER_LOGIN_GUIDES.map((g) => [g.provider, g]))
);

/** 自动探测本机 Edge / Chrome 可执行文件路径（绝不硬编码任何个人目录） */
export function detectLocalBrowser({ explicitBin = '', platform = process.platform, env = process.env, existsSync = fs.existsSync } = {}) {
  const custom = String(explicitBin || env?.PAN_BROWSER_BIN || '').trim();
  if (custom && existsSync(custom)) {
    return {
      available: true,
      kind: 'custom',
      name: path.basename(custom),
      executablePath: custom,
    };
  }

  const candidates = [];
  if (platform === 'win32') {
    const pf86 = env?.['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
    const pf = env?.PROGRAMFILES || 'C:\\Program Files';
    const localApp = env?.LOCALAPPDATA || '';
    candidates.push(
      { kind: 'edge', name: 'Microsoft Edge', p: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
      { kind: 'edge', name: 'Microsoft Edge', p: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
      ...(localApp ? [{ kind: 'edge', name: 'Microsoft Edge', p: path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe') }] : []),
      { kind: 'chrome', name: 'Google Chrome', p: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      { kind: 'chrome', name: 'Google Chrome', p: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      ...(localApp ? [{ kind: 'chrome', name: 'Google Chrome', p: path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') }] : [])
    );
  } else if (platform === 'darwin') {
    candidates.push(
      { kind: 'edge', name: 'Microsoft Edge', p: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { kind: 'chrome', name: 'Google Chrome', p: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }
    );
  } else {
    candidates.push(
      { kind: 'edge', name: 'Microsoft Edge', p: '/usr/bin/microsoft-edge' },
      { kind: 'edge', name: 'Microsoft Edge', p: '/usr/bin/microsoft-edge-stable' },
      { kind: 'chrome', name: 'Google Chrome', p: '/usr/bin/google-chrome' },
      { kind: 'chrome', name: 'Google Chrome', p: '/usr/bin/google-chrome-stable' },
      { kind: 'chrome', name: 'Chromium', p: '/usr/bin/chromium' },
      { kind: 'chrome', name: 'Chromium', p: '/usr/bin/chromium-browser' }
    );
  }

  for (const c of candidates) {
    try {
      if (c.p && existsSync(c.p)) {
        return {
          available: true,
          kind: c.kind,
          name: c.name,
          executablePath: c.p,
        };
      }
    } catch {
      // ignore fs access errors
    }
  }

  return {
    available: false,
    kind: '',
    name: '',
    executablePath: '',
    message: '未在本机探测到 Microsoft Edge 或 Google Chrome，请安装浏览器、设置 PAN_BROWSER_BIN，或使用下方手动 3 步指引。',
  };
}

/** 分配一个本机 127.0.0.1 随机空闲 TCP 端口用于临时 CDP 通信 */
export function findFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function cookieMatchesDomain(cookieDomain = '', suffixes = []) {
  const d = String(cookieDomain || '').trim().toLowerCase().replace(/^\./, '');
  if (!d) return false;
  return suffixes.some((s) => d === s || d.endsWith(`.${s}`));
}

function buildCookieHeaderFromCdp(cookies = [], domainSuffixes = []) {
  const map = new Map();
  for (const c of cookies || []) {
    if (!c || !c.name) continue;
    if (domainSuffixes.length > 0 && !cookieMatchesDomain(c.domain, domainSuffixes)) continue;
    const val = String(c.value ?? '');
    if (!val) continue;
    // 更具体的子域优先覆盖同名 cookie，或保留较长有效值
    if (!map.has(c.name) || val.length >= String(map.get(c.name)).length) {
      map.set(c.name, val);
    }
  }
  const cookieHeader = [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  return { map, cookieHeader };
}

function safeParseJsonObject(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const obj = JSON.parse(trimmed);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * 纯函数：根据网盘类型从本机 CDP 抓到的 cookies 与页面 storage 中提取登录凭据。
 * 绝不输出任何明文日志。
 */
export function extractProviderCredential({ provider, cookies = [], storage = null, force = false } = {}) {
  const pid = String(provider || '').trim().toLowerCase();
  const ls = storage?.localStorage && typeof storage.localStorage === 'object' ? storage.localStorage : {};
  const ss = storage?.sessionStorage && typeof storage.sessionStorage === 'object' ? storage.sessionStorage : {};

  if (pid === 'quark') {
    const { map, cookieHeader } = buildCookieHeaderFromCdp(cookies, ['quark.cn']);
    const puus = String(map.get('__puus') || '').trim();
    const pus = String(map.get('__pus') || '').trim();
    const hasCore = puus.length >= 8 || pus.length >= 8;
    const hasForceFallback = force && cookieHeader.length >= 24 && (map.has('__kp') || map.has('__kps') || map.has('__uid') || map.size >= 3);
    if (hasCore || hasForceFallback) {
      const matchedKeys = ['__puus', '__pus', '__kps', '__uid'].filter((k) => map.has(k));
      return {
        detected: true,
        provider: 'quark',
        credential: cookieHeader,
        matchedKeys,
        summary: `已捕获夸克登录会话 (${matchedKeys.join(', ') || `${map.size} 项 Cookie`})`,
      };
    }
    return { detected: false, provider: 'quark', reason: '等待夸克网盘扫码完成（尚未检测到 __puus / __pus 登录会话）' };
  }

  if (pid === 'baidu') {
    const { map, cookieHeader } = buildCookieHeaderFromCdp(cookies, ['baidu.com']);
    const bduss = String(map.get('BDUSS') || '').trim();
    const stoken = String(map.get('STOKEN') || '').trim();
    if (bduss.length >= 12 && (stoken.length >= 8 || force)) {
      const matchedKeys = ['BDUSS', 'STOKEN'].filter((k) => map.has(k));
      return {
        detected: true,
        provider: 'baidu',
        credential: { cookie: cookieHeader, bduss, stoken },
        matchedKeys,
        summary: `已捕获百度网盘会话 (${matchedKeys.join(' + ')})`,
      };
    }
    return {
      detected: false,
      provider: 'baidu',
      reason: bduss ? '已检测到 BDUSS，正在等待网盘主页签发 STOKEN…' : '等待百度网盘扫码登录（尚未检测到 BDUSS）',
    };
  }

  if (pid === 'uc') {
    const { map, cookieHeader } = buildCookieHeaderFromCdp(cookies, ['uc.cn']);
    const puus = String(map.get('__puus') || '').trim();
    const pus = String(map.get('__pus') || '').trim();
    const uid = String(map.get('uc_uid') || map.get('__uid') || '').trim();
    if (puus.length >= 8 || pus.length >= 8 || uid.length >= 4 || (force && cookieHeader.length >= 24 && map.size >= 3)) {
      const matchedKeys = ['__puus', '__pus', 'uc_uid', '__uid'].filter((k) => map.has(k));
      return {
        detected: true,
        provider: 'uc',
        credential: cookieHeader,
        matchedKeys,
        summary: `已捕获 UC 网盘登录会话 (${matchedKeys.join(', ') || `${map.size} 项 Cookie`})`,
      };
    }
    return { detected: false, provider: 'uc', reason: '等待 UC 网盘扫码登录（尚未检测到登录 Cookie）' };
  }

  if (pid === 'aliyun') {
    const candidates = [ls.token, ss.token, ...Object.values(ls)];
    for (const raw of candidates) {
      const parsed = safeParseJsonObject(raw);
      if (!parsed) continue;
      const refreshToken = String(parsed.refresh_token || '').trim();
      const accessToken = String(parsed.access_token || '').trim();
      const driveId = String(parsed.resource_drive_id || parsed.default_drive_id || parsed.drive_id || '').trim();
      if (refreshToken.length >= 16 || (force && accessToken.length >= 16)) {
        return {
          detected: true,
          provider: 'aliyun',
          credential: {
            refresh_token: refreshToken,
            access_token: accessToken,
            drive_id: driveId,
          },
          matchedKeys: [refreshToken ? 'refresh_token' : 'access_token'],
          summary: '已捕获阿里云盘 OAuth 刷新令牌',
        };
      }
    }
    return { detected: false, provider: 'aliyun', reason: '等待阿里云盘扫码登录（尚未在页面检测到 refresh_token）' };
  }

  if (pid === 'xunlei') {
    for (const [k, raw] of Object.entries(ls)) {
      if (!/credential|token/i.test(k) && !String(raw || '').includes('refresh_token')) continue;
      const parsed = safeParseJsonObject(raw);
      if (!parsed) continue;
      const refreshToken = String(parsed.refresh_token || '').trim();
      const accessToken = String(parsed.access_token || '').trim();
      if (refreshToken.length >= 12 || (force && accessToken.length >= 12)) {
        const clientMatch = /^credentials_([A-Za-z0-9_-]+)$/.exec(k);
        const deviceId = String(ls.deviceid || parsed.device_id || '').trim();
        return {
          detected: true,
          provider: 'xunlei',
          credential: {
            refresh_token: refreshToken,
            access_token: accessToken,
            client_id: String(parsed.client_id || clientMatch?.[1] || '').trim(),
            device_id: deviceId,
            user_id: String(parsed.sub || parsed.user_id || '').trim(),
          },
          matchedKeys: [refreshToken ? 'refresh_token' : 'access_token'],
          summary: '已捕获迅雷云盘 OAuth 令牌',
        };
      }
    }
    return { detected: false, provider: 'xunlei', reason: '等待迅雷云盘扫码登录（尚未检测到 refresh_token）' };
  }

  if (pid === 'caiyun') {
    const { map, cookieHeader } = buildCookieHeaderFromCdp(cookies, ['139.com']);
    const orchestoken = String(map.get('ORCHES-C-TOKEN') || '').trim();
    let authToken = '';
    for (const store of [ls, ss]) {
      for (const [k, v] of Object.entries(store)) {
        const str = String(v || '').trim();
        if (/^Basic\s+[A-Za-z0-9+/=]{12,}$/i.test(str)) {
          authToken = str;
          break;
        }
        if (/auth/i.test(k)) {
          const parsed = safeParseJsonObject(str);
          const candidate = String(parsed?.authorization || parsed?.auth_token || parsed?.token || '').trim();
          if (/^Basic\s+[A-Za-z0-9+/=]{12,}$/i.test(candidate)) {
            authToken = candidate;
            break;
          }
        }
      }
      if (authToken) break;
    }

    if (authToken || (orchestoken.length >= 8 && (map.has('ORCHES-I-ACCOUNT-ENCRYPT') || force))) {
      return {
        detected: true,
        provider: 'caiyun',
        credential: {
          auth_token: authToken || orchestoken,
          cookie: cookieHeader,
        },
        matchedKeys: [authToken ? 'Authorization' : 'ORCHES-C-TOKEN'],
        summary: '已捕获移动云盘登录会话',
      };
    }
    return { detected: false, provider: 'caiyun', reason: '等待中国移动云盘登录完成（尚未检测到 Authorization / 会话 Cookie）' };
  }

  return { detected: false, provider: pid, reason: `暂不支持 ${pid} 的浏览器扫码提取` };
}

const PROVIDER_STORAGE_HOSTS = Object.freeze({
  aliyun: ['alipan.com', 'aliyundrive.com'],
  xunlei: ['pan.xunlei.com', 'xunlei.com'],
  caiyun: ['yun.139.com', '139.com'],
});

/** 原生零依赖 CDP 单次命令发送器（仅连接 127.0.0.1 loopback WebSocket） */
async function sendCdpCommand(wsUrl, method, params = {}, timeoutMs = 4000) {
  const WebSocketCtor = globalThis.WebSocket;
  if (typeof WebSocketCtor !== 'function') {
    throw new Error('当前 Node 运行时不支持原生 WebSocket，无法连接本地 CDP');
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocketCtor(wsUrl);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error(`本地 CDP 命令 ${method} 超时`));
    }, timeoutMs);

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(val);
    };

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method, params }));
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || '{}'));
        if (msg.id !== 1) return;
        if (msg.error) finish(new Error(msg.error.message || `CDP ${method} 错误`));
        else finish(null, msg.result || {});
      } catch {
        // ignore malformed frame
      }
    });
    ws.addEventListener('error', () => {
      finish(new Error('无法连接到临时浏览器的本地 CDP 调试端口'));
    });
    ws.addEventListener('close', () => {
      if (!settled) finish(new Error('临时浏览器 CDP 连接已关闭'));
    });
  });
}

/** 通过本机 127.0.0.1 CDP 快照读取临时浏览器全部 Cookie 与（按需）当前页只读 Storage */
export async function defaultCdpSnapshotReader({ port, provider }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  let targets = [];
  let versionInfo = null;
  try {
    const [listRes, verRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctrl.signal }).catch(() => null),
      fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctrl.signal }).catch(() => null),
    ]);
    if (listRes && listRes.ok) targets = await listRes.json().catch(() => []);
    if (verRes && verRes.ok) versionInfo = await verRes.json().catch(() => null);
  } finally {
    clearTimeout(timer);
  }

  const pageTargets = Array.isArray(targets) ? targets.filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl) : [];
  const browserWs = versionInfo?.webSocketDebuggerUrl || '';
  const primaryWs = pageTargets[0]?.webSocketDebuggerUrl || browserWs;
  if (!primaryWs) {
    return { ready: false, cookies: [], storage: null };
  }

  let cookies = [];
  try {
    const res = await sendCdpCommand(primaryWs, 'Network.getAllCookies', {});
    cookies = Array.isArray(res?.cookies) ? res.cookies : [];
  } catch {
    if (browserWs) {
      const res = await sendCdpCommand(browserWs, 'Storage.getCookies', {}).catch(() => ({ cookies: [] }));
      cookies = Array.isArray(res?.cookies) ? res.cookies : [];
    }
  }

  let storage = null;
  const storageHosts = PROVIDER_STORAGE_HOSTS[provider];
  if (storageHosts && pageTargets.length > 0) {
    const matchedTarget =
      pageTargets.find((t) => storageHosts.some((h) => String(t.url || '').toLowerCase().includes(h))) || pageTargets[0];
    if (matchedTarget?.webSocketDebuggerUrl) {
      const expr = `(() => {
        const dump = (s) => { const o = {}; try { for (let i = 0; i < s.length; i++) { const k = s.key(i); o[k] = s.getItem(k); } } catch {} return o; };
        return { url: location.href, localStorage: dump(window.localStorage), sessionStorage: dump(window.sessionStorage) };
      })()`;
      const evalRes = await sendCdpCommand(matchedTarget.webSocketDebuggerUrl, 'Runtime.evaluate', {
        expression: expr,
        returnByValue: true,
      }).catch(() => null);
      if (evalRes?.result?.value && typeof evalRes.result.value === 'object') {
        storage = evalRes.result.value;
      }
    }
  }

  return {
    ready: true,
    cookies,
    storage,
    pageUrl: pageTargets[0]?.url || '',
  };
}

/** 安全删除临时浏览器 profile 目录（兼容 Windows 文件锁短暂延迟释放） */
async function removeDirWithRetry(dirPath, attempts = 8) {
  if (!dirPath) return true;
  for (let i = 0; i < attempts; i++) {
    try {
      if (!fs.existsSync(dirPath)) return true;
      fs.rmSync(dirPath, { recursive: true, force: true });
      return true;
    } catch {
      await delay(150 * (i + 1));
    }
  }
  return !fs.existsSync(dirPath);
}

/** 本机浏览器辅助扫码登录管理器（100% 本机闭环、自动清理临时进程与目录） */
export class BrowserLoginManager {
  constructor({
    pool,
    db = null,
    eventBus = null,
    detectBrowserFn = detectLocalBrowser,
    findPortFn = findFreeLoopbackPort,
    spawnFn = spawn,
    cdpReaderFn = defaultCdpSnapshotReader,
    pollIntervalMs = 1500,
    defaultTimeoutMs = 5 * 60 * 1000,
  } = {}) {
    this.pool = pool;
    this.db = db;
    this.eventBus = eventBus;
    this.detectBrowserFn = detectBrowserFn;
    this.findPortFn = findPortFn;
    this.spawnFn = spawnFn;
    this.cdpReaderFn = cdpReaderFn;
    this.pollIntervalMs = Math.max(50, Number(pollIntervalMs || 1500));
    this.defaultTimeoutMs = Math.max(5000, Number(defaultTimeoutMs || 5 * 60 * 1000));

    this._sessions = new Map();
    this._activeSessionId = '';
  }

  getLoginGuides({ isLoopback = false } = {}) {
    const browser = isLoopback
      ? this.detectBrowserFn()
      : {
          available: false,
          kind: '',
          name: '',
          executablePath: '',
          message: '当前为非本机连接，仅支持下方手动 3 步指引粘贴凭据；扫码一键登录仅在本机 127.0.0.1 可用。',
        };
    return {
      ok: true,
      isLoopback: Boolean(isLoopback),
      browserLoginAvailable: Boolean(isLoopback && browser.available),
      browser: {
        available: Boolean(browser.available),
        kind: browser.kind || '',
        name: browser.name || '',
        message: browser.message || '',
      },
      guides: PROVIDER_LOGIN_GUIDES,
      guidesByProvider: LOGIN_GUIDE_BY_PROVIDER,
    };
  }

  _serializeSession(session) {
    if (!session) return null;
    return {
      id: session.id,
      sessionId: session.id,
      provider: session.provider,
      providerName: session.providerName,
      label: session.label,
      loginUrl: session.loginUrl,
      browserName: session.browserName,
      status: session.status,
      completed: session.status === 'succeeded',
      message: session.message,
      startedAt: session.startedAt,
      updatedAt: session.updatedAt,
      expiresAt: session.expiresAt,
      completedAt: session.completedAt || null,
      profileCleaned: Boolean(session.profileCleaned),
      account: session.account || null,
      probe: session.probe || null,
    };
  }

  async _cleanupSessionResources(session) {
    if (!session) return;
    if (session._pollTimer) {
      clearInterval(session._pollTimer);
      session._pollTimer = null;
    }
    if (session._timeoutTimer) {
      clearTimeout(session._timeoutTimer);
      session._timeoutTimer = null;
    }
    if (session._proc && !session._procExited) {
      try {
        session._proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await delay(250);
      if (!session._procExited) {
        try {
          session._proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    if (session._profileDir) {
      const dir = session._profileDir;
      session._profileDir = '';
      session.profileCleaned = await removeDirWithRetry(dir);
    } else {
      session.profileCleaned = true;
    }
    if (this._activeSessionId === session.id) {
      this._activeSessionId = '';
    }
  }

  async _finalizeWithExtracted(session, extracted, { force = false } = {}) {
    if (session._finalizing) return null;
    session._finalizing = true;
    try {
      session.status = 'probing';
      session.message = `${extracted.summary}，正在加密入库并探活获取真实容量…`;
      session.updatedAt = nowIso();

      let account;
      let createdNewId = '';
      if (session.accountId) {
        account = this.pool.updateAccount(session.accountId, {
          name: session.label || undefined,
          credential: extracted.credential,
          resetCircuit: true,
        });
        if (!account) {
          throw new Error('目标账号已不存在，无法更新凭据');
        }
      } else {
        account = this.pool.createAccount({
          provider: session.provider,
          name: session.label,
          credential: extracted.credential,
          role: session.role,
          tier: session.tier,
          weight: session.weight,
          minFreeBytes: session.minFreeBytes,
        });
        createdNewId = account.id;
      }

      const probeRes = await this.pool.probeAccount(account.id);

      // 自动轮询模式下若探活明确回报 AUTH_EXPIRED（可能跳转尚未落完整 Cookie），回滚临时账号并继续等待
      if (!force && !probeRes.ok && probeRes.code === 'AUTH_EXPIRED') {
        if (createdNewId) {
          this.pool.deleteAccount(createdNewId);
        }
        session.status = 'waiting_login';
        session.message = '检测到初步登录跳转，正在等待网盘主页完成鉴权签发…';
        session.updatedAt = nowIso();
        return { continuedWaiting: true };
      }

      const finalAccount = probeRes.account || this.pool.getAccount(account.id);
      session.account = finalAccount;
      session.probe = {
        ok: Boolean(probeRes.ok),
        code: probeRes.code || (probeRes.ok ? 'OK' : 'PROBE_WARN'),
        message: sanitizeDiagnosticMessage(probeRes.message || (probeRes.ok ? '探活成功，已同步真实容量' : '凭据已入库，暂未获取到容量')),
      };

      if (this.db) {
        this.db.logAudit({
          actor: 'user',
          action: 'pool.browser_login.succeeded',
          target: finalAccount.id,
          detail: {
            provider: session.provider,
            probeOk: Boolean(probeRes.ok),
            matchedKeys: extracted.matchedKeys || [],
          },
        });
      }

      // 先关闭临时浏览器并彻底删除临时目录，再将状态置为 succeeded，确保调用方收到完成态时资源已 100% 清理完毕
      await this._cleanupSessionResources(session);

      session.status = 'succeeded';
      session.completedAt = nowIso();
      session.updatedAt = session.completedAt;
      session.message = probeRes.ok
        ? `已成功导入「${finalAccount.name}」并同步真实剩余容量，临时浏览器已安全关闭。`
        : `已成功加密导入「${finalAccount.name}」（探活提示：${session.probe.message}），临时浏览器已安全关闭。`;

      if (this.eventBus) {
        this.eventBus.emit('pool.quota', {
          type: 'browser_login_succeeded',
          accountId: finalAccount.id,
          provider: session.provider,
          total: finalAccount.quotaTotalBytes,
          used: finalAccount.quotaUsedBytes,
          free: finalAccount.quotaFreeBytes,
          status: finalAccount.status,
        });
      }

      return { succeeded: true, account: finalAccount, probe: session.probe };
    } catch (err) {
      session.status = 'failed';
      session.message = sanitizeDiagnosticMessage(err?.message || err || '凭据入库失败');
      session.updatedAt = nowIso();
      await this._cleanupSessionResources(session);
      return { succeeded: false, error: session.message };
    } finally {
      session._finalizing = false;
    }
  }

  async _pollOnce(session, { force = false } = {}) {
    if (!session || ['succeeded', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
      return { terminal: true };
    }
    if (session._polling || session._finalizing) {
      return { busy: true };
    }
    session._polling = true;
    try {
      const snapshot = await this.cdpReaderFn({
        port: session._port,
        provider: session.provider,
        sessionId: session.id,
      });
      if (!snapshot?.ready) {
        if (force) {
          return { ok: false, code: 'BROWSER_NOT_READY', message: '浏览器仍在启动中，请稍候 1~2 秒再试' };
        }
        return { waiting: true };
      }

      if (session.status === 'starting') {
        session.status = 'waiting_login';
        session.message = `已打开 ${session.providerName} 官方登录页，请使用手机扫码登录（登录成功后将自动识别并安全关闭窗口）…`;
        session.updatedAt = nowIso();
      }

      const extracted = extractProviderCredential({
        provider: session.provider,
        cookies: snapshot.cookies || [],
        storage: snapshot.storage || null,
        force,
      });

      if (!extracted.detected) {
        session.message = extracted.reason || `等待 ${session.providerName} 扫码登录…`;
        session.updatedAt = nowIso();
        return { ok: false, code: 'LOGIN_NOT_DETECTED_YET', message: extracted.reason };
      }

      session.status = 'extracting';
      session.message = extracted.summary || '检测到登录成功，正在安全读取凭据…';
      session.updatedAt = nowIso();

      const res = await this._finalizeWithExtracted(session, extracted, { force });
      return { ok: Boolean(res?.succeeded), ...res };
    } catch (err) {
      if (force) {
        return { ok: false, code: 'CDP_READ_ERROR', message: sanitizeDiagnosticMessage(err?.message || '读取浏览器会话失败') };
      }
      return { waiting: true };
    } finally {
      session._polling = false;
    }
  }

  /** 启动独立临时桌面浏览器打开指定网盘官方登录页 */
  async startSession(input = {}) {
    const provider = String(input.provider || '').trim().toLowerCase();
    const guide = LOGIN_GUIDE_BY_PROVIDER[provider];
    if (!guide) {
      return { ok: false, status: 400, code: 'UNSUPPORTED_PROVIDER', message: `不支持的网盘类型: ${provider || '(空)'}` };
    }
    if (!guide.supportsBrowserLogin || !BROWSER_LOGIN_PROVIDERS.includes(provider)) {
      return {
        ok: false,
        status: 400,
        code: 'BROWSER_LOGIN_NOT_APPLICABLE',
        message: `${guide.name} 不适用扫码取 Cookie，请按指引在终端运行 rclone config 完成授权。`,
        guide,
      };
    }

    const browser = this.detectBrowserFn();
    if (!browser.available || !browser.executablePath) {
      return {
        ok: false,
        status: 503,
        code: 'BROWSER_NOT_FOUND',
        message: browser.message || '未在本机探测到 Edge 或 Chrome 浏览器，请改用下方手动 3 步指引。',
        guide,
      };
    }

    // 启动新会话前自动取消旧活跃会话，避免残留临时浏览器进程与目录
    if (this._activeSessionId) {
      await this.cancelSession(this._activeSessionId, 'replaced_by_new_session');
    }

    const port = await this.findPortFn();
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heyang-pan-login-'));
    const label = String(input.label || input.name || `${guide.name}扫码账号`).trim();
    const timeoutMs = Math.max(15000, Math.min(15 * 60 * 1000, Number(input.timeoutMs || this.defaultTimeoutMs)));
    const id = createId('blg');
    const startedAt = nowIso();
    const expiresAt = new Date(Date.now() + timeoutMs).toISOString();

    const args = [
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-background-networking',
      '--window-size=1180,820',
      guide.loginUrl,
    ];

    let proc;
    try {
      proc = this.spawnFn(browser.executablePath, args, {
        detached: false,
        stdio: 'ignore',
        windowsHide: false,
      });
    } catch (err) {
      await removeDirWithRetry(profileDir);
      return {
        ok: false,
        status: 500,
        code: 'BROWSER_LAUNCH_FAILED',
        message: sanitizeDiagnosticMessage(`启动本地浏览器失败：${err?.message || err}`),
      };
    }

    const session = {
      id,
      provider,
      providerName: guide.name,
      label,
      accountId: String(input.accountId || '').trim(),
      role: String(input.role || 'promo').trim(),
      tier: Math.max(1, Number(input.tier || 1)),
      weight: Math.max(1, Number(input.weight || 10)),
      minFreeBytes: input.minFreeBytes !== undefined ? Math.max(0, Number(input.minFreeBytes)) : undefined,
      loginUrl: guide.loginUrl,
      browserName: browser.name,
      status: 'starting',
      message: `正在启动本机 ${browser.name} 并打开 ${guide.name} 官方登录页…`,
      startedAt,
      updatedAt: startedAt,
      expiresAt,
      completedAt: null,
      profileCleaned: false,
      account: null,
      probe: null,
      _port: port,
      _profileDir: profileDir,
      _proc: proc,
      _procExited: false,
      _pollTimer: null,
      _timeoutTimer: null,
      _polling: false,
      _finalizing: false,
    };

    if (proc && typeof proc.on === 'function') {
      proc.on('exit', () => {
        session._procExited = true;
        if (!['succeeded', 'failed', 'cancelled', 'timeout'].includes(session.status) && !session._finalizing) {
          session.status = 'cancelled';
          session.message = '检测到登录浏览器窗口已关闭，已自动清理临时登录目录。';
          session.updatedAt = nowIso();
          void this._cleanupSessionResources(session);
        }
      });
      proc.on('error', (err) => {
        session._procExited = true;
        if (!['succeeded', 'cancelled'].includes(session.status)) {
          session.status = 'failed';
          session.message = sanitizeDiagnosticMessage(`浏览器进程异常：${err?.message || err}`);
          session.updatedAt = nowIso();
          void this._cleanupSessionResources(session);
        }
      });
    }

    session._pollTimer = setInterval(() => {
      void this._pollOnce(session, { force: false });
    }, this.pollIntervalMs);
    if (typeof session._pollTimer.unref === 'function') session._pollTimer.unref();

    session._timeoutTimer = setTimeout(() => {
      if (!['succeeded', 'failed', 'cancelled', 'timeout'].includes(session.status) && !session._finalizing) {
        session.status = 'timeout';
        session.message = '等待扫码登录超时，已自动关闭临时浏览器并清理临时目录。';
        session.updatedAt = nowIso();
        void this._cleanupSessionResources(session);
      }
    }, timeoutMs);
    if (typeof session._timeoutTimer.unref === 'function') session._timeoutTimer.unref();

    this._sessions.set(id, session);
    this._activeSessionId = id;

    // 保留最近 10 条历史会话防止内存增长
    if (this._sessions.size > 10) {
      const oldestKey = this._sessions.keys().next().value;
      if (oldestKey && oldestKey !== this._activeSessionId) {
        this._sessions.delete(oldestKey);
      }
    }

    const serialized = this._serializeSession(session);
    return {
      ok: true,
      id: serialized.id,
      sessionId: serialized.sessionId,
      status: serialized.status,
      message: serialized.message,
      session: serialized,
    };
  }

  getStatus(sessionId = '') {
    const id = String(sessionId || this._activeSessionId || '').trim();
    if (!id) {
      return { ok: true, active: false, status: 'idle', session: null };
    }
    const session = this._sessions.get(id);
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '扫码登录会话不存在或已过期' };
    }
    const serialized = this._serializeSession(session);
    return {
      ok: true,
      active: !['succeeded', 'failed', 'cancelled', 'timeout'].includes(session.status),
      id: serialized.id,
      sessionId: serialized.sessionId,
      status: serialized.status,
      completed: serialized.completed,
      message: serialized.message,
      account: serialized.account,
      probe: serialized.probe,
      session: serialized,
    };
  }

  /** 用户点击「我已登录，立即读取」触发的强制提取 */
  async extractNow(sessionId = '') {
    const id = String(sessionId || this._activeSessionId || '').trim();
    const session = id ? this._sessions.get(id) : null;
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '当前没有进行中的扫码登录会话' };
    }
    if (session.status === 'succeeded') {
      const serialized = this._serializeSession(session);
      return {
        ok: true,
        extracted: true,
        id: serialized.id,
        sessionId: serialized.sessionId,
        status: serialized.status,
        completed: true,
        message: serialized.message,
        session: serialized,
        account: session.account,
        probe: session.probe,
      };
    }
    if (['failed', 'cancelled', 'timeout'].includes(session.status)) {
      const serialized = this._serializeSession(session);
      return {
        ok: false,
        status: 409,
        code: 'SESSION_ENDED',
        message: `该扫码会话已结束（${session.status}），请重新发起本机扫码登录。`,
        session: serialized,
      };
    }

    const res = await this._pollOnce(session, { force: true });
    const serialized = this._serializeSession(session);
    if (session.status === 'succeeded') {
      return {
        ok: true,
        extracted: true,
        id: serialized.id,
        sessionId: serialized.sessionId,
        status: serialized.status,
        completed: true,
        message: serialized.message,
        session: serialized,
        account: session.account,
        probe: session.probe,
      };
    }
    return {
      ok: false,
      status: 200,
      extracted: false,
      code: res?.code || 'LOGIN_NOT_DETECTED_YET',
      message: res?.message || '暂未检测到登录态，请在弹出的浏览器窗口中完成扫码并进入网盘主页后再试一次。',
      id: serialized.id,
      sessionId: serialized.sessionId,
      session: serialized,
    };
  }

  async cancelSession(sessionId = '', reason = 'user_cancelled') {
    const id = String(sessionId || this._activeSessionId || '').trim();
    const session = id ? this._sessions.get(id) : null;
    if (!session) {
      return { ok: true, cancelled: false, message: '当前无活跃扫码登录会话', session: null };
    }
    if (!['succeeded', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
      session.status = 'cancelled';
      session.message = reason === 'replaced_by_new_session' ? '已切换为新的扫码登录会话，旧窗口已关闭。' : '已取消扫码登录，临时浏览器与临时目录已彻底清理。';
      session.updatedAt = nowIso();
    }
    await this._cleanupSessionResources(session);
    const serialized = this._serializeSession(session);
    return {
      ok: true,
      cancelled: true,
      id: serialized.id,
      sessionId: serialized.sessionId,
      status: serialized.status,
      message: serialized.message,
      session: serialized,
    };
  }

  async disposeAll() {
    for (const session of this._sessions.values()) {
      await this._cleanupSessionResources(session);
    }
    this._activeSessionId = '';
  }
}
