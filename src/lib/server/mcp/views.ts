import { randomUUID } from "crypto";
import { getSmartViewFields, isSmartViewModule, smartViewModuleLabel } from "@/components/views/smart-view-fields";
import { serverSortKey, toServerQuery } from "@/components/views/smart-view-server-query";
import { appBaseUrlString } from "@/lib/app-url";
import { formFieldType } from "@/lib/custom-field-types";
import { queryOne } from "@/lib/db/query";
import { UnsupportedFilterError } from "@/lib/query-filters";
import { datasetStatus } from "@/lib/report-datasets";
import {
  assertRecordVisibleForUser, createSavedViewForTenant, listActivitiesForTenant, listLeadsForTenant, listOpportunitiesForTenantByType, listSavedViewsForTenant, updateSavedViewForTenant,
} from "@/lib/server/crm";
import { getTenantTodayRange } from "@/lib/server/date-format";
import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import type { McpCaller } from "@/lib/server/mcp/access";
import { messageTextHeldBack } from "@/lib/server/mcp/messages";
import { closedCustomFields } from "@/lib/server/mcp/open-fields";
import { readColleagues, readCustomFields } from "@/lib/server/mcp/reference";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { listTasksPageForTenant } from "@/lib/server/tasks";
import { ToolError } from "@/mcp/types";
import { OPERATORS_BY_TYPE, type FilterField } from "@/types/filters";

// Smart Views for AI apps. The view only says which records it is about; which of them come back is
// decided by the record access of the person asking, and a filter that can't be applied exactly closes the
// tab here instead of being skipped (a skipped filter would show more records than the view does).

type User = any;
type Row = Record<string, any>;
type Group = { logic: "AND" | "OR"; conditions: Array<{ field: string; operator: string; value?: unknown }> };
export type ViewModule = "LEADS" | "OPPORTUNITIES" | "ACTIVITIES" | "TASKS";
export type ViewPage = { data: any[]; meta: { total: number; page: number; last_page: number } };

const DATASET: Record<ViewModule, "lead" | "opportunity" | "activity" | "task"> = { LEADS: "lead", OPPORTUNITIES: "opportunity", ACTIVITIES: "activity", TASKS: "task" };
const CRM_ONLY = "This tab opens only in the CRM.";
const isListed = (module: string): module is ViewModule => Object.hasOwn(DATASET, module);

export const viewUrl = (viewId: string, tabId?: string) => `${appBaseUrlString()}/dashboard/views?viewId=${encodeURIComponent(viewId)}${tabId ? `&tab=${encodeURIComponent(tabId)}` : ""}`;
export const tabModuleLabel = (tab: Row) => smartViewModuleLabel(tab.module);

/** The views this person can open that have tabs, in the CRM's own order. */
export async function openViews(reader: McpCaller["user"]): Promise<Row[]> {
  const views = await listSavedViewsForTenant(reader as User, "ALL");
  return views.filter((view: Row) => !view.isArchived)
    .map((view: Row) => ({ ...view, tabs: (Array.isArray(view.tabs) ? view.tabs : []).filter((tab: Row) => tab?.id && isSmartViewModule(tab.module)) }))
    .filter((view: Row) => view.tabs.length);
}

const custom = "customFields.";

/** The custom fields these tabs filter on whose value is never tested for an AI app: contact details while hidden, identity numbers. */
function closedFields(caller: McpCaller, tabs: readonly Row[]) {
  const fields = tabs.flatMap((tab) => (tab.filters?.conditions ?? []) as Row[]).map((condition) => String(condition?.field ?? ""));
  return closedCustomFields(caller, [...new Set(fields.filter((field) => field.startsWith(custom)).map((field) => field.slice(custom.length)))]);
}

const isHiddenIn = (user: User, module: ViewModule, field: string) =>
  (module === "LEADS" ? isFieldHidden(user, "leads", field) : module === "OPPORTUNITIES" ? isFieldHidden(user, "opportunities", field) : module === "ACTIVITIES" ? isFieldHidden(user, "activities", field) : false);

