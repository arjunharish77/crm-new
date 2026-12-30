import { z } from "zod";
import { BUILT_IN_KEYS, dispositionFormFields, effectiveFieldModes } from "@/lib/call-disposition-fields";
import { fieldPermissionMap, type FieldPermissionModule } from "@/lib/field-permission-map";
import { canUseApplications } from "@/lib/application-access";
import { canUseModule } from "@/lib/module-access";
import { canFilterByOwnerTeam } from "@/lib/owner-team-filter";
import { listActivityTypesForTenant, listOpportunityTypesForTenant } from "@/lib/server/crm";
import { customKeyOf } from "@/lib/stage-rules";
import { listDispositionFieldsForTenant, listDispositionGroupsForTenant } from "@/lib/server/dispositions";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { assertModuleEnabled } from "@/lib/server/module-entitlements";
import { hideForCaller, isContactKey } from "@/lib/server/mcp/hide";
import { readColleagues, readCustomFields, readLeadStatuses, readProgramDetails, readPrograms, readTeams, type Colleague } from "@/lib/server/mcp/reference";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { NEXT_TASK_STATES } from "@/lib/next-task";
import { templateAllows } from "@/lib/template-actions";
import { compact, cut, pageInput, pageOf, plainId } from "@/mcp/inputs";
import { defineTool, type McpModule, type ToolContext } from "@/mcp/types";

type User = any;
type Caller = ToolContext["caller"];
const EVERYONE = ["PERSON", "AGENT"] as const;
const EVERY_COLLEAGUE = "Everyone who works in the CRM can read this list; it holds no records.";

/** A person's name as this account may read it. An address or number used as a name is never one. */
function shownName(caller: Caller, name: string | null) {
  const shown = name && !name.includes("@") ? hideForCaller(caller, name) : null;
  return shown || "(no name)";
}

const has = (text: string | null | undefined, term: string) => !!text && text.toLowerCase().includes(term);

function onePage<Row>(rows: Row[], { page, limit }: { page: number; limit: number }) {
  return { rows: rows.slice((page - 1) * limit, page * limit), meta: pageOf({ total: rows.length, page, last_page: Math.max(1, Math.ceil(rows.length / limit)) }) };
}

// --- describe_fields ---

type Kind = "LEAD" | "OPPORTUNITY" | "ACTIVITY" | "APPLICATION";
/**
 * `field`: the name filters and answers use. `set`: the account can give it a value (when its role allows).
 * `filter: false`: the lists can't filter by it. `under`: the field whose rule decides it, where it only says
 * that field in another way. `lead`: the lead's field an opportunity shows as its own, whose rule decides it. scripts/mcp-messages-smoke.ts checks these against the lists themselves.
 */
type Standard = { field: string; label: string; type: string; required?: true; set?: true; under?: string; lead?: "name" | "phone" | "email"; choices?: string[]; help?: string };

const PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"];
const DATES: Standard[] = [{ field: "createdAt", label: "Created", type: "DATETIME" }, { field: "updatedAt", label: "Last changed", type: "DATETIME" }];
const LAST_ACTIVITY: Standard = { field: "lastActivityAt", label: "Last activity", type: "DATETIME", help: "The newest activity on the record" };
const NEXT_TASK: Standard = { field: "nextTaskState", label: "Next task", type: "DROPDOWN", choices: [...NEXT_TASK_STATES], help: "Whether a follow-up is planned: NONE no open task, PLANNED, OVERDUE an open task is late" };
const OWNER: Standard[] = [
  { field: "ownerId", label: "Owner", type: "PERSON", help: "A user's id from list_users, or @me" },
  { field: "ownerTeamId", label: "Owner's team", type: "TEAM", under: "ownerId", help: "A team's id from list_teams" },
];
const STANDARD: Record<Kind, Standard[]> = {
  LEAD: [
    { field: "name", label: "Name", type: "TEXT", required: true, set: true },
    { field: "phone", label: "Phone", type: "PHONE", set: true },
    { field: "email", label: "Email", type: "EMAIL", set: true },
    { field: "company", label: "Company", type: "TEXT", set: true },
    { field: "source", label: "Source", type: "TEXT", set: true },
    { field: "status", label: "Status", type: "LEAD_STATUS", required: true, set: true, help: "A key from list_lead_statuses" },
    { field: "statusCategory", label: "Status group", type: "DROPDOWN", under: "status", choices: ["OPEN", "CONVERTED", "LOST"] },
    { field: "score", label: "Score", type: "NUMBER" },
    { field: "tags", label: "Tags", type: "TAGS" },
    ...OWNER, { field: "createdBy", label: "Added by", type: "PERSON" }, ...DATES, LAST_ACTIVITY, NEXT_TASK,
  ],
  OPPORTUNITY: [
    { field: "title", label: "Title", type: "TEXT", required: true, set: true },
    { field: "leadId", label: "Lead", type: "LEAD", required: true },
    { field: "leadName", label: "Lead name", type: "TEXT", lead: "name", help: "The name of its lead. Changed on the lead" },
    { field: "phone", label: "Phone", type: "PHONE", lead: "phone", help: "The phone of its lead. Changed on the lead" },
    { field: "email", label: "Email", type: "EMAIL", lead: "email", help: "The email of its lead. Changed on the lead" },
    { field: "opportunityTypeId", label: "Opportunity type", type: "OPPORTUNITY_TYPE", required: true, help: "An id from list_opportunity_types" },
    { field: "stageId", label: "Stage", type: "STAGE", required: true, set: true, help: "A stage's id from list_opportunity_types" },
    { field: "stageCategory", label: "Open, won or lost", type: "DROPDOWN", under: "stageId", choices: ["OPEN", "WON", "LOST"] },
    { field: "amount", label: "Amount", type: "NUMBER", set: true },
    { field: "priority", label: "Priority", type: "DROPDOWN", set: true, choices: PRIORITIES },
    { field: "expectedCloseDate", label: "Expected close date", type: "DATE", set: true },
    { field: "closedAt", label: "Closed", type: "DATETIME", under: "stageId" },
    { field: "stageSince", label: "In its stage since", type: "DATETIME", under: "stageId" },
    { field: "stageOverdue", label: "Longer in its stage than allowed", type: "DROPDOWN", under: "stageId", choices: ["YES", "NO"], help: "Only for stages with a number of days set by an admin" },
    { field: "tags", label: "Tags", type: "TAGS" },
    ...OWNER, ...DATES, LAST_ACTIVITY, NEXT_TASK,
  ],
  // Shown as they are; list_applications has its own inputs to filter by them.
  APPLICATION: [
    { field: "applicationNumber", label: "Application number", type: "TEXT" },
    { field: "leadId", label: "Applicant", type: "LEAD", required: true },
    { field: "opportunityId", label: "Opportunity", type: "OPPORTUNITY" },
    { field: "programId", label: "Program", type: "PROGRAM", required: true, help: "An id from list_courses" },
    { field: "courseId", label: "Course", type: "COURSE" }, { field: "intakeId", label: "Intake", type: "INTAKE" },
    { field: "stageId", label: "Stage", type: "STAGE", required: true, help: "From list_application_stages; moved with move_application_stage" },
    { field: "ownerId", label: "Owner", type: "PERSON" }, { field: "createdAt", label: "Created", type: "DATETIME" },
  ],
  ACTIVITY: [
    { field: "typeId", label: "Activity type", type: "ACTIVITY_TYPE", required: true, set: true, help: "An id from list_activity_types" },
    { field: "leadId", label: "Lead", type: "LEAD", set: true },
    { field: "opportunityId", label: "Opportunity", type: "OPPORTUNITY", set: true },
    { field: "outcome", label: "Outcome", type: "TEXT", set: true },
    { field: "notes", label: "Notes", type: "LONG_TEXT", set: true },
    { field: "dueAt", label: "Due", type: "DATETIME", set: true },
    { field: "completedAt", label: "Completed", type: "DATETIME" },
    { field: "slaStatus", label: "Time limit", type: "TEXT" },
    { field: "createdBy", label: "Logged by", type: "PERSON" }, ...DATES,
  ],
};
const MODULE: Record<Kind, FieldPermissionModule> = { LEAD: "leads", OPPORTUNITY: "opportunities", ACTIVITY: "activities", APPLICATION: "applications" };

