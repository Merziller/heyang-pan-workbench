/**
 * 禾杨云盘工坊 · 可控品牌配套件 / 分享附件管理（Brand Kit / Promo Attachments）
 * 对接：
 *   - GET/PUT /api/brand-kit
 *   - POST /api/brand-kit/assets, PATCH/DELETE /api/brand-kit/assets/:id
 *   - POST /api/files/batch-attach-brand-kit
 * 默认关闭（enabled: false）、零硬编码文件；仅允许安全标准格式（.png/.jpg/.jpeg/.webp/.pdf/.txt/.md/.docx），绝不改后缀；私密隔离舱永久硬跳过。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { get, post, put, patch, del, asList } from './api.js';
import { state, bus } from './store.js';
import { icon } from './icons.js';
import { esc, openModal, toast, toastError, busy, badge, switchEl, confirmDialog, formData, empty } from './ui.js';
import { fmtBytes, pick } from './domain.js';
import { openFsPicker } from './fs-picker.js';

export const BRAND_KIT_PLACEMENTS = [
  { id: 'root_pinned', label: '00_ 置顶根目录（推荐）', desc: '自动加 00_ 前缀放到分享根目录顶部，网盘默认排序第一眼可见' },
  { id: 'root_original', label: '根目录原文件名', desc: '保留原文件名直接放在分享根目录中' },
  { id: 'subfolder', label: '独立子目录', desc: '统一归拢到自定义说明子目录（如 00_官方说明与福利）' },
];

const SAFE_EXT_HINT = '.png / .jpg / .jpeg / .webp / .pdf / .txt / .md / .docx';

export function normBrandKit(raw) {
  const src = (raw && (raw.brandKit || raw.config || raw)) || {};
  const assets = asList(src, 'assets', 'items').map((a) => ({
    id: String(pick(a, 'id') || ''),
    kind: String(pick(a, 'kind', 'type') || 'local_file'),
    displayName: String(pick(a, 'displayName', 'name', 'fileName') || '未命名配套件'),
    fileName: String(pick(a, 'fileName', 'filename', 'displayName') || ''),
    localPath: String(pick(a, 'localPath', 'path') || ''),
    pinnedPrefix: String(pick(a, 'pinnedPrefix') ?? '00_'),
    content: typeof a?.content === 'string' ? a.content : '',
    sizeBytes: Number(pick(a, 'sizeBytes', 'size') || 0),
    ext: String(pick(a, 'ext') || '').toLowerCase(),
    enabled: a?.enabled !== false,
    exists: a?.exists !== false,
    sortOrder: Number(pick(a, 'sortOrder', 'order') ?? 10),
    updatedAt: pick(a, 'updatedAt', 'createdAt') || '',
  }));
  return {
    enabled: Boolean(src.enabled),
    placement: ['root_pinned', 'root_original', 'subfolder'].includes(src.placement) ? src.placement : 'root_pinned',
    subfolderName: String(src.subfolderName || '00_官方说明与福利'),
    applyOnRelay: src.applyOnRelay !== false,
    applyOnLocalIngest: src.applyOnLocalIngest !== false,
    skipGoogleColdBackup: src.skipGoogleColdBackup !== false,
    replaceSamePrefix: Boolean(src.replaceSamePrefix),
    geiliTokenDirEnabled: Boolean(src.geiliTokenDirEnabled),
    geiliTokenDirName: String(src.geiliTokenDirName || ''),
    assets,
  };
}

export function getBrandKitSummary(bk = state.brandKit) {
  const cfg = normBrandKit(bk);
  const enabledAssets = cfg.assets.filter((a) => a.enabled);
  return {
    ...cfg,
    totalAssets: cfg.assets.length,
    enabledAssetsCount: enabledAssets.length,
    relayDefault: Boolean(cfg.enabled && cfg.applyOnRelay),
    ingestDefault: Boolean(cfg.enabled && cfg.applyOnLocalIngest),
  };
}

export async function fetchBrandKit() {
  try {
    const res = await get('/brand-kit', undefined, { timeout: 10000 });
    const cfg = normBrandKit(res);
    state.brandKit = cfg;
    bus.emit('brandkit', cfg);
    return cfg;
  } catch {
    if (!state.brandKit) state.brandKit = normBrandKit(null);
    return state.brandKit;
  }
}

function assetIcon(a) {
  const ext = (a.ext || (a.fileName || a.localPath).split('.').pop() || '').replace(/^\./, '').toLowerCase();
  if (/^(png|jpg|jpeg|webp)$/.test(ext)) return 'image';
  if (/^(pdf|docx)$/.test(ext)) return 'book';
  return 'doc';
}

function previewTargetName(a, placement, subfolderName) {
  const base = a.fileName || a.displayName || '附件';
  const prefix = a.pinnedPrefix || '00_';
  const pinned = base.startsWith(prefix) ? base : `${prefix}${base}`;
  if (placement === 'subfolder') return `${subfolderName || '00_官方说明与福利'}/${base}`;
  if (placement === 'root_pinned') return pinned;
  return base;
}

/* =====================================================================
   Tab 4 独立高定板块：品牌配套件 · 分享附件（可控开关）
   ===================================================================== */
