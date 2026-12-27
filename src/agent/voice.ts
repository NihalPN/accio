import { createHmac, timingSafeEqual } from 'node:crypto';
import { safeLog } from './pii';

export interface VoiceCallInput {
  phone: string | null | undefined;
  optedOut: boolean;
  awb: string;
  fetchImpl?: typeof fetch;
}

export type VoiceCallResult = 'skipped' | 'placed' | 'failed';

export function isVoiceEnabled(): boolean {
  return process.env.VOICE_ENABLED === 'true';
}

export function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function voiceAllowlist(): Set<string> {
  const raw = process.env.VOICE_ALLOWLIST ?? '';
  const numbers = raw
    .split(',')
    .map((part) => normalizePhone(part.trim()))
    .filter((part) => part.length >= 10);
  return new Set(numbers);
}

export function isAllowlisted(phone: string): boolean {
  return voiceAllowlist().has(normalizePhone(phone));
}

export function signTwilioRequest(
  authToken: string,
  url: string,
  params: Record<string, string>,
): string {
  const payload = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
}

export function verifyTwilioSignature(
  url: string,
  params: Record<string, string>,
  signature: string | null | undefined,
  authToken: string | undefined,
): boolean {
  if (!signature || !authToken) return false;
  const expected = signTwilioRequest(authToken, url, params);
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function safeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'voice call failed';
  return raw.replace(/\+?\d[\d\s-]{8,}\d/g, '[PHONE]');
}

async function placeTwilioCall(phone: string, awb: string, fetchImpl: typeof fetch): Promise<void> {
  const sid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const token = process.env.TWILIO_AUTH_TOKEN?.trim();
  const from = process.env.TWILIO_FROM_NUMBER?.trim();
  if (!sid || !token || !from) {
    throw new Error('Twilio voice is enabled but credentials are missing');
  }

  const body = new URLSearchParams({
    To: phone,
    From: from,
    Twiml: '<Response><Say>This is Dellivery about a missed delivery. Please reply in the chat.</Say></Response>',
  });
  const base = process.env.PUBLIC_BASE_URL?.replace(/\/+$/, '');
  if (base) {
    body.set('StatusCallback', `${base}/api/voice/twilio/status`);
    body.set('StatusCallbackMethod', 'POST');
  }

  const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  if (!res.ok) {
    throw new Error(`Twilio call failed with status ${res.status} for awb ${awb}`);
  }
}

/**
 * One voice attempt after an unanswered reminder.
 * Off unless VOICE_ENABLED=true. Allowlisted numbers only. Never opted-out customers.
 * Failures are swallowed by the caller so chat handoff still completes.
 */
export async function maybePlaceVoiceCall(input: VoiceCallInput): Promise<VoiceCallResult> {
  if (!isVoiceEnabled()) return 'skipped';
  if (input.optedOut || !input.phone || !isAllowlisted(input.phone)) {
    safeLog('info', 'Voice call skipped', { awb: input.awb, optedOut: input.optedOut });
    return 'skipped';
  }
  try {
    await placeTwilioCall(input.phone, input.awb, input.fetchImpl ?? fetch);
    safeLog('info', 'Voice call placed', { awb: input.awb });
    return 'placed';
  } catch (err) {
    safeLog('warn', 'Voice call failed', { awb: input.awb, error: safeError(err) });
    return 'failed';
  }
}

export function handleTwilioWebhook(input: {
  url: string;
  signature: string | null;
  params: Record<string, string>;
  authToken: string | undefined;
}): { status: number } {
  if (!verifyTwilioSignature(input.url, input.params, input.signature, input.authToken)) {
    return { status: 403 };
  }
  safeLog('info', 'Twilio voice status', {
    callStatus: input.params.CallStatus ?? 'unknown',
  });
  return { status: 204 };
}
