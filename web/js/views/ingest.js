/**
 * 工作舱 02 · 本地全品类上传 & 加工流水线
 */
import { get, post, put, asList } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, panTag, empty, switchEl, targetPicker, readChecks, meter, badge, confirmDialog, checkbox } from '../ui.js';
import { RELAY_PANS, PANS, catInfo, CAT_COLORS, fmtBytes, fmtSpeed, fmtRel, pick, taskStatus, isTaskActive, apiPanId } from '../domain.js';
import { persist } from '../store.js';

const mem = {
  paths: persist.get('heyang-pan.ingestPaths', ''),
  scan: null,
  opts: { cleanAds: true, zip: false, merge: false, mergeMode: 'copy', hotFolder: false },
  hotPath: '',
  targets: ['quark', 'baidu'],
  cold: false,
  filter: 'active',
  keepAds: new Set(),
  deleteLocal: false,
  stableSeconds: 10,
  cleanupEmptyDirs: true,
  space: null,
};

function normDistribution(res) {
  const raw = pick(res, 'categoryStats', 'categories', 'distribution', 'byCategory', 'stats.byCategory', 'summary.byCategory');
  const out = [];
  if (Array.isArray(raw)) {
    for (const x of raw) out.push({ id: pick(x, 'category', 'id', 'name') || 'other', count: Number(pick(x, 'count', 'files', 'n') || 0), bytes: Number(pick(x, 'bytes', 'size', 'totalBytes') || 0) });
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'number') out.push({ id: k, count: v, bytes: 0 });
      else out.push({ id: k, count: Number(pick(v, 'count', 'files') || 0), bytes: Number(pick(v, 'bytes', 'size', 'totalBytes') || 0) });
    }
  } else {
    const files = asList(res, 'files', 'items');
    const m = new Map();
    for (const f of files) {
      const c = pick(f, 'category', 'kind') || 'other';
      const e = m.get(c) || { id: c, count: 0, bytes: 0 };
      e.count++;
      e.bytes += Number(pick(f, 'sizeBytes', 'size', 'bytes') || 0);
      m.set(c, e);
    }
    out.push(...m.values());
  }
  return out.filter((x) => x.count > 0).sort((a, b) => b.count - a.count);
}

function normTask(t) {
  let p = Number(pick(t, 'progress', 'percent', 'pct') ?? 0) || 0;
  // 兼容 0~1 小数进度与 0~100 百分比
  if (p > 0 && p < 1) p *= 100;
  if (['done', 'completed', 'success', 'succeeded'].includes(String(t.status).toLowerCase())) p = 100;
  return {
    id: String(t.id),
    title: String(pick(t, 'title', 'name', 'label', 'summary') || `任务 ${t.id}`),
    kind: String(pick(t, 'kind', 'type', 'action') || ''),
    status: String(t.status || 'queued'),
    progress: Math.max(0, Math.min(100, p || 0)),
    speed: Number(pick(t, 'speed', 'bytesPerSecond', 'rate') || 0),
    provider: pick(t, 'provider', 'target', 'targets.0'),
    message: String(pick(t, 'message', 'stage', 'step', 'detail') || ''),
    error: String(pick(t, 'error', 'lastError') || ''),
    localDeleted: Boolean(pick(t, 'localDeleted', 'result.localDeleted')),
    reclaimed: Number(pick(t, 'reclaimedBytes', 'result.reclaimedBytes') || 0),
    deleteBlocked: pick(t, 'deleteBlockedReason', 'result.deleteBlockedReason') || '',
    time: pick(t, 'updatedAt', 'updated_at', 'createdAt', 'created_at'),
  };
}

/** 路径脱敏缩写：盘符 + 末级目录 */
function shortPath(p) {
  if (!p) return '工作目录';
  const parts = String(p).split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return String(p);
  return `${parts[0]}${/:$/.test(parts[0]) ? '' : ''} · … · ${parts[parts.length - 1]}`;
}

const KIND_NAME = { search: '检索', relay: '转存换链', upload: '上传', ingest: '加工上传', merge: '视频合成', zip: '打包', clean: '去广清理', check: '测活', backup: '冷备', heal: '补链', cleanup: '清理临时区', scan: '扫描' };
const kindName = (k) => KIND_NAME[String(k).toLowerCase()] || k || '任务';

