import { query } from "@/lib/db/query";
import { canSeeReport } from "@/lib/report-access";
import { presentReport } from "@/lib/report-presentation";
import { getCurrentUserById } from "@/lib/repositories/auth-admin-postgres";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { getCallReportForTenant, NO_CALL_FILTERS } from "@/lib/server/reports/calls";
import type { ReportUser } from "@/lib/server/reports/calls/query";
import { recordAccessLevel } from "@/lib/server/record-scope";

// Reports by email (owner decisions, 23 Dec 2026): an email holds only what its reader may see. A
// schedule's file is made once, as the person who set it up, so for every report it can only go to
// them. A link can go to anyone: it opens with the reader's own access. The counsellor day summary
// is worked out again for each recipient.

export const DAY_SUMMARY = "counsellor_day_summary";

export class ReportScheduleError extends Error {
  constructor(public readonly userMessage: string) {
    super("CALL_REPORT_SCHEDULE_REFUSED");
  }
}

type Owner = ReportUser & { email?: string | null };

/** The person with this address in the workspace, if they are active and may open the report. */
async function reader(tenantId: string, email: string, reportKey: string): Promise<Owner | null> {
  const [found] = await query<{ id: string }>(`select id from "User" where "tenantId" = $1 and lower(email) = lower($2) and "deletedAt" is null and coalesce(status, 'ACTIVE') = 'ACTIVE' limit 1`, [tenantId, email]);
  const user = found ? ((await getCurrentUserById(found.id)) as Owner | null) : null;
  return user && user.tenantId === tenantId && canSeeReport(user, reportKey) ? user : null;
}

/** Refuses a schedule that would send someone figures they may not see: a file of any report to other people, or a daily summary to someone who can't open it. */
export async function assertScheduleRecipients(owner: Owner, schedule: { reportKey?: string | null; format?: string | null; recipients: string[] }, handingOver = false) {
  const reportKey = schedule.reportKey;
  if (!owner.tenantId) return;
  if ((schedule.format ?? "LINK") !== "LINK") {
    if (schedule.recipients.some((email) => email.toLowerCase() !== owner.email?.toLowerCase())) throw new ReportScheduleError(handingOver ? "A file holds what its new owner can see, so it can only be emailed to them. Remove the other addresses." : "A file holds what you can see, so it can only be emailed to you. Send a link instead: it opens with each person's own access.");
    return;
  }
  if (reportKey !== DAY_SUMMARY) return;
  const manager = recordAccessLevel(owner as any) !== "OWN" || !!owner.hasReports;
  if (!manager) throw new ReportScheduleError("Only a manager or an admin can turn on the daily summary email.");
  const readers = await Promise.all(schedule.recipients.map((email) => reader(owner.tenantId!, email, reportKey)));
  const refused = schedule.recipients.filter((_, index) => !readers[index]);
  if (refused.length) throw new ReportScheduleError(`The summary shows each person only their own team, so it goes to people with an account here who can open this report. Remove ${refused.join(", ")}.`);
}

/** One recipient's summary: the page's headline figures and a line for each of their people. */
export function daySummaryText(report: Record<string, any>, dates: string, link: string): string {
  const view = presentReport(DAY_SUMMARY, report);
  const count = (value: unknown, one: string, many = `${one}s`) => `${Number(value ?? 0).toLocaleString("en-IN")} ${Number(value) === 1 ? one : many}`;
  const people = (report.people as Array<Record<string, any>>).map((row) => `${row.person}: ${count(row.calls, "call")}, ${count(row.connected, "connected", "connected")}, ${count(row.dispositions, "disposition")}, ${count(row.missed, "follow-up", "follow-ups")} overdue`);
  return [
    `Counsellor day${dates}`,
    view.empty ? "Nobody made a call or logged a disposition." : view.figures.map((figure) => `${figure.label}: ${figure.value}${figure.hint ? ` (${figure.hint})` : ""}`).join("\n"),
    ...(people.length ? [people.join("\n")] : []),
    `Open the report: ${link}`,
  ].join("\n\n");
}

/** Emails every recipient their own summary. Returns the ones that couldn't be sent to. */
export async function sendDaySummaries(schedule: { id: string; tenantId: string; userId: string; recipients: string[] }, options: { subject: string; dates: string; link: string; period: { from: string; to: string } }): Promise<string[]> {
  const failures: string[] = [];
  for (const recipient of schedule.recipients) {
    try {
      const user = await reader(schedule.tenantId, recipient, DAY_SUMMARY);
      if (!user) throw new Error("RECIPIENT_NOT_ALLOWED");
      const report = await getCallReportForTenant(user, DAY_SUMMARY, { ...NO_CALL_FILTERS, ...options.period });
      await queueCommunicationForTenant(
        { id: schedule.userId, tenantId: schedule.tenantId },
        { channel: "EMAIL", recipient, subject: options.subject, body: daySummaryText(report, options.dates, options.link), sourceType: "REPORT_SCHEDULE", sourceId: schedule.id },
      );
    } catch {
      failures.push(recipient);
    }
  }
  return failures;
}
