/**
 * 禾杨云盘工坊 · 外部站点 / Webhook 通用推送中心（开源多目标协议）
 * 对接后端接口：
 *   - GET /api/push-targets
 *   - POST /api/push-targets
 *   - PUT /api/push-targets/:id
 *   - DELETE /api/push-targets/:id
 *   - POST /api/push-targets/:id/test
 *   - POST /api/library/:id/push
 *   - POST /api/library/batch-push
 * 原则：默认洁净空状态、零硬编码私密域名或凭据；凭据统一交后端 AES-256-GCM 加密，界面永不明文回显；仅允许 http:// / https://；私密隔离舱数据永久禁止推送。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { get, post, put, del, asList } from './api.js';
import { state, bus } from './store.js';
import { icon } from './icons.js';
import { esc, openModal, toast, toastError, busy, badge, switchEl, confirmDialog, formData, checkbox } from './ui.js';
import { pick, fmtRel } from './domain.js';

export const PUSH_PRESETS = [
  {
    id: 'custom_webhook',
    name: '自定义 Webhook JSON',
    short: '自定义 Webhook',
    icon: 'globe',
    cls: 'accent',
    placeholder: 'https://your-site.example.com/api/webhook/resources',
    desc: '发送标准 JSON（heyang.library.push），适配任意自建站、WordPress、CMS、n8n、Zapier 或 Cloudflare Worker。',
    sampleTemplate: `{
  "event": "heyang.library.push",
  "title": "{{title}}",
  "category": "{{category}}",
  "url": "{{first_url}}",
  "passcode": "{{passcode}}",
  "links": {{links_json}}
}`,
  },
  {
    id: 'heyang_opc',
    name: '禾杨 OPC 总控台协议',
    short: '禾杨 OPC',
    icon: 'rocket',
    cls: 'ok',
    placeholder: 'http://127.0.0.1:8787/api/handoff',
    desc: '按 Archive Handoff Manifest v1 规范推送至禾杨 OPC 总控台或兼容接收端，100% 向下兼容既有配置。',
    sampleTemplate: '',
  },
  {
    id: 'pan_relay_private',
    name: '自建 Pan-Relay 私有库',
    short: 'Pan-Relay 私有库',
    icon: 'database',
    cls: 'accent',
    placeholder: 'https://pan.example.com/api/items/ingest',
    desc: '通用自建网盘索引 / 私有收益库入库格式，自动携带标题、别名、标签与全部可用网盘分享链。',
    sampleTemplate: '',
  },
  {
    id: 'feishu_bitable',
    name: '飞书多维表',
    short: '飞书多维表',
    icon: 'layers',
    cls: 'warn',
    placeholder: 'https://www.feishu.cn/flow/api/trigger-webhook/xxxxxxxx',
    desc: '对接飞书多维表格自动化 Webhook，一条资料自动落表记录标题、品类与各网盘链接。',
    sampleTemplate: `{
  "title": "{{title}}",
  "category": "{{category}}",
  "first_url": "{{first_url}}",
  "passcode": "{{passcode}}",
  "links": {{links_json}}
}`,
  },
  {
    id: 'dingtalk_aitable',
    name: '钉钉 AI 表格',
    short: '钉钉 AI 表格',
    icon: 'grid',
    cls: 'warn',
    placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=xxxxxxxx',
    desc: '对接钉钉 AI 表格 / 开放连接器 Webhook，将资料库最新多盘链接与冷备状态同步入表。',
    sampleTemplate: `{
  "title": "{{title}}",
  "category": "{{category}}",
  "first_url": "{{first_url}}",
  "passcode": "{{passcode}}",
  "links": {{links_json}}
}`,
  },
];

const TEMPLATE_VARS = [
  { token: '{{title}}', label: '资料标题' },
  { token: '{{category}}', label: '品类' },
  { token: '{{links_json}}', label: '多盘链接 JSON' },
  { token: '{{first_url}}', label: '主链地址' },
  { token: '{{passcode}}', label: '提取码' },
];

export function presetMeta(id) {
  return PUSH_PRESETS.find((p) => p.id === id) || PUSH_PRESETS[0];
}

function authLabel(t) {
  if (t.authType === 'bearer') return t.hasToken ? 'Bearer Token（已加密）' : 'Bearer Token';
  if (t.authType === 'header') return `${t.authHeaderName || '自定义请求头'}${t.hasToken ? '（已加密）' : ''}`;
  return '无鉴权';
}

function isSafeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normPushTarget(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const presetRaw = String(pick(raw, 'preset', 'type', 'protocol') || 'custom_webhook');
  const preset = PUSH_PRESETS.some((p) => p.id === presetRaw) ? presetRaw : 'custom_webhook';
  const methodRaw = String(pick(raw, 'method', 'httpMethod') || 'POST').toUpperCase();
  const method = methodRaw === 'PUT' ? 'PUT' : 'POST';
  const authRaw = String(pick(raw, 'authType', 'auth_type') || 'none').toLowerCase();
  const authType = ['none', 'bearer', 'header'].includes(authRaw) ? authRaw : 'none';
  let customHeaders = raw.customHeaders;
  if (typeof customHeaders === 'string') {
    try { customHeaders = JSON.parse(customHeaders); } catch { customHeaders = {}; }
  }
  if (!customHeaders || typeof customHeaders !== 'object' || Array.isArray(customHeaders)) customHeaders = {};
  return {
    id: String(pick(raw, 'id') || ''),
    name: String(pick(raw, 'name', 'title', 'label') || presetMeta(preset).short),
    preset,
    endpoint: String(pick(raw, 'endpoint', 'url', 'webhookUrl') || ''),
    method,
    authType,
    authHeaderName: String(pick(raw, 'authHeaderName', 'headerName') || ''),
    hasToken: Boolean(raw.hasToken ?? raw.tokenConfigured ?? raw.hasSecret ?? (raw.maskedToken && raw.maskedToken !== '')),
    tokenHint: String(pick(raw, 'tokenHint', 'maskedToken') || ''),
    customHeaders,
    bodyTemplate: typeof raw.bodyTemplate === 'string' ? raw.bodyTemplate : '',
    isDefault: Boolean(raw.isDefault ?? raw.default),
    enabled: raw.enabled !== false,
    lastTestAt: pick(raw, 'lastTestAt', 'testedAt') || '',
    lastTestOk: raw.lastTestOk !== undefined ? Boolean(raw.lastTestOk) : (raw.lastTestStatus === 'ok' ? true : raw.lastTestStatus === 'error' ? false : null),
    lastTestMessage: String(pick(raw, 'lastTestMessage', 'lastTestError') || ''),
    lastPushAt: pick(raw, 'lastPushAt') || '',
    isLegacyOpc: Boolean(raw.isLegacyOpc ?? raw.legacyOpc),
  };
}

function legacyFallbackTargets() {
  const opc = state.prefs && state.prefs.opc;
  const ep = opc && (opc.endpoint || opc.baseUrl);
  if (opc && opc.enabled && ep) {
    return [normPushTarget({
      id: 'legacy-opc',
      name: '禾杨 OPC 总控台（旧版配置映射）',
      preset: 'heyang_opc',
      endpoint: ep,
      method: 'POST',
      authType: 'none',
      isDefault: true,
      enabled: true,
      isLegacyOpc: true,
    })];
  }
  return [];
}

export async function fetchPushTargets() {
  try {
    const res = await get('/push-targets', undefined, { timeout: 10000 });
    const list = asList(res, 'targets', 'pushTargets', 'items').map(normPushTarget).filter(Boolean);
    state.pushTargets = list;
    bus.emit('pushTargets', list);
    return list;
  } catch (err) {
    if (err && err.status === 404) {
      const fb = legacyFallbackTargets();
      state.pushTargets = fb;
      return fb;
    }
    if (!Array.isArray(state.pushTargets)) state.pushTargets = [];
    return state.pushTargets;
  }
}

/* =====================================================================
   添加 / 编辑推送目标高定弹窗
   ===================================================================== */
