/**
 * In-memory runtime tracker for Subagent nodes owned by managed Sessions.
 *
 * Consumes DSH host `subagent/start`, `subagent/end`, child `session/event`,
 * and parent `subagentCatalog` projection snapshots without persisting
 * transient subagent lists onto `store.json`.
 */

import { redactText } from './telemetry.ts'
import type { SubagentSnapshot, SubagentSnapshotMode, SubagentSnapshotState } from './types.ts'

export const MAX_SUBAGENTS_PER_SESSION = 20
export const SUBAGENT_DONE_TTL_MS = 10 * 60 * 1000

const ASK_TOOL_RE = /^(ask_user|user_question|request_user_input)$/i
const MAX_ANCESTOR_HOPS = 8

export interface SubagentStartPayload {
  id: string
  parentSessionId: string
  provider?: string
  runId?: string
  local?: boolean
}

export interface SubagentEndPayload extends SubagentStartPayload {
  stopReason?: string
  lastAssistantMessage?: readonly unknown[]
}

export interface SubagentCatalogMeta {
  id?: string
  name?: string
  label?: string
  mode?: SubagentSnapshotMode | string
  createdAt?: number
}

export interface SubagentTimingHint {
  active?: { since?: number }
  lastTurnCompleted?: boolean
  lastTurnEndedAt?: number
}

const STATE_PRIORITY: Record<SubagentSnapshotState, number> = {
  error: 6,
  ask: 5,
  running: 4,
  starting: 3,
  aborted: 2,
  done: 1,
}

export function normalizeSubagentMode(raw?: string): SubagentSnapshotMode {
  if (raw === 'one-shot' || raw === 'continuable' || raw === 'external') return raw
  return 'unknown'
}

export function mapSubagentStopReason(stopReason?: string): SubagentSnapshotState {
  if (!stopReason || stopReason === 'stop' || stopReason === 'end_turn' || stopReason === 'completed' || stopReason === 'done') {
    return 'done'
  }
  if (stopReason === 'aborted' || stopReason === 'cancelled' || stopReason === 'canceled') {
    return 'aborted'
  }
  return 'error'
}

export function extractSubagentSummary(blocks?: readonly unknown[]): string | undefined {
  if (!Array.isArray(blocks)) return undefined
  const parts: string[] = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    const rec = b as { type?: unknown; text?: unknown }
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim())
    }
  }
  if (parts.length === 0) return undefined
  return redactText(parts.join(' ').replace(/\s+/g, ' '), 160)
}

export function sortSubagentSnapshots(list: readonly SubagentSnapshot[]): SubagentSnapshot[] {
  return [...list].sort((a, b) => {
    const pd = (STATE_PRIORITY[b.state] ?? 0) - (STATE_PRIORITY[a.state] ?? 0)
    if (pd !== 0) return pd
    return (b.updatedAt || 0) - (a.updatedAt || 0)
  })
}

export class SubagentTracker {
  private readonly byParent = new Map<string, Map<string, SubagentSnapshot>>()
  private readonly parentOfChild = new Map<string, string>()

  private bucket(rootSessionId: string): Map<string, SubagentSnapshot> {
    let map = this.byParent.get(rootSessionId)
    if (!map) {
      map = new Map()
      this.byParent.set(rootSessionId, map)
    }
    return map
  }

  resolveRootSession(parentSessionId: string, hasSession: (id: string) => boolean): string | undefined {
    let cur = String(parentSessionId || '')
    for (let i = 0; i < MAX_ANCESTOR_HOPS && cur; i++) {
      if (hasSession(cur)) return cur
      const next = this.parentOfChild.get(cur)
      if (!next || next === cur) return undefined
      cur = next
    }
    return undefined
  }

  onStart(
    info: SubagentStartPayload,
    meta: SubagentCatalogMeta | undefined,
    hasSession: (id: string) => boolean,
    now = Date.now(),
  ): SubagentSnapshot | undefined {
    if (!info?.id || !info?.parentSessionId) return undefined
    this.parentOfChild.set(info.id, info.parentSessionId)
    const rootId = this.resolveRootSession(info.parentSessionId, hasSession)
    if (!rootId) return undefined
    const map = this.bucket(rootId)
    const prev = map.get(info.id)
    const next: SubagentSnapshot = {
      id: info.id,
      ...(info.runId ? { runId: info.runId } : (prev?.runId ? { runId: prev.runId } : {})),
      parentSessionId: info.parentSessionId,
      provider: info.provider || prev?.provider || 'spawn',
      mode: normalizeSubagentMode(meta?.mode ?? prev?.mode ?? (info.local === false ? 'external' : 'unknown')),
      ...(meta?.name ? { name: meta.name } : (prev?.name ? { name: prev.name } : {})),
      ...(meta?.label ? { label: redactText(meta.label, 80) } : (prev?.label ? { label: prev.label } : {})),
      local: typeof info.local === 'boolean' ? info.local : (prev?.local ?? true),
      state: 'running',
      currentTool: undefined,
      turns: prev?.turns ?? 0,
      toolCalls: prev?.toolCalls ?? 0,
      startedAt: prev?.startedAt ?? meta?.createdAt ?? now,
      updatedAt: now,
      ...(prev?.summary ? { summary: prev.summary } : {}),
    }
    map.set(info.id, next)
    return { ...next }
  }

