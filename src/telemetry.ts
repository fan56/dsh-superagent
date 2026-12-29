/**
 * Append-only daily NDJSON telemetry collector, secret redactor, and
 * monitoring report aggregator.
 *
 * Events are redacted and length-bounded before touching disk so full user
 * transcripts and credentials never leak into telemetry logs.
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import type { MetricsReport, TelemetryEvent, WorkspaceConfig, WorkspaceMetricsRow } from './types.ts'

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
]

export function redactText(input: string, maxLen = 400): string {
  let out = input
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]')
  }
  return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[depth]'
  if (typeof value === 'string') return redactText(value, 300)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (Array.isArray(value)) return value.slice(0, 20).map(v => sanitizeValue(v, depth + 1))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/api.?key|secret|token|password|auth/i.test(k) && typeof v === 'string') {
        out[k] = '[REDACTED]'
      } else {
        out[k] = sanitizeValue(v, depth + 1)
      }
    }
    return out
  }
  return String(value)
}

function dayStamp(ts: number): string {
  const d = new Date(ts)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx] ?? 0)
}

function average(values: readonly number[]): number {
  if (values.length === 0) return 0
  return Math.round(values.reduce((sum, n) => sum + n, 0) / values.length)
}

export class TelemetryCollector {
  readonly dir: string
  private enabled: boolean
  private retentionDays: number

  constructor(stateDir: string, options?: { enabled?: boolean; retentionDays?: number }) {
    this.dir = path.join(stateDir, 'telemetry')
    this.enabled = options?.enabled ?? true
    this.retentionDays = options?.retentionDays ?? 30
    if (this.enabled) {
      mkdirSync(this.dir, { recursive: true })
      this.cleanupExpired()
    }
  }

  configure(options: { enabled?: boolean; retentionDays?: number }): void {
    if (options.enabled !== undefined) this.enabled = options.enabled
    if (options.retentionDays !== undefined) this.retentionDays = options.retentionDays
    if (this.enabled) mkdirSync(this.dir, { recursive: true })
  }

  emit(event: Omit<TelemetryEvent, 'ts'> & { ts?: number }): void {
    if (!this.enabled) return
    try {
      mkdirSync(this.dir, { recursive: true })
      const ts = event.ts ?? Date.now()
      const record: TelemetryEvent = {
        ts,
        event: event.event,
        ...(event.traceId ? { traceId: event.traceId } : {}),
        ...(event.requestId ? { requestId: event.requestId } : {}),
        ...(event.dispatchId ? { dispatchId: event.dispatchId } : {}),
        ...(event.workerId ? { workerId: event.workerId } : {}),
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(event.questionId ? { questionId: event.questionId } : {}),
        ...(event.data ? { data: sanitizeValue(event.data) as Record<string, unknown> } : {}),
      }
      const file = path.join(this.dir, `events-${dayStamp(ts)}.jsonl`)
      appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
    } catch {
      // Telemetry must never break runtime flows.
    }
  }

  readEvents(windowDays = 7, now = Date.now()): TelemetryEvent[] {
    if (!existsSync(this.dir)) return []
    const cutoff = now - Math.max(1, windowDays) * 86_400_000
    const out: TelemetryEvent[] = []
    let files: string[]
    try {
      files = readdirSync(this.dir).filter(f => /^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort()
    } catch {
      return []
    }
    for (const file of files) {
      const content = readFileSync(path.join(this.dir, file), 'utf8')
      for (const line of content.split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line) as TelemetryEvent
          if (typeof parsed.ts === 'number' && parsed.ts >= cutoff) {
            out.push(parsed)
          }
        } catch {
          // Skip malformed trailing lines.
        }
      }
    }
    return out
  }

  cleanupExpired(now = Date.now()): void {
    if (!existsSync(this.dir)) return
    const cutoffDay = dayStamp(now - this.retentionDays * 86_400_000)
    try {
      for (const file of readdirSync(this.dir)) {
        const match = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)
        if (match && match[1] && match[1] < cutoffDay) {
          unlinkSync(path.join(this.dir, file))
        }
      }
    } catch {
      // Non-fatal.
    }
  }

  computeMetrics(windowDays = 7, workspaces: readonly WorkspaceConfig[] = [], now = Date.now()): MetricsReport {
    const events = this.readEvents(windowDays, now)
    let questionsRaised = 0
    let answeredHuman = 0
    let answeredRouter = 0
    let settledElsewhere = 0
    let overriddenCount = 0
    const humanWaits: number[] = []
    const byCategory: Record<string, number> = {}

    let requestsCreated = 0
    let requestsCompleted = 0
    let sessionsStarted = 0
    let sessionsDone = 0
    let sessionsFailed = 0
    const endToEndDurations: number[] = []
    let toolErrors = 0
    let compactions = 0
    let slotReleasesForPending = 0

    let decisionCalls = 0
    let decisionOk = 0
    let decisionFailed = 0
    const decisionLatencies: number[] = []
    const decisionBySite: Record<string, { calls: number; ok: number; failed: number; latencies: number[] }> = {}

    const wsMap = new Map<string, {
      sessionsTotal: number
      sessionsDone: number
      sessionsFailed: number
      questionsRaised: number
      durations: number[]
      waits: number[]
    }>()
    const ensureWs = (id: string) => {
      let row = wsMap.get(id)
      if (!row) {
        row = { sessionsTotal: 0, sessionsDone: 0, sessionsFailed: 0, questionsRaised: 0, durations: [], waits: [] }
        wsMap.set(id, row)
      }
      return row
    }

    for (const ev of events) {
      const data = ev.data ?? {}
      const wsId = ev.workerId
      switch (ev.event) {
        case 'request.created':
          requestsCreated++
          break
        case 'request.completed':
          requestsCompleted++
          if (typeof data.durationMs === 'number') endToEndDurations.push(data.durationMs)
          break
        case 'question.raised': {
          questionsRaised++
          const cat = typeof data.category === 'string' ? data.category : 'other'
          byCategory[cat] = (byCategory[cat] ?? 0) + 1
          if (wsId) ensureWs(wsId).questionsRaised++
          break
        }
        case 'question.answered': {
          const by = String(data.answeredBy ?? '')
          const waitMs = typeof data.waitMs === 'number' ? data.waitMs : undefined
          if (by === 'router') answeredRouter++
          else if (by === 'dashboard' || by === 'native' || by === 'feishu') {
            answeredHuman++
            if (waitMs !== undefined) {
              humanWaits.push(waitMs)
              if (wsId) ensureWs(wsId).waits.push(waitMs)
            }
          } else {
            settledElsewhere++
          }
          break
        }
        case 'question.overridden':
          overriddenCount++
          break
        case 'session.started':
          sessionsStarted++
          if (wsId) ensureWs(wsId).sessionsTotal++
          break
        case 'session.ended': {
          const state = String(data.state ?? '')
          if (state === 'done' || state === 'idle') {
            sessionsDone++
            if (wsId) ensureWs(wsId).sessionsDone++
          } else if (state === 'failed' || state === 'aborted') {
            sessionsFailed++
            if (wsId) ensureWs(wsId).sessionsFailed++
          }
          if (typeof data.durationMs === 'number' && wsId) {
            ensureWs(wsId).durations.push(data.durationMs)
          }
          break
        }
        case 'session.tool_error':
          toolErrors++
          break
        case 'session.compacted':
          compactions++
          break
        case 'slot.released_for_pending':
          slotReleasesForPending++
          break
        case 'decision.called': {
          decisionCalls++
          const site = typeof data.site === 'string' ? data.site : 'unknown'
          const siteRow = decisionBySite[site] ?? (decisionBySite[site] = { calls: 0, ok: 0, failed: 0, latencies: [] })
          siteRow.calls++
          if (data.outcome === 'ok') {
            decisionOk++
            siteRow.ok++
          } else if (data.outcome === 'failed') {
            decisionFailed++
            siteRow.failed++
          }
          if (typeof data.latencyMs === 'number') {
            decisionLatencies.push(data.latencyMs)
            siteRow.latencies.push(data.latencyMs)
          }
          break
        }
      }
    }

    const byWorkspace: WorkspaceMetricsRow[] = []
    const knownNames = new Map(workspaces.map(w => [w.id, w.name]))
    for (const [id, row] of wsMap) {
      byWorkspace.push({
        workspaceId: id,
        name: knownNames.get(id) ?? id,
        sessionsTotal: row.sessionsTotal,
        sessionsDone: row.sessionsDone,
        sessionsFailed: row.sessionsFailed,
        questionsRaised: row.questionsRaised,
        avgDurationMs: average(row.durations),
        avgWaitHumanMs: average(row.waits),
      })
    }

    const totalAnswered = answeredHuman + answeredRouter + settledElsewhere
    const totalEnded = sessionsDone + sessionsFailed
    const decisionBySiteOut: MetricsReport['decision']['bySite'] = {}
    for (const [site, row] of Object.entries(decisionBySite)) {
      decisionBySiteOut[site] = {
        calls: row.calls,
        ok: row.ok,
        failed: row.failed,
        avgLatencyMs: average(row.latencies),
      }
    }

    return {
      windowDays,
      generatedAt: now,
      totalEvents: events.length,
      attention: {
        questionsRaised,
        answeredHuman,
        answeredRouter,
        settledElsewhere,
        overriddenCount,
        interceptRate: totalAnswered > 0 ? Number((answeredRouter / totalAnswered).toFixed(3)) : 0,
        overrideRate: answeredRouter > 0 ? Number((overriddenCount / answeredRouter).toFixed(3)) : 0,
        avgHumanWaitMs: average(humanWaits),
        p95HumanWaitMs: percentile(humanWaits, 95),
        questionsPerRequest: requestsCreated > 0 ? Number((questionsRaised / requestsCreated).toFixed(2)) : 0,
        byCategory,
      },
      execution: {
        requestsCreated,
        requestsCompleted,
        sessionsStarted,
        sessionsDone,
        sessionsFailed,
        completionRate: totalEnded > 0 ? Number((sessionsDone / totalEnded).toFixed(3)) : 0,
        avgEndToEndMs: average(endToEndDurations),
        toolErrors,
        compactions,
        slotReleasesForPending,
      },
      decision: {
        calls: decisionCalls,
        ok: decisionOk,
        failed: decisionFailed,
        failOpenRate: decisionCalls > 0 ? Number((decisionFailed / decisionCalls).toFixed(3)) : 0,
        avgLatencyMs: average(decisionLatencies),
        p50LatencyMs: percentile(decisionLatencies, 50),
        p95LatencyMs: percentile(decisionLatencies, 95),
        bySite: decisionBySiteOut,
      },
      byWorkspace: byWorkspace.sort((a, b) => b.sessionsTotal - a.sessionsTotal),
    }
  }

  exportEvents(windowDays = 7, format: 'jsonl' | 'csv' = 'jsonl', now = Date.now()): string {
    const events = this.readEvents(windowDays, now)
    if (format === 'jsonl') {
      return events.map(e => JSON.stringify(e)).join('\n')
    }
    const header = 'ts,event,requestId,dispatchId,workerId,sessionId,questionId,data'
    const esc = (v: unknown) => {
      const s = v === undefined ? '' : (typeof v === 'string' ? v : JSON.stringify(v))
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const lines = events.map(e => [
      e.ts, e.event, e.requestId, e.dispatchId, e.workerId, e.sessionId, e.questionId, e.data,
    ].map(esc).join(','))
    return [header, ...lines].join('\n')
  }
}
