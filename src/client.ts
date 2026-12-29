/**
 * Browser client entry for `@aiwayds/dsh-superagent`.
 *
 * Design language: aligned with `@aiwayds/dsh-orchestrator@1.22.0`
 * (Fjord Teal + Cool Nordic Slate, light & dark modes).
 * - Light canvas `#F4F6F8` / surface `#FFFFFF` / recessed `#EAEFF3` / hairline `#D5DDE4`
 * - Dark canvas `#121417` / surface `#181C20` / recessed `#1E2429` / hairline `#2A3238`
 * - Fjord Teal accent `#0C5B66` (light) / `#74C7D0` (dark)
 * - Semantic tones strictly for live status & P0/P1 attention gates
 * - Uniform 1.5px stroke geometric SVG icons (zero emoji chrome; custom HandRaisedIcon)
 * - Tabular numerals for counters, tokens, latency, and percentages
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

  const loader = (globalThis as any).__ModuleLoader__
  if (!loader) return

  const STYLE_ID = 'dsh-superagent-styles'

  const CSS = `
    .sa-root {
      display: flex; flex-direction: column; height: 100%; width: 100%; overflow: hidden;
      font-family: "SF Pro Text", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", "Segoe UI", sans-serif;
      font-size: 13.5px; line-height: 1.55; letter-spacing: 0.01em; box-sizing: border-box;
      -webkit-font-smoothing: antialiased;
      --sa-mono: "SF Mono", ui-monospace, "JetBrains Mono", Menlo, Consolas, "Liberation Mono", monospace;
      --sa-ease: cubic-bezier(0.2, 0, 0, 1);
      --sa-r-sm: 4px; --sa-r-md: 6px; --sa-r-lg: 8px; --sa-r-card: 10px; --sa-r-pill: 999px;
      --sa-bg: #F4F6F8; --sa-surface: #FFFFFF; --sa-surface-2: #EAEFF3; --sa-surface-hover: #E2E8EE;
      --sa-border: #D5DDE4; --sa-border-strong: #7F8F9C;
      --sa-fg: #14212B; --sa-fg-2: #3E4E5B; --sa-muted: #566673;
      --sa-accent: #0C5B66; --sa-accent-hover: #094A53; --sa-accent-fg: #FFFFFF; --sa-accent-soft: #DDEEF0;
      --sa-ok-bg: #E2F1E9; --sa-ok-fg: #196A43;
      --sa-warn-bg: #FBF0DC; --sa-warn-fg: #7E4A0D;
      --sa-err-bg: #F8E5E7; --sa-err-fg: #A1242E;
      --sa-focus: #0C5B66;
      background: var(--sa-bg); color: var(--sa-fg);
    }
    body[data-ds-dark-theme] .sa-root,
    .sa-root.sa-dark {
      --sa-bg: #121417; --sa-surface: #181C20; --sa-surface-2: #1E2429; --sa-surface-hover: #252C33;
      --sa-border: #2A3238; --sa-border-strong: #5F6E79;
      --sa-fg: #E8EEF2; --sa-fg-2: #B7C3CB; --sa-muted: #93A2AD;
      --sa-accent: #74C7D0; --sa-accent-hover: #8ED4DB; --sa-accent-fg: #0A1B1E; --sa-accent-soft: #1B2E33;
      --sa-ok-bg: #14261C; --sa-ok-fg: #6FCB95;
      --sa-warn-bg: #2A2115; --sa-warn-fg: #E3AD63;
      --sa-err-bg: #2F1A1E; --sa-err-fg: #F08A92;
      --sa-focus: #74C7D0;
      background: var(--sa-bg); color: var(--sa-fg);
    }
    .sa-root *, .sa-root *::before, .sa-root *::after { box-sizing: border-box; }
    .sa-mono { font-family: var(--sa-mono); font-variant-numeric: tabular-nums; }
    .sa-num { font-variant-numeric: tabular-nums; }

    /* Top header bar — tabs on left next to SuperAgent with divider; right side stays open drag region */
    .sa-topbar {
      display: flex; align-items: center; justify-content: flex-start; gap: 12px;
      min-height: max(52px, var(--dsh-frame-top-clearance, 52px));
      padding: 0 22px; border-bottom: 1px solid var(--sa-border); background: var(--sa-surface);
      flex-shrink: 0; flex-wrap: nowrap; overflow-x: auto;
      -webkit-app-region: drag; user-select: none;
    }
    .sa-topbar button, .sa-topbar a, .sa-topbar nav, .sa-topbar input, .sa-topbar select, .sa-topbar .sa-no-drag {
      -webkit-app-region: no-drag;
    }
    .sa-brand-group { display: flex; align-items: center; gap: 14px; min-width: 0; flex-wrap: wrap; }
    .sa-brand {
      display: inline-flex; align-items: center; gap: 8px;
      font-weight: 600; font-size: 14.5px; letter-spacing: -0.01em; color: var(--sa-fg); white-space: nowrap;
    }
    .sa-brand-mark {
      display: inline-flex; align-items: center; justify-content: center; color: var(--sa-accent);
    }
    .sa-divider-v { width: 1px; height: 16px; background: var(--sa-border); flex-shrink: 0; }
    .sa-status-strip {
      display: flex; align-items: center; gap: 9px; flex-wrap: wrap;
      font-size: 12px; color: var(--sa-fg-2); font-variant-numeric: tabular-nums;
    }
    .sa-status-sep { color: var(--sa-muted); user-select: none; }
    .sa-status-inline {
      display: inline-flex; align-items: center; gap: 6px;
      font-size: 12px; font-weight: 500; color: var(--sa-fg-2);
      white-space: nowrap; flex-shrink: 0; font-variant-numeric: tabular-nums;
    }
    .sa-status-inline.ok { color: var(--sa-ok-fg); }
    .sa-status-inline.warn { color: var(--sa-warn-fg); }
    .sa-status-inline.err { color: var(--sa-err-fg); }
    .sa-status-inline.accent { color: var(--sa-accent); }
    .sa-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--sa-muted); flex-shrink: 0; }
    .sa-dot.ok { background: var(--sa-ok-fg); }
    .sa-dot.warn { background: var(--sa-warn-fg); }
    .sa-dot.err { background: var(--sa-err-fg); }
    .sa-dot.accent { background: var(--sa-accent); }

    .sa-badge {
      display: inline-flex; align-items: center; gap: 5px;
      height: 22px; padding: 0 8px; border-radius: var(--sa-r-pill); font-size: 11px; font-weight: 500;
      letter-spacing: 0.01em; border: 1px solid var(--sa-border);
      background: var(--sa-surface-2); color: var(--sa-fg-2);
      font-variant-numeric: tabular-nums; white-space: nowrap;
      transition: background 150ms var(--sa-ease), border-color 150ms var(--sa-ease), color 150ms var(--sa-ease);
    }
    .sa-badge.ok { background: var(--sa-ok-bg); color: var(--sa-ok-fg); border-color: color-mix(in srgb, var(--sa-ok-fg) 30%, transparent); }
    .sa-badge.warn { background: var(--sa-warn-bg); color: var(--sa-warn-fg); border-color: color-mix(in srgb, var(--sa-warn-fg) 35%, transparent); }
    .sa-badge.err { background: var(--sa-err-bg); color: var(--sa-err-fg); border-color: color-mix(in srgb, var(--sa-err-fg) 30%, transparent); }
    .sa-badge.accent { background: var(--sa-accent-soft); color: var(--sa-accent); border-color: color-mix(in srgb, var(--sa-accent) 28%, transparent); }
    button.sa-badge { cursor: pointer; font-family: inherit; }
    button.sa-badge:hover { opacity: 0.88; }

    @keyframes saRing {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.80; }
    }
    .sa-pulse { animation: saRing 2.2s ease-in-out infinite; }

    /* Navigation tabs — crisp underline matching dsh-orchestrator */
    .sa-tabs {
      display: inline-flex; align-items: center; gap: 4px;
      height: max(52px, var(--dsh-frame-top-clearance, 52px));
    }
    .sa-tab {
      position: relative; border: none; border-bottom: 2px solid transparent;
      background: transparent; color: var(--sa-fg-2);
      font-family: inherit; font-size: 13px; font-weight: 500;
      height: 100%; padding: 0 12px; cursor: pointer;
      display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
      transition: color 150ms var(--sa-ease), border-color 150ms var(--sa-ease);
    }
    .sa-tab:hover:not(.active) { color: var(--sa-fg); }
    .sa-tab.active {
      color: var(--sa-accent); font-weight: 600; border-bottom-color: var(--sa-accent);
    }
    .sa-tab:focus-visible, .sa-btn:focus-visible, .sa-opt-btn:focus-visible, .sa-switch:focus-visible,
    .sa-input:focus-visible, .sa-select:focus-visible, .sa-textarea:focus-visible,
    .sa-seg-opt:focus-visible, .sa-config-nav-btn:focus-visible {
      outline: 2px solid var(--sa-focus); outline-offset: 2px;
    }
    .sa-count {
      font-family: var(--sa-mono); font-size: 10.5px; font-weight: 600;
      padding: 0 6px; border-radius: var(--sa-r-pill); line-height: 1.55;
      background: var(--sa-err-bg); color: var(--sa-err-fg);
      border: 1px solid color-mix(in srgb, var(--sa-err-fg) 30%, transparent);
    }

    /* Main body */
    .sa-body { flex: 1; min-height: 0; overflow: hidden; display: flex; flex-direction: column; background: var(--sa-bg); }
    .sa-flow-wrap {
      position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden;
    }
    .sa-links-svg {
      position: absolute; inset: 0; width: 100%; height: 100%;
      pointer-events: none; z-index: 3; overflow: visible;
    }
    @keyframes saFlowDash {
      from { stroke-dashoffset: 24; }
      to { stroke-dashoffset: 0; }
    }
    .sa-edge-flow {
      stroke-dasharray: 6 6;
      animation: saFlowDash 0.9s linear infinite;
    }
    .sa-edge-attn {
      stroke-dasharray: 4 4;
      animation: saFlowDash 1.4s linear infinite;
    }
    .sa-flow {
      position: relative; z-index: 1;
      flex: 1; min-height: 0; display: grid;
      grid-template-columns: minmax(248px, 0.92fr) minmax(290px, 1.08fr) minmax(330px, 1.32fr);
      gap: 1px; background: var(--sa-border); overflow: hidden;
    }
    @media (max-width: 980px) {
      .sa-flow { grid-template-columns: 1fr; overflow-y: auto; }
      .sa-col { min-height: 240px; }
      .sa-links-svg { display: none; }
    }
    .sa-col {
      display: flex; flex-direction: column; min-height: 0;
      background: var(--sa-bg); overflow: hidden;
    }
    .sa-col-hd {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      height: 44px; padding: 0 18px; border-bottom: 1px solid var(--sa-border);
      background: var(--sa-surface); flex-shrink: 0; position: relative; z-index: 4;
    }
    .sa-col-title {
      display: inline-flex; align-items: center; gap: 8px;
      font-size: 12.5px; font-weight: 600; letter-spacing: 0.01em; color: var(--sa-fg);
    }
    .sa-step-num {
      font-family: var(--sa-mono); font-size: 11px; color: var(--sa-muted);
    }
    .sa-col-scroll {
      flex: 1; overflow-y: auto; padding: 12px 16px;
      display: flex; flex-direction: column; gap: 8px; background: var(--sa-bg);
    }

    /* Cards — compact slogan + status layout; click opens full detail drawer */
    .sa-card {
      flex-shrink: 0; position: relative; z-index: 2;
      border: 1px solid var(--sa-border); background: var(--sa-surface);
      border-radius: var(--sa-r-card); padding: 10px 12px;
      transition: border-color 150ms var(--sa-ease), background 150ms var(--sa-ease), opacity 150ms var(--sa-ease);
      cursor: pointer;
    }
    .sa-card-compact { padding: 9px 12px; }
    .sa-card:hover { border-color: var(--sa-border-strong); }
    .sa-card.selected {
      border-color: var(--sa-accent);
      box-shadow: inset 0 0 0 1px var(--sa-accent);
      background: color-mix(in srgb, var(--sa-accent-soft) 45%, var(--sa-surface));
    }
    .sa-card.dimmed { opacity: 0.34; }
    .sa-card.attention { border-color: var(--sa-border); border-left: 3px solid var(--sa-warn-fg); }
    .sa-card.attention.p0 { border-left: 3px solid var(--sa-err-fg); }
    .sa-card-hd {
      display: flex; align-items: center; justify-content: space-between;
      gap: 8px; margin-bottom: 4px;
    }
    .sa-card-title {
      font-weight: 600; font-size: 12.5px; color: var(--sa-fg);
      display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1;
      letter-spacing: -0.01em;
    }
    .sa-ellipsis {
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
    }
    .sa-card-body { font-size: 12px; color: var(--sa-fg-2); margin: 3px 0 6px; word-break: break-word; line-height: 1.5; }
    .sa-card-sub {
      font-size: 11.5px; color: var(--sa-muted);
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      line-height: 1.4;
    }
    .sa-card-meta {
      font-size: 11px; color: var(--sa-muted);
      display: flex; align-items: center; gap: 6px; flex-wrap: nowrap;
      font-variant-numeric: tabular-nums; min-width: 0;
    }
    .sa-card-meta-wrap { flex-wrap: wrap; }
    .sa-card-meta-item { display: inline-flex; align-items: center; gap: 3px; white-space: nowrap; }
    .sa-card-foot {
      display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 2px;
    }
    .sa-note-line {
      margin-top: 6px; padding-top: 5px; border-top: 1px solid var(--sa-border);
      font-size: 11px; color: var(--sa-accent); font-weight: 500;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .sa-mini-btn {
      appearance: none; border: 1px solid var(--sa-border); background: var(--sa-surface-2);
      color: var(--sa-fg-2); border-radius: var(--sa-r-sm); height: 22px; padding: 0 7px;
      font-family: inherit; font-size: 11px; font-weight: 500; cursor: pointer;
      display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; flex-shrink: 0;
      transition: background 140ms var(--sa-ease), color 140ms var(--sa-ease), border-color 140ms var(--sa-ease);
    }
    .sa-mini-btn:hover { border-color: var(--sa-border-strong); color: var(--sa-fg); background: var(--sa-surface-hover); }
    .sa-mini-btn.accent { color: var(--sa-accent); border-color: color-mix(in srgb, var(--sa-accent) 30%, transparent); background: var(--sa-accent-soft); }
    .sa-mini-btn.danger { color: var(--sa-err-fg); border-color: color-mix(in srgb, var(--sa-err-fg) 30%, transparent); background: var(--sa-err-bg); }
    .sa-inline-num { width: 64px; height: 28px; padding: 0 7px; font-size: 12px; text-align: center; }
    .sa-ticket-pill {
      display: inline-flex; align-items: center; padding: 0 5px; height: 17px;
      border-radius: var(--sa-r-sm); background: var(--sa-surface-2);
      border: 1px solid var(--sa-border); color: var(--sa-fg-2);
      font-family: var(--sa-mono); font-size: 10px; font-weight: 600;
      letter-spacing: 0.01em; flex-shrink: 0; line-height: 1;
    }
    .sa-wt-pill {
      display: inline-flex; align-items: center; padding: 0 5px; height: 17px;
      border-radius: var(--sa-r-sm); font-family: var(--sa-mono); font-size: 10px; font-weight: 500;
      background: var(--sa-accent-soft); color: var(--sa-accent);
      border: 1px solid color-mix(in srgb, var(--sa-accent) 26%, transparent);
      flex-shrink: 0; line-height: 1;
    }
    .sa-wt-pill.warn {
      background: var(--sa-warn-bg); color: var(--sa-warn-fg);
      border-color: color-mix(in srgb, var(--sa-warn-fg) 35%, transparent);
    }
    .sa-wt-pill.muted {
      background: var(--sa-surface-2); color: var(--sa-muted); border-color: var(--sa-border);
    }
    .sa-pin-bar {
      display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px;
      border-radius: var(--sa-r-pill); background: var(--sa-accent-soft); color: var(--sa-accent);
      border: 1px solid color-mix(in srgb, var(--sa-accent) 30%, transparent);
      font-size: 11.5px; font-weight: 500; margin-bottom: 6px;
    }
    .sa-pin-x {
      appearance: none; border: none; background: transparent; color: var(--sa-accent);
      cursor: pointer; font-size: 12px; padding: 0 2px; line-height: 1; font-family: inherit;
    }
    .sa-clarify-row { display: flex; gap: 5px; flex-wrap: wrap; margin-top: 6px; }
    .sa-tag-list { display: flex; gap: 4px; flex-wrap: wrap; }

    /* Detail slide-over drawer */
    .sa-drawer-backdrop {
      position: fixed; inset: 0; z-index: 30;
      background: rgba(12, 18, 24, 0.24);
      display: flex; justify-content: flex-end;
    }
    body[data-ds-dark-theme] .sa-drawer-backdrop,
    .sa-root.sa-dark .sa-drawer-backdrop {
      background: rgba(0, 0, 0, 0.45);
    }
    .sa-drawer {
      width: min(460px, 92vw); height: 100%;
      background: var(--sa-surface); border-left: 1px solid var(--sa-border);
      display: flex; flex-direction: column; overflow: hidden;
      box-shadow: -8px 0 28px rgba(12, 18, 24, 0.12);
    }
    .sa-drawer-hd {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 14px 18px; border-bottom: 1px solid var(--sa-border); flex-shrink: 0;
    }
    .sa-drawer-title {
      font-size: 14px; font-weight: 600; color: var(--sa-fg);
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .sa-drawer-body {
      flex: 1; overflow-y: auto; padding: 16px 18px;
      display: flex; flex-direction: column; gap: 14px;
    }
    .sa-drawer-block {
      display: flex; flex-direction: column; gap: 6px;
      padding: 11px 13px; border-radius: var(--sa-r-lg);
      background: var(--sa-surface-2); border: 1px solid var(--sa-border);
    }
    .sa-drawer-label {
      font-size: 11px; font-weight: 600; color: var(--sa-muted); letter-spacing: 0.02em;
    }
    .sa-drawer-text {
      font-size: 12.5px; color: var(--sa-fg); line-height: 1.6;
      white-space: pre-wrap; word-break: break-word;
    }

    /* Workspace group — matches dsh-orchestrator S.section */
    .sa-ws-group {
      flex-shrink: 0;
      border: 1px solid var(--sa-border); border-radius: var(--sa-r-card);
      background: var(--sa-surface-2); overflow: hidden;
    }
    .sa-ws-hd {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 10px 14px; font-weight: 600; font-size: 12.5px;
      border-bottom: 1px solid var(--sa-border); color: var(--sa-fg);
    }
    .sa-ws-name { display: inline-flex; align-items: center; gap: 6px; color: var(--sa-fg); }
    .sa-ws-sessions { display: flex; flex-direction: column; gap: 8px; padding: 10px; }

    /* Hand raised icon */
    .sa-hand-badge {
      display: inline-flex; align-items: center; justify-content: center;
      width: 22px; height: 22px; border-radius: var(--sa-r-pill);
      background: var(--sa-err-bg); color: var(--sa-err-fg);
      border: 1px solid color-mix(in srgb, var(--sa-err-fg) 28%, transparent); flex-shrink: 0;
    }

    /* Buttons — 6px radius matching dsh-orchestrator S.primary / S.button */
    .sa-btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      height: 34px; border: 1px solid var(--sa-border); background: var(--sa-surface); color: var(--sa-fg);
      border-radius: var(--sa-r-md); padding: 0 13px; font-family: inherit;
      font-size: 12.5px; font-weight: 500; cursor: pointer; white-space: nowrap;
      transition: background 150ms var(--sa-ease), border-color 150ms var(--sa-ease), color 150ms var(--sa-ease);
    }
    .sa-btn:hover:not(:disabled) { background: var(--sa-surface-2); border-color: var(--sa-border-strong); }
    .sa-btn.primary { background: var(--sa-accent); color: var(--sa-accent-fg); border-color: var(--sa-accent); font-weight: 500; }
    .sa-btn.primary:hover:not(:disabled) { background: var(--sa-accent-hover); border-color: var(--sa-accent-hover); }
    .sa-btn.danger { color: var(--sa-err-fg); border-color: color-mix(in srgb, var(--sa-err-fg) 35%, transparent); background: var(--sa-err-bg); }
    .sa-btn.warn { color: var(--sa-warn-fg); border-color: color-mix(in srgb, var(--sa-warn-fg) 35%, transparent); background: var(--sa-warn-bg); }
    .sa-btn.ghost { background: transparent; border-color: var(--sa-border); color: var(--sa-fg-2); }
    .sa-btn.ghost:hover:not(:disabled) { background: var(--sa-surface-2); border-color: var(--sa-border-strong); color: var(--sa-fg); }
    .sa-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .sa-btn.sm { height: 30px; padding: 0 11px; font-size: 12px; }
    .sa-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }

    /* Lifted two-row floating composer card (bottom, above status bar) */
    .sa-composer-dock {
      padding: 10px 18px 12px;
      background: var(--sa-bg);
      border-top: 1px solid var(--sa-border);
      flex-shrink: 0;
    }
    .sa-composer-chips {
      display: flex; align-items: center; gap: 6px; margin-bottom: 8px; flex-wrap: wrap;
    }
    .sa-chip {
      border: 1px solid var(--sa-border); background: var(--sa-surface); color: var(--sa-fg-2);
      border-radius: var(--sa-r-pill); padding: 2px 10px; font-size: 11px; cursor: pointer; font-family: inherit;
      transition: color 150ms var(--sa-ease), border-color 150ms var(--sa-ease);
    }
    .sa-chip:hover { color: var(--sa-fg); border-color: var(--sa-border-strong); }
    .sa-composer-card {
      position: relative;
      background: var(--sa-surface);
      border: 1px solid var(--sa-border);
      border-radius: 14px;
      padding: 10px 12px 8px;
      display: flex; flex-direction: column; gap: 6px;
      box-shadow: 0 2px 10px rgba(20, 33, 43, 0.06);
      transition: border-color 150ms var(--sa-ease), box-shadow 150ms var(--sa-ease);
    }
    .sa-composer-card:focus-within {
      border-color: var(--sa-accent);
      box-shadow: 0 3px 14px color-mix(in srgb, var(--sa-accent) 13%, transparent);
    }
    .sa-composer-textarea {
      width: 100%; border: none; background: transparent; color: var(--sa-fg);
      font-family: inherit; font-size: 13.5px; line-height: 1.5;
      padding: 2px 4px; outline: none; resize: none;
      min-height: 24px; max-height: 140px; overflow-y: auto;
    }
    .sa-composer-textarea::placeholder { color: var(--sa-muted); }
    .sa-composer-input {
      width: 100%; height: 34px;
      border: none; background: transparent; color: var(--sa-fg);
      font-family: inherit; font-size: 13.5px; line-height: 1.45;
      padding: 0 4px; outline: none;
    }
    .sa-cmp-anchor { position: relative; display: inline-flex; }
    .sa-cmp-pill {
      appearance: none; height: 28px; padding: 0 9px; border-radius: var(--sa-r-md);
      border: 1px solid transparent; background: transparent; color: var(--sa-fg-2);
      font-family: inherit; font-size: 12px; font-weight: 500;
      display: inline-flex; align-items: center; gap: 5px;
      cursor: pointer; max-width: 196px; white-space: nowrap;
      transition: background 140ms var(--sa-ease), border-color 140ms var(--sa-ease), color 140ms var(--sa-ease);
    }
    .sa-cmp-pill:hover { background: var(--sa-surface-2); border-color: var(--sa-border); color: var(--sa-fg); }
    .sa-cmp-pill.open { background: var(--sa-accent-soft); border-color: color-mix(in srgb, var(--sa-accent) 30%, transparent); color: var(--sa-accent); }
    .sa-cmp-select {
      height: 28px; padding: 0 7px; border-radius: var(--sa-r-md);
      border: 1px solid transparent; background: transparent; color: var(--sa-fg-2);
      font-family: inherit; font-size: 12px; font-weight: 500; cursor: pointer; outline: none;
      transition: background 140ms var(--sa-ease), border-color 140ms var(--sa-ease), color 140ms var(--sa-ease);
    }
    .sa-cmp-select:hover, .sa-cmp-select:focus { background: var(--sa-surface-2); border-color: var(--sa-border); color: var(--sa-fg); }
    .sa-cmp-menu {
      position: absolute; bottom: calc(100% + 8px); left: 0; z-index: 35;
      width: 296px; max-height: 340px; overflow-y: auto;
      background: var(--sa-surface); border: 1px solid var(--sa-border);
      border-radius: 10px; box-shadow: 0 10px 30px rgba(12, 18, 24, 0.14);
      padding: 8px; display: flex; flex-direction: column; gap: 6px;
    }
    body[data-ds-dark-theme] .sa-cmp-menu,
    .sa-root.sa-dark .sa-cmp-menu {
      box-shadow: 0 12px 34px rgba(0, 0, 0, 0.48);
    }
    .sa-cmp-menu-hd {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 2px 4px 6px; border-bottom: 1px solid var(--sa-border);
      font-size: 12px; font-weight: 600; color: var(--sa-fg);
    }
    .sa-cmp-menu-3col {
      width: min(560px, calc(100vw - 36px));
      max-height: none; overflow: hidden; padding: 0; gap: 0;
    }
    .sa-cmp-menu-3col .sa-cmp-menu-hd { padding: 8px 12px; margin: 0; }
    .sa-cmp-cols {
      display: grid; grid-template-columns: 152px minmax(190px, 1fr) 136px;
      height: 256px; min-height: 0;
    }
    @media (max-width: 640px) {
      .sa-cmp-cols { grid-template-columns: 1fr 1.2fr 0.9fr; }
    }
    .sa-cmp-col {
      display: flex; flex-direction: column; min-height: 0; overflow-y: auto;
      padding: 6px; border-right: 1px solid var(--sa-border);
    }
    .sa-cmp-col:last-child { border-right: none; }
    .sa-cmp-col-hd {
      font-size: 10.5px; font-weight: 600; color: var(--sa-muted);
      padding: 2px 6px 6px; letter-spacing: 0.02em;
      position: sticky; top: 0; background: var(--sa-surface); z-index: 1;
    }
    .sa-cmp-item-sub { font-size: 10px; color: var(--sa-muted); font-family: var(--sa-mono); }
    .sa-cmp-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--sa-accent); flex-shrink: 0; }
    .sa-cmp-group-title {
      font-size: 10.5px; font-weight: 600; color: var(--sa-muted);
      padding: 4px 6px 2px; letter-spacing: 0.02em;
    }
    .sa-cmp-item {
      appearance: none; width: 100%; border: none; background: transparent;
      color: var(--sa-fg-2); font-family: inherit; font-size: 12px;
      padding: 6px 8px; border-radius: var(--sa-r-md); cursor: pointer;
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      text-align: left;
      transition: background 120ms var(--sa-ease), color 120ms var(--sa-ease);
    }
    .sa-cmp-item:hover { background: var(--sa-surface-2); color: var(--sa-fg); }
    .sa-cmp-item.active { background: var(--sa-accent-soft); color: var(--sa-accent); font-weight: 600; }
    .sa-cmp-efforts {
      display: flex; flex-wrap: wrap; gap: 4px; padding: 6px 4px 2px;
      border-top: 1px solid var(--sa-border);
    }
    .sa-cmp-effort-btn {
      appearance: none; border: 1px solid var(--sa-border); background: var(--sa-surface-2);
      color: var(--sa-fg-2); font-family: var(--sa-mono); font-size: 10.5px;
      height: 22px; padding: 0 7px; border-radius: var(--sa-r-sm); cursor: pointer;
      transition: background 120ms var(--sa-ease), color 120ms var(--sa-ease), border-color 120ms var(--sa-ease);
    }
    .sa-cmp-effort-btn:hover { border-color: var(--sa-border-strong); color: var(--sa-fg); }
    .sa-cmp-effort-btn.active { background: var(--sa-accent); color: var(--sa-accent-fg); border-color: var(--sa-accent); }
    .sa-send-btn {
      width: 30px; height: 30px; border-radius: 50%; border: none;
      background: var(--sa-accent); color: var(--sa-accent-fg);
      display: inline-flex; align-items: center; justify-content: center;
      cursor: pointer; flex-shrink: 0;
      transition: background 140ms var(--sa-ease), opacity 140ms var(--sa-ease);
    }
    .sa-send-btn:hover:not(:disabled) { background: var(--sa-accent-hover); }
    .sa-send-btn:disabled { background: var(--sa-surface-2); color: var(--sa-muted); cursor: not-allowed; }
    .sa-composer-input::placeholder { color: var(--sa-muted); }
    .sa-composer-bar {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    }
    .sa-composer-controls {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
    }
    .sa-composer-bar .sa-select { height: 30px; font-size: 12px; padding: 0 9px; }
    .sa-composer-bar input[type="checkbox"] { accent-color: var(--sa-accent); width: 14px; height: 14px; margin: 0; }
    .sa-kbd { font-family: var(--sa-mono); font-size: 10.5px; opacity: 0.80; }

    /* Persistent 30px bottom status bar across all tabs */
    .sa-statusbar {
      height: 30px; padding: 0 16px;
      border-top: 1px solid var(--sa-border);
      background: var(--sa-surface);
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      font-size: 11.5px; color: var(--sa-fg-2);
      flex-shrink: 0; user-select: none;
      font-variant-numeric: tabular-nums;
      overflow: hidden;
    }
    .sa-sb-zone {
      display: inline-flex; align-items: center; gap: 4px; min-width: 0; flex-shrink: 0;
    }
    .sa-sb-mid {
      display: inline-flex; align-items: center; gap: 4px; min-width: 0;
      overflow: hidden;
    }
    @media (max-width: 960px) {
      .sa-sb-mid { display: none; }
    }
    .sa-sb-sep { color: var(--sa-border-strong); padding: 0 2px; font-size: 10px; }
    .sa-sb-btn {
      appearance: none; border: none; background: transparent; color: var(--sa-fg-2);
      font-family: inherit; font-size: 11.5px; font-weight: 500; line-height: 1;
      height: 22px; padding: 0 6px; border-radius: var(--sa-r-sm);
      display: inline-flex; align-items: center; gap: 5px;
      cursor: pointer; white-space: nowrap; flex-shrink: 0;
      transition: background 140ms var(--sa-ease), color 140ms var(--sa-ease);
    }
    .sa-sb-btn:hover { background: var(--sa-surface-2); color: var(--sa-fg); }
    .sa-sb-btn:focus-visible { outline: 2px solid var(--sa-focus); outline-offset: -1px; }
    .sa-sb-btn.ok { color: var(--sa-ok-fg); }
    .sa-sb-btn.warn { color: var(--sa-warn-fg); }
    .sa-sb-btn.err { color: var(--sa-err-fg); }
    .sa-sb-btn.accent { color: var(--sa-accent); }
    .sa-sb-btn.muted { color: var(--sa-muted); }

    /* Inputs & native select (no extra background-image chevron) */
    .sa-input, .sa-select, .sa-textarea {
      height: 36px; background: var(--sa-surface); color: var(--sa-fg);
      border: 1px solid var(--sa-border); border-radius: var(--sa-r-md);
      padding: 0 11px; font-size: 13px; outline: none; font-family: inherit;
      transition: border-color 150ms var(--sa-ease), background 150ms var(--sa-ease);
    }
    .sa-input:hover, .sa-select:hover, .sa-textarea:hover { border-color: var(--sa-border-strong); }
    .sa-input:focus, .sa-select:focus, .sa-textarea:focus { border-color: var(--sa-accent); }
    .sa-textarea { height: auto; padding: 8px 11px; resize: vertical; min-height: 54px; line-height: 1.5; }
    .sa-select { cursor: pointer; }

    /* Tactile toggle switch — 44x24px matching .dsh-orc-cfg__switch */
    .sa-switch-row {
      display: flex; align-items: center; justify-content: space-between; gap: 14px;
      padding: 11px 14px; border: 1px solid var(--sa-border); border-radius: var(--sa-r-lg);
      background: var(--sa-surface-2);
    }
    .sa-switch-label { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
    .sa-switch-title { font-size: 13px; font-weight: 600; color: var(--sa-fg); }
    .sa-switch-desc { font-size: 12px; color: var(--sa-fg-2); }
    .sa-switch {
      position: relative; width: 44px; height: 24px; flex-shrink: 0;
      border-radius: var(--sa-r-pill); border: 1px solid var(--sa-border-strong);
      background: var(--sa-surface-2); cursor: pointer; padding: 0;
      transition: background 150ms var(--sa-ease), border-color 150ms var(--sa-ease);
    }
    .sa-switch::after {
      content: ''; position: absolute; top: 3px; left: 3px;
      width: 16px; height: 16px; border-radius: 50%;
      background: var(--sa-surface); border: 1px solid var(--sa-border-strong);
      transition: transform 150ms var(--sa-ease), background 150ms var(--sa-ease), border-color 150ms var(--sa-ease);
    }
    .sa-switch.on { background: var(--sa-accent); border-color: var(--sa-accent); }
    .sa-switch.on::after { transform: translateX(20px); background: var(--sa-accent-fg); border-color: var(--sa-accent-fg); }

    /* Segmented control */
    .sa-seg { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
    .sa-seg-opt {
      text-align: left; padding: 12px 14px; border-radius: var(--sa-r-lg);
      border: 1px solid var(--sa-border); background: var(--sa-surface); color: var(--sa-fg);
      cursor: pointer; font-family: inherit; display: flex; flex-direction: column; gap: 3px;
      transition: border-color 150ms var(--sa-ease), background 150ms var(--sa-ease);
    }
    .sa-seg-opt:hover { background: var(--sa-surface-2); border-color: var(--sa-border-strong); }
    .sa-seg-opt.active {
      border-color: var(--sa-accent);
      box-shadow: inset 0 0 0 1px var(--sa-accent);
      background: color-mix(in srgb, var(--sa-accent-soft) 45%, var(--sa-surface));
    }
    .sa-seg-opt-title { font-size: 13px; font-weight: 600; color: var(--sa-fg); }
    .sa-seg-opt-desc { font-size: 12px; color: var(--sa-fg-2); line-height: 1.45; }

    /* Scrollable pages (Queue / Metrics / Config) */
    .sa-page {
      flex: 1; overflow-y: auto; padding: 26px 30px;
      display: flex; flex-direction: column; gap: 18px; background: var(--sa-bg);
    }
    .sa-page-inner { width: 100%; max-width: 1040px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
    .sa-config-layout { display: grid; grid-template-columns: 196px minmax(0, 1fr); gap: 22px; align-items: start; }
    @media (max-width: 820px) { .sa-config-layout { grid-template-columns: 1fr; } }
    .sa-config-nav { display: flex; flex-direction: column; gap: 3px; position: sticky; top: 0; }
    .sa-config-nav-btn {
      display: flex; align-items: center; gap: 9px; height: 36px; padding: 0 12px;
      border: 1px solid transparent; border-radius: var(--sa-r-md); background: transparent;
      color: var(--sa-fg-2); font-family: inherit; font-size: 13px; font-weight: 500;
      text-align: left; cursor: pointer;
      transition: background 150ms var(--sa-ease), color 150ms var(--sa-ease), border-color 150ms var(--sa-ease);
    }
    .sa-config-nav-btn:hover { background: var(--sa-surface-2); color: var(--sa-fg); }
    .sa-config-nav-btn.active {
      background: var(--sa-accent-soft);
      border-color: color-mix(in srgb, var(--sa-accent) 35%, transparent);
      color: var(--sa-accent); font-weight: 600;
    }

    .sa-section {
      background: var(--sa-surface); border: 1px solid var(--sa-border);
      border-radius: var(--sa-r-card); padding: 20px 22px;
      display: flex; flex-direction: column; gap: 13px;
    }
    .sa-section-hd {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
      padding-bottom: 12px; border-bottom: 1px solid var(--sa-border);
    }
    .sa-section-title { font-weight: 600; font-size: 14px; letter-spacing: -0.01em; color: var(--sa-fg); }
    .sa-section-desc { font-size: 12px; color: var(--sa-fg-2); margin-top: 2px; }
    .sa-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .sa-field { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: var(--sa-fg-2); font-weight: 500; }
    .sa-grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 10px; }

    /* KPI grid */
    .sa-grid-kpi { display: grid; grid-template-columns: repeat(auto-fit, minmax(186px, 1fr)); gap: 12px; }
    .sa-kpi {
      background: var(--sa-surface); border: 1px solid var(--sa-border);
      border-radius: var(--sa-r-card); padding: 16px 18px;
    }
    .sa-kpi-label { font-size: 12px; color: var(--sa-fg-2); font-weight: 500; }
    .sa-kpi-value {
      font-size: 26px; font-weight: 600; letter-spacing: -0.025em; margin-top: 5px;
      font-family: var(--sa-mono); font-variant-numeric: tabular-nums; color: var(--sa-fg);
    }
    .sa-kpi-sub { font-size: 11.5px; color: var(--sa-muted); margin-top: 4px; font-variant-numeric: tabular-nums; }

    /* Tables & Bars */
    .sa-table { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
    .sa-table th, .sa-table td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--sa-border); vertical-align: middle; }
    .sa-table th { color: var(--sa-fg-2); font-weight: 600; font-size: 12px; }
    .sa-table tbody tr:last-child td { border-bottom: none; }
    .sa-bar-track { height: 6px; border-radius: var(--sa-r-pill); background: var(--sa-surface-2); overflow: hidden; }
    .sa-bar-fill { height: 100%; background: var(--sa-accent); border-radius: var(--sa-r-pill); transition: width 240ms var(--sa-ease); }

    /* Question queue cards — matches .dsh-orc-cfg__tl-banner */
    .sa-q-card {
      flex-shrink: 0;
      border: 1px solid var(--sa-border); border-radius: var(--sa-r-card);
      padding: 15px 16px; background: var(--sa-surface);
      display: flex; flex-direction: column; gap: 10px;
    }
    .sa-q-card.p0 { border-color: color-mix(in srgb, var(--sa-err-fg) 38%, var(--sa-border)); border-left: 3px solid var(--sa-err-fg); }
    .sa-q-card.p1 { border-color: color-mix(in srgb, var(--sa-warn-fg) 45%, var(--sa-border)); border-left: 3px solid var(--sa-warn-fg); }
    .sa-q-card.p2 { border-left: 3px solid var(--sa-accent); }
    .sa-opt-btn {
      text-align: left; padding: 10px 12px; border-radius: var(--sa-r-md);
      border: 1px solid var(--sa-border); background: var(--sa-surface); color: var(--sa-fg);
      cursor: pointer; font-family: inherit; font-size: 12.5px;
      display: flex; flex-direction: column; gap: 2px;
      transition: border-color 150ms var(--sa-ease), background 150ms var(--sa-ease);
    }
    .sa-opt-btn:hover { background: var(--sa-surface-2); border-color: var(--sa-border-strong); }
    .sa-opt-btn.active {
      border-color: var(--sa-accent);
      box-shadow: inset 0 0 0 1px var(--sa-accent);
      background: color-mix(in srgb, var(--sa-accent-soft) 45%, var(--sa-surface));
    }

    /* Banners, toast, empty state */
    .sa-banner {
      padding: 8px 20px; font-size: 12.5px; background: var(--sa-err-bg); color: var(--sa-err-fg);
      border-bottom: 1px solid color-mix(in srgb, var(--sa-err-fg) 30%, transparent);
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
    }
    .sa-toast {
      position: fixed; bottom: 20px; right: 20px; z-index: 40;
      padding: 9px 16px; border-radius: var(--sa-r-md);
      background: var(--sa-fg); color: var(--sa-surface);
      font-size: 12.5px; font-weight: 500;
      display: inline-flex; align-items: center; gap: 6px;
    }
    .sa-empty {
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      text-align: center; gap: 8px; padding: 28px 16px;
      color: var(--sa-muted); font-size: 12.5px;
    }
    .sa-empty-icon {
      width: 34px; height: 34px; border-radius: var(--sa-r-lg);
      display: inline-flex; align-items: center; justify-content: center;
      background: var(--sa-surface-2); border: 1px solid var(--sa-border); color: var(--sa-muted);
    }
    .sa-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .sa-kv {
      display: flex; justify-content: space-between; align-items: center; gap: 12px;
      padding: 9px 0; border-bottom: 1px solid var(--sa-border); font-size: 12.5px;
    }
    .sa-kv:last-child { border-bottom: none; }
    .sa-kv-k { color: var(--sa-fg-2); }
    .sa-kv-v { font-family: var(--sa-mono); color: var(--sa-fg); font-size: 12px; word-break: break-all; text-align: right; }
  `

  function injectStyles() {
    const doc = (globalThis as any).document
    if (!doc) return
    const existing = doc.getElementById(STYLE_ID)
    if (existing) {
      existing.textContent = CSS
      return
    }
    const el = doc.createElement('style')
    el.id = STYLE_ID
    el.textContent = CSS
    doc.head.appendChild(el)
  }

  function detectDark(): boolean {
    const win = globalThis as any
    const doc = win.document
    if (doc?.body?.hasAttribute?.('data-ds-dark-theme')) return true
    const source = doc?.documentElement?.getAttribute?.('data-ds-theme-source')
    if (source === 'dark') return true
    if (source === 'light') return false
    const mq = win.matchMedia?.('(prefers-color-scheme: dark)')
    if (mq !== undefined) return Boolean(mq.matches)
    return false
  }

  function fmtAgo(ts: number): string {
    const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000))
    if (diff < 60) return `${diff}s`
    if (diff < 3600) return `${Math.floor(diff / 60)}m`
    return `${Math.floor(diff / 3600)}h`
  }

  function fmtMs(ms: number): string {
    if (!ms || ms <= 0) return '0ms'
    if (ms < 1000) return `${Math.round(ms)}ms`
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
    return `${(ms / 60_000).toFixed(1)}m`
  }

  function fmtTokens(n: number): string {
    if (!n) return '0'
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
    return String(n)
  }

  function stateTone(state: string): string {
    if (state === 'running' || state === 'active' || state === 'done' || state === 'answered_human' || state === 'answered_router') return 'ok'
    if (state === 'pending' || state === 'pending_human' || state === 'attention' || state === 'triaging' || state === 'queued') return 'warn'
    if (state === 'failed' || state === 'aborted' || state === 'error' || state === 'saturated') return 'err'
    if (state === 'routing' || state === 'dispatched' || state === 'in_progress' || state === 'reviewing_question') return 'accent'
    return ''
  }

  function sloganOf(raw: any, max = 46): string {
    const s = String(raw ?? '')
      .replace(/[#*_`>~]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!s) return '未命名任务'
    return s.length > max ? `${s.slice(0, max)}…` : s
  }

  function stateLabel(state: string): string {
    const map: Record<string, string> = {
      idle: '空闲', queued: '排队', routing: '路由中', triaging: '分诊中',
      clarifying: '待澄清', dispatched: '已派发', in_progress: '进行中',
      starting: '启动中', running: '运行中', pending: '待拍板', pending_human: '待拍板',
      attention: '待人工', active: '活跃', saturated: '已满载', paused: '已暂停',
      done: '已完成', failed: '失败', aborted: '已中止', error: '异常',
      answered_human: '人工已答', answered_router: 'Router 代答',
      settled_elsewhere: '他端已答', reviewing_question: '审题中',
      summarizing: '汇总中', cancelled: '已取消',
    }
    return map[state] ?? state
  }

  function inboxKindLabel(kind: string): string {
    const map: Record<string, string> = {
      transform: '派单',
      update: '追加',
      reply: '回复',
      question_auto: '代答',
      question_escalated: '升级',
      worker_done: '完成',
      worker_failed: '异常',
      clarify: '澄清',
    }
    return map[kind] ?? kind
  }

  function isOpenQuestion(q: any): boolean {
    return q.state === 'queued' || q.state === 'triaging' || q.state === 'pending_human'
  }

  async function callApi(connection: any, endpoint: string, payload?: any): Promise<any> {
    if (typeof connection?.rpc?.call === 'function') {
      const result = await connection.rpc.call('/api', `superagent/${endpoint}`, payload ?? {})
      if (!result?.ok) {
        throw new Error(result?.error?.message || `RPC ${endpoint} failed`)
      }
      return result.value
    }
    const rpcId = `sa_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const res = await fetch(`${API_PREFIX}/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId,
        method: endpoint,
        payload: payload ?? {},
      }),
    })
    const json = (await res.json()) as { result?: { ok?: boolean; value?: any; error?: { message?: string } } }
    if (!json?.result?.ok) {
      throw new Error(json?.result?.error?.message || `RPC ${endpoint} failed`)
    }
    return json.result.value
  }

  function downloadText(filename: string, content: string) {
    const doc = (globalThis as any).document
    const BlobCtor = (globalThis as any).Blob
    const URLApi = (globalThis as any).URL
    if (!doc || !BlobCtor || !URLApi) return
    const blob = new BlobCtor([content], { type: 'text/plain;charset=utf-8' })
    const url = URLApi.createObjectURL(blob)
    const a = doc.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    setTimeout(() => URLApi.revokeObjectURL(url), 1000)
  }

  loader.load({
    id: PACKAGE,
    factory(require: (spec: string) => any) {
      const React = require('react')
      const h = React.createElement
      const { useState, useEffect, useCallback, useRef } = React

      /* Uniform 1.5px geometric SVG icons */
      function Icon(size: number, children: any[]) {
        return h('svg', {
          width: size, height: size, viewBox: '0 0 24 24',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.5,
          strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
          style: { flexShrink: 0 },
        }, ...children)
      }

      const SuperAgentIcon = (p: any) => Icon(p?.size ?? 17, [
        h('path', { d: 'M4 12h4l3-6 4 12 2.5-6H20' }),
        h('circle', { cx: 4, cy: 12, r: 1.6, fill: 'currentColor' }),
        h('circle', { cx: 20, cy: 12, r: 1.6, fill: 'currentColor' }),
      ])
      const FlowIcon = (s = 14) => Icon(s, [
        h('rect', { x: 3, y: 4, width: 5, height: 16, rx: 1 }),
        h('rect', { x: 10, y: 4, width: 5, height: 10, rx: 1 }),
        h('rect', { x: 17, y: 4, width: 4, height: 16, rx: 1 }),
      ])
      const HandIcon = (s = 14) => Icon(s, [
        h('path', { d: 'M18 11V6a2 2 0 0 0-4 0v4' }),
        h('path', { d: 'M14 10V4a2 2 0 0 0-4 0v6' }),
        h('path', { d: 'M10 10.5V5a2 2 0 0 0-4 0v9a6 6 0 0 0 6 6h2a6 6 0 0 0 6-6v-3a2 2 0 0 0-2-2' }),
      ])
      const ChartIcon = (s = 14) => Icon(s, [
        h('path', { d: 'M4 20h16' }),
        h('path', { d: 'M7 16v-5' }),
        h('path', { d: 'M12 16V8' }),
        h('path', { d: 'M17 16v-9' }),
      ])
      const SlidersIcon = (s = 14) => Icon(s, [
        h('path', { d: 'M4 7h10' }), h('path', { d: 'M18 7h2' }), h('circle', { cx: 16, cy: 7, r: 2 }),
        h('path', { d: 'M4 17h4' }), h('path', { d: 'M12 17h8' }), h('circle', { cx: 10, cy: 17, r: 2 }),
      ])
      const FolderIcon = (s = 13) => Icon(s, [
        h('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }),
      ])
      const WrenchIcon = (s = 12) => Icon(s, [
        h('path', { d: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.5-2.5z' }),
      ])
      const CheckIcon = (s = 13) => Icon(s, [h('path', { d: 'M5 12l5 5 9-10' })])
      const ExternalIcon = (s = 12) => Icon(s, [
        h('path', { d: 'M14 4h6v6' }), h('path', { d: 'M10 14L20 4' }),
        h('path', { d: 'M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5' }),
      ])
      const CpuIcon = (s = 14) => Icon(s, [
        h('rect', { x: 6, y: 6, width: 12, height: 12, rx: 2 }),
        h('path', { d: 'M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4' }),
      ])
      const BoltIcon = (s = 14) => Icon(s, [h('path', { d: 'M13 2L4 14h7l-1 8 9-12h-7z' })])
      const ActivityIcon = (s = 14) => Icon(s, [h('path', { d: 'M3 12h4l3-7 4 14 3-7h4' })])
      const DownloadIcon = (s = 13) => Icon(s, [
        h('path', { d: 'M12 4v12' }), h('path', { d: 'M7 11l5 5 5-5' }), h('path', { d: 'M5 20h14' }),
      ])
      const RefreshIcon = (s = 13) => Icon(s, [
        h('path', { d: 'M20 12a8 8 0 1 1-2.3-5.7L20 8' }), h('path', { d: 'M20 3v5h-5' }),
      ])
      const ShieldIcon = (s = 13) => Icon(s, [
        h('path', { d: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z' }),
      ])
      const ArrowUpIcon = (s = 14) => Icon(s, [
        h('path', { d: 'M12 19V5' }), h('path', { d: 'M6 11l6-6 6 6' }),
      ])
      const ChevronDownIcon = (s = 11) => Icon(s, [
        h('path', { d: 'M6 9l6 6 6-6' }),
      ])

      function ToggleSwitch({ checked, title, desc, onChange }: any) {
        return h('div', { className: 'sa-switch-row' },
          h('div', { className: 'sa-switch-label' },
            h('span', { className: 'sa-switch-title' }, title),
            desc ? h('span', { className: 'sa-switch-desc' }, desc) : null,
          ),
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': !!checked,
            className: `sa-switch ${checked ? 'on' : ''}`,
            onClick: () => onChange(!checked),
          }),
        )
      }

      function QuestionAnswerBox({ q, onSubmit, compact }: any) {
        const [selections, setSelections] = useState({})
        const [customs, setCustoms] = useState({})
        const [busy, setBusy] = useState(false)

        const toggle = (itemId: string, label: string, multi: boolean) => {
          const prev = (selections as any)[itemId] ?? []
          const next = multi
            ? (prev.includes(label) ? prev.filter((x: string) => x !== label) : [...prev, label])
            : [label]
          setSelections({ ...selections, [itemId]: next })
        }

        const submit = async (overrideAnswers?: any[]) => {
          setBusy(true)
          try {
            const answers = overrideAnswers ?? (q.items ?? []).map((item: any) => ({
              id: item.id,
              selected: (selections as any)[item.id] ?? [],
              custom: (customs as any)[item.id] ?? '',
            }))
            await onSubmit(q.id, answers)
          } finally {
            setBusy(false)
          }
        }

        const prioClass = q.priority === 0 ? 'p0' : (q.priority === 1 ? 'p1' : 'p2')
        const prioLabel = q.priority === 0 ? 'P0 安全 / 审批' : (q.priority === 1 ? 'P1 需求澄清' : 'P2 待确认')
        const prioTone = q.priority === 0 ? 'err' : (q.priority === 1 ? 'warn' : 'accent')

        return h('div', { className: `sa-q-card ${prioClass}` },
          h('div', { className: 'sa-row', style: { justifyContent: 'space-between' } },
            h('div', { className: 'sa-row' },
              h('span', { className: 'sa-hand-badge sa-pulse', 'aria-label': '待回复' }, HandIcon(12)),
              h('span', { className: `sa-badge ${prioTone}` }, prioLabel),
              q.continued ? h('span', { className: 'sa-badge' }, '重启恢复') : null,
              q.triage?.backend ? h('span', { className: 'sa-badge accent' }, q.triage.backend) : null,
            ),
            h('span', { className: 'sa-card-meta sa-mono' }, `等待 ${fmtAgo(q.createdAt)}`),
          ),
          ...(q.items ?? []).map((item: any) =>
            h('div', { key: item.id, style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              h('div', { style: { fontWeight: 600, fontSize: '12.5px' } }, item.question),
              item.detail && !compact ? h('div', { className: 'sa-card-meta', style: { whiteSpace: 'pre-wrap' } }, item.detail) : null,
              item.options && item.options.length > 0
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } },
                    ...item.options.map((opt: any) => {
                      const active = ((selections as any)[item.id] ?? []).includes(opt.label)
                      return h('button', {
                        key: opt.label, type: 'button',
                        className: `sa-opt-btn ${active ? 'active' : ''}`,
                        onClick: () => toggle(item.id, opt.label, !!item.multiSelect),
                      },
                        h('span', { style: { fontWeight: 600 } }, opt.label),
                        opt.description ? h('span', { className: 'sa-card-meta' }, opt.description) : null,
                      )
                    }),
                  )
                : null,
              h('input', {
                className: 'sa-input',
                placeholder: '补充说明或自定义答案（可选）',
                value: (customs as any)[item.id] ?? '',
                onChange: (e: any) => setCustoms({ ...customs, [item.id]: e.target.value }),
              }),
            ),
          ),
          q.triage?.recommendedOption
            ? h('div', { className: 'sa-card-meta' },
                ShieldIcon(12),
                `推荐选项：${q.triage.recommendedOption}${q.triage.routerReason ? ` — ${q.triage.routerReason}` : ''}`,
              )
            : null,
          h('div', { className: 'sa-actions' },
            h('button', { type: 'button', className: 'sa-btn primary sm', disabled: busy, onClick: () => submit() },
              busy ? '提交中…' : '提交回答',
            ),
            q.triage?.recommendedOption && q.items?.[0]
              ? h('button', {
                  type: 'button', className: 'sa-btn warn sm', disabled: busy,
                  onClick: () => submit([{ id: q.items[0].id, selected: [q.triage.recommendedOption] }]),
                }, '按推荐继续')
              : null,
          ),
        )
      }

      function SuperAgentDashboard({ uiWorkspace, connection }: any) {
        const [tab, setTab] = useState('flow')
        const [configSection, setConfigSection] = useState('workspaces')
        const [snap, setSnap] = useState(null)
        const [metrics, setMetrics] = useState(null)
        const [error, setError] = useState('')
        const [toast, setToast] = useState('')
        const [isDark, setIsDark] = useState(() => detectDark())
        const [selectedReqId, setSelectedReqId] = useState('')
        const [hoveredReqId, setHoveredReqId] = useState('')
        const [detailTarget, setDetailTarget] = useState(null as null | { kind: 'request' | 'inbox' | 'session'; id: string })
        const [links, setLinks] = useState([] as any[])
        const [composerText, setComposerText] = useState('')
        const [composerWs, setComposerWs] = useState('')
        const [composerOrch, setComposerOrch] = useState(true)
        const [composerMode, setComposerMode] = useState('fast')
        const [sending, setSending] = useState(false)
        const [steerDraft, setSteerDraft] = useState({})
        const [pinnedSessionId, setPinnedSessionId] = useState('')
        const [openPicker, setOpenPicker] = useState('' as '' | 'router' | 'worker')
        const [pickerProv, setPickerProv] = useState('')
        const [pickerModel, setPickerModel] = useState('')
        const [forceCleanArmId, setForceCleanArmId] = useState('')
        const [wsConcDraft, setWsConcDraft] = useState({} as Record<string, string>)
        const [wsForm, setWsForm] = useState({ name: '', cwd: '', description: '', maxConcurrency: 10, defaultOrchestrator: true, orchestratorCombo: '', worktreeIsolation: true })
        const [windowDays, setWindowDays] = useState(7)

        const flowWrapRef = useRef(null as any)
        const composerDockRef = useRef(null as any)
        const col1Ref = useRef(null as any)
        const col2Ref = useRef(null as any)
        const col3Ref = useRef(null as any)

        const notify = useCallback((msg: string) => {
          setToast(msg)
          setTimeout(() => setToast((cur: string) => (cur === msg ? '' : cur)), 2000)
        }, [])

        const refresh = useCallback(async () => {
          try {
            const data = await callApi(connection, 'snapshot')
            setSnap(data)
            setError('')
          } catch (e: any) {
            setError(e?.message || '无法连接 SuperAgent Host')
          }
        }, [connection])

        const loadMetrics = useCallback(async (days: number) => {
          try {
            const data = await callApi(connection, 'metrics', { windowDays: days })
            setMetrics(data)
          } catch (e: any) {
            setError(e?.message || '加载监控数据失败')
          }
        }, [connection])

        useEffect(() => {
          injectStyles()
          setIsDark(detectDark())
          refresh()
          const timer = setInterval(() => {
            const doc = (globalThis as any).document
            if (!doc?.hidden) refresh()
          }, 1500)
          const win = globalThis as any
          const doc = win?.document
          const updateTheme = () => setIsDark(detectDark())
          const mq = win?.matchMedia?.('(prefers-color-scheme: dark)')
          mq?.addEventListener?.('change', updateTheme)
          let observer: any
          if (win?.MutationObserver && doc) {
            observer = new win.MutationObserver(updateTheme)
            if (doc.documentElement) {
              observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['class', 'data-ds-theme-source', 'data-theme'] })
            }
            if (doc.body) {
              observer.observe(doc.body, { attributes: true, attributeFilter: ['class', 'data-ds-dark-theme'] })
            }
          }
          return () => {
            clearInterval(timer)
            mq?.removeEventListener?.('change', updateTheme)
            observer?.disconnect?.()
          }
        }, [refresh])

        useEffect(() => {
          if (tab === 'metrics') loadMetrics(windowDays)
        }, [tab, windowDays, loadMetrics])

        useEffect(() => {
          const val = (snap as any)?.settings?.defaultWorkerOrchestrator
          if (typeof val === 'boolean') setComposerOrch(val)
        }, [(snap as any)?.settings?.defaultWorkerOrchestrator])

        useEffect(() => {
          if (!openPicker) return
          const win = globalThis as any
          const doc = win?.document
          const onDown = (e: any) => {
            if (composerDockRef.current && !composerDockRef.current.contains?.(e.target)) {
              setOpenPicker('')
            }
          }
          const onKey = (e: any) => {
            if (e.key === 'Escape') setOpenPicker('')
          }
          doc?.addEventListener?.('mousedown', onDown)
          win?.addEventListener?.('keydown', onKey)
          return () => {
            doc?.removeEventListener?.('mousedown', onDown)
            win?.removeEventListener?.('keydown', onKey)
          }
        }, [openPicker])

        const handleSubmit = async () => {
          const text = composerText.trim()
          if (!text || sending) return
          setSending(true)
          try {
            const res = await callApi(connection, 'submit', {
              text,
              workspaceId: composerWs || undefined,
              targetSessionId: pinnedSessionId || undefined,
              forceOrchestrator: composerOrch,
              mode: composerMode,
            })
            setComposerText('')
            setPinnedSessionId('')
            setSnap(res.snapshot)
            if (res.card?.id) setSelectedReqId(res.card.id)
            notify(res.card?.explicitTicketKey ? `已直达追加至 ${res.card.explicitTicketKey}` : '已投入 Router 队列')
          } catch (e: any) {
            setError(e?.message || '提交需求失败')
          } finally {
            setSending(false)
          }
        }

        const handleDisambiguate = async (requestId: string, choice: 'attach' | 'new', sessionId?: string) => {
          try {
            const res = await callApi(connection, 'request/disambiguate', { requestId, choice, sessionId })
            setSnap(res.snapshot)
            notify(choice === 'new' ? '已作为新任务重新路由' : '已追加至目标会话')
          } catch (e: any) {
            setError(e?.message || '处理确认失败')
          }
        }

        const handleInspectWorktree = async (sessionId: string) => {
          try {
            const res = await callApi(connection, 'worktree/inspect', { sessionId })
            setSnap(res.snapshot)
            notify('已刷新 Worktree 状态')
          } catch (e: any) {
            setError(e?.message || '检查 Worktree 失败')
          }
        }

        const handleCleanupWorktree = async (sessionId: string, force: boolean) => {
          try {
            const res = await callApi(connection, 'worktree/cleanup', { sessionId, force })
            setSnap(res.snapshot)
            setForceCleanArmId('')
            const st = res.worktree?.state
            notify(st === 'cleaned' ? 'Worktree 已清理' : '检测到未合入改动，已保留 Worktree')
          } catch (e: any) {
            setError(e?.message || '清理 Worktree 失败')
          }
        }

        const handleAnswer = async (questionId: string, answers: any[]) => {
          try {
            const res = await callApi(connection, 'question/answer', { questionId, answers })
            setSnap(res.snapshot)
            notify('回答已发送至 Worker')
          } catch (e: any) {
            setError(e?.message || '提交回答失败')
          }
        }

        const handleSteer = async (sessionId: string) => {
          const msg = String((steerDraft as any)[sessionId] ?? '').trim()
          if (!msg) return
          try {
            const res = await callApi(connection, 'session/steer', { sessionId, message: msg })
            setSnap(res.snapshot)
            setSteerDraft({ ...steerDraft, [sessionId]: '' })
            notify('已发送插话')
          } catch (e: any) {
            setError(e?.message || '插话失败')
          }
        }

        const handleStop = async (sessionId: string) => {
          try {
            const res = await callApi(connection, 'session/stop', { sessionId })
            setSnap(res.snapshot)
            notify('已中止会话')
          } catch (e: any) {
            setError(e?.message || '停止失败')
          }
        }

        const openSession = (sessionId: string) => {
          try {
            if (uiWorkspace?.openSession) uiWorkspace.openSession(sessionId)
          } catch (e: any) {
            setError(e?.message || '打开会话失败')
          }
        }

        const updateConfig = async (patch: any) => {
          try {
            const res = await callApi(connection, 'config/update', patch)
            setSnap(res.snapshot)
            notify('配置已保存')
          } catch (e: any) {
            setError(e?.message || '保存配置失败')
          }
        }

        const upsertWorkspace = async (payload: any) => {
          try {
            const res = await callApi(connection, 'workspace/upsert', payload)
            setSnap(res.snapshot)
            notify('Workspace 已保存')
            return true
          } catch (e: any) {
            setError(e?.message || '保存 Workspace 失败')
            return false
          }
        }

        const addWorkspace = async () => {
          if (!wsForm.cwd.trim()) {
            setError('请填写 Workspace 目录路径')
            return
          }
          const ok = await upsertWorkspace(wsForm)
          if (ok) {
            setWsForm({ name: '', cwd: '', description: '', maxConcurrency: 10, defaultOrchestrator: true, orchestratorCombo: '', worktreeIsolation: true })
          }
        }

        const importWorkspaces = async () => {
          try {
            const res = await callApi(connection, 'workspace/import')
            setSnap(res.snapshot)
            notify(`已导入 ${(res.imported ?? []).length} 个 Workspace`)
          } catch (e: any) {
            setError(e?.message || '导入失败')
          }
        }

        const removeWorkspace = async (id: string) => {
          try {
            const res = await callApi(connection, 'workspace/remove', { id })
            setSnap(res.snapshot)
            notify('已移除 Workspace')
          } catch (e: any) {
            setError(e?.message || '删除失败')
          }
        }

        const exportTelemetry = async (format: string) => {
          try {
            const res = await callApi(connection, 'metrics/export', { windowDays, format })
            downloadText(res.filename, res.content)
            notify(`已导出 ${res.filename}`)
          } catch (e: any) {
            setError(e?.message || '导出失败')
          }
        }

        const data = snap as any
        const requests = data?.requests ?? []
        const dispatches = data?.dispatches ?? []
        const workspaces = data?.workspaces ?? []
        const sessions = data?.sessions ?? []
        const questions = data?.questions ?? []
        const openQuestions = questions.filter(isOpenQuestion)
        const closedQuestions = questions.filter((q: any) => !isOpenQuestion(q))
        const routerInbox = data?.routerInbox ?? []
        const settings = data?.settings ?? {}
        const dHealth = data?.decisionHealth ?? {}
        const routerState = data?.runtime?.routerState ?? 'idle'
        const activeFocusReqId = hoveredReqId || selectedReqId

        const selectedSessionIds = new Set(
          activeFocusReqId
            ? [
                ...sessions.filter((s: any) => s.requestId === activeFocusReqId).map((s: any) => s.id),
                ...dispatches.filter((d: any) => d.requestId === activeFocusReqId).map((d: any) => d.sessionId),
                ...requests.filter((r: any) => r.id === activeFocusReqId && r.attachedSessionId).map((r: any) => r.attachedSessionId),
              ]
            : [],
        )

        const isFlowRunning = (reqObj: any, sessObj?: any) => {
          const rs = reqObj?.state
          const ss = sessObj?.state
          return rs === 'routing' || rs === 'in_progress' || rs === 'dispatched'
            || ss === 'running' || ss === 'starting' || ss === 'queued'
        }

        const isFlowAttention = (reqObj: any, sessObj?: any) => (
          reqObj?.state === 'attention' || sessObj?.state === 'pending'
        )

        const recomputeLinks = useCallback(() => {
          const wrap = flowWrapRef.current
          if (!wrap || typeof wrap.getBoundingClientRect !== 'function') {
            setLinks([])
            return
          }
          const wrapRect = wrap.getBoundingClientRect()
          if (wrapRect.width < 100 || wrapRect.height < 60) {
            setLinks([])
            return
          }

          const pointOf = (selector: string, scrollEl: any, side: 'left' | 'right') => {
            const el = wrap.querySelector(selector)
            if (!el || !scrollEl) return null
            const sr = scrollEl.getBoundingClientRect()
            const er = el.getBoundingClientRect()
            const cy = er.top + er.height / 2
            if (cy < sr.top + 4 || cy > sr.bottom - 4) return null
            return {
              x: (side === 'right' ? er.right : er.left) - wrapRect.left,
              y: cy - wrapRect.top,
            }
          }

          const visibleInbox = routerInbox.slice(0, 24)
          const visibleReqs = requests.slice(0, 40)
          const reqById = new Map<string, any>(requests.map((r: any) => [r.id, r]))
          const sessById = new Map<string, any>(sessions.map((s: any) => [s.id, s]))
          const next: any[] = []
          const bridgedReqSess = new Set()

          for (const item of visibleInbox) {
            if (item.requestId) {
              const p1 = pointOf(`[data-sa-req="${item.requestId}"]`, col1Ref.current, 'right')
              const p2 = pointOf(`[data-sa-mid="${item.id}"]`, col2Ref.current, 'left')
              if (p1 && p2) {
                const reqObj = reqById.get(item.requestId)
                const sessObj = item.sessionId ? sessById.get(item.sessionId) : undefined
                next.push({
                  key: `r-${item.requestId}-m-${item.id}`,
                  x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y,
                  requestId: item.requestId,
                  active: isFlowRunning(reqObj, sessObj),
                  attention: isFlowAttention(reqObj, sessObj),
                })
              }
            }
            if (item.sessionId) {
              const p1 = pointOf(`[data-sa-mid="${item.id}"]`, col2Ref.current, 'right')
              const p2 = pointOf(`[data-sa-sess="${item.sessionId}"]`, col3Ref.current, 'left')
              if (p1 && p2) {
                const reqObj = item.requestId ? reqById.get(item.requestId) : undefined
                const sessObj = sessById.get(item.sessionId)
                if (item.requestId) bridgedReqSess.add(`${item.requestId}|${item.sessionId}`)
                next.push({
                  key: `m-${item.id}-s-${item.sessionId}`,
                  x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y,
                  requestId: item.requestId || sessObj?.requestId || '',
                  active: isFlowRunning(reqObj, sessObj),
                  attention: isFlowAttention(reqObj, sessObj),
                })
              }
            }
          }

          for (const req of visibleReqs) {
            const directSessIds = [
              ...(req.attachedSessionId ? [req.attachedSessionId] : []),
              ...sessions.filter((s: any) => s.requestId === req.id).map((s: any) => s.id),
            ]
            for (const sid of directSessIds) {
              if (bridgedReqSess.has(`${req.id}|${sid}`)) continue
              const p1 = pointOf(`[data-sa-req="${req.id}"]`, col1Ref.current, 'right')
              const p2 = pointOf(`[data-sa-sess="${sid}"]`, col3Ref.current, 'left')
              if (p1 && p2) {
                const sessObj = sessById.get(sid)
                next.push({
                  key: `r-${req.id}-s-${sid}`,
                  x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y,
                  requestId: req.id,
                  active: isFlowRunning(req, sessObj),
                  attention: isFlowAttention(req, sessObj),
                })
              }
            }
          }

          setLinks(next)
        }, [requests, routerInbox, sessions])

        useEffect(() => {
          if (tab !== 'flow') return
          const win = globalThis as any
          const raf = typeof win.requestAnimationFrame === 'function'
            ? win.requestAnimationFrame(recomputeLinks)
            : setTimeout(recomputeLinks, 16)
          const cols = [col1Ref.current, col2Ref.current, col3Ref.current].filter(Boolean)
          const onScroll = () => recomputeLinks()
          for (const c of cols) c.addEventListener?.('scroll', onScroll, { passive: true })
          win.addEventListener?.('resize', onScroll)
          let ro: any
          if (typeof win.ResizeObserver === 'function' && flowWrapRef.current) {
            ro = new win.ResizeObserver(() => recomputeLinks())
            ro.observe(flowWrapRef.current)
          }
          return () => {
            if (typeof win.cancelAnimationFrame === 'function') win.cancelAnimationFrame(raf)
            else clearTimeout(raf)
            for (const c of cols) c.removeEventListener?.('scroll', onScroll)
            win.removeEventListener?.('resize', onScroll)
            ro?.disconnect?.()
          }
        }, [tab, recomputeLinks, snap, detailTarget])

        useEffect(() => {
          if (!detailTarget) return
          const win = globalThis as any
          const onKey = (e: any) => {
            if (e.key === 'Escape') setDetailTarget(null)
          }
          win.addEventListener?.('keydown', onKey)
          return () => win.removeEventListener?.('keydown', onKey)
        }, [detailTarget])

        const renderFlowLinks = () => h('svg', { className: 'sa-links-svg', 'aria-hidden': true },
          ...links.map((edge: any) => {
            const dx = Math.max(36, Math.abs(edge.x2 - edge.x1) * 0.42)
            const d = `M ${edge.x1} ${edge.y1} C ${edge.x1 + dx} ${edge.y1}, ${edge.x2 - dx} ${edge.y2}, ${edge.x2} ${edge.y2}`
            const focused = !!activeFocusReqId && edge.requestId === activeFocusReqId
            const dimmed = !!activeFocusReqId && edge.requestId !== activeFocusReqId
            const baseStroke = edge.attention
              ? 'var(--sa-warn-fg)'
              : (focused || edge.active ? 'var(--sa-accent)' : 'var(--sa-border-strong)')
            const baseOpacity = dimmed ? 0.1 : (focused ? 0.92 : (edge.active ? 0.42 : 0.34))
            const baseWidth = focused ? 2 : 1.3
            return h('g', { key: edge.key },
              h('path', { d, fill: 'none', stroke: baseStroke, strokeWidth: baseWidth, strokeOpacity: baseOpacity }),
              edge.active && !dimmed
                ? h('path', {
                    d, fill: 'none', stroke: 'var(--sa-accent)',
                    strokeWidth: focused ? 2.2 : 1.8, strokeOpacity: 0.95,
                    className: 'sa-edge-flow',
                  })
                : null,
              edge.attention && !dimmed
                ? h('path', {
                    d, fill: 'none', stroke: 'var(--sa-warn-fg)',
                    strokeWidth: 1.8, strokeOpacity: 0.85,
                    className: 'sa-edge-attn',
                  })
                : null,
              h('circle', { cx: edge.x1, cy: edge.y1, r: 2.3, fill: baseStroke, fillOpacity: Math.min(1, baseOpacity + 0.2) }),
              h('circle', { cx: edge.x2, cy: edge.y2, r: 2.3, fill: baseStroke, fillOpacity: Math.min(1, baseOpacity + 0.2) }),
            )
          }),
        )

        const renderDetailDrawer = () => {
          if (!detailTarget) return null
          let title = '详情'
          let content: any = null

          if (detailTarget.kind === 'request') {
            const req = requests.find((r: any) => r.id === detailTarget.id)
            if (!req) return null
            const linkedDispatches = dispatches.filter((d: any) => d.requestId === req.id)
            const linkedSess = sessions.filter((s: any) => s.requestId === req.id || req.attachedSessionId === s.id)
            title = sloganOf(req.text, 36)
            content = [
              h('div', { key: 'meta', className: 'sa-row' },
                h('span', { className: `sa-badge ${stateTone(req.state)}` }, stateLabel(req.state)),
                h('span', { className: 'sa-badge' }, req.mode === 'wayfinder' ? '先拆解' : '快速派单'),
                req.explicitTicketKey ? h('span', { className: 'sa-ticket-pill' }, `#${req.explicitTicketKey}`) : null,
                req.attachedSessionId ? h('span', { className: 'sa-badge accent' }, '已追加至原会话') : null,
                h('span', { className: 'sa-card-meta sa-mono' }, `${fmtAgo(req.createdAt)} 前`),
              ),
              req.state === 'clarifying' && Array.isArray(req.disambiguationOptions) && req.disambiguationOptions.length > 0
                ? h('div', { key: 'clarify', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-drawer-label' }, '请选择要追加的目标会话，或新建任务'),
                    h('div', { className: 'sa-clarify-row' },
                      ...req.disambiguationOptions.map((opt: any) =>
                        h('button', {
                          key: opt.sessionId, type: 'button', className: 'sa-btn sm',
                          onClick: () => handleDisambiguate(req.id, 'attach', opt.sessionId),
                        }, `#${opt.ticketKey} ${sloganOf(opt.title, 18)}`),
                      ),
                      h('button', {
                        type: 'button', className: 'sa-btn primary sm',
                        onClick: () => handleDisambiguate(req.id, 'new'),
                      }, '新建任务'),
                    ),
                  )
                : null,
              h('div', { key: 'text', className: 'sa-drawer-block' },
                h('div', { className: 'sa-drawer-label' }, '原始需求'),
                h('div', { className: 'sa-drawer-text' }, req.text),
              ),
              Array.isArray(req.candidateMatches) && req.candidateMatches.length > 0
                ? h('div', { key: 'matches', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-drawer-label' }, 'L1 候选召回'),
                    ...req.candidateMatches.map((cm: any) =>
                      h('div', { key: cm.sessionId, className: 'sa-card-meta sa-mono' },
                        `#${cm.ticketKey} · score=${cm.score} · ${(cm.reasons ?? []).join(', ')}`,
                      ),
                    ),
                  )
                : null,
              req.routerNote || req.routerReply
                ? h('div', { key: 'router', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-drawer-label' }, 'Router 处理与回复'),
                    h('div', { className: 'sa-drawer-text' }, req.routerReply || req.routerNote),
                  )
                : null,
              req.triage
                ? h('div', { key: 'triage', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-drawer-label' }, 'Decision 预分诊'),
                    h('div', { className: 'sa-card-meta sa-card-meta-wrap sa-mono' },
                      `${req.triage.backend} · action=${req.triage.action ?? '-'} · conf=${Math.round((req.triage.confidence ?? 0) * 100)}% · ${fmtMs(req.triage.latencyMs ?? 0)}`,
                    ),
                  )
                : null,
              linkedSess.length > 0
                ? h('div', { key: 'sessions', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-drawer-label' }, `关联会话（${linkedSess.length}）`),
                    ...linkedSess.map((s: any) =>
                      h('div', { key: s.id, className: 'sa-row', style: { justifyContent: 'space-between', padding: '4px 0' } },
                        h('span', { className: 'sa-ellipsis', style: { fontSize: '12.5px', fontWeight: 500 } }, s.title),
                        h('button', { type: 'button', className: 'sa-mini-btn accent', onClick: () => openSession(s.id) }, ExternalIcon(11), '打开'),
                      ),
                    ),
                  )
                : null,
              linkedDispatches.length > 0
                ? h('div', { key: 'dispatches', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-drawer-label' }, `派单轨迹（${linkedDispatches.length}）`),
                    ...linkedDispatches.map((d: any) =>
                      h('div', { key: d.id, style: { padding: '4px 0', borderBottom: '1px solid var(--sa-border)' } },
                        h('div', { className: 'sa-card-meta sa-mono' }, `${d.mode} · ${d.modelLabel} · ${fmtAgo(d.createdAt)}`),
                        h('div', { className: 'sa-drawer-text', style: { fontSize: '12px', marginTop: '3px' } }, d.mandate),
                      ),
                    ),
                  )
                : null,
            ]
          } else if (detailTarget.kind === 'inbox') {
            const item = routerInbox.find((m: any) => m.id === detailTarget.id)
            if (!item) return null
            title = item.title
            content = [
              h('div', { key: 'meta', className: 'sa-row' },
                h('span', { className: 'sa-badge accent' }, inboxKindLabel(item.kind)),
                h('span', { className: 'sa-card-meta sa-mono' }, `${fmtAgo(item.createdAt)} 前`),
              ),
              h('div', { key: 'body', className: 'sa-drawer-block' },
                h('div', { className: 'sa-drawer-label' }, '完整内容'),
                h('div', { className: 'sa-drawer-text' }, item.body),
              ),
              item.sessionId
                ? h('div', { key: 'actions', className: 'sa-row' },
                    h('button', { type: 'button', className: 'sa-btn primary sm', onClick: () => openSession(item.sessionId) }, ExternalIcon(12), '打开关联会话'),
                    h('button', { type: 'button', className: 'sa-btn sm', onClick: () => setDetailTarget({ kind: 'session', id: item.sessionId }) }, '查看会话详情'),
                  )
                : null,
            ]
          } else if (detailTarget.kind === 'session') {
            const s = sessions.find((item: any) => item.id === detailTarget.id)
            if (!s) return null
            const ws = workspaces.find((w: any) => w.id === s.workspaceId)
            const sessQuestions = openQuestions.filter((q: any) => q.sessionId === s.id)
            const wt = s.worktree
            const tl = s.timeline
            title = `${s.ticketKey ? `${s.ticketKey} · ` : ''}${s.title}`
            content = [
              h('div', { key: 'meta', className: 'sa-row' },
                s.ticketKey ? h('span', { className: 'sa-ticket-pill' }, `#${s.ticketKey}`) : null,
                h('span', { className: `sa-badge ${stateTone(s.state)}` }, stateLabel(s.state)),
                s.orchestratorEnabled ? h('span', { className: 'sa-badge accent' }, s.phase || 'Orchestrator') : null,
                ws ? h('span', { className: 'sa-badge' }, ws.name) : null,
              ),
              (s.goal || (s.entities && s.entities.length > 0) || (s.touchedFiles && s.touchedFiles.length > 0))
                ? h('div', { key: 'fp', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-drawer-label' }, '会话指纹'),
                    s.goal ? h('div', { className: 'sa-drawer-text', style: { fontSize: '12px' } }, s.goal) : null,
                    s.entities?.length
                      ? h('div', { className: 'sa-tag-list' }, ...s.entities.map((ent: string) => h('span', { key: ent, className: 'sa-badge' }, ent)))
                      : null,
                    s.touchedFiles?.length
                      ? h('div', { className: 'sa-tag-list' }, ...s.touchedFiles.map((f: string) => h('span', { key: f, className: 'sa-ticket-pill' }, f)))
                      : null,
                  )
                : null,
              tl && tl.totalCount > 0
                ? h('div', { key: 'tl', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-drawer-label' }, `Timeline 进度（${tl.doneCount}/${tl.totalCount}${tl.blockedCount > 0 ? ` · 阻塞 ${tl.blockedCount}` : ''}）`),
                    h('div', { className: 'sa-bar-track' },
                      h('div', { className: 'sa-bar-fill', style: { width: `${Math.round((tl.doneCount / Math.max(1, tl.totalCount)) * 100)}%` } }),
                    ),
                    tl.treeTitle ? h('div', { className: 'sa-card-meta' }, tl.treeTitle) : null,
                    tl.activeTask ? h('div', { className: 'sa-drawer-text', style: { fontSize: '12px' } }, `当前：${tl.activeTask}`) : null,
                  )
                : null,
              wt
                ? h('div', { key: 'wt', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-row', style: { justifyContent: 'space-between' } },
                      h('span', { className: 'sa-drawer-label' }, 'Git Worktree 隔离'),
                      h('span', {
                        className: `sa-wt-pill ${wt.state === 'dirty_retained' ? 'warn' : (wt.state === 'cleaned' ? 'muted' : '')}`,
                      }, wt.state === 'dirty_retained' ? '有未合入改动' : (wt.state === 'cleaned' ? '已清理' : (wt.state === 'failed' ? '创建失败' : '隔离中'))),
                    ),
                    wt.branch ? h('div', { className: 'sa-card-meta sa-mono' }, `分支：${wt.branch}`) : null,
                    wt.path ? h('div', { className: 'sa-card-meta sa-mono', style: { wordBreak: 'break-all' } }, wt.path) : null,
                    (wt.dirtyCount || wt.unmergedCommits)
                      ? h('div', { className: 'sa-card-meta', style: { color: 'var(--sa-warn-fg)' } },
                          `未提交文件 ${wt.dirtyCount ?? 0} · 未合入提交 ${wt.unmergedCommits ?? 0}`,
                        )
                      : null,
                    wt.error ? h('div', { className: 'sa-card-meta', style: { color: 'var(--sa-err-fg)' } }, wt.error) : null,
                    wt.state !== 'cleaned' && wt.state !== 'failed'
                      ? h('div', { className: 'sa-row', style: { marginTop: '4px' } },
                          h('button', { type: 'button', className: 'sa-mini-btn', onClick: () => handleInspectWorktree(s.id) }, '刷新状态'),
                          h('button', { type: 'button', className: 'sa-mini-btn accent', onClick: () => handleCleanupWorktree(s.id, false) }, '安全清理'),
                          wt.state === 'dirty_retained'
                            ? (forceCleanArmId === s.id
                              ? h('button', { type: 'button', className: 'sa-mini-btn danger', onClick: () => handleCleanupWorktree(s.id, true) }, '确认强制删除')
                              : h('button', { type: 'button', className: 'sa-mini-btn danger', onClick: () => setForceCleanArmId(s.id) }, '强制清理'))
                            : null,
                        )
                      : null,
                  )
                : null,
              h('div', { key: 'stats', className: 'sa-drawer-block' },
                h('div', { className: 'sa-kv', style: { padding: '4px 0' } }, h('span', { className: 'sa-kv-k' }, '模型 / 组合'), h('span', { className: 'sa-kv-v' }, s.modelLabel || 'default')),
                h('div', { className: 'sa-kv', style: { padding: '4px 0' } }, h('span', { className: 'sa-kv-k' }, '轮次 / Token'), h('span', { className: 'sa-kv-v' }, `${s.turns ?? 0} 轮 · ${fmtTokens((s.inputTokens ?? 0) + (s.outputTokens ?? 0))} tok`)),
                s.currentTool ? h('div', { className: 'sa-kv', style: { padding: '4px 0' } }, h('span', { className: 'sa-kv-k' }, '当前工具'), h('span', { className: 'sa-kv-v' }, s.currentTool)) : null,
                h('div', { className: 'sa-kv', style: { padding: '4px 0' } }, h('span', { className: 'sa-kv-k' }, 'Session ID'), h('span', { className: 'sa-kv-v' }, s.id)),
              ),
              s.lastSummary
                ? h('div', { key: 'summary', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-drawer-label' }, '最新摘要'),
                    h('div', { className: 'sa-drawer-text' }, s.lastSummary),
                  )
                : null,
              s.error
                ? h('div', { key: 'err', className: 'sa-drawer-block' },
                    h('div', { className: 'sa-drawer-label', style: { color: 'var(--sa-err-fg)' } }, '错误'),
                    h('div', { className: 'sa-drawer-text', style: { color: 'var(--sa-err-fg)' } }, s.error),
                  )
                : null,
              ...sessQuestions.map((q: any) => h(QuestionAnswerBox, { key: q.id, q, onSubmit: handleAnswer })),
              h('div', { key: 'actions', className: 'sa-row' },
                h('button', { type: 'button', className: 'sa-btn primary sm', onClick: () => openSession(s.id) }, ExternalIcon(12), '打开会话'),
                h('button', {
                  type: 'button', className: 'sa-btn sm',
                  onClick: () => {
                    setPinnedSessionId(s.id)
                    setDetailTarget(null)
                  },
                }, `追问 #${s.ticketKey}`),
                s.state === 'running' || s.state === 'starting' || s.state === 'queued'
                  ? h('button', { type: 'button', className: 'sa-btn danger sm', onClick: () => handleStop(s.id) }, '停止')
                  : null,
              ),
              h('div', { key: 'steer', className: 'sa-drawer-block' },
                h('div', { className: 'sa-drawer-label' }, '向此会话插话 / 追加'),
                h('div', { className: 'sa-row' },
                  h('input', {
                    className: 'sa-input', style: { flex: 1 },
                    placeholder: '输入指令，按 Enter 发送…',
                    value: (steerDraft as any)[s.id] ?? '',
                    onChange: (e: any) => setSteerDraft({ ...steerDraft, [s.id]: e.target.value }),
                    onKeyDown: (e: any) => { if (e.key === 'Enter') handleSteer(s.id) },
                  }),
                  h('button', { type: 'button', className: 'sa-btn primary sm', onClick: () => handleSteer(s.id) }, '发送'),
                ),
              ),
            ]
          }

          return h('div', { className: 'sa-drawer-backdrop', onClick: () => setDetailTarget(null) },
            h('aside', { className: 'sa-drawer', role: 'dialog', 'aria-label': title, onClick: (e: any) => e.stopPropagation() },
              h('div', { className: 'sa-drawer-hd' },
                h('div', { className: 'sa-drawer-title' }, title),
                h('button', { type: 'button', className: 'sa-btn sm', onClick: () => setDetailTarget(null) }, '关闭'),
              ),
              h('div', { className: 'sa-drawer-body' }, content),
            ),
          )
        }

        const shortModelName = (prov: string, model: string, catalog: any[]): string => {
          if (!prov || !model) return '默认'
          const pe = catalog.find((p: any) => p.id === prov)
          const me = pe?.models?.find((m: any) => m.id === model)
          return sloganOf(me?.name || model, 18)
        }

        const openRolePicker = (role: 'router' | 'worker') => {
          if (openPicker === role) {
            setOpenPicker('')
            return
          }
          const catalog = Array.isArray(data?.llmCatalog) ? data.llmCatalog : []
          const curProv = role === 'router' ? (settings.routerProvider ?? '') : (settings.workerProvider ?? '')
          const curModel = role === 'router' ? (settings.routerModel ?? '') : (settings.workerModel ?? '')
          const initProv = curProv || catalog[0]?.id || ''
          const provEntry = catalog.find((p: any) => p.id === initProv)
          const initModel = (curProv === initProv && curModel) ? curModel : (provEntry?.models?.[0]?.id ?? '')
          setPickerProv(initProv)
          setPickerModel(initModel)
          setOpenPicker(role)
        }

        const renderModelPopover = (role: 'router' | 'worker') => {
          const catalog = Array.isArray(data?.llmCatalog) ? data.llmCatalog : []
          const curCombo = (() => {
            const s = typeof settings.defaultOrchestratorCombo === 'string' ? settings.defaultOrchestratorCombo.trim() : ''
            return (!s || s === 'dsh-orchestrator') ? 'orchestrator' : s
          })()
          const liveCombos = Array.isArray(data?.orchestratorCombos) && data.orchestratorCombos.length > 0
            ? data.orchestratorCombos
            : [{ id: 'orchestrator', name: 'Orchestrator（默认）' }]
          const fallbackEfforts = [
            { id: 'off', name: 'off' }, { id: 'minimal', name: 'minimal' }, { id: 'low', name: 'low' },
            { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' }, { id: 'xhigh', name: 'xhigh' },
          ]

          const renderThreeColumnPicker = (
            curProv: string,
            curModel: string,
            curEffort: string,
            onPickModel: (prov: string, model: string, effort: string) => void,
            onPickEffort: (prov: string, model: string, effort: string) => void,
          ) => {
            if (catalog.length === 0) {
              return h('div', { className: 'sa-card-meta', style: { padding: '16px', textAlign: 'center' } }, '未读取到可用模型目录')
            }
            const activeProvId = pickerProv && catalog.some((p: any) => p.id === pickerProv)
              ? pickerProv
              : (curProv && catalog.some((p: any) => p.id === curProv) ? curProv : (catalog[0]?.id ?? ''))
            const activeProvEntry = catalog.find((p: any) => p.id === activeProvId)
            const modelsList = activeProvEntry?.models ?? []
            const previewModelId = pickerModel && modelsList.some((m: any) => m.id === pickerModel)
              ? pickerModel
              : (activeProvId === curProv && curModel && modelsList.some((m: any) => m.id === curModel)
                ? curModel
                : (modelsList[0]?.id ?? ''))
            const previewModelEntry = modelsList.find((m: any) => m.id === previewModelId)
            const rawEfforts = previewModelEntry?.efforts
            const effortsKnown = Array.isArray(rawEfforts)
            const effortsList = effortsKnown ? rawEfforts : fallbackEfforts
            const noEfforts = effortsKnown && rawEfforts.length === 0
            const isSavedModelPreviewed = activeProvId === curProv && previewModelId === curModel

            return h('div', { className: 'sa-cmp-cols' },
              // Left column: Provider
              h('div', { className: 'sa-cmp-col', role: 'listbox', 'aria-label': 'Provider' },
                h('div', { className: 'sa-cmp-col-hd' }, 'Provider'),
                ...catalog.map((p: any) => {
                  const browsing = p.id === activeProvId
                  const hasSaved = p.id === curProv && !!curModel
                  const selectBrowse = () => {
                    setPickerProv(p.id)
                    setPickerModel(p.id === curProv && curModel ? curModel : (p.models?.[0]?.id ?? ''))
                  }
                  return h('button', {
                    key: p.id, type: 'button',
                    className: `sa-cmp-item ${browsing ? 'active' : ''}`,
                    onMouseEnter: selectBrowse,
                    onClick: selectBrowse,
                  },
                    h('span', { className: 'sa-ellipsis' }, p.name || p.id),
                    hasSaved ? h('span', { className: 'sa-cmp-dot', title: '当前已选模型所属 Provider' }) : null,
                  )
                }),
              ),
              // Middle column: Model
              h('div', { className: 'sa-cmp-col', role: 'listbox', 'aria-label': '模型' },
                h('div', { className: 'sa-cmp-col-hd' }, '模型'),
                ...(modelsList.length === 0
                  ? [h('div', { key: 'none', className: 'sa-card-meta', style: { padding: '6px' } }, '该 Provider 暂无模型')]
                  : modelsList.map((m: any) => {
                      const saved = activeProvId === curProv && m.id === curModel
                      const browsing = m.id === previewModelId
                      return h('button', {
                        key: `${activeProvId}/${m.id}`, type: 'button',
                        className: `sa-cmp-item ${saved || browsing ? 'active' : ''}`,
                        style: !saved && browsing ? { opacity: 0.85 } : undefined,
                        onMouseEnter: () => setPickerModel(m.id),
                        onClick: () => {
                          setPickerModel(m.id)
                          const nextEffort = saved && curEffort && Array.isArray(m.efforts)
                            ? (m.efforts.some((ef: any) => ef.id === curEffort) ? curEffort : '')
                            : (saved ? curEffort : '')
                          onPickModel(activeProvId, m.id, nextEffort)
                        },
                      },
                        h('span', { className: 'sa-ellipsis' }, m.name || m.id),
                        saved ? CheckIcon(12) : null,
                      )
                    })),
              ),
              // Right column: Thinking Level
              h('div', { className: 'sa-cmp-col', role: 'listbox', 'aria-label': 'Thinking Level' },
                h('div', { className: 'sa-cmp-col-hd' }, 'Thinking'),
                ...(!previewModelId
                  ? [h('div', { key: 'pick', className: 'sa-card-meta', style: { padding: '6px' } }, '请选择模型')]
                  : (noEfforts && !(isSavedModelPreviewed && curEffort)
                    ? [h('div', { key: 'unsupported', className: 'sa-card-meta', style: { padding: '6px' } }, '不支持 / 默认')]
                    : [
                        h('button', {
                          key: 'default', type: 'button',
                          className: `sa-cmp-item ${isSavedModelPreviewed && !curEffort ? 'active' : ''}`,
                          onClick: () => {
                            onPickEffort(activeProvId, previewModelId, '')
                            setOpenPicker('')
                          },
                        },
                          h('span', { className: 'sa-ellipsis' }, `默认${previewModelEntry?.defaultEffort ? ` (${previewModelEntry.defaultEffort})` : ''}`),
                          isSavedModelPreviewed && !curEffort ? CheckIcon(12) : null,
                        ),
                        ...effortsList.map((ef: any) => {
                          const active = isSavedModelPreviewed && curEffort === ef.id
                          return h('button', {
                            key: ef.id, type: 'button',
                            className: `sa-cmp-item ${active ? 'active' : ''}`,
                            onClick: () => {
                              onPickEffort(activeProvId, previewModelId, ef.id)
                              setOpenPicker('')
                            },
                          },
                            h('span', { className: 'sa-ellipsis sa-mono' }, ef.name || ef.id),
                            active ? CheckIcon(12) : null,
                          )
                        }),
                      ])),
              ),
            )
          }

          if (role === 'router') {
            return h('div', { className: 'sa-cmp-menu sa-cmp-menu-3col', role: 'menu', 'aria-label': '选择 Router 模型' },
              h('div', { className: 'sa-cmp-menu-hd' },
                h('span', null, 'Router 模型'),
                h('button', {
                  type: 'button', className: 'sa-mini-btn',
                  onClick: () => { updateConfig({ routerProvider: '', routerModel: '', routerEffort: '' }); setOpenPicker('') },
                }, '恢复默认'),
              ),
              renderThreeColumnPicker(
                settings.routerProvider ?? '',
                settings.routerModel ?? '',
                settings.routerEffort ?? '',
                (routerProvider, routerModel, routerEffort) => updateConfig({ routerProvider, routerModel, routerEffort }),
                (routerProvider, routerModel, routerEffort) => updateConfig({ routerProvider, routerModel, routerEffort }),
              ),
            )
          }

          if (composerOrch) {
            return h('div', { className: 'sa-cmp-menu', role: 'menu', 'aria-label': '选择 Worker 组合' },
              h('div', { className: 'sa-cmp-menu-hd' },
                h('span', null, 'Worker 模型'),
                h('button', {
                  type: 'button', className: 'sa-mini-btn accent',
                  onClick: () => {
                    setComposerOrch(false)
                    updateConfig({ defaultWorkerOrchestrator: false })
                  },
                }, 'Orchestrator: ON'),
              ),
              h('div', { className: 'sa-cmp-group-title' }, 'Orchestrator 组合'),
              ...liveCombos.map((c: any) => {
                const active = curCombo === c.id
                return h('button', {
                  key: c.id, type: 'button',
                  className: `sa-cmp-item ${active ? 'active' : ''}`,
                  onClick: () => {
                    updateConfig({ defaultWorkerOrchestrator: true, defaultOrchestratorCombo: c.id })
                    setOpenPicker('')
                  },
                },
                  h('span', { className: 'sa-ellipsis' }, c.name || c.id),
                  active ? CheckIcon(12) : null,
                )
              }),
            )
          }

          return h('div', { className: 'sa-cmp-menu sa-cmp-menu-3col', role: 'menu', 'aria-label': '选择 Worker 模型' },
            h('div', { className: 'sa-cmp-menu-hd' },
              h('span', null, 'Worker 模型'),
              h('button', {
                type: 'button', className: 'sa-mini-btn',
                onClick: () => {
                  setComposerOrch(true)
                  updateConfig({ defaultWorkerOrchestrator: true })
                },
              }, 'Orchestrator: OFF'),
            ),
            renderThreeColumnPicker(
              settings.workerProvider ?? '',
              settings.workerModel ?? '',
              settings.workerEffort ?? '',
              (workerProvider, workerModel, workerEffort) => updateConfig({ defaultWorkerOrchestrator: false, workerProvider, workerModel, workerEffort }),
              (workerProvider, workerModel, workerEffort) => updateConfig({ defaultWorkerOrchestrator: false, workerProvider, workerModel, workerEffort }),
            ),
          )
        }

        const renderFlowTab = () => h('div', { style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
          h('div', { className: 'sa-flow-wrap', ref: flowWrapRef },
            renderFlowLinks(),
            h('div', { className: 'sa-flow' },
              // 01 Intake Request Cards — compact slogan + status
              h('section', { className: 'sa-col' },
                h('div', { className: 'sa-col-hd' },
                  h('div', { className: 'sa-col-title' }, h('span', { className: 'sa-step-num' }, '01'), '需求流入'),
                  h('span', { className: 'sa-badge' }, `${requests.length}`),
                ),
                h('div', { className: 'sa-col-scroll', ref: col1Ref },
                  requests.length === 0
                    ? h('div', { className: 'sa-empty' },
                        h('div', { className: 'sa-empty-icon' }, FlowIcon(16)),
                        h('div', null, '暂无需求卡片'),
                        h('div', null, '在底部输入任务并按 Enter 投入 Router'),
                      )
                    : requests.slice(0, 40).map((req: any) => {
                        const active = activeFocusReqId === req.id
                        const dimmed = !!activeFocusReqId && !active
                        return h('article', {
                          key: req.id,
                          'data-sa-req': req.id,
                          className: `sa-card sa-card-compact ${selectedReqId === req.id ? 'selected' : ''} ${dimmed ? 'dimmed' : ''} ${req.state === 'attention' ? 'attention' : ''}`,
                          onMouseEnter: () => setHoveredReqId(req.id),
                          onMouseLeave: () => setHoveredReqId((cur: string) => (cur === req.id ? '' : cur)),
                          onClick: () => {
                            setSelectedReqId(req.id)
                            setDetailTarget({ kind: 'request', id: req.id })
                          },
                        },
                          h('div', { className: 'sa-card-hd' },
                            h('div', { className: 'sa-card-title' },
                              req.state === 'attention' ? h('span', { className: 'sa-hand-badge sa-pulse', style: { width: '18px', height: '18px' } }, HandIcon(10)) : null,
                              h('span', { className: 'sa-ellipsis' }, sloganOf(req.text, 40)),
                            ),
                            h('span', { className: `sa-badge ${stateTone(req.state)}` }, stateLabel(req.state)),
                          ),
                          h('div', { className: 'sa-card-meta' },
                            h('span', { className: 'sa-mono' }, fmtAgo(req.createdAt)),
                            req.explicitTicketKey
                              ? h('span', { className: 'sa-ticket-pill' }, `#${req.explicitTicketKey}`)
                              : null,
                            req.attachedSessionId
                              ? h('span', { className: 'sa-badge accent', style: { height: '18px', padding: '0 6px', fontSize: '10px' } }, '追加')
                              : h('span', null, `派发 ${req.dispatchIds?.length ?? 0}`),
                            req.routerNote
                              ? h('span', { className: 'sa-ellipsis', style: { color: 'var(--sa-accent)', fontWeight: 500 } }, sloganOf(req.routerNote, 26))
                              : null,
                          ),
                          req.state === 'clarifying' && Array.isArray(req.disambiguationOptions) && req.disambiguationOptions.length > 0
                            ? h('div', { className: 'sa-clarify-row', onClick: (e: any) => e.stopPropagation() },
                                ...req.disambiguationOptions.slice(0, 3).map((opt: any) =>
                                  h('button', {
                                    key: opt.sessionId, type: 'button', className: 'sa-mini-btn',
                                    onClick: () => handleDisambiguate(req.id, 'attach', opt.sessionId),
                                  }, `#${opt.ticketKey}`),
                                ),
                                h('button', {
                                  type: 'button', className: 'sa-mini-btn accent',
                                  onClick: () => handleDisambiguate(req.id, 'new'),
                                }, '新建'),
                              )
                            : null,
                        )
                      }),
                ),
              ),

              // 02 Router Transform & Pending Attention — compact slogan + status
              h('section', { className: 'sa-col' },
                h('div', { className: 'sa-col-hd' },
                  h('div', { className: 'sa-col-title' }, h('span', { className: 'sa-step-num' }, '02'), 'Router 转化与待拍板'),
                  h('span', { className: `sa-badge ${stateTone(routerState)}` },
                    h('span', { className: `sa-dot ${routerState !== 'idle' && routerState !== 'paused' ? 'sa-pulse' : ''}` }),
                    stateLabel(routerState),
                  ),
                ),
                h('div', { className: 'sa-col-scroll', ref: col2Ref },
                  openQuestions.length > 0
                    ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '2px' } },
                        ...openQuestions.slice(0, 3).map((q: any) =>
                          h(QuestionAnswerBox, { key: q.id, q, onSubmit: handleAnswer, compact: true }),
                        ),
                      )
                    : null,
                  dispatches.length === 0 && routerInbox.length === 0
                    ? h('div', { className: 'sa-empty' },
                        h('div', { className: 'sa-empty-icon' }, CpuIcon(16)),
                        h('div', null, 'Router 就绪'),
                        h('div', null, '接收需求后在此展示转化轨迹'),
                      )
                    : routerInbox.slice(0, 24).map((item: any) => {
                        const matches = !activeFocusReqId || item.requestId === activeFocusReqId
                        return h('article', {
                          key: item.id,
                          'data-sa-mid': item.id,
                          className: `sa-card sa-card-compact ${!matches ? 'dimmed' : ''} ${item.kind === 'question_escalated' ? 'attention' : ''}`,
                          onMouseEnter: () => { if (item.requestId) setHoveredReqId(item.requestId) },
                          onMouseLeave: () => setHoveredReqId((cur: string) => (cur === item.requestId ? '' : cur)),
                          onClick: () => {
                            if (item.requestId) setSelectedReqId(item.requestId)
                            setDetailTarget({ kind: 'inbox', id: item.id })
                          },
                        },
                          h('div', { className: 'sa-card-hd' },
                            h('span', { className: 'sa-card-title' },
                              h('span', { className: 'sa-ellipsis' }, sloganOf(item.title, 38)),
                            ),
                            h('span', { className: `sa-badge ${item.kind === 'worker_failed' ? 'err' : (item.kind === 'worker_done' ? 'ok' : (item.kind === 'update' ? 'accent' : ''))}` }, inboxKindLabel(item.kind)),
                          ),
                          h('div', { className: 'sa-card-foot' },
                            h('span', { className: 'sa-card-sub', style: { flex: 1 } }, sloganOf(item.body, 52)),
                            h('span', { className: 'sa-card-meta sa-mono', style: { flexShrink: 0 } }, fmtAgo(item.createdAt)),
                          ),
                        )
                      }),
                ),
              ),

              // 03 Workers -> Sessions — compact slogan + status
              h('section', { className: 'sa-col' },
                h('div', { className: 'sa-col-hd' },
                  h('div', { className: 'sa-col-title' }, h('span', { className: 'sa-step-num' }, '03'), 'Workers & Sessions'),
                  h('span', { className: 'sa-badge accent' }, `槽位 ${data?.activeSlots ?? 0}/${data?.maxSlots ?? 10}`),
                ),
                h('div', { className: 'sa-col-scroll', ref: col3Ref },
                  workspaces.length === 0
                    ? h('div', { className: 'sa-empty' },
                        h('div', { className: 'sa-empty-icon' }, FolderIcon(16)),
                        h('div', null, '尚未注册 Workspace'),
                        h('div', { className: 'sa-row', style: { marginTop: '4px' } },
                          h('button', { type: 'button', className: 'sa-btn primary sm', onClick: importWorkspaces }, '一键导入 DSH 现有 Workspace'),
                          h('button', { type: 'button', className: 'sa-btn sm', onClick: () => { setTab('settings'); setConfigSection('workspaces') } }, '手动添加'),
                        ),
                      )
                    : workspaces.map((ws: any) => {
                        const wsSessions = sessions.filter((s: any) => s.workspaceId === ws.id).slice(0, 12)
                        return h('div', { key: ws.id, className: 'sa-ws-group' },
                          h('div', { className: 'sa-ws-hd' },
                            h('div', { className: 'sa-row' },
                              h('span', { className: 'sa-ws-name' }, FolderIcon(13), ws.name),
                              h('span', { className: `sa-badge ${stateTone(ws.state)}` }, stateLabel(ws.state)),
                              ws.pendingQuestions > 0
                                ? h('span', { className: 'sa-badge err sa-pulse' }, HandIcon(11), `${ws.pendingQuestions}`)
                                : null,
                            ),
                            h('span', { className: 'sa-card-meta sa-mono' }, `${ws.activeSessions}/${ws.maxConcurrency}${ws.defaultOrchestrator ? ' · Orch' : ''}`),
                          ),
                          h('div', { className: 'sa-ws-sessions' },
                            wsSessions.length === 0
                              ? h('div', { className: 'sa-card-meta', style: { padding: '4px' } }, '空闲，等待派单')
                              : wsSessions.map((s: any) => {
                                  const highlighted = !!activeFocusReqId && selectedSessionIds.has(s.id)
                                  const dimmed = !!activeFocusReqId && !selectedSessionIds.has(s.id)
                                  return h('article', {
                                    key: s.id,
                                    'data-sa-sess': s.id,
                                    className: `sa-card sa-card-compact ${highlighted ? 'selected' : ''} ${dimmed ? 'dimmed' : ''} ${s.state === 'pending' ? 'attention' : ''}`,
                                    onMouseEnter: () => { if (s.requestId) setHoveredReqId(s.requestId) },
                                    onMouseLeave: () => setHoveredReqId((cur: string) => (cur === s.requestId ? '' : cur)),
                                    onClick: () => {
                                      if (s.requestId) setSelectedReqId(s.requestId)
                                      setDetailTarget({ kind: 'session', id: s.id })
                                    },
                                  },
                                    h('div', { className: 'sa-card-hd' },
                                      h('span', { className: 'sa-card-title' },
                                        s.state === 'pending'
                                          ? h('span', { className: 'sa-hand-badge sa-pulse', style: { width: '18px', height: '18px' }, title: '有待回复问题', 'aria-label': '有待回复问题' }, HandIcon(10))
                                          : null,
                                        s.ticketKey ? h('span', { className: 'sa-ticket-pill' }, `#${s.ticketKey}`) : null,
                                        h('span', { className: 'sa-ellipsis' }, sloganOf(s.title, 34)),
                                      ),
                                      h('span', { className: `sa-badge ${stateTone(s.state)}` }, stateLabel(s.state)),
                                    ),
                                    h('div', { className: 'sa-card-foot' },
                                      h('div', { className: 'sa-card-meta', style: { flex: 1, overflow: 'hidden' } },
                                        s.orchestratorEnabled
                                          ? h('span', { className: 'sa-badge accent', style: { height: '18px', padding: '0 6px', fontSize: '10px' } }, s.phase || 'Orch')
                                          : null,
                                        s.timeline && s.timeline.totalCount > 0
                                          ? h('span', { className: 'sa-ticket-pill', title: s.timeline.activeTask || s.timeline.treeTitle || '' }, `${s.timeline.doneCount}/${s.timeline.totalCount}`)
                                          : null,
                                        s.worktree && s.worktree.state !== 'failed'
                                          ? h('span', {
                                              className: `sa-wt-pill ${s.worktree.state === 'dirty_retained' ? 'warn' : (s.worktree.state === 'cleaned' ? 'muted' : '')}`,
                                            }, s.worktree.state === 'dirty_retained' ? 'wt 待处理' : (s.worktree.state === 'cleaned' ? 'wt 已清' : 'wt'))
                                          : null,
                                        s.currentTool
                                          ? h('span', { className: 'sa-card-meta-item sa-mono sa-ellipsis' }, WrenchIcon(10), s.currentTool)
                                          : (s.timeline?.activeTask
                                            ? h('span', { className: 'sa-ellipsis' }, s.timeline.activeTask)
                                            : h('span', { className: 'sa-mono' }, `${s.turns ?? 0}轮 · ${fmtTokens((s.inputTokens ?? 0) + (s.outputTokens ?? 0))}`)),
                                        h('span', { className: 'sa-mono' }, fmtAgo(s.createdAt)),
                                      ),
                                      h('div', { className: 'sa-row', style: { gap: '4px', flexWrap: 'nowrap' } },
                                        h('button', {
                                          type: 'button', className: 'sa-mini-btn accent',
                                          onClick: (e: any) => { e.stopPropagation(); openSession(s.id) },
                                        }, ExternalIcon(10), '打开'),
                                        s.state === 'running' || s.state === 'starting'
                                          ? h('button', {
                                              type: 'button', className: 'sa-mini-btn danger',
                                              onClick: (e: any) => { e.stopPropagation(); handleStop(s.id) },
                                            }, '停')
                                          : null,
                                      ),
                                    ),
                                  )
                                }),
                          ),
                        )
                      }),
                ),
              ),
            ),
          ),
          renderDetailDrawer(),

          // DSH-style multiline floating composer with quick Router & Worker model pickers
          h('div', { className: 'sa-composer-dock', ref: composerDockRef },
            requests.length === 0
              ? h('div', { className: 'sa-composer-chips' },
                  h('span', { className: 'sa-card-meta' }, '示例：'),
                  ...['检查最近提交并汇总潜在风险', '给当前仓补充单元测试', '排查构建告警并给出修复 PR'].map(sample =>
                    h('button', { key: sample, type: 'button', className: 'sa-chip', onClick: () => setComposerText(sample) }, sample),
                  ),
                )
              : null,
            pinnedSessionId
              ? (() => {
                  const ps = sessions.find((item: any) => item.id === pinnedSessionId)
                  if (!ps) return null
                  return h('div', { className: 'sa-pin-bar' },
                    `追问 #${ps.ticketKey} · ${sloganOf(ps.title, 28)}`,
                    h('button', { type: 'button', className: 'sa-pin-x', 'aria-label': '取消指定追问', onClick: () => setPinnedSessionId('') }, '×'),
                  )
                })()
              : null,
            h('div', { className: 'sa-composer-card' },
              h('textarea', {
                className: 'sa-composer-textarea',
                rows: 1,
                placeholder: '输入需求（支持 #T-12 指定追问），Enter 发送 / Shift+Enter 换行…',
                value: composerText,
                onChange: (e: any) => {
                  setComposerText(e.target.value)
                  const el = e.target
                  if (el && el.style) {
                    el.style.height = 'auto'
                    el.style.height = `${Math.min(140, el.scrollHeight || 24)}px`
                  }
                },
                onKeyDown: (e: any) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent?.isComposing) {
                    e.preventDefault?.()
                    handleSubmit()
                  }
                },
              }),
              h('div', { className: 'sa-composer-bar' },
                h('div', { className: 'sa-composer-controls' },
                  h('div', { className: 'sa-cmp-anchor' },
                    h('button', {
                      type: 'button',
                      className: `sa-cmp-pill ${openPicker === 'router' ? 'open' : ''}`,
                      title: '切换 Router 模型与 Thinking 档位',
                      onClick: () => openRolePicker('router'),
                    },
                      h('span', { className: 'sa-ellipsis' },
                        `Router · ${shortModelName(settings.routerProvider ?? '', settings.routerModel ?? '', Array.isArray(data?.llmCatalog) ? data.llmCatalog : [])}${settings.routerEffort ? ` · ${settings.routerEffort}` : ''}`,
                      ),
                      ChevronDownIcon(11),
                    ),
                    openPicker === 'router' ? renderModelPopover('router') : null,
                  ),
                  h('div', { className: 'sa-cmp-anchor' },
                    h('button', {
                      type: 'button',
                      className: `sa-cmp-pill ${openPicker === 'worker' ? 'open' : ''}`,
                      title: '切换 Worker 模型 / Orchestrator 组合与 Thinking 档位',
                      onClick: () => openRolePicker('worker'),
                    },
                      h('span', { className: 'sa-ellipsis' },
                        composerOrch
                          ? `Orch · ${sloganOf((Array.isArray(data?.orchestratorCombos) ? data.orchestratorCombos.find((c: any) => c.id === (settings.defaultOrchestratorCombo || 'orchestrator'))?.name : '') || settings.defaultOrchestratorCombo || 'orchestrator', 16)}`
                          : `Worker · ${shortModelName(settings.workerProvider ?? '', settings.workerModel ?? '', Array.isArray(data?.llmCatalog) ? data.llmCatalog : [])}${settings.workerEffort ? ` · ${settings.workerEffort}` : ''}`,
                      ),
                      ChevronDownIcon(11),
                    ),
                    openPicker === 'worker' ? renderModelPopover('worker') : null,
                  ),
                  h('select', { className: 'sa-cmp-select', 'aria-label': '目标 Workspace', value: composerWs, onChange: (e: any) => setComposerWs(e.target.value) },
                    h('option', { value: '' }, '自动路由'),
                    ...workspaces.map((ws: any) => h('option', { key: ws.id, value: ws.id }, ws.name)),
                  ),
                  h('select', { className: 'sa-cmp-select', 'aria-label': '派发模式', value: composerMode, onChange: (e: any) => setComposerMode(e.target.value) },
                    h('option', { value: 'fast' }, '快速派单'),
                    h('option', { value: 'wayfinder' }, '先拆解'),
                  ),
                ),
                h('button', {
                  type: 'button', className: 'sa-send-btn',
                  disabled: sending || !composerText.trim(),
                  'aria-label': '投入 Router',
                  title: '投入 Router (Enter)',
                  onClick: handleSubmit,
                }, ArrowUpIcon(14)),
              ),
            ),
          ),
        )

        const renderQuestionsTab = () => h('div', { className: 'sa-page' },
          h('div', { className: 'sa-page-inner' },
            h('section', { className: 'sa-section' },
              h('div', { className: 'sa-section-hd' },
                h('div', null,
                  h('div', { className: 'sa-section-title' }, `待拍板队列（${openQuestions.length}）`),
                  h('div', { className: 'sa-section-desc' }, '按 P0 安全/审批 > P1 需求澄清 > P2 其它 排序（同级 FIFO）。回答后立即恢复对应 Worker。'),
                ),
                h('button', { type: 'button', className: 'sa-btn sm', onClick: refresh }, RefreshIcon(12), '刷新'),
              ),
              openQuestions.length === 0
                ? h('div', { className: 'sa-empty' },
                    h('div', { className: 'sa-empty-icon' }, CheckIcon(16)),
                    h('div', null, '当前没有待回复的 Worker 提问'),
                  )
                : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                    ...openQuestions.map((q: any) => h(QuestionAnswerBox, { key: q.id, q, onSubmit: handleAnswer })),
                  ),
            ),
            h('section', { className: 'sa-section' },
              h('div', { className: 'sa-section-hd' },
                h('div', null,
                  h('div', { className: 'sa-section-title' }, `历史与代答审计（${closedQuestions.length}）`),
                  h('div', { className: 'sa-section-desc' }, '记录每次提问的应答方与等待耗时，用于优化 Router 拦截阈值。'),
                ),
              ),
              closedQuestions.length === 0
                ? h('div', { className: 'sa-empty' }, '暂无历史记录')
                : h('table', { className: 'sa-table' },
                    h('thead', null, h('tr', null,
                      h('th', null, '状态'), h('th', null, '问题'), h('th', null, '分类'),
                      h('th', null, '应答方'), h('th', null, '等待耗时'), h('th', null, '时间'),
                    )),
                    h('tbody', null, ...closedQuestions.slice(0, 40).map((q: any) =>
                      h('tr', { key: q.id },
                        h('td', null, h('span', { className: `sa-badge ${stateTone(q.state)}` }, q.overridden ? '已纠正' : stateLabel(q.state))),
                        h('td', null, q.items?.[0]?.question ?? ''),
                        h('td', { className: 'sa-mono' }, q.category),
                        h('td', { className: 'sa-mono' }, q.answeredBy ?? '-'),
                        h('td', { className: 'sa-mono' }, fmtMs(q.waitMs ?? 0)),
                        h('td', { className: 'sa-mono' }, fmtAgo(q.answeredAt ?? q.createdAt)),
                      ),
                    )),
                  ),
            ),
          ),
        )

        const renderMetricsTab = () => {
          const m = metrics as any
          return h('div', { className: 'sa-page' },
            h('div', { className: 'sa-page-inner' },
              h('div', { className: 'sa-row', style: { justifyContent: 'space-between' } },
                h('div', { className: 'sa-row' },
                  h('span', { style: { fontWeight: 600, fontSize: '12.5px' } }, '统计窗口'),
                  ...[1, 7, 30].map(d => h('button', {
                    key: d, type: 'button',
                    className: `sa-btn sm ${windowDays === d ? 'primary' : ''}`,
                    onClick: () => setWindowDays(d),
                  }, `近 ${d} 天`)),
                  h('button', { type: 'button', className: 'sa-btn sm', onClick: () => loadMetrics(windowDays) }, RefreshIcon(12), '刷新'),
                ),
                h('div', { className: 'sa-row' },
                  h('button', { type: 'button', className: 'sa-btn sm', onClick: () => exportTelemetry('jsonl') }, DownloadIcon(12), '导出 JSONL'),
                  h('button', { type: 'button', className: 'sa-btn sm', onClick: () => exportTelemetry('csv') }, DownloadIcon(12), '导出 CSV'),
                ),
              ),
              !m
                ? h('div', { className: 'sa-empty' }, '正在聚合埋点数据…')
                : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
                    h('div', { className: 'sa-grid-kpi' },
                      h('div', { className: 'sa-kpi' },
                        h('div', { className: 'sa-kpi-label' }, '每需求平均打扰'),
                        h('div', { className: 'sa-kpi-value' }, String(m.attention.questionsPerRequest)),
                        h('div', { className: 'sa-kpi-sub' }, `提问 ${m.attention.questionsRaised} / 需求 ${m.execution.requestsCreated}`),
                      ),
                      h('div', { className: 'sa-kpi' },
                        h('div', { className: 'sa-kpi-label' }, '平均等待人工'),
                        h('div', { className: 'sa-kpi-value' }, fmtMs(m.attention.avgHumanWaitMs)),
                        h('div', { className: 'sa-kpi-sub' }, `P95 ${fmtMs(m.attention.p95HumanWaitMs)}`),
                      ),
                      h('div', { className: 'sa-kpi' },
                        h('div', { className: 'sa-kpi-label' }, 'Router 拦截率'),
                        h('div', { className: 'sa-kpi-value' }, `${Math.round(m.attention.interceptRate * 100)}%`),
                        h('div', { className: 'sa-kpi-sub' }, `推翻率 ${Math.round(m.attention.overrideRate * 100)}% (${m.attention.overriddenCount})`),
                      ),
                      h('div', { className: 'sa-kpi' },
                        h('div', { className: 'sa-kpi-label' }, '任务完成率'),
                        h('div', { className: 'sa-kpi-value' }, `${Math.round(m.execution.completionRate * 100)}%`),
                        h('div', { className: 'sa-kpi-sub' }, `完成 ${m.execution.sessionsDone} / 失败 ${m.execution.sessionsFailed}`),
                      ),
                      h('div', { className: 'sa-kpi' },
                        h('div', { className: 'sa-kpi-label' }, 'Decision 调用'),
                        h('div', { className: 'sa-kpi-value' }, `${m.decision.calls}`),
                        h('div', { className: 'sa-kpi-sub' }, `P50 ${fmtMs(m.decision.p50LatencyMs)} · P95 ${fmtMs(m.decision.p95LatencyMs)}`),
                      ),
                    ),
                    h('section', { className: 'sa-section' },
                      h('div', { className: 'sa-section-hd' },
                        h('div', { className: 'sa-section-title' }, 'Workspace 效能明细'),
                      ),
                      m.byWorkspace.length === 0
                        ? h('div', { className: 'sa-empty' }, '暂无 Workspace 执行记录')
                        : h('table', { className: 'sa-table' },
                            h('thead', null, h('tr', null,
                              h('th', null, 'Workspace'), h('th', null, 'Session'), h('th', null, '完成'),
                              h('th', null, '失败'), h('th', null, '提问数'), h('th', null, '均耗时'), h('th', null, '均等人工'),
                            )),
                            h('tbody', null, ...m.byWorkspace.map((row: any) =>
                              h('tr', { key: row.workspaceId },
                                h('td', { style: { fontWeight: 500 } }, row.name),
                                h('td', { className: 'sa-mono' }, row.sessionsTotal),
                                h('td', { className: 'sa-mono' }, row.sessionsDone),
                                h('td', { className: 'sa-mono' }, row.sessionsFailed),
                                h('td', { className: 'sa-mono' }, row.questionsRaised),
                                h('td', { className: 'sa-mono' }, fmtMs(row.avgDurationMs)),
                                h('td', { className: 'sa-mono' }, fmtMs(row.avgWaitHumanMs)),
                              ),
                            )),
                          ),
                    ),
                    Object.keys(m.attention.byCategory ?? {}).length > 0
                      ? h('section', { className: 'sa-section' },
                          h('div', { className: 'sa-section-hd' },
                            h('div', { className: 'sa-section-title' }, '提问分类分布'),
                          ),
                          ...Object.entries(m.attention.byCategory).map(([cat, count]) => {
                            const pct = m.attention.questionsRaised > 0 ? Math.round((Number(count) / m.attention.questionsRaised) * 100) : 0
                            return h('div', { key: cat, style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                              h('div', { className: 'sa-row', style: { justifyContent: 'space-between', fontSize: '12px' } },
                                h('span', null, cat),
                                h('span', { className: 'sa-mono', style: { color: 'var(--sa-muted)' } }, `${count} (${pct}%)`),
                              ),
                              h('div', { className: 'sa-bar-track' }, h('div', { className: 'sa-bar-fill', style: { width: `${pct}%` } })),
                            )
                          }),
                        )
                      : null,
                  ),
            ),
          )
        }

        const comboOptions = (() => {
          const live = Array.isArray(data?.orchestratorCombos) && data.orchestratorCombos.length > 0
            ? data.orchestratorCombos
            : [{ id: 'orchestrator', name: 'Orchestrator（默认）' }]
          return live
        })()

        const normalizeCombo = (raw: any): string => {
          const s = typeof raw === 'string' ? raw.trim() : ''
          return (!s || s === 'dsh-orchestrator') ? 'orchestrator' : s
        }

        const FALLBACK_EFFORTS = [
          { id: 'off', name: 'off' },
          { id: 'minimal', name: 'minimal' },
          { id: 'low', name: 'low' },
          { id: 'medium', name: 'medium' },
          { id: 'high', name: 'high' },
          { id: 'xhigh', name: 'xhigh' },
        ]

        const renderCatalogModelTriple = (
          labelPrefix: string,
          curProvider: string,
          curModel: string,
          curEffort: string,
          catalog: any[],
          onChangeTriple: (provider: string, model: string, effort: string) => void,
          emptyLabel = '跟随宿主默认',
        ) => {
          const prov = curProvider || ''
          const model = curModel || ''
          const effort = curEffort || ''
          const provEntry = catalog.find((p: any) => p.id === prov)
          const hasProv = !prov || !!provEntry
          const models = provEntry?.models ?? []
          const modelEntry = models.find((m: any) => m.id === model)
          const hasModel = !model || !!modelEntry
          const rawEfforts = modelEntry?.efforts
          const effortsKnown = Array.isArray(rawEfforts)
          const effortsList = effortsKnown ? rawEfforts : FALLBACK_EFFORTS
          const noSupportedEfforts = effortsKnown && rawEfforts.length === 0
          const hasEffort = !effort || effortsList.some((ef: any) => ef.id === effort)

          const pickModelEffort = (nextEntry: any, nextEffort: string) => {
            if (!nextEffort) return ''
            if (Array.isArray(nextEntry?.efforts)) {
              return nextEntry.efforts.some((ef: any) => ef.id === nextEffort) ? nextEffort : ''
            }
            return nextEffort
          }

          return [
            h('label', { key: `${labelPrefix}-p`, className: 'sa-field' }, `${labelPrefix} Provider`,
              h('select', {
                className: 'sa-select', value: prov,
                onChange: (e: any) => {
                  const nextProv = e.target.value
                  if (!nextProv) {
                    onChangeTriple('', '', '')
                    return
                  }
                  const nextEntry = catalog.find((p: any) => p.id === nextProv)
                  const firstModelObj = nextEntry?.models?.[0]
                  onChangeTriple(nextProv, firstModelObj?.id ?? '', pickModelEffort(firstModelObj, effort))
                },
              },
                h('option', { value: '' }, emptyLabel),
                ...catalog.map((p: any) => h('option', { key: p.id, value: p.id }, p.name || p.id)),
                !hasProv ? h('option', { value: prov }, `${prov}（当前值，目录中不可见）`) : null,
              ),
            ),
            h('label', { key: `${labelPrefix}-m`, className: 'sa-field' }, `${labelPrefix} 模型`,
              !prov
                ? h('select', { className: 'sa-select', value: '', disabled: true },
                    h('option', { value: '' }, '跟随 DSH 默认模型'),
                  )
                : (models.length > 0
                  ? h('select', {
                      className: 'sa-select', value: model,
                      onChange: (e: any) => {
                        const nextModel = e.target.value
                        const nextModelObj = models.find((m: any) => m.id === nextModel)
                        onChangeTriple(prov, nextModel, pickModelEffort(nextModelObj, effort))
                      },
                    },
                      ...models.map((m: any) => h('option', { key: m.id, value: m.id }, m.name || m.id)),
                      !hasModel ? h('option', { value: model }, `${model}（当前值，目录中不可见）`) : null,
                    )
                  : h('input', {
                      className: 'sa-input sa-mono', placeholder: '输入模型 ID',
                      value: model,
                      onBlur: (e: any) => onChangeTriple(prov, e.target.value.trim(), effort),
                      onChange: (e: any) => onChangeTriple(prov, e.target.value, effort),
                    })),
            ),
            h('label', { key: `${labelPrefix}-e`, className: 'sa-field' }, `${labelPrefix} Thinking Level`,
              (!prov || !model)
                ? h('select', { className: 'sa-select', value: '', disabled: true },
                    h('option', { value: '' }, '跟随默认'),
                  )
                : (noSupportedEfforts && !effort
                  ? h('select', { className: 'sa-select', value: '', disabled: true },
                      h('option', { value: '' }, '不支持 / 模型默认'),
                    )
                  : h('select', {
                      className: 'sa-select', value: effort,
                      onChange: (e: any) => onChangeTriple(prov, model, e.target.value),
                    },
                      h('option', { value: '' }, `模型默认${modelEntry?.defaultEffort ? ` (${modelEntry.defaultEffort})` : ''}`),
                      ...effortsList.map((ef: any) => h('option', { key: ef.id, value: ef.id }, ef.name || ef.id)),
                      !hasEffort ? h('option', { value: effort }, `${effort}（当前值）`) : null,
                    )),
            ),
          ]
        }

        const renderConfigContent = () => {
          const llmCatalog = Array.isArray(data?.llmCatalog) ? data.llmCatalog : []
          if (configSection === 'workspaces') {
            return h('section', { className: 'sa-section' },
              h('div', { className: 'sa-section-hd' },
                h('div', null,
                  h('div', { className: 'sa-section-title' }, 'Workspace 名册'),
                  h('div', { className: 'sa-section-desc' }, '配置 Router 可调度的工作目录、简介、默认 Orchestrator 开关与单仓并发上限。'),
                ),
                h('button', { type: 'button', className: 'sa-btn sm', onClick: importWorkspaces }, DownloadIcon(12), '导入 DSH 现有 Workspace'),
              ),
              workspaces.length === 0
                ? h('div', { className: 'sa-empty' }, '尚未注册任何 Workspace，可一键导入或下方手动添加')
                : h('table', { className: 'sa-table' },
                    h('thead', null, h('tr', null,
                      h('th', null, '名称'), h('th', null, '目录'), h('th', null, '状态'),
                      h('th', null, 'Orchestrator'), h('th', null, 'Worktree'), h('th', null, '并发'), h('th', null, '操作'),
                    )),
                    h('tbody', null, ...workspaces.map((ws: any) =>
                      h('tr', { key: ws.id },
                        h('td', { style: { fontWeight: 600 } }, ws.name),
                        h('td', { className: 'sa-mono', style: { color: 'var(--sa-muted)', fontSize: '11px' } }, ws.cwd),
                        h('td', null, h('span', { className: `sa-badge ${stateTone(ws.state)}` }, stateLabel(ws.state))),
                        h('td', null,
                          h('button', {
                            type: 'button',
                            className: `sa-badge ${ws.defaultOrchestrator ? 'ok' : ''}`,
                            onClick: () => upsertWorkspace({ ...ws, defaultOrchestrator: !ws.defaultOrchestrator }),
                          }, ws.defaultOrchestrator ? 'ON' : 'OFF'),
                        ),
                        h('td', null,
                          h('button', {
                            type: 'button',
                            className: `sa-badge ${(ws.worktreeIsolation ?? settings.defaultWorktreeIsolation ?? true) ? 'accent' : ''}`,
                            onClick: () => upsertWorkspace({ ...ws, worktreeIsolation: !(ws.worktreeIsolation ?? settings.defaultWorktreeIsolation ?? true) }),
                          }, (ws.worktreeIsolation ?? settings.defaultWorktreeIsolation ?? true) ? 'ON' : 'OFF'),
                        ),
                        h('td', { className: 'sa-mono' },
                          h('div', { className: 'sa-row', style: { gap: '5px', flexWrap: 'nowrap' } },
                            h('span', null, `${ws.activeSessions} /`),
                            h('input', {
                              className: 'sa-input sa-mono sa-inline-num',
                              type: 'number', min: 1, max: 64,
                              'aria-label': `${ws.name} 并发上限`,
                              value: wsConcDraft[ws.id] !== undefined ? wsConcDraft[ws.id] : String(ws.maxConcurrency ?? 10),
                              onChange: (e: any) => setWsConcDraft({ ...wsConcDraft, [ws.id]: e.target.value }),
                              onKeyDown: (e: any) => { if (e.key === 'Enter') e.target.blur() },
                              onBlur: async (e: any) => {
                                const raw = Number(e.target.value)
                                const nextMax = Math.max(1, Math.min(64, Math.floor(Number.isFinite(raw) && raw >= 1 ? raw : (ws.maxConcurrency ?? 10))))
                                setWsConcDraft((prev: any) => {
                                  const copy = { ...prev }
                                  delete copy[ws.id]
                                  return copy
                                })
                                if (nextMax !== ws.maxConcurrency) {
                                  await upsertWorkspace({ ...ws, maxConcurrency: nextMax })
                                }
                              },
                            }),
                          ),
                        ),
                        h('td', null,
                          h('div', { className: 'sa-row', style: { gap: '4px' } },
                            h('button', {
                              type: 'button', className: 'sa-btn sm',
                              onClick: () => upsertWorkspace({ ...ws, paused: !ws.paused }),
                            }, ws.paused ? '恢复' : '暂停'),
                            h('button', { type: 'button', className: 'sa-btn danger sm', onClick: () => removeWorkspace(ws.id) }, '移除'),
                          ),
                        ),
                      ),
                    )),
                  ),
              h('div', { style: { borderTop: '1px solid var(--sa-border)', paddingTop: '12px', marginTop: '4px' } },
                h('div', { style: { fontWeight: 600, fontSize: '12.5px', marginBottom: '10px' } }, '添加或更新 Workspace'),
                h('div', { className: 'sa-form-grid' },
                  h('label', { className: 'sa-field' }, '名称',
                    h('input', { className: 'sa-input', value: wsForm.name, placeholder: 'dsh-tui-pi', onChange: (e: any) => setWsForm({ ...wsForm, name: e.target.value }) })),
                  h('label', { className: 'sa-field' }, '绝对目录路径',
                    h('input', { className: 'sa-input sa-mono', value: wsForm.cwd, placeholder: '/Users/you/github/repo', onChange: (e: any) => setWsForm({ ...wsForm, cwd: e.target.value }) })),
                  h('label', { className: 'sa-field' }, '路由简介（供 Router 识别职责）',
                    h('input', { className: 'sa-input', value: wsForm.description, placeholder: '如：Desktop TUI / Go API 服务', onChange: (e: any) => setWsForm({ ...wsForm, description: e.target.value }) })),
                  h('label', { className: 'sa-field' }, '单仓并发上限（默认 10）',
                    h('input', { className: 'sa-input sa-mono', type: 'number', min: 1, max: 64, value: wsForm.maxConcurrency, onChange: (e: any) => setWsForm({ ...wsForm, maxConcurrency: Math.max(1, Math.min(64, Number(e.target.value) || 10)) }) })),
                  h('label', { className: 'sa-field' }, 'Orchestrator 组合',
                    h('select', {
                      className: 'sa-select', value: wsForm.orchestratorCombo,
                      onChange: (e: any) => setWsForm({ ...wsForm, orchestratorCombo: e.target.value }),
                    },
                      h('option', { value: '' }, '跟随全局默认'),
                      ...comboOptions.map((c: any) => h('option', { key: c.id, value: c.id }, c.name || c.id)),
                    ),
                  ),
                ),
                h('div', { className: 'sa-row', style: { marginTop: '10px', justifyContent: 'space-between' } },
                  h('div', { className: 'sa-row', style: { gap: '14px' } },
                    h('label', { className: 'sa-row', style: { fontSize: '12px', color: 'var(--sa-fg)', cursor: 'pointer' } },
                      h('input', { type: 'checkbox', checked: wsForm.defaultOrchestrator, onChange: (e: any) => setWsForm({ ...wsForm, defaultOrchestrator: !!e.target.checked }) }),
                      '默认开启 dsh-orchestrator',
                    ),
                    h('label', { className: 'sa-row', style: { fontSize: '12px', color: 'var(--sa-fg)', cursor: 'pointer' } },
                      h('input', { type: 'checkbox', checked: wsForm.worktreeIsolation !== false, onChange: (e: any) => setWsForm({ ...wsForm, worktreeIsolation: !!e.target.checked }) }),
                      'Git Worktree 隔离',
                    ),
                  ),
                  h('button', { type: 'button', className: 'sa-btn primary sm', onClick: addWorkspace }, '保存 Workspace'),
                ),
              ),
            )
          }

          if (configSection === 'execution') {
            const curCombo = normalizeCombo(settings.defaultOrchestratorCombo)
            const hasCurCombo = comboOptions.some((c: any) => c.id === curCombo)
            return h('section', { className: 'sa-section' },
              h('div', { className: 'sa-section-hd' },
                h('div', null,
                  h('div', { className: 'sa-section-title' }, 'Router 与 Worker 执行策略'),
                  h('div', { className: 'sa-section-desc' }, '控制全局并发槽位、Worker 默认是否启用 dsh-orchestrator 以及 Router 使用的模型。'),
                ),
              ),
              h(ToggleSwitch, {
                checked: !!data?.runtime?.paused,
                title: '暂停自动派单',
                desc: '暂停后需求卡片仍会入队保留，已运行中的 Worker 不受影响。',
                onChange: (v: boolean) => updateConfig({ paused: v }),
              }),
              h(ToggleSwitch, {
                checked: settings.defaultWorktreeIsolation !== false,
                title: 'Worker 默认开启独立 Git Worktree 隔离',
                desc: '并行任务各自拥有独立工作树与分支；干净/已合入自动清理，有改动则保留待处理。',
                onChange: (v: boolean) => updateConfig({ defaultWorktreeIsolation: v }),
              }),
              h('div', { className: 'sa-form-grid' },
                h('label', { className: 'sa-field' }, '全局最大并发 Worker',
                  h('input', {
                    className: 'sa-input sa-mono', type: 'number', min: 1, max: 64,
                    value: settings.maxConcurrentWorkers ?? 10,
                    onBlur: (e: any) => updateConfig({ maxConcurrentWorkers: Math.max(1, Math.min(64, Number(e.target.value) || 10)) }),
                    onChange: (e: any) => setSnap({ ...data, settings: { ...settings, maxConcurrentWorkers: Number(e.target.value) } }),
                  }),
                ),
                h('label', { className: 'sa-field' }, 'Router 自动轮转轮次',
                  h('input', {
                    className: 'sa-input sa-mono', type: 'number', min: 5, max: 200,
                    value: settings.routerRotateTurns ?? 40,
                    onBlur: (e: any) => updateConfig({ routerRotateTurns: Math.max(5, Math.min(200, Number(e.target.value) || 40)) }),
                    onChange: (e: any) => setSnap({ ...data, settings: { ...settings, routerRotateTurns: Number(e.target.value) } }),
                  }),
                ),
                h('label', { className: 'sa-field' }, '轮转 Token 阈值',
                  h('input', {
                    className: 'sa-input sa-mono', type: 'number', min: 10000, max: 500000, step: 5000,
                    value: settings.routerRotateTokens ?? 60000,
                    onBlur: (e: any) => updateConfig({ routerRotateTokens: Math.max(10000, Math.min(500000, Number(e.target.value) || 60000)) }),
                    onChange: (e: any) => setSnap({ ...data, settings: { ...settings, routerRotateTokens: Number(e.target.value) } }),
                  }),
                ),
              ),
              h('div', { style: { fontSize: '12px', color: 'var(--sa-fg-2)', fontWeight: 600, marginTop: '2px' } }, 'Router 模型'),
              h('div', { className: 'sa-form-grid' },
                ...renderCatalogModelTriple(
                  'Router',
                  settings.routerProvider ?? '',
                  settings.routerModel ?? '',
                  settings.routerEffort ?? '',
                  llmCatalog,
                  (routerProvider, routerModel, routerEffort) => updateConfig({ routerProvider, routerModel, routerEffort }),
                  '跟随宿主默认',
                ),
              ),
              h('div', { style: { borderTop: '1px solid var(--sa-border)', paddingTop: '14px', display: 'flex', flexDirection: 'column', gap: '12px' } },
                h(ToggleSwitch, {
                  checked: !!settings.defaultWorkerOrchestrator,
                  title: 'Worker 默认开启 dsh-orchestrator',
                  desc: '新派发的 Worker 会话默认走 Planner → Executor → Review 闭环。',
                  onChange: (v: boolean) => updateConfig({ defaultWorkerOrchestrator: v }),
                }),
                h('div', { className: 'sa-form-grid' },
                  h('label', { className: 'sa-field' }, '默认 Orchestrator 组合（开启 Orchestrator 时生效）',
                    h('select', {
                      className: 'sa-select', value: curCombo,
                      onChange: (e: any) => updateConfig({ defaultOrchestratorCombo: e.target.value }),
                    },
                      ...comboOptions.map((c: any) => h('option', { key: c.id, value: c.id }, c.name || c.id)),
                      !hasCurCombo ? h('option', { value: curCombo }, `${curCombo}（当前值，目录中不可见）`) : null,
                    ),
                    data?.orchestratorAvailable === false
                      ? h('span', { style: { fontSize: '11px', color: 'var(--sa-muted)', fontWeight: 400 } }, '未检测到已启用的 dsh-orchestrator 组合，将使用默认 orchestrator')
                      : null,
                  ),
                ),
                h('div', { style: { fontSize: '12px', color: 'var(--sa-fg-2)', fontWeight: 600, marginTop: '2px' } }, 'Worker 直连模型（关闭 Orchestrator 时生效）'),
                h('div', { className: 'sa-form-grid' },
                  ...renderCatalogModelTriple(
                    'Worker',
                    settings.workerProvider ?? '',
                    settings.workerModel ?? '',
                    settings.workerEffort ?? '',
                    llmCatalog,
                    (workerProvider, workerModel, workerEffort) => updateConfig({ workerProvider, workerModel, workerEffort }),
                    '跟随宿主默认',
                  ),
                ),
              ),
            )
          }

          if (configSection === 'attention') {
            const policies = [
              { id: 'human_only', title: '全转人工', desc: '所有 Worker 提问直接进入 Dashboard 队列，零误答，最稳妥。' },
              { id: 'router_triage', title: 'Router 预筛', desc: '安全/审批与真实需求歧义直达人工；技术碎事或原话已答问题由 Router 代答。' },
              { id: 'router_first', title: 'Router 优先代答', desc: '尽可能减少打扰，仅硬安全闸门与 Router 无法确定时升级人工。' },
            ]
            return h('section', { className: 'sa-section' },
              h('div', { className: 'sa-section-hd' },
                h('div', null,
                  h('div', { className: 'sa-section-title' }, '提问队列与注意力策略'),
                  h('div', { className: 'sa-section-desc' }, '安全、删除、强推、生产部署、plan-review 等高风险提问始终受硬闸保护，强制转人工。'),
                ),
              ),
              h('div', { className: 'sa-seg' },
                ...policies.map(p =>
                  h('button', {
                    key: p.id, type: 'button',
                    className: `sa-seg-opt ${(settings.questionPolicy ?? 'human_only') === p.id ? 'active' : ''}`,
                    onClick: () => updateConfig({ questionPolicy: p.id }),
                  },
                    h('span', { className: 'sa-seg-opt-title' }, p.title),
                    h('span', { className: 'sa-seg-opt-desc' }, p.desc),
                  ),
                ),
              ),
              h('div', { className: 'sa-form-grid' },
                h('label', { className: 'sa-field' }, 'Router 预筛超时（秒，超时自动 fail-open 至人工）',
                  h('input', {
                    className: 'sa-input sa-mono', type: 'number', min: 2, max: 120, step: 1,
                    value: Math.round((settings.routerTriageTimeoutMs ?? 15000) / 1000),
                    onBlur: (e: any) => updateConfig({ routerTriageTimeoutMs: Math.max(2000, Math.min(120000, Math.round((Number(e.target.value) || 15) * 1000))) }),
                    onChange: (e: any) => setSnap({ ...data, settings: { ...settings, routerTriageTimeoutMs: Math.round((Number(e.target.value) || 0) * 1000) } }),
                  }),
                ),
              ),
            )
          }

          if (configSection === 'decision') {
            const backend = settings.decisionBackend ?? 'systemone'
            const sysProvider = settings.decisionSystemOneProvider ?? 'native'
            const rawDecModel = String(settings.decisionModel ?? '')
            const knownSysModels = ['', 'jev-1.13.0', 'jev-1.14', 'gemini-decision-1']
            const hasSysModel = knownSysModels.includes(rawDecModel)
            const slash = rawDecModel.indexOf('/')
            const smProvider = slash > 0 ? rawDecModel.slice(0, slash) : ''
            const smModel = slash > 0 ? rawDecModel.slice(slash + 1) : ''
            return h('section', { className: 'sa-section' },
              h('div', { className: 'sa-section-hd' },
                h('div', null,
                  h('div', { className: 'sa-section-title' }, 'Decision 快速决策层'),
                  h('div', { className: 'sa-section-desc' }, '可选的亚秒级快速分诊层。关闭或调用异常时严格 Fail-Open，退回纯 LLM / 人工路径。'),
                ),
              ),
              h(ToggleSwitch, {
                checked: !!settings.decisionEnabled,
                title: '启用 Decision 决策层',
                desc: settings.decisionEnabled ? `当前后端：${backend}` : '当前已关闭（零外部调用，纯 LLM 运行）',
                onChange: (v: boolean) => updateConfig({ decisionEnabled: v }),
              }),
              h('div', { className: 'sa-seg' },
                h('button', {
                  type: 'button',
                  className: `sa-seg-opt ${backend === 'systemone' ? 'active' : ''}`,
                  onClick: () => updateConfig({ decisionBackend: 'systemone' }),
                },
                  h('span', { className: 'sa-seg-opt-title' }, 'System One'),
                  h('span', { className: 'sa-seg-opt-desc' }, 'TypeSafe Jev / gemini-decision-1 校准分类与风险打分。'),
                ),
                h('button', {
                  type: 'button',
                  className: `sa-seg-opt ${backend === 'small-llm' ? 'active' : ''}`,
                  onClick: () => updateConfig({ decisionBackend: 'small-llm' }),
                },
                  h('span', { className: 'sa-seg-opt-title' }, '极快小模型 (ctx.llm)'),
                  h('span', { className: 'sa-seg-opt-desc' }, '复用宿主已配置的任意快模型输出结构化 JSON 判断。'),
                ),
              ),
              h('div', { className: 'sa-form-grid' },
                ...(backend === 'systemone'
                  ? [
                      h('label', { key: 'sys-prov', className: 'sa-field' }, 'System One 提供方',
                        h('select', {
                          className: 'sa-select', value: sysProvider,
                          onChange: (e: any) => updateConfig({ decisionSystemOneProvider: e.target.value }),
                        },
                          h('option', { value: 'native' }, 'native (api.typesafe.ai)'),
                          h('option', { value: 'go' }, 'go (opencode.ai/inference/go)'),
                        ),
                      ),
                      h('label', { key: 'sys-model', className: 'sa-field' }, 'Decision 模型',
                        h('select', {
                          className: 'sa-select', value: rawDecModel,
                          onChange: (e: any) => updateConfig({ decisionModel: e.target.value }),
                        },
                          h('option', { value: '' }, `后端默认（${sysProvider === 'go' ? 'jev-1.14' : 'jev-1.13.0'}）`),
                          h('option', { value: 'jev-1.13.0' }, 'jev-1.13.0'),
                          h('option', { value: 'jev-1.14' }, 'jev-1.14'),
                          h('option', { value: 'gemini-decision-1' }, 'gemini-decision-1（仅 go 网关）'),
                          !hasSysModel ? h('option', { value: rawDecModel }, `${rawDecModel}（当前值）`) : null,
                        ),
                      ),
                      h('label', { key: 'sys-effort', className: 'sa-field' }, 'Thinking Level',
                        h('select', { className: 'sa-select', value: '', disabled: true },
                          h('option', { value: '' }, 'System One 无 Thinking 档位（单步校准分类）'),
                        ),
                      ),
                    ]
                  : renderCatalogModelTriple(
                      '小模型',
                      smProvider,
                      smModel,
                      settings.decisionEffort ?? '',
                      llmCatalog,
                      (p, m, e) => updateConfig({ decisionModel: p && m ? `${p}/${m}` : '', decisionEffort: e }),
                      '请选择 Provider…',
                    )),
                h('label', { className: 'sa-field' }, '超时阈值（秒）',
                  h('input', {
                    className: 'sa-input sa-mono', type: 'number', min: 0.5, max: 30, step: 0.5,
                    value: Number(((settings.decisionTimeoutMs ?? 3000) / 1000).toFixed(1)),
                    onBlur: (e: any) => updateConfig({ decisionTimeoutMs: Math.max(500, Math.min(30000, Math.round((Number(e.target.value) || 3) * 1000))) }),
                    onChange: (e: any) => setSnap({ ...data, settings: { ...settings, decisionTimeoutMs: Math.round((Number(e.target.value) || 0) * 1000) } }),
                  }),
                ),
                h('label', { className: 'sa-field' }, '置信度下限（0–1）',
                  h('input', {
                    className: 'sa-input sa-mono', type: 'number', min: 0, max: 1, step: 0.05,
                    value: settings.decisionConfidenceThreshold ?? 0.75,
                    onBlur: (e: any) => updateConfig({ decisionConfidenceThreshold: Math.min(1, Math.max(0, Number(e.target.value) || 0.75)) }),
                    onChange: (e: any) => setSnap({ ...data, settings: { ...settings, decisionConfidenceThreshold: Number(e.target.value) } }),
                  }),
                ),
              ),
              h('div', { className: 'sa-grid-2' },
                h(ToggleSwitch, {
                  checked: !!settings.decisionSiteIntakeTriage,
                  title: 'intake_triage', desc: '入口需求预判目标 Workspace 与动作',
                  onChange: (v: boolean) => updateConfig({ decisionSiteIntakeTriage: v }),
                }),
                h(ToggleSwitch, {
                  checked: !!settings.decisionSiteQuestionTriage,
                  title: 'question_triage', desc: 'Worker 提问风险定级与代答分诊',
                  onChange: (v: boolean) => updateConfig({ decisionSiteQuestionTriage: v }),
                }),
                h(ToggleSwitch, {
                  checked: !!settings.decisionSiteSessionMatcher,
                  title: 'session_matcher', desc: '匹配同仓历史 Session 自动续跑',
                  onChange: (v: boolean) => updateConfig({ decisionSiteSessionMatcher: v }),
                }),
                h(ToggleSwitch, {
                  checked: !!settings.decisionSiteDeliveryGate,
                  title: 'delivery_gate', desc: '交付完成度判定与静默噪音过滤',
                  onChange: (v: boolean) => updateConfig({ decisionSiteDeliveryGate: v }),
                }),
              ),
            )
          }

          return h('section', { className: 'sa-section' },
            h('div', { className: 'sa-section-hd' },
              h('div', null,
                h('div', { className: 'sa-section-title' }, '埋点与运行态诊断'),
                h('div', { className: 'sa-section-desc' }, '所有事件在落盘前统一脱敏，按天写入本地 NDJSON 文件，不存完整对话正文。'),
              ),
            ),
            h(ToggleSwitch, {
              checked: settings.telemetryEnabled !== false,
              title: '开启效能与注意力埋点',
              desc: '采集路由、提问、Orchestrator 阶段与 Decision 延迟数据。',
              onChange: (v: boolean) => updateConfig({ telemetryEnabled: v }),
            }),
            h('div', null,
              h('div', { className: 'sa-kv' }, h('span', { className: 'sa-kv-k' }, '状态目录'), h('span', { className: 'sa-kv-v' }, settings.stateDir ?? '-')),
              h('div', { className: 'sa-kv' }, h('span', { className: 'sa-kv-k' }, 'Router Session'), h('span', { className: 'sa-kv-v' }, data?.runtime?.routerSessionId ?? '尚未创建（首次派单时创建）')),
              h('div', { className: 'sa-kv' }, h('span', { className: 'sa-kv-k' }, 'Router 轮次 / Token / 已轮转'), h('span', { className: 'sa-kv-v' }, `${data?.runtime?.routerTurns ?? 0} 轮 · ${fmtTokens(data?.runtime?.routerTokens ?? 0)} tok · 轮转 ${data?.runtime?.routerRotations ?? 0} 次`)),
              h('div', { className: 'sa-kv' }, h('span', { className: 'sa-kv-k' }, 'Decision 健康'), h('span', { className: 'sa-kv-v' }, `${dHealth.enabled ? dHealth.model : 'OFF'} · 调用 ${dHealth.calls ?? 0} · 失败 ${dHealth.failures ?? 0} · 均延迟 ${fmtMs(dHealth.avgLatencyMs ?? 0)}`)),
              h('div', { className: 'sa-kv' }, h('span', { className: 'sa-kv-k' }, '埋点保留天数'), h('span', { className: 'sa-kv-v' }, `${settings.telemetryRetentionDays ?? 30} 天`)),
            ),
          )
        }

        const renderSettingsTab = () => h('div', { className: 'sa-page' },
          h('div', { className: 'sa-page-inner sa-config-layout' },
            h('nav', { className: 'sa-config-nav', 'aria-label': '配置分组' },
              ...[
                { id: 'workspaces', label: 'Workspace 名册', icon: FolderIcon(14) },
                { id: 'execution', label: 'Router & 执行', icon: CpuIcon(14) },
                { id: 'attention', label: '提问与注意力', icon: HandIcon(14) },
                { id: 'decision', label: 'Decision 决策层', icon: BoltIcon(14) },
                { id: 'telemetry', label: '埋点与诊断', icon: ActivityIcon(14) },
              ].map(item =>
                h('button', {
                  key: item.id, type: 'button',
                  className: `sa-config-nav-btn ${configSection === item.id ? 'active' : ''}`,
                  onClick: () => setConfigSection(item.id),
                }, item.icon, item.label),
              ),
            ),
            renderConfigContent(),
          ),
        )

        const activeSlots = data?.activeSlots ?? 0
        const maxSlots = data?.maxSlots ?? 10
        const p0Count = openQuestions.filter((q: any) => q.priority === 0).length
        const totalTurns = sessions.reduce((acc: number, s: any) => acc + (s.turns ?? 0), 0)
        const totalTokens = sessions.reduce((acc: number, s: any) => acc + (s.inputTokens ?? 0) + (s.outputTokens ?? 0), 0)
        const policyShort = settings.questionPolicy === 'router_first'
          ? '优先代答'
          : (settings.questionPolicy === 'router_triage' ? 'Router 预筛' : '全转人工')
        const pendingTone = p0Count > 0 ? 'err' : (openQuestions.length > 0 ? 'warn' : 'muted')
        const decisionTone = !dHealth.enabled ? 'muted' : ((dHealth.failures ?? 0) > 0 ? 'err' : 'accent')
        const decisionLabel = dHealth.enabled
          ? `Decision: ${dHealth.backend}${dHealth.avgLatencyMs ? ` · ${fmtMs(dHealth.avgLatencyMs)}` : ''}`
          : 'Decision: OFF'

        return h('div', { className: `sa-root ${isDark ? 'sa-dark' : 'sa-light'}` },
          h('header', { className: 'sa-topbar' },
            h('div', { className: 'sa-brand-group' },
              h('div', { className: 'sa-brand' },
                h('span', { className: 'sa-brand-mark' }, h(SuperAgentIcon, { size: 17 })),
                h('span', null, 'SuperAgent'),
              ),
              h('span', { className: 'sa-divider-v', 'aria-hidden': true }),
              h('nav', { className: 'sa-tabs', 'aria-label': 'SuperAgent 导航' },
                h('button', { type: 'button', className: `sa-tab ${tab === 'flow' ? 'active' : ''}`, onClick: () => setTab('flow') }, '指挥台'),
                h('button', { type: 'button', className: `sa-tab ${tab === 'questions' ? 'active' : ''}`, onClick: () => setTab('questions') },
                  '提问队列',
                  openQuestions.length > 0 ? h('span', { className: 'sa-count' }, String(openQuestions.length)) : null,
                ),
                h('button', { type: 'button', className: `sa-tab ${tab === 'metrics' ? 'active' : ''}`, onClick: () => setTab('metrics') }, '监控与效能'),
                h('button', { type: 'button', className: `sa-tab ${tab === 'settings' ? 'active' : ''}`, onClick: () => setTab('settings') }, '配置'),
              ),
            ),
          ),
          error
            ? h('div', { className: 'sa-banner' },
                h('span', null, error),
                h('button', { type: 'button', className: 'sa-btn sm', onClick: () => setError('') }, '关闭'),
              )
            : null,
          h('main', { className: 'sa-body' },
            tab === 'flow' ? renderFlowTab()
              : tab === 'questions' ? renderQuestionsTab()
              : tab === 'metrics' ? renderMetricsTab()
              : renderSettingsTab(),
          ),
          h('footer', { className: 'sa-statusbar', role: 'status', 'aria-label': 'SuperAgent 状态栏' },
            h('div', { className: 'sa-sb-zone' },
              h('button', {
                type: 'button',
                className: `sa-sb-btn ${routerState === 'paused' ? 'muted' : (routerState === 'error' ? 'err' : 'ok')}`,
                title: `Router 模型: ${settings.routerProvider && settings.routerModel ? `${settings.routerProvider}/${settings.routerModel}` : '宿主默认'} · 点击${data?.runtime?.paused ? '恢复' : '暂停'}自动派单`,
                onClick: () => updateConfig({ paused: !data?.runtime?.paused }),
              },
                h('span', { className: `sa-dot ${routerState === 'paused' ? '' : (routerState === 'error' ? 'err' : 'ok')}${routerState !== 'idle' && routerState !== 'paused' ? ' sa-pulse' : ''}` }),
                `Router · ${stateLabel(routerState)}`,
              ),
              h('span', { className: 'sa-sb-sep', 'aria-hidden': true }, '·'),
              h('button', {
                type: 'button',
                className: `sa-sb-btn ${activeSlots >= maxSlots ? 'warn' : ''}`,
                title: `当前活跃 Workspace 数：${workspaces.filter((w: any) => w.activeSessions > 0).length}（点击回到指挥台）`,
                onClick: () => setTab('flow'),
              }, `槽位 ${activeSlots}/${maxSlots}`),
              h('span', { className: 'sa-sb-sep', 'aria-hidden': true }, '·'),
              h('button', {
                type: 'button',
                className: `sa-sb-btn ${pendingTone}`,
                title: '点击查看待拍板提问队列',
                onClick: () => setTab('questions'),
              },
                openQuestions.length > 0 ? HandIcon(12) : null,
                openQuestions.length > 0
                  ? `${openQuestions.length} 待拍板${p0Count > 0 ? ` (P0:${p0Count})` : ''}`
                  : '0 待拍板',
              ),
            ),
            h('div', { className: 'sa-sb-mid' },
              h('button', {
                type: 'button', className: 'sa-sb-btn',
                title: '点击配置提问与注意力策略',
                onClick: () => { setTab('settings'); setConfigSection('attention') },
              }, `策略: ${policyShort}`),
              h('span', { className: 'sa-sb-sep', 'aria-hidden': true }, '·'),
              h('button', {
                type: 'button', className: `sa-sb-btn ${decisionTone}`,
                title: '点击配置 Decision 快速决策层',
                onClick: () => { setTab('settings'); setConfigSection('decision') },
              }, decisionLabel),
              h('span', { className: 'sa-sb-sep', 'aria-hidden': true }, '·'),
              h('button', {
                type: 'button',
                className: `sa-sb-btn ${settings.defaultWorkerOrchestrator !== false ? 'ok' : 'muted'}`,
                title: '点击配置 Router 与 Worker 执行策略',
                onClick: () => { setTab('settings'); setConfigSection('execution') },
              }, `Orch: ${settings.defaultWorkerOrchestrator !== false ? 'ON' : 'OFF'}`),
            ),
            h('div', { className: 'sa-sb-zone' },
              h('button', {
                type: 'button', className: 'sa-sb-btn sa-mono',
                title: '点击查看监控与效能',
                onClick: () => setTab('metrics'),
              }, `${totalTurns} 轮 · ${fmtTokens(totalTokens)} tok`),
              h('span', { className: 'sa-sb-sep', 'aria-hidden': true }, '·'),
              h('button', {
                type: 'button',
                className: `sa-sb-btn ${error ? 'err' : 'muted'}`,
                title: '点击立即刷新快照',
                onClick: refresh,
              },
                h('span', { className: `sa-dot ${error ? 'err' : ''}` }),
                error ? '断连重试' : '已同步',
              ),
            ),
          ),
          toast ? h('div', { className: 'sa-toast' }, CheckIcon(13), toast) : null,
        )
      }

      return {
        name: 'dsh-superagent-client',
        inject: ['slots', 'connection'],
        apply(ctx: any) {
          const getUiWorkspace = () => ctx.get?.('uiWorkspace')
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PANEL_ID }, () =>
              h(SuperAgentDashboard, { uiWorkspace: getUiWorkspace(), connection: ctx.connection }),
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
