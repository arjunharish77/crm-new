import { z } from "zod";
import {
  assertRecordVisibleForUser, createActivityForTenant, createNoteForTenant,
  getLeadForTenant, getOpportunityForTenant, listOpportunityTypesForTenant, updateLeadForTenant, updateOpportunityForTenant,
} from "@/lib/server/crm";
import { runCapture } from "@/lib/server/capture/capture";
import { canSeeLead, canSeeOpportunity } from "@/lib/server/capture/view";
import { CONTACT_LEFT, logCallDispositionForTenant } from "@/lib/server/dispositions";
import { leftOutWarnings } from "@/lib/capture/left-out";
import { customCaptureField } from "@/lib/capture/rules";
import { MOST_TITLE } from "@/lib/record-input";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import type { McpCaller } from "@/lib/server/mcp/access";
import { assertActivePerson, assertCustomFields, assertMayChangeFields, readWhen } from "@/lib/server/mcp/change-checks";
import { changeAndAsk, contactFieldsAmong, contactRequest, splitContacts, type ChangeInput } from "@/lib/server/mcp/contact-change";
import { portalHearsOf, STAGE_WAITS, stageRequest, type StagePayload } from "@/lib/server/mcp/stage-request";
import { recordAccessLevel } from "@/lib/server/record-scope";
import { assertTaskLinksAllowed } from "@/lib/server/task-links";
import { createTaskForTenant, getTaskForTenant, updateTaskForTenant } from "@/lib/server/tasks";
import { assertLeadAction, assertOpportunityRecordsAction, assertTypedAction } from "@/lib/server/template-access";
import { compact, customFieldsInput, personId, plainId, recordId } from "@/mcp/inputs";
import { recordLink } from "@/mcp/links";
import { withOpenLinks, withOpenTaskLinks } from "@/lib/server/mcp/open-links";
import { leadShape, opportunityShape, taskShape } from "@/mcp/shapes";
import { defineTool, ToolError, type McpModule, type ToolContext } from "@/mcp/types";

// Changes that are done at once (level "everyday"): the ones a person makes all day and can put right
// again. Each goes through the CRM's own function as that person, so its rules, history, automations and
// notifications are the same as on the screen. What comes back is read again with the reader's eyes.
// Two things wait for a person (SVC-10): a changed phone or email of a record that is there (contact-change.ts), and,
// unless the workspace allows it, every message or call a change would set off (lib/server/ai-origin.ts).

type User = any;
const EVERYONE = ["PERSON", "AGENT"] as const;
const text = (max: number, what?: string) => (what ? z.string().trim().min(1).max(max).describe(what) : z.string().trim().min(1).max(max));
/** A name, company or source: how much of it a lead holds is the CRM's own rule (lib/record-input.ts). */
const MOST_SENT = 2_000;
const emptied = (max: number, what: string) => z.string().trim().max(max).nullable().describe(`${what}. null empties it.`);
const when = z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/)
  .describe("A date and time such as 2026-12-27T15:00. Without a time zone it is the workspace's own time; without a time, 09:00.");
const day = z.iso.date().describe("A date such as 2026-12-27");
const customFields = customFieldsInput;
const priority = z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]);

const given = (input: Record<string, unknown>, leaveOut: readonly string[]) => Object.fromEntries(Object.entries(input).filter(([key, value]) => value !== undefined && !leaveOut.includes(key)));
const somethingToChange = (changes: Record<string, unknown>) => {
  if (!Object.keys(changes).length) throw new ToolError("Say what to change.");
};

async function leadAnswer({ caller, reader }: ToolContext, id: string, done: string, more: object = {}) {
  const row = await getLeadForTenant(reader as User, id);
  return { data: { done, ...more, lead: row ? leadShape(caller, row) : { id, url: recordLink("lead", id) } }, recordType: "LEAD", recordIds: [id] };
}
async function opportunityAnswer({ caller, reader }: ToolContext, id: string, done: string, more: object = {}) {
  const row = await getOpportunityForTenant(reader as User, id);
  return { data: { done, ...more, opportunity: row ? opportunityShape(caller, (await withOpenLinks(reader, [row as any]))[0]) : { id, url: recordLink("opportunity", id) } }, recordType: "OPPORTUNITY", recordIds: [id] };
}
async function taskAnswer({ reader }: ToolContext, id: string, done: string) {
  const row = await getTaskForTenant(reader as User, id);
  return { data: { done, task: row ? taskShape(await withOpenTaskLinks(reader, row as any)) : { id, url: recordLink("task", id) } }, recordType: "TASK", recordIds: [id] };
}

