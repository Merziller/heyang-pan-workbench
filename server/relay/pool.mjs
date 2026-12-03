/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【Pan-Relay 精髓多账号分层加权号池与熔断引擎 (server/relay/pool.mjs)】
 * 1. 多账号分层平滑加权轮询 (Tiered Smooth Weighted Round-Robin, SWRR)；
 * 2. 严格容量熔断：剩余空间低于 max(5GiB, requiredBytes) 时先尝试清理临时转存目录并重探，仍不足则熔断；
 * 3. 401/429 自动熔断冷却与故障切换，凭据经 AES-256-GCM 加密入库，API 响应绝不泄漏明文；
 * 4. 支持临时转存区 TTL 自动回收与 8+1+扩展网盘全景总览。
 */
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';
import { buildCredentialHint } from '../cloud/vault.mjs';
import { PROVIDER_MATRIX, createProviderClient, getProviderMeta } from '../cloud/registry.mjs';
import { detectNetdiskProvider } from '../cloud/link-checker.mjs';
import { GoogleDriveColdBackupProvider } from '../cloud/google-drive.mjs';

export const DEFAULT_MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB

export class AccountPoolManager {
  constructor({
    db,
    vault,
    eventBus = null,
    httpClient = null,
    execFileFn = null,
    spawnFn = null,
    providerFactory = null,
  } = {}) {
    this.db = db;
    this.vault = vault;
    this.eventBus = eventBus;
    this.httpClient = httpClient;
    this.execFileFn = execFileFn;
    this.spawnFn = spawnFn;
    this.providerFactory = providerFactory;
    this._swrrWeights = new Map();
  }

  _emit(event, payload) {
    if (this.eventBus && typeof this.eventBus.emit === 'function') {
      this.eventBus.emit(event, payload);
    }
  }

