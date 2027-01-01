import { createHash, randomUUID } from "node:crypto";
import type { ChangeSource } from "@/lib/change-source";
import { cleanSource } from "@/lib/change-source";
import { query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { duplicateFieldSql } from "@/lib/lead-identity";
import { phoneKey } from "@/lib/phone";
import type { CountryCode } from "@/lib/phone-formats";
import { FieldRuleError, type NewOptions } from "@/lib/field-rules";
import { changedSomething, customCaptureField, customCaptureKey, FIRST_CAPTURE, leftAsWas, newFields, planUpdate, REPEAT_CAPTURE, type CapturedField, type FieldRules } from "@/lib/capture/rules";
import { storableJson } from "@/lib/capture/values";
import { leftOutLines } from "@/lib/capture/left-out";
import { tidySentLead, type LeftOut } from "@/lib/record-input";
import { findSameOpportunity, typeSettings, type CaptureSettings } from "@/lib/capture/settings";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { fieldRuleModeFor } from "@/lib/server/field-rules";
import type { FlagIntake } from "@/lib/server/contact-flag-intake";
import { ensureSystemActivityType, getObjectId as activityObjectId, type SystemActivityKey } from "@/lib/repositories/activities-postgres";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { loadCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { findFormDuplicateLead } from "@/lib/repositories/forms-postgres";
import { createLeadForTenant, getLeadForCapture, updateLeadForTenant } from "@/lib/repositories/leads-postgres";
import { createOpportunityForTenant, getOpportunityForCapture, listOpportunityTypesForTenant, updateOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import { resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";
import { backgroundStep } from "@/lib/server/background-step";
import { cleanLead, cleanOpportunity, incomingToNew } from "@/lib/server/capture/incoming";
import { loadCaptureSettings } from "@/lib/server/capture/settings";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { distributeRecord } from "@/lib/server/distribution-engine";
import { addNewOptions } from "@/lib/server/new-options";
import { createUserNotification } from "@/lib/server/notifications";
import { entryAuditMark } from "@/lib/server/entry-origin";

// The one step every push of a lead or opportunity goes through (docs/crm/LEAD_SOURCES_PLAN.md): find the person, make
// the lead or update it by the workspace's field rules, the same for an opportunity, and note both on the timeline. All
// of it in the caller's transaction, or in one of its own (runCapture).

export type CaptureWay = "API" | "WEBHOOK" | "FORM" | "PORTAL" | "WHATSAPP" | "VOICE_BOT" | "AI_APP" | "APP" | "META" | "GOOGLE_ADS" | "AGENCY";
/** Whoever the CRM's records are written under; `changeSource` says what really did it. */
export type CaptureActor = { id: string; tenantId: string; changeSource?: ChangeSource | null; /** From outside: dropdowns may take its new values (lib/server/new-options.ts). */ newOptions?: NewOptions; role?: unknown; permissionTemplates?: unknown[] | null; [key: string]: unknown };
export type CaptureOrigin = {
  way: CaptureWay;
  sourceId?: string | null; externalId?: string | null;
  /** The campaign, ad or page. Never anything about the person. */
  campaign?: Record<string, string> | null;
  /** The rules of this source, before the workspace's. */
  own?: { lead?: FieldRules; opportunity?: FieldRules };
  /** Typed by anybody and not proven to be theirs: never put on a lead that is there, not even where it has none. */
  unproven?: readonly string[];
  /** Nobody is there to correct a value: a wrong one is left out instead of refusing everything. */
  lenient?: boolean;
  /** A dependent dropdown answered without the one it depends on is saved on a new opportunity too (forms and portals). */
  childAlone?: boolean;
};

export type LeadCapture = {
  result: "CREATED" | "UPDATED" | "UNCHANGED"; leadId: string; fields: CapturedField[]; matchedBy: string | null; ownerId: string | null;
  /** As the actor may see it; after the commit of a new lead, with the owner it was given. Null when it isn't theirs to open. */
  lead: Record<string, any> | null;
  /** What was sent and couldn't be kept as it was: a line each on the timeline (`recordCapture`), and a warning in the answer. */
  left?: LeftOut[];
};
export type OpportunityCapture = { result: "CREATED" | "UPDATED" | "REOPENED" | "UNCHANGED"; opportunityId: string; typeId: string; fields: CapturedField[]; opportunity: Record<string, any> | null };

/** Asked inside the transaction, so on its connection: with a second one, a full pool would wait for itself. */
export type MayOpen = (id: string, tx: Queryable) => Promise<boolean>;

const cut = (value: unknown, most: number) => String(value ?? "").trim().slice(0, most);
const phoneDigits = (phone: unknown, country?: CountryCode) => (typeof phone === "string" && phone ? (phoneKey(phone, country) ?? phone).replace(/\D/g, "") : "");
/** What a push is found by in a privacy delete when it made no lead. `country`: for a number as somebody typed it; a stored one has its own. */
export const personKeys = (person: { email?: unknown; phone?: unknown }, country?: CountryCode): string[] => {
  const email = cut(person.email, 254).toLowerCase(), phone = phoneDigits(person.phone, country);
  return [...(email ? [`email:${email}`] : []), ...(phone.length > 5 ? [`phone:${phone}`] : [])];
};

/** One person at a time: two pushes of somebody new at once make one lead. In a fixed order, so that two never wait for each other. */
export async function lockPerson(tx: Queryable, tenantId: string, person: { email?: unknown; phone?: unknown }) {
  for (const key of personKeys(person).sort()) await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`capture:${tenantId}:${key}`]);
}

const lockLead = (tx: Queryable, tenantId: string, leadId: string) => tx.query(`select id from "Lead" where "tenantId" = $1 and id = $2 for no key update`, [tenantId, leadId]);

/** Runs `work` so that a refusal undoes only what it did. */
async function inSavepoint<T>(tx: Queryable, work: () => Promise<T>): Promise<T> {
  await tx.query("savepoint capture_step");
  try {
    const result = await work();
    await tx.query("release savepoint capture_step");
    return result;
  } catch (error) {
    await tx.query("rollback to savepoint capture_step");
    await tx.query("release savepoint capture_step");
    throw error;
  }
}
export const blockedBy = (error: unknown) => (error instanceof Error && error.message.startsWith("DUPLICATE_RULE_BLOCK:") ? error.message.slice("DUPLICATE_RULE_BLOCK:".length).trim() : null);

/**
 * The lead this person is already: by the workspace's duplicate rules, as for a form; without any, by email, else by
 * phone, also when the email that came along is new.
 */
export async function findLead(tenantId: string, candidate: Record<string, unknown>, tx: Queryable, canOpenLead?: MayOpen): Promise<{ id: string; matchedBy: string; blocking: boolean } | null> {
  const found = await findFormDuplicateLead(tenantId, candidate, tx, canOpenLead);
  if (found) return found;
  const digits = phoneDigits(candidate.phone);
  if (!candidate.email || !digits) return null;
  if (await queryOne(`select id from "DuplicateRule" where "tenantId" = $1 and entity = 'Lead' and enabled limit 1`, [tenantId], tx)) return null;
  const row = await queryOne<{ id: string }>(
    `select t.id from "Lead" t where t."tenantId" = $1 and t."mergedIntoId" is null and t."deletedAt" is null and t."phoneReviewReason" is null and ${duplicateFieldSql("phone")} = $2 order by t."createdAt" asc limit 1`, [tenantId, digits], tx);
  return row && (!canOpenLead || (await canOpenLead(row.id, tx))) ? { id: row.id, matchedBy: "phone", blocking: false } : null;
}

const closedFields = (actor: CaptureActor, module: "leads" | "opportunities", typeId?: string) =>
  new Set(Object.entries(fieldPermissionMap(actor as never, module, typeId)).filter(([, access]) => access !== "editable").flatMap(([key]) => [key, customCaptureField(key)]));

function payloadOf(patch: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {}, customFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    const custom = customCaptureKey(key);
    if (custom) customFields[custom] = value; else payload[key] = value;
  }
  if (Object.keys(customFields).length) payload.customFields = customFields;
  return payload;
}
const without = (patch: Record<string, unknown>, keys: ReadonlySet<string>) => Object.fromEntries(Object.entries(patch).filter(([key]) => !keys.has(key)));

/**
 * Writes the planned changes. What a duplicate rule or one of the workspace's field rules refuses is left as it was, and
 * said so, instead of losing the rest.
 */
async function writePlan<T>(tx: Queryable, unit: CreateUnitOfWork, plan: { patch: Record<string, unknown>; fields: CapturedField[] }, always: boolean, write: (payload: Record<string, unknown>) => Promise<T>): Promise<{ fields: CapturedField[]; saved: T | null; refused: string | null }> {
  let { patch, fields } = plan, refused: string | null = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (!Object.keys(patch).length && !always) return { fields, saved: null, refused };
    const hooks = unit.afterCommit.length;
    try {
      return { fields, saved: await inSavepoint(tx, () => write(payloadOf(patch))), refused };
    } catch (error) {
      unit.afterCommit.length = hooks;
      const rule = blockedBy(error);
      let keys: Set<string>;
      if (rule !== null) { keys = new Set(Object.keys(patch).filter((key) => !customCaptureKey(key))); refused = `the duplicate rule “${rule}”`; }
      else if (error instanceof FieldRuleError) keys = new Set(Object.keys(error.fieldErrors).flatMap((key) => [key, customCaptureField(key)]));
      else throw error;
      // The new stage asks for something this push doesn't have: it stays in its stage, and the rest is saved.
      if (rule === null && "stageId" in patch && !Object.keys(patch).some((key) => keys.has(key))) keys = new Set(["stageId"]);
      const rest = without(patch, keys);
      // Refused for something that isn't in this push: nothing left to leave out.
      if (Object.keys(rest).length === Object.keys(patch).length) throw error;
      fields = leftAsWas(fields, keys);
      patch = rest;
    }
  }
  return { fields: leftAsWas(fields), saved: null, refused };
}