export function taskRows(tasks, { compact = false } = {}) {
  if (!tasks.length) return empty({ ic: 'clock', title: '队列空闲', desc: '扫描本地目录并启动加工流水线，或在搜盘进货中一键转存，任务会在这里实时滚动。' });
  return `<div class="list">${tasks.map((raw) => {
    const t = normTask(raw);
    const st = taskStatus(t.status);
    const active = isTaskActive(raw);
    const k = st.key;
    return `<div class="task" data-tid="${esc(t.id)}">
      <div class="file-ico">${icon(k === 'failed' || k === 'error' ? 'alert' : ['done', 'completed', 'success', 'succeeded'].includes(k) ? 'okCircle' : t.kind.includes('merge') ? 'film' : t.kind.includes('relay') ? 'route' : 'upload')}</div>
      <div class="task-main">
        <div class="row nowrap" style="gap:8px">
          <span class="row-title" title="${esc(t.title)}">${esc(t.title)}</span>
          ${badge(st.text, st.cls)}
        </div>
        <div class="row-meta">
          <span>${esc(kindName(t.kind))}</span>
          ${t.provider ? panTag(t.provider) : ''}
          ${t.speed ? `<span class="mono">${esc(fmtSpeed(t.speed))}</span>` : ''}
          ${t.message && !t.error ? `<span class="ellipsis" style="max-width:320px">${esc(t.message)}</span>` : ''}
          ${t.error ? `<span style="color:var(--danger)" class="ellipsis">${esc(t.error)}</span>` : ''}
          ${t.localDeleted || t.reclaimed ? `<span class="badge ok">${icon('broom', 'sm')}已删源释放 ${esc(fmtBytes(t.reclaimed))}</span>` : ''}
          ${t.deleteBlocked ? `<span class="badge warn" title="${esc(t.deleteBlocked)}">已拦截删源</span>` : ''}
          ${t.time ? `<span>${esc(fmtRel(t.time))}</span>` : ''}
        </div>
        ${!compact && (active || t.progress > 0) ? `<div class="task-line">${meter(t.progress, k === 'paused' ? 'warn' : k === 'failed' ? 'danger' : ['done', 'completed', 'success'].includes(k) ? 'ok' : '')}<span class="task-pct">${t.progress.toFixed(0)}%</span></div>` : ''}
      </div>
      <div class="task-ops">
        ${['running', 'processing', 'uploading', 'transferring', 'queued', 'pending'].includes(k) ? `<button class="icon-btn sm" data-act="task-op" data-op="pause" data-tid="${esc(t.id)}" title="暂停" aria-label="暂停">${icon('pause', 'sm')}</button>` : ''}
        ${k === 'paused' ? `<button class="icon-btn sm" data-act="task-op" data-op="resume" data-tid="${esc(t.id)}" title="继续" aria-label="继续">${icon('play', 'sm')}</button>` : ''}
        ${['failed', 'error', 'cancelled', 'canceled'].includes(k) ? `<button class="icon-btn sm" data-act="task-op" data-op="retry" data-tid="${esc(t.id)}" title="重试" aria-label="重试">${icon('retry', 'sm')}</button>` : ''}
        ${active ? `<button class="icon-btn sm" data-act="task-op" data-op="cancel" data-tid="${esc(t.id)}" title="取消" aria-label="取消">${icon('close', 'sm')}</button>` : ''}
      </div>
    </div>`;
  }).join('')}</div>`;
}

export async function taskOp(b, ctx) {
  const { op, tid } = b.dataset;
  if (op === 'cancel' && !(await confirmDialog({ title: '取消任务', message: '确定取消该任务吗？已完成的部分不会回滚。', okText: '取消任务', danger: true }))) return;
  await busy(b, async () => {
    try {
      await post(`/tasks/${encodeURIComponent(tid)}/${op}`, {});
      toast({ pause: '已暂停', resume: '已继续', retry: '已重新排队', cancel: '已取消' }[op] || '已执行', '', 'ok', 1800);
      ctx.refreshTasks();
    } catch (err) { toastError(err); }
  });
}

