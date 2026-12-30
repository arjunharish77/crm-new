import { TRIGGER_TYPES } from "@/components/automations/trigger-types";
import { canUseApplications } from "@/lib/application-access";
import { APPLICATION_CHANGE_FIELDS, isPortalTrigger, PORTAL_FORM_STATES, PORTAL_TRIGGERS, portalFieldsOf, type PortalTriggerSettings } from "@/lib/automation-portal-triggers";
import { formFieldType } from "@/lib/custom-field-types";
import { query } from "@/lib/db/query";
import { fieldPermissionMap, isFieldHidden, type FieldPermissionModule } from "@/lib/field-permission-map";
import { canUseModule } from "@/lib/module-access";
import { optionLabelOf, optionValueOf, type FieldOption } from "@/lib/option-match";
import type { CustomFieldObject } from "@/lib/repositories/custom-field-values-postgres";
import { listApprovedEmailTemplateVersions } from "@/lib/server/automation-engagement";
import { listActivityTypesForTenant, listOpportunityTypesForTenant } from "@/lib/server/crm";
import type { McpCaller } from "@/lib/server/mcp/access";
import { operatorsFor, scopeOf, STEP_NAMES, type Catalogue, type EmailTemplate, type FieldKind, type FieldOfRecord, type StepName, type WhatsAppTemplate } from "@/lib/server/mcp/automation-steps";
import { messageTextHeldBack } from "@/lib/server/mcp/messages";
import { closedCustomFields } from "@/lib/server/mcp/open-fields";
import { readColleagues, readCustomFields, readLeadStatuses, readPrograms } from "@/lib/server/mcp/reference";
import { getEffectiveModuleStates } from "@/lib/server/module-entitlements";
import { mayUsePortals } from "@/lib/server/portals/access";
import { portalChoices, type PortalChoices } from "@/lib/server/portals/automation-options";
import { WhatsAppError } from "@/lib/server/whatsapp/access";
import { listTemplatesForAutomations } from "@/lib/server/whatsapp/automation";
import { templateAllows } from "@/lib/template-actions";
import { stepVariables } from "@/lib/whatsapp/automation-step";
import { compact } from "@/mcp/inputs";

// What one account may use in an automation: the triggers, and for a trigger its fields, steps, people, stages
// and templates. Describing them, reading a saved automation and checking a new one all use this one list, so a
// field that is hidden from the account reads the same everywhere as one that doesn't exist.

type User = McpCaller["user"];
type Reading = { caller: McpCaller; reader: User };
type Scope = "lead" | "opportunity" | "activity" | "task" | "opportunity_journey" | "application" | "portal";
type Kind = { id: string; name: string };

/**
 * The triggers an AI app may choose. Left out: the ones no part of the CRM starts (a date, a regular
 * interval), an app's own events, cases and messages. Activities and tasks "on an opportunity" start
 * since 28 Dec 2026, but need two types and fields of two records: they are left to the builder for now.
 */