export type LeadCaptureInput = {
  actor: CaptureActor; origin: CaptureOrigin; settings: CaptureSettings; unit: CreateUnitOfWork;
  lead: Record<string, unknown>;
  contactFlags?: FlagIntake;
  /** For a new lead: the person who made it owns it, or this owner; else the assignment rules decide. */
  creatorOwns?: boolean; ownerId?: string | null;
  /** A lead they may not open is noted and told to its owner, never changed or shown. */
  canOpenLead?: MayOpen;
  /** Named when it has no name of its own. */
  standInName?: string;
  /** What this same sender put there before (`saidBefore`): theirs to take back. */
  said?: ReadonlyMap<string, unknown>;
};

export async function captureLead(input: LeadCaptureInput): Promise<LeadCapture> {
  const { actor, origin, unit, settings } = input, { tenantId } = actor, tx = unit.tx;
  const lenient = !!origin.lenient;
  const cleaned = await cleanLead(tenantId, input.lead, { lenient, mode: fieldRuleModeFor(actor as never, "leads") }, tx);
  await lockPerson(tx, tenantId, cleaned.payload);
  const name = tidySentLead({ name: cleaned.payload.name || cleaned.payload.email || cleaned.payload.phone || input.standInName }).values.name || "New lead";
  const status = cleaned.payload.status ?? (await resolveLeadStatusForWrite(tenantId, null, null, tx));
  const found = await findLead(tenantId, { ...cleaned.payload, name, status }, tx);

  if (!found) {
    const at = unit.afterCommit.length;
    // As the sender wrote it, where it is checked again on saving; without the wrong values where nobody can correct them.
    const { email = null, company = null, source = null } = cleaned.payload;
    const { ownerId: _owner, ...given } = lenient ? cleaned.payload : { ...input.lead, email, company, source };
    const named = closedFields(actor, "leads").has("ownerId") ? null : (cleaned.payload.ownerId as string | undefined);
    const lead = await createLeadForTenant(actor as never, { ...given, name }, null, unit, { contactFlags: input.contactFlags, creatorOwns: input.creatorOwns, ownerId: input.ownerId ?? named ?? null });
    const capture: LeadCapture = { result: "CREATED", leadId: lead.id, fields: newFields(lenient ? incomingToNew(cleaned) : cleaned.incoming), matchedBy: null, ownerId: null, lead, left: cleaned.left };
    const finish = unit.afterCommit[at];
    unit.afterCommit[at] = async () => { capture.lead = (await finish()) as Record<string, any>; capture.ownerId = capture.lead?.ownerId ?? null; };
    return capture;
  }
  return updateKnownLead({ ...input, leadId: found.id, matchedBy: found.matchedBy, cleaned });
}

