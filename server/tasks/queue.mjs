/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【SQLite 持久化任务队列与进度调度器 (server/tasks/queue.mjs)】
 * 1. 支持 pause / resume / retry / cancel 控制；
 * 2. 实时更新进度、阶段与速率，并通过事件总线向前端 SSE 广播 task.update 与 topology.pulse；
 * 3. 支持注册按类型执行的异步处理器，任务完成后持久化结果。
 */
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';

export class TaskQueueManager {
  constructor({ db, eventBus = null } = {}) {
    this.db = db;
    this.eventBus = eventBus;
    this._executors = new Map();
    this._runningControllers = new Map();
    this.reconcileInterruptedTasks();
  }

  /** 启动自愈：清理上次服务重启滞留在库里的 running/queued 僵尸任务，允许用户一键重试 */
  reconcileInterruptedTasks() {
    if (!this.db?.db) return 0;
    const staleRows = this.db.db
      .prepare("SELECT id FROM tasks WHERE status IN ('running', 'queued')")
      .all();
    let count = 0;
    const ts = nowIso();
    const stmt = this.db.db.prepare(
      `UPDATE tasks
       SET status = 'failed', stage = 'interrupted', speed_bps = 0,
           error = '服务重启导致上次任务中断，点击「重试」可立即重新执行',
           updated_at = ?, finished_at = ?
       WHERE id = ?`
    );
    for (const r of staleRows) {
      if (this._runningControllers.has(r.id)) continue;
      stmt.run(ts, ts, r.id);
      count += 1;
    }
    return count;
  }

  registerExecutor(type, fn) {
    this._executors.set(String(type), fn);
  }

  _emit(event, payload) {
    if (this.eventBus && typeof this.eventBus.emit === 'function') {
      this.eventBus.emit(event, payload);
    }
  }

  _serialize(row) {
    if (!row) return null;
    const result = safeJsonParse(row.result_json, {});
    const payload = safeJsonParse(row.payload_json, {});
    const liveTargets = Array.isArray(result?.targetProviders)
      ? result.targetProviders
      : Array.isArray(payload?.targetProviders)
        ? payload.targetProviders
        : [];
    return {
      id: row.id,
      type: row.type,
      title: row.title,
      status: row.status,
      progress: Number(row.progress || 0),
      speedBps: Number(row.speed_bps || 0),
      bytesPerSecond: Number(row.speed_bps || 0),
      stage: row.stage || 'pending',
      payload,
      result,
      targetProviders: liveTargets,
      currentProvider: String(result?.currentProvider || ''),
      currentFile: String(result?.currentFile || ''),
      fileIndex: Number(result?.fileIndex || 0),
      fileTotal: Number(result?.fileTotal || 0),
      perProvider: result?.perProvider && typeof result.perProvider === 'object' ? result.perProvider : {},
      localDeleted: Boolean(result?.localDeleted),
      reclaimedBytes: Number(result?.reclaimedBytes || 0),
      localDeleteProtection: result?.localDeleteProtection && typeof result.localDeleteProtection === 'object' ? result.localDeleteProtection : null,
      error: row.error || '',
      attempts: Number(row.attempts || 0),
      maxAttempts: Number(row.max_attempts || 3),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at || null,
    };
  }

  listTasks({ status = '', limit = 100 } = {}) {
    let sql = 'SELECT * FROM tasks WHERE 1=1';
    const params = [];
    if (status && status !== 'all') {
      sql += ' AND status = ?';
      params.push(String(status));
    }
    sql += ' ORDER BY created_at DESC LIMIT ?';
    params.push(Math.max(1, Math.min(300, Number(limit || 100))));
    return this.db.db.prepare(sql).all(...params).map((r) => this._serialize(r));
  }

  getTask(id) {
    const row = this.db.db.prepare('SELECT * FROM tasks WHERE id = ?').get(String(id || '').trim());
    return this._serialize(row);
  }

  _isPoolAccountUsable(provider, accountId) {
    const accId = String(accountId || '').trim();
    if (!accId || accId === 'auto') return true;
    if (!this.db?.db) return true;
    try {
      const row = this.db.db
        .prepare('SELECT id, provider, enabled, status, credential_enc, circuit_open_until FROM pool_accounts WHERE id = ?')
        .get(accId);
      if (!row) return false;
      const pid = String(provider || '').trim().toLowerCase();
      if (pid && String(row.provider || '').trim().toLowerCase() !== pid) return false;
      if (!row.enabled || !row.credential_enc) return false;
      if (['error', 'auth_expired', 'unconfigured', 'circuit_open'].includes(String(row.status || '').toLowerCase())) {
        return false;
      }
      if (row.circuit_open_until && Date.parse(row.circuit_open_until) > Date.now()) {
        return false;
      }
      return true;
    } catch {
      // 独立任务队列测试库可能不含 pool_accounts 表，安全跳过
      return true;
    }
  }

