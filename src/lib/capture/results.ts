import { z } from "zod";

// "Results" of a lead source: Meta and Google are told which leads did well (docs/crm/FIRST_CONTACT_PLAN.md). What a
// result is, how an email and a phone are written before they are scrambled, and what a refusal means in plain words.
// No server imports: the screen uses it too.

export const MAX_RESULTS = 10;
export type ResultScope = "SOURCE" | "OTHERS";

const id = z.string().trim().min(1).max(100);
const place = z.object({ id: z.string().trim().regex(/^\d{1,30}$/, "Choose where the results go."), name: z.string().trim().max(200).default("") });
const when = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("STATUS"), status: z.string().trim().min(1, "Choose a lead status.").max(60) }),
  z.object({ kind: z.literal("STAGE"), typeId: id, stageId: id }),
  z.object({ kind: z.literal("WON"), typeId: id.nullable() }),
]);
const worth = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("NONE") }),
  z.object({ kind: z.literal("FIXED"), amount: z.number("Enter the value.").positive("Enter a value above zero.").max(999_999_999) }),
  z.object({ kind: z.literal("AMOUNT") }),
]);
const result = z.object({
  when,
  /** What it is called at Meta. At Google the conversion action's name. */
  name: z.string().trim().min(1, "Say what the result is called there.").max(100, "The name can have at most 100 characters."),
  /** GOOGLE_ADS: the conversion action it counts as. */
  action: place.nullable().default(null),
  value: worth.default({ kind: "NONE" }),
  /** Set by the server: nothing that happened before is sent. */
  since: z.string().max(40).optional(),
});
export type ResultWhen = z.infer<typeof when>;
export type PlanResult = z.infer<typeof result>;
/** The result's own key: the same status or stage is sent once, also when it was taken out and put in again. */
export const resultKey = (item: ResultWhen): string => (item.kind === "STATUS" ? `s:${item.status}` : item.kind === "STAGE" ? `g:${item.stageId}` : `w:${item.typeId ?? "any"}`).slice(0, 64);

export const resultSettings = z.object({
  /** The ad account the dataset or the conversion actions belong to. */
  account: place.nullable().default(null),
  /** META: the dataset. */
  dataset: place.nullable().default(null),
  results: z.array(result).max(MAX_RESULTS, `At most ${MAX_RESULTS} results.`).default([]),
}).superRefine((settings, ctx) => {
  const keys = settings.results.map((item) => resultKey(item.when));
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", message: "The same status or stage is in the list twice." });
  if (settings.results.some((item) => item.when.kind === "STATUS" && item.value.kind === "AMOUNT")) ctx.addIssue({ code: "custom", message: "A lead status has no amount of its own. Choose a fixed value or none." });
});
export type ResultSettings = z.infer<typeof resultSettings>;
export const NO_SETTINGS: ResultSettings = { account: null, dataset: null, results: [] };
export function readResultSettings(value: unknown): ResultSettings {
  const read = resultSettings.safeParse(value ?? {});
  return read.success ? read.data : NO_SETTINGS;
}

export type ResultStatus = "WAITING" | "SENT" | "REFUSED" | "FAILED" | "LEFT_OUT";
export type ResultFilter = "ALL" | "SENT" | "REFUSED" | "LEFT_OUT" | "WAITING";
export const RESULT_FILTERS: ResultFilter[] = ["ALL", "SENT", "REFUSED", "LEFT_OUT", "WAITING"];
export type ResultCounts = { sent: number; refused: number; leftOut: number; waiting: number };

// ---- An email and a phone as Meta and Google want them before they are scrambled --------------------------------

/** Meta: without spaces around it, in small letters. */
export function metaEmail(value: unknown): string | null {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? text : null;
}
/** Google: also without the dots and the "+…" of a Gmail address. */
export function googleEmail(value: unknown): string | null {
  const text = metaEmail(typeof value === "string" ? value.replace(/\s+/g, "") : value);
  if (!text) return null;
  const [name, domain] = [text.slice(0, text.lastIndexOf("@")), text.slice(text.lastIndexOf("@") + 1)];
  if (domain !== "gmail.com" && domain !== "googlemail.com") return text;
  const plain = name.split("+")[0].replace(/\./g, "");
  return plain ? `${plain}@${domain}` : null;
}
/** Only a number whose country is known: "+" and 8 to 15 digits. */
const wholePhone = (value: unknown): string | null => {
  const text = typeof value === "string" ? value.trim() : "", digits = text.replace(/\D/g, "");
  return text.startsWith("+") && /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
};
/** Meta: digits with the country code, nothing else. */
export const metaPhone = wholePhone;
/** Google: the same with a "+" in front. */
export const googlePhone = (value: unknown): string | null => { const digits = wholePhone(value); return digits ? `+${digits}` : null; };

// ---- How old a result may be ------------------------------------------------------------------------------------

