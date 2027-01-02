/**
 * Browser client entry for `@aiwayds/dsh-superagent` v0.2.
 *
 * Issue-centric & Local-Track-first quiet control plane:
 * - Centered 960px single-column layout, 6 tabs (概览 / 来源 / 触发 / 评估 / 执行 / 设置)
 * - Fjord Teal `#0C5B66` + cool Nordic canvas `#F4F6F8` (dark `#121417` via `body[data-ds-dark-theme]`)
 * - 5-category semantic tinted rounded task cards + click-to-dock bottom floating composer
 * - Upward-opening searchable multi-select Repo Combobox + 3-column cascading model pickers
 * - Permanent 30px bottom status bar with live slot load & clickable 24h counters
 * - Self-hosted GitLab config: custom host, PAT secret, insecure TLS toggle, test connection,
 *   and one-click `glab` CLI detection & installer
 *
 * Compiled as a classic script (`window.__ModuleLoader__.load`) by scripts/build-client.mjs.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

void (function dshSuperAgentClient() {
  const PACKAGE = '@aiwayds/dsh-superagent'
  const PANEL_ID = 'superagent'
  const PANEL_LABEL = 'SuperAgent'
  const PANEL_ORDER = 15
  const API_PREFIX = '/api/superagent'
  const SOURCE_ENDPOINTS = {
    github: {
      test: 'github/test', tokenSet: 'github/token/set', poll: 'github/poll',
      repoUpsert: 'github/repo/upsert', repoToggle: 'github/repo/toggle', repoRemove: 'github/repo/remove', repoDiscover: 'github/repo/discover',
    },
    gitlab: {
      test: 'gitlab/test', tokenSet: 'gitlab/token/set', poll: 'gitlab/poll',
      repoUpsert: 'gitlab/repo/upsert', repoToggle: 'gitlab/repo/toggle', repoRemove: 'gitlab/repo/remove', repoDiscover: 'gitlab/repo/discover',
    },
  }

  const sourceHostKey = (raw: any): string => {
    const s = String(raw ?? '').trim()
    if (!s) return ''
    try {
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`
      return new URL(withScheme).host.toLowerCase()
    } catch {
      return s.toLowerCase()
    }
  }

  // ---- Ticket derived stage helpers -------------------------------------------------
  // Persisted TicketRecord.status is only open|ended. The display stage comes from the
  // snapshot's derived `stage` (ask_user|blocked-failed|review|queued|working|idle). Only
  // when an old snapshot lacks it do we derive from real fields, finally falling back to
  // the persisted status. Never treat `status` as a stage (waiting_user/ready do not exist).
  const TICKET_STAGE_LABELS: Record<string, string> = {
    ask_user: '⏳ 等待你的回答',
    'blocked-failed': '⛔ 受阻 / 失败待决',
    review: '👀 等待你的审阅 / 合并决定',
    queued: '🕐 排队中',
    working: '⚙️ 执行中',
    idle: '💤 空闲',
    open: 'open',
    ended: '已结束',
  }
  const ticketStageOf = (t: any): string => {
    if (!t) return 'idle'
    if (typeof t.stage === 'string' && t.stage) return t.stage
    if (t.status === 'ended') return 'ended'
    const askComments = t.remoteAskComments && typeof t.remoteAskComments === 'object' ? Object.values(t.remoteAskComments) : []
    if (askComments.some((a: any) => a && a.state === 'open')) return 'ask_user'
    const report = t.lastReport
    if (report && (report.state === 'blocked' || report.state === 'failed')) return 'blocked-failed'
    if (t.queueReason) return 'queued'
    if (report && report.state === 'ready') return 'review'
    return t.status === 'open' ? 'open' : 'idle'
  }
  const ticketStageLabel = (stage: string): string => TICKET_STAGE_LABELS[stage] ?? stage
  const ticketStageTone = (stage: string): string => stage === 'blocked-failed'
    ? 'err'
    : (stage === 'ask_user' || stage === 'review' || stage === 'queued' ? 'warn' : 'ok')
  const ticketKindOf = (t: any): string => (typeof t?.kindHint === 'string' && t.kindHint) || 'execution'
  const ticketQueueReasonText = (reason: any): string => {
    const raw = String(reason ?? '')
    if (!raw) return ''
    if (raw === 'remote_quota') return '远端并发/小时配额已满（remote_quota）'
    if (raw === 'start_failed') return 'Worker 启动失败（start_failed）'
    return raw
  }
  // Render PR target lists as `repo#number` strings (never join raw objects).
  const ticketPrRefs = (list: any): string => Array.isArray(list)
    ? list.map((p: any) => p && typeof p === 'object' ? `${p.repo ?? ''}#${p.number ?? ''}` : String(p)).join(', ')
    : ''

  const isDomNodeInside = (root: any, node: any): boolean => {
    if (!root || !node) return false
    if (typeof root.contains === 'function') {
      try { if (root.contains(node)) return true } catch { /* ignore */ }
    }
    let cur = node
    while (cur) {
      if (cur === root) return true
      cur = cur.parentNode ?? cur.parent ?? null
    }
    return false
  }

  const DECISION_PROVIDER_OPTIONS = [
    {
      id: 'opencode-go',
      label: 'opencode go',
      endpoint: 'https://opencode.ai/inference/go/systemone/v1/systemone',
      defaultModel: 'jev-1.14',
      protocol: 'systemone',
      keyEnv: 'OPENCODE_GO_API_KEY',
      requiresKey: true,
    },
    {
      id: 'typesafe',
      label: 'TypeSafe',
      endpoint: 'https://api.typesafe.ai/v1/systemone',
      defaultModel: 'jev-1.13.0',
      protocol: 'systemone',
      keyEnv: 'TYPESAFE_API_KEY',
      requiresKey: true,
    },
    {
      id: 'openrouter',
      label: 'openrouter',
      endpoint: 'https://openrouter.ai/api/alpha/decisions',
      defaultModel: 'typesafe/jev-1.13',
      protocol: 'systemone',
      keyEnv: 'OPENROUTER_API_KEY',
      requiresKey: true,
    },
    {
      id: 'custom',
      label: '自定义',
      endpoint: '',
      defaultModel: '',
      protocol: 'openai',
      keyEnv: '',
      requiresKey: false,
    },
  ]

  const loader = (globalThis as any).__ModuleLoader__
  if (!loader) return

  const STYLE_ID = 'dsh-superagent-styles'

  const CSS = `
    .sa-root {
      display: flex; flex-direction: column; height: 100%; width: 100%; overflow: hidden;
      font-family: "SF Pro Text", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", "Segoe UI", sans-serif;
      font-size: 13.5px; line-height: 1.5; box-sizing: border-box;
      -webkit-font-smoothing: antialiased;
      --sa-mono: "SF Mono", ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace;
      --sa-bg: #F4F6F8; --sa-surface: #FFFFFF; --sa-surface-2: #EAEFF3; --sa-surface-hover: #E2E8EE;
      --sa-elevated: #FFFFFF;
      --sa-border: #D5DDE4; --sa-border-l4: rgba(20, 33, 43, 0.08);
      --sa-fg: #14212B; --sa-fg-2: #3E4E5B; --sa-muted: #566673;
      --sa-accent: #0C5B66; --sa-accent-hover: #094A53; --sa-accent-fg: #FFFFFF; --sa-accent-soft: #DDEEF0;
      --sa-ok-bg: #E2F1E9; --sa-ok-fg: #196A43;
      --sa-warn-bg: #FBF0DC; --sa-warn-fg: #7E4A0D;
      --sa-err-bg: #F8E5E7; --sa-err-fg: #A1242E;
      --sa-route: #0284C7; --sa-plan: #3B5BDB; --sa-plan-soft: #E7ECFD;
      --sa-err-alert: #DC2626; --sa-err-border: rgba(220, 38, 38, 0.36);
      --sa-live-bg: rgba(255, 255, 255, 0.88); --sa-live-border: rgba(12, 91, 102, 0.16);
      --sa-orbit-line: rgba(12, 91, 102, 0.24);
      --sa-iris: #7C3AED; --sa-iris-soft: #F1EAFF; --sa-iris-border: rgba(124, 58, 237, 0.34);
      --sa-warn-amber: #D97706; --sa-accent-glow: rgba(12, 91, 102, 0.24);
      --sa-purple-bg: rgba(109, 76, 214, 0.11); --sa-purple-fg: #5B3CC4;
      --sa-teal-bg: rgba(15, 118, 110, 0.11); --sa-teal-fg: #0F766E;
      --sa-run-bg: rgba(12, 91, 102, 0.06); --sa-run-border: rgba(12, 91, 102, 0.24);
      --sa-warn-card-bg: rgba(196, 122, 16, 0.07); --sa-warn-card-border: rgba(196, 122, 16, 0.26);
      --sa-err-card-bg: rgba(161, 36, 46, 0.06); --sa-err-card-border: rgba(161, 36, 46, 0.24);
      --sa-review-card-bg: rgba(25, 106, 67, 0.065); --sa-review-card-border: rgba(25, 106, 67, 0.24);
      --sa-done-card-bg: #F6F8FA; --sa-done-card-border: #D5DDE4;
      --sa-cmp-new-bg: linear-gradient(180deg, #F1F8F9 0%, #E7F2F4 100%); --sa-cmp-new-border: rgba(12, 91, 102, 0.28);
      --sa-cmp-purple-bg: linear-gradient(180deg, #F7F4FE 0%, #F0EBFC 100%); --sa-cmp-purple-border: rgba(109, 76, 214, 0.28);
      --sa-cmp-teal-bg: linear-gradient(180deg, #EFF9F7 0%, #E4F4F1 100%); --sa-cmp-teal-border: rgba(15, 118, 110, 0.28);
      --sa-cmp-warn-bg: linear-gradient(180deg, #FDF8EE 0%, #FAF0DE 100%);
      --sa-cmp-err-bg: linear-gradient(180deg, #FDF3F4 0%, #FAE8EA 100%);
      --sa-cmp-review-bg: linear-gradient(180deg, #F1FAF5 0%, #E6F5EC 100%);
      --sa-shadow-pop: 0 14px 36px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06);
      background: var(--sa-bg); color: var(--sa-fg);
    }
    body[data-ds-dark-theme] .sa-root,
    .sa-root.sa-dark {
      --sa-bg: #121417; --sa-surface: #181C20; --sa-surface-2: #1E2429; --sa-surface-hover: #252C33;
      --sa-elevated: #1B2025;
      --sa-border: #2A3238; --sa-border-l4: rgba(255, 255, 255, 0.07);
      --sa-fg: #E8EEF2; --sa-fg-2: #B7C3CB; --sa-muted: #93A2AD;
      --sa-accent: #74C7D0; --sa-accent-hover: #8ED4DB; --sa-accent-fg: #0A1B1E; --sa-accent-soft: #1B2E33;
      --sa-ok-bg: #14261C; --sa-ok-fg: #6FCB95;
      --sa-warn-bg: #2A2115; --sa-warn-fg: #E3AD63;
      --sa-err-bg: #2F1A1E; --sa-err-fg: #F08A92;
      --sa-route: #38BDF8; --sa-plan: #818CF8; --sa-plan-soft: #1B213D;
      --sa-err-alert: #F87171; --sa-err-border: rgba(248, 113, 113, 0.42);
      --sa-live-bg: rgba(24, 30, 34, 0.90); --sa-live-border: rgba(116, 199, 208, 0.20);
      --sa-orbit-line: rgba(116, 199, 208, 0.28);
      --sa-iris: #C084FC; --sa-iris-soft: #291E3E; --sa-iris-border: rgba(192, 132, 252, 0.36);
      --sa-warn-amber: #FBBF24; --sa-accent-glow: rgba(116, 199, 208, 0.30);
      --sa-purple-bg: rgba(167, 139, 250, 0.16); --sa-purple-fg: #B8A3FC;
      --sa-teal-bg: rgba(62, 196, 182, 0.16); --sa-teal-fg: #5BD3C7;
      --sa-run-bg: rgba(116, 199, 208, 0.09); --sa-run-border: rgba(116, 199, 208, 0.28);
      --sa-warn-card-bg: rgba(227, 173, 99, 0.09); --sa-warn-card-border: rgba(227, 173, 99, 0.28);
      --sa-err-card-bg: rgba(240, 138, 146, 0.09); --sa-err-card-border: rgba(240, 138, 146, 0.28);
      --sa-review-card-bg: rgba(111, 203, 149, 0.09); --sa-review-card-border: rgba(111, 203, 149, 0.28);
      --sa-done-card-bg: #171B20; --sa-done-card-border: #2A3238;
      --sa-cmp-new-bg: linear-gradient(180deg, #162428 0%, #121E22 100%); --sa-cmp-new-border: rgba(116, 199, 208, 0.34);
      --sa-cmp-purple-bg: linear-gradient(180deg, #1E192B 0%, #191425 100%); --sa-cmp-purple-border: rgba(167, 139, 250, 0.34);
      --sa-cmp-teal-bg: linear-gradient(180deg, #132423 0%, #101E1D 100%); --sa-cmp-teal-border: rgba(62, 196, 182, 0.34);
      --sa-cmp-warn-bg: linear-gradient(180deg, #272015 0%, #201A11 100%);
      --sa-cmp-err-bg: linear-gradient(180deg, #29181B 0%, #221417 100%);
      --sa-cmp-review-bg: linear-gradient(180deg, #14241C 0%, #111F18 100%);
      --sa-shadow-pop: 0 16px 40px rgba(0, 0, 0, 0.5), 0 2px 8px rgba(0, 0, 0, 0.32);
    }
    .sa-root *, .sa-root *::before, .sa-root *::after { box-sizing: border-box; }
    .sa-mono { font-family: var(--sa-mono); font-variant-numeric: tabular-nums; }

    /* Per-tab soft page tint + tag pill palette (light) */
    .sa-root[data-tab="overview"], .sa-tab-tag[data-tab="overview"] {
      --sa-page-bg: #F1F7F8; --tag-bg: #DDEEF0; --tag-fg: #0C5B66; --tag-border: rgba(12, 91, 102, 0.28);
    }
    .sa-root[data-tab="source"], .sa-tab-tag[data-tab="source"] {
      --sa-page-bg: #F2F6FB; --tag-bg: #E0ECFA; --tag-fg: #23528A; --tag-border: rgba(35, 82, 138, 0.26);
    }
    .sa-root[data-tab="trigger"], .sa-tab-tag[data-tab="trigger"] {
      --sa-page-bg: #FAF6EF; --tag-bg: #F7E9D2; --tag-fg: #8A5311; --tag-border: rgba(138, 83, 17, 0.26);
    }
    .sa-root[data-tab="eval"], .sa-tab-tag[data-tab="eval"] {
      --sa-page-bg: #F6F4FB; --tag-bg: #ECE6FA; --tag-fg: #5B3CC4; --tag-border: rgba(91, 60, 196, 0.26);
    }
    .sa-root[data-tab="execution"], .sa-tab-tag[data-tab="execution"] {
      --sa-page-bg: #F1F8F4; --tag-bg: #DFF2E7; --tag-fg: #196A43; --tag-border: rgba(25, 106, 67, 0.26);
    }
    .sa-root[data-tab="settings"], .sa-tab-tag[data-tab="settings"] {
      --sa-page-bg: #F4F6F8; --tag-bg: #E5EBF0; --tag-fg: #364654; --tag-border: rgba(54, 70, 84, 0.24);
    }

    /* Per-tab soft page tint + tag pill palette (dark) */
    body[data-ds-dark-theme] .sa-root[data-tab="overview"], body[data-ds-dark-theme] .sa-tab-tag[data-tab="overview"],
    .sa-root.sa-dark[data-tab="overview"], .sa-root.sa-dark .sa-tab-tag[data-tab="overview"] {
      --sa-page-bg: #11171A; --tag-bg: #182B30; --tag-fg: #74C7D0; --tag-border: rgba(116, 199, 208, 0.34);
    }
    body[data-ds-dark-theme] .sa-root[data-tab="source"], body[data-ds-dark-theme] .sa-tab-tag[data-tab="source"],
    .sa-root.sa-dark[data-tab="source"], .sa-root.sa-dark .sa-tab-tag[data-tab="source"] {
      --sa-page-bg: #12161E; --tag-bg: #1B273A; --tag-fg: #85B4F2; --tag-border: rgba(133, 180, 242, 0.32);
    }
    body[data-ds-dark-theme] .sa-root[data-tab="trigger"], body[data-ds-dark-theme] .sa-tab-tag[data-tab="trigger"],
    .sa-root.sa-dark[data-tab="trigger"], .sa-root.sa-dark .sa-tab-tag[data-tab="trigger"] {
      --sa-page-bg: #1A1611; --tag-bg: #2D2315; --tag-fg: #E5B36A; --tag-border: rgba(229, 179, 106, 0.32);
    }
    body[data-ds-dark-theme] .sa-root[data-tab="eval"], body[data-ds-dark-theme] .sa-tab-tag[data-tab="eval"],
    .sa-root.sa-dark[data-tab="eval"], .sa-root.sa-dark .sa-tab-tag[data-tab="eval"] {
      --sa-page-bg: #16131F; --tag-bg: #251E38; --tag-fg: #B8A3FC; --tag-border: rgba(184, 163, 252, 0.32);
    }
    body[data-ds-dark-theme] .sa-root[data-tab="execution"], body[data-ds-dark-theme] .sa-tab-tag[data-tab="execution"],
    .sa-root.sa-dark[data-tab="execution"], .sa-root.sa-dark .sa-tab-tag[data-tab="execution"] {
      --sa-page-bg: #111915; --tag-bg: #162B20; --tag-fg: #6FCB95; --tag-border: rgba(111, 203, 149, 0.32);
    }
    body[data-ds-dark-theme] .sa-root[data-tab="settings"], body[data-ds-dark-theme] .sa-tab-tag[data-tab="settings"],
    .sa-root.sa-dark[data-tab="settings"], .sa-root.sa-dark .sa-tab-tag[data-tab="settings"] {
      --sa-page-bg: #14171A; --tag-bg: #21272D; --tag-fg: #B9C5CE; --tag-border: rgba(185, 197, 206, 0.28);
    }

    /* Topbar (macOS window drag region) with aligned inner column + tag tabs underneath */
    .sa-topbar {
      border-bottom: 1px solid var(--sa-border); background: var(--sa-surface);
      flex-shrink: 0; -webkit-app-region: drag; user-select: none;
    }
    .sa-topbar-inner {
      width: min(var(--sa-content-width, 100%), calc(100% - 32px)); margin: 0 auto;
      display: flex; flex-direction: column;
    }
    .sa-topbar-row1 {
      min-height: max(46px, var(--dsh-frame-top-clearance, 46px));
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
    }
    .sa-topbar button, .sa-topbar input, .sa-topbar nav, .sa-no-drag { -webkit-app-region: no-drag; }
    .sa-topbar-left { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .sa-brand { display: inline-flex; align-items: center; gap: 7px; font-weight: 600; font-size: 14px; color: var(--sa-fg); white-space: nowrap; }
    .sa-divider-v { width: 1px; height: 16px; background: var(--sa-border); flex-shrink: 0; }
    .sa-tab-tags {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      padding: 2px 0 11px; -webkit-app-region: no-drag;
    }
    .sa-tab-tag {
      height: 28px; padding: 0 11px; border-radius: 999px; font-family: inherit; font-size: 12.5px; font-weight: 500;
      display: inline-flex; align-items: center; gap: 6px; cursor: pointer; white-space: nowrap;
      background: color-mix(in srgb, var(--tag-bg) 55%, var(--sa-surface));
      border: 1px solid color-mix(in srgb, var(--tag-border) 55%, transparent);
      color: var(--sa-fg-2);
      transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
    }
    .sa-tab-tag:hover:not(.active) {
      background: color-mix(in srgb, var(--tag-bg) 82%, var(--sa-surface));
      border-color: var(--tag-border);
      color: var(--sa-fg);
    }
    .sa-tab-tag.active {
      background: var(--tag-bg); border-color: var(--tag-border); color: var(--tag-fg);
      font-weight: 600; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);
    }
    .sa-tab-tag-dot {
      width: 6px; height: 6px; border-radius: 50%; background: var(--tag-fg); flex-shrink: 0;
    }
    .sa-count {
      font-family: var(--sa-mono); font-size: 10.5px; font-weight: 600; padding: 0 6px;
      border-radius: 999px; line-height: 1.5; background: var(--sa-warn-bg); color: var(--sa-warn-fg);
    }
    .sa-topbar-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
    .sa-version-check-btn { display: inline-flex; align-items: center; }
    .sa-version-check-btn[data-check-status='update-available'] { border-color: var(--sa-accent); color: var(--sa-accent); background: var(--sa-accent-soft); }
    .sa-version-check-btn .sa-version-new-badge { margin-left: 6px; padding: 0 6px; border-radius: 999px; font-size: 10.5px; line-height: 16px; background: var(--sa-accent); color: var(--sa-accent-fg); font-family: var(--sa-mono); }

    /* Search */
    .sa-search-wrap { position: relative; width: 210px; }
    .sa-search-input {
      width: 100%; height: 29px; padding: 0 10px; border-radius: 999px;
      border: 1px solid var(--sa-border); background: var(--sa-bg); color: var(--sa-fg);
      font-size: 12px; outline: none;
    }
    .sa-search-input:focus { border-color: var(--sa-accent); background: var(--sa-surface); }
    .sa-search-pop {
      position: absolute; top: calc(100% + 6px); right: 0; width: min(460px, 86vw); max-height: 360px;
      overflow-y: auto; background: var(--sa-elevated); border: 1px solid var(--sa-border);
      border-radius: 12px; box-shadow: var(--sa-shadow-pop); padding: 6px; z-index: 90;
    }
    .sa-search-item {
      width: 100%; text-align: left; border: none; background: transparent; color: var(--sa-fg);
      padding: 7px 9px; border-radius: 8px; cursor: pointer; display: flex; justify-content: space-between; gap: 10px; font-size: 12px;
    }
    .sa-search-item:hover { background: var(--sa-surface-hover); }

    /* Body wrapper scoping scrollport, width handles, composer dock, savebar, and toast */
    .sa-body {
      position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden;
      background: var(--sa-page-bg, var(--sa-bg));
      transition: background-color 0.16s ease;
    }
    .sa-root {
      background: var(--sa-page-bg, var(--sa-bg));
      transition: background-color 0.16s ease;
    }

    /* Symmetric DSH-style drag handles to widen/narrow the shared content axis */
    .sa-width-handle {
      position: absolute; top: 0; bottom: 0; width: 12px; cursor: col-resize; z-index: 40;
      touch-action: none; user-select: none;
    }
    .sa-width-handle[data-side='left'] { right: calc(50% + var(--sa-content-width, 820px) / 2 + 12px); }
    .sa-width-handle[data-side='right'] { left: calc(50% + var(--sa-content-width, 820px) / 2 + 12px); }
    .sa-width-handle::after {
      content: ""; position: absolute; top: 0; bottom: 0; left: 5px; width: 2px; border-radius: 2px;
      background: linear-gradient(
        to bottom,
        transparent calc(var(--sa-handle-y, 50%) - 36px),
        var(--sa-accent) calc(var(--sa-handle-y, 50%) - 8px),
        var(--sa-accent) calc(var(--sa-handle-y, 50%) + 8px),
        transparent calc(var(--sa-handle-y, 50%) + 36px)
      );
      opacity: 0; transition: opacity 0.14s ease; pointer-events: none;
    }
    .sa-width-handle:hover::after,
    .sa-width-handle[data-dragging='true']::after { opacity: 0.72; }
    .sa-width-badge {
      position: absolute; top: 10px; left: 50%; transform: translateX(-50%);
      padding: 4px 11px; border-radius: 999px; font-size: 11.5px; font-weight: 500;
      background: var(--sa-fg); color: var(--sa-bg); box-shadow: var(--sa-shadow-pop);
      pointer-events: none; z-index: 110; white-space: nowrap; font-family: var(--sa-mono);
    }

    /* Scrollable centered column matching DSH width axis */
    .sa-scroll { flex: 1; min-height: 0; overflow-y: auto; scrollbar-gutter: stable; position: relative; }
    .sa-shell {
      width: min(var(--sa-content-width, 100%), calc(100% - 32px)); margin: 0 auto;
      padding: 20px 0 28px; display: flex; flex-direction: column; gap: 22px;
    }

    /* Keep legacy visual helper classes for compatibility */
    .sa-links-svg { position: absolute; inset: 0; pointer-events: none; }
    @keyframes saFlowDash { from { stroke-dashoffset: 24; } to { stroke-dashoffset: 0; } }
    .sa-flow-dash { animation: saFlowDash 1.2s linear infinite; }
    .sa-drawer {
      position: fixed; right: 16px; top: 64px; bottom: 44px; width: min(460px, 92vw);
      background: var(--sa-elevated); border: 1px solid var(--sa-border); border-radius: 12px;
      box-shadow: var(--sa-shadow-pop); padding: 18px; overflow-y: auto; z-index: 80;
    }

    /* Buttons */
    .sa-btn {
      height: 29px; padding: 0 12px; border-radius: 999px; border: 1px solid var(--sa-border);
      background: var(--sa-surface); color: var(--sa-fg); font-family: inherit; font-size: 12px; font-weight: 500;
      cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 5px; white-space: nowrap;
    }
    .sa-btn:hover:not(:disabled) { background: var(--sa-surface-hover); }
    .sa-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .sa-btn-primary { background: var(--sa-accent); color: var(--sa-accent-fg); border-color: transparent; }
    .sa-btn-primary:hover:not(:disabled) { background: var(--sa-accent-hover); }
    .sa-btn-ghost { border-color: transparent; background: transparent; color: var(--sa-fg-2); }
    .sa-btn-ghost:hover:not(:disabled) { background: var(--sa-surface-hover); color: var(--sa-fg); }
    .sa-btn-danger { color: var(--sa-err-fg); border-color: color-mix(in srgb, var(--sa-err-fg) 35%, transparent); background: transparent; }
    .sa-btn-danger:hover:not(:disabled) { background: var(--sa-err-bg); }
    .sa-btn-sm { height: 25px; padding: 0 10px; font-size: 11.5px; }

    /* Sections & Rows */
    .sa-section { display: flex; flex-direction: column; gap: 10px; }
    .sa-section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .sa-section-title { margin: 0; font-size: 13px; font-weight: 600; color: var(--sa-fg); display: inline-flex; align-items: center; gap: 7px; }
    .sa-section-sub { font-size: 12px; color: var(--sa-muted); }

    .sa-task-list { display: flex; flex-direction: column; gap: 10px; }
    .sa-task-card {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 14px;
      padding: 12px 14px; border-radius: 13px; border: 1px solid var(--sa-done-card-border);
      background: var(--sa-done-card-bg); cursor: pointer;
      transition: border-color 0.14s, box-shadow 0.14s;
    }
    .sa-task-card.tone-warn { background: var(--sa-warn-card-bg); border-color: var(--sa-warn-card-border); }
    .sa-task-card.tone-error { background: var(--sa-err-card-bg); border-color: var(--sa-err-card-border); }
    .sa-task-card.tone-review { background: var(--sa-review-card-bg); border-color: var(--sa-review-card-border); }
    .sa-task-card.tone-run { background: var(--sa-run-bg); border-color: var(--sa-run-border); }
    .sa-task-card.tone-done { background: var(--sa-done-card-bg); border-color: var(--sa-done-card-border); }
    .sa-task-card.docked { border-color: var(--sa-accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--sa-accent) 22%, transparent); }
    .sa-task-card:hover { border-color: var(--sa-accent); }

    .sa-row {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 14px;
      padding: 10px 12px; border-radius: 12px; background: var(--sa-surface); border: 1px solid var(--sa-border-l4);
    }
    .sa-row-main { display: flex; align-items: flex-start; gap: 9px; min-width: 0; flex: 1; }
    .sa-row-body { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
    .sa-row-title-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .sa-row-title { font-size: 13px; font-weight: 500; color: var(--sa-fg); }
    .sa-row-key { font-family: var(--sa-mono); font-size: 11.5px; color: var(--sa-muted); }
    .sa-row-desc { font-size: 12px; color: var(--sa-fg-2); line-height: 1.45; word-break: break-word; }
    .sa-row-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; color: var(--sa-muted); }
    .sa-row-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; flex-wrap: wrap; }

    .sa-sublist {
      margin-left: 16px; padding-left: 12px; border-left: 1.5px solid var(--sa-border);
      display: flex; flex-direction: column; gap: 6px; margin-top: 8px;
    }

    /* Dots & Tags */
    .sa-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--sa-muted); flex-shrink: 0; margin-top: 6px; }
    .sa-dot.inline { margin-top: 0; }
    .sa-dot.ok { background: var(--sa-ok-fg); }
    .sa-dot.accent { background: var(--sa-accent); }
    .sa-dot.warn { background: var(--sa-warn-fg); }
    .sa-dot.err { background: var(--sa-err-fg); }

    .sa-tag, .sa-wt-pill {
      display: inline-flex; align-items: center; gap: 4px; height: 20px; padding: 0 7px;
      border-radius: 999px; font-size: 11px; font-weight: 500; white-space: nowrap;
      background: var(--sa-surface-2); color: var(--sa-fg-2);
    }
    .sa-tag.ok { background: var(--sa-ok-bg); color: var(--sa-ok-fg); }
    .sa-tag.accent { background: var(--sa-accent-soft); color: var(--sa-accent); }
    .sa-tag.warn { background: var(--sa-warn-bg); color: var(--sa-warn-fg); }
    .sa-tag.err { background: var(--sa-err-bg); color: var(--sa-err-fg); }
    .sa-tag.purple { background: var(--sa-purple-bg); color: var(--sa-purple-fg); }
    .sa-tag.teal { background: var(--sa-teal-bg); color: var(--sa-teal-fg); }
    .sa-tag.mono { font-family: var(--sa-mono); font-size: 10.5px; }

    .sa-error-box {
      display: flex; flex-direction: column; gap: 6px; padding: 10px 12px;
      border-radius: 10px; background: var(--sa-err-card-bg); border: 1px solid var(--sa-err-card-border);
      min-width: 0; max-width: 100%;
    }
    .sa-error-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; font-weight: 600; color: var(--sa-err-fg); }
    .sa-error-msg {
      font-family: var(--sa-mono); font-size: 11.5px; line-height: 1.5; color: var(--sa-fg);
      white-space: pre-wrap; word-break: break-word; margin: 0;
    }
    .sa-error-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 11px; color: var(--sa-muted); }
    .sa-session-chip {
      display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 8px;
      border-radius: 999px; font-family: var(--sa-mono); font-size: 11px;
      background: var(--sa-surface-2); color: var(--sa-accent); border: 1px solid var(--sa-border);
      cursor: pointer; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .sa-session-chip:hover { border-color: var(--sa-accent); background: var(--sa-accent-soft); }

    .sa-artifact-tags { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; min-width: 0; max-width: 100%; }
    a.sa-artifact-tag {
      text-decoration: none; cursor: pointer; border: 1px solid var(--sa-border); max-width: 100%;
      overflow: hidden; text-overflow: ellipsis; transition: box-shadow 0.12s ease, filter 0.12s ease;
    }
    a.sa-artifact-tag:hover { text-decoration: none; filter: brightness(0.96); box-shadow: 0 0 0 1px currentColor inset; }
    body[data-ds-dark-theme] .sa-root a.sa-artifact-tag:hover { filter: brightness(1.18); }
    .sa-artifact-tag .sa-artifact-status { font-size: 10.5px; opacity: 0.85; font-family: inherit; }

    .sa-pills { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .sa-pill {
      height: 27px; padding: 0 11px; border-radius: 999px; border: 1px solid var(--sa-border);
      background: transparent; color: var(--sa-fg-2); font-size: 12px; font-weight: 500; cursor: pointer;
    }
    .sa-pill.active { background: var(--sa-fg); color: var(--sa-bg); border-color: transparent; }

    .sa-quiet { padding: 10px 12px; font-size: 12.5px; color: var(--sa-muted); display: flex; align-items: center; gap: 8px; }
    .sa-banner {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 10px 14px; border-radius: 12px; background: var(--sa-surface); border: 1px solid var(--sa-border); flex-wrap: wrap;
    }
    .sa-banner.warn { background: var(--sa-warn-bg); border-color: var(--sa-warn-card-border); }

    /* Bottom Composer Dock (direct flex child of .sa-body, aligned with shared axis) */
    .sa-composer-dock {
      flex-shrink: 0; padding: 8px 0 12px; position: relative; z-index: 65; overflow: visible;
    }
    .sa-composer-card {
      width: min(var(--sa-content-width, 100%), calc(100% - 32px)); margin: 0 auto;
      background: var(--sa-cmp-new-bg); border: 1px solid var(--sa-cmp-new-border);
      border-radius: 16px; padding: 12px 14px 10px; display: flex; flex-direction: column; gap: 8px;
      box-shadow: var(--sa-shadow-pop); position: relative;
      transition: padding 0.16s ease, border-radius 0.16s ease, box-shadow 0.16s ease;
    }
    .sa-composer-card.tone-purple { background: var(--sa-cmp-purple-bg); border-color: var(--sa-cmp-purple-border); }
    .sa-composer-card.tone-teal { background: var(--sa-cmp-teal-bg); border-color: var(--sa-cmp-teal-border); }
    .sa-composer-card.tone-warn { background: var(--sa-cmp-warn-bg); border-color: var(--sa-warn-card-border); }
    .sa-composer-card.tone-error { background: var(--sa-cmp-err-bg); border-color: var(--sa-err-card-border); }
    .sa-composer-card.tone-review { background: var(--sa-cmp-review-bg); border-color: var(--sa-review-card-border); }

    .sa-composer-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .sa-composer-controls { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
    .sa-composer-textarea {
      width: 100%; min-height: 48px; max-height: 150px; border: none; background: transparent;
      color: var(--sa-fg); font-family: inherit; font-size: 13px; line-height: 1.5; resize: none; outline: none; padding: 2px;
    }
    .sa-composer-foot {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding-top: 6px; border-top: 1px solid var(--sa-border-l4); flex-wrap: wrap;
    }
    .sa-send-btn {
      height: 28px; padding: 0 13px; border-radius: 999px; border: none;
      background: var(--sa-accent); color: var(--sa-accent-fg); font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .sa-send-btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .sa-composer-card.is-collapsed { padding: 7px 12px; border-radius: 14px; gap: 0; }
    .sa-composer-input-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .sa-composer-input-line .sa-composer-textarea { flex: 1; min-width: 0; }
    .sa-composer-card.is-collapsed .sa-composer-textarea {
      height: 24px; min-height: 24px; max-height: 24px; line-height: 20px; padding: 2px 0;
      white-space: nowrap; overflow: hidden;
    }
    .sa-composer-card.is-collapsed .sa-composer-skills,
    .sa-composer-card.is-collapsed .sa-composer-attachments { padding-top: 6px; }
    .sa-composer-toggle {
      flex-shrink: 0; height: 24px; padding: 0 9px; border-radius: 999px;
      border: 1px solid var(--sa-border); background: var(--sa-surface); color: var(--sa-muted);
      font-family: inherit; font-size: 11px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
    }
    .sa-composer-toggle:hover { background: var(--sa-surface-hover); color: var(--sa-fg); }
    .sa-composer-draft-tag { flex-shrink: 0; }
    @keyframes saComposerReveal { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
    .sa-composer-card.is-expanded .sa-composer-top,
    .sa-composer-card.is-expanded .sa-composer-foot { animation: saComposerReveal 0.16s ease-out; }

    /* Pills & upward popovers inside composer */
    .sa-pop-anchor { position: relative; }
    .sa-cmp-pill {
      height: 26px; padding: 0 10px; border-radius: 999px; border: 1px solid var(--sa-border);
      background: var(--sa-surface); color: var(--sa-fg-2); font-size: 11.5px; cursor: pointer;
      display: inline-flex; align-items: center; gap: 5px; max-width: 260px; white-space: nowrap;
    }
    .sa-cmp-pill:hover { background: var(--sa-surface-hover); color: var(--sa-fg); }
    .sa-cmp-pill strong { color: var(--sa-fg); font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
    .sa-cmp-effort-btn { font-family: var(--sa-mono); font-size: 10.5px; color: var(--sa-muted); }

    .sa-cmp-menu {
      position: absolute; bottom: calc(100% + 8px); left: 0; min-width: 320px; max-height: 320px;
      overflow-y: auto; background: var(--sa-elevated); border: 1px solid var(--sa-border);
      border-radius: 13px; box-shadow: var(--sa-shadow-pop); padding: 8px; z-index: 85;
    }
    .sa-cmp-menu-3col { width: min(560px, 90vw); padding: 0; overflow: hidden; }
    .sa-cmp-cols { display: grid; grid-template-columns: 140px 1fr 124px; min-height: 170px; }
    .sa-cmp-col { padding: 6px; display: flex; flex-direction: column; gap: 2px; max-height: 220px; overflow-y: auto; }
    .sa-cmp-col + .sa-cmp-col { border-left: 1px solid var(--sa-border-l4); }
    .sa-cmp-col-lbl { font-size: 10.5px; color: var(--sa-muted); padding: 3px 8px; font-weight: 500; }
    .sa-cmp-opt {
      border: none; background: transparent; color: var(--sa-fg-2); text-align: left;
      padding: 6px 8px; border-radius: 7px; font-size: 12px; cursor: pointer;
      display: flex; align-items: center; justify-content: space-between; gap: 6px; width: 100%;
    }
    .sa-cmp-opt:hover, .sa-cmp-opt.sa-repo-opt.is-hover {
      background: var(--sa-accent-soft); color: var(--sa-accent); font-weight: 600;
      box-shadow: inset 0 0 0 1px var(--sa-accent);
    }
    .sa-cmp-opt.active { background: var(--sa-accent-soft); color: var(--sa-accent); font-weight: 500; }

    /* Form Controls */
    .sa-input, .sa-select, .sa-textarea {
      border: 1px solid var(--sa-border); background: var(--sa-surface); color: var(--sa-fg);
      border-radius: 8px; padding: 5px 9px; font-family: inherit; font-size: 12.5px; outline: none;
    }
    .sa-input:focus, .sa-select:focus, .sa-textarea:focus { border-color: var(--sa-accent); }
    .sa-inline-num { width: 76px; font-family: var(--sa-mono); text-align: right; }
    .sa-textarea { width: 100%; min-height: 82px; font-family: var(--sa-mono); font-size: 12px; resize: vertical; }
    .sa-field {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 18px;
      padding: 10px 6px; border-bottom: 1px solid var(--sa-border-l4); flex-wrap: wrap;
    }
    .sa-field-stack { flex-direction: column; align-items: stretch; gap: 8px; }
    .sa-field-info { display: flex; flex-direction: column; gap: 2px; max-width: 460px; }
    .sa-field-label { font-size: 13px; font-weight: 500; color: var(--sa-fg); }
    .sa-field-hint { font-size: 11.5px; color: var(--sa-muted); }

    .sa-switch {
      position: relative; width: 36px; height: 20px; border-radius: 999px;
      border: 1px solid var(--sa-border); background: var(--sa-surface-2); cursor: pointer; flex-shrink: 0; padding: 0;
    }
    .sa-switch::after {
      content: ""; position: absolute; left: 2px; top: 2px; width: 14px; height: 14px;
      border-radius: 50%; background: var(--sa-surface); transition: transform 0.14s;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
    }
    .sa-switch.on { background: var(--sa-accent); border-color: transparent; }
    .sa-switch.on::after { transform: translateX(16px); }

    .sa-seg { display: inline-flex; padding: 2px; border-radius: 9px; background: var(--sa-surface-2); gap: 2px; }
    .sa-seg-opt {
      border: none; background: transparent; color: var(--sa-fg-2); font-size: 12px; font-weight: 500;
      padding: 4px 11px; border-radius: 7px; cursor: pointer; white-space: nowrap;
    }
    .sa-seg-opt.active { background: var(--sa-surface); color: var(--sa-fg); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1); }

    /* Subtabs */
    .sa-subtabs { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; border-bottom: 1px solid var(--sa-border-l4); padding-bottom: 8px; }
    .sa-subtab {
      border: none; background: transparent; color: var(--sa-fg-2); font-size: 12.5px; font-weight: 500;
      padding: 5px 11px; border-radius: 999px; cursor: pointer;
    }
    .sa-subtab.active { background: var(--sa-accent-soft); color: var(--sa-accent); }

    /* KV Grid & Pre */
    .sa-kv-grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px 16px;
      padding: 12px 14px; border-radius: 12px; background: var(--sa-surface); border: 1px solid var(--sa-border-l4);
    }
    .sa-kv-k { font-size: 11px; color: var(--sa-muted); display: block; }
    .sa-kv-v { font-size: 12.5px; font-weight: 500; color: var(--sa-fg); word-break: break-all; }
    .sa-pre {
      background: var(--sa-surface-2); padding: 12px; border-radius: 10px;
      font-family: var(--sa-mono); font-size: 11.5px; white-space: pre-wrap; max-height: 360px; overflow: auto; margin: 0;
    }

    /* 30px Permanent Bottom Status Bar */
    .sa-statusbar {
      height: 30px; flex-shrink: 0; background: var(--sa-surface); border-top: 1px solid var(--sa-border);
      display: flex; align-items: center; font-size: 11.5px; color: var(--sa-fg-2); z-index: 70;
    }
    .sa-sb-inner {
      width: min(var(--sa-content-width, 100%), calc(100% - 32px)); margin: 0 auto;
      display: flex; align-items: center; justify-content: space-between; gap: 12px; overflow-x: auto;
    }
    .sa-sb-group { display: inline-flex; align-items: center; gap: 7px; white-space: nowrap; }
    .sa-sb-btn {
      border: none; background: transparent; color: var(--sa-fg-2); padding: 2px 6px; border-radius: 6px;
      font-size: 11.5px; cursor: pointer; display: inline-flex; align-items: center; gap: 4px;
    }
    .sa-sb-btn:hover { background: var(--sa-surface-hover); color: var(--sa-fg); }
    .sa-sb-num { font-family: var(--sa-mono); font-weight: 600; color: var(--sa-fg); }
    .sa-sb-bar { width: 44px; height: 4px; border-radius: 999px; background: var(--sa-surface-2); overflow: hidden; display: inline-block; }
    .sa-sb-fill { height: 100%; background: var(--sa-accent); border-radius: 999px; }

    /* Savebar, Modal, Toast (savebar & toast scoped inside .sa-body) */
    .sa-savebar {
      position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%);
      background: var(--sa-elevated); border: 1px solid var(--sa-border); border-radius: 999px;
      padding: 6px 10px 6px 14px; display: flex; align-items: center; gap: 10px;
      box-shadow: var(--sa-shadow-pop); z-index: 90; font-size: 12px; white-space: nowrap;
    }
    .sa-modal-bd {
      position: fixed; inset: 0; background: rgba(0, 0, 0, 0.38);
      display: flex; align-items: center; justify-content: center; padding: 20px; z-index: 100;
    }
    .sa-modal {
      width: min(620px, 100%); max-height: 82vh; overflow-y: auto; background: var(--sa-elevated);
      border: 1px solid var(--sa-border); border-radius: 14px; box-shadow: var(--sa-shadow-pop);
      padding: 18px 20px; display: flex; flex-direction: column; gap: 12px;
    }
    .sa-toast {
      position: absolute; top: 12px; left: 50%; transform: translateX(-50%);
      background: var(--sa-fg); color: var(--sa-bg); font-size: 12px; font-weight: 500;
      padding: 6px 14px; border-radius: 999px; box-shadow: var(--sa-shadow-pop); z-index: 120; white-space: nowrap;
    }
    .sa-table { width: 100%; border-collapse: collapse; font-size: 12px; }
    .sa-table th, .sa-table td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--sa-border-l4); }
    .sa-table th { color: var(--sa-muted); font-weight: 500; }

    /* Downward searchable combobox popover for GitLab repo mapping */
    .sa-combo-wrap { position: relative; }
    .sa-combo-pop {
      position: absolute; top: calc(100% + 4px); left: 0; min-width: 390px; max-width: min(560px, 88vw);
      max-height: 360px; background: var(--sa-elevated); border: 1px solid var(--sa-border);
      border-radius: 11px; box-shadow: var(--sa-shadow-pop); padding: 0; z-index: 95;
      display: flex; flex-direction: column; overflow: hidden;
    }
    .sa-combo-bar {
      display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
      padding: 7px 10px; border-bottom: 1px solid var(--sa-border-l4);
      background: var(--sa-surface-2); flex-shrink: 0;
    }
    .sa-combo-check-label {
      display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; font-weight: 500;
      color: var(--sa-fg); cursor: pointer; user-select: none;
    }
    .sa-combo-list {
      padding: 6px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; flex: 1; min-height: 0;
    }
    .sa-combo-head {
      font-size: 10.5px; color: var(--sa-muted); padding: 4px 8px 2px; font-weight: 500;
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
    }
    .sa-combo-item {
      border: none; background: transparent; color: var(--sa-fg); text-align: left;
      padding: 7px 9px; border-radius: 8px; cursor: pointer; width: 100%;
      display: flex; align-items: flex-start; gap: 8px; font-family: inherit; font-size: 12px;
    }
    .sa-combo-item:hover { background: var(--sa-surface-hover); }
    .sa-combo-item.checked { background: var(--sa-accent-soft); }
    .sa-combo-item-check { margin-top: 3px; cursor: pointer; flex-shrink: 0; accent-color: var(--sa-accent); }
    .sa-combo-item-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .sa-combo-item-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
    .sa-combo-item-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
    .sa-combo-meta { font-size: 11px; color: var(--sa-muted); word-break: break-all; }
    .sa-combo-empty { padding: 10px 8px; font-size: 11.5px; color: var(--sa-muted); }

    /* Collapsible Live Concentric Orbit Stage (Overview) */
    .sa-live-shell {
      position: relative;
      border-radius: 16px; background: var(--sa-live-bg); border: 1px solid var(--sa-live-border);
      box-shadow: 0 4px 18px rgba(12, 91, 102, 0.06); overflow: hidden; transition: all 0.2s ease;
      width: 100%; max-width: 100%; min-width: 0; container-type: inline-size;
    }
    .sa-live-stage { width: 100%; max-width: 100%; min-width: 0; }
    .sa-live-header {
      min-height: 40px; padding: 8px 14px; display: flex; align-items: center; justify-content: space-between;
      gap: 10px; border-bottom: 1px solid var(--sa-border-l4); flex-wrap: wrap; user-select: none;
    }
    .sa-live-shell.collapsed .sa-live-header { border-bottom-color: transparent; padding: 7px 14px; }
    .sa-live-header-left { display: flex; align-items: center; gap: 9px; min-width: 0; flex-wrap: wrap; }
    .sa-live-title { font-size: 12.5px; font-weight: 600; color: var(--sa-fg); white-space: nowrap; }
    .sa-live-sub { font-size: 11.5px; color: var(--sa-muted); white-space: nowrap; }
    .sa-live-beacon {
      position: relative; width: 8px; height: 8px; border-radius: 50%; background: var(--sa-accent); flex-shrink: 0;
    }
    .sa-live-beacon.idle { background: var(--sa-ok-fg); }
    .sa-live-beacon::after {
      content: ""; position: absolute; inset: -3px; border-radius: 50%;
      border: 1.5px solid var(--sa-accent); opacity: 0; animation: saBeaconPulse 2.1s ease-out infinite;
    }
    .sa-live-beacon.idle::after { border-color: var(--sa-ok-fg); animation-duration: 3.6s; }
    @keyframes saBeaconPulse {
      0% { transform: scale(0.7); opacity: 0.7; }
      100% { transform: scale(1.9); opacity: 0; }
    }
    .sa-mini-pips { display: inline-flex; align-items: center; gap: 4px; }
    .sa-mini-pip { width: 6px; height: 6px; border-radius: 50%; background: var(--sa-surface-2); }
    .sa-mini-pip.routing { background: var(--sa-route); animation: saPipBreath 1.8s ease-in-out infinite; }
    .sa-mini-pip.planning { background: var(--sa-plan); animation: saPipBreath 2.3s ease-in-out infinite; }
    .sa-mini-pip.executing { background: var(--sa-accent); animation: saPipBreath 2s ease-in-out infinite; }
    .sa-mini-pip.review { background: var(--sa-iris); animation: saPipBreath 2.2s ease-in-out infinite; }
    .sa-mini-pip.ask { background: var(--sa-warn-amber); }
    .sa-mini-pip.error { background: var(--sa-err-alert); }
    .sa-mini-pip.done { background: var(--sa-ok-fg); }
    @keyframes saPipBreath {
      0%, 100% { opacity: 0.5; transform: scale(0.92); }
      50% { opacity: 1; transform: scale(1.18); }
    }
    .sa-live-body { position: relative; padding: 10px 12px; }
    .sa-orbit-layout {
      display: grid; grid-template-columns: 320px minmax(0, 1fr); gap: 20px; align-items: start; min-height: 0;
    }
    .sa-orbit-canvas { position: relative; width: 100%; max-width: 320px; aspect-ratio: 296 / 286; height: auto; margin: 0; }
    .sa-orbit-svg { width: 100%; height: 100%; display: block; overflow: visible; }
    @keyframes saHubBreath {
      0%, 100% { transform: scale(0.95); opacity: 0.35; }
      50% { transform: scale(1.08); opacity: 0.72; }
    }
    .sa-orbit-core-glow { transform-origin: 148px 143px; animation: saHubBreath 3.2s ease-in-out infinite; }
    .sa-orbit-sat-body { cursor: pointer; }
    .sa-orbit-spoke-hit { cursor: pointer; }
    .sa-live-focusbar {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 6px 10px; margin-bottom: 10px; border-radius: 9px;
      background: var(--sa-surface); border: 1px solid var(--sa-border-l4);
    }
    .sa-focus-meta {
      display: inline-flex; align-items: center; gap: 7px; min-width: 0; flex: 1; font-size: 12px;
    }
    .sa-group-ratio {
      font-family: var(--sa-mono); font-size: 10.5px; padding: 1px 6px; border-radius: 999px;
      background: var(--sa-surface-2); color: var(--sa-fg-2); flex-shrink: 0; white-space: nowrap;
    }
    .sa-roster-hidden-note {
      font-size: 11px; color: var(--sa-muted); padding: 4px 8px; text-align: center; cursor: pointer;
      border-radius: 8px;
    }
    .sa-roster-hidden-note:hover { background: var(--sa-surface); color: var(--sa-accent); }
    .sa-roster-hidden-note.sa-done-list-toggle {
      width: 100%; background: transparent; border: 1px solid var(--sa-border-l4); font-family: inherit;
    }
    .sa-roster-hidden-note.sa-done-list-toggle:hover { border-color: var(--sa-border); }
    .sa-orbit-legend {
      display: flex; align-items: center; justify-content: center; gap: 10px; flex-wrap: wrap;
      margin-top: 10px; padding-top: 9px; border-top: 1px solid var(--sa-border-l4);
    }
    .sa-lg-item {
      display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--sa-fg-2);
      padding: 2px 8px; border-radius: 999px; cursor: pointer; user-select: none;
      border: 1px solid transparent; transition: all 0.14s ease;
    }
    .sa-lg-item:hover, .sa-lg-item.active {
      background: var(--sa-surface); border-color: var(--sa-border); color: var(--sa-fg);
    }
    .sa-lg-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
    .sa-lg-shape { width: 12px; height: 12px; display: block; flex-shrink: 0; }
    .sa-task-tooltip {
      position: absolute; z-index: 65; pointer-events: none; max-width: 310px; min-width: 200px;
      padding: 9px 11px; border-radius: 10px;
      background: var(--sa-elevated); border: 1px solid var(--sa-border);
      box-shadow: var(--sa-shadow-pop); font-size: 11.5px; color: var(--sa-fg);
      display: flex; flex-direction: column; gap: 5px;
    }
    .sa-tip-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .sa-tip-title { font-weight: 600; font-size: 12px; color: var(--sa-fg); line-height: 1.35; }
    .sa-tip-desc {
      color: var(--sa-fg-2); line-height: 1.45; word-break: break-word;
      display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
    }
    .sa-tip-stats {
      font-family: var(--sa-mono); font-size: 10.5px; color: var(--sa-muted);
      display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
      padding-top: 3px; border-top: 1px solid var(--sa-border-l4);
    }
    .sa-roster { display: flex; flex-direction: column; gap: 6px; height: auto; max-height: 240px; overflow-y: auto; padding-right: 4px; }
    .sa-roster-group { display: flex; flex-direction: column; gap: 4px; flex-shrink: 0; }
    .sa-roster-children {
      display: flex; flex-direction: column; gap: 5px;
      margin-left: 12px; padding-left: 10px;
      border-left: 1.5px dashed var(--sa-border);
    }
    .sa-sub-children {
      display: flex; flex-direction: column; gap: 3px;
      margin-left: 14px; padding-left: 9px; margin-top: 3px;
      border-left: 1px dotted var(--sa-border);
    }
    .sa-sub-row {
      min-height: 25px; padding: 2px 8px; border-radius: 7px;
      background: var(--sa-surface); border: 1px solid var(--sa-border-l4);
      display: flex; align-items: center; justify-content: space-between;
      gap: 6px; cursor: pointer; font-size: 11px;
      transition: border-color 0.14s, background 0.14s, opacity 0.14s;
    }
    .sa-sub-row:hover, .sa-sub-row.hot { border-color: var(--sa-accent); background: var(--sa-accent-soft); }
    .sa-sub-row.dim { opacity: 0.28; }
    .sa-role-tag {
      font-family: var(--sa-mono); font-size: 9.5px; font-weight: 600;
      padding: 0 5px; border-radius: 4px; flex-shrink: 0; line-height: 1.5;
    }
    .sa-role-tag.lead { background: var(--sa-accent-soft); color: var(--sa-accent); }
    .sa-role-tag.worker { background: var(--sa-surface-2); color: var(--sa-fg-2); border: 1px solid var(--sa-border); }
    .sa-sub-pill {
      font-family: var(--sa-mono); font-size: 10px; font-weight: 500;
      padding: 1px 6px; border-radius: 999px; flex-shrink: 0; cursor: pointer;
      background: var(--sa-surface-2); color: var(--sa-fg-2); border: 1px solid var(--sa-border);
      white-space: nowrap;
    }
    .sa-sub-pill:hover { border-color: var(--sa-accent); color: var(--sa-accent); }
    .sa-sub-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; display: inline-block; }
    .sa-roster-row.expanded {
      border-color: var(--sa-accent);
      background: color-mix(in srgb, var(--sa-accent-soft) 65%, var(--sa-surface));
    }
    .sa-roster-row {
      min-height: 34px; padding: 0 11px; border-radius: 10px; background: var(--sa-surface);
      border: 1px solid var(--sa-border-l4); display: flex; align-items: center; justify-content: space-between;
      gap: 8px; cursor: pointer; transition: border-color 0.15s, background 0.15s, transform 0.14s, opacity 0.16s;
    }
    .sa-roster-row:hover, .sa-roster-row.hot {
      border-color: var(--sa-accent); background: var(--sa-accent-soft); transform: translateX(3px);
    }
    .sa-roster-row.planning:hover, .sa-roster-row.planning.hot { border-color: var(--sa-plan); background: var(--sa-plan-soft); }
    .sa-roster-row.review:hover, .sa-roster-row.review.hot { border-color: var(--sa-iris); background: var(--sa-iris-soft); }
    .sa-roster-row.ask:hover, .sa-roster-row.ask.hot { border-color: var(--sa-warn-amber); background: var(--sa-warn-bg); }
    .sa-roster-row.error:hover, .sa-roster-row.error.hot { border-color: var(--sa-err-alert); background: var(--sa-err-bg); }
    .sa-roster-row.done, .sa-roster-row.done:hover, .sa-roster-row.done.hot {
      border-color: var(--sa-border-l4); background: var(--sa-surface-2); opacity: 0.8;
    }
    .sa-roster-row.done:hover, .sa-roster-row.done.hot { border-color: var(--sa-border); }
    .sa-roster-row.done .sa-roster-repo, .sa-roster-row.done .sa-meta-time { color: var(--sa-muted); font-weight: 400; }
    .sa-roster-row.dim { opacity: 0.28; }
    .sa-roster-row.error-alert {
      border-color: var(--sa-err-border);
      background: color-mix(in srgb, var(--sa-err-bg) 55%, var(--sa-surface));
      animation: saRowFlashErr 1.05s ease-in-out infinite;
    }
    .sa-roster-row.flashing:not(.error-alert) { animation: saRowFlash 0.9s ease-in-out infinite; }
    @keyframes saRowFlash {
      0%, 100% { box-shadow: 0 0 0 0 transparent; }
      50% { box-shadow: 0 0 0 3px var(--sa-accent-glow); border-color: var(--sa-accent); }
    }
    @keyframes saRowFlashErr {
      0%, 100% { box-shadow: 0 0 0 0 transparent; border-color: var(--sa-err-border); }
      50% { box-shadow: 0 0 0 3px rgba(201, 53, 63, 0.28); border-color: var(--sa-err-alert); }
    }
    .sa-roster-left { display: inline-flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
    .sa-state-bracket {
      font-family: var(--sa-mono); font-size: 10.5px; font-weight: 600; flex-shrink: 0;
      padding: 1px 5px; border-radius: 5px; line-height: 1.35;
      background: var(--sa-accent-soft); color: var(--sa-accent);
    }
    .sa-state-bracket.routing { background: var(--sa-accent-soft); color: var(--sa-route); }
    .sa-state-bracket.planning { background: var(--sa-plan-soft); color: var(--sa-plan); }
    .sa-state-bracket.review { background: var(--sa-iris-soft); color: var(--sa-iris); }
    .sa-state-bracket.ask { background: var(--sa-warn-bg); color: var(--sa-warn-fg); }
    .sa-state-bracket.error { background: var(--sa-err-bg); color: var(--sa-err-alert); }
    .sa-state-bracket.done { background: var(--sa-surface-2); color: var(--sa-muted); }
    .sa-roster-repo { font-size: 12px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sa-roster-right { display: inline-flex; align-items: center; gap: 8px; flex-shrink: 0; font-size: 11px; color: var(--sa-muted); }
    .sa-meta-step { font-family: var(--sa-mono); font-size: 10.5px; color: var(--sa-fg-2); white-space: nowrap; }
    .sa-meta-time { font-family: var(--sa-mono); font-size: 10.5px; color: var(--sa-muted); min-width: 24px; text-align: right; white-space: nowrap; }
    .sa-idle-serene {
      height: 132px; display: flex; flex-direction: column; align-items: center; justify-content: center;
      gap: 10px; color: var(--sa-muted); font-size: 12.5px;
    }
    .sa-serene-ring {
      width: 52px; height: 52px; border-radius: 50%;
      background: radial-gradient(circle, var(--sa-ok-bg) 0%, transparent 72%);
      display: flex; align-items: center; justify-content: center; position: relative;
    }
    .sa-serene-ring::after {
      content: ""; position: absolute; inset: 4px; border-radius: 50%;
      border: 1.5px solid var(--sa-ok-fg); opacity: 0.45; animation: saBeaconPulse 3.6s ease-out infinite;
    }
    @media (max-width: 720px) {
      .sa-orbit-layout { grid-template-columns: minmax(0, 1fr); }
      .sa-orbit-canvas { margin: 0 auto; }
    }
    @container (max-width: 820px) {
      .sa-orbit-layout { grid-template-columns: minmax(0, 1fr); }
      .sa-orbit-canvas { margin: 0 auto; }
    }
    @media (prefers-reduced-motion: reduce) {
      .sa-live-beacon::after, .sa-mini-pip, .sa-orbit-core-glow, .sa-roster-row, .sa-serene-ring::after, .sa-issue-progress-bar, .sa-spin-dot,
      .sa-composer-card, .sa-composer-card .sa-composer-top, .sa-composer-card .sa-composer-foot {
        animation: none !important; transition: none !important;
      }
    }
    /* Acceptance Workbench, Proof-It-Works soft gate & Safe Markdown */
    .sa-verdict {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
      border: 1px solid transparent; white-space: nowrap;
    }
    .sa-verdict.pass { background: var(--sa-ok-bg); color: var(--sa-ok-fg); border-color: var(--sa-ok-border); }
    .sa-verdict.attention { background: var(--sa-warn-bg); color: var(--sa-warn-fg); border-color: var(--sa-warn-border); }
    .sa-verdict.missing, .sa-verdict.fail { background: var(--sa-err-bg); color: var(--sa-err-fg); border-color: var(--sa-err-border); }
    .sa-proof-box {
      border: 1px solid var(--sa-border-l4); border-radius: 12px;
      background: var(--sa-surface); padding: 12px 14px;
      display: flex; flex-direction: column; gap: 10px;
    }
    .sa-proof-box.warn { border-color: var(--sa-warn-border); background: color-mix(in srgb, var(--sa-warn-bg) 42%, var(--sa-surface)); }
    .sa-proof-box.danger { border-color: var(--sa-err-border); background: color-mix(in srgb, var(--sa-err-bg) 42%, var(--sa-surface)); }
    .sa-proof-box.ok { border-color: var(--sa-ok-border); background: color-mix(in srgb, var(--sa-ok-bg) 32%, var(--sa-surface)); }
    .sa-proof-meta { display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 12px; color: var(--sa-fg-2); }
    .sa-proof-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .sa-proof-chip {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 4px 10px; border-radius: 8px; font-size: 11.5px;
      font-family: var(--sa-mono); cursor: pointer;
      border: 1px solid var(--sa-border); background: var(--sa-surface-2); color: var(--sa-fg);
      transition: border-color 0.14s, background 0.14s;
    }
    .sa-proof-chip:hover, .sa-proof-chip.active {
      border-color: var(--sa-accent); background: var(--sa-accent-soft); color: var(--sa-accent);
    }
    .sa-proof-viewer {
      border: 1px solid var(--sa-border); border-radius: 10px;
      background: var(--sa-surface-2); padding: 12px; max-height: 460px; overflow: auto;
    }
    .sa-proof-img { max-width: 100%; border-radius: 8px; border: 1px solid var(--sa-border); display: block; }
    .sa-report-card {
      border: 1px solid var(--sa-border-l4); border-radius: 12px;
      background: var(--sa-surface); overflow: hidden;
    }
    .sa-report-head {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 10px 14px; border-bottom: 1px solid var(--sa-border-l4);
      background: var(--sa-surface-2);
    }
    .sa-report-body { padding: 14px 16px; }
    .sa-md { font-size: 13.5px; line-height: 1.65; color: var(--sa-fg); word-break: break-word; }
    .sa-md > :first-child { margin-top: 0; }
    .sa-md > :last-child { margin-bottom: 0; }
    .sa-md h1 { font-size: 18px; font-weight: 700; margin: 16px 0 8px; padding-bottom: 4px; border-bottom: 1px solid var(--sa-border-l4); }
    .sa-md h2 { font-size: 15.5px; font-weight: 650; margin: 14px 0 6px; }
    .sa-md h3 { font-size: 14px; font-weight: 650; margin: 12px 0 5px; }
    .sa-md h4 { font-size: 13px; font-weight: 600; margin: 10px 0 4px; color: var(--sa-fg-2); }
    .sa-md p { margin: 6px 0; }
    .sa-md ul, .sa-md ol { margin: 6px 0; padding-left: 20px; }
    .sa-md li { margin: 3px 0; }
    .sa-md blockquote {
      margin: 8px 0; padding: 6px 12px; border-left: 3px solid var(--sa-accent);
      background: var(--sa-surface-2); color: var(--sa-fg-2); border-radius: 0 6px 6px 0;
    }
    .sa-md hr { border: 0; border-top: 1px solid var(--sa-border-l4); margin: 12px 0; }
    .sa-md code {
      font-family: var(--sa-mono); font-size: 12px; padding: 1px 5px; border-radius: 5px;
      background: var(--sa-surface-2); border: 1px solid var(--sa-border-l4); color: var(--sa-fg);
    }
    .sa-md-pre {
      margin: 8px 0; padding: 10px 12px; border-radius: 8px; overflow-x: auto;
      background: var(--sa-surface-2); border: 1px solid var(--sa-border-l4);
      font-family: var(--sa-mono); font-size: 12px; line-height: 1.5; white-space: pre;
    }
    .sa-md-pre code { padding: 0; border: 0; background: transparent; font-size: inherit; }
    .sa-md-table-wrap { width: 100%; overflow-x: auto; margin: 8px 0; border: 1px solid var(--sa-border-l4); border-radius: 8px; }
    .sa-md-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    .sa-md-table th, .sa-md-table td { padding: 7px 10px; border-bottom: 1px solid var(--sa-border-l4); text-align: left; vertical-align: top; }
    .sa-md-table th { background: var(--sa-surface-2); font-weight: 600; color: var(--sa-fg); white-space: nowrap; }
    .sa-md-table tr:last-child td { border-bottom: 0; }
    .sa-md-link { color: var(--sa-accent); text-decoration: none; font-weight: 500; cursor: pointer; }
    .sa-md-link:hover { text-decoration: underline; }
    .sa-md-link-btn {
      display: inline-flex; align-items: center; gap: 3px;
      padding: 1px 7px; border-radius: 6px; font-size: 11.5px; font-weight: 600;
      border: 1px solid var(--sa-accent-border, var(--sa-border));
      background: var(--sa-accent-soft); color: var(--sa-accent); cursor: pointer;
    }
    .sa-md-link-btn:hover { background: var(--sa-accent); color: #FFFFFF; }
    .sa-md-file-chip {
      display: inline-flex; align-items: center; gap: 4px; max-width: 100%;
      padding: 1px 7px; margin: 1px 2px; border-radius: 6px;
      font-size: 12px; font-weight: 500; line-height: 1.45; vertical-align: baseline;
      border: 1px solid var(--sa-border); background: var(--sa-surface-2); color: var(--sa-accent);
      cursor: pointer; transition: border-color 0.14s, background 0.14s;
      text-align: left; word-break: break-all;
    }
    .sa-md-file-chip:hover { border-color: var(--sa-accent); background: var(--sa-accent-soft); }
    .sa-md-file-chip.kind-html { border-color: var(--sa-ok-border, var(--sa-border)); color: var(--sa-ok-fg, var(--sa-accent)); }
    .sa-md-file-chip.kind-html:hover { background: var(--sa-ok-bg, var(--sa-accent-soft)); }
    .sa-md-file-chip.is-code { font-family: var(--sa-mono); font-size: 11.5px; padding: 0 6px; }
    .sa-md-file-icon { font-size: 11.5px; flex-shrink: 0; opacity: 0.9; }
    .sa-md-file-badge {
      font-family: var(--sa-mono); font-size: 9.5px; font-weight: 700; letter-spacing: 0.02em;
      padding: 0 4px; border-radius: 4px; line-height: 1.45; flex-shrink: 0;
      background: var(--sa-surface); border: 1px solid var(--sa-border-l4); color: var(--sa-fg-2);
    }
    .sa-md-gallery {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 10px; margin: 10px 0;
    }
    .sa-md-gallery.is-single { grid-template-columns: minmax(0, 1fr); }
    .sa-md-figure {
      margin: 0; border: 1px solid var(--sa-border-l4); border-radius: 10px;
      background: var(--sa-surface-2); overflow: hidden;
      display: flex; flex-direction: column;
    }
    .sa-md-figure.is-inline { margin: 8px 0; max-width: 100%; }
    .sa-md-img-btn {
      position: relative; display: flex; align-items: center; justify-content: center;
      width: 100%; padding: 6px; border: 0; background: var(--sa-surface-2);
      cursor: zoom-in; overflow: hidden;
    }
    .sa-md-img-btn:hover .sa-md-img-zoom-hint { opacity: 1; }
    .sa-md-img {
      display: block; max-width: 100%; max-height: 360px; width: auto; height: auto;
      object-fit: contain; border-radius: 6px;
    }
    .sa-md-gallery.is-single .sa-md-img { max-height: 460px; }
    .sa-md-img-zoom-hint {
      position: absolute; right: 10px; bottom: 10px;
      padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 500;
      background: rgba(15, 23, 42, 0.72); color: #FFFFFF;
      opacity: 0; transition: opacity 0.15s; pointer-events: none;
    }
    .sa-md-figcaption {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 6px 10px; border-top: 1px solid var(--sa-border-l4);
      background: var(--sa-surface); font-size: 11.5px; color: var(--sa-fg-2);
    }
    .sa-md-figcaption-alt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sa-md-figcaption-name {
      flex-shrink: 0; border: 0; background: transparent; padding: 0;
      font-family: var(--sa-mono); font-size: 11px; color: var(--sa-accent); cursor: pointer;
    }
    .sa-md-figcaption-name:hover { text-decoration: underline; }
    .sa-md-img-placeholder {
      padding: 18px 12px; font-size: 12px; color: var(--sa-muted);
      border: 1px dashed var(--sa-border); border-radius: 10px;
      background: var(--sa-surface-2); text-align: center;
    }
    .sa-md-img-error {
      padding: 10px 12px; border-radius: 10px; font-size: 12px;
      border: 1px solid var(--sa-err-border); background: var(--sa-err-bg); color: var(--sa-err-fg);
      display: flex; flex-direction: column; gap: 6px;
    }
    .sa-md-img-error-path { font-family: var(--sa-mono); font-size: 11px; color: var(--sa-fg-2); word-break: break-all; }
    .sa-preview-modal {
      width: min(980px, 94vw); max-height: 90vh; padding: 0; overflow: hidden;
      background: var(--sa-elevated); border: 1px solid var(--sa-border); border-radius: 14px;
      box-shadow: var(--sa-shadow-pop); display: flex; flex-direction: column;
    }
    .sa-preview-modal.is-wide { width: min(1220px, 95vw); height: min(88vh, 900px); }
    .sa-preview-head {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 10px 14px; border-bottom: 1px solid var(--sa-border-l4);
      background: var(--sa-surface-2); flex-shrink: 0;
    }
    .sa-preview-title-wrap { min-width: 0; flex: 1 1 260px; display: flex; flex-direction: column; gap: 2px; }
    .sa-preview-title-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .sa-preview-path {
      font-family: var(--sa-mono); font-size: 11px; color: var(--sa-muted);
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .sa-preview-body {
      flex: 1 1 auto; min-height: 220px; overflow: auto;
      padding: 14px 16px; background: var(--sa-surface);
    }
    .sa-preview-body.is-iframe { padding: 0; overflow: hidden; display: flex; background: #FFFFFF; }
    .sa-preview-body.is-image {
      display: flex; align-items: flex-start; justify-content: center;
      background: var(--sa-surface-2); padding: 16px;
    }
    .sa-preview-iframe { width: 100%; height: 100%; border: 0; background: #FFFFFF; flex: 1 1 auto; }
    .sa-preview-img {
      display: block; max-width: 100%; max-height: calc(88vh - 110px);
      width: auto; height: auto; object-fit: contain; border-radius: 6px;
      cursor: zoom-in; box-shadow: var(--sa-shadow-pop);
    }
    .sa-preview-img.is-full { max-width: none; max-height: none; cursor: zoom-out; }
    .sa-preview-code { margin: 0; max-height: calc(88vh - 120px); overflow: auto; }
    .sa-preview-binary {
      padding: 28px 18px; display: flex; flex-direction: column; align-items: center; gap: 12px;
      text-align: center; color: var(--sa-fg-2);
    }
    .sa-subreport-card {
      border: 1px solid var(--sa-border-l4); border-radius: 10px;
      background: var(--sa-surface); overflow: hidden;
    }
    .sa-subreport-head {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 9px 12px; cursor: pointer;
    }
    .sa-subreport-head:hover { background: var(--sa-surface-2); }
    .sa-subreport-body { border-top: 1px solid var(--sa-border-l4); padding: 12px 14px; background: var(--sa-surface); }
    .sa-qa-thread { display: flex; flex-direction: column; gap: 10px; }
    .sa-qa-msg {
      padding: 10px 13px; border-radius: 10px;
      border: 1px solid var(--sa-border-l4); background: var(--sa-surface);
    }
    .sa-qa-msg.user {
      background: var(--sa-accent-soft); border-color: var(--sa-border);
      align-self: flex-end; max-width: 88%; font-size: 13px; color: var(--sa-fg);
    }
    .sa-qa-msg.assistant { background: var(--sa-surface); width: 100%; }
    .sa-qa-msg.dispatch { background: var(--sa-warn-soft); border-color: var(--sa-warn-border); }
    .sa-qa-msg.result { background: var(--sa-ok-bg); border-color: var(--sa-ok-border); }
    .sa-qa-user-meta {
      font-size: 11px; color: var(--sa-muted); margin-bottom: 4px;
      display: flex; align-items: center; justify-content: flex-end; gap: 6px;
    }
    .sa-qa-meta { font-size: 11px; color: var(--sa-muted); margin-bottom: 5px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .sa-level-bar {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      padding: 7px 12px; border-radius: 10px;
      border: 1px solid var(--sa-border-l4); background: var(--sa-surface-2);
      font-size: 12px; color: var(--sa-fg-2);
    }
    .sa-level-crumb {
      border: 0; background: transparent; padding: 0; cursor: pointer;
      color: var(--sa-accent); font-size: 12px; font-weight: 500;
    }
    .sa-level-crumb:hover { text-decoration: underline; }
    .sa-level-badge {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 2px 8px; border-radius: 999px; font-size: 10.5px; font-weight: 700;
      letter-spacing: 0.02em; white-space: nowrap;
    }
    .sa-level-badge.issue {
      background: var(--sa-accent-soft); color: var(--sa-accent); border: 1px solid var(--sa-border);
    }
    .sa-level-badge.task {
      background: var(--sa-warn-soft); color: var(--sa-warn-fg); border: 1px solid var(--sa-warn-border);
    }
    .sa-issue-sub-banner {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 9px 12px; border-radius: 10px;
      border: 1px solid var(--sa-warn-border); background: var(--sa-warn-soft);
      font-size: 12.5px; color: var(--sa-warn-fg);
    }
    @keyframes saProgressSweep {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(300%); }
    }
    @keyframes saSpin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
    .sa-issue-progress {
      display: flex; flex-direction: column; gap: 8px;
      padding: 11px 13px; border-radius: 10px;
      border: 1px solid var(--sa-border); background: var(--sa-accent-soft);
    }
    .sa-issue-progress-head {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      font-size: 12.5px; color: var(--sa-fg);
    }
    .sa-spin-dot {
      width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0;
      border: 2px solid var(--sa-border); border-top-color: var(--sa-accent);
      animation: saSpin 0.85s linear infinite;
    }
    .sa-issue-progress-track {
      position: relative; height: 4px; width: 100%; border-radius: 999px;
      overflow: hidden; background: var(--sa-surface);
    }
    .sa-issue-progress-bar {
      position: absolute; inset: 0 auto 0 0; width: 38%; border-radius: 999px;
      background: linear-gradient(90deg, transparent, var(--sa-accent), transparent);
      animation: saProgressSweep 1.35s ease-in-out infinite;
    }
    .sa-qa-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .sa-qa-chip {
      font-size: 11px; padding: 2px 8px; border-radius: 999px;
      border: 1px solid var(--sa-border); background: var(--sa-surface-2); color: var(--sa-fg-2);
      cursor: pointer; transition: all 0.14s ease;
    }
    .sa-qa-chip:hover { border-color: var(--sa-accent); color: var(--sa-accent); background: var(--sa-accent-soft); }
    .sa-mode-seg {
      display: inline-flex; padding: 2px; border-radius: 8px;
      background: var(--sa-surface-2); border: 1px solid var(--sa-border-l4); gap: 2px;
    }
    .sa-mode-btn {
      border: 0; background: transparent; color: var(--sa-fg-2);
      font-size: 11.5px; font-weight: 500; padding: 3px 9px; border-radius: 6px; cursor: pointer;
    }
    .sa-mode-btn.active {
      background: var(--sa-surface); color: var(--sa-accent); font-weight: 600;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
    }

    /* Overview: attention queue + live execution orbit dual panel */
    .sa-overview-panels {
      display: grid; grid-template-columns: minmax(0, 1fr);
      gap: 14px; align-items: start; width: 100%; max-width: 100%; min-width: 0;
    }
    .sa-needs-panel {
      display: flex; flex-direction: column; gap: 10px; width: 100%; max-width: 100%; min-width: 0; min-height: 0;
      padding: 12px; border: 1px solid var(--sa-border); border-radius: 14px;
      background: var(--sa-surface); box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
    }
    .sa-needs-list {
      display: flex; flex-direction: column; gap: 8px; overflow-y: auto; overscroll-behavior: contain; padding-right: 5px;
      scrollbar-width: thin; scrollbar-color: var(--sa-border) transparent;
    }
    .sa-needs-list::-webkit-scrollbar { width: 6px; }
    .sa-needs-list::-webkit-scrollbar-thumb {
      background: var(--sa-border); border-radius: 999px;
    }
    .sa-needs-list .sa-task-card { flex-shrink: 0; }
    .sa-issue-question-card {
      display: flex; flex-direction: column; gap: 12px; padding: 16px; border-radius: 12px;
      border: 1px solid var(--sa-border); background: var(--sa-surface); color: var(--sa-fg); box-sizing: border-box;
    }
    .sa-q-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .sa-q-badge {
      display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 6px;
      background: var(--sa-surface-2); color: var(--sa-fg-2); font-size: 12px; font-weight: 500; line-height: 18px;
    }
    .sa-q-meta { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; color: var(--sa-muted); font-size: 12px; line-height: 18px; }
    .sa-q-dots { display: inline-flex; align-items: center; gap: 5px; }
    .sa-q-dot {
      width: 7px; height: 7px; padding: 0; border-radius: 999px; border: 0; cursor: pointer;
      background: var(--sa-border); transition: background-color 120ms ease, transform 120ms ease;
    }
    .sa-q-dot.answered { background: var(--sa-accent); opacity: 0.55; }
    .sa-q-dot.active { background: var(--sa-accent); opacity: 1; transform: scale(1.25); }
    .sa-q-question { font-size: 14px; line-height: 1.5; font-weight: 600; color: var(--sa-fg); white-space: pre-wrap; overflow-wrap: anywhere; }
    .sa-q-detail { font-size: 13px; line-height: 20px; color: var(--sa-fg-2); overflow-wrap: anywhere; }
    .sa-q-detail .sa-md { font-size: 13px; line-height: 20px; color: var(--sa-fg-2); }
    .sa-q-detail .sa-md > :first-child { margin-top: 0; }
    .sa-q-detail .sa-md > :last-child { margin-bottom: 0; }
    .sa-q-options { display: flex; flex-direction: column; gap: 8px; }
    .sa-q-option {
      width: 100%; box-sizing: border-box; display: flex; align-items: flex-start; gap: 10px;
      padding: 10px 12px; border-radius: 10px; border: 1px solid var(--sa-border);
      background: var(--sa-surface); color: var(--sa-fg); text-align: left; cursor: pointer;
      font-family: inherit; font-size: 13.5px; line-height: 20px;
      transition: background-color 120ms ease, border-color 120ms ease;
    }
    .sa-q-option:hover:not(:disabled) { background: var(--sa-surface-2); }
    .sa-q-option:disabled { cursor: default; opacity: 0.7; }
    .sa-q-option-selected { border-color: var(--sa-accent); background: var(--sa-accent-soft); }
    .sa-q-option-selected:hover:not(:disabled) { background: var(--sa-accent-soft); }
    .sa-q-indicator {
      display: grid; place-items: center; flex: 0 0 18px; width: 18px; height: 18px; margin-top: 1px;
      border: 1px solid var(--sa-border); border-radius: 999px;
      background: var(--sa-surface); color: var(--sa-accent-fg); font-size: 11px; line-height: 1; font-weight: 700;
      box-sizing: border-box;
    }
    .sa-q-indicator.multi { border-radius: 5px; }
    .sa-q-option-selected .sa-q-indicator { border-color: var(--sa-accent); background: var(--sa-accent); color: var(--sa-accent-fg); }
    .sa-q-option-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
    .sa-q-option-label { font-size: 13.5px; line-height: 20px; font-weight: 500; color: var(--sa-fg); }
    .sa-q-option-desc { display: block; font-size: 13px; line-height: 20px; color: var(--sa-muted); overflow-wrap: anywhere; white-space: pre-wrap; }
    .sa-q-custom { display: flex; flex-direction: column; gap: 4px; }
    .sa-q-custom-label { font-size: 12px; line-height: 18px; color: var(--sa-muted); font-weight: 500; }
    .sa-q-custom-input {
      width: 100%; box-sizing: border-box; resize: vertical; min-height: 56px; padding: 8px 10px;
      border: 1px solid var(--sa-border); border-radius: 8px; background: var(--sa-surface);
      color: var(--sa-fg); font-family: inherit; font-size: 13px; line-height: 20px;
    }
    .sa-q-custom-input:focus { outline: none; border-color: var(--sa-accent); }
    .sa-q-custom-input::placeholder { color: var(--sa-muted); }
    .sa-q-footer {
      display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
      padding-top: 12px; border-top: 1px solid var(--sa-border-l4);
    }
    .sa-q-footer-actions { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-left: auto; }
    .sa-q-skipped { font-size: 12px; line-height: 18px; color: var(--sa-muted); }
    .sa-issue-session-chip {
      display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px;
      border: 1px solid var(--sa-border); background: var(--sa-surface); color: var(--sa-fg-2);
      font-size: 11px; cursor: pointer; font-family: inherit;
    }
    .sa-issue-session-chip:hover { border-color: var(--sa-accent); color: var(--sa-accent); background: var(--sa-accent-soft); }
    .sa-issue-session-chip.pending { border-color: var(--sa-warn-amber); color: var(--sa-warn-fg); background: var(--sa-warn-bg); }
    .sa-issue-session-chip.running { border-color: var(--sa-accent); color: var(--sa-accent); background: var(--sa-accent-soft); }

    /* Sources: compact segmented GitHub / GitLab page */
    .sa-src-page { gap: 10px; }
    .sa-src-head-tags { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .sa-src-tabs { align-self: flex-start; }
    .sa-src-card {
      display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;
      border: 1px solid var(--sa-border); border-radius: 12px;
      background: var(--sa-surface); box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
    }
    .sa-src-status-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .sa-src-provider-title { font-size: 13px; }
    .sa-src-field-row { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
    .sa-src-label { font-size: 11.5px; color: var(--sa-fg-2); font-weight: 600; flex: 0 0 108px; white-space: nowrap; }
    .sa-src-field-row > .sa-input { flex: 1 1 260px; min-width: 180px; height: 28px; font-size: 12px; }
    .sa-src-token-wrap { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; flex: 1 1 auto; min-width: 0; }
    .sa-src-token-hint { margin-top: -4px; }
    .sa-src-token-hint > .sa-field-hint { flex: 1 1 260px; min-width: 0; }
    .sa-src-grid2 {
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px 10px;
    }
    .sa-src-mini-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
    .sa-src-mini-field .sa-label, .sa-src-mini-field .sa-src-label { flex: none; }
    .sa-src-mini-field .sa-input { width: 100%; height: 26px; font-size: 11.5px; }
    .sa-src-fold { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
    .sa-src-fold-btn { padding: 0 4px; height: 22px; font-size: 11.5px; }
    .sa-src-advanced {
      display: flex; flex-direction: column; gap: 8px; width: 100%; padding: 8px 10px;
      border: 1px solid var(--sa-border-l4); border-radius: 9px; background: var(--sa-surface-2);
    }
    .sa-src-switches { display: flex; flex-wrap: wrap; gap: 6px 14px; }
    .sa-src-switch-item { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--sa-fg-2); }
    .sa-src-repo-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-top: 2px; }
    .sa-src-repo-list {
      display: flex; flex-direction: column; gap: 4px; max-height: 200px; overflow-y: auto;
      overscroll-behavior: contain; border: 1px solid var(--sa-border-l4); border-radius: 9px;
      padding: 4px 6px; background: var(--sa-surface-2);
    }
    .sa-src-repo-row {
      display: flex; align-items: center; gap: 7px; min-height: 26px; padding: 2px 4px;
      border-radius: 6px; font-size: 11.5px; flex-wrap: wrap;
    }
    .sa-src-repo-row:hover { background: var(--sa-surface-hover, var(--sa-surface)); }
    .sa-src-repo-name { font-weight: 600; max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sa-src-repo-path { color: var(--sa-fg-2); max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
    .sa-src-repo-meta { color: var(--sa-muted); font-size: 11px; white-space: nowrap; }
    .sa-src-repo-row .sa-row-actions { margin-left: auto; gap: 4px; }
    .sa-src-repo-row .sa-btn-sm { height: 22px; padding: 0 7px; font-size: 11px; }
    .sa-src-manager {
      display: flex; flex-direction: column; gap: 7px; padding: 8px 10px;
      border: 1px solid var(--sa-border-l4); border-radius: 9px; background: var(--sa-surface-2);
    }
    .sa-src-manager .sa-field-label { font-size: 12px; }
    .sa-src-manager .sa-input { height: 26px; font-size: 11.5px; }
    .sa-src-manager .sa-field-hint { font-size: 11px; }
    .sa-src-manager-remote { display: flex; align-items: flex-end; gap: 6px; flex-wrap: wrap; }
    .sa-src-add-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .sa-src-add-row > .sa-input:first-child { flex: 1 1 180px; min-width: 130px; }
    .sa-src-add-row > .sa-input.sa-mono { flex: 1 1 200px; min-width: 140px; }
    .sa-src-search-list { display: flex; flex-wrap: wrap; gap: 5px; }
    .sa-src-filtered { display: flex; flex-direction: column; gap: 4px; width: 100%; }
    .sa-src-filtered-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; padding: 3px 4px; }
    @container (max-width: 720px) {
      .sa-src-grid2 { grid-template-columns: minmax(0, 1fr); }
    }
    @media (max-width: 640px) {
      .sa-src-grid2 { grid-template-columns: minmax(0, 1fr); }
      .sa-src-label { flex-basis: 70px; white-space: normal; }
    }

    /* Composer skill picker + chips */
    .sa-skill-menu {
      position: absolute; bottom: calc(100% + 6px); left: 0; right: 0; z-index: 130;
      max-height: 240px; overflow-y: auto; background: var(--sa-elevated, var(--sa-surface));
      border: 1px solid var(--sa-border); border-radius: 10px; box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14);
      padding: 4px; display: flex; flex-direction: column; gap: 2px;
    }
    .sa-skill-note {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 4px 6px; font-size: 11px; color: var(--sa-muted); position: sticky; top: -4px;
      background: var(--sa-elevated, var(--sa-surface)); z-index: 1;
    }
    .sa-skill-opt {
      display: flex; align-items: center; gap: 7px; width: 100%; padding: 5px 8px;
      border-radius: 7px; border: 1px solid transparent; background: transparent;
      color: var(--sa-fg); font-family: inherit; font-size: 12px; cursor: pointer; text-align: left;
    }
    .sa-skill-opt.active, .sa-skill-opt:hover {
      background: var(--sa-accent-soft); border-color: var(--sa-accent); color: var(--sa-accent);
    }
    .sa-skill-opt-name { font-family: var(--sa-mono); font-weight: 600; white-space: nowrap; }
    .sa-skill-opt-desc { color: var(--sa-muted); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
    .sa-skill-opt.active .sa-skill-opt-desc, .sa-skill-opt:hover .sa-skill-opt-desc { color: var(--sa-fg-2); }
    .sa-skill-empty { padding: 8px 10px; font-size: 11.5px; color: var(--sa-muted); }
    .sa-composer-skills { display: flex; flex-wrap: wrap; gap: 6px; padding: 2px 2px 6px; }
    .sa-skill-chip {
      display: inline-flex; align-items: center; gap: 4px; padding: 2px 4px 2px 8px;
      border-radius: 999px; border: 1px solid var(--sa-accent); background: var(--sa-accent-soft);
      color: var(--sa-accent); font-family: var(--sa-mono); font-size: 11px; font-weight: 600;
    }
    .sa-skill-chip-remove {
      width: 16px; height: 16px; border-radius: 50%; border: 0; background: transparent;
      color: var(--sa-accent); cursor: pointer; font-size: 12px; line-height: 1; display: inline-flex;
      align-items: center; justify-content: center;
    }
    .sa-skill-chip-remove:hover { background: var(--sa-accent); color: var(--sa-surface); }
    .sa-composer-card.drag-over { border: 1px dashed var(--sa-accent); background: var(--sa-accent-soft); }
    .sa-composer-drop-hint { padding: 4px 8px; font-size: 11.5px; color: var(--sa-accent); text-align: center; }

    /* Composer paste preview */
    .sa-composer-attachments { display: flex; flex-wrap: wrap; gap: 7px; padding: 2px 2px 6px; }
    .sa-composer-attachment {
      position: relative; display: inline-flex; align-items: center; gap: 7px; max-width: 220px;
      padding: 4px 8px 4px 4px; border: 1px solid var(--sa-border); border-radius: 10px;
      background: var(--sa-surface); color: var(--sa-fg-2);
    }
    .sa-composer-attachment img {
      width: 40px; height: 40px; object-fit: cover; border-radius: 6px;
      border: 1px solid var(--sa-border-l4); flex-shrink: 0; background: var(--sa-surface-2);
    }
    .sa-composer-attachment-name {
      min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-size: 11px; max-width: 126px;
    }
    .sa-composer-attachment-remove {
      width: 18px; height: 18px; flex-shrink: 0; border-radius: 50%; border: 0;
      background: var(--sa-surface-2); color: var(--sa-fg-2); cursor: pointer;
      font-size: 12px; line-height: 1; display: inline-flex; align-items: center; justify-content: center;
    }
    .sa-composer-attachment-remove:hover { background: var(--sa-err-bg); color: var(--sa-err-fg); }
    @media (max-width: 760px) {
      .sa-overview-panels { grid-template-columns: 1fr; }
    }
    .sa-roster-row.hover-pulse:not(.error-alert) {
      border-color: var(--sa-warn-amber);
      background: color-mix(in srgb, var(--sa-warn-bg) 72%, var(--sa-surface));
      animation: saRosterHoverPulse 0.78s ease-in-out infinite;
    }
    @keyframes saRosterHoverPulse {
      0%, 100% { box-shadow: 0 0 0 0 rgba(217, 119, 6, 0); }
      50% { box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.26); }
    }
  `

  function verdictClass(verdict?: string): string {
    if (verdict === 'pass') return 'pass'
    if (verdict === 'fail') return 'fail'
    if (verdict === 'missing') return 'missing'
    return 'attention'
  }

  const REPORT_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i
  const REPORT_HTML_EXT_RE = /\.html?$/i
  const REPORT_MD_EXT_RE = /\.(?:md|markdown|mdx)$/i
  const REPORT_CODE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif|html?|md|markdown|mdx|txt|log|out|err|json|jsonl|ndjson|ya?ml|toml|ini|conf|cfg|csv|tsv|xml|css|scss|less|js|mjs|cjs|jsx|ts|mts|cts|tsx|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|bash|zsh|sql|graphql|diff|patch|pdf)$/i

  function pathDirname(raw: string): string {
    const cleaned = String(raw ?? '').split('#')[0].split('?')[0].replace(/\\/g, '/')
    const idx = cleaned.lastIndexOf('/')
    if (idx <= 0) return ''
    return cleaned.slice(0, idx)
  }

  function fmtBytes(bytes?: number): string {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }

  function stripHrefQueryHash(raw: string): string {
    return String(raw ?? '').split('#')[0].split('?')[0]
  }

  function hrefDisplayName(href: string): string {
    const cleaned = stripHrefQueryHash(href).replace(/\\/g, '/')
    const seg = cleaned.split('/').filter(Boolean).pop() || cleaned
    try { return decodeURIComponent(seg) } catch { return seg }
  }

  function isRemoteUrl(href: string): boolean {
    return /^https?:\/\//i.test(String(href ?? '').trim())
  }

  function isDataImageUrl(href: string): boolean {
    return /^data:image\/(?:png|jpe?g|webp|gif|svg\+xml|bmp|avif);base64,/i.test(String(href ?? '').trim())
  }

  function isLocalFileHref(href: string): boolean {
    const trimmed = String(href ?? '').trim()
    if (!trimmed || trimmed.startsWith('#')) return false
    if (/^(?:javascript|vbscript|mailto|tel|data|proof|session|https?):/i.test(trimmed)) return false
    if (/^file:\/\//i.test(trimmed)) return true
    const cleaned = stripHrefQueryHash(trimmed)
    if (!cleaned) return false
    if (cleaned.startsWith('/') || cleaned.startsWith('~/') || cleaned.startsWith('～/') || cleaned.startsWith('./') || cleaned.startsWith('../')) return true
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned)) return false
    if (/\s/.test(cleaned)) return false
    return REPORT_CODE_EXT_RE.test(cleaned) || (cleaned.includes('/') && /\.[a-zA-Z0-9]{1,10}$/.test(cleaned))
  }

  function classifyHrefKind(href: string): 'image' | 'html' | 'markdown' | 'file' {
    const cleaned = stripHrefQueryHash(href)
    if (REPORT_IMAGE_EXT_RE.test(cleaned)) return 'image'
    if (REPORT_HTML_EXT_RE.test(cleaned)) return 'html'
    if (REPORT_MD_EXT_RE.test(cleaned)) return 'markdown'
    return 'file'
  }

  function hrefKindIcon(kind: string): string {
    if (kind === 'html') return '🌐'
    if (kind === 'image') return '🖼'
    if (kind === 'markdown') return '📝'
    return '📄'
  }

  function hrefKindBadge(kind: string, href?: string): string {
    if (kind === 'html') return 'HTML'
    if (kind === 'image') return '图'
    if (kind === 'markdown') return 'MD'
    const cleaned = stripHrefQueryHash(href || '')
    const m = cleaned.match(/\.([a-zA-Z0-9]{1,6})$/)
    return m ? m[1].toUpperCase() : ''
  }

  function isClickableInlineCodePath(text: string): boolean {
    const trimmed = String(text ?? '').trim()
    if (!trimmed || trimmed.length > 500) return false
    if (/[\s|&;$><'"`*?[\]{}()!]/.test(trimmed)) return false
    if (trimmed.startsWith('-')) return false
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) && !/^file:\/\//i.test(trimmed)) return false
    const cleaned = stripHrefQueryHash(trimmed)
    if (!REPORT_CODE_EXT_RE.test(cleaned)) return false
    return cleaned.startsWith('/')
      || cleaned.startsWith('~/')
      || cleaned.startsWith('～/')
      || cleaned.startsWith('./')
      || cleaned.startsWith('../')
      || /^file:\/\//i.test(cleaned)
      || cleaned.includes('/')
  }

  type RenderMdOpts = {
    onOpenProof?: (sid: string) => void
    onOpenSession?: (sid: string) => void
    MdImageComp?: any
    sessionId?: string
    trackId?: string
    ticketId?: string
    baseDir?: string
    fetchArtifact?: (filePath: string, ctx?: any) => Promise<any>
    onOpenFile?: (href: string) => void
    onOpenImage?: (info: any) => void
  }

  function renderInlineMd(
    h: any,
    text: string,
    opts: RenderMdOpts,
    keyPrefix: string,
  ): any[] {
    const out: any[] = []
    const regex = /(`[^`\n]+`|!\[[^\]\n]*\]\((?:<[^>\n]+>|[^)\s]+)\)|\[[^\]\n]+\]\((?:<[^>\n]+>|[^)\s]+)\)|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g
    let last = 0
    let idx = 0
    let m: RegExpExecArray | null
    while ((m = regex.exec(text)) !== null) {
      if (m.index > last) out.push(text.slice(last, m.index))
      const tok = m[0]
      const k = `${keyPrefix}_${idx++}`
      if (tok.startsWith('`') && tok.endsWith('`')) {
        const codeText = tok.slice(1, -1)
        if (opts.onOpenFile && isClickableInlineCodePath(codeText)) {
          const kind = classifyHrefKind(codeText)
          out.push(h('button', {
            key: k, type: 'button',
            className: `sa-md-file-chip is-code kind-${kind}`,
            'data-file-href': codeText,
            title: `点击预览：${codeText}`,
            onClick: (e: any) => { e.stopPropagation(); opts.onOpenFile?.(codeText) },
          },
          h('span', { className: 'sa-md-file-icon' }, hrefKindIcon(kind)),
          h('span', null, codeText),
          ))
        } else {
          out.push(h('code', { key: k }, codeText))
        }
      } else if (tok.startsWith('![')) {
        const im = tok.match(/^!\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\s]+))\)$/)
        if (im) {
          const alt = im[1] || ''
          const src = (im[2] || im[3] || '').trim()
          if (isRemoteUrl(src) || isDataImageUrl(src) || isLocalFileHref(src)) {
            if (opts.MdImageComp) {
              out.push(h(opts.MdImageComp, {
                key: k, src, alt, inline: true,
                sessionId: opts.sessionId, trackId: opts.trackId, ticketId: opts.ticketId, baseDir: opts.baseDir,
                fetchArtifact: opts.fetchArtifact, onOpenImage: opts.onOpenImage, onOpenFile: opts.onOpenFile,
              }))
            } else if (opts.onOpenFile && isLocalFileHref(src)) {
              out.push(h('button', {
                key: k, type: 'button', className: 'sa-md-file-chip kind-image',
                'data-file-href': src, title: src,
                onClick: (e: any) => { e.stopPropagation(); opts.onOpenFile?.(src) },
              }, h('span', { className: 'sa-md-file-icon' }, '🖼'), h('span', null, alt || hrefDisplayName(src))))
            } else {
              out.push(tok)
            }
          } else {
            out.push(tok)
          }
        } else {
          out.push(tok)
        }
      } else if (tok.startsWith('**') && tok.endsWith('**')) {
        out.push(h('strong', { key: k }, tok.slice(2, -2)))
      } else if (tok.startsWith('*') && tok.endsWith('*')) {
        out.push(h('em', { key: k }, tok.slice(1, -1)))
      } else if (tok.startsWith('[')) {
        const lm = tok.match(/^\[([^\]]+)\]\((?:<([^>\n]+)>|([^)\s]+))\)$/)
        if (lm) {
          const label = lm[1]
          const href = (lm[2] || lm[3] || '').trim()
          if (href.startsWith('proof://')) {
            const sid = href.slice('proof://'.length)
            out.push(h('button', {
              key: k, type: 'button', className: 'sa-md-link-btn',
              onClick: (e: any) => { e.stopPropagation(); opts.onOpenProof?.(sid) },
            }, label))
          } else if (href.startsWith('session://')) {
            const sid = href.slice('session://'.length)
            out.push(h('button', {
              key: k, type: 'button', className: 'sa-md-link-btn',
              onClick: (e: any) => { e.stopPropagation(); opts.onOpenSession?.(sid) },
            }, label))
          } else if (isRemoteUrl(href)) {
            out.push(h('a', {
              key: k, href, target: '_blank', rel: 'noopener noreferrer', className: 'sa-md-link',
            }, label))
          } else if (isLocalFileHref(href) && opts.onOpenFile) {
            const kind = classifyHrefKind(href)
            const badge = hrefKindBadge(kind, href)
            out.push(h('button', {
              key: k, type: 'button',
              className: `sa-md-file-chip kind-${kind}`,
              'data-file-href': href,
              title: `点击预览：${href}`,
              onClick: (e: any) => { e.stopPropagation(); opts.onOpenFile?.(href) },
            },
            h('span', { className: 'sa-md-file-icon' }, hrefKindIcon(kind)),
            h('span', null, label),
            badge ? h('span', { className: 'sa-md-file-badge' }, badge) : null,
            ))
          } else {
            out.push(tok)
          }
        } else {
          out.push(tok)
        }
      }
      last = regex.lastIndex
    }
    if (last < text.length) out.push(text.slice(last))
    return out
  }

  const STANDALONE_IMG_RE = /^!\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\s]+))\)$/

  function matchStandaloneImage(line: string): { alt: string; src: string } | null {
    const m = line.trim().match(STANDALONE_IMG_RE)
    if (!m) return null
    const src = (m[2] || m[3] || '').trim()
    if (!isRemoteUrl(src) && !isDataImageUrl(src) && !isLocalFileHref(src)) return null
    return { alt: m[1] || '', src }
  }

  function renderMarkdown(
    h: any,
    md: string,
    opts: RenderMdOpts = {},
  ): any {
    const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n')
    const blocks: any[] = []
    let i = 0
    let bKey = 0

    const splitTableRow = (line: string): string[] => {
      const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
      const cells: string[] = []
      let cur = ''
      for (let c = 0; c < trimmed.length; c++) {
        if (trimmed[c] === '\\' && trimmed[c + 1] === '|') {
          cur += '|'
          c++
        } else if (trimmed[c] === '|') {
          cells.push(cur.trim())
          cur = ''
        } else {
          cur += trimmed[c]
        }
      }
      cells.push(cur.trim())
      return cells
    }

    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) { i++; continue }

      if (/^```/.test(line.trim())) {
        const codeLines: string[] = []
        i++
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          codeLines.push(lines[i])
          i++
        }
        i++
        blocks.push(h('pre', { key: `b${bKey++}`, className: 'sa-md-pre' }, h('code', null, codeLines.join('\n'))))
        continue
      }

      const hm = line.match(/^(#{1,4})\s+(.+)$/)
      if (hm) {
        const tag = `h${hm[1].length}`
        blocks.push(h(tag, { key: `b${bKey++}` }, ...renderInlineMd(h, hm[2], opts, `h${bKey}`)))
        i++
        continue
      }

      if (/^---+$/.test(line.trim()) || /^\*\*\*+$/.test(line.trim())) {
        blocks.push(h('hr', { key: `b${bKey++}` }))
        i++
        continue
      }

      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const headers = splitTableRow(line)
        i += 2
        const rows: string[][] = []
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(splitTableRow(lines[i]))
          i++
        }
        const tk = bKey++
        blocks.push(h('div', { key: `b${tk}`, className: 'sa-md-table-wrap' },
          h('table', { className: 'sa-md-table' },
            h('thead', null, h('tr', null, ...headers.map((hd, ci) => h('th', { key: ci }, ...renderInlineMd(h, hd, opts, `th${tk}_${ci}`))))),
            h('tbody', null, ...rows.map((row, ri) => h('tr', { key: ri },
              ...headers.map((_, ci) => h('td', { key: ci }, ...renderInlineMd(h, row[ci] ?? '', opts, `td${tk}_${ri}_${ci}`))),
            ))),
          ),
        ))
        continue
      }

      if (/^>\s?/.test(line)) {
        const qLines: string[] = []
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^>\s?/, ''))
          i++
        }
        blocks.push(h('blockquote', { key: `b${bKey++}` }, ...renderInlineMd(h, qLines.join(' '), opts, `bq${bKey}`)))
        continue
      }

      if (/^\s*[-*]\s+/.test(line)) {
        const items: any[] = []
        const lk = bKey++
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          const itemRaw = lines[i].replace(/^\s*[-*]\s+/, '')
          const tm = itemRaw.match(/^\[( |x|X)\]\s+(.+)$/)
          if (tm) {
            const checked = tm[1].toLowerCase() === 'x'
            items.push(h('li', { key: items.length, style: { listStyle: 'none', marginLeft: -14 } },
              h('span', { style: { marginRight: 6, color: checked ? 'var(--sa-ok-fg)' : 'var(--sa-muted)' } }, checked ? '☑' : '☐'),
              ...renderInlineMd(h, tm[2], opts, `ul${lk}_${items.length}`),
            ))
          } else {
            items.push(h('li', { key: items.length }, ...renderInlineMd(h, itemRaw, opts, `ul${lk}_${items.length}`)))
          }
          i++
        }
        blocks.push(h('ul', { key: `b${lk}` }, ...items))
        continue
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        const items: any[] = []
        const lk = bKey++
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const itemRaw = lines[i].replace(/^\s*\d+\.\s+/, '')
          items.push(h('li', { key: items.length }, ...renderInlineMd(h, itemRaw, opts, `ol${lk}_${items.length}`)))
          i++
        }
        blocks.push(h('ol', { key: `b${lk}` }, ...items))
        continue
      }

      const firstImg = matchStandaloneImage(line)
      if (firstImg && opts.MdImageComp) {
        const imgs: Array<{ alt: string; src: string }> = [firstImg]
        i++
        while (i < lines.length) {
          if (!lines[i].trim()) {
            let peek = i
            while (peek < lines.length && !lines[peek].trim()) peek++
            if (peek < lines.length && matchStandaloneImage(lines[peek])) {
              i = peek
              continue
            }
            break
          }
          const nextImg = matchStandaloneImage(lines[i])
          if (!nextImg) break
          imgs.push(nextImg)
          i++
        }
        const gk = bKey++
        blocks.push(h('div', {
          key: `b${gk}`,
          className: `sa-md-gallery${imgs.length === 1 ? ' is-single' : ''}`,
          'data-testid': 'md-image-gallery',
        }, ...imgs.map((img, ii) => h(opts.MdImageComp, {
          key: `img_${gk}_${ii}`,
          src: img.src,
          alt: img.alt,
          single: imgs.length === 1,
          sessionId: opts.sessionId,
          trackId: opts.trackId,
          ticketId: opts.ticketId,
          baseDir: opts.baseDir,
          fetchArtifact: opts.fetchArtifact,
          onOpenImage: opts.onOpenImage,
          onOpenFile: opts.onOpenFile,
        }))))
        continue
      }

      const pLines: string[] = []
      while (
        i < lines.length
        && lines[i].trim()
        && !/^```/.test(lines[i].trim())
        && !/^#{1,4}\s+/.test(lines[i])
        && !/^>\s?/.test(lines[i])
        && !/^\s*[-*]\s+/.test(lines[i])
        && !/^\s*\d+\.\s+/.test(lines[i])
        && !(opts.MdImageComp && matchStandaloneImage(lines[i]))
        && !(lines[i].includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1]))
      ) {
        pLines.push(lines[i])
        i++
      }
      if (pLines.length === 0) {
        pLines.push(lines[i])
        i++
      }
      blocks.push(h('p', { key: `b${bKey++}` }, ...renderInlineMd(h, pLines.join('\n'), opts, `p${bKey}`)))
    }

    return h('div', { className: 'sa-md' }, ...blocks)
  }

  function injectStyles(): void {
    const doc = (globalThis as any).document
    if (!doc) return
    let el = doc.getElementById(STYLE_ID)
    if (!el) {
      el = doc.createElement('style')
      el.id = STYLE_ID
      doc.head?.appendChild(el)
    }
    el.textContent = CSS
  }

  let rpcSeq = 0
  async function callRpc(connection: any, endpoint: string, payload: unknown = {}): Promise<any> {
    const rpcId = `sa_${Date.now()}_${++rpcSeq}`
    const env = { type: 'client-request', rpcId, method: endpoint, payload }
    if (connection?.fetch) {
      const res = await connection.fetch(`${API_PREFIX}/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(env),
      })
      const json = (await res.json()) as any
      if (!json?.result?.ok) throw new Error(json?.result?.error?.message ?? `${endpoint} failed`)
      return json.result.value
    }
    const res = await fetch(`${API_PREFIX}/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(env),
    })
    const json = (await res.json()) as any
    if (!json?.result?.ok) throw new Error(json?.result?.error?.message ?? `${endpoint} failed`)
    return json.result.value
  }

  function pickPluginUpdateCandidate(list: any): { version: string } | undefined {
    if (!list || list.status !== 'listed' || !Array.isArray(list.versions)) return undefined
    return list.versions.find((v: any) => v && typeof v.version === 'string' && v.bundle === true && v.incompatible === undefined && v.deprecated === undefined && !v.prerelease)
  }

  function unwrapPluginVersionList(res: any): { list?: any; error?: string } {
    if (res && res.ok === false) {
      const err = res.error
      return { error: String((err && err.message) || err || '宿主插件版本查询失败') }
    }
    const list = res && res.ok === true ? res.value : res
    if (list && typeof list.status === 'string') return { list }
    return { error: '宿主插件版本查询返回了无法识别的结果' }
  }

  async function alignOpenedPluginDetailVersion(pkgName: string, targetVersion: string): Promise<boolean> {
    if (!targetVersion || !/^[0-9A-Za-z.+-]+$/.test(targetVersion)) return false
    const doc = (globalThis as any).document
    if (!doc || typeof doc.querySelector !== 'function') return false
    let forcedRecheck = false
    let expandedOnce = false
    for (let attempt = 0; attempt < 40; attempt++) {
      const detail = doc.querySelector('[data-plugin-detail]')
      const detailName = detail && typeof detail.getAttribute === 'function' ? detail.getAttribute('data-plugin-detail') : ''
      const codeEl = detail && typeof detail.querySelector === 'function' ? detail.querySelector('code[data-plugin-name]') : null
      const codeText = codeEl && typeof codeEl.textContent === 'string' ? codeEl.textContent.trim() : ''
      if (detailName === pkgName && codeText === pkgName) {
        const section = detail.querySelector('section[data-plugin-versions]') || detail.querySelector('[data-plugin-versions]')
        const sectionText = section && typeof section.textContent === 'string' ? section.textContent : ''
        const versionRow = detail.querySelector('[data-plugin-version="' + targetVersion + '"]')
        const updateBtn = detail.querySelector('button[aria-label*="' + targetVersion + '"]')
        const versionOffered = Boolean(versionRow) || sectionText.includes(targetVersion) || Boolean(updateBtn)
        if (!versionOffered && !forcedRecheck) {
          let recheckBtn: any = null
          const firstDiv = section && typeof section.querySelector === 'function' ? section.querySelector('div') : null
          const buttons = firstDiv && typeof firstDiv.querySelectorAll === 'function' ? Array.from(firstDiv.querySelectorAll('button')) as any[] : []
          for (const btn of buttons) {
            if (!btn || btn.disabled) continue
            if (typeof btn.getAttribute === 'function' && btn.getAttribute('aria-expanded') !== null) continue
            const label = String((btn.textContent || '') + ' ' + ((typeof btn.getAttribute === 'function' && btn.getAttribute('aria-label')) || ''))
            if (/更新到|Update to|卸载/.test(label)) continue
            recheckBtn = btn
            break
          }
          if (recheckBtn && typeof recheckBtn.click === 'function') {
            forcedRecheck = true
            recheckBtn.click()
            await new Promise((r) => setTimeout(r, 200))
            continue
          }
        }
        if (versionOffered) {
          if (!expandedOnce && section && typeof section.querySelector === 'function') {
            const toggle = section.querySelector('button[aria-expanded="false"]')
            if (toggle && typeof toggle.click === 'function') {
              expandedOnce = true
              toggle.click()
            }
          }
          return true
        }
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    return false
  }

  function fmtTime(ts?: number): string {
    if (!ts) return '—'
    const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000))
    if (diff < 60) return `${diff} 秒前`
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
    return `${Math.floor(diff / 86400)} 天前`
  }

  function fmtClock(ts?: number): string {
    if (!ts) return ''
    try {
      const d = new Date(ts)
      const pad = (n: number) => String(n).padStart(2, '0')
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    } catch {
      return ''
    }
  }

  function fmtTokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
    return String(n || 0)
  }

  function fmtElapsed(startTs?: number, endTs?: number): string {
    if (!startTs) return '0s'
    const end = endTs || Date.now()
    const sec = Math.max(0, Math.floor((end - startTs) / 1000))
    if (sec < 60) return `${sec}s`
    if (sec < 3600) return `${Math.floor(sec / 60)}m`
    return `${Math.floor(sec / 3600)}h`
  }

  const PROMPT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
  const PROMPT_IMAGE_MAX_BYTES = 10 * 1024 * 1024
  const PROMPT_IMAGE_MAX_COUNT = 8

  function promptImageMediaType(file: any): string {
    const declared = String(file?.type || '').toLowerCase()
    if (PROMPT_IMAGE_TYPES.includes(declared)) return declared
    const name = String(file?.name || '').toLowerCase()
    if (name.endsWith('.png')) return 'image/png'
    if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg'
    if (name.endsWith('.webp')) return 'image/webp'
    if (name.endsWith('.gif')) return 'image/gif'
    return declared
  }

  function collectClipboardImageFiles(clipboardData: any): any[] {
    const files: any[] = []
    const items = Array.isArray(clipboardData?.items) ? clipboardData.items : []
    for (const item of items) {
      if (item?.kind !== 'file') continue
      const file = item.getAsFile?.()
      if (file) files.push(file)
    }
    if (files.length === 0 && clipboardData?.files) {
      for (const file of Array.from(clipboardData.files) as any[]) {
        if (file) files.push(file)
      }
    }
    return files.filter((file: any) => PROMPT_IMAGE_TYPES.includes(promptImageMediaType(file)))
  }

  function readPastedImage(file: any, mediaType: string, name: string): Promise<{ id: string; name: string; mediaType: string; data: string }> {
    return new Promise((resolve, reject) => {
      const Reader = (globalThis as any).FileReader
      if (!Reader) {
        reject(new Error('当前环境不支持读取剪贴板图片'))
        return
      }
      const reader = new Reader()
      reader.onload = () => {
        const url = String(reader.result || '')
        const comma = url.indexOf(',')
        if (comma < 0) {
          reject(new Error('图片读取失败'))
          return
        }
        resolve({
          id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          name,
          mediaType,
          data: url.slice(comma + 1),
        })
      }
      reader.onerror = () => reject(reader.error || new Error('图片读取失败'))
      reader.readAsDataURL(file)
    })
  }

  const ORBIT_MAX_ISSUES = 10
  const ORBIT_FLAT_TASK_LIMIT = 12
  const ORBIT_DONE_TTL_MS = 10 * 60 * 1000
  const ORBIT_DONE_LIST_VISIBLE = 2
  const ORBIT_CX = 148
  const ORBIT_CY = 143
  const ORBIT_FLASH_MS = 4000
  const ORBIT_SUB_MAX_VISIBLE = 6
  const ORBIT_SUB_MOON_R = 15.5
  const ORBIT_SUB_DONE_TTL_MS = 10 * 60 * 1000
  const ORBIT_SUB_META: Record<string, { label: string; color: string; prio: number }> = {
    error:    { label: '异常', color: 'var(--sa-err-alert)',  prio: 6 },
    ask:      { label: 'ASK',  color: 'var(--sa-warn-amber)', prio: 5 },
    running:  { label: '运行', color: 'var(--sa-accent)',     prio: 4 },
    starting: { label: '启动', color: 'var(--sa-plan)',       prio: 3 },
    aborted:  { label: '中止', color: 'var(--sa-muted)',      prio: 2 },
    done:     { label: '完成', color: 'var(--sa-ok-fg)',      prio: 1 },
  }
  function subagentPriority(state: string): number {
    return ORBIT_SUB_META[state]?.prio ?? 0
  }
  function sortOrbitSubagents(list: any[]): any[] {
    if (!Array.isArray(list)) return []
    return [...list].sort((a: any, b: any) => {
      const pd = subagentPriority(String(b?.state ?? '')) - subagentPriority(String(a?.state ?? ''))
      if (pd !== 0) return pd
      return Number(b?.updatedAt ?? 0) - Number(a?.updatedAt ?? 0)
    })
  }
  function visibleOrbitSubagents(list: any[], _nowMs?: number): any[] {
    return sortOrbitSubagents(list).filter((sub: any) => {
      const st = String(sub?.state ?? 'running')
      return st !== 'done' && st !== 'aborted'
    })
  }
  function stagePriority(stage: string): number {
    if (stage === 'error') return 6
    if (stage === 'ask') return 5
    if (stage === 'routing') return 4
    if (stage === 'planning') return 3
    if (stage === 'executing') return 2
    if (stage === 'review') return 1
    return 0
  }
  function distributeSpokeAngles(count: number): number[] {
    if (count <= 0) return []
    if (count === 1) return [Math.PI / 6]
    const start = -Math.PI / 2 + 0.38
    const span = Math.PI * 2 - 0.76
    return Array.from({ length: count }, (_, i) => start + ((i + 0.5) / count) * span)
  }
  function computeDoneAngles(items: Array<{ id: string; endTs?: number; updatedAt?: number }>): Map<string, number> {
    const out = new Map<string, number>()
    if (!items || items.length === 0) return out
    const sorted = [...items].sort((a, b) => (a.endTs || a.updatedAt || 0) - (b.endTs || b.updatedAt || 0))
    const start = -Math.PI / 2 + 0.30
    const step = Math.min(0.28, (Math.PI * 1.68) / Math.max(1, sorted.length))
    sorted.forEach((item, i) => {
      out.set(item.id, start + i * step)
    })
    return out
  }
  function escapeSvgText(s: string): string {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }
  const ORBIT_STAGE_META: Record<string, { label: string; radius: number | null; vel: number; color: string }> = {
    routing:   { label: '路由', radius: 40,   vel: 0.90, color: 'var(--sa-route)' },
    planning:  { label: '规划', radius: 55,   vel: 0.32, color: 'var(--sa-plan)' },
    executing: { label: '执行', radius: 71,   vel: 0.52, color: 'var(--sa-accent)' },
    review:    { label: '评审', radius: 87,   vel: 0.26, color: 'var(--sa-iris)' },
    ask:       { label: 'ASK',  radius: null, vel: 0.0,  color: 'var(--sa-warn-amber)' },
    done:      { label: '完成', radius: 104,  vel: 0.0,  color: 'var(--sa-muted)' },
    error:     { label: '异常', radius: 122,  vel: 0.0,  color: 'var(--sa-err-alert)' },
  }
  const ORBIT_LEGEND = [
    { id: 'routing', label: '路由', color: 'var(--sa-route)' },
    { id: 'planning', label: '规划', color: 'var(--sa-plan)' },
    { id: 'executing', label: '执行', color: 'var(--sa-accent)' },
    { id: 'review', label: '评审', color: 'var(--sa-iris)' },
    { id: 'ask', label: 'ASK / PENDING', color: 'var(--sa-warn-amber)' },
    { id: 'error', label: '异常', color: 'var(--sa-err-alert)' },
    { id: 'done', label: '完成', color: 'var(--sa-muted)' },
  ]

  function readRepoUsage(): Record<string, { count: number; lastUsedAt: number }> {
    try {
      const raw = (globalThis as any).localStorage?.getItem?.('dsh-superagent-repo-usage')
      if (!raw) return {}
      const parsed = JSON.parse(raw)
      const out: Record<string, { count: number; lastUsedAt: number }> = {}
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const key of Object.keys(parsed)) {
          const item = parsed[key]
          if (item && typeof item === 'object') {
            const count = Number(item.count)
            const lastUsedAt = Number(item.lastUsedAt)
            if (Number.isFinite(count) || Number.isFinite(lastUsedAt)) {
              out[key] = {
                count: Number.isFinite(count) && count > 0 ? Math.floor(count) : 0,
                lastUsedAt: Number.isFinite(lastUsedAt) && lastUsedAt > 0 ? lastUsedAt : 0,
              }
            }
          }
        }
      }
      return out
    } catch {
      return {}
    }
  }

  function writeRepoUsage(usage: Record<string, { count: number; lastUsedAt: number }>): void {
    try {
      (globalThis as any).localStorage?.setItem?.('dsh-superagent-repo-usage', JSON.stringify(usage))
    } catch { /* ignore */ }
  }

  function sortReposByUsage(
    repos: any[],
    usageMap: Record<string, { count: number; lastUsedAt: number }>,
  ): any[] {
    const score = (r: any) => usageMap[String(r.repo)] ?? { count: 0, lastUsedAt: 0 }
    return [...repos].sort((a, b) => {
      const sa = score(a)
      const sb = score(b)
      if (sb.count !== sa.count) return sb.count - sa.count
      if (sb.lastUsedAt !== sa.lastUsedAt) return sb.lastUsedAt - sa.lastUsedAt
      return String(a.repo).localeCompare(String(b.repo))
    })
  }

  function findSlashTrigger(text: string, caret: number): { start: number; end: number; query: string } | null {
    const source = String(text ?? '')
    const pos = Math.max(0, Math.min(source.length, Number.isFinite(caret) ? caret : source.length))
    const before = source.slice(0, pos)
    const m = /(?:^|\s)\/([A-Za-z0-9_-]*)$/.exec(before)
    if (!m) return null
    if (m[1].length > 64) return null
    const start = pos - m[1].length - 1
    if (start < 0 || before[start] !== '/') return null
    return { start, end: pos, query: m[1] }
  }

  function filterSkillOptions(
    skills: Array<{ name: string; description?: string; whenToUse?: string }>,
    query: string,
  ): Array<{ name: string; description?: string; whenToUse?: string }> {
    const q = String(query ?? '').trim().toLowerCase()
    if (!q) return [...skills].slice(0, 50)
    const scored: Array<{ s: any; score: number }> = []
    for (const s of skills) {
      const name = String(s.name ?? '').toLowerCase()
      const desc = String(s.description ?? '').toLowerCase()
      const when = String(s.whenToUse ?? '').toLowerCase()
      let score = 0
      if (name === q) score = 100
      else if (name.startsWith(q)) score = 80
      else if (name.includes(q)) score = 60
      else if (desc.includes(q) || when.includes(q)) score = 30
      if (score > 0) scored.push({ s, score })
    }
    scored.sort((a, b) => b.score - a.score || String(a.s.name).localeCompare(String(b.s.name)))
    return scored.slice(0, 50).map(x => x.s)
  }

  function insertSkillAtTrigger(
    text: string,
    trigger: { start: number; end: number },
    name: string,
  ): { nextText: string; nextCaret: number } {
    const source = String(text ?? '')
    const start = Math.max(0, Math.min(source.length, trigger.start))
    const end = Math.max(start, Math.min(source.length, trigger.end))
    const insert = `/${name} `
    return {
      nextText: source.slice(0, start) + insert + source.slice(end),
      nextCaret: start + insert.length,
    }
  }

  function extractClientSkillTokens(text: string, knownNames: string[]): string[] {
    const known = new Set(knownNames)
    const out: string[] = []
    const re = /(?:^|\s)\/([A-Za-z0-9][A-Za-z0-9-]*)(?=$|[\s，。,.!?！？；;：:（）()])/g
    const source = String(text ?? '')
    let m: RegExpExecArray | null
    while ((m = re.exec(source)) !== null) {
      const name = m[1]
      if (known.has(name) && !out.includes(name)) out.push(name)
      if (m.index + m[0].length < source.length) re.lastIndex = m.index + m[0].length
    }
    return out
  }

  function escapeRegExp(value: string): string {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  function isSessionInReviewStage(s: any): boolean {
    if (!s || s.state === 'done' || s.state === 'aborted' || s.state === 'failed') return false
    if (s.awaitingReview) return true
    return (s.state === 'running' || s.state === 'starting') && /review|评审|verify/i.test(String(s.phase ?? ''))
  }
  function sessionStateLabel(s: any): string {
    if (!s) return ''
    if (isSessionInReviewStage(s)) return '评审中'
    const state = String(s.state ?? '')
    const pendingQuestionCount = Number(s.pendingQuestionCount || 0)
    if (pendingQuestionCount > 0 || state === 'pending') return '待回答'
    if (state === 'running' || state === 'starting') return '运行中'
    if (state === 'queued') return '排队中'
    if (state === 'idle') return '待继续'
    if (state === 'done') return '已完成'
    if (state === 'failed') return '异常'
    if (state === 'aborted') return '已取消'
    return state
  }

  function artifactTagView(a: any): { label: string; statusText: string; cls: string; isDraft: boolean; title: string; status: string } {
    const kind = String(a?.kind ?? '')
    const status = String(a?.status ?? 'Unknown')
    let label = String(a?.label ?? '')
    if (!label) {
      if (kind === 'release') label = `Release ${String(a?.tag ?? '')}`.trim()
      else if (kind === 'mr') label = `MR !${Number(a?.number ?? 0)}`
      else label = `PR #${Number(a?.number ?? 0)}`
    }
    let statusText = ''
    let cls = 'sa-tag sa-artifact-tag mono'
    if (kind === 'release') {
      cls = 'sa-tag sa-artifact-tag mono teal'
    } else if (status === 'Open') {
      statusText = 'Open'
    } else if (status === 'Merged') {
      statusText = 'Merged'
    } else if (status === 'Draft') {
      statusText = 'Draft'
    } else if (status === 'Closed') {
      statusText = 'Closed'
    } else {
      statusText = '未知'
    }
    const isDraft = kind !== 'release' && status === 'Draft'
    const kindLabel = kind === 'release' ? 'Release' : (kind === 'mr' ? 'MR' : 'PR')
    const statusLabel = kind === 'release'
      ? '已发布'
      : (status === 'Open' ? 'Open'
        : (status === 'Merged' ? 'Merged'
          : (status === 'Draft' ? 'Draft'
            : (status === 'Closed' ? 'Closed' : '状态未知'))))
    const title = [
      `${kindLabel} · ${statusLabel}`,
      a?.repo ? String(a.repo) : '',
      a?.title ? String(a.title) : '',
      '点击在新窗口打开',
    ].filter(Boolean).join(' · ')
    return { label, statusText, cls, isDraft, title, status }
  }

  function collectTicketThreads(
    ticket: any,
    session: any,
    settings: any,
  ): Array<{ key: string; label: string; url: string; mode?: string; kind: 'issue' | 'pr' }> {
    const out: Array<{ key: string; label: string; url: string; mode?: string; kind: 'issue' | 'pr' }> = []
    const seen = new Set<string>()
    const resolveOrigin = (provider: string, rawHost?: string): { origin: string; host: string } | undefined => {
      const candidate = String(rawHost ?? '').trim()
      if (candidate) {
        try {
          const u = new URL(candidate)
          if (u.protocol === 'http:' || u.protocol === 'https:') {
            return { origin: u.origin, host: u.host.toLowerCase() }
          }
        } catch { /* bare host or empty */ }
      }
      const cfg = provider === 'gitlab'
        ? String(settings?.gitlabHost ?? '').trim()
        : (String(settings?.githubHost ?? '').trim() || 'https://github.com')
      if (cfg) {
        const withScheme = /^https?:\/\//i.test(cfg) ? cfg : `https://${cfg}`
        try {
          const u = new URL(withScheme)
          return { origin: u.origin, host: u.host.toLowerCase() }
        } catch { /* ignore */ }
      }
      if (candidate) {
        const clean = candidate.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase()
        if (clean) return { origin: `https://${clean}`, host: clean }
      }
      return undefined
    }
    const push = (raw: any, mode?: string) => {
      if (!raw || !raw.repo || !raw.number) return
      const num = Number(raw.number)
      if (!Number.isFinite(num) || num <= 0) return
      const repo = String(raw.repo).trim()
      const kind: 'issue' | 'pr' = raw.kind === 'pr' ? 'pr' : 'issue'
      const provider = raw.provider === 'gitlab' ? 'gitlab' : 'github'
      const loc = resolveOrigin(provider, raw.url || raw.host)
      const hostKey = loc?.host ?? String(raw.host ?? '').toLowerCase()
      const key = `${provider}:${hostKey}:${repo.toLowerCase()}:${kind}:${num}`
      if (seen.has(key)) return
      let url = String(raw.url ?? '').trim()
      if (!url && loc) {
        url = provider === 'gitlab'
          ? `${loc.origin}/${repo}/-/${kind === 'pr' ? 'merge_requests' : 'issues'}/${num}`
          : `${loc.origin}/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${num}`
      }
      if (!url) return
      seen.add(key)
      const baseLabel = kind === 'pr'
        ? (provider === 'gitlab' ? `MR ${repo}!${num}` : `PR ${repo}#${num}`)
        : `Issue ${repo}#${num}`
      const label = mode === 'incoming' ? `${baseLabel} · incoming` : baseLabel
      out.push({ key, label, url, ...(mode ? { mode } : {}), kind })
    }
    for (const th of Array.isArray(ticket?.threads) ? ticket.threads : []) {
      if (th?.mode === 'context') continue
      push(th?.ref, th?.mode)
    }
    if (ticket?.origin?.thread) push(ticket.origin.thread, 'origin')
    if (ticket?.remoteIssue) push(ticket.remoteIssue, 'own')
    if (session?.issue && session.issue.repo && session.issue.iid) {
      const iss = session.issue
      const inferredProvider = iss.provider === 'github'
        ? 'github'
        : (iss.provider === 'gitlab' ? 'gitlab' : (String(iss.url ?? '').includes('github') ? 'github' : 'gitlab'))
      push({
        provider: inferredProvider,
        repo: iss.repo,
        number: iss.iid,
        kind: iss.kind === 'pr' ? 'pr' : 'issue',
        url: iss.url,
      }, 'own')
    }
    return out
  }

  function avoidTopLabelAngle(rad: number): number {
    let a = ((rad + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI
    if (Math.abs(a + Math.PI / 2) < 0.28) {
      a = a < -Math.PI / 2 ? -Math.PI / 2 - 0.32 : -Math.PI / 2 + 0.32
    }
    return a
  }

  function describeOrbitArc(cx: number, cy: number, r: number, aStart: number, aEnd: number): string {
    const x1 = cx + Math.cos(aStart) * r
    const y1 = cy + Math.sin(aStart) * r
    const x2 = cx + Math.cos(aEnd) * r
    const y2 = cy + Math.sin(aEnd) * r
    const large = Math.abs(aEnd - aStart) > Math.PI ? 1 : 0
    const sweep = aEnd >= aStart ? 1 : 0
    return `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r.toFixed(1)} ${r.toFixed(1)} 0 ${large} ${sweep} ${x2.toFixed(1)} ${y2.toFixed(1)}`
  }

  loader.load({
    id: PACKAGE,
    factory(req: (spec: string) => any) {
      const React = req('react')
      const { createElement: h, useState, useEffect, useCallback, useRef } = React

      function SuperAgentIcon() {
        return h('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('circle', { cx: 6, cy: 12, r: 2.5 }),
          h('circle', { cx: 18, cy: 6, r: 2.5 }),
          h('circle', { cx: 18, cy: 18, r: 2.5 }),
          h('path', { d: 'M8.5 11L15.5 7M8.5 13L15.5 17' }),
        )
      }

      const artifactImageCache = new Map<string, any>()
      const ARTIFACT_IMAGE_CACHE_MAX = 80
      function cacheArtifactImage(key: string, val: any): void {
        if (artifactImageCache.has(key)) artifactImageCache.delete(key)
        artifactImageCache.set(key, val)
        while (artifactImageCache.size > ARTIFACT_IMAGE_CACHE_MAX) {
          const oldest = artifactImageCache.keys().next().value
          if (oldest === undefined) break
          artifactImageCache.delete(oldest)
        }
      }

      function MdLocalImage(props: {
        src: string
        alt?: string
        inline?: boolean
        single?: boolean
        sessionId?: string
        trackId?: string
        ticketId?: string
        baseDir?: string
        fetchArtifact?: (filePath: string, ctx?: any) => Promise<any>
        onOpenImage?: (info: any) => void
        onOpenFile?: (href: string) => void
      }) {
        const { src, alt = '', inline = false, sessionId, trackId, ticketId, baseDir, fetchArtifact, onOpenImage, onOpenFile } = props
        const isDirect = isRemoteUrl(src) || isDataImageUrl(src)
        const cacheKey = `${sessionId || ''}|${trackId || ''}|${ticketId || ''}|${baseDir || ''}|${src}`
        const [retrySeq, setRetrySeq] = useState(0)
        const [state, setState] = useState(() => {
          if (isDirect) return { loading: false, dataUrl: src, resolvedPath: src, name: hrefDisplayName(src), kind: 'image', error: '' }
          const cached = artifactImageCache.get(cacheKey)
          if (cached) return { loading: false, ...cached, error: '' }
          return { loading: true, dataUrl: '', resolvedPath: '', name: hrefDisplayName(src), kind: 'image', error: '' }
        })

        useEffect(() => {
          if (isDirect) {
            setState({ loading: false, dataUrl: src, resolvedPath: src, name: hrefDisplayName(src), kind: 'image', error: '' })
            return
          }
          if (!fetchArtifact) {
            setState({ loading: false, dataUrl: '', resolvedPath: '', name: hrefDisplayName(src), kind: 'image', error: '图片加载服务不可用' })
            return
          }
          if (retrySeq === 0) {
            const cached = artifactImageCache.get(cacheKey)
            if (cached) {
              setState({ loading: false, ...cached, error: '' })
              return
            }
          }
          let cancelled = false
          setState({ loading: true, dataUrl: '', resolvedPath: '', name: hrefDisplayName(src), kind: 'image', error: '' })
          fetchArtifact(src, { sessionId, trackId, ticketId, baseDir }).then((res: any) => {
            if (cancelled) return
            const entry = {
              kind: res?.kind || 'binary',
              dataUrl: res?.dataUrl || '',
              resolvedPath: res?.resolvedPath || src,
              name: res?.name || hrefDisplayName(src),
              mimeType: res?.mimeType,
              sizeBytes: res?.sizeBytes,
            }
            if (entry.kind === 'image' && entry.dataUrl) {
              cacheArtifactImage(cacheKey, entry)
            }
            setState({ loading: false, ...entry, error: '' })
          }).catch((err: any) => {
            if (cancelled) return
            setState({
              loading: false,
              dataUrl: '',
              resolvedPath: '',
              name: hrefDisplayName(src),
              kind: 'image',
              error: err instanceof Error ? err.message : String(err),
            })
          })
          return () => { cancelled = true }
        }, [src, isDirect, cacheKey, sessionId, trackId, ticketId, baseDir, fetchArtifact, retrySeq])

        const label = alt || state.name || hrefDisplayName(src)
        if (state.loading) {
          return h('div', {
            className: 'sa-md-img-placeholder',
            'data-testid': 'md-image-loading',
            'data-image-src': src,
          }, `🖼 正在加载图片：${label}`)
        }
        if (state.error) {
          return h('div', {
            className: 'sa-md-img-error',
            'data-testid': 'md-image-error',
            'data-image-src': src,
          },
          h('div', null, `图片加载失败：${label}（${state.error}）`),
          h('div', { className: 'sa-md-img-error-path' }, src),
          h('div', { className: 'sa-row-actions' },
            h('button', {
              type: 'button', className: 'sa-btn sa-btn-sm',
              onClick: (e: any) => { e.stopPropagation(); setRetrySeq((n: number) => n + 1) },
            }, '重试'),
            onOpenFile ? h('button', {
              type: 'button', className: 'sa-btn sa-btn-sm',
              onClick: (e: any) => { e.stopPropagation(); onOpenFile(src) },
            }, '查看/打开') : null,
          ),
          )
        }
        if (state.kind !== 'image' || !state.dataUrl) {
          const fallbackKind = classifyHrefKind(state.resolvedPath || src)
          return h('button', {
            type: 'button',
            className: `sa-md-file-chip kind-${fallbackKind}`,
            'data-file-href': src,
            title: state.resolvedPath || src,
            onClick: (e: any) => { e.stopPropagation(); onOpenFile?.(src) },
          }, h('span', { className: 'sa-md-file-icon' }, hrefKindIcon(fallbackKind)), h('span', null, label))
        }
        const handleOpen = (e: any) => {
          e.stopPropagation()
          if (onOpenImage) {
            onOpenImage({
              src,
              resolvedPath: state.resolvedPath || src,
              name: state.name || hrefDisplayName(src),
              alt,
              dataUrl: state.dataUrl,
              mimeType: state.mimeType,
              sizeBytes: state.sizeBytes,
              isRemote: isDirect,
            })
          } else if (onOpenFile && !isDirect) {
            onOpenFile(src)
          }
        }
        return h('figure', {
          className: `sa-md-figure${inline ? ' is-inline' : ''}`,
          'data-testid': 'md-image-card',
          'data-image-src': src,
        },
        h('button', {
          type: 'button', className: 'sa-md-img-btn',
          'data-testid': 'md-image-open',
          title: `点击放大查看：${label}`,
          onClick: handleOpen,
        },
        h('img', { src: state.dataUrl, alt: label, className: 'sa-md-img' }),
        h('span', { className: 'sa-md-img-zoom-hint' }, '点击放大'),
        ),
        h('figcaption', { className: 'sa-md-figcaption' },
          h('span', { className: 'sa-md-figcaption-alt', title: label }, alt || state.name),
          h('button', {
            type: 'button', className: 'sa-md-figcaption-name',
            title: state.resolvedPath || src,
            onClick: handleOpen,
          }, state.name || hrefDisplayName(src)),
        ),
        )
      }

      function LiveOrbitStage(props: {
        groups: any[]
        completedTasks?: any[]
        hiddenGroupCount: number
        activeSlots: number
        maxSlots: number
        collapsed: boolean
        paused?: boolean
        resumableCount?: number
        busy?: boolean
        onHaltAll?: () => void
        onResumeAll?: () => void
        onToggleCollapse: () => void
        onSelectTask: (task: any) => void
        onSelectSubagent?: (sub: any, task: any) => void
        onOpenTrack: (trackId: string) => void
        onOpenAllExec: () => void
      }) {
        const { groups, completedTasks = [], hiddenGroupCount, activeSlots, maxSlots, collapsed, paused = false, resumableCount = 0, busy = false, onHaltAll, onResumeAll, onToggleCollapse, onSelectTask, onSelectSubagent, onOpenTrack, onOpenAllExec } = props
        const [hoverId, setHoverId] = useState('')
        const [legendFilter, setLegendFilter] = useState('')
        const [focusedGroupId, setFocusedGroupId] = useState('')
        const [flashingIds, setFlashingIds] = useState({} as Record<string, boolean>)
        const [tipState, setTipState] = useState(null as null | { x: number; y: number; item: any })
        const [doneListExpanded, setDoneListExpanded] = useState(false)
        const [expandedSubSessions, setExpandedSubSessions] = useState({} as Record<string, boolean>)
        const liveShellRef = useRef(null as any)

        const updateTip = (e: any, item: any) => {
          const shell = liveShellRef.current
          if (!shell || !e) return
          const rect = shell.getBoundingClientRect()
          const relX = (e.clientX ?? rect.left) - rect.left
          const relY = (e.clientY ?? rect.top) - rect.top
          const left = Math.max(12, Math.min(Math.max(12, rect.width - 324), relX + 14))
          const top = relY > rect.height - 135 ? Math.max(12, relY - 118) : relY + 14
          setTipState({ x: Math.round(left), y: Math.round(top), item })
        }

        const renderLegendShape = (id: string, color: string) => {
          if (id === 'routing') {
            return h('svg', { className: 'sa-lg-shape', viewBox: '0 0 12 12' },
              h('polygon', { points: '6,1 11,6 6,11 1,6', fill: color }),
              h('circle', { cx: 6, cy: 6, r: 1.5, fill: '#FFFFFF' }),
            )
          }
          if (id === 'planning') {
            return h('svg', { className: 'sa-lg-shape', viewBox: '0 0 12 12' },
              h('circle', { cx: 6, cy: 6, r: 4.1, fill: 'var(--sa-surface)', stroke: color, strokeWidth: 2 }),
              h('circle', { cx: 6, cy: 6, r: 1.3, fill: color }),
            )
          }
          if (id === 'executing') {
            return h('svg', { className: 'sa-lg-shape', viewBox: '0 0 12 12' },
              h('circle', { cx: 6, cy: 6, r: 4.6, fill: color }),
              h('circle', { cx: 6, cy: 6, r: 1.7, fill: '#FFFFFF' }),
            )
          }
          if (id === 'review') {
            return h('svg', { className: 'sa-lg-shape', viewBox: '0 0 12 12' },
              h('polygon', { points: '6,1 10.6,3.5 10.6,8.5 6,11 1.4,8.5 1.4,3.5', fill: color }),
            )
          }
          if (id === 'ask') {
            return h('svg', { className: 'sa-lg-shape', viewBox: '0 0 12 12' },
              h('rect', { x: 1.5, y: 1.5, width: 9, height: 9, rx: 2.5, fill: color }),
              h('text', { x: 6, y: 8.6, textAnchor: 'middle', fontSize: 7.5, fontWeight: 700, fill: '#FFFFFF' }, '?'),
            )
          }
          if (id === 'error') {
            return h('svg', { className: 'sa-lg-shape', viewBox: '0 0 12 12' },
              h('polygon', { points: '6,1 11,10.5 1,10.5', fill: color }),
              h('text', { x: 6, y: 9.2, textAnchor: 'middle', fontSize: 7, fontWeight: 700, fill: '#FFFFFF' }, '!'),
            )
          }
          return h('svg', { className: 'sa-lg-shape', viewBox: '0 0 12 12' },
            h('circle', { cx: 6, cy: 6, r: 4.7, fill: color }),
            h('text', { x: 6, y: 8.5, textAnchor: 'middle', fontSize: 7.5, fontWeight: 700, fill: '#FFFFFF' }, '✓'),
          )
        }

        const focusedGroup = focusedGroupId ? groups.find((g: any) => g.id === focusedGroupId) ?? null : null
        const allTasks = groups.flatMap((g: any) => g.tasks ?? [])
        const isFlatMode = !focusedGroup && allTasks.length < ORBIT_FLAT_TASK_LIMIT
        const isTaskOrbit = Boolean(focusedGroup || isFlatMode)
        const activeTasks = focusedGroup ? (focusedGroup.tasks ?? []) : allTasks

        const svgRef = useRef(null as any)
        const pingLayerRef = useRef(null as any)
        const constLayerRef = useRef(null as any)
        const tetherLayerRef = useRef(null as any)
        const satLayerRef = useRef(null as any)
        const animMapRef = useRef({} as Record<string, any>)
        const pingsRef = useRef([] as Array<{ born: number }>)
        const globalSweepAngleRef = useRef(0)
        const groupsRef = useRef(groups)
        const focusedRef = useRef(focusedGroup)
        const flatRef = useRef(isFlatMode)
        const pausedRef = useRef(paused)
        const hoverRef = useRef(hoverId)
        const legendRef = useRef(legendFilter)
        groupsRef.current = groups
        focusedRef.current = focusedGroup
        flatRef.current = isFlatMode
        pausedRef.current = paused
        hoverRef.current = hoverId
        legendRef.current = legendFilter

        const selectFocus = (gid: string) => {
          setHoverId('')
          setFocusedGroupId(gid)
        }

        // Reconcile radial-spoke physics nodes & detect stage changes for the 4s flashing beacon.
        useEffect(() => {
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
          const map = animMapRef.current
          const liveIds = new Set<string>()
          let changedFlash = false
          const nextFlashing: Record<string, boolean> = {}

          const doneGroups = groups.filter((g: any) => (g.activeCount || 0) === 0)
          const activeGroups = groups.filter((g: any) => (g.activeCount || 0) > 0)
          const doneGroupAngles = computeDoneAngles(
            doneGroups.map((g: any) => ({ id: g.id, endTs: g.maxEndTs, updatedAt: g.updatedAt })),
          )
          const activeGroupAngles = distributeSpokeAngles(activeGroups.length)
          const angleByTask = new Map<string, number>()
          const isParkedByTask = new Map<string, boolean>()

          if (isTaskOrbit) {
            const doneTasks = activeTasks.filter((t: any) => t.stage === 'done')
            const runningTasks = activeTasks.filter((t: any) => t.stage !== 'done')
            const doneTaskAngles = computeDoneAngles(doneTasks)
            const subAngles = distributeSpokeAngles(runningTasks.length)
            doneTasks.forEach((t: any) => {
              angleByTask.set(t.id, doneTaskAngles.get(t.id) ?? (-Math.PI / 2 + 0.30))
              isParkedByTask.set(t.id, true)
            })
            runningTasks.forEach((t: any, i: number) => {
              angleByTask.set(t.id, subAngles[i])
              isParkedByTask.set(t.id, false)
            })
          } else {
            doneGroups.forEach((g: any) => {
              const ga = doneGroupAngles.get(g.id) ?? (-Math.PI / 2 + 0.30)
              for (const t of g.tasks ?? []) {
                angleByTask.set(t.id, ga)
                isParkedByTask.set(t.id, true)
              }
            })
            activeGroups.forEach((g: any, gi: number) => {
              const ga = activeGroupAngles[gi]
              for (const t of g.tasks ?? []) {
                angleByTask.set(t.id, ga)
                isParkedByTask.set(t.id, false)
              }
            })
          }

          for (const t of activeTasks) {
            liveIds.add(t.id)
            const meta = ORBIT_STAGE_META[t.stage] ?? ORBIT_STAGE_META.executing
            const spokeAngle = angleByTask.get(t.id) ?? (Math.PI / 6)
            const isParked = Boolean(isParkedByTask.get(t.id) || t.stage === 'done' || t.stage === 'ask' || t.stage === 'error')
            const existing = map[t.id]
            if (!existing) {
              const initR = t.stage === 'routing' ? 34 : (meta.radius ?? 71)
              map[t.id] = {
                id: t.id,
                groupId: t.groupId,
                stage: t.stage,
                angle: spokeAngle,
                targetAngle: spokeAngle,
                currentR: initR,
                targetR: meta.radius ?? initR,
                flashUntil: t.stage === 'routing' ? now + ORBIT_FLASH_MS : 0,
                localSpin: Math.random() * Math.PI * 2,
                moonPhase: Math.random() * Math.PI * 2,
                opacity: 1,
                doneAt: t.stage === 'done' ? now : 0,
              }
              if (t.stage === 'routing') pingsRef.current.push({ born: now })
            } else {
              // Do not reset node.angle or targetAngle of already-running nodes on 5s snapshot polls.
              if (isParked || existing.stage !== t.stage && t.stage === 'done') {
                existing.targetAngle = spokeAngle
              }
              existing.groupId = t.groupId
              if (existing.stage !== t.stage) {
                existing.stage = t.stage
                existing.targetR = t.stage === 'ask' ? existing.currentR : (meta.radius ?? existing.currentR)
                if (t.stage === 'done') existing.targetAngle = spokeAngle
                existing.doneAt = t.stage === 'done' ? now : 0
                existing.opacity = 1
                existing.flashUntil = now + ORBIT_FLASH_MS
                if (t.stage === 'routing') pingsRef.current.push({ born: now })
                changedFlash = true
              }
            }
            if (map[t.id].flashUntil > now) nextFlashing[t.id] = true
          }

          for (const k of Object.keys(map)) {
            if (!liveIds.has(k)) delete map[k]
          }
          if (changedFlash || Object.keys(nextFlashing).length > 0) {
            setFlashingIds(nextFlashing)
          }
        }, [groups, focusedGroupId, isFlatMode])

        // 60fps SVG rAF loop; tasks slide radially along their Issue/sub-task dashed pointer.
        useEffect(() => {
          const rafFn = (globalThis as any).requestAnimationFrame
          const cafFn = (globalThis as any).cancelAnimationFrame
          if (collapsed || (groups.length === 0 && completedTasks.length === 0) || typeof rafFn !== 'function') return
          let rafId = 0
          let active = true
          let last = typeof performance !== 'undefined' ? performance.now() : Date.now()
          const prefersReduced = Boolean((globalThis as any).window?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)

          const renderBead = (
            x: number, y: number, stage: string, count: number,
            isHot: boolean, isDim: boolean, isFlashing: boolean,
            localSpin: number, op: number, now: number, dataAttr: string, isHoverPulse = false, isWorkerChild = false,
          ): string => {
            const meta = ORBIT_STAGE_META[stage] ?? ORBIT_STAGE_META.executing
            let extras = ''
            if (count === 1 && isWorkerChild) {
              const wr = (isHot ? 8.2 : (stage === 'ask' || stage === 'error' || stage === 'done' || stage === 'review' ? 7.6 : 6.8)) + 2.3
              extras += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${wr.toFixed(1)}" fill="none" stroke="${meta.color}" stroke-width="0.9" opacity="0.62" pointer-events="none"></circle>`
            }
            if (stage === 'planning') {
              const deg = (localSpin * 57.3).toFixed(1)
              extras += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="10.5" fill="none" stroke="${meta.color}" stroke-width="1.2" stroke-dasharray="3 3" opacity="0.7" transform="rotate(${deg} ${x.toFixed(1)} ${y.toFixed(1)})"></circle>`
            }
            if (stage === 'review') {
              const deg = (-localSpin * 40).toFixed(1)
              extras += `<g transform="rotate(${deg} ${x.toFixed(1)} ${y.toFixed(1)})" opacity="0.82"><path d="${describeOrbitArc(x, y, 11.5, -0.7, 0.7)}" fill="none" stroke="${meta.color}" stroke-width="1.4" stroke-linecap="round"></path><path d="${describeOrbitArc(x, y, 11.5, Math.PI - 0.7, Math.PI + 0.7)}" fill="none" stroke="${meta.color}" stroke-width="1.4" stroke-linecap="round"></path></g>`
            }
            if (stage === 'ask') {
              const u1 = (now / 1400) % 1
              const u2 = ((now + 700) / 1400) % 1
              extras += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(7 + u1 * 13).toFixed(1)}" fill="none" stroke="var(--sa-warn-amber)" stroke-width="1.4" opacity="${((1 - u1) * 0.7).toFixed(2)}"></circle>`
              extras += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(7 + u2 * 13).toFixed(1)}" fill="none" stroke="var(--sa-warn-amber)" stroke-width="1.1" opacity="${((1 - u2) * 0.45).toFixed(2)}"></circle>`
            }
            if (stage === 'executing' && !prefersReduced) {
              const ph = (now % 1800) / 1800
              extras += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(6.5 + ph * 6).toFixed(1)}" fill="none" stroke="${meta.color}" stroke-width="1.2" opacity="${((1 - ph) * 0.42).toFixed(2)}"></circle>`
            }

            let flashScale = 1
            if ((isFlashing || stage === 'error') && !prefersReduced) {
              const period = stage === 'error' ? 760 : 650
              const phase = (now % period) / period
              const ringR = 7.5 + phase * (stage === 'error' ? 19 : 16)
              const ringOp = (1 - phase) * (stage === 'error' ? 0.94 : 0.9)
              const pulse = Math.sin(phase * Math.PI * 2)
              flashScale = 1 + (stage === 'error' ? 0.25 : 0.22) * Math.abs(pulse)
              extras += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${ringR.toFixed(1)}" fill="none" stroke="${meta.color}" stroke-width="${stage === 'error' ? '2.2' : '2.0'}" opacity="${ringOp.toFixed(2)}"></circle>`
              extras += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(9.5 + 3.5 * Math.abs(pulse)).toFixed(1)}" fill="${meta.color}" opacity="${(0.24 + 0.2 * Math.abs(pulse)).toFixed(2)}"></circle>`
            }
            if (isHoverPulse && !prefersReduced) {
              const period = 820
              const phase = (now % period) / period
              const pulse = 0.5 + 0.5 * Math.sin(phase * Math.PI * 2)
              const ringR = 8.5 + phase * 14
              const ringOp = (1 - phase) * 0.95
              extras += `<circle class="sa-orbit-hover-pulse" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${ringR.toFixed(1)}" fill="none" stroke="var(--sa-warn-amber)" stroke-width="2.4" opacity="${ringOp.toFixed(2)}"></circle>`
              extras += `<circle class="sa-orbit-hover-pulse" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(9.5 + 3 * pulse).toFixed(1)}" fill="var(--sa-warn-amber)" opacity="${(0.2 + 0.24 * pulse).toFixed(2)}"></circle>`
              flashScale = Math.max(flashScale, 1 + 0.18 * Math.abs(Math.sin(phase * Math.PI * 2)))
            }

            const baseR = count > 1
              ? (isHot ? 9.4 : 8.6)
              : (isHot ? 8.2 : (stage === 'ask' || stage === 'error' || stage === 'done' || stage === 'review' ? 7.6 : 6.8))
            const rDraw = baseR * flashScale
            const beadOp = (isDim ? 0.18 : 1) * op
            let bodySvg = ''
            if (count > 1) {
              bodySvg = `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${rDraw.toFixed(1)}" fill="${meta.color}" stroke="var(--sa-surface)" stroke-width="1.4" class="sa-orbit-sat-body"></circle><text x="${x.toFixed(1)}" y="${(y + 3.2).toFixed(1)}" text-anchor="middle" font-size="8.6" font-weight="700" fill="#FFFFFF" pointer-events="none">${count}</text>`
            } else if (stage === 'routing') {
              const dr = rDraw + 1.1
              bodySvg = `<polygon points="${x.toFixed(1)},${(y - dr).toFixed(1)} ${(x + dr).toFixed(1)},${y.toFixed(1)} ${x.toFixed(1)},${(y + dr).toFixed(1)} ${(x - dr).toFixed(1)},${y.toFixed(1)}" fill="${meta.color}" stroke="var(--sa-surface)" stroke-width="1.3" stroke-linejoin="round" class="sa-orbit-sat-body"></polygon><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.0" fill="#FFFFFF" pointer-events="none"></circle>`
            } else if (stage === 'planning') {
              bodySvg = `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(rDraw - 0.3).toFixed(1)}" fill="var(--sa-surface)" stroke="${meta.color}" stroke-width="2.5" class="sa-orbit-sat-body"></circle><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.1" fill="${meta.color}" pointer-events="none"></circle>`
            } else if (stage === 'executing') {
              bodySvg = `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${rDraw.toFixed(1)}" fill="${meta.color}" stroke="var(--sa-surface)" stroke-width="1.3" class="sa-orbit-sat-body"></circle><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.4" fill="#FFFFFF" opacity="0.92" pointer-events="none"></circle>`
            } else if (stage === 'review') {
              const hr = rDraw + 0.9
              const pts = Array.from({ length: 6 }, (_, i) => {
                const a = -Math.PI / 2 + (i * Math.PI) / 3
                return `${(x + Math.cos(a) * hr).toFixed(1)},${(y + Math.sin(a) * hr).toFixed(1)}`
              }).join(' ')
              bodySvg = `<polygon points="${pts}" fill="${meta.color}" stroke="var(--sa-surface)" stroke-width="1.3" stroke-linejoin="round" class="sa-orbit-sat-body"></polygon><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.0" fill="#FFFFFF" opacity="0.9" pointer-events="none"></circle>`
            } else if (stage === 'ask') {
              const s = rDraw * 1.85
              bodySvg = `<rect x="${(x - s / 2).toFixed(1)}" y="${(y - s / 2).toFixed(1)}" width="${s.toFixed(1)}" height="${s.toFixed(1)}" rx="3.2" fill="${meta.color}" stroke="var(--sa-surface)" stroke-width="1.3" class="sa-orbit-sat-body"></rect><text x="${x.toFixed(1)}" y="${(y + 3.2).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="700" fill="#FFFFFF" pointer-events="none">?</text>`
            } else if (stage === 'error') {
              const tr = rDraw + 1.6
              bodySvg = `<polygon points="${x.toFixed(1)},${(y - tr).toFixed(1)} ${(x + tr * 0.98).toFixed(1)},${(y + tr * 0.72).toFixed(1)} ${(x - tr * 0.98).toFixed(1)},${(y + tr * 0.72).toFixed(1)}" fill="${meta.color}" stroke="var(--sa-surface)" stroke-width="1.3" stroke-linejoin="round" class="sa-orbit-sat-body"></polygon><text x="${x.toFixed(1)}" y="${(y + 3.5).toFixed(1)}" text-anchor="middle" font-size="8.6" font-weight="700" fill="#FFFFFF" pointer-events="none">!</text>`
            } else {
              bodySvg = `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${rDraw.toFixed(1)}" fill="${meta.color}" stroke="var(--sa-surface)" stroke-width="1.3" class="sa-orbit-sat-body"></circle><text x="${x.toFixed(1)}" y="${(y + 3.2).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="700" fill="#FFFFFF" pointer-events="none">✓</text>`
            }
            return `<g opacity="${beadOp.toFixed(2)}" ${dataAttr}><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="24" fill="transparent" pointer-events="all"></circle>${extras}<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(baseR + 4.4).toFixed(1)}" fill="${meta.color}" opacity="${isHot ? 0.30 : 0.14}"></circle>${bodySvg}</g>`
          }

          const renderSubagentMoons = (
            x: number, y: number, t: any, node: any,
            isTaskHot: boolean, isDim: boolean, now: number, hId: string,
          ): string => {
            const vis = visibleOrbitSubagents(t.subagents, Date.now())
            if (vis.length === 0) return ''
            const shown = vis.length > ORBIT_SUB_MAX_VISIBLE ? vis.slice(0, ORBIT_SUB_MAX_VISIBLE - 1) : vis
            const overflow = vis.length - shown.length
            const totalSlots = shown.length + (overflow > 0 ? 1 : 0)
            const rm = ORBIT_SUB_MOON_R
            const isSubOfThis = hId.startsWith(`sub:${t.id}:`)
            const ringOp = isDim ? 0.12 : ((isTaskHot || isSubOfThis) ? 0.80 : 0.34)
            let out = `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${rm}" fill="none" stroke="var(--sa-accent)" stroke-width="0.9" stroke-dasharray="2 2.5" opacity="${ringOp.toFixed(2)}" pointer-events="none"></circle>`
            shown.forEach((sub: any, i: number) => {
              const st = String(sub?.state ?? 'running')
              const sm = ORBIT_SUB_META[st] ?? ORBIT_SUB_META.running
              const moving = st === 'running' || st === 'starting'
              const a = (moving ? (node.moonPhase ?? 0) : 0.55) + (i / totalSlots) * Math.PI * 2
              const sx = x + Math.cos(a) * rm
              const sy = y + Math.sin(a) * rm
              const isSubHot = hId === `sub:${t.id}:${sub.id}`
              const subOp = isDim ? 0.16 : 1
              if (moving && !prefersReduced) {
                out += `<path d="${describeOrbitArc(x, y, rm, a - 0.52, a)}" fill="none" stroke="${sm.color}" stroke-width="1.5" stroke-linecap="round" opacity="${isDim ? 0.08 : 0.5}" pointer-events="none"></path>`
              }
              const pulse = (st === 'error' || st === 'ask') && !prefersReduced ? (1 + 0.22 * Math.abs(Math.sin(now / 260))) : 1
              const rr = (isSubHot ? 4.1 : 3.0) * pulse
              let shape = `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="${rr.toFixed(1)}" fill="${sm.color}" stroke="var(--sa-surface)" stroke-width="0.9"></circle>`
              if (st === 'ask') {
                const d = rr * 1.9
                shape = `<rect x="${(sx - d / 2).toFixed(1)}" y="${(sy - d / 2).toFixed(1)}" width="${d.toFixed(1)}" height="${d.toFixed(1)}" rx="1.4" fill="${sm.color}" stroke="var(--sa-surface)" stroke-width="0.8"></rect>`
              } else if (st === 'error' || st === 'aborted') {
                const tr = rr + 1.0
                shape = `<polygon points="${sx.toFixed(1)},${(sy - tr).toFixed(1)} ${(sx + tr).toFixed(1)},${(sy + tr * 0.74).toFixed(1)} ${(sx - tr).toFixed(1)},${(sy + tr * 0.74).toFixed(1)}" fill="${sm.color}" stroke="var(--sa-surface)" stroke-width="0.8"></polygon>`
              } else if (st === 'starting') {
                shape = `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="${rr.toFixed(1)}" fill="var(--sa-surface)" stroke="${sm.color}" stroke-width="1.3"></circle>`
              }
              out += `<g data-sub="${escapeSvgText(String(sub.id))}" data-sub-task="${escapeSvgText(String(t.id))}" style="cursor:pointer" opacity="${subOp.toFixed(2)}"><circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="9" fill="transparent" pointer-events="all"></circle>${shape}</g>`
            })
            if (overflow > 0) {
              const a = ((totalSlots - 1) / totalSlots) * Math.PI * 2 + 0.55
              const sx = x + Math.cos(a) * rm
              const sy = y + Math.sin(a) * rm
              out += `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="5.5" fill="var(--sa-surface)" stroke="var(--sa-accent)" stroke-width="1" opacity="${isDim ? 0.2 : 0.95}" pointer-events="none"></circle><text x="${sx.toFixed(1)}" y="${(sy + 2.6).toFixed(1)}" text-anchor="middle" font-size="6.8" font-weight="700" fill="var(--sa-accent)" pointer-events="none">+${overflow}</text>`
            }
            return out
          }

          const tick = (now: number) => {
            if (!active) return
            const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000))
            last = now
            const satEl = satLayerRef.current
            const pingEl = pingLayerRef.current
            const constEl = constLayerRef.current
            const tetherEl = tetherLayerRef.current
            if (!satEl) return

            const fg = focusedRef.current
            const isTaskOrbitNow = Boolean(fg || flatRef.current)
            const isFrozen = prefersReduced || pausedRef.current
            const gList = groupsRef.current
            const tList = fg ? (fg.tasks ?? []) : gList.flatMap((g: any) => g.tasks ?? [])
            const map = animMapRef.current
            const hId = hoverRef.current
            const lf = legendRef.current
            let flashCleared = false

            if (!isTaskOrbitNow && !isFrozen) {
              globalSweepAngleRef.current = (globalSweepAngleRef.current + 0.38 * dt) % (Math.PI * 2)
            }
            const dashOff = (-((now / 45) % 12)).toFixed(1)

            for (const t of tList) {
              const node = map[t.id]
              if (!node) continue
              const meta = ORBIT_STAGE_META[t.stage] ?? ORBIT_STAGE_META.executing
              const isHoverLocked = hId === t.id || hId.startsWith(`sub:${t.id}:`)
              if (!isFrozen && !isHoverLocked) {
                const kR = 1 - Math.exp(-6.2 * dt)
                node.currentR += (node.targetR - node.currentR) * kR
                if (isTaskOrbitNow && meta.vel > 0 && t.stage !== 'done' && t.stage !== 'ask' && t.stage !== 'error') {
                  node.angle = (node.angle + meta.vel * dt) % (Math.PI * 2)
                } else {
                  let da = node.targetAngle - node.angle
                  while (da > Math.PI) da -= Math.PI * 2
                  while (da < -Math.PI) da += Math.PI * 2
                  node.angle += da * (1 - Math.exp(-7.0 * dt))
                }
                node.localSpin += dt * 1.6
                node.moonPhase = ((node.moonPhase ?? 0) + 1.45 * dt) % (Math.PI * 2)
              } else if (isFrozen) {
                node.currentR = node.targetR
                node.angle = node.targetAngle
              }
              if (node.flashUntil > 0 && now >= node.flashUntil) {
                node.flashUntil = 0
                flashCleared = true
              }
              if (t.stage === 'done') {
                node.opacity = 0.62
              }
            }
            if (flashCleared) {
              setFlashingIds((prev: Record<string, boolean>) => {
                const next: Record<string, boolean> = {}
                for (const k of Object.keys(prev)) {
                  if (map[k]?.flashUntil > now) next[k] = true
                }
                return next
              })
            }

            if (pingEl) {
              pingsRef.current = pingsRef.current.filter((p: any) => now - p.born < 1600)
              pingEl.innerHTML = pingsRef.current.map((p: any) => {
                const u = (now - p.born) / 1600
                const r = 32 + u * 54
                return `<circle cx="${ORBIT_CX}" cy="${ORBIT_CY}" r="${r.toFixed(1)}" fill="none" stroke="var(--sa-route)" stroke-width="1.6" opacity="${((1 - u) * 0.55).toFixed(2)}"></circle>`
              }).join('')
            }
            if (constEl) {
              if (!isFrozen) {
                const movingStages = new Set<string>()
                if (!isTaskOrbitNow) {
                  for (const g of gList) {
                    if ((g.activeCount || 0) === 0 || g.errorCount > 0 || g.askCount > 0) continue
                    for (const t of g.tasks ?? []) {
                      if (t.stage === 'routing' || t.stage === 'planning' || t.stage === 'executing' || t.stage === 'review') {
                        movingStages.add(t.stage)
                      }
                    }
                  }
                } else {
                  for (const t of tList) {
                    if (t.stage === 'routing' || t.stage === 'planning' || t.stage === 'executing' || t.stage === 'review') {
                      movingStages.add(t.stage)
                    }
                  }
                }
                const ringHtml = [...movingStages].map((st, idx) => {
                  const meta = ORBIT_STAGE_META[st]
                  if (!meta || meta.radius === null) return ''
                  const ringAngle = ((now / 1000) * (meta.vel * 1.15) + idx * 1.4) % (Math.PI * 2)
                  return `<path d="${describeOrbitArc(ORBIT_CX, ORBIT_CY, meta.radius, ringAngle - 0.95, ringAngle)}" fill="none" stroke="${meta.color}" stroke-width="2.0" stroke-linecap="round" opacity="0.34" pointer-events="none"></path>`
                }).join('')
                constEl.innerHTML = ringHtml
              } else {
                constEl.innerHTML = ''
              }
            }

            let tetherHtml = ''
            let satHtml = ''
            const doneArcStart = -Math.PI / 2 + 0.30

            if (!isTaskOrbitNow) {
              // Global Issue Mode: active running Issues orbit smoothly with flowing pointers & motion trails;
              // completed Issues park chronologically clockwise on r=104 just right of 12 o'clock.
              const doneGroupList = gList.filter((g: any) => (g.activeCount || 0) === 0)
              if (doneGroupList.length > 0) {
                const doneAnglesNow = doneGroupList
                  .map((g: any) => (g.tasks ?? []).map((t: any) => map[t.id]?.angle).find((a: any) => typeof a === 'number'))
                  .filter((a: any): a is number => typeof a === 'number')
                if (doneAnglesNow.length > 0) {
                  const maxDoneA = Math.max(doneArcStart + 0.08, ...doneAnglesNow)
                  tetherHtml += `<path d="${describeOrbitArc(ORBIT_CX, ORBIT_CY, 104, doneArcStart, maxDoneA)}" fill="none" stroke="var(--sa-ok-fg)" stroke-width="3.2" stroke-linecap="round" opacity="0.28" pointer-events="none"></path>`
                }
              }
              for (const g of gList) {
                const gNodes = (g.tasks ?? []).map((t: any) => ({ t, node: map[t.id] })).filter((x: any) => Boolean(x.node))
                if (gNodes.length === 0) continue
                const isAllDone = (g.activeCount || 0) === 0
                const isPausedState = g.errorCount > 0 || g.askCount > 0 || isAllDone
                const sweepOffset = !isPausedState ? globalSweepAngleRef.current : 0
                const spokeAngle = gNodes[0].node.angle + sweepOffset
                const cosA = Math.cos(spokeAngle)
                const sinA = Math.sin(spokeAngle)
                const maxR = Math.max(40, ...gNodes.map((x: any) => x.node.currentR))
                const isHot = hId === g.id
                const isDim = Boolean((hId && hId !== g.id) || (lf && !g.tasks.some((t: any) => t.stage === lf)))
                const spokeColor = g.errorCount > 0
                  ? 'var(--sa-err-alert)'
                  : (g.askCount > 0 ? 'var(--sa-warn-amber)' : (isAllDone ? 'var(--sa-ok-fg)' : 'var(--sa-accent)'))
                const sx = ORBIT_CX + cosA * 30
                const sy = ORBIT_CY + sinA * 30
                const ex = ORBIT_CX + cosA * maxR
                const ey = ORBIT_CY + sinA * maxR
                const sOp = isDim ? 0.14 : (isHot ? 0.92 : 0.55)
                if (!isAllDone || isHot) {
                  const dashAttr = !isPausedState && !prefersReduced ? ` stroke-dashoffset="${dashOff}"` : ''
                  tetherHtml += `<g data-spoke="${g.id}" class="sa-orbit-spoke-hit"><line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="${spokeColor}" stroke-width="${isHot ? 2.1 : 1.25}" stroke-dasharray="3 3"${dashAttr} opacity="${sOp.toFixed(2)}"></line><line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="transparent" stroke-width="32"></line></g>`
                }

                // Cluster co-located tasks on the same spoke & ring into a single bead with count.
                const clusters: Array<{ stage: string; sumR: number; count: number; isFlashing: boolean; localSpin: number; maxOp: number; activeSubs: any[] }> = []
                for (const { t, node } of gNodes) {
                  const hit = clusters.find(c => c.stage === t.stage && Math.abs(c.sumR / c.count - node.currentR) < 7)
                  const fl = node.flashUntil > now
                  const tActiveSubs = visibleOrbitSubagents(t.subagents, Date.now()).filter((u: any) => u.state !== 'done' && u.state !== 'aborted')
                  if (hit) {
                    hit.sumR += node.currentR
                    hit.count++
                    hit.isFlashing = hit.isFlashing || fl
                    hit.maxOp = Math.max(hit.maxOp, node.opacity)
                    hit.activeSubs.push(...tActiveSubs)
                  } else {
                    clusters.push({ stage: t.stage, sumR: node.currentR, count: 1, isFlashing: fl, localSpin: node.localSpin, maxOp: node.opacity, activeSubs: [...tActiveSubs] })
                  }
                }
                for (const c of clusters) {
                  const rAvg = c.sumR / c.count
                  const bx = ORBIT_CX + cosA * rAvg
                  const by = ORBIT_CY + sinA * rAvg
                  const cDim = Boolean((hId && hId !== g.id) || (lf && lf !== c.stage))
                  if (!isPausedState && c.stage !== 'done' && c.stage !== 'ask' && c.stage !== 'error' && !prefersReduced) {
                    const cMeta = ORBIT_STAGE_META[c.stage] ?? ORBIT_STAGE_META.executing
                    tetherHtml += `<path d="${describeOrbitArc(ORBIT_CX, ORBIT_CY, rAvg, spokeAngle - 0.55, spokeAngle)}" fill="none" stroke="${cMeta.color}" stroke-width="${isHot ? 2.8 : 2.1}" stroke-linecap="round" opacity="${cDim ? '0.08' : (isHot ? '0.62' : '0.42')}" pointer-events="none"></path>`
                  }
                  if (c.activeSubs.length > 0) {
                    const haloCount = Math.min(5, c.activeSubs.length)
                    const haloR = (c.count > 1 ? 8.6 : 7.0) + 5.0
                    for (let hi = 0; hi < haloCount; hi++) {
                      const u = c.activeSubs[hi]
                      const um = ORBIT_SUB_META[String(u?.state ?? 'running')] ?? ORBIT_SUB_META.running
                      const ha = spokeAngle + (hi / haloCount) * Math.PI * 2 + (prefersReduced ? 0 : now / 1100)
                      satHtml += `<circle cx="${(bx + Math.cos(ha) * haloR).toFixed(1)}" cy="${(by + Math.sin(ha) * haloR).toFixed(1)}" r="2.0" fill="${um.color}" opacity="${cDim ? '0.16' : '0.92'}" pointer-events="none"></circle>`
                    }
                  }
                  satHtml += renderBead(bx, by, c.stage, c.count, isHot, cDim, c.isFlashing, c.localSpin, c.maxOp, now, `data-spoke="${g.id}"`, hId === g.id)
                }

                if (isHot) {
                  const lx = Math.max(26, Math.min(270, ORBIT_CX + cosA * (maxR + 18)))
                  const ly = Math.max(14, Math.min(274, ORBIT_CY + sinA * (maxR + 18)))
                  satHtml += `<text x="${lx.toFixed(1)}" y="${(ly + 3).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700" font-family="var(--sa-mono)" fill="${spokeColor}" pointer-events="none">${escapeSvgText(g.key)}</text>`
                }
              }
            } else {
              // Focused Issue Mode: running sub-tasks orbit with flowing outward pointers & glowing trails;
              // completed sub-tasks park chronologically clockwise on r=104 just right of 12 o'clock.
              const doneTasksNow = tList.filter((t: any) => t.stage === 'done' && map[t.id])
              if (doneTasksNow.length > 0) {
                const maxDoneA = Math.max(doneArcStart + 0.08, ...doneTasksNow.map((t: any) => map[t.id].angle))
                tetherHtml += `<path d="${describeOrbitArc(ORBIT_CX, ORBIT_CY, 104, doneArcStart, maxDoneA)}" fill="none" stroke="var(--sa-ok-fg)" stroke-width="3.2" stroke-linecap="round" opacity="0.28" pointer-events="none"></path>`
              }
              for (const t of tList) {
                const node = map[t.id]
                if (!node) continue
                const cosA = Math.cos(node.angle)
                const sinA = Math.sin(node.angle)
                const meta = ORBIT_STAGE_META[t.stage] ?? ORBIT_STAGE_META.executing
                const isDone = t.stage === 'done'
                const isMoving = meta.vel > 0 && !isDone && t.stage !== 'ask' && t.stage !== 'error'
                const isHot = hId === t.id || hId === t.groupId || hId.startsWith(`sub:${t.id}:`)
                const isDim = Boolean((hId && !isHot) || (lf && lf !== t.stage))
                const sx = ORBIT_CX + cosA * 30
                const sy = ORBIT_CY + sinA * 30
                const ex = ORBIT_CX + cosA * node.currentR
                const ey = ORBIT_CY + sinA * node.currentR
                const sOp = isDim ? 0.14 : (isHot ? 0.92 : 0.55)
                if (!isDone || isHot) {
                  const dashAttr = isMoving && !prefersReduced ? ` stroke-dashoffset="${dashOff}"` : ''
                  tetherHtml += `<g data-sat="${t.id}" class="sa-orbit-spoke-hit"><line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="${meta.color}" stroke-width="${isHot ? 2.1 : 1.25}" stroke-dasharray="3 3"${dashAttr} opacity="${sOp.toFixed(2)}"></line><line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="transparent" stroke-width="32"></line></g>`
                }
                if (isMoving && !prefersReduced) {
                  const trailSpan = Math.min(0.62, 0.24 + meta.vel * 0.36)
                  tetherHtml += `<path d="${describeOrbitArc(ORBIT_CX, ORBIT_CY, node.currentR, node.angle - trailSpan, node.angle)}" fill="none" stroke="${meta.color}" stroke-width="${isHot ? 3.0 : 2.2}" stroke-linecap="round" opacity="${isDim ? '0.08' : (isHot ? '0.58' : '0.36')}" pointer-events="none"></path>`
                }
                satHtml += renderSubagentMoons(ex, ey, t, node, isHot, isDim, now, hId)
                satHtml += renderBead(ex, ey, t.stage, 1, isHot, isDim, node.flashUntil > now, node.localSpin, node.opacity, now, `data-sat="${t.id}"`, isHot, t.ticketRole === 'worker')
                if (isHot) {
                  const lx = Math.max(26, Math.min(270, ORBIT_CX + cosA * (node.currentR + 18)))
                  const ly = Math.max(14, Math.min(274, ORBIT_CY + sinA * (node.currentR + 18)))
                  const label = gList.length > 1 && !fg ? `${t.groupKey} · ${t.ticketKey || t.repo}` : (t.ticketKey || t.repo)
                  satHtml += `<text x="${lx.toFixed(1)}" y="${(ly + 3).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="700" font-family="var(--sa-mono)" fill="${meta.color}" pointer-events="none">${escapeSvgText(label)}</text>`
                }
              }
            }

            if (tetherEl) tetherEl.innerHTML = tetherHtml
            satEl.innerHTML = satHtml
            rafId = rafFn(tick)
          }
          rafId = rafFn(tick)
          return () => {
            active = false
            if (rafId && typeof cafFn === 'function') cafFn(rafId)
          }
        }, [collapsed, groups.length, focusedGroupId, isFlatMode, completedTasks.length])

        const liveIssueCount = groups.filter((g: any) => g.activeCount > 0).length
        const liveTaskCount = allTasks.filter((t: any) => t.stage !== 'done').length
        const askTotal = groups.reduce((acc: number, g: any) => acc + (g.askCount || 0), 0)
        const errTotal = groups.reduce((acc: number, g: any) => acc + (g.errorCount || 0), 0)
        const otherAsk = focusedGroup ? groups.some((g: any) => g.id !== focusedGroup.id && g.askCount > 0) : false
        const otherErr = focusedGroup ? groups.some((g: any) => g.id !== focusedGroup.id && g.errorCount > 0) : false
        const summary = isFlatMode
          ? (liveTaskCount === 0
            ? '执行器空闲，静默待命中'
            : `${liveTaskCount} 个任务活跃${askTotal > 0 ? ` · ${askTotal} 待回答` : ''}${errTotal > 0 ? ` · ${errTotal} 异常` : ''}`)
          : (liveIssueCount === 0
            ? '执行器空闲，静默待命中'
            : `${liveIssueCount} 个 Issue 活跃${askTotal > 0 ? ` · ${askTotal} 待回答` : ''}${errTotal > 0 ? ` · ${errTotal} 异常` : ''}`)
        const circ = 2 * Math.PI * 30
        const arcOffset = circ * (1 - activeSlots / Math.max(1, maxSlots))
        const hubCount = focusedGroup ? focusedGroup.activeCount : (isFlatMode ? liveTaskCount : liveIssueCount)
        const hubLabel = focusedGroup ? '子任务活跃' : (isFlatMode ? '任务活跃' : '活跃 Issue')
        const activeRosterGroups = groups
          .map((g: any) => {
            const ts = (g.tasks ?? []).filter((t: any) => !t.userConfirmedDone)
            return { ...g, tasks: ts, doneCount: ts.filter((t: any) => t.stage === 'done').length }
          })
          .filter((g: any) => g.tasks.length > 0)
        const hiddenDone = completedTasks.slice(ORBIT_DONE_LIST_VISIBLE)
        const toggleSubSession = (taskId: string) => {
          setExpandedSubSessions((prev: Record<string, boolean>) => ({ ...prev, [taskId]: !prev[taskId] }))
        }
        const renderSubPill = (t: any) => {
          const subs = visibleOrbitSubagents(t?.subagents)
          if (subs.length === 0) return null
          return h('button', {
            type: 'button',
            className: 'sa-sub-pill',
            'data-testid': 'session-subagent-toggle',
            'data-task-id': t.id,
            onClick: (e: any) => { e.stopPropagation(); toggleSubSession(t.id) },
          }, `${subs.length} sub`)
        }
        const renderSubagentList = (t: any) => {
          const subs = visibleOrbitSubagents(t?.subagents)
          if (subs.length === 0) return null
          const userToggled = Boolean(expandedSubSessions[t.id])
          const maxShow = userToggled ? subs.length : 4
          const shown = subs.slice(0, maxShow)
          const hiddenCnt = subs.length - shown.length
          return h('div', { className: 'sa-sub-children', 'data-testid': 'orbit-subagent-list' },
            ...shown.map((u: any) => {
              const st = String(u?.state ?? 'running')
              const sm = ORBIT_SUB_META[st] ?? ORBIT_SUB_META.running
              const subKey = `sub:${t.id}:${u.id}`
              const uHot = hoverId === subKey
              const uElapsed = fmtElapsed(u?.startedAt, u?.endedAt)
              return h('div', {
                key: String(u.id),
                className: `sa-sub-row${uHot ? ' hot' : ''}`,
                'data-testid': 'orbit-subagent-row',
                'data-subagent-id': String(u.id),
                onMouseEnter: (e: any) => { setHoverId(subKey); updateTip(e, { kind: 'sub', sub: u, task: t }) },
                onMouseMove: (e: any) => updateTip(e, { kind: 'sub', sub: u, task: t }),
                onMouseLeave: () => { setHoverId(''); setTipState(null) },
                onClick: (e: any) => {
                  e.stopPropagation()
                  if (onSelectSubagent) onSelectSubagent(u, t)
                  else onSelectTask(t)
                },
              },
                h('div', { className: 'sa-roster-left' },
                  h('span', { className: 'sa-sub-dot', style: { background: sm.color } }),
                  h('span', { className: `sa-state-bracket ${st === 'running' ? 'executing' : (st === 'starting' ? 'planning' : (st === 'aborted' ? 'done' : st))}`, style: { fontSize: 9.5, padding: '0 4px' } }, `[${sm.label}]`),
                  h('span', { className: 'sa-roster-repo', style: { fontSize: 11 } }, String(u.name || u.label || u.id)),
                  u.provider ? h('span', { className: 'sa-tag', style: { fontSize: 9.5, padding: '0 4px' } }, String(u.provider)) : null,
                  (u.currentTool || u.summary) ? h('span', { style: { fontSize: 10.5, color: 'var(--sa-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(u.currentTool || u.summary)) : null,
                ),
                h('div', { className: 'sa-roster-right' },
                  h('span', { className: 'sa-meta-time' }, uElapsed),
                ),
              )
            }),
            hiddenCnt > 0 ? h('button', {
              type: 'button',
              className: 'sa-sub-pill',
              style: { alignSelf: 'flex-start' },
              onClick: (e: any) => { e.stopPropagation(); toggleSubSession(t.id) },
            }, `展开其余 ${hiddenCnt} 个 subagent`) : null,
          )
        }
        const renderDoneRow = (t: any) => h('div', {
          key: t.id,
          className: 'sa-roster-row done',
          'data-testid': 'done-task-row',
          'data-task-id': t.id,
          title: t.title,
          onMouseEnter: (e: any) => { setHoverId(t.id); updateTip(e, { kind: 'task', task: t }) },
          onMouseMove: (e: any) => updateTip(e, { kind: 'task', task: t }),
          onMouseLeave: () => { setHoverId(''); setTipState(null) },
          onClick: () => onSelectTask(t),
        },
          h('div', { className: 'sa-roster-left' },
            renderLegendShape('done', ORBIT_STAGE_META.done.color),
            h('span', { className: 'sa-state-bracket done' }, `[${ORBIT_STAGE_META.done.label}]`),
            h('span', { className: 'sa-roster-repo' }, t.repo),
            t.ticketKey ? h('span', { className: 'sa-mono', style: { fontSize: 10.5, color: 'var(--sa-muted)', flexShrink: 0 } }, `#${t.ticketKey}`) : null,
          ),
          h('div', { className: 'sa-roster-right' },
            h('span', { className: 'sa-meta-time' }, t.elapsed),
          ),
        )

        return h('section', { className: 'sa-section sa-live-stage', 'data-testid': 'live-orbit-stage' },
          h('div', { ref: liveShellRef, className: `sa-live-shell ${collapsed ? 'collapsed' : ''}`, 'data-testid': 'live-shell' },
            h('div', { className: 'sa-live-header' },
              h('div', { className: 'sa-live-header-left' },
                h('span', { className: `sa-live-beacon ${liveIssueCount === 0 ? 'idle' : ''}` }),
                h('span', { className: 'sa-live-title' }, '实时执行动态'),
                paused
                  ? h('span', { className: 'sa-tag warn' }, resumableCount > 0 ? `已暂停 · ${resumableCount} 待续跑` : '已暂停')
                  : (activeSlots > 0
                    ? h('span', { className: 'sa-tag accent mono' }, `${activeSlots}/${maxSlots} 槽位`)
                    : h('span', { className: 'sa-tag ok' }, '静默')),
                collapsed ? h('span', { className: 'sa-mini-pips' },
                  ...groups.slice(0, ORBIT_MAX_ISSUES).map((g: any) => h('span', { key: g.id, className: `sa-mini-pip ${g.primaryStage}` })),
                  ...Array.from({ length: Math.max(0, ORBIT_MAX_ISSUES - groups.length) }).map((_: any, i: number) => h('span', { key: `e${i}`, className: 'sa-mini-pip' })),
                ) : null,
                h('span', { className: 'sa-live-sub' }, summary),
                focusedGroup ? h('button', {
                  type: 'button',
                  className: 'sa-btn sa-btn-ghost sa-btn-sm',
                  style: { marginLeft: 4, padding: '2px 8px', height: 22, fontSize: 11 },
                  onClick: () => selectFocus(''),
                },
                  `← 全部 Issue (${groups.length})`,
                  otherErr ? h('span', { className: 'sa-dot inline err', style: { marginLeft: 5 } }) : (otherAsk ? h('span', { className: 'sa-dot inline warn', style: { marginLeft: 5 } }) : null),
                ) : null,
              ),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 } },
                paused
                  ? (onResumeAll ? h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', disabled: busy, onClick: onResumeAll }, resumableCount > 0 ? `▶ 续跑 (${resumableCount})` : '▶ 续跑') : null)
                  : (onHaltAll ? h('button', { type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm', disabled: busy, onClick: onHaltAll }, '■ 停止全部') : null),
                h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: onToggleCollapse }, collapsed ? '展开 ▾' : '折叠 ▴'),
              ),
            ),
            !collapsed ? h('div', { className: 'sa-live-body' },
              groups.length === 0 && completedTasks.length === 0
                ? h('div', { className: 'sa-idle-serene' },
                  h('div', { className: 'sa-serene-ring' }, h('span', { className: 'sa-dot inline ok', style: { width: 10, height: 10 } })),
                  h('div', null, '当前无执行中 Worker · SuperAgent 安静守候新需求'),
                )
                : h('div', null,
                  h('div', { className: 'sa-orbit-layout' },
                    h('div', { className: 'sa-orbit-canvas', 'data-orbit-task-ids': groups.flatMap((g: any) => (g.tasks ?? []).map((t: any) => t.id)).join(',') },
                      h('svg', {
                        ref: svgRef,
                        className: 'sa-orbit-svg',
                        viewBox: '-14 -14 324 314',
                        onMouseOver: (e: any) => {
                          const subEl = e.target?.closest?.('[data-sub]')
                          if (subEl) {
                            const subId = subEl.getAttribute('data-sub') || ''
                            const taskId = subEl.getAttribute('data-sub-task') || ''
                            const tHit = activeTasks.find((t: any) => t.id === taskId)
                            const sHit = tHit && Array.isArray(tHit.subagents) ? tHit.subagents.find((u: any) => String(u.id) === subId) : null
                            if (tHit && sHit) {
                              setHoverId(`sub:${tHit.id}:${subId}`)
                              updateTip(e, { kind: 'sub', sub: sHit, task: tHit })
                              return
                            }
                          }
                          const target = e.target?.closest?.(isTaskOrbit ? '[data-sat]' : '[data-spoke]')
                          if (target) {
                            const id = target.getAttribute(isTaskOrbit ? 'data-sat' : 'data-spoke') || ''
                            setHoverId(id)
                            if (isTaskOrbit) {
                              const hit = activeTasks.find((t: any) => t.id === id)
                              if (hit) updateTip(e, { kind: 'task', task: hit })
                            } else {
                              const gHit = groups.find((g: any) => g.id === id)
                              if (gHit) updateTip(e, { kind: 'group', group: gHit })
                            }
                          }
                        },
                        onMouseMove: (e: any) => {
                          const subEl = e.target?.closest?.('[data-sub]')
                          if (subEl) {
                            const subId = subEl.getAttribute('data-sub') || ''
                            const taskId = subEl.getAttribute('data-sub-task') || ''
                            const tHit = activeTasks.find((t: any) => t.id === taskId)
                            const sHit = tHit && Array.isArray(tHit.subagents) ? tHit.subagents.find((u: any) => String(u.id) === subId) : null
                            if (tHit && sHit) {
                              updateTip(e, { kind: 'sub', sub: sHit, task: tHit })
                              return
                            }
                          }
                          const target = e.target?.closest?.(isTaskOrbit ? '[data-sat]' : '[data-spoke]')
                          if (target) {
                            const id = target.getAttribute(isTaskOrbit ? 'data-sat' : 'data-spoke') || ''
                            if (isTaskOrbit) {
                              const hit = activeTasks.find((t: any) => t.id === id)
                              if (hit) updateTip(e, { kind: 'task', task: hit })
                            } else {
                              const gHit = groups.find((g: any) => g.id === id)
                              if (gHit) updateTip(e, { kind: 'group', group: gHit })
                            }
                          } else {
                            setTipState(null)
                          }
                        },
                        onMouseOut: (e: any) => {
                          if (e.target?.closest?.('[data-sub]') || e.target?.closest?.(isTaskOrbit ? '[data-sat]' : '[data-spoke]')) {
                            setHoverId('')
                            setTipState(null)
                          }
                        },
                        onClick: (e: any) => {
                          const subEl = e.target?.closest?.('[data-sub]')
                          if (subEl) {
                            const subId = subEl.getAttribute('data-sub') || ''
                            const taskId = subEl.getAttribute('data-sub-task') || ''
                            const tHit = activeTasks.find((t: any) => t.id === taskId)
                            const sHit = tHit && Array.isArray(tHit.subagents) ? tHit.subagents.find((u: any) => String(u.id) === subId) : null
                            if (tHit && sHit) {
                              if (onSelectSubagent) onSelectSubagent(sHit, tHit)
                              else onSelectTask(tHit)
                              return
                            }
                          }
                          if (isTaskOrbit) {
                            const g = e.target?.closest?.('[data-sat]')
                            const id = g?.getAttribute?.('data-sat')
                            const hit = id ? activeTasks.find((t: any) => t.id === id) : null
                            if (hit) onSelectTask(hit)
                          } else {
                            const sp = e.target?.closest?.('[data-spoke]')
                            const gid = sp?.getAttribute?.('data-spoke')
                            if (gid) selectFocus(gid)
                          }
                        },
                      },
                        h('circle', { cx: ORBIT_CX, cy: ORBIT_CY, r: 122, fill: 'none', stroke: 'var(--sa-err-alert)', strokeOpacity: 0.44, strokeWidth: 1.1, strokeDasharray: '4 4' }),
                        h('circle', { cx: ORBIT_CX, cy: ORBIT_CY, r: 104, fill: 'none', stroke: 'var(--sa-ok-fg)', strokeOpacity: 0.48, strokeWidth: 1.3 }),
                        h('circle', { cx: ORBIT_CX, cy: ORBIT_CY, r: 88.5, fill: 'none', stroke: 'var(--sa-iris)', strokeOpacity: 0.28, strokeWidth: 0.7 }),
                        h('circle', { cx: ORBIT_CX, cy: ORBIT_CY, r: 85.5, fill: 'none', stroke: 'var(--sa-iris)', strokeOpacity: 0.48, strokeWidth: 1.1 }),
                        h('circle', { cx: ORBIT_CX, cy: ORBIT_CY, r: 71, fill: 'none', stroke: 'var(--sa-accent)', strokeOpacity: 0.42, strokeWidth: 1.4 }),
                        h('circle', { cx: ORBIT_CX, cy: ORBIT_CY, r: 55, fill: 'none', stroke: 'var(--sa-plan)', strokeOpacity: 0.46, strokeWidth: 1.1, strokeDasharray: '4 4' }),
                        h('circle', { cx: ORBIT_CX, cy: ORBIT_CY, r: 40, fill: 'none', stroke: 'var(--sa-route)', strokeOpacity: 0.44, strokeWidth: 1.0, strokeDasharray: '2 5' }),
                        h('text', { x: ORBIT_CX, y: ORBIT_CY - 57, textAnchor: 'middle', fontSize: 8, fill: 'var(--sa-plan)', opacity: 0.75 }, '规划'),
                        h('text', { x: ORBIT_CX, y: ORBIT_CY - 73, textAnchor: 'middle', fontSize: 8, fill: 'var(--sa-accent)', opacity: 0.80 }, '执行'),
                        h('text', { x: ORBIT_CX, y: ORBIT_CY - 90, textAnchor: 'middle', fontSize: 8, fill: 'var(--sa-iris)', opacity: 0.80 }, '评审'),
                        h('text', { x: ORBIT_CX, y: ORBIT_CY - 107, textAnchor: 'middle', fontSize: 8, fontWeight: 600, fill: 'var(--sa-ok-fg)', opacity: 0.85 }, '完成'),
                        h('text', { x: ORBIT_CX, y: ORBIT_CY - 125, textAnchor: 'middle', fontSize: 8, fontWeight: 600, fill: 'var(--sa-err-alert)', opacity: 0.82 }, '异常'),
                        h('g', { ref: pingLayerRef }),
                        h('g', { ref: constLayerRef }),
                        h('g', { ref: tetherLayerRef }),
                        h('circle', { cx: ORBIT_CX, cy: ORBIT_CY, r: 35, fill: 'var(--sa-accent-soft)', className: 'sa-orbit-core-glow' }),
                        h('circle', { cx: ORBIT_CX, cy: ORBIT_CY, r: 30, fill: 'var(--sa-surface)', stroke: 'var(--sa-border)', strokeWidth: 3 }),
                        h('circle', {
                          cx: ORBIT_CX, cy: ORBIT_CY, r: 30, fill: 'none', stroke: 'var(--sa-accent)',
                          strokeWidth: 3, strokeLinecap: 'round',
                          strokeDasharray: circ.toFixed(1),
                          strokeDashoffset: arcOffset.toFixed(1),
                          transform: `rotate(-90 ${ORBIT_CX} ${ORBIT_CY})`,
                        }),
                        h('text', { x: ORBIT_CX, y: ORBIT_CY + 3, textAnchor: 'middle', fontSize: 16, fontWeight: 700, fill: 'var(--sa-fg)', fontFamily: 'var(--sa-mono)' }, String(hubCount)),
                        h('text', { x: ORBIT_CX, y: ORBIT_CY + 15, textAnchor: 'middle', fontSize: 8.5, fill: 'var(--sa-muted)' }, hubLabel),
                        h('g', { ref: satLayerRef }),
                      ),
                    ),
                    h('div', { className: 'sa-roster' },
                      ...activeRosterGroups.map((g: any) => {
                        const hasMultipleTasks = (g.tasks?.length ?? 0) > 1
                        const soloTask = !hasMultipleTasks ? (g.tasks?.[0] ?? null) : null
                        const isExpanded = hasMultipleTasks && (isFlatMode || focusedGroup?.id === g.id)
                        const meta = ORBIT_STAGE_META[g.primaryStage] ?? ORBIT_STAGE_META.executing
                        const anyFlash = (g.tasks ?? []).some((t: any) => flashingIds[t.id])
                        const isRowHot = hasMultipleTasks
                          ? (!isTaskOrbit && hoverId === g.id)
                          : (hoverId === g.id || Boolean(soloTask && hoverId === soloTask.id))
                        const rowCls = [
                          'sa-roster-row',
                          g.primaryStage,
                          isExpanded ? 'expanded' : '',
                            isRowHot ? 'hot' : '',
                            hoverId === g.id ? 'hover-pulse' : '',
                            legendFilter && !g.tasks.some((t: any) => t.stage === legendFilter) ? 'dim' : '',
                          g.primaryStage === 'error' ? 'error-alert' : (anyFlash ? 'flashing' : ''),
                        ].filter(Boolean).join(' ')
                        const ratio = hasMultipleTasks
                          ? `${g.doneCount}/${g.tasks.length} 完成`
                          : ''
                        const tipItem = hasMultipleTasks ? { kind: 'group', group: g } : (soloTask ? { kind: 'task', task: soloTask } : { kind: 'group', group: g })
                        return h('div', { key: g.id, className: 'sa-roster-group' },
                          h('div', {
                            className: rowCls,
                            onMouseEnter: (e: any) => {
                              if (hasMultipleTasks) setHoverId(g.id)
                              else setHoverId(isTaskOrbit && soloTask ? soloTask.id : g.id)
                              updateTip(e, tipItem)
                            },
                            onMouseMove: (e: any) => updateTip(e, tipItem),
                            onMouseLeave: () => {
                              setHoverId('')
                              setTipState(null)
                            },
                            onClick: () => {
                              if (!hasMultipleTasks) {
                                if (g.trackId) onOpenTrack(g.trackId)
                                else if (soloTask) onSelectTask(soloTask)
                              } else if (isFlatMode && groups.length === 1) {
                                if (g.trackId) onOpenTrack(g.trackId)
                                else if (g.tasks?.[0]) onSelectTask(g.tasks[0])
                              } else {
                                selectFocus(focusedGroup?.id === g.id ? '' : g.id)
                              }
                            },
                          },
                            h('div', { className: 'sa-roster-left' },
                              renderLegendShape(g.primaryStage, meta.color),
                              h('span', { className: `sa-state-bracket ${g.primaryStage}` }, `[${meta.label}]`),
                              h('span', { className: 'sa-roster-repo' }, g.title),
                              h('span', { className: 'sa-mono', style: { fontSize: 10.5, color: 'var(--sa-muted)', flexShrink: 0 } }, `#${g.key}`),
                              ratio ? h('span', { className: 'sa-group-ratio' }, ratio) : null,
                            ),
                            h('div', { className: 'sa-roster-right' },
                              !hasMultipleTasks && soloTask ? renderSubPill(soloTask) : null,
                              isExpanded
                                ? h('button', {
                                  type: 'button',
                                  className: 'sa-btn sa-btn-ghost sa-btn-sm',
                                  style: { padding: '1px 6px', height: 20, fontSize: 10.5 },
                                  onClick: (e: any) => {
                                    e.stopPropagation()
                                    if (g.trackId) onOpenTrack(g.trackId)
                                    else if (g.tasks?.[0]) onSelectTask(g.tasks[0])
                                  },
                                }, g.trackId ? '总报告' : '报告')
                                : null,
                              h('span', { className: 'sa-meta-time' }, g.elapsed),
                              hasMultipleTasks ? h('span', { style: { fontSize: 12, color: 'var(--sa-muted)', marginLeft: -2 } }, isExpanded ? '▾' : '›') : null,
                            ),
                          ),
                          !hasMultipleTasks && soloTask ? renderSubagentList(soloTask) : null,
                          isExpanded ? h('div', { className: 'sa-roster-children' },
                            ...(g.tasks ?? []).map((t: any) => {
                              const tMeta = ORBIT_STAGE_META[t.stage] ?? ORBIT_STAGE_META.executing
                              const tCls = [
                                'sa-roster-row',
                                t.stage,
                                hoverId === t.id ? 'hot' : '',
                                (hoverId === t.id || hoverId === g.id) ? 'hover-pulse' : '',
                                legendFilter && legendFilter !== t.stage ? 'dim' : '',
                                t.stage === 'error' ? 'error-alert' : (flashingIds[t.id] ? 'flashing' : ''),
                              ].filter(Boolean).join(' ')
                              return h('div', { key: t.id, className: 'sa-roster-group' },
                                h('div', {
                                  className: tCls,
                                  onMouseEnter: (e: any) => { setHoverId(t.id); updateTip(e, { kind: 'task', task: t }) },
                                  onMouseMove: (e: any) => updateTip(e, { kind: 'task', task: t }),
                                  onMouseLeave: () => { setHoverId(''); setTipState(null) },
                                  onClick: (e: any) => { e.stopPropagation(); onSelectTask(t) },
                                },
                                  h('div', { className: 'sa-roster-left' },
                                    renderLegendShape(t.stage, tMeta.color),
                                    h('span', { className: `sa-role-tag ${t.ticketRole === 'worker' ? 'worker' : 'lead'}` }, t.ticketRole === 'worker' ? 'Worker' : 'Lead'),
                                    h('span', { className: `sa-state-bracket ${t.stage}` }, `[${tMeta.label}]`),
                                    h('span', { className: 'sa-roster-repo' }, t.repo),
                                    t.ticketKey ? h('span', { className: 'sa-mono', style: { fontSize: 10.5, color: 'var(--sa-muted)', flexShrink: 0 } }, `#${t.ticketKey}`) : null,
                                  ),
                                  h('div', { className: 'sa-roster-right' },
                                    renderSubPill(t),
                                    h('span', { className: 'sa-meta-time' }, t.elapsed),
                                  ),
                                ),
                                renderSubagentList(t),
                              )
                            }),
                          ) : null,
                        )
                      }),
                      ...completedTasks.slice(0, ORBIT_DONE_LIST_VISIBLE).map(renderDoneRow),
                      hiddenDone.length > 0
                        ? h('button', {
                          type: 'button',
                          key: '__done_toggle',
                          className: 'sa-roster-hidden-note sa-done-list-toggle',
                          'data-testid': 'done-list-toggle',
                          onClick: () => setDoneListExpanded((v: boolean) => !v),
                        }, doneListExpanded ? '收起其余已完成 ▴' : `展开其余 ${hiddenDone.length} 个已完成 ▾`)
                        : null,
                      doneListExpanded && hiddenDone.length > 0
                        ? h('div', {
                          key: '__done_extra',
                          className: 'sa-roster-done-extra',
                          'data-testid': 'done-list-extra',
                        }, ...hiddenDone.map(renderDoneRow))
                        : null,
                      hiddenGroupCount > 0 ? h('div', {
                        key: '__hidden_note',
                        className: 'sa-roster-hidden-note',
                        onClick: onOpenAllExec,
                      }, `已隐藏 ${hiddenGroupCount} 个较早的 Issue · 点击前往「执行」查看全部`) : null,
                    ),
                  ),
                  h('div', { className: 'sa-orbit-legend' },
                    ...ORBIT_LEGEND.map(it => h('span', {
                      key: it.id,
                      className: `sa-lg-item ${legendFilter === it.id ? 'active' : ''}`,
                      onMouseEnter: () => setLegendFilter(it.id),
                      onMouseLeave: () => setLegendFilter(''),
                    },
                      renderLegendShape(it.id, it.color),
                      it.label,
                    )),
                    h('span', { style: { fontSize: 10.5, color: 'var(--sa-muted)', marginLeft: 4 } }, '● Lead · ◎ Worker 双环 · · Subagent 卫星'),
                  ),
                ),
            ) : null,
            tipState ? (() => {
              const item = tipState.item
              if (item?.kind === 'sub') {
                const u = item.sub || {}
                const pt = item.task || {}
                const st = String(u.state || 'running')
                const sm = ORBIT_SUB_META[st] ?? ORBIT_SUB_META.running
                return h('div', { className: 'sa-task-tooltip', style: { left: tipState.x, top: tipState.y } },
                  h('div', { className: 'sa-tip-head' },
                    h('span', { className: 'sa-sub-dot', style: { background: sm.color } }),
                    h('span', { className: `sa-state-bracket ${st === 'running' ? 'executing' : (st === 'starting' ? 'planning' : (st === 'aborted' ? 'done' : st))}` }, `[${sm.label}]`),
                    u.provider ? h('span', { className: 'sa-tag mono' }, String(u.provider)) : null,
                    u.mode ? h('span', { className: 'sa-tag mono' }, String(u.mode)) : null,
                    h('span', { className: 'sa-tag mono' }, u.local ? 'local' : 'external'),
                  ),
                  h('div', { className: 'sa-tip-title' }, [u.name || u.id, u.label].filter(Boolean).join(' · ')),
                  h('div', { className: 'sa-tip-desc' }, `父会话：${pt.repo || pt.sessionId || '—'}${u.currentTool ? ` · 工具：${u.currentTool}` : ''}${u.summary ? ` · ${u.summary}` : ''}`),
                  h('div', { className: 'sa-tip-stats' },
                    h('span', null, `${u.turns ?? 0} 步`),
                    h('span', null, `${u.toolCalls ?? 0} tools`),
                    h('span', null, `耗时 ${fmtElapsed(u.startedAt, u.endedAt)}`),
                    h('span', null, u.local ? '点击打开原生会话' : '点击打开父会话'),
                  ),
                )
              }
              const isTask = item?.kind === 'task'
              const t = isTask ? item.task : null
              const g = !isTask ? item.group : null
              const st = isTask ? (t?.stage || 'executing') : (g?.primaryStage || 'executing')
              const meta = ORBIT_STAGE_META[st] ?? ORBIT_STAGE_META.executing
              const keyText = isTask ? (t?.ticketKey ? `#${t.ticketKey}` : t?.repo) : `#${g?.key}`
              const titleText = isTask ? (t?.title || t?.repo || '') : (g?.title || '')
              const descText = isTask
                ? (t?.desc || t?.groupTitle || '')
                : `共 ${g?.tasks?.length ?? 0} 个子任务（${g?.doneCount ?? 0} 已完成 · ${g?.activeCount ?? 0} 进行中）`
              const stepsVal = isTask ? (t?.steps ?? 0) : (g?.totalSteps ?? 0)
              const toolsVal = isTask ? (t?.toolCalls ?? 0) : (g?.totalTools ?? 0)
              const elapsedVal = isTask ? (t?.elapsed || '0s') : (g?.elapsed || '0s')
              const tsVal = isTask ? (t?.updatedAt || t?.startTs) : g?.updatedAt
              return h('div', {
                className: 'sa-task-tooltip',
                style: { left: tipState.x, top: tipState.y },
              },
                h('div', { className: 'sa-tip-head' },
                  renderLegendShape(st, meta.color),
                  h('span', { className: `sa-state-bracket ${st}` }, `[${meta.label}]`),
                  h('span', { className: 'sa-mono', style: { fontSize: 10.5, color: 'var(--sa-muted)' } }, keyText),
                ),
                titleText ? h('div', { className: 'sa-tip-title' }, titleText) : null,
                descText && descText !== titleText ? h('div', { className: 'sa-tip-desc' }, descText) : null,
                h('div', { className: 'sa-tip-stats' },
                  h('span', null, `${stepsVal} 步`),
                  h('span', null, `${toolsVal} tools`),
                  h('span', null, `耗时 ${elapsedVal}`),
                  tsVal ? h('span', null, fmtClock(tsVal)) : null,
                ),
              )
            })() : null,
          ),
        )
      }

      function SuperAgentDashboard(props: { uiWorkspace: any; getUiWorkspace?: () => any; getService?: (name: string) => any; connection: any }) {
        const { uiWorkspace, getUiWorkspace, getService, connection } = props
        const [snap, setSnap] = useState(null as any)
        const [tab, setTab] = useState('overview')
        const [settingsSub, setSettingsSub] = useState('source')
        const [execFilter, setExecFilter] = useState('active')
        const [triggerFilter, setTriggerFilter] = useState('all')
        const [evalFilter, setEvalFilter] = useState('all')
        const [selectedSessionId, setSelectedSessionId] = useState('')
        const [selectedTrackContent, setSelectedTrackContent] = useState(null as any)
        const [searchQuery, setSearchQuery] = useState('')
        const [glossaryOpen, setGlossaryOpen] = useState(false)
        const [pauseModalOpen, setPauseModalOpen] = useState(false)
        const [toast, setToast] = useState('')
        const [error, setError] = useState('')
        const [busy, setBusy] = useState(false)
        const [metrics, setMetrics] = useState(null as any)
        const [versionChecking, setVersionChecking] = useState(false)
        const [versionCheck, setVersionCheck] = useState(null as any)
        const versionCheckingRef = useRef(false)

        // Composer state
        const [composerText, setComposerText] = useState('')
        const [composerExpanded, setComposerExpanded] = useState(false)
        const [targetMode, setTargetMode] = useState('auto') // auto | new-project | scratch | gl:<repo> | local:<path>
        const [selectedRepos, setSelectedRepos] = useState([] as string[])
        const [issuePolicy, setIssuePolicy] = useState('auto')
        const [projectSlug, setProjectSlug] = useState('')
        const [issueTitle, setIssueTitle] = useState('')
        const [attachSessionId, setAttachSessionId] = useState('')
        const [repoPickerOpen, setRepoPickerOpen] = useState(false)
        const [repoSearch, setRepoSearch] = useState('')
        const [hoveredRepo, setHoveredRepo] = useState('')
        const [modelPicker, setModelPicker] = useState('') // '' | 'router' | 'worker'
        const [dockedKey, setDockedKey] = useState('') // '' | 'q:<id>' | 'r:<reqId>' | 's:<sessionId>'
        const [repoConfirmSelection, setRepoConfirmSelection] = useState([] as string[])
        const [repoConfirmSearch, setRepoConfirmSearch] = useState('')
        const [submittingDemand, setSubmittingDemand] = useState(false)
        const [composerImages, setComposerImages] = useState([] as Array<{ id: string; name: string; mediaType: string; data: string }>)
        const [composerSkills, setComposerSkills] = useState([] as string[])
        const [skillCatalog, setSkillCatalog] = useState([] as Array<{ name: string; description?: string; whenToUse?: string; modelInvocable?: boolean; userInvocable?: boolean }>)
        const [skillPickerOpen, setSkillPickerOpen] = useState(false)
        const [skillQuery, setSkillQuery] = useState('')
        const [skillActiveIndex, setSkillActiveIndex] = useState(0)
        const [skillPickerRefreshNonce, setSkillPickerRefreshNonce] = useState(0)
        const [composerDragOver, setComposerDragOver] = useState(false)
        const [needsViewportHeight, setNeedsViewportHeight] = useState(0)

        // GitLab settings inputs
        const [glTokenDraft, setGlTokenDraft] = useState('')
        const [glTestMsg, setGlTestMsg] = useState('')
        // Source page: compact provider tabs + GitHub settings inputs
        const [sourceProvider, setSourceProvider] = useState(() => {
          try {
            const v = (globalThis as any).localStorage?.getItem?.('dsh-superagent-source-provider')
            return v === 'gitlab' ? 'gitlab' : 'github'
          } catch {
            return 'github'
          }
        })
        const [sourceAdvancedOpen, setSourceAdvancedOpen] = useState(false)
        const [sourceRepoManagerOpen, setSourceRepoManagerOpen] = useState(false)
        const [ghTokenDraft, setGhTokenDraft] = useState('')
        const [ghTestMsg, setGhTestMsg] = useState('')
        const [ghSearchQuery, setGhSearchQuery] = useState('')
        const [ghSearchResults, setGhSearchResults] = useState([] as any[])
        const [ghSearchLoading, setGhSearchLoading] = useState(false)
        const [ghSearchError, setGhSearchError] = useState('')
        const [ghRepoPath, setGhRepoPath] = useState('')
        const [ghRepoLocal, setGhRepoLocal] = useState('')
        const [ghRepoLabel, setGhRepoLabel] = useState('')
        const [decisionKeyDraft, setDecisionKeyDraft] = useState('')
        const [decisionTestMsg, setDecisionTestMsg] = useState('')
        const customDecisionDraftRef = useRef({ baseUrl: '', model: '', protocol: 'openai' } as { baseUrl: string; model: string; protocol: string })
        const [glabLog, setGlabLog] = useState('')
        const [newRepoPath, setNewRepoPath] = useState('')
        const [newRepoLocal, setNewRepoLocal] = useState('')
        const [newRepoLabels, setNewRepoLabels] = useState('')
        const [remoteResults, setRemoteResults] = useState([] as any[])
        const [remoteLocalFallback, setRemoteLocalFallback] = useState([] as any[])
        const [remoteLoading, setRemoteLoading] = useState(false)
        const [remoteOpen, setRemoteOpen] = useState(false)
        const [remoteHint, setRemoteHint] = useState('')
        const [localResults, setLocalResults] = useState([] as any[])
        const [localLoading, setLocalLoading] = useState(false)
        const [localOpen, setLocalOpen] = useState(false)
        const [selectedCloneUrl, setSelectedCloneUrl] = useState('')
        const [selectedRemoteUncloned, setSelectedRemoteUncloned] = useState(false)
        const [cloningRepo, setCloningRepo] = useState(false)
        const [checkedRemoteMap, setCheckedRemoteMap] = useState({} as Record<string, { repo: string; localPath: string; branch: string; cloneUrl?: string }>)
        const [checkedLocalMap, setCheckedLocalMap] = useState({} as Record<string, { repo: string; localPath: string; branch: string; name: string }>)
        const [discoveredBatch, setDiscoveredBatch] = useState([] as any[])
        const [scanningBatch, setScanningBatch] = useState(false)
        const [draftSettings, setDraftSettings] = useState(null as any)
        const [worktreeRootPreview, setWorktreeRootPreview] = useState(null as any)
        const [worktreeRootError, setWorktreeRootError] = useState('')
        const [worktreeConfirmModal, setWorktreeConfirmModal] = useState(null as any)
        const [filteredOpen, setFilteredOpen] = useState(false)
        const [ticketReplies, setTicketReplies] = useState({} as Record<string, string>)
        const [ticketSpawnDrafts, setTicketSpawnDrafts] = useState({} as Record<string, { repo: string; title: string; mandate: string }>)
        const [selectedTrackId, setSelectedTrackId] = useState('')
        const [selectedTicketId, setSelectedTicketId] = useState('')
        const [sessionReportState, setSessionReportState] = useState(null as any)
        const [trackReportState, setTrackReportState] = useState(null as any)
        const [reportViewMode, setReportViewMode] = useState('rendered') // rendered | raw
        const [proofViewer, setProofViewer] = useState(null as any)
        const [artifactPreview, setArtifactPreview] = useState(null as any)
        const [expandedSubIds, setExpandedSubIds] = useState({} as Record<string, boolean>)
        const [issueInputText, setIssueInputText] = useState('')
        const [issueInputMode, setIssueInputMode] = useState('reply_session') // reply_session | auto | ask_only | dispatch
        const [issueAsking, setIssueAsking] = useState(false)
        const [issueQaTurns, setIssueQaTurns] = useState([] as any[])
        const [questionDrafts, setQuestionDrafts] = useState({} as Record<string, Record<string, { selected: string[]; custom: string; skipped?: boolean }>>)
        const [questionItemIndex, setQuestionItemIndex] = useState({} as Record<string, number>)
        const [questionSubmitting, setQuestionSubmitting] = useState('')
        const prevIssueBusyRef = useRef({ key: '', busy: 0, ts: 0 })
        const [liveCollapsed, setLiveCollapsed] = useState(() => {
          try {
            return (globalThis as any).localStorage?.getItem?.('dsh-superagent-orbit-collapsed') === '1'
          } catch {
            return false
          }
        })

        // Shared DSH-matching content width axis & symmetric drag-resize handles
        const [containerWidth, setContainerWidth] = useState(1100)
        const [userWidth, setUserWidth] = useState(() => {
          try {
            const raw = (globalThis as any).localStorage?.getItem?.('dsh-superagent-content-width')
            const num = raw ? Number(raw) : NaN
            return Number.isFinite(num) && num >= 640 ? Math.round(num) : null
          } catch {
            return null
          }
        })
        const [draggingWidth, setDraggingWidth] = useState(false)
        const [handlePointerY, setHandlePointerY] = useState('50%')

        const rootRef = useRef(null as any)
        const textareaRef = useRef(null as any)
        const composerCardRef = useRef(null as any)
        const imageFileInputRef = useRef(null as any)
        const skillCatalogAtRef = useRef(0)
        const slashTriggerRef = useRef(null as { start: number; end: number; query: string } | null)
        const slashDismissedRef = useRef(null as { start: number; query: string } | null)
        const needsListRef = useRef(null as any)
        const composerDockRef = useRef('')
        const toastTimerRef = useRef(null as any)
        const lastCompletionIdRef = useRef('')
        const remoteTimerRef = useRef(null as any)
        const localTimerRef = useRef(null as any)
        const remoteSeqRef = useRef(0)
        const localSeqRef = useRef(0)
        composerDockRef.current = dockedKey

        useEffect(() => {
          const el = rootRef.current
          const RO = (globalThis as any).ResizeObserver
          if (!el || typeof RO === 'undefined') return
          const update = (w: number) => {
            if (w > 0) setContainerWidth(Math.round(w))
          }
          update(el.clientWidth || el.getBoundingClientRect?.().width || 1100)
          const ro = new RO((entries: any[]) => {
            const w = entries?.[0]?.contentRect?.width
            if (typeof w === 'number' && w > 0) update(w)
          })
          ro.observe(el)
          return () => ro.disconnect()
        }, [])

        const effectiveWidth = Math.max(320, containerWidth - 32)
        const showWidthHandles = false

        const startWidthDrag = (e: any) => {
          const rootEl = rootRef.current
          if (!rootEl) return
          e.preventDefault()
          e.stopPropagation()
          const target = e.currentTarget
          try { target?.setPointerCapture?.(e.pointerId) } catch { /* ignore */ }
          setDraggingWidth(true)
          let latestWidth = effectiveWidth
          const onMove = (ev: any) => {
            const rect = rootEl.getBoundingClientRect()
            const center = rect.left + rect.width / 2
            const minW = Math.min(640, Math.floor(rect.width - 32))
            const maxW = Math.max(minW, Math.floor(rect.width - 48))
            const next = Math.round(Math.max(minW, Math.min(maxW, 2 * Math.abs(ev.clientX - center))))
            latestWidth = next
            setUserWidth(next)
            const relY = Math.max(0, Math.min(rect.height, ev.clientY - rect.top))
            setHandlePointerY(`${Math.round(relY)}px`)
          }
          const onUp = () => {
            setDraggingWidth(false)
            try { (globalThis as any).localStorage?.setItem?.('dsh-superagent-content-width', String(latestWidth)) } catch { /* ignore */ }
            const win = (globalThis as any).window ?? globalThis
            win.removeEventListener?.('pointermove', onMove)
            win.removeEventListener?.('pointerup', onUp)
            win.removeEventListener?.('pointercancel', onUp)
          }
          const win = (globalThis as any).window ?? globalThis
          win.addEventListener?.('pointermove', onMove)
          win.addEventListener?.('pointerup', onUp)
          win.addEventListener?.('pointercancel', onUp)
        }

        const resetWidthDefault = (e: any) => {
          e.preventDefault()
          e.stopPropagation()
          setUserWidth(null)
          try { (globalThis as any).localStorage?.removeItem?.('dsh-superagent-content-width') } catch { /* ignore */ }
          showToast('已恢复默认宽度')
        }

        const showToast = useCallback((msg: string) => {
          setToast(msg)
          if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
          toastTimerRef.current = setTimeout(() => setToast(''), 2600)
        }, [])

        const handleVersionCheckUpdate = useCallback(async () => {
          if (versionCheckingRef.current) return
          versionCheckingRef.current = true
          setVersionChecking(true)
          let timer: any = null
          try {
            const remotePm = getService?.('remote.pluginManager') ?? getService?.('remote')?.pluginManager
            if (!remotePm || typeof remotePm.listVersions !== 'function') {
              throw new Error('宿主插件管理服务不可用')
            }
            let res: any
            try {
              res = await Promise.race([
                Promise.resolve(remotePm.listVersions(PACKAGE, {})),
                new Promise((_resolve, reject) => {
                  timer = setTimeout(() => reject(new Error('版本检查超时，请稍后重试')), 30000)
                }),
              ])
            } finally {
              if (timer) clearTimeout(timer)
            }
            const unwrapped = unwrapPluginVersionList(res)
            if (unwrapped.error || !unwrapped.list) throw new Error(unwrapped.error || '版本查询失败')
            const list = unwrapped.list
            if (list.status !== 'listed') {
              throw new Error(list.reason && String(list.reason).trim() ? String(list.reason).trim() : '当前安装来源不支持在线版本检查')
            }
            const installed = typeof list.installed === 'string' ? list.installed : ''
            const candidate = pickPluginUpdateCandidate(list)
            const target = candidate?.version
            if (candidate && target && target !== installed) {
              const nav = getService?.('pluginNavigation')
              if (!nav || typeof nav.openBundle !== 'function') {
                throw new Error('宿主未提供插件详情页导航服务')
              }
              setVersionCheck({ status: 'update-available', installed, targetVersion: target, checkedAt: Date.now() })
              nav.openBundle(PACKAGE)
              void alignOpenedPluginDetailVersion(PACKAGE, target).then((verified: boolean) => {
                setVersionCheck((prev: any) => prev && prev.targetVersion === target ? { ...prev, pageVerified: verified } : prev)
              })
            } else {
              setVersionCheck({ status: 'up-to-date', installed, checkedAt: Date.now() })
              showToast(`当前已是最新版本（v${installed || '未知'}）`)
            }
          } catch (err: any) {
            const msg = err instanceof Error ? err.message : String(err)
            setVersionCheck({ status: 'error', message: msg, checkedAt: Date.now() })
            showToast('版本检查失败：' + msg)
          } finally {
            versionCheckingRef.current = false
            setVersionChecking(false)
          }
        }, [getService, showToast])

        const applySnapshot = useCallback((next: any) => {
          if (!next) return
          setSnap(next)
          setError('')
          setDraftSettings((prev: any) => prev ?? (next.settings ? { ...next.settings } : null))
          const latest = next.completions?.[0]
          if (latest && !latest.read && latest.id !== lastCompletionIdRef.current) {
            if (lastCompletionIdRef.current && next.settings?.notifyScope === 'with_done' && next.settings?.notifyDesktop) {
              try {
                const Notif = (globalThis as any).Notification
                if (Notif && Notif.permission === 'granted') {
                  new Notif(`SuperAgent · ${latest.ticketKey} 已完成`, { body: latest.summary })
                }
              } catch { /* ignore */ }
            }
            lastCompletionIdRef.current = latest.id
          }
        }, [])

        const refresh = useCallback(async () => {
          try {
            const next = await callRpc(connection, 'snapshot', {})
            applySnapshot(next)
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
          }
        }, [connection, applySnapshot])

        useEffect(() => {
          injectStyles()
          void refresh()
          const timer = setInterval(() => { void refresh() }, 5000)
          return () => {
            clearInterval(timer)
            if (remoteTimerRef.current) clearTimeout(remoteTimerRef.current)
            if (localTimerRef.current) clearTimeout(localTimerRef.current)
          }
        }, [refresh])

        const hasComposerDraft = Boolean(composerText.trim() || composerImages.length > 0)
        const collapseComposer = () => {
          setRepoPickerOpen(false)
          setModelPicker('')
          setSkillPickerOpen(false)
          setComposerExpanded(false)
          // Blur composer focus so mini-React harness captureFocus() cannot re-focus and re-expand
          try { textareaRef.current?.blur?.() } catch { /* ignore */ }
          const doc = (globalThis as any).document
          const active = doc?.activeElement
          if (active && typeof active.blur === 'function' && isDomNodeInside(composerCardRef.current, active)) {
            try { active.blur() } catch { /* ignore */ }
          }
        }

        useEffect(() => {
          if (dockedKey) setComposerExpanded(true)
        }, [dockedKey])

        useEffect(() => {
          if (tab !== 'overview') {
            setComposerExpanded(false)
            setRepoPickerOpen(false)
            setModelPicker('')
            setSkillPickerOpen(false)
          }
        }, [tab])

        useEffect(() => {
          const doc = (globalThis as any).document
          if (!doc || typeof doc.addEventListener !== 'function') return
          const onPointerDown = (e: any) => {
            const card = composerCardRef.current
            if (!card || isDomNodeInside(card, e?.target)) return
            if (!composerExpanded && !repoPickerOpen && !modelPicker && !skillPickerOpen) return
            collapseComposer()
          }
          const onFocusIn = (e: any) => {
            const card = composerCardRef.current
            if (!card || isDomNodeInside(card, e?.target)) return
            if (repoPickerOpen || modelPicker || skillPickerOpen) return
            if (!hasComposerDraft) setComposerExpanded(false)
          }
          doc.addEventListener('pointerdown', onPointerDown)
          doc.addEventListener('focusin', onFocusIn)
          return () => {
            doc.removeEventListener?.('pointerdown', onPointerDown)
            doc.removeEventListener?.('focusin', onFocusIn)
          }
        }, [composerExpanded, hasComposerDraft, repoPickerOpen, modelPicker, skillPickerOpen])

        useEffect(() => {
          if (tab !== 'overview') return
          const el = needsListRef.current
          if (!el) return
          const RO = (globalThis as any).ResizeObserver
          const measure = () => {
            const cards = (Array.from(el.children) as any[]).filter((node: any) => node.classList?.contains('sa-task-card'))
            const firstThree = cards.slice(0, 3)
            const heights = firstThree.map((card: any) => Number(card.offsetHeight || 0))
            // Skip measurements taken before layout/fonts settle (offsetHeight 0);
            // the rAF and ResizeObserver follow-ups will fill the real 3-card height.
            if (heights.some((h: number) => h <= 0)) return
            const gap = 8
            const next = heights.reduce((sum: number, h: number) => sum + h, 0)
              + gap * Math.max(0, firstThree.length - 1)
            setNeedsViewportHeight(Math.round(next))
          }
          measure()
          const rafFn = (globalThis as any).requestAnimationFrame
          const cafFn = (globalThis as any).cancelAnimationFrame
          const rafId = typeof rafFn === 'function' ? rafFn(() => measure()) : 0
          let ro: any
          let timer: any
          if (typeof RO !== 'undefined') {
            ro = new RO(measure)
            ro.observe(el)
            for (const child of Array.from(el.children)) ro.observe(child)
          } else {
            timer = setTimeout(measure, 80)
          }
          return () => {
            if (rafId && typeof cafFn === 'function') cafFn(rafId)
            if (ro) ro.disconnect()
            if (timer) clearTimeout(timer)
          }
        }, [tab, snap])

        useEffect(() => {
          setComposerImages([])
        }, [dockedKey, tab])

        const loadSessionReport = useCallback(async (sessionId: string) => {
          if (!sessionId) return
          setSessionReportState({ sessionId, loading: true, markdown: '', acceptance: null, error: '' })
          try {
            const res = await callRpc(connection, 'session/report', { sessionId })
            setSessionReportState({
              sessionId,
              loading: false,
              markdown: res?.markdown ?? '',
              acceptance: res?.acceptance ?? null,
              error: '',
            })
            if (Array.isArray(res?.qaHistory)) setIssueQaTurns(res.qaHistory)
            if (res?.snapshot) applySnapshot(res.snapshot)
          } catch (err) {
            setSessionReportState({
              sessionId,
              loading: false,
              markdown: '',
              acceptance: null,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }, [connection, applySnapshot])

        const loadTrackReport = useCallback(async (trackId: string, regenerate = false) => {
          if (!trackId) return
          setTrackReportState((prev: any) => ({
            trackId,
            loading: true,
            summaryMarkdown: prev?.trackId === trackId ? prev.summaryMarkdown : '',
            summaryModel: prev?.trackId === trackId ? prev.summaryModel : '',
            subReports: prev?.trackId === trackId ? (prev.subReports ?? []) : [],
            error: '',
          }))
          try {
            const res = await callRpc(connection, 'track/report', { trackId, regenerate })
            setTrackReportState({
              trackId,
              loading: false,
              summaryMarkdown: res?.summaryMarkdown ?? '',
              summaryModel: res?.summaryModel ?? '',
              summaryUpdatedAt: res?.summaryUpdatedAt,
              subReports: Array.isArray(res?.subReports) ? res.subReports : [],
              error: '',
            })
            if (Array.isArray(res?.qaHistory)) setIssueQaTurns(res.qaHistory)
            if (res?.snapshot) applySnapshot(res.snapshot)
          } catch (err) {
            setTrackReportState({
              trackId,
              loading: false,
              summaryMarkdown: '',
              summaryModel: '',
              subReports: [],
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }, [connection, applySnapshot])

        const openProofArtifact = useCallback(async (sessionId: string, filePath: string) => {
          setProofViewer({ sessionId, filePath, loading: true, name: filePath.split('/').pop() || 'artifact', kind: 'log', error: '' })
          try {
            const res = await callRpc(connection, 'session/proof-file', { sessionId, filePath })
            setProofViewer({
              sessionId,
              filePath,
              loading: false,
              kind: res?.kind ?? 'log',
              name: res?.name ?? filePath.split('/').pop(),
              content: res?.content,
              dataUrl: res?.dataUrl,
              error: '',
            })
          } catch (err) {
            setProofViewer({
              sessionId,
              filePath,
              loading: false,
              kind: 'log',
              name: filePath.split('/').pop() || 'artifact',
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }, [connection])

        const copyText = useCallback(async (text: string, label = '已复制 Markdown') => {
          try {
            await (globalThis as any).navigator?.clipboard?.writeText?.(text)
            showToast(label)
          } catch {
            showToast('复制失败，请手动选中复制')
          }
        }, [showToast])

        const fetchArtifact = useCallback(async (filePath: string, ctx?: any) => {
          return await callRpc(connection, 'artifact/read', {
            filePath,
            ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
            ...(ctx?.trackId ? { trackId: ctx.trackId } : {}),
            ...(ctx?.ticketId ? { ticketId: ctx.ticketId } : {}),
            ...(ctx?.baseDir ? { baseDir: ctx.baseDir } : {}),
          })
        }, [connection])

        const openArtifactExternal = useCallback(async (filePath: string, ctx?: any) => {
          try {
            const res = await callRpc(connection, 'artifact/open-external', {
              filePath,
              ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
              ...(ctx?.trackId ? { trackId: ctx.trackId } : {}),
              ...(ctx?.ticketId ? { ticketId: ctx.ticketId } : {}),
              ...(ctx?.baseDir ? { baseDir: ctx.baseDir } : {}),
            })
            showToast(`已在系统默认应用中打开：${res?.name || hrefDisplayName(filePath)}`)
          } catch (err) {
            showToast(`打开失败：${err instanceof Error ? err.message : String(err)}`)
          }
        }, [connection, showToast])

        const openImageLightbox = useCallback((info: any, ctx?: any) => {
          setArtifactPreview({
            loading: false,
            error: '',
            kind: 'image',
            name: info.name || hrefDisplayName(info.src || ''),
            alt: info.alt || '',
            filePath: info.src || info.resolvedPath || '',
            resolvedPath: info.resolvedPath || info.src || '',
            dataUrl: info.dataUrl || info.src || '',
            mimeType: info.mimeType,
            sizeBytes: info.sizeBytes,
            isRemote: Boolean(info.isRemote),
            viewMode: 'preview',
            zoomFull: false,
            ctx: ctx || {},
            history: [],
          })
        }, [])

        const openArtifactPreview = useCallback(async (filePath: string, ctx?: any, pushHistory = false) => {
          const cleanCtx = {
            ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
            ...(ctx?.trackId ? { trackId: ctx.trackId } : {}),
            ...(ctx?.ticketId ? { ticketId: ctx.ticketId } : {}),
            ...(ctx?.baseDir ? { baseDir: ctx.baseDir } : {}),
          }
          setArtifactPreview((prev: any) => {
            const nextHistory = pushHistory && prev && !prev.loading
              ? [...(Array.isArray(prev.history) ? prev.history : []), { ...prev, history: undefined }]
              : (pushHistory && Array.isArray(prev?.history) ? prev.history : [])
            return {
              loading: true,
              error: '',
              kind: classifyHrefKind(filePath) === 'file' ? 'text' : classifyHrefKind(filePath),
              name: hrefDisplayName(filePath),
              filePath,
              resolvedPath: filePath,
              viewMode: 'preview',
              zoomFull: false,
              isRemote: isRemoteUrl(filePath),
              ctx: cleanCtx,
              history: nextHistory,
            }
          })
          try {
            const res = await fetchArtifact(filePath, cleanCtx)
            setArtifactPreview((prev: any) => {
              if (!prev || prev.filePath !== filePath) return prev
              return {
                ...prev,
                loading: false,
                error: '',
                kind: res?.kind ?? 'text',
                name: res?.name ?? hrefDisplayName(filePath),
                resolvedPath: res?.resolvedPath ?? filePath,
                sizeBytes: res?.sizeBytes,
                mimeType: res?.mimeType,
                dataUrl: res?.dataUrl,
                content: res?.content,
                truncated: Boolean(res?.truncated),
                viewMode: 'preview',
              }
            })
          } catch (err) {
            setArtifactPreview((prev: any) => {
              if (!prev || prev.filePath !== filePath) return prev
              return {
                ...prev,
                loading: false,
                error: err instanceof Error ? err.message : String(err),
              }
            })
          }
        }, [fetchArtifact])

        const makeMdOpts = (ctx: any = {}, extra: any = {}) => ({
          ...extra,
          MdImageComp: MdLocalImage,
          sessionId: ctx?.sessionId || undefined,
          trackId: ctx?.trackId || undefined,
          ticketId: ctx?.ticketId || undefined,
          baseDir: ctx?.baseDir || undefined,
          fetchArtifact,
          onOpenFile: (href: string) => { void openArtifactPreview(href, ctx, Boolean(extra.pushHistory)) },
          onOpenImage: (info: any) => { openImageLightbox(info, ctx) },
        })

        useEffect(() => {
          if (!artifactPreview) return
          const win = (globalThis as any).window
          if (!win?.addEventListener) return
          const onKeyDown = (e: any) => {
            if (e?.key === 'Escape') setArtifactPreview(null)
          }
          win.addEventListener('keydown', onKeyDown)
          return () => { win.removeEventListener?.('keydown', onKeyDown) }
        }, [Boolean(artifactPreview)])

        useEffect(() => {
          if (selectedSessionId) {
            setProofViewer(null)
            setIssueInputText('')
            setIssueQaTurns([])
            void loadSessionReport(selectedSessionId)
          }
        }, [selectedSessionId, loadSessionReport])

        useEffect(() => {
          if (selectedTrackId) {
            setProofViewer(null)
            setIssueInputText('')
            setIssueQaTurns([])
            void loadTrackReport(selectedTrackId, false)
          }
        }, [selectedTrackId, loadTrackReport])

        const runRemoteSearch = useCallback(async (query: string) => {
          const seq = ++remoteSeqRef.current
          setRemoteLoading(true)
          try {
            const [remRes, locRes] = await Promise.all([
              callRpc(connection, 'gitlab/projects/search', { query }).catch((err: any) => ({ projects: [], error: err instanceof Error ? err.message : String(err) })),
              callRpc(connection, 'gitlab/local/search', { query }).catch(() => ({ dirs: [] })),
            ])
            if (seq !== remoteSeqRef.current) return
            const projects = Array.isArray(remRes?.projects) ? remRes.projects : []
            const seenRepos = new Set(projects.map((p: any) => String(p.repo ?? '').toLowerCase()))
            const fallback = (Array.isArray(locRes?.dirs) ? locRes.dirs : []).filter((d: any) =>
              d.isGit && d.repo && !seenRepos.has(String(d.repo).toLowerCase()),
            )
            setRemoteResults(projects)
            setRemoteLocalFallback(fallback)
            setRemoteHint(remRes?.error || '')
          } finally {
            if (seq === remoteSeqRef.current) setRemoteLoading(false)
          }
        }, [connection])

        const scheduleRemoteSearch = useCallback((query: string, immediate = false) => {
          if (remoteTimerRef.current) clearTimeout(remoteTimerRef.current)
          if (immediate) {
            void runRemoteSearch(query)
          } else {
            remoteTimerRef.current = setTimeout(() => { void runRemoteSearch(query) }, 250)
          }
        }, [runRemoteSearch])

        const runLocalSearch = useCallback(async (query: string) => {
          const seq = ++localSeqRef.current
          setLocalLoading(true)
          try {
            const res = await callRpc(connection, 'gitlab/local/search', { query }).catch(() => ({ dirs: [] }))
            if (seq !== localSeqRef.current) return
            setLocalResults(Array.isArray(res?.dirs) ? res.dirs : [])
          } finally {
            if (seq === localSeqRef.current) setLocalLoading(false)
          }
        }, [connection])

        const scheduleLocalSearch = useCallback((query: string, immediate = false) => {
          if (localTimerRef.current) clearTimeout(localTimerRef.current)
          if (immediate) {
            void runLocalSearch(query)
          } else {
            localTimerRef.current = setTimeout(() => { void runLocalSearch(query) }, 200)
          }
        }, [runLocalSearch])

        const runRpc = useCallback(async (endpoint: string, payload: unknown, okMsg?: string) => {
          setBusy(true)
          try {
            const res = await callRpc(connection, endpoint, payload)
            if (res?.snapshot) applySnapshot(res.snapshot)
            if (okMsg) showToast(okMsg)
            return res
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err))
            return undefined
          } finally {
            setBusy(false)
          }
        }, [connection, applySnapshot, showToast])

        const settings = snap?.settings ?? {}
        const workspaces = snap?.workspaces ?? []
        const requests = snap?.requests ?? []
        const sessions = snap?.sessions ?? []
        const questions = snap?.questions ?? []
        const gitlabRepos = snap?.gitlabRepos ?? []
        const gitlabFiltered = snap?.gitlabFiltered ?? []
        const githubRepos = snap?.githubRepos ?? []
        const githubFiltered = snap?.githubFiltered ?? []
        const githubHostKey = sourceHostKey(settings.githubHost || 'https://github.com') || 'github.com'
        const gitlabHostKey = sourceHostKey(settings.gitlabHost || '')
        const isKnownGitHubHost = (rawHost: any): boolean => {
          const h = sourceHostKey(rawHost)
          if (!h) return false
          return h === 'github.com' || (h === githubHostKey && h !== gitlabHostKey)
        }
        const tracks = snap?.tracks ?? []
        const tickets = snap?.tickets ?? []
        const remoteQueue = snap?.remoteQueue ?? { running: [], queue: [], starts: [] }
        const worktrees = snap?.worktrees ?? []
        const evals = snap?.evals ?? []
        const llmCatalog = snap?.llmCatalog ?? []
        const orchestratorCombos = snap?.orchestratorCombos ?? [{ id: 'orchestrator', name: 'Orchestrator（默认）' }]
        const glabStatus = snap?.glabStatus
        const runtimeMeta = snap?.runtime ?? {}
        const routerHasError = runtimeMeta.routerState === 'error' || Boolean(runtimeMeta.routerError)
        const paused = Boolean(runtimeMeta.paused)
        const resumableCount = sessions.filter((s: any) => s.state === 'queued' && (s.haltedForResume || Boolean(s.pendingPrompt))).length
          + requests.filter((r: any) => r.state === 'queued' && (!Array.isArray(r.dispatchIds) || r.dispatchIds.length === 0) && !r.attachedSessionId).length
        const handleHaltAll = async () => {
          const res = await runRpc('runtime/halt', {})
          if (res?.result) {
            const r = res.result
            showToast(`已停止 ${r.haltedSessions} 个运行中任务（共 ${r.resumableCount} 个待续跑），可安全重启并在重启后点击「续跑」`)
          }
        }
        const handleResumeAll = async () => {
          const res = await runRpc('runtime/resume', {})
          if (res?.result) {
            const r = res.result
            showToast(`已恢复运行，续跑 ${r.resumedSessions + r.resumedRequests} 个任务${r.remainingQueued > 0 ? `（${r.remainingQueued} 个排队中）` : ''}`)
          }
        }
        const activeSlots = snap?.activeSlots ?? 0
        const maxSlots = snap?.maxSlots ?? settings.maxConcurrentWorkers ?? 10

        useEffect(() => {
          let alive = true
          callRpc(connection, 'skills/list', {}).then((res: any) => {
            if (!alive) return
            setSkillCatalog(Array.isArray(res?.skills) ? res.skills : [])
            skillCatalogAtRef.current = Date.now()
          }).catch(() => { /* ignore unavailable skill catalog */ })
          return () => { alive = false }
        }, [connection, skillPickerRefreshNonce])

        // Auto-refresh Issue report & QA timeline when linked follow-up tasks or summary finish.
        useEffect(() => {
          if (selectedTrackId) {
            const tr = tracks.find((t: any) => t.id === selectedTrackId)
            const linked = sessions.filter((x: any) => x.trackId === selectedTrackId || (tr?.sessionIds ?? []).includes(x.id))
            const activeSessCount = linked.filter((x: any) => x.state === 'running' || x.state === 'starting' || x.state === 'queued' || x.state === 'pending').length
            const activeReqCount = requests.filter((r: any) => r.trackId === selectedTrackId && !r.attachedSessionId && (r.state === 'routing' || r.state === 'queued')).length
            const curBusy = activeSessCount + activeReqCount + (tr?.summaryGenerating ? 1 : 0)
            const curTs = Number(tr?.summaryUpdatedAt || 0)
            const key = `trk:${selectedTrackId}`
            const prev = prevIssueBusyRef.current
            if (prev.key === key && ((prev.busy > 0 && curBusy === 0) || (curTs > prev.ts))) {
              void loadTrackReport(selectedTrackId, false)
            }
            prevIssueBusyRef.current = { key, busy: curBusy, ts: curTs }
          } else if (selectedSessionId) {
            const s = sessions.find((x: any) => x.id === selectedSessionId)
            if (s && !s.trackId) {
              const curBusy = (s.state === 'running' || s.state === 'starting' || s.state === 'queued' || s.state === 'pending') ? 1 : 0
              const curTs = Number(s.updatedAt || 0)
              const key = `sess:${selectedSessionId}`
              const prev = prevIssueBusyRef.current
              if (prev.key === key && prev.busy > 0 && curBusy === 0) {
                void loadSessionReport(selectedSessionId)
              }
              prevIssueBusyRef.current = { key, busy: curBusy, ts: curTs }
            }
          }
        }, [selectedTrackId, selectedSessionId, tracks, sessions, requests, loadTrackReport, loadSessionReport])

        const openQuestions = questions.filter((q: any) => q.state === 'queued' || q.state === 'triaging' || q.state === 'pending_human')
        const clarifyReqs = requests.filter((r: any) => r.state === 'clarifying')
        const failedSessions = sessions.filter((s: any) => s.state === 'failed')
        const failedRequests = requests.filter((r: any) => r.state === 'failed')
        const reviewSessions = sessions.filter((s: any) => s.awaitingReview && s.state !== 'done' && s.state !== 'aborted')

        // Aggregate multi-worktree/multi-session Tracks into a single user-level review item.
        const reviewCardsMeta: Array<{ track?: any; linked?: any[]; session?: any }> = []
        const seenReviewTracks = new Set<string>()
        for (const s of reviewSessions) {
          const tid = s.trackId
          if (tid) {
            const track = tracks.find((tr: any) => tr.id === tid)
            const linked = sessions.filter((x: any) => x.trackId === tid || (track?.sessionIds ?? []).includes(x.id))
            if (track && linked.length >= 2) {
              if (seenReviewTracks.has(tid)) continue
              seenReviewTracks.add(tid)
              const stillActive = linked.some((x: any) => x.state === 'running' || x.state === 'starting' || x.state === 'queued')
              if (!stillActive) reviewCardsMeta.push({ track, linked })
              continue
            }
          }
          reviewCardsMeta.push({ session: s })
        }
        // Fallback for multi-session Tracks whose sub-tasks finished under pre-0.2.1 (idle with awaitingReview === undefined).
        for (const track of tracks) {
          if (seenReviewTracks.has(track.id)) continue
          const linked = sessions.filter((x: any) => x.trackId === track.id || (track.sessionIds ?? []).includes(x.id))
          if (linked.length < 2) continue
          const stillActive = linked.some((x: any) => x.state === 'running' || x.state === 'starting' || x.state === 'queued')
          const hasPendingReview = linked.some((x: any) => (x.state === 'idle' && x.awaitingReview !== false) || (x.awaitingReview && x.state !== 'done' && x.state !== 'aborted'))
          if (!stillActive && hasPendingReview) {
            seenReviewTracks.add(track.id)
            reviewCardsMeta.push({ track, linked })
          }
        }

        const attentionCount = clarifyReqs.length + openQuestions.length + failedSessions.length + failedRequests.length + reviewCardsMeta.length

        const settingsDirty = draftSettings && snap?.settings
          ? JSON.stringify(draftSettings) !== JSON.stringify(snap.settings)
          : false

        const openNativeSession = (sessionId: string) => {
          try {
            const ws = getUiWorkspace?.() ?? uiWorkspace
            if (ws?.openSession) {
              ws.openSession(sessionId)
              return
            }
            if (ws?.selectSession) {
              ws.selectSession(sessionId)
              return
            }
            showToast(`无法跳转：未检测到宿主 uiWorkspace（会话 ID：${sessionId}）`)
          } catch (err) {
            showToast(`打开会话失败（${sessionId}）：${err instanceof Error ? err.message : String(err)}`)
          }
        }

        const returnToOverview = () => {
          setSelectedTrackId('')
          setSelectedSessionId('')
          setSelectedTrackContent(null)
          setProofViewer(null)
          setDockedKey('')
          setTab('overview')
          void refresh()
        }

        const renderArtifactTags = (items: any, keyPrefix: string) => {
          const list = Array.isArray(items) ? items.filter((a: any) => a && a.url) : []
          if (list.length === 0) return null
          return h('div', { className: 'sa-artifact-tags', onClick: (e: any) => e.stopPropagation() },
            ...list.map((a: any, idx: number) => {
              const v = artifactTagView(a)
              return h('a', {
                key: a.key || `${keyPrefix}-${idx}`,
                href: String(a.url),
                target: '_blank',
                rel: 'noopener noreferrer',
                className: v.cls,
                title: v.title,
                'data-artifact-key': a.key || `${keyPrefix}-${idx}`,
                'data-artifact-kind': a.kind || '',
                onClick: (e: any) => e.stopPropagation(),
              }, h('span', null, v.label), v.statusText ? h('span', { className: 'sa-artifact-status' }, ` · ${v.statusText}`) : null)
            }),
          )
        }

        const openIssueForSession = (sessionId: string) => {
          const sess = sessions.find((x: any) => x.id === sessionId)
          setDockedKey('')
          setSelectedTrackContent(null)
          setProofViewer(null)
          if (sess?.trackId) {
            setSelectedTrackId(sess.trackId)
            setSelectedSessionId('')
          } else {
            setSelectedTrackId('')
            setSelectedSessionId(sessionId)
          }
          setTab('execution')
        }

        const openNewDemand = () => {
          setTab('overview')
          setSelectedSessionId('')
          setDockedKey('')
          setAttachSessionId('')
          setModelPicker('')
          setRepoPickerOpen(false)
          setTimeout(() => { textareaRef.current?.focus?.() }, 30)
        }

        const patchSettingImmediate = async (patch: Record<string, unknown>, msg?: string) => {
          setDraftSettings((prev: any) => ({ ...(prev ?? settings), ...patch }))
          const res = await runRpc('config/update', patch, msg)
          if (res?.snapshot?.settings) {
            const nextSettings = res.snapshot.settings
            setDraftSettings((prev: any) => {
              if (!prev) return { ...nextSettings }
              const updated = { ...prev }
              for (const k of Object.keys(patch)) {
                if (k in nextSettings) updated[k] = nextSettings[k]
              }
              return updated
            })
          }
        }

        const previewWorktreeRoot = async (raw: string) => {
          try {
            const res = await callRpc(connection, 'worktree/validate', { path: raw })
            setWorktreeRootPreview(res)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            setWorktreeRootPreview({ ok: false, path: '', exists: false, needsCreate: false, error: msg })
          }
        }

        const cancelWorktreeRootCreation = () => {
          setWorktreeConfirmModal(null)
          setDraftSettings((prev: any) => ({ ...(prev ?? settings), worktreeRoot: settings.worktreeRoot }))
          setWorktreeRootError('')
          setWorktreeRootPreview(null)
          showToast('已取消创建目录，未保存 Worktree 目录更改')
        }

        const saveDraftSettings = async (overridePatch?: Record<string, unknown>) => {
          if (!draftSettings) return
          setBusy(true)
          try {
            const payload = { ...draftSettings, ...(overridePatch ?? {}) }
            const res = await callRpc(connection, 'config/update', payload)
            if (res?.requiresWorktreeRootConfirmation) {
              setWorktreeConfirmModal({ path: res.resolvedWorktreeRoot })
              return
            }
            if (res?.snapshot) applySnapshot(res.snapshot)
            const next = res?.settings ?? res?.snapshot?.settings
            if (next) setDraftSettings({ ...next })
            setWorktreeRootError('')
            setWorktreeConfirmModal(null)
            if (next) {
              setWorktreeRootPreview({
                ok: true,
                path: next.worktreeRoot || '',
                exists: Boolean(next.worktreeRoot),
                needsCreate: false,
              })
            }
            showToast('设置已保存')
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            setWorktreeRootError(msg)
            showToast(msg)
          } finally {
            setBusy(false)
          }
        }

        // Docked item resolution
        const dockedQuestion = dockedKey.startsWith('q:') ? openQuestions.find((q: any) => q.id === dockedKey.slice(2)) : null
        const dockedReq = dockedKey.startsWith('r:') ? clarifyReqs.find((r: any) => r.id === dockedKey.slice(2)) : null
        const dockedSession = dockedKey.startsWith('s:') ? sessions.find((s: any) => s.id === dockedKey.slice(2)) : null
        const hasValidDock = Boolean(dockedQuestion || dockedReq || dockedSession)

        const handleComposerSubmit = async () => {
          const text = composerText.trim()
          const imagePayload = composerImages.map(({ mediaType, data, name }: { mediaType: string; data: string; name: string }) => ({ mediaType, data, name }))
          const knownSkillNames = skillCatalog.map((s: any) => String(s.name))
          const requestedSkills = Array.from(new Set([
            ...composerSkills.filter((n: string) => text.includes(`/${n}`)),
            ...extractClientSkillTokens(text, knownSkillNames),
          ]))
          if (dockedReq) {
            if (repoConfirmSelection.length === 0) {
              showToast('请先点选至少一个目标仓库')
              return
            }
            const res = await runRpc('request/confirm-repo', {
              requestId: dockedReq.id,
              targets: repoConfirmSelection,
              ...(text ? { note: text } : {}),
              ...(imagePayload.length > 0 ? { images: imagePayload } : {}),
            }, '已确认仓库并开始追踪')
            if (res) {
              setRepoConfirmSelection([])
              setRepoConfirmSearch('')
              setDockedKey('')
              setComposerText('')
              setComposerImages([])
            }
            return
          }
          if (dockedQuestion) {
            const firstItem = dockedQuestion.items?.[0]
            if (!firstItem || !text) return
            const res = await runRpc('question/answer', {
              questionId: dockedQuestion.id,
              answers: [{ id: firstItem.id, selected: [], custom: text }],
            }, '已提交答复并继续执行')
            if (res) {
              setComposerText('')
              setComposerImages([])
              setComposerSkills([])
              setDockedKey('')
            }
            return
          }
          if (dockedSession) {
            if (!text && imagePayload.length === 0) return
            const res = await runRpc('session/steer', {
              sessionId: dockedSession.id,
              message: text || '请查看并处理这些图片。',
              ...(imagePayload.length > 0 ? { images: imagePayload } : {}),
              ...(requestedSkills.length > 0 ? { requestedSkills } : {}),
            }, `已发送给 ${dockedSession.ticketKey}`)
            if (res) {
              setComposerText('')
              setComposerImages([])
              setComposerSkills([])
              setDockedKey('')
            }
            return
          }

          if (!text && imagePayload.length === 0) return
          // Explicitly opened Ticket wins; otherwise fall back to the legacy track / docked session mapping.
          const contextTicket = (selectedTicketId ? tickets.find((t: any) => t.id === selectedTicketId) : undefined)
            ?? (selectedTrackId
              ? tickets.find((t: any) => t.id === selectedTrackId || (t.legacyTrackIds ?? []).includes(selectedTrackId))
              : (dockedSession?.ticketId ? tickets.find((t: any) => t.id === dockedSession.ticketId) : undefined))
          const payload: Record<string, unknown> = {
            text: text || '请查看并处理这些图片。',
            issuePolicy,
            ...(contextTicket ? { contextTicketId: contextTicket.id } : {}),
            forceOrchestrator: settings.defaultWorkerOrchestrator !== false,
            ...(imagePayload.length > 0 ? { images: imagePayload } : {}),
            ...(requestedSkills.length > 0 ? { requestedSkills } : {}),
          }
          if (attachSessionId) {
            if (attachSessionId.startsWith('trk:')) payload.targetTrackId = attachSessionId.slice(4)
            else if (attachSessionId.startsWith('sess:')) payload.targetSessionId = attachSessionId.slice(5)
            else payload.targetSessionId = attachSessionId
          } else if (selectedRepos.length >= 2) payload.targetRepos = selectedRepos.map((r: string) => (r.startsWith('gh:') || r.startsWith('gl:')) ? r.slice(3) : r)
          else if (selectedRepos.length === 1) {
            const sel = selectedRepos[0]
            payload.targetSpec = sel.startsWith('gh:') ? sel : `gl:${sel}`
          }
          else if (targetMode === 'new-project') {
            payload.targetSpec = 'new-project'
            if (projectSlug.trim()) payload.projectSlug = projectSlug.trim()
          } else if (targetMode === 'scratch') {
            payload.targetSpec = 'scratch'
          } else if (targetMode.startsWith('local:')) {
            const ws = workspaces.find((w: any) => w.id === targetMode.slice(6))
            if (ws) payload.workspaceId = ws.id
          } else {
            payload.targetSpec = 'auto'
          }
          if (issueTitle.trim()) payload.issueTitle = issueTitle.trim()

          setSubmittingDemand(true)
          const res = await runRpc('submit', payload).finally(() => setSubmittingDemand(false))
          if (res?.card) {
            setComposerText('')
            setComposerImages([])
            setComposerSkills([])
            setSkillPickerOpen(false)
            setProjectSlug('')
            setIssueTitle('')
            setAttachSessionId('')
            if (res.card.state === 'clarifying') {
              setDockedKey(`r:${res.card.id}`)
              setRepoConfirmSelection([])
              setRepoConfirmSearch('')
              showToast('仓库模糊，请在底部输入框点选确认（支持多选）')
            } else {
              showToast(res.card.routerNote || '已投入 SuperAgent 路由')
            }
          }
        }

        const renderThreeColPicker = (kind: 'router' | 'worker') => {
          const provKey = kind === 'router' ? 'routerProvider' : 'workerProvider'
          const modelKey = kind === 'router' ? 'routerModel' : 'workerModel'
          const effortKey = kind === 'router' ? 'routerEffort' : 'workerEffort'
          const curProv = settings[provKey] || llmCatalog[0]?.id || ''
          const curModel = settings[modelKey] || ''
          const curEffort = settings[effortKey] || ''
          const provObj = llmCatalog.find((p: any) => p.id === curProv) ?? llmCatalog[0]
          const modelObj = provObj?.models?.find((m: any) => m.id === curModel) ?? provObj?.models?.[0]
          const efforts = modelObj?.efforts ?? []

          return h('div', { className: 'sa-cmp-menu sa-cmp-menu-3col', onClick: (e: any) => e.stopPropagation() },
            h('div', { className: 'sa-cmp-cols' },
              h('div', { className: 'sa-cmp-col' },
                h('div', { className: 'sa-cmp-col-lbl' }, 'Provider'),
                h('button', {
                  type: 'button',
                  className: `sa-cmp-opt ${!settings[provKey] ? 'active' : ''}`,
                  onClick: () => { void patchSettingImmediate({ [provKey]: '', [modelKey]: '', [effortKey]: '' }); setModelPicker('') },
                }, '跟随宿主默认'),
                ...llmCatalog.map((p: any) => h('button', {
                  key: p.id, type: 'button',
                  className: `sa-cmp-opt ${provObj?.id === p.id && settings[provKey] ? 'active' : ''}`,
                  onClick: () => {
                    const fm = p.models?.[0]
                    void patchSettingImmediate({ [provKey]: p.id, [modelKey]: fm?.id ?? '', [effortKey]: fm?.defaultEffort ?? '' })
                  },
                }, p.name || p.id)),
              ),
              h('div', { className: 'sa-cmp-col' },
                h('div', { className: 'sa-cmp-col-lbl' }, '模型'),
                ...(provObj?.models ?? []).map((m: any) => h('button', {
                  key: m.id, type: 'button',
                  className: `sa-cmp-opt sa-mono ${curModel === m.id ? 'active' : ''}`,
                  onClick: () => void patchSettingImmediate({ [provKey]: provObj.id, [modelKey]: m.id, [effortKey]: m.defaultEffort ?? '' }),
                }, m.name || m.id)),
              ),
              h('div', { className: 'sa-cmp-col' },
                h('div', { className: 'sa-cmp-col-lbl' }, 'Thinking'),
                h('button', {
                  type: 'button',
                  className: `sa-cmp-opt ${!curEffort ? 'active' : ''}`,
                  onClick: () => { void patchSettingImmediate({ [effortKey]: '' }); setModelPicker('') },
                }, '默认'),
                ...efforts.map((ef: any) => h('button', {
                  key: ef.id, type: 'button',
                  className: `sa-cmp-opt ${curEffort === ef.id ? 'active' : ''}`,
                  onClick: () => { void patchSettingImmediate({ [effortKey]: ef.id }); setModelPicker('') },
                }, ef.name || ef.id)),
              ),
            ),
            kind === 'worker' ? h('div', {
              style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 12px', borderTop: '1px solid var(--sa-border-l4)', fontSize: 12 },
            },
              h('span', { className: 'sa-section-sub' }, 'Worker 默认启用 dsh-orchestrator'),
              h('button', {
                type: 'button',
                className: `sa-switch ${settings.defaultWorkerOrchestrator !== false ? 'on' : ''}`,
                onClick: () => void patchSettingImmediate({ defaultWorkerOrchestrator: settings.defaultWorkerOrchestrator === false }),
              }),
            ) : null,
          )
        }

        const renderComposerDock = () => {
          const cardTone = dockedReq || dockedQuestion
            ? 'tone-warn'
            : (dockedSession?.state === 'failed'
              ? 'tone-error'
              : (dockedSession?.awaitingReview
                ? 'tone-review'
                : (targetMode === 'new-project' ? 'tone-purple' : (targetMode === 'scratch' ? 'tone-teal' : ''))))

          const targetLabel = selectedRepos.length >= 2
            ? `跨仓 ${selectedRepos.length} 个仓库（本地 Track）`
            : (selectedRepos.length === 1
              ? selectedRepos[0]
              : (targetMode === 'new-project'
                ? '新建空白项目'
                : (targetMode === 'scratch'
                  ? '临时沙箱'
                  : (targetMode.startsWith('local:')
                    ? (workspaces.find((w: any) => w.id === targetMode.slice(6))?.name ?? '本地目录')
                    : '自动识别仓库（支持自然语言）'))))

          const persistedRepoUsage = readRepoUsage()
          const repoUsage: Record<string, { count: number; lastUsedAt: number }> = { ...persistedRepoUsage }
          for (const tr of tracks) {
            const seen = new Set<string>()
            for (const rp of (tr.repos ?? [])) {
              if (typeof rp !== 'string' || !rp || seen.has(rp)) continue
              seen.add(rp)
              const prev = repoUsage[rp] ?? { count: 0, lastUsedAt: 0 }
              repoUsage[rp] = {
                count: prev.count + 1,
                lastUsedAt: Math.max(prev.lastUsedAt, Number(tr.createdAt) || 0),
              }
            }
          }
          const recordRepoUse = (repo: string) => {
            const current = readRepoUsage()
            const prev = current[repo] ?? { count: 0, lastUsedAt: 0 }
            current[repo] = { count: prev.count + 1, lastUsedAt: Date.now() }
            writeRepoUsage(current)
          }
          const searchedRepos = gitlabRepos.filter((r: any) => {
            const q = repoSearch.trim().toLowerCase()
            if (!q) return true
            return r.repo.toLowerCase().includes(q)
              || (r.localPath ?? '').toLowerCase().includes(q)
              || (r.aliases ?? []).some((a: string) => a.toLowerCase().includes(q))
          })
          const filteredRepos = sortReposByUsage(searchedRepos, repoUsage)
          const searchedGithubRepos = githubRepos.filter((r: any) => {
            const q = repoSearch.trim().toLowerCase()
            if (!q) return true
            return String(r.repo ?? '').toLowerCase().includes(q)
              || String(r.localPath ?? '').toLowerCase().includes(q)
              || (r.aliases ?? []).some((a: string) => a.toLowerCase().includes(q))
          })
          const filteredGithubRepos = sortReposByUsage(searchedGithubRepos, repoUsage)
          const filteredSkillOptions = filterSkillOptions(skillCatalog, skillQuery)

          const syncSlash = (textVal: string, caret: number) => {
            const t = findSlashTrigger(textVal, caret)
            if (!t) {
              setSkillPickerOpen(false)
              setSkillQuery('')
              slashTriggerRef.current = null
              slashDismissedRef.current = null
              return
            }
            const dismissed = slashDismissedRef.current
            if (dismissed && dismissed.start === t.start && dismissed.query === t.query) {
              setSkillPickerOpen(false)
              return
            }
            slashDismissedRef.current = null
            slashTriggerRef.current = t
            setSkillQuery(t.query)
            setSkillActiveIndex(0)
            setSkillPickerOpen(true)
          }

          const chooseSkill = (name: string) => {
            const el = textareaRef.current
            const caret = typeof el?.selectionStart === 'number' ? el.selectionStart : composerText.length
            const t = slashTriggerRef.current ?? findSlashTrigger(composerText, caret)
            if (!t) return
            const { nextText, nextCaret } = insertSkillAtTrigger(composerText, t, name)
            setComposerText(nextText)
            setComposerSkills((prev: string[]) => prev.includes(name) ? prev : [...prev, name])
            setSkillPickerOpen(false)
            slashTriggerRef.current = null
            slashDismissedRef.current = null
            setTimeout(() => {
              const target = textareaRef.current
              if (!target) return
              try {
                target.focus?.()
                target.setSelectionRange?.(nextCaret, nextCaret)
              } catch { /* ignore */ }
            }, 0)
          }

          const removeComposerSkill = (name: string) => {
            setComposerSkills((prev: string[]) => prev.filter((n: string) => n !== name))
            const re = new RegExp(`(^|\\s)/${escapeRegExp(name)}(?=\\s|$)`, 'g')
            setComposerText((prev: string) => prev.replace(re, (_m: string, lead: string) => lead).replace(/[ \t]{2,}/g, ' ').trimStart())
          }

          const addComposerImageFiles = (files: any[]) => {
            if (!Array.isArray(files) || files.length === 0) return
            if (dockedQuestion || dockedReq) {
              showToast('当前回复模式暂不支持图片附件')
              return
            }
            setComposerExpanded(true)
            const room = PROMPT_IMAGE_MAX_COUNT - composerImages.length
            if (room <= 0) {
              showToast(`最多添加 ${PROMPT_IMAGE_MAX_COUNT} 张图片`)
              return
            }
            if (files.length > room) showToast(`最多添加 ${PROMPT_IMAGE_MAX_COUNT} 张图片`)
            for (const file of files.slice(0, room)) {
              const mediaType = promptImageMediaType(file)
              if (!PROMPT_IMAGE_TYPES.includes(mediaType)) {
                showToast('仅支持 PNG/JPG/WebP/GIF 图片')
                continue
              }
              if ((file.size || 0) > PROMPT_IMAGE_MAX_BYTES) {
                showToast('单张图片不能超过 10MB')
                continue
              }
              const ext = mediaType === 'image/jpeg' ? 'jpg' : (mediaType.split('/')[1] || 'png')
              const fileName = file.name || `pasted-${Date.now()}.${ext}`
              const dockAtStart = composerDockRef.current
              void readPastedImage(file, mediaType, fileName).then((img) => {
                if (composerDockRef.current !== dockAtStart) return
                setComposerImages((prev: any[]) => prev.length >= PROMPT_IMAGE_MAX_COUNT ? prev : [...prev, img])
              }).catch((err: any) => showToast(err instanceof Error ? err.message : String(err)))
            }
          }

          const activeSessions = sessions.filter((s: any) => s.state !== 'done' && s.state !== 'aborted')
          const coveredTrackIds = new Set<string>()
          const attachableIssues: Array<{ value: string; label: string }> = []
          for (const tr of tracks) {
            const linked = sessions.filter((x: any) => x.trackId === tr.id || (tr.sessionIds ?? []).includes(x.id))
            const hasActive = linked.some((x: any) => x.state !== 'done' && x.state !== 'aborted') || tr.state !== 'done'
            if (!hasActive) continue
            coveredTrackIds.add(tr.id)
            attachableIssues.push({
              value: `trk:${tr.id}`,
              label: `${tr.id} · ${String(tr.title || '').slice(0, 18)}${linked.length > 1 ? ` (${linked.length}仓)` : ''}`,
            })
          }
          for (const s of activeSessions) {
            if (s.trackId && coveredTrackIds.has(s.trackId)) continue
            const prefix = s.issue ? `${String(s.issue.repo).split('/').pop()}#${s.issue.iid}` : s.ticketKey
            attachableIssues.push({
              value: `sess:${s.id}`,
              label: `${prefix} · ${String(s.title || '').slice(0, 16)}`,
            })
          }

          return h('div', { className: 'sa-composer-dock' },
            h('div', {
              ref: composerCardRef,
              className: ['sa-composer-card', cardTone, composerExpanded ? 'is-expanded' : 'is-collapsed', composerDragOver ? 'drag-over' : ''].filter(Boolean).join(' '),
              'data-testid': 'composer-card',
              'data-state': composerExpanded ? 'expanded' : 'collapsed',
              'data-expanded': composerExpanded ? 'true' : 'false',
              onKeyDown: (e: any) => {
                if (e.key === 'Escape') {
                  e.preventDefault?.()
                  e.stopPropagation?.()
                  collapseComposer()
                }
              },
              onClick: () => {
                if (!composerExpanded) {
                  setComposerExpanded(true)
                  try { textareaRef.current?.focus?.() } catch { /* ignore */ }
                }
              },
              onDragOver: (e: any) => {
                const types = Array.from(e.dataTransfer?.types ?? []) as string[]
                const hasFiles = types.includes('Files') || (e.dataTransfer?.files && e.dataTransfer.files.length > 0)
                if (!hasFiles) return
                if (typeof e.preventDefault === 'function') e.preventDefault()
                if (e.dataTransfer) {
                  try { e.dataTransfer.dropEffect = 'copy' } catch { /* ignore */ }
                }
                if (!composerDragOver) setComposerDragOver(true)
                if (!composerExpanded) setComposerExpanded(true)
              },
              onDragLeave: (e: any) => {
                const related = e.relatedTarget
                const current = e.currentTarget
                if (related && current && typeof current.contains === 'function' && current.contains(related)) return
                setComposerDragOver(false)
              },
              onDrop: (e: any) => {
                if (typeof e.preventDefault === 'function') e.preventDefault()
                setComposerDragOver(false)
                const all = Array.from(e.dataTransfer?.files ?? []) as any[]
                const files = all.filter((f: any) => PROMPT_IMAGE_TYPES.includes(promptImageMediaType(f)))
                if (files.length > 0) addComposerImageFiles(files)
                else if (all.length > 0) showToast('仅支持 PNG/JPG/WebP/GIF 图片')
              },
            },
              hasValidDock ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, paddingBottom: 8, borderBottom: '1px solid var(--sa-border-l4)' } },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
                  h('div', { className: 'sa-row-title-line' },
                    h('span', { className: `sa-dot inline ${dockedSession?.state === 'failed' ? 'err' : (dockedSession?.awaitingReview ? 'ok' : 'warn')}` }),
                    h('strong', { style: { fontSize: 12.5 } },
                      dockedQuestion ? `回答提问 · ${sessions.find((s: any) => s.id === dockedQuestion.sessionId)?.ticketKey ?? ''}`
                        : (dockedReq ? '确认目标仓库（可多选跨仓）'
                          : `处理 ${dockedSession?.ticketKey ?? ''}`),
                    ),
                    dockedSession ? h('span', { className: 'sa-tag' }, dockedSession.title) : null,
                  ),
                  h('div', { className: 'sa-row-actions' },
                    dockedReq ? h('button', {
                      type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm',
                      onClick: async () => {
                        const res = await runRpc('request/cancel', { requestId: dockedReq.id }, '已取消该任务')
                        if (res) { setDockedKey(''); setRepoConfirmSelection([]); setComposerText('') }
                      },
                    }, '取消任务') : null,
                    dockedSession && dockedSession.state !== 'done' && dockedSession.state !== 'aborted' ? h('button', {
                      type: 'button', className: 'sa-btn sa-btn-sm',
                      onClick: async () => {
                        const res = await runRpc('session/finish', { sessionId: dockedSession.id }, `已结束 ${dockedSession.ticketKey}`)
                        if (res) setDockedKey('')
                      },
                    }, '结束') : null,
                    dockedSession && dockedSession.state !== 'done' && dockedSession.state !== 'aborted' ? h('button', {
                      type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm',
                      onClick: async () => {
                        const res = await runRpc('session/stop', { sessionId: dockedSession.id }, `已取消 ${dockedSession.ticketKey}`)
                        if (res) setDockedKey('')
                      },
                    }, '取消') : null,
                    h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => { setDockedKey(''); setRepoConfirmSelection([]) } }, '切回新需求'),
                  ),
                ),
                dockedQuestion ? h('div', { className: 'sa-row-desc' }, dockedQuestion.items?.[0]?.question ?? '') : null,
                dockedReq ? (() => {
                  const clarifyPool = Array.from(new Map(
                    [...gitlabRepos, ...githubRepos]
                      .filter((r: any) => r.enabled !== false)
                      .map((r: any) => [String(r.repo).toLowerCase(), r]),
                  ).values())
                  const candidateRepos: string[] = Array.from(new Set([
                    ...(Array.isArray(dockedReq.repoClarifyCandidates) ? dockedReq.repoClarifyCandidates.slice(0, 5) : []),
                    ...repoConfirmSelection,
                  ]))
                  const candidateLower = new Set(candidateRepos.map((r: string) => r.toLowerCase()))
                  const extraQuery = repoConfirmSearch.trim().toLowerCase()
                  const extraMatches = extraQuery
                    ? clarifyPool
                      .filter((r: any) => !candidateLower.has(String(r.repo).toLowerCase()) && (
                        String(r.repo || '').toLowerCase().includes(extraQuery)
                        || String(r.localPath || '').toLowerCase().includes(extraQuery)
                        || (r.aliases ?? []).some((a: string) => String(a).toLowerCase().includes(extraQuery))
                      ))
                      .slice(0, 8)
                    : []
                  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                    h('div', { className: 'sa-row-desc' }, dockedReq.routerNote || dockedReq.text),
                    h('div', { className: 'sa-pills' },
                      ...candidateRepos.map((repo: string) => {
                        const picked = repoConfirmSelection.includes(repo)
                        return h('button', {
                          key: repo, type: 'button',
                          className: `sa-btn sa-btn-sm ${picked ? 'sa-btn-primary' : ''}`,
                          onClick: () => setRepoConfirmSelection((prev: string[]) => prev.includes(repo) ? prev.filter(x => x !== repo) : [...prev, repo]),
                        }, picked ? `✓ ${repo}` : repo)
                      }),
                      h('button', {
                        type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                        onClick: () => void runRpc('request/confirm-repo', { requestId: dockedReq.id, targets: ['new-project'] }, '已确认为新建空白项目').then(() => { setDockedKey(''); setRepoConfirmSearch('') }),
                      }, '新建空白项目'),
                      h('button', {
                        type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                        onClick: () => void runRpc('request/confirm-repo', { requestId: dockedReq.id, targets: ['scratch'] }, '已确认为临时沙箱').then(() => { setDockedKey(''); setRepoConfirmSearch('') }),
                      }, '临时沙箱'),
                      repoConfirmSelection.length > 0 ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                        onClick: () => void handleComposerSubmit(),
                      }, repoConfirmSelection.length >= 2 ? `确认跨仓（${repoConfirmSelection.length}）并建本地 Track` : `确认 ${repoConfirmSelection[0]}`) : null,
                    ),
                    clarifyPool.length > candidateRepos.length ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
                      h('input', {
                        className: 'sa-input',
                        style: { width: '100%', maxWidth: 320, height: 26, fontSize: 11.5 },
                        placeholder: '搜索其他仓库…',
                        value: repoConfirmSearch,
                        onChange: (e: any) => setRepoConfirmSearch(e.target.value),
                      }),
                      extraQuery ? h('div', { className: 'sa-pills' },
                        extraMatches.length === 0
                          ? h('span', { className: 'sa-section-sub', style: { fontSize: 11.5 } }, '未找到匹配的仓库')
                          : extraMatches.map((r: any) => h('button', {
                            key: r.repo, type: 'button',
                            className: 'sa-btn sa-btn-sm',
                            onClick: () => {
                              setRepoConfirmSelection((prev: string[]) => prev.includes(r.repo) ? prev : [...prev, r.repo])
                              setRepoConfirmSearch('')
                            },
                          }, `+ ${r.repo}`)),
                      ) : null,
                    ) : null,
                  )
                })() : null,
                dockedSession?.error ? h('div', { className: 'sa-row-desc', style: { color: 'var(--sa-err-fg)' } }, dockedSession.error) : null,
              ) : (composerExpanded ? h('div', { className: 'sa-composer-top' },
                h('div', { className: 'sa-composer-controls' },
                  h('div', { className: 'sa-pop-anchor' },
                    h('button', {
                      type: 'button', className: 'sa-cmp-pill',
                      onClick: () => { setRepoPickerOpen((v: boolean) => !v); setModelPicker('') },
                    },
                      h('span', { className: `sa-dot inline ${selectedRepos.length > 0 || targetMode === 'auto' ? 'accent' : ''}` }),
                      h('strong', null, targetLabel),
                      h('span', { style: { fontSize: 10, color: 'var(--sa-muted)' } }, '▾'),
                    ),
                    repoPickerOpen ? h('div', { className: 'sa-cmp-menu', onClick: (e: any) => e.stopPropagation() },
                      h('input', {
                        className: 'sa-input', style: { width: '100%', marginBottom: 6 },
                        placeholder: '快速搜索已监控 GitLab 仓库（支持多选跨仓）…',
                        value: repoSearch,
                        onChange: (e: any) => setRepoSearch(e.target.value),
                      }),
                      h('button', {
                        type: 'button', className: `sa-cmp-opt ${targetMode === 'auto' && selectedRepos.length === 0 ? 'active' : ''}`,
                        onClick: () => { setTargetMode('auto'); setSelectedRepos([]); setRepoPickerOpen(false) },
                      }, '自动识别仓库（LLM 自然语言识别）'),
                      gitlabRepos.length > 0 ? h('div', { className: 'sa-cmp-col-lbl' }, `GitLab 仓库（可多选，${filteredRepos.length}/${gitlabRepos.length}）`) : null,
                      ...filteredRepos.map((r: any) => {
                        const checked = selectedRepos.includes(r.repo)
                        const usage = repoUsage[r.repo]
                        const isHovered = hoveredRepo === r.repo
                        return h('button', {
                          key: r.repo, type: 'button',
                          className: `sa-cmp-opt sa-repo-opt ${checked ? 'active' : ''} ${isHovered ? 'is-hover' : ''}`,
                          'data-repo': r.repo,
                          onMouseEnter: () => setHoveredRepo(r.repo),
                          onMouseLeave: () => setHoveredRepo((prev: string) => (prev === r.repo ? '' : prev)),
                          onClick: () => {
                            recordRepoUse(r.repo)
                            setTargetMode('auto')
                            setSelectedRepos((prev: string[]) => prev.includes(r.repo) ? prev.filter(x => x !== r.repo) : [...prev, r.repo])
                          },
                        },
                          h('span', { className: 'sa-mono' }, `${checked ? '☑' : '☐'} ${r.repo}`),
                          h('span', { style: { fontSize: 10.5, color: 'var(--sa-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 } },
                            usage && usage.count > 0 ? h('span', { className: 'sa-tag accent' }, '常用') : null,
                            r.enabled ? '' : '已暂停',
                          ),
                        )
                      }),
                      githubRepos.length > 0 ? h('div', { className: 'sa-cmp-col-lbl' }, `GitHub 仓库（可多选，${filteredGithubRepos.length}/${githubRepos.length}）`) : null,
                      ...filteredGithubRepos.map((r: any) => {
                        const ghValue = `gh:${r.repo}`
                        const checked = selectedRepos.includes(ghValue)
                        return h('button', {
                          key: ghValue, type: 'button',
                          className: `sa-cmp-opt sa-repo-opt ${checked ? 'active' : ''}`,
                          'data-repo': ghValue,
                          onClick: () => {
                            recordRepoUse(r.repo)
                            setTargetMode('auto')
                            setSelectedRepos((prev: string[]) => prev.includes(ghValue) ? prev.filter((x: string) => x !== ghValue) : [...prev.filter((x: string) => !x.startsWith('gh:') || x === ghValue), ghValue])
                          },
                        },
                          h('span', { className: 'sa-mono' }, `${checked ? '☑' : '☐'} ${r.repo}`),
                          h('span', { style: { fontSize: 10.5, color: 'var(--sa-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 } },
                            h('span', { className: 'sa-tag' }, 'GitHub'),
                            r.enabled ? '' : '已暂停',
                          ),
                        )
                      }),
                      h('div', { className: 'sa-cmp-col-lbl' }, '本地 / 全新无仓库'),
                      ...workspaces.map((w: any) => h('button', {
                        key: w.id, type: 'button',
                        className: `sa-cmp-opt ${targetMode === `local:${w.id}` ? 'active' : ''}`,
                        onClick: () => { setSelectedRepos([]); setTargetMode(`local:${w.id}`); setRepoPickerOpen(false) },
                      }, `${w.name}（本地 Workspace）`)),
                      h('button', {
                        type: 'button', className: `sa-cmp-opt ${targetMode === 'new-project' ? 'active' : ''}`,
                        onClick: () => { setSelectedRepos([]); setTargetMode('new-project'); setRepoPickerOpen(false) },
                      }, '新建空白项目（mkdir + git init）'),
                      h('button', {
                        type: 'button', className: `sa-cmp-opt ${targetMode === 'scratch' ? 'active' : ''}`,
                        onClick: () => { setSelectedRepos([]); setTargetMode('scratch'); setRepoPickerOpen(false) },
                      }, '临时沙箱（调研/文档/脚本，不建仓）'),
                    ) : null,
                  ),
                  selectedRepos.length <= 1 && targetMode !== 'new-project' && targetMode !== 'scratch' && !targetMode.startsWith('local:')
                    ? h('select', {
                      className: 'sa-select', style: { height: 26, fontSize: 11.5 },
                      value: issuePolicy,
                      onChange: (e: any) => setIssuePolicy(e.target.value),
                    },
                      h('option', { value: 'auto' }, '本地 Track / 自动对接 Issue'),
                      h('option', { value: 'force_new' }, '新建 GitLab Issue 并执行'),
                      h('option', { value: 'issue_only' }, '仅建 Issue（不自动执行）'),
                    ) : null,
                  attachableIssues.length > 0 ? h('select', {
                    className: 'sa-select', style: { height: 26, fontSize: 11.5, maxWidth: 210 },
                    value: attachSessionId,
                    onChange: (e: any) => setAttachSessionId(e.target.value),
                  },
                    h('option', { value: '' }, '附着 Issue：自动判断'),
                    ...attachableIssues.map((it) => h('option', { key: it.value, value: it.value }, it.label)),
                  ) : null,
                  targetMode === 'new-project' ? h('input', {
                    className: 'sa-input', style: { height: 26, width: 150, fontSize: 11.5 },
                    placeholder: '可选目录名 slug',
                    value: projectSlug,
                    onChange: (e: any) => setProjectSlug(e.target.value),
                  }) : null,
                ),
                selectedRepos.length >= 2 ? h('span', { className: 'sa-tag purple' }, '跨仓走本地 Track（零外部 Epic）') : null,
              ) : null),
              h('div', { style: { position: 'relative' } },
                skillPickerOpen ? h('div', { className: 'sa-skill-menu', role: 'listbox', 'data-testid': 'skill-picker' },
                  h('div', { className: 'sa-skill-note' },
                    h('span', null, '引用 skill（仅作为需求指定使用，不立即执行）'),
                    h('button', {
                      type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                      onMouseDown: (e: any) => { if (typeof e.preventDefault === 'function') e.preventDefault() },
                      onClick: () => setSkillPickerRefreshNonce((n: number) => n + 1),
                    }, '刷新'),
                  ),
                  filteredSkillOptions.length === 0
                    ? h('div', { className: 'sa-skill-empty', 'data-testid': 'skill-picker-empty' }, '无匹配 skill；按 Esc 关闭后可作为普通文本输入')
                    : filteredSkillOptions.map((s: any, idx: number) => h('button', {
                      key: s.name, type: 'button', role: 'option',
                      'aria-selected': idx === skillActiveIndex,
                      'data-testid': 'skill-option',
                      'data-skill-name': s.name,
                      className: `sa-skill-opt ${idx === skillActiveIndex ? 'active' : ''}`,
                      onMouseEnter: () => setSkillActiveIndex(idx),
                      onMouseDown: (e: any) => { if (typeof e.preventDefault === 'function') e.preventDefault() },
                      onClick: () => chooseSkill(s.name),
                    },
                      h('span', { className: 'sa-skill-opt-name' }, `/${s.name}`),
                      s.modelInvocable === false ? h('span', { className: 'sa-tag' }, '仅用户') : null,
                      h('span', { className: 'sa-skill-opt-desc' }, s.description || ''),
                    )),
                ) : null,
                h('div', { className: 'sa-composer-input-line' },
                h('textarea', {
                  ref: textareaRef,
                  className: 'sa-composer-textarea',
                  'data-testid': 'composer-textarea',
                  rows: composerExpanded ? 2 : 1,
                  value: composerText,
                  placeholder: composerExpanded
                    ? (dockedQuestion ? '输入答复，Enter 提交并恢复执行…'
                      : (dockedReq ? '可选补充说明；已点选仓库后点击「确认仓库」或按 Enter 确认…'
                        : (dockedSession ? `补充说明给 ${dockedSession.ticketKey}…`
                          : (targetMode === 'new-project' ? '描述全新项目需求（将自动 mkdir + git init 并创建本地 Track）…'
                            : (targetMode === 'scratch' ? '描述调研/脚本/文档任务（隔离沙箱执行，不建仓）…'
                              : '输入需求（可粘贴/拖入图片，输入 / 引用 skill，可自然语言提及仓库或 #T-n 直达；Enter 提交，Shift+Enter 换行）…')))))
                    : '输入需求（点击展开，支持 / skill 与图片，Enter 提交）…',
                  onChange: (e: any) => {
                    const next = e.target.value
                    setComposerText(next)
                    setComposerExpanded(true)
                    syncSlash(next, typeof e.target.selectionStart === 'number' ? e.target.selectionStart : next.length)
                  },
                  onClick: (e: any) => {
                    setComposerExpanded(true)
                    syncSlash(String(e.target.value ?? composerText), typeof e.target.selectionStart === 'number' ? e.target.selectionStart : composerText.length)
                  },
                  onFocus: () => { setComposerExpanded(true) },
                  onBlur: (e: any) => {
                    const next = e?.relatedTarget ?? null
                    if (next && isDomNodeInside(composerCardRef.current, next)) return
                    if (repoPickerOpen || modelPicker || skillPickerOpen) return
                    if (hasComposerDraft) return
                    // Defer so a full-DOM re-render that restores focus inside the card
                    // (mini-React harness) does not look like a real blur.
                    Promise.resolve().then(() => {
                      const active = (globalThis as any).document?.activeElement
                      if (active && isDomNodeInside(composerCardRef.current, active)) return
                      if (repoPickerOpen || modelPicker || skillPickerOpen) return
                      if (hasComposerDraft) return
                      setComposerExpanded(false)
                    })
                  },
                  onPaste: (e: any) => {
                    const files = collectClipboardImageFiles(e.clipboardData)
                    if (files.length === 0) return
                    if (typeof e.preventDefault === 'function') e.preventDefault()
                    addComposerImageFiles(files)
                  },
                  onKeyDown: (e: any) => {
                    if (skillPickerOpen) {
                      if (e.key === 'ArrowDown') {
                        if (typeof e.preventDefault === 'function') e.preventDefault()
                        setSkillActiveIndex((i: number) => filteredSkillOptions.length === 0 ? 0 : (i + 1) % filteredSkillOptions.length)
                        return
                      }
                      if (e.key === 'ArrowUp') {
                        if (typeof e.preventDefault === 'function') e.preventDefault()
                        setSkillActiveIndex((i: number) => filteredSkillOptions.length === 0 ? 0 : (i - 1 + filteredSkillOptions.length) % filteredSkillOptions.length)
                        return
                      }
                      if (e.key === 'Enter' || e.key === 'Tab') {
                        if (typeof e.preventDefault === 'function') e.preventDefault()
                        if (typeof e.stopPropagation === 'function') e.stopPropagation()
                        const picked = filteredSkillOptions[skillActiveIndex] ?? filteredSkillOptions[0]
                        if (picked) chooseSkill(picked.name)
                        else setSkillPickerOpen(false)
                        return
                      }
                      if (e.key === 'Escape') {
                        if (typeof e.preventDefault === 'function') e.preventDefault()
                        if (typeof e.stopPropagation === 'function') e.stopPropagation()
                        const t = slashTriggerRef.current
                        slashDismissedRef.current = t ? { start: t.start, query: t.query } : null
                        setSkillPickerOpen(false)
                        return
                      }
                    }
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                      if (typeof e.preventDefault === 'function') e.preventDefault()
                      void handleComposerSubmit()
                    }
                  },
                }),
                !composerExpanded && hasComposerDraft ? h('span', { className: 'sa-tag accent sa-composer-draft-tag', 'data-testid': 'composer-draft-tag' }, '草稿') : null,
                h('button', {
                  type: 'button', className: 'sa-composer-toggle', 'data-testid': 'composer-toggle',
                  'aria-expanded': composerExpanded ? 'true' : 'false',
                  'aria-label': composerExpanded ? '收起输入框' : '展开输入框',
                  title: composerExpanded ? '收起输入框（Esc）' : '展开输入框',
                  onClick: (e: any) => {
                    e.stopPropagation?.()
                    if (composerExpanded) collapseComposer()
                    else {
                      setComposerExpanded(true)
                      try { textareaRef.current?.focus?.() } catch { /* ignore */ }
                    }
                  },
                }, composerExpanded ? '收起' : '展开'),
                ),
              ),
              composerSkills.length > 0 ? h('div', { className: 'sa-composer-skills', 'data-testid': 'composer-skills' },
                ...composerSkills.map((name: string) => h('span', { key: name, className: 'sa-skill-chip', 'data-testid': 'composer-skill-chip', 'data-skill': name },
                  `/${name}`,
                  h('button', {
                    type: 'button', className: 'sa-skill-chip-remove',
                    title: '移除 skill', 'aria-label': `移除 skill ${name}`,
                    'data-skill-remove': name,
                    onClick: () => removeComposerSkill(name),
                  }, '×'),
                )),
              ) : null,
              composerImages.length > 0 ? h('div', { className: 'sa-composer-attachments' },
                ...composerImages.map((img: any) => h('div', { key: img.id, className: 'sa-composer-attachment' },
                  h('img', { src: `data:${img.mediaType};base64,${img.data}`, alt: img.name }),
                  h('span', { className: 'sa-composer-attachment-name', title: img.name }, img.name),
                  h('button', {
                    type: 'button',
                    className: 'sa-composer-attachment-remove',
                    title: '移除图片',
                    'aria-label': `移除 ${img.name}`,
                    onClick: () => setComposerImages((prev: any[]) => prev.filter((item: any) => item.id !== img.id)),
                  }, '×'),
                )),
              ) : null,
              composerDragOver ? h('div', { className: 'sa-composer-drop-hint' }, '松开以添加图片') : null,
              composerExpanded ? h('div', { className: 'sa-composer-foot' },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                  h('div', { className: 'sa-pop-anchor' },
                    h('button', {
                      type: 'button', className: 'sa-cmp-pill',
                      onClick: () => { setModelPicker((v: string) => v === 'router' ? '' : 'router'); setRepoPickerOpen(false) },
                    },
                      h('span', null, 'Router'),
                      h('strong', null, settings.routerModel || '跟随宿主默认'),
                      settings.routerEffort ? h('span', { className: 'sa-cmp-effort-btn' }, settings.routerEffort) : null,
                    ),
                    modelPicker === 'router' ? renderThreeColPicker('router') : null,
                  ),
                  h('div', { className: 'sa-pop-anchor' },
                    h('button', {
                      type: 'button', className: 'sa-cmp-pill',
                      onClick: () => { setModelPicker((v: string) => v === 'worker' ? '' : 'worker'); setRepoPickerOpen(false) },
                    },
                      h('span', null, 'Worker'),
                      h('strong', null, settings.defaultWorkerOrchestrator !== false ? 'Orch' : (settings.workerModel || '跟随宿主默认')),
                      settings.defaultWorkerOrchestrator === false && settings.workerEffort
                        ? h('span', { className: 'sa-cmp-effort-btn' }, settings.workerEffort)
                        : null,
                    ),
                    modelPicker === 'worker' ? renderThreeColPicker('worker') : null,
                  ),
                  h('button', {
                    type: 'button', className: 'sa-cmp-pill', 'data-testid': 'composer-add-image',
                    title: '选择图片（也可粘贴或拖入）',
                    onClick: () => imageFileInputRef.current?.click?.(),
                  }, '图片'),
                  h('input', {
                    ref: imageFileInputRef,
                    type: 'file',
                    accept: 'image/png,image/jpeg,image/webp,image/gif',
                    multiple: true,
                    style: { display: 'none' },
                    'data-testid': 'composer-image-file-input',
                    onChange: (e: any) => {
                      const files = Array.from(e.target?.files ?? [])
                      if (files.length > 0) addComposerImageFiles(files)
                      try { if (e.target) e.target.value = '' } catch { /* ignore */ }
                    },
                  }),
                ),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                  dockedSession?.awaitingReview ? h('button', {
                    type: 'button', className: 'sa-btn sa-btn-sm',
                    onClick: async () => {
                      const res = await runRpc('session/approve', { sessionId: dockedSession.id }, `已验收 ${dockedSession.ticketKey}`)
                      if (res) returnToOverview()
                    },
                  }, '确认通过') : null,
                  h('button', {
                    type: 'button', className: 'sa-send-btn',
                    disabled: busy || submittingDemand || (!composerText.trim() && composerImages.length === 0 && repoConfirmSelection.length === 0),
                    onClick: () => void handleComposerSubmit(),
                  }, dockedQuestion ? '提交答复并继续' : (dockedSession ? '发送给 Worker' : (dockedReq ? '确认仓库' : (submittingDemand ? '识别/提交中…' : '投入执行')))),
                ),
              ) : null,
            ),
          )
        }

        const renderOverview = () => {
          const cards: any[] = []
          for (const r of clarifyReqs) {
            if (Array.isArray(r.disambiguationOptions) && r.disambiguationOptions.length > 0) {
              cards.push({
                key: `d:${r.id}`, tone: 'tone-warn', dot: 'warn', badge: '待确认会话',
                title: r.text.slice(0, 72), desc: r.routerNote || '命中多个候选会话，请点选附着或新建',
                meta: [fmtTime(r.createdAt)],
                onDock: () => void runRpc('request/disambiguate', { requestId: r.id, choice: 'new' }, '已改为新建会话'),
                disambiguateReq: r,
                requestId: r.id,
              })
            } else {
              cards.push({
                key: `r:${r.id}`, tone: 'tone-warn', dot: 'warn', badge: '待确认仓库',
                title: r.text.slice(0, 72), desc: r.routerNote || '请点选目标仓库（支持多选跨仓）',
                meta: [fmtTime(r.createdAt)],
                onDock: () => { setDockedKey(`r:${r.id}`); setRepoConfirmSelection([]) },
                requestId: r.id,
              })
            }
          }
          for (const q of openQuestions) {
            const s = sessions.find((x: any) => x.id === q.sessionId)
            cards.push({
              key: `q:${q.id}`, tone: 'tone-warn', dot: 'warn', badge: q.priority === 0 ? 'P0 待拍板' : '待回答',
              ticketKey: s?.ticketKey, title: q.items?.[0]?.question ?? 'Worker 提问',
              desc: q.items?.[0]?.detail ?? '',
              meta: [s?.title ?? '', fmtTime(q.createdAt)].filter(Boolean),
              onDock: () => openIssueForSession(q.sessionId),
              sessionId: q.sessionId,
              isQuestion: true,
              artifacts: s?.artifacts,
            })
          }
          for (const r of failedRequests) {
            const rSid = r.routerSessionId || runtimeMeta.routerSessionId || ''
            cards.push({
              key: `fr:${r.id}`, tone: 'tone-error', dot: 'err', badge: 'Router 路由失败',
              ticketKey: r.ticketId || '',
              title: r.text.slice(0, 72),
              desc: `${r.errorCode ? `[${r.errorCode}] ` : ''}${r.error || r.routerNote || 'Router 模型异常，请检查模型配置或重试路由'}`,
              meta: ['Router 异常', fmtTime(r.errorAt || r.updatedAt || r.createdAt)],
              onDock: () => { setTab('trigger') },
              failedRequestId: r.id,
              routerSessionId: rSid,
              ticketId: r.ticketId || '',
            })
          }
          for (const s of failedSessions) {
            cards.push({
              key: `s:${s.id}`, tone: 'tone-error', dot: 'err', badge: s.errorCode ? `Worker 异常 · ${s.errorCode}` : '待处理受阻',
              ticketKey: s.ticketKey, title: s.title, desc: s.error || '执行异常，可附带提示重试',
              meta: [s.issue ? `${s.issue.repo}#${s.issue.iid}` : '', fmtTime(s.errorAt || s.updatedAt)].filter(Boolean),
              onDock: () => { setDockedKey(`s:${s.id}`); setTimeout(() => textareaRef.current?.focus?.(), 30) },
              sessionId: s.id,
              ticketIdForRetry: s.ticketId || s.ticketKey || '',
              canFinish: true,
              artifacts: s.artifacts,
            })
          }
          for (const rc of reviewCardsMeta) {
            if (rc.track && rc.linked) {
              const firstSid = rc.linked[0]?.id
              const doneCount = rc.linked.filter((x: any) => x.state === 'idle' || x.state === 'done').length
              const tVerdict = rc.track.summaryVerdict
              const tBadge = tVerdict === 'pass'
                ? '已自证 PASS'
                : (tVerdict === 'fail' ? '门禁未通过' : (tVerdict === 'missing' ? '缺少 Proof' : (tVerdict === 'attention' ? '有关注项' : '待验收')))
              const tDot = tVerdict === 'fail' || tVerdict === 'missing' ? 'err' : (tVerdict === 'attention' ? 'warn' : 'ok')
              const summaryStatus = rc.track.summaryGenerating
                ? '总结生成中…'
                : (rc.track.summaryModel && rc.track.summaryModel !== 'deterministic' && rc.track.summaryModel !== 'cached' ? '总结已就绪' : '')
              const ticketSummary = rc.linked.map((x: any) => `#${x.ticketKey}`).join(' ')
              cards.push({
                key: `trk:${rc.track.id}`,
                tone: tDot === 'err' ? 'tone-error' : (tDot === 'warn' ? 'tone-warn' : 'tone-review'),
                dot: tDot,
                badge: tBadge,
                ticketKey: rc.track.id, title: rc.track.title,
                desc: `共 ${doneCount}/${rc.linked.length} 个子任务已执行完毕，点击查看综合报告与各仓 Proof`,
                meta: [ticketSummary, summaryStatus, fmtTime(rc.track.updatedAt)].filter(Boolean),
                onDock: () => { setSelectedTrackId(rc.track.id); setSelectedSessionId(''); setTab('execution') },
                trackId: rc.track.id,
                detailSessionId: firstSid,
                ...(rc.linked.length === 1 && firstSid ? { sessionId: firstSid } : {}),
                isTrackReview: true,
                artifacts: rc.track.artifacts,
              })
            } else if (rc.session) {
              const s = rc.session
              const acc = s.acceptance
              const sDot = acc?.verdict === 'fail' || acc?.verdict === 'missing' ? 'err' : (acc?.verdict === 'attention' ? 'warn' : 'ok')
              cards.push({
                key: `s:${s.id}`,
                tone: sDot === 'err' ? 'tone-error' : (sDot === 'warn' ? 'tone-warn' : 'tone-review'),
                dot: sDot,
                badge: acc?.verdictLabel || '任务已完成 · 待确认',
                ticketKey: s.ticketKey, title: s.title, desc: acc?.verdictReason || s.lastSummary || '点击查看完整报告或确认完成',
                meta: [s.issue ? `${s.issue.repo}#${s.issue.iid}` : '', fmtTime(s.updatedAt)].filter(Boolean),
                onDock: () => { setSelectedSessionId(s.id); setSelectedTrackId(''); setTab('execution') },
                onReplyDock: () => { setDockedKey(`s:${s.id}`); setTimeout(() => textareaRef.current?.focus?.(), 30) },
                sessionId: s.id,
                isReview: true,
                artifacts: s.artifacts,
              })
            }
          }

          const warnRepos = [
            ...gitlabRepos.filter((r: any) => r.enabled && r.status !== 'healthy').map((r: any) => ({ ...r, provider: 'gitlab' })),
            ...githubRepos.filter((r: any) => r.enabled && r.status !== 'healthy').map((r: any) => ({ ...r, provider: 'github' })),
          ]

          // Derive real-time orbit tasks and aggregate by Issue / Track (up to 10 visible).
          const orbitTasks: any[] = []
          for (const r of requests) {
            if (r.attachedSessionId || (Array.isArray(r.dispatchIds) && r.dispatchIds.length > 0)) continue
            if (r.state === 'routing' || r.state === 'queued') {
              const tr = r.trackId ? tracks.find((x: any) => x.id === r.trackId) : null
              orbitTasks.push({
                id: `req:${r.id}`,
                requestId: r.id,
                stage: 'routing',
                repo: (r.targetRepos?.[0] ?? r.text.slice(0, 18)).split('/').pop() || '路由中',
                ticketKey: '',
                trackId: r.trackId || '',
                groupId: r.trackId ? `trk:${r.trackId}` : `req:${r.id}`,
                groupKey: r.trackId || '路由',
                groupTitle: tr?.title || r.text.slice(0, 48) || '新需求路由中',
                title: r.text.slice(0, 80),
                desc: r.routerNote || r.text.slice(0, 160),
                steps: 0,
                toolCalls: 0,
                startTs: r.createdAt,
                endTs: undefined,
                updatedAt: r.updatedAt || r.createdAt,
                elapsed: fmtElapsed(r.createdAt),
              })
            }
          }
          for (const s of sessions) {
            if (s.state === 'aborted') continue
            const openQ = openQuestions.find((q: any) => q.sessionId === s.id)
            const wsObj = workspaces.find((w: any) => w.id === s.workspaceId)
            const tObj = s.ticketId ? tickets.find((x: any) => x.id === s.ticketId) : null
            const tr = s.trackId ? tracks.find((x: any) => x.id === s.trackId) : null
            const reqObj = s.requestId ? requests.find((x: any) => x.id === s.requestId) : null
            const phaseText = String(s.phase ?? '')
            let stage = 'executing'
            if (openQ || s.state === 'pending') stage = 'ask'
            else if (s.state === 'failed') stage = 'error'
            else if (isSessionInReviewStage(s)) stage = 'review'
            else if (s.state === 'done' || s.state === 'idle') stage = 'done'
            else if (/plan|规划/i.test(phaseText) || s.state === 'queued' || s.state === 'starting') stage = 'planning'
            const repoName = (s.issue?.repo ? String(s.issue.repo).split('/').pop() : '') || (s.targetRepo ? String(s.targetRepo).split('/').pop() : '') || wsObj?.name || s.title.slice(0, 18)
            const groupId = s.ticketId
              ? `tkt:${s.ticketId}`
              : (s.trackId
                ? `trk:${s.trackId}`
                : (s.issue ? `iss:${s.issue.repo}#${s.issue.iid}` : (s.requestId ? `req:${s.requestId}` : `sess:${s.id}`)))
            const groupKey = s.ticketId || s.trackId || (s.issue ? `${String(s.issue.repo).split('/').pop()}#${s.issue.iid}` : s.ticketKey)
            const groupTitle = tObj?.title || tr?.title || s.issue?.title || (reqObj?.text ? String(reqObj.text).slice(0, 48) : s.title)
            const startTs = s.startedAt || s.createdAt
            const endTs = (stage === 'done' || stage === 'error') ? (s.endedAt || s.updatedAt) : undefined
            orbitTasks.push({
              id: `sess:${s.id}`,
              sessionId: s.id,
              questionId: openQ?.id || '',
              stage,
              repo: repoName,
              ticketKey: s.ticketKey,
              ticketId: s.ticketId || '',
              ticketRole: s.ticketRole || 'lead',
              subagents: Array.isArray(s.subagents) ? s.subagents : [],
              trackId: s.trackId || '',
              groupId,
              groupKey,
              groupTitle,
              title: s.title,
              desc: s.lastSummary || s.goal || s.title,
              steps: s.turns || 0,
              toolCalls: s.toolCalls || 0,
              startTs,
              endTs,
              updatedAt: s.updatedAt || startTs || 0,
              elapsed: fmtElapsed(startTs, endTs),
              fadeOut: false,
              userConfirmedDone: s.state === 'done',
              doneConfirmedAt: s.state === 'done' ? (s.confirmedAt || s.endedAt || s.updatedAt || 0) : 0,
            })
          }

          const orbitNowMs = Date.now()
          const starOrbitTasks = orbitTasks.filter((t: any) => !(t.userConfirmedDone && orbitNowMs - (t.doneConfirmedAt || 0) >= ORBIT_DONE_TTL_MS))
          const completedOrbitTasks = orbitTasks
            .filter((t: any) => t.userConfirmedDone)
            .sort((a: any, b: any) => (b.doneConfirmedAt || b.endTs || b.updatedAt || 0) - (a.doneConfirmedAt || a.endTs || a.updatedAt || 0))

          const groupMap = new Map<string, any>()
          for (const t of starOrbitTasks) {
            let g = groupMap.get(t.groupId)
            if (!g) {
              g = {
                id: t.groupId,
                key: t.groupKey,
                title: t.groupTitle,
                trackId: t.trackId || '',
                sessionId: t.sessionId || '',
                primaryStage: t.stage,
                tasks: [],
                totalSteps: 0,
                totalTools: 0,
                doneCount: 0,
                activeCount: 0,
                askCount: 0,
                errorCount: 0,
                minStartTs: t.startTs || 0,
                maxEndTs: t.endTs || 0,
                updatedAt: t.updatedAt || 0,
              }
              groupMap.set(t.groupId, g)
            }
            g.tasks.push(t)
            g.totalSteps += t.steps || 0
            g.totalTools += t.toolCalls || 0
            if (t.stage === 'done') g.doneCount++
            else g.activeCount++
            if (t.stage === 'ask') g.askCount++
            if (t.stage === 'error') g.errorCount++
            if (stagePriority(t.stage) > stagePriority(g.primaryStage)) g.primaryStage = t.stage
            if (t.startTs && (!g.minStartTs || t.startTs < g.minStartTs)) g.minStartTs = t.startTs
            if (t.endTs && t.endTs > g.maxEndTs) g.maxEndTs = t.endTs
            if ((t.updatedAt || 0) > g.updatedAt) g.updatedAt = t.updatedAt || 0
          }
          const allOrbitGroups = [...groupMap.values()].map((g: any) => ({
            ...g,
            tasks: [...(g.tasks ?? [])].sort((a: any, b: any) => {
              const aDone = a.stage === 'done' ? 1 : 0
              const bDone = b.stage === 'done' ? 1 : 0
              if (aDone !== bDone) return aDone - bDone
              if (!aDone) {
                const pr = stagePriority(b.stage) - stagePriority(a.stage)
                if (pr !== 0) return pr
                return (b.updatedAt || 0) - (a.updatedAt || 0)
              }
              return (b.endTs || b.updatedAt || 0) - (a.endTs || a.updatedAt || 0)
            }),
            isMulti: g.tasks.length > 1 || Boolean(g.trackId),
            elapsed: fmtElapsed(g.minStartTs || undefined, g.activeCount === 0 ? (g.maxEndTs || undefined) : undefined),
          })).sort((a: any, b: any) => {
            const pa = a.activeCount > 0 ? 1 : 0
            const pb = b.activeCount > 0 ? 1 : 0
            if (pb !== pa) return pb - pa
            const prDiff = stagePriority(b.primaryStage) - stagePriority(a.primaryStage)
            if (prDiff !== 0) return prDiff
            return (b.updatedAt || 0) - (a.updatedAt || 0)
          })
          const visibleOrbitGroups = allOrbitGroups.slice(0, ORBIT_MAX_ISSUES)
          const hiddenOrbitGroupCount = Math.max(0, allOrbitGroups.length - ORBIT_MAX_ISSUES)

          const handleToggleLiveCollapse = () => {
            setLiveCollapsed((prev: boolean) => {
              const next = !prev
              try { (globalThis as any).localStorage?.setItem?.('dsh-superagent-orbit-collapsed', next ? '1' : '0') } catch { /* ignore */ }
              return next
            })
          }

          const handleSelectOrbitTask = (t: any) => {
            if (t.stage === 'ask' && t.sessionId) {
              openIssueForSession(t.sessionId)
            } else if (t.stage === 'error' && t.sessionId) {
              setDockedKey(`s:${t.sessionId}`)
              setTimeout(() => textareaRef.current?.focus?.(), 30)
            } else if (t.sessionId) {
              openIssueForSession(t.sessionId)
            } else {
              setTab('trigger')
            }
          }

          return h('div', { className: 'sa-section', style: { gap: 20 } },
            routerHasError ? h('div', { className: 'sa-error-box', 'data-testid': 'router-error-banner' },
              h('div', { className: 'sa-error-head' },
                h('span', { className: 'sa-dot inline err' }),
                h('span', null, 'Router 模型 / 运行时异常'),
                runtimeMeta.routerErrorCode ? h('span', { className: 'sa-tag err mono' }, runtimeMeta.routerErrorCode) : null,
                runtimeMeta.routerErrorAt ? h('span', { className: 'sa-row-key', style: { marginLeft: 'auto' } }, fmtTime(runtimeMeta.routerErrorAt)) : null,
              ),
              h('pre', { className: 'sa-error-msg' }, runtimeMeta.routerError || 'Router 回合异常结束，受影响请求已暂停自动重试。'),
              h('div', { className: 'sa-row-actions' },
                runtimeMeta.routerSessionId ? h('button', {
                  type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                  'data-testid': 'router-error-open-session',
                  onClick: () => openNativeSession(runtimeMeta.routerSessionId),
                }, '打开 Router 会话') : null,
                h('button', {
                  type: 'button', className: 'sa-btn sa-btn-sm',
                  'data-testid': 'router-error-retry',
                  disabled: busy,
                  onClick: () => void runRpc('request/retry', {}, '已重新排队失败请求'),
                }, failedRequests.length > 0 ? `重试失败请求 (${failedRequests.length})` : '恢复 Router'),
                h('button', {
                  type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                  onClick: () => setTab('settings'),
                }, '模型设置'),
              ),
            ) : null,
            paused ? h('div', { className: 'sa-banner warn', style: { alignItems: 'center' } },
              h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 10 } },
                h('span', { className: 'sa-dot inline warn', style: { marginTop: 4 } }),
                h('div', null,
                  h('div', { style: { fontWeight: 600, fontSize: 13 } }, '全部工作已停止，可安全重启 DSH Desktop'),
                  h('div', { className: 'sa-row-desc', style: { marginTop: 2 } },
                    resumableCount > 0
                      ? `共 ${resumableCount} 个任务已保留上下文与 Worktree，重启后点击续跑即可恢复`
                      : '当前无待续跑任务，点击恢复处理即可接收新任务',
                  ),
                ),
              ),
              h('button', {
                type: 'button',
                className: 'sa-btn sa-btn-primary sa-btn-sm',
                disabled: busy,
                onClick: () => void handleResumeAll(),
              }, resumableCount > 0 ? `▶ 续跑全部 (${resumableCount})` : '▶ 恢复运行'),
            ) : null,
            h('div', { className: 'sa-overview-panels' },
            h('section', { className: 'sa-needs-panel', 'data-testid': 'needs-panel' },
              h('div', { className: 'sa-section-head' },
                h('h2', { className: 'sa-section-title' }, `需要我处理 (${cards.length})`),
                h('span', { className: 'sa-section-sub' }, cards.length > 0 ? `共 ${cards.length} 项待办，点击 Issue 查看总结报告与提问核对` : '已清空'),
              ),
              cards.length === 0
                ? h('div', { className: 'sa-quiet' }, h('span', { className: 'sa-dot inline ok' }), '暂无需要你处理的事项，系统保持静默。')
                : h('div', {
                  ref: needsListRef,
                  className: 'sa-task-list sa-needs-list',
                  'data-testid': 'needs-list',
                  style: { maxHeight: `${needsViewportHeight >= 120 ? needsViewportHeight : 336}px` },
                },
                  ...cards.map((c) => h('div', {
                    key: c.key,
                    className: `sa-task-card ${c.tone} ${dockedKey === c.key ? 'docked' : ''}`,
                    onClick: c.onDock,
                  },
                    h('div', { className: 'sa-row-main' },
                      h('span', { className: `sa-dot ${c.dot}` }),
                      h('div', { className: 'sa-row-body' },
                        h('div', { className: 'sa-row-title-line' },
                          c.ticketKey ? h('span', { className: 'sa-row-key' }, `#${c.ticketKey}`) : null,
                          h('span', { className: 'sa-row-title' }, c.title),
                          h('span', { className: `sa-tag ${c.dot === 'ok' ? 'ok' : (c.dot === 'err' ? 'err' : 'warn')}` }, c.badge),
                          dockedKey === c.key ? h('span', { className: 'sa-tag accent' }, '已对接输入框') : null,
                        ),
                        c.artifacts?.length ? renderArtifactTags(c.artifacts, 'ov-' + c.key) : null,
                        c.desc ? h('div', { className: 'sa-row-desc' }, c.desc) : null,
                        h('div', { className: 'sa-row-meta' }, ...c.meta.map((m: string, i: number) => h('span', { key: i }, m))),
                      ),
                    ),
                    h('div', { className: 'sa-row-actions', onClick: (e: any) => e.stopPropagation() },
                      c.isTrackReview ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                        onClick: async () => {
                          const res = await runRpc('track/finish', { trackId: c.trackId }, `已关闭 ${c.ticketKey}`)
                          if (res) returnToOverview()
                        },
                      }, '关闭 Issue') : null,
                      c.isTrackReview ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm',
                        onClick: () => void runRpc('track/cancel', { trackId: c.trackId }, `已取消 ${c.ticketKey}`),
                      }, '取消') : null,
                      c.isTrackReview ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                        onClick: c.onDock,
                      }, '查看 Issue') : null,
                      !c.isTrackReview && c.disambiguateReq
                        ? h('div', { className: 'sa-row-actions' },
                          ...(c.disambiguateReq.disambiguationOptions ?? []).map((opt: any) => h('button', {
                            key: opt.sessionId, type: 'button', className: 'sa-btn sa-btn-sm',
                            onClick: () => void runRpc('request/disambiguate', { requestId: c.disambiguateReq.id, choice: 'attach', sessionId: opt.sessionId }, `已附着 #${opt.ticketKey}`),
                          }, `附着 #${opt.ticketKey}`)),
                          h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: c.onDock }, '新建会话'),
                        )
                        : (!c.isTrackReview && !c.isReview ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: c.onDock }, dockedKey === c.key ? '已对接' : (c.isQuestion ? '去 Issue 回答' : '对接处理')) : null),
                      c.requestId ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm',
                        onClick: async () => {
                          const res = await runRpc('request/cancel', { requestId: c.requestId }, '已取消该任务')
                          if (res && dockedKey === c.key) { setDockedKey(''); setRepoConfirmSelection([]) }
                        },
                      }, '取消') : null,
                      c.failedRequestId ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                        onClick: () => void runRpc('request/retry', { requestId: c.failedRequestId }, '已重试路由'),
                      }, '重试路由') : null,
                      c.routerSessionId ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                        onClick: () => openNativeSession(c.routerSessionId),
                      }, '打开 Router 会话') : null,
                      c.failedRequestId ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm',
                        onClick: () => void runRpc('request/cancel', { requestId: c.failedRequestId }, '已取消该请求'),
                      }, '取消') : null,
                      c.ticketIdForRetry ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                        onClick: () => void runRpc('ticket/retry-fresh', { ticketId: c.ticketIdForRetry }, `已为 ${c.ticketIdForRetry} 创建新会话重跑`),
                      }, '重建重试') : null,
                      c.canFinish ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-sm',
                        onClick: async () => {
                          const res = await runRpc('session/finish', { sessionId: c.sessionId }, '已结束该任务')
                          if (res && dockedKey === c.key) setDockedKey('')
                        },
                      }, '结束') : null,
                      c.isReview ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-sm',
                        onClick: c.onDock,
                      }, '查看 Issue') : null,
                      c.isReview ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                        onClick: async () => {
                          const res = await runRpc('session/approve', { sessionId: c.sessionId }, '已关闭 Issue')
                          if (res) returnToOverview()
                        },
                      }, '关闭 Issue') : null,
                      c.sessionId ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm',
                        onClick: async () => {
                          const res = await runRpc('session/stop', { sessionId: c.sessionId }, '已取消该任务')
                          if (res && dockedKey === c.key) setDockedKey('')
                        },
                      }, c.isQuestion ? '取消任务' : '取消') : null,
                      c.sessionId ? h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: () => openNativeSession(c.sessionId) }, '打开会话') : null,
                    ),
                  )),
                ),
            ),
            renderTicketDetail(),
            h(LiveOrbitStage, {
              groups: visibleOrbitGroups,
              completedTasks: completedOrbitTasks,
              hiddenGroupCount: hiddenOrbitGroupCount,
              activeSlots,
              maxSlots,
              collapsed: liveCollapsed,
              paused,
              resumableCount,
              busy,
              onHaltAll: () => void handleHaltAll(),
              onResumeAll: () => void handleResumeAll(),
              onToggleCollapse: handleToggleLiveCollapse,
              onSelectTask: handleSelectOrbitTask,
              onSelectSubagent: (sub: any, task: any) => {
                if (sub?.local && sub?.id) openNativeSession(sub.id)
                else if (task?.sessionId) openNativeSession(task.sessionId)
              },
              onOpenTrack: (trackId: string) => { setSelectedTrackId(trackId); setSelectedSessionId(''); setTab('execution') },
              onOpenAllExec: () => { setSelectedSessionId(''); setSelectedTrackId(''); setTab('execution') },
            }),
            ),

            h('section', { className: 'sa-section' },
              h('div', { className: 'sa-section-head' },
                h('h2', { className: 'sa-section-title' }, '系统问题'),
                h('span', { className: 'sa-section-sub' }, '仅展示影响轮询或派单的异常'),
              ),
              paused ? h('div', { className: 'sa-banner warn' },
                h('span', null, '执行器已暂停（可安全重启，重启后点击续跑即可恢复）'),
                h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', disabled: busy, onClick: () => void handleResumeAll() }, resumableCount > 0 ? `▶ 续跑 (${resumableCount})` : '恢复处理'),
              ) : null,
              routerHasError ? h('div', { className: 'sa-row', 'data-testid': 'system-router-error' },
                h('div', { className: 'sa-row-main' },
                  h('span', { className: 'sa-dot err' }),
                  h('div', { className: 'sa-row-body' },
                    h('div', { className: 'sa-row-title-line' },
                      h('span', { className: 'sa-row-title' }, 'Router 模型异常'),
                      runtimeMeta.routerErrorCode ? h('span', { className: 'sa-tag err mono' }, runtimeMeta.routerErrorCode) : null,
                      runtimeMeta.routerErrorAt ? h('span', { className: 'sa-row-key' }, fmtTime(runtimeMeta.routerErrorAt)) : null,
                    ),
                    h('div', { className: 'sa-row-desc' }, runtimeMeta.routerError || 'Router 回合异常结束，请检查模型设置或打开会话排查。'),
                  ),
                ),
                h('div', { className: 'sa-row-actions' },
                  runtimeMeta.routerSessionId ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => openNativeSession(runtimeMeta.routerSessionId) }, '打开 Router 会话') : null,
                  h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc('request/retry', {}, '已重试失败请求') }, '重试'),
                  h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: () => setTab('settings') }, '设置'),
                ),
              ) : null,
              ...warnRepos.map((r: any) => h('div', { key: `${r.provider}:${r.repo}`, className: 'sa-row' },
                h('div', { className: 'sa-row-main' },
                  h('span', { className: 'sa-dot warn' }),
                  h('div', { className: 'sa-row-body' },
                    h('div', { className: 'sa-row-title' }, `${r.provider === 'github' ? 'GitHub' : 'GitLab'} 轮询异常：${r.repo}`),
                    h('div', { className: 'sa-row-desc' }, r.statusNote || '请检查 Host / Token / 网络连通性'),
                  ),
                ),
                h('button', {
                  type: 'button',
                  className: 'sa-btn sa-btn-sm',
                  'data-testid': `warn-repo-retry-${r.provider}-${r.repo}`,
                  onClick: () => void runRpc(r.provider === 'github' ? 'github/poll' : 'gitlab/poll', { repo: r.repo }, `已重试轮询 ${r.repo}`),
                }, '重试'),
              )),
              !paused && !routerHasError && warnRepos.length === 0
                ? h('div', { className: 'sa-quiet' }, h('span', { className: 'sa-dot inline ok' }), '系统运行正常，暂无异常。')
                : null,
            ),
          )
        }

        const renderGitLabGlabBlock = (d: any) => {
          return (
              h('div', { className: 'sa-field sa-field-stack' },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' } },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, 'glab CLI（可选，方便 Worker 创建 MR）'),
                    h('div', { className: 'sa-field-hint' },
                      glabStatus?.installed
                        ? `已安装：${glabStatus.version || glabStatus.path}${glabStatus.authHost ? ` · ${glabStatus.authenticated ? '已登录 ' : '未登录 '}${glabStatus.authHost}` : ''}`
                        : '未检测到 glab（不影响 REST API Token 模式；点击右侧可一键安装）',
                    ),
                  ),
                  h('div', { className: 'sa-row-actions' },
                    h('button', { type: 'button', className: 'sa-btn sa-btn-sm', disabled: busy, onClick: () => void runRpc('gitlab/glab/status', {}, '已检测 glab 状态') }, '检测 glab'),
                    h('button', {
                      type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', disabled: busy,
                      onClick: async () => {
                        const res = await runRpc('gitlab/glab/install', { syncLogin: Boolean(snap?.gitlabTokenConfigured && d.gitlabHost) })
                        if (res?.result) {
                          setGlabLog(res.result.error || res.result.log || '完成')
                          showToast(res.result.ok ? 'glab 已就绪' : (res.result.error || '安装失败'))
                        }
                      },
                    }, glabStatus?.installed ? '同步登录态' : '一键安装 glab'),
                  ),
                ),
                glabLog ? h('pre', { className: 'sa-pre', style: { maxHeight: 140 } }, glabLog) : null,
              )
          )
        }

        const renderGitLabRepoManager = (d: any, setField: any) => {
          return (
              h('div', { className: 'sa-field sa-field-stack' },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, '添加与管理监控仓库（group/repo ↔ 本地目录）'),
                    h('div', { className: 'sa-field-hint' }, '聚焦输入框即可搜索远端 GitLab 项目或本地 Git 仓库（支持 ~/ 路径补全与双向自动填充）。'),
                  ),
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-sm', disabled: scanningBatch || busy,
                    onClick: async () => {
                      setScanningBatch(true)
                      try {
                        const res = await runRpc('gitlab/repo/discover', {})
                        const existingKeys = new Set(gitlabRepos.map((r: any) => String(r.repo ?? '').toLowerCase()))
                        const unadded = (res?.discovered ?? []).filter((item: any) =>
                          !isKnownGitHubHost(item.host) && !existingKeys.has(String(item.repo ?? '').toLowerCase()),
                        )
                        setDiscoveredBatch(unadded)
                        showToast(unadded.length > 0 ? `发现 ${unadded.length} 个未添加的本地 Git 仓库` : '未发现新的本地 Git 仓库')
                      } finally {
                        setScanningBatch(false)
                      }
                    },
                  }, scanningBatch ? '扫描中…' : '扫描本地 Git 仓库'),
                ),

                h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                  h('div', { className: 'sa-combo-wrap', onClick: (e: any) => e.stopPropagation() },
                    h('input', {
                      className: 'sa-input', style: { width: 255 },
                      placeholder: '搜索或输入 group/repo（聚焦自动列出项目）',
                      value: newRepoPath,
                      onFocus: () => { setRemoteOpen(true); setLocalOpen(false); scheduleRemoteSearch(newRepoPath, true) },
                      onChange: (e: any) => {
                        const v = e.target.value
                        setNewRepoPath(v)
                        setSelectedCloneUrl('')
                        setSelectedRemoteUncloned(false)
                        setRemoteOpen(true)
                        setLocalOpen(false)
                        scheduleRemoteSearch(v, false)
                      },
                    }),
                    remoteOpen ? (() => {
                      const existingRepoSet = new Set(gitlabRepos.map((r: any) => String(r.repo ?? '').toLowerCase()))
                      const allRemoteItems = [
                        ...remoteResults.map((p: any) => ({
                          key: String(p.repo).toLowerCase(),
                          repo: String(p.repo),
                          localPath: p.matchedLocalPath || '',
                          branch: p.defaultBranch || 'main',
                          cloneUrl: p.sshUrl || p.httpUrl || '',
                          description: p.description || '',
                          isLocalFallback: false,
                        })),
                        ...remoteLocalFallback.filter((loc: any) => !isKnownGitHubHost(loc.host)).map((loc: any) => ({
                          key: String(loc.repo).toLowerCase(),
                          repo: String(loc.repo),
                          localPath: loc.localPath || '',
                          branch: loc.branch || 'main',
                          cloneUrl: '',
                          description: '',
                          isLocalFallback: true,
                        })),
                      ]
                      const unaddedRemote = allRemoteItems.filter(it => !existingRepoSet.has(it.key))
                      const selectableRemote = unaddedRemote.length > 0 ? unaddedRemote : allRemoteItems
                      const checkedRemoteCountInView = selectableRemote.filter(it => Boolean(checkedRemoteMap[it.key])).length
                      const allRemoteChecked = selectableRemote.length > 0 && checkedRemoteCountInView === selectableRemote.length
                      const checkedRemoteList = Object.values(checkedRemoteMap) as any[]
                      const toggleRemoteItem = (it: any) => {
                        setCheckedRemoteMap((prev: Record<string, any>) => {
                          const next = { ...prev }
                          if (next[it.key]) delete next[it.key]
                          else next[it.key] = { repo: it.repo, localPath: it.localPath, branch: it.branch, ...(it.cloneUrl ? { cloneUrl: it.cloneUrl } : {}) }
                          return next
                        })
                      }
                      const toggleAllRemote = () => {
                        setCheckedRemoteMap((prev: Record<string, any>) => {
                          const next = { ...prev }
                          if (allRemoteChecked) {
                            for (const it of selectableRemote) delete next[it.key]
                          } else {
                            for (const it of selectableRemote) {
                              next[it.key] = { repo: it.repo, localPath: it.localPath, branch: it.branch, ...(it.cloneUrl ? { cloneUrl: it.cloneUrl } : {}) }
                            }
                          }
                          return next
                        })
                      }
                      const fillRemoteItem = (it: any) => {
                        setNewRepoPath(it.repo)
                        setRemoteOpen(false)
                        if (it.localPath) {
                          setNewRepoLocal(it.localPath)
                          setSelectedCloneUrl('')
                          setSelectedRemoteUncloned(false)
                          showToast(`已自动匹配本地目录：${it.localPath}`)
                        } else {
                          const slug = String(it.repo).split('/').pop() || 'repo'
                          const baseRoot = (d.newProjectRoot || settings.newProjectRoot || '~/workspace').replace(/\/+$/, '')
                          setNewRepoLocal((prev: string) => prev.trim() ? prev : `${baseRoot}/${slug}`)
                          setSelectedCloneUrl(it.cloneUrl || '')
                          setSelectedRemoteUncloned(true)
                        }
                      }
                      const renderRemoteRow = (it: any) => {
                        const checked = Boolean(checkedRemoteMap[it.key])
                        const alreadyAdded = existingRepoSet.has(it.key)
                        return h('div', {
                          key: `${it.isLocalFallback ? 'loc' : 'gl'}:${it.repo}`,
                          className: `sa-combo-item ${checked ? 'checked' : ''}`,
                          onClick: () => toggleRemoteItem(it),
                        },
                          h('input', {
                            type: 'checkbox',
                            className: 'sa-combo-item-check',
                            checked,
                            onClick: (e: any) => e.stopPropagation(),
                            onChange: () => toggleRemoteItem(it),
                          }),
                          h('div', { className: 'sa-combo-item-main' },
                            h('div', { className: 'sa-combo-item-top' },
                              h('span', { className: 'sa-mono', style: { fontWeight: 600 } }, it.repo),
                              h('div', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
                                alreadyAdded ? h('span', { className: 'sa-tag' }, '已添加') : null,
                                it.localPath
                                  ? h('span', { className: 'sa-tag ok' }, '已匹配本地')
                                  : h('span', { className: 'sa-tag warn' }, '远端未克隆'),
                              ),
                            ),
                            h('div', { className: `sa-combo-meta ${it.localPath ? 'sa-mono' : ''}` },
                              it.localPath
                                ? `${it.localPath}${it.isLocalFallback && it.branch ? ` · ${it.branch}` : ''}`
                                : (it.description || `默认分支：${it.branch || 'main'}`),
                            ),
                          ),
                          h('div', { className: 'sa-combo-item-actions', onClick: (e: any) => e.stopPropagation() },
                            h('button', {
                              type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                              onClick: () => fillRemoteItem(it),
                            }, '填入'),
                          ),
                        )
                      }
                      const remoteOnlyRows = allRemoteItems.filter(it => !it.isLocalFallback)
                      const localFallbackRows = allRemoteItems.filter(it => it.isLocalFallback)
                      return h('div', { className: 'sa-combo-pop' },
                        (allRemoteItems.length > 0 || checkedRemoteList.length > 0) ? h('div', { className: 'sa-combo-bar' },
                          h('label', { className: 'sa-combo-check-label' },
                            h('input', {
                              type: 'checkbox',
                              checked: allRemoteChecked,
                              disabled: selectableRemote.length === 0,
                              onChange: toggleAllRemote,
                            }),
                            `全选 (${checkedRemoteCountInView}/${selectableRemote.length})`,
                          ),
                          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                            checkedRemoteList.length > 0 ? h('button', {
                              type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                              onClick: () => setCheckedRemoteMap({}),
                            }, '清空') : null,
                            h('button', {
                              type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                              disabled: busy || checkedRemoteList.length === 0,
                              onClick: async () => {
                                const payload = checkedRemoteList.map(x => ({
                                  repo: x.repo,
                                  localPath: x.localPath,
                                  branch: x.branch,
                                  ...(newRepoLabels.trim() ? { labelOverride: newRepoLabels.trim() } : {}),
                                }))
                                await runRpc('gitlab/repo/upsert-batch', { repos: payload }, `已批量添加 ${checkedRemoteList.length} 个 GitLab 仓库`)
                                setCheckedRemoteMap({})
                                setRemoteOpen(false)
                              },
                            }, `批量添加 (${checkedRemoteList.length})`),
                          ),
                        ) : null,
                        h('div', { className: 'sa-combo-list' },
                          remoteLoading ? h('div', { className: 'sa-combo-empty' }, '正在搜索 GitLab 项目与本地仓库…') : null,
                          remoteHint ? h('div', { className: 'sa-combo-head', style: { color: 'var(--sa-warn-fg)' } }, remoteHint) : null,
                          remoteOnlyRows.length > 0 ? h('div', { className: 'sa-combo-head' }, h('span', null, `GitLab 远端项目（${remoteOnlyRows.length}）`)) : null,
                          ...remoteOnlyRows.map(renderRemoteRow),
                          localFallbackRows.length > 0 ? h('div', { className: 'sa-combo-head' }, h('span', null, `本地已存在 Git 仓库（${localFallbackRows.length}）`)) : null,
                          ...localFallbackRows.map(renderRemoteRow),
                          !remoteLoading && allRemoteItems.length === 0
                            ? h('div', { className: 'sa-combo-empty' }, '未找到匹配项，可直接输入 group/repo 手动添加。')
                            : null,
                        ),
                      )
                    })() : null,
                  ),

                  h('div', { className: 'sa-combo-wrap', onClick: (e: any) => e.stopPropagation() },
                    h('input', {
                      className: 'sa-input', style: { width: 255 },
                      placeholder: '搜索本地 Git 仓库或输入 ~/ 路径补全',
                      value: newRepoLocal,
                      onFocus: () => { setLocalOpen(true); setRemoteOpen(false); scheduleLocalSearch(newRepoLocal, true) },
                      onChange: (e: any) => {
                        const v = e.target.value
                        setNewRepoLocal(v)
                        setLocalOpen(true)
                        setRemoteOpen(false)
                        scheduleLocalSearch(v, false)
                      },
                    }),
                    localOpen ? (() => {
                      const existingRepoSet = new Set(gitlabRepos.map((r: any) => String(r.repo ?? '').toLowerCase()))
                      const addableLocal = (it: any) => Boolean(it && it.isGit && it.repo && !isKnownGitHubHost(it.host))
                      const gitLocalItems = localResults.filter(addableLocal)
                      const baseSelectable = gitLocalItems
                      const unaddedLocal = baseSelectable.filter((it: any) => !existingRepoSet.has(String(it.repo || it.name).toLowerCase()))
                      const selectableLocal = unaddedLocal.length > 0 ? unaddedLocal : baseSelectable
                      const checkedLocalCountInView = selectableLocal.filter((it: any) => Boolean(checkedLocalMap[it.localPath])).length
                      const allLocalChecked = selectableLocal.length > 0 && checkedLocalCountInView === selectableLocal.length
                      const checkedLocalList = Object.values(checkedLocalMap) as any[]
                      const toggleLocalItem = (item: any) => {
                        setCheckedLocalMap((prev: Record<string, any>) => {
                          const next = { ...prev }
                          if (next[item.localPath]) delete next[item.localPath]
                          else next[item.localPath] = { repo: item.repo, localPath: item.localPath, branch: item.branch || 'main', name: item.name, host: item.host || '' }
                          return next
                        })
                      }
                      const toggleAllLocal = () => {
                        setCheckedLocalMap((prev: Record<string, any>) => {
                          const next = { ...prev }
                          if (allLocalChecked) {
                            for (const it of selectableLocal) delete next[it.localPath]
                          } else {
                            for (const it of selectableLocal) {
                              next[it.localPath] = { repo: it.repo, localPath: it.localPath, branch: it.branch || 'main', name: it.name, host: it.host || '' }
                            }
                          }
                          return next
                        })
                      }
                      return h('div', { className: 'sa-combo-pop' },
                        (localResults.length > 0 || checkedLocalList.length > 0) ? h('div', { className: 'sa-combo-bar' },
                          h('label', { className: 'sa-combo-check-label' },
                            h('input', {
                              type: 'checkbox',
                              checked: allLocalChecked,
                              disabled: selectableLocal.length === 0,
                              onChange: toggleAllLocal,
                            }),
                            `全选${gitLocalItems.length > 0 ? ' Git 仓库' : ''} (${checkedLocalCountInView}/${selectableLocal.length})`,
                          ),
                          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                            checkedLocalList.length > 0 ? h('button', {
                              type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                              onClick: () => setCheckedLocalMap({}),
                            }, '清空') : null,
                            h('button', {
                              type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                              disabled: busy || checkedLocalList.length === 0,
                              onClick: async () => {
                                const payload = checkedLocalList.map(x => ({
                                  repo: x.repo || x.name,
                                  localPath: x.localPath,
                                  branch: x.branch || 'main',
                                  ...(x.host ? { host: x.host } : {}),
                                  ...(newRepoLabels.trim() ? { labelOverride: newRepoLabels.trim() } : {}),
                                }))
                                await runRpc('gitlab/repo/upsert-batch', { repos: payload }, `已批量添加 ${checkedLocalList.length} 个本地仓库`)
                                setCheckedLocalMap({})
                                setLocalOpen(false)
                              },
                            }, `批量添加 (${checkedLocalList.length})`),
                          ),
                        ) : null,
                        h('div', { className: 'sa-combo-list' },
                          localLoading ? h('div', { className: 'sa-combo-empty' }, '正在扫描本地目录…') : null,
                          localResults.length > 0 ? h('div', { className: 'sa-combo-head' }, h('span', null, `本地候选（${localResults.length}）`)) : null,
                          ...localResults.map((item: any) => {
                            const addable = addableLocal(item)
                            const checked = addable && Boolean(checkedLocalMap[item.localPath])
                            const alreadyAdded = Boolean(item.repo) && existingRepoSet.has(String(item.repo).toLowerCase())
                            return h('div', {
                              key: item.localPath,
                              className: `sa-combo-item ${checked ? 'checked' : ''}`,
                              onClick: () => { if (addable) toggleLocalItem(item) },
                            },
                              addable ? h('input', {
                                type: 'checkbox',
                                className: 'sa-combo-item-check',
                                checked,
                                onClick: (e: any) => e.stopPropagation(),
                                onChange: () => toggleLocalItem(item),
                              }) : null,
                              h('div', { className: 'sa-combo-item-main' },
                                h('div', { className: 'sa-combo-item-top' },
                                  h('span', { className: 'sa-mono', style: { fontWeight: 600 } }, item.name),
                                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
                                    alreadyAdded ? h('span', { className: 'sa-tag' }, '已添加') : null,
                                    item.isGit
                                      ? h('span', { className: 'sa-tag accent' }, item.branch ? `git · ${item.branch}` : 'git')
                                      : h('span', { className: 'sa-tag' }, '目录'),
                                  ),
                                ),
                                h('div', { className: 'sa-combo-meta sa-mono' }, item.localPath),
                                item.repo ? h('div', { className: 'sa-combo-meta' }, `origin: ${item.repo}${item.host ? ` (${item.host})` : ''}`) : null,
                              ),
                              h('div', { className: 'sa-combo-item-actions', onClick: (e: any) => e.stopPropagation() },
                                !item.isGit ? h('button', {
                                  type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                                  onClick: () => {
                                    const nextPath = `${item.localPath.replace(/\/+$/, '')}/`
                                    setNewRepoLocal(nextPath)
                                    scheduleLocalSearch(nextPath, true)
                                  },
                                }, '进入目录') : null,
                                h('button', {
                                  type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                                  onClick: () => {
                                    setNewRepoLocal(item.localPath)
                                    if (addable && !newRepoPath.trim() && item.repo) {
                                      setNewRepoPath(item.repo)
                                      setSelectedCloneUrl('')
                                      setSelectedRemoteUncloned(false)
                                    }
                                    setLocalOpen(false)
                                  },
                                }, '填入'),
                              ),
                            )
                          }),
                          !localLoading && localResults.length === 0
                            ? h('div', { className: 'sa-combo-empty' }, '未找到匹配目录，可继续输入完整路径。')
                            : null,
                        ),
                      )
                    })() : null,
                  ),

                  h('input', { className: 'sa-input', style: { width: 130 }, placeholder: 'label 覆盖(可选)', value: newRepoLabels, onChange: (e: any) => setNewRepoLabels(e.target.value) }),
                  selectedRemoteUncloned && newRepoPath.trim() ? h('button', {
                    type: 'button', className: 'sa-btn sa-btn-sm', disabled: cloningRepo || busy,
                    onClick: async () => {
                      setCloningRepo(true)
                      try {
                        const res = await runRpc('gitlab/repo/clone', {
                          repo: newRepoPath.trim(),
                          targetDir: newRepoLocal.trim() || undefined,
                          cloneUrl: selectedCloneUrl || undefined,
                        })
                        const r = res?.result
                        if (r?.ok) {
                          setNewRepoLocal(r.localPath)
                          setSelectedRemoteUncloned(false)
                          setSelectedCloneUrl('')
                          showToast(r.skipped ? `本地已存在仓库：${r.localPath}` : `已克隆到本地：${r.localPath}`)
                        } else if (r?.error) {
                          showToast(`克隆失败：${r.error}`)
                        }
                      } finally {
                        setCloningRepo(false)
                      }
                    },
                  }, cloningRepo ? '克隆中…' : '克隆到本地') : null,
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                    onClick: async () => {
                      if (!newRepoPath.trim()) return
                      const localHost = localResults.find((it: any) => it.localPath === newRepoLocal.trim())?.host
                      await runRpc('gitlab/repo/upsert', {
                        repo: newRepoPath.trim(),
                        localPath: newRepoLocal.trim(),
                        labelOverride: newRepoLabels.trim(),
                        ...(localHost ? { host: localHost } : {}),
                      }, '已添加 GitLab 仓库')
                      setNewRepoPath(''); setNewRepoLocal(''); setNewRepoLabels(''); setSelectedCloneUrl(''); setSelectedRemoteUncloned(false)
                      setRemoteOpen(false); setLocalOpen(false)
                    },
                  }, '添加'),
                ),

                discoveredBatch.length > 0 ? h('div', { className: 'sa-sublist', style: { marginLeft: 0, paddingLeft: 10 } },
                  h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
                    h('span', { className: 'sa-section-sub' }, `扫描到 ${discoveredBatch.length} 个未添加仓库：`),
                    h('div', { className: 'sa-row-actions' },
                      h('button', {
                        type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', disabled: busy,
                        onClick: async () => {
                          for (const item of discoveredBatch) {
                            await runRpc('gitlab/repo/upsert', {
                              repo: item.repo,
                              localPath: item.localPath,
                              branch: item.branch,
                              ...(item.host ? { host: item.host } : {}),
                            })
                          }
                          showToast(`已批量添加 ${discoveredBatch.length} 个仓库`)
                          setDiscoveredBatch([])
                        },
                      }, '全部添加'),
                      h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: () => setDiscoveredBatch([]) }, '收起'),
                    ),
                  ),
                  ...discoveredBatch.slice(0, 20).map((item: any) => h('div', { key: `${item.host}/${item.repo}`, className: 'sa-row', style: { padding: '7px 10px' } },
                    h('div', { className: 'sa-row-body' },
                      h('div', { className: 'sa-row-title-line' },
                        h('span', { className: 'sa-row-title sa-mono' }, item.repo),
                        h('span', { className: 'sa-tag mono' }, item.branch || 'main'),
                      ),
                      h('div', { className: 'sa-row-meta sa-mono' }, `${item.localPath}${item.host ? ` · ${item.host}` : ''}`),
                    ),
                    h('button', {
                      type: 'button', className: 'sa-btn sa-btn-sm', disabled: busy,
                      onClick: async () => {
                        await runRpc('gitlab/repo/upsert', {
                          repo: item.repo,
                          localPath: item.localPath,
                          branch: item.branch,
                          ...(item.host ? { host: item.host } : {}),
                        }, `已添加 ${item.repo}`)
                        setDiscoveredBatch((prev: any[]) => prev.filter(x => x.repo !== item.repo))
                      },
                    }, '+ 添加'),
                  )),
                ) : null,

                gitlabRepos.length > 0 ? h('table', { className: 'sa-table', style: { marginTop: 6 } },
                  h('thead', null, h('tr', null,
                    h('th', null, '状态'),
                    h('th', null, '仓库 (group/repo)'),
                    h('th', null, '本地目录'),
                    h('th', null, 'Label'),
                    h('th', null, '操作'),
                  )),
                  h('tbody', null, ...gitlabRepos.map((r: any) => h('tr', { key: r.repo },
                    h('td', null,
                      h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
                        h('span', { className: `sa-dot inline ${!r.enabled ? '' : (r.status === 'healthy' ? 'ok' : 'warn')}` }),
                        h('span', { style: { fontSize: 11.5 } }, !r.enabled ? '暂停' : (r.status === 'healthy' ? '正常' : '异常')),
                      ),
                    ),
                    h('td', { className: 'sa-mono' }, r.repo),
                    h('td', { className: 'sa-mono', style: { fontSize: 11.5, color: 'var(--sa-fg-2)', wordBreak: 'break-all' } }, r.localPath || '—'),
                    h('td', null, h('span', { className: 'sa-tag mono' }, r.labelOverride || settings.gitlabIssueLabels || 'superagent')),
                    h('td', null, h('div', { className: 'sa-row-actions' },
                      h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc('gitlab/repo/toggle', { repo: r.repo }) }, r.enabled ? '暂停' : '恢复'),
                      h('button', { type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm', onClick: () => void runRpc('gitlab/repo/remove', { repo: r.repo }, `已移除 ${r.repo}`) }, '移除'),
                    )),
                  ))),
                ) : h('div', { className: 'sa-quiet', style: { paddingLeft: 0 } }, '尚未添加监控仓库。可使用上方搜索栏或点击“扫描本地 Git 仓库”一键发现。'),
              )
          )
        }

        const renderSource = () => {
          const d = draftSettings ?? settings
          const setField = (k: string, v: unknown) => setDraftSettings((prev: any) => ({ ...(prev ?? settings), [k]: v }))
          const provider = sourceProvider === 'gitlab' ? 'gitlab' : 'github'
          const isGitHub = provider === 'github'
          const githubVisibleRepos = githubRepos.filter((r: any) => r.provider !== 'gitlab')
          const gitlabVisibleRepos = gitlabRepos.filter((r: any) => r.provider !== 'github')
          const repos = isGitHub ? githubVisibleRepos : gitlabVisibleRepos
          const filtered = isGitHub ? githubFiltered : gitlabFiltered
          const enabledRepos = repos.filter((r: any) => r.enabled).length
          const enabled = isGitHub ? Boolean(d.githubEnabled) : Boolean(d.gitlabEnabled)
          const tokenConfigured = isGitHub ? Boolean(snap?.githubTokenConfigured) : Boolean(snap?.gitlabTokenConfigured)
          const tokenMask = isGitHub ? (snap?.githubTokenMask || '') : (snap?.gitlabTokenMask || '')
          const conn = isGitHub ? snap?.githubConnection : snap?.gitlabConnection
          const testMsg = isGitHub ? ghTestMsg : glTestMsg
          const draftToken = isGitHub ? ghTokenDraft : glTokenDraft
          const setDraftToken = isGitHub ? setGhTokenDraft : setGlTokenDraft
          const ep = isGitHub ? 'github' : 'gitlab'
          const epCfg = isGitHub ? SOURCE_ENDPOINTS.github : SOURCE_ENDPOINTS.gitlab
          const hostKey = isGitHub ? 'githubHost' : 'gitlabHost'
          const hostVal = isGitHub ? (d.githubHost || '') : (d.gitlabHost || '')
          const hostPlaceholder = isGitHub ? 'https://github.com（企业版填 https://ghe.example.com）' : 'https://gitlab.com 或 https://gitlab.corp.internal'
          const labelsKey = isGitHub ? 'githubIssueLabels' : 'gitlabIssueLabels'
          const labelsVal = isGitHub ? (d.githubIssueLabels || 'superagent') : (d.gitlabIssueLabels || 'superagent')
          const pollKey = isGitHub ? 'githubPollIntervalSec' : 'gitlabPollIntervalSec'
          const pollVal = isGitHub ? (d.githubPollIntervalSec ?? 30) : (d.gitlabPollIntervalSec ?? 30)
          const pollConcurrencyKey = isGitHub ? 'githubPollConcurrency' : 'gitlabPollConcurrency'
          const pollConcurrencyVal = isGitHub ? (d.githubPollConcurrency ?? 5) : (d.gitlabPollConcurrency ?? 5)
          const scopeKey = isGitHub ? 'githubScope' : 'gitlabGroupScope'
          const scopeVal = isGitHub ? (d.githubScope || '') : (d.gitlabGroupScope || '')
          const insecureKey = isGitHub ? 'githubAllowInsecureTls' : 'gitlabAllowInsecureTls'
          const insecureVal = isGitHub ? Boolean(d.githubAllowInsecureTls) : Boolean(d.gitlabAllowInsecureTls)
          const notifyKey = isGitHub ? 'notifyGitHubComment' : 'notifyGitlabComment'
          const warnRepos = repos.filter((r: any) => r.enabled && r.status !== 'healthy')
          const connStatus: { label: string; tone: string } = (() => {
            if (!enabled) return { label: '未启用', tone: '' }
            if (conn) {
              if (conn.ok === false) return { label: `连接失败：${conn.error || 'unknown'}`, tone: 'err' }
              return { label: '连接正常', tone: 'ok' }
            }
            if (warnRepos.length > 0) return { label: `异常：${warnRepos[0].statusNote || warnRepos[0].repo}`, tone: 'warn' }
            if (repos.length > 0 && repos.every((r: any) => r.status === 'healthy')) return { label: '连接正常', tone: 'ok' }
            return { label: '未测试', tone: '' }
          })()
          return h('div', { className: 'sa-section sa-src-page', 'data-testid': 'source-page', style: { gap: 10 } },
            h('div', { className: 'sa-section-head', style: { gap: 8 } },
              h('h2', { className: 'sa-section-title' }, '来源配置与监控'),
              h('div', { className: 'sa-src-head-tags' },
                h('span', { className: `sa-tag ${settings.githubEnabled ? 'accent' : ''}` }, `GitHub ${settings.githubEnabled ? `${githubVisibleRepos.filter((r: any) => r.enabled).length}/${githubVisibleRepos.length} 监控中` : '未启用'}`),
                h('span', { className: `sa-tag ${settings.gitlabEnabled ? 'accent' : ''}` }, `GitLab ${settings.gitlabEnabled ? `${gitlabVisibleRepos.filter((r: any) => r.enabled).length}/${gitlabVisibleRepos.length} 监控中` : '未启用'}`),
              ),
              h('div', { className: 'sa-row-actions', style: { marginLeft: 'auto' } },
                h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc(epCfg.poll, {}, `已完成全部 ${isGitHub ? 'GitHub' : 'GitLab'} 仓库轮询`) }, '全部轮询'),
                h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: openNewDemand }, '去输入'),
              ),
            ),
            h('div', { className: 'sa-seg sa-src-tabs', 'data-testid': 'source-provider-tabs', role: 'tablist' },
              ...(['github', 'gitlab'] as const).map(p => h('button', {
                key: p, type: 'button', role: 'tab', 'aria-selected': provider === p,
                'data-testid': `source-tab-${p}`, 'data-provider': p,
                className: `sa-seg-opt ${provider === p ? 'active' : ''}`,
                onClick: () => {
                  setSourceAdvancedOpen(false)
                  setSourceRepoManagerOpen(false)
                  setFilteredOpen(false)
                  setSourceProvider(p)
                  try { (globalThis as any).localStorage?.setItem?.('dsh-superagent-source-provider', p) } catch { /* ignore */ }
                },
              }, p === 'github' ? `GitHub（${githubVisibleRepos.length}）` : `GitLab（${gitlabVisibleRepos.length}）`)),
            ),
            h('div', { className: 'sa-src-card', 'data-testid': `source-panel-${provider}`, 'data-provider': provider },
              h('div', { className: 'sa-src-status-row' },
                h('span', { className: `sa-dot ${enabled ? (connStatus.tone === 'ok' || connStatus.tone === '' ? 'ok' : 'warn') : ''}` }),
                h('strong', { className: 'sa-src-provider-title' }, isGitHub ? 'GitHub' : 'GitLab'),
                h('span', { className: `sa-tag ${connStatus.tone}`, 'data-testid': 'source-conn-status' }, connStatus.label),
                h('span', { className: 'sa-section-sub', style: { fontSize: 11.5 } }, isGitHub ? 'GitHub.com 或 GitHub Enterprise Server' : 'GitLab.com 或自建 GitLab'),
                h('div', { className: 'sa-row-actions', style: { marginLeft: 'auto' } },
                  h('span', { style: { fontSize: 11.5, color: 'var(--sa-muted)' } }, '启用监控'),
                  h('button', {
                    type: 'button', role: 'switch', 'aria-checked': enabled,
                    'data-testid': 'source-enabled-toggle',
                    className: `sa-switch ${enabled ? 'on' : ''}`,
                    onClick: () => void patchSettingImmediate({ [`${ep}Enabled`]: !enabled }),
                  }),
                  h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', 'data-testid': 'source-save-config', onClick: () => void saveDraftSettings() }, '保存配置'),
                ),
              ),
              h('div', { className: 'sa-src-field-row' },
                h('label', { className: 'sa-src-label' }, isGitHub ? '实例地址' : '公司 GitLab 地址（Host）'),
                h('input', {
                  className: 'sa-input', 'data-testid': 'source-host-input',
                  placeholder: hostPlaceholder, value: hostVal,
                  onChange: (e: any) => setField(hostKey, e.target.value),
                }),
              ),
              h('div', { className: 'sa-src-field-row' },
                h('label', { className: 'sa-src-label' }, '访问令牌 Token'),
                h('div', { className: 'sa-src-token-wrap' },
                  !isGitHub ? h('div', { className: 'sa-seg', style: { marginRight: 6 } },
                    h('button', { type: 'button', className: `sa-seg-opt ${d.gitlabAuthMode !== 'glab' ? 'active' : ''}`, onClick: () => setField('gitlabAuthMode', 'token') }, 'Personal Access Token'),
                    h('button', { type: 'button', className: `sa-seg-opt ${d.gitlabAuthMode === 'glab' ? 'active' : ''}`, onClick: () => setField('gitlabAuthMode', 'glab') }, '复用本机 glab'),
                  ) : null,
                  h('input', {
                    type: 'password', className: 'sa-input', 'data-testid': 'source-token-input',
                    style: { width: 210 }, placeholder: isGitHub ? 'ghp_… / github_pat_…' : 'glpat-...',
                    value: draftToken, autoComplete: 'off',
                    onChange: (e: any) => setDraftToken(e.target.value),
                  }),
                  h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', onClick: async () => { await runRpc(epCfg.tokenSet, { token: draftToken }, 'Token 已安全保存'); setDraftToken('') } }, '保存 Token'),
                  tokenConfigured ? h('button', { type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm', onClick: () => void runRpc(epCfg.tokenSet, { token: '' }, '已清除 Token') }, '清除') : null,
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-sm', 'data-testid': 'source-test-connection',
                    onClick: async () => {
                      if (draftToken.trim()) { await runRpc(epCfg.tokenSet, { token: draftToken.trim() }); setDraftToken('') }
                      if (settingsDirty) await saveDraftSettings()
                      const res = await runRpc(epCfg.test, {})
                      const r = res?.result
                      const msg = r?.ok ? `连接成功：@${r.username ?? r.name ?? 'ok'} (${r.host})` : `连接失败：${r?.error ?? 'unknown'}`
                      if (isGitHub) setGhTestMsg(msg)
                      else setGlTestMsg(msg)
                    },
                  }, '测试连接'),
                ),
              ),
              h('div', { className: 'sa-src-field-row sa-src-token-hint' },
                h('span', null, ''),
                h('span', { className: 'sa-field-hint' }, tokenConfigured ? `已保存：${tokenMask}（界面不回显明文）` : '未配置 Token（已使用 0600 权限本地隔离存储）'),
              ),
              testMsg ? h('div', { className: 'sa-src-field-row', 'data-testid': 'source-test-result' },
                h('span', null, ''),
                h('span', { className: `sa-tag ${testMsg.startsWith('连接成功') ? 'ok' : 'warn'}` }, testMsg),
              ) : null,
              h('div', { className: 'sa-src-grid2' },
                h('div', { className: 'sa-src-mini-field' },
                  h('label', { className: 'sa-src-label' }, isGitHub ? '仓库 / 组织范围' : '群组范围'),
                  h('input', { className: 'sa-input', 'data-testid': 'source-scope-input', placeholder: isGitHub ? '可选 org/owner，如 fan56' : '可选 group，如 team-a', value: scopeVal, onChange: (e: any) => setField(scopeKey, e.target.value) }),
                ),
                h('div', { className: 'sa-src-mini-field' },
                  h('label', { className: 'sa-src-label' }, '处理标识 Label'),
                  h('input', { className: 'sa-input', value: labelsVal, onChange: (e: any) => setField(labelsKey, e.target.value) }),
                ),
                h('div', { className: 'sa-src-mini-field' },
                  h('label', { className: 'sa-src-label' }, '轮询间隔（秒）'),
                  h('input', { type: 'number', min: 10, max: 600, className: 'sa-input sa-inline-num', 'data-testid': 'source-poll-interval', value: pollVal, onChange: (e: any) => setField(pollKey, Number(e.target.value)) }),
                ),
                h('div', { className: 'sa-src-mini-field' },
                  h('label', { className: 'sa-src-label' }, '轮询并发数（1–50）'),
                  h('input', { type: 'number', min: 1, max: 50, className: 'sa-input sa-inline-num', 'data-testid': 'source-poll-concurrency', value: pollConcurrencyVal, onChange: (e: any) => setField(pollConcurrencyKey, Number(e.target.value)) }),
                ),
                isGitHub ? h('div', { className: 'sa-src-mini-field' },
                  h('label', { className: 'sa-src-label' }, 'PR 标识 Label'),
                  h('input', {
                    className: 'sa-input', 'data-testid': 'source-pr-label-input',
                    placeholder: 'superagent',
                    value: d.githubPrLabel ?? 'superagent',
                    onChange: (e: any) => setField('githubPrLabel', e.target.value),
                  }),
                ) : null,
              ),
              h('div', { className: 'sa-src-fold' },
                h('button', {
                  type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm sa-src-fold-btn',
                  'data-testid': 'source-advanced-toggle',
                  onClick: () => setSourceAdvancedOpen((v: boolean) => !v),
                }, `高级选项与拉取规则 ${sourceAdvancedOpen ? '▾' : '▸'}`),
                sourceAdvancedOpen ? h('div', { className: 'sa-src-advanced', 'data-testid': 'source-advanced' },
                  h('div', { className: 'sa-src-switches' },
                    ...[
                      { key: `${ep}WatchIssueCreate`, label: '轮询新建 Issue' },
                      ...(isGitHub ? [{ key: 'githubWatchPrCreate', label: '轮询新建 PR' }] : []),
                      { key: `${ep}WatchIssueComment`, label: '轮询评论' },
                      { key: `${ep}RequireLabelOrMention`, label: '非本人需命中 Label 或 @提及（本人账号始终直通；开启后无 label/@ 的非本人新 Issue/PR 将被过滤）' },
                      { key: insecureKey, label: '允许内网自签名 HTTPS 证书' },
                      { key: notifyKey, label: isGitHub ? '完成后回写 GitHub 评论' : '完成后回写 GitLab 评论' },
                    ].map(it => h('label', { key: it.key, className: 'sa-src-switch-item' },
                      h('button', {
                        type: 'button', role: 'switch', 'aria-checked': Boolean((d as any)[it.key]),
                        'data-testid': `source-toggle-${it.key}`,
                        className: `sa-switch ${(d as any)[it.key] ? 'on' : ''}`,
                        onClick: () => setField(it.key, !(d as any)[it.key]),
                      }),
                      h('span', null, it.label),
                    )),
                  ),
                  h('div', { className: 'sa-src-field-row', style: { marginTop: 8 } },
                    h('label', { className: 'sa-src-label' }, '受信任来源 Label'),
                    h('div', { style: { flex: 1, display: 'flex', flexDirection: 'column', gap: 4 } },
                      h('input', {
                        className: 'sa-input', 'data-testid': 'source-trusted-labels',
                        placeholder: 'muse',
                        value: String((d as any)[isGitHub ? 'githubTrustedLabels' : 'gitlabTrustedLabels'] ?? 'muse'),
                        onChange: (e: any) => setField(isGitHub ? 'githubTrustedLabels' : 'gitlabTrustedLabels', e.target.value),
                      }),
                      h('span', { className: 'sa-field-hint' }, '用于白名单代提账号（如 muse）的信任条件二，逗号分隔；与上方“处理标识 Label”（superagent，仅用于标记 SuperAgent 已接管/处理中）互相独立，不会打到 SuperAgent 自建的台账 Issue 上。'),
                    ),
                  ),
                  h('div', { className: 'sa-src-field-row', style: { marginTop: 8 } },
                    h('label', { className: 'sa-src-label' }, '受信任账号白名单'),
                    h('div', { style: { flex: 1, display: 'flex', flexDirection: 'column', gap: 4 } },
                      h('input', {
                        className: 'sa-input', 'data-testid': 'source-allowed-accounts',
                        placeholder: 'muse,（本人账号自动内置）',
                        value: Array.isArray((d as any)[isGitHub ? 'githubAllowedAccounts' : 'gitlabAllowedAccounts'])
                          ? (d as any)[isGitHub ? 'githubAllowedAccounts' : 'gitlabAllowedAccounts'].join(', ')
                          : String((d as any)[isGitHub ? 'githubAllowedAccounts' : 'gitlabAllowedAccounts'] ?? ''),
                        onChange: (e: any) => setField(isGitHub ? 'githubAllowedAccounts' : 'gitlabAllowedAccounts', e.target.value.split(/[,，\s]+/).map((x: string) => x.trim()).filter(Boolean)),
                      }),
                      h('span', { className: 'sa-field-hint' }, '本人账号（login）提的 Issue/PR 始终直通并可写，无需任何 label；白名单账号（默认 muse）需同时命中上方“受信任来源 Label”或已在订阅线程内，才视为受信任指令；其他人默认只读分析。'),
                    ),
                  ),
                  h('div', { className: 'sa-field-hint' }, '受信任来源的 Issue/PR 会建立 Ticket、自动打上处理标识 Label（默认 superagent）并同步状态卡与提问到关联的 Issue 与 PR；陌生人内容只读且不公开发言、不改 label。不再写任何关联型 label（track:* / issue:#* 已废除）。Token 与连接测试使用 GitHub REST API（api.github.com 或 GHES /api/v3），无需 gh CLI。'),
                  !isGitHub ? renderGitLabGlabBlock(d) : null,
                ) : null,
              ),
              h('div', { className: 'sa-src-repo-head' },
                h('strong', { style: { fontSize: 12.5 } }, `仓库子监控（${enabledRepos}/${repos.length}）`),
                h('div', { className: 'sa-row-actions', style: { marginLeft: 'auto' } },
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-sm', 'data-testid': 'source-repo-manager-toggle',
                    onClick: () => setSourceRepoManagerOpen((v: boolean) => !v),
                  }, sourceRepoManagerOpen ? '收起管理' : '添加 / 管理仓库'),
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-sm',
                    onClick: async () => {
                      const res = await runRpc(epCfg.repoDiscover, {})
                      const list = res?.discovered ?? []
                      const existingRepoKeys = new Set(repos.map((r: any) => String(r.repo ?? '').toLowerCase()))
                      let imported = 0
                      for (const item of list) {
                        if (existingRepoKeys.has(String(item.repo ?? '').toLowerCase())) continue
                        await runRpc(epCfg.repoUpsert, {
                          repo: item.repo,
                          localPath: item.localPath,
                          branch: item.branch,
                          ...(item.host ? { host: item.host } : {}),
                        })
                        imported++
                      }
                      showToast(imported > 0 ? `已自动导入 ${imported} 个 ${isGitHub ? 'GitHub' : 'GitLab'} 仓库` : `未在本地 Workspace 发现 ${isGitHub ? 'GitHub' : 'GitLab'} remote`)
                    },
                  }, '扫描本地 git remote'),
                ),
              ),
              sourceRepoManagerOpen ? h('div', { className: 'sa-src-manager', 'data-testid': 'source-repo-manager' },
                isGitHub ? h('div', { className: 'sa-src-manager-remote' },
                  h('div', { className: 'sa-src-mini-field', style: { flex: '1 1 240px' } },
                    h('label', { className: 'sa-src-label' }, '搜索远端 GitHub 仓库'),
                    h('input', {
                      className: 'sa-input',
                      placeholder: '输入关键词搜索（可选），如 dsh',
                      value: ghSearchQuery,
                      onChange: (e: any) => setGhSearchQuery(e.target.value),
                    }),
                  ),
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-sm',
                    disabled: ghSearchLoading,
                    onClick: async () => {
                      setGhSearchLoading(true)
                      try {
                        const res = await runRpc('github/repos/search', { query: ghSearchQuery.trim() })
                        setGhSearchResults(Array.isArray(res?.projects) ? res.projects : [])
                        setGhSearchError(String(res?.error ?? ''))
                      } finally {
                        setGhSearchLoading(false)
                      }
                    },
                  }, ghSearchLoading ? '搜索中…' : '搜索远端'),
                ) : null,
                isGitHub && ghSearchError ? h('div', { className: 'sa-field-hint', style: { color: 'var(--sa-warn-fg)' } }, ghSearchError) : null,
                isGitHub && ghSearchResults.length > 0 ? h('div', { className: 'sa-src-search-list', 'data-testid': 'source-repo-search-results' },
                  ...ghSearchResults.slice(0, 12).map((p: any) => h('button', {
                    key: p.repo, type: 'button', className: 'sa-btn sa-btn-sm',
                    onClick: async () => {
                      await runRpc('github/repo/upsert', { repo: p.repo, localPath: p.matchedLocalPath || '', branch: p.defaultBranch || 'main' }, `已添加 ${p.repo}`)
                    },
                  }, `+ ${p.repo}`)),
                ) : null,
                h('div', { className: 'sa-src-add-row' },
                  h('input', {
                    className: 'sa-input', 'data-testid': 'source-manual-repo-input',
                    placeholder: isGitHub ? 'owner/repo' : 'group/repo',
                    value: ghRepoPath,
                    onChange: (e: any) => setGhRepoPath(e.target.value),
                  }),
                  h('input', {
                    className: 'sa-input sa-mono',
                    placeholder: '本地目录（可选）',
                    value: ghRepoLocal,
                    onChange: (e: any) => setGhRepoLocal(e.target.value),
                  }),
                  h('input', {
                    className: 'sa-input',
                    style: { width: 110 },
                    placeholder: 'label 覆盖',
                    value: ghRepoLabel,
                    onChange: (e: any) => setGhRepoLabel(e.target.value),
                  }),
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                    onClick: async () => {
                      if (!ghRepoPath.trim()) return
                      await runRpc(epCfg.repoUpsert, { repo: ghRepoPath.trim(), localPath: ghRepoLocal.trim(), labelOverride: ghRepoLabel.trim() }, `已添加 ${ghRepoPath.trim()}`)
                      setGhRepoPath(''); setGhRepoLocal(''); setGhRepoLabel('')
                    },
                  }, '添加'),
                ),
                !isGitHub ? renderGitLabRepoManager(d, setField) : null,
              ) : null,
              repos.length > 0 ? h('div', { className: 'sa-src-repo-list', 'data-testid': 'source-repo-list' },
                ...repos.map((r: any) => h('div', {
                  key: r.repo, className: 'sa-src-repo-row', 'data-testid': 'source-repo-row',
                  'data-repo': r.repo, 'data-provider': provider,
                },
                  h('span', { className: `sa-dot ${!r.enabled ? '' : (r.status === 'healthy' ? 'ok' : 'warn')}` }),
                  h('span', { className: 'sa-mono sa-src-repo-name', title: r.repo }, r.repo),
                  h('span', { className: `sa-tag ${!r.enabled ? '' : (r.status === 'healthy' ? 'ok' : 'warn')}` }, !r.enabled ? '已暂停' : (r.status === 'healthy' ? '监控中' : (r.statusNote || '异常'))),
                  h('span', { className: 'sa-tag mono' }, r.labelOverride ? `label: ${r.labelOverride}` : `继承 ${isGitHub ? (d.githubIssueLabels || 'superagent') : (d.gitlabIssueLabels || 'superagent')}`),
                  h('span', { className: 'sa-src-repo-path sa-mono', title: r.localPath || '' }, r.localPath || '未映射本地目录'),
                  h('span', { className: 'sa-src-repo-meta' }, `24h 到达 ${r.arrived24h} / 过滤 ${r.filtered24h}`),
                  h('div', { className: 'sa-row-actions' },
                    h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', disabled: !r.enabled, onClick: () => void runRpc(epCfg.poll, { repo: r.repo }, `已轮询 ${r.repo}`) }, '轮询'),
                    h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc(epCfg.repoToggle, { repo: r.repo }) }, r.enabled ? '暂停' : '恢复'),
                    h('button', { type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm', onClick: () => void runRpc(epCfg.repoRemove, { repo: r.repo }, `已移除 ${r.repo}`) }, '移除'),
                  ),
                )),
              ) : h('div', { className: 'sa-quiet', style: { padding: '4px 0' } }, isGitHub ? '尚未添加 GitHub 监控仓库。' : '尚未添加 GitLab 监控仓库。'),
              h('div', { className: 'sa-src-fold' },
                h('button', {
                  type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm sa-src-fold-btn',
                  'data-testid': 'source-filtered-toggle',
                  onClick: () => setFilteredOpen((v: boolean) => !v),
                }, `已过滤的触发（${filtered.length}） ${filteredOpen ? '▾' : '▸'}`),
                filteredOpen ? h('div', { className: 'sa-src-filtered', 'data-testid': 'source-filtered-list' },
                  filtered.length === 0 ? h('div', { className: 'sa-quiet' }, '暂无已过滤记录。')
                    : filtered.slice(0, 30).map((f: any) => h('div', { key: f.id, className: 'sa-src-filtered-row' },
                      h('span', { className: 'sa-row-title' }, f.title),
                      h('span', { className: 'sa-tag' }, f.reason),
                      h('span', { className: 'sa-row-meta' }, `${f.repo} · ${fmtTime(f.createdAt)}`),
                      /remote_queue_full/.test(String(f.reason)) ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => { void runRpc('remote-queue/release-filtered', { entryId: f.id }, '已放行该远端请求') } }, '放行') : null,
                    )),
                  filtered.some((f: any) => /remote_queue_full/.test(String(f.reason))) ? h('div', { className: 'sa-src-filtered-row' },
                    h('span', { className: 'sa-row-meta' }, `远端队列：运行 ${remoteQueue.running?.length ?? 0} · 排队 ${remoteQueue.queue?.length ?? 0} · 近 1 小时启动 ${remoteQueue.starts?.length ?? 0}`),
                    h('button', { type: 'button', className: 'sa-btn sa-btn-sm', 'data-testid': 'clear-queue-full', onClick: () => { void runRpc('remote-queue/clear-filtered', {}, '已清理队列满拦截记录') } }, '清理全部拦截'),
                  ) : null,
                ) : null,
              ),
            ),
          )
        }

        // Persist a user merge authorization from the panel, then run the controlled merge.
        // `quote` carries the real reason text; `text` is kept for older hosts.
        const authorizeTicketMerge = async (t: any, scope: 'merge' | 'merge_and_release') => {
          const quote = scope === 'merge_and_release' ? '授权合并并发布（面板）' : '授权合并（面板）'
          const res = await runRpc('ticket/merge-authorize', { ticketId: t.id, scope, quote, text: quote }, `已授权 ${t.id} ${scope === 'merge_and_release' ? '合并并发布' : '合并'}`)
          // The RPC already returns a post-merge snapshot; refresh again when authorization
          // immediately merged/released or was blocked, so the panel reflects the new state.
          if (res && ((res.merged?.length ?? 0) > 0 || (res.released?.length ?? 0) > 0 || (res.blocked?.length ?? 0) > 0)) {
            await refresh()
          }
        }

        const ticketSessionIdOf = (t: any): string => {
          if (t?.lastError?.sessionId) return t.lastError.sessionId
          if (t?.activeSessionId) return t.activeSessionId
          const asgs = Array.isArray(t?.assignments) ? t.assignments : []
          for (let i = asgs.length - 1; i >= 0; i--) {
            if (asgs[i]?.sessionId) return asgs[i].sessionId
          }
          return ''
        }

        const renderTicketPanel = () => h('div', { className: 'sa-section', 'data-testid': 'ticket-panel', style: { gap: 8 } },
          h('div', { className: 'sa-section-title', style: { fontSize: 13 } }, `Tickets（${tickets.length}）`),
          tickets.length === 0 ? h('div', { className: 'sa-quiet' }, '暂无 Ticket。提交需求或远端触发后，会在这里显示 Ticket 阶段、只读/可写与排队原因。')
            : tickets.slice(0, 40).map((t: any) => {
              const stage = ticketStageOf(t)
              const tSid = ticketSessionIdOf(t)
              const hasErr = Boolean(t.lastError) || stage === 'blocked-failed'
              return h('div', {
                key: t.id, className: `sa-task-card ${hasErr ? 'tone-error' : (selectedTicketId === t.id ? 'tone-review' : '')}`,
                'data-testid': `ticket-row-${t.id}`, 'data-ticket-id': t.id,
                'data-selected': selectedTicketId === t.id ? 'true' : 'false',
                onClick: () => { setSelectedTicketId(t.id); setTab('overview') },
              },
                h('div', { className: 'sa-row-title-line' },
                  h('button', { type: 'button', className: 'sa-btn sa-btn-sm', 'data-testid': `ticket-open-${t.id}`, onClick: (e: any) => { e.stopPropagation(); setSelectedTicketId(t.id); setTab('overview') } }, selectedTicketId === t.id ? '已打开' : '打开详情'),
                  h('span', { className: 'sa-tag mono purple' }, t.id),
                  h('span', { className: `sa-tag ${ticketStageTone(stage)}`, 'data-ticket-stage': stage }, ticketStageLabel(stage)),
                  t.status === 'ended' ? h('span', { className: 'sa-tag', title: t.ended?.reason ?? '' }, `已结束${t.ended?.outcome ? ` · ${t.ended.outcome}` : ''}`) : null,
                  h('span', { className: 'sa-tag' }, t.writeAccess ? '可写' : '只读'),
                  (t.legacyTrackIds ?? []).filter((x: string) => x !== t.id).map((x: string) => h('span', { key: x, className: 'sa-tag mono' }, `旧 ${x}`)),
                  h('span', { className: 'sa-row-title' }, t.title),
                ),
                h('div', { className: 'sa-row-desc' },
                  `${ticketKindOf(t)} · repos: ${(t.repos ?? []).join(', ') || '—'}`
                  + (t.origin?.thread ? ` · 来源 ${t.origin.thread.provider}#${t.origin.thread.number}` : ' · 聊天来源')
                  + (t.queueReason ? ` · 排队原因：${ticketQueueReasonText(t.queueReason)}` : '')
                  + (!t.writeAccess ? ' · 只读原因：来源未同时满足受信任账号 + label（或为询问类 Ticket）' : ''),
                ),
                t.lastError ? h('div', { className: 'sa-error-box', style: { padding: '6px 10px' }, onClick: (e: any) => e.stopPropagation() },
                  h('div', { className: 'sa-error-head' },
                    h('span', null, t.lastError.source === 'router' ? 'Router 异常' : 'Worker 异常'),
                    t.lastError.code ? h('span', { className: 'sa-tag err mono' }, t.lastError.code) : null,
                    t.lastError.at ? h('span', { className: 'sa-row-key', style: { marginLeft: 'auto' } }, fmtTime(t.lastError.at)) : null,
                  ),
                  h('div', { className: 'sa-error-msg' }, t.lastError.message),
                ) : null,
                t.lastReport ? h('div', { className: 'sa-row-desc' }, `最近汇报 [${t.lastReport.state}] ${t.lastReport.summary}`) : null,
                t.mergeAuthorization ? h('div', { className: 'sa-row-desc' }, `合并授权：已授权（${t.mergeAuthorization.scope ?? 'merge'}）目标 ${ticketPrRefs(t.mergeAuthorization.targetPrs) || '无（未覆盖任何 PR）'}；已消费 ${ticketPrRefs(t.mergeAuthorization.consumedPrs) || '无'}`) : null,
                h('div', { className: 'sa-row-actions', style: { alignItems: 'flex-end', gap: 6 }, onClick: (e: any) => e.stopPropagation() },
                  h('textarea', {
                    className: 'sa-input', rows: 2, placeholder: '在 Ticket 内回复（直达 Worker，不经 Router）…',
                    style: { minWidth: 240, flex: 1 },
                    'data-testid': `ticket-reply-${t.id}`,
                    value: ticketReplies[t.id] ?? '',
                    onChange: (e: any) => setTicketReplies((cur: Record<string, string>) => ({ ...cur, [t.id]: e.target.value })),
                  }),
                  h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', 'data-testid': `ticket-reply-send-${t.id}`, disabled: !(ticketReplies[t.id] ?? '').trim(), onClick: async () => {
                    const text = (ticketReplies[t.id] ?? '').trim()
                    if (!text) return
                    const res = await runRpc('ticket/reply', { ticketId: t.id, text }, `已发送到 ${t.id}`)
                    if (res) setTicketReplies((cur: Record<string, string>) => ({ ...cur, [t.id]: '' }))
                  } }, '回复'),
                  tSid ? h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', 'data-testid': `ticket-open-session-${t.id}`, onClick: () => openNativeSession(tSid) }, '打开会话') : null,
                  t.status !== 'ended' && hasErr ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc('ticket/retry-fresh', { ticketId: t.id }, `已为 ${t.id} 新建会话重跑`) }, '重建重跑') : null,
                  h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => { void authorizeTicketMerge(t, 'merge') } }, '授权合并'),
                  h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => { void authorizeTicketMerge(t, 'merge_and_release') } }, '授权合并并发布'),
                  h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => { void runRpc('ticket/merge-request', { ticketId: t.id }, `已请求 ${t.id} 受控合并`) } }, '执行合并'),
                  stage === 'queued' || t.queueReason === 'remote_quota' || (remoteQueue.queue ?? []).includes(t.id)
                    ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => { void runRpc('remote-queue/promote', { ticketId: t.id }, `已提前出队 ${t.id}`) } }, '提前')
                    : null,
                ),
              )
            }),
        )

        const renderTicketDetail = () => {
          const t = tickets.find((x: any) => x.id === selectedTicketId)
          if (!t) return null
          const inputs = Array.isArray(t.inputs) ? t.inputs : []
          const assignments = Array.isArray(t.assignments) ? t.assignments : []
          const ownPrs = Array.isArray(t.ownPrs) ? t.ownPrs : []
          const stage = ticketStageOf(t)
          return h('div', { className: 'sa-section', 'data-testid': 'ticket-detail', 'data-ticket-id': t.id, style: { gap: 8 } },
            h('div', { className: 'sa-section-head' },
              h('h3', { className: 'sa-section-title', style: { fontSize: 13 } }, `Ticket 详情 · ${t.id}`),
              h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', 'data-testid': 'ticket-detail-close', onClick: () => setSelectedTicketId('') }, '关闭'),
            ),
            h('div', { className: 'sa-row-title-line' },
              h('span', { className: 'sa-tag mono purple' }, t.id),
              h('span', { className: `sa-tag ${ticketStageTone(stage)}`, 'data-ticket-stage': stage }, `阶段 ${ticketStageLabel(stage)}`),
              t.status === 'ended' ? h('span', { className: 'sa-tag', title: t.ended?.reason ?? '' }, `已结束${t.ended?.by ? ` · ${t.ended.by}` : ''}${t.ended?.outcome ? ` / ${t.ended.outcome}` : ''}`) : null,
              h('span', { className: 'sa-tag' }, t.writeAccess ? '可写' : '只读'),
              h('span', { className: 'sa-tag' }, ticketKindOf(t)),
              h('span', { className: 'sa-row-title' }, t.title),
            ),
            h('div', { className: 'sa-row-desc' }, `需求：${t.requirement ?? ''}`),
            (() => {
              const linkedSessIds = Array.from(new Set([
                ...(t.lastError?.sessionId ? [t.lastError.sessionId] : []),
                ...(t.activeSessionId ? [t.activeSessionId] : []),
                ...assignments.map((a: any) => a?.sessionId).filter(Boolean),
              ])) as string[]
              const primaryErr = t.lastError || (() => {
                const fs = sessions.find((s: any) => linkedSessIds.includes(s.id) && s.state === 'failed')
                return fs ? { source: 'worker', code: fs.errorCode, message: fs.error || 'Worker 执行异常', at: fs.errorAt || fs.updatedAt, sessionId: fs.id } : null
              })()
              return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                primaryErr ? h('div', { className: 'sa-error-box', 'data-testid': 'ticket-error-box' },
                  h('div', { className: 'sa-error-head' },
                    h('span', { className: 'sa-dot inline err' }),
                    h('span', null, primaryErr.source === 'router' ? 'Router 异常' : 'Worker 异常'),
                    primaryErr.code ? h('span', { className: 'sa-tag err mono' }, primaryErr.code) : null,
                    primaryErr.retryable === false ? h('span', { className: 'sa-tag warn' }, '需人工处理 · 不自动关闭') : null,
                    primaryErr.at ? h('span', { className: 'sa-row-key', style: { marginLeft: 'auto' } }, fmtTime(primaryErr.at)) : null,
                  ),
                  h('pre', { className: 'sa-error-msg' }, primaryErr.message),
                  h('div', { className: 'sa-row-actions' },
                    primaryErr.sessionId ? h('button', {
                      type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                      'data-testid': 'ticket-error-open-session',
                      onClick: () => openNativeSession(primaryErr.sessionId),
                    }, '打开异常会话') : null,
                    t.status !== 'ended' ? h('button', {
                      type: 'button', className: 'sa-btn sa-btn-sm',
                      'data-testid': 'ticket-error-retry-fresh',
                      onClick: () => void runRpc('ticket/retry-fresh', { ticketId: t.id }, `已为 ${t.id} 创建新会话重跑`),
                    }, '重建会话重跑') : null,
                    h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: () => setTab('settings') }, '模型设置'),
                  ),
                ) : null,
                h('div', { className: 'sa-row-desc' }, `仓库：${(t.repos ?? []).join(', ') || '—'} · 来源：${t.origin?.thread ? `${t.origin.thread.provider} ${t.origin.thread.repo}#${t.origin.thread.number}` : (t.origin?.provider ?? 'chat')}`),
                h('div', { className: 'sa-row-desc' }, t.writeAccess
                  ? '写权限：可写（受信任来源/聊天人工请求或已被明确授权）'
                  : '只读原因：来源未同时满足受信任账号 + label（或为 inquiry 问询模式）；可点击「允许写入 / 转为执行」或在 Ticket 内回复执行指令原地解锁。'),
                h('div', { className: 'sa-row-desc', style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                  h('span', null, (() => {
                    const childSessions = sessions.filter((s: any) => (s.ticketId === t.id || s.ticketKey === t.id) && s.ticketRole === 'worker')
                    const activeWorkers = childSessions.filter((s: any) => s.state === 'running' || s.state === 'starting').length
                    const queuedWorkers = childSessions.filter((s: any) => s.state === 'queued').length
                    const queueText = `排队/运行：${remoteQueue.queue?.includes(t.id) ? '远端 FIFO 队列中' : (remoteQueue.running?.includes(t.id) ? '占用远端运行名额' : '未占用远端名额')}${t.queueReason ? ` · ${ticketQueueReasonText(t.queueReason)}` : ''}`
                    const childBadge = childSessions.length > 0
                      ? ` · 子会话 并行 ${activeWorkers}/${settings.maxConcurrentSessionsPerTicket ?? 4} · 排队 ${queuedWorkers}/${settings.maxQueuedSessionsPerTicket ?? 100}`
                      : ''
                    return `${queueText}${childBadge} · 会话：`
                  })()),
                  linkedSessIds.length === 0 ? h('span', null, '无')
                    : linkedSessIds.map((sid: string) => {
                      const sObj = sessions.find((s: any) => s.id === sid)
                      const asg = assignments.find((a: any) => a?.sessionId === sid)
                      const isChild = sObj?.ticketRole === 'worker' || asg?.role === 'worker'
                      const roleTag = isChild ? '子' : '主'
                      const repoTag = sObj?.targetRepo || asg?.repo || ''
                      const canStopChild = isChild && sObj && (sObj.state === 'running' || sObj.state === 'starting' || sObj.state === 'queued')
                      return h('span', { key: sid, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                        h('button', {
                          type: 'button', className: 'sa-session-chip',
                          'data-testid': 'ticket-session-jump',
                          title: '点击跳转到原生会话查看详情',
                          onClick: () => openNativeSession(sid),
                        }, `${roleTag}${repoTag ? ` · ${repoTag}` : ''} · ${sid}${sObj?.state ? ` [${sObj.state}]` : ''} ↗`),
                        canStopChild ? h('button', {
                          type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                          'data-testid': `ticket-child-stop-${sid}`,
                          onClick: () => { void runRpc('session/stop', { sessionId: sid }, `已停止子会话 ${sid}`) },
                        }, '停止') : null,
                      )
                    }),
                ),
              )
            })(),
            ownPrs.length ? h('div', { className: 'sa-row-desc' }, `自有 PR：${ownPrs.map((pr: any) => `${pr.repo}#${pr.number}[${pr.state ?? 'open'}/${pr.ciState ?? 'unknown'}]`).join(' · ')}`) : null,
            t.artifacts?.length ? renderArtifactTags(t.artifacts, 'ticket-detail-' + t.id) : null,
            t.lastReport ? h('div', { className: 'sa-row-desc', 'data-testid': 'ticket-detail-report' },
              `最近报告 [${t.lastReport.state}] `,
              ...renderInlineMd(
                h,
                String(t.lastReport.summary ?? ''),
                makeMdOpts({ ticketId: t.id, sessionId: t.activeSessionId || (assignments[0]?.sessionId ?? undefined) }),
                `tdr_${t.id}`,
              ),
              ...(t.lastReport.evidence ? [
                ' · 证据：',
                ...renderInlineMd(
                  h,
                  String(t.lastReport.evidence),
                  makeMdOpts({ ticketId: t.id, sessionId: t.activeSessionId || (assignments[0]?.sessionId ?? undefined) }),
                  `tde_${t.id}`,
                ),
              ] : []),
            ) : null,
            t.mergeAuthorization ? h('div', { className: 'sa-row-desc' }, `合并授权：${t.mergeAuthorization.scope ?? 'merge'} · 授权人 ${t.mergeAuthorization.grantedBy ?? 'user'} · 目标 ${ticketPrRefs(t.mergeAuthorization.targetPrs) || '无（未覆盖任何 PR）'} · 已消费 ${ticketPrRefs(t.mergeAuthorization.consumedPrs) || '无'}`) : h('div', { className: 'sa-row-desc' }, '合并授权：未授权（默认停在等待审阅，等待用户决定）'),
            h('div', { className: 'sa-row-title-line' }, h('strong', { style: { fontSize: 12 } }, `入站输入（${inputs.length}）`)),
            inputs.length === 0 ? h('div', { className: 'sa-quiet' }, '暂无入站输入。')
              : inputs.slice(-6).reverse().map((inp: any, i: number) => h('div', { key: `${inp.at ?? i}-${i}`, className: 'sa-row-desc' },
                `[${inp.authorRole ?? 'unknown'}${inp.trustedHumanInstruction ? ' · trusted' : ' · untrusted'}] ${inp.text ?? ''}`)),
            h('div', { className: 'sa-row-actions', style: { alignItems: 'flex-end', gap: 6, flexWrap: 'wrap' } },
              h('textarea', {
                className: 'sa-input', rows: 2, placeholder: '在 Ticket 内回复（直达当前 Lead 会话，经统一 ticket/reply，不经 Router）…',
                style: { minWidth: 280, flex: 1 }, 'data-testid': `ticket-detail-reply-${t.id}`,
                value: ticketReplies[t.id] ?? '',
                onChange: (e: any) => setTicketReplies((cur: Record<string, string>) => ({ ...cur, [t.id]: e.target.value })),
              }),
              h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', 'data-testid': `ticket-detail-send-${t.id}`, disabled: !(ticketReplies[t.id] ?? '').trim(), onClick: async () => {
                const text = (ticketReplies[t.id] ?? '').trim()
                if (!text) return
                const res = await runRpc('ticket/reply', { ticketId: t.id, text }, `已发送到 ${t.id}`)
                if (res) setTicketReplies((cur: Record<string, string>) => ({ ...cur, [t.id]: '' }))
              } }, '回复 Ticket'),
              !t.writeAccess && t.status !== 'ended' ? h('button', {
                type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                'data-testid': 'ticket-enable-execution',
                onClick: () => { void runRpc('ticket/enable-execution', { ticketId: t.id }, `已解锁 ${t.id} 写权限并转为执行模式`) },
              }, '允许写入 / 转为执行') : null,
              h('button', { type: 'button', className: 'sa-btn sa-btn-sm', 'data-testid': 'ticket-authorize-merge', onClick: () => { void authorizeTicketMerge(t, 'merge') } }, '授权合并'),
              h('button', { type: 'button', className: 'sa-btn sa-btn-sm', 'data-testid': 'ticket-authorize-merge-release', onClick: () => { void authorizeTicketMerge(t, 'merge_and_release') } }, '授权合并并发布'),
              h('button', { type: 'button', className: 'sa-btn sa-btn-sm', 'data-testid': 'ticket-run-merge', onClick: () => { void runRpc('ticket/merge-request', { ticketId: t.id }, `已请求 ${t.id} 受控合并`) } }, '执行合并'),
              stage === 'queued' || t.queueReason === 'remote_quota' || (remoteQueue.queue ?? []).includes(t.id)
                ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', 'data-testid': 'ticket-promote', onClick: () => { void runRpc('remote-queue/promote', { ticketId: t.id }, `已提前出队 ${t.id}`) } }, '排队提前')
                : null,
            ),
            t.writeAccess && t.status !== 'ended' ? (() => {
              const repoChoices = Array.from(new Set([
                ...githubRepos.map((r: any) => String(r?.repo ?? '').trim()).filter(Boolean),
                ...gitlabRepos.map((r: any) => String(r?.repo ?? '').trim()).filter(Boolean),
                ...workspaces.map((w: any) => String(w?.name ?? '').trim()).filter(Boolean),
              ]))
              const draft = ticketSpawnDrafts[t.id] ?? { repo: (t.repos?.[0] ?? repoChoices[0] ?? ''), title: '', mandate: '' }
              const updateDraft = (patch: Partial<{ repo: string; title: string; mandate: string }>) => {
                setTicketSpawnDrafts((cur: Record<string, { repo: string; title: string; mandate: string }>) => ({
                  ...cur,
                  [t.id]: { ...draft, ...patch },
                }))
              }
              return h('div', { className: 'sa-row-actions', 'data-testid': 'ticket-spawn-form', style: { flexWrap: 'wrap', gap: 6, paddingTop: 6, borderTop: '1px solid var(--sa-border-l4)' } },
                h('strong', { style: { fontSize: 12 } }, '拆分并行 Session'),
                h('select', {
                  className: 'sa-input sa-select-sm',
                  'data-testid': 'ticket-spawn-repo',
                  value: draft.repo,
                  onChange: (e: any) => updateDraft({ repo: e.target.value }),
                },
                  repoChoices.length === 0 ? h('option', { value: '' }, '（无监控仓库）') : null,
                  ...repoChoices.map((repoName: string) => h('option', { key: repoName, value: repoName }, repoName)),
                ),
                h('input', {
                  className: 'sa-input', placeholder: '子任务标题（如：修复 login）', style: { minWidth: 150, flex: '1 1 160px' },
                  'data-testid': 'ticket-spawn-title',
                  value: draft.title,
                  onChange: (e: any) => updateDraft({ title: e.target.value }),
                }),
                h('input', {
                  className: 'sa-input', placeholder: '子任务指令（mandate）', style: { minWidth: 200, flex: '2 1 220px' },
                  'data-testid': 'ticket-spawn-mandate',
                  value: draft.mandate,
                  onChange: (e: any) => updateDraft({ mandate: e.target.value }),
                }),
                h('button', {
                  type: 'button', className: 'sa-btn sa-btn-sm',
                  'data-testid': 'ticket-spawn-submit',
                  disabled: !draft.repo.trim() || !draft.title.trim() || !draft.mandate.trim(),
                  onClick: async () => {
                    const res = await runRpc('ticket/spawn-session', {
                      ticketId: t.id,
                      repo: draft.repo.trim(),
                      title: draft.title.trim(),
                      mandate: draft.mandate.trim(),
                    }, `已为 ${t.id} 派发并行子会话`)
                    if (res) updateDraft({ title: '', mandate: '' })
                  },
                }, '派发子会话'),
              )
            })() : null,
          )
        }

        const renderTrigger = () => {
          const list = requests.filter((r: any) => {
            if (triggerFilter === 'github') return r.text.startsWith('[GitHub ')
            if (triggerFilter === 'gitlab') return r.text.startsWith('[GitLab ') || ((r.issueRefs?.length ?? 0) > 0 && !r.text.startsWith('[GitHub '))
            if (triggerFilter === 'user') return !r.text.startsWith('[GitLab ') && !r.text.startsWith('[GitHub ')
            if (triggerFilter === 'clarify') return r.state === 'clarifying'
            return true
          })
          return h('div', { className: 'sa-section', style: { gap: 12 } },
            h('div', { className: 'sa-pills' },
              ...[
                { id: 'all', label: `全部（${requests.length}）` },
                { id: 'user', label: '用户输入' },
                { id: 'gitlab', label: 'GitLab Issue' },
                { id: 'github', label: 'GitHub Issue' },
                { id: 'clarify', label: `待确认（${clarifyReqs.length}）` },
              ].map((p) => h('button', { key: p.id, type: 'button', className: `sa-pill ${triggerFilter === p.id ? 'active' : ''}`, onClick: () => setTriggerFilter(p.id) }, p.label)),
            ),
            list.length === 0 ? h('div', { className: 'sa-quiet' }, '暂无触发记录。')
              : h('div', { className: 'sa-task-list' },
                ...list.slice(0, 60).map((r: any) => h('div', { key: r.id, className: `sa-task-card ${r.state === 'clarifying' ? 'tone-warn' : (r.state === 'failed' ? 'tone-error' : (r.state === 'done' || r.state === 'cancelled' ? 'tone-done' : 'tone-run'))}` },
                  h('div', { className: 'sa-row-body' },
                    h('div', { className: 'sa-row-title-line' },
                      h('span', { className: 'sa-tag' }, r.state),
                      r.trackId ? h('span', { className: 'sa-tag mono purple' }, r.trackId) : null,
                      ...(r.issueRefs ?? []).map((ref: string) => h('span', { key: ref, className: 'sa-tag mono accent' }, ref)),
                      h('span', { className: 'sa-row-title' }, r.text.slice(0, 96)),
                    ),
                    r.routerNote ? h('div', { className: 'sa-row-desc' }, r.routerNote) : null,
                    r.state === 'failed' && r.error ? h('div', { className: 'sa-error-box', style: { padding: '6px 10px', marginTop: 4 } },
                      h('div', { className: 'sa-error-head' },
                        h('span', null, 'Router 异常'),
                        r.errorCode ? h('span', { className: 'sa-tag err mono' }, r.errorCode) : null,
                        r.errorAt ? h('span', { className: 'sa-row-key', style: { marginLeft: 'auto' } }, fmtTime(r.errorAt)) : null,
                      ),
                      h('div', { className: 'sa-error-msg' }, r.error),
                    ) : null,
                    h('div', { className: 'sa-row-meta' }, fmtTime(r.createdAt)),
                  ),
                  r.state !== 'done' && r.state !== 'cancelled' ? h('div', { className: 'sa-row-actions', onClick: (e: any) => e.stopPropagation() },
                    r.state === 'failed' ? h('button', {
                      type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                      onClick: () => void runRpc('request/retry', { requestId: r.id }, '已重试路由'),
                    }, '重试路由') : null,
                    r.state === 'failed' && (r.routerSessionId || runtimeMeta.routerSessionId) ? h('button', {
                      type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                      onClick: () => openNativeSession(r.routerSessionId || runtimeMeta.routerSessionId),
                    }, '打开 Router 会话') : null,
                    h('button', {
                      type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm',
                      onClick: () => void runRpc('request/cancel', { requestId: r.id }, '已取消需求'),
                    }, '取消'),
                  ) : null,
                )),
              ),
              renderTicketPanel(),
              renderTicketDetail(),
          )
        }

        const renderEval = () => {
          const list = evals.filter((ev: any) => evalFilter === 'all' || ev.decision === evalFilter)
          return h('div', { className: 'sa-section', style: { gap: 12 } },
            h('div', { className: 'sa-pills' },
              ...['all', 'accept', 'attach', 'ignore', 'stop', 'pending'].map((id) =>
                h('button', { key: id, type: 'button', className: `sa-pill ${evalFilter === id ? 'active' : ''}`, onClick: () => setEvalFilter(id) }, id === 'all' ? '全部' : id),
              ),
            ),
            list.length === 0 ? h('div', { className: 'sa-quiet' }, '暂无评估记录。')
              : h('div', { className: 'sa-task-list' },
                ...list.slice(0, 80).map((ev: any) => h('div', { key: ev.id, className: 'sa-row' },
                  h('div', { className: 'sa-row-body' },
                    h('div', { className: 'sa-row-title-line' },
                      h('span', { className: `sa-tag mono ${ev.decision === 'accept' ? 'ok' : (ev.decision === 'attach' ? 'accent' : (ev.decision === 'pending' ? 'warn' : ''))}` }, ev.decision),
                      h('span', { className: 'sa-tag mono' }, ev.rule),
                      ev.trackId ? h('span', { className: 'sa-tag mono purple' }, ev.trackId) : null,
                      ev.issueRef ? h('span', { className: 'sa-tag mono accent' }, ev.issueRef) : null,
                    ),
                    h('div', { className: 'sa-row-desc' }, ev.reason),
                    h('div', { className: 'sa-row-meta' }, fmtTime(ev.createdAt)),
                  ),
                )),
              ),
          )
        }

        const renderProofBox = (sessionId: string, acceptance: any, onRequestProof?: () => void) => {
          const proof = acceptance?.proof
          if (!proof && (!acceptance || acceptance.verdict === 'pass')) return null
          if (!proof) {
            const isMiss = acceptance?.verdict === 'missing' || acceptance?.verdict === 'fail'
            return h('div', { className: `sa-proof-box ${isMiss ? 'danger' : 'warn'}` },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
                h('div', { className: 'sa-row-title-line' },
                  h('span', { className: `sa-verdict ${verdictClass(acceptance?.verdict)}` }, acceptance?.verdictLabel || '待核对'),
                  h('span', { style: { fontSize: 12.5, color: 'var(--sa-fg-2)' } }, acceptance?.verdictReason || ''),
                ),
                onRequestProof ? h('button', {
                  type: 'button', className: 'sa-btn sa-btn-sm',
                  onClick: onRequestProof,
                }, '一键打回补证') : null,
              ),
            )
          }
          const activeProofFile = proofViewer?.sessionId === sessionId ? proofViewer : null
          const tone = acceptance?.verdict === 'pass' ? 'ok' : (acceptance?.verdict === 'fail' ? 'danger' : 'warn')
          return h('div', { className: `sa-proof-box ${tone}` },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
              h('div', { className: 'sa-row-title-line' },
                h('strong', { style: { fontSize: 13 } }, 'Proof-It-Works 验收门禁'),
                h('span', { className: `sa-verdict ${verdictClass(acceptance?.verdict)}` }, acceptance?.verdictLabel || '含 Proof'),
              ),
              onRequestProof && acceptance?.verdict !== 'pass' ? h('button', {
                type: 'button', className: 'sa-btn sa-btn-sm',
                onClick: onRequestProof,
              }, '打回补证') : null,
            ),
            h('div', { className: 'sa-proof-meta' },
              proof.gate ? h('span', null, 'Gate: ', h('strong', { className: 'sa-mono' }, proof.gate)) : null,
              proof.result ? h('span', null, 'Result: ', h('strong', { className: 'sa-mono' }, proof.result)) : null,
              proof.profile ? h('span', null, 'Profile: ', h('strong', { className: 'sa-mono' }, proof.profile)) : null,
              proof.changeRef ? h('span', null, 'Ref: ', h('strong', { className: 'sa-mono' }, proof.changeRef)) : null,
              proof.assertionsTotal !== undefined
                ? h('span', null, '断言: ', h('strong', { className: 'sa-mono' }, `${proof.assertionsPassed ?? 0}/${proof.assertionsTotal} PASS`))
                : null,
            ),
            h('div', { className: 'sa-proof-chips' },
              ...(proof.artifacts ?? []).map((art: any) => h('button', {
                key: art.path,
                type: 'button',
                className: `sa-proof-chip ${activeProofFile?.filePath === art.path ? 'active' : ''}`,
                onClick: () => {
                  if (REPORT_HTML_EXT_RE.test(art.name || art.path || '')) {
                    void openArtifactPreview(art.path, { sessionId })
                    return
                  }
                  if (activeProofFile?.filePath === art.path) setProofViewer(null)
                  else void openProofArtifact(sessionId, art.path)
                },
              }, `${art.kind === 'image' ? '🖼' : (REPORT_HTML_EXT_RE.test(art.name || art.path || '') ? '🌐' : '📄')} ${art.name}`)),
            ),
            activeProofFile ? h('div', { className: 'sa-proof-viewer' },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
                h('span', { className: 'sa-mono', style: { fontSize: 12, fontWeight: 600 } }, activeProofFile.name),
                h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: () => setProofViewer(null) }, '收起'),
              ),
              activeProofFile.loading
                ? h('div', { className: 'sa-section-sub' }, '加载证据文件...')
                : (activeProofFile.error
                  ? h('div', { className: 'sa-tag err' }, activeProofFile.error)
                  : (activeProofFile.kind === 'image' && activeProofFile.dataUrl
                    ? h('button', {
                      type: 'button', className: 'sa-md-img-btn',
                      title: '点击放大查看',
                      onClick: () => openImageLightbox({
                        src: activeProofFile.filePath,
                        resolvedPath: activeProofFile.filePath,
                        name: activeProofFile.name,
                        dataUrl: activeProofFile.dataUrl,
                      }, { sessionId }),
                    }, h('img', { src: activeProofFile.dataUrl, alt: activeProofFile.name, className: 'sa-proof-img' }))
                    : (activeProofFile.name?.endsWith?.('.md')
                      ? renderMarkdown(h, activeProofFile.content || '', makeMdOpts({ sessionId, baseDir: pathDirname(activeProofFile.filePath) }))
                      : h('pre', { className: 'sa-md-pre' }, h('code', null, activeProofFile.content || ''))))),
            ) : null,
          )
        }

        const handleIssueAsk = async (
          questionOverride?: string,
          modeOverride?: 'reply_session' | 'auto' | 'ask_only' | 'dispatch',
        ) => {
          const q = (questionOverride ?? issueInputText).trim()
          if (!q || issueAsking) return
          const activeMode = (modeOverride ?? issueInputMode) as 'reply_session' | 'auto' | 'ask_only' | 'dispatch'
          const isTrack = Boolean(selectedTrackId)
          let replyTargetSessionId = !isTrack ? selectedSessionId : ''
          if (isTrack) {
            const trk = tracks.find((t: any) => t.id === selectedTrackId)
            const linked = sessions.filter((x: any) => x.trackId === selectedTrackId || (trk?.sessionIds ?? []).includes(x.id))
            const primary = trk?.primarySessionId ? linked.find((x: any) => x.id === trk.primarySessionId) : null
            replyTargetSessionId = (primary && primary.state !== 'aborted' ? primary.id : '')
              || linked.find((x: any) => openQuestions.some((oq: any) => oq.sessionId === x.id))?.id
              || linked.find((x: any) => x.state === 'running' || x.state === 'starting' || x.state === 'pending' || x.state === 'queued')?.id
              || linked.find((x: any) => x.state !== 'aborted')?.id
              || trk?.primarySessionId
              || ''
          }
          if (activeMode === 'reply_session') {
            setIssueInputText('')
            setIssueAsking(true)
            try {
              const res = await runRpc('issue/reply', {
                ...(selectedTrackId ? { trackId: selectedTrackId } : {}),
                ...(replyTargetSessionId ? { sessionId: replyTargetSessionId } : {}),
                text: q,
              })
              if (res) {
                if (Array.isArray(res.qaHistory)) setIssueQaTurns(res.qaHistory)
                showToast('已发送给执行会话')
              } else {
                setIssueInputText(q)
              }
            } finally {
              setIssueAsking(false)
            }
            return
          }
          setIssueInputText('')
          setIssueAsking(true)
          const optimisticUser = { id: `tmp_u_${Date.now()}`, role: 'user', content: q, createdAt: Date.now() }
          setIssueQaTurns((prev: any[]) => [...prev, optimisticUser])
          try {
            const res = isTrack
              ? await callRpc(connection, 'track/ask', { trackId: selectedTrackId, question: q, mode: activeMode })
              : await callRpc(connection, 'session/ask', { sessionId: selectedSessionId, question: q, mode: activeMode })
            if (res?.snapshot) applySnapshot(res.snapshot)
            if (Array.isArray(res?.qaHistory)) {
              setIssueQaTurns(res.qaHistory)
            } else if (res?.answer) {
              setIssueQaTurns((prev: any[]) => [...prev, {
                id: `tmp_a_${Date.now()}`,
                role: 'assistant',
                kind: res?.dispatched ? 'dispatch' : 'qa',
                content: res.answer,
                model: res.model,
                dispatchedRepos: res.dispatchedRepos,
                createdAt: Date.now(),
              }])
            }
            if (res?.dispatched) {
              showToast('已自动派发跟进任务，完成后将回到「需要你处理」')
            }
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err))
          } finally {
            setIssueAsking(false)
          }
        }

        const renderIssueQuestionCards = (sessionIds: string[]) => {
          const qs = openQuestions.filter((q: any) => sessionIds.includes(q.sessionId) && Array.isArray(q.items) && q.items.length > 0)
          if (qs.length === 0) return null
          return h('div', { className: 'sa-section', style: { gap: 8 }, 'data-testid': 'issue-question-cards' },
            ...qs.map((q: any) => {
              const sess = sessions.find((x: any) => x.id === q.sessionId)
              const items: any[] = Array.isArray(q.items) ? q.items : []
              const drafts = questionDrafts[q.id] ?? {}
              const getDraft = (itemId: string) => {
                const found = drafts[itemId]
                return found
                  ? { selected: found.selected ?? [], custom: found.custom ?? '', skipped: Boolean(found.skipped) }
                  : { selected: [] as string[], custom: '', skipped: false }
              }
              const setDraft = (itemId: string, updater: (prev: { selected: string[]; custom: string; skipped?: boolean }) => { selected: string[]; custom: string; skipped?: boolean }) => {
                setQuestionDrafts((prev: any) => {
                  const qd = prev[q.id] ?? {}
                  const cur = qd[itemId] ?? { selected: [], custom: '', skipped: false }
                  return { ...prev, [q.id]: { ...qd, [itemId]: updater(cur) } }
                })
              }
              const maxIndex = Math.max(0, items.length - 1)
              const activeIndex = Math.min(Math.max(0, questionItemIndex[q.id] ?? 0), maxIndex)
              const item = items[activeIndex]
              if (!item) return null
              const d = getDraft(item.id)
              const options = Array.isArray(item.options) ? item.options : []
              const setActiveIndex = (next: number) => {
                setQuestionItemIndex((prev: any) => ({ ...prev, [q.id]: Math.min(Math.max(0, next), maxIndex) }))
              }
              const isCompleted = (draft: { selected: string[]; custom: string; skipped?: boolean }) =>
                Boolean(draft.skipped) || draft.selected.length > 0 || draft.custom.trim() !== ''
              const submit = async () => {
                if (questionSubmitting) return
                const missingIdx = items.findIndex((it: any) => !isCompleted(getDraft(it.id)))
                if (missingIdx >= 0) {
                  setActiveIndex(missingIdx)
                  showToast('请先回答或跳过每个问题')
                  return
                }
                const answers = items.map((item: any) => {
                  const dd = getDraft(item.id)
                  if (dd.skipped) return { id: item.id, selected: [] }
                  const custom = dd.custom.trim()
                  return { id: item.id, selected: [...dd.selected], ...(custom ? { custom } : {}) }
                })
                setQuestionSubmitting(q.id)
                try {
                  const res = await runRpc('question/answer', { questionId: q.id, answers }, '已提交答复并继续执行')
                  if (res) {
                    setQuestionDrafts((prev: any) => {
                      const next = { ...prev }
                      delete next[q.id]
                      return next
                    })
                    setQuestionItemIndex((prev: any) => {
                      const next = { ...prev }
                      delete next[q.id]
                      return next
                    })
                    if (selectedTrackId) void loadTrackReport(selectedTrackId, false)
                    else if (selectedSessionId) void loadSessionReport(selectedSessionId)
                  }
                } finally {
                  setQuestionSubmitting('')
                }
              }
              const goNext = () => {
                if (activeIndex >= maxIndex) return
                if (!isCompleted(d)) {
                  showToast('请先回答当前问题，或点击跳过')
                  return
                }
                setActiveIndex(activeIndex + 1)
              }
              const skipCurrent = () => {
                setDraft(item.id, () => ({ selected: [], custom: '', skipped: true }))
                if (activeIndex < maxIndex) setActiveIndex(activeIndex + 1)
              }
              const headerLabel = item.header || (q.category === 'requirement' ? '需求澄清' : 'Worker 提问')
              const ticketKey = q.ticketKey || sess?.ticketKey
              const customPlaceholder = item.multiSelect
                ? '补充说明（可选，与已选选项一起提交）…'
                : (options.length > 0 ? '输入自定义答复（替代所选选项）…' : '请输入你的答复…')
              return h('div', { key: q.id, className: 'sa-issue-question-card', 'data-question-id': q.id },
                h('div', { className: 'sa-q-head' },
                  h('span', { className: 'sa-q-badge' }, headerLabel),
                  h('span', { className: 'sa-q-meta' },
                    items.length > 1 ? h('span', { className: 'sa-q-dots' },
                      ...items.map((it: any, idx: number) => {
                        const done = isCompleted(getDraft(it.id))
                        return h('button', {
                          key: it.id,
                          type: 'button',
                          className: `sa-q-dot${done ? ' answered' : ''}${idx === activeIndex ? ' active' : ''}`,
                          title: `第 ${idx + 1} 题`,
                          'aria-label': `第 ${idx + 1} 题`,
                          disabled: questionSubmitting === q.id,
                          onClick: () => setActiveIndex(idx),
                        })
                      }),
                    ) : null,
                    items.length > 1 ? h('span', { className: 'sa-mono' }, `${activeIndex + 1} / ${items.length}`) : null,
                    ticketKey ? h('span', { className: 'sa-mono' }, `#${ticketKey}`) : null,
                    h('span', null, '待回答'),
                  ),
                ),
                h('div', { key: item.id, className: 'sa-q-item', 'data-question-item': item.id },
                  h('div', { className: 'sa-q-question' }, item.question),
                  item.detail ? h('div', { className: 'sa-q-detail' }, renderMarkdown(h, item.detail, makeMdOpts({ sessionId: q.sessionId, trackId: q.trackId || selectedTrackId }))) : null,
                  d.skipped ? h('div', { className: 'sa-q-skipped' }, '已跳过') : null,
                  options.length > 0 ? h('div', { className: 'sa-q-options' },
                    ...options.map((opt: any) => {
                      const picked = d.selected.includes(opt.label)
                      return h('button', {
                        key: opt.label,
                        type: 'button',
                        className: `sa-q-option${picked ? ' sa-q-option-selected' : ''}`,
                        'data-option': opt.label,
                        role: item.multiSelect ? 'checkbox' : 'radio',
                        'aria-checked': picked ? 'true' : 'false',
                        disabled: questionSubmitting === q.id,
                        title: opt.description || '',
                        onClick: () => setDraft(item.id, (cur) => {
                          if (item.multiSelect) {
                            return {
                              ...cur,
                              selected: cur.selected.includes(opt.label)
                                ? cur.selected.filter((x: string) => x !== opt.label)
                                : [...cur.selected, opt.label],
                              skipped: false,
                            }
                          }
                          return { selected: [opt.label], custom: '', skipped: false }
                        }),
                      },
                        h('span', { className: `sa-q-indicator${item.multiSelect ? ' multi' : ''}`, 'aria-hidden': 'true' }, picked ? '✓' : null),
                        h('span', { className: 'sa-q-option-copy' },
                          h('span', { className: 'sa-q-option-label' }, opt.label),
                          opt.description ? h('span', { className: 'sa-q-option-desc' }, opt.description) : null,
                        ),
                      )
                    }),
                  ) : null,
                  h('div', { className: 'sa-q-custom' },
                    options.length > 0 ? h('span', { className: 'sa-q-custom-label' }, '其他 / 补充说明') : null,
                    h('textarea', {
                      className: 'sa-input sa-q-custom-input',
                      rows: 2,
                      'data-question-custom': item.id,
                      placeholder: customPlaceholder,
                      value: d.custom,
                      disabled: questionSubmitting === q.id,
                      onChange: (e: any) => setDraft(item.id, (cur) => ({
                        ...cur,
                        selected: item.multiSelect ? cur.selected : [],
                        custom: e.target.value,
                        skipped: false,
                      })),
                      onKeyDown: (e: any) => {
                        if (e.key !== 'Enter' || e.shiftKey) return
                        e.preventDefault()
                        void submit()
                      },
                    }),
                  ),
                ),
                h('div', { className: 'sa-q-footer' },
                  q.hardHumanGate ? h('span', {}) : h('button', {
                    type: 'button',
                    className: 'sa-btn sa-btn-ghost sa-btn-sm',
                    'data-action': 'skip-question-item',
                    disabled: questionSubmitting === q.id,
                    onClick: skipCurrent,
                  }, '跳过'),
                  h('div', { className: 'sa-q-footer-actions' },
                    items.length > 1 && activeIndex > 0 ? h('button', {
                      type: 'button',
                      className: 'sa-btn sa-btn-sm',
                      'data-action': 'prev-question-item',
                      disabled: questionSubmitting === q.id,
                      onClick: () => setActiveIndex(activeIndex - 1),
                    }, '上一题') : null,
                    items.length > 1 && activeIndex < items.length - 1 ? h('button', {
                      type: 'button',
                      className: 'sa-btn sa-btn-sm',
                      'data-action': 'next-question-item',
                      disabled: questionSubmitting === q.id,
                      onClick: goNext,
                    }, '下一题') : null,
                    h('button', {
                      type: 'button',
                      className: 'sa-btn sa-btn-primary sa-btn-sm',
                      disabled: questionSubmitting === q.id,
                      'data-action': 'submit-question',
                      onClick: () => void submit(),
                    }, questionSubmitting === q.id ? '提交中…' : '提交回答'),
                  ),
                ),
              )
            }),
          )
        }

        const renderQaSection = (
          subReports: any[] = [],
          liveCtx?: { activeSessions?: any[]; activeRequests?: any[]; summaryGenerating?: boolean },
        ) => {
          const activeSessions = liveCtx?.activeSessions ?? []
          const activeRequests = liveCtx?.activeRequests ?? []
          const summaryGenerating = Boolean(liveCtx?.summaryGenerating)
          const showProgress = issueAsking || summaryGenerating || activeSessions.length > 0 || activeRequests.length > 0
          let lastUserQ = ''
          return h('div', { className: 'sa-section', style: { gap: 8 } },
            h('div', { className: 'sa-section-head' },
              h('h3', { className: 'sa-section-title' }, 'Issue 对话与验收记录'),
              h('span', { className: 'sa-section-sub' }, showProgress ? '正在处理中…' : (issueQaTurns.length > 0 ? `共 ${issueQaTurns.length} 条记录` : '智能问答 / 自动派单')),
            ),
            h('div', { className: 'sa-qa-thread' },
              issueQaTurns.length === 0 && !showProgress
                ? h('div', { className: 'sa-quiet' }, '可以直接在下方提问核对报告；如果现有报告没覆盖，SuperAgent 会自动派发子任务去核查，并在完成后回传结论。')
                : null,
              ...issueQaTurns.map((turn: any) => {
                if (turn.role === 'user') {
                  lastUserQ = String(turn.content ?? '')
                  return h('div', { key: turn.id, className: 'sa-qa-msg user' },
                    h('div', { className: 'sa-qa-user-meta' },
                      h('strong', { style: { color: 'var(--sa-fg-2)' } }, '你'),
                      turn.createdAt ? h('span', { className: 'sa-mono' }, fmtClock(turn.createdAt)) : null,
                    ),
                    h('div', null, turn.content),
                  )
                }
                const userQ = lastUserQ
                const kind = turn.kind || 'qa'
                const msgCls = kind === 'dispatch' ? 'dispatch' : (kind === 'result' ? 'result' : '')
                const mandate = `请继续核查并解决以下追问，完成后更新最终报告：\n问题：${userQ || '（见追问记录）'}\n核查背景：${String(turn.content ?? '').slice(0, 260)}`
                return h('div', { key: turn.id, className: `sa-qa-msg assistant ${msgCls}` },
                  h('div', { className: 'sa-qa-meta' },
                    h('strong', null, 'SuperAgent'),
                    kind === 'dispatch'
                      ? h('span', { className: 'sa-tag warn' }, '自动派单核查')
                      : (kind === 'clarify'
                        ? h('span', { className: 'sa-tag ok' }, '需求澄清')
                        : (kind === 'result'
                          ? h('span', { className: 'sa-tag ok' }, '核查完成回传')
                          : (turn.model ? h('span', { className: 'sa-tag mono' }, turn.model) : null))),
                    ...(Array.isArray(turn.dispatchedRepos) && turn.dispatchedRepos.length > 0
                      ? turn.dispatchedRepos.map((repoName: string) => h('span', { key: repoName, className: 'sa-tag mono accent' }, repoName.split('/').pop() || repoName))
                      : []),
                    turn.createdAt ? h('span', { className: 'sa-mono' }, fmtClock(turn.createdAt)) : null,
                    turn.createdAt ? h('span', null, fmtTime(turn.createdAt)) : null,
                    kind !== 'dispatch' && kind !== 'result' && kind !== 'clarify' ? h('button', {
                      type: 'button',
                      className: 'sa-btn sa-btn-sm',
                      style: { marginLeft: 'auto', height: 22, padding: '0 8px', fontSize: 11 },
                      disabled: busy || issueAsking,
                      onClick: () => void handleIssueAsk(mandate, 'dispatch'),
                    }, '↩ 派子任务核查') : null,
                  ),
                  renderMarkdown(h, turn.content, makeMdOpts(
                    { sessionId: selectedSessionId || subReports[0]?.session?.id, trackId: selectedTrackId },
                    {
                      onOpenProof: (sid: string) => {
                        const hit = subReports.find((x: any) => x.session?.id === sid)
                        if (hit?.acceptance?.proof?.reportPath) {
                          setExpandedSubIds((prev: Record<string, boolean>) => ({ ...prev, [sid]: true }))
                          void openProofArtifact(sid, hit.acceptance.proof.reportPath)
                        } else if (sid) {
                          setSelectedTrackId('')
                          setSelectedSessionId(sid)
                        }
                      },
                      onOpenSession: (sid: string) => { setSelectedTrackId(''); setSelectedSessionId(sid) },
                    },
                  )),
                )
              }),
              showProgress ? h('div', { className: 'sa-issue-progress' },
                h('div', { className: 'sa-issue-progress-head' },
                  h('span', { className: 'sa-spin-dot' }),
                  h('strong', null,
                    activeSessions.length > 0
                      ? `跟进子任务执行中（${activeSessions.length}）`
                      : (activeRequests.length > 0
                        ? `正在路由跟进任务（${activeRequests.length}）`
                        : (summaryGenerating ? '正在重新汇总综合验收报告…' : '正在对照全部报告与 Proof 思考判断…')),
                  ),
                  h('span', { className: 'sa-section-sub', style: { marginLeft: 'auto', fontSize: 11 } },
                    issueAsking ? '判断是否需要自动派单…' : '完成后将自动在下方回传结果，并重新推回「需要你处理」',
                  ),
                ),
                h('div', { className: 'sa-issue-progress-track' }, h('div', { className: 'sa-issue-progress-bar' })),
                activeSessions.length > 0 || activeRequests.length > 0 ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
                  ...activeRequests.map((r: any) => h('span', { key: r.id, className: 'sa-tag mono accent' }, `[路由] ${String(r.text || '').slice(0, 24)}`)),
                  ...activeSessions.map((s: any) => {
                    const stLabel = sessionStateLabel(s)
                    return h('button', {
                      key: s.id,
                      type: 'button',
                      className: 'sa-tag mono',
                      style: { cursor: 'pointer', border: '1px solid var(--sa-border)' },
                      title: '进入会话查看 Timeline',
                      onClick: () => openIssueForSession(s.id),
                    }, `[${stLabel}] ${s.ticketKey} · ${s.turns || 0} 步 · ${s.toolCalls || 0} tools · ${fmtElapsed(s.startedAt || s.createdAt)}`)
                  }),
                ) : null,
              ) : null,
            ),
          )
        }

        const renderIssueComposerDock = () => {
          const isTrack = Boolean(selectedTrackId)
          const activeTrack = isTrack ? tracks.find((t: any) => t.id === selectedTrackId) : null
          const activeSess = !isTrack ? sessions.find((s: any) => s.id === selectedSessionId) : null
          const targetKey = activeTrack ? activeTrack.id : (activeSess?.ticketKey ?? '')
          const starterChips = ['现在可以关闭 Issue 吗？', '有没有风险或未完成项？', '再核查一下最新状态']
          return h('div', { className: 'sa-composer-dock' },
            h('div', { className: 'sa-composer-card' },
              h('div', { className: 'sa-composer-top' },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                  h('div', { className: 'sa-mode-seg' },
                    h('button', {
                      type: 'button',
                      className: `sa-mode-btn ${issueInputMode === 'reply_session' ? 'active' : ''}`,
                      onClick: () => setIssueInputMode('reply_session'),
                    }, '回复会话'),
                    h('button', {
                      type: 'button',
                      className: `sa-mode-btn ${issueInputMode === 'auto' ? 'active' : ''}`,
                      onClick: () => setIssueInputMode('auto'),
                    }, '智能对话'),
                    h('button', {
                      type: 'button',
                      className: `sa-mode-btn ${issueInputMode === 'ask_only' ? 'active' : ''}`,
                      onClick: () => setIssueInputMode('ask_only'),
                    }, '仅问报告'),
                    h('button', {
                      type: 'button',
                      className: `sa-mode-btn ${issueInputMode === 'dispatch' ? 'active' : ''}`,
                      onClick: () => setIssueInputMode('dispatch'),
                    }, '直接派单'),
                  ),
                  targetKey ? h('span', { className: 'sa-tag mono accent' }, `#${targetKey}`) : null,
                  issueInputMode !== 'dispatch' && issueInputMode !== 'reply_session' ? h('div', { className: 'sa-qa-chips' },
                    ...starterChips.map((chip) => h('button', {
                      key: chip, type: 'button', className: 'sa-qa-chip',
                      disabled: issueAsking,
                      onClick: () => void handleIssueAsk(chip),
                    }, chip)),
                  ) : null,
                ),
              ),
              h('textarea', {
                className: 'sa-composer-textarea',
                rows: 2,
                value: issueInputText,
                disabled: issueAsking,
                placeholder: issueInputMode === 'reply_session'
                  ? `直接在 #${targetKey} 回复执行会话（有单一待回答问题则作为其答复，否则发给绑定的主执行会话，Enter 发送）…`
                  : (issueInputMode === 'auto'
                    ? `就 #${targetKey} 提问或提出新需求（报告已覆盖则直接答，否则自动派子任务核查，Enter 发送）…`
                    : (issueInputMode === 'ask_only'
                      ? `仅基于 #${targetKey} 现有报告与 Proof 提问（不派单，Enter 发送）…`
                      : `向 #${targetKey} 直接派发跟进或补证任务（完成后自动汇总回总报告，Enter 发送）…`)),
                onChange: (e: any) => setIssueInputText(e.target.value),
                onKeyDown: (e: any) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                    e.preventDefault()
                    void handleIssueAsk()
                  }
                },
              }),
              h('div', { className: 'sa-composer-foot' },
                h('span', { className: 'sa-section-sub', style: { fontSize: 11.5 } },
                  issueInputMode === 'reply_session'
                    ? '回复会话：直接进入绑定的主执行会话（或作为当前单一待答问题的答复），不新建 session'
                    : (issueInputMode === 'auto'
                      ? '智能对话：报告已覆盖直接回答，未覆盖自动派子任务并在完成后回到「需要你处理」'
                      : (issueInputMode === 'ask_only' ? '仅基于完整报告与 Proof 回答 · talk-like-human' : '直接派发跟进子任务，完成后自动汇总回总报告')),
                ),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-sm',
                    onClick: async () => {
                      if (isTrack) {
                        const res = await runRpc('track/finish', { trackId: selectedTrackId }, `已关闭 ${targetKey}`)
                        if (res) returnToOverview()
                      } else if (selectedSessionId) {
                        const res = await runRpc('session/approve', { sessionId: selectedSessionId }, `已关闭 ${targetKey}`)
                        if (res) returnToOverview()
                      }
                    },
                  }, '关闭 Issue'),
                  h('button', {
                    type: 'button', className: 'sa-send-btn',
                    disabled: issueAsking || busy || !issueInputText.trim(),
                    onClick: () => void handleIssueAsk(),
                  }, issueAsking ? '处理中…' : (issueInputMode === 'dispatch' ? '派单核查' : (issueInputMode === 'reply_session' ? '发送给会话' : '发送'))),
                ),
              ),
            ),
          )
        }

        const renderExecution = () => {
          if (selectedTrackId) {
            const track = tracks.find((t: any) => t.id === selectedTrackId)
            if (track) {
              const rep = trackReportState?.trackId === selectedTrackId ? trackReportState : null
              const subReports = rep?.subReports ?? []
              const linkedSess = sessions.filter((x: any) => x.trackId === track.id || (track.sessionIds ?? []).includes(x.id))
              const activeTrackSessions = linkedSess.filter((x: any) => x.state === 'running' || x.state === 'starting' || x.state === 'queued' || x.state === 'pending')
              const activeTrackRequests = requests.filter((r: any) => r.trackId === track.id && !r.attachedSessionId && (r.state === 'routing' || r.state === 'queued'))
              const trackOpenQCount = openQuestions.filter((q: any) => linkedSess.some((s: any) => s.id === q.sessionId)).length
              const issuePill = trackOpenQCount > 0
                ? `待回答 ${trackOpenQCount}`
                : (activeTrackSessions.length > 0 || activeTrackRequests.length > 0
                  ? `执行中 ${activeTrackSessions.length + activeTrackRequests.length}`
                  : (track.state === 'done' ? '已关闭' : '待验收'))
              const tVerdict = track.summaryVerdict
              const tLabel = tVerdict === 'pass'
                ? '已自证 PASS'
                : (tVerdict === 'fail' ? '门禁未通过' : (tVerdict === 'missing' ? '缺少 Proof' : (tVerdict === 'attention' ? '有关注项' : '待验收')))
              return h('div', { className: 'sa-section', style: { gap: 16 } },
                h('div', { className: 'sa-level-bar' },
                  h('button', {
                    type: 'button', className: 'sa-level-crumb',
                    onClick: () => { setSelectedTrackId(''); setSelectedTrackContent(null); setProofViewer(null); setTab('overview') },
                  }, '概览'),
                  h('span', { style: { opacity: 0.45 } }, '/'),
                  h('span', { className: 'sa-level-badge issue' }, 'ISSUE · 主验收台'),
                  h('span', { className: 'sa-row-key' }, `#${track.id}`),
                  h('span', { className: `sa-tag ${activeTrackSessions.length > 0 ? 'accent' : (track.state === 'done' ? 'ok' : 'warn')}` }, issuePill),
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                    style: { marginLeft: 'auto', height: 22, padding: '0 8px', fontSize: 11 },
                    onClick: () => { setSelectedTrackId(''); setSelectedTrackContent(null); setProofViewer(null) },
                  }, '← 执行列表'),
                ),
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' } },
                  h('div', { className: 'sa-row-body' },
                    h('div', { className: 'sa-row-title-line' },
                      h('span', { className: 'sa-row-key' }, `#${track.id}`),
                      h('span', { className: `sa-tag ${track.state === 'done' ? 'ok' : (track.state === 'failed' ? 'err' : 'accent')}` }, track.state),
                      track.intakePolicy ? h('span', { className: 'sa-tag' }, track.intakePolicy === 'external_triage' ? '外部分析' : (track.intakePolicy === 'self_fix' ? '自助修复' : 'PR 归属')) : null,
                      h('span', { className: `sa-verdict ${verdictClass(tVerdict)}` }, tLabel),
                      rep?.summaryModel ? h('span', { className: 'sa-tag mono' }, rep.summaryModel) : null,
                    ),
                    renderArtifactTags(track.artifacts, 'track-detail-' + track.id),
                    (() => {
                      const trTicket = tickets.find((tk: any) => tk.id === track.ticketId || (Array.isArray(tk.legacyTrackIds) && tk.legacyTrackIds.includes(track.id)))
                      const trThreads = collectTicketThreads(trTicket, null, settings)
                      if (trThreads.length === 0) return null
                      return h('div', { className: 'sa-artifact-tags', 'data-testid': 'track-threads-strip', style: { marginTop: 4 } },
                        h('span', { className: 'sa-row-key' }, '关联 Thread:'),
                        ...trThreads.map((th) => h('a', {
                          key: th.key,
                          href: th.url,
                          target: '_blank',
                          rel: 'noopener noreferrer',
                          className: 'sa-tag mono sa-artifact-tag',
                          title: th.label,
                        }, th.label)),
                      )
                    })(),
                    h('h2', { style: { margin: '4px 0 0', fontSize: 17 } }, track.title),
                  ),
                  h('div', { className: 'sa-row-actions' },
                    h('button', {
                      type: 'button', className: 'sa-btn sa-btn-sm',
                      disabled: rep?.loading,
                      onClick: () => void loadTrackReport(track.id, true),
                    }, rep?.loading ? '总结中...' : '重新总结 (说人话)'),
                    h('button', {
                      type: 'button', className: 'sa-btn sa-btn-sm',
                      onClick: async () => {
                        const res = await runRpc('track/read', { trackId: track.id })
                        if (res?.content !== undefined) setSelectedTrackContent(res)
                      },
                    }, '查看 TRACK.md'),
                    h('button', {
                      type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                      onClick: async () => {
                        const res = await runRpc('track/finish', { trackId: track.id }, `已完成 ${track.id}`)
                        if (res) returnToOverview()
                      },
                    }, '确认完成'),
                    h('button', {
                      type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm',
                      onClick: () => void runRpc('track/cancel', { trackId: track.id }, `已取消 ${track.id}`),
                    }, '取消任务'),
                  ),
                ),
                renderIssueQuestionCards(linkedSess.map((s: any) => s.id)),
                h('div', { className: 'sa-section', style: { gap: 8 } },
                  h('div', { className: 'sa-section-head' },
                    h('h3', { className: 'sa-section-title' }, `关联工单与会话（Ticket / Session / Timeline，${linkedSess.length}）`),
                  ),
                  linkedSess.length === 0
                    ? h('div', { className: 'sa-quiet' }, '暂无关联会话（等待路由派单）')
                    : h('div', { className: 'sa-task-list' },
                      ...linkedSess.map((s: any) => {
                        const wsObj = workspaces.find((w: any) => w.id === s.workspaceId)
                        const repoLabel = (s.issue?.repo ? String(s.issue.repo) : '') || wsObj?.name || s.title
                        const tlText = s.timeline
                          ? `Timeline ${s.timeline.doneCount}/${s.timeline.totalCount}${s.timeline.treeTitle ? ` · ${s.timeline.treeTitle}` : ''}${s.timeline.activeTask ? ` · 当前：${s.timeline.activeTask}` : ''}${s.timeline.blockedCount > 0 ? ` · 阻塞 ${s.timeline.blockedCount}` : ''}`
                          : `${s.turns || 0} 轮 · ${s.toolCalls || 0} tools${s.currentTool ? ` · ${s.currentTool}` : ''}`
                        return h('div', {
                          key: s.id, className: 'sa-row', 'data-session-id': s.id,
                          style: { cursor: 'pointer' },
                          onClick: () => { setSelectedTrackId(''); setSelectedSessionId(s.id) },
                        },
                          h('div', { className: 'sa-row-main' },
                            h('span', { className: `sa-dot ${s.state === 'failed' ? 'err' : (s.pendingQuestionCount > 0 ? 'warn' : (s.state === 'running' || s.state === 'starting' ? 'accent' : (s.state === 'done' ? 'ok' : '')))}` }),
                            h('div', { className: 'sa-row-body' },
                              h('div', { className: 'sa-row-title-line' },
                                h('span', { className: 'sa-row-key' }, `#${s.ticketKey}`),
                                h('strong', { style: { fontSize: 13 } }, repoLabel),
                            h('span', { className: `sa-tag ${s.state === 'failed' ? 'err' : (s.state === 'pending' || s.pendingQuestionCount > 0 ? 'warn' : (isSessionInReviewStage(s) ? 'purple' : (s.state === 'running' || s.state === 'starting' ? 'accent' : (s.state === 'done' ? 'ok' : ''))))}` }, sessionStateLabel(s)),
                                s.pendingQuestionCount > 0 ? h('span', { className: 'sa-tag warn' }, `待回答 ${s.pendingQuestionCount}`) : null,
                                s.phase ? h('span', { className: 'sa-tag' }, s.phase) : null,
                                h('button', {
                                  type: 'button',
                                  className: 'sa-tag mono',
                                  style: { cursor: 'pointer', border: '1px solid var(--sa-border)' },
                                  title: '点击复制 Session ID',
                                  onClick: (e: any) => { e.stopPropagation(); void copyText(s.id, '已复制 Session ID') },
                                }, s.id),
                              ),
                              renderArtifactTags(s.artifacts, 'track-sess-' + s.id),
                              h('div', { className: 'sa-row-meta' }, `${tlText} · ${fmtTime(s.updatedAt)}`),
                            ),
                          ),
                          h('div', { className: 'sa-row-actions', onClick: (e: any) => e.stopPropagation() },
                            h('button', {
                              type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                              onClick: (e: any) => { e.stopPropagation(); openNativeSession(s.id) },
                            }, '进入会话 · 看 Timeline'),
                            h('button', {
                              type: 'button', className: 'sa-btn sa-btn-sm',
                              onClick: (e: any) => { e.stopPropagation(); setSelectedTrackId(''); setSelectedSessionId(s.id) },
                            }, '报告详情'),
                          ),
                        )
                      }),
                    ),
                ),
                h('div', { className: 'sa-report-card' },
                  h('div', { className: 'sa-report-head' },
                    h('strong', { style: { fontSize: 13 } }, '综合验收总结（talk-like-human）'),
                    h('div', { className: 'sa-row-actions' },
                      h('button', { type: 'button', className: `sa-btn sa-btn-sm ${reportViewMode === 'rendered' ? 'sa-btn-primary' : ''}`, onClick: () => setReportViewMode('rendered') }, '渲染视图'),
                      h('button', { type: 'button', className: `sa-btn sa-btn-sm ${reportViewMode === 'raw' ? 'sa-btn-primary' : ''}`, onClick: () => setReportViewMode('raw') }, 'Markdown 原文'),
                      rep?.summaryMarkdown ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void copyText(rep.summaryMarkdown, '已复制总报告') }, '复制') : null,
                    ),
                  ),
                  h('div', { className: 'sa-report-body' },
                    rep?.loading && !rep?.summaryMarkdown
                      ? h('div', { className: 'sa-section-sub' }, '正在汇总各子任务报告并生成说人话总结...')
                      : (rep?.error
                        ? h('div', { className: 'sa-tag err' }, rep.error)
                        : (reportViewMode === 'raw'
                          ? h('pre', { className: 'sa-md-pre' }, h('code', null, rep?.summaryMarkdown || '（暂无总结）'))
                          : renderMarkdown(h, rep?.summaryMarkdown || '（暂无总结）', makeMdOpts(
                            { trackId: track.id, sessionId: track.primarySessionId || subReports[0]?.session?.id },
                            {
                              onOpenProof: (sid: string) => {
                                const hit = subReports.find((x: any) => x.session?.id === sid)
                                if (hit?.acceptance?.proof?.reportPath) {
                                  setExpandedSubIds((prev: Record<string, boolean>) => ({ ...prev, [sid]: true }))
                                  void openProofArtifact(sid, hit.acceptance.proof.reportPath)
                                } else {
                                  setSelectedTrackId('')
                                  setSelectedSessionId(sid)
                                }
                              },
                              onOpenSession: (sid: string) => { setSelectedTrackId(''); setSelectedSessionId(sid) },
                            },
                          )))),
                  ),
                ),
                selectedTrackContent?.track?.id === track.id ? h('pre', { className: 'sa-pre' }, selectedTrackContent.content) : null,
                renderQaSection(subReports, {
                  activeSessions: activeTrackSessions,
                  activeRequests: activeTrackRequests,
                  summaryGenerating: Boolean(track.summaryGenerating),
                }),
                h('div', { className: 'sa-section', style: { gap: 8 } },
                  h('div', { className: 'sa-section-head' },
                    h('h3', { className: 'sa-section-title' }, `各子任务完整报告（${subReports.length}）`),
                  ),
                  ...subReports.map((sub: any) => {
                    const sid = sub.session.id
                    const expanded = Boolean(expandedSubIds[sid])
                    return h('div', { key: sid, className: 'sa-subreport-card' },
                      h('div', {
                        className: 'sa-subreport-head',
                        onClick: () => setExpandedSubIds((prev: Record<string, boolean>) => ({ ...prev, [sid]: !prev[sid] })),
                      },
                        h('div', { className: 'sa-row-title-line' },
                          h('span', { className: 'sa-row-key' }, `#${sub.session.ticketKey}`),
                          h('strong', { style: { fontSize: 13 } }, sub.repo),
                          h('span', { className: 'sa-tag mono', title: sub.session.id }, sub.session.id),
                          sub.session.timeline ? h('span', { className: 'sa-tag mono accent' }, `TL ${sub.session.timeline.doneCount}/${sub.session.timeline.totalCount}`) : null,
                          h('span', { className: `sa-verdict ${verdictClass(sub.acceptance?.verdict)}` }, sub.acceptance?.verdictLabel || '待核对'),
                          sub.acceptance?.proof ? h('span', { className: 'sa-tag ok' }, '含 Proof') : null,
                          renderArtifactTags(sub.session.artifacts, 'sub-' + sid),
                        ),
                        h('div', { className: 'sa-row-actions', onClick: (e: any) => e.stopPropagation() },
                          sub.acceptance?.proof ? h('button', {
                            type: 'button', className: 'sa-btn sa-btn-sm',
                            onClick: () => {
                              setExpandedSubIds((prev: Record<string, boolean>) => ({ ...prev, [sid]: true }))
                              void openProofArtifact(sid, sub.acceptance.proof.reportPath)
                            },
                          }, '查看 Proof') : null,
                          sub.acceptance?.verdict !== 'pass' ? h('button', {
                            type: 'button', className: 'sa-btn sa-btn-sm',
                            onClick: () => void runRpc('session/request-proof', { sessionId: sid }, `已向 #${sub.session.ticketKey} 发送补证要求`),
                          }, '打回补证') : null,
                          h('button', {
                            type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                            onClick: () => openNativeSession(sid),
                          }, '进入会话'),
                          h('button', {
                            type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                            onClick: () => { setSelectedTrackId(''); setSelectedSessionId(sid) },
                          }, '打开详情'),
                          h('span', { style: { fontSize: 11, color: 'var(--sa-muted)' } }, expanded ? '▴ 收起' : '▾ 展开'),
                        ),
                      ),
                      expanded ? h('div', { className: 'sa-subreport-body', style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                        renderProofBox(sid, sub.acceptance, () => void runRpc('session/request-proof', { sessionId: sid }, `已向 #${sub.session.ticketKey} 发送补证要求`)),
                        reportViewMode === 'raw'
                          ? h('pre', { className: 'sa-md-pre' }, h('code', null, sub.markdown || sub.session.lastSummary || '（无内容）'))
                          : renderMarkdown(h, sub.markdown || sub.session.lastSummary || '（无内容）', makeMdOpts({ sessionId: sid, trackId: track.id })),
                      ) : null,
                    )
                  }),
                ),
              )
            }
          }

          if (selectedSessionId) {
            const s = sessions.find((x: any) => x.id === selectedSessionId)
            if (s) {
              const track = s.trackId ? tracks.find((t: any) => t.id === s.trackId) : null
              const isChildTask = Boolean(s.trackId)
              const sRep = sessionReportState?.sessionId === s.id ? sessionReportState : null
              const activeAcc = sRep?.acceptance ?? s.acceptance
              const activeMd = sRep?.markdown || s.lastSummary || ''
              const isSoloBusy = !isChildTask && (s.state === 'running' || s.state === 'starting' || s.state === 'queued' || s.state === 'pending')
              const ticket = tickets.find((x: any) => x.id === (s.ticketId || s.ticketKey))
              const ticketThreadLinks = collectTicketThreads(ticket, s, settings)
              const ticketSessionIds = Array.from(new Set([
                s.id,
                ...sessions
                  .filter((x: any) => ticket && (x.ticketId === ticket.id || x.ticketKey === ticket.id))
                  .map((x: any) => x.id),
                ...(Array.isArray(ticket?.assignments) ? ticket.assignments.map((a: any) => a?.sessionId).filter(Boolean) : []),
              ])) as string[]
              return h('div', { className: 'sa-section', style: { gap: 16 } },
                h('div', { className: 'sa-level-bar' },
                  h('button', {
                    type: 'button', className: 'sa-level-crumb',
                    onClick: () => { setSelectedSessionId(''); setSelectedTrackContent(null); setProofViewer(null); setTab('overview') },
                  }, '概览'),
                  h('span', { style: { opacity: 0.45 } }, '/'),
                  isChildTask
                    ? h('button', {
                      type: 'button', className: 'sa-level-crumb',
                      onClick: () => { setSelectedTrackId(s.trackId); setSelectedSessionId(''); setProofViewer(null) },
                    }, `Issue #${s.trackId}`)
                    : null,
                  isChildTask ? h('span', { style: { opacity: 0.45 } }, '/') : null,
                  h('span', { className: `sa-level-badge ${isChildTask ? 'task' : 'issue'}` }, isChildTask ? '子任务 · 证据钻取' : 'ISSUE · 主验收台'),
                  h('span', { className: 'sa-row-key' }, `#${s.ticketKey}`),
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm',
                    style: { marginLeft: 'auto', height: 22, padding: '0 8px', fontSize: 11 },
                    onClick: () => { setSelectedSessionId(''); setSelectedTrackContent(null); setProofViewer(null) },
                  }, '← 执行列表'),
                ),
                isChildTask ? h('div', { className: 'sa-issue-sub-banner' },
                  h('span', null, `当前在子任务详情（归属 Issue #${s.trackId}），可直接在此回复该执行会话或回答上方待澄清问题；也可返回 Issue 验收台查看综合报告。`),
                  h('button', {
                    type: 'button', className: 'sa-btn sa-btn-sm',
                    onClick: () => { setSelectedTrackId(s.trackId); setSelectedSessionId(''); setProofViewer(null) },
                  }, `← 返回 Issue #${s.trackId} 对话`),
                ) : null,
                renderIssueQuestionCards([s.id]),
                (s.state === 'failed' || s.error) ? h('div', { className: 'sa-error-box', 'data-testid': 'session-error-box' },
                  h('div', { className: 'sa-error-head' },
                    h('span', { className: 'sa-dot inline err' }),
                    h('span', null, '会话执行异常'),
                    s.errorCode ? h('span', { className: 'sa-tag err mono' }, s.errorCode) : null,
                    (s.errorAt || s.updatedAt) ? h('span', { className: 'sa-row-key', style: { marginLeft: 'auto' } }, fmtTime(s.errorAt || s.updatedAt)) : null,
                  ),
                  h('pre', { className: 'sa-error-msg' }, s.error || 'Worker 回合异常结束，请点击下方入口查看原生会话现场。'),
                  h('div', { className: 'sa-row-actions' },
                    h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', onClick: () => openNativeSession(s.id) }, '进入会话 · 看 Timeline'),
                    (s.ticketId || s.ticketKey) ? h('button', {
                      type: 'button', className: 'sa-btn sa-btn-sm',
                      onClick: () => void runRpc('ticket/retry-fresh', { ticketId: s.ticketId || s.ticketKey }, `已为 ${s.ticketId || s.ticketKey} 创建新会话重跑`),
                    }, '重建会话重跑') : null,
                    h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: () => setTab('settings') }, '模型设置'),
                  ),
                ) : null,
                h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' } },
                  h('div', { className: 'sa-row-body' },
                    h('div', { className: 'sa-row-title-line' },
                      h('span', { className: 'sa-row-key' }, `#${s.ticketKey}`),
                      h('span', { className: `sa-tag ${s.state === 'failed' ? 'err' : (s.state === 'pending' || s.pendingQuestionCount > 0 ? 'warn' : (isSessionInReviewStage(s) ? 'purple' : (s.state === 'running' || s.state === 'starting' ? 'accent' : (s.state === 'done' ? 'ok' : ''))))}` }, sessionStateLabel(s)),
                      activeAcc ? h('span', { className: `sa-verdict ${verdictClass(activeAcc.verdict)}` }, activeAcc.verdictLabel) : null,
                      s.targetMode ? h('span', { className: `sa-tag ${s.targetMode === 'new-project' ? 'purple' : (s.targetMode === 'scratch' ? 'teal' : 'accent')}` }, s.targetMode) : null,
                      s.trackId ? h('span', { className: 'sa-tag mono purple' }, s.trackId) : null,
                      s.issue ? h('span', { className: 'sa-tag mono accent' }, `${s.issue.repo}#${s.issue.iid}`) : null,
                    ),
                    renderArtifactTags(s.artifacts, 'sess-detail-' + s.id),
                    h('h2', { style: { margin: '4px 0 0', fontSize: 17 } }, s.title),
                  ),
                  h('div', { className: 'sa-row-actions' },
                    h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', onClick: () => openNativeSession(s.id) }, '进入会话 · 看 Timeline'),
                    h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc('session/request-proof', { sessionId: s.id }, `已向 #${s.ticketKey} 发送补证要求`) }, '打回补证'),
                    s.awaitingReview ? h('button', {
                      type: 'button', className: 'sa-btn sa-btn-sm',
                      onClick: async () => {
                        const res = await runRpc('session/approve', { sessionId: s.id }, `已验收 ${s.ticketKey}`)
                        if (res) returnToOverview()
                      },
                    }, '确认通过') : null,
                    s.state !== 'done' && s.state !== 'aborted'
                      ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc('session/finish', { sessionId: s.id }, `已结束 ${s.ticketKey}`) }, '结束任务')
                      : null,
                    s.state !== 'done' && s.state !== 'aborted'
                      ? h('button', { type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm', onClick: () => void runRpc('session/stop', { sessionId: s.id }, `已取消 ${s.ticketKey}`) }, '取消任务')
                      : null,
                  ),
                ),
                h('div', { className: 'sa-kv-grid' },
                  h('div', null,
                    h('span', { className: 'sa-kv-k' }, 'Ticket / Session'),
                    h('span', { className: 'sa-kv-v sa-mono', style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                      `#${ticket?.id || s.ticketKey}`,
                      ...ticketSessionIds.map((sid: string) => {
                        const sObj = sessions.find((x: any) => x.id === sid)
                        const asg = Array.isArray(ticket?.assignments) ? ticket.assignments.find((a: any) => a?.sessionId === sid) : null
                        const isChild = sObj?.ticketRole === 'worker' || asg?.role === 'worker'
                        const rolePrefix = ticketSessionIds.length > 1 ? `${isChild ? '子' : '主'} · ` : ''
                        return h('button', {
                          key: sid,
                          type: 'button',
                          className: 'sa-tag mono',
                          style: { cursor: 'pointer', border: `1px solid ${sid === s.id ? 'var(--sa-accent)' : 'var(--sa-border)'}` },
                          title: sid === s.id ? '点击复制 Session ID' : '点击切换到该会话详情',
                          onClick: () => {
                            if (sid === s.id) void copyText(sid, '已复制 Session ID')
                            else setSelectedSessionId(sid)
                          },
                        }, `${rolePrefix}${sid}`)
                      }),
                    ),
                  ),
                  h('div', { 'data-testid': 'session-threads-kv' },
                    h('span', { className: 'sa-kv-k' }, '关联 Thread'),
                    h('span', { className: 'sa-kv-v' },
                      ticketThreadLinks.length === 0
                        ? '无（聊天发起）'
                        : h('span', { className: 'sa-artifact-tags' },
                          ...ticketThreadLinks.map((th) => h('a', {
                            key: th.key,
                            href: th.url,
                            target: '_blank',
                            rel: 'noopener noreferrer',
                            className: 'sa-tag mono sa-artifact-tag',
                            title: th.label,
                          }, th.label)),
                        ),
                    ),
                  ),
                  h('div', null,
                    h('span', { className: 'sa-kv-k' }, 'Timeline 进度'),
                    h('span', { className: 'sa-kv-v' },
                      s.timeline
                        ? `${s.timeline.doneCount}/${s.timeline.totalCount}${s.timeline.treeTitle ? ` · ${s.timeline.treeTitle}` : ''}${s.timeline.activeTask ? ` · 当前：${s.timeline.activeTask}` : ''}`
                        : (s.phase || s.currentTool || '点击「进入会话」查看完整 Timeline'),
                    ),
                  ),
                  h('div', null, h('span', { className: 'sa-kv-k' }, '模型'), h('span', { className: 'sa-kv-v' }, s.modelLabel || 'default')),
                  h('div', null, h('span', { className: 'sa-kv-k' }, '轮次 / Tokens'), h('span', { className: 'sa-kv-v sa-mono' }, `${s.turns} 轮 · ${fmtTokens((s.inputTokens || 0) + (s.outputTokens || 0))} tok`)),
                  h('div', null, h('span', { className: 'sa-kv-k' }, 'Worktree'), h('span', { className: 'sa-kv-v sa-mono' }, s.worktree?.branch ? `${s.worktree.branch} (${s.worktree.state})` : '—')),
                  h('div', null, h('span', { className: 'sa-kv-k' }, '更新时间'), h('span', { className: 'sa-kv-v' }, fmtTime(s.updatedAt))),
                ),
                renderProofBox(s.id, activeAcc, () => void runRpc('session/request-proof', { sessionId: s.id }, `已向 #${s.ticketKey} 发送补证要求`)),
                s.worktree ? h('div', { className: 'sa-row-actions' },
                  h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc('worktree/inspect', { sessionId: s.id }, '已刷新 worktree 状态') }, '检查 Worktree'),
                  h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc('worktree/cleanup', { sessionId: s.id, force: false }, '已执行安全清理') }, '清理干净 Worktree'),
                  s.worktree.state === 'dirty_retained' ? h('button', { type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm', onClick: () => void runRpc('worktree/cleanup', { sessionId: s.id, force: true }, '已强制清理 Worktree') }, '强制清理') : null,
                ) : null,
                track ? h('div', { className: 'sa-section' },
                  h('div', { className: 'sa-section-head' },
                    h('h3', { className: 'sa-section-title' }, `本地 Track · ${track.id}`),
                    h('div', { className: 'sa-row-actions' },
                      h('button', {
                        type: 'button', className: 'sa-btn sa-btn-sm',
                        onClick: () => { setSelectedTrackId(track.id); setSelectedSessionId('') },
                      }, '打开 Track 总报告'),
                      h('button', {
                        type: 'button', className: 'sa-btn sa-btn-sm',
                        onClick: async () => {
                          const res = await runRpc('track/read', { trackId: track.id })
                          if (res?.content !== undefined) setSelectedTrackContent(res)
                        },
                      }, '查看 TRACK.md'),
                    ),
                  ),
                  h('div', { className: 'sa-section-sub sa-mono' }, track.trackFile),
                  selectedTrackContent?.track?.id === track.id ? h('pre', { className: 'sa-pre' }, selectedTrackContent.content) : null,
                ) : null,
                h('div', { className: 'sa-report-card' },
                  h('div', { className: 'sa-report-head' },
                    h('strong', { style: { fontSize: 13 } }, '完整报告'),
                    h('div', { className: 'sa-row-actions' },
                      h('button', { type: 'button', className: `sa-btn sa-btn-sm ${reportViewMode === 'rendered' ? 'sa-btn-primary' : ''}`, onClick: () => setReportViewMode('rendered') }, '渲染视图'),
                      h('button', { type: 'button', className: `sa-btn sa-btn-sm ${reportViewMode === 'raw' ? 'sa-btn-primary' : ''}`, onClick: () => setReportViewMode('raw') }, 'Markdown 原文'),
                      activeMd ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void copyText(activeMd, '已复制全文') }, '复制全文') : null,
                      h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', disabled: sRep?.loading, onClick: () => void loadSessionReport(s.id) }, sRep?.loading ? '读取中...' : '刷新'),
                    ),
                  ),
                  h('div', { className: 'sa-report-body' },
                    sRep?.loading && !activeMd
                      ? h('div', { className: 'sa-section-sub' }, '正在读取完整报告...')
                      : (activeMd
                        ? (reportViewMode === 'raw'
                          ? h('pre', { className: 'sa-md-pre' }, h('code', null, activeMd))
                          : renderMarkdown(h, activeMd, makeMdOpts(
                            { sessionId: s.id, trackId: s.trackId, ticketId: ticket?.id || s.ticketId },
                            {
                              onOpenProof: () => {
                                if (activeAcc?.proof?.reportPath) void openProofArtifact(s.id, activeAcc.proof.reportPath)
                              },
                            },
                          )))
                        : h('div', { className: 'sa-section-sub' }, '暂无完整报告输出。')),
                  ),
                ),
                renderQaSection([{ session: s, acceptance: activeAcc }], {
                  activeSessions: (isSoloBusy || isChildTask) && (s.state === 'running' || s.state === 'starting' || s.state === 'pending') ? [s] : [],
                  activeRequests: [],
                  summaryGenerating: false,
                }),
              )
            }
          }

          const list = sessions.filter((s: any) => {
            if (execFilter === 'active') return s.state !== 'done' && s.state !== 'aborted'
            if (execFilter === 'pending') return s.state === 'pending' || s.state === 'failed' || s.state === 'queued'
            if (execFilter === 'running') return s.state === 'running' || s.state === 'starting' || s.state === 'pending' || s.state === 'queued'
            if (execFilter === 'review') return isSessionInReviewStage(s)
            if (execFilter === 'waiting') return s.awaitingReview || s.pendingQuestionCount > 0
            return s.state === 'done' || s.state === 'aborted'
          })

          const trackViewList = tracks.map((tr: any) => {
            const linked = sessions.filter((x: any) => x.trackId === tr.id || (tr.sessionIds ?? []).includes(x.id))
            const openCount = openQuestions.filter((q: any) => linked.some((s: any) => s.id === q.sessionId)).length
            const pendingSess = linked.filter((s: any) => s.state === 'pending' || s.pendingQuestionCount > 0)
            const runningSess = linked.filter((s: any) => s.state === 'running' || s.state === 'starting' || s.state === 'queued')
            const activeSess = [...pendingSess, ...runningSess.filter((s: any) => !pendingSess.includes(s))]
            const shownSess = activeSess.length > 0
              ? activeSess
              : [...linked].sort((a: any, b: any) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 3)
            const badge = openCount > 0
              ? `待回答 ${openCount}`
              : (runningSess.length > 0
                ? `运行中 ${runningSess.length}`
                : (tr.state === 'done' ? '已关闭' : (tr.state === 'failed' ? '异常' : '待验收')))
            return { tr, linked, openCount, activeSess, shownSess, badge }
          }).sort((a: any, b: any) => {
            const pri = (x: any) => (x.openCount > 0 ? 3 : (x.activeSess.length > 0 ? 2 : (x.tr.state === 'active' ? 1 : 0)))
            const diff = pri(b) - pri(a)
            if (diff !== 0) return diff
            return (b.tr.updatedAt || 0) - (a.tr.updatedAt || 0)
          })

          return h('div', { className: 'sa-section', style: { gap: 14 } },
            h('div', { className: `sa-banner ${paused ? 'warn' : ''}` },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
                h('span', { className: `sa-dot inline ${paused ? 'warn' : 'accent'}` }),
                h('strong', null, `${paused ? '执行器已暂停' : '执行器运行中'} · ${activeSlots}/${maxSlots} 槽位`),
              ),
              paused
                ? h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', disabled: busy, onClick: () => void handleResumeAll() }, resumableCount > 0 ? `▶ 续跑 (${resumableCount})` : '恢复处理')
                : h('div', { style: { display: 'flex', gap: 6 } },
                  h('button', { type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm', disabled: busy, onClick: () => void handleHaltAll() }, '■ 停止全部'),
                  h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => setPauseModalOpen(true) }, '暂停处理'),
                ),
            ),
            h('div', { className: 'sa-pills' },
              ...[
                { id: 'active', label: '进行中' },
                { id: 'pending', label: '待处理' },
                { id: 'running', label: '执行中' },
                { id: 'review', label: '评审中' },
                { id: 'waiting', label: '等待新触发' },
                { id: 'done', label: '已结束' },
              ].map((p) => h('button', { key: p.id, type: 'button', className: `sa-pill ${execFilter === p.id ? 'active' : ''}`, onClick: () => setExecFilter(p.id) }, p.label)),
            ),
            h('div', { className: 'sa-section', style: { gap: 8 }, 'data-testid': 'issue-list' },
              h('div', { className: 'sa-section-head' },
                h('h3', { className: 'sa-section-title' }, `Issue 列表（${trackViewList.length}）`),
                h('span', { className: 'sa-section-sub' }, 'Issue 为持久业务载体，绑定主执行 session 与澄清消息流；无需等待完成即可进入交互'),
              ),
              trackViewList.length === 0
                ? h('div', { className: 'sa-quiet' }, '暂无 Issue。')
                : h('div', { className: 'sa-task-list' },
                  ...trackViewList.map(({ tr, openCount, activeSess, shownSess, badge }: any) => h('div', {
                    key: tr.id, className: 'sa-task-card tone-run', 'data-track-card': tr.id,
                    style: { cursor: 'pointer' },
                    onClick: () => { setSelectedTrackId(tr.id); setSelectedSessionId(''); setTab('execution') },
                  },
                    h('div', { className: 'sa-row-main' },
                      h('div', { className: 'sa-row-body' },
                        h('div', { className: 'sa-row-title-line' },
                          h('span', { className: 'sa-row-key' }, `#${tr.id}`),
                          h('span', { className: 'sa-row-title' }, tr.title),
                          tr.intakePolicy ? h('span', { className: 'sa-tag' }, tr.intakePolicy === 'external_triage' ? '外部分析' : (tr.intakePolicy === 'self_fix' ? '自助修复' : 'PR 归属')) : null,
                          h('span', { className: `sa-tag ${openCount > 0 ? 'warn' : (tr.state === 'done' ? 'ok' : 'accent')}` }, badge),
                          h('span', { className: 'sa-row-key', style: { marginLeft: 'auto' } }, `${activeSess.length} 个活跃 session`),
                        ),
                        renderArtifactTags(tr.artifacts, 'trk-card-' + tr.id),
                        shownSess.length === 0
                          ? h('div', { className: 'sa-row-meta' }, '暂无运行中/待回答 session（等待派单）')
                          : h('div', { className: 'sa-pills', style: { marginTop: 4 } },
                            ...shownSess.map((s: any) => h('button', {
                              key: s.id,
                              type: 'button',
                              className: `sa-issue-session-chip ${s.state === 'pending' || s.pendingQuestionCount > 0 ? 'pending' : (s.state === 'running' || s.state === 'starting' ? 'running' : '')}`,
                              'data-session-chip': s.id,
                              onClick: (e: any) => {
                                e.stopPropagation()
                                setSelectedTrackId('')
                                setSelectedSessionId(s.id)
                                setTab('execution')
                              },
                            }, `#${s.ticketKey} ${sessionStateLabel(s)} · ${s.turns || 0} 步`)),
                          ),
                      ),
                    ),
                  )),
                ),
            ),
            list.length === 0 ? h('div', { className: 'sa-quiet' }, '当前筛选下暂无工单。')
              : h('div', { className: 'sa-task-list' },
                ...list.map((s: any) => {
                  const tone = s.state === 'failed' ? 'tone-error' : (s.pendingQuestionCount > 0 ? 'tone-warn' : (isSessionInReviewStage(s) ? 'tone-review' : (s.state === 'running' || s.state === 'starting' ? 'tone-run' : 'tone-done')))
                  return h('div', { key: s.id, className: `sa-task-card ${tone}`, 'data-session-card': s.id, onClick: () => setSelectedSessionId(s.id) },
                    h('div', { className: 'sa-row-main' },
                      h('span', { className: `sa-dot ${s.state === 'failed' ? 'err' : (s.pendingQuestionCount > 0 ? 'warn' : (isSessionInReviewStage(s) ? 'accent' : (s.state === 'running' ? 'accent' : (s.state === 'done' ? 'ok' : ''))))}` }),
                      h('div', { className: 'sa-row-body' },
                        h('div', { className: 'sa-row-title-line' },
                          h('span', { className: 'sa-row-key' }, `#${s.ticketKey}`),
                          s.trackId ? h('span', { className: 'sa-tag mono purple' }, s.trackId) : null,
                          s.issue ? h('span', { className: 'sa-tag mono accent' }, `${s.issue.repo}#${s.issue.iid}`) : null,
                          h('span', { className: 'sa-row-title' }, s.title),
                          h('span', { className: isSessionInReviewStage(s) ? 'sa-tag purple' : 'sa-tag' }, sessionStateLabel(s)),
                          s.worktree?.branch ? h('span', { className: 'sa-wt-pill sa-mono' }, s.worktree.branch) : null,
                        ),
                        renderArtifactTags(s.artifacts, 'sess-card-' + s.id),
                        s.error ? h('div', { className: 'sa-row-desc', style: { color: 'var(--sa-err-fg)' } }, `${s.errorCode ? `[${s.errorCode}] ` : ''}${s.error}`) : null,
                        h('div', { className: 'sa-row-meta' },
                          `${s.timeline ? `TL ${s.timeline.doneCount}/${s.timeline.totalCount} · ` : ''}${s.id ? `${s.id} · ` : ''}${s.turns} 轮 · ${fmtTokens((s.inputTokens || 0) + (s.outputTokens || 0))} tok · ${fmtTime(s.updatedAt)}`,
                        ),
                      ),
                    ),
                    h('div', { className: 'sa-row-actions', onClick: (e: any) => e.stopPropagation() },
                      s.state !== 'done' && s.state !== 'aborted' ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-sm',
                        onClick: () => void runRpc('session/finish', { sessionId: s.id }, `已结束 ${s.ticketKey}`),
                      }, '结束') : null,
                      s.state !== 'done' && s.state !== 'aborted' ? h('button', {
                        type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm',
                        onClick: () => void runRpc('session/stop', { sessionId: s.id }, `已取消 ${s.ticketKey}`),
                      }, '取消') : null,
                      h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: () => openNativeSession(s.id) }, '打开会话'),
                    ),
                  )
                }),
              ),
          )
        }

        const renderSettings = () => {
          const d = draftSettings ?? settings
          const setField = (k: string, v: unknown) => setDraftSettings((prev: any) => ({ ...(prev ?? settings), [k]: v }))

          const renderModelRow = (label: string, provKey: string, modelKey: string, effortKey: string) => {
            const pObj = llmCatalog.find((p: any) => p.id === d[provKey])
            const mObj = pObj?.models?.find((m: any) => m.id === d[modelKey])
            const efforts = mObj?.efforts ?? []
            return h('div', { className: 'sa-field' },
              h('div', { className: 'sa-field-info' },
                h('div', { className: 'sa-field-label' }, label),
                h('div', { className: 'sa-field-hint' }, 'Provider / 模型 / Thinking Level'),
              ),
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                h('select', { className: 'sa-select', value: d[provKey] || '', onChange: (e: any) => { const np = e.target.value; const fm = llmCatalog.find((x: any) => x.id === np)?.models?.[0]; setDraftSettings((prev: any) => ({ ...(prev ?? settings), [provKey]: np, [modelKey]: fm?.id ?? '', [effortKey]: fm?.defaultEffort ?? '' })) } },
                  h('option', { value: '' }, '跟随宿主默认'),
                  ...llmCatalog.map((p: any) => h('option', { key: p.id, value: p.id }, p.name || p.id)),
                ),
                h('select', { className: 'sa-select', value: d[modelKey] || '', onChange: (e: any) => setField(modelKey, e.target.value) },
                  h('option', { value: '' }, '跟随宿主默认'),
                  ...(pObj?.models ?? []).map((m: any) => h('option', { key: m.id, value: m.id }, m.name || m.id)),
                ),
                h('select', { className: 'sa-select', value: d[effortKey] || '', onChange: (e: any) => setField(effortKey, e.target.value) },
                  h('option', { value: '' }, '默认 Thinking'),
                  ...efforts.map((ef: any) => h('option', { key: ef.id, value: ef.id }, ef.name || ef.id)),
                ),
              ),
            )
          }

          return h('div', { className: 'sa-section', style: { gap: 14 } },
            h('div', { className: 'sa-subtabs' },
              ...[
                { id: 'source', label: '来源（GitHub / GitLab）' },
                { id: 'eval', label: '评估与模型' },
                { id: 'exec', label: '执行与沙箱' },
                { id: 'decision', label: 'Decision 与遥测' },
                { id: 'notify', label: '通知与部署' },
              ].map((st) => h('button', { key: st.id, type: 'button', className: `sa-subtab ${settingsSub === st.id ? 'active' : ''}`, onClick: () => setSettingsSub(st.id) }, st.label)),
            ),

            settingsSub === 'source' ? renderSource() : null,

            settingsSub === 'eval' ? h('div', { className: 'sa-section' },
              renderModelRow('Router 模型', 'routerProvider', 'routerModel', 'routerEffort'),
              renderModelRow('Worker 直连模型（关闭 Orchestrator 时生效）', 'workerProvider', 'workerModel', 'workerEffort'),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, '默认 Orchestrator 组合'),
                  h('div', { className: 'sa-field-hint' }, '开启 dsh-orchestrator 时使用'),
                ),
                h('select', { className: 'sa-select', value: d.defaultOrchestratorCombo || 'orchestrator', onChange: (e: any) => setField('defaultOrchestratorCombo', e.target.value) },
                  ...orchestratorCombos.map((c: any) => h('option', { key: c.id, value: c.id }, c.name || c.id)),
                ),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, 'Router 预筛超时（秒）'),
                  h('div', { className: 'sa-field-hint' }, '超时后直接升级给人工拍板，避免提问丢失。'),
                ),
                h('input', {
                  type: 'number', min: 2, max: 120, className: 'sa-input sa-inline-num',
                  value: Math.round((d.routerTriageTimeoutMs ?? 15000) / 1000),
                  onChange: (e: any) => setField('routerTriageTimeoutMs', Math.max(2, Number(e.target.value)) * 1000),
                }),
              ),
            ) : null,

            settingsSub === 'exec' ? h('div', { className: 'sa-section' },
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, '全局最大并发 Worker'),
                  h('div', { className: 'sa-field-hint' }, '默认 10（1–64）'),
                ),
                h('input', { type: 'number', min: 1, max: 64, className: 'sa-input sa-inline-num', value: d.maxConcurrentWorkers ?? 10, onChange: (e: any) => setField('maxConcurrentWorkers', Number(e.target.value)) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, '单 Ticket 最大并行 Session 数'),
                  h('div', { className: 'sa-field-hint' }, '默认 4（1–32）。控制单个 Ticket 内 Lead 拆分并行子 Worker Session 的并发上限（同时受全局并发限制）。'),
                ),
                h('input', { type: 'number', min: 1, max: 32, className: 'sa-input sa-inline-num', 'data-testid': 'setting-max-concurrent-sessions-per-ticket', value: d.maxConcurrentSessionsPerTicket ?? 4, onChange: (e: any) => setField('maxConcurrentSessionsPerTicket', Math.max(1, Math.min(32, Number(e.target.value) || 4))) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, '单 Ticket 最大排队 Session 数'),
                  h('div', { className: 'sa-field-hint' }, '默认 100（0–1000）。超出并发上限的子会话按 FIFO 惰性排队（不提前建 worktree）；超出排队上限返回 ticket_session_queue_full。'),
                ),
                h('input', { type: 'number', min: 0, max: 1000, className: 'sa-input sa-inline-num', 'data-testid': 'setting-max-queued-sessions-per-ticket', value: d.maxQueuedSessionsPerTicket ?? 100, onChange: (e: any) => setField('maxQueuedSessionsPerTicket', Math.max(0, Math.min(1000, Number(e.target.value) || 0))) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, '远端 Ticket 最大并发运行数'),
                  h('div', { className: 'sa-field-hint' }, '默认 5。只计算正在运行 Worker turn 的远端 Ticket；等待用户判断（ask/ready）不占名额，聊天来源不占该配额。'),
                ),
                h('input', { type: 'number', min: 1, max: 64, className: 'sa-input sa-inline-num', 'data-testid': 'setting-max-concurrent-remote', value: d.maxConcurrentRemoteTickets ?? 5, onChange: (e: any) => setField('maxConcurrentRemoteTickets', Math.max(1, Number(e.target.value) || 5)) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, '远端准入排队上限'),
                  h('div', { className: 'sa-field-hint' }, '默认 50。超出记为 remote_queue_full 并拦截（零 LLM 消耗），可在“来源 → 已过滤的触发”里放行或清理。'),
                ),
                h('input', { type: 'number', min: 0, max: 1000, className: 'sa-input sa-inline-num', value: d.maxRemoteIntakeQueue ?? 50, onChange: (e: any) => setField('maxRemoteIntakeQueue', Math.max(0, Number(e.target.value) || 0)) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, '远端 Ticket 每小时启动上限'),
                  h('div', { className: 'sa-field-hint' }, '默认 30（0 = 不限）。防低速持续刷单。'),
                ),
                h('input', { type: 'number', min: 0, max: 1000, className: 'sa-input sa-inline-num', value: d.maxRemoteTicketStartsPerHour ?? 30, onChange: (e: any) => setField('maxRemoteTicketStartsPerHour', Math.max(0, Number(e.target.value) || 0)) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, '页面上下文感知 attach（方案 A）'),
                  h('div', { className: 'sa-field-hint' }, '默认开启：正在查看某 Ticket 时，延续性消息优先挂到该 Ticket；明显无关的新需求仍新建。关闭后只按显式引用保守 attach。'),
                ),
                h('button', { type: 'button', role: 'switch', 'aria-checked': d.routerContextAwareAttach !== false, 'data-testid': 'setting-router-context-aware', className: `sa-switch ${d.routerContextAwareAttach !== false ? 'on' : ''}`, onClick: () => setField('routerContextAwareAttach', d.routerContextAwareAttach === false) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, '聊天来源自动创建远端台账 Issue'),
                  h('div', { className: 'sa-field-hint' }, '默认关闭。仅当用户明确要求时，才为聊天来源的 Ticket 创建远端 Issue（非完成条件）。'),
                ),
                h('button', { type: 'button', role: 'switch', 'aria-checked': Boolean(d.syncLocalTicketsToRemoteIssue), className: `sa-switch ${d.syncLocalTicketsToRemoteIssue ? 'on' : ''}`, onClick: () => setField('syncLocalTicketsToRemoteIssue', !d.syncLocalTicketsToRemoteIssue) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, '待决问题同步到关联远端 Issue'),
                  h('div', { className: 'sa-field-hint' }, '默认开启（不受旧评论通知开关影响）：每次 ask_user 在关联远端 Issue 发一条带 ask marker 的评论，收到回答后原地更新为 ✅，并刷新同一张状态卡。'),
                ),
                h('button', { type: 'button', role: 'switch', 'aria-checked': d.syncDecisionRequestsToRemote !== false, 'data-testid': 'setting-sync-decision-remote', className: `sa-switch ${d.syncDecisionRequestsToRemote !== false ? 'on' : ''}`, onClick: () => setField('syncDecisionRequestsToRemote', d.syncDecisionRequestsToRemote === false) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, 'Ticket 完成后自动关闭远端 Issue'),
                  h('div', { className: 'sa-field-hint' }, '默认关闭。开启后，Ticket 完成（ready 且全部自有 PR 结束）时通过 Outbox 关闭其远端 Issue。'),
                ),
                h('button', { type: 'button', role: 'switch', 'aria-checked': Boolean(d.autoCloseRemoteIssueOnComplete), className: `sa-switch ${d.autoCloseRemoteIssueOnComplete ? 'on' : ''}`, onClick: () => setField('autoCloseRemoteIssueOnComplete', !d.autoCloseRemoteIssueOnComplete) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' }, h('div', { className: 'sa-field-label' }, '新 Worker 默认启用 Git Worktree 隔离')),
                h('button', { type: 'button', className: `sa-switch ${d.defaultWorktreeIsolation !== false ? 'on' : ''}`, onClick: () => setField('defaultWorktreeIsolation', d.defaultWorktreeIsolation === false) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, 'Worktree 统一放置目录'),
                  h('div', { className: 'sa-field-hint' }, '指定目录后，新建 Worktree 统一放在该目录下；支持 ~ 和全角 ～ 开头，保存前可预览解析后的绝对路径'),
                ),
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-end', maxWidth: '100%' } },
                  h('input', {
                    className: 'sa-input', style: { width: 280 },
                    'data-testid': 'worktree-root-input',
                    placeholder: '留空则放在各仓库的 .superagent-worktrees/',
                    value: d.worktreeRoot || '',
                    onChange: (e: any) => {
                      setField('worktreeRoot', e.target.value)
                      setWorktreeRootPreview(null)
                      setWorktreeRootError('')
                    },
                    onBlur: (e: any) => { void previewWorktreeRoot(e.target.value) },
                  }),
                  worktreeRootPreview ? h('div', {
                    className: 'sa-field-hint',
                    'data-testid': 'worktree-root-resolved',
                    style: {
                      textAlign: 'right',
                      wordBreak: 'break-all',
                      ...(worktreeRootPreview.ok ? {} : { color: 'var(--sa-err-fg)' }),
                    },
                  }, !worktreeRootPreview.ok
                    ? `${worktreeRootPreview.path ? `解析路径：${worktreeRootPreview.path} · ` : ''}${worktreeRootPreview.error || '路径不可用'}`
                    : `${worktreeRootPreview.path ? `解析路径：${worktreeRootPreview.path}` : '解析路径：未设置'}${worktreeRootPreview.path ? (worktreeRootPreview.exists ? '（目录已存在）' : (worktreeRootPreview.needsCreate ? '（目录尚不存在，保存时将询问是否创建）' : '')) : ''}`) : null,
                  worktreeRootError ? h('div', {
                    className: 'sa-field-hint',
                    'data-testid': 'worktree-root-error',
                    style: { color: 'var(--sa-err-fg)', textAlign: 'right', wordBreak: 'break-all' },
                  }, worktreeRootError) : null,
                  h('div', {
                    className: 'sa-field-hint',
                    'data-testid': 'worktree-root-active',
                    style: { textAlign: 'right', wordBreak: 'break-all' },
                  }, `当前生效：${settings.worktreeRoot || '未设置（各仓库 .superagent-worktrees/）'}`),
                ),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, 'Worktree 定时清理（天）'),
                  h('div', { className: 'sa-field-hint' }, '任务结束后不再使用的保留 Worktree 超过该天数自动清理（默认 14 天）'),
                ),
                h('input', {
                  type: 'number', min: 1, max: 365, className: 'sa-input sa-inline-num',
                  value: d.worktreeRetentionDays ?? 14,
                  onChange: (e: any) => setField('worktreeRetentionDays', Math.max(1, Number(e.target.value) || 14)),
                }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, 'Worktree 最大保留数量'),
                  h('div', { className: 'sa-field-hint' }, '超出数量上限时，按最久未使用顺序自动清理已结束任务的 Worktree（默认 200 个）'),
                ),
                h('input', {
                  type: 'number', min: 1, max: 2000, className: 'sa-input sa-inline-num',
                  value: d.worktreeMaxCount ?? 200,
                  onChange: (e: any) => setField('worktreeMaxCount', Math.max(1, Number(e.target.value) || 200)),
                }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' },
                  h('div', { className: 'sa-field-label' }, 'Worktree 追踪与清理'),
                  h('div', { className: 'sa-field-hint' }, `活跃 ${worktrees.filter((w: any) => w.state === 'active').length} · 保留 ${worktrees.filter((w: any) => w.state === 'dirty_retained').length} · 已清理 ${worktrees.filter((w: any) => w.state === 'cleaned').length}`),
                ),
                h('button', {
                  type: 'button', className: 'sa-btn sa-btn-sm',
                  onClick: async () => {
                    const res = await runRpc('worktree/gc', {})
                    if (res?.result) showToast(`已清理 ${res.result.totalCleaned} 个 Worktree（剩余活跃 ${res.result.remainingActive} / 保留 ${res.result.remainingRetained}）`)
                  },
                }, '立即清理 Worktree'),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' }, h('div', { className: 'sa-field-label' }, '本地 Track 根目录')),
                h('input', { className: 'sa-input', style: { width: 280 }, value: d.tracksDir || '', onChange: (e: any) => setField('tracksDir', e.target.value) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' }, h('div', { className: 'sa-field-label' }, '新建空白项目根目录')),
                h('input', { className: 'sa-input', style: { width: 280 }, value: d.newProjectRoot || '', onChange: (e: any) => setField('newProjectRoot', e.target.value) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' }, h('div', { className: 'sa-field-label' }, '临时沙箱根目录')),
                h('input', { className: 'sa-input', style: { width: 280 }, value: d.scratchRoot || '', onChange: (e: any) => setField('scratchRoot', e.target.value) }),
              ),
              h('div', { className: 'sa-field sa-field-stack' },
                h('div', { className: 'sa-field-label' }, 'Workspace 名册'),
                h('div', { className: 'sa-row-actions' },
                  h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc('workspace/import', {}, '已导入 DSH Workspace') }, '导入 DSH 现有 Workspace'),
                ),
                h('table', { className: 'sa-table' },
                  h('thead', null, h('tr', null, h('th', null, '名称'), h('th', null, '目录'), h('th', null, 'Worktree'), h('th', null, '并发'), h('th', null, '操作'))),
                  h('tbody', null, ...workspaces.map((ws: any) => h('tr', { key: ws.id },
                    h('td', null, ws.name),
                    h('td', { className: 'sa-mono' }, ws.cwd),
                    h('td', null, h('button', {
                      type: 'button', className: `sa-btn sa-btn-sm ${ws.worktreeIsolation !== false ? 'sa-btn-primary' : ''}`,
                      onClick: () => void runRpc('workspace/upsert', { ...ws, worktreeIsolation: ws.worktreeIsolation === false }),
                    }, ws.worktreeIsolation !== false ? 'ON' : 'OFF')),
                    h('td', null, h('input', {
                      type: 'number', min: 1, max: 64, className: 'sa-input sa-inline-num',
                      value: ws.maxConcurrency,
                      onChange: (e: any) => void runRpc('workspace/upsert', { ...ws, maxConcurrency: Number(e.target.value) }),
                    })),
                    h('td', null, h('button', { type: 'button', className: 'sa-btn sa-btn-danger sa-btn-sm', onClick: () => void runRpc('workspace/remove', { id: ws.id }, '已移除') }, '移除')),
                  ))),
                ),
              ),
            ) : null,

            settingsSub === 'decision' ? (() => {
              const pid = DECISION_PROVIDER_OPTIONS.some((o: any) => o.id === d.decisionProvider) ? d.decisionProvider : 'opencode-go'
              const providerOpt = DECISION_PROVIDER_OPTIONS.find((o: any) => o.id === pid) ?? DECISION_PROVIDER_OPTIONS[0]
              const isCustom = pid === 'custom'
              const keyStatus = snap?.decisionKeyStatus?.[pid]
              const health = snap?.decisionHealth
              const healthLabel = DECISION_PROVIDER_OPTIONS.find((o: any) => o.id === health?.provider)?.label ?? health?.provider ?? '—'
              const missingKey = Boolean(d.decisionEnabled) && providerOpt.requiresKey && !keyStatus?.configured
              const keyHint = keyStatus?.source === 'saved'
                ? `已保存：${keyStatus.mask}（掩码显示，不回显明文）`
                : (keyStatus?.source === 'env'
                  ? `已使用环境变量 ${providerOpt.keyEnv}：${keyStatus.mask}`
                  : (keyStatus?.source === 'credential'
                    ? `已使用 DSH 凭据 ${providerOpt.keyEnv}：${keyStatus.mask}`
                    : (keyStatus?.source === 'keychain'
                      ? `已使用本机钥匙串 ${providerOpt.keyEnv || providerOpt.label}：${keyStatus.mask}`
                      : (providerOpt.keyEnv ? `未配置 API Key（可保存 Key 或设置环境变量 ${providerOpt.keyEnv}）` : '未配置 API Key（本地网关可留空）'))))
              const selectProvider = (opt: any) => {
                if (pid === 'custom') {
                  customDecisionDraftRef.current = {
                    baseUrl: d.decisionBaseUrl || '',
                    model: d.decisionModel || '',
                    protocol: d.decisionProtocol || 'openai',
                  }
                }
                setDecisionTestMsg('')
                setDecisionKeyDraft('')
                if (opt.id === 'custom') {
                  const draft = customDecisionDraftRef.current
                  setDraftSettings((prev: any) => ({
                    ...(prev ?? settings),
                    decisionProvider: opt.id,
                    decisionBackend: 'systemone',
                    decisionBaseUrl: draft.baseUrl || '',
                    decisionModel: draft.model || '',
                    decisionProtocol: draft.protocol || 'openai',
                  }))
                  return
                }
                setDraftSettings((prev: any) => ({
                  ...(prev ?? settings),
                  decisionProvider: opt.id,
                  decisionBackend: 'systemone',
                  decisionBaseUrl: opt.endpoint,
                  decisionModel: opt.defaultModel,
                  decisionProtocol: opt.protocol,
                }))
              }
              const updateBaseUrl = (value: string) => {
                if (isCustom) customDecisionDraftRef.current.baseUrl = value
                setField('decisionBaseUrl', value)
              }
              const updateModel = (value: string) => {
                if (isCustom) customDecisionDraftRef.current.model = value
                setField('decisionModel', value)
              }
              const updateProtocol = (value: string) => {
                if (isCustom) customDecisionDraftRef.current.protocol = value
                setField('decisionProtocol', value)
              }
              const modelHint = pid === 'opencode-go'
                ? '默认 jev-1.14；也可选择 gemini-decision-1（仅 opencode go 支持）'
                : (pid === 'typesafe'
                  ? '默认 jev-1.13.0（TypeSafe 官方直连）'
                  : (pid === 'openrouter'
                    ? '默认 typesafe/jev-1.13，可填 OpenRouter 上的 Jev 模型 ID'
                    : 'OpenAI 兼容接口的模型 ID'))
              const baseUrlHint = providerOpt.endpoint
                ? `预设默认值 ${providerOpt.endpoint}；SystemOne 直接请求，OpenAI 兼容自动拼接 /chat/completions`
                : '填写 OpenAI 兼容服务的 Base URL（如 https://api.openai.com/v1）；SystemOne 协议则直接请求该地址'
              return h('div', { className: 'sa-section' },
                h('div', { className: 'sa-field' },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, '启用 Decision 快速决策层'),
                    h('div', { className: 'sa-field-hint' }, '从下方 4 个提供方中选择；未配置 Key 或调用失败时严格 Fail-Open，不影响人工与宿主 LLM 流程。'),
                  ),
                  h('button', { type: 'button', className: `sa-switch ${d.decisionEnabled ? 'on' : ''}`, onClick: () => setField('decisionEnabled', !d.decisionEnabled) }),
                ),
                h('div', { className: 'sa-field' },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, '当前运行状态'),
                    h('div', { className: 'sa-field-hint', 'data-testid': 'decision-health' },
                      `提供方 ${healthLabel} · 模型 ${health?.model ?? '—'} · 调用 ${health?.calls ?? 0} · 失败 ${health?.failures ?? 0} · 平均延迟 ${health?.avgLatencyMs ?? 0} ms`),
                    missingKey ? h('div', { className: 'sa-tag warn', 'data-testid': 'decision-missing-key-warning' }, `未配置 ${providerOpt.label} 的 API Key，启用后将自动降级跳过 Decision 调用`) : null,
                  ),
                ),
                h('div', { className: 'sa-field' },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, 'Decision 提供方'),
                    h('div', { className: 'sa-field-hint' }, '仅支持以下 4 个提供方；点击后预填默认参数，保存后生效。'),
                  ),
                  h('div', { className: 'sa-seg', 'data-testid': 'decision-provider-seg' },
                    ...DECISION_PROVIDER_OPTIONS.map((opt: any) => h('button', {
                      key: opt.id,
                      type: 'button',
                      'data-provider': opt.id,
                      'aria-pressed': pid === opt.id,
                      className: `sa-seg-opt ${pid === opt.id ? 'active' : ''}`,
                      onClick: () => selectProvider(opt),
                    }, opt.label)),
                  ),
                ),
                isCustom ? h('div', { className: 'sa-field' },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, '接口协议'),
                    h('div', { className: 'sa-field-hint' }, '默认 OpenAI 兼容；需要直连 SystemOne 决策模型时可切换 SystemOne 决策协议。'),
                  ),
                  h('select', { className: 'sa-select', 'data-testid': 'decision-protocol-select', value: d.decisionProtocol || 'openai', onChange: (e: any) => updateProtocol(e.target.value) },
                    h('option', { value: 'openai' }, 'OpenAI 兼容（/chat/completions）'),
                    h('option', { value: 'systemone' }, 'SystemOne 决策协议'),
                  ),
                ) : null,
                h('div', { className: 'sa-field' },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, 'Base URL'),
                    h('div', { className: 'sa-field-hint' }, baseUrlHint),
                  ),
                  h('input', {
                    className: 'sa-input',
                    'data-testid': 'decision-baseurl-input',
                    style: { width: 340 },
                    placeholder: providerOpt.endpoint || 'https://api.openai.com/v1',
                    value: d.decisionBaseUrl || '',
                    onChange: (e: any) => updateBaseUrl(e.target.value),
                  }),
                ),
                h('div', { className: 'sa-field' },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, 'Model'),
                    h('div', { className: 'sa-field-hint' }, modelHint),
                  ),
                  h('input', {
                    className: 'sa-input',
                    'data-testid': 'decision-model-input',
                    style: { width: 260 },
                    placeholder: providerOpt.defaultModel || '模型 ID（如 typesafe/jev-1.13）',
                    value: d.decisionModel || '',
                    onChange: (e: any) => updateModel(e.target.value),
                  }),
                ),
                h('div', { className: 'sa-field' },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, isCustom ? 'API Key（可选，本地网关可留空）' : 'API Key'),
                    h('div', { className: 'sa-field-hint', 'data-testid': 'decision-key-status' }, keyHint),
                  ),
                  h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                    h('input', {
                      type: 'password',
                      className: 'sa-input',
                      'data-testid': 'decision-apikey-input',
                      autoComplete: 'off',
                      style: { width: 220 },
                      placeholder: '输入新 Key（留空保持不变）',
                      value: decisionKeyDraft,
                      onChange: (e: any) => setDecisionKeyDraft(e.target.value),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'sa-btn sa-btn-primary sa-btn-sm',
                      disabled: !decisionKeyDraft.trim() || busy,
                      onClick: async () => {
                        const res = await runRpc('decision/key/set', { provider: pid, apiKey: decisionKeyDraft }, 'Decision API Key 已保存')
                        if (res) {
                          setDecisionKeyDraft('')
                          setDecisionTestMsg('')
                        }
                      },
                    }, '保存 Key'),
                    keyStatus?.source === 'saved' ? h('button', {
                      type: 'button',
                      className: 'sa-btn sa-btn-danger sa-btn-sm',
                      onClick: async () => {
                        const res = await runRpc('decision/key/set', { provider: pid, apiKey: '' }, '已清除已保存 Key')
                        if (res) setDecisionTestMsg('')
                      },
                    }, '清除') : null,
                    h('button', {
                      type: 'button',
                      className: 'sa-btn sa-btn-sm',
                      disabled: busy,
                      onClick: async () => {
                        setDecisionTestMsg('检测中…')
                        if (decisionKeyDraft.trim()) {
                          const saved = await runRpc('decision/key/set', { provider: pid, apiKey: decisionKeyDraft })
                          if (!saved) {
                            setDecisionTestMsg('保存 API Key 失败')
                            return
                          }
                          setDecisionKeyDraft('')
                        }
                        if (settingsDirty) await saveDraftSettings()
                        const res = await runRpc('decision/test', {})
                        const r = res?.result
                        setDecisionTestMsg(r?.ok
                          ? `连接成功：${DECISION_PROVIDER_OPTIONS.find((o: any) => o.id === r.provider)?.label ?? r.provider} · ${r.model} (${r.latencyMs} ms)`
                          : `连接失败：${r?.error ?? 'unknown'}`)
                      },
                    }, '测试连接'),
                  ),
                ),
                decisionTestMsg ? h('div', { className: 'sa-section-sub', 'data-testid': 'decision-test-msg', style: { paddingLeft: 6 } }, decisionTestMsg) : null,
                h('div', { className: 'sa-field' },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, '超时阈值（秒）'),
                    h('div', { className: 'sa-field-hint' }, '单次 Decision 调用总预算（1–30 秒）'),
                  ),
                  h('input', {
                    type: 'number', min: 1, max: 30, className: 'sa-input sa-inline-num',
                    value: Math.round((d.decisionTimeoutMs ?? 3000) / 1000),
                    onChange: (e: any) => setField('decisionTimeoutMs', Math.max(1, Number(e.target.value)) * 1000),
                  }),
                ),
                h('div', { className: 'sa-field' },
                  h('div', { className: 'sa-field-info' },
                    h('div', { className: 'sa-field-label' }, 'Thinking Level'),
                    h('div', { className: 'sa-field-hint' }, '仅对支持 reasoning 的模型生效'),
                  ),
                  h('select', { className: 'sa-select', value: d.decisionEffort || '', onChange: (e: any) => setField('decisionEffort', e.target.value) },
                    h('option', { value: '' }, '默认 Thinking'),
                    h('option', { value: 'low' }, 'low'),
                    h('option', { value: 'medium' }, 'medium'),
                    h('option', { value: 'high' }, 'high'),
                  ),
                ),
                h('div', { className: 'sa-section-sub', style: { paddingLeft: 6 } }, '配置保存至 <stateDir>/settings.json；API Key 单独保存至 <stateDir>/decision-keys.json（权限 0600，界面仅显示掩码）。'),
                h('div', { className: 'sa-field' },
                  h('div', { className: 'sa-field-info' }, h('div', { className: 'sa-field-label' }, '遥测与导出')),
                  h('div', { className: 'sa-row-actions' },
                    h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: async () => { const m = await runRpc('metrics', { windowDays: 7 }); if (m) setMetrics(m) } }, '刷新 7 天指标'),
                    h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void runRpc('metrics/export', { windowDays: 7, format: 'jsonl' }, '已生成 JSONL 导出') }, '导出 JSONL'),
                  ),
                ),
                metrics ? h('pre', { className: 'sa-pre' }, JSON.stringify({ attention: metrics.attention, execution: metrics.execution }, null, 2)) : null,
              )
            })() : null,

            settingsSub === 'notify' ? h('div', { className: 'sa-section' },
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' }, h('div', { className: 'sa-field-label' }, '通知触发范围')),
                h('div', { className: 'sa-seg' },
                  ...[
                    { id: 'attention_only', label: '仅需我处理' },
                    { id: 'with_done', label: '含任务完成' },
                    { id: 'mute', label: '静音' },
                  ].map((m) => h('button', { key: m.id, type: 'button', className: `sa-seg-opt ${(d.notifyScope ?? 'with_done') === m.id ? 'active' : ''}`, onClick: () => setField('notifyScope', m.id) }, m.label)),
                ),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' }, h('div', { className: 'sa-field-label' }, '桌面系统通知（macOS Notification）')),
                h('button', { type: 'button', className: `sa-switch ${d.notifyDesktop !== false ? 'on' : ''}`, onClick: () => setField('notifyDesktop', d.notifyDesktop === false) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' }, h('div', { className: 'sa-field-label' }, 'GitLab Issue 完成自动回评')),
                h('button', { type: 'button', className: `sa-switch ${d.notifyGitlabComment !== false ? 'on' : ''}`, onClick: () => setField('notifyGitlabComment', d.notifyGitlabComment === false) }),
              ),
              h('div', { className: 'sa-field' },
                h('div', { className: 'sa-field-info' }, h('div', { className: 'sa-field-label' }, '临时沙箱自动保留天数')),
                h('input', { type: 'number', min: 1, max: 90, className: 'sa-input sa-inline-num', value: d.scratchRetentionDays ?? 7, onChange: (e: any) => setField('scratchRetentionDays', Number(e.target.value)) }),
              ),
            ) : null,
          )
        }

        // Global search results
        const sq = searchQuery.trim().toLowerCase()
        const searchHits = sq ? [
          ...sessions.filter((s: any) => `${s.ticketKey} ${s.title} ${s.issue?.repo ?? ''} ${s.trackId ?? ''}`.toLowerCase().includes(sq))
            .slice(0, 6).map((s: any) => ({ label: `#${s.ticketKey} ${s.title}`, sub: s.state, onClick: () => { setSelectedTrackId(''); setSelectedSessionId(s.id); setTab('execution'); setSearchQuery('') } })),
          ...tracks.filter((t: any) => `${t.id} ${t.title} ${t.repos.join(' ')}`.toLowerCase().includes(sq))
            .slice(0, 4).map((t: any) => ({ label: `${t.id} ${t.title}`, sub: '本地 Track', onClick: () => { setSelectedTrackId(t.id); setSelectedSessionId(''); setTab('execution'); setSearchQuery('') } })),
        ] : []

        const loadPct = Math.min(100, Math.round((activeSlots / Math.max(1, maxSlots)) * 100))
        const versionBtnStatus = versionChecking ? 'checking' : (versionCheck?.status || 'idle')
        const versionBtnTitle = versionBtnStatus === 'update-available' && versionCheck?.targetVersion
          ? `发现新版本 v${versionCheck.targetVersion}（当前 v${versionCheck.installed || '未知'}），点击跳转到插件详情页更新`
          : versionBtnStatus === 'up-to-date'
            ? `当前已是最新版本（v${versionCheck?.installed || '未知'}）`
            : versionBtnStatus === 'error'
              ? `上次检查失败：${versionCheck?.message || ''}，点击重试`
              : '手动检查 @aiwayds/dsh-superagent 是否有新版本'

        return h('div', {
          ref: rootRef,
          className: 'sa-root',
          'data-tab': tab,
          style: { '--sa-content-width': '100%', '--sa-handle-y': handlePointerY } as any,
          onClick: () => { if (modelPicker) setModelPicker(''); if (repoPickerOpen) setRepoPickerOpen(false); if (remoteOpen) setRemoteOpen(false); if (localOpen) setLocalOpen(false) },
        },
          h('header', { className: 'sa-topbar' },
            h('div', { className: 'sa-topbar-inner' },
              h('div', { className: 'sa-topbar-row1' },
                h('div', { className: 'sa-topbar-left' },
                  h('div', { className: 'sa-brand' }, SuperAgentIcon(), PANEL_LABEL),
                ),
                h('div', { className: 'sa-topbar-right sa-no-drag' },
                  h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', onClick: openNewDemand }, '+ 新需求'),
                  h('div', { className: 'sa-search-wrap' },
                    h('input', { className: 'sa-search-input', placeholder: '搜索工单 / Track / Issue', value: searchQuery, onChange: (e: any) => setSearchQuery(e.target.value) }),
                    sq ? h('div', { className: 'sa-search-pop' },
                      searchHits.length === 0 ? h('div', { className: 'sa-quiet' }, '无匹配项')
                        : searchHits.map((hit: any, idx: number) => h('button', { key: idx, type: 'button', className: 'sa-search-item', onClick: hit.onClick },
                          h('span', null, hit.label), h('span', { className: 'sa-tag' }, hit.sub),
                        )),
                    ) : null,
                  ),
                  h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => setGlossaryOpen(true) }, '术语表'),
                  h('button', {
                    type: 'button',
                    className: 'sa-btn sa-btn-sm sa-version-check-btn',
                    'data-testid': 'version-check-update',
                    'data-check-status': versionBtnStatus,
                    ...(versionCheck?.installed ? { 'data-current-version': versionCheck.installed } : {}),
                    ...(versionCheck?.targetVersion ? { 'data-target-version': versionCheck.targetVersion } : {}),
                    ...(versionCheck?.message ? { 'data-check-error': versionCheck.message } : {}),
                    ...(typeof versionCheck?.pageVerified === 'boolean' ? { 'data-page-verified': String(versionCheck.pageVerified) } : {}),
                    disabled: versionChecking,
                    title: versionBtnTitle,
                    onClick: () => { void handleVersionCheckUpdate() },
                  },
                    versionChecking ? '检查更新中…' : '新版本检查和更新',
                    versionBtnStatus === 'update-available' && versionCheck?.targetVersion
                      ? h('span', { className: 'sa-version-new-badge' }, `v${versionCheck.targetVersion}`)
                      : null,
                  ),
                ),
              ),
              h('nav', { className: 'sa-tab-tags', role: 'tablist', 'aria-label': 'SuperAgent 分页' },
                ...[
                  { id: 'overview', label: '概览', badge: attentionCount },
                  { id: 'source', label: '来源' },
                  { id: 'trigger', label: '触发' },
                  { id: 'eval', label: '评估' },
                  { id: 'execution', label: '执行' },
                  { id: 'settings', label: '设置' },
                ].map((t) => h('button', {
                  key: t.id,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': tab === t.id,
                  'data-tab': t.id,
                  className: `sa-tab-tag ${tab === t.id ? 'active' : ''}`,
                  onClick: () => { setTab(t.id); setSelectedSessionId(''); setModelPicker(''); setRepoPickerOpen(false) },
                },
                  h('span', { className: 'sa-tab-tag-dot' }),
                  t.label,
                  t.badge ? h('span', { className: 'sa-count' }, t.badge) : null,
                )),
              ),
            ),
          ),

          h('div', { className: 'sa-body' },
            showWidthHandles ? h('div', {
              className: 'sa-width-handle',
              'data-side': 'left',
              'data-dragging': draggingWidth ? 'true' : 'false',
              title: '拖动调整页面宽度，双击恢复默认',
              onPointerDown: startWidthDrag,
              onDoubleClick: resetWidthDefault,
            }) : null,
            showWidthHandles ? h('div', {
              className: 'sa-width-handle',
              'data-side': 'right',
              'data-dragging': draggingWidth ? 'true' : 'false',
              title: '拖动调整页面宽度，双击恢复默认',
              onPointerDown: startWidthDrag,
              onDoubleClick: resetWidthDefault,
            }) : null,

            draggingWidth ? h('div', { className: 'sa-width-badge' }, `${effectiveWidth}px · 双击恢复默认`) : null,

            h('div', { className: 'sa-scroll', style: (tab === 'execution' && (selectedTrackId || selectedSessionId)) ? { paddingBottom: 180 } : undefined },
              h('div', { className: 'sa-shell' },
                error ? h('div', { className: 'sa-banner warn' }, `连接异常：${error}`, h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => void refresh() }, '重试')) : null,
                tab === 'overview' ? renderOverview()
                  : (tab === 'source' ? renderSource()
                    : (tab === 'trigger' ? renderTrigger()
                      : (tab === 'eval' ? renderEval()
                        : (tab === 'execution' ? renderExecution() : renderSettings())))),
              ),
            ),

            tab === 'overview'
              ? renderComposerDock()
              : (tab === 'execution' && (selectedTrackId || selectedSessionId) ? renderIssueComposerDock() : null),

            tab === 'settings' && settingsDirty ? h('div', { className: 'sa-savebar' },
              h('span', { className: 'sa-dot inline warn' }),
              h('span', null, '有未保存的更改'),
              h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: () => setDraftSettings({ ...settings }) }, '放弃'),
              h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', onClick: () => void saveDraftSettings() }, '保存'),
            ) : null,

            toast ? h('div', { className: 'sa-toast' }, toast) : null,
          ),

          h('footer', { className: 'sa-statusbar' },
            h('div', { className: 'sa-sb-inner' },
              h('div', { className: 'sa-sb-group' },
                h('button', { type: 'button', className: 'sa-sb-btn', onClick: () => setTab('execution') },
                  h('span', { className: `sa-dot inline ${paused ? 'warn' : 'accent'}` }),
                  paused ? '执行器已暂停' : '执行器运行中',
                  h('span', { className: 'sa-sb-num' }, `${activeSlots}/${maxSlots}`),
                  h('span', { className: 'sa-sb-bar' }, h('span', { className: 'sa-sb-fill', style: { width: `${loadPct}%` } })),
                ),
                h('span', null, `GitLab ${settings.gitlabEnabled ? `${settings.gitlabPollIntervalSec ?? 30}s` : '本地模式'}`),
              ),
              h('div', { className: 'sa-sb-group' },
                h('span', { style: { color: 'var(--sa-muted)' } }, '24h'),
                h('button', { type: 'button', className: 'sa-sb-btn', onClick: () => setTab('trigger') }, h('span', { className: 'sa-sb-num' }, requests.length), '触发'),
                h('button', { type: 'button', className: 'sa-sb-btn', onClick: () => setTab('eval') }, h('span', { className: 'sa-sb-num' }, evals.length), '评估'),
                h('button', { type: 'button', className: 'sa-sb-btn', onClick: () => { setExecFilter('active'); setTab('execution') } }, h('span', { className: 'sa-sb-num' }, sessions.filter((s: any) => s.state !== 'done' && s.state !== 'aborted').length), '活跃'),
                h('button', { type: 'button', className: 'sa-sb-btn', onClick: () => setTab('source') }, h('span', { className: 'sa-sb-num' }, gitlabFiltered.length + githubFiltered.length), '过滤'),
              ),
            ),
          ),

          glossaryOpen ? h('div', { className: 'sa-modal-bd', onClick: () => setGlossaryOpen(false) },
            h('div', { className: 'sa-modal', onClick: (e: any) => e.stopPropagation() },
              h('div', { className: 'sa-section-head' },
                h('h3', { className: 'sa-section-title' }, '术语表与颜色语义'),
                h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => setGlossaryOpen(false) }, '关闭'),
              ),
              h('div', { className: 'sa-row-desc' }, '• 本地 Track（~/.dsh/superagent/tracks/）：单仓、跨仓、全新项目、临时沙箱的统一本地真相源，不依赖外部 GitLab Epic。'),
              h('div', { className: 'sa-row-desc' }, '• 卡片底色：琥珀 = 待确认仓库 / 待回答；浅红 = 受阻；浅绿 = 待验收；浅蓝 = 执行中；冷灰 = 已完成。'),
              h('div', { className: 'sa-row-desc' }, '• 输入框底色：默认冰蓝；新建空白项目 = 薰衣草紫；临时沙箱 = 青绿；对接待办时自动切换为对应任务色。'),
            ),
          ) : null,

          pauseModalOpen ? h('div', { className: 'sa-modal-bd', onClick: () => setPauseModalOpen(false) },
            h('div', { className: 'sa-modal', style: { width: 'min(420px, 100%)' }, onClick: (e: any) => e.stopPropagation() },
              h('h3', { className: 'sa-section-title' }, '暂停执行器处理？'),
              h('div', { className: 'sa-row-desc' }, '暂停后新需求会保留在队列中，不会分配新槽位；运行中的会话继续执行不受影响。'),
              h('div', { className: 'sa-row-actions', style: { justifyContent: 'flex-end' } },
                h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => setPauseModalOpen(false) }, '取消'),
                h('button', { type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm', onClick: () => { setPauseModalOpen(false); void runRpc('config/update', { paused: true }, '已暂停执行器') } }, '确认暂停'),
              ),
            ),
          ) : null,

          worktreeConfirmModal ? h('div', {
            className: 'sa-modal-bd',
            'data-testid': 'worktree-root-confirm-modal',
            onClick: cancelWorktreeRootCreation,
          },
            h('div', { className: 'sa-modal', style: { width: 'min(480px, 100%)' }, onClick: (e: any) => e.stopPropagation() },
              h('h3', { className: 'sa-section-title' }, '创建 Worktree 目录？'),
              h('div', { className: 'sa-row-desc' }, '以下目录尚不存在，需要创建后才能作为统一 Worktree 目录：'),
              h('div', {
                className: 'sa-mono',
                'data-testid': 'worktree-root-confirm-path',
                style: { wordBreak: 'break-all', margin: '8px 0' },
              }, worktreeConfirmModal.path),
              h('div', { className: 'sa-row-desc' }, '确认后会自动创建该目录（含必要的父目录）并保存设置；取消则不会创建目录，也不会保存该路径。'),
              h('div', { className: 'sa-row-actions', style: { justifyContent: 'flex-end' } },
                h('button', {
                  type: 'button',
                  'data-testid': 'worktree-root-cancel',
                  className: 'sa-btn sa-btn-sm',
                  onClick: cancelWorktreeRootCreation,
                }, '取消'),
                h('button', {
                  type: 'button',
                  'data-testid': 'worktree-root-create',
                  className: 'sa-btn sa-btn-primary sa-btn-sm',
                  disabled: busy,
                  onClick: () => { void saveDraftSettings({ worktreeRoot: worktreeConfirmModal.path, createWorktreeRoot: true }) },
                }, '创建并保存'),
              ),
            ),
          ) : null,

          artifactPreview ? h('div', {
            className: 'sa-modal-bd',
            'data-testid': 'artifact-preview-modal',
            onClick: () => setArtifactPreview(null),
          },
          h('div', {
            className: `sa-preview-modal${artifactPreview.kind === 'html' && !artifactPreview.loading && !artifactPreview.error ? ' is-wide' : ''}`,
            onClick: (e: any) => e.stopPropagation(),
          },
          h('div', { className: 'sa-preview-head' },
            h('div', { className: 'sa-preview-title-wrap' },
              h('div', { className: 'sa-preview-title-line' },
                Array.isArray(artifactPreview.history) && artifactPreview.history.length > 0 ? h('button', {
                  type: 'button',
                  className: 'sa-btn sa-btn-ghost sa-btn-sm',
                  'data-testid': 'artifact-preview-back',
                  onClick: () => setArtifactPreview((prev: any) => {
                    if (!prev || !Array.isArray(prev.history) || prev.history.length === 0) return prev
                    const nextHistory = prev.history.slice(0, -1)
                    const restored = prev.history[prev.history.length - 1]
                    return { ...restored, history: nextHistory }
                  }),
                }, '← 返回') : null,
                h('span', { style: { fontSize: 14 } },
                  artifactPreview.kind === 'html' ? '🌐'
                    : (artifactPreview.kind === 'image' ? '🖼'
                      : (artifactPreview.kind === 'markdown' ? '📝' : '📄')),
                ),
                h('span', { className: 'sa-md-file-badge' },
                  artifactPreview.kind === 'html' ? 'HTML'
                    : (artifactPreview.kind === 'image' ? '图片'
                      : (artifactPreview.kind === 'markdown' ? 'MD'
                        : (artifactPreview.kind === 'binary' ? '文件' : '文本'))),
                ),
                h('strong', { style: { fontSize: 13.5, wordBreak: 'break-all' } }, artifactPreview.name || hrefDisplayName(artifactPreview.filePath || '')),
                artifactPreview.sizeBytes !== undefined ? h('span', { className: 'sa-section-sub sa-mono', style: { fontSize: 11 } }, fmtBytes(artifactPreview.sizeBytes)) : null,
                artifactPreview.truncated ? h('span', { className: 'sa-tag warn' }, '已截断') : null,
              ),
              h('div', { className: 'sa-preview-path', title: artifactPreview.resolvedPath || artifactPreview.filePath }, artifactPreview.resolvedPath || artifactPreview.filePath),
            ),
            h('div', { className: 'sa-row-actions', style: { flexWrap: 'wrap' } },
              artifactPreview.kind === 'html' && !artifactPreview.loading && !artifactPreview.error ? h('div', { className: 'sa-mode-seg' },
                h('button', {
                  type: 'button',
                  className: `sa-mode-btn ${artifactPreview.viewMode !== 'source' ? 'active' : ''}`,
                  'data-testid': 'artifact-preview-mode-preview',
                  onClick: () => setArtifactPreview((prev: any) => prev ? { ...prev, viewMode: 'preview' } : prev),
                }, '交互预览'),
                h('button', {
                  type: 'button',
                  className: `sa-mode-btn ${artifactPreview.viewMode === 'source' ? 'active' : ''}`,
                  'data-testid': 'artifact-preview-mode-source',
                  onClick: () => setArtifactPreview((prev: any) => prev ? { ...prev, viewMode: 'source' } : prev),
                }, '源码'),
              ) : null,
              artifactPreview.kind === 'markdown' && !artifactPreview.loading && !artifactPreview.error ? h('div', { className: 'sa-mode-seg' },
                h('button', {
                  type: 'button',
                  className: `sa-mode-btn ${artifactPreview.viewMode !== 'source' ? 'active' : ''}`,
                  'data-testid': 'artifact-preview-mode-preview',
                  onClick: () => setArtifactPreview((prev: any) => prev ? { ...prev, viewMode: 'preview' } : prev),
                }, '渲染视图'),
                h('button', {
                  type: 'button',
                  className: `sa-mode-btn ${artifactPreview.viewMode === 'source' ? 'active' : ''}`,
                  'data-testid': 'artifact-preview-mode-source',
                  onClick: () => setArtifactPreview((prev: any) => prev ? { ...prev, viewMode: 'source' } : prev),
                }, '原文'),
              ) : null,
              artifactPreview.kind === 'image' && !artifactPreview.loading && !artifactPreview.error ? h('button', {
                type: 'button',
                className: 'sa-btn sa-btn-sm',
                'data-testid': 'artifact-preview-zoom-toggle',
                onClick: () => setArtifactPreview((prev: any) => prev ? { ...prev, zoomFull: !prev.zoomFull } : prev),
              }, artifactPreview.zoomFull ? '适应窗口' : '原始大小') : null,
              typeof artifactPreview.content === 'string' && !artifactPreview.loading && !artifactPreview.error ? h('button', {
                type: 'button',
                className: 'sa-btn sa-btn-sm',
                onClick: () => void copyText(artifactPreview.content, '已复制内容'),
              }, '复制内容') : null,
              (artifactPreview.resolvedPath || artifactPreview.filePath) ? h('button', {
                type: 'button',
                className: 'sa-btn sa-btn-sm',
                onClick: () => void copyText(artifactPreview.resolvedPath || artifactPreview.filePath, '已复制路径'),
              }, '复制路径') : null,
              artifactPreview.isRemote
                ? h('a', {
                  href: artifactPreview.filePath,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  className: 'sa-btn sa-btn-primary sa-btn-sm',
                }, '新标签打开')
                : h('button', {
                  type: 'button',
                  className: 'sa-btn sa-btn-primary sa-btn-sm',
                  'data-testid': 'artifact-preview-open-external',
                  onClick: () => void openArtifactExternal(artifactPreview.resolvedPath || artifactPreview.filePath, artifactPreview.ctx),
                }, artifactPreview.kind === 'html' ? '在浏览器打开' : '在系统中打开'),
              h('button', {
                type: 'button',
                className: 'sa-btn sa-btn-ghost sa-btn-sm',
                'data-testid': 'artifact-preview-close',
                onClick: () => setArtifactPreview(null),
              }, '关闭'),
            ),
          ),
          h('div', {
            className: `sa-preview-body${artifactPreview.kind === 'html' && artifactPreview.viewMode !== 'source' && !artifactPreview.loading && !artifactPreview.error ? ' is-iframe' : (artifactPreview.kind === 'image' && !artifactPreview.loading && !artifactPreview.error ? ' is-image' : '')}`,
          },
          artifactPreview.loading
            ? h('div', { className: 'sa-section-sub' }, '正在读取文件内容…')
            : (artifactPreview.error
              ? h('div', { className: 'sa-md-img-error' },
                h('div', null, `无法预览文件：${artifactPreview.error}`),
                h('div', { className: 'sa-md-img-error-path' }, artifactPreview.filePath),
                h('div', { className: 'sa-row-actions' },
                  !artifactPreview.isRemote ? h('button', {
                    type: 'button', className: 'sa-btn sa-btn-sm',
                    onClick: () => void openArtifactExternal(artifactPreview.filePath, artifactPreview.ctx),
                  }, '在系统中打开') : null,
                  h('button', { type: 'button', className: 'sa-btn sa-btn-ghost sa-btn-sm', onClick: () => setArtifactPreview(null) }, '关闭'),
                ),
              )
              : (artifactPreview.kind === 'html'
                ? (artifactPreview.viewMode === 'source'
                  ? h('pre', { className: 'sa-md-pre sa-preview-code' }, h('code', null, artifactPreview.content || ''))
                  : h('iframe', {
                    'data-testid': 'artifact-preview-iframe',
                    className: 'sa-preview-iframe',
                    title: artifactPreview.name || 'HTML 预览',
                    sandbox: 'allow-scripts allow-forms allow-modals allow-popups',
                    srcDoc: artifactPreview.content || '',
                  }))
                : (artifactPreview.kind === 'image'
                  ? h('img', {
                    'data-testid': 'artifact-preview-img',
                    src: artifactPreview.dataUrl,
                    alt: artifactPreview.alt || artifactPreview.name,
                    className: `sa-preview-img${artifactPreview.zoomFull ? ' is-full' : ''}`,
                    onClick: () => setArtifactPreview((prev: any) => prev ? { ...prev, zoomFull: !prev.zoomFull } : prev),
                  })
                  : (artifactPreview.kind === 'markdown'
                    ? (artifactPreview.viewMode === 'source'
                      ? h('pre', { className: 'sa-md-pre sa-preview-code' }, h('code', null, artifactPreview.content || ''))
                      : renderMarkdown(
                        h,
                        artifactPreview.content || '',
                        makeMdOpts(
                          { ...(artifactPreview.ctx || {}), baseDir: pathDirname(artifactPreview.resolvedPath || artifactPreview.filePath || '') },
                          { pushHistory: true },
                        ),
                      ))
                    : (artifactPreview.kind === 'binary'
                      ? h('div', { className: 'sa-preview-binary' },
                        h('div', { style: { fontSize: 32 } }, '📄'),
                        h('strong', { style: { color: 'var(--sa-fg)' } }, artifactPreview.name),
                        h('div', { className: 'sa-mono', style: { fontSize: 12 } }, `${fmtBytes(artifactPreview.sizeBytes)}${artifactPreview.mimeType ? ` · ${artifactPreview.mimeType}` : ''}`),
                        h('div', { className: 'sa-section-sub' }, '此文件类型为二进制格式，暂不支持内嵌文本预览。'),
                        h('button', {
                          type: 'button', className: 'sa-btn sa-btn-primary sa-btn-sm',
                          onClick: () => void openArtifactExternal(artifactPreview.resolvedPath || artifactPreview.filePath, artifactPreview.ctx),
                        }, '在系统中打开'),
                      )
                      : h('pre', { className: 'sa-md-pre sa-preview-code' }, h('code', null, artifactPreview.content || ''))))))),
          ),
          ),
          ) : null,
        )
      }

      return {
        name: 'dsh-superagent-client',
        inject: ['slots', 'connection'],
        apply(ctx: any) {
          const getUiWorkspace = () => ctx.get?.('uiWorkspace')
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PANEL_ID }, () =>
              h(SuperAgentDashboard, { uiWorkspace: getUiWorkspace(), getUiWorkspace, getService: (name: string) => ctx.get?.(name), connection: ctx.connection }),
            ),
          )
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register({
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: PANEL_ORDER,
              label: PANEL_LABEL,
            }, SuperAgentIcon),
          )
        },
      }
    },
  })
})()
