import crypto from 'node:crypto';
import type { ConsoleConversationFilter } from '@/core/contracts';
import { getPool } from '@/core/db/pool';
import {
  PostgresConsoleQueries,
  PostgresConversationRepository,
  PostgresTimelineRepository,
} from '@/core/db/repositories';
import type { ConversationState, MessageSender } from '@/core/types';
import type {
  ConsoleConversationDetail,
  ConsoleConversationSummary,
  ConsoleListResponse,
  ConsoleMetricsResponse,
  ConsoleTimelineEventDTO,
} from '@/app/console/types';
import {
  buildSeededConversations,
  DEV_SEED_TENANT_ID,
  type SeededConversationItem,
} from '@/app/api/console/seed-data';

const RESCUED_OUTCOMES = new Set(['reattempt', 'address_update', 'prepaid']);

export class ConsoleStoreUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsoleStoreUnavailableError';
  }
}

export class ConsoleNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsoleNotFoundError';
  }
}

export class ConsoleConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsoleConflictError';
  }
}

export interface ConsoleStore {
  readonly dataSource: 'postgres' | 'seeded_dev';
  listConversations(filter: Omit<ConsoleConversationFilter, 'tenantId'> & { tenantId?: string }): Promise<ConsoleListResponse>;
  getMetrics(tenantId?: string): Promise<ConsoleMetricsResponse>;
  getConversationDetail(conversationId: string, tenantId?: string): Promise<ConsoleConversationDetail>;
  setTakeover(conversationId: string, enabled: boolean, tenantId?: string): Promise<ConsoleConversationDetail>;
  sendOpsReply(conversationId: string, body: string, tenantId?: string): Promise<ConsoleConversationDetail>;
}

/**
 * Masks customer names before returning to console UI or logs (no raw PII).
 */
function maskCustomerName(name: string | null | undefined): string {
  if (!name || !name.trim()) return 'Customer';
  const parts = name.trim().split(/\s+/);
  return parts
    .map((part) => {
      if (part.length <= 1) return '*';
      return `${part[0]}***`;
    })
    .join(' ');
}

/**
 * Scrubs any 10-digit Indian phone numbers or +91 numbers from displayed message bodies.
 */
function scrubPhones(text: string): string {
  return text.replace(/(?:\+91[\s-]?)?\b[6-9]\d{9}\b/g, '[phone]');
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return round2((sorted[mid - 1] + sorted[mid]) / 2);
  }
  return round2(sorted[mid]);
}

// ---------------------------------------------------------------------------
// Postgres-backed store (uses the exact tables the chat agent reads/writes)
// ---------------------------------------------------------------------------

class PostgresConsoleStore implements ConsoleStore {
  readonly dataSource = 'postgres' as const;

  private async resolveTenantId(requested?: string): Promise<string | null> {
    if (requested && requested.trim()) return requested.trim();
    const fromEnv = process.env.CONSOLE_TENANT_ID;
    if (fromEnv && fromEnv.trim()) return fromEnv.trim();

    const pool = getPool();
    const res = await pool.query<{ id: string }>(
      `SELECT id FROM tenants ORDER BY created_at ASC LIMIT 1`,
    );
    return res.rows[0]?.id ?? null;
  }

  async listConversations(
    filter: Omit<ConsoleConversationFilter, 'tenantId'> & { tenantId?: string },
  ): Promise<ConsoleListResponse> {
    const tenantId = await this.resolveTenantId(filter.tenantId);
    if (!tenantId) {
      return { conversations: [], dataSource: this.dataSource };
    }

    const pool = getPool();
    const conditions: string[] = ['c.tenant_id = $1'];
    const params: unknown[] = [tenantId];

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
      params.push(`%${filter.awb.trim()}%`);
      conditions.push(`c.awb ILIKE $${params.length}`);
    }
    if (filter.reasonCode) {
      params.push(filter.reasonCode);
      conditions.push(`n.reason_code = $${params.length}`);
    }

