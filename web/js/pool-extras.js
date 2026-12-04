/**
 * 禾杨云盘工坊 · Tab 4 扩展高定板块
 * 1) 多渠道实时通知推送（企微 / 钉钉 / 飞书 / Server酱 / PushPlus / 自定义 Webhook + 实时测试与日志）
 * 2) 一键数据完整备份与换机无损迁移（可选 PBKDF2+AES-256-GCM 加密凭据导出与合并/覆盖恢复）
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { get, post, put, asList } from './api.js';
import { icon } from './icons.js';
import { esc, toast, toastError, busy, badge, switchEl, confirmDialog, formData } from './ui.js';
import { pick, fmtRel } from './domain.js';

const NOTIFY_CHANNELS = [
  { id: 'wecom', name: '企业微信机器人', keyField: 'webhookUrl', hintField: 'webhookHint', keyLabel: 'Webhook URL', placeholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...', hasSecret: false },
  { id: 'dingtalk', name: '钉钉群机器人', keyField: 'webhookUrl', hintField: 'webhookHint', keyLabel: 'Webhook URL', placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=...', hasSecret: true, secretField: 'secret', secretLabel: '加签 Secret（可选，SEC 开头）' },
  { id: 'feishu', name: '飞书群机器人', keyField: 'webhookUrl', hintField: 'webhookHint', keyLabel: 'Webhook URL', placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/...', hasSecret: true, secretField: 'secret', secretLabel: '签名校验 Secret（可选）' },
  { id: 'serverchan', name: '微信 Server酱 (SCT)', keyField: 'sendKey', hintField: 'sendKeyHint', keyLabel: 'SendKey（SCT...）', placeholder: 'SCTxxxxxxxxxxxxxxxx', hasSecret: false },
  { id: 'pushplus', name: 'PushPlus 微信推送', keyField: 'token', hintField: 'tokenHint', keyLabel: 'PushPlus Token', placeholder: '输入 PushPlus 32 位 Token', hasSecret: true, secretField: 'topic', secretPlain: true, secretLabel: '群组 Topic（可选）' },
  { id: 'custom_webhook', name: '自定义 JSON Webhook', keyField: 'url', hintField: 'urlHint', keyLabel: 'POST 接口地址', placeholder: 'https://your-service/hooks/heyang-pan', hasSecret: true, secretField: 'headers', secretLabel: '附加请求头 JSON 或 Bearer Token（可选，加密保存）' },
];

const NOTIFY_EVENTS = [
  { id: 'task_completed', label: '任务完成通知' },
  { id: 'cross_disk_completed', label: '跨盘桥接同步完成' },
  { id: 'dead_link_alert', label: '资料库死链预警' },
  { id: 'pool_capacity_fuse', label: '号池容量熔断告警' },
  { id: 'local_space_reclaimed', label: '本地删源腾空间回执' },
];

function normEventMap(raw) {
  const out = {};
  if (Array.isArray(raw)) {
    for (const ev of NOTIFY_EVENTS) out[ev.id] = raw.includes(ev.id);
    return out;
  }
  const obj = raw && typeof raw === 'object' ? raw : {};
  for (const ev of NOTIFY_EVENTS) out[ev.id] = obj[ev.id] !== false;
  return out;
}

/* =====================================================================
   板块 A · 多渠道实时通知推送
   ===================================================================== */
