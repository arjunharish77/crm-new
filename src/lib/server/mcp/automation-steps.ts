import { createHash, randomUUID } from "crypto";
import { z } from "zod";
import { TRIGGER_TYPES } from "@/components/automations/trigger-types";
import { WAIT_TIMEOUT_MAX_MINUTES } from "@/lib/automation-engagement";
import { PORTAL_BLANK_SOURCES, stepVariables, WHATSAPP_STEP, type StepVariable } from "@/lib/whatsapp/automation-step";
import { ToolError } from "@/mcp/types";

// Automations as an AI app writes and reads them: a plain list of steps, with the paths of a branch inside it.
// This file turns that list into what the CRM's builder saves (steps with a place on the canvas, and lines
// between them) and back. No database here: what may be used comes in as a Catalogue.
//
// Only the steps in SHAPES can be written. Anything that sends data out of the CRM or starts something else
// (webhooks, app actions, other automations, calls) isn't in it, so it can't be written at any depth.

export type FieldKind = "text" | "number" | "date" | "choice" | "several" | "person" | "yes_no";
export type FieldOfRecord = { field: string; label: string; kind: FieldKind; options?: Array<{ value: string; label: string }>; canSet: boolean };
export type EmailTemplate = { id: string; name: string; version: number; subject: string | null; purpose: string };
export type WhatsAppTemplate = { id: string; name: string; language: string; text: string | null; blanks: Array<{ key: string; label: string; maxLength?: number }>; defaults: Record<string, StepVariable> };
/** What this account may use for one trigger. A field, person or template that isn't in it doesn't exist here. */
export type Catalogue = {
  fields: ReadonlyMap<string, FieldOfRecord>;
  steps: ReadonlySet<StepName>;
  /** The record a saved "assign owner" step means by "current". Null: it can be a lead or an opportunity, so an AI app always says which. */
  currentRecord: "lead" | "opportunity" | null;
  /** Who gets a task that names nobody, in words. Null: whoever caused the event, so the step has to name somebody. */
  taskGoesTo: string | null;
  /** What of a saved step this account may read: a step about something closed to it is only named. */
  shows: { tags: boolean; ownerOf: ReadonlySet<"lead" | "opportunity">; tasks: boolean; activity: (typeId: string) => boolean };
  /** Whose owner a step may change. */
  ownerOf: ReadonlySet<"lead" | "opportunity">;
  people: ReadonlyMap<string, string>;
  stages: ReadonlyMap<string, string>;
  /** Stages of applications go by name: one automation covers every program that has a stage of that name. */
  applicationStages: ReadonlySet<string>;
  activityTypes: ReadonlyMap<string, string>;
  emailTemplates: ReadonlyMap<string, EmailTemplate>;
  whatsAppTemplates: ReadonlyMap<string, WhatsAppTemplate>;
};

export const LIMITS = { steps: 40, depth: 4, conditions: 10, values: 10, waitDays: 365 } as const;
export const nothingSaved = (why: string) => new ToolError(`Nothing was saved: ${why}`);

// --- What an AI app may send ---

// A run fills in {{…}} only in some places and leaves it as it is in others, so it is refused everywhere.
const plain = (max: number) => z.string().trim().min(1).max(max).refine((value) => !/\{\{|\}\}/.test(value), "has a merge field: only a template can fill one in");
const line = (max: number) => plain(max).refine((value) => !/[\r\n]/.test(value), "has more than one line");
const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "isn't an id");
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "isn't a time such as 09:30");
const unit = z.enum(["minutes", "hours", "days"]);
const scalar = z.union([z.string().trim().min(1).max(200), z.number(), z.boolean()]);
const path = z.array(z.unknown()).max(LIMITS.steps).default([]);
const name = line(80).optional();

export const OPERATORS = ["equals", "not_equals", "in", "not_in", "contains", "greater_than", "less_than", "before", "after", "contains_data", "not_contains_data"] as const;
const condition = z.strictObject({ field: z.string().min(1).max(120), operator: z.enum(OPERATORS).default("equals"), value: z.union([scalar, z.array(scalar).min(1).max(50)]).optional() });

const SHAPES = {
  wait: z.strictObject({ step: z.literal("wait"), name, amount: z.int().min(1).max(LIMITS.waitDays * 1440), unit, onlyBetween: z.strictObject({ from: clock, until: clock }).optional() }),
  if: z.strictObject({ step: z.literal("if"), name, match: z.enum(["all", "any"]).default("all"), conditions: z.array(condition).min(1).max(LIMITS.conditions), yes: path, no: path }),
  wait_for_email: z.strictObject({ step: z.literal("wait_for_email"), name, until: z.enum(["opened", "clicked", "opened_or_clicked"]).default("clicked"), amount: z.int().min(1).max(WAIT_TIMEOUT_MAX_MINUTES), unit, engaged: path, notEngaged: path }),
  set_fields: z.strictObject({ step: z.literal("set_fields"), name, values: z.array(z.strictObject({ field: z.string().min(1).max(120), value: scalar })).min(1).max(LIMITS.values) }),
  add_tag: z.strictObject({ step: z.literal("add_tag"), name, tag: line(60) }),
  remove_tag: z.strictObject({ step: z.literal("remove_tag"), name, tag: line(60) }),
  clear_field: z.strictObject({ step: z.literal("clear_field"), name, field: z.string().min(1).max(120) }),
  change_stage: z.strictObject({ step: z.literal("change_stage"), name, stageId: id }),
  change_application_stage: z.strictObject({ step: z.literal("change_application_stage"), name, stage: line(200) }),
  assign_owner: z.strictObject({ step: z.literal("assign_owner"), name, userId: id, record: z.enum(["lead", "opportunity"]).default("lead") }),
  auto_assign: z.strictObject({ step: z.literal("auto_assign"), name, record: z.enum(["lead", "opportunity"]).default("lead") }),
  create_task: z.strictObject({ step: z.literal("create_task"), name, title: line(200), description: plain(2_000).optional(), userId: id.optional(), priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]).default("MEDIUM") }),
  log_activity: z.strictObject({ step: z.literal("log_activity"), name, activityTypeId: id, notes: plain(2_000).optional() }),
  notify_person: z.strictObject({ step: z.literal("notify_person"), name, userId: id, title: line(120), message: plain(500) }),
  send_email: z.strictObject({ step: z.literal("send_email"), name, templateId: id }),
  send_whatsapp: z.strictObject({
    step: z.literal("send_whatsapp"), name, templateId: id,
    blanks: z.array(z.strictObject({ blank: z.string().min(1).max(100), text: line(500).optional(), from: z.enum(["lead.name", "lead.firstName", "owner.name", "owner.firstName", "workspace.name", ...PORTAL_BLANK_SOURCES]).optional(), ifEmpty: line(200).optional() })).max(40).default([]),
  }),
  stop: z.strictObject({ step: z.literal("stop"), name, reason: line(200).optional() }),
} as const;

