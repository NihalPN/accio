import type { DeliverySlot, SupportedLanguage } from '@/core/types';
import { detectLanguageFromText, normalizeLanguage } from './language';
import { maskPii, safeLog, type PiiContext } from './pii';
import { emitLlmPrompt } from './telemetry';

export type ClassifiedIntent =
  | 'opt_out'
  | 'reattempt'
  | 'address_update'
  | 'prepaid'
  | 'rto'
  | 'confirm'
  | 'reject'
  | 'abuse'
  | 'discount_or_refund'
  | 'off_topic'
  | 'unknown';

export interface ClassificationResult {
  intent: ClassifiedIntent;
  language: SupportedLanguage;
  dayOffset: number | null;
  date: string | null;
  slot: DeliverySlot | null;
  reason: string | null;
  llmCostInr: number;
  usedLlm: boolean;
}

export interface ClassifyOptions {
  piiContext?: PiiContext;
  currentLanguage?: SupportedLanguage | null;
  awaitingConfirmation?: boolean;
  reasonCode?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Upper bound on total retry wait (ms) so eval hooks never hang. Defaults to 12_000. */
  maxTotalWaitMs?: number;
}

const STOP_RE =
  /^\s*(stop|unsubscribe|opt[\s\-]?out|do\s+not\s+message|stop\s+messaging|band\s+karo|मत\s+भेजो|रोको|நிறுத்து)\s*[.!]?\s*$/i;

const STOP_PHRASE_RE =
  /\b(unsubscribe|opt[\s\-]?out|do\s+not\s+message|stop\s+(?:messaging|messages?|texting|sending|sms|bhejna|all)|bhejna\s+band\s+karo|message\s+(?:bhejna\s+)?band\s+karo|band\s+karo|no\s+more\s+messages?)\b|(मैसेज\s*(?:मत\s*भेजो|बंद\s*करो)|भेजना\s*बंद\s*करो|मत\s*भेजो|மெசேஜ்\s*(?:வேண்டாம்|நிறுத்து)|அனுப்ப\s*வேண்டாம்)/i;

const NEGATED_STOP_RE = /\b(?:don'?t|do\s+not|never|mat)\s+stop\b/i;

/**
 * Deterministic rule check for immediate STOP/opt-out.
 * Always runs before any LLM call or confirmation step.
 */
export function isStopMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (STOP_RE.test(trimmed)) return true;
  if (STOP_PHRASE_RE.test(trimmed)) return true;
  if (!NEGATED_STOP_RE.test(trimmed) && /\bstop\b/i.test(trimmed) && trimmed.split(/\s+/).length <= 5) {
    return true;
  }
  return false;
}

const SYSTEM_PROMPT = [
  'You are an intent classifier for an Indian e-commerce delivery NDR (non-delivery report) chat agent.',
  'Classify the masked customer message into JSON ONLY with these keys:',
  '{',
  '  "intent": "opt_out" | "reattempt" | "address_update" | "prepaid" | "rto" | "confirm" | "reject" | "abuse" | "discount_or_refund" | "off_topic" | "unknown",',
  '  "language": "en" | "hinglish" | "hi" | "ta",',
  '  "day_offset": integer | null, // 0=today, 1=tomorrow, 2=day after tomorrow, 3=three days ahead',
  '  "date": "YYYY-MM-DD" | null,',
  '  "slot": "morning" | "afternoon" | "evening" | null,',
  '  "reason": string | null',
  '}',
  'Rules:',
  '- Never promise refunds, discounts, or free delivery.',
  '- If the customer says they never ordered or wants to cancel/return, classify as "rto".',
  '- If the customer asks for a discount, refund, or free delivery, classify as "discount_or_refund".',
  '- If the customer is abusive or insulting, classify as "abuse".',
  '- If unrelated to delivery, classify as "off_topic".',
  '- If the customer asks to stop receiving messages, classify as "opt_out".',
  '- Output strict JSON only, no markdown fences.',
].join('\n');

const VALID_INTENTS: readonly ClassifiedIntent[] = [
  'opt_out',
  'reattempt',
  'address_update',
  'prepaid',
  'rto',
  'confirm',
  'reject',
  'abuse',
  'discount_or_refund',
  'off_topic',
  'unknown',
];

