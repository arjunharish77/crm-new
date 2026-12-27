import { createHash } from "crypto";
import { execute, query, queryOne } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { writeAuditRow } from "@/lib/server/audit-write";
import { reportViewConditions } from "@/lib/report-view-source";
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
// saved report, or the view it draws from, edited by a colleague) ends it as well. `columns` are the sensitive columns approved:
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

/**
 * What an approval is given for: the report as it is now, who gets it, as what, how often, and whose access it uses.
 * `older` is only there for a report that draws from a saved view: its key as it was made before 27 Dec 2026,
 * without the view, and when the view was last changed.
 */
export type ApprovalFingerprint = { key: string; older: { key: string; viewChangedAt: number } | null };

export async function approvalFingerprint(schedule: ApprovableSchedule): Promise<ApprovalFingerprint> {
  const reportKey = String(schedule.reportKey ?? "");
  // A saved report can be edited without touching the schedule. Its published content counts, not its draft or its name.
  const saved = reportKey.startsWith("custom:")
    ? await queryOne<{ content: string; root: string | null; viewId: string | null }>(
      `select jsonb_build_array(module, config, "chartType")::text as content, config #>> '{queryDefinition,root}' as root, config #>> '{queryDefinition,savedViewId}' as "viewId"
         from "CustomReport" where "tenantId" = $1 and id = $2`,
      [schedule.tenantId, reportKey.slice("custom:".length)])
    : null;
  const parts = [schedule.userId, reportKey, saved?.content ?? null, schedule.queryDefinition ?? null, [...(schedule.recipients ?? [])].sort(), schedule.format, schedule.frequency, schedule.dayOfWeek ?? null, schedule.dayOfMonth ?? null];
  const keyOf = (value: unknown[]) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  if (!saved?.viewId) return { key: keyOf(parts), older: null };
  // The view decides which records go out. Only the conditions the report takes from it count, not its name or columns.
  const view = await queryOne<{ config: unknown; updatedAt: Date | string }>(
    `select config, "updatedAt" from "CustomReport" where "tenantId" = $1 and id = $2 and "chartType" = 'SAVED_VIEW'`, [schedule.tenantId, saved.viewId]);
  const taken = view && reportViewConditions(String(saved.root ?? ""), view.config);
  const content = taken && [taken.logic, taken.conditions.map(({ field, operator, value }) => [field, operator ?? null, value ?? null])];
  return { key: keyOf([...parts, content]), older: view && { key: keyOf(parts), viewChangedAt: new Date(view.updatedAt).getTime() } };
}

/**
 * Whether what was approved or asked about is what would be sent now. One kept with an older key stands for as
 * long as the view hasn't been changed since `at`, so no schedule asks again only because of a release.
 */
function stillStands(now: ApprovalFingerprint, kept: { key: string; at: string } | null | undefined): boolean {
  if (!kept) return false;
  return kept.key === now.key || (now.older !== null && kept.key === now.older.key && now.older.viewChangedAt <= new Date(kept.at).getTime());
}

const approvedStands = (now: ApprovalFingerprint, approval: FileApproval | null | undefined) => stillStands(now, approval?.approved);
/** The same for a file that waits for an admin; it was asked about at its run. */
export const waitingStands = (now: ApprovalFingerprint, waiting: FileApproval["waiting"]) => stillStands(now, waiting && { key: waiting.key, at: waiting.runAt });

/** The sensitive columns this schedule may send without asking again; none when it changed since. */
export function approvedColumns(schedule: ApprovableSchedule, now: ApprovalFingerprint): string[] {
  return approvedStands(now, schedule.fileApproval) ? schedule.fileApproval!.approved!.columns : [];
}

// An ask that no longer stands. Only one that nobody has decided is withdrawn; a file already being made is left alone.
async function withdrawRequest(tenantId: string, exportRequestId: string) {
  await execute(`update "ExportRequest" set status = 'CANCELLED', "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = '${PENDING}'`, [tenantId, exportRequestId]);
}

/** A run whose file needs approval: remember which file, replace the ask of an earlier run, and tell the admins the first time. */
export async function waitForApproval(schedule: ApprovableSchedule, input: { exportRequestId: string; fingerprint: ApprovalFingerprint; runAt: Date; reportName: string }) {
  const earlier = schedule.fileApproval?.waiting ?? null;
  await execute(`update "ReportSchedule" set "fileApproval" = $1 where "tenantId" = $2 and id = $3`,
    [JSON.stringify({ waiting: { exportRequestId: input.exportRequestId, key: input.fingerprint.key, runAt: input.runAt.toISOString() } } satisfies FileApproval), schedule.tenantId, schedule.id]);
  if (earlier) await withdrawRequest(schedule.tenantId, earlier.exportRequestId);
  if (waitingStands(input.fingerprint, earlier)) return;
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
  return { schedule, current: schedule.isActive === true && waitingStands(await approvalFingerprint(schedule), schedule.fileApproval?.waiting) };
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
  const now = await approvalFingerprint(schedule);
  const keepApproved = approvedStands(now, approval) ? approval.approved! : null;
  const keepWaiting = schedule.isActive !== false && waitingStands(now, approval.waiting) ? approval.waiting! : null;
  if (keepApproved === (approval.approved ?? null) && keepWaiting === (approval.waiting ?? null)) return;
  const kept: FileApproval = { ...(keepApproved ? { approved: keepApproved } : {}), ...(keepWaiting ? { waiting: keepWaiting } : {}) };
  // "Waiting for approval" goes with the ask it was about.
  await execute(`update "ReportSchedule" set "fileApproval" = $1, "lastStatus" = case when $4::boolean and "lastStatus" = 'WAITING_APPROVAL' then null else "lastStatus" end where "tenantId" = $2 and id = $3`,
    [Object.keys(kept).length ? JSON.stringify(kept) : null, schedule.tenantId, schedule.id, !keepWaiting]);
  if (approval.waiting && !keepWaiting) await withdrawRequest(schedule.tenantId, approval.waiting.exportRequestId);
  schedule.fileApproval = Object.keys(kept).length ? kept : null;
}

