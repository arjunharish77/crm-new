import type { Queryable } from "@/lib/db/query";
import { queryOne } from "@/lib/db/query";
import { FieldRuleError, describeFieldRuleErrors, type FieldRuleMode } from "@/lib/field-rules";
import { customCaptureField, LEAD_CAPTURE_FIELDS, OPPORTUNITY_CAPTURE_FIELDS, type IncomingField } from "@/lib/capture/rules";
import { checkCustomFieldWrite, customFieldCheckContext, customValueAsStored, listCustomFieldDefinitions, type CustomFieldObject } from "@/lib/repositories/custom-field-values-postgres";
import { resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";
import { closingDay, storable } from "@/lib/capture/values";
import { tidySentLead, type LeadText, type LeftOut } from "@/lib/record-input";
import { phoneForImport } from "@/lib/phone";
import { getTenantPhoneCountry, tenantPhoneColumns } from "@/lib/server/phone";

// What a sender passed, as it would be stored, so that it can be compared with what is there. `lenient`: nobody is
// there to correct a value (an ad, an agency's file), so a wrong one is marked and left out. Otherwise it refuses the
// whole request with the same error as creating the record with it. A wrong email and a text that is too long never cost
// anybody the lead, whoever sent it (owner, 1 Jan 2027): see `left`.

const words = (value: unknown, most: number) => (value === undefined || value === null ? null : storable(storable(String(value)).trim().slice(0, most)) || null);

type Options = {
  lenient: boolean; mode?: FieldRuleMode;
  /** A dependent dropdown sent without the one it depends on is kept on a new record too, as forms and portals always did. */
  childAlone?: boolean;
};
export type Cleaned = {
  incoming: IncomingField[];
  /** What a new record is made with: only what is right. */
  payload: Record<string, unknown>;
  /** Dependent dropdowns sent without the one they depend on: not for a new record, but they may fit one that is there. */
  alone: string[];
  /** A wrong email that was left out and texts that were shortened, for the timeline and the answer (lib/capture/left-out.ts). */
  left?: LeftOut[];
};
/** The fields as they came to a new record. */
export const incomingToNew = ({ incoming, alone }: Cleaned): IncomingField[] => incoming.map((field) => (alone.includes(field.key) ? { ...field, invalid: true } : field));
const isBlank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && !value.length);

async function cleanCustom(tenantId: string, object: CustomFieldObject, typeId: string | null, given: unknown, options: Options, tx?: Queryable): Promise<{ incoming: IncomingField[]; values: Record<string, unknown>; alone: string[] }> {
  if (!given || typeof given !== "object" || Array.isArray(given) || !Object.keys(given).length) return { incoming: [], values: {}, alone: [] };
  const raw = given as Record<string, unknown>;
  const definitions = (await listCustomFieldDefinitions(tenantId, object, typeId, tx)).filter((definition) => definition.key in raw);
  if (!definitions.length) return { incoming: [], values: {}, alone: [] };
  const context = await customFieldCheckContext(tenantId, definitions, tx);
  const incoming: IncomingField[] = [], values: Record<string, unknown> = {}, sent: Record<string, unknown> = {};
  for (const definition of definitions) {
    const at = { key: customCaptureField(definition.key), label: definition.label };
    try {
      incoming.push({ ...at, value: customValueAsStored(definition, raw[definition.key], context) });
      values[definition.key] = raw[definition.key];
      if (!isBlank(raw[definition.key])) sent[definition.key] = raw[definition.key];
    } catch (error) {
      if (!options.lenient) throw error;
      incoming.push({ ...at, value: words(raw[definition.key], 500), invalid: true });
      sent[definition.key] = null;
    }
  }
  // The workspace's own rules for these fields. A choice whose parent isn't in the push may fit a record that is there, so
  // that is found on saving; one whose parent was sent but is wrong goes with it, and what hangs on that one too.
  const all = await listCustomFieldDefinitions(tenantId, object, typeId, tx), checks = { definitions: all, current: {}, ...context, ...(await customFieldCheckContext(tenantId, all, tx)) };
  const refusedOf = (from: Record<string, unknown>, mode?: FieldRuleMode) => checkCustomFieldWrite({ ...checks, values: from, mode }).refusal;
  for (let refusal = refusedOf(sent, { ...options.mode, parentsFromWriteOnly: true }); refusal; refusal = refusedOf(sent, { ...options.mode, parentsFromWriteOnly: true })) {
    const wrong = Object.keys(refusal.errors);
    if (!options.lenient || !wrong.length) throw new FieldRuleError(refusal.errors, describeFieldRuleErrors(all, refusal.errors), refusal.leftBehind.map((item) => item.parentKey));
    for (const key of wrong) { sent[key] = null; delete values[key]; }
    for (const field of incoming) if (wrong.some((key) => customCaptureField(key) === field.key)) field.invalid = true;
  }
  // A new record has no parent of its own to judge such a choice by.
  const alone: string[] = [];
  if (options.lenient && !options.childAlone) {
    for (let refusal = refusedOf(sent, options.mode); refusal; refusal = refusedOf(sent, options.mode)) {
      const wrong = Object.keys(refusal.errors);
      if (!wrong.length) break;
      for (const key of wrong) { sent[key] = null; delete values[key]; alone.push(customCaptureField(key)); }
    }
  }
  return { incoming, values, alone };
}

