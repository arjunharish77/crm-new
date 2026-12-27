import { randomUUID } from "crypto";
import { execute, query, queryOne, queryAsSystem, queryOneAsSystem } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { designFilterSupport, designOf } from "@/lib/designed-report";
import { getCustomReportForTenant } from "@/lib/repositories/reports-dashboards-postgres";
import { assertFeatureEnabled, isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { inbuiltReportOption } from "@/lib/report-catalog";
import { scheduleFollowsDates } from "@/lib/report-filter-support";
import { formatTenantDate, getTenantTimeZone, zonedWallClockParts, zonedWallClockToUTC } from "@/lib/server/date-format";
import { scheduledPeriod } from "@/lib/server/reports/period";
import { assertScheduleRecipients, ReportScheduleError, DAY_SUMMARY, sendDaySummaries } from "@/lib/server/reports/calls/email";
import { createExportRequestForUser, processExportRequest } from "@/lib/server/exports";
import { isExportableReport, reportExportSheets } from "@/lib/server/report-export";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { readPrivateFile } from "@/lib/storage/file-storage";
import { reportFilePath } from "@/lib/report-file-path";
import { assertAccountActiveForDownload } from "@/lib/server/file-download-guards";
import { createAuditLog } from "@/lib/server/crm";
import { createUserNotification } from "@/lib/server/notifications";
import { approvalFingerprint, approvedColumns, endChangedApproval, waitForApproval, waitingStands, withdrawScheduleRequest, type FileApproval } from "@/lib/server/report-schedule-approvals";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { getActingUserById } from "@/lib/server/acting-user";
import { REPORT_ACCESS_DENIED, REPORT_ACCESS_MESSAGE, assertReportAccess } from "@/lib/server/reports/access";
import { REPORT_USES_HIDDEN_FIELD } from "@/lib/server/report-hidden-filters";

// The CRM's own address, for the links in report emails. They all lead to pages that ask for sign-in.
function getAppBaseUrl() {
  return (process.env.APP_URL || "http://localhost:3000").replace(/\/$/, "");
}

type TenantUser = {
  id: string;
  tenantId: string | null;
  email?: string | null;
  isPlatformAdmin?: boolean;
  isTenantAdmin?: boolean;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[];
};

// Owner decision Q4: only a report the person may open can be scheduled, and it is checked again
// for the schedule's owner each time it is sent, because their role may have changed since.
// Saved reports (custom:), email reports and campaign reports keep their own access rules, and so
// does a schedule that only carries a saved query.
/** A schedule for a report that isn't there would fail at every run; it is refused when it is made. */
function assertKnownReport(input: { reportKey?: string | null; queryDefinition?: unknown }) {
  const key = String(input.reportKey ?? "");
  if (input.queryDefinition || key.startsWith("custom:") || isExportableReport(key) || inbuiltReportOption(key)) return;
  throw new ReportScheduleError("There is no report with this key.");
}

export function assertScheduleAccess(user: TenantUser, schedule: { reportKey?: string | null; queryDefinition?: unknown }) {
  const reportKey = String(schedule.reportKey ?? "");
  if (/^(custom:|email_|comm_campaign_)/.test(reportKey)) return;
  if (schedule.queryDefinition && !isExportableReport(reportKey)) return;
  assertReportAccess(user, reportKey);
}

// The owner as they are now: role, permission templates, team and admin rights. Nothing is sent for
// someone whose account is switched off (report-schedule-owners.ts pauses their schedules).
async function loadScheduleOwner(schedule: { tenantId: string; userId: string }) {
  const owner = await getActingUserById(schedule.userId);
  const active = ((owner as any)?.status ?? "ACTIVE") === "ACTIVE" && !(owner as any)?.deletedAt;
  return owner && active && owner.tenantId === schedule.tenantId ? (owner as any) : null;
}

type ScheduleInput = {
  reportKey?: string;
  queryDefinition?: Record<string, unknown> | null;
  recipients?: string[];
  format?: "LINK" | "CSV" | "PDF" | "XLSX";
  frequency?: "DAILY" | "WEEKLY" | "MONTHLY";
  dayOfWeek?: number | null;
  dayOfMonth?: number | null;
  nextRunAt?: string | null;
  isActive?: boolean;
};

const SCHEDULE_COLUMNS =
  'id, "tenantId", "userId", "reportKey", "queryDefinition", recipients, format, frequency, "dayOfWeek", "dayOfMonth", "nextRunAt", "lastRunAt", "lastStatus", "isActive", "retryCount", "nextRetryAt", "createdAt", "updatedAt", "fileApproval"';

// Gap checklist Module 17, item 19 ("scheduled extracts" -- automatic retry of a failed report
// *generation*, mirroring the exact backoff ladder webhook-outbox.ts already uses for delivery
// retries). Errors that retrying can't fix (a governance gate, a config/schema mismatch) are
// excluded so a schedule doesn't burn its retry budget on something that will never succeed.
const REPORT_RETRY_BACKOFF_MINUTES = [1, 5, 30, 120, 720]; // 1m, 5m, 30m, 2h, 12h
const NON_RETRYABLE_ERRORS = new Set(["UNKNOWN_REPORT_KEY", REPORT_ACCESS_DENIED, REPORT_USES_HIDDEN_FIELD]);

function isRetryableGenerationError(error: string | null | undefined): boolean {
  if (!error) return true;
  if (NON_RETRYABLE_ERRORS.has(error)) return false;
  if (error.endsWith("_EXPORT_NOT_AVAILABLE")) return false;
  return true;
}

export async function listReportSchedulesForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  return query(
    `select ${SCHEDULE_COLUMNS}
     from "ReportSchedule"
     where "tenantId" = $1 and "userId" = $2
     order by "createdAt" desc`,
    [user.tenantId, user.id],
  );
}

