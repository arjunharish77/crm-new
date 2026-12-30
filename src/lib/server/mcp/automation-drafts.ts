import { needsPublishingAgain, PUBLISHED_FOR_OPPORTUNITY, TRIGGER_TYPES, triggerLabel } from "@/components/automations/trigger-types";
import { ABANDONED_DEFAULT, ABANDONED_MOST, changedFieldsOf, isPortalTrigger, portalSettingKeys, portalSettingsOf } from "@/lib/automation-portal-triggers";
import { aiMarkOf } from "@/lib/automation-ai-mark";
import { appBaseUrlString } from "@/lib/app-url";
import { query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { canUseModule } from "@/lib/module-access";
import { assertTemplateStepsValid, assertWorkflowFieldsWritable, assertWorkflowStepsSupported, automationDraftVersion, createAutomationForTenant, saveAutomationDraftForTenant } from "@/lib/repositories/automations-postgres";
import { assertWorkflowLeadStatusesKnown } from "@/lib/server/automation-status-check";
import { getAutomationForTenant, listAutomationsForTenant } from "@/lib/server/crm";
import { assertJourneyPermission, createJourneyForTenant, getJourneyForTenant, listJourneysForTenant, updateJourneyForTenant } from "@/lib/server/marketing-journeys";
import type { McpCaller } from "@/lib/server/mcp/access";
import { describeCatalogue, loadCatalogue, readReach, readSettingChoices, type Reach, type SettingChoices, type TriggerChoice } from "@/lib/server/mcp/automation-catalogue";
import { buildWorkflow, LIMITS, NEW_CONFIG, nothingSaved, readSteps, readWorkflow, stepHelp, versionOf, type Catalogue, type ReadWorkflow, type Workflow } from "@/lib/server/mcp/automation-steps";
import { openViews, viewUrl } from "@/lib/server/mcp/views";
import { assertWhatsAppStepsValid } from "@/lib/server/whatsapp/automation";
import { ToolError } from "@/mcp/types";

// Automations and journeys for AI apps: reading them, and writing DRAFTS ("the AI writes drafts; a person
// switches them on", owner, 28 Dec 2026). Nothing in this file publishes, switches on, launches, enrols or
// tests, and the functions that do are not imported. An automation runs from its live definition, only while it
// is on; this file writes the `draft` column beside it, which nothing runs from. The repository marks such a
// draft as written with an AI app (automation-ai-mark.ts), and the CRM shows that until it is published.

type User = McpCaller["user"];
type People = { caller: McpCaller; reader: User; writer: User };
type Reading = Omit<People, "writer">;
type Row = Record<string, any>;
type Definition = { name: string; description: string | null; trigger: Row; workflow: Row };

const isAdmin = (user: User) => user.isTenantAdmin === true || user.isPlatformAdmin === true;
// A role that doesn't name this part allows it, also a partner's; the CRM's own screens are closed to partners.
export const mayReadAutomations = (user: User) => !user.isPartner && canUseModule(user as never, "automations", "read");
export const mayWriteAutomations = (user: User) => !user.isPartner && canUseModule(user as never, "automations", "write");
function mayUseJourneys(user: User, action: "view" | "create" | "edit") {
  try {
    assertJourneyPermission(user as never, action);
    return !user.isPartner;
  } catch {
    return false;
  }
}
export const mayWriteJourneys = (user: User) => mayWriteAutomations(user) && mayUseJourneys(user, "view") && (mayUseJourneys(user, "create") || mayUseJourneys(user, "edit"));

const JOURNEY_MODULES = ["JOURNEY_ORCHESTRATION", "MARKETING"];
const JOURNEY_NAME = "[Journey] ";
/** Drafts one person may have waiting for a check: more of them than this, and nobody reads them any more. */
export const MOST_DRAFTS = 20;

const automationUrl = (id: string) => `${appBaseUrlString()}/dashboard/automations-v2/${encodeURIComponent(id)}`;
const journeysUrl = () => `${appBaseUrlString()}/dashboard/marketing?tab=journeys`;

/** The automations that belong to a journey, by the automation's id. */
async function journeysByAutomation(user: User): Promise<Map<string, string>> {
  const rows = await query<{ id: string; automationId: string }>(`select id, "automationId" from "MarketingJourney" where "tenantId" = $1`, [user.tenantId]);
  return new Map(rows.map((row) => [row.automationId, row.id]));
}

const journeysOpen = (reader: User, reach: Reach) => mayUseJourneys(reader, "view") && JOURNEY_MODULES.every(reach.isOn);

// --- Reading ---

const automationStatus = (row: Row) => (Number(row.publishedVersion ?? 0) === 0 ? "Draft, never switched on" : row.isActive ? "On" : "Off");
const JOURNEY_STATUS: Record<string, string> = { DRAFT: "Draft", APPROVED: "Approved, not started", SCHEDULED: "Scheduled", ACTIVE: "Running", PAUSED: "Paused", ARCHIVED: "Archived" };

export async function listWorkflows(reader: User, kind: "AUTOMATIONS" | "JOURNEYS", search: string | undefined) {
  const word = search?.toLowerCase();
  if (kind === "JOURNEYS") {
    if (!journeysOpen(reader, await readReach(reader))) throw new ToolError("Journeys aren't open to this account in this workspace.");
    return (await listJourneysForTenant(reader as never)).filter((row) => !word || String(row.name).toLowerCase().includes(word))
      .map((row) => ({ id: row.id, name: row.name, status: JOURNEY_STATUS[row.status] ?? "Unknown", records: row.targetModule === "OPPORTUNITY" ? "Opportunities" : "Leads", updatedAt: row.updatedAt }));
  }
  const [rows, journeys] = await Promise.all([listAutomationsForTenant(reader as never), journeysByAutomation(reader)]);
  return rows.filter((row) => !journeys.has(row.id)).map((row) => {
    const isNew = Number(row.publishedVersion ?? 0) === 0;
    return { id: row.id, name: (isNew && row.draftName) || row.name, startsWith: triggerLabel(row.trigger?.type), status: automationStatus(row), unpublishedChanges: (row.hasDraft && !isNew) || null, runs: row._count.executions || null, updatedAt: row.updatedAt, url: automationUrl(row.id) };
  }).filter((row) => !word || String(row.name).toLowerCase().includes(word));
}

const definitionOf = (row: Row, live = false): Definition => {
  const source = (!live && row.draft) || row;
  return { name: String(source.name ?? ""), description: source.description ?? null, trigger: source.trigger ?? { type: "MANUAL" }, workflow: source.workflow ?? {} };
};
const triggerOf = (trigger: Row): TriggerChoice => ({ type: String(trigger.type ?? "MANUAL"), ...(trigger.opportunityTypeId ? { opportunityTypeId: String(trigger.opportunityTypeId) } : {}), ...(trigger.activityTypeId ? { activityTypeId: String(trigger.activityTypeId) } : {}), ...settingsOf(String(trigger.type), trigger) });
/** The trigger's own settings, and only those that belong to it. */
function settingsOf(type: string, source: Record<string, unknown>): Partial<TriggerChoice> {
  if (type !== "APPLICATION_UPDATED") return portalSettingsOf(type, source);
  const changedFields = changedFieldsOf(source);
  return changedFields.length ? { changedFields } : {};
}
const settingKeys = (type: string): string[] => (type === "APPLICATION_UPDATED" ? ["changedFields"] : portalSettingKeys(type));
const isGiven = (value: unknown) => value !== undefined && value !== null && value !== "" && value !== false && !(Array.isArray(value) && !value.length);

type Opened = { row: Row; journey: Row | null; definition: Definition; reach: Reach; catalogue: Catalogue; choices: SettingChoices; read: ReadWorkflow; version: string; fixed: string | null };

/** An automation with everything a change needs to know. `fixed`: why an AI app can't change it here, or null. */
async function open({ caller, reader }: Reading, at: { automationId: string } | { journeyId: string }, live = false): Promise<Opened> {
  const reach = await readReach(reader);
  let journey: Row | null = null;
  if ("journeyId" in at) {
    journey = journeysOpen(reader, reach) ? await getJourneyForTenant(reader as never, at.journeyId) : null;
    if (!journey) throw new Error("JOURNEY_NOT_FOUND");
  }
  const row = await getAutomationForTenant(reader as never, "journeyId" in at ? journey!.automationId : at.automationId);
  if (!row || row.deletedAt) throw new Error("AUTOMATION_NOT_FOUND");
  const journeyId = journey ? null : (await journeysByAutomation(reader)).get(row.id);
  // Reached by its automation's id, a journey keeps the rules of a journey.
  if (journeyId && !journeysOpen(reader, reach)) throw new Error("AUTOMATION_NOT_FOUND");

  const definition = definitionOf(row, live);
  const trigger = triggerOf(definition.trigger);
  const catalogue = await loadCatalogue({ caller, reader }, reach, trigger, journey ? journey.targetModule : null);
  const choices = await readSettingChoices(reader, reach, trigger.type, catalogue);
  const read = readWorkflow(definition.workflow, catalogue);
  const version = versionOf([row.draft ?? definitionOf(row, true), journey ? [journey.name, journey.description, journey.status, journey.audienceType, journey.audienceConfig] : null]);
  return { row, journey, definition, reach, catalogue, choices, read, version, fixed: journeyId ? "it holds the steps of a journey. Open the journey with its journeyId." : await whyFixed(reader, { row, journey, definition, reach, choices, read, trigger }) };
}

async function whyFixed(user: User, { row, journey, definition, reach, choices, read, trigger }: Pick<Opened, "row" | "journey" | "definition" | "reach" | "choices" | "read"> & { trigger: TriggerChoice }): Promise<string | null> {
  if (!mayWriteAutomations(user) || (journey && !mayUseJourneys(user, "edit"))) return "this account may read it, not change it.";
  if (journey && journey.status !== "DRAFT") return "the journey isn't a draft any more. A person changes it in the CRM.";
  if (row.draft) {
    const by = await queryOne<{ by: string | null }>(`select "draftUpdatedBy" as by from "AutomationV2" where "tenantId" = $1 and id = $2`, [user.tenantId, row.id]);
    if (by?.by !== user.id) return "it has changes by somebody else that aren't published yet. They finish them in the CRM first.";
  }
  const choice = reach.triggers.find((entry) => entry.type === trigger.type);
  const more = Object.entries(definition.trigger).some(([key, value]) => !["type", "opportunityTypeId", "activityTypeId", PUBLISHED_FOR_OPPORTUNITY, ...settingKeys(trigger.type)].includes(key) && isGiven(value));
  if (!journey && (!choice || more || (choice.needs && !isKnownType(reach, choice.needs, trigger)) || !!wrongSetting(trigger, choices))) return "it starts in a way that only a person can set in the CRM.";
  if ((definition.workflow.nodes ?? []).length && definition.workflow.config?.currentValues !== true) return "it was made with an older setting (\"Use up-to-date details\" is off). A person changes it in the CRM.";
  // One reason for all of them: it must not say which step holds something hidden.
  if (!read.writable) return "it has a step or a setting that only a person can change in the CRM.";
  return null;
}

const isKnownType = (reach: Reach, needs: "opportunityTypeId" | "activityTypeId", trigger: TriggerChoice) =>
  (needs === "opportunityTypeId" ? reach.opportunityTypes : reach.activityTypes).some((type) => type.id === trigger[needs]);

/** A setting that names something this account can't choose, in words; null when all of them are fine. */
function wrongSetting(trigger: TriggerChoice, { changedFields, portals, fees, programs }: SettingChoices): string | null {
  const isIn = (list: ReadonlyArray<{ id: string }>, id: string | undefined) => !id || list.some((entry) => entry.id === id);
  if (!(trigger.changedFields ?? []).every((key) => isIn(changedFields, key))) return "changedFields has a field that isn't among the trigger's settings";
  if (!isIn(portals, trigger.portalId)) return "portalId isn't one of the portals listed for this trigger";
  if (!isIn(portals.filter((portal) => !trigger.portalId || portal.id === trigger.portalId).flatMap((portal) => portal.forms), trigger.formId)) return "formId isn't a form of that portal";
  if (!isIn(fees.filter((fee) => !trigger.portalId || !fee.portalId || fee.portalId === trigger.portalId), trigger.feeId)) return "feeId isn't a fee of that portal";
  return isIn(programs, trigger.programId) ? null : "programId isn't one of the programs listed for this trigger";
}

/** The settings of a saved trigger, with their names. What this account can't open is only said to be there. */
function shownSettings(trigger: TriggerChoice, { changedFields, portals, fees, programs }: SettingChoices): { shown: Partial<TriggerChoice>; means: string[] } {
  const { type, opportunityTypeId: _opportunity, activityTypeId: _activity, ...settings } = trigger;
  const shown: Record<string, unknown> = {}, means: string[] = [];
  const show = (key: string, list: ReadonlyArray<{ id: string; name: string }>, words: string) => {
    const id = (settings as Record<string, unknown>)[key], found = list.find((entry) => entry.id === id);
    if (!id) return;
    if (found) shown[key] = id;
    means.push(found ? `${words} ${found.name}` : `${words} one that isn't available here`);
  };
  if (settings.changedFields) {
    const known = settings.changedFields.flatMap((key) => changedFields.find((field) => field.id === key) ?? []);
    if (known.length) shown.changedFields = known.map((field) => field.id);
    means.push(`only when one of these changes: ${[...known.map((field) => field.name), ...(known.length < settings.changedFields.length ? ["a field that isn't available here"] : [])].join(", ")}`);
  }
  show("portalId", portals, "portal");
  show("formId", portals.flatMap((portal) => portal.forms), "form");
  show("feeId", fees, "fee");
  show("programId", programs, "program");
  if (settings.sentIn) { shown.sentIn = settings.sentIn; means.push(settings.sentIn === "FIRST" ? "only the first time" : "only when it is sent in again"); }
  if (settings.includePart) { shown.includePart = true; means.push("also when a part is paid"); }
  if (type === "PORTAL_FORM_ABANDONED") { Object.assign(shown, { after: settings.after, afterUnit: settings.afterUnit }); means.push(`not touched for ${settings.after} ${settings.afterUnit}`); }
  return { shown, means };
}

function shownTrigger({ definition, reach, choices }: Pick<Opened, "definition" | "reach" | "choices">) {
  const trigger = triggerOf(definition.trigger), { type, opportunityTypeId, activityTypeId } = trigger, settings = shownSettings(trigger, choices);
  const of = (list: ReadonlyArray<{ id: string; name: string }>, id: string | undefined) => (id ? list.find((entry) => entry.id === id)?.name ?? "a type that isn't available here" : null);
  const isKnown = TRIGGER_TYPES.some((entry) => entry.value === type);
  const names = [of(reach.opportunityTypes, opportunityTypeId), of(reach.activityTypes, activityTypeId), settings.means.join(", ")].filter(Boolean);
  return {
    ...(isKnown ? { type } : {}), means: [isKnown ? triggerLabel(type) : "Another trigger", ...names].join(": "),
    ...(opportunityTypeId && reach.opportunityTypes.some((entry) => entry.id === opportunityTypeId) ? { opportunityTypeId } : {}), ...(activityTypeId && reach.activityTypes.some((entry) => entry.id === activityTypeId) ? { activityTypeId } : {}),
    ...settings.shown,
  };
}

const audienceTab = (view: Row, records: string) => (view.tabs as Row[]).find((tab) => tab.module === (records === "OPPORTUNITY" ? "OPPORTUNITIES" : "LEADS")) ?? null;

/** Who a journey goes to. A view this account can't open is not named. */
async function shownAudience(reader: User, journey: Row) {
  if (journey.audienceType !== "SAVED_VIEW") return { from: journey.audienceType === "LEAD_LIST" ? "A lead list" : "Records chosen in the CRM" };
  const view = (await openViews(reader)).find((entry) => entry.id === journey.audienceConfig?.savedViewId);
  if (!view) return { from: "A view this account can't open" };
  const tab = audienceTab(view, journey.targetModule);
  return { from: "A view", view: { id: view.id, name: view.name, tab: tab?.name ?? null, url: viewUrl(view.id, tab?.id) } };
}

const CHECK_IT = "It does nothing until a person checks it, publishes it and switches it on in the CRM. An AI app can't do that.";
const CHECK_JOURNEY = "It does nothing until a person checks it, publishes its steps, approves the journey and starts it in the CRM. An AI app can't do that.";

export async function openWorkflow(people: Reading, at: { automationId: string } | { journeyId: string }, live = false) {
  const opened = await open(people, at, live);
  const { row, journey, definition, read, fixed } = opened;
  const [isLive, hasDraft] = [Number(row.publishedVersion ?? 0) > 0, !!row.draft];
  if (live && !isLive) throw new ToolError("This automation has never been published, so nothing of it is live. Open it without show LIVE.");
  const mark = live ? null : aiMarkOf(row.draft);
  const common = {
    startsWith: journey ? null : shownTrigger(opened), steps: read.steps, stopsWhen: read.stopsWhen, writtenWithAi: mark && { app: mark.app, for: mark.forName, at: mark.at },
    canChange: !fixed, whyNot: fixed, version: opened.version,
  };
  if (journey) {
    return {
      id: journey.id, kind: "Journey", name: journey.name, description: journey.description, status: JOURNEY_STATUS[journey.status] ?? "Unknown", records: journey.targetModule === "OPPORTUNITY" ? "OPPORTUNITIES" : "LEADS",
      audience: await shownAudience(people.reader, journey), stepsPublished: !hasDraft, ...common, url: automationUrl(row.id), journeysPage: journeysUrl(), note: journey.status === "DRAFT" ? CHECK_JOURNEY : null,
    };
  }
  return {
    id: row.id, kind: "Automation", name: definition.name, description: definition.description, status: automationStatus(row),
    shows: isLive && hasDraft ? (live ? "What is live now. There are unpublished changes too." : "The unpublished changes. Open it with show LIVE for what is live now.") : null,
    ...common, url: automationUrl(row.id), note: !isLive ? CHECK_IT : needsPublishingAgain(row.trigger) ? "It doesn't start, also when it is on, until an admin publishes it again in the CRM." : null,
  };
}

// --- What may be used ---

export async function describeOptions({ caller, reader }: Reading, input: { trigger?: string; opportunityTypeId?: string; activityTypeId?: string; journeyOf?: "LEADS" | "OPPORTUNITIES" }) {
  const reach = await readReach(reader);
  const rules = {
    steps: `At most ${LIMITS.steps} steps in all, and paths at most ${LIMITS.depth - 1} inside each other. Steps run from top to bottom.`,
    text: "Texts are taken as they are: merge fields such as {{lead_name}} work only inside a template.",
    messages: "A message to a customer always uses an approved template. If none fits, save the text with save_email_template_draft and tell the person it has to be approved first. Email steps are sent only in a workspace that sends its email through the CRM's own email service.",
  };
  if (!input.trigger && !input.journeyOf) {
    return {
      triggers: reach.triggers, opportunityTypes: reach.opportunityTypes.map(({ id, name }) => ({ id, name })), activityTypes: reach.activityTypes.map(({ id, name }) => ({ id, name })), rules,
      next: "Call this again with the trigger (and its opportunityTypeId or activityTypeId), or with journeyOf for a journey: then it gives the steps, fields and templates to use, and the trigger's own settings.",
    };
  }
  if (input.journeyOf && !journeysOpen(reader, reach)) throw new ToolError("Journeys aren't open to this account in this workspace.");
  if (input.journeyOf === "OPPORTUNITIES" && !reach.opportunityTypes.length) throw new ToolError("Opportunities aren't open to this account.");
  const trigger = input.journeyOf ? { type: "MANUAL" } : chosenTrigger(reach, { type: input.trigger!, opportunityTypeId: input.opportunityTypeId, activityTypeId: input.activityTypeId });
  const catalogue = await loadCatalogue({ caller, reader }, reach, trigger, input.journeyOf ? (input.journeyOf === "OPPORTUNITIES" ? "OPPORTUNITY" : "LEAD") : null);
  const triggerSettings = input.journeyOf ? null : describeSettings(trigger.type, await readSettingChoices(reader, reach, trigger.type, catalogue));
  const views = input.journeyOf ? (await openViews(reader)).filter((view) => audienceTab(view, input.journeyOf === "OPPORTUNITIES" ? "OPPORTUNITY" : "LEAD")) : [];
  return {
    // A list, not an object by name: the last step of every answer empties a text under a name such as "send_email".
    steps: [...catalogue.steps].map((step) => ({ step, write: stepHelp(step, catalogue) })), ...describeCatalogue(catalogue), triggerSettings, people: "userId: from list_users",
    audienceViews: views.slice(0, 100).map((view) => ({ id: view.id, name: view.name })), moreViews: views.length > 100 ? views.length - 100 : null, rules,
  };
}

/** How to write a trigger's own settings, with what they can be set to. Null for a trigger that has none. */
function describeSettings(type: string, { changedFields, portals, fees, programs }: SettingChoices) {
  if (type === "APPLICATION_UPDATED") return { write: '"changedFields":["stageId"]: starts only when one of these changes. Left out: at any change', changedFields };
  if (!isPortalTrigger(type)) return null;
  const has = new Set<string>(portalSettingKeys(type));
  return {
    write: [`All are optional, and left out they mean any: "portalId", "formId", "programId"${has.has("feeId") ? ', "feeId"' : ""}`,
      ...(has.has("sentIn") ? ['"sentIn":"FIRST" is only the first time a form is sent in, "AGAIN" only after it was opened again'] : []), ...(has.has("includePart") ? ['"includePart":true starts it also when only a part of the fee is paid'] : []),
      ...(has.has("after") ? [`"after":${ABANDONED_DEFAULT.after},"afterUnit":"${ABANDONED_DEFAULT.afterUnit}" is how long nobody touched the form (at most ${ABANDONED_MOST.days} days); it starts once for a form`] : [])].join(". "),
    portals, ...(has.has("feeId") ? { fees } : {}), programs,
    about: "It runs for the lead. Conditions and steps about an application or an opportunity work when the form made one; otherwise the step is skipped.",
  };
}

/** The trigger as the builder saves it, or in words why not. */
function chosenTrigger(reach: Reach, wanted: TriggerChoice): TriggerChoice {
  const choice = reach.triggers.find((entry) => entry.type === wanted.type);
  if (!choice) throw nothingSaved("an AI app can't choose that trigger here. describe_automation_options lists the ones it can.");
  // The builder fills in the first type when none is saved, so without one a person would see something else than was asked for.
  if (choice.needs && !isKnownType(reach, choice.needs, wanted)) throw nothingSaved(`that trigger needs ${choice.needs}. describe_automation_options lists them.`);
  const { type, opportunityTypeId: _opportunity, activityTypeId: _activity, ...settings } = wanted;
  const extra = Object.entries(settings).filter(([key, value]) => isGiven(value) && !settingKeys(type).includes(key)).map(([key]) => key);
  if (extra.length) throw nothingSaved(`that trigger has no setting ${extra.join(", ")}.`);
  return { type: choice.type, ...(choice.needs ? { [choice.needs]: wanted[choice.needs] } : {}), ...settingsOf(type, settings) };
}

/** The catalogue of a trigger somebody chose, once its settings are ones this account can choose. */
async function catalogueFor(reading: Reading, reach: Reach, trigger: TriggerChoice): Promise<Catalogue> {
  const catalogue = await loadCatalogue(reading, reach, trigger), wrong = wrongSetting(trigger, await readSettingChoices(reading.reader, reach, trigger.type, catalogue));
  if (wrong) throw nothingSaved(`${wrong}. describe_automation_options lists what can be chosen.`);
  return catalogue;
}

// --- Writing drafts ---

/** The CRM's own checks, the ones it makes when a person publishes. Its codes come back in words. */
async function assertRunnable(user: User, trigger: TriggerChoice, workflow: Workflow) {
  try {
    assertWorkflowStepsSupported(workflow);
    await assertWorkflowFieldsWritable(user.tenantId, workflow);
    await assertWorkflowLeadStatusesKnown(user.tenantId, trigger, workflow);
    // Without a client it only checks: with one it would mark the template as used.
    await assertTemplateStepsValid(user.tenantId, workflow, undefined);
    await withTransaction(user as never, (client) => assertWhatsAppStepsValid(user.tenantId, workflow, client, trigger.type));
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code.startsWith("AUTOMATION_FIELD_NOT_WRITABLE")) throw nothingSaved("a step sets a field or an owner that automations can't set.");
    if (code.startsWith("AUTOMATION_LEAD_STATUS_UNKNOWN")) throw nothingSaved("a step sets a lead status this workspace doesn't use. list_lead_statuses has them.");
    if (code.startsWith("AUTOMATION_TEMPLATE_STEP_INVALID")) throw nothingSaved("the template of an email step can't be sent by an automation: it has to be an approved, active email template.");
    if (code.startsWith("AUTOMATION_WHATSAPP_STEP_INVALID")) throw nothingSaved("the template of a WhatsApp step can't be sent by an automation now. Choose another one, or ask an admin to check the WhatsApp settings.");
    if (code === "AUTOMATION_STEP_UNSUPPORTED") throw nothingSaved("a step isn't one the CRM knows.");
    throw error;
  }
}

