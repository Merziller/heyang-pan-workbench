/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【8+1+扩展网盘能力矩阵与统一工厂 (server/cloud/registry.mjs)】
 * 诚实声明各网盘的真实协议能力位，绝不虚标：
 * - direct_upload: 支持本地文件直传
 * - relay_transfer: 支持云端同盘转存换链
 * - share_link: 支持自动生成公开分享链
 * - quota_check: 支持自动查询剩余容量
 * - cold_backup: 大空间冷备归档通道 (Google Drive)
 * - link_check_only: 仅免登录测活与资料库归集（不冒充已打通上传/转存）
 */
import { QuarkPanHttpProvider } from './quark.mjs';
import { BaiduPanHttpProvider } from './baidu.mjs';
import { UcPanHttpProvider } from './uc.mjs';
import { XunleiPanHttpProvider } from './xunlei.mjs';
import { AliyunPanHttpProvider } from './aliyun.mjs';
import { CaiyunPanHttpProvider } from './caiyun.mjs';
import { GoogleDriveColdBackupProvider } from './google-drive.mjs';

export const PROVIDER_MATRIX = Object.freeze([
  {
    id: 'quark',
    name: '夸克网盘',
    group: 'domestic_core',
    protocol: 'pure_http',
    authType: 'cookie',
    capabilities: ['direct_upload', 'direct_download', 'relay_transfer', 'cross_disk_bridge', 'share_link', 'quota_check'],
    summary: '纯 HTTP 秒传/分片直传、直链流式下载、同盘秒转与跨盘桥接、自动建链与配额探活',
  },
  {
    id: 'baidu',
    name: '百度网盘',
    group: 'domestic_core',
    protocol: 'pure_http',
    authType: 'cookie',
    capabilities: ['direct_upload', 'direct_download', 'relay_transfer', 'cross_disk_bridge', 'share_link', 'quota_check'],
    summary: '纯 HTTP superfile2 直传（可选 BaiduPCS-Go 加速）、locateDownload/dlink 流式下载、同盘转存与跨盘桥接',
  },
  {
    id: 'uc',
    name: 'UC 网盘',
    group: 'domestic_core',
    protocol: 'pure_http',
    authType: 'cookie',
    capabilities: ['direct_upload', 'direct_download', 'relay_transfer', 'cross_disk_bridge', 'share_link', 'quota_check'],
    summary: '纯 HTTP 分片直传、直链下载、同盘转存（stoken 规范化）、跨盘桥接与配额探活',
  },
  {
    id: 'xunlei',
    name: '迅雷云盘',
    group: 'domestic_core',
    protocol: 'pure_http',
    authType: 'oauth_refresh_token',
    capabilities: ['direct_upload', 'direct_download', 'relay_transfer', 'cross_disk_bridge', 'share_link', 'quota_check'],
    summary: '纯 HTTP OAuth 自动轮换 + 10 轮 MD5 签名、可续传直传、直链下载、同盘转存与跨盘桥接',
  },
  {
    id: 'aliyun',
    name: '阿里云盘',
    group: 'domestic_core',
    protocol: 'pure_http',
    authType: 'oauth_refresh_token',
    capabilities: ['direct_upload', 'direct_download', 'relay_transfer', 'cross_disk_bridge', 'share_link', 'quota_check'],
    summary: '纯 HTTP refresh_token 自动轮换、SHA1 秒传/分片直传、直链下载、批量转存与跨盘桥接',
  },
  {
    id: 'caiyun',
    name: '中国移动云盘',
    group: 'domestic_core',
    protocol: 'pure_http',
    authType: 'basic_token',
    capabilities: ['direct_upload', 'direct_download', 'relay_transfer', 'cross_disk_bridge', 'share_link', 'quota_check'],
    summary: '原生 AES-128-CBC + mcloud-sign 签名、分片直传、直链下载、同盘转存与跨盘桥接',
  },
  {
    id: 'google_drive',
    name: 'Google Drive',
    group: 'cold_backup',
    protocol: 'oauth2_native_or_rclone',
    authType: 'oauth2_or_service_account',
    capabilities: ['direct_upload', 'direct_download', 'cross_disk_bridge', 'quota_check', 'cold_backup'],
    summary: 'Google 官方 OAuth 2.0 / Service Account 原生 Drive API v3（免装第三方 rclone，支持零落盘分片直传，保留 rclone 可选兼容）',
  },
  {
    id: '123pan',
    name: '123云盘',
    group: 'extended_probe',
    protocol: 'public_probe',
    authType: 'none',
    capabilities: ['link_check_only'],
    summary: '免登录链接识别、存活测活与资料库统一归集',
  },
  {
    id: 'lanzou',
    name: '蓝奏云',
    group: 'extended_probe',
    protocol: 'public_probe',
    authType: 'none',
    capabilities: ['link_check_only'],
    summary: '免登录链接识别、存活测活与资料库统一归集',
  },
  {
    id: 'tianyi',
    name: '天翼云盘',
    group: 'extended_probe',
    protocol: 'public_probe',
    authType: 'none',
    capabilities: ['link_check_only'],
    summary: '免登录链接识别、存活测活与资料库统一归集',
  },
  {
    id: '115',
    name: '115 网盘',
    group: 'extended_probe',
    protocol: 'public_probe',
    authType: 'none',
    capabilities: ['link_check_only'],
    summary: '免登录链接识别、存活测活与资料库统一归集',
  },
  {
    id: 'guangya',
    name: '光鸭云盘',
    group: 'extended_probe',
    protocol: 'public_probe',
    authType: 'none',
    capabilities: ['link_check_only'],
    summary: '免登录链接识别、存活测活与资料库统一归集',
  },
  {
    id: 'wukong',
    name: '悟空网盘',
    group: 'extended_probe',
    protocol: 'public_probe',
    authType: 'none',
    capabilities: ['link_check_only'],
    summary: '免登录链接识别、存活测活与资料库统一归集',
  },
  {
    id: 'pikpak',
    name: 'PikPak',
    group: 'extended_probe',
    protocol: 'public_probe',
    authType: 'none',
    capabilities: ['link_check_only'],
    summary: '免登录链接识别、存活测活与资料库统一归集',
  },
  {
    id: 'feijipan',
    name: '小飞机网盘',
    group: 'extended_probe',
    protocol: 'public_probe',
    authType: 'none',
    capabilities: ['link_check_only'],
    summary: '免登录链接识别、存活测活与资料库统一归集',
  },
]);

