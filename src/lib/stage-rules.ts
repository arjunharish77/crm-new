// Rules an admin sets on a stage of an opportunity type (old checklist #232, 27 Dec 2026): the fields to
// fill in before an opportunity can move there, the reasons to choose from when it is won or lost, and
// how long it should stay. A stage without rules works as before. Pure, shared by the server (lib/server/
// stage-rules.ts, which enforces them) and the screens.
//
// Stored in "StageDefinition".rules (migration 0217). A custom field is named "custom:<key>".

export type StageRules = { required: string[]; reasons: string[]; days: number | null };
export type StageRuleKind = "OPEN" | "WON" | "LOST";

export const NO_STAGE_RULES: StageRules = { required: [], reasons: [], days: null };
export const STAGE_REASON_MAX_LENGTH = 80;
export const STAGE_REASONS_MAX = 30;
export const STAGE_REQUIRED_MAX = 20;
export const STAGE_DAYS_MAX = 365;

/** The built-in fields a stage can ask for. The title is always there, and the priority always has a value. */
export const STAGE_STANDARD_FIELDS = [
  { key: "amount", label: "Amount", type: "NUMBER" },
  { key: "expectedCloseDate", label: "Expected close date", type: "DATE" },
] as const;

const CUSTOM = "custom:";
export const customStageField = (key: string) => `${CUSTOM}${key}`;
export const customKeyOf = (field: string) => (field.startsWith(CUSTOM) ? field.slice(CUSTOM.length) : null);

const DAY = 24 * 60 * 60 * 1000;
const tidy = (value: unknown) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "");
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const texts = (value: unknown) => (Array.isArray(value) ? value.map(tidy).filter(Boolean) : []);

/** The saved rules, whatever is in the column. */
export function readStageRules(value: unknown): StageRules {
  const saved = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const days = Number(saved.days);
  return {
    required: [...new Set(texts(saved.required))],
    reasons: texts(saved.reasons),
    days: saved.days !== null && saved.days !== "" && Number.isInteger(days) && days >= 1 && days <= STAGE_DAYS_MAX ? days : null,
  };
}

/** An admin's rules that can't be saved; the message says what to change. */
export class StageRulesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StageRulesError";
  }
}

/** What an admin sent, ready to save. `customKeys`: the custom fields opportunities of this type have. */
export function cleanStageRules(input: unknown, kind: StageRuleKind, customKeys: Iterable<string>): StageRules {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new StageRulesError("The stage's rules couldn't be read.");
  const given = input as Record<string, unknown>;
  const known = new Set<string>([...STAGE_STANDARD_FIELDS.map((field) => field.key), ...[...customKeys].map(customStageField)]);
  // A field deleted since the rule was made is left out, so the stage can still be saved.
  const required = [...new Set(texts(given.required))].filter((field) => known.has(field));
  if (required.length > STAGE_REQUIRED_MAX) throw new StageRulesError(`Ask for at most ${STAGE_REQUIRED_MAX} fields.`);

  const reasons: string[] = [];
  if (kind !== "OPEN") {
    for (const reason of texts(given.reasons)) {
      if (reason.length > STAGE_REASON_MAX_LENGTH) throw new StageRulesError(`Use ${STAGE_REASON_MAX_LENGTH} characters or fewer for each reason.`);
      if (!reasons.some((other) => same(other, reason))) reasons.push(reason);
    }
    if (reasons.length > STAGE_REASONS_MAX) throw new StageRulesError(`Use at most ${STAGE_REASONS_MAX} reasons.`);
  }

  let days: number | null = null;
  if (kind === "OPEN" && given.days !== undefined && given.days !== null && given.days !== "") {
    days = Number(given.days);
    if (!Number.isInteger(days) || days < 1 || days > STAGE_DAYS_MAX) throw new StageRulesError(`Enter a whole number of days from 1 to ${STAGE_DAYS_MAX}, or leave it empty.`);
  }
  return { required, reasons, days };
}

/** Whether a field still has to be filled in. A checkbox counts once it is ticked. */
export function stageFieldMissing(type: string, value: unknown): boolean {
  if (/^(CHECKBOX|BOOLEAN)$/i.test(type)) return value !== true && value !== "true";
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === "string" && value.trim() === "";
}

/** The reason as it is written in the stage's list; null when it isn't one of them. */
export function matchStageReason(reasons: string[], given: unknown): string | null {
  const text = tidy(given);
  return text ? reasons.find((reason) => same(reason, text)) ?? null : null;
}

export type StageTime = { days: number; limit: number | null; over: number };

/** Full days in the stage, and how many over its limit (0 when it isn't). SQL twin: STAGE_OVERDUE_SQL. */
export function stageTime(since: string | Date | null | undefined, limit: number | null | undefined, now: Date = new Date()): StageTime | null {
  const start = since ? new Date(since).getTime() : NaN;
  if (!Number.isFinite(start)) return null;
  const days = Math.max(0, Math.floor((now.getTime() - start) / DAY));
  return { days, limit: limit ?? null, over: limit ? Math.max(0, days - limit) : 0 };
}

/** For the "over its stage's time limit" filter of lists and views. */
export const STAGE_OVERDUE_OPTIONS = [{ label: "Yes", value: "YES" }, { label: "No", value: "NO" }];

export const dayCount = (days: number) => `${days} ${days === 1 ? "day" : "days"}`;
