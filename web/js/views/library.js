/**
 * 工作舱 03 · 多盘资料库 & 推广分发（SyncPan 风格）
 */
import { get, post, patch, del, asList } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, panTag, empty, checkbox, copyText, openModal, confirmDialog, debounce, badge, formData } from '../ui.js';
import { CATEGORIES, FILTER_PANS, catInfo, panInfo, panId, pick, linkStatus, fmtRel } from '../domain.js';
import { persist } from '../store.js';

const mem = {
  q: '',
  category: 'all',
  pan: '',
  status: 'all',
  view: persist.get('heyang-pan.libraryView', 'cards'),
  items: [],
  total: 0,
  selected: new Set(),
  loaded: false,
};

function normLink(l) {
  return {
    id: pick(l, 'id'),
    provider: panId(pick(l, 'provider', 'pan', 'cloud') || ''),
    url: pick(l, 'shareUrl', 'url', 'link') || '',
    passcode: pick(l, 'passcode', 'password', 'pwd') || '',
    status: l.isVoid ? 'dead' : pick(l, 'checkStatus', 'status', 'linkStatus') ?? (l.alive === true ? 'alive' : l.alive === false ? 'dead' : undefined),
    checkedAt: pick(l, 'lastCheckedAt', 'checkedAt'),
    role: pick(l, 'role', 'kind') || '',
  };
}

function normItem(x) {
  const links = asList(x, 'links', 'shareLinks').map(normLink);
  const cold = pick(x, 'googleBackupStatus', 'coldBackup', 'googleBackup');
  let coldState = 'none';
  const coldStr = typeof cold === 'string' ? cold.toLowerCase() : '';
  if (['backed_up', 'done', 'synced', 'ok', 'success'].includes(coldStr)) coldState = 'done';
  else if (['pending', 'running', 'queued', 'uploading'].includes(coldStr)) coldState = 'pending';
  if (cold === true || (cold && typeof cold === 'object' && ['done', 'ok', 'synced', 'success'].includes(String(cold.status).toLowerCase()))) coldState = 'done';
  else if (cold && typeof cold === 'object' && ['running', 'pending', 'queued'].includes(String(cold.status).toLowerCase())) coldState = 'pending';
  if (links.some((l) => l.provider === 'google')) coldState = 'done';
  const dead = links.filter((l) => linkStatus(l.status).cls === 'danger').length;
  const aliasesRaw = pick(x, 'aliases', 'alias');
  return {
    raw: x,
    id: String(x.id),
    title: String(pick(x, 'title', 'name') || '未命名资料'),
    category: pick(x, 'category') || 'other',
    aliases: Array.isArray(aliasesRaw) ? aliasesRaw : aliasesRaw ? String(aliasesRaw).split(/[,，、]/).map((s) => s.trim()).filter(Boolean) : [],
    tags: Array.isArray(x.tags) ? x.tags : [],
    links,
    dead: Number(pick(x, 'deadLinkCount', 'deadCount') ?? dead),
    coldState,
    isDemo: Boolean(pick(x, 'isDemo', 'is_demo', 'demo')),
    updatedAt: pick(x, 'updatedAt', 'updated_at', 'createdAt'),
    note: pick(x, 'summary', 'note', 'description') || '',
  };
}

/** 本地生成多盘推广文案（后端不可用时兜底） */
function buildPromo(items) {
  const lines = [];
  for (const it of items) {
    lines.push(`【${it.title}】`);
    if (it.note) lines.push(it.note);
    const alive = it.links.filter((l) => linkStatus(l.status).cls !== 'danger' && l.provider !== 'google');
    for (const l of alive) lines.push(`${panInfo(l.provider).name}：${l.url}${l.passcode ? `  提取码：${l.passcode}` : ''}`);
    lines.push('');
  }
  lines.push('资料由禾杨云盘工坊整理分发 · 链接失效请留言补链');
  return lines.join('\n');
}

