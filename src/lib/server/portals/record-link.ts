import { queryOne } from "@/lib/db/query";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { PORTALS_MODULE_KEY } from "@/lib/module-availability";
import { mayUsePortals, submissionScopeSql, type PortalUser } from "./access";

export type PortalRecordLink = { number: number; portalName: string; href: string };
/** What was sent in on a portal behind an application or an opportunity; null for people who may not open it. */
export async function portalLinkOf(user: PortalUser & { tenantId?: string | null }, record: { applicationId: string } | { opportunityId: string }): Promise<PortalRecordLink | null> {
  if (!user.tenantId || !mayUsePortals(user, "read") || !(await isModuleEnabledForTenant(user.tenantId, PORTALS_MODULE_KEY))) return null;
  const [column, id] = "applicationId" in record ? ["applicationId", record.applicationId] : ["opportunityId", record.opportunityId];
  const values: unknown[] = [user.tenantId, id], scope = submissionScopeSql(user, values);
  const row = await queryOne<{ id: string; number: number; name: string }>(`select s.id, s.number, p.name from "PortalSubmission" s join "Portal" p on p."tenantId" = s."tenantId" and p.id = s."portalId" where s."tenantId" = $1 and s."${column}" = $2 and not s."isTest" and ${scope} order by s."createdAt" desc limit 1`, values);
  return row ? { number: row.number, portalName: row.name, href: `/dashboard/portals?tab=submissions&submission=${encodeURIComponent(row.id)}` } : null;
}