export const PROVIDER_BY_ID = Object.freeze(
  Object.fromEntries(PROVIDER_MATRIX.map((item) => [item.id, item]))
);

export function getProviderMeta(providerId) {
  return PROVIDER_BY_ID[String(providerId || '').trim().toLowerCase()] || null;
}

export function providerSupports(providerId, capability) {
  const meta = getProviderMeta(providerId);
  return Boolean(meta && meta.capabilities.includes(capability));
}

export function createProviderClient({
  provider,
  credential = null,
  dataDir = '',
  httpClient = null,
  execFileFn = null,
  spawnFn = null,
  onCredentialRotated = null,
  timeoutMs = 15000,
} = {}) {
  const pid = String(provider || '').trim().toLowerCase();
  const credObj = credential && typeof credential === 'object' ? credential : null;
  const credStr = typeof credential === 'string' ? credential : '';

  switch (pid) {
    case 'quark':
      return new QuarkPanHttpProvider({
        cookie: credObj ? String(credObj.cookie || credObj.quark_cookie || '') : credStr,
        httpClient,
        timeoutMs,
        onCredentialRotated,
      });
    case 'baidu':
      return new BaiduPanHttpProvider({
        cookie: credObj ? String(credObj.cookie || credObj.baidu_cookie || '') : credStr,
        bduss: credObj?.bduss || credObj?.BDUSS || '',
        stoken: credObj?.stoken || credObj?.STOKEN || '',
        bdstoken: credObj?.bdstoken || '',
        baiduPcsBin: credObj?.baiduPcsBin || '',
        httpClient,
        execFileFn,
        timeoutMs,
        onCredentialRotated,
      });
    case 'uc':
      return new UcPanHttpProvider({
        cookie: credObj ? String(credObj.cookie || credObj.uc_cookie || '') : credStr,
        httpClient,
        timeoutMs,
        onCredentialRotated,
      });
    case 'xunlei':
      return new XunleiPanHttpProvider({
        credential: credObj,
        refreshToken: credObj ? '' : credStr,
        httpClient,
        timeoutMs,
        onCredentialRotated,
      });
    case 'aliyun':
      return new AliyunPanHttpProvider({
        credential: credObj,
        refreshToken: credObj ? '' : credStr,
        httpClient,
        timeoutMs,
        onCredentialRotated,
      });
    case 'caiyun':
      return new CaiyunPanHttpProvider({
        credential: credObj,
        authToken: credObj ? '' : credStr,
        httpClient,
        timeoutMs,
        onCredentialRotated,
      });
    case 'google_drive':
      return new GoogleDriveColdBackupProvider({
        credential: credObj,
        remoteName: credObj ? '' : credStr,
        dataDir,
        httpClient,
        execFileFn,
        spawnFn,
        onCredentialRotated,
        timeoutMs,
      });
    default:
      return null;
  }
}
