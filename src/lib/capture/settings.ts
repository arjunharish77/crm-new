import { z } from "zod";
import { FIELD_RULES, isEmptyValue, sameValue, type FieldRules } from "@/lib/capture/rules";

// The settings of capture: "CaptureSetting".settings, one per workspace. Client-safe.

export const ON_MATCH = ["UPDATE", "REOPEN", "NEW"] as const;
export type OnMatch = (typeof ON_MATCH)[number];
export const ON_MATCH_LABELS: Record<OnMatch, string> = { UPDATE: "Update it", REOPEN: "Update it and reopen it when it is closed", NEW: "Create a new one" };
export const ANSWERS = ["UPDATED", "EXISTS", "EXISTS_ERROR"] as const;
export type CaptureAnswer = (typeof ANSWERS)[number];
export const ANSWER_LABELS: Record<CaptureAnswer, string> = { UPDATED: "“Lead updated”", EXISTS: "“Lead already exists”, as a success", EXISTS_ERROR: "“Lead already exists”, as an error (409)" };

const fieldName = z.string().min(1).max(110);
const fieldRules = z.record(fieldName, z.enum(FIELD_RULES)).refine((rules) => Object.keys(rules).length <= 500, "Too many fields");
export const opportunityMatch = z.object({
  /** On top of the same lead and the same type: fields that must be alike. */
  fields: z.array(fieldName).max(5).default([]),
  won: z.boolean().default(false), lost: z.boolean().default(false),
  days: z.number().int().min(1).max(3650).nullable().default(null),
  onMatch: z.enum(ON_MATCH).default("UPDATE"),
  reopenStageId: z.string().max(100).nullable().default(null),
}).strict();
export type OpportunityMatch = z.infer<typeof opportunityMatch>;
export const FIRST_MATCH: OpportunityMatch = { fields: [], won: false, lost: false, days: null, onMatch: "UPDATE", reopenStageId: null };

export const captureSettings = z.object({
  lead: z.object({ rules: fieldRules.default({}) }).strict().default({ rules: {} }),
  opportunity: z.record(z.string().max(100), z.object({ rules: fieldRules.default({}), match: opportunityMatch.default(FIRST_MATCH) }).strict()).default({}),
  answer: z.enum(ANSWERS).default("UPDATED"),
  /** Per connection: "API:<key id>", "APP:<app id>", "WEBHOOK". */
  answers: z.record(z.string().max(150), z.enum(ANSWERS)).default({}),
  tellOwner: z.boolean().default(true),
}).strict();
export type CaptureSettings = z.infer<typeof captureSettings>;
export const FIRST_SETTINGS: CaptureSettings = captureSettings.parse({});

/** What is stored, or the rules at the start where it can't be read. */
export function readCaptureSettings(stored: unknown): CaptureSettings {
  const parsed = captureSettings.safeParse(stored ?? {});
  return parsed.success ? parsed.data : FIRST_SETTINGS;
}
export const typeSettings = (settings: CaptureSettings, typeId: string): { rules: FieldRules; match: OpportunityMatch } => settings.opportunity[typeId] ?? { rules: {}, match: FIRST_MATCH };
export const answerFor = (settings: CaptureSettings, connection: string | null | undefined): CaptureAnswer => (connection ? settings.answers[connection] : undefined) ?? settings.answer;

export type MatchCandidate = { id: string; isWon: boolean; isClosed: boolean; createdAt: Date | string; values: Record<string, unknown> };
/**
 * The opportunity a push is about: the newest of the lead's opportunities of this type that the type's settings let
 * count. A field that is empty on one side says nothing, so it doesn't stand in the way.
 */
export function findSameOpportunity<T extends MatchCandidate>(candidates: T[], incoming: Record<string, unknown>, match: OpportunityMatch, now: Date = new Date()): T | null {
  const since = match.days ? now.getTime() - match.days * 24 * 60 * 60 * 1000 : null;
  const fits = candidates.filter((candidate) => {
    if (candidate.isWon ? !match.won : candidate.isClosed ? !match.lost : false) return false;
    if (since !== null && new Date(candidate.createdAt).getTime() < since) return false;
    return match.fields.every((field) => isEmptyValue(incoming[field]) || isEmptyValue(candidate.values[field]) || sameValue(field, candidate.values[field], incoming[field]));
  });
  // An open one before a closed one, then the newest.
  return fits.sort((a, b) => Number(a.isClosed || a.isWon) - Number(b.isClosed || b.isWon) || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0] ?? null;
}
