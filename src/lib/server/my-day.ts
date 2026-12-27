import { datasetStatus } from "@/lib/report-datasets";
import { listActivitiesForTenant, listLeadsForTenant, listOpportunitiesForTenantByType } from "@/lib/server/crm";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { addDays, startOfWorkspaceDay, workspaceDay } from "@/lib/server/reports/period";
import { myTargets, type MyTarget } from "@/lib/server/targets/progress";
import { listTasksPageForTenant } from "@/lib/server/tasks";

// "My day" for callers without a browser: the same targets and five lists as components/dashboard/my-day.tsx, with
// the same conditions. The screen's day ends at midnight in the browser; here it is the workspace's.

type Person = { id: string; tenantId: string | null };
type Page = { data: any[]; meta: { total: number } };
/** null: this part isn't open to the person (their role, or the workspace's modules). */
export type MyDay = { day: string; timeZone: string; overdue: Page | null; today: Page | null; followUps: Page | null; newLeads: Page | null; pipeline: Page | null; targets: MyTarget[] };

export const MY_DAY_ROWS = 5;
const NEW_LEAD_DAYS = 7;

export async function getMyDay(person: Person, now = new Date()): Promise<MyDay> {
  const user = person as any;
  const open = (object: string) => datasetStatus(user, object) === "open";
  const timeZone = await getTenantTimeZone(user.tenantId);
  const day = workspaceDay(now, timeZone);
  const endOfDay = new Date(startOfWorkspaceDay(addDays(day, 1), timeZone).getTime() - 1);
  const [tasks, activities, leads] = [open("task"), open("activity"), open("lead")];
  const opportunities = open("opportunity") && await isFeatureEnabledForTenant(user.tenantId, "opportunityEnabled");
  const all = (conditions: object[]) => [{ logic: "AND" as const, conditions }] as any;
  const [overdue, today, followUps, newLeads, pipeline, targets] = await Promise.all([
    tasks ? listTasksPageForTenant(user, { ownerId: user.id, due: "overdue" }, 1, MY_DAY_ROWS) : null,
    tasks ? listTasksPageForTenant(user, { ownerId: user.id, due: "today", open: true }, 1, MY_DAY_ROWS) : null,
    activities ? listActivitiesForTenant(user, MY_DAY_ROWS, all([
      { field: "createdBy", operator: "equals", value: user.id },
      { field: "completedAt", operator: "is_empty" },
      { field: "dueAt", operator: "lte", value: endOfDay.toISOString() },
    ]), 1, { strictFilters: true }) : null,
    leads ? listLeadsForTenant(user, 1, MY_DAY_ROWS, all([
      { field: "ownerId", operator: "equals", value: user.id },
      { field: "createdAt", operator: "gte", value: new Date(now.getTime() - NEW_LEAD_DAYS * 86_400_000).toISOString() },
    ]), { sort: { id: "createdAt", desc: true }, strictFilters: true }) : null,
    opportunities ? listOpportunitiesForTenantByType(user, MY_DAY_ROWS, null, all([
      { field: "ownerId", operator: "equals", value: user.id },
      { field: "stageCategory", operator: "equals", value: "OPEN" },
    ]), 1, { sort: { id: "expectedCloseDate", desc: false }, strictFilters: true }) : null,
    myTargets(user, now),
  ]);
  return { day, timeZone, overdue, today, followUps, newLeads, pipeline, targets };
}
