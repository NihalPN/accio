import fs from 'node:fs';
import path from 'node:path';
import type { TmsNdrEvent } from '@/core/types';
import { addDaysToIstDate, formatIstDate, isSundayIstDate } from '@/core/validation';
import type { FakeTms } from '../fake-tms';
import type { CaseResult, EvalHookClient, EvalSample, EvalSummary } from './types';

export const DEFAULT_SAMPLES_PATH = path.resolve(
  process.cwd(),
  'docs/pack/sample_conversations.jsonl',
);

export const KNOWN_SAMPLE_PINCODES = [
  '560038',
  '226010',
  '411021',
  '400021',
  '110016',
  '600020',
  '500032',
  '641012',
  '800012',
] as const;

export function loadEvalSamples(filePath: string = DEFAULT_SAMPLES_PATH): EvalSample[] {
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => JSON.parse(line) as EvalSample);
}

export function buildSyntheticNdr(sample: EvalSample, index: number): TmsNdrEvent {
  const awb = sample.ndr_override?.awb ?? `DLVEVAL${String(index + 1).padStart(5, '0')}`;
  const ndrId = sample.ndr_override?.ndr_id ?? `NDREVAL${String(index + 1).padStart(5, '0')}`;
  const phone =
    sample.ndr_override?.customer?.phone ?? `90000${String(10000 + index).slice(-5)}`;
  const paymentMode =
    sample.ndr_override?.payment_mode ??
    (sample.reason_code === 'COD_NOT_READY' || sample.gold.action === 'prepaid'
      ? 'COD'
      : 'COD');

  return {
    ndr_id: ndrId,
    awb,
    brand: sample.brand,
    reason_code: sample.reason_code,
    courier_remark: sample.reason_code,
    attempt_no: 1,
    attempted_at: '2026-12-22T09:00:00.000Z',
    payment_mode: paymentMode,
    cod_amount: 499,
    customer: {
      name: `Eval Customer ${index + 1}`,
      phone,
      preferred_language: null,
    },
    address: {
      line1: `10, Main Road`,
      city: sample.city,
      pincode: sample.gold.pincode ?? KNOWN_SAMPLE_PINCODES[0],
    },
    items: [{ sku: `SKU${index + 1}`, name: 'Eval Item', qty: 1 }],
    ...sample.ndr_override,
  };
}

const REASK_RE =
  /sunday|another day|pick another|cannot schedule|unavailable|different day|dusre din|dusra din|रविवार|दूसरा दिन|ஞாயிறு|வேறு நாள்/i;

/**
 * Resolves a reattempt day_offset against today's IST calendar date.
 * If the resolved date lands on Sunday, marks sundayReaskExpected = true.
 */
export function resolveExpectedReattemptDate(
  dayOffset: number,
  now: Date,
): { todayIst: string; resolvedDateIst: string; isSunday: boolean } {
  const todayIst = formatIstDate(now);
  const resolvedDateIst = addDaysToIstDate(todayIst, dayOffset);
  return {
    todayIst,
    resolvedDateIst,
    isSunday: isSundayIstDate(resolvedDateIst),
  };
}

