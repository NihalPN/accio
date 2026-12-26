import { describe, expect, it } from 'vitest';
import { maskPii } from '@/agent/pii';
import { startChatsForOpenNdrs } from '@/agent/jobs';
import type { TenantContext } from '@/core/types';

describe('PII AWB masking and auto-start tick caps', () => {
  it('does not mask AWB numbers as [PINCODE] while still masking standalone pincodes', () => {
    const line =
      'Started chat for DLV9B2B100000 and DLV9786100000 (sample DLVSAMPLE100000) near pincode 560038';
    const masked = maskPii(line, {
      customerName: 'Kavya Sharma',
      customerPhone: '9167021521',
      addressPincode: '400013',
    });

    expect(masked).toContain('DLV9B2B100000');
    expect(masked).toContain('DLV9786100000');
    expect(masked).toContain('DLVSAMPLE100000');
    expect(masked).not.toContain('560038');
    expect(masked).toContain('[PINCODE]');
  });

  it('defaults startChatsForOpenNdrs to a small cap per tick (5)', async () => {
    let passedLimit: number | undefined;
    const tenant: TenantContext = { tenantId: 't_test', apiKey: 'key_test' };

    const started = await startChatsForOpenNdrs(tenant, {
      store: {
        listOpenNdrsWithoutConversation: async (_t, limit) => {
          passedLimit = limit;
          return [];
        },
        listConversationsNeedingReminder: async () => [],
        listConversationsNeedingHandoff: async () => [],
        markReminderSent: async () => {},
        getShipment: async () => null,
      },
      startConversation: async () => ({ conversationId: 'c1', messages: [{ text: 'hi' }] }),
    });

    expect(started).toBe(0);
    expect(passedLimit).toBe(5);
  });
});
