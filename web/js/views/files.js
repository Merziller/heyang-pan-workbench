/**
 * 工作舱 05 · 在线网盘管理（跨盘目录浏览 · 全盘深度模糊搜索 · 批量重命名实时预览 · 勾选批量下载）
 * 对接 GET /api/files/list、GET /api/files/search、POST /api/files/mkdir、/delete、/batch-rename/preview、/batch-rename/apply、/batch-download
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { get, post, asList, folderSizesApi, searchCloudFilesApi } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, panTag, empty, checkbox, openModal, confirmDialog, badge, switchEl, debounce, formData, copyText } from '../ui.js';
import { panInfo, panId, fmtBytes, fmtRel, pick, pct, isAccountOnline, isAccountLowSpace } from '../domain.js';
import { persist } from '../store.js';
import { openBatchAttachBrandKitModal } from '../brand-kit.js';
import { ensureXunleiPublishReady } from '../monetize.js';
import { openFsPicker } from '../fs-picker.js';

const FOLDER_SIZE_BATCH = 10;

const mem = {
  accountId: '',
  crumbs: [{ id: '0', path: '/', name: '根目录' }],
  files: [],
  filter: '',
  selected: new Set(),
  downloadDir: persist.get('heyang-pan.downloadDir', ''),
  folderSizes: new Map(),
};

function deriveParentPath(fullPath, name) {
  const p = String(fullPath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!p || p === '/') return '';
  const idx = p.lastIndexOf('/');
  if (idx <= 0) {
    if (name && p === `/${name}`) return '/';
    return '';
  }
  return p.slice(0, idx) || '/';
}

function folderFullPath(f, cur) {
  if (f?.path) return f.path;
  const basePath = f?.parentPath || cur?.path || '/';
  const base = String(basePath).replace(/\/$/, '');
  return `${base}/${f?.name || ''}`;
}

function folderCacheKey(accountId, f) {
  return `${accountId}::${f?.fid || f?.path || ''}`;
}

function clearAccountFolderSizes(accountId) {
  if (!accountId) { mem.folderSizes.clear(); return; }
  const prefix = `${accountId}::`;
  for (const k of mem.folderSizes.keys()) {
    if (k.startsWith(prefix)) mem.folderSizes.delete(k);
  }
}

function parseFolderSizeResult(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.error) {
    return { status: 'error', error: String(raw.error), sizeBytes: 0, sizeText: '', fileCount: 0, dirCount: 0, partial: false, cached: false, deepLoading: false };
  }
  const sizeBytes = Number(raw.sizeBytes ?? raw.size ?? 0);
  const safeBytes = Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : 0;
  const fileCount = Number(raw.fileCount ?? raw.files ?? 0);
  const safeFiles = Number.isFinite(fileCount) && fileCount >= 0 ? Math.floor(fileCount) : 0;
  const dirCount = Number(raw.dirCount ?? raw.dirs ?? 0);
  const safeDirs = Number.isFinite(dirCount) && dirCount >= 0 ? Math.floor(dirCount) : 0;
  const partial = Boolean(raw.partial);
  const rawText = String(raw.sizeText || '').trim();
  return {
    status: 'done',
    sizeBytes: safeBytes,
    sizeText: rawText || fmtBytes(safeBytes),
    fileCount: safeFiles,
    dirCount: safeDirs,
    partial,
    cached: Boolean(raw.cached),
    deepLoading: false,
    error: '',
  };
}

function lookupFolderSizeResult(resultsMap, f, fullPath) {
  if (!resultsMap || typeof resultsMap !== 'object') return null;
  const candidates = [f.fid, f.fsId, f.path, fullPath].filter((v) => v !== undefined && v !== null && String(v) !== '');
  for (const k of candidates) {
    if (Object.prototype.hasOwnProperty.call(resultsMap, k)) return resultsMap[k];
  }
  return null;
}

function makeStaticIcon(name, cls = 'sm') {
  const wrap = document.createElement('span');
  wrap.className = 'dir-size-ico';
  wrap.innerHTML = icon(name, cls);
  return wrap;
}

/** 使用纯 DOM + textContent 渲染「大小」单元格，杜绝 XSS 风险 */
function populateSizeCell(td, f, accountId) {
  if (!td) return;
  td.textContent = '';
  if (!f.isDir) {
    const val = document.createElement('span');
    val.className = 'dir-size-file-val';
    val.textContent = fmtBytes(f.sizeBytes);
    td.appendChild(val);
    return;
  }

  // 列表接口已自带有效体积时直接展示
  if (f.sizeBytes > 0) {
    const entry = mem.folderSizes.get(folderCacheKey(accountId, f));
    if (!entry || entry.status !== 'done') {
      const box = document.createElement('div');
      box.className = 'dir-size-cell is-done';
      const val = document.createElement('span');
      val.className = 'dir-size-val';
      val.textContent = fmtBytes(f.sizeBytes);
      box.appendChild(val);
      td.appendChild(box);
      return;
    }
  }

  const info = mem.folderSizes.get(folderCacheKey(accountId, f));
  if (!info && f.isDeepResult) {
    const box = document.createElement('div');
    box.className = 'dir-size-cell is-fallback';
    const label = document.createElement('span');
    label.className = 'dir-size-fallback-label';
    label.textContent = '目录';
    box.appendChild(label);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dir-size-act-btn is-retry';
    btn.dataset.act = 'dir-size-retry';
    btn.dataset.fid = f.fid;
    btn.title = '点击异步统计该目录大小';
    btn.setAttribute('aria-label', '统计文件夹大小');
    btn.innerHTML = icon('refresh', 'sm');
    box.appendChild(btn);
    td.appendChild(box);
    return;
  }
  if (!info || info.status === 'loading') {
    const box = document.createElement('div');
    box.className = 'dir-size-cell is-loading';
    box.title = '正在后台异步统计该文件夹大小…';
    box.appendChild(makeStaticIcon('folder', 'sm'));
    const txt = document.createElement('span');
    txt.className = 'dir-size-pulse';
    txt.textContent = '统计中…';
    box.appendChild(txt);
    td.appendChild(box);
    return;
  }

  if (info.status === 'error') {
    const box = document.createElement('div');
    box.className = 'dir-size-cell is-fallback';
    const label = document.createElement('span');
    label.className = 'dir-size-fallback-label';
    label.textContent = '目录';
    box.appendChild(label);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dir-size-act-btn is-retry';
    btn.dataset.act = 'dir-size-retry';
    btn.dataset.fid = f.fid;
    btn.title = info.error ? `统计失败（${info.error}），点击重试` : '统计未完成，点击重试统计';
    btn.setAttribute('aria-label', '重试统计文件夹大小');
    btn.innerHTML = icon('refresh', 'sm');
    box.appendChild(btn);
    td.appendChild(box);
    return;
  }

  // status === 'done'
  const isEmptyDir = info.sizeBytes === 0 && info.fileCount === 0 && !info.partial;
  if (isEmptyDir) {
    const box = document.createElement('div');
    box.className = 'dir-size-cell is-empty';
    box.title = info.dirCount > 0 ? `空目录（含 ${info.dirCount} 个空子目录）` : '空目录（0 个文件）';
    const val = document.createElement('span');
    val.className = 'dir-size-empty';
    val.textContent = '0 B · 空目录';
    box.appendChild(val);
    td.appendChild(box);
    return;
  }

  const box = document.createElement('div');
  box.className = `dir-size-cell is-done${info.partial ? ' is-partial' : ''}${info.deepLoading ? ' is-deep-loading' : ''}`;
  const mainRow = document.createElement('div');
  mainRow.className = 'dir-size-main';

  const baseSizeText = info.sizeText || fmtBytes(info.sizeBytes);
  const displaySize = info.partial && !baseSizeText.startsWith('≥') ? `≥ ${baseSizeText}` : baseSizeText;
  const valEl = document.createElement('span');
  valEl.className = 'dir-size-val';
  valEl.textContent = displaySize;
  mainRow.appendChild(valEl);

  if (info.partial) {
    const deepBtn = document.createElement('button');
    deepBtn.type = 'button';
    deepBtn.className = `dir-size-act-btn is-deep${info.deepLoading ? ' is-spinning' : ''}`;
    deepBtn.dataset.act = 'dir-size-deep';
    deepBtn.dataset.fid = f.fid;
    deepBtn.disabled = Boolean(info.deepLoading);
    deepBtn.title = info.deepLoading ? '正在深度精确统计…' : '目录较大，点击深度精确统计';
    deepBtn.setAttribute('aria-label', '目录较大，点击深度精确统计');
    deepBtn.innerHTML = icon('refresh', 'sm');
    mainRow.appendChild(deepBtn);
  }
  box.appendChild(mainRow);

  const itemTotal = info.fileCount > 0 ? info.fileCount : info.dirCount;
  if (itemTotal > 0 || info.deepLoading) {
    const sub = document.createElement('span');
    sub.className = 'dir-size-count';
    if (info.deepLoading) {
      sub.textContent = '深度统计中…';
    } else if (info.partial) {
      sub.textContent = `${itemTotal}+ 项`;
    } else {
      sub.textContent = `${itemTotal} 项`;
    }
    const tipParts = [];
    if (info.fileCount > 0) tipParts.push(`${info.fileCount} 个文件`);
    if (info.dirCount > 0) tipParts.push(`${info.dirCount} 个子目录`);
    if (info.cached) tipParts.push('缓存命中');
    if (info.partial) tipParts.push('采样估算，可点击右侧按钮深度统计');
    if (tipParts.length) box.title = tipParts.join(' · ');
    box.appendChild(sub);
  }

  td.appendChild(box);
}

function normFile(f, idx) {
  const isDir = Boolean(pick(f, 'isDir', 'dir', 'isFolder', 'folder') || f?.type === 'dir' || f?.type === 'folder');
  const fid = String(pick(f, 'fid', 'id', 'fileId', 'fsId', 'fs_id', 'path') ?? `f-${idx}`);
  const fsId = String(pick(f, 'fsId', 'fs_id', 'fid', 'id') ?? fid);
  const name = String(pick(f, 'name', 'fileName', 'server_filename', 'title') || '未命名');
  const path = String(pick(f, 'path', 'fullPath') || '');
  const parentId = String(pick(f, 'parentId', 'parent_id', 'pdirFid', 'pdir_fid') || '');
  const rawParentPath = String(pick(f, 'parentPath', 'parent_path', 'dirPath') || '').trim();
  const parentPath = rawParentPath || deriveParentPath(path, name);
  const systemProtected = Boolean(f?.systemProtected);
  const renameDisabled = Boolean(f?.renameDisabled ?? systemProtected);
  const deleteDisabled = Boolean(f?.deleteDisabled ?? systemProtected);
  const protectedReason = String(f?.protectedReason || (systemProtected ? '官方系统内置目录，网盘不支持重命名或删除' : ''));
  return {
    raw: f,
    fid,
    fsId,
    name,
    path,
    parentId,
    parentPath,
    isDir,
    sizeBytes: Number(pick(f, 'sizeBytes', 'size', 'bytes') || 0),
    updatedAt: pick(f, 'updatedAt', 'updated_at', 'mtime', 'modifiedAt'),
    systemProtected,
    renameDisabled,
    deleteDisabled,
    protectedReason,
    mimeType: String(f?.mimeType || f?.mime_type || ''),
    phase: String(f?.phase || ''),
    isDeepResult: Boolean(f?.isDeepResult),
  };
}

/** 纯 DOM + textContent 关键词大小写不敏感高亮，杜绝 XSS */
function appendHighlightedText(parentEl, text, query) {
  const src = String(text || '');
  const q = String(query || '').trim();
  if (!q) {
    parentEl.textContent = src;
    return;
  }
  const low = src.toLowerCase();
  const qLow = q.toLowerCase();
  let pos = 0;
  let idx = low.indexOf(qLow, pos);
  if (idx === -1) {
    parentEl.textContent = src;
    return;
  }
  while (idx !== -1) {
    if (idx > pos) parentEl.appendChild(document.createTextNode(src.slice(pos, idx)));
    const mark = document.createElement('mark');
    mark.className = 'files-hit-mark';
    mark.textContent = src.slice(idx, idx + q.length);
    parentEl.appendChild(mark);
    pos = idx + q.length;
    idx = low.indexOf(qLow, pos);
  }
  if (pos < src.length) parentEl.appendChild(document.createTextNode(src.slice(pos)));
}

