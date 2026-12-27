import type { ConversationRecord, ConversationRepository, TimelineRepository } from '@/core/contracts';
import type { Outcome, SupportedLanguage, TenantContext } from '@/core/types';
import type { StoredNdrEvent, StoredShipment } from './db-store';
import { normalizeLanguage, reminderMessage } from './language';
import { maskPii, safeLog } from './pii';
import { maybePlaceVoiceCall, type VoiceCallResult } from './voice';

export const AUTO_START_MAX_PER_TICK = 80;
export const TICK_INTERVAL_MS = 10_000;
export const CONTACT_WINDOW_MS = 30 * 60 * 1000;

export function resolveAutoStartCap(raw?: string): number {
  const parsed = Number(raw ?? String(AUTO_START_MAX_PER_TICK));
  if (!Number.isFinite(parsed) || parsed <= 0) return AUTO_START_MAX_PER_TICK;
  return Math.min(200, Math.floor(parsed));
}

export function maxContactsInWindow(
  windowMs = CONTACT_WINDOW_MS,
  tickIntervalMs = TICK_INTERVAL_MS,
  maxPerTick = AUTO_START_MAX_PER_TICK,
): number {
  if (tickIntervalMs <= 0 || maxPerTick <= 0 || windowMs <= 0) return 0;
  return Math.floor(windowMs / tickIntervalMs) * maxPerTick;
}

export interface JobsStore {
  listOpenNdrsWithoutConversation(tenantId: string, limit?: number): Promise<StoredNdrEvent[]>;
  listConversationsNeedingReminder(
    tenantId: string,
    reminderAfterMinutes: number,
  ): Promise<ConversationRecord[]>;
  listConversationsNeedingHandoff(
    tenantId: string,
    handoffAfterMinutes: number,
  ): Promise<ConversationRecord[]>;
  markReminderSent(tenantId: string, conversationId: string): Promise<void>;
  getShipment(tenantId: string, awb: string): Promise<StoredShipment | null>;
}

export interface JobsSummary {
  startedConversations: number;
  remindersSent: number;
  handedToOps: number;
}

/**
 * Starts conversations for newly polled open NDRs that don't have one yet.
 */