export type StepName = keyof typeof SHAPES;
export const STEP_NAMES = Object.keys(SHAPES) as StepName[];
type Parsed = { [Name in StepName]: z.output<(typeof SHAPES)[Name]> };
type Condition = z.output<typeof condition>;
/** A step whose own settings are read; the steps on its paths are read too. */
export type Step = Exclude<Parsed[StepName], { step: "if" } | { step: "wait_for_email" }>
  | (Omit<Parsed["if"], "yes" | "no"> & { yes: Step[]; no: Step[] })
  | (Omit<Parsed["wait_for_email"], "engaged" | "notEngaged"> & { engaged: Step[]; notEngaged: Step[] });

/** How each step is written, for the AI. */
export const STEP_HELP: Record<StepName, string> = {
  wait: '{"step":"wait","amount":2,"unit":"days"}; optional "onlyBetween":{"from":"09:00","until":"18:00"} (the workspace\'s time)',
  if: '{"step":"if","match":"all","conditions":[{"field":"lead.status","operator":"equals","value":"NEW"}],"yes":[steps],"no":[steps]}. The two paths never come together again, so it is the last step of its list: put what follows inside "yes" and "no"',
  wait_for_email: '{"step":"wait_for_email","until":"clicked","amount":3,"unit":"days","engaged":[steps],"notEngaged":[steps]}, somewhere after send_email. until: opened, clicked or opened_or_clicked. It is the last step of its list',
  set_fields: '{"step":"set_fields","values":[{"field":"lead.status","value":"CONTACTED"}]}: only fields with canSet, and all of one record. A field of an application is set only when its program has that field',
  add_tag: '{"step":"add_tag","tag":"Hot"}: on the lead',
  remove_tag: '{"step":"remove_tag","tag":"Hot"}: from the lead',
  clear_field: '{"step":"clear_field","field":"lead.source"}: empties a field of the lead or of the application, only one with canSet',
  change_stage: '{"step":"change_stage","stageId":"…"}: of the opportunity',
  change_application_stage: '{"step":"change_application_stage","stage":"Documents received"}: moves the application to the stage with this name, from applicationStages',
  assign_owner: '{"step":"assign_owner","userId":"…","record":"lead"}: gives it to one fixed person',
  auto_assign: '{"step":"auto_assign","record":"lead"}: the workspace\'s own assignment rules choose the person',
  create_task: '{"step":"create_task","title":"Call them","description":"…","priority":"HIGH","userId":"…"}. A task can\'t get a due date here: say so if one was asked for',
  log_activity: '{"step":"log_activity","activityTypeId":"…","notes":"…"}',
  notify_person: '{"step":"notify_person","userId":"…","title":"…","message":"…"}: a notification inside the CRM to one colleague',
  send_email: '{"step":"send_email","templateId":"…"}: an approved email template, to the lead',
  send_whatsapp: '{"step":"send_whatsapp","templateId":"…","blanks":[{"blank":"body.1","from":"lead.name","ifEmpty":"there"},{"blank":"body.2","text":"Monday"}]}: an approved WhatsApp template, to the lead. A blank that has a default may be left out. When a portal starts the automation, "from" can also be one of its fields (portal.feeName, portal.amountDue, portal.dueDate, portal.link; portal.linkEnd for a button\'s link)',
  stop: '{"step":"stop","reason":"…"}: ends the run on this path',
};

/** The same for one trigger: who gets a task depends on it. */
export const stepHelp = (step: StepName, catalogue: Pick<Catalogue, "taskGoesTo">) => (step !== "create_task" ? STEP_HELP[step] : `${STEP_HELP.create_task}. ${catalogue.taskGoesTo
  ? `Without "userId" it goes to ${catalogue.taskGoesTo}, as it was when the run began: after assign_owner give "userId" too`
  : '"userId" is needed for this trigger: a task that names nobody would go to whoever caused the event'}`);

const shown = (text: unknown) => String(text).replace(/[^\p{L}\p{N} _.:-]/gu, "").slice(0, 60);
const WHY_NOT = "An AI app can write only the steps that describe_automation_options lists. A step that sends data out of the CRM, calls something outside it, or starts a call or another automation is added by a person in the CRM";

/** The steps as sent, read strictly. Every problem is said in words with its place, a few at a time. */
export function readSteps(input: readonly unknown[]): Step[] {
  const problems: string[] = [];
  let total = 0;
  const readList = (list: readonly unknown[], where: string, depth: number, emailBefore: boolean): Step[] => {
    if (depth > LIMITS.depth) { problems.push(`${where.slice(0, -3)} is too deep: paths can be ${LIMITS.depth - 1} inside each other at most`); return []; }
    return list.flatMap((raw, index): Step[] => {
      const place = `${where}step ${index + 1}`;
      total += 1;
      if (total > LIMITS.steps) return [];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) { problems.push(`${place} isn't a step`); return []; }
      // `means` is what get_automation adds to explain a step; sent back, it changes nothing.
      const { means: _means, ...settings } = raw as Record<string, unknown>;
      const kind = settings.step;
      if (typeof kind !== "string" || !Object.hasOwn(SHAPES, kind)) { problems.push(`${place}: "${shown(kind ?? "")}" can't be used. ${WHY_NOT}`); return []; }
      for (const list of ["conditions", "values"]) if (Array.isArray(settings[list])) settings[list] = settings[list].map((entry) => (entry && typeof entry === "object" && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "means")) : entry));
      const read = SHAPES[kind as StepName].safeParse(settings);
      if (!read.success) {
        problems.push(...read.error.issues.slice(0, 3).map((issue) => {
          if (issue.code === "unrecognized_keys") return `${place} (${kind}) has no setting ${issue.keys.slice(0, 3).map((key) => `"${shown(key)}"`).join(", ")}`;
          return `${place} (${kind}): ${issue.path.join(".") || "the step"} ${issue.code === "custom" || issue.code === "invalid_format" ? issue.message : "is missing or not allowed"}`;
        }));
        return [];
      }
      const step = read.data as Parsed[StepName];
      if ((step.step === "if" || step.step === "wait_for_email" || step.step === "stop") && index < list.length - 1) problems.push(`${place} (${kind}) has steps after it. ${step.step === "stop" ? "Nothing runs after stop" : "Put them inside its paths"}`);
      const hasEmail = emailBefore || list.slice(0, index).some((entry) => (entry as { step?: unknown } | null)?.step === "send_email");
      if (step.step === "wait_for_email" && !hasEmail) problems.push(`${place} (${kind}) needs a send_email step before it`);
      const below = (inner: readonly unknown[], label: string) => readList(inner, `${place} › ${label} › `, depth + 1, hasEmail);
      if (step.step === "if") return [{ ...step, yes: below(step.yes, "yes"), no: below(step.no, "no") }];
      if (step.step === "wait_for_email") return [{ ...step, engaged: below(step.engaged, "engaged"), notEngaged: below(step.notEngaged, "notEngaged") }];
      return [step];
    });
  };
  const steps = readList(input, "", 1, false);
  if (total > LIMITS.steps) problems.unshift(`there are too many steps. ${LIMITS.steps} is the most, with the ones on every path`);
  refuse(problems);
  return steps;
}

