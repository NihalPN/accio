import crypto from 'node:crypto';
import type { EnqueueWriteInput, WriteExecutionResult } from '@/core/contracts';
import type {
  AddressWritePayload,
  DeliverySlot,
  ReattemptWritePayload,
  TenantContext,
  TmsShipmentResponse,
  TmsWriteAction,
  TmsWritePayload,
  WriteJob,
} from '@/core/types';
import {
  computeIdempotencyKey,
  validateAddressFields,
  validateAndResolveReattemptDate,
  validateSlot,
} from '@/core/validation';
import { TmsApiError, TmsClient } from './client';

export class ActiveReattemptExistsError extends Error {
  readonly tenantId: string;
  readonly ndrId: string;
  readonly existingJobId: string;

  constructor(tenantId: string, ndrId: string, existingJobId: string) {
    super(
      `An active or succeeded re-attempt already exists for tenant=${tenantId} ndr_id=${ndrId} (job=${existingJobId}). Cancel/handle explicitly instead of double-booking.`,
    );
    this.name = 'ActiveReattemptExistsError';
    this.tenantId = tenantId;
    this.ndrId = ndrId;
    this.existingJobId = existingJobId;
  }
}

export class UnserviceablePincodeError extends Error {
  readonly pincode: string;
  readonly valid: boolean;
  readonly serviceable: boolean;

  constructor(pincode: string, valid: boolean, serviceable: boolean) {
    super(`Pincode ${pincode} rejected by TMS (valid=${valid}, serviceable=${serviceable}).`);
    this.name = 'UnserviceablePincodeError';
    this.pincode = pincode;
    this.valid = valid;
    this.serviceable = serviceable;
  }
}

/**
 * Storage contract for the persistent write queue.
 * Production uses PostgresWriteQueueStore; unit tests can use an in-memory store.
 */
export interface WriteQueueStore {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<WriteJob | null>;
  findActiveReattempt(tenantId: string, ndrId: string): Promise<WriteJob | null>;
  insertPending(job: Omit<WriteJob, 'createdAt' | 'updatedAt'>): Promise<WriteJob>;
  claimJobById(jobId: string, workerId: string): Promise<WriteJob | null>;
  claimNextPending(workerId: string, now: Date): Promise<WriteJob | null>;
  markSucceeded(jobId: string, response: unknown): Promise<WriteJob>;
  markFailed(jobId: string, errorMessage: string): Promise<WriteJob>;
  /**
   * Puts a failed job back to pending without changing its idempotency key.
   * Returns null if the job is no longer failed.
   */
  requeueFailed(jobId: string, nextAttemptAt: Date): Promise<WriteJob | null>;
  /**
   * Resets jobs stuck in 'in_flight' back to 'pending' on server restart.
   * Returns the number of recovered jobs.
   */
  recoverInFlightJobs(): Promise<number>;
  getTenantApiKey(tenantId: string): Promise<string | null>;
}

/**
 * Helper to resolve a day_offset (0..3) or YYYY-MM-DD into a validated absolute IST payload
 * before queueing or computing the idempotency key.
 */
export function buildReattemptPayload(
  dateOrOffset: string | number,
  slot: DeliverySlot | string,
  note?: string,
  now: Date = new Date(),
): ReattemptWritePayload {
  const dateRes = validateAndResolveReattemptDate(dateOrOffset, now);
  if (!dateRes.ok) {
    throw new Error(dateRes.message);
  }
  const slotRes = validateSlot(slot);
  if (!slotRes.ok) {
    throw new Error(slotRes.message);
  }
  return {
    date: dateRes.value,
    slot: slotRes.value,
    ...(note ? { note } : {}),
  };
}

/**
 * Checks whether a failed write actually applied on the TMS by inspecting GET /v1/shipments/{awb}.
 */
export function didWriteApplyToShipment(
  action: TmsWriteAction,
  payload: TmsWritePayload,
  shipment: TmsShipmentResponse,
): boolean {
  switch (action) {
    case 'reattempt': {
      const p = payload as ReattemptWritePayload;
      return (
        shipment.next_attempt !== null &&
        shipment.next_attempt.date === p.date &&
        shipment.next_attempt.slot === p.slot
      );
    }
    case 'address': {
      const p = payload as AddressWritePayload;
      return (
        shipment.address.pincode === p.pincode &&
        shipment.address.line1.trim().toLowerCase() === p.line1.trim().toLowerCase()
      );
    }
    case 'payment-mode': {
      return shipment.payment_mode.toUpperCase() === 'PREPAID';
    }
    case 'rto': {
      return shipment.status.toUpperCase().includes('RTO');
    }
    case 'opt-out': {
      return shipment.opted_out === true;
    }
    default:
      return false;
  }
}

