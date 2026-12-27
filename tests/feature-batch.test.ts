import { describe, expect, it } from 'vitest';
import {
  actionBlockedReply,
  applyBrandTone,
  clampLanguage,
  isActionAllowed,
  resolveBrandPolicy,
} from '@/agent/brand-policy';
import { evalStartErrorStatus, NdrNotFoundError } from '@/agent/errors';
import {
  AUTO_START_MAX_PER_TICK,
  CONTACT_WINDOW_MS,
  maxContactsInWindow,
  resolveAutoStartCap,
  TICK_INTERVAL_MS,
} from '@/agent/jobs';
import { withTickLock } from '@/agent/tick-lock';
import {
  handleTwilioWebhook,
  isAllowlisted,
  maybePlaceVoiceCall,
  signTwilioRequest,
  verifyTwilioSignature,
} from '@/agent/voice';
import type { TmsNdrEvent } from '@/core/types';
import { TmsClient } from '@/tms/client';
import { TenantRateLimiter } from '@/tms/rate-limiter';
import { FakeTms } from './fake-tms';

describe('eval unknown AWB', () => {
  it('maps a missing NDR to 404 and leaves other failures as 500', () => {
    const missing = evalStartErrorStatus(new NdrNotFoundError('DLVEVAL00001'));
    expect(missing.status).toBe(404);
    expect(missing.error).toContain('DLVEVAL00001');
    expect(evalStartErrorStatus(new Error('TMS down')).status).toBe(500);
  });
});

describe('brand policy', () => {
  it('uses a full safe default and blocks a disallowed action', () => {
    const unknown = resolveBrandPolicy('Brand we have never seen');
    expect(isActionAllowed(unknown, 'prepaid')).toBe(true);
    expect(isActionAllowed(unknown, 'reattempt')).toBe(true);
    expect(unknown.languages).toEqual(['en', 'hinglish', 'hi', 'ta']);

    const restricted = resolveBrandPolicy('Acme Restricted');
    expect(isActionAllowed(restricted, 'prepaid')).toBe(false);
    expect(clampLanguage(restricted, 'ta')).toBe('en');
    expect(actionBlockedReply('en', 'prepaid')).toContain('not allowed');
  });
});

describe('brand tone greetings', () => {
  it('keeps one greeting for every tone and all four languages', () => {
    const openings = [
      'Hi! We could not deliver your order today. Reply STOP to opt out.',
      'Namaste! Aapka order aaj deliver nahi ho paya. Band karne ke liye STOP likhein.',
      'नमस्ते! आपका ऑर्डर आज डिलीवर नहीं हो पाया। रोकने के लिए STOP लिखें।',
      'வணக்கம்! உங்கள் ஆர்டர் இன்று டெலிவரி செய்ய முடியவில்லை. நிறுத்த STOP என அனுப்பவும்.',
    ];
    const tones = ['friendly', 'formal', 'brief'] as const;
    for (const tone of tones) {
      for (const text of openings) {
        const out = applyBrandTone(text, tone);
        expect(out).not.toMatch(/^Dear customer,\s*(?:Hi!|Namaste!|नमस्ते!|வணக்கம்!)/);
        expect(out).not.toMatch(/Dear customer, Dear customer/);
        const marks = out.match(/Hi!|Namaste!|नमस्ते!|வணக்கம்!|Dear customer/g) ?? [];
        expect(marks).toHaveLength(1);
      }
    }
  });
});

