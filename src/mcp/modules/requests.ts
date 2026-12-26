import { z } from "zod";
import type { RequestMessage } from "@/lib/mcp/request-view";
import { missingTemplateValues, renderTemplate, type TemplateComponent } from "@/lib/whatsapp/templates";
import { applyBulkFieldUpdate, previewBulkFieldUpdate } from "@/lib/server/bulk-field-update";
import { BULK_REFUSAL_LABELS } from "@/lib/bulk-field-update";
import { buildClickToCallPayloadForTenant, getLeadForTenant, getOpportunityForTenant, listLeadsForTenant, listOpportunitiesForTenantByType, listOpportunityTypesForTenant } from "@/lib/server/crm";
import { bulkReassignRecordOwners } from "@/lib/server/distribution-engine";
import { assertExportAllowed, createExportRequestForUser } from "@/lib/server/exports";
import { getManualEmailContext, previewManualEmail, sendManualRecordEmail } from "@/lib/server/manual-email";
import type { McpCaller } from "@/lib/server/mcp/access";
import { assertActivePerson, personName } from "@/lib/server/mcp/change-checks";
import { isContactKey } from "@/lib/server/mcp/hide";
import { assertOpenFields, closedCustomFields } from "@/lib/server/mcp/open-fields";
import { assertMayChangeRecords, changedNote, manyOf, MAX_REQUEST_RECORDS, recordName, recordsById, requestRecords, requireRecords, shownValue } from "@/lib/server/mcp/request-records";
import { requestLink, requestsOfCaller, sha256 } from "@/lib/server/mcp/request-store";
import { getEffectiveSecurityPolicy } from "@/lib/server/security-policy";
import { assertCanChangeOwner, assertLeadAction } from "@/lib/server/template-access";
import { getChat, listChats, openLeadChat, unreadChats } from "@/lib/server/whatsapp/conversations";
import { sendChatMessage } from "@/lib/server/whatsapp/messages";
import { chatTemplateForm } from "@/lib/server/whatsapp/templates";
import { compact, filterGroups, filtersInput, personId, plainId, recordId } from "@/mcp/inputs";
import { recordLink } from "@/mcp/links";
import { defineSensitiveTool, defineTool, ToolError, type McpModule } from "@/mcp/types";

// Actions a person confirms in the CRM first (level "sensitive"), and what the AI needs around them.
// `prepare` checks everything and changes nothing. `preview` and `confirm` run in the CRM, never for an AI
// app: see src/lib/server/mcp/requests.ts. All of them go through the CRM's own functions.

type User = McpCaller["user"];
type RecordType = "lead" | "opportunity";
const EVERYONE = ["PERSON", "AGENT"] as const;
const PERSON = ["PERSON"] as const;
const CONFIRMED = "A person has to confirm it in the CRM before anything happens.";
const recordType = z.enum(["lead", "opportunity"]);
const recordIds = z.array(z.string().regex(/^(?:(?:lead|opportunity):)?[A-Za-z0-9_-]{1,64}$/)).min(1).max(MAX_REQUEST_RECORDS)
  .transform((ids) => [...new Set(ids.map((id) => id.slice(id.indexOf(":") + 1)))]).describe(`Up to ${MAX_REQUEST_RECORDS} ids of that kind of record`);
const upper = (type: RecordType) => (type === "lead" ? "LEAD" : "OPPORTUNITY") as "LEAD" | "OPPORTUNITY";
const BY_RECORD = { none: "Leads or opportunities, checked by the kind of record asked for." };

const oneRecord = async (user: User, type: RecordType, id: string) => {
  const row: any = type === "lead" ? await getLeadForTenant(user as any, id) : await getOpportunityForTenant(user as any, id);
  if (!row) throw new Error("RECORD_NOT_FOUND");
  return row;
};

const ownerNow = (row: any) => (row.ownerId ? String(row.ownerName || "Someone else") : "No owner");

// ---- Email -------------------------------------------------------------------------------------------------

/** Plain text as the CRM's own email document: paragraphs, and line breaks inside them. */
export function emailDocument(text: string) {
  const paragraphs = text.replace(/\r\n?/g, "\n").split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  return {
    type: "doc", content: paragraphs.map((part) => ({
      type: "paragraph", content: part.split("\n").flatMap((line, index) => [...(index ? [{ type: "hardBreak" }] : []), ...(line ? (line.match(/[\s\S]{1,4000}/g) ?? []).map((piece) => ({ type: "text", text: piece.replace(/\t/g, " ") })) : [])]),
    })),
  };
}

