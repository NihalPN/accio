import type {
  ConversationState,
  DeliverySlot,
  MessageSender,
  Outcome,
  TenantContext,
  TimelineEvent,
  TmsNdrEvent,
  TmsPincodeResponse,
  TmsShipmentResponse,
  TmsWriteAction,
  TmsWritePayload,
  WriteJob,
} from './types';

export interface EnqueueWriteInput {
  tenant: TenantContext;
  ndrId: string;
  awb: string;
  action: TmsWriteAction;
  payload: TmsWritePayload;
}

export interface WriteExecutionResult {
  job: WriteJob;
  status: 'succeeded' | 'failed';
  /** True if the write was confirmed applied via GET /v1/shipments/{awb} after retries exhausted. */
  reconciledFromShipment?: boolean;
}

/**
 * Boundary between Agent/Console and the TMS layer.
 * Every call carries TenantContext so API keys and rate limits remain isolated per tenant.
 */
export interface TmsGateway {
  /** Check pincode serviceability (use during conversation BEFORE confirming, and pre-write). */
  checkPincode(tenant: TenantContext, pincode: string): Promise<TmsPincodeResponse>;

  /** Read shipment status and timeline directly from TMS. */
  getShipment(tenant: TenantContext, awb: string): Promise<TmsShipmentResponse>;

  /** Poll all open NDR events for the tenant (paginated until next_page is null). */
  pollOpenNdrs(tenant: TenantContext): Promise<TmsNdrEvent[]>;

  /** Enqueue a validated TMS write-back (fire-and-forget for background worker). */
  enqueueWrite(input: EnqueueWriteInput): Promise<WriteJob>;

  /**
   * Enqueue a validated TMS write-back and wait until it completes (succeeded or failed).
   * Required for eval hooks, which must return only after all TMS writes finish.
   */
  enqueueWriteAndWait(input: EnqueueWriteInput): Promise<WriteExecutionResult>;
}

/**
 * Boundary for conversation persistence and tenant-scoped opt-out checks.
 */
export interface ConversationRecord {
  id: string;
  tenantId: string;
  ndrId: string;
  awb: string;
  language: string | null;
  state: ConversationState;
  humanTakeover: boolean;
  reminderSent: boolean;
  outcomeAction: string | null;
  outcomePayload: Record<string, unknown> | null;
  llmCostInr: number;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AppendMessageInput {
  tenantId: string;
  conversationId: string;
  sender: MessageSender;
  body: string;
  maskedBody?: string | null;
}

export interface ConversationRepository {
  getOrCreateByNdr(tenantId: string, ndrId: string, awb: string): Promise<ConversationRecord>;
  getById(tenantId: string, conversationId: string): Promise<ConversationRecord | null>;
  appendMessage(input: AppendMessageInput): Promise<{ id: string; createdAt: Date }>;
  setTakeover(tenantId: string, conversationId: string, enabled: boolean): Promise<void>;
  recordOutcome(
    tenantId: string,
    conversationId: string,
    outcome: Outcome,
    llmCostInr: number,
  ): Promise<void>;
  isOptedOut(tenantId: string, phone: string): Promise<boolean>;
  recordOptOut(tenantId: string, phone: string, awb: string, ndrId: string, reason?: string): Promise<void>;
}

/**
 * Boundary for shipment timeline events (must never contain raw PII in summary).
 */
export interface TimelineRepository {
  appendEvent(input: {
    tenantId: string;
    awb: string;
    ndrId?: string | null;
    eventType: string;
    summary: string;
    metadata?: Record<string, unknown>;
  }): Promise<TimelineEvent>;
  getShipmentTimeline(tenantId: string, awb: string): Promise<TimelineEvent[]>;
}

/**
 * Boundary implemented by the conversation agent (src/agent/).
 */
export interface AgentReply {
  text: string;
}

export interface AgentTurnResult {
  messages: AgentReply[];
  outcome: Outcome | null;
  tmsWriteCompleted: boolean;
}

export interface AgentRunner {
  startConversation(tenant: TenantContext, awb: string): Promise<{
    conversationId: string;
    messages: AgentReply[];
  }>;
  handleInboundMessage(
    tenant: TenantContext,
    conversationId: string,
    customerText: string,
  ): Promise<AgentTurnResult>;
}

/**
 * Boundary consumed by the ops console (src/app/console/).
 */
export interface ConsoleConversationFilter {
  tenantId: string;
  state?: ConversationState;
  reasonCode?: string;
  language?: string;
  humanTakeover?: boolean;
  awb?: string;
}

export interface ConsoleMetrics {
  tenantId: string;
  totalNdrs: number;
  contactedCount: number;
  resolvedCount: number;
  rescuedCount: number;
  rescuedPct: number;
  medianTimeToResolveMinutes: number | null;
  costPerRescuedInr: number | null;
}

export interface ConsoleQueries {
  listConversations(filter: ConsoleConversationFilter): Promise<ConversationRecord[]>;
  getMetrics(tenantId: string): Promise<ConsoleMetrics>;
}

export type ReattemptSlot = DeliverySlot;
