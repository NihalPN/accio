import crypto from 'node:crypto';
import type { Pool } from 'pg';
import type { TenantContext, TmsNdrEvent } from '@/core/types';
import { TmsClient } from './client';

export interface PollIngestSummary {
  tenantId: string;
  fetchedCount: number;
  insertedCount: number;
  duplicateCount: number;
}

export interface NdrIngestStore {
  ingestNdrEvent(tenantId: string, event: TmsNdrEvent): Promise<'inserted' | 'duplicate'>;
}

export class PostgresNdrIngestStore implements NdrIngestStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async ingestNdrEvent(tenantId: string, event: TmsNdrEvent): Promise<'inserted' | 'duplicate'> {
    await this.pool.query(
      `INSERT INTO shipments (
         tenant_id, awb, brand, payment_mode, cod_amount,
         customer_name, customer_phone, preferred_language,
         address_line1, address_city, address_pincode, items, tms_status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'NDR')
       ON CONFLICT (tenant_id, awb) DO UPDATE
       SET payment_mode = EXCLUDED.payment_mode,
           cod_amount = EXCLUDED.cod_amount,
           updated_at = NOW()`,
      [
        tenantId,
        event.awb,
        event.brand,
        event.payment_mode,
        event.cod_amount,
        event.customer.name,
        event.customer.phone,
        event.customer.preferred_language,
        event.address.line1,
        event.address.city,
        event.address.pincode,
        JSON.stringify(event.items),
      ],
    );

    const res = await this.pool.query(
      `INSERT INTO ndr_events (
         tenant_id, ndr_id, awb, reason_code, courier_remark,
         attempt_no, attempted_at, raw_payload, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open')
       ON CONFLICT (tenant_id, ndr_id) DO NOTHING
       RETURNING ndr_id`,
      [
        tenantId,
        event.ndr_id,
        event.awb,
        event.reason_code,
        event.courier_remark,
        event.attempt_no,
        event.attempted_at,
        JSON.stringify(event),
      ],
    );

    if (res.rowCount && res.rowCount > 0) {
      await this.pool.query(
        `INSERT INTO timeline_events (id, tenant_id, awb, ndr_id, event_type, summary, metadata)
         VALUES ($1, $2, $3, $4, 'NDR_RECEIVED', $5, $6)`,
        [
          crypto.randomUUID(),
          tenantId,
          event.awb,
          event.ndr_id,
          `NDR received (${event.reason_code}, attempt ${event.attempt_no})`,
          JSON.stringify({ reason_code: event.reason_code, attempt_no: event.attempt_no }),
        ],
      );
      return 'inserted';
    }

    return 'duplicate';
  }
}

export class NdrPoller {
  private readonly client: TmsClient;
  private readonly store: NdrIngestStore;

  constructor(client: TmsClient, store: NdrIngestStore) {
    this.client = client;
    this.store = store;
  }

  async pollTenant(tenant: TenantContext, perPage = 50): Promise<PollIngestSummary> {
    const events = await this.client.pollAllOpenNdrs(tenant, perPage);
    let insertedCount = 0;
    let duplicateCount = 0;

    for (const event of events) {
      const outcome = await this.store.ingestNdrEvent(tenant.tenantId, event);
      if (outcome === 'inserted') insertedCount++;
      else duplicateCount++;
    }

    return {
      tenantId: tenant.tenantId,
      fetchedCount: events.length,
      insertedCount,
      duplicateCount,
    };
  }
}
