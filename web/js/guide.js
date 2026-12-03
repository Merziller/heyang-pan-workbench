/**
 * 禾杨云盘工坊 · 新手上手互动指南模态
 * 6 张全流程引导卡片，每张直达对应功能区；100% 沿用三套世界观皮肤 CSS 变量与线性 SVG 图标。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { icon } from './icons.js';
import { esc, openModal, toast } from './ui.js';
import { openSourcesModal } from './sources.js';

const GUIDE_CARDS = [
  {
    no: '01',
    icon: 'globe',
    tag: '第一步 · 接入源',
    title: '配置聚合搜索源',
    desc: '工坊不内置任何第三方搜盘站。接入你自建或已授权的 Pan-Relay、PanSou、自定义 REST 或本地清单，即可多源并发扫频并自动执行商用合规过滤与免登录测活。',
    btn: '立刻前往配置',
    action: 'sources',
  },
  {
    no: '02',
    icon: 'qrCode',
    tag: '第二步 · 连号池',
    title: '扫码添加多网盘号池',
    desc: '支持夸克、百度、UC、迅雷、阿里、移动 6 大主力盘与 Google Drive 大空间冷备。本机使用「扫码一键登录」自动弹出官方页扫码取凭据，免手动找 Cookie。',
    btn: '立刻前往号池',
    action: 'pool-accounts',
  },
  {
    no: '03',
    icon: 'route',
    tag: '第三步 · 双通道',
    title: '云端直转存 vs 上传校验删源',
    desc: '通道 1（云端直转存）同盘转存换链，全程零占本地硬盘；通道 2（本地加工上传）支持去广告、FFmpeg 合并，并可开启四道防误删闸门实现边传边删循环腾空间。',
    btn: '立刻前往上传加工',
    action: 'ingest',
  },
  {
    no: '04',
    icon: 'library',
    tag: '第四步 · 管资料',
    title: '多盘资料库与文案分发',
    desc: '集中沉淀全部已换链资料，支持卡片 / 表格双视图、批量导入旧资料清单、一键巡检死链与智能补链、多平台推广文案生成，以及可选 OPC 合规包交接。',
    btn: '立刻前往资料库',
    action: 'library',
  },
  {
    no: '05',
    icon: 'agent',
    tag: '第五步 · AI 领航',
    title: 'AI 领航驾驶舱一句话干活',
    desc: '右侧驾驶舱直连工坊 14+ 真实工具，默认本机零成本 Magpie :3425，也可一键切换禾杨网关或自带密钥。快捷指令条支持鼠标滚轮与箭头横滑，每步工具调用全程透明。',
    btn: '立刻打开驾驶舱',
    action: 'agent',
  },
  {
    no: '06',
    icon: 'container',
    tag: '第六步 · 多宿主',
    title: 'DSH / Antigravity / 智能体接入',
    desc: '支持本机、空闲笔记本、服务器 Docker、NAS 四形态部署；原生兼容 DSH 左侧栏嵌入、Antigravity MCP Apps 面板与标准 MCP 协议，外加本机四重私密隔离舱。',
    btn: '立刻前往部署接入',
    action: 'deploy',
  },
];

/** 打开《新手使用指南》互动模态 */
export function openGuideModal(ctx) {
  openModal({
    title: '新手使用指南 · 6 步玩转禾杨云盘工坊',
    icon: 'help',
    wide: true,
    body: `
      <div class="guide-intro">
        <div class="guide-intro-icon">${icon('rocket')}</div>
        <div style="min-width:0">
          <div class="guide-intro-title">三套世界观皮肤 × 明暗双境 · 零门槛多网盘进货、加工与分发工作台</div>
          <div class="muted small">点击任意卡片右下角「立刻前往」即可直达对应板块；顶部可随时切换 <b>轨道云港 / 天工物流枢 / 琉璃星图</b> 皮肤与明暗主题。</div>
        </div>
      </div>
      <div class="guide-grid mt">
        ${GUIDE_CARDS.map((c) => `
          <article class="guide-card" data-guide-card="${esc(c.action)}">
            <div class="guide-card-top">
              <span class="guide-no mono">${esc(c.no)}</span>
              <span class="file-ico">${icon(c.icon)}</span>
              <div style="min-width:0;flex:1">
                <div class="guide-tag">${esc(c.tag)}</div>
                <h4 class="guide-card-title">${esc(c.title)}</h4>
              </div>
            </div>
            <p class="guide-card-desc">${esc(c.desc)}</p>
            <div class="guide-card-foot">
              <button type="button" class="btn sm secondary" data-guide-go="${esc(c.action)}">
                <span>${esc(c.btn)}</span>${icon('arrowRight', 'sm')}
              </button>
            </div>
          </article>
        `).join('')}
      </div>
      <div class="guide-shortcuts mt">
        <span class="muted small">${icon('terminal', 'sm')} 常用快捷键：</span>
        <span class="guide-shortcut"><kbd class="kbd">Alt+1~4</kbd> 切换工作舱</span>
        <span class="guide-shortcut"><kbd class="kbd">/</kbd> 聚焦搜盘框</span>
        <span class="guide-shortcut"><kbd class="kbd">Esc</kbd> 退出全屏 / 关闭弹窗</span>
      </div>`,
    foot: `
      <button type="button" class="btn ghost" data-guide-go="ai-config">${icon('sliders', 'sm')}查看 AI 模型配置</button>
      <button type="button" class="btn primary" data-close>${icon('check', 'sm')}开始使用</button>`,
    onMount: (m, close) => {
      m.classList.add('guide-modal');
      m.addEventListener('click', (e) => {
        const b = e.target.closest('[data-guide-go]');
        if (!b) return;
        const act = b.dataset.guideGo;
        close();
        if (act === 'sources') {
          ctx.navigate('discover', { exitCockpitFull: true, closeMobileCockpit: true });
          setTimeout(() => openSourcesModal({ onChange: () => ctx.bus.emit('data:refresh') }), 120);
        } else if (act === 'pool-accounts') {
          ctx.navigate('pool', {
            section: 'pool-accounts-section',
            toastTitle: '已定位到多账号池',
            toastMsg: '点击右上角「添加账号」即可体验本机扫码一键登录',
            exitCockpitFull: true,
            closeMobileCockpit: true,
          });
        } else if (act === 'ingest') {
          ctx.navigate('ingest', { exitCockpitFull: true, closeMobileCockpit: true });
          toast('已进入本地加工上传舱', '可扫描目录、去广告合并或开启边传边删循环腾空间', 'ok', 2400);
        } else if (act === 'library') {
          ctx.navigate('library', { exitCockpitFull: true, closeMobileCockpit: true });
          toast('已进入多盘资料库', '可批量测活、智能补链或一键生成推广文案', 'ok', 2400);
        } else if (act === 'agent') {
          ctx.openAgent();
          toast('AI 领航驾驶舱已就绪', '点击顶部快捷芯片或直接输入自然语言指令', 'ok', 2400);
        } else if (act === 'deploy') {
          ctx.navigate('pool', {
            section: 'deploy-profiles-section',
            toastTitle: '已定位到四形态部署与多宿主接入',
            exitCockpitFull: true,
            closeMobileCockpit: true,
          });
        } else if (act === 'ai-config') {
          ctx.navigate('pool', {
            section: 'ai-model-config-section',
            toastTitle: '已定位到 AI 模型配置',
            exitCockpitFull: true,
            closeMobileCockpit: true,
          });
        }
      });
    },
  });
}
