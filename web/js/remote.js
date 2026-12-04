/**
 * 禾杨云盘工坊 · 局域网 / 公网手机扫码远程操控弹窗
 * 消费 GET /api/system/remote-access（向下兼容 /api/remote/info）与 PUT /api/remote/config
 * 支持真实局域网端口监听自检、物理/虚拟网卡识别切换、一键重新激活监听与 Windows 防火墙 1 步排查指引。
 * 纯本地 SVG 二维码，零外部接口泄露内网与 Token；本机私密隔离舱对远程手机永久不可见。
 * Copyright © 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 */
import { get, put, asList } from './api.js';
import { icon } from './icons.js';
import { esc, openModal, toast, toastError, busy, copyText, badge, switchEl } from './ui.js';
import { pick } from './domain.js';

const VIRTUAL_IFACE_RE = /vEthernet|VMware|VirtualBox|Hyper-V|WSL|Clash|Mihomo|Tailscale|ZeroTier|Docker|Loopback|Pseudo|Meta|Sing-?box|utun/i;
const DEFAULT_FIREWALL_CMD = 'netsh advfirewall firewall add rule name="HeyangPanWorkbench" dir=in action=allow protocol=TCP localport=43120';

/** 安全内联后端生成的纯 SVG 字符串（剔除任何潜在脚本/事件属性） */
function safeSvgMarkup(raw) {
  const s = String(raw || '').trim();
  if (!/^<svg[\s>]/i.test(s) || !/<\/svg>$/i.test(s)) return '';
  if (/<script|on[a-z]+\s*=|javascript:/i.test(s)) return '';
  return s;
}

