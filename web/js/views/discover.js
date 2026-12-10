/**
 * 工作舱 01 · 全网搜盘进货 & 一键换链
 */
import { get, post, asList, bridgeSettingsApi } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, panTag, statusBadge, checkbox, empty, copyText, openModal, $$, readChecks, readyTargetPicker, accountScheduleHtml, badge } from '../ui.js';
import { CATEGORIES, FILTER_PANS, PANS, BRIDGE_MODES, catInfo, normResult, apiPanId, panInfo, pick, linkStatus, safeHttpUrl, sanitizeText, getReadyTargetGroups, buildTargetAccountIds, fmtBytes, fmtDateShort, transferModeInfo, normalizeBridgeSettings, formatBridgeStrategyText } from '../domain.js';
import { openSourcesModal } from '../sources.js';
import { getBrandKitSummary } from '../brand-kit.js';
import { ensureXunleiPublishReady } from '../monetize.js';
import { openShareInspectorModal, summarizeSelectedFiles, LARGE_SHARE_BYTES } from '../share-inspector.js';
import { parseExternalLinksInput } from '../external-import.js';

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
  prioritizeLibrary: true,
  results: [],
  meta: null,
  pagination: [],
  selected: new Set(),
  selectedFilesMap: new Map(), // resultId -> Array<{fid, fidToken, name, isDir, sizeBytes, sizeText}>
  onlyAlive: false,
  sources: null,
  targets: [],
  targetsTouched: false,
  targetAccountIds: {},
  cold: true,
  attachBrandKitOverride: null,
  lastRelayNotice: null,
};

/** 实时计算源链接网盘列表与目标网盘列表的智能双轨路由方案 */
function analyzeDualTrack(pickedItems, targets, cold) {
  const sourcePans = [...new Set(pickedItems.map((r) => r.provider).filter(Boolean))];
  const targetList = Array.isArray(targets) ? targets.filter(Boolean) : [];
  const samePans = [];
  const crossPans = [];

  for (const tid of targetList) {
    const hasSame = sourcePans.includes(tid);
    const hasCross = pickedItems.some((r) => r.provider && r.provider !== tid) || (!sourcePans.length && pickedItems.length > 0);
    if (hasSame) samePans.push(tid);
    if (hasCross) crossPans.push(tid);
  }
  if (cold) {
    crossPans.push('google');
  }

  const labelOf = (id) => (id === 'google' ? 'Google Drive' : panInfo(id).short);
  const sameNames = [...new Set(samePans)].map(labelOf);
  const crossNames = [...new Set(crossPans)].map(labelOf);

  return {
    sourcePans,
    samePans: [...new Set(samePans)],
    crossPans: [...new Set(crossPans)],
    sameNames,
    crossNames,
    hasSame: sameNames.length > 0,
    hasCross: crossNames.length > 0,
    valid: targetList.length > 0 || Boolean(cold),
  };
}

