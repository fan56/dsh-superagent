/**
 * Durable outbound remote-write queue shared by every GitHub/GitLab write
 * (status card, ask comment, issue creation, closures). Local routing/binding
 * never depends on remote write success.
 *
 * - createComment is idempotent by searching for the message's `msg` marker first.
 * - updateComment targets a saved comment id, or falls back to marker search, or creates.
 * - Repeated updateComment enqueues for one coalesceKey merge to the latest body.
 * - Transient failures back off 5s -> 10s -> ... -> 300s; permanent errors are dropped.
 */

import type { OutboundMessage, SourceProvider, SuperAgentStateData } from './types.ts'

export interface OutboundTarget {
  provider: SourceProvider
  host: string
  repo: string
  number?: number
  kind?: 'issue' | 'pr'
}

export interface OutboxTransport {
  /** Creates a comment; returns existing id when the marker already exists (idempotent). */
  createComment(message: OutboundMessage): Promise<{ commentId: string; alreadyExists?: boolean }>
  updateComment(message: OutboundMessage, commentId: string): Promise<'updated' | 'missing' | 'gone'>
  findComment(message: OutboundMessage): Promise<string | undefined>
  createIssue(message: OutboundMessage): Promise<{ number: number; url?: string }>
  closeIssue(message: OutboundMessage): Promise<void>
  /** Optional: create/fill an issue label; implementation may no-op. */
  ensureLabel?(message: OutboundMessage): Promise<void>
}

export interface OutboxOptions {
  now?: () => number
  baseDelayMs?: number
  maxDelayMs?: number
  onIssueCreated?: (message: OutboundMessage, created: { number: number; url?: string }) => void
  onCommentUpdated?: (message: OutboundMessage, commentId: string) => void
}

export interface OutboxDrainResult {
  sent: number
  dropped: number
  pending: number
  errors: string[]
}

export interface OutboxInput {
  id?: string
  op?: OutboundMessage['op']
  provider: SourceProvider
  host: string
  repo: string
  number?: number
  kind?: 'issue' | 'pr'
  targetCommentId?: string
  bodyMarkerKey?: string
  text: string
  title?: string
  labels?: string[]
  ticketId?: string
  coalesceKey?: string
  now?: number
}

const PERMANENT = /(^|\b)(404|410|locked|forbidden|permanent)(\b|$)/i

export class Outbox {
  private readonly data: SuperAgentStateData
  private readonly transport: OutboxTransport
  private readonly opts: OutboxOptions
  private draining?: Promise<OutboxDrainResult>

  constructor(data: SuperAgentStateData, transport: OutboxTransport, opts: OutboxOptions = {}) {
    this.data = data
    if (!Array.isArray(data.outbox)) data.outbox = []
    this.transport = transport
    this.opts = opts
  }

  private now(): number { return this.opts.now ? this.opts.now() : Date.now() }

  /** Adds (or amends, for coalesced updateComment) an outbound message. */
  enqueue(input: OutboxInput): OutboundMessage {
    const now = this.now()
    if (input.op === 'updateComment' && input.coalesceKey) {
      const pending = this.data.outbox.find(m =>
        m.state === 'pending' && m.op === 'updateComment' && m.coalesceKey === input.coalesceKey)
      if (pending) {
        pending.text = input.text
        pending.updatedAt = now
        pending.nextAttemptAt = input.now ?? now
        if (input.targetCommentId) pending.targetCommentId = input.targetCommentId
        if (input.bodyMarkerKey) pending.bodyMarkerKey = input.bodyMarkerKey
        return pending
      }
    }
    const requestedId = input.id?.trim()
    if (requestedId) {
      const existing = this.data.outbox.find(m => m.id === requestedId)
      if (existing) return existing
    }
    const id = requestedId || `out_${now}_${Math.random().toString(36).slice(2, 8)}`
    const msg: OutboundMessage = {
      id,
      op: input.op ?? 'createComment',
      provider: input.provider,
      host: input.host,
      repo: input.repo,
      ...(input.number !== undefined ? { number: input.number } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.targetCommentId ? { targetCommentId: input.targetCommentId } : {}),
      ...(input.bodyMarkerKey ? { bodyMarkerKey: input.bodyMarkerKey } : {}),
      text: input.text,
      ...(input.title ? { title: input.title } : {}),
      ...(input.labels ? { labels: input.labels } : {}),
      ...(input.ticketId ? { ticketId: input.ticketId } : {}),
      ...(input.coalesceKey ? { coalesceKey: input.coalesceKey } : {}),
      attempts: 0,
      nextAttemptAt: input.now ?? now,
      state: 'pending',
      createdAt: now,
      updatedAt: now,
    }
    this.data.outbox.push(msg)
    return msg
  }

