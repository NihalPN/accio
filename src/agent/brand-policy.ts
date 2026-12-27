import type { SupportedLanguage } from '@/core/types';

export type BrandTone = 'friendly' | 'formal' | 'brief';

export type BrandWriteAction = 'reattempt' | 'address_update' | 'prepaid' | 'rto';

export interface BrandPolicy {
  tone: BrandTone;
  allowedActions: readonly BrandWriteAction[];
  languages: readonly SupportedLanguage[];
}

const ALL_ACTIONS: readonly BrandWriteAction[] = ['reattempt', 'address_update', 'prepaid', 'rto'];
const ALL_LANGUAGES: readonly SupportedLanguage[] = ['en', 'hinglish', 'hi', 'ta'];

export const DEFAULT_BRAND_POLICY: BrandPolicy = {
  tone: 'friendly',
  allowedActions: ALL_ACTIONS,
  languages: ALL_LANGUAGES,
};

/**
 * Known brands differ by tone only. Unknown brands use the safe default:
 * every repair action and every supported language.
 * Acme Restricted exists so tests can prove a disallowed action is not written.
 */
const BRAND_POLICIES: Record<string, BrandPolicy> = {
  boat: { tone: 'brief', allowedActions: ALL_ACTIONS, languages: ALL_LANGUAGES },
  wakefit: { tone: 'formal', allowedActions: ALL_ACTIONS, languages: ALL_LANGUAGES },
  'acme restricted': {
    tone: 'formal',
    allowedActions: ['reattempt', 'address_update', 'rto'],
    languages: ['en', 'hinglish'],
  },
};

export function resolveBrandPolicy(brand: string | null | undefined): BrandPolicy {
  if (!brand) return DEFAULT_BRAND_POLICY;
  return BRAND_POLICIES[brand.trim().toLowerCase()] ?? DEFAULT_BRAND_POLICY;
}

export function isActionAllowed(policy: BrandPolicy, action: BrandWriteAction): boolean {
  return policy.allowedActions.includes(action);
}

export function clampLanguage(policy: BrandPolicy, language: SupportedLanguage): SupportedLanguage {
  if (policy.languages.includes(language)) return language;
  return policy.languages[0] ?? 'en';
}

const LEADING_GREETING_RE = /^(?:hi!|hello[!,.]?|namaste!|नमस्ते!|வணக்கம்!)\s*/i;

export function applyBrandTone(text: string, tone: BrandTone): string {
  if (tone === 'brief') {
    return text.replace(/\s*Reply STOP to opt out\.\s*$/i, ' Reply STOP to opt out.');
  }
  if (tone === 'formal' && !LEADING_GREETING_RE.test(text)) {
    return `Dear customer, ${text}`;
  }
  return text;
}

export function actionBlockedReply(language: SupportedLanguage, action: BrandWriteAction): string {
  switch (language) {
    case 'hi':
      return `इस ब्रांड के लिए ${action} उपलब्ध नहीं है। मैं री-अटेम्प्ट, पता अपडेट, प्रीपेड या रद्द में से जो अनुमति है, वही कर सकता हूँ।`;
    case 'ta':
      return `இந்த பிராண்டிற்கு ${action} அனுமதி இல்லை. அனுமதிக்கப்பட்ட டெலிவரி நடவடிக்கையை மட்டும் செய்ய முடியும்.`;
    case 'hinglish':
      return `Is brand ke liye ${action} allowed nahi hai. Main sirf allowed delivery action kar sakta hoon.`;
    default:
      return `That action (${action}) is not allowed for this brand. I can only help with the actions this brand permits.`;
  }
}
