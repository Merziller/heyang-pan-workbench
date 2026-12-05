/**
 * 工作舱 02 · 本地全品类上传 & 加工流水线
 */
import { get, post, put, asList } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, panTag, empty, switchEl, readyTargetPicker, accountScheduleHtml, readChecks, meter, badge, confirmDialog, checkbox, copyText } from '../ui.js';
import { PANS, catInfo, CAT_COLORS, fmtBytes, fmtSpeed, fmtRel, pick, taskStatus, isTaskActive, apiPanId, panId, panInfo, CROSS_DISK_STAGES, resolveCrossDiskStage, formatStageText, getReadyTargetGroups, buildTargetAccountIds, transferModeInfo } from '../domain.js';
import { persist } from '../store.js';
import { getBrandKitSummary } from '../brand-kit.js';
import { openFsPicker } from '../fs-picker.js';

const mem = {
  paths: persist.get('heyang-pan.ingestPaths', ''),
  scan: null,
  scanPath: '',
  scanReceipt: null, // { kind: 'reclaimed' | 'missing', path, reclaimedBytes, message }
  opts: { cleanAds: true, attachBrandKit: null, zip: false, merge: false, mergeMode: 'copy', hotFolder: false },
  hotPath: '',
  targets: [],
  targetsTouched: false,
  targetAccountIds: {},
  cold: false,
  filter: 'active',
  keepAds: new Set(),
  deleteLocal: false,
  stableSeconds: 10,
  cleanupEmptyDirs: true,
  space: null,
};

