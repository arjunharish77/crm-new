import { archiveItemForTenant } from "@/lib/server/archive-items";
import { assertFeatureEnabled, isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { randomUUID } from "crypto";
import { createAuditLog, automationConditionMatches } from "@/lib/server/crm";
import { conditionTimeZone } from "@/lib/server/date-format";
import { getPayoutVisiblePartnerUserIds } from "@/lib/server/partner-access";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";

type TenantUser = {
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
};

export type CommissionRuleInput = {
  name: string;
  partnerId?: string | null;
  opportunityTypeId?: string | null;
  conditions?: Record<string, unknown>;
  ruleType: "FLAT" | "PERCENTAGE";
  value: number;
  priority?: number;
  isActive?: boolean;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
};

const UPDATABLE_FIELDS = [
  "name",
  "partnerId",
  "opportunityTypeId",
  "conditions",
  "ruleType",
  "value",
  "priority",
  "isActive",
  "effectiveFrom",
  "effectiveTo",
] as const;

export async function listCommissionRulesForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  return query<any>(
    `select id, "tenantId", name, "partnerId", "opportunityTypeId", conditions, "ruleType", value, priority,
            "isActive", "effectiveFrom", "effectiveTo", "createdAt", "updatedAt"
     from "CommissionRule"
     where "tenantId" = $1 and "deletedAt" is null
     order by priority desc, "createdAt" desc`,
    [user.tenantId],
  );
}

export async function createCommissionRuleForTenant(user: TenantUser, input: CommissionRuleInput) {
  if (!user.tenantId) {
    throw new Error("TENANT_CONTEXT_REQUIRED");
  }
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  const now = new Date().toISOString();
  const data = await queryOne<any>(
    `insert into "CommissionRule"
      (id, "tenantId", name, "partnerId", "opportunityTypeId", conditions, "ruleType", value,
       priority, "isActive", "effectiveFrom", "effectiveTo", "createdBy", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)
     returning id, "tenantId", name, "partnerId", "opportunityTypeId", conditions, "ruleType", value,
               priority, "isActive", "effectiveFrom", "effectiveTo", "createdAt", "updatedAt"`,
    [
      randomUUID(),
      user.tenantId,
      input.name,
      input.partnerId || null,
      input.opportunityTypeId || null,
      input.conditions ?? {},
      input.ruleType,
      input.value,
      input.priority ?? 0,
      input.isActive ?? true,
      input.effectiveFrom || null,
      input.effectiveTo || null,
      user.id,
      now,
    ],
  );
  if (!data) throw new Error("COMMISSION_RULE_INSERT_FAILED");
  await createAuditLog(user as any, "CREATE", "COMMISSION_RULE", data.id, null, data, null);
  return data;
}

export async function updateCommissionRuleForTenant(
  user: TenantUser,
  id: string,
  input: Partial<CommissionRuleInput>
) {
  if (!user.tenantId) {
    throw new Error("TENANT_CONTEXT_REQUIRED");
  }
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  const existing = await queryOne<any>(
    `select id, "tenantId", name, "partnerId", "opportunityTypeId", conditions, "ruleType", value, priority,
            "isActive", "effectiveFrom", "effectiveTo", "createdAt", "updatedAt"
     from "CommissionRule"
     where "tenantId" = $1 and id = $2 and "deletedAt" is null
     limit 1`,
    [user.tenantId, id],
  );
  if (!existing) return null;

  const updatePayload: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  for (const key of UPDATABLE_FIELDS) {
    if (input[key] !== undefined) {
      updatePayload[key] = input[key];
    }
  }

  const columns = Object.keys(updatePayload);
  const values = columns.map((column) => updatePayload[column]);
  const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
  const data = await queryOne<any>(
    `update "CommissionRule"
     set ${assignments}
     where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} and "deletedAt" is null
     returning id, "tenantId", name, "partnerId", "opportunityTypeId", conditions, "ruleType", value,
               priority, "isActive", "effectiveFrom", "effectiveTo", "createdAt", "updatedAt"`,
    [...values, user.tenantId, id],
  );
  if (!data) return null;
  await createAuditLog(user as any, "UPDATE", "COMMISSION_RULE", data.id, existing, data, null);
  return data;
}

