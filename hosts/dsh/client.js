/* eslint-disable no-undef */
/**
 * 禾杨云盘工坊 · 壳 1：DSH WebUI 原生左侧栏插件客户端 (Cordis Slots)
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 *
 * 注册 3 大 DSH 插槽：
 *   1. sidebar.panellist — 左侧插件栏线性轨道云港图标 +「禾杨云盘工坊」
 *   2. main              — 全屏无边框满高自适应内嵌 /api/pan-workbench/ui/index.html?embed=dsh，
 *                          实时同步 DSH 宿主明暗主题与三皮肤选择
 *   3. tool.call.toolview — 对话流内搜盘/测活/换链/上传/号池/资料库精美状态卡片
 */
window.__ModuleLoader__?.load({
  id: 'heyang-pan-workbench',
  factory: (resolveModule) => {
    const ReactMod = resolveModule('react')
    const React = ReactMod?.default || ReactMod
    const { useState, useEffect, useRef, useCallback } = React
    const h = React.createElement

    const BRAND_NAME = '禾杨云盘工坊'
    const SLOT_KEY = 'pan-workbench'
    const UI_ENTRY_BASE = '/api/pan-workbench/ui/index.html'

    const TOOL_META = {
      pan_search_resources: { label: '全网聚合搜盘', accent: '#00E5FF', icon: 'radar' },
      pan_check_links: { label: '多网盘免登录测活', accent: '#10F29A', icon: 'shield' },
      pan_relay_to_pool: { label: '号池转存换链', accent: '#FF8A2B', icon: 'relay' },
      pan_scan_local_folder: { label: '本地全品类扫描', accent: '#5CE1E6', icon: 'folder' },
      pan_ingest_local_upload: { label: '本地洗白加工与上传', accent: '#FF5A1F', icon: 'upload' },
      pan_set_local_cleanup_policy: { label: '本地删源腾空间策略', accent: '#FF8A2B', icon: 'shield' },
      pan_watch_and_cycle_folder: { label: '热文件夹循环腾空间', accent: '#10F29A', icon: 'relay' },
      pan_list_library: { label: '多盘资料库检索', accent: '#9B7BFF', icon: 'archive' },
      pan_export_promo_copy: { label: '多盘推广文案导出', accent: '#10F29A', icon: 'copy' },
      pan_heal_library_item: { label: '死链一键补链', accent: '#00E5FF', icon: 'heal' },
      pan_pool_overview: { label: '8+1 号池水位总览', accent: '#00E5FF', icon: 'pool' },
      pan_cleanup_temp_space: { label: '临时转存空间清理', accent: '#FF8A2B', icon: 'clean' },
      pan_list_push_targets: { label: '外部推送站点列表', accent: '#5CE1E6', icon: 'share' },
      pan_push_to_external_site: { label: '推送至外部聚合站', accent: '#10F29A', icon: 'upload' },
      pan_inspect_share_tree: { label: '分享链目录树钻取', accent: '#00E5FF', icon: 'folder' },
      pan_manage_sources: { label: '聚合搜索源管理', accent: '#5CE1E6', icon: 'radar' },
      pan_get_bridge_policy: { label: '跨盘缓存策略查询', accent: '#00E5FF', icon: 'shield' },
      pan_update_bridge_policy: { label: '跨盘缓存策略配置', accent: '#FF8A2B', icon: 'shield' },
      pan_get_folder_sizes: { label: '云端目录体积统计', accent: '#9B7BFF', icon: 'folder' },
      pan_probe_pool_accounts: { label: '号池批量探活巡检', accent: '#10F29A', icon: 'pool' },
      pan_list_tasks: { label: '后台任务队列查询', accent: '#5CE1E6', icon: 'relay' },
      pan_retry_failed_task: { label: '失败任务增量补跑', accent: '#FF8A2B', icon: 'heal' },
      pan_update_library_item: { label: '资料库条目维护', accent: '#9B7BFF', icon: 'archive' },
      pan_list_cloud_files: { label: '云盘在线目录浏览', accent: '#00E5FF', icon: 'folder' },
      pan_share_cloud_files: { label: '云盘历史文件建链', accent: '#10F29A', icon: 'share' },
      pan_auto_monetize_pipeline: { label: '一键全自动变现流水线', accent: '#FF5A1F', icon: 'rocket' },
      pan_agent_chat: { label: 'AI Agent 领航执行', accent: '#9B7BFF', icon: 'agent' },
      pan_open_workbench: { label: '展开云盘工坊', accent: '#00E5FF', icon: 'cloud' },
    }

    let hostLayoutSvc = null
    const hostLayoutListeners = new Set()

    function notifyHostLayout() {
      for (const cb of hostLayoutListeners) {
        try {
          cb()
        } catch {}
      }
    }

    function attachHostLayout(layout) {
      if (!layout || hostLayoutSvc === layout) return
      hostLayoutSvc = layout
      notifyHostLayout()
      try {
        layout.panelInfo?.subscribe?.(notifyHostLayout)
      } catch {}
    }

    function detectHostTheme() {
      try {
        const html = document.documentElement
        const body = document.body
        const attr =
          html.getAttribute('data-theme') ||
          body?.getAttribute('data-theme') ||
          html.getAttribute('data-color-mode') ||
          ''
        if (/light/i.test(attr)) return 'light'
        if (/dark/i.test(attr)) return 'dark'
        if (html.classList.contains('light') || body?.classList.contains('light')) return 'light'
        if (html.classList.contains('dark') || body?.classList.contains('dark')) return 'dark'
        if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
          return 'light'
        }
      } catch {}
      return 'dark'
    }

    function activateWorkbenchMain(detail = {}) {
      try {
        if (hostLayoutSvc && typeof hostLayoutSvc.setMain === 'function') {
          hostLayoutSvc.setMain(SLOT_KEY)
        } else if (hostLayoutSvc && typeof hostLayoutSvc.openPanel === 'function') {
          hostLayoutSvc.openPanel(SLOT_KEY)
        }
      } catch {}
      try {
        window.dispatchEvent(
          new CustomEvent('heyang-pan:activate', { detail: { slot: SLOT_KEY, ...detail } }),
        )
      } catch {}
    }

    function SvgIcon({ name = 'cloud', size = 18, color = 'currentColor' }) {
      const common = {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        stroke: color,
        strokeWidth: 1.65,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      }
      switch (name) {
        case 'radar':
          return h(
            'svg',
            common,
            h('circle', { cx: 12, cy: 12, r: 9 }),
            h('circle', { cx: 12, cy: 12, r: 4.5 }),
            h('path', { d: 'M12 12L18.2 5.8' }),
            h('circle', { cx: 12, cy: 12, r: 1.2, fill: color }),
          )
        case 'shield':
          return h(
            'svg',
            common,
            h('path', { d: 'M12 3l7 3v5c0 4.8-3 8.4-7 10-4-1.6-7-5.2-7-10V6l7-3z' }),
            h('path', { d: 'M9 12l2 2 4-4' }),
          )
        case 'relay':
          return h(
            'svg',
            common,
            h('path', { d: 'M4 8h13l-3-3' }),
            h('path', { d: 'M20 16H7l3 3' }),
            h('circle', { cx: 19, cy: 8, r: 1.5 }),
            h('circle', { cx: 5, cy: 16, r: 1.5 }),
          )
        case 'folder':
          return h(
            'svg',
            common,
            h('path', { d: 'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-11z' }),
          )
        case 'upload':
          return h(
            'svg',
            common,
            h('path', { d: 'M12 16V5' }),
            h('path', { d: 'M7.5 9.5L12 5l4.5 4.5' }),
            h('path', { d: 'M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16' }),
          )
        case 'archive':
          return h(
            'svg',
            common,
            h('rect', { x: 3, y: 4, width: 18, height: 4, rx: 1 }),
            h('path', { d: 'M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8' }),
            h('path', { d: 'M10 12h4' }),
          )
        case 'pool':
          return h(
            'svg',
            common,
            h('ellipse', { cx: 12, cy: 6, rx: 7.5, ry: 3 }),
            h('path', { d: 'M4.5 6v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V6' }),
            h('path', { d: 'M4.5 12v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6' }),
          )
        case 'agent':
          return h(
            'svg',
            common,
            h('rect', { x: 4, y: 7, width: 16, height: 12, rx: 3 }),
            h('path', { d: 'M12 7V3.5' }),
            h('circle', { cx: 9.5, cy: 13, r: 1.2, fill: color }),
            h('circle', { cx: 14.5, cy: 13, r: 1.2, fill: color }),
          )
        case 'copy':
          return h(
            'svg',
            common,
            h('rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }),
            h('path', { d: 'M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5' }),
          )
        case 'heal':
          return h(
            'svg',
            common,
            h('path', { d: 'M20 12a8 8 0 1 1-2.34-5.66L20 8.5' }),
            h('path', { d: 'M20 4v4.5h-4.5' }),
            h('path', { d: 'M12 9v6' }),
            h('path', { d: 'M9 12h6' }),
          )
        case 'clean':
          return h(
            'svg',
            common,
            h('path', { d: 'M4 7h16' }),
            h('path', { d: 'M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7' }),
            h('path', { d: 'M6 7l1 12.5A1.5 1.5 0 0 0 8.5 21h7a1.5 1.5 0 0 0 1.5-1.5L18 7' }),
          )
        case 'share':
          return h(
            'svg',
            common,
            h('circle', { cx: 18, cy: 5.5, r: 2.5 }),
            h('circle', { cx: 6, cy: 12, r: 2.5 }),
            h('circle', { cx: 18, cy: 18.5, r: 2.5 }),
            h('path', { d: 'M8.2 10.8l7.6-4.2' }),
            h('path', { d: 'M8.2 13.2l7.6 4.2' }),
          )
        case 'rocket':
          return h(
            'svg',
            common,
            h('path', { d: 'M14.5 4.5c2.6-.9 5-.8 5.5-.3.5.5.6 2.9-.3 5.5-1.1 3.1-3.9 5.9-7 7l-4.4-4.4c1.1-3.1 3.9-5.9 7-7z' }),
            h('path', { d: 'M8.3 12.3L5 13.2 4 16l3.5.5.5 3.5 2.8-1 .9-3.3' }),
            h('circle', { cx: 14.5, cy: 9.5, r: 1.2, fill: color }),
          )
        default:
          return h(
            'svg',
            common,
            h('path', { d: 'M6.5 18.5h11a4 4 0 0 0 .8-7.92A5.5 5.5 0 0 0 7.4 9.1 3.7 3.7 0 0 0 6.5 18.5z' }),
            h('path', { d: 'M8.5 14h7' }),
            h('circle', { cx: 12, cy: 11.2, r: 1.1, fill: color }),
          )
      }
    }

    function SidebarPanIcon(props) {
      const sz = Number(props?.size) || 20
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: sz,
          height: sz,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M6.5 17.5h11.2a3.8 3.8 0 0 0 .7-7.54A5.4 5.4 0 0 0 7.6 8.6 3.5 3.5 0 0 0 6.5 17.5z' }),
        h('path', { d: 'M4 20.5c3.2-1.8 12.8-1.8 16 0' }),
        h('circle', { cx: 12, cy: 13, r: 1.35, fill: 'currentColor', stroke: 'none' }),
      )
    }

    const ReactComponentBase =
      React && typeof React.Component === 'function'
        ? React.Component
        : class {
            constructor(props) {
              this.props = props || {}
            }
          }

    class PanelBoundary extends ReactComponentBase {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      render() {
        if (this.state.error) {
          return h(
            'div',
            {
              style: {
                padding: '28px',
                color: '#FB7185',
                background: '#060B12',
                minHeight: '220px',
                fontFamily: '"Noto Sans SC", system-ui, sans-serif',
              },
            },
            h('h3', { style: { margin: '0 0 8px', fontSize: '16px' } }, `${BRAND_NAME}面板加载异常`),
            h(
              'pre',
              { style: { fontSize: '12.5px', whiteSpace: 'pre-wrap', opacity: 0.9 } },
              String(this.state.error?.message || this.state.error),
            ),
            h(
              'button',
              {
                type: 'button',
                onClick: () => this.setState({ error: null }),
                style: {
                  marginTop: '12px',
                  padding: '8px 16px',
                  borderRadius: '8px',
                  border: '1px solid rgba(0, 229, 255, 0.4)',
                  background: 'rgba(0, 229, 255, 0.14)',
                  color: '#00E5FF',
                  fontWeight: 600,
                  cursor: 'pointer',
                },
              },
              '重新加载工作台',
            ),
          )
        }
        return this.props.children
      }
    }

    /**
     * 主插槽组件：全屏无边框满高自适应承载《禾杨云盘工坊》完整三皮肤动态前端
     */
    function MainPanWorkbenchView() {
      const iframeRef = useRef(null)
      const [theme, setTheme] = useState(detectHostTheme)
      const [skin, setSkin] = useState(() => {
        try {
          return window.localStorage?.getItem('heyang_pan_skin') || 'orbital'
        } catch {
          return 'orbital'
        }
      })
      const [loaded, setLoaded] = useState(false)
      const [loadTimedOut, setLoadTimedOut] = useState(false)
      const [reloadSeq, setReloadSeq] = useState(0)

      useEffect(() => {
        if (loaded) {
          setLoadTimedOut(false)
          return
        }
        const timer = window.setTimeout(() => setLoadTimedOut(true), 10000)
        return () => window.clearTimeout(timer)
      }, [loaded, reloadSeq])

      const syncToFrame = useCallback(
        (nextTheme, nextSkin) => {
          const win = iframeRef.current?.contentWindow
          if (!win) return
          try {
            win.postMessage(
              {
                type: 'heyang-pan:host-context',
                host: 'dsh',
                theme: nextTheme || theme,
                skin: nextSkin || skin,
              },
              '*',
            )
          } catch {}
        },
        [theme, skin],
      )

      useEffect(() => {
        const obs = new MutationObserver(() => {
          const detected = detectHostTheme()
          setTheme((prev) => {
            if (prev !== detected) syncToFrame(detected, skin)
            return detected
          })
        })
        try {
          obs.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'data-theme', 'data-color-mode'],
          })
        } catch {}

        const onMsg = (ev) => {
          const msg = ev?.data
          if (!msg || typeof msg !== 'object') return
          if (msg.type === 'heyang-pan:skin-changed' && msg.skin) {
            setSkin(String(msg.skin))
            try {
              window.localStorage?.setItem('heyang_pan_skin', String(msg.skin))
            } catch {}
          }
          if (msg.type === 'heyang-pan:theme-changed' && msg.theme) {
            setTheme(String(msg.theme))
          }
          if (msg.type === 'heyang-pan:ready') {
            setLoaded(true)
            syncToFrame(detectHostTheme(), skin)
          }
        }

        const onActivate = (ev) => {
          const detail = ev?.detail || {}
          const win = iframeRef.current?.contentWindow
          if (win && detail.tab) {
            try {
              win.postMessage({ type: 'heyang-pan:navigate', tab: detail.tab }, '*')
            } catch {}
          }
        }

        window.addEventListener('message', onMsg)
        window.addEventListener('heyang-pan:activate', onActivate)
        return () => {
          obs.disconnect()
          window.removeEventListener('message', onMsg)
          window.removeEventListener('heyang-pan:activate', onActivate)
        }
      }, [skin, syncToFrame])

      const iframeSrc = `${UI_ENTRY_BASE}?embed=dsh&theme=${encodeURIComponent(theme)}&skin=${encodeURIComponent(skin)}&_r=${reloadSeq}`
      const bgColor = theme === 'light' ? '#F3F7FB' : '#060B12'

      return h(
        'div',
        {
          style: {
            position: 'relative',
            width: '100%',
            height: '100%',
            minHeight: 'calc(100vh - 2px)',
            display: 'flex',
            flexDirection: 'column',
            background: bgColor,
            overflow: 'hidden',
          },
        },
        !loaded
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '12px',
                  background: bgColor,
                  color: theme === 'light' ? '#0F172A' : '#E2E8F0',
                  fontFamily: '"Noto Sans SC", system-ui, sans-serif',
                  zIndex: 2,
                  pointerEvents: loadTimedOut ? 'auto' : 'none',
                },
              },
              h(SvgIcon, { name: 'cloud', size: 28, color: theme === 'light' ? '#0066FF' : '#00E5FF' }),
              h(
                'div',
                { style: { fontSize: '14px', fontWeight: 600, letterSpacing: '0.02em' } },
                loadTimedOut ? `${BRAND_NAME}引擎响应较慢` : `正在连接${BRAND_NAME}...`,
              ),
              loadTimedOut
                ? h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => {
                        setLoadTimedOut(false)
                        setReloadSeq((n) => n + 1)
                      },
                      style: {
                        marginTop: '4px',
                        padding: '7px 14px',
                        borderRadius: '8px',
                        border: '1px solid rgba(0, 229, 255, 0.45)',
                        background: 'rgba(0, 229, 255, 0.14)',
                        color: theme === 'light' ? '#0066FF' : '#00E5FF',
                        fontSize: '12.5px',
                        fontWeight: 600,
                        cursor: 'pointer',
                      },
                    },
                    '重试连接',
                  )
                : null,
            )
          : null,
        h('iframe', {
          ref: iframeRef,
          key: `pan-frame-${reloadSeq}`,
          src: iframeSrc,
          title: BRAND_NAME,
          onLoad: () => {
            setLoaded(true)
            syncToFrame(theme, skin)
          },
          allow: 'clipboard-read; clipboard-write',
          style: {
            width: '100%',
            height: '100%',
            flex: '1 1 auto',
            border: '0',
            display: 'block',
            background: bgColor,
          },
        }),
      )
    }

    /**
     * 对话流工具调用精美卡片 (tool.call.toolview)
     */
    function PanToolCallCard(props) {
      const toolKey = props?.toolName || props?.name || props?.toolCall?.name || 'pan_open_workbench'
      const meta = TOOL_META[toolKey] || { label: `${BRAND_NAME}工具`, accent: '#00E5FF', icon: 'cloud' }
      const status = props?.status || props?.toolCall?.status || 'completed'
      const rawOut = props?.output || props?.result || props?.toolCall?.output
      const isDark = detectHostTheme() !== 'light'

      let summary = ''
      let badges = []
      try {
        const parsed = typeof rawOut === 'string' ? JSON.parse(rawOut) : rawOut
        if (parsed && typeof parsed === 'object') {
          summary =
            parsed.message ||
            parsed.summary ||
            parsed.answer ||
            parsed.error ||
            ''
          if (Array.isArray(parsed.items)) badges.push(`条目 ${parsed.items.length}`)
          if (Array.isArray(parsed.results)) badges.push(`结果 ${parsed.results.length}`)
          if (typeof parsed.filteredOutCount === 'number' && parsed.filteredOutCount > 0) {
            badges.push(`合规拦截 ${parsed.filteredOutCount}`)
          }
          if (typeof parsed.aliveCount === 'number') badges.push(`存活 ${parsed.aliveCount}`)
          if (typeof parsed.accountCount === 'number') badges.push(`账号 ${parsed.accountCount}`)
          if (parsed.localDeleted && typeof parsed.reclaimedBytes === 'number') {
            badges.push(`已删源释放 ${(parsed.reclaimedBytes / (1024 * 1024)).toFixed(1)} MB`)
          } else if (typeof parsed.spaceStats?.reclaimedBytesTotal === 'number') {
            badges.push(`累计释放 ${(parsed.spaceStats.reclaimedBytesTotal / (1024 * 1024)).toFixed(1)} MB`)
          }
          if (parsed.task?.id) badges.push(`任务 #${String(parsed.task.id).slice(0, 8)}`)
        }
      } catch {
        if (typeof rawOut === 'string') summary = rawOut.slice(0, 140)
      }

      const tabTarget =
        toolKey.includes('search') ||
        toolKey.includes('check') ||
        toolKey.includes('relay') ||
        toolKey.includes('inspect_share') ||
        toolKey.includes('sources') ||
        toolKey.includes('auto_monetize')
          ? 'discover'
          : toolKey.includes('local') || toolKey.includes('ingest') || toolKey.includes('cleanup_policy') || toolKey.includes('cycle_folder')
            ? 'ingest'
            : toolKey.includes('cloud_files') || toolKey.includes('folder_sizes')
              ? 'files'
              : toolKey.includes('library') || toolKey.includes('promo') || toolKey.includes('heal') || toolKey.includes('push')
                ? 'library'
                : toolKey.includes('bridge_policy')
                  ? 'settings'
                  : 'pool'

      const statusText = status === 'running' ? '执行中' : status === 'error' ? '异常' : '完成'
      const statusColor =
        status === 'error' ? '#FB7185' : status === 'running' ? '#FF8A2B' : '#10F29A'

      return h(
        'div',
        {
          style: {
            padding: '12px 14px',
            borderRadius: '12px',
            background: isDark ? 'rgba(11, 21, 34, 0.88)' : 'rgba(243, 247, 251, 0.94)',
            border: `1px solid ${isDark ? 'rgba(0, 229, 255, 0.28)' : 'rgba(0, 102, 255, 0.22)'}`,
            color: isDark ? '#ECF4FF' : '#0F172A',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            fontFamily: '"Noto Sans SC", system-ui, sans-serif',
          },
        },
        h(
          'div',
          { style: { minWidth: 0, flex: '1 1 auto' } },
          h(
            'div',
            {
              style: {
                fontSize: '13px',
                fontWeight: 700,
                display: 'flex',
                alignItems: 'center',
                gap: '7px',
                flexWrap: 'wrap',
              },
            },
            h(SvgIcon, { name: meta.icon, size: 15, color: meta.accent }),
            h('span', null, meta.label),
            ...badges.map((b, i) =>
              h(
                'span',
                {
                  key: i,
                  style: {
                    fontSize: '11px',
                    fontWeight: 600,
                    padding: '1px 7px',
                    borderRadius: '999px',
                    background: isDark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.07)',
                    color: isDark ? '#B7CBE0' : '#334155',
                  },
                },
                b,
              ),
            ),
          ),
          summary
            ? h(
                'div',
                {
                  style: {
                    fontSize: '12px',
                    color: isDark ? '#94A3B8' : '#475569',
                    marginTop: '4px',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                },
                summary,
              )
            : null,
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 } },
          h(
            'span',
            {
              style: {
                fontSize: '11.5px',
                fontWeight: 700,
                color: statusColor,
              },
            },
            statusText,
          ),
          h(
            'button',
            {
              type: 'button',
              onClick: () => activateWorkbenchMain({ tab: tabTarget }),
              style: {
                padding: '5px 11px',
                borderRadius: '8px',
                border: `1px solid ${isDark ? 'rgba(0, 229, 255, 0.42)' : 'rgba(0, 102, 255, 0.35)'}`,
                background: isDark ? 'rgba(0, 229, 255, 0.12)' : 'rgba(0, 102, 255, 0.10)',
                color: isDark ? '#00E5FF' : '#0066FF',
                fontSize: '12px',
                fontWeight: 600,
                cursor: 'pointer',
              },
            },
            '进工坊查看',
          ),
        ),
      )
    }

    function MainPanel() {
      return h(PanelBoundary, null, h(MainPanWorkbenchView))
    }

    function ToolViewCard(props) {
      return h(PanelBoundary, null, h(PanToolCallCard, props))
    }

    return {
      name: 'heyang-pan-workbench',
      inject: ['slots'],
      apply(ctx) {
        try {
          if (typeof ctx?.get === 'function') {
            const initialLayout = ctx.get('layout')
            if (initialLayout) attachHostLayout(initialLayout)
          }
        } catch {}
        if (typeof ctx?.inject === 'function') {
          try {
            ctx.inject(['layout'], (scoped) => attachHostLayout(scoped?.layout))
          } catch {}
        }

        const toolKeys = Object.keys(TOOL_META)

        if (typeof ctx?.slots?.inject === 'function') {
          ctx.slots.inject('main', () =>
            ctx.slots.register(
              { name: 'main', key: SLOT_KEY, label: BRAND_NAME },
              MainPanel,
            ),
          )
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              { name: 'sidebar.panellist', id: SLOT_KEY, label: BRAND_NAME, order: 62 },
              SidebarPanIcon,
            ),
          )
          for (const toolKey of toolKeys) {
            ctx.slots.inject('tool.call.toolview', () =>
              ctx.slots.register(
                { name: 'tool.call.toolview', key: toolKey },
                (props) => h(ToolViewCard, { toolName: toolKey, ...(props || {}) }),
              ),
            )
          }
        } else if (typeof ctx?.slots?.register === 'function') {
          ctx.slots.register('sidebar.panellist', {
            id: SLOT_KEY,
            label: BRAND_NAME,
            order: 62,
            render: () => h(SidebarPanIcon),
          })
          ctx.slots.register('main', {
            key: SLOT_KEY,
            render: () => h(MainPanel),
          })
          ctx.slots.register('tool.call.toolview', {
            id: `${SLOT_KEY}-toolview`,
            order: 28,
            render: (props) => h(ToolViewCard, props),
          })
        }
      },
    }
  },
})
