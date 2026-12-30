import { z } from "zod";

// News for a person by SMS and WhatsApp, next to the emails. For each kind of message the portal says which approved
// template goes out and what fills its blanks. Pure: used by the settings screen, the server and the AI tools.

/** Every kind of message a portal sends. `email`: the switch that turns its email off; without one the email always goes. */
export const NEWS_KINDS = {
  SUBMITTED: { label: "It has arrived", email: "onSubmitted" }, STATUS: { label: "The stage changes", email: "onStatus" },
  DOCUMENT: { label: "A document has to be sent again", email: "onDocument" }, REOPENED: { label: "Something has to be changed", email: "onReopened" },
  ANSWER: { label: "You answer their question", email: "onAnswer" }, REMINDER: { label: "Reminder: not sent in yet", email: null },
  CONFIRM: { label: "Filled in for them, to check", email: null },
  FEE_DUE: { label: "A new fee, or one past its day", email: null }, PAID: { label: "A payment has arrived", email: null }, REFUNDED: { label: "Money goes back", email: null },
  INTERVIEW_BOOKED: { label: "Interview booked or moved", email: null }, INTERVIEW_CANCELLED: { label: "Interview cancelled", email: null }, INTERVIEW_REMINDER: { label: "Reminder of the interview", email: null },
  LINK: { label: "The portal's link, sent from a lead", email: null },
} as const satisfies Record<string, { label: string; email: "onSubmitted" | "onStatus" | "onDocument" | "onReopened" | "onAnswer" | null }>;
export type NewsKind = keyof typeof NEWS_KINDS;
export const newsKinds = Object.keys(NEWS_KINDS) as [NewsKind, ...NewsKind[]];
export type PhoneChannel = "SMS" | "WHATSAPP";
export const PHONE_CHANNELS = { SMS: "SMS", WHATSAPP: "WhatsApp" } as const;

/** What a blank of a template can say. */
export const NEWS_VALUES = {
  firstName: { label: "First name", example: "Asha" }, name: { label: "Name", example: "Asha Rao" }, portal: { label: "Name of the portal", example: "Admissions" },
  number: { label: "Number of the form", example: "1024" }, title: { label: "What it is for", example: "MBA" },
  detail: { label: "What the message is about", example: "Interview" },
  link: { label: "Link to their page", example: "https://apply.example.com/status/1" }, linkEnd: { label: "End of the link (for a button)", example: "status/1" },
} as const;
export type NewsValue = keyof typeof NEWS_VALUES;
export type NewsValues = Record<NewsValue, string>;
const valueNames = Object.keys(NEWS_VALUES) as [NewsValue, ...NewsValue[]];
/** What "What the message is about" says for each kind. */
export const DETAIL_WORDS: Record<NewsKind, string> = {
  SUBMITTED: "“sent in”", STATUS: "the name of the stage", DOCUMENT: "the name of the file", REOPENED: "“please change something”", ANSWER: "“a new answer”", REMINDER: "“not sent in yet”, or “waits for your payment”", CONFIRM: "who filled it in",
  FEE_DUE: "the fee and its amount", PAID: "the amount and the fee", REFUNDED: "the amount and the fee", INTERVIEW_BOOKED: "the day and time", INTERVIEW_CANCELLED: "the day and time", INTERVIEW_REMINDER: "the day and time", LINK: "the name of the portal",
};

const id = z.string().min(1).max(64);
/** `from`: one of the values above, or "text" for fixed words. */
export const newsBlankSchema = z.strictObject({ from: z.enum([...valueNames, "text"]), text: z.string().max(500).optional() });
const blanks = z.record(z.string().min(1).max(120), newsBlankSchema).refine((all) => Object.keys(all).length <= 40, "Too many blanks").default({});
export const phoneNewsSchema = z.partialRecord(z.enum(newsKinds), z.strictObject({
  sms: z.strictObject({ templateId: id, blanks }).nullish(),
  whatsapp: z.strictObject({ templateId: id, numberId: id.nullish(), blanks }).nullish(),
})).default({});
export type NewsBlank = z.infer<typeof newsBlankSchema>;
export type PhoneNews = z.infer<typeof phoneNewsSchema>;
export type NewsChoice = { templateId: string; blanks: Record<string, NewsBlank> };

/** One line, as a template's blank needs it. */
const line = (text: string) => text.replace(/\s+/g, " ").trim();
export function blankText(blank: NewsBlank | undefined, values: NewsValues): string {
  return !blank ? "" : line(blank.from === "text" ? blank.text ?? "" : values[blank.from]);
}
/** The texts of a template's blanks, and the ones that would stay empty. */
export function fillNews(fields: string[], choice: Pick<NewsChoice, "blanks">, values: NewsValues): { filled: Record<string, string>; empty: string[] } {
  const filled = Object.fromEntries(fields.map((field) => [field, blankText(choice.blanks[field], values)]));
  return { filled, empty: fields.filter((field) => !filled[field]) };
}
/** Blanks nobody chose anything for. */
export const openBlanks = (fields: string[], choice: Pick<NewsChoice, "blanks">) => fields.filter((field) => { const blank = choice.blanks[field]; return !blank || (blank.from === "text" && !blank.text?.trim()); });

const plain = (name: string) => name.toLowerCase().replace(/^(lead|application|portal)[._]/, "").replace(/[^a-z]/g, "");
const GUESSES: Record<string, NewsValue> = {
  firstname: "firstName", name: "name", fullname: "name", leadname: "name", studentname: "name", portal: "portal", portalname: "portal", institute: "portal", number: "number", applicationnumber: "number", applicationno: "number", no: "number",
  title: "title", programme: "title", program: "title", course: "title", detail: "detail", status: "detail", stage: "detail", amount: "detail", date: "detail", time: "detail", link: "link", url: "link", portallink: "link", linkend: "linkEnd",
};
/** A first choice for a blank, from its name. */
export const guessBlank = (field: string): NewsBlank | undefined => { const from = GUESSES[plain(field)]; return from ? { from } : undefined; };

export const firstNameOf = (name: string | null | undefined) => line(name ?? "").split(" ")[0] ?? "";
/** "https://a.example/status/1" → "status/1": a button of a WhatsApp template holds the address itself. */
export const endOfLink = (link: string) => { try { const url = new URL(link); return `${url.pathname}${url.search}${url.hash}`.replace(/^\//, ""); } catch { return ""; } };
