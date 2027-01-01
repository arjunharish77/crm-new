import type { RequestRecord } from "@/lib/mcp/request-view";
import { sameValue } from "@/lib/capture/rules";
import { canUseApplications } from "@/lib/application-access";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { customFieldCheckContext, customValueAsStored, listCustomFieldDefinitions, type CustomFieldObject } from "@/lib/repositories/custom-field-values-postgres";
import { getLeadForTenant, getOpportunityForTenant, updateLeadForTenant, updateOpportunityForTenant } from "@/lib/server/crm";
import type { McpCaller } from "@/lib/server/mcp/access";
import { assertCustomFields, assertMayChangeFields } from "@/lib/server/mcp/change-checks";
import { changeApplicationFields } from "@/lib/server/mcp/applications";
import { isContactField } from "@/lib/server/mcp/contact-fields";
import { assertMayChangeRecords, recordName, shownValue } from "@/lib/server/mcp/request-records";
import { sha256 } from "@/lib/server/mcp/request-hash";
import { tenantPhoneColumns } from "@/lib/server/phone";
import { assertLeadAction, assertOpportunityRecordsAction } from "@/lib/server/template-access";
import { recordLink } from "@/mcp/links";
import { ToolError, type RequestParts, type ToolContext, type WaitingPart } from "@/mcp/types";

// A changed phone number or email of a record that is there, through an AI app (audit Jan 2027, SVC-10): it decides who
// gets every later message, so a person confirms it in the CRM, like a change of owner. An empty one that is filled in
// counts too. Used by every everyday tool that can write such a field, for the record's own fields and custom ones.

type User = McpCaller["user"];
type Row = Record<string, any>;
type RecordType = "lead" | "opportunity" | "application";
export type ContactPayload = { recordType: RecordType; recordId: string; values: { phone?: string | null; email?: string | null; customFields?: Record<string, unknown> }; /** Fingerprints of what was there. */ before: Record<string, string> };

/** A change as a tool got it: the contact fields by name, and whatever else it has. */
export type ChangeInput = { phone?: string | null; email?: string | null; customFields?: Record<string, unknown>; [key: string]: unknown };

const OBJECT = { lead: "LEAD", opportunity: "OPPORTUNITY", application: "APPLICATION" } as const satisfies Record<RecordType, CustomFieldObject>;
const MODULE = { lead: "leads", opportunity: "opportunities", application: "applications" } as const;
const OWN: Record<string, string> = { phone: "Phone", email: "Email" };
const empty = (value: unknown) => (value === undefined || value === "" ? null : value);

const typeOf = (type: RecordType, row: Row): string | null => (type === "opportunity" ? row.opportunityTypeId ?? null : type === "application" ? row.programId ?? null : null);

async function readRecord(user: User, type: RecordType, id: string): Promise<Row> {
  const row: Row | null = type === "lead" ? await getLeadForTenant(user as never, id) : type === "opportunity" ? await getOpportunityForTenant(user as never, id)
    : await (await import("@/lib/repositories/applications-postgres")).getApplication(user as never, id) as Row | null;
  if (!row) throw new Error(`${type.toUpperCase()}_NOT_FOUND`);
  return row;
}
/** The values of these fields ("phone", "email" or a custom field's key) on the record. */
const now = (row: Row, field: string) => empty(field in OWN ? row[field] : row.customFields?.[field]);

/** The custom fields among these keys that hold a phone number or an address. */
export async function contactFieldsAmong(user: User, type: RecordType, keys: readonly string[], typeId: string | null) {
  return keys.length ? (await listCustomFieldDefinitions(user.tenantId, OBJECT[type], typeId)).filter((field) => keys.includes(field.key) && isContactField(field)) : [];
}

/**
 * Takes the contact fields out of a change. `rest` runs at once; `contact` is for a person. A value that is there
 * already is no change and is left out of both, except where contact details are hidden from the AI app: then it is
 * asked for like any other, because "it has this number already" would confirm a guessed one.
 */
