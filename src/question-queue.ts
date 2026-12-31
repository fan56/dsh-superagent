/**
 * Durable ask_user question queue and `dsh-ask-router` / waterfall bridge.
 *
 * Guarantees:
 * - Every intercepted Worker question is persisted to `state.json` BEFORE routing.
 * - Competing surfaces (Dashboard / Native / Feishu) race cleanly; first winner
 *   resolves and losers are marked `settled_elsewhere`.
 * - Security/approval/plan-review questions carry `hardHumanGate = true` and are
 *   NEVER auto-answered by the Router or Decision layer.
 * - Restart reconciliation marks persisted open questions `continued = true` and
 *   delivers late answers via `ctx.userQuestions.answer` or `agent.steer`.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { UserQuestionError, type AskUserQuestionAnswer, type AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import {
  detectHardHumanGate,
  isQuestionOpen,
  priorityForCategory,
  type SuperAgentStore,
} from './store.ts'
import type { DecisionClient } from './decision.ts'
import type { TelemetryCollector } from './telemetry.ts'
import type {
  QuestionAnswerPayload,
  QuestionCategory,
  QuestionItemSnapshot,
  QueuedQuestion,
  SuperAgentSettings,
} from './types.ts'

interface PendingWaiter {
  resolve: (answer: AskUserQuestionAnswer) => void
  reject: (error: Error) => void
  promise: Promise<AskUserQuestionAnswer>
  signal?: AbortSignal
  onAbort?: () => void
}

export interface AskSurfaceLike {
  readonly name: string
  claim(request: AskUserQuestionRequest): boolean
  ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer>
  settled?(request: AskUserQuestionRequest, by: string): void
}

export interface QuestionQueueDeps {
  store: SuperAgentStore
  getSettings: () => SuperAgentSettings
  decision: DecisionClient
  telemetry: TelemetryCollector
  /** Optional hook to ask the Router LLM to triage a non-hard-gated question. */
  onRequestRouterTriage?: (question: QueuedQuestion) => void
  /** Deliver a late answer for a `continued` question after a restart. */
  deliverContinuedAnswer?: (question: QueuedQuestion, answer: QuestionAnswerPayload) => Promise<boolean>
  /** Notify runtime when a session enters or leaves pending (slot release / reacquire). */
  onSessionPendingChange?: (sessionId: string, pending: boolean, question: QueuedQuestion) => void
  /** Called once after a question receives an answer (dashboard/router), before returning. */
  onQuestionAnswered?: (question: QueuedQuestion, answer: QuestionAnswerPayload, by: string) => void
}

function snapshotItems(request: AskUserQuestionRequest): QuestionItemSnapshot[] {
  return (request.questions ?? []).map(q => ({
    id: q.id,
    question: q.question,
    ...(q.detail ? { detail: q.detail } : {}),
    ...(q.header ? { header: q.header } : {}),
    ...(q.options ? { options: q.options.map(o => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })) } : {}),
    ...(q.multiSelect ? { multiSelect: true } : {}),
    ...(q.intent ? { intentKind: q.intent.kind } : {}),
    ...(q.intent && 'approve' in q.intent ? { approveLabel: q.intent.approve } : {}),
    ...(q.intent && 'reject' in q.intent ? { rejectLabel: q.intent.reject } : {}),
  }))
}

function toDshAnswer(payload: QuestionAnswerPayload): AskUserQuestionAnswer {
  return {
    answers: payload.answers.map(a => ({
      id: a.id,
      selected: [...a.selected],
      ...(a.custom !== undefined && a.custom !== '' ? { custom: a.custom } : {}),
    })),
  }
}

function requestCallId(request: AskUserQuestionRequest): string | undefined {
  const r = request as { wait?: { callId?: string }; callId?: string }
  const id = r.wait?.callId ?? r.callId
  return id ? String(id) : undefined
}

export class QuestionQueue {
  private readonly deps: QuestionQueueDeps
  private readonly waiters = new Map<string, PendingWaiter>()
  private readonly callIdToQuestionId = new Map<string, string>()
  private readonly questionIdToCallKey = new Map<string, string>()
  private readonly requestPromises = new WeakMap<object, Promise<AskUserQuestionAnswer>>()

  constructor(deps: QuestionQueueDeps) {
    this.deps = deps
  }