const TRIGGERS: Record<string, { scope: Scope; module?: string }> = {
  LEAD_CREATED: { scope: "lead" }, LEAD_UPDATED: { scope: "lead" }, LEAD_DISTRIBUTION_SUCCESS: { scope: "lead" }, LEAD_DISTRIBUTION_FAILED: { scope: "lead" },
  OPPORTUNITY_CREATED: { scope: "opportunity" }, OPPORTUNITY_UPDATED: { scope: "opportunity" }, STAGE_CHANGED: { scope: "opportunity" }, OPPORTUNITY_DISTRIBUTION_SUCCESS: { scope: "opportunity" }, OPPORTUNITY_DISTRIBUTION_FAILED: { scope: "opportunity" },
  ACTIVITY_CREATED: { scope: "activity" }, ACTIVITY_UPDATED: { scope: "activity" },
  TASK_CREATED_ON_LEAD: { scope: "task" }, TASK_UPDATED_ON_LEAD: { scope: "task" }, TASK_COMPLETED_ON_LEAD: { scope: "task" }, TASK_REMINDER_ON_LEAD: { scope: "task" }, TASK_OVERDUE_ON_LEAD: { scope: "task" },
  CALL_MISSED: { scope: "lead", module: "TELEPHONY" }, CALL_ANSWERED: { scope: "lead", module: "TELEPHONY" }, CALL_COMPLETED: { scope: "lead", module: "TELEPHONY" }, CALL_FAILED: { scope: "lead", module: "TELEPHONY" },
  APPLICATION_CREATED: { scope: "application", module: "PRODUCT_CATALOG" }, APPLICATION_UPDATED: { scope: "application", module: "PRODUCT_CATALOG" }, APPLICATION_STAGE_CHANGED: { scope: "application", module: "PRODUCT_CATALOG" },
  APPLICATION_DOCUMENT_UPLOADED: { scope: "application", module: "PRODUCT_CATALOG" }, APPLICATION_DOCUMENT_REVIEWED: { scope: "application", module: "PRODUCT_CATALOG" },
  ...Object.fromEntries(PORTAL_TRIGGERS.map(({ value }) => [value, { scope: "portal" as const, module: "PORTALS" }])),
  MANUAL: { scope: "lead" },
};
/** Started for a lead or for an opportunity, so "the current record" isn't the same one each time. */
const EITHER_RECORD = (type: string) => type === "MANUAL" || type.startsWith("CALL_") || !Object.hasOwn(TRIGGERS, type);
export const TRIGGER_NAMES = Object.keys(TRIGGERS) as [string, ...string[]];

/** What the account can reach at all, whatever the trigger. */
export type Reach = {
  isOn: (module: string) => boolean;
  triggers: Array<{ type: string; label: string; needs: "opportunityTypeId" | "activityTypeId" | null }>;
  opportunityTypes: Array<Kind & { stages: Array<Kind> }>;
  /** `canLog`: people log it; the others are the CRM's own, such as calls. */
  activityTypes: Array<Kind & { canLog: boolean }>;
};

export async function readReach(reader: User): Promise<Reach> {
  const { states } = await getEffectiveModuleStates(reader.tenantId!);
  const isOn = (module: string) => states[module] === true;
  const reads = (module: string) => canUseModule(reader as never, module, "read");
  const [opportunityTypes, activityTypes] = await Promise.all([
    reads("opportunities") && isOn("OPPORTUNITIES") ? listOpportunityTypesForTenant(reader as never) : [],
    reads("activities") ? listActivityTypesForTenant(reader as never) : [],
  ]) as [any[], any[]];
  const reach: Reach = {
    isOn, triggers: [],
    opportunityTypes: opportunityTypes.filter((type) => type.isActive !== false && templateAllows(reader as never, "opportunities", "view", type.id))
      .map((type) => ({ id: type.id, name: type.name, stages: isFieldHidden(reader as never, "opportunities", "stageId", type.id) ? [] : type.stages.map((stage: Kind) => ({ id: stage.id, name: stage.name })) })),
    activityTypes: activityTypes.filter((type) => type.isActive !== false && templateAllows(reader as never, "activities", "view", type.id)).map((type) => ({ id: type.id, name: type.name, canLog: !type.isSystem })),
  };
  const isOpen: Record<Scope, boolean> = {
    lead: reads("leads"), opportunity: reach.opportunityTypes.length > 0, opportunity_journey: reach.opportunityTypes.length > 0, activity: reads("leads") && reach.activityTypes.length > 0, task: reads("leads") && reads("tasks"),
    application: reads("leads") && canUseApplications(reader as never, "read"), portal: reads("leads") && mayUsePortals(reader as never, "read"),
  };
  reach.triggers = Object.entries(TRIGGERS).filter(([, entry]) => isOpen[entry.scope] && (!entry.module || isOn(entry.module)))
    .map(([type, { scope }]) => ({ type, label: TRIGGER_TYPES.find((entry) => entry.value === type)!.label, needs: scope === "opportunity" ? "opportunityTypeId" : scope === "activity" ? "activityTypeId" : null }));
  return reach;
}

