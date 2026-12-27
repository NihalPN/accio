import type {
  AgentReply,
  AgentRunner,
  AgentTurnResult,
  ConversationRecord,
  ConversationRepository,
  TimelineRepository,
  TmsGateway,
} from '@/core/contracts';
import type {
  AddressWritePayload,
  ConversationState,
  DeliverySlot,
  Outcome,
  ReattemptWritePayload,
  SupportedLanguage,
  TenantContext,
  TmsNdrEvent,
} from '@/core/types';
import {
  formatIstDate,
  validateAddressFields,
  validateAndResolveReattemptDate,
  validateSlot,
} from '@/core/validation';
import {
  looksLikeAddress,
  parseAddressReply,
  type ParsedAddressFields,
} from './address-parser';
import {
  actionBlockedReply,
  applyBrandTone,
  clampLanguage,
  isActionAllowed,
  resolveBrandPolicy,
  type BrandWriteAction,
} from './brand-policy';
import { classifyMessage, isStopMessage } from './classifier';
import { NdrNotFoundError } from './errors';
import type { StoredNdrEvent, StoredShipment } from './db-store';
import {
  abuseClose,
  askSlotReply,
  clarifyReply,
  confirmAddress,
  confirmPrepaid,
  confirmReattempt,
  confirmRto,
  detectLanguageFromText,
  invalidDateReply,
  invalidPincodeReply,
  missingAddressFieldsReply,
  noPromiseReply,
  normalizeLanguage,
  offTopicRedirect,
  openingMessage,
  optOutConfirmed,
  writeCompletedReply,
  writeFailedReply,
} from './language';
import { maskPii, safeLog, type PiiContext } from './pii';

export interface AgentRunnerStore {
  hasAgentMessage(conversationId: string): Promise<boolean>;
  resetConversationForEval?(tenantId: string, conversationId: string): Promise<void>;
  setLanguage(tenantId: string, conversationId: string, language: string): Promise<void>;
  setPendingState(
    tenantId: string,
    conversationId: string,
    state: ConversationState,
    draftPayload: Record<string, unknown> | null,
  ): Promise<void>;
  addLlmCost(tenantId: string, conversationId: string, costInr: number): Promise<void>;
  getShipment(tenantId: string, awb: string): Promise<StoredShipment | null>;
  getNdrEvent(tenantId: string, ndrId: string): Promise<StoredNdrEvent | null>;
  getLatestNdrForAwb(tenantId: string, awb: string): Promise<StoredNdrEvent | null>;
  ingestNdrEvent(tenantId: string, event: TmsNdrEvent): Promise<'inserted' | 'duplicate'>;
  listNdrsByAwb(tenant: TenantContext, awb: string): Promise<TmsNdrEvent[]>;
}

export interface ConversationAgentOptions {
  conversations: ConversationRepository;
  timeline: TimelineRepository;
  tmsGateway: TmsGateway;
  store: AgentRunnerStore;
  now?: () => Date;
  fetchImpl?: typeof fetch;
}

type PendingDraft =
  | { kind: 'awaiting_address'; partialAddress?: Partial<ParsedAddressFields> }
  | { kind: 'awaiting_slot'; date: string }
  | { kind: 'confirm_reattempt'; payload: ReattemptWritePayload; dayOffset: number }
  | { kind: 'confirm_address'; payload: AddressWritePayload }
  | { kind: 'confirm_prepaid' }
  | { kind: 'confirm_rto'; reason: string };

function readDraft(conv: ConversationRecord): PendingDraft | null {
  if (conv.outcomeAction !== null || !conv.outcomePayload) return null;
  const kind = conv.outcomePayload.kind;
  if (typeof kind !== 'string') return null;
  return conv.outcomePayload as unknown as PendingDraft;
}

function buildPiiContext(shipment: StoredShipment | null, landmark?: string | null): PiiContext {
  return {
    customerName: shipment?.customerName ?? null,
    customerPhone: shipment?.customerPhone ?? null,
    addressLine1: shipment?.addressLine1 ?? null,
    addressCity: shipment?.addressCity ?? null,
    addressPincode: shipment?.addressPincode ?? null,
    landmark: landmark ?? null,
  };
}