const emailInput = (payload: { recordType: RecordType; recordId: string; subject: string; text: string }) => ({
  entityType: upper(payload.recordType), entityId: payload.recordId, subject: payload.subject, body: emailDocument(payload.text),
});

// ---- WhatsApp ----------------------------------------------------------------------------------------------

type TemplateForm = Awaited<ReturnType<typeof chatTemplateForm>>;
type FormTemplate = TemplateForm["templates"][number];

const blankName = (key: string) => key.replace(/^body\./, "").replace(/^header\./, "heading ");

/** The values a template goes out with: what the CRM fills in, and what was given for the blanks a person may change. */
function templateValues(template: FormTemplate, given: Record<string, string>) {
  const editable = new Set(template.blanks.filter((blank) => blank.editable).map((blank) => blank.key));
  const closed = Object.keys(given).filter((key) => !editable.has(key));
  if (closed.length) throw new ToolError(`Nothing was prepared: ${closed.map(blankName).join(", ")} can't be filled in for this template. list_whatsapp_templates shows which blanks can.`);
  return Object.fromEntries([...editable].map((key) => [key, given[key] ?? String((template.values as Record<string, unknown>)[key] ?? "")]));
}

function templateMessage(template: FormTemplate, values: Record<string, string>): Omit<RequestMessage, "to" | "channel"> {
  const shown = renderTemplate(template.components as TemplateComponent[], { ...template.values, ...values }, template.category);
  return { header: shown.header ?? shown.media?.name ?? shown.location?.name ?? null, body: [shown.body, ...(shown.cards ?? []).map((card) => card.body)].filter(Boolean).join("\n\n"), footer: shown.footer, buttons: shown.buttons };
}

async function findTemplate(user: User, payload: { conversationId: string; leadId: string; templateId: string; opportunityId: string | null }) {
  const chat = await getChat(user, payload.conversationId);
  const form = await chatTemplateForm(user, { numberId: chat.chat.number.id, leadId: payload.leadId, opportunityId: payload.opportunityId });
  const template = form.templates.find((entry) => entry.id === payload.templateId);
  return { chat, form, template: template && !template.setupNeeded ? template : null };
}

type WhatsAppPayload = { leadId: string; conversationId: string; text: string | null; templateId: string | null; values: Record<string, string>; opportunityId: string | null };

// ---- Calls -------------------------------------------------------------------------------------------------

const CALL_BLOCKED: Record<string, string> = {
  TELEPHONY_NOT_ACTIVE: "The phone system is switched off.", SUPPRESSED: "This number is on the do-not-contact list.", OPTED_OUT: "This person doesn't want calls.",
  DO_NOT_CALL: "This person is marked Do not Call.", QUIET_HOURS: "It is outside the hours in which calls are allowed.",
};
const callTarget = (payload: { recordType: RecordType; recordId: string }) => (payload.recordType === "lead" ? { leadId: payload.recordId } : { opportunityId: payload.recordId });

/** Whether the CRM would place this call now. Builds the request without dialling or logging. */
async function callProblem(user: User, payload: { recordType: RecordType; recordId: string }) {
  try {
    const answer = await buildClickToCallPayloadForTenant(user as any, { ...callTarget(payload), execute: false });
    return answer.blocked ? CALL_BLOCKED[String(answer.blockReason)] ?? "This call isn't allowed now." : null;
  } catch (error) {
    if (error instanceof Error && error.message === "PHONE_NUMBER_REQUIRED") return "This record has no phone number to call.";
    throw error;
  }
}

// ---- Export ------------------------------------------------------------------------------------------------

type ExportPayload = { recordType: RecordType; search: string | null; typeId: string | null; groups: any[] };

const countRecords = async (user: User, payload: ExportPayload) => (payload.recordType === "lead"
  ? await listLeadsForTenant(user as any, 1, 1, payload.groups, { search: payload.search ?? undefined, strictFilters: true })
  : await listOpportunitiesForTenantByType(user as any, 1, payload.typeId, payload.groups, 1, { search: payload.search ?? undefined, strictFilters: true })).meta.total;

const exportModule = (type: RecordType) => (type === "lead" ? "LEADS" : "OPPORTUNITIES") as "LEADS" | "OPPORTUNITIES";