export async function cleanLead(tenantId: string, lead: Record<string, unknown>, options: Options, tx?: Queryable): Promise<Cleaned> {
  const payload: Record<string, unknown> = {}, incoming: IncomingField[] = [];
  const put = (key: string, value: unknown, invalid = false) => {
    if (value === null || value === undefined) return;
    incoming.push({ key, label: LEAD_CAPTURE_FIELDS.find((field) => field.key === key)!.label, value, ...(invalid ? { invalid } : {}) });
    if (!invalid) payload[key] = value;
  };
  const { values, left } = tidySentLead(lead), wrong = (field: LeadText) => left.find((item) => item.field === field);
  put("name", values.name);
  put("email", values.email ?? wrong("email")?.sent.slice(0, 500), !values.email);
  if (words(lead.phone, 100)) {
    try { put("phone", (await tenantPhoneColumns(tenantId, lead.phone, tx)).phone); }
    catch (error) {
      if (!options.lenient) throw error;
      // As in the import of a file: a number from abroad that lost its "+" in a spreadsheet is still one.
      let phone: string | null = null;
      try { phone = phoneForImport(lead.phone, await getTenantPhoneCountry(tenantId, tx)).phone; } catch { /* not a number either way */ }
      put("phone", phone ?? words(lead.phone, 100), !phone);
    }
  }
  put("company", values.company);
  put("source", values.source);
  if (words(lead.status, 100)) {
    try { put("status", await resolveLeadStatusForWrite(tenantId, lead.status, null, tx)); }
    catch (error) { if (!options.lenient) throw error; put("status", words(lead.status, 100), true); }
  }
  const owner = words(lead.ownerId, 100);
  if (owner) put("ownerId", owner, !(await queryOne(`select id from "User" where id = $1 and "tenantId" = $2 and status = 'ACTIVE' and "deletedAt" is null`, [owner, tenantId], tx)));
  const custom = await cleanCustom(tenantId, "LEAD", null, lead.customFields ?? lead.data, options, tx);
  if (Object.keys(custom.values).length) payload.customFields = custom.values;
  return { incoming: [...incoming, ...custom.incoming], payload, alone: custom.alone, left };
}

/** The column holds 13 digits before the point. */
const MOST_AMOUNT = 1e13;
const PRIORITIES = new Set(["LOW", "MEDIUM", "HIGH", "URGENT"]);
export async function cleanOpportunity(tenantId: string, typeId: string, stages: Array<{ id: string }>, opportunity: Record<string, unknown>, options: Options, tx?: Queryable): Promise<Cleaned> {
  const payload: Record<string, unknown> = { opportunityTypeId: typeId }, incoming: IncomingField[] = [];
  const put = (key: string, value: unknown, right: boolean) => {
    if (value === null || value === undefined) return;
    if (!right && !options.lenient) throw new Error("INVALID_OPPORTUNITY_REFERENCE");
    incoming.push({ key, label: OPPORTUNITY_CAPTURE_FIELDS.find((field) => field.key === key)!.label, value, ...(right ? {} : { invalid: true }) });
    if (right) payload[key] = value;
  };
  put("title", words(opportunity.title, 250), true);
  const amount = words(opportunity.amount, 60);
  if (amount !== null) { const number = Number(amount.replace(/[,\s₹]/g, "")); const right = Number.isFinite(number) && number >= 0 && number < MOST_AMOUNT; put("amount", right ? number : amount, right); }
  const given = opportunity.expectedCloseDate instanceof Date && !Number.isNaN(opportunity.expectedCloseDate.getTime()) ? opportunity.expectedCloseDate.toISOString() : words(opportunity.expectedCloseDate, 60);
  const day = given && closingDay(given, options.lenient);
  put("expectedCloseDate", day ?? given, !given || !!day);
  const priority = words(opportunity.priority, 20)?.toUpperCase() ?? null;
  put("priority", priority, !priority || PRIORITIES.has(priority));
  const stage = words(opportunity.stageId, 100);
  put("stageId", stage, !stage || stages.some((item) => item.id === stage));
  const custom = await cleanCustom(tenantId, "OPPORTUNITY", typeId, opportunity.customFields ?? opportunity.data, options, tx);
  if (Object.keys(custom.values).length) payload.customFields = custom.values;
  return { incoming: [...incoming, ...custom.incoming], payload, alone: custom.alone };
}
