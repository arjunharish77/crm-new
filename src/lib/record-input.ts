import { z } from "zod";
import { cleanLine, cutLine, visibleLength } from "@/lib/clean-text";
import { emailAddress } from "@/lib/email-address";
import { MOST_NAME, MOST_WORDS } from "@/lib/lead-limits";
import { readTypedDate } from "@/lib/typed-date";
import { UserError } from "@/lib/user-error";

// CQ-04 and INT-14 (audit of January 2027): what a lead, an opportunity, an activity, a task, a case and a note may be
// sent, in one place for the screens, /api/v1, the import and the AI apps. Nothing of the server is imported here.
//
// The schemas check type, length and shape of the standard fields. Custom fields keep the workspace's own rules
// (lib/field-rules.ts) and a phone number its own (lib/phone.ts). A key that isn't named here goes through as it came:
// what reads it decides. An update has only the keys it was sent, and a value the record already has is never refused.

// --- A lead's own values ---

export { MOST_NAME, MOST_WORDS };
/** With every sign and joiner: what the index over names can hold in any script. */
const MOST_NAME_IN_ALL = 600;
const LEAD_TEXTS = ["name", "email", "company", "source"] as const;
export type LeadText = (typeof LEAD_TEXTS)[number];
const SAID: Record<LeadText, string> = { name: "The name", email: "The email", company: "The company", source: "The source" };

const MOST_LOOKED_AT = 20_000;
const isBlank = (value: unknown) => value === undefined || value === null || (typeof value === "string" && !value.trim());
const tooLong = (field: LeadText, text: string) => (field === "name" ? visibleLength(text) > MOST_NAME || [...text].length > MOST_NAME_IN_ALL : [...text].length > MOST_WORDS);

/** One value as it is stored, or the sentence for the person who typed it. */
function leadText(field: LeadText, value: unknown): { value: string | null } | { problem: string } {
  if (!isBlank(value) && !["string", "number", "boolean"].includes(typeof value)) return { problem: `${SAID[field]} must be text.` };
  // Far beyond any limit: refused without a closer look.
  if (typeof value === "string" && value.length > MOST_LOOKED_AT) return { problem: `${SAID[field]} is too long.` };
  const text = isBlank(value) ? "" : cleanLine(String(value));
  if (field === "name") {
    if (!visibleLength(text)) return { problem: "Lead name is required." };
    return tooLong(field, text) ? { problem: `The name can have at most ${MOST_NAME} characters.` } : { value: text };
  }
  if (!text) return { value: null };
  if (field === "email") {
    const email = emailAddress(text);
    return email ? { value: email } : { problem: "This isn't a valid email address. Correct it, or leave the email empty." };
  }
  return tooLong(field, text) ? { problem: `${SAID[field]} can have at most ${MOST_WORDS} characters.` } : { value: text };
}

/**
 * Name, email, company and source as they are stored, where somebody can correct them: a UserError names each field that
 * is wrong. `current`: the lead as it is. What it already holds is kept as it is, so that an old lead with a wrong email
 * can still be saved by a screen that sends everything back.
 */
export function checkLeadValues<T extends Record<string, unknown>>(payload: T, current?: Record<string, unknown> | null): T & Partial<Record<LeadText, any>> {
  const next: Record<string, unknown> = { ...payload }, problems: Record<string, string> = {};
  for (const field of LEAD_TEXTS) {
    if (payload[field] === undefined) continue;
    if (current && !isBlank(current[field]) && String(payload[field] ?? "").trim() === String(current[field]).trim()) { next[field] = current[field]; continue; }
    const read = leadText(field, payload[field]);
    if ("problem" in read) problems[field] = read.problem; else next[field] = read.value;
  }
  if (Object.keys(problems).length) throw new UserError("LEAD_INPUT_INVALID", Object.values(problems).join(" "), 400, problems);
  return next as T;
}

/** The database's own guard (migration 0238), far wider than the limits here, for a write that didn't pass them. */
export const TOO_LONG_FOR_LEAD = "One of this lead's details is too long. Shorten it and save again.";
export const isTooLongForLead = (error: unknown) => (error as { code?: unknown } | null)?.code === "23514" && String((error as Error).message).includes("Lead_lengths_check");