export async function splitContacts(caller: McpCaller, type: RecordType, id: string, input: ChangeInput): Promise<{ rest: ChangeInput; contact: ContactPayload | null; labels: string[]; same: string[] }> {
  const { tenantId } = caller, user = caller.user, rest: ChangeInput = { ...input }, labels: string[] = [], same: string[] = [], contact: ContactPayload = { recordType: type, recordId: id, values: {}, before: {} };
  const mayHave = input.phone !== undefined || input.email !== undefined || Object.keys(input.customFields ?? {}).length > 0;
  if (!mayHave) return { rest, contact: null, labels, same };
  const row = await readRecord(user, type, id), fields = await contactFieldsAmong(user, type, Object.keys(input.customFields ?? {}), typeOf(type, row));
  const put = (field: string, label: string, value: unknown, kind: string) => {
    const had = now(row, field), isSame = sameValue(kind, had, value);
    if (isSame && caller.showContacts) { same.push(label.toLowerCase()); return; }
    labels.push(field in OWN ? label.toLowerCase() : label);
    contact.before[field] = sha256(had);
    if (field in OWN) contact.values[field as "phone" | "email"] = value as string | null;
    else contact.values.customFields = { ...contact.values.customFields, [field]: value };
  };
  if (input.phone !== undefined) {
    // As it would be stored: a wrong number is refused now, not when a person looks at it.
    put("phone", OWN.phone, empty(input.phone) === null ? null : (await tenantPhoneColumns(tenantId, input.phone)).phone ?? null, "phone");
    delete rest.phone;
  }
  if (input.email !== undefined) { put("email", OWN.email, empty(input.email?.trim()), "email"); delete rest.email; }
  if (fields.length) {
    const context = await customFieldCheckContext(tenantId, fields), others = { ...input.customFields };
    for (const field of fields) {
      put(field.key, field.label, empty(customValueAsStored(field, others[field.key], context)), String(field.type).toUpperCase() === "PHONE" ? "phone" : "email");
      delete others[field.key];
    }
    if (Object.keys(others).length) rest.customFields = others; else delete rest.customFields;
  }
  return { rest, contact: labels.length ? contact : null, labels, same };
}

const list = (labels: string[]) => (labels.length < 2 ? labels[0] ?? "" : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`);
const starting = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Runs what may run at once, then asks for the contact part, and says which is which. `done` is the sentence for the first. */
export async function changeAndAsk(context: ToolContext, parts: { rest: object; contact: ContactPayload | null; labels: string[]; same: string[] }, done: string, change: () => Promise<unknown>): Promise<{ done: string; waiting?: WaitingPart & { fields: string[] } }> {
  const { contact, labels, same } = parts, hasRest = Object.keys(parts.rest).length > 0;
  if (hasRest) await change();
  const unchanged = same.length ? ` The ${list(same)} ${same.length > 1 ? "were" : "was"} this already.` : "";
  if (!contact) return { done: hasRest ? `${done}${unchanged}` : `Nothing was changed.${unchanged}` };
  const what = `${list(labels)} ${labels.length > 1 ? "aren't" : "isn't"} changed yet`;
  try {
    const waiting = await context.ask({ payload: contact, recordType: OBJECT[contact.recordType], recordIds: [contact.recordId] });
    return { done: `${hasRest ? `${done} But the ` : "The "}${what}: a person has to confirm that in the CRM. Tell them to open the link and press Confirm or Reject.`, waiting: { fields: labels, ...waiting } };
  } catch (error) {
    // The rest is saved: the answer must not read as if nothing happened.
    if (!hasRest || !(error instanceof ToolError)) throw error;
    return { done: `${done} But the ${what}, and it couldn't be asked for. ${error.message}` };
  }
}