    const res = await pool.query<Record<string, unknown>>(
      `SELECT
         c.*,
         n.reason_code,
         n.attempt_no,
         s.brand,
         s.address_city,
         s.address_pincode,
         s.payment_mode,
         s.cod_amount,
         s.customer_name,
         s.opted_out,
         COALESCE(mstats.message_count, 0)::int AS message_count,
         mlast.last_body,
         mlast.last_sender
       FROM conversations c
       LEFT JOIN ndr_events n
         ON n.tenant_id = c.tenant_id AND n.ndr_id = c.ndr_id
       LEFT JOIN shipments s
         ON s.tenant_id = c.tenant_id AND s.awb = c.awb
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS message_count
         FROM messages m
         WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
       ) mstats ON TRUE
       LEFT JOIN LATERAL (
         SELECT COALESCE(m.masked_body, m.body) AS last_body, m.sender AS last_sender
         FROM messages m
         WHERE m.tenant_id = c.tenant_id AND m.conversation_id = c.id
         ORDER BY m.created_at DESC
         LIMIT 1
       ) mlast ON TRUE
       WHERE ${conditions.join(' AND ')}
       ORDER BY c.updated_at DESC`,
      params,
    );

    const conversations: ConsoleConversationSummary[] = res.rows.map((row) => ({
      id: row.id as string,
      tenantId: row.tenant_id as string,
      ndrId: row.ndr_id as string,
      awb: row.awb as string,
      brand: (row.brand as string | null) ?? null,
      city: (row.address_city as string | null) ?? null,
      pincode: (row.address_pincode as string | null) ?? null,
      reasonCode: (row.reason_code as string | null) ?? 'UNKNOWN',
      attemptNo: Number(row.attempt_no ?? 1),
      paymentMode: (row.payment_mode as string | null) ?? 'COD',
      codAmount: Number(row.cod_amount ?? 0),
      customerNameMasked: maskCustomerName(row.customer_name as string | null),
      language: (row.language as string | null) ?? null,
      state: row.state as ConversationState,
      humanTakeover: Boolean(row.human_takeover),
      reminderSent: Boolean(row.reminder_sent),
      outcomeAction: (row.outcome_action as string | null) ?? null,
      outcomePayload: (row.outcome_payload as Record<string, unknown> | null) ?? null,
      llmCostInr: Number(row.llm_cost_inr ?? 0),
      messageCount: Number(row.message_count ?? 0),
      lastMessagePreview: row.last_body ? scrubPhones(String(row.last_body)) : null,
      lastMessageSender: (row.last_sender as MessageSender | null) ?? null,
      optedOut: Boolean(row.opted_out) || row.outcome_action === 'opt_out',
      resolvedAt: toIso(row.resolved_at as Date | string | null),
      createdAt: toIso(row.created_at as Date | string) ?? new Date().toISOString(),
      updatedAt: toIso(row.updated_at as Date | string) ?? new Date().toISOString(),
    }));

