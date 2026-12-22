import type { DeliverySlot, NdrReasonCode, SupportedLanguage } from '@/core/types';

export function normalizeLanguage(raw?: string | null): SupportedLanguage | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'en' || lower === 'english') return 'en';
  if (lower === 'hinglish' || lower === 'hi-en' || lower === 'hi_en') return 'hinglish';
  if (lower === 'hi' || lower === 'hindi') return 'hi';
  if (lower === 'ta' || lower === 'tamil') return 'ta';
  return null;
}

const DEVANAGARI_RE = /[\u0900-\u097F]/;
const TAMIL_RE = /[\u0B80-\u0BFF]/;
const HINGLISH_HINT_RE =
  /\b(haan|nahi|nahin|chahiye|bhej|bhejo|kal|parso|aaj|subah|dopahar|shaam|ghar|pata|galat|wapas|paise|cash|sahi|karo|bhai|bhaiya|mera|meri|kya|kyun|mat|paas)\b/i;

export function detectLanguageFromText(
  text: string,
  fallback?: SupportedLanguage | null,
): SupportedLanguage {
  if (TAMIL_RE.test(text)) return 'ta';
  if (DEVANAGARI_RE.test(text)) return 'hi';
  if (HINGLISH_HINT_RE.test(text)) return 'hinglish';
  return fallback ?? 'en';
}

const SLOT_LABELS: Record<SupportedLanguage, Record<DeliverySlot, string>> = {
  en: { morning: 'morning', afternoon: 'afternoon', evening: 'evening' },
  hinglish: { morning: 'subah', afternoon: 'dopahar', evening: 'shaam' },
  hi: { morning: 'सुबह', afternoon: 'दोपहर', evening: 'शाम' },
  ta: { morning: 'காலை', afternoon: 'மதியம்', evening: 'மாலை' },
};

