/**
 * 禾杨云盘工坊 · 本机私密隔离舱（仅 loopback 可见）
 * 四重物理隔离：独立库 personal-vault.db / 仅 127.0.0.1 / 禁分享链 / 禁商业号池
 */
import { get, post, del, asList } from './api.js';
import { icon } from './icons.js';
import { esc, openModal, toast, toastError, busy, confirmDialog, formData, copyText, panTag } from './ui.js';
import { CATEGORIES, catInfo, pick, fmtRel, guessPanFromUrl } from './domain.js';

const GUARDS = [
  { icon: 'database', title: '物理独立库', desc: '私密资料写入独立的 personal-vault.db，与商业资料库完全分离' },
  { icon: 'monitor', title: '仅限本机回环', desc: '只接受 127.0.0.1 / ::1 访问，局域网与公网请求一律 403' },
  { icon: 'unlink', title: '禁止生成分享链', desc: '代码级硬拦截：私密条目绝不创建任何公开分享链接' },
  { icon: 'shieldOff', title: '禁止进入商业号池', desc: '绝不进入推广号池、资料库列表、外部站点 Webhook 推送与 Agent 外发' },
];

export function openVault(ctx) {
  const { state } = ctx;
  if (!state.isLoopback) {
    toast('私密隔舱不可用', '仅在本机 127.0.0.1 访问时开放', 'warn');
    return;
  }
  let status = state.vault || {};
  let items = [];

  openModal({
    title: '本机私密隔离舱',
    icon: 'lock',
    wide: true,
    body: '<div data-vault><div class="empty"><span class="spinner"></span></div></div>',
    onMount: (m) => {
      const root = m.querySelector('[data-vault]');
      m.classList.add('vault-modal');

      const guardsHtml = () => `<div class="grid grid-2 vault-guards">${GUARDS.map((g, i) => `
        <div class="vault-guard"><span class="vg-no mono">0${i + 1}</span><span class="file-ico">${icon(g.icon)}</span><div><div class="row-title">${esc(g.title)}</div><div class="muted small">${esc(g.desc)}</div></div></div>`).join('')}</div>`;

      const lockedHtml = () => `
        <div class="vault-hero">
          <div class="vault-lock">${icon('lock', 'xl')}</div>
          <div class="vault-hero-title">隔离舱已上锁</div>
          <div class="muted small">私密收藏仅在本机解锁后可见，关闭页面或手动上锁后立即隐藏。</div>
        </div>
        ${guardsHtml()}
        <div class="row mt" style="justify-content:center">
          ${status.passcodeProtected ? '<input class="input mono" type="password" name="pass" placeholder="请输入本机隔舱口令" style="max-width:240px" autocomplete="off" />' : ''}
          <button class="btn primary lg" data-v="unlock">${icon('unlock', 'sm')}一键解锁私密隔舱</button>
        </div>
        ${pick(status, 'dbPath', 'path') ? `<div class="muted tiny mono mt" style="text-align:center">${esc(pick(status, 'dbPath', 'path'))}</div>` : ''}`;

      const itemRow = (it) => `<div class="list-row" data-iid="${esc(it.id)}">
        <div class="file-ico c-${esc(it.category || 'other')}">${icon(catInfo(it.category).icon)}</div>
        <div style="min-width:0">
          <div class="row-title">${esc(pick(it, 'title', 'name') || '未命名')}</div>
          <div class="row-meta">
            ${guessPanFromUrl(pick(it, 'sourceUrl', 'url')) ? panTag(guessPanFromUrl(pick(it, 'sourceUrl', 'url'))) : ''}
            <span class="mono ellipsis" style="max-width:300px">${esc(pick(it, 'sourceUrl', 'url', 'shareUrl', 'localPath', 'path') || '')}</span>
            ${pick(it, 'passcode') ? `<span class="mono">提取码 ${esc(it.passcode)}</span>` : ''}
            ${pick(it, 'backupStatus') && it.backupStatus !== 'local_only' ? `<span class="badge plain ok">已冷备</span>` : '<span class="badge plain muted">仅本机</span>'}
            <span>${esc(fmtRel(pick(it, 'createdAt', 'created_at')))}</span>
          </div>
          ${pick(it, 'notes', 'note') ? `<div class="row-meta">${esc(pick(it, 'notes', 'note'))}</div>` : ''}
        </div>
        <div class="row-side">
          <span class="badge plain muted">private_only</span>
          ${pick(it, 'sourceUrl', 'url', 'shareUrl') ? `<button class="icon-btn sm bare" data-v="copy" data-iid="${esc(it.id)}" title="复制" aria-label="复制">${icon('copy', 'sm')}</button>` : ''}
          <button class="icon-btn sm bare" data-v="del" data-iid="${esc(it.id)}" title="删除" aria-label="删除">${icon('trash', 'sm')}</button>
        </div>
      </div>`;

      const unlockedHtml = () => `
        <div class="notice vault-banner">${icon('shield')}<div><b>绝不生成分享链 · 绝不推送商业库</b><br/><span class="small">隔离舱条目强制 private_only，仅保存在本机独立库，可单独冷备到你个人的 Google Drive 私密目录。</span></div></div>
        <div class="row mt between">
          <div class="row small muted">${icon('database', 'sm')}${items.length} 条私密收藏</div>
          <div class="row">
            <button class="btn sm" data-v="backup">${icon('snow', 'sm')}一键冷备至个人 Google Drive 私密目录</button>
            <button class="btn sm ghost" data-v="lock">${icon('lock', 'sm')}立即上锁</button>
          </div>
        </div>
        <div class="panel mt"><div class="panel-body flush">${items.length ? `<div class="list" style="max-height:340px;overflow:auto">${items.map(itemRow).join('')}</div>` : '<div class="empty"><div class="empty-title">隔离舱暂无收藏</div><div class="empty-desc">在下方添加，或在搜盘进货中选择「仅存私密隔舱（不出链）」。</div></div>'}</div></div>
        <form class="panel mt" data-add autocomplete="off">
          <div class="panel-head"><h3>${icon('plus')}添加私密收藏</h3></div>
          <div class="panel-body stack">
            <div class="grid grid-2">
              <label class="field"><span>标题</span><input class="input" name="title" required placeholder="例如：个人学习笔记合集" /></label>
              <label class="field"><span>品类</span><select class="select" name="category">${CATEGORIES.filter((c) => c.id !== 'all').map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}<option value="other">其他</option></select></label>
            </div>
            <div class="grid grid-2">
              <label class="field"><span>链接或本地路径</span><input class="input mono" name="url" placeholder="网盘链接或 D:\\私人资料\\…" /></label>
              <label class="field"><span>提取码（可选）</span><input class="input mono" name="passcode" /></label>
            </div>
            <label class="field"><span>备注</span><input class="input" name="note" /></label>
            <div><button class="btn primary" type="submit">${icon('lock', 'sm')}存入隔离舱</button></div>
          </div>
        </form>`;

      async function load() {
        try {
          status = await get('/isolation/status') || {};
          state.vault = { ...state.vault, ...status, unlocked: Boolean(pick(status, 'unlocked', 'isUnlocked')), available: true };
        } catch (err) {
          root.innerHTML = `<div class="empty">${icon('alert')}<div class="empty-title">隔离舱不可用</div><div class="empty-desc">${esc(err.message)}</div></div>`;
          return;
        }
        if (state.vault.unlocked) {
          try { items = asList(await get('/isolation/items'), 'items'); } catch (err) { items = []; toastError(err); }
        }
        root.innerHTML = state.vault.unlocked ? unlockedHtml() : lockedHtml();
        m.classList.toggle('unlocked', state.vault.unlocked);
        ctx.bus.emit('vault', state.vault);
        ctx.refreshVault();
        bindAdd();
      }

      function bindAdd() {
        const form = root.querySelector('[data-add]');
        if (!form) return;
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          const d = formData(form);
          const isUrl = /^https?:\/\//i.test(d.url);
          busy(form.querySelector('[type=submit]'), async () => {
            try {
              await post('/isolation/items', { title: d.title, category: d.category, sourceUrl: isUrl ? (d.passcode ? `${d.url} 提取码：${d.passcode}` : d.url) : undefined, localPath: !isUrl && d.url ? d.url : undefined, notes: d.note || undefined, tags: [] });
              toast('已存入隔离舱', d.title, 'ok');
              load();
            } catch (err) { toastError(err, '存入失败'); }
          });
        });
      }

      root.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-v]');
        if (!b) return;
        const act = b.dataset.v;
        if (act === 'unlock') {
          const pass = root.querySelector('input[name=pass]')?.value || '';
          busy(b, async () => {
            try {
              await post('/isolation/unlock', pass ? { passcode: pass } : {});
              toast('隔离舱已解锁', '仅本机可见 · 绝不出链', 'ok');
              load();
            } catch (err) { toastError(err, '解锁失败'); }
          });
        }
        if (act === 'lock') {
          busy(b, async () => {
            try { await post('/isolation/lock', {}); toast('隔离舱已上锁', '', 'ok'); load(); } catch (err) { toastError(err); }
          });
        }
        if (act === 'del') {
          if (!(await confirmDialog({ title: '删除私密收藏', message: '删除后不可恢复，确定删除吗？', okText: '删除', danger: true }))) return;
          try { await del(`/isolation/items/${encodeURIComponent(b.dataset.iid)}`); toast('已删除', '', 'ok'); load(); } catch (err) { toastError(err); }
        }
        if (act === 'copy') {
          const it = items.find((x) => String(x.id) === b.dataset.iid);
          if (it) { await copyText(`${pick(it, 'sourceUrl', 'url', 'shareUrl')}${it.passcode ? ` 提取码：${it.passcode}` : ''}`); toast('已复制（仅限本人使用）', '', 'ok', 1600); }
        }
        if (act === 'backup') {
          busy(b, async () => {
            try {
              const r = await post('/isolation/backup-google', {}, { timeout: 300000 });
              toast('冷备已执行', pick(r, 'message') || `${pick(r, 'count', 'backedUp') ?? items.length} 条私密收藏已冷备到个人 Google Drive 私密目录`, 'ok');
              load();
            } catch (err) { toastError(err, '冷备失败'); }
          });
        }
      });

      load();
    },
  });
}
