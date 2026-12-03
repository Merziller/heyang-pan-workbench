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
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PanDatabase } from '../server/db/database.mjs';
import { CredentialVault, maskSecret, redactSensitiveObject } from '../server/cloud/vault.mjs';
import { detectNetdiskProvider, extractLinksFromText, probeShareLinkMultiDisk } from '../server/cloud/link-checker.mjs';
import { PROVIDER_MATRIX } from '../server/cloud/registry.mjs';
import { extractProviderCredential, PROVIDER_LOGIN_GUIDES } from '../server/cloud/browser-login.mjs';
import { filterCompliantItems } from '../server/relay/compliance-filter.mjs';
import { SearchGateway, sanitizeHtmlForFallback, stripHtmlTags } from '../server/relay/search-gateway.mjs';
import { AccountPoolManager } from '../server/relay/pool.mjs';
import {
  assertSafeLocalDeleteTarget,
  checkLocalTargetStability,
  cleanLocalAdFiles,
  createZipArchive,
  detectFfmpegTools,
  isIncompleteDownloadFile,
  scanLocalTarget,
} from '../server/media/processor.mjs';
import { PersonalIsolationVault, isLoopbackAddress } from '../server/isolation/personal-vault.mjs';
import { sanitizeModelOutput, parseReactToolCall } from '../server/agent/runtime.mjs';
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
      if (t && ['completed', 'failed', 'cancelled'].includes(t.status)) return t;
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
    assert.equal(partialTask.status, 'failed');
    assert.equal(partialTask.localDeleted, false);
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
    assert.equal(res.items[0].sizeText, '2.5G');
    assert.equal(res.items[0].updatedAt, '2026-11-25 14:56:35');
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
