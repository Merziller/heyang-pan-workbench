/**
 * 工作舱 06 · 系统设置（一屏 6 大板块卡片 + 独立右侧滑出抽屉隔离）
 * 6 大独立配置板块：
 *   1) engine   · 引擎与 AI 设置（AI 模型 / 聚合搜索源 / 合规过滤 / 演示数据）
 *   2) deploy   · 四形态部署（本机 / 空闲笔记本 / 服务器 Docker / NAS Docker）
 *   3) push     · 外部站点 / Webhook 通用推送中心
 *   4) brandkit · 品牌配套件 · 分享附件
 *   5) notify   · 多通道消息通知推送
 *   6) backup   · 加密备份与换机迁移
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { get, post, put, patch, del, asList, bridgeSettingsApi } from '../api.js';
import { icon } from '../icons.js';
import { esc, delegate, toast, toastError, busy, badge, switchEl, confirmDialog, formData, copyText } from '../ui.js';
import { pick, BRIDGE_MODES, BRIDGE_THRESHOLD_PRESETS, normalizeBridgeSettings, formatBridgeStrategyText } from '../domain.js';
import { openSourcesModal, sourceRows } from '../sources.js';
import { mountPushTargetsSection, fetchPushTargets } from '../push-targets.js';
import { mountBrandKitSection, fetchBrandKit, getBrandKitSummary } from '../brand-kit.js';
import { mountNotifySection, mountBackupSection } from '../pool-extras.js';
import { openFsPicker } from '../fs-picker.js';

const DEPLOY_ICON = {
  local: 'monitor',
  laptop: 'laptop',
  'spare-laptop': 'laptop',
  spare_laptop: 'laptop',
  server: 'server',
  docker: 'container',
  server_docker: 'container',
  nas: 'nas',
  nas_docker: 'nas',
};

const DEFAULT_PROFILES = [
  { id: 'local', name: '本机', desc: '在当前电脑静默启动，浏览器访问 127.0.0.1:43120，私密隔舱可用。', command: 'node bin/heyang-pan-cli.mjs studio --open' },
  { id: 'spare-laptop', name: '空闲笔记本', desc: '把闲置笔记本作为 7×24 下载与转存节点，局域网内访问。', command: 'node scripts/start-spare-laptop.mjs' },
  { id: 'server', name: '服务器 Docker', desc: '云服务器容器化部署，强制访问令牌鉴权，自动关闭私密隔舱。', command: 'docker compose -f deploy/server/docker-compose.yml up -d' },
  { id: 'nas', name: 'NAS Docker', desc: '群晖 / 威联通 / 飞牛 NAS 部署，挂载热文件夹与资料目录。', command: 'docker compose -f deploy/nas/docker-compose.nas.yml up -d' },
];

const AI_PRESETS = [
  { id: 'magpie', name: '本机网关 Magpie (:3425)', baseUrl: 'http://127.0.0.1:3425/v1', desc: '支持自由选用本机 Magpie 挂载的任意免费号池或付费模型，严格只跑你选中的模型' },
  { id: 'heyangai', name: '禾杨 AI 网关', baseUrl: 'https://api.heyangai.com/v1', desc: '禾杨智绘托管网关，需填写访问密钥并手动选定具体模型' },
  { id: 'byok', name: '自带密钥（BYOK）', baseUrl: '', desc: '任意 OpenAI 兼容接口，自填地址、模型与密钥' },
];

export const SETTING_MODULES = [
  {
    id: 'engine',
    no: '01',
    icon: 'brain',
    title: '引擎与 AI 设置',
    short: '引擎与 AI',
    sub: '智能跨盘缓存策略、AI 模型预设、聚合搜索源与商用合规过滤',
    desc: '配置智能跨盘双模缓存（默认 50 GB 整包暂存并发 / 零落盘）、AI 模型预设、多源聚合搜索源、商用合规规则及演示数据。',
  },
  {
    id: 'deploy',
    no: '02',
    icon: 'server',
    title: '四形态部署',
    short: '四形态部署',
    sub: '本机 / 空闲笔记本 / 服务器 Docker / NAS Docker 形态与启动命令',
    desc: '随时查看当前运行节点形态、局域网与容器部署注意事项，一键复制对应启动与编排命令。',
  },
  {
    id: 'push',
    no: '03',
    icon: 'send',
    title: '外部站点 / Webhook 推送中心',
    short: '外部推送',
    sub: '自定义 Webhook、禾杨 OPC、Pan-Relay、飞书多维表与钉钉 AI 表格',
    desc: '开源通用多目标推送协议，零硬编码私密地址与 Token，支持鉴权加密、自定义 JSON 模板与实时连通测试。',
  },
  {
    id: 'brandkit',
    no: '04',
    icon: 'paperclip',
    title: '品牌配套件 · 分享附件',
    short: '品牌配套件',
    sub: '群二维码 / 海报 / 说明卡附件库、全局开关与 4 处触发点策略',
    desc: '可控管理分享根目录自动混入的品牌二维码、海报与说明文档，严守私密隔离舱永久硬跳过原则。',
  },
  {
    id: 'notify',
    no: '05',
    icon: 'bell',
    title: '多通道消息通知推送',
    short: '消息通知',
    sub: '企微 / 钉钉 / 飞书 / Server酱 / PushPlus / 自定义 Webhook 6 通道',
    desc: '任务完成、跨盘桥接成功、死链预警、容量熔断与删源腾空间实时推送到手机与工作群，凭据全加密存储。',
  },
  {
    id: 'backup',
    no: '06',
    icon: 'archive',
    title: '加密备份与换机迁移',
    short: '备份迁移',
    sub: 'PBKDF2 + AES-256-GCM 整库加密打包导出与新机无损合并恢复',
    desc: '一键打包号池配置、多盘资料库、聚合源与全部设置，支持口令加密凭据导出，换机或迁移 NAS 秒级无损还原。',
  },
];

const mem = { deploy: null };

export default {
  id: 'settings',
  no: '06',
  icon: 'sliders',
  short: '系统设置',
  long: '配置中心',
  title: '系统设置 · 引擎与外设配置中心',
  mount(el, ctx) {
    const { state } = ctx;
    let agentCfg = state.agentConfig || null;
    let prefs = state.prefs || {};
    let bridgeCfg = normalizeBridgeSettings(state.bridgeSettings);
    let profiles = null;
    let sourcesList = null;
    let pushTargetsList = Array.isArray(state.pushTargets) ? state.pushTargets : null;
    let notifyCfg = null;
    let libraryTotal = 0;

    let activeDrawerId = '';
    let activeDrawerCleanup = null;
    let drawerHost = null;
    let drawerOpenAnim = false;
    let unmounted = false;

    el.innerHTML = `
      <div class="view-head">
        <div>
          <div class="eyebrow">${icon('sliders', 'sm')}Bay 06 · System Settings</div>
          <h1 class="view-title">系统设置 · 独立配置中心</h1>
          <p class="view-desc">一屏总览 6 大系统模块实时状态；点击任意卡片在右侧独立抽屉中专注配置，互不干扰、告别超长滚动页。</p>
        </div>
        <div class="view-actions">
          <button type="button" class="btn ghost" data-act="go-pool">${icon('pool', 'sm')}返回网盘号池</button>
          <button type="button" class="btn" data-act="refresh-all">${icon('refresh', 'sm')}刷新全部状态</button>
        </div>
      </div>
      <div class="settings-grid" data-settings-grid></div>`;

    const gridEl = el.querySelector('[data-settings-grid]');

    /* =================================================================
       6 张总览卡片状态摘要计算
       ================================================================= */
    function codeLabelForSkin(no) {
      if (state.skin === 'depot') return `MOD ${no}`;
      if (state.skin === 'prism') return `0${Number(no)}`;
      return `CFG-${no}`;
    }

    function moduleSummary(modId) {
      if (modId === 'engine') {
        const prov = pick(agentCfg, 'providerPreset', 'provider', 'preset') || 'magpie';
        const activeSlot = agentCfg && agentCfg.profiles && agentCfg.profiles[prov];
        const modelName = String((activeSlot && activeSlot.model) || pick(agentCfg, 'model', 'activeModel', 'resolvedModel') || '').trim();
        const baseStr = String((activeSlot && activeSlot.baseUrl) ?? pick(agentCfg, 'baseUrl', 'base_url') ?? '').trim();
        const connected = activeSlot && typeof activeSlot.connected === 'boolean'
          ? activeSlot.connected
          : pick(agentCfg, 'connected', 'online', 'reachable', 'status.ok');
        const enabledSrc = Array.isArray(sourcesList) ? sourcesList.filter((s) => s.enabled !== false).length : null;
        const cf = prefs.complianceFilter;
        const cfOn = cf === undefined ? true : typeof cf === 'object' ? cf.enabled !== false : Boolean(cf);
        const brModeObj = BRIDGE_MODES.find((m) => m.id === bridgeCfg.bridgeCacheMode) || BRIDGE_MODES[0];
        const brMetric = bridgeCfg.bridgeCacheMode === 'smart'
          ? `跨盘：${brModeObj.short} ≤ ${bridgeCfg.bridgeDiskThresholdGb} GB`
          : `跨盘：${brModeObj.short}`;
        const statusBadge = !baseStr || !modelName
          ? badge('未选定模型', 'warn')
          : connected === true
            ? badge('模型已连通', 'ok live')
            : connected === false
              ? badge('模型未连通', 'warn')
              : badge('待测试连通', 'muted plain');
        return {
          statusBadge,
          metrics: [
            brMetric,
            modelName ? `模型：${modelName.slice(0, 22)}` : '模型：未选定（请前往配置）',
            enabledSrc !== null ? `搜索源：${enabledSrc}/${sourcesList.length} 启用` : '搜索源：加载中',
            cfOn ? '商用合规过滤：开' : '商用合规过滤：关',
          ],
        };
      }
      if (modId === 'deploy') {
        const list = (profiles && profiles.length ? profiles : DEFAULT_PROFILES);
        const curMode = pick(state.health, 'deployMode', 'runMode', 'mode') || prefs.deployMode || 'local';
        const cur = list.find((p) => p.active || p.current || p.id === curMode) || list[0];
        const curName = pick(cur, 'name', 'title', 'label') || '本机';
        return {
          statusBadge: badge(`当前：${curName}`, 'ok live'),
          metrics: [
            `支持形态：${list.length} 种`,
            state.isLoopback ? '本机回环：隔离舱可用' : '远程访问：令牌鉴权',
          ],
        };
      }
      if (modId === 'push') {
        const list = Array.isArray(pushTargetsList) ? pushTargetsList : [];
        const enabled = list.filter((t) => t.enabled);
        const def = enabled.find((t) => t.isDefault) || list.find((t) => t.isDefault);
        return {
          statusBadge: enabled.length > 0 ? badge(`${enabled.length} 目标启用`, 'ok') : badge('未配置目标', 'muted'),
          metrics: enabled.length > 0
            ? [`已配目标：${list.length} 个`, def ? `默认：${def.name}` : '5 大开源协议预设']
            : ['默认洁净空状态', '支持 Webhook / OPC / 飞书 / 钉钉'],
        };
      }
      if (modId === 'brandkit') {
        const bk = getBrandKitSummary(state.brandKit);
        return {
          statusBadge: bk.enabled ? badge(`已启用 · ${bk.enabledAssetsCount} 件`, 'ok') : badge('默认关闭', 'muted'),
          metrics: [
            `附件库：${bk.totalAssets} 件`,
            bk.placement === 'root_pinned' ? '策略：00_ 置顶根目录' : bk.placement === 'subfolder' ? '策略：独立子目录' : '策略：根目录原名',
            '私密隔舱永久硬跳过',
          ],
        };
      }
      if (modId === 'notify') {
        const cfg = notifyCfg || {};
        const chObj = (cfg.channels && typeof cfg.channels === 'object') ? cfg.channels : {};
        const enabledCh = Object.values(chObj).filter((c) => c && c.enabled).length;
        const on = Boolean(cfg.enabled);
        return {
          statusBadge: on ? badge(`已启用 · ${enabledCh}/6 通道`, enabledCh > 0 ? 'ok' : 'warn') : badge('总开关关闭', 'muted'),
          metrics: [
            `启用通道：${enabledCh} / 6`,
            '凭据 AES-256-GCM 加密',
          ],
        };
      }
      if (modId === 'backup') {
        const accN = asList(state.poolOverview, 'accounts').length;
        const libN = Number(libraryTotal || 0);
        return {
          statusBadge: badge('PBKDF2 加密就绪', 'accent plain'),
          metrics: [
            `号池账号：${accN} 个`,
            `资料库：${libN} 条`,
          ],
        };
      }
      return { statusBadge: '', metrics: [] };
    }

    function renderGrid() {
      if (unmounted) return;
      gridEl.innerHTML = SETTING_MODULES.map((m) => {
        const sum = moduleSummary(m.id);
        const isOpen = activeDrawerId === m.id;
        return `
          <article class="settings-card ${isOpen ? 'active' : ''}" data-open-drawer="${esc(m.id)}" role="button" tabindex="0" aria-label="打开「${esc(m.title)}」配置抽屉">
            <div class="sc-top">
              <div class="sc-ico-wrap">
                <span class="sc-ico">${icon(m.icon)}</span>
                <span class="sc-code mono">${esc(codeLabelForSkin(m.no))}</span>
              </div>
              <div class="sc-status">${sum.statusBadge}</div>
            </div>
            <div class="sc-body">
              <h2 class="sc-title">${esc(m.title)}</h2>
              <p class="sc-desc">${esc(m.desc)}</p>
            </div>
            <div class="sc-metrics">
              ${sum.metrics.map((t) => `<span class="sc-metric-pill">${esc(t)}</span>`).join('')}
            </div>
            <div class="sc-foot">
              <span class="sc-foot-hint">独立抽屉专注配置</span>
              <span class="sc-open-cta">打开配置抽屉 ${icon('arrowRight', 'sm')}</span>
            </div>
          </article>`;
      }).join('');
    }

    /* =================================================================
       板块 1 · 引擎与 AI 设置（独立抽屉内完整渲染）
       ================================================================= */
    function mountEngineModule(container) {
      container.innerHTML = `
        <div class="stack" style="gap:16px">
          <div class="panel" id="bridge-cache-policy-section">
            <div class="panel-head">
              <h3>${icon('hardDrive')}智能跨盘缓存策略</h3>
              <span class="badge plain ok mono" data-bridge-free-badge hidden></span>
            </div>
            <div class="panel-body" data-bridge></div>
          </div>
          <div class="panel" id="ai-model-config-section">
            <div class="panel-head"><h3>${icon('brain')}AI 模型配置</h3><span class="panel-sub" data-ai-status></span></div>
            <div class="panel-body" data-ai></div>
          </div>
          <div class="panel">
            <div class="panel-head"><h3>${icon('globe')}聚合搜索源</h3><div class="panel-actions"><button type="button" class="btn xs" data-eng="sources">${icon('sliders', 'sm')}管理全部</button></div></div>
            <div class="panel-body flush" data-sources></div>
          </div>
          <div class="panel">
            <div class="panel-head"><h3>${icon('shield')}内容安全与合规</h3></div>
            <div class="panel-body stack" data-prefs></div>
          </div>
          <div class="panel">
            <div class="panel-head"><h3>${icon('database')}演示数据管理</h3><span class="panel-sub">带明确演示标签，可一键清空</span></div>
            <div class="panel-body row" style="flex-wrap:wrap">
              <button type="button" class="btn" data-eng="demo-seed">${icon('download', 'sm')}加载演示数据</button>
              <button type="button" class="btn danger" data-eng="demo-clear">${icon('trash', 'sm')}清空演示数据</button>
              <span class="muted small">默认开机保持干净真实状态，不会自动造数</span>
            </div>
          </div>
        </div>`;

      const $c = (s) => container.querySelector(s);

      // 智能跨盘双模缓存策略本地编辑草稿
      let bridgeDraft = { ...bridgeCfg };

      function syncBridgeMetaNodes() {
        const freeBadge = $c('[data-bridge-free-badge]');
        if (freeBadge) {
          if (bridgeDraft.freeDiskText) {
            freeBadge.hidden = false;
            freeBadge.textContent = `当前可用磁盘：${bridgeDraft.freeDiskText}`;
          } else {
            freeBadge.hidden = true;
            freeBadge.textContent = '';
          }
        }
        const freeInline = $c('[data-bridge-free-inline]');
        if (freeInline) {
          freeInline.textContent = bridgeDraft.freeDiskText
            ? `当前可用磁盘：${bridgeDraft.freeDiskText}`
            : '正在探测临时目录所在磁盘可用空间…';
        }
        const resolvedEl = $c('[data-bridge-resolved-dir]');
        if (resolvedEl) {
          resolvedEl.textContent = bridgeDraft.resolvedTempDir
            ? `当前生效目录：${bridgeDraft.resolvedTempDir}（传完自动清空 0 残留）`
            : '留空使用工坊默认临时目录（任务结束后自动彻底清空，0 残留）';
        }
      }

      function renderBridgePolicy() {
        const box = $c('[data-bridge]');
        if (!box) return;
        const mode = bridgeDraft.bridgeCacheMode;
        const gb = bridgeDraft.bridgeDiskThresholdGb;
        const isZero = mode === 'zero_disk';
        const hasCustomDir = Boolean(String(bridgeDraft.bridgeTempDir || '').trim());

        box.innerHTML = `
          <form class="stack" data-bridge-form style="gap:14px" autocomplete="off">
            <div class="bridge-mode-grid" role="radiogroup" aria-label="跨盘缓存模式">
              ${BRIDGE_MODES.map((m) => `
                <label class="bridge-mode-card ${mode === m.id ? 'active' : ''}" data-bridge-mode-card="${esc(m.id)}">
                  <input type="radio" name="bridgeCacheMode" value="${esc(m.id)}" ${mode === m.id ? 'checked' : ''} />
                  <div class="bmc-head">
                    <span class="bmc-ico">${icon(m.icon, 'sm')}</span>
                    <span class="bmc-name">${esc(m.name)}</span>
                    <span class="bmc-tick">${icon('check', 'sm')}</span>
                  </div>
                  <div class="bmc-desc">${esc(m.desc)}</div>
                </label>`).join('')}
            </div>

            <div class="bridge-threshold-box ${isZero ? 'is-dimmed' : ''}" data-bridge-threshold-box>
              <div class="row between" style="gap:8px;flex-wrap:wrap">
                <div class="row" style="gap:6px">
                  <b class="small">整包暂存上限阈值（GB）</b>
                  <span class="tiny muted">${isZero ? '当前为纯内存零落盘模式，阈值暂不触发' : '单任务总大小不超过该上限时走整包高速暂存 + 多盘独立全速并发'}</span>
                </div>
                <span class="bridge-disk-pill mono" data-bridge-free-inline></span>
              </div>
              <div class="bridge-threshold-row mt-s">
                <div class="chips" role="group" aria-label="快捷阈值档位">
                  ${BRIDGE_THRESHOLD_PRESETS.map((v) => `<button type="button" class="chip mono" data-bridge-preset="${v}" aria-pressed="${Number(gb) === v}">${v} GB</button>`).join('')}
                </div>
                <div class="bridge-gb-input-wrap">
                  <input class="input mono" type="number" name="bridgeDiskThresholdGb" min="0.5" max="2000" step="0.5" value="${esc(String(gb))}" aria-label="自定义整包暂存上限（GB）" />
                  <span class="bridge-gb-unit mono">GB</span>
                </div>
              </div>
              <div class="tiny muted mt-s">允许范围 <span class="mono">0.5 ~ 2000 GB</span>（默认 <span class="mono">50 GB</span>）；执行前自动校验所在盘余量（需留足 2 GB 安全余量），空间不足自动无损降级至零落盘流式引擎。</div>
            </div>

            <div class="bridge-dir-box">
              <label class="field">
                <span>可选自定义缓存目录（传完自动清理 0 残留）</span>
                <div class="input-group">
                  <input class="input mono" name="bridgeTempDir" value="${esc(bridgeDraft.bridgeTempDir || '')}" placeholder="留空使用默认目录，例如 D:\\PanBridgeCache" />
                  <button type="button" class="btn sm" data-eng="bridge-pick-dir">${icon('folder', 'sm')}浏览选择目录</button>
                  ${hasCustomDir ? `<button type="button" class="btn sm ghost" data-eng="bridge-clear-dir">恢复默认</button>` : ''}
                </div>
                <span class="field-hint mono" data-bridge-resolved-dir></span>
              </label>
            </div>

            <div class="row between" style="gap:8px;flex-wrap:wrap">
              <div class="row" style="gap:8px">
                <button type="submit" class="btn primary" data-bridge-save>${icon('check', 'sm')}保存跨盘缓存策略</button>
                <button type="button" class="btn ghost sm" data-eng="bridge-reset">恢复推荐默认（50 GB）</button>
              </div>
              <span class="tiny muted">任务完成或异常终止均自动递归清理缓存目录</span>
            </div>
          </form>`;

        syncBridgeMetaNodes();

        const form = box.querySelector('[data-bridge-form]');
        const gbInput = form.querySelector('input[name="bridgeDiskThresholdGb"]');
        const dirInput = form.querySelector('input[name="bridgeTempDir"]');

        const syncPresetActive = (val) => {
          const num = Number(val);
          form.querySelectorAll('[data-bridge-preset]').forEach((btn) => {
            btn.setAttribute('aria-pressed', String(Number(btn.dataset.bridgePreset) === num));
          });
        };

        form.addEventListener('change', (e) => {
          if (e.target.name === 'bridgeCacheMode') {
            bridgeDraft.bridgeCacheMode = e.target.value;
            form.querySelectorAll('[data-bridge-mode-card]').forEach((card) => {
              card.classList.toggle('active', card.dataset.bridgeModeCard === bridgeDraft.bridgeCacheMode);
            });
            const thBox = form.querySelector('[data-bridge-threshold-box]');
            if (thBox) thBox.classList.toggle('is-dimmed', bridgeDraft.bridgeCacheMode === 'zero_disk');
            const subHint = thBox?.querySelector('.tiny.muted');
            if (subHint) {
              subHint.textContent = bridgeDraft.bridgeCacheMode === 'zero_disk'
                ? '当前为纯内存零落盘模式，阈值暂不触发'
                : '单任务总大小不超过该上限时走整包高速暂存 + 多盘独立全速并发';
            }
          }
        });

        form.addEventListener('input', (e) => {
          if (e.target === gbInput) {
            const v = Number(gbInput.value);
            if (Number.isFinite(v)) bridgeDraft.bridgeDiskThresholdGb = v;
            syncPresetActive(v);
          } else if (e.target === dirInput) {
            bridgeDraft.bridgeTempDir = dirInput.value;
          }
        });

        form.addEventListener('click', (e) => {
          const presetBtn = e.target.closest('[data-bridge-preset]');
          if (presetBtn) {
            const val = Number(presetBtn.dataset.bridgePreset);
            if (Number.isFinite(val)) {
              bridgeDraft.bridgeDiskThresholdGb = val;
              if (gbInput) gbInput.value = String(val);
              syncPresetActive(val);
            }
          }
        });

        form.addEventListener('submit', (e) => {
          e.preventDefault();
          const rawGb = Number(gbInput?.value ?? bridgeDraft.bridgeDiskThresholdGb);
          if (!Number.isFinite(rawGb) || rawGb < 0.5 || rawGb > 2000) {
            toast('上限阈值超出范围', '请输入 0.5 ~ 2000 GB 之间的数值', 'warn', 3200);
            gbInput && gbInput.focus();
            return;
          }
          const payload = {
            bridgeCacheMode: bridgeDraft.bridgeCacheMode,
            bridgeDiskThresholdGb: Math.round(rawGb * 10) / 10,
            bridgeTempDir: String(dirInput?.value ?? bridgeDraft.bridgeTempDir ?? '').trim(),
          };
          busy(form.querySelector('[data-bridge-save]'), async () => {
            try {
              const saved = await bridgeSettingsApi.put(payload);
              bridgeCfg = normalizeBridgeSettings(saved || payload);
              bridgeDraft = { ...bridgeCfg };
              state.bridgeSettings = bridgeCfg;
              ctx.bus.emit('bridge:settings', bridgeCfg);
              renderBridgePolicy();
              renderGrid();
              toast('智能跨盘缓存策略已保存', formatBridgeStrategyText(bridgeCfg), 'ok', 3000);
            } catch (err) {
              toastError(err, '保存跨盘缓存策略失败');
            }
          });
        });
      }

      // 三套 AI 模型预设独立分槽草稿（切来切去永不丢 BYOK / 禾杨 AI 已填内容，且 availableModels/connected 严格按槽隔离）
      const normModelList = (raw) => {
        const list = Array.isArray(raw) ? raw : [];
        const seen = new Set();
        const out = [];
        for (const m of list) {
          const id = String(typeof m === 'string' ? m : (pick(m, 'id', 'name') || '')).trim();
          if (id && !seen.has(id)) { seen.add(id); out.push(id); }
        }
        return out;
      };
      const drafts = {
        magpie: { baseUrl: 'http://127.0.0.1:3425/v1', model: '', apiKey: '', hasApiKey: false, apiKeyMasked: '', clearApiKey: false, availableModels: [], connected: null, lastTestedAt: '' },
        heyangai: { baseUrl: 'https://api.heyangai.com/v1', model: '', apiKey: '', hasApiKey: false, apiKeyMasked: '', clearApiKey: false, availableModels: [], connected: null, lastTestedAt: '' },
        byok: { baseUrl: '', model: '', apiKey: '', hasApiKey: false, apiKeyMasked: '', clearApiKey: false, availableModels: [], connected: null, lastTestedAt: '' },
      };
      let activeProvider = 'magpie';

      function syncDraftsFromConfig(cfg, { preserveActive = false, resetClearFlags = true } = {}) {
        const c = cfg || {};
        const profilesObj = (c.profiles && typeof c.profiles === 'object') ? c.profiles : {};
        const srvActiveProv = pick(c, 'providerPreset', 'provider', 'preset') || 'magpie';
        if (!preserveActive) {
          activeProvider = AI_PRESETS.some((p) => p.id === srvActiveProv) ? srvActiveProv : 'magpie';
        }
        for (const p of AI_PRESETS) {
          const srv = profilesObj[p.id] && typeof profilesObj[p.id] === 'object' ? profilesObj[p.id] : null;
          const isSrvActive = p.id === srvActiveProv;
          const prev = drafts[p.id];
          const nextClear = resetClearFlags ? false : Boolean(prev.clearApiKey);
          const nextBase = (srv && srv.baseUrl !== undefined)
            ? String(srv.baseUrl || '')
            : isSrvActive
              ? String(pick(c, 'baseUrl', 'base_url', 'endpoint') ?? p.baseUrl)
              : (prev.baseUrl || p.baseUrl);
          const nextModel = (srv && srv.model !== undefined)
            ? String(srv.model || '')
            : isSrvActive
              ? String(pick(c, 'model', 'modelId') || '')
              : prev.model;
          const rawHasKey = srv
            ? Boolean(srv.hasApiKey || srv.apiKeyMasked)
            : isSrvActive
              ? Boolean(c.hasApiKey || c.apiKeyMasked)
              : prev.hasApiKey;
          const rawMasked = srv
            ? String(srv.apiKeyMasked || '')
            : isSrvActive
              ? String(c.apiKeyMasked || '')
              : prev.apiKeyMasked;
          // 严格按槽隔离 availableModels 与 connected，绝不跨槽串台！
          const srvModelsRaw = srv && (Array.isArray(srv.availableModels) || Array.isArray(srv.models))
            ? (srv.availableModels || srv.models)
            : (isSrvActive && !srv ? asList(c, 'availableModels', 'models') : null);
          const nextModels = srvModelsRaw !== null ? normModelList(srvModelsRaw) : prev.availableModels;
          const srvConn = srv && typeof srv.connected === 'boolean'
            ? srv.connected
            : (isSrvActive && !srv && typeof pick(c, 'connected', 'online', 'reachable', 'status.ok') === 'boolean'
              ? Boolean(pick(c, 'connected', 'online', 'reachable', 'status.ok'))
              : prev.connected);
          const nextTestedAt = (srv && srv.lastTestedAt) ? String(srv.lastTestedAt) : prev.lastTestedAt;
          drafts[p.id] = {
            ...prev,
            baseUrl: nextBase,
            model: nextModel,
            hasApiKey: nextClear ? false : rawHasKey,
            apiKeyMasked: nextClear ? '' : rawMasked,
            clearApiKey: nextClear,
            availableModels: nextModels,
            connected: srvConn,
            lastTestedAt: nextTestedAt,
          };
        }
      }

      function snapshotCurrentForm() {
        const form = $c('[data-ai-form]');
        if (!form) return;
        const d = formData(form);
        const slot = drafts[activeProvider];
        if (!slot) return;
        if (d.baseUrl !== undefined) slot.baseUrl = String(d.baseUrl);
        if (d.model !== undefined) slot.model = String(d.model);
        if (d.apiKey !== undefined) {
          slot.apiKey = String(d.apiKey);
          if (slot.apiKey.trim()) slot.clearApiKey = false;
        }
      }

      syncDraftsFromConfig(agentCfg);

      function renderAi() {
        const c = agentCfg || {};
        const preset = AI_PRESETS.find((p) => p.id === activeProvider) || AI_PRESETS[0];
        const slot = drafts[preset.id] || { baseUrl: preset.baseUrl, model: '', apiKey: '', hasApiKey: false, apiKeyMasked: '', clearApiKey: false, availableModels: [], connected: null, lastTestedAt: '' };
        const models = Array.isArray(slot.availableModels) ? slot.availableModels : [];
        const activeSrvProv = pick(c, 'providerPreset', 'provider', 'preset') || 'magpie';
        const statusBadges = [];
        if (slot.connected === true) statusBadges.push(`<span class="badge ok live">已连通${models.length ? ` · ${models.length} 模型` : ''}</span>`);
        else if (slot.connected === false) statusBadges.push(`<span class="badge warn">未连通</span>`);
        if (preset.id !== activeSrvProv) statusBadges.push(`<span class="badge muted plain">切换后保存生效</span>`);
        $c('[data-ai-status]').innerHTML = statusBadges.join(' ');

        const trimmedModel = String(slot.model || '').trim();
        const modelInList = Boolean(trimmedModel && models.includes(trimmedModel));
        const modelPlaceholder = models.length
          ? '请从下方列表手动点选一个模型，或输入具体模型名'
          : preset.id === 'magpie'
            ? '请输入具体模型名，或先「测试连通」再点选（如 gptfree-pool/auto / deepseek-chat）'
            : '请输入具体模型名，或先「测试连通」再点选（如 gpt-4o-mini / deepseek-chat）';
        const probeNoticeHtml = !trimmedModel
          ? `<span class="tiny" style="color:var(--warn);font-weight:600">${icon('alert', 'sm')} 已探测到 ${models.length} 个可用模型，请手动点选一个模型后再保存</span>`
          : modelInList
            ? `<span class="tiny" style="color:var(--ok);font-weight:600">${icon('okCircle', 'sm')} 已探测到 ${models.length} 个可用模型 · 当前选定「${esc(trimmedModel)}」</span>`
            : `<span class="tiny" style="color:var(--warn);font-weight:600">${icon('alert', 'sm')} 已探测到 ${models.length} 个模型，但「${esc(trimmedModel)}」不在列表中，请核对或重新点选</span>`;
        const detectedModelsHtml = models.length ? `
          <div class="ai-detected-box" data-ai-models-box>
            <div class="row between" style="gap:8px;flex-wrap:wrap">
              <span data-ai-probe-notice>${probeNoticeHtml}</span>
              <select class="select sm mono" data-model-picker aria-label="从已探测模型手动点选" style="max-width:260px">
                <option value="" ${!modelInList ? 'selected' : ''}>${trimmedModel && !modelInList ? '请手动点选或保留手填…' : '请手动点选一个模型…'}</option>
                ${models.map((id) => `<option value="${esc(id)}" ${id === trimmedModel ? 'selected' : ''}>${esc(id)}</option>`).join('')}
              </select>
            </div>
            <div class="ai-model-chips mt-s" role="listbox" aria-label="当前预设可用模型列表">
              ${models.slice(0, 24).map((id) => `<button type="button" class="ai-model-chip mono ${id === trimmedModel ? 'active' : ''}" data-pick-model="${esc(id)}" title="点击选用 ${esc(id)}">${esc(id)}</button>`).join('')}
              ${models.length > 24 ? `<span class="tiny muted" style="align-self:center">共 ${models.length} 个（可在右侧下拉选择全部）</span>` : ''}
            </div>
          </div>` : `<div class="tiny muted">${preset.id === 'magpie' ? '支持自由选用本机 Magpie 挂载的任意免费号池或付费模型，严格只跑你选中的模型；点「测试连通」可拉取可选模型列表。' : '填好接口地址与密钥后点「测试连通」即可拉取可用模型列表，再手动点选或输入具体模型名。'}</div>`;
        const keyBadgeHtml = slot.hasApiKey
          ? `<span class="badge plain ok">已保存${slot.apiKeyMasked ? ` ${esc(slot.apiKeyMasked)}` : ''}</span>`
          : slot.clearApiKey
            ? '<span class="badge plain warn">已清空（待保存同步）</span>'
            : '';
        const keyPlaceholder = preset.id === 'magpie'
          ? (slot.hasApiKey ? '已加密保存，留空保持不变；本机免鉴权可点右侧清除' : '可选，本机免鉴权时留空；如之前存过旧密钥可点右侧一键清除')
          : (slot.hasApiKey ? '已加密保存，留空保持不变；输入新值可更新' : '请输入访问密钥（AES-256-GCM 加密）');
        const hasAnyKey = Boolean(slot.hasApiKey || (slot.apiKey && slot.apiKey.trim()));
        $c('[data-ai]').innerHTML = `
          <form class="stack" data-ai-form autocomplete="off">
            <div class="target-grid" style="grid-template-columns:repeat(auto-fill,minmax(160px,1fr))">
              ${AI_PRESETS.map((p) => {
                const s = drafts[p.id];
                const configured = Boolean(s && String(s.baseUrl || '').trim() && String(s.model || '').trim() && (p.id === 'magpie' || s.hasApiKey || (s.apiKey && s.apiKey.trim())));
                return `<label class="target" title="${esc(p.desc)}"><input type="radio" name="provider" value="${p.id}" ${p.id === preset.id ? 'checked' : ''}/><span class="pan-dot" style="--pan-c:var(--accent)">${icon(p.id === 'magpie' ? 'monitor' : p.id === 'heyangai' ? 'cloud' : 'key', 'sm')}</span><span>${esc(p.name)}${configured ? ' · 已配' : ''}</span>${icon('check', 'tick')}</label>`;
              }).join('')}
            </div>
            <div class="muted small" data-ai-desc>${esc(preset.desc)}（三套预设独立分槽加密记忆，模型列表互不串台）</div>
            <label class="field"><span>接口地址（OpenAI 兼容）</span><input class="input mono" name="baseUrl" value="${esc(slot.baseUrl)}" placeholder="${esc(preset.baseUrl || 'https://api.openai.com/v1')}" /></label>
            <div class="grid grid-2">
              <label class="field"><span>模型（必选，严格锁模执行）</span><input class="input mono" name="model" value="${esc(slot.model)}" placeholder="${esc(modelPlaceholder)}" /></label>
              <div class="field" data-key-field>
                <span>${preset.id === 'magpie' ? '访问密钥（可选）' : '访问密钥'} ${keyBadgeHtml}</span>
                <div class="input-group">
                  <input class="input mono" name="apiKey" type="password" value="${esc(slot.apiKey || '')}" placeholder="${esc(keyPlaceholder)}" />
                  <button type="button" class="btn${hasAnyKey ? ' warn' : ''}" data-eng="ai-clear-key" ${hasAnyKey ? '' : 'disabled'} title="清除当前槽位已保存的密钥" style="flex:none;height:38px">${icon('trash', 'sm')}清除已存密钥</button>
                </div>
                ${preset.id === 'magpie' ? '<span class="field-hint">本机免鉴权时留空；如之前存过旧密钥可点右侧一键清除。</span>' : ''}
              </div>
            </div>
            ${detectedModelsHtml}
            <div class="row"><button type="submit" class="btn primary">${icon('check', 'sm')}保存并切换至此模型</button><button type="button" class="btn ghost" data-eng="ai-test">${icon('zap', 'sm')}测试连通</button></div>
          </form>`;
        const form = $c('[data-ai-form]');
        const updateProbeNotice = (chosen) => {
          const noticeEl = form.querySelector('[data-ai-probe-notice]');
          if (!noticeEl || !models.length) return;
          const clean = String(chosen || '').trim();
          const inList = Boolean(clean && models.includes(clean));
          noticeEl.innerHTML = !clean
            ? `<span class="tiny" style="color:var(--warn);font-weight:600">${icon('alert', 'sm')} 已探测到 ${models.length} 个可用模型，请手动点选一个模型后再保存</span>`
            : inList
              ? `<span class="tiny" style="color:var(--ok);font-weight:600">${icon('okCircle', 'sm')} 已探测到 ${models.length} 个可用模型 · 当前选定「${esc(clean)}」</span>`
              : `<span class="tiny" style="color:var(--warn);font-weight:600">${icon('alert', 'sm')} 已探测到 ${models.length} 个模型，但「${esc(clean)}」不在列表中，请核对或重新点选</span>`;
        };
        const syncPickedModel = (chosen) => {
          const inp = form.querySelector('input[name="model"]');
          if (inp) inp.value = chosen;
          drafts[activeProvider].model = chosen;
          const picker = form.querySelector('[data-model-picker]');
          if (picker) picker.value = models.includes(chosen) ? chosen : '';
          form.querySelectorAll('[data-pick-model]').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.pickModel === chosen);
          });
          updateProbeNotice(chosen);
        };
        form.addEventListener('input', (e) => {
          snapshotCurrentForm();
          if (e.target.name === 'model') {
            const val = e.target.value;
            const picker = form.querySelector('[data-model-picker]');
            if (picker) picker.value = models.includes(val) ? val : '';
            form.querySelectorAll('[data-pick-model]').forEach((btn) => {
              btn.classList.toggle('active', btn.dataset.pickModel === val);
            });
            updateProbeNotice(val);
          } else if (e.target.name === 'apiKey') {
            const clearBtn = form.querySelector('[data-eng="ai-clear-key"]');
            const s = drafts[activeProvider];
            const canClear = Boolean((s && s.hasApiKey) || String(e.target.value || '').trim());
            if (clearBtn) {
              clearBtn.disabled = !canClear;
              clearBtn.classList.toggle('warn', canClear);
            }
          }
        });
        form.addEventListener('change', (e) => {
          if (e.target.name === 'provider') {
            snapshotCurrentForm();
            activeProvider = e.target.value;
            renderAi();
            return;
          }
          if (e.target.matches('[data-model-picker]')) {
            syncPickedModel(e.target.value || '');
            return;
          }
          snapshotCurrentForm();
        });
        form.addEventListener('click', (e) => {
          const chip = e.target.closest('[data-pick-model]');
          if (!chip) return;
          syncPickedModel(chip.dataset.pickModel || '');
        });
        form.addEventListener('submit', (e) => {
          e.preventDefault();
          snapshotCurrentForm();
          const curSlot = drafts[activeProvider];
          const cleanBaseUrl = (curSlot.baseUrl || '').trim();
          const cleanModel = (curSlot.model || '').trim();
          if (!cleanBaseUrl) {
            toast('请先填写接口地址', '当前通道的 OpenAI 兼容接口地址不能为空', 'warn');
            form.querySelector('input[name="baseUrl"]')?.focus();
            return;
          }
          if (!cleanModel) {
            toast('请先手动选定或输入具体模型', '为防止误跑非预期模型，必须明确选定一个具体模型后再保存', 'warn');
            form.querySelector('input[name="model"]')?.focus();
            return;
          }
          const profilesPatch = {};
          for (const p of AI_PRESETS) {
            const s = drafts[p.id];
            if (!s) continue;
            const slotPatch = {
              baseUrl: (s.baseUrl || '').trim(),
              model: (s.model || '').trim(),
            };
            if (s.clearApiKey === true && !(s.apiKey && s.apiKey.trim())) {
              slotPatch.clearApiKey = true;
            } else if (s.apiKey && s.apiKey.trim()) {
              slotPatch.apiKey = s.apiKey.trim();
            }
            profilesPatch[p.id] = slotPatch;
          }
          const body = {
            providerPreset: activeProvider,
            provider: activeProvider,
            baseUrl: cleanBaseUrl,
            model: cleanModel,
            profiles: profilesPatch,
          };
          if (curSlot.clearApiKey === true && !(curSlot.apiKey && curSlot.apiKey.trim())) {
            body.clearApiKey = true;
          } else if (curSlot.apiKey && curSlot.apiKey.trim()) {
            body.apiKey = curSlot.apiKey.trim();
          }
          busy(form.querySelector('[type=submit]'), async () => {
            try {
              agentCfg = await put('/agent/config', body) || body;
              if (agentCfg && agentCfg.config) agentCfg = agentCfg.config;
              state.agentConfig = agentCfg;
              for (const p of AI_PRESETS) {
                if (drafts[p.id]) {
                  drafts[p.id].apiKey = '';
                  drafts[p.id].clearApiKey = false;
                }
              }
              syncDraftsFromConfig(agentCfg, { resetClearFlags: true });
              toast('模型配置已保存', `${preset.name} · ${cleanModel}`, 'ok');
              renderAi();
              renderGrid();
              ctx.bus.emit('agent:config', agentCfg);
            } catch (err) { toastError(err, '保存失败'); }
          });
        });
      }

      async function renderSources() {
        try {
          const res = await get('/sources');
          sourcesList = asList(res, 'sources');
          $c('[data-sources]').innerHTML = sourceRows(sourcesList.slice(0, 6)) + (sourcesList.length > 6 ? `<div class="muted small" style="padding:10px 16px">另有 ${sourcesList.length - 6} 个源，点击「管理全部」查看</div>` : '');
          renderGrid();
        } catch (err) {
          $c('[data-sources]').innerHTML = `<div class="muted small" style="padding:14px 16px">${esc(err.message)}</div>`;
        }
      }

      function renderPrefs() {
        const cf = prefs.complianceFilter;
        const cfObj = typeof cf === 'object' && cf ? cf : {};
        const cfOn = cf === undefined ? true : typeof cf === 'object' ? cf.enabled !== false : Boolean(cf);
        const xianyuBlockOn =
          cfObj.blockXianyuCopyright !== undefined
            ? Boolean(cfObj.blockXianyuCopyright)
            : cfObj.xianyuCopyrightBlock !== false;
        const defaultMicroDramas = ['拦婚赴安', '顶级沦陷', '顶级差距'];
        const rawDramaList = Array.isArray(cfObj.microDramaBlacklist) && cfObj.microDramaBlacklist.length
          ? cfObj.microDramaBlacklist
          : defaultMicroDramas;
        const xlKwDir = String(prefs.xunleiKeywordDir || '');

        $c('[data-prefs]').innerHTML = `
          <div class="stack" style="gap:14px">
            ${switchEl({
              name: 'complianceFilter',
              title: '商用合规过滤总开关',
              desc: '默认开启：自动拦截涉黄 / 低俗 / 明确侵权盗版词条，并联动广电下架微短剧黑名单',
              checked: cfOn,
            })}
            ${switchEl({
              name: 'blockXianyuCopyright',
              title: '闲鱼渠道影视剧 / 盗版网课版权硬拦截',
              desc: '默认开启：在排版工坊生成闲鱼文案时自动硬拦影视短剧与微信/QQ导流敏感词，防止闲鱼扣分封店',
              checked: xianyuBlockOn,
            })}
            <label class="field">
              <span>广电下架微短剧热更新黑名单（逗号或换行分隔，保存即刻生效）</span>
              <textarea class="textarea mono" name="microDramaBlacklist" rows="3" placeholder="例如：拦婚赴安、顶级沦陷、顶级差距">${esc(rawDramaList.join('、'))}</textarea>
              <span class="tiny muted">命中黑名单的违规下架剧集将在搜盘入库与宣发阶段自动过滤拦截，保护网盘分享母号安全。</span>
            </label>
            <label class="field">
              <span>迅雷右豹全局默认「4 字专属关键词目录」（防 0 计费保护）</span>
              <input class="input mono" name="xunleiKeywordDir" maxlength="32" value="${esc(xlKwDir)}" placeholder="例如：禾杨智库（单账号未单独填写时自动使用此全局目录）" />
              <span class="tiny muted">迅雷右豹拉新要求分享文件必须存放在审核通过的 4 字专属关键词目录下；配置后所有迅雷出链自动归入该目录。</span>
            </label>
            <div class="row">
              <button type="button" class="btn primary sm" data-save-compliance>${icon('check', 'sm')}保存合规黑名单与右豹目录</button>
            </div>
          </div>`;

        const persistCompliance = async (toastTitle = '合规与拉新设置已保存') => {
          const box = $c('[data-prefs]');
          if (!box) return;
          const enabled = Boolean(box.querySelector('[name=complianceFilter]')?.checked);
          const blockXianyuCopyright = Boolean(box.querySelector('[name=blockXianyuCopyright]')?.checked);
          const rawText = String(box.querySelector('[name=microDramaBlacklist]')?.value || '');
          const microDramaBlacklist = [...new Set(rawText.split(/[\r\n,，、;；]+/).map((s) => s.trim().replace(/^[《【]+|[》】]+$/g, '')).filter(Boolean))];
          const xunleiKeywordDir = String(box.querySelector('[name=xunleiKeywordDir]')?.value || '').replace(/[\\/]/g, '').trim();
          const nextCf = {
            ...cfObj,
            enabled,
            blockXianyuCopyright,
            xianyuCopyrightBlock: blockXianyuCopyright,
            microDramaBlacklist: microDramaBlacklist.length ? microDramaBlacklist : defaultMicroDramas,
          };
          await put('/preferences', { complianceFilter: nextCf, xunleiKeywordDir });
          prefs.complianceFilter = nextCf;
          prefs.xunleiKeywordDir = xunleiKeywordDir;
          state.prefs = { ...state.prefs, complianceFilter: nextCf, xunleiKeywordDir };
          renderGrid();
          toast(toastTitle, xunleiKeywordDir ? `迅雷默认目录：/${xunleiKeywordDir}/ · 黑名单 ${nextCf.microDramaBlacklist.length} 项` : `黑名单 ${nextCf.microDramaBlacklist.length} 项生效中`, 'ok');
        };

        $c('[data-prefs] [name=complianceFilter]')?.addEventListener('change', async (e) => {
          try { await persistCompliance(e.target.checked ? '合规过滤已开启' : '合规过滤已关闭'); }
          catch (err) { e.target.checked = !e.target.checked; toastError(err); }
        });
        $c('[data-prefs] [name=blockXianyuCopyright]')?.addEventListener('change', async (e) => {
          try { await persistCompliance(e.target.checked ? '闲鱼版权硬拦截已开启' : '闲鱼版权硬拦截已关闭'); }
          catch (err) { e.target.checked = !e.target.checked; toastError(err); }
        });
        $c('[data-prefs] [data-save-compliance]')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
          try { await persistCompliance(); }
          catch (err) { toastError(err, '保存合规设置失败'); }
        }));
      }

      const onClick = (e) => {
        const b = e.target.closest('[data-eng], [data-act]');
        if (!b) return;
        const act = b.dataset.eng || b.dataset.act;
        if (act === 'bridge-pick-dir') {
          openFsPicker({
            mode: 'dirs',
            multiple: false,
            initialPath: bridgeDraft.bridgeTempDir || bridgeDraft.resolvedTempDir || '',
            title: '选择跨盘高速暂存缓存目录',
            onConfirm: (list) => {
              if (!list || !list.length) return;
              bridgeDraft.bridgeTempDir = String(list[0] || '').trim();
              renderBridgePolicy();
              toast('已填入缓存目录', '点击「保存跨盘缓存策略」即可生效并刷新该盘余量', 'info', 2600);
            },
          });
        } else if (act === 'bridge-clear-dir') {
          bridgeDraft.bridgeTempDir = '';
          renderBridgePolicy();
        } else if (act === 'bridge-reset') {
          bridgeDraft = { ...bridgeDraft, bridgeCacheMode: 'smart', bridgeDiskThresholdGb: 50, bridgeTempDir: '' };
          renderBridgePolicy();
          toast('已恢复推荐草稿（智能双模 · 50 GB）', '点击「保存跨盘缓存策略」立即生效', 'info', 2400);
        } else if (act === 'sources') {
          openSourcesModal({ onChange: renderSources });
        } else if (act === 'src-edit') {
          openSourcesModal({ editId: b.dataset.id, onChange: renderSources });
        } else if (act === 'src-test') {
          busy(b, async () => {
            try {
              const r = await post(`/sources/${encodeURIComponent(b.dataset.id)}/test`, {}, { allowFail: true });
              if (r && r.ok === false) toast('连通失败', r.error || r.message || '', 'error');
              else toast('连通正常', `样本 ${r?.sampleCount ?? 0} 条 · ${r?.latencyMs ?? '—'} ms`, 'ok');
            } catch (err) { toastError(err, '连通测试失败'); }
            renderSources();
          });
        } else if (act === 'src-del') {
          confirmDialog({ title: '删除搜索源', message: '删除后将不再从该源检索，确定删除吗？', okText: '删除', danger: true }).then(async (ok) => {
            if (!ok) return;
            try { await del(`/sources/${encodeURIComponent(b.dataset.id)}`); toast('已删除搜索源', '', 'ok'); renderSources(); ctx.bus.emit('data:refresh'); } catch (err) { toastError(err); }
          });
        } else if (act === 'ai-clear-key') {
          snapshotCurrentForm();
          const targetPreset = activeProvider;
          const curSlot = drafts[targetPreset];
          if (!curSlot) return;
          const hadServerKey = Boolean(curSlot.hasApiKey);
          curSlot.apiKey = '';
          curSlot.hasApiKey = false;
          curSlot.apiKeyMasked = '';
          curSlot.clearApiKey = true;
          if (hadServerKey) {
            const activeSrvProv = pick(agentCfg, 'providerPreset', 'provider', 'preset') || 'magpie';
            busy(b, async () => {
              try {
                const patchPayload = {
                  providerPreset: activeSrvProv,
                  profiles: { [targetPreset]: { clearApiKey: true } },
                };
                if (targetPreset === activeSrvProv) patchPayload.clearApiKey = true;
                const res = await put('/agent/config', patchPayload);
                const nextCfg = (res && res.config) || res;
                if (nextCfg && typeof nextCfg === 'object') {
                  agentCfg = nextCfg;
                  state.agentConfig = agentCfg;
                }
                curSlot.clearApiKey = false;
                toast('已清除已存密钥', `${(AI_PRESETS.find((p) => p.id === targetPreset) || {}).name || targetPreset} 密钥已同步清零`, 'ok');
                renderAi();
                renderGrid();
                ctx.bus.emit('agent:config', agentCfg);
              } catch (err) {
                toastError(err, '清除密钥失败');
              }
            });
          } else {
            renderAi();
            toast('已清空密钥输入框', '', 'info', 1800);
          }
        } else if (act === 'ai-test') {
          busy(b, async () => {
            try {
              snapshotCurrentForm();
              const testedPreset = activeProvider;
              const curSlot = drafts[testedPreset] || { baseUrl: '', model: '', apiKey: '' };
              const testPayload = {
                providerPreset: testedPreset,
                provider: testedPreset,
                baseUrl: (curSlot.baseUrl || '').trim(),
                model: (curSlot.model || '').trim(),
              };
              if (curSlot.clearApiKey === true && !(curSlot.apiKey && curSlot.apiKey.trim())) {
                testPayload.clearApiKey = true;
              } else if (curSlot.apiKey && curSlot.apiKey.trim()) {
                testPayload.apiKey = curSlot.apiKey.trim();
              }

              // 优先调用支持按槽独立探测的 POST /api/agent/test（不覆盖其他激活槽）；旧版自动降级到 GET /api/agent/probe
              let r = null;
              try {
                r = await post('/agent/test', testPayload, { timeout: 20000, allowFail: true });
              } catch (err) {
                if (err && (err.status === 404 || err.status === 405)) {
                  const saved = await put('/agent/config', testPayload);
                  agentCfg = (saved && saved.config) || saved || agentCfg;
                  drafts[testedPreset].apiKey = '';
                  syncDraftsFromConfig(agentCfg, { preserveActive: true, resetClearFlags: false });
                  r = await get('/agent/probe', undefined, { timeout: 20000, allowFail: true });
                } else {
                  throw err;
                }
              }

              const okv = Boolean(r && r.ok !== false);
              const foundModels = normModelList(asList(r, 'models', 'availableModels'));
              if (r && r.config && typeof r.config === 'object') {
                agentCfg = r.config;
                syncDraftsFromConfig(agentCfg, { preserveActive: true, resetClearFlags: false });
              }
              // 严格仅更新当前测试槽位的 connected 与 availableModels，绝不污染其他两个预设槽，也绝不把 models[0] 回填成已选模型！
              drafts[testedPreset].connected = okv;
              if (foundModels.length) {
                drafts[testedPreset].availableModels = foundModels;
              } else if (!okv) {
                drafts[testedPreset].availableModels = drafts[testedPreset].availableModels || [];
              }
              if (agentCfg && typeof agentCfg === 'object') {
                const nextProfiles = { ...(agentCfg.profiles || {}) };
                nextProfiles[testedPreset] = {
                  ...(nextProfiles[testedPreset] || {}),
                  connected: okv,
                  availableModels: drafts[testedPreset].availableModels,
                };
                agentCfg = { ...agentCfg, profiles: nextProfiles };
              }
              state.agentConfig = agentCfg;
              const curModel = String(drafts[testedPreset].model || '').trim();
              if (okv && foundModels.length && !curModel) {
                toast('网关已连通，请手动点选一个模型', `已探测到 ${foundModels.length} 个可用模型，请在下方列表点击选用并保存`, 'ok', 4200);
              } else if (okv && curModel && foundModels.length && !foundModels.includes(curModel)) {
                toast('网关已连通，但当前模型不在列表中', `「${curModel}」未出现在返回的 ${foundModels.length} 个模型中，请核对或重新点选`, 'warn', 4500);
              } else {
                const detailText = pick(r, 'message', 'error') || (foundModels.length ? `已探测到 ${foundModels.length} 个可用模型` : (pick(r, 'selectedModel', 'model', 'activeModel', 'resolvedModel') || ''));
                toast(okv ? '模型连通正常' : '模型未连通', detailText, okv ? 'ok' : 'warn', 3600);
              }
              renderAi();
              renderGrid();
              ctx.bus.emit('agent:config', agentCfg);
            } catch (err) { toastError(err, '连通测试失败'); }
          });
        } else if (act === 'demo-seed') {
          busy(b, async () => {
            try {
              const r = await post('/demo/seed', {});
              toast('演示数据已加载', pick(r, 'message') || '资料库与号池已注入带「演示」标签的样例', 'ok');
              ctx.refreshPool && ctx.refreshPool();
              ctx.bus.emit('data:refresh');
              loadSummaries();
            } catch (err) { toastError(err, '加载演示数据失败'); }
          });
        } else if (act === 'demo-clear') {
          confirmDialog({ title: '清空演示数据', message: '仅删除带演示标签的样例，不会影响真实资料与账号。', okText: '清空', danger: true }).then((ok) => {
            if (!ok) return;
            busy(b, async () => {
              try {
                await post('/demo/clear', {});
                toast('演示数据已清空', '', 'ok');
                ctx.refreshPool && ctx.refreshPool();
                ctx.bus.emit('data:refresh');
                loadSummaries();
              } catch (err) { toastError(err); }
            });
          });
        }
      };

      const onChange = async (e) => {
        const t = e.target;
        if (t.matches('[data-act="src-toggle"]')) {
          try {
            await patch(`/sources/${encodeURIComponent(t.dataset.id)}`, { enabled: t.checked });
            toast(t.checked ? '搜索源已启用' : '搜索源已停用', '', 'ok', 1600);
            ctx.bus.emit('data:refresh');
            renderSources();
          } catch (err) { t.checked = !t.checked; toastError(err); }
        }
      };

      container.addEventListener('click', onClick);
      container.addEventListener('change', onChange);

      renderBridgePolicy();
      renderAi();
      renderPrefs();
      renderSources();
      bridgeSettingsApi.get().then((r) => {
        bridgeCfg = normalizeBridgeSettings(r);
        bridgeDraft = { ...bridgeCfg };
        state.bridgeSettings = bridgeCfg;
        renderBridgePolicy();
        renderGrid();
      }).catch(() => {});
      get('/agent/config').then((r) => {
        agentCfg = (r && r.config) || r;
        state.agentConfig = agentCfg;
        syncDraftsFromConfig(agentCfg);
        renderAi();
        renderGrid();
      }).catch(() => {});
      get('/preferences').then((p) => { prefs = (p && (p.preferences || p)) || {}; state.prefs = prefs; renderPrefs(); renderGrid(); }).catch(() => {});

      return () => {
        container.removeEventListener('click', onClick);
        container.removeEventListener('change', onChange);
      };
    }

    /* =================================================================
       板块 2 · 四形态部署（独立抽屉内完整渲染）
       ================================================================= */
    function mountDeployModule(container) {
      const renderDeploy = () => {
        const list = (profiles && profiles.length ? profiles : DEFAULT_PROFILES).map((p) => ({
          id: String(pick(p, 'id', 'mode', 'key') || ''),
          name: pick(p, 'name', 'title', 'label') || p.id,
          desc: pick(p, 'description', 'desc', 'summary') || '',
          command: pick(p, 'command', 'startCommand', 'cmd') || (Array.isArray(p.commands) ? p.commands.join('\n') : ''),
          url: pick(p, 'url', 'accessUrl', 'endpoint') || '',
          active: Boolean(pick(p, 'active', 'current', 'isCurrent')),
          status: pick(p, 'status', 'connectivity', 'connected'),
          notes: asList(p, 'notes', 'features', 'highlights'),
          badge: pick(p, 'badge') || '',
          authRequired: Boolean(p.authRequired),
          isolationAllowed: p.isolationAllowed !== false,
        }));
        const curMode = pick(state.health, 'deployMode', 'runMode', 'mode') || prefs.deployMode;
        if (!mem.deploy) mem.deploy = (list.find((p) => p.active || p.id === curMode) || list[0]).id;
        const sel = list.find((p) => p.id === mem.deploy) || list[0];
        const statusTxt = (p) => {
          if (p.active || p.id === curMode) return badge('当前运行', 'ok live');
          if (p.status === true || p.status === 'online' || p.status === 'connected') return badge('已连通', 'ok');
          if (p.status === false || p.status === 'offline') return badge('未连通', 'muted');
          return badge('可部署', 'muted');
        };
        container.innerHTML = `
          <div class="stack" id="deploy-profiles-section" style="gap:16px">
            <div class="grid grid-2 deploy-drawer-grid">${list.map((p) => `
              <button type="button" class="res-card deploy-card ${p.id === sel.id ? 'selected' : ''}" data-dep-id="${esc(p.id)}" aria-pressed="${p.id === sel.id}" style="text-align:left">
                <div class="row between"><span class="file-ico">${icon(DEPLOY_ICON[p.id] || 'server')}</span>${statusTxt(p)}</div>
                <div class="rc-title">${esc(p.name)}</div>
                ${p.badge ? `<div><span class="badge plain accent">${esc(p.badge)}</span></div>` : ''}
                <div class="muted small">${esc(p.desc)}</div>
              </button>`).join('')}
            </div>
            <div class="panel">
              <div class="panel-head"><h3>${icon('terminal')}${esc(sel.name)} · 启动命令</h3><div class="panel-actions"><button type="button" class="btn xs" data-dep-copy>${icon('copy', 'sm')}复制命令</button></div></div>
              <div class="panel-body stack">
                <pre class="code" data-dep-cmd>${esc(sel.command || '（该形态暂无启动命令）')}</pre>
                ${sel.url ? `<div class="small">${icon('link', 'sm')} 访问地址：<span class="mono">${esc(sel.url)}</span></div>` : ''}
                ${sel.notes.length ? `<ul class="small dim" style="margin:0;padding-left:18px">${sel.notes.map((n) => `<li>${esc(typeof n === 'string' ? n : pick(n, 'text', 'title') || '')}</li>`).join('')}</ul>` : ''}
                ${sel.authRequired || !sel.isolationAllowed || /server/.test(sel.id) ? `<div class="notice warn">${icon('lock')}<div>服务器与 NAS 形态强制启用访问令牌，并<b>自动关闭本机私密隔离舱</b>，私密资料只在本机 127.0.0.1 下可见。</div></div>` : ''}
              </div>
            </div>
          </div>`;
      };

      const onClick = async (e) => {
        const card = e.target.closest('[data-dep-id]');
        if (card) { mem.deploy = card.dataset.depId; renderDeploy(); return; }
        if (e.target.closest('[data-dep-copy]')) {
          const cmd = container.querySelector('[data-dep-cmd]')?.textContent || '';
          const ok = await copyText(cmd);
          toast(ok ? '命令已复制' : '复制失败', '', ok ? 'ok' : 'warn', 1800);
        }
      };
      container.addEventListener('click', onClick);
      renderDeploy();
      get('/deploy/profiles').then((r) => { profiles = asList(r, 'profiles'); renderDeploy(); renderGrid(); }).catch(() => {});
      return () => container.removeEventListener('click', onClick);
    }

    /* =================================================================
       独立右侧滑出抽屉（挂载于 document.body，独立隔离与零闪烁切换）
       ================================================================= */
    function cleanupDrawerContent() {
      if (typeof activeDrawerCleanup === 'function') {
        try { activeDrawerCleanup(); } catch { /* 忽略 */ }
      }
      activeDrawerCleanup = null;
    }

    function closeDrawer({ silent = false } = {}) {
      if (!drawerHost) return;
      cleanupDrawerContent();
      activeDrawerId = '';
      document.removeEventListener('keydown', onDrawerKey, true);
      const host = drawerHost;
      drawerHost = null;
      host.classList.remove('open');
      setTimeout(() => host.remove(), 220);
      if (!silent && !unmounted) {
        renderGrid();
        loadSummaries();
      }
    }

    const onDrawerKey = (e) => {
      if (e.key !== 'Escape') return;
      // 抽屉内打开了模态弹窗（如添加目标、浏览本机文件等）时，优先让弹窗自己处理 Escape
      if (document.querySelector('#modalHost .modal-backdrop')) return;
      e.stopPropagation();
      closeDrawer();
    };

    function mountDrawerModule(modId) {
      if (!drawerHost) return;
      const mod = SETTING_MODULES.find((m) => m.id === modId) || SETTING_MODULES[0];
      activeDrawerId = mod.id;
      cleanupDrawerContent();

      const headIconEl = drawerHost.querySelector('[data-dr-icon]');
      const headCodeEl = drawerHost.querySelector('[data-dr-code]');
      const headTitleEl = drawerHost.querySelector('[data-dr-title]');
      const headSubEl = drawerHost.querySelector('[data-dr-sub]');
      const bodyEl = drawerHost.querySelector('[data-dr-body]');

      if (headIconEl) headIconEl.innerHTML = icon(mod.icon);
      if (headCodeEl) headCodeEl.textContent = codeLabelForSkin(mod.no);
      if (headTitleEl) headTitleEl.textContent = mod.title;
      if (headSubEl) headSubEl.textContent = mod.sub;
      drawerHost.querySelectorAll('[data-dr-switch]').forEach((b) => {
        b.setAttribute('aria-pressed', String(b.dataset.drSwitch === mod.id));
      });

      // 每次切换彻底重建全新隔离容器，杜绝旧事件残留
      bodyEl.innerHTML = '';
      bodyEl.scrollTop = 0;
      const stage = document.createElement('div');
      stage.className = 'settings-drawer-stage';
      stage.dataset.module = mod.id;
      bodyEl.appendChild(stage);

      if (mod.id === 'engine') {
        activeDrawerCleanup = mountEngineModule(stage);
      } else if (mod.id === 'deploy') {
        activeDrawerCleanup = mountDeployModule(stage);
      } else if (mod.id === 'push') {
        mountPushTargetsSection(stage, ctx);
      } else if (mod.id === 'brandkit') {
        mountBrandKitSection(stage, ctx);
      } else if (mod.id === 'notify') {
        mountNotifySection(stage);
      } else if (mod.id === 'backup') {
        mountBackupSection(stage, ctx);
      }

      renderGrid();
    }

    function openDrawer(modId, opts = {}) {
      const targetMod = SETTING_MODULES.find((m) => m.id === modId) || SETTING_MODULES[0];
      const focusTargetSection = () => {
        const sid = opts && opts.sectionId ? String(opts.sectionId) : '';
        if (!sid || !drawerHost) return;
        requestAnimationFrame(() => {
          const target = drawerHost && drawerHost.querySelector(`#${CSS.escape(sid)}`);
          if (!target) return;
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          clearTimeout(target._flashTimer);
          target.classList.remove('focus-flash');
          void target.offsetWidth;
          target.classList.add('focus-flash');
          target._flashTimer = setTimeout(() => target.classList.remove('focus-flash'), 2150);
        });
      };
      if (drawerHost) {
        mountDrawerModule(targetMod.id);
        focusTargetSection();
        return;
      }
      // 清除可能尚未结束退场动画的旧抽屉节点，确保 DOM 中永远只有单一活动抽屉
      document.querySelectorAll('.settings-drawer-backdrop').forEach((n) => n.remove());
      const wrap = document.createElement('div');
      wrap.className = 'settings-drawer-backdrop';
      wrap.innerHTML = `
        <aside class="settings-drawer" role="dialog" aria-modal="true" aria-label="系统设置抽屉">
          <header class="settings-drawer-head">
            <div class="sd-head-main">
              <span class="sd-head-ico" data-dr-icon></span>
              <div style="min-width:0;flex:1">
                <div class="row" style="gap:8px;flex-wrap:wrap">
                  <span class="sd-head-code mono" data-dr-code></span>
                  <h2 class="sd-head-title" data-dr-title></h2>
                </div>
                <div class="sd-head-sub small muted ellipsis" data-dr-sub></div>
              </div>
              <button type="button" class="icon-btn sm bare" data-dr-close aria-label="关闭设置抽屉" title="关闭（Esc）">${icon('close')}</button>
            </div>
            <nav class="settings-drawer-nav" role="tablist" aria-label="快速切换设置板块">
              ${SETTING_MODULES.map((m) => `
                <button type="button" class="sd-nav-pill" role="tab" data-dr-switch="${esc(m.id)}" aria-pressed="false" title="${esc(m.title)}">
                  ${icon(m.icon, 'sm')}<span>${esc(m.short)}</span>
                </button>`).join('')}
            </nav>
          </header>
          <div class="settings-drawer-body" data-dr-body></div>
        </aside>`;

      drawerHost = wrap;
      document.body.appendChild(wrap);
      document.addEventListener('keydown', onDrawerKey, true);

      wrap.addEventListener('mousedown', (e) => {
        if (e.target === wrap) closeDrawer();
      });
      wrap.addEventListener('click', (e) => {
        if (e.target.closest('[data-dr-close]')) { closeDrawer(); return; }
        const sw = e.target.closest('[data-dr-switch]');
        if (sw) {
          const nextId = sw.dataset.drSwitch;
          if (nextId && nextId !== activeDrawerId) {
            loadSummaries();
            mountDrawerModule(nextId);
          }
        }
      });

      mountDrawerModule(targetMod.id);
      if (!drawerOpenAnim) {
        drawerOpenAnim = true;
        requestAnimationFrame(() => {
          wrap.classList.add('open');
          drawerOpenAnim = false;
          focusTargetSection();
        });
      }
    }

    /* =================================================================
       并发拉取 6 张总览卡实时摘要
       ================================================================= */
    async function loadSummaries() {
      await Promise.allSettled([
        bridgeSettingsApi.get().then((r) => { bridgeCfg = normalizeBridgeSettings(r); state.bridgeSettings = bridgeCfg; }),
        get('/agent/config').then((r) => { agentCfg = (r && r.config) || r; state.agentConfig = agentCfg; }),
        get('/sources').then((r) => { sourcesList = asList(r, 'sources'); }),
        get('/preferences').then((p) => { prefs = (p && (p.preferences || p)) || {}; state.prefs = prefs; }),
        get('/deploy/profiles').then((r) => { profiles = asList(r, 'profiles'); }),
        fetchPushTargets().then((list) => { pushTargetsList = list; }),
        fetchBrandKit(),
        get('/notify/config').then((r) => { notifyCfg = (r && (r.config || r)) || {}; }),
        get('/library', { limit: 1 }).then((r) => { libraryTotal = Number(pick(r, 'total', 'count') ?? asList(r, 'items', 'library').length ?? 0); }),
      ]);
      renderGrid();
    }

    /* =================================================================
       交互事件与生命周期
       ================================================================= */
    const off = delegate(el, {
      'go-pool': () => ctx.navigate('pool'),
      'refresh-all': (b) => busy(b, async () => {
        await loadSummaries();
        toast('全部设置状态已刷新', '', 'ok', 1600);
      }),
    });

    gridEl.addEventListener('click', (e) => {
      const card = e.target.closest('[data-open-drawer]');
      if (card) openDrawer(card.dataset.openDrawer);
    });
    gridEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('[data-open-drawer]');
      if (card) { e.preventDefault(); openDrawer(card.dataset.openDrawer); }
    });

    const offAppearance = ctx.bus.on('appearance', () => {
      renderGrid();
      if (drawerHost && activeDrawerId) {
        const mod = SETTING_MODULES.find((m) => m.id === activeDrawerId);
        const codeEl = drawerHost.querySelector('[data-dr-code]');
        if (mod && codeEl) codeEl.textContent = codeLabelForSkin(mod.no);
      }
    });
    const offBk = ctx.bus.on('brandkit', renderGrid);
    const offPt = ctx.bus.on('pushTargets', (list) => { pushTargetsList = list; renderGrid(); });
    const offAgent = ctx.bus.on('agent:config', (cfg) => { agentCfg = cfg; renderGrid(); });
    const offBridge = ctx.bus.on('bridge:settings', (cfg) => { bridgeCfg = normalizeBridgeSettings(cfg); renderGrid(); });

    renderGrid();
    loadSummaries();

    return {
      openDrawer,
      closeDrawer,
      refresh() { loadSummaries(); },
      unmount() {
        unmounted = true;
        closeDrawer({ silent: true });
        off();
        offAppearance();
        offBk();
        offPt();
        offAgent();
        offBridge();
      },
    };
  },
};
