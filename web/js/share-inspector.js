/**
 * 禾杨云盘工坊 · 分享链接目录树预览 & 精准选文件转存弹窗
 * 对接 POST /api/discover/inspect-share
 * 支持：点击子目录钻取、面包屑返回、一键仅勾匹配当前搜索词的文件、跨目录多选汇总真实总大小，返回 selectedFids 供精准双轨转存。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { inspectShareApi, asList } from './api.js';
import { icon } from './icons.js';
import { esc, openModal, toast, checkbox, empty, badge, panTag } from './ui.js';
import { apiPanId, fmtBytes, pick, sanitizeText } from './domain.js';

export const LARGE_SHARE_BYTES = 20 * 1024 * 1024 * 1024; // 20 GB 超大合集提醒阈值

function shareItemIcon(it) {
  if (it.isDir) return 'folder';
  const ext = String(it.name.includes('.') ? `.${it.name.split('.').pop()}` : '').toLowerCase();
  if (/^\.(png|jpg|jpeg|webp|gif|bmp|svg)$/.test(ext)) return 'image';
  if (/^\.(mp4|mkv|avi|mov|flv|wmv|ts|webm)$/.test(ext)) return 'film';
  if (/^\.(ppt|pptx|key)$/.test(ext)) return 'slides';
  if (/^\.(zip|rar|7z|tar|gz)$/.test(ext)) return 'archive';
  if (/^\.(pdf|doc|docx|md|txt|epub)$/.test(ext)) return 'book';
  if (/^\.(exe|msi|dmg|apk|deb|pkg)$/.test(ext)) return 'package';
  return 'doc';
}

function normShareItem(raw, idx) {
  const isDir = Boolean(pick(raw, 'isDir', 'dir', 'isFolder', 'folder') || raw?.type === 'dir' || raw?.type === 'folder');
  const fid = String(pick(raw, 'fid', 'id', 'fsId', 'fs_id', 'fileId', 'path') ?? `s-${idx}`);
  const sizeBytes = Number(pick(raw, 'sizeBytes', 'size', 'bytes') || 0);
  const name = sanitizeText(pick(raw, 'name', 'fileName', 'server_filename', 'title') || '未命名', 220);
  const sizeText = sanitizeText(pick(raw, 'sizeText', 'size_text') || '', 40) || (sizeBytes > 0 ? fmtBytes(sizeBytes) : '');
  return {
    fid,
    fidToken: String(pick(raw, 'fidToken', 'shareFidToken', 'share_fid_token') || ''),
    path: String(pick(raw, 'path', 'dirPath', 'fullPath') || ''),
    name,
    isDir,
    sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
    sizeText,
    matched: Boolean(raw?.matched),
  };
}

/**
 * 汇总已精准选择文件集合
 * @param {Array<{fid:string, fidToken?:string, name:string, isDir?:boolean, sizeBytes?:number}>} list
 */
export function summarizeSelectedFiles(list) {
  const arr = Array.isArray(list) ? list : [];
  let knownBytes = 0;
  let hasDir = false;
  for (const x of arr) {
    if (x.sizeBytes > 0) knownBytes += x.sizeBytes;
    if (x.isDir) hasDir = true;
  }
  const sizeLabel = knownBytes > 0 ? `${fmtBytes(knownBytes)}${hasDir ? '+' : ''}` : (hasDir ? '含文件夹' : '');
  return {
    count: arr.length,
    totalBytes: knownBytes,
    hasDir,
    sizeLabel,
    text: arr.length ? `已选 ${arr.length} 项${sizeLabel ? ` · ${sizeLabel}` : ''}` : '',
  };
}

