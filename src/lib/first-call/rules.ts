import { z } from "zod";

// Faster first contact (docs/crm/FIRST_CONTACT_PLAN.md): which student is called first by whom, and what follows.
// Client-safe: the settings page, the worker and the tests use the same functions.

export const FIRST_CALL_STARTS = ["NEW", "REPEAT", "MISSED_CALL", "TYPED_IN"] as const;
export type FirstCallStart = (typeof FIRST_CALL_STARTS)[number] | "BOOKED";
export const START_LABELS: Record<FirstCallStart, string> = {
  NEW: "A new one comes in", REPEAT: "Somebody comes in again", MISSED_CALL: "A call was missed", TYPED_IN: "Staff type one in", BOOKED: "A booked call",
};
export const START_NOTES: Record<FirstCallStart, string> = {
  NEW: "From a form, an ad, an agency, a portal, the API or WhatsApp.", REPEAT: "Someone who is already in the CRM sends a form or an ad again.",
  MISSED_CALL: "A student rang and nobody answered.", TYPED_IN: "Added by hand in the CRM. File imports never start a call.", BOOKED: "",
};

export const HOW = ["ACCEPT", "RING", "BOT"] as const;
export type How = (typeof HOW)[number];
export const HOW_LABELS: Record<How, string> = { ACCEPT: "Someone accepts, then the call starts", RING: "The phone rings by itself", BOT: "The voice bot calls first" };
export const ORDERS = ["TURNS_THEN_ALL", "TURNS", "ALL"] as const;
export type Order = (typeof ORDERS)[number];
export const ORDER_LABELS: Record<Order, string> = { TURNS_THEN_ALL: "One by one, then everyone", TURNS: "One by one only", ALL: "Everyone at once" };

const id = z.string().trim().min(1).max(64);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 09:30");

export const MESSAGE_VALUES = {
  firstName: { label: "First name", example: "Asha" }, name: { label: "Name", example: "Asha Rao" }, agent: { label: "Name of the person who calls", example: "Ravi" },
  when: { label: "When we call", example: "tomorrow at 9:00 am" }, link: { label: "Booking link", example: "https://…/book/admissions?k=…" }, linkEnd: { label: "End of the booking link (for a button)", example: "admissions?k=…" },
} as const;
export type MessageValue = keyof typeof MESSAGE_VALUES;
export type MessageValues = Record<MessageValue, string>;
const blank = z.strictObject({ from: z.enum([...(Object.keys(MESSAGE_VALUES) as [MessageValue, ...MessageValue[]]), "text"]), text: z.string().max(500).optional() });
const blanks = z.record(z.string().min(1).max(120), blank).refine((all) => Object.keys(all).length <= 40, "Too many blanks").default({});
/** A message to the student: on WhatsApp, by SMS or both. Neither: nothing is sent. */
export const messageSchema = z.strictObject({
  whatsapp: z.strictObject({ templateId: id, numberId: id.nullish(), blanks }).nullable().default(null),
  sms: z.strictObject({ templateId: id, blanks }).nullable().default(null),
});
export type FirstCallMessage = z.infer<typeof messageSchema>;
const NO_MESSAGE: FirstCallMessage = { whatsapp: null, sms: null };
export const hasMessage = (message: FirstCallMessage) => !!(message.whatsapp || message.sms);

/** After so many minutes, or at a time of the same or the next day. */
const nextTry = z.union([z.strictObject({ minutes: z.number().int().min(1).max(14 * 24 * 60) }), z.strictObject({ day: z.enum(["SAME", "NEXT"]), at: time })]);
export type NextTry = z.infer<typeof nextTry>;
export const FIRST_TRIES: NextTry[] = [{ minutes: 5 }, { minutes: 60 }, { day: "SAME", at: "18:00" }, { day: "NEXT", at: "10:00" }];

export const ruleSettings = z.strictObject({
  how: z.enum(HOW).default("ACCEPT"),
  bot: z.strictObject({ id: id.nullable().default(null), /** CONNECT: to a free person during the call, else offered with the bot's notes. AFTER: always offered afterwards. */ then: z.enum(["CONNECT", "AFTER"]).default("CONNECT"), message: messageSchema.default(NO_MESSAGE) }).default({ id: null, then: "CONNECT", message: NO_MESSAGE }),
  people: z.strictObject({ from: z.enum(["TEAM", "PEOPLE", "OWNER_TEAM"]).default("OWNER_TEAM"), teamId: id.nullable().default(null), userIds: z.array(id).max(100, "At most 100 people").default([]), ownerFirst: z.boolean().default(true) })
    .default({ from: "OWNER_TEAM", teamId: null, userIds: [], ownerFirst: true }),
  order: z.enum(ORDERS).default("TURNS_THEN_ALL"),
  /** How many are asked one by one before everyone is. */
  turns: z.number().int().min(1).max(20).default(3),
  seconds: z.number().int().min(15, "At least 15 seconds").max(600, "At most 10 minutes").default(60),
  owner: z.enum(["CALLER", "KEEP"]).default("CALLER"),
  /** The team's manager hears of it when nobody has called after so long. 0: never. */
  managerAfter: z.number().int().min(0).max(24 * 60).default(10),
  tries: z.array(nextTry).max(10, "At most 10 tries").default(FIRST_TRIES),
  /** "We tried to call you", after the first call nobody answered. */
  missed: messageSchema.default(NO_MESSAGE),
  hours: z.strictObject({ days: z.array(z.number().int().min(0).max(6)).min(1, "Choose at least one day").max(7), start: time, end: time, skipHolidays: z.boolean().default(true) })
    .refine((hours) => hours.start < hours.end, "The end has to be after the start").default({ days: [1, 2, 3, 4, 5, 6], start: "09:00", end: "19:00", skipHolidays: true }),
  /** Sent when it comes in outside these hours. The call follows first thing next working time. */
  afterHours: messageSchema.default(NO_MESSAGE),
  /** A missed call from a number the CRM doesn't know: a lead is made first. */
  unknownCallers: z.boolean().default(false),
});
export type RuleSettings = z.infer<typeof ruleSettings>;
export const FIRST_RULE: RuleSettings = ruleSettings.parse({});
export function readRuleSettings(stored: unknown): RuleSettings {
  const parsed = ruleSettings.safeParse(stored ?? {});
  return parsed.success ? parsed.data : FIRST_RULE;
}