export async function createReportScheduleForTenant(user: TenantUser, input: ScheduleInput) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  if (!input.reportKey) throw new Error("REPORT_KEY_REQUIRED");
  assertKnownReport(input);
  assertScheduleAccess(user, input);
  const recipients = normalizeRecipients(input.recipients, user.email);
  if (recipients.length === 0) throw new Error("RECIPIENTS_REQUIRED");
  await assertScheduleRecipients(user, { reportKey: input.reportKey, format: input.format, recipients });

  const now = new Date();
  const frequency = input.frequency ?? "WEEKLY";
  const nextRunAt = readNextRun(input.nextRunAt) ?? computeNextRun(frequency, input.dayOfWeek, input.dayOfMonth, now, await getTenantTimeZone(user.tenantId));
  const row = await queryOne(
    `insert into "ReportSchedule"
      (id, "tenantId", "userId", "reportKey", "queryDefinition", recipients, format, frequency, "dayOfWeek", "dayOfMonth", "nextRunAt", "isActive", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)
     returning ${SCHEDULE_COLUMNS}`,
    [
      randomUUID(),
      user.tenantId,
      user.id,
      input.reportKey,
      input.queryDefinition ?? null,
      recipients,
      input.format ?? "LINK",
      frequency,
      input.dayOfWeek ?? null,
      input.dayOfMonth ?? null,
      nextRunAt.toISOString(),
      input.isActive ?? true,
      now.toISOString(),
    ],
  );
  if (!row) throw new Error("REPORT_SCHEDULE_INSERT_FAILED");
  return row;
}

export async function updateReportScheduleForTenant(user: TenantUser, id: string, input: ScheduleInput) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  if (input.reportKey !== undefined || input.queryDefinition !== undefined || input.isActive === true || input.recipients !== undefined || input.format !== undefined) {
    const saved = await queryOne<{ reportKey: string; queryDefinition: unknown; recipients: string[] | null; format: string }>(
      `select "reportKey", "queryDefinition", recipients, format from "ReportSchedule" where "tenantId" = $1 and "userId" = $2 and id = $3`,
      [user.tenantId, user.id, id],
    );
    if (!saved) return null;
    assertScheduleAccess(user, {
      reportKey: input.reportKey ?? saved.reportKey,
      queryDefinition: input.queryDefinition === undefined ? saved.queryDefinition : input.queryDefinition,
    });
    await assertScheduleRecipients(user, {
      reportKey: input.reportKey ?? saved.reportKey,
      format: input.format ?? saved.format,
      recipients: input.recipients === undefined ? saved.recipients ?? [] : normalizeRecipients(input.recipients, user.email),
    });
  }
  if (input.reportKey !== undefined) assertKnownReport(input);
  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (input.reportKey !== undefined) patch.reportKey = input.reportKey;
  if (input.queryDefinition !== undefined) patch.queryDefinition = input.queryDefinition;
  if (input.recipients !== undefined) patch.recipients = normalizeRecipients(input.recipients, user.email);
  if (input.format !== undefined) patch.format = input.format;
  if (input.frequency !== undefined) patch.frequency = input.frequency;
  if (input.dayOfWeek !== undefined) patch.dayOfWeek = input.dayOfWeek;
  if (input.dayOfMonth !== undefined) patch.dayOfMonth = input.dayOfMonth;
  if (input.nextRunAt !== undefined) patch.nextRunAt = readNextRun(input.nextRunAt)?.toISOString() ?? null;
  if (input.isActive !== undefined) patch.isActive = input.isActive;

  const columns = Object.keys(patch);
  const values = columns.map((column) => patch[column]);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  const updated = await queryOne<any>(
    `update "ReportSchedule"
     set ${assignments}
     where "tenantId" = $${columns.length + 1} and "userId" = $${columns.length + 2} and id = $${columns.length + 3}
     returning ${SCHEDULE_COLUMNS}`,
    [...values, user.tenantId, user.id, id],
  );
  await endChangedApproval(updated);
  return updated;
}

