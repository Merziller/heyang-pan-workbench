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
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createId, nowIso } from '../db/database.mjs';
import { buildCredentialHint } from './vault.mjs';
import { delay, sanitizeDiagnosticMessage } from './base.mjs';

const execFileAsync = promisify(execFile);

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
      loginUrl: 'https://passport.baidu.com/v2/?login&tpl=netdisk&u=https%3A%2F%2Fpan.baidu.com%2Fdisk%2Fmain',
      homeUrl: 'https://pan.baidu.com/',
      authType: 'cookie',
      credentialLabel: '百度 Cookie（含 BDUSS / STOKEN）',
      hint: '粘贴百度网盘完整 Cookie（需包含 BDUSS 与 STOKEN）',
      supportsBrowserLogin: true,
      browserLoginLabel: '直达百度账号官方扫码登录页，手机百度 App / 百度网盘扫码一键自动导入',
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
      loginUrl: 'https://www.alipan.com/sign/in',
      homeUrl: 'https://www.alipan.com/',
      authType: 'oauth_refresh_token',
      credentialLabel: '阿里云盘 refresh_token',
      hint: '粘贴阿里云盘 refresh_token（扫码一键登录可自动提取）',
      supportsBrowserLogin: true,
      browserLoginLabel: '直达阿里云盘官方扫码登录页，手机阿里云盘扫码一键自动提取令牌',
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
      loginUrl: 'https://console.cloud.google.com/apis/credentials?hl=zh-CN',
      authType: 'oauth2_or_service_account',
      credentialLabel: 'Google 官方 OAuth 2.0 / Service Account（免装 rclone）',
      hint: '推荐使用「Google 官方 OAuth 2.0 一键安全直连」（免装任何第三方工具），亦兼容 Service Account JSON 或 rclone remote',
      supportsBrowserLogin: false,
      supportsGoogleOAuth: true,
      browserLoginLabel: '推荐使用内置 Google 官方 OAuth 2.0 一键直连（无需安装 rclone）',
      requiredFields: [
        {
          key: 'client_id',
          label: 'Google Cloud OAuth Client ID（桌面应用类型）',
          required: true,
          httpOnly: false,
          description: '在 Google Cloud Console 创建“桌面应用”OAuth 客户端 ID，下载 credentials.json 导入或粘贴 Client ID / Secret，即可免装 rclone 官方直连。',
        },
        {
          key: 'client_secret',
          label: 'Google Cloud OAuth Client Secret',
          required: false,
          httpOnly: false,
          description: '与 Client ID 成对使用，工坊走标准 Loopback PKCE 官方授权换取 refresh_token 并以 AES-256-GCM 加密存库。',
        },
      ],
      steps: [
        {
          step: 1,
          title: '在 Google Cloud 启用 Drive API 并创建 OAuth 凭据',
          detail: '访问 Google Cloud Console → 启用 Google Drive API → 创建「OAuth 客户端 ID（桌面应用）」并下载 credentials.json（或直接使用 Service Account JSON）。',
        },
        {
          step: 2,
          title: '在工坊导入凭据并点击「打开 Google 官方安全授权页」',
          detail: '回到「04 号池节点」点击 Google Drive 添加，导入 credentials.json 或粘贴 Client ID/Secret，点击按钮在浏览器完成 Google 官方登录授权。',
        },
        {
          step: 3,
          title: '自动加密入库并探活（亦保留 rclone 可选兼容）',
          detail: '授权回调后工坊自动加密保存 refresh_token 并探活真实空间，全程纯官方 REST API v3 免装第三方 CLI；若已装 rclone 仍可切到 rclone 兼容模式。',
        },
      ],
      consoleScript: 'https://console.cloud.google.com/apis/library/drive.googleapis.com?hl=zh-CN',
      consoleScriptType: 'url',
      tips: 'Google 官方 OAuth 2.0 直连纯走官方 Drive API v3（支持 8MB 断点续传与零落盘内存分片），零第三方依赖、零风控；rclone 保留为可选兼容模式。',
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

function buildCookieHeaderFromCdp(cookies = [], domainSuffixes = [], { preferExactHosts = [] } = {}) {
  const map = new Map();
  const domainByName = new Map();
  const priorityByName = new Map();
  const preferred = (Array.isArray(preferExactHosts) ? preferExactHosts : []).map((h) => String(h || '').trim().toLowerCase().replace(/^\./, '')).filter(Boolean);

  for (const c of cookies || []) {
    if (!c || !c.name) continue;
    if (domainSuffixes.length > 0 && !cookieMatchesDomain(c.domain, domainSuffixes)) continue;
    const val = String(c.value ?? '');
    if (!val) continue;
    const normDom = String(c.domain || '').trim().toLowerCase().replace(/^\./, '');
    let prio = 1;
    if (preferred.some((h) => normDom === h)) prio = 100;
    else if (preferred.some((h) => normDom.endsWith(`.${h}`))) prio = 60;
    else if (normDom.includes('passport.')) prio = 0;

    const prevPrio = priorityByName.get(c.name) ?? -1;
    if (!map.has(c.name) || prio > prevPrio || (prio === prevPrio && val.length >= String(map.get(c.name)).length)) {
      map.set(c.name, val);
      domainByName.set(c.name, normDom);
      priorityByName.set(c.name, prio);
    }
  }
  const cookieHeader = [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  return { map, domainByName, cookieHeader };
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

function encodeCaiyunBasicToken(account = '', rawToken = '') {
  const acc = String(account || '').trim();
  const tok = String(rawToken || '').trim();
  if (!acc || !tok) return '';
  if (/^Basic\s+/i.test(tok) || /^Bearer\s+/i.test(tok)) return tok;
  return `Basic ${Buffer.from(`pc:${acc}:${tok}`, 'utf8').toString('base64')}`;
}

/**
 * 纯函数：根据网盘类型从本机 CDP 抓到的 cookies、页面 storage 与请求头快照中提取登录凭据。
 * 绝不输出任何明文日志。
 */
export function extractProviderCredential({ provider, cookies = [], storage = null, capturedHeaders = null, pageUrl = '', force = false } = {}) {
  const pid = String(provider || '').trim().toLowerCase();
  const ls = storage?.localStorage && typeof storage.localStorage === 'object' ? storage.localStorage : {};
  const ss = storage?.sessionStorage && typeof storage.sessionStorage === 'object' ? storage.sessionStorage : {};
  const headers = capturedHeaders && typeof capturedHeaders === 'object' ? capturedHeaders : {};
  const curUrl = String(pageUrl || storage?.url || '').trim().toLowerCase();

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
    const { map, domainByName, cookieHeader } = buildCookieHeaderFromCdp(cookies, ['baidu.com'], {
      preferExactHosts: ['pan.baidu.com'],
    });
    const bduss = String(map.get('BDUSS') || '').trim();
    const stoken = String(map.get('STOKEN') || '').trim();
    const stokenDomain = String(domainByName.get('STOKEN') || '').toLowerCase();
    const panPsc = String(map.get('PANPSC') || '').trim();
    const isPanStoken =
      stoken.length >= 8 &&
      (stokenDomain === 'pan.baidu.com' ||
        (stokenDomain !== 'passport.baidu.com' && !stokenDomain.endsWith('.passport.baidu.com') && (Boolean(panPsc) || curUrl.includes('pan.baidu.com/disk'))));
    const hasReadySession = bduss.length >= 12 && (isPanStoken || (Boolean(panPsc) && stoken.length >= 8) || force);

    if (hasReadySession) {
      const matchedKeys = ['BDUSS', 'STOKEN', 'PANPSC'].filter((k) => map.has(k));
      return {
        detected: true,
        provider: 'baidu',
        credential: { cookie: cookieHeader, bduss, stoken: isPanStoken || panPsc ? stoken : '' },
        matchedKeys,
        summary: `已捕获百度网盘会话 (${matchedKeys.join(' + ')})`,
      };
    }
    return {
      detected: false,
      provider: 'baidu',
      reason: bduss
        ? '已检测到百度主账号 BDUSS，正在等待自动跳转至 pan.baidu.com 主页签发网盘专用 STOKEN…'
        : '等待百度网盘扫码登录（尚未检测到 BDUSS）',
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
    // 一并提取官方网页已合法签发的 captcha_token（优先取有效截止时间最新的：/v1/shield/captcha/init 响应体、请求头 X-Captcha-Token 或 localStorage.captcha_*）
    let captchaToken = String(headers['x-captcha-token'] || '').trim();
    const headerCapExp = Number(headers['x-xl-captcha-expires-at-ms'] || 0);
    // 迅雷 captcha_token 真实有效期为 300s，缺失显式过期时间时按 240s 保守估算以便提前自动续签（绝不再误设 25 分钟）
    let captchaExpiresAtMs = captchaToken ? (headerCapExp > Date.now() ? headerCapExp : Date.now() + 240 * 1000) : 0;
    for (const store of [ls, ss]) {
      for (const [ck, cv] of Object.entries(store)) {
        if (!/^captcha_/i.test(ck)) continue;
        const capObj = safeParseJsonObject(cv);
        const tok = String(capObj?.token || capObj?.captcha_token || '').trim();
        if (tok.length >= 12) {
          const expRaw = Number(capObj?.expires_at || capObj?.expires_at_ms || 0);
          const expIn = Number(capObj?.expires_in || 0);
          let expMs = Date.now() + 240 * 1000;
          if (expRaw > 1e12) expMs = expRaw;
          else if (expRaw > 1e9) expMs = expRaw * 1000;
          else if (expIn > 0) expMs = Date.now() + expIn * 1000;
          // 若 storage 中拿到更新的未过期令牌则优先采用，否则保留网络层刚抓到的更新令牌
          if (!captchaToken || expMs >= captchaExpiresAtMs) {
            captchaToken = tok;
            captchaExpiresAtMs = expMs;
          }
          break;
        }
      }
    }

    for (const [k, raw] of Object.entries(ls)) {
      if (!/credential|token/i.test(k) && !String(raw || '').includes('refresh_token')) continue;
      const parsed = safeParseJsonObject(raw);
      if (!parsed) continue;
      const refreshToken = String(parsed.refresh_token || '').trim();
      const accessToken = String(parsed.access_token || '').trim();
      if (refreshToken.length >= 12 || (force && accessToken.length >= 12)) {
        const clientMatch = /^credentials_([A-Za-z0-9_-]+)$/.exec(k);
        const deviceId = String(headers['x-device-id'] || ls.deviceid || ls.xl_device_id || parsed.device_id || '').trim();
        const rawCid = String(headers['x-client-id'] || parsed.client_id || clientMatch?.[1] || 'Xqp0kJBXWhwaTpB6').trim();
        const clientId = rawCid === 'Xqp0kJBXWhwatpB6' ? 'Xqp0kJBXWhwaTpB6' : rawCid;
        let expiresAtMs = 0;
        const parsedExpAt = Number(parsed.expires_at || parsed.expires_at_ms || 0);
        const parsedExpIn = Number(parsed.expires_in || 0);
        if (parsedExpAt > 1e12) expiresAtMs = parsedExpAt;
        else if (parsedExpAt > 1e9) expiresAtMs = parsedExpAt * 1000;
        else if (parsedExpIn > 0) expiresAtMs = Date.now() + parsedExpIn * 1000;
        else if (accessToken) expiresAtMs = Date.now() + 2 * 3600 * 1000;

        const captchaSign = String(headers['x-xl-captcha-sign'] || '').trim();
        const captchaTimestamp = String(headers['x-xl-captcha-timestamp'] || '').trim();
        const clientVersion = String(headers['x-xl-client-version'] || headers['x-client-version'] || '').trim();
        const packageName = String(headers['x-xl-package-name'] || headers['x-package-name'] || '').trim();
        let algorithms = [];
        if (Array.isArray(storage?.xunleiAlgorithms)) {
          algorithms = storage.xunleiAlgorithms.map((s) => String(s || '')).filter(Boolean);
        } else if (typeof headers['x-xl-captcha-algorithms'] === 'string' && headers['x-xl-captcha-algorithms'].startsWith('[')) {
          try {
            const arr = JSON.parse(headers['x-xl-captcha-algorithms']);
            if (Array.isArray(arr)) algorithms = arr.map((s) => String(s || '')).filter(Boolean);
          } catch {
            // ignore malformed algorithms JSON
          }
        }
        const hasWriteSession = Boolean(captchaToken && (captchaSign || algorithms.length > 0));

        return {
          detected: true,
          provider: 'xunlei',
          hasWriteSession,
          credential: {
            refresh_token: refreshToken,
            access_token: accessToken,
            client_id: clientId,
            device_id: deviceId,
            user_id: String(parsed.sub || parsed.user_id || '').trim(),
            ...(expiresAtMs ? { expires_at_ms: expiresAtMs } : {}),
            ...(captchaToken ? { captcha_token: captchaToken, captcha_expires_at_ms: captchaExpiresAtMs } : {}),
            ...(captchaSign ? { captcha_sign: captchaSign } : {}),
            ...(captchaTimestamp ? { captcha_timestamp: captchaTimestamp } : {}),
            ...(algorithms.length > 0 ? { algorithms } : {}),
            ...(clientVersion ? { client_version: clientVersion } : {}),
            ...(packageName ? { package_name: packageName } : {}),
          },
          matchedKeys: [
            refreshToken ? 'refresh_token' : 'access_token',
            ...(captchaToken ? ['captcha_token'] : []),
            ...(captchaSign ? ['captcha_sign'] : []),
            ...(algorithms.length > 0 ? ['algorithms'] : []),
          ],
          summary: hasWriteSession
            ? '已捕获迅雷云盘 OAuth 与完整可续签写入会话令牌'
            : captchaToken
              ? '已捕获迅雷云盘 OAuth 与会话风控令牌'
              : '已捕获迅雷云盘 OAuth 令牌',
        };
      }
    }
    return { detected: false, provider: 'xunlei', reason: '等待迅雷云盘扫码登录（尚未检测到 refresh_token）' };
  }

  if (pid === 'caiyun') {
    const { map, cookieHeader } = buildCookieHeaderFromCdp(cookies, ['139.com']);
    const orchestoken = String(map.get('ORCHES-C-TOKEN') || '').trim();
    const orchesAccount = String(map.get('ORCHES-C-ACCOUNT') || '').trim();
    const orchesEnc = String(map.get('ORCHES-I-ACCOUNT-ENCRYPT') || '').trim();
    const orchesSimplify = String(map.get('ORCHES-I-ACCOUNT-SIMPLIFY') || '').trim();
    const cookieAuth = String(map.get('authorization') || map.get('Authorization') || '').trim();

    let authToken = '';
    let account = orchesAccount;
    const matchedKeys = [];

    // 1. 最优先：CDP Network.enable 实时拦截的 *.139.com 请求头 Authorization
    const capturedAuth = String(headers.authorization || '').trim();
    if (/^(?:Basic|Bearer)\s+[A-Za-z0-9+/=._-]{12,}$/i.test(capturedAuth)) {
      authToken = capturedAuth;
      matchedKeys.push('Network:Authorization');
    }

    // 2. 次优先：页面 Vue Store (window.MCloudVM.$store.state.auth)
    const vueAuth = storage?.vueAuth && typeof storage.vueAuth === 'object' ? storage.vueAuth : null;
    if (vueAuth) {
      if (!account && vueAuth.accountPhone) account = String(vueAuth.accountPhone).trim();
      const vueRawAuth = String(vueAuth.authorization || '').trim();
      if (!authToken && /^(?:Basic|Bearer)\s+[A-Za-z0-9+/=._-]{12,}$/i.test(vueRawAuth)) {
        authToken = vueRawAuth;
        matchedKeys.push('VueStore:Authorization');
      } else if (!authToken && account && (vueAuth.token || vueAuth.authToken)) {
        authToken = encodeCaiyunBasicToken(account, vueAuth.token || vueAuth.authToken);
        if (authToken) matchedKeys.push('VueStore:BasicToken');
      }
    }

    // 3. 页面 localStorage / sessionStorage
    if (!authToken) {
      for (const store of [ls, ss]) {
        for (const [k, v] of Object.entries(store)) {
          const str = String(v || '').trim();
          if (/^(?:Basic|Bearer)\s+[A-Za-z0-9+/=._-]{12,}$/i.test(str)) {
            authToken = str;
            matchedKeys.push(`Storage:${k}`);
            break;
          }
          if (/auth|token|user|login/i.test(k)) {
            const parsed = safeParseJsonObject(str);
            const candidate = String(parsed?.authorization || parsed?.auth_token || parsed?.authToken || parsed?.token || '').trim();
            if (!account && (parsed?.account || parsed?.accountPhone)) {
              account = String(parsed.account || parsed.accountPhone).trim();
            }
            if (/^(?:Basic|Bearer)\s+[A-Za-z0-9+/=._-]{12,}$/i.test(candidate)) {
              authToken = candidate;
              matchedKeys.push(`Storage:${k}`);
              break;
            }
          }
        }
        if (authToken) break;
      }
    }

    // 4. Cookie 中的 authorization 或 ORCHES-C-TOKEN + ORCHES-C-ACCOUNT / ENCRYPT / SIMPLIFY
    if (!authToken && /^(?:Basic|Bearer)\s+[A-Za-z0-9+/=._-]{12,}$/i.test(decodeURIComponent(cookieAuth || ''))) {
      authToken = decodeURIComponent(cookieAuth);
      matchedKeys.push('Cookie:authorization');
    }
    if (!authToken && orchestoken.length >= 8 && account) {
      authToken = encodeCaiyunBasicToken(account, orchestoken);
      if (authToken) matchedKeys.push('ORCHES-C-TOKEN+ACCOUNT');
    }

    const hasOrchesSession =
      orchestoken.length >= 8 &&
      (Boolean(orchesEnc) || Boolean(orchesAccount) || Boolean(orchesSimplify) || force);

    // 严禁仅凭神策分析 sajs 等普通 Cookie 判定移动云盘登录成功；必须拿到真实 Basic/Bearer Authorization 或 ORCHES-C-TOKEN 会话
    if (authToken || hasOrchesSession) {
      const credObj = {
        auth_token: authToken || orchestoken,
        cookie: cookieHeader,
        ...(account ? { account } : {}),
        ...(headers['mcloud-skey'] ? { mcloud_skey: String(headers['mcloud-skey']).trim() } : {}),
        ...(headers['mcloud-client'] ? { mcloud_client: String(headers['mcloud-client']).trim() } : {}),
        ...(headers['mcloud-channel'] ? { mcloud_channel: String(headers['mcloud-channel']).trim() } : {}),
        ...(headers['x-deviceinfo'] ? { x_deviceinfo: String(headers['x-deviceinfo']).trim() } : {}),
      };
      return {
        detected: true,
        provider: 'caiyun',
        credential: credObj,
        matchedKeys: matchedKeys.length > 0 ? matchedKeys : [authToken ? 'Authorization' : 'ORCHES-C-TOKEN'],
        summary: '已捕获移动云盘登录会话',
      };
    }
    return {
      detected: false,
      provider: 'caiyun',
      reason: '等待中国移动云盘登录完成（尚未检测到 Authorization 请求头或 ORCHES-C-TOKEN 会话；若已进入文件主页请点击一次任意文件夹或点击「立即提取」）',
    };
  }

  return { detected: false, provider: pid, reason: `暂不支持 ${pid} 的浏览器扫码提取` };
}

const SITE_MULTI_PART_TLDS = new Set([
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'co.uk',
  'org.uk',
  'co.jp',
  'com.hk',
  'com.tw',
]);

function deriveSiteRegistrableDomain(hostname = '') {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\.+/, '').replace(/^\[|\]$/g, '');
  if (!h || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(':')) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return h;
  const lastTwo = parts.slice(-2).join('.');
  if (SITE_MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

function isPrivateOrLoopbackSiteHost(hostname = '') {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m172 = /^172\.(\d{1,3})\./.exec(h);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^(?:fc|fd|fe80)/i.test(h)) return true;
  return false;
}

/**
 * 纯函数：从本机 CDP 全量 Cookie（含 HttpOnly）中提取目标站点主域与精确域的 Cookie 请求头。
 * 绝不输出任何明文日志。
 */
export function extractCustomSiteCookies({ cookies = [], targetHosts = [] } = {}) {
  const rawHosts = (Array.isArray(targetHosts) ? targetHosts : [targetHosts])
    .map((h) => String(h || '').trim().toLowerCase().replace(/^\[|\]$/g, ''))
    .filter(Boolean);
  const domainSuffixes = [...new Set(rawHosts.map((h) => deriveSiteRegistrableDomain(h)).filter(Boolean))];
  const { map, cookieHeader } = buildCookieHeaderFromCdp(cookies, domainSuffixes, {
    preferExactHosts: rawHosts,
  });
  const cookieNames = [...map.keys()].slice(0, 8);
  return {
    cookieHeader,
    cookieCount: map.size,
    cookieNames,
    cookieHint: cookieHeader ? buildCredentialHint(cookieHeader) : '',
    matchedDomains: domainSuffixes,
  };
}

const PROVIDER_STORAGE_HOSTS = Object.freeze({
  aliyun: ['alipan.com', 'aliyundrive.com'],
  xunlei: ['pan.xunlei.com', 'xunlei.com'],
  caiyun: ['yun.139.com', '139.com'],
});

const PROVIDER_PAGE_HOSTS = Object.freeze({
  quark: ['quark.cn'],
  baidu: ['baidu.com'],
  uc: ['uc.cn'],
  aliyun: ['alipan.com', 'aliyundrive.com'],
  xunlei: ['xunlei.com'],
  caiyun: ['139.com'],
});

function psSingleQuote(str) {
  return `'${String(str || '').replace(/'/g, "''")}'`;
}

function quoteWinCmdArg(arg) {
  const s = String(arg ?? '');
  if (!s) return '""';
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export const LOGIN_WINDOW_BOUNDS = Object.freeze({
  left: 140,
  top: 70,
  width: 1240,
  height: 820,
});

/**
 * Windows 交互桌面前台强拉起浏览器：
 * 1. 优先通过 WScript.Shell.Run(cmd, 1, false)（1 = SW_SHOWNORMAL）强制以正常显示窗口启动，彻底脱离父进程隐藏属性继承；
 * 2. 若 COM 对象不可用则自动降级为 Start-Process -WindowStyle Normal -PassThru；
 * 3. 同时只读探测当前线程所属 Windows Desktop 名称（Default 为交互桌面，非 Default 为后台隔离桌面）。
 */
export async function launchVisibleBrowserWindows({ executablePath, args = [], execFileFn = execFileAsync } = {}) {
  const cmdLine = [quoteWinCmdArg(executablePath), ...args.map(quoteWinCmdArg)].join(' ');
  const argListExpr = args.map((a) => psSingleQuote(a)).join(', ');
  const psCommand = `
$ErrorActionPreference = 'SilentlyContinue'
$desktopName = 'Default'
try {
  Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class HeyangDesktopProbe {
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint dwThreadId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);
  public static string Name() {
    IntPtr d = GetThreadDesktop(GetCurrentThreadId());
    var sb = new StringBuilder(256);
    int n = 0;
    if (GetUserObjectInformation(d, 2, sb, 256, out n) && sb.Length > 0) return sb.ToString();
    return "Default";
  }
}
"@
  $desktopName = [HeyangDesktopProbe]::Name()
} catch {}

$mode = 'win32_wscript'
$pidVal = 0
try {
  $ws = New-Object -ComObject WScript.Shell
  [void]$ws.Run(${psSingleQuote(cmdLine)}, 1, $false)
} catch {
  $mode = 'win32_start_process'
  $argList = @(${argListExpr})
  $p = Start-Process -FilePath ${psSingleQuote(executablePath)} -ArgumentList $argList -WindowStyle Normal -PassThru
  if ($p) { $pidVal = [int]$p.Id }
}
@{ ok = $true; pid = $pidVal; launchMode = $mode; desktopName = $desktopName } | ConvertTo-Json -Compress
`;

  const { stdout } = await execFileFn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCommand],
    { windowsHide: true, timeout: 15000 }
  );
  const lines = String(stdout || '')
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || '{}';
  let parsed = {};
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    const pidMatch = /(\d+)/.exec(lastLine);
    parsed = { pid: pidMatch ? Number(pidMatch[1]) : 0 };
  }
  const desktopName = String(parsed.desktopName || 'Default');
  return {
    pid: Number(parsed.pid || 0),
    launchMode: String(parsed.launchMode || 'win32_wscript'),
    desktopName,
    desktopIsolated: desktopName.toLowerCase() !== 'default',
  };
}

