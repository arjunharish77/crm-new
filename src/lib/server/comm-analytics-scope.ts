import type { Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";

// Communications P3 WP-3L: one workspace's transaction for system work (tracking endpoints and analytics
// jobs). With ENFORCE_TENANT_RLS=true it runs on the restricted runtime login with app.tenant_id set, so
// row security confines every statement to that workspace; otherwise on the app login with the same
// settings (every query also carries an explicit tenant predicate). It never borrows a person.
export function analyticsTenantScope<T>(tenantId: string, work: (tx: Queryable) => Promise<T>): Promise<T> {
  return runWithTenantContext({ tenantId, userId: null, roleId: null, requestId: getTenantContext()?.requestId ?? null }, () =>
    withTransaction({ id: "", tenantId, roleId: null }, async (tx) => {
      await tx.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true), set_config('app.role_id', '', true)", [tenantId]);
      return work(tx);
    }));
}

/** The UTC hour a message's cohort bucket starts at. */
export function cohortHour(at: Date): Date {
  const hour = new Date(at.getTime());
  hour.setUTCMinutes(0, 0, 0);
  return hour;
}

const localDateFormats = new Map<string, Intl.DateTimeFormat>();
function localDate(at: number, timeZone: string): string {
  let format = localDateFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    localDateFormats.set(timeZone, format);
  }
  return format.format(new Date(at));
}

/**
 * Every workspace-local date (YYYY-MM-DD, ascending) that the UTC hour starting at `hourStart` overlaps.
 * Final-gate R1: an hour is not always inside one local day. In a half-hour zone (Asia/Kolkata, +05:30) the
 * 18:00–19:00 UTC hour is 23:30–00:30 local, so its second half belongs to the next day; quarter-hour zones
 * (Asia/Kathmandu, +05:45) and DST transitions at local midnight do the same. Sampled every 15 minutes
 * (every real UTC offset is a multiple of 15 minutes, which also catches a clock that steps back across
 * midnight) plus the hour's last millisecond. A day it overlaps is never missed; at most two are returned.
 */
export function localDaysOverlappingHour(hourStart: Date, timeZone: string): string[] {
  const start = cohortHour(hourStart).getTime();
  const samples = [0, 15, 30, 45].map((minutes) => start + minutes * 60_000);
  samples.push(start + 3_600_000 - 1);
  return [...new Set(samples.map((at) => localDate(at, timeZone)))].sort();
}
