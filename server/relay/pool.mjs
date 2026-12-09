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
import fs from 'node:fs';
import path from 'node:path';
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';
import { isCloudAdFileName } from '../cloud/base.mjs';
import { buildCredentialHint } from '../cloud/vault.mjs';
import { PROVIDER_MATRIX, createProviderClient, getProviderMeta } from '../cloud/registry.mjs';
import { detectNetdiskProvider } from '../cloud/link-checker.mjs';
import { GoogleDriveColdBackupProvider } from '../cloud/google-drive.mjs';
import { isIncompleteDownloadFile } from '../media/processor.mjs';

export const DEFAULT_MIN_FREE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB（大容量盘默认警戒阈值）
export const SMALL_DRIVE_THRESHOLD_BYTES = 25 * 1024 * 1024 * 1024; // 25 GiB 以下视为小容量免费盘
export const SMALL_DRIVE_MIN_FREE_BYTES = 500 * 1024 * 1024; // 500 MiB（10GB~25GB 免费盘智能默认阈值）
export const SPACE_EXHAUSTED_BYTES = 20 * 1024 * 1024; // 20 MiB（仅低于此值视为真正爆盘不可写）

const AUTH_OR_ERROR_STATUSES = new Set(['error', 'auth_expired', 'invalid', 'failed', 'disabled', 'unconfigured']);
const LEGACY_LOW_SPACE_STATUSES = new Set(['low_space', 'quota_low']);

/** 根据网盘总容量计算自适应安全警戒阈值（支持将小容量盘旧默认 5 GiB 幂等下调为 500 MiB） */
export function resolveAdaptiveMinFreeBytes(totalBytes, currentMinFreeBytes = null) {
  const total = Math.max(0, Number(totalBytes || 0));
  const isSmallDrive = total > 0 && total <= SMALL_DRIVE_THRESHOLD_BYTES;
  if (currentMinFreeBytes === null || currentMinFreeBytes === undefined || currentMinFreeBytes === '') {
    return isSmallDrive ? SMALL_DRIVE_MIN_FREE_BYTES : DEFAULT_MIN_FREE_BYTES;
  }
  const cur = Math.max(0, Number(currentMinFreeBytes));
  if (!Number.isFinite(cur)) {
    return isSmallDrive ? SMALL_DRIVE_MIN_FREE_BYTES : DEFAULT_MIN_FREE_BYTES;
  }
  if (isSmallDrive && cur === DEFAULT_MIN_FREE_BYTES) {
    return SMALL_DRIVE_MIN_FREE_BYTES;
  }
  return cur;
}

export class AccountPoolManager {
  constructor({
    db,
    vault,
    eventBus = null,
    httpClient = null,
    execFileFn = null,
    spawnFn = null,
    providerFactory = null,
    brandKit = null,
  } = {}) {
    this.db = db;
    this.vault = vault;
    this.eventBus = eventBus;
    this.httpClient = httpClient;
    this.execFileFn = execFileFn;
    this.spawnFn = spawnFn;
    this.providerFactory = providerFactory;
    this.brandKit = brandKit;
    this._swrrWeights = new Map();
    this._normalizeLegacySmallDriveThresholds();
  }

  /**
   * 温和的一次性幂等修复：
   * 1. 若小容量免费盘（totalBytes <= 25 GiB）仍沿用旧默认 5 GiB 警戒阈值，自动下调为 500 MiB；
   * 2. 解耦历史上被旧逻辑误标为 low_space / quota_low 的在线账号，恢复为 active 避免顶栏和转存弹窗漏盘。
   */
  _normalizeLegacySmallDriveThresholds() {
    if (!this.db?.db) return;
    try {
      const ts = nowIso();
      this.db.db
        .prepare(
          `UPDATE pool_accounts
           SET min_free_bytes = ?, updated_at = ?
           WHERE quota_total_bytes > 0
             AND quota_total_bytes <= ?
             AND min_free_bytes = ?`
        )
        .run(SMALL_DRIVE_MIN_FREE_BYTES, ts, SMALL_DRIVE_THRESHOLD_BYTES, DEFAULT_MIN_FREE_BYTES);

      this.db.db
        .prepare(
          `UPDATE pool_accounts
           SET status = 'active',
               circuit_open_until = NULL,
               updated_at = ?
           WHERE status IN ('low_space', 'quota_low')
             AND enabled = 1
             AND credential_enc != ''`
        )
        .run(ts);
    } catch {
      // 表尚未初始化或只读连接时静默跳过
    }
  }

  setBrandKit(brandKit) {
    this.brandKit = brandKit;
  }

  _emit(event, payload) {
    if (this.eventBus && typeof this.eventBus.emit === 'function') {
      this.eventBus.emit(event, payload);
    }
  }

