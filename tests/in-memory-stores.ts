import type { TmsNdrEvent, WriteJob } from '@/core/types';
import type { NdrIngestStore } from '@/tms/poller';
import { ActiveReattemptExistsError, type WriteQueueStore } from '@/tms/write-queue';

export class InMemoryWriteQueueStore implements WriteQueueStore {
  readonly jobs = new Map<string, WriteJob>();
  readonly tenantKeys = new Map<string, string>();

  setTenantApiKey(tenantId: string, apiKey: string): void {
    this.tenantKeys.set(tenantId, apiKey);
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<WriteJob | null> {
    for (const job of this.jobs.values()) {
      if (job.tenantId === tenantId && job.idempotencyKey === idempotencyKey) {
        return { ...job };
      }
    }
    return null;
  }

  async findActiveReattempt(tenantId: string, ndrId: string): Promise<WriteJob | null> {
    for (const job of this.jobs.values()) {
      if (
        job.tenantId === tenantId &&
        job.ndrId === ndrId &&
        job.action === 'reattempt' &&
        (job.status === 'pending' || job.status === 'in_flight' || job.status === 'succeeded')
      ) {
        return { ...job };
      }
    }
    return null;
  }

  async insertPending(job: Omit<WriteJob, 'createdAt' | 'updatedAt'>): Promise<WriteJob> {
    if (job.action === 'reattempt') {
      const existing = await this.findActiveReattempt(job.tenantId, job.ndrId);
      if (existing) {
        throw new ActiveReattemptExistsError(job.tenantId, job.ndrId, existing.id);
      }
    }
    const now = new Date();
    const full: WriteJob = { ...job, createdAt: now, updatedAt: now };
    this.jobs.set(full.id, full);
    return { ...full };
  }

  async claimJobById(jobId: string, workerId: string): Promise<WriteJob | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'pending') return null;
    job.status = 'in_flight';
    job.attempts += 1;
    job.lockedAt = new Date();
    job.lockedBy = workerId;
    job.updatedAt = new Date();
    return { ...job };
  }

  async claimNextPending(workerId: string, now: Date): Promise<WriteJob | null> {
    for (const job of this.jobs.values()) {
      if (job.status === 'pending' && job.nextAttemptAt.getTime() <= now.getTime()) {
        return this.claimJobById(job.id, workerId);
      }
    }
    return null;
  }

  async markSucceeded(jobId: string, response: unknown): Promise<WriteJob> {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    job.status = 'succeeded';
    job.lastResponse = response;
    job.lastError = null;
    job.lockedAt = null;
    job.lockedBy = null;
    job.updatedAt = new Date();
    return { ...job };
  }

  async markFailed(jobId: string, errorMessage: string): Promise<WriteJob> {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    job.status = 'failed';
    job.lastError = errorMessage;
    job.lockedAt = null;
    job.lockedBy = null;
    job.updatedAt = new Date();
    return { ...job };
  }

  async requeueFailed(jobId: string, nextAttemptAt: Date): Promise<WriteJob | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'failed') return null;
    job.status = 'pending';
    job.nextAttemptAt = nextAttemptAt;
    job.lockedAt = null;
    job.lockedBy = null;
    job.lastError = null;
    job.updatedAt = new Date();
    return { ...job };
  }

  async recoverInFlightJobs(): Promise<number> {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'in_flight') {
        job.status = 'pending';
        job.lockedAt = null;
        job.lockedBy = null;
        job.updatedAt = new Date();
        count++;
      }
    }
    return count;
  }

  async getTenantApiKey(tenantId: string): Promise<string | null> {
    return this.tenantKeys.get(tenantId) ?? null;
  }
}

export class InMemoryNdrIngestStore implements NdrIngestStore {
  readonly seen = new Set<string>();
  readonly events: Array<{ tenantId: string; event: TmsNdrEvent }> = [];

  async ingestNdrEvent(tenantId: string, event: TmsNdrEvent): Promise<'inserted' | 'duplicate'> {
    const key = `${tenantId}:${event.ndr_id}`;
    if (this.seen.has(key)) return 'duplicate';
    this.seen.add(key);
    this.events.push({ tenantId, event });
    return 'inserted';
  }
}