// "Due" of a task tab, as components/views reads it, in the conditions the list takes. The days are the
// workspace's.
async function withoutDueSegment(tenantId: string | null, filters: Row | null | undefined, now: Date) {
  const conditions: Row[] = (filters?.conditions ?? []).filter((condition: Row) => condition?.field);
  const segments = conditions.filter((condition) => condition.field === "due");
  if (!segments.length) return { filters, groups: [] as Group[] };
  if (filters?.logic === "OR" && conditions.length > 1) return null;
  const { end } = await getTenantTodayRange(tenantId, now);
  const open = ["COMPLETED", "CANCELLED"].map((value) => ({ field: "status", operator: "not_equals", value }));
  const due = (operator: string, value: string) => ({ field: "dueAt", operator, value });
  const meaning: Record<string, Group["conditions"]> = {
    overdue: [due("less_than", now.toISOString()), ...open],
    today: [due("gte", now.toISOString()), due("less_than", end), ...open],
    upcoming: [due("gte", end), ...open],
    completed: [{ field: "status", operator: "equals", value: "COMPLETED" }],
  };
  const groups: Group[] = [];
  for (const segment of segments) {
    const meant = (segment.operator ?? "equals") === "equals" ? meaning[String(segment.value).toLowerCase()] : undefined;
    if (!meant) return null;
    groups.push({ logic: "AND", conditions: meant });
  }
  return { filters: { ...filters, conditions: conditions.filter((condition) => condition.field !== "due") }, groups };
}

export type TabReader = { closed: string } | { closed: null; module: ViewModule; read(page: number, limit: number): Promise<ViewPage> };

/** How to read a tab's records, or the reason why this account can't here. */
export async function tabReader(caller: McpCaller, reader: McpCaller["user"], tab: Row, closed: ReadonlySet<string>, now = new Date()): Promise<TabReader> {
  const user = reader as User;
  const { module } = tab;
  if (!isListed(module)) return { closed: CRM_ONLY };
  if (datasetStatus(user, DATASET[module]) !== "open") return { closed: `This account can't open ${smartViewModuleLabel(module).toLowerCase()}.` };
  if (module === "OPPORTUNITIES" && !await isFeatureEnabledForTenant(reader.tenantId, "opportunityEnabled")) return { closed: "Opportunities are switched off in this workspace." };
  const prepared = module === "TASKS" ? await withoutDueSegment(reader.tenantId, tab.filters, now) : { filters: tab.filters, groups: [] as Group[] };
  const asked = prepared && toServerQuery(module, prepared.filters as any);
  if (!prepared || !asked?.ok) return { closed: "This tab uses a filter that only the CRM's own screen applies, so it can't be counted or opened here." };
  const isHidden = (field: string) => isHiddenIn(user, module, field.startsWith(custom) ? field.slice(custom.length) : field);
  if (asked.group?.conditions.some(({ field }) => isHidden(field) || closed.has(field.startsWith(custom) ? field.slice(custom.length) : ""))) return { closed: "This tab is filtered by a field that is hidden here, so its result would be wrong. Open it in the CRM." };
  // The words of sent emails are kept in activities: where they are held back, a count can't confirm them either.
  if (module === "ACTIVITIES" && messageTextHeldBack(user) && asked.group?.conditions.some(({ field }) => field === "notes")) return { closed: "This tab searches the text of activities, which is held back from this account. Open it in the CRM." };
  const groups = [...prepared.groups, ...(asked.group ? [asked.group] : [])] as any;
  const sortKey = tab.sort?.field && !isHidden(tab.sort.field) ? serverSortKey(module, tab.sort.field) : null;
  const sort = sortKey ? { id: sortKey, desc: String(tab.sort.order ?? tab.sort.direction).toLowerCase() === "desc" } : null;
  const options = { sort, strictFilters: true };
  const read = (page: number, limit: number): Promise<ViewPage> => {
    if (module === "LEADS") return listLeadsForTenant(user, page, limit, groups, options) as Promise<any>;
    if (module === "OPPORTUNITIES") return listOpportunitiesForTenantByType(user, limit, null, groups, page, options) as Promise<any>;
    if (module === "ACTIVITIES") return listActivitiesForTenant(user, limit, groups, page, options) as Promise<any>;
    return listTasksPageForTenant(user, { groups, strict: true, ...(sort ? { sort } : {}) } as any, page, limit) as Promise<any>;
  };
  return { closed: null, module, read };
}

const COUNTS_AT_ONCE = 4;

export type TabCount = { total: number } | { note: string };

