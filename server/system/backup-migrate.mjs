/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【一键数据完整备份与换机无损迁移引擎 (server/system/backup-migrate.mjs)】
 * 1. 导出结构化 JSON 备份包 (schema: heyang-pan-backup/v1)，含 SHA-256 完整性校验；
 * 2. 涵盖 preferences, search_sources, library_items, library_links, promo_templates, autopost_tasks, notify_config, hotFolder；
 * 3. 若勾选 includeCredentials，强制要求迁移口令 passphrase (>= 6 位)，使用 PBKDF2-SHA256 (120,000 轮) + AES-256-GCM
 *    端到端加密号池/通知/搜索源/机器人凭据，绝不明文导出任何密钥；
 * 4. 导入支持 merge（合并保留）与 replace（覆盖恢复），解密后用新机本地 AES-256-GCM 保险箱重新落盘；
 * 5. 物理隔离红线：严禁导出或触碰四重私密隔离舱 (personal-vault.db)。
 */
import crypto from 'node:crypto';
import { nowIso, safeJsonParse } from '../db/database.mjs';
import { buildCredentialHint } from '../cloud/vault.mjs';

export const BACKUP_SCHEMA = 'heyang-pan-backup/v1';
export const BACKUP_VERSION = 1;
const PBKDF2_ITERATIONS = 120000;