export function mountBrandKitSection(el, ctx) {
  let cfg = normBrandKit(state.brandKit);

  const syncGlobal = (next) => {
    cfg = normBrandKit(next);
    state.brandKit = cfg;
    bus.emit('brandkit', cfg);
  };

  const render = () => {
    const activeCount = cfg.assets.filter((a) => a.enabled).length;
    el.innerHTML = `
      <div class="panel" id="brand-kit-section">
        <div class="panel-head">
          <h3>${icon('paperclip')}品牌配套件 · 分享附件（可控开关）</h3>
          <span class="panel-sub">${cfg.enabled ? `已开启 · ${activeCount}/${cfg.assets.length} 件生效` : '默认关闭 · 按需开启'} · 私密隔离舱永久硬跳过</span>
          <div class="panel-actions">
            <label class="switch inline small" title="品牌配套件全局总开关">
              <input type="checkbox" data-bk-global ${cfg.enabled ? 'checked' : ''}/>
              <span class="track"></span>
              <span class="sw-title">${cfg.enabled ? '已启用' : '已关闭'}</span>
            </label>
            <button type="button" class="btn xs ghost" data-bkit="reload">${icon('refresh', 'sm')}刷新</button>
          </div>
        </div>

        <div class="panel-body stack">
          <div class="notice">${icon('shield')}<div><b>可控合规分享配套件：</b>可在生成分享链前、本地上传或历史目录批量投放群二维码、品牌海报或说明卡（仅允许 ${SAFE_EXT_HINT}，绝不改后缀防夸克变空链，自动删源绝不误删您的配套件母本）。</div></div>

          <form class="stack brandkit-policy-box" data-bk-policy autocomplete="off">
            <div class="row between">
              <span class="section-label" style="margin:0">${icon('sliders', 'sm')}投放位置与生效策略</span>
              ${cfg.enabled ? badge('全局生效中', 'ok live') : badge('全局关闭（单次任务仍可手动勾选）', 'muted plain')}
            </div>

            <div class="brandkit-place-grid" role="radiogroup" aria-label="配套件放入位置">
              ${BRAND_KIT_PLACEMENTS.map((pl) => `
                <label class="brandkit-place-card ${cfg.placement === pl.id ? 'active' : ''}">
                  <input type="radio" name="placement" value="${pl.id}" ${cfg.placement === pl.id ? 'checked' : ''} />
                  <div class="row-title">${esc(pl.label)}</div>
                  <div class="tiny muted mt-s">${esc(pl.desc)}</div>
                </label>`).join('')}
            </div>

            <label class="field" data-bk-sub-wrap ${cfg.placement === 'subfolder' ? '' : 'hidden'}>
              <span>独立子目录名称</span>
              <input class="input mono" name="subfolderName" value="${esc(cfg.subfolderName)}" placeholder="例如：00_官方说明与福利" />
            </label>

            <div class="grid grid-2">
              ${switchEl({ name: 'applyOnRelay', title: 'Tab 1 转存换链 / 跨盘桥接前自动附带', desc: '在生成公开分享链前自动混入目标目录（总开关开启时默认勾选）', checked: cfg.applyOnRelay })}
              ${switchEl({ name: 'applyOnLocalIngest', title: 'Tab 2 本地加工上传与热文件夹自动附带', desc: '清洗原站垃圾后、打包/上传前混入，不改写您原始本地目录', checked: cfg.applyOnLocalIngest })}
              ${switchEl({ name: 'skipGoogleColdBackup', title: '跳过 Google Drive 纯冷备底库', desc: '保持 Google Drive 冷备纯净，仅向公开分享盘附带', checked: cfg.skipGoogleColdBackup })}
              ${switchEl({ name: 'replaceSamePrefix', title: '目标目录已有同名/同前缀旧件时自动替换', desc: '适合批量更新过期群二维码或新版活动海报', checked: cfg.replaceSamePrefix })}
            </div>

            <div class="panel" style="margin-top:4px">
              <div class="panel-head">
                <h3>${icon('rocket')}给梨加速器 · 右豹 PC 口令空目录夹带（游戏大包 ¥3.5/单额外增收）</h3>
                <span class="panel-sub">${cfg.geiliTokenDirEnabled && cfg.geiliTokenDirName ? '已开启自动夹带' : '可选开启 · 0 体积空目录'}</span>
              </div>
              <div class="panel-body stack">
                <div class="grid grid-2">
                  ${switchEl({ name: 'geiliTokenDirEnabled', title: '转存 / 上传时自动在顶层生成口令空目录', desc: '零文件体积、不触发网盘内容风控，适合游戏合集 / 工具大包顺带赚 PC 拉新', checked: cfg.geiliTokenDirEnabled })}
                  <label class="field">
                    <span>右豹给梨专属口令目录名</span>
                    <input class="input mono" name="geiliTokenDirName" value="${esc(cfg.geiliTokenDirName)}" placeholder="例如：永久vip兑换码：heyang888" />
                  </label>
                </div>
              </div>
            </div>

            <div class="row">
              <button type="submit" class="btn primary sm">${icon('check', 'sm')}保存全局策略</button>
              <span class="tiny muted">Tab 1 底部双轨条与 Tab 2 加工区均支持单次任务独立开关覆盖</span>
            </div>
          </form>

          <div class="panel">
            <div class="panel-head">
              <h3>${icon('layers')}配套件资产清单</h3>
              <span class="panel-sub">共 ${cfg.assets.length} 件 · 启用 ${activeCount} 件</span>
              <div class="panel-actions">
                <button type="button" class="btn xs secondary" data-bkit="add-local">${icon('image', 'sm')}添加本地二维码 / 海报 / PDF</button>
                <button type="button" class="btn xs primary" data-bkit="add-text">${icon('edit', 'sm')}新建文本说明卡</button>
              </div>
            </div>
            <div class="panel-body flush">
              ${cfg.assets.length ? `<div class="list">${cfg.assets.map((a) => `
                <div class="list-row" data-bk-aid="${esc(a.id)}">
                  <div class="file-ico">${icon(assetIcon(a))}</div>
                  <div style="min-width:0">
                    <div class="row nowrap" style="gap:7px">
                      <span class="row-title">${esc(a.displayName)}</span>
                      ${badge(a.kind === 'text_card' ? '文本说明卡' : '本地文件', a.kind === 'text_card' ? 'accent plain' : 'muted plain')}
                      ${a.exists === false ? badge('本地源文件缺失', 'danger') : ''}
                    </div>
                    <div class="row-meta">
                      <span class="mono">投放名：${esc(previewTargetName(a, cfg.placement, cfg.subfolderName))}</span>
                      ${a.sizeBytes ? `<span class="mono">${fmtBytes(a.sizeBytes)}</span>` : ''}
                      ${a.localPath ? `<span class="mono ellipsis" style="max-width:260px" title="${esc(a.localPath)}">${esc(a.localPath)}</span>` : ''}
                    </div>
                  </div>
                  <div class="row-side">
                    <label class="switch inline" title="启用 / 停用此配套件">
                      <input type="checkbox" data-bk-asset-toggle="${esc(a.id)}" ${a.enabled ? 'checked' : ''}/>
                      <span class="track"></span>
                    </label>
                    <button type="button" class="icon-btn sm bare" data-bkit="edit-asset" data-id="${esc(a.id)}" title="编辑改名" aria-label="编辑改名">${icon('sliders', 'sm')}</button>
                    <button type="button" class="icon-btn sm bare" data-bkit="del-asset" data-id="${esc(a.id)}" title="删除" aria-label="删除">${icon('trash', 'sm')}</button>
                  </div>
                </div>`).join('')}</div>`
                : empty({
                    ic: 'paperclip',
                    title: '尚未配置任何品牌配套件',
                    desc: '工坊默认零内置文件。你可以添加本地群二维码、宣传海报、PDF 或在线创建一份 TXT/Markdown 品牌说明卡。',
                    action: `<div class="row" style="justify-content:center;gap:8px">
                      <button type="button" class="btn sm secondary" data-bkit="add-local">${icon('image', 'sm')}添加本地文件</button>
                      <button type="button" class="btn sm primary" data-bkit="add-text">${icon('edit', 'sm')}新建文本说明卡</button>
                    </div>`,
                  })}
            </div>
          </div>
        </div>
      </div>`;

    const form = el.querySelector('[data-bk-policy]');
    const subWrap = form?.querySelector('[data-bk-sub-wrap]');
    form?.addEventListener('change', (e) => {
      if (e.target.name === 'placement') {
        form.querySelectorAll('.brandkit-place-card').forEach((c) => {
          c.classList.toggle('active', c.querySelector('input')?.checked);
        });
        if (subWrap) subWrap.hidden = e.target.value !== 'subfolder';
      }
    });
    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      const d = formData(form);
      const patchBody = {
        enabled: cfg.enabled,
        placement: d.placement || 'root_pinned',
        subfolderName: (d.subfolderName || '').trim() || '00_官方说明与福利',
        applyOnRelay: Boolean(d.applyOnRelay),
        applyOnLocalIngest: Boolean(d.applyOnLocalIngest),
        skipGoogleColdBackup: Boolean(d.skipGoogleColdBackup),
        replaceSamePrefix: Boolean(d.replaceSamePrefix),
        geiliTokenDirEnabled: Boolean(d.geiliTokenDirEnabled),
        geiliTokenDirName: (d.geiliTokenDirName || '').trim(),
      };
      busy(form.querySelector('[type=submit]'), async () => {
        try {
          const res = await put('/brand-kit', patchBody);
          syncGlobal(res);
          toast('品牌配套件策略已保存', '', 'ok', 2200);
          render();
        } catch (err) { toastError(err, '保存策略失败'); }
      });
    });
  };

  const openAddLocalModal = () => {
    openModal({
      title: '添加本地二维码 / 海报 / PDF 配套件',
      icon: 'image',
      body: `<form class="stack" data-bk-local-form autocomplete="off">
        <div class="notice">${icon('info')}<div>仅允许安全标准格式：<b>${SAFE_EXT_HINT}</b>（绝不修改原文件后缀，保障各网盘正常预览分享）。</div></div>
        <label class="field">
          <span>本地文件完整路径</span>
          <div class="input-group">
            <input class="input mono" name="localPath" required placeholder="例如：D:\\品牌素材\\官方交流群二维码.png" autofocus />
            <button type="button" class="btn sm secondary" data-bk-browse>${icon('folder', 'sm')}浏览本地文件</button>
          </div>
        </label>
        <div class="grid grid-2">
          <label class="field"><span>显示 / 投放名称（可选，默认取原文件名）</span><input class="input" name="displayName" placeholder="例如：官方交流群二维码.png" /></label>
          <label class="field"><span>置顶排序前缀</span><input class="input mono" name="pinnedPrefix" value="00_" placeholder="00_" /></label>
        </div>
      </form>`,
      foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-go>${icon('check', 'sm')}登记配套件</button>`,
      onMount: (m, close) => {
        m.querySelector('[data-bk-browse]')?.addEventListener('click', () => {
          openFsPicker({
            mode: 'files',
            multiple: false,
            ext: '.png,.jpg,.jpeg,.webp,.pdf,.txt,.md,.docx',
            title: '选择品牌配套件文件（二维码 / 海报 / PDF / 文档）',
            onConfirm: (list) => {
              if (!list.length) return;
              const p = list[0];
              const pathEl = m.querySelector('input[name=localPath]');
              const nameEl = m.querySelector('input[name=displayName]');
              if (pathEl) pathEl.value = p;
              if (nameEl && !nameEl.value.trim()) {
                const segs = p.split(/[\\/]+/).filter(Boolean);
                nameEl.value = segs[segs.length - 1] || '';
              }
            },
          });
        });
        const submit = () => busy(m.querySelector('[data-go]'), async () => {
          const d = formData(m.querySelector('[data-bk-local-form]'));
          if (!String(d.localPath || '').trim()) { toast('请填写本地文件路径', '', 'warn'); return; }
          try {
            const res = await post('/brand-kit/assets', {
              kind: 'local_file',
              localPath: d.localPath.trim(),
              displayName: (d.displayName || '').trim() || undefined,
              pinnedPrefix: (d.pinnedPrefix || '00_').trim(),
            });
            if (res?.brandKit || res?.config) syncGlobal(res);
            else await load();
            toast('本地配套件已登记', d.displayName || d.localPath, 'ok');
            close();
            render();
          } catch (err) { toastError(err, '添加配套件失败'); }
        });
        m.querySelector('[data-go]').addEventListener('click', submit);
        m.querySelector('[data-bk-local-form]').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
      },
    });
  };

  const openTextCardModal = (existing = null) => {
    const editing = Boolean(existing);
    openModal({
      title: editing ? `编辑配套件 · ${existing.displayName}` : '新建在线文本 / Markdown 品牌说明卡',
      icon: 'edit',
      wide: true,
      body: `<form class="stack" data-bk-text-form autocomplete="off">
        <div class="grid grid-2">
          <label class="field"><span>文件名（支持 .txt / .md）</span><input class="input mono" name="fileName" value="${esc(existing?.fileName || '官方说明与资源目录.txt')}" ${editing && existing.kind !== 'text_card' ? 'readonly' : 'required'} /></label>
          <label class="field"><span>显示名称</span><input class="input" name="displayName" value="${esc(existing?.displayName || '')}" placeholder="例如：官方福利与交流群说明" /></label>
        </div>
        <div class="grid grid-2">
          <label class="field"><span>置顶排序前缀</span><input class="input mono" name="pinnedPrefix" value="${esc(existing?.pinnedPrefix ?? '00_')}" placeholder="00_" /></label>
          <label class="field"><span>排序权重（越小越靠前）</span><input class="input" type="number" name="sortOrder" min="0" max="999" value="${esc(existing?.sortOrder ?? 10)}" /></label>
        </div>
        ${!editing || existing.kind === 'text_card' ? `
          <label class="field">
            <div class="row between"><span>说明卡正文内容（自动落盘到本机 data/brand-kit/）</span><button type="button" class="btn xs ghost" data-bk-sample>${icon('wand', 'sm')}填入合规说明模板</button></div>
            <textarea class="textarea" name="content" rows="7" placeholder="在这里写您的官方群号、资料更新说明、网盘拉新邀请码或工作室简介…" required>${esc(existing?.content || '')}</textarea>
          </label>` : ''}
      </form>`,
      foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-go>${icon('check', 'sm')}${editing ? '保存修改' : '生成并添加说明卡'}</button>`,
      onMount: (m, close) => {
        const form = m.querySelector('[data-bk-text-form]');
        m.querySelector('[data-bk-sample]')?.addEventListener('click', () => {
          const ta = form.querySelector('textarea[name=content]');
          if (ta) {
            ta.value = [
              '【资料使用与更新说明】',
              '1. 本合集经过合规整理与多盘同步，建议先保存至自己的网盘防止原链失效。',
              '2. 如遇链接失效或需要更多同类学习资料，欢迎加入官方交流群反馈补链。',
              '3. 官方交流群 / 客服联系方式：<请替换为您的真实联系方式>',
            ].join('\n');
          }
        });
        const submit = () => busy(m.querySelector('[data-go]'), async () => {
          const d = formData(form);
          try {
            if (editing) {
              const patchBody = {
                displayName: (d.displayName || '').trim() || existing.displayName,
                pinnedPrefix: (d.pinnedPrefix ?? '00_').trim(),
                sortOrder: Number(d.sortOrder ?? 10),
              };
              if (existing.kind === 'text_card') {
                patchBody.fileName = (d.fileName || '').trim() || existing.fileName;
                patchBody.content = d.content || '';
              }
              const res = await patch(`/brand-kit/assets/${encodeURIComponent(existing.id)}`, patchBody);
              if (res?.brandKit || res?.config) syncGlobal(res);
              else await load();
              toast('配套件已更新', patchBody.displayName, 'ok');
            } else {
              if (!String(d.fileName || '').trim() || !String(d.content || '').trim()) {
                toast('请填写文件名与正文内容', '', 'warn');
                return;
              }
              const res = await post('/brand-kit/assets', {
                kind: 'text_card',
                fileName: d.fileName.trim(),
                displayName: (d.displayName || '').trim() || d.fileName.trim(),
                content: d.content,
                pinnedPrefix: (d.pinnedPrefix ?? '00_').trim(),
                sortOrder: Number(d.sortOrder ?? 10),
              });
              if (res?.brandKit || res?.config) syncGlobal(res);
              else await load();
              toast('文本说明卡已创建', d.fileName.trim(), 'ok');
            }
            close();
            render();
          } catch (err) { toastError(err, editing ? '更新配套件失败' : '创建说明卡失败'); }
        });
        m.querySelector('[data-go]').addEventListener('click', submit);
      },
    });
  };

  const load = async () => {
    const next = await fetchBrandKit();
    cfg = next;
    render();
  };

  el.addEventListener('change', async (e) => {
    const g = e.target.closest('[data-bk-global]');
    if (g) {
      try {
        const res = await put('/brand-kit', { enabled: g.checked });
        syncGlobal(res);
        toast(g.checked ? '已开启品牌配套件自动附带' : '已关闭品牌配套件自动附带', '', 'ok', 2000);
        render();
      } catch (err) {
        g.checked = !g.checked;
        toastError(err);
      }
      return;
    }
    const at = e.target.closest('[data-bk-asset-toggle]');
    if (at) {
      const id = at.dataset.bkAssetToggle;
      try {
        const res = await patch(`/brand-kit/assets/${encodeURIComponent(id)}`, { enabled: at.checked });
        if (res?.brandKit || res?.config) syncGlobal(res);
        else await load();
        toast(at.checked ? '已启用该配套件' : '已停用该配套件', '', 'ok', 1600);
        render();
      } catch (err) {
        at.checked = !at.checked;
        toastError(err);
      }
    }
  });

  el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-bkit]');
    if (!b) return;
    const act = b.dataset.bkit;
    if (act === 'reload') busy(b, load);
    else if (act === 'add-local') openAddLocalModal();
    else if (act === 'add-text') openTextCardModal(null);
    else if (act === 'edit-asset') {
      const item = cfg.assets.find((x) => x.id === b.dataset.id);
      if (item) openTextCardModal(item);
    } else if (act === 'del-asset') {
      const item = cfg.assets.find((x) => x.id === b.dataset.id);
      if (!item) return;
      if (!(await confirmDialog({ title: '移除品牌配套件', message: `确定移除「${item.displayName}」吗？（不会删除您硬盘上的本地原图/PDF 文件）`, okText: '确认移除', danger: true }))) return;
      try {
        const res = await del(`/brand-kit/assets/${encodeURIComponent(item.id)}`);
        if (res?.brandKit || res?.config) syncGlobal(res);
        else await load();
        toast('已移除配套件', item.displayName, 'ok');
        render();
      } catch (err) { toastError(err); }
    }
  });

  render();
  load();
  return { reload: load };
}

