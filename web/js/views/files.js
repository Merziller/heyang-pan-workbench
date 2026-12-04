/**
 * 工作舱 05 · 在线网盘管理（跨盘目录浏览 · 批量重命名实时预览 · 勾选批量下载）
 * 对接 GET /api/files/list、POST /api/files/mkdir、/delete、/batch-rename/preview、/batch-rename/apply、/batch-download
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { get, post, asList } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, panTag, empty, checkbox, openModal, confirmDialog, badge, switchEl, debounce, formData, copyText } from '../ui.js';
import { panInfo, fmtBytes, fmtRel, pick, pct } from '../domain.js';
import { persist } from '../store.js';
import { openBatchAttachBrandKitModal } from '../brand-kit.js';
import { openFsPicker } from '../fs-picker.js';

const mem = {
  accountId: '',
  crumbs: [{ id: '0', path: '/', name: '根目录' }],
  files: [],
  filter: '',
  selected: new Set(),
  downloadDir: persist.get('heyang-pan.downloadDir', ''),
};

function normFile(f, idx) {
  const isDir = Boolean(pick(f, 'isDir', 'dir', 'isFolder', 'folder') || f?.type === 'dir' || f?.type === 'folder');
  const fid = String(pick(f, 'fid', 'id', 'fileId', 'fsId', 'fs_id', 'path') ?? `f-${idx}`);
  const fsId = String(pick(f, 'fsId', 'fs_id', 'fid', 'id') ?? fid);
  const systemProtected = Boolean(f?.systemProtected);
  const renameDisabled = Boolean(f?.renameDisabled ?? systemProtected);
  const deleteDisabled = Boolean(f?.deleteDisabled ?? systemProtected);
  const protectedReason = String(f?.protectedReason || (systemProtected ? '官方系统内置目录，网盘不支持重命名或删除' : ''));
  return {
    raw: f,
    fid,
    fsId,
    name: String(pick(f, 'name', 'fileName', 'server_filename', 'title') || '未命名'),
    path: String(pick(f, 'path', 'dirPath', 'fullPath') || ''),
    isDir,
    sizeBytes: Number(pick(f, 'sizeBytes', 'size', 'bytes') || 0),
    updatedAt: pick(f, 'updatedAt', 'updated_at', 'mtime', 'modifiedAt'),
    systemProtected,
    renameDisabled,
    deleteDisabled,
    protectedReason,
  };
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

    el.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">${icon('folder', 'sm')}Bay 05 · Cloud File Manager</div>
          <h1 class="view-title">在线网盘管理 · 批量改名与下载</h1>
          <p class="view-desc">跨网盘在线浏览各号池账号目录与文件，支持实时双栏预览的批量重命名工坊（前后缀 / 查找替换 / 去广告词 / 序号重排）、新建文件夹、安全删除与多选流式批量下载到本地。</p>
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
              <input class="input" name="fileFilter" type="search" value="${esc(mem.filter)}" placeholder="过滤当前目录文件名…" aria-label="过滤文件名" />
            </div>
          </div>
          <div class="panel-body flush" data-file-list></div>
        </div>
      </div>`;

    const accListEl = el.querySelector('[data-acc-list]');
    const accCountEl = el.querySelector('[data-acc-count]');
    const toolbarEl = el.querySelector('[data-toolbar]');
    const crumbsEl = el.querySelector('[data-crumbs]');
    const fileListEl = el.querySelector('[data-file-list]');
    const filterInput = el.querySelector('input[name=fileFilter]');

    const getAccounts = () => {
      const all = asList(state.poolOverview, 'accounts');
      return all.filter((a) => a.enabled !== false && a.hasCredential !== false);
    };

    /** 账号就绪状态判定（与顶栏「在线网盘」100% 统一口径） */
    const accountHealthState = (a) => {
      if (!a || a.enabled === false || a.hasCredential === false) return { ready: false, cls: 'muted plain', text: '未就绪' };
      if (a.circuitOpen) return { ready: false, cls: 'warn plain', text: '熔断中' };
      const st = String(a.status || '').toLowerCase();
      if (['error', 'auth_expired', 'invalid', 'failed'].includes(st)) return { ready: false, cls: 'danger plain', text: '凭据失效' };
      if (st === 'low_space') return { ready: false, cls: 'warn plain', text: '空间不足' };
      return { ready: true, cls: 'ok plain', text: '就绪' };
    };

    const currentAccount = () => getAccounts().find((a) => String(a.id) === String(mem.accountId)) || null;
    const currentCrumb = () => mem.crumbs[mem.crumbs.length - 1] || { id: '0', path: '/', name: '根目录' };

    function visibleFiles() {
      const q = mem.filter.trim().toLowerCase();
      const sorted = [...mem.files].sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh-CN') : a.isDir ? -1 : 1));
      return q ? sorted.filter((f) => f.name.toLowerCase().includes(q)) : sorted;
    }

    function renderAccounts() {
      const list = getAccounts();
      const readyCount = list.filter((a) => accountHealthState(a).ready).length;
      accCountEl.textContent = `${readyCount} / ${list.length} 就绪`;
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
        return `<button type="button" class="files-acc-item ${active ? 'active' : ''}" data-act="pick-acc" data-aid="${esc(a.id)}" aria-pressed="${active}" title="${esc(a.lastError || `${info.name} · ${hs.text}`)}">
          <span class="pan-dot" style="--pan-c:${info.color}">${esc(info.mark)}</span>
          <div style="min-width:0;flex:1;text-align:left">
            <div class="row-title">${esc(a.name)}</div>
            <div class="tiny muted mono">${esc(info.short)}${a.quotaTotalBytes ? ` · 余 ${fmtBytes(a.quotaFreeBytes)}` : ''}</div>
            ${a.quotaTotalBytes ? `<div class="meter mt-s" style="height:4px"><i style="--v:${usage}%"></i></div>` : ''}
          </div>
          ${badge(hs.text, hs.cls)}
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
          <button type="button" class="btn sm primary" data-act="batch-share-index" ${selCount ? '' : 'disabled'} title="为网盘里已有的历史资料或自行转存的文件直接生成分享链接，并自动收录进「03 资料库」（可选顺手推送聚合搜盘站）">${icon('link', 'sm')}生成分享链并入库${selCount ? ` (${selCount})` : ''}</button>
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
      if (!list.length) {
        fileListEl.innerHTML = empty({
          ic: 'folder',
          title: mem.filter ? '没有匹配的文件' : '当前目录为空',
          desc: mem.filter ? '请清空过滤关键词试试。' : '可以点击上方「新建文件夹」或先从搜盘/上传写入资料。',
        });
        return;
      }
      const selectableFiles = list.filter((f) => !f.systemProtected);
      const allSel = selectableFiles.length > 0 && selectableFiles.every((f) => mem.selected.has(f.fid));
      const someSel = selectableFiles.some((f) => mem.selected.has(f.fid));
      fileListEl.innerHTML = `<div class="tbl-wrap"><table class="tbl">
        <thead><tr>
          <th style="width:36px" title="${selectableFiles.length < list.length ? '全选普通文件与目录（自动排除官方系统保护目录）' : '全选'}">${checkbox({ checked: allSel, attrs: `data-pick-all ${selectableFiles.length === 0 ? 'disabled' : ''} ${!allSel && someSel ? 'data-indeterminate="1"' : ''}`, label: '全选' })}</th>
          <th>文件名</th>
          <th class="num" style="width:110px">大小</th>
          <th style="width:130px">更新时间</th>
          <th style="text-align:right;width:150px">操作</th>
        </tr></thead>
        <tbody>${list.map((f) => {
          const sel = mem.selected.has(f.fid);
          const pickLocked = Boolean(f.systemProtected || (f.renameDisabled && f.deleteDisabled));
          const lockTip = f.protectedReason || '官方系统目录，已自动排除批量修改，点击文件夹名可直接进入浏览';
          return `<tr data-fid="${esc(f.fid)}" class="${sel ? 'selected' : ''} ${f.systemProtected ? 'is-sys-protected' : ''}">
            <td ${pickLocked ? `title="官方系统目录，已自动排除批量修改，点击文件夹名可直接进入浏览"` : ''}>${checkbox({ checked: sel, attrs: `data-pick-file="${esc(f.fid)}" ${pickLocked ? 'disabled' : ''}`, label: pickLocked ? `${f.name}（系统保护）` : `选择 ${f.name}` })}</td>
            <td>
              <div class="row nowrap" style="gap:9px">
                <span class="file-ico sm ${f.isDir ? 'is-dir' : ''}">${icon(fileIconName(f), 'sm')}</span>
                ${f.isDir
                  ? `<button type="button" class="row-title file-dir-link" data-act="open-dir" data-fid="${esc(f.fid)}">${esc(f.name)}</button>`
                  : `<span class="row-title" title="${esc(f.name)}">${esc(f.name)}</span>`}
                ${f.systemProtected ? `<span class="badge muted plain" title="${esc(lockTip)}">${icon('shield', 'sm')}系统保护</span>` : ''}
              </div>
            </td>
            <td class="num small muted">${f.isDir ? '目录' : fmtBytes(f.sizeBytes)}</td>
            <td class="small muted">${esc(fmtRel(f.updatedAt))}</td>
            <td style="text-align:right;white-space:nowrap">
              <button type="button" class="icon-btn sm bare" data-act="share-one" data-fid="${esc(f.fid)}" ${f.systemProtected ? 'disabled' : ''} title="${esc(f.systemProtected ? (f.protectedReason || '系统目录不可分享') : '生成分享链接并收录入资料库')}" aria-label="生成分享链接并收录入资料库">${icon('link', 'sm')}</button>
              <button type="button" class="icon-btn sm bare" data-act="rename-one" data-fid="${esc(f.fid)}" ${f.renameDisabled ? 'disabled' : ''} title="${esc(f.renameDisabled ? (f.protectedReason || '官方系统目录，不支持重命名') : '重命名')}" aria-label="重命名">${icon('edit', 'sm')}</button>
              ${!f.isDir ? `<button type="button" class="icon-btn sm bare" data-act="download-one" data-fid="${esc(f.fid)}" title="下载到本地" aria-label="下载到本地">${icon('download', 'sm')}</button>` : ''}
              <button type="button" class="icon-btn sm bare" data-act="delete-one" data-fid="${esc(f.fid)}" ${f.deleteDisabled ? 'disabled' : ''} title="${esc(f.deleteDisabled ? (f.protectedReason || '官方系统目录，不支持删除') : '删除')}" aria-label="删除">${icon('trash', 'sm')}</button>
            </td>
          </tr>`;
        }).join('')}</tbody></table></div>`;
      const ind = fileListEl.querySelector('[data-indeterminate]');
      if (ind) ind.indeterminate = true;
    }

    async function loadDir() {
      const acc = currentAccount();
      if (!acc) { renderFiles(); return; }
      const c = currentCrumb();
      loading = true;
      lastError = '';
      mem.selected.clear();
      renderFiles();
      try {
        const res = await get('/files/list', { accountId: acc.id, dirId: c.id, dirPath: c.path }, { timeout: 30000 });
        mem.files = asList(res, 'files', 'items', 'list').map(normFile);
        if (res && res.ok === false) lastError = res.message || res.error || '读取目录失败';
      } catch (err) {
        mem.files = [];
        lastError = err.message || '无法读取该网盘目录';
      } finally {
        loading = false;
      }
      renderFiles();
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
          <div class="row" style="gap:18px;flex-wrap:wrap;padding-top:4px">
            <label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" name="addToLibrary" checked /> 自动收录写入「03 资料库」</label>
            <label class="row" style="gap:8px;cursor:pointer"><input type="checkbox" name="autoPush" /> 入库后顺手推送至外部聚合搜盘站（已配置的默认 Webhook 目标）</label>
          </div>
          <div data-share-result></div>
        </form>`,
        foot: `<button type="button" class="btn ghost" data-close>关闭</button><button type="button" class="btn primary" data-go>${icon('link', 'sm')}立即生成分享链并入库</button>`,
        onMount: (m, close) => {
          const goBtn = m.querySelector('[data-go]');
          const resBox = m.querySelector('[data-share-result]');
          const run = () => busy(goBtn, async () => {
            const fd = formData(m.querySelector('[data-share-form]'));
            const mode = fd.mode === 'bundle' ? 'bundle' : 'each';
            const addToLibrary = Boolean(m.querySelector('input[name=addToLibrary]')?.checked);
            const autoPush = Boolean(m.querySelector('input[name=autoPush]')?.checked);
            try {
              ctx.pulse({ pan: acc.provider, kind: 'share', stage: 5, strength: 3 });
              const res = await post('/files/share-and-index', {
                accountId: acc.id,
                items: files.map((f) => ({ fid: f.fid, fsId: f.fsId, path: f.path, name: f.name, isDir: f.isDir, sizeBytes: f.sizeBytes })),
                mode,
                title: (fd.title || '').trim(),
                summary: (fd.summary || '').trim(),
                passcode: (fd.passcode || '').trim(),
                addToLibrary,
                autoPush,
              }, { timeout: 60000, allowFail: true });
              const list = asList(res, 'results');
              if (!res || res.ok === false) {
                toast('建链未成功', res?.message || '请检查该网盘登录态或文件分享权限', 'warn', 4500);
                if (!list.length) return;
              } else {
                toast('已生成分享链并收录入库', res.message || `成功 ${res.succeededCount || list.length} 项`, 'ok', 4200);
                ctx.bus.emit('library');
              }
              resBox.innerHTML = `<div class="stack mt-s" style="gap:8px;max-height:240px;overflow-y:auto">
                ${list.map((it) => it.ok
                  ? `<div class="card" style="padding:10px 12px">
                      <div class="row between" style="gap:8px;flex-wrap:wrap">
                        <div class="row" style="gap:6px;min-width:0;flex:1">${panTag(it.provider || acc.provider)}<b class="ellipsis">${esc(it.title)}</b>${it.pushed ? badge('已推聚合站', 'ok plain') : ''}</div>
                        <div class="row" style="gap:6px">
                          <button type="button" class="btn xs" data-copy-share="${esc(it.shareUrl + (it.passcode ? ` 提取码: ${it.passcode}` : ''))}">${icon('copy', 'sm')}复制链接</button>
                          <a class="btn xs ghost" href="${esc(it.shareUrl)}" target="_blank" rel="noopener noreferrer">打开</a>
                        </div>
                      </div>
                      <div class="tiny mono muted mt-s ellipsis">${esc(it.shareUrl)}${it.passcode ? ` · 提取码 ${esc(it.passcode)}` : ''}</div>
                    </div>`
                  : `<div class="notice warn">${icon('alert')}<div><b>${esc(it.title)}</b>：${esc(it.message || '建链失败')}</div></div>`).join('')}
              </div>`;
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
              loadDir();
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
              loadDir();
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
            const items = editable.map((f) => ({
              fid: f.fid,
              fsId: f.fsId,
              name: f.name,
              path: f.path,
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
              loadDir();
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
              const res = await post('/files/batch-download', {
                accountId: acc.id,
                localDir: targetDir,
                files: downloadable.map((f) => ({ fid: f.fid, fsId: f.fsId, name: f.name, path: f.path, sizeBytes: f.sizeBytes })),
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
          const res = await post('/files/delete', {
            accountId: acc.id,
            items: deletable.map((f) => ({ fid: f.fid, fsId: f.fsId, name: f.name, path: f.path, isDir: f.isDir, systemProtected: f.systemProtected, deleteDisabled: f.deleteDisabled })),
          }, { timeout: 60000 });
          const skipped = Number(pick(res, 'skippedProtectedCount', 'skipped') || 0) + excluded.length;
          toast('已删除选定远端文件', skipped ? `删除 ${deletable.length} 项 · 自动跳过 ${skipped} 项系统保护目录` : `${deletable.length} 项`, 'ok');
          loadDir();
        } catch (err) { toastError(err, '删除失败'); }
      });
    }

    const pickedFiles = () => mem.files.filter((f) => mem.selected.has(f.fid));
    const findFile = (fid) => mem.files.find((f) => f.fid === fid);

    const off = delegate(el, {
      'go-pool': () => ctx.navigate('pool', { section: 'pool-accounts-section' }),
      'reload-dir': (b) => busy(b, loadDir),
      'probe-acc': (b) => busy(b, async () => {
        const acc = currentAccount();
        if (!acc) return;
        try {
          const r = await post(`/pool/accounts/${encodeURIComponent(acc.id)}/probe`, {}, { allowFail: true, timeout: 25000 });
          if (ctx.refreshPool) await ctx.refreshPool();
          renderAccounts();
          if (r && r.ok !== false && r.account?.status !== 'auth_expired' && r.account?.status !== 'error') {
            toast('探活恢复正常', `${acc.name} 已恢复就绪，正在重载目录`, 'ok', 2800);
            await loadDir();
          } else {
            toast('探活仍未通过', pick(r, 'message', 'error', 'account.lastError') || '请前往号池重新扫码更新凭据', 'warn', 4200);
          }
        } catch (err) { toastError(err, '探活失败'); }
      }),
      'pick-acc': (b) => {
        mem.accountId = b.dataset.aid || '';
        mem.crumbs = [{ id: '0', path: '/', name: '根目录' }];
        mem.filter = '';
        filterInput.value = '';
        renderAccounts();
        loadDir();
      },
      'open-dir': (b) => {
        const f = findFile(b.dataset.fid);
        if (!f || !f.isDir) return;
        const cur = currentCrumb();
        const nextPath = f.path || `${cur.path.replace(/\/$/, '')}/${f.name}`;
        mem.crumbs.push({ id: f.fid, path: nextPath, name: f.name });
        loadDir();
      },
      'go-up': () => {
        if (mem.crumbs.length <= 1) return;
        mem.crumbs.pop();
        loadDir();
      },
      'jump-crumb': (b) => {
        const idx = Number(b.dataset.cidx);
        if (!Number.isFinite(idx) || idx < 0 || idx >= mem.crumbs.length - 1) return;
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
          ? selDirs.map((d) => ({ fid: d.fid, fsId: d.fsId, path: d.path || `${cur.path.replace(/\/$/, '')}/${d.name}`, name: d.name }))
          : [{ fid: cur.id, fsId: cur.id, path: cur.path, name: cur.name }];
        openBatchAttachBrandKitModal({ account: acc, folders, ctx });
      },
      organize: openOrganizeModal,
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
      renderFiles();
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
    if (mem.accountId) loadDir();
    else renderFiles();

    return {
      unmount() { off(); offPool(); },
      refresh() { renderAccounts(); loadDir(); },
    };
  },
};