  /** Attach to `ctx.askSurfaces` (dsh-ask-router) when present, else waterfall. */
  install(ctx: Context): () => void {
    const disposers: Array<() => void> = []
    const surface: AskSurfaceLike = {
      name: 'superagent-dashboard',
      claim: (req) => this.shouldClaim(req),
      ask: (req) => this.enqueueAndWait(req),
      settled: (req, by) => this.handleSettledElsewhere(req, by),
    }

    const askSurfaces = (ctx as unknown as {
      get?(name: string): { register(s: AskSurfaceLike): () => void } | undefined
    }).get?.('askSurfaces')

    if (askSurfaces && typeof askSurfaces.register === 'function') {
      disposers.push(askSurfaces.register(surface))
    }
    // Always register the waterfall answerer as well: ahead of the host GUI
    // bridge when our surface wins, and as a standalone fallback when
    // dsh-ask-router is not mounted. enqueueAndWait deduplicates by request
    // object and callId, so racing surface + waterfall yields one question.
    const disposeWaterfall = ctx.on('user-questions/request', async (request, next) => {
      if (!this.shouldClaim(request)) return next()
      return this.enqueueAndWait(request)
    }, { global: true, prepend: true })
    if (typeof disposeWaterfall === 'function') disposers.push(disposeWaterfall)

    return () => {
      for (const d of disposers) {
        try { d() } catch { /* ignore */ }
      }
      for (const [qid, waiter] of this.waiters) {
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener('abort', waiter.onAbort)
        }
        waiter.reject(new Error('SuperAgent question queue disposed'))
        this.waiters.delete(qid)
      }
    }
  }

  /** Reconcile persisted open questions after Host restart so none are lost. */
  reconcileAfterRestart(): number {
    let reconciled = 0
    for (const q of this.deps.store.data.questions) {
      if (isQuestionOpen(q.state) && !this.waiters.has(q.id)) {
        q.state = 'pending_human'
        q.continued = true
        reconciled++
      }
    }
    if (reconciled > 0) {
      this.deps.store.recomputeRollups()
      this.deps.store.save()
    }
    return reconciled
  }

  shouldClaim(request: AskUserQuestionRequest): boolean {
    const sid = request.agent?.id ? String(request.agent.id) : undefined
    if (!sid) return false
    return this.deps.store.hasSession(sid)
  }

  async enqueueAndWait(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    const priorPromise = this.requestPromises.get(request as unknown as object)
    if (priorPromise) return priorPromise
    const sid = String(request.agent?.id ?? '')
    const explicitCallId = requestCallId(request)
    if (explicitCallId) {
      const existingQid = this.callIdToQuestionId.get(`${sid}:${explicitCallId}`)
      const existingWaiter = existingQid ? this.waiters.get(existingQid) : undefined
      const existingRecord = existingQid ? this.deps.store.data.questions.find(q => q.id === existingQid) : undefined
      if (existingWaiter && existingRecord && isQuestionOpen(existingRecord.state)) {
        return existingWaiter.promise
      }
    }
    const session = this.deps.store.getSession(sid)
    const workspaceId = session?.workspaceId ?? 'unknown'
    const items = snapshotItems(request)
    const hardHumanGate = detectHardHumanGate(items)
    const initialCategory: QuestionCategory = hardHumanGate ? 'security' : 'other'
    const now = Date.now()
    const callId = explicitCallId ?? `call:${randomUUID()}`
    const qid = `q_${now}_${randomUUID().slice(0, 6)}`

    const record: QueuedQuestion = {
      id: qid,
      sessionId: sid,
      workspaceId,
      ...(session?.requestId ? { requestId: session.requestId } : {}),
      callId,
      items,
      category: initialCategory,
      priority: priorityForCategory(initialCategory, hardHumanGate),
      state: 'queued',
      hardHumanGate,
      createdAt: now,
    }

    this.deps.store.upsertQuestion(record)
    const callKey = `${sid}:${callId}`
    this.callIdToQuestionId.set(callKey, qid)
    this.questionIdToCallKey.set(qid, callKey)

    if (session) {
      session.state = 'pending'
      session.holdsSlot = false // release slot while waiting for answer
      session.updatedAt = now
      this.deps.store.upsertSession(session)
      this.deps.telemetry.emit({
        event: 'slot.released_for_pending',
        requestId: session.requestId,
        workerId: workspaceId,
        sessionId: sid,
        questionId: qid,
      })
    }

    this.deps.telemetry.emit({
      event: 'question.raised',
      requestId: session?.requestId,
      workerId: workspaceId,
      sessionId: sid,
      questionId: qid,
      data: {
        category: record.category,
        priority: record.priority,
        hardHumanGate,
        count: items.length,
      },
    })

    this.deps.onSessionPendingChange?.(sid, true, record)

    let resolveWaiter!: (answer: AskUserQuestionAnswer) => void
    let rejectWaiter!: (error: Error) => void
    const answerPromise = new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      resolveWaiter = resolve
      rejectWaiter = reject
    })
    const waiter: PendingWaiter = { resolve: resolveWaiter, reject: rejectWaiter, promise: answerPromise }
    if (request.signal) {
      const onAbort = () => {
        this.markAborted(qid)
      }
      waiter.signal = request.signal
      waiter.onAbort = onAbort
      request.signal.addEventListener('abort', onAbort, { once: true })
    }
    this.waiters.set(qid, waiter)
    this.requestPromises.set(request as unknown as object, answerPromise)

    // Fire optional triage asynchronously so persistence & UI hand-raise never block.
    void this.runTriage(record)

    return answerPromise
  }

  private async runTriage(record: QueuedQuestion): Promise<void> {
    const settings = this.deps.getSettings()
    const current = this.deps.store.data.questions.find(q => q.id === record.id)
    if (!current || !isQuestionOpen(current.state)) return

    // Hard security/approval gate: always straight to human inbox.
    if (current.hardHumanGate) {
      current.state = 'pending_human'
      this.deps.store.upsertQuestion(current)
      this.deps.store.pushInbox({
        id: `inbox_${Date.now()}_${randomUUID().slice(0, 5)}`,
        kind: 'question_escalated',
        title: '🔴 安全/审批待拍板',
        body: current.items[0]?.question ?? 'Worker 请求人工审批',
        ...(current.requestId ? { requestId: current.requestId } : {}),
        workspaceId: current.workspaceId,
        sessionId: current.sessionId,
        questionId: current.id,
        createdAt: Date.now(),
      })
      return
    }

    const originalRequest = current.requestId
      ? this.deps.store.data.requests.find(r => r.id === current.requestId)?.text
      : undefined

    // Optional Decision-layer pre-triage (fail-open).
    const decisionTriage = await this.deps.decision.triageQuestion(current.items, originalRequest, {
      ...(current.requestId ? { requestId: current.requestId } : {}),
      workerId: current.workspaceId,
      sessionId: current.sessionId,
      questionId: current.id,
    })

    const latest = this.deps.store.data.questions.find(q => q.id === record.id)
    if (!latest || !isQuestionOpen(latest.state)) return

    if (decisionTriage) {
      latest.triage = decisionTriage
      latest.category = decisionTriage.category
      latest.priority = priorityForCategory(decisionTriage.category, latest.hardHumanGate || decisionTriage.category === 'security')
      latest.triagedAt = Date.now()
      this.deps.telemetry.emit({
        event: 'question.triaged',
        requestId: latest.requestId,
        workerId: latest.workspaceId,
        sessionId: latest.sessionId,
        questionId: latest.id,
        data: {
          category: decisionTriage.category,
          riskLevel: decisionTriage.riskLevel,
          canRouterAnswer: decisionTriage.canRouterAnswer ?? false,
          backend: decisionTriage.backend,
          confidence: decisionTriage.confidence,
        },
      })

      // High-risk security classification forces straight to human.
      if (decisionTriage.category === 'security' || decisionTriage.riskLevel >= 4) {
        latest.hardHumanGate = true
        latest.priority = 0
        latest.state = 'pending_human'
        this.deps.store.upsertQuestion(latest)
        this.deps.store.pushInbox({
          id: `inbox_${Date.now()}_${randomUUID().slice(0, 5)}`,
          kind: 'question_escalated',
          title: '🔴 高风险提问待拍板',
          body: latest.items[0]?.question ?? 'Worker 高风险提问',
          ...(latest.requestId ? { requestId: latest.requestId } : {}),
          workspaceId: latest.workspaceId,
          sessionId: latest.sessionId,
          questionId: latest.id,
          createdAt: Date.now(),
        })
        return
      }
    }

    const allowRouter = settings.questionPolicy === 'router_first'
      || (settings.questionPolicy === 'router_triage' && (
        !decisionTriage
        || decisionTriage.canRouterAnswer === true
        || decisionTriage.category === 'technical'
        || decisionTriage.category === 'already_answered'
      ))

    if (allowRouter && this.deps.onRequestRouterTriage) {
      latest.state = 'triaging'
      this.deps.store.upsertQuestion(latest)
      this.deps.onRequestRouterTriage(latest)
      // Hard fail-open timer: never leave a question stuck in triaging.
      const timeoutMs = settings.routerTriageTimeoutMs
      setTimeout(() => {
        const check = this.deps.store.data.questions.find(q => q.id === latest.id)
        if (check && check.state === 'triaging') {
          check.state = 'pending_human'
          this.deps.store.upsertQuestion(check)
        }
      }, timeoutMs).unref?.()
      return
    }

    latest.state = 'pending_human'
    this.deps.store.upsertQuestion(latest)
    this.deps.store.pushInbox({
      id: `inbox_${Date.now()}_${randomUUID().slice(0, 5)}`,
      kind: 'question_escalated',
      title: '🟡 需求/问题待澄清',
      body: `${latest.items[0]?.question ?? 'Worker 请求你澄清需求'}${latest.items[0]?.detail ? ` — ${latest.items[0].detail}` : ''}`.slice(0, 300),
      ...(latest.requestId ? { requestId: latest.requestId } : {}),
      workspaceId: latest.workspaceId,
      sessionId: latest.sessionId,
      questionId: latest.id,
      createdAt: Date.now(),
    })
  }

  /** Answer a queued question from Dashboard, Router, or an external surface. */
  async answer(
    questionId: string,
    payload: QuestionAnswerPayload,
    by: 'dashboard' | 'router' | 'native' | 'feishu' = 'dashboard',
    reason?: string,
  ): Promise<{ ok: true; question: QueuedQuestion } | { ok: false; error: string }> {
    const record = this.deps.store.data.questions.find(q => q.id === questionId)
    if (!record) return { ok: false, error: `Question ${questionId} not found` }

    // Allow human override of a Router auto-answer for auditability & telemetry.
    if (record.state === 'answered_router' && by === 'dashboard') {
      record.overridden = true
      this.deps.telemetry.emit({
        event: 'question.overridden',
        requestId: record.requestId,
        workerId: record.workspaceId,
        sessionId: record.sessionId,
        questionId: record.id,
        data: { originalCategory: record.category },
      })
    } else if (!isQuestionOpen(record.state)) {
      return { ok: false, error: `Question ${questionId} is already ${record.state}` }
    }

    // Hard safety invariant: Router may never answer hardHumanGate questions.
    if (by === 'router' && record.hardHumanGate) {
      return { ok: false, error: 'Security/approval questions require a human answer' }
    }

    const now = Date.now()
    const waitMs = Math.max(0, now - record.createdAt)
    record.answer = payload
    record.answeredBy = by
    record.answeredAt = now
    record.waitMs = waitMs
    record.state = by === 'router' ? 'answered_router' : 'answered_human'
    if (reason) {
      record.triage = {
        category: record.category,
        riskLevel: record.triage?.riskLevel ?? 2,
        ...record.triage,
        routerReason: reason,
      }
    }

    const waiter = this.waiters.get(questionId)
    if (waiter) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      this.waiters.delete(questionId)
      waiter.resolve(toDshAnswer(payload))
    } else if (record.continued && this.deps.deliverContinuedAnswer) {
      await this.deps.deliverContinuedAnswer(record, payload)
    }

    this.deps.store.upsertQuestion(record)
    this.cleanupQuestionMaps(record.id)
    this.resumeSessionState(record)

    this.deps.telemetry.emit({
      event: 'question.answered',
      requestId: record.requestId,
      workerId: record.workspaceId,
      sessionId: record.sessionId,
      questionId: record.id,
      data: { answeredBy: by, waitMs, category: record.category, continued: record.continued ?? false },
    })

    if (by === 'router') {
      this.deps.store.pushInbox({
        id: `inbox_${now}_${randomUUID().slice(0, 5)}`,
        kind: 'question_auto',
        title: '🤖 Router 已代答（可纠正）',
        body: `${record.items[0]?.question ?? ''}${reason ? ` — ${reason}` : ''}`,
        ...(record.requestId ? { requestId: record.requestId } : {}),
        workspaceId: record.workspaceId,
        sessionId: record.sessionId,
        questionId: record.id,
        createdAt: now,
      })
    }

    try {
      this.deps.onQuestionAnswered?.(record, payload, by)
    } catch {
      // QA journal write is best-effort and must never break the answer path.
    }

    return { ok: true, question: record }
  }

  /** Escalate a triaging question to human inbox with an optional recommendation. */
  escalate(questionId: string, recommendedOption?: string, reason?: string): QueuedQuestion | undefined {
    const record = this.deps.store.data.questions.find(q => q.id === questionId)
    if (!record || !isQuestionOpen(record.state)) return undefined
    record.state = 'pending_human'
    record.triage = {
      category: record.category,
      riskLevel: record.triage?.riskLevel ?? 2,
      ...record.triage,
      ...(recommendedOption ? { recommendedOption } : {}),
      ...(reason ? { routerReason: reason } : {}),
    }
    this.deps.store.upsertQuestion(record)
    this.deps.store.pushInbox({
      id: `inbox_${Date.now()}_${randomUUID().slice(0, 5)}`,
      kind: 'question_escalated',
      title: record.category === 'security' ? '🔴 安全待拍板' : '🟡 需求待澄清',
      body: `${record.items[0]?.question ?? ''}${recommendedOption ? `（推荐：${recommendedOption}）` : ''}`,
      ...(record.requestId ? { requestId: record.requestId } : {}),
      workspaceId: record.workspaceId,
      sessionId: record.sessionId,
      questionId: record.id,
      createdAt: Date.now(),
    })
    return record
  }

  /** Called by `dsh-ask-router` when another surface (Feishu/Native) won the race. */
  handleSettledElsewhere(request: AskUserQuestionRequest, winnerName: string): void {
    const sid = String(request.agent?.id ?? '')
    const callId = requestCallId(request) ?? ''
    const qid = this.callIdToQuestionId.get(`${sid}:${callId}`)
    if (!qid) return
    const waiter = this.waiters.get(qid)
    if (waiter) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      this.waiters.delete(qid)
      waiter.reject(new UserQuestionError(`ask_user_question was answered on ${winnerName}`, 'ASK_ABORTED'))
    }
    this.cleanupQuestionMaps(qid)
    const record = this.deps.store.data.questions.find(q => q.id === qid)
    if (!record || !isQuestionOpen(record.state)) return
    const now = Date.now()
    record.state = 'settled_elsewhere'
    record.answeredBy = winnerName.includes('feishu') ? 'feishu' : (winnerName.includes('native') ? 'native' : 'other_surface')
    record.answeredAt = now
    record.waitMs = Math.max(0, now - record.createdAt)
    this.deps.store.upsertQuestion(record)
    this.resumeSessionState(record)
    this.deps.telemetry.emit({
      event: 'question.answered',
      requestId: record.requestId,
      workerId: record.workspaceId,
      sessionId: record.sessionId,
      questionId: record.id,
      data: { answeredBy: record.answeredBy, waitMs: record.waitMs, winnerName },
    })
  }

  private markAborted(questionId: string): void {
    const waiter = this.waiters.get(questionId)
    if (waiter) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      this.waiters.delete(questionId)
      waiter.reject(new UserQuestionError('ask_user_question was aborted: question aborted', 'ASK_ABORTED'))
    }
    this.cleanupQuestionMaps(questionId)
    const record = this.deps.store.data.questions.find(q => q.id === questionId)
    if (!record || !isQuestionOpen(record.state)) return
    record.state = 'aborted'
    record.answeredAt = Date.now()
    this.deps.store.upsertQuestion(record)
    this.resumeSessionState(record)
  }

  /** Reject and settle every open question matching a session/request filter. */
  abortOpenFor(filter: { sessionId?: string; requestId?: string }): void {
    const matches = this.deps.store.data.questions.filter(q =>
      isQuestionOpen(q.state)
      && ((filter.sessionId && q.sessionId === filter.sessionId) || (filter.requestId && q.requestId === filter.requestId)),
    )
    for (const q of matches) {
      this.markAborted(q.id)
    }
  }

  private cleanupQuestionMaps(questionId: string): void {
    const key = this.questionIdToCallKey.get(questionId)
    if (!key) return
    if (this.callIdToQuestionId.get(key) === questionId) this.callIdToQuestionId.delete(key)
    this.questionIdToCallKey.delete(questionId)
  }

  private resumeSessionState(record: QueuedQuestion): void {
    const session = this.deps.store.getSession(record.sessionId)
    if (!session) return
    const remainingOpen = this.deps.store.data.questions.filter(q => q.sessionId === record.sessionId && isQuestionOpen(q.state)).length
    if (remainingOpen === 0 && session.state === 'pending') {
      session.state = 'running'
      session.holdsSlot = true
      session.updatedAt = Date.now()
      this.deps.store.upsertSession(session)
      this.deps.onSessionPendingChange?.(record.sessionId, false, record)
    }
  }
}
