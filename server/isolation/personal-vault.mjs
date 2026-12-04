/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【四重安全私密隔离舱 (server/isolation/personal-vault.mjs)】
 * 严格落实四重硬隔离：
 * 1. 物理独立 SQLite 数据库 data/personal-vault.db，与商业主库 heyang-pan.db 完全隔离；
 * 2. 仅允许 127.0.0.1 / ::1 loopback 本机直连访问（非 loopback、含远程代理头、server 部署模式或 PAN_DISABLE_ISOLATION=1 一律 403）；
 * 3. 进程级手动解锁门锁（默认锁定，必须显式调用 unlock 才可读写，支持一键复锁与超时自动复锁）；
 * 4. 代码级硬约束：表结构 CHECK(private_only = 1)，严禁生成公开分享链、严禁接入商业号池、严禁出现在 /api/library 或 OPC 交接、严禁被 AI Agent 读取；
 *    仅允许独立备份到个人 Google Drive 私密目录或用户指定的独立私人目标。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createId, nowIso, safeJsonParse } from '../db/database.mjs';
import { GoogleDriveColdBackupProvider } from '../cloud/google-drive.mjs';

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost']);

/** 严格判定请求是否来自本机 loopback（防反向代理伪造） */
export function isLoopbackAddress(remoteAddress = '', headers = {}) {
  const cleanAddr = String(remoteAddress || '').trim().toLowerCase();
  if (!LOOPBACK_ADDRS.has(cleanAddr)) return false;

  // 若存在远程代理转发头且非本机地址，一律视为非本机直连
  const xff = String(headers['x-forwarded-for'] || headers['X-Forwarded-For'] || '').trim();
  if (xff) {
    const firstHop = xff.split(',')[0].trim().toLowerCase();
    if (!LOOPBACK_ADDRS.has(firstHop)) return false;
  }
  const realIp = String(headers['x-real-ip'] || headers['X-Real-Ip'] || '').trim().toLowerCase();
  if (realIp && !LOOPBACK_ADDRS.has(realIp)) return false;

  return true;
}

export class PersonalIsolationVault {
  constructor({ dataDir, vaultPath, deployMode = 'local', disabled = false, execFileFn = null, spawnFn = null } = {}) {
    this.dataDir = path.resolve(dataDir || process.env.PAN_DATA_DIR || path.join(process.cwd(), 'data'));
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path.resolve(vaultPath || path.join(this.dataDir, 'personal-vault.db'));
    this.deployMode = String(deployMode || process.env.PAN_DEPLOY_MODE || 'local').trim().toLowerCase();
    this.disabled =
      Boolean(disabled) ||
      ['1', 'true', 'yes'].includes(String(process.env.PAN_DISABLE_ISOLATION || '').toLowerCase()) ||
      this.deployMode === 'server';

    this.execFileFn = execFileFn;
    this.spawnFn = spawnFn;

    this._unlocked = false;
    this._unlockedAt = null;
    this._unlockExpiresAt = 0;

    this.db = new DatabaseSync(this.dbPath);
    this._initSchema();
  }

