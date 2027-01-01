import { query, queryOne } from "@/lib/db/query";
import { HELD_CONTACT_HREF } from "@/lib/entry-hold";
import { parsePhone } from "@/lib/phone";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { createUserNotification } from "@/lib/server/notifications";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { PortalError } from "@/lib/server/portals/errors";
import { checkRateLimit, giveBackRateLimit } from "@/lib/server/rate-limit";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// Codes by SMS and WhatsApp cost the workspace money, and some numbers earn somebody money with each message. So there
// is one budget for the whole workspace, whatever asked for the code, and only some countries get them. This file knows
// nothing of who sends: booking pages, forms and portals all use it.

/** The limits of a workspace's paid codes, SMS and WhatsApp together. The keys are those booking always had: one budget for all. */
export const paidCodeLimits = (tenantId: string) => [
  { key: `booking-code:paid-hour:${tenantId}`, limit: 60, windowSeconds: 3600 },
  { key: `booking-code:paid-day:${tenantId}`, limit: 300, windowSeconds: 86400 },
];

/** The workspace's admins hear once a day that the limit was reached. No number or address is in it. Never throws. */
async function tellAdmins(tenantId: string): Promise<void> {
  const told = { key: `paid-codes-told:${tenantId}`, limit: 1, windowSeconds: 86400 };
  if (!(await checkRateLimit(told)).allowed) return;
  logEvent("warn", "paid_codes_used_up", { tenantId });
  try {
    const [hour, day] = paidCodeLimits(tenantId), admins = await query<{ id: string }>(`select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and ${TENANT_ADMIN_ROLE_SQL} limit 20`, [tenantId]);
    for (const admin of admins) {
      await createUserNotification({
        tenantId, userId: admin.id, category: "SECURITY", title: "Codes by SMS and WhatsApp reached their limit",
        message: `Visitors of your forms, booking pages and portals asked for more codes by SMS and WhatsApp than the limit of ${hour.limit} an hour and ${day.limit} a day. Until that time is over, no more go out. Codes by email still work. If you didn't expect this many visitors, somebody may be asking for codes on purpose: offer codes by email only for a while.`,
        data: { type: "codes.paid-limit", href: HELD_CONTACT_HREF },
      }).catch(() => undefined);
    }
  } catch (error) {
    // The next one that is refused tries again.
    await giveBackRateLimit(told.key);
    logEvent("error", "paid_codes_alert_failed", { tenantId, error: errorDetail(error) });
  }
}
/**
 * Counts one code by SMS or WhatsApp, or refuses it and tells the admins. Every paid code goes through here, as the last
 * thing before it is made: what is refused for another reason uses nothing up. `orEmail`: the visitor can have it by email.
 */
export async function countPaidCode(tenantId: string, orEmail: boolean): Promise<void> {
  for (const limit of paidCodeLimits(tenantId)) {
    const { allowed, resetSeconds } = await checkRateLimit(limit);
    if (allowed) continue;
    await tellAdmins(tenantId);
    throw new PortalError(orEmail ? "We can't send any more codes by SMS or WhatsApp at the moment. Use your email address instead." : "We can't send any more codes by SMS or WhatsApp at the moment. Please try again later.", 429, { code: "TOO_MANY", extra: { retryAfter: resetSeconds } });
  }
}

const countryName = (code: string) => { try { return new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code; } catch { return code; } };
/** The workspace's own phone country, and those an admin added ("PublicEntrySettings"."codeCountries", empty to start with). */
export async function codeCountries(tenantId: string): Promise<string[]> {
  const own = await getTenantPhoneCountry(tenantId);
  const row = await queryOne<{ codeCountries: string[] | null }>(`select "codeCountries" from "PublicEntrySettings" where "tenantId" = $1`, [tenantId]);
  return [...new Set([own as string, ...(row?.codeCountries ?? [])])];
}
/** Null when a code may go to this number by SMS or WhatsApp, else one sentence that says why not. Every paid code asks this first. */
export async function codeCountryRefusal(tenantId: string, phone: string): Promise<string | null> {
  const allowed = await codeCountries(tenantId), country = parsePhone(phone).country;
  if (country && allowed.includes(country)) return null;
  const names = allowed.map(countryName), shown = names.length > 5 ? [...names.slice(0, 5), "some other countries"] : names;
  return `We can only send codes to phone numbers in ${shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0]}.`;
}