type Cleaned = Awaited<ReturnType<typeof cleanLead>>;
/** The rules on a lead that is there. */
export async function updateKnownLead(input: LeadCaptureInput & { leadId: string; matchedBy: string | null; cleaned: Cleaned }): Promise<LeadCapture> {
  const { actor, origin, unit, settings, leadId, cleaned } = input, { tenantId } = actor, tx = unit.tx;
  const row = await queryOne<Record<string, any>>(`select id, name, email, phone, company, source, status, "ownerId" from "Lead" where "tenantId" = $1 and id = $2 for no key update`, [tenantId, leadId], tx);
  if (!row) throw new Error("LEAD_NOT_FOUND");
  const theirs = !input.canOpenLead || (await input.canOpenLead(leadId, tx));
  if (!theirs) return { result: "UNCHANGED", leadId, fields: cleaned.incoming.map(({ key, label, value, invalid }) => ({ key, label, value, outcome: invalid ? "INVALID" : "KEPT" })), matchedBy: input.matchedBy, ownerId: row.ownerId ?? null, lead: null, left: cleaned.left };
  const custom = (await loadCustomFieldValues(tenantId, "LEAD", [leadId], tx)).get(leadId) ?? {};
  const current = { ...row, ...Object.fromEntries(Object.entries(custom).map(([key, value]) => [customCaptureField(key), value])) };
  const plan = planUpdate({ incoming: cleaned.incoming, current, rules: settings.lead.rules, own: origin.own?.lead, locked: new Set<string>(origin.unproven), closed: closedFields(actor, "leads"), said: input.said });
  const { fields, saved } = await writePlan(tx, unit, plan, !!input.contactFlags, (payload) => updateLeadForTenant(actor as never, leadId, payload, { contactFlags: input.contactFlags }, unit));
  const lead = saved ?? (await getLeadForCapture(actor as never, leadId, tx));
  return { result: changedSomething(fields) ? "UPDATED" : "UNCHANGED", leadId, fields, matchedBy: input.matchedBy, ownerId: (saved?.ownerId ?? row.ownerId ?? null) as string | null, lead, left: cleaned.left };
}

/**
 * The person came in again: whoever works on the lead is told, once a day, and a lead whose owner has left is shared out
 * again. Runs after the commit; a failure never undoes the capture.
 */