/** 纯 DOM + textContent 渲染文件名单元格（含搜索态高亮与深层所属路径面包屑），杜绝 XSS */
function populateNameCell(td, f, { query = '', showPath = false, curPath = '/' } = {}) {
  if (!td) return;
  td.textContent = '';

  const wrap = document.createElement('div');
  wrap.className = 'files-item-cell';

  const topRow = document.createElement('div');
  topRow.className = 'row nowrap';
  topRow.style.gap = '9px';

  const icoSpan = document.createElement('span');
  icoSpan.className = `file-ico sm ${f.isDir ? 'is-dir' : ''}`;
  icoSpan.innerHTML = icon(fileIconName(f), 'sm');
  topRow.appendChild(icoSpan);

  const mainCol = document.createElement('div');
  mainCol.className = 'files-name-col';

  const titleLine = document.createElement('div');
  titleLine.className = 'files-name-line';

  if (f.isDir) {
    const dirBtn = document.createElement('button');
    dirBtn.type = 'button';
    dirBtn.className = 'row-title file-dir-link';
    dirBtn.dataset.act = 'open-dir';
    dirBtn.dataset.fid = f.fid;
    dirBtn.title = f.name;
    appendHighlightedText(dirBtn, f.name, query);
    titleLine.appendChild(dirBtn);
  } else {
    const nameSpan = document.createElement('span');
    nameSpan.className = 'row-title';
    nameSpan.title = f.name;
    appendHighlightedText(nameSpan, f.name, query);
    titleLine.appendChild(nameSpan);
  }

  if (f.systemProtected) {
    const lockBadge = document.createElement('span');
    lockBadge.className = 'badge muted plain';
    lockBadge.title = f.protectedReason || '官方系统目录，已自动排除批量修改，点击文件夹名可直接进入浏览';
    const shieldSpan = document.createElement('span');
    shieldSpan.innerHTML = icon('shield', 'sm');
    lockBadge.appendChild(shieldSpan);
    lockBadge.appendChild(document.createTextNode('系统保护'));
    titleLine.appendChild(lockBadge);
  }

  mainCol.appendChild(titleLine);

  if (showPath) {
    const parentDisplay = f.parentPath || deriveParentPath(f.path, f.name) || curPath || '/';
    if (parentDisplay) {
      const pathRow = document.createElement('div');
      pathRow.className = 'files-path-crumb';
      pathRow.title = `所属目录：${parentDisplay}`;
      const pIco = document.createElement('span');
      pIco.className = 'files-path-ico';
      pIco.innerHTML = icon('folder', 'sm');
      pathRow.appendChild(pIco);
      const pTxt = document.createElement('span');
      pTxt.className = 'files-path-text';
      pTxt.textContent = `路径：${parentDisplay}`;
      pathRow.appendChild(pTxt);
      mainCol.appendChild(pathRow);
    }
  }

  topRow.appendChild(mainCol);
  wrap.appendChild(topRow);
  td.appendChild(wrap);
}

function fileIconName(f) {
  if (f.isDir) return 'folder';
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  if (/^(mp4|mkv|avi|mov|flv|wmv|ts|webm)$/.test(ext)) return 'film';
  if (/^(ppt|pptx|key)$/.test(ext)) return 'slides';
  if (/^(zip|rar|7z|tar|gz)$/.test(ext)) return 'archive';
  if (/^(exe|msi|dmg|apk|deb|pkg)$/.test(ext)) return 'package';
  if (/^(pdf|doc|docx|md|txt|epub)$/.test(ext)) return 'book';
  return 'doc';
}

