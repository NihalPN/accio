import { describe, expect, it } from 'vitest';
import type { TenantContext, TmsNdrEvent } from '@/core/types';
import { TmsClient } from '@/tms/client';
import { NdrPoller } from '@/tms/poller';
import { TenantRateLimiter } from '@/tms/rate-limiter';
import {
  ActiveReattemptExistsError,
  buildReattemptPayload,
  WriteQueueWorker,
} from '@/tms/write-queue';
import { FakeTms } from './fake-tms';
import { InMemoryNdrIngestStore, InMemoryWriteQueueStore } from './in-memory-stores';

function makeNdr(id: string, awb: string, phone = '9167021521'): TmsNdrEvent {
  return {
    ndr_id: id,
    awb,
    brand: 'Wakefit',
    reason_code: 'CUSTOMER_NOT_REACHABLE',
    courier_remark: 'Phone switched off',
    attempt_no: 1,
    attempted_at: '2026-12-22T09:00:00.000Z',
    payment_mode: 'COD',
    cod_amount: 499,
    customer: { name: 'Test User', phone, preferred_language: 'en' },
    address: { line1: '108, Civil Lines', city: 'Mumbai', pincode: '400013' },
    items: [{ sku: 'SKU1', name: 'Kurta', qty: 1 }],
  };
}

const tuesdayIst = new Date('2026-12-22T10:00:00+05:30');
const tenantA: TenantContext = { tenantId: 't_alpha', apiKey: 'key_alpha_secret' };
const tenantB: TenantContext = { tenantId: 't_beta', apiKey: 'key_beta_secret' };