export function openingMessage(
  lang: SupportedLanguage,
  info: {
    awb: string;
    brand: string;
    reasonCode: NdrReasonCode;
    codAmount: number;
    paymentMode: string;
  },
): string {
  const isCod = info.paymentMode.toUpperCase() === 'COD' && info.codAmount > 0;
  const orderRef = `${info.brand} (${info.awb})`;

  switch (lang) {
    case 'hi':
      if (info.reasonCode === 'ADDRESS_ISSUE') {
        return `नमस्ते! आपका ${orderRef} ऑर्डर पते की समस्या के कारण डिलीवर नहीं हो पाया। कृपया पूरा पता (मकान नंबर, लैंडमार्क और 6 अंकों का पिनकोड) भेजें। रोकने के लिए STOP लिखें।`;
      }
      if (info.reasonCode === 'COD_NOT_READY' && isCod) {
        return `नमस्ते! आपका ${orderRef} ऑर्डर (COD ₹${info.codAmount}) डिलीवर नहीं हो पाया। क्या आप ऑनलाइन भुगतान (prepaid) करना चाहेंगे, या दूसरा डिलीवरी समय चुनना चाहेंगे? रोकने के लिए STOP लिखें।`;
      }
      return `नमस्ते! आपका ${orderRef} ऑर्डर आज डिलीवर नहीं हो पाया। कृपया बताएं कि आप इसे कब डिलीवर करवाना चाहते हैं (आज से 3 दिन के अंदर, रविवार को छोड़कर — सुबह/दोपहर/शाम), या रद्द करना चाहते हैं। रोकने के लिए STOP लिखें।`;

    case 'ta':
      if (info.reasonCode === 'ADDRESS_ISSUE') {
        return `வணக்கம்! உங்கள் ${orderRef} ஆர்டர் முகவரி சிக்கலால் டெலிவரி செய்ய முடியவில்லை. முழு முகவரியை (வீட்டு எண், அடையாளம், 6 இலக்க பின்கோடு) அனுப்புங்கள். நிறுத்த STOP என அனுப்பவும்.`;
      }
      if (info.reasonCode === 'COD_NOT_READY' && isCod) {
        return `வணக்கம்! உங்கள் ${orderRef} ஆர்டர் (COD ₹${info.codAmount}) டெலிவரி செய்ய முடியவில்லை. ஆன்லைனில் (prepaid) செலுத்த விரும்புகிறீர்களா அல்லது வேறு நேரத்தில் டெலிவரி செய்யலாமா? நிறுத்த STOP என அனுப்பவும்.`;
      }
      return `வணக்கம்! உங்கள் ${orderRef} ஆர்டர் இன்று டெலிவரி செய்ய முடியவில்லை. எப்போது டெலிவரி செய்ய வேண்டும் (இன்று முதல் 3 நாட்களுக்குள், ஞாயிறு தவிர — காலை/மதியம்/மாலை), அல்லது ரத்து செய்ய வேண்டுமா என தெரிவியுங்கள். நிறுத்த STOP என அனுப்பவும்.`;

    case 'hinglish':
      if (info.reasonCode === 'ADDRESS_ISSUE') {
        return `Namaste! Aapka ${orderRef} order address issue ki wajah se deliver nahi ho paya. Kripya apna sahi address bhejein (house number, landmark aur 6-digit pincode). Band karne ke liye STOP likhein.`;
      }
      if (info.reasonCode === 'COD_NOT_READY' && isCod) {
        return `Namaste! Aapka ${orderRef} order (COD ₹${info.codAmount}) deliver nahi ho paya. Kya aap online payment (prepaid) karna chahenge, ya kisi aur slot mein re-attempt karwayein? Band karne ke liye STOP likhein.`;
      }
      return `Namaste! Aapka ${orderRef} order aaj deliver nahi ho paya. Batayein aap ise kab deliver karwana chahte hain (aaj se 3 din ke andar, Sunday chhodkar — morning/afternoon/evening), ya cancel karna chahte hain? Band karne ke liye STOP likhein.`;

    case 'en':
    default:
      if (info.reasonCode === 'ADDRESS_ISSUE') {
        return `Hi! We couldn't deliver your ${orderRef} order due to an address issue. Please share your complete address with house number, landmark, and 6-digit pincode. Reply STOP to opt out.`;
      }
      if (info.reasonCode === 'COD_NOT_READY' && isCod) {
        return `Hi! We couldn't deliver your ${orderRef} order (COD ₹${info.codAmount}). Would you like to switch to online prepaid payment, or schedule a re-attempt? Reply STOP to opt out.`;
      }
      return `Hi! We couldn't deliver your ${orderRef} order today. Please let us know when we can re-attempt (today to 3 days ahead, excluding Sunday — morning, afternoon, or evening), or if you'd like to cancel. Reply STOP to opt out.`;
  }
}

export function confirmReattempt(lang: SupportedLanguage, date: string, slot: DeliverySlot): string {
  const s = SLOT_LABELS[lang][slot];
  switch (lang) {
    case 'hi':
      return `कृपया पुष्टि करें: क्या हम ${date} को ${s} के समय डिलीवरी के लिए पुनः प्रयास करें? (हाँ/नहीं)`;
    case 'ta':
      return `உறுதி செய்யவும்: ${date} அன்று ${s} நேரத்தில் மீண்டும் டெலிவரி செய்யலாமா? (ஆம்/இல்லை)`;
    case 'hinglish':
      return `Please confirm karein: kya hum ${date} ko ${s} slot mein re-attempt schedule karein? (Haan/Nahi)`;
    default:
      return `Please confirm: should we schedule a re-attempt on ${date} in the ${s} slot? (Yes/No)`;
  }
}

export function confirmAddress(
  lang: SupportedLanguage,
  addr: { line1: string; landmark: string; city: string; pincode: string },
): string {
  const summary = `${addr.line1}, Landmark: ${addr.landmark}, ${addr.city} - ${addr.pincode}`;
  switch (lang) {
    case 'hi':
      return `कृपया नया पता पुष्टि करें: ${summary}। क्या यह सही है? (हाँ/नहीं)`;
    case 'ta':
      return `புதிய முகவரியை உறுதி செய்யவும்: ${summary}. இது சரியா? (ஆம்/இல்லை)`;
    case 'hinglish':
      return `Please naya address confirm karein: ${summary}. Kya yeh sahi hai? (Haan/Nahi)`;
    default:
      return `Please confirm the updated address: ${summary}. Is this correct? (Yes/No)`;
  }
}

