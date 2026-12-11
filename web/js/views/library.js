/**
 * 工作舱 03 · 多盘资料库 & 推广分发（SyncPan 风格）
 */
import { get, post, patch, del, asList, refreshAllLibraryIndexApi } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, panTag, empty, checkbox, copyText, openModal, confirmDialog, debounce, badge, formData } from '../ui.js';
import { CATEGORIES, FILTER_PANS, catInfo, panInfo, panId, pick, linkStatus, fmtRel, fmtBytes } from '../domain.js';
import { persist } from '../store.js';
import { openPromoStudioModal, mountAutopostPane } from '../promo-studio.js';
import { triggerExternalPush } from '../push-targets.js';

const TEN_GB_BYTES = 10 * 1024 ** 3;
const EIGHT_HUNDRED_MB_BYTES = 800 * 1024 ** 2;

const mem = {
  subtab: 'library',
  q: '',
  category: 'all',
  pan: '',
  status: 'all',
  view: persist.get('heyang-pan.libraryView', 'cards'),
  items: [],
  total: 0,
  selected: new Set(),
  expandedSubItems: new Set(),
  loaded: false,
};

function normLink(l) {
  const reason = String(pick(l, 'lastReason', 'reason', 'checkReason', 'failReason', 'lastError', 'error') || '');
  const detailMessage = String(pick(l, 'detailMessage', 'message') || '');
  const rawStatus = pick(l, 'checkStatus', 'status', 'linkStatus');
  const rawStatusLow = String(rawStatus ?? '').toLowerCase();
  const remotePath = String(pick(l, 'remotePath', 'remote_path', 'path') || '');
  const savedNoShare = Boolean(l.savedNoShare || rawStatusLow === 'saved_no_share' || reason === 'saved_no_share_need_realname');
  const sourceDeleted = !savedNoShare && Boolean(l.sourceDeleted || reason === 'source_file_deleted_or_empty' || /原文件已.*删|分享.*为空/.test(detailMessage));
  const status = savedNoShare
    ? 'saved_no_share'
    : (l.isVoid || sourceDeleted)
      ? 'dead'
      : rawStatus ?? (l.alive === true ? 'alive' : l.alive === false ? 'dead' : undefined);
  return {
    id: pick(l, 'id'),
    provider: panId(pick(l, 'provider', 'pan', 'cloud') || ''),
    url: pick(l, 'shareUrl', 'url', 'link') || '',
    remotePath,
    passcode: pick(l, 'passcode', 'password', 'pwd') || '',
    clipboardToken: String(pick(l, 'clipboardToken', 'clipboard_token') || ''),
    status,
    reason,
    savedNoShare,
    sourceDeleted,
    detailMessage,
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
  const deadLinks = links.filter((l) => !l.savedNoShare && linkStatus(l.status).cls === 'danger');
  const savedNoShareLinks = links.filter((l) => l.savedNoShare);
  const needsPwdLinks = links.filter(
    (l) => !l.savedNoShare && ['needs_pwd', 'locked', 'need_pwd'].includes(String(l.status || '').toLowerCase())
  );
  const aliveLinks = links.filter(
    (l) => !l.savedNoShare && String(l.status || '').toLowerCase() !== 'needs_pwd' && linkStatus(l.status).cls === 'ok'
  );
  const dead = deadLinks.length;
  const needsPwdCount = Number(pick(x, 'needsPwdLinkCount', 'needs_pwd_count') ?? needsPwdLinks.length);
  const aliveCount = Number(pick(x, 'aliveLinkCount', 'alive_count') ?? aliveLinks.length);
  const sourceDeletedLinks = deadLinks.filter((l) => l.sourceDeleted);
  const allLinksDead = links.length > 0 && savedNoShareLinks.length === 0 && dead === links.length;
  const aliasesRaw = pick(x, 'aliases', 'alias');
  const subItemsRaw = pick(x, 'subItems', 'sub_items');
  const subItems = Array.isArray(subItemsRaw)
    ? subItemsRaw.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const sizeBytes = Math.max(0, Number(pick(x, 'sizeBytes', 'size_bytes') || 0));
  const rawSizeText = String(pick(x, 'sizeText', 'size_text') || '').trim();
  const sizeText = rawSizeText || (sizeBytes > 0 ? fmtBytes(sizeBytes) : '');
  const subItemsCount = Number(pick(x, 'subItemsCount', 'collectionCount') ?? subItems.length);
  const matchedSubItem = String(pick(x, 'matchedSubItem', 'matched_sub_item') || '').trim();
  const isCollectionMatch = Boolean(pick(x, 'isCollectionMatch', 'is_collection_match'));
  return {
    raw: x,
    id: String(x.id),
    title: String(pick(x, 'title', 'name') || '未命名资料'),
    category: pick(x, 'category') || 'other',
    aliases: Array.isArray(aliasesRaw) ? aliasesRaw : aliasesRaw ? String(aliasesRaw).split(/[,，、]/).map((s) => s.trim()).filter(Boolean) : [],
    subItems,
    subItemsCount,
    collectionCount: subItemsCount,
    sizeBytes,
    sizeText,
    isHighConvertCollection: sizeBytes >= TEN_GB_BYTES,
    below800MbWarning: Boolean(x.below800MbWarning ?? (sizeBytes > 0 && sizeBytes < EIGHT_HUNDRED_MB_BYTES)),
    matchedSubItem,
    isCollectionMatch,
    tags: Array.isArray(x.tags) ? x.tags : [],
    links,
    dead,
    needsPwdCount,
    aliveCount,
    savedNoShareCount: savedNoShareLinks.length,
    sourceDeletedCount: sourceDeletedLinks.length,
    allLinksDead,
    deadSummary: sourceDeletedLinks.length
      ? `${sourceDeletedLinks.map((l) => panInfo(l.provider).short).join('、')}原文件已删或分享为空`
      : deadLinks.length
        ? `${deadLinks.map((l) => panInfo(l.provider).short).join('、')}链接已失效`
        : '',
    coldState,
    isDemo: Boolean(pick(x, 'isDemo', 'is_demo', 'demo')),
    updatedAt: pick(x, 'updatedAt', 'updated_at', 'createdAt'),
    note: pick(x, 'summary', 'note', 'description') || '',
  };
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
    let autopostInst = null;
    let loadAbortCtrl = null;
    let loadSeq = 0;

    el.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">${icon('library', 'sm')}Bay 03 · Library &amp; Distribution</div>
          <h1 class="view-title">多盘资料库 · 宣发与群推</h1>
          <p class="view-desc">每份资料聚合多网盘分享链，实时死链预警与 Google Drive 冷备状态一目了然；内置 9 大平台高定排版模板工坊与合规群机器人定时推送队列。</p>
        </div>
        <div class="view-actions">
          <div class="seg" data-lib-subtab role="tablist" aria-label="资料库子板块">
            <button type="button" role="tab" data-sub="library" aria-pressed="${mem.subtab === 'library'}">${icon('library', 'sm')}多盘资料库</button>
            <button type="button" role="tab" data-sub="autopost" aria-pressed="${mem.subtab === 'autopost'}">${icon('send', 'sm')}合规群机器人定时推送</button>
          </div>
          <button type="button" class="btn" data-act="import">${icon('importIco', 'sm')}批量导入</button>
          <button type="button" class="btn" data-act="export">${icon('exportIco', 'sm')}导出</button>
          <button type="button" class="btn secondary" data-act="check-all">${icon('activity', 'sm')}一键批量测活</button>
          <button type="button" class="btn secondary" data-act="refresh-all-index" title="为历史老资料全层递归补全内层子作品索引，并可选同步推送至聚合搜盘站">${icon('layers', 'sm')}批量刷新内层索引</button>
          <button type="button" class="btn ghost" data-act="cleanup-dead" data-cleanup-dead-btn title="一键清理原文件已删或全部链接失效的资料">${icon('broom', 'sm')}一键清理失效资料</button>
          <button type="button" class="btn ghost" data-act="monetize" title="开通右豹官方多网盘拉新推广资质">${icon('coins', 'sm')}拉新变现</button>
        </div>
      </div>
      <div data-pane-library ${mem.subtab === 'library' ? '' : 'hidden'}>
        <div data-stats></div>
        <div class="row mt" style="gap:10px">
          <div class="search-hero" style="flex:1;min-width:220px;padding:3px 4px 3px 12px;border-color:var(--line)">
            ${icon('search')}
            <input name="q" type="search" placeholder="按标题 / 别名 / 合集内层作品名 / 标签检索资料库" value="${esc(mem.q)}" style="height:34px;font-size:14px" aria-label="检索资料库" />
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
        <div data-dock></div>
      </div>
      <div data-pane-autopost ${mem.subtab === 'autopost' ? '' : 'hidden'}></div>`;

    const listEl = el.querySelector('[data-list]');
    const statsEl = el.querySelector('[data-stats]');
    const dockEl = el.querySelector('[data-dock]');
    const libPane = el.querySelector('[data-pane-library]');
    const apPane = el.querySelector('[data-pane-autopost]');

    const switchSubtab = (sub) => {
      mem.subtab = sub === 'autopost' ? 'autopost' : 'library';
      el.querySelectorAll('[data-lib-subtab] [data-sub]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.sub === mem.subtab)));
      libPane.hidden = mem.subtab !== 'library';
      apPane.hidden = mem.subtab !== 'autopost';
      if (mem.subtab === 'autopost') {
        if (!autopostInst) autopostInst = mountAutopostPane(apPane, ctx);
        else autopostInst.reload();
      }
    };
    el.querySelector('[data-lib-subtab]').addEventListener('click', (e) => {
      const b = e.target.closest('[data-sub]');
      if (b) switchSubtab(b.dataset.sub);
    });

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
      const srcDel = items.reduce((s, it) => s + it.sourceDeletedCount, 0);
      const allDeadItems = items.filter((it) => it.allLinksDead);
      const cold = items.filter((it) => it.coldState === 'done').length;
      const demo = items.filter((it) => it.isDemo).length;
      statsEl.innerHTML = `<div class="stat-strip">
        <div class="stat"><div class="stat-k">${icon('library', 'sm')}资料总数</div><div class="stat-v">${mem.total || items.length}</div><div class="stat-foot">${demo ? `含演示数据 ${demo} 条` : '真实资料'}</div></div>
        <div class="stat"><div class="stat-k">${icon('link', 'sm')}已铺设链接</div><div class="stat-v">${links}</div><div class="stat-foot">覆盖 ${new Set(items.flatMap((it) => it.links.map((l) => l.provider))).size} 个网盘</div></div>
        <div class="stat"><div class="stat-k">${icon('alert', 'sm')}死链预警</div><div class="stat-v" style="color:${dead ? 'var(--danger)' : 'inherit'}">${dead}</div><div class="stat-foot">${srcDel ? `含 ${srcDel} 条原文件已删` : (dead ? '可一键补链或清理' : '链路健康')}</div></div>
        <div class="stat"><div class="stat-k">${icon('snow', 'sm')}冷备覆盖</div><div class="stat-v">${items.length ? Math.round((cold / items.length) * 100) : 0}<small>%</small></div><div class="stat-foot">Google Drive ${cold} 份</div></div>
      </div>`;
      const cleanBtn = el.querySelector('[data-cleanup-dead-btn]');
      if (cleanBtn) {
        const cnt = allDeadItems.length || items.filter((it) => it.dead > 0).length;
        cleanBtn.className = `btn ${allDeadItems.length ? 'danger' : dead ? 'warn' : 'ghost'}`;
        cleanBtn.innerHTML = `${icon('broom', 'sm')}一键清理失效资料${cnt ? ` (${cnt})` : ''}`;
      }
    }

    function savedNoShareMeta(l, info) {
      const sig = `${l.reason || ''} ${l.detailMessage || ''}`;
      if (/ext_forbidden|share_ext_forbidden|禁分享/i.test(sig)) {
        return {
          suffix: ' · 已存盘（禁分享后缀）',
          badgeText: '已存盘（禁分享后缀）',
          desc: `文件已安全存入您的 ${info.name}；该网盘官方禁止公开分享此类文件后缀（如 .zip/.rar/.exe）`,
        };
      }
      if (!l.reason || /realname|real_name|实名/i.test(sig)) {
        return {
          suffix: ' · 已存盘待实名',
          badgeText: '已存盘待实名',
          desc: `文件已成功存入您的 ${info.name}，完成 ${info.short} 实名认证后可补建公开分享链`,
        };
      }
      return {
        suffix: ' · 已存盘未建链',
        badgeText: '已存盘未建链',
        desc: `文件已安全存入您的 ${info.name}（建链未成功：${l.detailMessage || l.reason}）`,
      };
    }

    function pansHtml(it) {
      if (!it.links.length) return '<span class="muted small">尚未铺设链接</span>';
      return it.links.map((l) => {
        const info = panInfo(l.provider);
        if (l.savedNoShare) {
          const m = savedNoShareMeta(l, info);
          return panTag(l.provider, {
            savedNoShare: true,
            suffix: m.suffix,
            title: `${m.desc}${l.remotePath ? `（网盘目录：${l.remotePath}）` : ''}`,
          });
        }
        return panTag(l.provider, {
          dead: linkStatus(l.status).cls === 'danger',
          cold: l.provider === 'google',
          title: `${info.name} · ${l.sourceDeleted ? '原文件已删 / 分享为空' : linkStatus(l.status).text}${l.detailMessage ? `（${l.detailMessage}）` : ''}`,
        });
      }).join('');
    }

    function deadBadgeHtml(it) {
      if (it.sourceDeletedCount > 0) {
        return `<span class="badge danger" title="${esc(it.deadSummary || '原文件已从网盘删除或分享为空')}">${icon('alert', 'sm')}原文件已删${it.sourceDeletedCount > 1 ? ` ${it.sourceDeletedCount}` : ''}</span>`;
      }
      if (it.dead > 0) return badge(`死链 ${it.dead}`, 'danger');
      if (it.needsPwdCount > 0) {
        return badge(`需提取码${it.needsPwdCount > 1 ? ` ${it.needsPwdCount}` : ''}`, 'warn');
      }
      return badge('链路健康', 'ok');
    }

    function coldBadge(it) {
      if (it.coldState === 'done') return badge('已冷备', 'ok');
      if (it.coldState === 'pending') return badge('冷备中', 'accent live');
      return badge('未冷备', 'muted');
    }

    function resolveMatchedSubItem(it) {
      if (it.matchedSubItem) return it.matchedSubItem;
      const kw = mem.q.trim().toLowerCase();
      if (!kw || !it.subItems.length) return '';
      return it.subItems.find((s) => s.toLowerCase().includes(kw)) || '';
    }

    function collectionMetaRowHtml(it) {
      const hasSub = it.subItems.length > 0;
      const hasSize = Boolean(it.sizeText);
      const matchedSub = resolveMatchedSubItem(it);
      const hasMatch = Boolean(matchedSub);
      if (!hasSub && !hasSize && !hasMatch) return '';
      const expanded = mem.expandedSubItems.has(it.id);
      return `<div class="row" style="gap:6px;flex-wrap:wrap;margin-top:6px" data-col-bar="${esc(it.id)}">
        ${hasMatch ? `<span class="badge accent plain lib-sub-match-badge" data-col-match="${esc(it.id)}"></span>` : ''}
        ${hasSub ? `<button type="button" class="badge accent plain" data-act="toggle-subitems" data-iid="${esc(it.id)}" aria-expanded="${expanded}" style="cursor:pointer" title="不限体积、全层深度递归索引所有子目录与作品名；点击展开或收起清单">${icon('layers', 'sm')}<span>内层索引 ${it.subItems.length} 项${hasSize ? ` · ${esc(it.sizeText)}` : ''}</span></button>` : (hasSize ? `<span class="badge muted plain">${esc(it.sizeText)}</span>` : '')}
        ${it.isHighConvertCollection ? `<span class="badge ok plain" title="单包容量达到或超过 10GB，更利于网盘拉新与会员转化">≥10GB 高转化合集</span>` : ''}
        ${it.below800MbWarning ? `<span class="badge warn plain" title="体积低于 800MB 会员分成门槛，建议拼包扩容至 >800MB 吃满 30%~35% 会员分成">&lt;800MB 建议拼包提分成</span>` : ''}
      </div>
      ${hasSub && expanded ? `<div data-subitems-drawer="${esc(it.id)}" style="margin-top:8px;padding:10px 12px;border:1px solid var(--line);border-radius:var(--radius);background:var(--surface-2,var(--bg-2,transparent))"></div>` : ''}`;
    }

    /** 使用纯 DOM + textContent 填充命中条与合集内层作品展开面板，杜绝 XSS 风险 */
    function hydrateCollectionDrawers(list) {
      const byId = new Map(list.map((it) => [it.id, it]));
      listEl.querySelectorAll('[data-col-match]').forEach((elMatch) => {
        const it = byId.get(elMatch.dataset.colMatch);
        if (!it) return;
        const matchedSub = resolveMatchedSubItem(it);
        if (!matchedSub) return;
        elMatch.textContent = '';
        const icoSpan = document.createElement('span');
        icoSpan.innerHTML = icon('search', 'sm');
        elMatch.appendChild(icoSpan);
        const txtSpan = document.createElement('span');
        txtSpan.className = 'lib-sub-match-text';
        txtSpan.textContent = `命中内层：${matchedSub}`;
        elMatch.appendChild(txtSpan);
        elMatch.title = `命中内层：${matchedSub}`;
      });
      listEl.querySelectorAll('[data-subitems-drawer]').forEach((drawer) => {
        const it = byId.get(drawer.dataset.subitemsDrawer);
        if (!it) return;
        drawer.textContent = '';

        const head = document.createElement('div');
        head.className = 'row between';
        head.style.gap = '8px';
        head.style.flexWrap = 'wrap';
        head.style.marginBottom = '8px';

        const titleSpan = document.createElement('span');
        titleSpan.className = 'tiny muted';
        titleSpan.textContent = `全层深度递归索引（不限体积 · 共 ${it.subItems.length} 项${it.sizeText ? ` · ${it.sizeText}` : ''}）`;
        head.appendChild(titleSpan);

        const acts = document.createElement('div');
        acts.className = 'row';
        acts.style.gap = '6px';

        const refreshBtn = document.createElement('button');
        refreshBtn.type = 'button';
        refreshBtn.className = 'btn xs ghost';
        refreshBtn.dataset.act = 'refresh-index';
        refreshBtn.dataset.iid = it.id;
        const rIco = document.createElement('span');
        rIco.innerHTML = icon('refresh', 'sm');
        refreshBtn.appendChild(rIco);
        refreshBtn.appendChild(document.createTextNode('刷新内层索引'));
        acts.appendChild(refreshBtn);

        const pushBtn = document.createElement('button');
        pushBtn.type = 'button';
        pushBtn.className = 'btn xs';
        pushBtn.dataset.act = 'handoff-one';
        pushBtn.dataset.iid = it.id;
        const pIco = document.createElement('span');
        pIco.innerHTML = icon('send', 'sm');
        pushBtn.appendChild(pIco);
        pushBtn.appendChild(document.createTextNode('推送至聚合站'));
        acts.appendChild(pushBtn);

        head.appendChild(acts);
        drawer.appendChild(head);

        const chipWrap = document.createElement('div');
        chipWrap.className = 'row';
        chipWrap.style.gap = '6px';
        chipWrap.style.flexWrap = 'wrap';
        chipWrap.style.maxHeight = '168px';
        chipWrap.style.overflowY = 'auto';

        const maxShow = 80;
        const kwLow = mem.q.trim().toLowerCase();
        const slice = it.subItems.slice(0, maxShow);
        for (const subName of slice) {
          const chip = document.createElement('span');
          const isHit = kwLow && subName.toLowerCase().includes(kwLow);
          chip.className = isHit ? 'badge accent' : 'badge muted plain';
          chip.style.maxWidth = '240px';
          chip.style.overflow = 'hidden';
          chip.style.textOverflow = 'ellipsis';
          chip.style.whiteSpace = 'nowrap';
          chip.title = subName;
          chip.textContent = subName;
          chipWrap.appendChild(chip);
        }
        if (it.subItems.length > maxShow) {
          const more = document.createElement('span');
          more.className = 'tiny muted';
          more.textContent = `其余 ${it.subItems.length - maxShow} 项可在详情中查看`;
          chipWrap.appendChild(more);
        }
        drawer.appendChild(chipWrap);
      });
    }

    function cardHtml(it) {
      const c = catInfo(it.category);
      const sel = mem.selected.has(it.id);
      return `<article class="res-card ${sel ? 'selected' : ''} ${it.allLinksDead ? 'is-all-dead' : ''}" data-iid="${esc(it.id)}">
        ${checkbox({ checked: sel, attrs: `data-pick="${esc(it.id)}"`, label: `选择 ${it.title}` })}
        <div class="rc-top">
          <div class="file-ico c-${esc(c.id)}">${icon(c.icon)}</div>
          <div style="min-width:0;padding-right:22px">
            <button class="rc-title" data-act="detail" data-iid="${esc(it.id)}" style="text-align:left">${esc(it.title)}</button>
            <div class="row-meta"><span>${esc(c.name)}</span>${it.isDemo ? '<span class="badge plain warn">演示</span>' : ''}${it.updatedAt ? `<span>${esc(fmtRel(it.updatedAt))}</span>` : ''}</div>
          </div>
        </div>
        ${collectionMetaRowHtml(it)}
        ${it.aliases.length && !it.subItems.length ? `<div class="row-meta">${icon('tag', 'sm')}<span class="ellipsis">${esc(it.aliases.join(' / '))}</span></div>` : ''}
        <div class="rc-pans">${pansHtml(it)}</div>
        <div class="rc-foot">
          <div class="rc-foot-badges">
            ${deadBadgeHtml(it)}
            ${coldBadge(it)}
          </div>
          <div class="rc-foot-ops">
            ${it.dead ? `<button type="button" class="btn xs warn" data-act="heal" data-iid="${esc(it.id)}">${icon('heal', 'sm')}补链</button>` : ''}
            <button type="button" class="icon-btn sm bare" data-act="refresh-index" data-iid="${esc(it.id)}" title="全层深度递归刷新所有子目录与作品名索引（不限体积）" aria-label="刷新内层索引">${icon('refresh', 'sm')}</button>
            <button type="button" class="icon-btn sm bare" data-act="promo-one" data-iid="${esc(it.id)}" title="打开爆款推广文案工坊" aria-label="打开爆款推广文案工坊">${icon('wand', 'sm')}</button>
            <button type="button" class="icon-btn sm bare" data-act="detail" data-iid="${esc(it.id)}" title="编辑资料" aria-label="编辑资料">${icon('sliders', 'sm')}</button>
            <button type="button" class="icon-btn sm bare" data-act="handoff-one" data-iid="${esc(it.id)}" title="推送外部站点（支持自定义 Webhook / 聚合搜盘站 / 禾杨 OPC）" aria-label="推送外部站点">${icon('send', 'sm')}</button>
            <button type="button" class="icon-btn sm bare" data-act="remove" data-iid="${esc(it.id)}" title="删除资料" aria-label="删除资料">${icon('trash', 'sm')}</button>
          </div>
        </div>
      </article>`;
    }

    function tableHtml(list) {
      const allSel = list.length && list.every((it) => mem.selected.has(it.id));
      return `<div class="panel"><div class="tbl-wrap" style="max-height:none"><table class="tbl">
        <thead><tr>
          <th style="width:36px">${checkbox({ checked: allSel, attrs: 'data-pick-all', label: '全选' })}</th>
          <th>资料</th><th>品类</th><th>已铺设网盘</th><th>健康态</th><th>冷备</th><th>更新</th><th style="text-align:right">操作</th>
        </tr></thead>
        <tbody>${list.map((it) => `<tr data-iid="${esc(it.id)}">
          <td>${checkbox({ checked: mem.selected.has(it.id), attrs: `data-pick="${esc(it.id)}"`, label: '选择' })}</td>
          <td style="max-width:340px">
            <button class="row-title" data-act="detail" data-iid="${esc(it.id)}" style="text-align:left;max-width:100%">${esc(it.title)}</button>
            ${collectionMetaRowHtml(it)}
            ${it.aliases.length && !it.subItems.length ? `<div class="tiny muted ellipsis">${esc(it.aliases.join(' / '))}</div>` : ''}
          </td>
          <td><span class="small">${esc(catInfo(it.category).name)}</span>${it.isDemo ? ' <span class="badge plain warn">演示</span>' : ''}</td>
          <td><div class="row" style="gap:4px">${pansHtml(it)}</div></td>
          <td>${deadBadgeHtml(it)}</td>
          <td>${coldBadge(it)}</td>
          <td class="small muted">${esc(fmtRel(it.updatedAt))}</td>
          <td style="text-align:right;white-space:nowrap">
            ${it.dead ? `<button type="button" class="btn xs warn" data-act="heal" data-iid="${esc(it.id)}">${icon('heal', 'sm')}补链</button>` : ''}
            <button type="button" class="icon-btn sm bare" data-act="refresh-index" data-iid="${esc(it.id)}" title="刷新内层索引" aria-label="刷新内层索引">${icon('refresh', 'sm')}</button>
            <button type="button" class="icon-btn sm bare" data-act="promo-one" data-iid="${esc(it.id)}" title="打开爆款推广文案工坊" aria-label="打开爆款推广文案工坊">${icon('wand', 'sm')}</button>
            <button type="button" class="icon-btn sm bare" data-act="detail" data-iid="${esc(it.id)}" title="编辑" aria-label="编辑">${icon('sliders', 'sm')}</button>
            <button type="button" class="icon-btn sm bare" data-act="handoff-one" data-iid="${esc(it.id)}" title="推送外部站点（支持自定义 Webhook / 聚合搜盘站 / 禾杨 OPC）" aria-label="推送外部站点">${icon('send', 'sm')}</button>
            <button type="button" class="icon-btn sm bare" data-act="remove" data-iid="${esc(it.id)}" title="删除" aria-label="删除">${icon('trash', 'sm')}</button>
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
      const deadItemsInView = mem.status === 'dead' ? list : [];
      const deadAlertBar = mem.status === 'dead' && deadItemsInView.length
        ? `<div class="notice danger mb-s">${icon('alert')}<div style="flex:1;min-width:0"><b>当前筛选出 ${deadItemsInView.length} 份含死链或原文件已删的资料</b><div class="small mt-s">可逐条点「补链」自动换链，或点击右侧「一键清理失效资料」批量清理全失效条目。</div></div><button type="button" class="btn sm danger" data-act="cleanup-dead">${icon('broom', 'sm')}一键清理失效资料</button></div>`
        : '';
      if (!list.length) {
        listEl.innerHTML = `<div class="panel"><div class="panel-body">${mem.items.length
          ? empty({ ic: 'filter', title: '没有符合筛选条件的资料', desc: '调整关键词、品类、网盘或状态筛选试试。' })
          : empty({ ic: 'library', title: '资料库还是空的', desc: '在「搜盘换链」中一键转存后会自动入库，也可以批量粘贴链接文本 / CSV / JSON 导入。', action: `<div class="row" style="justify-content:center"><button class="btn primary" data-act="import">${icon('importIco', 'sm')}批量导入链接</button><button class="btn ghost" data-act="go-pool">${icon('database', 'sm')}加载演示数据</button></div>` })}</div></div>`;
      } else {
        listEl.innerHTML = deadAlertBar + (mem.view === 'table' ? tableHtml(list) : `<div class="card-wall">${list.map(cardHtml).join('')}</div>`);
        hydrateCollectionDrawers(list);
      }
      renderDock();
    }

    function renderDock() {
      const n = mem.selected.size;
      if (!n) { dockEl.innerHTML = ''; return; }
      dockEl.innerHTML = `<div class="dock">
        <div class="dock-count"><b>${n}</b>份资料已选</div>
        <span class="spacer"></span>
        <button class="btn ghost sm" data-act="clear-sel">取消选择</button>
        <button class="btn sm" data-act="check-sel">${icon('activity', 'sm')}批量测活</button>
        <button class="btn sm" data-act="handoff-sel" title="推送外部站点（支持自定义 Webhook / 禾杨 OPC / 自建站）">${icon('send', 'sm')}推送外部站点</button>
        <button class="btn sm danger" data-act="remove-sel">${icon('trash', 'sm')}删除</button>
        <button class="btn primary" data-act="promo-sel">${icon('wand', 'sm')}生成多盘推广文案并复制</button>
      </div>`;
    }

    async function load() {
      loadSeq += 1;
      const mySeq = loadSeq;
      if (loadAbortCtrl) {
        try { loadAbortCtrl.abort(); } catch { /* 忽略 */ }
      }
      const ctrl = new AbortController();
      loadAbortCtrl = ctrl;
      loading = true;
      if (!mem.loaded) render();
      try {
        const res = await get('/library', { q: mem.q || undefined, query: mem.q || undefined, category: mem.category !== 'all' ? mem.category : undefined, limit: 500 }, { signal: ctrl.signal });
        if (mySeq !== loadSeq || ctrl.signal.aborted) return;
        mem.items = asList(res, 'items', 'library').map(normItem);
        mem.total = Number(pick(res, 'total', 'count') || mem.items.length);
        mem.loaded = true;
        const ids = new Set(mem.items.map((x) => x.id));
        for (const id of [...mem.selected]) if (!ids.has(id)) mem.selected.delete(id);
      } catch (err) {
        if (mySeq !== loadSeq || ctrl.signal.aborted) return;
        if (!mem.loaded) listEl.innerHTML = `<div class="panel"><div class="panel-body">${empty({ ic: 'alert', title: '资料库读取失败', desc: err.message })}</div></div>`;
        loading = false;
        return;
      }
      if (mySeq !== loadSeq) return;
      loading = false;
      render();
    }

    const findItem = (id) => mem.items.find((x) => x.id === id);

    /* ---------- 9 大平台高定排版模板工坊 ---------- */
    function promo(items) {
      if (!items || !items.length) { toast('请先选择至少 1 份资料', '', 'warn'); return; }
      openPromoStudioModal(items, ctx);
    }

    async function refreshItemIndex(it, btn, { onUpdated } = {}) {
      ctx.pulse({ kind: 'check', strength: 2 });
      await busy(btn, async () => {
        try {
          const res = await post(`/library/${encodeURIComponent(it.id)}/refresh-index`, {}, { timeout: 90000, allowFail: true });
          if (!res || res.ok === false) {
            toast('刷新内层索引未成功', res?.message || '请确认源目录或公开分享链接可访问', 'warn', 4200);
            return;
          }
          const cnt = Number(pick(res, 'subItemsCount', 'collectionCount') || 0);
          toast('内层索引已刷新', res.message || `共收录 ${cnt} 项内层作品`, 'ok', 4200);
          if (cnt > 0) mem.expandedSubItems.add(it.id);
          await load();
          if (typeof onUpdated === 'function') onUpdated(res);
        } catch (err) { toastError(err, '刷新内层索引失败'); }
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
            <label class="field">
              <span>合集内层子作品清单（不限体积、全层深度递归索引所有子目录与作品名，每行一项${it.sizeText ? ` · 容量 ${esc(it.sizeText)}` : ''}）</span>
              <textarea class="textarea" name="subItems" rows="5" placeholder="每行填写一个内层作品名，如：&#10;吞噬星空&#10;万妖图录传&#10;凡人修仙传"></textarea>
            </label>
          </form>
          <div class="section-label">${icon('link', 'sm')}多盘链接 · ${it.links.length}</div>
          ${it.links.length ? `<div class="list" style="border:1px solid var(--line);border-radius:var(--radius)">${it.links.map((l) => {
            const info = panInfo(l.provider);
            const sm = l.savedNoShare ? savedNoShareMeta(l, info) : null;
            return `<div class="list-row" style="padding:9px 12px">
            ${panTag(l.provider, { cold: l.provider === 'google', savedNoShare: l.savedNoShare })}
            <div style="min-width:0"><div class="mono small ellipsis" title="${esc(l.url || l.remotePath)}">${esc(l.url || (l.savedNoShare ? `已存盘目录：${l.remotePath || '/HeyangPan_Published'}` : '（私有冷备，无公开链接）'))}</div><div class="row-meta">${l.passcode ? `<span class="mono">提取码 ${esc(l.passcode)}</span>` : ''}${l.clipboardToken ? `<span class="mono" title="${esc(l.clipboardToken)}">中文口令已提取</span>` : ''}${sm ? `<span>${esc(sm.desc)}</span>` : ''}${l.sourceDeleted ? `<span style="color:var(--danger);font-weight:600">原文件已从网盘删除或分享为空</span>` : ''}${l.checkedAt ? `<span>${esc(fmtRel(l.checkedAt))}测活</span>` : ''}</div></div>
            <div class="row-side">${l.sourceDeleted ? badge('原文件已删', 'danger') : sm ? badge(sm.badgeText, 'muted plain') : badge(linkStatus(l.status).text, linkStatus(l.status).cls)}${l.clipboardToken ? `<button class="btn xs ghost" data-copy="${esc(l.clipboardToken)}" title="复制中文剪贴板口令（抖音/小红书直接发）">${icon('copy', 'sm')}复制口令</button>` : ''}${l.url ? `<button class="icon-btn sm bare" data-copy="${esc(l.url + (l.passcode ? ` 提取码：${l.passcode}` : ''))}" title="复制分享链接" aria-label="复制分享链接">${icon('copy', 'sm')}</button>` : ''}</div>
          </div>`;
          }).join('')}</div>` : '<div class="muted small">尚未铺设任何链接</div>'}`,
        foot: `<button type="button" class="btn danger" data-del>${icon('trash', 'sm')}删除</button><button type="button" class="btn ghost" data-refresh-idx title="重新扫描源目录或免登录钻取分享树刷新合集内层作品清单">${icon('refresh', 'sm')}刷新内层索引</button><button type="button" class="btn ghost" data-handoff title="推送外部站点（支持自定义 Webhook / 聚合搜盘站 / 禾杨 OPC）">${icon('send', 'sm')}推送至聚合站</button><span class="spacer"></span>${it.dead ? `<button type="button" class="btn warn" data-heal>${icon('heal', 'sm')}一键补链</button>` : ''}<button type="button" class="btn ghost" data-close>关闭</button><button type="button" class="btn primary" data-save>${icon('check', 'sm')}保存</button>`,
        onMount: (m, close) => {
          const subTextarea = m.querySelector('textarea[name=subItems]');
          if (subTextarea) subTextarea.value = it.subItems.join('\n');
          m.addEventListener('click', async (e) => {
            const c = e.target.closest('[data-copy]');
            if (c) { await copyText(c.dataset.copy); toast('已复制', '', 'ok', 1500); }
          });
          m.querySelector('[data-save]').addEventListener('click', (e) => busy(e.currentTarget, async () => {
            const d = formData(m.querySelector('[data-edit]'));
            const subItems = String(subTextarea?.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            try {
              await patch(`/library/${encodeURIComponent(it.id)}`, {
                title: d.title,
                category: d.category,
                aliases: d.aliases.split(/[,，、]/).map((s) => s.trim()).filter(Boolean),
                subItems,
              });
              toast('已保存', d.title, 'ok');
              close();
              load();
            } catch (err) { toastError(err, '保存失败'); }
          }));
          m.querySelector('[data-del]').addEventListener('click', async () => { if (await removeItems([it])) close(); });
          m.querySelector('[data-refresh-idx]').addEventListener('click', (e) => refreshItemIndex(it, e.currentTarget, {
            onUpdated: (res) => {
              if (subTextarea && Array.isArray(res?.subItems)) subTextarea.value = res.subItems.join('\n');
            },
          }));
          m.querySelector('[data-handoff]').addEventListener('click', (e) => handoff([it], e.currentTarget));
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
          const healedArr = asList(res, 'healed');
          const zeroTrafficCnt = healedArr.filter((h) => h && (h.zeroTraffic || h.via === 'same_disk_cloud_self_heal' || h.scheme === 'same_disk_zero_traffic_self_heal')).length;
          const pushSynced = Boolean(res?.hubPushReceipt?.ok || res?.autoPush?.ok);
          const okDetail = zeroTrafficCnt
            ? `0 流量同盘秒级自愈 ${zeroTrafficCnt} 条（共补齐 ${n} 条）${pushSynced ? ' · 已自动回推聚合搜盘站' : ''}`
            : `成功补齐 ${n} 条链接${pushSynced ? ' · 已自动回推聚合搜盘站' : ''}`;
          toast(n ? '吞链自愈 / 补链完成' : '补链未成功', n ? okDetail : (pick(res, 'message') || (fails[0] && fails[0].message) || '号池中暂无可用账号或源链接均已失效'), n ? 'ok' : 'warn');
          load();
          ctx.refreshTasks();
        } catch (err) { toastError(err, '补链失败'); }
      });
    }

    function openRefreshAllIndexModal() {
      const totalKnown = mem.total || mem.items.length;
      const emptyIdxCount = mem.items.filter((it) => !it.subItems.length).length;
      openModal({
        title: '批量刷新全库内层索引',
        icon: 'layers',
        wide: true,
        body: `
          <form class="stack" data-rai-form autocomplete="off">
            <div class="notice">
              ${icon('layers')}
              <div>为资料库历史老资料<b>不限体积、全层深度递归</b>扫描源目录或公开分享树，补全内层全部子目录与作品名索引（如深层嵌套文件夹内的细分工具与剧集），并同步计算准确体积，便于全库与聚合站精准命中内层作品。</div>
            </div>
            <div class="lib-rai-stats">
              <span class="badge muted plain">当前资料 ${totalKnown} 条</span>
              ${emptyIdxCount > 0 ? `<span class="badge warn plain">待补全内层索引 ${emptyIdxCount} 条</span>` : '<span class="badge ok plain">全部资料均可重新深度刷新</span>'}
            </div>
            <div class="stack" style="gap:10px;padding-top:2px">
              <label class="lib-rai-check">
                <input type="checkbox" name="syncPushTargets" checked />
                <div class="lib-rai-check-body">
                  <div class="lib-rai-check-title">刷新完成后同步推送至已启用的聚合搜盘站（如禾杨智绘·聚合搜盘）</div>
                  <div class="tiny muted">自动将最新补全的内层子作品清单同步更新至线上聚合站，搜任意内层作品即可直达合集</div>
                </div>
              </label>
              <label class="lib-rai-check">
                <input type="checkbox" name="onlyEmpty" />
                <div class="lib-rai-check-body">
                  <div class="lib-rai-check-title">仅刷新尚无内层索引的历史老资料</div>
                  <div class="tiny muted">勾选后跳过已有内层索引的条目，可大幅加快补齐速度；取消勾选将全量重扫全部资料</div>
                </div>
              </label>
            </div>
            <div data-rai-result></div>
          </form>`,
        foot: `<button type="button" class="btn ghost" data-close>关闭</button><button type="button" class="btn primary" data-rai-go>${icon('layers', 'sm')}立即批量刷新内层索引</button>`,
        onMount: (m, close) => {
          const goBtn = m.querySelector('[data-rai-go]');
          const resBox = m.querySelector('[data-rai-result]');
          const syncCb = m.querySelector('input[name=syncPushTargets]');
          const onlyEmptyCb = m.querySelector('input[name=onlyEmpty]');

          const renderProgressDom = () => {
            resBox.textContent = '';
            const box = document.createElement('div');
            box.className = 'lib-rai-progress';
            const spin = document.createElement('span');
            spin.className = 'fsb-ico is-spinning';
            spin.innerHTML = icon('refresh', 'sm');
            box.appendChild(spin);
            const col = document.createElement('div');
            col.className = 'stack';
            col.style.gap = '4px';
            const t1 = document.createElement('div');
            t1.className = 'small';
            t1.style.fontWeight = '600';
            t1.textContent = '正在全层深度递归扫描资料库内层作品并计算体积…';
            const t2 = document.createElement('div');
            t2.className = 'tiny muted';
            t2.textContent = syncCb?.checked
              ? '完成后将自动同步推送至已启用的聚合搜盘站，请耐心等待数十秒。'
              : '请耐心等待全层递归扫描完成，期间切勿关闭本机服务。';
            col.appendChild(t1);
            col.appendChild(t2);
            box.appendChild(col);
            resBox.appendChild(box);
          };

          const renderResultDom = (res, wantSync) => {
            resBox.textContent = '';
            const total = Number(pick(res, 'total', 'totalCount') ?? 0);
            const refreshed = Number(pick(res, 'refreshed', 'refreshedCount', 'updated', 'succeeded') ?? 0);
            const totalSubItems = Number(pick(res, 'totalSubItems', 'subItemsTotal', 'indexedSubItems') ?? 0);
            const pushed = Number(pick(res, 'pushed', 'pushedCount', 'syncedCount') ?? 0);
            const failed = Number(pick(res, 'failed', 'failedCount') ?? 0);
            const details = asList(res, 'details', 'items', 'results');

            const wrap = document.createElement('div');
            wrap.className = 'stack mt-s';
            wrap.style.gap = '10px';

            const summaryNotice = document.createElement('div');
            summaryNotice.className = `notice ${failed > 0 && refreshed === 0 ? 'warn' : ''}`;
            const icoSpan = document.createElement('span');
            icoSpan.innerHTML = icon(failed > 0 && refreshed === 0 ? 'alert' : 'okCircle');
            summaryNotice.appendChild(icoSpan);

            const bodyDiv = document.createElement('div');
            const headB = document.createElement('b');
            const syncTail = wantSync ? (pushed > 0 ? `并同步聚合站（${pushed} 条）` : '并已执行聚合站同步') : '';
            headB.textContent = `已刷新 ${refreshed} 条资料、共索引 ${totalSubItems} 项内层作品${syncTail}`;
            bodyDiv.appendChild(headB);

            const subMeta = document.createElement('div');
            subMeta.className = 'tiny muted mt-s';
            const parts = [`扫描总计 ${total} 条`, `成功刷新 ${refreshed} 条`, `累计内层作品 ${totalSubItems} 项`];
            if (wantSync) parts.push(`同步聚合站 ${pushed} 条`);
            if (failed > 0) parts.push(`未命中/跳过 ${failed} 条`);
            subMeta.textContent = parts.join(' · ');
            bodyDiv.appendChild(subMeta);
            summaryNotice.appendChild(bodyDiv);
            wrap.appendChild(summaryNotice);

            if (details.length > 0) {
              const listBox = document.createElement('div');
              listBox.className = 'list lib-rai-detail-list';
              for (const d of details.slice(0, 30)) {
                const row = document.createElement('div');
                row.className = 'list-row';
                row.style.padding = '8px 12px';

                const dIco = document.createElement('div');
                dIco.className = 'file-ico sm';
                dIco.innerHTML = icon(d.ok === false ? 'alert' : 'layers', 'sm');
                row.appendChild(dIco);

                const mid = document.createElement('div');
                mid.style.minWidth = '0';
                const titleEl = document.createElement('div');
                titleEl.className = 'row-title';
                titleEl.textContent = String(d.title || d.name || d.id || '未命名资料');
                mid.appendChild(titleEl);

                const metaEl = document.createElement('div');
                metaEl.className = 'tiny muted';
                const cnt = Number(d.subItemsCount ?? d.count ?? (Array.isArray(d.subItems) ? d.subItems.length : 0));
                if (d.ok === false) {
                  metaEl.textContent = String(d.message || d.error || '未能获取内层清单');
                } else {
                  const segs = [`内层 ${cnt} 项`];
                  if (d.sizeText) segs.push(String(d.sizeText));
                  if (d.pushed) segs.push('已推聚合站');
                  metaEl.textContent = segs.join(' · ');
                }
                mid.appendChild(metaEl);
                row.appendChild(mid);

                const side = document.createElement('div');
                side.className = 'row-side';
                const stBadge = document.createElement('span');
                stBadge.className = `badge plain ${d.ok === false ? 'warn' : cnt > 0 ? 'ok' : 'muted'}`;
                stBadge.textContent = d.ok === false ? '跳过' : cnt > 0 ? `${cnt} 项` : '无子项';
                side.appendChild(stBadge);
                row.appendChild(side);

                listBox.appendChild(row);
              }
              if (details.length > 30) {
                const moreRow = document.createElement('div');
                moreRow.className = 'tiny muted';
                moreRow.style.padding = '8px 12px';
                moreRow.textContent = `其余 ${details.length - 30} 条已更新至资料库列表`;
                listBox.appendChild(moreRow);
              }
              wrap.appendChild(listBox);
            }

            resBox.appendChild(wrap);
          };

          const run = () => busy(goBtn, async () => {
            const syncPushTargets = Boolean(syncCb?.checked);
            const onlyEmpty = Boolean(onlyEmptyCb?.checked);
            ctx.pulse({ kind: 'check', strength: 3 });
            renderProgressDom();
            try {
              const res = await refreshAllLibraryIndexApi({ syncPushTargets, onlyEmpty });
              if (!res || res.ok === false) {
                const msg = String(res?.message || res?.error || '批量刷新内层索引未成功');
                resBox.textContent = '';
                const errNotice = document.createElement('div');
                errNotice.className = 'notice warn';
                const errIco = document.createElement('span');
                errIco.innerHTML = icon('alert');
                errNotice.appendChild(errIco);
                const errDiv = document.createElement('div');
                errDiv.textContent = msg;
                errNotice.appendChild(errDiv);
                resBox.appendChild(errNotice);
                toast('批量刷新内层索引未成功', msg, 'warn', 4600);
                return;
              }
              const refreshed = Number(pick(res, 'refreshed', 'refreshedCount', 'updated', 'succeeded') ?? 0);
              const totalSubItems = Number(pick(res, 'totalSubItems', 'subItemsTotal', 'indexedSubItems') ?? 0);
              const pushed = Number(pick(res, 'pushed', 'pushedCount', 'syncedCount') ?? 0);
              const toastSummary = syncPushTargets
                ? `已刷新 ${refreshed} 条资料、共索引 ${totalSubItems} 项内层作品并同步聚合站${pushed > 0 ? `（${pushed} 条）` : ''}`
                : `已刷新 ${refreshed} 条资料、共索引 ${totalSubItems} 项内层作品`;
              toast('全库内层索引刷新完成', toastSummary, 'ok', 5200);
              renderResultDom(res, syncPushTargets);
              await load();
              goBtn.innerHTML = `${icon('check', 'sm')}完成并关闭`;
              goBtn.onclick = () => close();
            } catch (err) {
              resBox.textContent = '';
              toastError(err, '批量刷新内层索引失败');
            }
          });
          goBtn.onclick = run;
        },
      });
    }

    async function checkItems(ids, btn) {
      ctx.pulse({ kind: 'check', strength: 3 });
      await busy(btn, async () => {
        try {
          const res = await post('/library/check-all', ids ? { itemIds: ids } : {}, { timeout: 300000 });
          const dead = Number(pick(res, 'deadCount', 'dead', 'summary.dead') ?? 0);
          const checked = pick(res, 'checkedCount', 'checked', 'total', 'summary.total');
          const srcDel = Number(pick(res, 'sourceDeletedCount', 'summary.sourceDeletedCount') ?? 0);
          const deadHint = srcDel > 0
            ? `，其中 ${srcDel} 条原文件已删或分享为空（可点「一键清理失效资料」）`
            : (dead > 0 ? `，失效 ${dead} 条` : '');
          toast('批量测活完成', checked !== undefined ? `检测 ${checked} 条链接${deadHint}` : (pick(res, 'message') || '测活已完成'), dead > 0 ? 'warn' : 'ok', 4800);
          load();
        } catch (err) { toastError(err, '批量测活失败'); }
      });
    }

    function openCleanupDeadModal() {
      const allDead = mem.items.filter((it) => it.allLinksDead);
      const partialDead = mem.items.filter((it) => it.dead > 0 && !it.allLinksDead);
      if (!allDead.length && !partialDead.length) {
        toast('暂无失效资料需要清理', '当前资料库全部链接健康，可先点击「一键批量测活」巡检', 'ok', 2800);
        return;
      }
      let mode = allDead.length ? 'delete_dead_items' : 'prune_dead_links';
      openModal({
        title: `一键清理失效资料 · 发现 ${allDead.length} 份全失效 / ${partialDead.length} 份部分死链`,
        icon: 'broom',
        wide: true,
        body: `
          <div class="stack" style="gap:12px">
            <div class="seg" data-cd-mode role="tablist" aria-label="清理模式">
              <button type="button" role="tab" data-m="delete_dead_items" aria-pressed="${mode === 'delete_dead_items'}" ${allDead.length ? '' : 'disabled'}>删除全部链接已失效的资料 (${allDead.length} 份)</button>
              <button type="button" role="tab" data-m="prune_dead_links" aria-pressed="${mode === 'prune_dead_links'}">仅剔除所有失效死链（保留有效备链）</button>
            </div>
            <div data-cd-preview></div>
            <div class="tiny muted">${icon('shield', 'sm')} 仅清理资料库中的失效记录，绝不会删除您网盘中任何文件，也绝不触碰私密隔离舱。</div>
          </div>`,
        foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn danger" data-cd-go>${icon('broom', 'sm')}确认执行清理</button>`,
        onMount: (m, close) => {
          const prevEl = m.querySelector('[data-cd-preview]');
          const goBtn = m.querySelector('[data-cd-go]');
          const renderList = () => {
            const targetList = mode === 'delete_dead_items' ? allDead : [...allDead, ...partialDead];
            if (!targetList.length) {
              prevEl.innerHTML = empty({ ic: 'okCircle', title: '此模式下没有需要清理的项目', desc: '请切换另一种清理模式。' });
              goBtn.disabled = true;
              return;
            }
            goBtn.disabled = false;
            goBtn.innerHTML = mode === 'delete_dead_items'
              ? `${icon('broom', 'sm')}确认清除 ${allDead.length} 份全失效资料`
              : `${icon('broom', 'sm')}确认剔除全部失效死链`;
            prevEl.innerHTML = `
              <div class="notice ${mode === 'delete_dead_items' ? 'danger' : 'warn'} mb-s">
                ${icon('alert')}
                <div>${mode === 'delete_dead_items'
                  ? `以下 <b>${allDead.length}</b> 份资料的全部网盘分享链均已失效（含原文件已从网盘删除或分享为空），确认后将从资料库干净清除：`
                  : `将从以下 <b>${targetList.length}</b> 份资料中剔除全部已失效的死链，完好的有效备用网盘链接会继续保留：`}</div>
              </div>
              <div class="list" style="max-height:280px;overflow-y:auto;border:1px solid var(--line);border-radius:var(--radius)">
                ${targetList.map((it) => `
                  <div class="list-row" style="padding:9px 12px">
                    <div class="file-ico">${icon('alert')}</div>
                    <div style="min-width:0;flex:1">
                      <div class="row-title">${esc(it.title)}</div>
                      <div class="row-meta" style="color:var(--danger)">${esc(it.deadSummary || `失效链接 ${it.dead} 条`)}</div>
                    </div>
                    <div class="row-side">${it.allLinksDead ? badge('全部失效', 'danger') : badge(`死链 ${it.dead}/${it.links.length}`, 'warn')}</div>
                  </div>`).join('')}
              </div>`;
          };
          m.querySelector('[data-cd-mode]').addEventListener('click', (e) => {
            const b = e.target.closest('[data-m]');
            if (!b || b.disabled) return;
            mode = b.dataset.m;
            m.querySelectorAll('[data-cd-mode] [data-m]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
            renderList();
          });
          goBtn.addEventListener('click', (e) => busy(e.currentTarget, async () => {
            try {
              const res = await post('/library/cleanup-dead', {
                mode,
                itemIds: mode === 'delete_dead_items' ? allDead.map((x) => x.id) : undefined,
              }, { timeout: 60000 });
              const rmItems = Number(pick(res, 'removedItemsCount', 'deletedItemsCount') ?? 0);
              const rmLinks = Number(pick(res, 'removedLinksCount', 'deletedLinksCount') ?? 0);
              for (const id of asList(res, 'removedItemIds')) mem.selected.delete(String(id));
              toast('失效资料清理完成', rmItems ? `已清除 ${rmItems} 份失效资料（含 ${rmLinks} 条死链）` : (rmLinks ? `已剔除 ${rmLinks} 条失效死链` : '清理已完成'), 'ok', 4200);
              close();
              load();
            } catch (err) { toastError(err, '清理失效资料失败'); }
          }));
          renderList();
        },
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
      await triggerExternalPush(items, ctx, btn, load);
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
        wide: true,
        body: `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(130px,1fr))">
          ${[['promo', '推广文案', 'wand'], ['csv', 'CSV 表格', 'list'], ['json', 'JSON', 'doc'], ['syncpan', 'SyncPan', 'layers'], ['markdown', 'Markdown', 'template']].map(([f, n, ic]) => `<button type="button" class="btn lg" data-fmt="${f}" style="flex-direction:column;height:auto;padding:16px">${icon(ic, 'lg')}${n}</button>`).join('')}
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
                const ext = b.dataset.fmt === 'markdown' ? 'md' : b.dataset.fmt === 'syncpan' ? 'json' : b.dataset.fmt === 'promo' ? 'txt' : b.dataset.fmt;
                const mime = { json: 'application/json', csv: 'text/csv', md: 'text/markdown', txt: 'text/plain' }[ext] || 'text/plain';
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
    const reload = debounce(load, 250);
    const searchInputEl = el.querySelector('input[name=q]');
    searchInputEl.addEventListener('input', (e) => { mem.q = e.target.value.trim(); reload(); });
    searchInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        mem.q = searchInputEl.value.trim();
        load();
      }
    });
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
      monetize: () => ctx.openMonetize && ctx.openMonetize(),
      'go-pool': () => ctx.navigate('settings', { drawer: 'engine', toastTitle: '已打开演示数据与引擎设置' }),
      'check-all': (b) => checkItems(undefined, b),
      'refresh-all-index': openRefreshAllIndexModal,
      'check-sel': (b) => checkItems([...mem.selected], b),
      'cleanup-dead': openCleanupDeadModal,
      detail: (b) => { const it = findItem(b.dataset.iid); if (it) openDetail(it); },
      'toggle-subitems': (b) => {
        const id = String(b.dataset.iid || '');
        if (!id) return;
        if (mem.expandedSubItems.has(id)) mem.expandedSubItems.delete(id);
        else mem.expandedSubItems.add(id);
        render();
      },
      'refresh-index': (b) => { const it = findItem(b.dataset.iid); if (it) refreshItemIndex(it, b); },
      heal: (b) => { const it = findItem(b.dataset.iid); if (it) heal(it, b); },
      'promo-one': (b) => { const it = findItem(b.dataset.iid); if (it) promo([it], b); },
      'promo-sel': (b) => promo(selItems(), b),
      'handoff-one': (b) => { const it = findItem(b.dataset.iid); if (it) handoff([it], b); },
      'handoff-sel': (b) => handoff(selItems(), b),
      remove: (b) => { const it = findItem(b.dataset.iid); if (it) removeItems([it]); },
      'remove-sel': () => removeItems(selItems()),
      'clear-sel': () => { mem.selected.clear(); render(); },
    });
    const offRefresh = ctx.bus.on('data:refresh', load);

    render();
    load();
    if (mem.subtab === 'autopost') switchSubtab('autopost');

    return {
      unmount() {
        if (loadAbortCtrl) { try { loadAbortCtrl.abort(); } catch { /* 忽略 */ } loadAbortCtrl = null; }
        off();
        offRefresh();
        autopostInst && autopostInst.destroy();
      },
      refresh() { load(); autopostInst && autopostInst.reload(); },
      onEvent(type) { if (type === 'library.update') load(); },
    };
  },
};

export { normItem };
