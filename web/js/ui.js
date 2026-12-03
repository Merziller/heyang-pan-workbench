/**
 * 禾杨云盘工坊 · UI 基础设施
 * 转义、吐司、模态、事件委托、常用片段
 */
import { icon, CHECK_MARKS } from './icons.js';
import { panInfo, linkStatus } from './domain.js';

export const $ = (sel, rootEl = document) => rootEl.querySelector(sel);
export const $$ = (sel, rootEl = document) => Array.from(rootEl.querySelectorAll(sel));

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(v) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/[&<>"']/g, (c) => ESC[c]);
}

export function debounce(fn, ms = 300) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

/** 事件委托：在 root 上监听，分发给 data-act 对应的处理器 */
export function delegate(rootEl, handlers, type = 'click') {
  const fn = (ev) => {
    const el = ev.target.closest('[data-act]');
    if (!el || !rootEl.contains(el)) return;
    const act = el.getAttribute('data-act');
    const h = handlers[act];
    if (!h) return;
    if (type === 'click' && el.tagName === 'A') ev.preventDefault();
    h(el, ev);
  };
  rootEl.addEventListener(type, fn);
  return () => rootEl.removeEventListener(type, fn);
}

/** 按钮忙碌态包装 */
export async function busy(btn, task) {
  if (!btn) return task();
  if (btn.classList.contains('busy')) return undefined;
  btn.classList.add('busy');
  btn.setAttribute('aria-busy', 'true');
  try { return await task(); } finally {
    btn.classList.remove('busy');
    btn.removeAttribute('aria-busy');
  }
}

/* ---------------- 吐司 ---------------- */
const TOAST_ICON = { ok: 'okCircle', warn: 'alert', error: 'xCircle', info: 'info' };
export function toast(title, msg = '', kind = 'info', ms = 3800) {
  const host = document.getElementById('toastHost');
  if (!host) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.innerHTML = `${icon(TOAST_ICON[kind] || 'info')}<div><div class="toast-title">${esc(title)}</div>${msg ? `<div class="toast-msg">${esc(msg)}</div>` : ''}</div>`;
  host.appendChild(el);
  while (host.children.length > 4) host.firstElementChild.remove();
  const close = () => { el.classList.add('out'); setTimeout(() => el.remove(), 260); };
  el.addEventListener('click', close);
  setTimeout(close, ms);
}

export function toastError(err, title = '操作未完成') {
  const msg = err && err.message ? err.message : String(err || '未知错误');
  toast(title, msg, 'error', 5200);
}

/* ---------------- 模态 ---------------- */
let modalStack = 0;
/**
 * 打开模态
 * @param {{title:string, icon?:string, body:string, foot?:string, wide?:boolean, onMount?:(root:HTMLElement, close:Function)=>void, onClose?:Function}} o
 */
export function openModal(o) {
  const host = document.getElementById('modalHost');
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `
    <div class="modal ${o.wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(o.title)}">
      <div class="modal-head">
        <h3>${o.icon ? icon(o.icon) : ''}${esc(o.title)}</h3>
        <button class="icon-btn sm bare" data-close aria-label="关闭">${icon('close')}</button>
      </div>
      <div class="modal-body">${o.body || ''}</div>
      ${o.foot ? `<div class="modal-foot">${o.foot}</div>` : ''}
    </div>`;
  const prevFocus = document.activeElement;
  host.appendChild(wrap);
  modalStack++;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    modalStack--;
    document.removeEventListener('keydown', onKey, true);
    wrap.remove();
    if (prevFocus && prevFocus.focus) prevFocus.focus();
    o.onClose && o.onClose();
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(); });
  wrap.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
  const modal = wrap.querySelector('.modal');
  o.onMount && o.onMount(modal, close);
  const first = modal.querySelector('[autofocus], input:not([type=hidden]):not([type=checkbox]), textarea, select');
  setTimeout(() => (first || modal.querySelector('[data-close]'))?.focus(), 30);
  return close;
}

