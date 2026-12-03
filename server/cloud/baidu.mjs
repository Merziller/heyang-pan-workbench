/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【百度网盘纯 HTTP 适配器 (server/cloud/baidu.mjs)】
 * 协议接口：https://pan.baidu.com/api/* 与 superfile2 分片直传，纯 Node >=22.13 原生实现。
 * 可选在 PATH 中自动探测 BaiduPCS-Go 加速大文件上传，未安装时自动回退原生 HTTP 分片上传。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  BaseNetdiskProvider,
  DEFAULT_BROWSER_UA,
  generatePasscode4,
  mergeCookieString,
  parseCookieMap,
  readFileSlice,
  readHttpResponse,
  sanitizeDiagnosticMessage,
  trimTrailingSlash,
  unconfiguredResult,
} from './base.mjs';

const execFileAsync = promisify(execFile);

export const BAIDU_DEFAULT_BASE_URL = 'https://pan.baidu.com';
export const BAIDU_DEFAULT_PCS_BASE_URL = 'https://d.pcs.baidu.com';

/** 解析百度分享链接，提取 surl 与内嵌提取码 */
export function parseBaiduShareUrl(shareUrl) {
  const raw = String(shareUrl || '').trim();
  const pwdMatch = /[?&]pwd=([A-Za-z0-9]{4,8})/i.exec(raw);
  const pathMatch = /pan\.baidu\.com\/s\/([A-Za-z0-9_-]{6,64})/i.exec(raw);
  if (pathMatch) {
    const shortId = pathMatch[1];
    const surl = shortId.startsWith('1') && shortId.length > 1 ? shortId.slice(1) : shortId;
    return { ok: true, shortId, surl, passcode: pwdMatch ? pwdMatch[1] : '' };
  }
  const qMatch = /[?&]surl=([A-Za-z0-9_-]{6,64})/i.exec(raw);
  if (qMatch) {
    const surl = qMatch[1];
    const shortId = surl.startsWith('1') ? surl : `1${surl}`;
    return { ok: true, shortId, surl, passcode: pwdMatch ? pwdMatch[1] : '' };
  }
  return { ok: false, shortId: '', surl: '', passcode: '' };
}

export class BaiduPanHttpProvider extends BaseNetdiskProvider {
  constructor({
    cookie = '',
    getCookie = null,
    bduss = '',
    stoken = '',
    bdstoken = '',
    baseUrl = BAIDU_DEFAULT_BASE_URL,
    pcsBaseUrl = BAIDU_DEFAULT_PCS_BASE_URL,
    httpClient = null,
    execFileFn = null,
    baiduPcsBin = '',
    timeoutMs = 15000,
    onCredentialRotated = null,
  } = {}) {
    super({ provider: 'baidu', httpClient, timeoutMs, onCredentialRotated });
    this._staticCookie = String(cookie || '').trim();
    this._staticBduss = String(bduss || '').trim();
    this._staticStoken = String(stoken || '').trim();
    this._cachedBdstoken = String(bdstoken || '').trim();
    this._getCookie = typeof getCookie === 'function' ? getCookie : null;
    this.baseUrl = trimTrailingSlash(baseUrl || BAIDU_DEFAULT_BASE_URL);
    this.pcsBaseUrl = trimTrailingSlash(pcsBaseUrl || BAIDU_DEFAULT_PCS_BASE_URL);
    this.execFileFn = typeof execFileFn === 'function' ? execFileFn : execFileAsync;
    this.baiduPcsBin = String(baiduPcsBin || process.env.BAIDUPCS_GO_BIN || '').trim();
  }

  getCapabilities() {
    return {
      ...super.getCapabilities(),
      uploadLocal: true,
    };
  }

