import crypto from 'node:crypto';
import type {
  AddressWritePayload,
  DeliverySlot,
  TmsWriteAction,
  TmsWritePayload,
} from './types';

export const VALID_SLOTS: readonly DeliverySlot[] = ['morning', 'afternoon', 'evening'] as const;

export const MAX_REATTEMPT_DAY_OFFSET = 3;
export const IST_TIMEZONE = 'Asia/Kolkata';

export interface ValidationResult<T> {
  ok: true;
  value: T;
}

export interface ValidationError {
  ok: false;
  code:
    | 'INVALID_DATE_FORMAT'
    | 'DATE_OUT_OF_RANGE'
    | 'SUNDAY_NOT_ALLOWED'
    | 'INVALID_SLOT'
    | 'INVALID_PINCODE'
    | 'MISSING_HOUSE_NUMBER'
    | 'MISSING_LANDMARK'
    | 'MISSING_CITY';
  message: string;
}

export type ValidationOutcome<T> = ValidationResult<T> | ValidationError;

/**
 * Returns the calendar date YYYY-MM-DD in IST (Asia/Kolkata) for a given Date instant.
 */
export function formatIstDate(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

/**
 * Parses a YYYY-MM-DD string as a UTC midnight Date for safe calendar arithmetic.
 */
function parseCalendarDate(dateStr: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return d;
}

export function addDaysToIstDate(istDateStr: string, offsetDays: number): string {
  const base = parseCalendarDate(istDateStr);
  if (!base) {
    throw new Error(`Invalid IST date string: ${istDateStr}`);
  }
  base.setUTCDate(base.getUTCDate() + offsetDays);
  const y = base.getUTCFullYear();
  const m = String(base.getUTCMonth() + 1).padStart(2, '0');
  const d = String(base.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isSundayIstDate(istDateStr: string): boolean {
  const d = parseCalendarDate(istDateStr);
  if (!d) return false;
  return d.getUTCDay() === 0;
}

/**
 * Converts a day_offset (0..3) or YYYY-MM-DD string to an absolute IST date string
 * and validates: today <= date <= today + 3 days (IST), and never Sunday.
 */
export function validateAndResolveReattemptDate(
  dateOrOffset: string | number,
  now: Date = new Date(),
): ValidationOutcome<string> {
  const todayIst = formatIstDate(now);
  const todayUtc = parseCalendarDate(todayIst)!;

  let resolvedStr: string;
  if (typeof dateOrOffset === 'number') {
    if (!Number.isInteger(dateOrOffset)) {
      return {
        ok: false,
        code: 'INVALID_DATE_FORMAT',
        message: 'Re-attempt day offset must be an integer.',
      };
    }
    resolvedStr = addDaysToIstDate(todayIst, dateOrOffset);
  } else {
    const trimmed = dateOrOffset.trim();
    if (!parseCalendarDate(trimmed)) {
      return {
        ok: false,
        code: 'INVALID_DATE_FORMAT',
        message: 'Re-attempt date must be in YYYY-MM-DD format.',
      };
    }
    resolvedStr = trimmed;
  }

  const targetUtc = parseCalendarDate(resolvedStr)!;
  const diffDays = Math.round((targetUtc.getTime() - todayUtc.getTime()) / 86_400_000);

  if (diffDays < 0 || diffDays > MAX_REATTEMPT_DAY_OFFSET) {
    return {
      ok: false,
      code: 'DATE_OUT_OF_RANGE',
      message: `Re-attempt date must be between today (${todayIst}) and ${MAX_REATTEMPT_DAY_OFFSET} days ahead in IST.`,
    };
  }

  if (isSundayIstDate(resolvedStr)) {
    return {
      ok: false,
      code: 'SUNDAY_NOT_ALLOWED',
      message: 'Re-attempt deliveries cannot be scheduled on Sunday.',
    };
  }

  return { ok: true, value: resolvedStr };
}

export function validateSlot(slot: string): ValidationOutcome<DeliverySlot> {
  const normalized = slot.trim().toLowerCase();
  if ((VALID_SLOTS as readonly string[]).includes(normalized)) {
    return { ok: true, value: normalized as DeliverySlot };
  }
  return {
    ok: false,
    code: 'INVALID_SLOT',
    message: `Delivery slot must be one of: ${VALID_SLOTS.join(', ')}.`,
  };
}

export function validatePincodeFormat(pincode: string): ValidationOutcome<string> {
  const trimmed = pincode.trim();
  if (!/^[1-9]\d{5}$/.test(trimmed)) {
    return {
      ok: false,
      code: 'INVALID_PINCODE',
      message: 'Pincode must be a valid 6-digit Indian pincode.',
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates address fields before confirming with the customer or writing to TMS.
 * Caller should also verify serviceability via TmsGateway.checkPincode during conversation
 * AND again before the TMS write.
 */
export function validateAddressFields(input: {
  line1: string;
  landmark: string;
  pincode: string;
  city: string;
}): ValidationOutcome<AddressWritePayload> {
  const line1 = input.line1.trim();
  const landmark = input.landmark.trim();
  const city = input.city.trim();

  // Require at least one digit (house/flat/plot number) in line1.
  if (!line1 || !/\d/.test(line1)) {
    return {
      ok: false,
      code: 'MISSING_HOUSE_NUMBER',
      message: 'Address line1 must include a house, flat, or plot number.',
    };
  }

  if (!landmark) {
    return {
      ok: false,
      code: 'MISSING_LANDMARK',
      message: 'Address must include a landmark.',
    };
  }

  if (!city) {
    return {
      ok: false,
      code: 'MISSING_CITY',
      message: 'Address must include a city.',
    };
  }

  const pincodeResult = validatePincodeFormat(input.pincode);
  if (!pincodeResult.ok) {
    return pincodeResult;
  }

  return {
    ok: true,
    value: {
      line1,
      landmark,
      city,
      pincode: pincodeResult.value,
    },
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = canonicalize(v);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministic Idempotency-Key derived from tenant_id + ndr_id + action + canonical payload.
 * For `reattempt`, payload.date MUST already be an absolute IST YYYY-MM-DD date.
 */
export function computeIdempotencyKey(
  tenantId: string,
  ndrId: string,
  action: TmsWriteAction,
  payload: TmsWritePayload,
): string {
  const canonicalPayload = JSON.stringify(canonicalize(payload));
  const raw = `${tenantId}|${ndrId}|${action}|${canonicalPayload}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}
