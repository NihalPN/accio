import type { Pool } from 'pg';
import { decryptApiKey } from '@/core/crypto';
import type { WriteJob } from '@/core/types';
import type { WriteQueueStore } from './write-queue';

function mapRowToWriteJob(row: Record<string, unknown>): WriteJob {
  return {
    id: row.id as string,
    tenantId: row.tenant_id as string,
    ndrId: row.ndr_id as string,
    awb: row.awb as string,
    action: row.action as WriteJob['action'],
    payload: row.payload as WriteJob['payload'],
    idempotencyKey: row.idempotency_key as string,
    status: row.status as WriteJob['status'],
    attempts: Number(row.attempts),
    nextAttemptAt: new Date(row.next_attempt_at as string | Date),
    lockedAt: row.locked_at ? new Date(row.locked_at as string | Date) : null,
    lockedBy: (row.locked_by as string | null) ?? null,
    lastError: (row.last_error as string | null) ?? null,
    lastResponse: row.last_response ?? null,
    createdAt: new Date(row.created_at as string | Date),
    updatedAt: new Date(row.updated_at as string | Date),
  };
}

export class PostgresWriteQueueStore implements WriteQueueStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<WriteJob | null> {
    const res = await this.pool.query(
      `SELECT * FROM write_queue WHERE tenant_id = $1 AND idempotency_key = $2 LIMIT 1`,
      [tenantId, idempotencyKey],
    );
    return res.rows[0] ? mapRowToWriteJob(res.rows[0]) : null;
  }

  async findActiveReattempt(tenantId: string, ndrId: string): Promise<WriteJob | null> {
    const res = await this.pool.query(
      `SELECT * FROM write_queue
       WHERE tenant_id = $1 AND ndr_id = $2
         AND action = 'reattempt'
         AND status IN ('pending', 'in_flight', 'succeeded')
       LIMIT 1`,
      [tenantId, ndrId],
    );
    return res.rows[0] ? mapRowToWriteJob(res.rows[0]) : null;
  }

  async insertPending(job: Omit<WriteJob, 'createdAt' | 'updatedAt'>): Promise<WriteJob> {
    const res = await this.pool.query(
      `INSERT INTO write_queue (
         id, tenant_id, ndr_id, awb, action, payload, idempotency_key,
         status, attempts, next_attempt_at, locked_at, locked_by, last_error, last_response
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING *`,
      [
        job.id,
        job.tenantId,
        job.ndrId,
        job.awb,
        job.action,
        JSON.stringify(job.payload),
        job.idempotencyKey,
        job.status,
        job.attempts,
        job.nextAttemptAt,
        job.lockedAt,
        job.lockedBy,
        job.lastError,
        job.lastResponse ? JSON.stringify(job.lastResponse) : null,
      ],
    );
    return mapRowToWriteJob(res.rows[0]);
  }

  async claimJobById(jobId: string, workerId: string): Promise<WriteJob | null> {
    const res = await this.pool.query(
      `UPDATE write_queue
       SET status = 'in_flight',
           attempts = attempts + 1,
           locked_at = NOW(),
           locked_by = $2,
           updated_at = NOW()
       WHERE id = $1 AND status = 'pending'
       RETURNING *`,
      [jobId, workerId],
    );
    return res.rows[0] ? mapRowToWriteJob(res.rows[0]) : null;
  }

  async claimNextPending(workerId: string, now: Date): Promise<WriteJob | null> {
    const res = await this.pool.query(
      `WITH next_job AS (
         SELECT id FROM write_queue
         WHERE status = 'pending' AND next_attempt_at <= $2
         ORDER BY created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE write_queue w
       SET status = 'in_flight',
           attempts = attempts + 1,
           locked_at = NOW(),
           locked_by = $1,
           updated_at = NOW()
       FROM next_job
       WHERE w.id = next_job.id
       RETURNING w.*`,
      [workerId, now],
    );
    return res.rows[0] ? mapRowToWriteJob(res.rows[0]) : null;
  }

  async markSucceeded(jobId: string, response: unknown): Promise<WriteJob> {
    const res = await this.pool.query(
      `UPDATE write_queue
       SET status = 'succeeded',
           last_response = $2,
           last_error = NULL,
           locked_at = NULL,
           locked_by = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [jobId, JSON.stringify(response ?? null)],
    );
    return mapRowToWriteJob(res.rows[0]);
  }

  async markFailed(jobId: string, errorMessage: string): Promise<WriteJob> {
    const res = await this.pool.query(
      `UPDATE write_queue
       SET status = 'failed',
           last_error = $2,
           locked_at = NULL,
           locked_by = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [jobId, errorMessage],
    );
    return mapRowToWriteJob(res.rows[0]);
  }

  async requeueFailed(jobId: string, nextAttemptAt: Date): Promise<WriteJob | null> {
    const res = await this.pool.query(
      `UPDATE write_queue
       SET status = 'pending',
           next_attempt_at = $2,
           locked_at = NULL,
           locked_by = NULL,
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $1 AND status = 'failed'
       RETURNING *`,
      [jobId, nextAttemptAt],
    );
    return res.rows[0] ? mapRowToWriteJob(res.rows[0]) : null;
  }

  async recoverInFlightJobs(): Promise<number> {
    const res = await this.pool.query(
      `UPDATE write_queue
       SET status = 'pending',
           locked_at = NULL,
           locked_by = NULL,
           updated_at = NOW()
       WHERE status = 'in_flight'`,
    );
    return res.rowCount ?? 0;
  }

  async getTenantApiKey(tenantId: string): Promise<string | null> {
    const res = await this.pool.query(
      `SELECT api_key_encrypted FROM tenants WHERE id = $1 LIMIT 1`,
      [tenantId],
    );
    if (!res.rows[0]) return null;
    return decryptApiKey(res.rows[0].api_key_encrypted as string);
  }
}