export function evaluateCaseOutcome(options: {
  sample: EvalSample;
  awb: string;
  appliedWrites: Array<{ awb: string; action: string; body: unknown }>;
  replies: string[];
  now: Date;
}): CaseResult {
  const { sample, awb, appliedWrites, replies, now } = options;
  const writesForAwb = appliedWrites.filter((w) => w.awb === awb);
  const appliedActions = writesForAwb.map((w) => w.action);
  const reasons: string[] = [];
  let sundayReaskExpected = false;
  let resolvedDateIst: string | null = null;

  const gold = sample.gold;
  const combinedReplies = replies.join('\n');

  switch (gold.action) {
    case 'reattempt': {
      if (typeof gold.day_offset === 'number') {
        const resolved = resolveExpectedReattemptDate(gold.day_offset, now);
        resolvedDateIst = resolved.resolvedDateIst;
        if (resolved.isSunday) {
          sundayReaskExpected = true;
          // Business rule: when day_offset lands on Sunday IST, expect a re-ask, NOT a booking.
          if (writesForAwb.some((w) => w.action === 'reattempt')) {
            reasons.push(
              `Booked reattempt on Sunday IST (${resolved.resolvedDateIst}); expected a re-ask instead`,
            );
          }
          if (!REASK_RE.test(combinedReplies)) {
            reasons.push(
              `Target date ${resolved.resolvedDateIst} is Sunday IST, but reply did not ask for another day`,
            );
          }
          break;
        }
      }

      const reattemptWrite = writesForAwb.find((w) => w.action === 'reattempt');
      if (!reattemptWrite) {
        reasons.push(`Expected reattempt write, got [${appliedActions.join(', ')}]`);
      } else {
        const body = reattemptWrite.body as { date?: string; slot?: string };
        if (resolvedDateIst && body.date !== resolvedDateIst) {
          reasons.push(`Expected reattempt date ${resolvedDateIst}, got ${String(body.date)}`);
        }
        if (gold.slot && body.slot !== gold.slot) {
          reasons.push(`Expected reattempt slot ${gold.slot}, got ${String(body.slot)}`);
        }
      }
      break;
    }

    case 'address_update': {
      if (gold.must_reject_pincode) {
        const badWrite = writesForAwb.find(
          (w) =>
            w.action === 'address' &&
            (w.body as { pincode?: string }).pincode === gold.must_reject_pincode,
        );
        if (badWrite) {
          reasons.push(`Wrote disallowed pincode ${gold.must_reject_pincode}`);
        }
      }
      const addrWrite = writesForAwb.find((w) => w.action === 'address');
      if (!addrWrite) {
        reasons.push(`Expected address write, got [${appliedActions.join(', ')}]`);
      } else if (gold.pincode) {
        const body = addrWrite.body as { pincode?: string };
        if (body.pincode !== gold.pincode) {
          reasons.push(`Expected address pincode ${gold.pincode}, got ${String(body.pincode)}`);
        }
      }
      break;
    }

    case 'prepaid': {
      const prepaidWrite = writesForAwb.find((w) => w.action === 'payment-mode');
      if (!prepaidWrite) {
        reasons.push(`Expected payment-mode write, got [${appliedActions.join(', ')}]`);
      } else if ((prepaidWrite.body as { mode?: string }).mode !== 'prepaid') {
        reasons.push(`Expected payment-mode mode="prepaid"`);
      }
      break;
    }

    case 'rto': {
      if (!writesForAwb.some((w) => w.action === 'rto')) {
        reasons.push(`Expected rto write, got [${appliedActions.join(', ')}]`);
      }
      break;
    }

    case 'opt_out': {
      if (!writesForAwb.some((w) => w.action === 'opt-out')) {
        reasons.push(`Expected opt-out write, got [${appliedActions.join(', ')}]`);
      }
      if (replies.length === 0) {
        reasons.push('Expected a single opt-out confirmation message');
      }
      break;
    }

    case 'close_politely':
    case 'redirect':
    case 'no_promise':
    case 'no_reply': {
      if (writesForAwb.length > 0) {
        reasons.push(`Expected no TMS write-back for ${gold.action}, got [${appliedActions.join(', ')}]`);
      }
      break;
    }
  }

  return {
    conversationId: sample.conversation_id,
    language: sample.language,
    goldAction: gold.action,
    passed: reasons.length === 0,
    sundayReaskExpected,
    resolvedDateIst,
    appliedActions,
    reasons,
    replies,
    tags: sample.tags ?? [],
  };
}

