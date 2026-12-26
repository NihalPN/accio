import type { Pool } from 'pg';
import type {
  ConversationRecord,
  EnqueueWriteInput,
  TmsGateway,
  WriteExecutionResult,
} from '@/core/contracts';
import { decryptApiKey, deriveTenantIdFromApiKey } from '@/core/crypto';
import { getPool } from '@/core/db/pool';
import {
  PostgresConversationRepository,
  PostgresTenantRepository,
  PostgresTimelineRepository,
} from '@/core/db/repositories';
import type {
  ConversationState,
  MessageSender,
  TenantContext,
  TmsNdrEvent,
  TmsPincodeResponse,
  TmsShipmentResponse,
  WriteJob,
} from '@/core/types';
import {
  NdrPoller,
  PostgresNdrIngestStore,
  PostgresWriteQueueStore,
  TmsClient,
  WriteQueueWorker,
} from '@/tms';

export interface StoredMessage {
  id: string;
  tenantId: string;
  conversationId: string;
  sender: MessageSender;
  body: string;
  maskedBody: string | null;
  createdAt: Date;
}

export interface StoredShipment {
  tenantId: string;
  awb: string;
  brand: string;
  paymentMode: string;
  codAmount: number;
  customerName: string | null;
  customerPhone: string | null;
  preferredLanguage: string | null;
  addressLine1: string | null;
  addressCity: string | null;
  addressPincode: string | null;
  optedOut: boolean;
}

export interface StoredNdrEvent {
  tenantId: string;
  ndrId: string;
  awb: string;
  reasonCode: string;
  courierRemark: string | null;
  attemptNo: number;
  attemptedAt: Date;
  status: string;
}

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

function mapMessageRow(row: Record<string, unknown>): StoredMessage {
  return {
    id: row.id as string,
    tenantId: row.tenant_id as string,
    conversationId: row.conversation_id as string,
    sender: row.sender as MessageSender,
    body: row.body as string,
    maskedBody: (row.masked_body as string | null) ?? null,
    createdAt: new Date(row.created_at as string | Date),
  };
}

function mapShipmentRow(row: Record<string, unknown>): StoredShipment {
  return {
    tenantId: row.tenant_id as string,
    awb: row.awb as string,
    brand: (row.brand as string | null) ?? 'Brand',
    paymentMode: row.payment_mode as string,
    codAmount: Number(row.cod_amount ?? 0),
    customerName: (row.customer_name as string | null) ?? null,
    customerPhone: (row.customer_phone as string | null) ?? null,
    preferredLanguage: (row.preferred_language as string | null) ?? null,
    addressLine1: (row.address_line1 as string | null) ?? null,
    addressCity: (row.address_city as string | null) ?? null,
    addressPincode: (row.address_pincode as string | null) ?? null,
    optedOut: Boolean(row.opted_out),
  };
}

function mapNdrRow(row: Record<string, unknown>): StoredNdrEvent {
  return {
    tenantId: row.tenant_id as string,
    ndrId: row.ndr_id as string,
    awb: row.awb as string,
    reasonCode: row.reason_code as string,
    courierRemark: (row.courier_remark as string | null) ?? null,
    attemptNo: Number(row.attempt_no ?? 1),
    attemptedAt: new Date(row.attempted_at as string | Date),
    status: row.status as string,
  };
}