export async function deleteReportScheduleForTenant(user: TenantUser, id: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  // Your own, or, for an admin, one whose owner is no longer active (report-schedule-owners.ts).
  const isAdmin = user.isTenantAdmin === true || user.isPlatformAdmin === true;
  const removed = await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const found = await tx.query<{ id: string; fileApproval: FileApproval | null }>(
      `select s.id, s."fileApproval" from "ReportSchedule" s join "User" owner on owner.id = s."userId"
       where s."tenantId" = $1 and s.id = $3
         and (s."userId" = $2 or ($4::boolean and (owner."deletedAt" is not null or coalesce(owner.status, 'ACTIVE') <> 'ACTIVE')))
       for update of s`,
      [user.tenantId, user.id, id, isAdmin],
    );
    if (!found.rows.length) return null;
    // Reports already emailed keep their record, and their download link until it expires.
    await tx.query('update "ReportEmailDelivery" set "scheduleId" = null where "tenantId" = $1 and "scheduleId" = $2', [user.tenantId, id]);
    await tx.query('delete from "ReportSchedule" where "tenantId" = $1 and id = $2', [user.tenantId, id]);
    return found.rows[0];
  });
  await withdrawScheduleRequest(user.tenantId, removed?.fileApproval);
}

// Retry state (retryCount/nextRetryAt) is separate from lastRunAt/nextRunAt -- a schedule's
// normal cadence keeps advancing regardless of a failure; retry is a sooner-than-cadence extra
// attempt layered on top, not a replacement for the normal run.
function nextRetryState(delivery: { status: string; error?: string | null }, previousRetryCount: number, now: Date) {
  if (delivery.status !== "FAILED" || !isRetryableGenerationError(delivery.error)) {
    return { retryCount: 0, nextRetryAt: null as string | null };
  }
  const nextCount = previousRetryCount + 1;
  if (nextCount > REPORT_RETRY_BACKOFF_MINUTES.length) {
    // Retries exhausted -- give up until the schedule's own next natural cadence instead.
    return { retryCount: 0, nextRetryAt: null as string | null };
  }
  const backoffMinutes = REPORT_RETRY_BACKOFF_MINUTES[nextCount - 1];
  return { retryCount: nextCount, nextRetryAt: new Date(now.getTime() + backoffMinutes * 60_000).toISOString() };
}

// The scheduled jobs below work on rows of every workspace; each row is handled as its own workspace.
const inWorkspace = <T>(tenantId: string, work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: null, roleId: null }, work);

// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job, discovers due
// schedules across every tenant at once.
export async function processDueReportSchedules(now = new Date()) {
  const schedules = await queryAsSystem<any>(
    `select ${SCHEDULE_COLUMNS}
     from "ReportSchedule"
     where "isActive" = true and "nextRunAt" <= $1
     order by "nextRunAt" asc
     limit 50`,
    [now.toISOString()],
  );

  const processed: Array<{ scheduleId: string; deliveryId: string | null; status: string }> = [];
  for (const schedule of schedules) {
    await inWorkspace(schedule.tenantId, async () => {
      // Round-2 plan B11: claim the run first by moving nextRunAt on, only if nobody else has, so
      // two workers can't both send it. The next run follows the schedule (counted from the run
      // that was due, not from "now"), skipping runs missed while the server was down.
      const nextRunAt = nextRunAfter(schedule, now, await getTenantTimeZone(schedule.tenantId));
      const claimed = await queryOneAsSystem<{ id: string }>(
        `update "ReportSchedule" set "nextRunAt" = $1 where id = $2 and "isActive" = true and "nextRunAt" <= $3 returning id`,
        [nextRunAt.toISOString(), schedule.id, now.toISOString()],
      );
      if (!claimed) return;
      const user = await loadScheduleOwner(schedule);
      if (!user) return;

      // A tenant that disabled Reports after this schedule was already created --
      // deactivate rather than keep firing a report a disabled tenant no longer has
      // access to.
      if (!(await isFeatureEnabledForTenant(schedule.tenantId, "advancedReporting"))) {
        await execute('update "ReportSchedule" set "isActive" = false, "updatedAt" = $1 where id = $2', [now.toISOString(), schedule.id]);
        return;
      }

      const delivery = await createDelivery(user, schedule, now);
      const retryState = nextRetryState(delivery, schedule.retryCount ?? 0, now);
      await execute(
        `update "ReportSchedule"
         set "lastRunAt" = $1, "lastStatus" = $2, "retryCount" = $3, "nextRetryAt" = $4, "updatedAt" = $1
         where id = $5`,
        [now.toISOString(), delivery.status, retryState.retryCount, retryState.nextRetryAt, schedule.id],
      );
      processed.push({ scheduleId: schedule.id, deliveryId: delivery.id, status: delivery.status });
    });
  }

  return { processed };
}

