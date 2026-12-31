import { z } from "zod";

// What a booking page can be set to (docs/crm/FIRST_CONTACT_PLAN.md, decisions 7 to 9). Used by the screens and the server.

export const BOOKING_KINDS = ["PHONE", "MEETING"] as const;
export type BookingKind = (typeof BOOKING_KINDS)[number];
export const KIND_WORDS: Record<BookingKind, { name: string; one: string; how: string }> = {
  PHONE: { name: "Phone call", one: "phone call", how: "We call you on your phone." },
  MEETING: { name: "Online meeting", one: "online meeting", how: "You get a link to join." },
};
export const PROOF_WAYS = ["EMAIL", "SMS", "WHATSAPP"] as const;
export type ProofWay = (typeof PROOF_WAYS)[number];
export const PROOF_WORDS: Record<ProofWay, string> = { EMAIL: "Email", SMS: "SMS", WHATSAPP: "WhatsApp" };
export const EVERY_MINUTES = [10, 15, 20, 30, 60] as const;

const whole = (least: number, most: number, what = "") => z.number({ error: "Type a number" }).int("Use a whole number").min(least, `${least} to ${most}${what}`).max(most, `${least} to ${most}${what}`);
/** Kept in minutes, shown in hours. */
const hours = z.number({ error: "Type a number" }).int("Use whole minutes").min(0, "0 to 168 hours").max(7 * 24 * 60, "0 to 168 hours");
const kind = z.strictObject({ on: z.boolean(), minutes: whole(15, 120, " minutes") });

export const bookingSettingsSchema = z.strictObject({
  /** Empty: the page's own name. */
  title: z.string().trim().max(120, "At most 120 characters"),
  text: z.string().trim().max(600, "At most 600 characters"),
  kinds: z.strictObject({ PHONE: kind, MEETING: kind }).refine((kinds) => kinds.PHONE.on || kinds.MEETING.on, "Choose at least one"),
  gapMinutes: whole(0, 120, " minutes"),
  noticeMinutes: hours,
  daysAhead: whole(1, 90, " days"),
  everyMinutes: z.number().refine((value) => (EVERY_MINUTES as readonly number[]).includes(value), "Choose one of these"),
  /** Per person. Null: no limit. */
  mostADay: whole(1, 50).nullable(),
  prove: z.array(z.enum(PROOF_WAYS)).min(1, "Choose at least one").max(3).transform((ways) => PROOF_WAYS.filter((way) => ways.includes(way))),
  /** Before it begins. Null: no reminder. */
  reminderMinutes: whole(10, 48 * 60).nullable(),
  changes: z.strictObject({ move: z.boolean(), cancel: z.boolean(), untilMinutes: hours, most: whole(1, 10, " times") }),
  /** Somebody who books after proving who they are also gets an opportunity of this type. */
  opportunityTypeId: z.string().min(1).max(64).nullable(),
});
export type BookingSettings = z.infer<typeof bookingSettingsSchema>;

export const BOOKING_START: BookingSettings = {
  title: "", text: "", kinds: { PHONE: { on: true, minutes: 15 }, MEETING: { on: false, minutes: 30 } }, gapMinutes: 0, noticeMinutes: 120, daysAhead: 14, everyMinutes: 15, mostADay: null,
  prove: ["EMAIL"], reminderMinutes: 60, changes: { move: true, cancel: true, untilMinutes: 120, most: 3 }, opportunityTypeId: null,
};

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** Stored settings, part by part: one that can't be read is as it starts, so that a page never breaks over one value. */
export function readBookingSettings(raw: unknown): BookingSettings {
  const given = isObject(raw) ? raw : {}, shape = bookingSettingsSchema.shape;
  return Object.fromEntries(Object.entries(BOOKING_START).map(([key, start]) => {
    const part = shape[key as keyof typeof shape].safeParse(isObject(start) && isObject(given[key]) ? { ...start, ...(given[key] as object) } : given[key]);
    return [key, part.success ? part.data : start];
  })) as BookingSettings;
}
export const kindsOf = (settings: BookingSettings): BookingKind[] => BOOKING_KINDS.filter((key) => settings.kinds[key].on);

/** The last part of the address. "manage" is where a booking is moved or cancelled. */
const NOT_THESE = new Set(["manage", "api", "new", "admin"]);
export const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,58}[a-z0-9])$/;
export const slugFrom = (name: string) => {
  const slug = name.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").slice(0, 50).replace(/^-+|-+$/g, "");
  return slug.length < 3 || NOT_THESE.has(slug) ? `book-${slug}`.replace(/-+$/, "") : slug;
};
export const slugSchema = z.string().trim().toLowerCase().regex(SLUG, "3 to 60 small letters, numbers and dashes").refine((slug) => !NOT_THESE.has(slug), "Choose another address");
export const bookingPath = (slug: string) => `/book/${slug}`;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a day").refine((value) => { const at = Date.parse(`${value}T00:00:00Z`); return !Number.isNaN(at) && new Date(at).toISOString().startsWith(value); }, "Choose a day");
export const daysOffSchema = z.array(z.strictObject({ from: day, until: day, note: z.string().trim().max(120).default("") }).refine((off) => off.until >= off.from, { message: "Not before the first day", path: ["until"] })).max(100, "At most 100");
export type DayOff = z.infer<typeof daysOffSchema>[number];
export const readDaysOff = (raw: unknown): DayOff[] => (Array.isArray(raw) ? raw.flatMap((entry) => { const checked = daysOffSchema.element.safeParse(entry); return checked.success ? [checked.data] : []; }) : []);
export const MEETING_LINK = /^https:\/\/[^\s"'<>\\]+$/i;
export const meetingUrlSchema = z.string().trim().max(1000).regex(MEETING_LINK, "Use an address that starts with https://").nullable().or(z.literal("").transform(() => null));

export type BookingStatus = "BOOKED" | "CANCELLED" | "DONE" | "MISSED";
export const STATUS_WORDS: Record<BookingStatus, { label: string; tone: "success" | "warning" | "danger" | "neutral" | "info" }> = {
  BOOKED: { label: "Booked", tone: "info" }, DONE: { label: "Done", tone: "success" }, MISSED: { label: "Didn't come", tone: "danger" }, CANCELLED: { label: "Cancelled", tone: "neutral" },
};
