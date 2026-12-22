export type RequestPriority = 'write' | 'poll';

export interface RateLimiterOptions {
  /** Max requests allowed per window per tenant. Defaults to 30. */
  maxRequests?: number;
  /** Sliding window duration in ms. Defaults to 60_000 (1 minute). */
  windowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface QueuedWaiter {
  resolve: () => void;
  enqueuedAt: number;
}

interface TenantBucket {
  timestamps: number[];
  pausedUntil: number;
  writeQueue: QueuedWaiter[];
  pollQueue: QueuedWaiter[];
  draining: boolean;
}

/**
 * Per-tenant sliding-window rate limiter with strict priority lanes.
 * Requests with priority 'write' always dequeue ahead of 'poll'.
 */
export class TenantRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly buckets = new Map<string, TenantBucket>();

  constructor(options: RateLimiterOptions = {}) {
    this.maxRequests = options.maxRequests ?? 30;
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private getBucket(tenantId: string): TenantBucket {
    let bucket = this.buckets.get(tenantId);
    if (!bucket) {
      bucket = {
        timestamps: [],
        pausedUntil: 0,
        writeQueue: [],
        pollQueue: [],
        draining: false,
      };
      this.buckets.set(tenantId, bucket);
    }
    return bucket;
  }

  /**
   * Pauses outgoing requests for a specific tenant (e.g. when a 429 Retry-After arrives).
   */
  pauseFor(tenantId: string, delayMs: number): void {
    if (delayMs <= 0) return;
    const bucket = this.getBucket(tenantId);
    const target = this.now() + delayMs;
    if (target > bucket.pausedUntil) {
      bucket.pausedUntil = target;
    }
  }

  /**
   * Acquires a single request slot for the given tenant and priority lane.
   */
  acquire(tenantId: string, priority: RequestPriority): Promise<void> {
    const bucket = this.getBucket(tenantId);
    return new Promise<void>((resolve) => {
      const waiter: QueuedWaiter = { resolve, enqueuedAt: this.now() };
      if (priority === 'write') {
        bucket.writeQueue.push(waiter);
      } else {
        bucket.pollQueue.push(waiter);
      }
      if (!bucket.draining) {
        void this.drain(bucket);
      }
    });
  }

  getQueueDepth(tenantId: string): { write: number; poll: number } {
    const bucket = this.buckets.get(tenantId);
    if (!bucket) return { write: 0, poll: 0 };
    return { write: bucket.writeQueue.length, poll: bucket.pollQueue.length };
  }

  private async drain(bucket: TenantBucket): Promise<void> {
    bucket.draining = true;
    try {
      while (bucket.writeQueue.length > 0 || bucket.pollQueue.length > 0) {
        const current = this.now();

        if (current < bucket.pausedUntil) {
          await this.sleep(bucket.pausedUntil - current);
          continue;
        }

        // Prune timestamps outside the sliding window.
        const cutoff = current - this.windowMs;
        while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
          bucket.timestamps.shift();
        }

        if (bucket.timestamps.length >= this.maxRequests) {
          const waitMs = Math.max(1, bucket.timestamps[0] + this.windowMs - current);
          await this.sleep(waitMs);
          continue;
        }

        // Always prioritize write lane ahead of poll lane.
        const next = bucket.writeQueue.shift() ?? bucket.pollQueue.shift();
        if (!next) break;
        bucket.timestamps.push(this.now());
        next.resolve();
      }
    } finally {
      bucket.draining = false;
    }
  }
}
