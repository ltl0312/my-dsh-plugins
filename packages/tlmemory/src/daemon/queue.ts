// packages/tlmemory/src/daemon/queue.ts
// Serial FIFO async task queue for write-heavy daemon jobs (retain, reindex, consolidate, compact).

export interface QueueStats {
  running: boolean
  activeLabel: string | null
  pending: number
  completed: number
  failed: number
}

export class QueueOverflowError extends Error {
  constructor(maxPending: number) {
    super(`Daemon task queue is full (maxPending=${maxPending})`)
    this.name = 'QueueOverflowError'
  }
}

interface QueuedTask {
  label: string
  run: () => Promise<void>
}

export class SerialTaskQueue {
  private readonly items: QueuedTask[] = []
  private readonly maxPending: number
  private running = false
  private currentLabel: string | null = null
  private completed = 0
  private failed = 0
  private drainWaiters: Array<() => void> = []

  constructor(options: { maxPending?: number } = {}) {
    this.maxPending =
      typeof options.maxPending === 'number' && options.maxPending > 0
        ? Math.trunc(options.maxPending)
        : 64
  }

  public enqueue<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
    if (this.items.length >= this.maxPending) {
      return Promise.reject(new QueueOverflowError(this.maxPending))
    }
    return new Promise<T>((resolve, reject) => {
      this.items.push({
        label,
        run: async () => {
          try {
            const value = await fn()
            this.completed += 1
            resolve(value)
          } catch (err) {
            this.failed += 1
            reject(err)
          }
        },
      })
      this.pump()
    })
  }

  public pending(): number {
    return this.items.length
  }

  public isBusy(): boolean {
    return this.running
  }

  public activeLabel(): string | null {
    return this.currentLabel
  }

  public stats(): QueueStats {
    return {
      running: this.running,
      activeLabel: this.currentLabel,
      pending: this.items.length,
      completed: this.completed,
      failed: this.failed,
    }
  }

  public drain(): Promise<void> {
    if (!this.running && this.items.length === 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve)
    })
  }

  private pump(): void {
    if (this.running) return
    const next = this.items.shift()
    if (!next) {
      this.currentLabel = null
      const waiters = this.drainWaiters.splice(0)
      for (const resolve of waiters) resolve()
      return
    }
    this.running = true
    this.currentLabel = next.label
    void next.run().finally(() => {
      this.running = false
      this.currentLabel = null
      this.pump()
    })
  }
}
