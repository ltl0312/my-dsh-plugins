// packages/tlmemory/src/core/pipeline/trigger.ts
// Progressive warmup (1 -> 2 -> 4 -> minMessages(6) -> steady 0), idle flush (300s),
// and exponential backoff (60s * 2^n, cap 30min).
// Hard constraint: zero cordis / dsh-* / schemastery imports.

export const DEFAULT_MIN_MESSAGES = 6
export const DEFAULT_IDLE_FLUSH_MS = 300_000
export const DEFAULT_BASE_BACKOFF_MS = 60_000
export const DEFAULT_MAX_BACKOFF_MS = 1_800_000

export type TriggerReason = 'warmup' | 'idle' | 'backoff' | 'none'

export interface TriggerDecision {
  trigger: boolean
  reason: TriggerReason
}

export interface TriggerControllerOptions {
  minMessages?: number
  idleFlushMs?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
}

function buildWarmupSchedule(minMessages: number): number[] {
  const min = Math.max(1, Math.trunc(Number.isFinite(minMessages) ? minMessages : DEFAULT_MIN_MESSAGES))
  const stages = [1, 2, 4, min].filter((v, idx, arr) => v <= min && arr.indexOf(v) === idx)
  stages.push(0)
  return stages
}

export class TriggerController {
  private readonly schedule: number[]
  private readonly idleFlushMs: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number

  private stage = 0
  private pendingCount = 0
  private lastMessageAt = 0
  private failureCount = 0
  private backoffMs = 0
  private nextAllowedAtMs = 0

  constructor(opts: TriggerControllerOptions = {}) {
    this.schedule = buildWarmupSchedule(opts.minMessages ?? DEFAULT_MIN_MESSAGES)
    this.idleFlushMs =
      opts.idleFlushMs !== undefined && Number.isFinite(opts.idleFlushMs) && opts.idleFlushMs >= 0
        ? Math.trunc(opts.idleFlushMs)
        : DEFAULT_IDLE_FLUSH_MS
    this.baseBackoffMs =
      opts.baseBackoffMs !== undefined && Number.isFinite(opts.baseBackoffMs) && opts.baseBackoffMs > 0
        ? Math.trunc(opts.baseBackoffMs)
        : DEFAULT_BASE_BACKOFF_MS
    this.maxBackoffMs =
      opts.maxBackoffMs !== undefined && Number.isFinite(opts.maxBackoffMs) && opts.maxBackoffMs >= this.baseBackoffMs
        ? Math.trunc(opts.maxBackoffMs)
        : Math.max(this.baseBackoffMs, DEFAULT_MAX_BACKOFF_MS)
  }

  public getWarmupSchedule(): number[] {
    return this.schedule.slice()
  }

  public currentThreshold(): number {
    return this.schedule[this.stage] ?? 0
  }

  public pending(): number {
    return this.pendingCount
  }

  public currentBackoffMs(): number {
    return this.backoffMs
  }

  public nextAllowedAt(): number {
    return this.nextAllowedAtMs
  }

  public isBackedOff(nowMs = Date.now()): boolean {
    return nowMs < this.nextAllowedAtMs
  }

  public recordMessage(nowMs = Date.now()): number {
    this.pendingCount += 1
    this.lastMessageAt = nowMs
    return this.pendingCount
  }

  public shouldTrigger(nowMs = Date.now()): TriggerDecision {
    if (this.pendingCount <= 0) return { trigger: false, reason: 'none' }
    if (this.isBackedOff(nowMs)) return { trigger: false, reason: 'backoff' }

    const threshold = this.currentThreshold()
    if (threshold > 0 && this.pendingCount >= threshold) {
      return { trigger: true, reason: 'warmup' }
    }
    if (this.lastMessageAt > 0 && nowMs - this.lastMessageAt >= this.idleFlushMs) {
      return { trigger: true, reason: 'idle' }
    }
    return { trigger: false, reason: 'none' }
  }

  /** Marks a distillation cycle successful, clears backoff, and advances the warmup stage. */
  public recordSuccess(_nowMs = Date.now()): void {
    this.pendingCount = 0
    this.lastMessageAt = 0
    this.failureCount = 0
    this.backoffMs = 0
    this.nextAllowedAtMs = 0
    if (this.stage < this.schedule.length - 1) {
      this.stage += 1
    }
  }

  /** Records a failure and schedules exponential backoff (`60s * 2^(n-1)`, capped at `30min`). */
  public recordFailure(nowMs = Date.now()): number {
    this.failureCount += 1
    const rawDelay = this.baseBackoffMs * Math.pow(2, this.failureCount - 1)
    this.backoffMs = Math.min(this.maxBackoffMs, rawDelay)
    this.nextAllowedAtMs = nowMs + this.backoffMs
    return this.backoffMs
  }

  public reset(): void {
    this.stage = 0
    this.pendingCount = 0
    this.lastMessageAt = 0
    this.failureCount = 0
    this.backoffMs = 0
    this.nextAllowedAtMs = 0
  }
}
