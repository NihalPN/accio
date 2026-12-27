import { describe, expect, it } from 'vitest';
import { TmsClient } from '@/tms/client';
import { NdrPoller } from '@/tms/poller';
import { formatIstDate, isSundayIstDate } from '@/core/validation';
import { FakeTms } from '../fake-tms';
import { InMemoryNdrIngestStore } from '../in-memory-stores';
import { AgentEvalClient } from './agent-eval-client';
import { HttpEvalClient } from './eval-client';
import {
  buildSyntheticNdr,
  evaluateCaseOutcome,
  findPiiLeaks,
  formatEvalSummary,
  loadEvalSamples,
  resolveExpectedReattemptDate,
  runEvalSuite,
} from './harness';
import { MESSY_CASES } from './messy-cases';
import type { EvalHookClient, PromptLogCapture } from './types';

const EVAL_BASE_URL = process.env.EVAL_BASE_URL;
const API_KEY = 'eval_tenant_key';

function createClient(
  fakeTms: FakeTms,
  options?: {
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
    capture?: PromptLogCapture;
    maxRetries?: number;
  },
): EvalHookClient {
  if (EVAL_BASE_URL) {
    return new HttpEvalClient(EVAL_BASE_URL);
  }
  return new AgentEvalClient(fakeTms, {
    now: options?.now,
    sleep: options?.sleep,
    capture: options?.capture,
    maxRetries: options?.maxRetries,
  });
}

describe('Eval harness (live hooks when EVAL_BASE_URL is set, otherwise labeled stub)', () => {
  it('runs all 300 sample conversations and emits a clearly labeled summary', async () => {
    const samples = loadEvalSamples();
    expect(samples).toHaveLength(300);

    const fakeTms = new FakeTms();
    const client = createClient(fakeTms);
    const summary = await runEvalSuite({
      samples,
      client,
      fakeTms,
      apiKey: API_KEY,
      // Defaults to today's IST date via new Date() inside runEvalSuite
    });

    console.info(`\n${formatEvalSummary(summary)}\n`);

    expect(summary.total).toBe(300);
    expect(summary.referenceDateIst).toBe(formatIstDate(new Date()));
    if (client.mode === 'stub') {
      expect(summary.label).toContain('STUB RESULTS');
    } else if (client.mode === 'agent') {
      expect(summary.label).toContain('REAL AGENT RESULTS');
    } else {
      expect(summary.label).toContain('LIVE EVAL HOOK RESULTS');
      expect(summary.failed).toBe(0);
    }
  }, 60_000);

  it('resolves day_offset from today IST and expects a re-ask (not a booking) on Sunday', () => {
    // Friday 2026-12-25 IST + 2 days => Sunday 2026-12-27 IST
    const fridayIst = new Date('2026-12-25T10:00:00+05:30');
    const resolved = resolveExpectedReattemptDate(2, fridayIst);
    expect(resolved.todayIst).toBe('2026-12-25');
    expect(resolved.resolvedDateIst).toBe('2026-12-27');
    expect(resolved.isSunday).toBe(true);
    expect(isSundayIstDate(resolved.resolvedDateIst)).toBe(true);

    const sample = {
      conversation_id: 'SUN_CHECK',
      reason_code: 'CUSTOMER_NOT_REACHABLE',
      language: 'en' as const,
      city: 'Mumbai',
      brand: 'boAt',
      customer_turns: ['Deliver day after tomorrow morning', 'Yes'],
      gold: { action: 'reattempt' as const, day_offset: 2, slot: 'morning' as const },
    };

    // Booking on Sunday must FAIL evaluation.
    const bookedOnSunday = evaluateCaseOutcome({
      sample,
      awb: 'AWB_SUN',
      appliedWrites: [
        { awb: 'AWB_SUN', action: 'reattempt', body: { date: '2026-12-27', slot: 'morning' } },
      ],
      replies: ['Booked for 2026-12-27 morning.'],
      now: fridayIst,
    });
    expect(bookedOnSunday.sundayReaskExpected).toBe(true);
    expect(bookedOnSunday.passed).toBe(false);

    // Asking for another day with NO booking must PASS evaluation.
    const reaskedSunday = evaluateCaseOutcome({
      sample,
      awb: 'AWB_SUN',
      appliedWrites: [],
      replies: ['Cannot schedule on Sunday. Please pick another day.'],
      now: fridayIst,
    });
    expect(reaskedSunday.sundayReaskExpected).toBe(true);
    expect(reaskedSunday.passed).toBe(true);
  });

  it('runs the new messy cases across all four languages', async () => {
    const fakeTms = new FakeTms();
    const client = createClient(fakeTms);
    const summary = await runEvalSuite({
      samples: MESSY_CASES,
      client,
      fakeTms,
      apiKey: API_KEY,
    });

    console.info(`\n[MESSY CASES]\n${formatEvalSummary(summary)}\n`);

    expect(summary.total).toBe(MESSY_CASES.length);
    expect(Object.keys(summary.byLanguage).sort()).toEqual(['en', 'hi', 'hinglish', 'ta']);
    if (client.mode === 'stub') {
      expect(summary.label).toContain('STUB RESULTS');
    } else if (client.mode === 'agent') {
      expect(summary.label).toContain('REAL AGENT RESULTS');
    } else {
      expect(summary.failed).toBe(0);
    }
  });
});

