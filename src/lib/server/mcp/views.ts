import { isSmartViewModule, smartViewModuleLabel } from "@/components/views/smart-view-fields";
import { serverSortKey, toServerQuery } from "@/components/views/smart-view-server-query";
import { appBaseUrlString } from "@/lib/app-url";
import { query } from "@/lib/db/query";
import { UnsupportedFilterError } from "@/lib/query-filters";
import { datasetStatus } from "@/lib/report-datasets";
import { listActivitiesForTenant, listLeadsForTenant, listOpportunitiesForTenantByType, listSavedViewsForTenant } from "@/lib/server/crm";
import { getTenantTodayRange } from "@/lib/server/date-format";
import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import type { McpCaller } from "@/lib/server/mcp/access";
import { isContactKey } from "@/lib/server/mcp/hide";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { listTasksPageForTenant } from "@/lib/server/tasks";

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

/** The custom fields of these tabs whose key or label says they hold a contact. */
async function contactFields(caller: McpCaller, tabs: readonly Row[]) {
  if (caller.showContacts) return new Set<string>();
  const keys = [...new Set(tabs.flatMap((tab) => (tab.filters?.conditions ?? []) as Row[]).map((condition) => String(condition?.field ?? "")).filter((field) => field.startsWith(custom)).map((field) => field.slice(custom.length)))];
  if (!keys.length) return new Set<string>();
  const rows = await query<{ key: string; label: string }>(`select key, label from "FieldDefinition" where "tenantId" = $1 and key = any($2::text[])`, [caller.tenantId, keys]);
  return new Set([...keys.filter(isContactKey), ...rows.filter((row) => isContactKey(row.label)).map((row) => row.key)]);
}

// "Due" of a task tab, as components/views reads it, in the conditions the list takes. The days are the
// workspace's.
async function withoutDueSegment(tenantId: string | null, filters: Row | null | undefined, now: Date) {
  const conditions: Row[] = (filters?.conditions ?? []).filter((condition: Row) => condition?.field);
  const segments = conditions.filter((condition) => condition.field === "due");
  if (!segments.length) return { filters, groups: [] as Group[] };
  if (filters?.logic === "OR" && conditions.length > 1) return null;
  const { end } = await getTenantTodayRange(tenantId, now);
  const open = { field: "status", operator: "not_equals", value: "COMPLETED" };
  const due = (operator: string, value: string) => ({ field: "dueAt", operator, value });
  const meaning: Record<string, Group["conditions"]> = {
    overdue: [due("less_than", now.toISOString()), open],
    today: [due("gte", now.toISOString()), due("less_than", end), open],
    upcoming: [due("gte", end), open],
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
export async function tabReader(caller: McpCaller, reader: McpCaller["user"], tab: Row, contacts: ReadonlySet<string>, now = new Date()): Promise<TabReader> {
  const user = reader as User;
  const { module } = tab;
  if (!isListed(module)) return { closed: CRM_ONLY };
  if (datasetStatus(user, DATASET[module]) !== "open") return { closed: `This account can't open ${smartViewModuleLabel(module).toLowerCase()}.` };
  if (module === "OPPORTUNITIES" && !await isFeatureEnabledForTenant(reader.tenantId, "opportunityEnabled")) return { closed: "Opportunities are switched off in this workspace." };
  const prepared = module === "TASKS" ? await withoutDueSegment(reader.tenantId, tab.filters, now) : { filters: tab.filters, groups: [] as Group[] };
  const asked = prepared && toServerQuery(module, prepared.filters as any);
  if (!prepared || !asked?.ok) return { closed: "This tab uses a filter that only the CRM's own screen applies, so it can't be counted or opened here." };
  const isHidden = (field: string) => (module === "LEADS" ? isFieldHidden(user, "leads", field) : module === "OPPORTUNITIES" ? isFieldHidden(user, "opportunities", field) : module === "ACTIVITIES" ? isFieldHidden(user, "activities", field) : false);
  if (asked.group?.conditions.some(({ field }) => isHidden(field) || contacts.has(field.startsWith(custom) ? field.slice(custom.length) : ""))) return { closed: "This tab is filtered by a field that is hidden here, so its result would be wrong. Open it in the CRM." };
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
  const contacts = await contactFields(caller, tabs);
  const counts: TabCount[] = [];
  for (let start = 0; start < tabs.length; start += COUNTS_AT_ONCE) {
    counts.push(...await Promise.all(tabs.slice(start, start + COUNTS_AT_ONCE).map(async (tab): Promise<TabCount> => {
      const ready = await tabReader(caller, reader, tab, contacts);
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
  return tabReader(caller, reader, tab, await contactFields(caller, [tab]));
}
