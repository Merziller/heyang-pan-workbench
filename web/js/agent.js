/**
 * 禾杨云盘工坊 · 真 AI Agent 领航驾驶舱
 * 实时呈现 SSE agent.event：思考中 → 调用真实工具（工具名 + 入参）→ 工具真实回执（可折叠）→ 最终回复
 * 执行完成后自动刷新左侧工作舱数据。
 */
import { get, post, del, asList } from './api.js';
import { icon } from './icons.js';
import { esc, toast, toastError, openModal, copyText } from './ui.js';
import { pick, fmtRel, uid, agentToolInfo } from './domain.js';
import { persist } from './store.js';

const QUICK = [
  {
    icon: 'rocket',
    label: '一键全自动：搜盘转存+推聚合站+写文案',
    text: '帮我一键搜索 Python 自动化课件、转存分享、推聚合网页并生成小红书与 QQ 群推广文案',
    highlight: true,
  },
  { icon: 'activity', text: '巡检全部网盘空间与死链' },
  { icon: 'search', text: '搜 Python 自动化课件并测活' },
  { icon: 'layers', text: '帮我智能整理云盘根目录散落文件' },
  { icon: 'broom', text: '清理临时转存区' },
  { icon: 'flame', text: '开启热文件夹边传边删循环腾空间' },
  { icon: 'upload', text: '扫描下载目录上传夸克+GDrive冷备并清源' },
  { icon: 'wand', text: '为资料库最新 5 份资料生成小红书风格爆款推广文案' },
];

const TOOL_NAME = {
  auto_monetize_pipeline: '一键全自动变现流水线',
  search_resources: '全网搜盘检索',
  check_links: '免登录批量测活',
  inspect_share_tree: '钻取分享目录树',
  manage_sources: '聚合搜索源管理',
  get_bridge_policy: '跨盘缓存策略查询',
  update_bridge_policy: '跨盘缓存策略更新',
  get_folder_sizes: '网盘目录体积统计',
  probe_pool_accounts: '多盘号池探活巡检',
  list_tasks: '任务队列查询',
  retry_failed_task: '失败盘增量补跑',
  update_library_item: '资料库维护与死链清理',
  heal_library_item: '资料库死链一键补链',
  list_cloud_files: '在线云盘目录浏览',
  share_cloud_files: '已有文件建链入库',
  list_push_targets: '外部推送站点查询',
  push_to_external_site: '推送至外部聚合站',
  relay_to_pool: '号池转存换链',
  scan_local_folder: '扫描本地目录',
  clean_local_ads: '本地广告安全清洗',
  ingest_local_upload: '本地加工上传',
  merge_video_series: '多集视频合成',
  list_library: '查询资料库',
  check_library_health: '资料库健康巡检',
  generate_promo_copy: '生成爆款推广文案',
  render_platform_promo: '7大平台高定排版文案',
  pool_overview: '号池总览',
  cleanup_temp_space: '清理临时转存区',
  toggle_hotfolder: '热文件夹开关',
  set_local_cleanup_policy: '本地删源策略',
  watch_and_cycle_folder: '边传边删循环接管',
  batch_rename_cloud_files: '云端批量重命名',
  organize_cloud_folder: '云端目录智能整理',
  move_cloud_files: '云端文件归类移动',
  configure_brand_kit: '品牌配套件配置',
  batch_attach_brand_kit: '云端批量附带品牌件',
  send_test_notification: '多渠道通知测试',
  export_backup_summary: '备份快照摘要',
};

const PROMO_PLATFORM_LABELS = {
  xiaohongshu: '小红书种草文案',
  xhs: '小红书种草文案',
  wechat: '微信朋友圈 / 群推文案',
  wx: '微信朋友圈 / 群推文案',
  qq: 'QQ 群直达文案',
  qq_group: 'QQ 群直达文案',
  zhihu: '知乎专栏文案',
  bilibili: 'B 站简介 / 置顶文案',
  bili: 'B 站简介 / 置顶文案',
  tieba: '贴吧顶楼合集文案',
  weibo: '微博话题短推文案',
};