function normLocalPath(p) {
  return String(p || '').trim().replace(/^"|"$/g, '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
}

function pathsMatchOrRelated(a, b) {
  const na = normLocalPath(a);
  const nb = normLocalPath(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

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

/** 统一归集跨盘 / 多盘本地上传任务的逐网盘实时状态明细（支持 waiting / uploading / succeeded / failed 四态！） */
function extractPerProviderOutcomes(t, result, targetProviders = [], currentProvider = '') {
  const map = new Map();
  const normState = (entry, pid) => {
    const rawSt = String(entry?.status || '').toLowerCase();
    if (['waiting', 'queued', 'pending'].includes(rawSt)) return 'waiting';
    if (['uploading', 'running', 'processing', 'transferring', 'active'].includes(rawSt)) return 'uploading';
    if (['failed', 'error', 'cancelled', 'canceled'].includes(rawSt)) return 'failed';
    if (['succeeded', 'success', 'completed', 'done', 'ok', 'saved_no_share'].includes(rawSt)) return 'succeeded';
    if (entry?.ok === false || entry?.success === false || entry?.error) return 'failed';
    if (entry?.ok === true || entry?.success === true || entry?.shareUrl || entry?.newShareUrl) return 'succeeded';
    if (currentProvider && pid === currentProvider) return 'uploading';
    return 'waiting';
  };
  const ingestEntry = (provKey, entry) => {
    if (!entry || typeof entry !== 'object') return;
    const pid = panId(entry.provider || entry.targetProvider || provKey || '');
    if (!pid) return;
    const state = normState(entry, pid);
    const ok = state === 'succeeded';
    const rawHttpUrl = String(pick(entry, 'shareUrl', 'newShareUrl', 'share.shareUrl', 'url') || '');
    const remotePath = String(pick(entry, 'remotePath', 'remote_path', 'upload.remote_path') || '');
    const shareUrl = rawHttpUrl || remotePath;
    const passcode = String(pick(entry, 'passcode', 'share.passcode') || '');
    const code = String(pick(entry, 'code', 'errorCode', 'shareCode') || '');
    const message = String(pick(entry, 'message', 'error', 'reason') || '');
    const hasPublicShare = Boolean(rawHttpUrl && /^https?:\/\//i.test(rawHttpUrl));
    const savedNoShare = Boolean(
      ok
      && pid !== 'google'
      && (
        String(entry?.status || '').toLowerCase() === 'saved_no_share'
        || entry?.savedNoShare === true
        || /REAL_NAME|NO_SHARE|saved_no_share|SHARE_EXT_FORBIDDEN|EXT_FORBIDDEN/i.test(code)
        || /待实名|未实名|已存盘|禁分享/.test(message)
        || (!hasPublicShare && Boolean(remotePath || entry?.uploaded || entry?.fileId || entry?.fid))
      )
    );
    const mode = String(pick(entry, 'mode', 'track') || (entry.bridged ? 'bridge' : ''));
    const transferMode = String(pick(entry, 'transferMode', 'bridgeMode') || '');
    const rawPeak = entry.localDiskPeakBytes ?? entry.diskPeakBytes;
    const localDiskPeakBytes = rawPeak !== undefined && rawPeak !== null && Number.isFinite(Number(rawPeak)) ? Number(rawPeak) : null;
    const progress = Number.isFinite(Number(entry.progress)) ? Math.max(0, Math.min(100, Math.round(Number(entry.progress)))) : null;
    const prev = map.get(pid);
    const priority = { failed: 4, succeeded: 3, uploading: 2, waiting: 1 };
    if (!prev || priority[state] > priority[prev.state] || (state === 'uploading' && progress !== null) || (state === 'succeeded' && !prev.shareUrl && shareUrl)) {
      map.set(pid, { provider: pid, state, ok, savedNoShare, remotePath, progress, mode, transferMode, localDiskPeakBytes, shareUrl, passcode, code, message });
    }
  };
  const collect = (raw) => {
    if (!raw) return;
    if (Array.isArray(raw)) {
      for (const item of raw) ingestEntry('', item);
    } else if (typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) ingestEntry(k, v);
      }
    }
  };
  collect(t?.perProvider);
  collect(t?.progressDetail?.perProvider);
  collect(result?.perProvider);
  collect(result?.targetResults);
  collect(result?.links);
  if (Array.isArray(result?.results)) {
    for (const item of result.results) {
      collect(item?.perProvider);
      collect(item?.targetResults);
      collect(item?.links);
      if (!item?.perProvider && !item?.targetResults && !item?.links && (item?.provider || item?.targetProvider)) {
        ingestEntry('', item);
      }
    }
  }
  // 把任务勾选的全部目标网盘补齐展示（避免运行中只画 1 个网盘导致用户误以为其他网盘没勾上）
  const activeTask = isTaskActive(t);
  for (const rawTp of targetProviders || []) {
    const pid = panId(rawTp);
    if (!pid || map.has(pid)) continue;
    const state = currentProvider && pid === currentProvider && activeTask ? 'uploading' : 'waiting';
    map.set(pid, { provider: pid, state, ok: false, mode: '', transferMode: '', localDiskPeakBytes: null, shareUrl: '', passcode: '', code: '', message: '' });
  }
  return [...map.values()];
}

export function normTask(t) {
  let p = Number(pick(t, 'progress', 'percent', 'pct') ?? 0) || 0;
  // 兼容 0~1 小数进度与 0~100 百分比
  if (p > 0 && p < 1) p *= 100;
  const kind = String(pick(t, 'kind', 'type', 'action') || '');
  const payload = (t && typeof t.payload === 'object' && t.payload) || {};
  const result = (t && typeof t.result === 'object' && t.result) || {};
  const rawTargets = pick(t, 'targetProviders', 'targets', 'payload.targetProviders', 'payload.targets');
  const targetProviders = Array.isArray(rawTargets) ? rawTargets.map(panId).filter(Boolean) : [];
  if ((payload.coldBackupGoogle || payload.coldBackup || t.coldBackupGoogle) && !targetProviders.includes('google')) {
    targetProviders.push('google');
  }
  const currentProvider = panId(pick(t, 'currentProvider', 'progressDetail.currentProvider') || '');
  const perProvider = extractPerProviderOutcomes(t, result, targetProviders, currentProvider);
  const hasProvOk = perProvider.some((x) => x.state === 'succeeded');
  const hasProvFail = perProvider.some((x) => x.state === 'failed');
  let effectiveStatus = String(t.status || 'queued');
  const rawStage = String(pick(t, 'stage', 'step') || '');
  const rawErr = String(pick(t, 'error', 'lastError') || '');
  const isInterrupted = rawStage.toLowerCase() === 'interrupted' || effectiveStatus.toLowerCase() === 'interrupted' || /服务重启.*中断/i.test(rawErr);
  if (isInterrupted) effectiveStatus = 'interrupted';
  const stLow = effectiveStatus.toLowerCase();
  // 防假成功门禁：多盘回执中存在失败网盘时，绝不允许显示为绿色「已完成」
  if (['done', 'completed', 'success', 'succeeded'].includes(stLow)) {
    if (hasProvFail && hasProvOk) effectiveStatus = 'partial';
    else if (hasProvFail && !hasProvOk) effectiveStatus = 'failed';
    else p = 100;
  }
  const finalStLow = effectiveStatus.toLowerCase();
  if (!isInterrupted && ['done', 'completed', 'success', 'succeeded', 'partial', 'partial_success', 'failed', 'error'].includes(finalStLow)) {
    if (p >= 95 || ['done', 'completed', 'success', 'succeeded', 'partial', 'partial_success'].includes(finalStLow)) {
      p = 100;
    }
  }
  const rawProtect = (result && typeof result.localDeleteProtection === 'object' && result.localDeleteProtection)
    || (t && typeof t.localDeleteProtection === 'object' && t.localDeleteProtection)
    || null;
  const localDeleted = Boolean(rawProtect ? rawProtect.deleted : pick(t, 'localDeleted', 'result.localDeleted'));
  const reclaimed = Number((rawProtect ? rawProtect.reclaimedBytes : pick(t, 'reclaimedBytes', 'result.reclaimedBytes')) || 0);
  const deleteBlocked = rawProtect
    ? (rawProtect.blocked ? (rawProtect.reason || rawProtect.code || '4 道防误删锁已自动拦截') : '')
    : (pick(t, 'deleteBlockedReason', 'result.deleteBlockedReason') || '');
  const localDeleteProtection = rawProtect
    ? {
        enabled: Boolean(rawProtect.enabled),
        deleted: Boolean(rawProtect.deleted),
        blocked: Boolean(rawProtect.blocked),
        code: String(rawProtect.code || ''),
        reason: String(rawProtect.reason || ''),
        reclaimedBytes: Number(rawProtect.reclaimedBytes || 0),
      }
    : (localDeleted || deleteBlocked
      ? {
          enabled: true,
          deleted: localDeleted,
          blocked: Boolean(deleteBlocked && !localDeleted),
          code: '',
          reason: String(deleteBlocked || ''),
          reclaimedBytes: reclaimed,
        }
      : null);
  const fromProvider = panId(pick(t, 'fromProvider', 'sourceProvider', 'payload.fromProvider', 'payload.items.0.provider', 'result.fromProvider') || '');
  const toProvider = panId(pick(t, 'toProvider', 'targetProvider', 'provider', 'target') || currentProvider || targetProviders[0] || '');
  const isCrossDisk = Boolean(
    /batch_relay|cross_disk|bridge/i.test(kind)
    || payload.crossDiskBridge
    || t.crossDiskBridge
    || (fromProvider && targetProviders.some((tp) => tp !== fromProvider))
    || (fromProvider && toProvider && fromProvider !== toProvider)
  );
  const rawMsg = String(pick(t, 'message', 'detail', 'result.message') || '');
  const stageText = formatStageText(rawStage, rawMsg);
  const linksCount = Number(pick(result, 'linksCount', 'succeeded') || (Array.isArray(result.links) ? result.links.length : 0) || 0);
  const currentFile = String(pick(t, 'currentFile', 'progressDetail.currentFile') || '');
  const fileIndex = Number(pick(t, 'fileIndex', 'progressDetail.fileIndex') || 0);
  const fileTotal = Number(pick(t, 'fileTotal', 'progressDetail.fileTotal') || 0);
  const nestedResults = Array.isArray(result?.results) ? result.results : [];
  const rawTm = String(
    pick(t, 'transferMode', 'result.transferMode', 'payload.transferMode')
    || nestedResults.find((x) => x && x.transferMode)?.transferMode
    || perProvider.find((x) => x.transferMode)?.transferMode
    || ''
  ).trim();
  const peakCandidates = [
    t?.localDiskPeakBytes,
    result?.localDiskPeakBytes,
    ...nestedResults.map((x) => x?.localDiskPeakBytes),
    ...perProvider.map((x) => x.localDiskPeakBytes),
  ].filter((v) => v !== undefined && v !== null && Number.isFinite(Number(v))).map(Number);
  const localDiskPeakBytes = peakCandidates.length ? Math.max(...peakCandidates) : null;
  return {
    id: String(t.id),
    title: String(pick(t, 'title', 'name', 'label', 'summary') || `任务 ${t.id}`),
    kind,
    status: effectiveStatus,
    isInterrupted,
    progress: Math.max(0, Math.min(100, p || 0)),
    speed: Number(pick(t, 'speed', 'speedBps', 'bytesPerSecond', 'bytesPerSec', 'rate') || 0),
    provider: toProvider || pick(t, 'provider', 'target', 'targets.0'),
    currentProvider,
    fromProvider,
    targetProviders,
    perProvider,
    hasProvFail,
    isCrossDisk,
    transferMode: rawTm,
    localDiskPeakBytes,
    currentFile,
    fileIndex,
    fileTotal,
    stageIndex: isCrossDisk ? resolveCrossDiskStage({ status: effectiveStatus, stage: rawStage, message: rawMsg, progress: p }) : -1,
    linksCount,
    message: rawMsg && rawMsg !== rawStage ? rawMsg : stageText,
    stageLabel: stageText,
    error: rawErr,
    localDeleted,
    reclaimed,
    deleteBlocked,
    localDeleteProtection,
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

const KIND_NAME = {
  search: '检索',
  relay: '双轨转存换链',
  batch_relay: '智能双轨跨盘同步',
  cross_disk_bridge: '跨盘流式桥接',
  cloud_batch_download: '云盘批量下载',
  cloud_batch_brand_kit: '批量附带品牌配套件',
  batch_attach_brand_kit: '批量附带品牌配套件',
  brand_kit_attach: '批量附带品牌配套件',
  local_ingest: '本地加工直传',
  upload: '上传',
  ingest: '加工上传',
  merge: '视频合成',
  zip: '打包',
  clean: '去广清理',
  check: '测活',
  backup: '冷备',
  heal: '补链',
  cleanup: '清理临时区',
  scan: '扫描',
};
const kindName = (k) => KIND_NAME[String(k).toLowerCase()] || k || '任务';

function crossDiskStepsHtml(t, statusKey) {
  const failed = statusKey === 'failed' || statusKey === 'error';
  const partial = statusKey === 'partial' || statusKey === 'partial_success';
  const doneAll = ['done', 'completed', 'success', 'succeeded'].includes(statusKey) && !t.hasProvFail;
  const idx = doneAll ? CROSS_DISK_STAGES.length : partial ? 2 : t.stageIndex;
  return `<div class="bridge-steps" aria-label="跨盘桥接阶段">${CROSS_DISK_STAGES.map((st, i) => {
    const stateCls = doneAll || i < idx ? 'done' : i === idx ? ((failed || partial) ? 'bad' : 'now') : '';
    return `<span class="bridge-step ${stateCls}"><i class="bs-dot"></i>${esc(st.label)}</span>`;
  }).join('<span class="bs-arrow" aria-hidden="true"></span>')}</div>`;
}

function providerOutcomesHtml(t) {
  if (!t.perProvider || !t.perProvider.length) return '';
  const stateLabel = {
    succeeded: '成功',
    uploading: '上传中',
    waiting: '等待中',
    failed: '失败',
  };
  const stateCls = {
    succeeded: 'ok',
    uploading: 'live',
    waiting: 'wait',
    failed: 'bad',
  };
  return `<div class="provider-outcomes" aria-label="逐网盘同步状态">${t.perProvider.map((o) => {
    const name = panInfo(o.provider).short;
    const st = o.state || (o.ok ? 'succeeded' : 'failed');
    const isSavedNoShare = Boolean(o.savedNoShare && st === 'succeeded');
    const isRealNameReason = /REAL_NAME|实名/i.test(`${o.code || ''} ${o.message || ''}`);
    const customSavedLabel = (() => {
      if (!isSavedNoShare) return '';
      if (isRealNameReason) return '已存盘（待实名建链）';
      const msg = String(o.message || '').trim();
      if (msg) return msg.startsWith('已存盘') ? msg : `已存盘（${msg}）`;
      return '已存盘（未生成分享链）';
    })();
    const lbl = isSavedNoShare ? customSavedLabel : (stateLabel[st] || (o.ok ? '成功' : '失败'));
    const cls = isSavedNoShare ? 'saved' : (stateCls[st] || (o.ok ? 'ok' : 'bad'));
    const reason = isSavedNoShare
      ? (o.message || (isRealNameReason
        ? `文件已成功存入 ${panInfo(o.provider).name}${o.remotePath ? `（${o.remotePath}）` : ''}，完成实名认证后可补建公开分享链`
        : `文件已成功存入 ${panInfo(o.provider).name}${o.remotePath ? `（${o.remotePath}）` : ''}，但生成公开分享链未成功`))
      : (o.message || o.code || (st === 'succeeded' ? '已同步' : st === 'uploading' ? '正在上传中' : st === 'waiting' ? '等待队列顺序上传' : '同步失败'));
    const copyVal = o.shareUrl && /^https?:\/\//i.test(o.shareUrl)
      ? (o.passcode ? `${o.shareUrl} 提取码：${o.passcode}` : o.shareUrl)
      : '';
    const tm = transferModeInfo(o.transferMode);
    const modeLabel = tm ? tm.short : (o.mode === 'bridge' ? '跨盘' : '');
    const shortLbl = lbl.length > 34 ? `${lbl.slice(0, 34)}…` : lbl;
    return `<span class="prov-outcome ${cls}" title="${esc(`${name}：${lbl}${reason && reason !== lbl ? ` - ${reason}` : ''}`)}">
      <i class="po-dot" aria-hidden="true"></i>
      <b>${esc(name)}：${esc(shortLbl)}${st === 'uploading' && o.progress > 0 && o.progress < 100 ? ` ${o.progress}%` : ''}</b>
      ${st === 'failed' ? `<span class="po-reason">${esc(reason.slice(0, 64))}${reason.length > 64 ? '…' : ''}</span>` : (st === 'succeeded' && !isSavedNoShare && modeLabel ? `<span class="po-mode">${esc(modeLabel)}</span>` : '')}
      ${st === 'succeeded' && copyVal ? `<button type="button" class="po-copy" data-act="copy-outcome" data-copy="${esc(copyVal)}" title="复制 ${esc(name)} 分享链" aria-label="复制 ${esc(name)} 分享链">${icon('copy', 'sm')}</button>` : ''}
    </span>`;
  }).join('')}</div>`;
}

function localProtectBarHtml(t, k) {
  const prot = t.localDeleteProtection;
  if (!prot) return '';
  const isFinished = ['done', 'completed', 'success', 'succeeded', 'partial', 'partial_success', 'failed', 'error', 'interrupted'].includes(k);
  if (!isFinished && !prot.blocked && !prot.deleted) return '';
  if (prot.blocked) {
    return `<div class="task-protect-bar is-blocked" title="${esc(prot.reason || '4 道防误删锁已自动拦截')}">${icon('shield', 'sm')}<span><b>循环腾空间安全保护已触发：</b>因部分网盘失败，4 道防误删锁已自动拦截，您的本地源文件完好未删</span></div>`;
  }
  if (prot.deleted) {
    const freed = fmtBytes(prot.reclaimedBytes || t.reclaimed || 0);
    return `<div class="task-protect-bar is-deleted" title="${esc(prot.reason || '已安全清理本地源文件')}">${icon('okCircle', 'sm')}<span><b>已全部校验通过并安全清理本地源，释放 ${esc(freed)} 空间</b></span></div>`;
  }
  return '';
}

export function taskRows(tasks, { compact = false } = {}) {
  if (!tasks.length) return empty({ ic: 'clock', title: '队列空闲', desc: '扫描本地目录并启动加工流水线，或在搜盘进货中一键双轨跨盘同步，任务会在这里实时滚动。' });
  return `<div class="list">${tasks.map((raw) => {
    const t = normTask(raw);
    const st = taskStatus(t.status);
    const active = isTaskActive(raw);
    const k = st.key;
    const isWarnOrBad = ['failed', 'error', 'partial', 'partial_success', 'interrupted'].includes(k) || t.isInterrupted;
    const tm = transferModeInfo(t.transferMode);
    const routeHtml = t.isCrossDisk && (t.fromProvider || t.targetProviders.length)
      ? `<span class="route-chain">${t.fromProvider ? panTag(t.fromProvider) : ''}${t.fromProvider && t.targetProviders.length ? icon('arrowRight', 'sm') : ''}${t.targetProviders.map((tp) => panTag(tp, { cold: tp === 'google' })).join('')}</span>`
      : t.targetProviders.length > 0
        ? `<span class="route-chain">${t.targetProviders.map((tp) => panTag(tp, { cold: tp === 'google' })).join('')}</span>`
        : (t.provider ? panTag(t.provider, { cold: t.provider === 'google' }) : '');
    const fileStepText = (t.fileTotal > 0 || t.currentFile)
      ? `${t.fileTotal > 0 ? `第 ${Math.max(1, t.fileIndex || 1)}/${t.fileTotal} 个文件` : ''}${t.currentFile ? `${t.fileTotal > 0 ? ' · ' : ''}${t.currentFile}` : ''}`
      : '';
    const protectBar = !compact ? localProtectBarHtml(t, k) : '';
    const failedProviders = t.perProvider.filter((o) => o.state === 'failed' || (!o.ok && o.state !== 'uploading' && o.state !== 'waiting'));
    const succeededProviders = t.perProvider.filter((o) => o.state === 'succeeded' || o.ok);
    const isFinished = !active && ['done', 'completed', 'success', 'succeeded', 'partial', 'partial_success', 'failed', 'error', 'cancelled', 'canceled'].includes(k);
    const canRetryFailed = Boolean(isFinished && !t.isInterrupted && failedProviders.length > 0 && succeededProviders.length > 0);
    const failedNames = failedProviders.map((o) => panInfo(o.provider).short).join('、');
    const succeededNames = succeededProviders.map((o) => panInfo(o.provider).short).join('/');
    const retryFailedLabel = (t.isCrossDisk || /relay|bridge/i.test(t.kind))
      ? `补同步失败 (${failedProviders.length})`
      : `补传失败 (${failedProviders.length})`;
    const retryFailedTip = `仅补跑 ${failedNames}，不重复保存已成功的 ${succeededNames}`;
    return `<div class="task ${t.isCrossDisk ? 'task-bridge' : ''} ${k === 'partial' || k === 'partial_success' || t.isInterrupted ? 'task-partial' : ''}" data-tid="${esc(t.id)}">
      <div class="file-ico">${icon(isWarnOrBad ? 'alert' : ['done', 'completed', 'success', 'succeeded'].includes(k) ? 'okCircle' : t.kind.includes('merge') ? 'film' : t.isCrossDisk || t.kind.includes('relay') ? 'route' : 'upload')}</div>
      <div class="task-main">
        <div class="row" style="gap:6px;flex-wrap:wrap">
          <span class="row-title" title="${esc(t.title)}">${esc(t.title)}</span>
          ${badge(st.text, st.cls)}
          ${t.isCrossDisk ? badge('双轨跨盘', 'accent plain') : (t.targetProviders.length > 1 ? badge(`多盘 ${t.targetProviders.length} 同步`, 'accent plain') : '')}
          ${tm ? badge(tm.label, `${tm.cls} plain`) : ''}
          ${t.isCrossDisk && t.localDiskPeakBytes !== null ? `<span class="badge plain muted mono" title="跨盘任务执行期间本机硬盘临时落盘峰值">落盘峰值 ${esc(fmtBytes(t.localDiskPeakBytes))}</span>` : ''}
        </div>
        <div class="row-meta">
          <span>${esc(kindName(t.kind))}</span>
          ${routeHtml}
          ${fileStepText ? `<span class="mono ellipsis" style="max-width:260px;color:var(--accent)" title="${esc(fileStepText)}">${esc(fileStepText)}</span>` : ''}
          ${t.speed ? `<span class="mono">${esc(fmtSpeed(t.speed))}</span>` : ''}
          ${t.message && !t.error && !t.isInterrupted ? `<span class="ellipsis" style="max-width:340px" title="${esc(t.message)}">${esc(t.message)}</span>` : ''}
          ${t.isInterrupted ? `<span style="color:var(--warn);font-weight:600">上次服务重启导致中断，点击右侧「重试」立即重新执行</span>` : (t.error ? `<span style="color:var(--danger)" class="ellipsis" title="${esc(t.error)}">${esc(t.error)}</span>` : '')}
          ${compact && (t.localDeleted || t.reclaimed) ? `<span class="badge ok">${icon('broom', 'sm')}已删源释放 ${esc(fmtBytes(t.reclaimed))}</span>` : ''}
          ${compact && t.deleteBlocked ? `<span class="badge warn" title="${esc(t.deleteBlocked)}">已拦截删源</span>` : ''}
          ${t.time ? `<span>${esc(fmtRel(t.time))}</span>` : ''}
        </div>
        ${protectBar}
        ${!compact && t.perProvider.length ? providerOutcomesHtml(t) : ''}
        ${!compact && t.isCrossDisk ? crossDiskStepsHtml(t, k) : ''}
        ${!compact && (active || t.progress > 0) ? `<div class="task-line">${meter(t.progress, k === 'paused' || k === 'partial' || k === 'partial_success' || t.isInterrupted ? 'warn' : k === 'failed' || k === 'error' ? 'danger' : ['done', 'completed', 'success'].includes(k) ? 'ok' : '')}<span class="task-pct">${t.progress.toFixed(0)}%</span></div>` : ''}
      </div>
      <div class="task-ops">
        ${['running', 'processing', 'uploading', 'transferring', 'queued', 'pending'].includes(k) ? `<button type="button" class="icon-btn sm" data-act="task-op" data-op="pause" data-tid="${esc(t.id)}" title="暂停" aria-label="暂停">${icon('pause', 'sm')}</button>` : ''}
        ${k === 'paused' ? `<button type="button" class="icon-btn sm" data-act="task-op" data-op="resume" data-tid="${esc(t.id)}" title="继续" aria-label="继续">${icon('play', 'sm')}</button>` : ''}
        ${canRetryFailed ? `<button type="button" class="btn xs primary" data-act="task-op" data-op="retry-failed" data-tid="${esc(t.id)}" title="${esc(retryFailedTip)}">${icon('retry', 'sm')}${esc(retryFailedLabel)}</button>` : ''}
        ${t.isInterrupted ? `<button type="button" class="btn xs warn" data-act="task-op" data-op="retry" data-tid="${esc(t.id)}" title="重新执行中断的任务">${icon('retry', 'sm')}重试</button>` : (['failed', 'error', 'partial', 'partial_success', 'cancelled', 'canceled'].includes(k) ? `<button type="button" class="icon-btn sm" data-act="task-op" data-op="retry" data-tid="${esc(t.id)}" title="${canRetryFailed ? '全部网盘重新执行' : '重试'}" aria-label="${canRetryFailed ? '全部网盘重新执行' : '重试'}">${icon('retry', 'sm')}</button>` : '')}
        ${active ? `<button type="button" class="icon-btn sm" data-act="task-op" data-op="cancel" data-tid="${esc(t.id)}" title="取消" aria-label="取消">${icon('close', 'sm')}</button>` : ''}
      </div>
    </div>`;
  }).join('')}</div>`;
}

export async function taskOp(b, ctx) {
  const { op, tid } = b.dataset;
  if (op === 'cancel' && !(await confirmDialog({ title: '取消任务', message: '确定取消该任务吗？已完成的部分不会回滚。', okText: '取消任务', danger: true }))) return;
  await busy(b, async () => {
    try {
      const res = await post(`/tasks/${encodeURIComponent(tid)}/${op}`, {});
      const titleMap = { pause: '已暂停', resume: '已继续', retry: '已重新排队', 'retry-failed': '已启动失败盘增量补跑', cancel: '已取消' };
      const detail = op === 'retry-failed' ? (pick(res, 'message') || '仅补跑失败网盘，不重复保存已成功的网盘') : '';
      toast(titleMap[op] || '已执行', detail, 'ok', op === 'retry-failed' ? 3200 : 1800);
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
          <button type="button" class="btn secondary" data-act="open-tasks-drawer" data-ingest-tasks-btn>${icon('activity', 'sm')}实时任务中心 <span class="mono" data-ingest-tasks-cnt>(${(state.tasks || []).filter(isTaskActive).length})</span></button>
          <button type="button" class="btn" data-act="refresh-space">${icon('drive', 'sm')}刷新余量</button>
        </div>
      </div>

      <div data-space></div>

      <div class="ingest-grid mt">
        <div class="ingest-col ingest-col-main">
          <div class="panel ingest-source-panel">
            <div class="panel-head"><h3>${icon('folderScan')}扫描源</h3><span class="panel-sub">每行一个本地目录或文件路径</span></div>
            <div class="panel-body stack" style="gap:11px">
              <div class="dropzone clickable ingest-dropzone" data-drop role="button" tabindex="0" title="点击浏览本机文件夹，或直接拖拽文件到此">
                <div class="ingest-drop-head">
                  ${icon('folder')}
                  <div class="ingest-drop-copy">
                    <b>点击选择本机文件夹 / 文件，或直接拖拽到这里</b>
                    <div class="muted tiny">免手动复制路径 · 自动填入本机完整真实绝对路径，支持多选叠加</div>
                  </div>
                </div>
                <div class="row" style="justify-content:center;gap:8px;flex-wrap:wrap">
                  <button type="button" class="btn sm secondary" data-act="pick-local-dirs">${icon('folder', 'sm')}选择本地文件夹</button>
                  <button type="button" class="btn sm" data-act="pick-local-files">${icon('doc', 'sm')}选择本地文件</button>
                </div>
              </div>
              <textarea class="textarea ingest-paths-ta" name="paths" rows="3" placeholder="D:\\课件资料\\Python 自动化&#10;E:\\素材库\\Vue3 实战系列" spellcheck="false">${esc(mem.paths)}</textarea>
              <div class="row between" style="gap:8px;flex-wrap:wrap">
                <div class="row small muted">${icon('info', 'sm')}支持课件 / PPT / 文档 / 软件工具包 / 多集视频 / 压缩包</div>
                <button class="btn primary" data-act="scan">${icon('folderScan', 'sm')}开始扫描</button>
              </div>
            </div>
          </div>

          <div data-scan></div>

          <div class="panel ingest-targets-panel">
            <div class="panel-head">
              <h3>${icon('route')}多网盘目标</h3>
              <span class="panel-sub" data-targets-sub>仅展示已就绪网盘</span>
              <div class="panel-actions"><button type="button" class="btn xs ghost" data-act="go-pool">${icon('plus', 'sm')}添加网盘</button></div>
            </div>
            <div class="panel-body stack" style="gap:11px" data-targets-box></div>
          </div>
        </div>

        <div class="ingest-col ingest-col-side">
          <div class="panel cycle-panel ${mem.deleteLocal ? 'on' : ''}" data-cycle>
            <div class="panel-head"><h3>${icon('retry')}循环腾空间</h3><span class="panel-sub">独立开关 · 默认关闭</span></div>
            <div class="panel-body stack" style="gap:10px">
              ${switchEl({ name: 'deleteLocalAfterUpload', title: '上传校验通过后自动删除本地源文件（循环腾空间）', desc: '边下载 → 检测完成 → 上传全目标网盘 → 校验成功即删本地源，释放磁盘空间', checked: mem.deleteLocal })}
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

          <div class="panel ingest-opts-panel">
            <div class="panel-head"><h3>${icon('sliders')}加工选项</h3><div class="panel-actions"><button type="button" class="btn xs ghost" data-act="go-brandkit">${icon('paperclip', 'sm')}配置品牌件</button></div></div>
            <div class="panel-body ingest-opts-list" data-opts>
              <div class="ingest-opt-item">
                ${switchEl({ name: 'cleanAds', title: '自动清理广告文件', desc: '剔除「更多资源.txt」「免责声明」「广告图」等规则命中文件', checked: mem.opts.cleanAds })}
              </div>
              <div class="ingest-opt-item">
                ${switchEl({ name: 'attachBrandKit', title: '附带品牌配套件（二维码 / 海报 / 说明卡）', desc: '清洗垃圾后自动混入已启用品牌件（默认跟随全局策略，单次可覆盖）', checked: mem.opts.attachBrandKit !== null ? mem.opts.attachBrandKit : getBrandKitSummary(state.brandKit).ingestDefault })}
              </div>
              <div class="ingest-opt-item">
                ${switchEl({ name: 'zip', title: '打包为 ZIP（默认关闭）', desc: '默认在网盘建同名目录并保留结构逐文件上传；仅需单压缩包时开启', checked: mem.opts.zip })}
              </div>
              <div class="ingest-opt-item">
                ${switchEl({ name: 'merge', title: '多集视频一键 FFmpeg 合成', desc: '自动识别分集顺序，合成为单个大视频（+faststart）', checked: mem.opts.merge })}
                <div class="seg mt-s" data-merge-mode style="align-self:flex-start" ${mem.opts.merge ? '' : 'hidden'}>
                  <button type="button" data-mode="copy" aria-pressed="${mem.opts.mergeMode === 'copy'}">快速无损直拼</button>
                  <button type="button" data-mode="transcode" aria-pressed="${mem.opts.mergeMode === 'transcode'}">兼容转码</button>
                </div>
              </div>
              <div class="ingest-opt-item">
                ${switchEl({ name: 'hotFolder', title: '热文件夹自动接管', desc: '按子文件夹名或剧名建专属目录归档，自动跳过未下完的临时半成品', checked: mem.opts.hotFolder })}
                <div class="stack mt-s" data-hot-row ${mem.opts.hotFolder ? '' : 'hidden'} style="gap:6px">
                  <div class="input-group">
                    <input class="input mono" name="hotPath" placeholder="热文件夹路径，例如 D:\\禾杨收件箱" value="${esc(mem.hotPath)}" />
                    <button type="button" class="btn sm" data-act="pick-hot-dir">${icon('folder', 'sm')}选择目录</button>
                    <button type="button" class="btn sm primary" data-act="hot-apply">${icon('flame', 'sm')}应用</button>
                  </div>
                  <div class="tiny muted">${icon('folderScan', 'sm')} 自动跳过 <code class="mono">.part/.crdownload/.aria2/.tmp</code> 未下完半成品。</div>
                </div>
              </div>
            </div>
          </div>

          <div class="panel ingest-hot-summary" data-hot-summary></div>
        </div>
      </div>`;

    const scanEl = el.querySelector('[data-scan]');
    const pathsEl = el.querySelector('textarea[name=paths]');
    const targetsBox = el.querySelector('[data-targets-box]');
    const targetsSub = el.querySelector('[data-targets-sub]');
    const hotSummaryEl = el.querySelector('[data-hot-summary]');

    function renderHotSummary() {
      if (!hotSummaryEl) return;
      const on = Boolean(mem.opts.hotFolder);
      const bk = getBrandKitSummary(state.brandKit);
      const { ready, effectiveCold } = syncReadyIngestTargets();
      const targetCnt = mem.targets.length + (effectiveCold ? 1 : 0);
      const hotDirText = mem.hotPath ? mem.hotPath : '尚未配置监听目录（例如浏览器下载收件箱）';
      hotSummaryEl.classList.toggle('is-active', on);
      hotSummaryEl.innerHTML = `
        <div class="panel-head">
          <h3>${icon('flame')}热文件夹自动接管摘要</h3>
          <span class="badge ${on ? 'ok live' : 'muted'}">${on ? '接管中' : '待命未开启'}</span>
        </div>
        <div class="panel-body stack" style="gap:10px">
          <div class="ingest-hot-dir-row">
            <span class="ingest-hot-dir-label tiny muted">监听目录</span>
            <span class="ingest-hot-dir-val mono ellipsis" title="${esc(hotDirText)}">${esc(hotDirText)}</span>
          </div>
          <div class="ingest-hot-meta-row">
            <span class="badge plain ${targetCnt ? 'accent' : 'muted'}">${icon('route', 'sm')}已选目标盘 ${targetCnt} / ${ready.totalReadyPans}</span>
            <span class="badge plain ${bk.enabledAssetsCount ? 'ok' : 'muted'}">${icon('paperclip', 'sm')}品牌配套件 ${bk.enabledAssetsCount ? `${bk.enabledAssetsCount} 件已启用` : '未启用'}</span>
          </div>
          <div class="row between" style="gap:8px;flex-wrap:wrap">
            <span class="tiny muted">${on ? '检测到新完整文件将按目录自动归档并分发' : '开启后可边下载边自动去广、打包并多盘分发'}</span>
            <div class="row" style="gap:6px">
              <button type="button" class="btn xs ${on ? 'ghost' : 'secondary'}" data-act="quick-hot-setup">${icon('folder', 'sm')}${on ? '更换监听目录' : '选择目录并开启'}</button>
              <button type="button" class="btn xs ghost" data-act="go-brandkit">${icon('paperclip', 'sm')}品牌件</button>
            </div>
          </div>
        </div>`;
    }

    function syncReadyIngestTargets() {
      const ready = getReadyTargetGroups(state.poolOverview);
      const validIds = new Set(ready.relayGroups.map((g) => g.id));
      mem.targets = mem.targets.filter((id) => validIds.has(id));
      if (!mem.targetsTouched && !mem.targets.length && ready.relayGroups.length) {
        mem.targets = ready.relayGroups.slice(0, 2).map((g) => g.id);
      }
      const effectiveCold = Boolean(ready.googleGroup && mem.cold);
      return { ready, effectiveCold };
    }

    function renderTargets() {
      if (!targetsBox) return;
      const { ready, effectiveCold } = syncReadyIngestTargets();
      if (targetsSub) {
        targetsSub.textContent = ready.totalReadyPans ? `${ready.totalReadyPans} 个网盘已就绪` : '尚无就绪网盘';
      }
      const selectedAllIds = [...mem.targets, ...(effectiveCold ? ['google'] : [])];
      const canStart = selectedAllIds.length > 0;
      targetsBox.innerHTML = `
        ${readyTargetPicker(ready.relayGroups, { name: 'ingest-target', checked: mem.targets, emptyActionAct: 'go-pool' })}
        ${ready.googleGroup ? `
          <label class="target target-ready" style="--pan-c:${ready.googleGroup.pan.color}" title="同时冷备到 Google Drive 大空间">
            <input type="checkbox" data-cold ${mem.cold ? 'checked' : ''}/><span class="pan-dot">${icon('snow', 'sm')}</span>
            <span class="target-meta"><span class="target-name">同时冷备到 Google Drive 大空间</span><span class="target-sub mono">${esc(ready.googleGroup.subText)}</span></span>
            ${icon('check', 'tick')}
          </label>` : ''}
        <div data-ingest-schedule>${accountScheduleHtml(ready.allGroups, selectedAllIds, mem.targetAccountIds, { attrName: 'data-ingest-acc' })}</div>
        ${ready.unconfiguredCount > 0 && ready.totalReadyPans > 0 ? `<div class="tiny muted">+ 还有 ${ready.unconfiguredCount} 个网盘未接入，可点击右上角「添加网盘」前往号池扫码添加</div>` : ''}
        <button class="btn primary lg" data-act="start" ${canStart ? '' : 'disabled'}>${icon('rocket', 'sm')}启动加工流水线并上传</button>`;
      renderHotSummary();
    }

    /* ---------- 扫描结果 ---------- */
    function renderScan() {
      const s = mem.scan;
      if (!s) {
        const rec = mem.scanReceipt;
        if (rec && rec.kind === 'reclaimed') {
          scanEl.innerHTML = `
            <div class="panel scan-receipt-panel is-reclaimed" data-scan-receipt="reclaimed">
              <div class="panel-body">
                <div class="row between" style="gap:12px;flex-wrap:wrap">
                  <div class="row" style="gap:10px;min-width:0;flex:1">
                    <div class="file-ico" style="color:var(--ok);background:var(--ok-soft)">${icon('okCircle')}</div>
                    <div style="min-width:0;flex:1">
                      <div class="row-title" style="color:var(--ok)">原目录已上传全部网盘并安全清理，释放 ${esc(fmtBytes(rec.reclaimedBytes || 0))} 空间</div>
                      <div class="row-meta mt-s"><span class="mono ellipsis" style="max-width:440px" title="${esc(rec.path)}">${esc(rec.path || '')}</span><span>循环腾空间校验通过 · 过期扫描缓存已同步清空</span></div>
                    </div>
                  </div>
                  <div class="row" style="gap:6px">
                    <button type="button" class="btn sm secondary" data-act="pick-local-dirs">${icon('folder', 'sm')}选择新目录</button>
                    <button type="button" class="btn sm ghost" data-act="open-tasks-drawer">${icon('activity', 'sm')}查看任务回执</button>
                  </div>
                </div>
              </div>
            </div>`;
          return;
        }
        if (rec && rec.kind === 'missing') {
          scanEl.innerHTML = `
            <div class="panel scan-receipt-panel is-missing" data-scan-receipt="missing">
              <div class="panel-body">
                ${empty({
                  ic: 'folder',
                  title: '目标目录不存在或已通过循环腾空间清理',
                  desc: `${rec.path ? `路径：${rec.path} · ` : ''}${rec.message || '请重新选择本地文件夹或文件后再开始扫描。'}`,
                  action: `<button type="button" class="btn sm secondary" data-act="pick-local-dirs">${icon('folder', 'sm')}重新选择本地文件夹</button>`,
                })}
              </div>
            </div>`;
          return;
        }
        const activeCnt = (state.tasks || []).filter(isTaskActive).length;
        const totalCnt = (state.tasks || []).length;
        scanEl.innerHTML = `
          <div class="panel ingest-standby-panel" data-scan-standby>
            <div class="panel-head">
              <h3>${icon('layers')}流水线待命预览台</h3>
              <span class="panel-sub">选择本地目录并扫描后，将在此展示文件分布、广告清理清单与视频合成建议</span>
            </div>
            <div class="panel-body stack" style="gap:10px">
              <div class="ingest-flow-steps" aria-label="本地加工上传 4 步流水线">
                <div class="ingest-flow-step"><span class="ifs-no mono">01</span><span class="ifs-ico">${icon('folderScan', 'sm')}</span><span class="ifs-txt"><b>扫描识别</b><small>按品类统计</small></span></div>
                <span class="ifs-arrow" aria-hidden="true">${icon('arrowRight', 'sm')}</span>
                <div class="ingest-flow-step"><span class="ifs-no mono">02</span><span class="ifs-ico">${icon('scissors', 'sm')}</span><span class="ifs-txt"><b>去广/品牌件</b><small>自动净化混入</small></span></div>
                <span class="ifs-arrow" aria-hidden="true">${icon('arrowRight', 'sm')}</span>
                <div class="ingest-flow-step"><span class="ifs-no mono">03</span><span class="ifs-ico">${icon('package', 'sm')}</span><span class="ifs-txt"><b>打包/合成</b><small>ZIP 或 FFmpeg</small></span></div>
                <span class="ifs-arrow" aria-hidden="true">${icon('arrowRight', 'sm')}</span>
                <div class="ingest-flow-step"><span class="ifs-no mono">04</span><span class="ifs-ico">${icon('route', 'sm')}</span><span class="ifs-txt"><b>多盘直传</b><small>入库生成分享链</small></span></div>
              </div>
              <div class="ingest-standby-foot">
                <span class="small muted">${icon('activity', 'sm')}当前队列：<b class="mono" data-standby-active>${activeCnt}</b> 个运行中 · 共 <b class="mono" data-standby-total>${totalCnt}</b> 个任务</span>
                <button type="button" class="btn xs secondary" data-act="open-tasks-drawer">${icon('activity', 'sm')}打开实时任务中心</button>
              </div>
            </div>
          </div>`;
        return;
      }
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

            <div class="row between mt">
              <div class="section-label" style="flex:1;margin:0">${icon('scissors', 'sm')}待清理广告文件 · ${ads.length}</div>
              ${ads.length ? `<button type="button" class="btn xs warn" data-act="clean-ads-now">${icon('broom', 'sm')}立即隔离清洗所选广告</button>` : ''}
            </div>
            ${ads.length ? `<div class="list mt-s" style="max-height:220px;overflow:auto;border:1px solid var(--line);border-radius:var(--radius)">${ads.map((a) => {
              const p = typeof a === 'string' ? a : pick(a, 'path', 'file', 'name') || '';
              const reason = typeof a === 'string' ? '' : pick(a, 'reason', 'rule', 'matched') || '';
              return `<div class="list-row" style="padding:8px 12px">${checkbox({ checked: !mem.keepAds.has(p), attrs: `data-ad="${esc(p)}"`, label: '清理此文件' })}<div style="min-width:0"><div class="row-title mono small" title="${esc(p)}">${esc(p.split(/[\\/]/).pop())}</div><div class="row-meta"><span class="ellipsis" style="max-width:420px">${esc(p)}</span>${reason ? `<span>${esc(reason)}</span>` : ''}</div></div><span class="badge warn">将清理</span></div>`;
            }).join('')}</div>` : '<div class="muted small mt-s">没有命中广告清理规则的文件</div>'}

            <div class="section-label">${icon('film', 'sm')}可合并多集视频 · ${series.length}</div>
            ${series.length ? `<div class="list" style="border:1px solid var(--line);border-radius:var(--radius)">${series.map((g, gIdx) => {
              const eps = asList(g, 'files', 'episodes', 'items');
              const count = Number(pick(g, 'episodeCount', 'count') || eps.length);
              return `<div class="list-row" style="padding:9px 12px"><div class="file-ico c-video">${icon('film')}</div><div style="min-width:0"><div class="row-title">${esc(pick(g, 'seriesName', 'name', 'title', 'dirPath') || '视频系列')}</div><div class="row-meta"><span>${count} 集</span>${pick(g, 'totalSizeBytes', 'totalBytes', 'bytes') ? `<span>${fmtBytes(pick(g, 'totalSizeBytes', 'totalBytes', 'bytes'))}</span>` : ''}${pick(g, 'codec', 'format') ? `<span class="mono">${esc(pick(g, 'codec', 'format'))}</span>` : ''}${pick(g, 'canConcat') === false ? '<span style="color:var(--warn)">编码不一致，建议兼容转码</span>' : ''}</div></div><div class="row-side">${badge('可合成', 'accent')}<button type="button" class="btn xs secondary" data-act="merge-series" data-sidx="${gIdx}">${icon('merge', 'sm')}立即合成</button></div></div>`;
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
      const totalTasks = (state.tasks || []).length;
      const topCnt = el.querySelector('[data-ingest-tasks-cnt]');
      if (topCnt) topCnt.textContent = `(${active || totalTasks})`;
      const sbAct = el.querySelector('[data-standby-active]');
      if (sbAct) sbAct.textContent = String(active);
      const sbTot = el.querySelector('[data-standby-total]');
      if (sbTot) sbTot.textContent = String(totalTasks);
      renderHotSummary();
      el.querySelector('[data-space]').innerHTML = `<div class="stat-strip">
        <div class="stat"><div class="stat-k">${icon('drive', 'sm')}本机磁盘余量</div><div class="stat-v">${Number.isFinite(free) ? fmtBytes(free) : '—'}</div>
          ${usedPct !== null ? `<div class="liquid ${usedPct > 92 ? 'danger' : usedPct > 80 ? 'warn' : ''} mt-s" style="height:8px"><i style="--v:${usedPct}%"></i></div><div class="stat-foot" title="${esc(pick(disk, 'path', 'mount') || '')}">${esc(shortPath(pick(disk, 'path', 'mount', 'drive')))} · 共 ${fmtBytes(total)}</div>` : '<div class="stat-foot">启动引擎后实时显示</div>'}
        </div>
        <div class="stat"><div class="stat-k">${icon('broom', 'sm')}累计已腾出空间</div><div class="stat-v" style="color:${reclaimed ? 'var(--ok)' : 'inherit'}">${fmtBytes(reclaimed)}</div><div class="stat-foot">${mem.deleteLocal ? `循环腾空间已开启 · 静默 ${mem.stableSeconds}s` : '循环腾空间未开启'}</div></div>
        <div class="stat stat-clickable" data-act="open-tasks-drawer" role="button" tabindex="0" title="点击打开全局「实时任务中心」抽屉"><div class="stat-k">${icon('activity', 'sm')}进行中任务</div><div class="stat-v" style="color:${active ? 'var(--accent)' : 'inherit'}">${active}</div><div class="stat-foot">点击打开实时任务中心 · 共 ${totalTasks} 个任务</div></div>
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

    function syncClearedScanIfNeeded(taskObj) {
      if (!taskObj || typeof taskObj !== 'object') return;
      const result = (taskObj.result && typeof taskObj.result === 'object') ? taskObj.result : {};
      const prot = (result.localDeleteProtection && typeof result.localDeleteProtection === 'object') ? result.localDeleteProtection : null;
      const deleted = Boolean(taskObj.localDeleted || result.localDeleted || (prot && prot.deleted));
      if (!deleted) return;
      const deletedPath = String(
        pick(taskObj, 'payload.path', 'payload.dirPath', 'payload.localPath', 'result.cleanup.targetPath', 'result.localPath', 'path') || ''
      ).trim();
      const curPaths = readPaths();
      const hit = Boolean(
        deletedPath && (
          (mem.scanPath && pathsMatchOrRelated(deletedPath, mem.scanPath))
          || (mem.scan && pathsMatchOrRelated(deletedPath, pick(mem.scan, 'targetPath', 'path')))
          || curPaths.some((p) => pathsMatchOrRelated(deletedPath, p))
        )
      );
      if (hit || (!deletedPath && mem.scan)) {
        const freed = Number((prot && prot.reclaimedBytes) || taskObj.reclaimedBytes || result.reclaimedBytes || 0);
        mem.scan = null;
        mem.scanPath = '';
        mem.keepAds.clear();
        mem.scanReceipt = { kind: 'reclaimed', path: deletedPath || curPaths[0] || '', reclaimedBytes: freed };
        renderScan();
      }
      loadSpace();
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
          mem.scanPath = paths[0];
          mem.scanReceipt = null;
          mem.keepAds.clear();
          renderScan();
        } catch (err) {
          const code = String(err?.payload?.code || err?.code || '');
          const msg = String(err?.message || '');
          if (/FILE_NOT_FOUND|ENOENT|NOT_FOUND/i.test(code) || /不存在|ENOENT|no such file/i.test(msg)) {
            mem.scan = null;
            mem.scanPath = '';
            mem.keepAds.clear();
            mem.scanReceipt = { kind: 'missing', path: paths[0], message: msg };
            renderScan();
          }
          toastError(err, '扫描失败');
        }
      });
    }

    async function doStart(btn) {
      const paths = readPaths();
      if (!paths.length) { toast('请先填写路径', '', 'warn'); return; }
      const { ready } = syncReadyIngestTargets();
      mem.targets = readChecks(el, 'ingest-target');
      const effectiveCold = Boolean(ready.googleGroup && el.querySelector('[data-cold]')?.checked);
      if (!mem.targets.length && !effectiveCold) { toast('请选择已就绪的上传目标', '至少勾选一个就绪网盘或前往号池添加账号', 'warn'); return; }
      const keep = [...mem.keepAds];
      ctx.pulse({ kind: 'ingest', strength: 4 });
      await busy(btn, async () => {
        try {
          const targetProviders = [...mem.targets.map(apiPanId), ...(effectiveCold ? ['google_drive'] : [])];
          const selectedAllIds = [...mem.targets, ...(effectiveCold ? ['google'] : [])];
          const targetAccountIds = buildTargetAccountIds(selectedAllIds, mem.targetAccountIds, ready.allGroups);
          const attachBk = mem.opts.attachBrandKit !== null ? Boolean(mem.opts.attachBrandKit) : getBrandKitSummary(state.brandKit).ingestDefault;
          let created = 0;
          let lastTaskId = '';
          for (const p of paths) {
            const reqBody = {
              path: p,
              targetProviders,
              cleanAds: mem.opts.cleanAds,
              attachBrandKit: attachBk,
              keepFiles: keep,
              packZip: mem.opts.zip,
              mergeVideos: mem.opts.merge,
              mergeMode: mem.opts.mergeMode,
              deleteLocalAfterUpload: mem.deleteLocal,
              stableSeconds: mem.stableSeconds,
              cleanupEmptyDirs: mem.cleanupEmptyDirs,
              saveToLibrary: true,
            };
            if (targetAccountIds && Object.keys(targetAccountIds).length) reqBody.targetAccountIds = targetAccountIds;
            const r = await post('/ingest/upload', reqBody, { timeout: 60000 });
            if (r?.task?.id || r?.taskId || r?.id) lastTaskId = String(r?.task?.id || r?.taskId || r?.id);
            created++;
          }
          toast('加工流水线已启动', `${created} 个加工上传任务已进入队列${mem.deleteLocal ? ' · 校验通过后自动删源' : ''}`, 'ok', 5200, {
            action: { label: '查看实时进度', onClick: () => ctx.openTasksDrawer && ctx.openTasksDrawer({ filter: 'active', highlightTaskId: lastTaskId }) },
          });
          await ctx.refreshTasks();
          ctx.openTasksDrawer && ctx.openTasksDrawer({ filter: 'active', highlightTaskId: lastTaskId });
        } catch (err) { toastError(err, '启动失败'); }
      });
    }

    async function doCleanAdsNow(btn) {
      const s = mem.scan;
      if (!s) return;
      const ads = asList(s, 'adCandidates', 'adFiles', 'junkFiles', 'cleanupCandidates');
      const toClean = ads.map((a) => (typeof a === 'string' ? a : pick(a, 'path', 'file', 'name') || '')).filter((p) => p && !mem.keepAds.has(p));
      if (!toClean.length) { toast('未勾选待清理广告文件', '请至少保留一个勾选的广告文件', 'warn'); return; }
      const targetPath = readPaths()[0] || pick(s, 'targetPath', 'path') || '';
      ctx.pulse({ kind: 'clean', stage: 3, strength: 2 });
      await busy(btn, async () => {
        try {
          const r = await post('/ingest/clean-ads', { path: targetPath, files: toClean, mode: 'quarantine' }, { timeout: 60000 });
          const count = Number(pick(r, 'movedCount', 'cleanedCount', 'deletedCount', 'count') ?? toClean.length);
          toast('广告文件已隔离清洗', `已安全移入 .heyang_trash（共 ${count} 个）`, 'ok');
          if (targetPath) {
            mem.scan = await post('/ingest/scan-local', { path: targetPath }, { timeout: 120000 });
            mem.keepAds.clear();
            renderScan();
          }
        } catch (err) { toastError(err, '广告清洗失败'); }
      });
    }

    async function doMergeSeries(btn) {
      const s = mem.scan;
      const idx = Number(btn.dataset.sidx);
      const series = asList(s, 'videoSeriesGroups', 'videoSeries', 'series', 'mergeGroups');
      const g = series[idx];
      if (!g) return;
      const eps = asList(g, 'files', 'episodes', 'items').map((f) => (typeof f === 'string' ? f : pick(f, 'path', 'file'))).filter(Boolean);
      if (eps.length < 2) { toast('分集不足', '至少需要 2 个视频文件才能合并', 'warn'); return; }
      ctx.pulse({ kind: 'merge', stage: 3, strength: 3 });
      await busy(btn, async () => {
        try {
          const r = await post('/ingest/merge-video', { files: eps, mode: mem.opts.mergeMode || 'copy' }, { timeout: 600000 });
          toast('FFmpeg 多集视频合成完成', pick(r, 'outputPath', 'message') || `${eps.length} 集已合成为单文件`, 'ok', 4200);
          loadSpace();
        } catch (err) { toastError(err, '视频合成失败'); }
      });
    }

    async function toggleHot(enabled) {
      mem.hotPath = el.querySelector('[name=hotPath]')?.value.trim() || '';
      if (enabled && !mem.hotPath) { toast('请填写热文件夹路径', '', 'warn'); return false; }
      try {
        const { ready } = syncReadyIngestTargets();
        const checkedPans = readChecks(el, 'ingest-target');
        const effectiveCold = Boolean(ready.googleGroup && el.querySelector('[data-cold]')?.checked);
        const targetProviders = [...checkedPans.map(apiPanId), ...(effectiveCold ? ['google_drive'] : [])];
        const targetAccountIds = buildTargetAccountIds([...checkedPans, ...(effectiveCold ? ['google'] : [])], mem.targetAccountIds, ready.allGroups);
        const attachBk = mem.opts.attachBrandKit !== null ? Boolean(mem.opts.attachBrandKit) : getBrandKitSummary(state.brandKit).ingestDefault;
        const body = { enabled, dir: mem.hotPath, path: mem.hotPath, targetProviders, attachBrandKit: attachBk, autoUpload: targetProviders.length > 0, deleteLocalAfterUpload: mem.deleteLocal, stableSeconds: mem.stableSeconds, cleanupEmptyDirs: mem.cleanupEmptyDirs };
        if (targetAccountIds && Object.keys(targetAccountIds).length) body.targetAccountIds = targetAccountIds;
        await post('/ingest/hotfolder/toggle', body);
        mem.opts.hotFolder = enabled;
        renderSpace();
        toast(enabled ? '热文件夹已接管' : '热文件夹已停止', mem.hotPath, 'ok');
        return true;
      } catch (err) { toastError(err, '热文件夹设置失败'); return false; }
    }

    function appendLocalPaths(pickedList) {
      const existing = readPaths();
      const set = new Set(existing);
      let added = 0;
      for (const p of pickedList || []) {
        const clean = String(p || '').trim();
        if (clean && !set.has(clean)) { set.add(clean); existing.push(clean); added++; }
      }
      pathsEl.value = existing.join('\n');
      readPaths();
      toast('已添加本机路径', `新增 ${added || (pickedList?.length || 0)} 项，可立即点击「开始扫描」`, 'ok', 2800);
    }

    /* ---------- 事件 ---------- */
    const off = delegate(el, {
      scan: (b) => doScan(b),
      start: (b) => doStart(b),
      'pick-local-dirs': () => openFsPicker({
        mode: 'dirs',
        multiple: true,
        title: '选择待扫描加工的本地文件夹',
        onConfirm: appendLocalPaths,
      }),
      'pick-local-files': () => openFsPicker({
        mode: 'files',
        multiple: true,
        title: '选择待扫描加工的本地文件',
        onConfirm: appendLocalPaths,
      }),
      'pick-hot-dir': () => openFsPicker({
        mode: 'dirs',
        multiple: false,
        initialPath: el.querySelector('[name=hotPath]')?.value.trim() || mem.hotPath || '',
        title: '选择热文件夹监听目录',
        onConfirm: (list) => {
          if (!list.length) return;
          mem.hotPath = list[0];
          const hp = el.querySelector('[name=hotPath]');
          if (hp) hp.value = list[0];
          renderHotSummary();
          toast('已选择热文件夹目录', list[0], 'ok', 2200);
        },
      }),
      'quick-hot-setup': () => openFsPicker({
        mode: 'dirs',
        multiple: false,
        initialPath: el.querySelector('[name=hotPath]')?.value.trim() || mem.hotPath || '',
        title: '选择热文件夹监听目录并开启自动接管',
        onConfirm: async (list) => {
          if (!list.length) return;
          mem.hotPath = list[0];
          const hp = el.querySelector('[name=hotPath]');
          if (hp) hp.value = list[0];
          const cb = el.querySelector('[data-opts] input[name=hotFolder]');
          const row = el.querySelector('[data-hot-row]');
          if (row) row.hidden = false;
          const ok = await toggleHot(true);
          if (cb) cb.checked = Boolean(ok);
          renderHotSummary();
        },
      }),
      'clean-ads-now': (b) => doCleanAdsNow(b),
      'merge-series': (b) => doMergeSeries(b),
      'open-tasks-drawer': () => ctx.openTasksDrawer && ctx.openTasksDrawer(),
      'refresh-space': (b) => busy(b, async () => { await loadSpace(); toast('磁盘余量已刷新', '', 'ok', 1600); }),
      'hot-apply': (b) => busy(b, () => toggleHot(true)),
      'go-pool': () => ctx.navigate('pool', { section: 'pool-accounts-section' }),
      'go-brandkit': () => ctx.navigate('settings', { drawer: 'brandkit', toastTitle: '已打开品牌配套件设置' }),
      'copy-outcome': async (b) => {
        const val = b.dataset.copy || '';
        if (!val) return;
        const ok = await copyText(val);
        toast(ok ? '网盘分享链已复制' : '复制失败', '', ok ? 'ok' : 'warn', 1800);
      },
      'task-op': (b) => taskOp(b, ctx),
    });

    el.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-act="open-tasks-drawer"]')) {
        e.preventDefault();
        ctx.openTasksDrawer && ctx.openTasksDrawer();
      }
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
          else {
            const hp = el.querySelector('[name=hotPath]');
            if (hp) hp.focus();
            toast('请输入热文件夹路径', '填写本地目录后点击「应用」即可开启接管', 'info', 2600);
          }
        }
      }
      if (t.matches('[data-ad]')) { t.checked ? mem.keepAds.delete(t.dataset.ad) : mem.keepAds.add(t.dataset.ad); }
      if (t.name === 'ingest-target') {
        mem.targets = readChecks(el, 'ingest-target');
        mem.targetsTouched = true;
        renderTargets();
      } else if (t.matches('[data-cold]')) {
        mem.cold = t.checked;
        renderTargets();
      } else if (t.matches('[data-ingest-acc]')) {
        mem.targetAccountIds[t.dataset.ingestAcc] = t.value;
      }
    });

    el.querySelector('[data-merge-mode]').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mode]');
      if (!b) return;
      mem.opts.mergeMode = b.dataset.mode;
      el.querySelectorAll('[data-mode]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    });

    // 拖拽 + 整块虚线框点击唤起可视化目录选择器
    const drop = el.querySelector('[data-drop]');
    drop.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      openFsPicker({ mode: 'dirs', multiple: true, title: '选择待扫描加工的本地文件夹', onConfirm: appendLocalPaths });
    });
    drop.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target === drop) {
        e.preventDefault();
        openFsPicker({ mode: 'dirs', multiple: true, title: '选择待扫描加工的本地文件夹', onConfirm: appendLocalPaths });
      }
    });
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

    const offTasks = ctx.bus.on('tasks', (list) => {
      renderSpace();
      if (Array.isArray(list) && mem.scan) {
        const hitDeleted = list.find((t) => {
          const r = t?.result || {};
          return Boolean(t?.localDeleted || r.localDeleted || r.localDeleteProtection?.deleted);
        });
        if (hitDeleted) syncClearedScanIfNeeded(hitDeleted);
      }
    });
    const offTaskUpdate = ctx.bus.on('task:update', (t) => {
      renderSpace();
      syncClearedScanIfNeeded(t);
    });
    const offPool = ctx.bus.on('pool', renderTargets);
    const offBk = ctx.bus.on('brandkit', (bk) => {
      if (mem.opts.attachBrandKit === null) {
        const cb = el.querySelector('[data-opts] input[name=attachBrandKit]');
        if (cb) cb.checked = getBrandKitSummary(bk).ingestDefault;
      }
      renderHotSummary();
    });
    renderTargets();
    renderScan();
    renderSpace();
    renderHotSummary();
    loadSpace();
    const spaceTimer = setInterval(() => { if (document.visibilityState === 'visible') loadSpace(); }, 30000);

    return {
      unmount() { off(); offTasks(); offTaskUpdate(); offPool(); offBk(); clearInterval(spaceTimer); },
      refresh() { ctx.refreshTasks(); loadSpace(); },
      onEvent(type, d) {
        if (type === 'hotfolder.detected') ctx.refreshTasks();
        if (type === 'task.update') syncClearedScanIfNeeded(d?.task || d);
      },
    };
  },
};