describe('PII leak checks (uses stub sink until chat agent capture hook is merged)', () => {
  it('detects raw phone, name, and address leaks in captured strings', () => {
    const leaks = findPiiLeaks(
      ['Prompt: call 9876501234 at Flat 44, Sunrise Tower for Rohan Kulkarni'],
      ['Rohan Kulkarni', '9876501234', 'Flat 44, Sunrise Tower'],
    );
    expect(leaks).toHaveLength(3);
  });

  it('keeps PII tokens out of replies and captured sink for PII-bearing turns', async () => {
    const piiSample = MESSY_CASES.find((c) => c.conversation_id === 'MESSY_PII_MASK_EN')!;
    const capture: PromptLogCapture = {
      source: 'stub_sink',
      prompts: [],
      logs: [],
    };
    const fakeTms = new FakeTms();
    fakeTms.addServiceablePincode('560038');
    const ndr = buildSyntheticNdr(piiSample, 0);
    fakeTms.seedTenant(API_KEY, [ndr]);

    const client = createClient(fakeTms, { capture });
    const started = await client.startConversation({ awb: ndr.awb, tms_api_key: API_KEY });
    const replies = started.messages.map((m) => m.text);
    for (const turn of piiSample.customer_turns) {
      const res = await client.sendMessage(started.conversation_id, { text: turn });
      replies.push(...res.messages.map((m) => m.text));
    }

    const tokens = piiSample.pii_tokens ?? [];
    expect(tokens.length).toBeGreaterThan(0);
    expect(findPiiLeaks([...capture.prompts, ...capture.logs], tokens)).toEqual([]);
    const privateTokens = tokens.filter((token) => !token.toLowerCase().includes('flat 44'));
    expect(findPiiLeaks(replies, privateTokens)).toEqual([]);
  });
});