/* =====================================================================
   Tab 5 云盘管理弹窗：批量向多个已有云端目录投放/更新品牌配套件
   ===================================================================== */
export async function openBatchAttachBrandKitModal({ account, folders, ctx }) {
  if (!account) {
    toast('请先选择左侧网盘账号', '', 'warn');
    return;
  }
  const targetFolders = Array.isArray(folders) && folders.length ? folders : [];
  if (!targetFolders.length) {
    toast('请先勾选目标目录', '勾选 1 个或多个云端文件夹，或在当前目录直接投放', 'warn');
    return;
  }
  const cfg = await fetchBrandKit();
  const assets = cfg.assets || [];

  openModal({
    title: `批量附带品牌配套件 · ${targetFolders.length} 个云端目录`,
    icon: 'paperclip',
    wide: true,
    body: `
      <div class="stack" data-batch-bk-root>
        <div class="notice">${icon('info')}<div>将把勾选的品牌配套件批量上传至「<b>${esc(account.name)}</b>」的 <b>${targetFolders.length}</b> 个目录（适合批量更新过期群二维码 / 活动海报），任务在后台异步执行并实时广播进度。</div></div>

        <div class="panel">
          <div class="panel-head"><h3>${icon('folder')}目标云端目录（${targetFolders.length} 个）</h3></div>
          <div class="panel-body tight">
            <div class="chips">${targetFolders.slice(0, 12).map((f) => `<span class="badge plain accent mono">${esc(f.path || f.name)}</span>`).join('')}${targetFolders.length > 12 ? `<span class="badge plain muted">等 ${targetFolders.length} 个目录</span>` : ''}</div>
          </div>
        </div>

        ${assets.length ? `
          <form class="stack" data-batch-bk-form autocomplete="off">
            <div class="panel">
              <div class="panel-head"><h3>${icon('paperclip')}选择本次投放的配套件</h3><span class="panel-sub">默认勾选已启用项</span></div>
              <div class="panel-body tight stack" style="gap:6px">
                ${assets.map((a) => `
                  <label class="target" style="justify-content:flex-start">
                    <input type="checkbox" name="assetIds" value="${esc(a.id)}" ${a.enabled ? 'checked' : ''} />
                    ${icon(assetIcon(a), 'sm')}
                    <span style="flex:1;min-width:0" class="ellipsis">${esc(a.displayName)} <span class="tiny muted mono">(${esc(a.fileName || a.kind)})</span></span>
                    ${icon('check', 'tick')}
                  </label>`).join('')}
              </div>
            </div>

            <div class="grid grid-2">
              <label class="field"><span>投放位置</span>
                <select class="select" name="placement">
                  ${BRAND_KIT_PLACEMENTS.map((pl) => `<option value="${pl.id}" ${pl.id === cfg.placement ? 'selected' : ''}>${esc(pl.label)}</option>`).join('')}
                </select>
              </label>
              <label class="field" data-bbk-sub ${cfg.placement === 'subfolder' ? '' : 'hidden'}><span>子目录名称</span>
                <input class="input mono" name="subfolderName" value="${esc(cfg.subfolderName)}" />
              </label>
            </div>
            ${switchEl({ name: 'replaceSamePrefix', title: '自动替换目标目录内同名 / 同前缀旧文件', desc: '勾选后可一键用新群二维码覆盖旧群二维码', checked: cfg.replaceSamePrefix })}
          </form>`
        : empty({
            ic: 'paperclip',
            title: '还没有配置任何品牌配套件',
            desc: '请先前往「06 系统设置 → 品牌配套件」添加本地二维码/海报或新建文本说明卡。',
            action: `<button type="button" class="btn primary" data-bbk-go-cfg>${icon('sliders', 'sm')}前往配置品牌配套件</button>`,
          })}
      </div>`,
    foot: `
      <button type="button" class="btn ghost" data-close>取消</button>
      ${assets.length ? `<button type="button" class="btn primary" data-bbk-go>${icon('upload', 'sm')}开始批量投放 (${targetFolders.length} 目录)</button>` : ''}`,
    onMount: (m, close) => {
      m.querySelector('[data-bbk-go-cfg]')?.addEventListener('click', () => {
        close();
        ctx && ctx.navigate && ctx.navigate('settings', { drawer: 'brandkit', toastTitle: '已打开品牌配套件配置' });
      });
      const form = m.querySelector('[data-batch-bk-form]');
      const plSel = form?.querySelector('[name=placement]');
      const subWrap = form?.querySelector('[data-bbk-sub]');
      plSel?.addEventListener('change', () => { if (subWrap) subWrap.hidden = plSel.value !== 'subfolder'; });

      m.querySelector('[data-bbk-go]')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
        const assetIds = Array.from(form.querySelectorAll('input[name="assetIds"]:checked')).map((i) => i.value);
        if (!assetIds.length) { toast('请至少勾选 1 个配套件', '', 'warn'); return; }
        const d = formData(form);
        try {
          ctx && ctx.pulse && ctx.pulse({ pan: account.provider, kind: 'upload', stage: 3, strength: 3 });
          const res = await post('/files/batch-attach-brand-kit', {
            accountId: account.id,
            folders: targetFolders.map((f) => ({ fid: f.fid, fsId: f.fsId || f.fid, path: f.path || '/', name: f.name || '/' })),
            assetIds,
            placement: d.placement || cfg.placement,
            subfolderName: (d.subfolderName || cfg.subfolderName || '00_官方说明与福利').trim(),
            replaceSamePrefix: Boolean(d.replaceSamePrefix),
          }, { timeout: 30000 });
          const tid = pick(res, 'task.id', 'taskId') || '';
          toast('批量投放任务已入队', `将向 ${targetFolders.length} 个目录投放 ${assetIds.length} 件配套件${tid ? `（${tid}）` : ''}`, 'ok', 4600);
          ctx && ctx.refreshTasks && ctx.refreshTasks();
          close();
        } catch (err) { toastError(err, '创建批量投放任务失败'); }
      }));
    },
  });
}