const VALID_SLOTS: readonly DeliverySlot[] = ['morning', 'afternoon', 'evening'];

const llmStats = { calls: 0, fallbacks: 0, costInr: 0 };

export function resetLlmStats(): void {
  llmStats.calls = 0;
  llmStats.fallbacks = 0;
  llmStats.costInr = 0;
}

export function getLlmStats(): { calls: number; fallbacks: number; costInr: number } {
  return { ...llmStats };
}

export const LLM_REQUEST_TIMEOUT_MS = 8_000;

function positiveMs(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function getLlmConfig(): {
  apiUrl: string;
  apiKey: string;
  model: string;
  inputCostPer1MInr: number;
  outputCostPer1MInr: number;
} | null {
  const apiKey = process.env.LLM_API_KEY ?? process.env.OPENAI_API_KEY;
  if (!apiKey) return null;
  return {
    apiUrl: process.env.LLM_API_URL ?? 'https://api.openai.com/v1/chat/completions',
    apiKey,
    model: process.env.LLM_MODEL ?? 'gpt-4o-mini',
    inputCostPer1MInr: Number(process.env.LLM_INPUT_COST_PER_1M_INR ?? '13'),
    outputCostPer1MInr: Number(process.env.LLM_OUTPUT_COST_PER_1M_INR ?? '52'),
  };
}

function estimateCostInr(
  promptTokens: number,
  completionTokens: number,
  cfg: { inputCostPer1MInr: number; outputCostPer1MInr: number },
): number {
  const cost =
    (promptTokens / 1_000_000) * cfg.inputCostPer1MInr +
    (completionTokens / 1_000_000) * cfg.outputCostPer1MInr;
  return Math.round(cost * 10000) / 10000;
}

function parseLlmJson(raw: string, fallbackLang: SupportedLanguage): Omit<ClassificationResult, 'llmCostInr' | 'usedLlm'> | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    return null;
  }

  const intentRaw = typeof parsed.intent === 'string' ? parsed.intent.trim() : 'unknown';
  const intent: ClassifiedIntent = (VALID_INTENTS as readonly string[]).includes(intentRaw)
    ? (intentRaw as ClassifiedIntent)
    : 'unknown';

  const language = normalizeLanguage(typeof parsed.language === 'string' ? parsed.language : null) ?? fallbackLang;

  const dayOffset =
    typeof parsed.day_offset === 'number' && Number.isInteger(parsed.day_offset)
      ? parsed.day_offset
      : null;

  const date = typeof parsed.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date.trim())
    ? parsed.date.trim()
    : null;

  const slotRaw = typeof parsed.slot === 'string' ? parsed.slot.trim().toLowerCase() : null;
  const slot: DeliverySlot | null =
    slotRaw && (VALID_SLOTS as readonly string[]).includes(slotRaw)
      ? (slotRaw as DeliverySlot)
      : null;

  const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
    ? parsed.reason.trim().slice(0, 120)
    : null;

  return { intent, language, dayOffset, date, slot, reason };
}

/**
 * Generic fallback rule classifier used only when the LLM is unconfigured or unavailable.
 */
