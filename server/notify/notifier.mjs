/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【多渠道实时通知推送引擎 (server/notify/notifier.mjs)】
 * 纯 HTTP 原生零第三方依赖支持 6 种合规通知渠道：
 *   1. wecom（企业微信群机器人 Webhook）
 *   2. dingtalk（钉钉群机器人 Webhook + 可选 HMAC-SHA256 加签）
 *   3. feishu（飞书群机器人 Webhook + 可选签名校验）
 *   4. serverchan（微信 Server酱 SCT）
 *   5. pushplus（PushPlus 微信/多端推送）
 *   6. custom_webhook（自定义 JSON Webhook）
 * 所有 Webhook URL / Secret / Token 经 AES-256-GCM 加密落盘，绝不明文返回；
 * 自动持久化最近 50 条推送日志。
 */
import crypto from 'node:crypto';
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';
import { buildCredentialHint } from '../cloud/vault.mjs';
import { defaultHttpClient, readHttpResponse, sanitizeDiagnosticMessage } from '../cloud/base.mjs';

export const NOTIFY_CHANNEL_TYPES = Object.freeze([
  { id: 'wecom', name: '企业微信机器人' },
  { id: 'dingtalk', name: '钉钉群机器人' },
  { id: 'feishu', name: '飞书群机器人' },
  { id: 'serverchan', name: '微信 Server酱 (SCT)' },
  { id: 'pushplus', name: 'PushPlus 推送' },
  { id: 'custom_webhook', name: '自定义 JSON Webhook' },
]);

export const NOTIFY_EVENT_TYPES = Object.freeze([
  'task_completed',
  'cross_disk_completed',
  'dead_link_alert',
  'pool_capacity_fuse',
  'local_space_reclaimed',
]);

/** 钉钉 Webhook HMAC-SHA256 加签算法 */
export function computeDingtalkSign(secret, timestampMs = Date.now()) {
  const stringToSign = `${timestampMs}\n${secret}`;
  const hmac = crypto.createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64');
  return { timestamp: String(timestampMs), sign: encodeURIComponent(hmac) };
}

/** 飞书 Webhook HMAC-SHA256 签名算法 */
export function computeFeishuSign(secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const stringToSign = `${timestampSec}\n${secret}`;
  const sign = crypto.createHmac('sha256', stringToSign).update('', 'utf8').digest('base64');
  return { timestamp: String(timestampSec), sign };
}

export class NotificationManager {
  constructor({ db, vault, eventBus = null, httpClient = null } = {}) {
    this.db = db;
    this.vault = vault;
    this.eventBus = eventBus;
    this.httpClient = typeof httpClient === 'function' ? httpClient : defaultHttpClient;
    this._bindEventBus();
  }

  _bindEventBus() {
    if (!this.eventBus || typeof this.eventBus.on !== 'function') return;
    this.eventBus.on('task.update', (task) => {
      if (!task || task.status !== 'completed') return;
      if (task.type === 'batch_relay') {
        void this.dispatchEvent('cross_disk_completed', {
          title: `跨盘/换链同步完成：${task.title}`,
          message: task.result?.message || `任务 ${task.id} 已完成。`,
          payload: { taskId: task.id, type: task.type },
        });
      } else {
        void this.dispatchEvent('task_completed', {
          title: `任务执行完成：${task.title}`,
          message: task.result?.message || `任务 ${task.id} 已完成。`,
          payload: { taskId: task.id, type: task.type },
        });
      }
    });

    this.eventBus.on('topology.pulse', (pulse) => {
      if (!pulse) return;
      if (pulse.type === 'local_reclaimed' && pulse.localDeleted) {
        const mb = (Number(pulse.reclaimedBytes || 0) / (1024 * 1024)).toFixed(1);
        void this.dispatchEvent('local_space_reclaimed', {
          title: '本地空间循环释放完成',
          message: `上传校验通过后已安全删源并释放 ${mb} MB 本地磁盘空间。`,
          payload: { reclaimedBytes: pulse.reclaimedBytes, reclaimedBytesTotal: pulse.reclaimedBytesTotal },
        });
      } else if (pulse.type === 'library_health_checked' && Number(pulse.deadCount || 0) > 0) {
        void this.dispatchEvent('dead_link_alert', {
          title: `资料库死链巡检告警 (${pulse.deadCount} 条失效)`,
          message: `本次测活共巡检 ${pulse.checkedCount} 条链接，发现 ${pulse.deadCount} 条死链，请前往资料库执行一键补链。`,
          payload: { checkedCount: pulse.checkedCount, deadCount: pulse.deadCount },
        });
      }
    });

    this.eventBus.on('pool.quota', (ev) => {
      if (ev && (ev.status === 'low_space' || ev.status === 'circuit_open')) {
        void this.dispatchEvent('pool_capacity_fuse', {
          title: `号池节点熔断/容量告警 (${ev.provider || ev.accountId})`,
          message: ev.reason || `账号 ${ev.accountId} 状态已变更为 ${ev.status}，请及时清理临时区或检查凭据。`,
          payload: ev,
        });
      }
    });
  }

