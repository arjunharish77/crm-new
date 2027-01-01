import { z } from "zod";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import {
  getLeadForTenant, getOpportunityForTenant, getOpportunityHistoryForTenant, listActivitiesForTenant, listLeadsForTenant, listNotesForTenant, listOpportunitiesForTenantByType,
} from "@/lib/server/crm";
import { assertNotesSearchable, assertOpenFields } from "@/lib/server/mcp/open-fields";
import { withOpenLinks, withOpenTaskLinks } from "@/lib/server/mcp/open-links";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { getTaskForTenant, listTasksPageForTenant } from "@/lib/server/tasks";
import { compact, cut, filterGroups, filtersInput, ownerIs, pageInput, pageOf, personId, plainId, recordId, sortInput } from "@/mcp/inputs";
import { activityShape, leadShape, opportunityShape, taskShape } from "@/mcp/shapes";
import { defineTool, type McpModule, type ToolContext } from "@/mcp/types";

type User = any;
const EVERYONE = ["PERSON", "AGENT"] as const;
const SEARCH_HELP = "A name or word. To find someone by phone number or email address, use the search tool.";
const searchInput = z.string().trim().min(2).max(200).optional().describe(SEARCH_HELP);

const opportunitiesOn = (reader: ToolContext["reader"]) => assertFeatureEnabled(reader.tenantId, "opportunityEnabled");
const sorted = (input: { sort?: string; direction: "asc" | "desc" }) => (input.sort ? { id: input.sort, desc: input.direction === "desc" } : null);