  _serializeAccount(row) {
    if (!row) return null;
    const nowMs = Date.now();
    const rawStatus = String(row.status || 'unconfigured').trim().toLowerCase();
    const circuitUntilMs = row.circuit_open_until ? Date.parse(row.circuit_open_until) : 0;
    const rawCircuitOpen = Boolean(circuitUntilMs && circuitUntilMs > nowMs);
    const isLegacySpaceStatus = LEGACY_LOW_SPACE_STATUSES.has(rawStatus);
    const circuitOpen = rawCircuitOpen && !isLegacySpaceStatus;
    const total = Number(row.quota_total_bytes || 0);
    const used = Number(row.quota_used_bytes || 0);
    const free = Number(row.quota_free_bytes || 0);
    const usagePercent = total > 0 ? Math.min(100, Math.round((used / total) * 1000) / 10) : 0;
    const minFreeBytes = resolveAdaptiveMinFreeBytes(total, row.min_free_bytes);
    const lowSpace = Boolean(free > 0 && free < minFreeBytes);
    const spaceExhausted = Boolean(total > 0 && free < SPACE_EXHAUSTED_BYTES);
    const normalizedStatus = circuitOpen ? 'circuit_open' : isLegacySpaceStatus ? 'active' : row.status;
    const hasCredential = Boolean(row.credential_enc);
    const isOnline =
      Boolean(row.enabled) &&
      hasCredential &&
      !circuitOpen &&
      !AUTH_OR_ERROR_STATUSES.has(String(normalizedStatus || '').toLowerCase());

    const extra = safeJsonParse(row.extra_json, {});
    return {
      id: row.id,
      provider: row.provider,
      providerName: getProviderMeta(row.provider)?.name || row.provider,
      name: row.name,
      role: row.role,
      tier: Number(row.tier || 1),
      weight: Number(row.weight || 10),
      enabled: Boolean(row.enabled),
      status: normalizedStatus,
      isOnline,
      lowSpace,
      spaceExhausted,
      spaceHint: spaceExhausted ? '空间已满（< 20 MB）' : lowSpace ? '空间偏低 · 适合小资料' : '',
      hasCredential,
      credentialHint: row.credential_hint || '',
      quotaTotalBytes: total,
      quotaUsedBytes: used,
      quotaFreeBytes: free,
      usagePercent,
      minFreeBytes,
      tempDir: row.temp_dir || '/HeyangPan_Temp',
      tempTtlHours: Number(row.temp_ttl_hours || 24),
      circuitOpen,
      circuitOpenUntil: circuitOpen ? (row.circuit_open_until || null) : null,
      failCount: Number(row.fail_count || 0),
      lastError: row.last_error || '',
      lastProbedAt: row.last_probed_at || null,
      quotaFallback: Boolean(extra?.quotaFallback),
      writeWarning: String(extra?.writeWarning || ''),
      extra,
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
    const explicitMinFree = input.minFreeBytes ?? input.min_free_bytes;
    const minFree = resolveAdaptiveMinFreeBytes(input.quotaTotalBytes || 0, explicitMinFree);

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
      dataDir: this.db?.dataDir || '',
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
      const keepExisting = Boolean(res.preserveExistingQuota);
      const total = keepExisting && Number(res.total_capacity ?? res.total ?? 0) <= 0
        ? Number(row.quota_total_bytes || 0)
        : Number(res.total_capacity ?? res.total ?? 0);
      const used = keepExisting && Number(res.use_capacity ?? res.used ?? 0) <= 0
        ? Number(row.quota_used_bytes || 0)
        : Number(res.use_capacity ?? res.used ?? 0);
      const free = keepExisting && Number(res.free_capacity ?? res.free ?? 0) <= 0 && total > 0
        ? Number(row.quota_free_bytes || Math.max(0, total - used))
        : Number(res.free_capacity ?? res.free ?? Math.max(0, total - used));
      const minFree = resolveAdaptiveMinFreeBytes(total, row.min_free_bytes);
      const lowSpace = Boolean(free > 0 && free < minFree);
      const spaceExhausted = Boolean(total > 0 && free < SPACE_EXHAUSTED_BYTES);
      // 探活鉴权有效即视为在线 active；空间偏低/爆盘由独立字段 lowSpace / spaceExhausted 表达，不再与在线状态混淆
      const status = 'active';
      const prevExtra = safeJsonParse(row.extra_json, {});
      const nextExtra = {
        ...prevExtra,
        quotaFallback: Boolean(res.quotaFallback),
        writeWarning: String(res.writeWarning || ''),
      };

      this.db.db
        .prepare(
          `UPDATE pool_accounts
           SET status = ?, quota_total_bytes = ?, quota_used_bytes = ?, quota_free_bytes = ?,
               min_free_bytes = ?, circuit_open_until = NULL, fail_count = 0, last_error = '',
               last_probed_at = ?, extra_json = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(status, total, used, free, minFree, ts, JSON.stringify(nextExtra), ts, row.id);

      const updated = this.getAccount(row.id);
      this._emit('pool.quota', {
        accountId: row.id,
        provider: row.provider,
        total,
        used,
        free,
        minFreeBytes: minFree,
        status,
        isOnline: Boolean(updated?.isOnline),
        lowSpace,
        spaceExhausted,
        quotaFallback: Boolean(res.quotaFallback),
        writeWarning: String(res.writeWarning || ''),
      });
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

  _pickByTieredSwrr(candidates = []) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    const bestTier = Math.min(...candidates.map((r) => Number(r.tier || 1)));
    const tierCandidates = candidates.filter((r) => Number(r.tier || 1) === bestTier);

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

  /**
   * 分层平滑加权轮询 (Tiered SWRR) 选出下一个可用账号（智能两阶段空间选号）：
   * 1. 支持可选 preferredAccountId：若用户显式指定了同网盘在线且装得下当前文件的账号，优先精确选中；
   * 2. 第一阶段优先从空间充裕（剩余 >= max(自适应 minFreeBytes, requiredBytes)）的在线账号中按 Tiered SWRR 选号；
   * 3. 第二阶段若同网盘暂无更充裕账号，但存在未爆盘（>= 20 MiB）且装得下 requiredBytes 的低空间在线账号，照常放行，绝不一刀切拒绝小资料转存。
   */
  selectNextAccount(provider, { requiredBytes = 0, excludeIds = [], ignoreSpaceCheck = false, preferredAccountId = '' } = {}) {
    const pid = String(provider || '').trim().toLowerCase();
    const exclude = new Set(excludeIds);
    const nowMs = Date.now();
    const need = Math.max(0, Number(requiredBytes || 0));
    const rows = this.db.db
      .prepare(
        `SELECT * FROM pool_accounts
         WHERE provider = ? AND enabled = 1 AND credential_enc != ''
         ORDER BY tier ASC, weight DESC, created_at ASC`
      )
      .all(pid);

    const onlineRows = rows.filter((r) => {
      if (exclude.has(r.id)) return false;
      const st = String(r.status || '').trim().toLowerCase();
      if (AUTH_OR_ERROR_STATUSES.has(st)) return false;
      const isLegacySpaceStatus = LEGACY_LOW_SPACE_STATUSES.has(st);
      if (!isLegacySpaceStatus && r.circuit_open_until && Date.parse(r.circuit_open_until) > nowMs) return false;
      return true;
    });

    if (onlineRows.length === 0) return null;

    const cleanPreferred = String(preferredAccountId || '').trim();
    if (ignoreSpaceCheck) {
      if (cleanPreferred && cleanPreferred !== 'auto') {
        const exact = onlineRows.find((r) => r.id === cleanPreferred);
        if (exact) return exact;
      }
      return this._pickByTieredSwrr(onlineRows);
    }

    const hardNeed = Math.max(SPACE_EXHAUSTED_BYTES, need);
    const plentyRows = [];
    const usableLowSpaceRows = [];

    for (const r of onlineRows) {
      const total = Number(r.quota_total_bytes || 0);
      const free = Number(r.quota_free_bytes || 0);
      if (total <= 0) {
        plentyRows.push(r);
        continue;
      }
      const minFree = resolveAdaptiveMinFreeBytes(total, r.min_free_bytes);
      const comfortThreshold = Math.max(minFree, need);
      if (free >= comfortThreshold) {
        plentyRows.push(r);
      } else if (free >= hardNeed) {
        usableLowSpaceRows.push(r);
      }
    }

    if (cleanPreferred && cleanPreferred !== 'auto') {
      const exactPlenty = plentyRows.find((r) => r.id === cleanPreferred);
      if (exactPlenty) return exactPlenty;
      const exactUsable = usableLowSpaceRows.find((r) => r.id === cleanPreferred);
      if (exactUsable) return exactUsable;
    }

    if (plentyRows.length > 0) {
      return this._pickByTieredSwrr(plentyRows);
    }
    if (usableLowSpaceRows.length > 0) {
      // 无更充裕账号时，优先挑剩余空间最大的可用账号放行
      const sorted = [...usableLowSpaceRows].sort((a, b) => Number(b.quota_free_bytes || 0) - Number(a.quota_free_bytes || 0));
      return sorted[0];
    }
    return null;
  }

  /** 兼容别名：按网盘挑选最合适可用账号 */
  pickAccountForProvider(provider, options = {}) {
    return this.selectNextAccount(provider, options);
  }

  /**
   * 跨盘桥接前置容量预检：检查目标网盘是否存在可用账号，以及最大可用剩余容量是否装得下待同步资源。
   */
  inspectTargetQuotaCapacity(provider, { requiredBytes = 0, preferredAccountId = '', excludeIds = [] } = {}) {
    const pid = String(provider || '').trim().toLowerCase();
    const exclude = new Set(Array.isArray(excludeIds) ? excludeIds.map(String) : []);
    const nowMs = Date.now();
    const rows = this.db.db
      .prepare(
        `SELECT * FROM pool_accounts
         WHERE provider = ? AND enabled = 1 AND credential_enc != ''
         ORDER BY tier ASC, weight DESC, created_at ASC`
      )
      .all(pid);

    const healthy = rows.filter((r) => {
      if (exclude.has(String(r.id))) return false;
      const st = String(r.status || '').trim().toLowerCase();
      if (AUTH_OR_ERROR_STATUSES.has(st) || st === 'circuit_open') return false;
      const isLegacySpaceStatus = LEGACY_LOW_SPACE_STATUSES.has(st);
      if (!isLegacySpaceStatus && r.circuit_open_until && Date.parse(r.circuit_open_until) > nowMs) return false;
      return true;
    });

    if (healthy.length === 0) {
      return {
        hasAccount: false,
        enough: false,
        knownQuota: false,
        lowSpace: false,
        spaceExhausted: false,
        maxFreeBytes: 0,
        accountId: '',
        accountName: '',
      };
    }

    const cleanPreferred = String(preferredAccountId || '').trim();
    const candidates =
      cleanPreferred && cleanPreferred !== 'auto'
        ? healthy.filter((r) => r.id === cleanPreferred)
        : healthy;
    const poolToCheck = candidates.length > 0 ? candidates : healthy;

    // 任一候选账号配额未知 (quota_total_bytes === 0) 则不误拦截；仅当所有候选账号均已知配额且全部装不下时触发熔断
    const unknownQuota = poolToCheck.find((r) => Number(r.quota_total_bytes || 0) <= 0);
    if (unknownQuota) {
      return {
        hasAccount: true,
        enough: true,
        knownQuota: false,
        lowSpace: false,
        spaceExhausted: false,
        maxFreeBytes: Number(unknownQuota.quota_free_bytes || 0),
        accountId: unknownQuota.id,
        accountName: unknownQuota.name,
      };
    }

    let best = poolToCheck[0];
    for (const r of poolToCheck) {
      if (Number(r.quota_free_bytes || 0) > Number(best.quota_free_bytes || 0)) best = r;
    }
    const maxFreeBytes = Math.max(0, Number(best.quota_free_bytes || 0));
    const bestTotal = Number(best.quota_total_bytes || 0);
    const bestMinFree = resolveAdaptiveMinFreeBytes(bestTotal, best.min_free_bytes);
    const need = Math.max(0, Number(requiredBytes || 0));
    const hardNeed = Math.max(SPACE_EXHAUSTED_BYTES, need);
    const spaceExhausted = Boolean(bestTotal > 0 && maxFreeBytes < SPACE_EXHAUSTED_BYTES);
    const lowSpace = Boolean(maxFreeBytes > 0 && maxFreeBytes < bestMinFree);
    return {
      hasAccount: true,
      enough: maxFreeBytes >= hardNeed,
      knownQuota: true,
      lowSpace,
      spaceExhausted,
      maxFreeBytes,
      accountId: best.id,
      accountName: best.name,
    };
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

  /** 批量探活全部或指定网盘已配置凭据的账号 */
  async probeAllAccounts({ provider = '' } = {}) {
    const accounts = this.listAccounts({ provider });
    const targets = accounts.filter((a) => a.hasCredential);
    const results = [];
    for (const acc of targets) {
      const res = await this.probeAccount(acc.id);
      results.push({ accountId: acc.id, provider: acc.provider, name: acc.name, ...res });
    }
    return {
      ok: true,
      total: targets.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    };
  }

  /** 清理指定账号或全部活跃账号临时转存目录（支持 provider 与 TTL 过滤） */
  async cleanupTempSpace({ accountId = '', provider = '', forceAll = false } = {}) {
    let rows;
    if (accountId) {
      rows = [this.getAccountRow(accountId)].filter(Boolean);
    } else if (provider) {
      rows = this.db.db
        .prepare("SELECT * FROM pool_accounts WHERE provider = ? AND enabled = 1 AND credential_enc != ''")
        .all(String(provider).trim().toLowerCase());
    } else {
      rows = this.db.db.prepare("SELECT * FROM pool_accounts WHERE enabled = 1 AND credential_enc != ''").all();
    }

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
    accountId = '',
    title = '',
    requiredBytes = 0,
    cleanAds = true,
    autoRename = false,
    attachBrandKit = undefined,
    brandKitAssetIds = null,
    brandKitPlacement = '',
    privateOnly = false,
    selectedFids = [],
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

    const preferredAccountId = String(accountId || '').trim();
    const triedIds = [];
    const attempts = [];

    const hardNeed = Math.max(SPACE_EXHAUSTED_BYTES, Math.max(0, Number(requiredBytes || 0)));

    for (let round = 0; round < 6; round++) {
      let row = this.selectNextAccount(targetProvider, { requiredBytes, excludeIds: triedIds, preferredAccountId });
      // 如果因真正爆盘 (< 20 MiB) 或装不下 requiredBytes 没有直接候选，尝试清理临时区回收空间再检
      if (!row) {
        const exhaustedCandidate = this.selectNextAccount(targetProvider, {
          requiredBytes,
          excludeIds: triedIds,
          ignoreSpaceCheck: true,
          preferredAccountId,
        });
        if (!exhaustedCandidate) break;
        if (Number(exhaustedCandidate.quota_total_bytes || 0) > 0 && Number(exhaustedCandidate.quota_free_bytes || 0) < hardNeed) {
          await this.cleanupTempSpace({ accountId: exhaustedCandidate.id, forceAll: true });
          const refreshed = this.getAccountRow(exhaustedCandidate.id);
          if (refreshed && Number(refreshed.quota_free_bytes || 0) < hardNeed) {
            triedIds.push(refreshed.id);
            const freeMb = Math.round(Number(refreshed.quota_free_bytes || 0) / (1024 * 1024));
            const needMb = Math.round(hardNeed / (1024 * 1024));
            attempts.push({
              accountId: refreshed.id,
              code: Number(refreshed.quota_free_bytes || 0) < SPACE_EXHAUSTED_BYTES ? 'SPACE_EXHAUSTED' : 'INSUFFICIENT_SPACE',
              message: `清理临时区后剩余 ${freeMb} MB，不足以容纳当前文件（需 ${needMb} MB），已跳过`,
            });
            continue;
          }
          row = refreshed;
        } else {
          row = exhaustedCandidate;
        }
      }

      if (!row) break;
      triedIds.push(row.id);

      const client = this._createClientForRow(row);
      if (!client) continue;

      // 爆盘/单文件容量兜底校验：仅当真正不足 20 MiB 或装不下当前文件时跳过，不再一刀切按警戒线熔断踢出在线盘
      if (Number(row.quota_total_bytes || 0) > 0 && Number(row.quota_free_bytes || 0) < hardNeed) {
        attempts.push({
          accountId: row.id,
          code: Number(row.quota_free_bytes || 0) < SPACE_EXHAUSTED_BYTES ? 'SPACE_EXHAUSTED' : 'INSUFFICIENT_SPACE',
          message: '账号剩余空间不足以容纳当前文件，已跳过',
        });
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
          ? { shareUrl, passcode, toDir: dirRes.dir || `/${tempDirName}`, selectedFids }
          : row.provider === 'xunlei'
            ? { shareUrl, passcode, toParentId: dirRes.id || dirRes.fid || '', cleanAds, selectedFids }
            : row.provider === 'aliyun' || row.provider === 'caiyun'
              ? { shareUrl, passcode, toParentFileId: dirRes.file_id || dirRes.fid || 'root', cleanAds, selectedFids }
              : { shareUrl, passcode, toPdirFid: dirRes.fid || '0', cleanAds, autoRename, selectedFids };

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

      // 时机 2（Tab 1 同盘转存换链）：转存完成后、调用 createShareLink 生成新分享链前，自动上传启用品牌配套件至目标目录
      let brandKitAttached = [];
      let brandKitWarnings = [];
      const baseSavedFids = Array.isArray(trRes.saved_fids) ? trRes.saved_fids : Array.isArray(trRes.saved_fs_ids) ? trRes.saved_fs_ids : [];
      const baseSavedFsIds = Array.isArray(trRes.saved_fs_ids) ? trRes.saved_fs_ids : baseSavedFids;
      let shareFids = [...baseSavedFids];
      let shareFsIds = [...baseSavedFsIds];

      if (this.brandKit && !privateOnly) {
        const brandPlan = this.brandKit.resolveAttachPlan({
          scene: 'relay',
          override: attachBrandKit,
          provider: targetProvider,
          privateOnly,
          assetIds: brandKitAssetIds,
          placement: brandKitPlacement,
        });
        if (brandPlan.shouldAttach) {
          const bkRes = await this.brandKit.uploadPlanToRemoteDir({
            client,
            provider: targetProvider,
            dirId: String(dirRes.fid || dirRes.file_id || dirRes.id || '0'),
            dirPath: String(dirRes.dir || `/${tempDirName}`),
            plan: brandPlan,
          });
          brandKitAttached = bkRes.attached || [];
          brandKitWarnings = bkRes.warnings || [];
          if (brandPlan.placement === 'subfolder' && bkRes.subfolderFid) {
            shareFids = [bkRes.subfolderFid, ...shareFids];
            shareFsIds = [bkRes.subfolderFid, ...shareFsIds];
          } else if (bkRes.uploadedFids.length > 0 || bkRes.uploadedFsIds.length > 0) {
            if (bkRes.uploadedFids.length > 0) {
              shareFids = [...bkRes.uploadedFids, ...shareFids];
            }
            if (bkRes.uploadedFsIds.length > 0) {
              shareFsIds = [...bkRes.uploadedFsIds, ...shareFsIds];
            } else if (bkRes.uploadedFids.length > 0) {
              shareFsIds = [...bkRes.uploadedFids, ...shareFsIds];
            }
          }
        }
      }

      const shareRes = await client.createShareLink({
        fids: shareFids,
        fsIds: shareFsIds,
        fileIds: shareFids,
        title: title || trRes.share_title || '禾杨云盘工坊资料',
      });
      if (!shareRes.ok) {
        // 若云端转存已成功，仅因网盘账号未实名认证（如 UC_REAL_NAME_REQUIRED / CAIYUN_REAL_NAME_REQUIRED）
        // 或阿里云盘官方禁分享文件后缀（ALIYUN_SHARE_EXT_FORBIDDEN）无法创建公开分享链，
        // 保留已存盘事实返回 savedNoShare，让资料库与任务芯片优雅展示已存盘状态而非标红失败！
        const isExtForbidden =
          shareRes.code === 'ALIYUN_SHARE_EXT_FORBIDDEN' ||
          /with extension .* share not allowed|FileExtensionNotSupported|ShareLinkForbidden/i.test(String(shareRes.message || ''));
        const isRealNameReq =
          shareRes.code === 'UC_REAL_NAME_REQUIRED' ||
          shareRes.code === 'CAIYUN_REAL_NAME_REQUIRED' ||
          /未实名|实名认证/.test(String(shareRes.message || ''));
        if (isExtForbidden || isRealNameReq) {
          return {
            ok: true,
            savedNoShare: true,
            needRealName: isRealNameReq,
            status: 'saved_no_share',
            provider: targetProvider,
            accountId: row.id,
            accountName: row.name,
            shareUrl: '',
            passcode: '',
            remotePath: String(dirRes.dir || `/${tempDirName}`),
            title: title || trRes.share_title || '',
            code: isExtForbidden ? 'ALIYUN_SHARE_EXT_FORBIDDEN' : (shareRes.code || 'UC_REAL_NAME_REQUIRED'),
            message: isExtForbidden ? '已存盘（阿里禁分享此后缀）' : '已存盘（待实名建链）',
            shareError: {
              code: isExtForbidden ? 'ALIYUN_SHARE_EXT_FORBIDDEN' : (shareRes.code || 'UC_REAL_NAME_REQUIRED'),
              message: shareRes.message || '',
            },
            cleanedAdCount: Array.isArray(trRes.cleaned_ad_fids) ? trRes.cleaned_ad_fids.length : 0,
            brandKitAttached,
            brandKitWarnings,
            attempts,
          };
        }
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
        brandKitCount: brandKitAttached.length,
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
        brandKitAttached,
        brandKitWarnings,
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

  /** 将本地文件直传到指定网盘号池并可选自动建分享链（全面支持 6 大国内网盘 + Google Drive，支持同目录附带品牌配套件） */
  async uploadLocalFile({
    localPath,
    provider,
    accountId = '',
    remoteDir = '/HeyangPan_Archive',
    createShare = true,
    title = '',
    fileName = '',
    onProgress = null,
    brandKitPlan = null,
  } = {}) {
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

    const row = this.selectNextAccount(pid, { preferredAccountId: String(accountId || '').trim() });
    if (!row) {
      return {
        ok: false,
        code: 'NO_AVAILABLE_ACCOUNT',
        provider: pid,
        message: `号池中暂无可用的 ${meta.name} 账号（请先在「号池节点」添加并启用 ${meta.name} 账号）`,
      };
    }
    const client = this._createClientForRow(row);
    if (!client || typeof client.uploadLocalFile !== 'function') {
      return { ok: false, code: 'CAPABILITY_UNSUPPORTED', provider: pid, message: `${meta.name} 驱动未提供本地直传实现` };
    }

    const cleanDirName = String(remoteDir || '/HeyangPan_Archive').replace(/^\/+|\/+$/g, '') || 'HeyangPan_Archive';
    // 若传入本地文件夹且驱动非 Google Drive 原生目录直传（或需按结构逐文件同步），自动转交 uploadLocalDirectory 递归保原目录结构上传
    if (localPath && fs.existsSync(localPath) && fs.statSync(localPath).isDirectory() && pid !== 'google_drive') {
      return this.uploadLocalDirectory({
        localDir: localPath,
        provider: pid,
        accountId,
        remoteDir,
        createShare,
        title,
        brandKitPlan,
        onProgress,
      });
    }
    let uploadRes;
    let resolvedDirId = '';
    let resolvedDirPath = `/${cleanDirName}`;
    if (pid === 'quark' || pid === 'uc') {
      const dirRes = typeof client.ensureDir === 'function' ? await client.ensureDir({ dirName: cleanDirName }) : { ok: true, fid: '0' };
      if (!dirRes.ok) return { provider: pid, ...dirRes };
      resolvedDirId = String(dirRes.fid || '0');
      uploadRes = await client.uploadLocalFile({ localPath, toPdirFid: resolvedDirId, fileName, onProgress });
    } else if (pid === 'baidu') {
      resolvedDirPath = `/${cleanDirName}`;
      uploadRes = await client.uploadLocalFile({ localPath, remoteDir: resolvedDirPath, fileName, onProgress });
    } else if (pid === 'aliyun' || pid === 'caiyun') {
      const dirRes = typeof client.ensureDir === 'function' ? await client.ensureDir({ dirName: cleanDirName }) : { ok: true, file_id: pid === 'aliyun' ? 'root' : '/' };
      if (!dirRes.ok) return { provider: pid, ...dirRes };
      resolvedDirId = String(dirRes.file_id || dirRes.fid || (pid === 'aliyun' ? 'root' : '/'));
      uploadRes = await client.uploadLocalFile({
        localPath,
        toParentFileId: resolvedDirId,
        fileName,
        onProgress,
      });
    } else if (pid === 'xunlei') {
      const dirRes = typeof client.ensureDir === 'function' ? await client.ensureDir({ dirName: cleanDirName }) : { ok: true, id: '' };
      if (!dirRes.ok) return { provider: pid, ...dirRes };
      resolvedDirId = String(dirRes.id || dirRes.fid || '');
      uploadRes = await client.uploadLocalFile({ localPath, toParentId: resolvedDirId, fileName, onProgress });
    } else if (pid === 'google_drive') {
      resolvedDirPath = cleanDirName;
      uploadRes = await client.uploadLocalFile({ localPath, remoteDir: cleanDirName, fileName, onProgress });
    } else {
      return { ok: false, code: 'CAPABILITY_UNSUPPORTED', provider: pid, message: '不支持该网盘直传' };
    }

    if (!uploadRes.ok) return { provider: pid, ...uploadRes };

    const remoteId = String(uploadRes.fid || uploadRes.file_id || uploadRes.fs_id || uploadRes.id || uploadRes.remote_path || '').trim();
    const verified = Boolean(uploadRes.ok && remoteId && uploadRes.verified !== false);

    // 可选同目录附带品牌配套件（主文件直传且未打成 ZIP 时，同目录上传并在统一建链中置顶）
    let brandKitAttached = [];
    let brandKitWarnings = [];
    let shareFids = remoteId ? [remoteId] : [];
    let shareFsIds = remoteId ? [uploadRes.fs_id || remoteId] : [];

    if (this.brandKit && brandKitPlan?.shouldAttach) {
      const bkRes = await this.brandKit.uploadPlanToRemoteDir({
        client,
        provider: pid,
        dirId: resolvedDirId,
        dirPath: resolvedDirPath,
        plan: brandKitPlan,
      });
      brandKitAttached = bkRes.attached || [];
      brandKitWarnings = bkRes.warnings || [];
      if (brandKitPlan.placement === 'subfolder' && bkRes.subfolderFid) {
        shareFids = [bkRes.subfolderFid, ...shareFids];
        shareFsIds = [bkRes.subfolderFid, ...shareFsIds];
      } else {
        if (bkRes.uploadedFids.length > 0) shareFids = [...bkRes.uploadedFids, ...shareFids];
        if (bkRes.uploadedFsIds.length > 0) {
          shareFsIds = [...bkRes.uploadedFsIds, ...shareFsIds];
        } else if (bkRes.uploadedFids.length > 0) {
          shareFsIds = [...bkRes.uploadedFids, ...shareFsIds];
        }
      }
    }

    let share = null;
    let shareError = null;
    if (createShare && meta.capabilities.includes('share_link') && shareFids.length > 0) {
      const shareRes = await client.createShareLink({
        fids: shareFids,
        fsIds: shareFsIds,
        fileIds: shareFids,
        title: title || uploadRes.file_name || '',
        isDir: false,
      });
      if (shareRes?.ok && shareRes.share_url) {
        share = { shareUrl: shareRes.share_url, passcode: shareRes.passcode || '' };
      } else if (shareRes) {
        shareError = { code: shareRes.code || 'SHARE_FAILED', message: shareRes.message || '' };
      }
    }

    const savedNoShare = Boolean(verified && !share && createShare && meta.capabilities.includes('share_link'));
    this._emit('topology.pulse', {
      type: 'upload_success',
      source: 'upload',
      provider: pid,
      toProvider: pid,
      stage: 5,
      accountId: row.id,
      verified,
      savedNoShare,
      brandKitCount: brandKitAttached.length,
    });
    return {
      ok: true,
      verified,
      savedNoShare,
      fileId: remoteId,
      remotePath: uploadRes.remote_path || resolvedDirPath || '',
      provider: pid,
      accountId: row.id,
      accountName: row.name,
      upload: { ...uploadRes, verified },
      share,
      shareError,
      brandKitAttached,
      brandKitWarnings,
    };
  }

  /**
   * 递归保留原始目录结构上传本地文件夹到目标网盘（不强制打成巨型 ZIP）：
   * - 按源目录名在 remoteDir/<folderName>/ 建立同名专属文件夹并递归还原所有子目录；
   * - 自动跳过隐藏文件、.heyang_trash、下载半成品临时后缀，以及 cleanAds=true 时的广告文件；
   * - 可选向顶层目录根部附带品牌配套件，最终对整个云端剧集目录一键建链！
   */
  async uploadLocalDirectory({
    localDir,
    provider,
    accountId = '',
    remoteDir = '/HeyangPan_Archive',
    folderName = '',
    createShare = true,
    title = '',
    cleanAds = true,
    brandKitPlan = null,
    onProgress = null,
    isCancelled = () => false,
  } = {}) {
    const pid = String(provider || '').trim().toLowerCase();
    const meta = getProviderMeta(pid);
    if (!meta || !meta.capabilities.includes('direct_upload')) {
      return { ok: false, code: 'CAPABILITY_UNSUPPORTED', provider: pid, message: `${meta?.name || pid} 暂不支持本地目录直传` };
    }
    const targetDir = path.resolve(String(localDir || '').trim());
    if (!targetDir || !fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
      return { ok: false, code: 'DIR_NOT_FOUND', provider: pid, message: `待上传本地目录不存在: ${targetDir}` };
    }

    const row = this.selectNextAccount(pid, { preferredAccountId: String(accountId || '').trim() });
    if (!row) {
      return {
        ok: false,
        code: 'NO_AVAILABLE_ACCOUNT',
        provider: pid,
        message: `号池中暂无可用的 ${meta.name} 账号（请先在「号池节点」添加并启用 ${meta.name} 账号）`,
      };
    }
    const client = this._createClientForRow(row);
    if (!client || typeof client.uploadLocalFile !== 'function') {
      return { ok: false, code: 'CAPABILITY_UNSUPPORTED', provider: pid, message: `${meta.name} 驱动未提供本地直传实现` };
    }

    const topFolderName = String(folderName || path.basename(targetDir))
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .trim() || 'HeyangArchive';
    const baseClean = String(remoteDir || (pid === 'google_drive' ? 'HeyangPan_ColdBackup' : '/HeyangPan_Archive')).replace(/^\/+|\/+$/g, '');
    const remoteRootRel = baseClean ? `${baseClean}/${topFolderName}` : topFolderName;
    const remoteRootPath = pid === 'google_drive' ? remoteRootRel : `/${remoteRootRel}`;

    // 收集目录内所有合法普通文件（自动过滤广告文件、回收站与下载中半成品）
    const fileList = [];
    const walk = (curPath, relPrefix) => {
      for (const entry of fs.readdirSync(curPath, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === '.heyang_trash') continue;
        const full = path.join(curPath, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (entry.isFile()) {
          if (isIncompleteDownloadFile(entry.name)) continue;
          if (cleanAds && isCloudAdFileName(entry.name)) continue;
          const st = fs.statSync(full);
          fileList.push({ full, rel, name: entry.name, size: Number(st.size || 0) });
        }
      }
    };
    walk(targetDir, '');

    if (fileList.length === 0) {
      return { ok: false, code: 'EMPTY_DIRECTORY', provider: pid, message: `目录 ${topFolderName} 内未找到可上传的有效文件` };
    }
    fileList.sort((a, b) => a.rel.localeCompare(b.rel, 'zh-CN'));

    // 辅助按相对路径段逐级 ensureDir 并缓存结果
    const dirCache = new Map();
    const ensureChild = async (parentId, parentPath, seg) => {
      if (typeof client.ensureDir !== 'function') {
        return { ok: true, dirId: parentId, fsId: '', dirPath: parentPath === '/' ? `/${seg}` : `${parentPath}/${seg}` };
      }
      if (pid === 'baidu') {
        const nextPath = parentPath === '/' ? `/${seg}` : `${parentPath}/${seg}`;
        const r = await client.ensureDir({ dir: nextPath });
        if (!r?.ok) return r || { ok: false, message: `创建百度目录 ${nextPath} 失败` };
        return { ok: true, dirId: String(r.fs_id || r.fid || ''), fsId: r.fs_id ?? '', dirPath: String(r.dir || r.path || nextPath) };
      }
      if (pid === 'google_drive') {
        const nextPath = parentPath ? `${parentPath}/${seg}` : seg;
        const r = await client.ensureDir({ dirName: nextPath, parentId: parentId && !parentId.includes('/') ? parentId : '' });
        if (!r?.ok) return r || { ok: false, message: `创建 Google Drive 目录 ${nextPath} 失败` };
        return { ok: true, dirId: String(r.id || r.fid || nextPath), fsId: '', dirPath: nextPath };
      }
      if (pid === 'aliyun') {
        const r = await client.ensureDir({ parentFileId: parentId || 'root', dirName: seg });
        if (!r?.ok) return r || { ok: false, message: `创建阿里云盘目录 ${seg} 失败` };
        return { ok: true, dirId: String(r.file_id || r.fid || 'root'), fsId: '', dirPath: `${parentPath}/${seg}` };
      }
      if (pid === 'caiyun') {
        const r = await client.ensureDir({ parentFileId: parentId || '/', dirName: seg });
        if (!r?.ok) return r || { ok: false, message: `创建移动云盘目录 ${seg} 失败` };
        return { ok: true, dirId: String(r.file_id || r.fid || '/'), fsId: '', dirPath: `${parentPath}/${seg}` };
      }
      if (pid === 'xunlei') {
        const r = await client.ensureDir({ parentId: parentId || '', dirName: seg });
        if (!r?.ok) return r || { ok: false, message: `创建迅雷目录 ${seg} 失败` };
        return { ok: true, dirId: String(r.id || r.fid || ''), fsId: '', dirPath: `${parentPath}/${seg}` };
      }
      const r = await client.ensureDir({ pdirFid: parentId || '0', dirName: seg });
      if (!r?.ok) return r || { ok: false, message: `创建目录 ${seg} 失败` };
      return { ok: true, dirId: String(r.fid || r.file_id || '0'), fsId: '', dirPath: `${parentPath}/${seg}` };
    };

    // 1. 创建目标顶层目录 /HeyangPan_Archive/<folderName>
    let rootDirId = pid === 'aliyun' ? 'root' : pid === 'caiyun' ? '/' : pid === 'xunlei' || pid === 'google_drive' ? '' : '0';
    let rootDirFsId = '';
    let rootDirPath = pid === 'google_drive' ? '' : '/';
    for (const seg of remoteRootRel.split('/').filter(Boolean)) {
      const mk = await ensureChild(rootDirId, rootDirPath, seg);
      if (!mk.ok) return { ...mk, provider: pid };
      rootDirId = mk.dirId ?? rootDirId;
      rootDirFsId = mk.fsId || mk.dirId || '';
      rootDirPath = mk.dirPath || (rootDirPath === '/' ? `/${seg}` : `${rootDirPath}/${seg}`);
    }
    dirCache.set('', { dirId: rootDirId, dirPath: rootDirPath });

    const ensureRelSubdir = async (relDir) => {
      if (!relDir || relDir === '.') return { ok: true, dirId: rootDirId, dirPath: rootDirPath };
      if (dirCache.has(relDir)) return { ok: true, ...dirCache.get(relDir) };
      const segs = relDir.split('/').filter(Boolean);
      let acc = '';
      let curId = rootDirId;
      let curPath = rootDirPath;
      for (const seg of segs) {
        acc = acc ? `${acc}/${seg}` : seg;
        if (dirCache.has(acc)) {
          const hit = dirCache.get(acc);
          curId = hit.dirId;
          curPath = hit.dirPath;
          continue;
        }
        const mk = await ensureChild(curId, curPath, seg);
        if (!mk.ok) return mk;
        curId = mk.dirId ?? curId;
        curPath = mk.dirPath || `${curPath}/${seg}`;
        dirCache.set(acc, { dirId: curId, dirPath: curPath });
      }
      return { ok: true, dirId: curId, dirPath: curPath };
    };

    // 2. 逐文件上传并精确回报单文件与总字节进度
    const totalBytes = fileList.reduce((s, f) => s + f.size, 0);
    let doneBytes = 0;
    const uploadedItems = [];
    const startedAllAt = Date.now();

    for (let idx = 0; idx < fileList.length; idx++) {
      if (isCancelled()) {
        return { ok: false, code: 'CANCELLED', provider: pid, message: '上传任务已取消' };
      }
      const f = fileList[idx];
      const relDir = path.posix.dirname(f.rel);
      const subDir = await ensureRelSubdir(relDir);
      if (!subDir.ok) return { ...subDir, provider: pid };

      const fileStartAt = Date.now();
      const progressCb = (p) => {
        if (!onProgress) return;
        const curFileUp = Number(p?.uploadedBytes ?? (p?.percent ? Math.round((Number(p.percent) / 100) * f.size) : 0));
        const sumUp = doneBytes + curFileUp;
        const elapsed = Math.max(0.05, (Date.now() - fileStartAt) / 1000);
        const speedBps = curFileUp > 0 ? Math.round(curFileUp / elapsed) : 0;
        const pct = totalBytes > 0 ? Math.min(99, Math.round((sumUp / totalBytes) * 100)) : Math.min(99, Math.round(((idx + 0.5) / fileList.length) * 100));
        onProgress({
          uploadedBytes: sumUp,
          totalBytes,
          percent: pct,
          speedBps,
          currentFile: f.rel,
          fileIndex: idx + 1,
          fileTotal: fileList.length,
        });
      };

      let upRes;
      if (pid === 'baidu') {
        upRes = await client.uploadLocalFile({ localPath: f.full, remoteDir: subDir.dirPath, fileName: f.name, onProgress: progressCb });
      } else if (pid === 'google_drive') {
        upRes = await client.uploadLocalFile({
          localPath: f.full,
          remoteDir: subDir.dirPath,
          parentId: subDir.dirId && !subDir.dirId.includes('/') ? subDir.dirId : '',
          fileName: f.name,
          onProgress: progressCb,
        });
      } else if (pid === 'aliyun' || pid === 'caiyun') {
        upRes = await client.uploadLocalFile({
          localPath: f.full,
          toParentFileId: subDir.dirId || (pid === 'aliyun' ? 'root' : '/'),
          fileName: f.name,
          onProgress: progressCb,
        });
      } else if (pid === 'xunlei') {
        upRes = await client.uploadLocalFile({ localPath: f.full, toParentId: subDir.dirId || '', fileName: f.name, onProgress: progressCb });
      } else {
        upRes = await client.uploadLocalFile({ localPath: f.full, toPdirFid: subDir.dirId || '0', fileName: f.name, onProgress: progressCb });
      }

      if (!upRes?.ok) {
        return {
          ok: false,
          code: upRes?.code || 'UPLOAD_FAILED',
          provider: pid,
          accountId: row.id,
          currentFile: f.rel,
          message: upRes?.message || `${meta.name} 上传 ${f.rel} 失败`,
        };
      }
      const fid = String(upRes.fid || upRes.file_id || upRes.fs_id || upRes.id || upRes.remote_path || '').trim();
      uploadedItems.push({
        fid,
        fsId: upRes.fs_id ?? fid,
        remotePath: String(upRes.remote_path || `${subDir.dirPath}/${f.name}`),
        fileName: f.name,
        size: f.size,
      });
      doneBytes += f.size;
      if (onProgress) {
        const totalElapsed = Math.max(0.05, (Date.now() - startedAllAt) / 1000);
        onProgress({
          uploadedBytes: doneBytes,
          totalBytes,
          percent: totalBytes > 0 ? Math.min(99, Math.round((doneBytes / totalBytes) * 100)) : Math.round(((idx + 1) / fileList.length) * 99),
          speedBps: Math.round(doneBytes / totalElapsed),
          currentFile: f.rel,
          fileIndex: idx + 1,
          fileTotal: fileList.length,
        });
      }
    }

    // 3. 可选在云端剧集顶层目录根部附带品牌配套件
    let brandKitAttached = [];
    let brandKitWarnings = [];
    let bkRes = null;
    if (this.brandKit && brandKitPlan?.shouldAttach) {
      bkRes = await this.brandKit.uploadPlanToRemoteDir({
        client,
        provider: pid,
        dirId: rootDirId,
        dirPath: rootDirPath,
        plan: brandKitPlan,
      });
      brandKitAttached = bkRes.attached || [];
      brandKitWarnings = bkRes.warnings || [];
    }

    // 4. 对整个云端剧集顶层目录统一建链（若 mock 无目录 ID 则回退分享全部已传文件+品牌件）
    let share = null;
    let shareError = null;
    const shareFids = rootDirId && !['0', '/', 'root', ''].includes(rootDirId)
      ? [rootDirId]
      : [...(bkRes?.uploadedFids || []), ...uploadedItems.map((u) => u.fid).filter(Boolean)];
    const shareFsIds = rootDirFsId
      ? [rootDirFsId]
      : [...(bkRes?.uploadedFsIds || bkRes?.uploadedFids || []), ...uploadedItems.map((u) => u.fsId || u.fid).filter(Boolean)];

    if (createShare && meta.capabilities.includes('share_link') && shareFids.length > 0 && typeof client.createShareLink === 'function') {
      const shareRes = await client.createShareLink({
        fids: shareFids,
        fsIds: shareFsIds,
        fileIds: shareFids,
        title: title || topFolderName,
        isDir: Boolean(rootDirId && !['0', '/', 'root', ''].includes(rootDirId)),
      });
      if (shareRes?.ok && shareRes.share_url) {
        share = { shareUrl: shareRes.share_url, passcode: shareRes.passcode || '' };
      } else if (shareRes) {
        shareError = { code: shareRes.code || 'SHARE_FAILED', message: shareRes.message || '' };
      }
    }

    const savedNoShare = Boolean(!share && createShare && meta.capabilities.includes('share_link'));
    if (onProgress) {
      onProgress({ uploadedBytes: totalBytes, totalBytes, percent: 100, speedBps: 0, currentFile: '', fileIndex: fileList.length, fileTotal: fileList.length });
    }

    const finalRemoteId = rootDirId && !['0', '/', 'root', ''].includes(rootDirId) ? rootDirId : uploadedItems[0]?.fid || remoteRootPath;
    this._emit('topology.pulse', {
      type: 'upload_success',
      source: 'upload',
      provider: pid,
      toProvider: pid,
      stage: 5,
      accountId: row.id,
      verified: true,
      savedNoShare,
      preserveStructure: true,
      fileCount: uploadedItems.length,
    });

    return {
      ok: true,
      verified: true,
      savedNoShare,
      preserveStructure: true,
      fileId: finalRemoteId,
      remotePath: rootDirPath || remoteRootPath,
      provider: pid,
      accountId: row.id,
      accountName: row.name,
      upload: {
        ok: true,
        verified: true,
        fid: finalRemoteId,
        remote_path: rootDirPath || remoteRootPath,
        file_name: topFolderName,
        size: totalBytes,
        uploaded_count: uploadedItems.length,
        files: uploadedItems,
      },
      share,
      shareError,
      brandKitAttached,
      brandKitWarnings,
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
        : new GoogleDriveColdBackupProvider({ dataDir: this.db?.dataDir || '', execFileFn: this.execFileFn, spawnFn: this.spawnFn });
      googleEnv = await gClient.probeEnvironment();
    }

    const providers = PROVIDER_MATRIX.map((meta) => {
      const list = byProvider.get(meta.id) || [];
      const onlineList = list.filter((a) => a.isOnline);
      const onlineCount = onlineList.length;
      const activeCount = onlineCount;
      const lowSpaceCount = onlineList.filter((a) => a.lowSpace).length;
      const spaceExhaustedCount = onlineList.filter((a) => a.spaceExhausted).length;
      const circuitOpenCount = list.filter((a) => a.circuitOpen).length;
      const totalBytes = list.reduce((s, a) => s + a.quotaTotalBytes, 0);
      const usedBytes = list.reduce((s, a) => s + a.quotaUsedBytes, 0);
      const freeBytes = list.reduce((s, a) => s + a.quotaFreeBytes, 0);
      return {
        ...meta,
        accountCount: list.length,
        onlineCount,
        activeCount,
        isOnline: onlineCount > 0,
        lowSpaceCount,
        spaceExhaustedCount,
        lowSpace: onlineCount > 0 && lowSpaceCount === onlineCount,
        spaceExhausted: onlineCount > 0 && spaceExhaustedCount === onlineCount,
        circuitOpenCount,
        quotaTotalBytes: totalBytes,
        quotaUsedBytes: usedBytes,
        quotaFreeBytes: freeBytes,
        usagePercent: totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10) : 0,
        environment: meta.id === 'google_drive' ? googleEnv : undefined,
      };
    });

    const managedProvidersList = providers.filter((p) => !(p.capabilities || []).includes('link_check_only'));
    const onlineProvidersList = managedProvidersList.filter((p) => p.isOnline).map((p) => p.id);
    const onlineAccountsCount = accounts.filter((a) => a.isOnline).length;

    return {
      providers,
      accounts,
      readyProviders: onlineProvidersList,
      onlineProviders: onlineProvidersList,
      totals: {
        accountCount: accounts.length,
        activeAccounts: onlineAccountsCount,
        onlineAccounts: onlineAccountsCount,
        onlineProviders: onlineProvidersList.length,
        managedProviders: managedProvidersList.length,
        lowSpaceAccounts: accounts.filter((a) => a.isOnline && a.lowSpace).length,
        spaceExhaustedAccounts: accounts.filter((a) => a.isOnline && a.spaceExhausted).length,
        circuitOpenAccounts: accounts.filter((a) => a.circuitOpen).length,
        quotaTotalBytes: accounts.reduce((s, a) => s + a.quotaTotalBytes, 0),
        quotaUsedBytes: accounts.reduce((s, a) => s + a.quotaUsedBytes, 0),
        quotaFreeBytes: accounts.reduce((s, a) => s + a.quotaFreeBytes, 0),
      },
    };
  }

  /** 兼容别名：返回号池全景总览 */
  async getPoolOverview(options = {}) {
    return this.getOverview(options);
  }
}