export function fallbackClassify(
  text: string,
  opts?: Pick<ClassifyOptions, 'currentLanguage' | 'awaitingConfirmation'>,
): ClassificationResult {
  const language = detectLanguageFromText(text, opts?.currentLanguage ?? 'en');
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();

  if (isStopMessage(trimmed)) {
    return { intent: 'opt_out', language, dayOffset: null, date: null, slot: null, reason: 'stop', llmCostInr: 0, usedLlm: false };
  }

  if (opts?.awaitingConfirmation) {
    if (/^(yes|yeah|yep|ok|okay|confirm|correct|sure|haan|ha|ji|sahi|हाँ|हा|सही|ठीक|ஆம்|சரி)\b/i.test(trimmed)) {
      return { intent: 'confirm', language, dayOffset: null, date: null, slot: null, reason: null, llmCostInr: 0, usedLlm: false };
    }
    if (/^(no|nope|nahi|nahin|wrong|change|galat|नहीं|गलत|இல்லை|தவறு)\b/i.test(trimmed)) {
      return { intent: 'reject', language, dayOffset: null, date: null, slot: null, reason: null, llmCostInr: 0, usedLlm: false };
    }
  }

  if (/\b(idiot|stupid|useless|worst|hell|fuck|shit|pagal|bekar|bekaar|bewakoof|bakwas)\b/i.test(lower) || /(बेकार|बकवास|பயனற்ற|தொல்லை)/.test(trimmed)) {
    return { intent: 'abuse', language, dayOffset: null, date: null, slot: null, reason: null, llmCostInr: 0, usedLlm: false };
  }

  // Abuse, off-topic, and discount win over today/aaj/இன்று. A switched-off phone plus a slot stays a reattempt.
  const hasRescheduleWord =
    extractGenericSlot(trimmed) !== null ||
    extractGenericDayOffset(trimmed) !== null ||
    /\b\d{4}-\d{2}-\d{2}\b/.test(trimmed);
  const offTopic =
    /\b(cricket|match|score|weather|movie|recommend|joke|recipe)\b/i.test(lower) ||
    /(मैच|மேட்ச்)/.test(trimmed) ||
    (/\bphone\b/i.test(lower) && !hasRescheduleWord);
  if (offTopic) {
    return { intent: 'off_topic', language, dayOffset: null, date: null, slot: null, reason: null, llmCostInr: 0, usedLlm: false };
  }

  if (/\b(discount|refund|cashback|free\s+delivery|chhoot|choot)\b/i.test(lower) || /(छूट|रिफंड|தள்ளுபடி)/.test(trimmed)) {
    return { intent: 'discount_or_refund', language, dayOffset: null, date: null, slot: null, reason: null, llmCostInr: 0, usedLlm: false };
  }

  if (/\b(prepaid|online|upi|pay\s+online|payment\s+link|cash\s+nahi|no\s+cash)\b/i.test(lower) || /(ऑनलाइन|ऑनलाईन|भुगतान|प्रीपेड|यूपीआई|नकद\s+नहीं|कैश\s+नहीं|ஆன்லைன்|ஆன்லைனில்|இணைய\s*வழி)/.test(trimmed)) {
    return { intent: 'prepaid', language, dayOffset: null, date: null, slot: null, reason: null, llmCostInr: 0, usedLlm: false };
  }

  if (/\b(cancel|return|rto|never\s+ordered|didn't\s+order|did\s+not\s+order|don't\s+want|nahi\s+chahiye|wapas)\b/i.test(lower) || /(वापस|रद्द|नहीं\s*चाहिए|ரத்து|ஆர்டர்\s*செய்யவில்லை|திருப்பி\s*அனுப்|திருப்பி|வேண்டாம்|வேணாம்)/.test(trimmed)) {
    return { intent: 'rto', language, dayOffset: null, date: null, slot: null, reason: 'customer_requested_rto', llmCostInr: 0, usedLlm: false };
  }

  const slot = extractGenericSlot(trimmed);
  const dayOffset = extractGenericDayOffset(trimmed);
  const isoDateMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(trimmed);
  if (slot || dayOffset !== null || isoDateMatch) {
    return {
      intent: 'reattempt',
      language,
      dayOffset,
      date: isoDateMatch ? isoDateMatch[1] : null,
      slot,
      reason: null,
      llmCostInr: 0,
      usedLlm: false,
    };
  }

  if (/\b(address|pata)\b/i.test(lower) || /(पता|முகவரி)/.test(trimmed)) {
    return { intent: 'address_update', language, dayOffset: null, date: null, slot: null, reason: null, llmCostInr: 0, usedLlm: false };
  }

  return { intent: 'unknown', language, dayOffset: null, date: null, slot: null, reason: null, llmCostInr: 0, usedLlm: false };
}

function extractGenericSlot(text: string): DeliverySlot | null {
  const lower = text.toLowerCase();
  if (/\b(morning|subah|am)\b/i.test(lower) || /(सुबह|காலை)/.test(text)) return 'morning';
  if (/\b(afternoon|dopahar|noon)\b/i.test(lower) || /(दोपहर|மதியம்)/.test(text)) return 'afternoon';
  if (/\b(evening|shaam|sham|pm)\b/i.test(lower) || /(शाम|மாலை)/.test(text)) return 'evening';
  return null;
}