export async function deleteCommissionRuleForTenant(user: TenantUser, id: string) {
  if (!user.tenantId) {
    throw new Error("TENANT_CONTEXT_REQUIRED");
  }
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  const existing = await queryOne<any>(
    `select id, "tenantId", name, "partnerId", "opportunityTypeId", conditions, "ruleType", value, priority,
            "isActive", "effectiveFrom", "effectiveTo", "createdAt", "updatedAt"
     from "CommissionRule"
     where "tenantId" = $1 and id = $2 and "deletedAt" is null
     limit 1`,
    [user.tenantId, id],
  );
  if (!existing) return null;

  // Delete archives the rule (decision 31): it stops applying to new events at once and can be
  // restored for 30 days; what it already awarded is unchanged, and a rule something was awarded
  // under is never purged.
  const archived = await archiveItemForTenant(user as any, "commission-rule", id);
  return { ...existing, purgeAfter: archived.purgeAfter };
}

// Priority-ordered, first-match-wins resolution — same pattern as
// distribution-engine.ts's distributeRecord. partnerId/opportunityTypeId scoping
// plus field-based `conditions` (reusing the exact automation condition-matching
// engine) subsumes the earlier GLOBAL/PARTNER/PRODUCT/PARTNER_PRODUCT scope concept:
// a rule with no partnerId matches any partner, no opportunityTypeId matches any
// product, and empty conditions matches unconditionally. "Tiers" are just multiple
// rules with an amount-range condition, ordered by priority.
export async function resolveCommissionRule(
  tenantId: string,
  params: { partnerId: string; opportunityTypeId?: string | null; record: Record<string, unknown> },
  asOfDate: Date = new Date(),
  client?: Queryable,
) {
  const rules = await query<any>(
    `select id, "tenantId", name, "partnerId", "opportunityTypeId", conditions, "ruleType", value, priority,
            "isActive", "effectiveFrom", "effectiveTo", "createdAt", "updatedAt"
     from "CommissionRule"
     where "tenantId" = $1 and "isActive" = true and "deletedAt" is null
     order by priority desc, "createdAt" desc`,
    [tenantId],
    client,
  );

  const timeZone = await conditionTimeZone(tenantId, rules.map((rule) => rule.conditions), client);
  for (const rule of rules) {
    if (rule.partnerId && rule.partnerId !== params.partnerId) continue;
    if (rule.opportunityTypeId && params.opportunityTypeId && rule.opportunityTypeId !== params.opportunityTypeId) continue;
    if (rule.opportunityTypeId && !params.opportunityTypeId) continue;
    if (rule.effectiveFrom && asOfDate < new Date(rule.effectiveFrom)) continue;
    if (rule.effectiveTo && asOfDate > new Date(rule.effectiveTo)) continue;
    if (!automationConditionMatches(params.record, (rule.conditions ?? {}) as Record<string, unknown>, timeZone)) continue;
    return rule;
  }

  return null;
}

// Rounded to two decimals here and nowhere else (INT-04). "value" comes from the driver as text. Through the 15 digits a
// number holds exactly: 1.005% of 100 is 100.49999999999999 hundredths otherwise, and would round down.
export function calculateCommissionAmount(rule: { ruleType: string; value: number | string }, baseAmount: number) {
  const hundredths = (amount: number) => Math.round(Number(amount.toPrecision(15))) / 100;
  if (rule.ruleType === "FLAT") {
    return hundredths(Number(rule.value) * 100);
  }
  if (rule.ruleType === "PERCENTAGE") {
    return hundredths(baseAmount * Number(rule.value));
  }
  throw new Error(`UNKNOWN_RULE_TYPE: ${rule.ruleType}`);
}

export type CommissionLedgerEntryInput = {
  partnerId: string;
  opportunityId?: string | null;
  commissionRuleId?: string | null;
  entryType: "EARNED" | "CORRECTION_CREDIT" | "CORRECTION_DEBIT";
  baseAmount?: number | null;
  commissionAmount: number;
  calculationSnapshot?: Record<string, unknown> | null;
  triggerEvent?: string | null;
  correctsEntryId?: string | null;
  createdAt?: string | null;
};

