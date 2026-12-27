import crypto from 'node:crypto';
import type { Pool } from 'pg';
import { encryptApiKey, hashApiKey } from '@/core/crypto';
import type {
  AppendMessageInput,
  ConsoleConversationFilter,
  ConsoleMetrics,
  ConsoleQueries,
  ConversationRecord,
  ConversationRepository,
  TimelineRepository,
} from '@/core/contracts';
import type { ConversationState, Outcome, TimelineEvent } from '@/core/types';

function mapConversationRow(row: Record<string, unknown>): ConversationRecord {
  return {
    id: row.id as string,
    tenantId: row.tenant_id as string,
    ndrId: row.ndr_id as string,
    awb: row.awb as string,
    language: (row.language as string | null) ?? null,
    state: row.state as ConversationState,
    humanTakeover: Boolean(row.human_takeover),
    reminderSent: Boolean(row.reminder_sent),
    outcomeAction: (row.outcome_action as string | null) ?? null,
    outcomePayload: (row.outcome_payload as Record<string, unknown> | null) ?? null,
    llmCostInr: Number(row.llm_cost_inr ?? 0),
    resolvedAt: row.resolved_at ? new Date(row.resolved_at as string | Date) : null,
    createdAt: new Date(row.created_at as string | Date),
    updatedAt: new Date(row.updated_at as string | Date),
  };
}

function mapTimelineRow(row: Record<string, unknown>): TimelineEvent {
  return {
    id: row.id as string,
    tenantId: row.tenant_id as string,
    awb: row.awb as string,
    ndrId: (row.ndr_id as string | null) ?? null,
    eventType: row.event_type as string,
    summary: row.summary as string,
    metadata: (row.metadata as Record<string, unknown>) ?? {},
    createdAt: new Date(row.created_at as string | Date),
  };
}

export class PostgresTenantRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async upsertTenant(tenantId: string, apiKey: string, name?: string): Promise<void> {
    const keyHash = hashApiKey(apiKey);
    const keyEncrypted = encryptApiKey(apiKey);
    await this.pool.query(
      `INSERT INTO tenants (id, name, api_key_hash, api_key_encrypted)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
       SET name = CASE
             WHEN tenants.name = 'eval' THEN 'eval'
             ELSE COALESCE(EXCLUDED.name, tenants.name)
           END,
           api_key_hash = EXCLUDED.api_key_hash,
           api_key_encrypted = EXCLUDED.api_key_encrypted,
           updated_at = NOW()`,
      [tenantId, name ?? null, keyHash, keyEncrypted],
    );
  }
}

export class PostgresConversationRepository implements ConversationRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async getOrCreateByNdr(
    tenantId: string,
    ndrId: string,
    awb: string,
  ): Promise<ConversationRecord> {
    const id = crypto.randomUUID();
    const res = await this.pool.query(
      `INSERT INTO conversations (id, tenant_id, ndr_id, awb)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, ndr_id) DO UPDATE
       SET updated_at = conversations.updated_at
       RETURNING *`,
      [id, tenantId, ndrId, awb],
    );
    return mapConversationRow(res.rows[0]);
  }

  async getById(tenantId: string, conversationId: string): Promise<ConversationRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM conversations WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
      [tenantId, conversationId],
    );
    return res.rows[0] ? mapConversationRow(res.rows[0]) : null;
  }

  async appendMessage(input: AppendMessageInput): Promise<{ id: string; createdAt: Date }> {
    const id = crypto.randomUUID();
    const res = await this.pool.query(
      `INSERT INTO messages (id, tenant_id, conversation_id, sender, body, masked_body)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, created_at`,
      [id, input.tenantId, input.conversationId, input.sender, input.body, input.maskedBody ?? null],
    );
    return {
      id: res.rows[0].id as string,
      createdAt: new Date(res.rows[0].created_at as string | Date),
    };
  }

  async setTakeover(tenantId: string, conversationId: string, enabled: boolean): Promise<void> {
    const nextState: ConversationState = enabled ? 'human_takeover' : 'active';
    await this.pool.query(
      `UPDATE conversations
       SET human_takeover = $3,
           state = $4,
           updated_at = NOW()
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, conversationId, enabled, nextState],
    );
  }

  async recordOutcome(
    tenantId: string,
    conversationId: string,
    outcome: Outcome,
    llmCostInr: number,
  ): Promise<void> {
    const terminalState: ConversationState =
      outcome.action === 'close_politely'
        ? 'closed'
        : outcome.action === 'no_reply'
          ? 'handed_to_ops'
          : 'resolved';

    await this.pool.query(
      `UPDATE conversations
       SET outcome_action = $3,
           outcome_payload = $4,
           llm_cost_inr = llm_cost_inr + $5,
           state = $6,
           resolved_at = CASE WHEN $6 = 'resolved' THEN COALESCE(resolved_at, NOW()) ELSE resolved_at END,
           updated_at = NOW()
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, conversationId, outcome.action, JSON.stringify(outcome), llmCostInr, terminalState],
    );
  }

  async isOptedOut(tenantId: string, phone: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM opt_outs WHERE tenant_id = $1 AND phone = $2 LIMIT 1`,
      [tenantId, phone],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async recordOptOut(
    tenantId: string,
    phone: string,
    awb: string,
    ndrId: string,
    reason?: string,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO opt_outs (tenant_id, phone, awb, ndr_id, reason)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, phone) DO NOTHING`,
      [tenantId, phone, awb, ndrId, reason ?? 'customer_stop'],
    );
    await this.pool.query(
      `UPDATE shipments
       SET opted_out = TRUE,
           updated_at = NOW()
       WHERE tenant_id = $1 AND customer_phone = $2`,
      [tenantId, phone],
    );
  }
}

