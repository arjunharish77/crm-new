// Languages of a portal. Every wording in a portal's document is written once, in the portal's main language, where
// it is used. Translations sit apart in `document.translations[language][key]`, so the builder, a translation list
// and an AI app all work on the same flat table, and a missing one simply shows the main language.
//
// Keys: "<nodeId>.<prop>", "<nodeId>.items.<itemId>.<prop>", "page:<pageId>.title", "menu:<itemId>.label",
// "form:<formId>.title", "step:<stepId>.title", "field:<fieldId>.label", "option:<fieldId>.<value>", "site.title".

export const LANGUAGE_CODE = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;

export const LANGUAGE_NAMES: Record<string, string> = {
  en: "English", hi: "हिन्दी", bn: "বাংলা", te: "తెలుగు", mr: "मराठी", ta: "தமிழ்", ur: "اردو", gu: "ગુજરાતી", kn: "ಕನ್ನಡ",
  ml: "മലയാളം", or: "ଓଡ଼ିଆ", pa: "ਪੰਜਾਬੀ", as: "অসমীয়া", ne: "नेपाली", ar: "العربية", fr: "Français", es: "Español", de: "Deutsch",
  pt: "Português", id: "Bahasa Indonesia", ms: "Bahasa Melayu", si: "සිංහල", ru: "Русский", zh: "中文",
};
const RIGHT_TO_LEFT = new Set(["ar", "ur", "fa", "he"]);

export const languageName = (code: string) => LANGUAGE_NAMES[code] ?? code;
/** For staff, who may not read the language's own script: "Hindi (हिन्दी)". */
export function languageLabel(code: string): string {
  const own = languageName(code), english = new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  return own === english || own === code ? english : `${english} (${own})`;
}
export const isRightToLeft = (code: string) => RIGHT_TO_LEFT.has(code.slice(0, 2));

export type Translations = Record<string, Record<string, string>>;

/** The wording for one key in the asked language, or the main wording. */
export function translated(translations: Translations | undefined, language: string, key: string, original: string): string {
  const words = translations?.[language]?.[key];
  return words && words.trim() ? words : original;
}

export type Translate = (key: string, original: string | null | undefined) => string;
export const translator = (translations: Translations | undefined, language: string): Translate =>
  (key, original) => translated(translations, language, key, original ?? "");