  _resolveAuthMaterial() {
    let cookie = this._staticCookie;
    let bduss = this._staticBduss;
    let stoken = this._staticStoken;
    let bdstoken = this._cachedBdstoken;

    if (!cookie && !bduss && this._getCookie) {
      const raw = this._getCookie();
      if (raw && typeof raw === 'object') {
        cookie = String(raw.cookie || raw.baidu_cookie || '').trim();
        bduss = String(raw.bduss || raw.BDUSS || '').trim();
        stoken = String(raw.stoken || raw.STOKEN || '').trim();
        if (!bdstoken && raw.bdstoken) bdstoken = String(raw.bdstoken).trim();
      } else {
        cookie = String(raw || '').trim();
      }
    }

    const cookieMap = parseCookieMap(cookie);
    if (!bduss) bduss = String(cookieMap.get('BDUSS') || '').trim();
    if (!stoken) stoken = String(cookieMap.get('STOKEN') || '').trim();
    if (bduss && !cookieMap.has('BDUSS')) cookie = mergeCookieString(cookie, { BDUSS: bduss });
    if (stoken && !cookieMap.has('STOKEN')) cookie = mergeCookieString(cookie, { STOKEN: stoken });

    return { cookie: cookie.trim(), bduss, stoken, bdstoken };
  }

  hasCredential() {
    return Boolean(this._resolveAuthMaterial().bduss);
  }