/** The journey's audience: only a view this person can open that has a tab of these records. */
async function audienceFrom(reader: User, viewId: string, records: "LEAD" | "OPPORTUNITY") {
  const view = (await openViews(reader)).find((entry) => entry.id === viewId);
  if (!view) throw new Error("VIEW_NOT_FOUND");
  if (!audienceTab(view, records)) throw nothingSaved(`that view has no tab of ${records === "OPPORTUNITY" ? "opportunities" : "leads"}.`);
  return { audienceType: "SAVED_VIEW" as const, audienceConfig: { savedViewId: view.id } };
}

const CHANGED_MEANWHILE = "it was changed after you read it. Open it again with get_automation.";

async function inWords<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "AUDIENCE_VIEW_NOT_OPEN") throw new Error("VIEW_NOT_FOUND");
    if (code === "AUDIENCE_OPPORTUNITIES_NOT_OPEN") throw nothingSaved("opportunities aren't open to this account.");
    if (code === "AUTOMATION_ARCHIVED") throw new Error("AUTOMATION_NOT_FOUND");
    if (code === "AUTOMATION_DRAFT_CHANGED") throw nothingSaved(CHANGED_MEANWHILE);
    throw error;
  }
}

async function assertRoomForDraft(user: User) {
  const row = await queryOne<{ waiting: number }>(
    `select ((select count(*) from "AutomationV2" where "tenantId" = $1 and "createdBy" = $2 and "deletedAt" is null and "publishedVersion" = 0)
           + (select count(*) from "MarketingJourney" where "tenantId" = $1 and "createdBy" = $2 and status = 'DRAFT'))::int as waiting`, [user.tenantId, user.id]);
  if ((row?.waiting ?? 0) >= MOST_DRAFTS) throw nothingSaved(`you have ${row!.waiting} drafts of automations and journeys that nobody has published or deleted yet. Check those in the CRM first.`);
}