export function openRemoteAccessModal() {
  let info = null;
  let selectedLanIp = '';

  openModal({
    title: '手机扫码远程操控 · 局域网 / 公网移动控制台',
    icon: 'smartphone',
    wide: true,
    body: '<div data-remote-root><div class="empty"><span class="spinner"></span><div class="empty-desc">正在探测本机局域网监听状态、物理网卡与生成本地安全二维码…</div></div></div>',
    onMount: (m) => {
      const root = m.querySelector('[data-remote-root]');

      const fetchRemoteInfo = async () => {
        try {
          const r = await get('/system/remote-access', undefined, { timeout: 10000 });
          return (r && (r.remote || r.info)) || r;
        } catch (err) {
          if (err && err.status === 404) {
            const r = await get('/remote/info', undefined, { timeout: 10000 });
            return (r && (r.remote || r.info)) || r;
          }
          throw err;
        }
      };

      const render = () => {
        if (!info) return;
        const ifaces = asList(info, 'lanInterfaces');
        const lanEntries = ifaces.length
          ? ifaces.map((x) => {
              const name = String(x.interfaceName || x.name || '').trim();
              const ip = String(x.ip || x.address || '').trim();
              const isVirtual = Boolean(x.isVirtual ?? x.virtual ?? VIRTUAL_IFACE_RE.test(name));
              const isPhysical = !isVirtual && /WLAN|Wi-?Fi|Ethernet|以太网|en0|eth0/i.test(name);
              const tag = isVirtual ? '（虚拟网卡）' : isPhysical ? '（推荐 · 物理网卡）' : '';
              return {
                ip,
                url: x.url || '',
                name,
                isVirtual,
                label: `${name ? `${name} · ` : ''}${ip}${tag}`,
              };
            }).filter((x) => x.ip)
          : asList(info, 'lanUrls', 'urls').map((u) => {
              const s = typeof u === 'string' ? u : (pick(u, 'url', 'address') || '');
              const ipMatch = /:\/\/([^:/]+)/.exec(s);
              const ip = ipMatch ? ipMatch[1] : '';
              return { ip, url: s, name: '', isVirtual: false, label: s.replace(/^https?:\/\//i, '') };
            }).filter((x) => x.ip || x.url);

        if (!selectedLanIp || (lanEntries.length && !lanEntries.some((x) => x.ip === selectedLanIp))) {
          selectedLanIp = String(pick(info, 'selectedLanIp') || lanEntries[0]?.ip || '');
        }

        const enabled = Boolean(pick(info, 'enabled', 'remoteEnabled') ?? false);
        const publicUrl = String(pick(info, 'publicUrl', 'customPublicUrl') || '');
        const bindHost = String(pick(info, 'bindHost', 'host') || '127.0.0.1');
        const port = Number(pick(info, 'port') || location.port || 43120);
        const lanListenerActive = Boolean(info.lanListenerActive ?? info.isLanBound);
        const selfReachableRaw = info.selfReachable;
        const selfReachable = selfReachableRaw === undefined ? lanListenerActive : Boolean(selfReachableRaw);
        const probeLatencyMs = Number(pick(info, 'selfProbeLatencyMs') || 0);
        const probeError = String(pick(info, 'selfProbeError') || '');
        const listenerHealthy = lanListenerActive && selfReachable;
        const needReactivate = enabled && !publicUrl && (!lanListenerActive || !selfReachable);

        const tokenEnabled = Boolean(pick(info, 'accessTokenEnabled', 'tokenEnabled', 'authEnabled'));
        const maskedToken = String(pick(info, 'maskedToken', 'tokenHint') || '');
        const mobileUrl = String(pick(info, 'mobileUrl', 'url') || publicUrl || pick(info, 'selectedLanUrl') || lanEntries[0]?.url || location.origin);
        const qrSvg = safeSvgMarkup(pick(info, 'qrSvg', 'svg', 'qrCodeSvg'));
        const firewallCmd = String(pick(info, 'firewallCommand') || DEFAULT_FIREWALL_CMD.replace('43120', String(port)));
        const restartCmd = String(pick(info, 'restartCommand', 'lanCommand') || 'set PAN_HOST=0.0.0.0 && node server/index.mjs');

        const curIface = lanEntries.find((x) => x.ip === selectedLanIp);
        const lanAddr = selectedLanIp || 'LAN';
        const listenSummary = (bindHost === '0.0.0.0' || bindHost === '::')
          ? `${bindHost}:${port}`
          : lanListenerActive
            ? (bindHost === lanAddr ? `127.0.0.1:${port} + ${lanAddr}:${port}` : `${bindHost}:${port} + ${lanAddr}:${port}`)
            : `${bindHost}:${port}`;

        root.innerHTML = `
          <div class="remote-grid">
            <div class="remote-qr-col">
              <div class="remote-qr-card">
                <div class="qr-frame remote-qr-frame" title="使用手机相机或微信扫一扫进入移动控制台">
                  <span class="qr-corner qr-tl" aria-hidden="true"></span>
                  <span class="qr-corner qr-tr" aria-hidden="true"></span>
                  <span class="qr-corner qr-bl" aria-hidden="true"></span>
                  <span class="qr-corner qr-br" aria-hidden="true"></span>
                  ${qrSvg ? `<div class="remote-qr-svg">${qrSvg}</div>` : `<div class="qr-skeleton">${icon('qrCode', 'xl')}<span class="tiny">暂未生成二维码</span></div>`}
                </div>
                <div class="row mt-s" style="justify-content:center;gap:6px;flex-wrap:wrap">
                  ${badge('纯本地零外网生成', 'ok plain')}
                  ${tokenEnabled ? badge('已带安全令牌', 'accent plain') : badge('免密局域网', 'muted plain')}
                </div>
                <div class="muted tiny mt-s" style="text-align:center">手机扫码后自动进入 390px 移动控制台，令牌自动落盘并立刻从地址栏擦除；本机私密隔离舱对远程手机永久不可见。</div>
              </div>
              <div class="input-group mt-s">
                <input class="input mono small" readonly value="${esc(mobileUrl)}" data-mobile-url aria-label="手机访问地址" />
                <button type="button" class="btn sm primary" data-rm="copy-url">${icon('copy', 'sm')}复制链接</button>
              </div>
            </div>

            <div class="remote-cfg-col stack">
              <div class="remote-status-strip">
                <div class="row" style="gap:6px;flex-wrap:wrap">
                  <span class="small muted">远程开关：</span>
                  ${enabled ? badge('已开启', 'ok') : badge('已关闭', 'muted')}
                  <span class="small muted" style="margin-left:6px">局域网端口监听：</span>
                  ${listenerHealthy
                    ? badge(`已监听 :${port} · 自检可达${probeLatencyMs > 0 ? ` (${probeLatencyMs}ms)` : ''}`, 'ok live')
                    : lanListenerActive
                      ? badge(`已监听 :${port} · 自检待确认`, 'warn')
                      : badge(`未监听局域网（仅 ${bindHost}）`, enabled ? 'danger' : 'muted')}
                </div>
                <button type="button" class="btn xs ghost" data-rm="refresh-probe">${icon('refresh', 'sm')}重新检测</button>
              </div>

              ${switchEl({ name: 'remoteEnabled', title: '启用手机扫码远程操控', desc: '开启后自动热绑定局域网端口，重启服务也会自动恢复局域网监听', checked: enabled })}

              ${needReactivate ? `
                <div class="notice danger">
                  ${icon('alert')}
                  <div style="flex:1;min-width:0">
                    <div><b>远程开关已开启，但真实局域网端口监听未就绪或本机自检未通过</b></div>
                    <div class="small mt-s">${!lanListenerActive ? '当前服务尚未监听所选局域网网卡，手机扫码会提示 ERR_CONNECTION_REFUSED。' : `端口已绑定但本机自检未通过${probeError ? `（${esc(probeError)}）` : ''}，可能被 Windows 防火墙或代理虚拟网卡拦截。`}</div>
                    <div class="row mt-s" style="gap:8px;flex-wrap:wrap">
                      <button type="button" class="btn sm primary" data-rm="reactivate">${icon('zap', 'sm')}立即重新激活局域网监听</button>
                      <button type="button" class="btn sm ghost" data-rm="copy-fw">${icon('shield', 'sm')}复制防火墙放行命令</button>
                    </div>
                  </div>
                </div>` : ''}

              <div class="panel">
                <div class="panel-head"><h3>${icon('wifi')}局域网网卡与公网地址</h3><span class="panel-sub" data-listen-summary>监听：${esc(listenSummary)}</span></div>
                <div class="panel-body stack">
                  ${lanEntries.length ? `
                    <label class="field">
                      <span>选择局域网网卡（优先物理 WLAN / 以太网，切换自动热重绑并刷新二维码）</span>
                      <select class="select mono" name="lanIpSelect" data-lan-select>
                        ${lanEntries.map((item) => `<option value="${esc(item.ip)}" ${selectedLanIp === item.ip ? 'selected' : ''}>${esc(item.label)}</option>`).join('')}
                      </select>
                      ${curIface && curIface.isVirtual ? `<span class="field-hint" style="color:var(--warn)">提示：当前选中的是虚拟网卡（${esc(curIface.name)}），手机可能无法访问，建议切换为物理 WLAN / 以太网！</span>` : ''}
                    </label>
                  ` : '<div class="muted small">未探测到局域网 IPv4 地址，请确认已连接 Wi-Fi 或路由器。</div>'}
                  <label class="field">
                    <span>公网 / 内网穿透地址（可选，填写后优先用于生成二维码）</span>
                    <div class="input-group">
                      <input class="input mono" name="publicUrl" value="${esc(publicUrl)}" placeholder="例如：https://pan.example.com" />
                      <button type="button" class="btn sm" data-rm="save-public">${icon('check', 'sm')}应用</button>
                    </div>
                  </label>
                </div>
              </div>

              <div class="panel">
                <div class="panel-head"><h3>${icon('key')}手机访问安全令牌</h3><span class="panel-sub">${tokenEnabled ? '已启用 32 位随机令牌' : '可选防护'}</span></div>
                <div class="panel-body stack">
                  <div class="row between" style="gap:8px;flex-wrap:wrap">
                    <span class="mono small muted">${maskedToken ? `当前令牌：${esc(maskedToken)}` : '当前未启用强制令牌（建议开启）'}</span>
                    <div class="row" style="gap:6px">
                      <button type="button" class="btn sm secondary" data-rm="rotate-token">${icon('refresh', 'sm')}${tokenEnabled ? '轮换令牌' : '生成安全令牌'}</button>
                      ${tokenEnabled ? `<button type="button" class="btn sm ghost" data-rm="disable-token">关闭令牌</button>` : ''}
                    </div>
                  </div>
                </div>
              </div>

              <details class="guide-box" ${needReactivate ? 'open' : ''}>
                <summary>${icon('help', 'sm')}<span>手机扫出来显示无法访问 / ERR_CONNECTION_REFUSED？1 步排查</span></summary>
                <div class="guide-box-body stack">
                  <ol class="guide-steps">
                    <li><span class="guide-step-no mono">01</span><span>确认手机与电脑连接在<b>同一路由器 / Wi-Fi</b>下，且上方已选中电脑的<b>物理 WLAN / 以太网</b>网卡（避开 Clash / VMware / WSL 等虚拟网卡）。</span></li>
                    <li><span class="guide-step-no mono">02</span><span>Windows 防火墙默认可能拦截局域网访问 <code class="mono">${port}</code> 端口：右键开始菜单打开「终端（管理员）」，粘贴下方放行命令回车一次即可永久生效。</span></li>
                  </ol>
                  <div class="guide-cmd-box">
                    <div class="row between">
                      <span class="tiny muted mono">Windows 防火墙放行 ${port} 端口命令（管理员终端）</span>
                      <button type="button" class="btn xs" data-rm="copy-fw">${icon('copy', 'sm')}一键复制命令</button>
                    </div>
                    <pre class="code mt-s" data-fw-cmd style="max-height:84px">${esc(firewallCmd)}</pre>
                  </div>
                  <div class="tiny muted">也可在重启服务时使用 <code class="mono">${esc(restartCmd)}</code> 直接全网卡监听。<button type="button" class="btn xs ghost" data-rm="copy-cmd" style="margin-left:6px">${icon('copy', 'sm')}复制启动命令</button></div>
                  <input type="hidden" data-restart-cmd value="${esc(restartCmd)}" />
                </div>
              </details>
            </div>
          </div>`;
      };

      const load = async () => {
        try {
          info = await fetchRemoteInfo();
          if (info?.selectedLanIp) selectedLanIp = info.selectedLanIp;
          render();
        } catch (err) {
          root.innerHTML = `<div class="empty">${icon('alert')}<div class="empty-title">读取远程操控信息失败</div><div class="empty-desc">${esc(err.message)}</div></div>`;
        }
      };

      const updateConfig = async (patchBody, btn, okMsg = '远程配置已更新') => {
        await busy(btn, async () => {
          try {
            let res;
            try {
              res = await put('/system/remote-access', patchBody, { timeout: 12000 });
            } catch (err) {
              if (err && err.status === 404) res = await put('/remote/config', patchBody, { timeout: 12000 });
              else throw err;
            }
            const next = (res && (res.remote || res.info)) || res;
            if (next && typeof next === 'object') info = { ...(info || {}), ...next };
            if (info?.selectedLanIp) selectedLanIp = info.selectedLanIp;
            // 始终顺手再查一次完整探测状态（含 selfReachable 与新二维码）
            await load();
            toast(okMsg, '', 'ok', 2200);
          } catch (err) { toastError(err, '更新远程配置失败'); }
        });
      };

      root.addEventListener('change', async (e) => {
        if (e.target.name === 'remoteEnabled') {
          await updateConfig({ enabled: e.target.checked, selectedLanIp }, null, e.target.checked ? '已开启并激活局域网监听' : '已关闭手机远程操控');
        } else if (e.target.matches('[data-lan-select]')) {
          selectedLanIp = e.target.value || '';
          await updateConfig({ enabled: true, selectedLanIp, publicUrl: '' }, null, `已切换至 ${selectedLanIp} 并刷新二维码`);
        }
      });

      root.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-rm]');
        if (!b) return;
        const act = b.dataset.rm;
        if (act === 'copy-url') {
          const val = root.querySelector('[data-mobile-url]')?.value || '';
          const ok = await copyText(val);
          toast(ok ? '手机访问链接已复制' : '复制失败', '', ok ? 'ok' : 'warn', 1800);
        } else if (act === 'copy-fw') {
          const val = root.querySelector('[data-fw-cmd]')?.textContent || DEFAULT_FIREWALL_CMD;
          const ok = await copyText(val.trim());
          toast(ok ? '防火墙放行命令已复制' : '复制失败', ok ? '请以管理员身份打开终端粘贴回车' : '', ok ? 'ok' : 'warn', 2600);
        } else if (act === 'copy-cmd') {
          const val = root.querySelector('[data-restart-cmd]')?.value || '';
          const ok = await copyText(val);
          toast(ok ? '局域网启动命令已复制' : '复制失败', '', ok ? 'ok' : 'warn', 1800);
        } else if (act === 'refresh-probe') {
          await busy(b, async () => { await load(); toast('局域网监听状态已刷新', '', 'ok', 1600); });
        } else if (act === 'reactivate') {
          await updateConfig({ enabled: true, selectedLanIp, rebind: true, reactivate: true }, b, '已重新激活局域网监听并复检状态');
        } else if (act === 'save-public') {
          const pub = root.querySelector('input[name=publicUrl]')?.value.trim() || '';
          await updateConfig({ publicUrl: pub, selectedLanIp }, b, pub ? '已切换至公网穿透二维码' : '已恢复局域网地址');
        } else if (act === 'rotate-token') {
          await updateConfig({ rotateToken: true, selectedLanIp }, b, '已生成全新 32 位安全令牌并刷新二维码');
        } else if (act === 'disable-token') {
          await updateConfig({ clearToken: true, selectedLanIp }, b, '已关闭手机令牌校验');
        }
      });

      load();
    },
  });
}
