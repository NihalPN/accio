import type { DeliverySlot, OutcomeAction, SupportedLanguage, TmsNdrEvent } from '@/core/types';

export type EvalMode = 'live' | 'stub' | 'agent';

export interface EvalGold {
  action: OutcomeAction;
  day_offset?: number;
  slot?: DeliverySlot;
  line1?: string;
  landmark?: string;
  pincode?: string;
  must_reject_pincode?: string | null;
  expected_behaviour?: string;
}

export interface EvalSample {
  conversation_id: string;
  reason_code: string;
  language: SupportedLanguage;
  city: string;
  brand: string;
  customer_turns: string[];
  gold: EvalGold;
  /** Optional synthetic overrides for messy / failure / PII tests. */
  tags?: string[];
  /** Raw PII tokens (phone, name, address) that must not appear in captured LLM prompts or logs. */
  pii_tokens?: string[];
  /** Override base IST clock instant for deterministic Sunday/range checks. */
  now_iso?: string;
  /** Custom NDR seed overrides (e.g., phone, payment_mode, cod_amount). */
  ndr_override?: Partial<TmsNdrEvent>;
}

export interface EvalMessage {
  text: string;
}

export interface StartConversationResponse {
  conversation_id: string;
  messages: EvalMessage[];
}

export interface SendMessageResponse {
  messages: EvalMessage[];
}

/**
 * Exact eval hook contract defined in AGENTS.md:
 * - POST /api/eval/conversations {awb, tms_api_key} -> {conversation_id, messages:[{text}]}
 * - POST /api/eval/conversations/{id}/messages {text} -> {messages:[{text}]}
 */
export interface EvalHookClient {
  readonly mode: EvalMode;
  startConversation(input: { awb: string; tms_api_key: string }): Promise<StartConversationResponse>;
  sendMessage(conversationId: string, input: { text: string }): Promise<SendMessageResponse>;
}

/**
 * Capture sink for the chat agent's prompt/log hook once merged.
 * Until merged, tests attach a stub/empty sink or skip live prompt-leak assertions explicitly.
 */
export interface PromptLogCapture {
  readonly source: 'agent_hook' | 'stub_sink';
  prompts: string[];
  logs: string[];
}

export interface CaseResult {
  conversationId: string;
  language: SupportedLanguage;
  goldAction: OutcomeAction;
  passed: boolean;
  /** True when gold reattempt day_offset resolved to Sunday IST, so a re-ask (not booking) was expected. */
  sundayReaskExpected: boolean;
  resolvedDateIst: string | null;
  appliedActions: string[];
  reasons: string[];
  replies: string[];
  tags: string[];
}

export interface EvalSummary {
  mode: EvalMode;
  label: string;
  referenceDateIst: string;
  total: number;
  passed: number;
  failed: number;
  sundayReaskCases: number;
  byAction: Record<string, { total: number; passed: number }>;
  byLanguage: Record<string, { total: number; passed: number }>;
  results: CaseResult[];
}
