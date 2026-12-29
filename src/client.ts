/**
 * Browser client entry for `@aiwayds/dsh-superagent`.
 *
 * Registers:
 * - `sidebar.panellist` (`id: 'superagent'`, `order: 15`, `label: 'SuperAgent'`)
 * - `main` keyed panel (`key: 'superagent'`)
 *
 * Four-tab Dashboard:
 * 1. 指挥台 (Flow Dashboard): Request cards -> Router transform/inbox -> Workers/Sessions + bottom composer
 * 2. 🙋 提问队列 (Attention Queue): Priority-sorted batch answer queue (security > requirement > other)
 * 3. 📊 监控与效能 (Metrics & Telemetry): KPI cards, Decision calibration, per-workspace table, CSV/JSONL export
 * 4. Workspace & 设置: Roster CRUD + 1-click DSH workspace import + questionPolicy + Decision Layer toggles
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
      display: flex; flex-direction: column; height: 100%; width: 100%;
      overflow: hidden; background: var(--bg-app, #0b1120); color: var(--fg-primary, #e2e8f0);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
      font-size: 13px; line-height: 1.45; box-sizing: border-box;
    }
    .sa-root * { box-sizing: border-box; }
    .sa-light {
      --sa-bg: #f8fafc; --sa-surface: #ffffff; --sa-surface-2: #f1f5f9;
      --sa-border: #e2e8f0; --sa-fg: #0f172a; --sa-muted: #64748b;
      --sa-accent: #0284c7; --sa-accent-soft: rgba(2,132,199,0.12);
      --sa-ok: #059669; --sa-warn: #d97706; --sa-danger: #dc2626; --sa-purple: #7c3aed;
      background: var(--sa-bg); color: var(--sa-fg);
    }
    .sa-dark {
      --sa-bg: #0b1120; --sa-surface: #111a2e; --sa-surface-2: #17233d;
      --sa-border: #24324f; --sa-fg: #e2e8f0; --sa-muted: #94a3b8;
      --sa-accent: #38bdf8; --sa-accent-soft: rgba(56,189,248,0.14);
      --sa-ok: #34d399; --sa-warn: #fbbf24; --sa-danger: #f87171; --sa-purple: #a78bfa;
      background: var(--sa-bg); color: var(--sa-fg);
    }
    .sa-topbar {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 10px 16px; border-bottom: 1px solid var(--sa-border); background: var(--sa-surface);
      flex-shrink: 0;
    }
    .sa-brand { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; letter-spacing: 0.2px; }
    .sa-pills { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .sa-pill {
      display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px;
      border-radius: 999px; font-size: 11px; font-weight: 600;
      border: 1px solid var(--sa-border); background: var(--sa-surface-2); color: var(--sa-fg);
      white-space: nowrap;
    }
    .sa-pill.ok { border-color: rgba(52,211,153,0.4); color: var(--sa-ok); background: rgba(52,211,153,0.1); }
    .sa-pill.warn { border-color: rgba(251,191,36,0.5); color: var(--sa-warn); background: rgba(251,191,36,0.12); }
    .sa-pill.danger { border-color: rgba(248,113,113,0.5); color: var(--sa-danger); background: rgba(248,113,113,0.14); }
    .sa-pill.accent { border-color: rgba(56,189,248,0.45); color: var(--sa-accent); background: var(--sa-accent-soft); }
    .sa-pill.purple { border-color: rgba(167,139,250,0.45); color: var(--sa-purple); background: rgba(167,139,250,0.12); }
    .sa-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
    .sa-pulse { animation: saPulse 1.4s ease-in-out infinite; }
    @keyframes saPulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.45; transform: scale(1.22); } }
    .sa-tabs { display: flex; gap: 4px; background: var(--sa-surface-2); padding: 3px; border-radius: 8px; }
    .sa-tab {
      border: none; background: transparent; color: var(--sa-muted); font-size: 12px; font-weight: 600;
      padding: 5px 11px; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px;
      transition: background 0.15s, color 0.15s;
    }
    .sa-tab.active { background: var(--sa-surface); color: var(--sa-fg); box-shadow: 0 1px 3px rgba(0,0,0,0.2); }
    .sa-tab:hover:not(.active) { color: var(--sa-fg); }
    .sa-body { flex: 1; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
    .sa-flow {
      flex: 1; min-height: 0; display: grid;
      grid-template-columns: minmax(220px, 0.9fr) minmax(280px, 1.15fr) minmax(300px, 1.35fr);
      gap: 12px; padding: 12px 16px; overflow: hidden;
    }
    .sa-col {
      display: flex; flex-direction: column; min-height: 0;
      background: var(--sa-surface); border: 1px solid var(--sa-border); border-radius: 12px; overflow: hidden;
    }
    .sa-col-hd {
      display: flex; align-items: center; justify-content: space-between;
      padding: 9px 12px; border-bottom: 1px solid var(--sa-border); font-size: 12px; font-weight: 700;
      background: var(--sa-surface-2); flex-shrink: 0;
    }
    .sa-col-scroll { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
    .sa-card {
      border: 1px solid var(--sa-border); background: var(--sa-bg); border-radius: 10px; padding: 10px 11px;
      transition: border-color 0.15s, transform 0.15s, box-shadow 0.15s; cursor: pointer;
    }
    .sa-card:hover { border-color: var(--sa-accent); }
    .sa-card.selected { border-color: var(--sa-accent); box-shadow: 0 0 0 2px var(--sa-accent-soft); }
    .sa-card.dimmed { opacity: 0.45; }
    .sa-card.attention { border-color: rgba(248,113,113,0.7); background: rgba(248,113,113,0.06); }
    .sa-card-title { font-weight: 600; font-size: 12.5px; margin-bottom: 4px; display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .sa-card-meta { font-size: 11px; color: var(--sa-muted); display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .sa-card-text { font-size: 12px; color: var(--sa-fg); margin: 4px 0; word-break: break-word; }
    .sa-ws-group { border: 1px solid var(--sa-border); border-radius: 10px; overflow: hidden; background: var(--sa-surface-2); }
    .sa-ws-hd {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 8px 10px; font-weight: 700; font-size: 12.5px;
    }
    .sa-ws-sessions { display: flex; flex-direction: column; gap: 6px; padding: 0 8px 8px; }
    .sa-btn {
      border: 1px solid var(--sa-border); background: var(--sa-surface-2); color: var(--sa-fg);
      border-radius: 7px; padding: 4px 9px; font-size: 11.5px; font-weight: 600; cursor: pointer;
      transition: background 0.15s, border-color 0.15s;
    }
    .sa-btn:hover { border-color: var(--sa-accent); }
    .sa-btn.primary { background: var(--sa-accent); color: #0b1120; border-color: var(--sa-accent); }
    .sa-btn.danger { color: var(--sa-danger); border-color: rgba(248,113,113,0.5); }
    .sa-btn.warn { color: var(--sa-warn); border-color: rgba(251,191,36,0.5); }
    .sa-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .sa-actions { display: flex; gap: 5px; flex-wrap: wrap; margin-top: 7px; }
    .sa-composer {
      display: flex; align-items: center; gap: 8px; padding: 10px 16px;
      border-top: 1px solid var(--sa-border); background: var(--sa-surface); flex-shrink: 0;
    }
    .sa-input, .sa-select, .sa-textarea {
      background: var(--sa-bg); color: var(--sa-fg); border: 1px solid var(--sa-border);
      border-radius: 8px; padding: 7px 10px; font-size: 12.5px; outline: none; font-family: inherit;
    }
    .sa-input:focus, .sa-select:focus, .sa-textarea:focus { border-color: var(--sa-accent); }
    .sa-composer .sa-input { flex: 1; }
    .sa-scroll-page { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 14px; }
    .sa-grid-kpi { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
    .sa-kpi {
      background: var(--sa-surface); border: 1px solid var(--sa-border); border-radius: 10px; padding: 12px 14px;
    }
    .sa-kpi-label { font-size: 11px; color: var(--sa-muted); font-weight: 600; }
    .sa-kpi-value { font-size: 22px; font-weight: 800; margin-top: 4px; }
    .sa-kpi-sub { font-size: 11px; color: var(--sa-muted); margin-top: 2px; }
    .sa-section { background: var(--sa-surface); border: 1px solid var(--sa-border); border-radius: 12px; padding: 14px; }
    .sa-section-title { font-weight: 700; font-size: 13px; margin-bottom: 10px; display: flex; align-items: center; justify-content: space-between; }
    .sa-table { width: 100%; border-collapse: collapse; font-size: 12px; }
    .sa-table th, .sa-table td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--sa-border); }
    .sa-table th { color: var(--sa-muted); font-weight: 600; font-size: 11px; }
    .sa-bar-track { height: 7px; border-radius: 99px; background: var(--sa-surface-2); overflow: hidden; }
    .sa-bar-fill { height: 100%; background: var(--sa-accent); border-radius: 99px; }
    .sa-empty { text-align: center; color: var(--sa-muted); font-size: 12px; padding: 24px 12px; }
    .sa-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .sa-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
    .sa-field { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; color: var(--sa-muted); }
    .sa-q-card {
      border: 1px solid var(--sa-border); border-radius: 11px; padding: 12px 14px;
      background: var(--sa-surface); display: flex; flex-direction: column; gap: 8px;
    }
    .sa-q-card.p0 { border-left: 4px solid var(--sa-danger); }
    .sa-q-card.p1 { border-left: 4px solid var(--sa-warn); }
    .sa-q-card.p2 { border-left: 4px solid var(--sa-accent); }
    .sa-opt-btn {
      text-align: left; padding: 7px 10px; border-radius: 8px; border: 1px solid var(--sa-border);
      background: var(--sa-bg); color: var(--sa-fg); cursor: pointer; font-size: 12px;
      display: flex; flex-direction: column; gap: 2px;
    }
    .sa-opt-btn.active { border-color: var(--sa-accent); background: var(--sa-accent-soft); }
    .sa-banner {
      padding: 7px 14px; font-size: 12px; background: rgba(248,113,113,0.14); color: var(--sa-danger);
      border-bottom: 1px solid rgba(248,113,113,0.35); display: flex; align-items: center; justify-content: space-between;
    }
    .sa-hand { font-size: 14px; display: inline-block; }
  `

  function injectStyles() {
    const doc = (globalThis as any).document
    if (!doc || doc.getElementById(STYLE_ID)) return
    const el = doc.createElement('style')
    el.id = STYLE_ID
    el.textContent = CSS
    doc.head.appendChild(el)
  }

  function detectDark(): boolean {
    const win = globalThis as any
    const doc = win.document
    if (!doc?.body || !win.getComputedStyle) return true
    const bg = String(win.getComputedStyle(doc.body).backgroundColor || '')
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg)
    if (!m) return true
    const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])
    return lum < 128
  }

  function fmtAgo(ts: number): string {
    const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000))
    if (diff < 60) return `${diff}s`
    if (diff < 3600) return `${Math.floor(diff / 60)}m`
    return `${Math.floor(diff / 3600)}h`
  }

  function fmtMs(ms: number): string {
    if (!ms || ms <= 0) return '0s'
    if (ms < 1000) return `${ms}ms`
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
    if (state === 'failed' || state === 'aborted' || state === 'error' || state === 'saturated') return 'danger'
    if (state === 'routing' || state === 'dispatched' || state === 'in_progress' || state === 'reviewing_question') return 'accent'
    return ''
  }

  function isOpenQuestion(q: any): boolean {
    return q.state === 'queued' || q.state === 'triaging' || q.state === 'pending_human'
  }

  async function callApi(endpoint: string, payload?: any): Promise<any> {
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
      const { useState, useEffect, useCallback } = React

      function SuperAgentIcon(props: any) {
        const size = props?.size ?? 18
        return h('svg', {
          width: size, height: size, viewBox: '0 0 24 24',
          fill: 'none', stroke: 'currentColor', strokeWidth: 1.9,
          strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        },
          h('path', { d: 'M4 12h4l3-6 4 12 2.5-6H20' }),
          h('circle', { cx: 4, cy: 12, r: 1.5, fill: 'currentColor' }),
          h('circle', { cx: 20, cy: 6, r: 1.2, fill: 'currentColor' }),
          h('circle', { cx: 20, cy: 18, r: 1.2, fill: 'currentColor' }),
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
        const prioLabel = q.priority === 0 ? '🔴 安全/审批' : (q.priority === 1 ? '🟡 需求澄清' : '⚪ 待确认')

        return h('div', { className: `sa-q-card ${prioClass}` },
          h('div', { className: 'sa-row', style: { justifyContent: 'space-between' } },
            h('div', { className: 'sa-row' },
              h('span', { className: 'sa-hand sa-pulse' }, '🙋'),
              h('span', { className: `sa-pill ${q.priority === 0 ? 'danger' : (q.priority === 1 ? 'warn' : 'accent')}` }, prioLabel),
              q.continued ? h('span', { className: 'sa-pill purple' }, '重启恢复') : null,
              q.triage?.backend ? h('span', { className: 'sa-pill' }, `Decision:${q.triage.backend}`) : null,
            ),
            h('span', { className: 'sa-card-meta' }, `等待 ${fmtAgo(q.createdAt)}`),
          ),
          ...(q.items ?? []).map((item: any) =>
            h('div', { key: item.id, style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              h('div', { style: { fontWeight: 600, fontSize: '12.5px' } }, item.question),
              item.detail && !compact ? h('div', { className: 'sa-card-meta', style: { whiteSpace: 'pre-wrap' } }, item.detail) : null,
              item.options && item.options.length > 0
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                    ...item.options.map((opt: any) => {
                      const active = ((selections as any)[item.id] ?? []).includes(opt.label)
                      return h('button', {
                        key: opt.label,
                        type: 'button',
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
                placeholder: '补充说明 / 自定义答案（可选）',
                value: (customs as any)[item.id] ?? '',
                onChange: (e: any) => setCustoms({ ...customs, [item.id]: e.target.value }),
              }),
            ),
          ),
          q.triage?.recommendedOption
            ? h('div', { className: 'sa-card-meta' }, `🤖 Router 推荐：${q.triage.recommendedOption}${q.triage.routerReason ? ` — ${q.triage.routerReason}` : ''}`)
            : null,
          h('div', { className: 'sa-actions' },
            h('button', {
              type: 'button', className: 'sa-btn primary', disabled: busy,
              onClick: () => submit(),
            }, busy ? '提交中…' : '提交回答'),
            q.triage?.recommendedOption && q.items?.[0]
              ? h('button', {
                  type: 'button', className: 'sa-btn warn', disabled: busy,
                  onClick: () => submit([{ id: q.items[0].id, selected: [q.triage.recommendedOption] }]),
                }, '按推荐继续')
              : null,
          ),
        )
      }

      function SuperAgentDashboard({ uiWorkspace }: any) {
        const [tab, setTab] = useState('flow')
        const [snap, setSnap] = useState(null)
        const [metrics, setMetrics] = useState(null)
        const [error, setError] = useState('')
        const [selectedReqId, setSelectedReqId] = useState('')
        const [composerText, setComposerText] = useState('')
        const [composerWs, setComposerWs] = useState('')
        const [composerOrch, setComposerOrch] = useState(true)
        const [composerMode, setComposerMode] = useState('fast')
        const [sending, setSending] = useState(false)
        const [steerDraft, setSteerDraft] = useState({})
        const [steerOpen, setSteerOpen] = useState('')
        const [wsForm, setWsForm] = useState({ name: '', cwd: '', description: '', maxConcurrency: 2, defaultOrchestrator: true, orchestratorCombo: 'dsh-orchestrator' })
        const [windowDays, setWindowDays] = useState(7)

        const isDark = detectDark()

        const refresh = useCallback(async () => {
          try {
            const data = await callApi('snapshot')
            setSnap(data)
            setError('')
          } catch (e: any) {
            setError(e?.message || '无法连接 SuperAgent Host')
          }
        }, [])

        const loadMetrics = useCallback(async (days: number) => {
          try {
            const data = await callApi('metrics', { windowDays: days })
            setMetrics(data)
          } catch (e: any) {
            setError(e?.message || '加载监控数据失败')
          }
        }, [])

        useEffect(() => {
          injectStyles()
          refresh()
          const timer = setInterval(() => {
            const doc = (globalThis as any).document
            if (!doc?.hidden) refresh()
          }, 1500)
          return () => clearInterval(timer)
        }, [refresh])

        useEffect(() => {
          if (tab === 'metrics') loadMetrics(windowDays)
        }, [tab, windowDays, loadMetrics])

        const handleSubmit = async () => {
          const text = composerText.trim()
          if (!text || sending) return
          setSending(true)
          try {
            const res = await callApi('submit', {
              text,
              workspaceId: composerWs || undefined,
              forceOrchestrator: composerOrch,
              mode: composerMode,
            })
            setComposerText('')
            setSnap(res.snapshot)
            if (res.card?.id) setSelectedReqId(res.card.id)
          } catch (e: any) {
            setError(e?.message || '提交需求失败')
          } finally {
            setSending(false)
          }
        }

        const handleAnswer = async (questionId: string, answers: any[]) => {
          try {
            const res = await callApi('question/answer', { questionId, answers })
            setSnap(res.snapshot)
          } catch (e: any) {
            setError(e?.message || '提交回答失败')
          }
        }

        const handleSteer = async (sessionId: string) => {
          const msg = String((steerDraft as any)[sessionId] ?? '').trim()
          if (!msg) return
          try {
            const res = await callApi('session/steer', { sessionId, message: msg })
            setSnap(res.snapshot)
            setSteerDraft({ ...steerDraft, [sessionId]: '' })
            setSteerOpen('')
          } catch (e: any) {
            setError(e?.message || '插话失败')
          }
        }

        const handleStop = async (sessionId: string) => {
          try {
            const res = await callApi('session/stop', { sessionId })
            setSnap(res.snapshot)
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
            const res = await callApi('config/update', patch)
            setSnap(res.snapshot)
          } catch (e: any) {
            setError(e?.message || '保存配置失败')
          }
        }

        const addWorkspace = async () => {
          if (!wsForm.cwd.trim()) return
          try {
            const res = await callApi('workspace/upsert', wsForm)
            setSnap(res.snapshot)
            setWsForm({ name: '', cwd: '', description: '', maxConcurrency: 2, defaultOrchestrator: true, orchestratorCombo: 'dsh-orchestrator' })
          } catch (e: any) {
            setError(e?.message || '添加 Workspace 失败')
          }
        }

        const importWorkspaces = async () => {
          try {
            const res = await callApi('workspace/import')
            setSnap(res.snapshot)
          } catch (e: any) {
            setError(e?.message || '导入失败')
          }
        }

        const removeWorkspace = async (id: string) => {
          try {
            const res = await callApi('workspace/remove', { id })
            setSnap(res.snapshot)
          } catch (e: any) {
            setError(e?.message || '删除失败')
          }
        }

        const exportTelemetry = async (format: string) => {
          try {
            const res = await callApi('metrics/export', { windowDays, format })
            downloadText(res.filename, res.content)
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

        const selectedDispatchIds = new Set(
          selectedReqId ? dispatches.filter((d: any) => d.requestId === selectedReqId).map((d: any) => d.id) : [],
        )
        const selectedSessionIds = new Set(
          selectedReqId ? sessions.filter((s: any) => s.requestId === selectedReqId).map((s: any) => s.id) : [],
        )

        const renderFlowTab = () => h('div', { style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
          h('div', { className: 'sa-flow' },
            // Column 1: Intake Request Cards
            h('div', { className: 'sa-col' },
              h('div', { className: 'sa-col-hd' },
                h('span', null, '① 需求卡片流'),
                h('span', { className: 'sa-pill' }, `${requests.length}`),
              ),
              h('div', { className: 'sa-col-scroll' },
                requests.length === 0
                  ? h('div', { className: 'sa-empty' }, '在下方输入需求，生成卡片投入 Router →')
                  : requests.map((req: any) => {
                      const active = selectedReqId === req.id
                      const dimmed = selectedReqId && !active
                      return h('div', {
                        key: req.id,
                        className: `sa-card ${active ? 'selected' : ''} ${dimmed ? 'dimmed' : ''} ${req.state === 'attention' ? 'attention' : ''}`,
                        onClick: () => setSelectedReqId(active ? '' : req.id),
                      },
                        h('div', { className: 'sa-card-title' },
                          h('span', null, req.state === 'attention' ? '🙋 ' : '', req.text.slice(0, 34)),
                          h('span', { className: `sa-pill ${stateTone(req.state)}` }, req.state),
                        ),
                        h('div', { className: 'sa-card-text' }, req.text.length > 90 ? `${req.text.slice(0, 90)}…` : req.text),
                        h('div', { className: 'sa-card-meta' },
                          h('span', null, fmtAgo(req.createdAt)),
                          h('span', null, `派发 ${req.dispatchIds?.length ?? 0}`),
                          req.triage?.backend ? h('span', { className: 'sa-pill purple' }, `${req.triage.backend} ${Math.round((req.triage.confidence ?? 0) * 100)}%`) : null,
                        ),
                        req.routerNote ? h('div', { className: 'sa-card-meta', style: { marginTop: '4px', color: 'var(--sa-accent)' } }, req.routerNote) : null,
                      )
                    }),
              ),
            ),

            // Column 2: Router Transformation + Attention Inbox
            h('div', { className: 'sa-col' },
              h('div', { className: 'sa-col-hd' },
                h('span', null, '② Router 转化与待拍板'),
                h('span', { className: `sa-pill ${stateTone(data?.runtime?.routerState ?? 'idle')}` },
                  h('span', { className: `sa-dot ${(data?.runtime?.routerState ?? 'idle') !== 'idle' && (data?.runtime?.routerState ?? 'idle') !== 'paused' ? 'sa-pulse' : ''}` }),
                  data?.runtime?.routerState ?? 'idle',
                ),
              ),
              h('div', { className: 'sa-col-scroll' },
                openQuestions.length > 0
                  ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '6px' } },
                      ...openQuestions.slice(0, 3).map((q: any) =>
                        h(QuestionAnswerBox, { key: q.id, q, onSubmit: handleAnswer, compact: true }),
                      ),
                    )
                  : null,
                dispatches.length === 0 && routerInbox.length === 0
                  ? h('div', { className: 'sa-empty' }, 'Router 等待需求卡片流入')
                  : routerInbox.slice(0, 24).map((item: any) => {
                      const matches = !selectedReqId || item.requestId === selectedReqId
                      return h('div', {
                        key: item.id,
                        className: `sa-card ${!matches ? 'dimmed' : ''} ${item.kind === 'question_escalated' ? 'attention' : ''}`,
                        onClick: () => { if (item.requestId) setSelectedReqId(item.requestId === selectedReqId ? '' : item.requestId) },
                      },
                        h('div', { className: 'sa-card-title' },
                          h('span', null, item.title),
                          h('span', { className: 'sa-card-meta' }, fmtAgo(item.createdAt)),
                        ),
                        h('div', { className: 'sa-card-text' }, item.body),
                      )
                    }),
                selectedDispatchIds.size > 0
                  ? h('div', { className: 'sa-card-meta' }, `已关联 ${selectedDispatchIds.size} 条派单`)
                  : null,
              ),
            ),

            // Column 3: Workers -> Sessions
            h('div', { className: 'sa-col' },
              h('div', { className: 'sa-col-hd' },
                h('span', null, '③ Workers → Sessions'),
                h('span', { className: 'sa-pill accent' }, `并发 ${data?.activeSlots ?? 0}/${data?.maxSlots ?? 5}`),
              ),
              h('div', { className: 'sa-col-scroll' },
                workspaces.length === 0
                  ? h('div', { className: 'sa-empty' },
                      '尚未配置 Workspace。',
                      h('div', { style: { marginTop: '8px' } },
                        h('button', { type: 'button', className: 'sa-btn primary', onClick: () => setTab('settings') }, '去添加 / 一键导入'),
                      ),
                    )
                  : workspaces.map((ws: any) => {
                      const wsSessions = sessions.filter((s: any) => s.workspaceId === ws.id).slice(0, 8)
                      return h('div', { key: ws.id, className: 'sa-ws-group' },
                        h('div', { className: 'sa-ws-hd' },
                          h('div', { className: 'sa-row' },
                            h('span', null, `📁 ${ws.name}`),
                            h('span', { className: `sa-pill ${stateTone(ws.state)}` }, ws.state),
                            ws.pendingQuestions > 0
                              ? h('span', { className: 'sa-pill danger' }, `🙋 ${ws.pendingQuestions}`)
                              : null,
                          ),
                          h('span', { className: 'sa-card-meta' }, `${ws.activeSessions}/${ws.maxConcurrency}${ws.defaultOrchestrator ? ' · Orch' : ''}`),
                        ),
                        h('div', { className: 'sa-ws-sessions' },
                          wsSessions.length === 0
                            ? h('div', { className: 'sa-card-meta', style: { padding: '6px 4px' } }, '空闲 — 等待派单')
                            : wsSessions.map((s: any) => {
                                const highlighted = selectedReqId && selectedSessionIds.has(s.id)
                                const dimmed = selectedReqId && !selectedSessionIds.has(s.id)
                                return h('div', {
                                  key: s.id,
                                  className: `sa-card ${highlighted ? 'selected' : ''} ${dimmed ? 'dimmed' : ''} ${s.state === 'pending' ? 'attention' : ''}`,
                                },
                                  h('div', { className: 'sa-card-title' },
                                    h('span', null,
                                      s.state === 'pending' ? h('span', { className: 'sa-hand sa-pulse', style: { marginRight: '5px' }, title: '有待拍板问题' }, '🙋') : null,
                                      s.title,
                                    ),
                                    h('span', { className: `sa-pill ${stateTone(s.state)}` }, s.state),
                                  ),
                                  h('div', { className: 'sa-card-meta' },
                                    s.orchestratorEnabled ? h('span', { className: 'sa-pill purple' }, s.phase || 'Orchestrator') : null,
                                    s.currentTool ? h('span', null, `🔧 ${s.currentTool}`) : null,
                                    h('span', null, `${s.turns ?? 0}轮`),
                                    h('span', null, `${fmtTokens((s.inputTokens ?? 0) + (s.outputTokens ?? 0))} tok`),
                                    h('span', null, fmtAgo(s.createdAt)),
                                  ),
                                  s.lastSummary ? h('div', { className: 'sa-card-text', style: { color: 'var(--sa-muted)' } }, s.lastSummary) : null,
                                  h('div', { className: 'sa-actions' },
                                    h('button', { type: 'button', className: 'sa-btn primary', onClick: () => openSession(s.id) }, '打开会话'),
                                    s.state === 'pending'
                                      ? h('button', { type: 'button', className: 'sa-btn warn', onClick: () => setTab('questions') }, '🙋 作答')
                                      : null,
                                    h('button', { type: 'button', className: 'sa-btn', onClick: () => setSteerOpen(steerOpen === s.id ? '' : s.id) }, '插话'),
                                    s.state === 'running' || s.state === 'starting'
                                      ? h('button', { type: 'button', className: 'sa-btn danger', onClick: () => handleStop(s.id) }, '停止')
                                      : null,
                                  ),
                                  steerOpen === s.id
                                    ? h('div', { className: 'sa-row', style: { marginTop: '6px' } },
                                        h('input', {
                                          className: 'sa-input', style: { flex: 1 },
                                          placeholder: '向此 Session 插话…',
                                          value: (steerDraft as any)[s.id] ?? '',
                                          onChange: (e: any) => setSteerDraft({ ...steerDraft, [s.id]: e.target.value }),
                                          onKeyDown: (e: any) => { if (e.key === 'Enter') handleSteer(s.id) },
                                        }),
                                        h('button', { type: 'button', className: 'sa-btn primary', onClick: () => handleSteer(s.id) }, '发送'),
                                      )
                                    : null,
                                )
                              }),
                        ),
                      )
                    }),
              ),
            ),
          ),

          // Bottom Composer
          h('div', { className: 'sa-composer' },
            h('select', {
              className: 'sa-select', value: composerWs,
              onChange: (e: any) => setComposerWs(e.target.value),
            },
              h('option', { value: '' }, '自动路由'),
              ...workspaces.map((ws: any) => h('option', { key: ws.id, value: ws.id }, ws.name)),
            ),
            h('select', {
              className: 'sa-select', value: composerMode,
              onChange: (e: any) => setComposerMode(e.target.value),
            },
              h('option', { value: 'fast' }, '快速派单'),
              h('option', { value: 'wayfinder' }, '先拆解'),
            ),
            h('label', { className: 'sa-row', style: { fontSize: '12px', color: 'var(--sa-muted)', cursor: 'pointer' } },
              h('input', { type: 'checkbox', checked: composerOrch, onChange: (e: any) => setComposerOrch(!!e.target.checked) }),
              'Orchestrator',
            ),
            h('input', {
              className: 'sa-input',
              placeholder: '输入你的需求，回车生成卡片投入 Router…',
              value: composerText,
              onChange: (e: any) => setComposerText(e.target.value),
              onKeyDown: (e: any) => { if (e.key === 'Enter' && !e.shiftKey) handleSubmit() },
            }),
            h('button', {
              type: 'button', className: 'sa-btn primary', disabled: sending || !composerText.trim(),
              onClick: handleSubmit,
            }, sending ? '派发中…' : '投入 Router ⏎'),
          ),
        )

        const renderQuestionsTab = () => h('div', { className: 'sa-scroll-page' },
          h('div', { className: 'sa-section' },
            h('div', { className: 'sa-section-title' },
              h('span', null, `🙋 待拍板队列（${openQuestions.length}）`),
              h('span', { className: 'sa-card-meta' }, '排序：🔴 安全/审批 > 🟡 需求澄清 > ⚪ 其它（FIFO）'),
            ),
            openQuestions.length === 0
              ? h('div', { className: 'sa-empty' }, '目前没有待处理的 Worker 提问，所有任务安静推进中 ✨')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                  ...openQuestions.map((q: any) => h(QuestionAnswerBox, { key: q.id, q, onSubmit: handleAnswer })),
                ),
          ),
          h('div', { className: 'sa-section' },
            h('div', { className: 'sa-section-title' },
              h('span', null, `已处理 / Router 代答审计（${closedQuestions.length}）`),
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
                      h('td', null, h('span', { className: `sa-pill ${stateTone(q.state)}` }, q.overridden ? '已纠正' : q.state)),
                      h('td', null, q.items?.[0]?.question ?? ''),
                      h('td', null, q.category),
                      h('td', null, q.answeredBy ?? '-'),
                      h('td', null, fmtMs(q.waitMs ?? 0)),
                      h('td', null, fmtAgo(q.answeredAt ?? q.createdAt)),
                    ),
                  )),
                ),
          ),
        )

        const renderMetricsTab = () => {
          const m = metrics as any
          return h('div', { className: 'sa-scroll-page' },
            h('div', { className: 'sa-row', style: { justifyContent: 'space-between' } },
              h('div', { className: 'sa-row' },
                h('span', { style: { fontWeight: 700 } }, '统计窗口：'),
                ...[1, 7, 30].map(d => h('button', {
                  key: d, type: 'button',
                  className: `sa-btn ${windowDays === d ? 'primary' : ''}`,
                  onClick: () => setWindowDays(d),
                }, `近 ${d} 天`)),
                h('button', { type: 'button', className: 'sa-btn', onClick: () => loadMetrics(windowDays) }, '刷新'),
              ),
              h('div', { className: 'sa-row' },
                h('button', { type: 'button', className: 'sa-btn', onClick: () => exportTelemetry('jsonl') }, '导出 JSONL'),
                h('button', { type: 'button', className: 'sa-btn', onClick: () => exportTelemetry('csv') }, '导出 CSV'),
              ),
            ),
            !m
              ? h('div', { className: 'sa-empty' }, '正在聚合埋点数据…')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
                  h('div', { className: 'sa-grid-kpi' },
                    h('div', { className: 'sa-kpi' },
                      h('div', { className: 'sa-kpi-label' }, '每需求平均打扰'),
                      h('div', { className: 'sa-kpi-value' }, String(m.attention.questionsPerRequest)),
                      h('div', { className: 'sa-kpi-sub' }, `总提问 ${m.attention.questionsRaised} / 需求 ${m.execution.requestsCreated}`),
                    ),
                    h('div', { className: 'sa-kpi' },
                      h('div', { className: 'sa-kpi-label' }, '平均等待人工'),
                      h('div', { className: 'sa-kpi-value' }, fmtMs(m.attention.avgHumanWaitMs)),
                      h('div', { className: 'sa-kpi-sub' }, `P95 ${fmtMs(m.attention.p95HumanWaitMs)}`),
                    ),
                    h('div', { className: 'sa-kpi' },
                      h('div', { className: 'sa-kpi-label' }, 'Router 拦截率 / 推翻率'),
                      h('div', { className: 'sa-kpi-value' }, `${Math.round(m.attention.interceptRate * 100)}%`),
                      h('div', { className: 'sa-kpi-sub' }, `推翻率 ${Math.round(m.attention.overrideRate * 100)}% (${m.attention.overriddenCount})`),
                    ),
                    h('div', { className: 'sa-kpi' },
                      h('div', { className: 'sa-kpi-label' }, '任务完成率'),
                      h('div', { className: 'sa-kpi-value' }, `${Math.round(m.execution.completionRate * 100)}%`),
                      h('div', { className: 'sa-kpi-sub' }, `完成 ${m.execution.sessionsDone} / 失败 ${m.execution.sessionsFailed}`),
                    ),
                    h('div', { className: 'sa-kpi' },
                      h('div', { className: 'sa-kpi-label' }, 'Decision 调用 / 延迟'),
                      h('div', { className: 'sa-kpi-value' }, `${m.decision.calls}`),
                      h('div', { className: 'sa-kpi-sub' }, `P50 ${fmtMs(m.decision.p50LatencyMs)} · P95 ${fmtMs(m.decision.p95LatencyMs)} · fail-open ${Math.round(m.decision.failOpenRate * 100)}%`),
                    ),
                  ),
                  h('div', { className: 'sa-section' },
                    h('div', { className: 'sa-section-title' }, '按 Workspace 效能明细'),
                    m.byWorkspace.length === 0
                      ? h('div', { className: 'sa-empty' }, '暂无 Workspace 执行记录')
                      : h('table', { className: 'sa-table' },
                          h('thead', null, h('tr', null,
                            h('th', null, 'Workspace'), h('th', null, 'Session'), h('th', null, '完成'),
                            h('th', null, '失败'), h('th', null, '提问数'), h('th', null, '均耗时'), h('th', null, '均等人工'),
                          )),
                          h('tbody', null, ...m.byWorkspace.map((row: any) =>
                            h('tr', { key: row.workspaceId },
                              h('td', null, row.name),
                              h('td', null, row.sessionsTotal),
                              h('td', null, row.sessionsDone),
                              h('td', null, row.sessionsFailed),
                              h('td', null, row.questionsRaised),
                              h('td', null, fmtMs(row.avgDurationMs)),
                              h('td', null, fmtMs(row.avgWaitHumanMs)),
                            ),
                          )),
                        ),
                  ),
                  h('div', { className: 'sa-section' },
                    h('div', { className: 'sa-section-title' }, '提问分类分布'),
                    ...Object.entries(m.attention.byCategory).map(([cat, count]) => {
                      const pct = m.attention.questionsRaised > 0 ? Math.round((Number(count) / m.attention.questionsRaised) * 100) : 0
                      return h('div', { key: cat, style: { marginBottom: '8px' } },
                        h('div', { className: 'sa-row', style: { justifyContent: 'space-between', marginBottom: '3px', fontSize: '12px' } },
                          h('span', null, cat),
                          h('span', null, `${count} (${pct}%)`),
                        ),
                        h('div', { className: 'sa-bar-track' }, h('div', { className: 'sa-bar-fill', style: { width: `${pct}%` } })),
                      )
                    }),
                  ),
                ),
          )
        }

        const renderSettingsTab = () => h('div', { className: 'sa-scroll-page' },
          h('div', { className: 'sa-section' },
            h('div', { className: 'sa-section-title' },
              h('span', null, 'Workspace 名册（Workers）'),
              h('button', { type: 'button', className: 'sa-btn', onClick: importWorkspaces }, '一键导入 DSH 现有 Workspace'),
            ),
            h('div', { className: 'sa-form-grid', style: { marginBottom: '10px' } },
              h('label', { className: 'sa-field' }, '名称',
                h('input', { className: 'sa-input', value: wsForm.name, placeholder: 'dsh-tui-pi', onChange: (e: any) => setWsForm({ ...wsForm, name: e.target.value }) })),
              h('label', { className: 'sa-field' }, '目录路径',
                h('input', { className: 'sa-input', value: wsForm.cwd, placeholder: '/Users/you/repo', onChange: (e: any) => setWsForm({ ...wsForm, cwd: e.target.value }) })),
              h('label', { className: 'sa-field' }, '简介（供 Router 路由）',
                h('input', { className: 'sa-input', value: wsForm.description, placeholder: '前端 UI / Go 服务…', onChange: (e: any) => setWsForm({ ...wsForm, description: e.target.value }) })),
              h('label', { className: 'sa-field' }, '并发上限',
                h('input', { className: 'sa-input', type: 'number', min: 1, max: 16, value: wsForm.maxConcurrency, onChange: (e: any) => setWsForm({ ...wsForm, maxConcurrency: Number(e.target.value) || 2 }) })),
            ),
            h('div', { className: 'sa-row', style: { marginBottom: '12px' } },
              h('label', { className: 'sa-row', style: { fontSize: '12px' } },
                h('input', { type: 'checkbox', checked: wsForm.defaultOrchestrator, onChange: (e: any) => setWsForm({ ...wsForm, defaultOrchestrator: !!e.target.checked }) }),
                '默认开启 dsh-orchestrator',
              ),
              h('button', { type: 'button', className: 'sa-btn primary', onClick: addWorkspace }, '添加 / 更新 Workspace'),
            ),
            workspaces.length === 0
              ? h('div', { className: 'sa-empty' }, '暂无 Workspace')
              : h('table', { className: 'sa-table' },
                  h('thead', null, h('tr', null, h('th', null, '名称'), h('th', null, '目录'), h('th', null, '状态'), h('th', null, 'Orch'), h('th', null, '并发'), h('th', null, '操作'))),
                  h('tbody', null, ...workspaces.map((ws: any) =>
                    h('tr', { key: ws.id },
                      h('td', null, ws.name),
                      h('td', { style: { color: 'var(--sa-muted)' } }, ws.cwd),
                      h('td', null, h('span', { className: `sa-pill ${stateTone(ws.state)}` }, ws.state)),
                      h('td', null, ws.defaultOrchestrator ? 'ON' : 'OFF'),
                      h('td', null, ws.maxConcurrency),
                      h('td', null, h('button', { type: 'button', className: 'sa-btn danger', onClick: () => removeWorkspace(ws.id) }, '移除')),
                    ),
                  )),
                ),
          ),

          h('div', { className: 'sa-section' },
            h('div', { className: 'sa-section-title' }, '调度与注意力策略'),
            h('div', { className: 'sa-form-grid' },
              h('label', { className: 'sa-field' }, 'Worker 提问策略',
                h('select', {
                  className: 'sa-select', value: settings.questionPolicy ?? 'human_only',
                  onChange: (e: any) => updateConfig({ questionPolicy: e.target.value }),
                },
                  h('option', { value: 'human_only' }, '全转人工（Dashboard 队列直答，最稳）'),
                  h('option', { value: 'router_triage' }, 'Router 预筛（安全/歧义转人，技术碎事代答）'),
                  h('option', { value: 'router_first' }, 'Router 优先代答（安全硬闸仍转人）'),
                ),
              ),
              h('label', { className: 'sa-field' }, '全局最大并发 Worker',
                h('input', {
                  className: 'sa-input', type: 'number', min: 1, max: 32,
                  value: settings.maxConcurrentWorkers ?? 5,
                  onChange: (e: any) => updateConfig({ maxConcurrentWorkers: Number(e.target.value) || 5 }),
                }),
              ),
              h('label', { className: 'sa-field' }, '默认 Orchestrator 组合',
                h('input', {
                  className: 'sa-input', value: settings.defaultOrchestratorCombo ?? 'dsh-orchestrator',
                  onChange: (e: any) => updateConfig({ defaultOrchestratorCombo: e.target.value }),
                }),
              ),
            ),
          ),

          h('div', { className: 'sa-section' },
            h('div', { className: 'sa-section-title' },
              h('span', null, 'Decision 快速决策层（可选 · Fail-Open）'),
              h('label', { className: 'sa-row', style: { fontSize: '12px', cursor: 'pointer' } },
                h('input', {
                  type: 'checkbox', checked: !!settings.decisionEnabled,
                  onChange: (e: any) => updateConfig({ decisionEnabled: !!e.target.checked }),
                }),
                settings.decisionEnabled ? '已开启' : '已关闭（纯 LLM）',
              ),
            ),
            h('div', { className: 'sa-form-grid' },
              h('label', { className: 'sa-field' }, '决策后端',
                h('select', {
                  className: 'sa-select', value: settings.decisionBackend ?? 'systemone',
                  onChange: (e: any) => updateConfig({ decisionBackend: e.target.value }),
                },
                  h('option', { value: 'systemone' }, 'System One (Jev / gemini-decision-1)'),
                  h('option', { value: 'small-llm' }, '极快小模型 (host ctx.llm)'),
                ),
              ),
              h('label', { className: 'sa-field' }, 'System One 提供方',
                h('select', {
                  className: 'sa-select', value: settings.decisionSystemOneProvider ?? 'native',
                  onChange: (e: any) => updateConfig({ decisionSystemOneProvider: e.target.value }),
                },
                  h('option', { value: 'native' }, 'native (api.typesafe.ai)'),
                  h('option', { value: 'go' }, 'go (opencode.ai/inference/go)'),
                ),
              ),
              h('label', { className: 'sa-field' }, '模型 ID（留空用默认 / small-llm 填 provider/model）',
                h('input', {
                  className: 'sa-input', value: settings.decisionModel ?? '',
                  placeholder: settings.decisionBackend === 'small-llm' ? 'deepseek/deepseek-flash' : 'jev-1.13.0',
                  onChange: (e: any) => updateConfig({ decisionModel: e.target.value }),
                }),
              ),
            ),
            h('div', { className: 'sa-row', style: { marginTop: '10px', gap: '16px', fontSize: '12px' } },
              h('label', { className: 'sa-row' },
                h('input', { type: 'checkbox', checked: !!settings.decisionSiteIntakeTriage, onChange: (e: any) => updateConfig({ decisionSiteIntakeTriage: !!e.target.checked }) }),
                'intake_triage（入口预分诊）',
              ),
              h('label', { className: 'sa-row' },
                h('input', { type: 'checkbox', checked: !!settings.decisionSiteQuestionTriage, onChange: (e: any) => updateConfig({ decisionSiteQuestionTriage: !!e.target.checked }) }),
                'question_triage（提问风险分诊）',
              ),
              h('label', { className: 'sa-row' },
                h('input', { type: 'checkbox', checked: !!settings.decisionSiteSessionMatcher, onChange: (e: any) => updateConfig({ decisionSiteSessionMatcher: !!e.target.checked }) }),
                'session_matcher（会话匹配）',
              ),
              h('label', { className: 'sa-row' },
                h('input', { type: 'checkbox', checked: !!settings.decisionSiteDeliveryGate, onChange: (e: any) => updateConfig({ decisionSiteDeliveryGate: !!e.target.checked }) }),
                'delivery_gate（交付静默过滤）',
              ),
            ),
          ),
        )

        return h('div', { className: `sa-root ${isDark ? 'sa-dark' : 'sa-light'}` },
          h('div', { className: 'sa-topbar' },
            h('div', { className: 'sa-brand' },
              h(SuperAgentIcon, { size: 18 }),
              h('span', null, 'SuperAgent'),
              h('div', { className: 'sa-pills' },
                h('span', { className: `sa-pill ${stateTone(data?.runtime?.routerState ?? 'idle')}` },
                  h('span', { className: 'sa-dot' }),
                  `Router: ${data?.runtime?.routerState ?? 'idle'}`,
                ),
                h('span', { className: 'sa-pill accent' }, `并发 ${data?.activeSlots ?? 0}/${data?.maxSlots ?? 5}`),
                openQuestions.length > 0
                  ? h('button', { type: 'button', className: 'sa-pill danger', style: { cursor: 'pointer' }, onClick: () => setTab('questions') },
                      h('span', { className: 'sa-hand sa-pulse' }, '🙋'),
                      `${openQuestions.length} 待拍板`,
                    )
                  : h('span', { className: 'sa-pill ok' }, '0 待拍板'),
                h('span', { className: `sa-pill ${dHealth.enabled ? 'purple' : ''}` },
                  `Decision: ${dHealth.enabled ? dHealth.backend : 'OFF'}`,
                ),
              ),
            ),
            h('div', { className: 'sa-tabs' },
              h('button', { type: 'button', className: `sa-tab ${tab === 'flow' ? 'active' : ''}`, onClick: () => setTab('flow') }, '指挥台'),
              h('button', { type: 'button', className: `sa-tab ${tab === 'questions' ? 'active' : ''}`, onClick: () => setTab('questions') },
                `🙋 提问队列${openQuestions.length > 0 ? ` (${openQuestions.length})` : ''}`,
              ),
              h('button', { type: 'button', className: `sa-tab ${tab === 'metrics' ? 'active' : ''}`, onClick: () => setTab('metrics') }, '📊 监控与效能'),
              h('button', { type: 'button', className: `sa-tab ${tab === 'settings' ? 'active' : ''}`, onClick: () => setTab('settings') }, 'Workspace & 设置'),
            ),
          ),
          error
            ? h('div', { className: 'sa-banner' },
                h('span', null, error),
                h('button', { type: 'button', className: 'sa-btn', onClick: () => setError('') }, '关闭'),
              )
            : null,
          h('div', { className: 'sa-body' },
            tab === 'flow' ? renderFlowTab()
              : tab === 'questions' ? renderQuestionsTab()
              : tab === 'metrics' ? renderMetricsTab()
              : renderSettingsTab(),
          ),
        )
      }

      return {
        name: 'dsh-superagent-client',
        inject: ['slots'],
        apply(ctx: any) {
          const getUiWorkspace = () => ctx.get?.('uiWorkspace')
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PANEL_ID }, () =>
              h(SuperAgentDashboard, { uiWorkspace: getUiWorkspace() }),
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