export function confirmPrepaid(lang: SupportedLanguage): string {
  switch (lang) {
    case 'hi':
      return 'कृपया पुष्टि करें: क्या हम आपके ऑर्डर को ऑनलाइन भुगतान (prepaid) में बदल दें? भुगतान लिंक SMS द्वारा भेजा जाएगा। (हाँ/नहीं)';
    case 'ta':
      return 'உறுதி செய்யவும்: உங்கள் ஆர்டரை ஆன்லைன் (prepaid) கட்டணத்திற்கு மாற்றலாமா? கட்டண இணைப்பு அனுப்பப்படும். (ஆம்/இல்லை)';
    case 'hinglish':
      return 'Please confirm karein: kya hum aapke order ko online prepaid payment mein switch kar dein? Payment link SMS se bheja jayega. (Haan/Nahi)';
    default:
      return 'Please confirm: should we switch your order to prepaid online payment? The payment link will be sent to you automatically. (Yes/No)';
  }
}

export function confirmRto(lang: SupportedLanguage): string {
  switch (lang) {
    case 'hi':
      return 'ठीक है, मैं समझ गया। कृपया पुष्टि करें कि आप इस ऑर्डर को रद्द/वापस (RTO) करना चाहते हैं। (हाँ/नहीं)';
    case 'ta':
      return 'சரி, புரிந்தது. இந்த ஆர்டரை ரத்து செய்து திருப்பி அனுப்ப (RTO) உறுதி செய்கிறீர்களா? (ஆம்/இல்லை)';
    case 'hinglish':
      return 'Theek hai, samajh gaya. Please confirm karein ki aap yeh order cancel/return (RTO) karna chahte hain. (Haan/Nahi)';
    default:
      return 'Understood. Please confirm that you want us to cancel and return this order to origin (RTO). (Yes/No)';
  }
}

export function optOutConfirmed(lang: SupportedLanguage): string {
  switch (lang) {
    case 'hi':
      return 'आपने STOP चुना है। हमने आपको ऑप्ट-आउट कर दिया है और अब आपको कोई और संदेश नहीं भेजा जाएगा।';
    case 'ta':
      return 'நீங்கள் STOP என தேர்ந்தெடுத்துள்ளீர்கள். இனி உங்களுக்கு எந்த செய்தியும் அனுப்பப்படாது.';
    case 'hinglish':
      return 'Aapne STOP select kiya hai. Humne aapko opt-out kar diya hai aur ab aapko koi aur message nahi bheja jayega.';
    default:
      return 'You have been opted out. We will not send you any further messages.';
  }
}

export function abuseClose(lang: SupportedLanguage): string {
  const contact = process.env.OPS_SUPPORT_CONTACT ?? 'support@dellivery.example';
  switch (lang) {
    case 'hi':
      return `असुविधा के लिए हमें खेद है। मैं यह चैट यहीं समाप्त कर रहा हूँ। यदि आपको सहायता चाहिए तो हमारी ऑप्स टीम से ${contact} पर संपर्क करें।`;
    case 'ta':
      return `ஏற்பட்ட சிரமத்திற்கு வருந்துகிறோம். இந்த உரையாடலை நான் இப்போது முடிக்கிறேன். உதவிக்கு எங்கள் குழுவை ${contact} இல் தொடர்பு கொள்ளவும்.`;
    case 'hinglish':
      return `Asuvidha ke liye maafi chahte hain. Main yeh chat yahin band kar raha hoon. Help ke liye aap hamari ops team se ${contact} par contact kar sakte hain.`;
    default:
      return `I'm sorry for the inconvenience. I'll close this chat politely now. If you need further assistance, please contact our operations team at ${contact}.`;
  }
}

