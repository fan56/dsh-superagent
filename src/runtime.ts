/**
 * SuperAgent runtime coordinator.
 *
 * Manages:
 * - Singleton Router Session (`superagent-router` preset, 6 scoped tools)
 * - Managed Worker Sessions (`superagent-worker` preset, `dsh-orchestrator` ON by default)
 * - Real-time session/agent event tracking (status, phase, tool, tokens, errors)
 * - Durable ask_user queue integration + optional Decision-layer pre-triage
 * - Clean concurrency slot accounting (pending questions release their slot)
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { DEFAULT_ORCHESTRATOR_COMBO, DEFAULT_ORCHESTRATOR_PROVIDER, normalizeOrchestratorCombo, resolveSettings } from './config.ts'
import { DecisionClient } from './decision.ts'
import { QuestionQueue } from './question-queue.ts'
import { isQuestionOpen, sortQuestions, SuperAgentStore } from './store.ts'
import { redactText, TelemetryCollector } from './telemetry.ts'
import type {
  DashboardSnapshot,
  LlmCatalogProvider,
  ManagedSession,
  OrchestratorComboOption,
  QuestionAnswerPayload,
  QueuedQuestion,
  SuperAgentSettings,
  UserRequestCard,
  WorkspaceConfig,
} from './types.ts'

export const ROUTER_PRESET = 'superagent-router'
export const WORKER_PRESET = 'superagent-worker'

const PARALLEL_WORKER_GUIDANCE = [
  '[SuperAgent Execution Policy]',
  'You are a managed Worker executing inside a parallel multi-workspace system.',
  '- Default to autonomous technical decisions: pick clean, idiomatic engineering defaults and verify with tests.',
  '- Do NOT call ask_user_question for routine technical choices or facts discoverable in the repository.',
  '- Only call ask_user_question for genuine requirement ambiguity or security/irreversible actions; batch into 1 concise question with concrete options.',
  '- Finish with a short, factual summary of changes, verification, and any risks.',
].join('\n')

function newId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomUUID().slice(0, 6)}`
}

export class SuperAgentRuntime {
  private readonly ctx: Context
  private settings: SuperAgentSettings
  readonly store: SuperAgentStore
  readonly telemetry: TelemetryCollector
  readonly decision: DecisionClient
  readonly questions: QuestionQueue
  private routerBound = new WeakSet<Agent>()
  private disposers: Array<() => void> = []

  constructor(ctx: Context, initialConfig: Partial<SuperAgentSettings>) {
    this.ctx = ctx
    this.settings = resolveSettings(initialConfig)
    this.store = new SuperAgentStore(this.settings.stateDir)
    this.telemetry = new TelemetryCollector(this.settings.stateDir, {
      enabled: this.settings.telemetryEnabled,
      retentionDays: this.settings.telemetryRetentionDays,
    })
    this.decision = new DecisionClient({
      getSettings: () => this.settings,
      telemetry: this.telemetry,
      resolveCredential: async (ref) => {
        const creds = this.ctx.get('credentials') as { resolve?(r: string): Promise<string | undefined> } | undefined
        return creds?.resolve?.(ref)
      },
      smallLlm: async ({ provider, model, prompt, signal }) => {
        const llm = this.ctx.get('llm') as {
          generate?(opts: Record<string, unknown>): Promise<{ text?: string }>
          stream?(opts: Record<string, unknown>): AsyncIterable<{ type?: string; text?: string; delta?: string }>
        } | undefined
        if (!llm) throw new Error('host llm service unavailable')
        if (typeof llm.stream === 'function') {
          let out = ''
          for await (const chunk of llm.stream({
            provider,
            model,
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
            signal,
          })) {
            if (chunk.type === 'text-delta') out += chunk.text ?? chunk.delta ?? ''
          }
          return out
        }
        throw new Error('host llm.stream unavailable')
      },
    })
    this.questions = new QuestionQueue({
      store: this.store,
      getSettings: () => this.settings,
      decision: this.decision,
      telemetry: this.telemetry,
      onRequestRouterTriage: (q) => { void this.promptRouterForQuestion(q) },
      deliverContinuedAnswer: (q, ans) => this.deliverContinuedAnswer(q, ans),
    })
  }

  getSettings(): SuperAgentSettings {
    return this.settings
  }

  updateSettings(patch: Partial<SuperAgentSettings>): SuperAgentSettings {
    this.settings = resolveSettings({ ...this.settings, ...patch })
    this.telemetry.configure({
      enabled: this.settings.telemetryEnabled,
      retentionDays: this.settings.telemetryRetentionDays,
    })
    if (patch.routerTriageTimeoutMs !== undefined || patch.decisionEnabled !== undefined) {
      this.store.data.runtime.lastTickAt = Date.now()
      this.store.save()
    }
    return this.settings
  }

  start(): void {
    const recovered = this.questions.reconcileAfterRestart()
    if (recovered > 0) {
      this.ctx.logger?.info?.(`dsh-superagent: recovered ${recovered} pending question(s) from disk`)
    }
    this.disposers.push(this.questions.install(this.ctx))
    this.installHostListeners()
  }

  stop(): void {
    for (const d of this.disposers) {
      try { d() } catch { /* ignore */ }
    }
    this.disposers = []
  }

  private installHostListeners(): void {
    const statusDispose = this.ctx.on('agent/status', (payload) => {
      const agent = (payload as unknown as { agent?: Agent }).agent
      const status = (payload as unknown as { status?: string }).status
      if (!agent || !status) return
      const sid = String(agent.id)
      if (sid === this.store.data.runtime.routerSessionId) {
        if (status === 'idle' && !this.store.data.runtime.paused && this.store.data.runtime.routerState !== 'paused') {
          this.store.data.runtime.routerState = 'idle'
          this.store.save()
        }
        return
      }
      const managed = this.store.getSession(sid)
      if (!managed) return
      const now = Date.now()
      if (status === 'running') {
        if (managed.state !== 'pending') {
          managed.state = 'running'
          managed.holdsSlot = true
          managed.startedAt ??= now
        }
      } else if (status === 'idle') {
        if (managed.state === 'running' || managed.state === 'starting') {
          managed.state = 'idle'
          managed.holdsSlot = false
          managed.endedAt = now
          this.telemetry.emit({
            event: 'session.ended',
            requestId: managed.requestId,
            dispatchId: managed.dispatchId,
            workerId: managed.workspaceId,
            sessionId: sid,
            data: {
              state: managed.state,
              turns: managed.turns,
              durationMs: managed.startedAt ? now - managed.startedAt : 0,
            },
          })
          this.store.pushInbox({
            id: newId('inbox'),
            kind: 'worker_done',
            title: `✓ ${managed.title}`,
            body: managed.lastSummary || 'Worker 已完成本轮执行',
            ...(managed.requestId ? { requestId: managed.requestId } : {}),
            workspaceId: managed.workspaceId,
            sessionId: sid,
            createdAt: now,
          })
          void this.notifyRouterWorkerFinished(managed)
        }
      }
      managed.updatedAt = now
      this.store.upsertSession(managed)
    }, { global: true })
    if (typeof statusDispose === 'function') this.disposers.push(statusDispose)

    const eventDispose = this.ctx.on('session/event', (session, event: SessionEvent) => {
      const sid = String(session.id)
      const managed = this.store.getSession(sid)
      if (!managed) return
      const now = Date.now()
      const ev = event as unknown as { type: string; data?: Record<string, unknown> }
      if (ev.type === 'tool/call' && typeof ev.data?.name === 'string') {
        managed.currentTool = ev.data.name
        managed.updatedAt = now
        this.store.save()
      } else if (ev.type === 'tool/result' && ev.data?.isError === true) {
        this.telemetry.emit({
          event: 'session.tool_error',
          requestId: managed.requestId,
          workerId: managed.workspaceId,
          sessionId: sid,
          data: { tool: managed.currentTool ?? 'unknown' },
        })
      } else if (ev.type === 'assistant/message') {
        managed.turns++
        const msg = ev.data?.message as { content?: Array<{ type: string; text?: string }>; usage?: { inputTokens?: number; outputTokens?: number } } | undefined
        if (msg?.usage) {
          managed.inputTokens += Number(msg.usage.inputTokens ?? 0)
          managed.outputTokens += Number(msg.usage.outputTokens ?? 0)
        }
        const text = msg?.content?.filter(b => b.type === 'text').map(b => b.text ?? '').join(' ').trim()
        if (text) managed.lastSummary = redactText(text.replace(/\s+/g, ' '), 180)
        managed.updatedAt = now
        this.readOrchestratorPhase(session, managed)
        this.store.save()
      } else if (ev.type === 'compaction/summary' || ev.type === 'compaction/applied') {
        this.telemetry.emit({
          event: 'session.compacted',
          requestId: managed.requestId,
          workerId: managed.workspaceId,
          sessionId: sid,
        })
      } else if (ev.type === 'turn/end') {
        const reason = String(ev.data?.reason ?? '')
        if (reason === 'error' || reason === 'failed') {
          managed.state = 'failed'
          managed.holdsSlot = false
          managed.endedAt = now
          this.store.pushInbox({
            id: newId('inbox'),
            kind: 'worker_failed',
            title: `✕ ${managed.title}`,
            body: managed.error || 'Worker 回合异常结束',
            ...(managed.requestId ? { requestId: managed.requestId } : {}),
            workspaceId: managed.workspaceId,
            sessionId: sid,
            createdAt: now,
          })
        }
        managed.currentTool = undefined
        managed.updatedAt = now
        this.store.upsertSession(managed)
      }
    }, { global: true })
    if (typeof eventDispose === 'function') this.disposers.push(eventDispose)
  }

  private readOrchestratorPhase(session: unknown, managed: ManagedSession): void {
    try {
      const projections = this.ctx.get('sessionProjections') as {
        stateOf?(s: unknown, key: string): Record<string, unknown> | undefined
      } | undefined
      const orch = projections?.stateOf?.(session, 'orchestrator')
      if (!orch) return
      const role = typeof orch.role === 'string' ? orch.role : undefined
      const round = typeof orch.reviewRound === 'number' ? orch.reviewRound : undefined
      const nextPhase = role ? (round && round > 0 ? `${role} R${round}` : role) : undefined
      if (nextPhase && nextPhase !== managed.phase) {
        const prev = managed.phase
        managed.phase = nextPhase
        this.telemetry.emit({
          event: 'session.phase_changed',
          requestId: managed.requestId,
          workerId: managed.workspaceId,
          sessionId: managed.id,
          data: { from: prev ?? 'none', to: nextPhase },
        })
      }
    } catch {
      // Orchestrator plugin may not be installed.
    }
  }

  /** Lazily create or resolve the singleton Router Agent and mount its 6 tools. */
  async ensureRouterAgent(): Promise<Agent> {
    const controller = this.ctx.get('sessionController')
    if (!controller) throw new Error('sessionController service is unavailable')

    let rid = this.store.data.runtime.routerSessionId
    let resolved = rid
      ? await controller.resolveAgent(rid as SessionId)
      : undefined

    if (!resolved || ('error' in resolved && resolved.error.code === 'session/not-found')) {
      const wsCwd = this.settings.stateDir
      const created = await controller.create({
        cwd: wsCwd,
        agentPreset: ROUTER_PRESET,
      })
      rid = String(created.sessionId)
      this.store.data.runtime.routerSessionId = rid
      this.store.save()
      await controller.rename({ sessionId: created.sessionId, title: 'SuperAgent Router' })
      if (this.settings.routerProvider && this.settings.routerModel) {
        await controller.selectModel({
          sessionId: created.sessionId,
          provider: this.settings.routerProvider,
          model: this.settings.routerModel,
        })
      }
      resolved = await controller.resolveAgent(created.sessionId)
    }
    if ('error' in resolved) throw new Error(`Failed to resolve router agent: ${String(resolved.error.message ?? resolved.error.code)}`)
    const agent = resolved.agent
    if (!this.routerBound.has(agent)) {
      this.bindRouterTools(agent)
      this.routerBound.add(agent)
    }
    return agent
  }

  private bindRouterTools(agent: Agent): void {
    const reg = (agent as unknown as {
      ctx?: { tools?: { register(def: Record<string, unknown>): () => void } }
    }).ctx?.tools
    if (!reg?.register) return

    const jsonTool = (
      name: string,
      description: string,
      properties: Record<string, unknown>,
      required: string[],
      execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>>,
    ) => {
      reg.register({
        name,
        description,
        parameters: { type: 'object', properties, required, additionalProperties: false },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute: async (args: unknown) => execute((args ?? {}) as Record<string, unknown>),
      })
    }

    jsonTool(
      'superagent_list_workspaces',
      'List all configured target workspaces (id, name, cwd, description, defaultOrchestrator, state, activeSessions).',
      {},
      [],
      async () => ({ workspaces: this.store.workspaceSnapshots() }),
    )

    jsonTool(
      'superagent_list_sessions',
      'List recent managed Worker sessions, optionally filtered by workspaceId.',
      { workspaceId: { type: 'string' } },
      [],
      async (args) => {
        const wsId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined
        const list = this.store.data.sessions
          .filter(s => !wsId || s.workspaceId === wsId)
          .slice(-30)
        return { sessions: list }
      },
    )

    jsonTool(
      'superagent_dispatch_task',
      'Dispatch a structured Mandate to a target workspace Worker session (creates a new session or continues an existing one). Orchestrator is enabled by default.',
      {
        requestId: { type: 'string' },
        workspaceId: { type: 'string' },
        title: { type: 'string' },
        mandate: { type: 'string' },
        mode: { type: 'string', enum: ['new', 'continue'] },
        sessionId: { type: 'string' },
        useOrchestrator: { type: 'boolean' },
      },
      ['requestId', 'workspaceId', 'title', 'mandate'],
      async (args) => {
        const res = await this.dispatchTask({
          requestId: String(args.requestId),
          workspaceId: String(args.workspaceId),
          title: String(args.title),
          mandate: String(args.mandate),
          mode: args.mode === 'continue' ? 'continue' : 'new',
          ...(typeof args.sessionId === 'string' ? { sessionId: args.sessionId } : {}),
          ...(typeof args.useOrchestrator === 'boolean' ? { useOrchestrator: args.useOrchestrator } : {}),
        })
        return res
      },
    )

    jsonTool(
      'superagent_steer_session',
      'Send a concise follow-up instruction into an existing Worker session.',
      { sessionId: { type: 'string' }, message: { type: 'string' } },
      ['sessionId', 'message'],
      async (args) => {
        await this.steerSession(String(args.sessionId), String(args.message))
        return { ok: true }
      },
    )

    jsonTool(
      'superagent_read_session_status',
      'Read current status, phase, pending questions, and latest summary of a managed Worker session.',
      { sessionId: { type: 'string' } },
      ['sessionId'],
      async (args) => {
        const session = this.store.getSession(String(args.sessionId))
        if (!session) return { ok: false, error: 'session not found' }
        const openQuestions = this.store.data.questions.filter(q => q.sessionId === session.id && isQuestionOpen(q.state))
        return { ok: true, session, openQuestions }
      },
    )

    jsonTool(
      'superagent_triage_question',
      'Resolve or escalate a triaging Worker ask_user question. Use action="answer" ONLY when directly answered by the original request with zero security risk; otherwise use action="escalate" with a recommendedOption.',
      {
        questionId: { type: 'string' },
        action: { type: 'string', enum: ['answer', 'escalate'] },
        selectedOption: { type: 'string' },
        customText: { type: 'string' },
        reason: { type: 'string' },
      },
      ['questionId', 'action'],
      async (args) => {
        const qid = String(args.questionId)
        const action = String(args.action)
        const reason = typeof args.reason === 'string' ? args.reason : undefined
        if (action === 'answer') {
          const record = this.store.data.questions.find(q => q.id === qid)
          if (!record) return { ok: false, error: 'question not found' }
          const firstItem = record.items[0]
          if (!firstItem) return { ok: false, error: 'empty question' }
          const selected = typeof args.selectedOption === 'string' && args.selectedOption ? [args.selectedOption] : []
          const custom = typeof args.customText === 'string' ? args.customText : undefined
          const res = await this.questions.answer(qid, {
            answers: [{ id: firstItem.id, selected, ...(custom ? { custom } : {}) }],
          }, 'router', reason)
          return res.ok ? { ok: true, state: res.question.state } : res
        }
        const esc = this.questions.escalate(
          qid,
          typeof args.selectedOption === 'string' ? args.selectedOption : undefined,
          reason,
        )
        return esc ? { ok: true, state: esc.state } : { ok: false, error: 'cannot escalate question' }
      },
    )
  }

  /** Submit a new user request card from the Dashboard composer. */
  async submitRequest(input: {
    text: string
    workspaceId?: string
    forceOrchestrator?: boolean
    mode?: 'fast' | 'wayfinder'
  }): Promise<UserRequestCard> {
    const text = input.text.trim()
    if (!text) throw new Error('Request text cannot be empty')
    const now = Date.now()
    const card: UserRequestCard = {
      id: newId('req'),
      text,
      ...(input.workspaceId ? { requestedWorkspaceId: input.workspaceId } : {}),
      ...(input.forceOrchestrator !== undefined ? { forceOrchestrator: input.forceOrchestrator } : {}),
      mode: input.mode === 'wayfinder' ? 'wayfinder' : 'fast',
      state: 'queued',
      createdAt: now,
      updatedAt: now,
      dispatchIds: [],
    }
    this.store.addRequest(card)
    this.telemetry.emit({
      event: 'request.created',
      requestId: card.id,
      workerId: input.workspaceId,
      data: { mode: card.mode, length: text.length },
    })

    // Run optional Decision intake triage before waking Router LLM.
    this.store.data.runtime.routerState = 'triaging'
    card.state = 'routing'
    card.updatedAt = Date.now()
    this.store.save()

    const triage = await this.decision.triageIntake(
      text,
      this.store.data.workspaces,
      this.store.data.sessions,
      card.id,
    )
    if (triage) {
      card.triage = triage
      this.telemetry.emit({
        event: 'router.triage',
        requestId: card.id,
        workerId: triage.targetWorkspaceId,
        data: {
          action: triage.action,
          confidence: triage.confidence,
          margin: triage.margin,
          backend: triage.backend,
          latencyMs: triage.latencyMs,
        },
      })
    }

    // If user explicitly pinned a workspace and we are in fast mode with no router session needed,
    // still record the transformation; feed to Router agent when available.
    try {
      this.store.data.runtime.routerState = 'routing'
      this.store.save()
      const router = await this.ensureRouterAgent()
      const targetHint = input.workspaceId
        ? `User explicitly selected workspaceId="${input.workspaceId}".`
        : (triage?.targetWorkspaceId ? `Decision triage suggested workspaceId="${triage.targetWorkspaceId}" (confidence=${triage.confidence}).` : 'No workspace pre-selected; pick from superagent_list_workspaces.')
      const orchHint = input.forceOrchestrator === false
        ? 'User toggled Orchestrator OFF for this request.'
        : 'Default: enable Orchestrator (useOrchestrator=true).'
      const prompt = [
        `New Request Card: id=${card.id}`,
        `Mode: ${card.mode}`,
        targetHint,
        orchHint,
        `User Request:\n${text}`,
        'Action: Call superagent_list_workspaces (if needed) and superagent_dispatch_task with a clear Mandate. Remember: never ask for technical details; let the Worker decide autonomously.',
      ].join('\n\n')
      await this.sendToAgent(router, prompt)
      card.routerNote = input.workspaceId
        ? `已投递给 Router → 目标 ${this.store.getWorkspace(input.workspaceId)?.name ?? input.workspaceId}`
        : (triage?.targetWorkspaceId
          ? `Decision 预分诊 → ${this.store.getWorkspace(triage.targetWorkspaceId)?.name ?? triage.targetWorkspaceId}，Router 正在转化派单`
          : 'Router 正在解析并选择目标 Workspace')
      this.store.save()
    } catch (error) {
      // Fallback: if user explicitly picked a workspace, dispatch directly so input is never wasted.
      const msg = error instanceof Error ? error.message : String(error)
      if (input.workspaceId && this.store.getWorkspace(input.workspaceId)) {
        await this.dispatchTask({
          requestId: card.id,
          workspaceId: input.workspaceId,
          title: text.slice(0, 48),
          mandate: text,
          mode: 'new',
          useOrchestrator: input.forceOrchestrator ?? this.settings.defaultWorkerOrchestrator,
        })
        card.routerNote = 'Router 不可用，已按指定 Workspace 直派'
      } else {
        card.state = 'failed'
        card.error = msg
        this.store.data.runtime.routerState = 'error'
        this.store.data.runtime.routerError = msg
        this.store.save()
      }
    }

    return card
  }

  /** Create or continue a managed Worker session and send the Mandate. */
  async dispatchTask(params: {
    requestId: string
    workspaceId: string
    title: string
    mandate: string
    mode: 'new' | 'continue'
    sessionId?: string
    useOrchestrator?: boolean
  }): Promise<Record<string, unknown>> {
    const ws = this.store.getWorkspace(params.workspaceId)
    if (!ws) return { ok: false, error: `Workspace ${params.workspaceId} not found` }

    const controller = this.ctx.get('sessionController')
    const wsRegistry = this.ctx.get('workspaceRegistry')
    if (!controller || !wsRegistry) return { ok: false, error: 'Host session/workspace services unavailable' }

    const useOrchestrator = params.useOrchestrator ?? ws.defaultOrchestrator ?? this.settings.defaultWorkerOrchestrator
    const combo = normalizeOrchestratorCombo(ws.orchestratorCombo || this.settings.defaultOrchestratorCombo)
    const now = Date.now()
    const activeSlots = this.store.activeSlotCount()
    const wsActive = this.store.data.sessions.filter(s => s.workspaceId === ws.id && s.holdsSlot && (s.state === 'running' || s.state === 'starting')).length
    const hasSlot = activeSlots < this.settings.maxConcurrentWorkers && wsActive < Math.max(1, ws.maxConcurrency)

    let sessionId: string
    if (params.mode === 'continue' && params.sessionId) {
      sessionId = params.sessionId
    } else {
      const hostWs = await wsRegistry.create(ws.cwd, ws.name)
      const created = await controller.create({
        workspaceId: hostWs.id as WorkspaceId,
        agentPreset: WORKER_PRESET,
      })
      sessionId = String(created.sessionId)
      await controller.rename({ sessionId: created.sessionId, title: params.title.slice(0, 64) })
      if (useOrchestrator) {
        try {
          await controller.selectModel({
            sessionId: created.sessionId,
            provider: DEFAULT_ORCHESTRATOR_PROVIDER,
            model: combo,
          })
        } catch {
          // Orchestrator plugin may not expose combo under this name; continue on default model.
        }
      } else if (this.settings.workerProvider && this.settings.workerModel) {
        try {
          await controller.selectModel({
            sessionId: created.sessionId,
            provider: this.settings.workerProvider,
            model: this.settings.workerModel,
          })
        } catch {
          // Host may reject the configured worker model; continue on default model.
        }
      }
    }

    const modelLabel = useOrchestrator
      ? combo
      : (this.settings.workerProvider && this.settings.workerModel
        ? `${this.settings.workerProvider}/${this.settings.workerModel}`
        : 'default')
    const dispatchId = newId('dsp')
    const dispatch = this.store.addDispatch({
      id: dispatchId,
      requestId: params.requestId,
      workspaceId: ws.id,
      sessionId,
      mode: params.mode,
      mandate: params.mandate,
      useOrchestrator,
      modelLabel,
      createdAt: now,
    })

    const existing = this.store.getSession(sessionId)
    const managed: ManagedSession = existing
      ? { ...existing, requestId: params.requestId, dispatchId, state: hasSlot ? 'starting' : 'queued', holdsSlot: hasSlot, updatedAt: now }
      : {
        id: sessionId,
        workspaceId: ws.id,
        requestId: params.requestId,
        dispatchId,
        title: params.title.slice(0, 64),
        state: hasSlot ? 'starting' : 'queued',
        orchestratorEnabled: useOrchestrator,
        modelLabel,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        pendingQuestionCount: 0,
        holdsSlot: hasSlot,
        createdAt: now,
        updatedAt: now,
      }
    this.store.upsertSession(managed)

    const req = this.store.data.requests.find(r => r.id === params.requestId)
    if (req) {
      req.routerNote = `已派发至 ${ws.name} (${managed.title})${useOrchestrator ? ' · Orchestrator' : ''}`
      req.updatedAt = now
    }
    this.store.pushInbox({
      id: newId('inbox'),
      kind: 'transform',
      title: `→ ${ws.name} · ${managed.title}`,
      body: redactText(params.mandate, 240),
      requestId: params.requestId,
      workspaceId: ws.id,
      sessionId,
      createdAt: now,
    })

    this.telemetry.emit({
      event: 'router.dispatched',
      requestId: params.requestId,
      dispatchId,
      workerId: ws.id,
      sessionId,
      data: { mode: params.mode, useOrchestrator, hasSlot },
    })
    if (hasSlot) {
      this.telemetry.emit({
        event: 'slot.acquired',
        requestId: params.requestId,
        dispatchId,
        workerId: ws.id,
        sessionId,
      })
    } else {
      this.telemetry.emit({
        event: 'worker.saturated',
        requestId: params.requestId,
        workerId: ws.id,
        sessionId,
      })
    }

    const fullPrompt = `${PARALLEL_WORKER_GUIDANCE}\n\n# Mandate\n${params.mandate}`
    const resolved = await controller.resolveAgent(sessionId as SessionId)
    if (!('error' in resolved)) {
      await this.sendToAgent(resolved.agent, fullPrompt)
      this.telemetry.emit({
        event: 'session.started',
        requestId: params.requestId,
        dispatchId,
        workerId: ws.id,
        sessionId,
      })
    }

    this.store.data.runtime.routerState = 'idle'
    this.store.save()
    return { ok: true, dispatch, sessionId, queued: !hasSlot }
  }

  async steerSession(sessionId: string, message: string): Promise<void> {
    const controller = this.ctx.get('sessionController')
    if (!controller) throw new Error('sessionController unavailable')
    const resolved = await controller.resolveAgent(sessionId as SessionId)
    if ('error' in resolved) throw new Error(`Cannot resolve session ${sessionId}`)
    await this.sendToAgent(resolved.agent, message, 'steer')
  }

  async stopSession(sessionId: string): Promise<void> {
    const controller = this.ctx.get('sessionController')
    if (controller?.cancel) {
      controller.cancel({ sessionId: sessionId as SessionId })
    }
    const managed = this.store.getSession(sessionId)
    if (managed) {
      managed.state = 'aborted'
      managed.holdsSlot = false
      managed.endedAt = Date.now()
      managed.updatedAt = Date.now()
      this.store.upsertSession(managed)
    }
  }

  async importDshWorkspaces(): Promise<WorkspaceConfig[]> {
    const wsRegistry = this.ctx.get('workspaceRegistry') as {
      list?(): Array<{ id: string; title: string; defaultEnvironmentId?: string }>
      environments?: { mainDirectory?(envId: string): string | undefined }
    } | undefined
    if (!wsRegistry?.list) return []
    const imported: WorkspaceConfig[] = []
    for (const hostWs of wsRegistry.list()) {
      const cwd = hostWs.defaultEnvironmentId
        ? wsRegistry.environments?.mainDirectory?.(hostWs.defaultEnvironmentId)
        : undefined
      if (!cwd || this.store.getWorkspaceByCwd(cwd)) continue
      const now = Date.now()
      const ws = this.store.upsertWorkspace({
        id: `ws_${hostWs.id.slice(0, 8)}`,
        name: hostWs.title || cwd.split('/').pop() || 'workspace',
        cwd,
        description: '',
        tags: [],
        defaultOrchestrator: this.settings.defaultWorkerOrchestrator,
        orchestratorCombo: this.settings.defaultOrchestratorCombo,
        maxConcurrency: 2,
        createdAt: now,
        updatedAt: now,
      })
      imported.push(ws)
    }
    return imported
  }

  listDshWorkspaces(): Array<{ id: string; title: string; cwd: string }> {
    try {
      const wsRegistry = this.ctx.get('workspaceRegistry') as {
        list?(): Array<{ id: string; title: string; defaultEnvironmentId?: string }>
        environments?: { mainDirectory?(envId: string): string | undefined }
      } | undefined
      if (!wsRegistry?.list) return []
      return wsRegistry.list().flatMap(w => {
        const cwd = w.defaultEnvironmentId ? wsRegistry.environments?.mainDirectory?.(w.defaultEnvironmentId) : undefined
        return cwd ? [{ id: w.id, title: w.title, cwd }] : []
      })
    } catch {
      return []
    }
  }

  async listOrchestratorCombos(): Promise<{ combos: OrchestratorComboOption[]; available: boolean }> {
    const llm = this.ctx.get('llm') as {
      listModels?(provider: string): Promise<readonly { id: string; name?: string }[]>
    } | undefined
    if (typeof llm?.listModels === 'function') {
      try {
        const listed = await llm.listModels(DEFAULT_ORCHESTRATOR_PROVIDER)
        if (Array.isArray(listed) && listed.length > 0) {
          return {
            available: true,
            combos: listed.map(m => ({ id: m.id, name: m.name || m.id })),
          }
        }
      } catch {
        // Fall through to default placeholder when orchestrator plugin is unavailable.
      }
    }
    return {
      available: false,
      combos: [{ id: DEFAULT_ORCHESTRATOR_COMBO, name: 'Orchestrator（默认）' }],
    }
  }

  snapshot(): DashboardSnapshot {
    const sortedQs = sortQuestions(this.store.data.questions)
    const pendingQuestionsTotal = sortedQs.filter(q => isQuestionOpen(q.state)).length
    return {
      now: Date.now(),
      runtime: { ...this.store.data.runtime },
      activeSlots: this.store.activeSlotCount(),
      maxSlots: this.settings.maxConcurrentWorkers,
      pendingQuestionsTotal,
      workspaces: this.store.workspaceSnapshots(),
      requests: [...this.store.data.requests].reverse(),
      dispatches: [...this.store.data.dispatches].reverse(),
      sessions: [...this.store.data.sessions].reverse(),
      questions: sortedQs,
      routerInbox: [...this.store.data.routerInbox].reverse(),
      settings: { ...this.settings },
      decisionHealth: this.decision.health(),
      dshWorkspaces: this.listDshWorkspaces(),
    }
  }

  async applyRouterModel(): Promise<void> {
    const rid = this.store.data.runtime.routerSessionId
    if (!rid || !this.settings.routerProvider || !this.settings.routerModel) return
    const controller = this.ctx.get('sessionController')
    if (!controller?.selectModel) return
    try {
      await controller.selectModel({
        sessionId: rid as SessionId,
        provider: this.settings.routerProvider,
        model: this.settings.routerModel,
      })
    } catch {
      // Non-fatal if host rejects the model selection.
    }
  }

  async listLlmCatalog(): Promise<LlmCatalogProvider[]> {
    const llm = this.ctx.get('llm') as {
      listProviders?(): readonly { id: string; name?: string }[]
      listModels?(provider: string): Promise<readonly { id: string; name?: string }[]>
    } | undefined
    if (typeof llm?.listProviders !== 'function') return []
    let providers: readonly { id: string; name?: string }[] = []
    try {
      providers = llm.listProviders().filter(p => p.id !== DEFAULT_ORCHESTRATOR_PROVIDER)
    } catch {
      return []
    }
    return await Promise.all(providers.map(async (p): Promise<LlmCatalogProvider> => {
      const models = typeof llm.listModels === 'function'
        ? await llm.listModels(p.id).catch(() => [])
        : []
      return {
        id: p.id,
        name: p.name || p.id,
        models: models.map(m => ({ id: m.id, name: m.name || m.id })),
      }
    }))
  }

  async snapshotAsync(): Promise<DashboardSnapshot> {
    const base = this.snapshot()
    const [{ combos, available }, llmCatalog] = await Promise.all([
      this.listOrchestratorCombos(),
      this.listLlmCatalog(),
    ])
    return {
      ...base,
      orchestratorCombos: combos,
      orchestratorAvailable: available,
      llmCatalog,
    }
  }

  private async promptRouterForQuestion(question: QueuedQuestion): Promise<void> {
    try {
      this.store.data.runtime.routerState = 'reviewing_question'
      this.store.save()
      const router = await this.ensureRouterAgent()
      const req = question.requestId
        ? this.store.data.requests.find(r => r.id === question.requestId)
        : undefined
      const prompt = [
        `Worker Question Triage: questionId=${question.id}`,
        `Original Request: ${req?.text ?? '(unknown)'}`,
        `Category hint: ${question.category} (risk=${question.triage?.riskLevel ?? 'n/a'})`,
        `Questions: ${JSON.stringify(question.items)}`,
        'Call superagent_triage_question with action="answer" ONLY if directly answerable from the original request with zero security risk; otherwise call action="escalate" with a short recommendedOption and reason.',
      ].join('\n\n')
      await this.sendToAgent(router, prompt, 'steer')
    } catch {
      this.questions.escalate(question.id, undefined, 'Router triage unavailable')
    }
  }

  private async notifyRouterWorkerFinished(session: ManagedSession): Promise<void> {
    try {
      if (!this.store.data.runtime.routerSessionId) return
      const router = await this.ensureRouterAgent()
      const msg = `[Worker Finished] workspace=${session.workspaceId} session=${session.id} title="${session.title}" state=${session.state} summary=${session.lastSummary ?? 'done'}`
      await this.sendToAgent(router, msg, 'steer')
    } catch {
      // Non-fatal notification.
    }
  }

  private async deliverContinuedAnswer(question: QueuedQuestion, payload: QuestionAnswerPayload): Promise<boolean> {
    try {
      const controller = this.ctx.get('sessionController')
      if (!controller) return false
      const resolved = await controller.resolveAgent(question.sessionId as SessionId)
      if ('error' in resolved) return false
      const uq = this.ctx.get('userQuestions') as {
        answer?(agent: Agent, callId: string, ans: QuestionAnswerPayload): boolean
      } | undefined
      if (uq?.answer?.(resolved.agent, question.callId, payload)) {
        return true
      }
      const summary = payload.answers
        .map(a => `${a.id}: ${[...a.selected, ...(a.custom ? [a.custom] : [])].join(', ')}`)
        .join('; ')
      await this.sendToAgent(resolved.agent, `[Late Answer to ${question.callId}] ${summary}`, 'steer')
      return true
    } catch {
      return false
    }
  }

  private async sendToAgent(agent: Agent, text: string, mode: 'queue' | 'steer' = 'queue'): Promise<void> {
    const msg = createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'dsh-superagent' } as never,
    })
    const a = agent as unknown as {
      followup?(m: unknown): void | Promise<void>
      steer?(m: unknown): void | Promise<void>
    }
    if (mode === 'steer' && typeof a.steer === 'function') {
      await a.steer(msg)
      return
    }
    if (typeof a.followup === 'function') {
      await a.followup(msg)
      return
    }
    const controller = this.ctx.get('sessionController')
    if (controller?.prompt) {
      await controller.prompt({
        requestId: newId('prm') as never,
        sessionId: agent.id,
        mode,
        content: [{ type: 'text', text }],
      }, AbortSignal.timeout(10_000))
      return
    }
    void ReasoningEffortId
    throw new Error('No prompt delivery path available on agent')
  }
}