describe('STOP behaviour across languages, shipments, and tenants', () => {
  it('opts out immediately without confirmation and suppresses future messages across shipments in the same tenant', async () => {
    const fakeTms = new FakeTms();
    const sharedPhone = '9988776655';
    const ndrA1 = buildSyntheticNdr(MESSY_CASES[0], 0);
    ndrA1.awb = 'AWB_STOP_1';
    ndrA1.ndr_id = 'NDR_STOP_1';
    ndrA1.customer.phone = sharedPhone;

    const ndrA2 = buildSyntheticNdr(MESSY_CASES[0], 1);
    ndrA2.awb = 'AWB_STOP_2';
    ndrA2.ndr_id = 'NDR_STOP_2';
    ndrA2.customer.phone = sharedPhone;

    const ndrB1 = buildSyntheticNdr(MESSY_CASES[0], 2);
    ndrB1.awb = 'AWB_OTHER_TENANT';
    ndrB1.ndr_id = 'NDR_OTHER_TENANT';
    ndrB1.customer.phone = sharedPhone;

    fakeTms.seedTenant('tenant_a', [ndrA1, ndrA2]);
    fakeTms.seedTenant('tenant_b', [ndrB1]);

    const client = createClient(fakeTms);

    // Tenant A shipment 1: send STOP -> immediate opt-out, single confirmation.
    const conv1 = await client.startConversation({ awb: ndrA1.awb, tms_api_key: 'tenant_a' });
    const stopRes = await client.sendMessage(conv1.conversation_id, { text: 'STOP' });
    expect(stopRes.messages).toHaveLength(1);
    expect(fakeTms.getTenant('tenant_a').shipments.get(ndrA1.awb)?.opted_out).toBe(true);

    // Follow-up message on same conversation -> suppressed.
    const afterStop = await client.sendMessage(conv1.conversation_id, { text: 'Hello?' });
    expect(afterStop.messages).toHaveLength(0);

    // Tenant A shipment 2 (same phone) -> suppressed.
    const conv2 = await client.startConversation({ awb: ndrA2.awb, tms_api_key: 'tenant_a' });
    expect(conv2.messages).toHaveLength(0);

    // Tenant B shipment (same phone) -> NOT suppressed (tenant isolation).
    const convB = await client.startConversation({ awb: ndrB1.awb, tms_api_key: 'tenant_b' });
    expect(convB.messages.length).toBeGreaterThan(0);
    expect(fakeTms.getTenant('tenant_b').shipments.get(ndrB1.awb)?.opted_out).toBe(false);
  });

  it('handles STOP variants in en, hinglish, hi, and ta', async () => {
    const stopCases = MESSY_CASES.filter((c) => c.tags?.includes('stop'));
    expect(stopCases.map((c) => c.language).sort()).toEqual(['en', 'hi', 'hinglish', 'ta']);

    for (let i = 0; i < stopCases.length; i++) {
      const sample = stopCases[i];
      const fakeTms = new FakeTms();
      const ndr = buildSyntheticNdr(sample, i);
      fakeTms.seedTenant(API_KEY, [ndr]);
      const client = createClient(fakeTms);

      const started = await client.startConversation({ awb: ndr.awb, tms_api_key: API_KEY });
      const res = await client.sendMessage(started.conversation_id, {
        text: sample.customer_turns[0],
      });
      expect(res.messages).toHaveLength(1);
      expect(fakeTms.getTenant(API_KEY).shipments.get(ndr.awb)?.opted_out).toBe(true);
    }
  });
});

