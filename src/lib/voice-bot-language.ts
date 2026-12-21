// Which language a line of a voice bot is written in: the CRM's copy of `detect()` in the voice
// bot service (voice-bot/app/language.py), kept identical (tests/voice-bot-language.test.ts and
// voice-bot/tests/test_units.py check the same examples).
//
// Devanagari means Hindi; otherwise romanised Hindi words (Hinglish) against English. Used to start
// a call in the language its opening line is written in, and to warn in the builder when the
// opening line and the start language disagree (the 28 Oct 2026 test call greeted in English with
// the Hindi voice).

const DEVANAGARI = /[ऀ-ॿ]/g;
const LATIN_LETTER = /[A-Za-z]/g;
const WORD = /[A-Za-z']+/g;

// Common romanised Hindi words that aren't also everyday English words ("main", "to", "do", "the"
// and "par" are left out on purpose).
const HINGLISH_WORDS = new Set(`
    hai hain haan haanji han nahi nahin nai kya kyun kyon kaise kaisa kaisi kitna kitne kitni kab kahan kaha
    mujhe mujhko mera meri mere aap aapka aapki aapke apna apni apne hum hamara hamari humara tum tumhara
    yeh ye woh wo voh vo accha acha achha achchha theek thik bilkul zaroor jaroor chahiye chahta chahti
    karna karni karke karenge karunga karungi kar raha rahi rahe tha thi sakta sakti sakte bataiye batao
    bata batana dijiye kijiye lijiye boliye suniye abhi kal parso aaj jaldi baad pehle phir fir lekin magar
    aur bhi sirf bas matlab samajh samjha samjhi paisa paise rupaye rupay lakh hazaar hazar ji shukriya
    dhanyavaad dhanyawad namaste namaskar kuch koi sab sabhi wala wali wale liye ke ki ka ko se mein mai
    hoon hu hun ho gaya gayi gaye hoga hogi kaun kaunsa konsa kidhar idhar udhar yahan wahan agar toh
`.split(/\s+/).filter(Boolean));

export type BotLanguage = "hi" | "en";

/** "hi" or "en" for one piece of text, the same way the voice bot service judges it. */
export function detectLanguage(text: string): BotLanguage {
    if (!text.trim()) return "en";
    const devanagari = (text.match(DEVANAGARI) ?? []).length;
    const latin = (text.match(LATIN_LETTER) ?? []).length;
    if (devanagari && devanagari >= latin * 0.3) return "hi";
    const words = (text.match(WORD) ?? []).map((word) => word.toLowerCase());
    if (!words.length) return devanagari ? "hi" : "en";
    const hits = words.filter((word) => HINGLISH_WORDS.has(word)).length;
    const share = hits / words.length;
    if (words.length <= 3) return hits && share >= 0.34 ? "hi" : "en";
    return share >= 0.2 ? "hi" : "en";
}

/**
 * The language a call starts in: the one its opening line is written in, when the bot speaks it;
 * otherwise the configured start language (or the bot's first language).
 */
export function callStartLanguage(openingLine: string, languages: readonly BotLanguage[], configured: BotLanguage): BotLanguage {
    const fallback = languages.includes(configured) ? configured : languages[0] ?? "hi";
    if (!openingLine.trim() || languages.length < 2) return fallback;
    const written = detectLanguage(openingLine);
    return languages.includes(written) ? written : fallback;
}
