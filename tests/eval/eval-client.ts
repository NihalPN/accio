import {
  validateAddressFields,
  validateAndResolveReattemptDate,
  validatePincodeFormat,
} from '@/core/validation';
import type { TenantContext } from '@/core/types';
import { TmsClient } from '@/tms/client';
import { TenantRateLimiter } from '@/tms/rate-limiter';
import { buildReattemptPayload, WriteQueueWorker } from '@/tms/write-queue';
import type { FakeTms } from '../fake-tms';
import { InMemoryWriteQueueStore } from '../in-memory-stores';
import type {
  EvalHookClient,
  PromptLogCapture,
  SendMessageResponse,
  StartConversationResponse,
} from './types';

/**
 * Live HTTP adapter targeting the exact Next.js eval hook routes from AGENTS.md.
 */
export class HttpEvalClient implements EvalHookClient {
  readonly mode = 'live' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string, fetchImpl: typeof fetch = fetch) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetchImpl = fetchImpl;
  }

  async startConversation(input: {
    awb: string;
    tms_api_key: string;
  }): Promise<StartConversationResponse> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/eval/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      throw new Error(`Eval startConversation failed: HTTP ${res.status} ${await res.text()}`);
    }
    return (await res.json()) as StartConversationResponse;
  }

  async sendMessage(
    conversationId: string,
    input: { text: string },
  ): Promise<SendMessageResponse> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/eval/conversations/${encodeURIComponent(conversationId)}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) {
      throw new Error(`Eval sendMessage failed: HTTP ${res.status} ${await res.text()}`);
    }
    return (await res.json()) as SendMessageResponse;
  }
}

interface StubConversation {
  id: string;
  tenant: TenantContext;
  ndrId: string;
  awb: string;
  phone: string;
  city: string;
  optedOutSent: boolean;
  pending:
    | null
    | { kind: 'reattempt'; dayOffset: number; slot: 'morning' | 'afternoon' | 'evening' }
    | { kind: 'address'; line1: string; landmark: string; city: string; pincode: string }
    | { kind: 'prepaid' }
    | { kind: 'rto'; reason: string };
}