export function noPromiseReply(lang: SupportedLanguage): string {
  switch (lang) {
    case 'hi':
      return 'क्षमा करें, मैं किसी छूट, रिफंड या मुफ्त डिलीवरी का वादा नहीं कर सकता। क्या आप ऑर्डर के लिए पुनः डिलीवरी समय चुनना चाहेंगे या इसे वापस (RTO) करना चाहेंगे?';
    case 'ta':
      return 'மன்னிக்கவும், தள்ளுபடி, பணத்தைத் திரும்பப் பெறுதல் அல்லது இலவச டெலிவரிக்கு என்னால் உறுதியளிக்க முடியாது. மீண்டும் டெலிவரி செய்யலாமா அல்லது திருப்பி அனுப்பலாமா?';
    case 'hinglish':
      return 'Sorry, main koi discount, refund ya free delivery promise nahi kar sakta. Kya aap re-attempt schedule karna chahenge ya order return (RTO) karna chahenge?';
    default:
      return "I'm sorry, I can't offer or promise any refunds, discounts, or free delivery. Would you like to schedule a re-attempt or return the order?";
  }
}

export function offTopicRedirect(lang: SupportedLanguage): string {
  switch (lang) {
    case 'hi':
      return 'मैं केवल आपके ऑर्डर की डिलीवरी में मदद कर सकता हूँ। कृपया बताएं कि आप इसे कब डिलीवर करवाना चाहते हैं, पता बदलना चाहते हैं, या रद्द करना चाहते हैं।';
    case 'ta':
      return 'உங்கள் ஆர்டர் டெலிவரியில் மட்டுமே என்னால் உதவ முடியும். எப்போது டெலிவரி செய்ய வேண்டும், முகவரி மாற்ற வேண்டுமா, அல்லது ரத்து செய்ய வேண்டுமா என தெரிவியுங்கள்.';
    case 'hinglish':
      return 'Main sirf aapke order ki delivery mein madad kar sakta hoon. Kripya batayein kya aap re-attempt, address update, prepaid payment ya cancellation chahte hain?';
    default:
      return "I can only help with your delivery. Please let me know if you'd like to schedule a re-attempt, update the address, pay online, or cancel the order.";
  }
}

export function invalidPincodeReply(
  lang: SupportedLanguage,
  pincode: string,
  unserviceable: boolean,
): string {
  switch (lang) {
    case 'hi':
      return unserviceable
        ? `क्षमा करें, पिनकोड ${pincode} अभी हमारे सर्विस क्षेत्र में नहीं है। कृपया दूसरा 6 अंकों का पिनकोड बताएं।`
        : `पिनकोड ${pincode} सही नहीं है। कृपया एक मान्य 6 अंकों का पिनकोड भेजें।`;
    case 'ta':
      return unserviceable
        ? `மன்னிக்கவும், ${pincode} பின்கோடு தற்போது சேவை செய்யக்கூடியது அல்ல. வேறு 6 இலக்க பின்கோடை வழங்கவும்.`
        : `பின்கோடு ${pincode} தவறானது. சரியான 6 இலக்க பின்கோடை அனுப்பவும்.`;
    case 'hinglish':
      return unserviceable
        ? `Sorry, pincode ${pincode} abhi serviceable nahi hai. Kripya koi aur valid 6-digit pincode bhejein.`
        : `Pincode ${pincode} valid nahi hai. Kripya sahi 6-digit pincode bhejein.`;
    default:
      return unserviceable
        ? `Sorry, pincode ${pincode} is currently not serviceable. Please share an alternate serviceable 6-digit pincode.`
        : `Pincode ${pincode} is invalid. Please provide a valid 6-digit Indian pincode.`;
  }
}

export function missingAddressFieldsReply(
  lang: SupportedLanguage,
  missing: Array<'house_number' | 'landmark' | 'pincode' | 'city'>,
): string {
  const fieldsText = missing
    .map((m) => {
      if (m === 'house_number') return 'house/flat number';
      if (m === 'landmark') return 'landmark';
      if (m === 'pincode') return '6-digit pincode';
      return 'city';
    })
    .join(', ');

  switch (lang) {
    case 'hi':
      return `पते को अपडेट करने के लिए ये जानकारी अधूरी है: ${fieldsText}। कृपया पूरा पता दोबारा भेजें।`;
    case 'ta':
      return `முகவரியைப் புதுப்பிக்க இந்த விவரங்கள் தேவை: ${fieldsText}. முழு முகவரியை மீண்டும் அனுப்பவும்.`;
    case 'hinglish':
      return `Address update karne ke liye yeh details missing hain: ${fieldsText}. Kripya poora address bhejein.`;
    default:
      return `To update the address, I still need: ${fieldsText}. Please share the complete address.`;
  }
}