export function confirmDialog({ title, message, okText = '确认', danger = false, icon: ic = 'alert' }) {
  return new Promise((resolve) => {
    let result = false;
    openModal({
      title,
      icon: ic,
      body: `<p class="dim" style="margin:0">${esc(message)}</p>`,
      foot: `<button class="btn ghost" data-close>取消</button><button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${esc(okText)}</button>`,
      onMount: (m, close) => m.querySelector('[data-ok]').addEventListener('click', () => { result = true; close(); }),
      onClose: () => resolve(result),
    });
  });
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;left:-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

/* ---------------- 片段 ---------------- */
export function panTag(raw, { dead = false, cold = false, title = '' } = {}) {
  const p = panInfo(raw);
  return `<span class="pan-tag ${dead ? 'dead' : ''} ${cold ? 'cold' : ''}" style="--pan-c:${p.color}" title="${esc(title || p.name)}"><i>${esc(p.mark)}</i>${esc(p.short)}</span>`;
}

export function badge(text, cls = 'muted') {
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}

export function statusBadge(raw) {
  const s = linkStatus(raw);
  return badge(s.text, s.cls);
}

export function checkbox({ checked = false, attrs = '', label = '选择' } = {}) {
  return `<label class="check" title="${esc(label)}"><input type="checkbox" ${checked ? 'checked' : ''} ${attrs} aria-label="${esc(label)}" />${CHECK_MARKS}</label>`;
}

export function switchEl({ name, title, desc = '', checked = false, attrs = '' }) {
  return `<label class="switch"><input type="checkbox" name="${esc(name)}" ${checked ? 'checked' : ''} ${attrs} /><span class="track"></span><span class="sw-text"><span class="sw-title">${esc(title)}</span>${desc ? `<span class="sw-desc">${esc(desc)}</span>` : ''}</span></label>`;
}

export function empty({ ic = 'layers', title, desc = '', action = '' }) {
  return `<div class="empty">${icon(ic)}<div class="empty-title">${esc(title)}</div>${desc ? `<div class="empty-desc">${esc(desc)}</div>` : ''}${action}</div>`;
}

export function meter(v, cls = '') {
  const n = Math.max(0, Math.min(100, Number(v) || 0));
  return `<div class="meter ${cls}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(n)}"><i style="--v:${n}%"></i></div>`;
}

/** 目标网盘方块选择器 */
export function targetPicker(pans, { name = 'targets', checked = [], disabled = [] } = {}) {
  return `<div class="target-grid">${pans.map((p) => {
    const dis = disabled.includes(p.id);
    return `<label class="target ${dis ? 'disabled' : ''}" style="--pan-c:${p.color}" title="${esc(p.name)}">
      <input type="checkbox" name="${esc(name)}" value="${esc(p.id)}" ${checked.includes(p.id) ? 'checked' : ''} ${dis ? 'disabled' : ''} />
      <span class="pan-dot">${esc(p.mark)}</span><span class="ellipsis">${esc(p.short)}</span>${icon('check', 'tick')}
    </label>`;
  }).join('')}</div>`;
}

export function readChecks(rootEl, name) {
  return $$(`input[name="${name}"]:checked`, rootEl).map((i) => i.value);
}

export function formData(form) {
  const out = {};
  for (const el of form.querySelectorAll('input[name], select[name], textarea[name]')) {
    if (el.type === 'checkbox') {
      if (form.querySelectorAll(`input[type=checkbox][name="${el.name}"]`).length > 1) {
        if (!Array.isArray(out[el.name])) out[el.name] = [];
        if (el.checked) out[el.name].push(el.value);
      } else out[el.name] = el.checked;
    } else if (el.type === 'radio') {
      if (el.checked) out[el.name] = el.value;
    } else if (el.type === 'number') {
      out[el.name] = el.value === '' ? undefined : Number(el.value);
    } else out[el.name] = el.value;
  }
  return out;
}
