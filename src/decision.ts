/**
 * Optional dual-backend Decision Layer (System One / fast small LLM).
 *
 * Strictly fail-open: when disabled, missing credentials, timing out, hitting
 * HTTP errors, or returning malformed JSON, every call returns `{ kind: 'off' }`
 * or `{ kind: 'failed' }` and never throws into routing or question flows.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  classify as jevClassify,
  type JevAnswers,
  type JevQuestions,
} from '@aiwayds/dsh-jev-core'
import { redactText, type TelemetryCollector } from './telemetry.ts'
import type {
  DecisionBackend,
  DecisionSite,
  DecisionSystemOneProvider,
  IntakeTriageHint,
  ManagedSession,
  QuestionCategory,
  QuestionItemSnapshot,
  QuestionTriageInfo,
  SuperAgentSettings,
  WorkspaceConfig,
} from './types.ts'

const execFileAsync = promisify(execFile)

export const SYSTEMONE_BACKENDS: Readonly<Record<DecisionSystemOneProvider, {
  endpoint: string
  defaultModel: string
  keyEnv: string
  keychainService: string
  credentialRef: string
}>> = {
  native: {
    endpoint: 'https://api.typesafe.ai/v1/systemone',
    defaultModel: 'jev-1.13.0',
    keyEnv: 'TYPESAFE_API_KEY',
    keychainService: 'typesafe.ai',
    credentialRef: '',
  },
  go: {
    endpoint: 'https://opencode.ai/inference/go/systemone/v1/systemone',
    defaultModel: 'jev-1.14',
    keyEnv: 'OPENCODE_GO_API_KEY',
    keychainService: 'opencode-go',
    credentialRef: 'OPENCODE_GO_API_KEY',
  },
}

export type DecisionResult =
  | { kind: 'off' }
  | { kind: 'failed'; code: string; message: string; latencyMs: number }
  | {
    kind: 'ok'
    backend: DecisionBackend
    model: string
    answers: JevAnswers
    confidence?: number
    margin?: number
    latencyMs: number
  }

export interface SmallLlmInvoker {
  (params: { provider: string; model: string; prompt: string; reasoningEffort?: string; signal: AbortSignal }): Promise<string>
}

export interface DecisionClientDeps {
  getSettings: () => SuperAgentSettings
  telemetry?: TelemetryCollector
  resolveCredential?: (ref: string) => Promise<string | undefined>
  fetchImpl?: typeof fetch
  smallLlm?: SmallLlmInvoker
}

async function readKeychain(service: string): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined
  const account = process.env.USER ?? ''
  if (!account) return undefined
  try {
    const { stdout } = await execFileAsync('security', ['find-generic-password', '-s', service, '-a', account, '-w'], {
      timeout: 1500,
    })
    const key = stdout.trim()
    return key || undefined
  } catch {
    return undefined
  }
}

export function extractConfidenceAndMargin(answer: unknown): { confidence?: number; margin?: number } {
  if (!answer || typeof answer !== 'object') return {}
  const rec = answer as Record<string, unknown>
  if (rec.type === 'choice' && rec.probabilities && typeof rec.probabilities === 'object') {
    const probs = Object.values(rec.probabilities as Record<string, unknown>)
      .filter((n): n is number => typeof n === 'number')
      .sort((a, b) => b - a)
    if (probs.length > 0) {
      const top = probs[0] ?? 0
      const second = probs[1] ?? 0
      return { confidence: top, margin: Number((top - second).toFixed(4)) }
    }
  }
  if (rec.type === 'noul' && typeof rec.value === 'number') {
    const conf = Math.max(rec.value, 1 - rec.value)
    return { confidence: Number(conf.toFixed(4)), margin: Number(Math.abs(rec.value - 0.5).toFixed(4)) }
  }
  return {}
}

function siteEnabled(settings: SuperAgentSettings, site: DecisionSite): boolean {
  if (!settings.decisionEnabled) return false
  switch (site) {
    case 'intake_triage': return settings.decisionSiteIntakeTriage
    case 'question_triage': return settings.decisionSiteQuestionTriage
    case 'session_matcher': return settings.decisionSiteSessionMatcher
    case 'delivery_gate': return settings.decisionSiteDeliveryGate
  }
}

export class DecisionClient {
  private readonly deps: DecisionClientDeps
  calls = 0
  failures = 0
  private latencySum = 0

  constructor(deps: DecisionClientDeps) {
    this.deps = deps
  }

  health(): { enabled: boolean; backend: DecisionBackend; model: string; calls: number; failures: number; avgLatencyMs: number } {
    const s = this.deps.getSettings()
    const model = s.decisionModel.trim() || (
      s.decisionBackend === 'systemone'
        ? SYSTEMONE_BACKENDS[s.decisionSystemOneProvider].defaultModel
        : 'unset'
    )
    return {
      enabled: s.decisionEnabled,
      backend: s.decisionBackend,
      model,
      calls: this.calls,
      failures: this.failures,
      avgLatencyMs: this.calls > 0 ? Math.round(this.latencySum / this.calls) : 0,
    }
  }

  private async resolveSystemOneKey(provider: DecisionSystemOneProvider): Promise<string | undefined> {
    const spec = SYSTEMONE_BACKENDS[provider]
    const fromEnv = process.env[spec.keyEnv]?.trim()
    if (fromEnv) return fromEnv
    if (spec.credentialRef && this.deps.resolveCredential) {
      try {
        const fromCred = (await this.deps.resolveCredential(spec.credentialRef))?.trim()
        if (fromCred) return fromCred
      } catch { /* fall through */ }
    }
    return readKeychain(spec.keychainService)
  }

  async classify(params: {
    site: DecisionSite
    state: string
    questions: JevQuestions
    correlation?: { requestId?: string; workerId?: string; sessionId?: string; questionId?: string }
  }): Promise<DecisionResult> {
    const settings = this.deps.getSettings()
    if (!siteEnabled(settings, params.site)) return { kind: 'off' }

    const started = Date.now()
    const safeState = redactText(params.state, 10_000)
    const timeoutMs = settings.decisionTimeoutMs
    const record = (outcome: 'ok' | 'failed', extra: Record<string, unknown>) => {
      const latencyMs = Date.now() - started
      this.calls++
      this.latencySum += latencyMs
      if (outcome === 'failed') this.failures++
      this.deps.telemetry?.emit({
        event: 'decision.called',
        ...params.correlation,
        data: {
          site: params.site,
          backend: settings.decisionBackend,
          outcome,
          latencyMs,
          ...extra,
        },
      })
      return latencyMs
    }

    try {
      if (settings.decisionBackend === 'systemone') {
        const provider = settings.decisionSystemOneProvider
        const spec = SYSTEMONE_BACKENDS[provider]
        const apiKey = await this.resolveSystemOneKey(provider)
        if (!apiKey) {
          const latencyMs = record('failed', { code: 'no-key' })
          return { kind: 'failed', code: 'no-key', message: `missing API key for ${provider}`, latencyMs }
        }
        const model = settings.decisionModel.trim() || spec.defaultModel
        const res = await jevClassify({
          apiKey,
          endpoint: spec.endpoint,
          model,
          timeoutMs,
          questions: params.questions,
          state: safeState,
          ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
        })
        const firstKey = Object.keys(params.questions)[0]
        const { confidence, margin } = firstKey ? extractConfidenceAndMargin(res.answers[firstKey]) : {}
        const latencyMs = record('ok', { model, confidence, margin })
        return {
          kind: 'ok',
          backend: 'systemone',
          model,
          answers: res.answers,
          ...(confidence !== undefined ? { confidence } : {}),
          ...(margin !== undefined ? { margin } : {}),
          latencyMs,
        }
      }

      // small-llm backend
      const rawModel = settings.decisionModel.trim()
      const slash = rawModel.indexOf('/')
      if (slash <= 0 || !this.deps.smallLlm) {
        const latencyMs = record('failed', { code: 'not-configured' })
        return { kind: 'failed', code: 'not-configured', message: 'small-llm requires provider/model and host llm', latencyMs }
      }
      const provider = rawModel.slice(0, slash)
      const model = rawModel.slice(slash + 1)
      const prompt = [
        'Return ONLY strict JSON with key "answers" matching each requested question.',
        'For type "choice": { "type": "choice", "selected": "<key>", "probabilities": { "<key>": number } }.',
        'For type "noul": { "type": "noul", "value": <0..1> }.',
        'For type "score": { "type": "score", "value": <0..levels-1> }.',
        `Questions: ${JSON.stringify(params.questions)}`,
        `State:\n${safeState}`,
      ].join('\n\n')
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      let text: string
      try {
        text = await this.deps.smallLlm({
          provider,
          model,
          prompt,
          ...(settings.decisionEffort ? { reasoningEffort: settings.decisionEffort } : {}),
          signal: controller.signal,
        })
      } finally {
        clearTimeout(timer)
      }
      const jsonMatch = /\{[\s\S]*\}/.exec(text)
      if (!jsonMatch) throw new Error('small-llm returned non-JSON output')
      const parsed = JSON.parse(jsonMatch[0]) as { answers?: JevAnswers }
      if (!parsed.answers || typeof parsed.answers !== 'object') {
        throw new Error('small-llm response missing answers object')
      }
      const firstKey = Object.keys(params.questions)[0]
      const { confidence, margin } = firstKey ? extractConfidenceAndMargin(parsed.answers[firstKey]) : {}
      const latencyMs = record('ok', { model: rawModel, confidence, margin })
      return {
        kind: 'ok',
        backend: 'small-llm',
        model: rawModel,
        answers: parsed.answers,
        ...(confidence !== undefined ? { confidence } : {}),
        ...(margin !== undefined ? { margin } : {}),
        latencyMs,
      }
    } catch (error) {
      const code = (error instanceof Error && error.name === 'AbortError') ? 'timeout' : 'error'
      const message = error instanceof Error ? error.message : String(error)
      const latencyMs = record('failed', { code, message: redactText(message, 120) })
      return { kind: 'failed', code, message, latencyMs }
    }
  }

  async triageIntake(
    text: string,
    workspaces: readonly WorkspaceConfig[],
    activeSessions: readonly ManagedSession[],
    requestId?: string,
  ): Promise<IntakeTriageHint | undefined> {
    if (workspaces.length === 0) return undefined
    const targetCriteria: Record<string, string> = {
      ambiguous: 'unclear which workspace this request belongs to',
      multi: 'clearly spans multiple workspaces',
    }
    for (const ws of workspaces) {
      targetCriteria[ws.id] = `${ws.name} (${ws.cwd}): ${ws.description || ws.tags.join(', ') || 'development workspace'}`
    }
    const res = await this.classify({
      site: 'intake_triage',
      state: JSON.stringify({
        request: text,
        activeSessions: activeSessions.slice(0, 12).map(s => ({
          id: s.id,
          workspaceId: s.workspaceId,
          title: s.title,
          state: s.state,
          lastSummary: s.lastSummary ? redactText(s.lastSummary, 80) : undefined,
        })),
      }),
      questions: {
        target_workspace: { type: 'choice', criteria: targetCriteria },
        action: {
          type: 'choice',
          criteria: {
            new: 'start a fresh worker session for a genuinely unrelated task',
            continue: 'follow up, update, nudge ("为什么不继续", "继续", "顺便改下"), or check progress on an active/recent session',
            clarify: 'too vague to pick a workspace or goal safely',
            wayfinder: 'large open-ended multi-repo design requiring decomposition first',
          },
        },
        use_orchestrator: {
          type: 'noul',
          criteria: {
            true: 'implementation, debugging, refactor, or multi-step engineering task',
            false: 'trivial one-line factual lookup or status check',
          },
        },
      },
      ...(requestId ? { correlation: { requestId } } : {}),
    })
    if (res.kind !== 'ok') return undefined

    const settings = this.deps.getSettings()
    const targetAns = res.answers.target_workspace as { selected?: string } | undefined
    const actionAns = res.answers.action as { selected?: string } | undefined
    const orchAns = res.answers.use_orchestrator as { value?: number } | undefined
    const confident = (res.confidence ?? 0) >= settings.decisionConfidenceThreshold
      && (res.margin ?? 1) >= settings.decisionMarginThreshold

    const selectedWs = targetAns?.selected
    return {
      ...(confident && selectedWs && selectedWs !== 'ambiguous' && selectedWs !== 'multi' ? { targetWorkspaceId: selectedWs } : {}),
      ...(actionAns?.selected && ['new', 'continue', 'clarify', 'wayfinder'].includes(actionAns.selected)
        ? { action: actionAns.selected as IntakeTriageHint['action'] }
        : {}),
      ...(typeof orchAns?.value === 'number' ? { useOrchestrator: orchAns.value >= 0.35 } : {}),
      ...(res.confidence !== undefined ? { confidence: res.confidence } : {}),
      ...(res.margin !== undefined ? { margin: res.margin } : {}),
      backend: res.backend,
      model: res.model,
      latencyMs: res.latencyMs,
    }
  }

  async triageQuestion(
    items: readonly QuestionItemSnapshot[],
    originalRequest: string | undefined,
    correlation?: { requestId?: string; workerId?: string; sessionId?: string; questionId?: string },
  ): Promise<QuestionTriageInfo | undefined> {
    const res = await this.classify({
      site: 'question_triage',
      state: JSON.stringify({
        originalRequest: originalRequest ?? '',
        questions: items.map(i => ({
          id: i.id,
          question: i.question,
          detail: i.detail,
          options: i.options?.map(o => o.label),
          intentKind: i.intentKind,
        })),
      }),
      questions: {
        category: {
          type: 'choice',
          criteria: {
            security: 'security, destructive, irreversible, production, credentials, permissions, or plan approval',
            requirement: 'genuine product/requirement ambiguity not stated in the original request',
            technical: 'routine engineering/implementation choice the planner can decide autonomously',
            already_answered: 'already directly answered in the original request text',
          },
        },
        risk_level: {
          type: 'score',
          criteria: ['Low — routine reversible edit', 'Moderate — behavior change', 'High — cross-module/data impact', 'Critical — security/prod/irreversible'],
        },
        can_router_answer: {
          type: 'noul',
          criteria: {
            true: 'safe and clearly answerable from original request without disturbing the human',
            false: 'needs explicit human decision or approval',
          },
        },
        notify_im: {
          type: 'noul',
          criteria: {
            true: 'urgent human blocker worth IM notification',
            false: 'can wait quietly in the dashboard inbox',
          },
        },
      },
      ...(correlation ? { correlation } : {}),
    })
    if (res.kind !== 'ok') return undefined

    const catAns = res.answers.category as { selected?: string } | undefined
    const riskAns = res.answers.risk_level as { value?: number } | undefined
    const canAns = res.answers.can_router_answer as { value?: number } | undefined
    const imAns = res.answers.notify_im as { value?: number } | undefined
    const category: QuestionCategory = (
      catAns?.selected === 'security'
      || catAns?.selected === 'requirement'
      || catAns?.selected === 'technical'
      || catAns?.selected === 'already_answered'
    ) ? catAns.selected : 'other'

    return {
      category,
      riskLevel: typeof riskAns?.value === 'number' ? Math.max(1, Math.min(4, Math.round(riskAns.value + 1))) : 2,
      ...(typeof canAns?.value === 'number' ? { canRouterAnswer: canAns.value >= 0.78 } : {}),
      ...(typeof imAns?.value === 'number' ? { notifyIm: imAns.value >= 0.75 } : {}),
      ...(res.confidence !== undefined ? { confidence: res.confidence } : {}),
      ...(res.margin !== undefined ? { margin: res.margin } : {}),
      backend: res.backend,
      model: res.model,
      latencyMs: res.latencyMs,
    }
  }

  async matchSession(
    text: string,
    candidates: readonly ManagedSession[],
    requestId?: string,
  ): Promise<{
    matchedSessionId?: string
    confidence?: number
    margin?: number
    backend: DecisionBackend
    model: string
    latencyMs: number
  } | undefined> {
    if (candidates.length === 0) return undefined
    const criteria: Record<string, string> = {
      new: 'genuinely new unrelated task requiring a new session',
      ambiguous: 'multiple candidates could match; ask user to clarify',
    }
    const keyToId = new Map<string, string>()
    for (const c of candidates) {
      const k = c.ticketKey.toUpperCase()
      keyToId.set(k, c.id)
      criteria[k] = `${k} "${c.goal || c.title}" (state=${c.state}, entities=${(c.entities ?? []).join(',')})`
    }
    const res = await this.classify({
      site: 'session_matcher',
      state: JSON.stringify({
        request: text,
        candidates: candidates.map(c => ({
          ticketKey: c.ticketKey,
          title: c.title,
          goal: c.goal,
          state: c.state,
          entities: c.entities,
          touchedFiles: c.touchedFiles,
          activeTask: c.timeline?.activeTask,
        })),
      }),
      questions: {
        target_session: { type: 'choice', criteria },
      },
      ...(requestId ? { correlation: { requestId } } : {}),
    })
    if (res.kind !== 'ok') return undefined
    const settings = this.deps.getSettings()
    const ans = res.answers.target_session as { selected?: string } | undefined
    const selected = ans?.selected?.toUpperCase()
    const confident = (res.confidence ?? 0) >= settings.decisionConfidenceThreshold
      && (res.margin ?? 1) >= settings.decisionMarginThreshold
    const matchedSessionId = confident && selected ? keyToId.get(selected) : undefined
    return {
      ...(matchedSessionId ? { matchedSessionId } : {}),
      ...(res.confidence !== undefined ? { confidence: res.confidence } : {}),
      ...(res.margin !== undefined ? { margin: res.margin } : {}),
      backend: res.backend,
      model: res.model,
      latencyMs: res.latencyMs,
    }
  }
}