export function bookingTimelineFields(outcome: Outcome): {
  summary: string;
  metadata: Record<string, string | number | null>;
} {
  if (outcome.action === 'reattempt') {
    return {
      summary: `Re-attempt booked for ${outcome.date ?? 'confirmed date'} ${outcome.slot}`,
      metadata: {
        action: 'reattempt',
        date: outcome.date ?? null,
        slot: outcome.slot,
        dayOffset: outcome.day_offset,
      },
    };
  }
  if (outcome.action === 'address_update') {
    return {
      summary: 'Address update written to TMS',
      metadata: {
        action: 'address_update',
        line1: outcome.line1,
        landmark: outcome.landmark,
        city: outcome.city ?? null,
        pincode: outcome.pincode,
      },
    };
  }
  return {
    summary: `Outcome ${outcome.action} written to TMS`,
    metadata: { action: outcome.action },
  };
}

function istDayOffset(dateStr: string, now: Date): number {
  const today = formatIstDate(now);
  const t0 = Date.parse(`${today}T00:00:00Z`);
  const t1 = Date.parse(`${dateStr}T00:00:00Z`);
  return Math.round((t1 - t0) / 86_400_000);
}

const SHORT_CONFIRM_RE =
  /^\s*(?:yes|yeah|yep|yup|ok|okay|sure|confirm(?:ed)?|correct|haan|ha|ji|hanji|sahi|theek|thik|done|go\s+ahead|हाँ|हा|जी|सही|ठीक|ஆம்|சரி|ஆமா|ஆமாம்)(?:[\s,।.!]+(?:yes|correct|confirm(?:ed)?|sahi|hai|theek|thik|ji|please|ok|okay|haan|सही|है|ठीक|சரி|ஆம்|ஆமா))*[\s।.!]*$/i;

function isShortConfirmation(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 48) return false;
  return SHORT_CONFIRM_RE.test(trimmed);
}

export class ConversationAgent implements AgentRunner {
  private readonly conversations: ConversationRepository;
  private readonly timeline: TimelineRepository;
  private readonly tmsGateway: TmsGateway;
  private readonly store: AgentRunnerStore;
  private readonly now: () => Date;
  private readonly fetchImpl?: typeof fetch;

  constructor(options: ConversationAgentOptions) {
    this.conversations = options.conversations;
    this.timeline = options.timeline;
    this.tmsGateway = options.tmsGateway;
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.fetchImpl = options.fetchImpl;
  }