    return { conversations, dataSource: this.dataSource };
  }

  async getMetrics(requestedTenantId?: string): Promise<ConsoleMetricsResponse> {
    const tenantId = await this.resolveTenantId(requestedTenantId);
    if (!tenantId) {
      return {
        tenantId: '',
        totalNdrs: 0,
        contactedCount: 0,
        resolvedCount: 0,
        rescuedCount: 0,
        rescuedPct: 0,
        contactedPct: 0,
        resolvedPct: 0,
        medianTimeToResolveMinutes: null,
        costPerRescuedInr: null,
        totalCostInr: 0,
        dataSource: this.dataSource,
      };
    }

    const pool = getPool();
    const queries = new PostgresConsoleQueries(pool);
    const base = await queries.getMetrics(tenantId);
    const costRes = await pool.query<{ total_cost_inr: number }>(
      `SELECT COALESCE(SUM(llm_cost_inr), 0)::float8 AS total_cost_inr
       FROM conversations
       WHERE tenant_id = $1`,
      [tenantId],
    );
    const totalCostInr = round2(Number(costRes.rows[0]?.total_cost_inr ?? 0));
    const contactedPct =
      base.totalNdrs > 0 ? round2((base.contactedCount / base.totalNdrs) * 100) : 0;
    const resolvedPct =
      base.totalNdrs > 0 ? round2((base.resolvedCount / base.totalNdrs) * 100) : 0;

    return {
      ...base,
      contactedPct,
      resolvedPct,
      totalCostInr,
      dataSource: this.dataSource,
    };
  }

  async getConversationDetail(
    conversationId: string,
    requestedTenantId?: string,
  ): Promise<ConsoleConversationDetail> {
    const pool = getPool();
    const resolvedTenantId = await this.resolveTenantId(requestedTenantId);

    const convQuery = resolvedTenantId
      ? {
          text: `SELECT
                   c.*,
                   n.reason_code,
                   n.courier_remark,
                   n.attempt_no,
                   n.attempted_at,
                   s.brand,
                   s.address_city,
                   s.address_pincode,
                   s.payment_mode,
                   s.cod_amount,
                   s.customer_name,
                   s.tms_status,
                   s.opted_out
                 FROM conversations c
                 LEFT JOIN ndr_events n
                   ON n.tenant_id = c.tenant_id AND n.ndr_id = c.ndr_id
                 LEFT JOIN shipments s
                   ON s.tenant_id = c.tenant_id AND s.awb = c.awb
                 WHERE c.tenant_id = $1 AND c.id = $2
                 LIMIT 1`,
          values: [resolvedTenantId, conversationId],
        }
      : {
          text: `SELECT
                   c.*,
                   n.reason_code,
                   n.courier_remark,
                   n.attempt_no,
                   n.attempted_at,
                   s.brand,
                   s.address_city,
                   s.address_pincode,
                   s.payment_mode,
                   s.cod_amount,
                   s.customer_name,
                   s.tms_status,
                   s.opted_out
                 FROM conversations c
                 LEFT JOIN ndr_events n
                   ON n.tenant_id = c.tenant_id AND n.ndr_id = c.ndr_id
                 LEFT JOIN shipments s
                   ON s.tenant_id = c.tenant_id AND s.awb = c.awb
                 WHERE c.id = $1
                 LIMIT 1`,
          values: [conversationId],
        };

    const convRes = await pool.query<Record<string, unknown>>(convQuery.text, convQuery.values);
    const row = convRes.rows[0];
    if (!row) {
      throw new ConsoleNotFoundError('Conversation not found');
    }

    const tenantId = row.tenant_id as string;
    const awb = row.awb as string;

    const msgRes = await pool.query<Record<string, unknown>>(
      `SELECT id, sender, COALESCE(masked_body, body) AS display_body, created_at
       FROM messages
       WHERE tenant_id = $1 AND conversation_id = $2
       ORDER BY created_at ASC`,
      [tenantId, conversationId],
    );

    const timelineRepo = new PostgresTimelineRepository(pool);
    const timelineEvents = await timelineRepo.getShipmentTimeline(tenantId, awb);

    const messages = msgRes.rows.map((m) => ({
      id: m.id as string,
      sender: m.sender as MessageSender,
      body: scrubPhones(String(m.display_body ?? '')),
      createdAt: toIso(m.created_at as Date | string) ?? new Date().toISOString(),
    }));

    const lastMsg = messages[messages.length - 1] ?? null;
    const optedOut = Boolean(row.opted_out) || row.outcome_action === 'opt_out';

    const conversation: ConsoleConversationSummary = {
      id: row.id as string,
      tenantId,
      ndrId: row.ndr_id as string,
      awb,
      brand: (row.brand as string | null) ?? null,
      city: (row.address_city as string | null) ?? null,
      pincode: (row.address_pincode as string | null) ?? null,
      reasonCode: (row.reason_code as string | null) ?? 'UNKNOWN',
      attemptNo: Number(row.attempt_no ?? 1),
      paymentMode: (row.payment_mode as string | null) ?? 'COD',
      codAmount: Number(row.cod_amount ?? 0),
      customerNameMasked: maskCustomerName(row.customer_name as string | null),
      language: (row.language as string | null) ?? null,
      state: row.state as ConversationState,
      humanTakeover: Boolean(row.human_takeover),
      reminderSent: Boolean(row.reminder_sent),
      outcomeAction: (row.outcome_action as string | null) ?? null,
      outcomePayload: (row.outcome_payload as Record<string, unknown> | null) ?? null,
      llmCostInr: Number(row.llm_cost_inr ?? 0),
      messageCount: messages.length,
      lastMessagePreview: lastMsg?.body ?? null,
      lastMessageSender: lastMsg?.sender ?? null,
      optedOut,
      resolvedAt: toIso(row.resolved_at as Date | string | null),
      createdAt: toIso(row.created_at as Date | string) ?? new Date().toISOString(),
      updatedAt: toIso(row.updated_at as Date | string) ?? new Date().toISOString(),
    };

    const timeline: ConsoleTimelineEventDTO[] = timelineEvents.map((ev) => ({
      id: ev.id,
      awb: ev.awb,
      ndrId: ev.ndrId,
      eventType: ev.eventType,
      summary: scrubPhones(ev.summary),
      metadata: ev.metadata,
      createdAt: toIso(ev.createdAt) ?? new Date().toISOString(),
    }));

    return {
      conversation,
      shipment: {
        awb,
        brand: (row.brand as string | null) ?? null,
        paymentMode: (row.payment_mode as string | null) ?? 'COD',
        codAmount: Number(row.cod_amount ?? 0),
        city: (row.address_city as string | null) ?? null,
        pincode: (row.address_pincode as string | null) ?? null,
        tmsStatus: (row.tms_status as string | null) ?? null,
        optedOut,
        customerNameMasked: maskCustomerName(row.customer_name as string | null),
        courierRemark: (row.courier_remark as string | null) ?? null,
        reasonCode: (row.reason_code as string | null) ?? 'UNKNOWN',
        attemptNo: Number(row.attempt_no ?? 1),
        attemptedAt: toIso(row.attempted_at as Date | string | null),
      },
      messages,
      timeline,
    };
  }

  async setTakeover(
    conversationId: string,
    enabled: boolean,
    requestedTenantId?: string,
  ): Promise<ConsoleConversationDetail> {
    const existing = await this.getConversationDetail(conversationId, requestedTenantId);
    const { tenantId, awb, ndrId } = existing.conversation;

    const pool = getPool();
    const convRepo = new PostgresConversationRepository(pool);
    const timelineRepo = new PostgresTimelineRepository(pool);

    await convRepo.setTakeover(tenantId, conversationId, enabled);

    const systemBody = enabled
      ? 'Human takeover enabled by ops console. Automated agent messages paused.'
      : 'Human takeover released. Conversation returned to automated agent.';

    await convRepo.appendMessage({
      tenantId,
      conversationId,
      sender: 'system',
      body: systemBody,
      maskedBody: systemBody,
    });

    await timelineRepo.appendEvent({
      tenantId,
      awb,
      ndrId,
      eventType: enabled ? 'human_takeover_enabled' : 'human_takeover_released',
      summary: enabled ? 'Human takeover enabled by ops' : 'Human takeover released by ops',
      metadata: { source: 'ops_console' },
    });

    return this.getConversationDetail(conversationId, tenantId);
  }

  async sendOpsReply(
    conversationId: string,
    rawBody: string,
    requestedTenantId?: string,
  ): Promise<ConsoleConversationDetail> {
    const body = rawBody.trim();
    if (!body) {
      throw new ConsoleConflictError('Reply body cannot be empty');
    }

    const existing = await this.getConversationDetail(conversationId, requestedTenantId);
    if (existing.conversation.optedOut) {
      throw new ConsoleConflictError('Cannot message a customer who opted out (STOP).');
    }

    const { tenantId, awb, ndrId, humanTakeover } = existing.conversation;
    const pool = getPool();
    const convRepo = new PostgresConversationRepository(pool);
    const timelineRepo = new PostgresTimelineRepository(pool);

    if (!humanTakeover) {
      await convRepo.setTakeover(tenantId, conversationId, true);
      const takeoverNote = 'Human takeover auto-enabled on ops reply. Automated agent messages paused.';
      await convRepo.appendMessage({
        tenantId,
        conversationId,
        sender: 'system',
        body: takeoverNote,
        maskedBody: takeoverNote,
      });
      await timelineRepo.appendEvent({
        tenantId,
        awb,
        ndrId,
        eventType: 'human_takeover_enabled',
        summary: 'Human takeover auto-enabled on ops reply',
        metadata: { source: 'ops_console' },
      });
    }

    const maskedBody = scrubPhones(body);
    await convRepo.appendMessage({
      tenantId,
      conversationId,
      sender: 'ops',
      body,
      maskedBody,
    });

    await timelineRepo.appendEvent({
      tenantId,
      awb,
      ndrId,
      eventType: 'ops_reply_sent',
      summary: 'Ops agent replied to customer',
      metadata: { source: 'ops_console' },
    });

    return this.getConversationDetail(conversationId, tenantId);
  }
}