  _getRawConfig() {
    const raw = this.db.getPreference('notifyConfig') || {};
    return {
      enabled: Boolean(raw.enabled),
      channels: raw.channels && typeof raw.channels === 'object' ? raw.channels : {},
      events: {
        task_completed: true,
        cross_disk_completed: true,
        dead_link_alert: true,
        pool_capacity_fuse: true,
        local_space_reclaimed: true,
        ...(raw.events && typeof raw.events === 'object' ? raw.events : {}),
      },
    };
  }

  _decryptSafe(enc) {
    if (!enc) return '';
    try {
      return String(this.vault.decrypt(enc) || '').trim();
    } catch {
      return '';
    }
  }

  /** 返回脱敏通知配置（永不返回明文 Webhook/Secret/Token） */
  getConfig() {
    const raw = this._getRawConfig();
    const channels = {};
    for (const meta of NOTIFY_CHANNEL_TYPES) {
      const ch = raw.channels[meta.id] || {};
      if (meta.id === 'wecom') {
        channels.wecom = { enabled: Boolean(ch.enabled), configured: Boolean(ch.webhookEnc), webhookHint: ch.webhookHint || '' };
      } else if (meta.id === 'dingtalk') {
        channels.dingtalk = {
          enabled: Boolean(ch.enabled),
          configured: Boolean(ch.webhookEnc),
          webhookHint: ch.webhookHint || '',
          hasSecret: Boolean(ch.secretEnc),
          secretHint: ch.secretHint || '',
        };
      } else if (meta.id === 'feishu') {
        channels.feishu = {
          enabled: Boolean(ch.enabled),
          configured: Boolean(ch.webhookEnc),
          webhookHint: ch.webhookHint || '',
          hasSecret: Boolean(ch.secretEnc),
          secretHint: ch.secretHint || '',
        };
      } else if (meta.id === 'serverchan') {
        channels.serverchan = { enabled: Boolean(ch.enabled), configured: Boolean(ch.sendKeyEnc), sendKeyHint: ch.sendKeyHint || '' };
      } else if (meta.id === 'pushplus') {
        channels.pushplus = {
          enabled: Boolean(ch.enabled),
          configured: Boolean(ch.tokenEnc),
          tokenHint: ch.tokenHint || '',
          topic: String(ch.topic || ''),
        };
      } else if (meta.id === 'custom_webhook') {
        channels.custom_webhook = {
          enabled: Boolean(ch.enabled),
          configured: Boolean(ch.urlEnc),
          urlHint: ch.urlHint || '',
          hasHeaders: Boolean(ch.headersEnc),
          headersHint: ch.headersHint || '',
        };
      }
    }
    return {
      ok: true,
      enabled: raw.enabled,
      channels,
      events: raw.events,
      availableChannels: NOTIFY_CHANNEL_TYPES,
      availableEvents: NOTIFY_EVENT_TYPES,
    };
  }

  /** 更新多渠道通知配置，所有凭据加密入库 */
  updateConfig(patch = {}) {
    const current = this._getRawConfig();
    const next = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
      channels: structuredClone(current.channels || {}),
      events: { ...current.events },
    };

    if (patch.events && typeof patch.events === 'object') {
      for (const evt of NOTIFY_EVENT_TYPES) {
        if (patch.events[evt] !== undefined) next.events[evt] = Boolean(patch.events[evt]);
      }
    }

    const encryptField = (rawVal, prevEnc, prevHint) => {
      if (rawVal === undefined) return { enc: prevEnc || '', hint: prevHint || '' };
      const str = String(rawVal || '').trim();
      if (!str) return { enc: '', hint: '' };
      return { enc: this.vault.encrypt(str), hint: buildCredentialHint(str) };
    };