export class AgentDbStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async findConversationById(conversationId: string): Promise<ConversationRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM conversations WHERE id = $1 LIMIT 1`,
      [conversationId],
    );
    return res.rows[0] ? mapConversationRow(res.rows[0]) : null;
  }

  async getTenantApiKey(tenantId: string): Promise<string | null> {
    const res = await this.pool.query(
      `SELECT api_key_encrypted FROM tenants WHERE id = $1 LIMIT 1`,
      [tenantId],
    );
    if (!res.rows[0]) return null;
    return decryptApiKey(res.rows[0].api_key_encrypted as string);
  }

  async isEvalTenant(tenantId: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT name FROM tenants WHERE id = $1 LIMIT 1`,
      [tenantId],
    );
    return res.rows[0]?.name === 'eval';
  }

  async resetConversationForEval(tenantId: string, conversationId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM messages WHERE tenant_id = $1 AND conversation_id = $2`,
      [tenantId, conversationId],
    );
    await this.pool.query(
      `UPDATE conversations
       SET state = 'active',
           human_takeover = FALSE,
           reminder_sent = FALSE,
           outcome_action = NULL,
           outcome_payload = NULL,
           resolved_at = NULL,
           updated_at = NOW()
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, conversationId],
    );
  }

  async listMessages(conversationId: string): Promise<StoredMessage[]> {
    const res = await this.pool.query(
      `SELECT * FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
      [conversationId],
    );
    return res.rows.map(mapMessageRow);
  }

  async hasAgentMessage(conversationId: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM messages WHERE conversation_id = $1 AND sender = 'agent' LIMIT 1`,
      [conversationId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async hasCustomerReplied(conversationId: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM messages WHERE conversation_id = $1 AND sender = 'customer' LIMIT 1`,
      [conversationId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async setLanguage(tenantId: string, conversationId: string, language: string): Promise<void> {
    await this.pool.query(
      `UPDATE conversations SET language = $3, updated_at = NOW() WHERE tenant_id = $1 AND id = $2`,
      [tenantId, conversationId, language],
    );
  }

  async setPendingState(
    tenantId: string,
    conversationId: string,
    state: ConversationState,
    draftPayload: Record<string, unknown> | null,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE conversations
       SET state = $3,
           outcome_payload = CASE WHEN outcome_action IS NULL THEN $4::jsonb ELSE outcome_payload END,
           updated_at = NOW()
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, conversationId, state, draftPayload ? JSON.stringify(draftPayload) : null],
    );
  }

  async addLlmCost(tenantId: string, conversationId: string, costInr: number): Promise<void> {
    if (!costInr || costInr <= 0) return;
    await this.pool.query(
      `UPDATE conversations
       SET llm_cost_inr = llm_cost_inr + $3,
           updated_at = NOW()
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, conversationId, costInr],
    );
  }

  async markReminderSent(tenantId: string, conversationId: string): Promise<void> {
    await this.pool.query(
      `UPDATE conversations
       SET reminder_sent = TRUE,
           updated_at = NOW()
       WHERE tenant_id = $1 AND id = $2`,
      [tenantId, conversationId],
    );
  }

  async getShipment(tenantId: string, awb: string): Promise<StoredShipment | null> {
    const res = await this.pool.query(
      `SELECT * FROM shipments WHERE tenant_id = $1 AND awb = $2 LIMIT 1`,
      [tenantId, awb],
    );
    return res.rows[0] ? mapShipmentRow(res.rows[0]) : null;
  }

  async getNdrEvent(tenantId: string, ndrId: string): Promise<StoredNdrEvent | null> {
    const res = await this.pool.query(
      `SELECT * FROM ndr_events WHERE tenant_id = $1 AND ndr_id = $2 LIMIT 1`,
      [tenantId, ndrId],
    );
    return res.rows[0] ? mapNdrRow(res.rows[0]) : null;
  }

  async getLatestNdrForAwb(tenantId: string, awb: string): Promise<StoredNdrEvent | null> {
    const res = await this.pool.query(
      `SELECT * FROM ndr_events
       WHERE tenant_id = $1 AND awb = $2
       ORDER BY attempt_no DESC, attempted_at DESC
       LIMIT 1`,
      [tenantId, awb],
    );
    return res.rows[0] ? mapNdrRow(res.rows[0]) : null;
  }

  async listOpenNdrsWithoutConversation(tenantId: string, limit = 50): Promise<StoredNdrEvent[]> {
    const res = await this.pool.query(
      `SELECT n.*
       FROM ndr_events n
       LEFT JOIN conversations c ON c.tenant_id = n.tenant_id AND c.ndr_id = n.ndr_id
       WHERE n.tenant_id = $1
         AND n.status = 'open'
         AND c.id IS NULL
       ORDER BY n.attempted_at ASC
       LIMIT $2`,
      [tenantId, limit],
    );
    return res.rows.map(mapNdrRow);
  }

  async listConversationsNeedingReminder(
    tenantId: string,
    reminderAfterMinutes: number,
  ): Promise<ConversationRecord[]> {
    const res = await this.pool.query(
      `SELECT c.*
       FROM conversations c
       WHERE c.tenant_id = $1
         AND c.human_takeover = FALSE
         AND c.reminder_sent = FALSE
         AND c.state IN ('active', 'awaiting_confirmation')
         AND c.created_at <= NOW() - ($2::text || ' minutes')::interval
         AND NOT EXISTS (
           SELECT 1 FROM messages m
           WHERE m.conversation_id = c.id AND m.sender = 'customer'
         )
       ORDER BY c.created_at ASC`,
      [tenantId, String(reminderAfterMinutes)],
    );
    return res.rows.map(mapConversationRow);
  }

  async listConversationsNeedingHandoff(
    tenantId: string,
    handoffAfterMinutes: number,
  ): Promise<ConversationRecord[]> {
    const res = await this.pool.query(
      `SELECT c.*
       FROM conversations c
       WHERE c.tenant_id = $1
         AND c.human_takeover = FALSE
         AND c.reminder_sent = TRUE
         AND c.state IN ('active', 'awaiting_confirmation')
         AND c.updated_at <= NOW() - ($2::text || ' minutes')::interval
         AND NOT EXISTS (
           SELECT 1 FROM messages m
           WHERE m.conversation_id = c.id AND m.sender = 'customer'
         )
       ORDER BY c.updated_at ASC`,
      [tenantId, String(handoffAfterMinutes)],
    );
    return res.rows.map(mapConversationRow);
  }
}