/**
 * 通过 Win32 EnumWindows 精确查找目标临时浏览器的真正主窗口（Chrome_WidgetWin_1，避开 50x50 输入法指示器幽灵窗），
 * 并使用 AllowSetForegroundWindow + AttachThreadInput + ShowWindow(SW_RESTORE) + TOPMOST/NOTOPMOST + SetForegroundWindow 强置顶，
 * 返回 { ok, focused, windowVisible, isForeground, pid, hwnd, windowTitle, rect, desktopName, desktopIsolated }。
 */
export async function focusBrowserWindowWindows({ pid = 0, port = 0, profileDir = '', bounds = LOGIN_WINDOW_BOUNDS, execFileFn = execFileAsync } = {}) {
  const safePid = Math.max(0, Number(pid || 0));
  const safePort = Math.max(0, Number(port || 0));
  const safeProfile = String(profileDir || '').trim();
  const bLeft = Number(bounds?.left ?? LOGIN_WINDOW_BOUNDS.left);
  const bTop = Number(bounds?.top ?? LOGIN_WINDOW_BOUNDS.top);
  const bWidth = Number(bounds?.width ?? LOGIN_WINDOW_BOUNDS.width);
  const bHeight = Number(bounds?.height ?? LOGIN_WINDOW_BOUNDS.height);

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[StructLayout(LayoutKind.Sequential)]
public struct HeyangRect {
  public int Left;
  public int Top;
  public int Right;
  public int Bottom;
}

public class HeyangWinCandidate {
  public long Hwnd;
  public uint Pid;
  public string ClassName;
  public string Title;
  public bool Visible;
  public int Left;
  public int Top;
  public int Width;
  public int Height;
  public int Score;
}

public static class HeyangWin32FocusV2 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out HeyangRect rect);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint dwThreadId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, int nLength, out int lpnLengthNeeded);

  public static string GetDesktopName() {
    IntPtr d = GetThreadDesktop(GetCurrentThreadId());
    var sb = new StringBuilder(256);
    int n = 0;
    if (GetUserObjectInformation(d, 2, sb, 256, out n) && sb.Length > 0) return sb.ToString();
    return "Default";
  }

  public static HeyangWinCandidate FindBestBrowserWindow(HashSet<uint> pids) {
    HeyangWinCandidate best = null;
    EnumWindows((h, l) => {
      uint p = 0;
      GetWindowThreadProcessId(h, out p);
      if (!pids.Contains(p)) return true;
      var clsSb = new StringBuilder(128);
      GetClassName(h, clsSb, 128);
      string cls = clsSb.ToString();
      // 严禁命中输入法浮窗 / Tooltip / 消息窗
      if (!cls.StartsWith("Chrome_WidgetWin_", StringComparison.OrdinalIgnoreCase)) return true;
      IntPtr owner = GetWindow(h, 4);
      if (owner != IntPtr.Zero) return true;
      var titleSb = new StringBuilder(256);
      GetWindowText(h, titleSb, 256);
      string title = titleSb.ToString().Trim();
      bool vis = IsWindowVisible(h);
      HeyangRect r;
      GetWindowRect(h, out r);
      int w = Math.Max(0, r.Right - r.Left);
      int ht = Math.Max(0, r.Bottom - r.Top);

      int score = 0;
      if (cls.Equals("Chrome_WidgetWin_1", StringComparison.OrdinalIgnoreCase)) score += 100;
      if (vis) score += 60;
      if (title.Length > 0) score += 50;
      if (title.IndexOf("Edge", StringComparison.OrdinalIgnoreCase) >= 0 || title.IndexOf("Chrome", StringComparison.OrdinalIgnoreCase) >= 0) score += 40;
      if (w >= 300 && ht >= 200) score += 40;
      if (w < 100 || ht < 100) score -= 80;

      if (best == null || score > best.Score) {
        best = new HeyangWinCandidate {
          Hwnd = h.ToInt64(),
          Pid = p,
          ClassName = cls,
          Title = title,
          Visible = vis,
          Left = r.Left,
          Top = r.Top,
          Width = w,
          Height = ht,
          Score = score
        };
      }
      return true;
    }, IntPtr.Zero);
    return best;
  }
}
"@

$desktopName = [HeyangWin32FocusV2]::GetDesktopName()
$pidSet = New-Object System.Collections.Generic.HashSet[uint32]
if (${safePid} -gt 0) { [void]$pidSet.Add([uint32]${safePid}) }
$wmi = Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'"
foreach ($w in $wmi) {
  $cmd = [string]$w.CommandLine
  if ((${safePort} -gt 0 -and $cmd -like "*--remote-debugging-port=${safePort}*") -or (${psSingleQuote(safeProfile)} -and $cmd -like "*${safeProfile.replace(/'/g, "''")}*")) {
    [void]$pidSet.Add([uint32]$w.ProcessId)
  }
}

$best = $null
if ($pidSet.Count -gt 0) {
  $best = [HeyangWin32FocusV2]::FindBestBrowserWindow($pidSet)
}

if (-not $best -or $best.Hwnd -eq 0) {
  @{ ok = $false; focused = $false; windowVisible = $false; isForeground = $false; pid = 0; hwnd = 0; windowTitle = ''; desktopName = $desktopName; desktopIsolated = ($desktopName -ne 'Default') } | ConvertTo-Json -Compress
  exit 0
}

$hwnd = [IntPtr]$best.Hwnd
$fg = [HeyangWin32FocusV2]::GetForegroundWindow()
$curTid = [HeyangWin32FocusV2]::GetCurrentThreadId()
$fgPid = [uint32]0
$fgTid = [uint32]0
if ($fg -ne [IntPtr]::Zero) { $fgTid = [HeyangWin32FocusV2]::GetWindowThreadProcessId($fg, [ref]$fgPid) }
$tgtPid = [uint32]0
$tgtTid = [HeyangWin32FocusV2]::GetWindowThreadProcessId($hwnd, [ref]$tgtPid)

[void][HeyangWin32FocusV2]::AllowSetForegroundWindow(-1)
if ($fgTid -ne 0 -and $fgTid -ne $curTid) { [void][HeyangWin32FocusV2]::AttachThreadInput($curTid, $fgTid, $true) }
if ($tgtTid -ne 0 -and $tgtTid -ne $curTid) { [void][HeyangWin32FocusV2]::AttachThreadInput($curTid, $tgtTid, $true) }

[void][HeyangWin32FocusV2]::ShowWindow($hwnd, 9)
# 0x0040 = SWP_SHOWWINDOW（不使用 NOMOVE/NOSIZE，确保落在主屏可见区域 (140,70,1240,820)）
[void][HeyangWin32FocusV2]::SetWindowPos($hwnd, [IntPtr](-1), ${bLeft}, ${bTop}, ${bWidth}, ${bHeight}, 0x0040)
[void][HeyangWin32FocusV2]::SetWindowPos($hwnd, [IntPtr](-2), ${bLeft}, ${bTop}, ${bWidth}, ${bHeight}, 0x0040)
[void][HeyangWin32FocusV2]::BringWindowToTop($hwnd)
$setFg = [HeyangWin32FocusV2]::SetForegroundWindow($hwnd)

if ($tgtTid -ne 0 -and $tgtTid -ne $curTid) { [void][HeyangWin32FocusV2]::AttachThreadInput($curTid, $tgtTid, $false) }
if ($fgTid -ne 0 -and $fgTid -ne $curTid) { [void][HeyangWin32FocusV2]::AttachThreadInput($curTid, $fgTid, $false) }