// ---------------------------------------------------------------------------
// Local-dev-only seeded store (NEVER used in production or with DATABASE_URL)
// ---------------------------------------------------------------------------

function mapSeededSummary(item: SeededConversationItem): ConsoleConversationSummary {
  const last = item.messages[item.messages.length - 1] ?? null;
  return {
    id: item.id,
    tenantId: item.tenantId,
    ndrId: item.ndrId,
    awb: item.awb,
    brand: item.brand,
    city: item.city,
    pincode: item.pincode,
    reasonCode: item.reasonCode,
    attemptNo: item.attemptNo,
    paymentMode: item.paymentMode,
    codAmount: item.codAmount,
    customerNameMasked: item.customerNameMasked,
    language: item.language,
    state: item.state,
    humanTakeover: item.humanTakeover,
    reminderSent: item.reminderSent,
    outcomeAction: item.outcomeAction,
    outcomePayload: item.outcomePayload,
    llmCostInr: item.llmCostInr,
    messageCount: item.messages.length,
    lastMessagePreview: last ? scrubPhones(last.body) : null,
    lastMessageSender: last ? last.sender : null,
    optedOut: item.optedOut,
    resolvedAt: toIso(item.resolvedAt),
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  };
}

function mapSeededDetail(item: SeededConversationItem): ConsoleConversationDetail {
  return {
    conversation: mapSeededSummary(item),
    shipment: {
      awb: item.awb,
      brand: item.brand,
      paymentMode: item.paymentMode,
      codAmount: item.codAmount,
      city: item.city,
      pincode: item.pincode,
      tmsStatus: item.tmsStatus,
      optedOut: item.optedOut,
      customerNameMasked: item.customerNameMasked,
      courierRemark: item.courierRemark,
      reasonCode: item.reasonCode,
      attemptNo: item.attemptNo,
      attemptedAt: item.attemptedAt.toISOString(),
    },
    messages: item.messages.map((m) => ({
      id: m.id,
      sender: m.sender,
      body: scrubPhones(m.body),
      createdAt: m.createdAt.toISOString(),
    })),
    timeline: item.timeline.map((ev) => ({
      id: ev.id,
      awb: ev.awb,
      ndrId: ev.ndrId,
      eventType: ev.eventType,
      summary: scrubPhones(ev.summary),
      metadata: ev.metadata,
      createdAt: ev.createdAt.toISOString(),
    })),
  };
}