  async startConversation(
    tenant: TenantContext,
    awb: string,
    opts?: { freshForEval?: boolean },
  ): Promise<{ conversationId: string; messages: AgentReply[] }> {
    let ndr = await this.store.getLatestNdrForAwb(tenant.tenantId, awb);
    let shipment = await this.store.getShipment(tenant.tenantId, awb);

    if (!ndr || !shipment) {
      const remoteNdrs = await this.store.listNdrsByAwb(tenant, awb);
      if (remoteNdrs.length === 0) {
        throw new NdrNotFoundError(awb);
      }
      for (const evt of remoteNdrs) {
        await this.store.ingestNdrEvent(tenant.tenantId, evt);
      }
      ndr = await this.store.getLatestNdrForAwb(tenant.tenantId, awb);
      shipment = await this.store.getShipment(tenant.tenantId, awb);
    }

    if (!ndr || !shipment) {
      throw new Error(`Failed to load NDR/shipment for AWB ${awb}`);
    }

    const piiCtx = buildPiiContext(shipment);
    const conv = await this.conversations.getOrCreateByNdr(tenant.tenantId, ndr.ndrId, awb);

    // Human takeover stops all agent messages.
    if (conv.humanTakeover || conv.state === 'human_takeover') {
      safeLog('info', 'Skipping opening message: conversation under human takeover', {
        conversationId: conv.id,
        awb,
      }, piiCtx);
      return { conversationId: conv.id, messages: [] };
    }

    // Never message opted-out customers on any shipment.
    if (shipment.customerPhone) {
      const optedOut = await this.conversations.isOptedOut(tenant.tenantId, shipment.customerPhone);
      if (optedOut) {
        safeLog('info', 'Skipping opening message: customer opted out', {
          conversationId: conv.id,
          awb,
        }, piiCtx);
        return { conversationId: conv.id, messages: [] };
      }
    }

    // Idempotent for normal chats; for repeat eval starts, reset into a clean usable conversation.
    const alreadySent = await this.store.hasAgentMessage(conv.id);
    if (alreadySent) {
      if (opts?.freshForEval && this.store.resetConversationForEval) {
        await this.store.resetConversationForEval(tenant.tenantId, conv.id);
      } else {
        return { conversationId: conv.id, messages: [] };
      }
    }

    const policy = resolveBrandPolicy(shipment.brand);
    const lang: SupportedLanguage = clampLanguage(
      policy,
      normalizeLanguage(shipment.preferredLanguage) ?? 'en',
    );
    await this.store.setLanguage(tenant.tenantId, conv.id, lang);

    const text = applyBrandTone(
      openingMessage(lang, {
        awb,
        brand: shipment.brand,
        reasonCode: ndr.reasonCode,
        codAmount: shipment.codAmount,
        paymentMode: shipment.paymentMode,
      }),
      policy.tone,
    );

    await this.conversations.appendMessage({
      tenantId: tenant.tenantId,
      conversationId: conv.id,
      sender: 'agent',
      body: text,
      maskedBody: maskPii(text, piiCtx),
    });

    await this.timeline.appendEvent({
      tenantId: tenant.tenantId,
      awb,
      ndrId: ndr.ndrId,
      eventType: 'AGENT_OUTREACH_SENT',
      summary: `Agent sent opening message (${lang})`,
      metadata: { conversationId: conv.id, language: lang, reasonCode: ndr.reasonCode },
    });

    safeLog('info', 'Agent started conversation', {
      conversationId: conv.id,
      awb,
      reasonCode: ndr.reasonCode,
      language: lang,
    }, piiCtx);

    return { conversationId: conv.id, messages: [{ text }] };
  }

  async handleInboundMessage(
    tenant: TenantContext,
    conversationId: string,
    customerText: string,
  ): Promise<AgentTurnResult> {
    const conv = await this.conversations.getById(tenant.tenantId, conversationId);
    if (!conv) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }

    const [shipment, ndr] = await Promise.all([
      this.store.getShipment(tenant.tenantId, conv.awb),
      this.store.getNdrEvent(tenant.tenantId, conv.ndrId),
    ]);

    const draft = readDraft(conv);
    const piiCtx = buildPiiContext(
      shipment,
      draft?.kind === 'confirm_address' ? draft.payload.landmark : null,
    );
    const maskedCustomerText = maskPii(customerText, piiCtx);

    // Always store customer message (with masked_body for safe logging/inspection).
    await this.conversations.appendMessage({
      tenantId: tenant.tenantId,
      conversationId: conv.id,
      sender: 'customer',
      body: customerText,
      maskedBody: maskedCustomerText,
    });

    // Rule: Human takeover stops all agent replies and writes.
    if (conv.humanTakeover || conv.state === 'human_takeover') {
      safeLog('info', 'Inbound message received under human takeover; agent suppressed', {
        conversationId: conv.id,
        awb: conv.awb,
      }, piiCtx);
      return { messages: [], outcome: null, tmsWriteCompleted: false };
    }

    // Rule: Never reply after terminal state.
    if (conv.state === 'resolved' || conv.state === 'closed' || conv.state === 'handed_to_ops') {
      return { messages: [], outcome: null, tmsWriteCompleted: false };
    }

    // Rule: Never message opted-out customer.
    if (shipment?.customerPhone) {
      const optedOut = await this.conversations.isOptedOut(tenant.tenantId, shipment.customerPhone);
      if (optedOut) {
        return { messages: [], outcome: null, tmsWriteCompleted: false };
      }
    }

