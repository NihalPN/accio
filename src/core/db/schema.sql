-- Dellivery NDR Rescue: Multi-tenant Postgres Schema
-- All domain entities are scoped by tenant_id so sandbox/eval keys are isolated.

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT,
  api_key_hash TEXT NOT NULL UNIQUE,
  api_key_encrypted TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS shipments (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  awb TEXT NOT NULL,
  brand TEXT,
  payment_mode TEXT NOT NULL,
  cod_amount INTEGER NOT NULL DEFAULT 0,
  customer_name TEXT,
  customer_phone TEXT,
  preferred_language TEXT,
  address_line1 TEXT,
  address_city TEXT,
  address_pincode TEXT,
  items JSONB NOT NULL DEFAULT '[]'::jsonb,
  tms_status TEXT,
  next_attempt JSONB,
  opted_out BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, awb)
);

CREATE INDEX IF NOT EXISTS idx_shipments_tenant_phone
  ON shipments (tenant_id, customer_phone);

CREATE TABLE IF NOT EXISTS ndr_events (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  ndr_id TEXT NOT NULL,
  awb TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  courier_remark TEXT,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  attempted_at TIMESTAMPTZ NOT NULL,
  raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_progress', 'resolved', 'handed_to_ops')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, ndr_id),
  FOREIGN KEY (tenant_id, awb) REFERENCES shipments(tenant_id, awb)
);

CREATE INDEX IF NOT EXISTS idx_ndr_events_tenant_status
  ON ndr_events (tenant_id, status, attempted_at);

CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  ndr_id TEXT NOT NULL,
  awb TEXT NOT NULL,
  language TEXT,
  state TEXT NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'awaiting_confirmation', 'human_takeover', 'resolved', 'closed', 'handed_to_ops')),
  human_takeover BOOLEAN NOT NULL DEFAULT FALSE,
  reminder_sent BOOLEAN NOT NULL DEFAULT FALSE,
  outcome_action TEXT,
  outcome_payload JSONB,
  llm_cost_inr NUMERIC(10, 4) NOT NULL DEFAULT 0,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, ndr_id),
  FOREIGN KEY (tenant_id, ndr_id) REFERENCES ndr_events(tenant_id, ndr_id),
  FOREIGN KEY (tenant_id, awb) REFERENCES shipments(tenant_id, awb)
);

CREATE INDEX IF NOT EXISTS idx_conversations_tenant_state
  ON conversations (tenant_id, state, created_at);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender TEXT NOT NULL CHECK (sender IN ('customer', 'agent', 'ops', 'system')),
  body TEXT NOT NULL,
  masked_body TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
  ON messages (conversation_id, created_at);

CREATE TABLE IF NOT EXISTS timeline_events (
  id UUID PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  awb TEXT NOT NULL,
  ndr_id TEXT,
  event_type TEXT NOT NULL,
  summary TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (tenant_id, awb) REFERENCES shipments(tenant_id, awb)
);

CREATE INDEX IF NOT EXISTS idx_timeline_tenant_awb_created
  ON timeline_events (tenant_id, awb, created_at);

CREATE TABLE IF NOT EXISTS opt_outs (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  phone TEXT NOT NULL,
  awb TEXT,
  ndr_id TEXT,
  reason TEXT,
  opted_out_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, phone)
);

CREATE TABLE IF NOT EXISTS write_queue (
  id UUID PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  ndr_id TEXT NOT NULL,
  awb TEXT NOT NULL,
  action TEXT NOT NULL
    CHECK (action IN ('reattempt', 'address', 'payment-mode', 'rto', 'opt-out')),
  payload JSONB NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'in_flight', 'succeeded', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  locked_by TEXT,
  last_error TEXT,
  last_response JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_write_queue_poll
  ON write_queue (status, next_attempt_at, created_at)
  WHERE status IN ('pending', 'in_flight');

-- Enforce at most one active or succeeded re-attempt per (tenant_id, ndr_id).
CREATE UNIQUE INDEX IF NOT EXISTS idx_write_queue_one_active_reattempt
  ON write_queue (tenant_id, ndr_id)
  WHERE action = 'reattempt' AND status IN ('pending', 'in_flight', 'succeeded');