function dualTrackHtml(plan, bridgeCfg = null, overrideMode = '') {
  if (!plan.valid) {
    return `<div class="dual-track-bar warn">
      ${icon('alert', 'sm')}
      <span>请至少勾选 1 个目标号池网盘或「顺手冷备 GDrive」</span>
    </div>`;
  }
  const parts = [];
  if (plan.hasSame) {
    parts.push(`<span class="dt-seg same">${icon('zap', 'sm')}<b>同盘云端秒转：</b>${esc(plan.sameNames.join('、'))}（0 流量）</span>`);
  }
  if (plan.hasCross) {
    const norm = normalizeBridgeSettings(bridgeCfg);
    const mode = ['smart', 'staged_disk', 'zero_disk'].includes(overrideMode) ? overrideMode : norm.bridgeCacheMode;
    const crossDesc = mode === 'zero_disk'
      ? '0 B 本地硬盘占用 · 优先跨盘秒传 · 保原目录结构'
      : mode === 'staged_disk'
        ? '整包高速暂存 · 多盘独立全速并发 · 传完自动删'
        : `≤ ${norm.bridgeDiskThresholdGb} GB 整包高速暂存独立并发 · 超出自动切零落盘`;
    const crossTitle = mode === 'zero_disk' ? '跨盘零落盘纯内存：' : mode === 'staged_disk' ? '跨盘整包高速暂存：' : '跨盘智能双模引擎：';
    parts.push(`<span class="dt-seg cross">${icon('route', 'sm')}<b>${esc(crossTitle)}</b>${esc(plan.crossNames.join('、'))}（${esc(crossDesc)}）</span>`);
  }
  return `<div class="dual-track-bar ${plan.hasCross ? 'hybrid' : 'fast'}">${parts.join('<span class="dt-sep" aria-hidden="true">｜</span>')}</div>`;
}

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
    let scanState = null;
    let elapsedTimer = null;
    let radarDom = null;

    // 12 个错落分布的雷达目标回波点（百分比坐标，避开圆心与外圈文字）
    const RADAR_BLIP_POS = [
      [66, 26], [30, 34], [74, 58], [38, 70], [58, 76], [24, 54],
      [78, 38], [46, 22], [62, 62], [32, 46], [52, 34], [70, 72],
    ];

    function stopRadarTimer() {
      if (elapsedTimer) {
        clearInterval(elapsedTimer);
        elapsedTimer = null;
      }
    }

    function radarPhaseText(phase) {
      switch (phase) {
        case 'init': return '初始化多源通道';
        case 'source_start': return '多源并发扫频中';
        case 'source_detail_progress': return '深度追踪详情链';
        case 'source_done': return '汇总回传结果';
        case 'checking': return '免登链路测活中';
        case 'done': return '整理呈现结果';
        default: return '雷达实时扫频中';
      }
    }

    function buildInitialScanState(searchId, query) {
      const enabledSources = Array.isArray(mem.sources)
        ? mem.sources.filter((s) => s && s.enabled !== false)
        : [];
      const sources = new Map();
      for (const s of enabledSources) {
        const key = String(s.id || s.name || '').trim();
        if (!key) continue;
        sources.set(key, {
          sourceId: String(s.id || key),
          sourceName: String(s.name || s.id || '聚合源'),
          sourceType: String(s.type || ''),
          status: 'waiting',
          count: 0,
          detailDone: 0,
          detailTotal: 0,
          latencyMs: 0,
          error: '',
        });
      }
      return {
        searchId,
        query,
        phase: 'init',
        percent: 0,
        hasBackendPercent: false,
        message: enabledSources.length
          ? `正在并发连接 ${enabledSources.length} 个已启用聚合源...`
          : '正在并发连接聚合搜索源...',
        foundCount: 0,
        lastLitFound: 0,
        aliveCount: 0,
        totalSources: enabledSources.length,
        completedSources: 0,
        detailDone: 0,
        detailTotal: 0,
        checkedCount: 0,
        totalToCheck: 0,
        lastTitle: '',
        startedAt: Date.now(),
        elapsedMs: 0,
        sources,
      };
    }

    function mountRadarPanel() {
      // 纯静态线性 SVG + 结构骨架（绝不拼接外部动态文本，全部动态值由 patchRadarPanel 通过 textContent 写入）
      const blipsHtml = RADAR_BLIP_POS.map(([x, y], i) =>
        `<span class="radar-blip" data-radar-blip="${i}" style="left:${x}%;top:${y}%"></span>`
      ).join('');
      const ticksSvg = Array.from({ length: 12 }, (_, i) => {
        const deg = i * 30;
        const major = i % 3 === 0;
        return `<line x1="100" y1="${major ? 8 : 11}" x2="100" y2="${major ? 18 : 16}" transform="rotate(${deg} 100 100)" class="${major ? 'radar-tick major' : 'radar-tick'}"/>`;
      }).join('');

      resultsEl.innerHTML = `
        <div class="panel discover-radar-panel" role="status" aria-live="polite" data-radar-root>
          <div class="discover-radar-grid">
            <div class="radar-scope-col">
              <div class="radar-scope" aria-hidden="true">
                <svg class="radar-grid-svg" viewBox="0 0 200 200" fill="none">
                  <circle cx="100" cy="100" r="92" class="radar-ring outer"/>
                  <circle cx="100" cy="100" r="64" class="radar-ring mid"/>
                  <circle cx="100" cy="100" r="36" class="radar-ring inner"/>
                  <line x1="100" y1="8" x2="100" y2="192" class="radar-axis"/>
                  <line x1="8" y1="100" x2="192" y2="100" class="radar-axis"/>
                  <line x1="35" y1="35" x2="165" y2="165" class="radar-axis diag"/>
                  <line x1="165" y1="35" x2="35" y2="165" class="radar-axis diag"/>
                  ${ticksSvg}
                </svg>
                <div class="radar-wave"></div>
                <div class="radar-wave radar-wave-2"></div>
                <div class="radar-sweep"></div>
                <div class="radar-blips">${blipsHtml}</div>
                <div class="radar-core"></div>
              </div>
              <div class="radar-scope-caption mono">
                <span class="radar-live-dot"></span>
                <span>SCAN · LIVE</span>
              </div>
            </div>

            <div class="radar-telemetry">
              <div class="radar-head">
                <div class="radar-head-left">
                  <span class="radar-phase-pill" data-radar-phase></span>
                  <span class="radar-query-tag" data-radar-query></span>
                </div>
                <div class="radar-timer mono" title="本次扫频已耗时">
                  <span class="radar-timer-lbl">耗时</span>
                  <b data-radar-elapsed>0.0s</b>
                </div>
              </div>

              <div class="radar-hero-row">
                <div class="radar-found-box">
                  <span class="radar-found-prefix">已发现</span>
                  <strong class="radar-found-num mono" data-radar-found>0</strong>
                  <span class="radar-found-unit">条</span>
                </div>
                <div class="radar-sub-metrics">
                  <span class="radar-metric-pill mono" data-radar-src-stat hidden></span>
                  <span class="radar-metric-pill mono" data-radar-detail-stat hidden></span>
                  <span class="radar-metric-pill ok mono" data-radar-check-stat hidden></span>
                </div>
              </div>

              <div class="radar-progress-block">
                <div class="radar-progress-head">
                  <span class="radar-msg" data-radar-msg></span>
                  <span class="radar-pct mono" data-radar-pct>0%</span>
                </div>
                <div class="radar-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" data-radar-bar-wrap>
                  <div class="radar-progress-fill" data-radar-bar style="width:6%">
                    <span class="radar-progress-glow"></span>
                  </div>
                </div>
              </div>

              <div class="radar-latest" data-radar-latest hidden>
                <span class="radar-latest-tag">最新捕获</span>
                <span class="radar-latest-title" data-radar-latest-title></span>
              </div>

              <div class="radar-sources" data-radar-sources></div>
            </div>
          </div>
        </div>`;

      const root = resultsEl.querySelector('[data-radar-root]');
      radarDom = {
        root,
        phase: root.querySelector('[data-radar-phase]'),
        query: root.querySelector('[data-radar-query]'),
        elapsed: root.querySelector('[data-radar-elapsed]'),
        foundNum: root.querySelector('[data-radar-found]'),
        srcStat: root.querySelector('[data-radar-src-stat]'),
        detailStat: root.querySelector('[data-radar-detail-stat]'),
        checkStat: root.querySelector('[data-radar-check-stat]'),
        msg: root.querySelector('[data-radar-msg]'),
        pct: root.querySelector('[data-radar-pct]'),
        barWrap: root.querySelector('[data-radar-bar-wrap]'),
        bar: root.querySelector('[data-radar-bar]'),
        latestWrap: root.querySelector('[data-radar-latest]'),
        latestTitle: root.querySelector('[data-radar-latest-title]'),
        sourcesWrap: root.querySelector('[data-radar-sources]'),
        blips: Array.from(root.querySelectorAll('[data-radar-blip]')),
      };
      patchRadarPanel();
    }

    function patchRadarElapsed() {
      if (!scanState || !radarDom || !radarDom.elapsed) return;
      const ms = Math.max(0, Date.now() - scanState.startedAt);
      radarDom.elapsed.textContent = `${(ms / 1000).toFixed(1)}s`;
      // 尚未收到后端 SSE 百分比时，缓慢给进度条一个柔和视觉推进（上限 18%），避免假死感
      if (!scanState.hasBackendPercent && radarDom.bar) {
        const soft = Math.min(18, Math.max(6, Math.round(6 + (ms / 1000) * 2.4)));
        radarDom.bar.style.width = `${soft}%`;
      }
    }

    function patchRadarPanel() {
      if (!scanState || !radarDom || !resultsEl.contains(radarDom.root)) return;
      const s = scanState;

      radarDom.phase.textContent = radarPhaseText(s.phase);
      radarDom.query.textContent = `关键词「${s.query}」`;

      const found = Math.max(0, Number(s.foundCount) || 0);
      if (radarDom.foundNum.textContent !== String(found)) {
        radarDom.foundNum.textContent = String(found);
        if (found > s.lastLitFound) {
          radarDom.foundNum.classList.remove('is-bump');
          void radarDom.foundNum.offsetWidth;
          radarDom.foundNum.classList.add('is-bump');
        }
        s.lastLitFound = found;
      }

      // 点亮对应数量的雷达目标回波光点
      const litCount = Math.min(radarDom.blips.length, found);
      for (let i = 0; i < radarDom.blips.length; i++) {
        radarDom.blips[i].classList.toggle('is-lit', i < litCount);
      }

      // 副指标：源完成数 / 详情链追踪 / 免登测活
      if (s.totalSources > 0) {
        radarDom.srcStat.hidden = false;
        radarDom.srcStat.textContent = `聚合源 ${Math.min(s.completedSources, s.totalSources)} / ${s.totalSources}`;
      } else {
        radarDom.srcStat.hidden = true;
      }

      if (s.detailTotal > 0) {
        radarDom.detailStat.hidden = false;
        radarDom.detailStat.textContent = `详情链 ${Math.min(s.detailDone, s.detailTotal)} / ${s.detailTotal}`;
      } else {
        radarDom.detailStat.hidden = true;
      }

      if (s.phase === 'checking' || s.totalToCheck > 0) {
        radarDom.checkStat.hidden = false;
        const alivePart = s.aliveCount > 0 ? ` · 有效 ${s.aliveCount}` : '';
        radarDom.checkStat.textContent = `测活 ${s.checkedCount} / ${s.totalToCheck}${alivePart}`;
      } else {
        radarDom.checkStat.hidden = true;
      }

      // 主播报 + 进度读数 + 进度条
      radarDom.msg.textContent = s.message || '正在并发连接聚合搜索源...';
      const pct = Math.max(0, Math.min(100, Math.round(Number(s.percent) || 0)));
      radarDom.pct.textContent = `${pct}%`;
      radarDom.barWrap.setAttribute('aria-valuenow', String(pct));
      if (s.hasBackendPercent) {
        radarDom.bar.style.width = `${Math.max(4, pct)}%`;
      }

      // 最新捕获条（纯 textContent 严格防 XSS）
      if (s.lastTitle) {
        radarDom.latestWrap.hidden = false;
        radarDom.latestTitle.textContent = s.lastTitle;
      } else {
        radarDom.latestWrap.hidden = true;
        radarDom.latestTitle.textContent = '';
      }

      // 底部聚合源实时状态芯片列（纯 DOM API + textContent，彻底零 XSS）
      const frag = document.createDocumentFragment();
      for (const src of s.sources.values()) {
        const chip = document.createElement('span');
        const st = src.status === 'running' || src.status === 'done' || src.status === 'error' ? src.status : 'waiting';
        chip.className = `radar-src-chip is-${st}`;
        if (src.error) chip.title = String(src.error);

        const dot = document.createElement('i');
        dot.className = 'radar-src-dot';
        chip.appendChild(dot);

        const nameEl = document.createElement('span');
        nameEl.className = 'radar-src-name';
        nameEl.textContent = src.sourceName || src.sourceId || '聚合源';
        chip.appendChild(nameEl);

        const statEl = document.createElement('span');
        statEl.className = 'radar-src-stat mono';
        if (st === 'waiting') {
          statEl.textContent = '等待中';
        } else if (st === 'running') {
          statEl.textContent = src.detailTotal > 0
            ? `扫频中 ${src.detailDone}/${src.detailTotal}`
            : (src.count > 0 ? `扫频中 · ${src.count}条` : '扫频中');
        } else if (st === 'done') {
          statEl.textContent = `命中 ${src.count} 条`;
        } else {
          statEl.textContent = '异常';
        }
        chip.appendChild(statEl);
        frag.appendChild(chip);
      }
      radarDom.sourcesWrap.replaceChildren(frag);
      patchRadarElapsed();
    }

    function startRadarTimer() {
      stopRadarTimer();
      elapsedTimer = setInterval(patchRadarElapsed, 100);
    }

    function handleDiscoverProgress(d) {
      if (!searching || !scanState || !d || typeof d !== 'object') return;
      if (d.searchId && d.searchId !== scanState.searchId) return;

      const s = scanState;
      if (typeof d.phase === 'string' && d.phase) s.phase = d.phase;
      if (Number.isFinite(Number(d.percent))) {
        const nextPct = Math.max(0, Math.min(100, Math.round(Number(d.percent))));
        s.percent = Math.max(s.percent, nextPct);
        s.hasBackendPercent = true;
      }
      if (typeof d.message === 'string' && d.message.trim()) s.message = d.message.trim();
      if (Number.isFinite(Number(d.foundCount))) s.foundCount = Math.max(s.foundCount, Number(d.foundCount));
      if (Number.isFinite(Number(d.aliveCount))) s.aliveCount = Math.max(0, Number(d.aliveCount));
      if (Number.isFinite(Number(d.totalSources)) && Number(d.totalSources) > 0) s.totalSources = Number(d.totalSources);
      if (Number.isFinite(Number(d.completedSources))) s.completedSources = Math.max(0, Number(d.completedSources));
      if (Number.isFinite(Number(d.detailDone))) s.detailDone = Math.max(0, Number(d.detailDone));
      if (Number.isFinite(Number(d.detailTotal))) s.detailTotal = Math.max(0, Number(d.detailTotal));
      if (Number.isFinite(Number(d.checkedCount))) s.checkedCount = Math.max(0, Number(d.checkedCount));
      if (Number.isFinite(Number(d.totalToCheck))) s.totalToCheck = Math.max(0, Number(d.totalToCheck));
      if (typeof d.lastTitle === 'string' && d.lastTitle.trim()) s.lastTitle = d.lastTitle.trim();
      if (Number.isFinite(Number(d.elapsedMs))) s.elapsedMs = Number(d.elapsedMs);

      if (d.source && typeof d.source === 'object') {
        const src = d.source;
        const key = String(src.sourceId || src.sourceName || '').trim();
        if (key) {
          const prev = s.sources.get(key) || {
            sourceId: String(src.sourceId || key),
            sourceName: String(src.sourceName || key),
            sourceType: String(src.sourceType || ''),
            status: 'waiting',
            count: 0,
            detailDone: 0,
            detailTotal: 0,
            latencyMs: 0,
            error: '',
          };
          s.sources.set(key, {
            ...prev,
            sourceId: String(src.sourceId || prev.sourceId),
            sourceName: String(src.sourceName || prev.sourceName),
            sourceType: String(src.sourceType || prev.sourceType),
            status: String(src.status || prev.status),
            count: Number.isFinite(Number(src.count)) ? Number(src.count) : prev.count,
            detailDone: Number.isFinite(Number(src.detailDone)) ? Number(src.detailDone) : prev.detailDone,
            detailTotal: Number.isFinite(Number(src.detailTotal)) ? Number(src.detailTotal) : prev.detailTotal,
            latencyMs: Number.isFinite(Number(src.latencyMs)) ? Number(src.latencyMs) : prev.latencyMs,
            error: typeof src.error === 'string' ? src.error : prev.error,
          });
        }
      }

      patchRadarPanel();
    }

    el.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">${icon('radar', 'sm')}Bay 01 · Discover &amp; Cross-Disk Sync</div>
          <h1 class="view-title">全网搜盘进货 · 智能双轨跨盘</h1>
          <div class="channel-badge cloud">${icon('route', 'sm')}同盘云端秒转（0流量）｜ 跨盘零落盘内存流式（0 B 本地硬盘占用 · 优先跨盘秒传 · 保原目录结构）</div>
          <p class="view-desc">多源并发聚合检索并实时回显分享体积与超大提醒；支持展开分享目录树精准只选目标文件，同盘 0 流量秒转，异构网盘优先跨盘秒传与零落盘纯内存流式直传。</p>
        </div>
        <div class="view-actions">
          <button type="button" class="btn secondary" data-act="import-external" title="批量粘贴或读取 JSON / CSV / TXT 外部网盘链，自动区分 6 核心盘与扩展盘，一键测活并转存换链入库">${icon('importIco', 'sm')}批量导入外部网盘链</button>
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
          <div class="row" style="gap:14px">
            <label class="switch inline small" title="优先展示本机合规资料库中已铺设收益链的命中结果"><input type="checkbox" data-prioritize-lib ${mem.prioritizeLibrary ? 'checked' : ''}/><span class="track"></span><span class="sw-title">私有收益库置顶</span></label>
            <label class="switch inline small" title="检索完成后自动执行免登录测活"><input type="checkbox" data-auto-check ${mem.autoCheck ? 'checked' : ''}/><span class="track"></span><span class="sw-title">检索后自动测活</span></label>
          </div>
        </div>
        <div class="chips" data-pans role="group" aria-label="网盘筛选">
          <span class="muted small" style="align-self:center;margin-right:2px">网盘</span>
          ${FILTER_PANS.map((p) => `<button type="button" class="chip" data-act="pan" data-pan="${p.id}" aria-pressed="${mem.pans.includes(p.id)}" style="--pan-c:${p.color}"><span class="pan-tag" style="--pan-c:${p.color};height:18px;padding:0 4px 0 2px;border:0;background:none"><i>${esc(p.mark)}</i></span>${esc(p.short)}</button>`).join('')}
        </div>
      </div>

      <div data-strip class="mt"></div>
      <div data-relay-banner class="mt"></div>
      <div data-results class="mt"></div>
      <div data-dock></div>`;

    const resultsEl = el.querySelector('[data-results]');
    const stripEl = el.querySelector('[data-strip]');
    const bannerEl = el.querySelector('[data-relay-banner]');
    const dockEl = el.querySelector('[data-dock]');
    const input = el.querySelector('input[name=q]');

    function renderRelayBanner() {
      const n = mem.lastRelayNotice;
      if (!n) { bannerEl.innerHTML = ''; return; }
      bannerEl.innerHTML = `
        <div class="notice relay-banner">
          ${icon('route')}
          <div style="flex:1;min-width:0">
            <div><b>${esc(n.title)}</b>${n.taskId ? ` <span class="badge plain accent mono">${esc(n.taskId)}</span>` : ''}</div>
            <div class="small mt-s">${esc(n.detail)}</div>
          </div>
          <div class="row">
            <button type="button" class="btn sm primary" data-act="go-queue">${icon('activity', 'sm')}打开实时任务中心看进度</button>
            <button type="button" class="btn sm ghost" data-act="go-lib">${icon('library', 'sm')}资料库</button>
            <button type="button" class="icon-btn sm bare" data-act="dismiss-banner" aria-label="关闭提示" title="关闭提示">${icon('close', 'sm')}</button>
          </div>
        </div>`;
    }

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
      if (searching) { stripEl.innerHTML = ''; return; }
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
        ${!m.blockedByCompliance && stats.some((s) => (!s.ok && s.error) || s.warning) ? `<div class="notice warn mt">${icon('alert')}<div><b>搜索源状态提醒：</b>${stats.filter((s) => (!s.ok && s.error) || s.warning).map((s) => `${esc(s.sourceName || s.sourceId)}（${esc(s.error || s.warning)}）`).join('；')}</div></div>` : ''}
        ${!m.blockedByCompliance && m.message && !mem.results.length ? `<div class="notice mt">${icon('info')}<div>${esc(m.message)}</div></div>` : ''}`;
    }

    function sizeBadgeHtml(r) {
      const bytes = Number(r.sizeBytes || 0);
      const count = Number(r.fileCount || r.rootItemsCount || 0);
      const sizeStr = r.sizeText || (bytes > 0 ? fmtBytes(bytes) : '');
      if (!sizeStr && !count) return '';
      const core = [sizeStr, count > 0 ? `${count} 项` : ''].filter(Boolean).join(' · ');
      const isLarge = bytes > LARGE_SHARE_BYTES;
      if (isLarge) {
        return `<span class="badge warn share-size-badge large mono" title="该分享合集超过 20 GB，建议点击「选文件」只挑选目标文件，避免搬运整个超大合集">${icon('alert', 'sm')}${esc(core)} · 合集较大，建议点选目标文件</span>`;
      }
      return `<span class="badge plain share-size-badge is-size mono" title="资料体积与项目数">${icon('drive', 'sm')}${esc(core)}</span>`;
    }

    function dateMetaHtml(r) {
      const dateStr = r.displayDate || fmtDateShort(r.publishedAt || r.updatedAt || r.time);
      if (!dateStr) return '';
      const rawHint = r.publishedAt || r.updatedAt || dateStr;
      return `<span class="result-date-tag mono" title="${esc(`发布/更新时间：${rawHint}`)}">${icon('clock', 'sm')}${esc(dateStr)}</span>`;
    }

    function rowHtml(r) {
      const c = catInfo(r.category);
      const sel = mem.selected.has(r.id);
      const isLazy = Boolean(r.needsResolve && !r.url);
      const href = safeHttpUrl(r.url);
      const isLarge = Number(r.sizeBytes || 0) > LARGE_SHARE_BYTES;
      const pickedFiles = mem.selectedFilesMap.get(r.id) || [];
      const pickedSum = pickedFiles.length ? summarizeSelectedFiles(pickedFiles) : null;
      return `
        <div class="list-row ${sel ? 'selected' : ''} ${r.fromPrivateLibrary ? 'is-private-hit' : ''}" data-rid="${esc(r.id)}">
          <div class="row nowrap" style="gap:12px">
            ${checkbox({ checked: sel, attrs: `data-act="pick" data-rid="${esc(r.id)}"`, label: `选择 ${r.title}` })}
            <div class="file-ico c-${esc(c.id)}">${icon(r.fromPrivateLibrary ? 'library' : c.icon)}</div>
          </div>
          <div style="min-width:0">
            <div class="row" style="gap:7px;flex-wrap:wrap">
              <span class="row-title" title="${esc(r.title)}">${esc(r.title)}</span>
              ${r.fromPrivateLibrary ? `<span class="badge ok plain">${esc(r.badge || '私有收益库')}</span>` : ''}
              ${isLazy ? `<span class="badge accent plain" title="护号按需提取模式：搜索时不预扫下载页，点击提取或转存时再定向获取真实网盘链接，避免触发安全狗/WAF频控拦截">${icon('shield', 'sm')}按需提取 · 防拦截</span>` : ''}
              ${sizeBadgeHtml(r)}
              ${pickedSum ? `<span class="badge accent plain" title="已精准选定待转存子项">${icon('folderScan', 'sm')}${esc(pickedSum.text)}<button type="button" class="bare" data-act="clear-picked-files" data-rid="${esc(r.id)}" title="清除精准选择，恢复整链" aria-label="清除精准选择" style="color:inherit;margin-left:3px;cursor:pointer">×</button></span>` : ''}
            </div>
            <div class="row-meta">
              ${!isLazy && r.provider ? panTag(r.provider) : ''}
              <span>${esc(c.name)}</span>
              ${r.password ? `<span class="mono">提取码 ${esc(r.password)}</span>` : ''}
              ${r.source ? `<span>来源 ${esc(r.source)}</span>` : ''}
              ${dateMetaHtml(r)}
              ${isLazy ? `<span class="muted">点击右侧「提取网盘链」或直接「转存」即可自动解析网盘链接</span>` : ''}
              ${href ? `<span class="mono ellipsis" style="max-width:220px" title="${esc(href)}">${esc(href.replace(/^https?:\/\//i, ''))}</span>` : ''}
            </div>
          </div>
          <div class="row-side">
            ${isLazy
              ? `<button type="button" class="btn xs primary" data-act="resolve-one" data-rid="${esc(r.id)}" title="定向提取该条资源的真实网盘链接与提取码（单条提取不触发防爬虫频控）">${icon('zap', 'sm')}提取网盘链</button>`
              : statusBadge(r.status)}
            ${href || isLazy ? `<button type="button" class="btn xs ${isLarge && !pickedSum ? 'warn' : 'ghost'}" data-act="inspect-share" data-rid="${esc(r.id)}" title="${isLazy ? '自动提取网盘链接后展开分享目录树' : '展开分享目录树，精准挑选要转存的文件'}">${icon('folderScan', 'sm')}${pickedSum ? `已选 ${pickedSum.count} 项` : '选文件'}</button>` : ''}
            ${r.fromPrivateLibrary ? `<button type="button" class="btn xs" data-act="go-lib" title="在资料库查看并生成推广文案">${icon('library', 'sm')}资料库</button>` : ''}
            <button type="button" class="btn xs secondary" data-act="relay-one" data-rid="${esc(r.id)}" title="${isLazy ? '自动提取真实网盘链并智能双轨转存' : '单条智能双轨转存 / 零落盘跨盘同步'}">${icon('route', 'sm')}转存</button>
            <button type="button" class="icon-btn sm bare" data-act="copy" data-rid="${esc(r.id)}" title="${isLazy ? '自动提取并复制网盘链接' : '复制链接'}" aria-label="复制链接">${icon('copy', 'sm')}</button>
            ${href ? `<a class="icon-btn sm bare" href="${esc(href)}" target="_blank" rel="noopener noreferrer" title="打开分享页" aria-label="打开分享页">${icon('link', 'sm')}</a>` : ''}
          </div>
        </div>`;
    }

    function paginationBarHtml() {
      const pages = Array.isArray(mem.pagination) ? mem.pagination.filter((p) => p && p.sourceId) : [];
      if (!pages.length) return '';
      const activePages = pages.filter((p) => p.hasNextPage && p.nextPageUrl);
      const finishedHint = pages.filter((p) => !p.hasNextPage && Number(p.totalHint || 0) > 0);
      if (!activePages.length && !finishedHint.length) return '';
      return `<div class="panel-foot row between" style="padding:12px 16px;border-top:1px solid var(--line);gap:10px;flex-wrap:wrap">
        ${activePages.map((p) => {
          const cur = Number(p.currentPage || 1);
          const totalTxt = p.totalHint > 0 ? `原站共约 <b>${esc(String(p.totalHint))}</b> 条 · ` : '';
          return `<div class="row" style="gap:10px;flex:1;min-width:260px;justify-content:space-between">
            <span class="small muted">${icon('shield', 'sm')}<b>${esc(p.sourceName || '个人资源站')}</b>：${totalTxt}已加载第 <b>${cur}</b> 页（当前列表 ${mem.results.length} 条）· 按页浏览每次仅发 1 次请求，防触发站点拦截</span>
            <button type="button" class="btn sm primary" data-act="load-next-page" data-source-id="${esc(p.sourceId)}">${icon('plus', 'sm')}加载第 ${cur + 1} 页</button>
          </div>`;
        }).join('')}
        ${!activePages.length && finishedHint.length ? `<div class="small muted" style="width:100%;text-align:center">${icon('okCircle', 'sm')}已加载全部搜索分页（${finishedHint.map((p) => `${esc(p.sourceName || '个人资源站')} 共 ${p.currentPage} 页`).join(' · ')}）</div>` : ''}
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
        dockEl.innerHTML = '';
        if (radarDom && radarDom.root && resultsEl.contains(radarDom.root)) {
          patchRadarPanel();
        } else {
          mountRadarPanel();
        }
        return;
      }
      if (!mem.meta) {
        const noSources = mem.sources && mem.sources.length === 0;
        resultsEl.innerHTML = `<div class="panel"><div class="panel-body">${noSources
          ? empty({ ic: 'globe', title: '先接入一个聚合搜索源', desc: '工坊不内置任何第三方搜盘站。添加你自建或已授权的 Pan-Relay / PanSou / 自定义 REST / 本地清单源后即可多源并发检索。', action: `<div class="row" style="justify-content:center"><button type="button" class="btn primary" data-act="sources">${icon('plus', 'sm')}配置聚合源</button><button type="button" class="btn ghost" data-act="go-demo">${icon('database', 'sm')}加载演示数据体验</button></div>` })
          : empty({ ic: 'radar', title: '雷达待命', desc: '输入关键词并回车，工坊会并发扫频全部已启用的搜索源，自动去重、识别品类、合规过滤违规词条并纯文本安全呈现。', action: quickTestChipsHtml() })}</div></div>`;
        renderDock();
        return;
      }
      const list = visibleResults();
      const privateHits = list.filter((r) => r.fromPrivateLibrary);
      const externalHits = list.filter((r) => !r.fromPrivateLibrary);
      const groupedHtml = privateHits.length
        ? `<div class="result-group-head private">
            ${icon('library', 'sm')}
            <b>私有收益库优先命中</b>
            <span class="badge ok plain">${privateHits.length} 条自有已铺链</span>
            <span class="muted tiny">已优先置顶，可直接复制复用或追加同步到其他目标网盘</span>
          </div>
          <div class="list">${privateHits.map(rowHtml).join('')}</div>
          ${externalHits.length ? `<div class="result-group-head external">
            ${icon('globe', 'sm')}
            <b>外部聚合源 / Telegram 公开频道新进货</b>
            <span class="badge muted plain">${externalHits.length} 条</span>
          </div>
          <div class="list">${externalHits.map(rowHtml).join('')}</div>` : ''}`
        : `<div class="list">${list.map(rowHtml).join('')}</div>`;
      const filtered = Number(mem.meta.filteredOutCount || 0);
      const allSel = list.length > 0 && list.every((r) => mem.selected.has(r.id));
      const someSel = list.some((r) => mem.selected.has(r.id));
      resultsEl.innerHTML = `
        <div class="panel">
          <div class="panel-head">
            ${checkbox({ checked: allSel, attrs: `data-act="pick-all" ${!allSel && someSel ? 'data-indeterminate="1"' : ''}`, label: '全选' })}
            <h3>检索结果</h3>
            <span class="panel-sub">${list.length} 条${mem.onlyAlive ? '（仅有效）' : ''}</span>
            ${privateHits.length ? badge(`私有库命中 ${privateHits.length}`, 'ok plain') : ''}
            ${filtered > 0 ? badge(`合规拦截 ${filtered} 条`, 'warn plain') : badge('合规过滤 0 拦截', 'ok plain')}
            <span class="panel-sub hide-mobile">纯文本安全转义 · 勾选即可双轨跨盘同步</span>
            <div class="panel-actions">
              <button type="button" class="chip" data-act="only-alive" aria-pressed="${mem.onlyAlive}">${icon('filter')}仅看有效</button>
              <button type="button" class="btn sm" data-act="check" ${mem.results.length ? '' : 'disabled'}>${icon('activity', 'sm')}${mem.selected.size ? `测活选中 ${mem.selected.size}` : '全部测活'}</button>
            </div>
          </div>
          <div class="panel-body flush">
            ${list.length ? groupedHtml : empty({ ic: 'search', title: '没有匹配的结果', desc: '尝试更换关键词、放宽品类或网盘筛选，或在聚合源管理中启用更多搜索源或 Telegram 公开频道。', action: quickTestChipsHtml() })}
          </div>
          ${paginationBarHtml()}
        </div>`;
      const ind = resultsEl.querySelector('[data-indeterminate]');
      if (ind) ind.indeterminate = true;
      renderDock();
    }

    function syncReadyTargets() {
      const ready = getReadyTargetGroups(state.poolOverview);
      const validIds = new Set(ready.relayGroups.map((g) => g.id));
      mem.targets = mem.targets.filter((id) => validIds.has(id));
      if (!mem.targetsTouched && !mem.targets.length && ready.relayGroups.length) {
        const roomy = ready.relayGroups.filter((g) => !g.lowSpace);
        const preferred = roomy.length ? roomy : ready.relayGroups;
        mem.targets = preferred.slice(0, 2).map((g) => g.id);
      }
      const effectiveCold = Boolean(ready.googleGroup && mem.cold);
      return { ready, effectiveCold };
    }

    function renderDock() {
      const n = mem.selected.size;
      if (!n) { dockEl.innerHTML = ''; return; }
      const picked = mem.results.filter((r) => mem.selected.has(r.id));
      const { ready, effectiveCold } = syncReadyTargets();
      const plan = analyzeDualTrack(picked, mem.targets, effectiveCold);
      const vaultReady = state.isLoopback && state.vault.unlocked;
      const bk = getBrandKitSummary(state.brandKit);
      const attachBk = mem.attachBrandKitOverride !== null ? mem.attachBrandKitOverride : bk.relayDefault;
      const btnText = plan.hasCross && plan.hasSame
        ? '一键双轨同步换链（同盘+零落盘跨盘）'
        : plan.hasCross
          ? '一键零落盘内存跨盘并换链'
          : '一键云端秒转存并换链';
      const selectedAllIds = [...mem.targets, ...(effectiveCold ? ['google'] : [])];
      const scheduleHtml = accountScheduleHtml(ready.allGroups, selectedAllIds, mem.targetAccountIds, { attrName: 'data-dock-acc' });
      const refinedCnt = picked.filter((r) => (mem.selectedFilesMap.get(r.id) || []).length > 0).length;
      const pendingResolveCnt = picked.filter((r) => r.needsResolve && !r.url).length;
      dockEl.innerHTML = `
        <div class="dock" role="region" aria-label="智能双轨跨盘同步条">
          <div class="dock-count"><b>${n}</b>项已选${refinedCnt ? `<span class="badge plain accent" style="margin-left:6px">含 ${refinedCnt} 条已精选文件</span>` : ''}${pendingResolveCnt ? `<span class="badge plain ok" style="margin-left:6px" title="同步前将按低速节流逐条自动提取网盘链，遇站点频控自动急停">含 ${pendingResolveCnt} 条按需提取</span>` : ''}</div>
          <div style="flex:1;min-width:240px">
            ${readyTargetPicker(ready.relayGroups, { name: 'relay-target', checked: mem.targets, emptyActionAct: 'go-pool', compact: true })}
          </div>
          ${ready.googleGroup ? `
            <label class="target target-ready" style="--pan-c:${ready.googleGroup.pan.color};min-width:152px" title="同时流式冷备到 Google Drive 大空间并自动清理临时缓存">
              <input type="checkbox" data-cold ${mem.cold ? 'checked' : ''}/><span class="pan-dot">${icon('snow', 'sm')}</span>
              <span class="target-meta"><span class="target-name">冷备 GDrive</span><span class="target-sub mono">${esc(ready.googleGroup.subText)}</span></span>
              ${icon('check', 'tick')}
            </label>` : ''}
          ${ready.totalReadyPans > 0 ? `
            <label class="target" style="min-width:146px" title="生成公开分享链前自动附带已启用的群二维码 / 海报 / 说明卡（默认跟随全局策略，单次可覆盖）">
              <input type="checkbox" data-attach-brand-kit ${attachBk ? 'checked' : ''}/><span class="pan-dot" style="--pan-c:var(--accent)">${icon('paperclip', 'sm')}</span><span>附带品牌配套件${bk.enabledAssetsCount ? ` (${bk.enabledAssetsCount})` : ''}</span>${icon('check', 'tick')}
            </label>` : ''}
          <div class="row">
            ${ready.unconfiguredCount > 0 && ready.totalReadyPans > 0 ? `<button type="button" class="btn ghost xs" data-act="go-pool" title="前往号池扫码添加更多已授权网盘">${icon('plus', 'sm')}添加网盘</button>` : ''}
            <button type="button" class="btn ghost sm" data-act="clear-sel">取消选择</button>
            ${vaultReady ? `<button type="button" class="btn sm" data-act="to-vault" title="仅保存到本机私密隔舱，不生成任何分享链">${icon('lock', 'sm')}仅存私密隔舱（不出链）</button>` : ''}
            <button type="button" class="btn primary" data-act="relay" data-relay-btn ${plan.valid ? '' : 'disabled'}>${icon('route', 'sm')}<span>${esc(btnText)}</span></button>
          </div>
          ${scheduleHtml ? `<div data-dock-schedule style="flex-basis:100%">${scheduleHtml}</div>` : '<div data-dock-schedule style="flex-basis:100%" hidden></div>'}
          <div data-dual-track style="flex-basis:100%">${ready.totalReadyPans > 0 ? dualTrackHtml(plan, state.bridgeSettings) : ''}</div>
        </div>`;
    }

    function updateDockDualTrack() {
      const { ready, effectiveCold } = syncReadyTargets();
      const slot = dockEl.querySelector('[data-dual-track]');
      const picked = mem.results.filter((r) => mem.selected.has(r.id));
      const plan = analyzeDualTrack(picked, mem.targets, effectiveCold);
      if (slot) slot.innerHTML = ready.totalReadyPans > 0 ? dualTrackHtml(plan, state.bridgeSettings) : '';
      const schedSlot = dockEl.querySelector('[data-dock-schedule]');
      if (schedSlot) {
        const selectedAllIds = [...mem.targets, ...(effectiveCold ? ['google'] : [])];
        const html = accountScheduleHtml(ready.allGroups, selectedAllIds, mem.targetAccountIds, { attrName: 'data-dock-acc' });
        schedSlot.innerHTML = html;
        schedSlot.hidden = !html;
      }
      const relayBtn = dockEl.querySelector('[data-relay-btn]');
      if (relayBtn) {
        relayBtn.disabled = !plan.valid;
        const label = plan.hasCross && plan.hasSame
          ? '一键双轨同步换链（同盘+零落盘跨盘）'
          : plan.hasCross
            ? '一键零落盘内存跨盘并换链'
            : '一键云端秒转存并换链';
        const span = relayBtn.querySelector('span');
        if (span) span.textContent = label;
      }
    }

    /* ---------- 动作 ---------- */
    async function doSearch() {
      const q = input.value.trim();
      if (!q) { input.focus(); toast('请输入关键词', '例如：Python 自动化课件', 'warn'); return; }
      const searchId = `srch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      mem.query = q;
      mem.selected.clear();
      mem.selectedFilesMap.clear();
      mem.pagination = [];
      scanState = buildInitialScanState(searchId, q);
      radarDom = null;
      searching = true;
      renderResults();
      startRadarTimer();
      ctx.pulse({ kind: 'search', strength: 3 });
      const btn = el.querySelector('[data-form="search"] [type=submit]');
      await busy(btn, async () => {
        try {
          const res = await post('/discover/search', {
            searchId,
            query: q,
            category: mem.category,
            providers: mem.pans.map(apiPanId),
            checkLinks: mem.autoCheck,
            prioritizeLibrary: mem.prioritizeLibrary,
            lazyDetail: true,
            limit: 120,
          }, { timeout: 90000 });
          mem.meta = res || {};
          mem.pagination = Array.isArray(res?.pagination) ? res.pagination : [];
          mem.results = asList(res, 'items', 'results', 'hits').map(normResult);
          if (!mem.results.length && !mem.meta.message && !mem.meta.blockedByCompliance) mem.meta.message = '没有检索到结果';
        } catch (err) {
          mem.meta = { query: q, message: `检索失败：${err.message}` };
          mem.pagination = [];
          mem.results = [];
          toastError(err, '检索失败');
        } finally {
          stopRadarTimer();
          searching = false;
          scanState = null;
          radarDom = null;
        }
      });
      renderResults();
    }

    /** 方案 A：按需定向提取单条个人资源站的真实网盘链接（内置 30 分钟后端缓存与安全狗急停保护） */
    async function resolveOneItem(r, btn, { silent = false } = {}) {
      if (!r || (!r.needsResolve && r.url)) return { ok: true, item: r };
      let outcome = { ok: false, item: r, wafTripped: false };
      const runner = async () => {
        try {
          const res = await post('/discover/resolve-detail', {
            sourceId: r.sourceId,
            detailUrl: r.detailUrl,
            listPageUrl: r.listPageUrl,
            title: r.title,
            keyword: mem.query,
            checkLink: mem.autoCheck,
          }, { timeout: 30000, allowFail: true });
          if (res && res.ok && res.item) {
            const resolved = normResult(res.item, 0);
            resolved.id = r.id;
            resolved.needsResolve = false;
            resolved.detailUrl = r.detailUrl;
            resolved.listPageUrl = r.listPageUrl;
            resolved.sourceId = r.sourceId || resolved.sourceId;
            if (!resolved.title || resolved.title === '未命名资源') resolved.title = r.title;
            if (!resolved.sizeBytes && r.sizeBytes) {
              resolved.sizeBytes = r.sizeBytes;
              resolved.size = r.sizeBytes;
            }
            if (!resolved.sizeText && r.sizeText) resolved.sizeText = r.sizeText;
            if (!resolved.fileCount && r.fileCount) resolved.fileCount = r.fileCount;
            if (!resolved.displayDate && r.displayDate) {
              resolved.displayDate = r.displayDate;
              resolved.time = r.displayDate;
            }
            if (!resolved.publishedAt && r.publishedAt) resolved.publishedAt = r.publishedAt;
            if (!resolved.updatedAt && r.updatedAt) resolved.updatedAt = r.updatedAt;
            const idx = mem.results.findIndex((x) => x.id === r.id);
            if (idx >= 0) mem.results[idx] = resolved;
            renderResults();
            if (!silent) {
              toast(
                res.cached ? '已命中缓存网盘链接' : '网盘链接提取成功',
                `${panInfo(resolved.provider).short}${resolved.password ? ` · 提取码 ${resolved.password}` : ''}`,
                'ok',
                2400
              );
            }
            outcome = { ok: true, item: resolved, wafTripped: false };
          } else {
            const code = res?.code || '';
            const msg = res?.message || '未能提取到网盘链接';
            const isWaf = code === 'WAF_RATE_LIMITED';
            toast(isWaf ? '触发站点频控保护（已急停）' : '提取网盘链接失败', msg, isWaf ? 'warn' : 'danger', isWaf ? 6500 : 4200);
            outcome = { ok: false, item: r, wafTripped: isWaf, message: msg };
          }
        } catch (err) {
          toastError(err, '提取网盘链接失败');
          outcome = { ok: false, item: r, wafTripped: false };
        }
      };
      if (btn) await busy(btn, runner);
      else await runner();
      return outcome;
    }

    /** 方案 A：护号串行温和批量提取多条待提取条目（每条间隔 850ms，遇安全狗/WAF 立即急停保护 IP） */
    async function resolveBatchItems(items, btn) {
      const pending = items.filter((r) => r && r.needsResolve && !r.url);
      if (!pending.length) return { resolvedItems: items, wafTripped: false };
      let wafTripped = false;
      let okCount = 0;
      const runner = async () => {
        for (let i = 0; i < pending.length; i += 1) {
          if (i > 0) await new Promise((resolve) => setTimeout(resolve, 850));
          const res = await resolveOneItem(pending[i], null, { silent: true });
          if (res.ok) okCount += 1;
          if (res.wafTripped) {
            wafTripped = true;
            break;
          }
        }
      };
      if (btn) await busy(btn, runner);
      else await runner();
      if (okCount > 0 && !wafTripped) {
        toast('批量提取完成', `成功解析 ${okCount}/${pending.length} 条真实网盘链接`, 'ok', 2800);
      }
      const idSet = new Set(items.map((x) => x.id));
      const updated = mem.results.filter((x) => idSet.has(x.id) && x.url);
      return { resolvedItems: updated, wafTripped };
    }

    /** 方案 A：加载个人资源站下一页（仅发 1 次列表页请求，无缝追加不重复条目） */
    async function loadNextPage(sourceId, btn) {
      const pIdx = (mem.pagination || []).findIndex((p) => p.sourceId === sourceId);
      if (pIdx < 0) return;
      const pg = mem.pagination[pIdx];
      if (!pg || !pg.hasNextPage || !pg.nextPageUrl) return;
      await busy(btn, async () => {
        try {
          const res = await post('/discover/next-page', {
            sourceId: pg.sourceId,
            query: mem.query,
            pageUrl: pg.nextPageUrl,
            category: mem.category,
            providers: mem.pans.map(apiPanId),
            checkLinks: mem.autoCheck,
            lazyDetail: true,
          }, { timeout: 30000, allowFail: true });
          if (!res || !res.ok) {
            const isWaf = res?.code === 'WAF_RATE_LIMITED';
            toast(isWaf ? '触发站点频控保护（已急停）' : '加载下一页失败', res?.message || '请稍后重试', isWaf ? 'warn' : 'danger', 5500);
            return;
          }
          const incoming = asList(res, 'items').map(normResult);
          const existingIds = new Set(mem.results.map((x) => x.id));
          const existingDetailUrls = new Set(mem.results.map((x) => x.detailUrl).filter(Boolean));
          const existingUrls = new Set(mem.results.map((x) => x.url).filter(Boolean));
          let added = 0;
          for (const it of incoming) {
            if (existingIds.has(it.id)) continue;
            if (it.needsResolve && it.detailUrl && existingDetailUrls.has(it.detailUrl)) continue;
            if (!it.needsResolve && it.url && existingUrls.has(it.url)) continue;
            existingIds.add(it.id);
            if (it.detailUrl) existingDetailUrls.add(it.detailUrl);
            if (it.url) existingUrls.add(it.url);
            mem.results.push(it);
            added += 1;
          }
          if (res.pagination) {
            mem.pagination[pIdx] = {
              ...pg,
              ...res.pagination,
              totalHint: res.pagination.totalHint || pg.totalHint || 0,
            };
          } else {
            mem.pagination[pIdx] = { ...pg, hasNextPage: false, nextPageUrl: '' };
          }
          toast('已加载下一页', `新增 ${added} 条，当前共 ${mem.results.length} 条`, 'ok', 2200);
        } catch (err) {
          toastError(err, '加载下一页失败');
        }
      });
      renderResults();
    }

    async function doCheck(btn) {
      const rawTargets = mem.selected.size ? mem.results.filter((r) => mem.selected.has(r.id)) : mem.results;
      const targets = rawTargets.filter((r) => !r.needsResolve && r.url);
      if (!targets.length) {
        toast('暂无已提取的可测活链接', '个人资源站条目采用护号按需提取模式，请先点单条「提取网盘链」后再测活', 'info', 3400);
        return;
      }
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
              const sb = Number(pick(x, 'sizeBytes', 'bytes') ?? 0);
              if (Number.isFinite(sb) && sb > 0) {
                r.sizeBytes = sb;
                r.size = sb;
              }
              const st = sanitizeText(pick(x, 'sizeText', 'size_text') || '', 40);
              if (st) r.sizeText = st;
              else if (r.sizeBytes > 0) r.sizeText = fmtBytes(r.sizeBytes);
              const fc = Number(pick(x, 'fileCount', 'rootItemsCount', 'itemCount') ?? 0);
              if (Number.isFinite(fc) && fc > 0) r.fileCount = fc;
              const rc = Number(pick(x, 'rootItemsCount') ?? 0);
              if (Number.isFinite(rc) && rc > 0) r.rootItemsCount = rc;
              const rawDt = pick(x, 'publishedAt', 'updatedAt', 'shareTime', 'datetime');
              if (rawDt) {
                const fmtDt = fmtDateShort(rawDt);
                if (!r.updatedAt) r.updatedAt = sanitizeText(String(rawDt), 48);
                if (fmtDt && !r.displayDate) {
                  r.displayDate = fmtDt;
                  r.time = fmtDt;
                }
              }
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

    function openInspectorForResult(r, { mode = 'standalone', onUpdated } = {}) {
      openShareInspectorModal({
        item: r,
        keyword: mem.query,
        initialSelected: mem.selectedFilesMap.get(r.id) || [],
        mode,
        onMetaUpdate: (meta) => {
          if (meta.sizeBytes > 0) { r.sizeBytes = meta.sizeBytes; r.size = meta.sizeBytes; }
          if (meta.sizeText) r.sizeText = meta.sizeText;
          if (meta.fileCount > 0) r.fileCount = meta.fileCount;
          renderResults();
        },
        onSave: (pickedFiles) => {
          if (pickedFiles.length) {
            mem.selectedFilesMap.set(r.id, pickedFiles);
            mem.selected.add(r.id);
          } else {
            mem.selectedFilesMap.delete(r.id);
          }
          renderResults();
          onUpdated && onUpdated(pickedFiles);
        },
        onRelayNow: (pickedFiles) => {
          if (pickedFiles.length) mem.selectedFilesMap.set(r.id, pickedFiles);
          openSingleRelayModal(r);
        },
      });
    }

    async function submitRelay(picked, targets, cold, btn, { clearSelection = true, attachBrandKit = undefined, targetAccountIds = undefined, overrideSelectedFiles = null, bridgeCacheMode = '', bridgeDiskThresholdGb = undefined } = {}) {
      const plan = analyzeDualTrack(picked, targets, cold);
      if (!plan.valid) {
        toast('请选择已就绪的目标网盘', '请先在号池扫码添加至少 1 个就绪网盘并勾选', 'warn');
        return false;
      }
      const targetProviders = targets.map(apiPanId);
      const effectiveTargets = [...targetProviders, ...(cold ? ['google_drive'] : [])];
      const bkSummary = getBrandKitSummary(state.brandKit);
      const effectiveAttachBk = attachBrandKit !== undefined
        ? Boolean(attachBrandKit)
        : (mem.attachBrandKitOverride !== null ? mem.attachBrandKitOverride : bkSummary.relayDefault);

      // 实时触发顶栏画布脉冲（跨盘桥接发射 源盘 → 中枢 → 目标盘 光流）
      for (const r of picked.slice(0, 3)) {
        const dsts = [...targets, ...(cold ? ['google'] : [])];
        for (const dst of dsts.slice(0, 3)) {
          if (r.provider && dst && r.provider !== dst) {
            ctx.pulse({ fromProvider: r.provider, toProvider: dst, kind: 'cross_disk_bridge', stage: 4, strength: 3 });
          } else {
            ctx.pulse({ pan: dst || r.provider, kind: 'relay', stage: 4, strength: 2 });
          }
        }
      }

      let okDone = false;
      await busy(btn, async () => {
        try {
          const reqBody = {
            items: picked.map((r) => {
              const selList = (overrideSelectedFiles && picked.length === 1)
                ? overrideSelectedFiles
                : (mem.selectedFilesMap.get(r.id) || []);
              const entry = {
                id: r.id,
                title: r.title,
                shareUrl: r.url,
                passcode: r.password,
                provider: apiPanId(r.provider),
                category: r.category,
              };
              if (Array.isArray(selList) && selList.length) {
                entry.selectedFids = selList.map((f) => ({
                  fid: f.fid,
                  ...(f.fidToken ? { fidToken: f.fidToken } : {}),
                  name: f.name,
                  isDir: Boolean(f.isDir),
                  sizeBytes: Number(f.sizeBytes || 0),
                }));
              }
              return entry;
            }),
            targetProviders,
            targets: effectiveTargets,
            coldBackupGoogle: Boolean(cold),
            coldBackup: Boolean(cold),
            crossDiskBridge: true,
            attachBrandKit: effectiveAttachBk,
            saveToLibrary: true,
            cleanAds: true,
            enforceXunleiKeywordDir: true,
            async: plan.hasCross || picked.length > 3,
          };
          if (bridgeCacheMode && ['smart', 'staged_disk', 'zero_disk'].includes(bridgeCacheMode)) {
            reqBody.bridgeCacheMode = bridgeCacheMode;
          }
          if (Number.isFinite(Number(bridgeDiskThresholdGb)) && Number(bridgeDiskThresholdGb) >= 0.5) {
            reqBody.bridgeDiskThresholdGb = Number(bridgeDiskThresholdGb);
          }
          if (targetAccountIds && Object.keys(targetAccountIds).length) {
            reqBody.targetAccountIds = targetAccountIds;
          }
          const xlGuard = await ensureXunleiPublishReady({
            targets: targetProviders,
            targetAccountIds: reqBody.targetAccountIds || {},
          });
          if (!xlGuard.proceed) return;
          if (xlGuard.allowUnconfiguredXunleiKeyword) {
            reqBody.allowUnconfiguredXunleiKeyword = true;
          }
          const res = await post('/discover/relay', reqBody, { timeout: 300000, allowFail: true });
          showRelayResult(res, picked, plan);
          if (clearSelection) {
            mem.selected.clear();
            renderResults();
          }
          ctx.refreshTasks();
          okDone = true;
        } catch (err) {
          toastError(err, '智能双轨同步失败');
        }
      });
      return okDone;
    }

    async function doRelay(btn) {
      let picked = mem.results.filter((r) => mem.selected.has(r.id));
      if (picked.some((r) => r.needsResolve && !r.url)) {
        const batchRes = await resolveBatchItems(picked, btn);
        if (batchRes.wafTripped && !batchRes.resolvedItems.length) return;
        picked = batchRes.resolvedItems;
        if (!picked.length) return;
      }
      const { ready } = syncReadyTargets();
      mem.targets = readChecks(dockEl, 'relay-target');
      const effectiveCold = Boolean(ready.googleGroup && dockEl.querySelector('[data-cold]')?.checked);
      const bkBox = dockEl.querySelector('[data-attach-brand-kit]');
      const attachBk = bkBox ? Boolean(bkBox.checked) : undefined;
      const selectedAllIds = [...mem.targets, ...(effectiveCold ? ['google'] : [])];
      const targetAccountIds = buildTargetAccountIds(selectedAllIds, mem.targetAccountIds, ready.allGroups);
      await submitRelay(picked, mem.targets, effectiveCold, btn, { clearSelection: true, attachBrandKit: attachBk, targetAccountIds });
    }

    function openSingleRelayModal(r) {
      const { ready, effectiveCold } = syncReadyTargets();
      let localTargets = [...mem.targets];
      if (!localTargets.length && ready.relayGroups.length) {
        const roomy = ready.relayGroups.filter((g) => !g.lowSpace);
        localTargets = (roomy.length ? roomy : ready.relayGroups).slice(0, 2).map((g) => g.id);
      }
      let localCold = effectiveCold;
      let localAccMap = { ...mem.targetAccountIds };
      let localPickedFiles = [...(mem.selectedFilesMap.get(r.id) || [])];
      let localBridgeCfg = normalizeBridgeSettings(state.bridgeSettings);
      let localBridgeMode = ''; // 空表示跟随全局配置，非空表示本次任务临时切换
      const bk = getBrandKitSummary(state.brandKit);
      let localAttachBk = mem.attachBrandKitOverride !== null ? mem.attachBrandKitOverride : bk.relayDefault;
      const initialPlan = analyzeDualTrack([r], localTargets, Boolean(ready.googleGroup && localCold));
      const initialSelAll = [...localTargets, ...(ready.googleGroup && localCold ? ['google'] : [])];
      const isLarge = Number(r.sizeBytes || 0) > LARGE_SHARE_BYTES;

      const pickedBoxHtml = () => {
        if (localPickedFiles.length) {
          const sum = summarizeSelectedFiles(localPickedFiles);
          return `<div class="share-scope-bar active">
            ${icon('folderScan', 'sm')}
            <div style="flex:1;min-width:0">
              <b>精准转存模式 · ${esc(sum.text)}</b>
              <div class="tiny muted ellipsis">${esc(localPickedFiles.map((f) => f.name).join('、'))}</div>
            </div>
            <button type="button" class="btn xs" data-single-inspect>${icon('folderScan', 'sm')}调整文件</button>
            <button type="button" class="btn xs ghost" data-single-clear-files>改回整链</button>
          </div>`;
        }
        return `<div class="share-scope-bar ${isLarge ? 'warn' : ''}">
          ${icon(isLarge ? 'alert' : 'folderScan', 'sm')}
          <div style="flex:1;min-width:0">
            <b>${isLarge ? '整链合集超过 20 GB，强烈建议先精准勾选目标文件' : '当前范围：转存整个分享链接'}</b>
            <div class="tiny muted">${isLarge ? '避免搬运整个超大合集，点右侧按钮打开目录树只挑所需文件' : '也可展开分享目录树，精准挑选其中的单个或多个文件转存'}</div>
          </div>
          ${r.url ? `<button type="button" class="btn xs ${isLarge ? 'warn' : 'secondary'}" data-single-inspect>${icon('folderScan', 'sm')}选文件转存</button>` : ''}
        </div>`;
      };

      const activeBridgeMode = () => localBridgeMode || localBridgeCfg.bridgeCacheMode;
      let modalClosed = false;

      openModal({
        title: `智能双轨转存 · ${r.title.slice(0, 32)}`,
        icon: 'route',
        wide: true,
        body: `
          <div class="list-row" style="padding:10px 12px;border:1px solid var(--line);border-radius:var(--radius)">
            <div class="file-ico c-${esc(catInfo(r.category).id)}">${icon(catInfo(r.category).icon)}</div>
            <div style="min-width:0">
              <div class="row" style="gap:6px;flex-wrap:wrap"><span class="row-title">${esc(r.title)}</span>${sizeBadgeHtml(r)}</div>
              <div class="row-meta">${r.provider ? panTag(r.provider) : ''}${r.password ? `<span class="mono">提取码 ${esc(r.password)}</span>` : ''}</div>
            </div>
          </div>
          <div class="mt-s" data-single-scope>${pickedBoxHtml()}</div>
          <div class="row between mt">
            <div class="section-label" style="margin:0">${icon('route', 'sm')}选择已在线的目标网盘（同盘秒转 · 异构双模并发）</div>
            ${ready.unconfiguredCount > 0 ? `<button type="button" class="btn xs ghost" data-single-go-pool>${icon('plus', 'sm')}前往号池添加更多网盘</button>` : ''}
          </div>
          <div class="stack mt-s" data-single-targets>
            ${readyTargetPicker(ready.relayGroups, { name: 'single-relay-target', checked: localTargets, emptyActionAct: 'single-go-pool' })}
            ${ready.googleGroup ? `
              <label class="target target-ready${ready.googleGroup.lowSpace ? ' is-low-space' : ''}" style="--pan-c:${ready.googleGroup.pan.color}" title="同时冷备到 Google Drive 大空间（保原目录结构 · 自动清理残留）">
                <input type="checkbox" data-single-cold ${localCold ? 'checked' : ''}/><span class="pan-dot">${icon('snow', 'sm')}</span>
                <span class="target-meta"><span class="target-name">顺手冷备到 Google Drive 大空间</span><span class="target-sub mono${ready.googleGroup.lowSpace ? ' is-low-space' : ''}">${esc(ready.googleGroup.subText)}</span></span>
                ${icon('check', 'tick')}
              </label>` : ''}
            <div data-single-schedule>${accountScheduleHtml(ready.allGroups, initialSelAll, localAccMap, { attrName: 'data-single-acc' })}</div>
            ${ready.totalReadyPans > 0 ? `
              <label class="target" title="生成公开分享链前自动附带已启用的群二维码 / 海报 / 说明卡">
                <input type="checkbox" data-single-brand-kit ${localAttachBk ? 'checked' : ''}/><span class="pan-dot" style="--pan-c:var(--accent)">${icon('paperclip', 'sm')}</span><span>附带品牌配套件（二维码 / 海报${bk.enabledAssetsCount ? ` · 已配 ${bk.enabledAssetsCount} 件` : ''}）</span>${icon('check', 'tick')}
              </label>` : ''}
          </div>
          <div class="mt" data-single-plan>${ready.totalReadyPans > 0 ? dualTrackHtml(initialPlan, localBridgeCfg, localBridgeMode) : ''}</div>
          <div class="bridge-quick-pill mt-s" data-single-bridge-bar>
            <div class="bqp-info">
              <span class="bqp-ico">${icon('hardDrive', 'sm')}</span>
              <span class="bqp-text">当前跨盘策略：<b data-bqp-summary></b></span>
              <span class="badge plain accent" data-bqp-override hidden>本次切换</span>
            </div>
            <div class="bqp-actions">
              <div class="seg bqp-seg" role="group" aria-label="本次跨盘缓存模式快速切换">
                ${BRIDGE_MODES.map((bm) => `<button type="button" data-single-bmode="${esc(bm.id)}" aria-pressed="${activeBridgeMode() === bm.id}" title="${esc(bm.desc)}">${esc(bm.short)}</button>`).join('')}
              </div>
              <button type="button" class="btn xs ghost" data-single-edit-bridge title="前往 06 系统设置修改整包暂存上限与自定义缓存目录">${icon('sliders', 'sm')}修改上限</button>
            </div>
          </div>`,
        foot: `<button type="button" class="btn ghost" data-close>取消</button><button type="button" class="btn primary" data-go-relay ${initialPlan.valid ? '' : 'disabled'}>${icon('route', 'sm')}立即开始双轨同步</button>`,
        onMount: (m, close) => {
          const goPool = () => { close(); ctx.navigate('pool', { section: 'pool-accounts-section' }); };
          const scopeSlot = m.querySelector('[data-single-scope]');
          const refreshScope = () => { if (scopeSlot) scopeSlot.innerHTML = pickedBoxHtml(); };
          const syncBridgeCapsule = () => {
            const effMode = activeBridgeMode();
            const sumEl = m.querySelector('[data-bqp-summary]');
            if (sumEl) sumEl.textContent = formatBridgeStrategyText(localBridgeCfg, effMode);
            const ovEl = m.querySelector('[data-bqp-override]');
            if (ovEl) ovEl.hidden = !(localBridgeMode && localBridgeMode !== localBridgeCfg.bridgeCacheMode);
            m.querySelectorAll('[data-single-bmode]').forEach((btn) => {
              btn.setAttribute('aria-pressed', String(btn.dataset.singleBmode === effMode));
            });
            const plan = analyzeDualTrack([r], localTargets, localCold);
            const planSlot = m.querySelector('[data-single-plan]');
            if (planSlot) planSlot.innerHTML = ready.totalReadyPans > 0 ? dualTrackHtml(plan, localBridgeCfg, localBridgeMode) : '';
          };
          syncBridgeCapsule();

          if (!state.bridgeSettings) {
            bridgeSettingsApi.get().then((res) => {
              const norm = normalizeBridgeSettings(res);
              state.bridgeSettings = norm;
              localBridgeCfg = norm;
              if (!modalClosed) syncBridgeCapsule();
            }).catch(() => {});
          }

          m.addEventListener('click', (e) => {
            if (e.target.closest('[data-single-go-pool], [data-act="single-go-pool"]')) goPool();
            else if (e.target.closest('[data-single-edit-bridge]')) {
              close();
              ctx.navigate('settings', { drawer: 'engine', section: 'bridge-cache-policy-section', toastTitle: '已打开智能跨盘缓存策略' });
            } else if (e.target.closest('[data-single-bmode]')) {
              const btn = e.target.closest('[data-single-bmode]');
              const next = btn.dataset.singleBmode || '';
              localBridgeMode = next === localBridgeCfg.bridgeCacheMode ? '' : next;
              syncBridgeCapsule();
            } else if (e.target.closest('[data-single-inspect]')) {
              openInspectorForResult(r, {
                mode: 'picker',
                onUpdated: (files) => {
                  localPickedFiles = [...files];
                  refreshScope();
                },
              });
            } else if (e.target.closest('[data-single-clear-files]')) {
              localPickedFiles = [];
              mem.selectedFilesMap.delete(r.id);
              renderResults();
              refreshScope();
            }
          });
          const syncSinglePlan = (e) => {
            if (e?.target?.matches?.('[data-single-acc]')) {
              localAccMap[e.target.dataset.singleAcc] = e.target.value;
            }
            localTargets = readChecks(m, 'single-relay-target');
            localCold = Boolean(ready.googleGroup && m.querySelector('[data-single-cold]')?.checked);
            localAttachBk = Boolean(m.querySelector('[data-single-brand-kit]')?.checked);
            const plan = analyzeDualTrack([r], localTargets, localCold);
            const planSlot = m.querySelector('[data-single-plan]');
            if (planSlot) planSlot.innerHTML = ready.totalReadyPans > 0 ? dualTrackHtml(plan, localBridgeCfg, localBridgeMode) : '';
            const schedSlot = m.querySelector('[data-single-schedule]');
            if (schedSlot && !e?.target?.matches?.('[data-single-acc]')) {
              const selAll = [...localTargets, ...(localCold ? ['google'] : [])];
              schedSlot.innerHTML = accountScheduleHtml(ready.allGroups, selAll, localAccMap, { attrName: 'data-single-acc' });
            }
            const goBtn = m.querySelector('[data-go-relay]');
            if (goBtn) goBtn.disabled = !plan.valid;
          };
          m.addEventListener('change', syncSinglePlan);
          m.querySelector('[data-go-relay]').addEventListener('click', async (e) => {
            mem.targets = [...localTargets];
            mem.targetsTouched = true;
            mem.cold = localCold;
            mem.targetAccountIds = { ...localAccMap };
            const selAll = [...localTargets, ...(localCold ? ['google'] : [])];
            const targetAccountIds = buildTargetAccountIds(selAll, localAccMap, ready.allGroups);
            const ok = await submitRelay([r], localTargets, localCold, e.currentTarget, {
              clearSelection: false,
              attachBrandKit: localAttachBk,
              targetAccountIds,
              overrideSelectedFiles: localPickedFiles,
              bridgeCacheMode: localBridgeMode || '',
              bridgeDiskThresholdGb: localBridgeCfg.bridgeDiskThresholdGb,
            });
            if (ok) close();
          });
        },
        onClose: () => { modalClosed = true; },
      });
    }

    function showRelayResult(res, items, plan) {
      const list = asList(res, 'results', 'items');
      const taskId = pick(res, 'taskId', 'task.id', 'jobId');
      const trackSummary = [
        plan?.hasSame ? `同盘秒转：${plan.sameNames.join('、')}` : '',
        plan?.hasCross ? `跨盘零落盘内存流式：${plan.crossNames.join('、')}` : '',
      ].filter(Boolean).join(' ｜ ');

      if (res && (res.queued || (taskId && !list.length))) {
        mem.lastRelayNotice = {
          title: `已提交 ${items.length} 项智能双轨同步任务`,
          taskId: taskId ? String(taskId) : '',
          detail: trackSummary ? `${trackSummary}；可前往「上传加工」实时查看 源盘秒转 → 内存哈希/流式拉取 → 异构目标盘直传 → 释放内存/零残留 → 产出多盘链接 全程进度与落盘峰值。` : '任务已进入队列执行，可前往「上传加工」实时追踪跨盘进度。',
        };
        renderRelayBanner();
        toast('已加入智能双轨同步队列', trackSummary || `任务 ${taskId || ''} 正在后台执行`, 'ok', 4800);
        return;
      }

      if (!list.length) {
        const msg = pick(res, 'message', 'error') || `${items.length} 项已提交`;
        if (res && res.ok === false) {
          toast('同步未完成', msg, 'warn', 5200);
          return;
        }
        mem.lastRelayNotice = {
          title: `已提交 ${items.length} 项同步任务`,
          taskId: taskId ? String(taskId) : '',
          detail: trackSummary || msg,
        };
        renderRelayBanner();
        toast('已提交批量同步', msg, 'ok', 5200, {
          action: { label: '查看实时进度', onClick: () => ctx.openTasksDrawer && ctx.openTasksDrawer({ filter: 'active', highlightTaskId: taskId ? String(taskId) : '' }) },
        });
        ctx.openTasksDrawer && ctx.openTasksDrawer({ filter: 'active', highlightTaskId: taskId ? String(taskId) : '' });
        return;
      }

      const normalizeSubOutcomes = (entry) => {
        const out = [];
        const pushOne = (provKey, sl) => {
          if (!sl || typeof sl !== 'object') return;
          const pid = sl.provider || sl.targetProvider || provKey;
          if (!pid) return;
          const sOk = sl.ok !== undefined ? Boolean(sl.ok) : (!sl.error && !['failed', 'error'].includes(String(sl.status || '').toLowerCase()));
          const rawPeak = sl.localDiskPeakBytes ?? sl.diskPeakBytes;
          out.push({
            provider: pid,
            ok: sOk,
            mode: sl.mode || sl.track || (sl.bridged ? 'bridge' : ''),
            transferMode: String(sl.transferMode || ''),
            localDiskPeakBytes: rawPeak !== undefined && rawPeak !== null && Number.isFinite(Number(rawPeak)) ? Number(rawPeak) : null,
            shareUrl: pick(sl, 'shareUrl', 'newShareUrl', 'share.shareUrl', 'remotePath', 'url') || '',
            passcode: pick(sl, 'passcode', 'share.passcode') || '',
            message: pick(sl, 'message', 'error', 'code') || '',
          });
        };
        if (entry?.perProvider && typeof entry.perProvider === 'object') {
          if (Array.isArray(entry.perProvider)) entry.perProvider.forEach((sl) => pushOne('', sl));
          else Object.entries(entry.perProvider).forEach(([k, v]) => pushOne(k, v));
        }
        if (!out.length) {
          asList(entry, 'links', 'targetResults', 'outputs', 'results').forEach((sl) => pushOne('', sl));
        }
        return out;
      };

      const itemStates = list.map((x) => {
        const subs = normalizeSubOutcomes(x);
        const subOk = subs.filter((s) => s.ok).length;
        const subFail = subs.filter((s) => !s.ok).length;
        const partial = Boolean(x.partial || x.status === 'partial' || (subOk > 0 && subFail > 0));
        const allOk = !partial && subFail === 0 && x.ok !== false && !x.error;
        const tm = transferModeInfo(x.transferMode || subs.find((s) => s.transferMode)?.transferMode || '');
        const rawPeak = x.localDiskPeakBytes ?? subs.find((s) => s.localDiskPeakBytes !== null)?.localDiskPeakBytes;
        const peakBytes = rawPeak !== undefined && rawPeak !== null && Number.isFinite(Number(rawPeak)) ? Number(rawPeak) : null;
        return { x, subs, subOk, subFail, partial, allOk, tm, peakBytes };
      });
      const fullOkCount = itemStates.filter((s) => s.allOk).length;
      const partialCount = itemStates.filter((s) => s.partial).length;
      const failCount = itemStates.length - fullOkCount - partialCount;
      const hasAnyIssue = partialCount > 0 || failCount > 0 || res?.status === 'partial' || res?.partial === true;
      const summaryHeadline = hasAnyIssue
        ? `智能双轨同步完成（部分网盘失败 · 全成功 ${fullOkCount} / 部分 ${partialCount} / 失败 ${failCount}）`
        : `智能双轨同步完成 · 全部成功 ${fullOkCount}/${list.length}`;

      mem.lastRelayNotice = {
        title: summaryHeadline,
        taskId: taskId ? String(taskId) : '',
        detail: hasAnyIssue
          ? '部分目标网盘同步失败，请查看弹窗内逐网盘失败原因或前往「上传加工」队列重试。'
          : (trackSummary || '已自动聚合多盘链接至资料库，可前往资料库复制多盘推广文案。'),
      };
      renderRelayBanner();
      openModal({
        title: summaryHeadline,
        icon: hasAnyIssue ? 'alert' : 'route',
        wide: true,
        body: `
          ${hasAnyIssue ? `<div class="notice warn mb-s">${icon('alert')}<div><b>部分目标网盘同步未成功：</b>下方已逐网盘列出真实状态与失败原因，绝不掩盖失败目标盘。</div></div>` : ''}
          ${plan ? `<div class="mb-s">${dualTrackHtml(plan)}</div>` : ''}
          <div class="list mt-s">${itemStates.map(({ x, subs, subOk, subFail, partial, allOk, tm, peakBytes }, i) => {
            const bkAttached = asList(x, 'brandKitAttached', 'attachedBrandKit');
            const url = pick(x, 'shareUrl', 'newShareUrl', 'share.shareUrl', 'link') || '';
            const pwd = pick(x, 'passcode', 'share.passcode') || '';
            const multiHtml = subs.length
              ? `<div class="provider-outcomes mt-s">${subs.map((sl) => {
                  const pName = panInfo(sl.provider).short;
                  const copyVal = sl.shareUrl && /^https?:\/\//i.test(sl.shareUrl) ? (sl.shareUrl + (sl.passcode ? ` 提取码：${sl.passcode}` : '')) : '';
                  const reason = sl.message || (sl.ok ? '已同步' : '同步失败');
                  const stm = transferModeInfo(sl.transferMode);
                  const modeTag = stm ? stm.short : (sl.mode === 'bridge' ? '跨盘' : '');
                  return `<span class="prov-outcome ${sl.ok ? 'ok' : 'bad'}" title="${esc(`${pName}：${sl.ok ? '成功' : '失败'} - ${reason}`)}">
                    <i class="po-dot" aria-hidden="true"></i>
                    <b>${esc(pName)}：${sl.ok ? '成功' : '失败'}</b>
                    ${sl.ok && modeTag ? `<span class="po-mode">${esc(modeTag)}</span>` : ''}
                    ${!sl.ok ? `<span class="po-reason">${esc(reason.slice(0, 64))}${reason.length > 64 ? '…' : ''}</span>` : ''}
                    ${sl.ok && copyVal ? `<button type="button" class="po-copy" data-copy="${esc(copyVal)}" title="复制 ${esc(pName)} 链接" aria-label="复制链接">${icon('copy', 'sm')}</button>` : ''}
                  </span>`;
                }).join('')}</div>`
              : '';
            const itemBadge = allOk
              ? badge(subs.length > 1 ? `全部成功 ${subs.length} 盘` : '已换链', 'ok')
              : partial
                ? badge(`部分成功 ${subOk}/${subs.length}`, 'warn')
                : badge('同步失败', 'danger');
            return `<div class="list-row">
              <div class="file-ico">${icon(allOk ? 'okCircle' : partial ? 'alert' : 'xCircle')}</div>
              <div style="min-width:0">
                <div class="row" style="gap:6px;flex-wrap:wrap">
                  <span class="row-title">${esc(pick(x, 'title') || items[i]?.title || '资源')}</span>
                  ${tm ? badge(tm.label, `${tm.cls} plain`) : ''}
                  ${peakBytes !== null ? `<span class="badge plain muted mono">本机落盘峰值 ${esc(fmtBytes(peakBytes))}</span>` : ''}
                </div>
                <div class="row-meta">${x.provider ? panTag(x.provider) : ''}${url ? `<span class="mono ellipsis" style="max-width:360px">${esc(url)}</span>` : ''}${pwd ? `<span class="mono">提取码 ${esc(pwd)}</span>` : ''}${bkAttached.length ? `<span class="badge accent plain">${icon('paperclip', 'sm')}已附带 ${bkAttached.length} 件品牌件</span>` : ''}${!allOk && !subs.length ? `<span style="color:var(--danger)">${esc(x.message || x.error || '未完成')}</span>` : ''}</div>
                ${multiHtml}
              </div>
              <div class="row-side">${itemBadge}${url ? `<button type="button" class="icon-btn sm bare" data-copy="${esc(url + (pwd ? ` 提取码：${pwd}` : ''))}" title="复制新链接" aria-label="复制新链接">${icon('copy', 'sm')}</button>` : ''}</div>
            </div>`;
          }).join('')}</div>`,
        foot: `<button type="button" class="btn ghost" data-close>关闭</button><button type="button" class="btn secondary" data-go-queue>${icon('activity', 'sm')}打开实时任务中心</button><button type="button" class="btn primary" data-go-lib>${icon('library', 'sm')}前往资料库</button>`,
        onMount: (m, close) => {
          m.addEventListener('click', async (e) => {
            const c = e.target.closest('[data-copy]');
            if (c) { await copyText(c.dataset.copy); toast('已复制', '', 'ok', 1600); }
          });
          m.querySelector('[data-go-queue]').addEventListener('click', () => {
            close();
            ctx.openTasksDrawer && ctx.openTasksDrawer({ filter: 'all', highlightTaskId: mem.lastRelayNotice?.taskId || '' });
          });
          m.querySelector('[data-go-lib]').addEventListener('click', () => { close(); ctx.navigate('library'); });
        },
      });
    }

    async function toVault(btn) {
      const items = mem.results.filter((r) => mem.selected.has(r.id) && r.url);
      if (!items.length) return;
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

    /** 批量导入外部网盘链（支持 JSON/CSV/TXT → 自动识别 6 核心盘 vs 7+ 扩展盘 → 批量测活 → 勾选存活核心盘一键异步转存换链入库） */
    function openExternalImportModal() {
      const { ready, effectiveCold } = syncReadyTargets();
      let fmt = 'auto';
      let filterTab = 'all';
      let parsedItems = [];
      let detectedFormat = '';
      let manifestSchema = '';
      let dedupedCount = 0;
      let parseError = '';
      const selectedIds = new Set();
      let localTargets = [...mem.targets];
      if (!localTargets.length && ready.relayGroups.length) {
        const roomy = ready.relayGroups.filter((g) => !g.lowSpace);
        localTargets = (roomy.length ? roomy : ready.relayGroups).slice(0, 2).map((g) => g.id);
      }
      let localCold = effectiveCold;
      let localAccMap = { ...mem.targetAccountIds };
      const bk = getBrandKitSummary(state.brandKit);
      let localAttachBk = mem.attachBrandKitOverride !== null ? mem.attachBrandKitOverride : bk.relayDefault;

      openModal({
        title: '批量导入外部网盘链 · 测活与一键换链',
        icon: 'importIco',
        wide: true,
        body: `
          <div class="stack" style="gap:12px">
            <div class="notice">
              ${icon('importIco')}
              <div>支持粘贴或导入 <b>JSON</b>（兼容 <code>intel-bureau-netdisk-manifest/v1</code> 与通用数组）、<b>CSV</b> 或 <b>TXT 混排文本</b>；自动区分 <b>6 核心盘（可转存换链）</b> 与 <b>7 扩展盘（仅免登测活）</b>，严保 Base62 大小写与移动云盘 <code>#/</code> 路由。</div>
            </div>
            <div class="ext-import-bar">
              <div class="seg" data-ext-fmt role="tablist" aria-label="导入格式">
                <button type="button" role="tab" data-f="auto" aria-pressed="true">自动识别</button>
                <button type="button" role="tab" data-f="json" aria-pressed="false">JSON</button>
                <button type="button" role="tab" data-f="csv" aria-pressed="false">CSV</button>
                <button type="button" role="tab" data-f="text" aria-pressed="false">TXT 混排</button>
              </div>
              <div class="row" style="gap:6px">
                <input type="file" accept=".json,.csv,.txt,.md" data-ext-file hidden />
                <button type="button" class="btn sm ghost" data-ext-pick-file>${icon('folder', 'sm')}从文件读取</button>
                <button type="button" class="btn sm secondary" data-ext-parse>${icon('search', 'sm')}解析链接列表</button>
                <button type="button" class="btn sm ghost" data-ext-clear>清空</button>
              </div>
            </div>
            <textarea class="textarea mono" rows="5" data-ext-input placeholder="粘贴 JSON（intel-bureau-netdisk-manifest/v1 或数组）/ CSV / TXT 混排文本，例如：&#10;Python 自动化课件&#10;https://pan.quark.cn/s/AbCdEf12 提取码：8899&#10;https://www.123592.com/s/XyZ987-ab"></textarea>
            <div data-ext-stage></div>
          </div>`,
        foot: `
          <div class="ext-import-foot-meta" data-ext-foot-meta>粘贴内容并点击「解析链接列表」开始</div>
          <button type="button" class="btn ghost" data-close>取消</button>
          <button type="button" class="btn secondary" data-ext-check disabled>${icon('activity', 'sm')}一键批量测活</button>
          <button type="button" class="btn primary" data-ext-relay disabled>${icon('route', 'sm')}一键转存换链入库</button>`,
        onMount: (m, close) => {
          const inputEl = m.querySelector('[data-ext-input]');
          const fileEl = m.querySelector('[data-ext-file]');
          const stageEl = m.querySelector('[data-ext-stage]');
          const footMetaEl = m.querySelector('[data-ext-foot-meta]');
          const checkBtn = m.querySelector('[data-ext-check]');
          const relayBtn = m.querySelector('[data-ext-relay]');

          const isAliveStatus = (st) => {
            if (String(st || '').toLowerCase() === 'needs_pwd') return false;
            return linkStatus(st).cls === 'ok';
          };

          const getSelectedCoreItems = () => parsedItems.filter((it) => it.isCore && selectedIds.has(it.id));

          const renderStage = () => {
            const coreItems = parsedItems.filter((it) => it.isCore);
            const extItems = parsedItems.filter((it) => !it.isCore);
            const aliveItems = parsedItems.filter((it) => isAliveStatus(it.status));
            const aliveCoreItems = coreItems.filter((it) => isAliveStatus(it.status));
            const deadItems = parsedItems.filter((it) => linkStatus(it.status).cls === 'danger');
            const selectedCore = getSelectedCoreItems();
            const plan = analyzeDualTrack(selectedCore, localTargets, Boolean(ready.googleGroup && localCold));

            if (checkBtn) checkBtn.disabled = parsedItems.length === 0;
            if (relayBtn) {
              relayBtn.disabled = selectedCore.length === 0 || !plan.valid;
              relayBtn.innerHTML = `${icon('route', 'sm')}${selectedCore.length ? `一键转存换链入库 (${selectedCore.length} 条)` : '一键转存换链入库'}`;
            }

            if (footMetaEl) {
              if (!parsedItems.length) {
                footMetaEl.textContent = parseError || '粘贴内容并点击「解析链接列表」开始';
              } else {
                const segs = [`已选核心盘 ${selectedCore.length}/${coreItems.length} 条`];
                if (extItems.length) segs.push(`扩展盘仅测活 ${extItems.length} 条`);
                if (aliveCoreItems.length) segs.push(`存活核心盘 ${aliveCoreItems.length} 条`);
                footMetaEl.textContent = segs.join(' · ');
              }
            }

            if (parseError && !parsedItems.length) {
              stageEl.innerHTML = `<div class="notice warn">${icon('alert')}<div>${esc(parseError)}</div></div>`;
              return;
            }
            if (!parsedItems.length) {
              stageEl.innerHTML = '';
              return;
            }

            const visible = parsedItems.filter((it) => {
              if (filterTab === 'core') return it.isCore;
              if (filterTab === 'extended') return !it.isCore;
              if (filterTab === 'alive') return isAliveStatus(it.status);
              return true;
            });

            const fmtTag = manifestSchema ? manifestSchema : (detectedFormat ? detectedFormat.toUpperCase() : 'AUTO');

            stageEl.innerHTML = `
              <div class="stack" style="gap:10px">
                <div class="ext-import-bar">
                  <div class="ext-import-stats">
                    <span class="badge accent plain">${icon('layers', 'sm')}共解析 ${parsedItems.length} 条 · ${esc(fmtTag)}</span>
                    <span class="badge ok plain">6 核心盘可转存 ${coreItems.length}</span>
                    <span class="badge muted plain">扩展盘仅测活 ${extItems.length}</span>
                    ${aliveItems.length ? `<span class="badge ok plain">存活 ${aliveItems.length}</span>` : ''}
                    ${deadItems.length ? `<span class="badge danger plain">失效 ${deadItems.length}</span>` : ''}
                    ${dedupedCount > 0 ? `<span class="badge muted plain">已去重 ${dedupedCount}</span>` : ''}
                  </div>
                  <div class="row" style="gap:6px;flex-wrap:wrap">
                    <div class="seg" data-ext-filter role="tablist" aria-label="列表筛选">
                      <button type="button" role="tab" data-flt="all" aria-pressed="${filterTab === 'all'}">全部 (${parsedItems.length})</button>
                      <button type="button" role="tab" data-flt="core" aria-pressed="${filterTab === 'core'}">核心盘 (${coreItems.length})</button>
                      <button type="button" role="tab" data-flt="extended" aria-pressed="${filterTab === 'extended'}">扩展盘 (${extItems.length})</button>
                      <button type="button" role="tab" data-flt="alive" aria-pressed="${filterTab === 'alive'}">存活 (${aliveItems.length})</button>
                    </div>
                  </div>
                </div>

                <div class="ext-import-bar">
                  <div class="row" style="gap:6px;flex-wrap:wrap">
                    <button type="button" class="btn xs secondary" data-ext-sel-alive ${aliveCoreItems.length ? '' : 'disabled'}>${icon('okCircle', 'sm')}勾选存活核心盘 (${aliveCoreItems.length})</button>
                    <button type="button" class="btn xs ghost" data-ext-sel-core ${coreItems.length ? '' : 'disabled'}>全选核心盘</button>
                    <button type="button" class="btn xs ghost" data-ext-sel-none ${selectedIds.size ? '' : 'disabled'}>清空勾选</button>
                  </div>
                  ${extItems.length ? `<button type="button" class="btn xs ghost" data-ext-save-extended title="将扩展盘链接直接去重归集到 03 资料库（仅存档测活，不走号池转存）">${icon('library', 'sm')}归集扩展盘到资料库 (${extItems.length})</button>` : ''}
                </div>

                <div class="list ext-import-list">
                  ${visible.length ? visible.map((it) => {
                    const checked = it.isCore && selectedIds.has(it.id);
                    const href = safeHttpUrl(it.url);
                    const isDead = linkStatus(it.status).cls === 'danger';
                    const sizeStr = it.sizeText || (it.sizeBytes > 0 ? fmtBytes(it.sizeBytes) : '');
                    const tagsPreview = (it.tags || []).slice(0, 3);
                    return `
                      <div class="list-row ${checked ? 'selected' : ''} ${it.isCore ? '' : 'is-extended'} ${isDead ? 'is-dead' : ''}" data-ext-id="${esc(it.id)}">
                        <div class="row nowrap" style="gap:8px">
                          ${it.isCore
                            ? checkbox({ checked, attrs: `data-ext-pick="${esc(it.id)}"`, label: `选择转存 ${it.title}` })
                            : `<span class="badge muted plain" title="扩展网盘仅支持免登录测活与资料库归集，不支持号池转存换链">${icon('activity', 'sm')}</span>`}
                        </div>
                        <div style="min-width:0;flex:1">
                          <div class="row" style="gap:6px;flex-wrap:wrap">
                            <span class="row-title" title="${esc(it.title)}">${esc(it.title)}</span>
                            ${it.isCore
                              ? '<span class="badge ok plain">核心盘 · 可转存换链</span>'
                              : '<span class="badge muted plain">扩展盘 · 仅测活</span>'}
                            ${sizeStr ? `<span class="badge plain muted mono">${esc(sizeStr)}</span>` : ''}
                            ${tagsPreview.map((tg) => `<span class="badge plain accent">${esc(tg)}</span>`).join('')}
                          </div>
                          <div class="row-meta">
                            ${panTag(it.provider)}
                            ${it.passcode ? `<span class="mono">提取码 ${esc(it.passcode)}</span>` : ''}
                            ${it.source ? `<span>来源 ${esc(it.source)}</span>` : ''}
                            ${href ? `<span class="mono ellipsis" style="max-width:260px" title="${esc(href)}">${esc(href.replace(/^https?:\/\//i, ''))}</span>` : ''}
                          </div>
                        </div>
                        <div class="row-side">
                          ${statusBadge(it.status)}
                          <button type="button" class="icon-btn sm bare" data-ext-copy="${esc(it.id)}" title="复制链接" aria-label="复制链接">${icon('copy', 'sm')}</button>
                          ${href ? `<a class="icon-btn sm bare" href="${esc(href)}" target="_blank" rel="noopener noreferrer" title="打开分享页" aria-label="打开分享页">${icon('link', 'sm')}</a>` : ''}
                          <button type="button" class="icon-btn sm bare" data-ext-rm="${esc(it.id)}" title="移除该条" aria-label="移除该条">${icon('close', 'sm')}</button>
                        </div>
                      </div>`;
                  }).join('') : `<div style="padding:20px;text-align:center" class="small muted">当前筛选条件下暂无链接</div>`}
                </div>

                ${coreItems.length ? `
                  <div class="stack" style="gap:8px;padding-top:4px;border-top:1px solid var(--line)">
                    <div class="row between">
                      <div class="section-label" style="margin:0">${icon('route', 'sm')}转存换链目标号池（提交时启用 async 队列 + 自动入库 + 广告清洗）</div>
                      ${ready.unconfiguredCount > 0 ? `<button type="button" class="btn xs ghost" data-ext-go-pool>${icon('plus', 'sm')}前往号池添加网盘</button>` : ''}
                    </div>
                    ${readyTargetPicker(ready.relayGroups, { name: 'ext-relay-target', checked: localTargets, emptyActionAct: 'ext-go-pool', compact: true })}
                    ${ready.googleGroup ? `
                      <label class="target target-ready${ready.googleGroup.lowSpace ? ' is-low-space' : ''}" style="--pan-c:${ready.googleGroup.pan.color}">
                        <input type="checkbox" data-ext-cold ${localCold ? 'checked' : ''}/><span class="pan-dot">${icon('snow', 'sm')}</span>
                        <span class="target-meta"><span class="target-name">顺手冷备 Google Drive</span><span class="target-sub mono">${esc(ready.googleGroup.subText)}</span></span>
                        ${icon('check', 'tick')}
                      </label>` : ''}
                    <div data-ext-schedule>${accountScheduleHtml(ready.allGroups, [...localTargets, ...(ready.googleGroup && localCold ? ['google'] : [])], localAccMap, { attrName: 'data-ext-acc' })}</div>
                    ${ready.totalReadyPans > 0 ? `
                      <label class="target" title="生成公开分享链前自动附带已启用的群二维码 / 海报 / 说明卡">
                        <input type="checkbox" data-ext-brand-kit ${localAttachBk ? 'checked' : ''}/><span class="pan-dot" style="--pan-c:var(--accent)">${icon('paperclip', 'sm')}</span><span>附带品牌配套件${bk.enabledAssetsCount ? ` · 已配 ${bk.enabledAssetsCount} 件` : ''}</span>${icon('check', 'tick')}
                      </label>` : ''}
                    ${ready.totalReadyPans > 0 && selectedCore.length ? dualTrackHtml(plan, state.bridgeSettings) : ''}
                  </div>` : ''}
              </div>`;
          };

          const runParse = () => {
            const raw = inputEl.value.trim();
            if (!raw) {
              parsedItems = [];
              selectedIds.clear();
              parseError = '请先粘贴内容或从本地文件读取';
              renderStage();
              return;
            }
            const res = parseExternalLinksInput(raw, fmt);
            detectedFormat = res.detectedFormat || '';
            manifestSchema = res.manifestSchema || '';
            dedupedCount = Number(res.dedupedCount || 0);
            parsedItems = Array.isArray(res.items) ? res.items : [];
            parseError = res.ok ? '' : (res.error || '未能识别到有效网盘链接');
            selectedIds.clear();
            for (const it of parsedItems) {
              if (it.isCore) selectedIds.add(it.id);
            }
            filterTab = 'all';
            renderStage();
            if (res.ok) {
              toast('链接解析完成', `共 ${parsedItems.length} 条（6 核心盘 ${res.coreCount} 条 · 扩展盘仅测活 ${res.extendedCount} 条）`, 'ok', 2800);
            }
          };

          m.querySelector('[data-ext-fmt]').addEventListener('click', (e) => {
            const b = e.target.closest('[data-f]');
            if (!b) return;
            fmt = b.dataset.f;
            m.querySelectorAll('[data-ext-fmt] [data-f]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
            if (inputEl.value.trim()) runParse();
          });

          m.querySelector('[data-ext-pick-file]').addEventListener('click', () => fileEl.click());
          fileEl.addEventListener('change', async () => {
            const f = fileEl.files && fileEl.files[0];
            if (!f) return;
            inputEl.value = await f.text();
            runParse();
          });
          m.querySelector('[data-ext-parse]').addEventListener('click', runParse);
          m.querySelector('[data-ext-clear]').addEventListener('click', () => {
            inputEl.value = '';
            fileEl.value = '';
            parsedItems = [];
            selectedIds.clear();
            parseError = '';
            detectedFormat = '';
            manifestSchema = '';
            dedupedCount = 0;
            renderStage();
          });

          stageEl.addEventListener('click', async (e) => {
            const fltBtn = e.target.closest('[data-flt]');
            if (fltBtn) {
              filterTab = fltBtn.dataset.flt;
              renderStage();
              return;
            }
            if (e.target.closest('[data-ext-sel-alive]')) {
              selectedIds.clear();
              parsedItems.filter((it) => it.isCore && isAliveStatus(it.status)).forEach((it) => selectedIds.add(it.id));
              renderStage();
              return;
            }
            if (e.target.closest('[data-ext-sel-core]')) {
              selectedIds.clear();
              parsedItems.filter((it) => it.isCore && linkStatus(it.status).cls !== 'danger').forEach((it) => selectedIds.add(it.id));
              renderStage();
              return;
            }
            if (e.target.closest('[data-ext-sel-none]')) {
              selectedIds.clear();
              renderStage();
              return;
            }
            if (e.target.closest('[data-ext-go-pool], [data-act="ext-go-pool"]')) {
              close();
              ctx.navigate('pool', { section: 'pool-accounts-section' });
              return;
            }
            const saveExtBtn = e.target.closest('[data-ext-save-extended]');
            if (saveExtBtn) {
              const extList = parsedItems.filter((it) => !it.isCore && linkStatus(it.status).cls !== 'danger');
              if (!extList.length) {
                toast('暂无可归集的非失效扩展盘链接', '', 'warn', 2400);
                return;
              }
              await busy(saveExtBtn, async () => {
                try {
                  const impRes = await post('/library/import', {
                    items: extList.map((it) => ({
                      title: it.title,
                      category: it.category || '',
                      tags: it.tags || [],
                      aliases: it.aliases || [],
                      summary: it.summary || '',
                      meta: it.meta || {},
                      links: [{ shareUrl: it.url, passcode: it.passcode, provider: it.apiProvider, status: it.status }],
                    })),
                  }, { timeout: 60000 });
                  toast(
                    '扩展盘归集入库完成',
                    `新增 ${impRes.added ?? impRes.importedCount ?? 0} 条 · 合并 ${impRes.merged ?? impRes.mergedCount ?? 0} 条 · 跳过 ${impRes.skipped ?? 0} 条`,
                    'ok',
                    3800
                  );
                } catch (err) {
                  toastError(err, '扩展盘归集失败');
                }
              });
              return;
            }
            const copyBtn = e.target.closest('[data-ext-copy]');
            if (copyBtn) {
              const it = parsedItems.find((x) => x.id === copyBtn.dataset.extCopy);
              if (it) {
                await copyText(it.passcode ? `${it.title}\n${it.url}\n提取码：${it.passcode}` : `${it.title}\n${it.url}`);
                toast('已复制链接', panInfo(it.provider).name, 'ok', 1600);
              }
              return;
            }
            const rmBtn = e.target.closest('[data-ext-rm]');
            if (rmBtn) {
              const id = rmBtn.dataset.extRm;
              parsedItems = parsedItems.filter((x) => x.id !== id);
              selectedIds.delete(id);
              renderStage();
            }
          });

          stageEl.addEventListener('change', (e) => {
            const t = e.target;
            if (t.matches('[data-ext-pick]')) {
              const id = t.dataset.extPick;
              t.checked ? selectedIds.add(id) : selectedIds.delete(id);
              renderStage();
            } else if (t.name === 'ext-relay-target') {
              localTargets = readChecks(stageEl, 'ext-relay-target');
              renderStage();
            } else if (t.matches('[data-ext-cold]')) {
              localCold = Boolean(ready.googleGroup && t.checked);
              renderStage();
            } else if (t.matches('[data-ext-acc]')) {
              localAccMap[t.dataset.extAcc] = t.value;
            } else if (t.matches('[data-ext-brand-kit]')) {
              localAttachBk = t.checked;
            }
          });

          checkBtn.addEventListener('click', () => busy(checkBtn, async () => {
            if (!parsedItems.length) return;
            parsedItems.forEach((it) => { it.status = 'checking'; });
            renderStage();
            ctx.pulse({ kind: 'check', strength: 3 });
            try {
              const res = await post('/discover/check-links', {
                links: parsedItems.map((it) => ({ url: it.url, shareUrl: it.url, passcode: it.passcode })),
                concurrency: 5,
              }, { timeout: 180000 });
              const list = asList(res, 'results', 'items', 'checks');
              let aliveCount = 0;
              let aliveCoreCount = 0;
              let deadCount = 0;
              parsedItems.forEach((it, idx) => {
                const hit = list[idx] || list.find((x) => (x.url || x.shareUrl) === it.url);
                if (hit) {
                  it.status = pick(hit, 'status', 'checkStatus') ?? (hit.alive === true ? 'alive' : hit.alive === false ? 'dead' : 'unknown');
                  const sb = Number(pick(hit, 'sizeBytes', 'bytes') ?? 0);
                  if (Number.isFinite(sb) && sb > 0) it.sizeBytes = sb;
                  const st = sanitizeText(pick(hit, 'sizeText', 'size_text') || '', 40);
                  if (st) it.sizeText = st;
                  else if (it.sizeBytes > 0) it.sizeText = fmtBytes(it.sizeBytes);
                  const fc = Number(pick(hit, 'fileCount', 'rootItemsCount') ?? 0);
                  if (Number.isFinite(fc) && fc > 0) it.fileCount = fc;
                  const dt = pick(hit, 'updatedAt', 'publishedAt');
                  if (dt) it.updatedAt = sanitizeText(String(dt), 48);
                } else {
                  it.status = 'unknown';
                }
                if (isAliveStatus(it.status)) {
                  aliveCount += 1;
                  if (it.isCore) aliveCoreCount += 1;
                } else if (linkStatus(it.status).cls === 'danger') {
                  deadCount += 1;
                }
              });
              // 测活完成后智能自动勾选所有存活核心盘，自动剔除死链
              selectedIds.clear();
              parsedItems.filter((it) => it.isCore && isAliveStatus(it.status)).forEach((it) => selectedIds.add(it.id));
              renderStage();
              toast(
                '批量测活完成',
                `共 ${parsedItems.length} 条：存活 ${aliveCount} 条（已自动勾选 ${aliveCoreCount} 条存活核心盘），失效 ${deadCount} 条`,
                deadCount > 0 && aliveCount === 0 ? 'warn' : 'ok',
                4200
              );
            } catch (err) {
              parsedItems.forEach((it) => { if (it.status === 'checking') it.status = 'error'; });
              renderStage();
              toastError(err, '批量测活失败');
            }
          }));

          relayBtn.addEventListener('click', () => busy(relayBtn, async () => {
            const picked = getSelectedCoreItems().filter((it) => linkStatus(it.status).cls !== 'danger');
            if (!picked.length) {
              toast('请至少勾选 1 条非失效的核心 6 盘链接', '扩展盘仅支持免登录测活，不能直接走号池转存换链', 'warn', 3400);
              return;
            }
            const plan = analyzeDualTrack(picked, localTargets, Boolean(ready.googleGroup && localCold));
            if (!plan.valid) {
              toast('请先勾选至少 1 个在线目标号池网盘', '', 'warn');
              return;
            }
            mem.targets = [...localTargets];
            mem.targetsTouched = true;
            mem.cold = localCold;
            mem.targetAccountIds = { ...localAccMap };
            const targetProviders = localTargets.map(apiPanId);
            const effectiveTargets = [...targetProviders, ...(ready.googleGroup && localCold ? ['google_drive'] : [])];
            const selAll = [...localTargets, ...(ready.googleGroup && localCold ? ['google'] : [])];
            const targetAccountIds = buildTargetAccountIds(selAll, localAccMap, ready.allGroups);
            const reqBody = {
              items: picked.map((it) => ({
                title: it.title,
                shareUrl: it.url,
                passcode: it.passcode,
                provider: it.apiProvider || apiPanId(it.provider),
                category: it.category || '',
                tags: it.tags || [],
                aliases: it.aliases || [],
                summary: it.summary || '',
                meta: it.meta || {},
              })),
              targetProviders,
              targets: effectiveTargets,
              coldBackupGoogle: Boolean(ready.googleGroup && localCold),
              coldBackup: Boolean(ready.googleGroup && localCold),
              crossDiskBridge: true,
              attachBrandKit: Boolean(localAttachBk),
              saveToLibrary: true,
              cleanAds: true,
              enforceXunleiKeywordDir: true,
              async: true,
            };
            if (targetAccountIds && Object.keys(targetAccountIds).length) {
              reqBody.targetAccountIds = targetAccountIds;
            }
            const xlGuard = await ensureXunleiPublishReady({
              targets: targetProviders,
              targetAccountIds: reqBody.targetAccountIds || {},
            });
            if (!xlGuard.proceed) return;
            if (xlGuard.allowUnconfiguredXunleiKeyword) {
              reqBody.allowUnconfiguredXunleiKeyword = true;
            }
            try {
              const res = await post('/discover/relay', reqBody, { timeout: 60000, allowFail: true });
              close();
              showRelayResult(res, picked, plan);
              ctx.refreshTasks();
            } catch (err) {
              toastError(err, '提交批量转存换链失败');
            }
          }));

          renderStage();
        },
      });
    }

    /* ---------- 事件 ---------- */
    el.querySelector('[data-form="search"]').addEventListener('submit', (e) => { e.preventDefault(); doSearch(); });
    el.querySelector('[data-auto-check]').addEventListener('change', (e) => { mem.autoCheck = e.target.checked; });
    el.querySelector('[data-prioritize-lib]').addEventListener('change', (e) => { mem.prioritizeLibrary = e.target.checked; });

    const off = delegate(el, {
      'import-external': openExternalImportModal,
      sources: () => openSourcesModal({ onChange: loadSources }),
      'go-pool': () => ctx.navigate('pool'),
      'go-demo': () => ctx.navigate('settings', { drawer: 'engine', toastTitle: '已打开演示数据与引擎设置' }),
      'go-queue': () => ctx.openTasksDrawer && ctx.openTasksDrawer({ filter: 'active', highlightTaskId: mem.lastRelayNotice?.taskId || '' }),
      'go-lib': () => ctx.navigate('library'),
      'dismiss-banner': () => { mem.lastRelayNotice = null; renderRelayBanner(); },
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
      'resolve-one': async (b) => {
        const r = mem.results.find((x) => x.id === b.dataset.rid);
        if (r) await resolveOneItem(r, b);
      },
      'load-next-page': async (b) => {
        const sid = b.dataset.sourceId;
        if (sid) await loadNextPage(sid, b);
      },
      'inspect-share': async (b) => {
        let r = mem.results.find((x) => x.id === b.dataset.rid);
        if (!r) return;
        if (r.needsResolve && !r.url) {
          const res = await resolveOneItem(r, b);
          if (!res.ok) return;
          r = res.item;
        }
        openInspectorForResult(r, { mode: 'standalone' });
      },
      'clear-picked-files': (b) => {
        const id = b.dataset.rid;
        if (id && mem.selectedFilesMap.has(id)) {
          mem.selectedFilesMap.delete(id);
          renderResults();
          toast('已恢复整链转存', '', 'ok', 1600);
        }
      },
      'relay-one': async (b) => {
        let r = mem.results.find((x) => x.id === b.dataset.rid);
        if (!r) return;
        if (r.needsResolve && !r.url) {
          const res = await resolveOneItem(r, b);
          if (!res.ok) return;
          r = res.item;
        }
        openSingleRelayModal(r);
      },
      'to-vault': async (b) => {
        const items = mem.results.filter((r) => mem.selected.has(r.id));
        if (items.some((r) => r.needsResolve && !r.url)) {
          const batchRes = await resolveBatchItems(items, b);
          if (batchRes.wafTripped && !batchRes.resolvedItems.length) return;
        }
        await toVault(b);
      },
      'clear-sel': () => { mem.selected.clear(); renderResults(); },
      copy: async (b) => {
        let r = mem.results.find((x) => x.id === b.dataset.rid);
        if (!r) return;
        if (r.needsResolve && !r.url) {
          const res = await resolveOneItem(r, b);
          if (!res.ok) return;
          r = res.item;
        }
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
        mem.targetsTouched = true;
        updateDockDualTrack();
      } else if (t.matches('[data-cold]')) {
        mem.cold = t.checked;
        updateDockDualTrack();
      } else if (t.matches('[data-dock-acc]')) {
        mem.targetAccountIds[t.dataset.dockAcc] = t.value;
      } else if (t.matches('[data-attach-brand-kit]')) {
        mem.attachBrandKitOverride = t.checked;
      }
    });

    const onKey = (e) => {
      if (e.key === '/' && !/input|textarea|select/i.test(document.activeElement?.tagName || '')) { e.preventDefault(); input.focus(); }
    };
    document.addEventListener('keydown', onKey);
    const offVault = ctx.bus.on('vault', () => renderDock());
    const offBk = ctx.bus.on('brandkit', () => renderDock());
    const offPool = ctx.bus.on('pool', () => renderDock());
    const offBridge = ctx.bus.on('bridge:settings', () => renderDock());
    const offDiscoverProgress = ctx.bus.on('discover:progress', handleDiscoverProgress);

    renderRelayBanner();
    renderResults();
    loadSources();
    if (!mem.query && window.innerWidth > 900) setTimeout(() => input.focus({ preventScroll: true }), 80);

    return {
      unmount() {
        stopRadarTimer();
        off();
        offVault();
        offBk();
        offPool();
        offBridge();
        offDiscoverProgress();
        document.removeEventListener('keydown', onKey);
      },
      refresh() { loadSources(); },
    };
  },
};
