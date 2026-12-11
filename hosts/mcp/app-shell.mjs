/**
 * 禾杨云盘工坊 · 壳 2：Antigravity / SEP-1865 MCP App 自包含单页交互轻壳
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 *
 * 规范要点 (SEP-1865 / Antigravity):
 *   - 单个自包含 HTML，MIME: text/html;profile=mcp-app，零外部脚本/字体依赖
 *   - 遵循 SEP-1865 JSON-RPC postMessage 握手 (ui/initialize -> ui/notifications/initialized)
 *   - 自动响应 hostContext 主题变量 (styles.variables / theme) 与 tool-input / tool-result 推送
 *   - 支持双视角无缝切换：
 *       1) 原生轻壳模式（直接走 tools/call，在最严 CSP 沙箱下依然 100% 可交互）
 *       2) 完整三皮肤工坊模式（直连 http://127.0.0.1:<port>/?embed=mcp 展示完整动态画布 UI）
 */

export function buildMcpAppHtml({ port = 43120 } = {}) {
  const safePort = Number(port) || 43120
  const studioOrigin = `http://127.0.0.1:${safePort}`

  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>禾杨云盘工坊 · MCP App</title>
<style>
  :root {
    --bg: var(--color-background-primary, #060b12);
    --bg-card: var(--color-background-secondary, #0d1624);
    --bg-elev: var(--color-background-tertiary, #132136);
    --fg: var(--color-text-primary, #eef5ff);
    --fg-muted: var(--color-text-secondary, #8fa6c2);
    --border: var(--color-border-primary, rgba(0, 229, 255, 0.22));
    --accent: #00e5ff;
    --accent-soft: rgba(0, 229, 255, 0.14);
    --ok: #10f29a;
    --warn: #ff8a2b;
    --err: #fb7185;
    --font: var(--font-sans, "Noto Sans SC", "Segoe UI", system-ui, sans-serif);
  }
  html[data-theme="light"] {
    --bg: var(--color-background-primary, #f3f7fb);
    --bg-card: var(--color-background-secondary, #ffffff);
    --bg-elev: var(--color-background-tertiary, #e8f0f8);
    --fg: var(--color-text-primary, #0f172a);
    --fg-muted: var(--color-text-secondary, #475569);
    --border: var(--color-border-primary, rgba(0, 102, 255, 0.18));
    --accent: #0066ff;
    --accent-soft: rgba(0, 102, 255, 0.11);
    --ok: #059669;
    --warn: #d97706;
    --err: #e11d48;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font);
    font-size: 13px;
    line-height: 1.5;
  }
  .shell {
    display: flex;
    flex-direction: column;
    min-height: 100vh;
    height: 100%;
  }
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 14px;
    background: var(--bg-card);
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    font-weight: 700;
    font-size: 14px;
    letter-spacing: 0.02em;
  }
  .brand-sub {
    font-size: 11px;
    color: var(--fg-muted);
    font-weight: 500;
  }
  .pill-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg-elev);
    color: var(--fg);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: opacity 0.15s ease, border-color 0.15s ease;
  }
  .btn:hover { border-color: var(--accent); }
  .btn.active, .btn.primary {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
  }
  .status-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--warn);
    display: inline-block;
  }
  .status-dot.ok { background: var(--ok); }
  .tabs {
    display: flex;
    gap: 6px;
    padding: 8px 14px;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
  }
  .content {
    flex: 1 1 auto;
    padding: 12px 14px;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .frame-wrap {
    flex: 1 1 auto;
    display: none;
    flex-direction: column;
    min-height: 540px;
  }
  .frame-wrap.visible { display: flex; }
  .frame-wrap iframe {
    flex: 1 1 auto;
    width: 100%;
    height: 100%;
    min-height: 540px;
    border: 0;
    background: var(--bg);
  }
  .card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 12px;
  }
  .card-title {
    font-size: 13px;
    font-weight: 700;
    margin: 0 0 8px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .row {
    display: flex;
    gap: 8px;
    align-items: center;
    flex-wrap: wrap;
  }
  .input {
    flex: 1 1 180px;
    min-width: 0;
    padding: 7px 10px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    font-size: 12.5px;
    outline: none;
  }
  .input:focus { border-color: var(--accent); }
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
    gap: 8px;
  }
  .stat {
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 9px 11px;
  }
  .stat-k { font-size: 11px; color: var(--fg-muted); }
  .stat-v { font-size: 16px; font-weight: 700; margin-top: 2px; }
  .list {
    display: flex;
    flex-direction: column;
    gap: 7px;
    margin-top: 8px;
  }
  .item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 9px 10px;
    border-radius: 9px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
  }
  .item-main { min-width: 0; flex: 1 1 auto; }
  .item-title {
    font-weight: 600;
    font-size: 12.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .item-meta {
    font-size: 11.5px;
    color: var(--fg-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .badge {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 7px;
    border-radius: 999px;
    border: 1px solid var(--border);
    color: var(--fg-muted);
    flex-shrink: 0;
  }
  .badge.ok { color: var(--ok); border-color: var(--ok); }
  .badge.warn { color: var(--warn); border-color: var(--warn); }
  .badge.err { color: var(--err); border-color: var(--err); }
  .log {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 11.5px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 9px;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 220px;
    overflow: auto;
    color: var(--fg-muted);
  }
  .footer {
    padding: 7px 14px;
    font-size: 11px;
    color: var(--fg-muted);
    border-top: 1px solid var(--border);
    background: var(--bg-card);
    display: flex;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="brand">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" style="color:var(--accent)">
        <path d="M6.5 17.5h11.2a3.8 3.8 0 0 0 .7-7.54A5.4 5.4 0 0 0 7.6 8.6 3.5 3.5 0 0 0 6.5 17.5z"/>
        <path d="M4 20.5c3.2-1.8 12.8-1.8 16 0"/>
        <circle cx="12" cy="13" r="1.35" fill="currentColor" stroke="none"/>
      </svg>
      <span>禾杨云盘工坊</span>
      <span class="brand-sub">Heyang CloudDrive Studio</span>
    </div>
    <div class="pill-row">
      <span class="badge" id="healthBadge"><span class="status-dot" id="healthDot"></span> <span id="healthText">探测服务中</span></span>
      <button class="btn active" id="modeCompactBtn" type="button">轻壳直控</button>
      <button class="btn" id="modeFullBtn" type="button">完整三皮肤工坊</button>
      <button class="btn" id="openBrowserBtn" type="button">浏览器打开</button>
    </div>
  </header>

  <nav class="tabs" id="compactTabs">
    <button class="btn active" data-tab="discover" type="button">搜盘测活</button>
    <button class="btn" data-tab="library" type="button">多盘资料库</button>
    <button class="btn" data-tab="pool" type="button">8+1 号池</button>
    <button class="btn" data-tab="agent" type="button">AI Agent</button>
  </nav>

  <main class="content" id="compactMain">
    <section class="grid" id="summaryGrid">
      <div class="stat"><div class="stat-k">本机守护进程</div><div class="stat-v" id="statPort">:${safePort}</div></div>
      <div class="stat"><div class="stat-k">多盘资料库条目</div><div class="stat-v" id="statLib">--</div></div>
      <div class="stat"><div class="stat-k">商业号池账号</div><div class="stat-v" id="statPool">--</div></div>
      <div class="stat"><div class="stat-k">部署形态</div><div class="stat-v" id="statMode">local</div></div>
    </section>

    <section class="card" id="panel-discover">
      <div class="card-title">
        <span>通道 1 · 云端直转存搜盘 &amp; 免登录测活</span>
        <span class="badge ok">零占用本地硬盘</span>
      </div>
      <div class="row">
        <input class="input" id="searchInput" placeholder="输入关键词（例如：Python 办公自动化课件 / PPT 模板）" />
        <button class="btn primary" id="searchBtn" type="button">开始搜盘</button>
      </div>
      <div class="row" style="margin-top:8px">
        <input class="input" id="checkUrlInput" placeholder="粘贴网盘分享链接进行免登录测活（夸克/百度/UC/迅雷/阿里/移动/123/蓝奏）" />
        <button class="btn" id="checkBtn" type="button">测活链接</button>
      </div>
      <div class="list" id="discoverList"></div>
    </section>

    <section class="card" id="panel-library" style="display:none">
      <div class="card-title">
        <span>SyncPan 多盘资料库</span>
        <div class="pill-row">
          <button class="btn" id="libRefreshBtn" type="button">刷新</button>
          <button class="btn primary" id="libPromoBtn" type="button">生成推广文案</button>
        </div>
      </div>
      <div class="list" id="libraryList"></div>
    </section>

    <section class="card" id="panel-pool" style="display:none">
      <div class="card-title">
        <span>8+1 网盘号池水位监控</span>
        <div class="pill-row">
          <button class="btn" id="poolRefreshBtn" type="button">巡检号池</button>
          <button class="btn" id="poolCleanupBtn" type="button">清理临时区</button>
        </div>
      </div>
      <div class="list" id="poolList"></div>
    </section>

    <section class="card" id="panel-agent" style="display:none">
      <div class="card-title">
        <span>真 AI Agent 领航驾驶舱</span>
        <span class="brand-sub">支持本机网关 Magpie :3425 / 禾杨 AI / BYOK</span>
      </div>
      <div class="row">
        <input class="input" id="agentInput" placeholder="下达指令，例如：巡检全部网盘空间与失效链接，并清理临时转存区" />
        <button class="btn primary" id="agentSendBtn" type="button">发送执行</button>
      </div>
      <div class="log" id="agentOutput" style="margin-top:8px">就绪：输入自然语言即可调度 12+ 云盘真实工具。</div>
    </section>

    <section class="card">
      <div class="card-title">
        <span>实时执行回执</span>
        <button class="btn" id="clearLogBtn" type="button">清空</button>
      </div>
      <div class="log" id="rpcLog">等待宿主握手或工具执行...</div>
    </section>
  </main>

  <section class="frame-wrap" id="fullFrameWrap">
    <iframe id="studioFrame" title="禾杨云盘工坊完整界面" allow="clipboard-read; clipboard-write"></iframe>
  </section>

  <footer class="footer">
    <span>Copyright &copy; 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） &amp; Merziller（子墨）</span>
    <span>微信 Merziller · QQ 1411574209 · k26789228@gmail.com</span>
  </footer>
</div>

<script>
(function () {
  const STUDIO_ORIGIN = ${JSON.stringify(studioOrigin)};
  let rpcId = 1;
  const pending = new Map();
  let hostCapabilities = {};
  let currentTheme = 'dark';
  let activeTab = 'discover';

  const $ = (id) => document.getElementById(id);

  function appendLog(title, payload) {
    const el = $('rpcLog');
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
    el.textContent = '[' + new Date().toLocaleTimeString() + '] ' + title + '\\n' + text.slice(0, 3000);
  }

  function applyTheme(theme, vars) {
    if (theme === 'light' || theme === 'dark') {
      currentTheme = theme;
      document.documentElement.setAttribute('data-theme', theme);
    }
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) {
        if (k.startsWith('--') && typeof v === 'string') {
          document.documentElement.style.setProperty(k, v);
        }
      }
    }
  }

  function sendPostMessage(msg) {
    try {
      window.parent.postMessage(msg, '*');
    } catch {}
  }

  function rpcRequest(method, params) {
    return new Promise((resolve, reject) => {
      const id = rpcId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Host RPC timeout: ' + method));
      }, 30000);
      pending.set(id, { resolve, reject, timer });
      sendPostMessage({ jsonrpc: '2.0', id, method, params });
    });
  }

  async function callTool(name, args) {
    appendLog('调用工具 ' + name, args || {});
    try {
      const res = await rpcRequest('tools/call', { name, arguments: args || {} });
      const data = res?.structuredContent || parseTextContent(res);
      appendLog('工具回执 ' + name, data);
      return data;
    } catch (err) {
      appendLog('工具调用降级/失败 ' + name, String(err.message || err));
      return { ok: false, error: String(err.message || err) };
    }
  }

  function parseTextContent(res) {
    if (!res) return {};
    const txt = res?.content?.find((c) => c.type === 'text')?.text;
    if (!txt) return res;
    try { return JSON.parse(txt); } catch { return { text: txt }; }
  }

  function renderSummary(data) {
    if (!data || typeof data !== 'object') return;
    const alive = data.daemonAlive !== false && data.ok !== false;
    $('healthDot').className = 'status-dot' + (alive ? ' ok' : '');
    $('healthText').textContent = alive ? '本机工坊在线' : '待启动';
    if (data.url) $('statPort').textContent = data.url.replace(/^https?:\\/\\//, '');
    if (typeof data.libraryCount === 'number') $('statLib').textContent = String(data.libraryCount);
    if (typeof data.poolAccountCount === 'number') $('statPool').textContent = String(data.poolAccountCount);
    if (data.deployMode) $('statMode').textContent = String(data.deployMode);
  }

  function renderDiscoverItems(items) {
    const box = $('discoverList');
    box.innerHTML = '';
    if (!Array.isArray(items) || !items.length) {
      box.innerHTML = '<div class="item"><div class="item-meta">暂无匹配结果（可在「完整三皮肤工坊 → 设置」中配置您的 Pan-Relay / PanSou 聚合源）。</div></div>';
      return;
    }
    for (const it of items.slice(0, 15)) {
      const row = document.createElement('div');
      row.className = 'item';
      const title = it.title || it.name || it.url || '未命名资源';
      const url = it.shareUrl || it.url || '';
      const provider = it.provider || '网盘';
      row.innerHTML =
        '<div class="item-main">' +
        '<div class="item-title"></div>' +
        '<div class="item-meta"></div>' +
        '</div>' +
        '<span class="badge">' + String(provider) + '</span>' +
        '<button class="btn" type="button">换链入库</button>';
      row.querySelector('.item-title').textContent = title;
      row.querySelector('.item-meta').textContent = url;
      row.querySelector('button').onclick = async () => {
        await callTool('relay_to_pool', { title, shareUrl: url, targetProviders: ['quark'] });
      };
      box.appendChild(row);
    }
  }

  function renderLibrary(data) {
    const items = data?.items || data?.library || [];
    $('statLib').textContent = String(Array.isArray(items) ? items.length : 0);
    const box = $('libraryList');
    box.innerHTML = '';
    if (!Array.isArray(items) || !items.length) {
      box.innerHTML = '<div class="item"><div class="item-meta">资料库当前为空，可在搜盘或本地上传后自动沉淀于此。</div></div>';
      return;
    }
    for (const it of items.slice(0, 20)) {
      const row = document.createElement('div');
      row.className = 'item';
      row.innerHTML =
        '<div class="item-main"><div class="item-title"></div><div class="item-meta"></div></div>' +
        '<span class="badge"></span>';
      row.querySelector('.item-title').textContent = it.title || it.name || '未命名资料';
      const linkCount = Array.isArray(it.links) ? it.links.length : Number(it.linkCount || 0);
      row.querySelector('.item-meta').textContent = (it.category || '全品类') + ' · 多盘链接 ' + linkCount + ' 条';
      const st = it.status || 'healthy';
      const badge = row.querySelector('.badge');
      badge.textContent = st === 'dead' ? '需补链' : st === 'degraded' ? '部分失效' : '健康';
      badge.className = 'badge ' + (st === 'dead' ? 'err' : st === 'degraded' ? 'warn' : 'ok');
      box.appendChild(row);
    }
  }

  function renderPool(data) {
    const accounts = data?.accounts || [];
    const providers = data?.providers || data?.matrix || [];
    $('statPool').textContent = String(Array.isArray(accounts) ? accounts.length : 0);
    const box = $('poolList');
    box.innerHTML = '';
    const rows = accounts.length ? accounts : providers;
    if (!Array.isArray(rows) || !rows.length) {
      box.innerHTML = '<div class="item"><div class="item-meta">尚未绑定商业推广账号，请切换「完整三皮肤工坊」进入号池设置添加。</div></div>';
      return;
    }
    for (const acc of rows.slice(0, 16)) {
      const row = document.createElement('div');
      row.className = 'item';
      row.innerHTML =
        '<div class="item-main"><div class="item-title"></div><div class="item-meta"></div></div>' +
        '<span class="badge"></span>';
      row.querySelector('.item-title').textContent = acc.label || acc.name || acc.provider || '网盘节点';
      row.querySelector('.item-meta').textContent =
        acc.provider
          ? acc.provider + ' · 权重 ' + (acc.weight ?? 1) + ' · 状态 ' + (acc.status || 'ready')
          : (acc.capabilities || []).join(' / ');
      const b = row.querySelector('.badge');
      b.textContent = acc.enabled === false ? '停用' : (acc.status || '在线');
      b.className = 'badge ' + (acc.enabled === false ? 'warn' : 'ok');
      box.appendChild(row);
    }
  }

  function switchTab(tab) {
    activeTab = tab;
    for (const btn of document.querySelectorAll('#compactTabs .btn')) {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    }
    for (const id of ['discover', 'library', 'pool', 'agent']) {
      $('panel-' + id).style.display = id === tab ? '' : 'none';
    }
    if (tab === 'library') callTool('list_library', {}).then(renderLibrary);
    if (tab === 'pool') callTool('pool_overview', {}).then(renderPool);
  }

  function setViewMode(mode) {
    const full = mode === 'full';
    $('modeCompactBtn').classList.toggle('active', !full);
    $('modeFullBtn').classList.toggle('active', full);
    $('compactTabs').style.display = full ? 'none' : 'flex';
    $('compactMain').style.display = full ? 'none' : 'flex';
    $('fullFrameWrap').classList.toggle('visible', full);
    if (full) {
      const frame = $('studioFrame');
      const target = STUDIO_ORIGIN + '/?embed=mcp&theme=' + encodeURIComponent(currentTheme);
      if (frame.src !== target) frame.src = target;
    }
  }

  // 监听来自 Antigravity / SEP-1865 宿主的 JSON-RPC 消息
  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      const ctx = msg.params || {};
      applyTheme(ctx.theme, ctx.styles?.variables);
    } else if (msg.method === 'ui/notifications/tool-input') {
      appendLog('收到工具输入', msg.params || {});
    } else if (msg.method === 'ui/notifications/tool-result') {
      const res = msg.params?.result || msg.params;
      const sc = res?.structuredContent || parseTextContent(res);
      renderSummary(sc);
      if (Array.isArray(sc?.results)) renderDiscoverItems(sc.results);
      if (Array.isArray(sc?.items)) renderLibrary(sc);
      if (Array.isArray(sc?.accounts)) renderPool(sc);
      appendLog('同步宿主工具结果', sc);
    } else if (msg.method === 'ping') {
      sendPostMessage({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  });

  // 绑定界面交互
  for (const btn of document.querySelectorAll('#compactTabs .btn')) {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  }
  $('modeCompactBtn').addEventListener('click', () => setViewMode('compact'));
  $('modeFullBtn').addEventListener('click', () => setViewMode('full'));
  $('openBrowserBtn').addEventListener('click', async () => {
    if (hostCapabilities?.openLinks) {
      try {
        await rpcRequest('ui/open-link', { url: STUDIO_ORIGIN });
        return;
      } catch {}
    }
    await callTool('open_workbench', { openBrowser: true });
  });
  $('searchBtn').addEventListener('click', async () => {
    const q = $('searchInput').value.trim();
    const data = await callTool('search_resources', { query: q });
    renderDiscoverItems(data?.results || data?.items || []);
  });
  $('searchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('searchBtn').click();
  });
  $('checkBtn').addEventListener('click', async () => {
    const url = $('checkUrlInput').value.trim();
    if (!url) return;
    await callTool('check_links', { links: [url] });
  });
  $('libRefreshBtn').addEventListener('click', () => callTool('list_library', {}).then(renderLibrary));
  $('libPromoBtn').addEventListener('click', () => callTool('export_library', { format: 'promo' }));
  $('poolRefreshBtn').addEventListener('click', () => callTool('pool_overview', {}).then(renderPool));
  $('poolCleanupBtn').addEventListener('click', () => callTool('cleanup_temp_space', {}));
  $('agentSendBtn').addEventListener('click', async () => {
    const msg = $('agentInput').value.trim();
    if (!msg) return;
    $('agentOutput').textContent = 'AI Agent 正在思考并调用工具...';
    const res = await callTool('agent_chat', { message: msg });
    $('agentOutput').textContent = res?.answer || res?.message || JSON.stringify(res, null, 2);
  });
  $('clearLogBtn').addEventListener('click', () => { $('rpcLog').textContent = '已清空'; });

  // 启动 SEP-1865 握手并拉取初始总览
  async function bootstrap() {
    try {
      const initRes = await rpcRequest('ui/initialize', {
        appInfo: { name: 'heyang-pan-workbench', version: '1.2.0' },
        appCapabilities: {},
        protocolVersion: '2026-01-26',
      });
      hostCapabilities = initRes?.hostCapabilities || {};
      const ctx = initRes?.hostContext || {};
      applyTheme(ctx.theme, ctx.styles?.variables);
      sendPostMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
    } catch {
      // 独立浏览器直接预览时无宿主 parent，不影响界面渲染
    }
    const status = await callTool('open_workbench', {});
    renderSummary(status);
  }

  bootstrap();
})();
</script>
</body>
</html>`
}