export default {
  id: 'ingest',
  no: '02',
  icon: 'upload',
  short: '上传加工',
  long: '流水线',
  title: '本地全品类上传 · 加工流水线',
  mount(el, ctx) {
    const { state } = ctx;
    const google = PANS.find((p) => p.id === 'google');

    el.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">${icon('upload', 'sm')}Bay 02 · Ingest &amp; Process</div>
          <h1 class="view-title">本地全品类上传 · 加工流水线</h1>
          <div class="channel-badge local">${icon('drive', 'sm')}本地直传通道 · 支持传完自动删源循环腾空间</div>
          <p class="view-desc">扫描本地课件、PPT、文档、软件包与多集视频，自动识别品类、清理广告文件、ZIP 打包与 FFmpeg 合成，再分发到多网盘号池与 Google Drive 冷备。</p>
        </div>
        <div class="view-actions">
          <button class="btn" data-act="refresh-tasks">${icon('refresh', 'sm')}刷新队列</button>
        </div>
      </div>

      <div data-space></div>

      <div class="grid grid-main-side mt">
        <div class="stack" style="gap:16px">
          <div class="panel">
            <div class="panel-head"><h3>${icon('folderScan')}扫描源</h3><span class="panel-sub">每行一个本地目录或文件路径</span></div>
            <div class="panel-body stack">
              <div class="dropzone" data-drop>
                ${icon('folder')}
                <div><b>拖拽文件 / 文件夹到这里</b>，或在下方粘贴完整路径</div>
                <div class="muted small">浏览器出于安全限制通常只能读取文件名；在 DSH 桌面端等宿主中可直接获取完整路径</div>
              </div>
              <textarea class="textarea" name="paths" rows="4" placeholder="D:\\课件资料\\Python 自动化&#10;E:\\素材库\\Vue3 实战系列" spellcheck="false">${esc(mem.paths)}</textarea>
              <div class="row between">
                <div class="row small muted">${icon('info', 'sm')}支持课件 / PPT / 文档 / 软件工具包 / 多集视频 / 压缩包</div>
                <button class="btn primary" data-act="scan">${icon('folderScan', 'sm')}开始扫描</button>
              </div>
            </div>
          </div>
          <div data-scan></div>
        </div>

        <div class="stack" style="gap:16px">
          <div class="panel cycle-panel ${mem.deleteLocal ? 'on' : ''}" data-cycle>
            <div class="panel-head"><h3>${icon('retry')}循环腾空间</h3><span class="panel-sub">独立开关 · 默认关闭</span></div>
            <div class="panel-body stack">
              ${switchEl({ name: 'deleteLocalAfterUpload', title: '上传校验通过后自动删除本地源文件（循环腾空间）', desc: '边下载 → 热文件夹 / Agent 检测完成 → 上传网盘 → 校验成功即删本地源，释放磁盘空间', checked: mem.deleteLocal })}
              <div data-cycle-detail ${mem.deleteLocal ? '' : 'hidden'}>
                <div class="notice warn">${icon('alert')}<div><b>四道防误删保护已启用</b><ol class="small" style="margin:6px 0 0;padding-left:18px"><li>自动忽略 .crdownload / .part / .tmp / .aria2 / .downloading 等下载中临时文件</li><li>静默等待文件体积与修改时间连续稳定后才处理（防删半成品）</li><li>全部目标网盘均返回真实上传成功回执并校验后才删除，任一失败即硬拦截</li><li>严禁触碰盘符根目录、Windows / Program Files / Users 等系统目录与工坊自身目录</li></ol></div></div>
                <div class="row mt-s">
                  <span class="small dim">静默等待</span>
                  <div class="seg" data-stable>${[10, 30, 60, 120].map((s) => `<button type="button" data-sec="${s}" aria-pressed="${mem.stableSeconds === s}">${s}s</button>`).join('')}</div>
                  <label class="switch inline small"><input type="checkbox" name="cleanupEmptyDirs" ${mem.cleanupEmptyDirs ? 'checked' : ''}/><span class="track"></span><span class="sw-title">同时清理空目录</span></label>
                </div>
              </div>
            </div>
          </div>

          <div class="panel">
            <div class="panel-head"><h3>${icon('sliders')}加工选项</h3></div>
            <div class="panel-body stack" data-opts>
              ${switchEl({ name: 'cleanAds', title: '自动清理广告文件', desc: '剔除「更多资源.txt」「免责声明」「广告图」等可配置规则命中文件', checked: mem.opts.cleanAds })}
              ${switchEl({ name: 'zip', title: '自动打包 ZIP', desc: '按资料目录打包归档，便于多盘分发与冷备', checked: mem.opts.zip })}
              ${switchEl({ name: 'merge', title: '多集视频一键 FFmpeg 合成', desc: '自动识别分集顺序，合成为单个大视频（+faststart）', checked: mem.opts.merge })}
              <div class="seg" data-merge-mode style="align-self:flex-start" ${mem.opts.merge ? '' : 'hidden'}>
                <button type="button" data-mode="copy" aria-pressed="${mem.opts.mergeMode === 'copy'}">快速无损直拼</button>
                <button type="button" data-mode="transcode" aria-pressed="${mem.opts.mergeMode === 'transcode'}">兼容转码</button>
              </div>
              ${switchEl({ name: 'hotFolder', title: '热文件夹自动接管', desc: '监听指定目录，新资料落地即自动加工上传', checked: mem.opts.hotFolder })}
              <div class="input-group" data-hot-row ${mem.opts.hotFolder ? '' : 'hidden'}>
                <input class="input mono" name="hotPath" placeholder="热文件夹路径，例如 D:\\禾杨收件箱" value="${esc(mem.hotPath)}" />
                <button class="btn sm" data-act="hot-apply">${icon('flame', 'sm')}应用</button>
              </div>
            </div>
          </div>

          <div class="panel">
            <div class="panel-head"><h3>${icon('route')}多网盘目标</h3><span class="panel-sub">直传能力以号池实测为准</span></div>
            <div class="panel-body stack">
              ${targetPicker(RELAY_PANS, { name: 'ingest-target', checked: mem.targets })}
              <label class="target" style="--pan-c:${google.color}"><input type="checkbox" data-cold ${mem.cold ? 'checked' : ''}/><span class="pan-dot">${icon('snow', 'sm')}</span><span>同时冷备到 Google Drive 大空间</span>${icon('check', 'tick')}</label>
              <button class="btn primary lg" data-act="start">${icon('rocket', 'sm')}启动加工流水线并上传</button>
            </div>
          </div>
        </div>
      </div>

      <div class="panel mt" data-queue-panel>
        <div class="panel-head">
          <h3>${icon('activity')}实时任务队列</h3>
          <span class="panel-sub" data-queue-sub></span>
          <div class="panel-actions">
            <div class="seg" data-task-filter>
              <button type="button" data-f="active" aria-pressed="${mem.filter === 'active'}">进行中</button>
              <button type="button" data-f="all" aria-pressed="${mem.filter === 'all'}">全部</button>
              <button type="button" data-f="failed" aria-pressed="${mem.filter === 'failed'}">失败</button>
            </div>
          </div>
        </div>
        <div class="panel-body flush" data-queue></div>
      </div>`;

    const scanEl = el.querySelector('[data-scan]');
    const queueEl = el.querySelector('[data-queue]');
    const pathsEl = el.querySelector('textarea[name=paths]');

    /* ---------- 扫描结果 ---------- */
    function renderScan() {
      const s = mem.scan;
      if (!s) { scanEl.innerHTML = ''; return; }
      const dist = normDistribution(s);
      const totalCount = Number(pick(s, 'totalFiles', 'fileCount') || 0) || dist.reduce((a, b) => a + b.count, 0);
      const totalBytes = Number(pick(s, 'totalSizeBytes', 'totalBytes', 'bytes') || dist.reduce((a, b) => a + b.bytes, 0));
      const ads = asList(s, 'adCandidates', 'adFiles', 'junkFiles', 'cleanupCandidates');
      const series = asList(s, 'videoSeriesGroups', 'videoSeries', 'series', 'mergeGroups');
      scanEl.innerHTML = `
        <div class="panel">
          <div class="panel-head"><h3>${icon('layers')}扫描结果</h3><span class="panel-sub">${totalCount} 个文件 · ${fmtBytes(totalBytes)}</span></div>
          <div class="panel-body">
            ${dist.length ? `<div class="dist">${dist.map((d) => `<i style="width:${(d.count / Math.max(1, totalCount)) * 100}%;background:${CAT_COLORS[d.id] || 'var(--text-3)'}" title="${esc(catInfo(d.id).name)} ${d.count}"></i>`).join('')}</div>
            <div class="legend">${dist.map((d) => `<span><i style="background:${CAT_COLORS[d.id] || 'var(--text-3)'}"></i>${esc(catInfo(d.id).name)} <b class="mono">${d.count}</b>${d.bytes ? ` <span class="muted">${fmtBytes(d.bytes)}</span>` : ''}</span>`).join('')}</div>` : '<div class="muted small">未识别到可加工文件</div>'}

            <div class="section-label">${icon('scissors', 'sm')}待清理广告文件 · ${ads.length}</div>
            ${ads.length ? `<div class="list" style="max-height:220px;overflow:auto;border:1px solid var(--line);border-radius:var(--radius)">${ads.map((a) => {
              const p = typeof a === 'string' ? a : pick(a, 'path', 'file', 'name') || '';
              const reason = typeof a === 'string' ? '' : pick(a, 'reason', 'rule', 'matched') || '';
              return `<div class="list-row" style="padding:8px 12px">${checkbox({ checked: !mem.keepAds.has(p), attrs: `data-ad="${esc(p)}"`, label: '清理此文件' })}<div style="min-width:0"><div class="row-title mono small" title="${esc(p)}">${esc(p.split(/[\\/]/).pop())}</div><div class="row-meta"><span class="ellipsis" style="max-width:420px">${esc(p)}</span>${reason ? `<span>${esc(reason)}</span>` : ''}</div></div><span class="badge warn">将清理</span></div>`;
            }).join('')}</div>` : '<div class="muted small">没有命中广告清理规则的文件</div>'}

            <div class="section-label">${icon('film', 'sm')}可合并多集视频 · ${series.length}</div>
            ${series.length ? `<div class="list" style="border:1px solid var(--line);border-radius:var(--radius)">${series.map((g) => {
              const eps = asList(g, 'files', 'episodes', 'items');
              const count = Number(pick(g, 'episodeCount', 'count') || eps.length);
              return `<div class="list-row" style="padding:9px 12px"><div class="file-ico c-video">${icon('film')}</div><div style="min-width:0"><div class="row-title">${esc(pick(g, 'seriesName', 'name', 'title', 'dirPath') || '视频系列')}</div><div class="row-meta"><span>${count} 集</span>${pick(g, 'totalSizeBytes', 'totalBytes', 'bytes') ? `<span>${fmtBytes(pick(g, 'totalSizeBytes', 'totalBytes', 'bytes'))}</span>` : ''}${pick(g, 'codec', 'format') ? `<span class="mono">${esc(pick(g, 'codec', 'format'))}</span>` : ''}${pick(g, 'canConcat') === false ? '<span style="color:var(--warn)">编码不一致，建议兼容转码</span>' : ''}</div></div>${badge('可合成', 'accent')}</div>`;
            }).join('')}</div>` : '<div class="muted small">未发现可合并的多集视频</div>'}
          </div>
        </div>`;
    }

    /* ---------- 本机磁盘与腾空间仪表 ---------- */
    function renderSpace() {
      const s = mem.space || {};
      const disk = pick(s, 'disk', 'localDisk', 'hotFolderDisk') || s;
      const free = Number(pick(disk, 'freeBytes', 'free', 'available', 'availableBytes') ?? NaN);
      const total = Number(pick(disk, 'totalBytes', 'total', 'size') ?? NaN);
      const reclaimed = Number(pick(s, 'reclaimedBytesTotal', 'reclaimedBytes', 'reclaimed') || 0);
      const usedPct = Number.isFinite(free) && Number.isFinite(total) && total > 0 ? Math.max(0, Math.min(100, ((total - free) / total) * 100)) : null;
      const active = (state.tasks || []).filter(isTaskActive).length;
      el.querySelector('[data-space]').innerHTML = `<div class="stat-strip">
        <div class="stat"><div class="stat-k">${icon('drive', 'sm')}本机磁盘余量</div><div class="stat-v">${Number.isFinite(free) ? fmtBytes(free) : '—'}</div>
          ${usedPct !== null ? `<div class="liquid ${usedPct > 92 ? 'danger' : usedPct > 80 ? 'warn' : ''} mt-s" style="height:8px"><i style="--v:${usedPct}%"></i></div><div class="stat-foot" title="${esc(pick(disk, 'path', 'mount') || '')}">${esc(shortPath(pick(disk, 'path', 'mount', 'drive')))} · 共 ${fmtBytes(total)}</div>` : '<div class="stat-foot">启动引擎后实时显示</div>'}
        </div>
        <div class="stat"><div class="stat-k">${icon('broom', 'sm')}累计已腾出空间</div><div class="stat-v" style="color:${reclaimed ? 'var(--ok)' : 'inherit'}">${fmtBytes(reclaimed)}</div><div class="stat-foot">${mem.deleteLocal ? `循环腾空间已开启 · 静默 ${mem.stableSeconds}s` : '循环腾空间未开启'}</div></div>
        <div class="stat"><div class="stat-k">${icon('activity', 'sm')}进行中任务</div><div class="stat-v">${active}</div><div class="stat-foot">共 ${(state.tasks || []).length} 个任务</div></div>
        <div class="stat"><div class="stat-k">${icon('flame', 'sm')}热文件夹</div><div class="stat-v" style="font-size:18px;margin-top:8px">${mem.opts.hotFolder ? '<span class="badge ok live">接管中</span>' : '<span class="badge muted">未开启</span>'}</div><div class="stat-foot ellipsis mono">${esc(mem.hotPath || '—')}</div></div>
      </div>`;
    }

    async function loadSpace() {
      try { mem.space = await get('/ingest/space-stats'); } catch { /* 引擎未就绪 */ }
      renderSpace();
    }

    async function saveCyclePrefs() {
      try {
        await put('/preferences', { deleteLocalAfterUpload: mem.deleteLocal, localStableSeconds: mem.stableSeconds, autoCleanupEmptyDirs: mem.cleanupEmptyDirs });
      } catch (err) { toastError(err, '保存腾空间策略失败'); }
    }

    /* ---------- 任务队列 ---------- */
    function renderQueue() {
      const all = state.tasks || [];
      let list = all;
      if (mem.filter === 'active') list = all.filter(isTaskActive);
      if (mem.filter === 'failed') list = all.filter((t) => ['failed', 'error'].includes(String(t.status).toLowerCase()));
      el.querySelector('[data-queue-sub]').textContent = `进行中 ${all.filter(isTaskActive).length} · 共 ${all.length}`;
      queueEl.innerHTML = taskRows(list.slice(0, 80));
    }

    /* ---------- 动作 ---------- */
    function readPaths() {
      mem.paths = pathsEl.value;
      persist.set('heyang-pan.ingestPaths', mem.paths);
      return mem.paths.split(/\r?\n/).map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
    }

    async function doScan(btn) {
      const paths = readPaths();
      if (!paths.length) { toast('请先填写路径', '每行一个本地目录或文件路径', 'warn'); pathsEl.focus(); return; }
      ctx.pulse({ kind: 'scan', strength: 2 });
      await busy(btn, async () => {
        try {
          if (paths.length > 1) toast('已扫描第一个路径', '扫描预览按单个路径执行；启动流水线时会逐个路径建任务', 'info');
          mem.scan = await post('/ingest/scan-local', { path: paths[0] }, { timeout: 120000 });
          mem.keepAds.clear();
          renderScan();
        } catch (err) { toastError(err, '扫描失败'); }
      });
    }

    async function doStart(btn) {
      const paths = readPaths();
      if (!paths.length) { toast('请先填写路径', '', 'warn'); return; }
      mem.targets = readChecks(el, 'ingest-target');
      mem.cold = Boolean(el.querySelector('[data-cold]')?.checked);
      if (!mem.targets.length && !mem.cold) { toast('请选择上传目标', '至少勾选一个网盘或冷备', 'warn'); return; }
      const keep = [...mem.keepAds];
      ctx.pulse({ kind: 'ingest', strength: 4 });
      await busy(btn, async () => {
        try {
          const targetProviders = [...mem.targets.map(apiPanId), ...(mem.cold ? ['google_drive'] : [])];
          let created = 0;
          for (const p of paths) {
            await post('/ingest/upload', {
              path: p,
              targetProviders,
              cleanAds: mem.opts.cleanAds,
              keepFiles: keep,
              packZip: mem.opts.zip,
              mergeVideos: mem.opts.merge,
              mergeMode: mem.opts.mergeMode,
              deleteLocalAfterUpload: mem.deleteLocal,
              stableSeconds: mem.stableSeconds,
              cleanupEmptyDirs: mem.cleanupEmptyDirs,
              saveToLibrary: true,
            }, { timeout: 60000 });
            created++;
          }
          toast('加工流水线已启动', `${created} 个加工上传任务已进入队列${mem.deleteLocal ? ' · 校验通过后自动删源' : ''}`, 'ok');
          mem.filter = 'active';
          ctx.refreshTasks();
        } catch (err) { toastError(err, '启动失败'); }
      });
    }

    async function toggleHot(enabled) {
      mem.hotPath = el.querySelector('[name=hotPath]')?.value.trim() || '';
      if (enabled && !mem.hotPath) { toast('请填写热文件夹路径', '', 'warn'); return false; }
      try {
        const targetProviders = [...readChecks(el, 'ingest-target').map(apiPanId), ...(el.querySelector('[data-cold]')?.checked ? ['google_drive'] : [])];
        await post('/ingest/hotfolder/toggle', { enabled, dir: mem.hotPath, path: mem.hotPath, targetProviders, autoUpload: targetProviders.length > 0, deleteLocalAfterUpload: mem.deleteLocal, stableSeconds: mem.stableSeconds, cleanupEmptyDirs: mem.cleanupEmptyDirs });
        mem.opts.hotFolder = enabled;
        renderSpace();
        toast(enabled ? '热文件夹已接管' : '热文件夹已停止', mem.hotPath, 'ok');
        return true;
      } catch (err) { toastError(err, '热文件夹设置失败'); return false; }
    }

    /* ---------- 事件 ---------- */
    const off = delegate(el, {
      scan: (b) => doScan(b),
      start: (b) => doStart(b),
      'refresh-tasks': (b) => busy(b, () => ctx.refreshTasks()),
      'hot-apply': (b) => busy(b, () => toggleHot(true)),
      'task-op': (b) => taskOp(b, ctx),
    });

    el.addEventListener('change', async (e) => {
      const t = e.target;
      if (t.closest('[data-opts]') && t.type === 'checkbox' && t.name) {
        mem.opts[t.name] = t.checked;
        if (t.name === 'merge') el.querySelector('[data-merge-mode]').hidden = !t.checked;
        if (t.name === 'hotFolder') {
          el.querySelector('[data-hot-row]').hidden = !t.checked;
          if (!t.checked) await toggleHot(false);
          else if (mem.hotPath) { const ok = await toggleHot(true); if (!ok) { t.checked = false; mem.opts.hotFolder = false; } }
        }
      }
      if (t.matches('[data-ad]')) { t.checked ? mem.keepAds.delete(t.dataset.ad) : mem.keepAds.add(t.dataset.ad); }
    });

    el.querySelector('[data-merge-mode]').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mode]');
      if (!b) return;
      mem.opts.mergeMode = b.dataset.mode;
      el.querySelectorAll('[data-mode]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    });
    el.querySelector('[data-task-filter]').addEventListener('click', (e) => {
      const b = e.target.closest('[data-f]');
      if (!b) return;
      mem.filter = b.dataset.f;
      el.querySelectorAll('[data-f]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      renderQueue();
    });

    // 拖拽
    const drop = el.querySelector('[data-drop]');
    ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      const out = [];
      const text = e.dataTransfer.getData('text/plain');
      if (text) out.push(...text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      for (const f of e.dataTransfer.files || []) out.push(f.path || f.name);
      if (!out.length) return;
      const cur = pathsEl.value.trim();
      pathsEl.value = (cur ? `${cur}\n` : '') + out.join('\n');
      readPaths();
      if (out.some((p) => !/[\\/]/.test(p))) toast('仅读取到文件名', '当前浏览器无法获取完整路径，请补全为本机绝对路径后再扫描', 'warn', 5200);
    });

    // 热文件夹当前状态
    get('/preferences').then((p) => {
      const pp = (p && (p.preferences || p)) || {};
      if (pp.deleteLocalAfterUpload !== undefined) mem.deleteLocal = Boolean(pp.deleteLocalAfterUpload);
      if (pp.localStableSeconds) mem.stableSeconds = Number(pp.localStableSeconds);
      if (pp.autoCleanupEmptyDirs !== undefined) mem.cleanupEmptyDirs = Boolean(pp.autoCleanupEmptyDirs);
      const cyc = el.querySelector('[data-cycle] input[name=deleteLocalAfterUpload]');
      if (cyc) {
        cyc.checked = mem.deleteLocal;
        el.querySelector('[data-cycle-detail]').hidden = !mem.deleteLocal;
        el.querySelector('[data-cycle]').classList.toggle('on', mem.deleteLocal);
      }
      el.querySelectorAll('[data-sec]').forEach((x) => x.setAttribute('aria-pressed', String(Number(x.dataset.sec) === mem.stableSeconds)));
      const ced = el.querySelector('input[name=cleanupEmptyDirs]');
      if (ced) ced.checked = mem.cleanupEmptyDirs;
      const hf = pick(p, 'hotFolder', 'preferences.hotFolder');
      if (hf && typeof hf === 'object') {
        mem.opts.hotFolder = Boolean(hf.enabled);
        mem.hotPath = hf.dir || hf.path || mem.hotPath;
        const cb = el.querySelector('[data-opts] input[name=hotFolder]');
        if (cb) cb.checked = mem.opts.hotFolder;
        const row = el.querySelector('[data-hot-row]');
        if (row) row.hidden = !mem.opts.hotFolder;
        const hp = el.querySelector('[name=hotPath]');
        if (hp) hp.value = mem.hotPath;
      }
      renderSpace();
    }).catch(() => {});

    el.querySelector('[data-cycle]').addEventListener('change', async (e) => {
      const t = e.target;
      if (t.name === 'deleteLocalAfterUpload') {
        if (t.checked && !(await confirmDialog({ title: '开启循环腾空间', message: '开启后，文件在全部目标网盘上传并校验成功后将自动删除本地源文件。四道防误删保护会始终生效。确定开启吗？', okText: '确认开启', icon: 'alert' }))) { t.checked = false; return; }
        mem.deleteLocal = t.checked;
        el.querySelector('[data-cycle-detail]').hidden = !t.checked;
        el.querySelector('[data-cycle]').classList.toggle('on', t.checked);
        await saveCyclePrefs();
        toast(t.checked ? '循环腾空间已开启' : '循环腾空间已关闭', t.checked ? `静默等待 ${mem.stableSeconds}s · 全目标校验通过后删源` : '本地源文件将始终保留', t.checked ? 'warn' : 'ok');
        renderSpace();
      } else if (t.name === 'cleanupEmptyDirs') {
        mem.cleanupEmptyDirs = t.checked;
        saveCyclePrefs();
      }
    });
    el.querySelector('[data-stable]').addEventListener('click', (e) => {
      const b = e.target.closest('[data-sec]');
      if (!b) return;
      mem.stableSeconds = Number(b.dataset.sec);
      el.querySelectorAll('[data-sec]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      saveCyclePrefs();
      renderSpace();
    });

    const offTasks = ctx.bus.on('tasks', () => { renderQueue(); renderSpace(); });
    renderScan();
    renderQueue();
    renderSpace();
    loadSpace();
    const spaceTimer = setInterval(() => { if (document.visibilityState === 'visible') loadSpace(); }, 30000);

    return {
      unmount() { off(); offTasks(); clearInterval(spaceTimer); },
      refresh() { ctx.refreshTasks(); loadSpace(); },
      onEvent(type, d) {
        if (type === 'hotfolder.detected') ctx.refreshTasks();
        if (type === 'task.update' && d && (d.localDeleted || d.reclaimedBytes || (d.task && d.task.localDeleted))) loadSpace();
      },
    };
  },
};