describe('auto-start throughput', () => {
  it('default cap contacts 2000 NDRs within 30 minutes', () => {
    expect(resolveAutoStartCap(undefined)).toBe(AUTO_START_MAX_PER_TICK);
    expect(maxContactsInWindow()).toBeGreaterThanOrEqual(2000);
    expect(AUTO_START_MAX_PER_TICK * Math.floor(CONTACT_WINDOW_MS / TICK_INTERVAL_MS)).toBeGreaterThanOrEqual(2000);
  });

  it('does not run overlapping ticks', async () => {
    let current = 0;
    let maxSeen = 0;
    const run = () =>
      withTickLock(async () => {
        current += 1;
        maxSeen = Math.max(maxSeen, current);
        await new Promise((resolve) => setTimeout(resolve, 30));
        current -= 1;
        return 'done';
      });
    const [a, b] = await Promise.all([run(), run()]);
    expect([a.skipped, b.skipped].sort()).toEqual([false, true]);
    expect(maxSeen).toBe(1);
  });

  it('polls 2000 FakeTms NDRs and schedules contact inside 30 minutes', async () => {
    const ndrs: TmsNdrEvent[] = Array.from({ length: 2000 }, (_, index) => ({
      ndr_id: `NDR${index}`,
      awb: `AWB${index}`,
      brand: 'Wakefit',
      reason_code: 'CUSTOMER_NOT_REACHABLE',
      courier_remark: 'Phone switched off',
      attempt_no: 1,
      attempted_at: '2026-12-22T09:00:00.000Z',
      payment_mode: 'COD',
      cod_amount: 100,
      customer: { name: 'Customer', phone: `90000${String(index).padStart(5, '0')}`, preferred_language: 'en' },
      address: { line1: '1 Road', city: 'Pune', pincode: '411001' },
      items: [{ sku: 'SKU', name: 'Item', qty: 1 }],
    }));
    const fake = new FakeTms();
    fake.seedTenant('key_throughput', ndrs);
    let virtual = 0;
    const client = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fake.fetch,
      rateLimiter: new TenantRateLimiter({
        now: () => virtual,
        sleep: async (ms) => {
          virtual += ms;
        },
      }),
      sleep: async (ms) => {
        virtual += ms;
      },
      maxRetries: 0,
    });
    const events = await client.pollAllOpenNdrs({ tenantId: 't_throughput', apiKey: 'key_throughput' });
    expect(events).toHaveLength(2000);

    let started = 0;
    const cap = resolveAutoStartCap(undefined);
    while (started < events.length) {
      started += Math.min(cap, events.length - started);
      virtual += TICK_INTERVAL_MS;
    }
    expect(started).toBe(2000);
    expect(virtual).toBeLessThanOrEqual(CONTACT_WINDOW_MS);
  }, 30_000);
});

describe('voice call guard', () => {
  it('stays off by default, calls only allowlisted numbers, and verifies Twilio signatures', async () => {
    const previousEnabled = process.env.VOICE_ENABLED;
    const previousList = process.env.VOICE_ALLOWLIST;
    try {
    process.env.VOICE_ENABLED = 'false';
    let fetches = 0;
    const skipped = await maybePlaceVoiceCall({
      phone: '9876543210',
      optedOut: false,
      awb: 'AWB1',
      fetchImpl: (async () => {
        fetches += 1;
        return new Response('{}', { status: 201 });
      }) as typeof fetch,
    });
    expect(skipped).toBe('skipped');
    expect(fetches).toBe(0);

    process.env.VOICE_ENABLED = 'true';
    process.env.VOICE_ALLOWLIST = '+919876543210';
    expect(isAllowlisted('9876543210')).toBe(true);
    expect(isAllowlisted('9000000000')).toBe(false);
    const notListed = await maybePlaceVoiceCall({
      phone: '9000000000',
      optedOut: false,
      awb: 'AWB1',
      fetchImpl: (async () => {
        fetches += 1;
        return new Response('{}', { status: 201 });
      }) as typeof fetch,
    });
    const optedOut = await maybePlaceVoiceCall({
      phone: '9876543210',
      optedOut: true,
      awb: 'AWB1',
      fetchImpl: (async () => {
        fetches += 1;
        return new Response('{}', { status: 201 });
      }) as typeof fetch,
    });
    expect(notListed).toBe('skipped');
    expect(optedOut).toBe('skipped');
    expect(fetches).toBe(0);

    const url = 'https://example.com/api/voice/twilio/status';
    const params = { CallSid: 'CA123', CallStatus: 'completed' };
    const token = 'voice-test-token';
    const signature = signTwilioRequest(token, url, params);
    expect(verifyTwilioSignature(url, params, signature, token)).toBe(true);
    expect(handleTwilioWebhook({ url, signature, params, authToken: token }).status).toBe(204);
    expect(handleTwilioWebhook({ url, signature: 'bad', params, authToken: token }).status).toBe(403);

    } finally {
      process.env.VOICE_ENABLED = previousEnabled;
      process.env.VOICE_ALLOWLIST = previousList;
    }
  });
});
