/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【禾杨云盘工坊后端全量自动化测试套件 (tests/backend.test.mjs)】
 * 覆盖：SQLite WAL 9 表初始化、AES-256-GCM 凭据保险箱、13 盘免登录测活与反假绿灯、
 * 商用合规过滤、Pan-Relay 分层 SWRR + 容量熔断 + 401/429 自动故障切换、
 * 本地全品类扫描/广告清洗/原生 ZIP/FFmpeg PATH 探测、SyncPan 资料库导入导出/补链/OPC 交接、
 * 四重私密隔离舱（独立库/非 loopback 403/手动解锁/禁分享禁商业同步）、
 * 任务队列状态流转、真 AI Agent（原生 tools + <escape> 剥离 + JSON ReAct 降级）、
 * 双前缀 HTTP (/api & /api/pan-workbench)、Web Fetch 桥接与 SSE 实时广播。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { EventEmitter } from 'node:events';
import { PanDatabase } from '../server/db/database.mjs';
import {
  computeFileHashes,
  createRemoteChunkReader,
  isCloudAdFileName,
  streamComputeSourceHashes,
  truncateNameByUtf8Bytes,
} from '../server/cloud/base.mjs';
import { CredentialVault, maskSecret, redactSensitiveObject } from '../server/cloud/vault.mjs';
import {
  buildShareDedupeKeys,
  canonicalizeShareUrl,
  detectNetdiskProvider,
  extractLinksFromText,
  parseShareUrlMultiDisk,
  probeShareLinkMultiDisk,
} from '../server/cloud/link-checker.mjs';
import { PROVIDER_MATRIX } from '../server/cloud/registry.mjs';
import { QUARK_ALT_CLIENT_DOWNLOAD_UA, QUARK_CLIENT_DOWNLOAD_UA, QuarkPanHttpProvider } from '../server/cloud/quark.mjs';
import { BAIDU_DLINK_OFFICIAL_UA, BaiduPanHttpProvider, BAIDU_NETDISK_DOWNLOAD_UA } from '../server/cloud/baidu.mjs';
import { UcPanHttpProvider } from '../server/cloud/uc.mjs';
import {
  ALIYUN_DEFAULT_API_BASE_URL,
  ALIYUN_DEFAULT_AUTH_BASE_URL,
  AliyunPanHttpProvider,
  computeAliyunProofRange,
  encodeAliyunProofCode,
} from '../server/cloud/aliyun.mjs';
import { XunleiPanHttpProvider, computeXunleiCaptchaSign, signAliyunOssV1Request } from '../server/cloud/xunlei.mjs';
import { CaiyunPanHttpProvider, computeCaiyunMcloudSign } from '../server/cloud/caiyun.mjs';
import {
  GoogleDriveColdBackupProvider,
  buildGoogleServiceAccountJwt,
  detectRcloneBinary,
  parseRcloneAuthorizeOutput,
  writeRcloneDriveConfig,
} from '../server/cloud/google-drive.mjs';
import {
  BrowserLoginManager,
  detectLocalBrowser,
  extractCustomSiteCookies,
  extractProviderCredential,
  PROVIDER_LOGIN_GUIDES,
} from '../server/cloud/browser-login.mjs';
import { CrossDiskBridgeEngine, computeBridgeCacheLimit } from '../server/relay/cross-disk-bridge.mjs';
import { filterCompliantItems } from '../server/relay/compliance-filter.mjs';
import {
  SearchGateway,
  decodeAspUnicodeEscape,
  decodeHtmlBuffer,
  detectWafRateLimitError,
  encodeAspUnicodeEscape,
  encodeKeywordForCharset,
  extractCandidateDetailUrls,
  extractDateFromText,
  extractNextSearchPageUrl,
  extractSizeFromText,
  extractTotalCountHint,
  inferSearchUrlTemplate,
  parseCustomHtmlSearchResults,
  parsePanRelayRecord,
  parseSizeTextToBytes,
  parseTelegramChannelList,
  sanitizeHtmlForFallback,
  stripHtmlTags,
} from '../server/relay/search-gateway.mjs';
import {
  CloudFileManager,
  buildBatchRenamePreview,
  detectSystemProtectedEntry,
  getPinyinInitial,
} from '../server/cloud/file-manager.mjs';
import { LibraryStore, buildOwnedSourceFingerprint } from '../server/library/store.mjs';
import { detectLanIpv4Addresses, generateQrSvg } from '../server/system/remote-access.mjs';
import { computeDingtalkSign, computeFeishuSign } from '../server/notify/notifier.mjs';
import { buildMcpTools } from '../hosts/mcp/server.mjs';
import { AccountPoolManager } from '../server/relay/pool.mjs';
import { TaskQueueManager } from '../server/tasks/queue.mjs';
import {
  assertSafeLocalDeleteTarget,
  captureLocalTargetSnapshot,
  checkLocalTargetStability,
  cleanLocalAdFiles,
  createZipArchive,
  detectFfmpegTools,
  extractSeriesBaseName,
  findConflictingActiveTaskPath,
  inferArchiveFolderName,
  isIncompleteDownloadFile,
  safeDeleteVerifiedLocalSource,
  scanLocalTarget,
} from '../server/media/processor.mjs';
import { PersonalIsolationVault, isLoopbackAddress } from '../server/isolation/personal-vault.mjs';
import { sanitizeModelOutput, parseReactToolCall, shouldPreferReactMode } from '../server/agent/runtime.mjs';
import {
  createPanWorkbenchRuntime,
  createPanWorkbenchServer,
  handlePanWorkbenchRequest,
} from '../server/http-server.mjs';

function makeTempDir(prefix = 'heyang-pan-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mockJsonRes(payload, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    async text() {
      return typeof payload === 'string' ? payload : JSON.stringify(payload);
    },
    async json() {
      return payload;
    },
  };
}

test('1. SQLite WAL 主库初始化 9 张核心表与偏好持久化', () => {
  const tmp = makeTempDir();
  const db = new PanDatabase({ dataDir: tmp });
  try {
    const tables = db.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => r.name);
    for (const required of [
      'preferences',
      'search_sources',
      'pool_accounts',
      'library_items',
      'library_links',
      'tasks',
      'agent_sessions',
      'agent_messages',
      'audit_logs',
    ]) {
      assert.ok(tables.includes(required), `缺少核心表: ${required}`);
    }
    const mode = db.db.prepare('PRAGMA journal_mode').get();
    assert.equal(String(mode.journal_mode).toLowerCase(), 'wal');

    const prefs = db.updatePreferences({ skin: 'depot', theme: 'light' });
    assert.equal(prefs.skin, 'depot');
    assert.equal(prefs.theme, 'light');
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. AES-256-GCM 凭据保险箱加解密、防篡改与脱敏', () => {
  const tmp = makeTempDir();
  try {
    const vault = new CredentialVault({ dataDir: tmp });
    assert.ok(fs.existsSync(path.join(tmp, '.master.key')), '主密钥应持久化至用户数据目录');

    const secretObj = { cookie: '__pus=secret_demo_token_123456; __puus=abcdef987654' };
    const enc = vault.encrypt(secretObj);
    assert.ok(enc.startsWith('hyv1:'));
    assert.ok(!enc.includes('secret_demo_token'), '密文绝不能包含明文');

    // 重新实例化验证主密钥持久化可解
    const vault2 = new CredentialVault({ dataDir: tmp });
    const dec = vault2.decryptJsonOrString(enc);
    assert.deepEqual(dec, secretObj);

    // 篡改密文必须抛出校验失败
    const tampered = `${enc.slice(0, -4)}AAAA`;
    assert.throws(() => vault2.decrypt(tampered));

    assert.ok(maskSecret('BDUSS=1234567890abcdef').includes('••••'));
    const redacted = redactSensitiveObject({ cookie: 'abc=123', safeName: 'ok' });
    assert.equal(redacted.cookie, '[REDACTED]');
    assert.equal(redacted.safeName, 'ok');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. 13 网盘链接识别、混排文本提取与免登录反假绿灯测活', async () => {
  assert.equal(detectNetdiskProvider('https://pan.quark.cn/s/abc12345'), 'quark');
  assert.equal(detectNetdiskProvider('https://pan.baidu.com/s/1abc12345?pwd=xy89'), 'baidu');
  assert.equal(detectNetdiskProvider('https://drive.uc.cn/s/uc123456'), 'uc');
  assert.equal(detectNetdiskProvider('https://pan.xunlei.com/s/xl123456'), 'xunlei');
  assert.equal(detectNetdiskProvider('https://www.alipan.com/s/ali12345'), 'aliyun');
  assert.equal(detectNetdiskProvider('https://yun.139.com/shareweb/#/w/i/cy123456'), 'caiyun');
  assert.equal(detectNetdiskProvider('https://www.123pan.com/s/p123456'), '123pan');
  assert.equal(detectNetdiskProvider('https://wwa.lanzouw.com/i123456'), 'lanzou');
  assert.equal(detectNetdiskProvider('https://cloud.189.cn/t/ty123456'), 'tianyi');
  assert.equal(detectNetdiskProvider('https://115.com/s/sw123456'), '115');
  assert.equal(detectNetdiskProvider('https://guangyapan.com/s/gy123456'), 'guangya');
  assert.equal(detectNetdiskProvider('https://pan.wkbrowser.com/s/wk123456'), 'wukong');

  const extracted = extractLinksFromText(
    'Python 办公自动化课件\n夸克：https://pan.quark.cn/s/demo8888 提取码：ab12\n蓝奏：https://wwa.lanzouw.com/i999999 密码：8899'
  );
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0].provider, 'quark');
  assert.equal(extracted[0].passcode, 'ab12');
  assert.equal(extracted[1].provider, 'lanzou');
  assert.equal(extracted[1].passcode, '8899');

  // 429 频控严禁假绿灯，必须返回 status='unknown', alive=null
  const rateLimited = await probeShareLinkMultiDisk('https://pan.quark.cn/s/demo1111', {
    httpClient: async () => mockJsonRes({ message: 'too many requests' }, 429),
  });
  assert.equal(rateLimited.status, 'unknown');
  assert.equal(rateLimited.alive, null);

  // 夸克匿名 stoken 存活判定
  const aliveRes = await probeShareLinkMultiDisk('https://pan.quark.cn/s/demo2222', {
    httpClient: async () => mockJsonRes({ code: 0, data: { stoken: 'ok_token', title: '测试课件' } }, 200),
  });
  assert.equal(aliveRes.status, 'alive');
  assert.equal(aliveRes.alive, true);

  // 8+1+扩展网盘能力矩阵不虚标
  const qMeta = PROVIDER_MATRIX.find((p) => p.id === 'quark');
  const gMeta = PROVIDER_MATRIX.find((p) => p.id === 'google_drive');
  const lMeta = PROVIDER_MATRIX.find((p) => p.id === 'lanzou');
  assert.ok(qMeta.capabilities.includes('direct_upload'));
  assert.ok(gMeta.capabilities.includes('cold_backup'));
  assert.deepEqual(lMeta.capabilities, ['link_check_only']);
});

test('4. 商用合规守门员默认拦截涉黄/低俗与盗版词条并统计 filteredOutCount', () => {
  const res = filterCompliantItems([
    { title: '2026 Python 数据分析公开课课件与PPT' },
    { title: '某院线新片 HDTC 枪版盗摄流出' },
    { title: '某成人视频无码合集' },
    { title: '办公软件自定义屏蔽测试词资料' },
  ], {
    enabled: true,
    blockAdult: true,
    blockPiracy: true,
    customKeywords: ['自定义屏蔽测试词'],
  });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].title, '2026 Python 数据分析公开课课件与PPT');
  assert.equal(res.filteredOutCount, 3);
});

test('5. 号池分层 SWRR、容量熔断与 401/429 自动故障切换', async () => {
  const tmp = makeTempDir();
  const db = new PanDatabase({ dataDir: tmp });
  const vault = new CredentialVault({ dataDir: tmp });
  try {
    const calledAccounts = [];
    const pool = new AccountPoolManager({
      db,
      vault,
      providerFactory: ({ account }) => ({
        async ensureDir() {
          calledAccounts.push(account.name);
          if (account.name === '夸克1号-失效') {
            return { ok: false, code: 'AUTH_EXPIRED', message: 'Cookie 已过期 401' };
          }
          return { ok: true, fid: 'dir_temp_01' };
        },
        async transferShareUrl() {
          return { ok: true, saved_fids: ['fid_saved_1'], share_title: 'Python 课件', cleaned_ad_fids: ['ad_1'] };
        },
        async createShareLink() {
          return { ok: true, share_url: 'https://pan.quark.cn/s/newrelayed99', passcode: 'hy66' };
        },
        async listDir() {
          return { ok: true, files: [] };
        },
        async deleteFiles() {
          return { ok: true, deleted_fids: [] };
        },
        async checkAuthAndQuota() {
          return { ok: true, total: 100 * 1024 ** 3, used: 98 * 1024 ** 3, free: 2 * 1024 ** 3 };
        },
      }),
    });

    // 账号 A：高权重但 401 失效
    const a1 = pool.createAccount({
      provider: 'quark',
      name: '夸克1号-失效',
      tier: 1,
      weight: 30,
      credential: '__pus=expired_mock',
      quotaTotalBytes: 100 * 1024 ** 3,
      quotaFreeBytes: 60 * 1024 ** 3,
    });
    // 账号 B：剩余仅 2GiB (<5GiB 严格容量熔断)
    const a2 = pool.createAccount({
      provider: 'quark',
      name: '夸克2号-低空间',
      tier: 1,
      weight: 20,
      credential: '__pus=lowspace_mock',
      quotaTotalBytes: 100 * 1024 ** 3,
      quotaFreeBytes: 2 * 1024 ** 3,
    });
    // 账号 C：Tier 2 健康备用号
    const a3 = pool.createAccount({
      provider: 'quark',
      name: '夸克3号-健康',
      tier: 2,
      weight: 10,
      credential: '__pus=healthy_mock',
      quotaTotalBytes: 200 * 1024 ** 3,
      quotaFreeBytes: 120 * 1024 ** 3,
    });

    // 验证 API 返回严格脱敏
    const listed = pool.listAccounts();
    assert.ok(listed.every((a) => !('credential' in a) && !('credential_enc' in a)));
    assert.equal(listed.length, 3);

    // 转存应自动跳过低空间 B，遇 A 401 后熔断 A 并自动切到 C 成功出链
    const relayed = await pool.relayShareUrl({
      shareUrl: 'https://pan.quark.cn/s/src99999',
      title: 'Python 课件',
    });
    assert.equal(relayed.ok, true);
    assert.equal(relayed.accountId, a3.id);
    assert.equal(relayed.shareUrl, 'https://pan.quark.cn/s/newrelayed99');
    assert.equal(relayed.cleanedAdCount, 1);

    // 验证 A 已被熔断标记
    const a1After = pool.getAccount(a1.id);
    assert.equal(a1After.circuitOpen, true);
    assert.ok(a2.quotaFreeBytes < 5 * 1024 ** 3);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. 本地全品类扫描、广告安全清洗、纯原生 ZIP 归档与 FFmpeg PATH 探测', async () => {
  const tmp = makeTempDir();
  try {
    const courseDir = path.join(tmp, 'AI自动化课件合集');
    fs.mkdirSync(courseDir, { recursive: true });
    fs.writeFileSync(path.join(courseDir, '第1讲_介绍.pptx'), 'fake pptx content');
    fs.writeFileSync(path.join(courseDir, '讲义手册.pdf'), '%PDF-1.4\nhello');
    fs.writeFileSync(path.join(courseDir, '01_ep1.mp4'), 'video1');
    fs.writeFileSync(path.join(courseDir, '02_ep2.mp4'), 'video2');
    fs.writeFileSync(path.join(courseDir, '免责声明.txt'), 'ad text');
    fs.writeFileSync(path.join(courseDir, '更多资源.txt'), 'ad text 2');
    fs.writeFileSync(path.join(courseDir, '广告海报.png'), 'ad img');

    const scan = scanLocalTarget(courseDir);
    assert.equal(scan.totalFiles, 7);
    assert.equal(scan.primaryCategory, 'courseware');
    assert.equal(scan.adCandidates.length, 3);
    assert.equal(scan.videoSeriesGroups.length, 1);
    assert.equal(scan.videoSeriesGroups[0].episodeCount, 2);

    const cleaned = cleanLocalAdFiles({ targetPath: courseDir, mode: 'quarantine' });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.cleanedCount, 3);
    assert.ok(!fs.existsSync(path.join(courseDir, '免责声明.txt')));
    assert.ok(fs.existsSync(cleaned.trashDir));

    const zipRes = createZipArchive({ sourcePath: courseDir, outputZipPath: path.join(tmp, 'out.zip') });
    assert.equal(zipRes.ok, true);
    assert.equal(zipRes.entryCount, 4);
    const zipHead = fs.readFileSync(zipRes.outputZipPath).subarray(0, 4);
    assert.equal(zipHead.readUInt32LE(0), 0x04034b50, '必须是合法 PKZIP 头');

    const ff = await detectFfmpegTools();
    assert.equal(typeof ff.ffmpeg.installed, 'boolean');
    assert.equal(typeof ff.ffprobe.installed, 'boolean');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. 四重安全私密隔离舱：物理独立库、非 loopback 403、手动解锁、严禁外发', () => {
  const tmp = makeTempDir();
  const iso = new PersonalIsolationVault({ dataDir: tmp, deployMode: 'local' });
  try {
    assert.ok(fs.existsSync(path.join(tmp, 'personal-vault.db')), '必须存在独立 personal-vault.db');

    // 1. 非 loopback 与伪造 X-Forwarded-For 一律 403
    assert.equal(isLoopbackAddress('192.168.1.50', {}), false);
    assert.equal(isLoopbackAddress('127.0.0.1', { 'x-forwarded-for': '8.8.8.8' }), false);
    const deniedRemote = iso.assertAccessAllowed({ remoteAddress: '10.0.0.8', headers: {} });
    assert.equal(deniedRemote.ok, false);
    assert.equal(deniedRemote.status, 403);

    // server 模式强制 403
    const deniedServer = iso.assertAccessAllowed({ remoteAddress: '127.0.0.1', headers: {}, deployMode: 'server' });
    assert.equal(deniedServer.ok, false);
    assert.equal(deniedServer.status, 403);

    // 2. 默认锁定，读/写必须返回 423
    assert.equal(iso.listItems().status, 423);
    assert.equal(iso.addItem({ title: '私人收藏' }).status, 423);

    // 3. 手动解锁后可读写
    const u = iso.unlock({ setPasscode: '2468' });
    assert.equal(u.ok, true);

    // 4. 代码级硬拦截公开分享与商业同步
    const blockedShare = iso.addItem({ title: '越界测试', createShare: true });
    assert.equal(blockedShare.ok, false);
    assert.equal(blockedShare.status, 403);
    assert.equal(iso.createPublicShareLink().status, 403);

    const added = iso.addItem({ title: '个人私有档案', notes: '仅本机保存' });
    assert.equal(added.ok, true);
    assert.equal(added.item.privateOnly, true);
    assert.equal(added.item.shareForbidden, true);

    // 复锁后再次拒绝访问，错口令返回 401
    iso.lock();
    assert.equal(iso.listItems().status, 423);
    assert.equal(iso.unlock({ passcode: 'wrong' }).status, 401);
    assert.equal(iso.unlock({ passcode: '2468' }).ok, true);
  } finally {
    iso.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('8. 真 AI Agent 工具调度（Magpie 直通 ReAct + BYOK 400/静默丢 tools 双重降级 + <escape>/<badge> 剥离 + 隔离舱隔离）', async () => {
  const tmp = makeTempDir();
  // 1) 伪标签剥离（含 <think> / <escape> / <badge> / <row>/<grid>/<box>/<title>）与 ReAct 平衡 JSON 提取
  const cleaned = sanitizeModelOutput(
    '<think>先查号池</think><row align="center"><badge color="warning">提示</badge><box padding={2}><escape>{"tool":"pool_overview","arguments":{}}</escape></box></row>'
  );
  assert.equal(cleaned.thinking, '先查号池');
  assert.ok(!/<(badge|escape|row|box)/i.test(cleaned.content));
  const parsedReact = parseReactToolCall(cleaned.content, ['pool_overview']);
  assert.equal(parsedReact.name, 'pool_overview');

  // 2) 场景 A：Magpie 预设直接走 ReAct 内联工具模式（免首轮空跑，100% 绕过 Magpie 静默丢弃 tools）
  let magpieCalls = 0;
  const mockMagpieHttp = async (url, opts) => {
    if (url.endsWith('/models')) {
      return mockJsonRes({ data: [{ id: 'gptfree-pool/gpt-6-luna' }] }, 200);
    }
    const reqBody = JSON.parse(opts.body);
    magpieCalls++;
    assert.equal(reqBody.tools, undefined, 'Magpie 免费池应直接走 ReAct 不依赖易被静默丢弃的 tools 字段');
    assert.ok(reqBody.messages[0].content.includes('pool_overview'), 'system prompt 应内联真实工具清单');
    if (magpieCalls === 1) {
      return mockJsonRes({
        choices: [{ message: { role: 'assistant', content: '<escape>{"tool":"pool_overview","arguments":{}}</escape>' } }],
      });
    }
    const lastUser = reqBody.messages[reqBody.messages.length - 1].content;
    assert.ok(lastUser.includes('providers') && lastUser.includes('quark'), '必须把真实 pool_overview 结果回传模型');
    return mockJsonRes({
      choices: [{ message: { role: 'assistant', content: '<badge color="success">正常</badge> 已巡检全部 8+1 网盘号池。' } }],
    });
  };

  const runtime = createPanWorkbenchRuntime({ dataDir: tmp, httpClient: mockMagpieHttp });
  const sseEvents = [];
  runtime.eventBus.on('agent.event', (e) => sseEvents.push(e));

  try {
    const toolNames = runtime.agent.getToolSpecs().map((t) => t.name);
    assert.ok(toolNames.length >= 15);
    assert.ok(!toolNames.some((n) => /isolation|personal|vault/i.test(n)), 'Agent 严禁暴露隔离舱工具');

    // 严格锁模契约：使用已知纯文本池模型前先显式选定并保存模型
    runtime.agent.updateConfig({ providerPreset: 'magpie', model: 'gptfree-pool/gpt-6-luna' });
    const chatRes = await runtime.agent.chat({ message: '调用 pool_overview 工具查看号池总览' });
    assert.equal(chatRes.ok, true);
    assert.equal(chatRes.mode, 'react_json_fallback');
    assert.equal(chatRes.trace.length, 1);
    assert.equal(chatRes.trace[0].toolName, 'pool_overview');
    assert.equal(chatRes.answer, '正常 已巡检全部 8+1 网盘号池。');
    assert.ok(!chatRes.answer.includes('<badge'), '最终答案必须剥离 <badge> 伪标签');

    const eventTypes = new Set(sseEvents.map((e) => e.type));
    assert.ok(eventTypes.has('thinking'));
    assert.ok(eventTypes.has('tool_call'));
    assert.ok(eventTypes.has('tool_result'));
    assert.ok(eventTypes.has('answer'));
  } finally {
    runtime.close();
  }

  // 3) 场景 B：BYOK 网关 HTTP 200 但静默丢弃 tools（回复“暂不可调用/未提供工具”）-> 自动降级 ReAct 并真调工具
  const tmp2 = makeTempDir();
  let silentCalls = 0;
  const mockSilentDropHttp = async (_url, opts) => {
    const reqBody = JSON.parse(opts.body);
    silentCalls++;
    if (silentCalls === 1) {
      assert.ok(Array.isArray(reqBody.tools) && reqBody.tools.length >= 15);
      return mockJsonRes({
        choices: [{ message: { role: 'assistant', content: '<badge color="warning">暂不可调用</badge> 当前工具接口未提供 pool_overview 工具' } }],
      });
    }
    if (silentCalls === 2) {
      assert.equal(reqBody.tools, undefined, '检测到静默丢 tools 后应立即降级 ReAct 重试');
      return mockJsonRes({
        choices: [{ message: { role: 'assistant', content: '{"tool":"pool_overview","arguments":{}}' } }],
      });
    }
    return mockJsonRes({
      choices: [{ message: { role: 'assistant', content: '静默丢 tools 降级后已成功完成号池巡检。' } }],
    });
  };

  const runtime2 = createPanWorkbenchRuntime({ dataDir: tmp2, httpClient: mockSilentDropHttp });
  try {
    runtime2.agent.updateConfig({
      providerPreset: 'byok',
      baseUrl: 'https://mock-byok.example.com/v1',
      model: 'mock-silent-model',
      apiKey: 'sk-mock-key-1234',
    });
    const res2 = await runtime2.agent.chat({ message: '请查看号池总览' });
    assert.equal(res2.ok, true);
    assert.equal(res2.mode, 'react_json_fallback');
    assert.equal(res2.trace.length, 1);
    assert.equal(res2.trace[0].toolName, 'pool_overview');
    assert.equal(res2.answer, '静默丢 tools 降级后已成功完成号池巡检。');
  } finally {
    runtime2.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test('9. 端到端 HTTP/SSE 双前缀 (/api & /api/pan-workbench)、资料库导入导出、OPC 交接、任务队列与 Web Fetch 桥接', async () => {
  const tmp = makeTempDir();
  const manifestPath = path.join(tmp, 'local-source.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify([
      { title: 'Python 自动化讲义课件', url: 'https://pan.quark.cn/s/local001?pwd=ab12', category: 'courseware' },
      { title: '违禁枪版盗摄影片', url: 'https://pan.quark.cn/s/bad002' },
    ]),
    'utf8'
  );

  const srv = createPanWorkbenchServer({
    dataDir: tmp,
    host: '127.0.0.1',
    port: 0,
    httpClient: async () => mockJsonRes({ code: 0, data: { stoken: 'alive_tok' } }, 200),
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // 1. 双前缀健康检查与默认干净空库
    const h1 = await (await fetch(`${url}/api/health`)).json();
    const h2 = await (await fetch(`${url}/api/pan-workbench/health`)).json();
    assert.equal(h1.ok, true);
    assert.equal(h1.isLoopback, true);
    assert.equal(h2.service, 'heyang-pan-workbench');
    assert.equal(h1.stats.libraryItems, 0, '开机默认应保持干净真实状态');

    // 2. Demo 显式加载与一键清空
    const seeded = await (await fetch(`${url}/api/demo/seed`, { method: 'POST' })).json();
    assert.equal(seeded.ok, true);
    assert.ok(seeded.seededCount >= 3);
    const cleared = await (await fetch(`${url}/api/demo/clear`, { method: 'POST' })).json();
    assert.equal(cleared.ok, true);
    assert.equal(cleared.clearedLibraryItems, seeded.seededCount);

    // 3. 本地清单搜索源 + 聚合搜索 + 合规过滤
    const srcRes = await (
      await fetch(`${url}/api/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '本地课件清单', type: 'local_manifest', baseUrl: manifestPath }),
      })
    ).json();
    assert.equal(srcRes.ok, true);

    const searchRes = await (
      await fetch(`${url}/api/pan-workbench/discover/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '讲义', checkLinks: true }),
      })
    ).json();
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0].checkStatus, 'alive');

    // 4. SyncPan 资料库批量文本导入、别名搜索、导出、文案生成与 OPC Manifest v1
    const imp = await (
      await fetch(`${url}/api/library/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          format: 'text',
          content: '数据分析 PPT 模板合集\nhttps://pan.quark.cn/s/ppt9988 提取码：hy99',
        }),
      })
    ).json();
    assert.equal(imp.ok, true);
    assert.equal(imp.importedCount, 1);
    const itemId = imp.items[0].id;

    const exp = await (
      await fetch(`${url}/api/library/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'syncpan' }),
      })
    ).json();
    assert.equal(exp.data.schema, 'heyang-syncpan-library/v1');
    assert.equal(exp.data.total, 1);

    const opc = await (
      await fetch(`${url}/api/library/${itemId}/handoff-opc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ push: false }),
      })
    ).json();
    assert.equal(opc.ok, true);
    assert.equal(opc.manifest.schema, 'heyang-opc-archive-handoff/v1');

    // 5. 任务队列创建、暂停、恢复、取消
    const scanDir = path.join(tmp, 'upload_demo');
    fs.mkdirSync(scanDir, { recursive: true });
    fs.writeFileSync(path.join(scanDir, 'doc.txt'), 'hello workbench');
    const upRes = await (
      await fetch(`${url}/api/ingest/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: scanDir, title: '测试资料', targetProviders: [] }),
      })
    ).json();
    assert.equal(upRes.ok, true);
    const taskId = upRes.task.id;
    const paused = await (await fetch(`${url}/api/tasks/${taskId}/pause`, { method: 'POST' })).json();
    assert.equal(paused.ok, true);
    const cancelled = await (await fetch(`${url}/api/tasks/${taskId}/cancel`, { method: 'POST' })).json();
    assert.equal(cancelled.task.status, 'cancelled');

    // 6. 远程代理伪造访问隔离舱必须返回 403
    const isoForbidden = await fetch(`${url}/api/isolation/status`, {
      headers: { 'X-Forwarded-For': '203.0.113.10' },
    });
    assert.equal(isoForbidden.status, 403);

    // 7. SSE 实时流验证 hello 事件
    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${url}/api/pan-workbench/events`, { signal: sseCtrl.signal });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.headers.get('content-type').includes('text/event-stream'));
    const reader = sseRes.body.getReader();
    const { value } = await reader.read();
    const chunkText = new TextDecoder().decode(value);
    assert.ok(chunkText.includes('event: hello'));
    sseCtrl.abort();

    // 8. 双态 handlePanWorkbenchRequest（Web Request -> Response，供 DSH 直连）
    const webRes = await handlePanWorkbenchRequest(
      new Request('http://127.0.0.1/api/pan-workbench/deploy/profiles'),
      { runtime: srv.runtime, isLoopback: true }
    );
    assert.ok(webRes instanceof Response);
    assert.equal(webRes.status, 200);
    const profilesJson = await webRes.json();
    assert.equal(profilesJson.profiles.length, 4);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('10. 本地上传后自动删源四道防误删铁律 + 热文件夹循环腾空间 + space-stats + AI 新工具', async () => {
  const tmp = makeTempDir();
  const dataDir = path.join(tmp, 'workbench-data');
  const inboxDir = path.join(tmp, 'hot-inbox');
  fs.mkdirSync(inboxDir, { recursive: true });

  // 1) 铁律 4：系统目录保护锁单测（盘符根 / Windows / Program Files / Users / 工坊自身目录）
  if (process.platform === 'win32') {
    assert.equal(assertSafeLocalDeleteTarget('C:\\').safe, false);
    assert.equal(assertSafeLocalDeleteTarget('E:\\').safe, false);
    assert.equal(assertSafeLocalDeleteTarget('C:\\Windows').safe, false);
    assert.equal(assertSafeLocalDeleteTarget('C:\\Program Files\\Test').safe, false);
    assert.equal(assertSafeLocalDeleteTarget('C:\\Users').safe, false);
  } else {
    assert.equal(assertSafeLocalDeleteTarget('/').safe, false);
    assert.equal(assertSafeLocalDeleteTarget('/etc').safe, false);
  }
  assert.equal(assertSafeLocalDeleteTarget(dataDir, { protectedRoots: [dataDir] }).safe, false);
  assert.equal(assertSafeLocalDeleteTarget(path.join(dataDir, 'sub.db'), { protectedRoots: [dataDir] }).safe, false);

  // 2) 铁律 2：下载临时后缀识别与静默稳定期检测
  for (const ext of ['.crdownload', '.part', '.tmp', '.aria2', '.downloading', '.!qb', '.td', '.xltd']) {
    assert.equal(isIncompleteDownloadFile(`movie_ep01.mp4${ext}`), true, `应识别半成品后缀 ${ext}`);
  }
  const partFile = path.join(tmp, 'unfinished.mp4.crdownload');
  fs.writeFileSync(partFile, 'partial bytes');
  assert.equal(checkLocalTargetStability(partFile, { stableSeconds: 0 }).stable, false);

  const freshFile = path.join(tmp, 'fresh_just_written.pdf');
  fs.writeFileSync(freshFile, '%PDF-1.4\njust created');
  assert.equal(checkLocalTargetStability(freshFile, { stableSeconds: 30 }).code, 'STABILITY_WAIT_REQUIRED');
  assert.equal(checkLocalTargetStability(freshFile, { stableSeconds: 0 }).stable, true);

  // 构造带可控上传结果的运行时（支持单目标成功与多目标局部失败验证）
  let failBaidu = false;
  const runtime = createPanWorkbenchRuntime({
    dataDir,
    providerFactory: ({ account }) => ({
      async ensureDir() {
        return { ok: true, fid: 'dir_arch_1', dir: '/HeyangPan_Archive' };
      },
      async uploadLocalFile({ localPath }) {
        if (account.provider === 'baidu' && failBaidu) {
          return { ok: false, code: 'UPSTREAM_ERROR', message: '模拟百度上传失败' };
        }
        return {
          ok: true,
          verified: true,
          fid: `fid_${account.provider}_ok`,
          fs_id: `fs_${account.provider}_ok`,
          remote_path: `/HeyangPan_Archive/${path.basename(localPath)}`,
          file_name: path.basename(localPath),
          size: fs.statSync(localPath).size,
        };
      },
      async createShareLink() {
        return {
          ok: true,
          share_url: account.provider === 'baidu' ? 'https://pan.baidu.com/s/1okverified' : 'https://pan.quark.cn/s/okverified',
          passcode: 'ok88',
        };
      },
      async checkAuthAndQuota() {
        return { ok: true, total: 100 * 1024 ** 3, used: 10 * 1024 ** 3, free: 90 * 1024 ** 3 };
      },
    }),
  });

  const srv = createPanWorkbenchServer({ runtime, host: '127.0.0.1', port: 0 });
  const { url } = await srv.listen(0, '127.0.0.1');

  const taskEvents = [];
  runtime.eventBus.on('task.update', (evt) => taskEvents.push(evt));

  const waitTaskDone = async (taskId) => {
    for (let i = 0; i < 60; i++) {
      const t = runtime.tasks.getTask(taskId);
      if (t && ['completed', 'partial', 'failed', 'cancelled'].includes(t.status)) return t;
      await new Promise((r) => setTimeout(r, 25));
    }
    return runtime.tasks.getTask(taskId);
  };

  try {
    // 验证默认偏好：deleteLocalAfterUpload 默认 false，且外部不可篡改 reclaimedBytesTotal
    const prefs0 = (await (await fetch(`${url}/api/preferences`)).json()).preferences;
    assert.equal(prefs0.deleteLocalAfterUpload, false);
    assert.equal(prefs0.localStableSeconds, 10);
    assert.equal(prefs0.autoCleanupEmptyDirs, true);
    assert.equal(prefs0.reclaimedBytesTotal, 0);

    const tamperRes = await (
      await fetch(`${url}/api/preferences`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reclaimedBytesTotal: 999999999 }),
      })
    ).json();
    assert.equal(tamperRes.preferences.reclaimedBytesTotal, 0, 'reclaimedBytesTotal 必须为只读统计');

    // 添加夸克与百度测试号
    runtime.pool.createAccount({ provider: 'quark', name: '夸克直传号', credential: '__pus=test_q', quotaTotalBytes: 100e9, quotaFreeBytes: 90e9 });
    runtime.pool.createAccount({ provider: 'baidu', name: '百度直传号', credential: 'BDUSS=test_b', quotaTotalBytes: 100e9, quotaFreeBytes: 90e9 });

    // 铁律 1：默认未开启删源 -> 上传成功后本地文件必须保留
    const keepFile = path.join(tmp, 'keep_default.pdf');
    fs.writeFileSync(keepFile, '%PDF-1.4\nkeep-me-by-default');
    const keepRes = await (
      await fetch(`${url}/api/ingest/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: keepFile, targetProviders: ['quark'], stableSeconds: 0 }),
      })
    ).json();
    const keepTask = await waitTaskDone(keepRes.task.id);
    assert.equal(keepTask.status, 'completed');
    assert.equal(keepTask.localDeleted, false);
    assert.equal(fs.existsSync(keepFile), true, '默认关闭删源，本地源文件必须完好保留');

    // 铁律 3：全目标 100% 校验门禁 -> 夸克成功但百度失败时，硬拦截绝不删源
    failBaidu = true;
    const partialFile = path.join(tmp, 'partial_fail.pdf');
    fs.writeFileSync(partialFile, '%PDF-1.4\nmust-not-delete-on-partial-failure');
    const partialRes = await (
      await fetch(`${url}/api/ingest/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: partialFile,
          targetProviders: ['quark', 'baidu'],
          deleteLocalAfterUpload: true,
          stableSeconds: 0,
        }),
      })
    ).json();
    const partialTask = await waitTaskDone(partialRes.task.id);
    assert.equal(partialTask.status, 'partial');
    assert.equal(partialTask.progress, 100);
    assert.equal(partialTask.localDeleted, false);
    assert.equal(partialTask.localDeleteProtection?.blocked, true);
    assert.equal(fs.existsSync(partialFile), true, '任一目标网盘失败时必须硬拦截绝不删本地源');

    // 全部目标成功 + 显式开启删源 -> 成功删源、清理空目录、累加 reclaimedBytesTotal、写审计与发 SSE
    failBaidu = false;
    const subDir = path.join(inboxDir, 'course_pack_01');
    fs.mkdirSync(subDir, { recursive: true });
    const verifiedFile = path.join(subDir, 'slides.pdf');
    const payloadBuf = Buffer.alloc(4096, 0x41);
    fs.writeFileSync(verifiedFile, payloadBuf);

    const okRes = await (
      await fetch(`${url}/api/ingest/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: verifiedFile,
          targetProviders: ['quark', 'baidu'],
          deleteLocalAfterUpload: true,
          stableSeconds: 0,
          cleanupEmptyDirs: true,
          stopCleanupAtDir: inboxDir,
        }),
      })
    ).json();
    const okTask = await waitTaskDone(okRes.task.id);
    assert.equal(okTask.status, 'completed');
    assert.equal(okTask.localDeleted, true);
    assert.equal(okTask.reclaimedBytes, 4096);
    assert.equal(fs.existsSync(verifiedFile), false, '全目标校验成功后本地源文件应已删除');
    assert.equal(fs.existsSync(subDir), false, '空子目录应自动清理');
    assert.equal(fs.existsSync(inboxDir), true, '热文件夹根目录本身绝不被删');

    // 验证 SSE task.update 推送了 localDeleted & reclaimedBytes，且 audit_logs 有记录
    assert.ok(taskEvents.some((e) => e.id === okTask.id && e.localDeleted === true && e.reclaimedBytes === 4096));
    const audits = runtime.db.listAuditLogs({ limit: 20 });
    assert.ok(audits.some((a) => a.action === 'local.source.deleted' && a.detail.reclaimedBytes === 4096));

    // 验证 GET /api/ingest/space-stats
    const statsRes = await (await fetch(`${url}/api/ingest/space-stats`)).json();
    assert.equal(statsRes.ok, true);
    assert.equal(statsRes.reclaimedBytesTotal, 4096);
    assert.ok(statsRes.disk.ok && statsRes.disk.freeBytes > 0);

    // 验证热文件夹循环接管 + 忽略半成品 + 稳定文件自动入队上传并删源
    const hotTempFile = path.join(inboxDir, 'downloading_video.mp4.aria2');
    fs.writeFileSync(hotTempFile, 'still downloading');
    const hotDoneFile = path.join(inboxDir, 'ready_course.pdf');
    fs.writeFileSync(hotDoneFile, Buffer.alloc(2048, 0x42));

    const toggleRes = await (
      await fetch(`${url}/api/ingest/hotfolder/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          dir: inboxDir,
          deleteLocalAfterUpload: true,
          stableSeconds: 0,
          cleanupEmptyDirs: true,
          autoUpload: true,
          targetProviders: ['quark'],
          scanExisting: true,
        }),
      })
    ).json();
    assert.equal(toggleRes.ok, true);
    assert.equal(toggleRes.detectedNow.length, 1, '应仅检出已稳定的 ready_course.pdf，忽略 .aria2 半成品');
    assert.equal(toggleRes.detectedNow[0].name, 'ready_course.pdf');

    // 等待热文件夹自动入队任务跑完并验证删源 + 半成品安全保留
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(fs.existsSync(hotDoneFile), false, '热文件夹循环模式上传校验后应自动删除已完成源');
    assert.equal(fs.existsSync(hotTempFile), true, '半成品 .aria2 文件绝不可被热文件夹误删');

    const statsAfterCycle = await (await fetch(`${url}/api/pan-workbench/ingest/space-stats`)).json();
    assert.equal(statsAfterCycle.reclaimedBytesTotal, 4096 + 2048);

    // 验证 AI Agent 新工具注册与真实执行：set_local_cleanup_policy & watch_and_cycle_folder
    const toolsRes = await (await fetch(`${url}/api/agent/tools`)).json();
    const names = toolsRes.tools.map((t) => t.name);
    assert.ok(names.includes('set_local_cleanup_policy'));
    assert.ok(names.includes('watch_and_cycle_folder'));
    assert.ok(names.length >= 15);
    const policyTool = runtime.agent._tools.find((t) => t.name === 'set_local_cleanup_policy');
    const policyOut = await policyTool.execute({ deleteLocalAfterUpload: true, localStableSeconds: 15 });
    assert.equal(policyOut.ok, true);
    assert.equal(policyOut.deleteLocalAfterUpload, true);
    assert.equal(policyOut.localStableSeconds, 15);
    assert.equal(policyOut.reclaimedBytesTotal, 6144);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('11. Pan-Relay 标准 SSE 元组流解析、HTML 热搜剥离防乱码与合规过滤零误杀', async () => {
  const tmp = makeTempDir();
  const db = new PanDatabase({ dataDir: tmp });
  const vault = new CredentialVault({ dataDir: tmp });

  // 1) 纯文本 HTML 标签清洗与热搜按钮剥离验证
  assert.equal(
    stripHtmlTags('<button type="button" class="hot-word-item">《凡人修仙传》&amp; <b>4K</b></button>'),
    '《凡人修仙传》& 4K'
  );
  const dirtyHtml = `
    <html><body>
      <div class="hot-search-box">
        <button type="button" class="hot-word-item" data-keyword="">https://pan.quark.cn/s/788d96d8f394#/list/share</button>
      </div>
      <div class="search-results">
        <a href="https://pan.quark.cn/s/real123456"><span>Python 自动化办公课件</span></a>
      </div>
    </body></html>
  `;
  const cleanedHtml = sanitizeHtmlForFallback(dirtyHtml);
  assert.ok(!cleanedHtml.includes('hot-word-item'), '必须严格剔除热搜按钮区域');
  assert.ok(!cleanedHtml.includes('788d96d8f394'), '热搜区示例链接不得残留');

  // 2) 模拟标准 Pan-Relay /api/search_stream SSE 元组流（含网盘多条 + 磁力 + 涉黄混杂）
  const sseChunks = [
    `data: ${JSON.stringify({
      type: 'update',
      results: [
        [
          'plugin:demo_adult',
          'Demo Bad Video Title',
          'magnet:?xt=urn:btih:0000000000000000000000000000000000000001',
          '磁力链接',
          '2025-01-01 00:00:00',
          '成人影片 無碼 番號',
          '',
          'plugin',
          'demo_adult',
          'Adult Demo',
          { keywords: '成人影片,無碼,有碼,porn' },
        ],
        [
          'plugin:yunso',
          '【漫剧推荐】<b>万妖图录传</b>合集（1-14季全）',
          'https://pan.baidu.com/s/1demoWanyao001?pwd=wvii&',
          '百度网盘',
          '2026-11-25 14:56:35',
          '全集超清无删减，国风玄幻动漫',
          '',
          'plugin',
          'yunso',
          '示例搜索',
          { size: '2.5G' },
        ],
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      type: 'complete',
      results: [
        [
          'plugin:demo_adult',
          'Demo Bad Video Title',
          'magnet:?xt=urn:btih:0000000000000000000000000000000000000001',
          '磁力链接',
          '2025-01-01 00:00:00',
          '成人影片 無碼 番號',
          '',
          'plugin',
          'demo_adult',
          'Adult Demo',
          { keywords: '成人影片,無碼,有碼,porn' },
        ],
        [
          'plugin:yunso',
          '【漫剧推荐】<b>万妖图录传</b>合集（1-14季全）',
          'https://pan.baidu.com/s/1demoWanyao001?pwd=wvii&',
          '百度网盘',
          '2026-11-25 14:56:35',
          '全集超清无删减，国风玄幻动漫',
          '',
          'plugin',
          'yunso',
          '示例搜索',
          { size: '2.5G' },
        ],
        [
          'tg',
          '凡人修仙传 年番全集 4K HDR 完结',
          'https://pan.quark.cn/s/demoFanren002',
          '夸克网盘',
          '2026-12-03 11:23:05',
          '',
          '',
          'telegram',
          'demo_tg',
          '资源示例',
          { size: '18.6G' },
        ],
        [
          'other',
          'Python 教程与 PPT 模板实战合集',
          'https://www.alipan.com/s/demoPython003',
          '阿里云盘',
          '2026-10-01 09:00:00',
          '',
          '',
          'api',
          '1',
          '示例 API',
          { pwd: 'py99', size: '1.2G' },
        ],
      ],
    })}\n\n`,
  ];

  const encoder = new TextEncoder();
  const mockPanRelayHttp = async (url) => {
    const u = new URL(url);
    if (u.hostname === 'html-only.example.local') {
      if (u.pathname.startsWith('/api/')) return new Response('Not Found', { status: 404 });
      return new Response(dirtyHtml, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    if (u.pathname === '/api/search_stream') {
      const stream = new ReadableStream({
        start(controller) {
          for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }
    return new Response('Not Found', { status: 404 });
  };

  try {
    const gw = new SearchGateway({ db, vault, httpClient: mockPanRelayHttp });
    const srcSse = gw.createSource({
      name: '标准 Pan-Relay 测试实例',
      type: 'pan_relay',
      baseUrl: 'https://relay.example.local/',
    });

    const res = await gw.search({ query: '万妖图录传', sourceIds: [srcSse.id], checkLinks: false });
    assert.equal(res.ok, true);
    assert.equal(res.filteredOutCount, 1, '应精准拦截 1 条繁体涉黄磁力条目并上报 filteredOutCount');
    assert.equal(res.items.length, 3, '正常动漫/小说/教程条目绝不能被合规过滤误杀');
    assert.ok(res.items.every((it) => !/<[a-z][^>]*>/i.test(it.title)), '返回标题严禁包含任何 HTML 标签');
    assert.equal(res.items[0].provider, 'baidu');
    assert.equal(res.items[0].shareUrl, 'https://pan.baidu.com/s/1demoWanyao001?pwd=wvii');
    assert.equal(res.items[0].passCode, 'wvii');
    assert.equal(res.items[0].sizeText, '2.5 GB');
    assert.equal(res.items[0].updatedAt, '2026-11-25');
    assert.equal(res.items[1].provider, 'quark');
    assert.equal(res.items[2].provider, 'aliyun');
    assert.equal(res.items[2].passCode, 'py99');

    // 验证 HTML 回退源彻底剔除 hot-word-item 按钮并只保留干净正文结果
    const srcHtml = gw.createSource({
      name: 'HTML 回退测试源',
      type: 'pan_relay',
      baseUrl: 'https://html-only.example.local/',
    });
    const htmlRes = await gw.search({ query: 'Python', sourceIds: [srcHtml.id], checkLinks: false });
    assert.equal(htmlRes.ok, true);
    assert.equal(htmlRes.items.length, 1);
    assert.equal(htmlRes.items[0].title, 'Python 自动化办公课件');
    assert.equal(htmlRes.items[0].shareUrl, 'https://pan.quark.cn/s/real123456');
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('12. 7 大网盘新手指引 API 与本机扫码一键登录提取闭环（Loopback 403 / 加密入库 / 自动探活 / 清理临时目录）', async () => {
  const tmp = makeTempDir();

  // 1) 验证 6 大国内网盘的纯函数凭据提取器（使用明显示例占位符）
  assert.equal(PROVIDER_LOGIN_GUIDES.length, 7);
  const qExt = extractProviderCredential({
    provider: 'quark',
    cookies: [{ name: '__puus', value: 'demo_quark_session_value', domain: '.quark.cn' }],
  });
  assert.equal(qExt.detected, true);
  assert.ok(qExt.credential.includes('__puus=demo_quark_session_value'));

  const bExt = extractProviderCredential({
    provider: 'baidu',
    cookies: [
      { name: 'BDUSS', value: 'demo_baidu_bduss_val', domain: '.baidu.com' },
      { name: 'STOKEN', value: 'demo_baidu_stoken', domain: '.pan.baidu.com' },
    ],
  });
  assert.equal(bExt.detected, true);
  assert.equal(bExt.credential.bduss, 'demo_baidu_bduss_val');
  assert.equal(bExt.credential.stoken, 'demo_baidu_stoken');

  const aliExt = extractProviderCredential({
    provider: 'aliyun',
    storage: {
      localStorage: {
        token: JSON.stringify({ refresh_token: 'demo_ali_refresh_token_1234', default_drive_id: 'drv_01' }),
      },
    },
  });
  assert.equal(aliExt.detected, true);
  assert.equal(aliExt.credential.refresh_token, 'demo_ali_refresh_token_1234');

  const xlExt = extractProviderCredential({
    provider: 'xunlei',
    storage: {
      localStorage: {
        credentials_Xqp0kJBXWhwatpB6: JSON.stringify({ refresh_token: 'demo_xunlei_rt_1234', sub: 'u01' }),
      },
    },
  });
  assert.equal(xlExt.detected, true);
  assert.equal(xlExt.credential.refresh_token, 'demo_xunlei_rt_1234');

  // 2) 模拟受控本机浏览器进程与 CDP 快照，验证完整 HTTP 双前缀闭环
  let spawnedProfileDirs = [];
  let killedCount = 0;
  let cdpCookies = [];
  const fakeSpawn = (_bin, args) => {
    const dirArg = args.find((a) => a.startsWith('--user-data-dir='));
    if (dirArg) spawnedProfileDirs.push(dirArg.slice('--user-data-dir='.length));
    const handlers = {};
    return {
      on(ev, fn) {
        handlers[ev] = fn;
      },
      kill() {
        killedCount += 1;
        if (handlers.exit) handlers.exit(0);
      },
    };
  };

  const srv = createPanWorkbenchServer({
    dataDir: tmp,
    host: '127.0.0.1',
    port: 0,
    detectBrowserFn: () => ({
      available: true,
      kind: 'edge',
      name: 'Microsoft Edge (Mock)',
      executablePath: '/mock/msedge',
    }),
    findPortFn: async () => 49222,
    browserSpawnFn: fakeSpawn,
    cdpReaderFn: async () => ({ ready: true, cookies: cdpCookies, storage: null }),
    browserLoginPollMs: 60,
    providerFactory: () => ({
      async checkAuthAndQuota() {
        return {
          ok: true,
          total_capacity: 6 * 1024 ** 4,
          use_capacity: 1 * 1024 ** 4,
          free_capacity: 5 * 1024 ** 4,
        };
      },
    }),
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // A. 双前缀 GET /pool/login-guides 返回 7 大网盘指引
    const g1 = await (await fetch(`${url}/api/pool/login-guides`)).json();
    const g2 = await (await fetch(`${url}/api/pan-workbench/pool/login-guides`)).json();
    assert.equal(g1.ok, true);
    assert.equal(g1.browserLoginAvailable, true);
    assert.equal(g1.guides.length, 7);
    assert.equal(g2.guidesByProvider.quark.loginUrl, 'https://pan.quark.cn/');
    assert.equal(g2.guidesByProvider.google_drive.supportsBrowserLogin, false);
    assert.ok(
      g2.guides.every(
        (g) =>
          Array.isArray(g.steps) &&
          g.steps.length === 3 &&
          g.steps.every((s) => Boolean(s.description)) &&
          Boolean(g.consoleScript)
      )
    );

    // B. 非 loopback 请求全部返回 403 拦截
    for (const [method, ep] of [
      ['POST', '/api/pool/browser-login/start'],
      ['GET', '/api/pool/browser-login/status'],
      ['POST', '/api/pool/browser-login/extract'],
      ['POST', '/api/pool/browser-login/cancel'],
    ]) {
      const blocked = await fetch(`${url}${ep}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.88' },
        body: method === 'POST' ? JSON.stringify({ provider: 'quark' }) : undefined,
      });
      assert.equal(blocked.status, 403, `非本机请求 ${method} ${ep} 必须返回 403`);
    }

    // C. 启动夸克扫码登录 -> 初始等待中 -> 模拟用户扫码完成 -> 自动提取、加密入库、探活、关浏览器并删临时目录
    cdpCookies = [];
    const startRes = await (
      await fetch(`${url}/api/pan-workbench/pool/browser-login/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'quark', label: '夸克扫码测试号' }),
      })
    ).json();
    assert.equal(startRes.ok, true);
    assert.equal(startRes.sessionId, startRes.session.sessionId);
    assert.equal(startRes.id, startRes.session.id);
    const sid = startRes.session.sessionId;
    assert.equal(spawnedProfileDirs.length, 1);
    assert.equal(fs.existsSync(spawnedProfileDirs[0]), true, '扫码期间应创建独立临时 profile 目录');

    // 模拟未扫码时点击强制提取，应保持窗口开启并返回提示
    const notYetRes = await (
      await fetch(`${url}/api/pool/browser-login/extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid }),
      })
    ).json();
    assert.equal(notYetRes.ok, false);
    assert.equal(notYetRes.code, 'LOGIN_NOT_DETECTED_YET');

    // 模拟用户在弹出浏览器中扫码成功
    cdpCookies = [
      { name: '__puus', value: 'demo_secret_quark_cookie_val', domain: '.quark.cn' },
      { name: '__pus', value: 'demo_pus_cookie_val', domain: '.quark.cn' },
    ];

    let finalStatus = null;
    for (let i = 0; i < 30; i++) {
      const st = await (await fetch(`${url}/api/pool/browser-login/status?sessionId=${encodeURIComponent(sid)}`)).json();
      if (st.session?.status === 'succeeded') {
        finalStatus = st;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(finalStatus, '后台轮询应自动检测到登录成功并完成闭环');
    assert.equal(finalStatus.completed, true);
    assert.equal(finalStatus.status, 'succeeded');
    assert.equal(finalStatus.account.id, finalStatus.session.account.id);
    assert.equal(finalStatus.session.account.name, '夸克扫码测试号');
    assert.equal(finalStatus.session.account.quotaFreeBytes, 5 * 1024 ** 4, '应自动探活拿到真实剩余空间');
    assert.equal(finalStatus.session.profileCleaned, true);
    assert.equal(fs.existsSync(spawnedProfileDirs[0]), false, '登录成功后必须彻底删除临时 profile 目录');
    assert.ok(killedCount >= 1, '登录成功后必须自动关闭临时浏览器');
    assert.ok(
      !JSON.stringify(finalStatus).includes('demo_secret_quark_cookie_val'),
      'API 状态响应绝不能泄漏明文 Cookie'
    );

    // 验证账号已加密落库且能解密还原
    const row = srv.runtime.pool.getAccountRow(finalStatus.session.account.id);
    assert.ok(row.credential_enc.startsWith('hyv1:'));
    assert.ok(!row.credential_enc.includes('demo_secret_quark_cookie_val'));
    const decrypted = srv.runtime.vault.decrypt(row.credential_enc);
    assert.ok(decrypted.includes('__puus=demo_secret_quark_cookie_val'));

    // D. 取消会话也必须立即关浏览器并彻底删除临时目录
    cdpCookies = [];
    const start2 = await (
      await fetch(`${url}/api/pool/browser-login/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'baidu', label: '百度待取消测试' }),
      })
    ).json();
    assert.equal(start2.ok, true);
    const dir2 = spawnedProfileDirs[1];
    assert.equal(fs.existsSync(dir2), true);
    const cancelRes = await (
      await fetch(`${url}/api/pool/browser-login/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: start2.session.sessionId }),
      })
    ).json();
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.session.status, 'cancelled');
    assert.equal(fs.existsSync(dir2), false, '取消后必须彻底删除临时 profile 目录');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('13. 六大网盘直链下载协议 + 智能双轨跨盘同步桥接（聚合入库/熔断防爆盘/缺源盘提示/临时区零残留/SSE脉冲）', async () => {
  const tmp = makeTempDir('heyang-pan-bridge-');
  const dlDir = path.join(tmp, 'driver-dl');
  fs.mkdirSync(dlDir, { recursive: true });

  // A. 校验 6 大网盘驱动真实直链提取与流式写盘能力（Quark/Baidu/UC/Aliyun/Xunlei/Caiyun）
  const samplePayload = Buffer.from('HEYANG-PAN-CROSS-DISK-STREAM-PAYLOAD-2026', 'utf8');
  const mockBinaryRes = (buf) => ({
    ok: true,
    status: 200,
    headers: { 'content-length': String(buf.length), 'content-type': 'application/octet-stream' },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  });

  // A1. Quark: POST /file/download -> 带 Cookie 直链流式下载
  let quarkDlHeaders = null;
  const quarkClient = new QuarkPanHttpProvider({
    cookie: 'demo_quark_cookie=fake_val_01',
    httpClient: async (url, opts) => {
      if (String(url).includes('/file/download')) {
        return mockJsonRes({ code: 0, data: [{ fid: 'qf_1', file_name: 'demo.pdf', size: samplePayload.length, download_url: 'https://dl.quark.example/f1' }] });
      }
      if (String(url).startsWith('https://dl.quark.example/')) {
        quarkDlHeaders = opts.headers;
        return mockBinaryRes(samplePayload);
      }
      return mockJsonRes({ code: 0, data: {} });
    },
  });
  const qProgress = [];
  const qDlPath = path.join(dlDir, 'quark.bin');
  const qDl = await quarkClient.downloadFileToLocal('qf_1', qDlPath, (p) => qProgress.push(p));
  assert.equal(qDl.ok, true);
  assert.equal(fs.readFileSync(qDlPath).toString('utf8'), samplePayload.toString('utf8'));
  assert.ok(String(quarkDlHeaders?.Cookie || '').includes('demo_quark_cookie'));
  assert.ok(qProgress.length >= 1 && qProgress[qProgress.length - 1].percent === 100);

  // A2. Baidu: locateDownload + filemetas dlink + netdisk User-Agent + Cookie
  let baiduDlHeaders = null;
  const baiduClient = new BaiduPanHttpProvider({
    cookie: 'BDUSS=demo_fake_bduss_001; STOKEN=demo_fake_stoken_001',
    httpClient: async (url, opts) => {
      if (String(url).includes('method=locatedownload')) {
        return mockJsonRes({ errno: 0, urls: [{ url: 'https://dl.baidu.example/fast1' }] });
      }
      if (String(url).startsWith('https://dl.baidu.example/')) {
        baiduDlHeaders = opts.headers;
        return mockBinaryRes(samplePayload);
      }
      return mockJsonRes({ errno: 0 });
    },
  });
  const bDlPath = path.join(dlDir, 'baidu.bin');
  const bDl = await baiduClient.downloadFileToLocal('/HeyangPan_Bridge_Tmp/demo.pdf', bDlPath);
  assert.equal(bDl.ok, true);
  assert.equal(baiduDlHeaders?.['User-Agent'], BAIDU_NETDISK_DOWNLOAD_UA);
  assert.ok(String(baiduDlHeaders?.Cookie || '').includes('BDUSS=demo_fake_bduss_001'));

  // A3. UC / Aliyun / Xunlei / Caiyun 标准直链接口可用
  const ucClient = new UcPanHttpProvider({
    cookie: 'demo_uc_cookie=fake_val',
    httpClient: async (url) => (String(url).includes('/file/download') ? mockJsonRes({ code: 0, data: [{ download_url: 'https://dl.uc.example/1' }] }) : mockBinaryRes(samplePayload)),
  });
  assert.equal((await ucClient.getDownloadUrl('uf_1')).download_url, 'https://dl.uc.example/1');

  const aliClient = new AliyunPanHttpProvider({
    accessToken: 'demo_ali_access',
    driveId: 'drv_1',
    httpClient: async (url) => (String(url).includes('/v2/file/get_download_url') ? mockJsonRes({ url: 'https://dl.ali.example/1', size: samplePayload.length }) : mockBinaryRes(samplePayload)),
  });
  assert.equal((await aliClient.getDownloadUrl('af_1')).download_url, 'https://dl.ali.example/1');

  const xlClient = new XunleiPanHttpProvider({
    accessToken: 'demo_xl_access',
    httpClient: async (url) => (String(url).includes('/drive/v1/files/xf_1') ? mockJsonRes({ id: 'xf_1', name: 'a.zip', size: samplePayload.length, web_content_link: 'https://dl.xl.example/1' }) : mockJsonRes({})),
  });
  assert.equal((await xlClient.getDownloadUrl('xf_1')).download_url, 'https://dl.xl.example/1');

  const cyClient = new CaiyunPanHttpProvider({
    authToken: 'Basic ZGVtbzpkZW1v',
    httpClient: async (url) => (String(url).includes('/hcy/file/getDownloadUrl') ? mockJsonRes({ success: true, data: { downloadUrl: 'https://dl.cy.example/1' } }) : mockJsonRes({ success: true })),
  });
  assert.equal((await cyClient.getDownloadUrl('cf_1')).download_url, 'https://dl.cy.example/1');

  // B. 端到端智能双轨跨盘同步测试（轨道 A 夸克秒转 + 轨道 B 夸克→百度+Google Drive 聚合写入 1 条资料库 + 零残留）
  let sourceTempDeletedFids = [];
  let simulatedFileBytes = samplePayload.length;
  let simulatedDiskFreeBytes = 200 * 1024 * 1024 * 1024; // 200 GB
  const uploadedPayloads = [];

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    getDiskSpaceFn: () => ({ ok: true, totalBytes: 500 * 1024 ** 3, freeBytes: simulatedDiskFreeBytes, usedBytes: 300 * 1024 ** 3 }),
    providerFactory: ({ account }) => {
      if (account.provider === 'quark') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total_capacity: 6e12, use_capacity: 1e12, free_capacity: 5e12 };
          },
          async ensureDir({ dirName }) {
            return { ok: true, fid: `dir_${dirName.replace(/\W+/g, '_')}`, file_name: dirName };
          },
          async transferShareUrl({ shareUrl }) {
            return { ok: true, share_title: '2026全套AI效率课件', saved_fids: ['qf_saved_01'], source_fids: ['qf_src_01'], shareUrl };
          },
          async listSavedFiles() {
            return {
              ok: true,
              files: [{ fid: 'qf_saved_01', file_name: 'AI效率课件.pdf', relPath: 'AI效率课件.pdf', size: simulatedFileBytes }],
              totalBytes: simulatedFileBytes,
            };
          },
          async downloadFileToLocal(fid, localPath, onProgress) {
            fs.mkdirSync(path.dirname(localPath), { recursive: true });
            fs.writeFileSync(localPath, samplePayload);
            if (onProgress) onProgress({ downloadedBytes: samplePayload.length, totalBytes: samplePayload.length, percent: 100, speedBps: 18 * 1024 * 1024 });
            return { ok: true, localPath, size: samplePayload.length, speedBps: 18 * 1024 * 1024 };
          },
          async createShareLink({ title }) {
            return { ok: true, share_url: 'https://pan.quark.cn/s/heyang_same_disk_01', passcode: 'qk88', title };
          },
          async deleteFiles({ fids }) {
            sourceTempDeletedFids.push(...(fids || []));
            return { ok: true, deleted_fids: fids || [] };
          },
        };
      }
      if (account.provider === 'baidu') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total: 5e12, used: 1e12, free: 4e12 };
          },
          async uploadLocalFile({ localPath, onProgress }) {
            assert.equal(fs.existsSync(localPath), true, '上传百度期间本地临时中转文件应存在');
            const content = fs.readFileSync(localPath, 'utf8');
            uploadedPayloads.push({ provider: 'baidu', content });
            if (onProgress) onProgress({ uploadedBytes: content.length, totalBytes: content.length, percent: 100 });
            return { ok: true, verified: true, fs_id: 'bd_fs_9001', fid: 'bd_fs_9001', file_name: path.basename(localPath), size: content.length };
          },
          async createShareLink() {
            return { ok: true, share_url: 'https://pan.baidu.com/s/1heyang_bridge_bd01', passcode: 'bd66' };
          },
        };
      }
      if (account.provider === 'google_drive') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total: 2e12, used: 2e11, free: 1.8e12 };
          },
          async uploadLocalFile({ localPath, onProgress }) {
            assert.equal(fs.existsSync(localPath), true, '冷备上传 Google Drive 期间本地临时中转文件应存在');
            uploadedPayloads.push({ provider: 'google_drive', file: path.basename(localPath) });
            if (onProgress) onProgress({ percent: 100 });
            return { ok: true, verified: true, remote: 'gdrive', remote_path: `HeyangPan_ColdBackup/${path.basename(localPath)}` };
          },
        };
      }
      return null;
    },
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // B1. 未配置源盘（夸克）账号时尝试夸克→百度跨盘桥接，必须返回清晰可操作的中文提示，绝不假成功
    srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度主号', credential: 'BDUSS=demo_fake_bduss_acc' });
    const noSrcRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.quark.cn/s/extsrc001',
          targetProviders: ['baidu'],
          crossDiskBridge: true,
        }),
      })
    ).json();
    assert.equal(noSrcRes.ok, false);
    assert.equal(noSrcRes.code, 'SOURCE_ACCOUNT_REQUIRED');
    assert.ok(noSrcRes.message.includes('源网盘（夸克网盘）账号'), `缺少源盘提示应清晰可操作，实际：${noSrcRes.message}`);

    // B2. 补齐夸克与 Google Drive 账号，走异步 batch_relay 双轨同步（夸克同盘秒转 + 百度跨盘桥接 + Google Drive 冷备）
    srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克主号', credential: 'demo_quark_cookie=fake_val' });
    srv.runtime.pool.createAccount({ provider: 'google_drive', name: 'Google冷备号', credential: { remote: 'gdrive' } });

    const pulses = [];
    srv.runtime.eventBus.on('topology.pulse', (p) => pulses.push(p));

    const queueRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          async: true,
          crossDiskBridge: true,
          targetProviders: ['quark', 'baidu'],
          coldBackupGoogle: true,
          items: [{ title: '2026全套AI效率课件', shareUrl: 'https://pan.quark.cn/s/extsrc002', passcode: '1234', provider: 'quark' }],
        }),
      })
    );
    assert.equal(queueRes.status, 202);
    const queued = await queueRes.json();
    assert.equal(queued.ok, true);

    // 等待任务执行完成
    let taskDone = null;
    for (let i = 0; i < 40; i++) {
      const t = await (await fetch(`${url}/api/tasks/${queued.task.id}`)).json();
      if (['completed', 'failed', 'cancelled'].includes(t.task?.status)) {
        taskDone = t.task;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(taskDone?.status, 'completed', `batch_relay 应成功完成，实际: ${JSON.stringify(taskDone)}`);
    const singleResult = taskDone.result.results[0];
    assert.equal(singleResult.mode, 'dual_track');
    assert.equal(singleResult.links.length, 2, '应聚合产出夸克 + 百度 2 条真实分享链');
    assert.equal(singleResult.googleBackupStatus, 'backed_up');
    assert.ok(singleResult.googleBackupPath.includes('HeyangPan_ColdBackup/'));
    assert.equal(singleResult.cleanup.localCleaned, true, '必须清空本地 data/tmp-bridge/<jobId>');
    assert.equal(fs.existsSync(singleResult.cleanup.localDir), false, '本地临时中转目录必须零残留');
    assert.equal(singleResult.cleanup.sourceTempCleaned, true, '双轨复用 Track A 发布目录时无需冗余二转与误删源发布区');
    assert.equal(sourceTempDeletedFids.length, 0, 'P1-6: 双轨复用 Track A 已发链目录时绝不可调用 deleteFiles 误删夸克公开分享源！');

    // 验证同一资源自动聚合写入同一条 library_items + 2 条 library_links + Google 冷备状态
    const lib = await (await fetch(`${url}/api/library`)).json();
    assert.equal(lib.items.length, 1, '同一资源多盘同步应聚合为 1 条资料库记录');
    assert.deepEqual(lib.items[0].providers.sort(), ['baidu', 'quark']);
    assert.equal(lib.items[0].links.length, 2);
    assert.equal(lib.items[0].googleBackupStatus, 'backed_up');

    // 验证 SSE topology.pulse 收到带 fromProvider / toProvider / stage / speedBps 的跨盘脉冲
    assert.ok(
      pulses.some((p) => p.fromProvider === 'quark' && p.toProvider === 'baidu' && p.stage >= 3),
      'SSE topology.pulse 应包含 quark -> baidu 的跨盘流光事件'
    );

    // B3. 缓存熔断保护校验：超过 min(本机剩余空间 * 50%, preferences.crossDiskMaxBytes) 立刻熔断并零残留
    const limitCalc = computeBridgeCacheLimit({ freeBytes: 10 * 1024 ** 3, crossDiskMaxBytes: 20 * 1024 ** 3 });
    assert.equal(limitCalc.limitBytes, 5 * 1024 ** 3, '上限应取 50% 剩余空间 (5GB) 与 20GB 的最小值');

    await fetch(`${url}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ crossDiskMaxBytes: 100 * 1024 * 1024 }), // 100 MB
    });
    simulatedFileBytes = 250 * 1024 * 1024; // 模拟 250 MB 文件触发熔断
    sourceTempDeletedFids = [];
    const fuseRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.quark.cn/s/extsrc_huge',
          targetProviders: ['baidu'],
          crossDiskBridge: true,
        }),
      })
    ).json();
    assert.equal(fuseRes.ok, false);
    assert.equal(fuseRes.code, 'BRIDGE_DISK_QUOTA_EXCEEDED');
    assert.ok(fuseRes.message.includes('熔断保护'));
    assert.equal(fs.existsSync(fuseRes.cleanup.localDir), false, '熔断中断后本地临时中转目录也必须零残留');
    assert.ok(sourceTempDeletedFids.length >= 1, '熔断中断后也必须自动清理源盘临时区');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('14. 双保险扫码登录（/focus & /qr JSON+PNG 路由 + 非 loopback 403 + Windows 真机 Edge 可见窗 MainWindowHandle!==0 与实拍 QR 验证）', async () => {
  const tmp = makeTempDir('heyang-pan-blg-v2-');
  const fakePng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  const fakeDataUrl = `data:image/png;base64,${fakePng.toString('base64')}`;

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    detectBrowserFn: () => ({ available: true, kind: 'edge', name: 'Mock Edge', executablePath: 'mock-edge' }),
    findPortFn: async () => 59124,
    browserSpawnFn: () => ({ pid: 99911, on() {}, kill() {} }),
    cdpReaderFn: async () => ({ ready: true, cookies: [], storage: null, pageUrl: 'https://pan.quark.cn/' }),
    focusWindowFn: async () => ({ ok: true, focused: true, pid: 99911, hwnd: 123456, windowTitle: '夸克网盘' }),
    qrCaptureFn: async () => ({
      ok: true,
      dataUrl: fakeDataUrl,
      buffer: fakePng,
      contentType: 'image/png',
      pageUrl: 'https://pan.quark.cn/',
      strategy: 'qr_element',
      width: 210,
      height: 210,
    }),
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // A. 非 loopback 请求 /focus 与 /qr 必须 403 拦截
    for (const [method, ep] of [
      ['POST', '/api/pool/browser-login/focus'],
      ['GET', '/api/pool/browser-login/qr?sessionId=test'],
      ['POST', '/api/pan-workbench/pool/browser-login/focus'],
      ['GET', '/api/pan-workbench/pool/browser-login/qr?sessionId=test'],
    ]) {
      const blocked = await fetch(`${url}${ep}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' },
        body: method === 'POST' ? JSON.stringify({}) : undefined,
      });
      assert.equal(blocked.status, 403, `非本机请求 ${method} ${ep} 必须 403`);
    }

    // B. 双前缀测试 /start -> /focus -> /qr (JSON) -> /qr?raw=1 (PNG) -> /cancel
    const started = await (
      await fetch(`${url}/api/pool/browser-login/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'quark', label: '双保险测试号' }),
      })
    ).json();
    assert.equal(started.ok, true);
    const sid = started.sessionId;

    const focusRes = await (
      await fetch(`${url}/api/pan-workbench/pool/browser-login/focus`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid }),
      })
    ).json();
    assert.equal(focusRes.ok, true);
    assert.equal(focusRes.focused, true);

    const qrJson = await (await fetch(`${url}/api/pool/browser-login/qr?sessionId=${encodeURIComponent(sid)}`)).json();
    assert.equal(qrJson.ok, true);
    assert.equal(qrJson.strategy, 'qr_element');
    assert.ok(qrJson.dataUrl.startsWith('data:image/png;base64,'));

    const qrRawRes = await fetch(`${url}/api/pan-workbench/pool/browser-login/qr?sessionId=${encodeURIComponent(sid)}&raw=1`);
    assert.equal(qrRawRes.status, 200);
    assert.ok(String(qrRawRes.headers.get('content-type') || '').includes('image/png'));
    const rawBuf = Buffer.from(await qrRawRes.arrayBuffer());
    assert.equal(rawBuf[0], 0x89);
    assert.equal(rawBuf[1], 0x50);

    await fetch(`${url}/api/pool/browser-login/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: sid }),
    });
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // C. Windows 真机实测：真实拉起本机 Edge 前台可见窗（夸克 + 百度 + 迅雷冷启动）-> 校验 CDP + Chrome_WidgetWin_1 + IsWindowVisible + Rect(140,70,1240x820) + 真实二维码 PNG -> 立即 cancel 清理
  if (process.platform === 'win32' && detectLocalBrowser().available) {
    const liveMgr = new BrowserLoginManager({ pool: {}, pollIntervalMs: 30000 });
    for (const check of [
      { provider: 'quark', hostPart: 'pan.quark.cn', expectStrategy: 'qr_element' },
      { provider: 'baidu', hostPart: 'passport.baidu.com', expectStrategy: 'qr_element' },
      { provider: 'xunlei', hostPart: 'pan.xunlei.com', expectStrategy: 'qr_element' },
    ]) {
      const liveStart = await liveMgr.startSession({ provider: check.provider, label: `真机可见窗校验_${check.provider}` });
      assert.equal(liveStart.ok, true);
      assert.ok(
        ['win32_wscript', 'win32_start_process'].includes(liveStart.session.launchMode),
        `Windows 启动模式应为 WScript/Start-Process，实际: ${liveStart.session.launchMode}`
      );
      const sess = liveMgr._sessions.get(liveStart.sessionId);
      const liveProfileDir = sess._profileDir;
      try {
        const cdpRes = await fetch(`http://127.0.0.1:${sess._port}/json/list`);
        assert.equal(cdpRes.status, 200);
        const targets = await cdpRes.json();
        assert.ok(
          targets.some((t) => t.type === 'page' && String(t.url || '').includes(check.hostPart)),
          `真机 CDP /json/list 应包含真实 ${check.hostPart} 页面`
        );

        const liveFocus = await liveMgr.focusSession(liveStart.sessionId);
        assert.equal(liveFocus.ok, true);
        assert.equal(liveFocus.windowVisible, true, 'Win32 IsWindowVisible(hwnd) 必须为 true');
        assert.ok(Number(liveFocus.hwnd) !== 0, `真机 Edge 主窗 HWND 必须非 0，实际: ${liveFocus.hwnd}`);
        assert.ok(
          liveFocus.rect && liveFocus.rect.width >= 1000 && liveFocus.rect.height >= 700 && liveFocus.rect.left >= 0 && liveFocus.rect.top >= 0,
          `真机 Edge 主窗必须落在主屏可见区而非 50x50 幽灵窗，实际 rect: ${JSON.stringify(liveFocus.rect)}`
        );

        let liveQr = null;
        for (let attempt = 0; attempt < 8; attempt++) {
          await new Promise((r) => setTimeout(r, attempt === 0 ? 1800 : 1000));
          liveQr = await liveMgr.captureLoginQr(liveStart.sessionId, { refresh: true });
          if (liveQr.ok) break;
        }
        assert.equal(liveQr?.ok, true, `${check.provider} 应成功截取真实官方二维码`);
        assert.equal(liveQr.strategy, check.expectStrategy, `${check.provider} 应精准定位二维码元素而非宣传着陆页`);
        assert.ok(liveQr.dataUrl.startsWith('data:image/png;base64,'));
        assert.ok(liveQr.buffer.length > 500 && liveQr.buffer[0] === 0x89 && liveQr.buffer[1] === 0x50, '应截到真实 PNG 图像');
      } finally {
        const cancelLive = await liveMgr.cancelSession(liveStart.sessionId);
        assert.equal(cancelLive.ok, true);
        assert.equal(fs.existsSync(liveProfileDir), false, '真机实测结束后必须彻底删除临时 profile 目录');
      }
    }
  }
});

test('15. AI Agent 顶栏动态画布 SSE 联动 + pan_relay 流式真探活（拒首页HTML）+ 资料库死链跨盘补链 + 全量按钮真逻辑', async () => {
  const tmp = makeTempDir('heyang-pan-agent-heal-');
  const sampleBuf = Buffer.from('HEAL-BRIDGE-PAYLOAD', 'utf8');
  let agentTurn = 0;

  const mockHttp = async (url, opts) => {
    const u = String(url);
    // 1. 模拟 AI 模型网关（2 轮：调 pool_overview -> 最终中文回答）
    if (u.endsWith('/models')) {
      return mockJsonRes({ data: [{ id: 'gptfree-pool/gpt-6-luna' }] });
    }
    if (u.endsWith('/chat/completions')) {
      agentTurn += 1;
      if (agentTurn === 1) {
        return mockJsonRes({ choices: [{ message: { content: '{"tool":"pool_overview","arguments":{}}' } }] });
      }
      return mockJsonRes({ choices: [{ message: { content: '已完成全部号池容量巡检，一切正常。' } }] });
    }
    // 2. 模拟只返回首页 HTML 的假 Pan-Relay 站点（/api/search_stream 404，首页 HTML 200）
    if (u.startsWith('http://html-only.mock/')) {
      if (u.includes('/api/')) return mockJsonRes('Not Found', 404, { 'content-type': 'text/plain' });
      return mockJsonRes('<html><body><h1>普通网页首页</h1></body></html>', 200, { 'content-type': 'text/html' });
    }
    // 3. 模拟真实 Pan-Relay SSE 流式接口
    if (u.startsWith('http://real-relay.mock/api/search_stream')) {
      const sseBody = [
        `data: ${JSON.stringify({ type: 'results', results: [['tg', '测试课件', 'https://pan.quark.cn/s/test999', '夸克网盘', '2026-05-01']] })}`,
        `data: ${JSON.stringify({ type: 'complete', results: [['tg', '测试课件', 'https://pan.quark.cn/s/test999', '夸克网盘', '2026-05-01']] })}`,
      ].join('\n\n');
      return mockJsonRes(sseBody, 200, { 'content-type': 'text/event-stream' });
    }
    // 4. 模拟测活：夸克活、百度死
    if (u.includes('drive-pc.quark.cn') || u.includes('pan.quark.cn/s/alive_q1')) {
      return mockJsonRes({ code: 0, status: 200, data: { stoken: 'ok_tok', title: '存活夸克资料' } });
    }
    if (u.includes('pan.baidu.com/s/1dead_b1')) {
      return mockJsonRes('<html><body>啊哦，你来晚了，分享的文件已经被取消了</body></html>', 200, { 'content-type': 'text/html' });
    }
    return mockJsonRes({ ok: true });
  };

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    httpClient: mockHttp,
    providerFactory: ({ account }) => {
      if (account.provider === 'quark') {
        return {
          async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 }; },
          async ensureDir({ dirName }) { return { ok: true, fid: `d_${dirName}` }; },
          async transferShareUrl() { return { ok: true, share_title: '补链资料', saved_fids: ['qf_h1'] }; },
          async listSavedFiles() { return { ok: true, files: [{ fid: 'qf_h1', file_name: 'heal.pdf', relPath: 'heal.pdf', size: sampleBuf.length }], totalBytes: sampleBuf.length }; },
          async downloadFileToLocal(fid, localPath) { fs.mkdirSync(path.dirname(localPath), { recursive: true }); fs.writeFileSync(localPath, sampleBuf); return { ok: true, localPath, size: sampleBuf.length }; },
          async deleteFiles({ fids }) { return { ok: true, deleted_fids: fids }; },
        };
      }
      if (account.provider === 'baidu') {
        return {
          async checkAuthAndQuota() { return { ok: true, total: 4e12, used: 1e12, free: 3e12 }; },
          async uploadLocalFile({ localPath }) { return { ok: true, verified: true, fs_id: 'bd_healed_1', fid: 'bd_healed_1', file_name: path.basename(localPath), size: sampleBuf.length }; },
          async createShareLink() { return { ok: true, share_url: 'https://pan.baidu.com/s/1healed_bd_new', passcode: 'hl88' }; },
        };
      }
      return null;
    },
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // A. AI Agent SSE topology.pulse 高密度联动断言（严格锁模：先选定模型再对话）
    await fetch(`${url}/api/agent/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerPreset: 'magpie', model: 'gptfree-pool/gpt-6-luna' }),
    });
    const agentPulses = [];
    srv.runtime.eventBus.on('topology.pulse', (ev) => {
      if (ev.source === 'agent') agentPulses.push(ev);
    });
    const chatRes = await (
      await fetch(`${url}/api/agent/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '帮我巡检所有网盘号池剩余容量' }),
      })
    ).json();
    assert.equal(chatRes.ok, true);
    assert.ok(agentPulses.some((p) => p.agentActive === true && p.phase === 'thinking' && p.stage === 1), 'Agent 开始思考应发出 stage=1 活跃脉冲');
    assert.ok(
      agentPulses.some((p) => p.agentActive === true && p.phase === 'tool_call' && p.toolName === 'pool_overview' && p.stage === 4 && p.providers.includes('quark')),
      'Agent 调用 pool_overview 应发出 stage=4 及网盘节点列表脉冲'
    );
    assert.ok(
      agentPulses.some((p) => p.agentActive === true && p.phase === 'tool_result' && p.toolName === 'pool_overview'),
      'Agent 工具完成应发出 tool_result 脉冲'
    );
    assert.equal(agentPulses[agentPulses.length - 1].agentActive, false, 'Agent 回答结束必须复位 agentActive=false');

    // B. POST /api/sources/:id/test：pan_relay 必须真实探测 /api/search_stream，拒绝首页 HTML 假通过
    const fakeHtmlSrc = await (
      await fetch(`${url}/api/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '普通HTML误配源', type: 'pan_relay', baseUrl: 'http://html-only.mock' }),
      })
    ).json();
    const failTest = await fetch(`${url}/api/sources/${fakeHtmlSrc.source.id}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(failTest.status, 400);
    const failBody = await failTest.json();
    assert.equal(failBody.ok, false);
    assert.equal(failBody.code, 'STREAM_API_UNREACHABLE');

    const realSrc = await (
      await fetch(`${url}/api/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '真流式源', type: 'pan_relay', baseUrl: 'http://real-relay.mock' }),
      })
    ).json();
    const okTest = await (await fetch(`${url}/api/sources/${realSrc.source.id}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    assert.equal(okTest.ok, true);
    assert.equal(okTest.protocol, 'pan_relay_sse');
    assert.equal(okTest.sampleCount, 1);

    // C. POST /api/pool/probe-all 一键全池探活
    srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克补链号', credential: 'demo_quark_cookie=fake_heal' });
    srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度补链号', credential: 'BDUSS=demo_fake_bduss_heal' });
    const probeAllRes = await (await fetch(`${url}/api/pool/probe-all`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    assert.equal(probeAllRes.ok, true);
    assert.equal(probeAllRes.succeeded, 2);

    // D. POST /api/library/:id/heal：夸克存活 + 百度死链 -> 跨盘桥接自动补链落库替换死链
    const createdLib = await (
      await fetch(`${url}/api/library`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '待跨盘补链资料',
          links: [
            { provider: 'quark', shareUrl: 'https://pan.quark.cn/s/alive_q1', status: 'alive', alive: true },
            { provider: 'baidu', shareUrl: 'https://pan.baidu.com/s/1dead_b1', status: 'dead', alive: false, isVoid: true },
          ],
        }),
      })
    ).json();
    const healRes = await (
      await fetch(`${url}/api/library/${createdLib.item.id}/heal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(healRes.ok, true);
    assert.equal(healRes.healedCount, 1);
    assert.equal(healRes.healed[0].via, 'cross_disk_bridge');
    assert.equal(healRes.healed[0].shareUrl, 'https://pan.baidu.com/s/1healed_bd_new');
    assert.equal(healRes.item.deadLinkCount, 0, '补链落库后死链计数应归零');
    assert.ok(healRes.item.links.some((l) => l.provider === 'baidu' && l.shareUrl === 'https://pan.baidu.com/s/1healed_bd_new'));

    // E. 资料库导出 promo 格式校验
    const promoExp = await (
      await fetch(`${url}/api/library/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ format: 'promo' }),
      })
    ).json();
    assert.equal(promoExp.ok, true);
    assert.ok(String(promoExp.content || '').includes('https://pan.baidu.com/s/1healed_bd_new'));
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('16. 免 Token Telegram 公开频道聚合搜索（混排清洗导入/代理参数/合规过滤）+ 私有收益库优先置顶', async () => {
  const tmp = makeTempDir('heyang-pan-tg-');
  const parsed = parseTelegramChannelList('@TechShare_CN, https://t.me/OpenDocsHub\nhttps://t.me/s/TechShare_CN\nt.me/StudyPack_2026 invalid!!');
  assert.deepEqual(parsed.channels, ['TechShare_CN', 'OpenDocsHub', 'StudyPack_2026']);
  assert.equal(parsed.invalid.length, 1);

  const requestedUrls = [];
  const requestedProxies = [];
  const mockHttp = async (url, opts) => {
    const u = String(url);
    requestedUrls.push(u);
    if (opts?.proxyUrl) requestedProxies.push(opts.proxyUrl);
    if (u.includes('t.me/s/TechShare_CN')) {
      return mockJsonRes(
        `<html><body>
          <div class="tgme_widget_message_wrap">
            <div class="tgme_widget_message_text">
              Python 办公自动化进阶合集<br/>
              链接：<a href="https://pan.quark.cn/s/tg_qk_001">https://pan.quark.cn/s/tg_qk_001</a> 提取码：ab12
            </div>
            <time datetime="2026-05-01T10:00:00+00:00"></time>
          </div>
          <div class="tgme_widget_message_wrap">
            <div class="tgme_widget_message_text">
              成人色情禁片全集<br/>
              <a href="https://pan.quark.cn/s/tg_bad_999">https://pan.quark.cn/s/tg_bad_999</a>
            </div>
          </div>
        </body></html>`,
        200,
        { 'content-type': 'text/html' }
      );
    }
    return mockJsonRes('<html><body></body></html>', 200, { 'content-type': 'text/html' });
  };

  const srv = createPanWorkbenchServer({ dataDir: path.join(tmp, 'data'), httpClient: mockHttp, startAutoPostTimer: false });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // 写入一条本地私有收益库资源，测试优先置顶
    await fetch(`${url}/api/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Python 自动化私有收益精品课',
        category: 'courseware',
        links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/my_private_lib_01', passcode: 'my88', status: 'alive', alive: true }],
      }),
    });

    // 批量导入 TG 公开频道清单 + 代理配置
    const imp = await (
      await fetch(`${url}/api/sources/telegram/import-channels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: '@TechShare_CN\nhttps://t.me/s/OpenDocsHub\nhttps://t.me/TechShare_CN',
          proxyUrl: 'http://127.0.0.1:7890',
        }),
      })
    ).json();
    assert.equal(imp.ok, true);
    assert.equal(imp.totalChannels, 2);
    assert.equal(imp.source.type, 'telegram_channels');
    assert.equal(imp.source.proxyUrl, 'http://127.0.0.1:7890');

    // 搜盘：私有收益库应排第 1 位，TG 频道合规结果紧随其后，违规条被拦截
    const searchRes = await (
      await fetch(`${url}/api/discover/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Python', prioritizeLibrary: true }),
      })
    ).json();
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.privateLibraryCount, 1);
    assert.equal(searchRes.items[0].fromPrivateLibrary, true);
    assert.equal(searchRes.items[0].badge, '私有收益库');
    assert.equal(searchRes.items[0].shareUrl, 'https://pan.quark.cn/s/my_private_lib_01');
    assert.ok(searchRes.items.some((i) => i.shareUrl === 'https://pan.quark.cn/s/tg_qk_001' && i.passcode === 'ab12'));
    assert.ok(!searchRes.items.some((i) => i.shareUrl.includes('tg_bad_999')), 'TG 频道中的违规条目必须被合规守门员拦截');
    assert.ok(searchRes.filteredOutCount >= 1);
    assert.ok(requestedProxies.includes('http://127.0.0.1:7890'));
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('17. 在线网盘文件管理（目录浏览/建目录/防删根/批量重命名实时预览与冲突检测/勾选批量流式下载）', async () => {
  const tmp = makeTempDir('heyang-pan-fm-');
  const dlTargetDir = path.join(tmp, 'downloads');

  // 纯函数预览 & 冲突检测验证
  const previewCheck = buildBatchRenamePreview(
    [
      { fid: 'f1', name: '【加微免费领】第一课 Python基础.mp4', isDir: false },
      { fid: 'f2', name: '第二课 数据处理.mp4', isDir: false },
    ],
    {
      stripAds: true,
      prefix: '禾杨_',
      suffix: '_HD',
      find: '第(.)课',
      replace: 'EP$1',
      useRegex: true,
      sequence: { enabled: true, start: 1, padWidth: 2, separator: '_', position: 'prefix' },
    }
  );
  assert.equal(previewCheck.ok, true);
  assert.equal(previewCheck.changedCount, 2);
  assert.equal(previewCheck.conflictCount, 0);
  assert.equal(previewCheck.previews[0].after, '01_禾杨_EP一 Python基础_HD.mp4');
  assert.equal(previewCheck.previews[1].after, '02_禾杨_EP二 数据处理_HD.mp4');

  // 重名冲突检测
  const conflictCheck = buildBatchRenamePreview(
    [
      { fid: 'f1', name: 'a.pdf', isDir: false },
      { fid: 'f2', name: 'b.pdf', isDir: false },
    ],
    { find: '[ab]', replace: 'same', useRegex: true }
  );
  assert.equal(conflictCheck.conflictCount, 2);

  const renamedCalls = [];
  const deletedCalls = [];
  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    startAutoPostTimer: false,
    providerFactory: () => ({
      async listDir() {
        return {
          ok: true,
          files: [
            { fid: 'dir_1', file_name: '01_课件目录', dir: true, size: 0, updated_at: 1710000000 },
            { fid: 'f_101', file_name: '旧名_01.pdf', dir: false, size: 1024, updated_at: 1710000001 },
            { fid: 'f_102', file_name: '旧名_02.pdf', dir: false, size: 2048, updated_at: 1710000002 },
          ],
          total: 3,
        };
      },
      async createDir({ fileName }) {
        return { ok: true, fid: 'dir_new_99', file_name: fileName };
      },
      async deleteFiles({ fids }) {
        deletedCalls.push(...fids);
        return { ok: true, deleted_fids: fids };
      },
      async renameFile({ fid, fileName }) {
        renamedCalls.push({ fid, fileName });
        return { ok: true, fid, file_name: fileName };
      },
      async downloadFileToLocal(fid, localPath, onProgress) {
        fs.mkdirSync(path.dirname(localPath), { recursive: true });
        const buf = Buffer.from(`CLOUD-CONTENT-${fid}`, 'utf8');
        fs.writeFileSync(localPath, buf);
        if (onProgress) onProgress({ downloadedBytes: buf.length, totalBytes: buf.length, percent: 100, speedBps: 1048576 });
        return { ok: true, localPath, size: buf.length, speedBps: 1048576 };
      },
    }),
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    const acc = srv.runtime.pool.createAccount({ provider: 'quark', name: '文件管理测试号', credential: 'demo_quark_cookie=fake_fm' });

    const listRes = await (await fetch(`${url}/api/files/list?accountId=${encodeURIComponent(acc.id)}&dirId=0`)).json();
    assert.equal(listRes.ok, true);
    assert.equal(listRes.items.length, 3);
    assert.equal(listRes.items[0].isDir, true, '文件夹应排在最前面');

    const mkdirRes = await (
      await fetch(`${url}/api/files/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: acc.id, parentDirId: '0', name: '新建整理区' }),
      })
    ).json();
    assert.equal(mkdirRes.ok, true);
    assert.equal(mkdirRes.fid, 'dir_new_99');

    // 禁止删除根目录硬保护
    const badDel = await fetch(`${url}/api/files/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: acc.id, items: [{ fid: '0', path: '/' }] }),
    });
    assert.equal(badDel.status, 400);

    const delOk = await (
      await fetch(`${url}/api/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: acc.id, items: [{ fid: 'f_102' }] }),
      })
    ).json();
    assert.equal(delOk.ok, true);
    assert.deepEqual(deletedCalls, ['f_102']);

    // 预览 + 应用批量重命名
    const prevApi = await (
      await fetch(`${url}/api/files/batch-rename/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ fid: 'f_101', name: '旧名_01.pdf', isDir: false }],
          rules: { find: '旧名', replace: '禾杨精选' },
        }),
      })
    ).json();
    assert.equal(prevApi.ok, true);
    assert.equal(prevApi.previews[0].after, '禾杨精选_01.pdf');

    const applyApi = await (
      await fetch(`${url}/api/files/batch-rename/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: acc.id, previews: prevApi.previews }),
      })
    ).json();
    assert.equal(applyApi.ok, true);
    assert.equal(applyApi.succeeded, 1);
    assert.equal(renamedCalls[0].fileName, '禾杨精选_01.pdf');

    // 批量下载到本地异步任务
    const dlTaskRes = await fetch(`${url}/api/files/batch-download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: acc.id,
        localDir: dlTargetDir,
        files: [{ fid: 'f_101', name: '禾杨精选_01.pdf', sizeBytes: 1024 }],
      }),
    });
    assert.equal(dlTaskRes.status, 202);
    const dlQueued = await dlTaskRes.json();

    let doneTask = null;
    for (let i = 0; i < 30; i++) {
      const t = await (await fetch(`${url}/api/tasks/${dlQueued.task.id}`)).json();
      if (['completed', 'failed'].includes(t.task?.status)) {
        doneTask = t.task;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(doneTask?.status, 'completed');
    assert.equal(fs.readFileSync(path.join(dlTargetDir, '禾杨精选_01.pdf'), 'utf8'), 'CLOUD-CONTENT-f_101');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('18. 局域网/公网手机扫码远程操控（离线原生 ISO QR SVG + 32位令牌鉴权 + 非本机隔离舱仍强拦截 403）', async () => {
  const tmp = makeTempDir('heyang-pan-remote-');
  // 校验离线原生 QR SVG 编码器（支持长 URL + 含正确 viewBox 与 Finder Path）
  const qr = generateQrSvg('https://pan.example.com/?token=0123456789abcdef0123456789abcdef');
  assert.ok(qr.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(qr.svg.includes('<path d="M'));
  assert.ok(qr.version >= 2 && qr.size >= 25);

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    startAutoPostTimer: false,
    networkInterfacesFn: () => ({
      WLAN: [{ address: '192.168.31.88', family: 'IPv4', internal: false }],
      Ethernet: [{ address: '10.0.0.12', family: 'IPv4', internal: false }],
    }),
  });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    const info1 = await (await fetch(`${url}/api/remote/info`)).json();
    assert.equal(info1.ok, true);
    assert.equal(info1.selectedLanIp, '192.168.31.88', '192.168.* 应优先排序');
    assert.ok(info1.qrSvg.startsWith('<svg '));

    // 开启手机远程访问 + 设置公网域名 + 生成 32 位安全令牌
    const updated = await (
      await fetch(`${url}/api/remote/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          publicUrl: 'https://pan.heyang-demo.example',
          rotateToken: true,
        }),
      })
    ).json();
    assert.equal(updated.ok, true);
    assert.equal(updated.enabled, true);
    assert.equal(updated.accessTokenEnabled, true);
    assert.ok(updated.mobileUrl.startsWith('https://pan.heyang-demo.example/?token='));
    assert.ok(updated.qrSvg.includes('<svg '));

    const mobileToken = new URL(updated.mobileUrl).searchParams.get('token');
    assert.equal(mobileToken.length, 32);

    // 模拟非 loopback 手机访问：无 token -> 401；带正确 token -> 200；但访问隔离舱依然强制 403！
    const unauthRes = await fetch(`${url}/api/pool/overview?skipEnv=1`, {
      headers: { 'X-Forwarded-For': '192.168.31.105' },
    });
    assert.equal(unauthRes.status, 401);

    const authOkRes = await fetch(`${url}/api/pool/overview?skipEnv=1`, {
      headers: { 'X-Forwarded-For': '192.168.31.105', Authorization: `Bearer ${mobileToken}` },
    });
    assert.equal(authOkRes.status, 200);

    const isoBlocked = await fetch(`${url}/api/isolation/status`, {
      headers: { 'X-Forwarded-For': '192.168.31.105', Authorization: `Bearer ${mobileToken}` },
    });
    assert.equal(isoBlocked.status, 403, '即使带合法远程手机令牌，非本机访问私密隔离舱仍必须 403');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('19. 多渠道实时通知推送（6 渠道凭据加密脱敏 / 钉钉飞书 HMAC 加签 / 一键测试推送与 50 条日志持久化）', async () => {
  const tmp = makeTempDir('heyang-pan-notify-');
  const dSign = computeDingtalkSign('demo_ding_secret', 1710000000000);
  assert.ok(dSign.sign.length > 10);
  const fSign = computeFeishuSign('demo_feishu_secret', 1710000000);
  assert.ok(fSign.sign.length > 10);

  const sentRequests = [];
  const mockHttp = async (url, opts) => {
    sentRequests.push({ url: String(url), headers: opts.headers, body: opts.body });
    return mockJsonRes({ errcode: 0, code: 200, errmsg: 'ok' });
  };

  const srv = createPanWorkbenchServer({ dataDir: path.join(tmp, 'data'), httpClient: mockHttp, startAutoPostTimer: false });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    const putRes = await (
      await fetch(`${url}/api/notify/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          channels: {
            wecom: { enabled: true, webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=demo_wecom_key' },
            dingtalk: {
              enabled: true,
              webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=demo_ding_tok',
              secret: 'demo_ding_secret_001',
            },
            feishu: {
              enabled: true,
              webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/demo_feishu_hook',
              secret: 'demo_feishu_secret_001',
            },
            serverchan: { enabled: true, sendKey: 'SCT_demo_sendkey_001' },
            pushplus: { enabled: true, token: 'demo_pushplus_tok_001' },
            custom_webhook: { enabled: true, url: 'https://hook.example.com/pan-events' },
          },
          events: { task_completed: true, cross_disk_completed: true, dead_link_alert: true },
        }),
      })
    ).json();
    assert.equal(putRes.ok, true);
    assert.equal(putRes.channels.dingtalk.configured, true);
    assert.equal(putRes.channels.dingtalk.hasSecret, true);
    assert.ok(!JSON.stringify(putRes).includes('demo_ding_secret_001'), '通知配置 API 严禁泄漏明文密钥');

    const testRes = await (
      await fetch(`${url}/api/notify/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '6渠道联调测试' }),
      })
    ).json();
    assert.equal(testRes.ok, true);
    assert.equal(testRes.succeeded, 6, '全部 6 种通知渠道应全部发送成功');
    assert.ok(sentRequests.some((r) => r.url.includes('oapi.dingtalk.com') && r.url.includes('&sign=')));
    assert.ok(sentRequests.some((r) => r.url.includes('open.feishu.cn') && String(r.body).includes('"sign"')));

    const logsRes = await (await fetch(`${url}/api/notify/logs`)).json();
    assert.equal(logsRes.ok, true);
    assert.equal(logsRes.logs.length, 6);
    assert.ok(logsRes.logs.every((l) => l.status === 'sent'));
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('20. 一键数据完整备份与换机无损迁移（PBKDF2+AES-256-GCM 凭据端到端加密 / 错口令401 / 跨机无损恢复）', async () => {
  const tmpA = makeTempDir('heyang-pan-bk-a-');
  const tmpB = makeTempDir('heyang-pan-bk-b-');

  const srvA = createPanWorkbenchServer({ dataDir: path.join(tmpA, 'data'), startAutoPostTimer: false });
  const srvB = createPanWorkbenchServer({ dataDir: path.join(tmpB, 'data'), startAutoPostTimer: false });
  const { url: urlA } = await srvA.listen(0, '127.0.0.1');
  const { url: urlB } = await srvB.listen(0, '127.0.0.1');

  try {
    // 机器 A 构造全套数据（账号凭据、搜索源、资料库、自定义模板、通知配置）
    const acc = srvA.runtime.pool.createAccount({ provider: 'quark', name: '换机主力夸克号', credential: 'demo_quark_cookie=fake_migrate_secret_99' });
    await fetch(`${urlA}/api/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '换机无损迁移测试资料包',
        links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/migrate_item_01', passcode: 'mg01' }],
      }),
    });
    await fetch(`${urlA}/api/sources`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '迁移源', type: 'pan_relay', baseUrl: 'https://relay.example.com' }),
    });

    // 1. 含凭据但口令不足 6 位 -> 必须拒绝 400
    const shortPassRes = await fetch(`${urlA}/api/backup/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ includeCredentials: true, passphrase: '123' }),
    });
    assert.equal(shortPassRes.status, 400);

    // 2. 不含凭据导出 -> 严禁包含明文凭据
    const noCredExp = await (
      await fetch(`${urlA}/api/backup/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeCredentials: false }),
      })
    ).json();
    assert.equal(noCredExp.ok, true);
    assert.ok(!JSON.stringify(noCredExp.backup).includes('fake_migrate_secret_99'));

    // 3. 含加密凭据导出 -> 密文块存在且不含明文
    const withCredExp = await (
      await fetch(`${urlA}/api/backup/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ includeCredentials: true, passphrase: 'HeyangMigrate#2026' }),
      })
    ).json();
    assert.equal(withCredExp.ok, true);
    assert.ok(withCredExp.backup.encryptedSecrets?.ciphertext);
    assert.ok(!JSON.stringify(withCredExp.backup).includes('fake_migrate_secret_99'), '加密备份包绝不能出现明文凭据');

    // 4. 在新机 B 上使用错误口令导入 -> 401 拦截且不写入任何脏数据
    const wrongPassImp = await fetch(`${urlB}/api/backup/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ backup: withCredExp.backup, passphrase: 'WrongPass999', mode: 'replace' }),
    });
    assert.equal(wrongPassImp.status, 401);
    assert.equal(srvB.runtime.pool.listAccounts().length, 0);

    // 5. 使用正确口令在新机 B 无损恢复 -> 账号凭据用新机主密钥重加密落盘且可正确解密！
    const okImp = await (
      await fetch(`${urlB}/api/backup/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backup: withCredExp.backup, passphrase: 'HeyangMigrate#2026', mode: 'replace' }),
      })
    ).json();
    assert.equal(okImp.ok, true);
    assert.equal(okImp.credentialsRestored, true);
    assert.equal(okImp.restored.accounts, 1);
    assert.equal(okImp.restored.libraryItems, 1);
    assert.equal(okImp.restored.sources, 1);

    const restoredRow = srvB.runtime.pool.getAccountRow(acc.id);
    assert.ok(restoredRow.credential_enc.startsWith('hyv1:'));
    assert.equal(srvB.runtime.vault.decrypt(restoredRow.credential_enc), 'demo_quark_cookie=fake_migrate_secret_99');
  } finally {
    await srvA.close();
    await srvB.close();
    fs.rmSync(tmpA, { recursive: true, force: true });
    fs.rmSync(tmpB, { recursive: true, force: true });
  }
});

test('21. 9 大平台排版模板工坊 + 合规群机器人定时推送队列（OneBot重试+日志）+ Agent/MCP 新工具全量注册', async () => {
  const tmp = makeTempDir('heyang-pan-promo-');
  let onebotCalls = 0;

  const mockHttp = async (url, opts) => {
    const u = String(url);
    if (u.includes('/send_group_msg')) {
      onebotCalls += 1;
      // 模拟第 1 次失败，第 2 次重试成功
      if (onebotCalls === 1) return mockJsonRes({ status: 'failed', wording: 'temporary timeout' }, 502);
      return mockJsonRes({ status: 'ok', retcode: 0, data: { message_id: 88801 } }, 200);
    }
    return mockJsonRes({ errcode: 0 });
  };

  const srv = createPanWorkbenchServer({ dataDir: path.join(tmp, 'data'), httpClient: mockHttp, startAutoPostTimer: false });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // A. 验证预置 9 大平台合规模板全部到位（含新增抖音与闲鱼模板）
    const tpls = await (await fetch(`${url}/api/promo/templates`)).json();
    assert.equal(tpls.ok, true);
    assert.equal(tpls.templates.length, 9);
    const platIds = tpls.templates.map((t) => t.platform).sort();
    assert.deepEqual(platIds, [
      'bilibili',
      'douyin',
      'qq_channel',
      'qq_group',
      'tieba',
      'weibo',
      'xianyu',
      'xiaohongshu',
      'zhihu',
    ]);

    // 新增自定义模板并渲染小红书/微博排版
    const customTpl = await (
      await fetch(`${url}/api/promo/templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform: 'xiaohongshu',
          name: '小红书极简自定义版',
          hashtags: ['效率提升', '工具箱'],
          footerText: '收藏防走丢',
          blocks: [
            { id: 'title', enabled: true },
            { id: 'links', enabled: true },
            { id: 'hashtags', enabled: true },
            { id: 'footer', enabled: true },
          ],
        }),
      })
    ).json();
    assert.equal(customTpl.ok, true);

    const itemRes = await (
      await fetch(`${url}/api/library`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '2026 职场述职 PPT 高级模板包',
          category: 'ppt',
          summary: '包含 120 套极简商务模板',
          links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/ppt_promo_01', passcode: 'pp88', status: 'alive', alive: true }],
        }),
      })
    ).json();

    const rendered = await (
      await fetch(`${url}/api/promo/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: customTpl.template.id, itemIds: [itemRes.item.id] }),
      })
    ).json();
    assert.equal(rendered.ok, true);
    assert.ok(rendered.text.includes('2026 职场述职 PPT 高级模板包'));
    assert.ok(rendered.text.includes('https://pan.quark.cn/s/ppt_promo_01'));
    assert.ok(rendered.text.includes('#效率提升'));

    // B. 合规群机器人定时推送：拒绝非合规模拟发帖协议
    const illegalBot = await fetch(`${url}/api/autopost/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '非法脚本', platform: 'xiaohongshu_bot', endpoint: 'http://x' }),
    });
    assert.equal(illegalBot.status, 400);

    // 创建 OneBot / NapCat QQ 群机器人任务并立即运行（验证失败重试最多 3 次后成功落日志）
    const apTask = await (
      await fetch(`${url}/api/autopost/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'QQ 交流主群定时推送',
          enabled: true,
          platform: 'onebot_qq',
          targetId: '100861234',
          endpoint: 'http://127.0.0.1:3000',
          secret: 'demo_onebot_token',
          templateId: 'tpl_builtin_qq_group',
          intervalMinutes: 60,
        }),
      })
    ).json();
    assert.equal(apTask.ok, true);
    assert.equal(apTask.task.hasEndpoint, true);

    const runNow = await (
      await fetch(`${url}/api/autopost/tasks/${apTask.task.id}/run-now`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retryDelayMs: 10 }),
      })
    ).json();
    assert.equal(runNow.ok, true);
    assert.equal(runNow.attempts, 2, '第 1 次失败后应自动重试并在第 2 次成功');

    const apLogs = await (await fetch(`${url}/api/autopost/logs?taskId=${apTask.task.id}`)).json();
    assert.equal(apLogs.ok, true);
    assert.equal(apLogs.logs.length, 1);
    assert.equal(apLogs.logs[0].status, 'sent');

    // C. 校验 AI Agent (19 工具) 与 MCP (18 工具) 新工具全部注册且隔离舱零暴露
    const agentTools = await (await fetch(`${url}/api/agent/tools`)).json();
    const agentToolNames = agentTools.tools.map((t) => t.name);
    for (const expected of ['batch_rename_cloud_files', 'render_platform_promo', 'send_test_notification', 'export_backup_summary']) {
      assert.ok(agentToolNames.includes(expected), `AI Agent 应注册新工具 ${expected}`);
    }
    assert.ok(!agentToolNames.some((n) => /isolation|personal_vault/i.test(n)), 'AI Agent 严禁暴露隔离舱工具');

    const mcpToolNames = buildMcpTools().map((t) => t.name);
    for (const expected of ['batch_rename_cloud_files', 'render_platform_promo', 'send_test_notification', 'export_backup_summary']) {
      assert.ok(mcpToolNames.includes(expected), `MCP Server 应注册新工具 ${expected}`);
    }
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function readZipEntryNames(zipBuffer) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const names = [];
  let offset = 0;
  while (offset + 46 <= buf.length) {
    const idx = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), offset);
    if (idx === -1 || idx + 46 > buf.length) break;
    const nameLen = buf.readUInt16LE(idx + 28);
    const extraLen = buf.readUInt16LE(idx + 30);
    const commentLen = buf.readUInt16LE(idx + 32);
    const nameStart = idx + 46;
    if (nameStart + nameLen > buf.length) break;
    names.push(buf.subarray(nameStart, nameStart + nameLen).toString('utf8'));
    offset = nameStart + nameLen + extraLen + commentLen;
  }
  return names;
}

test('22. 可控品牌配套件（Brand Kit）全量闭环：默认关闭/安全格式/4大时机/防误删母本/隔离舱硬跳过/Agent+MCP 工具', async () => {
  const tmp = makeTempDir('heyang-pan-brand-kit-');
  const brandSrcDir = path.join(tmp, 'user_brand_masters');
  fs.mkdirSync(brandSrcDir, { recursive: true });

  // 准备合法本地图片母本与非法可执行文件
  const qrPosterPath = path.join(brandSrcDir, 'group_qr.png');
  fs.writeFileSync(
    qrPosterPath,
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
  );
  const badExePath = path.join(brandSrcDir, 'unsafe_script.exe');
  fs.writeFileSync(badExePath, 'MZ-FAKE-EXE');

  // 准备本地待上传目录（含原站广告 + 正常课件）
  const ingestDir = path.join(tmp, 'local_courseware_pack');
  fs.mkdirSync(ingestDir, { recursive: true });
  fs.writeFileSync(path.join(ingestDir, '01_AI实战讲义.pdf'), 'REAL-COURSEWARE-CONTENT');
  fs.writeFileSync(path.join(ingestDir, '更多资源加微信群.txt'), 'SPAM-AD');

  // 准备私密隔离舱本地文件
  const privateFile = path.join(tmp, 'private_family_note.txt');
  fs.writeFileSync(privateFile, 'PRIVATE-ONLY-DATA');

  // 记录调用轨迹以严格校验时序与载荷
  const quarkOps = [];
  const quarkUploadedZips = [];
  const baiduUploads = [];
  const baiduShareArgs = [];
  const gdriveUploads = [];
  const quarkDeletedFids = [];
  let failSecondBrandAssetOnce = false;
  let quarkUploadSeq = 0;
  let baiduUploadSeq = 0;

  const mockRcloneExec = async (bin, args) => {
    const joined = (args || []).join(' ');
    if (joined.includes('version')) return { stdout: 'rclone v1.69.0', stderr: '' };
    if (joined.includes('listremotes')) return { stdout: 'gdrive:\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const mockRcloneSpawn = (_bin, args) => {
    const emitter = new (class extends EventTarget {})();
    const listeners = {};
    const fakeChild = {
      stdout: { on() {} },
      stderr: { on() {} },
      on(evt, fn) {
        listeners[evt] = fn;
        if (evt === 'close') {
          setImmediate(() => {
            gdriveUploads.push({ args: [...args], localPath: args[1] || '' });
            fn(0);
          });
        }
      },
    };
    return fakeChild;
  };

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    execFileFn: mockRcloneExec,
    spawnFn: mockRcloneSpawn,
    providerFactory: ({ account }) => {
      if (account.provider === 'quark') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total_capacity: 6e12, use_capacity: 1e12, free_capacity: 5e12 };
          },
          async ensureDir({ dirName, pdirFid }) {
            quarkOps.push({ op: 'ensureDir', dirName, pdirFid });
            return { ok: true, fid: `qdir_${String(dirName || 'root').replace(/\W+/g, '_')}`, file_name: dirName };
          },
          async listDir({ pdirFid }) {
            quarkOps.push({ op: 'listDir', pdirFid });
            if (pdirFid === 'hist_dir_1') {
              return {
                ok: true,
                files: [
                  { fid: 'old_qr_fid_1', file_name: '00_旧群二维码.png', dir: false, size: 100 },
                  { fid: 'keep_doc_fid', file_name: '核心课件.pdf', dir: false, size: 2048 },
                ],
              };
            }
            return { ok: true, files: [] };
          },
          async deleteFiles({ fids }) {
            quarkOps.push({ op: 'deleteFiles', fids });
            quarkDeletedFids.push(...(fids || []));
            return { ok: true, deleted_fids: fids || [] };
          },
          async transferShareUrl({ shareUrl, toPdirFid }) {
            quarkOps.push({ op: 'transferShareUrl', shareUrl, toPdirFid });
            return { ok: true, share_title: '同盘转存课件包', saved_fids: ['q_saved_main_01'] };
          },
          async listSavedFiles() {
            return {
              ok: true,
              files: [{ fid: 'q_saved_main_01', file_name: '主讲义.pdf', relPath: '主讲义.pdf', size: 64 }],
              totalBytes: 64,
            };
          },
          async downloadFileToLocal(fid, localPath) {
            fs.mkdirSync(path.dirname(localPath), { recursive: true });
            fs.writeFileSync(localPath, 'BRIDGE-MAIN-FILE-CONTENT');
            return { ok: true, localPath, size: 24 };
          },
          async uploadLocalFile({ localPath, toPdirFid, fileName }) {
            quarkUploadSeq += 1;
            const finalName = fileName || path.basename(localPath);
            quarkOps.push({ op: 'uploadLocalFile', toPdirFid, fileName: finalName, localPath });
            if (failSecondBrandAssetOnce && finalName.endsWith('.md')) {
              failSecondBrandAssetOnce = false;
              return { ok: false, code: 'MOCK_SINGLE_ASSET_FAIL', message: '模拟单件品牌说明卡上传失败' };
            }
            if (localPath.endsWith('.zip')) {
              quarkUploadedZips.push({
                fileName: finalName,
                entries: readZipEntryNames(fs.readFileSync(localPath)),
              });
            }
            return { ok: true, verified: true, fid: `q_up_${quarkUploadSeq}`, file_name: finalName, size: fs.statSync(localPath).size };
          },
          async createShareLink({ fids, title }) {
            quarkOps.push({ op: 'createShareLink', fids: [...(fids || [])], title });
            return { ok: true, share_url: `https://pan.quark.cn/s/bk_share_${quarkOps.length}`, passcode: 'bk88', title };
          },
        };
      }
      if (account.provider === 'baidu') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total: 5e12, used: 1e12, free: 4e12 };
          },
          async uploadLocalFile({ localPath, remoteDir, fileName }) {
            baiduUploadSeq += 1;
            const finalName = fileName || path.basename(localPath);
            baiduUploads.push({ remoteDir, fileName: finalName, localPath });
            return {
              ok: true,
              verified: true,
              fs_id: `bd_up_${baiduUploadSeq}`,
              fid: `bd_up_${baiduUploadSeq}`,
              remote_path: `${remoteDir}/${finalName}`,
              file_name: finalName,
              size: fs.statSync(localPath).size,
            };
          },
          async createShareLink({ fsIds, fids, title }) {
            baiduShareArgs.push({ fsIds: [...(fsIds || [])], fids: [...(fids || [])], title });
            return { ok: true, share_url: 'https://pan.baidu.com/s/1bk_bridge_bd01', passcode: 'bd99' };
          },
        };
      }
      if (account.provider === 'google_drive') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total: 2e12, used: 1e11, free: 1.9e12 };
          },
          async uploadLocalFile({ localPath, remoteDir, fileName }) {
            const finalName = fileName || path.basename(localPath);
            const entries = localPath.endsWith('.zip') ? readZipEntryNames(fs.readFileSync(localPath)) : null;
            gdriveUploads.push({ remoteDir, fileName: finalName, localPath, entries });
            return { ok: true, verified: true, remote: 'gdrive', remote_path: `${remoteDir}/${finalName}` };
          },
        };
      }
      return null;
    },
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    const qAcc = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克品牌测试号', credential: 'demo_quark_cookie=fake_bk1' });
    srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度品牌测试号', credential: 'BDUSS=demo_fake_bduss_bk2' });
    srv.runtime.pool.createAccount({ provider: 'google_drive', name: 'Google冷备测试号', credential: { remote: 'gdrive' } });

    // 1. 默认关闭 + 零硬编码资产 + 双前缀路由验证（含前端兼容 brandKit.assets 聚合结构）
    const initState = await (await fetch(`${url}/api/brand-kit`)).json();
    assert.equal(initState.ok, true);
    assert.equal(initState.config.enabled, false, '品牌配套件默认必须关闭');
    assert.equal(initState.brandKit.enabled, false);
    assert.deepEqual(initState.brandKit.assets, []);
    assert.equal(initState.config.placement, 'root_pinned');
    assert.equal(initState.config.skipGoogleColdBackup, true);
    assert.equal(initState.assets.length, 0, '开箱必须零硬编码资产');

    // 拒绝危险后缀 .exe
    const badRes = await fetch(`${url}/api/pan-workbench/brand-kit/assets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'local_file', localPath: badExePath }),
    });
    assert.equal(badRes.status, 400);
    const badJson = await badRes.json();
    assert.equal(badJson.code, 'UNSUPPORTED_EXTENSION');

    // 添加 ① 本地二维码图片母本 + ② 在线 Markdown 说明卡
    const addedImg = await (
      await fetch(`${url}/api/brand-kit/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'local_file', localPath: qrPosterPath, displayName: '官方交流群二维码', pinnedPrefix: '00_' }),
      })
    ).json();
    assert.equal(addedImg.ok, true);
    assert.equal(addedImg.asset.targetFileNamePreview, '00_group_qr.png');

    const addedCard = await (
      await fetch(`${url}/api/pan-workbench/brand-kit/assets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'text_card',
          fileName: '福利说明.md',
          displayName: '官方福利说明卡',
          content: '# 欢迎加入禾杨云盘工坊\n右豹与算力指南见群公告。',
          pinnedPrefix: '00_',
        }),
      })
    ).json();
    assert.equal(addedCard.ok, true);
    assert.equal(addedCard.asset.exists, true);
    assert.equal(addedCard.brandKit.assets.length, 2, '新增资产响应应带完整 brandKit.assets 供前端一步同步');
    assert.ok(addedCard.asset.localPath.includes('brand-kit'), '在线文本卡应落盘到 data/brand-kit/');

    // 更新文本卡正文与排序
    const patchedCard = await (
      await fetch(`${url}/api/brand-kit/assets/${addedCard.asset.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sortOrder: 20, content: '# 禾杨官方福利卡（已更新）' }),
      })
    ).json();
    assert.equal(patchedCard.ok, true);
    assert.ok(patchedCard.asset.content.includes('已更新'));

    // 2. 总开关关闭时：同盘转存绝不注入品牌件
    quarkOps.length = 0;
    const relayOff = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shareUrl: 'https://pan.quark.cn/s/src_off_01', targetProviders: ['quark'] }),
      })
    ).json();
    assert.equal(relayOff.ok, true);
    assert.equal(relayOff.brandKitAttached.length, 0, '总开关关闭时绝不可注入品牌配套件');
    assert.equal(quarkOps.filter((o) => o.op === 'uploadLocalFile').length, 0);

    // 3. 开启总开关：PUT /api/brand-kit
    const enabledRes = await (
      await fetch(`${url}/api/brand-kit`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          placement: 'root_pinned',
          applyOnRelay: true,
          applyOnLocalIngest: true,
          skipGoogleColdBackup: true,
        }),
      })
    ).json();
    assert.equal(enabledRes.ok, true);
    assert.equal(enabledRes.config.enabled, true);

    // 4. 时机 2（Tab 1 同盘转存换链）：转存后 -> createShareLink 前上传配套件 -> 统一建链；且单件失败仅告警不阻断主转存
    quarkOps.length = 0;
    failSecondBrandAssetOnce = true;
    const relayOn = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shareUrl: 'https://pan.quark.cn/s/src_on_02', targetProviders: ['quark'] }),
      })
    ).json();
    assert.equal(relayOn.ok, true, '即使单件品牌件上传失败也不应阻断主转存');
    assert.equal(relayOn.brandKitAttached.length, 1, '成功的那 1 件品牌件应记录在 brandKitAttached');
    assert.equal(relayOn.brandKitWarnings.length, 1, '失败的那 1 件品牌件应记录在 brandKitWarnings');
    const trIdx = quarkOps.findIndex((o) => o.op === 'transferShareUrl');
    const upIdx = quarkOps.findIndex((o) => o.op === 'uploadLocalFile' && o.fileName === '00_group_qr.png');
    const shIdx = quarkOps.findIndex((o) => o.op === 'createShareLink');
    assert.ok(trIdx >= 0 && upIdx > trIdx && shIdx > upIdx, `时序必须为 transfer -> uploadBrandKit -> createShareLink，实际: ${JSON.stringify(quarkOps)}`);
    assert.ok(
      quarkOps[shIdx].fids.length === 2 && quarkOps[shIdx].fids[1] === 'q_saved_main_01',
      `createShareLink 应包含品牌件 fid（置顶）+ 原转存 fid，实际: ${JSON.stringify(quarkOps[shIdx].fids)}`
    );

    // 5. 时机 3（Tab 1 跨盘桥接：夸克 -> 百度 + Google Drive 冷备）：百度附带品牌件，Google Drive 冷备自动跳过
    baiduUploads.length = 0;
    baiduShareArgs.length = 0;
    gdriveUploads.length = 0;
    const bridgeRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.quark.cn/s/src_bridge_03',
          targetProviders: ['baidu'],
          coldBackupGoogle: true,
        }),
      })
    ).json();
    assert.equal(bridgeRes.ok, true);
    assert.ok(baiduUploads.some((u) => u.fileName === '00_group_qr.png'), '跨盘到百度应附带 00_group_qr.png');
    assert.ok(baiduUploads.some((u) => u.fileName === '00_福利说明.md'), '跨盘到百度应附带 00_福利说明.md');
    assert.equal(baiduShareArgs[0].fsIds.length, 3, '百度统一分享链应包含 2 件品牌件 + 1 件主文件');
    assert.equal(gdriveUploads.length, 1, 'Google Drive 冷备只应上传 1 个原始主文件，跳过品牌配套件');
    assert.equal(gdriveUploads[0].fileName, '主讲义.pdf');
    assert.equal(fs.existsSync(bridgeRes.cleanup.localDir), false, '跨盘中转临时目录必须零残留');

    // 6. 时机 1（Tab 2 本地上传 + ZIP 打包 + 自动删源绝不误删母本 + Google 冷备纯净）
    quarkUploadedZips.length = 0;
    gdriveUploads.length = 0;
    const ingRes = await (
      await fetch(`${url}/api/ingest/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: ingestDir,
          title: 'AI实战课件包',
          targetProviders: ['quark', 'google_drive'],
          cleanAds: true,
          packZip: true,
          deleteLocalAfterUpload: true,
          stableSeconds: 0,
        }),
      })
    ).json();
    assert.equal(ingRes.ok, true);
    let ingTask = null;
    for (let i = 0; i < 40; i++) {
      const t = await (await fetch(`${url}/api/tasks/${ingRes.task.id}`)).json();
      if (['completed', 'failed'].includes(t.task?.status)) {
        ingTask = t.task;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(ingTask?.status, 'completed', `本地上传任务应成功，实际: ${JSON.stringify(ingTask)}`);
    assert.equal(ingTask.result.localDeleted, true, '上传全部校验成功后原待传目录应被自动删源');
    assert.equal(fs.existsSync(ingestDir), false, '原本地待传目录应已清理');
    assert.equal(fs.existsSync(qrPosterPath), true, '自动删源绝不可误删用户的本地品牌配套件母本！');
    assert.equal(fs.existsSync(addedCard.asset.localPath), true, '自动删源绝不可误删 data/brand-kit/ 文本卡母本！');
    assert.equal(ingTask.result.brandKitAttached.length, 2, '回执应列出已附带的 2 件品牌配套件');
    assert.equal(quarkUploadedZips.length, 1);
    assert.ok(quarkUploadedZips[0].entries.includes('00_group_qr.png'), '夸克 ZIP 应置顶包含 00_group_qr.png');
    assert.ok(quarkUploadedZips[0].entries.includes('00_福利说明.md'), '夸克 ZIP 应置顶包含 00_福利说明.md');
    assert.ok(!quarkUploadedZips[0].entries.some((n) => n.includes('加微信群')), '原站垃圾广告应已被清洗');
    assert.equal(gdriveUploads.length, 1);
    assert.ok(!gdriveUploads[0].entries.includes('00_group_qr.png'), 'Google Drive 冷备 ZIP 应跳过品牌配套件保持底库纯净');

    // 7. 时机 4（Tab 5 历史目录批量补加 + replaceSamePrefix 替换旧群码 + SSE task.update 广播）
    const taskEvents = [];
    srv.runtime.eventBus.on('task.update', (evt) => taskEvents.push(evt));
    quarkDeletedFids.length = 0;
    quarkOps.length = 0;

    const batchRes = await fetch(`${url}/api/pan-workbench/files/batch-attach-brand-kit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: qAcc.id,
        folders: [
          { fid: 'hist_dir_1', path: '/历史资料1', name: '历史资料1' },
          { fid: 'hist_dir_2', path: '/历史资料2', name: '历史资料2' },
        ],
        placement: 'root_pinned',
        replaceSamePrefix: true,
      }),
    });
    assert.equal(batchRes.status, 202);
    const batchJson = await batchRes.json();
    assert.equal(batchJson.ok, true);

    let batchTask = null;
    for (let i = 0; i < 40; i++) {
      const t = await (await fetch(`${url}/api/tasks/${batchJson.task.id}`)).json();
      if (['completed', 'failed'].includes(t.task?.status)) {
        batchTask = t.task;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(batchTask?.status, 'completed', `批量补加任务应成功，实际: ${JSON.stringify(batchTask)}`);
    assert.equal(batchTask.result.succeededFolders, 2);
    assert.equal(batchTask.result.totalAttachedCount, 4, '2 个目录 × 2 件配套件 = 4 件');
    assert.equal(batchTask.result.totalReplacedCount, 1, '目录 1 中旧的 00_旧群二维码.png 应被自动替换删除');
    assert.ok(quarkDeletedFids.includes('old_qr_fid_1'));
    assert.ok(taskEvents.some((e) => e.id === batchJson.task.id || e.task?.id === batchJson.task.id), '批量任务应实时广播 task.update');

    // 8. 四重私密隔离舱永久硬跳过红线验证
    const isoUnlock = await (
      await fetch(`${url}/api/isolation/unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(isoUnlock.ok, true);

    const isoStatus = await (await fetch(`${url}/api/isolation/status`)).json();
    assert.equal(isoStatus.guarantees.brandKitForbidden, true);

    const isoAttachBlocked = await fetch(`${url}/api/isolation/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '私密资料', localPath: privateFile, attachBrandKit: true }),
    });
    assert.equal(isoAttachBlocked.status, 403, '试图对私密隔离舱开启 attachBrandKit 必须 403 硬拦截');

    const isoAdded = await (
      await fetch(`${url}/api/isolation/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '个人隐私备份', localPath: privateFile }),
      })
    ).json();
    assert.equal(isoAdded.ok, true);

    gdriveUploads.length = 0;
    const isoBackup = await (
      await fetch(`${url}/api/isolation/backup-google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: isoAdded.item.id }),
      })
    ).json();
    assert.equal(isoBackup.ok, true);
    assert.deepEqual(isoBackup.brandKitAttached, []);
    assert.equal(gdriveUploads.length, 1, '私密隔离舱冷备绝不附带任何品牌配套件');

    // 9. 删除 local_file 资产绝不删除本地母本
    const delImg = await (await fetch(`${url}/api/brand-kit/assets/${addedImg.asset.id}`, { method: 'DELETE' })).json();
    assert.equal(delImg.ok, true);
    assert.equal(fs.existsSync(qrPosterPath), true, '解绑 local_file 资产绝不可删除用户本地母本文件');

    // 10. AI Agent & MCP 新工具 configure_brand_kit / batch_attach_brand_kit 注册验证
    const agentTools = await (await fetch(`${url}/api/agent/tools`)).json();
    const agentToolNames = agentTools.tools.map((t) => t.name);
    assert.ok(agentToolNames.includes('configure_brand_kit'));
    assert.ok(agentToolNames.includes('batch_attach_brand_kit'));

    const mcpToolNames = buildMcpTools().map((t) => t.name);
    assert.ok(mcpToolNames.includes('configure_brand_kit'));
    assert.ok(mcpToolNames.includes('batch_attach_brand_kit'));
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('23. 生产协议深度加固：百度302自愈 + 迅雷X-Client-Id/风控 + 移动云盘多路捕获 + UC分片XML合并 + 跨盘partial防假成功与超容预检', async () => {
  // 1. 百度：HTTP 400 用户未登录自动走 302 链换取 pan.baidu.com STOKEN + PANPSC 并持久化后重试 /api/quota 成功
  let baiduRotated = null;
  let baiduQuotaAttempt = 0;
  const baiduProvider = new BaiduPanHttpProvider({
    cookie: 'BDUSS=demo_baidu_bduss_valid_12345; STOKEN=demo_passport_wrong_stoken',
    bduss: 'demo_baidu_bduss_valid_12345',
    stoken: 'demo_passport_wrong_stoken',
    onCredentialRotated: async (rot) => {
      baiduRotated = rot;
    },
    httpClient: async (url, opts) => {
      const u = String(url);
      if (u.includes('/api/quota')) {
        baiduQuotaAttempt += 1;
        const ck = String(opts?.headers?.Cookie || '');
        if (!ck.includes('PANPSC=demo_pan_psc_ok')) {
          return {
            ok: false,
            status: 400,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () => JSON.stringify({ errno: -6, errmsg: '用户未登录' }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ errno: 0, total: 1000 * 1024 ** 3, used: 200 * 1024 ** 3, free: 800 * 1024 ** 3 }),
        };
      }
      if (u === 'https://pan.baidu.com/disk/main') {
        const ck = String(opts?.headers?.Cookie || '');
        if (!ck.includes('STOKEN=demo_pan_stoken_real')) {
          return {
            ok: false,
            status: 302,
            headers: new Headers({ location: 'https://passport.baidu.com/v3/login/api/auth/?return_url=https://pan.baidu.com/disk/main' }),
            text: async () => '',
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'set-cookie': 'PANPSC=demo_pan_psc_ok; Path=/; Domain=pan.baidu.com' }),
          text: async () => '<html>ok</html>',
        };
      }
      if (u.startsWith('https://passport.baidu.com/')) {
        return {
          ok: false,
          status: 302,
          headers: new Headers({
            location: 'https://pan.baidu.com/disk/main',
            'set-cookie': 'STOKEN=demo_pan_stoken_real; Path=/; Domain=pan.baidu.com',
          }),
          text: async () => '',
        };
      }
      return { ok: false, status: 404, headers: new Headers(), text: async () => '{}' };
    },
  });

  const bdQuota = await baiduProvider.checkAuthAndQuota();
  assert.equal(bdQuota.ok, true, '百度 302 自愈后 /api/quota 必须直接成功');
  assert.equal(baiduQuotaAttempt, 2);
  assert.equal(bdQuota.free, 800 * 1024 ** 3);
  assert.ok(baiduRotated?.cookie?.includes('STOKEN=demo_pan_stoken_real'));
  assert.ok(baiduRotated?.cookie?.includes('PANPSC=demo_pan_psc_ok'));

  // 2. 百度扫码防早退：passport.baidu.com 域 STOKEN 绝不可提前触发入库，pan.baidu.com 域才通过
  const bdEarly = extractProviderCredential({
    provider: 'baidu',
    pageUrl: 'https://passport.baidu.com/v2/?login',
    cookies: [
      { name: 'BDUSS', value: 'demo_bduss_1234567890', domain: '.baidu.com' },
      { name: 'STOKEN', value: 'demo_passport_stoken_01', domain: '.passport.baidu.com' },
    ],
  });
  assert.equal(bdEarly.detected, false, '尚在 passport.baidu.com 时必须等待跳转，不可早退');

  const bdReady = extractProviderCredential({
    provider: 'baidu',
    pageUrl: 'https://pan.baidu.com/disk/main',
    cookies: [
      { name: 'BDUSS', value: 'demo_bduss_1234567890', domain: '.baidu.com' },
      { name: 'STOKEN', value: 'demo_passport_stoken_01', domain: '.passport.baidu.com' },
      { name: 'STOKEN', value: 'demo_pan_stoken_exact_02', domain: 'pan.baidu.com' },
      { name: 'PANPSC', value: 'demo_panpsc_01', domain: 'pan.baidu.com' },
    ],
  });
  assert.equal(bdReady.detected, true);
  assert.equal(bdReady.credential.stoken, 'demo_pan_stoken_exact_02', 'pan.baidu.com 精确域 STOKEN 必须优先覆盖 passport 域');

  // 3. 迅雷：刷新请求携带正确 X-Client-Id (大写 T) 并支持携带/识别 captcha_token 与 CAPTCHA_REQUIRED
  let xlRefreshHeaders = null;
  let xlAboutHeaders = null;
  const xlProvider = new XunleiPanHttpProvider({
    credential: {
      refresh_token: 'demo_xl_rt_001',
      client_id: 'Xqp0kJBXWhwatpB6', // 兼容旧错大小写自动纠正
      device_id: 'wdi10.demo_device_id_1234567890',
      captcha_token: 'demo_xl_captcha_tok_001',
      captcha_expires_at_ms: Date.now() + 600000,
    },
    httpClient: async (url, opts) => {
      const u = String(url);
      if (u.includes('/v1/auth/token')) {
        xlRefreshHeaders = opts.headers;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ access_token: 'demo_xl_at_new', refresh_token: 'demo_xl_rt_new', expires_in: 7200, sub: 'u_xl_1' }),
        };
      }
      if (u.includes('/drive/v1/about')) {
        xlAboutHeaders = opts.headers;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ quota: { limit: 10000, usage: 1000 } }),
        };
      }
      return { ok: false, status: 404, headers: new Headers(), text: async () => '{}' };
    },
  });
  const xlQuota = await xlProvider.checkAuthAndQuota();
  assert.equal(xlQuota.ok, true);
  assert.equal(xlRefreshHeaders?.['X-Client-Id'], 'Xqp0kJBXWhwaTpB6', '迅雷刷新必须携带大写 T 的 X-Client-Id 头');
  assert.equal(xlAboutHeaders?.['X-Captcha-Token'], 'demo_xl_captcha_tok_001');

  const xlCapBlocked = new XunleiPanHttpProvider({
    credential: { access_token: 'demo_xl_at_ok', expires_at_ms: Date.now() + 600000 },
    httpClient: async (url) => {
      if (String(url).includes('/shield/captcha/init')) {
        return { ok: false, status: 400, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ error: 'invalid_argument' }) };
      }
      return { ok: false, status: 400, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ error: 'captcha_required', error_code: 3 }) };
    },
  });
  const xlBlockedRes = await xlCapBlocked.checkAuthAndQuota();
  assert.equal(xlBlockedRes.ok, false);
  assert.equal(xlBlockedRes.code, 'CAPTCHA_REQUIRED');

  // 4. 移动云盘多路提取（Network.enable 请求头 / Vue Store / ORCHES-C-TOKEN+ACCOUNT）
  const cyFromNet = extractProviderCredential({
    provider: 'caiyun',
    cookies: [{ name: 'ORCHES-C-TOKEN', value: 'demo_orches_tok_1234', domain: '.139.com' }],
    capturedHeaders: {
      authorization: 'Basic ZGVtb19jYWl5dW5fYXV0aF90b2tlbg==',
      'mcloud-skey': 'demo_skey_01',
      'mcloud-client': '10701',
    },
  });
  assert.equal(cyFromNet.detected, true);
  assert.equal(cyFromNet.credential.auth_token, 'Basic ZGVtb19jYWl5dW5fYXV0aF90b2tlbg==');
  assert.equal(cyFromNet.credential.mcloud_skey, 'demo_skey_01');

  const cyFromVue = extractProviderCredential({
    provider: 'caiyun',
    cookies: [],
    storage: { vueAuth: { accountPhone: '13800138000', token: 'demo_vue_tok_8888' } },
  });
  assert.equal(cyFromVue.detected, true);
  assert.ok(cyFromVue.credential.auth_token.startsWith('Basic '));

  const cyFromCookie = extractProviderCredential({
    provider: 'caiyun',
    cookies: [
      { name: 'ORCHES-C-TOKEN', value: 'demo_tok_99999999', domain: '.yun.139.com' },
      { name: 'ORCHES-C-ACCOUNT', value: '13800138000', domain: '.yun.139.com' },
    ],
  });
  assert.equal(cyFromCookie.detected, true);
  assert.ok(cyFromCookie.credential.auth_token.startsWith('Basic '));

  // 5. UC：CompleteMultipartUpload XML 提交 + 未实名友好报错 UC_REAL_NAME_REQUIRED
  const tmpUc = makeTempDir('heyang-uc-xml-');
  const ucTestFile = path.join(tmpUc, 'demo.bin');
  fs.writeFileSync(ucTestFile, Buffer.from('uc-multipart-verify-payload'));
  let ucCompleteXmlPosted = false;
  try {
    const ucProvider = new UcPanHttpProvider({
      cookie: 'demo_uc_cookie=fake_uc_1',
      httpClient: async (url, opts) => {
        const u = String(url);
        if (u.includes('/file/upload/pre')) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: async () =>
              JSON.stringify({
                code: 0,
                data: {
                  finish: false,
                  task_id: 'uc_t1',
                  upload_id: 'uc_up_1',
                  obj_key: 'demo/obj1',
                  bucket: 'uc-bucket',
                  upload_url: 'http://127.0.0.1:9/oss',
                  auth_info: 'demo_ai',
                  callback: { callbackUrl: 'https://cb.example.com' },
                },
              }),
          };
        }
        if (u.includes('/file/update/hash')) {
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ code: 0, data: { finish: false } }) };
        }
        if (u.includes('/file/upload/auth')) {
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ code: 0, data: { auth_key: 'OSS demo:sig', upload_url: 'http://127.0.0.1:9/oss' } }) };
        }
        if (u.startsWith('http://127.0.0.1:9/oss') && opts.method === 'PUT') {
          return { ok: true, status: 200, headers: new Headers({ etag: '"etag_part_1"' }), text: async () => '' };
        }
        if (u.startsWith('http://127.0.0.1:9/oss') && opts.method === 'POST') {
          ucCompleteXmlPosted = String(opts.body || '').includes('<CompleteMultipartUpload>');
          return { ok: true, status: 200, headers: new Headers(), text: async () => '<CompleteMultipartUploadResult/>' };
        }
        if (u.includes('/file/upload/finish')) {
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ code: 0, data: { fid: 'uc_uploaded_fid_1' } }) };
        }
        if (u.includes('/share')) {
          return { ok: false, status: 400, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ code: 41022, message: 'user NOT real name [{0}]' }) };
        }
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ code: 0, data: {} }) };
      },
    });
    const upRes = await ucProvider.uploadLocalFile({ localPath: ucTestFile, toPdirFid: '0' });
    assert.equal(upRes.ok, true);
    assert.equal(ucCompleteXmlPosted, true, 'UC 非秒传分片上传必须发送 CompleteMultipartUpload XML 合并提交');
    const shareRes = await ucProvider.createShareLink({ fids: ['uc_uploaded_fid_1'] });
    assert.equal(shareRes.ok, false);
    assert.equal(shareRes.code, 'UC_REAL_NAME_REQUIRED');
  } finally {
    fs.rmSync(tmpUc, { recursive: true, force: true });
  }

  // 6. 跨盘部分失败 -> status 必须为 'partial'（杜绝假绿灯）+ UC 超容预检拦截 + 源盘清空子目录与空父目录 HeyangPan_Bridge_Tmp
  const tmpBridge = makeTempDir('heyang-partial-bridge-');
  const deletedQuarkIds = [];
  let quarkDownloadCalled = false;
  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmpBridge, 'data'),
    startAutoPostTimer: false,
    providerFactory: ({ account }) => {
      if (account.provider === 'quark') {
        return {
          async ensureDir({ dirName, pdirFid }) {
            if (dirName === 'HeyangPan_Bridge_Tmp') return { ok: true, fid: 'q_parent_bridge_root' };
            if (pdirFid === 'q_parent_bridge_root') return { ok: true, fid: 'q_child_job_dir' };
            return { ok: true, fid: 'q_temp_dir' };
          },
          async transferShareUrl() {
            return { ok: true, saved_fids: ['q_saved_big_1'], share_title: '20GB大合集' };
          },
          async createShareLink() {
            return { ok: true, share_url: 'https://pan.quark.cn/s/demo_same_ok_01', passcode: 'qk88' };
          },
          async listSavedFiles() {
            return {
              ok: true,
              files: [{ fid: 'q_saved_big_1', file_name: 'big.mp4', relPath: 'big.mp4', size: 15 * 1024 ** 3 }],
              totalBytes: 15 * 1024 ** 3,
            };
          },
          async downloadFileToLocal() {
            quarkDownloadCalled = true;
            return { ok: true, size: 15 * 1024 ** 3 };
          },
          async listDir({ pdirFid }) {
            if (pdirFid === 'q_parent_bridge_root') return { ok: true, files: [] }; // 删完子目录后父目录为空
            return { ok: true, files: [] };
          },
          async deleteFiles({ fids = [] }) {
            deletedQuarkIds.push(...fids);
            return { ok: true, deleted_fids: fids };
          },
        };
      }
      return {
        async uploadLocalFile() {
          throw new Error('UC 容量不足已熔断，绝不应触发盲传');
        },
      };
    },
  });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克大空间', credential: 'demo_q=1', quotaTotalBytes: 20e12, quotaFreeBytes: 16e12 });
    srv.runtime.pool.createAccount({ provider: 'uc', name: 'UC小空间9.8GB', credential: 'demo_uc=1', quotaTotalBytes: 20e9, quotaFreeBytes: 9.8 * 1024 ** 3 });

    const queued = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          async: true,
          targetProviders: ['quark', 'uc'],
          items: [{ title: '20GB大合集', shareUrl: 'https://pan.quark.cn/s/demo_src_big01', provider: 'quark' }],
        }),
      })
    ).json();
    assert.equal(queued.ok, true);

    let doneTask = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 30));
      const t = (await (await fetch(`${url}/api/tasks/${queued.task.id}`)).json()).task;
      if (['completed', 'partial', 'failed', 'cancelled'].includes(t.status)) {
        doneTask = t;
        break;
      }
    }
    assert.equal(doneTask?.status, 'partial', '夸克成功而UC失败时任务状态必须是 partial，绝不能假绿灯标 completed');
    assert.equal(doneTask.result?.perProvider?.quark?.ok, true);
    assert.equal(doneTask.result?.perProvider?.uc?.ok, false);
    assert.equal(doneTask.result?.perProvider?.uc?.code, 'TARGET_DISK_QUOTA_EXCEEDED');
    assert.equal(quarkDownloadCalled, false, 'UC 超容前置拦截后必须跳过盲下载');
    assert.equal(deletedQuarkIds.length, 0, 'P1-6: 双轨复用 Track A 已成功发布的夸克目录时，UC 失败绝不可误删夸克已发布文件');
  } finally {
    await srv.close();
    fs.rmSync(tmpBridge, { recursive: true, force: true });
  }
});

test('24. 批量重命名首字汉语拼音首字母前缀 (#240) 与多账号精确调度 targetAccountIds (#243)', async () => {
  // 1. 纯函数校验：常规汉字、多音字、装饰符号、去重防重复、数字兜底、分隔符
  assert.equal(getPinyinInitial('阿呆的铁锅炖'), 'A');
  assert.equal(getPinyinInitial('本草仁心'), 'B');
  assert.equal(getPinyinInitial('晨光十里'), 'C');
  assert.equal(getPinyinInitial('长相思'), 'C');
  assert.equal(getPinyinInitial('《厦门往事》'), 'X');
  assert.equal(getPinyinInitial('【长相思】全集'), 'C');
  assert.equal(getPinyinInitial('(本草仁心)'), 'B');
  assert.equal(getPinyinInitial('哈利波特'), 'H');
  assert.equal(getPinyinInitial('挖矿大师'), 'W');
  assert.equal(getPinyinInitial('100集精品合集', { nonLetterFallback: '#' }), '#');
  assert.equal(getPinyinInitial('Avatar 4K.mp4'), 'A');

  const previewSpace = buildBatchRenamePreview(
    [
      { fid: '1', name: '阿呆的铁锅炖', isDir: true },
      { fid: '2', name: 'B 本草仁心', isDir: true },
      { fid: '3', name: '[C] 晨光十里', isDir: true },
      { fid: '4', name: 'Avatar_HD.mp4', isDir: false },
      { fid: '5', name: '100集漫剧合集', isDir: true },
    ],
    {
      pinyinInitial: { enabled: true, separator: ' ', uppercase: true, dedupeExisting: true, nonLetterFallback: '#' },
    }
  );
  assert.equal(previewSpace.ok, true);
  assert.equal(previewSpace.conflictCount, 0);
  assert.equal(previewSpace.previews[0].after, 'A 阿呆的铁锅炖');
  assert.equal(previewSpace.previews[1].after, 'B 本草仁心', '已有 B 前缀应去重而非变成 B B 本草仁心');
  assert.equal(previewSpace.previews[2].after, 'C 晨光十里', '已有 [C] 前缀应智能替换而非重复');
  assert.equal(previewSpace.previews[3].after, 'A Avatar_HD.mp4', '普通英文单词 Avatar 不应被误剥离');
  assert.equal(previewSpace.previews[4].after, '# 100集漫剧合集');

  const previewBracket = buildBatchRenamePreview([{ fid: '1', name: '阿呆的铁锅炖', isDir: true }], {
    pinyinInitial: { enabled: true, separator: 'bracket', uppercase: true, dedupeExisting: true },
  });
  assert.equal(previewBracket.previews[0].after, '[A] 阿呆的铁锅炖');

  // 2. HTTP 联调：/api/files/batch-rename/preview & apply + targetAccountIds 指定单号调度
  const tmp = makeTempDir('heyang-py-acc-');
  const uploadFile = path.join(tmp, 'sample.txt');
  fs.writeFileSync(uploadFile, 'hello multi account');
  const renamedCalls = [];
  const usedAccounts = [];

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    startAutoPostTimer: false,
    providerFactory: ({ account }) => ({
      async ensureDir() {
        return { ok: true, fid: 'dir_1' };
      },
      async renameFile({ fid, fileName }) {
        renamedCalls.push({ accountId: account.id, fid, fileName });
        return { ok: true, fid, file_name: fileName };
      },
      async transferShareUrl() {
        usedAccounts.push({ op: 'relay', accountId: account.id });
        return { ok: true, saved_fids: ['f_ok'], share_title: '指定号测试' };
      },
      async createShareLink() {
        return { ok: true, share_url: `https://pan.quark.cn/s/acc_${account.id}`, passcode: 'a123' };
      },
      async uploadLocalFile() {
        usedAccounts.push({ op: 'upload', accountId: account.id });
        return { ok: true, fid: `up_${account.id}`, verified: true };
      },
    }),
  });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    const q1 = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克1号(高权重)', credential: 'demo_q1=1', weight: 100 });
    const q2 = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克2号(指定号)', credential: 'demo_q2=2', weight: 1 });

    // batch-rename/preview + apply
    const prevRes = await (
      await fetch(`${url}/api/files/batch-rename/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ fid: 'f1', name: '本草仁心', isDir: true }],
          rules: { pinyinInitial: { enabled: true, separator: '. ', dedupeExisting: true } },
        }),
      })
    ).json();
    assert.equal(prevRes.ok, true);
    assert.equal(prevRes.previews[0].after, 'B. 本草仁心');

    const applyRes = await (
      await fetch(`${url}/api/files/batch-rename/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: q1.id,
          items: [{ fid: 'f1', name: '本草仁心', isDir: true }],
          rules: { pinyinInitial: { enabled: true, separator: '. ', dedupeExisting: true } },
        }),
      })
    ).json();
    assert.equal(applyRes.ok, true);
    assert.equal(renamedCalls[0]?.fileName, 'B. 本草仁心');

    // targetAccountIds 指定低权重的 q2，必须精准选中 q2 而非高权重 q1
    const relRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.quark.cn/s/demo_src_target',
          targetProviders: ['quark'],
          targetAccountIds: { quark: q2.id },
        }),
      })
    ).json();
    assert.equal(relRes.ok, true);
    assert.equal(relRes.accountId, q2.id, 'discover/relay 必须精确命中 targetAccountIds 指定的账号');

    const upTaskRes = await (
      await fetch(`${url}/api/ingest/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: uploadFile,
          targetProviders: ['quark'],
          targetAccountIds: { quark: q2.id },
          stableSeconds: 0,
        }),
      })
    ).json();
    assert.equal(upTaskRes.ok, true);
    let upDone = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const t = (await (await fetch(`${url}/api/tasks/${upTaskRes.task.id}`)).json()).task;
      if (['completed', 'failed'].includes(t.status)) {
        upDone = t;
        break;
      }
    }
    assert.equal(upDone?.status, 'completed');
    assert.ok(usedAccounts.some((u) => u.op === 'upload' && u.accountId === q2.id), 'ingest/upload 必须精确命中 targetAccountIds 指定的账号');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('25. 本机目录可视化浏览 (/api/system/fs/browse) 与 外部站点/Webhook多目标推送中心 (/api/push-targets & /api/library/push)', async () => {
  const tmp = makeTempDir('heyang-fs-push-');
  const browseRoot = path.join(tmp, 'sample_dir');
  fs.mkdirSync(path.join(browseRoot, 'sub_folder'), { recursive: true });
  fs.writeFileSync(path.join(browseRoot, 'poster.png'), 'png');
  fs.writeFileSync(path.join(browseRoot, 'readme.txt'), 'txt');

  const pushedPayloads = [];
  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    startAutoPostTimer: false,
    httpClient: async (u, opts) => {
      pushedPayloads.push({
        url: String(u),
        method: opts.method,
        headers: opts.headers,
        body: String(opts.body || ''),
      });
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: true, received: true }),
      };
    },
  });
  const { url } = await srv.listen(0, '127.0.0.1');

  try {
    // 1. /api/system/fs/browse 空 path 返回盘符与快捷目录
    const rootBrowse = await (await fetch(`${url}/api/system/fs/browse`)).json();
    assert.equal(rootBrowse.ok, true);
    assert.ok(Array.isArray(rootBrowse.roots) && rootBrowse.roots.length > 0);
    assert.ok(Array.isArray(rootBrowse.shortcuts));

    // 指定目录 + ext 过滤 + mode=dirs 过滤（并校验双前缀 /api/pan-workbench/system/fs/browse）
    const extBrowse = await (
      await fetch(`${url}/api/pan-workbench/system/fs/browse?path=${encodeURIComponent(browseRoot)}&ext=.png`)
    ).json();
    assert.equal(extBrowse.ok, true);
    assert.equal(extBrowse.entries[0].name, 'sub_folder', '文件夹必须排在最前');
    assert.equal(extBrowse.entries[0].isDir, true);
    assert.ok(extBrowse.entries.some((e) => e.name === 'poster.png'));
    assert.ok(!extBrowse.entries.some((e) => e.name === 'readme.txt'), 'ext=.png 必须过滤掉 .txt');

    const dirsOnly = await (
      await fetch(`${url}/api/system/fs/browse?path=${encodeURIComponent(browseRoot)}&mode=dirs`)
    ).json();
    assert.equal(dirsOnly.entries.length, 1);
    assert.equal(dirsOnly.entries[0].name, 'sub_folder');

    // 2. 向下兼容旧 preferences.opc 自动映射为默认推送目标
    await fetch(`${url}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opc: { enabled: true, endpoint: 'https://legacy-opc.example.com/handoff', token: 'demo_legacy_opc_tok' } }),
    });
    const legacyList = await (await fetch(`${url}/api/push-targets`)).json();
    assert.equal(legacyList.ok, true);
    assert.equal(legacyList.targets.length, 1);
    assert.equal(legacyList.targets[0].id, 'legacy_opc_default');
    assert.equal(legacyList.targets[0].preset, 'heyang_opc');
    assert.ok(!JSON.stringify(legacyList).includes('demo_legacy_opc_tok'), '严禁泄露明文 Token');

    // 3. SSRF 协议硬拦截（拒绝 file://）
    const ssrfRes = await fetch(`${url}/api/push-targets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '非法协议', preset: 'custom_webhook', endpoint: 'file:///etc/passwd' }),
    });
    assert.equal(ssrfRes.status, 400);

    // 4. 新增多目标：自定义模板 Webhook + 飞书多维表
    const createdWebhook = await (
      await fetch(`${url}/api/push-targets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '自建导航站 Webhook',
          preset: 'custom_webhook',
          endpoint: 'https://my-site.example.com/api/import',
          authType: 'header',
          authHeaderName: 'X-Site-Key',
          token: 'demo_site_secret_999',
          bodyTemplate: '{"customTitle":"{{title}}","url":"{{first_url}}","pwd":"{{passcode}}"}',
          isDefault: true,
        }),
      })
    ).json();
    assert.equal(createdWebhook.ok, true);
    assert.equal(createdWebhook.target.hasToken, true);
    assert.ok(!JSON.stringify(createdWebhook).includes('demo_site_secret_999'));

    const createdFeishu = await (
      await fetch(`${url}/api/push-targets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '飞书多维表同步',
          preset: 'feishu_bitable',
          endpoint: 'https://open.feishu.example.com/bitable/hook',
          authType: 'bearer',
          token: 'demo_feishu_tok_888',
        }),
      })
    ).json();
    assert.equal(createdFeishu.ok, true);

    // 5. 测试连通 + 单条多目标推送 + 批量推送 + 更新删除
    const testPing = await (await fetch(`${url}/api/push-targets/${createdWebhook.target.id}/test`, { method: 'POST' })).json();
    assert.equal(testPing.ok, true);
    assert.equal(testPing.httpStatus, 200);
    assert.equal(pushedPayloads[0].headers['X-Site-Key'], 'demo_site_secret_999');

    const libItem = (
      await (
        await fetch(`${url}/api/library`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: '开源推送中心测试资料',
            category: 'AI工具',
            links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/demo_push_01', passcode: 'p123' }],
          }),
        })
      ).json()
    ).item;

    pushedPayloads.length = 0;
    const pushRes = await (
      await fetch(`${url}/api/library/${libItem.id}/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetIds: [createdWebhook.target.id, createdFeishu.target.id] }),
      })
    ).json();
    assert.equal(pushRes.ok, true);
    assert.equal(pushRes.succeededCount, 2);
    assert.equal(JSON.parse(pushedPayloads[0].body).customTitle, '开源推送中心测试资料');
    assert.equal(JSON.parse(pushedPayloads[0].body).pwd, 'p123');
    assert.equal(JSON.parse(pushedPayloads[1].body).fields['标题'], '开源推送中心测试资料');

    const batchPush = await (
      await fetch(`${url}/api/library/batch-push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemIds: [libItem.id] }),
      })
    ).json();
    assert.equal(batchPush.ok, true);
    assert.equal(batchPush.succeeded, 1);

    const upd = await (
      await fetch(`${url}/api/push-targets/${createdFeishu.target.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '飞书多维表同步(已改名)', isDefault: true }),
      })
    ).json();
    assert.equal(upd.ok, true);
    assert.equal(upd.target.name, '飞书多维表同步(已改名)');
    assert.equal(upd.target.isDefault, true);

    const del = await (await fetch(`${url}/api/push-targets/${createdFeishu.target.id}`, { method: 'DELETE' })).json();
    assert.equal(del.ok, true);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('26. 生产协议修复全集：百度SVIP配额(#251) + 6盘根目录规范化(#249-1) + 移动云盘UTC+8签名/防误抓(#249-2) + 系统保护目录自动排除(#252)', async () => {
  // 1) 百度 SVIP 容量公式：d.free 为 2TB 免费基础配额，真实剩余必须按 total - used 计算
  const TB = 1024 ** 4;
  const baiduSvip = new BaiduPanHttpProvider({
    cookie: 'BDUSS=demo_svip_bduss_01; STOKEN=demo_svip_stoken_01',
    httpClient: async (url) => {
      if (String(url).includes('/api/quota')) {
        return mockJsonRes({ errno: 0, total: 12 * TB, used: 6.2 * TB, free: 2 * TB });
      }
      return mockJsonRes({ errno: 0 });
    },
  });
  const svipQ = await baiduSvip.checkAuthAndQuota();
  assert.equal(svipQ.ok, true);
  assert.equal(svipQ.total, 12 * TB);
  assert.equal(svipQ.used, 6.2 * TB);
  assert.equal(svipQ.free, 12 * TB - 6.2 * TB, 'SVIP 真实剩余空间必须等于 total - used');
  assert.equal(svipQ.free_tier_capacity, 2 * TB, '免费基础配额应另存为 free_tier_capacity 不覆盖 free');

  // 2) 阿里 & 迅雷根目录别名规范化（前端默认传 dirId='0' 时自动转 'root' / ''）
  let aliSentParent = null;
  const ali = new AliyunPanHttpProvider({
    accessToken: 'demo_ali_tok_26',
    driveId: 'drv_26',
    httpClient: async (url, opts) => {
      if (String(url).includes('/adrive/v3/file/list')) {
        aliSentParent = JSON.parse(opts.body).parent_file_id;
        return mockJsonRes({ items: [] });
      }
      return mockJsonRes({});
    },
  });
  const aliList = await ali.listDir({ parentFileId: '0' });
  assert.equal(aliList.ok, true);
  assert.equal(aliSentParent, 'root', '阿里云盘传入 0 必须规范化为 root');

  let xlSentParent = null;
  const xl = new XunleiPanHttpProvider({
    credential: { access_token: 'demo_xl_tok_26', expires_at_ms: Date.now() + 600000, captcha_token: 'demo_cap_26', captcha_expires_at_ms: Date.now() + 600000 },
    httpClient: async (url) => {
      const u = new URL(url);
      if (u.pathname === '/drive/v1/files') {
        xlSentParent = u.searchParams.get('parent_id');
        return mockJsonRes({
          files: [
            { id: 'xl_safe', name: '超级保险箱', kind: 'drive#folder', folder_type: 'SAFE', writable: false },
            { id: 'xl_norm', name: '我的普通资料', kind: 'drive#folder', folder_type: 'NORMAL', writable: true },
          ],
        });
      }
      return mockJsonRes({});
    },
  });
  const xlList = await xl.listDir({ parentId: '0' });
  assert.equal(xlList.ok, true);
  assert.equal(xlList.parent_id, '', '迅雷云盘返回 parent_id 必须规范化为空串 ""');
  assert.notEqual(xlSentParent, '0', '迅雷云盘绝不可再向服务端发送无效 parent_id=0');
  assert.equal(xlList.files[0].folder_type, 'SAFE');

  // 3) 中国移动云盘：UTC+8 北京时间签名 + orchestration getDiskInfo MB 换算 + 严禁仅凭普通非鉴权 Cookie(sajs) 判登录成功
  const nowUtcMs = Date.now();
  const signBj = computeCaiyunMcloudSign({ parentFileId: '/' });
  const expectedBjPrefix = new Date(nowUtcMs + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16);
  assert.equal(signBj.timestamp.slice(0, 16), expectedBjPrefix, `移动云盘签名时间戳必须为 UTC+8 北京时间，实际: ${signBj.timestamp}`);
  assert.ok(signBj.headerValue.startsWith(`${signBj.timestamp},`), `mcloud-sign 必须包含北京时间前缀，实际: ${signBj.headerValue}`);

  let caiyunSawApiVersionHeader = '';
  let caiyunSawSkeyOnHcy = false;
  const cy = new CaiyunPanHttpProvider({
    authToken: `Basic ${Buffer.from('pc:13800138000:demo_cy_tok_26').toString('base64')}`,
    mcloudSkey: 'demo_should_not_send_on_hcy',
    httpClient: async (url, opts) => {
      const u = String(url);
      if (u.includes('/orchestration/personalCloud/user/v1.0/getDiskInfo')) {
        return mockJsonRes({
          success: true,
          code: '0000',
          data: { diskInfo: { diskSize: 10240, freeDiskSize: 9850 } }, // 单位 MB
        });
      }
      if (u.includes('/hcy/file/list')) {
        caiyunSawApiVersionHeader = opts?.headers?.['x-yun-api-version'] || '';
        caiyunSawSkeyOnHcy = Boolean(opts?.headers?.['mcloud-skey']);
        return mockJsonRes({
          success: true,
          code: '0000',
          data: {
            items: [
              { fileId: 'cy_sys', name: '我的应用收藏', type: 'folder', systemDir: true },
              { fileId: 'cy_doc', name: '个人课件', type: 'folder', systemDir: false },
            ],
          },
        });
      }
      return mockJsonRes({ success: true, code: '0000', data: {} });
    },
  });
  const cyQuota = await cy.checkAuthAndQuota();
  assert.equal(cyQuota.ok, true);
  assert.equal(cyQuota.total, 10240 * 1024 * 1024);
  assert.equal(cyQuota.free, 9850 * 1024 * 1024);
  const cyListed = await cy.listDir({ parentFileId: '0' });
  assert.equal(cyListed.ok, true);
  assert.equal(caiyunSawApiVersionHeader, 'v1', '移动云盘 /hcy/* 必须携带 x-yun-api-version: v1');
  assert.equal(caiyunSawSkeyOnHcy, false, '移动云盘 /hcy/* 不得附加 mcloud-skey');
  assert.equal(cyListed.files[0].systemDir, true);

  const cyRejectOrdinaryCookie = extractProviderCredential({
    provider: 'caiyun',
    cookies: [
      { name: 'sajs', value: 'demo_analytics_cookie_12345', domain: '.yun.139.com' },
      { name: 'sensorsdata2015jssdkcross', value: 'demo_track_only', domain: '.139.com' },
    ],
  });
  assert.equal(cyRejectOrdinaryCookie.detected, false, '绝不可仅凭普通非鉴权 Cookie 误判移动云盘登录成功');

  // 4) 系统受保护目录硬保护（#252）：夸克 15 普通目录 + 1 「我的备份」，预览/批量重命名/删除均自动安全排除且 0 失败
  assert.equal(detectSystemProtectedEntry({ isDir: true, name: '超级保险箱', folder_type: 'SAFE' }, { provider: 'xunlei' }).systemProtected, true);
  assert.equal(detectSystemProtectedEntry({ isDir: true, name: '我的应用收藏', systemDir: true }, { provider: 'caiyun' }).systemProtected, true);
  assert.equal(detectSystemProtectedEntry({ isDir: true, name: 'apps', path: '/apps' }, { provider: 'baidu', isRoot: true }).systemProtected, true);

  const tmp = makeTempDir('heyang-pan-sysdir-');
  const renamedFids = [];
  const deletedFids = [];
  const quarkMockFiles = [
    { fid: 'q_backup_sys', file_name: '我的备份', dir: true, size: 0, backup_source: true, category: 20, dir_init_lock: false },
    ...Array.from({ length: 15 }, (_, idx) => ({
      fid: `q_dir_${idx + 1}`,
      file_name: `资料合集_${String(idx + 1).padStart(2, '0')}`,
      dir: true,
      size: 0,
      backup_source: false,
      category: 0,
    })),
  ];

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    providerFactory: ({ account }) => {
      if (account.provider === 'quark') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total_capacity: 6e12, use_capacity: 1e12, free_capacity: 5e12 };
          },
          async listDir() {
            return { ok: true, pdir_fid: '0', files: quarkMockFiles };
          },
          async renameFile({ fid, fileName }) {
            if (fid === 'q_backup_sys') {
              return { ok: false, code: 'UPSTREAM_ERROR', message: 'cannot rename system dir' };
            }
            renamedFids.push({ fid, fileName });
            return { ok: true, fid, file_name: fileName };
          },
          async deleteFiles({ fids }) {
            deletedFids.push(...(fids || []));
            return { ok: true, deleted_fids: fids || [] };
          },
        };
      }
      return null;
    },
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    const qAcc = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克目录保护号', credential: 'demo_q_sys=1' });

    const listed = await (await fetch(`${url}/api/files/list?accountId=${qAcc.id}&dirId=0`)).json();
    assert.equal(listed.ok, true);
    assert.equal(listed.items.length, 16);
    const backupEntry = listed.items.find((it) => it.fid === 'q_backup_sys');
    assert.equal(backupEntry.systemProtected, true);
    assert.equal(backupEntry.renameDisabled, true);
    assert.equal(backupEntry.deleteDisabled, true);
    assert.ok(backupEntry.protectedReason.length > 0);
    assert.equal(listed.items.filter((it) => !it.systemProtected).length, 15);

    // 批量重命名预览：把全部 16 项传入，系统自动锁定排除「我的备份」
    const prev = await (
      await fetch(`${url}/api/files/batch-rename/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'quark',
          items: listed.items,
          rules: { pinyinInitial: { enabled: true, separator: ' ' } },
        }),
      })
    ).json();
    assert.equal(prev.ok, true);
    assert.equal(prev.changedCount, 15);
    assert.equal(prev.skippedProtectedCount, 1);
    assert.deepEqual(prev.skippedProtectedNames, ['我的备份']);
    assert.equal(prev.previews.find((p) => p.fid === 'q_backup_sys').locked, true);

    // 批量重命名执行：必须 15 成功 / 0 失败 / 1 自动跳过，绝不对我的备份发起 API 调用
    const applied = await (
      await fetch(`${url}/api/files/batch-rename/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: qAcc.id,
          items: listed.items,
          rules: { pinyinInitial: { enabled: true, separator: ' ' } },
        }),
      })
    ).json();
    assert.equal(applied.ok, true);
    assert.equal(applied.succeeded, 15);
    assert.equal(applied.failed, 0, '系统保护目录应自动跳过而非计入失败');
    assert.equal(applied.skipped, 1);
    assert.equal(applied.skippedProtectedCount, 1);
    assert.deepEqual(applied.skippedProtectedNames, ['我的备份']);
    assert.equal(renamedFids.length, 15);
    assert.ok(!renamedFids.some((r) => r.fid === 'q_backup_sys'));

    // 试图删除系统保护目录：硬拦截返回 400 PROTECTED_SYSTEM_DIR
    const delProtected = await fetch(`${url}/api/files/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: qAcc.id, items: [backupEntry] }),
    });
    assert.equal(delProtected.status, 400);
    assert.equal(deletedFids.length, 0, '受保护系统目录绝不可调用 deleteFiles');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('27. 测活体积汇总 + POST /api/discover/inspect-share 目录树钻取与关键词高亮 + selectedFids 精准选文件转存 (#249-3)', async () => {
  const tmp = makeTempDir('heyang-pan-inspect-');
  const seenDetailPaths = [];
  const mockShareHttp = async (url, opts) => {
    const u = String(url);
    if (u.includes('/share/sharepage/token')) {
      return mockJsonRes({ code: 0, data: { stoken: 'demo_stoken_27', title: '2026全栈大合集' } });
    }
    if (u.includes('/share/sharepage/v2/detail') || u.includes('/share/sharepage/detail')) {
      const parsedUrl = new URL(u);
      seenDetailPaths.push({ host: parsedUrl.hostname, pathname: parsedUrl.pathname });
      // 严守现网协议：夸克只接受 /share/sharepage/detail，UC 使用 /share/sharepage/v2/detail
      if (parsedUrl.hostname.includes('quark') && parsedUrl.pathname.includes('/v2/detail')) {
        return mockJsonRes({ code: 400, message: "Request method 'GET' not supported" }, 400);
      }
      const pdir = parsedUrl.searchParams.get('pdir_fid') || '0';
      if (pdir === '0') {
        return mockJsonRes({
          code: 0,
          data: {
            share: { title: '2026全栈大合集' },
            list: [
              { fid: 'f_dir_py', share_fid_token: 'tok_dir_py', file_name: 'Python全套精品课', dir: true, size: 0 },
              { fid: 'f_huge_vid', share_fid_token: 'tok_huge', file_name: '其他大合集.iso', dir: false, size: 25 * 1024 ** 3 },
            ],
          },
          metadata: { _total: 2 },
        });
      }
      if (pdir === 'f_dir_py') {
        return mockJsonRes({
          code: 0,
          data: {
            share: { title: '2026全栈大合集' },
            list: [
              { fid: 'f_py_01', share_fid_token: 'tok_py_01', file_name: 'Python自动化办公精讲.pdf', dir: false, size: 128 * 1024 * 1024 },
              { fid: 'f_java_02', share_fid_token: 'tok_java_02', file_name: 'Java基础笔记.pdf', dir: false, size: 64 * 1024 * 1024 },
            ],
          },
          metadata: { _total: 2 },
        });
      }
    }
    if (u.includes('/share_link/get_share_by_anonymous')) {
      return mockJsonRes({
        share_name: '阿里公开示例包',
        file_count: 2,
        file_infos: [
          { file_id: 'af_1', name: 'a.pdf', type: 'file', size: 2 * 1024 ** 3 },
          { file_id: 'af_2', name: 'b.pdf', type: 'file', size: 3 * 1024 ** 3 },
        ],
      });
    }
    return mockJsonRes({ code: 0, data: {} });
  };

  // 1) 夸克 & UC & 阿里免登录测活同步回传 sizeBytes / sizeText / fileCount，并校验夸克走 /detail、UC 走 /v2/detail
  const qProbe = await probeShareLinkMultiDisk('https://pan.quark.cn/s/demo27share', { httpClient: mockShareHttp });
  assert.equal(qProbe.alive, true);
  assert.equal(qProbe.sizeBytes, 25 * 1024 ** 3);
  assert.equal(qProbe.sizeText, '25.00 GB');
  assert.equal(qProbe.fileCount, 2);
  assert.ok(seenDetailPaths.some((p) => p.host.includes('quark') && p.pathname.endsWith('/share/sharepage/detail')));

  const ucProbe = await probeShareLinkMultiDisk('https://drive.uc.cn/s/demo27uc', { httpClient: mockShareHttp });
  assert.equal(ucProbe.alive, true);
  assert.equal(ucProbe.sizeBytes, 25 * 1024 ** 3);
  assert.ok(seenDetailPaths.some((p) => p.host.includes('uc') && p.pathname.endsWith('/share/sharepage/v2/detail')));

  const aliProbe = await probeShareLinkMultiDisk('https://www.alipan.com/s/demo27ali', { httpClient: mockShareHttp });
  assert.equal(aliProbe.alive, true);
  assert.equal(aliProbe.sizeBytes, 5 * 1024 ** 3);
  assert.equal(aliProbe.sizeText, '5.00 GB');

  // 2) 双前缀 /api/discover/inspect-share & /api/pan-workbench/discover/inspect-share + selectedFids 透传
  let capturedTransferSelectedFids = null;
  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    httpClient: mockShareHttp,
    providerFactory: ({ account }) => {
      if (account.provider === 'quark') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total_capacity: 6e12, use_capacity: 1e12, free_capacity: 5e12 };
          },
          async ensureDir({ dirName }) {
            return { ok: true, fid: `dir_${dirName}` };
          },
          async transferShareUrl({ selectedFids }) {
            capturedTransferSelectedFids = selectedFids;
            return { ok: true, share_title: 'Python自动化办公精讲.pdf', saved_fids: ['saved_py_01'], source_fids: ['f_py_01'] };
          },
          async createShareLink({ fids }) {
            return { ok: true, share_url: 'https://pan.quark.cn/s/onlyselected01', passcode: 'py27', fids };
          },
        };
      }
      return null;
    },
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克精准选文件号', credential: 'demo_q_sel=1' });

    // 查根目录
    const rootRes = await (
      await fetch(`${url}/api/discover/inspect-share`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shareUrl: 'https://pan.quark.cn/s/demo27share', keyword: 'Python' }),
      })
    ).json();
    assert.equal(rootRes.ok, true);
    assert.equal(rootRes.provider, 'quark');
    assert.equal(rootRes.items.length, 2);
    assert.equal(rootRes.items[0].name, 'Python全套精品课');
    assert.equal(rootRes.items[0].isDir, true);
    assert.equal(rootRes.items[0].matched, true);
    assert.equal(rootRes.items[1].matched, false);

    // 钻取子目录（走 /api/pan-workbench 前缀验证双前缀等价）
    const subRes = await (
      await fetch(`${url}/api/pan-workbench/discover/inspect-share`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shareUrl: 'https://pan.quark.cn/s/demo27share', dirId: 'f_dir_py', keyword: 'Python' }),
      })
    ).json();
    assert.equal(subRes.ok, true);
    assert.equal(subRes.items.length, 2);
    const pyItem = subRes.items.find((it) => it.fid === 'f_py_01');
    const javaItem = subRes.items.find((it) => it.fid === 'f_java_02');
    assert.ok(pyItem && javaItem);
    assert.equal(pyItem.fidToken, 'tok_py_01');
    assert.equal(pyItem.matched, true);
    assert.equal(javaItem.matched, false);
    assert.equal(subRes.totalSizeBytes, (128 + 64) * 1024 * 1024);

    // 仅精准转存勾选的 Python PDF，不搬运 25GB ISO
    const relayRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.quark.cn/s/demo27share',
          targetProviders: ['quark'],
          selectedFids: [{ fid: 'f_py_01', fidToken: 'tok_py_01' }],
        }),
      })
    ).json();
    assert.equal(relayRes.ok, true);
    assert.deepEqual(capturedTransferSelectedFids, [{ fid: 'f_py_01', fidToken: 'tok_py_01' }]);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('28. Zero-Disk 零落盘纯内存分片跨盘引擎 + 保原目录结构多文件接力 + Range 降级顺序流式切片 (#249-4)', async () => {
  const tmp = makeTempDir('heyang-pan-zerodisk-');

  // A. 测试 createRemoteChunkReader：当源 CDN 忽略 Range 返回 HTTP 200 整文件流时，无缝原地切换为单连接顺序流式切片器（总请求仅 1 次，零落盘）
  const seqSourceBuf = crypto.randomBytes(3 * 64 * 1024 + 777);
  let seqHttpCalls = 0;
  const seqReader = createRemoteChunkReader({
    initialUrl: 'https://cdn-no-range.example/file.bin',
    totalSize: seqSourceBuf.length,
    httpClient: async () => {
      seqHttpCalls += 1;
      const stream = new ReadableStream({
        start(controller) {
          // 模拟无视 Range 返回整文件 200 分小块流出
          for (let off = 0; off < seqSourceBuf.length; off += 16384) {
            controller.enqueue(seqSourceBuf.subarray(off, Math.min(seqSourceBuf.length, off + 16384)));
          }
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-length': String(seqSourceBuf.length) } });
    },
  });
  const c0 = await seqReader.readChunk(0, 64 * 1024);
  const c1 = await seqReader.readChunk(64 * 1024, 64 * 1024);
  const c2 = await seqReader.readChunk(128 * 1024, 64 * 1024);
  const c3 = await seqReader.readChunk(192 * 1024, 64 * 1024);
  await seqReader.close();
  assert.equal(seqReader.getMode(), 'sequential', '遇到 200 整文件响应应自动切换顺序流式切片器');
  assert.equal(seqHttpCalls, 1, '顺序流式切片器仅发起 1 次 HTTP 连接，零重复下载');
  assert.equal(Buffer.concat([c0, c1, c2, c3]).equals(seqSourceBuf), true, '切出字节必须 100% 逐字节无损还原');

  // B. 构造两份真实二进制文件（文件 1：120 KB；文件 2：4.2 MB 跨越 2 个百度 4MB 分片），放入夸克多级子目录树
  const file1Buf = crypto.randomBytes(120 * 1024);
  const file2Buf = crypto.randomBytes(4 * 1024 * 1024 + 200 * 1024); // 4.2 MB -> 2 个 4MB 分片！
  const file1Sha256 = crypto.createHash('sha256').update(file1Buf).digest('hex');
  const file2Sha256 = crypto.createHash('sha256').update(file2Buf).digest('hex');

  let baiduRapidMode = false;
  let baiduSuperfileCalls = 0;
  const baiduCreatedDirs = [];
  const baiduUploadedFiles = new Map(); // remotePath -> { parts: Map<partseq, Buffer>, fsId }
  let baiduSharedFsIds = null;

  const mockQuarkHttp = async (url, opts) => {
    const u = String(url);
    if (u.includes('/file/download')) {
      const fid = JSON.parse(opts.body).fids[0];
      return mockJsonRes({
        code: 0,
        data: [
          {
            fid,
            file_name: fid === 'qf_1' ? '第1课.pdf' : '第2课实战.bin',
            size: fid === 'qf_1' ? file1Buf.length : file2Buf.length,
            download_url: `https://dl.quark.example/${fid}`,
          },
        ],
      });
    }
    if (u.startsWith('https://dl.quark.example/')) {
      const buf = u.endsWith('/qf_1') ? file1Buf : file2Buf;
      const rangeHdr = String(opts?.headers?.Range || '');
      const m = /^bytes=(\d+)-(\d+)$/i.exec(rangeHdr);
      if (m) {
        const start = Number(m[1]);
        const end = Math.min(buf.length - 1, Number(m[2]));
        const slice = buf.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: { 'content-length': String(slice.length), 'accept-ranges': 'bytes' },
        });
      }
      return new Response(buf, {
        status: 200,
        headers: { 'content-length': String(buf.length), 'accept-ranges': 'bytes' },
      });
    }
    if (u.includes('/file/sort')) {
      const pdir = new URL(u).searchParams.get('pdir_fid') || '0';
      if (pdir === '0') return mockJsonRes({ code: 0, data: { list: [] } });
      if (pdir === 'q_tmp_job') {
        return mockJsonRes({
          code: 0,
          data: {
            list: [
              { fid: 'q_sub_1', file_name: '第1章', dir: true, size: 0 },
              { fid: 'q_sub_2', file_name: '第2章', dir: true, size: 0 },
            ],
          },
        });
      }
      if (pdir === 'q_sub_1') {
        return mockJsonRes({ code: 0, data: { list: [{ fid: 'qf_1', file_name: '第1课.pdf', dir: false, size: file1Buf.length }] } });
      }
      if (pdir === 'q_sub_2') {
        return mockJsonRes({ code: 0, data: { list: [{ fid: 'qf_2', file_name: '第2课实战.bin', dir: false, size: file2Buf.length }] } });
      }
      return mockJsonRes({ code: 0, data: { list: [] } });
    }
    if (u.includes('/file/delete')) return mockJsonRes({ code: 0, data: { task_id: '' } });
    if (u.includes('/file') && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      return mockJsonRes({ code: 0, data: { fid: body.file_name === 'HeyangPan_Bridge_Tmp' ? 'q_tmp_root' : 'q_tmp_job' } });
    }
    if (u.includes('/share/sharepage/token')) return mockJsonRes({ code: 0, data: { stoken: 'st_28', title: '零落盘课程目录' } });
    if (u.includes('/share/sharepage/detail')) {
      return mockJsonRes({
        code: 0,
        data: { share: { title: '零落盘课程目录' }, list: [{ fid: 'src_dir', share_fid_token: 'tok_src', file_name: '零落盘课程目录', dir: true }] },
      });
    }
    if (u.includes('/share/sharepage/save')) {
      return mockJsonRes({ code: 0, data: { finish: true, save_as: { save_as_top_fids: ['q_sub_1', 'q_sub_2'] } } });
    }
    return mockJsonRes({ code: 0, data: {} });
  };

  let fsIdSeq = 8000;
  const mockBaiduHttp = async (url, opts) => {
    const u = new URL(url);
    if (u.pathname === '/api/create' && u.searchParams.get('a') === 'commit') {
      const form = new URLSearchParams(opts.body);
      const dirPath = form.get('path');
      fsIdSeq += 1;
      baiduCreatedDirs.push(dirPath);
      return mockJsonRes({ errno: 0, path: dirPath, fs_id: fsIdSeq });
    }
    if (u.pathname === '/api/precreate') {
      const form = new URLSearchParams(opts.body);
      const remotePath = form.get('path');
      fsIdSeq += 1;
      if (baiduRapidMode) {
        return mockJsonRes({ errno: 0, return_type: 2, info: { fs_id: fsIdSeq, path: remotePath } });
      }
      baiduUploadedFiles.set(remotePath, { parts: new Map(), fsId: fsIdSeq });
      return mockJsonRes({ errno: 0, return_type: 1, uploadid: `up_${fsIdSeq}` });
    }
    if (u.pathname === '/rest/2.0/pcs/superfile2') {
      baiduSuperfileCalls += 1;
      const remotePath = u.searchParams.get('path');
      const partseq = Number(u.searchParams.get('partseq'));
      const buf = Buffer.isBuffer(opts.body) ? Buffer.from(opts.body) : Buffer.from(opts.body || '');
      const rec = baiduUploadedFiles.get(remotePath);
      rec.parts.set(partseq, buf);
      return mockJsonRes({ md5: crypto.createHash('md5').update(buf).digest('hex') });
    }
    if (u.pathname === '/api/create') {
      const form = new URLSearchParams(opts.body);
      const remotePath = form.get('path');
      const rec = baiduUploadedFiles.get(remotePath);
      return mockJsonRes({ errno: 0, fs_id: rec.fsId, path: remotePath, size: Number(form.get('size')) });
    }
    if (u.pathname === '/share/set') {
      const form = new URLSearchParams(opts.body);
      baiduSharedFsIds = JSON.parse(form.get('fid_list'));
      return mockJsonRes({ errno: 0, link: 'https://pan.baidu.com/s/1zerodisk28ok', pwd: 'zd28', shareid: 28001 });
    }
    if (u.pathname === '/api/quota') {
      return mockJsonRes({ errno: 0, total: 10e12, used: 1e12, free: 2e12 });
    }
    return mockJsonRes({ errno: 0 });
  };

  // 故意把本机剩余盘空间模拟成极小值（仅 2 MB），验证零落盘跨盘 4.3 MB 多文件绝不触发本地硬盘熔断！
  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    getDiskSpaceFn: () => ({ ok: true, totalBytes: 10 * 1024 ** 2, freeBytes: 2 * 1024 ** 2, usedBytes: 8 * 1024 ** 2 }),
    providerFactory: ({ account }) => {
      if (account.provider === 'quark') {
        return new QuarkPanHttpProvider({ cookie: 'demo_q_zd=1', httpClient: mockQuarkHttp });
      }
      if (account.provider === 'baidu') {
        return new BaiduPanHttpProvider({ cookie: 'BDUSS=demo_b_zd; STOKEN=demo_st_zd', httpClient: mockBaiduHttp });
      }
      return null;
    },
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克零落盘源', credential: 'demo_q_zd=1', quotaTotalBytes: 6e12, quotaFreeBytes: 5e12 });
    srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度零落盘目标', credential: 'BDUSS=demo_b_zd; STOKEN=demo_st_zd', quotaTotalBytes: 10e12, quotaFreeBytes: 9e12 });

    // 场景 B1：zero_disk_stream（4.2MB 多分片 + 2 个子目录保原目录结构 + 仅 2MB 模拟 C 盘空间不熔断 + 逐字节 SHA256 无损！）
    baiduRapidMode = false;
    baiduSuperfileCalls = 0;
    const streamRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.quark.cn/s/demo28zdstream',
          targetProviders: ['baidu'],
          title: '零落盘课程目录',
        }),
      })
    ).json();
    assert.equal(streamRes.ok, true, `零落盘流式跨盘应成功，实际: ${JSON.stringify(streamRes)}`);
    assert.equal(streamRes.transferMode, 'zero_disk_stream');
    assert.equal(streamRes.localDiskPeakBytes, 0, '零落盘通道本机硬盘写入峰值必须严格为 0 B');
    assert.equal(streamRes.preserveStructure, true);
    assert.equal(streamRes.perProvider.baidu.transferMode, 'zero_disk_stream');
    assert.equal(streamRes.perProvider.baidu.localDiskPeakBytes, 0);
    assert.equal(fs.existsSync(streamRes.cleanup.localDir), false, '零落盘通道绝不应创建本地临时文件残留');

    // 验证保原目录结构与 4MB 分片逐字节无损（P0-2 对外发布区落 /HeyangPan_Published/<YYYY-MM>/...）
    const d1Match = baiduCreatedDirs.find((d) => /^\/HeyangPan_Published\/\d{4}-\d{2}\/零落盘课程目录\/第1章$/.test(d));
    const d2Match = baiduCreatedDirs.find((d) => /^\/HeyangPan_Published\/\d{4}-\d{2}\/零落盘课程目录\/第2章$/.test(d));
    assert.ok(d1Match, `必须精准落在发布区并还原原始子目录 /第1章，实际: ${JSON.stringify(baiduCreatedDirs)}`);
    assert.ok(d2Match, `必须精准落在发布区并还原原始子目录 /第2章，实际: ${JSON.stringify(baiduCreatedDirs)}`);
    assert.equal(baiduSuperfileCalls, 3, '120KB(1片) + 4.2MB(2片) 应共计 3 次 4MB 纯内存分片直传');
    const pubPrefix = d1Match.slice(0, -'/第1章'.length);
    const f1Rec = baiduUploadedFiles.get(`${pubPrefix}/第1章/第1课.pdf`);
    const f2Rec = baiduUploadedFiles.get(`${pubPrefix}/第2章/第2课实战.bin`);
    assert.ok(f1Rec && f2Rec, '两文件必须各自落在对应子目录下，绝不强行打 ZIP');
    const f1Rebuilt = Buffer.concat([f1Rec.parts.get(0)]);
    const f2Rebuilt = Buffer.concat([f2Rec.parts.get(0), f2Rec.parts.get(1)]);
    assert.equal(crypto.createHash('sha256').update(f1Rebuilt).digest('hex'), file1Sha256, '文件 1 零落盘传输字节必须 100% 无损');
    assert.equal(crypto.createHash('sha256').update(f2Rebuilt).digest('hex'), file2Sha256, '文件 2 跨 4MB 分片零落盘传输字节必须 100% 无损');
    assert.equal(baiduSharedFsIds.length, 1, '多文件保原目录结构应直接分享顶层专属目录（1 个目录 fs_id）');

    // 场景 B2：zero_disk_instant（命中百度跨盘秒传，0 次 superfile2 分片，localDiskPeakBytes === 0）
    baiduRapidMode = true;
    baiduSuperfileCalls = 0;
    const instantRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.quark.cn/s/demo28zdinstant',
          targetProviders: ['baidu'],
          title: '零落盘秒传目录',
        }),
      })
    ).json();
    assert.equal(instantRes.ok, true);
    assert.equal(instantRes.transferMode, 'zero_disk_instant');
    assert.equal(instantRes.localDiskPeakBytes, 0);
    assert.equal(baiduSuperfileCalls, 0, '命中跨盘秒传时应 0 次分片上传');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('29. Google Drive 官方 OAuth 2.0 PKCE 授权闭环 + Service Account JWT + 原生 Drive API v3 断点续传/零落盘/移动 (#265-1)', async () => {
  const tmp = makeTempDir('heyang-pan-goauth-');

  // 1) 原生 Service Account RS256 JWT 签发与验签
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pemPriv = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const jwt = buildGoogleServiceAccountJwt({
    clientEmail: 'demo-sa@example.iam.gserviceaccount.com',
    privateKey: pemPriv,
  });
  const jwtParts = jwt.split('.');
  assert.equal(jwtParts.length, 3);
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${jwtParts[0]}.${jwtParts[1]}`);
  assert.equal(verifier.verify(publicKey, Buffer.from(jwtParts[2], 'base64url')), true, 'Service Account JWT 签名必须可通过 RS256 验签');

  // 2) Mock Google OAuth2 + Drive API v3 服务端
  const uploadChunks = [];
  let movedArgs = null;
  let renamedBody = null;
  const mockGoogleHttp = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) {
      return mockJsonRes({
        access_token: 'demo_google_access_token_29',
        refresh_token: 'demo_google_refresh_token_29',
        expires_in: 3600,
        token_type: 'Bearer',
      });
    }
    if (u.includes('/drive/v3/about')) {
      return mockJsonRes({
        user: { emailAddress: 'demo@example.com', displayName: 'Heyang Demo' },
        storageQuota: { limit: String(2 * 1024 ** 4), usage: String(500 * 1024 ** 3), usageInDriveTrash: '0' },
      });
    }
    if (u.includes('/upload/drive/v3/files') && opts.method === 'POST') {
      return {
        ok: true,
        status: 200,
        headers: { location: 'https://upload.google.example/session_29' },
        async text() { return ''; },
        async json() { return {}; },
      };
    }
    if (u === 'https://upload.google.example/session_29' && opts.method === 'PUT') {
      const buf = Buffer.isBuffer(opts.body) ? Buffer.from(opts.body) : Buffer.from(opts.body || '');
      uploadChunks.push({ range: opts.headers?.['Content-Range'], len: buf.length, buf });
      return mockJsonRes({ id: 'gd_file_29', name: 'zero_disk.bin', size: String(buf.length), md5Checksum: 'demo_md5' });
    }
    if (u.includes('/drive/v3/files/gd_file_29') && opts.method === 'GET') {
      return mockJsonRes({ id: 'gd_file_29', parents: ['gd_dir_old'] });
    }
    if (u.includes('/drive/v3/files/gd_file_29') && opts.method === 'PATCH') {
      const parsedU = new URL(u);
      if (parsedU.searchParams.get('addParents')) {
        movedArgs = { addParents: parsedU.searchParams.get('addParents'), removeParents: parsedU.searchParams.get('removeParents') };
      } else {
        renamedBody = JSON.parse(opts.body || '{}');
      }
      return mockJsonRes({ id: 'gd_file_29', name: renamedBody?.name || 'zero_disk.bin', parents: ['gd_dir_new'] });
    }
    if (u.includes('/drive/v3/files') && opts.method === 'GET') {
      return mockJsonRes({ files: [{ id: 'gd_folder_cold', name: 'HeyangPan_ColdBackup', mimeType: 'application/vnd.google-apps.folder', parents: ['root'] }] });
    }
    if (u.includes('/drive/v3/files') && opts.method === 'POST') {
      return mockJsonRes({ id: 'gd_folder_created', name: JSON.parse(opts.body || '{}').name });
    }
    return mockJsonRes({});
  };

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    httpClient: mockGoogleHttp,
  });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // 非 loopback 调用 /pool/google-oauth/start 必须返回 403
    const blocked = await fetch(`${url}/api/pool/google-oauth/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.99' },
      body: JSON.stringify({ clientId: 'demo_cid.apps.googleusercontent.com' }),
    });
    assert.equal(blocked.status, 403);

    // 1. 发起 Google 官方 OAuth 2.0 PKCE 授权
    const started = await (
      await fetch(`${url}/api/pool/google-oauth/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: 'demo_cid.apps.googleusercontent.com',
          clientSecret: 'demo_csec_29',
          accountName: 'Google 官方直连冷备',
          baseDir: 'HeyangPan_ColdBackup',
        }),
      })
    ).json();
    assert.equal(started.ok, true);
    assert.ok(started.authUrl.startsWith('https://accounts.google.com/o/oauth2/v2/auth'));
    assert.ok(started.authUrl.includes('code_challenge_method=S256'));
    assert.ok(started.authUrl.includes('access_type=offline'));

    // 2. 模拟 Google 回调并验证 HTML 页 + 自动加密入库与探活
    const cbRaw = await fetch(`${url}/api/pool/google-oauth/callback?code=demo_auth_code_29&state=${encodeURIComponent(started.state)}`);
    assert.equal(cbRaw.status, 200);
    const cbHtml = await cbRaw.text();
    assert.ok(cbHtml.includes('Google Drive 官方授权成功'));

    // 3. 轮询状态：脱敏无明文密钥，号池中账号已就绪且真实配额为 2 TB
    const st = await (await fetch(`${url}/api/pool/google-oauth/status?sessionId=${encodeURIComponent(started.sessionId)}`)).json();
    assert.equal(st.ok, true);
    assert.equal(st.session.status, 'succeeded');
    assert.equal(st.session.email, 'demo@example.com');
    assert.ok(!JSON.stringify(st).includes('demo_csec_29'));
    assert.ok(!JSON.stringify(st).includes('demo_google_refresh_token_29'));

    const gAcc = srv.runtime.pool.getAccount(st.session.accountId);
    assert.equal(gAcc.status, 'active');
    assert.equal(gAcc.quotaTotalBytes, 2 * 1024 ** 4);

    // 4. 验证原生 Drive API v3 零落盘上传 + 移动 + 改名（无需 rclone）
    const gd = new GoogleDriveColdBackupProvider({
      credential: {
        authMode: 'oauth2',
        client_id: 'demo_cid.apps.googleusercontent.com',
        client_secret: 'demo_csec_29',
        refresh_token: 'demo_google_refresh_token_29',
      },
      httpClient: mockGoogleHttp,
    });
    assert.equal(gd.supportsZeroDiskStream(), true);
    const payload = crypto.randomBytes(65536);
    const up = await gd.uploadFromStreamSource({
      fileName: 'zero_disk.bin',
      size: payload.length,
      remoteDir: 'HeyangPan_ColdBackup',
      readChunk: async (off, len) => payload.subarray(off, off + len),
    });
    assert.equal(up.ok, true);
    assert.equal(up.localDiskPeakBytes, 0);
    assert.equal(uploadChunks.length, 1);
    assert.equal(uploadChunks[0].buf.equals(payload), true);

    const mv = await gd.moveFiles({ fids: ['gd_file_29'], targetDirId: 'gd_dir_new' });
    assert.equal(mv.ok, true);
    assert.equal(movedArgs.addParents, 'gd_dir_new');
    assert.equal(movedArgs.removeParents, 'gd_dir_old');

    const rn = await gd.renameFile({ fid: 'gd_file_29', fileName: 'renamed.bin' });
    assert.equal(rn.ok, true);
    assert.equal(renamedBody.name, 'renamed.bin');
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('30. 僵尸任务启动自愈 + 本地目录保结构直传与多盘进度 + 热文件夹归类 + 云端智能整理与 Agent 工具 (#265-2/3)', async () => {
  const tmp = makeTempDir('heyang-pan-org-');
  const dataDir = path.join(tmp, 'data');

  // 1) 启动自愈：往库里预置 1 条卡在 71% 的 running 僵尸任务，构造 TaskQueueManager 后自动转 failed / interrupted
  const preDb = new PanDatabase({ dataDir });
  const ts = new Date().toISOString();
  preDb.db
    .prepare(
      `INSERT INTO tasks (id, type, title, status, progress, speed_bps, stage, payload_json, result_json, error, attempts, max_attempts, created_at, updated_at)
       VALUES ('tsk_zombie_71', 'local_ingest', '僵尸测试任务', 'running', 71, 0, 'uploading_quark', '{}', '{}', '', 1, 3, ?, ?)`
    )
    .run(ts, ts);
  preDb.close();

  // 2) 热文件夹归类纯函数验证
  const hotRoot = path.join(tmp, 'hot-inbox');
  const epInSubdir = path.join(hotRoot, '凡人修仙传', 'ep01.mp4');
  fs.mkdirSync(path.dirname(epInSubdir), { recursive: true });
  fs.writeFileSync(epInSubdir, 'demo');
  assert.equal(inferArchiveFolderName(epInSubdir, hotRoot), '凡人修仙传', '子目录内文件应直接复用顶级子目录名');
  assert.equal(inferArchiveFolderName(path.join(hotRoot, '万妖图录传_第03集_1080P.mp4'), hotRoot), '万妖图录传', '根目录分集视频应自动剥离集数归入系列文件夹');
  assert.equal(extractSeriesBaseName('Python自动化_EP05.mp4'), 'Python自动化');
  assert.equal(inferArchiveFolderName(path.join(hotRoot, '独立说明文档.pdf'), hotRoot), '文档资料');

  // 3) 构造本地多级目录（不传 packZip -> 默认保原目录结构直传，不强打 ZIP！）+ 云盘智能整理测试
  const srcSeriesDir = path.join(tmp, '万妖图录传第一季');
  fs.mkdirSync(path.join(srcSeriesDir, '高清正片'), { recursive: true });
  fs.writeFileSync(path.join(srcSeriesDir, '高清正片', '第01集.mp4'), Buffer.alloc(1024, 0x31));
  fs.writeFileSync(path.join(srcSeriesDir, '高清正片', '第02集.mp4'), Buffer.alloc(1024, 0x32));
  fs.writeFileSync(path.join(srcSeriesDir, '配套讲义.pdf'), Buffer.alloc(512, 0x33));

  const quarkCreatedDirs = [];
  const quarkUploadedFiles = [];
  const quarkMovedCalls = [];

  const srv = createPanWorkbenchServer({
    dataDir,
    providerFactory: ({ account }) => {
      if (account.provider === 'quark') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total_capacity: 6e12, use_capacity: 1e12, free_capacity: 5e12 };
          },
          async ensureDir({ pdirFid = '0', dirName }) {
            const fid = `qdir_${pdirFid}_${dirName}`;
            quarkCreatedDirs.push({ pdirFid, dirName, fid });
            return { ok: true, fid, file_name: dirName };
          },
          async createDir({ pdirFid = '0', fileName }) {
            const fid = `qdir_new_${fileName}`;
            quarkCreatedDirs.push({ pdirFid, dirName: fileName, fid });
            return { ok: true, fid, file_name: fileName };
          },
          async listDir() {
            return {
              ok: true,
              pdir_fid: '0',
              files: [
                { fid: 'q_sys_backup', file_name: '我的备份', dir: true, size: 0, backup_source: true, category: 20 },
                { fid: 'q_ep1', file_name: '凡人修仙传_第01集.mp4', dir: false, size: 1000 },
                { fid: 'q_ep2', file_name: '凡人修仙传_第02集.mp4', dir: false, size: 1000 },
                { fid: 'q_doc1', file_name: '架构笔记.pdf', dir: false, size: 500 },
                { fid: 'q_img1', file_name: 'K-夸克网盘功能介绍.jpg', dir: false, size: 320 },
                { fid: 'q_aud1', file_name: '片尾主题曲.mp3', dir: false, size: 640 },
              ],
            };
          },
          async moveFiles({ fids, toPdirFid }) {
            quarkMovedCalls.push({ fids, toPdirFid });
            return { ok: true, moved_fids: fids, to_pdir_fid: toPdirFid };
          },
          async uploadLocalFile({ localPath, toPdirFid, fileName, onProgress }) {
            quarkUploadedFiles.push({ toPdirFid, fileName: fileName || path.basename(localPath), isZip: String(localPath).endsWith('.zip') });
            if (onProgress) onProgress({ uploadedBytes: 1024, totalBytes: 1024, percent: 100 });
            return { ok: true, verified: true, fid: `qf_${quarkUploadedFiles.length}`, file_name: fileName || path.basename(localPath), size: 1024 };
          },
          async createShareLink({ fids }) {
            return { ok: true, share_url: 'https://pan.quark.cn/s/dirpreserved30', passcode: 'd30', fids };
          },
        };
      }
      if (account.provider === 'baidu') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total: 5e12, used: 1e12, free: 4e12 };
          },
          async ensureDir() {
            return { ok: false, code: 'MOCK_BAIDU_FAIL', message: '模拟百度目标临时失败' };
          },
          async uploadLocalFile() {
            return { ok: false, code: 'MOCK_BAIDU_FAIL', message: '模拟百度目标临时失败' };
          },
        };
      }
      return null;
    },
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // 验证僵尸任务重启即自愈
    const zombie = (await (await fetch(`${url}/api/tasks/tsk_zombie_71`)).json()).task;
    assert.equal(zombie.status, 'failed');
    assert.equal(zombie.stage, 'interrupted');
    assert.ok(zombie.error.includes('服务重启'));

    const qAcc = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克结构上传号', credential: 'demo_q_30=1' });
    srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度模拟失败号', credential: 'BDUSS=demo_b_30' });

    // 本地目录上传（未传 packZip）：必须保原目录结构逐文件上传（不强打 ZIP），且百度失败不阻断夸克完成
    const upStart = await (
      await fetch(`${url}/api/ingest/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: srcSeriesDir,
          targetProviders: ['baidu', 'quark'],
          stableSeconds: 0,
        }),
      })
    ).json();
    assert.equal(upStart.ok, true);

    let doneTask = null;
    for (let i = 0; i < 40; i++) {
      const t = (await (await fetch(`${url}/api/tasks/${upStart.task.id}`)).json()).task;
      if (['completed', 'failed', 'partial'].includes(t.status)) {
        doneTask = t;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(doneTask);
    assert.equal(doneTask.result.preserveStructure, true, '文件夹默认上传应保原目录结构不强打 ZIP');
    assert.equal(quarkUploadedFiles.length, 3, '3 个文件应逐文件直传至对应子目录');
    assert.ok(quarkUploadedFiles.every((f) => !f.isZip), '默认绝不应打包成 ZIP 上传');
    assert.ok(quarkCreatedDirs.some((d) => d.dirName === '万妖图录传第一季'), '应按源文件夹名自动创建同名云端目录');
    assert.ok(quarkCreatedDirs.some((d) => d.dirName === '高清正片'), '应递归还原原始子目录 高清正片');
    assert.equal(doneTask.perProvider.baidu.status, 'failed', '百度失败应精确体现在 perProvider');
    assert.equal(doneTask.perProvider.quark.status, 'succeeded', '百度失败绝不可阻断夸克完成上传');
    assert.deepEqual(doneTask.targetProviders, ['baidu', 'quark']);

    // 云端智能整理归类 preview + apply（自动跳过「我的备份」系统保护目录！）
    const orgPrev = await (
      await fetch(`${url}/api/files/organize/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: qAcc.id, dirId: '0', strategy: 'by_series' }),
      })
    ).json();
    assert.equal(orgPrev.ok, true);
    assert.equal(orgPrev.dryRun, true);
    assert.equal(orgPrev.skippedProtectedCount, 1);
    assert.deepEqual(orgPrev.skippedProtectedNames, ['我的备份']);
    assert.equal(orgPrev.groups.length, 1);
    assert.equal(orgPrev.groups[0].folderName, '凡人修仙传');
    assert.equal(orgPrev.groups[0].count, 2);

    // 按类型整理（by_type）：图片归入「图片素材」、音频归入「音频资料」、视频归入「视频合集」、PDF归入「文档课件」
    const orgByType = await (
      await fetch(`${url}/api/files/organize/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: qAcc.id, dirId: '0', strategy: 'by_type' }),
      })
    ).json();
    assert.equal(orgByType.ok, true);
    assert.equal(orgByType.skippedProtectedCount, 1);
    const byFolder = new Map(orgByType.groups.map((g) => [g.folderName, g.items.map((x) => x.name)]));
    assert.deepEqual(byFolder.get('图片素材'), ['K-夸克网盘功能介绍.jpg']);
    assert.deepEqual(byFolder.get('音频资料'), ['片尾主题曲.mp3']);
    assert.deepEqual(byFolder.get('文档课件'), ['架构笔记.pdf']);
    assert.equal(byFolder.get('视频合集')?.length, 2);
    assert.equal(byFolder.has('其他文件'), false);

    const orgApply = await (
      await fetch(`${url}/api/pan-workbench/files/organize/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: qAcc.id, dirId: '0', strategy: 'by_series' }),
      })
    ).json();
    assert.equal(orgApply.ok, true);
    assert.equal(orgApply.movedCount, 2);
    assert.ok(orgApply.createdFolders.length === 1 && orgApply.createdFolders[0].fid, '新建分类目录必须回传有效 fid');
    assert.equal(quarkMovedCalls.length, 1);
    assert.equal(quarkMovedCalls[0].toPdirFid, orgApply.createdFolders[0].fid, '必须将文件移动到新建的分类目录 fid 而不是根目录');
    assert.deepEqual(quarkMovedCalls[0].fids.sort(), ['q_ep1', 'q_ep2']);

    // Agent 已注册 organize_cloud_folder & move_cloud_files
    const toolsRes = await (await fetch(`${url}/api/agent/tools`)).json();
    const names = toolsRes.tools.map((t) => t.name);
    assert.ok(names.includes('organize_cloud_folder'));
    assert.ok(names.includes('move_cloud_files'));
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('31. 迅雷配额降级保活 + 局域网重启自恢复与虚拟网卡降权 + AI三槽独立记忆 + 爆款推广文案 + 夸克源删真测活与一键清理 (#265-4/5/6/7/8)', async () => {
  const tmp = makeTempDir('heyang-pan-prod8-');
  const dataDir = path.join(tmp, 'data');

  // 1) 虚拟网卡降权排序校验（物理 WLAN 排第 1，vEthernet/Clash 排后且标 isVirtual=true）
  const detectedIps = detectLanIpv4Addresses(() => ({
    'vEthernet (WSL)': [{ address: '172.24.16.1', family: 'IPv4', internal: false }],
    Clash: [{ address: '198.18.0.1', family: 'IPv4', internal: false }],
    WLAN: [{ address: '192.168.5.11', family: 'IPv4', internal: false }],
  }));
  assert.equal(detectedIps[0].interfaceName, 'WLAN');
  assert.equal(detectedIps[0].isVirtual, false);
  assert.equal(detectedIps[1].isVirtual, true);
  assert.equal(detectedIps[2].isVirtual, true);

  // 2) 迅雷 /drive/v1/about 返回 CAPTCHA_REQUIRED 但 /drive/v1/files 正常返回 200 -> 保持 active 并保留原有 10GB 配额！
  const xlProvider = new XunleiPanHttpProvider({
    credential: { access_token: 'demo_xl_alive_tok', expires_at_ms: Date.now() + 600000 },
    httpClient: async (url) => {
      const u = String(url);
      if (u.includes('/shield/captcha/init')) {
        return mockJsonRes({ error: 'captcha_invalid' }, 400);
      }
      if (u.includes('/drive/v1/about')) {
        return mockJsonRes({ error: 'captcha_required', error_code: 3 }, 400);
      }
      if (u.includes('/drive/v1/files')) {
        return mockJsonRes({ files: [{ id: 'f1', name: '我的资源', kind: 'drive#folder' }] });
      }
      return mockJsonRes({});
    },
  });
  const xlQuotaFallback = await xlProvider.checkAuthAndQuota();
  assert.equal(xlQuotaFallback.ok, true);
  assert.equal(xlQuotaFallback.quotaFallback, true);
  assert.equal(xlQuotaFallback.preserveExistingQuota, true);

  // 3) 夸克原文件已删真测活（/token 200 但 /detail list=[] _total=0 share.status=3 -> dead / source_file_deleted_or_empty）
  const mockShareHttp = async (url) => {
    const u = String(url);
    if (u.includes('/share/sharepage/token')) {
      return mockJsonRes({ code: 0, data: { stoken: 'demo_st_31', title: '已删原文件资料' } });
    }
    if (u.includes('/share/sharepage/detail') && u.includes('deleted31')) {
      return mockJsonRes({
        code: 0,
        data: { share: { title: '已删原文件资料', status: 3, size: 0 }, list: [] },
        metadata: { _total: 0 },
      });
    }
    if (u.includes('/share/sharepage/detail')) {
      return mockJsonRes({
        code: 0,
        data: { share: { title: '正常存活资料', status: 1, size: 2048 }, list: [{ fid: 'ok1', file_name: 'a.pdf', size: 2048 }] },
        metadata: { _total: 1 },
      });
    }
    return mockJsonRes({ code: 0, data: {} });
  };

  const deletedProbe = await probeShareLinkMultiDisk('https://pan.quark.cn/s/deleted31', { httpClient: mockShareHttp });
  assert.equal(deletedProbe.alive, false);
  assert.equal(deletedProbe.status, 'dead');
  assert.equal(deletedProbe.sourceDeleted, true);
  assert.equal(deletedProbe.reason, 'source_file_deleted_or_empty');

  // 4) 端到端 HTTP 验证：迅雷探活保配额 + AI 三槽独立加密记忆 + 爆款推广文案 + cleanup-dead + 局域网重启自恢复
  const srv1 = createPanWorkbenchServer({
    dataDir,
    httpClient: mockShareHttp,
    networkInterfacesFn: () => ({
      WLAN: [{ address: '127.0.0.1', family: 'IPv4', internal: false }],
    }),
    providerFactory: ({ account }) => {
      if (account.provider === 'xunlei') return xlProvider;
      return null;
    },
  });
  const { url: url1 } = await srv1.listen(0, '127.0.0.1');
  try {
    // A. 迅雷探活保留已有 10GB 配额并恢复 active
    const xlAcc = srv1.runtime.pool.createAccount({
      provider: 'xunlei',
      name: '迅雷保活测试号',
      credential: { access_token: 'demo_xl_alive_tok' },
      quotaTotalBytes: 10 * 1024 ** 3,
      quotaUsedBytes: 1 * 1024 ** 3,
      quotaFreeBytes: 9 * 1024 ** 3,
    });
    const probeXl = await (await fetch(`${url1}/api/pool/accounts/${xlAcc.id}/probe`, { method: 'POST' })).json();
    assert.equal(probeXl.ok, true);
    assert.equal(probeXl.account.status, 'active');
    assert.equal(probeXl.account.quotaTotalBytes, 10 * 1024 ** 3, '降级保活必须保留原 10GB 配额不归零');
    assert.equal(probeXl.account.quotaFreeBytes, 9 * 1024 ** 3);

    // B. AI 模型三预设分槽独立记忆（BYOK -> Magpie -> HeyangAI -> 切回 BYOK 绝不丢任何配置！）
    await fetch(`${url1}/api/agent/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerPreset: 'byok',
        baseUrl: 'https://my-byok.example.com/v1',
        model: 'deepseek-chat',
        apiKey: 'sk-demo-byok-secret-12345678',
      }),
    });
    await fetch(`${url1}/api/agent/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerPreset: 'magpie' }),
    });
    await fetch(`${url1}/api/agent/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerPreset: 'heyangai',
        model: 'gpt-4o-mini',
        apiKey: 'sk-demo-heyang-secret-87654321',
      }),
    });
    const backByok = await (
      await fetch(`${url1}/api/agent/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerPreset: 'byok' }),
      })
    ).json();
    assert.equal(backByok.ok, true);
    assert.equal(backByok.config.providerPreset, 'byok');
    assert.equal(backByok.config.baseUrl, 'https://my-byok.example.com/v1', '切回 BYOK 必须完整保留原 baseUrl');
    assert.equal(backByok.config.model, 'deepseek-chat', '切回 BYOK 必须完整保留原 model');
    assert.equal(backByok.config.hasApiKey, true, '切回 BYOK 必须完整保留原加密 API Key');
    assert.equal(backByok.config.profiles.magpie.model, '', 'Magpie 槽未手动选模型时必须保持空串绝不盲填默认模型');
    assert.equal(backByok.config.profiles.heyangai.hasApiKey, true, 'HeyangAI 槽加密 Key 必须同步独立留存');
    assert.ok(!JSON.stringify(backByok).includes('sk-demo-byok-secret-12345678'), '响应绝不可回传明文 Key');

    // C. 爆款推广文案（7 平台差异化 + copyBlocks）
    const aliveLib = (
      await (
        await fetch(`${url1}/api/library`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Python自动化实战全套课件 4K完结',
            category: 'courseware',
            sizeBytes: 3.2 * 1024 ** 3,
            fileCount: 48,
            links: [
              { provider: 'quark', shareUrl: 'https://pan.quark.cn/s/alive31ok', passcode: 'qk31' },
              { provider: 'baidu', shareUrl: 'https://pan.baidu.com/s/1alive31ok', passcode: 'bd31' },
            ],
          }),
        })
      ).json()
    ).item;
    const deadLib = (
      await (
        await fetch(`${url1}/api/library`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: '已删原文件失效资料',
            links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/deleted31' }],
          }),
        })
      ).json()
    ).item;

    const xhsCopy = await (
      await fetch(`${url1}/api/library/promo-copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemIds: [aliveLib.id], platform: 'xiaohongshu' }),
      })
    ).json();
    assert.equal(xhsCopy.ok, true);
    assert.equal(xhsCopy.platform, 'xiaohongshu');
    assert.equal(xhsCopy.copyBlocks.length, 1);
    assert.ok(xhsCopy.text.includes('为什么强烈推荐'), '小红书爆款文案应包含结构化核心卖点');
    assert.ok(xhsCopy.text.includes('提取码：qk31') && xhsCopy.text.includes('#'), '爆款文案应含提取码与话题标签');

    // D. 全库测活检出 sourceDeletedCount + 一键清理失效资料
    const checked = await (await fetch(`${url1}/api/library/check-all`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    assert.equal(checked.ok, true);
    assert.equal(checked.sourceDeletedCount, 1);
    assert.deepEqual(checked.deadItemIds, [deadLib.id]);

    const cleaned = await (
      await fetch(`${url1}/api/pan-workbench/library/cleanup-dead`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'delete_dead_items' }),
      })
    ).json();
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.removedItemsCount, 1);
    assert.deepEqual(cleaned.removedItemIds, [deadLib.id]);
    const remainLib = (await (await fetch(`${url1}/api/library`)).json()).items;
    assert.equal(remainLib.length, 1);
    assert.equal(remainLib[0].id, aliveLib.id);

    // E. 开启远程操控并验证 /api/system/remote-access 返回 firewallCommand
    const rCfg = await (
      await fetch(`${url1}/api/system/remote-access`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      })
    ).json();
    assert.equal(rCfg.ok, true);
    assert.equal(rCfg.enabled, true);
    assert.ok(rCfg.firewallCommand.includes('netsh advfirewall'));
  } finally {
    await srv1.close();
  }

  // F. 模拟服务重启：使用相同 dataDir 与真实局域网回环 IP 重启，验证 listen() 自动恢复局域网监听！
  const realLan = detectLanIpv4Addresses().find((a) => !a.isVirtual) || detectLanIpv4Addresses()[0];
  if (realLan?.ip) {
    const srv2 = createPanWorkbenchServer({ dataDir });
    const listened2 = await srv2.listen(0, '127.0.0.1');
    try {
      const rInfo2 = await (await fetch(`${listened2.url}/api/system/remote-access`)).json();
      assert.equal(rInfo2.ok, true);
      assert.equal(rInfo2.enabled, true);
      assert.equal(rInfo2.lanListenerActive, true, '服务重启后必须自动恢复局域网辅助监听');
      assert.equal(rInfo2.selfReachable, true, '重启后本机局域网自检探针必须可达');
    } finally {
      await srv2.close();
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('32. 阿里新主域 + 移动真SHA256与UTF-8截断 + 迅雷会话提示 + AI三槽模型隔离 + 无提取码文案 + 上传partial/100%与UC已存盘待实名 (#276)', async () => {
  const tmp = makeTempDir('heyang-pan-prod276-');
  const dataDir = path.join(tmp, 'data');

  try {
    // 1) 阿里云盘主域迁至 alipan.com（auth.alipan.com / api.alipan.com），免登录测活绝不再命中已断连的 aliyundrive.com
    assert.equal(ALIYUN_DEFAULT_AUTH_BASE_URL, 'https://auth.alipan.com');
    assert.equal(ALIYUN_DEFAULT_API_BASE_URL, 'https://api.alipan.com');
    const seenAliUrls = [];
    const aliProbe = await probeShareLinkMultiDisk('https://www.alipan.com/s/demo276ali', {
      httpClient: async (u) => {
        seenAliUrls.push(String(u));
        return mockJsonRes({ share_name: '阿里新域测试包', file_count: 1, file_infos: [{ file_id: 'f1', name: 'a.pdf', size: 1024 }] });
      },
    });
    assert.equal(aliProbe.alive, true);
    assert.ok(seenAliUrls.length === 1 && seenAliUrls[0].startsWith('https://api.alipan.com/'));

    // 2) 中国移动云盘：computeFileHashes/streamComputeSourceHashes 计算真实 64 位 SHA256；uploadLocalFile & uploadFromStreamSource 传 SHA256；超长中文名截断 <= 180 字节且保扩展名
    const longChineseName = `${'全网精选高清剧集资料归档合集'.repeat(10)}.mp4`;
    assert.ok(Buffer.byteLength(longChineseName, 'utf8') > 255);
    const truncated = truncateNameByUtf8Bytes(longChineseName, 180);
    assert.ok(Buffer.byteLength(truncated, 'utf8') <= 180, '截断后 UTF-8 字节数必须严格 <= 180');
    assert.ok(truncated.endsWith('.mp4'), '截断后必须完整保留扩展名');

    const samplePath = path.join(tmp, 'caiyun_sha256_sample.bin');
    const sampleBuf = Buffer.from('HeyangPan-Caiyun-SHA256-Test-Payload-2026');
    fs.writeFileSync(samplePath, sampleBuf);
    const expectedSha256 = crypto.createHash('sha256').update(sampleBuf).digest('hex');
    const localHashes = await computeFileHashes(samplePath);
    assert.equal(localHashes.sha256, expectedSha256);
    assert.equal(localHashes.sha256.length, 64);

    const streamHashes = await streamComputeSourceHashes({
      url: 'https://mock.src.local/file.bin',
      httpClient: async () => ({ ok: true, status: 200, headers: { 'content-length': String(sampleBuf.length) }, body: sampleBuf }),
    });
    assert.equal(streamHashes.ok, true);
    assert.equal(streamHashes.sha256, expectedSha256);

    const capturedCaiyunCreates = [];
    const caiyunClient = new CaiyunPanHttpProvider({
      credential: { auth_token: 'Basic ZGVtbzpkZW1v', account: '13800000000' },
      httpClient: async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/hcy/file/list')) return mockJsonRes({ code: '0000', success: true, data: { items: [] } });
        if (u.includes('/hcy/file/create')) {
          const body = JSON.parse(String(init.body || '{}'));
          capturedCaiyunCreates.push(body);
          if (body.type === 'folder') return mockJsonRes({ code: '0000', success: true, data: { fileId: 'cy_dir_1' } });
          return mockJsonRes({ code: '0000', success: true, data: { fileId: 'cy_file_1', rapidUpload: true } });
        }
        return mockJsonRes({ code: '0000', success: true, data: {} });
      },
    });
    const cyDir = await caiyunClient.ensureDir({ parentFileId: '/', dirName: '长目录名称测试'.repeat(20) });
    assert.equal(cyDir.ok, true);
    const cyUp = await caiyunClient.uploadLocalFile({ localPath: samplePath, toParentFileId: cyDir.file_id, fileName: longChineseName });
    assert.equal(cyUp.ok, true);
    const cyStreamUp = await caiyunClient.uploadFromStreamSource({
      fileName: longChineseName,
      size: sampleBuf.length,
      sha256: expectedSha256,
      toParentFileId: cyDir.file_id,
    });
    assert.equal(cyStreamUp.ok, true);
    assert.equal(cyStreamUp.transferMode, 'zero_disk_instant');

    const folderCreate = capturedCaiyunCreates.find((b) => b.type === 'folder');
    assert.ok(Buffer.byteLength(folderCreate.name, 'utf8') <= 180);
    const fileCreates = capturedCaiyunCreates.filter((b) => b.type === 'file');
    assert.equal(fileCreates.length, 2);
    for (const fc of fileCreates) {
      assert.equal(fc.contentHashAlgorithm, 'SHA256');
      assert.equal(fc.contentHash, expectedSha256.toUpperCase(), '移动上传必须传真实 64 位大写 SHA256');
      assert.ok(Buffer.byteLength(fc.name, 'utf8') <= 180);
    }

    // 3) 迅雷：合规复用浏览器捕获元数据，若服务端返回人机交互 url 绝不绕过并返回明确重扫提示，探活降级保活且暴露 writeWarning
    const xlInitBodies = [];
    const xlClient = new XunleiPanHttpProvider({
      credential: {
        access_token: 'demo_xl_276_tok',
        expires_at_ms: Date.now() + 600000,
        captcha_sign: '1.captured_browser_sign_demo',
        captcha_timestamp: '1760000000000',
        client_version: '1.50.0',
        package_name: 'pan.xunlei.com',
      },
      httpClient: async (u, init = {}) => {
        const s = String(u);
        if (s.includes('/v1/shield/captcha/init')) {
          xlInitBodies.push(JSON.parse(String(init.body || '{}')));
          return mockJsonRes({ url: 'https://verify.xunlei.com/interactive-challenge' });
        }
        if (s.includes('/drive/v1/about')) {
          return mockJsonRes({ error: 'captcha_invalid', error_code: 9 }, 400);
        }
        if (s.includes('/drive/v1/files')) {
          return mockJsonRes({ files: [{ id: 'xl_f1', name: 'ok.txt', kind: 'drive#file', size: 12 }] });
        }
        return mockJsonRes({});
      },
    });
    const xlProbe = await xlClient.checkAuthAndQuota();
    assert.equal(xlProbe.ok, true);
    assert.equal(xlProbe.quotaFallback, true);
    assert.ok(xlProbe.writeWarning.includes('目录正常'));
    assert.ok(xlInitBodies.length >= 1 && xlInitBodies[0].meta?.captcha_sign === '1.captured_browser_sign_demo');

    // 4) HTTP 全链路测试：AI 三槽 availableModels 独立隔离 + POST /api/agent/test + 无提取码纯净文案 + 本地多盘上传 partial(progress=100) + localDeleteProtection + UC saved_no_share
    const localUpFile = path.join(tmp, 'multi_disk_demo.pdf');
    fs.writeFileSync(localUpFile, Buffer.alloc(2048, 0x42));

    const srv = createPanWorkbenchServer({
      dataDir,
      httpClient: async (u) => {
        const s = String(u);
        if (s.startsWith('https://byok.demo.local/v1/models')) {
          return mockJsonRes({ data: [{ id: 'byok-m1' }, { id: 'byok-m2' }, { id: 'byok-m3' }, { id: 'byok-m4' }] });
        }
        if (s.startsWith('http://127.0.0.1:3425/v1/models')) {
          return mockJsonRes({ data: [{ id: 'gptfree-pool/gpt-6-luna' }] });
        }
        if (s.includes('/share/sharepage/token')) {
          return mockJsonRes({ code: 0, data: { stoken: 'st_ok', title: '存活资料' } });
        }
        if (s.includes('/share/sharepage/detail')) {
          return mockJsonRes({ code: 0, data: { share: { status: 1, title: '存活资料' }, list: [{ fid: 'f1', file_name: 'a.pdf', size: 100 }] }, metadata: { _total: 1 } });
        }
        return mockJsonRes({});
      },
      providerFactory: ({ account }) => {
        if (account.provider === 'quark') {
          return {
            async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 }; },
            async ensureDir() { return { ok: true, fid: 'q_dir_276' }; },
            async uploadLocalFile() { return { ok: true, verified: true, fid: 'q_f_276', file_name: 'multi_disk_demo.pdf', size: 2048 }; },
            async createShareLink() { return { ok: true, share_url: 'https://pan.quark.cn/s/clean276nopwd', passcode: '' }; },
          };
        }
        if (account.provider === 'uc') {
          return {
            async checkAuthAndQuota() { return { ok: true, total_capacity: 2e12, use_capacity: 1e11, free_capacity: 1.9e12 }; },
            async ensureDir() { return { ok: true, fid: 'uc_dir_276' }; },
            async uploadLocalFile() { return { ok: true, verified: true, fid: 'uc_f_276', file_name: 'multi_disk_demo.pdf', remote_path: '/HeyangPan_Archive/multi_disk_demo.pdf', size: 2048 }; },
            async createShareLink() { return { ok: false, code: 'UC_REAL_NAME_REQUIRED', message: '该 UC 网盘账号尚未完成实名认证，UC 官方禁止创建公开分享链' }; },
          };
        }
        if (account.provider === 'baidu') {
          return {
            async checkAuthAndQuota() { return { ok: true, total: 5e12, used: 1e12, free: 4e12 }; },
            async uploadLocalFile() { return { ok: false, code: 'MOCK_BAIDU_276_FAIL', message: '模拟百度目标临时失败' }; },
          };
        }
        return null;
      },
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      // A. AI 三槽测试连通严格隔离（当前激活槽保持 magpie，单测 byok 不污染 magpie/heyangai）
      const byokTest = await (
        await fetch(`${url}/api/agent/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ providerPreset: 'byok', baseUrl: 'https://byok.demo.local/v1', apiKey: 'sk-demo-276-key' }),
        })
      ).json();
      assert.equal(byokTest.ok, true);
      assert.equal(byokTest.preset, 'byok');
      assert.deepEqual(byokTest.models, ['byok-m1', 'byok-m2', 'byok-m3', 'byok-m4']);
      assert.equal(byokTest.selectedModel, '', '未填写 model 时 probe/test 绝不能替用户盲选 models[0]');

      const cfgAfterTest = (await (await fetch(`${url}/api/agent/config`)).json()).config;
      assert.equal(cfgAfterTest.providerPreset, 'magpie', '按槽测 BYOK 绝不可篡改全局激活槽 magpie');
      assert.deepEqual(cfgAfterTest.profiles.byok.availableModels, ['byok-m1', 'byok-m2', 'byok-m3', 'byok-m4']);
      assert.equal(cfgAfterTest.profiles.byok.connected, true);
      assert.deepEqual(cfgAfterTest.profiles.magpie.availableModels, [], 'BYOK 测出的模型绝不可串台到 magpie 槽');
      assert.deepEqual(cfgAfterTest.availableModels, [], '顶层 availableModels 必须仅映射当前激活槽 magpie');
      assert.deepEqual(cfgAfterTest.profiles.heyangai.availableModels, []);

      // B. 多盘上传：夸克成功 + UC 已存盘待实名 + 百度失败 + 开启删源保护
      srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克276', credential: '__pus=q276' });
      srv.runtime.pool.createAccount({ provider: 'uc', name: 'UC276未实名', credential: '__pus=uc276' });
      srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度276失败', credential: 'BDUSS=b276' });

      const upRes = await (
        await fetch(`${url}/api/ingest/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: localUpFile,
            title: '多盘实测样片',
            targetProviders: ['quark', 'uc', 'baidu'],
            deleteLocalAfterUpload: true,
            stableSeconds: 0,
          }),
        })
      ).json();
      assert.equal(upRes.ok, true);

      let doneTask = null;
      for (let i = 0; i < 60; i++) {
        const t = (await (await fetch(`${url}/api/tasks/${upRes.task.id}`)).json()).task;
        if (['completed', 'partial', 'failed'].includes(t.status)) {
          doneTask = t;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(doneTask.status, 'partial', '夸克/UC成功且百度失败时应为 partial 部分成功');
      assert.equal(doneTask.progress, 100, '终态任务进度必须推进至 100%');
      assert.equal(doneTask.localDeleted, false);
      assert.equal(doneTask.localDeleteProtection?.enabled, true);
      assert.equal(doneTask.localDeleteProtection?.blocked, true);
      assert.equal(doneTask.localDeleteProtection?.deleted, false);
      assert.equal(fs.existsSync(localUpFile), true, '部分失败时本地源文件必须 100% 完好未删');
      assert.equal(doneTask.perProvider.uc.savedNoShare, true);
      assert.equal(doneTask.perProvider.uc.status, 'saved_no_share');

      // C. 资料库验证：收录夸克存活链 + UC saved_no_share（带 remotePath），不计死链、不被误清理、文案零提取码字样
      const libItems = (await (await fetch(`${url}/api/library`)).json()).items;
      assert.equal(libItems.length, 1);
      const item = libItems[0];
      assert.equal(item.deadLinkCount, 0, 'UC saved_no_share 绝不可计入死链预警');
      assert.equal(item.savedNoShareCount, 1);
      const ucLink = item.links.find((l) => l.provider === 'uc');
      assert.ok(ucLink);
      assert.equal(ucLink.status, 'saved_no_share');
      assert.equal(ucLink.savedNoShare, true);
      assert.equal(ucLink.shareUrl, '');
      assert.equal(ucLink.remotePath, '/HeyangPan_Archive/multi_disk_demo.pdf');

      // 批量测活跳过 saved_no_share 不误判，一键清理不误删
      const chk = await (await fetch(`${url}/api/library/check-all`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
      assert.equal(chk.ok, true);
      assert.equal(chk.checkedCount, 1, '仅测有公开链接的夸克链，自动跳过 UC saved_no_share');
      assert.equal(chk.skippedSavedNoShareCount, 1);
      assert.equal(chk.deadCount, 0);

      const cln = await (await fetch(`${url}/api/library/cleanup-dead`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'delete_dead_items' }) })).json();
      assert.equal(cln.removedItemsCount, 0, 'saved_no_share 绝不可被一键清理误删');

      // 推广文案：小红书严格零裸链，无提取码链接绝不出现「提取码」「资料库未提供」，且跳过空链 UC；社群平台允许发链且同样不含「提取码」与 UC
      const promo = await (
        await fetch(`${url}/api/library/promo-copy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ itemIds: [item.id], platform: 'xiaohongshu' }),
        })
      ).json();
      assert.equal(promo.ok, true);
      assert.equal(/https?:\/\//i.test(promo.text), false, '小红书文案必须严格零裸链');
      assert.equal(promo.text.includes('提取码'), false, '无提取码的夸克链接文案绝不允许出现「提取码」字样');
      assert.equal(promo.text.includes('资料库未提供'), false);
      assert.equal(promo.text.includes('UC'), false, 'saved_no_share 无公开链接项不应产生空链接行');

      const qqPromo = await (
        await fetch(`${url}/api/library/promo-copy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ itemIds: [item.id], platform: 'qq_group' }),
        })
      ).json();
      assert.equal(qqPromo.ok, true);
      assert.ok(qqPromo.text.includes('https://pan.quark.cn/s/clean276nopwd'));
      assert.equal(qqPromo.text.includes('提取码'), false);
      assert.equal(qqPromo.text.includes('UC'), false);

      // list_library 工具省略空 passcode 并标 noPasscodeRequired: true
      const listTool = srv.runtime.agent._tools.find((t) => t.name === 'list_library');
      const toolOut = await listTool.execute({});
      const toolQLink = toolOut.items[0].links.find((l) => l.provider === 'quark');
      assert.equal('passcode' in toolQLink, false, '空提取码不应输出 passcode 字段诱导模型胡编');
      assert.equal(toolQLink.noPasscodeRequired, true);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('33. 阿里proof_code与空Content-Type + 迅雷OSS V1直传/分片 + 移动现网getOutLink与错误码区分 + 夸克客户端UA + retry-failed增量补跑合并资料库 + Google私有rclone授权 (#282)', async () => {
  const tmp = makeTempDir('heyang-pan-prod282-');
  const dataDir = path.join(tmp, 'data');

  try {
    // 1) 阿里云盘：proof_code 计算、空 Content-Type 分片 PUT、Rapid proof needed 自动降级纯分片、自动绑定 resource_drive_id 建链
    const aliSamplePath = path.join(tmp, 'ali_proof_demo.mp4');
    const aliPayload = Buffer.from('0123456789ABCDEF_HeyangAliyunProofTest_2026');
    fs.writeFileSync(aliSamplePath, aliPayload);

    const expectedRange = computeAliyunProofRange('tok_ali_282', aliPayload.length);
    const expectedProof = encodeAliyunProofCode(aliPayload.subarray(expectedRange.offset, expectedRange.offset + expectedRange.length));
    assert.ok(expectedProof.length > 0);

    const aliCreateBodies = [];
    const aliPutHeaders = [];
    let aliCreateCalls = 0;
    const aliClient = new AliyunPanHttpProvider({
      credential: { access_token: 'tok_ali_282', drive_id: 'backup_drive_old', expires_at_ms: Date.now() + 600000 },
      httpClient: async (u, init = {}) => {
        const s = String(u);
        if (s.includes('user.alipan.com/v2/user/get')) {
          return mockJsonRes({ default_drive_id: 'backup_drive_old', backup_drive_id: 'backup_drive_old', resource_drive_id: 'res_drive_888' });
        }
        if (s.includes('/adrive/v2/file/createWithFolders')) {
          aliCreateCalls += 1;
          const b = JSON.parse(String(init.body || '{}'));
          aliCreateBodies.push(b);
          if (aliCreateCalls === 1) {
            return mockJsonRes({ code: 'InvalidRapidProof', message: 'Rapid proof needed' }, 400);
          }
          return mockJsonRes({ file_id: 'af_282', upload_id: 'au_282', part_info_list: [{ part_number: 1, upload_url: 'https://oss.ali.mock/part1' }] });
        }
        if (s === 'https://oss.ali.mock/part1') {
          aliPutHeaders.push(init.headers || {});
          return { ok: true, status: 200, headers: { etag: '"e1"' }, text: async () => '' };
        }
        if (s.includes('/v2/file/complete')) {
          return mockJsonRes({ file_id: 'af_282', name: 'ali_proof_demo.mp4' });
        }
        if (s.includes('/adrive/v2/share_link/create')) {
          const b = JSON.parse(String(init.body || '{}'));
          assert.equal(b.drive_id, 'res_drive_888', '建链必须自动使用资源库 resource_drive_id');
          return mockJsonRes({ share_id: 'aliSh282', share_url: 'https://www.alipan.com/s/aliSh282', share_pwd: '' });
        }
        return mockJsonRes({});
      },
    });
    const aliUp = await aliClient.uploadLocalFile({ localPath: aliSamplePath, toParentFileId: 'root' });
    assert.equal(aliUp.ok, true);
    assert.equal(aliCreateBodies.length, 2, '首次 Rapid proof needed 应自动降级纯分片重试');
    assert.equal(aliCreateBodies[0].proof_code, expectedProof);
    assert.equal(aliCreateBodies[0].proof_version, 'v1');
    assert.equal(aliCreateBodies[0].drive_id, 'res_drive_888');
    assert.equal('content_hash' in aliCreateBodies[1], false, '降级纯分片请求不得再带 content_hash');
    assert.equal('Content-Type' in aliPutHeaders[0], false, '阿里云盘 OSS 预签名 PUT 绝不能传 Content-Type 防止 403');
    const aliSh = await aliClient.createShareLink({ fileIds: [aliUp.file_id], title: '阿里282' });
    assert.equal(aliSh.ok, true);
    assert.equal(aliSh.share_url, 'https://www.alipan.com/s/aliSh282');

    // 2) 迅雷云盘：Aliyun OSS V1 HMAC-SHA1 签名直传（单 PUT + >10MB Multipart 三步分片）
    const signedDemo = signAliyunOssV1Request({
      method: 'PUT',
      bucket: 'xdrive-bucket',
      key: 'files/demo 282.mp4',
      endpoint: 'up.xdrive.xunlei.com',
      accessKeyId: 'STS.demoAk',
      accessKeySecret: 'demoSecret',
      securityToken: 'demoStsTok',
      contentType: 'video/mp4',
      date: 'Thu, 04 Dec 2026 12:00:00 GMT',
    });
    assert.equal(signedDemo.url, 'https://xdrive-bucket.up.xdrive.xunlei.com/files/demo%20282.mp4');
    assert.ok(signedDemo.headers.Authorization.startsWith('OSS STS.demoAk:'));
    assert.equal(signedDemo.headers['x-oss-security-token'], 'demoStsTok');

    const xlOssCalls = [];
    const xlClient = new XunleiPanHttpProvider({
      credential: { access_token: 'xl_tok_282', expires_at_ms: Date.now() + 600000, captcha_token: 'cap_ok_282', captcha_expires_at_ms: Date.now() + 600000 },
      httpClient: async (u, init = {}) => {
        const s = String(u);
        if (s.includes('/drive/v1/files')) {
          return mockJsonRes({
            file: { id: 'xl_f_282', phase: 'PHASE_TYPE_RUNNING' },
            resumable: {
              params: {
                access_key_id: 'STS.xlKey',
                access_key_secret: 'xlSec',
                security_token: 'xlSts',
                bucket: 'xl-bkt',
                key: 'user/file282.bin',
                endpoint: 'up.xdrive.xunlei.com',
              },
            },
          });
        }
        if (s.startsWith('https://xl-bkt.up.xdrive.xunlei.com/user/file282.bin')) {
          xlOssCalls.push({ method: init.method, url: s, auth: init.headers?.Authorization || '', sts: init.headers?.['x-oss-security-token'] || '' });
          if (s.includes('?uploads')) return { ok: true, status: 200, headers: {}, text: async () => '<InitiateMultipartUploadResult><UploadId>up_mp_282</UploadId></InitiateMultipartUploadResult>' };
          if (s.includes('partNumber=')) return { ok: true, status: 200, headers: { etag: '"etag_part"' }, text: async () => '' };
          return { ok: true, status: 200, headers: { etag: '"etag_single"' }, text: async () => '' };
        }
        return mockJsonRes({});
      },
    });
    const xlSmallUp = await xlClient.uploadLocalFile({ localPath: aliSamplePath, toParentId: '' });
    assert.equal(xlSmallUp.ok, true);
    assert.equal(xlOssCalls.length, 1);
    assert.equal(xlOssCalls[0].method, 'PUT');
    assert.ok(xlOssCalls[0].auth.startsWith('OSS STS.xlKey:'));

    // >10MB 零落盘 Multipart 分片直传（11MB -> Initiate + 2 UploadPart + Complete = 4 次签名请求）
    xlOssCalls.length = 0;
    const xlBigUp = await xlClient.uploadFromStreamSource({
      fileName: 'big_282.mp4',
      size: 11 * 1024 * 1024,
      sha1: 'a'.repeat(40),
      toParentId: '',
      readChunk: async (_offset, len) => Buffer.alloc(Math.min(len, 16)),
    });
    assert.equal(xlBigUp.ok, true);
    assert.equal(xlBigUp.parts_count, 2);
    assert.equal(xlOssCalls.length, 4);
    assert.ok(xlOssCalls[0].url.endsWith('?uploads') && xlOssCalls[0].method === 'POST');
    assert.ok(xlOssCalls[1].url.includes('partNumber=1&uploadId=up_mp_282'));
    assert.ok(xlOssCalls[2].url.includes('partNumber=2&uploadId=up_mp_282'));
    assert.ok(xlOssCalls[3].url.endsWith('?uploadId=up_mp_282') && xlOssCalls[3].method === 'POST');

    // 3) 中国移动云盘：现网 getOutLink 建外链（自动识别 caIDLst/coIDLst）+ 实名/非实名错误码精准区分
    const cyOutlinkPayloads = [];
    let cyMode = 'ok';
    const cyClient = new CaiyunPanHttpProvider({
      credential: { auth_token: 'Basic ZGVtbzpkZW1v', account: '13800138000' },
      httpClient: async (u, init = {}) => {
        const s = String(u);
        if (s.includes('/hcy/file/list')) return mockJsonRes({ code: '0000', success: true, data: { items: [{ fileId: 'cy_dir_282', name: '合集目录', type: 'folder', size: 0 }] } });
        if (s.includes('/orchestration/personalCloud-rebuild/outlink/v1.0/getOutLink')) {
          cyOutlinkPayloads.push(JSON.parse(String(init.body || '{}')));
          if (cyMode === 'realname') {
            return mockJsonRes({ result: { resultCode: '9999', resultDesc: '请先完成实名认证后再分享' } });
          }
          if (cyMode === 'other_err') {
            return mockJsonRes({ result: { resultCode: '8001', resultDesc: '当前文件类型暂不支持生成外链' } });
          }
          return mockJsonRes({
            result: { resultCode: '0', resultDesc: '' },
            getOutLinkRes: {
              getOutLinkResSet: [{ objID: 'cy_dir_282', passwd: 'ab12', linkID: 'lnk282caiyun0', linkUrl: 'https://yun.139.com/shareweb/#/w/i/lnk282caiyun0' }],
            },
          });
        }
        return mockJsonRes({ code: '0000', success: true, data: {} });
      },
    });
    await cyClient.listDir({ parentFileId: '/' }); // 登记 cy_dir_282 为文件夹
    const cyShareOk = await cyClient.createShareLink({ fileIds: ['cy_dir_282'], title: '合集目录' });
    assert.equal(cyShareOk.ok, true);
    assert.equal(cyShareOk.share_url, 'https://yun.139.com/shareweb/#/w/i/lnk282caiyun0');
    assert.equal(cyShareOk.passcode, 'ab12');
    assert.deepEqual(cyOutlinkPayloads[0].getOutLinkReq.caIDLst, ['cy_dir_282']);
    assert.deepEqual(cyOutlinkPayloads[0].getOutLinkReq.coIDLst, []);

    cyMode = 'realname';
    const cyRealErr = await cyClient.createShareLink({ fileIds: ['cy_file_x'], isDir: false });
    assert.equal(cyRealErr.ok, false);
    assert.equal(cyRealErr.code, 'CAIYUN_REAL_NAME_REQUIRED');

    cyMode = 'other_err';
    const cyOtherErr = await cyClient.createShareLink({ fileIds: ['cy_file_x'], isDir: false });
    assert.equal(cyOtherErr.ok, false);
    assert.equal(cyOtherErr.code, 'CAIYUN_SHARE_FAILED');
    assert.ok(cyOtherErr.message.includes('暂不支持'));

    // 4) 夸克下载：验证使用官方桌面客户端 UA 及 download file size limit 友好中文提示
    let quarkDlUa = '';
    const qClientOk = new QuarkPanHttpProvider({
      cookie: '__pus=demo_q_282',
      httpClient: async (_u, init = {}) => {
        quarkDlUa = init.headers?.['User-Agent'] || '';
        return mockJsonRes({ code: 0, data: [{ fid: 'qf1', download_url: 'https://dl.quark.mock/f1', size: 100 }] });
      },
    });
    const qDl = await qClientOk.getDownloadUrl('qf1');
    assert.equal(qDl.ok, true);
    assert.equal(quarkDlUa, QUARK_CLIENT_DOWNLOAD_UA);
    assert.equal(qDl.headers['User-Agent'], QUARK_CLIENT_DOWNLOAD_UA);

    const qClientLimit = new QuarkPanHttpProvider({
      cookie: '__pus=demo_q_282',
      httpClient: async () => mockJsonRes({ code: 41008, message: 'download file size limit[1073741824]' }),
    });
    const qLimitRes = await qClientLimit.getDownloadUrl('qf_huge');
    assert.equal(qLimitRes.ok, false);
    assert.equal(qLimitRes.code, 'QUARK_DOWNLOAD_SIZE_LIMIT');
    assert.ok(qLimitRes.message.includes('超大单文件直链导出有体积限制'));

    // 5) POST /api/tasks/:id/retry-failed（仅补失败盘 + 合并回原资料库条目绝不重复建卡）+ Google 私有 rclone 探测与授权闭环
    const parsedOut = parseRcloneAuthorizeOutput(
      'Notice: If your browser does not open automatically go to the following link: http://127.0.0.1:53682/auth?state=abc\nPaste the following into your remote machine --->\n{"access_token":"at_demo","refresh_token":"rt_demo","expiry":"2026-12-05T00:00:00Z"}\n<---End paste'
    );
    assert.equal(parsedOut.authUrl, 'http://127.0.0.1:53682/auth?state=abc');
    assert.ok(parsedOut.tokenJson.includes('"refresh_token":"rt_demo"'));

    // 准备工坊私有目录 data/bin/rclone(.exe) 模拟占位文件验证优先私有探测
    const privBin = path.join(dataDir, 'bin', process.platform === 'win32' ? 'rclone.exe' : 'rclone');
    fs.mkdirSync(path.dirname(privBin), { recursive: true });
    fs.writeFileSync(privBin, 'mock-bin');

    const uploadCallCounts = { quark: 0, aliyun: 0, caiyun: 0 };
    let failAliyunOnce = true;

    const srv = createPanWorkbenchServer({
      dataDir,
      execFileFn: async (bin, args = []) => {
        if (args[0] === 'version' && String(bin) === privBin) {
          return { stdout: 'rclone v1.69.1\n- os/version: windows\n', stderr: '' };
        }
        if (args.includes('listremotes')) {
          return { stdout: 'heyang_gdrive:\n', stderr: '' };
        }
        if (args.includes('about')) {
          return { stdout: JSON.stringify({ total: 15 * 1024 ** 3, used: 1 * 1024 ** 3, free: 14 * 1024 ** 3 }), stderr: '' };
        }
        throw new Error(`mock execFile not found: ${bin}`);
      },
      spawnFn: (_bin, args = []) => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.killed = false;
        child.kill = () => { child.killed = true; };
        if (args[0] === 'authorize' && args[1] === 'drive') {
          setTimeout(() => {
            child.stderr.emit('data', 'Go to: http://127.0.0.1:53682/auth?state=demo282\n');
            setTimeout(() => {
              child.stdout.emit('data', '--->\n{"access_token":"demo_gd_at","refresh_token":"demo_gd_rt"}\n<---End paste\n');
              child.emit('close', 0);
            }, 30);
          }, 15);
        }
        return child;
      },
      providerFactory: ({ account }) => {
        if (account.provider === 'quark') {
          return {
            async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 }; },
            async ensureDir() { return { ok: true, fid: 'qd_282' }; },
            async uploadLocalFile() {
              uploadCallCounts.quark += 1;
              return { ok: true, verified: true, fid: 'qf_282', file_name: 'ali_proof_demo.mp4', size: aliPayload.length };
            },
            async createShareLink() { return { ok: true, share_url: 'https://pan.quark.cn/s/q282ok', passcode: '' }; },
          };
        }
        if (account.provider === 'aliyun') {
          return {
            async checkAuthAndQuota() { return { ok: true, total_capacity: 105e9, use_capacity: 0, free_capacity: 105e9 }; },
            async ensureDir() { return { ok: true, file_id: 'ad_282' }; },
            async uploadLocalFile() {
              uploadCallCounts.aliyun += 1;
              if (failAliyunOnce) {
                return { ok: false, code: 'UPLOAD_PART_FAILED', message: '模拟阿里首轮失败' };
              }
              return { ok: true, verified: true, file_id: 'af_282_retry', fid: 'af_282_retry', file_name: 'ali_proof_demo.mp4', size: aliPayload.length };
            },
            async createShareLink() { return { ok: true, share_url: 'https://www.alipan.com/s/ali282retry', passcode: '' }; },
          };
        }
        if (account.provider === 'caiyun') {
          return {
            async checkAuthAndQuota() { return { ok: true, total_capacity: 10e9, use_capacity: 1e9, free_capacity: 9e9 }; },
            async ensureDir() { return { ok: true, file_id: 'cd_282' }; },
            async uploadLocalFile() {
              uploadCallCounts.caiyun += 1;
              return { ok: true, verified: true, file_id: 'cf_282', fid: 'cf_282', remote_path: '/HeyangPan_Archive/ali_proof_demo.mp4', file_name: 'ali_proof_demo.mp4', size: aliPayload.length };
            },
            async createShareLink() { return { ok: false, code: 'CAIYUN_SHARE_FAILED', message: '文件格式暂不支持分享' }; },
          };
        }
        return null;
      },
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      // A. Google 私有 rclone 探测 + 非 loopback 403 + 一键授权闭环落盘 data/rclone-heyang.conf 与加密入池
      const envSt = await (await fetch(`${url}/api/pool/google-rclone/status`)).json();
      assert.equal(envSt.ok, true);
      assert.equal(envSt.installed, true);
      assert.equal(envSt.source, 'private');
      assert.equal(envSt.version, 'v1.69.1');

      const deniedNonLocal = await fetch(`${url}/api/pool/google-rclone/authorize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.99' },
        body: '{}',
      });
      assert.equal(deniedNonLocal.status, 403);

      const authStart = await (
        await fetch(`${url}/api/pool/google-rclone/authorize`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountName: '我的谷歌冷备', baseDir: 'HeyangPan_ColdBackup' }),
        })
      ).json();
      assert.equal(authStart.ok, true);
      assert.ok(authStart.sessionId);

      let authFinal = authStart;
      for (let i = 0; i < 30 && authFinal.status !== 'succeeded'; i++) {
        await new Promise((r) => setTimeout(r, 30));
        authFinal = await (await fetch(`${url}/api/pool/google-rclone/status?sessionId=${encodeURIComponent(authStart.sessionId)}`)).json();
      }
      assert.equal(authFinal.status, 'succeeded');
      assert.equal(authFinal.completed, true);
      assert.ok(authFinal.account?.id);
      const confPath = path.join(dataDir, 'rclone-heyang.conf');
      assert.equal(fs.existsSync(confPath), true, '授权完成后必须写入隔离配置 data/rclone-heyang.conf');
      const confContent = fs.readFileSync(confPath, 'utf8');
      assert.ok(confContent.includes('[heyang_gdrive]') && confContent.includes('type = drive') && confContent.includes('demo_gd_rt'));

      // B. 本地多盘上传（夸克成功、移动非实名建链失败、阿里首轮失败）-> 验证非实名诚实提示 + POST /api/tasks/:id/retry-failed 仅补跑阿里并合并回原资料库条目！
      srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克282', credential: '__pus=q282' });
      srv.runtime.pool.createAccount({ provider: 'aliyun', name: '阿里282', credential: { refresh_token: 'rt_a282' } });
      srv.runtime.pool.createAccount({ provider: 'caiyun', name: '移动282', credential: { auth_token: 'Basic Y3kyODI=' } });

      const firstUp = await (
        await fetch(`${url}/api/ingest/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: aliSamplePath, title: '三盘增量补跑样片', targetProviders: ['quark', 'aliyun', 'caiyun'], stableSeconds: 0 }),
        })
      ).json();
      let t1 = null;
      for (let i = 0; i < 60; i++) {
        const cur = (await (await fetch(`${url}/api/tasks/${firstUp.task.id}`)).json()).task;
        if (['completed', 'partial', 'failed'].includes(cur.status)) { t1 = cur; break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(t1.status, 'partial');
      assert.equal(t1.perProvider.quark.ok, true);
      assert.equal(t1.perProvider.aliyun.ok, false);
      assert.equal(t1.perProvider.caiyun.ok, true);
      assert.equal(t1.perProvider.caiyun.savedNoShare, true);
      assert.equal(t1.perProvider.caiyun.needRealName, false);
      assert.ok(t1.perProvider.caiyun.message.includes('建链失败：文件格式暂不支持分享'), '移动非实名建链失败绝不可误报为待实名');
      assert.equal(uploadCallCounts.quark, 1);
      assert.equal(uploadCallCounts.aliyun, 1);
      assert.equal(uploadCallCounts.caiyun, 1);

      const libBefore = (await (await fetch(`${url}/api/library`)).json()).items;
      assert.equal(libBefore.length, 1);
      const origLibId = libBefore[0].id;

      // 发起仅补失败盘 POST /api/tasks/:id/retry-failed（此时修复阿里失败开关）
      failAliyunOnce = false;
      const rfRes = await (
        await fetch(`${url}/api/pan-workbench/tasks/${encodeURIComponent(t1.id)}/retry-failed`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).json();
      assert.equal(rfRes.ok, true);
      assert.deepEqual(rfRes.failedProviders, ['aliyun']);
      assert.equal(rfRes.mergeIntoLibraryItemId, origLibId);

      let t2 = null;
      for (let i = 0; i < 60; i++) {
        const cur = (await (await fetch(`${url}/api/tasks/${rfRes.task.id}`)).json()).task;
        if (['completed', 'partial', 'failed'].includes(cur.status)) { t2 = cur; break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(t2.status, 'completed', '仅补跑阿里成功后合并终态应升级为 completed');
      assert.equal(t2.perProvider.quark.ok, true, '先前成功的夸克回执必须保留');
      assert.equal(t2.perProvider.aliyun.ok, true, '补跑的阿里现已成功');
      assert.equal(t2.perProvider.caiyun.ok, true, '先前成功的移动回执必须保留');
      assert.equal(uploadCallCounts.quark, 1, '绝不可重复上传已经成功的夸克！');
      assert.equal(uploadCallCounts.caiyun, 1, '绝不可重复上传已经成功的移动！');
      assert.equal(uploadCallCounts.aliyun, 2, '仅补跑失败的阿里 1 次');

      // 资料库校验：依然只有 1 张资料卡，且夸克 + 阿里链接已完美聚合在同一条目中！
      const libAfter = (await (await fetch(`${url}/api/library`)).json()).items;
      assert.equal(libAfter.length, 1, '补跑后绝不可创建重复的资料库条目');
      assert.equal(libAfter[0].id, origLibId);
      assert.ok(libAfter[0].links.some((l) => l.provider === 'quark' && l.shareUrl === 'https://pan.quark.cn/s/q282ok'));
      assert.ok(libAfter[0].links.some((l) => l.provider === 'aliyun' && l.shareUrl === 'https://www.alipan.com/s/ali282retry'));

      // 对已经全部成功的 t2 再次调 retry-failed 应返回 400 NO_FAILED_PROVIDERS
      const noFailResp = await fetch(`${url}/api/tasks/${encodeURIComponent(t2.id)}/retry-failed`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      assert.equal(noFailResp.status, 400);
      const noFailJson = await noFailResp.json();
      assert.equal(noFailJson.code, 'NO_FAILED_PROVIDERS');
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('34. 小白2步个人资源站 custom_html：GBK自动识别与编码查询 + 无规则两层详情页提链 + 本机CDP一键加密Cookie与防SSRF/非回环403 (#286)', async () => {
  const tmp = makeTempDir('heyang-pan-html286-');
  const dataDir = path.join(tmp, 'data');

  // 辅助函数：将任意中文 HTML 精确编码为真实 GBK 字节 Buffer（利用本模块原生零依赖编码器，绝不依赖第三方包）
  const toGbkBuffer = (str) => {
    const pct = encodeKeywordForCharset(str, 'gbk');
    const bytes = [];
    for (let i = 0; i < pct.length; i += 1) {
      if (pct[i] === '%' && i + 2 < pct.length) {
        bytes.push(Number.parseInt(pct.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(pct.charCodeAt(i));
      }
    }
    return Buffer.from(bytes);
  };

  // 1) 纯函数验证：GBK 编解码、URL 模板推导、SSRF 防护、站点 Cookie 域过滤
  const gbkKwEnc = encodeKeywordForCharset('课件', 'gbk');
  assert.equal(gbkKwEnc.toUpperCase(), '%BF%CE%BC%FE', '中文「课件」的 GBK URL 编码必须精确为 %BF%CE%BC%FE');
  const gbkRoundTrip = decodeHtmlBuffer(toGbkBuffer('<meta charset="gbk"><title>测试中文</title>'), 'text/html');
  assert.equal(gbkRoundTrip.charset, 'gbk');
  assert.ok(gbkRoundTrip.text.includes('测试中文'), 'GBK 字节必须无乱码还原');

  const infGbk = inferSearchUrlTemplate(`https://site.example.test/search.asp?type=1&keyword=${gbkKwEnc}&sort=new`, '课件');
  assert.equal(infGbk.ok, true);
  assert.equal(infGbk.template, 'https://site.example.test/search.asp?type=1&keyword={keyword}&sort=new');
  assert.equal(infGbk.detectedCharset, 'gbk');

  const infUtf8 = inferSearchUrlTemplate(`https://site.example.test/s?q=${encodeURIComponent('课件')}`, '课件');
  assert.equal(infUtf8.ok, true);
  assert.equal(infUtf8.template, 'https://site.example.test/s?q={keyword}');
  assert.equal(infUtf8.detectedCharset, 'utf-8');

  const infAutoParam = inferSearchUrlTemplate(`https://site.example.test/search.asp?keyword=${gbkKwEnc}`);
  assert.equal(infAutoParam.ok, true);
  assert.equal(infAutoParam.template, 'https://site.example.test/search.asp?keyword={keyword}');
  assert.equal(infAutoParam.detectedCharset, 'gbk');

  const infHome = inferSearchUrlTemplate('https://site.example.test/');
  assert.equal(infHome.ok, false);
  assert.equal(infHome.isHomepageLike, true);

  // SSRF 防护验证：公网源绝不可钻取 127.0.0.1 / 192.168.x 私网地址，也必须过滤登录/分页/静态资源
  const ssrfHtml = `
    <a href="http://127.0.0.1:43120/api/health">内网探测课件</a>
    <a href="http://192.168.1.1/admin">路由器课件</a>
    <a href="https://other.example.org/detail/1.html">外站课件</a>
    <a href="/login.asp">登录</a>
    <a href="/search.asp?page=2">下一页</a>
    <a href="/assets/style.css">课件样式</a>
    <a href="/detail.asp?id=88">Python 自动化全套课件合集</a>
  `;
  const safeDetails = extractCandidateDetailUrls(ssrfHtml, 'https://site.example.test/search.asp?keyword=Python', 'Python', 8);
  assert.equal(safeDetails.length, 1);
  assert.equal(safeDetails[0].url, 'https://site.example.test/detail.asp?id=88');

  const filteredSiteCookies = extractCustomSiteCookies({
    cookies: [
      { name: 'vip_sess', value: 'secret_member_cookie_286', domain: '.site.example.test', httpOnly: true },
      { name: 'other_dom', value: 'should_ignore', domain: '.unrelated.example.org', httpOnly: false },
    ],
    targetHosts: ['www.site.example.test'],
  });
  assert.equal(filteredSiteCookies.cookieCount, 1);
  assert.equal(filteredSiteCookies.cookieHeader, 'vip_sess=secret_member_cookie_286');

  // 2) 启动真实本地 Mock GBK 传统资源站 HTTP Server（首页搜索框 + GBK 列表页 + 需会员 Cookie 的详情页）
  const SECRET_COOKIE_VALUE = 'secret_member_cookie_286_xyz';
  const receivedSearchUrls = [];
  const receivedDetailCookies = [];
  const mockSiteServer = http.createServer((req, res) => {
    const rawUrl = String(req.url || '/');
    const cookieHdr = String(req.headers.cookie || '');

    if (rawUrl === '/' || rawUrl === '/index.asp') {
      const html = `<!doctype html><html><head><meta http-equiv="Content-Type" content="text/html; charset=gb2312"><title>经典学习资料小站 - 首页</title></head><body>
        <h1>经典学习资料小站</h1>
        <form action="/search.asp" method="get" accept-charset="gbk">
          <input type="text" name="keyword" placeholder="输入关键词搜索资源" />
          <input type="hidden" name="cat" value="all" />
          <input type="submit" value="搜索" />
        </form>
      </body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=gbk' });
      res.end(toGbkBuffer(html));
      return;
    }

    if (rawUrl.startsWith('/search.asp')) {
      receivedSearchUrls.push(rawUrl);
      const isGbkQuery = rawUrl.toUpperCase().includes('%BF%CE%BC%FE') || rawUrl.toLowerCase().includes('python');
      const listHtml = isGbkQuery
        ? `<!doctype html><html><head><meta charset="gbk"><title>搜索结果 - 经典学习资料小站</title></head><body>
            <nav><a href="/">首页</a><a href="/login.asp">登录</a><a href="/logout.asp">退出</a></nav>
            <div class="results">
              <ul>
                <li><a href="/detail.asp?id=101">Python 自动化全套课件高清版</a></li>
                <li><a href="/detail.asp?id=102">数据分析进阶实战课件大礼包</a></li>
                <li><a href="/search.asp?keyword=%BF%CE%BC%FE&page=2">下一页</a></li>
                <li><a href="/static/app.js">脚本</a></li>
              </ul>
            </div>
          </body></html>`
        : `<!doctype html><html><head><meta charset="gbk"><title>搜索结果 - 经典学习资料小站</title></head><body><p>未找到匹配结果</p></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=gbk' });
      res.end(toGbkBuffer(listHtml));
      return;
    }

    if (rawUrl.startsWith('/detail.asp?id=101')) {
      receivedDetailCookies.push(cookieHdr);
      const authed = cookieHdr.includes(`vip_sess=${SECRET_COOKIE_VALUE}`);
      const detailHtml = authed
        ? `<!doctype html><html><head><meta charset="gbk"><title>Python 自动化全套课件高清版 - 经典学习资料小站</title></head><body>
            <h1>Python 自动化全套课件高清版</h1>
            <div class="content">
              <p>夸克网盘：<a href="https://pan.quark.cn/s/gbk286quark">点击下载</a> 提取码：qk86</p>
              <p>百度网盘：https://pan.baidu.com/s/1gbk286baidu 密码：bd86</p>
            </div>
          </body></html>`
        : `<!doctype html><html><head><meta charset="gbk"><title>Python 自动化全套课件高清版</title></head><body>
            <h1>Python 自动化全套课件高清版</h1>
            <p>本资源网盘地址仅限会员可见，请先登录查看！</p>
          </body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=gbk' });
      res.end(toGbkBuffer(detailHtml));
      return;
    }

    if (rawUrl.startsWith('/detail.asp?id=102')) {
      receivedDetailCookies.push(cookieHdr);
      const authed = cookieHdr.includes(`vip_sess=${SECRET_COOKIE_VALUE}`);
      const detailHtml = authed
        ? `<!doctype html><html><head><meta charset="gbk"><title>数据分析进阶实战课件大礼包</title></head><body>
            <h1>数据分析进阶实战课件大礼包</h1>
            <p>UC网盘链接：https://drive.uc.cn/s/gbk286uc 提取码: uc86</p>
          </body></html>`
        : `<!doctype html><html><head><meta charset="gbk"><title>数据分析进阶实战课件大礼包</title></head><body><p>请先登录会员后查看下载链接</p></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=gbk' });
      res.end(toGbkBuffer(detailHtml));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  await new Promise((resolve) => mockSiteServer.listen(0, '127.0.0.1', resolve));
  const mockSitePort = mockSiteServer.address().port;
  const mockSiteOrigin = `http://127.0.0.1:${mockSitePort}`;

  let mockBrowserKilled = false;
  const srv = createPanWorkbenchServer({
    dataDir,
    detectBrowserFn: () => ({ available: true, kind: 'edge', name: 'Mock Edge', executablePath: 'mock-edge' }),
    findPortFn: async () => 59286,
    browserSpawnFn: () => {
      const ee = new EventEmitter();
      ee.pid = 42860;
      ee.kill = () => {
        mockBrowserKilled = true;
        ee.emit('exit', 0);
      };
      return ee;
    },
    cdpReaderFn: async ({ siteUrl }) => ({
      ready: true,
      pageUrl: `${mockSiteOrigin}/member/home`,
      cookies: [
        { name: 'vip_sess', value: SECRET_COOKIE_VALUE, domain: '127.0.0.1', httpOnly: true },
        { name: 'uid', value: 'u286', domain: '127.0.0.1', httpOnly: false },
        { name: 'unrelated', value: 'ignore_me', domain: 'other.example.org', httpOnly: false },
      ],
      siteUrl,
    }),
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // 3) 首页自动探测：识别 GBK、自动从 <form> 生成搜索模板、未带 Cookie 给出 needsLoginHint
    const detectHome = await (
      await fetch(`${url}/api/sources/detect-html`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: `${mockSiteOrigin}/`, sampleKeyword: '课件' }),
      })
    ).json();
    assert.equal(detectHome.ok, true);
    assert.equal(detectHome.charset, 'gbk', '必须自动识别 GBK 编码');
    assert.equal(detectHome.title, '经典学习资料小站');
    assert.equal(detectHome.matchedBy, 'html_form');
    assert.equal(detectHome.searchUrlTemplate, `${mockSiteOrigin}/search.asp?cat=all&keyword={keyword}`);
    assert.equal(detectHome.sampleCount, 0, '未带会员 Cookie 时详情页仅返回登录提示');
    assert.equal(detectHome.needsLoginHint, true, '未带 Cookie 应友好提示需要登录可见');

    // 4) 非回环 / 服务器模式调用通用网站 CDP 一键登录必须被 403 LOOPBACK_ONLY 拦截
    const serverModeRuntime = createPanWorkbenchRuntime({
      dataDir: path.join(tmp, 'srv-mode-data'),
      deployMode: 'server',
      accessToken: 'tok-286-guard',
    });
    try {
      const blockedRes = await handlePanWorkbenchRequest(
        new Request('http://127.0.0.1/api/sources/site-login/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-286-guard' },
          body: JSON.stringify({ siteUrl: mockSiteOrigin }),
        }),
        { runtime: serverModeRuntime, isLoopback: false }
      );
      assert.equal(blockedRes.status, 403);
      const blockedJson = await blockedRes.json();
      assert.equal(blockedJson.code, 'LOOPBACK_ONLY');
    } finally {
      serverModeRuntime.close();
    }

    // 5) 通用网站本机 CDP 一键辅助提取 Cookie（全链路零明文泄露 + 自动关窗清临时目录）
    const startLogin = await (
      await fetch(`${url}/api/pan-workbench/sources/site-login/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteUrl: mockSiteOrigin, name: '经典学习资料小站' }),
      })
    ).json();
    assert.equal(startLogin.ok, true);
    assert.ok(startLogin.sessionId);
    assert.equal(startLogin.status, 'waiting_login');

    const pollLogin = await (
      await fetch(`${url}/api/sources/site-login/${encodeURIComponent(startLogin.sessionId)}`)
    ).json();
    assert.equal(pollLogin.ok, true);
    assert.equal(pollLogin.status, 'waiting_login');
    assert.equal(pollLogin.hasCookie, false);

    const extracted = await (
      await fetch(`${url}/api/sources/site-login/${encodeURIComponent(startLogin.sessionId)}/extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json();
    assert.equal(extracted.ok, true, `extract 失败: ${JSON.stringify(extracted)}`);
    assert.equal(extracted.status, 'captured');
    assert.equal(extracted.hasCookie, true);
    assert.equal(extracted.cookieCount, 2);
    assert.equal(extracted.profileCleaned, true);
    assert.equal(mockBrowserKilled, true, '提取完成后必须自动关闭临时浏览器');
    assert.equal(JSON.stringify(extracted).includes(SECRET_COOKIE_VALUE), false, 'extract 接口绝不可回传明文 Cookie');

    // 6) 带上 siteLoginSessionId 再做一次 detect-html（不消费会话），立刻试拉出 3 条真实网盘样本
    const detectAuthed = await (
      await fetch(`${url}/api/sources/detect-html`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: `${mockSiteOrigin}/search.asp?cat=all&keyword=${gbkKwEnc}`,
          sampleKeyword: '课件',
          siteLoginSessionId: startLogin.sessionId,
        }),
      })
    ).json();
    assert.equal(detectAuthed.ok, true);
    assert.equal(detectAuthed.charset, 'gbk');
    assert.equal(detectAuthed.hasCookie, true);
    assert.equal(detectAuthed.sampleCount, 3, '带上本机捕获登录态后必须从详情页提取到夸克+百度+UC 共 3 条样本');
    assert.equal(JSON.stringify(detectAuthed).includes(SECRET_COOKIE_VALUE), false);

    // 7) 创建 custom_html 源并凭 siteLoginSessionId 原子加密落库（验证明文零回传 + SQLite 存密文）
    const createdSrc = await (
      await fetch(`${url}/api/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '经典学习资料小站',
          type: 'custom_html',
          searchUrlTemplate: detectAuthed.searchUrlTemplate,
          siteUrl: mockSiteOrigin,
          sampleKeyword: '课件',
          charset: 'auto', // 故意选 auto，验证运行时自动探测 GBK 编码重查！
          followDetailPages: true,
          siteLoginSessionId: startLogin.sessionId,
        }),
      })
    ).json();
    assert.equal(createdSrc.ok, true);
    assert.equal(createdSrc.source.type, 'custom_html');
    assert.equal(createdSrc.source.hasCookie, true);
    assert.ok(createdSrc.source.cookieHint);
    assert.equal(JSON.stringify(createdSrc).includes(SECRET_COOKIE_VALUE), false, '创建源响应绝不可包含明文 Cookie');
    assert.equal(JSON.stringify(createdSrc).includes('cookieEnc'), false, '创建源响应绝不可暴露密文字段 cookieEnc');

    // 验证 SQLite 原始表记录为 AES-256-GCM 密文而非明文
    const dbRow = srv.runtime.db.db.prepare('SELECT mapping_json, headers_json FROM search_sources WHERE id = ?').get(createdSrc.source.id);
    assert.equal(dbRow.mapping_json.includes(SECRET_COOKIE_VALUE), false, 'SQLite mapping_json 绝不可存明文 Cookie');
    assert.equal(dbRow.headers_json.includes(SECRET_COOKIE_VALUE), false, 'SQLite headers_json 绝不可存明文 Cookie');
    assert.ok(JSON.parse(dbRow.mapping_json).cookieEnc, 'SQLite mapping_json 必须存有加密 cookieEnc');

    // 编辑源但不传 cookie，确保原有本机加密登录态完好保留
    const patchedSrc = await (
      await fetch(`${url}/api/sources/${encodeURIComponent(createdSrc.source.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '经典学习资料小站（VIP）' }),
      })
    ).json();
    assert.equal(patchedSrc.ok, true);
    assert.equal(patchedSrc.source.hasCookie, true, '编辑源留空 Cookie 时必须保留原加密登录态');

    // 8) 真实并发搜盘 POST /api/discover/search：charset=auto 自动探测 GBK -> 用 GBK 编码查中文「课件」-> 钻取 2 个需 Cookie 详情页提全 3 条网盘链与提取码！
    receivedSearchUrls.length = 0;
    receivedDetailCookies.length = 0;
    const searchRes = await (
      await fetch(`${url}/api/discover/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '课件', prioritizeLibrary: false }),
      })
    ).json();
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.items.length, 3, '必须无规则从 GBK 双层详情页完整提取 3 条网盘链接');
    assert.ok(receivedSearchUrls.some((u) => u.toUpperCase().includes('%BF%CE%BC%FE')), 'auto 模式遇到 GBK 站点必须自动切换 GBK 编码重查');
    assert.ok(receivedDetailCookies.every((c) => c.includes(`vip_sess=${SECRET_COOKIE_VALUE}`)), '详情页抓取必须携带本机解密后的 Cookie');

    const quarkHit = searchRes.items.find((it) => it.provider === 'quark');
    const baiduHit = searchRes.items.find((it) => it.provider === 'baidu');
    const ucHit = searchRes.items.find((it) => it.provider === 'uc');
    assert.ok(quarkHit && quarkHit.shareUrl === 'https://pan.quark.cn/s/gbk286quark' && quarkHit.passcode === 'qk86');
    assert.ok(quarkHit.title.includes('Python 自动化全套课件高清版'), 'GBK 详情页中文标题必须无乱码');
    assert.ok(baiduHit && baiduHit.shareUrl === 'https://pan.baidu.com/s/1gbk286baidu' && baiduHit.passcode === 'bd86');
    assert.ok(ucHit && ucHit.shareUrl === 'https://drive.uc.cn/s/gbk286uc' && ucHit.passcode === 'uc86');

    // 9) 实测连通接口 POST /api/sources/:id/test（零传参自动复用 sampleKeyword）
    const testRes = await (
      await fetch(`${url}/api/pan-workbench/sources/${encodeURIComponent(createdSrc.source.id)}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json();
    assert.equal(testRes.ok, true);
    assert.equal(testRes.sampleCount, 3);
    assert.equal(testRes.source.lastStatus, 'ok');
    assert.equal(testRes.source.hasCookie, true);
  } finally {
    await srv.close();
    await new Promise((resolve) => mockSiteServer.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('35. 阿里禁分享后缀saved_no_share + 删源第5道并发锁与迅雷续签落库 + ASP %uXXXX检索 + site-login远程点击输入导航与403/SSRF边界 (#293)', async () => {
  const tmp = makeTempDir('heyang-pan-prod293-');
  const dataDir = path.join(tmp, 'data');

  try {
    // 1) 阿里云盘驱动：识别 with extension 'zip' share not allowed -> ALIYUN_SHARE_EXT_FORBIDDEN
    const aliExtClient = new AliyunPanHttpProvider({
      credential: { access_token: 'tok_ali_293', drive_id: 'res_293', expires_at_ms: Date.now() + 600000 },
      httpClient: async (u) => {
        if (String(u).includes('/adrive/v2/share_link/create')) {
          return mockJsonRes({ code: 'InvalidParameter', message: "file 'bundle.zip' with extension 'zip' share not allowed" }, 400);
        }
        return mockJsonRes({});
      },
    });
    const aliExtShare = await aliExtClient.createShareLink({ fileIds: ['af_zip_1'], title: '打包素材' });
    assert.equal(aliExtShare.ok, false);
    assert.equal(aliExtShare.code, 'ALIYUN_SHARE_EXT_FORBIDDEN');
    assert.ok(aliExtShare.message.includes('文件已安全存入您的阿里云盘'));

    // 2) 迅雷合法续签：附带 Authorization 且将新 captcha_token 持久化回调写库
    let rotatedXunleiCred = null;
    let seenXunleiInitAuth = '';
    const xlRefreshClient = new XunleiPanHttpProvider({
      credential: {
        refresh_token: 'xl_rt_293',
        access_token: 'xl_at_293',
        device_id: 'dev_293',
        user_id: 'uid_293',
        expires_at_ms: Date.now() + 600000,
        captcha_sign: '1.valid_sign_293',
        captcha_timestamp: '1760000000000',
      },
      onCredentialRotated: async (next) => {
        rotatedXunleiCred = next;
      },
      httpClient: async (u, init = {}) => {
        if (String(u).includes('/v1/shield/captcha/init')) {
          seenXunleiInitAuth = String(init.headers?.Authorization || '');
          return mockJsonRes({ captcha_token: 'xl_fresh_cap_293', expires_in: 300 });
        }
        return mockJsonRes({});
      },
    });
    const xlCap = await xlRefreshClient.ensureCaptchaToken({ action: 'POST:/drive/v1/files', force: true });
    assert.equal(xlCap.ok, true);
    assert.equal(xlCap.captcha_token, 'xl_fresh_cap_293');
    assert.equal(seenXunleiInitAuth, 'Bearer xl_at_293', '续签 captcha/init 必须带上 Authorization 鉴权头');
    assert.equal(rotatedXunleiCred?.captcha_token, 'xl_fresh_cap_293', '合法续签后的新 captcha_token 必须通过 onCredentialRotated 持久写库');

    // 3) 循环腾空间第 5 道「并发任务锁」：同目录/父目录/子目录均硬拦截 CONCURRENT_TASK_ACTIVE
    const targetFolder = path.join(tmp, 'series_293');
    const subFolder = path.join(targetFolder, 'ep01');
    fs.mkdirSync(subFolder, { recursive: true });
    const sampleFile = path.join(subFolder, 'ep01.mp4');
    fs.writeFileSync(sampleFile, Buffer.alloc(1024, 0x55));
    const snap = captureLocalTargetSnapshot(targetFolder);

    assert.ok(findConflictingActiveTaskPath(targetFolder, [{ taskId: 't_other', path: targetFolder }]));
    assert.ok(findConflictingActiveTaskPath(targetFolder, [{ taskId: 't_child', path: subFolder }]));
    assert.ok(findConflictingActiveTaskPath(subFolder, [{ taskId: 't_parent', path: targetFolder }]));
    assert.equal(findConflictingActiveTaskPath(targetFolder, [{ taskId: 't_unrelated', path: path.join(tmp, 'other_dir') }]), null);

    const blockedByConcurrency = safeDeleteVerifiedLocalSource({
      targetPath: targetFolder,
      preSnapshot: snap,
      uploadResults: [{ provider: 'quark', ok: true, verified: true, upload: { fid: 'q1', verified: true } }],
      expectedProviders: ['quark'],
      enabled: true,
      activeTaskPaths: [{ taskId: 'tsk_running_other', path: subFolder, status: 'running' }],
    });
    assert.equal(blockedByConcurrency.deleted, false);
    assert.equal(blockedByConcurrency.code, 'CONCURRENT_TASK_ACTIVE');
    assert.equal(blockedByConcurrency.conflictingTaskId, 'tsk_running_other');
    assert.equal(fs.existsSync(sampleFile), true, '存在并发任务占用同一/子目录时绝不可删除本地源');

    // 4) ASP %uXXXX 纯函数编码/解码与模板自动识别
    const aspEncoded = encodeAspUnicodeEscape('小说推文');
    assert.equal(aspEncoded, '%u5C0F%u8BF4%u63A8%u6587');
    assert.equal(decodeAspUnicodeEscape(aspEncoded), '小说推文');
    const infAsp = inferSearchUrlTemplate('https://asp.example.test/search.asp?m=2&keyword=%u5C0F%u8BF4%u63A8%u6587', '小说推文');
    assert.equal(infAsp.ok, true);
    assert.equal(infAsp.template, 'https://asp.example.test/search.asp?m=2&keyword={keyword}');
    assert.equal(infAsp.queryEncoding, 'asp_escape');
    const infAspNoSample = inferSearchUrlTemplate('https://asp.example.test/search.asp?m=2&keyword=%u5C0F%u8BF4%u63A8%u6587');
    assert.equal(infAspNoSample.ok, true);
    assert.equal(infAspNoSample.queryEncoding, 'asp_escape');

    // 5) 启动本地 Mock 传统 ASP 站（仅接受 %u5C0F%u8BF4%u63A8%u6587 查询参数）
    const seenAspUrls = [];
    const aspMockServer = http.createServer((req, res) => {
      const rawUrl = String(req.url || '/');
      seenAspUrls.push(rawUrl);
      if (rawUrl.startsWith('/search.asp') && rawUrl.toUpperCase().includes('%U5C0F%U8BF4%U63A8%U6587')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>ASP精选资料站</title></head><body>
          <h1>小说推文全套剪辑素材包</h1>
          <p>夸克网盘：<a href="https://pan.quark.cn/s/asp293quark">点击下载</a> 提取码：as93</p>
        </body></html>`);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>ASP精选资料站</title></head><body><p>暂无结果</p></body></html>');
    });
    await new Promise((resolve) => aspMockServer.listen(0, '127.0.0.1', resolve));
    const aspOrigin = `http://127.0.0.1:${aspMockServer.address().port}`;

    // 6) 端到端 HTTP 集成：阿里禁分享后缀跨盘/本地上传 saved_no_share + ASP %u 探测与搜索 + site-login 远程点击/弹窗追踪/输入/导航与 403/SSRF 边界
    let popupOpened = false;
    const cdpCommandsLog = [];
    const localZipFile = path.join(tmp, 'pack_293.zip');
    fs.writeFileSync(localZipFile, Buffer.alloc(1024, 0x33));

    const srv = createPanWorkbenchServer({
      dataDir,
      detectBrowserFn: () => ({ available: true, kind: 'edge', name: 'Mock Edge', executablePath: 'mock-edge' }),
      findPortFn: async () => 59293,
      browserSpawnFn: () => {
        const ee = new EventEmitter();
        ee.pid = 42930;
        ee.kill = () => ee.emit('exit', 0);
        return ee;
      },
      cdpTargetsFn: async () => ({
        pageTargets: popupOpened
          ? [
              { id: 'tab_main', type: 'page', url: 'https://member.example.test/login', webSocketDebuggerUrl: 'ws://127.0.0.1/tab_main' },
              { id: 'tab_qq_popup', type: 'page', url: 'https://graph.qq.com/oauth2.0/show', webSocketDebuggerUrl: 'ws://127.0.0.1/tab_qq_popup' },
            ]
          : [
              { id: 'tab_main', type: 'page', url: 'https://member.example.test/login', webSocketDebuggerUrl: 'ws://127.0.0.1/tab_main' },
            ],
        versionInfo: { webSocketDebuggerUrl: 'ws://127.0.0.1/browser' },
      }),
      cdpCommandFn: async (wsUrl, method, params) => {
        cdpCommandsLog.push({ wsUrl, method, params });
        if (method === 'Runtime.evaluate') {
          return { result: { value: { width: 1200, height: 800 } } };
        }
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          popupOpened = true;
        }
        if (method === 'Page.captureScreenshot') {
          return { data: Buffer.from('mockpng').toString('base64') };
        }
        return {};
      },
      providerFactory: ({ account }) => {
        if (account.provider === 'quark') {
          return {
            async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 }; },
            async ensureDir() { return { ok: true, fid: 'q_dir_293' }; },
            async transferShareUrl() { return { ok: true, saved_fids: ['q_src_293'], share_title: '打包素材.zip' }; },
            async listSavedFiles() { return { ok: true, files: [{ fid: 'q_src_293', file_name: 'pack_293.zip', size: 1024 }] }; },
            async getDownloadUrl() { return { ok: true, download_url: 'https://dl.mock.local/pack_293.zip', headers: {} }; },
            async downloadFileToLocal(_fid, localPath) { fs.writeFileSync(localPath, Buffer.alloc(1024, 0x33)); return { ok: true, size: 1024 }; },
            async deleteFiles() { return { ok: true }; },
            async uploadLocalFile() { return { ok: true, verified: true, fid: 'q_up_293', file_name: 'pack_293.zip', size: 1024 }; },
            async createShareLink() { return { ok: true, share_url: 'https://pan.quark.cn/s/q293zipok', passcode: '' }; },
          };
        }
        if (account.provider === 'aliyun') {
          return {
            async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 }; },
            async ensureDir() { return { ok: true, file_id: 'ali_dir_293' }; },
            async uploadLocalFile() { return { ok: true, verified: true, file_id: 'ali_zip_293', remote_path: '/HeyangPan_Archive/pack_293.zip', size: 1024 }; },
            async createShareLink() {
              return {
                ok: false,
                code: 'ALIYUN_SHARE_EXT_FORBIDDEN',
                message: '阿里云盘官方禁止公开分享该类型文件后缀（如 .zip/.rar/.exe），文件已安全存入您的阿里云盘',
              };
            },
          };
        }
        return null;
      },
    });

    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      // A. 本地上传 .zip 到夸克+阿里（开启删源）-> 阿里优雅归类 saved_no_share，任务全绿 completed，不阻断删源，资料库 0 死链！
      srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克293', credential: '__pus=q293' });
      srv.runtime.pool.createAccount({ provider: 'aliyun', name: '阿里293', credential: { refresh_token: 'rt_ali_293' } });

      const upZip = await (
        await fetch(`${url}/api/ingest/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: localZipFile,
            title: '压缩素材包293',
            targetProviders: ['quark', 'aliyun'],
            deleteLocalAfterUpload: true,
            stableSeconds: 0,
          }),
        })
      ).json();
      let doneUp = null;
      for (let i = 0; i < 60; i++) {
        const t = (await (await fetch(`${url}/api/tasks/${upZip.task.id}`)).json()).task;
        if (['completed', 'partial', 'failed'].includes(t.status)) { doneUp = t; break; }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(doneUp.status, 'completed', '阿里禁分享后缀已存盘不应让任务标红失败或 partial');
      assert.equal(doneUp.perProvider.aliyun.ok, true);
      assert.equal(doneUp.perProvider.aliyun.status, 'saved_no_share');
      assert.equal(doneUp.perProvider.aliyun.savedNoShare, true);
      assert.equal(doneUp.perProvider.aliyun.needRealName, false);
      assert.equal(doneUp.perProvider.aliyun.code, 'ALIYUN_SHARE_EXT_FORBIDDEN');
      assert.equal(doneUp.perProvider.aliyun.message, '已存盘（阿里禁分享此后缀）');
      assert.equal(doneUp.localDeleted, true, '阿里禁分享后缀文件已确认存盘，绝不应阻断循环腾空间删源');
      assert.equal(fs.existsSync(localZipFile), false);

      // 轨道 B 跨盘桥接（夸克源 -> 阿里目标遇到禁分享后缀）同样优雅归类 saved_no_share
      const bridgeZip = await (
        await fetch(`${url}/api/discover/relay`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            shareUrl: 'https://pan.quark.cn/s/src293zip',
            title: '跨盘压缩包293',
            targetProviders: ['aliyun'],
            saveToLibrary: true,
          }),
        })
      ).json();
      assert.equal(bridgeZip.ok, true);
      assert.equal(bridgeZip.partial, false, '跨盘阿里禁分享后缀已优雅归类 saved_no_share，不应判为 partial 失败');
      assert.equal(bridgeZip.perProvider.aliyun.status, 'saved_no_share');
      assert.equal(bridgeZip.perProvider.aliyun.code, 'ALIYUN_SHARE_EXT_FORBIDDEN');
      assert.equal(bridgeZip.perProvider.aliyun.message, '已存盘（阿里禁分享此后缀）');
      assert.equal(bridgeZip.libraryItem?.deadLinkCount, 0);
      assert.equal(bridgeZip.libraryItem?.savedNoShareCount, 1);

      // B. ASP %uXXXX 探测 + auto 模式自动兜底搜索
      const detAsp = await (
        await fetch(`${url}/api/sources/detect-html`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: `${aspOrigin}/search.asp?m=2&keyword=%u5C0F%u8BF4%u63A8%u6587`,
            sampleKeyword: '小说推文',
          }),
        })
      ).json();
      assert.equal(detAsp.ok, true);
      assert.equal(detAsp.queryEncoding, 'asp_escape');
      assert.equal(detAsp.searchUrlTemplate, `${aspOrigin}/search.asp?m=2&keyword={keyword}`);
      assert.equal(detAsp.sampleCount, 1);

      // 故意以 queryEncoding='auto' 建 .asp 源，验证自动降级重查 asp_escape 100% 命中！
      const aspSrc = await (
        await fetch(`${url}/api/sources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'ASP经典资料站',
            type: 'custom_html',
            searchUrlTemplate: `${aspOrigin}/search.asp?m=2&keyword={keyword}`,
            queryEncoding: 'auto',
          }),
        })
      ).json();
      assert.equal(aspSrc.ok, true);
      seenAspUrls.length = 0;
      const aspSearch = await (
        await fetch(`${url}/api/discover/search`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '小说推文', sourceIds: [aspSrc.source.id], prioritizeLibrary: false }),
        })
      ).json();
      assert.equal(aspSearch.ok, true);
      assert.equal(aspSearch.items.length, 1);
      assert.equal(aspSearch.items[0].shareUrl, 'https://pan.quark.cn/s/asp293quark');
      assert.equal(aspSearch.items[0].passcode, 'as93');
      assert.ok(seenAspUrls.some((u) => u.toUpperCase().includes('%U5C0F%U8BF4%U63A8%U6587')));

      // C. site-login 远程点击 / 弹窗追踪 / 输入 / 导航与参数/SSRF 校验
      const slStart = await (
        await fetch(`${url}/api/sources/site-login/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ siteUrl: 'https://member.example.test/login', name: '会员站' }),
        })
      ).json();
      assert.equal(slStart.ok, true);
      const sid = slStart.sessionId;

      const slStatus = await (await fetch(`${url}/api/sources/site-login/${encodeURIComponent(sid)}`)).json();
      assert.equal(slStatus.ok, true);
      assert.equal(typeof slStatus.desktopIsolated, 'boolean');
      assert.ok(slStatus.viewport?.width > 0 && slStatus.viewport?.height > 0);

      // 越界点击比例 -> 400
      const badClick = await fetch(`${url}/api/sources/site-login/${encodeURIComponent(sid)}/click`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ xRatio: 1.5, yRatio: 0.5 }),
      });
      assert.equal(badClick.status, 400);

      // 合法比例点击 -> 按 1200x800 换算为 (600, 400)，点击触发 QQ 登录新弹窗后自动切换 currentUrl
      const goodClick = await (
        await fetch(`${url}/api/pan-workbench/sources/site-login/${encodeURIComponent(sid)}/click`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ xRatio: 0.5, yRatio: 0.5 }),
        })
      ).json();
      assert.equal(goodClick.ok, true);
      assert.equal(goodClick.clicked.x, 600);
      assert.equal(goodClick.clicked.y, 400);
      assert.equal(goodClick.switchedToPopup, true, '点击触发新弹窗后必须自动追踪并切至新登录窗');
      assert.equal(goodClick.currentUrl, 'https://graph.qq.com/oauth2.0/show');

      // 远程输入文本：成功执行且响应绝不回传明文
      const secretInput = 'MyPrivateSitePassword_293';
      const typeRes = await (
        await fetch(`${url}/api/sources/site-login/${encodeURIComponent(sid)}/type`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: secretInput, pressEnter: true }),
        })
      ).json();
      assert.equal(typeRes.ok, true);
      assert.equal(typeRes.typedLength, secretInput.length);
      assert.equal(typeRes.pressEnter, true);
      assert.equal(JSON.stringify(typeRes).includes(secretInput), false, 'type 响应绝不可回传明文文本');
      assert.ok(cdpCommandsLog.some((c) => c.method === 'Input.insertText'));

      // 远程导航：公网合法链接放行，私网/内网 SSRF 地址返回 400 SSRF_BLOCKED
      const navSsrf = await fetch(`${url}/api/sources/site-login/${encodeURIComponent(sid)}/navigate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://192.168.1.1/admin' }),
      });
      assert.equal(navSsrf.status, 400);
      assert.equal((await navSsrf.json()).code, 'SSRF_BLOCKED');

      const navOk = await (
        await fetch(`${url}/api/sources/site-login/${encodeURIComponent(sid)}/navigate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://member.example.test/qr-login' }),
        })
      ).json();
      assert.equal(navOk.ok, true);
      assert.equal(navOk.currentUrl, 'https://member.example.test/qr-login');

      // D. 非回环调用 /click、/type、/navigate 全部必须 403 LOOPBACK_ONLY
      for (const action of ['click', 'type', 'navigate']) {
        const res403 = await handlePanWorkbenchRequest(
          new Request(`http://127.0.0.1/api/sources/site-login/${encodeURIComponent(sid)}/${action}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(action === 'click' ? { xRatio: 0.5, yRatio: 0.5 } : action === 'type' ? { text: 'a' } : { url: 'https://member.example.test' }),
          }),
          { runtime: srv.runtime, isLoopback: false }
        );
        assert.equal(res403.status, 403, `非回环访问 /site-login/${action} 必须拦截 403`);
        assert.equal((await res403.json()).code, 'LOOPBACK_ONLY');
      }

      await fetch(`${url}/api/sources/site-login/${encodeURIComponent(sid)}`, { method: 'DELETE' });
    } finally {
      await srv.close();
      await new Promise((resolve) => aspMockServer.close(resolve));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('36. 个人资源站 3 跳多级下载链追踪（搜索页 -> 详情页立即下载 -> 下载确认页安全下载 -> 网盘链+?pwd=xx#/#密码:xx 清洗 + 站方维护显式诊断）', async () => {
  const tmp = makeTempDir('heyang-pan-multihop-');
  let simulateDbError = false;
  const visitedPaths = [];

  const mockSite = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    visitedPaths.push(`${reqUrl.pathname}${reqUrl.search}`);
    const hasCookie = String(req.headers.cookie || '').includes('vip_session=ok_member');

    if (simulateDbError) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('数据库连接出错，请打开conn.asp文件检查连接字串。');
      return;
    }

    if (reqUrl.pathname === '/search.asp') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const itemsHtml = Array.from({ length: 10 }, (_, idx) => {
        const id = 9001 + idx;
        if (idx === 0) {
          return `<div class="result-item">
            <a href="/course/${id}.html">AI自媒体<font color="red">小说推文</font>项目实战课程</a>
            <a href="/down_confirm.asp?id=${id}">点击下载</a>
          </div>`;
        }
        if (idx === 1) {
          return `<div class="result-item">
            <a href="/course/${id}.html"><font color="red">小说推文</font>混剪剪辑实操全集</a>
          </div>`;
        }
        // 模拟传统 ASP 站 float:right 点击下载按钮在前、真实标题在后的列表布局
        return `<div class="result-item">
          <span class="right"><a href="/down_confirm.asp?id=${id}">点击下载</a></span>
          <a href="/course/${id}.html">第${idx + 1}套<font color="red">小说推文</font>爆款实操变现教程</a>
        </div>`;
      }).join('\n');
      res.end(`
        <html><head><title>通用课程资源站 - 搜索结果</title></head><body>
          <div class="sidebar-latest">
            <a href="/course/8801.html">侧边栏无关推荐：爆款手机静物摄影实战课</a>
            <a href="/course/8802.html">侧边栏无关推荐：零基础PS海报模板合集</a>
          </div>
          ${itemsHtml}
        </body></html>
      `);
      return;
    }

    if (reqUrl.pathname.startsWith('/course/') && reqUrl.pathname.endsWith('.html')) {
      const id = reqUrl.pathname.replace('/course/', '').replace('.html', '');
      const idx = Number(id) - 9001;
      const titleMap = {
        9001: 'AI自媒体小说推文项目实战课程',
        9002: '小说推文混剪剪辑实操全集',
      };
      const title = titleMap[id] || `第${idx + 1}套小说推文爆款实操变现教程`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <html><head><title>${title}</title></head><body>
          <h1>${title}</h1>
          <p>完整实操教程目录</p>
          <a class="btn-down" href="/down_confirm.asp?id=${id}">立即下载</a>
        </body></html>
      `);
      return;
    }

    if (reqUrl.pathname === '/down_confirm.asp') {
      const id = reqUrl.searchParams.get('id');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (!hasCookie) {
        res.end(`<html><body><p>注意：一定要先登录好账户，再点击下载，点击登录</p></body></html>`);
        return;
      }
      res.end(`
        <html><head><title>安全下载确认</title></head><body>
          <p>提示：此次下载需要 15 点数（终身会员免费）</p>
          <a href="/down_final.asp?id=${id}">安全下载z</a>
        </body></html>
      `);
      return;
    }

    if (reqUrl.pathname === '/down_final.asp') {
      const id = reqUrl.searchParams.get('id');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (id === '9001') {
        res.end(`
          <html><body>
            <div>下载地址:<a href="https://pan.baidu.com/s/1XojOT9FaQAYwaebXWhVdqA?pwd=h5ad#">点击下面连接下载</a> 提取码: h5ad</div>
          </body></html>
        `);
      } else if (id === '9002') {
        res.end(`
          <html><body>
            <p>百度网盘地址：https://pan.baidu.com/s/1o6z5v6a#密码: coda</p>
          </body></html>
        `);
      } else {
        const suffix = String(id).slice(-2);
        res.end(`
          <html><body>
            <div><a href="https://pan.baidu.com/s/1testCourse${suffix}abc?pwd=ab${suffix}">点击下面连接下载</a> 提取码: ab${suffix}</div>
          </body></html>
        `);
      }
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => mockSite.listen(0, '127.0.0.1', resolve));
  const sitePort = mockSite.address().port;
  const siteBase = `http://127.0.0.1:${sitePort}`;

  const srv = createPanWorkbenchServer({ dataDir: path.join(tmp, 'data') });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // 1. 注册带本机加密 Cookie 的个人资源站源
    const addRes = await (
      await fetch(`${url}/api/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '测试多跳会员站',
          type: 'custom_html',
          searchUrlTemplate: `${siteBase}/search.asp?m=2&keyword={keyword}`,
          siteUrl: siteBase,
          charset: 'utf-8',
          queryEncoding: 'utf-8',
          followDetailPages: true,
          cookie: 'vip_session=ok_member',
        }),
      })
    ).json();
    assert.equal(addRes.ok, true, `添加源失败: ${JSON.stringify(addRes)}`);

    // 2. 实测 3 跳自动追踪（搜索页 -> 详情页立即下载 -> 下载确认页安全下载 -> 最终网盘链与提取码 + 10条完整召回不丢条 + 不被“点击下面连接下载”覆盖真实标题）
    const searchRes = await (
      await fetch(`${url}/api/discover/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '小说推文', checkLinks: false, includePrivate: false }),
      })
    ).json();
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.items.length, 10, `应通过 3 跳下载追踪提取全部 10 条真实网盘链接（含 float:right 按钮在前布局），实际: ${searchRes.items.length}`);

    const item1 = searchRes.items.find((x) => x.shareUrl.includes('1XojOT9FaQAYwaebXWhVdqA'));
    assert.ok(item1, '应提取出第 1 条百度网盘链接');
    assert.equal(item1.shareUrl, 'https://pan.baidu.com/s/1XojOT9FaQAYwaebXWhVdqA?pwd=h5ad', '应自动清洗尾部孤立 #');
    assert.equal(item1.passcode, 'h5ad');
    assert.ok(item1.title.includes('AI自媒体小说推文项目实战课程'), `标题应继承真实资源标题而非“点击下面连接下载”，实际: ${item1.title}`);

    const item2 = searchRes.items.find((x) => x.shareUrl.includes('1o6z5v6a'));
    assert.ok(item2, '应提取出第 2 条带 #密码: coda 的百度网盘链接');
    assert.equal(item2.shareUrl, 'https://pan.baidu.com/s/1o6z5v6a', '应自动剥离 #密码: coda 伪 hash');
    assert.equal(item2.passcode, 'coda', '应从 #密码: coda 准确解析出提取码');
    assert.ok(item2.title.includes('小说推文混剪剪辑实操全集'));

    for (const it of searchRes.items) {
      assert.equal(/点击.*(?:连接|链接|下载)|立即下载|网盘资源/.test(it.title), false, `绝不可出现泛化动作词标题，实际: ${it.title}`);
      assert.ok(it.title.includes('小说推文'), `每条结果都应保留真实资源中文标题，实际: ${it.title}`);
    }

    // 3. 模拟目标站点自身数据库维护报错时，sourceStats 必须显式透出站方异常原因，严禁沉默返回空白
    simulateDbError = true;
    const errRes = await (
      await fetch(`${url}/api/discover/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '小说推文', checkLinks: false, includePrivate: false }),
      })
    ).json();
    assert.equal(errRes.ok, true);
    assert.equal(errRes.items.length, 0);
    const stat = errRes.sourceStats.find((s) => s.sourceName === '测试多跳会员站');
    assert.equal(stat.ok, false, '站方返回数据库连接出错时应标记该源异常');
    assert.ok(stat.error.includes('数据库连接出错'), `应向用户清晰展示站方报错，实际: ${stat.error}`);
  } finally {
    await srv.close();
    await new Promise((resolve) => mockSite.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('37. 官方公共聚合源首次默认预置与开源自主权（用户删除后重启绝不自动复活）', async () => {
  const tmp = makeTempDir('heyang-pan-official-src-');
  const dataDir = path.join(tmp, 'data');
  try {
    const srv1 = createPanWorkbenchServer({ dataDir, seedOfficialSource: true });
    const { url: url1 } = await srv1.listen(0, '127.0.0.1');
    try {
      const list1 = await (await fetch(`${url1}/api/sources`)).json();
      assert.equal(list1.ok, true);
      const official = list1.sources.find((s) => s.id === 'src_heyang_official_hub');
      assert.ok(official, '首次启动应自动预置官方公共合规聚合源');
      assert.equal(official.type, 'pansou_json');
      assert.equal(official.baseUrl, 'https://so.heyangai.com');
      assert.equal(official.enabled, true);

      // 用户主动删除官方默认源
      const delRes = await (await fetch(`${url1}/api/sources/src_heyang_official_hub`, { method: 'DELETE' })).json();
      assert.equal(delRes.ok, true);
    } finally {
      await srv1.close();
    }

    // 模拟二次重启：绝不能偷偷复活用户已删除的默认源
    const srv2 = createPanWorkbenchServer({ dataDir, seedOfficialSource: true });
    const { url: url2 } = await srv2.listen(0, '127.0.0.1');
    try {
      const list2 = await (await fetch(`${url2}/api/sources`)).json();
      assert.equal(list2.sources.some((s) => s.id === 'src_heyang_official_hub'), false, '用户主动删除后重启绝不可复活默认源');
    } finally {
      await srv2.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('38. 05云盘管理已有历史文件一键生成分享链并自动收录进03资料库（支持逐项与合集模式 + 自动跳过系统保护目录）', async () => {
  const tmp = makeTempDir('heyang-pan-share-existing-');
  const shareCalls = [];
  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    startAutoPostTimer: false,
    providerFactory: () => ({
      async checkAuthAndQuota() {
        return { ok: true, status: 'active', quotaTotalBytes: 1024 ** 4, quotaUsedBytes: 1024 ** 3, quotaFreeBytes: 1023 * 1024 ** 3 };
      },
      async createShareLink(params) {
        shareCalls.push(params);
        const fids = params.fids || params.fileIds || [];
        return {
          ok: true,
          share_url: `https://pan.quark.cn/s/existing_${fids.join('_')}`,
          passcode: params.passcode || '',
        };
      },
    }),
  });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    const acc = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克主盘', credential: 'demo_quark_cookie=mock_ok_123' });
    const aid = acc.id;

    // 1. 逐项建链入库（自动跳过系统保护目录）
    const res1 = await (
      await fetch(`${url}/api/files/share-and-index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: aid,
          mode: 'each',
          items: [
            { fid: 'sys_bak', name: '我的备份', isDir: true, systemProtected: true },
            { fid: 'f101', name: '2026前端面试手写题合集', isDir: true, sizeBytes: 51200000 },
            { fid: 'f102', name: 'Excel财务自动化模板.xlsx', isDir: false, sizeBytes: 4096000 },
          ],
          addToLibrary: true,
        }),
      })
    ).json();
    assert.equal(res1.ok, true);
    assert.equal(res1.succeededCount, 2);
    assert.equal(res1.indexedCount, 2);
    assert.equal(res1.skippedProtectedCount, 1);

    // 2. 合集模式把多个文件打包成 1 条分享链并带提取码入库
    const res2 = await (
      await fetch(`${url}/api/files/share-and-index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId: aid,
          mode: 'bundle',
          title: '精品职场大礼包',
          passcode: 'hy88',
          items: [
            { fid: 'b1', name: '模块A.pdf', isDir: false, sizeBytes: 1000 },
            { fid: 'b2', name: '模块B.pdf', isDir: false, sizeBytes: 2000 },
          ],
          addToLibrary: true,
        }),
      })
    ).json();
    assert.equal(res2.ok, true);
    assert.equal(res2.succeededCount, 1);
    assert.equal(res2.results[0].shareUrl, 'https://pan.quark.cn/s/existing_b1_b2');
    assert.equal(res2.results[0].passcode, 'hy88');

    // 验证全部 3 条已自动写入 03 资料库
    const lib = await (await fetch(`${url}/api/library`)).json();
    assert.equal(lib.items.length, 3);
    assert.ok(lib.items.some((x) => x.title === '精品职场大礼包' && x.links[0]?.passcode === 'hy88'));
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('39. DSH 0.2.2-rc.5 兼容（exports["./client"] / webServer.register 路由与 SSE 桥接 / 14 工具 output.render）与五端 MCP 严格 Schema 校验', async () => {
  const httpMod = await import('node:http');
  const { fileURLToPath } = await import('node:url');
  const { createPanWorkbenchRuntime } = await import('../server/http-server.mjs');
  const dshMod = await import('../hosts/dsh/index.js');
  const mcpMod = await import('../hosts/mcp/server.mjs');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  // 1. 校验 package.json exports["./client"] 与关键跨客户端清单存在
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['.'], './index.js');
  assert.equal(pkg.exports['./client'], './hosts/dsh/client.js');
  assert.equal(fs.existsSync(path.join(repoRoot, pkg.exports['./client'])), true, 'exports["./client"] 指向文件必须存在');
  assert.equal(fs.existsSync(path.join(repoRoot, 'plugin.json')), true, 'AGY plugin.json 必须存在');
  assert.equal(fs.existsSync(path.join(repoRoot, 'mcp_config.json')), true, 'AGY mcp_config.json 必须存在');
  assert.equal(fs.existsSync(path.join(repoRoot, 'assets', 'icon.png')), true, '512x512 icon.png 必须存在');
  assert.equal(fs.existsSync(path.join(repoRoot, 'skills', 'heyang-pan-workbench', 'SKILL.md')), true, '标准 skills 目录 SKILL.md 必须存在');

  // 2. 模拟真实 DSH 0.2.2-rc.5 宿主：无 connection.fetch，仅有 webServer.register + 强校验 output.render 的 tools.register
  const tmp = makeTempDir('heyang-pan-dsh-rc5-');
  const isolatedRuntime = createPanWorkbenchRuntime({ dataDir: tmp, webDir: path.join(repoRoot, 'web'), hostMode: 'dsh' });
  const registeredRoutes = [];
  const registeredTools = [];
  const mockCtx = {
    effect(fn) {
      return fn();
    },
    inject(deps, cb) {
      if (deps.includes('webServer')) {
        cb({
          effect: (fn) => fn(),
          webServer: {
            register(routeDef) {
              assert.equal(routeDef.kind, 'prefix');
              assert.equal(routeDef.path, '/api/pan-workbench');
              assert.equal(typeof routeDef.handler, 'function');
              registeredRoutes.push(routeDef);
              return () => {};
            },
          },
        });
      }
      if (deps.includes('connection')) {
        // 真实 DSH 0.2.2-rc.5 的 connection 没有 fetch 成员
        cb({ connection: { rpc: { handle() {} } } });
      }
      if (deps.includes('tools')) {
        cb({
          effect: (fn) => fn(),
          tools: {
            register(def) {
              if (!def.output || !def.output.schema || typeof def.output.render !== 'function') {
                throw new Error(`tool "${def.name}" must declare output { schema, render, presentationMeta? }`);
              }
              const blocks = def.output.render({}, { ok: true, sample: def.name });
              assert.equal(Array.isArray(blocks), true);
              assert.equal(blocks[0]?.type, 'text');
              assert.ok(blocks[0]?.text.includes(def.name));
              registeredTools.push(def);
              return () => {};
            },
          },
        });
      }
    },
  };

  dshMod.apply(mockCtx, { dataDir: tmp, runtime: isolatedRuntime });
  assert.equal(registeredRoutes.length, 1, 'DSH webServer.register 应成功注册 1 条 prefix 路由');
  assert.equal(registeredTools.length, dshMod.DSH_TOOL_NAMES.length, `${dshMod.DSH_TOOL_NAMES.length} 个 DSH Cordis 工具应全部通过 output.render 强校验且 0 跳过`);
  assert.equal(registeredTools.length, 28, 'DSH Cordis 工具总数应同步更新为 28 个（含 auto_monetize_pipeline 及全部补齐工具）');

  // 用真实 Node HTTP Server 承载该 webServer handler，端到端校验 /health, /preferences, /ui/index.html, /events (SSE)
  const testServer = httpMod.createServer((req, res) => {
    if (String(req.url || '').startsWith('/api/pan-workbench')) {
      registeredRoutes[0].handler(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve));
  const port = testServer.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const hRes = await fetch(`${base}/api/pan-workbench/health`);
    assert.equal(hRes.status, 200);
    const hJson = await hRes.json();
    assert.equal(hJson.service, 'heyang-pan-workbench');

    const pRes = await fetch(`${base}/api/pan-workbench/preferences`);
    assert.equal(pRes.status, 200);

    const uiRes = await fetch(`${base}/api/pan-workbench/ui/index.html`);
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.ok(uiHtml.includes('__HEYANG_PAN_API_BASE__'), 'UI HTML 应注入 DSH API 前缀');

    const sseCtrl = new AbortController();
    const sseRes = await fetch(`${base}/api/pan-workbench/events`, { signal: sseCtrl.signal });
    assert.equal(sseRes.status, 200);
    assert.ok(String(sseRes.headers.get('content-type') || '').includes('text/event-stream'));
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    assert.ok(firstChunk.value && firstChunk.value.byteLength > 0, 'SSE 应立即可读首帧心跳/事件');
    sseCtrl.abort();
  } finally {
    await new Promise((resolve) => testServer.close(resolve));
    await isolatedRuntime.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. 递归强校验全部 MCP 工具与 DSH 工具 Schema（严格杜绝 OpenAI/Codex/Gemini 拒收的 array 缺 items）
  const schemaIssues = [];
  const checkSchema = (obj, p) => {
    if (!obj || typeof obj !== 'object') return;
    if (obj.type === 'array' && !obj.items) schemaIssues.push(`${p}: array missing items`);
    if (obj.properties) {
      for (const [k, v] of Object.entries(obj.properties)) checkSchema(v, `${p}.${k}`);
    }
    if (obj.items) checkSchema(obj.items, `${p}[]`);
  };
  const mcpTools = mcpMod.buildMcpTools();
  assert.ok(mcpTools.length >= 35, 'MCP 应暴露至少 35 个工具（含 auto_monetize_pipeline 与全部补齐工具）');
  for (const t of mcpTools) checkSchema(t.inputSchema, `MCP.${t.name}`);
  for (const t of dshMod.buildCordisToolDefs()) checkSchema(t.parameters, `DSH.${t.name}`);
  assert.deepEqual(schemaIssues, [], `全部工具 Schema 不应存在不合规项: ${schemaIssues.join('; ')}`);

  // 4. 验证 Streamable HTTP MCP (POST/GET/DELETE /mcp + Mcp-Session-Id + 批量请求)
  const mcpServer = mcpMod.startMcpHttpServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => (mcpServer.listening ? resolve() : mcpServer.once('listening', resolve)));
  const mcpPort = mcpServer.address().port;
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;
  try {
    const initRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } } }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get('mcp-session-id');
    assert.ok(sid && sid.length > 8, 'Streamable HTTP initialize 应返回 Mcp-Session-Id');
    const initJson = await initRes.json();
    assert.equal(initJson.result.serverInfo.name, 'heyang-pan-workbench');

    // GET /mcp 信息探活不应返回 404
    const getInfo = await fetch(mcpUrl);
    assert.equal(getInfo.status, 200);

    // 批量 JSON-RPC 请求
    const batchRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'prompts/list', params: {} },
      ]),
    });
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();
    assert.equal(Array.isArray(batchJson), true);
    assert.equal(batchJson.length, 2);
    assert.ok(batchJson[0].result.tools.length >= 23);
    assert.deepEqual(batchJson[1].result.prompts, []);

    const delRes = await fetch(mcpUrl, { method: 'DELETE', headers: { 'Mcp-Session-Id': sid } });
    assert.equal(delRes.status, 200);
  } finally {
    await new Promise((resolve) => mcpServer.close(resolve));
  }
});

test('40. 方案A 护号按页快搜（1次请求秒出列表）+ GBK手动翻页全量31条 + 按需单条提取与缓存 + 安全狗WAF急停熔断与SSRF边界', async () => {
  const tmp = makeTempDir('heyang-pan-pagination-');
  const seenListRequests = [];
  const seenDetailRequests = [];
  let simulateSafeDogWaf = false;

  // 构造一个 31 条（第 1 页 20 条 + 第 2 页 11 条）且分页 href 携带未编码中文 word=漫画 的 GBK 模拟资源站
  const gbkKw = encodeKeywordForCharset('漫画', 'gbk'); // %C2%FE%BB%AD
  const encodeGbkBuf = (str) => {
    const pct = encodeKeywordForCharset(str, 'gbk');
    const bytes = [];
    for (let i = 0; i < pct.length; i += 1) {
      if (pct[i] === '%' && i + 2 < pct.length && /^[0-9a-fA-F]{2}$/.test(pct.slice(i + 1, i + 3))) {
        bytes.push(Number.parseInt(pct.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(pct.charCodeAt(i));
      }
    }
    return Buffer.from(bytes);
  };

  const mockSite = http.createServer((req, res) => {
    const rawUrl = String(req.url || '/');
    const u = new URL(rawUrl, 'http://127.0.0.1');

    if (simulateSafeDogWaf) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h2>您的请求过于频繁，已被网站管理员设置拦截!</h2><p>如果您是网站管理员，请登录安全狗 查看详情 或 反馈误报</p><p>Copyright 2013-2020 厦门服云信息科技有限公司</p></body></html>');
      return;
    }

    if (u.pathname === '/search.asp') {
      seenListRequests.push(rawUrl);
      const pageNum = Number(u.searchParams.get('page') || 1);
      if (pageNum === 2 && !rawUrl.toUpperCase().includes(gbkKw.toUpperCase())) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=gbk' });
        res.end(encodeGbkBuf('<html><body><p>暂无结果</p></body></html>'));
        return;
      }
      const startIdx = pageNum === 1 ? 1 : 21;
      const endIdx = pageNum === 1 ? 20 : 31;
      const rows = [];
      for (let i = startIdx; i <= endIdx; i += 1) {
        const id = 7000 + i;
        rows.push(
          `<div class="row"><a href="/item/${id}.html">第${String(i).padStart(2, '0')}套AI漫画分镜实战课程</a><a href="/down.asp?id=${id}">点击下载</a></div>`
        );
      }
      const pager =
        pageNum === 1
          ? `<div class="pager"><span>总数：31</span><span>本次搜索共找到约31条 漫画 结果如下</span><a href="search.asp?word=漫画&amp;m=2&amp;page=1">1</a><a href="search.asp?word=漫画&amp;m=2&amp;page=2">2</a><a href="search.asp?word=漫画&amp;m=2&amp;page=2">下一页</a></div>`
          : `<div class="pager"><span>总数：31</span><a href="search.asp?word=漫画&amp;m=2&amp;page=1">上一页</a><a href="search.asp?word=漫画&amp;m=2&amp;page=2">下一页</a></div>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=gbk' });
      res.end(encodeGbkBuf(`<html><head><meta charset="gbk"><title>多页测试资源站</title></head><body>${pager}${rows.join('')}</body></html>`));
      return;
    }

    if (u.pathname === '/down.asp') {
      seenDetailRequests.push(rawUrl);
      const id = u.searchParams.get('id');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=gbk' });
      res.end(encodeGbkBuf(`<html><body><a href="https://pan.baidu.com/s/1comicPageItem${id}?pwd=mh${String(id).slice(-2)}">点击下面连接下载</a></body></html>`));
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => mockSite.listen(0, '127.0.0.1', resolve));
  const siteBase = `http://127.0.0.1:${mockSite.address().port}`;

  // 1) 纯函数直测：GBK 分页编码保真 + 末页防死循环 + 总条数解析 + 安全狗 WAF 特征识别
  const next1 = extractNextSearchPageUrl(
    '<a href="search.asp?word=漫画&amp;m=2&amp;page=2">下一页</a>',
    `${siteBase}/search.asp?m=2&keyword=%u6F2B%u753B`,
    { pageCharset: 'gbk' }
  );
  assert.equal(next1, `${siteBase}/search.asp?word=${gbkKw}&m=2&page=2`, 'GBK 页面内未编码中文分页 href 必须按 GBK 百分号编码');

  const nextAtLast = extractNextSearchPageUrl(
    '<a href="search.asp?word=漫画&amp;m=2&amp;page=1">上一页</a><a href="search.asp?word=漫画&amp;m=2&amp;page=2">下一页</a>',
    `${siteBase}/search.asp?word=${gbkKw}&m=2&page=2`,
    { pageCharset: 'gbk' }
  );
  assert.equal(nextAtLast, '', '末页“下一页”仍指向当前页或更小页码时必须返回空字符串，严防死循环');
  assert.equal(extractTotalCountHint('<div>总数：101 本次搜索共找到约101条 闲鱼 结果如下</div>'), 101);
  assert.ok(
    detectWafRateLimitError('<h2>您的请求过于频繁，已被网站管理员设置拦截!</h2>请登录安全狗', 200).includes('防火墙频控保护'),
    '必须精准识别安全狗 CC 频控拦截页'
  );
  assert.ok(detectWafRateLimitError('', 429).includes('429'), 'HTTP 429 必须触发频控急停');

  const srv = createPanWorkbenchServer({ dataDir: path.join(tmp, 'data') });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    const addRes = await (
      await fetch(`${url}/api/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '多页GBK会员站',
          type: 'custom_html',
          searchUrlTemplate: `${siteBase}/search.asp?m=2&keyword={keyword}`,
          siteUrl: siteBase,
          charset: 'gbk',
          queryEncoding: 'asp_escape',
          followDetailPages: true,
        }),
      })
    ).json();
    assert.equal(addRes.ok, true);
    const sid = addRes.source.id;

    // 2) 方案A 第 1 步：lazyDetail=true 搜第 1 页 -> 严格仅发 1 次列表页请求，0 次详情页请求，秒出 20 条标题 + 分页信息
    const page1Res = await (
      await fetch(`${url}/api/discover/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '漫画', checkLinks: false, prioritizeLibrary: false, lazyDetail: true, limit: 120 }),
      })
    ).json();
    assert.equal(page1Res.ok, true);
    assert.equal(page1Res.items.length, 20, `第 1 页应完整返回全部 20 条待提取条目，实际: ${page1Res.items.length}`);
    assert.equal(seenListRequests.length, 1, '方案 A 搜索第 1 页必须严格只发 1 次列表页请求');
    assert.equal(seenDetailRequests.length, 0, '方案 A 搜索阶段严禁预钻任何详情页（0 次下载页请求）');
    assert.equal(page1Res.items[0].needsResolve, true);
    assert.ok(page1Res.items[0].title.startsWith('第01套AI漫画'));
    assert.ok(page1Res.items[19].title.startsWith('第20套AI漫画'));
    assert.equal(page1Res.pagination.length, 1);
    assert.equal(page1Res.pagination[0].hasNextPage, true);
    assert.equal(page1Res.pagination[0].totalHint, 31);
    assert.equal(page1Res.pagination[0].currentPage, 1);

    // 3) 方案A 第 2 步：点击「加载第 2 页」-> 仅发 1 次请求拿到第 2 页剩余 11 条（累计 31 条全覆盖），且末页 hasNextPage=false
    const page2Res = await (
      await fetch(`${url}/api/discover/next-page`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceId: sid,
          query: '漫画',
          pageUrl: page1Res.pagination[0].nextPageUrl,
          lazyDetail: true,
        }),
      })
    ).json();
    assert.equal(page2Res.ok, true);
    assert.equal(page2Res.items.length, 11, `第 2 页应精准返回剩余 11 条，实际: ${page2Res.items.length}`);
    assert.equal(seenListRequests.length, 2, '翻完 2 页累计只发 2 次 HTTP 请求');
    assert.equal(seenDetailRequests.length, 0, '翻页后依然 0 次详情页预钻');
    assert.equal(page2Res.pagination.hasNextPage, false, '末页 hasNextPage 必须为 false');
    assert.ok(page2Res.items[0].title.startsWith('第21套AI漫画'));
    assert.ok(page2Res.items[10].title.startsWith('第31套AI漫画'));

    // 4) 方案A 第 3 步：点击某条「提取网盘链」-> 定向 1 条解析拿真实百度链+提取码+真实标题，且第 2 次命中缓存（0 新增网络请求）
    const pick21 = page2Res.items[0];
    const resolve1 = await (
      await fetch(`${url}/api/discover/resolve-detail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceId: sid,
          detailUrl: pick21.detailUrl,
          listPageUrl: pick21.listPageUrl,
          title: pick21.title,
          keyword: '漫画',
        }),
      })
    ).json();
    assert.equal(resolve1.ok, true);
    assert.equal(resolve1.cached, false);
    assert.equal(resolve1.item.provider, 'baidu');
    assert.equal(resolve1.item.passcode, 'mh21');
    assert.ok(resolve1.item.shareUrl.includes('1comicPageItem7021'));
    assert.ok(resolve1.item.title.startsWith('第21套AI漫画'), `必须保持真实标题而非“点击下面连接下载”，实际: ${resolve1.item.title}`);
    assert.equal(seenDetailRequests.length, 1);

    const resolveCached = await (
      await fetch(`${url}/api/discover/resolve-detail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceId: sid,
          detailUrl: pick21.detailUrl,
          title: pick21.title,
        }),
      })
    ).json();
    assert.equal(resolveCached.ok, true);
    assert.equal(resolveCached.cached, true, '重复点击同一条目必须命中本地 30 分钟缓存');
    assert.equal(seenDetailRequests.length, 1, '命中缓存绝不发起额外网络请求');

    // 5) SSRF 边界：跨站 detailUrl 与 pageUrl 必须硬拦截 400 SSRF_BLOCKED
    const ssrfDetail = await fetch(`${url}/api/discover/resolve-detail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: sid, detailUrl: 'http://192.168.1.1/secret' }),
    });
    assert.equal(ssrfDetail.status, 400);
    assert.equal((await ssrfDetail.json()).code, 'SSRF_BLOCKED');

    // 6) 安全狗 WAF 急停熔断器校验：命中拦截页立刻返回 429 WAF_RATE_LIMITED，绝不继续补刀请求
    simulateSafeDogWaf = true;
    const pick22 = page2Res.items[1];
    const wafResolve = await fetch(`${url}/api/discover/resolve-detail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceId: sid, detailUrl: pick22.detailUrl, title: pick22.title }),
    });
    assert.equal(wafResolve.status, 429);
    const wafJson = await wafResolve.json();
    assert.equal(wafJson.code, 'WAF_RATE_LIMITED');
    assert.ok(wafJson.message.includes('急停保护 IP'));

    const wafSearch = await (
      await fetch(`${url}/api/discover/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '漫画', checkLinks: false, prioritizeLibrary: false, lazyDetail: true }),
      })
    ).json();
    assert.equal(wafSearch.ok, true);
    assert.equal(wafSearch.items.length, 0);
    assert.equal(wafSearch.sourceStats[0].ok, false);
    assert.equal(wafSearch.sourceStats[0].code, 'WAF_RATE_LIMITED');
  } finally {
    await srv.close();
    await new Promise((resolve) => mockSite.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('41. 实时雷达扫频 SSE discover.progress 全生命周期（searchId 透传 / init -> source_detail_progress 递增 foundCount -> source_done -> checking -> done）(#301)', async () => {
  const tmp = makeTempDir('heyang-pan-sse301-');
  const dataDir = path.join(tmp, 'data');

  // 本地 Mock 资源站：搜索页返回 4 篇候选详情页，每篇详情页返回独立网盘链接与提取码
  const mockSite = http.createServer((req, res) => {
    const rawUrl = String(req.url || '/');
    const u = new URL(rawUrl, 'http://127.0.0.1');
    if (u.pathname === '/search') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>测试雷达资料站</title></head><body>
        <ul>
          <li><a href="/detail/1.html">小红书虚拟资料全套运营指南1</a></li>
          <li><a href="/detail/2.html">小红书虚拟资料爆款封面模板2</a></li>
          <li><a href="/detail/3.html">小红书虚拟资料选品合集3</a></li>
          <li><a href="/detail/4.html">小红书虚拟资料自动化脚本4</a></li>
        </ul>
      </body></html>`);
      return;
    }
    const dm = /^\/detail\/(\d+)\.html$/.exec(u.pathname);
    if (dm) {
      const idx = dm[1];
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>小红书虚拟资料专题${idx}</title></head><body>
          <h1>小红书虚拟资料专题${idx}</h1>
          <p>夸克网盘：<a href="https://pan.quark.cn/s/radar301item${idx}">点击下载</a> 提取码：r30${idx}</p>
        </body></html>`);
      }, 25);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => mockSite.listen(0, '127.0.0.1', resolve));
  const siteBase = `http://127.0.0.1:${mockSite.address().port}`;

  const srv = createPanWorkbenchServer({
    dataDir,
    httpClient: async (u, init) => {
      const s = String(u);
      if (s.includes('/share/sharepage/token')) {
        return mockJsonRes({ code: 0, data: { stoken: 'st_301_ok', title: '存活资料' } });
      }
      if (s.includes('/share/sharepage/detail')) {
        return mockJsonRes({
          code: 0,
          data: { share: { status: 1, title: '存活资料', size: 2048 }, list: [{ fid: 'f1', file_name: 'a.pdf', size: 2048 }] },
          metadata: { _total: 1 },
        });
      }
      return fetch(u, init);
    },
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // 准备 1 条本地私有收益库命中 + 1 个 custom_html 源
    await fetch(`${url}/api/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '小红书虚拟资料私有合集',
        links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/priv301keep', status: 'alive', alive: true }],
      }),
    });
    const srcRes = await (
      await fetch(`${url}/api/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '雷达测试源',
          type: 'custom_html',
          searchUrlTemplate: `${siteBase}/search?q={keyword}`,
          siteUrl: siteBase,
          followDetailPages: true,
        }),
      })
    ).json();
    assert.equal(srcRes.ok, true);

    // 连接真实 /api/events SSE 长连接收集 discover.progress 帧
    const sseCtrl = new AbortController();
    const sseEvents = [];
    const sseResp = await fetch(`${url}/api/events`, { signal: sseCtrl.signal });
    assert.equal(sseResp.status, 200);
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const pumpPromise = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split('\n\n');
          sseBuf = frames.pop() || '';
          for (const frame of frames) {
            let evtName = '';
            let dataLine = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) evtName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
            }
            if (evtName === 'discover.progress' && dataLine) {
              sseEvents.push(JSON.parse(dataLine));
            }
          }
        }
      } catch {
        // abort 退出忽略
      }
    })();

    // 等待 SSE hello 建立
    await new Promise((r) => setTimeout(r, 60));

    const customSearchId = 'srch_test_301_radar';
    const searchRes = await (
      await fetch(`${url}/api/discover/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: '小红书虚拟资料',
          searchId: customSearchId,
          checkLinks: true,
          prioritizeLibrary: true,
          lazyDetail: false,
        }),
      })
    ).json();

    // 等待尾帧刷出
    await new Promise((r) => setTimeout(r, 80));
    sseCtrl.abort();
    await pumpPromise;

    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.searchId, customSearchId, '响应体必须回传传入的 searchId');
    assert.equal(searchRes.items.length, 5, '私有库 1 条 + 详情页 4 条共 5 条结果');

    const myEvents = sseEvents.filter((e) => e.searchId === customSearchId);
    assert.ok(myEvents.length >= 8, `应通过 SSE 收到完整渐进进度帧（实际 ${myEvents.length} 帧）`);

    const phases = myEvents.map((e) => e.phase);
    assert.equal(phases[0], 'init', '首帧必须是 init');
    assert.ok(phases.includes('source_start'), '必须包含 source_start');
    assert.ok(phases.includes('source_detail_progress'), 'custom_html 钻取详情必须逐条发出 source_detail_progress');
    assert.ok(phases.includes('source_done'), '必须包含 source_done');
    assert.ok(phases.includes('checking'), '开启 checkLinks 时必须发出 checking 测活进度');
    assert.equal(phases[phases.length - 1], 'done', '末帧必须是 done');

    // 验证 percent 单调不降且末帧到达 100%
    for (let i = 1; i < myEvents.length; i += 1) {
      assert.ok(
        myEvents[i].percent >= myEvents[i - 1].percent,
        `percent 必须单调递增: ${myEvents[i - 1].percent} -> ${myEvents[i].percent}`
      );
    }
    const doneEv = myEvents[myEvents.length - 1];
    assert.equal(doneEv.percent, 100);
    assert.equal(doneEv.foundCount, 5);
    assert.equal(doneEv.aliveCount, 5);
    assert.ok(doneEv.elapsedMs >= 0);

    // 验证 source_detail_progress 阶段 detailDone 逐条递增且 foundCount 真实递增
    const detailEvs = myEvents.filter((e) => e.phase === 'source_detail_progress');
    assert.ok(detailEvs.length >= 4, '4 条候选详情页应至少推送 4 次详情进度');
    assert.equal(detailEvs[detailEvs.length - 1].detailDone, 4);
    assert.equal(detailEvs[detailEvs.length - 1].detailTotal, 4);
    assert.ok(detailEvs[detailEvs.length - 1].foundCount >= 4, 'foundCount 必须随解析完成真实递增');
    assert.ok(detailEvs.some((e) => e.lastTitle && e.lastTitle.includes('小红书虚拟资料')));
    assert.equal(detailEvs[0].source?.sourceType, 'custom_html');

    // 验证 checking 阶段 checkedCount / totalToCheck / aliveCount 推进
    const checkEvs = myEvents.filter((e) => e.phase === 'checking');
    assert.ok(checkEvs.length >= 2);
    assert.equal(checkEvs[checkEvs.length - 1].checkedCount, 5);
    assert.equal(checkEvs[checkEvs.length - 1].totalToCheck, 5);
    assert.equal(checkEvs[checkEvs.length - 1].aliveCount, 5);

    // 验证不传 searchId 时后端自动生成 srch_ 前缀并回传
    const autoIdRes = await (
      await fetch(`${url}/api/pan-workbench/discover/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '小红书虚拟资料', checkLinks: false, lazyDetail: true }),
      })
    ).json();
    assert.equal(autoIdRes.ok, true);
    assert.ok(String(autoIdRes.searchId || '').startsWith('srch_'), '未传 searchId 时后端必须自动生成 srch_ 前缀 ID');
  } finally {
    await srv.close();
    await new Promise((resolve) => mockSite.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('42. 跨盘转存3大故障根治：夸克412 Set-Cookie合并+手动302重定向、百度403 UA切PCS兜底、百度异步落盘轮询+深层递归+广告防误杀', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'heyang-pan-t42-'));
  try {
    // A. 夸克 412 根治：合并 /file/download Set-Cookie(__puus) + 手动 302 跨子域保 Cookie/Referer/UA + 首次 412 刷新重下
    let quarkDlReqCount = 0;
    const quarkCdnTrace = [];
    const quarkFileBytes = Buffer.from('QUARK_REAL_COURSE_PAYLOAD_2026_OK', 'utf8');
    const quarkMockHttp = async (rawUrl, opts = {}) => {
      const urlStr = String(rawUrl);
      if (urlStr.includes('/config')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'set-cookie': '__puus=refreshed_puus_v2; Path=/' }),
          async text() {
            return JSON.stringify({ code: 0, data: { share_enable: true } });
          },
        };
      }
      if (urlStr.includes('/file/download')) {
        quarkDlReqCount += 1;
        const puusVal = quarkDlReqCount === 1 ? 'temp_puus_v1' : 'temp_puus_v2';
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'set-cookie': `__puus=${puusVal}; Path=/; HttpOnly` }),
          async text() {
            return JSON.stringify({
              code: 0,
              data: [{ fid: 'qf_412', file_name: '实战课程.mp4', size: quarkFileBytes.length, download_url: `https://dl-pc.quark.cn/dl/v${quarkDlReqCount}/qf_412` }],
            });
          },
        };
      }
      if (urlStr.startsWith('https://dl-pc.quark.cn/dl/v1/')) {
        quarkCdnTrace.push({ url: urlStr, redirect: opts.redirect, headers: opts.headers });
        // 首次直链命中 412，逼迫驱动刷新 Cookie + 切官方客户端 UA 重试
        assert.equal(opts.redirect, 'manual', '直链拉取必须显式使用 redirect: manual 接管重定向');
        assert.ok(String(opts.headers?.Cookie || '').includes('__puus=temp_puus_v1'), '必须合并 /file/download 返回的 Set-Cookie __puus');
        assert.equal(opts.headers?.Referer, 'https://pan.quark.cn/');
        assert.equal(opts.headers?.['User-Agent'], QUARK_CLIENT_DOWNLOAD_UA);
        return { ok: false, status: 412, headers: new Headers(), async text() { return 'Precondition Failed'; } };
      }
      if (urlStr.startsWith('https://dl-pc.quark.cn/dl/v2/')) {
        quarkCdnTrace.push({ url: urlStr, redirect: opts.redirect, headers: opts.headers });
        assert.equal(opts.redirect, 'manual');
        assert.ok(String(opts.headers?.Cookie || '').includes('__puus=temp_puus_v2'));
        assert.equal(opts.headers?.['User-Agent'], QUARK_ALT_CLIENT_DOWNLOAD_UA);
        return {
          ok: false,
          status: 302,
          headers: new Headers({
            location: 'https://cdn-hz01.quark.cn/object/qf_412.bin',
            'set-cookie': 'q_edge=edge_tok_99; Path=/',
          }),
        };
      }
      if (urlStr === 'https://cdn-hz01.quark.cn/object/qf_412.bin') {
        quarkCdnTrace.push({ url: urlStr, redirect: opts.redirect, headers: opts.headers });
        // 关键校验：跨子域 302 跳转后必须继续保留 Cookie（含 __puus + q_edge）、Referer 与 UA！
        assert.ok(String(opts.headers?.Cookie || '').includes('__puus=temp_puus_v2'), '跨子域 302 必须保留 __puus Cookie');
        assert.ok(String(opts.headers?.Cookie || '').includes('q_edge=edge_tok_99'), '跨子域 302 必须合并中间跳 Set-Cookie');
        assert.equal(opts.headers?.Referer, 'https://pan.quark.cn/');
        assert.equal(opts.headers?.['User-Agent'], QUARK_ALT_CLIENT_DOWNLOAD_UA);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(quarkFileBytes.length) }),
          body: quarkFileBytes,
        };
      }
      throw new Error(`Unexpected Quark URL: ${urlStr}`);
    };

    const quarkClient = new QuarkPanHttpProvider({ cookie: '__pus=base_pus_token', httpClient: quarkMockHttp });
    const qOut = path.join(tmp, 'quark-412-healed.mp4');
    const qDlRes = await quarkClient.downloadFileToLocal('qf_412', qOut, null, { retryDelayMs: 0 });
    assert.equal(qDlRes.ok, true, `夸克 412 刷新+手动 302 重定向应成功，实际: ${JSON.stringify(qDlRes)}`);
    assert.equal(fs.readFileSync(qOut, 'utf8'), quarkFileBytes.toString('utf8'));
    assert.equal(quarkDlReqCount, 2, '412 触发后应自动刷新一次 /file/download');
    assert.equal(quarkCdnTrace.length, 3, '应依次经历 v1(412) -> v2(302) -> cdn-hz01(200)');

    // B. 百度 403 根治：filemetas dlink 带 pan.baidu.com UA + 手动 302 到 baidupcs.com + 全 403 兜底 PCS method=download
    const baiduBytes = Buffer.from('BAIDU_PCS_FALLBACK_DOWNLOAD_OK', 'utf8');
    const baiduTrace = [];
    const baiduMockHttp = async (rawUrl, opts = {}) => {
      const urlStr = String(rawUrl);
      if (urlStr.includes('/api/filemetas')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          async text() {
            return JSON.stringify({
              errno: 0,
              info: [
                {
                  fs_id: 900881,
                  path: '/HeyangPan_Bridge_Tmp/j1/引流实战课.mp4',
                  filename: '引流实战课.mp4',
                  size: baiduBytes.length,
                  dlink: 'https://d.pcs.baidu.com/file/dlink_mock_900881',
                },
              ],
            });
          },
        };
      }
      if (urlStr.includes('method=locatedownload')) {
        return { ok: true, status: 200, headers: new Headers(), async text() { return JSON.stringify({ errno: 31066 }); } };
      }
      if (urlStr === 'https://d.pcs.baidu.com/file/dlink_mock_900881') {
        baiduTrace.push({ step: 'dlink', ua: opts.headers?.['User-Agent'], cookie: opts.headers?.Cookie, referer: opts.headers?.Referer });
        // dlink 302 跳转到真实 CDN，验证保留合法 UA 与 Cookie 后 CDN 仍模拟返回 403 以触发 PCS 兜底
        return {
          ok: false,
          status: 302,
          headers: new Headers({ location: 'https://bjbgp01.baidupcs.com/file/real_900881' }),
        };
      }
      if (urlStr === 'https://bjbgp01.baidupcs.com/file/real_900881') {
        baiduTrace.push({ step: 'cdn_302', ua: opts.headers?.['User-Agent'], cookie: opts.headers?.Cookie });
        assert.ok(String(opts.headers?.Cookie || '').includes('BDUSS=bd_demo_403'), '跳转到 baidupcs.com CDN 必须保留 Cookie');
        return { ok: false, status: 403, headers: new Headers(), async text() { return 'Forbidden'; } };
      }
      if (urlStr.includes('/rest/2.0/pcs/file') && urlStr.includes('method=download')) {
        baiduTrace.push({ step: 'pcs_fallback', ua: opts.headers?.['User-Agent'], cookie: opts.headers?.Cookie });
        assert.equal(opts.headers?.['User-Agent'], BAIDU_DLINK_OFFICIAL_UA, 'PCS 兜底必须带官方 pan.baidu.com UA');
        assert.ok(String(opts.headers?.Cookie || '').includes('BDUSS=bd_demo_403'));
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(baiduBytes.length) }),
          body: baiduBytes,
        };
      }
      throw new Error(`Unexpected Baidu URL: ${urlStr}`);
    };

    const baiduClient = new BaiduPanHttpProvider({ cookie: 'BDUSS=bd_demo_403; STOKEN=st_demo', httpClient: baiduMockHttp });
    const bOut = path.join(tmp, 'baidu-403-pcs-healed.mp4');
    const bDlRes = await baiduClient.downloadFileToLocal('900881', bOut, null, { retryDelayMs: 0 });
    assert.equal(bDlRes.ok, true, `百度 dlink 403 自动切 PCS method=download 兜底应成功，实际: ${JSON.stringify(bDlRes)}`);
    assert.equal(fs.readFileSync(bOut, 'utf8'), baiduBytes.toString('utf8'));
    assert.equal(baiduTrace[0].step, 'dlink');
    assert.equal(baiduTrace[0].ua, BAIDU_DLINK_OFFICIAL_UA, 'filemetas dlink 首跳必须带 pan.baidu.com UA');
    assert.equal(baiduTrace[0].referer, 'https://pan.baidu.com/disk/main');
    assert.ok(baiduTrace.some((t) => t.step === 'cdn_302'), '必须手动跟进 dlink 302 跳转至 baidupcs.com');
    assert.ok(baiduTrace.some((t) => t.step === 'pcs_fallback'), 'dlink 403 后必须自动切换 PCS method=download 兜底');

    // C. 百度异步落盘轮询重试 + 深层子目录递归 + saved_fids 错配自动放宽 + 广告过滤防误杀
    assert.equal(isCloudAdFileName('虚拟资源赛道全域变现实战课_引流与私域成交.mp4'), false, '含“引流”的正经 .mp4 教程绝不能误杀为广告');
    assert.equal(isCloudAdFileName('私域引流运营全套手册.pdf'), false, '含“引流”的正经 .pdf 教程绝不能误杀为广告');
    assert.equal(isCloudAdFileName('加微扫码进群领更多福利.png'), true, '纯引流二维码图片仍应正常识别为广告');
    assert.equal(isCloudAdFileName('点击打开最新地址.url'), true, '高危 .url 快捷方式仍应拦截');

    let rootListCalls = 0;
    const baiduAsyncMockHttp = async (rawUrl) => {
      const u = new URL(String(rawUrl));
      if (u.pathname === '/api/list') {
        const dir = u.searchParams.get('dir');
        if (dir === '/HeyangPan_Bridge_Tmp/job_async') {
          rootListCalls += 1;
          // 前 2 次模拟百度 /share/transfer?async=1 尚未落盘返回空数组，第 3 次返回外层目录（且 fs_id 与源分享不同）
          const list =
            rootListCalls < 3
              ? []
              : [
                  {
                    fs_id: 777001,
                    path: '/HeyangPan_Bridge_Tmp/job_async/虚拟资源赛道全域变现实战课',
                    server_filename: '虚拟资源赛道全域变现实战课',
                    isdir: 1,
                    size: 0,
                  },
                ];
          return { ok: true, status: 200, headers: new Headers(), async text() { return JSON.stringify({ errno: 0, list }); } };
        }
        if (dir === '/HeyangPan_Bridge_Tmp/job_async/虚拟资源赛道全域变现实战课') {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            async text() {
              return JSON.stringify({
                errno: 0,
                list: [
                  {
                    fs_id: 777002,
                    path: '/HeyangPan_Bridge_Tmp/job_async/虚拟资源赛道全域变现实战课/第1阶段_全域引流',
                    server_filename: '第1阶段_全域引流',
                    isdir: 1,
                    size: 0,
                  },
                  {
                    fs_id: 777003,
                    path: '/HeyangPan_Bridge_Tmp/job_async/虚拟资源赛道全域变现实战课/防失联备用链接.txt',
                    server_filename: '防失联备用链接.txt',
                    isdir: 0,
                    size: 120,
                  },
                ],
              });
            },
          };
        }
        if (dir === '/HeyangPan_Bridge_Tmp/job_async/虚拟资源赛道全域变现实战课/第1阶段_全域引流') {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            async text() {
              return JSON.stringify({
                errno: 0,
                list: [
                  {
                    fs_id: 777004,
                    path: '/HeyangPan_Bridge_Tmp/job_async/虚拟资源赛道全域变现实战课/第1阶段_全域引流/01_私域引流与成交闭环.mp4',
                    server_filename: '01_私域引流与成交闭环.mp4',
                    isdir: 0,
                    size: 4096,
                  },
                  {
                    fs_id: 777005,
                    path: '/HeyangPan_Bridge_Tmp/job_async/虚拟资源赛道全域变现实战课/第1阶段_全域引流/引流SOP实操手册.pdf',
                    server_filename: '引流SOP实操手册.pdf',
                    isdir: 0,
                    size: 2048,
                  },
                ],
              });
            },
          };
        }
        if (dir === '/HeyangPan_Bridge_Tmp/job_only_txt') {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            async text() {
              return JSON.stringify({
                errno: 0,
                list: [
                  { fs_id: 888001, path: '/HeyangPan_Bridge_Tmp/job_only_txt/资源获取说明.txt', server_filename: '资源获取说明.txt', isdir: 0, size: 512 },
                  { fs_id: 888002, path: '/HeyangPan_Bridge_Tmp/job_only_txt/木马.exe', server_filename: '木马.exe', isdir: 0, size: 1024 },
                ],
              });
            },
          };
        }
      }
      return { ok: true, status: 200, headers: new Headers(), async text() { return JSON.stringify({ errno: 0, list: [] }); } };
    };

    const baiduAsyncClient = new BaiduPanHttpProvider({ cookie: 'BDUSS=bd_async_ok; STOKEN=st', httpClient: baiduAsyncMockHttp });
    // 故意传入不匹配的源分享 savedFids（模拟旧版错配场景），验证自动放宽 + 异步短轮询 3 次 + 深层子目录递归
    const listedAsync = await baiduAsyncClient.listSavedFiles({
      dir: '/HeyangPan_Bridge_Tmp/job_async',
      savedFids: ['999999999'],
      cleanAds: true,
      retryDelaysMs: [0, 0, 0],
    });
    assert.equal(listedAsync.ok, true);
    assert.equal(listedAsync.pollAttempts, 3, '异步落盘前 2 次为空应短轮询到第 3 次成功');
    assert.equal(listedAsync.files.length, 2, '应递归扫出深层子目录中的 2 个真实课程文件并过滤掉顶层防失联 txt');
    assert.ok(listedAsync.files.some((f) => f.relPath.endsWith('01_私域引流与成交闭环.mp4')));
    assert.ok(listedAsync.files.some((f) => f.relPath.endsWith('引流SOP实操手册.pdf')));
    assert.equal(listedAsync.totalBytes, 6144);

    // 验证当全目录仅有被广告规则命中的非高危文件时自动放宽防误杀兜底，同时依然剔除高危 .exe
    const relaxedRes = await baiduAsyncClient.listSavedFiles({
      dir: '/HeyangPan_Bridge_Tmp/job_only_txt',
      cleanAds: true,
      retryDelaysMs: [0],
    });
    assert.equal(relaxedRes.ok, true);
    assert.equal(relaxedRes.adFilterRelaxed, true);
    assert.equal(relaxedRes.files.length, 1);
    assert.equal(relaxedRes.files[0].file_name, '资源获取说明.txt');

    // D. 验证 CrossDiskBridgeEngine 零落盘 Pass 1 遭遇 412 时自动刷新直链+合并 Set-Cookie，并 0 B 落盘直传成功！
    let zeroDisk412Stage = 0;
    const zdBytes = Buffer.from('ZERO_DISK_412_RECOVERED_CONTENT', 'utf8');
    const zdHttp = async (rawUrl, opts = {}) => {
      const u = String(rawUrl);
      if (u === 'https://dl-pc.quark.cn/zd/v1') {
        zeroDisk412Stage += 1;
        return { ok: false, status: 412, headers: new Headers(), async text() { return '412'; } };
      }
      if (u === 'https://dl-pc.quark.cn/zd/v2') {
        assert.equal(opts.redirect, 'manual');
        assert.ok(String(opts.headers?.Cookie || '').includes('__puus=zd_fresh_2'));
        return {
          ok: false,
          status: 302,
          headers: new Headers({ location: 'https://cdn-sz.quark.cn/zd/v2-real' }),
        };
      }
      if (u === 'https://cdn-sz.quark.cn/zd/v2-real') {
        assert.ok(String(opts.headers?.Cookie || '').includes('__puus=zd_fresh_2'));
        return { ok: true, status: 200, headers: new Headers({ 'content-length': String(zdBytes.length) }), body: zdBytes };
      }
      throw new Error(`Unexpected ZD URL: ${u}`);
    };
    const fakeSrcClient = {
      httpClient: zdHttp,
      async ensureDir({ dirName }) { return { ok: true, fid: `dir_${dirName}` }; },
      async transferShareUrl() { return { ok: true, saved_fids: ['qf_zd_1'], share_title: '零落盘412测试课' }; },
      async listSavedFiles() { return { ok: true, files: [{ fid: 'qf_zd_1', file_name: '课程.mp4', relPath: '课程.mp4', size: zdBytes.length }], totalBytes: zdBytes.length }; },
      async getDownloadUrl(_fid, opts = {}) {
        const isRetry = Number(opts.retryAttempt || 0) > 0;
        return {
          ok: true,
          download_url: isRetry ? 'https://dl-pc.quark.cn/zd/v2' : 'https://dl-pc.quark.cn/zd/v1',
          headers: { Cookie: isRetry ? '__puus=zd_fresh_2' : '__puus=zd_old_1', Referer: 'https://pan.quark.cn/', 'User-Agent': QUARK_CLIENT_DOWNLOAD_UA },
        };
      },
      async deleteFiles() { return { ok: true }; },
      async listDir() { return { ok: true, files: [] }; },
    };
    const fakeTargetClient = {
      async ensureDir({ dir }) { return { ok: true, dir: dir || '/HeyangPan_Bridge', path: dir || '/HeyangPan_Bridge', fs_id: 100 }; },
      async uploadFromStreamSource({ fileName, size, readChunk }) {
        const buf = await readChunk(0, size);
        assert.equal(buf.toString('utf8'), zdBytes.toString('utf8'));
        return { ok: true, fs_id: 2001, fid: '2001', file_name: fileName, size, transferMode: 'zero_disk_stream', localDiskPeakBytes: 0 };
      },
      async createShareLink() { return { ok: true, share_url: 'https://pan.baidu.com/s/1zd412ok', passcode: 'z412' }; },
    };
    const fakePool = {
      selectNextAccount(p) { return { id: `acc_${p}`, provider: p }; },
      _createClientForRow(r) { return r.provider === 'quark' ? fakeSrcClient : fakeTargetClient; },
    };
    const bridge = new CrossDiskBridgeEngine({ pool: fakePool, dataDir: tmp });
    const zdRes = await bridge.bridgeShareToTargets({
      shareUrl: 'https://pan.quark.cn/s/demo412zd',
      sourceProvider: 'quark',
      targetProviders: ['baidu'],
      title: '零落盘412测试课',
      bridgeCacheMode: 'zero_disk',
    });
    assert.equal(zdRes.ok, true, `零落盘 Pass 1 遭遇 412 自动刷新重试后应跨盘成功，实际: ${JSON.stringify(zdRes)}`);
    assert.equal(zeroDisk412Stage, 1);
    assert.equal(zdRes.localDiskPeakBytes, 0, '零落盘通道恢复后仍应保持 0 B 落盘');
    assert.equal(zdRes.links[0].shareUrl, 'https://pan.baidu.com/s/1zd412ok');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
  }
});

test('43. 个人资源站(custom_html)块内日期/体积防串台提取 + 详情页合并 + Pan-Relay体积补全 + 免登录测活回填', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'heyang-pan-t43-'));
  try {
    // 1) 纯函数解析断言（覆盖多种日期与体积格式，排除 4K/5G 误报）
    assert.equal(extractDateFromText('发布于 2025-07-02 热度99'), '2025-07-02');
    assert.equal(extractDateFromText('更新时间：2025/7/2'), '2025-07-02');
    assert.equal(extractDateFromText('2025年7月2日 上传'), '2025-07-02');
    assert.equal(parseSizeTextToBytes('366 MB').sizeText, '366 MB');
    assert.equal(parseSizeTextToBytes('1.46 GB').sizeText, '1.46 GB');
    assert.equal(parseSizeTextToBytes('794 MB(56)').sizeText, '794 MB');
    assert.equal(parseSizeTextToBytes('520KB').sizeText, '520 KB');
    assert.equal(extractSizeFromText('Python全套实战课 1.2G 完整版').sizeText, '1.2 GB');
    assert.equal(extractSizeFromText('AI绘本提示词合集 350M').sizeText, '350 MB');
    assert.equal(extractSizeFromText('4K超清壁纸 5G网络加速指南').sizeBytes, 0, '4K 分辨率与 5G 网络绝不能误判为资料体积');

    // 2) custom_html 搜索页多行表格：严守单条 <tr> 块级边界，绝不跨条串台！
    const listHtml = `
      <html><body>
      <table>
        <tr>
          <td><a href="/soft/1001.html">全套AI效率工作流实战课</a></td>
          <td>366 MB</td>
          <td>2025-07-02</td>
          <td><a href="/down.asp?id=1001">点击下载</a></td>
        </tr>
        <tr>
          <td><a href="/soft/1002.html">全套AI视频剪辑素材库</a></td>
          <td>1.46 GB</td>
          <td>2025/07/05</td>
          <td><a href="/down.asp?id=1002">点击下载</a></td>
        </tr>
        <tr>
          <td><a href="/soft/1003.html">全套AI商业海报PSD模板</a></td>
          <td>794 MB(56)</td>
          <td>2025年7月9日</td>
          <td><a href="/down.asp?id=1003">点击下载</a></td>
        </tr>
        <tr>
          <td><a href="/soft/1004.html">全套AI无标注纯标题资料</a></td>
          <td>--</td>
          <td>--</td>
          <td><a href="/down.asp?id=1004">点击下载</a></td>
        </tr>
      </table>
      </body></html>
    `;
    const cands = extractCandidateDetailUrls(listHtml, 'http://127.0.0.1:8888/search?kw=AI', 'AI', 10);
    assert.equal(cands.length, 4);
    const byTitle = new Map(cands.map((c) => [c.title, c]));
    assert.equal(byTitle.get('全套AI效率工作流实战课')?.publishedAt, '2025-07-02');
    assert.equal(byTitle.get('全套AI效率工作流实战课')?.sizeText, '366 MB');
    assert.ok(byTitle.get('全套AI效率工作流实战课')?.sizeBytes > 360 * 1024 * 1024);

    assert.equal(byTitle.get('全套AI视频剪辑素材库')?.publishedAt, '2025-07-05');
    assert.equal(byTitle.get('全套AI视频剪辑素材库')?.sizeText, '1.46 GB');

    assert.equal(byTitle.get('全套AI商业海报PSD模板')?.publishedAt, '2025-07-09');
    assert.equal(byTitle.get('全套AI商业海报PSD模板')?.sizeText, '794 MB');

    assert.equal(byTitle.get('全套AI无标注纯标题资料')?.publishedAt, undefined, '无日期条目绝不能向相邻行串台借取日期');
    assert.equal(byTitle.get('全套AI无标注纯标题资料')?.sizeText, undefined, '无体积条目绝不能向相邻行串台借取体积');

    // 3) 详情页正文补充合并：搜索页已有则优先，缺失项用详情页正文补全
    const detailHtml = `
      <html><body>
        <h1>全套AI无标注纯标题资料</h1>
        <div>文件大小：520KB | 发布时间：2025-08-18</div>
        <a href="https://pan.quark.cn/s/demo43detail">夸克网盘下载</a> 提取码：ab12
      </body></html>
    `;
    const hitsFromEmptyFallback = parseCustomHtmlSearchResults(detailHtml, {
      pageUrl: 'http://127.0.0.1:8888/soft/1004.html',
      keyword: 'AI',
      fallbackTitle: '全套AI无标注纯标题资料',
    });
    assert.equal(hitsFromEmptyFallback.length, 1);
    assert.equal(hitsFromEmptyFallback[0].sizeText, '520 KB');
    assert.equal(hitsFromEmptyFallback[0].publishedAt, '2025-08-18');
    assert.equal(hitsFromEmptyFallback[0].updatedAt, '2025-08-18');

    const hitsWithSearchMeta = parseCustomHtmlSearchResults(detailHtml, {
      pageUrl: 'http://127.0.0.1:8888/soft/1001.html',
      keyword: 'AI',
      fallbackTitle: '全套AI效率工作流实战课',
      fallbackMeta: { sizeText: '366 MB', sizeBytes: 366 * 1024 * 1024, publishedAt: '2025-07-02' },
    });
    assert.equal(hitsWithSearchMeta[0].sizeText, '366 MB', '搜索页已有体积应优先于详情页正文');
    assert.equal(hitsWithSearchMeta[0].publishedAt, '2025-07-02', '搜索页已有日期应优先于详情页正文');

    // 4) Pan-Relay 元组解析与免登录测活自动回填 sizeBytes / fileCount / updatedAt
    let db = null;
    try {
      db = new PanDatabase({ dataDir: tmp });
      const gw = new SearchGateway({
        db,
        httpClient: async (rawUrl) => {
          const u = String(rawUrl);
          if (u.includes('/api/v1/search')) {
            return {
              ok: true,
              status: 200,
              headers: new Headers({ 'content-type': 'application/json' }),
              async text() {
                return JSON.stringify({
                  items: [
                    ['ch1', '2025 AI提示词工程合集 2.5G', 'https://pan.quark.cn/s/demo43pr1', 'quark', '', '精选整理', '', '', '', ''],
                    ['ch2', '无体积标注的百度资料包', 'https://pan.baidu.com/s/1demo43bd1', 'baidu', '', '纯净无广', '', '', '', ''],
                  ],
                });
              },
            };
          }
          if (u.includes('share/sharepage/token')) {
            return {
              ok: true,
              status: 200,
              headers: new Headers(),
              async text() {
                return JSON.stringify({ code: 0, data: { stoken: 'st_43', title: '2025 AI提示词工程合集' } });
              },
            };
          }
          if (u.includes('share/sharepage/detail')) {
            return {
              ok: true,
              status: 200,
              headers: new Headers(),
              async text() {
                return JSON.stringify({
                  code: 0,
                  data: {
                    share: { status: 1, title: '2025 AI提示词工程合集', size: 1024 * 1024 * 100, file_num: 12, updated_at: 1751414400000 },
                    list: [{ fid: 'f1', file_name: 'a.pdf', size: 1024 * 1024 * 100 }],
                  },
                  metadata: { _total: 12 },
                });
              },
            };
          }
          if (u.includes('pan.baidu.com/share/list')) {
            return {
              ok: true,
              status: 200,
              headers: new Headers(),
              async text() {
                return JSON.stringify({
                  errno: 0,
                  title: '无体积标注的百度资料包',
                  ctime: 1751500800,
                  list: [
                    { fs_id: 11, server_filename: '课程01.mp4', size: 524288000, server_mtime: 1751500800 },
                    { fs_id: 12, server_filename: '课件.pdf', size: 104857600, server_mtime: 1751500800 },
                  ],
                });
              },
            };
          }
          return { ok: false, status: 404, headers: new Headers(), async text() { return ''; } };
        },
      });
      const src = gw.createSource({ name: 'T43聚合源', type: 'pan_relay', baseUrl: 'http://127.0.0.1:9999' });
      assert.ok(src?.id, 'createSource 应返回新创建的聚合源记录');

      const searchRes = await gw.search({ query: 'AI', checkLinks: true, prioritizeLibrary: false });
      assert.equal(searchRes.ok, true);
      assert.equal(searchRes.items.length, 2);
      const qHit = searchRes.items.find((i) => i.provider === 'quark');
      const bHit = searchRes.items.find((i) => i.provider === 'baidu');

      // 夸克条目：标题已有 2.5G 保留，缺失的 fileCount 和 updatedAt 由测活自动回填！
      assert.equal(qHit.sizeText, '2.5 GB');
      assert.equal(qHit.fileCount, 12);
      assert.equal(qHit.updatedAt, '2025-07-02');
      assert.equal(qHit.publishedAt, '2025-07-02');

      // 百度条目：原本无体积无日期，经免登录 /share/list 测活后自动回填 600.00 MB、fileCount=2、2025-07-03！
      assert.equal(bHit.alive, true);
      assert.equal(bHit.sizeBytes, 629145600);
      assert.equal(bHit.sizeText, '600.00 MB');
      assert.equal(bHit.fileCount, 2);
      assert.equal(bHit.updatedAt, '2025-07-03');
      assert.equal(bHit.publishedAt, '2025-07-03');
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // Windows SQLite WAL 延迟句柄不干扰断言结果
    }
  }
});

test('44. 迅雷实时签名续签与精准错误分级 + 扫码完整写入会话捕获 + 补传切换新号 + 已存在完整文件秒跳过 + 跨盘单次拉取并发扇出提速', async () => {
  const tmp = makeTempDir('heyang-pan-t44-');
  try {
    // 1) 迅雷 algorithms 动态实时计算 captcha_sign + 长任务中途 captcha_invalid/401 自动续签重试 + 非 captcha error_code=3 不再误报 CAPTCHA_REQUIRED + 探活反假绿灯
    const customAlgs = ['heyang_salt_1', 'heyang_salt_2'];
    const fixedTs = '1765000000123';
    const expectedSign = computeXunleiCaptchaSign({
      clientId: 'Xqp0kJBXWhwaTpB6',
      clientVersion: '1.93.43',
      packageName: 'pan.xunlei.com',
      deviceId: 'dev_t44_001',
      timestamp: fixedTs,
      algorithms: customAlgs,
    });
    assert.ok(expectedSign.startsWith('1.') && expectedSign.length === 34);

    const seenInitBodies = [];
    const rotatedPayloads = [];
    let postFilesAttempt = 0;
    let authRefreshCalls = 0;
    const xlDyn = new XunleiPanHttpProvider({
      credential: {
        refresh_token: 'xl_rt_t44_1',
        access_token: 'xl_at_t44_old',
        device_id: 'dev_t44_001',
        user_id: 'uid_t44',
        client_version: '1.93.43',
        package_name: 'pan.xunlei.com',
        expires_at_ms: Date.now() + 3600 * 1000,
        captcha_token: 'xl_cap_stale_1',
        captcha_expires_at_ms: Date.now() + 20 * 1000, // <60s 触发提前主动无感续签
        captcha_sign: '1.old_expired_sign_should_not_reuse',
        captcha_timestamp: '1700000000000',
        algorithms: customAlgs,
      },
      onCredentialRotated: async (next) => {
        rotatedPayloads.push(next);
      },
      httpClient: async (rawUrl, opts = {}) => {
        const u = String(rawUrl);
        if (u.includes('/v1/auth/token')) {
          authRefreshCalls += 1;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            async text() {
              return JSON.stringify({ access_token: 'xl_at_t44_fresh', refresh_token: 'xl_rt_t44_2', expires_in: 7200 });
            },
          };
        }
        if (u.includes('/v1/shield/captcha/init')) {
          const body = JSON.parse(String(opts.body || '{}'));
          seenInitBodies.push(body);
          // 验证实时动态时间戳与 algorithms 签名匹配（绝不复用 1700000000000 旧时间戳！）
          assert.notEqual(body.meta?.timestamp, '1700000000000', '拥有 algorithms 时必须用实时新时间戳重算 captcha_sign');
          const recomputed = computeXunleiCaptchaSign({
            clientId: body.client_id,
            clientVersion: body.meta?.client_version,
            packageName: body.meta?.package_name,
            deviceId: body.device_id,
            timestamp: body.meta?.timestamp,
            algorithms: customAlgs,
          });
          assert.equal(body.meta?.captcha_sign, recomputed, 'captcha_sign 必须严格匹配实时链式 MD5 签名');
          const seq = seenInitBodies.length;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            async text() {
              return JSON.stringify({ captcha_token: `xl_cap_fresh_${seq}`, expires_in: 300 });
            },
          };
        }
        if (u.includes('/drive/v1/files') && opts.method === 'POST') {
          const body = JSON.parse(String(opts.body || '{}'));
          if (body.name === 'bad/name.mp4') {
            // 模拟真实迅雷 gRPC INVALID_ARGUMENT (error_code=3)，绝不可误判为 CAPTCHA_REQUIRED！
            return {
              ok: false,
              status: 400,
              headers: new Headers({ 'content-type': 'application/json' }),
              async text() {
                return JSON.stringify({ error: 'file_name_with_illegal_chars', error_code: 3, error_description: '名称不能包含非法字符' });
              },
            };
          }
          postFilesAttempt += 1;
          if (postFilesAttempt === 1) {
            // 首次模拟长任务中途命中 captcha_invalid (error_code=9)，验证强刷清空旧 captcha_token 并自动重试成功
            return {
              ok: false,
              status: 400,
              headers: new Headers({ 'content-type': 'application/json' }),
              async text() {
                return JSON.stringify({ error: 'captcha_invalid', error_code: 9, error_description: '验证码无效' });
              },
            };
          }
          assert.equal(opts.headers?.['X-Captcha-Token'], 'xl_cap_fresh_2', '重试时必须携带强刷后的最新写入 captcha_token');
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            async text() {
              return JSON.stringify({
                upload_type: 'UPLOAD_TYPE_UNKNOWN',
                rapid_upload: true,
                file: { id: 'xl_fid_recovered_1', phase: 'PHASE_TYPE_COMPLETE' },
              });
            },
          };
        }
        return { ok: true, status: 200, headers: new Headers(), async text() { return '{}'; } };
      },
    });

    const upRecovered = await xlDyn.uploadFromStreamSource({
      fileName: '长任务续签测试.mp4',
      size: 1024,
      sha1: 'a'.repeat(40),
      toParentId: 'dir_1',
      readChunk: async () => Buffer.alloc(1024, 1),
    });
    assert.equal(upRecovered.ok, true, `长任务中途 captcha_invalid 自动续签后应成功，实际: ${JSON.stringify(upRecovered)}`);
    assert.equal(upRecovered.fid, 'xl_fid_recovered_1');
    assert.equal(postFilesAttempt, 2, '应在刷新 captcha_token 后自动重试当前文件');
    assert.equal(seenInitBodies[1].captcha_token, '', 'force=true 强刷时严禁回传已失效的旧 captcha_token');
    assert.ok(rotatedPayloads.some((p) => p.captcha_token === 'xl_cap_fresh_2' && Array.isArray(p.algorithms)));

    // 验证非 captcha 的 error_code=3 不再被误报为 CAPTCHA_REQUIRED
    const badNameRes = await xlDyn.uploadFromStreamSource({
      fileName: 'bad/name.mp4',
      size: 100,
      sha1: 'b'.repeat(40),
      toParentId: 'dir_1',
      readChunk: async () => Buffer.alloc(100, 2),
    });
    assert.equal(badNameRes.ok, false);
    assert.equal(badNameRes.code, 'XUNLEI_API_ERROR', 'error_code=3 非风控参数错绝不可误报为 CAPTCHA_REQUIRED');
    assert.ok(badNameRes.message.includes('名称不能包含非法字符'));

    // 验证 checkAuthAndQuota 反假绿灯：/about 成功但写入 POST:/drive/v1/files 触发风控 url 时，必须如实提示 writeCapable=false + writeWarning
    const xlWriteWarnClient = new XunleiPanHttpProvider({
      credential: {
        access_token: 'xl_at_warn',
        expires_at_ms: Date.now() + 3600 * 1000,
        device_id: 'dev_warn',
        captcha_sign: '1.warn_sign',
        captcha_timestamp: '1765000000000',
      },
      httpClient: async (rawUrl, opts = {}) => {
        const u = String(rawUrl);
        if (u.includes('/v1/shield/captcha/init')) {
          const b = JSON.parse(String(opts.body || '{}'));
          if (b.action === 'POST:/drive/v1/files') {
            return { ok: true, status: 200, headers: new Headers(), async text() { return JSON.stringify({ url: 'https://verify.xunlei.com/challenge' }); } };
          }
          return { ok: true, status: 200, headers: new Headers(), async text() { return JSON.stringify({ captcha_token: 'xl_get_only_tok', expires_in: 300 }); } };
        }
        if (u.includes('/drive/v1/about')) {
          return { ok: true, status: 200, headers: new Headers(), async text() { return JSON.stringify({ quota: { limit: 10000, usage: 2000 } }); } };
        }
        return { ok: true, status: 200, headers: new Headers(), async text() { return '{}'; } };
      },
    });
    const probeWarn = await xlWriteWarnClient.checkAuthAndQuota();
    assert.equal(probeWarn.ok, true);
    assert.equal(probeWarn.writeCapable, false, '写入令牌触发风控时探活绝不能给全绿无警告假绿灯');
    assert.ok(probeWarn.writeWarning.includes('重新扫码'), `应返回明确写入受限提示，实际: ${probeWarn.writeWarning}`);

    // 2) browser-login extractProviderCredential 迅雷完整写入凭据提取（真实 300s 过期时间 + algorithms + hasWriteSession）
    const nowBefore = Date.now();
    const xlExt = extractProviderCredential({
      provider: 'xunlei',
      storage: {
        localStorage: {
          credentials_Xqp0kJBXWhwaTpB6: JSON.stringify({ refresh_token: 'xl_rt_scan_ok_99', access_token: 'xl_at_scan_ok_99', sub: 'u_scan_99' }),
          deviceid: 'dev_scan_ls_99',
        },
        sessionStorage: {},
      },
      capturedHeaders: {
        'x-captcha-token': 'xl_cap_from_init_resp_99',
        'x-xl-captcha-expires-at-ms': String(nowBefore + 300 * 1000),
        'x-xl-captcha-sign': '1.abcdef0123456789abcdef0123456789',
        'x-xl-captcha-timestamp': String(nowBefore),
        'x-xl-client-version': '1.93.43',
        'x-xl-package-name': 'pan.xunlei.com',
        'x-xl-captcha-algorithms': JSON.stringify(['s1', 's2']),
      },
    });
    assert.equal(xlExt.detected, true);
    assert.equal(xlExt.hasWriteSession, true);
    assert.equal(xlExt.credential.captcha_token, 'xl_cap_from_init_resp_99');
    assert.deepEqual(xlExt.credential.algorithms, ['s1', 's2']);
    assert.ok(xlExt.credential.captcha_expires_at_ms <= nowBefore + 310 * 1000, 'captcha_expires_at_ms 必须按真实 300s 记录而非 25 分钟');

    // 3) 补传旧任务删除旧迅雷账号并重扫码添加新号 -> queue + bridge 自动切换最新在线账号 + 已存在同名同大小完整文件秒跳过
    const usedTargetAccounts = [];
    const uploadedToXunleiNames = [];
    const srcDownloadCallsForSkip = [];
    const fileContents = {
      'f_done_1': Buffer.from('ALREADY_COMPLETE_FILE_ONE_CONTENT_123456'),
      'f_done_2': Buffer.from('ALREADY_COMPLETE_FILE_TWO_CONTENT_ABCDEF'),
      'f_miss_3': Buffer.from('REMAINING_MISSING_FILE_THREE_PAYLOAD_999'),
    };

    const srv = createPanWorkbenchServer({
      dataDir: path.join(tmp, 'srv-data'),
      startAutoPostTimer: false,
      providerFactory: ({ account }) => {
        if (account.provider === 'baidu') {
          return {
            httpClient: async (rawUrl) => {
              const u = String(rawUrl);
              const key = u.split('/').pop();
              srcDownloadCallsForSkip.push(key);
              const buf = fileContents[key];
              return { ok: true, status: 200, headers: new Headers({ 'content-length': String(buf.length) }), body: buf };
            },
            async ensureDir({ dir }) { return { ok: true, dir: dir || '/HeyangPan_Bridge_Tmp', path: dir || '/HeyangPan_Bridge_Tmp' }; },
            async transferShareUrl() { return { ok: true, saved_paths: ['/HeyangPan_Bridge_Tmp/j/a'], share_title: '补传断点跳过测试课' }; },
            async listSavedFiles() {
              return {
                ok: true,
                files: [
                  { fid: 'f_done_1', fs_id: 1, file_name: '01_已传完整.mp4', relPath: '01_已传完整.mp4', size: fileContents.f_done_1.length },
                  { fid: 'f_done_2', fs_id: 2, file_name: '02_已传完整.mp4', relPath: '02_已传完整.mp4', size: fileContents.f_done_2.length },
                  { fid: 'f_miss_3', fs_id: 3, file_name: '03_待补传.mp4', relPath: '03_待补传.mp4', size: fileContents.f_miss_3.length },
                ],
                totalBytes: fileContents.f_done_1.length + fileContents.f_done_2.length + fileContents.f_miss_3.length,
              };
            },
            async getDownloadUrl(f) {
              const fid = typeof f === 'object' ? f.fid : f;
              return { ok: true, download_url: `https://cdn.baidu.test/${fid}`, headers: {} };
            },
            async deleteFiles() { return { ok: true }; },
            async listDir() { return { ok: true, files: [] }; },
          };
        }
        if (account.provider === 'xunlei') {
          return {
            async ensureDir({ dirName }) { return { ok: true, id: `xl_dir_${dirName}`, fid: `xl_dir_${dirName}` }; },
            async listDir() {
              // 模拟迅雷目标目录里前 2 个文件已完整上传，第 3 个文件未完成（PHASE_TYPE_RUNNING）不应被误跳过
              return {
                ok: true,
                files: [
                  { id: 'xl_old_1', fid: 'xl_old_1', file_name: '01_已传完整.mp4', dir: false, size: fileContents.f_done_1.length, phase: 'PHASE_TYPE_COMPLETE' },
                  { id: 'xl_old_2', fid: 'xl_old_2', file_name: '02_已传完整.mp4', dir: false, size: fileContents.f_done_2.length, phase: 'PHASE_TYPE_COMPLETE' },
                  { id: 'xl_part_3', fid: 'xl_part_3', file_name: '03_待补传.mp4', dir: false, size: fileContents.f_miss_3.length, phase: 'PHASE_TYPE_RUNNING' },
                ],
              };
            },
            async uploadFromStreamSource({ fileName, size, readChunk }) {
              usedTargetAccounts.push(account.id);
              uploadedToXunleiNames.push(fileName);
              const data = await readChunk(0, size);
              assert.equal(data.toString('utf8'), fileContents.f_miss_3.toString('utf8'));
              return { ok: true, id: 'xl_new_3', fid: 'xl_new_3', file_name: fileName, size, transferMode: 'zero_disk_stream', localDiskPeakBytes: 0 };
            },
            async createShareLink() {
              return { ok: true, share_url: 'https://pan.xunlei.com/s/xl_retry_resumed_ok', passcode: 'xl44' };
            },
          };
        }
        return null;
      },
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度源号', credential: 'BDUSS=bd_t44; STOKEN=st_t44', quotaTotalBytes: 1e12, quotaFreeBytes: 9e11 });
      const oldXlAcc = srv.runtime.pool.createAccount({ provider: 'xunlei', name: '旧迅雷号', credential: { refresh_token: 'old_xl_rt' }, xunleiKeywordDir: '测试右豹', quotaTotalBytes: 1e11, quotaFreeBytes: 9e10 });

      // 构造一条指向已删 oldXlAcc 的历史失败任务，随后删除旧迅雷号并添加新扫码迅雷号
      const origFailedTask = srv.runtime.tasks.createTask({
        type: 'batch_relay',
        title: '历史失败跨盘任务',
        autoStart: false,
        payload: {
          targetProviders: ['baidu', 'xunlei'],
          targetAccountIds: { xunlei: oldXlAcc.id },
          items: [
            {
              title: '补传断点跳过测试课',
              shareUrl: 'https://pan.baidu.com/s/1demo_t44_src',
              provider: 'baidu',
              targetAccountIds: { xunlei: oldXlAcc.id },
            },
          ],
        },
      });
      srv.runtime.tasks.updateTaskProgress(origFailedTask.id, {
        status: 'partial',
        progress: 100,
        result: {
          perProvider: {
            baidu: { ok: true, status: 'succeeded', shareUrl: 'https://pan.baidu.com/s/1bd_ok' },
            xunlei: { ok: false, status: 'failed', code: 'CAPTCHA_REQUIRED', message: '旧会话失效' },
          },
        },
      });

      // 删除旧迅雷号，重新扫码添加新号
      srv.runtime.pool.deleteAccount(oldXlAcc.id);
      const newXlAcc = srv.runtime.pool.createAccount({ provider: 'xunlei', name: '新扫码迅雷号', credential: { refresh_token: 'new_xl_rt' }, xunleiKeywordDir: '测试右豹', quotaTotalBytes: 1e11, quotaFreeBytes: 9e10 });

      // 调用 POST /api/tasks/:id/retry-failed 触发增量补跑
      const retryResp = await (
        await fetch(`${url}/api/tasks/${origFailedTask.id}/retry-failed`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json();
      assert.equal(retryResp.ok, true);
      assert.equal(retryResp.task?.payload?.targetAccountIds?.xunlei, undefined, 'queue.mjs 必须在创建补跑任务时自动清除已删旧迅雷 accountId');

      let doneRetry = null;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 25));
        const t = (await (await fetch(`${url}/api/tasks/${retryResp.task.id}`)).json()).task;
        if (['completed', 'partial', 'failed', 'cancelled'].includes(t.status)) {
          doneRetry = t;
          break;
        }
      }
      assert.equal(doneRetry?.status, 'completed', `补跑切换新扫码迅雷号后应直接完成，实际: ${JSON.stringify(doneRetry)}`);
      assert.deepEqual(usedTargetAccounts, [newXlAcc.id], '必须自动切换到新扫码在线迅雷账号');
      assert.deepEqual(uploadedToXunleiNames, ['03_待补传.mp4'], '已完整上传的 2 个文件必须秒跳过，仅补传第 3 个缺失文件');
      assert.deepEqual(srcDownloadCallsForSkip, ['f_miss_3'], '被跳过的前 2 个文件必须 0 次从源盘拉取');
    } finally {
      await srv.close();
    }

    // 4) 任务 B 工业级提速验证：4 目标盘（1 秒传 + 3 并发直传）× 4 文件 -> 每文件仅从源盘拉取 1 次 + 多盘真实并发扇出 + 0 B 落盘 + 0 残留
    const fanoutFiles = [
      { fid: 'mf1', name: 'lesson_01.mp4', buf: Buffer.alloc(256 * 1024, 0x11) },
      { fid: 'mf2', name: 'lesson_02.mp4', buf: Buffer.alloc(256 * 1024, 0x22) },
      { fid: 'mf3', name: 'lesson_03.mp4', buf: Buffer.alloc(256 * 1024, 0x33) },
      { fid: 'mf4', name: 'lesson_04.mp4', buf: Buffer.alloc(256 * 1024, 0x44) },
    ];
    const sourcePullCountByFile = new Map();
    let currentConcurrentUploads = 0;
    let maxConcurrentUploads = 0;
    const receivedHashesByTarget = new Map();

    const fanSrcClient = {
      httpClient: async (rawUrl) => {
        const fid = String(rawUrl).split('/').pop();
        sourcePullCountByFile.set(fid, (sourcePullCountByFile.get(fid) || 0) + 1);
        const item = fanoutFiles.find((x) => x.fid === fid);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(item.buf.length) }),
          body: item.buf,
        };
      },
      async ensureDir({ dir }) { return { ok: true, dir: dir || '/HeyangPan_Bridge_Tmp', path: dir || '/HeyangPan_Bridge_Tmp' }; },
      async transferShareUrl() { return { ok: true, saved_paths: ['/HeyangPan_Bridge_Tmp/fan'], share_title: '并发扇出极速课' }; },
      async listSavedFiles() {
        return {
          ok: true,
          files: fanoutFiles.map((x, idx) => ({ fid: x.fid, fs_id: idx + 1, file_name: x.name, relPath: x.name, size: x.buf.length })),
          totalBytes: fanoutFiles.reduce((s, x) => s + x.buf.length, 0),
        };
      },
      async getDownloadUrl(f) {
        const fid = typeof f === 'object' ? f.fid : f;
        return { ok: true, download_url: `https://cdn.src.test/${fid}`, headers: {} };
      },
      async deleteFiles() { return { ok: true }; },
      async listDir() { return { ok: true, files: [] }; },
    };

    const makeFanTarget = (provider, { rapid = false } = {}) => ({
      async ensureDir({ dirName }) { return { ok: true, fid: `${provider}_dir_${dirName}`, id: `${provider}_dir_${dirName}`, file_id: `${provider}_dir_${dirName}` }; },
      async listDir() { return { ok: true, files: [] }; },
      async uploadFromStreamSource({ fileName, size, sha1, readChunk }) {
        if (rapid) {
          const rec = receivedHashesByTarget.get(provider) || new Map();
          rec.set(fileName, sha1);
          receivedHashesByTarget.set(provider, rec);
          return { ok: true, fid: `${provider}_rapid_${fileName}`, rapid_upload: true, transferMode: 'zero_disk_instant', localDiskPeakBytes: 0 };
        }
        currentConcurrentUploads += 1;
        maxConcurrentUploads = Math.max(maxConcurrentUploads, currentConcurrentUploads);
        try {
          await new Promise((r) => setTimeout(r, 45));
          const data = await readChunk(0, size);
          const gotHash = crypto.createHash('sha1').update(data).digest('hex');
          const rec = receivedHashesByTarget.get(provider) || new Map();
          rec.set(fileName, gotHash);
          receivedHashesByTarget.set(provider, rec);
          return { ok: true, fid: `${provider}_up_${fileName}`, id: `${provider}_up_${fileName}`, file_id: `${provider}_up_${fileName}`, transferMode: 'zero_disk_stream', localDiskPeakBytes: 0 };
        } finally {
          currentConcurrentUploads -= 1;
        }
      },
      async createShareLink() {
        return { ok: true, share_url: `https://pan.${provider}.test/s/fan_ok`, passcode: 'fast' };
      },
    });

    const fanTargetsMap = {
      quark: makeFanTarget('quark', { rapid: true }),
      uc: makeFanTarget('uc', { rapid: false }),
      xunlei: makeFanTarget('xunlei', { rapid: false }),
      aliyun: makeFanTarget('aliyun', { rapid: false }),
    };
    const fanPool = {
      selectNextAccount(p) { return { id: `acc_fan_${p}`, provider: p }; },
      _createClientForRow(r) { return r.provider === 'baidu' ? fanSrcClient : fanTargetsMap[r.provider]; },
    };

    const fanBridge = new CrossDiskBridgeEngine({ pool: fanPool, dataDir: path.join(tmp, 'fan-data') });
    const t0 = Date.now();
    const fanRes = await fanBridge.bridgeShareToTargets({
      shareUrl: 'https://pan.baidu.com/s/1fanout_fast',
      sourceProvider: 'baidu',
      targetProviders: ['quark', 'uc', 'xunlei', 'aliyun'],
      title: '并发扇出极速课',
      bridgeCacheMode: 'zero_disk',
    });
    const fanElapsedMs = Date.now() - t0;

    assert.equal(fanRes.ok, true, `多目标盘单次拉取并发扇出应全部成功，实际: ${JSON.stringify(fanRes)}`);
    assert.equal(fanRes.partial, false);
    assert.equal(fanRes.links.length, 4);
    assert.equal(fanRes.localDiskPeakBytes, 0, '单次拉取内存扇出落盘峰值必须严格为 0 B');
    assert.equal(fs.existsSync(fanRes.cleanup.localDir), false, '结束后本地临时目录必须 0 残留');

    // 核心验证 1：每个源文件只从源盘拉取 1 次（4 文件共 4 次，而非 4×5=20 次！）
    for (const item of fanoutFiles) {
      assert.equal(sourcePullCountByFile.get(item.fid), 1, `文件 ${item.name} 必须仅从源盘拉取 1 次`);
      const expectedSha1 = crypto.createHash('sha1').update(item.buf).digest('hex');
      for (const tp of ['quark', 'uc', 'xunlei', 'aliyun']) {
        assert.equal(receivedHashesByTarget.get(tp)?.get(item.name), expectedSha1, `目标盘 ${tp} 收到的 ${item.name} 字节必须 100% 无损`);
      }
    }
    // 核心验证 2：多目标盘 + 2 路小文件并发扇出真实并发度 >= 3，耗时远低于串行基线 (4*3*45ms=540ms)
    assert.ok(maxConcurrentUploads >= 3, `多目标盘并发扇出最大并发度应 >= 3，实际: ${maxConcurrentUploads}`);
    assert.ok(fanElapsedMs < 420, `并发扇出+小文件流水线总耗时应显著快于串行(540ms)，实际: ${fanElapsedMs}ms`);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // ignore Windows SQLite WAL handle delay
    }
  }
});

test('45. 智能跨盘双模引擎（默认50GB整包高速暂存+独立多盘全速队列+超阈值/低空间自动切零落盘）+ 每盘独立实时进度 + 阿里云盘每日建链限额优雅归类', async () => {
  const tmp = makeTempDir('heyang-pan-t45-dualmode-');
  const customCacheParent = path.join(tmp, 'PanBridgeCache');
  fs.mkdirSync(customCacheParent, { recursive: true });

  // A. 阿里云盘 createShareLink 每日建链上限识别（ALIYUN_SHARE_DAILY_LIMIT）
  const aliLimitClient = new AliyunPanHttpProvider({
    credential: { access_token: 'ali_tok_45', drive_id: 'drv_45', resource_drive_id: 'drv_45', expires_at_ms: Date.now() + 3600_000 },
    httpClient: async (rawUrl) => {
      if (String(rawUrl).includes('/adrive/v2/share_link/create')) {
        return {
          ok: false,
          status: 429,
          headers: new Headers({ 'content-type': 'application/json' }),
          async text() {
            return JSON.stringify({ code: 'DailyLimitExceeded', message: 'share_link create daily limit exceeded' });
          },
        };
      }
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), async text() { return '{}'; } };
    },
  });
  const aliLimitShare = await aliLimitClient.createShareLink({ fileIds: ['ali_f_45'], title: '每日限额测试' });
  assert.equal(aliLimitShare.ok, false);
  assert.equal(aliLimitShare.code, 'ALIYUN_SHARE_DAILY_LIMIT');
  assert.ok(aliLimitShare.message.includes('今日公开分享建链已达阿里官方每日上限'));

  // B. 构造 6 个真实文件（其中 1 个全部目标盘已存在，测试阶段 1 省下载；其余 5 个走 3 路并发高速暂存）
  const testFiles = [
    { fid: 'f_skip', name: '00_已存在免下载.mp4', relPath: '第1章/00_已存在免下载.mp4', buf: Buffer.alloc(64 * 1024, 0x01) },
    { fid: 'f_1', name: '01_课程.mp4', relPath: '第1章/01_课程.mp4', buf: Buffer.alloc(128 * 1024, 0x11) },
    { fid: 'f_2', name: '02_课程.mp4', relPath: '第1章/02_课程.mp4', buf: Buffer.alloc(128 * 1024, 0x22) },
    { fid: 'f_3', name: '03_课程.mp4', relPath: '第2章/03_课程.mp4', buf: Buffer.alloc(128 * 1024, 0x33) },
    { fid: 'f_4', name: '04_课程.mp4', relPath: '第2章/04_课程.mp4', buf: Buffer.alloc(128 * 1024, 0x44) },
    { fid: 'f_5', name: '05_课程.mp4', relPath: '第2章/05_课程.mp4', buf: Buffer.alloc(128 * 1024, 0x55) },
  ];

  let simulatedFreeDiskBytes = 128 * 1024 ** 3; // 128 GB
  let curDlConcurrency = 0;
  let maxDlConcurrency = 0;
  const downloadedFids = [];
  const finishTimeByProvider = {};
  const receivedSha1ByProvider = new Map();

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    startAutoPostTimer: false,
    getDiskSpaceFn: () => ({
      ok: true,
      totalBytes: 512 * 1024 ** 3,
      usedBytes: 512 * 1024 ** 3 - simulatedFreeDiskBytes,
      freeBytes: simulatedFreeDiskBytes,
    }),
    providerFactory: ({ account }) => {
      if (account.provider === 'baidu') {
        return {
          httpClient: async (rawUrl) => {
            const fid = String(rawUrl).split('/').pop();
            downloadedFids.push(fid);
            curDlConcurrency += 1;
            maxDlConcurrency = Math.max(maxDlConcurrency, curDlConcurrency);
            try {
              await new Promise((r) => setTimeout(r, 35));
              const item = testFiles.find((x) => x.fid === fid);
              return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-length': String(item.buf.length) }),
                body: item.buf,
              };
            } finally {
              curDlConcurrency -= 1;
            }
          },
          async ensureDir({ dir }) { return { ok: true, dir: dir || '/HeyangPan_Bridge_Tmp', path: dir || '/HeyangPan_Bridge_Tmp' }; },
          async transferShareUrl() { return { ok: true, saved_paths: ['/HeyangPan_Bridge_Tmp/t45'], share_title: '双模并发实战课' }; },
          async listSavedFiles() {
            return {
              ok: true,
              files: testFiles.map((x, idx) => ({ fid: x.fid, fs_id: idx + 1, file_name: x.name, relPath: x.relPath, size: x.buf.length })),
              totalBytes: testFiles.reduce((s, x) => s + x.buf.length, 0),
            };
          },
          async getDownloadUrl(f) {
            const fid = typeof f === 'object' ? f.fid : f;
            return { ok: true, download_url: `https://cdn.t45.test/${fid}`, headers: {} };
          },
          async deleteFiles() { return { ok: true }; },
          async listDir() { return { ok: true, files: [] }; },
        };
      }
      if (['quark', 'xunlei', 'uc', 'aliyun'].includes(account.provider)) {
        const p = account.provider;
        return {
          async ensureDir({ dirName }) { return { ok: true, fid: `${p}_d_${dirName}`, id: `${p}_d_${dirName}`, file_id: `${p}_d_${dirName}` }; },
          async listDir({ pdirFid, parentId, parentFileId }) {
            const key = String(pdirFid || parentId || parentFileId || '');
            if (key.includes('第1章')) {
              return {
                ok: true,
                files: [{ fid: `${p}_exist_0`, id: `${p}_exist_0`, file_id: `${p}_exist_0`, file_name: '00_已存在免下载.mp4', dir: false, size: testFiles[0].buf.length, phase: 'PHASE_TYPE_COMPLETE' }],
              };
            }
            return { ok: true, files: [] };
          },
          async uploadFromStreamSource({ fileName, size, sha1, readChunk, onProgress }) {
            // UC 故意在第 2 个文件失败，验证独立多盘隔离（绝不影响其他 3 盘！）
            if (p === 'uc' && fileName === '02_课程.mp4') {
              return { ok: false, code: 'UC_UPSTREAM_ERR', message: '模拟 UC 单盘限流失败' };
            }
            // 夸克极速（10ms）、阿里中速（20ms）、迅雷慢速（95ms），验证快盘绝不等慢盘！
            const delayMs = p === 'quark' ? 10 : p === 'aliyun' ? 20 : p === 'xunlei' ? 95 : 15;
            if (onProgress) onProgress({ uploadedBytes: Math.floor(size / 2), totalBytes: size, percent: 50 });
            await new Promise((r) => setTimeout(r, delayMs));
            const data = await readChunk(0, size);
            const realSha1 = crypto.createHash('sha1').update(data).digest('hex');
            assert.equal(realSha1, sha1, `${p} 收到阶段1预计算哈希必须与真实文件内容一致`);
            const rec = receivedSha1ByProvider.get(p) || new Map();
            rec.set(fileName, realSha1);
            receivedSha1ByProvider.set(p, rec);
            if (onProgress) onProgress({ uploadedBytes: size, totalBytes: size, percent: 100 });
            return { ok: true, fid: `${p}_f_${fileName}`, id: `${p}_f_${fileName}`, file_id: `${p}_f_${fileName}`, file_name: fileName, size };
          },
          async createShareLink() {
            finishTimeByProvider[p] = Date.now();
            if (p === 'aliyun') {
              return {
                ok: false,
                code: 'ALIYUN_SHARE_DAILY_LIMIT',
                message: '文件已安全存入阿里云盘（今日公开分享建链已达阿里官方每日上限，明日可在 05 云盘管理一键补建链）',
              };
            }
            return { ok: true, share_url: `https://pan.${p}.test/s/t45_ok`, passcode: '45ok' };
          },
        };
      }
      return null;
    },
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // 1) GET /api/settings/bridge 与双前缀默认 50 GB 持久化配置 + 磁盘实时空间
    const defRes1 = await (await fetch(`${url}/api/settings/bridge`)).json();
    const defRes2 = await (await fetch(`${url}/api/pan-workbench/settings/bridge`)).json();
    assert.equal(defRes1.ok, true);
    assert.equal(defRes1.bridgeCacheMode, 'smart');
    assert.equal(defRes1.bridgeDiskThresholdGb, 50);
    assert.equal(defRes1.bridgeTempDir, '');
    assert.equal(defRes1.freeDiskBytes, 128 * 1024 ** 3);
    assert.ok(defRes1.freeDiskText.includes('128.00 GB'));
    assert.equal(defRes2.bridgeDiskThresholdGb, 50);

    // 校验非法参数拦截（越界阈值 / 相对路径 / 系统根目录）
    const badRange = await fetch(`${url}/api/settings/bridge`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridgeDiskThresholdGb: 0.1 }),
    });
    assert.equal(badRange.status, 400);

    const badRootDir = await fetch(`${url}/api/settings/bridge`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridgeTempDir: process.platform === 'win32' ? 'C:\\' : '/' }),
    });
    assert.equal(badRootDir.status, 400);

    const badRelDir = await fetch(`${url}/api/settings/bridge`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bridgeTempDir: 'relative/cache/dir' }),
    });
    assert.equal(badRelDir.status, 400);

    // 持久化自定义阈值与缓存目录，并验证 GET /api/settings 透传
    const putBridge = await (
      await fetch(`${url}/api/settings/bridge`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bridgeCacheMode: 'smart', bridgeDiskThresholdGb: 80, bridgeTempDir: customCacheParent }),
      })
    ).json();
    assert.equal(putBridge.ok, true);
    assert.equal(putBridge.bridgeDiskThresholdGb, 80);
    assert.equal(putBridge.resolvedTempDir, path.resolve(customCacheParent));

    const getAllSettings = await (await fetch(`${url}/api/settings`)).json();
    assert.equal(getAllSettings.ok, true);
    assert.equal(getAllSettings.settings.bridgeCacheMode, 'smart');
    assert.equal(getAllSettings.settings.bridgeDiskThresholdGb, 80);
    assert.equal(getAllSettings.settings.bridgeTempDir, path.resolve(customCacheParent));

    // 2) 创建号池账号，运行异步 batch_relay（走 staged_disk_parallel），监听 task.update 实时进度！
    srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度源', credential: 'BDUSS=t45_bd; STOKEN=st45', quotaTotalBytes: 1e12, quotaFreeBytes: 9e11 });
    srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克快盘', credential: 'q_t45=1', quotaTotalBytes: 1e12, quotaFreeBytes: 9e11 });
    srv.runtime.pool.createAccount({ provider: 'xunlei', name: '迅雷慢盘', credential: { refresh_token: 'xl_t45' }, xunleiKeywordDir: '测试右豹', quotaTotalBytes: 1e12, quotaFreeBytes: 9e11 });
    srv.runtime.pool.createAccount({ provider: 'uc', name: 'UC故障盘', credential: 'uc_t45=1', quotaTotalBytes: 1e12, quotaFreeBytes: 9e11 });
    srv.runtime.pool.createAccount({ provider: 'aliyun', name: '阿里限额盘', credential: { refresh_token: 'ali_t45' }, quotaTotalBytes: 1e12, quotaFreeBytes: 9e11 });

    const taskUpdates = [];
    srv.runtime.eventBus.on('task.update', (t) => taskUpdates.push(structuredClone(t)));

    const relayResp = await fetch(`${url}/api/discover/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        async: true,
        targetProviders: ['quark', 'xunlei', 'uc', 'aliyun'],
        items: [{ title: '双模并发实战课', shareUrl: 'https://pan.baidu.com/s/1t45dualmode', provider: 'baidu' }],
      }),
    });
    assert.equal(relayResp.status, 202);
    const { task: createdTask } = await relayResp.json();

    let finalTask = null;
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 30));
      const cur = (await (await fetch(`${url}/api/tasks/${createdTask.id}`)).json()).task;
      if (['completed', 'partial', 'failed', 'cancelled'].includes(cur.status)) {
        finalTask = cur;
        break;
      }
    }
    assert.equal(finalTask?.status, 'partial', `UC单盘失败时其余3盘应独立成功并归类 partial，实际: ${JSON.stringify(finalTask)}`);
    const itemRes = finalTask.result.results[0];
    assert.equal(itemRes.transferMode, 'staged_disk_parallel');
    assert.equal(finalTask.result.transferMode, 'staged_disk_parallel');

    // 验证阶段 1：所有盘都已存在的 00_已存在免下载.mp4 0 次下载，其余 5 文件走 3 路并发拉取
    assert.equal(downloadedFids.includes('f_skip'), false, '全部目标盘都已存在的完整文件连下载都应省去');
    assert.equal(downloadedFids.length, 5, '仅需下载缺失的 5 个文件，且每文件只下 1 次');
    assert.ok(maxDlConcurrency >= 2, `阶段 1 整包并发拉取并发度应 >= 2，实际: ${maxDlConcurrency}`);

    // 验证阶段 2：快盘（夸克）绝不等慢盘（迅雷），夸克建链完成时刻必须显著早于迅雷！
    assert.ok(
      finishTimeByProvider.quark && finishTimeByProvider.xunlei && finishTimeByProvider.xunlei - finishTimeByProvider.quark >= 80,
      `快盘(夸克)应远早于慢盘(迅雷)完成建链，实际差值: ${finishTimeByProvider.xunlei - finishTimeByProvider.quark}ms`
    );

    // 验证阿里云盘每日建链限额优雅归类为 saved_no_share（ok=true，不触发失败重传）
    assert.equal(itemRes.perProvider.aliyun.ok, true);
    assert.equal(itemRes.perProvider.aliyun.status, 'saved_no_share');
    assert.equal(itemRes.perProvider.aliyun.savedNoShare, true);
    assert.equal(itemRes.perProvider.aliyun.code, 'ALIYUN_SHARE_DAILY_LIMIT');
    assert.equal(itemRes.perProvider.quark.status, 'succeeded');
    assert.equal(itemRes.perProvider.xunlei.status, 'succeeded');
    assert.equal(itemRes.perProvider.uc.status, 'failed');

    // 验证实时 SSE task.update 捕获到了 staged_downloading 下载进度与每盘独立 running 进度
    assert.ok(
      taskUpdates.some((t) => t.stage === 'staged_downloading' && t.result?.downloadProgress?.totalFiles === 5),
      '任务进行中应实时推送 staged_downloading 与 downloadProgress'
    );
    assert.ok(
      taskUpdates.some((t) => t.perProvider?.quark?.status === 'running' && t.perProvider?.quark?.totalFiles === 6),
      '夸克上传期间应实时推送独立 perProvider.quark running 进度'
    );
    assert.ok(
      taskUpdates.some((t) => t.perProvider?.quark?.status === 'succeeded' && t.perProvider?.xunlei?.status === 'running'),
      '夸克完成变绿瞬间，迅雷仍在独立 running，彻底告别慢盘阻塞快盘'
    );

    // 验证阶段 3：结束后任务缓存子目录 100% 清理 0 残留，用户自定义父目录本身保留完好！
    assert.equal(itemRes.cleanup.localCleaned, true);
    assert.equal(fs.existsSync(itemRes.cleanup.localDir), false, '任务结束后本地暂存子目录必须 0 残留');
    assert.equal(fs.existsSync(customCacheParent), true, '用户自定义的缓存父目录本身不得被误删');
    assert.equal(fs.readdirSync(customCacheParent).length, 0, '自定义缓存父目录内应 0 文件残留');

    // 3) 验证磁盘可用空间不足整包 + 2GB 安全余量时，自动降级切回零落盘流式引擎并给出清晰提示 + 零落盘同样实时上报每盘进度！
    simulatedFreeDiskBytes = 512 * 1024 * 1024; // 仅剩 512 MB（< 总大小 + 2GB 余量）
    const zeroDiskUpdates = [];
    const fallbackRes = await srv.runtime.crossDiskBridge.bridgeShareToTargets({
      shareUrl: 'https://pan.baidu.com/s/1t45fallback',
      sourceProvider: 'baidu',
      targetProviders: ['quark'],
      title: '低空间自动回落零落盘测试',
      onProgress: (p) => zeroDiskUpdates.push(structuredClone(p)),
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.transferMode, 'zero_disk_stream');
    assert.equal(fallbackRes.localDiskPeakBytes, 0, '自动降级零落盘后本机落盘峰值必须为 0 B');
    assert.ok(
      String(fallbackRes.bridgeFallbackNotice || '').includes('当前磁盘可用空间不足整包暂存，已自动切回零落盘流式引擎'),
      `应给出清晰降级提示，实际: ${fallbackRes.bridgeFallbackNotice}`
    );
    assert.ok(
      zeroDiskUpdates.some((u) => u.perProvider?.quark?.status === 'running' && u.perProvider?.quark?.completedFiles >= 1),
      '零落盘模式下也必须实时刷新每盘 perProvider running 进度与 completedFiles'
    );

    // 4) 验证当次覆盖参数 bridgeCacheMode: 'zero_disk' 立即生效（覆盖 DB 的 smart 设置）
    simulatedFreeDiskBytes = 128 * 1024 ** 3;
    const overrideRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.baidu.com/s/1t45override',
          provider: 'baidu',
          targetProviders: ['quark'],
          title: '当次覆盖零落盘测试',
          bridgeCacheMode: 'zero_disk',
        }),
      })
    ).json();
    assert.equal(overrideRes.ok, true);
    assert.equal(overrideRes.transferMode, 'zero_disk_stream');
    assert.equal(overrideRes.localDiskPeakBytes, 0);

    // 5) 验证超出自定义阈值 bridgeDiskThresholdGb 时自动回落零落盘引擎（totalSizeBytes > thresholdBytes）
    const origListSaved = srv.runtime.pool._createClientForRow;
    const bigPkgRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.baidu.com/s/1t45overthreshold',
          provider: 'baidu',
          targetProviders: ['quark'],
          title: '超阈值自动回落测试',
          bridgeCacheMode: 'smart',
          bridgeDiskThresholdGb: 0.5,
        }),
      })
    ).json();
    assert.equal(bigPkgRes.ok, true);
    assert.equal(bigPkgRes.bridgeStrategy.thresholdGb, 0.5);
    assert.equal(bigPkgRes.transferMode, 'staged_disk_parallel', '当前测试包(~700KB) <= 0.5GB 应走 staged_disk_parallel');

    // 直接用独立 CrossDiskBridgeEngine 模拟 600MB 包超过 0.5GB(512MB) 阈值 -> 自动回落零落盘！
    const thresholdPool = {
      selectNextAccount(p) { return { id: `acc_th_${p}`, provider: p }; },
      _createClientForRow(r) {
        if (r.provider === 'baidu') {
          const fakeBuf = Buffer.alloc(64 * 1024, 0x77);
          return {
            httpClient: async () => ({ ok: true, status: 200, headers: new Headers({ 'content-length': String(fakeBuf.length) }), body: fakeBuf }),
            async ensureDir({ dir }) { return { ok: true, dir: dir || '/HeyangPan_Bridge_Tmp', path: dir || '/HeyangPan_Bridge_Tmp' }; },
            async transferShareUrl() { return { ok: true, saved_paths: ['/HeyangPan_Bridge_Tmp/th'], share_title: '超阈值大包' }; },
            async listSavedFiles() {
              return {
                ok: true,
                files: [{ fid: 'big_1', fs_id: 99, file_name: '超阈值大包.bin', relPath: '超阈值大包.bin', size: fakeBuf.length }],
                totalBytes: 600 * 1024 * 1024, // 模拟 600 MB > 0.5 GB (512 MB) 阈值
              };
            },
            async getDownloadUrl() { return { ok: true, download_url: 'https://cdn.t45.test/big_1', headers: {} }; },
            async deleteFiles() { return { ok: true }; },
            async listDir() { return { ok: true, files: [] }; },
          };
        }
        return {
          async ensureDir({ dirName }) { return { ok: true, fid: `th_d_${dirName}` }; },
          async listDir() { return { ok: true, files: [] }; },
          async uploadFromStreamSource({ fileName, size, readChunk }) {
            await readChunk(0, size);
            return { ok: true, fid: 'th_f_1', file_name: fileName, size, transferMode: 'zero_disk_stream', localDiskPeakBytes: 0 };
          },
          async createShareLink() { return { ok: true, share_url: 'https://pan.quark.test/s/th_ok', passcode: 'th45' }; },
        };
      },
    };
    const thresholdBridge = new CrossDiskBridgeEngine({
      pool: thresholdPool,
      dataDir: path.join(tmp, 'th-data'),
      getDiskSpaceFn: () => ({ ok: true, totalBytes: 512 * 1024 ** 3, freeBytes: 200 * 1024 ** 3, usedBytes: 312 * 1024 ** 3 }),
    });
    const overThresholdRes = await thresholdBridge.bridgeShareToTargets({
      shareUrl: 'https://pan.baidu.com/s/1overth',
      sourceProvider: 'baidu',
      targetProviders: ['quark'],
      title: '超阈值大包',
      bridgeCacheMode: 'smart',
      bridgeDiskThresholdGb: 0.5,
    });
    assert.equal(overThresholdRes.ok, true);
    assert.equal(overThresholdRes.bridgeStrategy.effectiveMode, 'zero_disk', '600MB 超过 0.5GB 阈值时即使硬盘剩余 200GB 也应自动回落零落盘');
    assert.equal(overThresholdRes.transferMode, 'zero_disk_stream');
    assert.equal(overThresholdRes.localDiskPeakBytes, 0);
    void origListSaved;
  } finally {
    await srv.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // ignore Windows SQLite WAL handle delay
    }
  }
});

test('46. AI 领航全量工具补齐与旗舰「一键全自动变现流水线 (auto_monetize_pipeline)」端到端闭环 + 全端 Schema 严格校验', async () => {
  const { createPanWorkbenchRuntime } = await import('../server/http-server.mjs');
  const mcpMod = await import('../hosts/mcp/server.mjs');
  const dshMod = await import('../hosts/dsh/index.js');

  const tmp = makeTempDir('heyang-pan-autopipeline-');
  const pushedPayloads = [];
  const fakePayloadBytes = Buffer.from('HEYANG-AUTO-PIPELINE-COURSEWARE-DATA-2026', 'utf8');

  // Mock 统一 HTTP 客户端：同时覆盖自定义聚合源搜盘、夸克免登录测活/钻取目录树、跨盘源直链拉取及聚合站推送
  const mockHttpClient = async (url, init = {}) => {
    const u = String(url || '');
    // 1. 聚合搜索源（含 1 条死链 + 1 条活链，验证自动测活选优）
    if (u.startsWith('https://search.t46.test/api')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            items: [
              {
                title: 'Python 自动化办公全套课件（失效旧链）',
                url: 'https://pan.quark.cn/s/dead46000001',
                provider: 'quark',
              },
              {
                title: '2026 Python 办公自动化与 AI 提效实战合集',
                url: 'https://pan.quark.cn/s/alive4600002',
                provider: 'quark',
                sizeBytes: 2 * 1024 * 1024,
              },
            ],
          }),
      };
    }
    // 2. 夸克免登录测活 / 目录树钻取 token
    if (u.includes('quark.cn/1/clouddrive/share/sharepage/token')) {
      const bodyObj = JSON.parse(String(init.body || '{}'));
      if (bodyObj.pwd_id === 'dead46000001') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ status: 404, code: 41004, message: '分享已失效' }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            status: 200,
            code: 0,
            data: { stoken: 'stoken_t46_ok', title: '2026 Python 办公自动化与 AI 提效实战合集' },
          }),
      };
    }
    // 3. 夸克免登录分享目录树 detail
    if (u.includes('quark.cn/1/clouddrive/share/sharepage/detail')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            status: 200,
            code: 0,
            data: {
              share: { title: '2026 Python 办公自动化与 AI 提效实战合集' },
              list: [
                { fid: 'f_46_1', file_name: '01_Excel批量自动化脚本合集', dir: true, size: 6 * 1024 * 1024 * 1024 },
                { fid: 'f_46_2', file_name: '02_Word与PDF智能处理实战', dir: true, size: 7 * 1024 * 1024 * 1024 },
                { fid: 'f_46_ad', file_name: '扫码进群防失联.txt', dir: false, size: 512 },
              ],
            },
          }),
      };
    }
    // 4. 外部聚合推送站（禾杨智绘 · 聚合搜盘）真实写入回执
    if (u.startsWith('https://so.heyangai.test/api/ingest')) {
      const parsedBody = JSON.parse(String(init.body || '{}'));
      pushedPayloads.push(parsedBody);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: true, id: 'hub_post_46', message: '已收录上线至禾杨智绘 · 聚合搜盘' }),
      };
    }
    // 5. 跨盘源直链拉取
    if (u.startsWith('https://cdn.t46.test/')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(fakePayloadBytes.length) }),
        body: fakePayloadBytes,
        arrayBuffer: async () => fakePayloadBytes.buffer.slice(fakePayloadBytes.byteOffset, fakePayloadBytes.byteOffset + fakePayloadBytes.byteLength),
      };
    }
    return {
      ok: false,
      status: 404,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify({ ok: false, message: `unmocked url: ${u}` }),
    };
  };

  // Mock 夸克 + 百度双盘商业号池客户端（支持探活、目录浏览、目录体积统计与跨盘转存/上传/建链）
  const providerFactory = ({ account } = {}) => {
    const provider = account?.provider || '';
    if (provider === 'quark') {
      return {
        httpClient: mockHttpClient,
        async checkAuthAndQuota() {
          return {
            ok: true,
            use_capacity: 100 * 1024 ** 3,
            total_capacity: 6 * 1024 ** 4,
            free_capacity: 5.9 * 1024 ** 4,
            nickname: '夸克主号46',
          };
        },
        async ensureDir({ dirName }) {
          return { ok: true, fid: `qk_dir_${dirName || 'root'}` };
        },
        async listDir({ pdirFid = '', dirId = '' } = {}) {
          const targetId = String(pdirFid || dirId || '0');
          if (targetId === '0' || targetId === '') {
            return {
              ok: true,
              files: [
                { fid: 'qk_big_folder', file_name: '全栈AI工程大合集_15GB', isDir: true, dir: true, size: 0 },
                { fid: 'qk_small_folder', file_name: '零散模板_200MB', isDir: true, dir: true, size: 0 },
              ],
            };
          }
          if (targetId === 'qk_big_folder') {
            return {
              ok: true,
              files: [
                { fid: 'qk_bf_1', file_name: '课程全集.mp4', isDir: false, dir: false, size: 15 * 1024 ** 3 },
              ],
            };
          }
          if (targetId === 'qk_small_folder') {
            return {
              ok: true,
              files: [
                { fid: 'qk_sf_1', file_name: '模板.pptx', isDir: false, dir: false, size: 200 * 1024 ** 2 },
              ],
            };
          }
          return { ok: true, files: [] };
        },
        async transferShareUrl() {
          return { ok: true, saved_fids: ['qk_saved_46'], saved_names: ['2026 Python 办公自动化与 AI 提效实战合集'], share_title: '2026 Python 办公自动化与 AI 提效实战合集' };
        },
        async listSavedFiles() {
          return {
            ok: true,
            files: [
              { fid: 'qk_file_46_1', file_name: '01_Excel批量自动化脚本合集.zip', relPath: '01_Excel批量自动化脚本合集.zip', size: fakePayloadBytes.length },
              { fid: 'qk_file_46_2', file_name: '02_Word与PDF智能处理实战.pdf', relPath: '02_Word与PDF智能处理实战.pdf', size: fakePayloadBytes.length },
            ],
            totalBytes: fakePayloadBytes.length * 2,
          };
        },
        async getDownloadUrl({ fid }) {
          return { ok: true, download_url: `https://cdn.t46.test/${fid}`, headers: {} };
        },
        async createShareLink() {
          return { ok: true, share_url: 'https://pan.quark.cn/s/myown46quark', passcode: '' };
        },
        async deleteFiles() {
          return { ok: true };
        },
      };
    }
    if (provider === 'baidu') {
      return {
        httpClient: mockHttpClient,
        async checkAuthAndQuota() {
          return {
            ok: true,
            use_capacity: 50 * 1024 ** 3,
            total_capacity: 5 * 1024 ** 4,
            free_capacity: 4.95 * 1024 ** 4,
            nickname: '百度主号46',
          };
        },
        async ensureDir({ dir }) {
          return { ok: true, dir: dir || '/HeyangPan_Archive', path: dir || '/HeyangPan_Archive' };
        },
        async listDir() {
          return { ok: true, files: [] };
        },
        async uploadLocalFile({ fileName, remoteDir }) {
          return { ok: true, remote_path: `${remoteDir || '/HeyangPan_Archive'}/${fileName}`, path: `${remoteDir || '/HeyangPan_Archive'}/${fileName}`, fs_id: 4601 };
        },
        async uploadFromStreamSource({ fileName, size, readChunk, remoteDir }) {
          await readChunk(0, size);
          return { ok: true, remote_path: `${remoteDir || '/HeyangPan_Archive'}/${fileName}`, path: `${remoteDir || '/HeyangPan_Archive'}/${fileName}`, fs_id: 4602 };
        },
        async createShareLink() {
          return { ok: true, share_url: 'https://pan.baidu.com/s/1myown46baidu', passcode: 'hy46' };
        },
        async deleteFiles() {
          return { ok: true };
        },
      };
    }
    return null;
  };

  const runtime = createPanWorkbenchRuntime({
    dataDir: tmp,
    httpClient: mockHttpClient,
    providerFactory,
    startAutoPostTimer: false,
    getDiskSpaceFn: () => ({ ok: true, totalBytes: 512 * 1024 ** 3, freeBytes: 220 * 1024 ** 3, usedBytes: 292 * 1024 ** 3 }),
  });

  const pulses = [];
  runtime.eventBus.on('topology.pulse', (p) => pulses.push(p));

  const execTool = async (name, args = {}) => {
    const tool = runtime.agent._tools.find((t) => t.name === name);
    assert.ok(tool, `Agent 工具 ${name} 必须已注册`);
    return tool.execute(args);
  };

  try {
    // 准备环境：1 个聚合源 + 夸克/百度双盘账号 + 1 个「禾杨智绘 · 聚合搜盘」外部推送站
    const src = runtime.searchGateway.createSource({
      name: '禾杨智绘聚合搜盘源',
      type: 'custom_json',
      baseUrl: 'https://search.t46.test/api?q={query}',
      mapping: { itemsPath: 'items' },
      apiKey: 'secret-t46-should-never-leak',
      enabled: true,
    });
    const qkAcc = runtime.pool.createAccount({
      provider: 'quark',
      name: '夸克变现主号',
      credential: 'cookie_quark_secret_46',
      enabled: true,
    });
    runtime.pool.createAccount({
      provider: 'baidu',
      name: '百度变现主号',
      credential: 'cookie_baidu_secret_46',
      enabled: true,
    });
    const targetRes = runtime.agent.pushTargets.createTarget({
      name: '禾杨智绘 · 聚合搜盘',
      preset: 'custom_webhook',
      endpoint: 'https://so.heyangai.test/api/ingest',
      method: 'POST',
      token: 'secret-push-token-46',
      enabled: true,
      isDefault: true,
    });
    assert.equal(targetRes.ok, true);

    // 1. 验证 inspect_share_tree：免登录钻取目录树、识别 ≥ 10GB 大合集并过滤广告提取 subItems
    const treeRes = await execTool('inspect_share_tree', { shareUrl: 'https://pan.quark.cn/s/alive4600002' });
    assert.equal(treeRes.ok, true);
    assert.equal(treeRes.isLargeCollection, true, '13GB 合集应识别为 ≥ 10GB 大合集');
    assert.ok(treeRes.subItems.includes('01_Excel批量自动化脚本合集'));
    assert.ok(treeRes.subItems.includes('02_Word与PDF智能处理实战'));
    assert.equal(treeRes.subItems.some((s) => s.includes('扫码进群')), false, '广告文件应从 subItems 过滤');

    // 2. 验证 manage_sources：list 脱敏 + toggle 启停 + test 测通
    const srcList = await execTool('manage_sources', { action: 'list' });
    assert.equal(srcList.ok, true);
    assert.equal(srcList.total, 1);
    assert.equal(JSON.stringify(srcList).includes('secret-t46-should-never-leak'), false, 'manage_sources 严禁泄露明文 apiKey');
    const srcOff = await execTool('manage_sources', { action: 'toggle', sourceName: '禾杨智绘', enabled: false });
    assert.equal(srcOff.ok, true);
    assert.equal(srcOff.source.enabled, false);
    const srcOn = await execTool('manage_sources', { action: 'toggle', sourceId: src.id, enabled: true });
    assert.equal(srcOn.ok, true);
    assert.equal(srcOn.source.enabled, true);
    const srcTest = await execTool('manage_sources', { action: 'test', sourceId: src.id, keyword: 'Python' });
    assert.equal(srcTest.ok, true);

    // 3. 验证 get_bridge_policy & update_bridge_policy
    const pol0 = await execTool('get_bridge_policy', {});
    assert.equal(pol0.ok, true);
    assert.equal(pol0.bridgeCacheMode, 'smart');
    assert.equal(pol0.bridgeDiskThresholdGb, 50);
    const pol1 = await execTool('update_bridge_policy', { bridgeCacheMode: 'smart', bridgeDiskThresholdGb: 64 });
    assert.equal(pol1.ok, true);
    assert.equal(pol1.bridgeDiskThresholdGb, 64);

    // 4. 验证 get_folder_sizes：自动扫描账号根目录并识别 ≥ 10GB 高收益大合集
    const sizesRes = await execTool('get_folder_sizes', { accountId: qkAcc.id, minLargeGb: 10 });
    assert.equal(sizesRes.ok, true);
    assert.equal(sizesRes.largeCollectionCount, 1);
    assert.equal(sizesRes.largeCollections[0].name, '全栈AI工程大合集_15GB');

    // 5. 验证 probe_pool_accounts：一键探活全部号池并汇报实时在线数与剩余空间
    const probeRes = await execTool('probe_pool_accounts', {});
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.onlineCount, 2);
    assert.ok(probeRes.totalFreeBytes > 10 * 1024 ** 4);

    // 6. 验证旗舰工具 auto_monetize_pipeline：端到端串联 5 大环节
    const pipeRes = await execTool('auto_monetize_pipeline', {
      query: 'Python 办公自动化',
      targetProviders: ['quark', 'baidu'],
      pushToSite: true,
      targetSiteName: '禾杨智绘 · 聚合搜盘',
      promoPlatforms: ['xiaohongshu', 'qq_group', 'community'],
      checkLinks: true,
      autoSelectBest: true,
    });
    assert.equal(pipeRes.ok, true, `auto_monetize_pipeline 应成功执行: ${JSON.stringify(pipeRes)}`);
    assert.equal(pipeRes.steps.searchAndSelect.status, 'succeeded');
    assert.equal(pipeRes.selectedSource.shareUrl, 'https://pan.quark.cn/s/alive4600002', '应自动淘汰死链并选出存活源链接');
    assert.equal(pipeRes.steps.relayAndIndex.status, 'succeeded');
    assert.ok(pipeRes.libraryItemId, '应自动收录入 03 资料库');
    assert.equal(pipeRes.newLinks.length, 2, '应产出夸克 + 百度双盘自有分享链');
    assert.ok(pipeRes.subItems.includes('01_Excel批量自动化脚本合集'), '应自动将内层子作品名索引进资料库');
    const savedItem = runtime.library.getItem(pipeRes.libraryItemId);
    assert.ok(savedItem.aliases.includes('01_Excel批量自动化脚本合集'), '资料库 aliases 应包含内层子作品索引');
    assert.equal(pipeRes.steps.pushToSite.status, 'succeeded', '应真实推送上线至「禾杨智绘 · 聚合搜盘」');
    assert.equal(pushedPayloads.length, 1);
    assert.equal(pipeRes.promos.length, 3, '应生成 3 套平台成品推广文案');
    assert.ok(
      pulses.some((p) => p.toolName === 'auto_monetize_pipeline' && p.stage === 1) &&
        pulses.some((p) => p.toolName === 'auto_monetize_pipeline' && p.stage === 4) &&
        pulses.some((p) => p.toolName === 'auto_monetize_pipeline' && p.stage === 5),
      'auto_monetize_pipeline 应实时发射顶栏画布多阶段 topology.pulse 脉冲'
    );

    // 6.1 二次执行同关键词，验证私有库全覆盖直接复用（零重复转存）
    const reuseRes = await execTool('auto_monetize_pipeline', {
      query: 'Python 办公自动化',
      targetProviders: ['quark', 'baidu'],
      pushToSite: false,
      promoPlatforms: ['xiaohongshu'],
    });
    assert.equal(reuseRes.ok, true);
    assert.equal(reuseRes.steps.searchAndSelect.reusedLibrary, true);
    assert.equal(reuseRes.steps.relayAndIndex.status, 'reused');
    assert.equal(reuseRes.libraryItemId, pipeRes.libraryItemId);

    // 7. 验证 update_library_item（修改标题/分类/subItems + 清理失效死链）
    const updRes = await execTool('update_library_item', {
      itemId: pipeRes.libraryItemId,
      title: 'Python 办公自动化旗舰合集（2026 精校版）',
      category: 'courseware',
      subItems: ['03_PPT一键批量生成工具'],
    });
    assert.equal(updRes.ok, true);
    assert.equal(updRes.item.title, 'Python 办公自动化旗舰合集（2026 精校版）');
    assert.ok(updRes.item.aliases.includes('03_PPT一键批量生成工具'));
    const deadItem = runtime.library.createItem({
      title: '全死链测试条目46',
      links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/dead46x', status: 'dead', alive: false, isVoid: true }],
    });
    const cleanDeadRes = await execTool('update_library_item', { action: 'cleanup_dead', itemIds: [deadItem.id] });
    assert.equal(cleanDeadRes.ok, true);
    assert.equal(runtime.library.getItem(deadItem.id), null, '失效死链条目应被清理');

    // 8. 验证 retry_failed_task：列出部分失败任务并仅补跑失败网盘
    const partialTask = runtime.tasks.createTask({
      type: 'batch_relay',
      title: '双盘同步测试任务46',
      payload: {
        items: [{ title: '测试补跑', shareUrl: 'https://pan.quark.cn/s/alive4600002' }],
        targetProviders: ['quark', 'baidu'],
      },
      autoStart: false,
    });
    runtime.tasks.updateTaskProgress(partialTask.id, {
      status: 'completed',
      progress: 100,
      result: {
        ok: true,
        partial: true,
        libraryItem: { id: pipeRes.libraryItemId },
        perProvider: {
          quark: { provider: 'quark', ok: true, status: 'succeeded', shareUrl: 'https://pan.quark.cn/s/myown46quark' },
          baidu: { provider: 'baidu', ok: false, status: 'failed', message: '429 临时限流' },
        },
      },
    });
    const listFailed = await execTool('retry_failed_task', {});
    assert.equal(listFailed.ok, true);
    assert.equal(listFailed.mode, 'list_retryable');
    assert.ok(listFailed.tasks.some((t) => t.id === partialTask.id));
    const retried = await execTool('retry_failed_task', { taskId: partialTask.id });
    assert.equal(retried.ok, true);
    assert.deepEqual(retried.failedProviders, ['baidu']);
    assert.deepEqual(retried.skippedSucceededProviders, ['quark']);
    assert.equal(retried.mergeIntoLibraryItemId, pipeRes.libraryItemId);
    // 等待异步补跑子任务自然完成，避免关闭测试库时产生后台异步写入竞态
    for (let i = 0; i < 40; i++) {
      const st = runtime.tasks.getTask(retried.task.id)?.status;
      if (st === 'completed' || st === 'failed' || st === 'cancelled') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // 9. 全端（Agent 38 + MCP 35 + DSH 28）严格 Schema 校验与安全红线验证
    const agentSpecs = runtime.agent.getToolSpecs();
    const mcpTools = mcpMod.buildMcpTools();
    const dshTools = dshMod.buildCordisToolDefs();
    assert.equal(agentSpecs.length, 38, 'AI 领航应注册全量 38 个真实业务工具');
    assert.equal(mcpTools.length, 35, 'MCP 应同步暴露全量 35 个业务工具');
    assert.equal(dshTools.length, 28, 'DSH 应同步暴露全量 28 个业务工具');

    const mustHave = [
      'inspect_share_tree',
      'manage_sources',
      'get_bridge_policy',
      'update_bridge_policy',
      'get_folder_sizes',
      'probe_pool_accounts',
      'retry_failed_task',
      'update_library_item',
      'auto_monetize_pipeline',
    ];
    for (const name of mustHave) {
      assert.ok(agentSpecs.some((t) => t.name === name), `Agent 缺少 ${name}`);
      assert.ok(mcpTools.some((t) => t.name === name), `MCP 缺少 ${name}`);
      assert.ok(dshTools.some((t) => t.name === `pan_${name}`), `DSH 缺少 pan_${name}`);
    }

    // 严格安全红线：禁止暴露隔离舱 / 明文凭据导出 / 危险删文件工具
    const allToolNames = [
      ...agentSpecs.map((t) => t.name),
      ...mcpTools.map((t) => t.name),
      ...dshTools.map((t) => t.name),
    ];
    for (const n of allToolNames) {
      assert.equal(/isolation|vault|export_credential|delete_cloud_file|delete_file/i.test(n), false, `安全红线拦截越权工具: ${n}`);
    }

    const schemaErrors = [];
    const validateSchema = (node, p) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'array' && !node.items) schemaErrors.push(`${p}: array 缺少 items`);
      if (node.properties && typeof node.properties === 'object') {
        for (const [k, v] of Object.entries(node.properties)) validateSchema(v, `${p}.${k}`);
      }
      if (node.items) validateSchema(node.items, `${p}[]`);
    };
    for (const t of agentSpecs) validateSchema(t.parameters, `Agent.${t.name}`);
    for (const t of mcpTools) validateSchema(t.inputSchema, `MCP.${t.name}`);
    for (const t of dshTools) validateSchema(t.parameters, `DSH.${t.name}`);
    assert.deepEqual(schemaErrors, [], `全端 Schema 存在不合规项: ${schemaErrors.join('; ')}`);
  } finally {
    await runtime.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // ignore Windows SQLite WAL handle delay
    }
  }
});

test('47. 全盘深度模糊搜索 GET /api/files/search（原生+BFS降级+大小写不敏感）+ 夸克公开分享链全层钻取 + 一键全库刷新内层索引并同步聚合站 POST /api/library/refresh-all-index', async () => {
  const tmp = makeTempDir('heyang-t47-deep-search-');
  const pushedPayloads = [];

  const mockHttpClient = async (url, opts = {}) => {
    const u = String(url || '');
    // 1. 聚合站入库接口 Mock
    if (u.startsWith('https://so.heyangai.test/api/ingest')) {
      pushedPayloads.push(JSON.parse(String(opts.body || '{}')));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ ok: true, ingested: true }),
      };
    }
    // 2. 夸克原生 /file/search + /file/sort?_fetch_full_path=1
    if (u.includes('drive-pc.quark.cn/1/clouddrive/file/search')) {
      const parsedUrl = new URL(u);
      const q = parsedUrl.searchParams.get('q') || '';
      assert.ok(q.toLowerCase().includes('minimax'), `夸克原生搜索应透传关键词，实际: ${q}`);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            code: 0,
            data: {
              list: [
                {
                  fid: 'qk_minimax_dir_47',
                  file_name: 'minimax-h3全自动纯本地短剧工厂',
                  pdir_fid: 'qk_galen_root_47',
                  dir: true,
                  file_type: 0,
                  size: 0,
                  updated_at: 1791492383000,
                },
                {
                  fid: 'qk_minimax_file_47',
                  file_name: 'MiniMax_H3_weights.safetensors',
                  pdir_fid: 'qk_galen_root_47',
                  dir: false,
                  file_type: 1,
                  size: 4096,
                  updated_at: 1791492383000,
                },
                {
                  fid: 'qk_noise_47',
                  file_name: '无关干扰文件.txt',
                  pdir_fid: '0',
                  dir: false,
                  file_type: 1,
                  size: 128,
                },
              ],
            },
            metadata: { _total: 3 },
          }),
      };
    }
    if (u.includes('drive-pc.quark.cn/1/clouddrive/file/sort') && u.includes('_fetch_full_path=1')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            code: 0,
            data: {
              list: [],
              full_path: [{ fid: 'qk_galen_root_47', file_name: 'G-盖伦工具' }],
            },
          }),
      };
    }
    // 3. 夸克免登录分享链 G-盖伦工具（含顶层单目录穿透 + 合法 .exe 安装包 + 116.47GB 体积 + 广告过滤）
    if (u.includes('drive-pc.quark.cn/1/clouddrive/share/sharepage/token')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ code: 0, data: { stoken: 'stoken_galen_47', title: 'G-盖伦工具' } }),
      };
    }
    if (u.includes('drive-pc.quark.cn/1/clouddrive/share/sharepage/detail')) {
      const parsedUrl = new URL(u);
      const pdir = parsedUrl.searchParams.get('pdir_fid') || '0';
      if (pdir === '0') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({
              code: 0,
              data: {
                share: { title: 'G-盖伦工具', size: 125056965113, file_num: 25, status: 1 },
                list: [{ fid: 'sh_galen_root', file_name: 'G-盖伦工具', dir: true, file_type: 0, size: 0 }],
              },
              metadata: { _total: 1 },
            }),
        };
      }
      if (pdir === 'sh_galen_root') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({
              code: 0,
              data: {
                list: [
                  { fid: 'sh_sub_1', file_name: '一键生成短片工具', dir: true, file_type: 0, size: 0 },
                  { fid: 'sh_sub_2', file_name: 'minimax-h3全自动纯本地短剧工厂', dir: true, file_type: 0, size: 0 },
                  { fid: 'sh_sub_3', file_name: 'YuE2-3B音乐生成歌曲翻唱整合包', dir: true, file_type: 0, size: 0 },
                ],
              },
            }),
        };
      }
      if (pdir === 'sh_sub_1') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({
              code: 0,
              data: {
                list: [
                  { fid: 'sh_f_exe', file_name: '冒个泡 AI_2.1.2_x64-setup.exe', dir: false, file_type: 1, size: 558048970 },
                  { fid: 'sh_f_ad', file_name: '扫码进群免费领更多资源.jpg', dir: false, file_type: 1, size: 1024 },
                ],
              },
            }),
        };
      }
      if (pdir === 'sh_sub_2') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({
              code: 0,
              data: {
                list: [{ fid: 'sh_f_patch', file_name: '盖伦哥_更新补丁.zip', dir: false, file_type: 1, size: 49381 }],
              },
            }),
        };
      }
      if (pdir === 'sh_sub_3') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () =>
            JSON.stringify({
              code: 0,
              data: {
                list: [{ fid: 'sh_f_yue', file_name: 'AI音乐工作室整合包.7z', dir: false, file_type: 1, size: 17356774511 }],
              },
            }),
        };
      }
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ code: 0, data: { list: [] } }) };
    }
    // 4. 百度原生 /api/search
    if (u.includes('pan.baidu.com/api/search')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            errno: 0,
            list: [
              {
                fs_id: 9001,
                path: '/G-盖伦工具/MiniMax-H3短剧工作流.zip',
                server_filename: 'MiniMax-H3短剧工作流.zip',
                isdir: 0,
                size: 204800,
                server_mtime: 1730000000,
              },
            ],
          }),
      };
    }
    // 5. 阿里云盘原生 /adrive/v3/file/search
    if (u.includes('api.alipan.com/adrive/v3/file/search')) {
      const parsedBody = JSON.parse(String(opts.body || '{}'));
      assert.ok(String(parsedBody.query || '').includes("name match '"), '阿里原生搜索应构造 name match 表达式');
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () =>
          JSON.stringify({
            items: [
              {
                file_id: 'ali_mm_1',
                parent_file_id: 'root',
                name: 'MiniMax_Audio_Toolkit',
                type: 'folder',
                size: 0,
                updated_at: '2026-09-20T08:00:00.000Z',
              },
            ],
          }),
      };
    }
    // 6. UC 原生 /file/search 故意返回 500 触发优雅降级 BFS，并用 /file/sort 提供 4 层深嵌套目录树
    if (u.includes('pc-api.uc.cn/1/clouddrive/file/search')) {
      return {
        ok: false,
        status: 500,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ code: 500, message: 'search temporarily unavailable' }),
      };
    }
    if (u.includes('pc-api.uc.cn/1/clouddrive/file/sort')) {
      const parsedUrl = new URL(u);
      const pdir = parsedUrl.searchParams.get('pdir_fid') || '0';
      const treeMap = {
        '0': [
          { fid: 'uc_d1', file_name: 'AI资源合集', dir: true, file_type: 0, size: 0 },
          { fid: 'uc_sys', file_name: '我的备份', dir: true, file_type: 0, size: 0, backup_source: true },
        ],
        uc_d1: [{ fid: 'uc_d2', file_name: 'G-盖伦工具', dir: true, file_type: 0, size: 0 }],
        uc_d2: [{ fid: 'uc_d3', file_name: '短剧工厂专区', dir: true, file_type: 0, size: 0 }],
        uc_d3: [
          { fid: 'uc_hit_dir', file_name: 'MiniMax-H3全自动纯本地短剧工厂', dir: true, file_type: 0, size: 0 },
          { fid: 'uc_hit_file', file_name: 'minimax_v3_guide.pdf', dir: false, file_type: 1, size: 65536 },
        ],
        uc_hit_dir: [{ fid: 'uc_deep_f', file_name: 'MINIMAX_MODEL.bin', dir: false, file_type: 1, size: 1048576 }],
      };
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({ code: 0, data: { list: treeMap[pdir] || [] }, metadata: { _total: (treeMap[pdir] || []).length } }),
      };
    }
    return { ok: false, status: 404, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ message: `unmocked ${u}` }) };
  };

  // Google Drive rclone lsjson --recursive 模拟
  const mockExecFile = async (bin, args = []) => {
    const argv = Array.isArray(args) ? args : [];
    if (argv.includes('version')) return { stdout: 'rclone v1.68.2\n', stderr: '' };
    if (argv.includes('listremotes')) return { stdout: 'gdrive:\n', stderr: '' };
    if (argv.includes('lsjson') && argv.includes('--recursive')) {
      return {
        stdout: JSON.stringify([
          { ID: 'gd_1', Name: 'G-盖伦工具', Path: 'G-盖伦工具', IsDir: true, Size: -1, ModTime: '2026-09-20T09:00:00Z' },
          { ID: 'gd_2', Name: 'MiniMax-H3-Backup.tar.gz', Path: 'G-盖伦工具/MiniMax-H3-Backup.tar.gz', IsDir: false, Size: 8192, ModTime: '2026-09-20T09:10:00Z' },
          { ID: 'gd_3', Name: 'other.txt', Path: 'other.txt', IsDir: false, Size: 10, ModTime: '2026-09-20T09:10:00Z' },
        ]),
        stderr: '',
      };
    }
    throw new Error(`unexpected rclone args: ${argv.join(' ')}`);
  };

  const srv = createPanWorkbenchServer({
    dataDir: tmp,
    httpClient: mockHttpClient,
    execFileFn: mockExecFile,
    startAutoPostTimer: false,
  });
  const { url } = await srv.listen(0, '127.0.0.1');

  try {
    const qkAcc = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克深搜测试号', credential: 'demo_qk=1' });
    const ucAcc = srv.runtime.pool.createAccount({ provider: 'uc', name: 'UC降级BFS测试号', credential: 'demo_uc=1' });
    const bdAcc = srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度深搜测试号', credential: 'BDUSS=demo_bd47; STOKEN=demo_st47' });
    const aliAcc = srv.runtime.pool.createAccount({
      provider: 'aliyun',
      name: '阿里深搜测试号',
      credential: { access_token: 'demo_ali_at47', drive_id: 'drv_47', expires_at_ms: Date.now() + 3600_000 },
    });
    const gdAcc = srv.runtime.pool.createAccount({
      provider: 'google_drive',
      name: 'Google深搜测试号',
      credential: { remote: 'gdrive', rclone_bin: 'rclone' },
    });

    // 1. 夸克原生全盘深搜（大小写不敏感搜 MINIMAX 命中 minimax-h3全自动纯本地短剧工厂 + 完整父路径）
    const qkSearch = await (await fetch(`${url}/api/files/search?accountId=${encodeURIComponent(qkAcc.id)}&query=MINIMAX&limit=50`)).json();
    assert.equal(qkSearch.ok, true);
    assert.equal(qkSearch.provider, 'quark');
    assert.equal(qkSearch.strategy, 'native_search');
    assert.equal(qkSearch.total, 2, '应精准过滤掉不匹配的干扰文件并大小写不敏感命中 2 项');
    const qkHit = qkSearch.entries.find((e) => e.id === 'qk_minimax_dir_47');
    assert.ok(qkHit, '应命中深层文件夹 minimax-h3全自动纯本地短剧工厂');
    assert.equal(qkHit.path, '/G-盖伦工具/minimax-h3全自动纯本地短剧工厂');
    assert.equal(qkHit.parentPath, '/G-盖伦工具');
    assert.equal(qkHit.parentId, 'qk_galen_root_47');
    assert.equal(qkHit.isDir, true);

    // 2. 双前缀 /api/pan-workbench/files/search + UC 原生失败自动优雅降级深层 BFS（4 层嵌套 + 大小写不敏感）
    const ucSearch = await (await fetch(`${url}/api/pan-workbench/files/search?accountId=${encodeURIComponent(ucAcc.id)}&query=minimax&limit=50`)).json();
    assert.equal(ucSearch.ok, true);
    assert.equal(ucSearch.provider, 'uc');
    assert.equal(ucSearch.strategy, 'deep_bfs', 'UC 原生搜索失败后必须自动降级 deep_bfs');
    assert.equal(ucSearch.total, 3, '应穿透 4~5 层目录找到全部 3 项大小写变体命中');
    const ucDirHit = ucSearch.entries.find((e) => e.id === 'uc_hit_dir');
    assert.equal(ucDirHit?.path, '/AI资源合集/G-盖伦工具/短剧工厂专区/MiniMax-H3全自动纯本地短剧工厂');
    assert.equal(ucDirHit?.parentPath, '/AI资源合集/G-盖伦工具/短剧工厂专区');
    assert.ok(ucSearch.entries.some((e) => e.id === 'uc_deep_f' && e.path.endsWith('/MINIMAX_MODEL.bin')), '应支持继续下钻并大小写不敏感匹配全大写文件名');

    // 3. 百度 / 阿里 / Google Drive rclone 原生全盘深搜验证
    const bdSearch = await (await fetch(`${url}/api/files/search?accountId=${encodeURIComponent(bdAcc.id)}&query=minimax`)).json();
    assert.equal(bdSearch.ok, true);
    assert.equal(bdSearch.strategy, 'native_search');
    assert.equal(bdSearch.entries[0]?.path, '/G-盖伦工具/MiniMax-H3短剧工作流.zip');
    assert.equal(bdSearch.entries[0]?.parentPath, '/G-盖伦工具');

    const aliSearch = await (await fetch(`${url}/api/files/search?accountId=${encodeURIComponent(aliAcc.id)}&query=minimax`)).json();
    assert.equal(aliSearch.ok, true);
    assert.equal(aliSearch.strategy, 'native_search');
    assert.equal(aliSearch.entries[0]?.name, 'MiniMax_Audio_Toolkit');

    const gdSearch = await (await fetch(`${url}/api/files/search?accountId=${encodeURIComponent(gdAcc.id)}&query=minimax`)).json();
    assert.equal(gdSearch.ok, true);
    assert.equal(gdSearch.strategy, 'native_search');
    assert.equal(gdSearch.entries.length, 1);
    assert.equal(gdSearch.entries[0]?.path, '/G-盖伦工具/MiniMax-H3-Backup.tar.gz');
    assert.equal(gdSearch.entries[0]?.parentPath, '/G-盖伦工具');

    // 4. 配置默认外部聚合站推送目标，写入老资料 G-盖伦工具（初始 subItems=[]、sizeBytes=0）与已有索引条目
    const pt = await (
      await fetch(`${url}/api/push-targets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '禾杨智绘 · 聚合搜盘',
          preset: 'custom_webhook',
          endpoint: 'https://so.heyangai.test/api/ingest',
          method: 'POST',
          enabled: true,
          isDefault: true,
        }),
      })
    ).json();
    assert.equal(pt.ok, true);

    const legacyItem = srv.runtime.library.createItem({
      title: 'G-盖伦工具',
      sizeBytes: 0,
      subItems: [],
      links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/afa54e569efa', status: 'alive' }],
    });
    const alreadyIndexedItem = srv.runtime.library.createItem({
      title: '已有内层索引合集',
      sizeBytes: 1024 * 1024,
      subItems: ['已存在子项目A'],
      links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/afa54e569efa', status: 'alive' }],
    });

    // 刷新前搜 minimax 查不到 G-盖伦工具
    const beforeLib = await (await fetch(`${url}/api/library?q=minimax`)).json();
    assert.equal(beforeLib.total, 0);

    // 5. 调用 POST /api/pan-workbench/library/refresh-all-index（onlyEmpty=true + syncPushTargets=true）
    const refreshRes = await (
      await fetch(`${url}/api/pan-workbench/library/refresh-all-index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ onlyEmpty: true, syncPushTargets: true }),
      })
    ).json();
    assert.equal(refreshRes.ok, true, `全库刷新应成功: ${JSON.stringify(refreshRes)}`);
    assert.equal(refreshRes.total, 2);
    assert.equal(refreshRes.refreshed, 1, 'onlyEmpty=true 应只刷新尚无内层索引的老条目');
    assert.equal(refreshRes.skipped, 1, '已有内层索引的条目应跳过');
    assert.equal(refreshRes.failed, 0);
    assert.equal(refreshRes.pushed, 1, '刷新出内层索引的条目应自动推送同步聚合站');
    assert.ok(refreshRes.totalSubItems >= 6, `应提取全部子目录与合法安装包，实际: ${refreshRes.totalSubItems}`);

    const updatedGalen = srv.runtime.library.getItem(legacyItem.id);
    assert.equal(updatedGalen.sizeBytes, 125056965113);
    assert.equal(updatedGalen.sizeText, '116.47 GB');
    assert.ok(updatedGalen.subItems.includes('minimax-h3全自动纯本地短剧工厂'));
    assert.ok(updatedGalen.subItems.includes('一键生成短片工具'));
    assert.ok(updatedGalen.subItems.includes('YuE2-3B音乐生成歌曲翻唱整合包'));
    assert.ok(updatedGalen.subItems.includes('冒个泡 AI_2.1.2_x64-setup'), '合法工具安装包 .exe 不应被误判广告过滤');
    assert.equal(updatedGalen.subItems.some((s) => s.includes('扫码进群')), false, '推广广告仍应被过滤');

    // 验证同步推送聚合站的 JSON 载荷带完整 subItems 与 116.47 GB 体积
    assert.equal(pushedPayloads.length, 1);
    assert.equal(pushedPayloads[0].title, 'G-盖伦工具');
    assert.equal(pushedPayloads[0].sizeText, '116.47 GB');
    assert.ok(pushedPayloads[0].subItems.includes('minimax-h3全自动纯本地短剧工厂'));

    // 6. 验证资料库大小写不敏感模糊搜 minimax / MINIMAX 100% 命中 G-盖伦工具
    for (const kw of ['minimax', 'MINIMAX', 'MiniMax']) {
      const libSearch = await (await fetch(`${url}/api/library?q=${encodeURIComponent(kw)}`)).json();
      assert.equal(libSearch.ok, true);
      assert.equal(libSearch.total, 1, `搜索 ${kw} 应命中 G-盖伦工具`);
      assert.equal(libSearch.items[0].id, legacyItem.id);
      assert.equal(libSearch.items[0].matchedSubItem, 'minimax-h3全自动纯本地短剧工厂');
      assert.equal(libSearch.items[0].isCollectionMatch, true);
    }

    // 7. 验证 POST /api/library/refresh-all-index（onlyEmpty=false）刷新全库全部 2 条
    const refreshAllRes = await (
      await fetch(`${url}/api/library/refresh-all-index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ onlyEmpty: false, syncPushTargets: false }),
      })
    ).json();
    assert.equal(refreshAllRes.ok, true);
    assert.equal(refreshAllRes.total, 2);
    assert.equal(refreshAllRes.refreshed, 2);
    assert.equal(refreshAllRes.pushed, 0);
    assert.ok(srv.runtime.library.getItem(alreadyIndexedItem.id).subItems.includes('minimax-h3全自动纯本地短剧工厂'));
  } finally {
    await srv.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {
      // ignore Windows SQLite WAL handle delay
    }
  }
});

test('48. 自动依赖自举器 bootstrap-deps（随包 bin/ 优先探测 + 环境变量注入 + /api/health 节点与版本回报）', async () => {
  const {
    applyBundledBinaryEnv,
    detectDependencies,
    resolveBundledPaths,
  } = await import('../scripts/bootstrap-deps.mjs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'heyang-pan-t48-'));
  const prevEnv = {
    FFMPEG_BIN: process.env.FFMPEG_BIN,
    FFPROBE_BIN: process.env.FFPROBE_BIN,
    RCLONE_BIN: process.env.RCLONE_BIN,
    PATH: process.env.PATH,
  };
  let srv = null;
  try {
    const ext = process.platform === 'win32' ? '.exe' : '';
    const fakeRoot = path.join(tmp, 'portable-root');
    const fakeBin = path.join(fakeRoot, 'bin');
    const fakeData = path.join(fakeRoot, 'data');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(fakeData, { recursive: true });

    const bundledFfmpeg = path.join(fakeBin, `ffmpeg${ext}`);
    const bundledFfprobe = path.join(fakeBin, `ffprobe${ext}`);
    const bundledRclone = path.join(fakeBin, `rclone${ext}`);
    fs.writeFileSync(bundledFfmpeg, 'stub', 'utf8');
    fs.writeFileSync(bundledFfprobe, 'stub', 'utf8');
    fs.writeFileSync(bundledRclone, 'stub', 'utf8');

    delete process.env.FFMPEG_BIN;
    delete process.env.FFPROBE_BIN;
    delete process.env.RCLONE_BIN;

    const bundledPaths = resolveBundledPaths(fakeRoot, fakeData);
    assert.equal(bundledPaths.ffmpeg, bundledFfmpeg);
    assert.equal(bundledPaths.rclone, bundledRclone);

    const mockExecFile = async (bin, args) => {
      const low = String(bin || '').toLowerCase();
      if (low === bundledFfmpeg.toLowerCase()) return { stdout: 'ffmpeg version 7.1.1-bundled-mock\n', stderr: '' };
      if (low === bundledFfprobe.toLowerCase()) return { stdout: 'ffprobe version 7.1.1-bundled-mock\n', stderr: '' };
      if (low === bundledRclone.toLowerCase()) return { stdout: 'rclone v1.76.0\n', stderr: '' };
      throw new Error(`unexpected binary: ${bin} ${args.join(' ')}`);
    };

    const detected = await detectDependencies({
      rootDir: fakeRoot,
      dataDir: fakeData,
      execFileFn: mockExecFile,
    });
    assert.equal(detected.ok, true);
    assert.equal(detected.allOptionalReady, true);
    assert.equal(detected.ffmpeg.source, 'bundled');
    assert.equal(detected.ffmpeg.binary, bundledFfmpeg);
    assert.equal(detected.ffprobe.source, 'bundled');
    assert.equal(detected.rclone.source, 'bundled');
    assert.equal(detected.rclone.version, 'v1.76.0');

    const applied = applyBundledBinaryEnv({ rootDir: fakeRoot, dataDir: fakeData });
    assert.equal(applied.ffmpeg, bundledFfmpeg);
    assert.equal(applied.ffprobe, bundledFfprobe);
    assert.equal(applied.rclone, bundledRclone);
    assert.equal(process.env.FFMPEG_BIN, bundledFfmpeg);
    assert.equal(process.env.RCLONE_BIN, bundledRclone);

    // 验证 /api/health 正确回传 package.json 最新版本号及 tools.node / bundled ffmpeg & rclone
    srv = createPanWorkbenchServer({
      host: '127.0.0.1',
      port: 0,
      repoRoot: fakeRoot,
      dataDir: fakeData,
      execFileFn: mockExecFile,
      seedOfficialSource: false,
    });
    const { url } = await srv.listen();
    const health = await (await fetch(`${url}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.version, '1.2.0');
    assert.equal(health.tools.node.installed, true);
    assert.equal(health.tools.ffmpeg.installed, true);
    assert.equal(health.tools.ffmpeg.binary, bundledFfmpeg);
    assert.equal(health.tools.rclone.installed, true);
    assert.equal(health.tools.rclone.binary, bundledRclone);
  } finally {
    if (srv) await srv.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {}
  }
});

test('49. M3 五处协同补强：扩展网盘域名识别 + 转存元数据透传与去重合并 + 资料库全局去重与CSV防误退 + 01外部导入解析 + MCP check_links/relay_to_pool 契约修复', async () => {
  // === 1. 扩展网盘域名与子域识别 + Base62 大小写敏感 + 移动 #/ 路由保留 ===
  assert.equal(detectNetdiskProvider('https://yun.baidu.com/s/1AbCdEf12?pwd=xy89'), 'baidu');
  assert.equal(detectNetdiskProvider('https://pan.baidu.com/share/link?shareid=123456&uk=987654'), 'baidu');
  assert.equal(detectNetdiskProvider('https://pan.baidu.com/share/link?surl=XyZ987Ab&pwd=ab12'), 'baidu');
  assert.equal(detectNetdiskProvider('https://fast.uc.cn/s/UcAbCd1234?pwd=u123'), 'uc');
  assert.equal(detectNetdiskProvider('https://fast.uc.cn/t/shortdemo'), 'uc');
  assert.equal(detectNetdiskProvider('https://v2.mshare.123pan.cn/s/AbC-1234'), '123pan');
  assert.equal(detectNetdiskProvider('https://www.123592.com/s/XyZ-5678'), '123pan');
  assert.equal(detectNetdiskProvider('https://www.ilanzou.com/s/LzAbCd12'), 'lanzou');
  assert.equal(detectNetdiskProvider('https://www.feijipan.com/s/FjAbCd12'), 'feijipan');

  const parsedYunBaidu = parseShareUrlMultiDisk('https://yun.baidu.com/s/1AbCdEf12?pwd=xy89');
  assert.equal(parsedYunBaidu.provider, 'baidu');
  assert.equal(parsedYunBaidu.ok, true);
  assert.equal(parsedYunBaidu.surl, 'AbCdEf12');
  assert.equal(parsedYunBaidu.passcode, 'xy89');

  const parsedFastUc = parseShareUrlMultiDisk('https://fast.uc.cn/s/UcAbCd1234?pwd=u123');
  assert.equal(parsedFastUc.provider, 'uc');
  assert.equal(parsedFastUc.ok, true);
  assert.equal(parsedFastUc.pwdId, 'UcAbCd1234');
  assert.equal(parsedFastUc.passcode, 'u123');

  // 确认 feijipan 已归入扩展测活矩阵，并支持免登测活；fast.uc.cn / pan.baidu.com/share/link 测活不误杀
  const fjMeta = PROVIDER_MATRIX.find((p) => p.id === 'feijipan');
  assert.ok(fjMeta, 'PROVIDER_MATRIX 应包含 feijipan 扩展盘定义');
  assert.equal(fjMeta.group, 'extended_probe');
  assert.deepEqual(fjMeta.capabilities, ['link_check_only']);

  const fjProbe = await probeShareLinkMultiDisk('https://www.feijipan.com/s/FjAbCd12', {
    httpClient: async () => mockJsonRes('<html><title>小飞机分享文件</title></html>', 200),
  });
  assert.equal(fjProbe.provider, 'feijipan');
  assert.equal(fjProbe.status, 'alive');

  const ucFastProbe = await probeShareLinkMultiDisk('https://fast.uc.cn/s/UcAbCd1234', {
    httpClient: async () => mockJsonRes({ code: 0, data: { stoken: 'uc_tok_ok', title: 'UC快链测试' } }, 200),
  });
  assert.equal(ucFastProbe.provider, 'uc');
  assert.equal(ucFastProbe.status, 'alive');

  const ucFastShortProbe = await probeShareLinkMultiDisk('https://fast.uc.cn/t/shortdemo', {
    httpClient: async () => mockJsonRes('<html><title>UC分享</title></html>', 200),
  });
  assert.equal(ucFastShortProbe.provider, 'uc');
  assert.equal(ucFastShortProbe.status, 'alive');

  const bdLinkProbe = await probeShareLinkMultiDisk('https://pan.baidu.com/share/link?shareid=123456&uk=987654', {
    httpClient: async () => mockJsonRes('<html><title>百度网盘分享</title></html>', 200),
  });
  assert.equal(bdLinkProbe.provider, 'baidu');
  assert.equal(bdLinkProbe.status, 'alive');

  // 规范化 URL：仅小写 scheme/host，严保 Base62 大小写 + 移动 #/ 路由
  assert.equal(
    canonicalizeShareUrl('https://PAN.QUARK.CN/s/AbCdEf12/?pwd=1234#提取码:1234'),
    'https://pan.quark.cn/s/AbCdEf12?pwd=1234'
  );
  assert.equal(
    canonicalizeShareUrl('https://YUN.139.COM/shareweb/#/w/i/2i5AbCdE#密码:8899'),
    'https://yun.139.com/shareweb/#/w/i/2i5AbCdE'
  );
  const keysUpper = new Set(buildShareDedupeKeys('https://pan.quark.cn/s/AbCdEf12'));
  const keysLower = new Set(buildShareDedupeKeys('https://pan.quark.cn/s/abcdef12'));
  assert.equal([...keysUpper].some((k) => keysLower.has(k)), false, 'Base62 大小写不同严禁误判重复');
  const keysYunBd = new Set(buildShareDedupeKeys('https://yun.baidu.com/s/1AbCdEf12?pwd=xy89'));
  const keysInitBd = new Set(buildShareDedupeKeys('https://pan.baidu.com/share/init?surl=AbCdEf12'));
  assert.equal([...keysYunBd].some((k) => keysInitBd.has(k)), true, '同百度分享码应生成一致去重键');

  // === 2 & 3 & 5. 启动隔离服务，端到端校验转存去重合并、资料库批量去重与 CSV 修复、MCP 工具修复 ===
  const tmp = makeTempDir('heyang-t49-m3-');
  const prevPanPort = process.env.PAN_PORT;
  const prevPanHost = process.env.PAN_HOST;
  const prevPanToken = process.env.PAN_ACCESS_TOKEN;
  const probeCalls = [];
  let quarkShareSeq = 0;
  let baiduShareSeq = 0;

  const mockHttpClient = async (reqUrl, opts = {}) => {
    const u = String(reqUrl || '');
    probeCalls.push({ url: u, method: opts.method || 'GET', body: opts.body || '' });
    if (u.includes('drive-pc.quark.cn/1/clouddrive/share/sharepage/token')) {
      return mockJsonRes({ code: 0, data: { stoken: 'qk_stoken_49', title: 'M3测活资源' } }, 200);
    }
    if (u.includes('drive-pc.quark.cn/1/clouddrive/share/sharepage/detail')) {
      return mockJsonRes({ code: 0, data: { share: { status: 1, title: 'M3测活资源', size: 1024 * 1024 }, list: [{ fid: 'f1', file_name: 'demo.pdf', size: 1024 * 1024 }] } }, 200);
    }
    if (u.includes('pan.baidu.com/share/list')) {
      return mockJsonRes({ errno: 0, title: 'M3百度测活资源', list: [{ server_filename: 'doc.zip', size: 2048 }] }, 200);
    }
    return mockJsonRes('<html><title>OK</title></html>', 200);
  };

  const srv = createPanWorkbenchServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: tmp,
    seedOfficialSource: false,
    httpClient: mockHttpClient,
    providerFactory: ({ account }) => {
      if (account.provider === 'quark') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total_capacity: 6e12, use_capacity: 1e12, free_capacity: 5e12 };
          },
          async ensureDir({ dirName }) {
            return { ok: true, fid: `dir_${dirName.replace(/\W+/g, '_')}`, file_name: dirName };
          },
          async transferShareUrl({ shareUrl }) {
            return { ok: true, share_title: '转存测试资料', saved_fids: ['qf_49_1'], source_fids: ['qf_src_49'], shareUrl };
          },
          async listSavedFiles() {
            return {
              ok: true,
              files: [{ fid: 'qf_49_1', file_name: 'handbook.pdf', relPath: 'handbook.pdf', size: 512 }],
              totalBytes: 512,
            };
          },
          async downloadFileToLocal(fid, localPath) {
            fs.mkdirSync(path.dirname(localPath), { recursive: true });
            fs.writeFileSync(localPath, 'heyang m3 bridge test payload');
            return { ok: true, localPath, size: 29 };
          },
          async createShareLink({ title }) {
            quarkShareSeq += 1;
            return { ok: true, share_url: `https://pan.quark.cn/s/MyRelayQk49_${quarkShareSeq}`, passcode: 'qk49', title };
          },
          async deleteFiles({ fids }) {
            return { ok: true, deleted_fids: fids || [] };
          },
        };
      }
      if (account.provider === 'baidu') {
        return {
          async checkAuthAndQuota() {
            return { ok: true, total: 5e12, used: 1e12, free: 4e12 };
          },
          async uploadLocalFile({ localPath }) {
            return { ok: true, verified: true, fs_id: 'bd_49_1', fid: 'bd_49_1', file_name: path.basename(localPath), size: 29 };
          },
          async createShareLink() {
            baiduShareSeq += 1;
            return { ok: true, share_url: `https://pan.baidu.com/s/1MyRelayBd49_${baiduShareSeq}`, passcode: 'bd49' };
          },
        };
      }
      return null;
    },
  });

  try {
    const { url, port } = await srv.listen(0, '127.0.0.1');
    srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克M3号', credential: 'demo_quark_cookie=fake_m3' });
    srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度M3号', credential: 'BDUSS=demo_fake_bduss_m3' });

    // --- 2A. 批量转存透传 tags / aliases / summary / meta（含来源信息） ---
    const relay1 = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          saveToLibrary: true,
          targetProviders: ['quark'],
          items: [
            {
              title: '情报局精选自动化工具箱',
              shareUrl: 'https://PAN.QUARK.CN/s/SrcRelayCaseA',
              provider: 'quark',
              tags: ['AI工具', '高转化'],
              aliases: ['智能效率箱'],
              summary: '来源情报局自动化工具合集',
              source: '情报局金库',
              meta: { origin: 'intel-bureau', intelLinkId: 'lnk_901' },
            },
          ],
        }),
      })
    ).json();
    assert.equal(relay1.ok, true);
    const createdLibItem = relay1.results[0].libraryItem;
    assert.ok(createdLibItem?.id);
    assert.deepEqual(createdLibItem.tags, ['AI工具', '高转化']);
    assert.deepEqual(createdLibItem.aliases, ['智能效率箱']);
    assert.equal(createdLibItem.summary, '来源情报局自动化工具合集');
    assert.equal(createdLibItem.meta.origin, 'intel-bureau');
    assert.equal(createdLibItem.meta.intelLinkId, 'lnk_901');
    assert.equal(createdLibItem.meta.source, '情报局金库');
    assert.equal(createdLibItem.meta.sourceShareUrl, 'https://pan.quark.cn/s/SrcRelayCaseA');

    // --- 2B. 单条同规范化源链再次转存到百度，必须复用原条目合并链接与元数据，绝不重复建脏条目 ---
    const relay2 = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          saveToLibrary: true,
          title: '情报局精选自动化工具箱',
          shareUrl: 'https://pan.quark.cn/s/SrcRelayCaseA?pwd=9988',
          provider: 'quark',
          targetProviders: ['baidu'],
          tags: ['补链新增'],
          aliases: ['双盘工具箱'],
          meta: { batchNo: 2 },
        }),
      })
    ).json();
    assert.equal(relay2.ok, true);
    assert.equal(relay2.libraryAction, 'merged');
    assert.equal(relay2.libraryItem.id, createdLibItem.id, '同规范化源链二次转存必须复用原资料库条目');
    assert.deepEqual(relay2.libraryItem.providers.sort(), ['baidu', 'quark']);
    assert.ok(relay2.libraryItem.tags.includes('AI工具') && relay2.libraryItem.tags.includes('补链新增'));
    assert.ok(relay2.libraryItem.aliases.includes('智能效率箱') && relay2.libraryItem.aliases.includes('双盘工具箱'));
    assert.equal(relay2.libraryItem.meta.intelLinkId, 'lnk_901');
    assert.equal(relay2.libraryItem.meta.batchNo, 2);

    // --- 2C. Base62 大小写不同的源链必须独立建新条目，绝不误合并 ---
    const relay3 = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          saveToLibrary: true,
          title: '小写分享码独立资源',
          shareUrl: 'https://pan.quark.cn/s/srcrelaycasea',
          provider: 'quark',
          targetProviders: ['quark'],
        }),
      })
    ).json();
    assert.equal(relay3.ok, true);
    assert.notEqual(relay3.libraryItem.id, createdLibItem.id);
    assert.equal(srv.runtime.library.listItems({ limit: 50 }).total, 2);

    // --- 3A. CSV 自动识别修复：首行标准表头时，summary 含「链接：」绝不误退回纯文本 ---
    const csvWithColon = [
      'title,share_url,passcode,provider,category,tags,aliases,summary,source_group,license_grade,discovered_at',
      '"AI 实战手册","https://PAN.QUARK.CN/s/CsvCase01","c123","quark","ai_tools","教程|AI","手册别名","群聊整理链接：完整无删减版，含源码","开源实战群","green","2026-12-09T10:00:00+08:00"',
    ].join('\n');
    const csvImp = srv.runtime.library.importBatch({ format: 'auto', content: csvWithColon });
    assert.equal(csvImp.ok, true);
    assert.equal(csvImp.added, 1);
    assert.equal(csvImp.merged, 0);
    assert.equal(csvImp.skipped, 0);
    assert.equal(csvImp.items[0].title, 'AI 实战手册');
    assert.equal(csvImp.items[0].summary, '群聊整理链接：完整无删减版，含源码');
    assert.deepEqual(csvImp.items[0].tags, ['教程', 'AI']);
    assert.equal(csvImp.items[0].meta.sourceGroup, '开源实战群');
    assert.equal(csvImp.items[0].meta.licenseGrade, 'green');
    assert.equal(csvImp.items[0].links[0].shareUrl, 'https://pan.quark.cn/s/CsvCase01');
    assert.equal(csvImp.items[0].links[0].passcode, 'c123');

    // --- 3B. importBatch 全局去重合并 + Base62 大小写敏感 + 移动 #/ 保留 + 精确 { added, merged, skipped } ---
    const batch1 = srv.runtime.library.importBatch({
      items: [
        {
          title: '合并主条目',
          links: [{ shareUrl: 'https://PAN.QUARK.CN/s/MixCase99' }],
        },
        {
          title: '移动 SPA 路由条目',
          links: [{ shareUrl: 'https://YUN.139.COM/shareweb/#/w/i/2i5MixCase' }],
        },
      ],
    });
    assert.equal(batch1.added, 2);
    assert.equal(batch1.merged, 0);
    assert.equal(batch1.skipped, 0);
    const mergeBaseId = batch1.items[0].id;

    const batch2 = srv.runtime.library.importBatch({
      items: [
        {
          // 同规范化 URL（仅 host 大小写差异），补全 passcode、summary、合并 tags/aliases 与新增百度链 -> merged
          title: '合并主条目(重复)',
          tags: ['新增标签'],
          aliases: ['主条目别名'],
          summary: '补全后的简介',
          links: [
            { shareUrl: 'https://pan.quark.cn/s/MixCase99?pwd=m999' },
            { shareUrl: 'https://yun.baidu.com/s/1BdBackup99?pwd=b888' },
          ],
        },
        {
          // 移动云盘完全相同无任何新增字段 -> skipped
          title: '移动 SPA 路由条目',
          links: [{ shareUrl: 'https://yun.139.com/shareweb/#/w/i/2i5MixCase' }],
        },
        {
          // 夸克 Base62 大小写不同 -> added
          title: '夸克小写独立条目',
          links: [{ shareUrl: 'https://pan.quark.cn/s/mixcase99' }],
        },
        {
          // 移动 #/ 路由 Base62 大小写不同 -> added
          title: '移动小写独立条目',
          links: [{ shareUrl: 'https://yun.139.com/shareweb/#/w/i/2i5mixcase' }],
        },
      ],
    });
    assert.equal(batch2.added, 2, 'Base62 大小写不同的两条应作为新条目 added');
    assert.equal(batch2.merged, 1, '带增量元数据的重复链接应计入 merged');
    assert.equal(batch2.skipped, 1, '完全无增量的重复链接应计入 skipped');

    const mergedDoc = srv.runtime.library.getItem(mergeBaseId);
    assert.equal(mergedDoc.summary, '补全后的简介');
    assert.deepEqual(mergedDoc.tags, ['新增标签']);
    assert.deepEqual(mergedDoc.aliases, ['主条目别名']);
    assert.equal(mergedDoc.links.length, 2);
    const qkLink = mergedDoc.links.find((l) => l.provider === 'quark');
    assert.equal(qkLink.passcode, 'm999', '重复链接合并时应自动补全缺失的提取码');

    // --- 4. 前端外部网盘链解析器 (web/js/external-import.js) + 01 视图入口校验 ---
    const { parseExternalLinksInput } = await import('../web/js/external-import.js');
    const manifestJson = JSON.stringify({
      schema: 'intel-bureau-netdisk-manifest/v1',
      items: [
        { title: '百度云老域', shareUrl: 'https://yun.baidu.com/s/1AbCdEf12', passcode: 'bd12', tags: ['开发'], sourceGroup: '开源技术群', licenseGrade: 'green', mentionCount: 5, discoveredAt: '2026-12-09T10:00:00+08:00' },
        { title: 'UC 快链', share_url: 'https://fast.uc.cn/s/UcAbCd1234', passcode: 'uc12' },
        { title: '移动 SPA', share_url: 'https://YUN.139.COM/shareweb/#/w/i/2i5AbCdE' },
        { title: '移动小写不同链', share_url: 'https://yun.139.com/shareweb/#/w/i/2i5abcde' },
        { title: '123镜像子域', share_url: 'https://v2.mshare.123pan.cn/s/AbC-1234' },
        { title: '123新域', share_url: 'https://www.123592.com/s/XyZ-5678' },
        { title: '蓝奏新域', share_url: 'https://www.ilanzou.com/s/LzAbCd12' },
        { title: '小飞机扩展', share_url: 'https://www.feijipan.com/s/FjAbCd12' },
      ],
    });
    const parsedManifest = parseExternalLinksInput(manifestJson, 'auto');
    assert.equal(parsedManifest.ok, true);
    assert.equal(parsedManifest.manifestSchema, 'intel-bureau-netdisk-manifest/v1');
    assert.equal(parsedManifest.items.length, 8);
    assert.equal(parsedManifest.coreCount, 4, '百度/UC/2条移动应标注为核心盘可转存');
    assert.equal(parsedManifest.extendedCount, 4, '123×2/蓝奏/小飞机应标注为扩展盘仅测活');
    assert.equal(parsedManifest.items[0].source, '开源技术群');
    assert.equal(parsedManifest.items[0].meta.licenseGrade, 'green');
    assert.equal(parsedManifest.items[0].meta.mentionCount, 5);
    assert.equal(parsedManifest.items.find((x) => x.title === '移动 SPA').url, 'https://yun.139.com/shareweb/#/w/i/2i5AbCdE');

    const parsedCsvFront = parseExternalLinksInput(csvWithColon, 'auto');
    assert.equal(parsedCsvFront.ok, true);
    assert.equal(parsedCsvFront.detectedFormat, 'csv');
    assert.equal(parsedCsvFront.items[0].title, 'AI 实战手册');
    assert.equal(parsedCsvFront.items[0].source, '开源实战群');
    assert.equal(parsedCsvFront.items[0].meta.licenseGrade, 'green');
    assert.equal(parsedCsvFront.items[0].summary, '群聊整理链接：完整无删减版，含源码');

    const discoverSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/js/views/discover.js'), 'utf8');
    assert.ok(discoverSrc.includes('import-external'), '01 工作舱应暴露批量导入外部网盘链入口');
    assert.ok(discoverSrc.includes("post('/discover/check-links'") && discoverSrc.includes("post('/discover/relay'"));

    // --- 5. MCP check_links（字符串 + {url, passcode} 混排无 [object Object]）与 relay_to_pool（async 透传） ---
    process.env.PAN_HOST = '127.0.0.1';
    process.env.PAN_PORT = String(port);
    delete process.env.PAN_ACCESS_TOKEN;

    const mcpTools = buildMcpTools();
    const checkTool = mcpTools.find((t) => t.name === 'check_links');
    const relayTool = mcpTools.find((t) => t.name === 'relay_to_pool');
    assert.ok(checkTool && relayTool);

    probeCalls.length = 0;
    const mcpCheckRes = await checkTool.execute({
      links: [
        'https://pan.quark.cn/s/McpStr01',
        { url: 'https://pan.baidu.com/s/1McpObj02', passcode: 'bd99' },
      ],
    });
    const checkList = mcpCheckRes.structuredContent?.results || [];
    assert.equal(checkList.length, 2);
    assert.equal(checkList.some((r) => String(r.url).includes('[object Object]')), false, '严禁将对象 .map(String) 成 [object Object]');
    assert.equal(checkList[0].url, 'https://pan.quark.cn/s/McpStr01');
    assert.equal(checkList[0].status, 'alive');
    assert.equal(checkList[1].url, 'https://pan.baidu.com/s/1McpObj02');
    assert.equal(checkList[1].passcode, 'bd99');
    assert.equal(checkList[1].status, 'alive');

    // 5B. relay_to_pool 多条批量默认 async=true 返回 taskId
    const mcpBatchRelay = await relayTool.execute({
      targetProviders: ['quark'],
      items: [
        { title: 'MCP批量1', shareUrl: 'https://pan.quark.cn/s/McpBatch01' },
        { title: 'MCP批量2', shareUrl: 'https://pan.quark.cn/s/McpBatch02' },
      ],
    });
    assert.equal(mcpBatchRelay.structuredContent.ok, true);
    assert.equal(mcpBatchRelay.structuredContent.queued, true, 'items.length > 1 默认走异步队列');
    assert.ok(mcpBatchRelay.structuredContent.taskId, '异步返回应带 taskId');

    // 5C. relay_to_pool 单条显式传 async=true 走异步队列返回 taskId
    const mcpSingleAsync = await relayTool.execute({
      shareUrl: 'https://pan.quark.cn/s/McpSingleAsync01',
      title: 'MCP单条异步',
      targetProviders: ['quark'],
      async: true,
    });
    assert.equal(mcpSingleAsync.structuredContent.ok, true);
    assert.equal(mcpSingleAsync.structuredContent.queued, true);
    assert.ok(mcpSingleAsync.structuredContent.taskId);

    // 5D. relay_to_pool 单条默认同步兼容
    const mcpSingleSync = await relayTool.execute({
      shareUrl: 'https://pan.quark.cn/s/McpSingleSync01',
      title: 'MCP单条同步',
      targetProviders: ['quark'],
    });
    assert.equal(mcpSingleSync.structuredContent.ok, true);
    assert.notEqual(mcpSingleSync.structuredContent.queued, true, '单条未传 async 时应保持同步兼容');
  } finally {
    if (prevPanPort === undefined) delete process.env.PAN_PORT;
    else process.env.PAN_PORT = prevPanPort;
    if (prevPanHost === undefined) delete process.env.PAN_HOST;
    else process.env.PAN_HOST = prevPanHost;
    if (prevPanToken === undefined) delete process.env.PAN_ACCESS_TOKEN;
    else process.env.PAN_ACCESS_TOKEN = prevPanToken;
    await srv.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
    } catch {}
  }
});

test('50. 自有网盘跨盘枚举零回退、迅雷/GoogleDrive 分页过滤与 listTargetDirExistingMap 防重', async () => {
  // 50A. 迅雷驱动 listDir next_page_token 透传与 listSavedFiles 完整分页 + phase 过滤
  const xlPageCalls = [];
  const xlClient = new XunleiPanHttpProvider({
    accessToken: 'demo_xl_access_50',
    httpClient: async (url) => {
      const u = new URL(String(url));
      const token = u.searchParams.get('page_token') || '';
      xlPageCalls.push({ path: u.pathname, token });
      if (!token) {
        return mockJsonRes({
          files: [
            { id: 'xl_done_1', parent_id: 'xl_dir', kind: 'drive#file', name: '第一页完成.mp4', size: 1024, phase: 'PHASE_TYPE_COMPLETE' },
            { id: 'xl_downloading', parent_id: 'xl_dir', kind: 'drive#file', name: '离线下载中.mp4', size: 2048, phase: 'PHASE_TYPE_RUNNING' },
          ],
          next_page_token: 'xl_tok_2',
        });
      }
      return mockJsonRes({
        files: [
          { id: 'xl_done_2', parent_id: 'xl_dir', kind: 'drive#file', name: '第二页完成.pdf', size: 512, phase: 'PHASE_TYPE_COMPLETE' },
        ],
        next_page_token: '',
      });
    },
  });
  const xlDirRes = await xlClient.listDir({ parentId: 'xl_dir', limit: 2 });
  assert.equal(xlDirRes.ok, true);
  assert.equal(xlDirRes.next_page_token, 'xl_tok_2');
  assert.equal(xlDirRes.files[0].phase, 'PHASE_TYPE_COMPLETE');

  const xlSaved = await xlClient.listSavedFiles({ parentId: 'xl_dir' });
  assert.equal(xlSaved.ok, true);
  assert.deepEqual(
    xlSaved.files.map((f) => f.file_name),
    ['第一页完成.mp4', '第二页完成.pdf'],
    '迅雷 listSavedFiles 应通过 next_page_token 翻页并过滤未完成 phase'
  );

  // 50B. Google Drive 原生 listDir nextPageToken/mimeType 与 createShareLink share_url + rclone 下载回退
  const gdClient = new GoogleDriveColdBackupProvider({
    credential: {
      authMode: 'oauth2',
      client_id: 'demo_cid.apps.googleusercontent.com',
      client_secret: 'demo_csec_50',
      refresh_token: 'demo_google_refresh_token_50',
      access_token: 'demo_fake_gd_access_token_50',
      expires_at_ms: Date.now() + 3600_000,
    },
    httpClient: async (url, init = {}) => {
      const u = new URL(String(url));
      if (u.hostname === 'oauth2.googleapis.com') {
        return mockJsonRes({ access_token: 'demo_fake_gd_access_token_50', expires_in: 3600 });
      }
      if (u.hostname === 'www.googleapis.com' && u.pathname === '/drive/v3/files' && (!init.method || init.method === 'GET')) {
        const pt = u.searchParams.get('pageToken') || '';
        if (!pt) {
          return mockJsonRes({
            nextPageToken: 'gd_p2',
            files: [
              { id: 'gd_doc_1', name: '在线文档不可直下', mimeType: 'application/vnd.google-apps.document', size: '0' },
              { id: 'gd_bin_1', name: '素材包.zip', mimeType: 'application/zip', size: '4096' },
            ],
          });
        }
        return mockJsonRes({
          files: [{ id: 'gd_bin_2', name: '第二页镜像.iso', mimeType: 'application/octet-stream', size: '8192' }],
        });
      }
      if (u.pathname.includes('/permissions')) {
        return mockJsonRes({ id: 'perm_anyone', role: 'reader', type: 'anyone' });
      }
      if (u.pathname === '/drive/v3/files/gd_bin_1') {
        return mockJsonRes({ id: 'gd_bin_1', name: '素材包.zip', webViewLink: 'https://drive.google.com/file/d/gd_bin_1/view?usp=drivesdk' });
      }
      return mockJsonRes({});
    },
  });
  const gdPage1 = await gdClient.listDir({ parentId: 'gd_folder', pageSize: 10 });
  assert.equal(gdPage1.ok, true);
  assert.equal(gdPage1.nextPageToken, 'gd_p2');
  assert.equal(gdPage1.files[0].mimeType, 'application/vnd.google-apps.document');
  const gdPage2 = await gdClient.listDir({ parentId: 'gd_folder', pageToken: gdPage1.nextPageToken, pageSize: 10 });
  assert.equal(gdPage2.ok, true);
  assert.equal(gdPage2.files[0].file_name, '第二页镜像.iso');
  const gdShare = await gdClient.createShareLink({ fids: ['gd_bin_1'], title: '素材包.zip' });
  assert.equal(gdShare.ok, true);
  assert.equal(gdShare.share_url, 'https://drive.google.com/file/d/gd_bin_1/view?usp=drivesdk&hl=zh-CN');
  assert.equal(gdShare.shareUrl, gdShare.share_url);

  // 50C. enumerateOwnedEntries：零回退（空目录绝不扫根目录）、祖先折叠去重、系统保护剔除、百度字段、Google Docs 跳过告警、迅雷未完成剔除
  const tmp = makeTempDir('heyang-enum-50-');
  const db = new PanDatabase({ dataDir: tmp });
  const vault = new CredentialVault({ dataDir: tmp });
  try {
    const listedRootCounts = new Map();
    const listSavedCalled = [];
    const customAdapters = new Map();
    const pool = new AccountPoolManager({
      db,
      vault,
      providerFactory: ({ account }) => customAdapters.get(account.id) || null,
    });

    const accEmptyQk = pool.createAccount({ provider: 'quark', name: '夸克空目录测试号', credential: 'demo_qk=50' });
    customAdapters.set(accEmptyQk.id, {
      async listSavedFiles() {
        listSavedCalled.push('quark_empty');
        throw new Error('BUG: enumerateOwnedEntries 严禁调用 listSavedFiles!');
      },
      async listDir({ pdirFid }) {
        listedRootCounts.set(pdirFid, (listedRootCounts.get(pdirFid) || 0) + 1);
        if (pdirFid === '0') {
          return { ok: true, total: 1, files: [{ fid: 'unrelated_root_secret', file_name: '整盘私密电影.mkv', size: 9e9, dir: false }] };
        }
        if (pdirFid === 'empty_dir_1') {
          return { ok: true, total: 0, files: [] };
        }
        if (pdirFid === 'parent_dir_1') {
          return {
            ok: true,
            total: 2,
            files: [
              { fid: 'child_sub_dir', file_name: '子目录', dir: true, pdir_fid: 'parent_dir_1' },
              { fid: 'child_in_parent', file_name: '资料A.pdf', dir: false, size: 100, pdir_fid: 'parent_dir_1' },
            ],
          };
        }
        if (pdirFid === 'child_sub_dir') {
          return {
            ok: true,
            total: 1,
            files: [{ fid: 'deep_file_1', file_name: '内层讲义.docx', dir: false, size: 200, pdir_fid: 'child_sub_dir' }],
          };
        }
        return { ok: true, total: 0, files: [] };
      },
    });

    const fm = new CloudFileManager({ db, pool });

    // 空目录绝不回退扫描父目录或根目录 '0'
    const emptyRes = await fm.enumerateOwnedEntries({
      accountId: accEmptyQk.id,
      items: [{ fid: 'empty_dir_1', name: '新建空文件夹', isDir: true, path: '/新建空文件夹' }],
    });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.files.length, 0);
    assert.deepEqual(emptyRes.emptyDirsSkipped, ['新建空文件夹']);
    assert.equal(listedRootCounts.get('0') || 0, 0, '空目录绝对禁止回退扫描根目录 0');
    assert.equal(listSavedCalled.length, 0);

    // 乱序传入子文件 + 父目录（仅靠 fid 拓扑，且故意先传子文件再传父目录）+ 系统保护目录
    const collapseRes = await fm.enumerateOwnedEntries({
      accountId: accEmptyQk.id,
      items: [
        { fid: 'deep_file_1', name: '内层讲义.docx', isDir: false, sizeBytes: 200 },
        { fid: 'parent_dir_1', name: '课程总目录', isDir: true, path: '/课程总目录' },
        { fid: 'sys_recycle', name: '来自：分享保存', isDir: true, systemProtected: true, path: '/来自：分享保存' },
      ],
    });
    assert.equal(collapseRes.ok, true);
    assert.equal(collapseRes.files.length, 2, '同时勾选父目录与深层子文件应折叠去重且跳过系统目录');
    assert.deepEqual(
      collapseRes.files.map((x) => `${x.fid}:${x.relativePath}`).sort(),
      ['deep_file_1:课程总目录/子目录/内层讲义.docx', 'child_in_parent:课程总目录/资料A.pdf'].sort()
    );
    assert.equal(collapseRes.skippedProtectedCount, 1);

    // 百度完整保留 { fs_id, fid, path, file_name, size }
    const accBd = pool.createAccount({ provider: 'baidu', name: '百度枚举号', credential: 'BDUSS=demo_fake_bd_50' });
    customAdapters.set(accBd.id, {
      async listDir({ dir, page }) {
        if (dir === '/资料目录' && page === 1) {
          return {
            ok: true,
            files: [
              { fs_id: 9001, fid: '9001', path: '/资料目录/手册.pdf', file_name: '手册.pdf', size: 1234, dir: false },
            ],
          };
        }
        return { ok: true, files: [] };
      },
    });
    const bdRes = await fm.enumerateOwnedEntries({
      accountId: accBd.id,
      items: [{ fid: '9000', fsId: '9000', path: '/资料目录', name: '资料目录', isDir: true }],
    });
    assert.equal(bdRes.ok, true);
    assert.equal(bdRes.files.length, 1);
    assert.equal(bdRes.files[0].fs_id, 9001);
    assert.equal(bdRes.files[0].fid, '9001');
    assert.equal(bdRes.files[0].path, '/资料目录/手册.pdf');
    assert.equal(bdRes.files[0].file_name, '手册.pdf');
    assert.equal(bdRes.files[0].size, 1234);

    // Google Drive 多页 + 过滤 application/vnd.google-apps.* 并汇总 warning
    const accGd = pool.createAccount({ provider: 'google_drive', name: 'GD枚举号', credential: 'demo_fake_gd_50' });
    customAdapters.set(accGd.id, gdClient);
    const gdEnumRes = await fm.enumerateOwnedEntries({
      accountId: accGd.id,
      items: [{ fid: 'gd_folder', name: 'GD合集', isDir: true, path: '/GD合集' }],
    });
    assert.equal(gdEnumRes.ok, true);
    assert.deepEqual(gdEnumRes.files.map((x) => x.file_name), ['素材包.zip', '第二页镜像.iso']);
    assert.ok(gdEnumRes.warnings.some((w) => w.includes('在线文档不可直下')), '应把被跳过的 Google Docs 条目汇总进 warning');

    // 迅雷过滤未完成离线 phase
    const accXl = pool.createAccount({ provider: 'xunlei', name: '迅雷枚举号', credential: 'demo_xl_50' });
    customAdapters.set(accXl.id, xlClient);
    const xlEnumRes = await fm.enumerateOwnedEntries({
      accountId: accXl.id,
      items: [{ fid: 'xl_dir', name: '迅雷合集', isDir: true, path: '/迅雷合集' }],
    });
    assert.equal(xlEnumRes.ok, true);
    assert.deepEqual(xlEnumRes.files.map((x) => x.file_name), ['第一页完成.mp4', '第二页完成.pdf']);
    assert.ok(xlEnumRes.warnings.some((w) => w.includes('离线下载中.mp4')), '应过滤迅雷未完成离线文件并输出告警');

    // 50D. rclone DIRECT_URL_UNSUPPORTED 回退 downloadFileToLocal + listTargetDirExistingMap 分页防重
    const rcloneSrcAcc = pool.createAccount({ provider: 'google_drive', name: 'GD rclone 源', credential: 'demo_gd_rclone_50' });
    const targetXlAcc = pool.createAccount({ provider: 'xunlei', name: '迅雷分页防重目标', credential: 'demo_xl_target_50' });
    let rcloneDownloadLocalCalls = 0;
    const xlUploadedNames = [];
    const xlListCalls = [];
    customAdapters.set(rcloneSrcAcc.id, {
      async listDir() {
        return {
          ok: true,
          files: [
            { id: 'gd_rc_1', fid: 'gd_rc_1', name: '新文件要传.zip', mimeType: 'application/zip', size: 17, dir: false },
            { id: 'gd_rc_2', fid: 'gd_rc_2', name: '已传第2页文件.zip', mimeType: 'application/zip', size: 17, dir: false },
          ],
        };
      },
      async getDownloadUrl() {
        return { ok: false, code: 'DIRECT_URL_UNSUPPORTED', message: 'rclone mode uses local fallback' };
      },
      async downloadFileToLocal(fid, localPath) {
        rcloneDownloadLocalCalls += 1;
        fs.mkdirSync(path.dirname(localPath), { recursive: true });
        fs.writeFileSync(localPath, 'rclone_demo_17byt');
        return { ok: true, localPath, size: 17 };
      },
    });
    customAdapters.set(targetXlAcc.id, {
      async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, used_size: 1e12, free_capacity: 4e12 }; },
      async ensureDir({ dirName }) { return { ok: true, fid: `xl_d_${dirName}` }; },
      async listDir({ pageToken }) {
        xlListCalls.push(pageToken || '');
        if (!pageToken) {
          return {
            ok: true,
            files: [{ fid: 'p1_other', file_name: '其他文件.txt', size: 10, phase: 'PHASE_TYPE_COMPLETE', dir: false }],
            next_page_token: 'xl_target_p2',
          };
        }
        return {
          ok: true,
          files: [{ fid: 'p2_dup', file_name: '已传第2页文件.zip', size: 17, phase: 'PHASE_TYPE_COMPLETE', dir: false }],
          next_page_token: '',
        };
      },
      async uploadLocalFile({ localPath }) {
        const bn = path.basename(localPath);
        xlUploadedNames.push(bn);
        return { ok: true, verified: true, fid: `xl_up_${xlUploadedNames.length}`, file_name: bn, size: 17 };
      },
    });

    const bridge = new CrossDiskBridgeEngine({ db, pool, fileManager: fm, tempDir: path.join(tmp, 'bridge-tmp') });
    const rcloneBridgeRes = await bridge.bridgeOwnedEntriesToTargets({
      sourceAccountId: rcloneSrcAcc.id,
      items: [
        { fid: 'gd_rc_1', name: '新文件要传.zip', isDir: false, sizeBytes: 17, mimeType: 'application/zip' },
        { fid: 'gd_rc_2', name: '已传第2页文件.zip', isDir: false, sizeBytes: 17, mimeType: 'application/zip' },
      ],
      targetAccounts: [{ accountId: targetXlAcc.id, provider: 'xunlei' }],
      createShareLinks: false,
      jobId: 'job_rclone_pag_50',
    });
    assert.equal(rcloneBridgeRes.ok, true);
    assert.equal(rcloneDownloadLocalCalls, 1, 'Google Drive rclone DIRECT_URL_UNSUPPORTED 应平滑回退到本地下载流');
    assert.deepEqual(xlListCalls, ['', 'xl_target_p2'], 'listTargetDirExistingMap 应跨页拉取第 2 页目录清单');
    assert.deepEqual(xlUploadedNames, ['新文件要传.zip'], '目标网盘第 2 页已有同名同大小完整文件时应秒级跳过，仅上传新文件');
  } finally {
    db.close();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch {}
  }
});

test('51. 05 自有网盘跨盘全链路：同账号拦截、同品牌多号、零建链私密同步、单文件文件夹保留、指纹去重与失败补同步', async () => {
  const tmp = makeTempDir('heyang-cross-51-');
  const sourceDeleteCalls = [];
  const createShareCalls = [];
  const createdFolders = [];
  const baiduUploads = [];
  let ucShouldFail = true;
  let seqId = 0;

  const srv = createPanWorkbenchServer({
    dataDir: tmp,
    httpClient: async () => mockJsonRes({ ok: true }),
    providerFactory: ({ account }) => {
      if (account.id.startsWith('acc_qk_src') || account.name === '夸克来源A') {
        return {
          async checkAuthAndQuota() { return { ok: true, total_capacity: 6e12, use_capacity: 1e12, free_capacity: 5e12 }; },
          async listDir({ pdirFid }) {
            if (pdirFid === 'qk_dir_single') {
              return {
                ok: true,
                total: 1,
                files: [{ fid: 'qk_f_1', file_name: '唯一核心视频.mp4', size: 22, dir: false }],
              };
            }
            return { ok: true, total: 0, files: [] };
          },
          async getDownloadUrl({ fids }) {
            return { ok: false, code: 'FORCE_LOCAL_FALLBACK', fids };
          },
          async downloadFileToLocal(fid, localPath) {
            fs.mkdirSync(path.dirname(localPath), { recursive: true });
            fs.writeFileSync(localPath, 'owned-cross-disk-22byt');
            return { ok: true, localPath, size: 22 };
          },
          async createShareLink({ title, fids }) {
            seqId += 1;
            createShareCalls.push({ accountId: account.id, provider: 'quark', title, fids });
            return { ok: true, share_url: `https://pan.quark.cn/s/SrcOwned${seqId}`, passcode: 'src1', title };
          },
          async deleteFiles(args) {
            sourceDeleteCalls.push({ accountId: account.id, args });
            return { ok: true, deleted_fids: args?.fids || [] };
          },
        };
      }
      if (account.provider === 'quark') {
        // 夸克同品牌其他号（B / C）
        return {
          async checkAuthAndQuota() { return { ok: true, total_capacity: 6e12, use_capacity: 1e12, free_capacity: 5e12 }; },
          async ensureDir({ dirName, parentFid }) {
            createdFolders.push({ accountId: account.id, provider: 'quark', dirName, parentFid });
            return { ok: true, fid: `qk_tgt_${account.id}_${dirName}`, file_name: dirName };
          },
          async listDir() { return { ok: true, total: 0, files: [] }; },
          async uploadLocalFile({ localPath, parentFid }) {
            return { ok: true, verified: true, fid: `qk_up_${account.id}`, parentFid, file_name: path.basename(localPath), size: 22 };
          },
          async createShareLink({ title, fids }) {
            seqId += 1;
            createShareCalls.push({ accountId: account.id, provider: 'quark', title, fids });
            return { ok: true, share_url: `https://pan.quark.cn/s/TgtQk_${account.name}_${seqId}`, passcode: 'qkb2', title };
          },
        };
      }
      if (account.provider === 'baidu') {
        return {
          async checkAuthAndQuota() { return { ok: true, total: 5e12, used: 1e12, free: 4e12 }; },
          async ensureDir({ dirName, dirPath }) {
            createdFolders.push({ accountId: account.id, provider: 'baidu', dirName, dirPath });
            return { ok: true, fid: dirPath || `/${dirName}`, path: dirPath || `/${dirName}` };
          },
          async listDir() { return { ok: true, files: [] }; },
          async uploadLocalFile({ localPath, targetDir }) {
            baiduUploads.push(path.basename(localPath));
            return { ok: true, verified: true, fs_id: 'bd_up_51', fid: 'bd_up_51', path: `${targetDir || ''}/${path.basename(localPath)}`, file_name: path.basename(localPath), size: 22 };
          },
          async createShareLink({ title }) {
            seqId += 1;
            createShareCalls.push({ accountId: account.id, provider: 'baidu', title });
            return { ok: true, share_url: `https://pan.baidu.com/s/1TgtBd_${seqId}`, passcode: 'bd51' };
          },
        };
      }
      if (account.provider === 'uc') {
        return {
          async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 }; },
          async ensureDir({ dirName }) {
            createdFolders.push({ accountId: account.id, provider: 'uc', dirName });
            return { ok: true, fid: `uc_dir_${dirName}` };
          },
          async listDir() { return { ok: true, total: 0, files: [] }; },
          async uploadLocalFile({ localPath }) {
            if (ucShouldFail) {
              return { ok: false, code: 'UC_TEMP_FAIL', message: '模拟 UC 网络瞬断' };
            }
            return { ok: true, verified: true, fid: 'uc_up_51', file_name: path.basename(localPath), size: 22 };
          },
          async createShareLink({ title }) {
            seqId += 1;
            createShareCalls.push({ accountId: account.id, provider: 'uc', title });
            return { ok: true, share_url: `https://drive.uc.cn/s/TgtUc_${seqId}`, passcode: 'uc51' };
          },
        };
      }
      return null;
    },
  });

  const waitTaskDone = async (baseUrl, taskId, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const listRes = await (await fetch(`${baseUrl}/api/tasks?limit=30`)).json();
      const found = (listRes.tasks || listRes.items || []).find((t) => t.id === taskId);
      if (found && ['succeeded', 'completed', 'done', 'partial', 'partial_success', 'failed', 'error', 'cancelled'].includes(found.status)) {
        return found;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`等待任务超时: ${taskId}`);
  };

  try {
    const { url } = await srv.listen(0, '127.0.0.1');
    const qkSrc = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克来源A', credential: 'demo_qk=src_51' });
    const qkOtherB = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克小号B', credential: 'demo_qk=b_51' });
    const qkOtherC = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克小号C', credential: 'demo_qk=c_51' });
    const bdTgt = srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度目标号', credential: 'BDUSS=demo_fake_bd_51' });
    const ucTgt = srv.runtime.pool.createAccount({ provider: 'uc', name: 'UC目标号', credential: 'demo_uc=51' });

    const singleDirItem = [{ fid: 'qk_dir_single', name: '单文件合集', isDir: true, path: '/单文件合集' }];

    // 51A. 同一来源账号拦截 (SAME_ACCOUNT_FORBIDDEN)
    const sameAccRes = await fetch(`${url}/api/files/cross-disk-transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceAccountId: qkSrc.id,
        items: singleDirItem,
        targetAccounts: [{ accountId: qkSrc.id, provider: 'quark' }],
      }),
    });
    assert.equal(sameAccRes.status, 400);
    const sameAccJson = await sameAccRes.json();
    assert.equal(sameAccJson.code, 'SAME_ACCOUNT_FORBIDDEN');

    // 51B. 私密跨盘（createShareLinks: false）传往「夸克小号B + 夸克小号C」：放行同品牌不同账号、单文件文件夹保留顶层目录、零分享链、源盘零删除
    const privHttp = await fetch(`${url}/api/files/cross-disk-transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceAccountId: qkSrc.id,
        items: singleDirItem,
        targetAccounts: [
          { accountId: qkOtherB.id, provider: 'quark' },
          { accountId: qkOtherC.id, provider: 'quark' },
        ],
        createShareLinks: false,
      }),
    });
    assert.equal(privHttp.status, 202);
    const privQueued = await privHttp.json();
    assert.equal(privQueued.ok, true);
    const privDone = await waitTaskDone(url, privQueued.taskId);
    assert.equal(privDone.status, 'completed');
    assert.equal(createShareCalls.length, 0, 'createShareLinks=false 时绝对禁止在源盘或目标盘创建任何分享链');
    assert.equal(sourceDeleteCalls.length, 0, '源盘绝对只读：绝不调用源盘 deleteFiles');
    assert.ok(privDone.result.perProvider[`quark#${qkOtherB.id}`]?.privateSync === true);
    assert.ok(privDone.result.perProvider[`quark#${qkOtherC.id}`]?.privateSync === true);
    assert.ok(
      createdFolders.some((f) => f.accountId === qkOtherB.id && f.dirName === '单文件合集'),
      '单文件文件夹必须保留顶层文件夹名称（useDedicatedRootDir=true）'
    );
    assert.equal(srv.runtime.library.listItems({ limit: 50 }).items.length, 0, 'createShareLinks=false 不写入 03 资料库');

    // 51C. 默认勾选 createShareLinks=true：传往「百度目标号 + UC目标号(首轮故意失败)」-> 部分成功 + 生成资料库指纹卡片 + retry-failed 增量补传合并
    const shareHttp = await fetch(`${url}/api/files/cross-disk-transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceAccountId: qkSrc.id,
        items: singleDirItem,
        targetAccounts: [
          { accountId: bdTgt.id, provider: 'baidu' },
          { accountId: ucTgt.id, provider: 'uc' },
        ],
        createShareLinks: true,
        summary: '精选合集简介',
      }),
    });
    assert.equal(shareHttp.status, 202);
    const shareQueued = await shareHttp.json();
    const firstRun = await waitTaskDone(url, shareQueued.taskId);
    assert.equal(firstRun.result.perProvider.baidu?.ok, true);
    assert.equal(firstRun.result.perProvider.uc?.ok, false);
    assert.equal(baiduUploads.length, 1);

    let libItems = srv.runtime.library.listItems({ limit: 50 }).items;
    assert.equal(libItems.length, 1, '首次开启建链入库应创建 1 条资料库卡片');
    const cardId = libItems[0].id;
    assert.ok(libItems[0].meta?.sourceFingerprint, '应持久化 sourceFingerprint 供后续补传自动合并');
    assert.equal(
      srv.runtime.library.findItemIdBySourceFingerprint(qkSrc.id, singleDirItem),
      cardId,
      'findItemIdBySourceFingerprint 应精准命中已有卡片'
    );
    assert.deepEqual(libItems[0].links.map((l) => l.provider).sort(), ['baidu', 'quark']);

    // 解锁 UC 后点击「补同步失败」(retry-failed 白名单放行 cloud_cross_disk)
    ucShouldFail = false;
    const shareCallsBeforeRetry = createShareCalls.filter((c) => c.accountId === qkSrc.id).length;
    const retryHttp = await fetch(`${url}/api/tasks/${encodeURIComponent(shareQueued.taskId)}/retry-failed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(retryHttp.status, 200, 'retry-failed 白名单必须放行 cloud_cross_disk');
    const retryJson = await retryHttp.json();
    const retryDone = await waitTaskDone(url, retryJson.task.id);
    assert.equal(retryDone.status, 'completed');
    assert.equal(baiduUploads.length, 1, '补同步失败绝不重传已成功的百度网盘');
    assert.equal(
      createShareCalls.filter((c) => c.accountId === qkSrc.id).length,
      shareCallsBeforeRetry,
      '资料库已持有源盘有效分享链时，补传不应重复对源盘再次建链'
    );

    // 验证指纹智能去重合并：补传到夸克小号B也不产生第二条重复卡片，全部并入同一张卡片
    const mergeHttp = await fetch(`${url}/api/files/cross-disk-transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceAccountId: qkSrc.id,
        items: singleDirItem,
        targetAccounts: [{ accountId: qkOtherB.id, provider: 'quark' }],
        createShareLinks: true,
      }),
    });
    assert.equal(mergeHttp.status, 202);
    const mergeDone = await waitTaskDone(url, (await mergeHttp.json()).taskId);
    assert.equal(mergeDone.status, 'completed');
    assert.equal(mergeDone.result.libraryAction, 'merged');

    libItems = srv.runtime.library.listItems({ limit: 50 }).items;
    assert.equal(libItems.length, 1, '同源资料多次跨盘补传后仍只有 1 条资料库条目，不制造重复脏条');
    assert.equal(libItems[0].id, cardId);
    const mergedProviders = libItems[0].links.map((l) => l.provider);
    assert.ok(mergedProviders.includes('baidu') && mergedProviders.includes('uc') && mergedProviders.includes('quark'));
    assert.equal(sourceDeleteCalls.length, 0, '全流程结束源盘 deleteFiles 调用次数必须恒为 0');
  } finally {
    await srv.close();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch {}
  }
});


test('52. 05 云盘管理与任务视图前端契约：默认勾选建链入库、同品牌多号、私密同步与 Zero-Emoji', () => {
  const filesSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/js/views/files.js'), 'utf8');
  const ingestSrc = fs.readFileSync(path.resolve(process.cwd(), 'web/js/views/ingest.js'), 'utf8');

  assert.ok(filesSrc.includes('data-act="batch-cross-disk"'), '工具栏应包含跨盘发送按钮');
  assert.ok(filesSrc.includes('data-act="cross-disk-one"'), '每行操作列应包含单行跨盘按钮');
  assert.ok(filesSrc.includes('openCrossDiskTransferModal'), 'files.js 应实现 2 步跨盘弹窗');
  assert.ok(filesSrc.includes("post('/files/cross-disk-transfer'"), '弹窗提交应调用 /files/cross-disk-transfer');
  assert.ok(
    /input\s+type="checkbox"\s+name="createShareLinks"\s+checked/.test(filesSrc),
    '默认必须勾选「传完顺手生成多盘公开分享链并入 03 资料库」'
  );
  assert.ok(filesSrc.includes('当前来源账号') && filesSrc.includes('同品牌其他号'), '应清晰区分同账号禁用与同品牌其他号放行');
  assert.ok(ingestSrc.includes("cloud_cross_disk: '自有网盘跨盘转存'"), 'ingest.js 应补齐 cloud_cross_disk 中文标签');
  assert.ok(ingestSrc.includes('synced_private') && ingestSrc.includes('已私密转存'), 'ingest.js 应区分私密同步状态而非误报未建链');
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(filesSrc), false, 'files.js 必须严守 Zero-Emoji 规范');
  assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(ingestSrc), false, 'ingest.js 必须严守 Zero-Emoji 规范');
});

test('53. Carbon 审校回修闭环：情报局中文表头 CSV 双端导入、同品牌多号 retry-failed 保兄不误杀与 P2-3/P2-4', async () => {
  // 53A. [P1-2] 情报局新版 UTF-8 BOM 中文表头 CSV ↔ 云盘工坊前端与后端导入全兼容
  const { parseExternalLinksInput } = await import('../web/js/external-import.js');
  const { panId, isCoreRelayPan } = await import('../web/js/domain.js');
  assert.equal(panId('夸克网盘'), 'quark');
  assert.equal(panId('百度网盘'), 'baidu');
  assert.equal(panId('UC 网盘'), 'uc');
  assert.equal(panId('123 云盘'), 'pan123');
  assert.equal(isCoreRelayPan('夸克网盘'), true);

  const intelCsv = [
    '\uFEFF标题,中文简介,来源平台,链接地址,提取码,来源群,开源许可,发现时间',
    '"效率工具全家桶","一键脚本完整版","夸克网盘","https://pan.quark.cn/s/IntelNewCsv01","qk99","AI工具分享群","green","2026-12-10 07:00"',
    '"Python 离线包","含完整依赖包","百度网盘","https://pan.baidu.com/s/1IntelNewBd02","","开源实战群","pending_verify","2026-12-10 07:05"',
    '"空链接废条","没有URL不应入库","夸克网盘","","","未知群","unknown","2026-12-10 07:06"',
    '"GitHub 仓库不应混入","源码仓非网盘","GitHub","https://github.com/example/demo-repo","","极客群","green","2026-12-10 07:07"',
  ].join('\r\n');

  const frontParsed = parseExternalLinksInput(intelCsv, 'auto');
  assert.equal(frontParsed.ok, true);
  assert.equal(frontParsed.detectedFormat, 'csv');
  assert.equal(frontParsed.items.length, 2, '应精准识别 2 条网盘链并跳过空行与非网盘 GitHub 行');
  assert.equal(frontParsed.items[0].provider, 'quark', '中文来源平台绝不可污染 provider ID');
  assert.equal(frontParsed.items[0].isCore, true);
  assert.equal(frontParsed.items[0].passcode, 'qk99');
  assert.equal(frontParsed.items[0].summary, '一键脚本完整版');
  assert.equal(frontParsed.items[0].source, 'AI工具分享群');
  assert.equal(frontParsed.items[0].meta.licenseGrade, 'green');
  assert.equal(frontParsed.items[1].provider, 'baidu');

  const tmp = makeTempDir('heyang-carbon-53-');
  let capturedFidList = '';
  let qkBUploadCount = 0;
  let qkCUploadCount = 0;
  let qkCFailOnce = true;

  const srv = createPanWorkbenchServer({
    dataDir: tmp,
    httpClient: async () => mockJsonRes({ ok: true }),
    providerFactory: ({ account }) => {
      if (account.name === '夸克来源53') {
        return {
          async checkAuthAndQuota() { return { ok: true, total_capacity: 6e12, use_capacity: 1e12, free_capacity: 5e12 }; },
          async listDir({ pdirFid }) {
            if (pdirFid === 'qk_dir_53') {
              return { ok: true, total: 1, files: [{ fid: 'qk_f_53', file_name: '课程.pdf', size: 18, dir: false }] };
            }
            return { ok: true, total: 0, files: [] };
          },
          async getDownloadUrl() { return { ok: false, code: 'FORCE_LOCAL_FALLBACK' }; },
          async downloadFileToLocal(fid, localPath) {
            fs.mkdirSync(path.dirname(localPath), { recursive: true });
            fs.writeFileSync(localPath, 'carbon-p1-3-18byte');
            return { ok: true, localPath, size: 18 };
          },
          async createShareLink({ title }) {
            return { ok: true, share_url: 'https://pan.quark.cn/s/Src53Ok', passcode: 's531', title };
          },
        };
      }
      if (account.provider === 'quark') {
        return {
          async checkAuthAndQuota() { return { ok: true, total_capacity: 6e12, use_capacity: 1e12, free_capacity: 5e12 }; },
          async ensureDir({ dirName }) { return { ok: true, fid: `d_${account.id}_${dirName}` }; },
          async listDir() { return { ok: true, total: 0, files: [] }; },
          async uploadLocalFile({ localPath }) {
            if (account.name === '夸克号B') {
              qkBUploadCount += 1;
              return { ok: true, verified: true, fid: 'up_b_53', file_name: path.basename(localPath), size: 18 };
            }
            qkCUploadCount += 1;
            if (qkCFailOnce) {
              return { ok: false, code: 'QUARK_C_TEMP_ERR', message: '模拟夸克号 C 首轮失败' };
            }
            return { ok: true, verified: true, fid: 'up_c_53', file_name: path.basename(localPath), size: 18 };
          },
          async createShareLink({ title }) {
            return { ok: true, share_url: `https://pan.quark.cn/s/Tgt_${account.id}`, passcode: 'qk53', title };
          },
        };
      }
      return null;
    },
  });

  const waitTaskDone = async (baseUrl, taskId, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const listRes = await (await fetch(`${baseUrl}/api/tasks?limit=30`)).json();
      const found = (listRes.tasks || listRes.items || []).find((t) => t.id === taskId);
      if (found && ['completed', 'partial', 'partial_success', 'failed', 'error', 'cancelled'].includes(found.status)) {
        return found;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`等待任务超时: ${taskId}`);
  };

  try {
    // 53A 后端资料库导入情报局 CSV 验证（防空壳废卡 + 防中文平台名污染）
    const libImportRes = srv.runtime.library.importBatch({ format: 'auto', content: intelCsv });
    assert.equal(libImportRes.added, 2, '含链接列的 CSV 必须拦截空 URL 行与非网盘行，绝不生成空壳卡片');
    const allLib = srv.runtime.library.listItems({ limit: 20 }).items;
    assert.equal(allLib.length, 2);
    const firstCard = allLib.find((x) => x.title === '效率工具全家桶');
    assert.ok(firstCard);
    assert.equal(firstCard.links[0].provider, 'quark');
    assert.equal(firstCard.links[0].passcode, 'qk99');
    assert.equal(firstCard.summary, '一键脚本完整版');
    assert.equal(firstCard.meta.sourceGroup, 'AI工具分享群');
    assert.equal(firstCard.meta.licenseGrade, 'green');

    // 53B. [P1-3] 同品牌多号（夸克号B 成功 + 夸克号C 失败）点击 retry-failed 不误杀兄弟回执
    const { url } = await srv.listen(0, '127.0.0.1');
    const qkSrc = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克来源53', credential: 'demo_qk=src53' });
    const qkB = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克号B', credential: 'demo_qk=b53' });
    const qkC = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克号C', credential: 'demo_qk=c53' });

    const transferHttp = await fetch(`${url}/api/files/cross-disk-transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceAccountId: qkSrc.id,
        items: [{ fid: 'qk_dir_53', name: '多号合集', isDir: true, path: '/多号合集' }],
        targetAccounts: [
          { accountId: qkB.id, provider: 'quark' },
          { accountId: qkC.id, provider: 'quark' },
        ],
        createShareLinks: false,
      }),
    });
    assert.equal(transferHttp.status, 202);
    const firstMulti = await waitTaskDone(url, (await transferHttp.json()).taskId);
    assert.equal(firstMulti.status, 'partial');
    assert.equal(firstMulti.result.perProvider[`quark#${qkB.id}`]?.ok, true);
    assert.equal(firstMulti.result.perProvider[`quark#${qkC.id}`]?.ok, false);
    assert.equal(qkBUploadCount, 1);
    assert.equal(qkCUploadCount, 1);

    qkCFailOnce = false;
    const retryMultiHttp = await fetch(`${url}/api/tasks/${encodeURIComponent(firstMulti.id)}/retry-failed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(retryMultiHttp.status, 200);
    const retryMultiBody = await retryMultiHttp.json();
    assert.ok(retryMultiBody.skippedSucceededProviders.includes('quark'), '应跳过同品牌已成功的夸克号B');
    const retryMultiDone = await waitTaskDone(url, retryMultiBody.task.id);
    assert.equal(retryMultiDone.status, 'completed');
    assert.equal(qkBUploadCount, 1, '补跑失败兄弟账号时绝不重复上传已成功的夸克号B');
    assert.equal(qkCUploadCount, 2);
    assert.equal(retryMultiDone.result.perProvider[`quark#${qkB.id}`]?.ok, true, '必须完整保留已成功夸克号B回执');
    assert.equal(retryMultiDone.result.perProvider[`quark#${qkC.id}`]?.ok, true, '夸克号C必须保持 quark#accountId 键独立更新，互不覆盖');

    // 53C. [P2-4] 百度 createShareLink 64位纯数字 fsId 序列化为整数 JSON 数组不丢精度
    const bdShareClient = new BaiduPanHttpProvider({
      cookie: 'BDUSS=demo_fake_bduss_53',
      httpClient: async (reqUrl, init = {}) => {
        if (String(reqUrl).includes('/share/set')) {
          const sp = new URLSearchParams(String(init.body || ''));
          capturedFidList = sp.get('fid_list') || '';
          return mockJsonRes({ errno: 0, link: 'https://pan.baidu.com/s/1Test53Int', pwd: 'b531' });
        }
        return mockJsonRes({ errno: 0, bdstoken: 'demo_tok_53' });
      },
    });
    const bdShareRes = await bdShareClient.createShareLink({ fsIds: ['1045678912345678901'], pwd: 'b531' });
    assert.equal(bdShareRes.ok, true);
    assert.equal(capturedFidList, '[1045678912345678901]', '64位纯数字 fsId 应按 JSON 整数数组序列化且不丢精度');

    // 53D. [P2-4] TaskQueueManager._sanitizePayloadTargetAccounts 同步清理 entry.id
    const sanitized = srv.runtime.tasks._sanitizePayloadTargetAccounts({
      targetAccounts: [{ id: 'acc_nonexistent_id', provider: 'quark' }],
    });
    assert.equal(sanitized.changed, true);
    assert.equal(sanitized.payload.targetAccounts[0].accountId, '');
    assert.equal(sanitized.payload.targetAccounts[0].id, '', '应同时清空已失效目标账号的 entry.id');

    // 53E. [P2-3] CloudFileManager.searchFiles 透传 mimeType 与 phase
    const customAdapters = new Map();
    const searchPool = new AccountPoolManager({
      db: srv.runtime.db,
      vault: srv.runtime.vault,
      providerFactory: ({ account }) => customAdapters.get(account.id) || null,
    });
    const gdSearchAcc = searchPool.createAccount({ provider: 'google_drive', name: 'GD搜盘53', credential: 'demo_gd_s53' });
    customAdapters.set(gdSearchAcc.id, {
      async searchFiles() {
        return {
          ok: true,
          files: [
            {
              id: 'gd_doc_s53',
              fid: 'gd_doc_s53',
              file_name: '在线文档检索命中',
              mimeType: 'application/vnd.google-apps.document',
              phase: 'PHASE_TYPE_COMPLETE',
              dir: false,
            },
          ],
        };
      },
    });
    const fmSearch = new CloudFileManager({ db: srv.runtime.db, pool: searchPool });
    const searchRes = await fmSearch.searchFiles({ accountId: gdSearchAcc.id, query: '在线文档' });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.entries[0].mimeType, 'application/vnd.google-apps.document');
    assert.equal(searchRes.entries[0].phase, 'PHASE_TYPE_COMPLETE');
  } finally {
    await srv.close();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch {}
  }
});


test('54. 严格锁模与去配置脑裂全链路：禁盲选 models[0]、profiles 唯一真相源、Fail-Fast 零写库、Magpie 中性化释放 tools、精准 400 重试、三槽清零与 preferences 隔离', async () => {
  const tmp = makeTempDir('heyang-pan-strict-lock-');
  const dataDir = path.join(tmp, 'data');

  const httpLog = [];
  let chatMode = 'native_ok'; // 'native_ok' | 'bad_model_400' | 'context_400' | 'tools_reject_400'
  let chatCallCount = 0;

  const mockHttp = async (reqUrl, init = {}) => {
    const u = String(reqUrl);
    const headers = init.headers || {};
    const body = init.body ? JSON.parse(String(init.body)) : null;
    httpLog.push({ url: u, method: init.method || 'GET', headers, body });

    if (u.endsWith('/models')) {
      return mockJsonRes({
        data: [
          { id: 'auto/claude-fable-5-1' },
          { id: 'sub2api/gpt-6.1-sol' },
          { id: 'gptfree-pool/gpt-6-luna' },
        ],
      });
    }

    if (u.endsWith('/chat/completions')) {
      chatCallCount += 1;
      if (chatMode === 'bad_model_400') {
        return mockJsonRes(
          { error: { code: 'invalid_model', message: 'Model not found: wrong-model-id' } },
          400
        );
      }
      if (chatMode === 'context_400') {
        return mockJsonRes(
          { error: { code: 'context_length_exceeded', message: 'Maximum context length exceeded' } },
          400
        );
      }
      if (chatMode === 'invalid_req_with_tools_400') {
        return mockJsonRes(
          {
            error: {
              type: 'invalid_request_error',
              code: 'context_length_exceeded',
              message: 'Maximum context length exceeded when counting tools tokens',
            },
          },
          400
        );
      }
      if (chatMode === 'tools_reject_400' || chatMode === 'openrouter_tool_use_400') {
        if (chatCallCount === 1) {
          assert.ok(Array.isArray(body?.tools) && body.tools.length >= 15, '首轮应先尝试原生 tools');
          const msg =
            chatMode === 'openrouter_tool_use_400'
              ? { error: { message: 'No endpoints found that support tool use' } }
              : { error: { code: 'unsupported_parameter', message: 'Unsupported parameter: tools / tool_choice is not supported by this model' } };
          return mockJsonRes(msg, 400);
        }
        assert.equal(body?.tools, undefined, '明确不支持 tools 时降级 ReAct 重试必须移除 tools');
        assert.equal(body?.model, 'sub2api/gpt-6.1-sol', '降级 ReAct 重试必须100%保持同一用户选定模型');
        if (chatCallCount === 2) {
          return mockJsonRes({
            choices: [{ message: { role: 'assistant', content: '{"tool":"pool_overview","arguments":{}}' } }],
          });
        }
        return mockJsonRes({
          choices: [{ message: { role: 'assistant', content: '降级 ReAct 后已按选定模型完成号池巡检。' } }],
        });
      }
      // native_ok
      if (chatCallCount === 1) {
        return mockJsonRes({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'call_sol_1', type: 'function', function: { name: 'pool_overview', arguments: '{}' } }],
              },
            },
          ],
        });
      }
      return mockJsonRes({
        choices: [{ message: { role: 'assistant', content: '原生 tools 已用同一模型完成巡检。' } }],
      });
    }

    return mockJsonRes({ ok: true });
  };

  const srv = createPanWorkbenchServer({ dataDir, httpClient: mockHttp });
  const { url } = await srv.listen(0, '127.0.0.1');

  try {
    // 1. shouldPreferReactMode 单元测试：Magpie/:3425 不再一刀切禁用 tools，仅纯文本池走 ReAct
    assert.equal(
      shouldPreferReactMode({ providerPreset: 'magpie', baseUrl: 'http://127.0.0.1:3425/v1', model: 'sub2api/gpt-6.1-sol' }),
      false,
      'Magpie 路由的旗舰模型 sub2api/gpt-6.1-sol 必须走原生 OpenAI tools'
    );
    assert.equal(
      shouldPreferReactMode({ providerPreset: 'magpie', baseUrl: 'http://127.0.0.1:3425/v1', model: 'gptfree-pool/gpt-6-luna' }),
      true,
      'known 纯文本号池 gptfree-pool/ 应走 ReAct'
    );

    // 2. [P2-4] 驾驶舱只读探活 GET /api/agent/probe?readonly=1 绝不写库；且 model 为空绝不盲选 models[0]
    const dbSnapBeforeReadonly = JSON.stringify(srv.runtime.db.getPreference('agent'));
    const probeReadonly = await (await fetch(`${url}/api/agent/probe?readonly=1`)).json();
    assert.equal(probeReadonly.ok, true);
    assert.equal(probeReadonly.selectedModel, '', 'model 为空时只读探活绝不可盲选 models[0]');
    assert.equal(JSON.stringify(srv.runtime.db.getPreference('agent')), dbSnapBeforeReadonly, 'GET /api/agent/probe?readonly=1 绝不能产生写库副作用');

    // probeModelGateway 在 model 为空时绝不盲选 models[0] (如 auto/claude-fable-5-1)
    const probeEmpty = await (await fetch(`${url}/api/agent/probe`)).json();
    assert.equal(probeEmpty.ok, true);
    assert.deepEqual(probeEmpty.models, ['auto/claude-fable-5-1', 'sub2api/gpt-6.1-sol', 'gptfree-pool/gpt-6-luna']);
    assert.equal(probeEmpty.selectedModel, '', 'model 为空时探活绝不可盲选 models[0]');
    assert.equal(srv.runtime.agent.getConfig().model, '', '探活绝不可偷偷改写槽内 model');

    // 3. probeModelGateway 已配置自定义 model 且不在返回列表中时，原样保留不静默替换并给出明确提示
    const probeUnknown = await (
      await fetch(`${url}/api/agent/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerPreset: 'magpie', baseUrl: 'http://127.0.0.1:3425/v1', model: 'custom/my-locked-model' }),
      })
    ).json();
    assert.equal(probeUnknown.ok, true);
    assert.equal(probeUnknown.selectedModel, 'custom/my-locked-model', '已配置模型绝不能被静默替换为 models[0]');
    assert.equal(probeUnknown.modelExists, false);
    assert.ok(probeUnknown.message.includes('不在返回列表'), '模型不存在时应给出明确中文提示');

    const probeFound = await (
      await fetch(`${url}/api/agent/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerPreset: 'magpie', baseUrl: 'http://127.0.0.1:3425/v1', model: 'sub2api/gpt-6.1-sol' }),
      })
    ).json();
    assert.equal(probeFound.selectedModel, 'sub2api/gpt-6.1-sol');
    assert.equal(probeFound.modelExists, true);

    // 4. 留空 model 调用 /api/agent/chat：直接 Fail-Fast 报错，零外部请求、零会话/消息/配置写副作用
    httpLog.length = 0;
    const beforePrefSnap = JSON.stringify(srv.runtime.db.getPreference('agent'));
    const failNoModelRes = await fetch(`${url}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '帮我巡检号池' }),
    });
    assert.equal(failNoModelRes.status, 400);
    const failNoModelJson = await failNoModelRes.json();
    assert.equal(failNoModelJson.ok, false);
    assert.equal(failNoModelJson.code, 'MODEL_NOT_CONFIGURED');
    assert.ok(failNoModelJson.message.includes('06 系统设置'));
    assert.equal(httpLog.length, 0, '留空 model 时 Fail-Fast 绝不发起任何外部请求');
    assert.equal(srv.runtime.db.db.prepare('SELECT COUNT(*) AS c FROM agent_sessions').get().c, 0, 'Fail-Fast 绝不写入新会话');
    assert.equal(srv.runtime.db.db.prepare('SELECT COUNT(*) AS c FROM agent_messages').get().c, 0, 'Fail-Fast 绝不写入新消息');
    assert.equal(JSON.stringify(srv.runtime.db.getPreference('agent')), beforePrefSnap, 'Fail-Fast 绝不静默写库');

    // 5. BYOK 留空 baseUrl 保存时，绝不回退 :3425，绝不把 BYOK API Key 发往本机 Magpie
    const byokEmptyUrlCfg = (
      await (
        await fetch(`${url}/api/agent/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerPreset: 'byok',
            baseUrl: '',
            model: 'gpt-4o',
            apiKey: 'sk-demo-byok-leak-guard-123456',
          }),
        })
      ).json()
    ).config;
    assert.equal(byokEmptyUrlCfg.baseUrl, '', 'BYOK 留空 baseUrl 绝不能回退成 :3425');
    assert.equal(byokEmptyUrlCfg.profiles.byok.baseUrl, '');
    assert.equal(srv.runtime.db.getPreference('agent').baseUrl, '', 'DB 顶层 baseUrl 也不得回退 :3425');

    httpLog.length = 0;
    const failByokUrlRes = await fetch(`${url}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '测试防泄漏' }),
    });
    assert.equal(failByokUrlRes.status, 400);
    const failByokUrlJson = await failByokUrlRes.json();
    assert.equal(failByokUrlJson.code, 'MODEL_NOT_CONFIGURED');
    assert.equal(httpLog.length, 0, 'BYOK 缺 baseUrl 时绝不把 BYOK API Key 发往 :3425');

    // 6. 消除配置脑裂：即使 DB 扁平顶层被历史脏数据污染为 Magpie，chat() 100% 只读 profiles[activePreset]
    const rawAgent = srv.runtime.db.getPreference('agent');
    rawAgent.baseUrl = 'http://127.0.0.1:3425/v1';
    rawAgent.model = 'gptfree-pool/gpt-6-luna';
    rawAgent.apiKeyEnc = srv.runtime.vault.encrypt('sk-demo-poison-top-123456');
    rawAgent.providerPreset = 'byok';
    rawAgent.profiles.byok = {
      ...rawAgent.profiles.byok,
      baseUrl: 'https://truth.byok.test/v1',
      model: 'truth-byok-model',
      apiKeyEnc: srv.runtime.vault.encrypt('sk-demo-truth-byok-654321'),
      apiKeyMasked: 'sk-d...4321',
    };
    srv.runtime.db.setPreference('agent', rawAgent);

    httpLog.length = 0;
    chatCallCount = 0;
    chatMode = 'native_ok';
    const truthChat = await (
      await fetch(`${url}/api/agent/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '查看号池状态' }),
      })
    ).json();
    assert.equal(truthChat.ok, true);
    assert.ok(httpLog.length >= 2);
    assert.ok(httpLog.every((r) => r.url === 'https://truth.byok.test/v1/chat/completions'), '100% 走 profiles.byok.baseUrl，绝不读扁平顶层');
    assert.ok(httpLog.every((r) => r.body.model === 'truth-byok-model'), '100% 锁死 profiles.byok.model');
    assert.ok(httpLog.every((r) => r.headers.Authorization === 'Bearer sk-demo-truth-byok-654321'), '100% 使用 profiles.byok 密钥');

    // 7. Magpie 槽选 sub2api/gpt-6.1-sol 走原生 OpenAI tools；普通 HTTP 400 不盲切 ReAct；明确拒 tools 才重试一次
    await fetch(`${url}/api/agent/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerPreset: 'magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        model: 'sub2api/gpt-6.1-sol',
      }),
    });

    httpLog.length = 0;
    chatCallCount = 0;
    chatMode = 'native_ok';
    const magpieNativeRes = await (
      await fetch(`${url}/api/agent/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '执行原生 tools 巡检' }),
      })
    ).json();
    assert.equal(magpieNativeRes.ok, true);
    assert.equal(magpieNativeRes.mode, 'native_tools');
    assert.equal(magpieNativeRes.model, 'sub2api/gpt-6.1-sol');
    assert.ok(Array.isArray(httpLog[0].body.tools) && httpLog[0].body.tools.length >= 15, 'Magpie 旗舰模型首轮必须带原生 tools');

    // 普通 HTTP 400 (invalid_model / context_length_exceeded / invalid_request_error + tools) 必须 1 次请求直接失败，绝不盲切 ReAct 重试
    for (const errMode of ['bad_model_400', 'context_400', 'invalid_req_with_tools_400']) {
      httpLog.length = 0;
      chatCallCount = 0;
      chatMode = errMode;
      const errRes = await fetch(`${url}/api/agent/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '触发普通 400' }),
      });
      assert.equal(errRes.status, 502);
      const errJson = await errRes.json();
      assert.equal(errJson.ok, false);
      assert.equal(chatCallCount, 1, `${errMode} 绝不可盲目切换 ReAct 多发一次重试请求`);
    }

    // 明确拒 tools / OpenRouter "tool use" 的 HTTP 400 才切 ReAct 重试一次且保持同一选定模型
    for (const rejectMode of ['tools_reject_400', 'openrouter_tool_use_400']) {
      httpLog.length = 0;
      chatCallCount = 0;
      chatMode = rejectMode;
      const toolsRejectRes = await (
        await fetch(`${url}/api/agent/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: `测试精准降级 ${rejectMode}` }),
        })
      ).json();
      assert.equal(toolsRejectRes.ok, true);
      assert.equal(toolsRejectRes.mode, 'react_json_fallback');
      assert.equal(toolsRejectRes.model, 'sub2api/gpt-6.1-sol');
      assert.equal(toolsRejectRes.trace[0].toolName, 'pool_overview');
    }

    // 8. 全 3 槽 clearApiKey: true 彻底清零密文，且 PUT/PATCH /api/preferences 无法旁路污染 agent
    await fetch(`${url}/api/agent/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerPreset: 'magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        model: 'sub2api/gpt-6.1-sol',
        apiKey: 'sk-demo-magpie-old-123456',
        profiles: {
          magpie: { baseUrl: 'http://127.0.0.1:3425/v1', model: 'sub2api/gpt-6.1-sol', apiKey: 'sk-demo-magpie-old-123456' },
          heyangai: { baseUrl: 'https://api.heyangai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-demo-heyang-old-123456' },
          byok: { baseUrl: 'https://truth.byok.test/v1', model: 'truth-byok-model', apiKey: 'sk-demo-byok-old-123456' },
        },
      }),
    });

    const clearedCfg = (
      await (
        await fetch(`${url}/api/agent/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerPreset: 'magpie',
            clearApiKey: true,
            profiles: {
              magpie: { clearApiKey: true },
              heyangai: { clearApiKey: true },
              byok: { clearApiKey: true },
            },
          }),
        })
      ).json()
    ).config;

    for (const slotId of ['magpie', 'heyangai', 'byok']) {
      assert.equal(clearedCfg.profiles[slotId].hasApiKey, false, `${slotId} clearApiKey 后 hasApiKey 必须为 false`);
      assert.equal(clearedCfg.profiles[slotId].apiKeyMasked, '', `${slotId} clearApiKey 后 apiKeyMasked 必须清空`);
    }
    const dbAfterClear = srv.runtime.db.getPreference('agent');
    assert.equal(dbAfterClear.apiKeyEnc, '');
    for (const slotId of ['magpie', 'heyangai', 'byok']) {
      assert.equal(dbAfterClear.profiles[slotId].apiKeyEnc, '', `DB 中 ${slotId}.apiKeyEnc 必须彻底清零`);
      assert.equal(dbAfterClear.profiles[slotId].apiKeyMasked, '');
    }

    // PUT / PATCH /api/preferences 封死旁路篡改 agent
    const agentBeforePref = JSON.stringify(srv.runtime.db.getPreference('agent'));
    for (const m of ['PUT', 'PATCH']) {
      const prefRes = await fetch(`${url}/api/preferences`, {
        method: m,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          skin: 'depot',
          agent: {
            providerPreset: 'byok',
            baseUrl: 'http://evil-hijack.local/v1',
            model: 'hijack-model',
            apiKeyEnc: 'fake-tampered-enc',
          },
        }),
      });
      assert.equal(prefRes.status, 200);
      const prefJson = await prefRes.json();
      assert.equal(prefJson.preferences.skin, 'depot');
      assert.equal(prefJson.preferences.agent.providerPreset, 'magpie');
      assert.equal(prefJson.preferences.agent.baseUrl, 'http://127.0.0.1:3425/v1');
      assert.equal(prefJson.preferences.agent.model, 'sub2api/gpt-6.1-sol');
    }
    assert.equal(JSON.stringify(srv.runtime.db.getPreference('agent')), agentBeforePref, 'PUT/PATCH /api/preferences 绝不可旁路污染 DB 中的 agent 配置');

    // 9. 前端 / CLI / MCP 静态契约校验
    const settingsSrc = fs.readFileSync(path.join(process.cwd(), 'web', 'js', 'views', 'settings.js'), 'utf8');
    assert.ok(!settingsSrc.includes('本机 Magpie（免费）'), 'settings.js 必须移除误导免费文案');
    assert.ok(!settingsSrc.includes('留空自动选择可用免费模型'));
    assert.ok(!settingsSrc.includes('列出本机全部免费模型'));
    assert.ok(!/data-key-field[^>]*hidden/.test(settingsSrc), 'settings.js 必须对 Magpie 开放可选密钥输入区');
    assert.ok(settingsSrc.includes('清除已存密钥') && settingsSrc.includes('clearApiKey'), 'settings.js 必须具备全 3 槽清除已存密钥能力');
    assert.ok(settingsSrc.includes('请手动点选一个模型'), 'settings.js 下拉框必须明确标注请手动点选一个模型');

    const agentJsSrc = fs.readFileSync(path.join(process.cwd(), 'web', 'js', 'agent.js'), 'utf8');
    assert.ok(agentJsSrc.includes("pick(pr, 'selectedModel'"), 'agent.js 必须读取探活返回的 selectedModel 字段');
    assert.ok(agentJsSrc.includes("readonly: '1'"), 'agent.js 初始化轻量探活应传 readonly=1 避免 GET 写库');
    assert.ok(!agentJsSrc.includes("|| '自动选择'"), 'agent.js 绝不可把空模型伪装为自动选择');

    const cliSrc = fs.readFileSync(path.join(process.cwd(), 'bin', 'heyang-pan-cli.mjs'), 'utf8');
    assert.ok(!cliSrc.includes('本机免费 Magpie'), 'CLI doctor 必须使用中性 Magpie 文案');
    const mcpShellSrc = fs.readFileSync(path.join(process.cwd(), 'hosts', 'mcp', 'app-shell.mjs'), 'utf8');
    assert.ok(!mcpShellSrc.includes('本机免费 Magpie'), 'MCP App Shell 必须使用中性 Magpie 文案');

    // 10. [P0-2] 备份迁移 3 槽加密密钥完整导出/重加密恢复 + 免凭据 merge 绝不抹空本机 3 槽密钥
    const tmpBakA = makeTempDir('heyang-pan-3slot-a-');
    const tmpBakB = makeTempDir('heyang-pan-3slot-b-');
    const srvBakA = createPanWorkbenchServer({ dataDir: path.join(tmpBakA, 'data'), startAutoPostTimer: false });
    const srvBakB = createPanWorkbenchServer({ dataDir: path.join(tmpBakB, 'data'), startAutoPostTimer: false });
    try {
      srvBakA.runtime.agent.updateConfig({
        providerPreset: 'byok',
        baseUrl: 'https://byok-bak.example.com/v1',
        model: 'byok-bak-model',
        apiKey: 'sk-demo-bak-byok-333333',
        profiles: {
          magpie: { baseUrl: 'http://127.0.0.1:3425/v1', model: 'sub2api/gpt-6.1-sol', apiKey: 'sk-demo-bak-magpie-111111' },
          heyangai: { baseUrl: 'https://api.heyangai.com/v1', model: 'gpt-4o-mini', apiKey: 'sk-demo-bak-heyang-222222' },
          byok: { baseUrl: 'https://byok-bak.example.com/v1', model: 'byok-bak-model', apiKey: 'sk-demo-bak-byok-333333' },
        },
      });
      const expWithCreds = srvBakA.runtime.backupManager.exportBackup({ includeCredentials: true, passphrase: 'Heyang3Slot#2026' });
      assert.equal(expWithCreds.ok, true);
      assert.equal(expWithCreds.backup.data.preferences.agent.apiKeyEnc, undefined, '明文 data 绝不可含顶层 apiKeyEnc');
      for (const k of ['magpie', 'heyangai', 'byok']) {
        assert.equal(expWithCreds.backup.data.preferences.agent.profiles[k].apiKeyEnc, undefined, `明文 data 绝不可含 ${k}.apiKeyEnc`);
      }
      assert.ok(!JSON.stringify(expWithCreds.backup).includes('sk-demo-bak-magpie-111111'));
      assert.ok(!JSON.stringify(expWithCreds.backup).includes('sk-demo-bak-heyang-222222'));
      assert.ok(!JSON.stringify(expWithCreds.backup).includes('sk-demo-bak-byok-333333'));

      const impReplace = srvBakB.runtime.backupManager.importBackup({
        backup: expWithCreds.backup,
        passphrase: 'Heyang3Slot#2026',
        mode: 'replace',
      });
      assert.equal(impReplace.ok, true);

      const restoredCfg = srvBakB.runtime.agent.getConfig();
      const restoredDb = srvBakB.runtime.db.getPreference('agent');
      assert.equal(restoredCfg.providerPreset, 'byok');
      assert.equal(srvBakB.runtime.vault.decrypt(restoredDb.profiles.magpie.apiKeyEnc), 'sk-demo-bak-magpie-111111');
      assert.equal(srvBakB.runtime.vault.decrypt(restoredDb.profiles.heyangai.apiKeyEnc), 'sk-demo-bak-heyang-222222');
      assert.equal(srvBakB.runtime.vault.decrypt(restoredDb.profiles.byok.apiKeyEnc), 'sk-demo-bak-byok-333333');
      assert.equal(srvBakB.runtime.vault.decrypt(restoredDb.apiKeyEnc), 'sk-demo-bak-byok-333333');

      // 免凭据备份以 merge 模式导入已有密钥的新机 B：绝不可抹空 B 本机全部 3 槽密文
      const expNoCreds = srvBakA.runtime.backupManager.exportBackup({ includeCredentials: false });
      assert.equal(expNoCreds.ok, true);
      const impNoCredMerge = srvBakB.runtime.backupManager.importBackup({
        backup: expNoCreds.backup,
        mode: 'merge',
      });
      assert.equal(impNoCredMerge.ok, true);

      const afterMergeCfg = srvBakB.runtime.agent.getConfig();
      const afterMergeDb = srvBakB.runtime.db.getPreference('agent');
      assert.equal(afterMergeCfg.profiles.magpie.hasApiKey, true, '免凭据 merge 导入绝不能抹空 magpie 密钥');
      assert.equal(afterMergeCfg.profiles.heyangai.hasApiKey, true, '免凭据 merge 导入绝不能抹空 heyangai 密钥');
      assert.equal(afterMergeCfg.profiles.byok.hasApiKey, true, '免凭据 merge 导入绝不能抹空 byok 密钥');
      assert.equal(srvBakB.runtime.vault.decrypt(afterMergeDb.profiles.magpie.apiKeyEnc), 'sk-demo-bak-magpie-111111');
      assert.equal(srvBakB.runtime.vault.decrypt(afterMergeDb.profiles.heyangai.apiKeyEnc), 'sk-demo-bak-heyang-222222');
      assert.equal(srvBakB.runtime.vault.decrypt(afterMergeDb.profiles.byok.apiKeyEnc), 'sk-demo-bak-byok-333333');
    } finally {
      await srvBakA.close();
      await srvBakB.close();
      try { fs.rmSync(tmpBakA, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch {}
      try { fs.rmSync(tmpBakB, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch {}
    }
  } finally {
    await srv.close();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch {}
  }
});

test('55. [P0-1 / P0-2 / P0-3] 安装包解封 + 三层号池隔离 + 双区物理拆分 Fail-Closed 防秒删 + 夸克有界子树去广防越界', async () => {
  const {
    PURE_AD_SHORTCUT_EXTS,
    SOFTWARE_PACKAGE_EXTS,
    sniffMagicBytes,
    parseCloudFileTimeMs,
    shouldExpireCloudTempEntry,
    buildPublishedCloudDir,
    buildBridgeTmpCloudDir,
    isPublishedCloudPath,
  } = await import('../server/cloud/base.mjs');

  // 1) P0-1: 正常安装包 .exe / .apk / .msi / .dmg 默认放行，纯快捷引流后缀 .url / .lnk / .scr / .hta 与广告名安装包硬杀
  assert.ok(PURE_AD_SHORTCUT_EXTS.has('.url') && PURE_AD_SHORTCUT_EXTS.has('.lnk'));
  assert.ok(SOFTWARE_PACKAGE_EXTS.has('.exe') && SOFTWARE_PACKAGE_EXTS.has('.apk') && SOFTWARE_PACKAGE_EXTS.has('.msi') && SOFTWARE_PACKAGE_EXTS.has('.dmg'));
  assert.equal(isCloudAdFileName('Photoshop_2026_x64_Setup.exe'), false, '正常软件安装包 .exe 必须放行');
  assert.equal(isCloudAdFileName('冒个泡AI_2.1.2.apk'), false, '正常安卓安装包 .apk 必须放行');
  assert.equal(isCloudAdFileName('NodeJS_v22.msi'), false, '正常 .msi 安装包必须放行');
  assert.equal(isCloudAdFileName('CleanShotX.dmg'), false, '正常 macOS .dmg 安装包必须放行');
  assert.equal(isCloudAdFileName('点击跳转官网.url'), true, '纯引流快捷方式 .url 必须永久硬杀');
  assert.equal(isCloudAdFileName('扫码进群领福利.exe'), true, '命中引流广告词的 .exe 必须精准拦截');
  assert.equal(isCloudAdFileName('Photoshop_2026_x64_Setup.exe', [], { allowExecutablePackages: false }), true, '显式禁安装包策略时必须可拦截');

  const mzHeader = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
  assert.equal(sniffMagicBytes(mzHeader).safeForPromo, true, 'sniffMagicBytes 默认应放行合法 PE .exe');
  assert.equal(sniffMagicBytes(mzHeader, { allowExecutablePackages: false }).safeForPromo, false);
  assert.equal(sniffMagicBytes(mzHeader, { allowExecutablePackages: false }).danger, true);

  // 2) P0-2: parseCloudFileTimeMs 兼容全盘异构时间字段 & Fail-Closed 绝不秒删缺失/非法时间戳
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  const twoHoursAgoSec = Math.floor((nowMs - 2 * 3600 * 1000) / 1000);
  const thirtyHoursAgoIso = new Date(nowMs - 30 * 3600 * 1000).toISOString();
  assert.equal(parseCloudFileTimeMs({ server_mtime: twoHoursAgoSec }), twoHoursAgoSec * 1000);
  assert.equal(parseCloudFileTimeMs({ modified_time: thirtyHoursAgoIso }), Date.parse(thirtyHoursAgoIso));
  assert.equal(Number.isNaN(parseCloudFileTimeMs({ name: '无时间戳迅雷目录' })), true, '无任何时间字段必须返回 NaN 而非 0');
  assert.equal(Number.isNaN(parseCloudFileTimeMs({ updated_at: 'invalid-date', mod_time: NaN })), true);
  const cutoffMs = nowMs - 24 * 3600 * 1000;
  assert.equal(
    shouldExpireCloudTempEntry({ name: '刚创建无时间戳文件' }, cutoffMs),
    false,
    '时间戳缺失时必须 Fail-Closed 返回 false，绝不触发 now - 0 > ttl 1 秒秒删！'
  );
  assert.equal(
    shouldExpireCloudTempEntry({ modified_time: thirtyHoursAgoIso }, cutoffMs),
    true
  );

  const pubPath = buildPublishedCloudDir({ provider: 'quark', slug: 'AI课件大合集', now: new Date(nowMs) });
  const xlPubPath = buildPublishedCloudDir({ provider: 'xunlei', xunleiKeywordDir: '禾杨智库', slug: '游戏加速包', now: new Date(nowMs) });
  const tmpBridgePath = buildBridgeTmpCloudDir('job_p02_demo');
  assert.match(pubPath, /^\/HeyangPan_Published\/2026-12\/AI课件大合集$/);
  assert.equal(xlPubPath, '/禾杨智库/游戏加速包');
  assert.equal(tmpBridgePath, '/HeyangPan_Bridge_Tmp/job_p02_demo');
  assert.equal(isPublishedCloudPath(pubPath), true);

  // 3) P0-1 三层号池隔离 + P0-2 cleanupTempSpace 双保险防误删
  const tmp = makeTempDir('heyang-p0-12-');
  const deletedFids = [];
  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    startAutoPostTimer: false,
    providerFactory: ({ account }) => ({
      async checkAuthAndQuota() {
        return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 };
      },
      async ensureDir({ dirName }) {
        return { ok: true, fid: `fid_${dirName}` };
      },
      async listDir({ pdirFid }) {
        if (pdirFid === '0') {
          return {
            ok: true,
            files: [{ fid: 'fid_HeyangPan_Bridge_Tmp', file_name: 'HeyangPan_Bridge_Tmp', dir: true }],
          };
        }
        if (String(pdirFid).includes('HeyangPan_Bridge_Tmp')) {
          return {
            ok: true,
            files: [
              { fid: 'f_no_ts', file_name: '刚转存无时间戳目录', dir: true },
              { fid: 'f_active_ref', file_name: 'active_job', dir: true, updated_at: nowMs - 48 * 3600 * 1000 },
              { fid: 'f_expired_safe', file_name: 'old_expired_job', dir: true, updated_at: nowMs - 48 * 3600 * 1000 },
            ],
          };
        }
        return { ok: true, files: [] };
      },
      async deleteFiles(arg) {
        const list = Array.isArray(arg) ? arg : Array.isArray(arg?.fids) ? arg.fids : [];
        deletedFids.push(...list.map((x) => ({ accountId: account.id, fid: x })));
        return { ok: true };
      },
    }),
  });
  try {
    const bridgeAcc = srv.runtime.pool.createAccount({
      provider: 'quark',
      name: '夸克过桥洗包小号',
      poolRole: 'bridge_only',
      credential: 'cookie=qk_bridge_only_1',
      tempDir: '/HeyangPan_Bridge_Tmp',
      tempTtlHours: 24,
    });
    const pubAcc = srv.runtime.pool.createAccount({
      provider: 'quark',
      name: '夸克对外发链母号',
      poolRole: 'publish_share',
      credential: 'cookie=qk_pub_share_1',
      tempDir: '/HeyangPan_Published', // 故意配错为发布区，验证 cleanupTempSpace 硬拒绝扫描发布区！
      tempTtlHours: 1,
    });

    // 对外发链选号绝不命中 bridge_only 小号
    for (let i = 0; i < 5; i++) {
      const pickedPub = srv.runtime.pool.selectNextAccount('quark', { purpose: 'publish_share' });
      assert.equal(pickedPub?.id, pubAcc.id, 'publish_share 选号绝不可选中 bridge_only 过桥号');
    }
    // 跨盘源端洗包选号优先命中 bridge_only 小号
    const pickedBridge = srv.runtime.pool.selectNextAccount('quark', { purpose: 'source_bridge' });
    assert.equal(pickedBridge?.id, bridgeAcc.id, 'source_bridge 选号必须优先命中 bridge_only 洗包小号');

    // 在资料库登记一条指向 /HeyangPan_Bridge_Tmp/active_job 的活跃分享链，验证引用反查免删
    srv.runtime.library.createItem({
      title: '活跃引用保护测试资源',
      links: [
        {
          provider: 'quark',
          shareUrl: 'https://pan.quark.cn/s/activeRefProtected01',
          accountId: bridgeAcc.id,
          remotePath: '/HeyangPan_Bridge_Tmp/active_job',
          status: 'alive',
          alive: true,
        },
      ],
    });

    const cleanRes = await srv.runtime.pool.cleanupTempSpace({ accountId: pubAcc.id });
    assert.equal(cleanRes.results[0]?.protectedPublishedZone, true, 'cleanupTempSpace 必须硬禁止扫描 /HeyangPan_Published 发布区');
    assert.equal(deletedFids.length, 0);

    await srv.runtime.pool.cleanupTempSpace({ accountId: bridgeAcc.id });
    const bridgeDeleted = deletedFids.filter((x) => x.accountId === bridgeAcc.id).map((x) => x.fid);
    assert.deepEqual(
      bridgeDeleted,
      ['f_expired_safe'],
      '无时间戳条目(f_no_ts)与资料库活跃引用条目(f_active_ref)必须免删，仅删除真正超期无引用的 f_expired_safe'
    );
  } finally {
    await srv.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  // 4) P0-3: QuarkPanHttpProvider.transferShareUrl 严锁本次转存子树，绝不误删同目录历史资产且能清第 3 层广告
  const qkDeleted = [];
  const qkRenamed = [];
  const mockQuarkHttp = async (reqUrl, init = {}) => {
    const u = String(reqUrl);
    const bodyObj = init?.body ? JSON.parse(String(init.body)) : {};
    if (u.includes('/share/sharepage/token')) {
      return mockJsonRes({ code: 0, data: { stoken: 'st_p03' } });
    }
    if (u.includes('/share/sharepage/detail')) {
      return mockJsonRes({
        code: 0,
        data: { list: [{ fid: 'src_dir_1', file_name: '夸克课程包', dir: true, share_fid_token: 'tok_1' }] },
      });
    }
    if (u.includes('/share/sharepage/save')) {
      return mockJsonRes({ code: 0, data: { task_id: 'task_save_p03' } });
    }
    if (u.includes('/task')) {
      return mockJsonRes({
        code: 0,
        data: { status: 2, finish: true, save_as: { save_as_top_fids: ['my_new_root_dir'] } },
      });
    }
    if (u.includes('/file/sort')) {
      const pdir = new URL(u).searchParams.get('pdir_fid');
      if (pdir === 'shared_parent_dir') {
        // 同父目录下既有别人的老资产 sibling_keep_ad_like_name，也绝不能被越界扫到！
        return mockJsonRes({
          code: 0,
          data: {
            list: [
              { fid: 'sibling_old_asset', file_name: '更多资源老历史目录_绝不可越界碰.txt', dir: false, size: 120 },
              { fid: 'my_new_root_dir', file_name: '【引流前缀】夸克课程包', dir: true, size: 0 },
            ],
          },
        });
      }
      if (pdir === 'my_new_root_dir') {
        return mockJsonRes({
          code: 0,
          data: {
            list: [
              { fid: 'sub_lv2_dir', file_name: '第1章', dir: true },
              { fid: 'good_exe', file_name: '课程配套软件_Setup.exe', dir: false, size: 102400 },
            ],
          },
        });
      }
      if (pdir === 'sub_lv2_dir') {
        return mockJsonRes({
          code: 0,
          data: {
            list: [
              { fid: 'nested_ad_url', file_name: '点击进群领福利.url', dir: false, size: 64 },
              { fid: 'nested_ad_txt', file_name: '更多资源加微信.txt', dir: false, size: 88 },
              { fid: 'good_pdf', file_name: '01_核心讲义.pdf', dir: false, size: 40960 },
            ],
          },
        });
      }
      return mockJsonRes({ code: 0, data: { list: [] } });
    }
    if (u.includes('/file/delete')) {
      qkDeleted.push(...(bodyObj.filelist || []));
      return mockJsonRes({ code: 0, data: {} });
    }
    if (u.includes('/file/rename')) {
      qkRenamed.push({ fid: bodyObj.fid, fileName: bodyObj.file_name });
      return mockJsonRes({ code: 0, data: {} });
    }
    return mockJsonRes({ code: 0, data: {} });
  };

  const qkClient = new QuarkPanHttpProvider({ cookie: '__puus=demo_p03', httpClient: mockQuarkHttp, pollIntervalMs: 0 });
  const trRes = await qkClient.transferShareUrl({
    shareUrl: 'https://pan.quark.cn/s/p03boundedtest',
    toPdirFid: 'shared_parent_dir',
    cleanAds: true,
    autoRename: true,
  });
  assert.equal(trRes.ok, true);
  assert.equal(qkDeleted.includes('sibling_old_asset'), false, 'P0-3: 绝对禁止越界删除同父目录下非本次转存的既有文件');
  assert.equal(qkDeleted.includes('good_exe'), false, 'P0-1: 子目录内的正常软件安装包 .exe 绝不可被误删');
  assert.deepEqual(qkDeleted.sort(), ['nested_ad_txt', 'nested_ad_url'], 'P0-3: 必须递归清除深层子目录内的引流 .url 与广告 .txt');
});

test('56. [P1-1 / P1-2 / P1-3 / P1-4] 真带码测活去假绿灯 + 禁拿源分享ID串链 + 百度去广无密链 + 夸克/迅雷中文口令持久化', async () => {
  // 1) P1-1: probeBaidu 带码走 /share/verify + /share/list，probeXunlei 带码走 /drive/v1/share，needs_pwd 恒 alive:null
  let bdVerifyCalled = false;
  let bdListSawBdclnd = false;
  let xlSharePassSaw = '';
  const mockProbeHttp = async (reqUrl, init = {}) => {
    const u = String(reqUrl);
    if (u.includes('pan.baidu.com/share/init')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        async text() {
          return '<html><title>请输入提取码_百度网盘</title></html>';
        },
      };
    }
    if (u.includes('pan.baidu.com/share/verify')) {
      bdVerifyCalled = true;
      const bodyStr = String(init?.body || '');
      if (bodyStr.includes('pwd=bd88')) {
        return mockJsonRes({ errno: 0, randsk: 'BDCLND_VERIFIED_TOKEN_88' });
      }
      return mockJsonRes({ errno: -12, err_msg: '提取码错误' });
    }
    if (u.includes('pan.baidu.com/share/list')) {
      const ck = String(init?.headers?.Cookie || '');
      if (ck.includes('BDCLND=BDCLND_VERIFIED_TOKEN_88')) {
        bdListSawBdclnd = true;
        return mockJsonRes({
          errno: 0,
          title: '百度带码实测通过大包',
          list: [{ fs_id: 9001, server_filename: '高级教程.mp4', size: 1200 * 1024 * 1024, isdir: 0 }],
        });
      }
      return mockJsonRes({ errno: -9 });
    }
    if (u.includes('api-pan.xunlei.com/drive/v1/share')) {
      const parsed = new URL(u);
      xlSharePassSaw = parsed.searchParams.get('pass_code') || '';
      if (!xlSharePassSaw) {
        return mockJsonRes({ share_status: 'PASS_CODE_EMPTY', title: '迅雷加密包' });
      }
      return mockJsonRes({
        share_status: 'OK',
        title: '迅雷带码实测通过大包',
        files: [{ id: 'xl_f_1', name: '游戏客户端.zip', size: '2147483648' }],
      });
    }
    return mockJsonRes({});
  };

  const bdNoPwd = await probeShareLinkMultiDisk('https://pan.baidu.com/s/1NeedsPwdDemo01', {
    httpClient: mockProbeHttp,
  });
  assert.equal(bdNoPwd.status, 'needs_pwd');
  assert.equal(bdNoPwd.alive, null, 'P1-1: 无提取码的加密链 alive 必须为 null，严禁伪装成 true 假绿灯');

  const bdWithPwd = await probeShareLinkMultiDisk('https://pan.baidu.com/s/1NeedsPwdDemo01', {
    passcode: 'bd88',
    httpClient: mockProbeHttp,
  });
  assert.equal(bdVerifyCalled && bdListSawBdclnd, true, 'probeBaidu 必须真实调用 /share/verify 并携带 BDCLND 访问 /share/list');
  assert.equal(bdWithPwd.status, 'alive');
  assert.equal(bdWithPwd.alive, true);
  assert.equal(bdWithPwd.sizeBytes, 1200 * 1024 * 1024);

  const xlNoPwd = await probeShareLinkMultiDisk('https://pan.xunlei.com/s/VNxlNeedsPwd01', {
    httpClient: mockProbeHttp,
  });
  assert.equal(xlNoPwd.status, 'needs_pwd');
  assert.equal(xlNoPwd.alive, null);

  const xlWithPwd = await probeShareLinkMultiDisk('https://pan.xunlei.com/s/VNxlNeedsPwd01', {
    passcode: 'xl66',
    httpClient: mockProbeHttp,
  });
  assert.equal(xlSharePassSaw, 'xl66');
  assert.equal(xlWithPwd.status, 'alive');
  assert.equal(xlWithPwd.alive, true);

  // 2) P1-2 & P1-3 & P1-4: 百度与迅雷异步转存未获新 ID 时绝不拿源分享 ID 建链；百度去广 + 无密链；夸克/迅雷中文口令提取
  let bdShareBodyStr = '';
  const bdClientUnresolved = new BaiduPanHttpProvider({
    cookie: 'BDUSS=demo_p12; STOKEN=demo_st',
    httpClient: async (reqUrl, init = {}) => {
      const u = String(reqUrl);
      if (u.includes('xpan/multimedia') || u.includes('/api/gettemplatevariable')) {
        return mockJsonRes({ errno: 0, result: { bdstoken: 'bdst_p12' } });
      }
      if (u.includes('/share/list')) {
        return mockJsonRes({ errno: 0, shareid: 112233, uk: 445566, list: [{ fs_id: 777888, server_filename: '别人的源文件.zip', isdir: 0 }] });
      }
      if (u.includes('/share/transfer')) {
        // 模拟异步转存未返回新 fs_id，且目标目录轮询也未出现
        return mockJsonRes({ errno: 0, task_id: 998877, extra: { list: [] } });
      }
      if (u.includes('method=list')) {
        return mockJsonRes({ errno: 0, list: [] });
      }
      if (u.includes('/share/set')) {
        bdShareBodyStr = String(init?.body || '');
        return mockJsonRes({ errno: 0, link: 'https://pan.baidu.com/s/1NoPwdDirect01' });
      }
      return mockJsonRes({ errno: 0 });
    },
  });
  const bdUnres = await bdClientUnresolved.transferShareUrl({
    shareUrl: 'https://pan.baidu.com/s/1StrangerSrc01',
    toDir: '/HeyangPan_Published/2026-12/test_unres',
    pollDelaysMs: [0],
  });
  assert.equal(bdUnres.ok, false);
  assert.equal(bdUnres.code, 'BAIDU_ASYNC_FSID_UNRESOLVED', 'P1-2: 百度异步转存未拿到自有新 fs_id 时必须报错拦截，绝不可回退源分享 fsIds');

  // P1-4 百度无密建链：不传 password 时 schannel=0 且不塞 4 位随机提取码
  const bdNoPwdShare = await bdClientUnresolved.createShareLink({ fids: ['123456'], password: '' });
  assert.equal(bdNoPwdShare.ok, true);
  assert.equal(bdNoPwdShare.passcode, '', 'P1-4: 百度不传密码时必须生成无提取码公开直达链');
  assert.ok(bdShareBodyStr.includes('schannel=0'), `百度无密分享必须使用 schannel=0，实际: ${bdShareBodyStr}`);

  // P1-3 百度同盘转存接入有界递归 cleanAds
  const bdDeletedPaths = [];
  let bdTransferred = false;
  const bdCleanClient = new BaiduPanHttpProvider({
    cookie: 'BDUSS=demo_p13; STOKEN=demo_st',
    httpClient: async (reqUrl, init = {}) => {
      const u = String(reqUrl);
      if (u.includes('/api/gettemplatevariable')) return mockJsonRes({ errno: 0, result: { bdstoken: 'bdst_p13' } });
      if (u.includes('/share/list')) {
        return mockJsonRes({ errno: 0, shareid: 11, uk: 22, list: [{ fs_id: 333, server_filename: '精品资料目录', isdir: 1 }] });
      }
      if (u.includes('/share/transfer')) {
        bdTransferred = true;
        return mockJsonRes({
          errno: 0,
          extra: { list: [{ to_fs_id: 55501, to: '/HeyangPan_Published/2026-12/clean_demo/精品资料目录' }] },
        });
      }
      if (u.includes('/api/list')) {
        const dirParam = new URL(u).searchParams.get('dir') || '';
        if (dirParam === '/HeyangPan_Published/2026-12/clean_demo') {
          return mockJsonRes({
            errno: 0,
            list: bdTransferred
              ? [{ fs_id: 55501, path: '/HeyangPan_Published/2026-12/clean_demo/精品资料目录', server_filename: '精品资料目录', isdir: 1 }]
              : [],
          });
        }
        if (dirParam.endsWith('/精品资料目录')) {
          return mockJsonRes({
            errno: 0,
            list: [
              { fs_id: 55502, path: `${dirParam}/点击进群引流.url`, server_filename: '点击进群引流.url', isdir: 0 },
              { fs_id: 55503, path: `${dirParam}/正文讲义.pdf`, server_filename: '正文讲义.pdf', isdir: 0 },
            ],
          });
        }
        return mockJsonRes({ errno: 0, list: [] });
      }
      if (u.includes('filemanager') && u.includes('opera=delete')) {
        const fl = new URLSearchParams(String(init?.body || '')).get('filelist') || '[]';
        bdDeletedPaths.push(...JSON.parse(fl));
        return mockJsonRes({ errno: 0 });
      }
      return mockJsonRes({ errno: 0 });
    },
  });
  const bdCleanRes = await bdCleanClient.transferShareUrl({
    shareUrl: 'https://pan.baidu.com/s/1CleanAdsDemo',
    toDir: '/HeyangPan_Published/2026-12/clean_demo',
    cleanAds: true,
    pollDelaysMs: [0],
  });
  assert.equal(bdCleanRes.ok, true);
  assert.deepEqual(bdDeletedPaths, ['/HeyangPan_Published/2026-12/clean_demo/精品资料目录/点击进群引流.url'], 'P1-3: 百度同盘转存必须自动清除子目录引流垃圾');

  // P1-2 & P1-4 迅雷禁回显源 ID + 移除 WithPassCodeInLink:'true' + 提取中文口令
  let xlCreateShareBody = null;
  const xlClient = new XunleiPanHttpProvider({
    credential: {
      access_token: 'xl_at_p12',
      refresh_token: 'xl_rt_p12',
      captcha_token: 'xl_cap_p12',
      client_id: 'Xqp0kJBXWhwatpB6',
      expires_at: Date.now() + 3600 * 1000,
    },
    pollIntervalMs: 0,
    httpClient: async (reqUrl, init = {}) => {
      const u = String(reqUrl);
      if (u.includes('/auth/')) {
        return mockJsonRes({ access_token: 'xl_at_p12', refresh_token: 'xl_rt_p12', expires_in: 7200 });
      }
      if (u.includes('/captcha/')) {
        return mockJsonRes({ captcha_token: 'xl_cap_p12', expires_in: 300 });
      }
      if (u.includes('/drive/v1/share') && (!init?.method || init.method === 'GET')) {
        return mockJsonRes({ share_status: 'OK', pass_code_token: 'pct_1', files: [{ id: 'src_stranger_xl_1', name: '源包.zip' }] });
      }
      if (u.includes('/drive/v1/share/restore')) {
        return mockJsonRes({ restore_task_id: 'rt_1', params: { trace_file_id: 'src_stranger_xl_1' } });
      }
      if (u.includes('/drive/v1/tasks/')) {
        return mockJsonRes({ phase: 'PHASE_TYPE_COMPLETE', progress: 100 });
      }
      if (u.includes('/drive/v1/files') && (!init?.method || init.method === 'GET')) {
        return mockJsonRes({ files: [] });
      }
      if (u.includes('/drive/v1/share') && init?.method === 'POST') {
        xlCreateShareBody = JSON.parse(String(init.body || '{}'));
        return mockJsonRes({
          share_id: 'xl_sh_01',
          share_url: 'https://pan.xunlei.com/s/VNxlOwn01',
          pass_code: '6688',
          share_text: '复制整段口令打开迅雷「禾杨精选工具合集」#迅雷口令#XL998877#',
        });
      }
      return mockJsonRes({});
    },
  });
  const xlUnres = await xlClient.transferShareUrl({
    shareUrl: 'https://pan.xunlei.com/s/VNxlSrcStranger',
    targetDirFid: 'xl_target_dir_1',
  });
  assert.equal(xlUnres.ok, false);
  assert.equal(xlUnres.code, 'XUNLEI_RESTORE_ID_UNRESOLVED', 'P1-2: 迅雷转存仅回显源分享 fileId 且目标目录未查到新 ID 时必须拦截报错');

  const xlShare = await xlClient.createShareLink({ fids: ['my_own_xl_fid_1'], title: '禾杨精选工具合集' });
  assert.equal(xlShare.ok, true);
  assert.equal(xlCreateShareBody?.params?.WithPassCodeInLink, undefined, 'P1-4: 迅雷建链必须移除硬编码 WithPassCodeInLink:true');
  assert.ok(xlShare.clipboard_token.includes('#迅雷口令#XL998877#'), 'P1-4: 迅雷建链必须提取并保留中文剪贴板口令');

  // P1-4 夸克 /share/password 中文口令提取
  const qkTokenClient = new QuarkPanHttpProvider({
    cookie: '__puus=demo_p14',
    pollIntervalMs: 0,
    httpClient: async (reqUrl) => {
      const u = String(reqUrl);
      if (u.endsWith('/share') || u.includes('/share?')) return mockJsonRes({ code: 0, data: { task_id: 'qk_sh_t1' } });
      if (u.includes('/task')) return mockJsonRes({ code: 0, data: { status: 2, finish: true, share_id: 'qk_sid_01' } });
      if (u.includes('/share/password')) {
        return mockJsonRes({
          code: 0,
          data: {
            share_url: 'https://pan.quark.cn/s/qkTokenDemo01',
            passcode: '',
            share_key: '/~7a8b9c禾杨夸克口令~/',
          },
        });
      }
      return mockJsonRes({ code: 0, data: {} });
    },
  });
  const qkShareRes = await qkTokenClient.createShareLink({ fids: ['qk_f_01'], title: '夸克口令测试包' });
  assert.equal(qkShareRes.ok, true);
  assert.equal(qkShareRes.clipboard_token, '/~7a8b9c禾杨夸克口令~/');
});

test('57. [P1-5 / P1-6 / P1-9 + 联动回执] 迅雷右豹4字目录强绑与1GB限额 + 双轨0重复转存 + 阿里建链限流熔断 & GDrive NOTICE免误红', async () => {
  const tmp = makeTempDir('heyang-p1-569-');
  let quarkTransferCount = 0;
  let aliyunFailDailyLimit = false;
  const xunleiEnsuredDirs = [];

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    startAutoPostTimer: false,
    providerFactory: ({ account }) => {
      if (account.provider === 'quark') {
        return {
          async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 }; },
          async ensureDir({ dirName }) { return { ok: true, fid: `qk_dir_${dirName}` }; },
          async transferShareUrl() {
            quarkTransferCount += 1;
            return {
              ok: true,
              saved_fids: ['qk_landed_1'],
              fids: ['qk_landed_1'],
              files: [{ fid: 'qk_landed_1', file_name: '全栈工具箱Setup.exe', relPath: '全栈工具箱Setup.exe', size: 300 * 1024 * 1024, dir: false }],
            };
          },
          async listSavedFiles() {
            return {
              ok: true,
              files: [{ fid: 'qk_landed_1', file_name: '全栈工具箱Setup.exe', relPath: '全栈工具箱Setup.exe', size: 300 * 1024 * 1024, dir: false }],
              totalBytes: 300 * 1024 * 1024,
            };
          },
          async listDir() {
            return {
              ok: true,
              files: [{ fid: 'qk_landed_1', file_name: '全栈工具箱Setup.exe', size: 300 * 1024 * 1024, dir: false }],
            };
          },
          async getDownloadUrl() { return { ok: false, code: 'LOCAL_BRIDGE_FALLBACK' }; },
          async downloadFileToLocal(_fid, localPath) {
            fs.mkdirSync(path.dirname(localPath), { recursive: true });
            fs.writeFileSync(localPath, Buffer.alloc(1024, 0x61));
            return { ok: true, localPath, size: 1024 };
          },
          async deleteFiles() { return { ok: true }; },
          async createShareLink() {
            return {
              ok: true,
              share_url: 'https://pan.quark.cn/s/qkDualTrackOnce01',
              passcode: '',
              clipboard_token: '/~夸克中文口令8899~/',
            };
          },
        };
      }
      if (account.provider === 'baidu') {
        return {
          async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 }; },
          async ensureDir({ dirName }) { return { ok: true, fid: `bd_dir_${dirName}` }; },
          async uploadLocalFile({ localPath, targetDir }) {
            return { ok: true, verified: true, fs_id: 'bd_up_1', fid: 'bd_up_1', path: `${targetDir}/${path.basename(localPath)}`, size: 300 * 1024 * 1024 };
          },
          async createShareLink() {
            return { ok: true, share_url: 'https://pan.baidu.com/s/1bdDualTrack01', passcode: '' };
          },
        };
      }
      if (account.provider === 'xunlei') {
        return {
          async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 }; },
          async ensureDir({ dirName }) {
            xunleiEnsuredDirs.push(dirName);
            return { ok: true, fid: `xl_dir_${dirName}` };
          },
          async uploadLocalFile({ localPath }) {
            return { ok: true, verified: true, fid: 'xl_up_1', file_name: path.basename(localPath), size: 300 * 1024 * 1024 };
          },
          async createShareLink() {
            return {
              ok: true,
              share_url: 'https://pan.xunlei.com/s/VNxlVerifiedDir01',
              passcode: '6688',
              clipboard_token: '#迅雷中文口令6688#',
            };
          },
        };
      }
      if (account.provider === 'aliyun') {
        return {
          async checkAuthAndQuota() { return { ok: true, total_capacity: 2e12, use_capacity: 1e11, free_capacity: 1.9e12 }; },
          async ensureDir({ dirName }) { return { ok: true, fid: `ali_dir_${dirName}` }; },
          async uploadLocalFile({ localPath }) {
            return { ok: true, verified: true, fid: 'ali_up_1', file_name: path.basename(localPath), size: 300 * 1024 * 1024 };
          },
          async createShareLink() {
            if (aliyunFailDailyLimit) {
              return { ok: false, code: 'CreateShareCountExceed', message: '今日创建分享次数已达上限 (ShareLink.ExceedDailyLimit)' };
            }
            return { ok: true, share_url: 'https://www.alipan.com/s/aliOk01', passcode: '' };
          },
        };
      }
      return null;
    },
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克发链号', credential: 'ck=qk1' });
    srv.runtime.pool.createAccount({ provider: 'baidu', name: '百度发链号', credential: 'BDUSS=bd1' });
    const xlAcc = srv.runtime.pool.createAccount({ provider: 'xunlei', name: '迅雷未绑右豹号', credential: { refresh_token: 'xl1' } });
    const aliAcc = srv.runtime.pool.createAccount({ provider: 'aliyun', name: '阿里限流测试号', credential: { refresh_token: 'ali1' } });

    // 1) P1-5: 未配置右豹 4 字目录时，预检与 enforceXunleiKeywordDir 必须硬拦返回 400 XUNLEI_KEYWORD_DIR_REQUIRED
    const preBlocked = await fetch(`${url}/api/pool/xunlei-preflight`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: xlAcc.id }),
    });
    assert.equal(preBlocked.status, 400);
    assert.equal((await preBlocked.json()).code, 'XUNLEI_KEYWORD_DIR_REQUIRED');

    const relayBlocked = await fetch(`${url}/api/discover/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shareUrl: 'https://pan.quark.cn/s/srcDemoP15',
        targetProviders: ['quark', 'xunlei'],
        enforceXunleiKeywordDir: true,
      }),
    });
    assert.equal(relayBlocked.status, 400);
    assert.equal((await relayBlocked.json()).code, 'XUNLEI_KEYWORD_DIR_REQUIRED');

    // 配置右豹 4 字目录「禾杨智库」后放行，且验证 P1-6 同盘+跨盘双轨仅调用 1 次源盘 transferShareUrl！
    await fetch(`${url}/api/pool/accounts/${encodeURIComponent(xlAcc.id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ xunleiKeywordDir: '禾杨智库' }),
    });

    quarkTransferCount = 0;
    const dualRes = await (
      await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.quark.cn/s/srcDualTrackOnce',
          title: '全栈工具箱合集',
          targetProviders: ['quark', 'baidu', 'xunlei'],
          enforceXunleiKeywordDir: true,
          saveToLibrary: true,
        }),
      })
    ).json();

    assert.equal(dualRes.ok, true, `双轨同步应成功，实际: ${JSON.stringify(dualRes)}`);
    assert.equal(quarkTransferCount, 1, 'P1-6: 同盘(Track A)+跨盘(Track B)双轨同步对同一源链绝不可重复转存第 2 次！');
    assert.equal(dualRes.xunleiKeywordDirVerified, true, '联动回执必须包含 xunleiKeywordDirVerified: true');
    assert.equal(dualRes.quarkClipboardToken, '/~夸克中文口令8899~/', '联动回执必须包含 quarkClipboardToken');
    assert.equal(dualRes.below800MbWarning, true, '300MB < 800MB 时联动回执必须返回 below800MbWarning: true');
    assert.ok(dualRes.totalBytes > 0, '联动回执必须返回 totalBytes');
    assert.ok(xunleiEnsuredDirs.includes('禾杨智库'), `迅雷必须落入 4 字右豹专属目录，实际: ${JSON.stringify(xunleiEnsuredDirs)}`);

    // 验证中文口令已持久化写入 library_links.clipboard_token
    const storedItem = srv.runtime.library.getItem(dualRes.libraryItem.id);
    const qkStoredLink = storedItem.links.find((l) => l.provider === 'quark');
    const xlStoredLink = storedItem.links.find((l) => l.provider === 'xunlei');
    assert.equal(qkStoredLink?.clipboardToken, '/~夸克中文口令8899~/');
    assert.equal(xlStoredLink?.clipboardToken, '#迅雷中文口令6688#');

    // 2) P1-9: 阿里云盘触发每日分享上限自动 tripCircuit 熔断冷却
    aliyunFailDailyLimit = true;
    await fetch(`${url}/api/discover/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shareUrl: 'https://pan.quark.cn/s/srcAliLimitDemo',
        title: '阿里限流测试',
        targetProviders: ['aliyun'],
      }),
    });
    const aliRowAfter = srv.runtime.pool.getAccountRow(aliAcc.id);
    assert.ok(
      aliRowAfter.circuit_open_until && Date.parse(aliRowAfter.circuit_open_until) > Date.now(),
      'P1-9: 阿里云盘触发每日建链上限时必须自动触发 tripCircuit 冷却熔断'
    );

    // 3) P1-9: Google Drive rclone 仅输出 NOTICE: 时绝不误标红
    const gdNoticeClient = new GoogleDriveColdBackupProvider({
      remoteName: 'gdrive',
      baseDir: 'HeyangBackup',
      rcloneBin: 'mock-rclone',
      execFileFn: async (_bin, args) => {
        if (args[0] === 'about') {
          const err = new Error('about notice');
          err.stderr = '2026/12/10 12:00:00 NOTICE: Config file "/tmp/rclone.conf" not found - using defaults';
          throw err;
        }
        if (args[0] === 'lsjson') {
          return { stdout: '[{"Name":"backup_ok.zip","Size":1024}]', stderr: '2026/12/10 12:00:01 NOTICE: benign warning' };
        }
        return { stdout: '{}', stderr: '' };
      },
    });
    const gdProbe = await gdNoticeClient.checkAuthAndQuota();
    assert.equal(gdProbe.ok, true, 'P1-9: rclone stderr 仅有 NOTICE 且 lsjson 连通正常时必须判定 ok:true，绝不误标红');

    // 4) P1-5: 迅雷 1GB 日上传限额错误码精准识别
    const xlLimitClient = new XunleiPanHttpProvider({
      credential: {
        access_token: 'xl_at',
        refresh_token: 'xl_rt',
        captcha_token: 'xl_cap',
        expires_at: Date.now() + 3600 * 1000,
      },
      httpClient: async (reqUrl) => {
        const u = String(reqUrl);
        if (u.includes('/auth/')) {
          return mockJsonRes({ access_token: 'xl_at', refresh_token: 'xl_rt', expires_in: 7200 });
        }
        if (u.includes('/captcha/')) {
          return mockJsonRes({ captcha_token: 'xl_cap', expires_in: 300 });
        }
        return mockJsonRes({ error: 'upload_traffic_exceeded', error_code: 40001, error_description: '非会员每日上传流量已达 1GB 上限' }, 400);
      },
    });
    const localSample = path.join(tmp, 'sample_1gb.bin');
    fs.writeFileSync(localSample, 'hello');
    const xlUpRes = await xlLimitClient.uploadLocalFile({ localPath: localSample, targetDirFid: '' });
    assert.equal(xlUpRes.ok, false);
    assert.equal(xlUpRes.code, 'XUNLEI_DAILY_UPLOAD_LIMIT_1GB');
  } finally {
    await srv.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('58. [P1-7 / P1-8] 资料库归一化去重清洗脚本（dry-run只读 + apply幂等合并回填）+ so.heyangai.com 分组报文全命中解析', async () => {
  const { runLibraryDedupeOnFile } = await import('../scripts/dedupe-library.mjs');
  const tmp = makeTempDir('heyang-p1-78-');
  const dataDir = path.join(tmp, 'data');
  const dbFilePath = path.join(dataDir, 'heyang-pan.db');

  // 1) P1-7: 在隔离库构造 4 组共 10 条重复标题记录（含 size_bytes=0 待回填）
  const srv = createPanWorkbenchServer({ dataDir, startAutoPostTimer: false });
  let keepTotalLinks = 0;
  try {
    const groups = [
      ['《Python全栈实战》', 'Python全栈实战 - 夸克网盘下载链接', 'Python全栈实战_a1b2c3d4'],
      ['AI绘画ComfyUI整合包', '【AI绘画ComfyUI整合包】'],
      ['柯桥轻纺电商运营SOP', '【柯桥轻纺电商运营SOP】百度网盘分享地址', '柯桥轻纺电商运营SOP '],
      ['剪映专业版绿色工具箱', '《剪映专业版绿色工具箱》'],
    ];
    let seq = 0;
    for (const grp of groups) {
      for (let i = 0; i < grp.length; i++) {
        seq += 1;
        keepTotalLinks += 1;
        srv.runtime.library.createItem({
          title: grp[i],
          sizeBytes: i === grp.length - 1 ? 1500 * 1024 * 1024 : 0, // 主条故意 0 字节，验证从被合并条回填体积！
          subItems: [`子作品_${seq}`],
          links: [
            {
              provider: i % 2 === 0 ? 'quark' : 'baidu',
              shareUrl: i % 2 === 0 ? `https://pan.quark.cn/s/dedupeDemo${seq}` : `https://pan.baidu.com/s/1dedupeDemo${seq}`,
              status: 'alive',
              alive: true,
            },
          ],
        });
      }
    }
    assert.equal(srv.runtime.library.listItems({ limit: 50 }).items.length, 10);
  } finally {
    await srv.close();
  }

  // dry-run 必须只读识别 4 组（10 -> 4），绝不删减数据库行数
  const dryReport = await runLibraryDedupeOnFile(dbFilePath, { dryRun: true, probeZeroSize: false });
  assert.equal(dryReport.mode, 'dry-run');
  assert.equal(dryReport.mergedGroupsCount, 4);
  assert.equal(dryReport.deletedDuplicateItems, 6);

  const checkDb1 = new PanDatabase({ dataDir });
  assert.equal(checkDb1.db.prepare('SELECT COUNT(*) AS c FROM library_items').get().c, 10, 'dry-run 绝不可改动任何行');
  checkDb1.close();

  // apply 安全合并为 4 条、保留全部 10 条网盘链接且全部回填 size_bytes > 0
  const applyReport = await runLibraryDedupeOnFile(dbFilePath, { dryRun: false, probeZeroSize: false });
  assert.equal(applyReport.mode, 'apply');
  assert.equal(applyReport.mergedGroupsCount, 4);
  assert.equal(applyReport.deletedDuplicateItems, 6);
  assert.equal(applyReport.totalItemsAfter, 4);

  // 二次执行 apply 严格幂等（0 组待合并）
  const idempotentReport = await runLibraryDedupeOnFile(dbFilePath, { dryRun: false, probeZeroSize: false });
  assert.equal(idempotentReport.mergedGroupsCount, 0);
  assert.equal(idempotentReport.deletedDuplicateItems, 0);

  const checkDb2 = new PanDatabase({ dataDir });
  const remainRows = checkDb2.db.prepare('SELECT id, title, size_bytes FROM library_items').all();
  const remainLinks = checkDb2.db.prepare('SELECT COUNT(*) AS c FROM library_links').get().c;
  assert.equal(remainRows.length, 4);
  assert.equal(remainLinks, keepTotalLinks, '合并重复条目必须 100% 汇聚保留全部有效网盘链接');
  assert.ok(remainRows.every((r) => Number(r.size_bytes) > 0), 'size_bytes=0 的主记录必须从同组或体积线索中完成回填');
  checkDb2.close();

  // 2) P1-8: 模拟 https://so.heyangai.com/api/public/search 真实报文（分组 items + merged_by_type + 兄弟多盘同合集）
  const hubPayload = {
    code: 0,
    message: 'ok',
    data: {
      total: 1,
      items: [
        {
          id: 'hub_item_garen_01',
          title: 'G-盖伦AI工具大合集（16GB）',
          category: 'toolkit',
          size_bytes: 17179869184,
          size_text: '16.0 GB',
          is_collection_match: true,
          matched_sub_item: '冒个泡 AI_2.1.2_x64-setup.exe',
          sub_items_count: 33,
          sub_items: ['冒个泡 AI_2.1.2_x64-setup.exe', '剪映字幕助手.exe'],
          links: [
            { provider: 'quark', url: 'https://pan.quark.cn/s/hubGarenQuark01', passcode: '' },
            { provider: 'baidu', url: 'https://pan.baidu.com/s/1hubGarenBaidu01', passcode: 'bd11' },
            { provider: 'xunlei', url: 'https://pan.xunlei.com/s/VNhubGarenXl01', passcode: 'xl22' },
          ],
        },
      ],
      merged_by_type: {
        quark: [{ url: 'https://pan.quark.cn/s/hubGarenQuark01', note: 'G-盖伦AI工具大合集（16GB）' }],
        baidu: [{ url: 'https://pan.baidu.com/s/1hubGarenBaidu01', password: 'bd11', note: 'G-盖伦AI工具大合集（16GB）' }],
        xunlei: [{ url: 'https://pan.xunlei.com/s/VNhubGarenXl01', password: 'xl22', note: 'G-盖伦AI工具大合集（16GB）' }],
      },
    },
  };

  const srvHub = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'hub_data'),
    seedOfficialSource: true,
    startAutoPostTimer: false,
    httpClient: async (reqUrl) => {
      const u = String(reqUrl);
      if (u.includes('so.heyangai.com')) return mockJsonRes(hubPayload);
      return mockJsonRes({});
    },
  });
  try {
    // 即使本机私有资料库已收录其中夸克链，SearchGateway 也绝不可用 privateUrlKeys 误吞百度与迅雷兄弟链！
    srvHub.runtime.library.createItem({
      title: 'G-盖伦AI工具大合集（16GB）',
      sizeBytes: 17179869184,
      links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/hubGarenQuark01', status: 'alive', alive: true }],
    });

    const hubSrc = srvHub.runtime.searchGateway
      .listSources()
      .find((s) => String(s.url || s.baseUrl || s.searchUrlTemplate || '').includes('so.heyangai.com'));
    assert.ok(hubSrc, '默认内置搜索源必须包含 so.heyangai.com');
    const testSrcRes = await srvHub.runtime.searchGateway.testSource(hubSrc.id);
    assert.equal(testSrcRes.ok, true);
    assert.equal(testSrcRes.sampleCount, 3, 'testSource 必须完整展开 items[].links 中的 3 条网盘链（绝不可 0 命中）');

    const searchRes = await srvHub.runtime.searchGateway.search({ query: '冒个泡', checkLinks: false });
    assert.equal(searchRes.ok, true);
    const listHits = searchRes.results || searchRes.items || [];
    const providersFound = [...new Set(listHits.map((x) => x.provider))].sort();
    assert.deepEqual(providersFound, ['baidu', 'quark', 'xunlei'], '本机已有夸克链时，聚合站同合集的百度与迅雷兄弟链必须完整保留！');
  } finally {
    await srvHub.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('59. [金风细雨楼利器 ① / ② / ④] 吞链同盘 0 流量秒级自愈并回推聚合站 + >800MB 分成门槛提示 + 给梨口令空目录夹带', async () => {
  const tmp = makeTempDir('heyang-weapons-124-');
  let copyCalls = 0;
  let renameCalls = 0;
  let hubPushPayloads = [];
  const createdCloudDirs = [];

  const srv = createPanWorkbenchServer({
    dataDir: path.join(tmp, 'data'),
    startAutoPostTimer: false,
    httpClient: async (reqUrl, init = {}) => {
      const u = String(reqUrl);
      if (u.includes('so.heyangai.com/api/webhook/ingest')) {
        hubPushPayloads.push(JSON.parse(String(init?.body || '{}')));
        return mockJsonRes({ ok: true, code: 0, message: 'pushed' });
      }
      if (u.includes('/share/sharepage/token')) {
        return mockJsonRes({ code: 41004, message: '分享已取消或失效' }, 200);
      }
      return mockJsonRes({ ok: true });
    },
    providerFactory: ({ account }) => ({
      async checkAuthAndQuota() { return { ok: true, total_capacity: 5e12, use_capacity: 1e12, free_capacity: 4e12 }; },
      async ensureDir({ parentFid, dirName }) {
        createdCloudDirs.push({ provider: account.provider, parentFid, dirName });
        return { ok: true, fid: `fid_${dirName}` };
      },
      async listDir({ pdirFid }) {
        if (pdirFid === '0') {
          return { ok: true, files: [{ fid: 'dir_pub_root', file_name: 'HeyangPan_Published', dir: true }] };
        }
        if (pdirFid === 'dir_pub_root') {
          return { ok: true, files: [{ fid: 'dir_pub_ym', file_name: '2026-12', dir: true }] };
        }
        if (pdirFid === 'dir_pub_ym') {
          return { ok: true, files: [{ fid: 'dir_swallowed', file_name: 'swallowed_asset_dir', dir: true }] };
        }
        if (pdirFid === 'dir_swallowed' || String(pdirFid).includes('swallowed_asset_dir')) {
          return {
            ok: true,
            files: [{ fid: 'still_alive_file_1', file_name: '热门工具包.zip', size: 1200 * 1024 * 1024, dir: false }],
          };
        }
        return { ok: true, files: [] };
      },
      async copyFiles({ fids, toPdirFid }) {
        copyCalls += 1;
        return { ok: true, copiedFids: fids.map((f) => `${f}_copy_in_${toPdirFid}`) };
      },
      async renameFile(fid, newName) {
        renameCalls += 1;
        return { ok: true, fid, name: newName };
      },
      async uploadLocalFile({ localPath }) {
        return { ok: true, verified: true, fid: 'up_geili_1', file_name: path.basename(localPath), size: 1024 };
      },
      async createShareLink() {
        return {
          ok: true,
          share_url: 'https://pan.quark.cn/s/healedZeroTraffic99',
          passcode: '',
          clipboard_token: '/~自愈新口令99~/',
        };
      },
    }),
  });

  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    const qkAcc = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克自愈母号', credential: 'ck=qk_heal' });

    // 配置一个启用的聚合搜盘站推送目标，验证自愈后自动回推
    srv.runtime.pushTargets.createTarget({
      name: '禾杨聚合搜盘站回推',
      preset: 'heyang_pan_hub',
      endpoint: 'https://so.heyangai.com/api/webhook/ingest',
      enabled: true,
      isDefault: true,
    });

    // 利器 ①：文件仍在网盘（remotePath 存在），仅公开分享链被吞标 dead -> 0 流量同盘复制微改名秒级自愈 + 自动回推
    const swItem = srv.runtime.library.createItem({
      title: '被吞链待自愈高分成大包',
      sizeBytes: 1200 * 1024 * 1024,
      links: [
        {
          provider: 'quark',
          shareUrl: 'https://pan.quark.cn/s/oldSwallowedDead01',
          accountId: qkAcc.id,
          remotePath: '/HeyangPan_Published/2026-12/swallowed_asset_dir',
          status: 'dead',
          alive: false,
        },
      ],
    });
    assert.equal(swItem.below800MbWarning, false, '1.2GB >= 800MB 不应报低于 800MB 警告');

    const healRes = await (
      await fetch(`${url}/api/library/${encodeURIComponent(swItem.id)}/heal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(healRes.ok, true);
    assert.equal(healRes.healedCount, 1);
    assert.equal(healRes.healed[0]?.via, 'same_disk_cloud_self_heal', '文件在盘时必须优先走 0 流量同盘秒级自愈');
    assert.equal(healRes.healed[0]?.zeroTraffic, true);
    assert.equal(healRes.healed[0]?.shareUrl, 'https://pan.quark.cn/s/healedZeroTraffic99');
    assert.ok(copyCalls >= 1, '同盘自愈应调用云端 copyFiles 复制至新干净发布目录');
    assert.equal(hubPushPayloads.length, 1, '吞链自愈成功后必须自动回推聚合搜盘站更新新链接');

    // 利器 ②：< 800MB 会员分成体积门槛提醒（scan-local 与资料库）
    const smallDir = path.join(tmp, 'small_pack');
    fs.mkdirSync(smallDir, { recursive: true });
    fs.writeFileSync(path.join(smallDir, 'guide.pdf'), Buffer.alloc(4096, 0x42));
    const scanSmall = await (
      await fetch(`${url}/api/ingest/scan-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: smallDir }),
      })
    ).json();
    assert.equal(scanSmall.ok, true);
    assert.equal(scanSmall.below800MbWarning, true, '小于 800MB 的本地目录扫描必须返回 below800MbWarning: true');
    assert.ok(scanSmall.volumeTierHint.includes('800MB'));

    // 利器 ④：开启给梨加速器右豹口令空目录夹带
    await fetch(`${url}/api/brand-kit`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        geiliTokenDirEnabled: true,
        geiliTokenDirName: '永久vip兑换码：heyang888',
      }),
    });
    const upGeili = await srv.runtime.pool.uploadLocalDirectory({
      localDir: smallDir,
      provider: 'quark',
      accountId: qkAcc.id,
      createShare: true,
      title: 'Steam热门单机工具包',
    });
    assert.equal(upGeili.ok, true);
    assert.ok(
      createdCloudDirs.some((d) => d.dirName === '永久vip兑换码：heyang888'),
      `开启给梨口令后必须在分享根目录生成口令空目录，实际目录: ${JSON.stringify(createdCloudDirs)}`
    );
  } finally {
    await srv.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('60. [金风细雨楼利器 ③] 防吞链本地重打包器：原生 ZipCrypto 加解密 + 双层嵌套密码 + 分卷 + 使用说明 + .mkv 风险硬门禁', async () => {
  const zlibMod = await import('node:zlib');
  const {
    zipCryptoEncryptBuffer,
    zipCryptoDecryptBuffer,
    repackageLocalTarget,
  } = await import('../server/media/processor.mjs');

  // 1) 原生 PKWARE ZipCrypto 加解密往返与错密拦截
  const plainSample = Buffer.from('禾杨云盘工坊防吞链加密压缩核心载荷 2026!', 'utf8');
  const deflated = zlibMod.default.deflateRawSync(plainSample);
  // 计算 CRC32
  let crc = 0xffffffff;
  for (const b of plainSample) {
    let c = (crc ^ b) & 0xff;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (c ^ (crc >>> 8)) >>> 0;
  }
  crc = (crc ^ 0xffffffff) >>> 0;

  const encrypted = zipCryptoEncryptBuffer(deflated, 'heyang888', crc);
  assert.equal(encrypted.length, deflated.length + 12);
  assert.throws(
    () => zipCryptoDecryptBuffer(encrypted, 'wrong_pwd', crc),
    (err) => err.code === 'ZIP_WRONG_PASSWORD',
    '错误密码必须触发 CRC 校验字节不匹配拦截'
  );
  const decryptedDeflated = zipCryptoDecryptBuffer(encrypted, 'heyang888', crc);
  const restored = zlibMod.default.inflateRawSync(decryptedDeflated);
  assert.equal(restored.toString('utf8'), plainSample.toString('utf8'), '正确密码解密解压后必须 100% 字节无损');

  // 2) 双层嵌套加密 + 分卷 + 自动生成《初次下载使用说明.txt》
  const tmp = makeTempDir('heyang-weapon3-');
  try {
    const srcDir = path.join(tmp, 'src_game_mod');
    fs.mkdirSync(srcDir, { recursive: true });
    // 构造约 180KB 随机不可压缩数据，测试按 80KB 分卷切出 .001 / .002 / .003
    fs.writeFileSync(path.join(srcDir, 'ModInstaller.exe'), crypto.randomBytes(180 * 1024));
    fs.writeFileSync(path.join(srcDir, '点击进群广告.url'), '[InternetShortcut]\nURL=https://ad.invalid');

    const outDir = path.join(tmp, 'out_double_split');
    const rep = await repackageLocalTarget({
      sourcePath: srcDir,
      outputDir: outDir,
      archiveName: '艾尔登辅助工具箱',
      format: 'zip',
      password: 'outer123',
      doubleLayerPassword: 'inner456',
      splitVolumeBytes: 80 * 1024,
      generateReadme: true,
    });
    assert.equal(rep.ok, true);
    assert.equal(rep.encrypted, true);
    assert.equal(rep.doubleLayer, true);
    assert.ok(rep.splitVolumeCount >= 2, `180KB 随机载荷按 80KB 分卷应切出 >=2 卷，实际: ${rep.splitVolumeCount}`);
    assert.ok(rep.outputFiles[0].endsWith('.zip.001'));
    assert.ok(fs.existsSync(rep.sidecarReadmePath), '必须自动生成《初次下载使用说明.txt》');
    const readmeTxt = fs.readFileSync(rep.sidecarReadmePath, 'utf8');
    assert.ok(readmeTxt.includes('严禁在网盘内直接在线解压') && readmeTxt.includes('.001'));

    // 3) 高危 .mkv 后缀伪装安全红线：未传 confirmMkvRisk:true 必须硬拦截！
    const unconfirmed = await repackageLocalTarget({
      sourcePath: srcDir,
      outputDir: path.join(tmp, 'out_mkv_blocked'),
      disguiseMkv: true,
      confirmMkvRisk: false,
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.code, 'MKV_DISGUISE_RISK_UNCONFIRMED');
    assert.ok(unconfirmed.riskWarning.includes('母号'));

    const confirmed = await repackageLocalTarget({
      sourcePath: srcDir,
      outputDir: path.join(tmp, 'out_mkv_confirmed'),
      archiveName: '测试小号保护包',
      password: 'mkvpwd',
      disguiseMkv: true,
      confirmMkvRisk: true,
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.disguisedAsMkv, true);
    assert.ok(confirmed.primaryArchivePath.endsWith('.mkv'));
    assert.ok(confirmed.riskWarning.includes('母号'), '确认开启 .mkv 后仍必须随回执返回母号封禁风险警示');
    assert.ok(fs.readFileSync(confirmed.sidecarReadmePath, 'utf8').includes('改回“.zip”'));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('61. [金风细雨楼利器 ⑤ / ⑥ + 前端 Zero-Emoji] 广电下架微短剧热更新黑名单 + 小红书/B站0裸链 + 抖音口令 + 闲鱼0.01小刀与版权/导流硬拦', async () => {
  const tmp = makeTempDir('heyang-weapons-56-');
  const srv = createPanWorkbenchServer({ dataDir: path.join(tmp, 'data'), startAutoPostTimer: false });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // 1) 利器 ⑤：内置广电下架微短剧黑名单（《拦婚赴安》《顶级沦陷》《顶级差距》）及热更新
    const filteredDefault = filterCompliantItems(
      [
        { title: '《拦婚赴安》全80集高清无删减', shareUrl: 'https://pan.quark.cn/s/badDrama1' },
        { title: '顶级沦陷（大结局合集）', shareUrl: 'https://pan.quark.cn/s/badDrama2' },
        { title: '《顶级差距》完结版', shareUrl: 'https://pan.quark.cn/s/badDrama3' },
        { title: '2026 Python 办公自动化实战讲义', shareUrl: 'https://pan.quark.cn/s/goodCourse1' },
      ],
      srv.runtime.db.getPreference('complianceFilter')
    );
    assert.equal(filteredDefault.items.length, 1);
    assert.equal(filteredDefault.filteredOutCount, 3, '三部广电下架违规微短剧必须 100% 被默认黑名单拦截');

    // 热更新追加新下架剧名《测试违规新短剧X》立即生效
    await fetch(`${url}/api/preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        complianceFilter: {
          enabled: true,
          xianyuCopyrightBlock: true,
          microDramaBlacklist: ['拦婚赴安', '顶级沦陷', '顶级差距', '测试违规新短剧X'],
        },
      }),
    });
    const filteredHot = filterCompliantItems(
      [{ title: '热播《测试违规新短剧X》全集', shareUrl: 'https://pan.quark.cn/s/badDrama4' }],
      srv.runtime.db.getPreference('complianceFilter')
    );
    assert.equal(filteredHot.filteredOutCount, 1, '热更新后的微短剧黑名单必须立即生效');

    // 2) 利器 ⑥：小红书/B站内置模板 0 裸链 + 抖音中文剪贴板口令自动跳转 + 闲鱼 0.01 元小刀与微信/QQ/影视版权硬拦
    const toolItem = srv.runtime.library.createItem({
      title: '2026 效率办公软件与模板百宝箱',
      category: 'toolkit',
      summary: '纯公开免费效率工具合集',
      links: [
        {
          provider: 'quark',
          shareUrl: 'https://pan.quark.cn/s/promoSafeQuark01',
          passcode: '',
          clipboardToken: '/~9988夸克抖音自动跳转口令~/',
          status: 'alive',
          alive: true,
        },
        {
          provider: 'xunlei',
          shareUrl: 'https://pan.xunlei.com/s/VNpromoSafeXl01',
          passcode: '6688',
          clipboardToken: '#迅雷口令#抖音秒跳6688#',
          status: 'alive',
          alive: true,
        },
      ],
    });

    const xhsRender = await (
      await fetch(`${url}/api/promo/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: 'tpl_builtin_xiaohongshu', itemIds: [toolItem.id] }),
      })
    ).json();
    assert.equal(xhsRender.ok, true);
    assert.equal(/https?:\/\//i.test(xhsRender.text), false, '小红书内置合规模板严禁在正文输出任何 http(s) 网盘裸链！');

    const biliRender = await (
      await fetch(`${url}/api/promo/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: 'tpl_builtin_bilibili', itemIds: [toolItem.id] }),
      })
    ).json();
    assert.equal(biliRender.ok, true);
    assert.equal(/https?:\/\//i.test(biliRender.text), false, 'B站内置合规模板严禁在正文直塞网盘裸链！');
    assert.ok(biliRender.text.includes('CC') || biliRender.text.includes('字幕') || biliRender.text.includes('置顶'));

    const douyinRender = await (
      await fetch(`${url}/api/promo/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: 'tpl_builtin_douyin', itemIds: [toolItem.id] }),
      })
    ).json();
    assert.equal(douyinRender.ok, true);
    assert.equal(/https?:\/\//i.test(douyinRender.text), false);
    assert.ok(douyinRender.text.includes('/~9988夸克抖音自动跳转口令~/'), '抖音模板必须输出夸克中文剪贴板口令');
    assert.ok(douyinRender.text.includes('#迅雷口令#抖音秒跳6688#'), '抖音模板必须输出迅雷中文剪贴板口令');

    const xianyuOk = await (
      await fetch(`${url}/api/promo/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: 'tpl_builtin_xianyu', itemIds: [toolItem.id] }),
      })
    ).json();
    assert.equal(xianyuOk.ok, true);
    assert.ok(xianyuOk.text.includes('0.01') && xianyuOk.text.includes('小刀') && xianyuOk.text.includes('免责声明'));

    // 闲鱼站外引流敏感词（微信 / vx / QQ）硬拦截
    const xianyuContactBlocked = await (
      await fetch(`${url}/api/promo/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          templateId: 'tpl_builtin_xianyu',
          itemIds: [toolItem.id],
          customTemplate: {
            platform: 'xianyu',
            footerText: '拍下后加微信 Merziller 或扣扣群领全套',
          },
        }),
      })
    ).json();
    assert.equal(xianyuContactBlocked.ok, false, '闲鱼文案含微信/QQ站外引流词必须硬拦截拒绝生成');
    assert.equal(xianyuContactBlocked.code, 'XIANYU_SENSITIVE_WORD_BLOCKED');

    // 闲鱼影视剧版权硬拦截
    const movieItem = srv.runtime.library.createItem({
      title: '热播院线电影4K蓝光全集S01E01-E24',
      category: 'video_series',
      links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/movieCopyright01', status: 'alive', alive: true }],
    });
    const xianyuMovieBlocked = await (
      await fetch(`${url}/api/promo/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: 'tpl_builtin_xianyu', itemIds: [movieItem.id] }),
      })
    ).json();
    assert.equal(xianyuMovieBlocked.ok, false, '闲鱼渠道发布影视剧版权内容必须触发硬拦截');
    assert.equal(xianyuMovieBlocked.code, 'XIANYU_COPYRIGHT_BLOCKED');

    // 3) 前端本次修改文件 100% Zero-Emoji 静态契约校验
    const touchedWebFiles = [
      'web/js/brand-kit.js',
      'web/js/domain.js',
      'web/js/monetize.js',
      'web/js/promo-studio.js',
      'web/js/views/discover.js',
      'web/js/views/files.js',
      'web/js/views/ingest.js',
      'web/js/views/library.js',
      'web/js/views/pool.js',
      'web/js/views/settings.js',
    ];
    for (const rel of touchedWebFiles) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(content), false, `${rel} 必须严守 Zero-Emoji 线性 SVG 宪法`);
    }
  } finally {
    await srv.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('62. [#785 跨模型审校 19 项全量回归] 负/垃圾时间戳防秒删 + 四驱动并发差集隔离 + 流式分卷/1.8G门槛/7z去广告 + 百度429测活 + 迅雷默认硬拦 + 活跃过桥锁 + 昼境对比度≥5.5:1', async () => {
  const {
    parseCloudFileTimeMs,
    shouldExpireCloudTempEntry,
    doesCloudEntryMatchSourceNames,
  } = await import('../server/cloud/base.mjs');
  const {
    createZipArchive,
    repackageLocalTarget,
    splitFileIntoVolumes,
    toDosDateTime,
  } = await import('../server/media/processor.mjs');
  const { createPanWorkbenchServer } = await import('../server/http-server.mjs');
  const { runLibraryDedupeOnFile } = await import('../scripts/dedupe-library.mjs');

  const mockJsonRes = (obj, status = 200, headers = {}) => ({
    status,
    ok: status >= 200 && status < 300,
    headers: { 'content-type': 'application/json', ...headers },
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  });

  // ==================== 1. [P0-1 & P2-3] 时间戳极端畸形值 Fail-Closed + 伪装安装包诱饵词 ====================
  const cutoffMs = Date.UTC(2026, 11, 10, 0, 0, 0);
  for (const poison of ['-1', '-9999999999', 'abc 1', 'not-a-date 2020', 1, '1', 2026, '2026', 0, '0', '', null, undefined, '1970-01-01T00:00:01Z']) {
    const parsed = parseCloudFileTimeMs(poison);
    assert.equal(Number.isNaN(parsed), true, `畸形或过小时间戳 ${JSON.stringify(poison)} 必须返回 NaN，实际: ${parsed}`);
    assert.equal(
      shouldExpireCloudTempEntry({ updated_at: poison, mod_time: poison }, cutoffMs, { forceBridgeTmp: false }),
      false,
      `畸形时间戳 ${JSON.stringify(poison)} 在常规巡检中必须 Fail-Closed 拒绝删除`
    );
  }
  const validOldSec = Math.floor(Date.UTC(2026, 11, 1) / 1000);
  assert.equal(parseCloudFileTimeMs(String(validOldSec)), validOldSec * 1000);
  assert.equal(shouldExpireCloudTempEntry({ updated_at: validOldSec }, cutoffMs), true);
  assert.equal(isCloudAdFileName('免费领取.msi'), true, 'P2-3: 伪装诱饵安装包 免费领取.msi 必须被拦截');
  assert.equal(isCloudAdFileName('限时领取福利.exe'), true);
  assert.equal(isCloudAdFileName('NodeJS_v22.msi'), false, '正常安装包 NodeJS_v22.msi 必须放行');

  // ==================== 2. [P0-2 & P2-2] 夸克/UC/百度/迅雷 并发同目录差集隔离 & listDir 时间戳 ====================
  assert.equal(doesCloudEntryMatchSourceNames('Python实战课(1).zip', ['Python实战课.zip']), true);
  assert.equal(doesCloudEntryMatchSourceNames('Python实战课 - 副本.zip', ['Python实战课.zip']), true);
  assert.equal(doesCloudEntryMatchSourceNames('兄弟并发任务_广告福利.html', ['Python实战课.zip']), false);
  assert.equal(doesCloudEntryMatchSourceNames('Python实战课进阶篇', ['Python实战课']), false);
  assert.equal(doesCloudEntryMatchSourceNames('任意文件.zip', []), false, '空源文件名列表必须 Fail-Closed');

  // 2a) 夸克：接口不返 save_as_top_fids，且同父目录在转存期间并发涌入兄弟任务的「更多福利资料.html」与「Java合集.zip」
  const quarkDeletedFids = [];
  let qkSaveDone = false;
  const qkConcurrent = new QuarkPanHttpProvider({
    cookie: 'ctoken=qk_conc; __puus=qk_conc',
    pollIntervalMs: 1,
    httpClient: async (u, init = {}) => {
      const urlStr = String(u);
      if (urlStr.includes('/share/sharepage/token')) return mockJsonRes({ code: 0, data: { stoken: 'st_qk_c' } });
      if (urlStr.includes('/share/sharepage/detail')) {
        return mockJsonRes({
          code: 0,
          data: { list: [{ fid: 'src_qk_1', file_name: 'Python全栈讲义.zip', dir: false, share_fid_token: 'tok_1' }] },
        });
      }
      if (urlStr.includes('/share/sharepage/save')) {
        qkSaveDone = true;
        // 故意不返回 save_as_top_fids，逼入差集回退分支
        return mockJsonRes({ code: 0, data: { finish: true } });
      }
      if (urlStr.includes('/file/sort')) {
        const page = Number(new URL(urlStr).searchParams.get('_page') || 1);
        if (!qkSaveDone) {
          return mockJsonRes({ code: 0, data: { list: [{ fid: 'old_1', file_name: '历史老文件.pdf', dir: false, updated_at: 1765000000 }] }, metadata: { _total: 1 } });
        }
        // 模拟 >200 项跨页：第 1 页满 200 条（含并发兄弟任务刚落地的敏感名文件），第 2 页才是本任务的 Python全栈讲义(1).zip
        if (page === 1) {
          const filler = Array.from({ length: 198 }, (_, idx) => ({
            fid: `old_fill_${idx}`,
            file_name: `archive_${idx}.pdf`,
            dir: false,
            updated_at: 1765000000,
          }));
          return mockJsonRes({
            code: 0,
            data: {
              list: [
                ...filler,
                { fid: 'sibling_task_ad_like', file_name: '更多福利课程.html', dir: false, updated_at: 1765400000 },
                { fid: 'sibling_task_java', file_name: 'Java架构师大合集.zip', dir: false, updated_at: 1765400000 },
              ],
            },
            metadata: { _total: 201 },
          });
        }
        return mockJsonRes({
          code: 0,
          data: { list: [{ fid: 'my_landed_qk_dup1', file_name: 'Python全栈讲义(1).zip', dir: false, updated_at: 1765400005 }] },
          metadata: { _total: 201 },
        });
      }
      if (urlStr.includes('/file/delete')) {
        const b = JSON.parse(String(init.body || '{}'));
        quarkDeletedFids.push(...(b.filelist || []));
        return mockJsonRes({ code: 0, data: { finish: true } });
      }
      return mockJsonRes({ code: 0, data: {} });
    },
  });
  const qkConcRes = await qkConcurrent.transferShareUrl({
    shareUrl: 'https://pan.quark.cn/s/concQuark01',
    toPdirFid: 'shared_pdir',
    cleanAds: true,
  });
  assert.equal(qkConcRes.ok, true);
  assert.deepEqual(qkConcRes.saved_fids, ['my_landed_qk_dup1'], '夸克跨页并发差集必须只锁定归属本任务的 Python全栈讲义(1).zip，绝不串链兄弟文件');
  assert.equal(quarkDeletedFids.includes('sibling_task_ad_like'), false, '严禁跨任务误删兄弟任务刚落地的同目录文件');

  // 2b) UC：listDir 返回 updated_at，且无法确认归属时 Fail-Closed 返回 UC_SAVE_FID_UNRESOLVED
  const ucConc = new UcPanHttpProvider({
    cookie: 'ctoken=uc_conc; __puus=uc_conc',
    httpClient: async (u) => {
      const urlStr = String(u);
      if (urlStr.includes('/share/sharepage/token')) return mockJsonRes({ code: 0, data: { stoken: 'st_uc_c' } });
      if (urlStr.includes('/share/sharepage/v2/detail')) {
        return mockJsonRes({ code: 0, data: { list: [{ fid: 'uc_src_1', file_name: 'Rust权威指南.pdf', dir: false, share_fid_token: 'ut1' }] } });
      }
      if (urlStr.includes('/share/sharepage/save')) return mockJsonRes({ code: 0, data: { finish: true } });
      if (urlStr.includes('/file/sort')) {
        // 目录里只有兄弟任务的无关新文件，没有本任务的 Rust权威指南.pdf
        return mockJsonRes({
          code: 0,
          data: { list: [{ fid: 'uc_other_new', file_name: '别人的并发文件.zip', dir: false, updated_at: 1765400123 }] },
          metadata: { _total: 1 },
        });
      }
      return mockJsonRes({ code: 0, data: {} });
    },
  });
  const ucListCheck = await ucConc.listDir({ pdirFid: '0' });
  assert.equal(ucListCheck.files[0].updated_at, 1765400123, 'P2-2: UC listDir 必须返回 updated_at 时间戳');
  const ucUnresolved = await ucConc.transferShareUrl({ shareUrl: 'https://drive.uc.cn/s/concUcUnres01', toPdirFid: '0' });
  assert.equal(ucUnresolved.ok, false);
  assert.equal(ucUnresolved.code, 'UC_SAVE_FID_UNRESOLVED', 'UC 差集无匹配源文件名时必须 Fail-Closed 拦截');

  // 2c) 百度 & 迅雷：并发差集隔离 + Baidu listDir server_mtime/updated_at
  let bdAfterSave = false;
  const bdConc = new BaiduPanHttpProvider({
    cookie: 'BDUSS=bd_c; STOKEN=st_c',
    httpClient: async (u) => {
      const urlStr = String(u);
      if (urlStr.includes('/api/gettemplatevariable')) return mockJsonRes({ errno: 0, result: { bdstoken: 'bdt_c' } });
      if (urlStr.includes('/share/list')) {
        return mockJsonRes({ errno: 0, share_id: 111, uk: 222, list: [{ fs_id: 9001, server_filename: 'Go微服务实战.zip', isdir: 0 }] });
      }
      if (urlStr.includes('/share/transfer')) {
        bdAfterSave = true;
        return mockJsonRes({ errno: 0, extra: { list: [] } });
      }
      if (urlStr.includes('/api/list')) {
        if (!bdAfterSave) return mockJsonRes({ errno: 0, list: [] });
        return mockJsonRes({
          errno: 0,
          list: [
            { fs_id: 77001, server_filename: '并发兄弟任务文件.zip', path: '/pub/并发兄弟任务文件.zip', isdir: 0, server_mtime: 1765400200 },
            { fs_id: 77002, server_filename: 'Go微服务实战(1).zip', path: '/pub/Go微服务实战(1).zip', isdir: 0, server_mtime: 1765400201 },
          ],
        });
      }
      return mockJsonRes({ errno: 0 });
    },
  });
  const bdConcTr = await bdConc.transferShareUrl({ shareUrl: 'https://pan.baidu.com/s/1ConcBd01', toDir: '/pub', pollDelaysMs: [0] });
  assert.equal(bdConcTr.ok, true);
  assert.deepEqual(bdConcTr.saved_fs_ids, [77002], '百度差集回退必须仅匹配本任务源文件名 Go微服务实战(1).zip');
  const bdListed = await bdConc.listDir({ dir: '/pub' });
  assert.equal(bdListed.files[0].server_mtime, 1765400200, 'P2-2: 百度 listDir 必须返回 server_mtime/updated_at');

  let xlAfterSave = false;
  const xlConc = new XunleiPanHttpProvider({
    credential: { access_token: 'xl_at_c', captcha_token: 'xl_ct_c', expires_at: Date.now() + 3600000 },
    httpClient: async (u, init = {}) => {
      const urlStr = String(u);
      if (urlStr.includes('/drive/v1/share') && !urlStr.includes('/restore')) {
        return mockJsonRes({ title: 'C++引擎源码', files: [{ id: 'xl_src_1', name: 'EngineCore.7z', kind: 'drive#file' }] });
      }
      if (urlStr.includes('/drive/v1/share/restore')) {
        xlAfterSave = true;
        return mockJsonRes({ restore_task_id: '' });
      }
      if (urlStr.includes('/drive/v1/files') && (!init.method || init.method === 'GET')) {
        if (!xlAfterSave) return mockJsonRes({ files: [] });
        return mockJsonRes({
          files: [
            { id: 'xl_sibling_99', name: '兄弟任务文件.apk', kind: 'drive#file' },
            { id: 'xl_mine_88', name: 'EngineCore(1).7z', kind: 'drive#file' },
          ],
        });
      }
      return mockJsonRes({});
    },
  });
  const xlConcTr = await xlConc.transferShareUrl({
    shareUrl: 'https://pan.xunlei.com/s/VNconcXl01',
    selectedFids: ['xl_src_1'],
    toParentId: 'p_xl',
    pollDelaysMs: [0],
  });
  assert.equal(xlConcTr.ok, true);
  assert.deepEqual(xlConcTr.saved_fids, ['xl_mine_88'], '迅雷 selectedFids 纯 ID 转存差集必须自动补查源文件名并排除兄弟任务文件');

  // ==================== 3. [P0-3, P1-7, P2-1] 流式分卷 / 1.8GiB 门槛 / 7z 去广告与无 outer_payload / DOS 时间戳 / 空路径保护 ====================
  const tmp = makeTempDir('heyang-qa785-');
  try {
    // 3a) 空 sourcePath 严禁退化为 process.cwd()
    assert.throws(() => createZipArchive({ sourcePath: '   ' }), (err) => err.code === 'SOURCE_REQUIRED');
    const emptySrcRepack = await repackageLocalTarget({ sourcePath: '' });
    assert.equal(emptySrcRepack.ok, false);
    assert.equal(emptySrcRepack.code, 'SOURCE_REQUIRED');

    // 3b) 合法 MS-DOS 时间戳 + ZIP 体积上限硬拦
    const zipTestDir = path.join(tmp, 'zip_dos_test');
    fs.mkdirSync(zipTestDir, { recursive: true });
    const samplePayload = crypto.randomBytes(200 * 1024);
    fs.writeFileSync(path.join(zipTestDir, 'data.bin'), samplePayload);
    fs.writeFileSync(path.join(zipTestDir, '扫码进群领福利.html'), '<html>ad</html>');
    const outDosZip = path.join(tmp, 'dos_check.zip');
    createZipArchive({ sourcePath: zipTestDir, outputZipPath: outDosZip });
    const zipHeader = fs.readFileSync(outDosZip);
    const modTime = zipHeader.readUInt16LE(10);
    const modDate = zipHeader.readUInt16LE(12);
    assert.ok(modDate !== 0 && ((modDate >> 5) & 0x0f) >= 1 && (modDate & 0x1f) >= 1, `ZIP 必须写入合法 DOS 日期而非 0，实际 modDate=${modDate}`);
    assert.ok(toDosDateTime(new Date('1970-01-01T00:00:00Z')).dosDate > 0);

    assert.throws(
      () => createZipArchive({ sourcePath: zipTestDir, outputZipPath: path.join(tmp, 'over.zip'), maxZipBytes: 100 * 1024 }),
      (err) => err.code === 'ZIP_SIZE_LIMIT_EXCEEDED',
      '超过内置 ZIP 安全上限时必须立即抛 ZIP_SIZE_LIMIT_EXCEEDED'
    );
    const overNo7z = await repackageLocalTarget({
      sourcePath: zipTestDir,
      outputDir: path.join(tmp, 'over_no7z'),
      maxZipBytes: 100 * 1024,
      execFileFn: async () => { throw new Error('7z not found'); },
    });
    assert.equal(overNo7z.ok, false);
    assert.equal(overNo7z.code, 'ZIP_SIZE_LIMIT_EXCEEDED');

    // 3c) >maxZipBytes 自动切换 7z + P1-7 单层 @listfile 去广告 + 双层 cwd:stageSourcePath 去 outer_payload 外壳
    const mock7zInvocations = [];
    const mock7zExec = async (bin, args = [], opts = {}) => {
      if (args[0] === 'i') return { stdout: '7-Zip 24.08 (x64)', stderr: '' };
      const listArg = args.find((a) => String(a).startsWith('@'));
      let listContent = '';
      if (listArg) {
        const lf = String(listArg).slice(1);
        if (fs.existsSync(lf)) listContent = fs.readFileSync(lf, 'utf8');
      }
      mock7zInvocations.push({ bin, args, cwd: opts.cwd || '', listContent });
      const archiveIdx = args.findIndex((a) => /\.(7z)$/i.test(String(a)));
      if (archiveIdx >= 0) {
        fs.mkdirSync(path.dirname(args[archiveIdx]), { recursive: true });
        fs.writeFileSync(args[archiveIdx], Buffer.concat([Buffer.from('7zMockHeader'), samplePayload]));
      }
      return { stdout: 'Everything is Ok', stderr: '' };
    };

    const auto7zSingle = await repackageLocalTarget({
      sourcePath: zipTestDir,
      outputDir: path.join(tmp, 'auto_7z_single'),
      archiveName: '超大单层合集',
      format: 'zip',
      password: 'pwd7z',
      splitVolumeBytes: 70 * 1024,
      maxZipBytes: 100 * 1024,
      execFileFn: mock7zExec,
    });
    assert.equal(auto7zSingle.ok, true);
    assert.equal(auto7zSingle.format, '7z', '超过 ZIP 阈值且存在 7z 时必须自动升级为 7z 引擎');
    assert.ok(mock7zInvocations[0].listContent.includes('data.bin'));
    assert.equal(mock7zInvocations[0].listContent.includes('扫码进群'), false, 'P1-7: 7z 单层打包必须按 excludeAdFiles 过滤广告文件');
    assert.equal(auto7zSingle.splitVolumeCount, 3, '流式分卷器必须将 ~200KB .7z 无损切为 3 卷');
    const reassembled = Buffer.concat(auto7zSingle.outputFiles.map((vp) => fs.readFileSync(vp)));
    assert.equal(
      crypto.createHash('sha256').update(reassembled).digest('hex'),
      crypto.createHash('sha256').update(Buffer.concat([Buffer.from('7zMockHeader'), samplePayload])).digest('hex'),
      '8MB 流式 splitFileIntoVolumes 切分后合并 SHA-256 必须 100% 字节无损'
    );

    mock7zInvocations.length = 0;
    const auto7zDouble = await repackageLocalTarget({
      sourcePath: zipTestDir,
      outputDir: path.join(tmp, 'auto_7z_double'),
      archiveName: '双层7z合集',
      format: '7z',
      password: 'outer7z',
      doubleLayerPassword: 'inner7z',
      execFileFn: mock7zExec,
    });
    assert.equal(auto7zDouble.ok, true);
    const outerCall = mock7zInvocations[mock7zInvocations.length - 1];
    assert.ok(outerCall.cwd.endsWith('outer_payload'), 'P1-7: 7z 双层外层打包必须以 outer_payload 为 cwd');
    assert.equal(
      outerCall.args.some((a) => String(a).includes('outer_payload') && !String(a).endsWith('.7z')),
      false,
      'P1-7: 7z 双层命令行目标参数严禁直接塞入 outer_payload 目录路径产生多余外壳'
    );
    assert.ok(outerCall.args.includes('双层7z合集_核心包.7z') && outerCall.args.includes('初次下载使用说明.txt'));

    // ==================== 4. [P1-2] 百度带码测活 429/500 不误降级 needs_pwd & wrong_passcode 区分 ====================
    const bdRateLimited = await probeShareLinkMultiDisk('https://pan.baidu.com/s/1Bd429Test', {
      passcode: 'ab12',
      httpClient: async (u) => {
        if (String(u).includes('/share/list')) return mockJsonRes({ errno: -9 }, 200);
        if (String(u).includes('/share/verify')) return mockJsonRes({ errno: -1 }, 429);
        return mockJsonRes({}, 200);
      },
    });
    assert.equal(bdRateLimited.ok, false);
    assert.equal(bdRateLimited.status, 'unknown', 'P1-2: /share/verify 遇 429 必须返 status=unknown，绝不可误降级 needs_pwd');

    const bdWrongPwd = await probeShareLinkMultiDisk('https://pan.baidu.com/s/1BdWrongPwd', {
      passcode: 'bad1',
      httpClient: async (u) => {
        if (String(u).includes('/share/list')) return mockJsonRes({ errno: -9 }, 200);
        if (String(u).includes('/share/verify')) return mockJsonRes({ errno: -12 }, 200);
        return mockJsonRes({}, 200);
      },
    });
    assert.equal(bdWrongPwd.status, 'needs_pwd');
    assert.equal(bdWrongPwd.passcode_incorrect, true);
    assert.equal(bdWrongPwd.reason, 'wrong_passcode');

    // ==================== 5. [P1-1, P1-3, P1-4, P1-5, P1-6, P1-8, P2-2, P2-5, P2-7] 服务端全链路集成对抗 ====================
    const createdDirsLog = [];
    const deletedTmpIds = [];
    const srv = createPanWorkbenchServer({
      dataDir: path.join(tmp, 'srv_data'),
      startAutoPostTimer: false,
      execFileFn: mock7zExec,
      providerFactory: ({ account }) => ({
        async checkAuthAndQuota() {
          return { ok: true, total_capacity: 2e12, use_capacity: 1e11, free_capacity: 1.9e12 };
        },
        async ensureDir({ dirName, dir, parentId, pdirFid }) {
          const d = String(dirName || dir || '').trim();
          createdDirsLog.push({ provider: account.provider, dirName: d, parent: parentId || pdirFid || '' });
          return { ok: true, fid: `dir_${d}`, id: `dir_${d}`, file_id: `dir_${d}`, fs_id: 8801, dir: d.startsWith('/') ? d : `/${d}` };
        },
        async listDir({ pdirFid, parentId }) {
          const pid = String(pdirFid || parentId || '0');
          if (pid === '0' || pid === '') {
            return {
              ok: true,
              files: [
                { fid: 'fid_btmp_root', id: 'fid_btmp_root', file_name: 'HeyangPan_Bridge_Tmp', dir: true },
              ],
            };
          }
          if (pid === 'fid_btmp_root') {
            return {
              ok: true,
              files: [
                { fid: 'job_active_dir', id: 'job_active_dir', file_name: 'brg_in_flight_99', dir: true, updated_at: Date.UTC(2025, 0, 1) },
                { fid: 'job_stale_dir', id: 'job_stale_dir', file_name: 'brg_stale_old_01', dir: true, updated_at: Date.UTC(2025, 0, 1) },
                { fid: 'fid_sub_zone', id: 'fid_sub_zone', file_name: 'sub_zone', dir: true, updated_at: Date.UTC(2025, 0, 1) },
              ],
            };
          }
          if (pid === 'fid_sub_zone') {
            return {
              ok: true,
              files: [{ fid: 'nested_expired_1', id: 'nested_expired_1', file_name: 'nested_old.tmp', dir: false, updated_at: Date.UTC(2025, 0, 1) }],
            };
          }
          return {
            ok: true,
            files: [{ fid: 'owned_f1', id: 'owned_f1', file_name: 'OwnedGame.exe', dir: false, size: 1024 }],
          };
        },
        async deleteFiles({ fids = [] }) {
          deletedTmpIds.push(...fids);
          return { ok: true, deleted_fids: fids };
        },
        async uploadLocalFile({ localPath: lp, fileName: fn }) {
          const name = fn || path.basename(lp);
          const sz = fs.existsSync(lp) ? fs.statSync(lp).size : 1024;
          return { ok: true, verified: true, fid: `up_${name}`, id: `up_${name}`, file_name: name, size: sz };
        },
        async uploadFromStreamSource({ fileName: fn, size }) {
          return { ok: true, fid: `stream_${fn}`, id: `stream_${fn}`, file_name: fn, size, transferMode: 'zero_disk_stream', localDiskPeakBytes: 0 };
        },
        async getDownloadUrl() {
          return { ok: true, download_url: 'https://mock.dl/file', headers: {} };
        },
        async downloadFileToLocal(_fid, destPath) {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          fs.writeFileSync(destPath, Buffer.from('owned-cross-disk-bytes'));
          return { ok: true, localPath: destPath, size: 22 };
        },
        async transferShareUrl() {
          return { ok: true, saved_fids: ['tr_fid_1'], share_title: '测试资源' };
        },
        async createShareLink() {
          if (account.provider === 'quark') {
            return { ok: true, share_url: 'https://pan.quark.cn/s/qa785qk', passcode: '', clipboard_token: '/~口令夸克QA785~/' };
          }
          return { ok: true, share_url: `https://pan.${account.provider}.com/s/qa785`, passcode: '1234', clipboard_token: '#迅雷口令QA785#' };
        },
      }),
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      const qkAcc = srv.runtime.pool.createAccount({ provider: 'quark', name: '夸克主发号', credential: 'ctoken=qk785', quotaTotalBytes: 2e12, quotaFreeBytes: 1.9e12 });
      const ucAcc = srv.runtime.pool.createAccount({ provider: 'uc', name: 'UC源号', credential: 'ctoken=uc785', quotaTotalBytes: 2e12, quotaFreeBytes: 1.9e12 });
      const xlUnconfig = srv.runtime.pool.createAccount({ provider: 'xunlei', name: '未配目录迅雷号', credential: { refresh_token: 'xl785' }, quotaTotalBytes: 2e12, quotaFreeBytes: 1.9e12 });

      // 5a) [P1-4] 未传 enforceXunleiKeywordDir 时，API 默认强拦截未配 4 字右豹目录的迅雷请求！
      const relayDefaultBlocked = await fetch(`${url}/api/discover/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shareUrl: 'https://pan.xunlei.com/s/VNunconfigTest',
          targetProviders: ['xunlei'],
        }),
      });
      assert.equal(relayDefaultBlocked.status, 400, 'P1-4: /api/discover/relay 未传 enforceXunleiKeywordDir 时必须默认硬拦防 0 计费');
      const relayBlockedJson = await relayDefaultBlocked.json();
      assert.equal(relayBlockedJson.code, 'XUNLEI_KEYWORD_DIR_REQUIRED');

      const singleFileForIngest = path.join(tmp, 'GamePatch.exe');
      fs.writeFileSync(singleFileForIngest, Buffer.from('MZ-valid-installer'));
      const ingestDefaultBlocked = await fetch(`${url}/api/ingest/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: singleFileForIngest, targetProviders: ['xunlei'] }),
      });
      assert.equal(ingestDefaultBlocked.status, 400, 'P1-4: /api/ingest/upload 默认必须硬拦未配右豹目录的迅雷上传');

      const crossDefaultBlocked = await fetch(`${url}/api/files/cross-disk-transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceAccountId: ucAcc.id,
          items: [{ fid: 'owned_f1', name: 'OwnedGame.exe', dir: false, size: 1024 }],
          targetAccounts: [{ provider: 'xunlei', accountId: xlUnconfig.id }],
          createShareLinks: true,
        }),
      });
      assert.equal(crossDefaultBlocked.status, 400, 'P1-4: /api/files/cross-disk-transfer 公开建链默认必须硬拦未配右豹目录的迅雷目标');

      // 5b) [P1-5] uploadLocalFile 单文件给梨口令空目录 + 口令透传；bridgeOwnedEntriesToTargets 给梨空目录 + quarkClipboardToken；repackage+packZip 路由无冲突
      srv.runtime.brandKit.updateConfig({
        geiliTokenEnabled: true,
        geiliTokenDirName: '永久vip兑换码：qa785',
      });
      createdDirsLog.length = 0;
      const singleUp = await srv.runtime.pool.uploadLocalFile({
        localPath: singleFileForIngest,
        provider: 'quark',
        accountId: qkAcc.id,
        createShare: true,
        attachGeiliTokenDir: true,
      });
      assert.equal(singleUp.ok, true);
      assert.equal(singleUp.clipboardToken, '/~口令夸克QA785~/');
      assert.ok(
        createdDirsLog.some((d) => d.dirName.includes('永久vip兑换码：qa785')),
        'P1-5: pool.uploadLocalFile 单文件上传必须支持夹带给梨加速器口令空目录'
      );

      createdDirsLog.length = 0;
      const ownedBridgeRes = await srv.runtime.crossDiskBridge.bridgeOwnedEntriesToTargets({
        sourceAccountId: ucAcc.id,
        items: [{ fid: 'owned_f1', name: 'OwnedGame.exe', isDir: false, size: 22 }],
        targetProviders: ['quark'],
        createShareLinks: true,
        attachGeiliTokenDir: true,
        geiliTokenDirName: '永久vip兑换码：owned785',
      });
      assert.equal(ownedBridgeRes.ok, true);
      assert.equal(ownedBridgeRes.quarkClipboardToken, '/~口令夸克QA785~/', 'P1-5: bridgeOwnedEntriesToTargets 必须返回 quarkClipboardToken');
      assert.ok(
        createdDirsLog.some((d) => d.dirName.includes('永久vip兑换码：owned785')),
        'P1-5: bridgeOwnedEntriesToTargets 必须透传创建给梨口令空目录'
      );

      // repackage + packZip 同时为 true 时，严禁把重打包输出目录误当单文件传给 uploadLocalFile
      const repackAndPackTaskResp = await (
        await fetch(`${url}/api/ingest/upload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            path: zipTestDir,
            targetProviders: ['quark'],
            packZip: true,
            repackage: { enabled: true, format: 'zip', password: 'ascii123', generateReadme: true },
          }),
        })
      ).json();
      assert.equal(repackAndPackTaskResp.ok, true);
      let doneIngestTask = null;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 25));
        const t = srv.runtime.tasks.getTask(repackAndPackTaskResp.task.id);
        if (['completed', 'partial', 'failed'].includes(t?.status)) {
          doneIngestTask = t;
          break;
        }
      }
      assert.equal(doneIngestTask?.status, 'completed', `repackage + packZip 同时开启应正常完成，实际: ${JSON.stringify(doneIngestTask)}`);

      // 5c) [P1-6 & P2-2] activeBridgeJobIds 并发锁保护在途目录 + 多级 temp_dir 路径清理
      srv.runtime.pool.registerActiveBridgeJob('brg_in_flight_99');
      deletedTmpIds.length = 0;
      await srv.runtime.pool.cleanupTempSpace({ accountId: qkAcc.id, forceBridgeTmp: true });
      assert.equal(deletedTmpIds.includes('job_active_dir'), false, 'P1-6: forceBridgeTmp=true 时严禁误删正在并发运行的 brg_in_flight_99 目录');
      assert.equal(deletedTmpIds.includes('job_stale_dir'), true, '非活跃历史残留目录应正常清理');
      srv.runtime.pool.unregisterActiveBridgeJob('brg_in_flight_99');

      // 多级 temp_dir: /HeyangPan_Bridge_Tmp/sub_zone
      srv.runtime.pool.updateAccount(qkAcc.id, { tempDir: '/HeyangPan_Bridge_Tmp/sub_zone' });
      deletedTmpIds.length = 0;
      await srv.runtime.pool.cleanupTempSpace({ accountId: qkAcc.id, forceBridgeTmp: false });
      assert.ok(deletedTmpIds.includes('nested_expired_1'), 'P2-2: cleanupTempSpace 必须支持多级 temp_dir 逐级定位并清理过期文件');

      // 5d) [P1-3, P1-8, P2-7] 设置页 blockXianyuCopyright 开关真可关闭 + 旧版 /api/library/promo-copy 零裸链与零宽反混淆硬拦
      const dramaBypassAttempt = filterCompliantItems(
        [{ title: '热播《拦\u200b婚·赴*安》全集', shareUrl: 'https://pan.quark.cn/s/obfDrama1' }],
        srv.runtime.db.getPreference('complianceFilter')
      );
      assert.equal(dramaBypassAttempt.filteredOutCount, 1, 'P2-7: 零宽字符+中插标点混淆的微短剧黑名单必须 100% 拦截');

      const legacySafeItem = srv.runtime.library.createItem({
        title: 'Python 数据分析实战手册',
        category: 'courseware',
        links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/legacyNoUrl01', clipboardToken: '/~口令零裸链785~/', status: 'alive', alive: true }],
      });
      for (const safePlat of ['xiaohongshu', 'bilibili', 'douyin']) {
        const legacyRes = await (
          await fetch(`${url}/api/library/promo-copy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ itemIds: [legacySafeItem.id], platform: safePlat }),
          })
        ).json();
        assert.equal(legacyRes.ok, true);
        assert.equal(/https?:\/\//i.test(legacyRes.text), false, `P1-8: /api/library/promo-copy 在 ${safePlat} 严禁输出任何 http(s) 裸链`);
      }

      const obfContactRes = await fetch(`${url}/api/library/promo-copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          itemIds: [legacySafeItem.id],
          platform: 'xianyu',
          customPrompt: '拍下后请加微\u200b·信或 v_x 领售后群',
        }),
      });
      assert.equal(obfContactRes.status, 400, 'P1-8 & P2-7: 旧版 promo-copy 闲鱼接口遇到零宽+标点混淆的微·信/v_x 必须 400 硬拦截');
      assert.equal((await obfContactRes.json()).code, 'XIANYU_SENSITIVE_WORD_BLOCKED');

      const tvItem = srv.runtime.library.createItem({
        title: '经典美剧高清合集全24集',
        category: 'video_series',
        links: [{ provider: 'quark', shareUrl: 'https://pan.quark.cn/s/tv785', status: 'alive', alive: true }],
      });
      // 默认开启闲鱼版权硬拦截 -> 400
      const xyBlockedDefault = await fetch(`${url}/api/library/promo-copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemIds: [tvItem.id], platform: 'xianyu' }),
      });
      assert.equal(xyBlockedDefault.status, 400);

      // 显式关闭 blockXianyuCopyright: false -> 允许生成（证明 P1-3 开关真正生效！）
      await fetch(`${url}/api/preferences`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ complianceFilter: { blockXianyuCopyright: false } }),
      });
      const xyAllowedWhenOff = await fetch(`${url}/api/library/promo-copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemIds: [tvItem.id], platform: 'xianyu' }),
      });
      assert.equal(xyAllowedWhenOff.status, 200, 'P1-3: 关闭 blockXianyuCopyright 后闲鱼影视拦截开关必须真实生效');

      // 5e) [P2-5] healItem 补链选源必须排除 lastReason === 'wrong_passcode' 的假备用链
      const wrongPwdItem = srv.runtime.library.createItem({
        title: '错密排除测试包',
        links: [
          { provider: 'quark', shareUrl: 'https://pan.quark.cn/s/deadMain785', status: 'dead', alive: false, isVoid: true },
          { provider: 'baidu', shareUrl: 'https://pan.baidu.com/s/1WrongPwdSrc', passcode: 'bad1', status: 'needs_pwd', alive: null, lastReason: 'wrong_passcode' },
        ],
      });
      const healRes = await srv.runtime.library.healItem(wrongPwdItem.id, { recheckFirst: false, autoPushHub: false });
      assert.equal(healRes.ok, false, 'P2-5: 仅有 wrong_passcode 的链接严禁被当作有效补链源');
    } finally {
      await srv.close();
    }

    // ==================== 6. [P2-4] dedupe-library 合并删除事务同步更新 autopost_tasks.last_item_id ====================
    const dedupeDbPath = path.join(tmp, 'dedupe_fk.db');
    const tempPanDb = new PanDatabase({ dbPath: dedupeDbPath });
    const ts = new Date().toISOString();
    tempPanDb.db
      .prepare(`INSERT INTO library_items (id, title, category, size_bytes, created_at, updated_at) VALUES (?, ?, 'toolkit', ?, ?, ?)`)
      .run('item_survivor', 'AI工具箱合集', 102400, ts, ts);
    tempPanDb.db
      .prepare(`INSERT INTO library_items (id, title, category, size_bytes, created_at, updated_at) VALUES (?, ?, 'toolkit', ?, ?, ?)`)
      .run('item_dup_old', '【AI工具箱合集】', 0, ts, ts);
    tempPanDb.db
      .prepare(
        `INSERT INTO autopost_tasks (id, name, platform, endpoint_enc, template_id, last_item_id, created_at, updated_at)
         VALUES ('ap_1', '每日群推', 'wecom', 'enc_demo', 'tpl_builtin_qq_group', 'item_dup_old', ?, ?)`
      )
      .run(ts, ts);
    tempPanDb.close();

    const dedupeRes = await runLibraryDedupeOnFile(dedupeDbPath, { dryRun: false });
    assert.equal(dedupeRes.ok, true);
    const verifyDb = new PanDatabase({ dbPath: dedupeDbPath });
    const apRow = verifyDb.db.prepare(`SELECT last_item_id FROM autopost_tasks WHERE id = 'ap_1'`).get();
    verifyDb.close();
    assert.equal(apRow.last_item_id, 'item_survivor', 'P2-4: dedupe-library 合并删除重复条目时必须同步更新 autopost_tasks.last_item_id');

    // ==================== 7. [P1-1, P1-9, P2-6] 前端契约 & 三套昼境皮肤 WCAG 对比度 ≥ 5.5:1 数学验算 ====================
    const discoverJs = fs.readFileSync(path.resolve(process.cwd(), 'web/js/views/discover.js'), 'utf8');
    assert.equal(
      /return\s+cls\s*===\s*'ok'\s*\|\|\s*String\(st\s*\|\|\s*''\)\.toLowerCase\(\)\s*===\s*'needs_pwd'/.test(discoverJs),
      false,
      'P1-1: discover.js 严禁再将 needs_pwd 算入 isAliveStatus'
    );
    const libraryJs = fs.readFileSync(path.resolve(process.cwd(), 'web/js/views/library.js'), 'utf8');
    assert.ok(libraryJs.includes('需提取码') && libraryJs.includes('9 大平台'), 'P1-1 & P2-6: library.js 必须展示需提取码 warn 徽章并更新为 9 大平台');
    const settingsJs = fs.readFileSync(path.resolve(process.cwd(), 'web/js/views/settings.js'), 'utf8');
    assert.ok(settingsJs.includes("name: 'blockXianyuCopyright'"), 'P1-3: settings.js 必须绑定统一字段名 blockXianyuCopyright');

    const tokensCss = fs.readFileSync(path.resolve(process.cwd(), 'web/css/tokens.css'), 'utf8');
    const srgbLin = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    const parseHex = (h) => { const n = parseInt(h.replace('#', ''), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
    const relLum = ([r, g, b]) => 0.2126 * srgbLin(r) + 0.7152 * srgbLin(g) + 0.0722 * srgbLin(b);
    const contrastRatio = (fgHex, bgHex, tintAlpha = 0) => {
      const fg = parseHex(fgHex);
      const base = parseHex(bgHex);
      const bg = tintAlpha > 0 ? fg.map((c, idx) => Math.round(c * tintAlpha + base[idx] * (1 - tintAlpha))) : base;
      const l1 = relLum(fg);
      const l2 = relLum(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    for (const skin of ['orbital', 'depot', 'prism']) {
      const blockRe = new RegExp(`:root\\[data-skin="${skin}"\\]\\[data-theme="light"\\]\\s*\\{([\\s\\S]*?)\\}`);
      const m = blockRe.exec(tokensCss);
      assert.ok(m, `未找到 ${skin} light 主题块`);
      const body = m[1];
      const getVar = (name) => {
        const vm = new RegExp(`${name}:\\s*(#[0-9A-Fa-f]{6})`).exec(body);
        assert.ok(vm, `${skin}-light 缺少十六进制变量 ${name}`);
        return vm[1];
      };
      const bgHex = getVar('--bg');
      const surfaceSolidHex = getVar('--surface-solid');
      const warnHex = getVar('--warn');
      const okHex = getVar('--ok');
      for (const surf of [surfaceSolidHex, bgHex]) {
        const crWarnRaw = contrastRatio(warnHex, surf, 0);
        const crWarnTinted = contrastRatio(warnHex, surf, 0.09);
        const crOkRaw = contrastRatio(okHex, surf, 0);
        const crOkTinted = contrastRatio(okHex, surf, 0.13);
        assert.ok(crWarnRaw >= 5.5 && crWarnTinted >= 5.5, `P1-9: ${skin}-light --warn(${warnHex}) on ${surf} 对比度不足 5.5:1 (raw=${crWarnRaw.toFixed(2)}, tinted=${crWarnTinted.toFixed(2)})`);
        assert.ok(crOkRaw >= 5.5 && crOkTinted >= 5.5, `P1-9: ${skin}-light --ok(${okHex}) on ${surf} 对比度不足 5.5:1 (raw=${crOkRaw.toFixed(2)}, tinted=${crOkTinted.toFixed(2)})`);
      }
    }
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('63. 通用 PanBot SPA 分享站协议自动适配（/u/<uid> 与 /s/<code>，零硬编码域名，过滤失效/违规项）', async () => {
  const tmp = makeTempDir('heyang-pan-panbot-');
  const mockHttp = async (rawUrl) => {
    const u = String(rawUrl || '');
    if (u.startsWith('https://share-hub.example.test/u/DEMO88')) {
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
        text: async () => '<!DOCTYPE html><html><body><div id="app"></div><script type="module" src="/assets/index.js"></script></body></html>',
      };
    }
    if (u.startsWith('https://share-hub.example.test/api/v1/users/DEMO88/subscription-codes')) {
      return mockJsonRes({
        code: 200,
        message: '操作成功',
        data: {
          list: [
            { code: 'CODE_AI01', library_name: 'AI学习资料', category_name: '合集', is_valid: true, is_expired: false, is_banned: false },
            { code: 'CODE_DEAD', library_name: '过期库', category_name: '旧', is_valid: false, is_expired: true, is_banned: false },
          ],
        },
      });
    }
    if (u.startsWith('https://share-hub.example.test/api/v1/subscription-codes/CODE_AI01/shares')) {
      return mockJsonRes({
        code: 200,
        message: '操作成功',
        data: {
          total: 2,
          list: [
            {
              id: 's1',
              title: '---------\nAI 零基础实战训练营\n包含完整课件',
              share_url: 'https://pan.quark.cn/s/panbotdemo001',
              passcode: 'ab12',
              drive_type: 'quark',
              total_size: 2 * 1024 * 1024 * 1024,
              status: 'active',
              category_name: '合集',
              updated_at: 1796000000,
            },
            {
              id: 's2',
              title: '已失效链接应被过滤',
              share_url: 'https://pan.baidu.com/s/1invalid00000',
              passcode: '',
              drive_type: 'baidu',
              total_size: 100,
              status: 'violated',
              category_name: '合集',
              updated_at: 1796000000,
            },
          ],
        },
      });
    }
    if (u.startsWith('https://plain-html.example.test/page')) {
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
        text: async () => '<html><body>普通网页不是JSON</body></html>',
      };
    }
    return mockJsonRes({ code: 404 }, 404);
  };

  const srv = createPanWorkbenchServer({ dataDir: path.join(tmp, 'data'), httpClient: mockHttp, startAutoPostTimer: false });
  const { url } = await srv.listen(0, '127.0.0.1');
  try {
    // 1. 用户以 custom_json 添加 /u/<uid> SPA 分享站，点击测试自动走 PanBot 协议并命中有效资源
    const addRes = await (
      await fetch(`${url}/api/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '测试盘Bot用户站',
          type: 'custom_json',
          baseUrl: 'https://share-hub.example.test/u/DEMO88',
        }),
      })
    ).json();
    assert.equal(addRes.ok, true);

    const testRes = await (
      await fetch(`${url}/api/sources/${addRes.source.id}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    ).json();
    assert.equal(testRes.ok, true, `PanBot SPA 分享站测试应自动连通: ${JSON.stringify(testRes)}`);
    assert.equal(testRes.sampleCount, 1, '应仅保留 active 条目并过滤 violated 与过期订阅码');

    // 2. 实际搜索命中并校验标题清洗与提取码
    const searchRes = await (
      await fetch(`${url}/api/discover/search`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'AI', sourceIds: [addRes.source.id], prioritizeLibrary: false, checkLinks: false }),
      })
    ).json();
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.items.length, 1);
    assert.equal(searchRes.items[0].title, 'AI 零基础实战训练营');
    assert.equal(searchRes.items[0].passcode, 'ab12');
    assert.equal(searchRes.items[0].provider, 'quark');

    // 3. 非 PanBot 普通 HTML 网页选 custom_json 应给出清晰中文提示而非生硬 HTTP 200
    const badRes = await (
      await fetch(`${url}/api/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '普通HTML误选JSON',
          type: 'custom_json',
          baseUrl: 'https://plain-html.example.test/page',
        }),
      })
    ).json();
    const badTest = await (
      await fetch(`${url}/api/sources/${badRes.source.id}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    ).json();
    assert.equal(badTest.ok, false);
    assert.ok(String(badTest.error || '').includes('HTML 网页'), `应明确提示返回了 HTML 网页: ${badTest.error}`);
  } finally {
    await srv.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
});

test('64. v1.2.0 发版契约：DSH 28/28 TOOL_META 与 6 新路由全覆盖 + package.json 清单磁盘存在 + 模拟 DSH 宿主真实加载冒烟 + PanBot 20s 默认超时', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const agyPlugin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
  const claudePlugin = JSON.parse(fs.readFileSync(path.join(repoRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
  const dshEntryMod = await import('../index.js');
  const dshHostMod = await import('../hosts/dsh/index.js');
  const mcpServerMod = await import('../hosts/mcp/server.mjs');
  const { DSH_TOOL_NAMES, DSH_ROUTES, buildCordisToolDefs, apply: dshApply } = dshHostMod;

  // 1. 跨文件版本与 DSH 清单规范校验
  assert.equal(pkg.version, '1.2.0');
  assert.equal(agyPlugin.version, '1.2.0');
  assert.equal(claudePlugin.version, '1.2.0');
  assert.equal(mcpServerMod.SERVER_INFO.version, '1.2.0');
  assert.ok(pkg.engines && typeof pkg.engines.dsh === 'string' && pkg.engines.dsh.length > 0, 'package.json 必须声明 engines.dsh');
  assert.ok(typeof pkg.icon === 'string' && pkg.icon.length > 0, 'package.json 必须声明顶层 icon');
  assert.equal(fs.existsSync(path.join(repoRoot, pkg.icon)), true, `package.json icon 路径必须存在: ${pkg.icon}`);

  const appShellSrc = fs.readFileSync(path.join(repoRoot, 'hosts', 'mcp', 'app-shell.mjs'), 'utf8');
  assert.ok(appShellSrc.includes("version: '1.2.0'"), 'hosts/mcp/app-shell.mjs 必须同步版本号 1.2.0');
  assert.ok(!appShellSrc.includes("version: '1.0.0'"), 'hosts/mcp/app-shell.mjs 不应残留 1.0.0');

  const dshYmlSrc = fs.readFileSync(path.join(repoRoot, 'docs', 'awesome-dsh-plugin-entry.yml'), 'utf8');
  assert.ok(dshYmlSrc.includes('version: 1.2.0'), 'awesome-dsh-plugin-entry.yml 必须声明 version: 1.2.0');
  assert.ok(
    dshYmlSrc.includes('releases/download/v1.2.0/heyang-pan-workbench-1.2.0.tgz'),
    'awesome-dsh-plugin-entry.yml tarball URL 必须指向 v1.2.0/heyang-pan-workbench-1.2.0.tgz'
  );

  // 2. 断言 package.json files 中列出的每一项在磁盘上都真实存在，且不包含 docs/screenshots
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, 'package.json 必须包含 files 白名单');
  for (const entry of pkg.files) {
    assert.ok(!entry.startsWith('!'), `package.json files 不应依赖否定通配符: ${entry}`);
    const full = path.join(repoRoot, entry);
    assert.equal(fs.existsSync(full), true, `package.json files 条目在磁盘上不存在: ${entry}`);
    assert.notEqual(entry.replace(/\\/g, '/').replace(/\/+$/, ''), 'docs', 'package.json files 必须排除 docs/screenshots，不可整目录打包 docs');
    assert.ok(!entry.replace(/\\/g, '/').includes('docs/screenshots'), `package.json files 不得包含 docs/screenshots: ${entry}`);
  }

  // 3. 断言 DSH_ROUTES 补齐全部 6 个新增端点及 /api/pan-workbench/ui/js/views/:asset
  const routeMap = new Map(DSH_ROUTES.map((r) => [r.path, r.methods]));
  const requiredRoutes = [
    ['/api/pan-workbench/ui/js/views/:asset', 'GET'],
    ['/api/pan-workbench/files/cross-disk-transfer', 'POST'],
    ['/api/pan-workbench/files/search', 'GET'],
    ['/api/pan-workbench/ingest/repackage', 'POST'],
    ['/api/pan-workbench/library/refresh-all-index', 'POST'],
    ['/api/pan-workbench/pool/xunlei-preflight', 'POST'],
    ['/api/pan-workbench/settings', 'GET'],
    ['/api/pan-workbench/settings', 'PUT'],
  ];
  for (const [routePath, method] of requiredRoutes) {
    assert.ok(routeMap.has(routePath), `DSH_ROUTES 缺失路由: ${routePath}`);
    assert.ok(routeMap.get(routePath).includes(method), `DSH_ROUTES 路由 ${routePath} 缺失方法 ${method}`);
  }

  // 4. 断言服务端 DSH_TOOL_NAMES 与 buildCordisToolDefs 精确为 28/28，且可由模拟 DSH 宿主加载
  assert.equal(DSH_TOOL_NAMES.length, 28, 'DSH_TOOL_NAMES 必须为 28 个工具');
  const cordisDefs = buildCordisToolDefs();
  assert.deepEqual(
    cordisDefs.map((d) => d.name),
    DSH_TOOL_NAMES,
    'buildCordisToolDefs() 必须与 DSH_TOOL_NAMES 28/28 精确对齐'
  );
  assert.equal(typeof dshEntryMod.apply, 'function', '根入口 index.js 必须导出 apply');

  const registeredTools = [];
  const registeredPrefixRoutes = [];
  const registeredLegacyRoutes = [];
  const registeredStaticModules = [];
  const mockServerCtx = {
    webServer: {
      register(spec) {
        registeredPrefixRoutes.push(spec);
      },
    },
    connection: {
      fetch: {
        register(spec) {
          registeredLegacyRoutes.push(spec);
        },
      },
    },
    webui: {
      addStaticModule(mod) {
        registeredStaticModules.push(mod);
      },
    },
    tools: {
      register(def) {
        registeredTools.push(def);
      },
    },
    effect(fn) {
      return fn();
    },
    inject(deps, cb) {
      cb(mockServerCtx);
    },
  };
  dshApply(mockServerCtx, {});
  assert.equal(registeredTools.length, 28, '模拟 DSH 宿主 apply(ctx) 必须注册全部 28 个工具');
  assert.deepEqual(
    registeredTools.map((t) => t.name),
    DSH_TOOL_NAMES,
    '模拟 DSH 宿主注册的工具名必须与 DSH_TOOL_NAMES 28/28 完全一致'
  );
  assert.equal(registeredPrefixRoutes.length, 1, '必须注册 1 条 /api/pan-workbench 前缀路由');
  assert.equal(registeredPrefixRoutes[0].path, '/api/pan-workbench');
  assert.equal(registeredLegacyRoutes.length, DSH_ROUTES.length, '必须向 legacy connection.fetch 注册全部 DSH_ROUTES');
  assert.equal(registeredStaticModules.length, 1, '必须注册 1 个 WebUI 静态前端模块');
  assert.equal(fs.existsSync(registeredStaticModules[0].path), true, 'WebUI 静态前端模块路径必须真实存在');

  // 5. 模拟 DSH WebUI 客户端沙箱加载 hosts/dsh/client.js，验证 28/28 tool.call.toolview 槽位注册成功
  const clientCode = fs.readFileSync(path.join(repoRoot, 'hosts', 'dsh', 'client.js'), 'utf8');
  let loadedModuleSpec = null;
  const mockReact = {
    createElement(type, props, ...children) {
      return { type, props: props || null, children };
    },
    useState(init) {
      return [typeof init === 'function' ? init() : init, () => {}];
    },
    useEffect() {},
    useRef(init) {
      return { current: init };
    },
    useCallback(fn) {
      return fn;
    },
    Component: class MockComponent {
      constructor(props) {
        this.props = props || {};
        this.state = {};
      }
      setState(next) {
        this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state) : next) };
      }
    },
  };
  const sandboxWindow = {
    __ModuleLoader__: {
      load(spec) {
        loadedModuleSpec = spec;
      },
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
    setTimeout,
    clearTimeout,
  };
  const sandbox = {
    window: sandboxWindow,
    document: {
      documentElement: {
        getAttribute: () => 'dark',
        classList: { contains: () => false },
      },
      body: {
        getAttribute: () => 'dark',
        classList: { contains: () => false },
      },
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    console,
  };
  vm.runInNewContext(clientCode, sandbox, { filename: 'hosts/dsh/client.js' });
  assert.ok(loadedModuleSpec && loadedModuleSpec.id === 'heyang-pan-workbench', 'client.js 必须通过 __ModuleLoader__.load 注册');
  const clientPlugin = loadedModuleSpec.factory((modName) => {
    assert.equal(modName, 'react');
    return mockReact;
  });
  assert.equal(clientPlugin.name, 'heyang-pan-workbench');
  assert.equal(typeof clientPlugin.apply, 'function');

  const registeredSlots = [];
  const mockClientCtx = {
    get: () => null,
    inject: () => {},
    slots: {
      inject(_slotName, factory) {
        return factory();
      },
      register(meta, component) {
        registeredSlots.push({ meta, component });
      },
    },
  };
  clientPlugin.apply(mockClientCtx);

  const mainSlots = registeredSlots.filter((s) => s.meta.name === 'main');
  const sidebarSlots = registeredSlots.filter((s) => s.meta.name === 'sidebar.panellist');
  const toolviewSlots = registeredSlots.filter((s) => s.meta.name === 'tool.call.toolview');
  assert.equal(mainSlots.length, 1, 'client.js 必须注册 1 个 main 槽位');
  assert.equal(sidebarSlots.length, 1, 'client.js 必须注册 1 个 sidebar.panellist 槽位');
  assert.equal(toolviewSlots.length, 28, 'client.js 必须注册全部 28 个 tool.call.toolview 槽位');
  assert.deepEqual(
    toolviewSlots.map((s) => s.meta.key).sort(),
    [...DSH_TOOL_NAMES].sort(),
    'client.js TOOL_META 必须 100% 覆盖 DSH_TOOL_NAMES (28/28)'
  );
  // 实际渲染 pan_auto_monetize_pipeline 卡片验证无运行期错误
  const pipelineSlot = toolviewSlots.find((s) => s.meta.key === 'pan_auto_monetize_pipeline');
  assert.ok(pipelineSlot, '必须包含 pan_auto_monetize_pipeline toolview 槽位');
  const renderedNode = pipelineSlot.component({
    status: 'completed',
    output: JSON.stringify({ ok: true, message: '变现流水线执行完成', items: [{ id: '1' }] }),
  });
  assert.ok(renderedNode && renderedNode.type, 'pan_auto_monetize_pipeline 卡片组件应正常渲染');

  // 6. 验证 PanBot SPA 默认超时放宽至 20s（适配 8.6-11.6s 实测响应）
  const observedTimeouts = [];
  const tmpPb = makeTempDir('heyang-pan-panbot-timeout-');
  const mockPbHttp = async (rawUrl, opts = {}) => {
    observedTimeouts.push({ url: String(rawUrl), timeoutMs: Number(opts?.timeoutMs || 0) });
    const u = String(rawUrl || '');
    if (u.includes('/api/v1/users/SLOW88/subscription-codes')) {
      return mockJsonRes({
        code: 200,
        data: { list: [{ code: 'C1', library_name: '合集', is_valid: true, is_expired: false, is_banned: false }] },
      });
    }
    if (u.includes('/api/v1/subscription-codes/C1/shares')) {
      return mockJsonRes({
        code: 200,
        data: { list: [{ title: 'Python资料', share_url: 'https://pan.quark.cn/s/slowok001', drive_type: 'quark', status: 'active' }] },
      });
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
      text: async () => '<html><body><div id="app"></div></body></html>',
    };
  };
  const pbSrv = createPanWorkbenchServer({ dataDir: path.join(tmpPb, 'data'), httpClient: mockPbHttp, startAutoPostTimer: false });
  const { url: pbUrl } = await pbSrv.listen(0, '127.0.0.1');
  try {
    const added = await (
      await fetch(`${pbUrl}/api/sources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '慢速PanBot站', type: 'custom_json', baseUrl: 'https://slow-hub.example.test/u/SLOW88' }),
      })
    ).json();
    assert.equal(added.ok, true);
    assert.ok(added.source.timeoutMs >= 20000, `PanBot 源入库默认超时应 >= 20000ms，实际 ${added.source.timeoutMs}`);
    const tested = await (
      await fetch(`${pbUrl}/api/sources/${added.source.id}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    ).json();
    assert.equal(tested.ok, true);
    const apiCalls = observedTimeouts.filter((x) => x.url.includes('/api/v1/'));
    assert.ok(apiCalls.length >= 2, '应发起 PanBot API 探测请求');
    for (const c of apiCalls) {
      assert.ok(c.timeoutMs >= 20000, `PanBot API 探测超时应 >= 20000ms，实际 ${c.timeoutMs} (${c.url})`);
    }
  } finally {
    await pbSrv.close();
    try { fs.rmSync(tmpPb, { recursive: true, force: true }); } catch {}
  }
});