type Admin = { id: string; tenantId: string | null; isTenantAdmin?: boolean; isPlatformAdmin?: boolean };

function assertAdmin(user: Admin): asserts user is Admin & { tenantId: string } {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  if (!user.isTenantAdmin && !user.isPlatformAdmin) throw new Error("FORBIDDEN");
}

export type ApprovedSchedule = {
  id: string; reportKey: string; reportName: string | null; format: string; frequency: string; dayOfWeek: number | null; dayOfMonth: number | null;
  isActive: boolean; ownerName: string | null; columns: string[]; approvedByName: string | null; approvedAt: string;
};

/** For admins: the schedules whose files go out without asking, because one of them approved it. */
export async function listApprovedSchedules(user: Admin): Promise<ApprovedSchedule[]> {
  assertAdmin(user);
  const rows = await query<ApprovableSchedule & { reportName: string | null; ownerName: string | null; approvedByName: string | null }>(
    `select ${APPROVABLE.split(", ").map((column) => `s.${column}`).join(", ")}, report.name as "reportName",
            coalesce(nullif(owner.name, ''), owner.email) as "ownerName", coalesce(nullif(approver.name, ''), approver.email) as "approvedByName"
       from "ReportSchedule" s
       left join "User" owner on owner.id = s."userId"
       left join "User" approver on approver."tenantId" = s."tenantId" and approver.id = s."fileApproval" -> 'approved' ->> 'by'
       left join "CustomReport" report on report."tenantId" = s."tenantId" and s."reportKey" = 'custom:' || report.id
      where s."tenantId" = $1 and s."fileApproval" -> 'approved' ->> 'key' is not null
      order by s."fileApproval" -> 'approved' ->> 'at' desc`, [user.tenantId]);
  const list: ApprovedSchedule[] = [];
  for (const row of rows) {
    const approved = row.fileApproval!.approved!;
    // A saved report edited since then is asked about again anyway, so there is nothing left to take back.
    if (!approvedStands(await approvalFingerprint(row), row.fileApproval)) continue;
    list.push({
      id: row.id, reportKey: row.reportKey, reportName: row.reportName, format: row.format, frequency: row.frequency, dayOfWeek: row.dayOfWeek ?? null, dayOfMonth: row.dayOfMonth ?? null,
      isActive: row.isActive === true, ownerName: row.ownerName, columns: approved.columns, approvedByName: row.approvedByName, approvedAt: approved.at,
    });
  }
  return list;
}

/** An admin takes an approval back: the schedule stays on, and its next file waits for an admin again. */
export async function takeBackApproval(user: Admin, id: string) {
  assertAdmin(user);
  // A file approved a moment ago and still being made goes with it: without `waiting` nothing emails it.
  const before = await queryOne<{ id: string; userId: string; reportKey: string; approval: FileApproval }>(
    `update "ReportSchedule" s set "fileApproval" = null, "lastStatus" = case when s."lastStatus" = 'WAITING_APPROVAL' then null else s."lastStatus" end, "updatedAt" = now()
       from (select id, "fileApproval" as approval from "ReportSchedule" where "tenantId" = $1 and id = $2 for update) old
      where s."tenantId" = $1 and s.id = old.id and old.approval -> 'approved' ->> 'key' is not null
      returning s.id, s."userId", s."reportKey", old.approval`, [user.tenantId, id]);
  if (!before) throw new Error("APPROVAL_NOT_FOUND");
  await withdrawScheduleRequest(user.tenantId, before.approval);
  await writeAuditRow(user, {
    action: "UPDATE", entityType: "REPORT_SCHEDULE", entityId: id,
    before: { fileApproval: "APPROVED", columns: before.approval.approved?.columns ?? [] }, after: { fileApproval: "TAKEN_BACK", reportKey: before.reportKey },
  });
  if (before.userId !== user.id) {
    await createUserNotification({
      tenantId: user.tenantId, userId: before.userId, title: "A scheduled report needs approval again", category: "REPORTS",
      message: "An admin took back its approval, because its file has sensitive columns. The next file waits until an admin approves it. A link doesn't need approval.",
      data: { event: "REPORT_SCHEDULE_APPROVAL_TAKEN_BACK", scheduleId: id },
    }).catch(() => undefined);
  }
  return { id };
}

/** The ask of a schedule that no longer exists. */
export async function withdrawScheduleRequest(tenantId: string, approval: FileApproval | null | undefined) {
  if (approval?.waiting) await withdrawRequest(tenantId, approval.waiting.exportRequestId);
}
