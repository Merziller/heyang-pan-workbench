/**
 * 禾杨云盘工坊 · 本机目录与文件可视化选择器弹窗（零手贴路径）
 * 对接 GET /api/system/fs/browse?path=&mode=all|dirs&ext=
 * 左侧：快捷入口（桌面/下载/文档）+ 本机盘符；右侧：面包屑导航、上级、过滤、单选/多选回填真实绝对路径。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { get, asList } from './api.js';
import { icon } from './icons.js';
import { esc, openModal, toast, checkbox, empty, badge } from './ui.js';
import { fmtBytes, fmtRel, pick } from './domain.js';

function entryIcon(e) {
  if (e.isDir) return 'folder';
  const ext = String(e.ext || (e.name.includes('.') ? `.${e.name.split('.').pop()}` : '')).toLowerCase();
  if (/^\.(png|jpg|jpeg|webp|gif|bmp|svg)$/.test(ext)) return 'image';
  if (/^\.(mp4|mkv|avi|mov|flv|wmv|ts|webm)$/.test(ext)) return 'film';
  if (/^\.(ppt|pptx|key)$/.test(ext)) return 'slides';
  if (/^\.(zip|rar|7z|tar|gz)$/.test(ext)) return 'archive';
  if (/^\.(pdf|doc|docx|md|txt|epub)$/.test(ext)) return 'book';
  return 'doc';
}

function splitCrumbs(fullPath) {
  const raw = String(fullPath || '').trim();
  if (!raw) return [];
  const winDrive = /^([A-Za-z]:)[\\/]*(.*)$/.exec(raw);
  if (winDrive) {
    const drive = `${winDrive[1]}\\`;
    const rest = winDrive[2].split(/[\\/]+/).filter(Boolean);
    const out = [{ name: winDrive[1], path: drive }];
    let acc = drive;
    for (const seg of rest) {
      acc = acc.endsWith('\\') ? `${acc}${seg}` : `${acc}\\${seg}`;
      out.push({ name: seg, path: acc });
    }
    return out;
  }
  const segs = raw.split('/').filter(Boolean);
  const out = [{ name: '/', path: '/' }];
  let acc = '';
  for (const seg of segs) {
    acc += `/${seg}`;
    out.push({ name: seg, path: acc });
  }
  return out;
}

/**
 * 打开本机目录/文件可视化选择器弹窗
 * @param {object} opts
 * @param {'all'|'dirs'|'files'} [opts.mode='all']
 * @param {boolean} [opts.multiple=false]
 * @param {string} [opts.ext=''] 逗号分隔后缀白名单，如 '.png,.jpg,.pdf'
 * @param {string} [opts.initialPath='']
 * @param {string} [opts.title='']
 * @param {(paths: string[]) => void} opts.onConfirm
 */