function assertChangeable(opened: Opened, version: string | undefined) {
  if (opened.fixed) throw nothingSaved(opened.fixed);
  if (!version) throw nothingSaved("give the version that get_automation returned, so that nobody's change is overwritten.");
  if (version !== opened.version) throw nothingSaved(CHANGED_MEANWHILE);
}

type Common = { version?: string; name?: string; description?: string; steps?: readonly unknown[] };
export type AutomationInput = Common & { automationId?: string; trigger?: TriggerChoice };
export type JourneyInput = Common & { journeyId?: string; records?: "LEADS" | "OPPORTUNITIES"; audienceView?: string };

/** Saves a new automation as a draft, or new unpublished changes of one. What is live, and whether it is on, stays as it is. */
export async function saveAutomationDraft(people: People, input: AutomationInput): Promise<{ id: string; wasLive: boolean }> {
  const { caller, reader, writer } = people;
  const { automationId, version, ...change } = input;
  if (!automationId) {
    if (version) throw nothingSaved("a version goes with the automationId it belongs to.");
    if (!change.name || !change.trigger || !change.steps?.length) throw nothingSaved("a new automation needs a name, a trigger and at least one step.");
    const reach = await readReach(reader);
    const trigger = chosenTrigger(reach, change.trigger);
    const workflow = buildWorkflow(readSteps(change.steps), await catalogueFor({ caller, reader }, reach, trigger), trigger.type);
    await assertRunnable(writer, trigger, workflow);
    await assertRoomForDraft(writer);
    const row = await createAutomationForTenant(writer as never, { name: change.name, description: change.description ?? "", trigger, workflow, asDraft: true });
    return { id: row.id, wasLive: false };
  }

  const opened = await open({ caller, reader }, { automationId });
  assertChangeable(opened, version);
  if (!Object.values(change).some((value) => value !== undefined)) throw new ToolError("Say what to change.");
  if (change.steps && !change.steps.length) throw nothingSaved("an automation needs at least one step.");
  const { definition, reach } = opened;
  const trigger = chosenTrigger(reach, change.trigger ?? triggerOf(definition.trigger));
  // Also when only the trigger changes: another trigger allows other fields and steps.
  const steps = change.steps ? readSteps(change.steps) : opened.read.writable!;
  const catalogue = change.trigger ? await catalogueFor({ caller, reader }, reach, trigger) : opened.catalogue;
  const workflow = change.steps || change.trigger ? buildWorkflow(steps, catalogue, trigger.type, definition.workflow, definition.workflow.config ?? NEW_CONFIG) : definition.workflow as Workflow;
  await assertRunnable(writer, trigger, workflow);
  await inWords(() => saveAutomationDraftForTenant(writer as never, automationId, {
    name: change.name ?? definition.name, description: change.description ?? definition.description, trigger, workflow,
  }, { expected: automationDraftVersion(opened.row) }));
  return { id: automationId, wasLive: Number(opened.row.publishedVersion ?? 0) > 0 };
}

