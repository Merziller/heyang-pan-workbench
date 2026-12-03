/**
 * 禾杨云盘工坊 · 聚合搜索源管理（Pan-Relay / PanSou / 自定义 REST / 本地清单）
 * 源地址全部由用户自行配置，工坊不内置任何第三方搜盘站地址。
 */
import { get, post, patch, del, asList } from './api.js';
import { icon } from './icons.js';
import { esc, openModal, delegate, toast, toastError, busy, badge, confirmDialog, formData } from './ui.js';
import { fmtRel } from './domain.js';

export const SOURCE_TYPES = [
  { id: 'pan_relay', name: 'Pan-Relay 聚合', desc: '兼容 Pan-Relay /api/v1/search 与流式接口，自动网页表单回退', placeholder: 'http://127.0.0.1:8888' },
  { id: 'pansou_json', name: 'PanSou JSON', desc: '兼容 PanSou 风格 JSON 搜索接口', placeholder: 'http://127.0.0.1:8080' },
  { id: 'custom_json', name: '自定义 REST', desc: '任意 JSON 接口，按点路径提取标题 / 链接 / 提取码', placeholder: 'https://你的搜索服务/api/search' },
  { id: 'local_manifest', name: '本地清单', desc: '检索本机 JSON 清单文件（离线资料目录）', placeholder: 'D:\\资料清单\\manifest.json' },
];

const typeName = (t) => (SOURCE_TYPES.find((x) => x.id === t) || { name: t }).name;

function statusBadge(s) {
  const st = String(s.lastStatus || 'idle');
  if (st === 'ok' || st === 'healthy') return badge('连通正常', 'ok');
  if (st === 'error' || st === 'failed') return badge('连通失败', 'danger');
  return badge('未测试', 'muted');
}

export function sourceRows(list) {
  if (!list.length) {
    return `<div class="empty">${icon('globe')}<div class="empty-title">还没有配置搜索源</div><div class="empty-desc">添加你自建或已授权使用的 Pan-Relay、PanSou、自定义 REST 接口或本地清单，工坊会并发聚合检索并自动执行商用合规过滤。</div></div>`;
  }
  return `<div class="list">${list.map((s) => `
    <div class="list-row" data-id="${esc(s.id)}">
      <div class="file-ico">${icon(s.type === 'local_manifest' ? 'doc' : 'globe')}</div>
      <div style="min-width:0">
        <div class="row-title">${esc(s.name)}</div>
        <div class="row-meta">
          <span class="mono ellipsis" style="max-width:280px">${esc(s.baseUrl || '')}</span>
          <span>${esc(typeName(s.type))}</span>
          <span>优先级 ${esc(s.priority ?? 10)}</span>
          ${s.hasApiKey ? `<span>${icon('key', 'sm')} 已配置密钥</span>` : ''}
          ${s.lastCheckedAt ? `<span>${esc(fmtRel(s.lastCheckedAt))}测试</span>` : ''}
        </div>
        ${s.lastMessage ? `<div class="row-meta">${esc(s.lastMessage)}</div>` : ''}
      </div>
      <div class="row-side">
        ${statusBadge(s)}
        <label class="switch inline" title="启用 / 停用"><input type="checkbox" data-act="src-toggle" data-id="${esc(s.id)}" ${s.enabled ? 'checked' : ''}/><span class="track"></span></label>
        <button class="btn xs" data-act="src-test" data-id="${esc(s.id)}">${icon('zap', 'sm')}测试连通</button>
        <button class="icon-btn sm bare" data-act="src-del" data-id="${esc(s.id)}" title="删除" aria-label="删除">${icon('trash', 'sm')}</button>
      </div>
    </div>`).join('')}</div>`;
}

function sourceForm() {
  return `
    <form class="stack" data-form="src" autocomplete="off">
      <div class="grid grid-2">
        <label class="field"><span>源名称</span><input class="input" name="name" placeholder="例如：自建 Pan-Relay" required /></label>
        <label class="field"><span>源类型</span>
          <select class="select" name="type">${SOURCE_TYPES.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select>
        </label>
      </div>
      <label class="field"><span>接口地址 / 清单路径</span><input class="input mono" name="baseUrl" placeholder="${esc(SOURCE_TYPES[0].placeholder)}" required /><span class="field-hint" data-type-desc>${esc(SOURCE_TYPES[0].desc)}</span></label>
      <div class="grid grid-2">
        <label class="field"><span>访问密钥（可选，加密保存）</span><input class="input mono" name="apiKey" type="password" placeholder="留空表示无需密钥" /></label>
        <label class="field"><span>优先级（越小越先）</span><input class="input" name="priority" type="number" min="1" max="99" value="10" /></label>
      </div>
      <div class="stack" data-mapping hidden>
        <div class="section-label">字段映射（点路径）</div>
        <div class="grid grid-3">
          <label class="field"><span>列表路径</span><input class="input mono" name="itemsPath" placeholder="data.items" /></label>
          <label class="field"><span>标题字段</span><input class="input mono" name="titlePath" placeholder="title" /></label>
          <label class="field"><span>链接字段</span><input class="input mono" name="urlPath" placeholder="url" /></label>
          <label class="field"><span>提取码字段</span><input class="input mono" name="passcodePath" placeholder="passcode" /></label>
          <label class="field"><span>查询参数名</span><input class="input mono" name="queryParam" placeholder="q" /></label>
          <label class="field"><span>请求方式</span><select class="select" name="method"><option>GET</option><option>POST</option></select></label>
        </div>
      </div>
      <div class="row"><button type="submit" class="btn primary">${icon('plus', 'sm')}添加搜索源</button><span class="muted small">保存后可一键测试连通</span></div>
    </form>`;
}

