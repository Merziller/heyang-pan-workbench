/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【主 SQLite 数据库层 (server/db/database.mjs)】
 * 基于 Node >=22.13 原生 node:sqlite (DatabaseSync)，WAL 模式，零第三方依赖。
 * 管理主库 data/heyang-pan.db 的 9 张核心业务表：
 * preferences, search_sources, pool_accounts, library_items, library_links,
 * tasks, agent_sessions, agent_messages, audit_logs。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_PREFERENCES = Object.freeze({
  skin: 'orbital',
  theme: 'dark',
  deployMode: 'local',
  deleteLocalAfterUpload: false,
  localStableSeconds: 10,
  autoCleanupEmptyDirs: true,
  reclaimedBytesTotal: 0,
  crossDiskMaxBytes: 20 * 1024 * 1024 * 1024, // 20 GiB 默认跨盘临时缓存上限
  bridgeCacheMode: 'smart', // 'smart' | 'staged_disk' | 'zero_disk'
  bridgeDiskThresholdGb: 50, // 默认 50 GB（允许 0.5 ~ 2000 GB）
  bridgeTempDir: '', // 空表示使用 <dataDir>/tmp-bridge
  xunleiKeywordDir: '', // 迅雷右豹 4 字专属关键词目录全局默认值（账号级可单独覆盖）
  hotFolder: {
    enabled: false,
    dir: '',
    pollIntervalSec: 15,
    autoUpload: false,
    autoCleanAds: true,
    autoZip: false,
    autoMergeVideo: false,
    mergeMode: 'copy',
    targetProviders: [],
    deleteLocalAfterUpload: false,
    stableSeconds: 10,
    cleanupEmptyDirs: true,
  },
  opc: {
    enabled: false,
    endpoint: '',
    tokenEnc: '',
    tokenHint: '',
  },
  complianceFilter: {
    enabled: true,
    blockAdult: true,
    blockPiracy: true,
    blockMicroDramaBlacklist: true,
    blockXianyuCopyright: true,
    microDramaBlacklist: ['拦婚赴安', '顶级沦陷', '顶级差距'],
    customKeywords: [],
  },
  agent: {
    providerPreset: 'magpie',
    baseUrl: 'http://127.0.0.1:3425/v1',
    model: '',
    apiKeyEnc: '',
    apiKeyHint: '',
    temperature: 0.2,
    maxSteps: 6,
    profiles: {
      magpie: {
        baseUrl: 'http://127.0.0.1:3425/v1',
        model: '',
        apiKeyEnc: '',
        apiKeyMasked: '',
        availableModels: [],
        connected: null,
        lastTestedAt: '',
      },
      heyangai: {
        baseUrl: 'https://api.heyangai.com/v1',
        model: '',
        apiKeyEnc: '',
        apiKeyMasked: '',
        availableModels: [],
        connected: null,
        lastTestedAt: '',
      },
      byok: {
        baseUrl: '',
        model: '',
        apiKeyEnc: '',
        apiKeyMasked: '',
        availableModels: [],
        connected: null,
        lastTestedAt: '',
      },
    },
  },
  relay: {
    minFreeBytes: 5 * 1024 * 1024 * 1024,
    tempTtlHours: 24,
    autoCleanAdsOnRelay: true,
  },
  remoteAccess: {
    enabled: false,
    publicUrl: '',
    selectedLanIp: '',
    mobileTokenEnc: '',
    mobileTokenHint: '',
    bindHost: '127.0.0.1',
  },
  notifyConfig: {
    enabled: false,
    channels: {
      wecom: { enabled: false, webhookEnc: '', webhookHint: '' },
      dingtalk: { enabled: false, webhookEnc: '', webhookHint: '', secretEnc: '', secretHint: '' },
      feishu: { enabled: false, webhookEnc: '', webhookHint: '', secretEnc: '', secretHint: '' },
      serverchan: { enabled: false, sendKeyEnc: '', sendKeyHint: '' },
      pushplus: { enabled: false, tokenEnc: '', tokenHint: '', topic: '' },
      custom_webhook: { enabled: false, urlEnc: '', urlHint: '', headersEnc: '', headersHint: '' },
    },
    events: {
      task_completed: true,
      cross_disk_completed: true,
      dead_link_alert: true,
      pool_capacity_fuse: true,
      local_space_reclaimed: true,
    },
  },
  brandKit: {
    enabled: false,
    placement: 'root_pinned',
    subfolderName: '00_官方说明与福利',
    pinnedPrefix: '00_',
    applyOnRelay: true,
    applyOnLocalIngest: true,
    skipGoogleColdBackup: true,
    replaceSamePrefix: false,
    geiliTokenDirEnabled: false,
    geiliTokenDirName: '',
  },
});