  pending(): OutboundMessage[] {
    return this.data.outbox.filter(m => m.state === 'pending')
  }

  /** Attempts to deliver due pending messages in creation order. Concurrent drain calls share one run. */
  async drain(): Promise<OutboxDrainResult> {
    if (this.draining) return this.draining
    this.draining = this.runDrain().finally(() => { this.draining = undefined })
    return this.draining
  }

  private async runDrain(): Promise<OutboxDrainResult> {
    const result: OutboxDrainResult = { sent: 0, dropped: 0, pending: 0, errors: [] }
    const now = this.now()
    const due = this.data.outbox
      .filter(m => m.state === 'pending' && m.nextAttemptAt <= now)
      .slice()
      .sort((a, b) => a.createdAt - b.createdAt)
    for (const msg of due) {
      try {
        const changed = await this.deliver(msg)
        if (!changed) continue
        result.sent++
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        result.errors.push(error)
        msg.attempts += 1
        msg.lastError = error.slice(0, 500)
        msg.updatedAt = this.now()
        const rateLimited = /rate[- ]?limit|secondary rate|too many requests/i.test(error)
        if (PERMANENT.test(error) && !rateLimited) {
          msg.state = 'dropped'
          result.dropped++
        } else {
          const base = this.opts.baseDelayMs ?? 5000
          const max = this.opts.maxDelayMs ?? 300_000
          msg.nextAttemptAt = this.now() + Math.min(max, base * 2 ** Math.min(msg.attempts - 1, 10))
        }
      }
    }
    result.pending = this.data.outbox.filter(m => m.state === 'pending').length
    return result
  }

  private async deliver(msg: OutboundMessage): Promise<boolean> {
    const base = this.opts.baseDelayMs ?? 5000
    const max = this.opts.maxDelayMs ?? 300_000
    if (msg.op === 'createIssue') {
      const created = await this.transport.createIssue(msg)
      msg.state = 'sent'
      msg.attempts += 1
      msg.updatedAt = this.now()
      this.opts.onIssueCreated?.(msg, created)
      return true
    }
    if (msg.op === 'closeIssue') {
      await this.transport.closeIssue(msg)
      msg.state = 'sent'
      msg.attempts += 1
      msg.updatedAt = this.now()
      return true
    }
    if (msg.op === 'updateComment') {
      let target = msg.targetCommentId
      if (!target) target = await this.transport.findComment(msg)
      if (target) {
        const outcome = await this.transport.updateComment(msg, target)
        if (outcome === 'updated') {
          msg.targetCommentId = target
          msg.state = 'sent'
          msg.attempts += 1
          msg.updatedAt = this.now()
          this.opts.onCommentUpdated?.(msg, target)
          return true
        }
        if (outcome === 'gone') {
          // A deleted status card is recreated rather than treated as a permanent failure.
          if (msg.bodyMarkerKey === 'status-card') {
            const created = await this.transport.createComment(msg)
            msg.targetCommentId = created.commentId
            msg.state = 'sent'
            msg.attempts += 1
            msg.updatedAt = this.now()
            this.opts.onCommentUpdated?.(msg, created.commentId)
            return true
          }
          msg.state = 'dropped'
          msg.lastError = 'comment target gone'
          msg.attempts += 1
          msg.updatedAt = this.now()
          return true
        }
        // missing: fall through to create
      }
      const existing = await this.transport.findComment(msg)
      if (existing) {
        msg.targetCommentId = existing
        msg.state = 'sent'
        msg.attempts += 1
        msg.updatedAt = this.now()
        this.opts.onCommentUpdated?.(msg, existing)
        return true
      }
      const created = await this.transport.createComment(msg)
      msg.targetCommentId = created.commentId
      msg.state = 'sent'
      msg.attempts += 1
      msg.updatedAt = this.now()
      this.opts.onCommentUpdated?.(msg, created.commentId)
      return true
    }
    // createComment: idempotent by marker search first.
    const existing = await this.transport.findComment(msg)
    if (existing) {
      msg.targetCommentId = existing
      msg.state = 'sent'
      msg.attempts += 1
      msg.updatedAt = this.now()
      this.opts.onCommentUpdated?.(msg, existing)
      return true
    }
    const created = await this.transport.createComment(msg)
    msg.targetCommentId = created.commentId
    msg.state = 'sent'
    msg.attempts += 1
    msg.updatedAt = this.now()
    this.opts.onCommentUpdated?.(msg, created.commentId)
    return true
    void base
    void max
  }
}
