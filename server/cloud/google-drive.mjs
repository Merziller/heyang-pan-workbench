/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【Google Drive 大空间冷备驱动 (server/cloud/google-drive.mjs)】
 * 通过自动 PATH 探测 rclone（或环境变量 RCLONE_BIN）提供大空间冷备能力：
 * 1. 自动探测 rclone 安装与可用 remote 列表，绝不硬编码任何本机用户路径；
 * 2. 支持配额查询 (rclone about --json)、列目录 (rclone lsjson)、断点上传/拷贝 (rclone copy) 与完整性校验 (rclone check)；
 * 3. 无 rclone 或未配置 remote 时优雅降级为明确状态提示，并支持 OAuth / rclone remote 配置元数据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { BaseNetdiskProvider, sanitizeDiagnosticMessage } from './base.mjs';

const execFileAsync = promisify(execFile);

/** 探测 PATH 中的 rclone 二进制（支持 RCLONE_BIN 覆盖） */
export async function detectRcloneBinary({ explicitBin = '', execFileFn = execFileAsync } = {}) {
  const candidates = [];
  const custom = String(explicitBin || process.env.RCLONE_BIN || '').trim();
  if (custom) candidates.push(custom);
  candidates.push(process.platform === 'win32' ? 'rclone.exe' : 'rclone');
  if (process.platform === 'win32') candidates.push('rclone');

  for (const bin of candidates) {
    try {
      const { stdout } = await execFileFn(bin, ['version'], {
        shell: false,
        windowsHide: true,
        timeout: 5000,
      });
      const firstLine = String(stdout || '').split(/\r?\n/)[0] || '';
      const verMatch = /rclone\s+(v[\d.]+)/i.exec(firstLine);
      return {
        installed: true,
        binary: bin,
        version: verMatch ? verMatch[1] : firstLine.trim() || 'unknown',
      };
    } catch {
      // try next candidate
    }
  }

  return {
    installed: false,
    binary: '',
    version: '',
    installHint:
      process.platform === 'win32'
        ? '未在 PATH 检测到 rclone。可运行 `winget install Rclone.Rclone` 或将 rclone 加入系统 PATH 后执行 `rclone config` 绑定 Google Drive。'
        : '未在 PATH 检测到 rclone。请安装 rclone 并执行 `rclone config` 配置 Google Drive remote，或设置环境变量 RCLONE_BIN。',
  };
}

export class GoogleDriveColdBackupProvider extends BaseNetdiskProvider {
  constructor({
    credential = null,
    getCredential = null,
    remoteName = '',
    baseDir = 'HeyangPan_ColdBackup',
    rcloneBin = '',
    rcloneConfigPath = '',
    execFileFn = null,
    spawnFn = null,
    timeoutMs = 30000,
  } = {}) {
    super({ provider: 'google_drive', timeoutMs });
    this._staticCred = credential && typeof credential === 'object' ? { ...credential } : null;
    this._getCredential = typeof getCredential === 'function' ? getCredential : null;
    this._remoteName = String(remoteName || this._staticCred?.remote || this._staticCred?.remote_name || '').trim().replace(/:$/, '');
    this._baseDir = String(baseDir || this._staticCred?.base_dir || 'HeyangPan_ColdBackup').trim().replace(/^\/+|\/+$/g, '');
    this._rcloneBin = String(rcloneBin || this._staticCred?.rclone_bin || '').trim();
    this._rcloneConfigPath = String(rcloneConfigPath || this._staticCred?.rclone_config || '').trim();
    this.execFileFn = typeof execFileFn === 'function' ? execFileFn : execFileAsync;
    this.spawnFn = typeof spawnFn === 'function' ? spawnFn : spawn;
  }

  getCapabilities() {
    return {
      provider: 'google_drive',
      quota: true,
      listDir: true,
      ensureDir: true,
      transfer: false,
      createShare: false,
      deleteFiles: true,
      renameFile: false,
      uploadLocal: true,
      coldBackup: true,
      probeShare: false,
    };
  }

  _resolveConfig() {
    let remote = this._remoteName;
    let baseDir = this._baseDir;
    let configPath = this._rcloneConfigPath;
    let oauthClientId = String(this._staticCred?.oauth_client_id || '').trim();

    if ((!remote || !configPath) && this._getCredential) {
      const raw = this._getCredential();
      if (raw && typeof raw === 'object') {
        if (!remote) remote = String(raw.remote || raw.remote_name || '').trim().replace(/:$/, '');
        if (raw.base_dir) baseDir = String(raw.base_dir).trim().replace(/^\/+|\/+$/g, '');
        if (!configPath && raw.rclone_config) configPath = String(raw.rclone_config).trim();
        if (!oauthClientId && raw.oauth_client_id) oauthClientId = String(raw.oauth_client_id).trim();
      } else if (typeof raw === 'string' && raw.trim() && !remote) {
        remote = raw.trim().replace(/:$/, '');
      }
    }
    return { remote, baseDir: baseDir || 'HeyangPan_ColdBackup', configPath, oauthClientId };
  }