    const incoming = patch.channels && typeof patch.channels === 'object' ? patch.channels : {};
    if (incoming.wecom) {
      const prev = next.channels.wecom || {};
      const wh = encryptField(incoming.wecom.webhookUrl ?? incoming.wecom.webhook, prev.webhookEnc, prev.webhookHint);
      next.channels.wecom = {
        enabled: incoming.wecom.enabled !== undefined ? Boolean(incoming.wecom.enabled) : Boolean(prev.enabled),
        webhookEnc: wh.enc,
        webhookHint: wh.hint,
      };
    }
    if (incoming.dingtalk) {
      const prev = next.channels.dingtalk || {};
      const wh = encryptField(incoming.dingtalk.webhookUrl ?? incoming.dingtalk.webhook, prev.webhookEnc, prev.webhookHint);
      const sec = encryptField(incoming.dingtalk.secret, prev.secretEnc, prev.secretHint);
      next.channels.dingtalk = {
        enabled: incoming.dingtalk.enabled !== undefined ? Boolean(incoming.dingtalk.enabled) : Boolean(prev.enabled),
        webhookEnc: wh.enc,
        webhookHint: wh.hint,
        secretEnc: sec.enc,
        secretHint: sec.hint,
      };
    }
    if (incoming.feishu) {
      const prev = next.channels.feishu || {};
      const wh = encryptField(incoming.feishu.webhookUrl ?? incoming.feishu.webhook, prev.webhookEnc, prev.webhookHint);
      const sec = encryptField(incoming.feishu.secret, prev.secretEnc, prev.secretHint);
      next.channels.feishu = {
        enabled: incoming.feishu.enabled !== undefined ? Boolean(incoming.feishu.enabled) : Boolean(prev.enabled),
        webhookEnc: wh.enc,
        webhookHint: wh.hint,
        secretEnc: sec.enc,
        secretHint: sec.hint,
      };
    }
    if (incoming.serverchan) {
      const prev = next.channels.serverchan || {};
      const sk = encryptField(incoming.serverchan.sendKey ?? incoming.serverchan.key, prev.sendKeyEnc, prev.sendKeyHint);
      next.channels.serverchan = {
        enabled: incoming.serverchan.enabled !== undefined ? Boolean(incoming.serverchan.enabled) : Boolean(prev.enabled),
        sendKeyEnc: sk.enc,
        sendKeyHint: sk.hint,
      };
    }
    if (incoming.pushplus) {
      const prev = next.channels.pushplus || {};
      const tk = encryptField(incoming.pushplus.token, prev.tokenEnc, prev.tokenHint);
      next.channels.pushplus = {
        enabled: incoming.pushplus.enabled !== undefined ? Boolean(incoming.pushplus.enabled) : Boolean(prev.enabled),
        tokenEnc: tk.enc,
        tokenHint: tk.hint,
        topic: incoming.pushplus.topic !== undefined ? String(incoming.pushplus.topic || '').trim() : String(prev.topic || ''),
      };
    }
    if (incoming.custom_webhook) {
      const prev = next.channels.custom_webhook || {};
      const u = encryptField(incoming.custom_webhook.url ?? incoming.custom_webhook.webhookUrl, prev.urlEnc, prev.urlHint);
      const rawHdrs =
        incoming.custom_webhook.headers !== undefined
          ? typeof incoming.custom_webhook.headers === 'string'
            ? incoming.custom_webhook.headers
            : JSON.stringify(incoming.custom_webhook.headers || {})
          : undefined;
      const hd = encryptField(rawHdrs, prev.headersEnc, prev.headersHint);
      next.channels.custom_webhook = {
        enabled: incoming.custom_webhook.enabled !== undefined ? Boolean(incoming.custom_webhook.enabled) : Boolean(prev.enabled),
        urlEnc: u.enc,
        urlHint: u.hint,
        headersEnc: hd.enc,
        headersHint: hd.hint,
      };
    }