/** What starts it, with its type and its own settings: which changes of an application, which portal, form or fee. */
export type TriggerChoice = { type: string; opportunityTypeId?: string; activityTypeId?: string; changedFields?: string[] } & PortalTriggerSettings;

/** For a saved automation: any trigger the builder knows, also one an AI app can't choose. */
function scopeFor(trigger: TriggerChoice, journeyOf: "LEAD" | "OPPORTUNITY" | null): Scope {
  if (journeyOf) return journeyOf === "OPPORTUNITY" ? "opportunity_journey" : "lead";
  const scope = TRIGGERS[trigger.type]?.scope ?? scopeOf(trigger.type);
  return scope.startsWith("opportunity") ? "opportunity" : scope.startsWith("activity") ? "activity" : scope.startsWith("task") ? "task" : scope === "application" || scope === "portal" ? scope : "lead";
}

const KINDS: Record<string, FieldKind> = { TEXT: "text", TEXTAREA: "text", LONG_TEXT: "text", URL: "text", NUMBER: "number", DATE: "date", DATETIME: "date", DROPDOWN: "choice", MULTI_SELECT: "several", BOOLEAN: "yes_no" };
const PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"].map((value) => ({ value, label: value }));
const OUTCOMES = ["SUCCESS", "FOLLOW_UP_NEEDED", "NO_ANSWER", "VOICEMAIL", "NOT_INTERESTED"].map((value) => ({ value, label: value }));
const TASK_STATUSES = ["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED"].map((value) => ({ value, label: value }));
const optionsOf = (items: ReadonlyArray<{ id: string; name: string }>) => items.map((item) => ({ value: item.id, label: item.name }));

/**
 * `journeyOf`: the records of a journey. The builder shows a journey's steps as those of a lead, so for a
 * journey of opportunities the conditions offered are the lead's: a person can then read what they check.
 */