function refuse(problems: readonly string[]) {
  if (problems.length) throw nothingSaved(`${[...new Set(problems)].slice(0, 8).join("; ")}.`);
}

// --- Into the builder's form ---

type Data = Record<string, unknown>;
export type Node = { id: string; type: string; position: { x: number; y: number }; data: Data };
export type Edge = { id: string; source: string; target: string; label?: string; type: string; markerEnd: { type: string } };
export type Workflow = { config: Record<string, unknown>; nodes: Node[]; edges: Edge[] };

/** The builder's names for its steps (NODE_TYPES in builder-shared.tsx; a test keeps the two the same). */
export const STEP_LABELS: Record<string, string> = {
  trigger: "Trigger", condition: "If/else", multi_if_else: "Multi if/else", compare: "Compare", wait: "Wait", wait_until_activity: "Wait until activity", split_test: "Split test", wait_for_engagement: "Wait for email engagement",
  update_lead: "Update lead", update_opportunity: "Update opportunity", update_activity: "Update activity", add_activity: "Add activity", add_opportunity: "Add opportunity", distribute_lead: "Distribute lead", distribute_opportunity: "Distribute opportunity",
  assign_owner: "Assign owner", change_stage: "Change stage", change_application_stage: "Change application stage", update_application: "Update application", share_opportunity: "Share opportunity", stop_share_opportunity: "Stop sharing opportunity",
  calculate_commission: "Calculate partner commission", award_points: "Award gamification points", evaluate_badges: "Evaluate badges", tag_lead: "Tag lead", remove_tag: "Remove tag", add_to_list: "Add to list", remove_from_list: "Remove from list", star_lead: "Star lead",
  create_task: "Create task", apply_task_playbook: "Apply task playbook", update_task: "Update task", assign_task: "Assign task", reschedule_task: "Reschedule task", complete_task: "Complete task", clear_field: "Clear field",
  notify_user: "Notify user", stop: "Stop automation", send_email: "Send Email / Notify", send_whatsapp_template: "Send WhatsApp template", call_with_voice_bot: "Call with voice bot", webhook: "Webhook", run_automation: "Run another automation", call_app_action: "Call app action",
  assign_case: "Assign case", add_case_comment: "Add case comment", create_case: "Create case", update_case: "Update case", escalate_case: "Escalate case", send_case_acknowledgement: "Send case acknowledgement", send_case_response: "Send case response",
  pause_case_sla: "Pause case SLA", resume_case_sla: "Resume case SLA", apply_case_macro: "Apply case macro", add_case_to_queue: "Add case to queue", close_case: "Close case", reopen_case: "Reopen case",
};
/** Said for a step an AI app can't write. By its type only: its name, address and settings may hold anything. */
const labelOfType = (type: unknown) => (typeof type === "string" && Object.hasOwn(STEP_LABELS, type) ? STEP_LABELS[type] : "A step of another kind");

const RECORDS = { lead: "update_lead", opportunity: "update_opportunity", activity: "update_activity", application: "update_application" } as const;
const recordOf = (field: string) => field.slice(0, field.indexOf("."));
const YES_NO = ["true", "false"];
const OPERATORS_OF: Record<FieldKind, readonly string[]> = {
  text: ["equals", "not_equals", "in", "not_in", "contains"], number: ["equals", "not_equals", "greater_than", "less_than"], date: ["equals", "before", "after"],
  choice: ["equals", "not_equals", "in", "not_in"], person: ["equals", "not_equals", "in", "not_in"], yes_no: ["equals"], several: ["contains"],
};
export const operatorsFor = (kind: FieldKind) => [...OPERATORS_OF[kind], "contains_data", "not_contains_data"];

/** One value of a field as the CRM keeps it, or what is wrong with it. */
function valueOf(field: FieldOfRecord, value: unknown, people: Catalogue["people"]): { value: unknown } | { wrong: string } {
  const text = String(value).trim();
  if (/\{\{|\}\}/.test(text)) return { wrong: "can't hold a merge field" };
  if (field.kind === "number") return typeof value !== "boolean" && Number.isFinite(Number(text)) ? { value: Number(text) } : { wrong: "needs a number" };
  if (field.kind === "yes_no") return YES_NO.includes(text.toLowerCase()) ? { value: text.toLowerCase() } : { wrong: "needs true or false" };
  if (field.kind === "date") return /^\d{4}-\d{2}-\d{2}$/.test(text) && new Date(`${text}T00:00:00Z`).toJSON()?.startsWith(text) ? { value: text } : { wrong: "needs a day such as 2027-01-31" };
  if (field.kind === "person") return people.has(text) ? { value: text } : { wrong: "needs the id of an active colleague, from list_users" };
  if (field.options) {
    const option = field.options.find((entry) => entry.value === text) ?? field.options.find((entry) => [entry.value, entry.label].some((word) => word.toLowerCase() === text.toLowerCase()));
    return option ? { value: option.value } : { wrong: `needs one of its options: ${field.options.slice(0, 15).map((entry) => entry.value).join(", ")}` };
  }
  return { value: text };
}