const DAY = 24 * 60 * 60_000;
/** The reason why a result is too old to be sent, or null. */
export function tooOld(kind: "META" | "GOOGLE_ADS", at: { happenedAt: Date; clickedAt?: Date | null }, now = Date.now()): string | null {
  // Meta: 7 days, and one older one spoils the whole message. An hour is left for the way there.
  if (kind === "META") return now - at.happenedAt.getTime() > 7 * DAY - 60 * 60_000 ? "Meta only takes results of the last 7 days." : null;
  if (at.clickedAt) return at.happenedAt.getTime() - at.clickedAt.getTime() > 90 * DAY ? "Google only counts results up to 90 days after the click." : null;
  return null;
}

/** Pause before the next try, in seconds: 1, 4, 16 and 64 minutes, 4 hours, then 12 hours. */
export const MAX_TRIES = 8;
export const pauseAfter = (attempts: number): number => Math.min(12 * 3600, 60 * 4 ** Math.max(0, attempts - 1));

// ---- Refusals in plain words ------------------------------------------------------------------------------------

/** later: tried again. plan: about the settings, not this person. sent: they have it already. */
export type Verdict = { kind: "refused" | "later" | "plan" | "sent"; words: string };
const refused = (words: string): Verdict => ({ kind: "refused", words }), later = (words: string): Verdict => ({ kind: "later", words }), plan = (words: string): Verdict => ({ kind: "plan", words });
const TERMS = "Google Ads needs its customer data terms accepted first: in Google Ads, under Goals, Settings, Customer data terms.";
const GOOGLE_WORDS: Record<string, Verdict> = {
  DUPLICATE_GCLID: { kind: "sent", words: "" }, DUPLICATE_TRANSACTION_ID: { kind: "sent", words: "" },
  EVENT_TOO_OLD: refused("The result is too old for Google."), EVENT_TIME_INVALID: refused("Google doesn't take the time of this result."),
  EXPIRED_CLICK: refused("The click is too long ago for this conversion action."),
  CLICK_NOT_FOUND: refused("Google doesn't know this click."), INVALID_GCLID: refused("Google doesn't know this click."), INVALID_CLICK: refused("Google doesn't count this click."),
  CONVERSION_PRECEDES_CLICK: refused("The result happened before the click."),
  NO_IDENTIFIERS_PROVIDED: refused("There is no click, email or phone to send."), INVALID_SHA256_FORMAT: refused("Google can't read what was sent."),
  NO_CONSENT: refused("Google needs this person's consent."), DENIED_CONSENT: refused("Google needs this person's consent."), UNKNOWN_CONSENT: refused("Google needs this person's consent."),
  INVALID_CURRENCY_CODE: refused("Google doesn't take this currency."),
  INVALID_OPERATING_ACCOUNT_FOR_CLICK: refused("The click belongs to another Google Ads account."), OPERATING_ACCOUNT_MISMATCH_FOR_AD_IDENTIFIER: refused("The click belongs to another Google Ads account."), INVALID_AD_IDENTIFIER_FOR_ACCOUNT: refused("The click belongs to another Google Ads account."),
  TOO_RECENT_CLICK: later("The click is too new for Google."), DESTINATION_TOO_RECENTLY_CREATED: later("The conversion action is too new. Google takes results a few hours after it was made."), CONVERSION_ACTION_TOO_RECENTLY_CREATED: later("The conversion action is too new. Google takes results a few hours after it was made."),
  RESOURCE_EXHAUSTED: later("Google asks us to wait."), INTERNAL_ERROR: later("Google couldn't be reached."), DEADLINE_EXCEEDED: later("Google couldn't be reached."),
  INVALID_CONVERSION_ACTION_ID: plan("Google doesn't know this conversion action any more. Choose another one."), INVALID_CONVERSION_ACTION_TYPE: plan("This conversion action doesn't take results from outside. In Google Ads make one for imports from clicks."),
  DESTINATION_ACCOUNT_NOT_ENABLED_ENHANCED_CONVERSIONS_FOR_LEADS: plan("Enhanced conversions for leads is off in Google Ads. Without it only leads with a click number can be sent."),
  DESTINATION_ACCOUNT_ENHANCED_CONVERSIONS_TERMS_NOT_SIGNED: plan(TERMS), DESTINATION_ACCOUNT_DATA_POLICY_PROHIBITS_ENHANCED_CONVERSIONS: plan("Google doesn't allow this ad account to receive emails or phone numbers. Only leads with a click number can be sent."),
  PERMISSION_DENIED: plan("These keys have no access to this Google Ads account."), NOT_ALLOWLISTED: plan("Google hasn't opened this way for the ad account."),
  ACCESS_TOKEN_SCOPE_INSUFFICIENT: plan("The refresh token has no right to send results. Make a new one with the rights for Google Ads and for the Data Manager API, and enter it under Connections."),
  SERVICE_DISABLED: plan("The Data Manager API is off in your Google Cloud project. Switch it on there, then try again."),
};
/** What Google's own code word means. Its messages aren't passed on. */
export function googleVerdict(reason: string): Verdict | null {
  const word = reason.replace(/^PROCESSING_ERROR_REASON_|^PROCESSING_ERROR_|^ERROR_REASON_/, "");
  return GOOGLE_WORDS[word] ?? null;
}