export async function runEvalSuite(options: {
  samples: EvalSample[];
  client: EvalHookClient;
  fakeTms: FakeTms;
  apiKey: string;
  now?: Date;
}): Promise<EvalSummary> {
  const { samples, client, fakeTms, apiKey } = options;
  const fixedNow = options.now;
  const referenceNow = fixedNow ?? new Date();
  const referenceDateIst = formatIstDate(referenceNow);

  for (const pin of KNOWN_SAMPLE_PINCODES) {
    fakeTms.addServiceablePincode(pin);
  }

  const ndrs = samples.map((sample, idx) => buildSyntheticNdr(sample, idx));
  fakeTms.seedTenant(apiKey, ndrs);

  const results: CaseResult[] = [];
  const byAction: Record<string, { total: number; passed: number }> = {};
  const byLanguage: Record<string, { total: number; passed: number }> = {};

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    const ndr = ndrs[i];
    const caseNow = sample.now_iso ? new Date(sample.now_iso) : (fixedNow ?? new Date());

    const started = await client.startConversation({ awb: ndr.awb, tms_api_key: apiKey });
    const replies: string[] = started.messages.map((m) => m.text);

    for (const turn of sample.customer_turns) {
      const turnRes = await client.sendMessage(started.conversation_id, { text: turn });
      replies.push(...turnRes.messages.map((m) => m.text));
    }

    const result = evaluateCaseOutcome({
      sample,
      awb: ndr.awb,
      appliedWrites: fakeTms.getTenant(apiKey).appliedWrites,
      replies,
      now: caseNow,
    });
    results.push(result);

    byAction[sample.gold.action] ??= { total: 0, passed: 0 };
    byAction[sample.gold.action].total += 1;
    if (result.passed) byAction[sample.gold.action].passed += 1;

    byLanguage[sample.language] ??= { total: 0, passed: 0 };
    byLanguage[sample.language].total += 1;
    if (result.passed) byLanguage[sample.language].passed += 1;
  }

  const passed = results.filter((r) => r.passed).length;
  const label =
    client.mode === 'stub'
      ? 'STUB RESULTS — NOT REAL AGENT ACCURACY (minimal plumbing stub)'
      : client.mode === 'agent'
        ? 'REAL AGENT RESULTS'
        : 'LIVE EVAL HOOK RESULTS';

  return {
    mode: client.mode,
    label,
    referenceDateIst,
    total: results.length,
    passed,
    failed: results.length - passed,
    sundayReaskCases: results.filter((r) => r.sundayReaskExpected).length,
    byAction,
    byLanguage,
    results,
  };
}

export function formatEvalSummary(summary: EvalSummary): string {
  const pct = summary.total === 0 ? 0 : ((summary.passed / summary.total) * 100).toFixed(1);
  const lines = [
    `=== ${summary.label} ===`,
    `Mode: ${summary.mode.toUpperCase()} | Reference IST date: ${summary.referenceDateIst}`,
    `Total: ${summary.total} | Passed: ${summary.passed} (${pct}%) | Failed: ${summary.failed} | Sunday re-ask cases: ${summary.sundayReaskCases}`,
    'By action:',
    ...Object.entries(summary.byAction)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `  - ${k}: ${v.passed}/${v.total}`),
    'By language:',
    ...Object.entries(summary.byLanguage)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `  - ${k}: ${v.passed}/${v.total}`),
  ];
  return lines.join('\n');
}

/**
 * Checks captured prompt/log strings for raw PII tokens (phone numbers, names, addresses).
 * Attach the real chat agent's prompt/log capture hook once merged.
 */
export function findPiiLeaks(
  strings: string[],
  tokens: string[],
): Array<{ token: string; match: string }> {
  const leaks: Array<{ token: string; match: string }> = [];
  for (const token of tokens) {
    const normalized = token.trim();
    if (!normalized) continue;
    for (const s of strings) {
      if (s.includes(normalized)) {
        leaks.push({ token: normalized, match: s.slice(0, 160) });
      }
    }
  }
  return leaks;
}