/** The settings of one step as the builder saves them. What this account can't use is named in `problems`. */
function settingsOf(step: Step, catalogue: Catalogue, say: (problem: string) => void): Data {
  const person = (userId: string) => { if (!catalogue.people.has(userId)) say("needs the id of an active colleague, from list_users"); return userId; };
  const field = (key: string) => { const found = catalogue.fields.get(key); if (!found) say(`"${shown(key)}" isn't a field that can be used here`); return found; };
  switch (step.step) {
    case "wait": {
      if (step.amount * { minutes: 1, hours: 60, days: 1440 }[step.unit] > LIMITS.waitDays * 1440) say(`waits longer than ${LIMITS.waitDays} days`);
      return { type: "wait", duration: step.amount, unit: step.unit, ...(step.onlyBetween ? { allowedFrom: step.onlyBetween.from, allowedUntil: step.onlyBetween.until } : {}) };
    }
    case "if": {
      const conditions = step.conditions.map((entry: Condition) => {
        const known = field(entry.field);
        if (!known) return { field: "", operator: "equals", value: "" };
        const { operator } = entry;
        if (!operatorsFor(known.kind).includes(operator)) say(`${known.field} takes ${operatorsFor(known.kind).join(", ")}, not ${operator}`);
        if (operator === "contains_data" || operator === "not_contains_data") {
          if (entry.value !== undefined && entry.value !== "") say(`${known.field} ${operator} takes no value`);
          return { field: known.field, operator, value: "" };
        }
        if (entry.value === undefined) { say(`${known.field} ${operator} needs a value`); return { field: known.field, operator, value: "" }; }
        const isList = operator === "in" || operator === "not_in";
        if (Array.isArray(entry.value) && !isList) say(`${known.field} ${operator} takes one value, not a list`);
        const values = [entry.value].flat().map((one) => { const read = valueOf(known, one, catalogue.people); if ("wrong" in read) { say(`${known.field} ${read.wrong}`); return ""; } return read.value; });
        return { field: known.field, operator, value: isList ? values.map(String) : values[0] };
      });
      return { type: "condition", conditions, conditionLogic: step.match === "any" ? "OR" : "AND", ...conditions[0] };
    }
    case "wait_for_email": {
      if (step.amount * { minutes: 1, hours: 60, days: 1440 }[step.unit] > WAIT_TIMEOUT_MAX_MINUTES) say("waits longer than 30 days");
      return { type: "wait_for_engagement", events: step.until === "opened" ? ["OPENED"] : step.until === "clicked" ? ["CLICKED"] : ["OPENED", "CLICKED"], timeoutDuration: step.amount, timeoutUnit: step.unit };
    }
    case "set_fields": {
      const records = new Set(step.values.map((entry) => recordOf(entry.field)));
      if (records.size > 1) say("changes fields of more than one record. Use one step for each");
      const updates = step.values.map((entry) => {
        const known = field(entry.field);
        if (!known) return { field: "", value: "" };
        if (!known.canSet) say(`${known.field} can't be set by this account`);
        const read = valueOf(known, entry.value, catalogue.people);
        if ("wrong" in read) say(`${known.field} ${read.wrong}`);
        return { field: known.field.slice(known.field.indexOf(".") + 1), value: "wrong" in read ? "" : read.value };
      });
      if (new Set(updates.map((entry) => entry.field)).size < updates.length) say("sets the same field twice");
      return { type: RECORDS[[...records][0] as keyof typeof RECORDS] ?? "update_lead", updates, ...updates[0] };
    }
    case "add_tag": return { type: "tag_lead", value: step.tag };
    case "remove_tag": return { type: "remove_tag", value: step.tag };
    case "clear_field": {
      const known = field(step.field);
      if (known && (!known.canSet || !["lead", "application"].includes(recordOf(known.field)) || known.field === "lead.status")) say(`${known.field} can't be emptied here`);
      return { type: "clear_field", field: step.field.replace(/^lead\./, "") };
    }
    case "change_application_stage":
      if (!catalogue.applicationStages.has(step.stage)) say("needs the name of a stage from applicationStages in describe_automation_options");
      return { type: "change_application_stage", stageName: step.stage };
    case "change_stage": {
      const stage = catalogue.stages.get(step.stageId);
      if (!stage) say("needs a stage's id, from describe_automation_options");
      return { type: "change_stage", stageId: step.stageId, stageName: stage ?? "" };
    }
    case "assign_owner":
    case "auto_assign": {
      if (!catalogue.ownerOf.has(step.record)) say(`can't change the owner of ${step.record === "lead" ? "a lead" : "an opportunity"} here`);
      if (step.step === "auto_assign") return { type: step.record === "lead" ? "distribute_lead" : "distribute_opportunity" };
      return { type: "assign_owner", ownerId: person(step.userId), ownerName: catalogue.people.get(step.userId) ?? "", target: step.record };
    }
    case "create_task":
      if (!step.userId && !catalogue.taskGoesTo) say("needs userId for this trigger: a task that names nobody would go to whoever caused the event");
      return { type: "create_task", title: step.title, description: step.description ?? "", priority: step.priority, ...(step.userId ? { ownerId: person(step.userId) } : {}) };
    case "log_activity": {
      if (!catalogue.activityTypes.has(step.activityTypeId)) say("needs an activity type people can log, from describe_automation_options");
      return { type: "add_activity", activityTypeId: step.activityTypeId, typeId: step.activityTypeId, notes: step.notes ?? "" };
    }
    case "notify_person": return { type: "notify_user", userId: person(step.userId), title: step.title, message: step.message };
    case "send_email": {
      const template = catalogue.emailTemplates.get(step.templateId);
      if (!template) say("needs the id of an approved email template, from describe_automation_options");
      return { type: "send_email", channel: "EMAIL", contentMode: "TEMPLATE", templateId: step.templateId, templateName: template ? `${template.name} (v${template.version})` : "", emailCategory: template?.purpose ?? "" };
    }
    case "send_whatsapp": {
      const template = catalogue.whatsAppTemplates.get(step.templateId);
      if (!template) { say("needs the id of an approved WhatsApp template, from describe_automation_options"); return { type: WHATSAPP_STEP, templateId: step.templateId, variables: {} }; }
      const variables: Record<string, StepVariable> = { ...template.defaults };
      const given = new Set<string>();
      for (const { blank, text, from, ifEmpty } of step.blanks) {
        const known = template.blanks.find((entry) => entry.key === blank);
        if (!known) { say(`that template has no blank "${shown(blank)}"`); continue; }
        if (given.has(blank)) say(`fills the blank ${blank} twice`);
        given.add(blank);
        if (!!text === !!from || (ifEmpty && !from)) { say(`the blank ${blank} takes either text, or from with an optional ifEmpty`); continue; }
        // The end of a link comes with the link.
        if (from?.startsWith("portal.") && !catalogue.fields.has(from === "portal.linkEnd" ? "portal.link" : from)) say(`the blank ${blank} can't take ${from}: what starts this automation doesn't have it`);
        if (text && known.maxLength && text.length > known.maxLength) say(`the blank ${blank} takes ${known.maxLength} characters at most`);
        variables[blank] = from ? { source: from, ...(ifEmpty ? { fallback: ifEmpty } : {}) } : { source: "text", value: text! };
      }
      const open = template.blanks.filter(({ key }) => !variables[key] || (variables[key].source === "text" && !variables[key].value?.trim()));
      if (open.length) say(`these blanks of the template need a value: ${open.map(({ key }) => key).join(", ")}`);
      return { type: WHATSAPP_STEP, templateId: step.templateId, variables };
    }
    case "stop": return { type: "stop", reason: step.reason ?? "" };
  }
}

