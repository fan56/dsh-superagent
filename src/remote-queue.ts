/**
 * Persisted remote-ticket intake queue: default 5 concurrent running worker
 * turns, FIFO ordering, queue-cap circuit breaker and hourly start-rate limit.
 * Chat-sourced tickets never enter this queue.
 */

import type { RemoteQueueState } from './types.ts'

export interface RemoteQueueOptions {
  maxConcurrent?: number
  maxQueue?: number
  maxStartsPerHour?: number
  now?: () => number
}

export type EnqueueCode = 'start' | 'queued' | 'remote_queue_full' | 'duplicate'

export class RemoteTicketQueue {
  private readonly state: RemoteQueueState
  private readonly maxConcurrent: number
  private readonly maxQueue: number
  private readonly maxStartsPerHour: number
  private readonly now: () => number

  constructor(state: RemoteQueueState, opts: RemoteQueueOptions = {}) {
    this.state = state
    if (!Array.isArray(state.queue)) state.queue = []
    if (!Array.isArray(state.running)) state.running = []
    if (!Array.isArray(state.starts)) state.starts = []
    this.maxConcurrent = Math.max(1, Math.floor(opts.maxConcurrent ?? 5))
    this.maxQueue = Math.max(0, Math.floor(opts.maxQueue ?? 50))
    this.maxStartsPerHour = Math.max(0, Math.floor(opts.maxStartsPerHour ?? 30))
    this.now = opts.now ?? (() => Date.now())
  }

  get configuredMaxConcurrent(): number { return this.maxConcurrent }
  get configuredMaxQueue(): number { return this.maxQueue }

  prune(): void {
    const cutoff = this.now() - 3600_000
    this.state.starts = this.state.starts.filter(ts => Number.isFinite(ts) && ts > cutoff)
  }

  runningCount(): number { return this.state.running.length }
  queueLength(): number { return this.state.queue.length }
  isRunning(ticketId: string): boolean { return this.state.running.includes(ticketId) }
  isQueued(ticketId: string): boolean { return this.state.queue.includes(ticketId) }

  /**
   * Admits one remote ticket. Returns `start` when a running slot is free and the
   * hourly rate allows immediate start; `queued` when admitted to the FIFO queue;
   * `remote_queue_full` when the queue limit is reached (caller records filtered).
   */
  enqueue(ticketId: string): EnqueueCode {
    if (this.state.running.includes(ticketId) || this.state.queue.includes(ticketId)) return 'duplicate'
    this.prune()
    if (this.state.running.length < this.maxConcurrent && this.state.queue.length === 0 && this.rateAllows()) {
      this.state.running.push(ticketId)
      this.state.starts.push(this.now())
      return 'start'
    }
    if (this.state.queue.length >= this.maxQueue) return 'remote_queue_full'
    this.state.queue.push(ticketId)
    return 'queued'
  }

  /** True when a brand-new remote ticket may be admitted (start now or fit in the queue). */
  admitsNew(): boolean {
    this.prune()
    if (this.state.running.length < this.maxConcurrent && this.state.queue.length === 0 && this.rateAllows()) return true
    return this.state.queue.length < this.maxQueue
  }

  rateAllows(): boolean {
    if (this.maxStartsPerHour === 0) return true
    this.prune()
    return this.state.starts.length < this.maxStartsPerHour
  }

  /** Releases a running slot (turn ended: idle / ask_user / ready / failed / ended). */
  release(ticketId: string): boolean {
    const idx = this.state.running.indexOf(ticketId)
    if (idx < 0) return false
    this.state.running.splice(idx, 1)
    return true
  }

  /** Removes a ticket from the queue (manual removal / end). */
  remove(ticketId: string): boolean {
    const idx = this.state.queue.indexOf(ticketId)
    if (idx < 0) return false
    this.state.queue.splice(idx, 1)
    return true
  }

  /** Puts a ticket back at the front of the queue (retry after a failed/slot-blocked start) without taking a running slot. */
  requeueFront(ticketId: string): boolean {
    if (this.state.running.includes(ticketId) || this.state.queue.includes(ticketId)) return false
    if (this.state.queue.length >= this.maxQueue) return false
    this.state.queue.unshift(ticketId)
    return true
  }

  /** Moves a queued ticket to the front (panel "立即执行 / 提前"). */
  promote(ticketId: string): boolean {
    const idx = this.state.queue.indexOf(ticketId)
    if (idx < 0) return false
    if (idx > 0) {
      this.state.queue.splice(idx, 1)
      this.state.queue.unshift(ticketId)
    }
    return true
  }

  /**
   * Pops up to `maxConcurrent - running` queued tickets that may start now.
   * Blocked by the hourly rate limit (returns empty and sets `rateLimited`).
   */
  drain(): string[] {
    this.prune()
    const started: string[] = []
    while (this.state.queue.length > 0 && this.state.running.length < this.maxConcurrent) {
      if (!this.rateAllows()) {
        this.state.drainedAt = this.now()
        return started
      }
      const next = this.state.queue.shift()!
      this.state.running.push(next)
      this.state.starts.push(this.now())
      started.push(next)
    }
    this.state.drainedAt = this.now()
    return started
  }

  /** Reconciles persisted running tickets against the set that still has an active worker turn. */
  reconcile(activeTicketIds: readonly string[]): string[] {
    const active = new Set(activeTicketIds)
    this.state.running = this.state.running.filter(id => active.has(id))
    this.state.queue = this.state.queue.filter(id => !this.state.running.includes(id))
    return [...this.state.running]
  }

  snapshot(): RemoteQueueState {
    this.prune()
    return {
      queue: [...this.state.queue],
      running: [...this.state.running],
      starts: [...this.state.starts],
      ...(this.state.drainedAt ? { drainedAt: this.state.drainedAt } : {}),
      ...(this.state.rateLimitNotifiedAt ? { rateLimitNotifiedAt: this.state.rateLimitNotifiedAt } : {}),
    }
  }
}