export function openFsPicker({ mode = 'all', multiple = false, ext = '', initialPath = '', title = '', onConfirm } = {}) {
  const apiMode = mode === 'dirs' ? 'dirs' : 'all';
  const allowSelectDir = mode === 'dirs' || mode === 'all';
  const allowSelectFile = mode === 'files' || mode === 'all';
  const modalTitle = title || (mode === 'dirs' ? (multiple ? '选择本地文件夹（可多选）' : '选择本地目录') : mode === 'files' ? (multiple ? '选择本地文件（可多选）' : '选择本地文件') : '选择本地文件或文件夹');

  let currentPath = String(initialPath || '').trim();
  let parentPath = '';
  let roots = [];
  let shortcuts = [];
  let entries = [];
  let filter = '';
  let loading = true;
  let errorMsg = '';
  const selected = new Map(); // path -> entry

  openModal({
    title: modalTitle,
    icon: mode === 'files' ? 'doc' : 'folder',
    wide: true,
    body: `
      <div class="fsp-shell" data-fsp-root>
        <div class="fsp-layout">
          <aside class="fsp-side" data-fsp-side>
            <div class="empty"><span class="spinner"></span></div>
          </aside>
          <div class="fsp-main">
            <div class="fsp-bar">
              <button type="button" class="btn xs ghost" data-fsp="up" disabled title="返回上级目录">${icon('arrowUp', 'sm')}上级</button>
              <form class="fsp-path-form" data-fsp-path-form autocomplete="off">
                <input class="input mono small" name="pathInput" value="${esc(currentPath)}" placeholder="输入本机路径回车直达，或点击左侧盘符与快捷目录" aria-label="当前路径" />
                <button type="submit" class="btn xs">${icon('arrowRight', 'sm')}前往</button>
              </form>
              <button type="button" class="icon-btn sm" data-fsp="reload" title="刷新当前目录" aria-label="刷新">${icon('refresh', 'sm')}</button>
            </div>
            <div class="fsp-subbar">
              <nav class="breadcrumbs" data-fsp-crumbs aria-label="路径面包屑"></nav>
              <div class="files-search" style="min-width:170px">
                ${icon('search', 'sm')}
                <input class="input" name="fspFilter" type="search" placeholder="过滤名称…" aria-label="过滤名称" />
              </div>
            </div>
            <div class="fsp-list" data-fsp-list></div>
          </div>
        </div>
        <div class="fsp-selected-strip" data-fsp-sel-strip></div>
      </div>`,
    foot: `
      <span class="tiny muted" data-fsp-hint>${ext ? `已筛选格式：${esc(ext)}` : (mode === 'dirs' ? '双击或点名称进入目录，勾选子目录或直接选择当前目录' : '双击文件可快速选定，点击文件夹名进入子目录')}</span>
      <span class="spacer"></span>
      <button type="button" class="btn ghost" data-close>取消</button>
      <button type="button" class="btn primary" data-fsp="confirm" disabled>${icon('check', 'sm')}确定选择</button>`,
    onMount: (m, close) => {
      m.classList.add('fsp-modal');
      const sideEl = m.querySelector('[data-fsp-side]');
      const crumbsEl = m.querySelector('[data-fsp-crumbs]');
      const listEl = m.querySelector('[data-fsp-list]');
      const pathInput = m.querySelector('input[name=pathInput]');
      const filterInput = m.querySelector('input[name=fspFilter]');
      const upBtn = m.querySelector('[data-fsp="up"]');
      const confirmBtn = m.querySelector('[data-fsp="confirm"]');
      const selStrip = m.querySelector('[data-fsp-sel-strip]');

      const normSideItem = (x) => {
        if (typeof x === 'string') return { name: x, path: x };
        return { name: String(pick(x, 'label', 'name', 'title') || pick(x, 'path') || ''), path: String(pick(x, 'path', 'dir') || '') };
      };

      const renderSide = () => {
        const sc = shortcuts.map(normSideItem).filter((x) => x.path);
        const rt = roots.map(normSideItem).filter((x) => x.path);
        sideEl.innerHTML = `
          ${sc.length ? `
            <div class="fsp-side-group">
              <div class="fsp-side-title">常用位置</div>
              ${sc.map((s) => `<button type="button" class="fsp-side-btn ${currentPath.toLowerCase() === s.path.toLowerCase() ? 'active' : ''}" data-fsp-goto="${esc(s.path)}" title="${esc(s.path)}">${icon('folder', 'sm')}<span class="ellipsis">${esc(s.name)}</span></button>`).join('')}
            </div>` : ''}
          <div class="fsp-side-group">
            <div class="fsp-side-title">本机磁盘</div>
            ${rt.length ? rt.map((r) => `<button type="button" class="fsp-side-btn ${currentPath.toLowerCase() === r.path.toLowerCase() ? 'active' : ''}" data-fsp-goto="${esc(r.path)}" title="${esc(r.path)}">${icon('hardDrive', 'sm')}<span class="mono ellipsis">${esc(r.name)}</span></button>`).join('')
              : '<div class="tiny muted" style="padding:6px 8px">未探测到磁盘</div>'}
          </div>`;
      };

      const renderCrumbs = () => {
        const crumbs = splitCrumbs(currentPath);
        if (!crumbs.length) {
          crumbsEl.innerHTML = `<button type="button" class="crumb current" data-fsp-goto="">${icon('hardDrive', 'sm')}此电脑</button>`;
          return;
        }
        crumbsEl.innerHTML = `<button type="button" class="crumb" data-fsp-goto="">${icon('hardDrive', 'sm')}此电脑</button>` + crumbs.map((c, i) => {
          const last = i === crumbs.length - 1;
          return `<span class="crumb-sep" aria-hidden="true">/</span><button type="button" class="crumb ${last ? 'current' : ''}" data-fsp-goto="${esc(c.path)}">${esc(c.name)}</button>`;
        }).join('');
      };

      const syncFooter = () => {
        const picked = [...selected.keys()];
        if (picked.length > 0) {
          confirmBtn.disabled = false;
          confirmBtn.innerHTML = `${icon('check', 'sm')}确认选择（${picked.length} 项）`;
          selStrip.innerHTML = `<span class="tiny muted">已选：</span>${picked.slice(0, 4).map((p) => `<span class="badge plain accent mono ellipsis" style="max-width:220px" title="${esc(p)}">${esc(p)}</span>`).join('')}${picked.length > 4 ? `<span class="badge plain muted">+${picked.length - 4} 项</span>` : ''}<button type="button" class="btn xs ghost" data-fsp="clear-sel">清空</button>`;
          selStrip.hidden = false;
        } else if (mode === 'dirs' && currentPath) {
          confirmBtn.disabled = false;
          confirmBtn.innerHTML = `${icon('check', 'sm')}选择当前目录`;
          selStrip.innerHTML = `<span class="tiny muted">将使用当前打开目录：</span><span class="badge plain ok mono ellipsis" style="max-width:440px" title="${esc(currentPath)}">${esc(currentPath)}</span>`;
          selStrip.hidden = false;
        } else {
          confirmBtn.disabled = true;
          confirmBtn.innerHTML = `${icon('check', 'sm')}确定选择`;
          selStrip.innerHTML = '';
          selStrip.hidden = true;
        }
      };

      const visibleEntries = () => {
        const q = filter.trim().toLowerCase();
        return q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries;
      };

      const renderList = () => {
        upBtn.disabled = !currentPath;
        if (pathInput) pathInput.value = currentPath;
        renderSide();
        renderCrumbs();
        syncFooter();

        if (loading) {
          listEl.innerHTML = `<div class="stack" style="padding:14px">${Array.from({ length: 6 }, () => '<div class="row nowrap"><div class="skeleton" style="width:24px;height:24px"></div><div class="skeleton" style="flex:1"></div></div>').join('')}</div>`;
          return;
        }
        if (errorMsg) {
          listEl.innerHTML = empty({
            ic: 'alert',
            title: '无法读取此路径',
            desc: errorMsg,
            action: `<button type="button" class="btn sm" data-fsp-goto="">${icon('hardDrive', 'sm')}返回此电脑</button>`,
          });
          return;
        }
        const list = visibleEntries();
        if (!list.length) {
          if (!currentPath && roots.length) {
            listEl.innerHTML = `<div class="fsp-roots-grid">${roots.map(normSideItem).map((r) => `
              <button type="button" class="fsp-root-card" data-fsp-goto="${esc(r.path)}">
                <span class="file-ico">${icon('hardDrive')}</span>
                <div style="min-width:0;text-align:left">
                  <div class="row-title mono">${esc(r.name)}</div>
                  <div class="tiny muted mono">${esc(r.path)}</div>
                </div>
              </button>`).join('')}</div>`;
            return;
          }
          listEl.innerHTML = empty({
            ic: 'folder',
            title: filter ? '没有匹配项' : '此目录为空',
            desc: filter ? '清空搜索词试试。' : (ext ? `当前目录下没有符合 ${ext} 的文件，可进入子目录或选择其他位置。` : '可以直接点击右下角「选择当前目录」或切换其他磁盘。'),
          });
          return;
        }

        listEl.innerHTML = `<div class="fsp-rows">${list.map((e) => {
          const selectable = e.isDir ? allowSelectDir : allowSelectFile;
          const isSel = selected.has(e.path);
          return `<div class="fsp-row ${isSel ? 'selected' : ''}" data-fsp-row="${esc(e.path)}" data-is-dir="${e.isDir ? '1' : '0'}" data-selectable="${selectable ? '1' : '0'}">
            <div class="fsp-row-pick">${selectable ? checkbox({ checked: isSel, attrs: `data-fsp-pick="${esc(e.path)}"`, label: `选择 ${e.name}` }) : '<span class="fsp-pick-pad"></span>'}</div>
            <span class="file-ico sm ${e.isDir ? 'is-dir' : ''}">${icon(entryIcon(e), 'sm')}</span>
            ${e.isDir
              ? `<button type="button" class="fsp-name dir-link ellipsis" data-fsp-goto="${esc(e.path)}" title="进入 ${esc(e.path)}">${esc(e.name)}</button>`
              : `<span class="fsp-name ellipsis" title="${esc(e.path)}">${esc(e.name)}</span>`}
            <span class="tiny muted mono fsp-size">${e.isDir ? '文件夹' : fmtBytes(e.sizeBytes)}</span>
            <span class="tiny muted fsp-time hide-mobile">${esc(fmtRel(e.updatedAt))}</span>
          </div>`;
        }).join('')}</div>`;
      };

      const browse = async (targetPath = '') => {
        loading = true;
        errorMsg = '';
        filter = '';
        if (filterInput) filterInput.value = '';
        renderList();
        try {
          const query = { path: targetPath || '', mode: apiMode };
          if (ext) query.ext = ext;
          const res = await get('/system/fs/browse', query, { timeout: 15000 });
          if (res && res.ok === false) {
            errorMsg = res.message || '目录读取失败';
            entries = [];
          } else {
            currentPath = String(pick(res, 'currentPath', 'path') || '');
            parentPath = String(pick(res, 'parentPath') || '');
            const rts = asList(res, 'roots', 'drives');
            const scs = asList(res, 'shortcuts');
            if (rts.length) roots = rts;
            if (scs.length) shortcuts = scs;
            entries = asList(res, 'entries', 'items', 'files').map((x) => ({
              name: String(x.name || ''),
              path: String(x.path || ''),
              isDir: Boolean(x.isDir),
              sizeBytes: Number(x.sizeBytes || 0),
              ext: String(x.ext || ''),
              updatedAt: x.updatedAt || '',
            }));
          }
        } catch (err) {
          errorMsg = err?.message || '无法访问本机文件系统浏览接口';
          entries = [];
        } finally {
          loading = false;
        }
        renderList();
      };

      const togglePick = (targetPath, forceChecked = null) => {
        const entry = entries.find((e) => e.path === targetPath) || { path: targetPath, name: targetPath };
        const willCheck = forceChecked !== null ? forceChecked : !selected.has(targetPath);
        if (!multiple) selected.clear();
        if (willCheck) selected.set(targetPath, entry);
        else selected.delete(targetPath);
        renderList();
      };

      const doConfirm = () => {
        const picked = [...selected.keys()];
        const result = picked.length ? picked : (mode === 'dirs' && currentPath ? [currentPath] : []);
        if (!result.length) {
          toast('请先选择至少一个目标', '', 'warn');
          return;
        }
        close();
        if (typeof onConfirm === 'function') onConfirm(result);
      };

      m.querySelector('[data-fsp-path-form]')?.addEventListener('submit', (e) => {
        e.preventDefault();
        browse(pathInput.value.trim());
      });
      filterInput?.addEventListener('input', (e) => {
        filter = e.target.value;
        renderList();
      });
      m.addEventListener('change', (e) => {
        const cb = e.target.closest('[data-fsp-pick]');
        if (cb) togglePick(cb.dataset.fspPick, cb.checked);
      });
      m.addEventListener('click', (e) => {
        const goBtn = e.target.closest('[data-fsp-goto]');
        if (goBtn) { browse(goBtn.dataset.fspGoto); return; }
        const actBtn = e.target.closest('[data-fsp]');
        if (actBtn) {
          const act = actBtn.dataset.fsp;
          if (act === 'up') browse(parentPath || '');
          else if (act === 'reload') browse(currentPath);
          else if (act === 'clear-sel') { selected.clear(); renderList(); }
          else if (act === 'confirm') doConfirm();
          return;
        }
        const row = e.target.closest('[data-fsp-row]');
        if (row && !e.target.closest('label.check, button')) {
          if (row.dataset.selectable === '1' && row.dataset.isDir !== '1') {
            togglePick(row.dataset.fspRow);
          } else if (row.dataset.isDir === '1' && mode === 'files') {
            browse(row.dataset.fspRow);
          }
        }
      });
      m.addEventListener('dblclick', (e) => {
        const row = e.target.closest('[data-fsp-row]');
        if (!row) return;
        if (row.dataset.isDir === '1') {
          browse(row.dataset.fspRow);
        } else if (row.dataset.selectable === '1') {
          if (!multiple) selected.clear();
          selected.set(row.dataset.fspRow, { path: row.dataset.fspRow });
          doConfirm();
        }
      });

      browse(currentPath);
    },
  });
}
