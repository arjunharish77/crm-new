import { createHash } from "crypto";
import { execute, query, queryOne } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { writeAuditRow } from "@/lib/server/audit-write";
import { createUserNotification } from "@/lib/server/notifications";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// Owner decision, 24 Dec 2026 ("B: approve the schedule once"): a scheduled report file with sensitive
// columns waits for an admin, once. The approval covers that file and every later run, until someone
// changes the report or the schedule; then the next run asks again.
//
// It is kept on the schedule ("ReportSchedule"."fileApproval"), never on the export request, whose
// metadata comes from the browser:
//   approved: { key, columns, by, at }          what was approved, and by whom
//   waiting:  { exportRequestId, key, runAt }   the file an admin is being asked about
// `key` is a fingerprint of everything the approval was given for, so a change nobody announces (a
// saved report edited by a colleague) ends it as well. `columns` are the sensitive columns approved:
// one that is marked sensitive later is asked about again.

export type FileApproval = {
  approved?: { key: string; columns: string[]; by: string; at: string } | null;
  waiting?: { exportRequestId: string; key: string; runAt: string } | null;
};

export type ApprovableSchedule = {
  id: string; tenantId: string; userId: string; reportKey: string; queryDefinition?: unknown; recipients?: string[] | null; format: string;
  frequency: string; dayOfWeek?: number | null; dayOfMonth?: number | null; isActive?: boolean; fileApproval?: FileApproval | null;
};

const PENDING = "PENDING_APPROVAL";

export const SCHEDULE_CHANGED_MESSAGE = "This scheduled report was changed or paused after it asked. It asks again the next time it runs.";