// Gap checklist Module 17, item 19 ("scheduled extracts" -- automatic retry of a failed report
// generation). Worker-invoked recurring job, separate from processDueReportSchedules -- it
// scans schedules with pending retry state (retryCount > 0, past nextRetryAt) rather than due
// schedules, and never touches lastRunAt/nextRunAt, so a retry attempt has zero effect on the
// schedule's normal cadence.
// WP07 (F04): BACKGROUND_JOB, disposition B -- same reasoning as processDueReportSchedules above.
export async function retryFailedReportSchedules(now = new Date()) {
  const schedules = await queryAsSystem<any>(
    `select ${SCHEDULE_COLUMNS}
     from "ReportSchedule"
     where "isActive" = true and "retryCount" > 0 and "nextRetryAt" <= $1
     order by "nextRetryAt" asc
     limit 25`,
    [now.toISOString()],
  );

  const retried: Array<{ scheduleId: string; deliveryId: string | null; status: string }> = [];
  for (const schedule of schedules) {
    await inWorkspace(schedule.tenantId, async () => {
      // Claimed the same way as a normal run (B11): only one worker retries it.
      const claimed = await queryOneAsSystem<{ id: string }>(
        `update "ReportSchedule" set "nextRetryAt" = null where id = $1 and "retryCount" > 0 and "nextRetryAt" <= $2 returning id`,
        [schedule.id, now.toISOString()],
      );
      if (!claimed) return;
      const user = await loadScheduleOwner(schedule);
      if (!user) return;

      if (!(await isFeatureEnabledForTenant(schedule.tenantId, "advancedReporting"))) {
        await execute('update "ReportSchedule" set "retryCount" = 0, "nextRetryAt" = null, "updatedAt" = $1 where id = $2', [now.toISOString(), schedule.id]);
        return;
      }

      // The same dates as the attempt that failed, even when the retry falls on the next day.
      const delivery = await createDelivery(user, schedule, now, schedule.lastRunAt ? new Date(schedule.lastRunAt) : now);
      const retryState = nextRetryState(delivery, schedule.retryCount, now);
      await execute(
        `update "ReportSchedule"
         set "lastStatus" = $1, "retryCount" = $2, "nextRetryAt" = $3, "updatedAt" = $4
         where id = $5`,
        [delivery.status, retryState.retryCount, retryState.nextRetryAt, now.toISOString(), schedule.id],
      );
      retried.push({ scheduleId: schedule.id, deliveryId: delivery.id, status: delivery.status });
    });
  }

  return { retried };
}

export function normalizeRecipients(recipients: string[] | undefined, fallbackEmail?: string | null) {
  const values = recipients?.length ? recipients : fallbackEmail ? [fallbackEmail] : [];
  return [...new Set(values.map((value) => value.trim().toLowerCase()).filter((value) => value.includes("@")))];
}

// The time a schedule was given for its next run, or null when none was given. One that can't be
// read is refused with words for the person: it used to end in a server error.
function readNextRun(value: unknown): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const at = typeof value === "string" || typeof value === "number" || value instanceof Date ? new Date(value) : new Date(NaN);
  if (Number.isNaN(at.getTime())) throw new ReportScheduleError("The time of the next run couldn't be read. Choose it again.");
  return at;
}

// The first run after `now`, counted from the run that was due. `timeZone` is the workspace's: the
// weekday and the day of the month are its own, like the dates the report covers.
export function nextRunAfter(schedule: { frequency: string; dayOfWeek?: number | null; dayOfMonth?: number | null; nextRunAt?: string | Date | null }, now: Date, timeZone = "UTC") {
  let next = computeNextRun(schedule.frequency, schedule.dayOfWeek, schedule.dayOfMonth, schedule.nextRunAt ? new Date(schedule.nextRunAt) : now, timeZone);
  for (let guard = 0; next <= now && guard < 1000; guard += 1) {
    next = computeNextRun(schedule.frequency, schedule.dayOfWeek, schedule.dayOfMonth, next, timeZone);
  }
  return next <= now ? computeNextRun(schedule.frequency, schedule.dayOfWeek, schedule.dayOfMonth, now, timeZone) : next;
}

