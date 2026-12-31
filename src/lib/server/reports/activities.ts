import { getTenantTimeZone } from "@/lib/server/date-format";
import { NO_REPORT_FILTERS, reportRows, scopedRecordsSql, timeZoneBucketSql, type ReportFilters } from "@/lib/server/report-scope";
import { loadActivityTypes, type ActivityKind } from "@/lib/server/reports/activity-kinds";

// Every activity the viewer can open, counted by the database: one row for each person, type and
// state (done, overdue, past its time limit), and for each workspace day when asked. The daily
// line of a WhatsApp chat is left out (see below). The dates in a
// row belong to one of its activities, so they fall on the same day and side of now as the others.

type ReportUser = { id: string; tenantId: string | null; teamId?: string | null; role?: any; permissionTemplates?: any[] | null };

export type ReportActivity = {
  createdBy: string | null;
  createdAt: Date | string;
  completedAt?: Date | string | null;
  dueAt?: Date | string | null;
  slaStatus?: string | null;
  slaTarget?: Date | string | null;
  typeName: string;
  kind: ActivityKind;
  count?: number; // how many activities the row stands for; 1 when left out
};

export async function loadReportActivities(user: ReportUser, filters: ReportFilters = NO_REPORT_FILTERS, options: { byDay?: boolean } = {}): Promise<ReportActivity[]> {
  if (!user.tenantId) return [];
  const activities = await scopedRecordsSql(user, "activity", filters, `id, "typeId", "createdBy", "createdAt", "completedAt", "dueAt", "slaStatus", "slaTarget"`);
  const values = [...activities.values, user.tenantId];
  // A WhatsApp chat's line on the lead's timeline (one a day, whatsapp/store.ts) is made by the system
  // in the lead owner's name, also on a day with only incoming or automatic messages. It isn't
  // something the owner did, so it is no one's activity here; first-response.ts reads the messages
  // themselves. A WhatsApp activity someone logged by hand has no message and still counts.
  // Nor is a lead or opportunity that came in by itself (lib/server/capture): it is written under a stand-in.
  // "not in" reads the linked ids once, whatever the statistics say.
  const notChatLine = `id not in (select message."activityId" from "WhatsAppMessage" message where message."tenantId" = $${values.length} and message."activityId" is not null)
         and "typeId" not in (select id from "ActivityType" where "tenantId" = $${values.length} and "systemKey" in ('LEAD_CAPTURE', 'OPPORTUNITY_CAPTURE'))`;
  let day = "";
  if (options.byDay) {
    values.push(await getTenantTimeZone(user.tenantId));
    day = `, ${timeZoneBucketSql('"createdAt"', "day", `$${values.length}::text`)}`;
  }
  const [types, rows] = await Promise.all([
    loadActivityTypes(user.tenantId),
    reportRows<Omit<ReportActivity, "typeName" | "kind"> & { typeId: string }>(
      `select "typeId", "createdBy", min("createdAt") as "createdAt", min("completedAt") as "completedAt", min("dueAt") as "dueAt",
              min("slaStatus") as "slaStatus", min("slaTarget") as "slaTarget", count(*)::int as count
       from (${activities.sql}) activity
       where ${notChatLine}
       group by "typeId", "createdBy", "completedAt" is null, coalesce("dueAt" < now(), false),
                upper(coalesce("slaStatus", '')) = 'BREACHED', coalesce("slaTarget" < now(), false)${day}`,
      values,
    ),
  ]);
  return rows.map(({ typeId, ...row }) => ({ ...row, typeName: types.get(typeId)?.name ?? "Unknown", kind: types.get(typeId)?.kind ?? "OTHER" }));
}