export async function loadCatalogue({ caller, reader }: Reading, reach: Reach, trigger: TriggerChoice, journeyOf: "LEAD" | "OPPORTUNITY" | null = null): Promise<Catalogue> {
  const scope = scopeFor(trigger, journeyOf);
  const user = reader as never;
  const may = (module: string, need: "read" | "write") => (module === "applications" ? canUseApplications(user, need === "read" ? "read" : "update") : canUseModule(user, module, need));
  // An application has a lead and often an opportunity; what somebody does on a portal has a lead, and both of those when the form made them.
  const isAround = scope === "application" || scope === "portal";
  const hasOpportunity = scope === "opportunity" || scope === "opportunity_journey" || (isAround && reach.opportunityTypes.length > 0);
  const hasApplication = isAround && reach.isOn("PRODUCT_CATALOG") && may("applications", "read");
  const typeId = { opportunities: scope === "opportunity" ? trigger.opportunityTypeId ?? null : null, activities: trigger.activityTypeId ?? null };
  const fields = new Map<string, FieldOfRecord>();

  // `asked`: the name the role's field rules know it by. `typeId` undefined: any type, so a field hidden for one type counts as hidden.
  const add = (record: string, module: FieldPermissionModule, type: string | null | undefined, list: Array<{ key: string; label: string; kind: FieldKind; options?: FieldOfRecord["options"]; set?: boolean; asked?: string }>) => {
    const access = fieldPermissionMap(user, module, type ?? null);
    for (const { key, label, kind, options, set, asked = key } of list) {
      if (fields.has(`${record}.${key}`) || isFieldHidden(user, module, asked, type)) continue;
      fields.set(`${record}.${key}`, { field: `${record}.${key}`, label, kind, ...(options ? { options } : {}), canSet: !!set && may(module, "write") && access[asked] !== "readonly" });
    }
  };
  type OwnField = { key: string; label: string; type: string; options: unknown };
  const addCustom = async (record: string, module: FieldPermissionModule, object: CustomFieldObject, type: string | null | undefined) => addOwn(record, module, type, await readCustomFields(reader, object, type ?? null));
  const addOwn = async (record: string, module: FieldPermissionModule, type: string | null | undefined, own: OwnField[], before = "") => {
    const closed = await closedCustomFields(caller, own.map((field) => field.key));
    add(record, module, type, own.filter((field) => !closed.has(field.key) && Object.hasOwn(KINDS, formFieldType(field.type)) && /^[A-Za-z0-9_-]{1,100}$/.test(field.key)).map((field) => {
      const kind = KINDS[formFieldType(field.type)];
      const options = Array.isArray(field.options) && (kind === "choice" || kind === "several") ? (field.options as FieldOption[]).map((option) => ({ value: optionValueOf(option), label: optionLabelOf(option) })) : undefined;
      return { key: `${before}${field.key}`, asked: field.key, label: field.label, kind, options, set: kind !== "several" };
    }));
  };

  const people = new Map((await readColleagues(reader)).map((person) => [person.id, person.name ?? "Unnamed user"]));
  if (may("leads", "read")) {
    const statuses = (await readLeadStatuses(reader)).map((status) => ({ value: status.key, label: status.label }));
    // Phone and email are never offered: a value typed here would put a contact detail in the workflow.
    add("lead", "leads", null, [
      { key: "status", label: "Lead status", kind: "choice", options: statuses, set: true }, { key: "source", label: "Lead source", kind: "text", set: true }, { key: "company", label: "Lead company", kind: "text", set: true },
      { key: "name", label: "Lead name", kind: "text" }, { key: "ownerId", label: "Lead owner", kind: "person" }, { key: "score", label: "Lead score", kind: "number" },
    ]);
    await addCustom("lead", "leads", "LEAD", null);
    if (may("activities", "read")) add("leadActivity", "activities", undefined, [
      { key: "typeId", label: "The lead's latest activity: type", kind: "choice", options: optionsOf(reach.activityTypes) }, { key: "outcome", label: "The lead's latest activity: outcome", kind: "choice", options: OUTCOMES },
    ]);
  }
  let applicationStages: string[] = [];
  if (scope === "portal" && reach.triggers.some((entry) => entry.type === trigger.type)) {
    for (const { key, label, type } of portalFieldsOf(trigger.type)) fields.set(key, { field: key, label: `Portal: ${label}`, kind: KINDS[type], ...(key === "portal.formState" ? { options: PORTAL_FORM_STATES.map((state) => ({ ...state })) } : {}), canSet: false });
  }
  if (hasApplication) {
    const [stages, programs, own] = await Promise.all([
      query<{ name: string }>(`select s.name from "ApplicationStage" s join "Program" p on p.id = s."programId" and p."tenantId" = s."tenantId" where s."tenantId" = $1 group by s.name order by min(s."order"), s.name`, [reader.tenantId]),
      readPrograms(reader),
      // A field of one program or of all of them; the same key in two programs is offered once.
      query<OwnField>(
        `select fd.key, case when p.name is null then fd.label else fd.label || ' (' || p.name || ')' end as label, fd.type, fd.options
           from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId" left join "Program" p on p.id = fd."entityTypeId" and p."tenantId" = fd."tenantId"
          where fd."tenantId" = $1 and od.name = 'application' and fd."isCustom" and fd."deletedAt" is null and fd."isActive" order by (fd."entityTypeId" is not null), fd."order", fd."createdAt"`, [reader.tenantId]),
    ]);
    applicationStages = stages.map((stage) => stage.name);
    const byName = applicationStages.map((name) => ({ value: name, label: name })), isOneEvent = scope === "application";
    add("application", "applications", null, [
      { key: "stageName", label: "Application stage", kind: "choice", options: byName }, ...(isOneEvent ? [{ key: "fromStageName", label: "Application stage it came from", kind: "choice" as const, options: byName }] : []),
      { key: "stageState", label: "Application is open, won or closed", kind: "choice", options: ["OPEN", "WON", "CLOSED"].map((value) => ({ value, label: value })) }, { key: "programId", label: "Program", kind: "choice", options: optionsOf(programs) },
      { key: "universityName", label: "University", kind: "text" }, { key: "courseName", label: "Course", kind: "text" }, { key: "intakeName", label: "Intake", kind: "text" }, { key: "ownerId", label: "Application owner", kind: "person" },
      { key: "documentsLeft", label: "Required documents still to verify", kind: "number" },
      ...(isOneEvent ? [{ key: "documentName", label: "Document uploaded or reviewed", kind: "text" as const }, { key: "documentStatus", label: "Document review", kind: "choice" as const, options: ["PENDING", "VERIFIED", "REJECTED"].map((value) => ({ value, label: value })) }] : []),
    ]);
    await addOwn("application", "applications", null, own, "customFields.");
  }
  if ((scope === "opportunity" || (isAround && hasOpportunity)) && may("opportunities", "read")) {
    const type = trigger.opportunityTypeId ? reach.opportunityTypes.find((entry) => entry.id === trigger.opportunityTypeId) : undefined;
    add("opportunity", "opportunities", typeId.opportunities ?? undefined, [
      { key: "stageId", label: "Opportunity stage", kind: "choice", options: optionsOf(type?.stages ?? reach.opportunityTypes.flatMap((entry) => entry.stages)) }, { key: "amount", label: "Opportunity amount", kind: "number", set: true },
      { key: "expectedCloseDate", label: "Expected close date", kind: "date", set: true }, { key: "priority", label: "Opportunity priority", kind: "choice", options: PRIORITIES, set: true },
      { key: "title", label: "Opportunity title", kind: "text" }, { key: "ownerId", label: "Opportunity owner", kind: "person" },
    ]);
    if (type) await addCustom("opportunity", "opportunities", "OPPORTUNITY", type.id);
  }
  if (scope === "activity" && may("activities", "read")) {
    add("activity", "activities", typeId.activities ?? undefined, [
      { key: "outcome", label: "Activity outcome", kind: "choice", options: OUTCOMES, set: true }, { key: "dueAt", label: "Activity due", kind: "date" }, { key: "completedAt", label: "Activity completed", kind: "date" },
      // The words of sent emails are kept in an activity's notes.
      ...(messageTextHeldBack(user) ? [] : [{ key: "notes", label: "Activity notes", kind: "text" as const, set: true }]),
    ]);
    if (typeId.activities && reach.activityTypes.some((type) => type.id === typeId.activities)) await addCustom("activity", "activities", "ACTIVITY", typeId.activities);
  }
  if (scope === "task" && may("tasks", "read")) {
    for (const [key, label, kind, options] of [["title", "Task title", "text"], ["status", "Task status", "choice", TASK_STATUSES], ["priority", "Task priority", "choice", PRIORITIES], ["ownerId", "Task owner", "person"], ["dueAt", "Task due", "date"]] as const) {
      fields.set(`task.${key}`, { field: `task.${key}`, label, kind, ...(options ? { options: [...options] } : {}), canSet: false });
    }
  }

  const currentRecord = hasOpportunity && !isAround ? "opportunity" as const : !journeyOf && EITHER_RECORD(trigger.type) ? null : "lead" as const;
  // As the run does it: the task's own person, then the owner of the record the event is about (a call and an activity have none), then whoever caused the event.
  const taskGoesTo = scope === "application" ? "the application's owner" : scope === "portal" ? "the lead's owner" : hasOpportunity ? "the opportunity's owner" : journeyOf ? "the lead's owner" : scope === "activity" || trigger.type.startsWith("CALL_") || !Object.hasOwn(TRIGGERS, trigger.type) ? null
    : scope === "task" ? "the owner of the task that started it" : trigger.type === "MANUAL" ? "the record's owner" : "the lead's owner";
  const shows: Catalogue["shows"] = {
    tags: may("leads", "read") && !isFieldHidden(user, "leads", "tags", null), tasks: may("tasks", "read"),
    ownerOf: new Set([...(may("leads", "read") && !isFieldHidden(user, "leads", "ownerId", null) ? ["lead" as const] : []), ...(may("opportunities", "read") && !isFieldHidden(user, "opportunities", "ownerId", typeId.opportunities ?? undefined) ? ["opportunity" as const] : [])]),
    // One that is deleted or was never there reads the same as one that is closed to this account.
    activity: (type) => may("activities", "read") && reach.activityTypes.some((entry) => entry.id === type) && !isFieldHidden(user, "activities", "notes", type),
  };

  const open = (module: FieldPermissionModule, key: string, type?: string | null) => may(module, "write") && !isFieldHidden(user, module, key, type) && fieldPermissionMap(user, module, type ?? null)[key] !== "readonly";
  const ownerOf = new Set<"lead" | "opportunity">([
    ...(open("leads", "ownerId", null) ? ["lead" as const] : []), ...(hasOpportunity && open("opportunities", "ownerId", typeId.opportunities ?? undefined) ? ["opportunity" as const] : []),
  ]);
  const stages = new Map(hasOpportunity && open("opportunities", "stageId", typeId.opportunities ?? undefined)
    ? reach.opportunityTypes.filter((type) => !typeId.opportunities || type.id === typeId.opportunities).flatMap((type) => type.stages.map((stage) => [stage.id, `${type.name}: ${stage.name}`] as const)) : []);
  const activityTypes = new Map(may("activities", "write") ? reach.activityTypes.filter((type) => type.canLog && templateAllows(user, "activities", "create", type.id)).map((type) => [type.id, type.name] as const) : []);
  const [emailTemplates, whatsAppTemplates] = await Promise.all([readEmailTemplates(reader), readWhatsAppTemplates(reader, reach)]);

  const available: Record<StepName, boolean> = {
    wait: true, if: fields.size > 0, stop: true, notify_person: true, wait_for_email: emailTemplates.size > 0, send_email: emailTemplates.size > 0, send_whatsapp: whatsAppTemplates.size > 0,
    set_fields: [...fields.values()].some((field) => field.canSet), add_tag: open("leads", "tags", null), remove_tag: open("leads", "tags", null), clear_field: [...fields.values()].some((field) => field.canSet && /^(lead\.(?!status$)|application\.)/.test(field.field)),
    change_stage: stages.size > 0, change_application_stage: hasApplication && may("applications", "write") && applicationStages.length > 0, assign_owner: ownerOf.size > 0, auto_assign: ownerOf.size > 0,
    create_task: may("tasks", "write"), log_activity: activityTypes.size > 0,
  };
  return { fields, steps: new Set(STEP_NAMES.filter((name) => available[name])), currentRecord, taskGoesTo, shows, ownerOf, people, stages, applicationStages: new Set(applicationStages), activityTypes, emailTemplates, whatsAppTemplates };
}

