import { describe, expect, it } from 'vitest';
import { looksLikeAddress } from '@/agent/address-parser';
import { fallbackClassify } from '@/agent/classifier';

describe('general multilingual intent & address-boundary fixes (new wording)', () => {
  it('does not treat conversational "at home" messages as address updates', () => {
    expect(looksLikeAddress('Main ghar par nahi tha, parson shaam ko aa jao')).toBe(false);
    expect(looksLikeAddress('मैं घर पर उपलब्ध नहीं था, परसों दोपहर भेज देना')).toBe(false);
    expect(looksLikeAddress('நான் வீட்டில் இல்லை, நாளை மறுநாள் காலை அனுப்புங்க')).toBe(false);

    // Real addresses with "ghar" still get intercepted before the LLM.
    expect(looksLikeAddress('Ghar no 45, Shivaji Nagar, near Metro Gate, 411021')).toBe(true);
    expect(looksLikeAddress('Makaan 12, Sector 5, opp Park, 560038')).toBe(true);
  });

  it('recognizes day-after-tomorrow phrases in Hinglish, Hindi, and Tamil', () => {
    const h = fallbackClassify('Office se parson shaam ko le lunga');
    expect(h.intent).toBe('reattempt');
    expect(h.dayOffset).toBe(2);
    expect(h.slot).toBe('evening');

    const hi = fallbackClassify('कृपया परसो सुबह डिलीवर करवा दीजिए');
    expect(hi.intent).toBe('reattempt');
    expect(hi.dayOffset).toBe(2);
    expect(hi.slot).toBe('morning');

    const ta = fallbackClassify('நாளை மறுநாள் மதியம் கொண்டு வாருங்கள்');
    expect(ta.intent).toBe('reattempt');
    expect(ta.dayOffset).toBe(2);
    expect(ta.slot).toBe('afternoon');
  });

  it('recognizes Hindi online/prepaid payment intent with new wording', () => {
    const r1 = fallbackClassify('मेरे पास कैश नहीं है, यूपीआई से दे दूँगा');
    expect(r1.intent).toBe('prepaid');

    const r2 = fallbackClassify('क्या प्रीपेड लिंक मिल सकता है?');
    expect(r2.intent).toBe('prepaid');
  });
});