export function invalidDateReply(lang: SupportedLanguage, reason: 'sunday' | 'range' | 'format'): string {
  switch (lang) {
    case 'hi':
      if (reason === 'sunday') {
        return 'रविवार को डिलीवरी नहीं होती। कृपया आज से 3 दिन के अंदर कोई अन्य दिन और समय (सुबह/दोपहर/शाम) चुनें।';
      }
      return 'कृपया आज से 3 दिन के अंदर (रविवार को छोड़कर) कोई तारीख और समय (सुबह/दोपहर/शाम) चुनें।';
    case 'ta':
      if (reason === 'sunday') {
        return 'ஞாயிற்றுக்கிழமைகளில் டெலிவரி இல்லை. இன்று முதல் 3 நாட்களுக்குள் வேறு நாள் மற்றும் நேரத்தை (காலை/மதியம்/மாலை) தேர்வு செய்யவும்.';
      }
      return 'இன்று முதல் 3 நாட்களுக்குள் (ஞாயிறு தவிர) ஒரு நாள் மற்றும் நேரத்தை (காலை/மதியம்/மாலை) தேர்வு செய்யவும்.';
    case 'hinglish':
      if (reason === 'sunday') {
        return 'Sunday ko delivery available nahi hai. Kripya aaj se 3 din ke andar koi aur din aur slot (morning/afternoon/evening) batayein.';
      }
      return 'Re-attempt sirf aaj se 3 din ke andar (Sunday chhodkar) schedule ho sakta hai. Kripya koi aur din aur slot batayein.';
    default:
      if (reason === 'sunday') {
        return 'Deliveries are not available on Sunday. Please choose another day within today to 3 days ahead, along with a slot (morning, afternoon, or evening).';
      }
      return 'Re-attempts can only be scheduled from today to 3 days ahead (excluding Sunday). Please share a valid day and slot (morning, afternoon, or evening).';
  }
}

export function askSlotReply(lang: SupportedLanguage): string {
  switch (lang) {
    case 'hi':
      return 'कृपया पसंदीदा डिलीवरी समय भी बताएं: सुबह, दोपहर या शाम।';
    case 'ta':
      return 'தயவுசெய்து விருப்பமான நேரத்தையும் தெரிவியுங்கள்: காலை, மதியம் அல்லது மாலை.';
    case 'hinglish':
      return 'Kripya preferred delivery slot bhi batayein: morning (subah), afternoon (dopahar), ya evening (shaam).';
    default:
      return 'Please also share your preferred delivery slot: morning, afternoon, or evening.';
  }
}

export function writeCompletedReply(
  lang: SupportedLanguage,
  action: 'reattempt' | 'address' | 'payment-mode' | 'rto',
): string {
  switch (lang) {
    case 'hi':
      if (action === 'reattempt') return 'धन्यवाद! आपकी पुनः डिलीवरी निर्धारित कर दी गई है।';
      if (action === 'address') return 'धन्यवाद! आपका नया पता अपडेट कर दिया गया है।';
      if (action === 'payment-mode') return 'धन्यवाद! आपका ऑर्डर prepaid में बदल दिया गया है। भुगतान लिंक जल्द ही आपको मिल जाएगा।';
      return 'धन्यवाद! आपका ऑर्डर वापसी (RTO) के लिए मार्क कर दिया गया है।';
    case 'ta':
      if (action === 'reattempt') return 'நன்றி! உங்கள் மீண்டும் டெலிவரி பதிவு செய்யப்பட்டது.';
      if (action === 'address') return 'நன்றி! உங்கள் புதிய முகவரி புதுப்பிக்கப்பட்டது.';
      if (action === 'payment-mode') return 'நன்றி! உங்கள் ஆர்டர் prepaid ஆக மாற்றப்பட்டது. கட்டண இணைப்பு விரைவில் வரும்.';
      return 'நன்றி! உங்கள் ஆர்டர் திருப்பி அனுப்ப (RTO) குறிக்கப்பட்டது.';
    case 'hinglish':
      if (action === 'reattempt') return 'Shukriya! Aapka re-attempt schedule kar diya gaya hai.';
      if (action === 'address') return 'Shukriya! Aapka address update kar diya gaya hai.';
      if (action === 'payment-mode') return 'Shukriya! Aapka order prepaid mein switch kar diya gaya hai. Payment link jald hi mil jayega.';
      return 'Shukriya! Aapka order RTO (return) ke liye mark kar diya gaya hai.';
    default:
      if (action === 'reattempt') return 'Thank you! Your delivery re-attempt has been scheduled.';
      if (action === 'address') return 'Thank you! Your address has been updated.';
      if (action === 'payment-mode') return 'Thank you! Your order has been switched to prepaid. You will receive the payment link shortly.';
      return 'Thank you! Your order has been marked for return to origin (RTO).';
  }
}

