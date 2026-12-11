/**
 * 禾杨云盘工坊 · 网盘拉新变现（右豹官方推广入口）
 * 透明合规的第三方官方网盘拉新渠道引导弹窗：纯本地静态二维码资产（零外链依赖），三套皮肤 × 明暗 6 形态适配。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { post, put, patch } from './api.js';
import { icon } from './icons.js';
import { esc, openModal, toast, toastError, busy, copyText, badge } from './ui.js';

export const YOUBAO_INFO = Object.freeze({
  inviteCode: '83814994',
  registerUrl: 'https://nb666.dubleopardapplet.com/api/?t=2&d=P5xWrG6g7HX1ddYCyoSxr2rH5sawZn_YWX7OexiISjJ_sjJVg9TV1g6f-QQQr46y',
  copyText: '邀请你加入右豹，我的邀请码：83814994，点击链接注册：https://nb666.dubleopardapplet.com/api/?t=2&d=P5xWrG6g7HX1ddYCyoSxr2rH5sawZn_YWX7OexiISjJ_sjJVg9TV1g6f-QQQr46y',
  qrSrc: './assets/youbao-invite-qr.png',
});

const STEPS = [
  {
    no: '01',
    icon: 'award',
    title: '免费注册右豹 · 开通多网盘拉新授权',
    desc: `扫描左侧二维码或点击底部「打开右豹注册页」（邀请码 ${YOUBAO_INFO.inviteCode}），免费开通夸克、百度、UC、迅雷、阿里、移动等官方网盘拉新推广资质。`,
  },
  {
    no: '02',
    icon: 'qrCode',
    title: '回到工坊 Tab 4 · 扫码一键接入已授权账号',
    desc: '在「号池节点」使用本机双保险扫码一键登录，将已获推广授权的网盘账号接入工坊多账号池，AES-256-GCM 本地加密并自动轮询防满盘熔断。',
    navTab: 'pool',
    navSection: 'pool-accounts-section',
    navLabel: '前往号池接入',
  },
  {
    no: '03',
    icon: 'route',
    title: '双轨跨盘换链 + 9 大平台出链赚取分成',
    desc: '在 Tab 1 搜盘云端秒转 / 跨盘流式桥接至推广号池，再通过 Tab 3「9 大平台高定排版模板工坊」或合规群机器人出链分享，稳定获取网盘拉新分成收益。',
    navTab: 'library',
    navLabel: '前往资料库宣发',
  },
];

/** 打开「网盘拉新变现 · 开通右豹官方推广资质」高定弹窗 */
export function openMonetizeModal(ctx = null) {
  openModal({
    title: '网盘拉新变现 · 开通右豹官方推广资质',
    icon: 'coins',
    wide: true,
    body: `
      <div class="monetize-grid">
        <div class="monetize-qr-col">
          <div class="monetize-qr-card">
            <div class="qr-frame monetize-qr-frame" data-mz="zoom-qr" role="button" tabindex="0" title="点击放大查看高清邀请二维码">
              <span class="qr-corner qr-tl" aria-hidden="true"></span>
              <span class="qr-corner qr-tr" aria-hidden="true"></span>
              <span class="qr-corner qr-bl" aria-hidden="true"></span>
              <span class="qr-corner qr-br" aria-hidden="true"></span>
              <div class="monetize-qr-quiet">
                <img class="monetize-qr-img" src="${esc(YOUBAO_INFO.qrSrc)}" alt="右豹官方邀请注册二维码" decoding="async" />
              </div>
            </div>
            <div class="monetize-code-box mt-s">
              <span class="tiny muted">专属邀请码</span>
              <strong class="monetize-code mono" data-mz-code>${esc(YOUBAO_INFO.inviteCode)}</strong>
              <button type="button" class="icon-btn sm bare" data-mz="copy-code" title="复制邀请码 ${esc(YOUBAO_INFO.inviteCode)}" aria-label="复制邀请码">${icon('copy', 'sm')}</button>
            </div>
            <div class="row mt-s" style="justify-content:center;gap:6px">
              ${badge('官方免费开通', 'ok plain')}
              ${badge('6 大主力网盘拉新', 'accent plain')}
            </div>
            <div class="tiny muted mt-s" style="text-align:center">支持手机微信 / 浏览器直接扫码注册，点击二维码可放大查看。</div>
          </div>
        </div>

        <div class="monetize-info-col stack">
          <div class="monetize-hero">
            <div class="monetize-hero-title">${icon('rocket', 'sm')}<span>3 步跑通多网盘合规分享与拉新变现闭环</span></div>
            <div class="small muted mt-s">禾杨云盘工坊负责高效搜源、智能双轨跨盘换链与 9 大平台宣发排版；开通官方推广渠道资质后，您分享出去的每一条自有合规网盘链都能计入拉新与转存收益。</div>
          </div>

          <div class="monetize-steps">
            ${STEPS.map((st) => `
              <div class="monetize-step">
                <span class="monetize-step-no mono">${esc(st.no)}</span>
                <div class="monetize-step-body">
                  <div class="monetize-step-head">
                    <span class="monetize-step-title">${icon(st.icon, 'sm')}${esc(st.title)}</span>
                    ${ctx && st.navTab ? `<button type="button" class="btn xs ghost" data-mz-nav="${esc(st.navTab)}" data-mz-sec="${esc(st.navSection || '')}">${esc(st.navLabel)}${icon('arrowRight', 'sm')}</button>` : ''}
                  </div>
                  <p class="monetize-step-desc">${esc(st.desc)}</p>
                </div>
              </div>`).join('')}
          </div>

          <label class="field">
            <span>右豹专属注册链接</span>
            <div class="input-group">
              <input class="input mono small" readonly value="${esc(YOUBAO_INFO.registerUrl)}" data-mz-url aria-label="右豹专属注册链接" />
              <button type="button" class="btn sm" data-mz="copy-url">${icon('copy', 'sm')}复制链接</button>
            </div>
          </label>

          <div class="notice">
            ${icon('shield')}
            <div class="tiny"><b>透明合规提示：</b>右豹为第三方官方网盘拉新推广聚合渠道，自愿免费注册使用；请严格遵守各网盘及内容平台官方推广规则，仅分享合规合法的资料内容。</div>
          </div>
        </div>
      </div>`,
    foot: `
      <a class="btn primary" href="${esc(YOUBAO_INFO.registerUrl)}" target="_blank" rel="noopener noreferrer" data-mz="open-link">${icon('externalLink', 'sm')}打开右豹注册页</a>
      <button type="button" class="btn secondary" data-mz="copy-code">${icon('copy', 'sm')}复制邀请码 ${esc(YOUBAO_INFO.inviteCode)}</button>
      <button type="button" class="btn" data-mz="copy-full">${icon('share', 'sm')}复制完整邀请文案</button>
      <span class="spacer"></span>
      <button type="button" class="btn ghost" data-close>关闭</button>`,
    onMount: (m, close) => {
      m.classList.add('monetize-modal');

      const zoomQr = () => {
        openModal({
          title: `右豹官方邀请注册二维码 · 邀请码 ${YOUBAO_INFO.inviteCode}`,
          icon: 'qrCode',
          body: `<div style="display:flex;flex-direction:column;align-items:center;gap:12px">
            <div class="monetize-qr-quiet zoom"><img src="${esc(YOUBAO_INFO.qrSrc)}" alt="右豹官方邀请二维码高清放大" style="width:280px;height:280px;object-fit:contain" /></div>
            <div class="small muted">专属邀请码：<b class="mono" style="color:var(--text)">${esc(YOUBAO_INFO.inviteCode)}</b> · 手机扫码即可免费注册开通网盘拉新授权</div>
          </div>`,
          foot: `<button type="button" class="btn secondary" data-mz-zoom-copy>${icon('copy', 'sm')}复制邀请码</button><button type="button" class="btn primary" data-close>关闭</button>`,
          onMount: (zm) => {
            zm.querySelector('[data-mz-zoom-copy]')?.addEventListener('click', async () => {
              const ok = await copyText(YOUBAO_INFO.inviteCode);
              toast(ok ? '专属邀请码已复制' : '复制失败', YOUBAO_INFO.inviteCode, ok ? 'ok' : 'warn', 2000);
            });
          },
        });
      };

      m.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-mz="zoom-qr"]')) {
          e.preventDefault();
          zoomQr();
        }
      });

      m.addEventListener('click', async (e) => {
        const navBtn = e.target.closest('[data-mz-nav]');
        if (navBtn && ctx && ctx.navigate) {
          close();
          ctx.navigate(navBtn.dataset.mzNav, {
            section: navBtn.dataset.mzSec || undefined,
            exitCockpitFull: true,
            closeMobileCockpit: true,
          });
          return;
        }
        const b = e.target.closest('[data-mz]');
        if (!b) return;
        const act = b.dataset.mz;
        if (act === 'copy-code') {
          const ok = await copyText(YOUBAO_INFO.inviteCode);
          toast(ok ? '专属邀请码已复制' : '复制失败', `邀请码：${YOUBAO_INFO.inviteCode}`, ok ? 'ok' : 'warn', 2200);
        } else if (act === 'copy-url') {
          const ok = await copyText(YOUBAO_INFO.registerUrl);
          toast(ok ? '右豹注册链接已复制' : '复制失败', '', ok ? 'ok' : 'warn', 2000);
        } else if (act === 'copy-full') {
          const ok = await copyText(YOUBAO_INFO.copyText);
          toast(ok ? '完整邀请文案已复制' : '复制失败', `含专属邀请码 ${YOUBAO_INFO.inviteCode} 与注册链接`, ok ? 'ok' : 'warn', 2600);
        } else if (act === 'zoom-qr') {
          zoomQr();
        }
      });
    },
  });
}