/** The same for a journey, only while it is a draft. Its steps are unpublished changes of its own automation. */
export async function saveJourneyDraft(people: People, input: JourneyInput): Promise<string> {
  const { caller, reader, writer } = people;
  const { journeyId, version, ...change } = input;
  const saveSteps = (automationId: string, name: string, description: string | null, workflow: unknown, expected?: string) =>
    inWords(() => saveAutomationDraftForTenant(writer as never, automationId, { name: `${JOURNEY_NAME}${name}`, description, trigger: { type: "MANUAL" }, workflow }, { expected }));

  if (!journeyId) {
    if (version) throw nothingSaved("a version goes with the journeyId it belongs to.");
    if (!mayUseJourneys(writer, "create")) throw new Error("FORBIDDEN");
    if (!change.name || !change.audienceView || !change.steps?.length) throw nothingSaved("a new journey needs a name, an audienceView and at least one step.");
    const records = change.records === "OPPORTUNITIES" ? "OPPORTUNITY" as const : "LEAD" as const;
    const reach = await readReach(reader);
    if (records === "OPPORTUNITY" && !reach.opportunityTypes.length) throw nothingSaved("opportunities aren't open to this account.");
    const audience = await audienceFrom(reader, change.audienceView, records);
    const workflow = buildWorkflow(readSteps(change.steps), await loadCatalogue({ caller, reader }, reach, { type: "MANUAL" }, records), "MANUAL");
    await assertRunnable(writer, { type: "MANUAL" }, workflow);
    await assertRoomForDraft(writer);
    const description = change.description ?? "";
    const journey = await inWords(() => createJourneyForTenant(writer as never, { name: change.name!, description, targetModule: records, ...audience }));
    try {
      await saveSteps(journey.automationId, change.name, description, workflow);
    } catch {
      throw new ToolError(`The journey "${change.name}" was made as a draft, but its steps couldn't be saved. Open it with get_automation (journeyId ${journey.id}) and save the steps again; don't make a second one.`);
    }
    return journey.id;
  }

  const opened = await open({ caller, reader }, { journeyId });
  assertChangeable(opened, version);
  if (!Object.values(change).some((value) => value !== undefined)) throw new ToolError("Say what to change.");
  if (change.steps && !change.steps.length) throw nothingSaved("a journey needs at least one step.");
  const { journey, row, definition, catalogue } = opened;
  if (change.records && change.records !== (journey!.targetModule === "OPPORTUNITY" ? "OPPORTUNITIES" : "LEADS")) throw nothingSaved("a journey keeps the kind of records it was made for. Make a new one for the other kind.");
  const audience = change.audienceView ? await audienceFrom(reader, change.audienceView, journey!.targetModule) : {};
  const workflow = change.steps ? buildWorkflow(readSteps(change.steps), catalogue, "MANUAL", definition.workflow, { ...NEW_CONFIG, ...definition.workflow.config }) : definition.workflow as Workflow;
  if (workflow.nodes?.length) await assertRunnable(writer, { type: "MANUAL" }, workflow);
  const [name, description] = [change.name ?? journey!.name, change.description ?? journey!.description ?? null];
  // The steps first: they are refused when somebody changed them meanwhile, and then nothing is saved.
  if (change.steps || change.name !== undefined || change.description !== undefined) await saveSteps(row.id, name, description, workflow, automationDraftVersion(row));
  const saved = await inWords(() => updateJourneyForTenant(writer as never, journeyId, { name, description, ...audience }));
  if (!saved) throw new Error("JOURNEY_NOT_FOUND");
  return journeyId;
}