export const recordsModule: McpModule = {
  key: "records",
  label: "Leads, opportunities, activities, tasks and notes",
  tools: [
    defineTool({
      name: "list_leads",
      title: "List leads",
      description: "Leads the account can see, newest first unless sorted, with the total. Filter by status, source, owner, dates, tags, score or custom fields (customFields.<key>).",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "leads", need: "read" },
      choices: ["sort", "direction", "match", "status", "source"],
      input: z.strictObject({
        search: searchInput,
        status: z.string().max(80).optional().describe("A lead status key from list_lead_statuses"),
        source: z.string().max(120).optional(),
        owner: personId.optional(),
        ...filtersInput,
        ...sortInput(["name", "status", "source", "score", "createdAt", "updatedAt", "owner", "lastActivityAt"]),
        ...pageInput,
      }),
      async run({ caller, reader }, input) {
        const filters = filterGroups(input, [input.status && { field: "status", value: input.status }, input.source && { field: "source", value: input.source }, ownerIs(input.owner)].map((entry) => entry || null));
        await assertOpenFields(caller, "leads", filters);
        const found = await listLeadsForTenant(reader as User, input.page, input.limit, filters, { search: input.search, sort: sorted(input), strictFilters: true });
        return { data: { ...pageOf(found.meta), leads: found.data.map((row: any) => leadShape(caller, row)) }, recordType: "LEAD", recordIds: found.data.map((row: any) => row.id) };
      },
    }),
    defineTool({
      name: "get_lead",
      title: "Open a lead",
      description: "One lead with its fields, custom fields, owner, last activity and next task. Its history is in list_activities, list_notes and get_timeline.",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "leads", need: "read" },
      input: z.strictObject({ leadId: recordId("lead") }),
      async run({ caller, reader }, { leadId }) {
        const lead = await getLeadForTenant(reader as User, leadId);
        if (!lead) throw new Error("LEAD_NOT_FOUND");
        return { data: leadShape(caller, lead), recordType: "LEAD", recordIds: [leadId] };
      },
    }),
    defineTool({
      name: "list_opportunities",
      title: "List opportunities",
      description: "Opportunities the account can see, with stage, amount, lead and the total. Filter by type, stage, open/won/lost, owner, amount, close date or custom fields (customFields.<key>).",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "opportunities", need: "read" },
      choices: ["sort", "direction", "match", "outcome"],
      input: z.strictObject({
        search: searchInput,
        leadId: recordId("lead", "Only this lead's opportunities").optional(),
        typeId: plainId("An opportunity type's id from list_opportunity_types").optional(),
        stageId: plainId("A stage's id from list_opportunity_types").optional(),
        outcome: z.enum(["OPEN", "WON", "LOST"]).optional(),
        owner: personId.optional(),
        ...filtersInput,
        ...sortInput(["title", "amount", "stage", "priority", "expectedCloseDate", "owner", "createdAt", "updatedAt"]),
        ...pageInput,
      }),
      async run({ caller, reader }, input) {
        await opportunitiesOn(reader);
        const filters = filterGroups(input, [
          input.leadId ? { field: "leadId", value: input.leadId } : null, input.stageId ? { field: "stageId", value: input.stageId } : null,
          input.outcome ? { field: "stageCategory", value: input.outcome } : null, ownerIs(input.owner),
        ]);
        await assertOpenFields(caller, "opportunities", filters);
        const found = await listOpportunitiesForTenantByType(reader as User, input.limit, input.typeId ?? null, filters, input.page, { search: input.search, sort: sorted(input), strictFilters: true });
        return { data: { ...pageOf(found.meta), opportunities: (await withOpenLinks(reader, found.data as any[])).map((row) => opportunityShape(caller, row)) }, recordType: "OPPORTUNITY", recordIds: found.data.map((row: any) => row.id) };
      },
    }),
    defineTool({
      name: "get_opportunity",
      title: "Open an opportunity",
      description: "One opportunity with its fields, lead, stage and how it moved between stages.",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "opportunities", need: "read" },
      input: z.strictObject({ opportunityId: recordId("opportunity") }),
      async run({ caller, reader }, { opportunityId }) {
        await opportunitiesOn(reader);
        const opportunity = await getOpportunityForTenant(reader as User, opportunityId);
        if (!opportunity) throw new Error("OPPORTUNITY_NOT_FOUND");
        // The history function asks again whether this account can open the opportunity, takes hidden numbers and
        // addresses out of the notes, and gives nothing where the stage is hidden (audit Jan 2027, AUTHZ-03). The
        // check here is kept: where the stage is hidden from this account, so is how it moved.
        const stageHidden = isFieldHidden(reader as User, "opportunities", "stageId", (opportunity as any).opportunityTypeId);
        const history = stageHidden ? [] : await getOpportunityHistoryForTenant(reader as User, opportunityId);
        const stages = history.slice(0, 50).map((row: any) => compact({ at: row.changedAt, from: row.fromStage?.label, to: row.toStage?.label, by: row.changedBy?.name, notes: cut(row.notes, 500) }));
        return { data: { ...opportunityShape(caller, (await withOpenLinks(reader, [opportunity as any]))[0]), stageHistory: stages }, recordType: "OPPORTUNITY", recordIds: [opportunityId] };
      },
    }),
    defineTool({
      name: "list_activities",
      title: "List activities",
      description: "Calls, meetings, messages, page visits and other activities on records the account can see, newest first. Filter by record, type, who logged it, outcome or dates.",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "activities", need: "read" },
      choices: ["sort", "direction", "match"],
      input: z.strictObject({
        search: z.string().trim().min(2).max(200).optional().describe("A word in the notes, or the lead's name"),
        leadId: recordId("lead", "Only this lead's activities").optional(),
        opportunityId: recordId("opportunity", "Only this opportunity's activities").optional(),
        typeId: plainId("An activity type's id from list_activity_types").optional(),
        loggedBy: personId.optional(),
        ...filtersInput,
        ...sortInput(["createdAt", "dueAt", "completedAt", "outcome", "type"]),
        ...pageInput,
      }),
      async run({ caller, reader }, input) {
        const by = ownerIs(input.loggedBy);
        const filters = filterGroups(input, [
          input.leadId ? { field: "leadId", value: input.leadId } : null, input.opportunityId ? { field: "opportunityId", value: input.opportunityId } : null,
          input.typeId ? { field: "typeId", value: input.typeId } : null, by && { ...by, field: "createdBy" },
        ]);
        await assertOpenFields(caller, "activities", filters);
        assertNotesSearchable(reader, input.search, filters);
        const found = await listActivitiesForTenant(reader as User, input.limit, filters, input.page, { search: input.search, sort: sorted(input), strictFilters: true });
        return { data: { ...pageOf(found.meta), activities: (await withOpenLinks(reader, found.data)).map((row: any) => activityShape(caller, row)) }, recordType: "ACTIVITY", recordIds: found.data.map((row: any) => row.id) };
      },
    }),
    defineTool({
      name: "list_tasks",
      title: "List tasks",
      description: "Tasks the account can see, soonest due first. Without a status, only open ones.",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "tasks", need: "read" },
      choices: ["sort", "direction", "match", "status", "priority", "due"],
      input: z.strictObject({
        search: z.string().trim().min(2).max(200).optional().describe("A word in the title or description"),
        status: z.enum(["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED", "ANY"]).optional(),
        priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]).optional(),
        due: z.enum(["overdue", "today", "upcoming"]).optional(),
        owner: personId.optional(),
        leadId: recordId("lead", "Only tasks of this lead").optional(),
        opportunityId: recordId("opportunity", "Only tasks of this opportunity").optional(),
        ...filtersInput,
        ...sortInput(["title", "dueAt", "priority", "status", "owner", "createdAt"]),
        ...pageInput,
      }),
      async run({ reader }, input) {
        const found = await listTasksPageForTenant(reader as User, {
          q: input.search, status: input.status && input.status !== "ANY" ? input.status : null, open: !input.status, priority: input.priority, due: input.due,
          ownerId: input.owner === "me" ? reader.id : input.owner, leadId: input.leadId, opportunityId: input.opportunityId,
          sort: sorted(input), groups: input.filters?.length ? filterGroups(input) : undefined, strict: true,
        }, input.page, input.limit);
        return { data: { ...pageOf(found.meta), tasks: (await withOpenLinks(reader, found.data)).map((row) => taskShape(row)) }, recordType: "TASK", recordIds: found.data.map((row: any) => row.id) };
      },
    }),
    defineTool({
      name: "get_task",
      title: "Open a task",
      description: "One task with its description, checklist and the tasks it waits for.",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "tasks", need: "read" },
      input: z.strictObject({ taskId: recordId("task") }),
      async run({ reader }, { taskId }) {
        const task = await getTaskForTenant(reader as User, taskId);
        if (!task) throw new Error("TASK_NOT_FOUND");
        return { data: taskShape(await withOpenTaskLinks(reader, task as any), true), recordType: "TASK", recordIds: [taskId] };
      },
    }),
    defineTool({
      name: "list_notes",
      title: "Read a record's notes",
      description: "Notes people wrote on a lead, opportunity or activity, pinned ones first. Tasks have no notes: get_task has their description.",
      version: 1, level: "read", callers: EVERYONE,
      permission: { none: "The record itself has to be open to the account, with its module's level." },
      choices: ["recordType"],
      input: z.strictObject({ recordType: z.enum(["LEAD", "OPPORTUNITY", "ACTIVITY"]), recordId: recordId("(?:lead|opportunity|activity)", "The record's id"), ...pageInput }),
      async run({ reader }, input) {
        const all = await listNotesForTenant(reader as User, input.recordType, input.recordId);
        const shown = all.slice((input.page - 1) * input.limit, input.page * input.limit);
        return {
          data: {
            ...pageOf({ total: all.length, page: input.page, last_page: Math.max(1, Math.ceil(all.length / input.limit)) }),
            notes: shown.map((note: any) => compact({ id: note.id, text: cut(note.content, 5_000), pinned: note.isPinned || null, by: note.author?.name, createdAt: note.createdAt, updatedAt: note.updatedAt })),
          },
          recordType: input.recordType, recordIds: [input.recordId], count: Math.max(1, shown.length),
        };
      },
    }),
  ],
  prompts: [
    {
      name: "lead_summary", title: "Summary of a lead", description: "Who a lead is, what has happened so far and what to do next.",
      callers: ["PERSON", "AGENT"], tools: ["search", "get_lead", "list_opportunities", "list_activities"],
      inputs: [{ name: "lead", description: "The lead's name, or their whole phone number or email address", required: true }],
      text: ({ lead }) => `Find this lead in the CRM with search: "${lead}". If more than one fits, ask me which. Then open the lead, its opportunities and its latest activities, and tell me in a few lines: who they are, what they want, what has happened, what was promised, and the next step. Say what is missing instead of guessing it. Don't change anything.`,
    },
  ],
};
