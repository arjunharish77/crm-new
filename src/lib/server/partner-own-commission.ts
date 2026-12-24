import { query } from "@/lib/db/query";
import type { TenantUser } from "@/lib/server/crm";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { canCurrentUserAccessPayoutModule } from "@/lib/server/payouts";

// The figures behind a partner's own "My commission" and "My payouts" widgets. Partners can't open
// any built-in report (report-access.ts); this reads only rows that belong to the signed-in partner,
// under the same rule as their own payouts page.

export function isPartnerLogin(user: TenantUser) {
  const permissions = typeof user.role === "object" && user.role ? user.role.permissions : null;
  return Boolean((user as { isPartner?: boolean }).isPartner || permissions?.isPartnerRole);
}

export async function getOwnCommissionSummary(user: TenantUser) {
  if (!user.tenantId || !isPartnerLogin(user)) throw new AccessDeniedError("Only partners have commission of their own.");
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  if (!(await canCurrentUserAccessPayoutModule(user))) throw new AccessDeniedError("Payouts aren't available to you. Ask an admin if you need them.");
  const own = [user.tenantId, user.id];
  const [ledger, payouts, invoices, cycles, profiles] = await Promise.all([
    query<any>(`select id, "partnerId", "entryType", "commissionAmount", "createdAt" from "CommissionLedger" where "tenantId" = $1 and "partnerId" = $2`, own),
    query<any>(`select id, "partnerId", "totalCommissionAmount", status, "payoutCycleId", "invoiceId", "createdAt" from "Payout" where "tenantId" = $1 and "partnerId" = $2`, own),
    query<any>(`select id, "partnerId", "payoutId", "totalAmount", "invoiceDate", "invoiceNumber" from "PartnerInvoice" where "tenantId" = $1 and "partnerId" = $2`, own),
    query<any>(`select id, "cycleLabel", "startDate", "endDate", status from "PayoutCycle" where "tenantId" = $1 order by "startDate" desc limit 5`, [user.tenantId]),
    query<any>(`select id, "userId", "legalBusinessName", status from "PartnerProfile" where "tenantId" = $1 and "userId" = $2`, own),
  ]);
  const { calculateCommissionPayoutSummaryReport } = await import("@/lib/server/inbuilt-reports");
  const partners = profiles.map((profile) => ({ ...profile, user: { id: user.id, name: user.name, email: user.email } }));
  return calculateCommissionPayoutSummaryReport(ledger, payouts, invoices, cycles, partners, true, new Date());
}