  /**
   * 补传/重试前自动清洗已删除或不可用的旧 targetAccountIds：
   * 防止用户在号池删除旧迅雷账号并重新扫码添加新号后，补跑旧任务仍绑定已删旧 accountId 导致失败。
   */
  _sanitizePayloadTargetAccounts(rawPayload) {
    if (!rawPayload || typeof rawPayload !== 'object') return { payload: rawPayload, changed: false, clearedProviders: [] };
    let changed = false;
    const clearedProviders = new Set();

    const cleanMap = (mapObj) => {
      if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return mapObj;
      let mapChanged = false;
      const next = {};
      for (const [prov, accId] of Object.entries(mapObj)) {
        const cleanId = String(accId || '').trim();
        if (!cleanId || cleanId === 'auto') continue;
        if (this._isPoolAccountUsable(prov, cleanId)) {
          next[prov] = cleanId;
        } else {
          mapChanged = true;
          clearedProviders.add(String(prov).trim().toLowerCase());
        }
      }
      if (!mapChanged) return mapObj;
      changed = true;
      return next;
    };

    const nextPayload = { ...rawPayload };
    if (nextPayload.targetAccountIds && typeof nextPayload.targetAccountIds === 'object' && !Array.isArray(nextPayload.targetAccountIds)) {
      const cleaned = cleanMap(nextPayload.targetAccountIds);
      if (cleaned !== nextPayload.targetAccountIds) {
        nextPayload.targetAccountIds = cleaned;
      }
    }
    if (Array.isArray(nextPayload.targetAccounts)) {
      nextPayload.targetAccounts = nextPayload.targetAccounts.map((entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        const aid = String(entry.accountId || entry.id || '').trim();
        const prov = String(entry.provider || '').trim().toLowerCase();
        if (!aid || this._isPoolAccountUsable(prov, aid)) return entry;
        changed = true;
        if (prov) clearedProviders.add(prov);
        return {
          ...entry,
          accountId: '',
          ...(Object.prototype.hasOwnProperty.call(entry, 'id') ? { id: '' } : {}),
        };
      });
    }
    if (Array.isArray(nextPayload.items)) {
      nextPayload.items = nextPayload.items.map((it) => {
        if (!it || typeof it !== 'object' || !it.targetAccountIds) return it;
        const cleaned = cleanMap(it.targetAccountIds);
        if (cleaned === it.targetAccountIds) return it;
        return { ...it, targetAccountIds: cleaned };
      });
    }
    return { payload: changed ? nextPayload : rawPayload, changed, clearedProviders: [...clearedProviders] };
  }

  createTask({ type, title, payload = {}, maxAttempts = 3, autoStart = true } = {}) {
    const id = createId('tsk');
    const ts = nowIso();
    const effectivePayload =
      payload && typeof payload === 'object' && payload.retryOfTaskId
        ? this._sanitizePayloadTargetAccounts(payload).payload
        : payload || {};
    this.db.db
      .prepare(
        `INSERT INTO tasks (
          id, type, title, status, progress, speed_bps, stage, payload_json, result_json,
          error, attempts, max_attempts, created_at, updated_at
        ) VALUES (?, ?, ?, 'queued', 0, 0, 'queued', ?, '{}', '', 0, ?, ?, ?)`
      )
      .run(id, String(type || 'generic'), String(title || type || '任务'), JSON.stringify(effectivePayload), Number(maxAttempts || 3), ts, ts);

    const task = this.getTask(id);
    this._emit('task.update', task);
    if (autoStart && this._executors.has(task.type)) {
      queueMicrotask(() => this._executeTask(id));
    }
    return task;
  }

  updateTaskProgress(
    id,
    {
      progress,
      speedBps,
      stage,
      status,
      result,
      error,
      targetProviders,
      currentProvider,
      currentFile,
      fileIndex,
      fileTotal,
      perProvider,
    } = {}
  ) {
    const existing = this.getTask(id);
    if (!existing) return null;
    const ts = nowIso();
    const nextStatus = status !== undefined ? status : existing.status;
    const finishedAt = ['completed', 'partial', 'failed', 'cancelled'].includes(nextStatus) ? ts : existing.finishedAt;

    let mergedResult = result !== undefined ? (result && typeof result === 'object' ? { ...result } : result) : { ...(existing.result || {}) };
    if (mergedResult && typeof mergedResult === 'object') {
      if (targetProviders !== undefined) mergedResult.targetProviders = targetProviders;
      if (currentProvider !== undefined) mergedResult.currentProvider = currentProvider;
      if (currentFile !== undefined) mergedResult.currentFile = currentFile;
      if (fileIndex !== undefined) mergedResult.fileIndex = Number(fileIndex || 0);
      if (fileTotal !== undefined) mergedResult.fileTotal = Number(fileTotal || 0);
      if (perProvider !== undefined && perProvider && typeof perProvider === 'object') {
        mergedResult.perProvider = { ...(mergedResult.perProvider || {}), ...perProvider };
      }
    }

    this.db.db
      .prepare(
        `UPDATE tasks
         SET status = ?, progress = ?, speed_bps = ?, stage = ?, result_json = ?, error = ?, updated_at = ?, finished_at = ?
         WHERE id = ?`
      )
      .run(
        nextStatus,
        progress !== undefined ? Math.max(0, Math.min(100, Number(progress))) : existing.progress,
        speedBps !== undefined ? Math.max(0, Number(speedBps)) : existing.speedBps,
        stage !== undefined ? String(stage) : existing.stage,
        JSON.stringify(mergedResult),
        error !== undefined ? String(error) : existing.error,
        ts,
        finishedAt,
        id
      );

    const updated = this.getTask(id);
    this._emit('task.update', updated);
    this._emit('topology.pulse', {
      type: 'task_progress',
      taskId: updated.id,
      taskType: updated.type,
      status: updated.status,
      progress: updated.progress,
      speedBps: updated.speedBps,
      stage: updated.stage,
      currentProvider: updated.currentProvider,
      targetProviders: updated.targetProviders,
    });
    return updated;
  }