// Append-only — there is deliberately no update/delete export here. Corrections are
// new CORRECTION_CREDIT/CORRECTION_DEBIT rows via correctsEntryId, never edits. A DB
// trigger (migrations/0003_commission_ledger.sql) enforces this at the Postgres layer
// too, since the service-role client bypasses RLS but not triggers.
export async function writeCommissionLedgerEntry(user: TenantUser, input: CommissionLedgerEntryInput, client?: Queryable) {
  if (!user.tenantId) {
    throw new Error("TENANT_CONTEXT_REQUIRED");
  }

  const data = await queryOne<any>(
    `insert into "CommissionLedger"
      (id, "tenantId", "partnerId", "opportunityId", "commissionRuleId", "entryType", "baseAmount",
       "commissionAmount", "calculationSnapshot", "triggerEvent", "correctsEntryId", "createdBy", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     returning id, "tenantId", "partnerId", "opportunityId", "commissionRuleId", "entryType", "baseAmount",
               "commissionAmount", "calculationSnapshot", "triggerEvent", "correctsEntryId", "createdAt", "createdBy"`,
    [
      randomUUID(),
      user.tenantId,
      input.partnerId,
      input.opportunityId || null,
      input.commissionRuleId || null,
      input.entryType,
      input.baseAmount ?? null,
      input.commissionAmount,
      input.calculationSnapshot ?? null,
      input.triggerEvent || null,
      input.correctsEntryId || null,
      user.id,
      input.createdAt || new Date().toISOString(),
    ],
    client,
  );
  if (!data) throw new Error("COMMISSION_LEDGER_INSERT_FAILED");
  await createAuditLog(user as any, "CREATE", "COMMISSION_LEDGER", data.id, null, data, null, client);
  return data;
}

export async function listCommissionLedgerForPartner(user: TenantUser, partnerId: string) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const visiblePartnerUserIds = user.isTenantAdmin || user.isPlatformAdmin
    ? [partnerId]
    : await getPayoutVisiblePartnerUserIds(user);
  if (!visiblePartnerUserIds.includes(partnerId)) return [];

  return query<any>(
    `select id, "tenantId", "partnerId", "opportunityId", "commissionRuleId", "entryType", "baseAmount",
            "commissionAmount", "calculationSnapshot", "triggerEvent", "correctsEntryId", "createdAt", "createdBy"
     from "CommissionLedger"
     where "tenantId" = $1 and "partnerId" = any($2::text[])
     order by "createdAt" desc`,
    [user.tenantId, visiblePartnerUserIds],
  );
}

// Core trigger-time flow, called from the "calculate_commission" automation step: resolve the
// opportunity's owning partner, the matching CommissionRule, the amount, and write an EARNED
// ledger entry. A no-op (returns null) if the owner isn't an active partner, no rule matches, or
// the commission for this opportunity and partner is already recorded.
//
// Idempotent per (opportunity, partner): an automation can run again for the same deal (a retried
// delayed step, the trigger matching again on a later stage change, re-enrolment) and must not pay
// twice. Only when corrections have reversed the earlier commission (net <= 0) is it earned again.
// With `client` (the automation run's transaction) everything happens in that transaction and an
// advisory lock on the opportunity serialises two runs for the same deal.
export async function calculateAndRecordCommissionForOpportunity(
  user: TenantUser,
  opportunity: Record<string, any>,
  triggerEvent: string,
  options: { client?: Queryable } = {},
) {
  if (!user.tenantId || !opportunity?.ownerId) return null;
  const { client } = options;
  if (!(await isFeatureEnabledForTenant(user.tenantId, "payoutsEnabled", client))) return null;

  const partnerProfile = await queryOne<any>(
    `select id, "userId", status
     from "PartnerProfile"
     where "tenantId" = $1 and "userId" = $2
     limit 1`,
    [user.tenantId, opportunity.ownerId],
    client,
  );
  if (!partnerProfile || partnerProfile.status !== "ACTIVE") return null;

  if (opportunity.id) {
    if (client) await execute("select pg_advisory_xact_lock(hashtext($1))", [`commission:${user.tenantId}:${opportunity.id}`], client);
    const existing = await queryOne<{ earned: number; net: number }>(
      `select count(*) filter (where "entryType" = 'EARNED')::int as earned,
              coalesce(sum(case when "entryType" = 'CORRECTION_DEBIT' then -"commissionAmount" else "commissionAmount" end), 0)::float8 as net
         from "CommissionLedger"
        where "tenantId" = $1 and "opportunityId" = $2 and "partnerId" = $3`,
      [user.tenantId, opportunity.id, opportunity.ownerId],
      client,
    );
    if (Number(existing?.earned ?? 0) > 0 && Number(existing?.net ?? 0) > 0) return null;
  }

  const rule = await resolveCommissionRule(user.tenantId, {
    partnerId: opportunity.ownerId,
    opportunityTypeId: opportunity.opportunityTypeId ?? null,
    record: opportunity,
  }, new Date(), client);

  if (!rule) return null;

  const baseAmount = Number(opportunity.amount ?? 0);
  const commissionAmount = calculateCommissionAmount(rule, baseAmount);

  return writeCommissionLedgerEntry(user, {
    partnerId: opportunity.ownerId,
    opportunityId: opportunity.id,
    commissionRuleId: rule.id,
    entryType: "EARNED",
    baseAmount,
    commissionAmount,
    calculationSnapshot: { rule, baseAmount },
    triggerEvent,
  }, client);
}
