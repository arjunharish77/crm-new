import { query, queryAsSystem, queryOne } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { getCurrentUserById } from "@/lib/repositories/auth-admin-postgres";
import { customReportVisibilityClause } from "@/lib/repositories/reports-dashboards-postgres";
import { assertScheduleAccess, nextRunAfter, normalizeRecipients } from "@/lib/repositories/report-schedules-postgres";
import { createAuditLog } from "@/lib/server/crm";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { createUserNotification } from "@/lib/server/notifications";
import { withdrawScheduleRequest } from "@/lib/server/report-schedule-approvals";
import { assertScheduleRecipients } from "@/lib/server/reports/calls/email";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// Owner decision (23 Dec 2026): a report schedule whose creator is deactivated or removed is
// paused, the workspace admins are told, and an admin can hand it to someone else. From then on the
// report uses the new person's access.
//
// "Without an owner" is read from the user, not stored: it covers every way a user can be switched
// off (Settings, SCIM, removal), and a schedule leaves the list if its owner is made active again.

type Admin = { id: string; tenantId: string | null; isTenantAdmin?: boolean; isPlatformAdmin?: boolean };

const OWNER_INACTIVE_SQL = `(owner."deletedAt" is not null or coalesce(owner.status, 'ACTIVE') <> 'ACTIVE')`;

export function isActiveOwner(owner: { status?: string | null; deletedAt?: unknown } | null | undefined): boolean {
  return !!owner && !owner.deletedAt && (owner.status ?? "ACTIVE") === "ACTIVE";
}

// Runs before the due schedules are sent. Admins get one message per person who left.
export async function pauseSchedulesWithoutOwner(now = new Date()): Promise<{ paused: number }> {
  const tenants = await queryAsSystem<{ tenantId: string }>(
    `select distinct s."tenantId" from "ReportSchedule" s join "User" owner on owner.id = s."userId"
     where s."isActive" = true and ${OWNER_INACTIVE_SQL} limit 100`,
  );
  let paused = 0;
  for (const { tenantId } of tenants) {
    paused += await runWithTenantContext({ tenantId, userId: null, roleId: null }, () => pauseForTenant(tenantId, now));
  }
  return { paused };
}