export class PostgresTimelineRepository implements TimelineRepository {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async appendEvent(input: {
    tenantId: string;
    awb: string;
    ndrId?: string | null;
    eventType: string;
    summary: string;
    metadata?: Record<string, unknown>;
  }): Promise<TimelineEvent> {
    const id = crypto.randomUUID();
    const res = await this.pool.query(
      `INSERT INTO timeline_events (id, tenant_id, awb, ndr_id, event_type, summary, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        id,
        input.tenantId,
        input.awb,
        input.ndrId ?? null,
        input.eventType,
        input.summary,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    return mapTimelineRow(res.rows[0]);
  }

  async getShipmentTimeline(tenantId: string, awb: string): Promise<TimelineEvent[]> {
    const res = await this.pool.query(
      `SELECT * FROM timeline_events
       WHERE tenant_id = $1 AND awb = $2
       ORDER BY created_at ASC`,
      [tenantId, awb],
    );
    return res.rows.map(mapTimelineRow);
  }
}

const RESCUED_OUTCOMES = ['reattempt', 'address_update', 'prepaid'];

export class PostgresConsoleQueries implements ConsoleQueries {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async listConversations(filter: ConsoleConversationFilter): Promise<ConversationRecord[]> {
    const conditions: string[] = ['c.tenant_id = $1'];
    const params: unknown[] = [filter.tenantId];

    if (filter.state) {
      params.push(filter.state);
      conditions.push(`c.state = $${params.length}`);
    }
    if (filter.language) {
      params.push(filter.language);
      conditions.push(`c.language = $${params.length}`);
    }
    if (filter.humanTakeover !== undefined) {
      params.push(filter.humanTakeover);
      conditions.push(`c.human_takeover = $${params.length}`);
    }
    if (filter.awb) {
      params.push(filter.awb);
      conditions.push(`c.awb = $${params.length}`);
    }
    if (filter.reasonCode) {
      params.push(filter.reasonCode);
      conditions.push(`n.reason_code = $${params.length}`);
    }

    const res = await this.pool.query(
      `SELECT c.*
       FROM conversations c
       LEFT JOIN ndr_events n ON n.tenant_id = c.tenant_id AND n.ndr_id = c.ndr_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY c.updated_at DESC`,
      params,
    );
    return res.rows.map(mapConversationRow);
  }

  async getMetrics(tenantId: string): Promise<ConsoleMetrics> {
    const ndrRes = await this.pool.query(
      `SELECT COUNT(*)::int AS total_ndrs FROM ndr_events WHERE tenant_id = $1`,
      [tenantId],
    );
    const totalNdrs = Number(ndrRes.rows[0]?.total_ndrs ?? 0);

    const convRes = await this.pool.query(
      `SELECT
         COUNT(*) FILTER (
           WHERE EXISTS (
             SELECT 1 FROM messages m
             WHERE m.conversation_id = conversations.id AND m.sender = 'agent'
           )
         )::int AS contacted_count,
         COUNT(*) FILTER (WHERE state = 'resolved')::int AS resolved_count,
         COUNT(*) FILTER (WHERE outcome_action = ANY($2))::int AS rescued_count,
         COALESCE(SUM(llm_cost_inr), 0)::float8 AS total_cost_inr,
         PERCENTILE_CONT(0.5) WITHIN GROUP (
           ORDER BY EXTRACT(EPOCH FROM (resolved_at - created_at)) / 60.0
         ) FILTER (WHERE resolved_at IS NOT NULL) AS median_minutes
       FROM conversations
       WHERE tenant_id = $1`,
      [tenantId, RESCUED_OUTCOMES],
    );

    const row = convRes.rows[0] ?? {};
    const contactedCount = Number(row.contacted_count ?? 0);
    const resolvedCount = Number(row.resolved_count ?? 0);
    const rescuedCount = Number(row.rescued_count ?? 0);
    const totalCostInr = Number(row.total_cost_inr ?? 0);
    const medianTimeToResolveMinutes =
      row.median_minutes !== null && row.median_minutes !== undefined
        ? Number(row.median_minutes)
        : null;

    return {
      tenantId,
      totalNdrs,
      contactedCount,
      resolvedCount,
      rescuedCount,
      rescuedPct: totalNdrs > 0 ? Math.round((rescuedCount / totalNdrs) * 10000) / 100 : 0,
      medianTimeToResolveMinutes,
      costPerRescuedInr: rescuedCount > 0 ? Math.round((totalCostInr / rescuedCount) * 100) / 100 : null,
    };
  }
}