// The next day, the next chosen weekday or the chosen day of next month, at the same time on the
// workspace's clock. Counted in the workspace's days: in UTC, a schedule that runs before 05:30 in
// India fell on the weekday before the one that was chosen.
export function computeNextRun(frequency: string, dayOfWeek?: number | null, dayOfMonth?: number | null, from = new Date(), timeZone = "UTC") {
  const clock = zonedWallClockParts(from, timeZone);
  const day = new Date(Date.UTC(clock.year, clock.month - 1, clock.day));
  if (frequency === "DAILY") day.setUTCDate(day.getUTCDate() + 1);
  else if (frequency === "MONTHLY") {
    // The day is set before the month, so the 31st doesn't skip a shorter month.
    day.setUTCDate(Math.min(Math.max(dayOfMonth ?? clock.day, 1), 28));
    day.setUTCMonth(day.getUTCMonth() + 1);
  } else {
    const targetDay = Math.min(Math.max(dayOfWeek ?? clock.dayOfWeek, 0), 6);
    day.setUTCDate(day.getUTCDate() + (((targetDay - clock.dayOfWeek + 7) % 7) || 7));
  }
  return zonedWallClockToUTC(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), clock.hour, clock.minute, timeZone);
}

async function renderScheduledReport(user: TenantUser & { role?: any }, reportKey: string, queryDefinition?: Record<string, unknown> | null) {
  const runs = async (definition: any) => {
    const { executeReportQueryForTenant } = await import("@/lib/server/reporting-query");
    return executeReportQueryForTenant(user, definition);
  };
  const canRun = (definition: any) => !!definition?.root && Array.isArray(definition.fields);
  if (canRun(queryDefinition)) return runs(queryDefinition);

  if (reportKey.startsWith("custom:")) {
    // That its owner can still open it, and, from the report builder, that it still works. The page shows the rest.
    const report = await getCustomReportForTenant(user, reportKey.slice("custom:".length));
    if (!report) throw new Error("CUSTOM_REPORT_NOT_FOUND");
    return canRun(report.config?.queryDefinition) ? runs(report.config.queryDefinition) : null;
  }

  // Opens the report for one day, as its own screen and file do: enough to show that it still
  // exists and that its owner can open it, without working out the whole report.
  if (!isExportableReport(reportKey)) throw new Error("UNKNOWN_REPORT_KEY");
  const day = new Date().toISOString().slice(0, 10);
  return reportExportSheets(user as any, reportKey, { from: day, to: day }, "UTC", "data");
}

// The name people know the report by, and whether what is sent goes by dates: known for the
// inbuilt reports, read from its record for a saved one.
async function scheduledReport(schedule: { tenantId: string; reportKey?: string | null }): Promise<{ name: string; followsDates: boolean }> {
  const key = String(schedule.reportKey ?? "");
  if (!key.startsWith("custom:")) return { name: inbuiltReportOption(key)?.label ?? "Report", followsDates: scheduleFollowsDates(key) };
  const saved = await queryOne<{ name: string; config: unknown }>(`select name, config from "CustomReport" where "tenantId" = $1 and id = $2`, [schedule.tenantId, key.slice("custom:".length)]);
  const design = designOf(saved?.config);
  return { name: saved?.name || "Saved report", followsDates: !!design && designFilterSupport(design).dates };
}

const EMAILS_NOT_QUEUED = "EMAILS_NOT_QUEUED";

// A delivery is saved as failed before its emails are queued and becomes SENT once one is, so a run
// that stops here, or can't queue any of them, is a failed run that is tried again.
async function settleDelivery(delivery: { id: string }, schedule: any, details: Record<string, unknown>, failedRecipients: string[], now: Date) {
  const sent = !failedRecipients.length || failedRecipients.length < (schedule.recipients ?? []).length;
  const [status, error] = sent ? ["SENT", null] : ["FAILED", EMAILS_NOT_QUEUED];
  await execute(`update "ReportEmailDelivery" set body = $1, status = $3, error = $4, "sentAt" = $5 where id = $2`, [{ ...details, failedRecipients }, delivery.id, status, error, sent ? now.toISOString() : null]);
  return { id: delivery.id as string | null, status: status as string, error: error as string | null };
}

// Never PENDING: the schedule queues its own emails right after this. The communications worker takes
// PENDING rows and emails their stored details as they are, so every scheduled report went out a second
// time as raw data (found 25 Dec 2026).
async function insertDelivery(schedule: any, input: { subject: string; body: Record<string, unknown>; status: "FAILED"; error?: string | null; exportRequestId?: string | null }, now: Date) {
  const row = await queryOne<{ id: string; status: string; error: string | null }>(
    `insert into "ReportEmailDelivery"
      (id, "tenantId", "scheduleId", "reportKey", recipients, subject, body, format, status, error, "exportRequestId", "createdAt", "sentAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, null)
     returning id, status, error`,
    [
      randomUUID(),
      schedule.tenantId,
      schedule.id,
      schedule.reportKey,
      schedule.recipients,
      input.subject,
      input.body,
      schedule.format,
      input.status,
      input.error ?? null,
      input.exportRequestId ?? null,
      now.toISOString(),
    ],
  );
  if (!row) throw new Error("REPORT_DELIVERY_INSERT_FAILED");
  return row;
}