  _buildUrl(base, endpointPath, query = {}) {
    const cleanPath = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
    const url = new URL(`${trimTrailingSlash(base)}${cleanPath}`);
    url.searchParams.set('clienttype', '0');
    url.searchParams.set('app_id', '250528');
    url.searchParams.set('web', '1');
    url.searchParams.set('channel', 'chunlei');
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async _requestJson(
    method,
    endpointPath,
    { base = this.baseUrl, query = {}, form = null, body = null, headers = {}, extraCookies = {}, timeoutMs } = {}
  ) {
    const auth = this._resolveAuthMaterial();
    if (!auth.bduss) return unconfiguredResult('baidu', '未配置百度网盘 BDUSS/STOKEN Cookie');
    const finalCookie = mergeCookieString(auth.cookie, extraCookies);
    const url = this._buildUrl(base, endpointPath, query);
    const reqHeaders = {
      Accept: 'application/json, text/plain, */*',
      Referer: `${this.baseUrl}/disk/main`,
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': DEFAULT_BROWSER_UA,
      Cookie: finalCookie,
      ...headers,
    };

    let reqBody = body;
    if (form && typeof form === 'object') {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(form)) {
        if (v !== undefined && v !== null) params.set(k, String(v));
      }
      reqBody = params.toString();
      if (!reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      }
    }

    try {
      const raw = await this.httpClient(url, {
        method,
        headers: reqHeaders,
        body: reqBody,
        timeoutMs: timeoutMs || this.timeoutMs,
      });
      const parsed = await readHttpResponse(raw);
      const payload = parsed.json;
      if (parsed.status === 401 || parsed.status === 403) {
        return { ok: false, code: 'AUTH_EXPIRED', mode: 'live_http', provider: 'baidu', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.errmsg || `百度鉴权失败 HTTP ${parsed.status}`) };
      }
      if (parsed.status === 429) {
        return { ok: false, code: 'RATE_LIMITED', mode: 'live_http', provider: 'baidu', http_status: 429, message: '百度接口触发频控 HTTP 429' };
      }
      if (!parsed.ok || !payload || typeof payload !== 'object') {
        return { ok: false, code: 'UPSTREAM_ERROR', mode: 'live_http', provider: 'baidu', http_status: parsed.status, message: sanitizeDiagnosticMessage(payload?.errmsg || `百度接口返回异常 HTTP ${parsed.status}`) };
      }
      const errno = Number(payload.errno ?? payload.error_code ?? 0);
      if (errno !== 0) {
        const isAuth = errno === -6 || errno === -9;
        return { ok: false, code: isAuth ? 'AUTH_EXPIRED' : 'BAIDU_API_ERROR', mode: 'live_http', provider: 'baidu', errno, http_status: parsed.status, message: sanitizeDiagnosticMessage(payload.errmsg || payload.show_msg || `百度接口错误 errno=${errno}`), data: payload };
      }
      return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', http_status: parsed.status, data: payload, setCookies: parsed.setCookies };
    } catch (err) {
      return { ok: false, code: 'NETWORK_ERROR', mode: 'live_http', provider: 'baidu', message: sanitizeDiagnosticMessage(err?.message || err || '百度网盘网络请求异常') };
    }
  }

  async _ensureBdstoken() {
    const auth = this._resolveAuthMaterial();
    if (auth.bdstoken) return auth.bdstoken;
    const res = await this._requestJson('GET', '/api/gettemplatevariable', {
      query: { fields: JSON.stringify(['bdstoken', 'token', 'uk']) },
    });
    if (res.ok && res.data?.result?.bdstoken) {
      this._cachedBdstoken = String(res.data.result.bdstoken).trim();
      return this._cachedBdstoken;
    }
    return '';
  }

  async checkAuthAndQuota() {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const res = await this._requestJson('GET', '/api/quota', { query: { checkfree: 1, checkexpire: 1 } });
    if (!res.ok) return res;
    const d = res.data || {};
    const total = Number(d.total || 0);
    const used = Number(d.used || 0);
    const free = Number(d.free ?? Math.max(0, total - used));
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', authenticated: true, total, used, free, total_capacity: total, use_capacity: used, free_capacity: free, expire: Boolean(d.expire) };
  }

  async listDir({ dir = '/', page = 1, num = 100, order = 'time', desc = 1 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const res = await this._requestJson('GET', '/api/list', {
      query: { dir: String(dir || '/'), page: Math.max(1, Number(page || 1)), num: Math.max(1, Math.min(200, Number(num || 100))), order, desc: Number(desc ? 1 : 0) },
    });
    if (!res.ok) return res;
    const files = Array.isArray(res.data?.list) ? res.data.list : [];
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'baidu',
      dir: String(dir || '/'),
      files: files.map((f) => ({
        fs_id: f.fs_id,
        fid: String(f.fs_id || f.path || ''),
        path: String(f.path || ''),
        file_name: String(f.server_filename || ''),
        server_filename: String(f.server_filename || ''),
        dir: Number(f.isdir || 0) === 1,
        isdir: Number(f.isdir || 0) === 1,
        size: Number(f.size || 0),
        md5: String(f.md5 || ''),
      })),
    };
  }

  async ensureDir({ dir = '/HeyangPan_Archive', dirName = '' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const rawDir = String(dirName || dir || '/HeyangPan_Archive').trim();
    const cleanDir = `/${rawDir.replace(/^\/+|\/+$/g, '')}`;
    const bdstoken = await this._ensureBdstoken();
    const res = await this._requestJson('POST', '/api/create', {
      query: { a: 'commit', ...(bdstoken ? { bdstoken } : {}) },
      form: { path: cleanDir, isdir: '1', size: '0', block_list: '[]', rtype: '0' },
    });
    if (!res.ok && res.errno !== -8) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', dir: cleanDir, path: String(res.data?.path || cleanDir), fs_id: res.data?.fs_id ?? '', created: res.ok };
  }

  async deleteFiles({ paths = [], fileIds = [] } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const rawList = Array.isArray(paths) && paths.length > 0 ? paths : fileIds;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).map((x) => String(x || '').trim()).filter(Boolean);
    if (list.length === 0) return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', deleted_paths: [], skipped: true };
    const bdstoken = await this._ensureBdstoken();
    const res = await this._requestJson('POST', '/api/filemanager', {
      query: { opera: 'delete', async: 2, onnest: 'fail', ...(bdstoken ? { bdstoken } : {}) },
      form: { filelist: JSON.stringify(list) },
    });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', deleted_paths: list, taskid: res.data?.taskid ?? null };
  }

  async renameFile({ path: filePath, fileName } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const safePath = String(filePath || '').trim();
    const safeName = String(fileName || '').trim();
    if (!safePath || !safeName) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'baidu', message: 'path 与 fileName 不能为空' };
    const bdstoken = await this._ensureBdstoken();
    const res = await this._requestJson('POST', '/api/filemanager', {
      query: { opera: 'rename', async: 2, onnest: 'fail', ...(bdstoken ? { bdstoken } : {}) },
      form: { filelist: JSON.stringify([{ path: safePath, newname: safeName }]) },
    });
    if (!res.ok) return res;
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', path: safePath, file_name: safeName };
  }

  async transferShareUrl({ shareUrl, passcode = '', toDir = '/HeyangPan_Temp' } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const parsed = parseBaiduShareUrl(shareUrl);
    if (!parsed.ok) return { ok: false, code: 'INVALID_SHARE_URL', mode: 'live_http', provider: 'baidu', message: '无效的百度网盘分享链接' };

    const bdstoken = await this._ensureBdstoken();
    const effectivePwd = String(passcode || parsed.passcode || '').trim();
    const extraCookies = {};

    if (effectivePwd) {
      const verifyRes = await this._requestJson('POST', '/share/verify', {
        query: { surl: parsed.surl, t: Date.now(), ...(bdstoken ? { bdstoken } : {}) },
        headers: { Referer: `${this.baseUrl}/share/init?surl=${parsed.surl}` },
        form: { pwd: effectivePwd, vcode: '', vcode_str: '' },
      });
      if (!verifyRes.ok) return verifyRes;
      let bdclnd = '';
      for (const sc of verifyRes.setCookies || []) {
        const m = /(?:^|;\s*)BDCLND=([^;]+)/i.exec(sc);
        if (m) {
          bdclnd = m[1].trim();
          break;
        }
      }
      if (!bdclnd && verifyRes.data?.randsk) bdclnd = encodeURIComponent(String(verifyRes.data.randsk));
      if (bdclnd) extraCookies.BDCLND = bdclnd;
    }

    const listRes = await this._requestJson('GET', '/share/list', {
      query: { shorturl: parsed.surl, root: 1, page: 1, num: 100 },
      headers: { Referer: `${this.baseUrl}/s/${parsed.shortId}` },
      extraCookies,
    });
    if (!listRes.ok) return listRes;

    const shareId = String(listRes.data?.share_id || listRes.data?.shareid || '').trim();
    const uk = String(listRes.data?.uk || listRes.data?.share_uk || '').trim();
    const items = Array.isArray(listRes.data?.list) ? listRes.data.list : [];
    const fsIds = items.map((it) => it.fs_id).filter((id) => id !== undefined && id !== null);
    if (!shareId || !uk || fsIds.length === 0) {
      return { ok: false, code: 'BAIDU_SHARE_DETAIL_INCOMPLETE', mode: 'live_http', provider: 'baidu', message: '百度分享页未返回完整文件清单' };
    }

    const targetDir = String(toDir || '/HeyangPan_Temp').trim() || '/HeyangPan_Temp';
    const transferRes = await this._requestJson('POST', '/share/transfer', {
      query: { shareid: shareId, from: uk, ondup: 'newcopy', async: 1, ...(bdstoken ? { bdstoken } : {}) },
      headers: { Referer: `${this.baseUrl}/s/${parsed.shortId}` },
      extraCookies,
      form: { fsidlist: JSON.stringify(fsIds), path: targetDir },
    });
    if (!transferRes.ok) return transferRes;

    const transferredList = Array.isArray(transferRes.data?.extra?.list) ? transferRes.data.extra.list : [];
    const savedFsIds = transferredList.map((it) => it.to_fs_id ?? it.fs_id).filter((id) => id !== undefined && id !== null);
    const savedPaths = transferredList.map((it) => String(it.to || '')).filter(Boolean);

    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      provider: 'baidu',
      surl: parsed.surl,
      share_id: shareId,
      uk,
      to_dir: targetDir,
      source_fs_ids: fsIds,
      saved_fids: savedFsIds.length > 0 ? savedFsIds : fsIds,
      saved_fs_ids: savedFsIds.length > 0 ? savedFsIds : fsIds,
      saved_paths: savedPaths,
    };
  }

  async createShareLink({ fsIds = [], fids = [], pwd = '', passcode = '', period = 0 } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const rawList = Array.isArray(fsIds) && fsIds.length > 0 ? fsIds : fids;
    const list = (Array.isArray(rawList) ? rawList : [rawList]).filter((id) => id !== undefined && id !== null && id !== '');
    if (list.length === 0) return { ok: false, code: 'BAD_REQUEST', mode: 'live_http', provider: 'baidu', message: 'fsIds 不能为空' };

    const bdstoken = await this._ensureBdstoken();
    const rawPwd = pwd !== '' ? pwd : passcode;
    const effectivePwd = rawPwd === null ? '' : String(rawPwd || generatePasscode4()).trim().slice(0, 4);
    const res = await this._requestJson('POST', '/share/set', {
      query: { ...(bdstoken ? { bdstoken } : {}) },
      form: {
        fid_list: JSON.stringify(list),
        schannel: effectivePwd ? '4' : '0',
        channel_list: '[]',
        period: String(Number(period || 0)),
        ...(effectivePwd ? { pwd: effectivePwd } : {}),
      },
    });
    if (!res.ok) return res;
    const d = res.data || {};
    const shareUrl = String(d.link || d.shorturl || '').trim();
    if (!shareUrl) return { ok: false, code: 'BAIDU_SHARE_URL_MISSING', mode: 'live_http', provider: 'baidu', message: '百度未返回有效分享链接' };
    return { ok: true, code: 'OK', mode: 'live_http', provider: 'baidu', share_id: d.shareid ?? d.share_id ?? '', share_url: shareUrl, passcode: String(d.pwd || effectivePwd || ''), period: Number(period || 0) };
  }

  async uploadLocalFile({ localPath, remoteDir = '/HeyangPan_Archive', baiduPcsBin = '', preferHttp = false, onProgress = null } = {}) {
    if (!this.hasCredential()) return unconfiguredResult('baidu');
    const targetPath = String(localPath || '').trim();
    if (!targetPath || !fs.existsSync(targetPath)) {
      return { ok: false, code: 'FILE_NOT_FOUND', mode: 'live_http', provider: 'baidu', message: `待上传本地文件不存在: ${targetPath}` };
    }
    const cleanRemoteDir = `/${String(remoteDir || '/HeyangPan_Archive').replace(/^\/+|\/+$/g, '')}`;
    const fileName = path.basename(targetPath);
    const remoteFilePath = `${cleanRemoteDir}/${fileName}`;

    const explicitBin = String(baiduPcsBin || this.baiduPcsBin || '').trim();
    if (!preferHttp && explicitBin) {
      try {
        const execRes = await this.execFileFn(explicitBin, ['upload', targetPath, cleanRemoteDir], {
          shell: false,
          windowsHide: true,
          timeout: 300000,
        });
        if (onProgress) onProgress({ percent: 100 });
        return {
          ok: true,
          code: 'OK',
          mode: 'baidupcs_go',
          engine: 'BaiduPCS-Go',
          provider: 'baidu',
          local_path: targetPath,
          remote_dir: cleanRemoteDir,
          remote_path: remoteFilePath,
          file_name: fileName,
          stdout_summary: sanitizeDiagnosticMessage(execRes?.stdout || ''),
        };
      } catch (err) {
        if (err?.code !== 'ENOENT' && !/ENOENT|not recognized|cannot find/i.test(String(err?.message || ''))) {
          return { ok: false, code: 'BAIDUPCS_UPLOAD_FAILED', mode: 'baidupcs_go', provider: 'baidu', message: sanitizeDiagnosticMessage(err?.stderr || err?.message) };
        }
      }
    }

    const stat = fs.statSync(targetPath);
    const size = stat.size;
    const chunkSize = 4 * 1024 * 1024;
    const totalParts = Math.max(1, Math.ceil(size / chunkSize));
    const blockMd5List = [];

    for (let i = 0; i < totalParts; i++) {
      const offset = i * chunkSize;
      const len = Math.min(chunkSize, Math.max(0, size - offset));
      const buf = len > 0 ? readFileSlice(targetPath, offset, len) : Buffer.alloc(0);
      blockMd5List.push(crypto.createHash('md5').update(buf).digest('hex'));
    }

    const bdstoken = await this._ensureBdstoken();
    const preRes = await this._requestJson('POST', '/api/precreate', {
      query: { ...(bdstoken ? { bdstoken } : {}) },
      form: { path: remoteFilePath, size: String(size), isdir: '0', autoinit: '1', rtype: '1', block_list: JSON.stringify(blockMd5List) },
    });
    if (!preRes.ok) return preRes;

    if (Number(preRes.data?.return_type || 0) === 2) {
      if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
      return { ok: true, code: 'OK', mode: 'live_http', engine: 'baidu_http_pcs', provider: 'baidu', rapid_upload: true, fs_id: preRes.data?.info?.fs_id ?? preRes.data?.fs_id ?? '', fid: String(preRes.data?.info?.fs_id ?? preRes.data?.fs_id ?? ''), remote_path: String(preRes.data?.info?.path || remoteFilePath), file_name: fileName, size, parts_count: totalParts };
    }

    const uploadId = String(preRes.data?.uploadid || '').trim();
    if (!uploadId) return { ok: false, code: 'BAIDU_PRECREATE_NO_UPLOADID', mode: 'live_http', provider: 'baidu', message: '百度 /api/precreate 未返回 uploadid' };

    const auth = this._resolveAuthMaterial();
    const uploadedMd5s = [];
    let uploadedBytes = 0;
    for (let partseq = 0; partseq < totalParts; partseq++) {
      const offset = partseq * chunkSize;
      const len = Math.min(chunkSize, Math.max(0, size - offset));
      const chunkBuf = len > 0 ? readFileSlice(targetPath, offset, len) : Buffer.alloc(0);

      const superUrl = new URL(`${this.pcsBaseUrl}/rest/2.0/pcs/superfile2`);
      superUrl.searchParams.set('method', 'upload');
      superUrl.searchParams.set('app_id', '250528');
      superUrl.searchParams.set('type', 'tmpfile');
      superUrl.searchParams.set('path', remoteFilePath);
      superUrl.searchParams.set('uploadid', uploadId);
      superUrl.searchParams.set('partseq', String(partseq));

      const partRaw = await this.httpClient(superUrl.toString(), {
        method: 'POST',
        headers: { Cookie: auth.cookie, 'User-Agent': DEFAULT_BROWSER_UA, 'Content-Type': 'application/octet-stream' },
        body: chunkBuf,
        timeoutMs: Math.max(this.timeoutMs, 60000),
      });
      const partParsed = await readHttpResponse(partRaw);
      if (!partParsed.ok || (partParsed.json && Number(partParsed.json.error_code ?? 0) !== 0)) {
        return { ok: false, code: 'UPLOAD_PART_FAILED', mode: 'live_http', provider: 'baidu', partseq, http_status: partParsed.status, message: sanitizeDiagnosticMessage(partParsed.json?.error_msg || `百度分片 ${partseq} 失败`) };
      }
      uploadedMd5s.push(String(partParsed.json?.md5 || blockMd5List[partseq]));
      uploadedBytes += chunkBuf.length;
      if (onProgress) onProgress({ uploadedBytes, totalBytes: size, percent: size > 0 ? Math.min(99, Math.round((uploadedBytes / size) * 100)) : 99 });
    }

    const createRes = await this._requestJson('POST', '/api/create', {
      query: { ...(bdstoken ? { bdstoken } : {}) },
      form: { path: remoteFilePath, size: String(size), isdir: '0', rtype: '1', uploadid: uploadId, block_list: JSON.stringify(uploadedMd5s) },
    });
    if (!createRes.ok) return createRes;
    if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
    return {
      ok: true,
      code: 'OK',
      mode: 'live_http',
      engine: 'baidu_http_pcs',
      provider: 'baidu',
      rapid_upload: false,
      fs_id: createRes.data?.fs_id ?? '',
      fid: String(createRes.data?.fs_id ?? ''),
      remote_path: String(createRes.data?.path || remoteFilePath),
      file_name: fileName,
      md5: String(createRes.data?.md5 || ''),
      size: Number(createRes.data?.size || size),
      parts_count: totalParts,
    };
  }
}