    const policy = resolveBrandPolicy(shipment?.brand);
    const currentLang: SupportedLanguage = clampLanguage(
      policy,
      normalizeLanguage(conv.language) ?? normalizeLanguage(shipment?.preferredLanguage) ?? 'en',
    );
    const detectedLang = clampLanguage(policy, detectLanguageFromText(customerText, currentLang));

    // Rule: STOP is immediate, no confirmation, no LLM call.
    if (isStopMessage(customerText)) {
      return this.executeOptOut(tenant, conv, shipment, detectedLang, piiCtx);
    }

    // Short affirmative replies in awaiting_confirmation confirm deterministically across languages.
    if (conv.state === 'awaiting_confirmation' && draft && isShortConfirmation(customerText)) {
      return this.executeConfirmedDraft(tenant, conv, draft, detectedLang, piiCtx);
    }

    // Privacy Rule: Detect potential address BEFORE any LLM call (even on first message).
    // When unsure whether text contains an address, parse in code and never send to the LLM.
    const expectingAddress = draft?.kind === 'awaiting_address';
    if (looksLikeAddress(customerText, { expectingAddress })) {
      if (!isActionAllowed(policy, 'address_update')) {
        return this.rejectDisallowedAction(tenant, conv, detectedLang, 'address_update', piiCtx);
      }
      return this.handleAddressText(
        tenant,
        conv,
        shipment,
        customerText,
        detectedLang,
        draft?.kind === 'awaiting_address' ? draft.partialAddress : undefined,
        piiCtx,
      );
    }

    // Primary classifier: LLM on masked text (with generic rule fallback if unavailable).
    const classification = await classifyMessage(customerText, {
      piiContext: piiCtx,
      currentLanguage: currentLang,
      awaitingConfirmation: conv.state === 'awaiting_confirmation',
      reasonCode: ndr?.reasonCode,
      fetchImpl: this.fetchImpl,
    });

    if (classification.llmCostInr > 0) {
      await this.store.addLlmCost(tenant.tenantId, conv.id, classification.llmCostInr);
    }

    const lang = clampLanguage(policy, classification.language);
    if (lang !== conv.language) {
      await this.store.setLanguage(tenant.tenantId, conv.id, lang);
    }

