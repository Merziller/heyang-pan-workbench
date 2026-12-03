/**
 * 工作舱 04 · 网盘号池 & 四形态节点设置
 */
import { get, post, put, patch, del, asList } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, empty, openModal, confirmDialog, badge, switchEl, formData, copyText } from '../ui.js';
import { PANS, panInfo, fmtBytes, fmtRel, pick, pct } from '../domain.js';
import { openSourcesModal, sourceRows } from '../sources.js';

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
const DEPLOY_ICON = { local: 'monitor', laptop: 'laptop', 'spare-laptop': 'laptop', spare_laptop: 'laptop', server: 'server', docker: 'container', server_docker: 'container', nas: 'nas', nas_docker: 'nas' };
const DEFAULT_PROFILES = [
  { id: 'local', name: '本机', desc: '在当前电脑静默启动，浏览器访问 127.0.0.1:43120，私密隔舱可用。', command: 'node bin/heyang-pan-cli.mjs studio --open' },
  { id: 'spare-laptop', name: '空闲笔记本', desc: '把闲置笔记本作为 7×24 下载与转存节点，局域网内访问。', command: 'node scripts/start-spare-laptop.mjs' },
  { id: 'server', name: '服务器 Docker', desc: '云服务器容器化部署，强制访问令牌鉴权，自动关闭私密隔舱。', command: 'docker compose -f deploy/server/docker-compose.yml up -d' },
  { id: 'nas', name: 'NAS Docker', desc: '群晖 / 威联通 / 飞牛 NAS 部署，挂载热文件夹与资料目录。', command: 'docker compose -f deploy/nas/docker-compose.nas.yml up -d' },
];
const AI_PRESETS = [
  { id: 'magpie', name: '本机 Magpie（免费）', baseUrl: 'http://127.0.0.1:3425/v1', desc: '默认：本机免费模型网关，零成本、数据不出本机' },
  { id: 'heyangai', name: '禾杨 AI 网关', baseUrl: 'https://api.heyangai.com/v1', desc: '禾杨智绘托管网关，需填写访问密钥' },
  { id: 'byok', name: '自带密钥（BYOK）', baseUrl: '', desc: '任意 OpenAI 兼容接口，自填地址、模型与密钥' },
];

const mem = { deploy: null };