export function mountNotifySection(el) {
  let config = { enabled: false, events: normEventMap(null), channels: {} };
  let logs = [];
  let activeCh = 'wecom';

  const getChCfg = (id) => (config.channels && config.channels[id]) || {};
  const chHint = (meta, cc) => String(cc[meta.hintField] || cc.webhookHint || cc.sendKeyHint || cc.tokenHint || cc.urlHint || cc.keyHint || '');
  const chHasCred = (meta, cc) => Boolean(cc.hasWebhook || cc.hasSendKey || cc.hasToken || cc.hasUrl || cc.configured || cc.hasCredential || chHint(meta, cc));

  const render = () => {
    const meta = NOTIFY_CHANNELS.find((c) => c.id === activeCh) || NOTIFY_CHANNELS[0];
    const chCfg = getChCfg(activeCh);
    const evMap = normEventMap(config.events);
    const enabledCount = NOTIFY_CHANNELS.filter((c) => getChCfg(c.id).enabled).length;
    const hintText = chHint(meta, chCfg);
    const savedCred = chHasCred(meta, chCfg);
    const savedSecret = Boolean(chCfg.hasSecret || chCfg.hasHeaders || chCfg.topic);

    el.innerHTML = `
      <div class="panel" id="notify-config-section">
        <div class="panel-head">
          <h3>${icon('bell')}多渠道实时通知推送</h3>
          <span class="panel-sub">${config.enabled ? `总开关已开启 · 已启用 ${enabledCount} 个渠道` : '总开关未开启'} · 凭据 AES-256-GCM 加密</span>
          <div class="panel-actions">
            <label class="switch inline small" title="实时通知总开关"><input type="checkbox" data-nt-global ${config.enabled ? 'checked' : ''}/><span class="track"></span><span class="sw-title">启用通知</span></label>
            <button type="button" class="btn xs ghost" data-nt="reload">${icon('refresh', 'sm')}刷新</button>
          </div>
        </div>
        <div class="panel-body stack">
          <div class="chips" role="tablist" aria-label="通知推送渠道">
            ${NOTIFY_CHANNELS.map((c) => {
              const cc = getChCfg(c.id);
              const configured = chHasCred(c, cc);
              return `<button type="button" class="chip" role="tab" data-nt-ch="${c.id}" aria-pressed="${c.id === activeCh}">
                ${icon('bell')}${esc(c.name)}
                ${cc.enabled ? '<span class="led on" style="width:6px;height:6px"></span>' : configured ? '<span class="led warn" style="width:6px;height:6px"></span>' : ''}
              </button>`;
            }).join('')}
          </div>

          <form class="stack notify-ch-box" data-nt-form autocomplete="off">
            <div class="row between">
              <label class="switch inline"><input type="checkbox" name="chEnabled" ${chCfg.enabled ? 'checked' : ''}/><span class="track"></span><span class="sw-title">启用「${esc(meta.name)}」</span></label>
              ${savedCred ? badge(`已加密保存 ${hintText}`, 'ok plain') : badge('未配置', 'muted plain')}
            </div>
            <label class="field">
              <span>${esc(meta.keyLabel)}</span>
              <input class="input mono" name="endpointValue" type="password" placeholder="${savedCred ? '已加密保存，留空保持不变；输入新值可更新' : esc(meta.placeholder)}" />
            </label>
            ${meta.hasSecret ? `
              <label class="field">
                <span>${esc(meta.secretLabel)} ${savedSecret && !meta.secretPlain ? '<span class="badge plain ok">已保存</span>' : ''}</span>
                <input class="input mono" name="secretValue" type="${meta.secretPlain ? 'text' : 'password'}" value="${meta.secretPlain ? esc(chCfg.topic || '') : ''}" placeholder="${savedSecret && !meta.secretPlain ? '留空保持不变' : meta.id === 'custom_webhook' ? '例如：Bearer xxx 或 {"Authorization":"Bearer xxx"}' : '可选，按需填写'}" />
              </label>` : ''}

            <div class="section-label" style="margin:6px 0 2px">${icon('activity', 'sm')}全局告警订阅事件</div>
            <div class="chips" data-nt-events>
              ${NOTIFY_EVENTS.map((ev) => `<label class="target" style="padding:6px 9px;font-size:12px">
                <input type="checkbox" name="events" value="${ev.id}" ${evMap[ev.id] ? 'checked' : ''}/>
                <span>${esc(ev.label)}</span>${icon('check', 'tick')}
              </label>`).join('')}
            </div>

            <div class="row mt-s">
              <button type="submit" class="btn primary">${icon('check', 'sm')}保存通知配置</button>
              <button type="button" class="btn secondary" data-nt="test">${icon('zap', 'sm')}发送测试通知</button>
            </div>
          </form>

          <details class="guide-box" ${logs.length ? 'open' : ''}>
            <summary>${icon('list', 'sm')}<span>最近推送日志 · ${logs.length} 条</span></summary>
            <div class="guide-box-body" style="padding:0">
              ${logs.length ? `<div class="tbl-wrap" style="max-height:200px"><table class="tbl">
                <thead><tr><th>时间</th><th>渠道</th><th>事件</th><th>结果</th><th>回执</th></tr></thead>
                <tbody>${logs.slice(0, 15).map((l) => {
                  const ok = l.status === 'sent' || (l.ok !== false && l.status !== 'failed');
                  const chId = l.channelType || l.channel || '';
                  const chLabel = l.channelName || NOTIFY_CHANNELS.find((c) => c.id === chId)?.name || chId || '—';
                  return `<tr>
                  <td class="tiny muted mono" style="white-space:nowrap">${esc(fmtRel(pick(l, 'createdAt', 'sentAt', 'timestamp')))}</td>
                  <td class="small">${esc(chLabel)}</td>
                  <td class="tiny mono">${esc(pick(l, 'eventType', 'event', 'type') || 'test')}</td>
                  <td>${ok ? badge('成功', 'ok') : badge('失败', 'danger')}</td>
                  <td class="tiny muted ellipsis" style="max-width:220px" title="${esc(pick(l, 'error', 'message') || '')}">${esc(pick(l, 'error', 'message') || (ok ? 'OK' : '发送失败'))}</td>
                </tr>`;
                }).join('')}</tbody></table></div>`
                : '<div class="muted small" style="padding:12px">暂无推送记录，配置后点击「发送测试通知」即可实时验证。</div>'}
            </div>
          </details>
        </div>
      </div>`;

    const form = el.querySelector('[data-nt-form]');
    form?.addEventListener('submit', (e) => {
      e.preventDefault();
      const d = formData(form);
      const checkedSet = new Set(Array.from(form.querySelectorAll('input[name="events"]:checked')).map((i) => i.value));
      const eventsObj = {};
      for (const ev of NOTIFY_EVENTS) eventsObj[ev.id] = checkedSet.has(ev.id);
      const chPatch = { enabled: Boolean(d.chEnabled) };
      if (d.endpointValue && d.endpointValue.trim()) {
        chPatch[meta.keyField] = d.endpointValue.trim();
      }
      if (meta.hasSecret && d.secretValue !== undefined) {
        const sv = String(d.secretValue || '').trim();
        if (meta.secretField === 'topic') {
          chPatch.topic = sv;
        } else if (meta.secretField === 'headers' && sv) {
          try {
            const parsed = JSON.parse(sv);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) chPatch.headers = parsed;
            else chPatch.headers = { Authorization: sv };
          } catch {
            chPatch.headers = { Authorization: sv };
          }
        } else if (sv) {
          chPatch.secret = sv;
        }
      }
      const nextGlobalEnabled = config.enabled || Boolean(d.chEnabled);
      busy(form.querySelector('[type=submit]'), async () => {
        try {
          const res = await put('/notify/config', {
            enabled: nextGlobalEnabled,
            events: eventsObj,
            channels: { [activeCh]: chPatch },
          });
          config = (res && (res.config || res)) || { ...config, enabled: nextGlobalEnabled, events: eventsObj };
          toast('通知推送配置已保存', meta.name, 'ok');
          render();
        } catch (err) { toastError(err, '保存通知配置失败'); }
      });
    });
  };

  const load = async () => {
    try {
      const [cRes, lRes] = await Promise.all([
        get('/notify/config', undefined, { timeout: 10000 }).catch(() => null),
        get('/notify/logs', { limit: 20 }, { timeout: 10000 }).catch(() => null),
      ]);
      if (cRes) config = (cRes.config || cRes);
      if (lRes) logs = asList(lRes, 'logs', 'items');
    } catch { /* 离线兜底 */ }
    render();
  };

  el.addEventListener('change', async (e) => {
    const g = e.target.closest('[data-nt-global]');
    if (!g) return;
    try {
      const res = await put('/notify/config', { enabled: g.checked });
      config = (res && (res.config || res)) || { ...config, enabled: g.checked };
      toast(g.checked ? '已开启实时通知总开关' : '已暂停全部通知推送', '', 'ok', 1800);
      render();
    } catch (err) {
      g.checked = !g.checked;
      toastError(err);
    }
  });

  el.addEventListener('click', async (e) => {
    const chBtn = e.target.closest('[data-nt-ch]');
    if (chBtn) {
      activeCh = chBtn.dataset.ntCh;
      render();
      return;
    }
    const actBtn = e.target.closest('[data-nt]');
    if (!actBtn) return;
    const act = actBtn.dataset.nt;
    if (act === 'reload') {
      busy(actBtn, load);
    } else if (act === 'test') {
      await busy(actBtn, async () => {
        try {
          const r = await post('/notify/test', { channel: activeCh, title: '禾杨云盘工坊 · 实时通知测试', message: '这是一条来自禾杨云盘工坊的连通性验证通知。' }, { timeout: 25000, allowFail: true });
          const results = asList(r, 'results');
          const ok = r && r.ok !== false && (!results.length || results.some((x) => x.ok !== false));
          toast(ok ? '测试通知已送达' : '测试通知未成功', pick(r, 'message', 'error') || (results[0]?.message || ''), ok ? 'ok' : 'warn', 4200);
          await load();
        } catch (err) { toastError(err, '发送测试通知失败'); }
      });
    }
  });

  render();
  load();
  return { reload: load };
}