/**
 * 打开分享链接目录树预览与精准选文件弹窗
 * @param {object} opts
 * @param {object} opts.item 搜索结果条目（含 id, title, url, password, provider, sizeBytes, sizeText）
 * @param {string} [opts.keyword=''] 当前搜索关键词（用于高亮匹配项与一键仅勾匹配项）
 * @param {Array} [opts.initialSelected=[]] 已有精准勾选列表
 * @param {'standalone'|'picker'} [opts.mode='standalone'] standalone 提供「仅保存选择」+「立即精准双轨转存」；picker 供双轨弹窗内嵌选择
 * @param {(selectedList: Array) => void} [opts.onSave]
 * @param {(selectedList: Array) => void} [opts.onRelayNow]
 * @param {(meta: {sizeBytes?:number, sizeText?:string, fileCount?:number}) => void} [opts.onMetaUpdate]
 */
export function openShareInspectorModal({
  item,
  keyword = '',
  initialSelected = [],
  mode = 'standalone',
  onSave,
  onRelayNow,
  onMetaUpdate,
} = {}) {
  if (!item || !item.url) {
    toast('无法查看分享内容', '该条目缺少有效分享链接', 'warn');
    return;
  }

  let crumbs = [{ dirId: '', dirPath: '', name: '根目录' }];
  let shareTitle = item.title || '分享目录';
  let entries = [];
  let totalSizeBytes = Number(item.sizeBytes || 0);
  let totalCount = Number(item.fileCount || 0);
  let filter = '';
  let loading = true;
  let errorMsg = '';

  const picked = new Map();
  for (const x of Array.isArray(initialSelected) ? initialSelected : []) {
    if (x && x.fid) picked.set(String(x.fid), { ...x, fid: String(x.fid) });
  }

  openModal({
    title: `分享目录树 · 精准选文件转存`,
    icon: 'folderScan',
    wide: true,
    body: `
      <div class="share-tree-shell" data-st-root>
        <div class="share-tree-head">
          <div class="row" style="gap:8px;min-width:0;flex:1;flex-wrap:wrap">
            ${item.provider ? panTag(item.provider) : ''}
            <span class="row-title" data-st-title title="${esc(shareTitle)}">${esc(shareTitle)}</span>
            ${item.password ? `<span class="badge plain muted mono">提取码 ${esc(item.password)}</span>` : ''}
            <span data-st-total-badge></span>
          </div>
          <div class="row" style="gap:6px;flex-wrap:wrap">
            ${keyword ? `<button type="button" class="btn xs secondary" data-st="pick-matched" disabled title="仅勾选当前目录中命中搜索词「${esc(keyword)}」的文件">${icon('wand', 'sm')}<span data-st-match-lbl>一键仅勾匹配词</span></button>` : ''}
            <button type="button" class="btn xs ghost" data-st="pick-all-cur" disabled>全选本页</button>
            <button type="button" class="btn xs ghost" data-st="clear-picked" ${picked.size ? '' : 'disabled'}>清空已选</button>
          </div>
        </div>

        <div class="share-tree-bar">
          <button type="button" class="btn xs ghost" data-st="up" disabled>${icon('arrowUp', 'sm')}上级</button>
          <nav class="breadcrumbs" data-st-crumbs aria-label="分享目录面包屑" style="flex:1;min-width:120px"></nav>
          <div class="files-search" style="min-width:170px">
            ${icon('search', 'sm')}
            <input class="input" name="stFilter" type="search" placeholder="过滤当前目录…" aria-label="过滤当前目录" />
          </div>
          <button type="button" class="icon-btn sm" data-st="reload" title="刷新当前目录" aria-label="刷新">${icon('refresh', 'sm')}</button>
        </div>

        <div class="share-tree-list" data-st-list></div>
        <div class="share-picked-strip" data-st-picked-strip></div>
      </div>`,
    foot: `
      <div class="share-tree-summary" data-st-summary></div>
      <span class="spacer"></span>
      <button type="button" class="btn ghost" data-close>取消</button>
      ${mode === 'picker'
        ? `<button type="button" class="btn primary" data-st="save">${icon('check', 'sm')}确认精选文件</button>`
        : `<button type="button" class="btn" data-st="save">${icon('check', 'sm')}仅保存勾选</button>
           <button type="button" class="btn primary" data-st="relay-now">${icon('route', 'sm')}立即精准双轨转存</button>`}`,
    onMount: (m, close) => {
      m.classList.add('share-tree-modal');
      const titleEl = m.querySelector('[data-st-title]');
      const totalBadgeEl = m.querySelector('[data-st-total-badge]');
      const crumbsEl = m.querySelector('[data-st-crumbs]');
      const listEl = m.querySelector('[data-st-list]');
      const stripEl = m.querySelector('[data-st-picked-strip]');
      const summaryEl = m.querySelector('[data-st-summary]');
      const upBtn = m.querySelector('[data-st="up"]');
      const matchBtn = m.querySelector('[data-st="pick-matched"]');
      const matchLbl = m.querySelector('[data-st-match-lbl]');
      const pickAllBtn = m.querySelector('[data-st="pick-all-cur"]');
      const clearBtn = m.querySelector('[data-st="clear-picked"]');
      const filterInput = m.querySelector('input[name=stFilter]');

      const visibleEntries = () => {
        const q = filter.trim().toLowerCase();
        if (!q) return entries;
        return entries.filter((x) => x.name.toLowerCase().includes(q));
      };

      const renderHeaderMeta = () => {
        if (titleEl) {
          titleEl.textContent = shareTitle;
          titleEl.title = shareTitle;
        }
        if (totalBadgeEl) {
          if (totalSizeBytes > 0 || totalCount > 0) {
            const isLarge = totalSizeBytes > LARGE_SHARE_BYTES;
            const txt = [totalSizeBytes > 0 ? fmtBytes(totalSizeBytes) : '', totalCount > 0 ? `${totalCount} 项` : ''].filter(Boolean).join(' · ');
            totalBadgeEl.innerHTML = badge(isLarge ? `${txt} · 合集较大` : txt, isLarge ? 'warn' : 'muted plain');
          } else {
            totalBadgeEl.innerHTML = '';
          }
        }
        if (upBtn) upBtn.disabled = crumbs.length <= 1;
        const matchedCount = entries.filter((x) => x.matched).length;
        if (matchBtn) {
          matchBtn.disabled = loading || matchedCount === 0;
          if (matchLbl) matchLbl.textContent = matchedCount > 0 ? `一键仅勾匹配词 (${matchedCount})` : '本目录无匹配词';
        }
        if (pickAllBtn) pickAllBtn.disabled = loading || entries.length === 0;
        if (clearBtn) clearBtn.disabled = picked.size === 0;
      };

      const renderCrumbs = () => {
        crumbsEl.innerHTML = crumbs.map((c, i) => `${i > 0 ? '<span class="crumb-sep">/</span>' : ''}<button type="button" class="crumb ${i === crumbs.length - 1 ? 'current' : ''}" data-st-crumb="${i}">${i === 0 ? icon('folder', 'sm') : ''}${esc(c.name)}</button>`).join('');
      };

      const renderSummary = () => {
        const list = [...picked.values()];
        const sum = summarizeSelectedFiles(list);
        if (clearBtn) clearBtn.disabled = list.length === 0;
        if (!list.length) {
          stripEl.innerHTML = `<span class="tiny muted">尚未勾选具体文件 · 勾选需要的文件或子目录后，仅搬运选中项（不拉整个大合集）</span>`;
          summaryEl.innerHTML = `<span class="small muted">未勾选具体文件（直接保存将恢复整链转存）</span>`;
          return;
        }
        const warnLarge = sum.totalBytes > LARGE_SHARE_BYTES;
        stripEl.innerHTML = `<span class="tiny muted">已精选 ${list.length} 项：</span>` + list.slice(0, 6).map((x) => `
          <span class="badge plain accent" title="${esc(x.name)}">
            ${icon(x.isDir ? 'folder' : 'doc', 'sm')}
            <span class="ellipsis" style="max-width:180px">${esc(x.name)}</span>
            ${x.sizeText ? `<span class="mono tiny">${esc(x.sizeText)}</span>` : ''}
            <button type="button" class="bare" data-st-unpick="${esc(x.fid)}" aria-label="移除" style="color:inherit;margin-left:2px;cursor:pointer">×</button>
          </span>`).join('') + (list.length > 6 ? `<span class="tiny muted">等共 ${list.length} 项</span>` : '');
        summaryEl.innerHTML = `<span class="small"><b>${esc(sum.text)}</b>${warnLarge ? ' <span class="badge warn plain">体积超过 20 GB，将走零落盘内存流式管道</span>' : ''}</span>`;
      };

      const renderList = () => {
        renderHeaderMeta();
        renderCrumbs();
        if (loading) {
          listEl.innerHTML = `<div class="empty"><span class="spinner"></span><div class="small muted mt-s">正在免登录解析分享目录树…</div></div>`;
          renderSummary();
          return;
        }
        if (errorMsg) {
          listEl.innerHTML = empty({
            ic: 'alert',
            title: '分享目录解析未成功',
            desc: errorMsg,
            action: `<button type="button" class="btn sm" data-st="reload">${icon('refresh', 'sm')}重新加载</button>`,
          });
          renderSummary();
          return;
        }
        const rows = visibleEntries();
        if (!rows.length) {
          listEl.innerHTML = empty({
            ic: 'folder',
            title: filter ? '当前目录下没有匹配的文件' : '此分享目录为空',
            desc: filter ? '请清空过滤关键词重试' : '可点击上方「上级」或面包屑返回其他目录',
          });
          renderSummary();
          return;
        }
        listEl.innerHTML = rows.map((it) => {
          const sel = picked.has(it.fid);
          const isLargeFile = !it.isDir && it.sizeBytes > LARGE_SHARE_BYTES;
          return `
            <div class="fsp-row share-row ${sel ? 'selected' : ''} ${it.matched ? 'is-matched' : ''}" data-st-row="${esc(it.fid)}">
              ${checkbox({ checked: sel, attrs: `data-st-pick="${esc(it.fid)}"`, label: `勾选 ${it.name}` })}
              <span class="file-ico sm ${it.isDir ? 'is-dir' : ''}">${icon(shareItemIcon(it), 'sm')}</span>
              ${it.isDir
                ? `<button type="button" class="bare fsp-name is-dir" data-st-enter="${esc(it.fid)}" title="点击进入目录：${esc(it.name)}">${esc(it.name)}</button>`
                : `<span class="fsp-name" title="${esc(it.name)}">${esc(it.name)}</span>`}
              ${it.matched ? badge('匹配搜索词', 'ok plain') : ''}
              ${it.isDir ? `<button type="button" class="btn xs ghost" data-st-enter="${esc(it.fid)}">打开</button>` : ''}
              <span class="fsp-size mono tiny ${isLargeFile ? '' : 'muted'}" style="${isLargeFile ? 'color:var(--warn);font-weight:700' : ''}">${it.isDir ? (it.sizeText || '目录') : esc(it.sizeText || '—')}</span>
            </div>`;
        }).join('');
        renderSummary();
      };

      const loadDir = async (crumbIndex = crumbs.length - 1) => {
        const cur = crumbs[crumbIndex] || crumbs[0];
        loading = true;
        errorMsg = '';
        renderList();
        try {
          const res = await inspectShareApi({
            shareUrl: item.url,
            passcode: item.password || '',
            provider: apiPanId(item.provider),
            dirId: cur.dirId || undefined,
            dirPath: cur.dirPath || undefined,
            keyword: keyword || undefined,
          });
          if (res && res.ok === false) {
            errorMsg = String(pick(res, 'message', 'error') || '无法读取该分享目录，可能链接已失效、需要提取码或该网盘暂不支持目录树预览');
            entries = [];
          } else {
            if (res?.shareTitle) shareTitle = sanitizeText(res.shareTitle, 200);
            entries = asList(res, 'items', 'list', 'files').map(normShareItem);
            const respSize = Number(pick(res, 'totalSizeBytes', 'sizeBytes') || 0);
            const respCount = Number(pick(res, 'totalCount', 'fileCount') || entries.length);
            if (crumbIndex === 0) {
              if (respSize > 0) totalSizeBytes = respSize;
              if (respCount > 0) totalCount = respCount;
              if (onMetaUpdate && (respSize > 0 || respCount > 0)) {
                onMetaUpdate({
                  sizeBytes: respSize > 0 ? respSize : undefined,
                  sizeText: respSize > 0 ? fmtBytes(respSize) : undefined,
                  fileCount: respCount > 0 ? respCount : undefined,
                });
              }
            }
          }
        } catch (err) {
          errorMsg = err && err.message ? err.message : '目录树解析失败';
          entries = [];
        }
        loading = false;
        renderList();
      };

      filterInput.addEventListener('input', () => { filter = filterInput.value; renderList(); });

      m.addEventListener('change', (e) => {
        const cb = e.target.closest('[data-st-pick]');
        if (!cb) return;
        const fid = cb.dataset.stPick;
        const found = entries.find((x) => x.fid === fid);
        if (!found) return;
        if (cb.checked) picked.set(fid, found);
        else picked.delete(fid);
        cb.closest('[data-st-row]')?.classList.toggle('selected', cb.checked);
        renderSummary();
      });

      m.addEventListener('click', (e) => {
        const unpick = e.target.closest('[data-st-unpick]');
        if (unpick) {
          picked.delete(unpick.dataset.stUnpick);
          renderList();
          return;
        }
        const crumbBtn = e.target.closest('[data-st-crumb]');
        if (crumbBtn) {
          const idx = Number(crumbBtn.dataset.stCrumb);
          if (idx >= 0 && idx < crumbs.length) {
            crumbs = crumbs.slice(0, idx + 1);
            filter = '';
            filterInput.value = '';
            loadDir(crumbs.length - 1);
          }
          return;
        }
        const enterBtn = e.target.closest('[data-st-enter]');
        if (enterBtn) {
          const fid = enterBtn.dataset.stEnter;
          const dir = entries.find((x) => x.fid === fid && x.isDir);
          if (dir) {
            crumbs.push({ dirId: dir.fid, dirPath: dir.path || '', name: dir.name });
            filter = '';
            filterInput.value = '';
            loadDir(crumbs.length - 1);
          }
          return;
        }
        const actBtn = e.target.closest('[data-st]');
        if (!actBtn) return;
        const act = actBtn.dataset.st;
        if (act === 'up' && crumbs.length > 1) {
          crumbs.pop();
          filter = '';
          filterInput.value = '';
          loadDir(crumbs.length - 1);
        } else if (act === 'reload') {
          loadDir(crumbs.length - 1);
        } else if (act === 'pick-matched') {
          const matched = entries.filter((x) => x.matched);
          if (!matched.length) { toast('本目录暂无直接命中关键词的条目', '可点进子目录或手动勾选', 'warn'); return; }
          picked.clear();
          for (const it of matched) picked.set(it.fid, it);
          toast('已一键勾选匹配文件', `共命中 ${matched.length} 项`, 'ok', 2200);
          renderList();
        } else if (act === 'pick-all-cur') {
          for (const it of visibleEntries()) picked.set(it.fid, it);
          renderList();
        } else if (act === 'clear-picked') {
          picked.clear();
          renderList();
        } else if (act === 'save') {
          const out = [...picked.values()];
          close();
          onSave && onSave(out);
        } else if (act === 'relay-now') {
          const out = [...picked.values()];
          if (!out.length) {
            toast('请先勾选至少 1 个目标文件或目录', '或直接点列表的「转存」按钮转存整个分享', 'warn');
            return;
          }
          close();
          onSave && onSave(out);
          onRelayNow && onRelayNow(out);
        }
      });

      loadDir(0);
    },
  });
}