describe('TMS client, write queue, poller, and multi-tenant isolation', () => {
  it('handles lost write response by retrying with the same Idempotency-Key without double-booking', async () => {
    const fake = new FakeTms();
    fake.seedTenant(tenantA.apiKey, [makeNdr('NDR1', 'AWB1')]);
    fake.queueFault({ kind: 'lost_after_apply', matchPath: '/reattempt' });

    const client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fake.fetch,
      sleep: async () => {},
      baseBackoffMs: 1,
      maxRetries: 2,
    });
    const store = new InMemoryWriteQueueStore();
    store.setTenantApiKey(tenantA.tenantId, tenantA.apiKey);
    const worker = new WriteQueueWorker(store, client, { now: () => tuesdayIst });

    const payload = buildReattemptPayload(1, 'morning', 'Customer confirmed', tuesdayIst);
    const result = await worker.enqueueAndWait({
      tenant: tenantA,
      ndrId: 'NDR1',
      awb: 'AWB1',
      action: 'reattempt',
      payload,
    });

    expect(result.status).toBe('succeeded');
    expect(fake.getTenant(tenantA.apiKey).appliedWrites).toHaveLength(1);
    const writeLogs = fake.requestLog.filter((r) => r.method === 'POST');
    expect(writeLogs).toHaveLength(2);
    expect(writeLogs[0].idempotencyKey).toBeTruthy();
    expect(writeLogs[0].idempotencyKey).toBe(writeLogs[1].idempotencyKey);
  });

  it('reconciles via GET /v1/shipments/{awb} when write retries run out after server applied', async () => {
    const fake = new FakeTms();
    fake.seedTenant(tenantA.apiKey, [makeNdr('NDR1', 'AWB1')]);
    fake.queueFault({ kind: 'lost_after_apply', matchPath: '/reattempt' });

    const client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fake.fetch,
      sleep: async () => {},
      maxRetries: 0, // force retries to run out immediately
    });
    const store = new InMemoryWriteQueueStore();
    const worker = new WriteQueueWorker(store, client, { now: () => tuesdayIst });

    const payload = buildReattemptPayload(1, 'afternoon', undefined, tuesdayIst);
    const result = await worker.enqueueAndWait({
      tenant: tenantA,
      ndrId: 'NDR1',
      awb: 'AWB1',
      action: 'reattempt',
      payload,
    });

    expect(result.status).toBe('succeeded');
    expect(result.reconciledFromShipment).toBe(true);
    expect(fake.requestLog.some((r) => r.method === 'GET' && r.path.includes('/v1/shipments/AWB1'))).toBe(true);
  });

  it('deduplicates duplicate NDR events across paginated polls', async () => {
    const fake = new FakeTms();
    const ndr1 = makeNdr('NDR1', 'AWB1');
    const ndr2 = makeNdr('NDR2', 'AWB2');
    fake.seedTenant(tenantA.apiKey, [ndr1, ndr2]);

    const client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fake.fetch,
      sleep: async () => {},
    });
    const ingestStore = new InMemoryNdrIngestStore();
    const poller = new NdrPoller(client, ingestStore);

    const first = await poller.pollTenant(tenantA, 1);
    expect(first).toEqual({
      tenantId: tenantA.tenantId,
      fetchedCount: 2,
      insertedCount: 2,
      duplicateCount: 0,
    });

    const second = await poller.pollTenant(tenantA, 1);
    expect(second).toEqual({
      tenantId: tenantA.tenantId,
      fetchedCount: 2,
      insertedCount: 0,
      duplicateCount: 2,
    });
  });

  it('honours 429 Retry-After and retries 500 with backoff', async () => {
    const fake = new FakeTms();
    fake.seedTenant(tenantA.apiKey, [makeNdr('NDR1', 'AWB1')]);
    fake.queueFault({ kind: '429', retryAfterSeconds: 2, matchPath: '/v1/shipments/AWB1' });
    fake.queueFault({ kind: '500', matchPath: '/v1/shipments/AWB1' });

    const sleeps: number[] = [];
    const client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fake.fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      baseBackoffMs: 100,
      random: () => 0,
      maxRetries: 3,
    });

    const ship = await client.getShipment(tenantA, 'AWB1');
    expect(ship.awb).toBe('AWB1');
    expect(sleeps.some((ms) => ms >= 2000)).toBe(true);
    expect(sleeps.some((ms) => ms >= 100 && ms < 2000)).toBe(true);
  });

  it('prioritizes write-backs ahead of polling in the rate limiter', async () => {
    const order: string[] = [];
    let currentTime = 0;
    const limiter = new TenantRateLimiter({
      maxRequests: 1,
      windowMs: 1_000,
      now: () => currentTime,
      sleep: async () => {
        currentTime += 1_000;
      },
    });

    // Consume the single slot in the current window.
    await limiter.acquire(tenantA.tenantId, 'poll');
    order.push('initial');

    const pollWait = limiter.acquire(tenantA.tenantId, 'poll').then(() => order.push('poll'));
    const writeWait = limiter.acquire(tenantA.tenantId, 'write').then(() => order.push('write'));

    await Promise.all([pollWait, writeWait]);
    expect(order).toEqual(['initial', 'write', 'poll']);
  });

  it('isolates two tenants sharing the same customer phone and NDR IDs', async () => {
    const fake = new FakeTms();
    fake.seedTenant(tenantA.apiKey, [makeNdr('NDR_SHARED', 'AWB_SHARED', '9999900000')]);
    fake.seedTenant(tenantB.apiKey, [makeNdr('NDR_SHARED', 'AWB_SHARED', '9999900000')]);

    const client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fake.fetch,
      sleep: async () => {},
    });
    const store = new InMemoryWriteQueueStore();
    const ingestStore = new InMemoryNdrIngestStore();
    const poller = new NdrPoller(client, ingestStore);
    const worker = new WriteQueueWorker(store, client, { now: () => tuesdayIst });

    // Same NDR ID polled into two tenants -> both inserted.
    expect((await poller.pollTenant(tenantA)).insertedCount).toBe(1);
    expect((await poller.pollTenant(tenantB)).insertedCount).toBe(1);

    // Tenant A opts out the customer.
    const optOutA = await worker.enqueueAndWait({
      tenant: tenantA,
      ndrId: 'NDR_SHARED',
      awb: 'AWB_SHARED',
      action: 'opt-out',
      payload: {},
    });
    expect(optOutA.status).toBe('succeeded');
    expect(fake.getTenant(tenantA.apiKey).shipments.get('AWB_SHARED')?.opted_out).toBe(true);
    expect(fake.getTenant(tenantB.apiKey).shipments.get('AWB_SHARED')?.opted_out).toBe(false);

    // Tenant B can independently schedule a reattempt for the same NDR ID.
    const reattemptB = await worker.enqueueAndWait({
      tenant: tenantB,
      ndrId: 'NDR_SHARED',
      awb: 'AWB_SHARED',
      action: 'reattempt',
      payload: buildReattemptPayload(1, 'morning', undefined, tuesdayIst),
    });
    expect(reattemptB.status).toBe('succeeded');
    expect(fake.getTenant(tenantB.apiKey).shipments.get('AWB_SHARED')?.status).toBe('REATTEMPT_SCHEDULED');
  });

  it('rejects a second active re-attempt for the same NDR with a changed date', async () => {
    const fake = new FakeTms();
    fake.seedTenant(tenantA.apiKey, [makeNdr('NDR1', 'AWB1')]);
    const client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fake.fetch,
      sleep: async () => {},
    });
    const store = new InMemoryWriteQueueStore();
    const worker = new WriteQueueWorker(store, client, { now: () => tuesdayIst });

    await worker.enqueue({
      tenant: tenantA,
      ndrId: 'NDR1',
      awb: 'AWB1',
      action: 'reattempt',
      payload: buildReattemptPayload(1, 'morning', undefined, tuesdayIst),
    });

    await expect(
      worker.enqueue({
        tenant: tenantA,
        ndrId: 'NDR1',
        awb: 'AWB1',
        action: 'reattempt',
        payload: buildReattemptPayload(2, 'evening', undefined, tuesdayIst),
      }),
    ).rejects.toBeInstanceOf(ActiveReattemptExistsError);
  });

  it('rejects address writes when pre-write pincode check is unserviceable', async () => {
    const fake = new FakeTms();
    fake.seedTenant(tenantA.apiKey, [makeNdr('NDR1', 'AWB1')]);
    const client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fake.fetch,
      sleep: async () => {},
    });
    const store = new InMemoryWriteQueueStore();
    const worker = new WriteQueueWorker(store, client, { now: () => tuesdayIst });

    const res = await worker.enqueueAndWait({
      tenant: tenantA,
      ndrId: 'NDR1',
      awb: 'AWB1',
      action: 'address',
      payload: {
        line1: 'Flat 12, Green Park',
        landmark: 'Metro Gate',
        city: 'Delhi',
        pincode: '999999', // valid format, unserviceable
      },
    });

    expect(res.status).toBe('failed');
    expect(fake.getTenant(tenantA.apiKey).appliedWrites).toHaveLength(0);
  });

  it('recovers in_flight jobs after a server restart and finishes them', async () => {
    const fake = new FakeTms();
    fake.seedTenant(tenantA.apiKey, [makeNdr('NDR1', 'AWB1')]);
    const client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fake.fetch,
      sleep: async () => {},
    });
    const store = new InMemoryWriteQueueStore();
    store.setTenantApiKey(tenantA.tenantId, tenantA.apiKey);
    const worker = new WriteQueueWorker(store, client, { now: () => tuesdayIst });

    const job = await worker.enqueue({
      tenant: tenantA,
      ndrId: 'NDR1',
      awb: 'AWB1',
      action: 'payment-mode',
      payload: { mode: 'prepaid' },
    });

    // Simulate process crash mid-flight.
    const claimed = await store.claimJobById(job.id, 'crashed-worker');
    expect(claimed?.status).toBe('in_flight');

    // Restart: recover stuck in_flight jobs back to pending.
    const recoveredCount = await worker.recoverInFlightJobs();
    expect(recoveredCount).toBe(1);

    // Worker picks up and completes the recovered job.
    const result = await worker.processNext();
    expect(result?.status).toBe('succeeded');
    expect(fake.getTenant(tenantA.apiKey).shipments.get('AWB1')?.payment_mode).toBe('PREPAID');
  });

  it('retries a failed write in the background on the same key and does not report success early', async () => {
    const fake = new FakeTms();
    fake.seedTenant(tenantA.apiKey, [makeNdr('NDR1', 'AWB1'), makeNdr('NDR2', 'AWB2', '9000000002')]);
    fake.queueFault({ kind: '500', matchPath: '/opt-out' });

    const client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fake.fetch,
      sleep: async () => {},
      maxRetries: 0,
    });
    const store = new InMemoryWriteQueueStore();
    store.setTenantApiKey(tenantA.tenantId, tenantA.apiKey);
    let now = tuesdayIst;
    const worker = new WriteQueueWorker(store, client, { now: () => now });

    const first = await worker.enqueueAndWait({
      tenant: tenantA,
      ndrId: 'NDR1',
      awb: 'AWB1',
      action: 'opt-out',
      payload: {},
    });

    expect(first.status).toBe('failed');
    expect(first.job.status).toBe('pending');
    expect(fake.getTenant(tenantA.apiKey).shipments.get('AWB1')?.opted_out).toBe(false);

    now = new Date(tuesdayIst.getTime() + 20_000);
    const retried = await worker.processNext();
    const writes = fake.requestLog.filter((r) => r.method === 'POST' && r.path.includes('/opt-out'));
    expect(retried?.status).toBe('succeeded');
    expect(writes).toHaveLength(2);
    expect(writes[0].idempotencyKey).toBe(writes[1].idempotencyKey);
    expect(fake.getTenant(tenantA.apiKey).shipments.get('AWB1')?.opted_out).toBe(true);

    fake.queueFault({ kind: '500', matchPath: '/reattempt' });
    const date = '2026-12-23';
    const failedReattempt = await worker.enqueueAndWait({
      tenant: tenantA,
      ndrId: 'NDR2',
      awb: 'AWB2',
      action: 'reattempt',
      payload: { date, slot: 'morning' },
    });
    expect(failedReattempt.status).toBe('failed');
    fake.getTenant(tenantA.apiKey).shipments.get('AWB2')!.next_attempt = { date, slot: 'morning' };
    const postsBefore = fake.requestLog.filter((r) => r.method === 'POST' && r.path.includes('/reattempt')).length;
    now = new Date(now.getTime() + 20_000);
    const reconciled = await worker.processNext();
    const postsAfter = fake.requestLog.filter((r) => r.method === 'POST' && r.path.includes('/reattempt')).length;
    expect(reconciled?.status).toBe('succeeded');
    expect(reconciled?.reconciledFromShipment).toBe(true);
    expect(postsAfter).toBe(postsBefore);
  });
});