$afterRect = New-Object HeyangRect
[void][HeyangWin32FocusV2]::GetWindowRect($hwnd, [ref]$afterRect)
$visAfter = [HeyangWin32FocusV2]::IsWindowVisible($hwnd)
$fgAfter = [HeyangWin32FocusV2]::GetForegroundWindow()

$obj = @{
  ok = [bool]$visAfter
  focused = [bool]($setFg -or ([int64]$fgAfter -eq [int64]$hwnd) -or $visAfter)
  windowVisible = [bool]$visAfter
  isForeground = ([int64]$fgAfter -eq [int64]$hwnd)
  pid = [int]$best.Pid
  hwnd = [int64]$best.Hwnd
  className = [string]$best.ClassName
  windowTitle = [string]$best.Title
  desktopName = [string]$desktopName
  desktopIsolated = ($desktopName -ne 'Default')
  rect = @{
    left = [int]$afterRect.Left
    top = [int]$afterRect.Top
    right = [int]$afterRect.Right
    bottom = [int]$afterRect.Bottom
    width = [int]($afterRect.Right - $afterRect.Left)
    height = [int]($afterRect.Bottom - $afterRect.Top)
  }
}
$obj | ConvertTo-Json -Compress -Depth 4
`;
  try {
    const { stdout } = await execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { windowsHide: true, timeout: 12000 }
    );
    const lines = String(stdout || '')
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const lastJson = lines[lines.length - 1] || '{}';
    const parsed = JSON.parse(lastJson);
    const desktopName = String(parsed.desktopName || 'Default');
    return {
      ok: Boolean(parsed.ok && Number(parsed.hwnd || 0) !== 0),
      focused: Boolean(parsed.focused || parsed.ok),
      windowVisible: Boolean(parsed.windowVisible ?? parsed.ok),
      isForeground: Boolean(parsed.isForeground),
      pid: Number(parsed.pid || 0),
      hwnd: Number(parsed.hwnd || 0),
      className: String(parsed.className || 'Chrome_WidgetWin_1'),
      windowTitle: String(parsed.windowTitle || ''),
      rect: parsed.rect || null,
      desktopName,
      desktopIsolated: desktopName.toLowerCase() !== 'default',
    };
  } catch (err) {
    return {
      ok: false,
      focused: false,
      windowVisible: false,
      isForeground: false,
      pid: 0,
      hwnd: 0,
      windowTitle: '',
      rect: null,
      desktopName: '',
      desktopIsolated: false,
      message: sanitizeDiagnosticMessage(err?.message || err),
    };
  }
}

/** 兜底强杀指定临时 CDP 端口或 profile 目录对应的残留 Windows 浏览器进程 */
async function killBrowserProcessesWindows({ pid = 0, port = 0, profileDir = '', execFileFn = execFileAsync } = {}) {
  const safePid = Math.max(0, Number(pid || 0));
  const safePort = Math.max(0, Number(port || 0));
  const safeProfile = String(profileDir || '').trim();
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$pids = New-Object System.Collections.Generic.HashSet[int]
if (${safePid} -gt 0) { [void]$pids.Add(${safePid}) }
$wmi = Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'"
foreach ($w in $wmi) {
  $cmd = [string]$w.CommandLine
  if ((${safePort} -gt 0 -and $cmd -like "*--remote-debugging-port=${safePort}*") -or (${psSingleQuote(safeProfile)} -and $cmd -like "*${safeProfile.replace(/'/g, "''")}*")) {
    [void]$pids.Add([int]$w.ProcessId)
  }
}
foreach ($id in $pids) {
  Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
}
`;
  try {
    await execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { windowsHide: true, timeout: 8000 }
    );
  } catch {
    // ignore cleanup errors
  }
}

/** 检查临时浏览器对应的 Windows 进程是否仍在运行 */
async function isBrowserAliveWindows({ pid = 0, port = 0, execFileFn = execFileAsync } = {}) {
  const safePid = Math.max(0, Number(pid || 0));
  const safePort = Math.max(0, Number(port || 0));
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$alive = $false
if (${safePid} -gt 0 -and (Get-Process -Id ${safePid} -ErrorAction SilentlyContinue)) { $alive = $true }
if (-not $alive -and ${safePort} -gt 0) {
  $w = Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like "*--remote-debugging-port=${safePort}*" } | Select-Object -First 1
  if ($w) { $alive = $true }
}
if ($alive) { Write-Output '1' } else { Write-Output '0' }
`;
  try {
    const { stdout } = await execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { windowsHide: true, timeout: 5000 }
    );
    return String(stdout || '').trim().endsWith('1');
  } catch {
    return false;
  }
}

/** 原生零依赖 CDP 单次命令发送器（仅连接 127.0.0.1 loopback WebSocket） */
async function sendCdpCommand(wsUrl, method, params = {}, timeoutMs = 4500) {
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

async function fetchCdpTargets(port, timeoutMs = 3500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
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
  return { pageTargets, versionInfo };
}

function selectPrimaryPageTarget(pageTargets = [], provider = '') {
  if (!pageTargets.length) return null;
  const hosts = PROVIDER_PAGE_HOSTS[provider] || [];
  const byHost = pageTargets.find((t) => hosts.some((h) => String(t.url || '').toLowerCase().includes(h)));
  if (byHost) return byHost;
  const nonBlank = pageTargets.find((t) => {
    const u = String(t.url || '').toLowerCase();
    return u.startsWith('http://') || u.startsWith('https://');
  });
  return nonBlank || pageTargets[0];
}

/** 通过 CDP Browser.setWindowBounds + Page.bringToFront 将登录窗口摆放到主屏可见区并前置 */
async function bringCdpWindowToFront({ port, provider = '', bounds = LOGIN_WINDOW_BOUNDS } = {}) {
  if (!port) return { ok: false };
  try {
    const { pageTargets, versionInfo } = await fetchCdpTargets(port, 2500);
    const target = selectPrimaryPageTarget(pageTargets, provider);
    const browserWs = versionInfo?.webSocketDebuggerUrl || '';
    if (browserWs && target?.id) {
      const winInfo = await sendCdpCommand(browserWs, 'Browser.getWindowForTarget', { targetId: target.id }, 2500).catch(() => null);
      if (winInfo?.windowId) {
        await sendCdpCommand(
          browserWs,
          'Browser.setWindowBounds',
          {
            windowId: winInfo.windowId,
            bounds: {
              windowState: 'normal',
              left: Number(bounds?.left ?? LOGIN_WINDOW_BOUNDS.left),
              top: Number(bounds?.top ?? LOGIN_WINDOW_BOUNDS.top),
              width: Number(bounds?.width ?? LOGIN_WINDOW_BOUNDS.width),
              height: Number(bounds?.height ?? LOGIN_WINDOW_BOUNDS.height),
            },
          },
          2500
        ).catch(() => {});
      }
    }
    if (target?.webSocketDebuggerUrl) {
      await sendCdpCommand(target.webSocketDebuggerUrl, 'Page.bringToFront', {}, 2500).catch(() => {});
    }
    return { ok: Boolean(target) };
  } catch {
    return { ok: false };
  }
}

async function dispatchCdpClick(wsUrl, x, y) {
  const cx = Math.round(Number(x || 0));
  const cy = Math.round(Number(y || 0));
  if (cx <= 0 || cy <= 0) return false;
  await sendCdpCommand(wsUrl, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', clickCount: 0 }, 2500).catch(() => {});
  await sendCdpCommand(wsUrl, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 }, 2500);
  await sendCdpCommand(wsUrl, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 }, 2500);
  return true;
}

/** 复用单条 CDP WebSocket 会话执行连续多条命令（避免频繁重连与孤立世界句柄失效） */
async function withCdpSession(wsUrl, fn, timeoutMs = 12000) {
  const WebSocketCtor = globalThis.WebSocket;
  if (typeof WebSocketCtor !== 'function') {
    throw new Error('当前 Node 运行时不支持原生 WebSocket');
  }
  const ws = new WebSocketCtor(wsUrl);
  let nextId = 1;
  const pending = new Map();

  const cleanupAll = (err) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
    try {
      ws.close();
    } catch {
      // ignore
    }
  };

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), Math.min(4500, timeoutMs));
    ws.addEventListener('open', () => {
      clearTimeout(t);
      resolve();
    });
    ws.addEventListener('error', () => {
      clearTimeout(t);
      reject(new Error('无法连接本地 CDP WebSocket'));
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || '{}'));
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(msg.error.message || 'CDP 命令失败'));
          else entry.resolve(msg.result || {});
        }
      } catch {
        // ignore
      }
    });
    ws.addEventListener('close', () => {
      cleanupAll(new Error('CDP WebSocket 已关闭'));
    });
  });

  const send = (method, params = {}, cmdTimeoutMs = 4500) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, cmdTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });

  try {
    return await fn(send);
  } finally {
    cleanupAll(new Error('CDP session closed'));
  }
}

/**
 * 迅雷云盘跨域同站 iframe (`i.xunlei.com`) 零竞态精准扫码探测与切换：
 * - 通过 Page.getFrameTree + Page.createIsolatedWorld 直接读写真实登录子帧 DOM；
 * - 若未重定向完成或仍处于加载态，返回 loading，绝不盲点坐标、绝不提前锁死、绝不误返手机号登录页；
 * - 仅在检测到 `.xluweb-login-change__code`（切至扫码按钮）时点击切换，切后等待二维码真正渲染出 `naturalWidth >= 60` 再返回精确坐标。
 */
async function probeAndEnsureXunleiFrameQr(wsUrl) {
  try {
    return await withCdpSession(wsUrl, async (send) => {
      const findXunleiFrame = async () => {
        const { frameTree } = await send('Page.getFrameTree', {});
        const frames = [];
        const walk = (node) => {
          if (!node) return;
          if (node.frame) frames.push(node.frame);
          for (const child of node.childFrames || []) walk(child);
        };
        walk(frameTree);
        return frames.find((f) => String(f.url || '').includes('i.xunlei.com')) || null;
      };

      const xlFrame = await findXunleiFrame();
      if (!xlFrame?.id) return { status: 'loading', reason: 'xunlei_iframe_not_mounted' };

      const { executionContextId } = await send('Page.createIsolatedWorld', {
        frameId: xlFrame.id,
        worldName: 'heyang_xunlei_qr_probe',
      });

      const inspectQrInFrame = async () => {
        const res = await send('Runtime.evaluate', {
          contextId: executionContextId,
          expression: `(() => {
            const imgs = [...document.querySelectorAll('img, canvas')];
            for (const el of imgs) {
              const r = el.getBoundingClientRect();
              if (r.width < 100 || r.width > 340 || r.height < 100 || r.height > 340) continue;
              const ratio = r.width / Math.max(1, r.height);
              if (ratio < 0.82 || ratio > 1.22) continue;
              const srcAttr = String(el.getAttribute('src') || '');
              if (el.tagName === 'IMG' && (!el.complete || el.naturalWidth < 60)) continue;
              if (el.tagName === 'CANVAS' || srcAttr.startsWith('data:image/') || /qr|code/i.test(srcAttr + ' ' + String(el.className || ''))) {
                return { status: 'qr_ready', qrRect: { x: r.left, y: r.top, w: r.width, h: r.height } };
              }
            }
            const sw = document.querySelector('.xluweb-login-change__code') || document.querySelector('.xlucommon-login-icon-code');
            if (sw) {
              const sr = sw.getBoundingClientRect();
              if (sr.width >= 16 && sr.height >= 16) {
                return { status: 'need_switch' };
              }
            }
            const bodyTxt = (document.body?.innerText || '').trim();
            if (/扫码登录|打开手机迅雷/.test(bodyTxt)) {
              return { status: 'qr_loading' };
            }
            return { status: 'loading' };
          })()`,
          returnByValue: true,
        });
        return res?.result?.value || { status: 'loading' };
      };

      let state = await inspectQrInFrame();
      if (state.status === 'qr_ready') return state;

      if (state.status === 'need_switch') {
        await send('Runtime.evaluate', {
          contextId: executionContextId,
          expression: `(() => {
            const sw = document.querySelector('.xluweb-login-change__code') || document.querySelector('.xlucommon-login-icon-code');
            if (sw) { sw.click(); return true; }
            return false;
          })()`,
          returnByValue: true,
        });

        // 切至扫码后轮询等待真实二维码图像渲染完毕（最多 3.2 秒）
        for (let i = 0; i < 6; i++) {
          await delay(i === 0 ? 800 : 480);
          state = await inspectQrInFrame();
          if (state.status === 'qr_ready') return state;
        }
      }

      return state;
    });
  } catch {
    return { status: 'loading', reason: 'xunlei_frame_navigating' };
  }
}

/** 通过本机 127.0.0.1 CDP 快照读取临时浏览器全部 Cookie 与（按需）当前页只读 Storage */
export async function defaultCdpSnapshotReader({ port, provider }) {
  const { pageTargets, versionInfo } = await fetchCdpTargets(port, 3500);
  const browserWs = versionInfo?.webSocketDebuggerUrl || '';
  const primaryPage = selectPrimaryPageTarget(pageTargets, provider);
  const primaryWs = primaryPage?.webSocketDebuggerUrl || browserWs;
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
      pageTargets.find((t) => storageHosts.some((h) => String(t.url || '').toLowerCase().includes(h))) || primaryPage;
    if (matchedTarget?.webSocketDebuggerUrl) {
      const expr = `(() => {
        const dump = (s) => { const o = {}; try { for (let i = 0; i < s.length; i++) { const k = s.key(i); o[k] = s.getItem(k); } } catch {} return o; };
        let vueAuth = null;
        try {
          const auth = window.MCloudVM && window.MCloudVM.$store && window.MCloudVM.$store.state && window.MCloudVM.$store.state.auth;
          if (auth && typeof auth === 'object') {
            vueAuth = {
              accountPhone: String(auth.accountPhone || auth.account || ''),
              token: String(auth.token || ''),
              authToken: String(auth.authToken || ''),
              authorization: String(auth.authorization || ''),
            };
          }
        } catch {}
        return { url: location.href, localStorage: dump(window.localStorage), sessionStorage: dump(window.sessionStorage), vueAuth };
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
    pageUrl: primaryPage?.url || '',
  };
}

/**
 * 通过本机 CDP 实时抓取官方登录二维码截图（双保险第二道防线，6 大网盘全量实测适配）：
 * 1. 仅做温和的常规「去登录 / 扫码登录」UI tab 切换（绝不触碰任何验证码/滑块/CAPTCHA）；
 *    - 百度：若误落盘首页着陆页则点「去登录」，若在账号密码 tab 则点 `.tang-pass-footerBarQrcode`；
 *    - 迅雷：仅首次点击 `i.xunlei.com` 登录 iframe 右上角折角二维码切换图标（防重复来回切）；
 *    - 移动云盘：若尚未渲染 data:image 二维码且可见 `.qr-show.computer-view` 则点一次切至扫码；
 * 2. 精准定位 6 大网盘二维码元素 / 登录 iframe 并 2x 高清裁剪；
 * 3. 若仍在着陆页或加载中，返回 QR_LOADING 引导自动重试，绝不把「去登录」宣传页误当二维码返回。
 */