/** The records something is linked to must be ones the account can open, whatever its record access. */
async function openLinks(user: User, links: { leadId?: string; opportunityId?: string }) {
  if (links.leadId) await assertRecordVisibleForUser(user, "LEAD", links.leadId);
  if (links.opportunityId) {
    await assertFeatureEnabled(user.tenantId, "opportunityEnabled");
    await assertRecordVisibleForUser(user, "OPPORTUNITY", links.opportunityId);
  }
}

async function ownOpportunity(user: User, id: string) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled");
  const row = await getOpportunityForTenant(user, id);
  if (!row) throw new Error("OPPORTUNITY_NOT_FOUND");
  await assertOpportunityRecordsAction(user, "edit", [id]);
  return row;
}

async function typeWithStages(user: User, typeId: string) {
  const type = (await listOpportunityTypesForTenant(user)).find((entry: any) => entry.id === typeId);
  if (!type || type.isActive === false) throw new ToolError("Nothing was changed: there is no such opportunity type. list_opportunity_types has them.");
  return type;
}

const taskFields = {
  description: emptied(5_000, "What has to be done"),
  priority,
  dueAt: when.nullable(),
  reminderAt: when.nullable().describe("When to remind the owner; same form as dueAt"),
};

async function taskTimes(tenantId: string, input: { dueAt?: string | null; reminderAt?: string | null }) {
  const result: { dueAt?: string | null; reminderAt?: string | null } = {};
  for (const key of ["dueAt", "reminderAt"] as const) {
    if (input[key] !== undefined) result[key] = input[key] === null ? null : await readWhen(tenantId, input[key]);
  }
  return result;
}

async function ownTask(user: User, id: string) {
  const task = await getTaskForTenant(user, id);
  if (!task) throw new Error("TASK_NOT_FOUND");
  return task;
}

// A person's own leads stay with them, as on the screen. So do those of an agent that works with one person's
// or team's records, or it couldn't open what it made. Any other agent's go through the assignment rules.
const creatorOwns = (caller: McpCaller) => caller.kind === "PERSON" || recordAccessLevel(caller.user as never) !== "ALL";

async function mayDo(check: () => unknown) {
  try { await check(); return true; } catch { return false; }
}