/**
 * 迅雷发链前硬拦预检（P1-5 防 0 计费）：
 * - 若目标网盘不含 xunlei 或已配置右豹 4 字专属关键词目录，直接返回 { proceed: true }；
 * - 若未配置右豹 4 字关键词目录，弹窗硬拦提示：支持当场填写保存并继续，或勾选「本次确认为非右豹测试，仍继续」显式放行。
 */
export async function ensureXunleiPublishReady({ targets = [], targetAccountIds = {} } = {}) {
  const normTargets = (Array.isArray(targets) ? targets : []).map((t) => String(t || '').trim().toLowerCase());
  if (!normTargets.includes('xunlei')) {
    return { proceed: true, allowUnconfiguredXunleiKeyword: false };
  }
  const xlAccountId = String(targetAccountIds?.xunlei || '').trim();
  try {
    const pre = await post(
      '/pool/xunlei-preflight',
      { accountId: xlAccountId && xlAccountId !== 'auto' ? xlAccountId : '' },
      { timeout: 10000, allowFail: true, raw: true }
    ).catch((err) => err?.payload || { ok: false, code: 'PREFLIGHT_ERROR', message: err?.message });
    if (pre && pre.ok) {
      return {
        proceed: true,
        allowUnconfiguredXunleiKeyword: false,
        keywordDir: pre.keywordDir || '',
      };
    }
    if (pre && pre.code && pre.code !== 'XUNLEI_KEYWORD_DIR_REQUIRED') {
      toast('迅雷号池预检未通过', pre.message || '请先在号池检查迅雷账号状态', 'warn', 4500);
      return { proceed: false, allowUnconfiguredXunleiKeyword: false };
    }
  } catch {
    // 若网络抖动，继续走弹窗确认保障不漏拦
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    openModal({
      title: '迅雷拉新防 0 计费保护 · 未配置右豹 4 字专属关键词目录',
      icon: 'alert',
      wide: true,
      body: `
        <div class="stack">
          <div class="notice warn">
            ${icon('alert')}
            <div>
              <b>重要防白跑提醒：</b>迅雷网盘走右豹拉新结算时，分享资源<b>必须存放在右豹审核通过的「4 字专属关键词目录」内</b>（如 <code class="mono">/禾杨智库/</code>），否则用户转存和开通会员将<b>全部 0 计费</b>！
              <div class="tiny muted mt-s">附迅雷实战提示：迅雷非会员单号每日上传上限约 1GB；若上传报人机校验过期（X-Captcha-Token），前往「04 号池节点」重扫一次即可自动续期。</div>
            </div>
          </div>

          <label class="field">
            <span>方式一（推荐）：立即填写并保存右豹 4 字专属关键词目录</span>
            <input class="input mono" name="xlKeywordDirInput" maxlength="32" placeholder="例如：禾杨智库（填写您在右豹后台绑定的 4 字目录名）" autofocus />
            <span class="tiny muted">保存后将自动把迅雷对外分享资源归入该专属目录下，后续发迅雷永久生效无需再填。</span>
          </label>

          <div class="panel">
            <div class="panel-body tight">
              <label class="row" style="gap:8px;cursor:pointer;user-select:none">
                <input type="checkbox" data-xl-override-check />
                <span class="small"><b>本次确认为非右豹测试，仍继续</b>（不绑定专属关键词目录，仅发布到普通目录）</span>
              </label>
            </div>
          </div>
        </div>`,
      foot: `
        <button type="button" class="btn ghost" data-close>取消发送</button>
        <button type="button" class="btn secondary" data-xl-override-go disabled>${icon('arrowRight', 'sm')}仅作普通测试继续</button>
        <button type="button" class="btn primary" data-xl-save-go>${icon('check', 'sm')}保存关键词目录并继续</button>`,
      onMount: (m, close) => {
        const kwInput = m.querySelector('input[name="xlKeywordDirInput"]');
        const ovCheck = m.querySelector('[data-xl-override-check]');
        const ovBtn = m.querySelector('[data-xl-override-go]');
        const saveBtn = m.querySelector('[data-xl-save-go]');

        ovCheck?.addEventListener('change', () => {
          if (ovBtn) ovBtn.disabled = !ovCheck.checked;
        });

        ovBtn?.addEventListener('click', () => {
          if (!ovCheck?.checked) return;
          finish({ proceed: true, allowUnconfiguredXunleiKeyword: true });
          close();
        });

        const saveAndGo = () => busy(saveBtn, async () => {
          const kw = String(kwInput?.value || '').replace(/[\\/]/g, '').trim();
          if (!kw) {
            toast('请填写右豹专属关键词目录名', '例如您在右豹后台申请的 4 字中文关键词', 'warn');
            kwInput?.focus();
            return;
          }
          try {
            await put('/preferences', { xunleiKeywordDir: kw });
            if (xlAccountId && xlAccountId !== 'auto') {
              await patch(`/pool/accounts/${encodeURIComponent(xlAccountId)}`, { xunleiKeywordDir: kw }).catch(() => {});
            }
            toast('右豹专属关键词目录已保存', `迅雷分享将自动落入 /${kw}/`, 'ok', 2600);
            finish({ proceed: true, allowUnconfiguredXunleiKeyword: false, keywordDir: kw });
            close();
          } catch (err) {
            toastError(err, '保存右豹关键词目录失败');
          }
        });

        saveBtn?.addEventListener('click', saveAndGo);
        kwInput?.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            saveAndGo();
          }
        });
      },
      onClose: () => finish({ proceed: false, allowUnconfiguredXunleiKeyword: false }),
    });
  });
}