export async function defaultCdpQrCapture({
  port,
  provider = '',
  trySwitchTab = false,
  sessionState = null,
  allowLandingFallback = false,
} = {}) {
  const pid = String(provider || '').trim().toLowerCase();
  const stateBag = sessionState && typeof sessionState === 'object' ? sessionState : {};
  const { pageTargets } = await fetchCdpTargets(port, 3500);
  const target = selectPrimaryPageTarget(pageTargets, pid);
  if (!target?.webSocketDebuggerUrl) {
    return { ok: false, code: 'BROWSER_NOT_READY', message: '临时登录浏览器页面正在加载中，请稍候 1~2 秒…' };
  }

  const wsUrl = target.webSocketDebuggerUrl;
  const pageUrl = String(target.url || '');
  if (!/^https?:\/\//i.test(pageUrl)) {
    return { ok: false, code: 'QR_LOADING', message: '正在打开官方登录页，请稍候 1~2 秒…' };
  }

  // 1. 迅雷云盘专用零竞态路径：直接通过 CDP Frame 孤立世界校验真实登录子帧状态，切出真二维码后再精准裁剪
  if (pid === 'xunlei') {
    const xlProbe = await probeAndEnsureXunleiFrameQr(wsUrl);
    if (xlProbe?.status === 'qr_ready' && xlProbe.qrRect) {
      stateBag.xunleiQrSwitched = true;
      const framePosRes = await sendCdpCommand(
        wsUrl,
        'Runtime.evaluate',
        {
          expression: `(() => {
            const vw = window.innerWidth || 1240;
            const vh = window.innerHeight || 820;
            const f = document.querySelector('iframe[src*="xunlei"]');
            if (!f) return null;
            const r = f.getBoundingClientRect();
            return { left: r.left, top: r.top, width: r.width, height: r.height, vw, vh };
          })()`,
          returnByValue: true,
        },
        3000
      ).catch(() => null);
      const fp = framePosRes?.result?.value;
      if (fp && fp.width >= 200 && fp.height >= 200) {
        const pad = 20;
        const nx = Math.max(0, Math.floor(fp.left + xlProbe.qrRect.x - pad));
        const ny = Math.max(0, Math.floor(fp.top + xlProbe.qrRect.y - pad));
        const nw = Math.min(fp.vw - nx, Math.ceil(xlProbe.qrRect.w + pad * 2));
        const nh = Math.min(fp.vh - ny, Math.ceil(xlProbe.qrRect.h + pad * 2));
        const clip = nw >= 80 && nh >= 80 ? { x: nx, y: ny, width: nw, height: nh, scale: 2 } : null;
        const shot = clip
          ? await sendCdpCommand(wsUrl, 'Page.captureScreenshot', { format: 'png', clip }, 5000).catch(() => null)
          : null;
        if (shot?.data) {
          const base64 = String(shot.data);
          return {
            ok: true,
            code: 'OK',
            dataUrl: `data:image/png;base64,${base64}`,
            buffer: Buffer.from(base64, 'base64'),
            contentType: 'image/png',
            pageUrl,
            strategy: 'qr_element',
            qrReady: true,
            clip,
            width: clip.width,
            height: clip.height,
            updatedAt: nowIso(),
          };
        }
      }
    }
    if (!allowLandingFallback) {
      return {
        ok: false,
        code: 'QR_LOADING',
        pageUrl,
        strategy: 'xunlei_iframe_loading',
        message: '正在加载迅雷官方扫码二维码，请稍候 1~2 秒…',
      };
    }
  }

  // 1b. 温和检查各家官方登录页的“去登录 / 扫码登录”常规 UI 切换（严禁触碰任何验证码）
  const runSwitchIfNeeded = async () => {
    const switchExpr = `(() => {
      const provider = ${JSON.stringify(pid)};
      const hasVisibleQr = () => {
        const els = document.querySelectorAll('canvas, img');
        for (const el of els) {
          const r = el.getBoundingClientRect();
          if (r.width < 110 || r.width > 380 || r.height < 110 || r.height > 380) continue;
          if (r.top < 0 || r.left < 0 || r.bottom > (window.innerHeight || 900) + 20) continue;
          const ratio = r.width / Math.max(1, r.height);
          if (ratio < 0.82 || ratio > 1.22) continue;
          if (el.tagName === 'IMG' && (!el.complete || el.naturalWidth < 60)) continue;
          const srcAttr = String(el.getAttribute('src') || '');
          const hint = (el.tagName === 'CANVAS' ? 'canvas ' : '') + srcAttr + ' ' + (el.alt || '') + ' ' + String(el.className || '') + ' ' + (el.id || '');
          if (el.tagName === 'CANVAS' || srcAttr.startsWith('data:image/') || /qr|code|scan|barcode/i.test(hint)) return true;
        }
        return false;
      };
      if (hasVisibleQr()) return { switched: false, reason: 'qr_already_visible' };

      // 移动云盘：右上角蓝色折角二维码图标 (.qr-show.computer-view)
      if (provider === 'caiyun') {
        const corner = document.querySelector('.qr-show.computer-view') || document.querySelector('.qr-show');
        if (corner) {
          const r = corner.getBoundingClientRect();
          if (r.width >= 20 && r.height >= 20 && r.top >= 0 && r.left > 400) {
            corner.click();
            return { switched: true, text: 'caiyun_qr_corner' };
          }
        }
      }

      // 百度网盘着陆页：若停在 pan.baidu.com 首页宣传页，点击蓝色「去登录」按钮或直接跳转 passport
      if (provider === 'baidu') {
        const bdBtn = document.querySelector('.bd-login-button__wrapper');
        if (bdBtn) {
          const r = bdBtn.getBoundingClientRect();
          if (r.width >= 40 && r.height >= 20 && r.top >= 0) {
            bdBtn.click();
            return { switched: true, text: 'baidu_go_login_btn' };
          }
        }
        const bdQrToggle = document.querySelector('.tang-pass-footerBarQrcode, .tang-pass-qrcode-init');
        if (bdQrToggle) {
          const r = bdQrToggle.getBoundingClientRect();
          if (r.width >= 16 && r.height >= 16) {
            bdQrToggle.click();
            return { switched: true, text: 'baidu_qr_toggle' };
          }
        }
      }

      // 通用安全 UI tab 切换（仅匹配明确“扫码登录/二维码登录/去登录”文本，绝不碰验证码）
      const tabTextRe = /^(扫码登录|二维码登录|手机扫码登录|APP扫码登录|微信扫码|扫码快捷登录|使用二维码登录|去登录)$/;
      const nodes = document.querySelectorAll('button, a, div, span, li');
      for (const el of nodes) {
        const txt = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, '');
        if (!txt || txt.length > 14 || !tabTextRe.test(txt)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.height < 14 || r.top < 0 || r.left < 0 || r.width > 300) continue;
        el.click();
        return { switched: true, text: txt };
      }
      const qrToggle = document.querySelector('.tang-pass-footerBarQrcode, [class*="qrcode-switch" i], [class*="switch-qr" i], [data-type="qrcode"]');
      if (qrToggle) {
        const r = qrToggle.getBoundingClientRect();
        if (r.width >= 16 && r.height >= 16) {
          qrToggle.click();
          return { switched: true, text: 'qr_toggle_selector' };
        }
      }
      return { switched: false, reason: 'no_switch_needed' };
    })()`;
    const sw = await sendCdpCommand(wsUrl, 'Runtime.evaluate', { expression: switchExpr, returnByValue: true }, 3000).catch(() => null);
    if (sw?.result?.value?.switched) {
      await delay(1500);
      return true;
    }
    return false;
  };

  // 2. 在主文档与同源/跨域 iframe 中精准定位 6 大网盘二维码裁剪区域
  const locateQrArea = async () => {
    const locateExpr = `(() => {
      const provider = ${JSON.stringify(pid)};
      const vw = window.innerWidth || document.documentElement.clientWidth || 1240;
      const vh = window.innerHeight || document.documentElement.clientHeight || 820;
      const clampClip = (x, y, w, h, pad = 26) => {
        const nx = Math.max(0, Math.floor(x - pad));
        const ny = Math.max(0, Math.floor(y - pad));
        const nw = Math.min(vw - nx, Math.ceil(w + pad * 2));
        const nh = Math.min(vh - ny, Math.ceil(h + pad * 2));
        if (nw < 80 || nh < 80) return null;
        return { x: nx, y: ny, width: nw, height: nh, scale: 2 };
      };
      const getAncestorText = (el) => {
        let cur = el;
        for (let i = 0; i < 4 && cur; i++) {
          cur = cur.parentElement;
          if (cur && cur.innerText && cur.innerText.trim().length >= 4) {
            return cur.innerText.trim().slice(0, 180);
          }
        }
        return '';
      };

      const hasLandingGoLogin = (() => {
        const bdBtn = document.querySelector('.bd-login-button__wrapper');
        if (bdBtn && bdBtn.getBoundingClientRect().width >= 40) return true;
        return false;
      })();

      // 优先精确匹配各网盘已知二维码宿主结构
      if (provider === 'baidu') {
        const bdImg = document.querySelector('img.tang-pass-qrcode-img');
        if (bdImg && bdImg.complete && bdImg.naturalWidth >= 60) {
          const r = bdImg.getBoundingClientRect();
          if (r.width >= 100 && r.height >= 100 && r.top >= 0 && r.left >= 0) {
            const clip = clampClip(r.left, r.top, r.width, r.height, 14);
            if (clip) return { strategy: 'qr_element', provider: 'baidu', clip, vw, vh, ready: true };
          }
        }
      }

      if (provider === 'uc') {
        for (const frame of document.querySelectorAll('iframe')) {
          const fr = frame.getBoundingClientRect();
          const src = String(frame.getAttribute('src') || '').toLowerCase();
          if (fr.width >= 150 && fr.height >= 150 && fr.right > 0 && fr.bottom > 0 && fr.left < vw && fr.top < vh) {
            if (/wxlogin|qrconnect|qrcode|login/.test(src)) {
              const clip = clampClip(fr.left, fr.top, fr.width, fr.height, 18);
              if (clip) return { strategy: 'login_iframe', provider: 'uc', clip, vw, vh, ready: true };
            }
          }
        }
      }

      if (provider === 'aliyun') {
        const frame = document.querySelector('iframe[src*="auth.alipan.com"], iframe[src*="auth.aliyundrive.com"]');
        if (frame) {
          const fr = frame.getBoundingClientRect();
          if (fr.width >= 240 && fr.height >= 240 && fr.left < vw && fr.top < vh) {
            // 阿里云盘 OAuth iframe 内二维码居中位于中上部，仅裁出二维码+“请用阿里云盘 App 扫码”干净白卡
            const padX = Math.max(0, Math.round((fr.width - 260) / 2));
            const topOff = Math.round(fr.height * 0.17);
            const clipH = Math.min(Math.round(fr.height * 0.54), 205);
            const clip = clampClip(fr.left + padX, fr.top + topOff, fr.width - padX * 2, clipH, 6);
            if (clip) return { strategy: 'login_iframe', provider: 'aliyun', clip, vw, vh, ready: true };
          }
        }
      }

      if (provider === 'xunlei') {
        const frame = document.querySelector('iframe[src*="xunlei"]');
        if (frame) {
          const fr = frame.getBoundingClientRect();
          if (fr.width >= 260 && fr.height >= 300 && fr.left < vw && fr.top < vh) {
            // 迅雷扫码登录卡片内标题+二维码居中位于卡片中部，裁掉顶部右上角电脑切回角标
            const clipX = fr.left + 44;
            const clipY = fr.top + 66;
            const clipW = Math.max(240, fr.width - 88);
            const clipH = Math.max(280, fr.height - 130);
            const clip = clampClip(clipX, clipY, clipW, clipH, 4);
            if (clip) return { strategy: 'login_iframe', provider: 'xunlei', clip, vw, vh, ready: true };
          }
        }
      }

      const inspectDoc = (doc, ox = 0, oy = 0) => {
        let bestQr = null;
        let bestScore = -1;
        const qrNodes = doc.querySelectorAll('canvas, img');
        for (const el of qrNodes) {
          const r = el.getBoundingClientRect();
          if (r.width < 110 || r.width > 420 || r.height < 110 || r.height > 420) continue;
          if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
          const ratio = r.width / Math.max(1, r.height);
          if (ratio < 0.82 || ratio > 1.22) continue;
          if (el.tagName === 'IMG' && (!el.complete || el.naturalWidth < 60)) continue;
          const containerText = getAncestorText(el);
          const srcAttr = String(el.getAttribute('src') || '');
          const meta = [
            typeof el.className === 'string' ? el.className : '',
            el.id || '',
            el.getAttribute('alt') || '',
            srcAttr,
            typeof el.parentElement?.className === 'string' ? el.parentElement.className : '',
            el.parentElement?.id || '',
          ].join(' ').toLowerCase();
          let score = 0;
          if (/qrcode|qr-code|qr_code|getqrcode|qrimg|scan/.test(meta)) score += 60;
          else if (/qr|码/.test(meta)) score += 40;
          if (/扫码|二维码|扫一扫|app登录|安全登录/i.test(containerText)) score += 45;
          if (el.tagName === 'CANVAS') score += 32;
          if (srcAttr.startsWith('data:image/')) score += 35;
          if (r.width >= 130 && r.width <= 300) score += 20;
          if (score > bestScore && score >= 45) {
            bestScore = score;
            bestQr = clampClip(r.left + ox, r.top + oy, r.width, r.height, 26);
          }
        }
        if (bestQr) return { strategy: 'qr_element', clip: bestQr, vw, vh, ready: true };

        // 同源/跨域 iframe 查找
        for (const frame of doc.querySelectorAll('iframe')) {
          const fr = frame.getBoundingClientRect();
          if (fr.width < 180 || fr.height < 180 || fr.right <= 0 || fr.bottom <= 0 || fr.left >= vw || fr.top >= vh) continue;
          let frameDoc = null;
          try {
            frameDoc = frame.contentDocument;
          } catch {
            frameDoc = null;
          }
          if (frameDoc && frameDoc.body) {
            const sub = inspectDoc(frameDoc, ox + fr.left, oy + fr.top);
            if (sub) return sub;
          } else {
            const src = (frame.getAttribute('src') || '').toLowerCase();
            if (/login|passport|auth|qr|account|quark|baidu|uc|alipan|xunlei|139|uop/.test(src) || (fr.width <= 760 && fr.height <= 740)) {
              const clip = clampClip(fr.left + ox, fr.top + oy, fr.width, fr.height, 12);
              if (clip) return { strategy: 'login_iframe', clip, vw, vh, ready: true };
            }
          }
        }

        // 登录卡片容器定位（避开只有“短信登录/去登录”无二维码的卡片）
        if (provider !== 'caiyun' && !hasLandingGoLogin) {
          const containers = doc.querySelectorAll('[class*="qrcode" i], [class*="qr-code" i], [class*="login-box" i], [class*="loginBox" i], [class*="login-card" i], [class*="login-modal" i], [class*="passport" i]');
          for (const c of containers) {
            const r = c.getBoundingClientRect();
            if (r.width >= 200 && r.width <= 760 && r.height >= 200 && r.height <= 720 && r.right > 0 && r.bottom > 0 && r.top < vh) {
              const txt = (c.innerText || '').trim();
              if (/扫码|二维码|扫一扫/i.test(txt)) {
                const clip = clampClip(r.left + ox, r.top + oy, r.width, r.height, 14);
                if (clip) return { strategy: 'login_box', clip, vw, vh, ready: true };
              }
            }
          }
        }
        return null;
      };

      const found = inspectDoc(document, 0, 0);
      if (found) return found;
      return { strategy: 'full_viewport', clip: null, vw, vh, ready: false, hasLandingGoLogin };
    })()`;
    const locRes = await sendCdpCommand(wsUrl, 'Runtime.evaluate', { expression: locateExpr, returnByValue: true }, 3500).catch(() => null);
    return locRes?.result?.value || { strategy: 'full_viewport', clip: null, vw: 1240, vh: 820, ready: false };
  };

  if (trySwitchTab || (pid === 'xunlei' && !stateBag.xunleiQrSwitched)) {
    await runSwitchIfNeeded();
  }

  let located = await locateQrArea();

  // 如果第一次未定位到有效二维码（例如还在着陆页或短信登录 tab），再主动触发一次切换并等待 1.5s 重抓
  if (!located.ready) {
    const switched = await runSwitchIfNeeded();
    if (switched) {
      located = await locateQrArea();
    } else if (pid === 'baidu' && located.hasLandingGoLogin) {
      // 百度停在 pan.baidu.com 着陆页时直接导航至官方 passport 扫码页
      await sendCdpCommand(
        wsUrl,
        'Page.navigate',
        { url: LOGIN_GUIDE_BY_PROVIDER.baidu.loginUrl },
        4000
      ).catch(() => {});
      await delay(2000);
      located = await locateQrArea();
    }
  }

  // 绝不把“去登录”着陆页或初始白屏误当二维码返回给用户
  if (!located.ready && !allowLandingFallback) {
    return {
      ok: false,
      code: 'QR_LOADING',
      pageUrl,
      strategy: located.strategy || 'full_viewport',
      message: '正在加载官方扫码二维码，请稍候 1~2 秒…',
    };
  }

  let shot = null;
  if (located.clip) {
    shot = await sendCdpCommand(wsUrl, 'Page.captureScreenshot', { format: 'png', clip: located.clip }, 5000).catch(() => null);
  }
  if (!shot?.data) {
    shot = await sendCdpCommand(wsUrl, 'Page.captureScreenshot', { format: 'png' }, 5000).catch(() => null);
    located.strategy = 'full_viewport';
    located.clip = null;
  }

  if (!shot?.data) {
    return { ok: false, code: 'QR_CAPTURE_FAILED', message: '暂未获取到登录页面截图，请稍候重试或点击「置顶登录窗口」在桌面窗口扫码' };
  }

  const base64 = String(shot.data);
  const buffer = Buffer.from(base64, 'base64');
  return {
    ok: true,
    code: 'OK',
    dataUrl: `data:image/png;base64,${base64}`,
    buffer,
    contentType: 'image/png',
    pageUrl,
    strategy: located.strategy || 'full_viewport',
    qrReady: Boolean(located.ready),
    clip: located.clip || null,
    width: located.clip?.width || located.vw || 1240,
    height: located.clip?.height || located.vh || 820,
    updatedAt: nowIso(),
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

/** 本机浏览器辅助扫码登录管理器（双保险：桌面强弹可见窗 + 弹窗内实时官方二维码） */
export class BrowserLoginManager {
  constructor({
    pool,
    db = null,
    vault = null,
    eventBus = null,
    detectBrowserFn = detectLocalBrowser,
    findPortFn = findFreeLoopbackPort,
    spawnFn = null,
    cdpReaderFn = defaultCdpSnapshotReader,
    cdpCommandFn = sendCdpCommand,
    cdpTargetsFn = fetchCdpTargets,
    qrCaptureFn = defaultCdpQrCapture,
    focusWindowFn = focusBrowserWindowWindows,
    execFileFn = execFileAsync,
    pollIntervalMs = 1500,
    defaultTimeoutMs = 5 * 60 * 1000,
  } = {}) {
    this.pool = pool;
    this.db = db;
    this.vault = vault;
    this.eventBus = eventBus;
    this.detectBrowserFn = detectBrowserFn;
    this.findPortFn = findPortFn;
    this._customSpawnFn = typeof spawnFn === 'function' ? spawnFn : null;
    this.spawnFn = this._customSpawnFn || spawn;
    this.cdpReaderFn = cdpReaderFn;
    this.cdpCommandFn = typeof cdpCommandFn === 'function' ? cdpCommandFn : sendCdpCommand;
    this.cdpTargetsFn = typeof cdpTargetsFn === 'function' ? cdpTargetsFn : fetchCdpTargets;
    this.qrCaptureFn = typeof qrCaptureFn === 'function' ? qrCaptureFn : defaultCdpQrCapture;
    this.focusWindowFn = typeof focusWindowFn === 'function' ? focusWindowFn : focusBrowserWindowWindows;
    this.execFileFn = typeof execFileFn === 'function' ? execFileFn : execFileAsync;
    this.pollIntervalMs = Math.max(50, Number(pollIntervalMs || 1500));
    this.defaultTimeoutMs = Math.max(5000, Number(defaultTimeoutMs || 5 * 60 * 1000));

    this._sessions = new Map();
    this._activeSessionId = '';
    this._customSiteSessions = new Map();
    this._activeCustomSiteSessionId = '';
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
      launchMode: session.launchMode || 'spawn',
      windowHandle: Number(session._hwnd || 0),
      windowVisible: Boolean(session._windowVisible ?? Number(session._hwnd || 0) !== 0),
      windowRect: session._windowRect || null,
      desktopName: session._desktopName || '',
      desktopIsolated: Boolean(session._desktopIsolated),
      qrAvailable: !['succeeded', 'failed', 'cancelled', 'timeout'].includes(session.status),
      startedAt: session.startedAt,
      updatedAt: session.updatedAt,
      expiresAt: session.expiresAt,
      completedAt: session.completedAt || null,
      profileCleaned: Boolean(session.profileCleaned),
      account: session.account || null,
      probe: session.probe || null,
    };
  }

  _closeNetworkHeaderSniffer(session) {
    if (!session) return;
    if (session._netSnifferWs) {
      try {
        session._netSnifferWs.close();
      } catch {
        // ignore
      }
      session._netSnifferWs = null;
      session._netSnifferTargetId = '';
    }
    session._capturedHeaders = {};
  }

  /**
   * 为移动云盘 (caiyun) 与迅雷 (xunlei) 会话挂载轻量本地 CDP Network.enable 监听：
   * 仅在内存中被动记录同网盘 API 发出的 Authorization / mcloud-* / X-Captcha-Token 等标准请求头，
   * 绝不打印日志，会话结束时立刻断开并清空内存。
   */
  async _ensureNetworkHeaderSniffer(session) {
    if (!session || this._customSpawnFn || !session._port) return;
    if (session.provider !== 'caiyun' && session.provider !== 'xunlei') return;
    if (typeof globalThis.WebSocket !== 'function') return;

    try {
      const { pageTargets } = await fetchCdpTargets(session._port, 2000);
      const target = selectPrimaryPageTarget(pageTargets, session.provider);
      if (!target?.webSocketDebuggerUrl) return;
      if (session._netSnifferWs && session._netSnifferTargetId === target.id && session._netSnifferWs.readyState <= 1) {
        return;
      }
      if (session._netSnifferWs) {
        try {
          session._netSnifferWs.close();
        } catch {
          // ignore
        }
        session._netSnifferWs = null;
      }

      const ws = new globalThis.WebSocket(target.webSocketDebuggerUrl);
      session._netSnifferWs = ws;
      session._netSnifferTargetId = target.id || target.webSocketDebuggerUrl;
      if (!session._capturedHeaders) session._capturedHeaders = {};
      const captchaInitReqIds = new Set();
      let nextSnifferCmdId = 10;
      const pendingBodyCmdIds = new Set();

      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({ id: 1, method: 'Network.enable', params: {} }));
        } catch {
          // ignore
        }
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || '{}'));
          // 解析 Network.getResponseBody 回执：从官方 /v1/shield/captcha/init 响应体精准提取最新 captcha_token 与真实 expires_in
          if (msg.id && pendingBodyCmdIds.has(msg.id)) {
            pendingBodyCmdIds.delete(msg.id);
            const rawBody = msg.result?.base64Encoded
              ? Buffer.from(String(msg.result?.body || ''), 'base64').toString('utf8')
              : String(msg.result?.body || '');
            const respObj = safeParseJsonObject(rawBody);
            const respTok = String(respObj?.captcha_token || '').trim();
            if (respTok.length >= 12) {
              const expSec = Math.max(60, Number(respObj?.expires_in || 300));
              session._capturedHeaders['x-captcha-token'] = respTok;
              session._capturedHeaders['x-xl-captcha-expires-at-ms'] = String(Date.now() + expSec * 1000);
            }
            return;
          }
          if (msg.method === 'Network.loadingFinished' && session.provider === 'xunlei') {
            const rid = String(msg.params?.requestId || '');
            if (rid && captchaInitReqIds.has(rid)) {
              captchaInitReqIds.delete(rid);
              const cmdId = nextSnifferCmdId++;
              pendingBodyCmdIds.add(cmdId);
              try {
                ws.send(JSON.stringify({ id: cmdId, method: 'Network.getResponseBody', params: { requestId: rid } }));
              } catch {
                pendingBodyCmdIds.delete(cmdId);
              }
            }
            return;
          }
          if (msg.method !== 'Network.requestWillBeSent') return;
          const req = msg.params?.request;
          if (!req || !req.headers) return;
          const reqUrl = String(req.url || '').toLowerCase();
          const lowered = {};
          for (const [k, v] of Object.entries(req.headers)) {
            lowered[String(k).toLowerCase()] = String(v ?? '').trim();
          }
          if (session.provider === 'caiyun' && (reqUrl.includes('139.com') || reqUrl.includes('aliyunccp.com'))) {
            const auth = lowered.authorization || '';
            if (/^(?:Basic|Bearer)\s+[A-Za-z0-9+/=._-]{12,}$/i.test(auth)) {
              session._capturedHeaders.authorization = auth;
            }
            for (const hk of ['mcloud-skey', 'mcloud-client', 'mcloud-channel', 'x-deviceinfo']) {
              if (lowered[hk]) session._capturedHeaders[hk] = lowered[hk];
            }
          } else if (session.provider === 'xunlei' && reqUrl.includes('xunlei.com')) {
            for (const hk of ['x-captcha-token', 'x-device-id', 'x-client-id', 'x-client-version', 'x-package-name']) {
              if (lowered[hk]) session._capturedHeaders[hk] = lowered[hk];
            }
            if (reqUrl.includes('/v1/shield/captcha/init')) {
              const rid = String(msg.params?.requestId || '');
              if (rid) captchaInitReqIds.add(rid);
              if (typeof req.postData === 'string' && req.postData.trim().startsWith('{')) {
                const initBody = safeParseJsonObject(req.postData);
                const meta = initBody?.meta && typeof initBody.meta === 'object' ? initBody.meta : {};
                if (meta.captcha_sign) session._capturedHeaders['x-xl-captcha-sign'] = String(meta.captcha_sign).trim();
                if (meta.timestamp) session._capturedHeaders['x-xl-captcha-timestamp'] = String(meta.timestamp).trim();
                if (meta.client_version) session._capturedHeaders['x-xl-client-version'] = String(meta.client_version).trim();
                if (meta.package_name) session._capturedHeaders['x-xl-package-name'] = String(meta.package_name).trim();
                if (initBody?.device_id) session._capturedHeaders['x-device-id'] = String(initBody.device_id).trim();
                if (initBody?.client_id) session._capturedHeaders['x-client-id'] = String(initBody.client_id).trim();
                if (initBody?.captcha_token) session._capturedHeaders['x-captcha-token'] = String(initBody.captcha_token).trim();
              }
            }
          }
        } catch {
          // ignore malformed CDP event
        }
      });
      ws.addEventListener('close', () => {
        if (session._netSnifferWs === ws) {
          session._netSnifferWs = null;
        }
      });
      ws.addEventListener('error', () => {
        if (session._netSnifferWs === ws) {
          session._netSnifferWs = null;
        }
      });
    } catch {
      // ignore transient CDP attach errors
    }
  }

  async _cleanupSessionResources(session) {
    if (!session) return;
    this._closeNetworkHeaderSniffer(session);
    if (session._pollTimer) {
      clearInterval(session._pollTimer);
      session._pollTimer = null;
    }
    if (session._timeoutTimer) {
      clearTimeout(session._timeoutTimer);
      session._timeoutTimer = null;
    }

    // 1. 优先尝试通过 CDP Browser.close 优雅关闭整个临时浏览器实例（瞬间释放文件锁）
    if (session._port && !this._customSpawnFn) {
      try {
        const { versionInfo } = await fetchCdpTargets(session._port, 1200);
        if (versionInfo?.webSocketDebuggerUrl) {
          await sendCdpCommand(versionInfo.webSocketDebuggerUrl, 'Browser.close', {}, 1500).catch(() => {});
          await delay(300);
        }
      } catch {
        // ignore if already closed
      }
    }

    // 2. 若由子进程对象启动（非 Win32 或单测注入）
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

    // 3. Windows Start-Process 兜底确保彻底关闭残留进程
    if (process.platform === 'win32' && !this._customSpawnFn && (session._pid || session._port || session._profileDir)) {
      await killBrowserProcessesWindows({
        pid: session._pid,
        port: session._port,
        profileDir: session._profileDir,
        execFileFn: this.execFileFn,
      });
      await delay(200);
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

      // 自动轮询模式下若探活明确回报未登录/鉴权未就绪（可能 302 跳转尚未落完整 Cookie），回滚临时账号并继续等待
      const probeLooksNotLoggedIn =
        probeRes.code === 'AUTH_EXPIRED' ||
        /用户未登录|not\s*login|未登录/i.test(String(probeRes.message || ''));
      if (!force && !probeRes.ok && probeLooksNotLoggedIn) {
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
        if (!force && session._cdpEverReady && (session.launchMode === 'win32_wscript' || session.launchMode === 'win32_start_process')) {
          session._disconnectedCount = (session._disconnectedCount || 0) + 1;
          if (session._disconnectedCount >= 2) {
            const alive = await isBrowserAliveWindows({
              pid: session._pid,
              port: session._port,
              execFileFn: this.execFileFn,
            });
            if (!alive && !['succeeded', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
              session.status = 'cancelled';
              session.message = '检测到登录浏览器窗口已关闭，已自动清理临时登录目录。';
              session.updatedAt = nowIso();
              void this._cleanupSessionResources(session);
              return { terminal: true };
            }
          }
        }
        if (force) {
          return { ok: false, code: 'BROWSER_NOT_READY', message: '浏览器仍在启动中，请稍候 1~2 秒再试' };
        }
        return { waiting: true };
      }

      session._cdpEverReady = true;
      session._disconnectedCount = 0;

      if ((session.provider === 'caiyun' || session.provider === 'xunlei') && !session._netSnifferWs) {
        void this._ensureNetworkHeaderSniffer(session);
      }

      if (session.status === 'starting') {
        session.status = 'waiting_login';
        session.message = `已为您在桌面弹出 ${session.providerName} 官方登录窗口，也可直接在弹窗扫描左侧官方二维码登录…`;
        session.updatedAt = nowIso();
      }

      const mergedCapturedHeaders = {
        ...(session._capturedHeaders || {}),
        ...(snapshot.capturedHeaders || {}),
      };

      const extracted = extractProviderCredential({
        provider: session.provider,
        cookies: snapshot.cookies || [],
        storage: snapshot.storage || null,
        capturedHeaders: mergedCapturedHeaders,
        pageUrl: snapshot.pageUrl || '',
        force,
      });

      if (!extracted.detected) {
        // 移动云盘自动轮询补抓：若页面已进入 yun.139.com/w/ 文件主页但尚未截获 Authorization 请求头，
        // 自动温和 reload 一次主页以触发标准 API 请求供 Network.enable 捕获真实 Authorization（冷却 10 秒防频繁刷新）
        const curPageUrl = String(snapshot.pageUrl || '').toLowerCase();
        if (
          !force &&
          session.provider === 'caiyun' &&
          !this._customSpawnFn &&
          session._port &&
          !session._capturedHeaders?.authorization &&
          curPageUrl.includes('yun.139.com/w/') &&
          !curPageUrl.includes('login') &&
          Date.now() - Number(session._lastCaiyunAutoReloadAt || 0) > 10000
        ) {
          session._lastCaiyunAutoReloadAt = Date.now();
          try {
            await this._ensureNetworkHeaderSniffer(session);
            const { pageTargets } = await fetchCdpTargets(session._port, 2000);
            const target = selectPrimaryPageTarget(pageTargets, 'caiyun');
            if (target?.webSocketDebuggerUrl) {
              await sendCdpCommand(target.webSocketDebuggerUrl, 'Page.reload', { ignoreCache: false }, 3500).catch(() => {});
            }
          } catch {
            // ignore auto reload error
          }
        }
        session.message = extracted.reason || `等待 ${session.providerName} 扫码登录…`;
        session.updatedAt = nowIso();
        return { ok: false, code: 'LOGIN_NOT_DETECTED_YET', message: extracted.reason };
      }

      // 迅雷扫码防早退补抓：
      // 刚扫码拿到 refresh_token 的瞬间，官方主页往往尚未完成首次 /v1/shield/captcha/init 签发；
      // 在真实本机浏览器模式下，若尚未抓齐 captcha_token 与 captcha_sign，短暂等待最多 8 秒并温和触发一次主页加载，
      // 确保捕获 100% 可执行写入与长任务自动续签的完整会话凭据后再关闭临时浏览器！
      if (
        !force &&
        session.provider === 'xunlei' &&
        !this._customSpawnFn &&
        session._port &&
        !extracted.hasWriteSession
      ) {
        if (!session._xunleiLoginDetectedAt) {
          session._xunleiLoginDetectedAt = Date.now();
        }
        const waitedMs = Date.now() - session._xunleiLoginDetectedAt;
        if (waitedMs < 8000) {
          await this._ensureNetworkHeaderSniffer(session);
          if (!session._xunleiWriteRefreshTriggered && waitedMs >= 1800) {
            session._xunleiWriteRefreshTriggered = true;
            try {
              const { pageTargets } = await fetchCdpTargets(session._port, 2000);
              const target = selectPrimaryPageTarget(pageTargets, 'xunlei');
              if (target?.webSocketDebuggerUrl) {
                await sendCdpCommand(target.webSocketDebuggerUrl, 'Page.reload', { ignoreCache: false }, 3500).catch(() => {});
              }
            } catch {
              // ignore gentle reload failure
            }
          }
          session.status = 'waiting_login';
          session.message = '已检测到迅雷登录成功，正在同步完整写入会话令牌与签名元数据…';
          session.updatedAt = nowIso();
          return { waiting: true };
        }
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
      '--new-window',
      `--window-position=${LOGIN_WINDOW_BOUNDS.left},${LOGIN_WINDOW_BOUNDS.top}`,
      `--window-size=${LOGIN_WINDOW_BOUNDS.width},${LOGIN_WINDOW_BOUNDS.height}`,
      '--force-device-scale-factor=1',
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-background-networking',
      guide.loginUrl,
    ];

    let proc = null;
    let launchedPid = 0;
    let launchMode = 'spawn';
    let desktopName = '';
    let desktopIsolated = false;

    try {
      if (process.platform === 'win32' && !this._customSpawnFn) {
        const winLaunch = await launchVisibleBrowserWindows({
          executablePath: browser.executablePath,
          args,
          execFileFn: this.execFileFn,
        });
        launchMode = winLaunch.launchMode || 'win32_wscript';
        launchedPid = Number(winLaunch.pid || 0);
        desktopName = winLaunch.desktopName || 'Default';
        desktopIsolated = Boolean(winLaunch.desktopIsolated);
      } else {
        proc = this.spawnFn(browser.executablePath, args, {
          detached: false,
          stdio: 'ignore',
          windowsHide: false,
        });
        launchedPid = Number(proc?.pid || 0);
      }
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
      launchMode,
      status: 'starting',
      message: `正在拉起桌面可见 ${browser.name} 窗口并打开 ${guide.name} 官方登录页…`,
      startedAt,
      updatedAt: startedAt,
      expiresAt,
      completedAt: null,
      profileCleaned: false,
      account: null,
      probe: null,
      _port: port,
      _pid: launchedPid,
      _hwnd: 0,
      _windowVisible: false,
      _windowRect: null,
      _desktopName: desktopName,
      _desktopIsolated: desktopIsolated,
      _windowTitle: '',
      _profileDir: profileDir,
      _proc: proc,
      _procExited: false,
      _cdpEverReady: false,
      _disconnectedCount: 0,
      _startedAtMs: Date.now(),
      _qrState: {},
      _lastQrCache: null,
      _lastQrCacheAt: 0,
      _lastTabSwitchAt: 0,
      _pollTimer: null,
      _timeoutTimer: null,
      _polling: false,
      _finalizing: false,
      _netSnifferWs: null,
      _netSnifferTargetId: '',
      _capturedHeaders: {},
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

    // Windows 真实启动时：等待 CDP 就绪 → CDP 定位窗口边界并前置 → Win32 EnumWindows 精确置顶 Chrome_WidgetWin_1 主窗
    if (launchMode === 'win32_wscript' || launchMode === 'win32_start_process') {
      const deadline = Date.now() + 7000;
      let cdpReady = false;
      while (Date.now() < deadline) {
        const { pageTargets } = await fetchCdpTargets(port, 800);
        if (pageTargets.length > 0) {
          cdpReady = true;
          session._cdpEverReady = true;
          break;
        }
        await delay(200);
      }
      if (cdpReady) {
        if (session.provider === 'caiyun' || session.provider === 'xunlei') {
          void this._ensureNetworkHeaderSniffer(session);
        }
        await bringCdpWindowToFront({ port: session._port, provider: session.provider, bounds: LOGIN_WINDOW_BOUNDS });
        const focusRes = await this.focusWindowFn({
          pid: session._pid,
          port: session._port,
          profileDir: session._profileDir,
          bounds: LOGIN_WINDOW_BOUNDS,
          execFileFn: this.execFileFn,
        });
        if (focusRes?.pid) session._pid = focusRes.pid;
        if (focusRes?.hwnd) session._hwnd = focusRes.hwnd;
        session._windowVisible = Boolean(focusRes?.windowVisible ?? focusRes?.ok);
        if (focusRes?.rect) session._windowRect = focusRes.rect;
        if (focusRes?.desktopName) session._desktopName = focusRes.desktopName;
        if (focusRes?.desktopIsolated !== undefined) session._desktopIsolated = Boolean(focusRes.desktopIsolated);
        if (focusRes?.windowTitle) session._windowTitle = focusRes.windowTitle;
        session.status = 'waiting_login';
        session.message = session._desktopIsolated
          ? `已加载 ${guide.name} 官方登录页，请直接扫描左侧实时官方二维码登录（注：当前后台服务运行在非交互桌面，若需桌面独立弹窗请双击《一键启动禾杨云盘工坊.bat》启动）`
          : `已为您在桌面弹出 ${guide.name} 官方登录窗口，也可直接扫描弹窗左侧实时官方二维码登录`;
        session.updatedAt = nowIso();
      }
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

  /** 置顶当前活跃扫码登录浏览器窗口到用户桌面前台 */
  async focusSession(sessionId = '') {
    const id = String(sessionId || this._activeSessionId || '').trim();
    const session = id ? this._sessions.get(id) : null;
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '当前没有进行中的扫码登录会话' };
    }
    if (['succeeded', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
      return {
        ok: false,
        status: 409,
        code: 'SESSION_ENDED',
        message: `该扫码会话已结束（${session.status}），请重新发起扫码登录`,
        session: this._serializeSession(session),
      };
    }

    if (process.platform === 'win32') {
      if (!this._customSpawnFn && session._port) {
        await bringCdpWindowToFront({ port: session._port, provider: session.provider, bounds: LOGIN_WINDOW_BOUNDS });
      }
      const res = await this.focusWindowFn({
        pid: session._pid,
        port: session._port,
        profileDir: session._profileDir,
        bounds: LOGIN_WINDOW_BOUNDS,
        execFileFn: this.execFileFn,
      });
      if (res?.pid) session._pid = res.pid;
      if (res?.hwnd) session._hwnd = res.hwnd;
      session._windowVisible = Boolean(res?.windowVisible ?? res?.ok);
      if (res?.rect) session._windowRect = res.rect;
      if (res?.desktopName) session._desktopName = res.desktopName;
      if (res?.desktopIsolated !== undefined) session._desktopIsolated = Boolean(res.desktopIsolated);
      if (res?.windowTitle) session._windowTitle = res.windowTitle;
      return {
        ok: Boolean(res?.ok),
        focused: Boolean(res?.focused || res?.ok),
        windowVisible: Boolean(res?.windowVisible ?? res?.ok),
        isForeground: Boolean(res?.isForeground),
        pid: Number(res?.pid || session._pid || 0),
        hwnd: Number(res?.hwnd || session._hwnd || 0),
        rect: res?.rect || session._windowRect || null,
        desktopName: res?.desktopName || session._desktopName || '',
        desktopIsolated: Boolean(res?.desktopIsolated ?? session._desktopIsolated),
        windowTitle: String(res?.windowTitle || session._windowTitle || ''),
        sessionId: session.id,
        message: res?.ok
          ? session._desktopIsolated
            ? `已定位 ${session.providerName} 窗口（当前服务运行在后台非交互桌面，请直接扫描弹窗左侧实时二维码，或双击《一键启动禾杨云盘工坊.bat》前台启动）`
            : `已将 ${session.providerName} 登录窗口置顶到桌面前台`
          : '暂未找到可见桌面窗口句柄，请先直接扫描弹窗左侧的实时官方二维码',
        session: this._serializeSession(session),
      };
    }

    return {
      ok: true,
      focused: true,
      pid: Number(session._pid || 0),
      hwnd: Number(session._hwnd || 0),
      windowTitle: session.browserName,
      sessionId: session.id,
      message: `请切换至桌面 ${session.browserName} 窗口或直接扫描弹窗内二维码`,
      session: this._serializeSession(session),
    };
  }

  /** 第二道保险：通过本机 CDP 实时截取官方登录二维码画面（供工坊弹窗内直接扫码） */
  async captureLoginQr(sessionId = '', { refresh = false } = {}) {
    const id = String(sessionId || this._activeSessionId || '').trim();
    const session = id ? this._sessions.get(id) : null;
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '扫码登录会话不存在或已过期' };
    }
    if (['succeeded', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
      return {
        ok: false,
        status: 409,
        code: 'SESSION_ENDED',
        message: `该扫码会话已结束（${session.status}）`,
        session: this._serializeSession(session),
      };
    }

    const now = Date.now();
    if (!refresh && session._lastQrCache && now - session._lastQrCacheAt < 500) {
      return session._lastQrCache;
    }

    const shouldTrySwitch = now - Number(session._lastTabSwitchAt || 0) > 6000;
    if (shouldTrySwitch) session._lastTabSwitchAt = now;
    const elapsedMs = now - Number(session._startedAtMs || now);

    const captured = await this.qrCaptureFn({
      port: session._port,
      provider: session.provider,
      sessionId: session.id,
      trySwitchTab: shouldTrySwitch,
      sessionState: session._qrState,
      allowLandingFallback: elapsedMs > 12000,
    });

    if (!captured?.ok) {
      return {
        ok: false,
        status: 200,
        code: captured?.code || 'QR_NOT_READY',
        sessionId: session.id,
        provider: session.provider,
        message: captured?.message || '正在加载官方登录二维码，请稍候…',
      };
    }

    const result = {
      ok: true,
      code: 'OK',
      sessionId: session.id,
      provider: session.provider,
      providerName: session.providerName,
      dataUrl: captured.dataUrl,
      buffer: captured.buffer || Buffer.from(String(captured.dataUrl || '').replace(/^data:image\/png;base64,/, ''), 'base64'),
      contentType: captured.contentType || 'image/png',
      pageUrl: captured.pageUrl || session.loginUrl,
      strategy: captured.strategy || 'full_viewport',
      clip: captured.clip || null,
      width: Number(captured.width || 0),
      height: Number(captured.height || 0),
      updatedAt: captured.updatedAt || nowIso(),
    };
    session._lastQrCache = result;
    session._lastQrCacheAt = Date.now();
    return result;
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

    let res = await this._pollOnce(session, { force: true });

    // 针对中国移动云盘：若首次点击「立即提取」尚未拦截到 Authorization 请求头，且浏览器实例存活，
    // 确保挂载 Network.enable 监听并温和刷新一次主页以触发带 Authorization 的接口请求，再重新提取一次。
    if (
      session.status !== 'succeeded' &&
      session.provider === 'caiyun' &&
      !this._customSpawnFn &&
      session._port &&
      !session._capturedHeaders?.authorization
    ) {
      try {
        await this._ensureNetworkHeaderSniffer(session);
        const { pageTargets } = await fetchCdpTargets(session._port, 2000);
        const target = selectPrimaryPageTarget(pageTargets, 'caiyun');
        if (target?.webSocketDebuggerUrl && String(target.url || '').includes('139.com')) {
          await sendCdpCommand(target.webSocketDebuggerUrl, 'Page.reload', { ignoreCache: false }, 3500).catch(() => {});
          await delay(1800);
          res = await this._pollOnce(session, { force: true });
        }
      } catch {
        // ignore reload retry failure
      }
    }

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

  _serializeCustomSiteSession(session) {
    if (!session) return null;
    const vw = Math.max(320, Number(session._viewport?.width || LOGIN_WINDOW_BOUNDS.width));
    const vh = Math.max(240, Number(session._viewport?.height || LOGIN_WINDOW_BOUNDS.height));
    return {
      id: session.id,
      sessionId: session.id,
      siteUrl: session.siteUrl,
      currentUrl: session.currentUrl || session.siteUrl,
      targetHost: session.targetHost,
      name: session.name,
      browserName: session.browserName,
      launchMode: session.launchMode || 'spawn',
      status: session.status,
      hasCookie: Boolean(session._cookieEnc || session._cookieMem),
      cookieHint: session.cookieHint || '',
      cookieCount: Number(session.cookieCount || 0),
      cookieNames: Array.isArray(session.cookieNames) ? session.cookieNames : [],
      windowHandle: Number(session._hwnd || 0),
      windowVisible: Boolean(session._windowVisible ?? Number(session._hwnd || 0) !== 0),
      desktopName: session._desktopName || '',
      desktopIsolated: Boolean(session._desktopIsolated),
      viewport: { width: vw, height: vh },
      profileCleaned: Boolean(session.profileCleaned),
      message: session.message,
      startedAt: session.startedAt,
      updatedAt: session.updatedAt,
      expiresAt: session.expiresAt,
      completedAt: session.completedAt || null,
    };
  }

  /**
   * 追踪通用网站辅助登录会话中最活跃的页面 Tab：
   * 若用户点击第三方登录（如 QQ/微信快捷登录）弹出新窗口或新标签页，自动切至最新非空白 HTTP(S) 弹窗，
   * 登录完成弹窗关闭后自动回落回原站点主页面。
   */
  _selectActiveCustomSiteTarget(session, pageTargets = [], { preferNewThan = null } = {}) {
    const validPages = (Array.isArray(pageTargets) ? pageTargets : []).filter(
      (t) => t && t.webSocketDebuggerUrl && /^https?:\/\//i.test(String(t.url || ''))
    );
    const allTargets = validPages.length > 0 ? validPages : (Array.isArray(pageTargets) ? pageTargets : []).filter((t) => t?.webSocketDebuggerUrl);
    if (allTargets.length === 0) return { target: null, switchedToPopup: false };

    if (!session._knownTargetIds) session._knownTargetIds = new Set();

    // 若提供了点击前的已知 targetId 集合，优先切换至刚弹出的新窗口/新 Tab
    if (preferNewThan && preferNewThan.size > 0) {
      const freshlyOpened = allTargets.find((t) => t.id && !preferNewThan.has(t.id));
      if (freshlyOpened) {
        session._activeTargetId = freshlyOpened.id;
        for (const t of allTargets) if (t.id) session._knownTargetIds.add(t.id);
        return { target: freshlyOpened, switchedToPopup: true };
      }
    }

    // 检查是否有新出现的弹窗（此前未记录过），优先切到最新弹窗
    if (session._knownTargetIds.size > 0) {
      const newPopup = allTargets.find((t) => t.id && !session._knownTargetIds.has(t.id));
      if (newPopup) {
        session._activeTargetId = newPopup.id;
        for (const t of allTargets) if (t.id) session._knownTargetIds.add(t.id);
        return { target: newPopup, switchedToPopup: true };
      }
    }

    // 保留当前已追踪活跃 Tab（若依然存在）
    if (session._activeTargetId) {
      const current = allTargets.find((t) => t.id === session._activeTargetId);
      if (current) {
        for (const t of allTargets) if (t.id) session._knownTargetIds.add(t.id);
        return { target: current, switchedToPopup: false };
      }
    }

    // 否则回落至原站主域 Tab 或第一个有效页面
    const hostMatch = allTargets.find((t) => String(t.url || '').toLowerCase().includes(session.targetHost));
    const chosen = hostMatch || allTargets[0];
    if (chosen?.id) session._activeTargetId = chosen.id;
    for (const t of allTargets) if (t.id) session._knownTargetIds.add(t.id);
    return { target: chosen, switchedToPopup: false };
  }

  async _refreshCustomSiteViewport(session, wsUrl) {
    if (!wsUrl) return session._viewport || { width: LOGIN_WINDOW_BOUNDS.width, height: LOGIN_WINDOW_BOUNDS.height };
    try {
      const res = await this.cdpCommandFn(
        wsUrl,
        'Runtime.evaluate',
        {
          expression: '({ width: Math.round(window.innerWidth || document.documentElement.clientWidth || 1240), height: Math.round(window.innerHeight || document.documentElement.clientHeight || 820) })',
          returnByValue: true,
        },
        2000
      );
      const val = res?.result?.value;
      if (val && Number(val.width) >= 200 && Number(val.height) >= 160) {
        session._viewport = { width: Math.round(Number(val.width)), height: Math.round(Number(val.height)) };
      }
    } catch {
      // keep existing viewport estimate
    }
    return session._viewport || { width: LOGIN_WINDOW_BOUNDS.width, height: LOGIN_WINDOW_BOUNDS.height };
  }

  async _cleanupCustomSiteResources(session) {
    if (!session) return;
    if (session._timeoutTimer) {
      clearTimeout(session._timeoutTimer);
      session._timeoutTimer = null;
    }

    if (session._port && !this._customSpawnFn) {
      try {
        const { versionInfo } = await fetchCdpTargets(session._port, 1200);
        if (versionInfo?.webSocketDebuggerUrl) {
          await sendCdpCommand(versionInfo.webSocketDebuggerUrl, 'Browser.close', {}, 1500).catch(() => {});
          await delay(300);
        }
      } catch {
        // ignore if already closed
      }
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

    if (process.platform === 'win32' && !this._customSpawnFn && (session._pid || session._port || session._profileDir)) {
      await killBrowserProcessesWindows({
        pid: session._pid,
        port: session._port,
        profileDir: session._profileDir,
        execFileFn: this.execFileFn,
      });
      await delay(200);
    }

    if (session._profileDir) {
      const dir = session._profileDir;
      session._profileDir = '';
      session.profileCleaned = await removeDirWithRetry(dir);
    } else {
      session.profileCleaned = true;
    }
    if (this._activeCustomSiteSessionId === session.id) {
      this._activeCustomSiteSessionId = '';
    }
  }

  /**
   * 通用个人资源站 / 会员站本机 CDP 一键辅助登录（仅 127.0.0.1 可调）：
   * 拉起独立临时可见 Edge/Chrome 打开用户配置的站点，登录完成后由用户点「一键提取登录态」捕获 HttpOnly Cookie 并加密暂存。
   */
  async startCustomSiteSession(input = {}) {
    const rawUrl = String(input.siteUrl || input.url || '').trim();
    if (!rawUrl) {
      return { ok: false, status: 400, code: 'SITE_URL_REQUIRED', message: '请先填入要登录的网站网址' };
    }
    const normalizedUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    let parsed;
    try {
      parsed = new URL(normalizedUrl);
    } catch {
      return { ok: false, status: 400, code: 'INVALID_SITE_URL', message: '网站网址格式无效，请粘贴完整的 http:// 或 https:// 地址' };
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { ok: false, status: 400, code: 'INVALID_PROTOCOL', message: '仅支持 http:// 或 https:// 网站地址' };
    }

    const browser = this.detectBrowserFn();
    if (!browser.available || !browser.executablePath) {
      return {
        ok: false,
        status: 503,
        code: 'BROWSER_NOT_FOUND',
        message: browser.message || '未在本机探测到 Microsoft Edge 或 Google Chrome 浏览器，请改用高级选项手工粘贴 Cookie。',
      };
    }

    if (this._activeCustomSiteSessionId) {
      await this.cancelCustomSiteSession(this._activeCustomSiteSessionId, 'replaced_by_new_session');
    }

    const port = await this.findPortFn();
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'heyang-site-login-'));
    const timeoutMs = Math.max(30000, Math.min(15 * 60 * 1000, Number(input.timeoutMs || 10 * 60 * 1000)));
    const id = createId('sitelg');
    const startedAt = nowIso();
    const expiresAt = new Date(Date.now() + timeoutMs).toISOString();
    const siteName = String(input.name || parsed.hostname).trim().slice(0, 80);

    const args = [
      '--new-window',
      `--window-position=${LOGIN_WINDOW_BOUNDS.left},${LOGIN_WINDOW_BOUNDS.top}`,
      `--window-size=${LOGIN_WINDOW_BOUNDS.width},${LOGIN_WINDOW_BOUNDS.height}`,
      '--force-device-scale-factor=1',
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-background-networking',
      parsed.toString(),
    ];

    let proc = null;
    let launchedPid = 0;
    let launchMode = 'spawn';
    let desktopName = '';
    let desktopIsolated = false;

    try {
      if (process.platform === 'win32' && !this._customSpawnFn) {
        const winLaunch = await launchVisibleBrowserWindows({
          executablePath: browser.executablePath,
          args,
          execFileFn: this.execFileFn,
        });
        launchMode = winLaunch.launchMode || 'win32_wscript';
        launchedPid = Number(winLaunch.pid || 0);
        desktopName = winLaunch.desktopName || 'Default';
        desktopIsolated = Boolean(winLaunch.desktopIsolated);
      } else {
        proc = this.spawnFn(browser.executablePath, args, {
          detached: false,
          stdio: 'ignore',
          windowsHide: false,
        });
        launchedPid = Number(proc?.pid || 0);
      }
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
      siteUrl: parsed.toString(),
      currentUrl: parsed.toString(),
      targetHost: parsed.hostname.toLowerCase(),
      name: siteName,
      browserName: browser.name,
      launchMode,
      status: 'waiting_login',
      message: `已在桌面弹出 ${browser.name} 打开 ${parsed.hostname}，请完成账号或扫码登录后点击「我已登录，一键提取登录态」`,
      startedAt,
      updatedAt: startedAt,
      expiresAt,
      completedAt: null,
      profileCleaned: false,
      cookieHint: '',
      cookieCount: 0,
      cookieNames: [],
      _cookieEnc: '',
      _cookieMem: '',
      _port: port,
      _pid: launchedPid,
      _hwnd: 0,
      _windowVisible: false,
      _desktopName: desktopName,
      _desktopIsolated: desktopIsolated,
      _viewport: { width: LOGIN_WINDOW_BOUNDS.width, height: LOGIN_WINDOW_BOUNDS.height },
      _activeTargetId: '',
      _knownTargetIds: new Set(),
      _profileDir: profileDir,
      _proc: proc,
      _procExited: false,
      _cdpEverReady: false,
      _disconnectedCount: 0,
      _timeoutTimer: null,
      _lastShotCache: null,
      _lastShotCacheAt: 0,
    };

    if (proc && typeof proc.on === 'function') {
      proc.on('exit', () => {
        session._procExited = true;
        if (!['captured', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
          session.status = 'cancelled';
          session.message = '检测到网站登录浏览器窗口已关闭，已自动清理临时目录。';
          session.updatedAt = nowIso();
          void this._cleanupCustomSiteResources(session);
        }
      });
      proc.on('error', (err) => {
        session._procExited = true;
        if (!['captured', 'cancelled'].includes(session.status)) {
          session.status = 'failed';
          session.message = sanitizeDiagnosticMessage(`浏览器进程异常：${err?.message || err}`);
          session.updatedAt = nowIso();
          void this._cleanupCustomSiteResources(session);
        }
      });
    }

    if (launchMode === 'win32_wscript' || launchMode === 'win32_start_process') {
      const deadline = Date.now() + 7000;
      let cdpReady = false;
      while (Date.now() < deadline) {
        const { pageTargets } = await fetchCdpTargets(port, 800);
        if (pageTargets.length > 0) {
          cdpReady = true;
          session._cdpEverReady = true;
          break;
        }
        await delay(200);
      }
      if (cdpReady) {
        await bringCdpWindowToFront({ port: session._port, provider: '', bounds: LOGIN_WINDOW_BOUNDS });
        const focusRes = await this.focusWindowFn({
          pid: session._pid,
          port: session._port,
          profileDir: session._profileDir,
          bounds: LOGIN_WINDOW_BOUNDS,
          execFileFn: this.execFileFn,
        });
        if (focusRes?.pid) session._pid = focusRes.pid;
        if (focusRes?.hwnd) session._hwnd = focusRes.hwnd;
        session._windowVisible = Boolean(focusRes?.windowVisible ?? focusRes?.ok);
        if (focusRes?.desktopName) session._desktopName = focusRes.desktopName;
        if (focusRes?.desktopIsolated !== undefined) session._desktopIsolated = Boolean(focusRes.desktopIsolated);
        if (session._desktopIsolated) {
          session.message = '当前后台运行于隔离会话，请直接点击左侧实时画面进入登录页并扫码；双击桌面启动图标时将直接弹出本地 Edge 窗口';
        }
      }
    }

    session._timeoutTimer = setTimeout(() => {
      if (!['captured', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
        session.status = 'timeout';
        session.message = '等待网站登录超时，已自动关闭临时浏览器并清理临时目录。';
        session.updatedAt = nowIso();
        void this._cleanupCustomSiteResources(session);
      }
    }, timeoutMs);
    if (typeof session._timeoutTimer.unref === 'function') session._timeoutTimer.unref();

    this._customSiteSessions.set(id, session);
    this._activeCustomSiteSessionId = id;

    if (this._customSiteSessions.size > 12) {
      const oldestKey = this._customSiteSessions.keys().next().value;
      if (oldestKey && oldestKey !== this._activeCustomSiteSessionId) {
        const old = this._customSiteSessions.get(oldestKey);
        if (old && !['waiting_login', 'starting'].includes(old.status)) {
          this._customSiteSessions.delete(oldestKey);
        }
      }
    }

    const serialized = this._serializeCustomSiteSession(session);
    return {
      ok: true,
      id: serialized.id,
      sessionId: serialized.sessionId,
      status: serialized.status,
      siteUrl: serialized.siteUrl,
      targetHost: serialized.targetHost,
      message: serialized.message,
      session: serialized,
    };
  }

  async getCustomSiteSessionStatus(sessionId = '') {
    const id = String(sessionId || this._activeCustomSiteSessionId || '').trim();
    const session = id ? this._customSiteSessions.get(id) : null;
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '网站登录会话不存在或已过期' };
    }

    if (['waiting_login', 'starting'].includes(session.status) && !this._customSpawnFn && session._port) {
      try {
        const { pageTargets } = await this.cdpTargetsFn(session._port, 1200);
        const { target: primary } = this._selectActiveCustomSiteTarget(session, pageTargets);
        if (primary?.url) {
          session._cdpEverReady = true;
          session._disconnectedCount = 0;
          session.currentUrl = String(primary.url);
          session.updatedAt = nowIso();
        } else if (session._cdpEverReady && (session.launchMode === 'win32_wscript' || session.launchMode === 'win32_start_process')) {
          session._disconnectedCount = (session._disconnectedCount || 0) + 1;
          if (session._disconnectedCount >= 2) {
            const alive = await isBrowserAliveWindows({
              pid: session._pid,
              port: session._port,
              execFileFn: this.execFileFn,
            });
            if (!alive) {
              session.status = 'cancelled';
              session.message = '检测到网站登录浏览器窗口已关闭，已自动清理临时目录。';
              session.updatedAt = nowIso();
              void this._cleanupCustomSiteResources(session);
            }
          }
        }
      } catch {
        // ignore transient cdp probe error
      }
    }

    const serialized = this._serializeCustomSiteSession(session);
    return {
      ok: true,
      id: serialized.id,
      sessionId: serialized.sessionId,
      status: serialized.status,
      siteUrl: serialized.siteUrl,
      currentUrl: serialized.currentUrl,
      targetHost: serialized.targetHost,
      desktopIsolated: serialized.desktopIsolated,
      viewport: serialized.viewport,
      hasCookie: serialized.hasCookie,
      cookieHint: serialized.cookieHint,
      cookieCount: serialized.cookieCount,
      cookieNames: serialized.cookieNames,
      message: serialized.message,
      session: serialized,
    };
  }

  async focusCustomSiteSession(sessionId = '') {
    const id = String(sessionId || this._activeCustomSiteSessionId || '').trim();
    const session = id ? this._customSiteSessions.get(id) : null;
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '网站登录会话不存在或已过期' };
    }
    if (['captured', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
      return { ok: false, status: 409, code: 'SESSION_ENDED', message: `该网站登录会话已结束（${session.status}）` };
    }
    if (process.platform === 'win32' && !this._customSpawnFn) {
      if (session._port) await bringCdpWindowToFront({ port: session._port, provider: '', bounds: LOGIN_WINDOW_BOUNDS });
      const res = await this.focusWindowFn({
        pid: session._pid,
        port: session._port,
        profileDir: session._profileDir,
        bounds: LOGIN_WINDOW_BOUNDS,
        execFileFn: this.execFileFn,
      });
      if (res?.hwnd) session._hwnd = res.hwnd;
      session._windowVisible = Boolean(res?.windowVisible ?? res?.ok);
      if (res?.desktopIsolated !== undefined) session._desktopIsolated = Boolean(res.desktopIsolated);
      return {
        ok: Boolean(res?.ok),
        sessionId: session.id,
        hwnd: Number(res?.hwnd || session._hwnd || 0),
        desktopIsolated: Boolean(session._desktopIsolated),
        message: res?.ok
          ? session._desktopIsolated
            ? '当前后台运行于隔离会话，请直接点击左侧实时画面进入登录页并扫码；双击桌面启动图标时将直接弹出本地 Edge 窗口'
            : `已将 ${session.name} 登录窗口置顶到桌面前台`
          : '暂未定位到桌面窗口句柄',
        session: this._serializeCustomSiteSession(session),
      };
    }
    return { ok: true, sessionId: session.id, desktopIsolated: Boolean(session._desktopIsolated), message: `请切换至桌面 ${session.browserName} 窗口完成登录`, session: this._serializeCustomSiteSession(session) };
  }

  async captureCustomSiteQr(sessionId = '', { refresh = false } = {}) {
    const id = String(sessionId || this._activeCustomSiteSessionId || '').trim();
    const session = id ? this._customSiteSessions.get(id) : null;
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '网站登录会话不存在或已过期' };
    }
    if (['captured', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
      return { ok: false, status: 409, code: 'SESSION_ENDED', message: `该网站登录会话已结束（${session.status}）` };
    }
    const now = Date.now();
    if (!refresh && session._lastShotCache && now - session._lastShotCacheAt < 500) {
      return session._lastShotCache;
    }
    try {
      const { pageTargets } = await this.cdpTargetsFn(session._port, 2500);
      const { target } = this._selectActiveCustomSiteTarget(session, pageTargets);
      if (!target?.webSocketDebuggerUrl) {
        return { ok: false, status: 200, code: 'BROWSER_NOT_READY', message: '网站登录页面正在加载中…' };
      }
      const viewport = await this._refreshCustomSiteViewport(session, target.webSocketDebuggerUrl);
      const shot = await this.cdpCommandFn(target.webSocketDebuggerUrl, 'Page.captureScreenshot', { format: 'png' }, 5000);
      if (!shot?.data) {
        return { ok: false, status: 200, code: 'SHOT_FAILED', message: '暂未获取到页面截图' };
      }
      session.currentUrl = String(target.url || session.currentUrl);
      const base64 = String(shot.data);
      const result = {
        ok: true,
        code: 'OK',
        sessionId: session.id,
        dataUrl: `data:image/png;base64,${base64}`,
        buffer: Buffer.from(base64, 'base64'),
        contentType: 'image/png',
        pageUrl: session.currentUrl,
        viewport,
        desktopIsolated: Boolean(session._desktopIsolated),
        updatedAt: nowIso(),
      };
      session._lastShotCache = result;
      session._lastShotCacheAt = Date.now();
      return result;
    } catch (err) {
      return { ok: false, status: 200, code: 'SHOT_ERROR', message: sanitizeDiagnosticMessage(err?.message || '页面截图失败') };
    }
  }

  /**
   * 远程交互点击（仅 127.0.0.1 回环，供隔离桌面环境下用户在实时预览画面点击「登录 / QQ登录」等常规页面按钮；严禁用于绕过 CAPTCHA）。
   * 若点击触发新登录弹窗/新 Tab，自动追踪并切到新弹窗页面。
   */
  async clickCustomSiteAt(sessionId = '', { xRatio, yRatio, x, y } = {}) {
    const id = String(sessionId || this._activeCustomSiteSessionId || '').trim();
    const session = id ? this._customSiteSessions.get(id) : null;
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '网站登录会话不存在或已过期' };
    }
    if (['captured', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
      return { ok: false, status: 409, code: 'SESSION_ENDED', message: `该网站登录会话已结束（${session.status}）` };
    }

    const hasRatio = xRatio !== undefined && yRatio !== undefined && xRatio !== '' && yRatio !== '';
    const hasAbs = x !== undefined && y !== undefined && x !== '' && y !== '';
    if (!hasRatio && !hasAbs) {
      return { ok: false, status: 400, code: 'INVALID_CLICK_COORDS', message: '请提供有效的点击比例 (xRatio, yRatio) 或坐标 (x, y)' };
    }
    const xr = hasRatio ? Number(xRatio) : null;
    const yr = hasRatio ? Number(yRatio) : null;
    if (hasRatio && (!Number.isFinite(xr) || !Number.isFinite(yr) || xr < 0 || xr > 1 || yr < 0 || yr > 1)) {
      return { ok: false, status: 400, code: 'INVALID_CLICK_COORDS', message: '点击比例 xRatio / yRatio 必须在 0 ~ 1 范围内' };
    }

    try {
      const { pageTargets: beforeTargets } = await this.cdpTargetsFn(session._port, 2500);
      const beforeIds = new Set((beforeTargets || []).map((t) => t.id).filter(Boolean));
      const { target } = this._selectActiveCustomSiteTarget(session, beforeTargets);
      if (!target?.webSocketDebuggerUrl) {
        return { ok: false, status: 503, code: 'BROWSER_NOT_READY', message: '临时登录浏览器页面尚未就绪，请稍候 1~2 秒再试' };
      }

      const viewport = await this._refreshCustomSiteViewport(session, target.webSocketDebuggerUrl);
      const cx = Math.max(1, Math.min(viewport.width - 1, Math.round(hasRatio ? xr * viewport.width : Number(x))));
      const cy = Math.max(1, Math.min(viewport.height - 1, Math.round(hasRatio ? yr * viewport.height : Number(y))));
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
        return { ok: false, status: 400, code: 'INVALID_CLICK_COORDS', message: '点击坐标无效' };
      }

      await this.cdpCommandFn(target.webSocketDebuggerUrl, 'Page.bringToFront', {}, 2500).catch(() => {});
      await this.cdpCommandFn(target.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', clickCount: 0 }, 2500).catch(() => {});
      await this.cdpCommandFn(target.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 }, 2500);
      await this.cdpCommandFn(target.webSocketDebuggerUrl, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 }, 2500);

      // 短暂等待新弹窗/站内跳转生效，自动追踪新弹出登录页
      await delay(350);
      let switchedToPopup = false;
      const { pageTargets: afterTargets } = await this.cdpTargetsFn(session._port, 2000).catch(() => ({ pageTargets: [] }));
      if (afterTargets.length > 0) {
        const picked = this._selectActiveCustomSiteTarget(session, afterTargets, { preferNewThan: beforeIds });
        switchedToPopup = Boolean(picked.switchedToPopup);
        if (picked.target?.url) {
          session.currentUrl = String(picked.target.url);
        }
      }

      session._lastShotCache = null;
      session._lastShotCacheAt = 0;
      session.updatedAt = nowIso();
      return {
        ok: true,
        sessionId: session.id,
        clicked: {
          x: cx,
          y: cy,
          xRatio: Number((cx / viewport.width).toFixed(4)),
          yRatio: Number((cy / viewport.height).toFixed(4)),
        },
        viewport,
        switchedToPopup,
        currentUrl: session.currentUrl,
        session: this._serializeCustomSiteSession(session),
      };
    } catch (err) {
      return { ok: false, status: 500, code: 'CLICK_FAILED', message: sanitizeDiagnosticMessage(`页面点击失败：${err?.message || err}`) };
    }
  }

  /**
   * 远程交互输入文本（仅 127.0.0.1 回环，绝不打印任何输入明文到日志或响应体）。
   */
  async typeCustomSiteText(sessionId = '', { text = '', pressEnter = false } = {}) {
    const id = String(sessionId || this._activeCustomSiteSessionId || '').trim();
    const session = id ? this._customSiteSessions.get(id) : null;
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '网站登录会话不存在或已过期' };
    }
    if (['captured', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
      return { ok: false, status: 409, code: 'SESSION_ENDED', message: `该网站登录会话已结束（${session.status}）` };
    }

    const str = String(text ?? '');
    const doEnter = Boolean(pressEnter);
    if (!str && !doEnter) {
      return { ok: false, status: 400, code: 'TEXT_REQUIRED', message: '请输入要发送到当前焦点输入框的文本，或勾选回车提交' };
    }
    if (str.length > 512) {
      return { ok: false, status: 400, code: 'TEXT_TOO_LONG', message: '单次输入文本长度不能超过 512 字符' };
    }

    try {
      const { pageTargets } = await this.cdpTargetsFn(session._port, 2500);
      const { target } = this._selectActiveCustomSiteTarget(session, pageTargets);
      if (!target?.webSocketDebuggerUrl) {
        return { ok: false, status: 503, code: 'BROWSER_NOT_READY', message: '临时登录浏览器页面尚未就绪，请稍候重试' };
      }

      await this.cdpCommandFn(target.webSocketDebuggerUrl, 'Page.bringToFront', {}, 2500).catch(() => {});
      if (str) {
        await this.cdpCommandFn(target.webSocketDebuggerUrl, 'Input.insertText', { text: str }, 3000);
      }
      if (doEnter) {
        await this.cdpCommandFn(
          target.webSocketDebuggerUrl,
          'Input.dispatchKeyEvent',
          { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
          2500
        );
        await this.cdpCommandFn(
          target.webSocketDebuggerUrl,
          'Input.dispatchKeyEvent',
          { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
          2500
        );
      }

      session._lastShotCache = null;
      session._lastShotCacheAt = 0;
      session.updatedAt = nowIso();
      return {
        ok: true,
        sessionId: session.id,
        typedLength: str.length,
        pressEnter: doEnter,
        currentUrl: session.currentUrl,
        session: this._serializeCustomSiteSession(session),
      };
    } catch (err) {
      return { ok: false, status: 500, code: 'TYPE_FAILED', message: sanitizeDiagnosticMessage(`发送文本失败：${err?.message || err}`) };
    }
  }

  /**
   * 远程导航跳转至指定登录页 URL（仅 127.0.0.1 回环 + 仅允许 http/https + 严格防内网 SSRF）。
   */
  async navigateCustomSite(sessionId = '', { url = '' } = {}) {
    const id = String(sessionId || this._activeCustomSiteSessionId || '').trim();
    const session = id ? this._customSiteSessions.get(id) : null;
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '网站登录会话不存在或已过期' };
    }
    if (['captured', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
      return { ok: false, status: 409, code: 'SESSION_ENDED', message: `该网站登录会话已结束（${session.status}）` };
    }

    const rawUrl = String(url || '').trim();
    if (!rawUrl) {
      return { ok: false, status: 400, code: 'URL_REQUIRED', message: '请输入要跳转的登录页网址' };
    }
    const normalizedUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
    let parsed;
    try {
      parsed = new URL(normalizedUrl);
    } catch {
      return { ok: false, status: 400, code: 'INVALID_URL', message: '跳转网址格式无效，请填写完整的 http:// 或 https:// 链接' };
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { ok: false, status: 400, code: 'INVALID_PROTOCOL', message: '仅允许跳转 http:// 或 https:// 网页地址' };
    }
    // 严格防止通过导航跳转到本机/内网敏感地址（仅当与会话原始本地测试 host 严格一致时允许同域导航）
    if (isPrivateOrLoopbackSiteHost(parsed.hostname) && parsed.hostname.toLowerCase() !== session.targetHost) {
      return {
        ok: false,
        status: 400,
        code: 'SSRF_BLOCKED',
        message: '安全策略：禁止将登录预览窗口导航至本机回环或局域网私网地址',
      };
    }

    try {
      const { pageTargets } = await this.cdpTargetsFn(session._port, 2500);
      const { target } = this._selectActiveCustomSiteTarget(session, pageTargets);
      if (!target?.webSocketDebuggerUrl) {
        return { ok: false, status: 503, code: 'BROWSER_NOT_READY', message: '临时登录浏览器页面尚未就绪，请稍候重试' };
      }

      await this.cdpCommandFn(target.webSocketDebuggerUrl, 'Page.bringToFront', {}, 2500).catch(() => {});
      await this.cdpCommandFn(target.webSocketDebuggerUrl, 'Page.navigate', { url: parsed.toString() }, 5000);
      session.currentUrl = parsed.toString();
      session._lastShotCache = null;
      session._lastShotCacheAt = 0;
      session.updatedAt = nowIso();
      return {
        ok: true,
        sessionId: session.id,
        url: parsed.toString(),
        currentUrl: session.currentUrl,
        session: this._serializeCustomSiteSession(session),
      };
    } catch (err) {
      return { ok: false, status: 500, code: 'NAVIGATE_FAILED', message: sanitizeDiagnosticMessage(`页面跳转失败：${err?.message || err}`) };
    }
  }

  /**
   * 通过本机 CDP 抓取目标站点全量 Cookie（含 HttpOnly），立刻 AES-256-GCM 加密暂存于会话中并关闭临时浏览器清理临时目录。
   * 绝不向前端返回明文 Cookie，也不记录任何明文日志。
   */
  async extractCustomSiteCookieNow(sessionId = '') {
    const id = String(sessionId || this._activeCustomSiteSessionId || '').trim();
    const session = id ? this._customSiteSessions.get(id) : null;
    if (!session) {
      return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', message: '网站登录会话不存在或已过期' };
    }
    if (session.status === 'captured' && (session._cookieEnc || session._cookieMem)) {
      const serialized = this._serializeCustomSiteSession(session);
      return {
        ok: true,
        id: serialized.id,
        sessionId: serialized.sessionId,
        status: 'captured',
        hasCookie: true,
        cookieHint: serialized.cookieHint,
        cookieCount: serialized.cookieCount,
        cookieNames: serialized.cookieNames,
        profileCleaned: serialized.profileCleaned,
        message: serialized.message,
        session: serialized,
      };
    }
    if (['failed', 'cancelled', 'timeout'].includes(session.status)) {
      return {
        ok: false,
        status: 409,
        code: 'SESSION_ENDED',
        message: `该网站登录会话已结束（${session.status}），请重新打开网站一键登录。`,
        session: this._serializeCustomSiteSession(session),
      };
    }

    let snapshot;
    try {
      snapshot = await this.cdpReaderFn({
        port: session._port,
        provider: 'custom_site',
        sessionId: session.id,
        siteUrl: session.siteUrl,
      });
    } catch (err) {
      return {
        ok: false,
        status: 200,
        code: 'CDP_READ_ERROR',
        message: sanitizeDiagnosticMessage(`读取临时浏览器会话失败：${err?.message || err}`),
        sessionId: session.id,
        session: this._serializeCustomSiteSession(session),
      };
    }

    if (!snapshot?.ready) {
      return {
        ok: false,
        status: 200,
        code: 'BROWSER_NOT_READY',
        message: '浏览器窗口仍在启动中，请稍候 1~2 秒再点击一键提取',
        sessionId: session.id,
        session: this._serializeCustomSiteSession(session),
      };
    }

    const targetHosts = [session.targetHost];
    if (snapshot.pageUrl) {
      session.currentUrl = String(snapshot.pageUrl);
      try {
        const curHost = new URL(snapshot.pageUrl).hostname.toLowerCase();
        if (curHost && !targetHosts.includes(curHost)) targetHosts.push(curHost);
      } catch {
        // ignore invalid url
      }
    }

    const extracted = extractCustomSiteCookies({
      cookies: Array.isArray(snapshot.cookies) ? snapshot.cookies : [],
      targetHosts,
    });

    if (!extracted.cookieHeader || extracted.cookieCount === 0) {
      return {
        ok: false,
        status: 200,
        code: 'NO_COOKIE_FOUND',
        message: '暂未检测到该站点的登录 Cookie，请确认已在弹出的浏览器中完成登录并进入站点主页后再试一次',
        sessionId: session.id,
        session: this._serializeCustomSiteSession(session),
      };
    }

    if (this.vault && typeof this.vault.encrypt === 'function') {
      session._cookieEnc = this.vault.encrypt(extracted.cookieHeader);
      session._cookieMem = '';
    } else {
      session._cookieEnc = '';
      session._cookieMem = extracted.cookieHeader;
    }
    session.cookieHint = extracted.cookieHint;
    session.cookieCount = extracted.cookieCount;
    session.cookieNames = extracted.cookieNames;
    session.status = 'captured';

    await this._cleanupCustomSiteResources(session);

    session.completedAt = nowIso();
    session.updatedAt = session.completedAt;
    session.message = `已安全捕获 ${session.targetHost} 的 ${extracted.cookieCount} 项登录 Cookie（含 HttpOnly），临时浏览器与目录已彻底清理。`;

    if (this.db) {
      this.db.logAudit({
        actor: 'user',
        action: 'source.site_login.captured',
        target: session.id,
        detail: { targetHost: session.targetHost, cookieCount: extracted.cookieCount },
      });
    }

    const serialized = this._serializeCustomSiteSession(session);
    return {
      ok: true,
      id: serialized.id,
      sessionId: serialized.sessionId,
      status: 'captured',
      hasCookie: true,
      cookieHint: serialized.cookieHint,
      cookieCount: serialized.cookieCount,
      cookieNames: serialized.cookieNames,
      profileCleaned: serialized.profileCleaned,
      message: serialized.message,
      session: serialized,
    };
  }

  /**
   * 仅限后端进程内部调用：读取或原子消费已捕获的站点 Cookie，用于 detect-html 探测或保存入 search_sources。
   * 绝不通过任何 HTTP 接口向外输出。
   */
  getCapturedCustomSiteCookie(sessionId = '', { consume = false } = {}) {
    const id = String(sessionId || '').trim();
    if (!id) return '';
    const session = this._customSiteSessions.get(id);
    if (!session) return '';
    let plain = '';
    if (session._cookieEnc && this.vault && typeof this.vault.decrypt === 'function') {
      try {
        plain = String(this.vault.decrypt(session._cookieEnc) || '').trim();
      } catch {
        plain = '';
      }
    } else if (session._cookieMem) {
      plain = String(session._cookieMem).trim();
    }
    if (consume && plain) {
      session._cookieEnc = '';
      session._cookieMem = '';
      session.updatedAt = nowIso();
    }
    return plain;
  }

  async cancelCustomSiteSession(sessionId = '', reason = 'user_cancelled') {
    const id = String(sessionId || this._activeCustomSiteSessionId || '').trim();
    const session = id ? this._customSiteSessions.get(id) : null;
    if (!session) {
      return { ok: true, cancelled: false, sessionId: id, message: '当前无活跃网站登录会话', session: null };
    }
    session._cookieEnc = '';
    session._cookieMem = '';
    if (!['captured', 'failed', 'cancelled', 'timeout'].includes(session.status)) {
      session.status = 'cancelled';
      session.message =
        reason === 'replaced_by_new_session'
          ? '已开启新的网站登录会话，旧窗口已关闭。'
          : '已取消网站辅助登录，临时浏览器与目录已彻底清理。';
      session.updatedAt = nowIso();
    }
    await this._cleanupCustomSiteResources(session);
    const serialized = this._serializeCustomSiteSession(session);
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
    for (const siteSession of this._customSiteSessions.values()) {
      siteSession._cookieEnc = '';
      siteSession._cookieMem = '';
      await this._cleanupCustomSiteResources(siteSession);
    }
    this._activeCustomSiteSessionId = '';
  }
}
