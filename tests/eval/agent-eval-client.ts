import crypto from 'node:crypto';
import type {
  AppendMessageInput,
  ConversationRecord,
  ConversationRepository,
  TimelineRepository,
} from '@/core/contracts';
import type { ConversationState, Outcome, TenantContext, TmsNdrEvent } from '@/core/types';
import { ConversationAgent } from '@/agent/runner';
import type { AgentRunnerStore } from '@/agent/runner';
import type { StoredNdrEvent, StoredShipment } from '@/agent/db-store';
import { setTelemetryHooks } from '@/agent/telemetry';
import { TmsClient } from '@/tms/client';
import { TenantRateLimiter } from '@/tms/rate-limiter';
import { WriteQueueWorker } from '@/tms/write-queue';
import { InMemoryWriteQueueStore } from '../in-memory-stores';
import type { FakeTms } from '../fake-tms';
import type {
  EvalHookClient,
  PromptLogCapture,
  SendMessageResponse,
  StartConversationResponse,
} from './types';

interface MemoryMessage {
  sender: string;
}

/**
 * Fresh in-memory database for one eval run. Nothing is shared with a previous run.
 */
class FreshEvalDatabase {
  readonly conversations = new Map<string, ConversationRecord>();
  readonly messages = new Map<string, MemoryMessage[]>();
  readonly shipments = new Map<string, StoredShipment>();
  readonly ndrs = new Map<string, StoredNdrEvent>();
  readonly optedOut = new Set<string>();

  key(tenantId: string, id: string): string {
    return `${tenantId}:${id}`;
  }
}

export class AgentEvalClient implements EvalHookClient {
  readonly mode = 'agent' as const;
  private readonly db = new FreshEvalDatabase();
  private readonly agents = new Map<string, ConversationAgent>();
  private readonly client: TmsClient;
  private readonly llmFetch?: typeof fetch;

