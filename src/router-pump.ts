/**
 * Persistent asynchronous Router pump.
 *
 * - Requests enter `routingStatus: 'queued'` and are returned to callers immediately.
 * - One batch is sent to the Router at a time; queued requests for the same source
 *   thread are merged into one batch.
 * - While a batch is outstanding (requests still `routing`) the pump does not steer
 *   the Router session again, so batches never interleave.
 * - On restart, `routing` requests without a disposition are reset to `queued`.
 */

import type { SuperAgentStateData, UserRequestCard } from './types.ts'

export interface RouterPumpOptions {
  /** Resolve `false` to defer the batch (kept queued, retried later) without failing it. */
  sendBatch: (batch: UserRequestCard[]) => Promise<boolean | void>
  now?: () => number
  onError?: (request: UserRequestCard, error: Error) => void
}

export interface RouterPumpStep {
  action: 'idle' | 'busy' | 'sent' | 'deferred' | 'failed'
  requestIds: string[]
}

export function sourceThreadKey(req: UserRequestCard): string {
  const t = req.sourceTrigger
  if (!t) return `chat:${req.id}`
  return `${t.provider}:${t.repo.toLowerCase()}#${t.number}:${t.isPr ? 'pr' : 'issue'}`
}

export class RouterPump {
  private readonly data: SuperAgentStateData
  private readonly opts: RouterPumpOptions
  private sending = false
  private batchSeq = 0
  private deferredUntil = new Map<string, number>()

  constructor(data: SuperAgentStateData, opts: RouterPumpOptions) {
    this.data = data
    this.opts = opts
  }

  private now(): number { return this.opts.now ? this.opts.now() : Date.now() }

  /** Resets interrupted routing work back to the queue (startup/rotation recovery). */
  recover(): number {
    this.deferredUntil.clear()
    let count = 0
    for (const req of this.data.requests) {
      if (req.routingStatus === 'routing' && req.disposition !== 'ticket' && req.disposition !== 'attached') {
        req.routingStatus = 'queued'
        req.state = 'queued'
        req.routingBatchId = undefined
        req.routingAttempts = (req.routingAttempts ?? 0) + 1
        req.updatedAt = this.now()
        count++
      }
    }
    return count
  }

  pending(): UserRequestCard[] {
    return this.data.requests.filter(r =>
      r.routingStatus === 'queued'
      && r.state !== 'cancelled'
      && r.state !== 'clarifying'
      && r.state !== 'done'
      && !this.isDeferred(r),
    )
  }

  /** Delays a queued request (retry backoff) without dropping it. */
  defer(requestId: string, until: number): void {
    this.deferredUntil.set(requestId, until)
  }

  private isDeferred(req: UserRequestCard): boolean {
    const until = this.deferredUntil.get(req.id)
    if (until === undefined) return false
    if (this.now() < until) return true
    this.deferredUntil.delete(req.id)
    return false
  }

  inflight(): UserRequestCard[] {
    return this.data.requests.filter(r => r.routingStatus === 'routing')
  }

  /** Marks one request resolved by a Router tool; when the batch empties the pump can send the next batch. */
  markResolved(requestId: string, status: 'dispatched' | 'attached' | 'ignored' | 'failed', note?: string): void {
    const req = this.data.requests.find(r => r.id === requestId)
    if (!req) return
    this.deferredUntil.delete(requestId)
    req.routingStatus = status
    req.updatedAt = this.now()
    if (note) req.routerNote = note
  }

  private takeBatch(): UserRequestCard[] {
    const queued = this.pending()
    if (queued.length === 0) return []
    const first = queued[0]
    const key = sourceThreadKey(first)
    if (key.startsWith('chat:')) return [first]
    const batch = [first]
    for (const req of queued.slice(1)) {
      if (sourceThreadKey(req) === key) batch.push(req)
    }
    return batch
  }

  /** Sends at most one batch. Returns what happened. */
  async step(): Promise<RouterPumpStep> {
    if (this.sending) return { action: 'busy', requestIds: [] }
    if (this.inflight().length > 0) return { action: 'busy', requestIds: [] }
    const batch = this.takeBatch()
    if (batch.length === 0) return { action: 'idle', requestIds: [] }
    const batchId = `rb_${this.now()}_${++this.batchSeq}`
    for (const req of batch) {
      req.routingStatus = 'routing'
      req.state = 'routing'
      req.routingBatchId = batchId
      req.routingAttempts = (req.routingAttempts ?? 0) + 1
      req.updatedAt = this.now()
    }
    this.sending = true
    try {
      const delivered = await this.opts.sendBatch(batch)
      if (delivered === false) {
        for (const req of batch) {
          req.routingStatus = 'queued'
          req.state = 'queued'
          req.updatedAt = this.now()
        }
        return { action: 'deferred', requestIds: batch.map(r => r.id) }
      }
      return { action: 'sent', requestIds: batch.map(r => r.id) }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      for (const req of batch) {
        req.routingStatus = 'failed'
        req.state = 'failed'
        req.error = error.message
        req.updatedAt = this.now()
        this.opts.onError?.(req, error)
      }
      return { action: 'failed', requestIds: batch.map(r => r.id) }
    } finally {
      this.sending = false
    }
  }

  /** Sends queued batches until the Router is busy or the queue is empty. */
  async drain(maxBatches = 20): Promise<RouterPumpStep[]> {
    const results: RouterPumpStep[] = []
    for (let i = 0; i < maxBatches; i++) {
      const res = await this.step()
      results.push(res)
      if (res.action !== 'sent') break
    }
    return results
  }
}