  onEnd(
    info: SubagentEndPayload,
    hasSession: (id: string) => boolean,
    now = Date.now(),
  ): SubagentSnapshot | undefined {
    if (!info?.id || !info?.parentSessionId) return undefined
    const rootId = this.resolveRootSession(info.parentSessionId, hasSession)
    if (!rootId) return undefined
    const map = this.byParent.get(rootId)
    const prev = map?.get(info.id)
    const summary = extractSubagentSummary(info.lastAssistantMessage) ?? prev?.summary
    const settled: SubagentSnapshot = {
      id: info.id,
      ...(info.runId ? { runId: info.runId } : (prev?.runId ? { runId: prev.runId } : {})),
      parentSessionId: info.parentSessionId,
      provider: info.provider || prev?.provider || 'spawn',
      mode: prev?.mode ?? (info.local === false ? 'external' : 'unknown'),
      ...(prev?.name ? { name: prev.name } : {}),
      ...(prev?.label ? { label: prev.label } : {}),
      local: typeof info.local === 'boolean' ? info.local : (prev?.local ?? true),
      state: mapSubagentStopReason(info.stopReason),
      ...(info.stopReason ? { stopReason: info.stopReason } : {}),
      currentTool: undefined,
      turns: prev?.turns ?? 0,
      toolCalls: prev?.toolCalls ?? 0,
      startedAt: prev?.startedAt ?? now,
      endedAt: now,
      updatedAt: now,
      ...(summary ? { summary } : {}),
    }
    // Subagents are ephemeral intermediate state: remove immediately on end.
    if (map) {
      map.delete(info.id)
      if (map.size === 0) this.byParent.delete(rootId)
    }
    const hasChildRef = [...this.parentOfChild.values()].includes(info.id)
    if (!hasChildRef) this.parentOfChild.delete(info.id)
    return settled
  }

  onChildEvent(childId: string, ev: { type?: string; data?: Record<string, unknown> }, now = Date.now()): boolean {
    const parentId = this.parentOfChild.get(childId)
    if (!parentId) return false
    const rootId = this.resolveRootSession(parentId, id => this.byParent.has(id))
    if (!rootId) return false
    const entry = this.byParent.get(rootId)?.get(childId)
    if (!entry) return false
    if (ev.type === 'tool/call' && typeof ev.data?.name === 'string') {
      entry.currentTool = ev.data.name
      entry.toolCalls = (entry.toolCalls ?? 0) + 1
      if (ASK_TOOL_RE.test(ev.data.name)) {
        entry.state = 'ask'
      } else if (entry.state === 'starting') {
        entry.state = 'running'
      }
      entry.updatedAt = now
      return true
    }
    if (ev.type === 'tool/result') {
      if (entry.state === 'ask') entry.state = 'running'
      entry.updatedAt = now
      return true
    }
    if (ev.type === 'assistant/message') {
      entry.turns = (entry.turns ?? 0) + 1
      const msg = ev.data?.message as { content?: readonly unknown[] } | undefined
      const summary = extractSubagentSummary(msg?.content)
      if (summary) entry.summary = summary
      entry.updatedAt = now
      return true
    }
    if (ev.type === 'turn/end') {
      const stopReason = typeof ev.data?.stopReason === 'string' ? ev.data.stopReason : undefined
      if (ev.data?.error || stopReason === 'error') {
        entry.state = 'error'
        entry.stopReason = stopReason ?? 'error'
        entry.currentTool = undefined
        entry.endedAt = now
      }
      entry.updatedAt = now
      return true
    }
    return false
  }

  hydrateFromCatalog(
    parentSessionId: string,
    entries: readonly SubagentCatalogMeta[],
    opts?: {
      isLive?: (id: string) => boolean
      timingOf?: (id: string) => SubagentTimingHint | undefined
      now?: number
    },
  ): void {
    if (!parentSessionId || !Array.isArray(entries) || entries.length === 0) return
    const now = opts?.now ?? Date.now()
    for (const raw of entries) {
      if (!raw || typeof raw.id !== 'string' || !raw.id) continue
      const existingMap = this.byParent.get(parentSessionId)
      const prev = existingMap?.get(raw.id)
      const timing = opts?.timingOf?.(raw.id)
      const live = Boolean(opts?.isLive?.(raw.id) || timing?.active)
      const mode = normalizeSubagentMode(raw.mode)
      if (prev) {
        if (opts?.isLive && !live) {
          existingMap!.delete(raw.id)
          if (existingMap!.size === 0) this.byParent.delete(parentSessionId)
          const hasChildRef = [...this.parentOfChild.values()].includes(raw.id)
          if (!hasChildRef) this.parentOfChild.delete(raw.id)
          continue
        }
        if (raw.name) prev.name = raw.name
        if (raw.label) prev.label = redactText(raw.label, 80)
        if (mode !== 'unknown') prev.mode = mode
        continue
      }
      if (!live) continue
      const map = this.bucket(parentSessionId)
      this.parentOfChild.set(raw.id, parentSessionId)
      const startedAt = timing?.active?.since ?? raw.createdAt ?? now
      map.set(raw.id, {
        id: raw.id,
        parentSessionId,
        provider: mode === 'external' ? 'external' : 'spawn',
        mode,
        ...(raw.name ? { name: raw.name } : {}),
        ...(raw.label ? { label: redactText(raw.label, 80) } : {}),
        local: mode !== 'external',
        state: 'running',
        turns: 0,
        toolCalls: 0,
        startedAt,
        updatedAt: startedAt,
      })
    }
  }

  listForSession(sessionId: string): SubagentSnapshot[] {
    const map = this.byParent.get(sessionId)
    if (!map || map.size === 0) return []
    return sortSubagentSnapshots([...map.values()].filter(item => item.state !== 'done' && item.state !== 'aborted'))
      .slice(0, MAX_SUBAGENTS_PER_SESSION)
      .map(item => ({ ...item }))
  }

  clear(): void {
    this.byParent.clear()
    this.parentOfChild.clear()
  }
}
