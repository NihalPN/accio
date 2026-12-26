import { redactApiKey } from '@/core/crypto';
import { emitLog, type SafeLogLevel } from './telemetry';

export interface PiiContext {
  customerName?: string | null;
  customerPhone?: string | null;
  addressLine1?: string | null;
  addressCity?: string | null;
  addressPincode?: string | null;
  landmark?: string | null;
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// Matches Indian mobile numbers with optional +91/91/0 prefix and spaces/hyphens.
// Uses alphanumeric boundaries so digits embedded in AWB/NDR IDs are not masked.
const INDIAN_PHONE_RE = /(?<![A-Za-z0-9])(?:\+?91[\s\-]?|0)?[6-9]\d{4}[\s\-]?\d{5}(?![A-Za-z0-9])/g;
// Generic fallback for any 10-12 digit phone-like sequence separated by spaces/dashes.
const GENERIC_PHONE_RE = /(?<![A-Za-z0-9])(?:\+?\d[\s\-]?){10,12}(?![A-Za-z0-9])/g;
// Indian 6-digit pincode standalone (must not match digits embedded inside AWB/NDR IDs).
const PINCODE_RE = /(?<![A-Za-z0-9])[1-9]\d{5}(?![A-Za-z0-9])/g;

const SENSITIVE_KEY_RE = /(api[_-]?key|secret|token|authorization|password|phone|mobile|address|line1|landmark|customer[_-]?name)/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildFlexibleDigitsRegex(digits: string): RegExp | null {
  if (digits.length < 7) return null;
  const pattern = digits.split('').map(escapeRegExp).join('[\\s\\-]*');
  return new RegExp(`(?<!\\d)(?:\\+?91[\\s\\-]*)?${pattern}(?!\\d)`, 'g');
}

function replaceKnownText(input: string, value: string | null | undefined, placeholder: string): string {
  if (!value) return input;
  const trimmed = value.trim();
  if (trimmed.length < 3) return input;
  const re = new RegExp(escapeRegExp(trimmed), 'gi');
  return input.replace(re, placeholder);
}

/**
 * Masks phone numbers, customer names, and addresses before any LLM call or log line.
 */
export function maskPii(text: string, ctx?: PiiContext): string {
  let out = text;

  // 1. Exact customer phone (and last 10 digits with flexible separators).
  if (ctx?.customerPhone) {
    const digits = ctx.customerPhone.replace(/\D/g, '');
    const core = digits.length >= 10 ? digits.slice(-10) : digits;
    const exactRe = buildFlexibleDigitsRegex(core);
    if (exactRe) out = out.replace(exactRe, '[PHONE]');
    out = replaceKnownText(out, ctx.customerPhone, '[PHONE]');
  }

  // 2. Exact known address line, segments, and landmark.
  if (ctx?.addressLine1) {
    out = replaceKnownText(out, ctx.addressLine1, '[ADDRESS]');
    const segments = ctx.addressLine1
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length >= 5);
    for (const seg of segments) {
      out = replaceKnownText(out, seg, '[ADDRESS]');
    }
  }
  if (ctx?.landmark) {
    out = replaceKnownText(out, ctx.landmark, '[LANDMARK]');
  }
  if (ctx?.addressPincode) {
    out = replaceKnownText(out, ctx.addressPincode, '[PINCODE]');
  }

  // 3. Exact customer name and individual tokens (>= 3 chars).
  if (ctx?.customerName) {
    out = replaceKnownText(out, ctx.customerName, '[NAME]');
    const tokens = ctx.customerName
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 3);
    for (const token of tokens) {
      const tokenRe = new RegExp(`\\b${escapeRegExp(token)}\\b`, 'gi');
      out = out.replace(tokenRe, '[NAME]');
    }
  }

  // 4. Generic PII patterns.
  out = out.replace(EMAIL_RE, '[EMAIL]');
  out = out.replace(INDIAN_PHONE_RE, '[PHONE]');
  out = out.replace(GENERIC_PHONE_RE, '[PHONE]');
  out = out.replace(PINCODE_RE, '[PINCODE]');

  return out;
}

export function maskObject(value: unknown, ctx?: PiiContext, depth = 0): unknown {
  if (depth > 6) return '[TRUNCATED]';
  if (typeof value === 'string') return maskPii(value, ctx);
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskObject(item, ctx, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        if (typeof val === 'string' && /(api[_-]?key|authorization)/i.test(key)) {
          out[key] = redactApiKey(val);
        } else {
          out[key] = '[REDACTED]';
        }
      } else {
        out[key] = maskObject(val, ctx, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function safeLog(
  level: SafeLogLevel,
  message: string,
  data?: Record<string, unknown>,
  ctx?: PiiContext,
): void {
  const maskedMessage = maskPii(message, ctx);
  const maskedData = data ? (maskObject(data, ctx) as Record<string, unknown>) : undefined;
  const event = {
    level,
    message: maskedMessage,
    ...(maskedData ? { data: maskedData } : {}),
    at: new Date().toISOString(),
  };

  emitLog(event);

  const line = JSON.stringify(event);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else if (level === 'debug') {
    console.debug(line);
  } else {
    console.log(line);
  }
}