  hasCredential() {
    const cfg = this._resolveConfig();
    return Boolean(cfg.remote || cfg.oauthClientId);
  }

  _withConfigArgs(args, configPath) {
    return configPath ? ['--config', configPath, ...args] : args;
  }

  async probeEnvironment() {
    const binInfo = await detectRcloneBinary({ explicitBin: this._rcloneBin, execFileFn: this.execFileFn });
    const cfg = this._resolveConfig();
    if (!binInfo.installed) {
      return {
        ok: false,
        code: 'RCLONE_NOT_FOUND',
        provider: 'google_drive',
        installed: false,
        remotes: [],
        configuredRemote: cfg.remote,
        oauthReady: Boolean(cfg.oauthClientId),
        installHint: binInfo.installHint,
        message: binInfo.installHint,
      };
    }

    let remotes = [];
    try {
      const { stdout } = await this.execFileFn(
        binInfo.binary,
        this._withConfigArgs(['listremotes'], cfg.configPath),
        { shell: false, windowsHide: true, timeout: 8000 }
      );
      remotes = String(stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/:$/, ''))
        .filter(Boolean);
    } catch {
      remotes = [];
    }

    const activeRemote = cfg.remote || remotes.find((r) => /gdrive|google/i.test(r)) || '';
    return {
      ok: Boolean(activeRemote),
      code: activeRemote ? 'OK' : 'RCLONE_REMOTE_MISSING',
      provider: 'google_drive',
      installed: true,
      binary: binInfo.binary,
      version: binInfo.version,
      remotes,
      configuredRemote: activeRemote,
      baseDir: cfg.baseDir,
      oauthReady: Boolean(cfg.oauthClientId),
      message: activeRemote
        ? `rclone ${binInfo.version} 就绪，已绑定 remote: ${activeRemote}`
        : `已检测到 rclone ${binInfo.version}，但尚未配置 Google Drive remote（请执行 rclone config 或在号池指定 remote 名）`,
    };
  }

  async checkAuthAndQuota() {
    const env = await this.probeEnvironment();
    if (!env.installed) return env;
    if (!env.configuredRemote) {
      return {
        ok: false,
        code: 'RCLONE_REMOTE_MISSING',
        mode: 'rclone',
        provider: 'google_drive',
        installed: true,
        remotes: env.remotes,
        message: env.message,
      };
    }
    const cfg = this._resolveConfig();
    try {
      const { stdout } = await this.execFileFn(
        env.binary,
        this._withConfigArgs(['about', `${env.configuredRemote}:`, '--json'], cfg.configPath),
        { shell: false, windowsHide: true, timeout: this.timeoutMs }
      );
      const data = JSON.parse(String(stdout || '{}'));
      const total = Number(data.total || 0);
      const used = Number(data.used || 0);
      const free = Number(data.free ?? Math.max(0, total - used));
      return {
        ok: true,
        code: 'OK',
        mode: 'rclone',
        provider: 'google_drive',
        authenticated: true,
        remote: env.configuredRemote,
        version: env.version,
        total,
        used,
        free,
        total_capacity: total,
        use_capacity: used,
        free_capacity: free,
        trashed: Number(data.trashed || 0),
      };
    } catch (err) {
      return {
        ok: false,
        code: 'RCLONE_ABOUT_FAILED',
        mode: 'rclone',
        provider: 'google_drive',
        message: sanitizeDiagnosticMessage(err?.stderr || err?.message || 'rclone about 查询失败'),
      };
    }
  }

  async listDir({ remoteDir = '' } = {}) {
    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const targetSub = String(remoteDir || cfg.baseDir || '').replace(/^\/+|\/+$/g, '');
    const targetSpec = targetSub ? `${env.configuredRemote}:${targetSub}` : `${env.configuredRemote}:`;
    try {
      const { stdout } = await this.execFileFn(
        env.binary,
        this._withConfigArgs(['lsjson', targetSpec], cfg.configPath),
        { shell: false, windowsHide: true, timeout: this.timeoutMs }
      );
      const list = JSON.parse(String(stdout || '[]'));
      return {
        ok: true,
        code: 'OK',
        mode: 'rclone',
        provider: 'google_drive',
        remote: env.configuredRemote,
        dir: targetSub || '/',
        files: (Array.isArray(list) ? list : []).map((f) => ({
          id: String(f.ID || f.Path || ''),
          fid: String(f.ID || f.Path || ''),
          file_name: String(f.Name || ''),
          path: String(f.Path || ''),
          dir: Boolean(f.IsDir),
          size: Number(f.Size || 0),
          mod_time: String(f.ModTime || ''),
        })),
      };
    } catch (err) {
      return {
        ok: false,
        code: 'RCLONE_LIST_FAILED',
        mode: 'rclone',
        provider: 'google_drive',
        message: sanitizeDiagnosticMessage(err?.stderr || err?.message || 'rclone 列目录失败'),
      };
    }
  }

  async uploadLocalFile({ localPath, remoteDir = '', verify = false, onProgress = null } = {}) {
    const targetPath = String(localPath || '').trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, code: 'FILE_NOT_FOUND', mode: 'rclone', provider: 'google_drive', message: `待备份本地路径不存在: ${targetPath}` };
    }
    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const cleanSub = String(remoteDir || cfg.baseDir || 'HeyangPan_ColdBackup').replace(/^\/+|\/+$/g, '');
    const stat = fs.statSync(targetPath);
    const destSpec = stat.isDirectory()
      ? `${env.configuredRemote}:${cleanSub}/${path.basename(targetPath)}`
      : `${env.configuredRemote}:${cleanSub}`;

    const args = this._withConfigArgs(
      [
        'copy',
        targetPath,
        destSpec,
        '--transfers', '4',
        '--retries', '3',
        '--low-level-retries', '5',
        '--stats', '1s',
        '--stats-one-line',
        '-v',
      ],
      cfg.configPath
    );

    const copyResult = await new Promise((resolve) => {
      const child = this.spawnFn(env.binary, args, { shell: false, windowsHide: true });
      let stderrBuf = '';
      const handleChunk = (chunk) => {
        const text = chunk.toString('utf8');
        stderrBuf = (stderrBuf + text).slice(-4000);
        const pctMatch = /(\d{1,3})%/.exec(text);
        if (pctMatch && onProgress) {
          onProgress({ percent: Math.min(99, Number(pctMatch[1])), detail: text.trim().slice(0, 120) });
        }
      };
      child.stdout?.on('data', handleChunk);
      child.stderr?.on('data', handleChunk);
      child.on('error', (err) => {
        resolve({ ok: false, code: 'RCLONE_SPAWN_ERROR', mode: 'rclone', provider: 'google_drive', message: sanitizeDiagnosticMessage(err?.message || err) });
      });
      child.on('close', (code) => {
        if (code === 0) {
          if (onProgress) onProgress({ percent: 100 });
          resolve({
            ok: true,
            code: 'OK',
            mode: 'rclone',
            provider: 'google_drive',
            remote: env.configuredRemote,
            remote_path: stat.isDirectory() ? `${cleanSub}/${path.basename(targetPath)}` : `${cleanSub}/${path.basename(targetPath)}`,
            file_name: path.basename(targetPath),
            size: stat.isFile() ? stat.size : 0,
            private_only_compatible: true,
          });
        } else {
          resolve({
            ok: false,
            code: 'RCLONE_COPY_FAILED',
            mode: 'rclone',
            provider: 'google_drive',
            exit_code: code,
            message: sanitizeDiagnosticMessage(stderrBuf || `rclone copy 失败 exit=${code}`),
          });
        }
      });
    });

    if (!copyResult.ok || !verify) return copyResult;
    const checkRes = await this.verifyIntegrity({ localPath: targetPath, remoteDir: cleanSub });
    return { ...copyResult, verified: checkRes.ok, verifyDetail: checkRes };
  }

  async verifyIntegrity({ localPath, remoteDir = '' } = {}) {
    const env = await this.probeEnvironment();
    if (!env.ok) return env;
    const cfg = this._resolveConfig();
    const cleanSub = String(remoteDir || cfg.baseDir).replace(/^\/+|\/+$/g, '');
    const destSpec = `${env.configuredRemote}:${cleanSub}`;
    try {
      await this.execFileFn(
        env.binary,
        this._withConfigArgs(['check', localPath, destSpec, '--one-way'], cfg.configPath),
        { shell: false, windowsHide: true, timeout: 120000 }
      );
      return { ok: true, code: 'OK', mode: 'rclone', provider: 'google_drive', verified: true, dest: destSpec };
    } catch (err) {
      return { ok: false, code: 'RCLONE_CHECK_FAILED', mode: 'rclone', provider: 'google_drive', verified: false, message: sanitizeDiagnosticMessage(err?.stderr || err?.message) };
    }
  }

  async createShareLink() {
    return {
      ok: false,
      code: 'CAPABILITY_UNSUPPORTED',
      mode: 'rclone',
      provider: 'google_drive',
      message: 'Google Drive 通道定位为大空间冷备与私有归档，不生成商业公开分享链',
    };
  }
}