/* =====================================================================
   板块 B · 数据完整备份与换机无损迁移
   ===================================================================== */
export function mountBackupSection(el, ctx) {
  let importRawText = '';
  let importMeta = null;
  let importMode = 'merge';

  const render = () => {
    el.innerHTML = `
      <div class="panel" id="backup-migrate-section">
        <div class="panel-head">
          <h3>${icon('hardDrive')}数据完整备份与换机无损迁移</h3>
          <span class="panel-sub">含搜索源 / 资料库 / 排版模板 / 群推规则 / 通知配置 / 可选加密号池凭据</span>
        </div>
        <div class="panel-body">
          <div class="grid grid-2">
            <form class="stack backup-box" data-bk-export autocomplete="off">
              <div class="row-title">${icon('exportIco', 'sm')} 一键导出 JSON 备份包</div>
              <div class="muted small">完整导出本机工坊配置与资料库；如需把多网盘号池凭据一并迁移至新电脑，请勾选下方端到端加密选项并牢记口令。</div>
              ${switchEl({ name: 'includeCredentials', title: '包含加密的号池账号凭据（PBKDF2 + AES-256-GCM）', desc: '绝不明文导出；勾选后必须设置至少 6 位迁移口令', checked: false })}
              <div class="stack" data-bk-pass-wrap hidden>
                <label class="field"><span>迁移加密口令（至少 6 位）</span><input class="input mono" type="password" name="passphrase" minlength="6" placeholder="请输入 6 位以上迁移口令" /></label>
                <label class="field"><span>确认迁移口令</span><input class="input mono" type="password" name="passphrase2" minlength="6" placeholder="再次输入迁移口令" /></label>
              </div>
              <div class="mt-s">
                <button type="submit" class="btn primary">${icon('download', 'sm')}一键导出完整备份包</button>
              </div>
            </form>

            <div class="stack backup-box" data-bk-import>
              <div class="row-title">${icon('importIco', 'sm')} 换机无损恢复导入</div>
              <div class="dropzone backup-drop" data-bk-drop style="padding:14px">
                ${icon('folder')}
                <div class="small"><b>拖拽 .json 备份文件到这里</b>，或点击选择文件</div>
                <input type="file" accept=".json,application/json" data-bk-file hidden />
                <button type="button" class="btn xs secondary" data-bk="pick-file">${icon('folder', 'sm')}选择备份文件</button>
              </div>
              ${importMeta ? `
                <div class="notice">
                  ${icon('okCircle')}
                  <div class="small">
                    <b>${esc(importMeta.fileName)}</b>
                    <div class="muted tiny mt-s">版本 ${esc(importMeta.version)} · 导出于 ${esc(importMeta.exportedAt)} · ${importMeta.hasEncryptedCredentials ? '含端到端加密凭据' : '不含账号凭据'}</div>
                    ${importMeta.countsLine ? `<div class="muted tiny mt-s">${esc(importMeta.countsLine)}</div>` : ''}
                  </div>
                </div>` : ''}
              <div class="row between">
                <span class="small dim">恢复模式</span>
                <div class="seg" data-bk-mode>
                  <button type="button" data-m="merge" aria-pressed="${importMode === 'merge'}">智能合并</button>
                  <button type="button" data-m="replace" aria-pressed="${importMode === 'replace'}">完整覆盖</button>
                </div>
              </div>
              <label class="field" data-bk-imp-pass ${importMeta?.hasEncryptedCredentials ? '' : 'hidden'}>
                <span>迁移解密口令</span>
                <input class="input mono" type="password" name="importPassphrase" placeholder="输入导出时设置的迁移口令" />
              </label>
              <div>
                <button type="button" class="btn primary" data-bk="do-import" ${importRawText ? '' : 'disabled'}>${icon('upload', 'sm')}立即无损恢复数据</button>
              </div>
            </div>
          </div>
        </div>
      </div>`;

    const expForm = el.querySelector('[data-bk-export]');
    const incCb = expForm.querySelector('input[name=includeCredentials]');
    const passWrap = expForm.querySelector('[data-bk-pass-wrap]');
    incCb?.addEventListener('change', () => { passWrap.hidden = !incCb.checked; });

    expForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const d = formData(expForm);
      if (d.includeCredentials) {
        if (!d.passphrase || d.passphrase.length < 6) {
          toast('迁移口令长度不足', '加密导出凭据时口令至少需要 6 位字符', 'warn');
          return;
        }
        if (d.passphrase !== d.passphrase2) {
          toast('两次输入的迁移口令不一致', '请重新确认后导出', 'warn');
          return;
        }
      }
      busy(expForm.querySelector('[type=submit]'), async () => {
        try {
          const res = await post('/backup/export', {
            includeCredentials: Boolean(d.includeCredentials),
            passphrase: d.includeCredentials ? d.passphrase : undefined,
          }, { timeout: 60000 });
          const payloadObj = res?.backup || res;
          const jsonStr = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj, null, 2);
          const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = pick(res, 'filename', 'fileName') || `heyang-pan-backup-${new Date().toISOString().slice(0, 10)}.json`;
          document.body.appendChild(a);
          a.click();
          setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
          toast('备份包导出成功', `${a.download}${d.includeCredentials ? '（凭据已端到端加密）' : ''}`, 'ok', 4200);
        } catch (err) { toastError(err, '导出备份包失败'); }
      });
    });

    const fileInput = el.querySelector('[data-bk-file]');
    const drop = el.querySelector('[data-bk-drop]');
    const loadFile = async (f) => {
      if (!f) return;
      try {
        const text = await f.text();
        const parsed = JSON.parse(text);
        importRawText = text;
        const c = parsed.counts || {};
        const countParts = [];
        if (c.searchSources) countParts.push(`搜索源 ${c.searchSources}`);
        if (c.poolAccounts) countParts.push(`号池账号 ${c.poolAccounts}`);
        if (c.libraryItems) countParts.push(`资料 ${c.libraryItems}`);
        if (c.promoTemplates) countParts.push(`模板 ${c.promoTemplates}`);
        if (c.autopostTasks) countParts.push(`群推 ${c.autopostTasks}`);
        importMeta = {
          fileName: f.name,
          version: pick(parsed, 'version', 'schemaVersion') || '1.0',
          exportedAt: fmtRel(pick(parsed, 'exportedAt', 'createdAt', 'timestamp')) || '未知',
          hasEncryptedCredentials: Boolean(parsed.includesCredentials || parsed.encryptedSecrets || parsed.encryptedCredentials || parsed.credentialsEncrypted || parsed.includeCredentials),
          countsLine: countParts.length ? `包含：${countParts.join(' · ')}` : '',
        };
        render();
        toast('备份文件已加载', f.name, 'ok', 1800);
      } catch {
        toast('文件格式无效', '请选择由禾杨云盘工坊导出的合法 .json 备份文件', 'error');
      }
    };
    fileInput?.addEventListener('change', () => loadFile(fileInput.files?.[0]));
    if (drop) {
      ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
      ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
      drop.addEventListener('drop', (e) => { e.preventDefault(); loadFile(e.dataTransfer?.files?.[0]); });
    }
  };

  el.addEventListener('click', async (e) => {
    const modeBtn = e.target.closest('[data-bk-mode] [data-m]');
    if (modeBtn) {
      importMode = modeBtn.dataset.m === 'replace' ? 'replace' : 'merge';
      el.querySelectorAll('[data-bk-mode] [data-m]').forEach((x) => x.setAttribute('aria-pressed', String(x === modeBtn)));
      return;
    }
    const b = e.target.closest('[data-bk]');
    if (!b) return;
    if (b.dataset.bk === 'pick-file') {
      el.querySelector('[data-bk-file]')?.click();
    } else if (b.dataset.bk === 'do-import') {
      if (!importRawText) return;
      if (importMode === 'replace') {
        const ok = await confirmDialog({
          title: '确认完整覆盖恢复？',
          message: '完整覆盖模式将先清空当前本机资料库、搜索源与配置，再写入备份包数据。确定继续吗？',
          okText: '确认覆盖恢复',
          danger: true,
        });
        if (!ok) return;
      }
      const pass = el.querySelector('input[name=importPassphrase]')?.value || '';
      await busy(b, async () => {
        try {
          let backupObj;
          try { backupObj = JSON.parse(importRawText); } catch { backupObj = importRawText; }
          const res = await post('/backup/import', {
            backupJson: backupObj,
            backup: backupObj,
            passphrase: pass || undefined,
            mode: importMode,
          }, { timeout: 60000 });
          const summary = pick(res, 'message') || '数据已无损恢复，正在自动刷新工作台全部状态…';
          toast('换机无损恢复完成', summary, 'ok', 4800);
          importRawText = '';
          importMeta = null;
          render();
          // 无需手动 F5：全量刷新所有页面与全局状态
          if (ctx.reloadAll) await ctx.reloadAll();
          ctx.bus.emit('data:refresh');
        } catch (err) { toastError(err, '恢复备份失败'); }
      });
    }
  });

  render();
  return {};
}
