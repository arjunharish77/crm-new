import { z } from "zod";
import { CAMPAIGN_USER_ACTIONS } from "@/lib/communication-campaigns/state-machine";
import { filterAstSchema } from "@/lib/communication-audiences/definition";
import { missedRunPolicySchema, quietHoursSchema, recurrenceSchema } from "@/lib/communication-campaigns/schedule";
import { AB_METRICS, AB_SPLIT_ALL_PERCENT, AB_TEST_PERCENT_MAX, AB_TEST_PERCENT_MIN, AB_WINDOW_HOURS_MAX, AB_WINDOW_HOURS_MIN, AB_WINNER_RULES, AB_VARIANT_KEYS } from "@/lib/communication-campaigns/ab-test";

// Communications P3 WP-3A: request bodies for /api/communications/campaigns/**. Strict: an unknown field
// (including tenantId, engine, status, approvedBy, lockVersion...) is refused, never ignored. The
// workspace always comes from the session.

const id = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const nullableId = id.nullable();

function validTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const utm = z.record(z.string().regex(/^utm_(source|medium|campaign|term|content)$/), z.string().max(200)).refine(value => Object.keys(value).length <= 5);

// Audience sources: CRM records only (P3-Q16: no external recipients, so no MANUAL list). WP-3D's four
// sources (0189 allows them): a lead list, a saved view (LEADS tab by default, or OPPORTUNITIES), a lead
// filter built in the campaign, or opportunities matching a filter. Filters use the CRM filter AST.
const audience = z.discriminatedUnion("type", [
  z.object({ type: z.literal("LEAD_LIST"), leadListId: id }).strict(),
  z.object({ type: z.literal("SAVED_VIEW"), savedViewId: id, module: z.enum(["LEADS", "OPPORTUNITIES"]).optional() }).strict(),
  z.object({ type: z.literal("FILTER"), filters: filterAstSchema }).strict(),
  z.object({ type: z.literal("OPPORTUNITY"), filters: filterAstSchema }).strict(),
]);

// WP-3I: an A/B test. Variant A is the campaign's own subject / template / sender; B-E differ in any of
// them (sender variants are allowed, spec §14). The seed is never accepted from a request: the server
// creates it when A/B is first configured and keeps it across edits.
const abVariant = z.object({
  key: z.enum(AB_VARIANT_KEYS.slice(1) as ["B", "C", "D", "E"]),
  subject: z.string().trim().min(1).max(998),
  templateId: nullableId,
  senderIdentityId: nullableId,
}).strict();
const abTest = z.object({
  variants: z.array(abVariant).min(1).max(AB_VARIANT_KEYS.length - 1)
    .refine(list => list.every((v, i) => v.key === AB_VARIANT_KEYS[i + 1]), { message: "Variant keys must be B, C, D, E in order." }),
  testPercent: z.number().int().refine(v => v === AB_SPLIT_ALL_PERCENT || (v >= AB_TEST_PERCENT_MIN && v <= AB_TEST_PERCENT_MAX)),
  metric: z.enum(AB_METRICS),
  windowHours: z.number().int().min(AB_WINDOW_HOURS_MIN).max(AB_WINDOW_HOURS_MAX),
  winnerRule: z.enum(AB_WINNER_RULES),
}).strict();

const contentFields = {
  description: z.string().max(2000).nullable(),
  subject: z.string().trim().max(998).nullable(),
  body: z.string().max(100_000),
  templateId: nullableId,
  senderIdentityId: nullableId,
  audience: audience.nullable(),
  audiencePolicy: z.enum(["SNAPSHOT", "DYNAMIC"]),
  maxRecipients: z.number().int().min(1).max(10_000_000).nullable(),
  budgetCredits: z.number().int().min(0).max(1_000_000_000_000).nullable(),
  scheduledAt: z.iso.datetime({ offset: true }).nullable(),
  scheduleTimezone: z.string().min(1).max(64).regex(/^[A-Za-z0-9_+/-]+$/).refine(validTimeZone).nullable(),
  // P3 WP-3O (WP-3E's proposal §4.1): the schedule model the composer edits. A recurring schedule (the
  // documented RRULE subset) replaces scheduledAt; late sending is opt-in up to 24 h (Q8); quiet hours keep
  // the B10 meaning (workspace zone unless given). The version hash already covers all three.
  recurrence: recurrenceSchema.nullable(),
  missedRunPolicy: missedRunPolicySchema.nullable(),
  // Not nullable: the column is NOT NULL (default 21:00-09:00 on); { enabled: false } turns it off.
  quietHours: quietHoursSchema,
  // P3-Q7: open/click tracking on by default for marketing; the author may turn it off per campaign.
  trackingMode: z.enum(["ON", "OFF"]),
  utmDefaults: utm,
  // The consent purpose the campaign sends under (CommunicationConsentPurpose.key); default: the workspace's
  // first active marketing purpose, chosen when the audience is frozen.
  purposeKey: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/).nullable(),
  abTest: abTest.nullable(),
};

export const createCampaignSchema = z.object(contentFields).partial().extend({
  name: z.string().trim().min(1).max(200),
  // Only MARKETING in WP-3A; another category needs the category-override action (§6.15, later WP).
  category: z.literal("MARKETING").optional(),
}).strict();

export const updateCampaignSchema = z.object(contentFields).partial().extend({
  expectedLockVersion: z.number().int().min(0),
  name: z.string().trim().min(1).max(200).optional(),
}).strict();

export const transitionSchema = z.object({
  action: z.enum(CAMPAIGN_USER_ACTIONS),
  expectedLockVersion: z.number().int().min(0),
  reason: z.string().trim().max(1000).optional(),
  requestApproval: z.boolean().optional(),
}).strict();

export const cancelSchema = z.object({
  expectedLockVersion: z.number().int().min(0),
  reason: z.string().trim().max(1000).optional(),
}).strict();

export type CreateCampaignInput = z.infer<typeof createCampaignSchema>;
export type UpdateCampaignInput = z.infer<typeof updateCampaignSchema>;
export type TransitionInput = z.infer<typeof transitionSchema>;
export type CampaignAudienceInput = z.infer<typeof audience>;
export type CampaignAbTestInput = z.infer<typeof abTest>;

// WP-3I person-facing follow-ups.
export const abWinnerSchema = z.discriminatedUnion("action", [
  // early: pick before the predeclared window has ended (recorded; the results may still change).
  z.object({ action: z.literal("select"), variantKey: z.enum(AB_VARIANT_KEYS), early: z.boolean().optional(), reason: z.string().trim().max(1000).optional() }).strict(),
  // Send nothing more: the held recipients are not sent anything.
  z.object({ action: z.literal("skip"), reason: z.string().trim().max(1000).optional() }).strict(),
]);

export const resendSchema = z.object({
  basis: z.enum(["NOT_OPENED", "NOT_CLICKED"]),
  // Defaults to the earliest allowed time (the family's latest send + 24 hours).
  sendAt: z.iso.datetime({ offset: true }).optional(),
  // The person must have been shown that "not opened" is unreliable (P3-Q11).
  acknowledgeCaveat: z.boolean(),
}).strict();

export const runCancelSchema = z.object({ reason: z.string().trim().max(1000).optional() }).strict();