function encryptSecretsWithPassphrase(secretsObj, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(String(passphrase), salt, PBKDF2_ITERATIONS, 32, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(secretsObj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'PBKDF2-SHA256-AES-256-GCM',
    iterations: PBKDF2_ITERATIONS,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptSecretsWithPassphrase(encBlock, passphrase) {
  if (!encBlock || typeof encBlock !== 'object') return null;
  const salt = Buffer.from(String(encBlock.salt || ''), 'base64');
  const iv = Buffer.from(String(encBlock.iv || ''), 'base64');
  const tag = Buffer.from(String(encBlock.tag || ''), 'base64');
  const ciphertext = Buffer.from(String(encBlock.ciphertext || ''), 'base64');
  const iterations = Math.max(10000, Number(encBlock.iterations || PBKDF2_ITERATIONS));
  const key = crypto.pbkdf2Sync(String(passphrase), salt, iterations, 32, 'sha256');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

function computePayloadChecksum(dataObj) {
  return crypto.createHash('sha256').update(JSON.stringify(dataObj), 'utf8').digest('hex');
}

function stripEncryptedPrefFields(prefs) {
  const copy = structuredClone(prefs || {});
  if (copy.opc) {
    delete copy.opc.tokenEnc;
  }
  if (copy.agent) {
    delete copy.agent.apiKeyEnc;
    if (copy.agent.profiles && typeof copy.agent.profiles === 'object') {
      for (const p of Object.values(copy.agent.profiles)) {
        if (p && typeof p === 'object') delete p.apiKeyEnc;
      }
    }
  }
  if (copy.remoteAccess) {
    delete copy.remoteAccess.mobileTokenEnc;
  }
  if (copy.notifyConfig?.channels) {
    for (const ch of Object.values(copy.notifyConfig.channels)) {
      if (!ch || typeof ch !== 'object') continue;
      delete ch.webhookEnc;
      delete ch.secretEnc;
      delete ch.sendKeyEnc;
      delete ch.tokenEnc;
      delete ch.urlEnc;
      delete ch.headersEnc;
    }
  }
  return copy;
}

export class BackupMigrateManager {
  constructor({ db, vault, notifier = null } = {}) {
    this.db = db;
    this.vault = vault;
    this.notifier = notifier;
  }

  _decryptLocalSafe(enc) {
    if (!enc) return '';
    try {
      return this.vault.decryptJsonOrString(enc);
    } catch {
      return '';
    }
  }

  /** 导出完整结构化 JSON 备份包 */
  exportBackup({ includeCredentials = false, passphrase = '' } = {}) {
    const withCreds = Boolean(includeCredentials);
    const cleanPass = String(passphrase || '');
    if (withCreds && cleanPass.length < 6) {
      return {
        ok: false,
        status: 400,
        code: 'PASSPHRASE_TOO_SHORT',
        message: '包含加密凭据导出时，必须设置不少于 6 位的迁移保护口令 (passphrase)',
      };
    }

    const rawPrefs = this.db.getAllPreferences();
    const safePrefs = stripEncryptedPrefFields(rawPrefs);
    const sources = this.db.db.prepare('SELECT * FROM search_sources ORDER BY priority ASC, created_at ASC').all();
    const accounts = this.db.db.prepare('SELECT * FROM pool_accounts ORDER BY tier ASC, created_at ASC').all();
    const libraryItems = this.db.db.prepare('SELECT * FROM library_items ORDER BY created_at ASC').all();
    const libraryLinks = this.db.db.prepare('SELECT * FROM library_links ORDER BY created_at ASC').all();
    const promoTemplates = this.db.db.prepare('SELECT * FROM promo_templates ORDER BY is_builtin DESC, created_at ASC').all();
    const autopostTasks = this.db.db.prepare('SELECT * FROM autopost_tasks ORDER BY created_at ASC').all();

    const data = {
      preferences: safePrefs,
      hotFolder: safePrefs.hotFolder || {},
      notify_config: {
        enabled: Boolean(safePrefs.notifyConfig?.enabled),
        events: safePrefs.notifyConfig?.events || {},
      },
      search_sources: sources.map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        base_url: r.base_url,
        headers_json: r.headers_json,
        mapping_json: r.mapping_json,
        enabled: r.enabled,
        priority: r.priority,
        timeout_ms: r.timeout_ms,
        created_at: r.created_at,
        updated_at: r.updated_at,
      })),
      pool_accounts: accounts.map((r) => ({
        id: r.id,
        provider: r.provider,
        name: r.name,
        role: r.role,
        tier: r.tier,
        weight: r.weight,
        enabled: r.enabled,
        min_free_bytes: r.min_free_bytes,
        temp_dir: r.temp_dir,
        temp_ttl_hours: r.temp_ttl_hours,
        extra_json: r.extra_json,
        is_demo: r.is_demo,
        created_at: r.created_at,
        updated_at: r.updated_at,
      })),
      library_items: libraryItems,
      library_links: libraryLinks,
      promo_templates: promoTemplates,
      autopost_rules: autopostTasks.map((t) => ({
        id: t.id,
        name: t.name,
        enabled: t.enabled,
        platform: t.platform,
        target_id: t.target_id,
        template_id: t.template_id,
        interval_minutes: t.interval_minutes,
        active_hours_start: t.active_hours_start,
        active_hours_end: t.active_hours_end,
        category_filter: t.category_filter,
        created_at: t.created_at,
        updated_at: t.updated_at,
      })),
    };

    let encryptedSecrets = null;
    if (withCreds) {
      const rawAgent = rawPrefs.agent && typeof rawPrefs.agent === 'object' ? rawPrefs.agent : {};
      const rawAgentProfiles = rawAgent.profiles && typeof rawAgent.profiles === 'object' ? rawAgent.profiles : {};
      const agentProfileApiKeys = {};
      for (const slotKey of ['magpie', 'heyangai', 'byok']) {
        const encVal = rawAgentProfiles[slotKey]?.apiKeyEnc || '';
        agentProfileApiKeys[slotKey] = encVal ? this._decryptLocalSafe(encVal) : '';
      }
      const activePreset = String(rawAgent.providerPreset || 'magpie');
      const fallbackTopAgentKey = rawAgent.apiKeyEnc ? this._decryptLocalSafe(rawAgent.apiKeyEnc) : '';
      const secretsBundle = {
        poolCredentials: Object.fromEntries(
          accounts.filter((a) => a.credential_enc).map((a) => [a.id, this._decryptLocalSafe(a.credential_enc)])
        ),
        sourceApiKeys: Object.fromEntries(
          sources.filter((s) => s.api_key_enc).map((s) => [s.id, this._decryptLocalSafe(s.api_key_enc)])
        ),
        autopostEndpoints: Object.fromEntries(
          autopostTasks
            .filter((t) => t.endpoint_enc || t.secret_enc)
            .map((t) => [
              t.id,
              {
                endpoint: this._decryptLocalSafe(t.endpoint_enc),
                secret: this._decryptLocalSafe(t.secret_enc),
              },
            ])
        ),
        notifyChannels: this.notifier ? this.notifier.exportDecryptedSecrets() : {},
        agentApiKey: agentProfileApiKeys[activePreset] || fallbackTopAgentKey,
        agentProfileApiKeys,
        opcToken: rawPrefs.opc?.tokenEnc ? this._decryptLocalSafe(rawPrefs.opc.tokenEnc) : '',
      };
      encryptedSecrets = encryptSecretsWithPassphrase(secretsBundle, cleanPass);
    }

    const backup = {
      schema: BACKUP_SCHEMA,
      version: BACKUP_VERSION,
      exportedAt: nowIso(),
      includesCredentials: withCreds,
      checksumSha256: computePayloadChecksum(data),
      counts: {
        sources: data.search_sources.length,
        accounts: data.pool_accounts.length,
        libraryItems: data.library_items.length,
        libraryLinks: data.library_links.length,
        promoTemplates: data.promo_templates.length,
        autopostRules: data.autopost_rules.length,
      },
      data,
      encryptedSecrets,
    };

    this.db.logAudit({
      actor: 'user',
      action: 'system.backup.export',
      target: 'backup',
      detail: { includesCredentials: withCreds, counts: backup.counts },
    });

    return {
      ok: true,
      filename: `heyang-pan-backup-${new Date().toISOString().slice(0, 10)}.json`,
      backup,
    };
  }

  /** 无损导入并恢复备份包（merge 合并 / replace 覆盖） */
  importBackup({ backupJson, backup, passphrase = '', mode = 'merge' } = {}) {
    const restoreMode = String(mode || 'merge').trim().toLowerCase() === 'replace' ? 'replace' : 'merge';
    let parsed = backup ?? backupJson;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        return { ok: false, status: 400, code: 'INVALID_BACKUP_JSON', message: '备份文件不是合法的 JSON 格式' };
      }
    }
    if (!parsed || typeof parsed !== 'object' || parsed.schema !== BACKUP_SCHEMA || Number(parsed.version) !== BACKUP_VERSION || !parsed.data) {
      return { ok: false, status: 400, code: 'INVALID_BACKUP_SCHEMA', message: `备份包格式或版本不受支持（期望 ${BACKUP_SCHEMA}）` };
    }

    const expectedChecksum = computePayloadChecksum(parsed.data);
    if (parsed.checksumSha256 && parsed.checksumSha256 !== expectedChecksum) {
      return { ok: false, status: 400, code: 'CHECKSUM_MISMATCH', message: '备份包 SHA-256 完整性校验失败，文件可能已损坏或被篡改' };
    }

    let decryptedSecrets = null;
    if (parsed.encryptedSecrets) {
      const cleanPass = String(passphrase || '');
      if (!cleanPass) {
        return {
          ok: false,
          status: 400,
          code: 'PASSPHRASE_REQUIRED',
          message: '该备份包含加密号池凭据，请输入导出时设置的迁移保护口令 (passphrase)',
        };
      }
      try {
        decryptedSecrets = decryptSecretsWithPassphrase(parsed.encryptedSecrets, cleanPass);
      } catch {
        return {
          ok: false,
          status: 401,
          code: 'INVALID_PASSPHRASE',
          message: '迁移保护口令不正确，无法解密备份包中的凭据（当前数据未做任何改动）',
        };
      }
    }

    const d = parsed.data;
    const restored = {
      preferences: 0,
      sources: 0,
      accounts: 0,
      libraryItems: 0,
      libraryLinks: 0,
      promoTemplates: 0,
      autopostRules: 0,
    };

    const ts = nowIso();
    this.db.db.exec('BEGIN');
    try {
      if (restoreMode === 'replace') {
        this.db.db.exec('DELETE FROM library_links; DELETE FROM library_items; DELETE FROM search_sources; DELETE FROM pool_accounts; DELETE FROM autopost_tasks; DELETE FROM promo_templates WHERE is_builtin = 0;');
      }

      // 1. 恢复偏好（按 3 槽严格合并/重新加密 agentProfileApiKeys，merge 模式绝不抹空本机已有槽位密钥）
      if (d.preferences && typeof d.preferences === 'object') {
        const nextPrefs = structuredClone(d.preferences);
        if (nextPrefs.agent && typeof nextPrefs.agent === 'object') {
          const curAgent = this.db.getPreference('agent') || {};
          const curProfiles = curAgent.profiles && typeof curAgent.profiles === 'object' ? curAgent.profiles : {};
          const incAgent = structuredClone(nextPrefs.agent);
          const incProfiles = incAgent.profiles && typeof incAgent.profiles === 'object' ? incAgent.profiles : {};
          const activePreset = String(incAgent.providerPreset || curAgent.providerPreset || 'magpie');
          const decProfileKeys =
            decryptedSecrets?.agentProfileApiKeys && typeof decryptedSecrets.agentProfileApiKeys === 'object'
              ? decryptedSecrets.agentProfileApiKeys
              : null;
          const slotKeys = new Set(['magpie', 'heyangai', 'byok', ...Object.keys(curProfiles), ...Object.keys(incProfiles)]);
          const mergedProfiles = {};
          for (const k of slotKeys) {
            const curSlot = curProfiles[k] && typeof curProfiles[k] === 'object' ? curProfiles[k] : {};
            const incSlot = incProfiles[k] && typeof incProfiles[k] === 'object' ? incProfiles[k] : {};
            const mergedSlot = restoreMode === 'merge' ? { ...curSlot, ...incSlot } : { ...incSlot };
            if (!incProfiles[k] && !incAgent.profiles && k === activePreset) {
              if (mergedSlot.baseUrl === undefined && incAgent.baseUrl !== undefined) mergedSlot.baseUrl = incAgent.baseUrl;
              if (mergedSlot.model === undefined && incAgent.model !== undefined) mergedSlot.model = incAgent.model;
            }
            let restoredPlain = decProfileKeys ? String(decProfileKeys[k] || '') : '';
            if (!restoredPlain && !decProfileKeys && k === activePreset && decryptedSecrets?.agentApiKey) {
              restoredPlain = String(decryptedSecrets.agentApiKey);
            }
            if (restoredPlain) {
              const hint = buildCredentialHint(restoredPlain);
              mergedSlot.apiKeyEnc = this.vault.encrypt(restoredPlain);
              mergedSlot.apiKeyMasked = hint;
              mergedSlot.apiKeyHint = hint;
            } else if (restoreMode === 'merge' && curSlot.apiKeyEnc) {
              // 免凭据 merge 导入：严格保留本机已有槽位密文与掩码，绝不抹空
              mergedSlot.apiKeyEnc = curSlot.apiKeyEnc;
              mergedSlot.apiKeyMasked = curSlot.apiKeyMasked || curSlot.apiKeyHint || '';
              if (curSlot.apiKeyHint) mergedSlot.apiKeyHint = curSlot.apiKeyHint;
            } else {
              mergedSlot.apiKeyEnc = '';
              mergedSlot.apiKeyMasked = '';
              if ('apiKeyHint' in mergedSlot) mergedSlot.apiKeyHint = '';
            }
            mergedProfiles[k] = mergedSlot;
          }
          const activeMerged = mergedProfiles[activePreset] || {};
          nextPrefs.agent = {
            ...(restoreMode === 'merge' ? curAgent : {}),
            ...incAgent,
            providerPreset: activePreset,
            baseUrl: activeMerged.baseUrl ?? incAgent.baseUrl ?? '',
            model: activeMerged.model ?? incAgent.model ?? '',
            apiKeyEnc: activeMerged.apiKeyEnc || '',
            apiKeyHint: activeMerged.apiKeyMasked || '',
            apiKeyMasked: activeMerged.apiKeyMasked || '',
            profiles: mergedProfiles,
          };
        }
        if (decryptedSecrets?.opcToken) {
          nextPrefs.opc = {
            ...(nextPrefs.opc || {}),
            tokenEnc: this.vault.encrypt(decryptedSecrets.opcToken),
            tokenHint: buildCredentialHint(decryptedSecrets.opcToken),
          };
        }
        this.db.updatePreferences(nextPrefs);
        restored.preferences = Object.keys(nextPrefs).length;
      }

      // 2. 恢复搜索源
      const upsertSource = this.db.db.prepare(
        `INSERT INTO search_sources (
          id, name, type, base_url, api_key_enc, api_key_hint, headers_json, mapping_json,
          enabled, priority, timeout_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, type = excluded.type, base_url = excluded.base_url,
          api_key_enc = CASE WHEN excluded.api_key_enc != '' THEN excluded.api_key_enc ELSE search_sources.api_key_enc END,
          api_key_hint = CASE WHEN excluded.api_key_hint != '' THEN excluded.api_key_hint ELSE search_sources.api_key_hint END,
          headers_json = excluded.headers_json, mapping_json = excluded.mapping_json,
          enabled = excluded.enabled, priority = excluded.priority, timeout_ms = excluded.timeout_ms, updated_at = excluded.updated_at`
      );
      for (const s of Array.isArray(d.search_sources) ? d.search_sources : []) {
        const rawKey = decryptedSecrets?.sourceApiKeys?.[s.id] || '';
        const enc = rawKey ? this.vault.encrypt(rawKey) : '';
        const hint = rawKey ? buildCredentialHint(rawKey) : '';
        upsertSource.run(
          s.id,
          s.name || '恢复搜索源',
          s.type || 'pan_relay',
          s.base_url || '',
          enc,
          hint,
          typeof s.headers_json === 'string' ? s.headers_json : JSON.stringify(s.headers_json || {}),
          typeof s.mapping_json === 'string' ? s.mapping_json : JSON.stringify(s.mapping_json || {}),
          s.enabled ? 1 : 0,
          Number(s.priority ?? 10),
          Number(s.timeout_ms || 12000),
          s.created_at || ts,
          ts
        );
        restored.sources += 1;
      }

      // 3. 恢复号池账号（有解密凭据时自动以本机 AES-256-GCM 密钥重新加密写入）
      const upsertAcc = this.db.db.prepare(
        `INSERT INTO pool_accounts (
          id, provider, name, role, tier, weight, current_weight, enabled, status,
          credential_enc, credential_hint, min_free_bytes, temp_dir, temp_ttl_hours,
          extra_json, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, role = excluded.role, tier = excluded.tier, weight = excluded.weight,
          enabled = excluded.enabled,
          status = CASE WHEN excluded.credential_enc != '' THEN 'ready' ELSE pool_accounts.status END,
          credential_enc = CASE WHEN excluded.credential_enc != '' THEN excluded.credential_enc ELSE pool_accounts.credential_enc END,
          credential_hint = CASE WHEN excluded.credential_hint != '' THEN excluded.credential_hint ELSE pool_accounts.credential_hint END,
          min_free_bytes = excluded.min_free_bytes, temp_dir = excluded.temp_dir, temp_ttl_hours = excluded.temp_ttl_hours,
          extra_json = excluded.extra_json, updated_at = excluded.updated_at`
      );
      for (const a of Array.isArray(d.pool_accounts) ? d.pool_accounts : []) {
        const rawCred = decryptedSecrets?.poolCredentials?.[a.id];
        const credEnc = rawCred ? this.vault.encrypt(rawCred) : '';
        const credHint = rawCred ? buildCredentialHint(rawCred) : '';
        upsertAcc.run(
          a.id,
          a.provider,
          a.name || '恢复账号',
          a.role || 'promo',
          Number(a.tier || 1),
          Number(a.weight || 10),
          a.enabled ? 1 : 0,
          credEnc ? 'ready' : 'unconfigured',
          credEnc,
          credHint,
          Number(a.min_free_bytes || 5 * 1024 ** 3),
          a.temp_dir || '/HeyangPan_Temp',
          Number(a.temp_ttl_hours || 24),
          typeof a.extra_json === 'string' ? a.extra_json : JSON.stringify(a.extra_json || {}),
          a.is_demo ? 1 : 0,
          a.created_at || ts,
          ts
        );
        restored.accounts += 1;
      }

      // 4. 恢复多盘资料库条目与链接
      const upsertLibItem = this.db.db.prepare(
        `INSERT INTO library_items (
          id, title, aliases_json, category, tags_json, summary, source_type, local_path,
          size_bytes, file_count, google_backup_status, google_backup_path, opc_handoff_status,
          opc_handoff_at, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title, aliases_json = excluded.aliases_json, category = excluded.category,
          tags_json = excluded.tags_json, summary = excluded.summary, size_bytes = excluded.size_bytes,
          file_count = excluded.file_count, google_backup_status = excluded.google_backup_status,
          google_backup_path = excluded.google_backup_path, updated_at = excluded.updated_at`
      );
      for (const it of Array.isArray(d.library_items) ? d.library_items : []) {
        upsertLibItem.run(
          it.id,
          it.title,
          it.aliases_json || '[]',
          it.category || 'other',
          it.tags_json || '[]',
          it.summary || '',
          it.source_type || 'import',
          it.local_path || '',
          Number(it.size_bytes || 0),
          Number(it.file_count || 0),
          it.google_backup_status || 'none',
          it.google_backup_path || '',
          it.opc_handoff_status || 'none',
          it.opc_handoff_at || null,
          it.is_demo ? 1 : 0,
          it.created_at || ts,
          ts
        );
        restored.libraryItems += 1;
      }

      const upsertLibLink = this.db.db.prepare(
        `INSERT INTO library_links (
          id, item_id, provider, share_url, passcode, account_id, status, alive, is_void,
          http_status, last_reason, last_checked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          share_url = excluded.share_url, passcode = excluded.passcode, status = excluded.status,
          alive = excluded.alive, is_void = excluded.is_void, updated_at = excluded.updated_at`
      );
      for (const lnk of Array.isArray(d.library_links) ? d.library_links : []) {
        upsertLibLink.run(
          lnk.id,
          lnk.item_id,
          lnk.provider,
          lnk.share_url,
          lnk.passcode || '',
          lnk.account_id || '',
          lnk.status || 'unknown',
          lnk.alive === null || lnk.alive === undefined ? null : lnk.alive ? 1 : 0,
          lnk.is_void ? 1 : 0,
          Number(lnk.http_status || 0),
          lnk.last_reason || '',
          lnk.last_checked_at || null,
          lnk.created_at || ts,
          ts
        );
        restored.libraryLinks += 1;
      }

      // 5. 恢复 9 大平台排版模板
      const upsertTpl = this.db.db.prepare(
        `INSERT INTO promo_templates (
          id, platform, name, is_builtin, blocks_json, hashtags_json, footer_text, link_style, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, blocks_json = excluded.blocks_json, hashtags_json = excluded.hashtags_json,
          footer_text = excluded.footer_text, link_style = excluded.link_style, updated_at = excluded.updated_at`
      );
      for (const tpl of Array.isArray(d.promo_templates) ? d.promo_templates : []) {
        upsertTpl.run(
          tpl.id,
          tpl.platform,
          tpl.name,
          tpl.is_builtin ? 1 : 0,
          tpl.blocks_json || '[]',
          tpl.hashtags_json || '[]',
          tpl.footer_text || '',
          tpl.link_style || 'bullet',
          tpl.created_at || ts,
          ts
        );
        restored.promoTemplates += 1;
      }

      // 6. 恢复合规群机器人定时推送任务
      const upsertTask = this.db.db.prepare(
        `INSERT INTO autopost_tasks (
          id, name, enabled, platform, target_id, endpoint_enc, endpoint_hint, secret_enc, secret_hint,
          template_id, interval_minutes, active_hours_start, active_hours_end, category_filter, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, enabled = excluded.enabled, platform = excluded.platform, target_id = excluded.target_id,
          endpoint_enc = CASE WHEN excluded.endpoint_enc != '' THEN excluded.endpoint_enc ELSE autopost_tasks.endpoint_enc END,
          endpoint_hint = CASE WHEN excluded.endpoint_hint != '' THEN excluded.endpoint_hint ELSE autopost_tasks.endpoint_hint END,
          secret_enc = CASE WHEN excluded.secret_enc != '' THEN excluded.secret_enc ELSE autopost_tasks.secret_enc END,
          secret_hint = CASE WHEN excluded.secret_hint != '' THEN excluded.secret_hint ELSE autopost_tasks.secret_hint END,
          template_id = excluded.template_id, interval_minutes = excluded.interval_minutes,
          active_hours_start = excluded.active_hours_start, active_hours_end = excluded.active_hours_end,
          category_filter = excluded.category_filter, updated_at = excluded.updated_at`
      );
      for (const r of Array.isArray(d.autopost_rules) ? d.autopost_rules : []) {
        const epSec = decryptedSecrets?.autopostEndpoints?.[r.id] || {};
        const epEnc = epSec.endpoint ? this.vault.encrypt(epSec.endpoint) : '';
        const epHint = epSec.endpoint ? buildCredentialHint(epSec.endpoint) : '';
        const secEnc = epSec.secret ? this.vault.encrypt(epSec.secret) : '';
        const secHint = epSec.secret ? buildCredentialHint(epSec.secret) : '';
        upsertTask.run(
          r.id,
          r.name || '恢复推送任务',
          r.enabled ? 1 : 0,
          r.platform || 'wecom',
          r.target_id || '',
          epEnc,
          epHint,
          secEnc,
          secHint,
          r.template_id || '',
          Number(r.interval_minutes || 60),
          Number(r.active_hours_start ?? 9),
          Number(r.active_hours_end ?? 22),
          r.category_filter || 'all',
          r.created_at || ts,
          ts
        );
        restored.autopostRules += 1;
      }

      this.db.db.exec('COMMIT');
    } catch (err) {
      this.db.db.exec('ROLLBACK');
      return { ok: false, status: 500, code: 'IMPORT_FAILED', message: `恢复备份失败，已回滚事务：${err?.message || err}` };
    }

    // 7. 若有通知渠道加密凭据，经 Notifier 重新加密写入本地保险箱
    if (this.notifier && decryptedSecrets?.notifyChannels && Object.keys(decryptedSecrets.notifyChannels).length > 0) {
      this.notifier.updateConfig({
        enabled: d.notify_config?.enabled,
        events: d.notify_config?.events,
        channels: decryptedSecrets.notifyChannels,
      });
    }

    this.db.logAudit({
      actor: 'user',
      action: 'system.backup.import',
      target: 'backup',
      detail: { mode: restoreMode, credentialsRestored: Boolean(decryptedSecrets), restored },
    });

    return {
      ok: true,
      mode: restoreMode,
      credentialsRestored: Boolean(decryptedSecrets),
      restored,
      message: `备份已按「${restoreMode === 'replace' ? '覆盖替换' : '无损合并'}」模式恢复：资料库 ${restored.libraryItems} 条 / 链接 ${restored.libraryLinks} 条 / 账号 ${restored.accounts} 个 / 搜索源 ${restored.sources} 个`,
    };
  }
}