// --- A trigger's own settings ---

export type SettingChoices = { changedFields: Array<{ id: string; name: string }>; portals: PortalChoices["portals"]; fees: PortalChoices["fees"]; programs: Kind[] };
const NO_CHOICES: SettingChoices = { changedFields: [], portals: [], fees: [], programs: [] };
/** What the settings of this trigger can be set to. Nothing for a trigger without settings, or one that is closed to the account. */
export async function readSettingChoices(reader: User, reach: Reach, type: string, catalogue: Catalogue): Promise<SettingChoices> {
  if (!reach.triggers.some((entry) => entry.type === type)) return NO_CHOICES;
  if (type === "APPLICATION_UPDATED") {
    const own = [...catalogue.fields.values()].filter((field) => field.field.startsWith("application.customFields."));
    return { ...NO_CHOICES, changedFields: [...APPLICATION_CHANGE_FIELDS.map(({ key, label }) => ({ id: key, name: label })), ...own.map((field) => ({ id: field.field.slice("application.".length), name: field.label }))] };
  }
  if (!isPortalTrigger(type)) return NO_CHOICES;
  const [{ portals, fees }, programs] = await Promise.all([portalChoices(reader as never), readPrograms(reader)]);
  return { ...NO_CHOICES, portals, fees, programs: programs.map(({ id, name }) => ({ id, name })) };
}