class SeededConsoleStore implements ConsoleStore {
  readonly dataSource = 'seeded_dev' as const;
  private readonly items: SeededConversationItem[];

  constructor() {
    this.items = buildSeededConversations();
  }

  async listConversations(
    filter: Omit<ConsoleConversationFilter, 'tenantId'> & { tenantId?: string },
  ): Promise<ConsoleListResponse> {
    const awbQuery = filter.awb?.trim().toLowerCase();
    const filtered = this.items
      .filter((item) => {
        if (filter.state && item.state !== filter.state) return false;
        if (filter.language && item.language !== filter.language) return false;
        if (filter.humanTakeover !== undefined && item.humanTakeover !== filter.humanTakeover) {
          return false;
        }
        if (filter.reasonCode && item.reasonCode !== filter.reasonCode) return false;
        if (awbQuery && !item.awb.toLowerCase().includes(awbQuery)) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
      .map(mapSeededSummary);

    return { conversations: filtered, dataSource: this.dataSource };
  }

  async getMetrics(): Promise<ConsoleMetricsResponse> {
    const totalNdrs = this.items.length;
    const contactedCount = this.items.filter((i) => i.messages.some((m) => m.sender === 'agent')).length;
    const resolvedCount = this.items.filter((i) => i.state === 'resolved').length;
    const rescuedCount = this.items.filter(
      (i) => i.outcomeAction !== null && RESCUED_OUTCOMES.has(i.outcomeAction),
    ).length;
    const totalCostInr = round2(this.items.reduce((sum, i) => sum + i.llmCostInr, 0));
    const resolveDurations = this.items
      .filter((i) => i.resolvedAt !== null)
      .map((i) => (i.resolvedAt!.getTime() - i.createdAt.getTime()) / 60_000);

    return {
      tenantId: DEV_SEED_TENANT_ID,
      totalNdrs,
      contactedCount,
      resolvedCount,
      rescuedCount,
      rescuedPct: totalNdrs > 0 ? round2((rescuedCount / totalNdrs) * 100) : 0,
      contactedPct: totalNdrs > 0 ? round2((contactedCount / totalNdrs) * 100) : 0,
      resolvedPct: totalNdrs > 0 ? round2((resolvedCount / totalNdrs) * 100) : 0,
      medianTimeToResolveMinutes: median(resolveDurations),
      costPerRescuedInr: rescuedCount > 0 ? round2(totalCostInr / rescuedCount) : null,
      totalCostInr,
      dataSource: this.dataSource,
    };
  }

  private findItem(conversationId: string): SeededConversationItem {
    const found = this.items.find((i) => i.id === conversationId);
    if (!found) {
      throw new ConsoleNotFoundError('Conversation not found');
    }
    return found;
  }

  async getConversationDetail(conversationId: string): Promise<ConsoleConversationDetail> {
    return mapSeededDetail(this.findItem(conversationId));
  }

  async setTakeover(conversationId: string, enabled: boolean): Promise<ConsoleConversationDetail> {
    const item = this.findItem(conversationId);
    const now = new Date();
    item.humanTakeover = enabled;
    item.state = enabled ? 'human_takeover' : 'active';
    item.updatedAt = now;
    const systemBody = enabled
      ? 'Human takeover enabled by ops console. Automated agent messages paused.'
      : 'Human takeover released. Conversation returned to automated agent.';
    item.messages.push({
      id: crypto.randomUUID(),
      sender: 'system',
      body: systemBody,
      createdAt: now,
    });
    item.timeline.push({
      id: crypto.randomUUID(),
      tenantId: item.tenantId,
      awb: item.awb,
      ndrId: item.ndrId,
      eventType: enabled ? 'human_takeover_enabled' : 'human_takeover_released',
      summary: enabled ? 'Human takeover enabled by ops' : 'Human takeover released by ops',
      metadata: { source: 'ops_console' },
      createdAt: now,
    });
    return mapSeededDetail(item);
  }

  async sendOpsReply(conversationId: string, rawBody: string): Promise<ConsoleConversationDetail> {
    const body = rawBody.trim();
    if (!body) {
      throw new ConsoleConflictError('Reply body cannot be empty');
    }
    const item = this.findItem(conversationId);
    if (item.optedOut) {
      throw new ConsoleConflictError('Cannot message a customer who opted out (STOP).');
    }

    const now = new Date();
    if (!item.humanTakeover) {
      item.humanTakeover = true;
      item.state = 'human_takeover';
      item.messages.push({
        id: crypto.randomUUID(),
        sender: 'system',
        body: 'Human takeover auto-enabled on ops reply. Automated agent messages paused.',
        createdAt: now,
      });
      item.timeline.push({
        id: crypto.randomUUID(),
        tenantId: item.tenantId,
        awb: item.awb,
        ndrId: item.ndrId,
        eventType: 'human_takeover_enabled',
        summary: 'Human takeover auto-enabled on ops reply',
        metadata: { source: 'ops_console' },
        createdAt: now,
      });
    }

    item.messages.push({
      id: crypto.randomUUID(),
      sender: 'ops',
      body: scrubPhones(body),
      createdAt: new Date(now.getTime() + 1),
    });
    item.timeline.push({
      id: crypto.randomUUID(),
      tenantId: item.tenantId,
      awb: item.awb,
      ndrId: item.ndrId,
      eventType: 'ops_reply_sent',
      summary: 'Ops agent replied to customer',
      metadata: { source: 'ops_console' },
      createdAt: new Date(now.getTime() + 1),
    });
    item.updatedAt = new Date(now.getTime() + 1);
    return mapSeededDetail(item);
  }
}

declare global {
  var __delliverySeededConsoleStore: SeededConsoleStore | undefined;
}

export function getConsoleStore(): ConsoleStore {
  if (process.env.DATABASE_URL && process.env.DATABASE_URL.trim().length > 0) {
    return new PostgresConsoleStore();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new ConsoleStoreUnavailableError(
      'DATABASE_URL is required in production. Seeded data is disabled in production.',
    );
  }
  if (!globalThis.__delliverySeededConsoleStore) {
    globalThis.__delliverySeededConsoleStore = new SeededConsoleStore();
  }
  return globalThis.__delliverySeededConsoleStore;
}