/** How many records each tab holds for this person. */
export async function countTabs(caller: McpCaller, reader: McpCaller["user"], tabs: readonly Row[]): Promise<TabCount[]> {
  const closed = await closedFields(caller, tabs);
  const counts: TabCount[] = [];
  for (let start = 0; start < tabs.length; start += COUNTS_AT_ONCE) {
    counts.push(...await Promise.all(tabs.slice(start, start + COUNTS_AT_ONCE).map(async (tab): Promise<TabCount> => {
      const ready = await tabReader(caller, reader, tab, closed);
      if (ready.closed !== null) return { note: ready.closed };
      try {
        return { total: (await ready.read(1, 1)).meta.total };
      } catch (error) {
        // One tab with an old filter must not hide the other tabs.
        if (error instanceof UnsupportedFilterError) return { note: "This tab has a filter that can't be applied any more. Change it in the CRM." };
        throw error;
      }
    })));
  }
  return counts;
}

export async function openTab(caller: McpCaller, reader: McpCaller["user"], tab: Row) {
  return tabReader(caller, reader, tab, await closedFields(caller, [tab]));
}

// --- Making and changing a view ---

export type Condition = { field: string; operator: string; value?: unknown };
/** A tab as an AI app gives it, in the words the list tools use. `tab` names one that exists. */
export type TabInput = { tab?: string; name?: string; records?: ViewModule; filters?: Condition[]; match?: "all" | "any"; sort?: string; direction?: "asc" | "desc" };

const OWNER: Record<ViewModule, string> = { LEADS: "ownerId", OPPORTUNITIES: "ownerId", ACTIVITIES: "createdBy", TASKS: "ownerId" };
const PEOPLE = new Set(["ownerId", "createdBy"]);
const MAX_TABS = 20;
const nothingSaved = (why: string) => new ToolError(`Nothing was saved: ${why}`);

// As the CRM's editor offers custom fields (customFieldFilterFields, which only the browser can load).
const CUSTOM_TYPES: Record<string, FilterField["type"]> = { DROPDOWN: "select", NUMBER: "number", DATE: "date", DATETIME: "date", BOOLEAN: "boolean" };

/** What a view of these records can be filtered by, as in the CRM's own editor, without what this account can't see. */
async function viewFields(caller: McpCaller, reader: McpCaller["user"], module: ViewModule): Promise<Map<string, FilterField>> {
  const own = module === "LEADS" ? await readCustomFields(reader, "LEAD", null) : module === "OPPORTUNITIES" ? await readCustomFields(reader, "OPPORTUNITY", null) : [];
  const fields = getSmartViewFields(module, { customFields: { [module]: own.map((field) => ({ key: custom + field.key, label: field.label, type: CUSTOM_TYPES[formFieldType(field.type)] ?? "text" })) }, modelScoringOn: await isModuleEnabledForTenant(caller.tenantId, "PREDICTIVE_SCORING") });
  const closed = await closedCustomFields(caller, own.map((field) => field.key));
  const canHold = (field: string) => field === "due" || toServerQuery(module, { logic: "AND", conditions: [{ id: "", field, operator: "equals", value: "" }] } as any).ok;
  return new Map(fields.filter(({ key }) => {
    if (key === "ownerSegment" || key === "teamSegment" || !canHold(key)) return false;
    const name = key.startsWith(custom) ? key.slice(custom.length) : key;
    return !closed.has(name) && !isHiddenIn(reader as User, module, name) && !(key === "notes" && messageTextHeldBack(reader));
  }).map((field) => [field.key, field]));
}

/** One condition as the CRM's editor would write it, or the reason why a view can't hold it. */
function viewCondition(module: ViewModule, field: FilterField, condition: Condition): { field: string; operator: string; value: unknown } | string {
  const { operator } = condition;
  let { value } = condition;
  if (!OPERATORS_BY_TYPE[field.type].some((entry) => entry.value === operator)) return `${field.key} takes ${OPERATORS_BY_TYPE[field.type].map((entry) => entry.value).join(", ")}, not ${operator}`;
  if (operator === "is_empty" || operator === "is_not_empty") return { field: field.key, operator, value: "" };
  if (value === undefined || value === "" || (Array.isArray(value) && !value.length)) return `${field.key} ${operator} needs a value`;
  if (field.key === "due") return operator === "equals" && ["today", "overdue", "upcoming", "completed"].includes(String(value)) ? { field: "due", operator, value } : "due takes equals with today, overdue, upcoming or completed";
  const token = [value].flat().find((item) => item === "@me" || item === "@myteam");
  if (token) {
    // The editor's own "Whose records" and "Which team" follow the person who opens the view; next to other people in a list they can't.
    if (field.key !== OWNER[module] || [value].flat().length > 1) return `${field.key} takes ${token} only on its own, and only for the owner`;
    const mine = operator === "equals" || operator === "in";
    return token === "@me" ? { field: "ownerSegment", operator: "equals", value: mine ? "CURRENT_USER" : "OTHER" } : { field: "teamSegment", operator: "equals", value: mine ? "CURRENT_TEAM" : "OTHER" };
  }
  if (operator === "in" || operator === "not_in") value = [value].flat();
  else if (operator === "between") {
    if (!Array.isArray(value) || value.length !== 2) return `${field.key} between needs two dates`;
  } else if (Array.isArray(value)) return `${field.key} ${operator} takes one value, not a list`;
  return { field: field.key, operator, value };
}