export const changesModule: McpModule = {
  key: "changes",
  label: "Create and change records",
  tools: [
    defineTool({
      name: "create_lead",
      title: "Create a lead",
      description: "Creates one lead, owned by the signed-in person (for an agent, by the person whose records it works with, or as the workspace assigns new leads). Somebody who is a lead already isn't entered twice: that lead is updated by the workspace's capture rules, except its phone and email, and the answer says so. A message or call the workspace sends new leads waits for a person's confirm unless the workspace allows it; the answer then has contactWaiting.",
      version: 1, level: "everyday", overwrites: true, callers: EVERYONE, permission: { module: "leads", need: "write" }, choices: ["status", "source"],
      input: z.strictObject({
        name: text(MOST_SENT), phone: text(40, "With the country code, e.g. +91…").optional(), email: text(MOST_SENT, "As it was given to you. One that isn't a valid address is left out of the lead and kept on its timeline, and the answer says so").optional(), company: text(MOST_SENT).optional(),
        source: text(MOST_SENT, "Where the lead came from").optional(), status: text(80, "A key from list_lead_statuses; left out, the workspace's first one").optional(), customFields,
      }),
      async run(context, input) {
        const user = context.writer as User;
        assertLeadAction(user, "create");
        await assertCustomFields(user, "LEAD", input.customFields);
        // On a lead that is there, a phone or email is neither filled in nor replaced here: that takes a person's confirm.
        const contacts = ["phone", "email", ...(await contactFieldsAmong(user, "lead", Object.keys(input.customFields ?? {}), null)).map((field) => customCaptureField(field.key))];
        const { answer, outcome } = await runCapture({
          actor: user, origin: { way: "AI_APP", unproven: contacts }, lead: { values: given(input, []) }, creatorOwns: creatorOwns(context.caller),
          canOpenLead: async (id, tx) => (await canSeeLead(user, id, tx)) && mayDo(() => assertLeadAction(user, "edit")),
          answer: ({ lead }) => ({ id: lead!.leadId, result: lead!.result, warnings: leftOutWarnings(lead!.left) }),
        });
        if (answer.result !== "CREATED" && !(await canSeeLead(user, answer.id))) {
          return { data: { done: "Nothing was created: this person is a lead already, one that isn't open to this account. Somebody else works on it." }, recordType: "LEAD", recordIds: [] };
        }
        // Whether it differs from what is there isn't said: with contact details hidden, that would confirm a guess.
        const leftAlone = contacts.some((key) => outcome?.lead?.fields.some((field) => field.key === key)) ? " Its phone and email were left as they are; to change them use update_lead, which a person confirms." : "";
        return leadAnswer(context, answer.id, answer.result === "CREATED" ? "The lead was created." : `Nobody was entered twice: this person was a lead already. ${answer.result === "UPDATED" ? "That lead was updated by the workspace's capture rules." : "Nothing on that lead was changed."}${leftAlone}`, answer.warnings.length ? { warnings: answer.warnings } : {});
      },
    }),
    defineTool({
      name: "update_lead",
      title: "Change a lead",
      description: "Changes only the fields you give, on one lead, and replaces what was there. Name, company, source, status and other fields change at once. A new, changed or emptied phone or email (also in a custom field) doesn't: a person confirms it in the CRM first, and the answer says what waits. The owner can't be changed here.",
      version: 1, level: "everyday", overwrites: true, request: contactRequest, callers: EVERYONE, permission: { module: "leads", need: "write" }, choices: ["status", "source"],
      input: z.strictObject({
        leadId: recordId("lead"), name: text(MOST_SENT).optional(), phone: emptied(40, "With the country code").optional(), email: z.union([z.email().max(254), z.null()]).optional(),
        company: emptied(MOST_SENT, "Company").optional(), source: emptied(MOST_SENT, "Source").optional(), status: text(80, "A key from list_lead_statuses").optional(), customFields,
      }),
      async run(context, input) {
        const user = context.writer as User;
        assertLeadAction(user, "edit");
        const changes = given(input, ["leadId"]);
        somethingToChange(changes);
        await assertRecordVisibleForUser(user, "LEAD", input.leadId);
        assertMayChangeFields(user, "LEAD", Object.keys(changes));
        await assertCustomFields(user, "LEAD", input.customFields);
        const parts = await splitContacts(context.caller, "lead", input.leadId, changes as ChangeInput);
        const { done, ...more } = await changeAndAsk(context, parts, "The lead was changed.", async () => {
          if (!(await updateLeadForTenant(user, input.leadId, parts.rest))) throw new Error("LEAD_NOT_FOUND");
        });
        return leadAnswer(context, input.leadId, done, more);
      },
    }),
    defineTool({
      name: "create_opportunity",
      title: "Create an opportunity",
      description: "Creates one opportunity on a lead, owned by the signed-in person. Where the workspace's capture rules say that the lead has this opportunity already, that one is updated instead, and the answer says so.",
      version: 1, level: "everyday", overwrites: true, callers: EVERYONE, permission: { module: "opportunities", need: "write" }, choices: ["priority"],
      input: z.strictObject({
        leadId: recordId("lead"), typeId: plainId("From list_opportunity_types"), title: text(MOST_TITLE), stageId: plainId("A stage of that type; left out, its first one").optional(),
        amount: z.number().min(0).max(1e12).optional(), expectedCloseDate: day.optional(), priority: priority.optional(), customFields,
      }),
      async run(context, input) {
        const user = context.writer as User;
        await assertFeatureEnabled(user.tenantId, "opportunityEnabled");
        await assertTypedAction(user, "opportunities", "create", [input.typeId]);
        await assertRecordVisibleForUser(user, "LEAD", input.leadId);
        const type = await typeWithStages(user, input.typeId);
        if (input.stageId && !type.stages.some((stage: any) => stage.id === input.stageId)) throw new ToolError("Nothing was changed: that stage doesn't belong to this opportunity type.");
        await assertCustomFields(user, "OPPORTUNITY", input.customFields, input.typeId);
        const { typeId, ...rest } = given(input, []) as any;
        const { answer } = await runCapture({
          actor: user, origin: { way: "AI_APP", unproven: (await contactFieldsAmong(user, "opportunity", Object.keys(input.customFields ?? {}), input.typeId)).map((field) => customCaptureField(field.key)) }, opportunity: { leadId: input.leadId, typeId, values: rest }, creatorOwns: creatorOwns(context.caller),
          canOpenOpportunity: async (id, tx) => (await canSeeOpportunity(user, id, tx)) && mayDo(() => assertOpportunityRecordsAction(user, "edit", [id], tx)),
          answer: ({ opportunity }) => ({ id: opportunity!.opportunityId, result: opportunity!.result }),
        });
        const done = { CREATED: "The opportunity was created.", UPDATED: "The lead had this opportunity already. It was updated by the workspace's capture rules.", REOPENED: "The lead had this opportunity already. It was opened again.", UNCHANGED: "The lead had this opportunity already. Nothing on it was changed." }[answer.result];
        if (answer.result !== "CREATED" && !(await getOpportunityForTenant(user, answer.id))) return { data: { done: "Nothing was created: the lead has this opportunity already, one that isn't open to this account." }, recordType: "OPPORTUNITY", recordIds: [] };
        return opportunityAnswer(context, answer.id, done);
      },
    }),
    defineTool({
      name: "update_opportunity",
      title: "Change an opportunity",
      description: "Changes only the fields you give, on one opportunity, and replaces what was there. A phone number or email in a custom field waits for a person's confirm in the CRM; the rest changes at once. To move it to another stage use move_opportunity_stage; the owner can't be changed here.",
      version: 1, level: "everyday", overwrites: true, request: contactRequest, callers: EVERYONE, permission: { module: "opportunities", need: "write" }, choices: ["priority"],
      input: z.strictObject({
        opportunityId: recordId("opportunity"), title: text(MOST_TITLE).optional(), amount: z.number().min(0).max(1e12).nullable().optional(),
        expectedCloseDate: day.nullable().optional(), priority: priority.optional(), customFields,
      }),
      async run(context, input) {
        const user = context.writer as User;
        const changes = given(input, ["opportunityId"]);
        somethingToChange(changes);
        const row = await ownOpportunity(user, input.opportunityId);
        assertMayChangeFields(user, "OPPORTUNITY", Object.keys(changes), row.opportunityTypeId);
        await assertCustomFields(user, "OPPORTUNITY", input.customFields, row.opportunityTypeId);
        const parts = await splitContacts(context.caller, "opportunity", input.opportunityId, changes as ChangeInput);
        const { done, ...more } = await changeAndAsk(context, parts, "The opportunity was changed.", async () => {
          if (!(await updateOpportunityForTenant(user, input.opportunityId, parts.rest, { stageRules: true }))) throw new Error("OPPORTUNITY_NOT_FOUND");
        });
        return opportunityAnswer(context, input.opportunityId, done, more);
      },
    }),
    defineTool({
      name: "move_opportunity_stage",
      title: "Move an opportunity to another stage",
      description: "Moves one opportunity to another stage of its own type. A closed stage (won or lost) needs a reason, which is kept in its history; ask the person for it. Where list_opportunity_types gives reasons for the stage, use one of those words for word. If the answer says fields have to be filled in first, ask for them and use update_opportunity. Where the applicant hears of a new stage from a portal, a person confirms the move in the CRM first; the answer then says that it waits.",
      version: 1, level: "everyday", overwrites: true, request: stageRequest, callers: EVERYONE, permission: { module: "opportunities", need: "write" },
      input: z.strictObject({ opportunityId: recordId("opportunity"), stageId: plainId("A stage's id from list_opportunity_types"), reason: text(1_000, "Why it was won or lost").optional() }),
      async run(context, input) {
        const user = context.writer as User;
        const row = await ownOpportunity(user, input.opportunityId);
        assertMayChangeFields(user, "OPPORTUNITY", ["stageId"], row.opportunityTypeId);
        const stage = (await typeWithStages(user, row.opportunityTypeId)).stages.find((entry: any) => entry.id === input.stageId);
        if (!stage) throw new ToolError("Nothing was changed: that stage doesn't belong to this opportunity's type.");
        if (row.stageId === stage.id) throw new ToolError("The opportunity is already in that stage.");
        if (stage.isClosed && !input.reason) throw new ToolError(`Nothing was changed: "${stage.name}" closes the opportunity, so a reason is needed.`);
        if (await portalHearsOf(user.tenantId, { opportunityId: input.opportunityId })) {
          const payload: StagePayload = { recordType: "opportunity", recordId: input.opportunityId, stageId: stage.id, before: row.stageId ?? null, reason: input.reason ?? null, customFields: null };
          return opportunityAnswer(context, input.opportunityId, STAGE_WAITS, { waiting: await context.ask({ payload, recordType: "OPPORTUNITY", recordIds: [input.opportunityId] }) });
        }
        if (!(await updateOpportunityForTenant(user, input.opportunityId, { stageId: stage.id, stageChangeNote: input.reason }, { stageRules: true }))) throw new Error("OPPORTUNITY_NOT_FOUND");
        return opportunityAnswer(context, input.opportunityId, `Moved to ${stage.name}.`);
      },
    }),
    defineTool({
      name: "log_activity",
      title: "Log an activity",
      description: "Logs something that happened with a lead or opportunity (a meeting, a visit), or a follow-up with a due date. For the result of a phone call use log_call_outcome where it is available.",
      version: 1, level: "everyday", callers: EVERYONE, permission: { module: "activities", need: "write" },
      input: z.strictObject({
        typeId: plainId("An activity type's id from list_activity_types"), leadId: recordId("lead").optional(), opportunityId: recordId("opportunity").optional(),
        notes: text(10_000).optional(), outcome: text(200).optional(), dueAt: when.optional(), customFields,
      }),
      async run(context, input) {
        const user = context.writer as User;
        if (!input.leadId && !input.opportunityId) throw new ToolError("Nothing was changed: give the lead or the opportunity this activity is for.");
        await assertTypedAction(user, "activities", "create", [input.typeId]);
        await openLinks(user, input);
        await assertCustomFields(user, "ACTIVITY", input.customFields, input.typeId);
        const row = await createActivityForTenant(user, { ...given(input, ["dueAt"]), ...(input.dueAt ? { dueAt: await readWhen(user.tenantId, input.dueAt) } : {}) });
        return { data: { done: "The activity was logged.", activityId: row.id }, recordType: "ACTIVITY", recordIds: [row.id] };
      },
    }),
    defineTool({
      name: "add_note",
      title: "Add a note",
      description: "Adds a note to a lead, opportunity or activity (tasks have no notes). Colleagues who can open the record can read it.",
      version: 1, level: "everyday", callers: EVERYONE, permission: { none: "The record itself has to be open to the account, with its module's level for writing." }, choices: ["recordType"],
      input: z.strictObject({ recordType: z.enum(["LEAD", "OPPORTUNITY", "ACTIVITY"]), recordId: recordId("(?:lead|opportunity|activity)", "The record's id"), text: text(10_000) }),
      async run({ writer }, input) {
        if (input.recordType === "OPPORTUNITY") await assertFeatureEnabled(writer.tenantId, "opportunityEnabled");
        const note = await createNoteForTenant(writer as User, input.recordType, input.recordId, input.text);
        return { data: { done: "The note was added.", noteId: note.id }, recordType: input.recordType, recordIds: [input.recordId] };
      },
    }),
    defineTool({
      name: "create_task",
      title: "Create a task",
      description: "Creates a task, for the signed-in person or for a colleague (who is notified as usual), if wanted on a lead or opportunity.",
      version: 1, level: "everyday", callers: EVERYONE, permission: { module: "tasks", need: "write" }, choices: ["priority"],
      input: z.strictObject({
        title: text(300), description: taskFields.description.optional(), priority: taskFields.priority.optional(), dueAt: taskFields.dueAt.optional(), reminderAt: taskFields.reminderAt.optional(),
        owner: personId.optional(), leadId: recordId("lead").optional(), opportunityId: recordId("opportunity").optional(),
      }),
      async run(context, input) {
        const user = context.writer as User;
        const ownerId = !input.owner || input.owner === "me" ? user.id : input.owner;
        await assertActivePerson(user.tenantId, ownerId);
        await openLinks(user, input);
        const values = { ...given(input, ["owner"]), ...(await taskTimes(user.tenantId, input)), ownerId };
        await assertTaskLinksAllowed(user, values);
        const task = await createTaskForTenant(user, values);
        return taskAnswer(context, task.id, "The task was created.");
      },
    }),
    defineTool({
      name: "update_task",
      title: "Change a task",
      description: "Changes only what you give, on one task. To finish it use complete_task.",
      version: 1, level: "everyday", overwrites: true, callers: EVERYONE, permission: { module: "tasks", need: "write" }, choices: ["priority", "status"],
      input: z.strictObject({
        taskId: recordId("task"), title: text(300).optional(), description: taskFields.description.optional(), priority: taskFields.priority.optional(),
        status: z.enum(["OPEN", "IN_PROGRESS", "CANCELLED"]).optional(), dueAt: taskFields.dueAt.optional(), reminderAt: taskFields.reminderAt.optional(), owner: personId.optional(),
      }),
      async run(context, input) {
        const user = context.writer as User;
        const existing = await ownTask(user, input.taskId);
        const values: Record<string, unknown> = { ...given(input, ["taskId", "owner"]), ...(await taskTimes(user.tenantId, input)) };
        if (input.owner) {
          values.ownerId = input.owner === "me" ? user.id : input.owner;
          await assertActivePerson(user.tenantId, String(values.ownerId));
        }
        somethingToChange(values);
        await assertTaskLinksAllowed(user, values, existing);
        if (!(await updateTaskForTenant(user, input.taskId, values))) throw new Error("TASK_NOT_FOUND");
        return taskAnswer(context, input.taskId, "The task was changed.");
      },
    }),
    defineTool({
      name: "complete_task",
      title: "Complete a task",
      description: "Marks one task as done. Some tasks ask for a note about how it went.",
      version: 1, level: "everyday", callers: EVERYONE, permission: { module: "tasks", need: "write" },
      input: z.strictObject({ taskId: recordId("task"), note: text(2_000, "How it went").optional() }),
      async run(context, input) {
        const user = context.writer as User;
        const task = await ownTask(user, input.taskId);
        if (task.status === "COMPLETED") throw new ToolError("The task is already completed.");
        if (!(await updateTaskForTenant(user, input.taskId, compact({ status: "COMPLETED", completionNote: input.note }) as any))) throw new Error("TASK_NOT_FOUND");
        return taskAnswer(context, input.taskId, "The task was completed.");
      },
    }),
    defineTool({
      name: "log_call_outcome",
      title: "Log a call's outcome",
      description: "Logs how a call went, on a call or on a lead or opportunity. list_call_outcomes has the outcomes and what each one needs. Where the workspace has set it up, this also changes the lead's status or the opportunity's stage. A phone number or email logged here is kept with the call, never copied to the lead.",
      version: 1, level: "everyday", overwrites: true, callers: EVERYONE, workspaceModules: ["TELEPHONY"], choices: ["interestLevel"],
      permission: { none: "The call, lead or opportunity itself has to be open to the account, as on the CRM's outcome form." },
      input: z.strictObject({
        outcomeId: plainId("From list_call_outcomes: the sub-outcome's id where the outcome has some"), callId: plainId("The call, from list_calls").optional(),
        leadId: recordId("lead").optional(), opportunityId: recordId("opportunity").optional(), notes: text(5_000).optional(), interestLevel: z.enum(["HOT", "WARM", "COLD"]).optional(),
        nextAction: text(500).optional(), callbackAt: when.optional(), reasonLost: text(500).optional(),
        fields: z.record(z.string().max(120), z.union([z.string().max(5_000), z.number(), z.boolean(), z.array(z.string().max(500)).max(50)])).refine((value) => Object.keys(value).length <= 50).optional().describe("The workspace's own fields for this outcome, by key"),
      }),
      async run({ writer }, input) {
        const user = writer as User;
        if (!input.callId && !input.leadId && !input.opportunityId) throw new ToolError("Nothing was changed: give the call, the lead or the opportunity.");
        await openLinks(user, input);
        const row: any = await logCallDispositionForTenant(user, {
          dispositionOutcomeId: input.outcomeId, callLogId: input.callId, leadId: input.leadId, opportunityId: input.opportunityId, notes: input.notes, interestLevel: input.interestLevel,
          nextAction: input.nextAction, callbackAt: input.callbackAt ? await readWhen(user.tenantId, input.callbackAt) : undefined, reasonLost: input.reasonLost, fieldValues: input.fields,
        }).catch((error) => {
          // A call that isn't theirs and one that doesn't exist read the same.
          if (error instanceof Error && error.message === "FORBIDDEN") throw new Error("CALL_LOG_NOT_FOUND");
          throw error;
        });
        const updated = row.mapping ?? {};
        return {
          data: compact({
            done: `The outcome was logged.${updated.notes?.includes(CONTACT_LEFT) ? " The phone number or email in it wasn't copied to the record: use update_lead for that, which a person confirms." : ""}`, callbackTaskId: row.taskId,
            leadChanged: updated.lead === "updated" || null, opportunityChanged: updated.opportunity === "updated" || null,
          }),
          recordType: row.leadId ? "LEAD" : row.opportunityId ? "OPPORTUNITY" : "CALL", recordIds: [row.leadId ?? row.opportunityId ?? row.callLogId ?? row.id],
        };
      },
    }),
  ],
};