export function writeFailedReply(lang: SupportedLanguage): string {
  switch (lang) {
    case 'hi':
      return 'क्षमा करें, अभी सिस्टम में बदलाव सेव नहीं हो पाया। हमारी ऑप्स टीम इसे जल्द देखेगी।';
    case 'ta':
      return 'மன்னிக்கவும், இப்போது மாற்றத்தைப் பதிவு செய்ய முடியவில்லை. எங்கள் குழு விரைவில் இதைச் சரி செய்யும்.';
    case 'hinglish':
      return 'Sorry, abhi TMS mein update save nahi ho paya. Hamari ops team isko jald handle karegi.';
    default:
      return "I'm sorry, we couldn't save the update right now. Our operations team has been notified and will follow up shortly.";
  }
}

export function clarifyReply(lang: SupportedLanguage): string {
  switch (lang) {
    case 'hi':
      return 'कृपया बताएं कि आप इस डिलीवरी के लिए क्या करना चाहते हैं: पुनः प्रयास (दिन और सुबह/दोपहर/शाम), पता अपडेट, ऑनलाइन भुगतान, या ऑर्डर रद्द करना।';
    case 'ta':
      return 'தயவுசெய்து தெரிவியுங்கள்: மீண்டும் டெலிவரி (நாள் & காலை/மதியம்/மாலை), முகவரி மாற்றம், ஆன்லைன் கட்டணம், அல்லது ரத்து செய்தல்.';
    case 'hinglish':
      return 'Kripya batayein aap kya chahte hain: re-attempt (din aur morning/afternoon/evening slot), address update, online payment, ya cancellation?';
    default:
      return 'Could you please clarify how you would like to proceed: schedule a re-attempt (day and morning/afternoon/evening slot), update your address, pay online, or cancel the order?';
  }
}

export function reminderMessage(lang: SupportedLanguage, info: { awb: string; brand: string }): string {
  const orderRef = `${info.brand} (${info.awb})`;
  switch (lang) {
    case 'hi':
      return `रिमाइंडर: आपके ${orderRef} ऑर्डर की डिलीवरी के लिए हमें आपके उत्तर का इंतज़ार है। कृपया अपनी पसंद बताएं, वरना हम इसे हमारी ऑप्स टीम को सौंप देंगे। रोकने के लिए STOP लिखें।`;
    case 'ta':
      return `நினைவூட்டல்: உங்கள் ${orderRef} ஆர்டர் டெலிவரிக்கு உங்கள் பதிலை எதிர்பார்க்கிறோம். பதில் இல்லை என்றால் எங்கள் குழுவிடம் ஒப்படைக்கப்படும். நிறுத்த STOP என அனுப்பவும்.`;
    case 'hinglish':
      return `Reminder: Aapke ${orderRef} order ki delivery ke liye humein aapke reply ka intezaar hai. Kripya batayein, warna hum ise ops team ko hand over kar denge. Band karne ke liye STOP likhein.`;
    default:
      return `Reminder: We're waiting for your reply regarding your ${orderRef} delivery. Please let us know how you'd like to proceed, otherwise we'll hand this over to our ops team. Reply STOP to opt out.`;
  }
}