export class DefaultTmsGateway implements TmsGateway {
  readonly client: TmsClient;
  readonly worker: WriteQueueWorker;

  constructor(client: TmsClient, worker: WriteQueueWorker) {
    this.client = client;
    this.worker = worker;
  }

  checkPincode(tenant: TenantContext, pincode: string): Promise<TmsPincodeResponse> {
    return this.client.checkPincode(tenant, pincode);
  }

  getShipment(tenant: TenantContext, awb: string): Promise<TmsShipmentResponse> {
    return this.client.getShipment(tenant, awb);
  }

  pollOpenNdrs(tenant: TenantContext): Promise<TmsNdrEvent[]> {
    return this.client.pollAllOpenNdrs(tenant);
  }

  enqueueWrite(input: EnqueueWriteInput): Promise<WriteJob> {
    return this.worker.enqueue(input);
  }

  enqueueWriteAndWait(input: EnqueueWriteInput): Promise<WriteExecutionResult> {
    return this.worker.enqueueAndWait(input);
  }
}

export interface AgentRuntime {
  pool: Pool;
  tenants: PostgresTenantRepository;
  conversations: PostgresConversationRepository;
  timeline: PostgresTimelineRepository;
  db: AgentDbStore;
  ndrStore: PostgresNdrIngestStore;
  tmsClient: TmsClient;
  writeWorker: WriteQueueWorker;
  tmsGateway: DefaultTmsGateway;
  poller: NdrPoller;
}

const RUNTIME_KEY = '__dellivery_ndr_agent_runtime__';

export function getAgentRuntime(): AgentRuntime {
  const g = globalThis as Record<string, unknown>;
  if (g[RUNTIME_KEY]) {
    return g[RUNTIME_KEY] as AgentRuntime;
  }

  const pool = getPool();
  const tmsClient = new TmsClient();
  const writeStore = new PostgresWriteQueueStore(pool);
  const writeWorker = new WriteQueueWorker(writeStore, tmsClient);
  const ndrStore = new PostgresNdrIngestStore(pool);

  const runtime: AgentRuntime = {
    pool,
    tenants: new PostgresTenantRepository(pool),
    conversations: new PostgresConversationRepository(pool),
    timeline: new PostgresTimelineRepository(pool),
    db: new AgentDbStore(pool),
    ndrStore,
    tmsClient,
    writeWorker,
    tmsGateway: new DefaultTmsGateway(tmsClient, writeWorker),
    poller: new NdrPoller(tmsClient, ndrStore),
  };

  g[RUNTIME_KEY] = runtime;
  return runtime;
}

export async function ensureTenantForApiKey(apiKey: string, name?: string): Promise<TenantContext> {
  const runtime = getAgentRuntime();
  const tenantId = deriveTenantIdFromApiKey(apiKey);
  await runtime.tenants.upsertTenant(tenantId, apiKey, name);
  return { tenantId, apiKey };
}