/** Whether this person may change exactly these fields on this record now; the sentence why not otherwise. */
async function refusal(user: User, payload: ContactPayload, row: Row): Promise<string | null> {
  const { recordType: type, recordId, values } = payload, keys = [...(["phone", "email"] as const).filter((key) => values[key] !== undefined), ...Object.keys(values.customFields ?? {})];
  try {
    if (type === "application") { if (!canUseApplications(user as never, "update")) return "You can't change applications."; }
    else await assertMayChangeRecords(user, type);
    if (type === "lead") assertLeadAction(user, "edit");
    if (type === "opportunity") await assertOpportunityRecordsAction(user, "edit", [recordId]);
  } catch { return `You can't change this ${type}.`; }
  const access = fieldPermissionMap(user as never, MODULE[type], typeOf(type, row));
  return keys.some((key) => access[key] === "readonly" || access[key] === "hidden") ? "You can't change this field yourself, so you can't confirm it." : null;
}

/** What the person sees and what Confirm does, for every tool that asks this way. */
export const contactRequest: Pick<RequestParts<ContactPayload>, "preview" | "confirm"> & { title: string } = {
  title: "Change a phone number or email",
  async preview({ viewer, actor }, payload) {
    const row = await readRecord(viewer, payload.recordType, payload.recordId).catch(() => null);
    if (!row) return { summary: "Change a phone number or email", facts: [], records: [], warnings: [], blocked: "This record isn't there any more, or you can't open it.", confirmLabel: "Change" };
    const typeId = typeOf(payload.recordType, row), custom = Object.keys(payload.values.customFields ?? {});
    const labels = new Map((await listCustomFieldDefinitions(viewer.tenantId, OBJECT[payload.recordType], typeId)).map((field) => [field.key, field.label]));
    const fields = [...(["phone", "email"] as const).filter((key) => payload.values[key] !== undefined), ...custom];
    const blocked = (await refusal(viewer, payload, row)) ?? (viewer.id === actor.id ? null : await refusal(actor, payload, row) && "The account this was asked with can't change this field.") ?? (custom.some((key) => !labels.has(key)) ? "One of these fields is no longer in use." : null);
    const name = payload.recordType === "application" ? String(row.applicationNumber ?? "Application") : recordName(payload.recordType, row), href = recordLink(payload.recordType, payload.recordId);
    const records: RequestRecord[] = [];
    let open = 0, moved = 0;
    for (const field of fields) {
      const value = field === "phone" || field === "email" ? payload.values[field] : payload.values.customFields![field], had = now(row, field), changed = sha256(had) !== payload.before[field], isSame = sameValue(field === "phone" ? "phone" : "email", had, value);
      if (changed) moved++;
      if (!isSame) open++;
      // Someone who can't see the field sees neither value.
      const seen = blocked ? null : { before: await shownValue(viewer, had), after: await shownValue(viewer, value) };
      records.push({ id: `${payload.recordId}:${field}`, name: `${name} · ${OWN[field] ?? labels.get(field) ?? "Custom field"}`, href, ...seen, changed, note: isSame && !blocked ? "It has this value already" : null });
    }
    const what = fields.map((field) => OWN[field]?.toLowerCase() ?? labels.get(field) ?? "a field");
    return {
      summary: `Change the ${list(what)} of ${name}`, facts: [], records,
      warnings: [...(moved ? [`The ${payload.recordType} changed after this was prepared. Check the values shown before you confirm.`] : []), "Later messages and calls go to the new number or address. Check that it really is theirs: text in a record can mislead an AI app. Automations that start with such a change run as usual."],
      blocked: blocked ?? (open ? null : "The record has these values already."), confirmLabel: starting(`change ${what.length > 1 ? "them" : what[0]}`),
    };
  },
  async confirm({ actor }, payload) {
    const { recordType: type, recordId, values } = payload, row = await readRecord(actor, type, recordId), typeId = typeOf(type, row), { customFields, ...own } = values;
    // The CRM's own update leaves out what somebody may not change, without a word.
    assertMayChangeFields(actor, OBJECT[type], Object.keys(own), typeId);
    await assertCustomFields(actor, OBJECT[type], customFields, typeId);
    if (type === "application") await changeApplicationFields(actor, recordId, customFields ?? {});
    else if (!(type === "lead" ? await updateLeadForTenant(actor as never, recordId, values) : await updateOpportunityForTenant(actor as never, recordId, values, { stageRules: true }))) throw new Error("RECORD_NOT_FOUND");
    return { message: "The phone number or email was changed." };
  },
};