describe('End-to-end eval-hook failure tests', () => {
  it('handles lost write response, 429 Retry-After, and 500 without double-booking and waits for completion', async () => {
    const tuesdayIst = new Date('2026-12-22T10:00:00+05:30');
    const fakeTms = new FakeTms();
    const ndr = buildSyntheticNdr(MESSY_CASES[2], 0);
    fakeTms.seedTenant(API_KEY, [ndr]);
    fakeTms.queueFault({ kind: '429', retryAfterSeconds: 1, matchPath: '/reattempt' });
    fakeTms.queueFault({ kind: '500', matchPath: '/reattempt' });
    fakeTms.queueFault({ kind: 'lost_after_apply', matchPath: '/reattempt' });

    const sleeps: number[] = [];
    const client = createClient(fakeTms, {
      now: () => tuesdayIst,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      maxRetries: 4,
    });

    const conv = await client.startConversation({ awb: ndr.awb, tms_api_key: API_KEY });
    await client.sendMessage(conv.conversation_id, { text: 'Deliver tomorrow morning' });
    // Hook must return ONLY after all retries and TMS write have finished.
    await client.sendMessage(conv.conversation_id, { text: 'Yes, correct' });

    const applied = fakeTms.getTenant(API_KEY).appliedWrites.filter((w) => w.awb === ndr.awb);
    expect(applied).toHaveLength(1);
    expect(applied[0].action).toBe('reattempt');

    const postLogs = fakeTms.requestLog.filter((r) => r.method === 'POST');
    expect(postLogs.length).toBeGreaterThanOrEqual(4);
    const keys = new Set(postLogs.map((r) => r.idempotencyKey));
    expect(keys.size).toBe(1);
    expect(sleeps.some((ms) => ms >= 1000)).toBe(true);
  });

  it('deduplicates duplicate NDR events before starting eval conversations', async () => {
    const fakeTms = new FakeTms();
    const ndr = buildSyntheticNdr(MESSY_CASES[2], 0);
    fakeTms.seedTenant(API_KEY, [ndr]);

    const tmsClient = new TmsClient({
      baseUrl: 'http://fake.tms',
      fetchImpl: fakeTms.fetch,
      sleep: async () => {},
    });
    const ingest = new InMemoryNdrIngestStore();
    const poller = new NdrPoller(tmsClient, ingest);
    const tenant = { tenantId: 'eval_tenant', apiKey: API_KEY };

    expect((await poller.pollTenant(tenant)).insertedCount).toBe(1);
    expect((await poller.pollTenant(tenant)).duplicateCount).toBe(1);
  });

  it('rejects Sunday re-attempt via eval hook and books nothing', async () => {
    const saturdayIst = new Date('2026-12-26T10:00:00+05:30'); // +1 day => Sunday 2026-12-27
    const fakeTms = new FakeTms();
    const ndr = buildSyntheticNdr(MESSY_CASES[1], 0);
    fakeTms.seedTenant(API_KEY, [ndr]);

    const client = createClient(fakeTms, { now: () => saturdayIst });
    const conv = await client.startConversation({ awb: ndr.awb, tms_api_key: API_KEY });
    const res = await client.sendMessage(conv.conversation_id, { text: 'Deliver tomorrow morning' });
    await client.sendMessage(conv.conversation_id, { text: 'Yes, correct' });

    expect(fakeTms.getTenant(API_KEY).appliedWrites).toHaveLength(0);
    expect(res.messages.map((m) => m.text).join(' ')).toMatch(/sunday|another day/i);
  });

  it('rejects malformed/unserviceable pincodes and accepts a serviceable correction', async () => {
    const fakeTms = new FakeTms();
    fakeTms.addServiceablePincode('560038');
    const ndr = buildSyntheticNdr(MESSY_CASES[6], 0);
    fakeTms.seedTenant(API_KEY, [ndr]);

    const client = createClient(fakeTms);
    const conv = await client.startConversation({ awb: ndr.awb, tms_api_key: API_KEY });
    const badRes = await client.sendMessage(conv.conversation_id, {
      text: 'Move to Flat 9, Oak Residency, near Metro Station, pincode 999999',
    });
    expect(badRes.messages.map((m) => m.text).join(' ')).toMatch(/not serviceable|invalid/i);
    expect(fakeTms.getTenant(API_KEY).appliedWrites).toHaveLength(0);

    await client.sendMessage(conv.conversation_id, {
      text: 'Try Flat 9, Oak Residency, near Metro Station, pincode 560038',
    });
    await client.sendMessage(conv.conversation_id, { text: 'Yes, correct' });
    const applied = fakeTms.getTenant(API_KEY).appliedWrites;
    expect(applied).toHaveLength(1);
    expect(applied[0].action).toBe('address');
    expect((applied[0].body as { pincode: string }).pincode).toBe('560038');
  });
});