// Queues one real EMAIL per recipient through the existing communications outbox
// (queueCommunicationForTenant) -- the same pipe every other outbound email in this app goes
// through, so suppression/consent/throttle checks apply here too, and actual SMTP dispatch,
// retry-with-backoff, and failure tracking come from processCommunicationOutbox unchanged
// rather than a second retry mechanism built just for this. A failure queueing for one
// recipient doesn't block the others.
async function queueDeliveryEmails(schedule: any, subject: string, body: string) {
  const failures: string[] = [];
  for (const recipient of schedule.recipients as string[]) {
    try {
      await queueCommunicationForTenant(
        { id: schedule.userId, tenantId: schedule.tenantId },
        { channel: "EMAIL", recipient, subject, body, sourceType: "REPORT_SCHEDULE", sourceId: schedule.id },
      );
    } catch {
      failures.push(recipient);
    }
  }
  return failures;
}

// What an email says about one run: the report's name and the dates it covers.
async function runLabels(schedule: any, sentAt: Date) {
  const { name, followsDates } = await scheduledReport(schedule);
  // Owner decision, 23 Dec 2026: the dates follow how often it is sent. Reports made in the
  // report builder keep their own filters, and a few reports have no dates to choose.
  const period = followsDates ? scheduledPeriod(schedule.frequency, sentAt, await getTenantTimeZone(schedule.tenantId)) : null;
  const dates = !period ? "" : period.from === period.to ? ` for ${formatTenantDate(period.from, "UTC")}` : ` for ${formatTenantDate(period.from, "UTC")} to ${formatTenantDate(period.to, "UTC")}`;
  return { name, period, dates, subject: `Your scheduled report: ${name}` };
}

// Emails the finished file of one run.
async function sendScheduleFile(schedule: any, exportRequest: { id: string; expiresAt?: unknown }, labels: { name: string; dates: string; subject: string }, now: Date) {
  const { name, dates, subject } = labels;
  const delivery = await insertDelivery(schedule, { subject, body: {}, status: "FAILED", error: EMAILS_NOT_QUEUED, exportRequestId: exportRequest.id }, now);
  // A page that asks for sign-in, so a forwarded email gives nobody the file (owner, 24 Dec 2026: "A").
  const downloadUrl = `${getAppBaseUrl()}${reportFilePath(delivery.id)}`;
  const expiryNote = exportRequest.expiresAt ? ` The file is kept until ${new Date(exportRequest.expiresAt as string).toDateString()}.` : "";
  const failedRecipients = await queueDeliveryEmails(schedule, subject, `Your scheduled report "${name}"${dates} is ready. Sign in to download it: ${downloadUrl}${expiryNote}`);
  return settleDelivery(delivery, schedule, { downloadUrl }, failedRecipients, now);
}

// Files that waited for an admin (report-schedule-approvals.ts): once approved and made, the file is
// emailed; when it couldn't be made, the schedule tries again like any failed run. Runs before the due
// schedules. Nothing is sent for a schedule that was changed or paused, or whose owner left, meanwhile.
export async function sendApprovedReportFiles(now = new Date()) {
  const rows = await queryAsSystem<any>(
    `select ${SCHEDULE_COLUMNS.split(", ").map((column) => `s.${column}`).join(", ")}, e.id as "exportId", e.status as "exportStatus", e.error as "exportError", e."expiresAt" as "exportExpiresAt"
       from "ReportSchedule" s left join "ExportRequest" e on e."tenantId" = s."tenantId" and e.id = s."fileApproval" -> 'waiting' ->> 'exportRequestId'
      where s."fileApproval" -> 'waiting' is not null and (e.id is null or e.status not in ('PENDING_APPROVAL', 'QUEUED', 'RUNNING'))
      order by s."updatedAt" limit 50`,
  );
  const settled: Array<{ scheduleId: string; status: string | null }> = [];
  for (const row of rows) {
    const { exportId, exportStatus, exportError, exportExpiresAt, ...schedule } = row;
    const waiting = schedule.fileApproval.waiting as NonNullable<FileApproval["waiting"]>;
    // Claimed first, so two workers can't both send it.
    const claimed = await queryOneAsSystem<{ id: string }>(
      `update "ReportSchedule" set "fileApproval" = nullif("fileApproval" - 'waiting', '{}'::jsonb) where id = $1 and "fileApproval" -> 'waiting' ->> 'exportRequestId' = $2 returning id`,
      [schedule.id, waiting.exportRequestId],
    );
    if (!claimed) continue;
    const status = await runWithTenantContext({ tenantId: schedule.tenantId, userId: null, roleId: null }, async () => {
      const stands = schedule.isActive && !!(await loadScheduleOwner(schedule)) && (await isFeatureEnabledForTenant(schedule.tenantId, "advancedReporting")) && waitingStands(await approvalFingerprint(schedule), waiting);
      if (!stands) {
        await execute(`update "ReportSchedule" set "lastStatus" = null where id = $1 and "lastStatus" = 'WAITING_APPROVAL'`, [schedule.id]);
        return null;
      }
      const labels = await runLabels(schedule, new Date(waiting.runAt));
      const sent = exportStatus === "COMPLETED"
        ? await sendScheduleFile(schedule, { id: exportId, expiresAt: exportExpiresAt }, labels, now)
        : await insertDelivery(schedule, { subject: labels.subject, body: {}, status: "FAILED", error: exportError || "Export did not complete", exportRequestId: exportId ?? null }, now);
      const retry = nextRetryState(sent, schedule.retryCount ?? 0, now);
      await execute(`update "ReportSchedule" set "lastStatus" = $1, "retryCount" = $2, "nextRetryAt" = $3, "updatedAt" = $4 where id = $5`, [sent.status, retry.retryCount, retry.nextRetryAt, now.toISOString(), schedule.id]);
      return sent.status;
    });
    settled.push({ scheduleId: schedule.id, status });
  }
  return { settled };
}