export default {
  id: 'files',
  no: '05',
  icon: 'folder',
  short: '云盘管理',
  long: '文件',
  title: '在线网盘管理 · 批量改名与下载',
  mount(el, ctx) {
    const { state } = ctx;
    let loading = false;
    let lastError = '';
    let sizeAbortCtrl = null;
    let sizeRunSeq = 0;
    let searchAbortCtrl = null;
    let searchTimer = null;
    let searchRunSeq = 0;
    const deepSearch = {
      status: 'idle',
      query: '',
      strategy: '',
      entries: [],
      total: 0,
      error: '',
      accountId: '',
      dirId: '',
    };

    function cancelFolderSizeJobs() {
      sizeRunSeq += 1;
      if (sizeAbortCtrl) {
        try { sizeAbortCtrl.abort(); } catch { /* 忽略 */ }
        sizeAbortCtrl = null;
      }
    }

    function cancelDeepSearch({ reset = false } = {}) {
      searchRunSeq += 1;
      if (searchTimer) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      if (searchAbortCtrl) {
        try { searchAbortCtrl.abort(); } catch { /* 忽略 */ }
        searchAbortCtrl = null;
      }
      if (reset) {
        deepSearch.status = 'idle';
        deepSearch.query = '';
        deepSearch.strategy = '';
        deepSearch.entries = [];
        deepSearch.total = 0;
        deepSearch.error = '';
        deepSearch.accountId = '';
        deepSearch.dirId = '';
      }
    }

    el.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">${icon('folder', 'sm')}Bay 05 · Cloud File Manager</div>
          <h1 class="view-title">在线网盘管理 · 批量改名与下载</h1>
          <p class="view-desc">跨网盘在线浏览各号池账号目录与文件，支持全盘与内层子目录深度模糊搜索、实时双栏预览的批量重命名工坊、新建文件夹、安全删除与多选流式批量下载到本地。</p>
        </div>
        <div class="view-actions">
          <button type="button" class="btn" data-act="go-pool">${icon('key', 'sm')}管理号池账号</button>
          <button type="button" class="btn primary" data-act="reload-dir">${icon('refresh', 'sm')}刷新目录</button>
        </div>
      </div>

      <div class="files-layout">
        <aside class="panel files-sidebar">
          <div class="panel-head">
            <h3>${icon('pool')}网盘账号</h3>
            <span class="panel-sub" data-acc-count></span>
          </div>
          <div class="panel-body flush" data-acc-list></div>
        </aside>

        <div class="panel files-main">
          <div class="panel-head files-toolbar" data-toolbar></div>
          <div class="files-subbar">
            <nav class="breadcrumbs" data-crumbs aria-label="当前路径"></nav>
            <div class="files-search">
              ${icon('search', 'sm')}
              <input class="input" name="fileFilter" type="search" value="${esc(mem.filter)}" placeholder="搜索全盘与内层子目录（如 minimax）…" aria-label="搜索全盘与内层子目录" autocomplete="off" />
              <button type="button" class="files-search-clear" data-act="clear-search" ${mem.filter ? '' : 'hidden'} title="清空搜索并返回当前目录" aria-label="清空搜索">${icon('close', 'sm')}</button>
            </div>
          </div>
          <div class="files-search-banner-host" data-search-banner hidden></div>
          <div class="panel-body flush" data-file-list></div>
        </div>
      </div>`;

    const accListEl = el.querySelector('[data-acc-list]');
    const accCountEl = el.querySelector('[data-acc-count]');
    const toolbarEl = el.querySelector('[data-toolbar]');
    const crumbsEl = el.querySelector('[data-crumbs]');
    const fileListEl = el.querySelector('[data-file-list]');
    const filterInput = el.querySelector('input[name=fileFilter]');
    const searchClearBtn = el.querySelector('.files-search-clear');
    const searchBannerEl = el.querySelector('[data-search-banner]');

    const getAccounts = () => {
      const all = asList(state.poolOverview, 'accounts');
      return all.filter((a) => a.enabled !== false && a.hasCredential !== false);
    };

    /** 账号在线状态判定（与顶栏「在线网盘 7/7」及 04 号池节点 100% 统一口径：在线与空间偏低双态解耦） */
    const accountHealthState = (a) => {
      if (!a || a.enabled === false || a.hasCredential === false) return { ready: false, lowSpace: false, cls: 'muted plain', text: '未就绪', lowText: '' };
      const st = String(a.status || '').toLowerCase();
      if (['error', 'auth_expired', 'invalid', 'failed'].includes(st)) return { ready: false, lowSpace: false, cls: 'danger plain', text: '凭据失效', lowText: '' };
      if (a.circuitOpen && !isAccountLowSpace(a)) return { ready: false, lowSpace: false, cls: 'warn plain', text: '熔断中', lowText: '' };
      if (isAccountOnline(a)) {
        const low = isAccountLowSpace(a);
        const lowText = low ? (Number(a.quotaFreeBytes || 0) > 0 ? `余 ${fmtBytes(a.quotaFreeBytes)}` : '空间偏低') : '';
        return { ready: true, lowSpace: low, cls: 'ok plain', text: '在线', lowText };
      }
      return { ready: false, lowSpace: false, cls: 'warn plain', text: '不可用', lowText: '' };
    };

    const currentAccount = () => getAccounts().find((a) => String(a.id) === String(mem.accountId)) || null;
    const currentCrumb = () => mem.crumbs[mem.crumbs.length - 1] || { id: '0', path: '/', name: '根目录' };
    const isSearchActive = () => Boolean(mem.filter.trim());

    function syncSearchClearBtn() {
      if (searchClearBtn) searchClearBtn.hidden = !mem.filter;
    }

    function sortFileList(arr) {
      return [...arr].sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh-CN') : a.isDir ? -1 : 1));
    }

    function localMatchedFiles(qLow) {
      if (!qLow) return sortFileList(mem.files);
      return sortFileList(mem.files.filter((f) => f.name.toLowerCase().includes(qLow)));
    }

    function visibleFiles() {
      const q = mem.filter.trim();
      const qLow = q.toLowerCase();
      if (!q) return sortFileList(mem.files);
      const local = localMatchedFiles(qLow);
      const acc = currentAccount();
      const hasFreshDeep = deepSearch.status === 'done'
        && deepSearch.query.toLowerCase() === qLow
        && acc
        && String(deepSearch.accountId) === String(acc.id);
      if (!hasFreshDeep) return local;

      const merged = [];
      const seenFids = new Set();
      const seenPaths = new Set();
      for (const item of deepSearch.entries) {
        if (seenFids.has(item.fid)) continue;
        seenFids.add(item.fid);
        if (item.path) seenPaths.add(item.path);
        merged.push(item);
      }
      for (const item of local) {
        if (seenFids.has(item.fid)) continue;
        const p = folderFullPath(item, currentCrumb());
        if (p && seenPaths.has(p)) continue;
        seenFids.add(item.fid);
        merged.push(item);
      }
      return sortFileList(merged);
    }

    function activeFilePool() {
      const map = new Map();
      for (const f of mem.files) map.set(f.fid, f);
      for (const f of deepSearch.entries) map.set(f.fid, f);
      return [...map.values()];
    }

    /** 渲染全盘深搜顶部状态条（纯 DOM + textContent，严防 XSS） */
    function renderSearchBanner() {
      if (!searchBannerEl) return;
      const q = mem.filter.trim();
      if (!q) {
        searchBannerEl.hidden = true;
        searchBannerEl.textContent = '';
        return;
      }
      const acc = currentAccount();
      if (!acc) {
        searchBannerEl.hidden = true;
        searchBannerEl.textContent = '';
        return;
      }

      searchBannerEl.hidden = false;
      searchBannerEl.textContent = '';

      const qLow = q.toLowerCase();
      const localCount = localMatchedFiles(qLow).length;
      const status = deepSearch.query.toLowerCase() === qLow ? deepSearch.status : 'loading';
      const totalHits = visibleFiles().length;

      const bar = document.createElement('div');
      bar.className = `files-search-banner is-${status}`;

      const main = document.createElement('div');
      main.className = 'fsb-main';

      const icoWrap = document.createElement('span');
      icoWrap.className = `fsb-ico${status === 'loading' ? ' is-spinning' : ''}`;
      icoWrap.innerHTML = status === 'error'
        ? icon('alert', 'sm')
        : status === 'done'
          ? icon('radar', 'sm')
          : icon('refresh', 'sm');
      main.appendChild(icoWrap);

      const txt = document.createElement('span');
      txt.className = 'fsb-text';
      if (status === 'loading') {
        txt.textContent = localCount > 0
          ? `正在全盘深度检索「${q}」…（当前目录已即时匹配 ${localCount} 项）`
          : `正在全盘深度检索「${q}」…`;
      } else if (status === 'done') {
        txt.textContent = totalHits > 0
          ? `全盘深搜命中 ${totalHits} 项（含深层子目录）`
          : `全盘深搜命中 0 项（已检索当前账号全盘与深层子目录）`;
      } else if (status === 'error') {
        const errHint = deepSearch.error ? `：${deepSearch.error}` : '';
        txt.textContent = localCount > 0
          ? `全盘深搜暂不可用${errHint}，已展示当前目录匹配 ${localCount} 项`
          : `全盘深搜未返回结果${errHint}`;
      } else {
        txt.textContent = `当前目录即时过滤「${q}」…`;
      }
      main.appendChild(txt);

      if (status === 'done' && deepSearch.strategy) {
        const tag = document.createElement('span');
        tag.className = 'fsb-strategy';
        const stLow = String(deepSearch.strategy).toLowerCase();
        tag.textContent = stLow.includes('native') ? '原生极速检索' : stLow.includes('bfs') ? '深层递归遍历' : deepSearch.strategy;
        main.appendChild(tag);
      }

      const actions = document.createElement('div');
      actions.className = 'fsb-actions';

      if (status === 'error') {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn xs secondary';
        retryBtn.dataset.act = 'retry-deep-search';
        const rIco = document.createElement('span');
        rIco.innerHTML = icon('refresh', 'sm');
        retryBtn.appendChild(rIco);
        retryBtn.appendChild(document.createTextNode('重试深搜'));
        actions.appendChild(retryBtn);
      }

      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'btn xs ghost';
      clearBtn.dataset.act = 'clear-search';
      const cIco = document.createElement('span');
      cIco.innerHTML = icon('close', 'sm');
      clearBtn.appendChild(cIco);
      clearBtn.appendChild(document.createTextNode('清空返回目录'));
      actions.appendChild(clearBtn);

      bar.appendChild(main);
      bar.appendChild(actions);
      searchBannerEl.appendChild(bar);
    }

    async function runDeepSearch(rawQuery) {
      const q = String(rawQuery || '').trim();
      if (!q) {
        cancelDeepSearch({ reset: true });
        renderFiles();
        return;
      }
      const acc = currentAccount();
      if (!acc) return;
      const cur = currentCrumb();

      cancelDeepSearch({ reset: false });
      const mySeq = searchRunSeq;
      const ctrl = new AbortController();
      searchAbortCtrl = ctrl;

      deepSearch.status = 'loading';
      deepSearch.query = q;
      deepSearch.strategy = '';
      deepSearch.entries = [];
      deepSearch.total = 0;
      deepSearch.error = '';
      deepSearch.accountId = String(acc.id);
      deepSearch.dirId = String(cur.id);
      renderFiles();

      try {
        const res = await searchCloudFilesApi({
          accountId: acc.id,
          query: q,
          dirId: cur.id,
          dirPath: cur.path,
          limit: 100,
        }, { signal: ctrl.signal });
        if (mySeq !== searchRunSeq || ctrl.signal.aborted || String(mem.accountId) !== String(acc.id)) return;
        if (!res || res.ok === false) {
          deepSearch.status = 'error';
          deepSearch.error = String(res?.message || res?.error || '后端检索接口暂未响应');
          renderFiles();
          return;
        }
        const rawEntries = asList(res, 'entries', 'files', 'items', 'list');
        deepSearch.entries = rawEntries.map((item, idx) => ({ ...normFile(item, idx), isDeepResult: true }));
        deepSearch.strategy = String(res.strategy || '');
        deepSearch.total = Number(res.total ?? deepSearch.entries.length);
        deepSearch.status = 'done';
        deepSearch.error = '';
        renderFiles();
      } catch (err) {
        if (mySeq !== searchRunSeq || ctrl.signal.aborted || String(mem.accountId) !== String(acc.id)) return;
        deepSearch.status = 'error';
        deepSearch.error = String(err?.message || '网络请求异常');
        renderFiles();
      }
    }

    function scheduleDeepSearch(rawQuery) {
      const q = String(rawQuery || '').trim();
      if (!q) {
        cancelDeepSearch({ reset: true });
        renderFiles();
        return;
      }
      const acc = currentAccount();
      if (searchTimer) clearTimeout(searchTimer);
      if (searchAbortCtrl) {
        try { searchAbortCtrl.abort(); } catch { /* 忽略 */ }
        searchAbortCtrl = null;
      }
      deepSearch.status = 'loading';
      deepSearch.query = q;
      deepSearch.error = '';
      deepSearch.entries = [];
      deepSearch.accountId = acc ? String(acc.id) : '';
      renderFiles();
      searchTimer = setTimeout(() => {
        searchTimer = null;
        runDeepSearch(q);
      }, 350);
    }

    function clearSearchAndReturn() {
      cancelDeepSearch({ reset: true });
      mem.filter = '';
      if (filterInput) filterInput.value = '';
      syncSearchClearBtn();
      renderFiles();
    }

    function renderAccounts() {
      const list = getAccounts();
      const readyCount = list.filter((a) => accountHealthState(a).ready).length;
      accCountEl.textContent = `${readyCount} / ${list.length} 在线`;
      if (!list.length) {
        accListEl.innerHTML = empty({
          ic: 'key',
          title: '尚未接入可用账号',
          desc: '请先在「号池节点」扫码或粘贴 Cookie 添加至少一个网盘账号。',
          action: `<button type="button" class="btn sm primary" data-act="go-pool">${icon('qrCode', 'sm')}前往添加账号</button>`,
        });
        return;
      }
      if (!mem.accountId || !list.some((a) => String(a.id) === String(mem.accountId))) {
        const firstReady = list.find((a) => accountHealthState(a).ready) || list[0];
        mem.accountId = String(firstReady.id);
        mem.crumbs = [{ id: '0', path: '/', name: '根目录' }];
      }
      accListEl.innerHTML = `<div class="list">${list.map((a) => {
        const info = panInfo(a.provider);
        const active = String(a.id) === String(mem.accountId);
        const usage = pct(a.quotaUsedBytes, a.quotaTotalBytes);
        const hs = accountHealthState(a);
        const titleHint = a.lastError || `${info.name} · ${hs.text}${hs.lowSpace ? `（${hs.lowText} · 适合小资料）` : ''}`;
        return `<button type="button" class="files-acc-item ${active ? 'active' : ''}${hs.lowSpace ? ' is-low-space' : ''}" data-act="pick-acc" data-aid="${esc(a.id)}" aria-pressed="${active}" title="${esc(titleHint)}">
          <span class="pan-dot" style="--pan-c:${info.color}">${esc(info.mark)}</span>
          <div style="min-width:0;flex:1;text-align:left">
            <div class="row-title">${esc(a.name)}</div>
            <div class="tiny muted mono">${esc(info.short)}${a.quotaTotalBytes ? ` · 余 ${fmtBytes(a.quotaFreeBytes)}` : ''}</div>
            ${a.quotaTotalBytes ? `<div class="meter ${hs.lowSpace ? 'warn' : ''} mt-s" style="height:4px"><i style="--v:${usage}%"></i></div>` : ''}
          </div>
          <div class="files-acc-badges">${badge(hs.text, hs.cls)}${hs.lowSpace ? badge(hs.lowText, 'warn plain') : ''}</div>
        </button>`;
      }).join('')}</div>`;
    }

    function renderToolbar() {
      const acc = currentAccount();
      const selCount = mem.selected.size;
      const selDirCount = pickedFiles().filter((f) => f.isDir).length;
      const canUp = mem.crumbs.length > 1;
      toolbarEl.innerHTML = `
        <div class="row" style="gap:6px">
          <button type="button" class="btn xs ghost" data-act="go-up" ${canUp ? '' : 'disabled'} title="返回上一级">${icon('arrowUp', 'sm')}上级</button>
          <button type="button" class="btn xs" data-act="mkdir" ${acc ? '' : 'disabled'}>${icon('folderPlus', 'sm')}新建文件夹</button>
        </div>
        <span class="panel-sub">${acc ? `${esc(panInfo(acc.provider).name)} · ${esc(acc.name)}` : '请选择左侧网盘账号'}</span>
        <div class="panel-actions">
          ${selCount ? `<span class="badge accent plain">已选 ${selCount} 项</span>` : ''}
          <button type="button" class="btn sm ${selCount ? 'primary' : ''}" data-act="batch-cross-disk" title="把勾选的网盘文件或文件夹直接跨盘发送到其他网盘（或同品牌其他账号），原网盘文件完全保留不动">${icon('route', 'sm')}跨盘发到其他网盘${selCount ? ` (${selCount})` : ''}</button>
          <button type="button" class="btn sm secondary" data-act="batch-share-index" ${selCount ? '' : 'disabled'} title="为网盘里已有的历史资料或自行转存的文件直接生成分享链接，并自动收录进「03 资料库」（可选顺手推送聚合搜盘站）">${icon('link', 'sm')}生成分享链并入库${selCount ? ` (${selCount})` : ''}</button>
          <button type="button" class="btn sm" data-act="batch-attach-brand-kit" ${acc ? '' : 'disabled'} title="向已勾选的云端文件夹（未勾选目录时投放到当前目录）一键批量投放群二维码 / 海报 / 说明卡">${icon('paperclip', 'sm')}批量附带品牌件${selDirCount ? ` (${selDirCount})` : ''}</button>
          <button type="button" class="btn sm secondary" data-act="organize" ${acc ? '' : 'disabled'} title="按剧名/公共前缀、文件类型或自定义文件夹一键云端归类整理（自动跳过系统保护目录）">${icon('layers', 'sm')}智能整理归类</button>
          <button type="button" class="btn sm secondary" data-act="batch-rename" ${selCount ? '' : 'disabled'}>${icon('edit', 'sm')}批量重命名</button>
          <button type="button" class="btn sm" data-act="batch-download" ${selCount ? '' : 'disabled'}>${icon('download', 'sm')}批量下载</button>
          <button type="button" class="btn sm danger" data-act="batch-delete" ${selCount ? '' : 'disabled'}>${icon('trash', 'sm')}删除</button>
        </div>`;
    }

    function renderCrumbs() {
      crumbsEl.innerHTML = mem.crumbs.map((c, i) => {
        const last = i === mem.crumbs.length - 1;
        return `${i > 0 ? `<span class="crumb-sep" aria-hidden="true">/</span>` : ''}<button type="button" class="crumb ${last ? 'current' : ''}" data-act="jump-crumb" data-cidx="${i}" ${last ? 'aria-current="page"' : ''}>${i === 0 ? icon('hardDrive', 'sm') : ''}${esc(c.name)}</button>`;
      }).join('');
    }

    function renderFiles() {
      renderToolbar();
      renderCrumbs();
      renderSearchBanner();
      const acc = currentAccount();
      if (!acc) {
        fileListEl.innerHTML = empty({ ic: 'folder', title: '请选择一个网盘账号', desc: '在左侧选择已接入的夸克 / 百度 / UC / 迅雷 / 阿里 / 移动或 Google Drive 账号即可在线浏览与批量管理。' });
        return;
      }
      if (loading) {
        fileListEl.innerHTML = `<div class="panel-body stack">${Array.from({ length: 6 }, () => '<div class="row nowrap"><div class="skeleton" style="width:28px;height:28px"></div><div class="skeleton" style="flex:1"></div><div class="skeleton" style="width:80px"></div></div>').join('')}</div>`;
        return;
      }
      if (lastError) {
        const hs = accountHealthState(acc);
        fileListEl.innerHTML = empty({
          ic: 'alert',
          title: hs.ready ? '目录加载未成功' : `账号状态异常（${hs.text}）`,
          desc: lastError,
          action: `<div class="row" style="justify-content:center;gap:8px">
            <button type="button" class="btn sm primary" data-act="reload-dir">${icon('refresh', 'sm')}重试加载</button>
            <button type="button" class="btn sm secondary" data-act="probe-acc">${icon('activity', 'sm')}一键重试探活</button>
            <button type="button" class="btn sm" data-act="go-pool">${icon('qrCode', 'sm')}前往号池重新扫码</button>
          </div>`,
        });
        return;
      }
      const list = visibleFiles();
      const q = mem.filter.trim();
      const searching = Boolean(q);
      const isDeepLoading = searching && deepSearch.status === 'loading';
      if (!list.length) {
        if (isDeepLoading) {
          fileListEl.innerHTML = `<div class="panel-body stack">
            <div class="tiny muted">当前目录暂无直接匹配，正在全盘深度检索内层子目录…</div>
            ${Array.from({ length: 4 }, () => '<div class="row nowrap"><div class="skeleton" style="width:28px;height:28px"></div><div class="skeleton" style="flex:1"></div><div class="skeleton" style="width:80px"></div></div>').join('')}
          </div>`;
          return;
        }
        if (searching) {
          fileListEl.innerHTML = empty({
            ic: 'search',
            title: deepSearch.status === 'error' ? '未能获取到匹配结果' : '全盘及深层子目录均无匹配项',
            desc: deepSearch.status === 'error'
              ? '当前目录无匹配，且全盘深搜接口暂未成功响应，可点击重试或清空返回当前目录。'
              : '未在当前账号全盘与内层子目录中找到匹配文件名，可换个关键词或清空返回目录。',
            action: `<div class="row" style="justify-content:center;gap:8px">
              ${deepSearch.status === 'error' ? `<button type="button" class="btn sm secondary" data-act="retry-deep-search">${icon('refresh', 'sm')}重试全盘深搜</button>` : ''}
              <button type="button" class="btn sm primary" data-act="clear-search">${icon('close', 'sm')}清空返回目录</button>
            </div>`,
          });
          return;
        }
        fileListEl.innerHTML = empty({
          ic: 'folder',
          title: '当前目录为空',
          desc: '可以点击上方「新建文件夹」或先从搜盘/上传写入资料。',
        });
        return;
      }
      const selectableFiles = list.filter((f) => !f.systemProtected);
      const allSel = selectableFiles.length > 0 && selectableFiles.every((f) => mem.selected.has(f.fid));
      const someSel = selectableFiles.some((f) => mem.selected.has(f.fid));
      const cur = currentCrumb();
      fileListEl.innerHTML = `<div class="tbl-wrap"><table class="tbl">
        <thead><tr>
          <th style="width:36px" title="${selectableFiles.length < list.length ? '全选普通文件与目录（自动排除官方系统保护目录）' : '全选'}">${checkbox({ checked: allSel, attrs: `data-pick-all ${selectableFiles.length === 0 ? 'disabled' : ''} ${!allSel && someSel ? 'data-indeterminate="1"' : ''}`, label: '全选' })}</th>
          <th>${searching ? '文件名 / 所属路径' : '文件名'}</th>
          <th class="num" style="width:168px">大小</th>
          <th style="width:130px">更新时间</th>
          <th style="text-align:right;width:184px">操作</th>
        </tr></thead>
        <tbody>${list.map((f) => {
          const sel = mem.selected.has(f.fid);
          const pickLocked = Boolean(f.systemProtected || (f.renameDisabled && f.deleteDisabled));
          return `<tr data-fid="${esc(f.fid)}" class="${sel ? 'selected' : ''} ${f.systemProtected ? 'is-sys-protected' : ''} ${searching && f.isDeepResult ? 'is-deep-hit' : ''}">
            <td ${pickLocked ? `title="官方系统目录，已自动排除批量修改，点击文件夹名可直接进入浏览"` : ''}>${checkbox({ checked: sel, attrs: `data-pick-file="${esc(f.fid)}" ${pickLocked ? 'disabled' : ''}`, label: pickLocked ? `${f.name}（系统保护）` : `选择 ${f.name}` })}</td>
            <td data-file-name-cell="${esc(f.fid)}"></td>
            <td class="num small muted dir-size-td" data-dir-size-cell="${esc(f.fid)}"></td>
            <td class="small muted">${esc(fmtRel(f.updatedAt))}</td>
            <td style="text-align:right;white-space:nowrap">
              <button type="button" class="icon-btn sm bare" data-act="cross-disk-one" data-fid="${esc(f.fid)}" ${f.systemProtected ? 'disabled' : ''} title="${esc(f.systemProtected ? (f.protectedReason || '系统目录不可跨盘发送') : '跨盘发到其他网盘')}" aria-label="跨盘发到其他网盘">${icon('route', 'sm')}</button>
              <button type="button" class="icon-btn sm bare" data-act="share-one" data-fid="${esc(f.fid)}" ${f.systemProtected ? 'disabled' : ''} title="${esc(f.systemProtected ? (f.protectedReason || '系统目录不可分享') : '生成分享链接并收录入资料库')}" aria-label="生成分享链接并收录入资料库">${icon('link', 'sm')}</button>
              <button type="button" class="icon-btn sm bare" data-act="rename-one" data-fid="${esc(f.fid)}" ${f.renameDisabled ? 'disabled' : ''} title="${esc(f.renameDisabled ? (f.protectedReason || '官方系统目录，不支持重命名') : '重命名')}" aria-label="重命名">${icon('edit', 'sm')}</button>
              ${!f.isDir ? `<button type="button" class="icon-btn sm bare" data-act="download-one" data-fid="${esc(f.fid)}" title="下载到本地" aria-label="下载到本地">${icon('download', 'sm')}</button>` : ''}
              <button type="button" class="icon-btn sm bare" data-act="delete-one" data-fid="${esc(f.fid)}" ${f.deleteDisabled ? 'disabled' : ''} title="${esc(f.deleteDisabled ? (f.protectedReason || '官方系统目录，不支持删除') : '删除')}" aria-label="删除">${icon('trash', 'sm')}</button>
            </td>
          </tr>`;
        }).join('')}</tbody></table></div>`;
      const byFid = new Map(list.map((item) => [item.fid, item]));
      const nameCells = fileListEl.querySelectorAll('td[data-file-name-cell]');
      for (const td of nameCells) {
        const item = byFid.get(td.dataset.fileNameCell);
        if (item) populateNameCell(td, item, { query: q, showPath: searching, curPath: cur.path });
      }
      const sizeCells = fileListEl.querySelectorAll('td[data-dir-size-cell]');
      for (const td of sizeCells) {
        const item = byFid.get(td.dataset.dirSizeCell);
        if (item) populateSizeCell(td, item, acc.id);
      }
      const ind = fileListEl.querySelector('[data-indeterminate]');
      if (ind) ind.indeterminate = true;
    }

    function patchFolderSizeCell(f, accountId) {
      const cells = fileListEl.querySelectorAll('td[data-dir-size-cell]');
      for (const td of cells) {
        if (td.dataset.dirSizeCell === f.fid) {
          populateSizeCell(td, f, accountId);
          break;
        }
      }
    }

    async function scheduleFolderSizes(acc, cur, runSeq) {
      const dirs = mem.files.filter((f) => f.isDir && !(f.sizeBytes > 0));
      if (!dirs.length) return;
      const pending = [];
      for (const d of dirs) {
        const key = folderCacheKey(acc.id, d);
        const existing = mem.folderSizes.get(key);
        if (existing && existing.status === 'done') continue;
        mem.folderSizes.set(key, { status: 'loading', sizeBytes: 0, sizeText: '', fileCount: 0, dirCount: 0, partial: false, cached: false, deepLoading: false, error: '' });
        patchFolderSizeCell(d, acc.id);
        pending.push(d);
      }
      if (!pending.length) return;

      const ctrl = new AbortController();
      sizeAbortCtrl = ctrl;

      for (let i = 0; i < pending.length; i += FOLDER_SIZE_BATCH) {
        if (runSeq !== sizeRunSeq || ctrl.signal.aborted || String(mem.accountId) !== String(acc.id)) return;
        const batch = pending.slice(i, i + FOLDER_SIZE_BATCH);
        const payload = {
          accountId: acc.id,
          folders: batch.map((d) => ({
            id: d.fid,
            path: folderFullPath(d, cur),
            name: d.name,
          })),
        };
        try {
          const res = await folderSizesApi(payload, { signal: ctrl.signal });
          if (runSeq !== sizeRunSeq || ctrl.signal.aborted || String(mem.accountId) !== String(acc.id)) return;
          const resultsMap = (res && typeof res === 'object' && res.ok !== false)
            ? (res.results || res.data?.results || null)
            : null;
          if (!resultsMap || typeof resultsMap !== 'object') {
            const errMsg = (res && (res.message || res.error)) ? String(res.message || res.error) : '服务未返回统计结果';
            for (const d of batch) {
              mem.folderSizes.set(folderCacheKey(acc.id, d), { status: 'error', error: errMsg, sizeBytes: 0, sizeText: '', fileCount: 0, dirCount: 0, partial: false, cached: false, deepLoading: false });
              patchFolderSizeCell(d, acc.id);
            }
            continue;
          }
          for (const d of batch) {
            const fullPath = folderFullPath(d, cur);
            const raw = lookupFolderSizeResult(resultsMap, d, fullPath);
            const parsed = parseFolderSizeResult(raw);
            if (parsed) {
              mem.folderSizes.set(folderCacheKey(acc.id, d), parsed);
            } else {
              mem.folderSizes.set(folderCacheKey(acc.id, d), { status: 'error', error: '暂无统计结果', sizeBytes: 0, sizeText: '', fileCount: 0, dirCount: 0, partial: false, cached: false, deepLoading: false });
            }
            patchFolderSizeCell(d, acc.id);
          }
        } catch (err) {
          if (runSeq !== sizeRunSeq || ctrl.signal.aborted || String(mem.accountId) !== String(acc.id)) return;
          const errMsg = err?.message || '网络异常';
          for (const d of batch) {
            mem.folderSizes.set(folderCacheKey(acc.id, d), { status: 'error', error: errMsg, sizeBytes: 0, sizeText: '', fileCount: 0, dirCount: 0, partial: false, cached: false, deepLoading: false });
            patchFolderSizeCell(d, acc.id);
          }
        }
      }
    }

    async function requestSingleFolderSize(f, { deep = false } = {}) {
      const acc = currentAccount();
      if (!acc || !f || !f.isDir) return;
      const cur = currentCrumb();
      const runSeq = sizeRunSeq;
      const key = folderCacheKey(acc.id, f);
      const prev = mem.folderSizes.get(key);
      if (deep && prev && prev.status === 'done') {
        mem.folderSizes.set(key, { ...prev, deepLoading: true });
      } else {
        mem.folderSizes.set(key, { status: 'loading', sizeBytes: 0, sizeText: '', fileCount: 0, dirCount: 0, partial: false, cached: false, deepLoading: false, error: '' });
      }
      patchFolderSizeCell(f, acc.id);

      const signal = sizeAbortCtrl ? sizeAbortCtrl.signal : undefined;
      try {
        const fullPath = folderFullPath(f, cur);
        const res = await folderSizesApi({
          accountId: acc.id,
          folders: [{ id: f.fid, path: fullPath, name: f.name }],
          ...(deep ? { deep: true } : {}),
        }, { timeout: deep ? 90000 : 45000, signal });
        if (runSeq !== sizeRunSeq || String(mem.accountId) !== String(acc.id)) return;
        const resultsMap = (res && typeof res === 'object' && res.ok !== false)
          ? (res.results || res.data?.results || null)
          : null;
        const raw = lookupFolderSizeResult(resultsMap, f, fullPath);
        const parsed = parseFolderSizeResult(raw);
        if (parsed && parsed.status === 'done') {
          mem.folderSizes.set(key, parsed);
          patchFolderSizeCell(f, acc.id);
          if (deep) {
            toast(
              parsed.partial ? '深度统计已更新估算' : '已完成深度精确统计',
              `${f.name} · ${parsed.sizeText}${parsed.fileCount ? `（${parsed.fileCount} 项）` : ''}`,
              parsed.partial ? 'info' : 'ok',
              2600,
            );
          }
          return;
        }
        const errMsg = parsed?.error || (res && (res.message || res.error)) || '统计未完成';
        if (deep && prev && prev.status === 'done') {
          mem.folderSizes.set(key, { ...prev, deepLoading: false });
          patchFolderSizeCell(f, acc.id);
          toast('深度统计暂未完成', `${f.name}：${errMsg}`, 'warn', 3200);
        } else {
          mem.folderSizes.set(key, { status: 'error', error: String(errMsg), sizeBytes: 0, sizeText: '', fileCount: 0, dirCount: 0, partial: false, cached: false, deepLoading: false });
          patchFolderSizeCell(f, acc.id);
        }
      } catch (err) {
        if (runSeq !== sizeRunSeq || String(mem.accountId) !== String(acc.id)) return;
        if (deep && prev && prev.status === 'done') {
          mem.folderSizes.set(key, { ...prev, deepLoading: false });
          patchFolderSizeCell(f, acc.id);
          toast('深度统计暂未完成', err?.message || '请稍后重试', 'warn', 3200);
        } else {
          mem.folderSizes.set(key, { status: 'error', error: err?.message || '网络异常', sizeBytes: 0, sizeText: '', fileCount: 0, dirCount: 0, partial: false, cached: false, deepLoading: false });
          patchFolderSizeCell(f, acc.id);
        }
      }
    }

    async function loadDir({ resetSizeCache = false } = {}) {
      cancelFolderSizeJobs();
      const mySeq = sizeRunSeq;
      const acc = currentAccount();
      if (!acc) { renderFiles(); return; }
      if (resetSizeCache) clearAccountFolderSizes(acc.id);
      const c = currentCrumb();
      loading = true;
      lastError = '';
      mem.selected.clear();
      renderFiles();
      try {
        const res = await get('/files/list', { accountId: acc.id, dirId: c.id, dirPath: c.path }, { timeout: 30000 });
        if (mySeq !== sizeRunSeq || String(mem.accountId) !== String(acc.id)) return;
        mem.files = asList(res, 'files', 'items', 'list').map(normFile);
        if (res && res.ok === false) lastError = res.message || res.error || '读取目录失败';
      } catch (err) {
        if (mySeq !== sizeRunSeq || String(mem.accountId) !== String(acc.id)) return;
        mem.files = [];
        lastError = err.message || '无法读取该网盘目录';
      } finally {
        if (mySeq === sizeRunSeq) loading = false;
      }
      if (mySeq !== sizeRunSeq || String(mem.accountId) !== String(acc.id)) return;
      renderFiles();
      if (!lastError && mem.files.some((f) => f.isDir && !(f.sizeBytes > 0))) {
        scheduleFolderSizes(acc, c, mySeq);
      }
    }

    /* ---------- 已有云盘资料一键生成分享链并收录入资料库 ---------- */
    function openShareAndIndexModal(rawFiles) {
      const acc = currentAccount();
      if (!acc) return;
      const files = (rawFiles || []).filter((f) => !f.systemProtected);
      if (!files.length) {
        toast('请先勾选至少 1 个普通文件或文件夹', '官方系统保护目录不支持对外分享', 'warn');
        return;
      }
      const multi = files.length > 1;
      const defaultTitle = files.length === 1 ? files[0].name : `${files[0].name} 等 ${files.length} 项合集`;
      openModal({
        title: `生成分享链接并入资料库 · ${panInfo(acc.provider).name} (${files.length} 项)`,
        icon: 'link',
        wide: true,
        body: `<form class="stack" data-share-form autocomplete="off">
          <div class="notice">${icon('link')}<div>直接为网盘中已存在的历史资料、自行转存或他人分享保存到盘里的文件/目录生成官方分享链，并自动写入 <b>03 资料库</b>（便于立即复制发圈或推送聚合站拉新变现）。</div></div>
          ${multi ? `<div class="field"><span>建链方式</span><div class="row" style="gap:10px;flex-wrap:wrap">
            <label class="row" style="gap:6px;cursor:pointer"><input type="radio" name="mode" value="each" checked /> 逐项分别建链入库（每项独立生成分享链与资料库卡片）</label>
            <label class="row" style="gap:6px;cursor:pointer"><input type="radio" name="mode" value="bundle" /> 合并为 1 条合集分享链（打包入 1 张资料库卡片）</label>
          </div></div>` : '<input type="hidden" name="mode" value="each" />'}
          <div class="grid-2" style="gap:10px">
            <label class="field"><span>资料库收录标题${multi ? '（合集模式生效）' : ''}</span><input class="input" name="title" value="${esc(defaultTitle)}" placeholder="输入易读的推广标题" /></label>
            <label class="field"><span>自定义提取码（选填，留空由网盘决定）</span><input class="input mono" name="passcode" maxlength="8" placeholder="如：h5ad（夸克/阿里留空可免密）" /></label>
          </div>
          <label class="field"><span>资料简介（选填）</span><input class="input" name="summary" placeholder="一句话说明适用人群或内容亮点，便于推送到聚合搜盘页" /></label>
          <div class="stack" style="gap:8px;padding-top:4px">
            <label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" name="addToLibrary" checked /> <span>自动收录写入「03 资料库」</span></label>
            <label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" name="indexSubItems" checked /> <span>自动全层深度递归索引所有子目录与作品名（不限体积，无论嵌套多少层，搜任意内层作品均可命中并直达本合集）</span></label>
            <label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" name="autoPush" /> <span>入库后顺手推送至外部聚合搜盘站（已配置的默认 Webhook 目标）</span></label>
          </div>
          <div data-share-result></div>
        </form>`,
        foot: `<button type="button" class="btn ghost" data-close>关闭</button><button type="button" class="btn primary" data-go>${icon('link', 'sm')}立即生成分享链并入库</button>`,
        onMount: (m, close) => {
          const goBtn = m.querySelector('[data-go]');
          const resBox = m.querySelector('[data-share-result]');
          const renderShareResultsDom = (list) => {
            resBox.textContent = '';
            const wrap = document.createElement('div');
            wrap.className = 'stack mt-s';
            wrap.style.gap = '8px';
            wrap.style.maxHeight = '260px';
            wrap.style.overflowY = 'auto';

            for (const it of list) {
              if (!it.ok) {
                const notice = document.createElement('div');
                notice.className = 'notice warn';
                const icoSpan = document.createElement('span');
                icoSpan.innerHTML = icon('alert');
                const bodyDiv = document.createElement('div');
                const b = document.createElement('b');
                b.textContent = String(it.title || '未命名');
                bodyDiv.appendChild(b);
                bodyDiv.appendChild(document.createTextNode(`：${String(it.message || '建链失败')}`));
                notice.appendChild(icoSpan);
                notice.appendChild(bodyDiv);
                wrap.appendChild(notice);
                continue;
              }

              const card = document.createElement('div');
              card.className = 'card';
              card.style.padding = '10px 12px';

              const topRow = document.createElement('div');
              topRow.className = 'row between';
              topRow.style.gap = '8px';
              topRow.style.flexWrap = 'wrap';

              const leftRow = document.createElement('div');
              leftRow.className = 'row';
              leftRow.style.gap = '6px';
              leftRow.style.minWidth = '0';
              leftRow.style.flex = '1';
              leftRow.style.flexWrap = 'wrap';

              const panSpan = document.createElement('span');
              panSpan.innerHTML = panTag(it.provider || acc.provider);
              leftRow.appendChild(panSpan);

              const titleEl = document.createElement('b');
              titleEl.className = 'ellipsis';
              titleEl.textContent = String(it.title || '未命名');
              leftRow.appendChild(titleEl);

              const subCount = Number(it.subItemsCount || 0);
              if (subCount > 0) {
                const idxBadge = document.createElement('span');
                idxBadge.className = 'badge accent plain';
                idxBadge.textContent = `已索引内层 ${subCount} 项${it.sizeText ? ` · ${it.sizeText}` : ''}`;
                leftRow.appendChild(idxBadge);
              } else if (it.sizeText) {
                const sizeBadge = document.createElement('span');
                sizeBadge.className = 'badge muted plain';
                sizeBadge.textContent = String(it.sizeText);
                leftRow.appendChild(sizeBadge);
              }

              if (Number(it.sizeBytes || 0) >= 10 * 1024 ** 3) {
                const convBadge = document.createElement('span');
                convBadge.className = 'badge ok plain';
                convBadge.textContent = '≥10GB 高转化合集';
                leftRow.appendChild(convBadge);
              }

              if (it.pushed) {
                const pushedBadge = document.createElement('span');
                pushedBadge.className = 'badge ok plain';
                pushedBadge.textContent = '已推聚合站';
                leftRow.appendChild(pushedBadge);
              }

              const rightRow = document.createElement('div');
              rightRow.className = 'row';
              rightRow.style.gap = '6px';

              const copyBtn = document.createElement('button');
              copyBtn.type = 'button';
              copyBtn.className = 'btn xs';
              copyBtn.dataset.copyShare = `${it.shareUrl || ''}${it.passcode ? ` 提取码: ${it.passcode}` : ''}`;
              const copyIco = document.createElement('span');
              copyIco.innerHTML = icon('copy', 'sm');
              copyBtn.appendChild(copyIco);
              copyBtn.appendChild(document.createTextNode('复制链接'));
              rightRow.appendChild(copyBtn);

              if (it.shareUrl && /^https?:\/\//i.test(String(it.shareUrl))) {
                const openA = document.createElement('a');
                openA.className = 'btn xs ghost';
                openA.href = String(it.shareUrl);
                openA.target = '_blank';
                openA.rel = 'noopener noreferrer';
                openA.textContent = '打开';
                rightRow.appendChild(openA);
              }

              topRow.appendChild(leftRow);
              topRow.appendChild(rightRow);
              card.appendChild(topRow);

              const urlLine = document.createElement('div');
              urlLine.className = 'tiny mono muted mt-s ellipsis';
              urlLine.textContent = `${String(it.shareUrl || '')}${it.passcode ? ` · 提取码 ${String(it.passcode)}` : ''}`;
              card.appendChild(urlLine);

              if (Array.isArray(it.subItemsPreview) && it.subItemsPreview.length > 0) {
                const prevLine = document.createElement('div');
                prevLine.className = 'tiny muted mt-s ellipsis';
                const moreSuffix = subCount > it.subItemsPreview.length ? ` 等共 ${subCount} 项` : '';
                prevLine.textContent = `内层作品预览：${it.subItemsPreview.join(' / ')}${moreSuffix}`;
                card.appendChild(prevLine);
              }

              wrap.appendChild(card);
            }
            resBox.appendChild(wrap);
          };

          const run = () => busy(goBtn, async () => {
            const fd = formData(m.querySelector('[data-share-form]'));
            const mode = fd.mode === 'bundle' ? 'bundle' : 'each';
            const addToLibrary = Boolean(m.querySelector('input[name=addToLibrary]')?.checked);
            const indexSubItems = Boolean(m.querySelector('input[name=indexSubItems]')?.checked);
            const autoPush = Boolean(m.querySelector('input[name=autoPush]')?.checked);
            try {
              ctx.pulse({ pan: acc.provider, kind: 'share', stage: 5, strength: 3 });
              const cur = currentCrumb();
              const res = await post('/files/share-and-index', {
                accountId: acc.id,
                items: files.map((f) => {
                  const cachedSize = mem.folderSizes.get(folderCacheKey(acc.id, f));
                  const knownBytes = Math.max(Number(f.sizeBytes || 0), Number(cachedSize?.status === 'done' ? cachedSize.sizeBytes : 0));
                  return { fid: f.fid, fsId: f.fsId, path: folderFullPath(f, cur), name: f.name, isDir: f.isDir, sizeBytes: knownBytes };
                }),
                mode,
                title: (fd.title || '').trim(),
                summary: (fd.summary || '').trim(),
                passcode: (fd.passcode || '').trim(),
                addToLibrary,
                indexSubItems,
                autoPush,
              }, { timeout: 90000, allowFail: true });
              const list = asList(res, 'results');
              if (!res || res.ok === false) {
                toast('建链未成功', res?.message || '请检查该网盘登录态或文件分享权限', 'warn', 4500);
                if (!list.length) return;
              } else {
                const subTotal = Number(res.totalSubItemsIndexed || list.reduce((s, x) => s + Number(x.subItemsCount || 0), 0));
                const okMsg = res.message || `成功 ${res.succeededCount || list.length} 项${subTotal ? ` · 已索引内层 ${subTotal} 项作品` : ''}`;
                toast('已生成分享链并收录入库', okMsg, 'ok', 4800);
                ctx.bus.emit('library');
              }
              renderShareResultsDom(list);
              if (res?.indexedCount > 0) {
                goBtn.innerHTML = `${icon('arrowRight', 'sm')}前往 03 资料库查看`;
                goBtn.onclick = () => { close(); ctx.go('library'); };
              }
            } catch (err) { toastError(err, '生成分享链失败'); }
          });
          resBox.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-copy-share]');
            if (btn) copyText(btn.dataset.copyShare, '分享链接与提取码');
          });
          goBtn.onclick = run;
        },
      });
    }

    /* ---------- 自有云盘资料 2 步跨盘发送到其他网盘 ---------- */
    function openCrossDiskTransferModal(rawFiles) {
      const acc = currentAccount();
      if (!acc) {
        toast('请先选择来源网盘账号', '在左侧网盘账号栏选好要发出资料的网盘后重试', 'warn');
        return;
      }
      const files = (rawFiles || []).filter((f) => !f.systemProtected);
      if (!files.length) {
        toast('请先勾选要跨盘发送的文件或文件夹', '点击文件左侧复选框勾选后再点「跨盘发到其他网盘」，或直接点击右侧每行的跨盘图标（系统保护目录自动跳过）', 'warn', 4200);
        return;
      }
      const allAccounts = getAccounts();
      const srcBrand = panId(acc.provider);
      const srcHealth = accountHealthState(acc);
      const previewList = files.slice(0, 3).map((f) => esc(f.name)).join('、');
      const previewText = files.length > 3 ? `${previewList} 等 ${files.length} 项` : previewList;
      const totalKnownBytes = files.reduce((sum, f) => {
        const cached = mem.folderSizes.get(folderCacheKey(acc.id, f));
        return sum + Math.max(Number(f.sizeBytes || 0), Number(cached?.status === 'done' ? cached.sizeBytes : 0));
      }, 0);
      const sizeText = totalKnownBytes > 0 ? ` · 约 ${esc(fmtBytes(totalKnownBytes))}` : '';
      const defaultTitle = files.length === 1 ? files[0].name : `${files[0].name} 等 ${files.length} 项`;

      const accountCards = allAccounts.map((a) => {
        const p = panInfo(a.provider);
        const brand = panId(a.provider);
        const isSourceSame = String(a.id) === String(acc.id);
        const isSameBrand = !isSourceSame && brand === srcBrand;
        const health = accountHealthState(a);
        const uploadable = ['relay', 'cold'].includes(p.kind);
        const canPick = !isSourceSame && uploadable && health.ready;
        const apiProvider = String(a.provider || '').trim().toLowerCase();

        let subText = '';
        if (isSourceSame) subText = `当前来源账号 · ${a.name || ''}`;
        else if (!uploadable) subText = `暂不支持写入 · ${a.name || ''}`;
        else if (!health.ready) subText = `${health.text} · ${a.name || ''}`;
        else if (isSameBrand) subText = `${a.name || ''}（同品牌其他号${health.lowText ? ` · ${health.lowText}` : ''}）`;
        else subText = `${a.name || ''}${health.lowText ? ` · ${health.lowText}` : ''}`;

        const cardTip = isSourceSame
          ? '不能传回当前同一个来源账号，可选择其他网盘或同品牌其他账号'
          : (!canPick ? subText : `${p.name} · ${subText}`);

        return { a, p, isSourceSame, isSameBrand, health, canPick, apiProvider, subText, cardTip };
      });
      const selectableCount = accountCards.filter((c) => c.canPick).length;

      openModal({
        title: `跨盘发到其他网盘 · ${panInfo(acc.provider).name} · ${acc.name}`,
        icon: 'route',
        wide: true,
        body: `<form class="stack" data-xd-form autocomplete="off">
          <div class="notice">${icon('shield')}<div><b>将要发出的资料：</b>已选 <b>${files.length}</b> 项（${previewText}${sizeText}），<b>原网盘文件完全保留不动</b>，不会删除或改动来源网盘中的任何文件。</div></div>
          ${!srcHealth.ready ? `<div class="notice warn">${icon('alert')}<div>当前来源账号「${esc(acc.name)}」状态显示为「${esc(srcHealth.text)}」，若读取失败请先到 04 网盘号池更新登录凭据。</div></div>` : ''}
          <div class="stack" style="gap:8px">
            <div class="row between" style="gap:8px;flex-wrap:wrap">
              <div class="row" style="gap:8px">
                <b>第 1 步 · 选目标网盘（可多选）</b>
                <span class="badge accent plain" data-xd-count>已选 0 个目标账号</span>
              </div>
              ${selectableCount > 0 ? `<div class="row" style="gap:6px">
                <button type="button" class="btn xs secondary" data-xd-all>全选其他网盘 (${selectableCount})</button>
                <button type="button" class="btn xs ghost" data-xd-none>清空</button>
              </div>` : ''}
            </div>
            ${accountCards.length ? `<div class="target-grid ready" style="grid-template-columns:repeat(auto-fill,minmax(182px,1fr))" data-xd-targets>
              ${accountCards.map((c) => `
                <label class="target target-ready ${c.canPick ? (c.health.lowSpace ? 'is-low-space' : '') : 'disabled'}" title="${esc(c.cardTip)}">
                  <input type="checkbox" name="targetAccount" value="${esc(c.a.id)}" data-provider="${esc(c.apiProvider)}" ${c.canPick ? '' : 'disabled'} />
                  <span class="pan-dot" style="--pan-c:${esc(c.p.color)}">${esc(c.p.mark)}</span>
                  <span class="target-meta">
                    <span class="target-name ellipsis">${esc(c.p.name)}</span>
                    <span class="target-sub ellipsis ${c.canPick && c.health.lowSpace ? 'is-low-space' : ''}">${esc(c.subText)}</span>
                  </span>
                  <span class="tick">${icon('check', 'sm')}</span>
                </label>`).join('')}
            </div>` : ''}
            ${selectableCount === 0 ? `<div class="ready-targets-empty">
              <div class="row" style="gap:8px">${icon('alert')}<span>除当前来源账号外，暂未发现其他在线可用的目标网盘账号。请先到「04 网盘号池」添加或测活其他网盘账号。</span></div>
            </div>` : ''}
          </div>
          <div class="stack" style="gap:8px;padding-top:4px;border-top:1px solid var(--line)">
            <b>第 2 步 · 顺手设置</b>
            <label class="row" style="gap:8px;cursor:pointer">
              <input type="checkbox" name="createShareLinks" checked />
              <span>传完顺手生成多盘公开分享链，并自动收录到「03 资料库」</span>
            </label>
            <div class="muted small" data-xd-share-hint>传输完成后自动在目标网盘生成公开分享链并合入「03 资料库」（之前传过同一份资料时自动补充合并到原卡片，不产生重复条）。</div>
            <details class="push-adv-details">
              <summary>目标存放目录与备注（默认按原资料名自动建目录，一般不用改）</summary>
              <div class="stack mt-s" style="gap:10px">
                <label class="field">
                  <span>目标存放目录（选填，留空则自动放在目标网盘根目录）</span>
                  <input class="input" name="targetBaseDir" placeholder="例如：跨盘资料/2026合集" />
                </label>
                <div class="grid-2" style="gap:10px">
                  <label class="field">
                    <span>资料名称 / 任务标题（选填）</span>
                    <input class="input" name="title" placeholder="${esc(defaultTitle)}" />
                  </label>
                  <label class="field">
                    <span>资料简介 / 备注（选填，入库时展示）</span>
                    <input class="input" name="summary" placeholder="补充一句话说明内容亮点或适用人群" />
                  </label>
                </div>
              </div>
            </details>
          </div>
        </form>`,
        foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-go>${icon('route', 'sm')}开始跨盘发送</button>`,
        onMount: (m, close) => {
          const goBtn = m.querySelector('[data-go]');
          const countEl = m.querySelector('[data-xd-count]');
          const shareCb = m.querySelector('input[name=createShareLinks]');
          const shareHint = m.querySelector('[data-xd-share-hint]');
          const targetInputs = () => Array.from(m.querySelectorAll('input[name=targetAccount]:not(:disabled)'));
          const syncSelectedCount = () => {
            const n = targetInputs().filter((cb) => cb.checked).length;
            if (countEl) countEl.textContent = `已选 ${n} 个目标账号`;
          };
          const syncShareHint = () => {
            if (!shareHint || !shareCb) return;
            shareHint.textContent = shareCb.checked
              ? '传输完成后自动在目标网盘生成公开分享链并合入「03 资料库」（之前传过同一份资料时自动补充合并到原卡片，不产生重复条）。'
              : '仅私密转存文件到目标网盘，不在源网盘或目标网盘生成任何临时/公开分享链，不写入「03 资料库」。';
          };

          m.querySelector('[data-xd-targets]')?.addEventListener('change', syncSelectedCount);
          m.querySelector('[data-xd-all]')?.addEventListener('click', () => {
            for (const cb of targetInputs()) cb.checked = true;
            syncSelectedCount();
          });
          m.querySelector('[data-xd-none]')?.addEventListener('click', () => {
            for (const cb of targetInputs()) cb.checked = false;
            syncSelectedCount();
          });
          shareCb?.addEventListener('change', syncShareHint);
          syncSelectedCount();
          syncShareHint();

          goBtn.onclick = () => busy(goBtn, async () => {
            const selected = targetInputs().filter((cb) => cb.checked);
            if (!selected.length) {
              toast('请至少选择 1 个目标网盘账号', '请先在「第 1 步」勾选要接收文件的目标网盘', 'warn');
              return;
            }
            const cur = currentCrumb();
            const fd = formData(m.querySelector('[data-xd-form]'));
            const createShareLinks = Boolean(shareCb?.checked);
            const targetAccounts = selected.map((cb) => ({
              accountId: String(cb.value || '').trim(),
              provider: String(cb.dataset.provider || '').trim().toLowerCase(),
            }));
            const items = files.map((f) => {
              const cachedSize = mem.folderSizes.get(folderCacheKey(acc.id, f));
              const knownBytes = Math.max(Number(f.sizeBytes || 0), Number(cachedSize?.status === 'done' ? cachedSize.sizeBytes : 0));
              return {
                fid: f.fid,
                fsId: f.fsId,
                path: folderFullPath(f, cur),
                name: f.name,
                isDir: f.isDir,
                sizeBytes: knownBytes,
                ...(f.mimeType ? { mimeType: f.mimeType } : {}),
                ...(f.phase ? { phase: f.phase } : {}),
              };
            });
            try {
              let allowUnconfiguredXunleiKeyword = false;
              if (createShareLinks && targetAccounts.some((ta) => String(ta.provider || '').toLowerCase() === 'xunlei')) {
                const xlAcc = targetAccounts.find((ta) => String(ta.provider || '').toLowerCase() === 'xunlei');
                const xlGuard = await ensureXunleiPublishReady({
                  targets: ['xunlei'],
                  targetAccountIds: xlAcc?.accountId ? { xunlei: xlAcc.accountId } : {},
                });
                if (!xlGuard.proceed) return;
                allowUnconfiguredXunleiKeyword = Boolean(xlGuard.allowUnconfiguredXunleiKeyword);
              }
              ctx.pulse({ pan: acc.provider, kind: 'bridge', stage: 5, strength: 3 });
              const res = await post('/files/cross-disk-transfer', {
                sourceAccountId: acc.id,
                items,
                targetAccounts,
                createShareLinks,
                enforceXunleiKeywordDir: Boolean(createShareLinks),
                allowUnconfiguredXunleiKeyword,
                targetBaseDir: String(fd.targetBaseDir || '').trim(),
                title: String(fd.title || '').trim(),
                summary: String(fd.summary || '').trim(),
              }, { timeout: 30000 });
              const tid = String(res?.taskId || res?.task?.id || '');
              toast(
                '已加入跨盘发送任务队列',
                `正在把「${defaultTitle}」发往 ${targetAccounts.length} 个目标网盘（原网盘文件完全保留不动）`,
                'ok',
                4600
              );
              close();
              if (ctx.refreshTasks) await ctx.refreshTasks().catch(() => {});
              if (ctx.openTasksDrawer) ctx.openTasksDrawer({ filter: 'active', highlightTaskId: tid });
              else ctx.go?.('ingest');
            } catch (err) {
              toastError(err, '创建跨盘发送任务失败');
            }
          });
        },
      });
    }

    /* ---------- 新建文件夹 ---------- */
    function openMkdirModal() {
      const acc = currentAccount();
      if (!acc) return;
      const c = currentCrumb();
      openModal({
        title: `新建文件夹 · ${acc.name}`,
        icon: 'folderPlus',
        body: `<form class="stack" data-mkdir-form autocomplete="off">
          <div class="muted small">当前位置：<span class="mono">${esc(c.path)}</span></div>
          <label class="field"><span>新文件夹名称</span><input class="input" name="name" required placeholder="例如：2026_Python课件合集" autofocus /></label>
        </form>`,
        foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-go>${icon('check', 'sm')}立即创建</button>`,
        onMount: (m, close) => {
          const submit = () => busy(m.querySelector('[data-go]'), async () => {
            const name = m.querySelector('input[name=name]').value.trim();
            if (!name) { toast('请输入文件夹名称', '', 'warn'); return; }
            try {
              await post('/files/mkdir', { accountId: acc.id, parentDirId: c.id, parentDirPath: c.path, name });
              toast('文件夹已创建', name, 'ok');
              close();
              loadDir({ resetSizeCache: true });
            } catch (err) { toastError(err, '创建文件夹失败'); }
          });
          m.querySelector('[data-go]').addEventListener('click', submit);
          m.querySelector('[data-mkdir-form]').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
        },
      });
    }

    /* ---------- 云端智能整理归类工坊（双栏实时预览） ---------- */
    function openOrganizeModal() {
      const acc = currentAccount();
      if (!acc) return;
      const cur = currentCrumb();
      const selFiles = pickedFiles().filter((f) => !f.systemProtected && !f.renameDisabled);
      let strategy = selFiles.length > 0 ? 'custom_folder' : 'by_series';
      let targetFolderName = '';
      let latestPreview = null;

      const STRATEGIES = [
        { id: 'by_series', name: '按剧名 / 公共前缀自动建文件夹归拢', desc: '自动识别散落的同系列多集视频或课件（如第01集 / EP01），合并移入同名新文件夹' },
        { id: 'by_type', name: '按文件类型自动分类', desc: '自动归入「视频 / 文档课件 / 压缩包 / 工具软件 / 图片」等规范化分类目录' },
        { id: 'custom_folder', name: '将已勾选文件归入新建文件夹', desc: selFiles.length ? `已勾选 ${selFiles.length} 个可整理项，自定义文件夹名一键归拢` : '请先在列表勾选文件，或改用上方两种全目录自动整理策略' },
      ];

      openModal({
        title: `云端智能整理归类工坊 · ${acc.name} (${cur.name})`,
        icon: 'layers',
        wide: true,
        body: `
          <div class="org-grid">
            <div class="stack" style="gap:10px">
              <div class="section-label" style="margin:0">${icon('sliders', 'sm')}选择整理策略</div>
              <div class="stack" style="gap:8px" data-org-modes>
                ${STRATEGIES.map((st) => `
                  <label class="org-mode-card ${st.id === strategy ? 'active' : ''}">
                    <input type="radio" name="orgStrategy" value="${esc(st.id)}" ${st.id === strategy ? 'checked' : ''} />
                    <div style="min-width:0;flex:1">
                      <div class="row-title" style="font-size:13.5px">${esc(st.name)}</div>
                      <div class="tiny muted mt-s">${esc(st.desc)}</div>
                    </div>
                    ${icon('check', 'tick')}
                  </label>`).join('')}
              </div>
              <label class="field" data-org-folder-wrap ${strategy === 'custom_folder' ? '' : 'hidden'}>
                <span>新建目标文件夹名称</span>
                <input class="input" name="targetFolderName" value="${esc(targetFolderName)}" placeholder="例如：2026_Python 实战专题" />
              </label>
              <div class="notice">${icon('shield')}<div>整理仅移动普通文件/目录，<b>自动跳过全部「系统保护」官方目录</b>；预览满意后再执行真实云端建目录与移动。</div></div>
            </div>
            <div class="panel" style="display:flex;flex-direction:column;min-height:310px">
              <div class="panel-head">
                <h3>${icon('eye')}云端归类实时预览</h3>
                <span class="panel-sub" data-org-stat>计算中…</span>
                <div class="panel-actions"><button type="button" class="btn xs ghost" data-org-refresh>${icon('refresh', 'sm')}刷新预览</button></div>
              </div>
              <div class="panel-body" style="flex:1;overflow-y:auto;max-height:360px" data-org-preview>
                <div class="empty"><span class="spinner"></span></div>
              </div>
            </div>
          </div>`,
        foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-org-apply disabled>${icon('layers', 'sm')}立即执行云端整理</button>`,
        onMount: (m, close) => {
          const previewEl = m.querySelector('[data-org-preview]');
          const statEl = m.querySelector('[data-org-stat]');
          const applyBtn = m.querySelector('[data-org-apply]');
          const folderWrap = m.querySelector('[data-org-folder-wrap]');
          const folderInput = m.querySelector('input[name=targetFolderName]');

          const buildReq = () => ({
            accountId: acc.id,
            dirId: cur.id,
            dirPath: cur.path,
            strategy,
            targetFolderName: (folderInput?.value || '').trim(),
            selectedFids: selFiles.map((f) => f.fid),
          });

          const renderPreview = (res) => {
            latestPreview = res;
            const groups = asList(res, 'groups', 'plan', 'folders');
            const totalToMove = Number(pick(res, 'totalToMove', 'moveCount') ?? groups.reduce((s, g) => s + asList(g, 'items', 'files').length, 0));
            const skippedProt = Number(pick(res, 'skippedProtectedCount', 'skippedCount') || 0);
            statEl.textContent = `新建 ${groups.length} 目录 · 移动 ${totalToMove} 项`;
            applyBtn.disabled = groups.length === 0 || totalToMove === 0;
            applyBtn.innerHTML = `${icon('layers', 'sm')}立即执行云端整理${totalToMove ? `（移入 ${totalToMove} 项）` : ''}`;

            const protBanner = skippedProt > 0
              ? `<div class="notice mb-s">${icon('shield')}<div>已自动跳过 <b>${skippedProt}</b> 个官方「系统保护」目录，保障系统目录安全。</div></div>`
              : '';

            if (!groups.length || totalToMove === 0) {
              previewEl.innerHTML = protBanner + empty({
                ic: 'folder',
                title: strategy === 'custom_folder' && !selFiles.length
                  ? '尚未勾选要归入的文件'
                  : strategy === 'custom_folder' && !(folderInput?.value || '').trim()
                    ? '请输入新建目标文件夹名称'
                    : '当前目录下暂无可自动归拢的散落文件',
                desc: pick(res, 'message') || '文件可能已经归类整齐，或尝试切换另一种整理策略预览。',
              });
              return;
            }

            previewEl.innerHTML = protBanner + `<div class="stack" style="gap:10px">${groups.map((g) => {
              const items = asList(g, 'items', 'files');
              return `<div class="org-group-card">
                <div class="row between" style="gap:8px;flex-wrap:wrap">
                  <div class="row" style="gap:7px">
                    <span class="file-ico sm is-dir">${icon('folderPlus', 'sm')}</span>
                    <b>${esc(pick(g, 'folderName', 'name', 'targetFolder') || '未命名目录')}</b>
                    ${badge(`${items.length} 项`, 'accent plain')}
                  </div>
                  ${g.reason ? `<span class="tiny muted">${esc(g.reason)}</span>` : ''}
                </div>
                <div class="org-group-items mt-s">
                  ${items.slice(0, 12).map((it) => `<span class="badge plain muted" title="${esc(it.name)}">${icon(it.isDir ? 'folder' : 'doc', 'sm')} <span class="ellipsis" style="max-width:210px">${esc(it.name)}</span></span>`).join('')}
                  ${items.length > 12 ? `<span class="tiny muted">等共 ${items.length} 项</span>` : ''}
                </div>
              </div>`;
            }).join('')}</div>`;
          };

          const runPreview = debounce(async () => {
            if (strategy === 'custom_folder' && (!selFiles.length || !(folderInput?.value || '').trim())) {
              renderPreview({ groups: [], totalToMove: 0 });
              return;
            }
            previewEl.innerHTML = '<div class="empty"><span class="spinner"></span><div class="small muted mt-s">正在分析云端目录结构…</div></div>';
            applyBtn.disabled = true;
            try {
              const res = await post('/files/organize/preview', buildReq(), { timeout: 25000, allowFail: true });
              if (res && res.ok === false) {
                previewEl.innerHTML = empty({ ic: 'alert', title: '预览未成功', desc: res.message || res.error || '请稍后重试' });
                statEl.textContent = '预览失败';
                return;
              }
              renderPreview(res || {});
            } catch (err) {
              previewEl.innerHTML = empty({ ic: 'alert', title: '预览请求失败', desc: err.message });
              statEl.textContent = '失败';
            }
          }, 200);

          m.querySelector('[data-org-modes]').addEventListener('change', (e) => {
            if (e.target.name !== 'orgStrategy') return;
            strategy = e.target.value;
            m.querySelectorAll('.org-mode-card').forEach((card) => {
              const r = card.querySelector('input[type=radio]');
              card.classList.toggle('active', Boolean(r && r.checked));
            });
            folderWrap.hidden = strategy !== 'custom_folder';
            runPreview();
          });
          folderInput?.addEventListener('input', runPreview);
          m.querySelector('[data-org-refresh]')?.addEventListener('click', () => runPreview());

          applyBtn.addEventListener('click', () => busy(applyBtn, async () => {
            try {
              ctx.pulse({ pan: acc.provider, kind: 'process', stage: 2, strength: 3 });
              const res = await post('/files/organize/apply', {
                ...buildReq(),
                groups: asList(latestPreview, 'groups', 'plan', 'folders'),
              }, { timeout: 120000, allowFail: true });
              if (res && res.ok === false) {
                toast('云端整理未完成', res.message || res.error || '请查看目录状态', 'warn', 4600);
                return;
              }
              const moved = Number(pick(res, 'movedCount', 'succeeded', 'totalMoved') ?? 0);
              const createdArr = Array.isArray(res?.createdFolders) ? res.createdFolders : null;
              const foldersCount = Number(pick(res, 'succeededGroups', 'foldersCreated', 'createdDirs', 'groupCount') ?? (createdArr ? createdArr.length : asList(latestPreview, 'groups').length));
              const skipped = Number(pick(res, 'skippedProtectedCount', 'skipped') || 0);
              const summaryText = pick(res, 'message') || `归类 ${foldersCount} 个目录，移动 ${moved} 项${skipped ? ` · 自动跳过 ${skipped} 项系统保护目录` : ''}`;
              toast('云端智能整理完成', summaryText, 'ok', 4600);
              close();
              loadDir({ resetSizeCache: true });
            } catch (err) { toastError(err, '执行云端整理失败'); }
          }));

          runPreview();
        },
      });
    }

    /* ---------- 批量重命名（实时双栏预览工坊） ---------- */
    function openBatchRenameModal(targetFiles) {
      const acc = currentAccount();
      if (!acc || !targetFiles.length) return;
      const excluded = targetFiles.filter((f) => f.renameDisabled || f.systemProtected);
      const editable = targetFiles.filter((f) => !f.renameDisabled && !f.systemProtected);
      if (!editable.length) {
        const names = excluded.map((f) => f.name).join('、');
        toast('不可重命名', `${names || '所选条目'}为官方系统受保护目录，网盘不支持重命名`, 'warn', 4200);
        return;
      }
      let latestPreview = [];
      let serverExcludedNames = [];

      openModal({
        title: `批量重命名实时预览工坊 · 已选 ${editable.length} 项`,
        icon: 'edit',
        wide: true,
        body: `
          <div data-rn-protected-banner>
            ${excluded.length ? `<div class="notice mb-s">${icon('shield')}<div>已自动排除 ${excluded.length} 个官方受保护的系统目录：<b>${esc(excluded.map((f) => f.name).join('、'))}</b></div></div>` : ''}
          </div>
          <form class="stack" data-rn-form autocomplete="off">
            <div class="grid grid-2">
              <label class="field"><span>统一前缀</span><input class="input" name="prefix" placeholder="例如：【禾杨整理】" /></label>
              <label class="field"><span>统一后缀（自动保留扩展名）</span><input class="input" name="suffix" placeholder="例如：_高清修订版" /></label>
            </div>
            <div class="grid grid-3">
              <label class="field"><span>查找内容</span><input class="input" name="find" placeholder="要替换的文字或正则" /></label>
              <label class="field"><span>替换为</span><input class="input" name="replace" placeholder="留空表示删除命中词" /></label>
              <div class="field"><span>匹配模式</span>${switchEl({ name: 'useRegex', title: '启用正则', checked: false })}</div>
            </div>
            <div class="grid grid-2">
              ${switchEl({ name: 'removeAds', title: '智能去除引流广告词', desc: '自动剔除网址、微信号、群号及常见引流括号词', checked: true })}
              ${switchEl({ name: 'renumber', title: '序号重排（如 01_、02_）', desc: '按列表顺序统一添加规范化前置序号', checked: false })}
            </div>
            <div class="grid grid-3" data-rn-num hidden>
              <label class="field"><span>起始序号</span><input class="input" type="number" name="start" min="0" value="1" /></label>
              <label class="field"><span>序号位数（补零）</span><input class="input" type="number" name="pad" min="1" max="5" value="2" /></label>
              <label class="field"><span>连接符</span><input class="input mono" name="separator" value="_" /></label>
            </div>
            ${switchEl({ name: 'pinyinEnabled', title: '首字汉语拼音首字母前缀（如 A 阿呆…、B 本草…）', desc: '按首个有效汉字拼音或英文字母自动添加 A~Z 检索索引（自动跳过开头【】《》等符号）', checked: false })}
            <div class="grid grid-3" data-rn-pinyin hidden>
              <label class="field"><span>索引分隔符</span>
                <select class="select" name="pinyinSep">
                  <option value=" ">空格（A 阿呆…）</option>
                  <option value=". ">圆点（A. 阿呆…）</option>
                  <option value="_">下划线（A_阿呆…）</option>
                  <option value="-">短横（A-阿呆…）</option>
                  <option value="bracket">方括号（[A] 阿呆…）</option>
                </select>
              </label>
              <label class="field"><span>数字 / 符号开头</span>
                <select class="select" name="pinyinFallback">
                  <option value="">不加前缀</option>
                  <option value="#">归入 # 号索引</option>
                </select>
              </label>
              <div class="field"><span>防重复叠加</span>${switchEl({ name: 'pinyinDedupe', title: '智能防重复', desc: '已有首字母先去旧再加新', checked: true })}</div>
            </div>
          </form>
          <div class="section-label">${icon('eye', 'sm')}原名 → 新名实时逐行预览 <span class="badge plain accent" data-rn-stat>计算中…</span></div>
          <div class="panel"><div class="tbl-wrap" style="max-height:280px" data-rn-preview><div class="empty"><span class="spinner"></span></div></div></div>`,
        foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-rn-apply disabled>${icon('check', 'sm')}确认应用重命名</button>`,
        onMount: (m, close) => {
          const form = m.querySelector('[data-rn-form]');
          const numRow = m.querySelector('[data-rn-num]');
          const pinyinRow = m.querySelector('[data-rn-pinyin]');
          const previewEl = m.querySelector('[data-rn-preview]');
          const statEl = m.querySelector('[data-rn-stat]');
          const bannerEl = m.querySelector('[data-rn-protected-banner]');
          const applyBtn = m.querySelector('[data-rn-apply]');

          const buildPayload = () => {
            const d = formData(form);
            const cur = currentCrumb();
            const items = editable.map((f) => ({
              fid: f.fid,
              fsId: f.fsId,
              name: f.name,
              path: folderFullPath(f, cur),
              isDir: f.isDir,
              systemProtected: f.systemProtected,
              renameDisabled: f.renameDisabled,
              protectedReason: f.protectedReason,
            }));
            return {
              accountId: acc.id,
              items,
              rules: {
                prefix: d.prefix || '',
                suffix: d.suffix || '',
                find: d.find || '',
                replace: d.replace || '',
                useRegex: Boolean(d.useRegex),
                stripAds: Boolean(d.removeAds),
                sequence: {
                  enabled: Boolean(d.renumber),
                  start: Number(d.start ?? 1),
                  padWidth: Number(d.pad ?? 2),
                  separator: d.separator ?? '_',
                  position: 'prefix',
                },
                pinyinInitial: {
                  enabled: Boolean(d.pinyinEnabled),
                  separator: d.pinyinSep !== undefined ? d.pinyinSep : ' ',
                  uppercase: true,
                  dedupeExisting: Boolean(d.pinyinDedupe),
                  nonLetterFallback: d.pinyinFallback || '',
                },
              },
            };
          };

          const renderProtectedBanner = () => {
            if (!bannerEl) return;
            const mergedNames = [...new Set([...excluded.map((f) => f.name), ...serverExcludedNames])];
            bannerEl.innerHTML = mergedNames.length
              ? `<div class="notice mb-s">${icon('shield')}<div>已自动排除 ${mergedNames.length} 个官方受保护的系统目录：<b>${esc(mergedNames.join('、'))}</b></div></div>`
              : '';
          };

          const renderPreview = (rows, skippedNames = []) => {
            latestPreview = rows;
            serverExcludedNames = Array.isArray(skippedNames) ? skippedNames : [];
            renderProtectedBanner();
            const changedCount = rows.filter((r) => r.changed && !r.conflict && !r.locked).length;
            const conflictCount = rows.filter((r) => r.conflict).length;
            const lockedCount = rows.filter((r) => r.locked).length;
            statEl.textContent = `将修改 ${changedCount} 项${conflictCount ? ` · 冲突 ${conflictCount} 项` : ''}${lockedCount ? ` · 跳过系统目录 ${lockedCount} 项` : ''}`;
            applyBtn.disabled = changedCount === 0 || conflictCount > 0;
            previewEl.innerHTML = `<table class="tbl">
              <thead><tr><th>原文件名</th><th style="width:28px"></th><th>新文件名（预览）</th><th style="width:110px">状态</th></tr></thead>
              <tbody>${rows.map((r) => `<tr>
                <td class="mono small muted" style="word-break:break-all">${esc(r.before)}</td>
                <td style="text-align:center;color:var(--accent)">${icon('arrowRight', 'sm')}</td>
                <td class="mono small" style="word-break:break-all;font-weight:${r.changed && !r.locked ? 700 : 400};color:${r.conflict ? 'var(--danger)' : r.locked ? 'var(--text-3)' : r.changed ? 'var(--ok)' : 'var(--text-2)'}">${esc(r.after)}</td>
                <td title="${esc(r.skippedReason || '')}">${r.conflict ? badge('重名冲突', 'danger') : r.locked ? badge('系统保护跳过', 'muted') : r.changed ? badge('将变更', 'ok') : badge('无变化', 'muted')}</td>
              </tr>`).join('')}</tbody></table>`;
          };

          const runPreview = debounce(async () => {
            try {
              const res = await post('/files/batch-rename/preview', buildPayload(), { timeout: 15000 });
              const rows = asList(res, 'previews', 'preview', 'items', 'results');
              const skippedNames = Array.isArray(res?.skippedProtectedNames)
                ? res.skippedProtectedNames
                : rows.filter((r) => r.locked).map((r) => r.before || r.name).filter(Boolean);
              renderPreview(rows, skippedNames);
            } catch (err) {
              previewEl.innerHTML = `<div class="empty">${icon('alert')}<div class="empty-desc">${esc(err.message)}</div></div>`;
              applyBtn.disabled = true;
            }
          }, 220);

          form.addEventListener('input', runPreview);
          form.addEventListener('change', (e) => {
            if (e.target.name === 'renumber') numRow.hidden = !e.target.checked;
            if (e.target.name === 'pinyinEnabled') pinyinRow.hidden = !e.target.checked;
            runPreview();
          });

          applyBtn.addEventListener('click', () => busy(applyBtn, async () => {
            try {
              ctx.pulse({ pan: acc.provider, kind: 'process', stage: 3, strength: 3 });
              const base = buildPayload();
              const res = await post('/files/batch-rename/apply', { ...base, previews: latestPreview }, { timeout: 120000, allowFail: true });
              const list = asList(res, 'results', 'items');
              const okCount = Number(pick(res, 'succeeded', 'okCount') ?? list.filter((x) => x.ok !== false && !x.skipped).length);
              const failCount = Number(pick(res, 'failed', 'failCount') ?? list.filter((x) => x.ok === false && !x.skipped).length);
              const backendSkipped = Number(pick(res, 'skippedProtectedCount', 'skipped') ?? list.filter((x) => x.skipped).length);
              const totalSkipped = backendSkipped + excluded.length;
              const detail = totalSkipped > 0
                ? `成功 ${okCount} 项 · 自动跳过 ${totalSkipped} 项系统保护目录 · ${failCount} 失败`
                : `成功 ${okCount} 项${failCount ? `，失败 ${failCount} 项` : ''}`;
              toast(failCount ? '批量重命名部分完成' : '批量重命名全部完成', detail, failCount ? 'warn' : 'ok', 4600);
              close();
              if (isSearchActive()) runDeepSearch(mem.filter);
              else loadDir({ resetSizeCache: true });
            } catch (err) { toastError(err, '批量重命名失败'); }
          }));

          runPreview();
        },
      });
    }

    /* ---------- 勾选批量下载到本地 ---------- */
    function openBatchDownloadModal(targetFiles) {
      const acc = currentAccount();
      if (!acc || !targetFiles.length) return;
      const downloadable = targetFiles.filter((f) => !f.isDir);
      if (!downloadable.length) {
        toast('请至少勾选 1 个文件', '当前仅勾选了文件夹，请先进入目录勾选具体文件下载', 'warn');
        return;
      }
      openModal({
        title: `批量下载到本地 · 已选 ${downloadable.length} 个文件`,
        icon: 'download',
        body: `<form class="stack" data-dl-form autocomplete="off">
          <div class="notice">${icon('info')}<div>将创建异步流式下载任务并实时显示速率与进度；可在「上传加工 → 实时任务队列」追踪或随时暂停/取消。</div></div>
          <label class="field">
            <span>本机保存目录（绝对路径）</span>
            <div class="input-group">
              <input class="input mono" name="targetDir" value="${esc(mem.downloadDir)}" placeholder="例如：D:\\禾杨下载缓存" required autofocus />
              <button type="button" class="btn sm secondary" data-dl-browse>${icon('folder', 'sm')}选择保存目录</button>
            </div>
          </label>
          <div class="small muted">包含文件：${esc(downloadable.slice(0, 4).map((f) => f.name).join('、'))}${downloadable.length > 4 ? ` 等 ${downloadable.length} 个` : ''}</div>
        </form>`,
        foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-go>${icon('download', 'sm')}加入下载队列</button>`,
        onMount: (m, close) => {
          m.querySelector('[data-dl-browse]')?.addEventListener('click', () => {
            openFsPicker({
              mode: 'dirs',
              multiple: false,
              initialPath: m.querySelector('input[name=targetDir]')?.value.trim() || mem.downloadDir || '',
              title: '选择本地下载保存目录',
              onConfirm: (list) => {
                if (!list.length) return;
                const inp = m.querySelector('input[name=targetDir]');
                if (inp) inp.value = list[0];
              },
            });
          });
          const submit = () => busy(m.querySelector('[data-go]'), async () => {
            const targetDir = m.querySelector('input[name=targetDir]').value.trim();
            if (!targetDir) { toast('请填写本机保存目录', '', 'warn'); return; }
            mem.downloadDir = targetDir;
            persist.set('heyang-pan.downloadDir', targetDir);
            try {
              ctx.pulse({ pan: acc.provider, kind: 'download', inbound: true, stage: 1, strength: 3 });
              const cur = currentCrumb();
              const res = await post('/files/batch-download', {
                accountId: acc.id,
                localDir: targetDir,
                files: downloadable.map((f) => ({ fid: f.fid, fsId: f.fsId, name: f.name, path: folderFullPath(f, cur), sizeBytes: f.sizeBytes })),
              }, { timeout: 30000 });
              const tid = pick(res, 'task.id', 'taskId') || '';
              toast('批量下载任务已入队', `${downloadable.length} 个文件将流式下载至 ${targetDir}${tid ? `（${tid}）` : ''}`, 'ok', 4600);
              ctx.refreshTasks();
              close();
            } catch (err) { toastError(err, '创建下载任务失败'); }
          });
          m.querySelector('[data-go]').addEventListener('click', submit);
          m.querySelector('[data-dl-form]').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
        },
      });
    }

    async function doDeleteFiles(targetFiles, btn) {
      const acc = currentAccount();
      if (!acc || !targetFiles.length) return;
      const excluded = targetFiles.filter((f) => f.deleteDisabled || f.systemProtected);
      const deletable = targetFiles.filter((f) => !f.deleteDisabled && !f.systemProtected);
      if (!deletable.length) {
        const names = excluded.map((f) => f.name).join('、');
        toast('不可删除', `${names || '所选条目'}为官方系统受保护目录，网盘不支持删除`, 'warn', 4200);
        return;
      }
      const preview = deletable.slice(0, 3).map((f) => f.name).join('、');
      const excludedHint = excluded.length ? `（已自动排除 ${excluded.length} 个官方受保护系统目录：${excluded.map((f) => f.name).join('、')}）` : '';
      const ok = await confirmDialog({
        title: `删除远端网盘文件（${deletable.length} 项）`,
        message: `确定从「${acc.name}」删除 ${preview}${deletable.length > 3 ? ` 等 ${deletable.length} 项` : ''} 吗？此操作将直接作用于云端网盘！${excludedHint}`,
        okText: '确认删除',
        danger: true,
      });
      if (!ok) return;
      await busy(btn, async () => {
        try {
          const cur = currentCrumb();
          const res = await post('/files/delete', {
            accountId: acc.id,
            items: deletable.map((f) => ({ fid: f.fid, fsId: f.fsId, name: f.name, path: folderFullPath(f, cur), isDir: f.isDir, systemProtected: f.systemProtected, deleteDisabled: f.deleteDisabled })),
          }, { timeout: 60000 });
          const skipped = Number(pick(res, 'skippedProtectedCount', 'skipped') || 0) + excluded.length;
          toast('已删除选定远端文件', skipped ? `删除 ${deletable.length} 项 · 自动跳过 ${skipped} 项系统保护目录` : `${deletable.length} 项`, 'ok');
          if (isSearchActive()) runDeepSearch(mem.filter);
          else loadDir({ resetSizeCache: true });
        } catch (err) { toastError(err, '删除失败'); }
      });
    }

    const pickedFiles = () => activeFilePool().filter((f) => mem.selected.has(f.fid));
    const findFile = (fid) => {
      const target = String(fid ?? '');
      return visibleFiles().find((f) => f.fid === target) || activeFilePool().find((f) => f.fid === target);
    };

    const off = delegate(el, {
      'go-pool': () => ctx.navigate('pool', { section: 'pool-accounts-section' }),
      'reload-dir': (b) => busy(b, async () => {
        if (isSearchActive()) {
          await runDeepSearch(mem.filter);
        } else {
          await loadDir({ resetSizeCache: true });
        }
      }),
      'clear-search': () => clearSearchAndReturn(),
      'retry-deep-search': () => runDeepSearch(mem.filter),
      'dir-size-deep': (b) => {
        const f = findFile(b.dataset.fid);
        if (f && f.isDir) requestSingleFolderSize(f, { deep: true });
      },
      'dir-size-retry': (b) => {
        const f = findFile(b.dataset.fid);
        if (f && f.isDir) requestSingleFolderSize(f, { deep: false });
      },
      'probe-acc': (b) => busy(b, async () => {
        const acc = currentAccount();
        if (!acc) return;
        try {
          const r = await post(`/pool/accounts/${encodeURIComponent(acc.id)}/probe`, {}, { allowFail: true, timeout: 25000 });
          if (ctx.refreshPool) await ctx.refreshPool();
          renderAccounts();
          if (r && r.ok !== false && r.account?.status !== 'auth_expired' && r.account?.status !== 'error') {
            toast('探活恢复正常', `${acc.name} 已恢复就绪，正在重载目录`, 'ok', 2800);
            await loadDir({ resetSizeCache: true });
          } else {
            toast('探活仍未通过', pick(r, 'message', 'error', 'account.lastError') || '请前往号池重新扫码更新凭据', 'warn', 4200);
          }
        } catch (err) { toastError(err, '探活失败'); }
      }),
      'pick-acc': (b) => {
        cancelDeepSearch({ reset: true });
        mem.accountId = b.dataset.aid || '';
        mem.crumbs = [{ id: '0', path: '/', name: '根目录' }];
        mem.filter = '';
        filterInput.value = '';
        syncSearchClearBtn();
        renderAccounts();
        loadDir();
      },
      'open-dir': (b) => {
        const f = findFile(b.dataset.fid);
        if (!f || !f.isDir) return;
        const wasSearch = isSearchActive();
        const cur = currentCrumb();
        const nextPath = f.path || `${(f.parentPath || cur.path).replace(/\/$/, '')}/${f.name}`;
        if (wasSearch) {
          cancelDeepSearch({ reset: true });
          mem.filter = '';
          filterInput.value = '';
          syncSearchClearBtn();
          const nextCrumbs = [{ id: '0', path: '/', name: '根目录' }];
          const parentPath = String(f.parentPath || '').replace(/\/+$/, '');
          const parentId = String(f.parentId || '').trim();
          if (parentPath && parentPath !== '/' && parentId && parentId !== '0' && parentId !== f.fid) {
            const parentName = parentPath.split('/').filter(Boolean).pop() || parentPath;
            nextCrumbs.push({ id: parentId, path: parentPath, name: parentName });
          }
          nextCrumbs.push({ id: f.fid, path: nextPath, name: f.name });
          mem.crumbs = nextCrumbs;
        } else {
          mem.crumbs.push({ id: f.fid, path: nextPath, name: f.name });
        }
        loadDir();
      },
      'go-up': () => {
        if (mem.crumbs.length <= 1) return;
        cancelDeepSearch({ reset: true });
        mem.filter = '';
        filterInput.value = '';
        syncSearchClearBtn();
        mem.crumbs.pop();
        loadDir();
      },
      'jump-crumb': (b) => {
        const idx = Number(b.dataset.cidx);
        if (!Number.isFinite(idx) || idx < 0 || idx >= mem.crumbs.length - 1) return;
        cancelDeepSearch({ reset: true });
        mem.filter = '';
        filterInput.value = '';
        syncSearchClearBtn();
        mem.crumbs = mem.crumbs.slice(0, idx + 1);
        loadDir();
      },
      mkdir: openMkdirModal,
      'batch-attach-brand-kit': () => {
        const acc = currentAccount();
        if (!acc) return;
        const selDirs = pickedFiles().filter((f) => f.isDir);
        const cur = currentCrumb();
        const folders = selDirs.length
          ? selDirs.map((d) => ({ fid: d.fid, fsId: d.fsId, path: folderFullPath(d, cur), name: d.name }))
          : [{ fid: cur.id, fsId: cur.id, path: cur.path, name: cur.name }];
        openBatchAttachBrandKitModal({ account: acc, folders, ctx });
      },
      organize: openOrganizeModal,
      'batch-cross-disk': () => openCrossDiskTransferModal(pickedFiles()),
      'cross-disk-one': (b) => { const f = findFile(b.dataset.fid); if (f) openCrossDiskTransferModal([f]); },
      'batch-share-index': () => openShareAndIndexModal(pickedFiles()),
      'share-one': (b) => { const f = findFile(b.dataset.fid); if (f) openShareAndIndexModal([f]); },
      'batch-rename': () => openBatchRenameModal(pickedFiles()),
      'rename-one': (b) => { const f = findFile(b.dataset.fid); if (f) openBatchRenameModal([f]); },
      'batch-download': () => openBatchDownloadModal(pickedFiles()),
      'download-one': (b) => { const f = findFile(b.dataset.fid); if (f) openBatchDownloadModal([f]); },
      'batch-delete': (b) => doDeleteFiles(pickedFiles(), b),
      'delete-one': (b) => { const f = findFile(b.dataset.fid); if (f) doDeleteFiles([f], b); },
    });

    filterInput.addEventListener('input', (e) => {
      mem.filter = e.target.value;
      syncSearchClearBtn();
      scheduleDeepSearch(mem.filter);
    });
    filterInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        mem.filter = filterInput.value;
        syncSearchClearBtn();
        if (searchTimer) {
          clearTimeout(searchTimer);
          searchTimer = null;
        }
        runDeepSearch(mem.filter);
      } else if (e.key === 'Escape' && mem.filter) {
        e.preventDefault();
        clearSearchAndReturn();
      }
    });

    el.addEventListener('change', (e) => {
      const t = e.target;
      if (t.matches('[data-pick-file]')) {
        const f = findFile(t.dataset.pickFile);
        if (f && (f.systemProtected || (f.renameDisabled && f.deleteDisabled))) {
          t.checked = false;
          return;
        }
        t.checked ? mem.selected.add(t.dataset.pickFile) : mem.selected.delete(t.dataset.pickFile);
        t.closest('tr')?.classList.toggle('selected', t.checked);
        const selectableFiles = visibleFiles().filter((x) => !x.systemProtected);
        const allCb = fileListEl.querySelector('[data-pick-all]');
        if (allCb) {
          const allSel = selectableFiles.length > 0 && selectableFiles.every((x) => mem.selected.has(x.fid));
          const someSel = selectableFiles.some((x) => mem.selected.has(x.fid));
          allCb.checked = allSel;
          allCb.indeterminate = !allSel && someSel;
        }
        renderToolbar();
      } else if (t.matches('[data-pick-all]')) {
        const selectableFiles = visibleFiles().filter((f) => !f.systemProtected);
        selectableFiles.forEach((f) => (t.checked ? mem.selected.add(f.fid) : mem.selected.delete(f.fid)));
        renderFiles();
      }
    });

    const offPool = ctx.bus.on('pool', () => {
      const prevAcc = mem.accountId;
      renderAccounts();
      if (!prevAcc && mem.accountId) loadDir();
    });

    renderAccounts();
    if (mem.accountId) {
      loadDir().then(() => {
        if (mem.filter.trim()) runDeepSearch(mem.filter);
      });
    } else {
      renderFiles();
    }

    return {
      unmount() { cancelFolderSizeJobs(); cancelDeepSearch({ reset: false }); off(); offPool(); },
      refresh() { renderAccounts(); loadDir({ resetSizeCache: true }); },
    };
  },
};