export const requestsModule: McpModule = {
  key: "requests",
  label: "Actions a person confirms",
  prompts: [
    {
      name: "write_follow_up", title: "Write a follow-up email", description: "A follow-up to a lead, from what has happened so far. You confirm it in the CRM before it goes out.",
      callers: ["PERSON"], tools: ["search", "get_lead", "get_timeline", "send_email"],
      inputs: [
        { name: "lead", description: "The lead's name, or their whole phone number or email address", required: true },
        { name: "about", description: "What the email should say or ask", required: false },
      ],
      text: ({ lead, about }) => `Write a follow-up email to this lead in the CRM: "${lead}". Find them with search (ask me if more than one fits) and read the lead and its timeline first.${about ? ` The email is about: ${about}.` : ""} Keep it short, friendly and true to what is in the CRM: no promises, fees or dates that aren't there. Show me the subject and text, and use send_email only after I agree. Then remind me to confirm it in the CRM.`,
    },
  ],
  tools: [
    defineSensitiveTool({
      name: "change_owner",
      title: "Change the owner of records",
      description: `Asks to give up to ${MAX_REQUEST_RECORDS} leads or opportunities to another person. ${CONFIRMED}`,
      version: 1, callers: EVERYONE, permission: BY_RECORD, choices: ["recordType"],
      input: z.strictObject({ recordType, recordIds, newOwner: personId, reason: z.string().trim().min(3).max(500).describe("Why; it is kept in each record's history") }),
      request: {
        async prepare({ caller, writer }, input) {
          await assertMayChangeRecords(writer, input.recordType);
          const newOwnerId = input.newOwner === "me" ? writer.id : input.newOwner;
          await assertActivePerson(writer.tenantId, newOwnerId);
          const rows = await requireRecords(writer, input.recordType, input.recordIds);
          await assertCanChangeOwner(writer, upper(input.recordType), input.recordIds);
          const ids = input.recordIds.filter((id) => rows.get(id)!.ownerId !== newOwnerId);
          if (!ids.length) throw new ToolError("Nothing was prepared: that person already owns all of them.");
          return {
            payload: { recordType: input.recordType as RecordType, ids, newOwnerId, reason: input.reason, before: Object.fromEntries(ids.map((id) => [id, (rows.get(id)!.ownerId as string | null) ?? null])) },
            recordType: upper(input.recordType), recordIds: ids,
          };
        },
        async preview(people, payload) {
          const newOwner = await personName(people.actor.tenantId, payload.newOwnerId);
          const list = await requestRecords(people, payload.recordType, payload.ids, (row, id) => ({ before: ownerNow(row), after: newOwner ?? "Not available", changed: (row.ownerId ?? null) !== payload.before[id] }));
          const { reassignmentApprovalRequired } = await getEffectiveSecurityPolicy(people.actor.tenantId);
          return {
            summary: `Change the owner of ${manyOf(payload.recordType, payload.ids.length)}`,
            facts: [{ label: "New owner", value: newOwner ?? "Not available" }, { label: "Reason", value: payload.reason }],
            records: list.records,
            warnings: [...(list.changed ? [changedNote(payload.recordType, list.changed)] : []), ...(reassignmentApprovalRequired ? ["Your workspace also asks a manager to approve owner changes. They get the request after you confirm."] : [])],
            blocked: newOwner ? list.blocked : "The new owner is no longer an active user.",
            confirmLabel: "Change owner",
          };
        },
        async confirm({ actor }, payload) {
          await assertMayChangeRecords(actor, payload.recordType);
          await assertActivePerson(actor.tenantId, payload.newOwnerId);
          const ids = [...(await recordsById(actor, payload.recordType, payload.ids)).keys()];
          await assertCanChangeOwner(actor, upper(payload.recordType), ids);
          const done = await bulkReassignRecordOwners(actor as any, upper(payload.recordType), ids, { newOwnerId: payload.newOwnerId, reason: payload.reason });
          const failed = payload.ids.length - done.reassigned - done.pendingApproval;
          const words = [done.reassigned && `The owner was changed on ${manyOf(payload.recordType, done.reassigned)}.`, done.pendingApproval && `${manyOf(payload.recordType, done.pendingApproval)}: waiting for a manager's approval.`, failed && `${manyOf(payload.recordType, failed)} couldn't be changed.`].filter(Boolean).join(" ");
          if (!done.reassigned && !done.pendingApproval) throw new ToolError(words);
          return { message: words };
        },
      },
    }),
    defineSensitiveTool({
      name: "update_records",
      title: "Change one field on many records",
      description: `Asks to set one field to the same value on up to ${MAX_REQUEST_RECORDS} leads or opportunities. ${CONFIRMED} For a single record use update_lead, update_opportunity or move_opportunity_stage.`,
      version: 1, callers: EVERYONE, permission: BY_RECORD, choices: ["recordType", "field"],
      input: z.strictObject({
        recordType, recordIds,
        field: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,150}$/).describe("Leads: status, source, company. Opportunities: stageId, priority, amount, expectedCloseDate. Or customFields.<key> from describe_fields"),
        value: z.union([z.string().max(5_000), z.number(), z.boolean(), z.null(), z.array(z.string().max(500)).max(100)]).describe("The new value; null empties the field"),
        note: z.string().trim().min(1).max(1_000).optional().describe("Needed as the reason when moving opportunities to a closed stage"),
      }),
      request: {
        async prepare({ caller, writer }, input) {
          // "All of them have this value already" would confirm a guessed number.
          const customKey = input.field.startsWith("customFields.") ? input.field.slice("customFields.".length) : null;
          if ((!caller.showContacts && isContactKey(input.field)) || (customKey && (await closedCustomFields(caller, [customKey])).size)) {
            throw new ToolError("Nothing was prepared: that field holds contact details or an identity or account number, which are hidden from you. The person can change it in the CRM.");
          }
          await assertMayChangeRecords(writer, input.recordType);
          if (input.recordType === "lead") assertLeadAction(writer, "edit");
          await requireRecords(writer, input.recordType, input.recordIds);
          const plan = await previewBulkFieldUpdate(writer as any, { module: upper(input.recordType), field: input.field, value: input.value, selection: { ids: input.recordIds } });
          // Why, in the CRM's fixed words and as a number: never which record or what is in it.
          const refused = plan.refused.map((group) => `${group.count} × ${BULK_REFUSAL_LABELS[group.reason]}`).join("; ");
          if (!plan.ids.length) throw new ToolError(`Nothing was prepared: ${refused || "all of them have this value already"}.`);
          const rows = await recordsById(writer, input.recordType, plan.ids);
          return {
            payload: {
              recordType: input.recordType as RecordType, ids: plan.ids, field: plan.field.key, value: input.value, note: input.note ?? null,
              // Only a fingerprint of the old value: enough to see that it changed in the meantime.
              before: Object.fromEntries(plan.ids.map((id) => [id, sha256(fieldValue(rows.get(id), plan.field.key))])),
            },
            recordType: upper(input.recordType), recordIds: plan.ids,
          };
        },
        async preview(people, payload) {
          const plan = await previewBulkFieldUpdate(people.actor as any, { module: upper(payload.recordType), field: payload.field, value: payload.value, selection: { ids: payload.ids } });
          const after = await shownValue(people.viewer, plan.valueLabel);
          const shown = new Map<string, string>();
          for (const [id, row] of await recordsById(people.viewer, payload.recordType, payload.ids)) shown.set(id, await shownValue(people.viewer, fieldWords(row, payload.field)));
          const willChange = new Set(plan.ids);
          const list = await requestRecords(people, payload.recordType, payload.ids, (row, id) => ({
            before: shown.get(id), after: willChange.has(id) ? after : null, changed: sha256(fieldValue(row, payload.field)) !== payload.before[id], note: willChange.has(id) ? null : "Can't be changed, or has this value already",
          }));
          return {
            summary: `Change ${plan.field.label} on ${manyOf(payload.recordType, plan.ids.length)}`,
            facts: [{ label: plan.field.label, value: after }, ...(payload.note ? [{ label: "Note", value: payload.note }] : [])],
            records: list.records,
            warnings: list.changed ? [changedNote(payload.recordType, list.changed)] : [],
            blocked: list.blocked ?? (plan.ids.length ? null : "None of these records can be changed any more, or all of them have this value already."),
            confirmLabel: "Change records",
          };
        },
        async confirm({ actor }, payload) {
          await assertMayChangeRecords(actor, payload.recordType);
          if (payload.recordType === "lead") assertLeadAction(actor, "edit");
          const done = await applyBulkFieldUpdate(actor as any, { module: upper(payload.recordType), field: payload.field, value: payload.value, ids: payload.ids, note: payload.note ?? undefined });
          const refused = done.refused.reduce((sum, group) => sum + group.count, 0);
          if (!done.changed) throw new ToolError(`Nothing was changed: ${done.same ? `${manyOf(payload.recordType, done.same)} had this value already` : "none of the records could be changed"}.`);
          return { message: [`${manyOf(payload.recordType, done.changed)} changed.`, done.same && `${done.same} had this value already.`, refused && `${refused} couldn't be changed.`, "It can be undone for 30 days."].filter(Boolean).join(" ") };
        },
      },
    }),
    defineSensitiveTool({
      name: "export_records",
      title: "Export records to a file",
      description: `Asks for a file (CSV) of the leads or opportunities that match. ${CONFIRMED} The file is made for the person, in the CRM under Exports; it is never sent to you.`,
      version: 1, callers: PERSON, permission: BY_RECORD, choices: ["recordType", "match"],
      input: z.strictObject({
        recordType, search: z.string().trim().min(2).max(200).optional(), typeId: plainId("Opportunities only: a type's id from list_opportunity_types").optional(), ...filtersInput,
      }),
      request: {
        async prepare({ caller, reader, writer }, input) {
          await assertMayChangeRecords(writer, input.recordType, "read");
          if (input.typeId && input.recordType !== "opportunity") throw new ToolError("Nothing was prepared: typeId is for opportunities only.");
          await assertExportAllowed(writer as any, exportModule(input.recordType));
          const payload: ExportPayload = { recordType: input.recordType, search: input.search ?? null, typeId: input.typeId ?? null, groups: filterGroups(input) };
          await assertOpenFields(caller, input.recordType === "lead" ? "leads" : "opportunities", payload.groups);
          // With the reader's eyes: a condition on a hidden phone number must not answer "yes, there is one".
          if (!(await countRecords(reader, payload))) throw new ToolError("Nothing was prepared: no records match.");
          return { payload, recordType: upper(input.recordType), recordIds: [] };
        },
        async preview({ viewer }, payload) {
          const total = await countRecords(viewer, payload);
          const type = payload.typeId ? (await listOpportunityTypesForTenant(viewer as any)).find((entry: any) => entry.id === payload.typeId)?.name ?? "Not available" : null;
          const conditions = await Promise.all(payload.groups.flatMap((group) => group.conditions.map(async (condition: any) => {
            const value = condition.field === "ownerId" && typeof condition.value === "string" && !condition.value.startsWith("@") ? (await personName(viewer.tenantId, condition.value)) ?? "someone who left" : condition.value;
            return `${condition.field} ${String(condition.operator ?? "equals").replaceAll("_", " ")}${value === undefined ? "" : ` ${Array.isArray(value) ? value.join(", ") : String(value)}`}`;
          })));
          const any = payload.groups.some((group) => group.logic === "OR");
          return {
            summary: `Export ${payload.recordType === "lead" ? "leads" : "opportunities"} to a file`,
            facts: [
              { label: "Records now", value: total.toLocaleString("en-IN"), live: true }, ...(type ? [{ label: "Type", value: String(type) }] : []), ...(payload.search ? [{ label: "Search", value: payload.search }] : []),
              { label: "Conditions", value: conditions.length ? conditions.join(any ? " or " : " and ") : "None: every record you can see" },
            ],
            records: [], warnings: ["The file has every column you may export, phone numbers and emails included. It stays in the CRM under Exports; the AI app doesn't get it."],
            blocked: total ? null : "No records match any more.", confirmLabel: "Export",
          };
        },
        async confirm({ actor }, payload) {
          await assertMayChangeRecords(actor, payload.recordType, "read");
          const made = await createExportRequestForUser(actor as any, { moduleName: exportModule(payload.recordType), exportType: "CSV", filters: { urlFilters: JSON.stringify(payload.groups), q: payload.search, ...(payload.typeId ? { opportunityTypeId: payload.typeId } : {}) } });
          return { message: made?.status === "PENDING_APPROVAL" ? "The export waits for an admin's approval, because it has a sensitive column." : "The file is being made. It will be in the CRM under Exports." };
        },
      },
    }),
    defineSensitiveTool({
      name: "send_email",
      title: "Send an email",
      description: `Asks to send one email to a lead's (or an opportunity's lead's) own address, from the CRM. ${CONFIRMED} You never see or choose the address.`,
      version: 1, callers: EVERYONE, permission: BY_RECORD, choices: ["recordType"],
      input: z.strictObject({
        recordType, recordId: z.string().regex(/^(?:(?:lead|opportunity):)?[A-Za-z0-9_-]{1,64}$/).transform((id) => id.slice(id.indexOf(":") + 1)),
        subject: z.string().trim().min(1).max(300).regex(/^[^\r\n]*$/), text: z.string().trim().min(1).max(10_000).describe("Plain text, ready to send. An empty line starts a new paragraph. No placeholders."),
      }),
      request: {
        async prepare({ writer }, input) {
          await assertMayChangeRecords(writer, input.recordType, "read");
          await oneRecord(writer, input.recordType, input.recordId);
          // The CRM would fill these in when it sends, so the person would confirm something else than what goes out.
          if (/\{\{|\}\}/.test(input.subject + input.text)) throw new ToolError("Nothing was prepared: write the finished text, without {{…}} placeholders.");
          const payload = { recordType: input.recordType as RecordType, recordId: input.recordId, subject: input.subject, text: input.text };
          const context = await getManualEmailContext(writer, { entityType: upper(input.recordType), entityId: input.recordId });
          if (context.blocked) throw new ToolError(`Nothing was prepared: ${context.blocked.message}`);
          await previewManualEmail(writer, emailInput(payload));
          return { payload: { ...payload, to: sha256(context.recipient) }, recordType: upper(input.recordType), recordIds: [input.recordId] };
        },
        async preview({ viewer, actor }, payload) {
          await assertMayChangeRecords(viewer, payload.recordType, "read");
          const row = await oneRecord(viewer, payload.recordType, payload.recordId);
          const record = { entityType: upper(payload.recordType), entityId: payload.recordId };
          const context = await getManualEmailContext(viewer, record);
          // Whether an admin must approve depends on who sends it: for an agent, the person it runs as.
          const sending = viewer.id === actor.id ? context : await getManualEmailContext(actor, record);
          const shown = await previewManualEmail(viewer, emailInput(payload));
          const sender = context.from.mode === "PICK" ? context.from.senders.find((entry) => context.from.mode === "PICK" && entry.id === context.from.defaultSenderId) : context.from.mode === "WORKSPACE_DEFAULT" ? context.from : null;
          return {
            summary: "Send an email", facts: [],
            message: { channel: "EMAIL", to: context.recipient ?? "No address you can see", from: sender ? [sender.name, sender.address].filter(Boolean).join(" · ") : null, subject: shown.subject, body: shown.text },
            records: [{ id: payload.recordId, name: recordName(payload.recordType, row), href: recordLink(payload.recordType, payload.recordId) }],
            warnings: [...(sha256(context.recipient) !== payload.to ? ["The email address changed after this was prepared."] : []), ...(sending.approvalRequired ? ["Your workspace also asks an admin to approve single emails. They get it after you confirm."] : [])],
            blocked: context.blocked?.message ?? sending.blocked?.message ?? (context.from.mode === "UNAVAILABLE" ? context.from.message : null),
            confirmLabel: "Send email",
          };
        },
        async confirm({ actor }, payload) {
          await assertMayChangeRecords(actor, payload.recordType, "read");
          const sent = await sendManualRecordEmail(actor, emailInput(payload));
          if (sent.status === "SUPPRESSED") throw new ToolError("The email wasn't sent: this address can't receive email from this workspace.");
          return { message: sent.status === "PENDING_APPROVAL" ? "The email waits for an admin's approval." : "The email is on its way." };
        },
      },
    }),
    defineTool({
      name: "list_whatsapp_templates",
      title: "WhatsApp templates for a lead",
      description: "The approved WhatsApp templates that can be sent to a lead, with their text and the blanks you may fill in. Outside 24 hours after the lead's last message, only a template can be sent.",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "leads", need: "write" },
      input: z.strictObject({ leadId: recordId("lead"), opportunityId: recordId("opportunity", "The opportunity the message is about, when a template needs one").optional() }),
      async run({ reader }, input) {
        await oneRecord(reader, "lead", input.leadId);
        const chat = (await listChats(reader, { leadId: input.leadId })).chats[0];
        const numbers = (await unreadChats(reader)).numbers;
        const numberId = chat?.number.id ?? (numbers.find((number) => number.isDefault) ?? numbers[0])?.id;
        if (!numberId) throw new ToolError("No WhatsApp number is connected that this account may write from.");
        const form = await chatTemplateForm(reader, { numberId, leadId: input.leadId, opportunityId: input.opportunityId ?? null });
        const usable = form.templates.filter((template) => !template.setupNeeded).slice(0, 100);
        return {
          data: {
            canSendPlainText: chat?.window.open ?? false,
            ...(form.chooseOpportunity ? { opportunities: form.opportunities.slice(0, 20).map((entry) => compact({ id: entry.id, title: entry.name })) } : {}),
            templates: usable.map((template) => compact({
              id: template.id, name: template.name, language: template.language, category: template.category, ...compact(templateMessage(template, {})),
              blanks: template.blanks.filter((blank) => blank.editable).map((blank) => compact({ key: blank.key, filledWith: (template.values as Record<string, unknown>)[blank.key] })), needsOpportunity: template.usesOpportunity || null,
            })),
          },
          recordType: "LEAD", recordIds: [input.leadId],
        };
      },
    }),
    defineSensitiveTool({
      name: "send_whatsapp_message",
      title: "Send a WhatsApp message",
      description: `Asks to send one WhatsApp message to a lead: plain text within 24 hours of the lead's last message, otherwise a template from list_whatsapp_templates. ${CONFIRMED} You never see or choose the number.`,
      version: 1, callers: EVERYONE, permission: { module: "leads", need: "write" },
      input: z.strictObject({
        leadId: recordId("lead"), text: z.string().trim().min(1).max(4_096).optional(), templateId: plainId("A template's id from list_whatsapp_templates").optional(),
        values: z.record(z.string().max(120), z.string().trim().min(1).max(1_024)).optional().describe("The template's blanks, by key"), opportunityId: recordId("opportunity").optional(),
      }),
      request: {
        async prepare({ writer }, input) {
          if (!input.text === !input.templateId) throw new ToolError("Nothing was prepared: give either text or templateId.");
          if (input.text && (input.values || input.opportunityId)) throw new ToolError("Nothing was prepared: values and opportunityId are for templates only.");
          await oneRecord(writer, "lead", input.leadId);
          // The chat this message would go into. An empty one appears nowhere until something is sent.
          const { conversationId } = await openLeadChat(writer, { leadId: input.leadId });
          const payload: WhatsAppPayload = { leadId: input.leadId, conversationId, text: input.text ?? null, templateId: input.templateId ?? null, values: {}, opportunityId: input.opportunityId ?? null };
          if (payload.templateId) {
            const { chat, form, template } = await findTemplate(writer, { ...payload, templateId: payload.templateId });
            if (!chat.canTemplate) throw new ToolError(`Nothing was prepared: ${chat.templateRefusal ?? "this chat can't get messages now."}`);
            if (!template) throw new ToolError("Nothing was prepared: there is no such template for this lead. list_whatsapp_templates has them.");
            if (template.usesOpportunity && form.chooseOpportunity && !payload.opportunityId) throw new ToolError("Nothing was prepared: this template is about an opportunity and the lead has several. Give opportunityId; list_whatsapp_templates shows them.");
            payload.values = templateValues(template, input.values ?? {});
            const open = missingTemplateValues(template.components as TemplateComponent[], { ...template.values, ...payload.values }, template.category);
            if (open.length) throw new ToolError(`Nothing was prepared: these blanks are empty: ${open.map((field) => blankName(field.key)).join(", ")}.`);
          } else {
            const chat = await getChat(writer, conversationId);
            if (!chat.canText) throw new ToolError(`Nothing was prepared: ${chat.textRefusal ?? "this chat can't get messages now."} A template may still be possible: list_whatsapp_templates.`);
          }
          return { payload, recordType: "LEAD", recordIds: [input.leadId] };
        },
        async preview({ viewer }, payload) {
          const lead = await oneRecord(viewer, "lead", payload.leadId);
          const found = payload.templateId ? await findTemplate(viewer, { ...payload, templateId: payload.templateId }) : { chat: await getChat(viewer, payload.conversationId), form: null, template: null };
          const { chat, template } = found;
          const refusal = payload.templateId ? (template ? (chat.canTemplate ? null : chat.templateRefusal) : "This template can't be sent any more.") : chat.canText ? null : chat.textRefusal;
          return {
            summary: "Send a WhatsApp message", facts: template ? [{ label: "Template", value: template.name }] : [],
            message: {
              channel: "WHATSAPP", to: chat.chat.phone ?? "Number hidden from you", from: [chat.chat.number.name, chat.chat.number.phone].filter(Boolean).join(" · ") || null,
              ...(template ? templateMessage(template, payload.values) : { body: payload.text ?? "" }),
            },
            records: [{ id: payload.leadId, name: recordName("lead", lead), href: recordLink("lead", payload.leadId) }],
            warnings: [], blocked: (payload.templateId && template && chat.canTemplate) || (!payload.templateId && chat.canText) ? null : refusal ?? "This chat can't get messages now.",
            confirmLabel: "Send message",
          };
        },
        async confirm({ actor, requestId }, payload) {
          // The key makes the CRM's own sender refuse a second copy, whatever happens here.
          const idempotencyKey = `mcp-${requestId}`;
          await sendChatMessage(actor, payload.conversationId, payload.templateId
            ? { kind: "TEMPLATE", templateId: payload.templateId, values: payload.values, opportunityId: payload.opportunityId, idempotencyKey }
            : { kind: "TEXT", body: payload.text ?? "", idempotencyKey });
          return { message: "The WhatsApp message was handed over for sending. The chat shows when it is delivered." };
        },
      },
    }),
    defineSensitiveTool({
      name: "start_call",
      title: "Start a call",
      description: `Asks to call a lead or an opportunity's lead through the workspace's phone system, for the signed-in person to speak. ${CONFIRMED} You never see the number.`,
      version: 1, callers: PERSON, workspaceModules: ["TELEPHONY"], permission: BY_RECORD, choices: ["recordType"],
      input: z.strictObject({ recordType, recordId: z.string().regex(/^(?:(?:lead|opportunity):)?[A-Za-z0-9_-]{1,64}$/).transform((id) => id.slice(id.indexOf(":") + 1)) }),
      request: {
        async prepare({ writer }, input) {
          await assertMayChangeRecords(writer, input.recordType, "read");
          await oneRecord(writer, input.recordType, input.recordId);
          const payload = { recordType: input.recordType as RecordType, recordId: input.recordId };
          const problem = await callProblem(writer, payload);
          if (problem) throw new ToolError(`Nothing was prepared: ${problem}`);
          return { payload, recordType: upper(input.recordType), recordIds: [input.recordId] };
        },
        async preview({ viewer }, payload) {
          await assertMayChangeRecords(viewer, payload.recordType, "read");
          const row = await oneRecord(viewer, payload.recordType, payload.recordId);
          const phone = payload.recordType === "lead" ? row.phone : row.lead?.phone;
          return {
            summary: "Start a call", facts: [{ label: "Number", value: phone ? String(phone) : "Hidden from you; the CRM dials it" }],
            records: [{ id: payload.recordId, name: recordName(payload.recordType, row), href: recordLink(payload.recordType, payload.recordId) }],
            warnings: ["The call starts as soon as you confirm. Your own phone rings as usual."], blocked: await callProblem(viewer, payload), confirmLabel: "Start call",
          };
        },
        async confirm({ actor }, payload) {
          await assertMayChangeRecords(actor, payload.recordType, "read");
          await oneRecord(actor, payload.recordType, payload.recordId);
          const call = await buildClickToCallPayloadForTenant(actor as any, callTarget(payload));
          if (call.blocked) throw new ToolError(CALL_BLOCKED[String(call.blockReason)] ?? "This call isn't allowed now.");
          if (!call.success) throw new ToolError(call.executed ? "The phone system didn't start the call." : "No phone system is set up that can start calls.");
          return { message: "The call was started." };
        },
      },
    }),
    defineTool({
      name: "my_requests",
      title: "State of my requests",
      description: "The actions you asked for that need a person's confirmation, newest first: waiting, done, not done, rejected or expired, and what came of them.",
      version: 1, level: "read", callers: EVERYONE, permission: { none: "Only requests made through this same connection of the same person." },
      input: z.strictObject({ limit: z.int().min(1).max(50).default(20) }),
      async run({ caller }, { limit }) {
        const rows = await requestsOfCaller(caller, limit);
        return {
          data: { requests: rows.map((row) => compact({ requestId: row.id, action: row.tool, state: row.state, records: row.recordIds.length || null, recordIds: row.recordIds.slice(0, 20), recordType: row.recordType, result: row.result?.message, askedAt: row.createdAt, expiresAt: row.state === "WAITING" ? row.expiresAt : null, decidedAt: row.decidedAt, confirmIn: row.state === "WAITING" ? requestLink(row.id) : null })) },
          count: 0,
        };
      },
    }),
  ],
};

/** A field's stored value on a list row; a field hidden from the person is simply missing. */
function fieldValue(row: any, key: string): unknown {
  const value = key.startsWith("customFields.") ? row?.customFields?.[key.slice("customFields.".length)] : row?.[key];
  return value ?? null;
}

/** The same in words: a stage by its name. */
function fieldWords(row: any, key: string): unknown {
  return key === "stageId" ? row?.stage?.label ?? row?.stage?.name ?? null : fieldValue(row, key);
}