  async _executeTask(id) {
    const task = this.getTask(id);
    if (!task) return;
    if (!['queued', 'running'].includes(task.status)) return;
    const executor = this._executors.get(task.type);
    if (!executor) return;

    const ctrl = { paused: false, cancelled: false };
    this._runningControllers.set(id, ctrl);

    this.db.db
      .prepare("UPDATE tasks SET status = 'running', stage = 'running', attempts = attempts + 1, error = '', updated_at = ? WHERE id = ?")
      .run(nowIso(), id);
    this._emit('task.update', this.getTask(id));

    const sanitized = this._sanitizePayloadTargetAccounts(task.payload);
    const effectivePayload = sanitized.payload;
    if (sanitized.changed) {
      this.db.db
        .prepare('UPDATE tasks SET payload_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(effectivePayload || {}), nowIso(), id);
    }

    const ctx = {
      task: this.getTask(id),
      isCancelled: () => ctrl.cancelled,
      isPaused: () => ctrl.paused,
      report: (patch) => this.updateTaskProgress(id, patch),
    };

    try {
      const result = await executor(effectivePayload, ctx);
      if (ctrl.cancelled) {
        this.updateTaskProgress(id, { status: 'cancelled', stage: 'cancelled' });
      } else if (ctrl.paused) {
        this.updateTaskProgress(id, { status: 'paused', stage: 'paused' });
      } else if (result && result.ok === false) {
        this.updateTaskProgress(id, {
          status: 'failed',
          progress: 100,
          speedBps: 0,
          stage: 'failed',
          result,
          error: result.message || result.code || '任务执行失败',
        });
      } else if (result && (result.partial === true || result.code === 'PARTIAL_SUCCESS')) {
        this.updateTaskProgress(id, {
          status: 'partial',
          progress: 100,
          speedBps: 0,
          stage: 'partial',
          result,
          error: result.message || '部分目标网盘同步失败，请查看逐盘回执',
        });
      } else {
        this.updateTaskProgress(id, {
          status: 'completed',
          progress: 100,
          speedBps: 0,
          stage: 'completed',
          result: result || { ok: true },
          error: '',
        });
      }
    } catch (err) {
      if (!ctrl.cancelled) {
        this.updateTaskProgress(id, {
          status: 'failed',
          progress: 100,
          stage: 'failed',
          speedBps: 0,
          error: String(err?.message || err),
        });
      }
    } finally {
      this._runningControllers.delete(id);
    }
  }

  pauseTask(id) {
    const task = this.getTask(id);
    if (!task) return null;
    const ctrl = this._runningControllers.get(id);
    if (ctrl) ctrl.paused = true;
    return this.updateTaskProgress(id, { status: 'paused', stage: 'paused', speedBps: 0 });
  }

  resumeTask(id) {
    const task = this.getTask(id);
    if (!task) return null;
    if (!['paused', 'queued'].includes(task.status)) return task;
    const updated = this.updateTaskProgress(id, { status: 'queued', stage: 'resumed' });
    if (this._executors.has(updated.type)) {
      queueMicrotask(() => this._executeTask(id));
    }
    return updated;
  }

  retryTask(id) {
    const task = this.getTask(id);
    if (!task) return null;
    const oldCtrl = this._runningControllers.get(id);
    if (oldCtrl) oldCtrl.cancelled = true;
    const sanitized = this._sanitizePayloadTargetAccounts(task.payload);
    if (sanitized.changed) {
      this.db.db
        .prepare('UPDATE tasks SET payload_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(sanitized.payload || {}), nowIso(), id);
    }
    const updated = this.updateTaskProgress(id, { status: 'queued', progress: 0, speedBps: 0, stage: 'retrying', error: '' });
    if (this._executors.has(updated.type)) {
      queueMicrotask(() => this._executeTask(id));
    }
    return updated;
  }

  cancelTask(id) {
    const task = this.getTask(id);
    if (!task) return null;
    const ctrl = this._runningControllers.get(id);
    if (ctrl) ctrl.cancelled = true;
    return this.updateTaskProgress(id, { status: 'cancelled', stage: 'cancelled', speedBps: 0 });
  }
}