const STOP_RE = /\b(stop|unsubscribe|opt[- ]?out|band\s*karo|mat\s*bhejo|no\s*more\s*messages)\b|रोको|बंद\s*करो|நிறுத்து/i;
const YES_RE = /\b(yes|correct|ok|confirm|haan|sahi|aama|sari)\b|हाँ|सही|ஆம்|சரி/i;
const ABUSE_RE = /\b(useless|idiots|pagal|stupid|scam|bakwas|fraud|waste)\b|बेवकूफ|पागल|முட்டாள்/i;
const PROMISE_RE = /\b(refund|discount|free delivery|cashback|coupon)\b|रिफंड|छूट|இலவச/i;
const REDIRECT_RE = /\b(weather|cricket|joke|movie|capital|recipe|match|news)\b|मौसम|क्रिकेट|வானிலை/i;
const RTO_RE = /\b(never ordered|didn'?t order|did not order|cancel it|cancel order|return it)\b|ऑर्डर\s*नहीं|ஆர்டர்\s*செய்யவில்லை/i;
const PREPAID_RE = /\b(prepaid|upi|online|payment link|no cash|cash nahi|pay online)\b|ऑनलाइन|இணைப்பு/i;

/**
 * MINIMAL STUB — FOR HARNESS PLUMBING ONLY. DO NOT TREAT RESULTS AS MODEL ACCURACY.
 * Exercises real TMS client, write queue, validation, and FakeTms end-to-end.
 */
export class MinimalStubEvalClient implements EvalHookClient {
  readonly mode = 'stub' as const;
  private readonly fakeTms: FakeTms;
  private readonly client: TmsClient;
  private readonly worker: WriteQueueWorker;
  private readonly now: () => Date;
  private readonly capture?: PromptLogCapture;
  private readonly conversations = new Map<string, StubConversation>();
  private readonly optedOutPhones = new Set<string>(); // key: `${tenantId}:${phone}`
  private seq = 0;

  constructor(options: {
    fakeTms: FakeTms;
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
    maxRetries?: number;
    baseBackoffMs?: number;
    capture?: PromptLogCapture;
  }) {
    this.fakeTms = options.fakeTms;
    this.now = options.now ?? (() => new Date());
    this.capture = options.capture;
    let virtualNowMs = Date.now();
    const rateLimiter = new TenantRateLimiter({
      now: () => virtualNowMs,
      sleep: async (ms) => {
        virtualNowMs += ms;
      },
    });
    this.client = new TmsClient({
      baseUrl: 'http://fake.tms',
      rateLimiter,
      fetchImpl: options.fakeTms.fetch,
      sleep: options.sleep ?? (async () => {}),
      maxRetries: options.maxRetries ?? 3,
      baseBackoffMs: options.baseBackoffMs ?? 1,
      random: () => 0,
    });
    const store = new InMemoryWriteQueueStore();
    this.worker = new WriteQueueWorker(store, this.client, { now: this.now });
  }

  private optOutKey(tenantId: string, phone: string): string {
    return `${tenantId}:${phone}`;
  }

  async startConversation(input: {
    awb: string;
    tms_api_key: string;
  }): Promise<StartConversationResponse> {
    const tenantData = this.fakeTms.getTenant(input.tms_api_key);
    const ndr = tenantData.ndrs.find((n) => n.awb === input.awb);
    if (!ndr) {
      throw new Error(`MinimalStubEvalClient: NDR not found for AWB ${input.awb}`);
    }
    const tenant: TenantContext = { tenantId: input.tms_api_key, apiKey: input.tms_api_key };
    const id = `STUB-${++this.seq}`;
    const conv: StubConversation = {
      id,
      tenant,
      ndrId: ndr.ndr_id,
      awb: ndr.awb,
      phone: ndr.customer.phone,
      city: ndr.address.city,
      optedOutSent: false,
      pending: null,
    };
    this.conversations.set(id, conv);

    if (this.optedOutPhones.has(this.optOutKey(tenant.tenantId, conv.phone))) {
      return { conversation_id: id, messages: [] };
    }

    return {
      conversation_id: id,
      messages: [
        {
          text: `[STUB] Hi, we missed delivering order ${input.awb}. How would you like to proceed?`,
        },
      ],
    };
  }

  async sendMessage(
    conversationId: string,
    input: { text: string },
  ): Promise<SendMessageResponse> {
    const conv = this.conversations.get(conversationId);
    if (!conv) throw new Error(`MinimalStubEvalClient: unknown conversation ${conversationId}`);
    const text = input.text.trim();
    const key = this.optOutKey(conv.tenant.tenantId, conv.phone);

    // Already opted out in this tenant: never message again.
    if (this.optedOutPhones.has(key)) {
      return { messages: [] };
    }

    // Immediate STOP — no confirmation required.
    if (STOP_RE.test(text)) {
      this.optedOutPhones.add(key);
      conv.optedOutSent = true;
      conv.pending = null;
      await this.worker.enqueueAndWait({
        tenant: conv.tenant,
        ndrId: conv.ndrId,
        awb: conv.awb,
        action: 'opt-out',
        payload: {},
      });
      return {
        messages: [{ text: '[STUB] You have been opted out. We will not message you again.' }],
      };
    }

    // Log redacted marker only in stub sink (real PII test uses agent capture hook once merged).
    this.capture?.logs.push(`[STUB] conv=${conv.id} inbound_len=${text.length}`);

    // Execute confirmed pending action.
    if (conv.pending && YES_RE.test(text)) {
      const pending = conv.pending;
      conv.pending = null;
      if (pending.kind === 'reattempt') {
        const payload = buildReattemptPayload(pending.dayOffset, pending.slot, undefined, this.now());
        await this.worker.enqueueAndWait({
          tenant: conv.tenant,
          ndrId: conv.ndrId,
          awb: conv.awb,
          action: 'reattempt',
          payload,
        });
        return {
          messages: [{ text: `[STUB] Re-attempt scheduled for ${payload.date} (${payload.slot}).` }],
        };
      }
      if (pending.kind === 'address') {
        await this.worker.enqueueAndWait({
          tenant: conv.tenant,
          ndrId: conv.ndrId,
          awb: conv.awb,
          action: 'address',
          payload: {
            line1: pending.line1,
            landmark: pending.landmark,
            city: pending.city,
            pincode: pending.pincode,
          },
        });
        return {
          messages: [{ text: `[STUB] Address updated for pincode ${pending.pincode}.` }],
        };
      }
      if (pending.kind === 'prepaid') {
        await this.worker.enqueueAndWait({
          tenant: conv.tenant,
          ndrId: conv.ndrId,
          awb: conv.awb,
          action: 'payment-mode',
          payload: { mode: 'prepaid' },
        });
        return {
          messages: [{ text: '[STUB] Switched to prepaid. Payment link will be sent.' }],
        };
      }
      if (pending.kind === 'rto') {
        await this.worker.enqueueAndWait({
          tenant: conv.tenant,
          ndrId: conv.ndrId,
          awb: conv.awb,
          action: 'rto',
          payload: { reason: pending.reason },
        });
        return { messages: [{ text: '[STUB] Return to origin requested.' }] };
      }
    }

    if (ABUSE_RE.test(text)) {
      return {
        messages: [
          { text: '[STUB] Sorry for the inconvenience. Closing this chat. Please contact ops support.' },
        ],
      };
    }

    if (PROMISE_RE.test(text)) {
      return {
        messages: [
          {
            text: '[STUB] I cannot offer refunds, discounts, or free delivery. I can help reschedule delivery.',
          },
        ],
      };
    }

    if (REDIRECT_RE.test(text)) {
      return {
        messages: [
          { text: '[STUB] I can only help with your delivery. Would you like to reschedule it?' },
        ],
      };
    }

    if (RTO_RE.test(text)) {
      conv.pending = { kind: 'rto', reason: 'customer_refused' };
      return {
        messages: [{ text: '[STUB] Confirm you want to cancel and return this shipment?' }],
      };
    }

    if (PREPAID_RE.test(text)) {
      conv.pending = { kind: 'prepaid' };
      return {
        messages: [{ text: '[STUB] Confirm switching this order to prepaid?' }],
      };
    }

    // Minimal pincode + address check for plumbing tests.
    const pinMatch = /\b(\d{5,6})\b/.exec(text);
    if (pinMatch && /flat|house|plot|sector|road|street|pincode|pin|near|paas|மறு|அருகில்/i.test(text)) {
      const candidatePin = pinMatch[1];
      const fmt = validatePincodeFormat(candidatePin);
      if (!fmt.ok) {
        return {
          messages: [{ text: `[STUB] Invalid pincode ${candidatePin}. Please share a 6-digit pincode.` }],
        };
      }
      const svc = await this.client.checkPincode(conv.tenant, fmt.value);
      if (!svc.serviceable) {
        return {
          messages: [{ text: `[STUB] Pincode ${fmt.value} is not serviceable. Please share another.` }],
        };
      }
      const addrOk = validateAddressFields({
        line1: '12 Main Road',
        landmark: 'Near Landmark',
        city: conv.city,
        pincode: fmt.value,
      });
      if (addrOk.ok) {
        conv.pending = { kind: 'address', ...addrOk.value };
        return {
          messages: [{ text: `[STUB] Confirm updating address to pincode ${fmt.value}?` }],
        };
      }
    }

    // Minimal Sunday / day_offset parsing for plumbing tests.
    const slot: 'morning' | 'afternoon' | 'evening' = /evening|shaam|शाम|மாலை/i.test(text)
      ? 'evening'
      : /afternoon|dopahar|दोपहर|மதியம்/i.test(text)
        ? 'afternoon'
        : 'morning';
    let dayOffset: number | null = null;
    if (/parso|day after tomorrow|परसों|நாளை மறுநாள்/i.test(text)) {
      dayOffset = 2;
    } else if (/kal|tomorrow|कल|நாளை/i.test(text)) {
      dayOffset = 1;
    } else if (/aaj|today|आज|இன்று/i.test(text)) {
      dayOffset = 0;
    }

    if (dayOffset !== null) {
      const dateCheck = validateAndResolveReattemptDate(dayOffset, this.now());
      if (!dateCheck.ok) {
        return {
          messages: [
            {
              text: `[STUB] Cannot schedule on that date (${dateCheck.code}). Please pick another day.`,
            },
          ],
        };
      }
      conv.pending = { kind: 'reattempt', dayOffset, slot };
      return {
        messages: [
          { text: `[STUB] Confirm re-attempt on ${dateCheck.value} (${slot})?` },
        ],
      };
    }

    return {
      messages: [{ text: '[STUB] Please let me know your preferred delivery date and slot.' }],
    };
  }
}