export function nowIso() {
  return new Date().toISOString();
}

export function createId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function safeJsonParse(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}

export class PanDatabase {
  constructor({ dataDir, dbPath } = {}) {
    this.dataDir = path.resolve(dataDir || process.env.PAN_DATA_DIR || path.join(process.cwd(), 'data'));
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path.resolve(dbPath || path.join(this.dataDir, 'heyang-pan.db'));
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });

    this.db = new DatabaseSync(this.dbPath);
    this._configurePragmas();
    this._initSchema();
    this._seedDefaultPreferences();
  }

  _configurePragmas() {
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS preferences (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS search_sources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        base_url TEXT NOT NULL DEFAULT '',
        api_key_enc TEXT NOT NULL DEFAULT '',
        api_key_hint TEXT NOT NULL DEFAULT '',
        headers_json TEXT NOT NULL DEFAULT '{}',
        mapping_json TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 10,
        timeout_ms INTEGER NOT NULL DEFAULT 12000,
        last_status TEXT NOT NULL DEFAULT 'idle',
        last_message TEXT NOT NULL DEFAULT '',
        last_checked_at TEXT DEFAULT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pool_accounts (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'promo',
        pool_role TEXT NOT NULL DEFAULT 'publish_share',
        xunlei_keyword_dir TEXT NOT NULL DEFAULT '',
        tier INTEGER NOT NULL DEFAULT 1,
        weight INTEGER NOT NULL DEFAULT 10,
        current_weight INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'idle',
        credential_enc TEXT NOT NULL DEFAULT '',
        credential_hint TEXT NOT NULL DEFAULT '',
        quota_total_bytes INTEGER NOT NULL DEFAULT 0,
        quota_used_bytes INTEGER NOT NULL DEFAULT 0,
        quota_free_bytes INTEGER NOT NULL DEFAULT 0,
        min_free_bytes INTEGER NOT NULL DEFAULT 5368709120,
        temp_dir TEXT NOT NULL DEFAULT '/HeyangPan_Bridge_Tmp',
        temp_ttl_hours INTEGER NOT NULL DEFAULT 24,
        circuit_open_until TEXT DEFAULT NULL,
        fail_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        last_probed_at TEXT DEFAULT NULL,
        extra_json TEXT NOT NULL DEFAULT '{}',
        is_demo INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS library_items (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        category TEXT NOT NULL DEFAULT 'other',
        tags_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL DEFAULT '',
        source_type TEXT NOT NULL DEFAULT 'manual',
        local_path TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        file_count INTEGER NOT NULL DEFAULT 0,
        google_backup_status TEXT NOT NULL DEFAULT 'none',
        google_backup_path TEXT NOT NULL DEFAULT '',
        opc_handoff_status TEXT NOT NULL DEFAULT 'none',
        opc_handoff_at TEXT DEFAULT NULL,
        is_demo INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS library_links (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        share_url TEXT NOT NULL,
        passcode TEXT NOT NULL DEFAULT '',
        clipboard_token TEXT NOT NULL DEFAULT '',
        account_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'unknown',
        alive INTEGER DEFAULT NULL,
        is_void INTEGER NOT NULL DEFAULT 0,
        http_status INTEGER NOT NULL DEFAULT 0,
        last_reason TEXT NOT NULL DEFAULT '',
        remote_path TEXT NOT NULL DEFAULT '',
        last_checked_at TEXT DEFAULT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (item_id) REFERENCES library_items(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        progress REAL NOT NULL DEFAULT 0,
        speed_bps REAL NOT NULL DEFAULT 0,
        stage TEXT NOT NULL DEFAULT 'pending',
        payload_json TEXT NOT NULL DEFAULT '{}',
        result_json TEXT NOT NULL DEFAULT '{}',
        error TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT DEFAULT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '新对话',
        model TEXT NOT NULL DEFAULT '',
        provider_url TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        tool_name TEXT NOT NULL DEFAULT '',
        tool_result_json TEXT NOT NULL DEFAULT 'null',
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES agent_sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        actor TEXT NOT NULL DEFAULT 'system',
        action TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        detail_json TEXT NOT NULL DEFAULT '{}',
        ip TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notify_logs (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL DEFAULT 'test',
        channel_type TEXT NOT NULL,
        channel_name TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'sent',
        title TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        http_status INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS promo_templates (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        name TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        blocks_json TEXT NOT NULL DEFAULT '[]',
        hashtags_json TEXT NOT NULL DEFAULT '[]',
        footer_text TEXT NOT NULL DEFAULT '',
        link_style TEXT NOT NULL DEFAULT 'bullet',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS autopost_tasks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        platform TEXT NOT NULL,
        target_id TEXT NOT NULL DEFAULT '',
        endpoint_enc TEXT NOT NULL DEFAULT '',
        endpoint_hint TEXT NOT NULL DEFAULT '',
        secret_enc TEXT NOT NULL DEFAULT '',
        secret_hint TEXT NOT NULL DEFAULT '',
        template_id TEXT NOT NULL DEFAULT '',
        interval_minutes INTEGER NOT NULL DEFAULT 60,
        active_hours_start INTEGER NOT NULL DEFAULT 9,
        active_hours_end INTEGER NOT NULL DEFAULT 22,
        category_filter TEXT NOT NULL DEFAULT 'all',
        last_item_id TEXT NOT NULL DEFAULT '',
        last_run_at TEXT DEFAULT NULL,
        next_run_at TEXT DEFAULT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_status TEXT NOT NULL DEFAULT 'idle',
        last_error TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS autopost_logs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        task_name TEXT NOT NULL DEFAULT '',
        platform TEXT NOT NULL DEFAULT '',
        item_id TEXT NOT NULL DEFAULT '',
        item_title TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'sent',
        attempts INTEGER NOT NULL DEFAULT 1,
        http_status INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT '',
        preview_text TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS brand_kit_assets (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'local_file',
        display_name TEXT NOT NULL,
        file_name TEXT NOT NULL,
        local_path TEXT NOT NULL,
        pinned_prefix TEXT NOT NULL DEFAULT '00_',
        ext TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 10,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pool_provider ON pool_accounts(provider, enabled, tier);
      CREATE INDEX IF NOT EXISTS idx_library_links_item ON library_links(item_id, provider);
      CREATE INDEX IF NOT EXISTS idx_library_items_cat ON library_items(category, updated_at);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_agent_msgs_session ON agent_messages(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);
      CREATE INDEX IF NOT EXISTS idx_notify_logs_created ON notify_logs(created_at);
      CREATE INDEX IF NOT EXISTS idx_autopost_logs_created ON autopost_logs(created_at);
      CREATE INDEX IF NOT EXISTS idx_brand_kit_order ON brand_kit_assets(enabled, sort_order, created_at);
    `);

    // 幂等列迁移：老库自动补齐 remote_path / clipboard_token / pool_role / xunlei_keyword_dir
    try {
      const linkCols = this.db.prepare('PRAGMA table_info(library_links)').all();
      if (!linkCols.some((c) => c.name === 'remote_path')) {
        this.db.exec("ALTER TABLE library_links ADD COLUMN remote_path TEXT NOT NULL DEFAULT '';");
      }
      if (!linkCols.some((c) => c.name === 'clipboard_token')) {
        this.db.exec("ALTER TABLE library_links ADD COLUMN clipboard_token TEXT NOT NULL DEFAULT '';");
      }
    } catch {
      // ignore if already migrated
    }

    try {
      const poolCols = this.db.prepare('PRAGMA table_info(pool_accounts)').all();
      if (!poolCols.some((c) => c.name === 'pool_role')) {
        this.db.exec("ALTER TABLE pool_accounts ADD COLUMN pool_role TEXT NOT NULL DEFAULT 'publish_share';");
      }
      if (!poolCols.some((c) => c.name === 'xunlei_keyword_dir')) {
        this.db.exec("ALTER TABLE pool_accounts ADD COLUMN xunlei_keyword_dir TEXT NOT NULL DEFAULT '';");
      }
    } catch {
      // ignore if already migrated
    }
  }

  _seedDefaultPreferences() {
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO preferences (key, value_json, updated_at) VALUES (?, ?, ?)'
    );
    const ts = nowIso();
    const envDeployMode = String(process.env.PAN_DEPLOY_MODE || '').trim();
    const envHotDir = String(process.env.PAN_HOT_FOLDER || '').trim();

    const defaults = {
      ...DEFAULT_PREFERENCES,
      deployMode: ['local', 'spare-laptop', 'server', 'nas'].includes(envDeployMode)
        ? envDeployMode
        : DEFAULT_PREFERENCES.deployMode,
      hotFolder: {
        ...DEFAULT_PREFERENCES.hotFolder,
        dir: envHotDir || DEFAULT_PREFERENCES.hotFolder.dir,
      },
    };

    for (const [k, v] of Object.entries(defaults)) {
      stmt.run(k, JSON.stringify(v), ts);
    }
  }

  getPreference(key, fallback = undefined) {
    const row = this.db.prepare('SELECT value_json FROM preferences WHERE key = ?').get(key);
    if (!row) return fallback !== undefined ? fallback : DEFAULT_PREFERENCES[key];
    return safeJsonParse(row.value_json, fallback);
  }

  setPreference(key, value) {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO preferences (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), ts);
    return value;
  }

  getAllPreferences() {
    const rows = this.db.prepare('SELECT key, value_json FROM preferences').all();
    const result = structuredClone(DEFAULT_PREFERENCES);
    for (const row of rows) {
      const parsed = safeJsonParse(row.value_json, result[row.key]);
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        result[row.key] &&
        typeof result[row.key] === 'object' &&
        !Array.isArray(result[row.key])
      ) {
        result[row.key] = { ...result[row.key], ...parsed };
      } else {
        result[row.key] = parsed;
      }
    }
    return result;
  }

  updatePreferences(patch = {}) {
    const current = this.getAllPreferences();
    for (const [k, v] of Object.entries(patch || {})) {
      if (v === undefined) continue;
      if (
        v &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        current[k] &&
        typeof current[k] === 'object' &&
        !Array.isArray(current[k])
      ) {
        this.setPreference(k, { ...current[k], ...v });
      } else {
        this.setPreference(k, v);
      }
    }
    return this.getAllPreferences();
  }

  logAudit({ actor = 'system', action, target = '', detail = {}, ip = '' } = {}) {
    const id = createId('aud');
    this.db
      .prepare(
        'INSERT INTO audit_logs (id, actor, action, target, detail_json, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, String(actor), String(action || 'unknown'), String(target || ''), JSON.stringify(detail || {}), String(ip || ''), nowIso());
    return id;
  }

  listAuditLogs({ limit = 50 } = {}) {
    const rows = this.db
      .prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(500, Number(limit || 50))));
    return rows.map((r) => ({
      id: r.id,
      actor: r.actor,
      action: r.action,
      target: r.target,
      detail: safeJsonParse(r.detail_json, {}),
      ip: r.ip,
      createdAt: r.created_at,
    }));
  }

  getStats() {
    const countOf = (table) => Number(this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c || 0);
    return {
      sources: countOf('search_sources'),
      accounts: countOf('pool_accounts'),
      libraryItems: countOf('library_items'),
      libraryLinks: countOf('library_links'),
      tasks: countOf('tasks'),
      agentSessions: countOf('agent_sessions'),
      auditLogs: countOf('audit_logs'),
    };
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore double close
    }
  }
}
