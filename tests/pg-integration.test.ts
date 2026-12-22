import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import {
  PostgresConsoleQueries,
  PostgresConversationRepository,
  PostgresTenantRepository,
  PostgresTimelineRepository,
} from '@/core/db/repositories';
import { PostgresNdrIngestStore } from '@/tms/poller';
import { PostgresWriteQueueStore } from '@/tms/pg-write-queue-store';
import type { TmsNdrEvent } from '@/core/types';
import { computeIdempotencyKey } from '@/core/validation';

const databaseUrl = process.env.DATABASE_URL;
const describeIfDb = databaseUrl ? describe : describe.skip;

describeIfDb('Postgres repositories & write_queue integration', () => {
  const pool = new Pool({ connectionString: databaseUrl });
  const tenantRepo = new PostgresTenantRepository(pool);
  const ndrStore = new PostgresNdrIngestStore(pool);
  const convRepo = new PostgresConversationRepository(pool);
  const timelineRepo = new PostgresTimelineRepository(pool);
  const consoleQueries = new PostgresConsoleQueries(pool);
  const queueStore = new PostgresWriteQueueStore(pool);

  const runSuffix = Date.now().toString(36);
  const tenantA = `it_a_${runSuffix}`;
  const tenantB = `it_b_${runSuffix}`;

  afterAll(async () => {
    await pool.query(`DELETE FROM write_queue WHERE tenant_id = ANY($1)`, [[tenantA, tenantB]]);
    await pool.query(`DELETE FROM timeline_events WHERE tenant_id = ANY($1)`, [[tenantA, tenantB]]);
    await pool.query(`DELETE FROM messages WHERE tenant_id = ANY($1)`, [[tenantA, tenantB]]);
    await pool.query(`DELETE FROM conversations WHERE tenant_id = ANY($1)`, [[tenantA, tenantB]]);
    await pool.query(`DELETE FROM opt_outs WHERE tenant_id = ANY($1)`, [[tenantA, tenantB]]);
    await pool.query(`DELETE FROM ndr_events WHERE tenant_id = ANY($1)`, [[tenantA, tenantB]]);
    await pool.query(`DELETE FROM shipments WHERE tenant_id = ANY($1)`, [[tenantA, tenantB]]);
    await pool.query(`DELETE FROM tenants WHERE id = ANY($1)`, [[tenantA, tenantB]]);
    await pool.end();
  });

  it('persists tenants, NDRs, conversations, timeline, opt-outs, and metrics isolated by tenant', async () => {
    if (!process.env.TENANT_KEY_SECRET) {
      process.env.TENANT_KEY_SECRET = 'integration-test-secret-16-chars';
    }

    await tenantRepo.upsertTenant(tenantA, `key_${tenantA}`, 'Tenant A');
    await tenantRepo.upsertTenant(tenantB, `key_${tenantB}`, 'Tenant B');

    const event: TmsNdrEvent = {
      ndr_id: 'NDR_IT_1',
      awb: 'AWB_IT_1',
      brand: 'Wakefit',
      reason_code: 'CUSTOMER_NOT_REACHABLE',
      courier_remark: 'Switched off',
      attempt_no: 1,
      attempted_at: new Date().toISOString(),
      payment_mode: 'COD',
      cod_amount: 499,
      customer: { name: 'Asha', phone: '9876543210', preferred_language: 'en' },
      address: { line1: '12, MG Road', city: 'Bengaluru', pincode: '560038' },
      items: [{ sku: 'SKU1', name: 'Pillow', qty: 1 }],
    };

    expect(await ndrStore.ingestNdrEvent(tenantA, event)).toBe('inserted');
    expect(await ndrStore.ingestNdrEvent(tenantA, event)).toBe('duplicate');
    expect(await ndrStore.ingestNdrEvent(tenantB, event)).toBe('inserted');

    const convA = await convRepo.getOrCreateByNdr(tenantA, event.ndr_id, event.awb);
    await convRepo.appendMessage({
      tenantId: tenantA,
      conversationId: convA.id,
      sender: 'customer',
      body: 'Please stop messaging me',
      maskedBody: 'Please stop messaging me',
    });
    await convRepo.recordOptOut(tenantA, event.customer.phone, event.awb, event.ndr_id);

    expect(await convRepo.isOptedOut(tenantA, event.customer.phone)).toBe(true);
    expect(await convRepo.isOptedOut(tenantB, event.customer.phone)).toBe(false);

    await convRepo.recordOutcome(
      tenantA,
      convA.id,
      { action: 'reattempt', day_offset: 1, slot: 'morning' },
      2.5,
    );
    await timelineRepo.appendEvent({
      tenantId: tenantA,
      awb: event.awb,
      ndrId: event.ndr_id,
      eventType: 'REATTEMPT_SCHEDULED',
      summary: 'Re-attempt scheduled for morning slot',
    });

    const timeline = await timelineRepo.getShipmentTimeline(tenantA, event.awb);
    expect(timeline.length).toBeGreaterThanOrEqual(2);

    const list = await consoleQueries.listConversations({ tenantId: tenantA, state: 'resolved' });
    expect(list).toHaveLength(1);

    const metrics = await consoleQueries.getMetrics(tenantA);
    expect(metrics.totalNdrs).toBe(1);
    expect(metrics.rescuedCount).toBe(1);
    expect(metrics.costPerRescuedInr).toBe(2.5);

    // Partial unique index enforces single active re-attempt per (tenant_id, ndr_id).
    const key1 = computeIdempotencyKey(tenantA, 'NDR_IT_1', 'reattempt', {
      date: '2026-12-23',
      slot: 'morning',
    });
    const key2 = computeIdempotencyKey(tenantA, 'NDR_IT_1', 'reattempt', {
      date: '2026-12-24',
      slot: 'evening',
    });

    await queueStore.insertPending({
      id: crypto.randomUUID(),
      tenantId: tenantA,
      ndrId: 'NDR_IT_1',
      awb: 'AWB_IT_1',
      action: 'reattempt',
      payload: { date: '2026-12-23', slot: 'morning' },
      idempotencyKey: key1,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: new Date(),
      lockedAt: null,
      lockedBy: null,
      lastError: null,
      lastResponse: null,
    });

    await expect(
      queueStore.insertPending({
        id: crypto.randomUUID(),
        tenantId: tenantA,
        ndrId: 'NDR_IT_1',
        awb: 'AWB_IT_1',
        action: 'reattempt',
        payload: { date: '2026-12-24', slot: 'evening' },
        idempotencyKey: key2,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        lastError: null,
        lastResponse: null,
      }),
    ).rejects.toThrow();

    // Encrypted tenant API key round-trips cleanly.
    expect(await queueStore.getTenantApiKey(tenantA)).toBe(`key_${tenantA}`);
  });
});