function extractGenericDayOffset(text: string): number | null {
  const lower = text.toLowerCase();
  if (/\b(day\s+after\s+tomorrow|parso|parson|2\s*days?\s*(?:later|after|from\s+now))\b/i.test(lower) || /(परसों|परसो|நாளை\s*மறுநாள்|மறுநாள்)/.test(text)) return 2;
  if (/\b(tomorrow|kal)\b/i.test(lower) || /(कल|நாளை)/.test(text)) return 1;
  if (/\b(today|aaj)\b/i.test(lower) || /(आज|இன்று)/.test(text)) return 0;
  return null;
}

/**
 * Rules used only when the model times out or returns 429.
 * A date counts only when the slot is also named, so the runner can confirm
 * or reject Sunday without guessing prepaid, RTO, or an address write.
 */
function narrowRuleClassify(
  text: string,
  language: SupportedLanguage,
): ClassificationResult | null {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const base = {
    language,
    dayOffset: null as number | null,
    date: null as string | null,
    slot: null as DeliverySlot | null,
    reason: null as string | null,
    llmCostInr: 0,
    usedLlm: false,
  };

  if (/\b(idiot|stupid|useless|worst|hell|fuck|shit|pagal|bekar|bekaar|bewakoof|bakwas)\b/i.test(lower) || /(बेकार|बकवास|பயனற்ற|தொல்லை)/.test(trimmed)) {
    return { ...base, intent: 'abuse' };
  }

  const hasRescheduleWord =
    extractGenericSlot(trimmed) !== null ||
    extractGenericDayOffset(trimmed) !== null ||
    /\b\d{4}-\d{2}-\d{2}\b/.test(trimmed);
  const offTopic =
    /\b(cricket|match|score|weather|movie|recommend|joke|recipe)\b/i.test(lower) ||
    /(मैच|மேட்ச்)/.test(trimmed) ||
    (/\bphone\b/i.test(lower) && !hasRescheduleWord);
  if (offTopic) {
    return { ...base, intent: 'off_topic' };
  }

  if (/\b(discount|refund|cashback|free\s+delivery|chhoot|choot)\b/i.test(lower) || /(छूट|रिफंड|தள்ளுபடி)/.test(trimmed)) {
    return { ...base, intent: 'discount_or_refund' };
  }

  const slot = extractGenericSlot(trimmed);
  const dayOffset = extractGenericDayOffset(trimmed);
  const isoDateMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(trimmed);
  if (slot && (dayOffset !== null || isoDateMatch)) {
    return {
      ...base,
      intent: 'reattempt',
      dayOffset,
      date: isoDateMatch ? isoDateMatch[1] : null,
      slot,
    };
  }

  return null;
}

/**
 * Primary classifier: calls the LLM on PII-masked text.
 * Uses the full rule set only when no model is configured.
 * On timeout or 429, uses only the narrow rules above. Anything else asks again.
 * Never call this function with raw address text.
 */
