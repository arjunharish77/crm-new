import { z } from "zod";
import { PROOF_WAYS } from "@/lib/booking/settings";
import { interviewSettingsSchema } from "./interviews";
import { phoneNewsSchema } from "./news";

// How a portal works, whatever its pages look like. Not versioned: a change counts at once, on staging and live.

const id = z.string().max(64);
export const portalSettingsSchema = z.strictObject({
  signIn: z.strictObject({
    /** EMAIL: email only. EMAIL_PLUS: email first, the phone confirmed as an extra. EITHER: email or phone is enough. */
    mode: z.enum(["EMAIL", "EMAIL_PLUS", "EITHER"]).default("EMAIL"),
    /** How a phone gets its code. */
    phoneChannel: z.enum(["WHATSAPP", "SMS"]).default("WHATSAPP"),
    smsTemplateId: id.nullish(), whatsappTemplateId: id.nullish(),
    /** Days a signed-in browser is remembered. */
    days: z.number().int().min(1).max(60).default(14),
    /** Off: only people who are already known (or were added) can sign in. */
    openToAll: z.boolean().default(true),
  }).prefault({}),
  privacy: z.strictObject({
    consentText: z.string().min(1).max(2000).default("I agree that my details are used to handle my request, as described in the privacy notice."),
    marketingText: z.string().max(2000).nullish(),
    /** Under this age a parent or guardian has to agree as well (0: not asked). */
    guardianAge: z.number().int().min(0).max(25).default(0),
    guardianText: z.string().max(2000).default("I am the parent or guardian and I agree."),
  }).prefault({}),
  lead: z.strictObject({ source: z.string().max(80).default("Portal"), statusId: id.nullish(), ownerId: id.nullish() }).prefault({}),
  pack: z.strictObject({
    /** Requests: the opportunity type and stage it starts in. */
    opportunityTypeId: id.nullish(), stageId: id.nullish(),
    /** Where the record goes when it is sent in; empty: it stays where it is. */
    submittedStageId: id.nullish(),
    /** Admissions: which programmes can be applied for; empty: every active one. */
    programIds: z.array(id).max(500).default([]),
    /** How many somebody may have open at once. */
    maxOpen: z.number().int().min(1).max(50).default(5),
    /** Admissions: the required papers of the checklist have to be there before it goes in. Off: they can follow. */
    papersFirst: z.boolean().default(false),
  }).prefault({}),
  /**
   * Enquiries: whether the visitor proves the email or phone they typed with a code first. Off, or left out: only while a
   * flood comes in. Stored only when somebody chose it: an older version of the CRM can't read settings with it.
   */
  enquiry: z.strictObject({ code: z.enum(["OFF", "ALWAYS"]).default("OFF"), ways: z.array(z.enum(PROOF_WAYS)).max(3).default([]) }).optional(),
  partners: z.strictObject({ mode: z.enum(["OFF", "LINK", "FILL_CONFIRM", "SUBMIT"]).default("OFF") }).prefault({}),
  /** Filling in for somebody: AFTER_CONFIRM: the person gets a message and sends it in themselves. BY_STAFF: staff send it in. */
  staff: z.strictObject({ sendIn: z.enum(["AFTER_CONFIRM", "BY_STAFF"]).default("AFTER_CONFIRM") }).prefault({}),
  questions: z.strictObject({ mode: z.enum(["OFF", "CASE", "CHAT"]).default("CASE"), categoryId: id.nullish() }).prefault({}),
  uploads: z.strictObject({ maxMb: z.number().int().min(1).max(20).default(5) }).prefault({}),
  messages: z.strictObject({
    /** The verified sender its emails come from; empty: the workspace's usual one. */
    senderId: z.string().max(128).nullish(),
    onSubmitted: z.boolean().default(true), onStatus: z.boolean().default(true), onDocument: z.boolean().default(true), onAnswer: z.boolean().default(true), onReopened: z.boolean().default(true),
    /** A reminder for something that was started and not sent in: after this many days (0: none). */
    reminderDays: z.array(z.number().int().min(1).max(60)).max(5).default([2, 7]),
    /** SMS and WhatsApp next to the emails, chosen for each kind of message (news.ts). */
    phone: phoneNewsSchema,
  }).prefault({}),
  /** Online interviews the person books themselves. Who holds them and when is kept apart (interviews.ts). */
  interviews: interviewSettingsSchema.prefault({}),
  /** Fields of the CRM a person sees with what they sent in, in this order; empty: none (shown-fields.ts). */
  shownFields: z.array(z.strictObject({ field: z.string().max(200).regex(/^(lead|application|opportunity)\.custom\../), label: z.string().trim().max(120).optional() })).max(20)
    .refine((list) => new Set(list.map((entry) => entry.field)).size === list.length, "Choose each field once").default([]),
  /** What a person sees for each stage; a stage that isn't here shows its own name. */
  stageWords: z.record(z.string().max(64), z.strictObject({ label: z.string().max(120), text: z.string().max(600).optional(), hidden: z.boolean().optional() })).default({}),
  closedText: z.string().max(1000).default("This page is closed at the moment. Please come back later."),
});
export type PortalSettings = z.infer<typeof portalSettingsSchema>;
export const defaultPortalSettings = (): PortalSettings => portalSettingsSchema.parse({});
/** Settings as stored, with whatever is missing filled in; something unreadable falls back to the start settings. */
export function readPortalSettings(raw: unknown): PortalSettings {
  const checked = portalSettingsSchema.safeParse(raw ?? {});
  return checked.success ? checked.data : defaultPortalSettings();
}

/** The portal's own words for a stage: by its id, or by its name for a programme that came later. */
export const stageNameKey = (name: string) => `name:${name.trim().toLowerCase()}`.slice(0, 64);
export const wordsForStage = (settings: Pick<PortalSettings, "stageWords">, stage: { id: string; name: string }): PortalSettings["stageWords"][string] | undefined => settings.stageWords[stage.id] ?? settings.stageWords[stageNameKey(stage.name)];