const OPT_OUT_QUEUE_ATTEMPTS = 3;
const OPT_OUT_RETRY_DELAY_MS = 15_000;

export interface WriteQueueWorkerOptions {
  workerId?: string;
  now?: () => Date;
}

export class WriteQueueWorker {
  private readonly store: WriteQueueStore;
  private readonly client: TmsClient;
  private readonly workerId: string;
  private readonly now: () => Date;

  constructor(store: WriteQueueStore, client: TmsClient, options: WriteQueueWorkerOptions = {}) {
    this.store = store;
    this.client = client;
    this.workerId = options.workerId ?? `worker-${crypto.randomUUID().slice(0, 8)}`;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Call once on single-server startup to recover jobs left 'in_flight' by a crash/restart.
   */
  async recoverInFlightJobs(): Promise<number> {
    return this.store.recoverInFlightJobs();
  }

  /**
   * Validates and enqueues a TMS write job (idempotent on tenant_id + idempotency_key).
   * Enforces at most one active/succeeded re-attempt per (tenant_id, ndr_id).
   */
  async enqueue(input: EnqueueWriteInput): Promise<WriteJob> {
    const { tenant, ndrId, awb, action, payload } = input;

    // Validate payload at the queue boundary so invalid dates/slots/pincodes never hit the TMS.
    let normalizedPayload: TmsWritePayload = payload;
    if (action === 'reattempt') {
      const p = payload as ReattemptWritePayload;
      const dateRes = validateAndResolveReattemptDate(p.date, this.now());
      if (!dateRes.ok) throw new Error(dateRes.message);
      const slotRes = validateSlot(p.slot);
      if (!slotRes.ok) throw new Error(slotRes.message);
      normalizedPayload = {
        date: dateRes.value,
        slot: slotRes.value,
        ...(p.note ? { note: p.note } : {}),
      };
    } else if (action === 'address') {
      const addrRes = validateAddressFields(payload as AddressWritePayload);
      if (!addrRes.ok) throw new Error(addrRes.message);
      normalizedPayload = addrRes.value;
    }

    const idempotencyKey = computeIdempotencyKey(tenant.tenantId, ndrId, action, normalizedPayload);

    const existingSame = await this.store.findByIdempotencyKey(tenant.tenantId, idempotencyKey);
    if (existingSame) {
      return existingSame;
    }

    if (action === 'reattempt') {
      const existingReattempt = await this.store.findActiveReattempt(tenant.tenantId, ndrId);
      if (existingReattempt) {
        throw new ActiveReattemptExistsError(tenant.tenantId, ndrId, existingReattempt.id);
      }
    }

    return this.store.insertPending({
      id: crypto.randomUUID(),
      tenantId: tenant.tenantId,
      ndrId,
      awb,
      action,
      payload: normalizedPayload,
      idempotencyKey,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: this.now(),
      lockedAt: null,
      lockedBy: null,
      lastError: null,
      lastResponse: null,
    });
  }

  /**
   * Enqueues a write job AND waits until it finishes executing (succeeded or failed).
   * Required for eval hooks, which must return only after all TMS writes complete.
   */
  async enqueueAndWait(input: EnqueueWriteInput): Promise<WriteExecutionResult> {
    const job = await this.enqueue(input);
    if (job.status === 'succeeded') {
      return { job, status: 'succeeded' };
    }
    if (job.status === 'failed') {
      if (input.action !== 'opt-out') {
        return { job, status: 'failed' };
      }
      const retried = await this.retryFailedJob(job, input.tenant);
      return this.requeueOptOutIfNeeded(retried);
    }

    const claimed = await this.store.claimJobById(job.id, this.workerId);
    if (!claimed) {
      // Already claimed or finished by another loop.
      const current = await this.store.findByIdempotencyKey(input.tenant.tenantId, job.idempotencyKey);
      if (current && (current.status === 'succeeded' || current.status === 'failed')) {
        return { job: current, status: current.status };
      }
      throw new Error(`Write job ${job.id} is currently in flight and could not be claimed.`);
    }

    const result = await this.executeClaimedJob(claimed, input.tenant);
    if (input.action !== 'opt-out' || result.status !== 'failed') {
      return result;
    }
    // Same row, same Idempotency-Key. Eval waits for this second attempt.
    const retried = await this.retryFailedJob(result.job, input.tenant);
    return this.requeueOptOutIfNeeded(retried);
  }

  /**
   * Processes one pending job from the queue (used by the background loop on the single Node server).
   */
  async processNext(): Promise<WriteExecutionResult | null> {
    const claimed = await this.store.claimNextPending(this.workerId, this.now());
    if (!claimed) return null;

    const apiKey = await this.store.getTenantApiKey(claimed.tenantId);
    if (!apiKey) {
      const failed = await this.store.markFailed(
        claimed.id,
        `No API key found for tenant=${claimed.tenantId}`,
      );
      return { job: failed, status: 'failed' };
    }

    const result = await this.executeClaimedJob(claimed, { tenantId: claimed.tenantId, apiKey });
    if (claimed.action !== 'opt-out' || result.status !== 'failed') {
      return result;
    }
    return this.requeueOptOutIfNeeded(result);
  }

  /**
   * Re-runs a failed job on the same row so the Idempotency-Key does not change.
   */
  private async retryFailedJob(
    job: WriteJob,
    tenant: TenantContext,
  ): Promise<WriteExecutionResult> {
    const requeued = await this.store.requeueFailed(job.id, this.now());
    if (!requeued) {
      const current = await this.store.findByIdempotencyKey(job.tenantId, job.idempotencyKey);
      if (current?.status === 'succeeded') {
        return { job: current, status: 'succeeded' };
      }
      return { job: current ?? job, status: 'failed' };
    }
    const claimed = await this.store.claimJobById(requeued.id, this.workerId);
    if (!claimed) {
      return { job: requeued, status: 'failed' };
    }
    return this.executeClaimedJob(claimed, tenant);
  }

  private async requeueOptOutIfNeeded(result: WriteExecutionResult): Promise<WriteExecutionResult> {
    if (result.status !== 'failed' || result.job.action !== 'opt-out') {
      return result;
    }
    if (result.job.attempts >= OPT_OUT_QUEUE_ATTEMPTS) {
      return result;
    }
    const pending = await this.store.requeueFailed(
      result.job.id,
      new Date(this.now().getTime() + OPT_OUT_RETRY_DELAY_MS),
    );
    return { job: pending ?? result.job, status: 'failed' };
  }

  private async executeClaimedJob(
    job: WriteJob,
    tenant: TenantContext,
  ): Promise<WriteExecutionResult> {
    // Pre-write pincode serviceability guard for address updates.
    if (job.action === 'address') {
      const addr = job.payload as AddressWritePayload;
      try {
        const pinCheck = await this.client.checkPincode(tenant, addr.pincode);
        if (!pinCheck.valid || !pinCheck.serviceable) {
          const err = new UnserviceablePincodeError(addr.pincode, pinCheck.valid, pinCheck.serviceable);
          const failed = await this.store.markFailed(job.id, err.message);
          return { job: failed, status: 'failed' };
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const failed = await this.store.markFailed(job.id, `Pre-write pincode check failed: ${message}`);
        return { job: failed, status: 'failed' };
      }
    }

    try {
      const res = await this.client.writeOutcome(
        tenant,
        job.awb,
        job.action,
        job.payload,
        job.idempotencyKey,
      );
      const succeeded = await this.store.markSucceeded(job.id, res.body);
      return { job: succeeded, status: 'succeeded' };
    } catch (err) {
      // Rule #7: When write retries run out (or response was lost), read GET /v1/shipments/{awb}
      // to check whether the write actually applied before marking it failed.
      if (err instanceof TmsApiError && err.retryable) {
        try {
          const shipment = await this.client.getShipment(tenant, job.awb);
          if (didWriteApplyToShipment(job.action, job.payload, shipment)) {
            const reconciled = await this.store.markSucceeded(job.id, {
              reconciledFromShipment: true,
              shipmentStatus: shipment.status,
            });
            return { job: reconciled, status: 'succeeded', reconciledFromShipment: true };
          }
        } catch {
          // Fall through to markFailed with the original write error.
        }
      }

      const message = err instanceof Error ? err.message : String(err);
      const failed = await this.store.markFailed(job.id, message);
      return { job: failed, status: 'failed' };
    }
  }
}
