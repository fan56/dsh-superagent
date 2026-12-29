/**
 * Authenticated Host `/api/superagent/*` routes registered via
 * `ctx.connection.fetch.register`, mirroring the proven `dsh-topics-memory`
 * `client-request` / `server-response` RPC envelope.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { DEFAULT_WORKSPACE_CONCURRENCY, normalizeOrchestratorCombo } from './config.ts'
import type { SuperAgentRuntime } from './runtime.ts'
import type { QuestionAnswerPayload, SuperAgentSettings, WorkspaceConfig } from './types.ts'

export const API_PREFIX = '/api/superagent'

export const API_ENDPOINTS = [
  'snapshot',
  'submit',
  'request/disambiguate',
  'question/answer',
  'session/steer',
  'session/stop',
  'worktree/inspect',
  'worktree/cleanup',
  'workspace/upsert',
  'workspace/remove',
  'workspace/import',
  'config/update',
  'metrics',
  'metrics/export',
] as const

export type SuperAgentEndpoint = (typeof API_ENDPOINTS)[number]

interface ClientEnvelope {
  type: 'client-request'
  rpcId: string
  method: string
  payload: unknown
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export async function dispatchRpc(
  runtime: SuperAgentRuntime,
  endpoint: SuperAgentEndpoint,
  payload: unknown,
): Promise<unknown> {
  const body = isRecord(payload) ? payload : {}
  switch (endpoint) {
    case 'snapshot':
      return await runtime.snapshotAsync()

    case 'submit': {
      const text = typeof body.text === 'string' ? body.text : ''
      const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId ? body.workspaceId : undefined
      const targetSessionId = typeof body.targetSessionId === 'string' && body.targetSessionId ? body.targetSessionId : undefined
      const forceOrchestrator = typeof body.forceOrchestrator === 'boolean' ? body.forceOrchestrator : undefined
      const mode = body.mode === 'wayfinder' ? 'wayfinder' : 'fast'
      const card = await runtime.submitRequest({ text, workspaceId, targetSessionId, forceOrchestrator, mode })
      return { card, snapshot: await runtime.snapshotAsync() }
    }

    case 'request/disambiguate': {
      const requestId = typeof body.requestId === 'string' ? body.requestId : ''
      const choice = body.choice === 'new' ? 'new' : 'attach'
      const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : undefined
      const res = await runtime.disambiguateRequest({ requestId, choice, sessionId })
      if (!res.ok) throw new Error(String(res.error ?? 'disambiguate failed'))
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'question/answer': {
      const questionId = typeof body.questionId === 'string' ? body.questionId : ''
      const rawAnswers = Array.isArray(body.answers) ? body.answers : []
      const answer: QuestionAnswerPayload = {
        answers: rawAnswers.flatMap(a => {
          if (!isRecord(a) || typeof a.id !== 'string') return []
          const selected = Array.isArray(a.selected) ? a.selected.filter((s): s is string => typeof s === 'string') : []
          const custom = typeof a.custom === 'string' ? a.custom : undefined
          return [{ id: a.id, selected, ...(custom ? { custom } : {}) }]
        }),
      }
      const res = await runtime.questions.answer(questionId, answer, 'dashboard')
      if (!res.ok) throw new Error(res.error)
      return { question: res.question, snapshot: await runtime.snapshotAsync() }
    }

    case 'session/steer': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      const message = typeof body.message === 'string' ? body.message.trim() : ''
      if (!sessionId || !message) throw new Error('sessionId and message are required')
      await runtime.steerSession(sessionId, message)
      return { ok: true, snapshot: await runtime.snapshotAsync() }
    }

    case 'session/stop': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (!sessionId) throw new Error('sessionId is required')
      await runtime.stopSession(sessionId)
      return { ok: true, snapshot: await runtime.snapshotAsync() }
    }

    case 'worktree/inspect': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (!sessionId) throw new Error('sessionId is required')
      const worktree = await runtime.inspectSessionWorktree(sessionId)
      return { worktree, snapshot: await runtime.snapshotAsync() }
    }

    case 'worktree/cleanup': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      const force = body.force === true
      if (!sessionId) throw new Error('sessionId is required')
      const worktree = await runtime.cleanupSessionWorktree(sessionId, force)
      return { worktree, snapshot: await runtime.snapshotAsync() }
    }

    case 'workspace/upsert': {
      const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : ''
      if (!cwd) throw new Error('cwd is required')
      const now = Date.now()
      const existingId = typeof body.id === 'string' && body.id ? body.id : undefined
      const existing = existingId ? runtime.store.getWorkspace(existingId) : runtime.store.getWorkspaceByCwd(cwd)
      const rawCombo = typeof body.orchestratorCombo === 'string' ? body.orchestratorCombo.trim() : undefined
      const orchestratorCombo = rawCombo === undefined
        ? (existing?.orchestratorCombo ? normalizeOrchestratorCombo(existing.orchestratorCombo) : '')
        : (rawCombo === '' ? '' : normalizeOrchestratorCombo(rawCombo))
      const ws: WorkspaceConfig = {
        id: existing?.id ?? existingId ?? `ws_${randomUUID().slice(0, 8)}`,
        name: (typeof body.name === 'string' && body.name.trim()) ? body.name.trim() : (cwd.split('/').filter(Boolean).pop() ?? 'workspace'),
        cwd,
        description: typeof body.description === 'string' ? body.description.trim() : (existing?.description ?? ''),
        tags: Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === 'string') : (existing?.tags ?? []),
        defaultOrchestrator: typeof body.defaultOrchestrator === 'boolean' ? body.defaultOrchestrator : (existing?.defaultOrchestrator ?? runtime.getSettings().defaultWorkerOrchestrator),
        orchestratorCombo,
        maxConcurrency: typeof body.maxConcurrency === 'number' && Number.isFinite(body.maxConcurrency) && body.maxConcurrency >= 1
          ? Math.min(64, Math.floor(body.maxConcurrency))
          : (existing?.maxConcurrency ?? DEFAULT_WORKSPACE_CONCURRENCY),
        worktreeIsolation: typeof body.worktreeIsolation === 'boolean'
          ? body.worktreeIsolation
          : (existing?.worktreeIsolation ?? runtime.getSettings().defaultWorktreeIsolation),
        paused: typeof body.paused === 'boolean' ? body.paused : (existing?.paused ?? false),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      runtime.store.upsertWorkspace(ws)
      await runtime.drainQueuedSessions()
      return { workspace: ws, snapshot: await runtime.snapshotAsync() }
    }

    case 'workspace/remove': {
      const id = typeof body.id === 'string' ? body.id : ''
      runtime.store.removeWorkspace(id)
      return { ok: true, snapshot: await runtime.snapshotAsync() }
    }

    case 'workspace/import': {
      const imported = await runtime.importDshWorkspaces()
      return { imported, snapshot: await runtime.snapshotAsync() }
    }

    case 'config/update': {
      if (typeof body.paused === 'boolean') {
        runtime.store.data.runtime.paused = body.paused
        runtime.store.data.runtime.routerState = body.paused ? 'paused' : 'idle'
        runtime.store.save()
      }
      const patch: Partial<SuperAgentSettings> = {}
      const keys: Array<keyof SuperAgentSettings> = [
        'maxConcurrentWorkers',
        'defaultWorkerOrchestrator',
        'defaultOrchestratorCombo',
        'defaultWorktreeIsolation',
        'routerProvider',
        'routerModel',
        'routerEffort',
        'routerRotateTurns',
        'routerRotateTokens',
        'workerProvider',
        'workerModel',
        'workerEffort',
        'questionPolicy',
        'routerTriageTimeoutMs',
        'decisionEnabled',
        'decisionBackend',
        'decisionSystemOneProvider',
        'decisionModel',
        'decisionEffort',
        'decisionTimeoutMs',
        'decisionSiteIntakeTriage',
        'decisionSiteQuestionTriage',
        'decisionSiteSessionMatcher',
        'decisionSiteDeliveryGate',
        'decisionConfidenceThreshold',
        'decisionMarginThreshold',
        'telemetryEnabled',
      ]
      for (const k of keys) {
        if (k in body && body[k] !== undefined) {
          ;(patch as Record<string, unknown>)[k] = body[k]
        }
      }
      const settings = runtime.updateSettings(patch)
      if (patch.routerProvider !== undefined || patch.routerModel !== undefined || patch.routerEffort !== undefined) {
        await runtime.applyRouterModel()
      }
      if (patch.maxConcurrentWorkers !== undefined || body.paused === false) {
        await runtime.drainQueuedSessions()
      }
      return { settings, snapshot: await runtime.snapshotAsync() }
    }

    case 'metrics': {
      const windowDays = typeof body.windowDays === 'number' ? Math.max(1, Math.min(90, body.windowDays)) : 7
      return runtime.telemetry.computeMetrics(windowDays, runtime.store.data.workspaces)
    }

    case 'metrics/export': {
      const windowDays = typeof body.windowDays === 'number' ? Math.max(1, Math.min(90, body.windowDays)) : 7
      const format = body.format === 'csv' ? 'csv' : 'jsonl'
      return {
        format,
        filename: `superagent-telemetry-${windowDays}d.${format}`,
        content: runtime.telemetry.exportEvents(windowDays, format),
      }
    }
  }
}

export function registerPanelRpc(ctx: Context, runtime: SuperAgentRuntime): void {
  const conn = ctx.get('connection') as {
    fetch?: {
      register(route: {
        path: string
        methods: readonly string[]
        requestBody: 'buffered'
        fetch(request: Request): Promise<Response>
      }): void
    }
  } | undefined
  if (!conn?.fetch?.register) return

  for (const endpoint of API_ENDPOINTS) {
    conn.fetch.register({
      path: `${API_PREFIX}/${endpoint}`,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        let envelope: ClientEnvelope
        try {
          const parsed = (await request.json()) as Partial<ClientEnvelope>
          if (parsed.type !== 'client-request' || typeof parsed.rpcId !== 'string') {
            return jsonResponse({
              type: 'server-response',
              rpcId: typeof parsed.rpcId === 'string' ? parsed.rpcId : 'unknown',
              result: { ok: false, error: { code: 'BAD_ENVELOPE', message: 'Invalid client-request envelope' } },
            }, 400)
          }
          envelope = {
            type: 'client-request',
            rpcId: parsed.rpcId,
            method: typeof parsed.method === 'string' ? parsed.method : endpoint,
            payload: parsed.payload,
          }
        } catch (err) {
          return jsonResponse({
            type: 'server-response',
            rpcId: 'unknown',
            result: { ok: false, error: { code: 'INVALID_JSON', message: err instanceof Error ? err.message : String(err) } },
          }, 400)
        }

        try {
          const value = await dispatchRpc(runtime, endpoint, envelope.payload)
          return jsonResponse({
            type: 'server-response',
            rpcId: envelope.rpcId,
            result: { ok: true, value },
          })
        } catch (err) {
          return jsonResponse({
            type: 'server-response',
            rpcId: envelope.rpcId,
            result: { ok: false, error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) } },
          })
        }
      },
    })
  }
}