function detectPromoCodeBlock(langRaw, bodyText) {
  const lang = String(langRaw || '').trim().toLowerCase();
  if (/^promo(?:$|[-_:](.+)$)/i.test(lang)) {
    const suffix = lang.replace(/^promo[-_:]?/i, '').trim();
    const label = PROMO_PLATFORM_LABELS[suffix] || (suffix ? `推广文案 · ${suffix}` : '成品推广文案');
    return { isPromo: true, label };
  }
  // 兜底识别：无语言名或 text/txt/copy/markdown 围栏，且内容包含典型推广文案特征（网盘链接 + 话题/提取码/领取引导）
  if (!lang || /^(text|txt|plain|copy|markdown|md)$/.test(lang)) {
    const hasCloudUrl = /https?:\/\/(?:pan\.quark\.cn|pan\.baidu\.com|drive\.uc\.cn|pan\.xunlei\.com|www\.alipan\.com|yun\.139\.com)/i.test(bodyText);
    const hasPromoCue = /(#[^\s#]{2,}|提取码|领取通道|核心卖点|夸克网盘|百度网盘|转存|合集|收藏)/i.test(bodyText);
    if (hasCloudUrl && hasPromoCue && bodyText.trim().length >= 36) {
      const guessLabel = /小红书/.test(bodyText)
        ? '小红书种草文案'
        : /朋友圈|微信/.test(bodyText)
          ? '微信朋友圈 / 群推文案'
          : /QQ群|群友/.test(bodyText)
            ? 'QQ 群直达文案'
            : /知乎/.test(bodyText)
              ? '知乎专栏文案'
              : /B站|三连/.test(bodyText)
                ? 'B 站简介 / 置顶文案'
                : '成品推广文案';
      return { isPromo: true, label: guessLabel };
    }
  }
  return { isPromo: false, label: '' };
}

/** 极简 Markdown（先转义后渲染，安全；内置成品推广文案卡片一键复制） */
function mdLite(src) {
  const text = String(src || '');
  const blocks = text.split(/```/);
  return blocks.map((part, i) => {
    if (i % 2 === 1) {
      const nlIdx = part.indexOf('\n');
      const firstLine = nlIdx >= 0 ? part.slice(0, nlIdx).trim() : '';
      const hasLangLine = nlIdx >= 0 && /^[a-zA-Z0-9_\-:\u4e00-\u9fa5]{1,36}$/.test(firstLine);
      const langRaw = hasLangLine ? firstLine : '';
      const body = (hasLangLine ? part.slice(nlIdx + 1) : part).replace(/\n$/, '');
      const promo = detectPromoCodeBlock(langRaw, body);
      if (promo.isPromo) {
        const cleanBody = body.trim();
        const chars = cleanBody.replace(/\s+/g, '').length;
        return `<div class="promo-copy-card" data-promo-card>
          <div class="promo-copy-head">
            <div class="row" style="gap:6px;min-width:0">
              <span class="promo-copy-ico">${icon('wand', 'sm')}</span>
              <span class="promo-copy-tag">${esc(promo.label)}</span>
              <span class="badge plain muted mono">${chars} 字</span>
            </div>
            <button type="button" class="btn xs primary" data-copy-promo>${icon('copy', 'sm')}一键复制推广文案</button>
          </div>
          <div class="promo-copy-body" data-promo-body>${esc(cleanBody)}</div>
        </div>`;
      }
      return `<pre class="code">${esc(body)}</pre>`;
    }
    // 剥离模型偶发输出的伪 HTML 标签（如 <badge>、<escape>），仅保留文字
    const lines = esc(part.replace(/<\/?[a-zA-Z][\w-]*(?:\s[^<>]*)?>/g, '')).split(/\n/);
    let html = '';
    let list = null;
    let tableRows = [];
    const inline = (s) => s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/(^|[\s（(])(https?:\/\/[^\s<）)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
    const flushTable = () => {
      if (!tableRows.length) return;
      const cells = (row) => row.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
      const head = cells(tableRows[0]);
      const hasSep = tableRows.length > 1 && /^[\s|:-]+$/.test(tableRows[1]);
      const body = (hasSep ? tableRows.slice(2) : tableRows.slice(1)).map(cells);
      html += `<div class="tbl-wrap md-tbl"><table class="tbl"><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>${body.length ? `<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody>` : ''}</table></div>`;
      tableRows = [];
    };
    for (const raw of lines) {
      const line = raw.trimEnd();
      if (/^\|.+\|$/.test(line.trim())) {
        if (list) { html += `</${list}>`; list = null; }
        tableRows.push(line.trim());
        continue;
      }
      flushTable();
      const ul = line.match(/^\s*[-*•]\s+(.*)$/);
      const ol = line.match(/^\s*\d+[.)、]\s+(.*)$/);
      const h = line.match(/^#{1,4}\s+(.*)$/);
      if (ul || ol) {
        const tag = ul ? 'ul' : 'ol';
        if (list !== tag) { if (list) html += `</${list}>`; html += `<${tag}>`; list = tag; }
        html += `<li>${inline((ul || ol)[1])}</li>`;
        continue;
      }
      if (list) { html += `</${list}>`; list = null; }
      if (h) html += `<div class="md-h">${inline(h[1])}</div>`;
      else if (line.trim()) html += `<p>${inline(line)}</p>`;
    }
    flushTable();
    if (list) html += `</${list}>`;
    return html;
  }).join('');
}

function stringify(v, max = 4000) {
  if (v === undefined) return '';
  let s;
  try { s = typeof v === 'string' ? v : JSON.stringify(v, null, 2); } catch { s = String(v); }
  return s.length > max ? `${s.slice(0, max)}\n…（已截断）` : s;
}

function normType(raw) {
  const t = String(raw || '').toLowerCase();
  if (/think|reason|plan/.test(t)) return 'thinking';
  if (/tool_?call|call|invoke|action/.test(t) && !/result/.test(t)) return 'tool_call';
  if (/result|observation|tool_?output|tool_?response/.test(t)) return 'tool_result';
  if (/answer|final|reply|message|assistant|content/.test(t)) return 'answer';
  if (/error|fail/.test(t)) return 'error';
  if (/done|end|complete|finish/.test(t)) return 'done';
  if (/start|begin/.test(t)) return 'start';
  return t || 'info';
}

/** 规整 agent.event */
function normEvent(d) {
  const type = normType(pick(d, 'type', 'kind', 'event', 'phase', 'stage'));
  return {
    key: String(pick(d, 'id', 'eventId', 'seq') ?? ''),
    type,
    sessionId: pick(d, 'sessionId', 'session_id', 'session.id'),
    runId: pick(d, 'runId', 'run_id', 'turnId'),
    tool: pick(d, 'tool', 'toolName', 'name', 'function', 'tool.name', 'call.name'),
    args: pick(d, 'args', 'arguments', 'input', 'params', 'tool.args', 'call.arguments'),
    result: pick(d, 'result', 'output', 'observation', 'data', 'response'),
    ok: d.ok !== false && !d.error && !(d.result && typeof d.result === 'object' && d.result.ok === false),
    summary: pick(d, 'summary', 'brief'),
    text: pick(d, 'content', 'text', 'message', 'answer', 'delta', 'thought', 'error'),
    ms: pick(d, 'durationMs', 'elapsedMs', 'latencyMs'),
    model: pick(d, 'model'),
    isDelta: d.delta !== undefined && d.content === undefined && d.answer === undefined,
  };
}

export function mountCockpit(el, ctx) {
  let sessionId = persist.get('heyang-pan.agentSession', '') || '';
  let turns = [];
  let running = false;
  let current = null;
  let config = null;
  const api = { running: false };

  el.innerHTML = `
    <div class="ck-head">
      <div class="ck-title">
        <span class="ck-mark">${icon('agent')}</span>
        <div style="min-width:0">
          <div class="ck-name">AI 领航驾驶舱</div>
          <div class="ck-model" data-model><span class="led"></span>正在探测模型…</div>
        </div>
      </div>
      <div class="ck-actions">
        <button type="button" class="icon-btn sm bare" data-ck="new" title="新对话" aria-label="新对话">${icon('plus', 'sm')}</button>
        <button type="button" class="icon-btn sm bare" data-ck="history" title="历史会话" aria-label="历史会话">${icon('clock', 'sm')}</button>
        <button type="button" class="icon-btn sm bare" data-ck="settings" title="模型配置" aria-label="模型配置">${icon('sliders', 'sm')}</button>
        <button type="button" class="icon-btn sm bare hide-mobile" data-ck="full" title="全屏 / 还原" aria-label="全屏 / 还原">${icon('maximize', 'sm')}</button>
        <button type="button" class="icon-btn sm bare" data-ck="close" title="收起驾驶舱" aria-label="收起驾驶舱">${icon('panelClose', 'sm')}</button>
      </div>
    </div>
    <div class="ck-quick-wrap" data-quick-wrap>
      <button type="button" class="ck-quick-arrow prev" data-quick-nav="-1" title="向左滑动快捷指令" aria-label="向左滑动快捷指令" hidden>${icon('chevronLeft', 'sm')}</button>
      <div class="ck-quick" data-quick role="region" aria-label="快捷指令">
        ${QUICK.map((q) => `<button type="button" class="chip${q.highlight ? ' primary' : ''}" data-quick-text="${esc(q.text)}" title="${esc(q.text)}">${icon(q.icon)}<span>${esc(q.label || q.text)}</span></button>`).join('')}
      </div>
      <button type="button" class="ck-quick-arrow next" data-quick-nav="1" title="向右滑动快捷指令" aria-label="向右滑动快捷指令" hidden>${icon('chevronRight', 'sm')}</button>
    </div>
    <div class="ck-stream" data-stream aria-live="polite"></div>
    <form class="ck-composer" data-composer>
      <textarea name="msg" rows="1" placeholder="下达指令，如：搜 Excel 函数课件并测活" aria-label="指令输入"></textarea>
      <button type="submit" class="btn primary ck-send" aria-label="发送">${icon('send', 'sm')}</button>
    </form>
    <div class="ck-foot muted tiny">Agent 只调用工坊真实工具；私密隔舱数据绝不经由 Agent 外发</div>`;

  const streamEl = el.querySelector('[data-stream]');
  const quickWrap = el.querySelector('[data-quick-wrap]');
  const quickEl = el.querySelector('[data-quick]');
  const prevQuickBtn = el.querySelector('[data-quick-nav="-1"]');
  const nextQuickBtn = el.querySelector('[data-quick-nav="1"]');
  const ta = el.querySelector('textarea[name=msg]');
  const sendBtn = el.querySelector('.ck-send');

  /* ---------- 快捷指令条横滑与箭头状态 ---------- */
  function syncQuickArrows() {
    if (!quickEl || !quickWrap) return;
    const maxScroll = Math.max(0, quickEl.scrollWidth - quickEl.clientWidth);
    const scrollable = maxScroll > 2;
    const canLeft = scrollable && quickEl.scrollLeft > 2;
    const canRight = scrollable && quickEl.scrollLeft < maxScroll - 2;
    quickWrap.classList.toggle('scrollable', scrollable);
    quickWrap.classList.toggle('can-left', canLeft);
    quickWrap.classList.toggle('can-right', canRight);
    if (prevQuickBtn) prevQuickBtn.hidden = !canLeft;
    if (nextQuickBtn) nextQuickBtn.hidden = !canRight;
  }

  let dragState = null;
  let suppressQuickClickUntil = 0;

  if (quickWrap && quickEl) {
    // 鼠标悬浮滚轮横向滚动（覆盖整个快捷栏区域，包含左右箭头区）
    quickWrap.addEventListener('wheel', (e) => {
      if (quickEl.scrollWidth <= quickEl.clientWidth + 1) return;
      const absY = Math.abs(e.deltaY);
      const absX = Math.abs(e.deltaX);
      if (absY > 0 || absX > 0) {
        e.preventDefault();
        const delta = absY >= absX ? e.deltaY * 1.2 : e.deltaX;
        quickEl.scrollLeft += delta;
        syncQuickArrows();
      }
    }, { passive: false });

    // 鼠标按住轻微拖拽横向滑动（区分拖拽与点击）
    quickEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || quickEl.scrollWidth <= quickEl.clientWidth + 1) return;
      dragState = { id: e.pointerId, startX: e.clientX, startLeft: quickEl.scrollLeft, moved: false };
    });
    quickEl.addEventListener('pointermove', (e) => {
      if (!dragState || e.pointerId !== dragState.id) return;
      const dx = e.clientX - dragState.startX;
      if (!dragState.moved && Math.abs(dx) > 5) {
        dragState.moved = true;
        quickEl.classList.add('dragging');
        try { quickEl.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
      }
      if (dragState.moved) {
        e.preventDefault();
        quickEl.scrollLeft = dragState.startLeft - dx;
        syncQuickArrows();
      }
    });
    const finishDrag = (e) => {
      if (!dragState || (e && e.pointerId !== undefined && e.pointerId !== dragState.id)) return;
      if (dragState.moved) {
        suppressQuickClickUntil = Date.now() + 200;
        try { quickEl.releasePointerCapture(dragState.id); } catch { /* 忽略 */ }
      }
      quickEl.classList.remove('dragging');
      dragState = null;
    };
    quickEl.addEventListener('pointerup', finishDrag);
    quickEl.addEventListener('pointercancel', finishDrag);

    // 左右微滚动按钮
    quickWrap.addEventListener('click', (e) => {
      const nav = e.target.closest('[data-quick-nav]');
      if (!nav) return;
      const dir = Number(nav.dataset.quickNav) || 1;
      quickEl.scrollBy({ left: dir * 220, behavior: 'smooth' });
    });

    quickEl.addEventListener('scroll', syncQuickArrows, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => syncQuickArrows());
      ro.observe(quickEl);
    }
    window.addEventListener('resize', syncQuickArrows, { passive: true });
  }

  /* ---------- 模型信息 ---------- */
  async function loadConfig() {
    const m = el.querySelector('[data-model]');
    try {
      const r = await get('/agent/config');
      config = (r && r.config) || r || {};
      const provider = pick(config, 'providerPreset', 'provider') || 'magpie';
      const activeSlot = config.profiles && config.profiles[provider];
      const base = String((activeSlot && activeSlot.baseUrl) ?? pick(config, 'baseUrl', 'base_url') ?? '').trim();
      const model = String((activeSlot && activeSlot.model) || pick(config, 'model', 'activeModel', 'resolvedModel') || '').trim();
      const label = provider === 'magpie'
        ? '本机 Magpie :3425'
        : provider === 'heyangai'
          ? '禾杨 AI 网关'
          : provider === 'byok'
            ? '自带密钥'
            : (base ? base.replace(/^https?:\/\//, '').slice(0, 28) : '未配置通道');
      const conn = activeSlot && typeof activeSlot.connected === 'boolean'
        ? activeSlot.connected
        : pick(config, 'connected', 'online', 'reachable', 'status.ok');

      if (!base || !model) {
        const missingTxt = !base ? '未填接口地址' : '未选定模型';
        m.innerHTML = `<span class="led warn"></span><span class="ellipsis">${esc(missingTxt)} · ${esc(label)}</span>`;
        m.title = '请前往「06 系统设置 → AI 领航副驾驶」填写接口地址、选定具体模型并保存';
        return;
      }

      if (conn === true) {
        m.innerHTML = `<span class="led on"></span><span class="ellipsis">${esc(model)} · ${esc(label)}</span>`;
        m.title = '模型已连通就绪';
        return;
      }

      if (conn === false) {
        m.innerHTML = `<span class="led warn"></span><span class="ellipsis">${esc(model)} · ${esc(label)}</span>`;
        m.title = '模型暂未连通，可在系统设置页调整配置';
        return;
      }

      // connected === null / undefined（尚未测试）：绝不误亮绿灯，先呈中性态再异步轻量探测
      m.innerHTML = `<span class="led"></span><span class="ellipsis">${esc(model)} · ${esc(label)}（待探测）</span>`;
      m.title = '尚未测试连通性，正在轻量探测模型状态…';
      get('/agent/probe', { readonly: '1' }, { timeout: 15000, allowFail: true }).then((pr) => {
        const ok = Boolean(pr && pr.ok !== false);
        const resolvedModel = String(pick(pr, 'selectedModel', 'model', 'activeModel', 'resolvedModel') || model || '').trim();
        const modelsList = asList(pr, 'models', 'availableModels');
        const modelFound = pr?.modelExists !== false && (!modelsList.length || !resolvedModel || modelsList.includes(resolvedModel));
        const led = m.querySelector('.led');
        const txtEl = m.querySelector('.ellipsis');
        if (ok && resolvedModel && modelFound) {
          if (led) led.className = 'led on';
          if (txtEl) txtEl.textContent = `${resolvedModel} · ${label}`;
          m.title = '模型已连通就绪';
        } else if (ok && resolvedModel && !modelFound) {
          if (led) led.className = 'led warn';
          if (txtEl) txtEl.textContent = `${resolvedModel}（未在列表） · ${label}`;
          m.title = pick(pr, 'message') || '网关已连通，但当前选定模型不在返回列表中，请前往设置核对';
        } else {
          if (led) led.className = 'led warn';
          if (txtEl) txtEl.textContent = `${resolvedModel || '未选定模型'} · ${label}`;
          m.title = pick(pr, 'message') || '模型暂未连通，可在系统设置页调整配置';
        }
      }).catch(() => {
        const led = m.querySelector('.led');
        if (led) led.className = 'led warn';
        m.title = '模型探测失败，可在系统设置页测试连通';
      });
    } catch {
      m.innerHTML = `<span class="led off"></span><span>引擎离线 · 未连接工坊服务</span>`;
      m.title = '无法读取 AI 网关配置，请检查工坊服务是否运行';
    }
  }

  /* ---------- 渲染 ---------- */
  function welcome() {
    return `<div class="ck-welcome">
      <div class="ck-welcome-mark">${icon('bot', 'xl')}</div>
      <div class="ck-welcome-title">领航调度官待命</div>
      <div class="muted small">我能直接调用工坊全量 38 项真实工具：一键全自动变现流水线（搜盘测活→跨盘转存入库→推聚合网页→写爆款文案）、目录树钻取、大合集体积统计、号池探活补跑与热文件夹循环接管。</div>
    </div>`;
  }

  function stepHtml(s) {
    const time = s.ms ? `<span class="mono">${(Number(s.ms) / 1000).toFixed(1)}s</span>` : '';
    if (s.type === 'thinking') {
      return `<div class="tl-item thinking"><span class="tl-dot"></span><div class="tl-body"><div class="tl-head">${icon('brain', 'sm')}思考${time}</div>${s.text ? `<div class="tl-text">${esc(stringify(s.text, 1200))}</div>` : ''}</div></div>`;
    }
    if (s.type === 'tool_call') {
      const args = s.args && typeof s.args === 'object' ? Object.entries(s.args).slice(0, 6) : [];
      const cnName = TOOL_NAME[s.tool] || (s.tool ? agentToolInfo(s.tool).label : '');
      return `<div class="tl-item tool"><span class="tl-dot"></span><div class="tl-body">
        <div class="tl-head">${icon('tool', 'sm')}调用工具 <code>${esc(s.tool || 'tool')}</code><span class="muted">${esc(cnName)}</span></div>
        ${args.length ? `<div class="tl-args">${args.map(([k, v]) => `<span class="tl-arg"><b>${esc(k)}</b>${esc(stringify(v, 80).replace(/\s+/g, ' '))}</span>`).join('')}</div>` : s.args ? `<div class="tl-text mono">${esc(stringify(s.args, 300))}</div>` : ''}
      </div></div>`;
    }
    if (s.type === 'tool_result') {
      const summary = s.summary || (typeof s.result === 'string' ? s.result.slice(0, 140) : summarize(s.result));
      return `<div class="tl-item result ${s.ok ? '' : 'bad'}"><span class="tl-dot"></span><div class="tl-body">
        <div class="tl-head">${icon(s.ok ? 'okCircle' : 'xCircle', 'sm')}工具回执${s.tool ? ` <code>${esc(s.tool)}</code>` : ''}${time}</div>
        ${summary ? `<div class="tl-text">${esc(summary)}</div>` : ''}
        ${s.result !== undefined ? `<details class="tl-details"><summary>查看原始回执</summary><pre class="code">${esc(stringify(s.result))}</pre></details>` : ''}
      </div></div>`;
    }
    if (s.type === 'error') {
      return `<div class="tl-item result bad"><span class="tl-dot"></span><div class="tl-body"><div class="tl-head">${icon('alert', 'sm')}执行异常</div><div class="tl-text">${esc(stringify(s.text, 600))}</div></div></div>`;
    }
    return '';
  }

  function summarize(r) {
    if (!r || typeof r !== 'object') return r === undefined ? '' : String(r);
    if (r.message && typeof r.message === 'string') return r.message;
    const parts = [];
    for (const k of ['total', 'count', 'checked', 'alive', 'dead', 'filteredOutCount', 'deletedCount', 'healedCount']) {
      if (typeof r[k] === 'number') parts.push(`${k} ${r[k]}`);
    }
    for (const k of ['items', 'results', 'accounts', 'providers']) {
      if (Array.isArray(r[k])) parts.push(`${r[k].length} 条${k === 'items' ? '结果' : k === 'accounts' ? '账号' : k === 'providers' ? '网盘' : '回执'}`);
    }
    if (r.ok === false) parts.unshift('未成功');
    return parts.join(' · ');
  }

  function turnHtml(t) {
    return `<div class="turn" data-turn="${esc(t.id)}">
      <div class="msg user"><div class="bubble">${esc(t.user)}</div></div>
      ${t.steps.length || t.status === 'running' ? `<div class="tl">${t.steps.map(stepHtml).join('')}${t.status === 'running' && !t.answer ? `<div class="tl-item live"><span class="tl-dot"></span><div class="tl-body"><div class="tl-head">${icon('radar', 'sm')}${t.steps.length ? '继续执行' : '思考中'}<span class="typing"><i></i><i></i><i></i></span></div></div></div>` : ''}</div>` : ''}
      ${t.answer ? `<div class="msg agent"><div class="bubble md">${mdLite(t.answer)}</div><div class="msg-ops"><button class="icon-btn sm bare" data-copy-turn="${esc(t.id)}" title="复制回复" aria-label="复制回复">${icon('copy', 'sm')}</button></div></div>` : ''}
      ${t.status === 'error' && !t.answer ? `<div class="msg agent"><div class="bubble err">${icon('alert', 'sm')} ${esc(t.error || '执行失败')}</div></div>` : ''}
    </div>`;
  }

  function render(scroll = true) {
    streamEl.innerHTML = turns.length ? turns.map(turnHtml).join('') : welcome();
    if (scroll) streamEl.scrollTop = streamEl.scrollHeight;
  }

  function renderTurn(t) {
    const node = streamEl.querySelector(`[data-turn="${CSS.escape(t.id)}"]`);
    const nearBottom = streamEl.scrollHeight - streamEl.scrollTop - streamEl.clientHeight < 120;
    if (!node) { render(); return; }
    node.outerHTML = turnHtml(t);
    if (nearBottom) streamEl.scrollTop = streamEl.scrollHeight;
  }

  function setRunning(v) {
    running = v;
    api.running = v;
    sendBtn.disabled = v;
    el.classList.toggle('running', v);
    ctx.onRunning && ctx.onRunning(v);
  }

  /* ---------- 事件流 ---------- */
  function addStep(t, ev) {
    if (ev.key && t.seen.has(ev.key)) return;
    if (ev.key) t.seen.add(ev.key);
    if (ev.type === 'answer') {
      // 支持增量 delta 与整段答案
      if (ev.text) t.answer = ev.isDelta ? t.answer + String(ev.text) : String(ev.text);
      return;
    }
    if (ev.type === 'done') { finish(t); return; }
    if (ev.type === 'start' || ev.type === 'info') return;
    if (ev.type === 'thinking') {
      const last = t.steps[t.steps.length - 1];
      if (last && last.type === 'thinking' && !ev.key && ev.text && last.text && String(ev.text).startsWith(String(last.text))) { last.text = ev.text; return; }
    }
    t.steps.push(ev);
  }

  function onAgentEvent(d) {
    const ev = normEvent(d || {});
    let t = current;
    if (ev.sessionId && sessionId && ev.sessionId !== sessionId && (!t || t.sessionId !== ev.sessionId)) return;
    if (!t) return;
    if (ev.sessionId && !sessionId) { sessionId = ev.sessionId; persist.set('heyang-pan.agentSession', sessionId); }
    t.sseCount++;
    addStep(t, ev);
    if (ev.type === 'error' && !t.answer) t.error = String(ev.text || '执行失败');
    renderTurn(t);
  }

  function finish(t) {
    if (t.status !== 'running') return;
    t.status = t.error && !t.answer ? 'error' : 'done';
    current = null;
    setRunning(false);
    ctx.setAgentVisual && ctx.setAgentVisual({ active: false });
    renderTurn(t);
    ctx.onFinished && ctx.onFinished();
  }

  async function send(text) {
    const msg = String(text || '').trim();
    if (!msg) return;
    if (running) { toast('Agent 正在执行', '请等待当前指令完成', 'warn'); return; }
    const t = { id: uid(), user: msg, steps: [], answer: '', status: 'running', seen: new Set(), sseCount: 0, sessionId };
    turns.push(t);
    current = t;
    setRunning(true);
    render();
    ctx.setAgentVisual && ctx.setAgentVisual({ active: true, tool: 'agent_plan', label: '意图推演规划', stage: 0 });
    ctx.pulse && ctx.pulse({ source: 'agent', kind: 'agent', stage: 1, strength: 2 });
    try {
      const res = await post('/agent/chat', { message: msg, sessionId: sessionId || undefined, stream: true }, { timeout: 600000 });
      const sid = pick(res, 'sessionId', 'session_id', 'session.id');
      if (sid) { sessionId = sid; t.sessionId = sid; persist.set('heyang-pan.agentSession', sid); }
      // SSE 未送达时，用响应体中的步骤补全时间轴并驱动顶栏画布可视化回放
      const steps = asList(res, 'events', 'steps', 'trace', 'timeline');
      if (steps.length && t.steps.length === 0) {
        steps.forEach((s) => {
          const ne = normEvent(s);
          addStep(t, ne);
          if (ne.type === 'tool_call' && ne.tool && ctx.setAgentVisual) {
            const meta = agentToolInfo(ne.tool);
            ctx.setAgentVisual({ active: true, tool: ne.tool, label: meta.label, stage: meta.stage });
          }
        });
      }
      const answer = pick(res, 'answer', 'reply', 'content', 'message.content', 'final', 'text');
      if (answer && !t.answer) t.answer = typeof answer === 'string' ? answer : stringify(answer);
      if (res && res.ok === false && !t.answer) t.error = pick(res, 'message', 'error') || '执行失败';
    } catch (err) {
      t.error = err.message;
      if (!t.answer) toastError(err, 'Agent 执行失败');
    }
    // 留出窗口接收迟到的 SSE 事件
    setTimeout(() => finish(t), t.answer ? 250 : 900);
  }

  /* ---------- 历史会话 ---------- */
  async function openHistory() {
    let list = [];
    try { list = asList(await get('/agent/sessions'), 'sessions'); } catch (err) { toastError(err, '读取历史会话失败'); return; }
    openModal({
      title: '历史会话',
      icon: 'clock',
      body: list.length ? `<div class="list">${list.map((s) => `<div class="list-row" data-sid="${esc(s.id)}">
        <div class="file-ico">${icon('chat')}</div>
        <div style="min-width:0"><div class="row-title">${esc(pick(s, 'title', 'summary', 'firstMessage') || '未命名会话')}</div><div class="row-meta"><span>${esc(fmtRel(pick(s, 'updatedAt', 'updated_at', 'createdAt')))}</span>${pick(s, 'messageCount') ? `<span>${esc(s.messageCount)} 条消息</span>` : ''}${s.id === sessionId ? '<span class="badge plain accent">当前</span>' : ''}</div></div>
        <div class="row-side"><button class="btn xs" data-open-sid="${esc(s.id)}">继续</button><button class="icon-btn sm bare" data-del-sid="${esc(s.id)}" title="删除" aria-label="删除">${icon('trash', 'sm')}</button></div>
      </div>`).join('')}</div>` : '<div class="empty"><div class="empty-title">暂无历史会话</div></div>',
      onMount: (m, close) => {
        m.addEventListener('click', async (e) => {
          const o = e.target.closest('[data-open-sid]');
          const d = e.target.closest('[data-del-sid]');
          if (o) {
            let s = list.find((x) => String(x.id) === o.dataset.openSid);
            try { const full = await get(`/agent/sessions/${encodeURIComponent(o.dataset.openSid)}`); s = (full && full.session) || full || s; } catch { /* 使用列表数据 */ }
            sessionId = o.dataset.openSid;
            persist.set('heyang-pan.agentSession', sessionId);
            turns = [];
            const msgs = asList(s, 'messages');
            let pending = null;
            for (const mm of msgs) {
              const role = pick(mm, 'role');
              const content = pick(mm, 'content', 'text') || '';
              if (role === 'user') { pending = { id: uid(), user: String(content), steps: [], answer: '', status: 'done', seen: new Set(), sseCount: 0 }; turns.push(pending); }
              else if (role === 'assistant' && pending && content) pending.answer = String(content);
            }
            render();
            close();
            toast('已切换会话', pick(s, 'title') || '', 'ok', 1600);
          }
          if (d) {
            try {
              await del(`/agent/sessions/${encodeURIComponent(d.dataset.delSid)}`);
              if (d.dataset.delSid === sessionId) newSession();
              d.closest('.list-row').remove();
            } catch (err) { toastError(err); }
          }
        });
      },
    });
  }

  function newSession() {
    sessionId = '';
    persist.set('heyang-pan.agentSession', '');
    turns = [];
    current = null;
    setRunning(false);
    ctx.setAgentVisual && ctx.setAgentVisual({ active: false, immediate: true });
    render();
  }

  /* ---------- 交互 ---------- */
  el.querySelector('[data-composer]').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = ta.value;
    ta.value = '';
    autosize();
    send(v);
  });
  const autosize = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(160, ta.scrollHeight)}px`; };
  ta.addEventListener('input', autosize);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); el.querySelector('[data-composer]').requestSubmit(); }
  });
  quickEl.addEventListener('click', (e) => {
    if (Date.now() < suppressQuickClickUntil) {
      e.preventDefault();
      return;
    }
    const b = e.target.closest('[data-quick-text]');
    if (b) send(b.dataset.quickText);
  });
  el.addEventListener('click', async (e) => {
    const promoCopyBtn = e.target.closest('[data-copy-promo]');
    if (promoCopyBtn) {
      const card = promoCopyBtn.closest('[data-promo-card]');
      const text = card?.querySelector('[data-promo-body]')?.textContent || '';
      if (text.trim()) {
        const ok = await copyText(text.trim());
        toast(ok ? '推广文案已复制' : '复制失败', ok ? '可直接粘贴到小红书 / 微信群 / 朋友圈' : '', ok ? 'ok' : 'warn', 2600);
      }
      return;
    }
    const b = e.target.closest('[data-ck]');
    const c = e.target.closest('[data-copy-turn]');
    if (c) {
      const t = turns.find((x) => x.id === c.dataset.copyTurn);
      if (t) { await copyText(t.answer); toast('已复制回复', '', 'ok', 1500); }
      return;
    }
    if (!b) return;
    const act = b.dataset.ck;
    if (act === 'new') newSession();
    if (act === 'history') openHistory();
    if (act === 'settings') {
      ctx.navigate('settings', {
        drawer: 'engine',
        toastTitle: '已打开引擎与 AI 模型配置',
        toastMsg: '可切换本机网关 Magpie / 禾杨 AI 网关 / 自带密钥',
        exitCockpitFull: true,
        closeMobileCockpit: true,
      });
    }
    if (act === 'full') ctx.toggleFull();
    if (act === 'close') ctx.close();
  });

  ctx.bus.on('sse', ({ type, data }) => { if (type === 'agent.event') onAgentEvent(data); });
  ctx.bus.on('agent:config', loadConfig);
  ctx.bus.on('appearance', () => requestAnimationFrame(syncQuickArrows));
  ctx.bus.on('cockpit:layout', ({ full }) => {
    const fb = el.querySelector('[data-ck="full"]');
    if (fb) fb.innerHTML = icon(full ? 'minimize' : 'maximize', 'sm');
    requestAnimationFrame(syncQuickArrows);
    setTimeout(syncQuickArrows, 360);
  });

  render();
  loadConfig();
  requestAnimationFrame(syncQuickArrows);
  setTimeout(syncQuickArrows, 280);

  Object.assign(api, {
    send,
    focus() { ta.focus({ preventScroll: true }); },
    reload() { loadConfig(); },
  });
  return api;
}