/** What was sent in a field and couldn't be kept as it was: a wrong email is left out, a text that is too long is shortened. */
export type LeftOut = { field: LeadText; sent: string };
/**
 * The same for a lead that arrives by itself, with nobody there to correct it (owner, 1 Jan 2027): it is never lost for
 * one of these. `left` goes on the lead's timeline and into the sender's answer (lib/capture/left-out.ts).
 */
export function tidySentLead(lead: Record<string, unknown>): { values: Partial<Record<LeadText, string | null>>; left: LeftOut[] } {
  const values: Partial<Record<LeadText, string | null>> = {}, left: LeftOut[] = [];
  for (const field of LEAD_TEXTS) {
    if (lead[field] === undefined) continue;
    const text = isBlank(lead[field]) ? "" : cleanLine(String(lead[field]));
    const email = field === "email" && text ? emailAddress(text) : null;
    if (field === "email") values.email = email;
    else values[field] = (tooLong(field, text) ? cutLine(text, field === "name" ? MOST_NAME : MOST_WORDS, field === "name" ? MOST_NAME_IN_ALL : MOST_WORDS) : text) || null;
    if (field === "email" ? !!text && !email : tooLong(field, text)) left.push({ field, sent: text });
  }
  return { values, left };
}

// --- The shape of each record ---

export const MOST_TITLE = 250;
const TITLE = MOST_TITLE, LINE = 500, LONG = 100_000;
/** A number or a yes/no where text belongs has always been saved as its text. */
const asText = (value: unknown) => (typeof value === "number" || typeof value === "boolean" ? String(value) : value);
const text = (most: number) => z.preprocess(asText, z.string().max(most).nullable()).optional();
const required = (sentence: string, most: number) => z.preprocess(asText, z.string({ error: (issue) => (issue.input === undefined || issue.input === null ? sentence : undefined) }).max(most).refine((value) => !!value.trim(), sentence));
/** Sent, it can't be emptied; not sent, it stays. */
const kept = (sentence: string, most: number) => required(sentence, most).optional();
const id = z.string().max(200).nullable().optional();
const aDay = (value: string) => !value.trim() || readTypedDate(value) !== null;
const when = z.string().max(80).refine(aDay, "Write the date like 05/01/2027 or 2027-01-05.").nullable().optional();
const fieldValues = z.record(z.string(), z.unknown()).nullable().optional();
/** The column holds 13 digits before the point. */
const MOST_AMOUNT = 1e13;
const numeric = (value: unknown) => (typeof value === "string" && !value.trim() ? null : value);
const AMOUNT = "Write the amount as a number, like 50000.";
const amount = (least: number) => z.preprocess(numeric, z.union([z.number(), z.string()], { error: AMOUNT }).refine((value) => { const number = Number(value); return Number.isFinite(number) && number >= least && number < MOST_AMOUNT; }, AMOUNT).nullable()).optional();

const leadShape = { phone: text(200), status: text(200), ownerId: id, customFields: fieldValues };
const leadRule = (field: LeadText) => z.unknown().superRefine((value, context) => {
  const read = value === undefined && field !== "name" ? null : leadText(field, value);
  if (read && "problem" in read) context.addIssue({ code: "custom", message: read.problem });
});
/** A new lead, typed by a person. Cleaned where it is written (checkLeadValues), as every other lead. */
export const leadCreate = z.looseObject({ name: leadRule("name"), email: leadRule("email").optional(), company: leadRule("company").optional(), source: leadRule("source").optional(), ...leadShape });
/** Only the shape: whether a value is right depends on the one the lead has (checkLeadValues). */
export const leadUpdate = z.looseObject({ name: kept("Lead name is required.", 20_000), email: text(20_000), company: text(20_000), source: text(20_000), ...leadShape });