export default {
  id: 'pool',
  no: '04',
  icon: 'pool',
  short: '号池节点',
  long: '设置',
  title: '网盘号池 · 节点设置',
  mount(el, ctx) {
    const { state } = ctx;
    let overview = state.poolOverview;
    let profiles = null;
    let agentCfg = null;
    let prefs = state.prefs || {};

    el.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">${icon('pool', 'sm')}Bay 04 · Pool &amp; Nodes</div>
          <h1 class="view-title">网盘号池 · 四形态节点设置</h1>
          <p class="view-desc">8+1+扩展网盘全景状态矩阵，多账号平滑加权轮询与容量熔断；本机 / 空闲笔记本 / 服务器 / NAS 四形态部署，搜索源、合规过滤与 AI 模型集中配置。</p>
        </div>
        <div class="view-actions">
          <button class="btn" data-act="probe-all">${icon('activity', 'sm')}一键探活</button>
          <button class="btn" data-act="cleanup">${icon('broom', 'sm')}清理临时转存区</button>
          <button class="btn primary" data-act="add-account">${icon('plus', 'sm')}添加账号</button>
        </div>
      </div>
      <div data-totals></div>
      <div class="section-label">${icon('grid', 'sm')}网盘全景状态矩阵</div>
      <div data-matrix></div>
      <div class="panel mt">
        <div class="panel-head"><h3>${icon('key')}多账号池</h3><span class="panel-sub">凭据经 AES-256-GCM 加密保存，界面永远脱敏显示</span></div>
        <div class="panel-body flush" data-accounts></div>
      </div>
      <div class="section-label">${icon('server', 'sm')}四形态部署</div>
      <div data-deploy></div>
      <div class="section-label">${icon('sliders', 'sm')}引擎设置</div>
      <div class="grid grid-2">
        <div class="panel">
          <div class="panel-head"><h3>${icon('brain')}AI 模型配置</h3><span class="panel-sub" data-ai-status></span></div>
          <div class="panel-body" data-ai></div>
        </div>
        <div class="stack" style="gap:16px">
          <div class="panel">
            <div class="panel-head"><h3>${icon('globe')}聚合搜索源</h3><div class="panel-actions"><button class="btn xs" data-act="sources">${icon('sliders', 'sm')}管理</button></div></div>
            <div class="panel-body flush" data-sources></div>
          </div>
          <div class="panel">
            <div class="panel-head"><h3>${icon('shield')}合规与对接</h3></div>
            <div class="panel-body stack" data-prefs></div>
          </div>
          <div class="panel">
            <div class="panel-head"><h3>${icon('database')}演示数据</h3><span class="panel-sub">带明确演示标签，可一键清空</span></div>
            <div class="panel-body row">
              <button class="btn" data-act="demo-seed">${icon('download', 'sm')}加载演示数据</button>
              <button class="btn danger" data-act="demo-clear">${icon('trash', 'sm')}清空演示数据</button>
              <span class="muted small">默认开机保持干净真实状态，不会自动造数</span>
            </div>
          </div>
        </div>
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
      $('[data-totals]').innerHTML = `<div class="stat-strip">
        <div class="stat"><div class="stat-k">${icon('key', 'sm')}账号总数</div><div class="stat-v">${t.accountCount ?? accs.length}</div><div class="stat-foot">可用 ${t.activeAccounts ?? accs.filter((a) => a.enabled && a.hasCredential && !a.circuitOpen).length}</div></div>
        <div class="stat"><div class="stat-k">${icon('zap', 'sm')}熔断中</div><div class="stat-v" style="color:${(t.circuitOpenAccounts || 0) > 0 ? 'var(--warn)' : 'inherit'}">${t.circuitOpenAccounts ?? accs.filter((a) => a.circuitOpen).length}</div><div class="stat-foot">容量低于阈值或 401/429 自动切换</div></div>
        <div class="stat"><div class="stat-k">${icon('drive', 'sm')}号池总容量</div><div class="stat-v">${total ? fmtBytes(total) : '—'}</div><div class="stat-foot">已用 ${total ? fmtBytes(used) : '—'}</div></div>
        <div class="stat"><div class="stat-k">${icon('drive', 'sm')}剩余空间</div><div class="stat-v">${total ? fmtBytes(Math.max(0, total - used)) : '—'}</div><div class="stat-foot">${total ? `${(100 - pct(used, total)).toFixed(1)}% 可用` : '探活后显示'}</div></div>
      </div>`;
    }

    function renderMatrix() {
      const list = providers();
      $('[data-matrix]').innerHTML = `<div class="card-wall" style="grid-template-columns:repeat(auto-fill,minmax(250px,1fr))">${list.map((pv) => {
        const info = panInfo(pv.id);
        const g = GROUP[pv.group] || GROUP.extended_probe;
        const total = Number(pv.quotaTotalBytes || 0);
        const used = Number(pv.quotaUsedBytes || 0);
        const usage = pct(used, total);
        const caps = Array.isArray(pv.capabilities) ? pv.capabilities : [];
        const env = pv.environment;
        const probe = pv.group === 'extended_probe' || caps.includes('link_check_only');
        const liquidCls = pv.group === 'cold_backup' ? 'cold' : usage > 92 ? 'danger' : usage > 80 ? 'warn' : '';
        return `<article class="res-card matrix-card" style="--pan-c:${info.color}">
          <div class="rc-top">
            <span class="pan-dot-lg" style="--pan-c:${info.color}">${esc(info.mark)}</span>
            <div style="min-width:0;flex:1">
              <div class="rc-title" style="-webkit-line-clamp:1">${esc(pv.name || info.name)}</div>
              <div class="row-meta">${badge(g.name, `${g.cls} plain`)}</div>
            </div>
            ${probe ? badge('免登录', 'muted') : pv.activeCount > 0 ? badge('在线', 'ok') : pv.accountCount > 0 ? badge('不可用', 'warn') : badge('未接入', 'muted')}
          </div>
          ${probe ? `<div class="muted small">${esc(pv.summary || '免登录链接识别、存活测活与资料库统一归集')}</div>` : `
          <div>
            <div class="row between small"><span class="muted">容量</span><span class="mono">${total ? `${fmtBytes(used)} / ${fmtBytes(total)}` : '待探活'}</span></div>
            <div class="liquid ${liquidCls} mt-s"><i style="--v:${total ? usage : 0}%"></i></div>
          </div>
          <div class="row small muted" style="gap:14px"><span>账号 <b class="mono" style="color:var(--text)">${pv.activeCount ?? 0}</b>/${pv.accountCount ?? 0}</span>${pv.circuitOpenCount ? `<span style="color:var(--warn)">熔断 ${pv.circuitOpenCount}</span>` : ''}</div>`}
          ${pv.group === 'cold_backup' && env ? `<div class="small ${pick(env, 'available', 'rcloneAvailable', 'ok') ? '' : 'muted'}">${icon(pick(env, 'available', 'rcloneAvailable', 'ok') ? 'okCircle' : 'info', 'sm')} ${esc(pick(env, 'message', 'summary') || (pick(env, 'available', 'rcloneAvailable') ? `已探测到 rclone ${pick(env, 'version') || ''}` : '未探测到 rclone，可按指引配置 remote'))}</div>` : ''}
          <div class="rc-pans">${caps.map((c) => `<span class="badge plain ${c === 'cold_backup' ? 'ok' : c === 'link_check_only' ? 'muted' : 'accent'}">${esc(CAP_NAME[c] || c)}</span>`).join('')}</div>
        </article>`;
      }).join('')}</div>`;
    }

    function accountStatus(a) {
      if (!a.enabled) return badge('已停用', 'muted');
      if (a.circuitOpen) return badge(a.status === 'low_space' ? '容量熔断' : '熔断中', 'warn');
      if (!a.hasCredential) return badge('未配置凭据', 'muted');
      if (a.status === 'error' || a.status === 'auth_expired') return badge('凭据失效', 'danger');
      return badge('就绪', 'ok');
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
          return `<tr data-aid="${esc(a.id)}">
            <td><span class="pan-tag" style="--pan-c:${info.color}"><i>${esc(info.mark)}</i>${esc(info.short)}</span></td>
            <td><div class="row-title" style="max-width:200px">${esc(a.name)}</div><div class="tiny muted mono">${esc(a.credentialHint || '—')}${a.isDemo ? ' · 演示' : ''}</div></td>
            <td class="small">${esc(a.role === 'backup' ? '冷备' : a.role === 'promo' ? '推广' : a.role || '推广')} · T${esc(a.tier ?? 1)}</td>
            <td class="num">${esc(a.weight ?? 10)}</td>
            <td>${accountStatus(a)}${a.lastError ? `<div class="tiny" style="color:var(--danger);max-width:200px" title="${esc(a.lastError)}">${esc(a.lastError).slice(0, 40)}</div>` : ''}</td>
            <td>${a.quotaTotalBytes ? `<div class="liquid ${usage > 92 ? 'danger' : usage > 80 ? 'warn' : ''}" style="height:8px"><i style="--v:${usage}%"></i></div><div class="tiny muted mono mt-s">${fmtBytes(a.quotaFreeBytes)} 可用 · 阈值 ${fmtBytes(a.minFreeBytes)}</div>` : '<span class="muted small">待探活</span>'}</td>
            <td class="small muted">${esc(fmtRel(a.lastProbedAt))}</td>
            <td style="text-align:right;white-space:nowrap">
              <button class="btn xs" data-act="probe" data-aid="${esc(a.id)}">${icon('activity', 'sm')}探活</button>
              <label class="switch inline" title="启用 / 停用" style="display:inline-flex;vertical-align:middle;margin:0 4px"><input type="checkbox" data-toggle-acc="${esc(a.id)}" ${a.enabled ? 'checked' : ''}/><span class="track"></span></label>
              <button class="icon-btn sm bare" data-act="edit-account" data-aid="${esc(a.id)}" title="编辑" aria-label="编辑">${icon('sliders', 'sm')}</button>
              <button class="icon-btn sm bare" data-act="del-account" data-aid="${esc(a.id)}" title="删除" aria-label="删除">${icon('trash', 'sm')}</button>
            </td>
          </tr>`;
        }).join('')}</tbody></table></div>`;
    }

    /* ---------- 部署 ---------- */
    function renderDeploy() {
      const list = (profiles && profiles.length ? profiles : DEFAULT_PROFILES).map((p) => ({
        id: String(pick(p, 'id', 'mode', 'key') || ''),
        name: pick(p, 'name', 'title', 'label') || p.id,
        desc: pick(p, 'description', 'desc', 'summary') || '',
        command: pick(p, 'command', 'startCommand', 'cmd') || (Array.isArray(p.commands) ? p.commands.join('\n') : ''),
        url: pick(p, 'url', 'accessUrl', 'endpoint') || '',
        active: Boolean(pick(p, 'active', 'current', 'isCurrent')),
        status: pick(p, 'status', 'connectivity', 'connected'),
        notes: asList(p, 'notes', 'features', 'highlights'),
        badge: pick(p, 'badge') || '',
        authRequired: Boolean(p.authRequired),
        isolationAllowed: p.isolationAllowed !== false,
      }));
      const curMode = pick(state.health, 'deployMode', 'runMode', 'mode') || prefs.deployMode;
      if (!mem.deploy) mem.deploy = (list.find((p) => p.active || p.id === curMode) || list[0]).id;
      const sel = list.find((p) => p.id === mem.deploy) || list[0];
      const statusTxt = (p) => {
        if (p.active || p.id === curMode) return badge('当前运行', 'ok live');
        if (p.status === true || p.status === 'online' || p.status === 'connected') return badge('已连通', 'ok');
        if (p.status === false || p.status === 'offline') return badge('未连通', 'muted');
        return badge('可部署', 'muted');
      };
      $('[data-deploy]').innerHTML = `
        <div class="grid grid-4 deploy-grid">${list.map((p) => `
          <button class="res-card deploy-card ${p.id === sel.id ? 'selected' : ''}" data-act="deploy" data-id="${esc(p.id)}" aria-pressed="${p.id === sel.id}" style="text-align:left">
            <div class="row between"><span class="file-ico">${icon(DEPLOY_ICON[p.id] || 'server')}</span>${statusTxt(p)}</div>
            <div class="rc-title">${esc(p.name)}</div>
            ${p.badge ? `<div><span class="badge plain accent">${esc(p.badge)}</span></div>` : ''}
            <div class="muted small">${esc(p.desc)}</div>
          </button>`).join('')}
        </div>
        <div class="panel mt">
          <div class="panel-head"><h3>${icon('terminal')}${esc(sel.name)} · 启动命令</h3><div class="panel-actions"><button class="btn xs" data-act="copy-cmd">${icon('copy', 'sm')}复制</button></div></div>
          <div class="panel-body stack">
            <pre class="code" data-cmd>${esc(sel.command || '（该形态暂无启动命令）')}</pre>
            ${sel.url ? `<div class="small">${icon('link', 'sm')} 访问地址：<span class="mono">${esc(sel.url)}</span></div>` : ''}
            ${sel.notes.length ? `<ul class="small dim" style="margin:0;padding-left:18px">${sel.notes.map((n) => `<li>${esc(typeof n === 'string' ? n : pick(n, 'text', 'title') || '')}</li>`).join('')}</ul>` : ''}
            ${sel.authRequired || !sel.isolationAllowed || /server/.test(sel.id) ? `<div class="notice warn">${icon('lock')}<div>服务器与 NAS 形态强制启用访问令牌，并<b>自动关闭本机私密隔离舱</b>，私密资料只在本机 127.0.0.1 下可见。</div></div>` : ''}
          </div>
        </div>`;
    }

    /* ---------- AI 模型 ---------- */
    function renderAi() {
      const c = agentCfg || {};
      const provider = pick(c, 'providerPreset', 'provider', 'preset') || 'magpie';
      const presetInfo = asList(c, 'presets').find((p) => p.id === provider);
      const preset = AI_PRESETS.find((p) => p.id === provider) || AI_PRESETS[0];
      const baseUrl = pick(c, 'baseUrl', 'base_url', 'endpoint') || preset.baseUrl;
      const model = pick(c, 'model', 'modelId') || '';
      const defaultModel = presetInfo ? presetInfo.defaultModel : '';
      const models = asList(c, 'availableModels', 'models');
      const connected = pick(c, 'connected', 'online', 'reachable', 'status.ok');
      $('[data-ai-status]').innerHTML = connected === undefined ? '' : connected ? `<span class="badge ok live">已连通</span>` : `<span class="badge warn">未连通</span>`;
      $('[data-ai]').innerHTML = `
        <form class="stack" data-ai-form autocomplete="off">
          <div class="target-grid" style="grid-template-columns:repeat(auto-fill,minmax(150px,1fr))">
            ${AI_PRESETS.map((p) => `<label class="target" title="${esc(p.desc)}"><input type="radio" name="provider" value="${p.id}" ${p.id === preset.id ? 'checked' : ''}/><span class="pan-dot" style="--pan-c:var(--accent)">${icon(p.id === 'magpie' ? 'monitor' : p.id === 'heyangai' ? 'cloud' : 'key', 'sm')}</span><span>${esc(p.name)}</span>${icon('check', 'tick')}</label>`).join('')}
          </div>
          <div class="muted small" data-ai-desc>${esc(preset.desc)}</div>
          <label class="field"><span>接口地址（OpenAI 兼容）</span><input class="input mono" name="baseUrl" value="${esc(baseUrl)}" placeholder="http://127.0.0.1:3425/v1" /></label>
          <div class="grid grid-2">
            <label class="field"><span>模型</span>
              ${models.length ? `<select class="select" name="model"><option value="">自动选择可用免费模型</option>${models.map((m) => { const id = typeof m === 'string' ? m : pick(m, 'id', 'name'); return `<option value="${esc(id)}" ${id === model ? 'selected' : ''}>${esc(id)}</option>`; }).join('')}</select>` : `<input class="input mono" name="model" value="${esc(model)}" placeholder="${esc(defaultModel ? `留空自动选择（默认 ${defaultModel}）` : '留空自动探测 /v1/models')}" />`}
            </label>
            <label class="field" data-key-field ${preset.id === 'magpie' ? 'hidden' : ''}><span>访问密钥 ${c.hasApiKey ? '<span class="badge plain ok">已保存</span>' : ''}</span><input class="input mono" name="apiKey" type="password" placeholder="${c.hasApiKey ? '留空保持不变' : '请输入访问密钥'}" /></label>
          </div>
          <div class="row"><button type="submit" class="btn primary">${icon('check', 'sm')}保存模型配置</button><button type="button" class="btn ghost" data-act="ai-test">${icon('zap', 'sm')}测试连通</button></div>
        </form>`;
      const form = $('[data-ai-form]');
      form.addEventListener('change', (e) => {
        if (e.target.name !== 'provider') return;
        const p = AI_PRESETS.find((x) => x.id === e.target.value);
        form.querySelector('[data-ai-desc]').textContent = p.desc;
        if (p.baseUrl) form.querySelector('[name=baseUrl]').value = p.baseUrl;
        else form.querySelector('[name=baseUrl]').value = '';
        form.querySelector('[data-key-field]').hidden = p.id === 'magpie';
      });
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const d = formData(form);
        const body = { providerPreset: d.provider, provider: d.provider, baseUrl: d.baseUrl.trim(), model: d.model || '' };
        if (d.apiKey) body.apiKey = d.apiKey;
        busy(form.querySelector('[type=submit]'), async () => {
          try {
            agentCfg = await put('/agent/config', body) || body;
            if (agentCfg && agentCfg.config) agentCfg = agentCfg.config;
            toast('模型配置已保存', body.baseUrl, 'ok');
            renderAi();
            ctx.bus.emit('agent:config', agentCfg);
          } catch (err) { toastError(err, '保存失败'); }
        });
      });
    }

    /* ---------- 偏好 ---------- */
    function renderPrefs() {
      const cf = prefs.complianceFilter;
      const cfOn = cf === undefined ? true : typeof cf === 'object' ? cf.enabled !== false : Boolean(cf);
      const opc = prefs.opc || {};
      $('[data-prefs]').innerHTML = `
        ${switchEl({ name: 'complianceFilter', title: '商用合规过滤', desc: '默认开启：拦截涉黄 / 低俗 / 明确侵权盗版词条，并统计拦截数', checked: cfOn })}
        <form class="stack" data-opc-form autocomplete="off">
          ${switchEl({ name: 'opcEnabled', title: '推送合规包到 OPC', desc: '仅在配置 OPC 地址后于资料库显示推送入口', checked: Boolean(opc.enabled) })}
          <div class="input-group">
            <input class="input mono" name="opcUrl" value="${esc(opc.endpoint || opc.baseUrl || '')}" placeholder="OPC 服务地址，例如 http://127.0.0.1:8787" />
            <button class="btn sm" type="submit">保存</button>
          </div>
        </form>`;
      $('[data-prefs]').querySelector('[name=complianceFilter]').addEventListener('change', async (e) => {
        const enabled = e.target.checked;
        try {
          const next = typeof cf === 'object' && cf ? { ...cf, enabled } : { enabled };
          await put('/preferences', { complianceFilter: next });
          prefs.complianceFilter = next;
          toast(enabled ? '合规过滤已开启' : '合规过滤已关闭', enabled ? '' : '请确保仅分发合法合规资料', enabled ? 'ok' : 'warn');
        } catch (err) { e.target.checked = !enabled; toastError(err); }
      });
      $('[data-opc-form]').addEventListener('submit', async (e) => {
        e.preventDefault();
        const d = formData(e.currentTarget);
        const next = { ...(prefs.opc || {}), enabled: Boolean(d.opcEnabled), endpoint: d.opcUrl.trim() };
        try {
          await put('/preferences', { opc: next });
          prefs.opc = next;
          state.prefs = { ...state.prefs, opc: next };
          toast('OPC 对接已保存', next.endpoint || '未填写地址', 'ok');
        } catch (err) { toastError(err); }
      });
    }

    async function renderSources() {
      try {
        const res = await get('/sources');
        const list = asList(res, 'sources');
        $('[data-sources]').innerHTML = sourceRows(list.slice(0, 4)) + (list.length > 4 ? `<div class="muted small" style="padding:10px 16px">另有 ${list.length - 4} 个源，点击「管理」查看</div>` : '');
      } catch (err) {
        $('[data-sources]').innerHTML = `<div class="muted small" style="padding:14px 16px">${esc(err.message)}</div>`;
      }
    }

    /* ---------- 账号表单 ---------- */
    function accountModal(acc) {
      const editing = Boolean(acc);
      const provs = providers().filter((p) => !(p.group === 'extended_probe' || (p.capabilities || []).includes('link_check_only')));
      const list = provs.length ? provs : PANS.filter((p) => p.kind !== 'check').map((p) => ({ id: p.api || p.id, name: p.name }));
      const AUTH_HINT = {
        quark: '粘贴夸克网盘网页版 Cookie', baidu: '粘贴百度网盘 Cookie（含 BDUSS / STOKEN）', uc: '粘贴 UC 网盘 Cookie',
        xunlei: '粘贴迅雷 refresh_token', aliyun: '粘贴阿里云盘 refresh_token', caiyun: '粘贴移动云盘 Authorization 令牌',
        google_drive: '填写 rclone remote 名称（如 gdrive:）或 OAuth 凭据 JSON',
      };
      openModal({
        title: editing ? `编辑账号 · ${acc.name}` : '添加号池账号',
        icon: 'key',
        body: `<form class="stack" data-acc-form autocomplete="off">
          <div class="grid grid-2">
            <label class="field"><span>网盘</span><select class="select" name="provider" ${editing ? 'disabled' : ''}>${list.map((p) => `<option value="${esc(p.id)}" ${editing && p.id === acc.provider ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
            <label class="field"><span>账号备注名</span><input class="input" name="name" value="${esc(acc?.name || '')}" placeholder="例如：夸克推广 01" /></label>
          </div>
          <label class="field"><span>凭据 ${editing && acc.hasCredential ? '<span class="badge plain ok">已加密保存</span>' : ''}</span><textarea class="textarea" name="credential" rows="3" placeholder="${editing ? '留空保持原凭据不变' : ''}"></textarea><span class="field-hint" data-auth-hint></span></label>
          <div class="grid grid-3">
            <label class="field"><span>角色</span><select class="select" name="role"><option value="promo" ${acc?.role !== 'backup' ? 'selected' : ''}>推广号池</option><option value="backup" ${acc?.role === 'backup' ? 'selected' : ''}>冷备通道</option></select></label>
            <label class="field"><span>层级</span><input class="input" type="number" name="tier" min="1" max="9" value="${esc(acc?.tier ?? 1)}" /></label>
            <label class="field"><span>权重</span><input class="input" type="number" name="weight" min="1" max="100" value="${esc(acc?.weight ?? 10)}" /></label>
          </div>
          <div class="grid grid-3">
            <label class="field"><span>熔断阈值（GiB）</span><input class="input" type="number" name="minFreeGiB" min="0" step="1" value="${esc(acc ? Math.round(Number(acc.minFreeBytes || 0) / 1073741824) : 5)}" /></label>
            <label class="field"><span>临时转存目录</span><input class="input mono" name="tempDir" value="${esc(acc?.tempDir || '/HeyangPan_Temp')}" /></label>
            <label class="field"><span>临时区保留（小时）</span><input class="input" type="number" name="tempTtlHours" min="1" value="${esc(acc?.tempTtlHours ?? 24)}" /></label>
          </div>
          <div class="notice">${icon('shield')}<div>凭据仅保存在本机数据目录并以 AES-256-GCM 加密，接口与日志中永远脱敏；请只使用你本人拥有或获授权的推广小号。</div></div>
        </form>`,
        foot: `<button class="btn ghost" data-close>取消</button><button class="btn primary" data-save>${icon('check', 'sm')}${editing ? '保存修改' : '添加账号'}</button>`,
        onMount: (m, close) => {
          const form = m.querySelector('[data-acc-form]');
          const sel = form.querySelector('[name=provider]');
          const hint = () => { form.querySelector('[data-auth-hint]').textContent = AUTH_HINT[sel.value] || '粘贴该网盘的登录凭据'; };
          sel.addEventListener('change', hint);
          hint();
          m.querySelector('[data-save]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
            const d = formData(form);
            const body = {
              name: d.name || undefined,
              role: d.role,
              tier: d.tier,
              weight: d.weight,
              minFreeBytes: Math.round(Number(d.minFreeGiB || 0) * 1073741824),
              tempDir: d.tempDir,
              tempTtlHours: d.tempTtlHours,
            };
            if (d.credential && d.credential.trim()) body.credential = d.credential.trim();
            try {
              if (editing) await patch(`/pool/accounts/${encodeURIComponent(acc.id)}`, body);
              else await post('/pool/accounts', { ...body, provider: sel.value });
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
      reloadPool();
      get('/deploy/profiles').then((r) => { profiles = asList(r, 'profiles'); renderDeploy(); }).catch(() => renderDeploy());
      get('/agent/config').then((r) => { agentCfg = (r && r.config) || r; renderAi(); }).catch(() => renderAi());
      get('/preferences').then((p) => { prefs = (p && (p.preferences || p)) || {}; state.prefs = prefs; renderPrefs(); }).catch(() => renderPrefs());
      renderSources();
    }

    /* ---------- 事件 ---------- */
    const findAcc = (id) => accounts().find((a) => String(a.id) === String(id));
    const off = delegate(el, {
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
        ctx.pulse({ kind: 'probe', strength: 3 });
        let ok = 0;
        await Promise.all(list.map(async (a) => {
          try { const r = await post(`/pool/accounts/${encodeURIComponent(a.id)}/probe`, {}, { timeout: 60000 }); if (!r || r.ok !== false) ok++; } catch { /* 单个失败不影响 */ }
        }));
        toast('一键探活完成', `${ok}/${list.length} 个账号正常`, ok === list.length ? 'ok' : 'warn');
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
      deploy: (b) => { mem.deploy = b.dataset.id; renderDeploy(); },
      'copy-cmd': async () => { const ok = await copyText($('[data-cmd]').textContent); toast(ok ? '命令已复制' : '复制失败', '', ok ? 'ok' : 'warn', 1800); },
      sources: () => openSourcesModal({ onChange: renderSources }),
      'ai-test': (b) => busy(b, async () => {
        try {
          const r = await get('/agent/probe', undefined, { timeout: 20000, allowFail: true });
          const okv = r && r.ok !== false;
          agentCfg = { ...(agentCfg || {}), connected: okv, availableModels: asList(r, 'models', 'availableModels').length ? asList(r, 'models', 'availableModels') : (agentCfg && agentCfg.availableModels) };
          toast(okv ? '模型连通正常' : '模型未连通', pick(r, 'model', 'activeModel', 'resolvedModel', 'message') || '', okv ? 'ok' : 'warn');
          renderAi();
          ctx.bus.emit('agent:config', agentCfg);
        } catch (err) { toastError(err, '连通测试失败'); }
      }),
      'demo-seed': (b) => busy(b, async () => {
        try {
          const r = await post('/demo/seed', {});
          toast('演示数据已加载', pick(r, 'message') || '资料库与号池已注入带「演示」标签的样例', 'ok');
          reloadPool();
          ctx.bus.emit('data:refresh');
        } catch (err) { toastError(err, '加载演示数据失败'); }
      }),
      'demo-clear': async (b) => {
        if (!(await confirmDialog({ title: '清空演示数据', message: '仅删除带演示标签的样例，不会影响真实资料与账号。', okText: '清空', danger: true }))) return;
        busy(b, async () => {
          try { await post('/demo/clear', {}); toast('演示数据已清空', '', 'ok'); reloadPool(); ctx.bus.emit('data:refresh'); } catch (err) { toastError(err); }
        });
      },
    });
    el.addEventListener('change', async (e) => {
      const t = e.target;
      if (t.matches('[data-toggle-acc]')) {
        try { await patch(`/pool/accounts/${encodeURIComponent(t.dataset.toggleAcc)}`, { enabled: t.checked }); reloadPool(); } catch (err) { t.checked = !t.checked; toastError(err); }
      }
    });

    if (overview) { renderTotals(); renderMatrix(); renderAccounts(); }
    renderDeploy();
    renderAi();
    renderPrefs();
    loadAll();

    return {
      unmount() { off(); },
      refresh: loadAll,
      onEvent(type) { if (type === 'pool.quota') reloadPool(); },
    };
  },
};
