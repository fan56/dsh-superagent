/**
 * Optional dual-backend Decision Layer (System One / fast small LLM).
 *
 * Four selectable providers: `opencode-go`, `typesafe`, `openrouter`, `custom`.
 * The first three speak the System One / OpenRouter decisions protocol via
 * `@aiwayds/dsh-jev-core`; `custom` speaks an OpenAI-compatible
 * `/chat/completions` endpoint by default.
 *
 * Strictly fail-open: when disabled, missing credentials, timing out, hitting
 * HTTP errors, or returning malformed JSON, every call returns `{ kind: 'off' }`
 * or `{ kind: 'failed' }` and never throws into routing or question flows.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  classify as jevClassify,
  normalizeAnswers,
  type JevAnswers,
  type JevQuestions,
} from '@aiwayds/dsh-jev-core'
import {
  DECISION_PROVIDER_PRESETS,
  isDecisionProviderId,
  readDecisionKeys,
} from './config.ts'
import { maskToken } from './gitlab.ts'
import { redactText, type TelemetryCollector } from './telemetry.ts'
import type {
  DecisionBackend,
  DecisionKeySource,
  DecisionProtocol,
  DecisionProviderId,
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
    endpoint: DECISION_PROVIDER_PRESETS.typesafe.endpoint,
    defaultModel: DECISION_PROVIDER_PRESETS.typesafe.defaultModel,
    keyEnv: 'TYPESAFE_API_KEY',
    keychainService: 'typesafe.ai',
    credentialRef: '',
  },
  go: {
    endpoint: DECISION_PROVIDER_PRESETS['opencode-go'].endpoint,
    defaultModel: DECISION_PROVIDER_PRESETS['opencode-go'].defaultModel,
    keyEnv: 'OPENCODE_GO_API_KEY',
    keychainService: 'opencode-go',
    credentialRef: 'OPENCODE_GO_API_KEY',
  },
}

export const GEMINI_DECISION_MODEL = 'gemini-decision-1'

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
  env?: Record<string, string | undefined>
  keychainImpl?: (service: string) => Promise<string | undefined>
}

export interface ResolvedDecisionCallConfig {
  provider: DecisionProviderId
  protocol: DecisionProtocol
  baseUrl: string
  url: string
  model: string
  keyEnv: string
  credentialRef: string
  keychainService: string
  requiresKey: boolean
}

export interface DecisionTestResult {
  ok: boolean
  provider: DecisionProviderId
  model: string
  latencyMs: number
  error?: string
}

export interface DecisionKeyDescription {
  configured: boolean
  mask: string
  source: DecisionKeySource
}

type DecisionCallSettings = Pick<
  SuperAgentSettings,
  'decisionProvider' | 'decisionBaseUrl' | 'decisionModel' | 'decisionProtocol'
>

type TransportSuccess = {
  ok: true
  answers: JevAnswers
  model: string
  backend: DecisionBackend
  provider: DecisionProviderId
}

type TransportFailure = {
  ok: false
  code: string
  message: string
  provider: DecisionProviderId
  model: string
  backend: DecisionBackend
}

type TransportResult = TransportSuccess | TransportFailure

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function redactSecrets(message: string, apiKey: string | undefined, maxLen = 200): string {
  let out = message
  if (apiKey && apiKey.length > 0) out = out.split(apiKey).join('[REDACTED]')
  return redactText(out, maxLen)
}

export function resolveDecisionCallConfig(settings: DecisionCallSettings): ResolvedDecisionCallConfig {
  const provider: DecisionProviderId = isDecisionProviderId(settings.decisionProvider)
    ? settings.decisionProvider
    : 'opencode-go'
  const preset = DECISION_PROVIDER_PRESETS[provider]
  const baseUrl = String(settings.decisionBaseUrl ?? '').trim() || preset.endpoint
  const model = String(settings.decisionModel ?? '').trim() || preset.defaultModel
  const protocol: DecisionProtocol = settings.decisionProtocol === 'openai' || settings.decisionProtocol === 'systemone'
    ? settings.decisionProtocol
    : preset.protocol
  const trimmedBase = baseUrl.replace(/\/+$/, '')
  const url = protocol === 'openai' && trimmedBase
    ? (trimmedBase.endsWith('/chat/completions') ? trimmedBase : `${trimmedBase}/chat/completions`)
    : baseUrl
  return {
    provider,
    protocol,
    baseUrl,
    url,
    model,
    keyEnv: preset.keyEnv,
    credentialRef: preset.credentialRef,
    keychainService: preset.keychainService,
    requiresKey: preset.requiresKey,
  }
}

export function readChoiceSelected(answer: unknown): string | undefined {
  if (!isRecord(answer)) return undefined
  const kind = answer.kind ?? answer.type
  if (kind !== 'choice') return undefined
  if (typeof answer.value === 'string' && answer.value) return answer.value
  if (typeof answer.selected === 'string' && answer.selected) return answer.selected
  if (typeof answer.choice === 'string' && answer.choice) return answer.choice
  return undefined
}

export function readNoulValue(answer: unknown): number | undefined {
  if (!isRecord(answer)) return undefined
  const kind = answer.kind ?? answer.type
  if (kind === 'noul') return finiteNumber(answer.value) ?? finiteNumber(answer.noul)
  return finiteNumber(answer.noul)
}

export function readScoreValue(answer: unknown): number | undefined {
  if (!isRecord(answer)) return undefined
  const kind = answer.kind ?? answer.type
  if (kind === 'score') return finiteNumber(answer.value) ?? finiteNumber(answer.score)
  return finiteNumber(answer.score)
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
  if (!isRecord(answer)) return {}
  const kind = answer.kind ?? answer.type
  if ((kind === 'choice' || kind === 'score') && isRecord(answer.probabilities)) {
    const probs = Object.values(answer.probabilities)
      .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
      .sort((a, b) => b - a)
    if (probs.length > 0) {
      const top = probs[0] ?? 0
      const second = probs[1] ?? 0
      return { confidence: top, margin: Number((top - second).toFixed(4)) }
    }
  }
  if (kind === 'noul' || typeof answer.noul === 'number') {
    const value = finiteNumber(answer.value) ?? finiteNumber(answer.noul)
    if (value !== undefined) {
      const conf = Math.max(value, 1 - value)
      return { confidence: Number(conf.toFixed(4)), margin: Number(Math.abs(value - 0.5).toFixed(4)) }
    }
  }
  return {}
}

export function normalizeOpenAiAnswers(rawAnswers: Record<string, unknown>, questions: JevQuestions): JevAnswers {
  const out: JevAnswers = {}
  for (const [id, question] of Object.entries(questions)) {
    const raw = rawAnswers[id]
    if (!isRecord(raw)) throw new Error(`LLM response missing answer for ${id}`)
    if (question.type === 'choice') {
      const selected = typeof raw.selected === 'string'
        ? raw.selected.trim()
        : (typeof raw.choice === 'string' ? raw.choice.trim() : (typeof raw.value === 'string' ? raw.value.trim() : ''))
      if (!selected) throw new Error(`LLM choice answer for ${id} is missing selected option`)
      const criteria = isRecord(question.criteria) ? question.criteria : undefined
      if (criteria && !(selected in criteria)) throw new Error(`LLM choice answer for ${id} is not a known option`)
      if (!isRecord(raw.probabilities)) throw new Error(`LLM choice answer for ${id} is missing probabilities`)
      const probabilities: Record<string, number> = {}
      for (const [key, value] of Object.entries(raw.probabilities)) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) probabilities[key] = value
      }
      if (criteria) {
        const missing = Object.keys(criteria).filter(key => !(key in probabilities))
        if (missing.length > 0) throw new Error(`LLM choice probabilities for ${id} missing options: ${missing.join(', ')}`)
      }
      const confidence = finiteNumber(raw.confidence)
        ?? (typeof probabilities[selected] === 'number' ? probabilities[selected] : null)
      out[id] = { kind: 'choice', value: selected, probabilities, confidence }
    } else if (question.type === 'noul') {
      const value = finiteNumber(raw.value) ?? finiteNumber(raw.noul)
      if (value === undefined || value < 0 || value > 1) {
        throw new Error(`LLM noul answer for ${id} is not a number in [0, 1]`)
      }
      out[id] = { kind: 'noul', value }
    } else {
      const value = finiteNumber(raw.value) ?? finiteNumber(raw.score)
      if (value === undefined || value < 0) throw new Error(`LLM score answer for ${id} is not a non-negative number`)
      let probabilities: Record<string, number> | null = null
      if (isRecord(raw.probabilities)) {
        probabilities = {}
        for (const [key, val] of Object.entries(raw.probabilities)) {
          if (typeof val === 'number' && Number.isFinite(val)) probabilities[key] = val
        }
      }
      out[id] = {
        kind: 'score',
        value,
        legend: typeof raw.legend === 'string' ? raw.legend : null,
        probabilities,
        confidence: finiteNumber(raw.confidence) ?? null,
      }
    }
  }
  return out
}

function toJevAnswer(id: string, raw: unknown): unknown {
  if (!isRecord(raw)) return raw
  if (raw.noul !== undefined) return raw
  const probability = raw.probability
  if (typeof probability !== 'number' || !Number.isFinite(probability) || probability < 0 || probability > 1) return raw
  const type = raw.type
  if (type !== undefined && type !== 'yes_no' && type !== 'noul') {
    throw new Error(`Gemini Decisions unsupported answer type for ${id}: ${String(type)}`)
  }
  return { ...raw, noul: probability }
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

  health(): { enabled: boolean; backend: DecisionBackend; provider: DecisionProviderId; model: string; calls: number; failures: number; avgLatencyMs: number } {
    const s = this.deps.getSettings()
    const cfg = resolveDecisionCallConfig(s)
    const backend: DecisionBackend = s.decisionBackend === 'small-llm'
      ? 'small-llm'
      : (cfg.protocol === 'openai' ? 'openai' : 'systemone')
    const model = s.decisionBackend === 'small-llm'
      ? (s.decisionModel.trim() || 'unset')
      : (cfg.model || 'unset')
    return {
      enabled: s.decisionEnabled,
      backend,
      provider: cfg.provider,
      model,
      calls: this.calls,
      failures: this.failures,
      avgLatencyMs: this.calls > 0 ? Math.round(this.latencySum / this.calls) : 0,
    }
  }

  private async lookupKey(settings: SuperAgentSettings, cfg: ResolvedDecisionCallConfig): Promise<{ key?: string; source: DecisionKeySource }> {
    const saved = readDecisionKeys(settings.stateDir)[cfg.provider]
    if (saved) return { key: saved, source: 'saved' }
    const env = this.deps.env ?? process.env
    if (cfg.keyEnv) {
      const fromEnv = env[cfg.keyEnv]?.trim()
      if (fromEnv) return { key: fromEnv, source: 'env' }
    }
    if (cfg.credentialRef && this.deps.resolveCredential) {
      try {
        const resolved = await this.deps.resolveCredential(cfg.credentialRef)
        const fromCred = typeof resolved === 'string' ? resolved.trim() : ''
        if (fromCred) return { key: fromCred, source: 'credential' }
      } catch { /* fall through */ }
    }
    if (cfg.keychainService) {
      try {
        const lookup = this.deps.keychainImpl ?? readKeychain
        const fromKeychain = (await lookup(cfg.keychainService))?.trim()
        if (fromKeychain) return { key: fromKeychain, source: 'keychain' }
      } catch { /* fall through */ }
    }
    return { source: 'none' }
  }

  private async resolveApiKey(settings: SuperAgentSettings, cfg: ResolvedDecisionCallConfig): Promise<string | undefined> {
    return (await this.lookupKey(settings, cfg)).key
  }

  async describeKey(provider: DecisionProviderId): Promise<DecisionKeyDescription> {
    const settings = this.deps.getSettings()
    const preset = DECISION_PROVIDER_PRESETS[provider]
    const cfg: ResolvedDecisionCallConfig = {
      provider,
      protocol: preset.protocol,
      baseUrl: preset.endpoint,
      url: preset.endpoint,
      model: preset.defaultModel,
      keyEnv: preset.keyEnv,
      credentialRef: preset.credentialRef,
      keychainService: preset.keychainService,
      requiresKey: preset.requiresKey,
    }
    const { key, source } = await this.lookupKey(settings, cfg)
    return key
      ? { configured: true, mask: maskToken(key), source }
      : { configured: false, mask: '', source: 'none' }
  }

  private async callOpenAiCompatible(
    cfg: ResolvedDecisionCallConfig,
    apiKey: string | undefined,
    state: string,
    questions: JevQuestions,
    effort: string,
    timeoutMs: number,
  ): Promise<{ answers: JevAnswers; model: string }> {
    const system = [
      'You are a fast decision classifier. Return ONLY strict JSON with key "answers".',
      'For each question id in the user payload, return an object:',
      '- choice: {"type":"choice","selected":"<option key>","probabilities":{"<option key>": number}}. Probabilities must cover every option and sum to 1.',
      '- noul: {"type":"noul","value": <0..1>}.',
      '- score: {"type":"score","value": <0..levels-1>, "probabilities": {"<level name>": number}}.',
      'Do not include markdown fences or extra text.',
    ].join('\n')
    const user = JSON.stringify({ questions, state })
    const body: Record<string, unknown> = {
      model: cfg.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens: 1200,
    }
    if (effort) body.reasoning_effort = effort
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const fetchImpl = this.deps.fetchImpl ?? fetch
      const response = await fetchImpl(cfg.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      if (!response.ok) {
        const snippet = (await response.text().catch(() => '')).slice(0, 200)
        throw new Error(`OpenAI-compatible endpoint responded ${response.status}: ${snippet}`)
      }
      let json: unknown
      try {
        json = await response.json()
      } catch {
        throw new Error('OpenAI-compatible endpoint returned non-JSON body')
      }
      if (!isRecord(json)) throw new Error('OpenAI-compatible endpoint returned a non-object body')
      const choices = Array.isArray(json.choices) ? json.choices : []
      const first = isRecord(choices[0]) ? choices[0] : undefined
      const message = first && isRecord(first.message) ? first.message : undefined
      const content = message?.content
      let text = ''
      if (typeof content === 'string') text = content
      else if (Array.isArray(content)) {
        text = content.map(part => (isRecord(part) && typeof part.text === 'string') ? part.text : '').join('')
      }
      if (!text) throw new Error('OpenAI-compatible response has no message content')
      const match = /\{[\s\S]*\}/.exec(text)
      if (!match) throw new Error('OpenAI-compatible endpoint returned non-JSON content')
      let parsed: unknown
      try {
        parsed = JSON.parse(match[0])
      } catch {
        throw new Error('OpenAI-compatible endpoint returned invalid JSON content')
      }
      const rawAnswers = isRecord(parsed) ? parsed.answers : undefined
      if (!isRecord(rawAnswers)) throw new Error('OpenAI-compatible response missing answers object')
      const answers = normalizeOpenAiAnswers(rawAnswers, questions)
      const model = typeof json.model === 'string' && json.model ? json.model : cfg.model
      return { answers, model }
    } finally {
      clearTimeout(timer)
    }
  }

  private async callGeminiDecisions(
    cfg: ResolvedDecisionCallConfig,
    apiKey: string | undefined,
    state: string,
    questions: JevQuestions,
    timeoutMs: number,
  ): Promise<{ answers: JevAnswers; model: string }> {
    const fetchImpl = this.deps.fetchImpl ?? fetch
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`
      headers['x-goog-api-key'] = apiKey
    }
    const response = await fetchImpl(cfg.url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: cfg.model, input: state, questions }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) {
      const snippet = (await response.text().catch(() => '')).slice(0, 200)
      throw new Error(`Gemini Decisions endpoint responded ${response.status}: ${snippet}`)
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      throw new Error('Gemini Decisions returned non-JSON body')
    }
    if (!isRecord(body)) throw new Error('Gemini Decisions response is not an object')
    const rawAnswers = body.answers
    if (!isRecord(rawAnswers)) throw new Error('Gemini Decisions response carries no answers map')
    const mapped: Record<string, unknown> = {}
    for (const [id, raw] of Object.entries(rawAnswers)) {
      mapped[id] = toJevAnswer(id, raw)
    }
    const answers = normalizeAnswers({ ...body, answers: mapped }, questions)
    const model = typeof body.model === 'string' && body.model ? body.model : cfg.model
    return { answers, model }
  }

  private async runDecisionTransport(
    settings: SuperAgentSettings,
    state: string,
    questions: JevQuestions,
    timeoutMs: number,
  ): Promise<TransportResult> {
    const cfg = resolveDecisionCallConfig(settings)

    if (settings.decisionBackend === 'small-llm') {
      const rawModel = settings.decisionModel.trim()
      const slash = rawModel.indexOf('/')
      if (slash <= 0 || !this.deps.smallLlm) {
        return {
          ok: false,
          code: 'not-configured',
          message: 'small-llm requires provider/model and host llm',
          provider: cfg.provider,
          model: rawModel || 'unset',
          backend: 'small-llm',
        }
      }
      const provider = rawModel.slice(0, slash)
      const model = rawModel.slice(slash + 1)
      const prompt = [
        'Return ONLY strict JSON with key "answers" matching each requested question.',
        'For type "choice": { "type": "choice", "selected": "<key>", "probabilities": { "<key>": number } }.',
        'For type "noul": { "type": "noul", "value": <0..1> }.',
        'For type "score": { "type": "score", "value": <0..levels-1> }.',
        `Questions: ${JSON.stringify(questions)}`,
        `State:\n${state}`,
      ].join('\n\n')
      try {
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
        return { ok: true, answers: parsed.answers, model: rawModel, backend: 'small-llm', provider: cfg.provider }
      } catch (error) {
        const name = error instanceof Error ? error.name : ''
        const code = name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'error'
        const message = error instanceof Error ? error.message : String(error)
        return {
          ok: false,
          code,
          message: redactSecrets(message, undefined),
          provider: cfg.provider,
          model: rawModel,
          backend: 'small-llm',
        }
      }
    }

    const backend: DecisionBackend = cfg.protocol === 'openai' ? 'openai' : 'systemone'
    let apiKey: string | undefined
    const fail = (code: string, message: string): TransportFailure => ({
      ok: false,
      code,
      message: redactSecrets(message, apiKey),
      provider: cfg.provider,
      model: cfg.model || 'unset',
      backend,
    })

    try {
      if (!cfg.baseUrl || !cfg.model) {
        return fail('not-configured', '未配置 Decision Base URL / Model（请在设置页完善后重试）')
      }
      if (cfg.model === GEMINI_DECISION_MODEL && cfg.provider !== 'opencode-go') {
        return fail('invalid-model', 'gemini-decision-1 仅支持 opencode go 提供方')
      }
      apiKey = await this.resolveApiKey(settings, cfg)
      if (cfg.requiresKey && !apiKey) {
        const hint = cfg.keyEnv ? `，可在设置页保存或设置环境变量 ${cfg.keyEnv}` : ''
        return fail('no-key', `缺少 API Key（提供方 ${cfg.provider}${hint}）`)
      }

      if (cfg.protocol === 'openai') {
        const res = await this.callOpenAiCompatible(cfg, apiKey, state, questions, settings.decisionEffort, timeoutMs)
        return { ok: true, answers: res.answers, model: res.model, backend, provider: cfg.provider }
      }
      if (cfg.model === GEMINI_DECISION_MODEL) {
        const res = await this.callGeminiDecisions(cfg, apiKey, state, questions, timeoutMs)
        return { ok: true, answers: res.answers, model: res.model, backend, provider: cfg.provider }
      }
      const res = await jevClassify({
        apiKey: apiKey ?? '',
        endpoint: cfg.url,
        model: cfg.model,
        timeoutMs,
        questions,
        state,
        env: {},
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
      })
      return {
        ok: true,
        answers: res.answers,
        model: res.model || cfg.model,
        backend,
        provider: cfg.provider,
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      let code = (name === 'AbortError' || name === 'TimeoutError') ? 'timeout' : 'error'
      const typedCode = (error as { code?: unknown } | null)?.code
      if (typeof typedCode === 'string' && ['no-key', 'timeout', 'http', 'invalid-response'].includes(typedCode)) {
        code = typedCode
      }
      const raw = error instanceof Error ? error.message : String(error)
      return fail(code, raw)
    }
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
    const cfg = resolveDecisionCallConfig(settings)
    const actualBackend: DecisionBackend = settings.decisionBackend === 'small-llm'
      ? 'small-llm'
      : (cfg.protocol === 'openai' ? 'openai' : 'systemone')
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
          backend: actualBackend,
          provider: cfg.provider,
          outcome,
          latencyMs,
          ...extra,
        },
      })
      return latencyMs
    }

    const result = await this.runDecisionTransport(settings, safeState, params.questions, timeoutMs)
    if (!result.ok) {
      const latencyMs = record('failed', { code: result.code, message: redactSecrets(result.message, undefined, 120) })
      return { kind: 'failed', code: result.code, message: result.message, latencyMs }
    }
    const firstKey = Object.keys(params.questions)[0]
    const { confidence, margin } = firstKey ? extractConfidenceAndMargin(result.answers[firstKey]) : {}
    const latencyMs = record('ok', { model: result.model, confidence, margin })
    return {
      kind: 'ok',
      backend: result.backend,
      model: result.model,
      answers: result.answers,
      ...(confidence !== undefined ? { confidence } : {}),
      ...(margin !== undefined ? { margin } : {}),
      latencyMs,
    }
  }

  async testConnection(): Promise<DecisionTestResult> {
    const started = Date.now()
    const settings = this.deps.getSettings()
    const cfg = resolveDecisionCallConfig(settings)
    const model = settings.decisionBackend === 'small-llm'
      ? (settings.decisionModel.trim() || 'unset')
      : (cfg.model || 'unset')
    const questions: JevQuestions = {
      probe: {
        type: 'noul',
        instructions: 'Reply with a confidence that the decision service is reachable.',
        criteria: { true: 'reachable', false: 'not reachable' },
      },
    }
    const result = await this.runDecisionTransport(settings, 'ping', questions, settings.decisionTimeoutMs)
    const latencyMs = Date.now() - started
    if (result.ok) return { ok: true, provider: cfg.provider, model: result.model, latencyMs }
    return { ok: false, provider: cfg.provider, model, latencyMs, error: result.message }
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
        target_workspace: {
          type: 'choice',
          instructions: 'Pick the workspace this request belongs to, or ambiguous/multi when unclear.',
          criteria: targetCriteria,
        },
        action: {
          type: 'choice',
          instructions: 'Decide whether this request starts new work, continues an existing session, needs clarification, or needs wayfinding.',
          criteria: {
            new: 'start a fresh worker session for a genuinely unrelated task',
            continue: 'follow up, update, nudge ("为什么不继续", "继续", "顺便改下"), or check progress on an active/recent session',
            clarify: 'too vague to pick a workspace or goal safely',
            wayfinder: 'large open-ended multi-repo design requiring decomposition first',
          },
        },
        use_orchestrator: {
          type: 'noul',
          instructions: 'Judge whether this is a multi-step engineering task that should use the orchestrator.',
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
    const targetSelected = readChoiceSelected(res.answers.target_workspace)
    const actionSelected = readChoiceSelected(res.answers.action)
    const orchValue = readNoulValue(res.answers.use_orchestrator)
    const confident = (res.confidence ?? 0) >= settings.decisionConfidenceThreshold
      && (res.margin ?? 1) >= settings.decisionMarginThreshold

    return {
      ...(confident && targetSelected && targetSelected !== 'ambiguous' && targetSelected !== 'multi'
        ? { targetWorkspaceId: targetSelected }
        : {}),
      ...(actionSelected && ['new', 'continue', 'clarify', 'wayfinder'].includes(actionSelected)
        ? { action: actionSelected as IntakeTriageHint['action'] }
        : {}),
      ...(typeof orchValue === 'number' ? { useOrchestrator: orchValue >= 0.35 } : {}),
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
          instructions: 'Classify the category of this worker question.',
          criteria: {
            security: 'security, destructive, irreversible, production, credentials, permissions, or plan approval',
            requirement: 'genuine product/requirement ambiguity not stated in the original request',
            technical: 'routine engineering/implementation choice the planner can decide autonomously',
            already_answered: 'already directly answered in the original request text',
          },
        },
        risk_level: {
          type: 'score',
          instructions: 'Rate the risk level of addressing this question.',
          criteria: ['Low — routine reversible edit', 'Moderate — behavior change', 'High — cross-module/data impact', 'Critical — security/prod/irreversible'],
        },
        can_router_answer: {
          type: 'noul',
          instructions: 'Judge whether the router can safely answer without asking the human.',
          criteria: {
            true: 'safe and clearly answerable from original request without disturbing the human',
            false: 'needs explicit human decision or approval',
          },
        },
        notify_im: {
          type: 'noul',
          instructions: 'Judge whether this question is urgent enough for an IM notification.',
          criteria: {
            true: 'urgent human blocker worth IM notification',
            false: 'can wait quietly in the dashboard inbox',
          },
        },
      },
      ...(correlation ? { correlation } : {}),
    })
    if (res.kind !== 'ok') return undefined

    const rawCategory = readChoiceSelected(res.answers.category)
    const riskValue = readScoreValue(res.answers.risk_level)
    const canValue = readNoulValue(res.answers.can_router_answer)
    const imValue = readNoulValue(res.answers.notify_im)
    const category: QuestionCategory = (
      rawCategory === 'security'
      || rawCategory === 'requirement'
      || rawCategory === 'technical'
      || rawCategory === 'already_answered'
    ) ? rawCategory : 'other'

    return {
      category,
      riskLevel: typeof riskValue === 'number' ? Math.max(1, Math.min(4, Math.round(riskValue + 1))) : 2,
      ...(typeof canValue === 'number' ? { canRouterAnswer: canValue >= 0.78 } : {}),
      ...(typeof imValue === 'number' ? { notifyIm: imValue >= 0.75 } : {}),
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
        target_session: {
          type: 'choice',
          instructions: 'Pick the existing session this follow-up refers to, or new/ambiguous.',
          criteria,
        },
      },
      ...(requestId ? { correlation: { requestId } } : {}),
    })
    if (res.kind !== 'ok') return undefined
    const settings = this.deps.getSettings()
    const selected = readChoiceSelected(res.answers.target_session)?.toUpperCase()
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