/** What an approval is given for: the report as it is now, who gets it, as what, how often, and whose access it uses. */
export async function scheduleApprovalKey(schedule: ApprovableSchedule): Promise<string> {
  const reportKey = String(schedule.reportKey ?? "");
  // A saved report can be edited without touching the schedule. Its published content counts, not its draft or its name.
  const saved = reportKey.startsWith("custom:")
    ? await queryOne<{ content: string }>(
      `select jsonb_build_array(module, config, "chartType")::text as content from "CustomReport" where "tenantId" = $1 and id = $2`,
      [schedule.tenantId, reportKey.slice("custom:".length)])
    : null;
  const parts = [schedule.userId, reportKey, saved?.content ?? null, schedule.queryDefinition ?? null, [...(schedule.recipients ?? [])].sort(), schedule.format, schedule.frequency, schedule.dayOfWeek ?? null, schedule.dayOfMonth ?? null];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** The sensitive columns this schedule may send without asking again; none when it changed since. */
export function approvedColumns(schedule: ApprovableSchedule, key: string): string[] {
  const approved = schedule.fileApproval?.approved;
  return approved && approved.key === key ? approved.columns : [];
}

// An ask that no longer stands. Only one that nobody has decided is withdrawn; a file already being made is left alone.
async function withdrawRequest(tenantId: string, exportRequestId: string) {
  await execute(`update "ExportRequest" set status = 'CANCELLED', "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = '${PENDING}'`, [tenantId, exportRequestId]);
}

/** A run whose file needs approval: remember which file, replace the ask of an earlier run, and tell the admins the first time. */
export async function waitForApproval(schedule: ApprovableSchedule, input: { exportRequestId: string; key: string; runAt: Date; reportName: string }) {
  const earlier = schedule.fileApproval?.waiting ?? null;
  await execute(`update "ReportSchedule" set "fileApproval" = $1 where "tenantId" = $2 and id = $3`,
    [JSON.stringify({ waiting: { exportRequestId: input.exportRequestId, key: input.key, runAt: input.runAt.toISOString() } } satisfies FileApproval), schedule.tenantId, schedule.id]);
  if (earlier) await withdrawRequest(schedule.tenantId, earlier.exportRequestId);
  if (earlier?.key === input.key) return;
  await runWithTenantContext({ tenantId: schedule.tenantId, userId: null, roleId: null }, async () => {
    const admins = await query<{ id: string }>(
      `select u.id from "User" u join "Role" r on r.id = u."roleId"
        where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`, [schedule.tenantId]);
    for (const admin of admins) {
      await createUserNotification({
        tenantId: schedule.tenantId, userId: admin.id, title: "A scheduled report needs your approval", category: "REPORTS",
        message: `"${input.reportName}" is sent as a file with sensitive columns. Approve it once and later runs go out too, until the report or its schedule changes.`,
        data: { event: "REPORT_SCHEDULE_APPROVAL", scheduleId: schedule.id, exportRequestId: input.exportRequestId },
      }).catch(() => undefined);
    }
  });
}

const APPROVABLE = `id, "tenantId", "userId", "reportKey", "queryDefinition", recipients, format, frequency, "dayOfWeek", "dayOfMonth", "isActive", "fileApproval"`;

/** The schedule waiting for this export request, and whether it is still what was asked about. */
export async function scheduleWaitingFor(tenantId: string | null, exportRequestId: string): Promise<{ schedule: ApprovableSchedule; current: boolean } | null> {
  if (!tenantId) return null;
  const schedule = await queryOne<ApprovableSchedule>(
    `select ${APPROVABLE} from "ReportSchedule" where "tenantId" = $1 and "fileApproval" -> 'waiting' ->> 'exportRequestId' = $2`, [tenantId, exportRequestId]);
  if (!schedule) return null;
  return { schedule, current: schedule.isActive === true && schedule.fileApproval?.waiting?.key === await scheduleApprovalKey(schedule) };
}

/** Called once the export request itself is approved: later runs of the same schedule are covered from now on. */
export async function approveSchedule(user: { id: string; tenantId: string | null }, schedule: ApprovableSchedule, exportRequestId: string, columns: string[]) {
  const key = schedule.fileApproval?.waiting?.key;
  if (!key) return;
  const approved: FileApproval["approved"] = { key, columns, by: user.id, at: new Date().toISOString() };
  const rows = await execute(
    `update "ReportSchedule" set "fileApproval" = "fileApproval" || jsonb_build_object('approved', $1::jsonb), "updatedAt" = now()
      where "tenantId" = $2 and id = $3 and "fileApproval" -> 'waiting' ->> 'exportRequestId' = $4`,
    [JSON.stringify(approved), schedule.tenantId, schedule.id, exportRequestId]);
  if (!rows) return;
  await writeAuditRow(user, {
    action: "UPDATE", entityType: "REPORT_SCHEDULE", entityId: schedule.id,
    after: { fileApproval: "APPROVED", reportKey: schedule.reportKey, recipients: schedule.recipients ?? [], columns },
  });
}

/** Rejected: the schedule is paused, so the admins aren't asked at every run, and its owner is told. */
export async function pauseRejectedSchedule(user: { id: string; tenantId: string | null }, exportRequestId: string) {
  const schedule = await queryOne<{ id: string; tenantId: string; userId: string }>(
    `update "ReportSchedule" set "isActive" = false, "fileApproval" = null, "lastStatus" = 'REJECTED', "retryCount" = 0, "nextRetryAt" = null, "updatedAt" = now()
      where "tenantId" = $1 and "fileApproval" -> 'waiting' ->> 'exportRequestId' = $2 returning id, "tenantId", "userId"`, [user.tenantId, exportRequestId]);
  if (!schedule) return;
  if (schedule.userId === user.id) return;
  await createUserNotification({
    tenantId: schedule.tenantId, userId: schedule.userId, title: "A scheduled report wasn't approved", category: "REPORTS",
    message: "An admin rejected its file, because it has sensitive columns, so the schedule is paused. Switch it to a link, or turn it on again to ask once more.",
    data: { event: "REPORT_SCHEDULE_REJECTED", scheduleId: schedule.id },
  }).catch(() => undefined);
}

/** After a schedule was edited, paused or handed over: an approval or an ask for what it used to be ends here. */
export async function endChangedApproval(schedule: ApprovableSchedule | null) {
  const approval = schedule?.fileApproval;
  if (!schedule || !approval) return;
  const key = await scheduleApprovalKey(schedule);
  const keepApproved = approval.approved?.key === key ? approval.approved : null;
  const keepWaiting = schedule.isActive !== false && approval.waiting?.key === key ? approval.waiting : null;
  if (keepApproved === (approval.approved ?? null) && keepWaiting === (approval.waiting ?? null)) return;
  const kept: FileApproval = { ...(keepApproved ? { approved: keepApproved } : {}), ...(keepWaiting ? { waiting: keepWaiting } : {}) };
  // "Waiting for approval" goes with the ask it was about.
  await execute(`update "ReportSchedule" set "fileApproval" = $1, "lastStatus" = case when $4::boolean and "lastStatus" = 'WAITING_APPROVAL' then null else "lastStatus" end where "tenantId" = $2 and id = $3`,
    [Object.keys(kept).length ? JSON.stringify(kept) : null, schedule.tenantId, schedule.id, !keepWaiting]);
  if (approval.waiting && !keepWaiting) await withdrawRequest(schedule.tenantId, approval.waiting.exportRequestId);
  schedule.fileApproval = Object.keys(kept).length ? kept : null;
}

/** The ask of a schedule that no longer exists. */
export async function withdrawScheduleRequest(tenantId: string, approval: FileApproval | null | undefined) {
  if (approval?.waiting) await withdrawRequest(tenantId, approval.waiting.exportRequestId);
}