/** The tab's conditions in the CRM's form. One that a view can't hold is named; nothing is left out without a word. */
async function viewFilters(caller: McpCaller, reader: McpCaller["user"], module: ViewModule, conditions: readonly Condition[], any: boolean) {
  const fields = await viewFields(caller, reader, module);
  const label = smartViewModuleLabel(module).toLowerCase();
  const unknown = [...new Set(conditions.filter(({ field }) => !fields.has(field)).map(({ field }) => field))];
  if (unknown.length) throw nothingSaved(`a view of ${label} can't be filtered by ${unknown.join(", ")}. It can be filtered by ${[...fields.keys()].join(", ")}.`);
  if (any && conditions.length > 1 && conditions.some(({ field }) => field === "due")) throw nothingSaved("due can't be combined with \"any\". Use \"all\", or a tab of its own.");
  const ready = conditions.map((condition) => viewCondition(module, fields.get(condition.field)!, condition));
  const wrong = ready.filter((entry): entry is string => typeof entry === "string");
  if (wrong.length) throw nothingSaved(`${wrong.join("; ")}.`);
  const values = (test: (field: string) => boolean) => [...new Set(conditions.filter(({ field, operator }) => test(field) && !operator.endsWith("_empty")).flatMap(({ value }) => [value].flat()).map(String).filter((value) => !value.startsWith("@")))];
  const people = values((field) => PEOPLE.has(field));
  if (people.length) {
    const known = new Set((await readColleagues(reader)).map((person) => person.id));
    if (people.some((id) => !known.has(id))) throw nothingSaved("that person isn't an active user of this workspace. list_users has the ids.");
  }
  for (const [field, type] of [["leadId", "LEAD"], ["opportunityId", "OPPORTUNITY"]] as const) for (const id of values((name) => name === field)) await assertRecordVisibleForUser(reader as User, type, id);
  return { logic: any ? "OR" as const : "AND" as const, conditions: (ready as Array<{ field: string; operator: string; value: unknown }>).map((entry) => ({ id: randomUUID(), ...entry })) };
}

async function viewSort(caller: McpCaller, reader: McpCaller["user"], module: ViewModule, field: string, direction: "asc" | "desc") {
  const open = [...(await viewFields(caller, reader, module)).keys(), "createdAt"].filter((key, index, all) => serverSortKey(module, key) && all.indexOf(key) === index && !isHiddenIn(reader as User, module, key));
  if (!open.includes(field)) throw nothingSaved(`${smartViewModuleLabel(module).toLowerCase()} in a view can be sorted by ${open.join(", ")}.`);
  return { field, order: direction };
}

async function buildTab(caller: McpCaller, reader: McpCaller["user"], input: TabInput, current: Row | null): Promise<Row> {
  const records = (current?.module ?? input.records) as ViewModule | undefined;
  if (!records || !input.name && !current) throw nothingSaved("a new tab needs a name and which records it lists.");
  if (current && input.records && input.records !== records) throw nothingSaved("a tab can't change which records it lists. Add a new tab instead.");
  const renamed = { ...(current ?? { id: randomUUID(), module: records, density: "comfortable", columns: [], groupBy: null, chart: { type: "none", metric: "count", field: null }, countChips: [], quickActions: [], sort: null, filters: { logic: "AND", conditions: [] } }), ...(input.name ? { name: input.name } : {}) } as Row;
  if (current && !input.filters && !input.match && !input.sort) return renamed;
  if (!isListed(records)) throw nothingSaved("the filters of that tab can be changed only in the CRM.");
  const any = input.match ? input.match === "any" : current?.filters?.logic === "OR" && !input.filters;
  const filters = input.filters ? await viewFilters(caller, reader, records, input.filters, any) : { ...renamed.filters, logic: any ? "OR" : "AND" };
  const tab = { ...renamed, filters, ...(input.sort ? { sort: await viewSort(caller, reader, records, input.sort, input.direction ?? "desc") } : {}) };
  // The same reading as open_view_tab, so a tab that is saved here can also be opened here.
  const ready = await openTab(caller, reader, tab);
  if (ready.closed !== null) throw nothingSaved(ready.closed);
  await ready.read(1, 1);
  return tab;
}