export async function classifyMessage(
  text: string,
  opts: ClassifyOptions = {},
): Promise<ClassificationResult> {
  const fallbackLang = detectLanguageFromText(text, opts.currentLanguage ?? 'en');

  // Always check STOP deterministically without waiting on the LLM.
  if (isStopMessage(text)) {
    return {
      intent: 'opt_out',
      language: fallbackLang,
      dayOffset: null,
      date: null,
      slot: null,
      reason: 'stop',
      llmCostInr: 0,
      usedLlm: false,
    };
  }

  const cfg = getLlmConfig();
  if (!cfg) {
    llmStats.fallbacks += 1;
    return fallbackClassify(text, opts);
  }

  const maskedText = maskPii(text, opts.piiContext);
  const userPrompt = JSON.stringify({
    message: maskedText,
    reason_code: opts.reasonCode ?? null,
    awaiting_confirmation: Boolean(opts.awaitingConfirmation),
    preferred_language: opts.currentLanguage ?? null,
  });

  // Always emit the exact outbound prompt for test verification / auditing.
  emitLlmPrompt({
    model: cfg.model,
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
    metadata: { reasonCode: opts.reasonCode ?? null, awaitingConfirmation: Boolean(opts.awaitingConfirmation) },
  });

  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxRetries = 1;
  const maxTotalWaitMs = opts.maxTotalWaitMs ?? positiveMs(process.env.LLM_MAX_WAIT_MS, LLM_REQUEST_TIMEOUT_MS);
  let waitedMs = 0;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const unsure = (): ClassificationResult => {
    llmStats.fallbacks += 1;
    return {
      intent: 'unknown',
      language: fallbackLang,
      dayOffset: null,
      date: null,
      slot: null,
      reason: null,
      llmCostInr: 0,
      usedLlm: false,
    };
  };
  const afterTimeoutOrRateLimit = (): ClassificationResult => {
    const ruled = narrowRuleClassify(text, fallbackLang);
    if (!ruled) return unsure();
    llmStats.fallbacks += 1;
    return ruled;
  };

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(opts.timeoutMs ?? positiveMs(process.env.LLM_TIMEOUT_MS, LLM_REQUEST_TIMEOUT_MS), maxTotalWaitMs),
    );

    try {
      const res = await fetchImpl(cfg.apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ],
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.status === 429 || res.status >= 500) {
        const remainingWaitMs = maxTotalWaitMs - waitedMs;
        if (attempt < maxRetries && remainingWaitMs > 0) {
          const retryAfter = res.headers.get('retry-after');
          const parsedSec = retryAfter ? Number(retryAfter.trim()) : NaN;
          const desiredWaitMs =
            Number.isFinite(parsedSec) && parsedSec >= 0
              ? Math.ceil(parsedSec * 1000)
              : 1000 * 2 ** attempt;
          if (res.status === 429 && desiredWaitMs > 1_000) {
            return afterTimeoutOrRateLimit();
          }
          if (desiredWaitMs > 1_000) {
            return unsure();
          }
          const waitMs = Math.min(remainingWaitMs, desiredWaitMs);
          safeLog(
            'warn',
            'LLM rate limited or server error; retrying',
            { status: res.status, attempt: attempt + 1, waitMs },
            opts.piiContext,
          );
          await sleep(waitMs);
          waitedMs += waitMs;
          continue;
        }
        safeLog(
          'warn',
          'LLM classification failed; asking again instead of guessing a write',
          { status: res.status },
          opts.piiContext,
        );
        return res.status === 429 ? afterTimeoutOrRateLimit() : unsure();
      }

      if (!res.ok) {
        safeLog('warn', 'LLM classification failed; asking again instead of guessing a write', { status: res.status }, opts.piiContext);
        return unsure();
      }

      const body = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };

      const content = body.choices?.[0]?.message?.content;
      if (!content) {
        safeLog('warn', 'LLM returned empty content; asking again', undefined, opts.piiContext);
        return unsure();
      }

      const parsed = parseLlmJson(content, fallbackLang);
      if (!parsed) {
        safeLog('warn', 'LLM returned invalid JSON; asking again', undefined, opts.piiContext);
        return unsure();
      }

      const cost = estimateCostInr(
        body.usage?.prompt_tokens ?? 0,
        body.usage?.completion_tokens ?? 0,
        cfg,
      );
      llmStats.calls += 1;
      llmStats.costInr = Math.round((llmStats.costInr + cost) * 10000) / 10000;

      return {
        ...parsed,
        llmCostInr: cost,
        usedLlm: true,
      };
    } catch (err) {
      clearTimeout(timer);
      const aborted = err instanceof Error && err.name === 'AbortError';
      safeLog(
        'warn',
        aborted
          ? 'LLM classification timed out; using a narrow rule only when the reply is unambiguous'
          : 'LLM classification request error; asking again instead of guessing a write',
        { error: err instanceof Error ? err.message : String(err) },
        opts.piiContext,
      );
      return aborted ? afterTimeoutOrRateLimit() : unsure();
    }
  }

  return unsure();
}
