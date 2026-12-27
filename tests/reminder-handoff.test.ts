import { describe, expect, it } from 'vitest';
import { processSingleRemindersAndHandoffs } from '@/agent/jobs';
import type { ConversationRecord, ConversationRepository, TimelineRepository } from '@/core/contracts';
import type { TenantContext } from '@/core/types';

const tenant: TenantContext = { tenantId: 't_remind', apiKey: 'key' };

function buildConversation(now: Date): ConversationRecord {
  return {
    id: 'c1',
    tenantId: tenant.tenantId,
    ndrId: 'n1',
    awb: 'AWB1',
    language: 'en',
    state: 'active',
    humanTakeover: false,
    reminderSent: false,
    outcomeAction: null,
    outcomePayload: null,
    llmCostInr: 0,
    resolvedAt: null,
    createdAt: new Date(now.getTime() - 20 * 60_000),
    updatedAt: new Date(now.getTime() - 20 * 60_000),
  };
}

describe('one reminder then handoff', () => {
  it('sends one reminder, then hands to ops with no second reminder and no TMS write', async () => {
    const now = new Date('2026-12-22T12:00:00Z');
    const conv = buildConversation(now);
    const writes: string[] = [];
    const timeline: string[] = [];

    const store = {
      listOpenNdrsWithoutConversation: async () => [],
      listConversationsNeedingReminder: async (_tenantId: string, minutes: number) => {
        const cutoff = now.getTime() - minutes * 60_000;
        if (
          !conv.reminderSent &&
          !conv.humanTakeover &&
          (conv.state === 'active' || conv.state === 'awaiting_confirmation') &&
          conv.createdAt.getTime() <= cutoff
        ) {
          return [conv];
        }
        return [];
      },
      listConversationsNeedingHandoff: async (_tenantId: string, minutes: number) => {
        const cutoff = now.getTime() - minutes * 60_000;
        if (
          conv.reminderSent &&
          !conv.humanTakeover &&
          (conv.state === 'active' || conv.state === 'awaiting_confirmation') &&
          conv.updatedAt.getTime() <= cutoff
        ) {
          return [conv];
        }
        return [];
      },
      markReminderSent: async () => {
        conv.reminderSent = true;
        conv.updatedAt = new Date(now);
      },
      getShipment: async () => ({
        tenantId: tenant.tenantId,
        awb: 'AWB1',
        brand: 'Wakefit',
        paymentMode: 'COD',
        codAmount: 100,
        customerName: 'A Customer',
        customerPhone: '9876543210',
        preferredLanguage: 'en',
        addressLine1: '1 Road',
        addressCity: 'Pune',
        addressPincode: '411001',
        optedOut: false,
      }),
    };

    const conversations = {
      appendMessage: async () => ({ id: 'm1', createdAt: now }),
      isOptedOut: async () => false,
      recordOutcome: async (_t: string, _id: string, outcome: { action: string }) => {
        conv.outcomeAction = outcome.action;
        conv.state = 'handed_to_ops';
        if (outcome.action !== 'no_reply') writes.push(outcome.action);
      },
    } as unknown as ConversationRepository;

    const timelineRepo = {
      appendEvent: async (event: { eventType: string }) => {
        timeline.push(event.eventType);
        return event;
      },
    } as unknown as TimelineRepository;

    const first = await processSingleRemindersAndHandoffs(
      tenant,
      { store, conversations, timeline: timelineRepo },
      { reminderAfterMinutes: 15, handoffAfterMinutes: 30, placeVoiceCall: async () => 'skipped' },
    );
    expect(first.remindersSent).toBe(1);
    expect(first.handedToOps).toBe(0);
    expect(timeline).toEqual(['REMINDER_SENT']);

    now.setTime(now.getTime() + 31 * 60_000);
    const second = await processSingleRemindersAndHandoffs(
      tenant,
      { store, conversations, timeline: timelineRepo },
      {
        reminderAfterMinutes: 15,
        handoffAfterMinutes: 30,
        placeVoiceCall: async () => {
          throw new Error('twilio down for 9876543210');
        },
      },
    );
    expect(second.remindersSent).toBe(0);
    expect(second.handedToOps).toBe(1);
    expect(conv.outcomeAction).toBe('no_reply');
    expect(writes).toEqual([]);
    expect(timeline.filter((event) => event === 'REMINDER_SENT')).toHaveLength(1);
    expect(timeline).toContain('HANDED_TO_OPS_NO_REPLY');
    expect(timeline).not.toContain('TMS_WRITE_SUCCEEDED');
  });
});