async function createDelivery(user: TenantUser, schedule: any, now: Date, sentAt = now): Promise<{ id: string | null; status: string; error?: string | null }> {
  const { name, period, dates, subject } = await runLabels(schedule, sentAt);

  try {
    assertScheduleAccess(user, schedule);
  } catch {
    return insertDelivery(schedule, { subject, body: { note: REPORT_ACCESS_MESSAGE }, status: "FAILED", error: REPORT_ACCESS_DENIED }, now);
  }
  // A file may only go to its owner. One set up before that rule (23 Dec 2026), or whose owner's
  // address changed, is paused and its owner told once, with the way to put it right.
  try {
    if (schedule.format !== "LINK") await assertScheduleRecipients(user, { ...schedule, recipients: schedule.recipients ?? [] });
  } catch (error) {
    if (!(error instanceof ReportScheduleError)) throw error;
    await execute(`update "ReportSchedule" set "isActive" = false, "updatedAt" = $1 where id = $2`, [now.toISOString(), schedule.id]);
    await createUserNotification({
      tenantId: schedule.tenantId, userId: schedule.userId, title: "A scheduled report was paused", category: "REPORTS", data: { event: "REPORT_SCHEDULES_PAUSED", count: 1 },
      message: `"${name}" is sent as a file to other people. A file holds what you can see, so it can only go to you. Switch it to a link to keep sending it to them.`,
    }).catch(() => undefined);
    return insertDelivery(schedule, { subject, body: { note: error.userMessage }, status: "FAILED", error: REPORT_ACCESS_DENIED }, now);
  }

  if (schedule.format === "CSV" || schedule.format === "XLSX" || schedule.format === "PDF") {
    const customId = String(schedule.reportKey ?? "").startsWith("custom:") ? String(schedule.reportKey).slice("custom:".length) : null;
    if (!customId && !isExportableReport(schedule.reportKey)) {
      return insertDelivery(
        schedule,
        { subject, body: { note: `${schedule.format} export isn't available for this report yet.` }, status: "FAILED", error: `${schedule.format}_EXPORT_NOT_AVAILABLE` },
        now,
      );
    }
    let exportRequest;
    const fingerprint = await approvalFingerprint(schedule);
    const approved = approvedColumns(schedule, fingerprint);
    try {
      exportRequest = await createExportRequestForUser(user, {
        moduleName: "REPORTS",
        filters: customId ? { reportKind: "CUSTOM", customReportId: customId, ...(period ? { reportFilters: period } : {}) } : { reportKind: "INBUILT", reportKey: schedule.reportKey, ...(period ? { reportFilters: period } : {}) },
        exportType: schedule.format,
      }, ...(approved.length ? [{ scheduleId: schedule.id, columns: approved }] : []));
      if (exportRequest?.status === "QUEUED") exportRequest = await processExportRequest(exportRequest.id);
    } catch (error) {
      return insertDelivery(
        schedule,
        { subject, body: {}, status: "FAILED", error: error instanceof Error ? error.message : "Export failed" },
        now,
      );
    }
    // Not a failure: sendApprovedReportFiles emails it once an admin has approved it.
    if (exportRequest?.status === "PENDING_APPROVAL") {
      await waitForApproval(schedule, { exportRequestId: exportRequest.id, fingerprint, runAt: sentAt, reportName: name });
      return { id: null, status: "WAITING_APPROVAL", error: null };
    }
    if (exportRequest?.status !== "COMPLETED") {
      return insertDelivery(
        schedule,
        { subject, body: {}, status: "FAILED", error: exportRequest?.error || "Export did not complete", exportRequestId: exportRequest?.id ?? null },
        now,
      );
    }

    return sendScheduleFile(schedule, exportRequest as any, { name, dates, subject }, now);
  }

  // LINK format: no file to generate -- just a link back into the live, permissioned report
  // view, validated by actually resolving the report first so a stale/renamed reportKey
  // surfaces as a real delivery failure instead of emailing a dead link.
  try {
    await renderScheduledReport(user, schedule.reportKey, schedule.queryDefinition);
  } catch (error) {
    return insertDelivery(
      schedule,
      { subject, body: {}, status: "FAILED", error: error instanceof Error ? error.message : "Failed to render report" },
      now,
    );
  }
  const delivery = await insertDelivery(schedule, { subject, body: {}, status: "FAILED", error: EMAILS_NOT_QUEUED }, now);
  // Custom reports open through the same ?reportId= deep link the app already uses; built-in
  // reports through ?report=<key>, which opens and runs that report (UI/UX plan B11).
  const reportKey = String(schedule.reportKey ?? "");
  const viewUrl = reportKey.startsWith("custom:")
    ? `${getAppBaseUrl()}/dashboard/reports/custom/${encodeURIComponent(reportKey.slice("custom:".length))}${period ? `?${new URLSearchParams(period)}` : ""}`
    : `${getAppBaseUrl()}/dashboard/reports/standard/${encodeURIComponent(reportKey)}${period ? `?${new URLSearchParams(period)}` : ""}`;
  const body = `Your scheduled report "${name}"${dates} is ready to view: ${viewUrl}`;
  // The counsellor day summary carries figures, worked out for each recipient on their own.
  const failedRecipients = reportKey === DAY_SUMMARY && period
    ? await sendDaySummaries(schedule, { subject, dates, link: viewUrl, period })
    : await queueDeliveryEmails(schedule, subject, body);
  return settleDelivery(delivery, schedule, { viewUrl }, failedRecipients, now);
}