  _initSchema() {
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS vault_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS personal_items (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'personal',
        source_url TEXT NOT NULL DEFAULT '',
        local_path TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        private_only INTEGER NOT NULL DEFAULT 1 CHECK (private_only = 1),
        share_forbidden INTEGER NOT NULL DEFAULT 1 CHECK (share_forbidden = 1),
        backup_target TEXT NOT NULL DEFAULT '',
        backup_status TEXT NOT NULL DEFAULT 'local_only',
        backup_path TEXT NOT NULL DEFAULT '',
        backup_at TEXT DEFAULT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS personal_audit (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
    `);
  }

  _audit(action, target = '', detail = '') {
    this.db
      .prepare('INSERT INTO personal_audit (id, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(createId('pva'), action, target, String(detail || ''), nowIso());
  }

  /** 校验访问请求是否通过隔离舱网络边界 */
  assertAccessAllowed({ remoteAddress = '', headers = {}, deployMode = this.deployMode } = {}) {
    const mode = String(deployMode || this.deployMode).toLowerCase();
    if (this.disabled || mode === 'server') {
      return { ok: false, status: 403, code: 'ISOLATION_DISABLED', message: '当前为服务器模式或已禁用隔离舱，私密隔离舱不可访问' };
    }
    if (!isLoopbackAddress(remoteAddress, headers)) {
      return { ok: false, status: 403, code: 'LOOPBACK_ONLY', message: '四重安全策略：私密隔离舱仅允许本机 127.0.0.1 / ::1 访问' };
    }
    return { ok: true };
  }

  isUnlocked() {
    if (!this._unlocked) return false;
    if (this._unlockExpiresAt > 0 && Date.now() > this._unlockExpiresAt) {
      this.lock('auto_timeout');
      return false;
    }
    return true;
  }

  hasPasscodeSet() {
    const row = this.db.prepare("SELECT value FROM vault_config WHERE key = 'passcode_hash'").get();
    return Boolean(row && row.value);
  }

  _hashPasscode(passcode, salt) {
    return crypto.scryptSync(String(passcode), String(salt), 32).toString('hex');
  }

  getStatus({ remoteAddress = '127.0.0.1', headers = {}, deployMode = this.deployMode } = {}) {
    const gate = this.assertAccessAllowed({ remoteAddress, headers, deployMode });
    if (!gate.ok) {
      return { ok: false, status: 403, code: gate.code, message: gate.message, available: false, unlocked: false };
    }
    const count = Number(this.db.prepare('SELECT COUNT(*) AS c FROM personal_items').get()?.c || 0);
    return {
      ok: true,
      available: true,
      loopbackVerified: true,
      unlocked: this.isUnlocked(),
      unlockedAt: this._unlockedAt,
      unlockExpiresAt: this._unlockExpiresAt ? new Date(this._unlockExpiresAt).toISOString() : null,
      passcodeProtected: this.hasPasscodeSet(),
      itemCount: this.isUnlocked() ? count : null,
      dbIsolated: true,
      guarantees: {
        physicalSeparateDb: 'personal-vault.db',
        loopbackOnly: true,
        manualUnlockRequired: true,
        privateOnlyEnforced: true,
        publicShareForbidden: true,
        commercialPoolForbidden: true,
        libraryAndOpcForbidden: true,
        agentAccessForbidden: true,
        brandKitForbidden: true,
      },
    };
  }

  unlock({ passcode = '', setPasscode = '', ttlMinutes = 60 } = {}) {
    if (this.disabled) {
      return { ok: false, status: 403, code: 'ISOLATION_DISABLED', message: '私密隔离舱已禁用' };
    }
    const existingHash = this.db.prepare("SELECT value FROM vault_config WHERE key = 'passcode_hash'").get();
    const existingSalt = this.db.prepare("SELECT value FROM vault_config WHERE key = 'passcode_salt'").get();

    if (existingHash && existingHash.value) {
      const candidate = this._hashPasscode(passcode || '', existingSalt?.value || '');
      if (candidate !== existingHash.value) {
        this._audit('unlock_failed', 'vault', 'passcode_mismatch');
        return { ok: false, status: 401, code: 'INVALID_PASSCODE', message: '私密隔离舱口令不正确' };
      }
    } else if (setPasscode) {
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = this._hashPasscode(setPasscode, salt);
      const ts = nowIso();
      this.db.prepare("INSERT OR REPLACE INTO vault_config (key, value, updated_at) VALUES ('passcode_salt', ?, ?)").run(salt, ts);
      this.db.prepare("INSERT OR REPLACE INTO vault_config (key, value, updated_at) VALUES ('passcode_hash', ?, ?)").run(hash, ts);
    }

    this._unlocked = true;
    this._unlockedAt = nowIso();
    this._unlockExpiresAt = Date.now() + Math.max(5, Math.min(480, Number(ttlMinutes || 60))) * 60 * 1000;
    this._audit('unlock', 'vault', 'manual_unlock');
    return {
      ok: true,
      unlocked: true,
      unlockedAt: this._unlockedAt,
      unlockExpiresAt: new Date(this._unlockExpiresAt).toISOString(),
    };
  }

  lock(reason = 'manual_lock') {
    this._unlocked = false;
    this._unlockedAt = null;
    this._unlockExpiresAt = 0;
    this._audit('lock', 'vault', reason);
    return { ok: true, unlocked: false };
  }

  _requireUnlocked() {
    if (!this.isUnlocked()) {
      return { ok: false, status: 423, code: 'VAULT_LOCKED', message: '私密隔离舱处于锁定状态，请先手动解锁' };
    }
    return { ok: true };
  }

  _serializeItem(row) {
    return {
      id: row.id,
      title: row.title,
      category: row.category,
      sourceUrl: row.source_url,
      localPath: row.local_path,
      notes: row.notes,
      tags: safeJsonParse(row.tags_json, []),
      privateOnly: true,
      shareForbidden: true,
      backupTarget: row.backup_target || '',
      backupStatus: row.backup_status || 'local_only',
      backupPath: row.backup_path || '',
      backupAt: row.backup_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listItems() {
    const lockCheck = this._requireUnlocked();
    if (!lockCheck.ok) return lockCheck;
    const rows = this.db.prepare('SELECT * FROM personal_items ORDER BY updated_at DESC').all();
    return { ok: true, items: rows.map((r) => this._serializeItem(r)), total: rows.length };
  }

  addItem(input = {}) {
    const lockCheck = this._requireUnlocked();
    if (!lockCheck.ok) return lockCheck;

    // 代码级硬拦截：严禁试图打开分享、商业同步或附带任何品牌推广配套件
    if (
      input.createShare === true ||
      input.publishToLibrary === true ||
      input.privateOnly === false ||
      input.private_only === 0 ||
      input.attachBrandKit === true
    ) {
      return {
        ok: false,
        status: 403,
        code: 'ISOLATION_POLICY_VIOLATION',
        message: '代码级硬红线：私密隔离舱数据强制 private_only=1，严禁生成公开分享链、附带品牌推广配套件或同步至商业资料库/号池',
      };
    }

    const title = String(input.title || '').trim();
    if (!title) return { ok: false, status: 400, code: 'BAD_REQUEST', message: '标题不能为空' };

    const id = createId('pvt');
    const ts = nowIso();
    const tags = Array.isArray(input.tags) ? input.tags.map((s) => String(s || '').trim()).filter(Boolean) : [];

    this.db
      .prepare(
        `INSERT INTO personal_items (
          id, title, category, source_url, local_path, notes, tags_json,
          private_only, share_forbidden, backup_target, backup_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 'local_only', ?, ?)`
      )
      .run(
        id,
        title,
        String(input.category || 'personal').trim(),
        String(input.sourceUrl || input.url || '').trim(),
        String(input.localPath || '').trim(),
        String(input.notes || '').trim(),
        JSON.stringify(tags),
        String(input.backupTarget || '').trim(),
        ts,
        ts
      );

    this._audit('item_add', id, title);
    const row = this.db.prepare('SELECT * FROM personal_items WHERE id = ?').get(id);
    return { ok: true, item: this._serializeItem(row) };
  }

  deleteItem(id) {
    const lockCheck = this._requireUnlocked();
    if (!lockCheck.ok) return lockCheck;
    const existing = this.db.prepare('SELECT id FROM personal_items WHERE id = ?').get(id);
    if (!existing) return { ok: false, status: 404, code: 'NOT_FOUND', message: '私密记录不存在' };
    this.db.prepare('DELETE FROM personal_items WHERE id = ?').run(id);
    this._audit('item_delete', id, '');
    return { ok: true, deletedId: id };
  }

  /** 严禁对隔离舱调用任何生成公开分享链行为 */
  createPublicShareLink() {
    return {
      ok: false,
      status: 403,
      code: 'SHARE_FORBIDDEN_IN_ISOLATION',
      message: '代码级硬红线：私密隔离舱禁止生成公开分享链接',
    };
  }

  /** 独立冷备至个人 Google Drive 私密目录（绝不经过商业号池） */
  async backupToGoogleDrive({ itemId = '', localPath = '', remote = '', remoteDir = 'HeyangPersonalVault_Private' } = {}) {
    const lockCheck = this._requireUnlocked();
    if (!lockCheck.ok) return lockCheck;

    let targetPath = String(localPath || '').trim();
    let row = null;
    if (itemId) {
      row = this.db.prepare('SELECT * FROM personal_items WHERE id = ?').get(itemId);
      if (!row) return { ok: false, status: 404, code: 'NOT_FOUND', message: '私密记录不存在' };
      if (!targetPath) targetPath = row.local_path;
    }

    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, status: 400, code: 'LOCAL_PATH_MISSING', message: '请提供有效的本机文件或目录路径后再执行私密冷备' };
    }

    const gdrive = new GoogleDriveColdBackupProvider({
      remoteName: remote,
      baseDir: remoteDir || 'HeyangPersonalVault_Private',
      execFileFn: this.execFileFn,
      spawnFn: this.spawnFn,
    });

    const uploadRes = await gdrive.uploadLocalFile({
      localPath: targetPath,
      remoteDir: remoteDir || 'HeyangPersonalVault_Private',
      verify: false,
    });
    if (!uploadRes.ok) {
      return { ok: false, status: 503, ...uploadRes };
    }

    if (row) {
      const ts = nowIso();
      this.db
        .prepare('UPDATE personal_items SET backup_target = ?, backup_status = ?, backup_path = ?, backup_at = ?, updated_at = ? WHERE id = ?')
        .run(`google_drive:${uploadRes.remote}`, 'backed_up', uploadRes.remote_path, ts, ts, row.id);
    }

    this._audit('backup_google', itemId || path.basename(targetPath), uploadRes.remote_path);
    return {
      ok: true,
      privateOnly: true,
      shareForbidden: true,
      brandKitAttached: [],
      backup: uploadRes,
    };
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}