export const conditionSchema = z.strictObject({ field: z.string().trim().min(1).max(120), operator: z.string().trim().min(1).max(40), value: z.union([z.string().max(1000), z.number(), z.boolean(), z.array(z.string().max(300)).max(200), z.null()]).optional() });
export const ruleInput = z.strictObject({
  name: z.string().trim().min(1, "Give the rule a name").max(120), isActive: z.boolean().default(false),
  module: z.enum(["LEAD", "OPPORTUNITY"]), opportunityTypeId: id.nullable().default(null),
  starts: z.array(z.enum(FIRST_CALL_STARTS)).min(1, "Choose what starts it").max(4).transform((all) => FIRST_CALL_STARTS.filter((one) => all.includes(one))),
  conditions: z.array(conditionSchema).max(20, "At most 20 conditions").default([]), settings: ruleSettings,
}).superRefine((rule, context) => {
  const problem = (path: Array<string | number>, message: string) => context.addIssue({ code: "custom", path, message });
  if (rule.module === "OPPORTUNITY" && !rule.opportunityTypeId) problem(["opportunityTypeId"], "Choose the opportunity type");
  if (rule.module === "OPPORTUNITY" && rule.starts.includes("MISSED_CALL")) problem(["starts"], "A missed call belongs to a lead. Make a rule for leads.");
  const { settings } = rule;
  if (settings.people.from === "TEAM" && !settings.people.teamId) problem(["settings", "people", "teamId"], "Choose the team");
  if (settings.people.from === "PEOPLE" && !settings.people.userIds.length) problem(["settings", "people", "userIds"], "Choose who is asked");
  if (settings.how === "RING" && settings.order === "ALL") problem(["settings", "order"], "A phone that rings by itself goes to one person at a time");
  if (settings.how === "BOT" && !settings.bot.id) problem(["settings", "bot", "id"], "Choose the voice bot");
});
export type RuleInput = z.infer<typeof ruleInput>;

export const callSettings = z.strictObject({
  /** Online but not using the CRM for so long: not asked. 0: never. */
  awayAfter: z.number().int().min(0).max(240).default(10),
  /** An alert on a locked phone may show the student's name. */
  nameOnAlert: z.boolean().default(false),
});
export type FirstCallSettings = z.infer<typeof callSettings>;
export function readCallSettings(stored: unknown): FirstCallSettings {
  const parsed = callSettings.safeParse(stored ?? {});
  return parsed.success ? parsed.data : callSettings.parse({});
}

export const END_REASONS = {
  REACHED: "Spoke to them", REPLIED: "They wrote back", BOOKED: "They booked a time", NO_ANSWER: "No answer after all tries", CANNOT_CALL: "Can't be called", CLOSED: "Closed in the meantime",
  NOT_INTERESTED: "Told the bot they aren't interested", BOT_DONE: "The voice bot took care of it", NO_RESULT: "Called, no result reported", STOPPED: "Stopped by staff", TOO_OLD: "Waited too long",
} as const;
export type EndReason = keyof typeof END_REASONS;
export const endReasons = Object.keys(END_REASONS) as [EndReason, ...EndReason[]];

const text = (value: number, unit: string) => `${value} ${unit}${value === 1 ? "" : "s"}`;
export function tryText(next: NextTry): string {
  if ("day" in next) return next.day === "SAME" ? `the same day at ${next.at}` : `the next day at ${next.at}`;
  const { minutes } = next;
  return `after ${minutes % 1440 === 0 ? text(minutes / 1440, "day") : minutes % 60 === 0 ? text(minutes / 60, "hour") : text(minutes, "minute")}`;
}

/** What fills a template's blanks, as one line each, and the blanks that would stay empty. */
export function fillMessage(fields: string[], choice: { blanks: Record<string, { from: MessageValue | "text"; text?: string }> }, values: MessageValues): { filled: Record<string, string>; empty: string[] } {
  const filled = Object.fromEntries(fields.map((field) => { const own = choice.blanks[field]; return [field, (!own ? "" : own.from === "text" ? own.text ?? "" : values[own.from]).replace(/\s+/g, " ").trim()]; }));
  return { filled, empty: fields.filter((field) => !filled[field]) };
}
