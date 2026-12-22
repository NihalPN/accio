import { describe, expect, it } from 'vitest';
import { decryptApiKey, encryptApiKey, redactApiKey } from '@/core/crypto';
import {
  computeIdempotencyKey,
  validateAddressFields,
  validateAndResolveReattemptDate,
  validatePincodeFormat,
  validateSlot,
} from '@/core/validation';

describe('validation & idempotency', () => {
  // 2026-12-22 is Tuesday in IST.
  const tuesdayIst = new Date('2026-12-22T10:00:00+05:30');

  it('converts day_offset to absolute IST date', () => {
    expect(validateAndResolveReattemptDate(0, tuesdayIst)).toEqual({
      ok: true,
      value: '2026-12-22',
    });
    expect(validateAndResolveReattemptDate(2, tuesdayIst)).toEqual({
      ok: true,
      value: '2026-12-24',
    });
    expect(validateAndResolveReattemptDate(3, tuesdayIst)).toEqual({
      ok: true,
      value: '2026-12-25',
    });
  });

  it('rejects out-of-range dates', () => {
    expect(validateAndResolveReattemptDate(-1, tuesdayIst).ok).toBe(false);
    expect(validateAndResolveReattemptDate(4, tuesdayIst).ok).toBe(false);
    const tooFar = validateAndResolveReattemptDate('2026-12-29', tuesdayIst);
    expect(tooFar.ok).toBe(false);
    if (!tooFar.ok) expect(tooFar.code).toBe('DATE_OUT_OF_RANGE');
  });

  it('rejects Sunday dates', () => {
    // 2026-12-25 is Friday in IST; +2 days is Sunday 2026-12-27.
    const fridayIst = new Date('2026-12-25T10:00:00+05:30');
    const res = validateAndResolveReattemptDate(2, fridayIst);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('SUNDAY_NOT_ALLOWED');
  });

  it('validates slots', () => {
    expect(validateSlot('morning')).toEqual({ ok: true, value: 'morning' });
    expect(validateSlot('EVENING')).toEqual({ ok: true, value: 'evening' });
    expect(validateSlot('midnight').ok).toBe(false);
  });

  it('validates pincode format and address fields', () => {
    expect(validatePincodeFormat('560038')).toEqual({ ok: true, value: '560038' });
    expect(validatePincodeFormat('41102').ok).toBe(false);
    expect(validatePincodeFormat('012345').ok).toBe(false);

    expect(
      validateAddressFields({
        line1: 'Flat 302, Shanti Apartments',
        landmark: 'SBI ATM',
        city: 'Bengaluru',
        pincode: '560038',
      }).ok,
    ).toBe(true);

    expect(
      validateAddressFields({
        line1: 'Shanti Apartments',
        landmark: 'SBI ATM',
        city: 'Bengaluru',
        pincode: '560038',
      }).ok,
    ).toBe(false);
  });

  it('computes deterministic tenant-scoped idempotency keys independent of key order', () => {
    const k1 = computeIdempotencyKey('t_a', 'NDR1', 'reattempt', {
      date: '2026-12-24',
      slot: 'morning',
    });
    const k2 = computeIdempotencyKey('t_a', 'NDR1', 'reattempt', {
      slot: 'morning',
      date: '2026-12-24',
    });
    const kOtherTenant = computeIdempotencyKey('t_b', 'NDR1', 'reattempt', {
      date: '2026-12-24',
      slot: 'morning',
    });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(kOtherTenant);
  });

  it('encrypts, decrypts, and redacts tenant API keys', () => {
    const secret = 'test-secret-key-at-least-16-chars';
    const rawKey = 'dlv_sandbox_super_secret_123';
    const enc = encryptApiKey(rawKey, secret);
    expect(enc).not.toContain(rawKey);
    expect(decryptApiKey(enc, secret)).toBe(rawKey);
    expect(redactApiKey(rawKey)).not.toContain(rawKey);
  });
});