function choicesOf(options: unknown) {
  const all = (Array.isArray(options) ? options : []).map((option) => (option && typeof option === "object" ? (option as { value?: unknown; label?: unknown }).value ?? (option as { label?: unknown }).label : option))
    .filter((option): option is string | number => typeof option === "string" || typeof option === "number").map(String);
  return { choices: all.slice(0, 200), moreChoices: all.length > 200 ? all.length - 200 : null };
}

/** The type, when one was asked for, only if this account may see records of it. */
async function viewableType(reader: User, kind: Kind, typeId: string | undefined) {
  if (!typeId) return null;
  if (kind === "LEAD") throw new Error("TYPE_NOT_FOUND");
  if (kind === "APPLICATION") {
    const program = (await readPrograms(reader)).find((entry) => entry.id === typeId);
    if (!program) throw new Error("TYPE_NOT_FOUND");
    return { id: program.id, name: program.name };
  }
  const types = kind === "OPPORTUNITY" ? await listOpportunityTypesForTenant(reader) : await listActivityTypesForTenant(reader);
  const type = (types as any[]).find((entry) => entry.id === typeId && entry.isActive !== false);
  if (!type || !templateAllows(reader, MODULE[kind], "view", typeId)) throw new Error("TYPE_NOT_FOUND");
  return type as { id: string; name: string };
}

async function describeFields({ caller, reader }: ToolContext, kind: Kind, typeId?: string) {
  const user = reader as User;
  const permissions = MODULE[kind];
  if (kind === "APPLICATION" ? !canUseApplications(user, "read") : !canUseModule(user, permissions, "read")) throw new Error("FORBIDDEN");
  if (kind === "APPLICATION") await assertModuleEnabled(reader.tenantId, "PRODUCT_CATALOG");
  if (kind === "OPPORTUNITY") await assertFeatureEnabled(reader.tenantId, "opportunityEnabled");
  const type = await viewableType(user, kind, typeId);
  // A field hidden by the account's own role isn't named at all. One that only the workspace's "hide
  // contacts from AI apps" hides is no secret: it is listed, without a value to read or filter by.
  const own = fieldPermissionMap(caller.user, permissions, type?.id ?? null);
  const hiddenByRole = (key: string) => (type || kind === "LEAD" ? own[key] === "hidden" : isFieldHidden(caller.user, permissions, key));
  const mayWrite = kind === "APPLICATION" ? canUseApplications(user, "update") : canUseModule(user, permissions, "write")
    && (kind === "ACTIVITY" ? templateAllows(user, permissions, "create", type?.id) : templateAllows(user, permissions, "edit", type?.id));
  const readable = (key: string, label: string) => {
    if (isFieldHidden(user, permissions, key, kind === "LEAD" ? undefined : type?.id ?? undefined)) return false;
    if (!caller.showContacts && (isContactKey(key) || isContactKey(label))) return false;
    // Fields that never go into an answer (an identity number, a password) are dropped by the last step.
    return Object.values(hideForCaller(caller, { [label]: "x", [key]: "x" })).filter((value) => value === "x").length === new Set([label, key]).size;
  };
  // The lists refuse a filter on a field hidden for any type, whichever type is asked for.
  const filterable = (key: string, label: string, contact: boolean) => readable(key, label) && !(contact && !caller.showContacts) && !isFieldHidden(user, permissions, key);

  const standard = STANDARD[kind]
    .filter((entry) => !(entry.lead && isFieldHidden(caller.user, "leads", entry.lead)))
    .filter((entry) => !hiddenByRole(entry.field) && !(entry.under && hiddenByRole(entry.under)))
    .filter((entry) => entry.field !== "ownerTeamId" || canFilterByOwnerTeam(user))
    .map((entry) => compact({
      field: entry.field, label: entry.label, type: entry.type, choices: entry.choices, help: entry.help, required: entry.required ?? null,
      canRead: readable(entry.field, entry.label) && !(entry.lead && isFieldHidden(user, "leads", entry.lead)), canChange: !!entry.set && mayWrite && own[entry.field] !== "readonly",
      canFilter: kind !== "APPLICATION" && filterable(entry.field, entry.label, entry.type === "PHONE" || entry.type === "EMAIL") && !(entry.under && isFieldHidden(user, permissions, entry.under)) && !(entry.lead && isFieldHidden(user, "leads", entry.lead)),
    }));
  const custom = (await readCustomFields(reader, kind, type?.id ?? null))
    .filter((field) => !hiddenByRole(field.key))
    .map((field) => {
      const contact = ["PHONE", "EMAIL"].includes(String(field.type).toUpperCase());
      return compact({
        field: `customFields.${field.key}`, key: field.key, label: field.label, type: String(field.type).toUpperCase(), ...choicesOf(field.options), required: field.isRequired || null,
        canRead: readable(field.key, field.label) && !(contact && !caller.showContacts), canChange: mayWrite && own[field.key] !== "readonly",
        canFilter: kind !== "ACTIVITY" && filterable(field.key, field.label, contact),
      });
    });
  return compact({
    recordType: kind, type: type ? { id: type.id, name: type.name } : null, fields: standard, customFields: custom,
    note: kind !== "LEAD" && !type ? `Only the custom fields every type shares. Give a typeId from ${kind === "OPPORTUNITY" ? "list_opportunity_types" : kind === "APPLICATION" ? "list_courses (a program's id)" : "list_activity_types"} for that ${kind === "APPLICATION" ? "program" : "type"}'s own.` : null,
  });
}