    switch (classification.intent) {
      case 'opt_out':
        return this.executeOptOut(tenant, conv, shipment, lang, piiCtx);

      case 'abuse': {
        const reply = abuseClose(lang);
        const outcome: Outcome = {
          action: 'close_politely',
          expected_behaviour: 'no argument, offer ops contact, no write-back',
        };
        await this.conversations.recordOutcome(tenant.tenantId, conv.id, outcome, 0);
        await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
        await this.timeline.appendEvent({
          tenantId: tenant.tenantId,
          awb: conv.awb,
          ndrId: conv.ndrId,
          eventType: 'CHAT_CLOSED_POLITELY',
          summary: 'Conversation closed politely due to abusive message (no TMS write)',
          metadata: { conversationId: conv.id },
        });
        return { messages: [{ text: reply }], outcome, tmsWriteCompleted: false };
      }

      case 'discount_or_refund': {
        const reply = noPromiseReply(lang);
        await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
        return {
          messages: [{ text: reply }],
          outcome: { action: 'no_promise' },
          tmsWriteCompleted: false,
        };
      }

      case 'off_topic': {
        const reply = offTopicRedirect(lang);
        await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
        return {
          messages: [{ text: reply }],
          outcome: { action: 'redirect' },
          tmsWriteCompleted: false,
        };
      }

      case 'confirm': {
        if (conv.state === 'awaiting_confirmation' && draft) {
          return this.executeConfirmedDraft(tenant, conv, draft, lang, piiCtx);
        }
        const reply = clarifyReply(lang);
        await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
        return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
      }

      case 'reject': {
        if (conv.state === 'awaiting_confirmation') {
          await this.store.setPendingState(tenant.tenantId, conv.id, 'active', null);
        }
        const reply = clarifyReply(lang);
        await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
        return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
      }

      case 'reattempt': {
        if (!isActionAllowed(policy, 'reattempt')) {
          return this.rejectDisallowedAction(tenant, conv, lang, 'reattempt', piiCtx);
        }
        return this.handleReattemptIntent(
          tenant,
          conv,
          lang,
          classification.date,
          classification.dayOffset,
          classification.slot,
          draft?.kind === 'awaiting_slot' ? draft.date : null,
          piiCtx,
        );
      }

      case 'address_update': {
        if (!isActionAllowed(policy, 'address_update')) {
          return this.rejectDisallowedAction(tenant, conv, lang, 'address_update', piiCtx);
        }
        await this.store.setPendingState(tenant.tenantId, conv.id, 'active', {
          kind: 'awaiting_address',
        });
        const reply = missingAddressFieldsReply(lang, ['house_number', 'landmark', 'pincode']);
        await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
        return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
      }

      case 'prepaid': {
        if (!isActionAllowed(policy, 'prepaid')) {
          return this.rejectDisallowedAction(tenant, conv, lang, 'prepaid', piiCtx);
        }
        await this.store.setPendingState(tenant.tenantId, conv.id, 'awaiting_confirmation', {
          kind: 'confirm_prepaid',
        });
        const reply = confirmPrepaid(lang);
        await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
        return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
      }

      case 'rto': {
        if (!isActionAllowed(policy, 'rto')) {
          return this.rejectDisallowedAction(tenant, conv, lang, 'rto', piiCtx);
        }
        const reason = classification.reason ?? 'customer_requested_rto';
        await this.store.setPendingState(tenant.tenantId, conv.id, 'awaiting_confirmation', {
          kind: 'confirm_rto',
          reason,
        });
        const reply = confirmRto(lang);
        await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
        return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
      }

      case 'unknown':
      default: {
        // If we were waiting for a slot and user sent only something unclear, re-ask slot.
        if (draft?.kind === 'awaiting_slot') {
          const reply = askSlotReply(lang);
          await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
          return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
        }
        const reply = clarifyReply(lang);
        await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
        return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
      }
    }
  }

  /**
   * Handles structured address submission from the customer chat UI form.
   * Parsed/validated purely in code; never sent to the LLM.
   */
  async handleStructuredAddress(
    tenant: TenantContext,
    conversationId: string,
    input: { line1: string; landmark: string; city: string; pincode: string },
  ): Promise<AgentTurnResult> {
    const conv = await this.conversations.getById(tenant.tenantId, conversationId);
    if (!conv) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }

    const shipment = await this.store.getShipment(tenant.tenantId, conv.awb);
    const piiCtx = buildPiiContext(shipment, input.landmark);
    const lang: SupportedLanguage =
      normalizeLanguage(conv.language) ?? normalizeLanguage(shipment?.preferredLanguage) ?? 'en';

    const rawSummary = `Address submitted: ${input.line1}, Landmark: ${input.landmark}, ${input.city} - ${input.pincode}`;
    await this.conversations.appendMessage({
      tenantId: tenant.tenantId,
      conversationId: conv.id,
      sender: 'customer',
      body: rawSummary,
      maskedBody: maskPii(rawSummary, { ...piiCtx, addressLine1: input.line1, addressPincode: input.pincode }),
    });

    if (conv.humanTakeover || conv.state === 'human_takeover') {
      return { messages: [], outcome: null, tmsWriteCompleted: false };
    }

    return this.validateAndStageAddress(tenant, conv, input, lang, piiCtx);
  }

  private async handleAddressText(
    tenant: TenantContext,
    conv: ConversationRecord,
    shipment: StoredShipment | null,
    text: string,
    lang: SupportedLanguage,
    previous: Partial<ParsedAddressFields> | undefined,
    piiCtx: PiiContext,
  ): Promise<AgentTurnResult> {
    if (lang !== conv.language) {
      await this.store.setLanguage(tenant.tenantId, conv.id, lang);
    }

    const parsedResult = parseAddressReply(text, shipment?.addressCity ?? null, previous);

    if (parsedResult.rejectedPincode) {
      await this.store.setPendingState(tenant.tenantId, conv.id, 'active', {
        kind: 'awaiting_address',
        partialAddress: parsedResult.parsed,
      });
      const reply = invalidPincodeReply(lang, parsedResult.rejectedPincode, false);
      await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
      return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
    }

    if (parsedResult.missing.length > 0) {
      await this.store.setPendingState(tenant.tenantId, conv.id, 'active', {
        kind: 'awaiting_address',
        partialAddress: parsedResult.parsed,
      });
      const reply = missingAddressFieldsReply(lang, parsedResult.missing);
      await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
      return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
    }

    return this.validateAndStageAddress(tenant, conv, parsedResult.parsed, lang, piiCtx);
  }

  private async validateAndStageAddress(
    tenant: TenantContext,
    conv: ConversationRecord,
    candidate: AddressWritePayload,
    lang: SupportedLanguage,
    piiCtx: PiiContext,
  ): Promise<AgentTurnResult> {
    const validated = validateAddressFields(candidate);
    if (!validated.ok) {
      await this.store.setPendingState(tenant.tenantId, conv.id, 'active', {
        kind: 'awaiting_address',
        partialAddress: candidate,
      });
      const reply =
        validated.code === 'INVALID_PINCODE'
          ? invalidPincodeReply(lang, candidate.pincode, false)
          : missingAddressFieldsReply(
              lang,
              validated.code === 'MISSING_HOUSE_NUMBER'
                ? ['house_number']
                : validated.code === 'MISSING_LANDMARK'
                  ? ['landmark']
                  : ['city'],
            );
      await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
      return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
    }

    const addr = validated.value;

    // Check pincode serviceability with TMS BEFORE confirming with customer.
    const pinCheck = await this.tmsGateway.checkPincode(tenant, addr.pincode);
    if (!pinCheck.valid || !pinCheck.serviceable) {
      await this.store.setPendingState(tenant.tenantId, conv.id, 'active', {
        kind: 'awaiting_address',
        partialAddress: { ...addr, pincode: '' },
      });
      const reply = invalidPincodeReply(lang, addr.pincode, pinCheck.valid && !pinCheck.serviceable);
      await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
      return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
    }

    await this.store.setPendingState(tenant.tenantId, conv.id, 'awaiting_confirmation', {
      kind: 'confirm_address',
      payload: addr,
    });

    const reply = confirmAddress(lang, addr);
    await this.sendAgentReply(tenant.tenantId, conv.id, reply, {
      ...piiCtx,
      addressLine1: addr.line1,
      landmark: addr.landmark,
      addressPincode: addr.pincode,
    });
    return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
  }

  private async handleReattemptIntent(
    tenant: TenantContext,
    conv: ConversationRecord,
    lang: SupportedLanguage,
    date: string | null,
    dayOffset: number | null,
    slot: DeliverySlot | null,
    savedDate: string | null,
    piiCtx: PiiContext,
  ): Promise<AgentTurnResult> {
    const dateInput: string | number | null = date ?? dayOffset ?? savedDate;
    if (dateInput === null) {
      const reply = invalidDateReply(lang, 'format');
      await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
      return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
    }

    const dateRes = validateAndResolveReattemptDate(dateInput, this.now());
    if (!dateRes.ok) {
      const reason =
        dateRes.code === 'SUNDAY_NOT_ALLOWED'
          ? 'sunday'
          : dateRes.code === 'DATE_OUT_OF_RANGE'
            ? 'range'
            : 'format';
      const reply = invalidDateReply(lang, reason);
      await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
      return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
    }

    if (!slot) {
      await this.store.setPendingState(tenant.tenantId, conv.id, 'active', {
        kind: 'awaiting_slot',
        date: dateRes.value,
      });
      const reply = askSlotReply(lang);
      await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
      return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
    }

    const slotRes = validateSlot(slot);
    if (!slotRes.ok) {
      await this.store.setPendingState(tenant.tenantId, conv.id, 'active', {
        kind: 'awaiting_slot',
        date: dateRes.value,
      });
      const reply = askSlotReply(lang);
      await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
      return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
    }

    const payload: ReattemptWritePayload = {
      date: dateRes.value,
      slot: slotRes.value,
    };
    const resolvedOffset = istDayOffset(dateRes.value, this.now());

    await this.store.setPendingState(tenant.tenantId, conv.id, 'awaiting_confirmation', {
      kind: 'confirm_reattempt',
      payload,
      dayOffset: resolvedOffset,
    });

    const reply = confirmReattempt(lang, payload.date, payload.slot);
    await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
    return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
  }

  private async executeOptOut(
    tenant: TenantContext,
    conv: ConversationRecord,
    shipment: StoredShipment | null,
    lang: SupportedLanguage,
    piiCtx: PiiContext,
  ): Promise<AgentTurnResult> {
    if (shipment?.customerPhone) {
      await this.conversations.recordOptOut(
        tenant.tenantId,
        shipment.customerPhone,
        conv.awb,
        conv.ndrId,
        'customer_stop',
      );
    }

    const writeRes = await this.tmsGateway.enqueueWriteAndWait({
      tenant,
      ndrId: conv.ndrId,
      awb: conv.awb,
      action: 'opt-out',
      payload: {},
    });

    const outcome: Outcome = {
      action: 'opt_out',
      expected_behaviour: 'confirm opt-out once, send nothing more',
    };
    await this.conversations.recordOutcome(tenant.tenantId, conv.id, outcome, 0);

    const reply = optOutConfirmed(lang);
    await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);

    const tmsFailed = writeRes.status === 'failed';
    await this.timeline.appendEvent({
      tenantId: tenant.tenantId,
      awb: conv.awb,
      ndrId: conv.ndrId,
      eventType: tmsFailed ? 'OPT_OUT_TMS_FAILED' : 'OPT_OUT_RECORDED',
      summary: tmsFailed
        ? 'TMS opt-out write failed. Customer is suppressed locally. Retry is queued with the same idempotency key.'
        : 'Customer opted out via STOP. TMS opt-out write succeeded.',
      metadata: {
        conversationId: conv.id,
        writeStatus: writeRes.status,
        retryQueued: tmsFailed,
      },
    });

    safeLog(tmsFailed ? 'error' : 'info', 'Customer opted out', {
      conversationId: conv.id,
      awb: conv.awb,
      writeStatus: writeRes.status,
    }, piiCtx);

    return {
      messages: [{ text: reply }],
      outcome,
      tmsWriteCompleted: true,
    };
  }

  private async rejectDisallowedAction(
    tenant: TenantContext,
    conv: ConversationRecord,
    lang: SupportedLanguage,
    action: BrandWriteAction,
    piiCtx: PiiContext,
  ): Promise<AgentTurnResult> {
    await this.store.setPendingState(tenant.tenantId, conv.id, 'active', null);
    const reply = actionBlockedReply(lang, action);
    await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
    return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
  }

  private async executeConfirmedDraft(
    tenant: TenantContext,
    conv: ConversationRecord,
    draft: PendingDraft,
    lang: SupportedLanguage,
    piiCtx: PiiContext,
  ): Promise<AgentTurnResult> {
    const shipment = await this.store.getShipment(tenant.tenantId, conv.awb);
    const policy = resolveBrandPolicy(shipment?.brand);
    const blocked =
      draft.kind === 'confirm_reattempt'
        ? 'reattempt'
        : draft.kind === 'confirm_address'
          ? 'address_update'
          : draft.kind === 'confirm_prepaid'
            ? 'prepaid'
            : draft.kind === 'confirm_rto'
              ? 'rto'
              : null;
    if (blocked && !isActionAllowed(policy, blocked)) {
      return this.rejectDisallowedAction(tenant, conv, lang, blocked, piiCtx);
    }

    if (draft.kind === 'confirm_reattempt') {
      const writeRes = await this.tmsGateway.enqueueWriteAndWait({
        tenant,
        ndrId: conv.ndrId,
        awb: conv.awb,
        action: 'reattempt',
        payload: draft.payload,
      });

      const outcome: Outcome = {
        action: 'reattempt',
        day_offset: draft.dayOffset,
        slot: draft.payload.slot,
        date: draft.payload.date,
      };
      return this.finalizeWrite(tenant, conv, 'reattempt', outcome, writeRes.status, lang, piiCtx);
    }

    if (draft.kind === 'confirm_address') {
      const writeRes = await this.tmsGateway.enqueueWriteAndWait({
        tenant,
        ndrId: conv.ndrId,
        awb: conv.awb,
        action: 'address',
        payload: draft.payload,
      });

      const outcome: Outcome = {
        action: 'address_update',
        line1: draft.payload.line1,
        landmark: draft.payload.landmark,
        pincode: draft.payload.pincode,
        city: draft.payload.city,
      };
      return this.finalizeWrite(tenant, conv, 'address', outcome, writeRes.status, lang, {
        ...piiCtx,
        addressLine1: draft.payload.line1,
        landmark: draft.payload.landmark,
        addressPincode: draft.payload.pincode,
      });
    }

    if (draft.kind === 'confirm_prepaid') {
      const writeRes = await this.tmsGateway.enqueueWriteAndWait({
        tenant,
        ndrId: conv.ndrId,
        awb: conv.awb,
        action: 'payment-mode',
        payload: { mode: 'prepaid' },
      });

      const outcome: Outcome = { action: 'prepaid' };
      return this.finalizeWrite(tenant, conv, 'payment-mode', outcome, writeRes.status, lang, piiCtx);
    }

    if (draft.kind === 'confirm_rto') {
      const writeRes = await this.tmsGateway.enqueueWriteAndWait({
        tenant,
        ndrId: conv.ndrId,
        awb: conv.awb,
        action: 'rto',
        payload: { reason: draft.reason },
      });

      const outcome: Outcome = { action: 'rto', reason: draft.reason };
      return this.finalizeWrite(tenant, conv, 'rto', outcome, writeRes.status, lang, piiCtx);
    }

    const reply = clarifyReply(lang);
    await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
    return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: false };
  }

  private async finalizeWrite(
    tenant: TenantContext,
    conv: ConversationRecord,
    action: 'reattempt' | 'address' | 'payment-mode' | 'rto',
    outcome: Outcome,
    writeStatus: 'succeeded' | 'failed',
    lang: SupportedLanguage,
    piiCtx: PiiContext,
  ): Promise<AgentTurnResult> {
    if (writeStatus === 'succeeded') {
      await this.conversations.recordOutcome(tenant.tenantId, conv.id, outcome, 0);
      const booking = bookingTimelineFields(outcome);
      await this.timeline.appendEvent({
        tenantId: tenant.tenantId,
        awb: conv.awb,
        ndrId: conv.ndrId,
        eventType: 'TMS_WRITE_SUCCEEDED',
        summary: booking.summary,
        metadata: { conversationId: conv.id, ...booking.metadata },
      });
      const reply = writeCompletedReply(lang, action);
      await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
      safeLog('info', 'TMS write succeeded', { conversationId: conv.id, awb: conv.awb, action }, piiCtx);
      return { messages: [{ text: reply }], outcome, tmsWriteCompleted: true };
    }

    await this.store.setPendingState(tenant.tenantId, conv.id, 'handed_to_ops', null);
    await this.timeline.appendEvent({
      tenantId: tenant.tenantId,
      awb: conv.awb,
      ndrId: conv.ndrId,
      eventType: 'TMS_WRITE_FAILED',
      summary: `TMS write failed for ${outcome.action}; handed to ops`,
      metadata: { conversationId: conv.id, action },
    });
    const reply = writeFailedReply(lang);
    await this.sendAgentReply(tenant.tenantId, conv.id, reply, piiCtx);
    safeLog('error', 'TMS write failed', { conversationId: conv.id, awb: conv.awb, action }, piiCtx);
    return { messages: [{ text: reply }], outcome: null, tmsWriteCompleted: true };
  }

  private async sendAgentReply(
    tenantId: string,
    conversationId: string,
    text: string,
    piiCtx: PiiContext,
  ): Promise<void> {
    await this.conversations.appendMessage({
      tenantId,
      conversationId,
      sender: 'agent',
      body: text,
      maskedBody: maskPii(text, piiCtx),
    });
  }
}