export function followUpRepeat(unit: CreateUnitOfWork, input: { actor: CaptureActor; origin: CaptureOrigin; settings: CaptureSettings; leadId: string; /** They are told another way. */ told?: boolean }) {
  const { actor, settings, leadId } = input, { tenantId } = actor;
  unit.afterCommit.push(() => backgroundStep("capture_repeat", async () => {
    const lead = await queryOne<Record<string, any>>(`select l.*, exists (select 1 from "User" u where u.id = l."ownerId" and u.status = 'ACTIVE' and u."deletedAt" is null) as "ownerActive" from "Lead" l where l."tenantId" = $1 and l.id = $2 and l."deletedAt" is null`, [tenantId, leadId]);
    if (!lead) return;
    let ownerId = lead.ownerActive ? (lead.ownerId as string) : null;
    if (!ownerId) ownerId = (await distributeRecord(actor as never, "LEAD", leadId, lead, undefined, { unlessTaken: true }).catch(() => null))?.assignedUserId ?? null;
    const byThemselves = ownerId === actor.id && (!actor.changeSource || ["USER", "AI_APP"].includes(actor.changeSource.kind));
    const { startFirstCall, startOf } = await import("@/lib/server/first-call/start");
    if (startOf(actor) === "NEW") await startFirstCall(tenantId, { start: "REPEAT", leadId });
    if (input.told || !settings.tellOwner || !ownerId || byThemselves) return;
    const day = new Date().toISOString().slice(0, 10), hash = createHash("sha256").update(`capture-repeat:${tenantId}:${leadId}:${ownerId}:${day}`).digest("hex");
    await createUserNotification({
      tenantId, userId: ownerId, category: "CAPTURES", deliveryId: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`,
      title: "A lead came in again", message: `One of your leads came in again through ${originWords(input.origin, actor.changeSource)}. Open it to see what they sent.`,
      data: { type: "LEAD_CAPTURED_AGAIN", entityType: "LEAD", entityId: leadId, link: `/dashboard/leads/${leadId}` },
    });
  }));
}

export type OpportunityCaptureInput = {
  actor: CaptureActor; origin: CaptureOrigin; settings: CaptureSettings; unit: CreateUnitOfWork;
  leadId: string; typeId: string; opportunity: Record<string, unknown>; creatorOwns?: boolean; ownerId?: string | null;
  /** No look for one that is there: the lead was made by this same push, or isn't proven to be the sender's own. */
  alwaysNew?: boolean;
  /** Never taken for the same one, for example because it belongs to another request. */
  skip?: ReadonlySet<string>;
  /** Where a new one starts. Says nothing about one that is there. */
  newStageId?: string | null;
  /** A title for a new one that came without. */
  standInTitle?: string;
  canOpenOpportunity?: MayOpen;
};

export async function captureOpportunity(input: OpportunityCaptureInput): Promise<OpportunityCapture> {
  const { actor, origin, settings, unit, leadId, typeId } = input, { tenantId } = actor, tx = unit.tx;
  await assertFeatureEnabled(tenantId, "opportunityEnabled", { isPlatformAdmin: actor.isPlatformAdmin === true }, tx);
  const type = (await listOpportunityTypesForTenant(actor as never, tx)).find((item) => item.id === typeId);
  if (!type || type.isActive === false) throw new Error("INVALID_OPPORTUNITY_REFERENCE");
  const stages = type.stages as Array<{ id: string; isClosed: boolean; isWon: boolean }>;
  const cleaned = await cleanOpportunity(tenantId, typeId, stages, input.opportunity, { lenient: !!origin.lenient, childAlone: origin.childAlone, mode: fieldRuleModeFor(actor as never, "opportunities", typeId) }, tx);
  const rules = typeSettings(settings, typeId);
  // One push of a lead's opportunities at a time. The lead always comes first and its opportunities after it, here and in
  // `updateOwnOpportunity`, so that two pushes never wait for each other.
  await lockLead(tx, tenantId, leadId);

  let same: { id: string; isClosed: boolean; isWon: boolean; row: Record<string, any>; values: Record<string, unknown> } | null = null;
  if (!input.alwaysNew && rules.match.onMatch !== "NEW") {
    // Locked before they are read, so that what is compared is what is there when it is written.
    await tx.query(`select id from "Opportunity" where "tenantId" = $1 and "leadId" = $2 and "opportunityTypeId" = $3 order by id for no key update`, [tenantId, leadId, typeId]);
    const rows = await query<Record<string, any>>(
      `select o.id, o.title, o.amount, o."expectedCloseDate", o.priority, o."stageId", o."createdAt", coalesce(s."isWon", false) as "isWon", coalesce(s."isClosed", false) as "isClosed"
         from "Opportunity" o left join "StageDefinition" s on s.id = o."stageId" and s."tenantId" = o."tenantId"
        where o."tenantId" = $1 and o."leadId" = $2 and o."opportunityTypeId" = $3 and o."deletedAt" is null and o."mergedIntoId" is null
        order by o."createdAt" desc limit 200`, [tenantId, leadId, typeId], tx);
    const custom = await loadCustomFieldValues(tenantId, "OPPORTUNITY", rows.map((row) => row.id), tx);
    const candidates = rows.filter((row) => !input.skip?.has(row.id)).map((row) => ({
      id: row.id as string, isWon: row.isWon as boolean, isClosed: row.isClosed as boolean, createdAt: row.createdAt as Date, row,
      values: { ...row, ...Object.fromEntries(Object.entries(custom.get(row.id) ?? {}).map(([key, value]) => [customCaptureField(key), value])) } as Record<string, unknown>,
    }));
    same = findSameOpportunity(candidates, Object.fromEntries(cleaned.incoming.filter((field) => !field.invalid).map((field) => [field.key, field.value])), rules.match);
  }

  if (!same) {
    const at = unit.afterCommit.length;
    const given = origin.lenient ? cleaned.payload : { ...input.opportunity, opportunityTypeId: typeId };
    const { ownerId: _owner, ...rest } = given as Record<string, unknown>;
    const opportunity = await createOpportunityForTenant(actor as never, { ...(input.newStageId ? { stageId: input.newStageId } : {}), ...rest, title: cut(cleaned.payload.title, 250) || input.standInTitle || type.name, amount: cleaned.payload.amount ?? null, expectedCloseDate: cleaned.payload.expectedCloseDate ?? null, leadId }, unit, { creatorOwns: input.creatorOwns, ownerId: input.ownerId ?? null, childAlone: origin.childAlone });
    const capture: OpportunityCapture = { result: "CREATED", opportunityId: opportunity.id, typeId, fields: newFields(incomingToNew(cleaned)), opportunity };
    const finish = unit.afterCommit[at];
    unit.afterCommit[at] = async () => { capture.opportunity = (await finish()) as Record<string, any>; };
    return capture;
  }

  const asKept = () => cleaned.incoming.map(({ key, label, value, invalid }): CapturedField => ({ key, label, value, outcome: invalid ? "INVALID" : "KEPT" }));
  if (input.canOpenOpportunity && !(await input.canOpenOpportunity(same.id, tx))) return { result: "UNCHANGED", opportunityId: same.id, typeId, fields: asKept(), opportunity: null };
  const closed = same.isClosed || same.isWon, reopen = closed && rules.match.onMatch === "REOPEN" ? stages.find((stage) => stage.id === rules.match.reopenStageId && !stage.isClosed && !stage.isWon) : undefined;
  const incoming = reopen ? cleaned.incoming.filter((field) => field.key !== "stageId") : cleaned.incoming;
  const plan = planUpdate({ incoming, current: same.values, rules: rules.rules, own: origin.own?.opportunity, locked: new Set(origin.unproven), closed: closedFields(actor, "opportunities", typeId) });
  let result: OpportunityCapture["result"] = "UNCHANGED", saved: Record<string, any> | null = null;
  if (reopen) {
    // Something that has to be paid or settled first may hold the move: the opportunity then stays closed.
    const hooks = unit.afterCommit.length;
    try {
      saved = await inSavepoint(tx, () => updateOpportunityForTenant(actor as never, same!.id, { stageId: reopen.id, stageChangeNote: "Came in again" }, {}, unit));
      if (saved) result = "REOPENED";
    } catch (error) {
      unit.afterCommit.length = hooks;
      if (!(error instanceof FieldRuleError)) throw error;
    }
  }
  const written = await writePlan(tx, unit, plan, false, (payload) => updateOpportunityForTenant(actor as never, same!.id, payload, { stageRules: true }, unit));
  saved = written.saved ?? saved;
  if (result !== "REOPENED" && changedSomething(written.fields)) result = "UPDATED";
  return { result, opportunityId: same.id, typeId, fields: written.fields, opportunity: saved ?? (await getOpportunityForCapture(actor as never, same.id, tx)) };
}

type OwnRecord = { leadId: string } | { opportunityId: string };
async function earlier(tx: Queryable, tenantId: string, record: OwnRecord, externalId: string): Promise<CapturedField[][]> {
  const [idColumn, fieldsColumn, id] = "leadId" in record ? ["leadId", "leadFields", record.leadId] : ["opportunityId", "opportunityFields", record.opportunityId];
  const rows = await query<{ fields: CapturedField[] | null }>(`select "${fieldsColumn}" as fields from "CaptureEvent" where "tenantId" = $1 and "${idColumn}" = $2 and "externalId" = $3 order by "createdAt"`, [tenantId, id, externalId], tx);
  return rows.map((row) => row.fields ?? []);
}
/**
 * What this same submission put here before, the last value of each field: its sender may correct their own answer,
 * whatever the rule for a field that is filled in, and take it back. Only for values that are known to have changed since.
 */
export async function saidBefore(tx: Queryable, tenantId: string, record: OwnRecord, externalId: string): Promise<Map<string, unknown>> {
  const said = new Map<string, unknown>();
  for (const field of (await earlier(tx, tenantId, record, externalId)).flat()) {
    if (field.outcome === "CLEARED") said.delete(field.key);
    else if (!["KEPT", "INVALID"].includes(field.outcome)) said.set(field.key, field.value);
  }
  return said;
}
export const mayCorrect = (said: ReadonlyMap<string, unknown>): FieldRules => Object.fromEntries([...said.keys()].map((key) => [key, "OVERWRITE" as const]));
/** Nothing new: it all was there, or the same was noted the last time (a step that had to be tried twice). */
export async function saysNothingNew(tx: Queryable, tenantId: string, record: OwnRecord, externalId: string, fields: CapturedField[]): Promise<boolean> {
  if (fields.every((field) => field.outcome === "SAME")) return true;
  const print = (list: CapturedField[]) => JSON.stringify(list.map(({ key, value, outcome }) => [key, value, outcome]));
  const last = (await earlier(tx, tenantId, record, externalId)).at(-1);
  return !changedSomething(fields) && !!last && print(last) === print(fields);
}

/** Later answers of somebody on the opportunity their own request already has. */
export async function updateOwnOpportunity(input: Pick<OpportunityCaptureInput, "actor" | "origin" | "settings" | "unit"> & { opportunityId: string; values: Record<string, unknown>; /** A title it was given for want of one. */ isStandIn?: (title: string) => boolean }): Promise<OpportunityCapture | null> {
  const { actor, origin, settings, unit, opportunityId } = input, { tenantId } = actor, tx = unit.tx;
  const lead = await queryOne<{ leadId: string | null }>(`select "leadId" from "Opportunity" where "tenantId" = $1 and id = $2`, [tenantId, opportunityId], tx);
  if (lead?.leadId) await lockLead(tx, tenantId, lead.leadId);
  const row = await queryOne<Record<string, any>>(`select id, title, amount, "expectedCloseDate", priority, "stageId", "opportunityTypeId" from "Opportunity" where "tenantId" = $1 and id = $2 and "deletedAt" is null for no key update`, [tenantId, opportunityId], tx);
  if (!row?.opportunityTypeId) return null;
  const typeId = row.opportunityTypeId as string, custom = (await loadCustomFieldValues(tenantId, "OPPORTUNITY", [opportunityId], tx)).get(opportunityId) ?? {};
  const current = { ...row, ...Object.fromEntries(Object.entries(custom).map(([key, value]) => [customCaptureField(key), value])) };
  const cleaned = await cleanOpportunity(tenantId, typeId, [], input.values, { lenient: true, mode: fieldRuleModeFor(actor as never, "opportunities", typeId) }, tx);
  const said = origin.externalId ? await saidBefore(tx, tenantId, { opportunityId }, origin.externalId) : new Map<string, unknown>();
  const own = { ...origin.own?.opportunity, ...mayCorrect(said), ...(input.isStandIn?.(String(row.title ?? "")) ? { title: "OVERWRITE" as const } : {}) };
  const plan = planUpdate({ incoming: cleaned.incoming, current, rules: typeSettings(settings, typeId).rules, own, said });
  const { fields, saved } = await writePlan(tx, unit, plan, false, (payload) => updateOpportunityForTenant(actor as never, opportunityId, payload, { stageRules: false }, unit));
  return { result: changedSomething(fields) ? "UPDATED" : "UNCHANGED", opportunityId, typeId, fields, opportunity: saved };
}

const WAY_WORDS: Record<CaptureWay, string> = {
  API: "an API key", WEBHOOK: "the incoming webhook", FORM: "a form", PORTAL: "a portal", WHATSAPP: "WhatsApp", VOICE_BOT: "a phone call", AI_APP: "an AI app", APP: "a connected app",
  META: "a Facebook or Instagram lead form", GOOGLE_ADS: "a Google Ads lead form", AGENCY: "an agency",
};
/** "the form “Contact us”". */
export function originWords(origin: Pick<CaptureOrigin, "way">, source?: ChangeSource | null): string {
  const label = cut(source?.label, 120);
  if (!label || origin.way === "WEBHOOK" || origin.way === "WHATSAPP") return WAY_WORDS[origin.way];
  const kind: Partial<Record<CaptureWay, string>> = { API: "the API key", FORM: "the form", PORTAL: "the portal", APP: "the app", AI_APP: "the AI app", META: "the source", GOOGLE_ADS: "the source", AGENCY: "the source", VOICE_BOT: "the voice bot" };
  return `${kind[origin.way] ?? WAY_WORDS[origin.way]} “${label}”`;
}

async function activity(tx: Queryable, actor: CaptureActor, key: SystemActivityKey, links: { leadId: string; opportunityId: string | null }, isNew: boolean, notes: string): Promise<string> {
  const id = randomUUID();
  await tx.query(
    `insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", outcome, notes, "completedAt", "slaStatus", "isRecurring", "createdBy", "createdAt", "updatedAt", "createdSource")
     values ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp(), 'PENDING', false, $9, clock_timestamp(), clock_timestamp(), $10)`,
    [id, actor.tenantId, await activityObjectId(actor as never, tx), await ensureSystemActivityType(actor as never, key, tx), links.leadId, links.opportunityId, isNew ? FIRST_CAPTURE : REPEAT_CAPTURE, notes.slice(0, 16_000), actor.id, cleanSource(actor.changeSource)]);
  return id;
}

/**
 * The capture itself: one row with the values that were passed and what became of each, and an activity on the lead and
 * on the opportunity. The activities hold words only; the values are shown from the row, by what the reader may see.
 * But a value that couldn't be kept (`left`) has a line of its own, which lib/server/contact-text.ts hides where it must.
 */
export async function recordCapture(tx: Queryable, input: {
  /** Null: nobody to write activities under. The row is kept all the same. */
  actor: CaptureActor | null; tenantId: string; origin: CaptureOrigin; source?: ChangeSource | null; eventId?: string;
  lead?: Pick<LeadCapture, "result" | "leadId" | "fields" | "matchedBy" | "left"> | null; leadId?: string | null;
  opportunity?: Pick<OpportunityCapture, "result" | "opportunityId" | "typeId" | "fields"> | null;
  /** More to say on the lead's timeline, for example what a portal's visitor asked. */
  note?: string | null; reason?: string | null;
}): Promise<string> {
  const { actor, origin, lead, opportunity } = input, source = cleanSource(input.source ?? actor?.changeSource ?? null);
  const leadId = lead?.leadId ?? input.leadId ?? null, from = originWords(origin, source);
  let leadActivityId: string | null = null, opportunityActivityId: string | null = null;
  if (actor && lead) {
    const what = lead.result === "CREATED" ? "This lead was created." : `Already a lead${lead.matchedBy ? `, recognised by ${lead.matchedBy}` : ""}. ${lead.result === "UPDATED" ? "Some of its fields were updated." : "Nothing on it was changed."}`;
    leadActivityId = await activity(tx, actor, "LEAD_CAPTURE", { leadId: lead.leadId, opportunityId: null }, lead.result === "CREATED", [`Came in through ${from}. ${what}`, ...leftOutLines(lead.left), input.note].filter(Boolean).join("\n"));
  }
  if (actor && opportunity && leadId) {
    const what = { CREATED: "This opportunity was created.", UPDATED: "The lead had this opportunity already. Some of its fields were updated.", REOPENED: "The lead had this opportunity already. It was opened again.", UNCHANGED: "The lead had this opportunity already. Nothing on it was changed." }[opportunity.result];
    opportunityActivityId = await activity(tx, actor, "OPPORTUNITY_CAPTURE", { leadId, opportunityId: opportunity.opportunityId }, opportunity.result === "CREATED", [`Came in through ${from}. ${what}`, lead ? null : input.note].filter(Boolean).join("\n"));
  }
  const id = input.eventId ?? randomUUID();
  await tx.query(
    `insert into "CaptureEvent" (id, "tenantId", way, origin, "sourceId", "externalId", status, reason, "leadId", "leadResult", "leadActivityId", "leadFields",
       "opportunityId", "opportunityTypeId", "opportunityResult", "opportunityActivityId", "opportunityFields", campaign, "createdAt", "finishedAt")
     values ($1, $2, $3, $4, $5, $6, 'DONE', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, now(), now())
     on conflict (id) do update set status = 'DONE', origin = excluded.origin, reason = excluded.reason, "leadId" = excluded."leadId", "leadResult" = excluded."leadResult", "leadActivityId" = excluded."leadActivityId", "leadFields" = excluded."leadFields",
       "opportunityId" = excluded."opportunityId", "opportunityTypeId" = excluded."opportunityTypeId", "opportunityResult" = excluded."opportunityResult", "opportunityActivityId" = excluded."opportunityActivityId", "opportunityFields" = excluded."opportunityFields",
       campaign = coalesce(excluded.campaign, "CaptureEvent".campaign), payload = null, "personKeys" = '{}', "nextAttemptAt" = null, "leaseUntil" = null, "finishedAt" = now()`,
    [id, input.tenantId, origin.way, source ? { ...source, ...entryAuditMark() } : entryAuditMark(), origin.sourceId ?? null, origin.externalId?.slice(0, 300) ?? null, input.reason?.slice(0, 500) ?? null, leadId, lead?.result ?? null, leadActivityId, lead ? storableJson(lead.fields) : null,
      opportunity?.opportunityId ?? null, opportunity?.typeId ?? null, opportunity?.result ?? null, opportunityActivityId, opportunity ? storableJson(opportunity.fields) : null, origin.campaign && Object.keys(origin.campaign).length ? origin.campaign : null]);
  return id;
}

export type CaptureOutcome = { eventId: string; settings: CaptureSettings; lead: LeadCapture | null; opportunity: OpportunityCapture | null; /** Why the opportunity isn't there, for a sender that nobody watches. */ warning: string | null };

export type CaptureRequest<T> = {
  actor: CaptureActor; origin: CaptureOrigin; settings?: CaptureSettings; eventId?: string;
  lead?: { values: Record<string, unknown>; contactFlags?: FlagIntake; standInName?: string } | null;
  opportunity?: { typeId: string; leadId?: string; values: Record<string, unknown>; standInTitle?: string; newStageId?: string | null } | null;
  creatorOwns?: boolean; ownerId?: string | null;
  /** Who gets a new lead, decided inside the transaction. An opportunity of a lead that was there goes to that lead's owner. */
  ownerFor?: (tx: Queryable) => Promise<string | null>;
  /** First of all in the transaction; it throws to stop the capture. */
  guard?: (tx: Queryable) => Promise<void>;
  /** Only to see what would come of it: everything is taken back and nothing follows. */
  dryRun?: boolean;
  canOpenLead?: MayOpen; canOpenOpportunity?: MayOpen;
  note?: string | null;
  /** The same request again gives the answer of the first time. */
  once?: { source: string; key: string; hash: string };
  /** More work in the same transaction, for example the sender's own log. */
  also?: (tx: Queryable, outcome: CaptureOutcome) => Promise<void>;
  answer: (outcome: CaptureOutcome) => T;
  /** The answer is what was written, as it was before the owner was assigned and the rest followed: what the API has always said. */
  answerAsSaved?: boolean;
};

const isActive = async (tx: Queryable, tenantId: string, userId: string) => !!(await queryOne(`select id from "User" where id = $1 and "tenantId" = $2 and status = 'ACTIVE' and "deletedAt" is null`, [userId, tenantId], tx));
/** The database can't hold one of the values, for example a number with too many digits. Trying again won't help. */
export const isUnstorable = (error: unknown) => /^22/.test(String((error as { code?: unknown } | null)?.code ?? ""));

class DryRun extends Error { constructor(readonly outcome: CaptureOutcome) { super("CAPTURE_DRY_RUN"); } }

/** A whole push in a transaction of its own, with what follows it. */
export async function runCapture<T>(request: CaptureRequest<T>): Promise<{ answer: T; outcome: CaptureOutcome | null }> {
  const { actor, origin } = request, { tenantId } = actor;
  const afterCommit: CreateUnitOfWork["afterCommit"] = [];
  const done = await withTransaction({ id: actor.id, tenantId }, async (tx): Promise<{ replay: T } | { outcome: CaptureOutcome; saved?: { answer: T } }> => {
    const { once } = request;
    await request.guard?.(tx);
    if (once) {
      await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${tenantId}:${once.source}:${once.key}`]);
      const had = (await tx.query<{ requestHash: string; responseSnapshot: T }>(`select "requestHash", "responseSnapshot" from "RequestIdempotencyKey" where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3`, [tenantId, once.source, once.key])).rows[0];
      if (had) { if (had.requestHash !== once.hash) throw new Error("IDEMPOTENCY_KEY_CONFLICT"); return { replay: had.responseSnapshot }; }
    }
    const unit: CreateUnitOfWork = { tx, afterCommit };
    const settings = request.settings ?? (await loadCaptureSettings(tenantId, tx));
    const ownerId = request.ownerFor ? await request.ownerFor(tx) : request.ownerId;
    const shared = { actor, origin, settings, unit, creatorOwns: request.creatorOwns, ownerId };
    const lead = request.lead ? await captureLead({ ...shared, lead: request.lead.values, contactFlags: request.lead.contactFlags, standInName: request.lead.standInName, canOpenLead: request.canOpenLead }) : null;
    const leadId = lead?.leadId ?? request.opportunity?.leadId ?? null;
    let opportunity: OpportunityCapture | null = null, warning: string | null = null;
    // Nothing is added to a lead they may not open.
    if (request.opportunity && leadId && (!lead || lead.lead)) {
      const { typeId, values, standInTitle, newStageId } = request.opportunity;
      // With the lead's owner, unless they have left.
      const goesTo = request.ownerFor && lead && lead.result !== "CREATED" && (!lead.ownerId || (await isActive(tx, tenantId, lead.ownerId))) ? lead.ownerId : ownerId;
      const make = () => captureOpportunity({ ...shared, ownerId: goesTo, leadId, typeId, opportunity: values, standInTitle, newStageId, alwaysNew: lead?.result === "CREATED", canOpenOpportunity: request.canOpenOpportunity });
      if (!origin.lenient) opportunity = await make();
      else {
        const hooks = afterCommit.length, noted = actor.newOptions?.length ?? 0;
        try { opportunity = await inSavepoint(tx, make); }
        catch (error) { afterCommit.length = hooks; actor.newOptions?.splice(noted); warning = opportunityReason(error); }
      }
    }
    const eventId = await recordCapture(tx, { actor, tenantId, origin, eventId: request.eventId, lead, leadId, opportunity, note: request.note, reason: warning });
    if (lead && lead.result !== "CREATED") followUpRepeat(unit, { actor, origin, settings, leadId: lead.leadId });
    const outcome: CaptureOutcome = { eventId, settings, lead, opportunity, warning };
    await request.also?.(tx, outcome);
    if (request.dryRun) throw new DryRun(outcome);
    const saved = once || request.answerAsSaved ? { answer: request.answer(outcome) } : undefined;
    if (once) {
      await tx.query(
        `insert into "RequestIdempotencyKey" (id, "tenantId", source, "idempotencyKey", "requestHash", "entityType", "entityId", "responseSnapshot", "createdAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
        [randomUUID(), tenantId, once.source, once.key, once.hash, lead ? "LEAD" : "OPPORTUNITY", lead?.leadId ?? opportunity?.opportunityId ?? eventId, JSON.stringify(saved!.answer)]);
    }
    return { outcome, ...(request.answerAsSaved ? { saved } : {}) };
  }).catch((error: unknown): { tried: CaptureOutcome } => { if (error instanceof DryRun) return { tried: error.outcome }; throw error; });
  if ("tried" in done) return { answer: request.answer(done.tried), outcome: done.tried };
  if ("replay" in done) return { answer: done.replay, outcome: null };
  await addNewOptions(actor);
  for (const hook of afterCommit) await backgroundStep("capture_after", async () => { await hook(); }).catch(() => undefined);
  return { answer: done.saved ? done.saved.answer : request.answer(done.outcome), outcome: done.outcome };
}

function opportunityReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (error instanceof FieldRuleError) return `The opportunity wasn't saved: ${message}`.slice(0, 500);
  if (message.startsWith("FEATURE_DISABLED")) return "The opportunity wasn't saved: opportunities are switched off for this workspace.";
  if (message === "INVALID_OPPORTUNITY_REFERENCE") return "The opportunity wasn't saved: its type or stage no longer exists.";
  if (blockedBy(error)) return `The opportunity wasn't saved: the duplicate rule “${blockedBy(error)}” doesn't allow it.`;
  if (isUnstorable(error)) return "The opportunity wasn't saved: one of its values can't be stored.";
  throw error;
}