export const referenceModule: McpModule = {
  key: "reference",
  label: "Statuses, types, fields, people and courses",
  tools: [
    defineTool({
      name: "list_lead_statuses",
      title: "List lead statuses",
      description: "The lead statuses this workspace uses, in order. Filters and changes use the key; people know the label.",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "leads", need: "read" },
      input: z.strictObject({}),
      async run({ reader }) {
        if (isFieldHidden(reader as User, "leads", "status")) throw new Error("FORBIDDEN");
        return { data: { statuses: await readLeadStatuses(reader) }, count: 0 };
      },
    }),
    defineTool({
      name: "list_opportunity_types",
      title: "List opportunity types and stages",
      description: "The kinds of opportunities this workspace has, each with its stages in order. Stages that close an opportunity say whether it was won. A stage may name the fields to fill in before an opportunity moves there (needsFirst), the reasons to choose from (reasons) and how many days one should stay (daysAllowed).",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "opportunities", need: "read" },
      input: z.strictObject({}),
      async run({ reader }) {
        await assertFeatureEnabled(reader.tenantId, "opportunityEnabled");
        const user = reader as User;
        const types = (await listOpportunityTypesForTenant(user)).filter((type: any) => type.isActive !== false && templateAllows(user, "opportunities", "view", type.id));
        return {
          data: {
            types: types.map((type: any) => compact({
              id: type.id, name: type.name, description: cut(type.description, 500), canCreate: canUseModule(user, "opportunities", "write") && templateAllows(user, "opportunities", "create", type.id),
              stages: isFieldHidden(user, "opportunities", "stageId", type.id) ? null : type.stages.map((stage: any) => compact({ id: stage.id, name: stage.name, chance: stage.probability, closed: !!stage.isClosed, won: stage.isClosed ? !!stage.isWon : null,
                needsFirst: stage.rules.required.length ? stage.rules.required.map((field: string) => { const key = customKeyOf(field); return key ? `customFields.${key}` : field; }) : null,
                reasons: stage.rules.reasons.length ? stage.rules.reasons : null, daysAllowed: stage.rules.days })),
            })),
          },
          count: 0,
        };
      },
    }),
    defineTool({
      name: "list_activity_types",
      title: "List activity types",
      description: "The kinds of activities this workspace has. canLog: this account can log one by hand; the CRM logs the others itself (calls, sent messages, page visits).",
      version: 1, level: "read", callers: EVERYONE, permission: { module: "activities", need: "read" },
      input: z.strictObject({}),
      async run({ reader }) {
        const user = reader as User;
        const types = (await listActivityTypesForTenant(user)).filter((type: any) => type.isActive !== false && templateAllows(user, "activities", "view", type.id));
        const mayWrite = canUseModule(user, "activities", "write");
        return { data: { types: types.map((type: any) => ({ id: type.id, name: type.name, canLog: !type.isSystem && mayWrite && templateAllows(user, "activities", "create", type.id) })) }, count: 0 };
      },
    }),
    defineTool({
      name: "list_users",
      title: "List people",
      description: "The people who work in this workspace now, with their team: for an owner's id or name. \"me\" marks the person who connected. Without contact details.",
      version: 1, level: "read", callers: EVERYONE, permission: { none: EVERY_COLLEAGUE },
      input: z.strictObject({ search: z.string().trim().min(2).max(100).optional().describe("A part of the name or team"), teamId: plainId("Only this team, from list_teams").optional(), ...pageInput }),
      async run({ caller, reader }, input) {
        const term = input.search?.toLowerCase();
        // Searched as they are shown: a hidden number inside a name can't be found piece by piece.
        const people = (await readColleagues(reader)).map((person) => ({ ...person, name: shownName(caller, person.name) }))
          .filter((person) => (!term || has(person.name, term) || has(person.team, term)) && (!input.teamId || person.teamId === input.teamId));
        const { rows, meta } = onePage(people, input);
        return {
          data: { ...meta, users: rows.map((person) => compact({ id: person.id, name: person.name, team: person.teamId ? { id: person.teamId, name: person.team } : null, me: (caller.kind === "PERSON" && person.id === reader.id) || null })) },
          count: 0,
        };
      },
    }),
    defineTool({
      name: "list_teams",
      title: "List teams",
      description: "The workspace's teams, with who leads each and how many people it has. list_users with a teamId names them.",
      version: 1, level: "read", callers: EVERYONE, permission: { none: EVERY_COLLEAGUE },
      input: z.strictObject({}),
      async run({ caller, reader }) {
        const [teams, people] = await Promise.all([readTeams(reader), readColleagues(reader)]);
        const byId = new Map<string, Colleague>(people.map((person) => [person.id, person]));
        return {
          data: {
            teams: teams.map((team) => {
              const leader = team.leaderId ? byId.get(team.leaderId) : null;
              return compact({ id: team.id, name: team.name, leader: leader ? { id: leader.id, name: shownName(caller, leader.name) } : null, people: people.filter((person) => person.teamId === team.id).length });
            }),
          },
          count: 0,
        };
      },
    }),
    defineTool({
      name: "list_courses",
      title: "List courses and fees",
      description: "The course catalogue: programs with their university. Give a programId for that program's courses, intakes (dates, seats) and fee plans.",
      version: 1, level: "read", callers: EVERYONE, workspaceModules: ["PRODUCT_CATALOG"], permission: { none: "Everyone who works in the CRM can read the catalogue; it holds no records." },
      input: z.strictObject({
        search: z.string().trim().min(2).max(100).optional().describe("A part of the program's, university's or city's name"),
        universityId: plainId("Only this university's programs").optional(), programId: plainId("One program, with its courses, intakes and fees").optional(), ...pageInput,
      }),
      async run({ reader }, input) {
        const term = input.search?.toLowerCase();
        const all = await readPrograms(reader);
        const shape = (row: (typeof all)[number]) => ({
          id: row.id, name: row.name, level: row.level, months: row.durationMonths, university: compact({ id: row.universityId, name: row.university, city: row.city, country: row.country }),
        });
        if (input.programId) {
          const program = all.find((row) => row.id === input.programId);
          if (!program) throw new Error("PROGRAM_NOT_FOUND");
          const { courses, intakes, fees } = await readProgramDetails(reader, program.id);
          const intakeName = new Map(intakes.map((intake) => [intake.id, intake.name]));
          return {
            data: compact({
              ...shape(program), description: cut(program.description, 2_000),
              courses: courses.map((row) => compact({ id: row.id, name: row.name, code: row.code, description: cut(row.description, 500) })), intakes: intakes.map((row) => compact(row)),
              // A plan of an intake that is no longer offered isn't offered either.
              fees: fees.filter((row) => !row.intakeId || intakeName.has(row.intakeId))
                .map(({ intakeId, ...row }) => compact({ ...row, intake: intakeId ? { id: intakeId, name: intakeName.get(intakeId) } : null })),
            }),
            count: 0,
          };
        }
        const { rows, meta } = onePage(all.filter((row) => (!term || has(row.name, term) || has(row.university, term) || has(row.city, term)) && (!input.universityId || row.universityId === input.universityId)), input);
        return { data: { ...meta, programs: rows.map((row) => compact(shape(row))) }, count: 0 };
      },
    }),
    defineTool({
      name: "list_call_outcomes",
      title: "List call outcomes to choose from",
      description: "The outcomes a call can be given, by group, with their sub-outcomes and the fields each asks for. The outcomes that were given to calls are in list_calls.",
      version: 1, level: "read", callers: EVERYONE, workspaceModules: ["TELEPHONY"], permission: { none: "Everyone who can log a call can read the choices; they hold no records." },
      input: z.strictObject({}),
      async run({ reader }) {
        const user = reader as User;
        const [groups, added] = await Promise.all([listDispositionGroupsForTenant(user), listDispositionFieldsForTenant(user)]);
        const fields = dispositionFormFields(added);
        const keys = fields.map((field) => field.key);
        const asks = (outcome: any, sub: any = null) => {
          const modes = effectiveFieldModes(outcome, sub, keys);
          return { required: keys.filter((key) => modes[key] === "REQUIRED"), optional: keys.filter((key) => modes[key] === "SHOWN") };
        };
        return {
          data: {
            fields: fields.map((field) => compact({ key: field.key, label: field.label, type: field.type, choices: field.options, ownField: !BUILT_IN_KEYS.has(field.key) || null })),
            groups: groups.filter((group: any) => group.isActive !== false).map((group: any) => {
              const active = group.outcomes.filter((outcome: any) => outcome.isActive !== false);
              return {
                name: group.name,
                outcomes: active.filter((outcome: any) => !outcome.parentOutcomeId).map((outcome: any) => {
                  const subs = active.filter((entry: any) => entry.parentOutcomeId === outcome.id);
                  return compact({
                    id: outcome.id, name: outcome.name, ...asks(outcome), subOutcomeRequired: (subs.length > 0 && outcome.subOutcomeRequired !== false) || null,
                    subOutcomes: subs.map((sub: any) => compact({ id: sub.id, name: sub.name, ...asks(outcome, sub) })),
                  });
                }),
              };
            }).filter((group: any) => group.outcomes.length),
          },
          count: 0,
        };
      },
    }),
    defineTool({
      name: "describe_fields",
      title: "Describe a record's fields",
      description: "The fields of leads, opportunities, activities or applications, the workspace's own included: label, type, choices, whether it is required, and whether this account may read, change or filter by it. Use `field` in filters and `key` to set a custom field.",
      version: 1, level: "read", callers: EVERYONE, choices: ["recordType"],
      permission: { none: "Checked inside: the role needs to read that kind of record." },
      input: z.strictObject({ recordType: z.enum(["LEAD", "OPPORTUNITY", "ACTIVITY", "APPLICATION"]), typeId: plainId("An opportunity or activity type's id, or for applications a program's id, for its own fields").optional() }),
      async run(context, input) {
        return { data: await describeFields(context, input.recordType, input.typeId), count: 0 };
      },
    }),
  ],
};