    this.db.setPreference('notifyConfig', next);
    this.db.logAudit({ actor: 'user', action: 'notify.config.update', target: 'notifyConfig', detail: { enabled: next.enabled } });
    return this.getConfig();
  }

  /** 解密并导出当前全部通知渠道敏感配置（仅供加密备份模块调用） */
  exportDecryptedSecrets() {
    const raw = this._getRawConfig();
    const out = {};
    for (const [k, ch] of Object.entries(raw.channels || {})) {
      if (!ch || typeof ch !== 'object') continue;
      out[k] = {
        enabled: Boolean(ch.enabled),
        ...(ch.webhookEnc ? { webhookUrl: this._decryptSafe(ch.webhookEnc) } : {}),
        ...(ch.secretEnc ? { secret: this._decryptSafe(ch.secretEnc) } : {}),
        ...(ch.sendKeyEnc ? { sendKey: this._decryptSafe(ch.sendKeyEnc) } : {}),
        ...(ch.tokenEnc ? { token: this._decryptSafe(ch.tokenEnc) } : {}),
        ...(ch.topic ? { topic: ch.topic } : {}),
        ...(ch.urlEnc ? { url: this._decryptSafe(ch.urlEnc) } : {}),
        ...(ch.headersEnc ? { headers: this._decryptSafe(ch.headersEnc) } : {}),
      };
    }
    return out;
  }

  _recordLog({ eventType, channelType, channelName, status, title, message, httpStatus = 0, error = '' }) {
    const id = createId('nlg');
    this.db.db
      .prepare(
        `INSERT INTO notify_logs (id, event_type, channel_type, channel_name, status, title, message, http_status, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        String(eventType || 'test'),
        String(channelType || 'unknown'),
        String(channelName || ''),
        String(status || 'sent'),
        String(title || '').slice(0, 160),
        String(message || '').slice(0, 400),
        Number(httpStatus || 0),
        sanitizeDiagnosticMessage(error || ''),
        nowIso()
      );

    // 保留最近 50 条推送日志
    this.db.db
      .prepare('DELETE FROM notify_logs WHERE id NOT IN (SELECT id FROM notify_logs ORDER BY created_at DESC LIMIT 50)')
      .run();
    return id;
  }

  listLogs({ limit = 50 } = {}) {
    const rows = this.db.db
      .prepare('SELECT * FROM notify_logs ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(50, Number(limit || 50))));
    return {
      ok: true,
      total: rows.length,
      logs: rows.map((r) => ({
        id: r.id,
        eventType: r.event_type,
        channelType: r.channel_type,
        channelName: r.channel_name,
        status: r.status,
        title: r.title,
        message: r.message,
        httpStatus: Number(r.http_status || 0),
        error: r.error || '',
        createdAt: r.created_at,
      })),
    };
  }

  async _sendSingleChannel(channelType, chCfg, { eventType, title, message, payload = {} }) {
    const meta = NOTIFY_CHANNEL_TYPES.find((c) => c.id === channelType);
    const channelName = meta?.name || channelType;
    const textBody = `【禾杨云盘工坊】${title}\n${message}`;

    try {
      let url = '';
      let headers = { 'Content-Type': 'application/json; charset=utf-8' };
      let body = '';

      if (channelType === 'wecom') {
        url = this._decryptSafe(chCfg.webhookEnc);
        if (!url) throw new Error('未配置企业微信机器人 Webhook');
        body = JSON.stringify({
          msgtype: 'markdown',
          markdown: { content: `### ${title}\n${message}\n> 来自禾杨云盘工坊` },
        });
      } else if (channelType === 'dingtalk') {
        url = this._decryptSafe(chCfg.webhookEnc);
        if (!url) throw new Error('未配置钉钉机器人 Webhook');
        const secret = this._decryptSafe(chCfg.secretEnc);
        if (secret) {
          const { timestamp, sign } = computeDingtalkSign(secret);
          const sep = url.includes('?') ? '&' : '?';
          url = `${url}${sep}timestamp=${timestamp}&sign=${sign}`;
        }
        body = JSON.stringify({
          msgtype: 'markdown',
          markdown: { title, text: `### ${title}\n\n${message}` },
        });
      } else if (channelType === 'feishu') {
        url = this._decryptSafe(chCfg.webhookEnc);
        if (!url) throw new Error('未配置飞书机器人 Webhook');
        const secret = this._decryptSafe(chCfg.secretEnc);
        const signFields = secret ? computeFeishuSign(secret) : {};
        body = JSON.stringify({
          ...signFields,
          msg_type: 'text',
          content: { text: textBody },
        });
      } else if (channelType === 'serverchan') {
        const sendKey = this._decryptSafe(chCfg.sendKeyEnc);
        if (!sendKey) throw new Error('未配置微信 Server酱 SendKey');
        url = `https://sctapi.ftqq.com/${encodeURIComponent(sendKey)}.send`;
        headers = { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' };
        const form = new URLSearchParams({ title, desp: message });
        body = form.toString();
      } else if (channelType === 'pushplus') {
        const token = this._decryptSafe(chCfg.tokenEnc);
        if (!token) throw new Error('未配置 PushPlus Token');
        url = 'https://www.pushplus.plus/send';
        body = JSON.stringify({
          token,
          title,
          content: message,
          template: 'markdown',
          ...(chCfg.topic ? { topic: chCfg.topic } : {}),
        });
      } else if (channelType === 'custom_webhook') {
        url = this._decryptSafe(chCfg.urlEnc);
        if (!url) throw new Error('未配置自定义 Webhook 地址');
        const extraHeaders = safeJsonParse(this._decryptSafe(chCfg.headersEnc), {});
        if (extraHeaders && typeof extraHeaders === 'object') {
          headers = { ...headers, ...extraHeaders };
        }
        body = JSON.stringify({
          source: 'heyang-pan-workbench',
          event: eventType,
          title,
          message,
          payload,
          timestamp: nowIso(),
        });
      } else {
        throw new Error(`未知通知渠道: ${channelType}`);
      }

      const raw = await this.httpClient(url, { method: 'POST', headers, body, timeoutMs: 12000 });
      const parsed = await readHttpResponse(raw);
      const bizErr =
        (parsed.json && typeof parsed.json.errcode === 'number' && parsed.json.errcode !== 0 && (parsed.json.errmsg || `errcode=${parsed.json.errcode}`)) ||
        (parsed.json && typeof parsed.json.code === 'number' && parsed.json.code !== 0 && parsed.json.code !== 200 && (parsed.json.msg || parsed.json.message || `code=${parsed.json.code}`)) ||
        '';

      if (!parsed.ok || bizErr) {
        const errText = bizErr || `HTTP ${parsed.status}`;
        this._recordLog({ eventType, channelType, channelName, status: 'failed', title, message, httpStatus: parsed.status, error: errText });
        return { ok: false, channelType, channelName, httpStatus: parsed.status, error: errText };
      }

      this._recordLog({ eventType, channelType, channelName, status: 'sent', title, message, httpStatus: parsed.status });
      return { ok: true, channelType, channelName, httpStatus: parsed.status };
    } catch (err) {
      const errMsg = sanitizeDiagnosticMessage(err?.message || err || '通知发送异常');
      this._recordLog({ eventType, channelType, channelName, status: 'failed', title, message, httpStatus: 0, error: errMsg });
      return { ok: false, channelType, channelName, httpStatus: 0, error: errMsg };
    }
  }

  /** 按事件订阅向全部已启用渠道推送通知 */
  async dispatchEvent(eventType, { title = '', message = '', payload = {}, force = false, onlyChannel = '' } = {}) {
    const raw = this._getRawConfig();
    if (!force && !raw.enabled) {
      return { ok: true, skipped: true, reason: '通知总开关未开启', results: [] };
    }
    if (!force && eventType !== 'test' && raw.events[eventType] === false) {
      return { ok: true, skipped: true, reason: `未订阅事件 ${eventType}`, results: [] };
    }

    const targets = NOTIFY_CHANNEL_TYPES.map((c) => c.id).filter((id) => {
      if (onlyChannel && id !== onlyChannel) return false;
      const ch = raw.channels[id];
      return Boolean(ch && (force ? Boolean(ch.webhookEnc || ch.sendKeyEnc || ch.tokenEnc || ch.urlEnc) : ch.enabled));
    });

    if (targets.length === 0) {
      return {
        ok: false,
        code: 'NO_NOTIFY_CHANNEL',
        message: onlyChannel ? `渠道 ${onlyChannel} 尚未配置凭据` : '尚未配置或启用任何通知渠道，请先在设置中填写 Webhook 或 Token',
        results: [],
      };
    }

    const results = await Promise.all(
      targets.map((chId) => this._sendSingleChannel(chId, raw.channels[chId], { eventType, title, message, payload }))
    );
    const succeeded = results.filter((r) => r.ok).length;
    return {
      ok: succeeded > 0,
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
      results,
      message: succeeded > 0 ? `已成功推送至 ${succeeded}/${results.length} 个通知渠道` : results[0]?.error || '全部通知渠道发送失败',
    };
  }

  /** 一键发送真实测试推送 */
  async sendTest({ channel = '', title = '禾杨云盘工坊 · 通知通道连通性测试', message = '' } = {}) {
    const bodyMsg =
      String(message || '').trim() ||
      `这是一条来自《禾杨云盘工坊》的真实实时测试通知，发送时间：${new Date().toLocaleString('zh-CN', { hour12: false })}。`;
    return this.dispatchEvent('test', {
      title,
      message: bodyMsg,
      force: true,
      onlyChannel: String(channel || '').trim().toLowerCase(),
    });
  }
}