export function openPushTargetModal({ target = null, initialPreset = '', onSaved } = {}) {
  const editing = Boolean(target && target.id && !target.isLegacyOpc);
  const initPreset = editing ? target.preset : (PUSH_PRESETS.some((p) => p.id === initialPreset) ? initialPreset : 'custom_webhook');
  const curPreset = presetMeta(initPreset);
  const initAuth = editing ? target.authType : 'none';
  const initHeadersStr = editing && target.customHeaders && Object.keys(target.customHeaders).length
    ? JSON.stringify(target.customHeaders, null, 2)
    : '';
  const hasAdvanced = Boolean(initHeadersStr || (editing && target.bodyTemplate));

  openModal({
    title: editing ? `编辑推送目标 · ${target.name}` : '添加外部站点 / Webhook 推送目标',
    icon: 'send',
    wide: true,
    body: `
      <form class="stack" data-pt-form autocomplete="off">
        <div class="field">
          <span>选择协议预设</span>
          <div class="push-preset-grid" data-pt-presets>
            ${PUSH_PRESETS.map((p) => `
              <label class="push-preset-opt">
                <input type="radio" name="preset" value="${esc(p.id)}" ${p.id === initPreset ? 'checked' : ''} />
                <span class="push-preset-ico">${icon(p.icon, 'sm')}</span>
                <span class="push-preset-txt">
                  <b>${esc(p.short)}</b>
                </span>
                ${icon('check', 'tick')}
              </label>`).join('')}
          </div>
          <div class="notice mt-s" data-pt-preset-desc>${icon('info')}<div>${esc(curPreset.desc)}</div></div>
        </div>

        <div class="grid grid-2">
          <label class="field">
            <span>目标名称</span>
            <input class="input" name="name" required value="${esc(editing ? target.name : '')}" placeholder="例如：我的自建站 / 飞书资源库 / 禾杨 OPC" />
          </label>
          <label class="field">
            <span>请求方法</span>
            <select class="select" name="method">
              <option value="POST" ${!editing || target.method === 'POST' ? 'selected' : ''}>POST（推荐）</option>
              <option value="PUT" ${editing && target.method === 'PUT' ? 'selected' : ''}>PUT</option>
            </select>
          </label>
        </div>

        <label class="field">
          <span>接收地址（仅允许 http:// 或 https://）</span>
          <input class="input mono" name="endpoint" required value="${esc(editing ? target.endpoint : '')}" placeholder="${esc(curPreset.placeholder)}" />
        </label>

        <div class="push-auth-box">
          <div class="row between" style="gap:8px;flex-wrap:wrap">
            <span class="small" style="font-weight:700;color:var(--text-2)">鉴权方式</span>
            <div class="seg" data-pt-auth-seg>
              <button type="button" data-auth="none" aria-pressed="${initAuth === 'none'}">无鉴权</button>
              <button type="button" data-auth="bearer" aria-pressed="${initAuth === 'bearer'}">Bearer Token</button>
              <button type="button" data-auth="header" aria-pressed="${initAuth === 'header'}">自定义请求头</button>
            </div>
            <input type="hidden" name="authType" value="${esc(initAuth)}" />
          </div>
          <div class="grid grid-2 mt-s" data-pt-auth-fields ${initAuth === 'none' ? 'hidden' : ''}>
            <label class="field" data-pt-header-name-wrap ${initAuth === 'header' ? '' : 'hidden'}>
              <span>请求头名称</span>
              <input class="input mono" name="authHeaderName" value="${esc(editing ? target.authHeaderName : 'X-API-Key')}" placeholder="例如：X-API-Key / X-Webhook-Secret" />
            </label>
            <label class="field" style="${initAuth === 'bearer' ? 'grid-column:1 / -1' : ''}" data-pt-token-wrap>
              <span>鉴权凭据 / Token ${editing && target.hasToken ? '<span class="badge plain ok">已 AES-256-GCM 加密保存</span>' : ''}</span>
              <input class="input mono" name="token" type="password" placeholder="${editing && target.hasToken ? '留空保持已保存的加密凭据不变' : '输入访问令牌或密钥（落盘自动加密）'}" />
            </label>
          </div>
        </div>

        <div class="grid grid-2">
          ${switchEl({ name: 'isDefault', title: '设为默认目标', desc: '单目标一键直推或批量推送时自动优先选中', checked: editing ? target.isDefault : !(state.pushTargets && state.pushTargets.length) })}
          ${switchEl({ name: 'enabled', title: '启用此推送目标', desc: '停用后在资料库推送列表中隐藏', checked: editing ? target.enabled : true })}
        </div>

        <details class="push-adv-details" ${hasAdvanced ? 'open' : ''}>
          <summary>${icon('sliders', 'sm')}高级选项：自定义请求头与 JSON 载荷模板（可选）</summary>
          <div class="stack mt-s" style="gap:10px">
            <label class="field">
              <span>附加请求头（标准 JSON 对象，可选）</span>
              <textarea class="textarea mono small" name="customHeaders" rows="3" placeholder='{"X-Source": "heyang-pan-workbench"}'>${esc(initHeadersStr)}</textarea>
            </label>
            <div class="field">
              <div class="row between" style="gap:8px;flex-wrap:wrap">
                <span>自定义 JSON 载荷模板（留空则按协议预设自动构造标准载荷）</span>
                <button type="button" class="btn xs ghost" data-pt-fill-tpl>${icon('wand', 'sm')}填入标准示例</button>
              </div>
              <div class="push-var-chips" data-pt-vars>
                ${TEMPLATE_VARS.map((v) => `<button type="button" class="chip" data-insert-var="${esc(v.token)}" title="点击插入 ${esc(v.label)}"><code class="mono">${esc(v.token)}</code><span>${esc(v.label)}</span></button>`).join('')}
              </div>
              <textarea class="textarea mono small" name="bodyTemplate" rows="6" placeholder='留空使用协议预设默认 JSON；支持 {{title}} / {{category}} / {{links_json}} / {{first_url}} / {{passcode}}'>${esc(editing ? target.bodyTemplate : '')}</textarea>
            </div>
          </div>
        </details>

        <div class="tiny muted">${icon('shield', 'sm')} 安全铁律：私密隔离舱数据永久禁止推送；后端严格校验协议与防 SSRF 规则，凭据经 AES-256-GCM 加密后永不明文返回。</div>
      </form>`,
    foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-pt-save>${icon('check', 'sm')}${editing ? '保存修改' : '创建推送目标'}</button>`,
    onMount: (m, close) => {
      const form = m.querySelector('[data-pt-form]');
      const descEl = m.querySelector('[data-pt-preset-desc] > div');
      const endpointEl = form.querySelector('[name="endpoint"]');
      const authTypeEl = form.querySelector('[name="authType"]');
      const authFieldsEl = m.querySelector('[data-pt-auth-fields]');
      const headerWrapEl = m.querySelector('[data-pt-header-name-wrap]');
      const tokenWrapEl = m.querySelector('[data-pt-token-wrap]');
      const tplEl = form.querySelector('[name="bodyTemplate"]');

      // 切换预设更新说明与 placeholder
      form.addEventListener('change', (e) => {
        if (e.target.name === 'preset') {
          const meta = presetMeta(e.target.value);
          if (descEl) descEl.textContent = meta.desc;
          if (endpointEl && !endpointEl.value) endpointEl.placeholder = meta.placeholder;
        }
      });

      // 鉴权方式分段切换
      m.querySelector('[data-pt-auth-seg]').addEventListener('click', (e) => {
        const b = e.target.closest('[data-auth]');
        if (!b) return;
        const val = b.dataset.auth;
        authTypeEl.value = val;
        m.querySelectorAll('[data-pt-auth-seg] [data-auth]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        authFieldsEl.hidden = val === 'none';
        headerWrapEl.hidden = val !== 'header';
        tokenWrapEl.style.gridColumn = val === 'bearer' ? '1 / -1' : '';
      });

      // 模板变量一键插入
      m.querySelector('[data-pt-vars]').addEventListener('click', (e) => {
        const chip = e.target.closest('[data-insert-var]');
        if (!chip || !tplEl) return;
        const tok = chip.dataset.insertVar;
        const start = tplEl.selectionStart ?? tplEl.value.length;
        const end = tplEl.selectionEnd ?? tplEl.value.length;
        tplEl.value = tplEl.value.slice(0, start) + tok + tplEl.value.slice(end);
        tplEl.focus();
        tplEl.setSelectionRange(start + tok.length, start + tok.length);
      });

      // 填入标准示例模板
      m.querySelector('[data-pt-fill-tpl]').addEventListener('click', () => {
        const cur = presetMeta(formData(form).preset);
        tplEl.value = cur.sampleTemplate || PUSH_PRESETS[0].sampleTemplate;
        tplEl.focus();
      });

      // 保存提交
      m.querySelector('[data-pt-save]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
        const d = formData(form);
        const name = (d.name || '').trim();
        const endpoint = (d.endpoint || '').trim();
        if (!name) { toast('请填写目标名称', '', 'warn'); return; }
        if (!isSafeHttpUrl(endpoint)) {
          toast('接收地址格式无效', '仅允许合法的 http:// 或 https:// 地址', 'warn');
          return;
        }
        let customHeaders = {};
        const hdrRaw = (d.customHeaders || '').trim();
        if (hdrRaw) {
          try {
            const parsed = JSON.parse(hdrRaw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('必须为 JSON 对象');
            customHeaders = parsed;
          } catch (err) {
            toast('附加请求头 JSON 格式有误', err.message, 'warn');
            return;
          }
        }
        const authType = d.authType || 'none';
        const authHeaderName = authType === 'header' ? (d.authHeaderName || '').trim() : '';
        if (authType === 'header' && !authHeaderName) {
          toast('请填写自定义请求头名称', '例如 X-API-Key 或 X-Webhook-Token', 'warn');
          return;
        }
        const payload = {
          name,
          preset: d.preset || 'custom_webhook',
          endpoint,
          method: d.method === 'PUT' ? 'PUT' : 'POST',
          authType,
          authHeaderName: authHeaderName || undefined,
          customHeaders,
          bodyTemplate: (d.bodyTemplate || '').trim(),
          isDefault: Boolean(d.isDefault),
          enabled: Boolean(d.enabled),
        };
        if (d.token && d.token.trim()) payload.token = d.token.trim();

        try {
          if (editing) {
            await put(`/push-targets/${encodeURIComponent(target.id)}`, payload);
            toast('推送目标已更新', name, 'ok');
          } else {
            await post('/push-targets', payload);
            toast('推送目标已创建', name, 'ok');
          }
          close();
          await fetchPushTargets();
          onSaved && onSaved();
        } catch (err) {
          toastError(err, editing ? '保存失败' : '创建失败');
        }
      }));
    },
  });
}

/* =====================================================================
   Tab 4 独立高定面板：外部站点 / Webhook 通用推送中心
   ===================================================================== */
export function mountPushTargetsSection(el, ctx) {
  let targets = Array.isArray(state.pushTargets) ? state.pushTargets : [];
  let loaded = false;
  const testResults = new Map();

  const render = () => {
    const enabledCnt = targets.filter((t) => t.enabled).length;
    const defTarget = targets.find((t) => t.isDefault && t.enabled) || targets.find((t) => t.isDefault);
    const subText = targets.length
      ? `${enabledCnt}/${targets.length} 个目标启用${defTarget ? ` · 默认：${defTarget.name}` : ''}`
      : '默认洁净空状态 · 零硬编码私密地址 · 开源用户按需配置';

    el.innerHTML = `
      <div class="panel" id="push-targets-section">
        <div class="panel-head">
          <h3>${icon('send')}外部站点 / Webhook 通用推送中心</h3>
          <span class="panel-sub">${esc(subText)}</span>
          <div class="panel-actions">
            <button type="button" class="btn xs ghost" data-pt="reload">${icon('refresh', 'sm')}刷新</button>
            <button type="button" class="btn xs primary" data-pt="add">${icon('plus', 'sm')}添加推送目标</button>
          </div>
        </div>
        <div class="panel-body">
          ${!targets.length ? `
            <div class="push-empty-box">
              <div class="push-empty-head">
                <div class="push-empty-ico">${icon('send')}</div>
                <div>
                  <div class="push-empty-title">把资料库一键推送到你的外部站点或工作流</div>
                  <div class="muted small mt-s">开源通用架构，零硬编码任何私密域名或 Token。支持同时配置多个目标，在「多盘资料库」一键直推或按需勾选目标批量推送；私密隔离舱数据永久禁止外发。</div>
                </div>
              </div>
              <div class="push-preset-pills mt">
                ${PUSH_PRESETS.map((p) => `
                  <button type="button" class="push-preset-pill" data-pt="add-preset" data-preset="${esc(p.id)}" title="${esc(p.desc)}">
                    ${icon(p.icon, 'sm')}<span>${esc(p.name)}</span>${icon('plus', 'sm')}
                  </button>`).join('')}
              </div>
            </div>
          ` : `
            <div class="push-target-list">
              ${targets.map((t) => {
                const pm = presetMeta(t.preset);
                const tr = testResults.get(t.id);
                const hdrCount = t.customHeaders ? Object.keys(t.customHeaders).length : 0;
                const statusBadge = tr
                  ? badge(tr.ok ? `连通正常${tr.statusCode ? ` · HTTP ${tr.statusCode}` : ''}${tr.latencyMs !== undefined ? ` · ${tr.latencyMs}ms` : ''}` : `测试失败${tr.statusCode ? ` · HTTP ${tr.statusCode}` : ''}`, tr.ok ? 'ok' : 'danger')
                  : t.lastTestAt
                    ? badge(t.lastTestOk === false ? '上次测试失败' : '上次连通正常', t.lastTestOk === false ? 'warn' : 'ok plain')
                    : '';
                return `
                  <article class="push-target-card ${t.enabled ? '' : 'off'} ${t.isDefault ? 'is-default' : ''}" data-pt-id="${esc(t.id)}">
                    <div class="push-target-top">
                      <div class="push-target-ico">${icon(pm.icon, 'sm')}</div>
                      <div class="push-target-info">
                        <div class="row" style="gap:6px;flex-wrap:wrap">
                          <span class="push-target-name">${esc(t.name)}</span>
                          ${badge(pm.short, `${pm.cls} plain`)}
                          ${t.isDefault ? badge('默认目标', 'ok') : ''}
                          ${!t.enabled ? badge('已停用', 'muted') : ''}
                          ${statusBadge}
                        </div>
                        <div class="push-target-url mono small ellipsis" title="${esc(t.endpoint)}">
                          <span class="badge plain muted" style="margin-right:4px">${esc(t.method)}</span>${esc(t.endpoint)}
                        </div>
                        <div class="row-meta mt-s" style="gap:10px;flex-wrap:wrap">
                          <span>${icon('key', 'sm')} ${esc(authLabel(t))}</span>
                          ${t.bodyTemplate ? `<span>${icon('doc', 'sm')} 自定义 JSON 模板</span>` : `<span>${icon('layers', 'sm')} 预设标准载荷</span>`}
                          ${hdrCount ? `<span>${icon('sliders', 'sm')} 附加头 ${hdrCount} 项</span>` : ''}
                          ${t.lastPushAt ? `<span>最近推送 ${esc(fmtRel(t.lastPushAt))}</span>` : ''}
                        </div>
                        ${tr && tr.message ? `<div class="tiny mt-s" style="color:${tr.ok ? 'var(--ok)' : 'var(--danger)'}">${esc(tr.message)}</div>` : ''}
                      </div>
                      <div class="push-target-ops">
                        <button type="button" class="btn xs" data-pt="test" data-id="${esc(t.id)}">${icon('zap', 'sm')}测试连通</button>
                        ${!t.isDefault && !t.isLegacyOpc ? `<button type="button" class="btn xs ghost" data-pt="set-default" data-id="${esc(t.id)}">设为默认</button>` : ''}
                        ${!t.isLegacyOpc ? `<label class="switch inline" title="启用 / 停用" style="margin:0 2px"><input type="checkbox" data-pt-toggle="${esc(t.id)}" ${t.enabled ? 'checked' : ''}/><span class="track"></span></label>` : ''}
                        ${!t.isLegacyOpc ? `<button type="button" class="icon-btn sm bare" data-pt="edit" data-id="${esc(t.id)}" title="编辑目标" aria-label="编辑目标">${icon('sliders', 'sm')}</button>` : ''}
                        ${!t.isLegacyOpc ? `<button type="button" class="icon-btn sm bare" data-pt="delete" data-id="${esc(t.id)}" title="删除目标" aria-label="删除目标">${icon('trash', 'sm')}</button>` : ''}
                      </div>
                    </div>
                  </article>`;
              }).join('')}
            </div>
          `}
        </div>
      </div>`;
  };

  const reload = async () => {
    targets = await fetchPushTargets();
    loaded = true;
    render();
  };

  el.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pt]');
    if (!btn) return;
    const act = btn.dataset.pt;
    const id = btn.dataset.id;
    const found = targets.find((t) => t.id === id);

    if (act === 'reload') {
      busy(btn, reload);
    } else if (act === 'add') {
      openPushTargetModal({ onSaved: reload });
    } else if (act === 'add-preset') {
      openPushTargetModal({ initialPreset: btn.dataset.preset, onSaved: reload });
    } else if (act === 'edit' && found) {
      openPushTargetModal({ target: found, onSaved: reload });
    } else if (act === 'set-default' && found) {
      busy(btn, async () => {
        try {
          await put(`/push-targets/${encodeURIComponent(found.id)}`, { isDefault: true, enabled: true });
          toast('已设为默认推送目标', found.name, 'ok');
          await reload();
        } catch (err) { toastError(err, '设置失败'); }
      });
    } else if (act === 'test' && found) {
      busy(btn, async () => {
        try {
          const r = await post(`/push-targets/${encodeURIComponent(found.id)}/test`, {}, { timeout: 25000, allowFail: true });
          const ok = Boolean(r && r.ok !== false && !r.error);
          const statusCode = pick(r, 'status', 'statusCode', 'httpStatus');
          const latencyMs = pick(r, 'latencyMs', 'durationMs', 'elapsedMs');
          const msg = String(pick(r, 'message', 'summary', 'error', 'responsePreview') || (ok ? '目标端点响应正常' : '端点返回异常'));
          testResults.set(found.id, { ok, statusCode, latencyMs, message: msg.slice(0, 180) });
          toast(ok ? `连通正常 · ${found.name}` : `连通失败 · ${found.name}`, msg.slice(0, 140), ok ? 'ok' : 'error');
          render();
        } catch (err) {
          testResults.set(found.id, { ok: false, message: err.message });
          toastError(err, `连通测试失败 · ${found.name}`);
          render();
        }
      });
    } else if (act === 'delete' && found) {
      confirmDialog({
        title: '删除推送目标',
        message: `确定删除外部推送目标「${found.name}」吗？加密凭据也会一并清除。`,
        okText: '删除',
        danger: true,
      }).then(async (ok) => {
        if (!ok) return;
        try {
          await del(`/push-targets/${encodeURIComponent(found.id)}`);
          testResults.delete(found.id);
          toast('已删除推送目标', found.name, 'ok');
          await reload();
        } catch (err) { toastError(err, '删除失败'); }
      });
    }
  });

  el.addEventListener('change', async (e) => {
    const t = e.target;
    if (!t.matches('[data-pt-toggle]')) return;
    const id = t.dataset.ptToggle;
    const found = targets.find((x) => x.id === id);
    if (!found) return;
    try {
      await put(`/push-targets/${encodeURIComponent(id)}`, { enabled: t.checked });
      toast(t.checked ? '推送目标已启用' : '推送目标已停用', found.name, 'ok', 1600);
      await reload();
    } catch (err) {
      t.checked = !t.checked;
      toastError(err, '状态切换失败');
    }
  });

  render();
  if (!loaded) reload();
  return { reload };
}

/* =====================================================================
   Tab 3 资料库：统一外部站点推送编排器（0 目标引导 / 1 目标直推 / 多目标弹窗）
   ===================================================================== */
function summarizePushReply(res, fallbackTargets) {
  const deliveries = asList(res, 'deliveries', 'results', 'outcomes', 'items');
  if (deliveries.length) {
    const okCnt = deliveries.filter((d) => d && d.ok !== false && d.pushed !== false && !d.error).length;
    const failList = deliveries.filter((d) => !d || d.ok === false || d.pushed === false || d.error);
    return {
      ok: okCnt > 0 && failList.length === 0,
      partial: okCnt > 0 && failList.length > 0,
      okCount: okCnt,
      total: deliveries.length,
      firstError: failList[0] ? String(pick(failList[0], 'error', 'message', 'reason') || '目标返回异常') : '',
      deliveries,
    };
  }
  const ok = Boolean(res && res.ok !== false && res.pushed !== false && !res.error);
  return {
    ok,
    partial: false,
    okCount: ok ? Math.max(1, fallbackTargets.length) : 0,
    total: Math.max(1, fallbackTargets.length),
    firstError: ok ? '' : String(pick(res, 'error', 'message', 'reason') || '推送未成功'),
    deliveries: [],
  };
}

async function executePushToTargets(items, selectedTargets, ctx, onDone) {
  const ids = items.map((it) => it.id);
  const targetIds = selectedTargets.map((t) => t.id);
  const singleTargetId = targetIds.length === 1 ? targetIds[0] : undefined;
  const targetNames = selectedTargets.map((t) => t.name).join('、');

  ctx.pulse && ctx.pulse({ kind: 'share', stage: 4, strength: 2 });

  // 单条资料
  if (items.length === 1) {
    const it = items[0];
    try {
      const r = await post(`/library/${encodeURIComponent(it.id)}/push`, {
        targetId: singleTargetId,
        targetIds,
      }, { timeout: 45000, allowFail: true });
      const sum = summarizePushReply(r, selectedTargets);
      if (sum.ok) {
        toast('已推送外部站点', `${it.title} → ${targetNames}`, 'ok');
      } else if (sum.partial) {
        toast('部分目标推送成功', `${sum.okCount}/${sum.total} 成功；失败原因：${sum.firstError}`, 'warn', 5600);
      } else {
        toast('推送未成功', sum.firstError || '请检查目标地址与鉴权设置', 'error', 5600);
      }
      onDone && onDone();
      return;
    } catch (err) {
      // 仅当新路由尚未上线返回 404 且目标是 legacy OPC 时兼容回退
      if (err && err.status === 404 && selectedTargets.some((t) => t.isLegacyOpc || t.preset === 'heyang_opc')) {
        const r = await post(`/library/${encodeURIComponent(it.id)}/handoff-opc`, { push: true }, { allowFail: true });
        toast(r && r.pushed ? '已推送外部站点' : '推送提示', (r && (r.message || r.reason)) || targetNames, r && r.pushed ? 'ok' : 'warn');
        onDone && onDone();
        return;
      }
      toastError(err, `推送失败 · ${it.title}`);
      return;
    }
  }

  // 批量资料
  try {
    const r = await post('/library/batch-push', {
      ids,
      itemIds: ids,
      targetId: singleTargetId,
      targetIds,
    }, { timeout: 120000, allowFail: true });
    const okCount = Number(pick(r, 'succeeded', 'okCount', 'pushedCount') ?? 0);
    const failCount = Number(pick(r, 'failed', 'failCount') ?? 0);
    const sum = summarizePushReply(r, selectedTargets);
    if (okCount > 0 || failCount > 0) {
      const cls = failCount === 0 ? 'ok' : okCount > 0 ? 'warn' : 'error';
      toast(
        failCount === 0 ? '批量推送完成' : okCount > 0 ? '批量推送部分成功' : '批量推送失败',
        `${okCount} 份成功${failCount ? `，${failCount} 份失败` : ''} → ${targetNames}`,
        cls,
        5200,
      );
    } else if (sum.ok) {
      toast('批量推送完成', `${items.length} 份资料 → ${targetNames}`, 'ok');
    } else if (sum.partial) {
      toast('批量推送部分成功', `${sum.okCount}/${sum.total} 成功；${sum.firstError}`, 'warn', 5600);
    } else {
      toast('批量推送未成功', sum.firstError || '请检查推送目标状态', 'error', 5600);
    }
    onDone && onDone();
  } catch (err) {
    if (err && err.status === 404) {
      let ok = 0;
      let fail = 0;
      for (const it of items) {
        try {
          const r = await post(`/library/${encodeURIComponent(it.id)}/push`, { targetId: singleTargetId, targetIds }, { timeout: 45000, allowFail: true });
          const s = summarizePushReply(r, selectedTargets);
          if (s.ok || s.partial) ok++; else fail++;
        } catch { fail++; }
      }
      toast(fail === 0 ? '批量推送完成' : '批量推送部分完成', `成功 ${ok} 份${fail ? `，失败 ${fail} 份` : ''} → ${targetNames}`, fail === 0 ? 'ok' : 'warn');
      onDone && onDone();
      return;
    }
    toastError(err, '批量推送失败');
  }
}

export async function triggerExternalPush(items, ctx, triggerBtn, onDone) {
  if (!items || !items.length) {
    toast('请先选择至少 1 份资料', '', 'warn');
    return;
  }

  const goCenter = () => ctx.navigate('settings', {
    drawer: 'push',
    toastTitle: '外部站点推送中心',
    toastMsg: '可配置自定义 Webhook、禾杨 OPC、Pan-Relay、飞书多维表或钉钉 AI 表格',
  });

  const run = async () => {
    const all = await fetchPushTargets();
    const enabled = all.filter((t) => t.enabled);

    // 情况 1：尚未配置任何启用目标 → 引导一键前往 Tab 4 推送中心
    if (!enabled.length) {
      openModal({
        title: '尚未配置外部推送目标',
        icon: 'send',
        body: `
          <div class="notice">${icon('info')}<div>当前还没有已启用的外部站点 / Webhook 推送目标。配置一次后，即可在资料库一键推送到你的自建站、CMS、禾杨 OPC 总控台、飞书多维表或钉钉 AI 表格。</div></div>
          <div class="push-preset-pills mt" style="pointer-events:none;opacity:.92">
            ${PUSH_PRESETS.map((p) => `<span class="badge plain ${p.cls}">${icon(p.icon, 'sm')} ${esc(p.short)}</span>`).join('')}
          </div>`,
        foot: `<button type="button" class="btn ghost" data-close>稍后再说</button><button type="button" class="btn primary" data-go-pt>${icon('sliders', 'sm')}前往推送中心配置</button>`,
        onMount: (m, close) => {
          m.querySelector('[data-go-pt]').addEventListener('click', () => {
            close();
            goCenter();
          });
        },
      });
      return;
    }

    // 情况 2：仅 1 个启用目标 → 一键直推
    if (enabled.length === 1) {
      await executePushToTargets(items, enabled, ctx, onDone);
      return;
    }

    // 情况 3：多个启用目标 → 弹出精致多目标选择弹窗
    const defaultIds = new Set(enabled.filter((t) => t.isDefault).map((t) => t.id));
    if (!defaultIds.size) defaultIds.add(enabled[0].id);
    const chosen = new Set(defaultIds);

    openModal({
      title: items.length === 1 ? `推送外部站点 · ${items[0].title}` : `批量推送外部站点 · 已选 ${items.length} 份资料`,
      icon: 'send',
      body: `
        <div class="muted small">勾选要推送的外部目标（可多选，已自动预选默认目标；仅发送资料库公开链接，私密隔离舱永久隔离）：</div>
        <div class="push-pick-list mt" data-pt-pick-list>
          ${enabled.map((t) => {
            const pm = presetMeta(t.preset);
            return `
              <label class="push-pick-row ${chosen.has(t.id) ? 'selected' : ''}" data-pick-row="${esc(t.id)}">
                ${checkbox({ checked: chosen.has(t.id), attrs: `data-pt-pick="${esc(t.id)}"`, label: `选择 ${t.name}` })}
                <div class="push-pick-body">
                  <div class="row" style="gap:6px;flex-wrap:wrap">
                    <span class="push-target-name">${esc(t.name)}</span>
                    ${badge(pm.short, `${pm.cls} plain`)}
                    ${t.isDefault ? badge('默认', 'ok') : ''}
                  </div>
                  <div class="tiny muted mono ellipsis" title="${esc(t.endpoint)}">${esc(t.method)} · ${esc(t.endpoint)}</div>
                </div>
              </label>`;
          }).join('')}
        </div>`,
      foot: `<button type="button" class="btn ghost sm" data-go-pt>${icon('sliders', 'sm')}管理推送目标</button><span class="spacer"></span><button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-pt-go>${icon('send', 'sm')}立即推送（<span data-pt-cnt>${chosen.size}</span> 个目标）</button>`,
      onMount: (m, close) => {
        const cntEl = m.querySelector('[data-pt-cnt]');
        const goBtn = m.querySelector('[data-pt-go]');
        const sync = () => {
          if (cntEl) cntEl.textContent = String(chosen.size);
          if (goBtn) goBtn.disabled = chosen.size === 0;
        };
        m.querySelector('[data-pt-pick-list]').addEventListener('change', (e) => {
          const cb = e.target.closest('[data-pt-pick]');
          if (!cb) return;
          const id = cb.dataset.ptPick;
          if (cb.checked) chosen.add(id); else chosen.delete(id);
          cb.closest('[data-pick-row]')?.classList.toggle('selected', cb.checked);
          sync();
        });
        m.querySelector('[data-go-pt]').addEventListener('click', () => {
          close();
          goCenter();
        });
        goBtn.addEventListener('click', (e) => busy(e.currentTarget, async () => {
          const picked = enabled.filter((t) => chosen.has(t.id));
          if (!picked.length) { toast('请至少勾选 1 个推送目标', '', 'warn'); return; }
          await executePushToTargets(items, picked, ctx, onDone);
          close();
        }));
      },
    });
  };

  if (triggerBtn) return busy(triggerBtn, run);
  return run();
}
