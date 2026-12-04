/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【AES-256-GCM 凭据加密保险箱 (server/cloud/vault.mjs)】
 * 1. 主密钥仅存储于用户数据目录（如 data/.master.key，权限 0600）或环境变量 PAN_MASTER_KEY，绝不入仓；
 * 2. 采用 AES-256-GCM 认证加密（随机 12 字节 IV + 16 字节 AuthTag），防篡改、防重放；
 * 3. 提供严格脱敏输出与提示摘要，API 响应绝不回传任何明文 Cookie / Token / API Key。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ENVELOPE_PREFIX = 'hyv1:';
const KEY_BYTES = 32;
const IV_BYTES = 12;

const SENSITIVE_FIELD_RE =
  /(cookie|token|secret|password|passkey|bduss|stoken|api_?key|authorization|credential|refresh_token|access_token|private_key)/i;

function normalizeMasterKey(raw) {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) {
    return raw.length === KEY_BYTES ? raw : crypto.createHash('sha256').update(raw).digest();
  }
  const str = String(raw).trim();
  if (!str) return null;
  if (/^[0-9a-f]{64}$/i.test(str)) {
    return Buffer.from(str, 'hex');
  }
  return crypto.createHash('sha256').update(str, 'utf8').digest();
}

export function maskSecret(raw, { visibleHead = 4, visibleTail = 4 } = {}) {
  const text = typeof raw === 'string' ? raw.trim() : raw ? JSON.stringify(raw) : '';
  if (!text) return '';
  if (text.length <= visibleHead + visibleTail + 2) {
    return `${text.slice(0, 2)}***${text.slice(-1)}`;
  }
  return `${text.slice(0, visibleHead)}••••${text.slice(-visibleTail)}`;
}

export function buildCredentialHint(raw) {
  if (!raw) return '';
  if (typeof raw === 'object') {
    const keys = Object.keys(raw).filter((k) => raw[k] !== undefined && raw[k] !== null && String(raw[k]).trim() !== '');
    if (keys.length === 0) return '';
    const primaryKey =
      keys.find((k) => /auth_token|authorization|refresh_token|bduss|access_token|remote|api_key|cookie/i.test(k)) || keys[0];
    return `${primaryKey}:${maskSecret(String(raw[primaryKey]))}`;
  }
  const text = String(raw).trim();
  if (!text) return '';
  if (text.includes('BDUSS=')) return `BDUSS:${maskSecret(text)}`;
  if (text.includes('__pus=') || text.includes('__puus=')) return `Cookie:${maskSecret(text)}`;
  return maskSecret(text);
}

export function redactSensitiveObject(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.replace(
      /(BDUSS|STOKEN|__pus|__puus|Cookie|Authorization|refresh_token|access_token|auth_token|api_key|X-Captcha-Token)\s*[:=]\s*[^\s;,&"']+/gi,
      '$1=[REDACTED]'
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveObject(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_FIELD_RE.test(k) && !/_hint$|_configured$|_set$|has_/i.test(k)) {
        out[k] = v ? '[REDACTED]' : '';
      } else {
        out[k] = redactSensitiveObject(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export class CredentialVault {
  constructor({ dataDir, masterKey = '' } = {}) {
    this.dataDir = path.resolve(dataDir || path.join(process.cwd(), 'data'));
    this.keyFilePath = path.join(this.dataDir, '.master.key');
    this._key = this._loadOrCreateKey(masterKey || process.env.PAN_MASTER_KEY || '');
  }

  _loadOrCreateKey(explicitKey) {
    const normalized = normalizeMasterKey(explicitKey);
    if (normalized) return normalized;

    fs.mkdirSync(this.dataDir, { recursive: true });
    if (fs.existsSync(this.keyFilePath)) {
      const existing = fs.readFileSync(this.keyFilePath, 'utf8').trim();
      const parsed = normalizeMasterKey(existing);
      if (parsed) return parsed;
    }

    const generated = crypto.randomBytes(KEY_BYTES);
    fs.writeFileSync(this.keyFilePath, generated.toString('hex'), {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.chmodSync(this.keyFilePath, 0o600);
    } catch {
      // Windows NTFS 忽略 POSIX chmod
    }
    return generated;
  }

  encrypt(payload) {
    if (payload === null || payload === undefined || payload === '') return '';
    const plaintext = typeof payload === 'string' ? payload : JSON.stringify(payload);
    if (!plaintext) return '';
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', this._key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${ENVELOPE_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
  }

  decrypt(envelope) {
    const raw = String(envelope || '').trim();
    if (!raw) return '';
    if (!raw.startsWith(ENVELOPE_PREFIX)) {
      throw new Error('凭据密文格式非法，拒绝解析未加密载荷');
    }
    const body = raw.slice(ENVELOPE_PREFIX.length);
    const parts = body.split(':');
    if (parts.length !== 3) {
      throw new Error('凭据密文信封损坏');
    }
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    const ciphertext = Buffer.from(dataB64, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this._key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return plain;
  }

  decryptJsonOrString(envelope) {
    const plain = this.decrypt(envelope);
    if (!plain) return '';
    const trimmed = plain.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return plain;
      }
    }
    return plain;
  }

  fingerprint() {
    return crypto.createHash('sha256').update(this._key).digest('hex').slice(0, 12);
  }
}