/** 打开搜索源管理模态 */
export function openSourcesModal({ onChange } = {}) {
  openModal({
    title: '聚合搜索源管理',
    icon: 'globe',
    wide: true,
    body: `
      <div class="notice">${icon('shield')}<div>工坊<b>不内置任何第三方搜盘站地址</b>。请仅接入你自建、自有或已获授权的检索服务；所有结果都会经过商用合规守门员过滤（涉黄 / 低俗 / 明确侵权内容自动拦截并计数）。</div></div>
      <div class="panel mt"><div class="panel-head"><h3>${icon('list')}已配置的搜索源</h3><div class="panel-actions"><button class="btn xs ghost" data-act="src-reload">${icon('refresh', 'sm')}刷新</button></div></div><div class="panel-body flush" data-src-list><div class="empty"><span class="spinner"></span></div></div></div>
      <div class="panel mt"><div class="panel-head"><h3>${icon('plus')}添加搜索源</h3></div><div class="panel-body">${sourceForm()}</div></div>`,
    onMount: (m) => {
      const listEl = m.querySelector('[data-src-list]');
      const load = async () => {
        try {
          const res = await get('/sources');
          listEl.innerHTML = sourceRows(asList(res, 'sources'));
        } catch (err) {
          listEl.innerHTML = `<div class="empty">${icon('alert')}<div class="empty-title">读取搜索源失败</div><div class="empty-desc">${esc(err.message)}</div></div>`;
        }
      };
      load();
      const form = m.querySelector('[data-form="src"]');
      const typeSel = form.querySelector('[name=type]');
      typeSel.addEventListener('change', () => {
        const t = SOURCE_TYPES.find((x) => x.id === typeSel.value);
        form.querySelector('[name=baseUrl]').placeholder = t.placeholder;
        form.querySelector('[data-type-desc]').textContent = t.desc;
        form.querySelector('[data-mapping]').hidden = t.id !== 'custom_json';
      });
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const d = formData(form);
        const body = { name: d.name, type: d.type, baseUrl: d.baseUrl.trim(), apiKey: d.apiKey || undefined, priority: d.priority || 10, enabled: true };
        if (d.type === 'custom_json') {
          body.mapping = {};
          for (const k of ['itemsPath', 'titlePath', 'urlPath', 'passcodePath', 'queryParam', 'method']) if (d[k]) body.mapping[k] = d[k];
        }
        await busy(form.querySelector('[type=submit]'), async () => {
          try {
            await post('/sources', body);
            toast('搜索源已添加', d.name, 'ok');
            form.reset();
            typeSel.dispatchEvent(new Event('change'));
            await load();
            onChange && onChange();
          } catch (err) { toastError(err, '添加搜索源失败'); }
        });
      });
      delegate(m, {
        'src-reload': load,
        'src-test': (b) => busy(b, async () => {
          try {
            const r = await post(`/sources/${encodeURIComponent(b.dataset.id)}/test`, {});
            if (r && r.ok === false) toast('连通失败', r.error || r.message || '', 'error');
            else toast('连通正常', `样本 ${r?.sampleCount ?? 0} 条 · ${r?.latencyMs ?? '—'} ms`, 'ok');
          } catch (err) { toastError(err, '连通测试失败'); }
          await load();
        }),
        'src-del': async (b) => {
          if (!(await confirmDialog({ title: '删除搜索源', message: '删除后将不再从该源检索，确定删除吗？', okText: '删除', danger: true }))) return;
          try { await del(`/sources/${encodeURIComponent(b.dataset.id)}`); toast('已删除搜索源', '', 'ok'); await load(); onChange && onChange(); } catch (err) { toastError(err); }
        },
      });
      m.addEventListener('change', async (e) => {
        const t = e.target.closest('[data-act="src-toggle"]');
        if (!t) return;
        try { await patch(`/sources/${encodeURIComponent(t.dataset.id)}`, { enabled: t.checked }); onChange && onChange(); } catch (err) { t.checked = !t.checked; toastError(err); }
      });
    },
  });
}
