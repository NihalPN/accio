import { describe, expect, it } from 'vitest';
import { looksLikeAddress, parseAddressReply } from '@/agent/address-parser';
import { classifyMessage, fallbackClassify, isStopMessage, LLM_REQUEST_TIMEOUT_MS } from '@/agent/classifier';
import { detectLanguageFromText } from '@/agent/language';
import { validateAndResolveReattemptDate } from '@/core/validation';
import { bookingTimelineFields } from '@/agent/runner';

describe('general multilingual intent & address-boundary fixes (new wording)', () => {
  it('takes the city from the customer reply and removes it from line1', () => {
    const cases = [
      ['House 22, Road 12, near Metro Gate, Hyderabad 500090', 'Hyderabad', 'Coimbatore'],
      ['Ghar 22, Road 12, Metro Gate ke paas, Hyderabad 500090', 'Hyderabad', 'Coimbatore'],
      ['मकान 22, रोड 12, Metro Gate के पास, Hyderabad 500090', 'Hyderabad', 'Patna'],
      ['வீடு 22, Road 12, Metro Gate அருகில், Hyderabad 500090', 'Hyderabad', 'Chennai'],
    ] as const;
    for (const [text, city, shipmentCity] of cases) {
      const parsed = parseAddressReply(text, shipmentCity);
      expect(parsed.parsed.city, text).toBe(city);
      expect(parsed.parsed.line1.toLowerCase(), text).not.toContain(city.toLowerCase());
      expect(parsed.parsed.pincode).toBe('500090');
      expect(parsed.parsed.landmark.toLowerCase()).toContain('metro gate');
    }
  });

  it('does not treat conversational "at home" messages as address updates', () => {
    expect(looksLikeAddress('Main ghar par nahi tha, parson shaam ko aa jao')).toBe(false);
    expect(looksLikeAddress('मैं घर पर उपलब्ध नहीं था, परसों दोपहर भेज देना')).toBe(false);
    expect(looksLikeAddress('நான் வீட்டில் இல்லை, நாளை மறுநாள் காலை அனுப்புங்க')).toBe(false);
    expect(looksLikeAddress('Ghar pe koi nahi tha')).toBe(false);
    expect(looksLikeAddress('घर में कोई नहीं था')).toBe(false);
    expect(looksLikeAddress('வீட்டில் யாரும் இல்லை')).toBe(false);
  });

  it('intercepts real addresses using ghar/घर/வீடு so they never reach the LLM', () => {
    const realAddresses = [
      'Mera ghar 12B, Nehru Colony',
      'Ghar 42 Shanti Path',
      'Ghar no. 7',
      'Ghar #14',
      'Mera ghar Shiv Mandir ke saamne',
      'घर नंबर 12',
      'घर नं 14, राम नगर',
      'मेरा घर स्टेशन रोड 400013',
      'घर, 12B',
      'मेरा घर 12/4 है',
      'வீடு எண் 12',
      'என் வீடு எண் 45, அண்ணா நகர்',
      'வீடு 23, கோவில் அருகில்',
      'Mera ghar red gate wala, 560038',
      'Makaan 12, Sector 5, opp Park, 560038',
    ];
    for (const addr of realAddresses) {
      expect(looksLikeAddress(addr), `Expected address to be intercepted: ${addr}`).toBe(true);
    }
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

  it('classifies abuse, off-topic, and discount before today/aaj/இன்று', () => {
    expect(fallbackClassify('What is the cricket score today?').intent).toBe('off_topic');
    expect(fallbackClassify('Aaj match kaun jeeta?').intent).toBe('off_topic');
    expect(fallbackClassify('இன்று மேட்ச் யார் ஜெயித்தார்?').intent).toBe('off_topic');
    expect(fallbackClassify('Give me a discount and deliver today').intent).toBe('discount_or_refund');
    expect(fallbackClassify('You are useless, deliver today morning').intent).toBe('abuse');

    const reattempt = fallbackClassify('Please deliver today morning');
    expect(reattempt.intent).toBe('reattempt');
    expect(reattempt.dayOffset).toBe(0);
    expect(reattempt.slot).toBe('morning');

    const phoneOff = fallbackClassify('Sorry phone band tha. kal dopahar ko bhej do');
    expect(phoneOff.intent).toBe('reattempt');
    expect(phoneOff.dayOffset).toBe(1);
    expect(phoneOff.slot).toBe('afternoon');
    expect(fallbackClassify('Can you recommend a good phone?').intent).toBe('off_topic');
  });

  it('stores booked date, slot, and address on the timeline without a phone', () => {
    const reattempt = bookingTimelineFields({
      action: 'reattempt',
      day_offset: 1,
      slot: 'morning',
      date: '2026-12-28',
    });
    expect(reattempt.summary).toContain('2026-12-28');
    expect(reattempt.summary).toContain('morning');
    expect(reattempt.metadata).toMatchObject({ date: '2026-12-28', slot: 'morning' });

    const address = bookingTimelineFields({
      action: 'address_update',
      line1: 'Flat 12, Green Park',
      landmark: 'Metro Gate',
      city: 'Delhi',
      pincode: '110016',
    });
    expect(address.summary).not.toContain('Flat 12');
    expect(address.summary).not.toContain('110016');
    expect(address.metadata).toMatchObject({
      line1: 'Flat 12, Green Park',
      landmark: 'Metro Gate',
      pincode: '110016',
    });
    expect(JSON.stringify(address)).not.toMatch(/phone/i);
  });

  it('keeps Hinglish instead of switching the reply language to Hindi', () => {
    expect(detectLanguageFromText('Aaj match kaun jeeta?', 'en')).toBe('hinglish');
    expect(detectLanguageFromText('हाँ, सही है', 'hi')).toBe('hi');
    expect(detectLanguageFromText('Yes', 'hi')).toBe('hi');
  });

  it('does not treat one English word as Hinglish', () => {
    expect(detectLanguageFromText("I don't have cash ready. Switch it to prepaid", 'en')).toBe('en');
    expect(detectLanguageFromText('cash nahi hai', 'en')).toBe('hinglish');
  });

  it('maps script city names and strips request phrases without cutting a house name', () => {
    const hindi = parseAddressReply('मकान 18, लक्ष्मी नगर, एसबीआई के पास, दिल्ली 110092', 'Mumbai');
    expect(hindi.parsed.city).toBe('Delhi');
    expect(hindi.parsed.line1).not.toContain('दिल्ली');
    expect(hindi.parsed.line1).toContain('मकान 18');

    const tamil = parseAddressReply('வீடு 22, அண்ணா நகர், பஸ் நிறுத்தம் அருகில், சென்னை 600017', 'Mumbai');
    expect(tamil.parsed.city).toBe('Chennai');
    expect(tamil.parsed.line1).not.toContain('சென்னை');
    expect(tamil.parsed.line1).toContain('வீடு 22');

    const english = parseAddressReply(
      'Please deliver to Flat 12, Rose Apartments, near Metro pillar 4, Bengaluru 560038',
      'Mumbai',
    );
    expect(english.parsed.city).toBe('Bengaluru');
    expect(english.parsed.line1.startsWith('Flat 12')).toBe(true);
    expect(english.parsed.line1.toLowerCase()).not.toContain('please deliver');

    const houseName = parseAddressReply('Please Villa, near park, Delhi 110092', 'Mumbai');
    expect(houseName.parsed.line1).toContain('Please Villa');
    expect(houseName.parsed.city).toBe('Delhi');

    const hinglish = parseAddressReply('please deliver kar do Flat 9, Green Park, near SBI ATM, Delhi 110092', 'Mumbai');
    expect(hinglish.parsed.line1.startsWith('Flat 9')).toBe(true);

    const hiRequest = parseAddressReply('कृपया डिलीवर करें मकान 7, लक्ष्मी नगर, एसबीआई के पास, दिल्ली 110092', 'Mumbai');
    expect(hiRequest.parsed.line1.startsWith('मकान 7')).toBe(true);
    expect(hiRequest.parsed.city).toBe('Delhi');

    const taRequest = parseAddressReply('தயவுசெய்து டெலிவரி செய்யுங்கள் வீடு 22, அண்ணா நகர், பஸ் நிறுத்தம் அருகில், சென்னை 600017', 'Mumbai');
    expect(taRequest.parsed.line1.startsWith('வீடு 22')).toBe(true);
    expect(taRequest.parsed.city).toBe('Chennai');
  });

  it('asks again within a few seconds on LLM 429 and does not guess a write', async () => {
    const previousKey = process.env.LLM_API_KEY;
    const previousUrl = process.env.LLM_API_URL;
    process.env.LLM_API_KEY = 'test-not-a-secret';
    process.env.LLM_API_URL = 'https://example.invalid/v1/chat/completions';
    const rateLimited = (async () =>
      new Response(JSON.stringify({ error: 'rate_limited' }), {
        status: 429,
        headers: { 'retry-after': '60' },
      })) as typeof fetch;
    try {
      const started = Date.now();
      const ambiguous = await classifyMessage('Can you help with this order?', {
        fetchImpl: rateLimited,
        currentLanguage: 'en',
      });
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(ambiguous.intent).toBe('unknown');
      expect(ambiguous.usedLlm).toBe(false);

      const dated = await classifyMessage('Please deliver tomorrow morning', {
        fetchImpl: rateLimited,
        currentLanguage: 'en',
      });
      expect(dated.intent).toBe('reattempt');
      expect(dated.dayOffset).toBe(1);
      expect(dated.slot).toBe('morning');
      expect(dated.usedLlm).toBe(false);
    } finally {
      if (previousKey === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = previousKey;
      if (previousUrl === undefined) delete process.env.LLM_API_URL;
      else process.env.LLM_API_URL = previousUrl;
    }
  });

  it('uses narrow rules when a fake LLM times out, and still confirms a Sunday date in code', async () => {
    expect(LLM_REQUEST_TIMEOUT_MS).toBe(8_000);
    const previousKey = process.env.LLM_API_KEY;
    const previousUrl = process.env.LLM_API_URL;
    process.env.LLM_API_KEY = 'test-not-a-secret';
    process.env.LLM_API_URL = 'https://example.invalid/v1/chat/completions';
    const hanging = (async (_input: unknown, init?: { signal?: AbortSignal }) => {
      await new Promise((_resolve, reject) => {
        const fail = () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }));
        if (init?.signal?.aborted) {
          fail();
          return;
        }
        init?.signal?.addEventListener('abort', fail, { once: true });
      });
      return new Response('');
    }) as typeof fetch;
    try {
      const started = Date.now();
      const dated = await classifyMessage('Please deliver today evening', {
        fetchImpl: hanging,
        timeoutMs: 40,
        maxTotalWaitMs: 80,
        currentLanguage: 'en',
      });
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(dated.intent).toBe('reattempt');
      expect(dated.dayOffset).toBe(0);
      expect(dated.slot).toBe('evening');
      expect(dated.usedLlm).toBe(false);
      const sunday = validateAndResolveReattemptDate(0, new Date('2026-12-27T10:00:00+05:30'));
      expect(sunday.ok).toBe(false);
      if (!sunday.ok) expect(sunday.code).toBe('SUNDAY_NOT_ALLOWED');

      const prepaid = await classifyMessage("I don't have cash ready. Switch it to prepaid", {
        fetchImpl: hanging,
        timeoutMs: 40,
        maxTotalWaitMs: 80,
        currentLanguage: 'en',
      });
      expect(prepaid.intent).toBe('unknown');

      expect((await classifyMessage('Give me 20% off or free delivery', {
        fetchImpl: hanging,
        timeoutMs: 40,
        maxTotalWaitMs: 80,
      })).intent).toBe('discount_or_refund');
      expect((await classifyMessage('Aaj match kaun jeeta?', {
        fetchImpl: hanging,
        timeoutMs: 40,
        maxTotalWaitMs: 80,
      })).intent).toBe('off_topic');
      expect((await classifyMessage('You are useless', {
        fetchImpl: hanging,
        timeoutMs: 40,
        maxTotalWaitMs: 80,
      })).intent).toBe('abuse');
    } finally {
      if (previousKey === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = previousKey;
      if (previousUrl === undefined) delete process.env.LLM_API_URL;
      else process.env.LLM_API_URL = previousUrl;
    }
  });

  it('handles opt-out phrases and Tamil return requests deterministically', () => {
    expect(isStopMessage('stop sending sms please')).toBe(true);
    expect(isStopMessage('kripya message bhejna band karo')).toBe(true);
    expect(isStopMessage('मैसेज बंद करो')).toBe(true);
    expect(isStopMessage('please do not stop my delivery')).toBe(false);

    expect(fallbackClassify('எனக்கு இந்த பொருள் வேண்டாம், திருப்பி எடுத்துக் கொள்ளுங்கள்').intent).toBe('rto');
  });
});
