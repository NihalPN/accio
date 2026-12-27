export interface ParsedAddressFields {
  line1: string;
  landmark: string;
  pincode: string;
  city: string;
}

export type AddressMissingField = 'house_number' | 'landmark' | 'pincode' | 'city';

export interface ParsedAddressResult {
  parsed: ParsedAddressFields;
  rejectedPincode: string | null;
  missing: AddressMissingField[];
}

const PINCODE_LABELED_RE =
  /(?:pin\s*code|pincode|pin|पिन\s*कोड|பின்கோடு)\s*[:\-]?\s*(\d{4,7})/i;
const PINCODE_EXACT_6_RE = /(?<!\d)([1-9]\d{5})(?!\d)/;
const PINCODE_ANY_DIGITS_RE = /(?<!\d)(\d{5,7})(?!\d)/;

// Conservative marker list: if ANY of these appear in a customer message,
// we treat it as potentially containing an address and NEVER send it to the LLM.
const ADDRESS_MARKER_RE =
  /\b(flat|house|h\.?\s*no|plot|bldg|building|apt|apartment|floor|flr|door|street|road|rd|lane|cross|main\s+(?:road|rd|street|st|lane|cross|marg|bazaar|market|gate|chowk|colony|nagar)|sector|sec|nagar|colony|extension|extn|layout|vihar|enclave|residency|tower|block|ward|gali|mohalla|marg|chowk|address|addr|pata|makaan|near|opp|opposite|behind|beside|landmark|ke\s+pa?as|ke\s+sa?amne|ke\s+pi?che|ke\s+ba?azu|pin\s*code|pincode|pin)\b/i;

const INDIC_ADDRESS_MARKER_RE =
  /(पता|मकान|गली|सेक्टर|नगर|कॉलोनी|के\s*पास|के\s*सामने|के\s*पीछे|पिन\s*कोड|பின்கோடு|முகவரி|தெரு|நகர்|அருகில்)/;