type Planned = { data: Data; paths: Array<{ label: string; steps: Planned[] }> };
const pathsOf = (step: Step): Array<{ label: string; steps: Step[] }> => (step.step === "if" ? [{ label: "Yes", steps: step.yes }, { label: "No", steps: step.no }]
  : step.step === "wait_for_email" ? [{ label: "Engaged", steps: step.engaged }, { label: "No engagement", steps: step.notEngaged }] : []);
const PATH_ORDER = ["yes", "no", "engaged", "no engagement"];
const pathKey = (label: unknown) => String(label ?? "").trim().toLowerCase();

const isNothing = (value: unknown) => value === undefined || value === null || value === "" || value === false || (Array.isArray(value) && !value.length) || (typeof value === "object" && value !== null && !Array.isArray(value) && !Object.keys(value).length);
const COSMETIC = new Set(["nodeId", "stageName", "ownerName", "templateName"]);
/** An application's stage goes by its name: there it is the setting itself. */
const isCosmetic = (key: string, record: object) => COSMETIC.has(key) && !(key === "stageName" && (record as Data).type === "change_application_stage");
/** The same text for the same settings, whatever the order of the keys, and without empty ones. */
function sameText(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sameText).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([key, inner]) => !isNothing(inner) && !isCosmetic(key, value)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, inner]) => `${key}:${sameText(inner)}`).join(",")}}`;
  return JSON.stringify(String(value ?? ""));
}

const typeOf = (node: { data?: Data } | null | undefined) => String(node?.data?.type ?? "");
export const branchId = (parentId: string, label: string) => `${parentId}-${label.toLowerCase().replace(/\s+/g, "-")}`;

/** A step with its place: the list it stands in (the step and path above it, "" for the first list). */
type Placed<T> = { step: T; list: string; at: number };

/** The saved steps from top to bottom, each path in turn. */
function placedNodes({ nodes, edges }: Pick<Workflow, "nodes" | "edges">): Array<Placed<Node>> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  const found: Array<Placed<Node>> = [];
  const follow = (from: string, list: string) => {
    let at = 0;
    for (let next = byId.get(edges.find((edge) => edge.source === from)?.target ?? ""); next && !seen.has(next.id);) {
      const step: Node = next;
      seen.add(step.id);
      found.push({ step, list, at: at++ });
      const out = edges.filter((edge) => edge.source === step.id);
      const paths = out.filter((edge) => PATH_ORDER.includes(pathKey(edge.label))).sort((a, b) => PATH_ORDER.indexOf(pathKey(a.label)) - PATH_ORDER.indexOf(pathKey(b.label)));
      for (const edge of paths) if (typeOf(byId.get(edge.target)) === "branch") follow(edge.target, `${step.id} ${pathKey(edge.label)}`);
      next = paths.length ? undefined : byId.get(out[0]?.target ?? "");
    }
  };
  const start = nodes.find((node) => typeOf(node) === "trigger");
  if (start) follow(start.id, "");
  return found;
}

/** What a step does, without its name. An "assign owner" step for the current record is the same as one that names that record. */
const doesWhat = ({ label: _label, ...data }: Data, catalogue: Catalogue) => sameText(settled(data, catalogue));
const settled = (data: Data, { currentRecord }: Catalogue): Data => (data.type === "assign_owner" && data.target !== "lead" && data.target !== "opportunity" ? { ...data, target: currentRecord ?? "current" } : data);

/** Steps that tell somebody something. Another text or template is another message, also in the same place. */
const MESSAGES = new Set(["send_email", WHATSAPP_STEP, "notify_user"]);

/**
 * Which saved step each new one is. Somebody who waits in a run goes on at the step with the id they wait for, so
 * an id may only stay with a step that is still the same one: first the steps that do exactly the same, in the
 * same order; then a changed step of the same kind in the same place of the same list, unless it is a message.
 */
function keptIds(plan: readonly Planned[], old: ReadonlyArray<Placed<Node>>, catalogue: Catalogue): Map<Planned, string> {
  const flat: Planned[] = [];
  const flatten = (list: readonly Planned[]) => { for (const step of list) { flat.push(step); for (const path of step.paths) flatten(path.steps); } };
  flatten(plan);
  const [now, before] = [flat.map((step) => doesWhat(step.data, catalogue)), old.map(({ step }) => doesWhat(step.data, catalogue))];
  // The longest common run of steps, so that nothing changes places.
  const most = Array.from({ length: now.length + 1 }, () => new Array<number>(before.length + 1).fill(0));
  for (let i = now.length - 1; i >= 0; i -= 1) for (let j = before.length - 1; j >= 0; j -= 1) most[i][j] = now[i] === before[j] ? most[i + 1][j + 1] + 1 : Math.max(most[i + 1][j], most[i][j + 1]);
  const ids = new Map<Planned, string>();
  for (let i = 0, j = 0; i < now.length && j < before.length;) {
    if (now[i] === before[j]) ids.set(flat[i++], old[j++].step.id);
    else if (most[i + 1][j] >= most[i][j + 1]) i += 1;
    else j += 1;
  }

  const same = new Set(ids.values());
  // Between which unchanged steps of its list, and how far from the one above it.
  const placeIn = (list: ReadonlyArray<string | undefined>, at: number) => {
    let above = at - 1, below = at + 1;
    while (above >= 0 && !list[above]) above -= 1;
    while (below < list.length && !list[below]) below += 1;
    return `${list[above] ?? "start"} ${list[below] ?? "end"} ${at - above}`;
  };
  const open = new Map(old.filter(({ step }) => !same.has(step.id) && !MESSAGES.has(typeOf(step))).map(({ step, list, at }) => {
    const siblings = old.filter((entry) => entry.list === list).map((entry) => (same.has(entry.step.id) ? entry.step.id : undefined));
    return [`${list} | ${placeIn(siblings, at)} | ${typeOf(step)}`, step.id];
  }));
  const match = (list: readonly Planned[], name: string) => {
    const siblings = list.map((step) => ids.get(step));
    list.forEach((step, at) => {
      const id = ids.get(step) ?? open.get(`${name} | ${placeIn(siblings, at)} | ${String(step.data.type)}`);
      if (id) ids.set(step, id);
      // Under a new step every list is new too.
      if (id) for (const path of step.paths) match(path.steps, `${id} ${pathKey(path.label)}`);
    });
  };
  match(plan, "");
  return ids;
}

/**
 * The builder's workflow for these steps. `old`: the workflow it had. A step that stays keeps its id (keptIds),
 * and its paths and the start keep the names a person gave them.
 */
export function buildWorkflow(steps: readonly Step[], catalogue: Catalogue, trigger: string, old: Partial<Pick<Workflow, "nodes" | "edges">> = {}, config: Record<string, unknown> = NEW_CONFIG): Workflow {
  const problems: string[] = [];
  const planList = (list: readonly Step[], where: string): Planned[] => list.map((step, index) => {
    const place = `${where}step ${index + 1}`;
    const say = (problem: string) => problems.push(`${place} (${step.step}) ${problem}`);
    if (!catalogue.steps.has(step.step)) say("isn't available to this account for this trigger");
    const settings = settingsOf(step, catalogue, say);
    const planned: Planned = { data: { label: step.name ?? STEP_LABELS[String(settings.type)], ...settings }, paths: [] };
    planned.paths = pathsOf(step).map((entry) => ({ label: entry.label, steps: planList(entry.steps, `${place} › ${entry.label} › `) }));
    return planned;
  });
  const plan = planList(steps, "");
  refuse(problems);

  const [oldNodes, oldEdges] = [old.nodes ?? [], old.edges ?? []];
  const ids = keptIds(plan, placedNodes({ nodes: oldNodes, edges: oldEdges }), catalogue);
  const oldBranch = (parentId: string, label: string) => {
    const targets = oldEdges.filter((edge) => edge.source === parentId && pathKey(edge.label) === pathKey(label)).map((edge) => edge.target);
    return oldNodes.find((node) => targets.includes(node.id) && typeOf(node) === "branch");
  };

  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const levels = new Map<string, number>();
  const add = (nodeId: string, data: Data, from: string | null, label?: string) => {
    nodes.push({ id: nodeId, type: "expressive", position: { x: 0, y: 0 }, data: { ...data, nodeId } });
    levels.set(nodeId, from ? levels.get(from)! + 1 : 0);
    if (from) edges.push({ id: `${from}-${nodeId}`, source: from, target: nodeId, ...(label ? { label } : {}), type: "smoothstep", markerEnd: { type: "arrowclosed" } });
    return nodeId;
  };
  const draw = (list: readonly Planned[], from: string) => {
    let last = from;
    for (const step of list) {
      last = add(ids.get(step) ?? `${String(step.data.type)}-${randomUUID()}`, step.data, last);
      for (const { label, steps: inner } of step.paths) {
        const branch = oldBranch(last, label);
        draw(inner, add(branch?.id ?? branchId(last, label), branch?.data ?? { type: "branch", label }, last, label));
      }
    }
  };
  const start = oldNodes.find((node) => typeOf(node) === "trigger");
  const isSameStart = !!start && (isNothing(start.data.triggerType) || start.data.triggerType === trigger);
  draw(plan, add(start?.id ?? `trigger-${randomUUID()}`, { type: "trigger", label: STEP_LABELS.trigger, ...(isSameStart ? start.data : {}), triggerType: trigger }, null));

  // As the builder lays a workflow out (layoutWorkflow), so it opens the way it stays.
  for (const node of nodes) {
    const level = levels.get(node.id)!;
    const row = nodes.filter((other) => levels.get(other.id) === level);
    node.position = { x: 420 + (row.indexOf(node) - (row.length - 1) / 2) * 280, y: 70 + level * 170 };
  }
  return { config, nodes, edges };
}

/** The builder's settings for a new automation. `currentValues`: conditions and messages read the lead and the opportunity as they are now. */
export const NEW_CONFIG = { maxExecutionsPerRecord: 10, maxStepsPerRun: 100, exitConditionLogic: "OR", exitConditions: [], currentValues: true };

// --- Back into steps ---

export type ShownStep = Record<string, unknown> & { step: string };
export type ReadWorkflow = {
  steps: ShownStep[];
  /** The same steps as an AI app would send them, when it could have written every one of them. */
  writable: Step[] | null;
  /** Conditions that end a run before its first step, set in the builder. */
  stopsWhen: Array<Record<string, unknown>>;
};
const UNAVAILABLE = "a field that isn't available here";
const CLOSED = "What it does isn't shown to this account";
const NO_STAGE = "a stage that isn't available here";
const NO_TYPE = "an activity type that isn't available here";
/** Something of the step isn't shown, so its name isn't either: people name a step after what it does. */
const holdsBack = (settings: unknown) => { const text = JSON.stringify(settings); return [UNAVAILABLE, CLOSED, NO_STAGE, NO_TYPE].some((words) => text.includes(words)); };

const shownValue = (field: FieldOfRecord, value: unknown) => (field.kind === "yes_no" && YES_NO.includes(String(value)) ? String(value) === "true" : typeof value === "object" && value !== null ? String(value) : value);

function shownCondition(raw: unknown, catalogue: Catalogue): Record<string, unknown> {
  const { field: key, operator = "equals", value } = (raw ?? {}) as Data;
  const field = catalogue.fields.get(String(key ?? ""));
  // No value and no comparison either: both would tell something about a field that is hidden from this account.
  if (!field) return { field: UNAVAILABLE };
  if (operator === "contains_data" || operator === "not_contains_data" || isNothing(value)) return { field: field.field, operator };
  const names = [value].flat().map((one) => (field.kind === "person" ? catalogue.people.get(String(one)) ?? "somebody who isn't active here" : field.options?.find((option) => option.value === String(one))?.label ?? String(one)));
  const means = `${field.label}: ${names.join(", ")}`.slice(0, 500);
  return { field: field.field, operator, value: Array.isArray(value) ? value.map(String).slice(0, 50) : shownValue(field, value), means };
}

const words = (value: unknown, max: number) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);
const without = <T extends Record<string, unknown>>(record: T) => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)) as T;
const isWhole = (value: unknown) => Number.isInteger(Number(value)) && Number(value) > 0;

/** One saved step as an AI app may read it, without the steps on its paths. Null: not a step an AI app can write. */
function shownSettings(data: Data, catalogue: Catalogue): (Omit<ShownStep, "step"> & { step: StepName }) | null {
  const type = String(data.type ?? "");
  const nameOf = (userId: unknown) => catalogue.people.get(String(userId)) ?? "somebody who isn't active here";
  const owner = (record: "lead" | "opportunity") => ({ step: "auto_assign" as const, record });
  switch (type) {
    case "wait": return isWhole(data.duration) && !data.runAt ? { step: "wait", amount: Number(data.duration), unit: data.unit ?? "hours", ...(data.allowedFrom && data.allowedUntil ? { onlyBetween: { from: data.allowedFrom, until: data.allowedUntil } } : {}) } : null;
    case "condition": {
      const list = Array.isArray(data.conditions) && data.conditions.length ? data.conditions : data.field ? [data] : [];
      return { step: "if", match: data.conditionLogic === "OR" ? "any" : "all", conditions: list.map((entry) => shownCondition(entry, catalogue)) };
    }
    case "wait_for_engagement": {
      const events = Array.isArray(data.events) ? data.events.map(String) : [];
      return { step: "wait_for_email", until: events.includes("OPENED") ? (events.includes("CLICKED") ? "opened_or_clicked" : "opened") : "clicked", amount: isWhole(data.timeoutDuration) ? Number(data.timeoutDuration) : 3, unit: data.timeoutUnit ?? "days" };
    }
    case "update_lead": case "update_opportunity": case "update_activity": case "update_application": {
      const record = type.slice("update_".length);
      const updates = Array.isArray(data.updates) && data.updates.length ? data.updates as Data[] : data.field ? [data] : [];
      return { step: "set_fields", values: updates.map((entry) => {
        const key = String(entry.field ?? ""), field = catalogue.fields.get(key.startsWith(`${record}.`) ? key : `${record}.${key}`);
        return field ? without({ field: field.field, value: shownValue(field, entry.value), means: field.kind === "person" ? nameOf(entry.value) : field.options?.find((option) => option.value === String(entry.value))?.label }) : { field: UNAVAILABLE };
      }) };
    }
    case "tag_lead": case "remove_tag": {
      const step = type === "tag_lead" ? "add_tag" as const : "remove_tag" as const;
      return catalogue.shows.tags ? { step, tag: String(data.value ?? "") } : { step, means: CLOSED };
    }
    case "change_stage": { const stage = catalogue.stages.get(String(data.stageId)); return stage ? { step: "change_stage", stageId: data.stageId, means: stage } : { step: "change_stage", means: NO_STAGE }; }
    case "change_application_stage": { const stage = String(data.stageName ?? ""); return catalogue.applicationStages.has(stage) ? { step: "change_application_stage", stage } : { step: "change_application_stage", means: NO_STAGE }; }
    case "clear_field": {
      const key = String(data.field ?? ""), known = catalogue.fields.get(/^(application|opportunity|activity)\./.test(key) ? key : `lead.${key.replace(/^lead\./, "")}`);
      return known ? { step: "clear_field", field: known.field, means: known.label } : { step: "clear_field", field: UNAVAILABLE };
    }
    case "assign_owner": {
      const record = data.target === "opportunity" || data.target === "lead" ? data.target : catalogue.currentRecord;
      if (!(record ? [record] : ["lead", "opportunity"] as const).every((one) => catalogue.shows.ownerOf.has(one))) return { step: "assign_owner", means: CLOSED };
      return without({ step: "assign_owner" as const, userId: data.ownerId, record: record ?? undefined, means: record ? nameOf(data.ownerId) : `${nameOf(data.ownerId)}, for the lead or the opportunity, whichever the event is about` });
    }
    case "distribute_lead": return owner("lead");
    case "distribute_opportunity": return owner("opportunity");
    case "create_task": {
      if (!catalogue.shows.tasks) return { step: "create_task", means: CLOSED };
      const goesTo = data.ownerId ? nameOf(data.ownerId) : catalogue.taskGoesTo ? `for ${catalogue.taskGoesTo}` : "names nobody: it goes to the record's owner if there is one, otherwise to whoever caused the event";
      return without({ step: "create_task" as const, title: words(data.title, 200) ?? "", description: words(data.description, 2_000), userId: data.ownerId || undefined, priority: data.priority ?? "MEDIUM", means: goesTo });
    }
    case "add_activity": {
      const typeId = data.activityTypeId ?? data.typeId;
      if (!catalogue.shows.activity(String(typeId ?? ""))) return { step: "log_activity", means: CLOSED };
      return without({ step: "log_activity" as const, activityTypeId: typeId, notes: words(data.notes, 2_000), means: catalogue.activityTypes.get(String(typeId)) ?? NO_TYPE });
    }
    case "notify_user": return { step: "notify_person", userId: data.userId, title: words(data.title, 120) ?? "", message: words(data.message, 500) ?? "", means: nameOf(data.userId) };
    case "send_email": {
      // An address or a text written into the step isn't given: only that there is such a step.
      if (String(data.channel ?? "EMAIL").toUpperCase() !== "EMAIL" || !data.templateId) return null;
      const template = catalogue.emailTemplates.get(String(data.templateId));
      return { step: "send_email", templateId: data.templateId, means: template ? `${template.name} (version ${template.version}): ${template.subject ?? ""}` : "a template that isn't approved any more" };
    }
    case WHATSAPP_STEP: {
      const template = catalogue.whatsAppTemplates.get(String(data.templateId));
      if (!template) return { step: "send_whatsapp", templateId: data.templateId, means: "a template that isn't available here" };
      const blanks = Object.entries(stepVariables(data)).filter(([key, value]) => sameText(value) !== sameText(template.defaults[key] ?? null)).map(([blank, value]) => {
        if (value.source === "text") return { blank, text: value.value ?? "" };
        const isOpen = SHAPES.send_whatsapp.shape.blanks.unwrap().element.shape.from.safeParse(value.source).success;
        return isOpen ? without({ blank, from: value.source, ifEmpty: value.fallback }) : { blank, from: UNAVAILABLE };
      });
      return { step: "send_whatsapp", templateId: template.id, blanks, means: `${template.name} (${template.language})` };
    }
    case "stop": return without({ step: "stop" as const, reason: words(data.reason, 200) });
    default: return null;
  }
}

/** A saved workflow as steps. It never fails: what can't be shown is named by its kind only. */
export function readWorkflow(workflow: unknown, catalogue: Catalogue): ReadWorkflow {
  const saved = (workflow && typeof workflow === "object" ? workflow : {}) as { nodes?: unknown; edges?: unknown; config?: Data };
  const nodes = (Array.isArray(saved.nodes) ? saved.nodes : []).filter((node): node is Node => !!node?.id && typeof node === "object");
  const edges = (Array.isArray(saved.edges) ? saved.edges : []).filter((edge): edge is Edge => !!edge?.source && !!edge?.target);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const visited = new Set<string>();
  let isWritable = true;

  const follow = (from: string): ShownStep[] => {
    const steps: ShownStep[] = [];
    let current = from;
    for (;;) {
      const out = edges.filter((edge) => edge.source === current);
      // A list has one line out; more of them without a branch is something only the builder can show well.
      if (out.length > 1) { isWritable = false; steps.push({ step: "not_available", means: "Several steps start from here", paths: out.map((edge) => ({ steps: stepsAt(edge.target) })) }); return steps; }
      const node = out[0] && byId.get(out[0].target);
      if (!node) return steps;
      if (visited.has(node.id)) { isWritable = false; steps.push({ step: "not_available", means: "Continues at a step of another path" }); return steps; }
      const { step, ends } = show(node);
      steps.push(step);
      if (ends) return steps;
      current = node.id;
    }
  };
  const stepsAt = (nodeId: string): ShownStep[] => {
    const node = byId.get(nodeId);
    if (!node) return [];
    if (visited.has(nodeId)) { isWritable = false; return [{ step: "not_available", means: "Continues at a step of another path" }]; }
    if (typeOf(node) === "branch") { visited.add(nodeId); return follow(nodeId); }
    const { step, ends } = show(node);
    return ends ? [step] : [step, ...follow(nodeId)];
  };
  const show = (node: Node): { step: ShownStep; ends: boolean } => {
    visited.add(node.id);
    const data = node.data ?? {};
    const settings = shownSettings(data, catalogue);
    const out = edges.filter((edge) => edge.source === node.id);
    const labelled = (label: string) => out.filter((edge) => String(edge.label ?? "").trim().toLowerCase() === label.toLowerCase());
    if (settings?.step === "if" || settings?.step === "wait_for_email") {
      const [first, second] = settings.step === "if" ? ["Yes", "No"] : ["Engaged", "No engagement"];
      const [yes, no] = [labelled(first), labelled(second)];
      if (yes.length > 1 || no.length > 1 || out.length !== yes.length + no.length) isWritable = false;
      const [a, b] = [yes, no].map((list) => list.flatMap((edge) => stepsAt(edge.target)));
      // The names a person gave the paths in the builder.
      const names = [yes, no].map((list, index) => ({ usual: [first, second][index], own: words(byId.get(list[0]?.target ?? "")?.data?.label, 80), isBranch: typeOf(byId.get(list[0]?.target ?? "")) === "branch" }))
        .filter(({ usual, own, isBranch }) => isBranch && own && pathKey(own) !== pathKey(usual)).map(({ usual, own }) => `the path ${usual} is called "${own}"`);
      const means = names.length && !holdsBack(settings) ? { means: names.join(", ") } : {};
      return { step: { ...named(settings, data), ...means, ...(settings.step === "if" ? { yes: a, no: b } : { engaged: a, notEngaged: b }) }, ends: true };
    }
    if (settings) return { step: named(settings, data), ends: settings.step === "stop" };
    isWritable = false;
    const step: ShownStep = { step: "not_available", means: labelOfType(data.type) };
    return out.length > 1 ? { step: { ...step, paths: out.map((edge, index) => ({ path: index + 1, steps: stepsAt(edge.target) })) }, ends: true } : { step, ends: false };
  };
  const named = (settings: Omit<ShownStep, "step"> & { step: StepName }, data: Data): ShownStep => {
    const label = holdsBack(settings) ? undefined : words(data.label, 80);
    return { ...settings, step: settings.step, ...(label && label !== STEP_LABELS[String(data.type)] ? { name: label } : {}) };
  };

  const start = nodes.find((node) => typeOf(node) === "trigger");
  if (start) visited.add(start.id);
  const steps = start ? follow(start.id) : [];
  const loose = nodes.length - visited.size;
  if (loose > 0) { isWritable = false; steps.push({ step: "not_available", means: `${loose} more ${loose === 1 ? "step isn't" : "steps aren't"} connected to the start` }); }

  const config = (saved.config ?? {}) as Data;
  const stopsWhen = (Array.isArray(config.exitConditions) ? config.exitConditions : []).map((entry) => shownCondition(entry, catalogue));
  return { steps, stopsWhen, writable: isWritable ? sameSteps({ nodes, edges }, steps, catalogue) : null };
}

/** The steps read back, when writing them again gives exactly what is saved: then a change loses nothing. */
function sameSteps(saved: Pick<Workflow, "nodes" | "edges">, shownSteps: readonly ShownStep[], catalogue: Catalogue): Step[] | null {
  try {
    const steps = readSteps(shownSteps);
    const start = saved.nodes.find((node) => typeOf(node) === "trigger");
    const again = new Map(buildWorkflow(steps, catalogue, String(start?.data?.triggerType ?? ""), saved).nodes.map((node) => [node.id, node]));
    const text = (node: Node) => sameText(settled(node.data, catalogue));
    const kept = saved.nodes.every((node) => again.has(node.id) && text(again.get(node.id)!) === text(node));
    return kept ? steps : null;
  } catch (error) {
    if (error instanceof ToolError) return null;
    throw error;
  }
}

/** A short word for exactly this content; letters only, so that nothing takes it for a phone number. */
export function versionOf(content: unknown): string {
  const digest = createHash("sha256").update(sameText(content)).digest();
  return [...digest.subarray(0, 16)].map((byte) => String.fromCharCode(97 + (byte % 26))).join("");
}

export const scopeOf = (trigger: unknown) => TRIGGER_TYPES.find((entry) => entry.value === trigger)?.scope ?? "lead";
