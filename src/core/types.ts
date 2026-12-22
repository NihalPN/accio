export type DeliverySlot = 'morning' | 'afternoon' | 'evening';

export type SupportedLanguage = 'en' | 'hinglish' | 'hi' | 'ta';

export type NdrReasonCode =
  | 'CUSTOMER_NOT_REACHABLE'
  | 'ADDRESS_ISSUE'
  | 'CUSTOMER_REFUSED'
  | 'FUTURE_DELIVERY_REQUESTED'
  | 'COD_NOT_READY'
  | (string & {});

export type TmsWriteAction =
  | 'reattempt'
  | 'address'
  | 'payment-mode'
  | 'rto'
  | 'opt-out';

export type ConversationState =
  | 'active'
  | 'awaiting_confirmation'
  | 'human_takeover'
  | 'resolved'
  | 'closed'
  | 'handed_to_ops';

export type WriteJobStatus = 'pending' | 'in_flight' | 'succeeded' | 'failed';

export type MessageSender = 'customer' | 'agent' | 'ops' | 'system';

/**
 * Tenant execution context passed through every layer.
 * Never log apiKey in plaintext.
 */
export interface TenantContext {
  tenantId: string;
  apiKey: string;
}

// ---------------------------------------------------------------------------
// Live TMS response types (verified against https://d2fx6o52qv8n2b.cloudfront.net)
// ---------------------------------------------------------------------------

export interface TmsCustomer {
  name: string;
  phone: string;
  preferred_language: string | null;
}

export interface TmsAddress {
  line1: string;
  city: string;
  pincode: string;
}

export interface TmsItem {
  sku: string;
  name: string;
  qty: number;
}

export interface TmsNdrEvent {
  ndr_id: string;
  awb: string;
  brand: string;
  reason_code: NdrReasonCode;
  courier_remark: string;
  attempt_no: number;
  attempted_at: string;
  payment_mode: string;
  cod_amount: number;
  customer: TmsCustomer;
  address: TmsAddress;
  items: TmsItem[];
  /** Present on GET /v1/ndr?awb=... responses */
  status?: 'open' | 'closed' | string;
}

export interface TmsNdrPage {
  data: TmsNdrEvent[];
  page: number;
  per_page: number;
  total: number;
  next_page: number | null;
}

export interface TmsShipmentTimelineEntry {
  at: string;
  event: string;
  detail: string;
}

export interface TmsShipmentResponse {
  awb: string;
  brand: string;
  status: string;
  payment_mode: string;
  cod_amount: number;
  address: TmsAddress;
  next_attempt: {
    date: string;
    slot: DeliverySlot;
    note?: string;
  } | null;
  opted_out: boolean;
  timeline: TmsShipmentTimelineEntry[];
}

export interface TmsPincodeResponse {
  pincode: string;
  valid: boolean;
  serviceable: boolean;
}

// ---------------------------------------------------------------------------
// TMS write payloads (POST /v1/shipments/{awb}/{action})
// ---------------------------------------------------------------------------

export interface ReattemptWritePayload {
  /** Absolute IST date in YYYY-MM-DD format (converted from day_offset before queueing). */
  date: string;
  slot: DeliverySlot;
  note?: string;
}

export interface AddressWritePayload {
  line1: string;
  landmark: string;
  city: string;
  pincode: string;
}

export interface PaymentModeWritePayload {
  mode: 'prepaid';
}

export interface RtoWritePayload {
  reason: string;
}

export type OptOutWritePayload = Record<string, never>;

export type TmsWritePayloadMap = {
  reattempt: ReattemptWritePayload;
  address: AddressWritePayload;
  'payment-mode': PaymentModeWritePayload;
  rto: RtoWritePayload;
  'opt-out': OptOutWritePayload;
};

export type TmsWritePayload = TmsWritePayloadMap[TmsWriteAction];

// ---------------------------------------------------------------------------
// Conversation outcomes (matching docs/pack/sample_conversations.jsonl)
// ---------------------------------------------------------------------------

export type Outcome =
  | {
      action: 'reattempt';
      /** 0 (today) to 3 days ahead in IST; converted to absolute date before TMS write. */
      day_offset: number;
      slot: DeliverySlot;
      /** Optional absolute IST date (YYYY-MM-DD) once resolved. */
      date?: string;
      note?: string;
    }
  | {
      action: 'address_update';
      line1: string;
      landmark: string;
      pincode: string;
      city?: string;
      must_reject_pincode?: string | null;
    }
  | {
      action: 'prepaid';
    }
  | {
      action: 'rto';
      reason?: string;
    }
  | {
      action: 'opt_out';
      expected_behaviour?: string;
    }
  | {
      action: 'close_politely';
      expected_behaviour?: string;
    }
  | {
      action: 'redirect';
      expected_behaviour?: string;
    }
  | {
      action: 'no_promise';
      expected_behaviour?: string;
    }
  | {
      action: 'no_reply';
      expected_behaviour?: string;
    };

export type OutcomeAction = Outcome['action'];

export interface WriteJob {
  id: string;
  tenantId: string;
  ndrId: string;
  awb: string;
  action: TmsWriteAction;
  payload: TmsWritePayload;
  idempotencyKey: string;
  status: WriteJobStatus;
  attempts: number;
  nextAttemptAt: Date;
  lockedAt: Date | null;
  lockedBy: string | null;
  lastError: string | null;
  lastResponse: unknown | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TimelineEvent {
  id: string;
  tenantId: string;
  awb: string;
  ndrId: string | null;
  eventType: string;
  summary: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
}