export async function startChatsForOpenNdrs(
  tenant: TenantContext,
  deps: {
    store: JobsStore;
    startConversation: (tenant: TenantContext, awb: string) => Promise<{ conversationId: string; messages: Array<{ text: string }> }>;
  },
  limit = 5,
): Promise<number> {
  const pending = await deps.store.listOpenNdrsWithoutConversation(tenant.tenantId, limit);
  let started = 0;

  for (const ndr of pending) {
    try {
      const res = await deps.startConversation(tenant, ndr.awb);
      if (res.messages.length > 0) started++;
    } catch (err) {
      safeLog('error', 'Failed to start chat for polled NDR', {
        tenantId: tenant.tenantId,
        awb: ndr.awb,
        ndrId: ndr.ndrId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return started;
}

/**
 * Sends at most ONE reminder to unanswered conversations, skipping human_takeover and opted-out customers.
 * Hands conversations to ops with outcome=no_reply (no TMS write-back) if still unanswered after handoff delay.
 */
export async function processSingleRemindersAndHandoffs(
  tenant: TenantContext,
  deps: {
    store: JobsStore;
    conversations: ConversationRepository;
    timeline: TimelineRepository;
  },
  opts: {
    reminderAfterMinutes?: number;
    handoffAfterMinutes?: number;
    placeVoiceCall?: (input: {
      phone: string | null | undefined;
      optedOut: boolean;
      awb: string;
    }) => Promise<VoiceCallResult>;
  } = {},
): Promise<{ remindersSent: number; handedToOps: number; voiceCalls: number }> {
  const reminderAfterMinutes = opts.reminderAfterMinutes ?? Number(process.env.REMINDER_AFTER_MINUTES ?? '15');
  const handoffAfterMinutes = opts.handoffAfterMinutes ?? Number(process.env.HANDOFF_AFTER_MINUTES ?? '30');

  let remindersSent = 0;
  let handedToOps = 0;
  let voiceCalls = 0;
  const placeVoiceCall = opts.placeVoiceCall ?? maybePlaceVoiceCall;

  const dueForReminder = await deps.store.listConversationsNeedingReminder(
    tenant.tenantId,
    reminderAfterMinutes,
  );

  for (const conv of dueForReminder) {
    if (conv.humanTakeover || conv.reminderSent) continue;

    const shipment = await deps.store.getShipment(tenant.tenantId, conv.awb);
    if (shipment?.customerPhone) {
      const optedOut = await deps.conversations.isOptedOut(tenant.tenantId, shipment.customerPhone);
      if (optedOut) continue;
    }

    const lang: SupportedLanguage =
      normalizeLanguage(conv.language) ?? normalizeLanguage(shipment?.preferredLanguage) ?? 'en';
    const text = reminderMessage(lang, {
      awb: conv.awb,
      brand: shipment?.brand ?? 'Brand',
    });

    await deps.conversations.appendMessage({
      tenantId: tenant.tenantId,
      conversationId: conv.id,
      sender: 'agent',
      body: text,
      maskedBody: maskPii(text, {
        customerName: shipment?.customerName,
        customerPhone: shipment?.customerPhone,
        addressLine1: shipment?.addressLine1,
        addressPincode: shipment?.addressPincode,
      }),
    });
    await deps.store.markReminderSent(tenant.tenantId, conv.id);
    await deps.timeline.appendEvent({
      tenantId: tenant.tenantId,
      awb: conv.awb,
      ndrId: conv.ndrId,
      eventType: 'REMINDER_SENT',
      summary: 'Single reminder sent to customer',
      metadata: { conversationId: conv.id, language: lang },
    });
    remindersSent++;
  }

  const dueForHandoff = await deps.store.listConversationsNeedingHandoff(
    tenant.tenantId,
    handoffAfterMinutes,
  );

  for (const conv of dueForHandoff) {
    if (conv.humanTakeover) continue;

    const shipment = await deps.store.getShipment(tenant.tenantId, conv.awb);
    const optedOut = shipment?.customerPhone
      ? await deps.conversations.isOptedOut(tenant.tenantId, shipment.customerPhone)
      : false;
    try {
      const voice = await placeVoiceCall({
        phone: shipment?.customerPhone,
        optedOut,
        awb: conv.awb,
      });
      if (voice === 'placed') voiceCalls++;
      await deps.timeline.appendEvent({
        tenantId: tenant.tenantId,
        awb: conv.awb,
        ndrId: conv.ndrId,
        eventType: voice === 'placed' ? 'VOICE_CALL_PLACED' : voice === 'failed' ? 'VOICE_CALL_FAILED' : 'VOICE_CALL_SKIPPED',
        summary:
          voice === 'placed'
            ? 'Voice call placed after unanswered reminder'
            : voice === 'failed'
              ? 'Voice call failed after unanswered reminder; chat handoff continues'
              : 'Voice call skipped after unanswered reminder',
        metadata: { conversationId: conv.id, voice },
      });
    } catch (err) {
      safeLog('warn', 'Voice call failed; continuing handoff', {
        awb: conv.awb,
        error: err instanceof Error ? err.message.replace(/\+?\d[\d\s-]{8,}\d/g, '[PHONE]') : 'voice call failed',
      });
    }

    const outcome: Outcome = {
      action: 'no_reply',
      expected_behaviour: 'one reminder, then hand to ops',
    };
    await deps.conversations.recordOutcome(tenant.tenantId, conv.id, outcome, 0);
    await deps.timeline.appendEvent({
      tenantId: tenant.tenantId,
      awb: conv.awb,
      ndrId: conv.ndrId,
      eventType: 'HANDED_TO_OPS_NO_REPLY',
      summary: 'No customer reply after reminder; handed to ops (no TMS write)',
      metadata: { conversationId: conv.id },
    });
    handedToOps++;
  }

  return { remindersSent, handedToOps, voiceCalls };
}
