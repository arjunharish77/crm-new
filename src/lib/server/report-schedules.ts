import * as pgReportSchedules from "@/lib/repositories/report-schedules-postgres";
import { redactForLog } from "@/lib/log-redaction";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import * as approvals from "@/lib/server/report-schedule-approvals";
import * as owners from "@/lib/server/report-schedule-owners";

type TenantUser = {
  id: string;
  tenantId: string | null;
  email?: string | null;
  isPlatformAdmin?: boolean;
};

type ScheduleInput = {
  reportKey?: string;
  queryDefinition?: Record<string, unknown> | null;
  recipients?: string[];
  format?: "LINK" | "CSV" | "PDF";
  frequency?: "DAILY" | "WEEKLY" | "MONTHLY";
  dayOfWeek?: number | null;
  dayOfMonth?: number | null;
  nextRunAt?: string | null;
  isActive?: boolean;
};

// Older schedules keep a copy of the saved report's definition. Its filters aren't for everyone who may
// schedule the report, and no screen needs them.
const withoutDefinition = <T>(schedule: T): T =>
  schedule && String((schedule as any).reportKey ?? "").startsWith("custom:") ? { ...schedule, queryDefinition: null } : schedule;

export async function listReportSchedulesForTenant(user: TenantUser) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  return (await pgReportSchedules.listReportSchedulesForTenant(user)).map(withoutDefinition);
}

export async function createReportScheduleForTenant(user: TenantUser, input: ScheduleInput) {
  return withoutDefinition(await pgReportSchedules.createReportScheduleForTenant(user, input));
}

export async function updateReportScheduleForTenant(user: TenantUser, id: string, input: ScheduleInput) {
  return withoutDefinition(await pgReportSchedules.updateReportScheduleForTenant(user, id, input));
}

export async function deleteReportScheduleForTenant(user: TenantUser, id: string) {
  return pgReportSchedules.deleteReportScheduleForTenant(user, id);
}

// The file of one scheduled report, for the person it was made for.
export async function getReportDeliveryInfo(user: TenantUser, deliveryId: string) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  return pgReportSchedules.getReportDeliveryInfo(user, deliveryId);
}

export async function getReportDeliveryDownload(user: TenantUser, deliveryId: string) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  return pgReportSchedules.getReportDeliveryDownload(user, deliveryId);
}

export async function listSchedulesWithoutOwner(user: TenantUser) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  return owners.listSchedulesWithoutOwner(user);
}

export async function handOverSchedule(user: TenantUser, id: string, input: { ownerId?: unknown; recipients?: unknown }) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  return owners.handOverSchedule(user, id, input);
}

export async function listApprovedSchedules(user: TenantUser) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  return approvals.listApprovedSchedules(user);
}

export async function takeBackApproval(user: TenantUser, id: string) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  return approvals.takeBackApproval(user, id);
}

export async function processDueReportSchedules(now = new Date()) {
  // First, so a person who has left gets nothing sent in their name. A failure here must not stop
  // everyone else's reports: the send itself also refuses an inactive owner.
  await owners.pauseSchedulesWithoutOwner(now).catch((error) => console.error("[report-schedules] pausing failed", redactForLog(error)));
  // Files an admin approved since the last run (report-schedule-approvals.ts).
  await pgReportSchedules.sendApprovedReportFiles(now).catch((error) => console.error("[report-schedules] sending approved files failed", redactForLog(error)));
  return pgReportSchedules.processDueReportSchedules(now);
}

export async function retryFailedReportSchedules(now = new Date()) {
  return pgReportSchedules.retryFailedReportSchedules(now);
}
