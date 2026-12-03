/**
 * 工作舱 01 · 全网搜盘进货 & 一键换链
 */
import { get, post, asList } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, panTag, statusBadge, checkbox, empty, copyText, openModal, $$, readChecks, targetPicker, badge } from '../ui.js';
import { CATEGORIES, FILTER_PANS, RELAY_PANS, PANS, catInfo, normResult, apiPanId, panInfo, pick, linkStatus, safeHttpUrl, sanitizeText } from '../domain.js';
import { openSourcesModal } from '../sources.js';

const QUICK_TEST_QUERIES = [
  'Python 自动化课件',
  'PPT 商业模板',
  '办公效率工具包',
  '前端实战文档',
];

/** 跨标签页保留的检索会话 */
const mem = {
  query: '',
  category: 'all',
  pans: [],
  autoCheck: true,
  results: [],
  meta: null,
  selected: new Set(),
  onlyAlive: false,
  sources: null,
  targets: ['quark', 'baidu'],
  cold: true,
};

export default {
  id: 'discover',
  no: '01',
  icon: 'radar',
  short: '搜盘换链',
  long: '进货',
  title: '全网搜盘进货 · 一键换链',
  mount(el, ctx) {
    const { state } = ctx;
    let searching = false;

    el.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">${icon('radar', 'sm')}Bay 01 · Discover &amp; Relay</div>
          <h1 class="view-title">全网搜盘进货 · 一键换链</h1>
          <div class="channel-badge cloud">${icon('cloud', 'sm')}云端直转存通道 · 零占用本地硬盘</div>
          <p class="view-desc">多源并发聚合检索课件、PPT、技术文档、软件工具包与合规视频，免登录实时测活，选中后一键批量转存到推广号池并生成新分享链。</p>
        </div>
        <div class="view-actions">
          <button class="btn" data-act="sources">${icon('globe', 'sm')}聚合源管理 <span class="badge plain accent" data-src-count>—</span></button>
        </div>
      </div>

      <form class="search-hero" data-form="search" role="search">
        ${icon('search')}
        <input name="q" type="search" placeholder="搜索资源，例如：Python 自动化课件、Vue3 实战 PPT、Office 模板…" value="${esc(mem.query)}" autocomplete="off" enterkeyhint="search" aria-label="搜索关键词" />
        <span class="kbd hide-mobile">Enter</span>
        <button class="btn primary lg" type="submit">${icon('radar', 'sm')}<span>扫频检索</span></button>
      </form>

      <div class="stack mt">
        <div class="row between">
          <div class="chips" data-cats role="group" aria-label="资源品类">
            ${CATEGORIES.map((c) => `<button type="button" class="chip" data-act="cat" data-cat="${c.id}" aria-pressed="${mem.category === c.id}">${icon(c.icon)}${esc(c.name)}</button>`).join('')}
          </div>
          <label class="switch inline small" title="检索完成后自动执行免登录测活"><input type="checkbox" data-auto-check ${mem.autoCheck ? 'checked' : ''}/><span class="track"></span><span class="sw-title">检索后自动测活</span></label>
        </div>
        <div class="chips" data-pans role="group" aria-label="网盘筛选">
          <span class="muted small" style="align-self:center;margin-right:2px">网盘</span>
          ${FILTER_PANS.map((p) => `<button type="button" class="chip" data-act="pan" data-pan="${p.id}" aria-pressed="${mem.pans.includes(p.id)}" style="--pan-c:${p.color}"><span class="pan-tag" style="--pan-c:${p.color};height:18px;padding:0 4px 0 2px;border:0;background:none"><i>${esc(p.mark)}</i></span>${esc(p.short)}</button>`).join('')}
        </div>
      </div>

      <div data-strip class="mt"></div>
      <div data-results class="mt"></div>
      <div data-dock></div>`;

    const resultsEl = el.querySelector('[data-results]');
    const stripEl = el.querySelector('[data-strip]');
    const dockEl = el.querySelector('[data-dock]');
    const input = el.querySelector('input[name=q]');

    /* ---------- 搜索源计数 ---------- */
    async function loadSources() {
      try {
        const res = await get('/sources');
        mem.sources = asList(res, 'sources');
      } catch { mem.sources = mem.sources || null; }
      const n = mem.sources ? mem.sources.filter((s) => s.enabled !== false).length : 0;
      const b = el.querySelector('[data-src-count]');
      if (b) b.textContent = mem.sources ? `${n} 个启用` : '离线';
      if (!mem.results.length && !mem.meta) renderResults();
    }

    /* ---------- 渲染 ---------- */
    function visibleResults() {
      return mem.onlyAlive ? mem.results.filter((r) => linkStatus(r.status).cls === 'ok') : mem.results;
    }

    function renderStrip() {
      const m = mem.meta;
      if (!m) { stripEl.innerHTML = ''; return; }
      const stats = asList(m, 'sourceStats');
      const filtered = Number(m.filteredOutCount || 0);
      const alive = mem.results.filter((r) => linkStatus(r.status).cls === 'ok').length;
      const dead = mem.results.filter((r) => linkStatus(r.status).cls === 'danger').length;
      stripEl.innerHTML = `
        <div class="stat-strip">
          <div class="stat"><div class="stat-k">${icon('layers', 'sm')}检索结果</div><div class="stat-v">${mem.results.length}<small>条</small></div><div class="stat-foot">关键词「${esc(m.query || mem.query)}」</div></div>
          <div class="stat"><div class="stat-k">${icon('okCircle', 'sm')}测活有效</div><div class="stat-v" style="color:var(--ok)">${alive}</div><div class="stat-foot">失效 ${dead} · 其余待测</div></div>
          <div class="stat"><div class="stat-k">${icon('shield', 'sm')}合规拦截</div><div class="stat-v" style="color:${filtered ? 'var(--warn)' : 'inherit'}">${filtered}<small>条</small></div><div class="stat-foot">涉黄 / 低俗 / 明确侵权已自动剔除</div></div>
          <div class="stat"><div class="stat-k">${icon('globe', 'sm')}响应源</div><div class="stat-v">${stats.filter((s) => s.ok).length}<small>/ ${stats.length}</small></div><div class="stat-foot ellipsis">${stats.map((s) => `${esc(s.sourceName || s.sourceId)} ${s.ok ? `${s.count}条` : '失败'}`).join(' · ') || '—'}</div></div>
        </div>
        ${m.blockedByCompliance ? `<div class="notice warn mt">${icon('shieldOff')}<div><b>关键词已被商用合规规则拦截。</b>工坊仅服务于合规资料的整理与分发，请更换关键词。</div></div>` : ''}
        ${!m.blockedByCompliance && m.message && !mem.results.length ? `<div class="notice mt">${icon('info')}<div>${esc(m.message)}</div></div>` : ''}`;
    }

    function rowHtml(r) {
      const c = catInfo(r.category);
      const sel = mem.selected.has(r.id);
      const href = safeHttpUrl(r.url);
      return `
        <div class="list-row ${sel ? 'selected' : ''}" data-rid="${esc(r.id)}">
          <div class="row nowrap" style="gap:12px">
            ${checkbox({ checked: sel, attrs: `data-act="pick" data-rid="${esc(r.id)}"`, label: `选择 ${r.title}` })}
            <div class="file-ico c-${esc(c.id)}">${icon(c.icon)}</div>
          </div>
          <div style="min-width:0">
            <div class="row-title" title="${esc(r.title)}">${esc(r.title)}</div>
            <div class="row-meta">
              ${r.provider ? panTag(r.provider) : ''}
              <span>${esc(c.name)}</span>
              ${r.sizeText ? `<span class="mono">${esc(r.sizeText)}</span>` : ''}
              ${r.password ? `<span class="mono">提取码 ${esc(r.password)}</span>` : ''}
              ${r.source ? `<span>来源 ${esc(r.source)}</span>` : ''}
              ${r.time ? `<span>${esc(String(r.time).slice(0, 10))}</span>` : ''}
              ${href ? `<span class="mono ellipsis" style="max-width:220px" title="${esc(href)}">${esc(href.replace(/^https?:\/\//i, ''))}</span>` : ''}
            </div>
          </div>
          <div class="row-side">
            ${statusBadge(r.status)}
            <button type="button" class="icon-btn sm bare" data-act="copy" data-rid="${esc(r.id)}" title="复制链接" aria-label="复制链接">${icon('copy', 'sm')}</button>
            ${href ? `<a class="icon-btn sm bare" href="${esc(href)}" target="_blank" rel="noopener noreferrer" title="打开分享页" aria-label="打开分享页">${icon('link', 'sm')}</a>` : ''}
          </div>
        </div>`;
    }

    function quickTestChipsHtml() {
      return `<div class="quick-test-bar mt-s">
        <span class="tiny muted">${icon('zap', 'sm')} 快速测试词：</span>
        ${QUICK_TEST_QUERIES.map((kw) => `<button type="button" class="chip" data-act="quick-kw" data-kw="${esc(kw)}">${esc(kw)}</button>`).join('')}
      </div>`;
    }

    function renderResults() {
      renderStrip();
      if (searching) {
        resultsEl.innerHTML = `<div class="panel"><div class="panel-body stack">${Array.from({ length: 5 }, () => '<div class="row nowrap"><div class="skeleton" style="width:38px;height:38px"></div><div class="stack" style="flex:1;gap:8px"><div class="skeleton" style="width:60%"></div><div class="skeleton" style="width:35%;height:10px"></div></div></div>').join('')}</div></div>`;
        return;
      }
      if (!mem.meta) {
        const noSources = mem.sources && mem.sources.length === 0;
        resultsEl.innerHTML = `<div class="panel"><div class="panel-body">${noSources
          ? empty({ ic: 'globe', title: '先接入一个聚合搜索源', desc: '工坊不内置任何第三方搜盘站。添加你自建或已授权的 Pan-Relay / PanSou / 自定义 REST / 本地清单源后即可多源并发检索。', action: `<div class="row" style="justify-content:center"><button type="button" class="btn primary" data-act="sources">${icon('plus', 'sm')}配置聚合源</button><button type="button" class="btn ghost" data-act="go-pool">${icon('database', 'sm')}加载演示数据体验</button></div>` })
          : empty({ ic: 'radar', title: '雷达待命', desc: '输入关键词并回车，工坊会并发扫频全部已启用的搜索源，自动去重、识别品类、合规过滤违规词条并纯文本安全呈现。', action: quickTestChipsHtml() })}</div></div>`;
        renderDock();
        return;
      }
      const list = visibleResults();
      const filtered = Number(mem.meta.filteredOutCount || 0);
      const allSel = list.length > 0 && list.every((r) => mem.selected.has(r.id));
      const someSel = list.some((r) => mem.selected.has(r.id));
      resultsEl.innerHTML = `
        <div class="panel">
          <div class="panel-head">
            ${checkbox({ checked: allSel, attrs: `data-act="pick-all" ${!allSel && someSel ? 'data-indeterminate="1"' : ''}`, label: '全选' })}
            <h3>检索结果</h3>
            <span class="panel-sub">${list.length} 条${mem.onlyAlive ? '（仅有效）' : ''}</span>
            ${filtered > 0 ? badge(`合规拦截 ${filtered} 条`, 'warn plain') : badge('合规过滤 0 拦截', 'ok plain')}
            <span class="panel-sub hide-mobile">纯文本安全转义 · 勾选即可批量换链</span>
            <div class="panel-actions">
              <button type="button" class="chip" data-act="only-alive" aria-pressed="${mem.onlyAlive}">${icon('filter')}仅看有效</button>
              <button type="button" class="btn sm" data-act="check" ${mem.results.length ? '' : 'disabled'}>${icon('activity', 'sm')}${mem.selected.size ? `测活选中 ${mem.selected.size}` : '全部测活'}</button>
            </div>
          </div>
          <div class="panel-body flush">
            ${list.length ? `<div class="list">${list.map(rowHtml).join('')}</div>` : empty({ ic: 'search', title: '没有匹配的结果', desc: '尝试更换关键词、放宽品类或网盘筛选，或在聚合源管理中启用更多搜索源。', action: quickTestChipsHtml() })}
          </div>
        </div>`;
      const ind = resultsEl.querySelector('[data-indeterminate]');
      if (ind) ind.indeterminate = true;
      renderDock();
    }

    function renderDock() {
      const n = mem.selected.size;
      if (!n) { dockEl.innerHTML = ''; return; }
      const vaultReady = state.isLoopback && state.vault.unlocked;
      const relayPans = RELAY_PANS;
      const google = PANS.find((p) => p.id === 'google');
      dockEl.innerHTML = `
        <div class="dock" role="region" aria-label="批量操作">
          <div class="dock-count"><b>${n}</b>项已选</div>
          <div style="flex:1;min-width:260px">
            ${targetPicker(relayPans, { name: 'relay-target', checked: mem.targets })}
          </div>
          <label class="target" style="--pan-c:${google.color};min-width:140px" title="同时冷备到 Google Drive 大空间">
            <input type="checkbox" data-cold ${mem.cold ? 'checked' : ''}/><span class="pan-dot">${icon('snow', 'sm')}</span><span>顺手冷备 GDrive</span>${icon('check', 'tick')}
          </label>
          <div class="row">
            <button class="btn ghost sm" data-act="clear-sel">取消选择</button>
            ${vaultReady ? `<button class="btn sm" data-act="to-vault" title="仅保存到本机私密隔舱，不生成任何分享链">${icon('lock', 'sm')}仅存私密隔舱（不出链）</button>` : ''}
            <button class="btn primary" data-act="relay">${icon('route', 'sm')}一键批量转存到推广号池并换链</button>
          </div>
          <div class="muted tiny" style="flex-basis:100%">云端直转存为同盘转存（夸克链 → 夸克号池），全程不经过本地硬盘；勾选冷备后资料库会标记待冷备。</div>
        </div>`;
    }

    /* ---------- 动作 ---------- */
    async function doSearch() {
      const q = input.value.trim();
      if (!q) { input.focus(); toast('请输入关键词', '例如：Python 自动化课件', 'warn'); return; }
      mem.query = q;
      mem.selected.clear();
      searching = true;
      renderResults();
      ctx.pulse({ kind: 'search', strength: 3 });
      const btn = el.querySelector('[data-form="search"] [type=submit]');
      await busy(btn, async () => {
        try {
          const res = await post('/discover/search', {
            query: q,
            category: mem.category,
            providers: mem.pans.map(apiPanId),
            checkLinks: mem.autoCheck,
            limit: 120,
          }, { timeout: 90000 });
          mem.meta = res || {};
          mem.results = asList(res, 'items', 'results', 'hits').map(normResult);
          if (!mem.results.length && !mem.meta.message && !mem.meta.blockedByCompliance) mem.meta.message = '没有检索到结果';
        } catch (err) {
          mem.meta = { query: q, message: `检索失败：${err.message}` };
          mem.results = [];
          toastError(err, '检索失败');
        } finally {
          searching = false;
        }
      });
      renderResults();
    }

    async function doCheck(btn) {
      const targets = mem.selected.size ? mem.results.filter((r) => mem.selected.has(r.id)) : mem.results;
      if (!targets.length) return;
      targets.forEach((r) => { r.status = 'checking'; });
      renderResults();
      ctx.pulse({ kind: 'check', strength: 3 });
      await busy(btn, async () => {
        try {
          const res = await post('/discover/check-links', {
            links: targets.map((r) => ({ url: r.url, shareUrl: r.url, passcode: r.password })),
            concurrency: 5,
          }, { timeout: 120000 });
          const list = asList(res, 'results', 'items', 'checks');
          const byUrl = new Map();
          list.forEach((x, i) => {
            const key = pick(x, 'shareUrl', 'url', 'link') || (targets[i] && targets[i].url);
            byUrl.set(key, x);
          });
          let alive = 0;
          for (const r of targets) {
            const x = byUrl.get(r.url);
            if (x) {
              r.status = pick(x, 'status', 'checkStatus') ?? (x.alive === true ? 'alive' : x.alive === false ? 'dead' : 'unknown');
              if (linkStatus(r.status).cls === 'ok') alive++;
            } else r.status = 'unknown';
          }
          toast('测活完成', `${targets.length} 条中有效 ${alive} 条`, 'ok');
        } catch (err) {
          targets.forEach((r) => { if (r.status === 'checking') r.status = 'error'; });
          toastError(err, '测活失败');
        }
      });
      renderResults();
    }

    async function doRelay(btn) {
      const picked = mem.results.filter((r) => mem.selected.has(r.id));
      mem.targets = readChecks(dockEl, 'relay-target');
      mem.cold = Boolean(dockEl.querySelector('[data-cold]')?.checked);
      if (!mem.targets.length) { toast('请选择目标号池', '至少勾选一个推广号池网盘', 'warn'); return; }
      // 云端直转存走同盘号池：仅转存所属网盘已勾选的资源
      const items = picked.filter((r) => mem.targets.includes(r.provider));
      const skipped = picked.length - items.length;
      if (!items.length) { toast('没有可转存的资源', '所选资源的网盘不在勾选的目标号池中（云端直转存为同盘转存）', 'warn'); return; }
      if (skipped) toast('部分资源已跳过', `${skipped} 项所属网盘未勾选目标号池`, 'warn');
      ctx.pulse({ kind: 'relay', strength: 4 });
      await busy(btn, async () => {
        try {
          const res = await post('/discover/relay', {
            items: items.map((r) => ({ id: r.id, title: r.title, shareUrl: r.url, passcode: r.password, provider: apiPanId(r.provider), category: r.category })),
            targets: mem.targets.map(apiPanId),
            coldBackup: mem.cold,
            saveToLibrary: true,
            cleanAds: true,
            async: items.length > 5,
          }, { timeout: 300000, allowFail: true });
          showRelayResult(res, items);
          mem.selected.clear();
          renderResults();
          ctx.refreshTasks();
        } catch (err) { toastError(err, '批量转存失败'); }
      });
    }

    function showRelayResult(res, items) {
      const list = asList(res, 'results', 'items');
      const taskId = pick(res, 'taskId', 'task.id', 'jobId');
      if (res && res.queued) {
        toast('已加入后台换链队列', `任务 ${taskId || ''} 正在执行，可在「上传加工」任务监控中查看进度`, 'ok');
        return;
      }
      if (!list.length) {
        toast('已提交批量转存', taskId ? `任务 ${taskId} 已进入队列，可在「上传加工」任务监控中查看进度` : `${items.length} 项已提交`, 'ok');
        return;
      }
      const ok = list.filter((x) => x.ok !== false && !x.error).length;
      openModal({
        title: `批量转存换链结果 · 成功 ${ok}/${list.length}`,
        icon: 'route',
        wide: true,
        body: `<div class="list">${list.map((x, i) => {
          const good = x.ok !== false && !x.error;
          const url = pick(x, 'shareUrl', 'newShareUrl', 'share.shareUrl', 'link') || '';
          const pwd = pick(x, 'passcode', 'share.passcode') || '';
          return `<div class="list-row">
            <div class="file-ico">${icon(good ? 'okCircle' : 'xCircle')}</div>
            <div style="min-width:0">
              <div class="row-title">${esc(pick(x, 'title') || items[i]?.title || '资源')}</div>
              <div class="row-meta">${x.provider ? panTag(x.provider) : ''}${url ? `<span class="mono ellipsis" style="max-width:360px">${esc(url)}</span>` : ''}${pwd ? `<span class="mono">提取码 ${esc(pwd)}</span>` : ''}${!good ? `<span style="color:var(--danger)">${esc(x.message || x.error || '失败')}</span>` : ''}</div>
            </div>
            <div class="row-side">${good ? badge('已换链', 'ok') : badge('未完成', 'danger')}${url ? `<button class="icon-btn sm bare" data-copy="${esc(url + (pwd ? ` 提取码：${pwd}` : ''))}" title="复制新链接" aria-label="复制新链接">${icon('copy', 'sm')}</button>` : ''}</div>
          </div>`;
        }).join('')}</div>`,
        foot: `<button class="btn ghost" data-close>关闭</button><button class="btn primary" data-go-lib>${icon('library', 'sm')}前往资料库</button>`,
        onMount: (m, close) => {
          m.addEventListener('click', async (e) => {
            const c = e.target.closest('[data-copy]');
            if (c) { await copyText(c.dataset.copy); toast('已复制', '', 'ok', 1600); }
          });
          m.querySelector('[data-go-lib]').addEventListener('click', () => { close(); ctx.navigate('library'); });
        },
      });
    }

    async function toVault(btn) {
      const items = mem.results.filter((r) => mem.selected.has(r.id));
      await busy(btn, async () => {
        let ok = 0;
        for (const r of items) {
          try {
            await post('/isolation/items', { title: r.title, sourceUrl: r.password ? `${r.url} 提取码：${r.password}` : r.url, category: r.category, notes: '来自全网搜盘进货（仅本机私藏，不出链）', tags: [] });
            ok++;
          } catch (err) { toastError(err, '存入私密隔舱失败'); break; }
        }
        if (ok) toast('已存入私密隔舱', `${ok} 项 · 绝不生成分享链 · 绝不推送商业库`, 'ok');
        mem.selected.clear();
        renderResults();
      });
    }

    /* ---------- 事件 ---------- */
    el.querySelector('[data-form="search"]').addEventListener('submit', (e) => { e.preventDefault(); doSearch(); });
    el.querySelector('[data-auto-check]').addEventListener('change', (e) => { mem.autoCheck = e.target.checked; });

    const off = delegate(el, {
      sources: () => openSourcesModal({ onChange: loadSources }),
      'go-pool': () => ctx.navigate('pool'),
      'quick-kw': (b) => {
        const kw = sanitizeText(b.dataset.kw || '', 80);
        if (!kw) return;
        input.value = kw;
        doSearch();
      },
      cat: (b) => {
        mem.category = b.dataset.cat;
        $$('[data-act="cat"]', el).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        if (mem.query) doSearch();
      },
      pan: (b) => {
        const id = b.dataset.pan;
        mem.pans = mem.pans.includes(id) ? mem.pans.filter((x) => x !== id) : [...mem.pans, id];
        b.setAttribute('aria-pressed', String(mem.pans.includes(id)));
        if (mem.query) doSearch();
      },
      'only-alive': () => { mem.onlyAlive = !mem.onlyAlive; renderResults(); },
      check: (b) => doCheck(b),
      relay: (b) => doRelay(b),
      'to-vault': (b) => toVault(b),
      'clear-sel': () => { mem.selected.clear(); renderResults(); },
      copy: async (b) => {
        const r = mem.results.find((x) => x.id === b.dataset.rid);
        if (!r) return;
        await copyText(r.password ? `${r.title}\n${r.url}\n提取码：${r.password}` : `${r.title}\n${r.url}`);
        toast('链接已复制', panInfo(r.provider).name, 'ok', 1800);
      },
    });

    el.addEventListener('change', (e) => {
      const t = e.target;
      if (t.matches('[data-act="pick"]')) {
        const id = t.dataset.rid;
        t.checked ? mem.selected.add(id) : mem.selected.delete(id);
        t.closest('.list-row')?.classList.toggle('selected', t.checked);
        const list = visibleResults();
        const all = el.querySelector('[data-act="pick-all"]');
        if (all) {
          const every = list.every((r) => mem.selected.has(r.id));
          all.checked = every;
          all.indeterminate = !every && list.some((r) => mem.selected.has(r.id));
        }
        const chk = el.querySelector('[data-act="check"]');
        if (chk) chk.innerHTML = `${icon('activity', 'sm')}${mem.selected.size ? `测活选中 ${mem.selected.size}` : '全部测活'}`;
        renderDock();
      } else if (t.matches('[data-act="pick-all"]')) {
        const list = visibleResults();
        if (t.checked) list.forEach((r) => mem.selected.add(r.id));
        else list.forEach((r) => mem.selected.delete(r.id));
        renderResults();
      } else if (t.name === 'relay-target') {
        mem.targets = readChecks(dockEl, 'relay-target');
      } else if (t.matches('[data-cold]')) {
        mem.cold = t.checked;
      }
    });

    const onKey = (e) => {
      if (e.key === '/' && !/input|textarea|select/i.test(document.activeElement?.tagName || '')) { e.preventDefault(); input.focus(); }
    };
    document.addEventListener('keydown', onKey);
    const offVault = ctx.bus.on('vault', () => renderDock());

    renderResults();
    loadSources();
    if (!mem.query && window.innerWidth > 900) setTimeout(() => input.focus({ preventScroll: true }), 80);

    return {
      unmount() { off(); offVault(); document.removeEventListener('keydown', onKey); },
      refresh() { loadSources(); },
    };
  },
};