// The file of one scheduled report (src/app/api/reports/deliveries/[deliveryId]). Owner decision,
// 24 Dec 2026 ("A"): only for the person whose access made it, signed in. That is the requester of the
// export, not the schedule's owner today: a schedule handed to someone else doesn't hand over old files.
async function deliveryFileFor(user: TenantUser, deliveryId: string) {
  if (!user.tenantId) throw new Error("REPORT_DELIVERY_NOT_FOUND");
  await assertAccountActiveForDownload(user);
  const row = await queryOne<{
    id: string;
    reportKey: string;
    exportRequestId: string | null;
    exportStatus: string | null;
    expiresAt: string | null;
    storageKey: string | null;
    originalFilename: string | null;
    contentType: string | null;
  }>(
    `select d.id, d."reportKey", d."exportRequestId", er.status as "exportStatus", er."expiresAt", fo."storageKey", fo."originalFilename", fo."contentType"
     from "ReportEmailDelivery" d
     left join "ReportSchedule" s on s.id = d."scheduleId" -- null once the schedule is deleted
     left join "ExportRequest" er on er.id = d."exportRequestId"
     left join "FileObject" fo on fo.id = er."fileObjectId"
     where d.id = $1 and d."tenantId" = $2 and coalesce(er."userId", s."userId") = $3
     limit 1`,
    [deliveryId, user.tenantId, user.id],
  );
  if (!row) throw new Error("REPORT_DELIVERY_NOT_FOUND");
  if (!row.exportRequestId) throw new Error("REPORT_DELIVERY_HAS_NO_FILE");
  if (row.exportStatus === "EXPIRED" || (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now())) throw new Error("REPORT_DELIVERY_EXPIRED");
  if (row.exportStatus !== "COMPLETED" || !row.storageKey) throw new Error("REPORT_DELIVERY_NOT_READY");
  return { ...row, storageKey: row.storageKey, filename: row.originalFilename || `report-${deliveryId}.csv` };
}

export async function getReportDeliveryInfo(user: TenantUser, deliveryId: string) {
  const file = await deliveryFileFor(user, deliveryId);
  return { name: (await scheduledReport({ tenantId: user.tenantId!, reportKey: file.reportKey })).name, filename: file.filename, expiresAt: file.expiresAt };
}

export async function getReportDeliveryDownload(user: TenantUser, deliveryId: string) {
  const file = await deliveryFileFor(user, deliveryId);
  const buffer = await readPrivateFile(file.storageKey);
  await createAuditLog(user as any, "DOWNLOAD", "REPORT_EMAIL_DELIVERY", deliveryId, null, { filename: file.originalFilename }, null).catch(() => undefined);
  return { filename: file.filename, contentType: file.contentType || "text/csv; charset=utf-8", buffer };
}