/** The approved versions the builder offers. */
async function readEmailTemplates(reader: User): Promise<Map<string, EmailTemplate>> {
  const rows = await listApprovedEmailTemplateVersions(reader as never);
  return new Map(rows.map((row) => [row.id, { id: row.id, name: row.name, version: Number(row.version), subject: row.subject, purpose: row.purpose }]));
}

/** The approved WhatsApp templates the builder offers, less login codes and ones an admin still has to set up. The numbers they go out from are never read out. */
async function readWhatsAppTemplates(reader: User, reach: Reach): Promise<Map<string, WhatsAppTemplate>> {
  if (!reach.isOn("COMMUNICATIONS_WHATSAPP") || reader.isPartner || !canUseModule(reader as never, "automations", "write")) return new Map();
  try {
    const { templates } = await listTemplatesForAutomations(reader as never);
    return new Map(templates.filter((row) => !row.loginCode && !row.notSetUp.length).map((row) => [row.id, {
      id: row.id, name: row.name, language: row.language, text: row.components.find((part) => String(part.type).toUpperCase() === "BODY")?.text ?? null,
      blanks: row.fields.filter((field) => !field.kind || field.kind === "text").map((field) => ({ key: field.key, label: field.label, ...(field.maxLength ? { maxLength: field.maxLength } : {}) })),
      defaults: stepVariables({ variables: row.variables }),
    }]));
  } catch (error) {
    if (error instanceof WhatsAppError) return new Map();
    throw error;
  }
}