export default {
  id: 'library',
  no: '03',
  icon: 'library',
  short: '资料库',
  long: '分发',
  title: '多盘资料库 · 推广分发',
  mount(el, ctx) {
    const { state } = ctx;
    let loading = false;

    el.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">${icon('library', 'sm')}Bay 03 · Library &amp; Distribution</div>
          <h1 class="view-title">多盘资料库 · 推广分发</h1>
          <p class="view-desc">每份资料聚合多网盘分享链，实时死链预警与 Google Drive 冷备状态一目了然；支持批量导入、别名检索、一键测活补链与多盘推广文案生成。</p>
        </div>
        <div class="view-actions">
          <button class="btn" data-act="import">${icon('importIco', 'sm')}批量导入</button>
          <button class="btn" data-act="export">${icon('exportIco', 'sm')}导出</button>
          <button class="btn secondary" data-act="check-all">${icon('activity', 'sm')}一键批量测活</button>
        </div>
      </div>
      <div data-stats></div>
      <div class="row mt" style="gap:10px">
        <div class="search-hero" style="flex:1;min-width:220px;padding:3px 4px 3px 12px;border-color:var(--line)">
          ${icon('search')}
          <input name="q" type="search" placeholder="按标题 / 别名 / 标签检索资料库" value="${esc(mem.q)}" style="height:34px;font-size:14px" aria-label="检索资料库" />
        </div>
        <select class="select" name="category" style="width:auto;min-width:120px" aria-label="品类">
          ${CATEGORIES.map((c) => `<option value="${c.id}" ${mem.category === c.id ? 'selected' : ''}>${esc(c.id === 'all' ? '全部品类' : c.name)}</option>`).join('')}
        </select>
        <select class="select" name="pan" style="width:auto;min-width:120px" aria-label="网盘">
          <option value="">全部网盘</option>
          ${[...FILTER_PANS, panInfo('google')].map((p) => `<option value="${p.id}" ${mem.pan === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
        </select>
        <div class="seg" data-status role="group" aria-label="状态筛选">
          <button type="button" data-s="all" aria-pressed="${mem.status === 'all'}">全部</button>
          <button type="button" data-s="dead" aria-pressed="${mem.status === 'dead'}">死链预警</button>
          <button type="button" data-s="nocold" aria-pressed="${mem.status === 'nocold'}">未冷备</button>
        </div>
        <div class="seg" data-viewmode role="group" aria-label="视图">
          <button type="button" data-v="cards" aria-pressed="${mem.view === 'cards'}" title="卡片墙" aria-label="卡片墙">${icon('grid', 'sm')}</button>
          <button type="button" data-v="table" aria-pressed="${mem.view === 'table'}" title="精密表格" aria-label="精密表格">${icon('list', 'sm')}</button>
        </div>
      </div>
      <div data-list class="mt"></div>
      <div data-dock></div>`;

    const listEl = el.querySelector('[data-list]');
    const statsEl = el.querySelector('[data-stats]');
    const dockEl = el.querySelector('[data-dock]');

    function filtered() {
      let list = mem.items;
      if (mem.pan) list = list.filter((it) => it.links.some((l) => l.provider === mem.pan));
      if (mem.status === 'dead') list = list.filter((it) => it.dead > 0);
      if (mem.status === 'nocold') list = list.filter((it) => it.coldState !== 'done');
      return list;
    }

    function renderStats() {
      const items = mem.items;
      const links = items.reduce((s, it) => s + it.links.length, 0);
      const dead = items.reduce((s, it) => s + it.dead, 0);
      const cold = items.filter((it) => it.coldState === 'done').length;
      const demo = items.filter((it) => it.isDemo).length;
      statsEl.innerHTML = `<div class="stat-strip">
        <div class="stat"><div class="stat-k">${icon('library', 'sm')}资料总数</div><div class="stat-v">${mem.total || items.length}</div><div class="stat-foot">${demo ? `含演示数据 ${demo} 条` : '真实资料'}</div></div>
        <div class="stat"><div class="stat-k">${icon('link', 'sm')}已铺设链接</div><div class="stat-v">${links}</div><div class="stat-foot">覆盖 ${new Set(items.flatMap((it) => it.links.map((l) => l.provider))).size} 个网盘</div></div>
        <div class="stat"><div class="stat-k">${icon('alert', 'sm')}死链预警</div><div class="stat-v" style="color:${dead ? 'var(--danger)' : 'inherit'}">${dead}</div><div class="stat-foot">${dead ? '可一键补链' : '链路健康'}</div></div>
        <div class="stat"><div class="stat-k">${icon('snow', 'sm')}冷备覆盖</div><div class="stat-v">${items.length ? Math.round((cold / items.length) * 100) : 0}<small>%</small></div><div class="stat-foot">Google Drive ${cold} 份</div></div>
      </div>`;
    }

    function pansHtml(it) {
      if (!it.links.length) return '<span class="muted small">尚未铺设链接</span>';
      return it.links.map((l) => panTag(l.provider, { dead: linkStatus(l.status).cls === 'danger', cold: l.provider === 'google', title: `${panInfo(l.provider).name} · ${linkStatus(l.status).text}` })).join('');
    }

    function coldBadge(it) {
      if (it.coldState === 'done') return badge('已冷备', 'ok');
      if (it.coldState === 'pending') return badge('冷备中', 'accent live');
      return badge('未冷备', 'muted');
    }

    function cardHtml(it) {
      const c = catInfo(it.category);
      const sel = mem.selected.has(it.id);
      return `<article class="res-card ${sel ? 'selected' : ''}" data-iid="${esc(it.id)}">
        ${checkbox({ checked: sel, attrs: `data-pick="${esc(it.id)}"`, label: `选择 ${it.title}` })}
        <div class="rc-top">
          <div class="file-ico c-${esc(c.id)}">${icon(c.icon)}</div>
          <div style="min-width:0;padding-right:22px">
            <button class="rc-title" data-act="detail" data-iid="${esc(it.id)}" style="text-align:left">${esc(it.title)}</button>
            <div class="row-meta"><span>${esc(c.name)}</span>${it.isDemo ? '<span class="badge plain warn">演示</span>' : ''}${it.updatedAt ? `<span>${esc(fmtRel(it.updatedAt))}</span>` : ''}</div>
          </div>
        </div>
        ${it.aliases.length ? `<div class="row-meta">${icon('tag', 'sm')}<span class="ellipsis">${esc(it.aliases.join(' / '))}</span></div>` : ''}
        <div class="rc-pans">${pansHtml(it)}</div>
        <div class="rc-foot">
          ${it.dead ? badge(`死链 ${it.dead}`, 'danger') : badge('链路健康', 'ok')}
          ${coldBadge(it)}
          <span class="spacer"></span>
          ${it.dead ? `<button class="btn xs warn" data-act="heal" data-iid="${esc(it.id)}">${icon('heal', 'sm')}补链</button>` : ''}
          <button class="icon-btn sm bare" data-act="promo-one" data-iid="${esc(it.id)}" title="生成推广文案并复制" aria-label="生成推广文案并复制">${icon('wand', 'sm')}</button>
        </div>
      </article>`;
    }

    function tableHtml(list) {
      const allSel = list.length && list.every((it) => mem.selected.has(it.id));
      return `<div class="panel"><div class="tbl-wrap" style="max-height:none"><table class="tbl">
        <thead><tr>
          <th style="width:36px">${checkbox({ checked: allSel, attrs: 'data-pick-all', label: '全选' })}</th>
          <th>资料</th><th>品类</th><th>已铺设网盘</th><th>死链</th><th>冷备</th><th>更新</th><th style="text-align:right">操作</th>
        </tr></thead>
        <tbody>${list.map((it) => `<tr data-iid="${esc(it.id)}">
          <td>${checkbox({ checked: mem.selected.has(it.id), attrs: `data-pick="${esc(it.id)}"`, label: '选择' })}</td>
          <td style="max-width:320px"><button class="row-title" data-act="detail" data-iid="${esc(it.id)}" style="text-align:left;max-width:100%">${esc(it.title)}</button>${it.aliases.length ? `<div class="tiny muted ellipsis">${esc(it.aliases.join(' / '))}</div>` : ''}</td>
          <td><span class="small">${esc(catInfo(it.category).name)}</span>${it.isDemo ? ' <span class="badge plain warn">演示</span>' : ''}</td>
          <td><div class="row" style="gap:4px">${pansHtml(it)}</div></td>
          <td class="num">${it.dead ? `<span style="color:var(--danger)">${it.dead}</span>` : '0'}</td>
          <td>${coldBadge(it)}</td>
          <td class="small muted">${esc(fmtRel(it.updatedAt))}</td>
          <td style="text-align:right;white-space:nowrap">
            ${it.dead ? `<button class="btn xs warn" data-act="heal" data-iid="${esc(it.id)}">${icon('heal', 'sm')}补链</button>` : ''}
            <button class="icon-btn sm bare" data-act="promo-one" data-iid="${esc(it.id)}" title="推广文案" aria-label="推广文案">${icon('wand', 'sm')}</button>
            <button class="icon-btn sm bare" data-act="remove" data-iid="${esc(it.id)}" title="删除" aria-label="删除">${icon('trash', 'sm')}</button>
          </td>
        </tr>`).join('')}</tbody></table></div></div>`;
    }

    function render() {
      renderStats();
      if (loading && !mem.loaded) {
        listEl.innerHTML = `<div class="card-wall">${Array.from({ length: 6 }, () => '<div class="res-card"><div class="skeleton" style="width:70%"></div><div class="skeleton" style="width:40%;height:10px"></div><div class="skeleton" style="height:22px"></div></div>').join('')}</div>`;
        return;
      }
      const list = filtered();
      if (!list.length) {
        listEl.innerHTML = `<div class="panel"><div class="panel-body">${mem.items.length
          ? empty({ ic: 'filter', title: '没有符合筛选条件的资料', desc: '调整关键词、品类、网盘或状态筛选试试。' })
          : empty({ ic: 'library', title: '资料库还是空的', desc: '在「搜盘换链」中一键转存后会自动入库，也可以批量粘贴链接文本 / CSV / JSON 导入。', action: `<div class="row" style="justify-content:center"><button class="btn primary" data-act="import">${icon('importIco', 'sm')}批量导入链接</button><button class="btn ghost" data-act="go-pool">${icon('database', 'sm')}加载演示数据</button></div>` })}</div></div>`;
      } else {
        listEl.innerHTML = mem.view === 'table' ? tableHtml(list) : `<div class="card-wall">${list.map(cardHtml).join('')}</div>`;
      }
      renderDock();
    }

    function renderDock() {
      const n = mem.selected.size;
      if (!n) { dockEl.innerHTML = ''; return; }
      const opc = state.prefs && state.prefs.opc && state.prefs.opc.enabled && (state.prefs.opc.endpoint || state.prefs.opc.baseUrl);
      dockEl.innerHTML = `<div class="dock">
        <div class="dock-count"><b>${n}</b>份资料已选</div>
        <span class="spacer"></span>
        <button class="btn ghost sm" data-act="clear-sel">取消选择</button>
        <button class="btn sm" data-act="check-sel">${icon('activity', 'sm')}批量测活</button>
        ${opc ? `<button class="btn sm" data-act="handoff-sel">${icon('send', 'sm')}推送合规包到 OPC</button>` : ''}
        <button class="btn sm danger" data-act="remove-sel">${icon('trash', 'sm')}删除</button>
        <button class="btn primary" data-act="promo-sel">${icon('wand', 'sm')}生成多盘推广文案并复制</button>
      </div>`;
    }

    async function load() {
      loading = true;
      if (!mem.loaded) render();
      try {
        const res = await get('/library', { q: mem.q || undefined, query: mem.q || undefined, category: mem.category !== 'all' ? mem.category : undefined, limit: 500 });
        mem.items = asList(res, 'items', 'library').map(normItem);
        mem.total = Number(pick(res, 'total', 'count') || mem.items.length);
        mem.loaded = true;
        const ids = new Set(mem.items.map((x) => x.id));
        for (const id of [...mem.selected]) if (!ids.has(id)) mem.selected.delete(id);
      } catch (err) {
        if (!mem.loaded) listEl.innerHTML = `<div class="panel"><div class="panel-body">${empty({ ic: 'alert', title: '资料库读取失败', desc: err.message })}</div></div>`;
        loading = false;
        return;
      }
      loading = false;
      render();
    }

    const findItem = (id) => mem.items.find((x) => x.id === id);

    /* ---------- 推广文案 ---------- */
    async function promo(items, btn) {
      await busy(btn, async () => {
        let text = '';
        try {
          const res = await post('/library/promo-copy', { itemIds: items.map((x) => x.id), style: 'clean' });
          text = typeof res === 'string' ? res : pick(res, 'text', 'content', 'promo', 'copy') || '';
        } catch { text = ''; }
        if (!text) text = buildPromo(items);
        openModal({
          title: `多盘推广文案 · ${items.length} 份资料`,
          icon: 'wand',
          wide: true,
          body: `<textarea class="textarea" rows="14" data-promo style="font-family:var(--font-body);font-size:13px">${esc(text)}</textarea><div class="muted small mt-s">已自动排除失效链接与冷备私有链；可直接编辑后复制。</div>`,
          foot: `<button class="btn ghost" data-close>关闭</button><button class="btn primary" data-copy>${icon('copy', 'sm')}复制文案</button>`,
          onMount: (m) => {
            m.querySelector('[data-copy]').addEventListener('click', async () => {
              const ok = await copyText(m.querySelector('[data-promo]').value);
              toast(ok ? '推广文案已复制' : '复制失败，请手动选择复制', '', ok ? 'ok' : 'warn');
            });
          },
        });
      });
    }

    /* ---------- 详情 ---------- */
    function openDetail(it) {
      openModal({
        title: it.title,
        icon: catInfo(it.category).icon,
        wide: true,
        body: `
          <form class="stack" data-edit>
            <div class="grid grid-2">
              <label class="field"><span>资料标题</span><input class="input" name="title" value="${esc(it.title)}" /></label>
              <label class="field"><span>品类</span><select class="select" name="category">${CATEGORIES.filter((c) => c.id !== 'all').map((c) => `<option value="${c.id}" ${c.id === it.category ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}<option value="other" ${it.category === 'other' ? 'selected' : ''}>其他</option></select></label>
            </div>
            <label class="field"><span>别名（逗号分隔，用于别名搜索）</span><input class="input" name="aliases" value="${esc(it.aliases.join('，'))}" /></label>
          </form>
          <div class="section-label">${icon('link', 'sm')}多盘链接 · ${it.links.length}</div>
          ${it.links.length ? `<div class="list" style="border:1px solid var(--line);border-radius:var(--radius)">${it.links.map((l) => `<div class="list-row" style="padding:9px 12px">
            ${panTag(l.provider, { cold: l.provider === 'google' })}
            <div style="min-width:0"><div class="mono small ellipsis" title="${esc(l.url)}">${esc(l.url || '（私有冷备，无公开链接）')}</div><div class="row-meta">${l.passcode ? `<span class="mono">提取码 ${esc(l.passcode)}</span>` : ''}${l.checkedAt ? `<span>${esc(fmtRel(l.checkedAt))}测活</span>` : ''}</div></div>
            <div class="row-side">${badge(linkStatus(l.status).text, linkStatus(l.status).cls)}${l.url ? `<button class="icon-btn sm bare" data-copy="${esc(l.url + (l.passcode ? ` 提取码：${l.passcode}` : ''))}" title="复制" aria-label="复制">${icon('copy', 'sm')}</button>` : ''}</div>
          </div>`).join('')}</div>` : '<div class="muted small">尚未铺设任何链接</div>'}`,
        foot: `<button class="btn danger" data-del>${icon('trash', 'sm')}删除</button><span class="spacer"></span>${it.dead ? `<button class="btn warn" data-heal>${icon('heal', 'sm')}一键补链</button>` : ''}<button class="btn ghost" data-close>关闭</button><button class="btn primary" data-save>${icon('check', 'sm')}保存</button>`,
        onMount: (m, close) => {
          m.addEventListener('click', async (e) => {
            const c = e.target.closest('[data-copy]');
            if (c) { await copyText(c.dataset.copy); toast('已复制', '', 'ok', 1500); }
          });
          m.querySelector('[data-save]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
            const d = formData(m.querySelector('[data-edit]'));
            try {
              await patch(`/library/${encodeURIComponent(it.id)}`, { title: d.title, category: d.category, aliases: d.aliases.split(/[,，、]/).map((s) => s.trim()).filter(Boolean) });
              toast('已保存', d.title, 'ok');
              close();
              load();
            } catch (err) { toastError(err, '保存失败'); }
          }));
          m.querySelector('[data-del]').addEventListener('click', async () => { if (await removeItems([it])) close(); });
          m.querySelector('[data-heal]')?.addEventListener('click', (e) => heal(it, e.currentTarget).then(close));
        },
      });
    }

    async function heal(it, btn) {
      ctx.pulse({ kind: 'heal', strength: 2 });
      await busy(btn, async () => {
        try {
          const res = await post(`/library/${encodeURIComponent(it.id)}/heal`, {}, { timeout: 180000, allowFail: true });
          const n = Number(pick(res, 'healedCount', 'healed', 'count') || 0);
          const fails = asList(res, 'failed');
          toast(n ? '补链完成' : '补链未成功', n ? `成功补齐 ${n} 条链接` : (pick(res, 'message') || (fails[0] && fails[0].message) || '号池中暂无可用账号或源链接均已失效'), n ? 'ok' : 'warn');
          load();
          ctx.refreshTasks();
        } catch (err) { toastError(err, '补链失败'); }
      });
    }

    async function checkItems(ids, btn) {
      ctx.pulse({ kind: 'check', strength: 3 });
      await busy(btn, async () => {
        try {
          const res = await post('/library/check-all', ids ? { itemIds: ids } : {}, { timeout: 300000 });
          const dead = pick(res, 'deadCount', 'dead', 'summary.dead');
          const checked = pick(res, 'checkedCount', 'checked', 'total', 'summary.total');
          toast('批量测活完成', checked !== undefined ? `检测 ${checked} 条链接${dead !== undefined ? `，失效 ${dead} 条` : ''}` : (pick(res, 'message') || '测活已完成'), 'ok');
          load();
        } catch (err) { toastError(err, '批量测活失败'); }
      });
    }

    async function removeItems(items) {
      if (!(await confirmDialog({ title: '删除资料', message: `确定从资料库删除 ${items.length} 份资料吗？网盘中已转存的文件不会被删除。`, okText: '删除', danger: true }))) return false;
      let ok = 0;
      for (const it of items) {
        try { await del(`/library/${encodeURIComponent(it.id)}`); ok++; mem.selected.delete(it.id); } catch (err) { toastError(err); break; }
      }
      if (ok) toast('已删除', `${ok} 份资料`, 'ok');
      load();
      return ok > 0;
    }

    async function handoff(items, btn) {
      await busy(btn, async () => {
        let ok = 0;
        for (const it of items) {
          try {
            const r = await post(`/library/${encodeURIComponent(it.id)}/handoff-opc`, {}, { allowFail: true });
            if (r && r.pushed) ok++;
            else toast('未推送', (r && (r.reason || r.message)) || '已生成标准交接清单供手工交接', 'warn');
          } catch (err) { toastError(err, `推送失败：${it.title}`); }
        }
        if (ok) toast('已推送合规包到 OPC', `${ok} 份资料`, 'ok');
      });
    }

    /* ---------- 导入 / 导出 ---------- */
    function openImport() {
      openModal({
        title: '批量导入链接',
        icon: 'importIco',
        wide: true,
        body: `
          <div class="notice">${icon('info')}<div>支持<b>纯文本</b>（自动识别标题、网盘链接与提取码）、<b>CSV</b>（title,url,passcode,category）与 <b>JSON</b> 数组。重复链接会自动合并到同一份资料。</div></div>
          <div class="seg mt" data-fmt>
            <button type="button" data-f="auto" aria-pressed="true">自动识别</button>
            <button type="button" data-f="text" aria-pressed="false">文本</button>
            <button type="button" data-f="csv" aria-pressed="false">CSV</button>
            <button type="button" data-f="json" aria-pressed="false">JSON</button>
          </div>
          <textarea class="textarea mt" rows="12" data-text placeholder="Python 自动化办公课件&#10;https://pan.quark.cn/s/xxxxxxxx 提取码：abcd&#10;&#10;或粘贴 CSV / JSON"></textarea>
          <label class="row mt-s small"><input type="file" accept=".txt,.csv,.json" data-file hidden /><button type="button" class="btn sm ghost" data-pick-file>${icon('folder', 'sm')}从文件读取</button><span class="muted">文件仅在本地读取后提交到本机引擎</span></label>`,
        foot: `<button class="btn ghost" data-close>取消</button><button class="btn primary" data-go>${icon('importIco', 'sm')}开始导入</button>`,
        onMount: (m, close) => {
          let fmt = 'auto';
          m.querySelector('[data-fmt]').addEventListener('click', (e) => {
            const b = e.target.closest('[data-f]');
            if (!b) return;
            fmt = b.dataset.f;
            m.querySelectorAll('[data-f]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
          });
          const file = m.querySelector('[data-file]');
          m.querySelector('[data-pick-file]').addEventListener('click', () => file.click());
          file.addEventListener('change', async () => {
            const f = file.files && file.files[0];
            if (f) m.querySelector('[data-text]').value = await f.text();
          });
          m.querySelector('[data-go]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
            const text = m.querySelector('[data-text]').value.trim();
            if (!text) { toast('请粘贴要导入的内容', '', 'warn'); return; }
            try {
              const res = await post('/library/import', { text, content: text, format: fmt }, { timeout: 120000 });
              const n = pick(res, 'importedCount', 'imported', 'created', 'count');
              const merged = pick(res, 'mergedCount', 'merged', 'updated');
              toast('导入完成', `${n !== undefined ? `新增 ${n} 份` : '已导入'}${merged ? `，合并 ${merged} 份` : ''}`, 'ok');
              close();
              load();
            } catch (err) { toastError(err, '导入失败'); }
          }));
        },
      });
    }

    function openExport() {
      const ids = mem.selected.size ? [...mem.selected] : undefined;
      openModal({
        title: `导出资料库${ids ? ` · 已选 ${ids.length} 份` : ' · 全部'}`,
        icon: 'exportIco',
        body: `<div class="grid grid-4">
          ${[['json', 'JSON', 'doc'], ['syncpan', 'SyncPan', 'layers'], ['csv', 'CSV 表格', 'list'], ['markdown', 'Markdown', 'template']].map(([f, n, ic]) => `<button class="btn lg" data-fmt="${f}" style="flex-direction:column;height:auto;padding:16px">${icon(ic, 'lg')}${n}</button>`).join('')}
        </div><div class="muted small mt">导出内容仅包含资料库公开链接，绝不包含私密隔舱数据与网盘凭据。</div>`,
        onMount: (m) => {
          m.addEventListener('click', (e) => {
            const b = e.target.closest('[data-fmt]');
            if (!b) return;
            busy(b, async () => {
              try {
                const res = await post('/library/export', { format: b.dataset.fmt, ids });
                let content = typeof res === 'string' ? res : pick(res, 'content', 'text', 'data');
                if (content === undefined || typeof content !== 'string') content = JSON.stringify(res, null, 2);
                const ext = b.dataset.fmt === 'markdown' ? 'md' : b.dataset.fmt === 'syncpan' ? 'json' : b.dataset.fmt;
                const mime = { json: 'application/json', csv: 'text/csv', md: 'text/markdown' }[ext] || 'text/plain';
                const blob = new Blob([b.dataset.fmt === 'csv' ? '\ufeff' + content : content], { type: `${mime};charset=utf-8` });
                const a = document.createElement('a');
                a.href = URL.createObjectURL(blob);
                a.download = pick(res, 'filename', 'fileName') || `禾杨云盘工坊-资料库-${new Date().toISOString().slice(0, 10)}.${ext}`;
                document.body.appendChild(a);
                a.click();
                setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
                toast('导出完成', a.download, 'ok');
              } catch (err) { toastError(err, '导出失败'); }
            });
          });
        },
      });
    }

    /* ---------- 事件 ---------- */
    const reload = debounce(load, 320);
    el.querySelector('input[name=q]').addEventListener('input', (e) => { mem.q = e.target.value.trim(); reload(); });
    el.querySelector('select[name=category]').addEventListener('change', (e) => { mem.category = e.target.value; load(); });
    el.querySelector('select[name=pan]').addEventListener('change', (e) => { mem.pan = e.target.value; render(); });
    el.querySelector('[data-status]').addEventListener('click', (e) => {
      const b = e.target.closest('[data-s]');
      if (!b) return;
      mem.status = b.dataset.s;
      el.querySelectorAll('[data-s]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      render();
    });
    el.querySelector('[data-viewmode]').addEventListener('click', (e) => {
      const b = e.target.closest('[data-v]');
      if (!b) return;
      mem.view = b.dataset.v;
      persist.set('heyang-pan.libraryView', mem.view);
      el.querySelectorAll('[data-v]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      render();
    });
    el.addEventListener('change', (e) => {
      const t = e.target;
      if (t.matches('[data-pick]')) {
        t.checked ? mem.selected.add(t.dataset.pick) : mem.selected.delete(t.dataset.pick);
        t.closest('.res-card')?.classList.toggle('selected', t.checked);
        renderDock();
      } else if (t.matches('[data-pick-all]')) {
        const list = filtered();
        list.forEach((it) => (t.checked ? mem.selected.add(it.id) : mem.selected.delete(it.id)));
        render();
      }
    });

    const selItems = () => mem.items.filter((it) => mem.selected.has(it.id));
    const off = delegate(el, {
      import: openImport,
      export: openExport,
      'go-pool': () => ctx.navigate('pool'),
      'check-all': (b) => checkItems(undefined, b),
      'check-sel': (b) => checkItems([...mem.selected], b),
      detail: (b) => { const it = findItem(b.dataset.iid); if (it) openDetail(it); },
      heal: (b) => { const it = findItem(b.dataset.iid); if (it) heal(it, b); },
      'promo-one': (b) => { const it = findItem(b.dataset.iid); if (it) promo([it], b); },
      'promo-sel': (b) => promo(selItems(), b),
      'handoff-sel': (b) => handoff(selItems(), b),
      remove: (b) => { const it = findItem(b.dataset.iid); if (it) removeItems([it]); },
      'remove-sel': () => removeItems(selItems()),
      'clear-sel': () => { mem.selected.clear(); render(); },
    });
    const offRefresh = ctx.bus.on('data:refresh', load);

    render();
    load();

    return {
      unmount() { off(); offRefresh(); },
      refresh: load,
      onEvent(type) { if (type === 'library.update') load(); },
    };
  },
};

export { normItem };