const NEEDS = "Title, lead, and opportunity type are required.";
const opportunityShape = { stageId: id, priority: text(50), ownerId: id, customFields: fieldValues, expectedCloseDate: z.preprocess(numeric, when), stageChangeNote: text(LONG), stageChangeReason: text(LONG) };
export const opportunityCreate = z.looseObject({ title: required(NEEDS, TITLE), leadId: required(NEEDS, 200), opportunityTypeId: required(NEEDS, 200), amount: amount(0), ...opportunityShape });
export const opportunityUpdate = z.looseObject({ title: text(20_000), leadId: id, opportunityTypeId: z.string().min(1).max(200).optional(), amount: amount(-MOST_AMOUNT), ...opportunityShape });
/** The title and amount of an opportunity that is there: only what changes is checked. */
export function checkOpportunityValues(payload: Record<string, unknown>, current: Record<string, unknown>) {
  const problems: Record<string, string> = {};
  if (payload.title !== undefined && payload.title !== current.title) {
    const title = String(payload.title ?? "").trim();
    if (!title) problems.title = "The opportunity needs a title.";
    else if (title.length > TITLE) problems.title = `The title can have at most ${TITLE} characters.`;
  }
  if (payload.amount !== undefined && payload.amount !== null && Number(payload.amount) < 0 && Number(payload.amount) !== Number(current.amount)) problems.amount = AMOUNT;
  if (Object.keys(problems).length) throw new UserError("OPPORTUNITY_INPUT_INVALID", Object.values(problems).join(" "), 400, problems);
}

const activityShape = { leadId: id, opportunityId: id, outcome: text(5_000), notes: text(LONG), dueAt: when, customFields: fieldValues };
export const activityCreate = z.looseObject({ typeId: required("Activity type is required.", 200), ...activityShape });
export const activityUpdate = z.looseObject({ typeId: id, ...activityShape, completedAt: when, slaTarget: when, slaStatus: text(50) });

const TASK_STATUS = z.enum(["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED"]), TASK_PRIORITY = z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]);
const taskShape = {
  description: text(LONG), ownerId: id, queueId: id, leadId: id, opportunityId: id, activityId: id, parentTaskId: id, seriesId: id,
  dueAt: when, reminderAt: when, recurrenceRule: fieldValues, metadata: fieldValues, completionNote: text(LONG), escalateToUserId: id,
  escalateAfterMinutes: z.union([z.number(), z.string().max(20)], { error: "Write the minutes as a number." }).nullable().optional(),
};
export const taskCreate = z.looseObject({ title: required("Task title is required.", LINE), status: TASK_STATUS.nullable().optional(), priority: TASK_PRIORITY.nullable().optional(), requireCompletionNote: z.boolean().nullable().optional(), ...taskShape });
export const taskUpdate = z.looseObject({ title: kept("Task title is required.", LINE), status: TASK_STATUS.optional(), priority: TASK_PRIORITY.optional(), requireCompletionNote: z.boolean().optional(), ...taskShape });

const caseShape = { description: text(LONG), resolutionNotes: text(LONG), typeId: id, priorityId: id, statusId: id, queueId: id, ownerId: id, relatedLeadId: id, relatedOpportunityId: id, relatedPartnerId: id, requesterName: text(LINE), requesterEmail: text(LINE), requesterPhone: text(200) };
export const caseCreate = z.looseObject({ subject: required("Case subject is required.", LINE), ...caseShape }).superRefine((value, context) => {
  // One that comes along from the case's own lead can't be corrected in the case's window.
  if (!isBlank(value.requesterEmail) && !value.relatedLeadId && !value.relatedOpportunityId && !emailAddress(value.requesterEmail)) context.addIssue({ code: "custom", path: ["requesterEmail"], message: "This isn't a valid email address. Correct it, or leave the email empty." });
});
export const caseUpdate = z.looseObject({ subject: kept("Case subject is required.", LINE), ...caseShape });

const content = z.string().trim().min(1, "Write something first.").max(LONG);
const mentions = z.array(z.string().max(200)).max(1000).nullable().optional();
export const noteCreate = z.looseObject({ entityType: z.string().min(1).max(50), entityId: z.string().min(1).max(200), content, mentions });
export const noteUpdate = z.looseObject({ content, mentions });