// Matches ghar/घर/வீடு ONLY when accompanied by address structure (number, #, no., comma, or nearby indicator),
// so conversational "Main ghar pe nahi tha" / "मैं घर पर नहीं था" / "நான் வீட்டில் இல்லை" stay out of address mode.
const HOME_ADDRESS_STRUCT_RE =
  /(?:\bghar\b\s*(?:no\.?|num(?:ber)?|#|,|\d)|\bghar\b[^.!?\n]{0,16}\d|(?:घर|வீடு)\s*(?:नंबर|नं\.?|संख्या|எண்|#|,|\d)|(?:घर|வீடு)[^।.!?\n]{0,14}\d)/i;

const HOUSE_NO_COMMA_RE = /(?:^|[\s:])([A-Za-z]-?\d{1,4}[A-Za-z]?|\d{1,4}\/\d{1,4}[A-Za-z]?)\s*,/;

const PURE_CONFIRM_OR_STOP_RE =
  /^\s*(stop|unsubscribe|opt\s*out|cancel|yes|no|haan|nahi|ok|okay|sahi|yes,?\s*correct|haan\s*sahi\s*hai|हाँ|नहीं|सही|ஆம்|இல்லை|சரி)[.!\s]*$/i;

/**
 * Conservative check run BEFORE any LLM call.
 * Returns true if the message contains or might contain address information.
 * When unsure, returns true so raw address text is never sent to the LLM.
 */
export function looksLikeAddress(
  text: string,
  opts?: { expectingAddress?: boolean },
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (PURE_CONFIRM_OR_STOP_RE.test(trimmed)) return false;

  if (opts?.expectingAddress) {
    // While collecting an address, treat replies as address input unless clearly short control text.
    return true;
  }

  if (ADDRESS_MARKER_RE.test(trimmed)) return true;
  if (INDIC_ADDRESS_MARKER_RE.test(trimmed)) return true;
  if (HOME_ADDRESS_STRUCT_RE.test(trimmed)) return true;
  if (PINCODE_LABELED_RE.test(trimmed)) return true;
  if (PINCODE_EXACT_6_RE.test(trimmed)) return true;
  if (HOUSE_NO_COMMA_RE.test(trimmed)) return true;

  // Conservative guard: if message has >= 2 commas and contains digits, could be an address.
  const commaCount = (trimmed.match(/,/g) ?? []).length;
  if (commaCount >= 2 && /\d/.test(trimmed)) return true;

  return false;
}

const PREAMBLE_RE =
  /^(?:.*?\b(?:full\s+address|new\s+address|address\s+(?:is|galat\s+hai|wrong)|missing\.?)\s*[:.\-]?\s*|(?:.*?(?:पता\s+गलत\s+है|नया\s+पता|முகவரி\s+தவறு)[।.\s]*))/i;

const TRAILING_PIN_PART_RE =
  /(?:,?\s*(?:(?:pin\s*code|pincode|pin|पिन\s*कोड|பின்கோடு)\s*[:\-]?\s*)?\d{4,7}(?:\s*(?:hai|है))?\s*[।.]?\s*)$/i;

const LANDMARK_PATTERNS: RegExp[] = [
  // English / Hinglish prefix: "landmark SBI ATM" / "near SBI ATM" / "opposite ..."
  /(?:,?\s*(?:landmark|near|opp\.?|opposite|behind|beside)\s+([^,।]+))/i,
  // Hinglish suffix: ", SBI ATM ke paas"
  /,\s*([^,]+?)\s+ke\s+(?:paas|samne|piche|baazu)\b/i,
  // Hindi suffix: ", Reliance Fresh के पास"
  /,\s*([^,]+?)\s+के\s+(?:पास|सामने|पीछे)/,
  // Tamil suffix: ", SBI ATM அருகில்"
  /,\s*([^,]+?)\s+அருகில்/,
];

function stripPreamble(text: string): string {
  const trimmed = text.trim();
  // Remove leading short sentences describing the issue (e.g., "Address is wrong. ...").
  const match = PREAMBLE_RE.exec(trimmed);
  if (match && match[0].length < trimmed.length) {
    return trimmed.slice(match[0].length).trim();
  }
  return trimmed;
}

/**
 * Pure deterministic address parser (never calls the LLM).
 * Extracts house/street line1, landmark, pincode, and city.
 */
export function parseAddressReply(
  text: string,
  defaultCity?: string | null,
  previous?: Partial<ParsedAddressFields> | null,
): ParsedAddressResult {
  let working = text.trim();
  let pincode = previous?.pincode ?? '';
  let rejectedPincode: string | null = null;

  // 1. Extract pincode (labeled first, then standalone 6-digit, then 5-7 digit fallback).
  const labeled = PINCODE_LABELED_RE.exec(working);
  if (labeled) {
    const candidate = labeled[1];
    if (/^[1-9]\d{5}$/.test(candidate)) {
      pincode = candidate;
    } else {
      rejectedPincode = candidate;
      pincode = '';
    }
    working = working.replace(labeled[0], ' ');
  } else {
    const exact = PINCODE_EXACT_6_RE.exec(working);
    if (exact) {
      pincode = exact[1];
      working = working.replace(exact[0], ' ');
    } else {
      const anyDigits = PINCODE_ANY_DIGITS_RE.exec(working);
      if (anyDigits) {
        rejectedPincode = anyDigits[1];
        pincode = '';
        working = working.replace(anyDigits[0], ' ');
      }
    }
  }

  // If the entire message was essentially just a corrected pincode and we have previous address fields.
  const onlyPinCorrection = previous?.line1 && previous?.landmark && working.replace(/[,.\s।a-zA-Z\u0900-\u097F\u0B80-\u0BFF]+/g, '').length === 0;
  if (onlyPinCorrection && (pincode || rejectedPincode)) {
    const parsed: ParsedAddressFields = {
      line1: previous.line1 ?? '',
      landmark: previous.landmark ?? '',
      pincode,
      city: (previous.city ?? defaultCity ?? '').trim(),
    };
    return {
      parsed,
      rejectedPincode,
      missing: computeMissing(parsed),
    };
  }

  // 2. Remove trailing "pincode ... hai" residue and leading preamble.
  working = working.replace(TRAILING_PIN_PART_RE, '').trim();
  working = stripPreamble(working);

  // Also strip leading connector words after preamble removal ("It is ...").
  working = working.replace(/^(?:it\s+is|yeh\s+hai|is)\s+/i, '').trim();

  // 3. Extract landmark.
  let landmark = previous?.landmark ?? '';
  for (const re of LANDMARK_PATTERNS) {
    const m = re.exec(working);
    if (m && m[1]) {
      const candidate = m[1].trim().replace(/^[,\s.\-]+|[,\s.\-।]+$/g, '');
      if (candidate.length > 0) {
        landmark = candidate;
        working = working.replace(m[0], ' ');
        break;
      }
    }
  }

  // 4. Remaining text becomes line1 (if it contains useful content).
  const cleanedLine1 = working
    .replace(/\s+,/g, ',')
    .replace(/,{2,}/g, ',')
    .replace(/^[,.\s\-:।]+|[,.\s\-:।]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const line1 = cleanedLine1.length >= 4 ? cleanedLine1 : (previous?.line1 ?? cleanedLine1);
  const city = (previous?.city ?? defaultCity ?? '').trim();

  const parsed: ParsedAddressFields = { line1, landmark, pincode, city };
  return {
    parsed,
    rejectedPincode,
    missing: computeMissing(parsed),
  };
}

function computeMissing(parsed: ParsedAddressFields): AddressMissingField[] {
  const missing: AddressMissingField[] = [];
  if (!parsed.line1 || !/\d/.test(parsed.line1)) missing.push('house_number');
  if (!parsed.landmark) missing.push('landmark');
  if (!/^[1-9]\d{5}$/.test(parsed.pincode)) missing.push('pincode');
  if (!parsed.city) missing.push('city');
  return missing;
}