const MANY = 100;
/** The catalogue as an answer. A long list is cut, and says so. */
export function describeCatalogue(catalogue: Catalogue) {
  const some = <Item, Out>(items: Iterable<Item>, shape: (item: Item) => Out) => [...items].slice(0, MANY).map(shape);
  const long = [["fields", catalogue.fields], ["stages", catalogue.stages], ["applicationStages", catalogue.applicationStages], ["activityTypes", catalogue.activityTypes], ["emailTemplates", catalogue.emailTemplates], ["whatsAppTemplates", catalogue.whatsAppTemplates]] as const;
  return {
    operators: Object.fromEntries([...new Set([...catalogue.fields.values()].map((field) => field.kind))].map((kind) => [kind, operatorsFor(kind)])),
    fields: some(catalogue.fields.values(), (field) => compact({
      field: field.field, label: field.label, kind: field.kind, canSet: field.canSet || null,
      options: field.options ? field.options.slice(0, 50).map((option) => (option.label === option.value ? option.value : { value: option.value, label: option.label })) : null, moreOptions: field.options && field.options.length > 50 ? field.options.length - 50 : null,
    })),
    ownersOf: [...catalogue.ownerOf],
    stages: some(catalogue.stages, ([id, name]) => ({ id, name })),
    applicationStages: some(catalogue.applicationStages, (stage) => stage),
    activityTypes: some(catalogue.activityTypes, ([id, name]) => ({ id, name })),
    emailTemplates: some(catalogue.emailTemplates.values(), (row) => ({ id: row.id, name: row.name, version: row.version, subject: row.subject, purpose: row.purpose })),
    whatsAppTemplates: some(catalogue.whatsAppTemplates.values(), (row) => ({
      id: row.id, name: row.name, language: row.language, text: row.text?.slice(0, 600) ?? null, blanks: row.blanks.map((blank) => compact({ blank: blank.key, label: blank.label, hasDefault: !!row.defaults[blank.key] || null })),
    })),
    cut: long.filter(([, list]) => list.size > MANY).map(([name, list]) => `Only the first ${MANY} of ${list.size} ${name} are listed.`),
  };
}
