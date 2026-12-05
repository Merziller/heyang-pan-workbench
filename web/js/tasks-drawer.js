/**
 * 禾杨云盘工坊 · 全局「实时任务中心」独立右侧滑出抽屉
 * 无论处于 01~06 哪个工作舱，点击顶栏 HUD「活跃任务 N」或发起转存/上传后均可一键呼出查看实时进度、
 * 执行「补传失败 / 补同步失败」、暂停/继续/重试/取消及查看循环腾空间安全保护回执。
 * 挂载于 document.body（--z-drawer: 80 < --z-modal: 90），三套皮肤 × 明暗双境全适配。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { icon } from './icons.js';
import { esc, delegate, toast, copyText, busy } from './ui.js';
import { isTaskActive } from './domain.js';
import { renderTaskListInto, taskOp, normTask } from './views/ingest.js';

export function createTasksDrawer(ctx) {
  let drawerHost = null;
  let filter = 'all'; // 'active' | 'all' | 'failed'
  let highlightTaskId = '';
  let offTasks = null;
  let offAppear = null;

  const isFailedLike = (raw) => {
    const t = normTask(raw);
    return ['failed', 'error', 'partial', 'partial_success', 'interrupted'].includes(t.status.toLowerCase());
  };

  const skinCodeLabel = () => {
    if (ctx.state.skin === 'depot') return 'OPS-QUEUE';
    if (ctx.state.skin === 'prism') return 'LIVE';
    return 'TASK-HUB';
  };

  const onKey = (e) => {
    if (e.key !== 'Escape' || !drawerHost) return;
    // 若 #modalHost 中存在二级确认弹窗（如取消任务确认），优先由弹窗处理 Escape
    const modalHost = document.getElementById('modalHost');
    if (modalHost && modalHost.childElementCount > 0) return;
    e.stopPropagation();
    close();
  };

  const renderContent = () => {
    if (!drawerHost) return;
    const all = ctx.state.tasks || [];
    const activeList = all.filter(isTaskActive);
    const failedList = all.filter(isFailedLike);
    const list = filter === 'active' ? activeList : filter === 'failed' ? failedList : all;

    const codeEl = drawerHost.querySelector('[data-td-code]');
    if (codeEl) codeEl.textContent = skinCodeLabel();

    const subEl = drawerHost.querySelector('[data-td-sub]');
    if (subEl) {
      subEl.textContent = `进行中 ${activeList.length}${failedList.length ? ` · 待处理 ${failedList.length}` : ''} · 共 ${all.length} 条任务`;
    }

    const filterBtns = drawerHost.querySelectorAll('[data-td-filter]');
    filterBtns.forEach((b) => {
      const f = b.dataset.tdFilter;
      b.setAttribute('aria-pressed', String(f === filter));
      const cnt = f === 'active' ? activeList.length : f === 'failed' ? failedList.length : all.length;
      const lbl = f === 'active' ? '进行中' : f === 'failed' ? '失败 / 部分' : '全部';
      b.textContent = `${lbl} (${cnt})`;
    });

    const bodyEl = drawerHost.querySelector('[data-td-body]');
    if (!bodyEl) return;
    renderTaskListInto(bodyEl, list.slice(0, 100));

    if (highlightTaskId) {
      const target = bodyEl.querySelector(`[data-tid="${CSS.escape(String(highlightTaskId))}"]`);
      if (target) {
        target.classList.add('focus-flash');
        setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 60);
      }
    }
  };

  function close() {
    if (!drawerHost) return;
    document.removeEventListener('keydown', onKey, true);
    if (offTasks) { offTasks(); offTasks = null; }
    if (offAppear) { offAppear(); offAppear = null; }
    const host = drawerHost;
    drawerHost = null;
    highlightTaskId = '';
    host.classList.remove('open');
    setTimeout(() => host.remove(), 220);
  }

  function open(opts = {}) {
    const all = ctx.state.tasks || [];
    const hasActive = all.some(isTaskActive);
    if (opts && opts.filter && ['active', 'all', 'failed'].includes(opts.filter)) {
      filter = opts.filter;
    } else if (!drawerHost) {
      filter = hasActive ? 'active' : 'all';
    }
    highlightTaskId = opts && opts.highlightTaskId ? String(opts.highlightTaskId) : '';

    if (drawerHost) {
      renderContent();
      ctx.refreshTasks && ctx.refreshTasks();
      return;
    }

    // 清理可能正在 220ms 退场过渡中的旧节点，杜绝快速重开出现双重节点
    document.querySelectorAll('.tasks-drawer-backdrop').forEach((n) => n.remove());

    const backdrop = document.createElement('div');
    backdrop.className = 'tasks-drawer-backdrop';
    backdrop.setAttribute('data-tasks-drawer-backdrop', '');
    backdrop.innerHTML = `
      <aside class="tasks-drawer" role="dialog" aria-modal="true" aria-label="实时任务中心">
        <header class="tasks-drawer-head">
          <div class="row between" style="gap:10px;align-items:flex-start">
            <div class="row" style="gap:10px;min-width:0;flex:1">
              <div class="sd-head-ico">${icon('activity')}</div>
              <div style="min-width:0;flex:1">
                <div class="row" style="gap:8px;flex-wrap:wrap">
                  <span class="sd-head-code mono" data-td-code>${esc(skinCodeLabel())}</span>
                  <h2 class="sd-head-title">实时任务中心</h2>
                </div>
                <div class="small muted mt-s" data-td-sub>正在读取任务队列…</div>
              </div>
            </div>
            <div class="row" style="gap:6px;flex:none">
              <button type="button" class="btn xs ghost" data-td-refresh title="刷新任务队列">${icon('refresh', 'sm')}刷新</button>
              <button type="button" class="icon-btn sm bare" data-td-close title="关闭（ESC）" aria-label="关闭任务中心">${icon('close')}</button>
            </div>
          </div>
          <div class="row between mt-s" style="gap:8px;flex-wrap:wrap">
            <div class="seg" role="tablist" aria-label="任务筛选">
              <button type="button" role="tab" data-td-filter="active" aria-pressed="${filter === 'active'}">进行中</button>
              <button type="button" role="tab" data-td-filter="all" aria-pressed="${filter === 'all'}">全部</button>
              <button type="button" role="tab" data-td-filter="failed" aria-pressed="${filter === 'failed'}">失败 / 部分</button>
            </div>
            <span class="tiny muted">跨盘转存 / 多盘直传 / 补传失败盘实时同步</span>
          </div>
        </header>
        <div class="tasks-drawer-body" data-td-body></div>
      </aside>`;

    document.body.appendChild(backdrop);
    drawerHost = backdrop;

    backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
    backdrop.querySelector('[data-td-close]')?.addEventListener('click', close);
    backdrop.querySelector('[data-td-refresh]')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      await ctx.refreshTasks();
      renderContent();
      toast('任务队列已刷新', '', 'ok', 1400);
    }));
    backdrop.addEventListener('click', (e) => {
      const fb = e.target.closest('[data-td-filter]');
      if (fb) {
        filter = fb.dataset.tdFilter;
        highlightTaskId = '';
        renderContent();
      }
    });

    delegate(backdrop, {
      'task-op': (b) => taskOp(b, ctx),
      'copy-outcome': async (b) => {
        const ok = await copyText(b.dataset.copy || '');
        toast(ok ? '已复制分享链' : '复制失败', '', ok ? 'ok' : 'warn', 1600);
      },
    });

    document.addEventListener('keydown', onKey, true);
    offTasks = ctx.bus.on('tasks', renderContent);
    offAppear = ctx.bus.on('appearance', renderContent);

    renderContent();
    requestAnimationFrame(() => { if (drawerHost === backdrop) backdrop.classList.add('open'); });
    ctx.refreshTasks && ctx.refreshTasks();
  }

  return {
    open,
    close,
    isOpen: () => Boolean(drawerHost),
    refresh: renderContent,
  };
}