  constructor(
    private readonly fakeTms: FakeTms,
    options: {
      now?: () => Date;
      sleep?: (ms: number) => Promise<void>;
      maxRetries?: number;
      capture?: PromptLogCapture;
      fetchImpl?: typeof fetch;
    } = {},
  ) {
    this.llmFetch = options.fetchImpl;
    let virtualNow = Date.now();
    const sleep = async (ms: number) => {
      virtualNow += ms;
      if (options.sleep) await options.sleep(ms);
    };
    this.client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fakeTms.fetch,
      sleep,
      maxRetries: options.maxRetries ?? 4,
      rateLimiter: new TenantRateLimiter({
        now: () => virtualNow,
        sleep,
      }),
    });
    if (options.capture) {
      const capture = options.capture;
      setTelemetryHooks({
        onLlmPrompt: (event) => {
          capture.prompts.push(`${event.systemPrompt}\n${event.userPrompt}`);
        },
        onLog: (event) => {
          capture.logs.push(JSON.stringify(event));
        },
      });
    }
    this.now = options.now ?? (() => new Date());
  }

  private readonly now: () => Date;

  private tenant(apiKey: string): TenantContext {
    return { tenantId: apiKey, apiKey };
  }

  private agentFor(tenant: TenantContext): ConversationAgent {
    const existing = this.agents.get(tenant.tenantId);
    if (existing) return existing;
    const queue = new InMemoryWriteQueueStore();
    queue.setTenantApiKey(tenant.tenantId, tenant.apiKey);
    const worker = new WriteQueueWorker(queue, this.client, { now: this.now });
    const db = this.db;
    const store: AgentRunnerStore = {
      hasAgentMessage: async (id) => (db.messages.get(id) ?? []).some((m) => m.sender === 'agent'),
      setLanguage: async (tenantId, id, language) => {
        const conv = db.conversations.get(db.key(tenantId, id));
        if (conv) conv.language = language;
      },
      setPendingState: async (tenantId, id, state, draft) => {
        const conv = db.conversations.get(db.key(tenantId, id));
        if (!conv) return;
        conv.state = state;
        conv.outcomePayload = draft;
        conv.updatedAt = this.now();
      },
      addLlmCost: async (tenantId, id, cost) => {
        const conv = db.conversations.get(db.key(tenantId, id));
        if (conv) conv.llmCostInr += cost;
      },
      getShipment: async (tenantId, awb) => db.shipments.get(db.key(tenantId, awb)) ?? null,
      getNdrEvent: async (tenantId, ndrId) => db.ndrs.get(db.key(tenantId, ndrId)) ?? null,
      getLatestNdrForAwb: async (tenantId, awb) => {
        const matches = [...db.ndrs.values()].filter((n) => n.tenantId === tenantId && n.awb === awb);
        matches.sort((a, b) => b.attemptNo - a.attemptNo);
        return matches[0] ?? null;
      },
      ingestNdrEvent: async (tenantId, event) => this.ingest(tenantId, event),
      listNdrsByAwb: async (t, awb) => (await this.client.listNdrsByAwb(t, awb)).data,
    };
    const conversations = this.conversationRepo();
    const timeline = this.timelineRepo();
    const agent = new ConversationAgent({
      conversations,
      timeline,
      tmsGateway: {
        checkPincode: (t, pin) => this.client.checkPincode(t, pin),
        getShipment: (t, awb) => this.client.getShipment(t, awb),
        pollOpenNdrs: (t) => this.client.pollAllOpenNdrs(t),
        enqueueWrite: (input) => worker.enqueue(input),
        enqueueWriteAndWait: (input) => worker.enqueueAndWait(input),
      },
      store,
      now: this.now,
      fetchImpl: this.llmFetch,
    });
    this.agents.set(tenant.tenantId, agent);
    return agent;
  }

  private ingest(tenantId: string, event: TmsNdrEvent): 'inserted' | 'duplicate' {
    const shipmentKey = this.db.key(tenantId, event.awb);
    this.db.shipments.set(shipmentKey, {
      tenantId,
      awb: event.awb,
      brand: event.brand,
      paymentMode: event.payment_mode,
      codAmount: event.cod_amount,
      customerName: event.customer.name,
      customerPhone: event.customer.phone,
      preferredLanguage: event.customer.preferred_language,
      addressLine1: event.address.line1,
      addressCity: event.address.city,
      addressPincode: event.address.pincode,
      optedOut: false,
    });
    const ndrKey = this.db.key(tenantId, event.ndr_id);
    if (this.db.ndrs.has(ndrKey)) return 'duplicate';
    this.db.ndrs.set(ndrKey, {
      tenantId,
      ndrId: event.ndr_id,
      awb: event.awb,
      reasonCode: event.reason_code,
      courierRemark: event.courier_remark,
      attemptNo: event.attempt_no,
      attemptedAt: new Date(event.attempted_at),
      status: 'open',
    });
    return 'inserted';
  }

  private conversationRepo(): ConversationRepository {
    const db = this.db;
    const now = this.now;
    return {
      getOrCreateByNdr: async (tenantId, ndrId, awb) => {
        const key = db.key(tenantId, ndrId);
        const existing = [...db.conversations.values()].find((c) => c.tenantId === tenantId && c.ndrId === ndrId);
        if (existing) return existing;
        const conv: ConversationRecord = {
          id: crypto.randomUUID(),
          tenantId,
          ndrId,
          awb,
          language: null,
          state: 'active',
          humanTakeover: false,
          reminderSent: false,
          outcomeAction: null,
          outcomePayload: null,
          llmCostInr: 0,
          resolvedAt: null,
          createdAt: now(),
          updatedAt: now(),
        };
        db.conversations.set(db.key(tenantId, conv.id), conv);
        void key;
        return conv;
      },
      getById: async (tenantId, id) => db.conversations.get(db.key(tenantId, id)) ?? null,
      appendMessage: async (input: AppendMessageInput) => {
        const list = db.messages.get(input.conversationId) ?? [];
        list.push({ sender: input.sender });
        db.messages.set(input.conversationId, list);
        return { id: crypto.randomUUID(), createdAt: now() };
      },
      setTakeover: async () => {},
      recordOutcome: async (tenantId, id, outcome: Outcome) => {
        const conv = db.conversations.get(db.key(tenantId, id));
        if (!conv) return;
        conv.outcomeAction = outcome.action;
        conv.outcomePayload = outcome as unknown as Record<string, unknown>;
        conv.state = outcome.action === 'close_politely' ? 'closed' : outcome.action === 'no_reply' ? 'handed_to_ops' : 'resolved';
        conv.resolvedAt = conv.state === 'resolved' ? now() : conv.resolvedAt;
      },
      isOptedOut: async (tenantId, phone) => db.optedOut.has(db.key(tenantId, phone)),
      recordOptOut: async (tenantId, phone) => {
        db.optedOut.add(db.key(tenantId, phone));
      },
    };
  }

  private timelineRepo(): TimelineRepository {
    return {
      appendEvent: async (input) => ({
        id: crypto.randomUUID(),
        tenantId: input.tenantId,
        awb: input.awb,
        ndrId: input.ndrId ?? null,
        eventType: input.eventType,
        summary: input.summary,
        metadata: input.metadata ?? {},
        createdAt: this.now(),
      }),
      getShipmentTimeline: async () => [],
    };
  }

  async startConversation(input: {
    awb: string;
    tms_api_key: string;
  }): Promise<StartConversationResponse> {
    const tenant = this.tenant(input.tms_api_key);
    const result = await this.agentFor(tenant).startConversation(tenant, input.awb, { freshForEval: true });
    return {
      conversation_id: result.conversationId,
      messages: result.messages.map((m) => ({ text: m.text })),
    };
  }

  async sendMessage(conversationId: string, input: { text: string }): Promise<SendMessageResponse> {
    const conv = [...this.db.conversations.values()].find((c) => c.id === conversationId);
    if (!conv) throw new Error(`Unknown conversation ${conversationId}`);
    const tenant = this.tenant(conv.tenantId);
    const result = await this.agentFor(tenant).handleInboundMessage(tenant, conversationId, input.text);
    return { messages: result.messages.map((m) => ({ text: m.text })) };
  }
}