  _serializeAccount(row) {
    if (!row) return null;
    const nowMs = Date.now();
    const circuitUntilMs = row.circuit_open_until ? Date.parse(row.circuit_open_until) : 0;
    const circuitOpen = Boolean(circuitUntilMs && circuitUntilMs > nowMs);
    const total = Number(row.quota_total_bytes || 0);
    const used = Number(row.quota_used_bytes || 0);
    const free = Number(row.quota_free_bytes || 0);
    const usagePercent = total > 0 ? Math.min(100, Math.round((used / total) * 1000) / 10) : 0;

    return {
      id: row.id,
      provider: row.provider,
      providerName: getProviderMeta(row.provider)?.name || row.provider,
      name: row.name,
      role: row.role,
      tier: Number(row.tier || 1),
      weight: Number(row.weight || 10),
      enabled: Boolean(row.enabled),
      status: circuitOpen ? 'circuit_open' : row.status,
      hasCredential: Boolean(row.credential_enc),
      credentialHint: row.credential_hint || '',
      quotaTotalBytes: total,
      quotaUsedBytes: used,
      quotaFreeBytes: free,
      usagePercent,
      minFreeBytes: Number(row.min_free_bytes || DEFAULT_MIN_FREE_BYTES),
      tempDir: row.temp_dir || '/HeyangPan_Temp',
      tempTtlHours: Number(row.temp_ttl_hours || 24),
      circuitOpen,
      circuitOpenUntil: row.circuit_open_until || null,
      failCount: Number(row.fail_count || 0),
      lastError: row.last_error || '',
      lastProbedAt: row.last_probed_at || null,
      extra: safeJsonParse(row.extra_json, {}),
      isDemo: Boolean(row.is_demo),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listAccounts({ provider = '', enabledOnly = false } = {}) {
    let sql = 'SELECT * FROM pool_accounts WHERE 1=1';
    const params = [];
    if (provider) {
      sql += ' AND provider = ?';
      params.push(String(provider).trim().toLowerCase());
    }
    if (enabledOnly) {
      sql += ' AND enabled = 1';
    }
    sql += ' ORDER BY tier ASC, weight DESC, created_at ASC';
    const rows = this.db.db.prepare(sql).all(...params);
    return rows.map((r) => this._serializeAccount(r));
  }

  getAccountRow(id) {
    return this.db.db.prepare('SELECT * FROM pool_accounts WHERE id = ?').get(String(id || '').trim()) || null;
  }

  getAccount(id) {
    return this._serializeAccount(this.getAccountRow(id));
  }

  createAccount(input = {}) {
    const provider = String(input.provider || '').trim().toLowerCase();
    if (!provider || !getProviderMeta(provider)) {
      throw new Error(`不支持的网盘类型: ${provider || '(空)'}`);
    }
    const name = String(input.name || `${getProviderMeta(provider).name}账号`).trim();
    const id = createId('acc');
    const ts = nowIso();
    const credential = input.credential ?? input.cookie ?? input.token ?? '';
    const credEnc = credential ? this.vault.encrypt(credential) : '';
    const credHint = credential ? buildCredentialHint(credential) : '';
    const minFree = Math.max(
      0,
      Number(input.minFreeBytes ?? input.min_free_bytes ?? DEFAULT_MIN_FREE_BYTES)
    );

    this.db.db
      .prepare(
        `INSERT INTO pool_accounts (
          id, provider, name, role, tier, weight, current_weight, enabled, status,
          credential_enc, credential_hint, quota_total_bytes, quota_used_bytes, quota_free_bytes,
          min_free_bytes, temp_dir, temp_ttl_hours, extra_json, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        provider,
        name,
        String(input.role || 'promo').trim(),
        Math.max(1, Number(input.tier || 1)),
        Math.max(1, Number(input.weight || 10)),
        input.enabled === false ? 0 : 1,
        credEnc ? 'ready' : 'unconfigured',
        credEnc,
        credHint,
        Number(input.quotaTotalBytes || 0),
        Number(input.quotaUsedBytes || 0),
        Number(input.quotaFreeBytes || 0),
        minFree,
        String(input.tempDir || input.temp_dir || '/HeyangPan_Temp').trim(),
        Math.max(1, Number(input.tempTtlHours ?? input.temp_ttl_hours ?? 24)),
        JSON.stringify(input.extra || {}),
        input.isDemo ? 1 : 0,
        ts,
        ts
      );

    this.db.logAudit({ actor: 'user', action: 'pool.account.create', target: id, detail: { provider, name } });
    return this.getAccount(id);
  }

  updateAccount(id, patch = {}) {
    const existing = this.getAccountRow(id);
    if (!existing) return null;

    const nextName = patch.name !== undefined ? String(patch.name).trim() || existing.name : existing.name;
    const nextRole = patch.role !== undefined ? String(patch.role).trim() : existing.role;
    const nextTier = patch.tier !== undefined ? Math.max(1, Number(patch.tier || 1)) : existing.tier;
    const nextWeight = patch.weight !== undefined ? Math.max(1, Number(patch.weight || 10)) : existing.weight;
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
    const nextMinFree =
      patch.minFreeBytes !== undefined ? Math.max(0, Number(patch.minFreeBytes)) : existing.min_free_bytes;
    const nextTempDir = patch.tempDir !== undefined ? String(patch.tempDir).trim() : existing.temp_dir;
    const nextTempTtl =
      patch.tempTtlHours !== undefined ? Math.max(1, Number(patch.tempTtlHours)) : existing.temp_ttl_hours;
    const nextExtra =
      patch.extra !== undefined
        ? JSON.stringify({ ...safeJsonParse(existing.extra_json, {}), ...(patch.extra || {}) })
        : existing.extra_json;

    let credEnc = existing.credential_enc;
    let credHint = existing.credential_hint;
    let nextStatus = patch.status !== undefined ? String(patch.status) : existing.status;
    let circuitUntil = patch.resetCircuit ? null : existing.circuit_open_until;
    let failCount = patch.resetCircuit ? 0 : existing.fail_count;

    const rawCred = patch.credential ?? patch.cookie ?? patch.token;
    if (rawCred !== undefined) {
      if (rawCred === '' || rawCred === null) {
        credEnc = '';
        credHint = '';
        nextStatus = 'unconfigured';
      } else {
        credEnc = this.vault.encrypt(rawCred);
        credHint = buildCredentialHint(rawCred);
        nextStatus = 'ready';
        circuitUntil = null;
        failCount = 0;
      }
    }

    this.db.db
      .prepare(
        `UPDATE pool_accounts
         SET name = ?, role = ?, tier = ?, weight = ?, enabled = ?, status = ?,
             credential_enc = ?, credential_hint = ?, min_free_bytes = ?,
             temp_dir = ?, temp_ttl_hours = ?, circuit_open_until = ?, fail_count = ?,
             extra_json = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextName,
        nextRole,
        nextTier,
        nextWeight,
        nextEnabled,
        nextStatus,
        credEnc,
        credHint,
        nextMinFree,
        nextTempDir,
        nextTempTtl,
        circuitUntil,
        failCount,
        nextExtra,
        nowIso(),
        id
      );

    this.db.logAudit({ actor: 'user', action: 'pool.account.update', target: id, detail: { provider: existing.provider } });
    return this.getAccount(id);
  }

  deleteAccount(id) {
    const existing = this.getAccountRow(id);
    if (!existing) return false;
    this.db.db.prepare('DELETE FROM pool_accounts WHERE id = ?').run(id);
    this._swrrWeights.delete(id);
    this.db.logAudit({ actor: 'user', action: 'pool.account.delete', target: id, detail: { provider: existing.provider } });
    return true;
  }

  _createClientForRow(row) {
    const credential = row.credential_enc ? this.vault.decryptJsonOrString(row.credential_enc) : '';
    const onCredentialRotated = async (rotated) => {
      const enc = this.vault.encrypt(rotated);
      const hint = buildCredentialHint(rotated);
      this.db.db
        .prepare('UPDATE pool_accounts SET credential_enc = ?, credential_hint = ?, updated_at = ? WHERE id = ?')
        .run(enc, hint, nowIso(), row.id);
    };

    if (typeof this.providerFactory === 'function') {
      return this.providerFactory({ account: this._serializeAccount(row), credential, onCredentialRotated });
    }
    return createProviderClient({
      provider: row.provider,
      credential,
      httpClient: this.httpClient,
      execFileFn: this.execFileFn,
      spawnFn: this.spawnFn,
      onCredentialRotated,
    });
  }

  /** 探活指定账号并回写配额 */
  async probeAccount(id) {
    const row = this.getAccountRow(id);
    if (!row) return { ok: false, code: 'ACCOUNT_NOT_FOUND', message: '账号不存在' };
    const client = this._createClientForRow(row);
    if (!client || typeof client.checkAuthAndQuota !== 'function') {
      return { ok: false, code: 'CAPABILITY_UNSUPPORTED', message: `${row.provider} 仅支持免登录测活，不支持账号配额探活` };
    }

    const res = await client.checkAuthAndQuota();
    const ts = nowIso();
    if (res.ok) {
      const total = Number(res.total_capacity ?? res.total ?? 0);
      const used = Number(res.use_capacity ?? res.used ?? 0);
      const free = Number(res.free_capacity ?? res.free ?? Math.max(0, total - used));
      const minFree = Number(row.min_free_bytes || DEFAULT_MIN_FREE_BYTES);
      const status = total > 0 && free < minFree ? 'low_space' : 'active';

      this.db.db
        .prepare(
          `UPDATE pool_accounts
           SET status = ?, quota_total_bytes = ?, quota_used_bytes = ?, quota_free_bytes = ?,
               circuit_open_until = NULL, fail_count = 0, last_error = '', last_probed_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(status, total, used, free, ts, ts, row.id);

      const updated = this.getAccount(row.id);
      this._emit('pool.quota', { accountId: row.id, provider: row.provider, total, used, free, status });
      return { ok: true, account: updated, probe: res };
    }

    const isCircuitErr = res.code === 'AUTH_EXPIRED' || res.code === 'RATE_LIMITED';
    const coolMinutes = res.code === 'AUTH_EXPIRED' ? 60 : res.code === 'RATE_LIMITED' ? 10 : 5;
    const circuitUntil = isCircuitErr ? new Date(Date.now() + coolMinutes * 60 * 1000).toISOString() : row.circuit_open_until;
    const status = res.code === 'CREDENTIAL_MISSING' ? 'unconfigured' : isCircuitErr ? 'circuit_open' : 'error';

    this.db.db
      .prepare(
        `UPDATE pool_accounts
         SET status = ?, circuit_open_until = ?, fail_count = fail_count + 1,
             last_error = ?, last_probed_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(status, circuitUntil, String(res.message || res.code || '探活失败').slice(0, 300), ts, ts, row.id);

    return { ok: false, code: res.code || 'PROBE_FAILED', message: res.message || '探活失败', account: this.getAccount(row.id), probe: res };
  }

  /**
   * 分层平滑加权轮询 (Tiered SWRR) 选出下一个可用账号。
   * 过滤禁用、熔断冷却中、以及已知剩余空间严格低于 max(min_free_bytes, requiredBytes) 的账号。
   */
  selectNextAccount(provider, { requiredBytes = 0, excludeIds = [], ignoreSpaceCheck = false } = {}) {
    const pid = String(provider || '').trim().toLowerCase();
    const exclude = new Set(excludeIds);
    const nowMs = Date.now();
    const rows = this.db.db
      .prepare(
        `SELECT * FROM pool_accounts
         WHERE provider = ? AND enabled = 1 AND credential_enc != ''
         ORDER BY tier ASC, weight DESC, created_at ASC`
      )
      .all(pid);

    const eligible = rows.filter((r) => {
      if (exclude.has(r.id)) return false;
      if (r.circuit_open_until && Date.parse(r.circuit_open_until) > nowMs) return false;
      if (!ignoreSpaceCheck && Number(r.quota_total_bytes || 0) > 0) {
        const threshold = Math.max(Number(r.min_free_bytes || DEFAULT_MIN_FREE_BYTES), Number(requiredBytes || 0));
        if (Number(r.quota_free_bytes || 0) < threshold) return false;
      }
      return true;
    });

    if (eligible.length === 0) return null;

    // 仅在最高优先级 tier 内执行标准 SWRR
    const bestTier = Math.min(...eligible.map((r) => Number(r.tier || 1)));
    const tierCandidates = eligible.filter((r) => Number(r.tier || 1) === bestTier);

    let totalWeight = 0;
    let bestRow = null;
    let bestCw = -Infinity;

    for (const row of tierCandidates) {
      const w = Math.max(1, Number(row.weight || 10));
      totalWeight += w;
      const cw = (this._swrrWeights.get(row.id) || 0) + w;
      this._swrrWeights.set(row.id, cw);
      if (cw > bestCw) {
        bestCw = cw;
        bestRow = row;
      }
    }

    if (bestRow) {
      this._swrrWeights.set(bestRow.id, bestCw - totalWeight);
    }
    return bestRow;
  }

  /** 标记账号熔断（401/429/空间不足） */
  tripCircuit(accountId, { reason = '', cooldownMinutes = 15, status = 'circuit_open' } = {}) {
    const until = new Date(Date.now() + Math.max(1, cooldownMinutes) * 60 * 1000).toISOString();
    this.db.db
      .prepare(
        `UPDATE pool_accounts
         SET status = ?, circuit_open_until = ?, fail_count = fail_count + 1, last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(status, until, String(reason || '').slice(0, 300), nowIso(), accountId);
    this._emit('pool.quota', { accountId, status, circuitOpenUntil: until, reason });
  }

  /** 清理指定账号或全部活跃账号临时转存目录（支持 TTL 过滤） */
  async cleanupTempSpace({ accountId = '', forceAll = false } = {}) {
    const rows = accountId
      ? [this.getAccountRow(accountId)].filter(Boolean)
      : this.db.db.prepare("SELECT * FROM pool_accounts WHERE enabled = 1 AND credential_enc != ''").all();

    const summary = [];
    for (const row of rows) {
      const client = this._createClientForRow(row);
      if (!client || typeof client.listDir !== 'function' || typeof client.deleteFiles !== 'function') {
        summary.push({ accountId: row.id, provider: row.provider, skipped: true, reason: '不支持云端清理接口' });
        continue;
      }
      const tempDirName = String(row.temp_dir || '/HeyangPan_Temp').replace(/^\/+|\/+$/g, '') || 'HeyangPan_Temp';
      const ttlMs = Math.max(1, Number(row.temp_ttl_hours || 24)) * 3600 * 1000;
      const cutoffMs = Date.now() - ttlMs;

      try {
        let listed;
        if (row.provider === 'baidu') {
          listed = await client.listDir({ dir: `/${tempDirName}` });
        } else {
          const dirRes = typeof client.ensureDir === 'function' ? await client.ensureDir({ dirName: tempDirName }) : null;
          if (!dirRes?.ok) {
            summary.push({ accountId: row.id, provider: row.provider, ok: false, message: dirRes?.message || '定位临时目录失败' });
            continue;
          }
          const dirId = dirRes.fid || dirRes.file_id || dirRes.id || '0';
          listed =
            row.provider === 'xunlei'
              ? await client.listDir({ parentId: dirId })
              : row.provider === 'aliyun' || row.provider === 'caiyun'
                ? await client.listDir({ parentFileId: dirId })
                : await client.listDir({ pdirFid: dirId });
        }

        if (!listed?.ok) {
          summary.push({ accountId: row.id, provider: row.provider, ok: false, message: listed?.message || '列目录失败' });
          continue;
        }

        const targets = (listed.files || []).filter((f) => {
          if (forceAll) return true;
          const updatedMs = Number(f.updated_at || 0);
          if (!updatedMs) return true;
          const normalizedMs = updatedMs < 1e12 ? updatedMs * 1000 : updatedMs;
          return normalizedMs <= cutoffMs;
        });

        if (targets.length === 0) {
          summary.push({ accountId: row.id, provider: row.provider, ok: true, deletedCount: 0, message: '临时区无过期文件' });
          continue;
        }

        const delRes =
          row.provider === 'baidu'
            ? await client.deleteFiles({ paths: targets.map((f) => f.path).filter(Boolean) })
            : await client.deleteFiles({ fids: targets.map((f) => f.fid || f.file_id || f.id).filter(Boolean) });

        if (delRes.ok) {
          await this.probeAccount(row.id).catch(() => {});
          summary.push({ accountId: row.id, provider: row.provider, ok: true, deletedCount: targets.length });
        } else {
          summary.push({ accountId: row.id, provider: row.provider, ok: false, message: delRes.message || '删除失败' });
        }
      } catch (err) {
        summary.push({ accountId: row.id, provider: row.provider, ok: false, message: String(err?.message || err) });
      }
    }

    this.db.logAudit({ actor: 'system', action: 'pool.cleanup_temp', target: accountId || 'all', detail: { count: summary.length } });
    return { ok: true, results: summary };
  }

  /**
   * 带严格容量熔断、自清理和 401/429 自动故障切换的同盘转存换链。
   */
  async relayShareUrl({
    shareUrl,
    passcode = '',
    provider = '',
    title = '',
    requiredBytes = 0,
    cleanAds = true,
    autoRename = false,
  } = {}) {
    const targetProvider = String(provider || detectNetdiskProvider(shareUrl)).trim().toLowerCase();
    const meta = getProviderMeta(targetProvider);
    if (!meta || !meta.capabilities.includes('relay_transfer')) {
      return {
        ok: false,
        code: 'CAPABILITY_UNSUPPORTED',
        provider: targetProvider,
        message: `${meta?.name || targetProvider || '未知网盘'} 暂不支持自动转存换链`,
      };
    }

    const triedIds = [];
    const attempts = [];

    for (let round = 0; round < 6; round++) {
      let row = this.selectNextAccount(targetProvider, { requiredBytes, excludeIds: triedIds });
      // 如果因空间熔断没有直接候选，尝试对低空间账号做一次临时区回收再检
      if (!row) {
        const lowSpaceCandidate = this.selectNextAccount(targetProvider, {
          requiredBytes,
          excludeIds: triedIds,
          ignoreSpaceCheck: true,
        });
        if (!lowSpaceCandidate) break;
        const threshold = Math.max(Number(lowSpaceCandidate.min_free_bytes || DEFAULT_MIN_FREE_BYTES), Number(requiredBytes || 0));
        if (Number(lowSpaceCandidate.quota_total_bytes || 0) > 0 && Number(lowSpaceCandidate.quota_free_bytes || 0) < threshold) {
          await this.cleanupTempSpace({ accountId: lowSpaceCandidate.id, forceAll: true });
          const refreshed = this.getAccountRow(lowSpaceCandidate.id);
          if (refreshed && Number(refreshed.quota_free_bytes || 0) < threshold) {
            this.tripCircuit(refreshed.id, {
              reason: `可用空间不足阈值 (${Math.round(threshold / (1024 ** 3))} GiB)`,
              cooldownMinutes: 30,
              status: 'low_space',
            });
            triedIds.push(refreshed.id);
            attempts.push({ accountId: refreshed.id, code: 'LOW_SPACE_CIRCUIT', message: '空间低于熔断阈值，已跳过' });
            continue;
          }
          row = refreshed;
        } else {
          row = lowSpaceCandidate;
        }
      }

      if (!row) break;
      triedIds.push(row.id);

      const client = this._createClientForRow(row);
      if (!client) continue;

      // 严格容量预检：若该账号已知总量且低于阈值则熔断切换
      const threshold = Math.max(Number(row.min_free_bytes || DEFAULT_MIN_FREE_BYTES), Number(requiredBytes || 0));
      if (Number(row.quota_total_bytes || 0) > 0 && Number(row.quota_free_bytes || 0) < threshold) {
        this.tripCircuit(row.id, { reason: '容量低于安全阈值触发熔断', cooldownMinutes: 30, status: 'low_space' });
        attempts.push({ accountId: row.id, code: 'LOW_SPACE_CIRCUIT', message: '容量熔断跳过' });
        continue;
      }

      const tempDirName = String(row.temp_dir || '/HeyangPan_Temp').replace(/^\/+|\/+$/g, '') || 'HeyangPan_Temp';
      const dirRes =
        typeof client.ensureDir === 'function'
          ? await client.ensureDir(row.provider === 'baidu' ? { dir: `/${tempDirName}` } : { dirName: tempDirName })
          : { ok: true, fid: '0', dir: `/${tempDirName}` };

      if (!dirRes.ok) {
        if (dirRes.code === 'AUTH_EXPIRED' || dirRes.code === 'RATE_LIMITED') {
          this.tripCircuit(row.id, { reason: dirRes.message, cooldownMinutes: dirRes.code === 'AUTH_EXPIRED' ? 60 : 10 });
          attempts.push({ accountId: row.id, code: dirRes.code, message: dirRes.message });
          continue;
        }
        attempts.push({ accountId: row.id, code: dirRes.code || 'ENSURE_DIR_FAILED', message: dirRes.message });
        continue;
      }

      const transferArg =
        row.provider === 'baidu'
          ? { shareUrl, passcode, toDir: dirRes.dir || `/${tempDirName}` }
          : row.provider === 'xunlei'
            ? { shareUrl, passcode, toParentId: dirRes.id || dirRes.fid || '', cleanAds }
            : row.provider === 'aliyun' || row.provider === 'caiyun'
              ? { shareUrl, passcode, toParentFileId: dirRes.file_id || dirRes.fid || 'root', cleanAds }
              : { shareUrl, passcode, toPdirFid: dirRes.fid || '0', cleanAds, autoRename };

      const trRes = await client.transferShareUrl(transferArg);
      if (!trRes.ok) {
        if (trRes.code === 'AUTH_EXPIRED' || trRes.code === 'RATE_LIMITED') {
          this.tripCircuit(row.id, { reason: trRes.message, cooldownMinutes: trRes.code === 'AUTH_EXPIRED' ? 60 : 10 });
          attempts.push({ accountId: row.id, code: trRes.code, message: trRes.message });
          continue;
        }
        attempts.push({ accountId: row.id, code: trRes.code || 'TRANSFER_FAILED', message: trRes.message });
        continue;
      }

      const shareRes = await client.createShareLink({
        fids: trRes.saved_fids || trRes.saved_fs_ids || [],
        fsIds: trRes.saved_fs_ids || trRes.saved_fids || [],
        fileIds: trRes.saved_fids || [],
        title: title || trRes.share_title || '禾杨云盘工坊资料',
      });
      if (!shareRes.ok) {
        if (shareRes.code === 'AUTH_EXPIRED' || shareRes.code === 'RATE_LIMITED') {
          this.tripCircuit(row.id, { reason: shareRes.message, cooldownMinutes: shareRes.code === 'AUTH_EXPIRED' ? 60 : 10 });
        }
        attempts.push({ accountId: row.id, code: shareRes.code || 'SHARE_FAILED', message: shareRes.message });
        continue;
      }

      this._emit('topology.pulse', {
        type: 'relay_success',
        provider: targetProvider,
        accountId: row.id,
        shareUrl: shareRes.share_url,
      });

      return {
        ok: true,
        provider: targetProvider,
        accountId: row.id,
        accountName: row.name,
        shareUrl: shareRes.share_url,
        passcode: shareRes.passcode || '',
        title: title || trRes.share_title || shareRes.title || '',
        cleanedAdCount: Array.isArray(trRes.cleaned_ad_fids) ? trRes.cleaned_ad_fids.length : 0,
        attempts,
      };
    }

    return {
      ok: false,
      code: attempts.length === 0 ? 'NO_AVAILABLE_ACCOUNT' : 'ALL_ACCOUNTS_FAILED',
      provider: targetProvider,
      message:
        attempts.length === 0
          ? `号池中暂无可用的 ${meta.name} 账号（请先添加并启用凭据，或检查熔断/容量状态）`
          : `全部候选 ${meta.name} 账号均转存失败：${attempts.map((a) => a.message).join('；')}`,
      attempts,
    };
  }

  /** 将本地文件直传到指定网盘号池并可选自动建分享链 */
  async uploadLocalFile({ localPath, provider, remoteDir = '/HeyangPan_Archive', createShare = true, title = '', onProgress = null } = {}) {
    const pid = String(provider || '').trim().toLowerCase();
    const meta = getProviderMeta(pid);
    if (!meta || !meta.capabilities.includes('direct_upload')) {
      return {
        ok: false,
        code: 'CAPABILITY_UNSUPPORTED',
        provider: pid,
        message: `${meta?.name || pid} 暂不支持本地文件直传`,
      };
    }

    const row = this.selectNextAccount(pid);
    if (!row) {
      return { ok: false, code: 'NO_AVAILABLE_ACCOUNT', provider: pid, message: `号池中暂无可用的 ${meta.name} 账号` };
    }
    const client = this._createClientForRow(row);
    let uploadRes;
    if (pid === 'quark') {
      const dirRes = await client.ensureDir({ dirName: remoteDir });
      if (!dirRes.ok) return dirRes;
      uploadRes = await client.uploadLocalFile({ localPath, toPdirFid: dirRes.fid || '0', onProgress });
    } else if (pid === 'baidu') {
      uploadRes = await client.uploadLocalFile({ localPath, remoteDir, onProgress });
    } else if (pid === 'google_drive') {
      uploadRes = await client.uploadLocalFile({ localPath, remoteDir, onProgress });
    } else {
      return { ok: false, code: 'CAPABILITY_UNSUPPORTED', provider: pid, message: '不支持该网盘直传' };
    }

    if (!uploadRes.ok) return uploadRes;

    const remoteId = String(uploadRes.fid || uploadRes.fs_id || uploadRes.remote_path || '').trim();
    const verified = Boolean(uploadRes.ok && remoteId && uploadRes.verified !== false);

    let share = null;
    if (createShare && meta.capabilities.includes('share_link') && (uploadRes.fid || uploadRes.fs_id)) {
      const shareRes = await client.createShareLink({
        fids: [uploadRes.fid || uploadRes.fs_id],
        fsIds: [uploadRes.fs_id || uploadRes.fid],
        title: title || uploadRes.file_name || '',
      });
      if (shareRes.ok) {
        share = { shareUrl: shareRes.share_url, passcode: shareRes.passcode || '' };
      }
    }

    this._emit('topology.pulse', { type: 'upload_success', provider: pid, accountId: row.id, verified });
    return {
      ok: true,
      verified,
      fileId: remoteId,
      remotePath: uploadRes.remote_path || '',
      provider: pid,
      accountId: row.id,
      accountName: row.name,
      upload: { ...uploadRes, verified },
      share,
    };
  }

  /** 返回 8+1+扩展网盘全景状态矩阵 */
  async getOverview({ includeEnvironment = true } = {}) {
    const accounts = this.listAccounts();
    const byProvider = new Map();
    for (const acc of accounts) {
      if (!byProvider.has(acc.provider)) byProvider.set(acc.provider, []);
      byProvider.get(acc.provider).push(acc);
    }

    let googleEnv = null;
    if (includeEnvironment) {
      const gAcc = (byProvider.get('google_drive') || [])[0];
      const gRow = gAcc ? this.getAccountRow(gAcc.id) : null;
      const gClient = gRow
        ? this._createClientForRow(gRow)
        : new GoogleDriveColdBackupProvider({ execFileFn: this.execFileFn, spawnFn: this.spawnFn });
      googleEnv = await gClient.probeEnvironment();
    }

    const providers = PROVIDER_MATRIX.map((meta) => {
      const list = byProvider.get(meta.id) || [];
      const activeCount = list.filter((a) => a.enabled && a.hasCredential && !a.circuitOpen && a.status !== 'error').length;
      const circuitOpenCount = list.filter((a) => a.circuitOpen).length;
      const totalBytes = list.reduce((s, a) => s + a.quotaTotalBytes, 0);
      const usedBytes = list.reduce((s, a) => s + a.quotaUsedBytes, 0);
      const freeBytes = list.reduce((s, a) => s + a.quotaFreeBytes, 0);
      return {
        ...meta,
        accountCount: list.length,
        activeCount,
        circuitOpenCount,
        quotaTotalBytes: totalBytes,
        quotaUsedBytes: usedBytes,
        quotaFreeBytes: freeBytes,
        usagePercent: totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10) : 0,
        environment: meta.id === 'google_drive' ? googleEnv : undefined,
      };
    });

    return {
      providers,
      accounts,
      totals: {
        accountCount: accounts.length,
        activeAccounts: accounts.filter((a) => a.enabled && a.hasCredential && !a.circuitOpen).length,
        circuitOpenAccounts: accounts.filter((a) => a.circuitOpen).length,
        quotaTotalBytes: accounts.reduce((s, a) => s + a.quotaTotalBytes, 0),
        quotaUsedBytes: accounts.reduce((s, a) => s + a.quotaUsedBytes, 0),
        quotaFreeBytes: accounts.reduce((s, a) => s + a.quotaFreeBytes, 0),
      },
    };
  }
}