export async function createView({ caller, reader, writer }: { caller: McpCaller; reader: McpCaller["user"]; writer: McpCaller["user"] }, input: { name: string; tabs: TabInput[] }): Promise<Row> {
  const tabs: Row[] = [];
  for (const tab of input.tabs) tabs.push(await buildTab(caller, reader, tab, null));
  return createSavedViewForTenant(writer as User, { name: input.name, module: tabs[0].module, filters: tabs[0].filters, tabs, scope: "PRIVATE" } as any);
}

/**
 * A campaign or journey that is on its way reads its view again each time it looks for people. Its audience was
 * approved by a person, so an AI app can't move it by changing the view's filters. (A campaign of the newer
 * engine keeps its own copy of the filters from the moment it is sent for approval.)
 */
async function assertNobodyIsReachedByIt(tenantId: string, viewId: string) {
  const used = await queryOne<{ kind: string }>(
    `select 'campaign' as kind from "MarketingCampaign" where "tenantId" = $1 and "audienceConfig"->>'savedViewId' = $2 and engine = 'LEGACY' and status not in ('DRAFT', 'COMPLETED', 'CANCELLED')
     union all
     select 'journey' as kind from "MarketingJourney" where "tenantId" = $1 and "audienceConfig"->>'savedViewId' = $2 and status not in ('DRAFT', 'ARCHIVED') limit 1`,
    [tenantId, viewId]);
  if (used) throw nothingSaved(`a ${used.kind} uses this view to choose who it reaches, so changing its tabs here would change who gets the messages. Make a new view with create_view, or let the person change this one in the CRM.`);
}

export async function changeView({ caller, reader, writer }: { caller: McpCaller; reader: McpCaller["user"]; writer: McpCaller["user"] }, id: string, input: { name?: string; tabs?: TabInput[] }): Promise<Row> {
  // Looked up among the views this person can open, so a view they can't open reads as not found.
  const view = (await listSavedViewsForTenant(reader as User, "ALL")).find((item: Row) => item.id === id && !item.isArchived) as Row | undefined;
  if (!view) throw new Error("VIEW_NOT_FOUND");
  if (view.ownerId !== writer.id && !writer.isTenantAdmin && !writer.isPlatformAdmin) throw nothingSaved("only the view's owner or an admin can change it. Make a new view with create_view instead.");
  if (input.tabs?.length) await assertNobodyIsReachedByIt(caller.tenantId, id);
  // All of the view's tabs, also those of records AI apps don't list: saving replaces the whole set.
  const tabs: Row[] = [...view.tabs];
  for (const change of input.tabs ?? []) {
    const at = change.tab ? tabs.findIndex((tab) => tab.id === change.tab) : -1;
    if (change.tab && at < 0) throw new Error("VIEW_TAB_NOT_FOUND");
    if (at < 0) tabs.push(await buildTab(caller, reader, change, null));
    else tabs[at] = await buildTab(caller, reader, change, tabs[at]);
  }
  if (tabs.length > MAX_TABS && tabs.length > view.tabs.length) throw nothingSaved(`a view can have up to ${MAX_TABS} tabs here.`);
  return updateSavedViewForTenant(writer as User, id, { ...(input.name ? { name: input.name } : {}), ...(input.tabs?.length ? { tabs } : {}) } as any);
}

/** A tab's conditions in the words the list tools use, so they can be changed and sent back. */
export function tabFilters(tab: Row) {
  const conditions = ((tab.filters?.conditions ?? []) as Row[]).filter((condition) => condition?.field).map(({ field, operator, value }) => {
    const target = field === "ownerSegment" ? "CURRENT_USER" : field === "teamSegment" ? "CURRENT_TEAM" : null;
    if (target) return { field: OWNER[tab.module as ViewModule], operator: (value === target) !== (operator === "not_equals") ? "equals" : "not_equals", value: field === "ownerSegment" ? "@me" : "@myteam" };
    return { field, operator: operator ?? "equals", ...(String(operator).endsWith("_empty") ? {} : { value }) };
  });
  return { filters: conditions, match: tab.filters?.logic === "OR" ? "any" : "all", ...(tab.sort?.field ? { sort: tab.sort.field, direction: tab.sort.order ?? "desc" } : {}) };
}