async function pauseForTenant(tenantId: string, now: Date): Promise<number> {
  // One statement, so two workers can't both pause (and announce) the same schedule.
  const rows = await query<{ id: string; ownerId: string; ownerName: string | null }>(
    `update "ReportSchedule" s set "isActive" = false, "retryCount" = 0, "nextRetryAt" = null, "updatedAt" = $2
     from "User" owner
     where s."tenantId" = $1 and s."isActive" = true and owner.id = s."userId" and ${OWNER_INACTIVE_SQL}
     returning s.id, owner.id as "ownerId", coalesce(nullif(owner.name, ''), owner.email) as "ownerName"`,
    [tenantId, now.toISOString()],
  );
  if (!rows.length) return 0;
  const admins = await query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId"
     where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`,
    [tenantId],
  );
  const byOwner = new Map<string, { name: string; count: number }>();
  for (const row of rows) {
    const entry = byOwner.get(row.ownerId) ?? { name: row.ownerName || "Someone", count: 0 };
    entry.count += 1;
    byOwner.set(row.ownerId, entry);
  }
  for (const { name, count } of byOwner.values()) {
    const title = count === 1 ? "A scheduled report was paused" : `${count} scheduled reports were paused`;
    const message = `${name} set ${count === 1 ? "it" : "them"} up and no longer has an active account. Choose someone else to keep ${count === 1 ? "it" : "them"} going.`;
    for (const admin of admins) {
      await createUserNotification({ tenantId, userId: admin.id, title, message, category: "REPORTS", data: { event: "REPORT_SCHEDULES_PAUSED", count } }).catch(() => undefined);
    }
  }
  return rows.length;
}

function assertAdmin(user: Admin): asserts user is Admin & { tenantId: string } {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  if (!user.isTenantAdmin && !user.isPlatformAdmin) throw new Error("FORBIDDEN");
}

export async function listSchedulesWithoutOwner(user: Admin) {
  assertAdmin(user);
  return query(
    `select s.id, s."reportKey", s.recipients, s.format, s.frequency, s."dayOfWeek", s."dayOfMonth", s."lastRunAt", s."isActive",
            coalesce(nullif(owner.name, ''), owner.email) as "ownerName", owner.email as "ownerEmail", report.name as "reportName"
     from "ReportSchedule" s
     join "User" owner on owner.id = s."userId"
     left join "CustomReport" report on report."tenantId" = s."tenantId" and s."reportKey" = 'custom:' || report.id
     where s."tenantId" = $1 and ${OWNER_INACTIVE_SQL}
     order by "ownerName", s."createdAt"`,
    [user.tenantId],
  );
}

// Only a schedule whose owner is switched off can be handed over: an admin can't take a colleague's.
export async function handOverSchedule(user: Admin, id: string, input: { ownerId?: unknown; recipients?: unknown }) {
  assertAdmin(user);
  const schedule = await queryOne<any>(
    `select s.*, owner.email as "ownerEmail" from "ReportSchedule" s join "User" owner on owner.id = s."userId"
     where s."tenantId" = $1 and s.id = $2 and ${OWNER_INACTIVE_SQL}`,
    [user.tenantId, id],
  );
  if (!schedule) throw new Error("SCHEDULE_NOT_FOUND");
  const owner: any = typeof input.ownerId === "string" && input.ownerId ? await getCurrentUserById(input.ownerId) : null;
  if (!isActiveOwner(owner) || owner.tenantId !== user.tenantId) throw new Error("SCHEDULE_OWNER_INVALID");
  const recipients = normalizeRecipients(Array.isArray(input.recipients) ? input.recipients.map(String) : undefined, owner.email);
  if (recipients.length === 0) throw new Error("RECIPIENTS_REQUIRED");
  assertScheduleAccess(owner, schedule);
  await assertScheduleRecipients(owner, { reportKey: schedule.reportKey, format: schedule.format, recipients }, true);
  const reportKey = String(schedule.reportKey ?? "");
  if (reportKey.startsWith("custom:")) {
    const values: unknown[] = [user.tenantId, reportKey.slice("custom:".length)];
    const visible = await queryOne(
      `select id from "CustomReport" where "tenantId" = $1 and id = $2 and "deletedAt" is null and ${customReportVisibilityClause(owner, values)}`,
      values,
    );
    if (!visible) throw new Error("SCHEDULE_REPORT_HIDDEN");
  }
  const now = new Date();
  const updated = await queryOne<{ id: string }>(
    `update "ReportSchedule" set "userId" = $1, recipients = $2, "isActive" = true, "nextRunAt" = $3, "retryCount" = 0, "nextRetryAt" = null, "fileApproval" = null, "updatedAt" = $4
     where "tenantId" = $5 and id = $6 and "userId" = $7 returning id`,
    [owner.id, recipients, nextRunAfter(schedule, now, await getTenantTimeZone(user.tenantId)).toISOString(), now.toISOString(), user.tenantId, id, schedule.userId],
  );
  if (!updated) throw new Error("SCHEDULE_NOT_FOUND");
  // The file now holds what the new owner can see, so an approval given for the old one ends.
  await withdrawScheduleRequest(user.tenantId, schedule.fileApproval);
  await createAuditLog(user as any, "UPDATE", "REPORT_SCHEDULE", id, { userId: schedule.userId, recipients: schedule.recipients }, { userId: owner.id, recipients }, null);
  if (owner.id !== user.id) {
    await createUserNotification({
      tenantId: user.tenantId, userId: owner.id, title: "A scheduled report is now yours", category: "REPORTS", data: { event: "REPORT_SCHEDULE_HANDED_OVER", scheduleId: id },
      message: "An admin handed it to you. It is sent with the records you can see.",
    }).catch(() => undefined);
  }
  return updated;
}
