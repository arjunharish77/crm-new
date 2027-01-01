import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { csvQuotedCell as escapeCsv } from "@/lib/csv-safe";
import { assertFeatureEnabled, isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { randomUUID } from "crypto";
import { createAuditLog } from "@/lib/server/crm";
import { writeCommissionLedgerEntry } from "@/lib/server/commission";
import {
  canAccessPayoutModule,
  getPayoutVisiblePartnerUserIds,
  resolvePartnerRollupTargets,
  type PartnerVisibilityConfig,
} from "@/lib/server/partner-access";
import { addDays, dayIn, momentOf } from "@/lib/booking/times";
import { execute, query, queryOne, jsonbParam, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { formatTenantDate, getTenantTimeZone, normalizeTenantTimeZone } from "@/lib/server/date-format";
import { userMessage } from "@/lib/server/http";
import { assertNotImpersonating } from "@/lib/server/sessions";
import { UserError } from "@/lib/user-error";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isPartner?: boolean;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  role?: { permissions?: any } | string | null;
  isImpersonating?: boolean;
};

export type PartnerPayoutSettingsInput = {
  cycleFrequency: "MONTHLY" | "BIWEEKLY" | "CUSTOM_DAYS";
  customIntervalDays?: number | null;
  cycleAnchorDay?: number;
  defaultHsnSacCode?: string | null;
  companyLegalName?: string | null;
  companyGstin?: string | null;
  companyAddress?: Record<string, unknown> | null;
  companyState?: string | null;
  gstRatePercent?: number;
  invoiceNumberPattern?: string;
  minimumPayoutAmount?: number;
  approvalMode?: "MANUAL" | "AUTO_BELOW_THRESHOLD";
  autoApproveBelowAmount?: number | null;
  requireInvoiceBeforePayment?: boolean;
  allowPartnerSelfInvoice?: boolean;
  adjustmentReasons?: unknown[];
  holdReasons?: unknown[];
  payoutVisibilityConfig?: PartnerVisibilityConfig | null;
};

export async function getPartnerPayoutSettingsForTenant(user: TenantUser) {
  if (!user.tenantId) return null;
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  return queryOne<any>(
    `select id, "tenantId", "cycleFrequency", "customIntervalDays", "cycleAnchorDay", "defaultHsnSacCode",
            "companyLegalName", "companyGstin", "companyAddress", "companyState", "gstRatePercent",
            "invoiceNumberPattern", "minimumPayoutAmount", "approvalMode", "autoApproveBelowAmount",
            "requireInvoiceBeforePayment", "allowPartnerSelfInvoice", "adjustmentReasons", "holdReasons",
            "payoutVisibilityConfig", "createdAt", "updatedAt"
     from "PartnerPayoutSettings"
     where "tenantId" = $1
     limit 1`,
    [user.tenantId],
  );
}

export async function upsertPartnerPayoutSettingsForTenant(user: TenantUser, input: PartnerPayoutSettingsInput) {
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  if (!user.tenantId) {
    throw new Error("TENANT_CONTEXT_REQUIRED");
  }

  const existing = await getPartnerPayoutSettingsForTenant(user);
  const now = new Date().toISOString();

  const payload = {
    cycleFrequency: input.cycleFrequency,
    customIntervalDays: input.customIntervalDays ?? null,
    cycleAnchorDay: input.cycleAnchorDay ?? 1,
    defaultHsnSacCode: input.defaultHsnSacCode || null,
    companyLegalName: input.companyLegalName || null,
    companyGstin: input.companyGstin || null,
    companyAddress: input.companyAddress || null,
    companyState: input.companyState || null,
    gstRatePercent: input.gstRatePercent ?? 18,
    invoiceNumberPattern: input.invoiceNumberPattern || "{prefix}-{counter}",
    minimumPayoutAmount: input.minimumPayoutAmount ?? 0,
    approvalMode: input.approvalMode ?? "MANUAL",
    autoApproveBelowAmount: input.autoApproveBelowAmount ?? null,
    requireInvoiceBeforePayment: input.requireInvoiceBeforePayment ?? true,
    allowPartnerSelfInvoice: input.allowPartnerSelfInvoice ?? true,
    adjustmentReasons: jsonbParam(Array.isArray(input.adjustmentReasons) ? input.adjustmentReasons : []),
    holdReasons: jsonbParam(Array.isArray(input.holdReasons) ? input.holdReasons : []),
    payoutVisibilityConfig: normalizePayoutVisibilityConfig(input.payoutVisibilityConfig),
    updatedBy: user.id,
    updatedAt: now,
  };

  if (existing) {
    const data = await queryOne<any>(
      `update "PartnerPayoutSettings"
       set "cycleFrequency" = $1, "customIntervalDays" = $2, "cycleAnchorDay" = $3, "defaultHsnSacCode" = $4,
           "companyLegalName" = $5, "companyGstin" = $6, "companyAddress" = $7, "companyState" = $8,
           "gstRatePercent" = $9, "invoiceNumberPattern" = $10, "minimumPayoutAmount" = $11,
           "approvalMode" = $12, "autoApproveBelowAmount" = $13, "requireInvoiceBeforePayment" = $14,
           "allowPartnerSelfInvoice" = $15, "adjustmentReasons" = $16, "holdReasons" = $17,
           "payoutVisibilityConfig" = $18, "updatedBy" = $19, "updatedAt" = $20
       where "tenantId" = $21
       returning id, "tenantId", "cycleFrequency", "customIntervalDays", "cycleAnchorDay", "defaultHsnSacCode",
                 "companyLegalName", "companyGstin", "companyAddress", "companyState", "gstRatePercent",
                 "invoiceNumberPattern", "minimumPayoutAmount", "approvalMode", "autoApproveBelowAmount",
                 "requireInvoiceBeforePayment", "allowPartnerSelfInvoice", "adjustmentReasons", "holdReasons",
                 "payoutVisibilityConfig", "createdAt", "updatedAt"`,
      [
        payload.cycleFrequency,
        payload.customIntervalDays,
        payload.cycleAnchorDay,
        payload.defaultHsnSacCode,
        payload.companyLegalName,
        payload.companyGstin,
        payload.companyAddress,
        payload.companyState,
        payload.gstRatePercent,
        payload.invoiceNumberPattern,
        payload.minimumPayoutAmount,
        payload.approvalMode,
        payload.autoApproveBelowAmount,
        payload.requireInvoiceBeforePayment,
        payload.allowPartnerSelfInvoice,
        payload.adjustmentReasons,
        payload.holdReasons,
        payload.payoutVisibilityConfig,
        payload.updatedBy,
        payload.updatedAt,
        user.tenantId,
      ],
    );
    if (!data) throw new Error("PARTNER_PAYOUT_SETTINGS_NOT_FOUND");
    await createAuditLog(user as any, "UPDATE", "PARTNER_PAYOUT_SETTINGS", data.id, existing, data, null);
    return data;
  }

  const data = await queryOne<any>(
    `insert into "PartnerPayoutSettings"
      (id, "tenantId", "cycleFrequency", "customIntervalDays", "cycleAnchorDay", "defaultHsnSacCode",
       "companyLegalName", "companyGstin", "companyAddress", "companyState", "gstRatePercent",
       "invoiceNumberPattern", "minimumPayoutAmount", "approvalMode", "autoApproveBelowAmount",
       "requireInvoiceBeforePayment", "allowPartnerSelfInvoice", "adjustmentReasons", "holdReasons",
       "payoutVisibilityConfig", "updatedBy", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $22)
     returning id, "tenantId", "cycleFrequency", "customIntervalDays", "cycleAnchorDay", "defaultHsnSacCode",
               "companyLegalName", "companyGstin", "companyAddress", "companyState", "gstRatePercent",
               "invoiceNumberPattern", "minimumPayoutAmount", "approvalMode", "autoApproveBelowAmount",
               "requireInvoiceBeforePayment", "allowPartnerSelfInvoice", "adjustmentReasons", "holdReasons",
               "payoutVisibilityConfig", "createdAt", "updatedAt"`,
    [
      randomUUID(),
      user.tenantId,
      payload.cycleFrequency,
      payload.customIntervalDays,
      payload.cycleAnchorDay,
      payload.defaultHsnSacCode,
      payload.companyLegalName,
      payload.companyGstin,
      payload.companyAddress,
      payload.companyState,
      payload.gstRatePercent,
      payload.invoiceNumberPattern,
      payload.minimumPayoutAmount,
      payload.approvalMode,
      payload.autoApproveBelowAmount,
      payload.requireInvoiceBeforePayment,
      payload.allowPartnerSelfInvoice,
      payload.adjustmentReasons,
      payload.holdReasons,
      payload.payoutVisibilityConfig,
      payload.updatedBy,
      now,
    ],
  );
  if (!data) throw new Error("PARTNER_PAYOUT_SETTINGS_INSERT_FAILED");
  await createAuditLog(user as any, "CREATE", "PARTNER_PAYOUT_SETTINGS", data.id, null, data, null);
  return data;
}

function normalizePayoutVisibilityConfig(config?: PartnerVisibilityConfig | null): PartnerVisibilityConfig {
  const mode = config?.mode === "SELECTED" ? "SELECTED" : "ALL_PARTNERS";
  return {
    mode,
    userIds: Array.isArray(config?.userIds) ? config.userIds.filter(Boolean) : [],
    teamIds: Array.isArray(config?.teamIds) ? config.teamIds.filter(Boolean) : [],
    salesGroupIds: Array.isArray(config?.salesGroupIds) ? config.salesGroupIds.filter(Boolean) : [],
    partnerOrganizationIds: Array.isArray(config?.partnerOrganizationIds) ? config.partnerOrganizationIds.filter(Boolean) : [],
  };
}

// A cycle is whole days of the workspace's own clock (INT-02, INT-05): it begins and ends at midnight, the end isn't part of
// it, and its name says the first and the last day. Monthly ones turn on the anchor day, or on the last day of a month that
// is too short for it (31 Jan, 28 Feb, 31 Mar). The first cycle is the one that holds today; every later one begins where the
// last ended, so an old one that ended at an odd hour is followed by one up to the next border. Pure, for the tests.
export function computeNextCycleWindow(
  settings: Pick<PartnerPayoutSettingsInput, "cycleFrequency" | "customIntervalDays" | "cycleAnchorDay">,
  previousCycleEndDate: Date | null,
  now: Date = new Date(),
  timeZone?: string
): { startDate: Date; endDate: Date; cycleLabel: string } {
  const zone = normalizeTenantTimeZone(timeZone);
  const midnight = (day: string) => momentOf(day, 0, zone);
  const firstDay = dayIn((previousCycleEndDate ?? now).getTime(), zone);
  let start = previousCycleEndDate ? previousCycleEndDate.getTime() : midnight(firstDay);
  let end: number;

  if (settings.cycleFrequency === "MONTHLY") {
    const [year, month] = firstDay.split("-").map(Number);
    /** The border in the month this many months after that of the first day. */
    const border = (months: number) => {
      const lastDay = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
      const day = Math.min(Math.max(Math.trunc(settings.cycleAnchorDay ?? 1) || 1, 1), lastDay);
      return midnight(new Date(Date.UTC(year, month - 1 + months, day)).toISOString().slice(0, 10));
    };
    if (!previousCycleEndDate) start = border(border(0) <= start ? 0 : -1);
    end = [0, 1, 2].map(border).find((at) => at > start)!;
  } else {
    const days = settings.cycleFrequency === "BIWEEKLY" ? 14 : settings.customIntervalDays && settings.customIntervalDays > 0 ? settings.customIntervalDays : 30;
    end = midnight(addDays(firstDay, days));
  }

  return { startDate: new Date(start), endDate: new Date(end), cycleLabel: `${formatTenantDate(new Date(start), zone)} to ${formatTenantDate(new Date(end - 1), zone)}` };
}

// One at a time per workspace: making a cycle and computing payouts. Held until the transaction ends.
const lockPayouts = (tenantId: string, client: Queryable) => execute("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`payouts:${tenantId}`], client);

export async function listPayoutCyclesForTenant(user: TenantUser) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  return query<any>(
    `select id, "tenantId", "cycleLabel", "startDate", "endDate", status, "generatedAt", "createdAt", "createdBy"
     from "PayoutCycle"
     where "tenantId" = $1
     order by "startDate" desc`,
    [user.tenantId],
  );
}

// The next cycle, once the newest has ended: payouts can only be approved after the end, so a cycle that is made earlier
// would hold nothing that can be done. The trigger of 0239 is the last guard against two cycles over the same days.
export async function generateNextPayoutCycle(user: TenantUser) {
  const { tenantId } = user;
  if (!tenantId) {
    throw new Error("TENANT_CONTEXT_REQUIRED");
  }
  await assertFeatureEnabled(tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  const settings = await getPartnerPayoutSettingsForTenant(user);
  if (!settings) {
    throw new Error("PAYOUT_SETTINGS_NOT_CONFIGURED");
  }
  const timeZone = await getTenantTimeZone(tenantId);

  try {
    return await withTransaction(user as any, async (client) => {
      await lockPayouts(tenantId, client);
      const newest = await queryOne<any>(`select "endDate" from "PayoutCycle" where "tenantId" = $1 order by "endDate" desc limit 1`, [tenantId], client);
      const previousEnd = newest ? new Date(newest.endDate) : null;
      const now = new Date();
      if (previousEnd && previousEnd > now) {
        throw new UserError("PAYOUT_CYCLE_RUNNING", `The newest cycle runs until ${formatTenantDate(new Date(previousEnd.getTime() - 1), timeZone)}. You can start the next one from ${formatTenantDate(previousEnd, timeZone)}.`);
      }

      const { startDate, endDate, cycleLabel } = computeNextCycleWindow(settings, previousEnd, now, timeZone);
      const data = await queryOne<any>(
        `insert into "PayoutCycle"
          (id, "tenantId", "cycleLabel", "startDate", "endDate", status, "generatedAt", "createdBy", "createdAt")
         values ($1, $2, $3, $4, $5, 'OPEN', $6, $7, $6)
         returning id, "tenantId", "cycleLabel", "startDate", "endDate", status, "generatedAt", "createdAt", "createdBy"`,
        [randomUUID(), tenantId, cycleLabel, startDate.toISOString(), endDate.toISOString(), now.toISOString(), user.id],
        client,
      );
      if (!data) throw new Error("PAYOUT_CYCLE_INSERT_FAILED");
      await createAuditLog(user as any, "CREATE", "PAYOUT_CYCLE", data.id, null, data, null, client);
      return data;
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23P01") throw new UserError("PAYOUT_CYCLE_OVERLAP", "Another cycle already covers some of these days. Reload the page to see it.");
    throw error;
  }
}

// What an entry of the commission ledger adds to a payout.
const SIGNED_AMOUNT = `case when l."entryType" = 'CORRECTION_DEBIT' then -l."commissionAmount" else l."commissionAmount" end`;
const IN_OPEN_DISPUTE = `exists (select 1 from "PayoutDispute" d where d."tenantId" = p."tenantId" and d."payoutId" = p.id and d.status = 'OPEN')`;

/**
 * Makes the drafts of a cycle. "PayoutEntry" says which payout an entry belongs to (INT-01, INT-02): a draft gives its
 * entries up and takes every entry of the partner, or of the organisation, that is in no payout and was made before the
 * end of the cycle, however old it is; its total is the sum of exactly those. Safe to run again, and at any moment.
 *
 * A payout past DRAFT, on hold or with an open dispute is left as it is; what came later for its partner waits for the next
 * cycle. Two kinds of drafts of other cycles give their entries up as well, and go when nothing is left in them: those of an
 * ended cycle that nobody could approve (nothing to pay, or less than the minimum), so that they aren't stuck there; and
 * those of a later cycle, which may have been computed first and then holds what belongs here.
 */
export async function computePayoutsForCycle(user: TenantUser, cycleId: string) {
  const { tenantId } = user;
  if (!tenantId) {
    throw new Error("TENANT_CONTEXT_REQUIRED");
  }
  await assertFeatureEnabled(tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const settings = await getPartnerPayoutSettingsForTenant(user);

  return withTransaction(user as any, async (client) => {
    await lockPayouts(tenantId, client);
    const cycle = await queryOne<any>(`select id, "endDate" from "PayoutCycle" where "tenantId" = $1 and id = $2 limit 1`, [tenantId, cycleId], client);
    if (!cycle) return null;
    // First the locks, then a look: somebody may have approved, adjusted or disputed one while this waited for it.
    await query(`select id from "Payout" where "tenantId" = $1 and status = 'DRAFT' order by id for update`, [tenantId], client);
    const own = await query<any>(
      `select p.id, p."partnerId", p."partnerOrganizationId", p.status = 'DRAFT' and not p."isHeld" and not ${IN_OPEN_DISPUTE} as open
         from "Payout" p where p."tenantId" = $1 and p."payoutCycleId" = $2`,
      [tenantId, cycleId],
      client,
    );
    const others = await query<any>(
      `select p.id from "Payout" p join "PayoutCycle" c on c.id = p."payoutCycleId" and c."tenantId" = p."tenantId"
        where p."tenantId" = $1 and p."payoutCycleId" <> $2 and p.status = 'DRAFT' and not p."isHeld" and p."invoiceId" is null and not ${IN_OPEN_DISPUTE}
          and (c."endDate" > $3
            or (c."endDate" <= now() and (p."totalCommissionAmount" <= 0 or p."totalCommissionAmount" < $4::numeric)
                and not exists (select 1 from "PayoutDispute" d where d."tenantId" = p."tenantId" and d."payoutId" = p.id)))`,
      [tenantId, cycleId, cycle.endDate, settings?.minimumPayoutAmount ?? 0],
      client,
    );
    const giving = [...own.filter((payout) => payout.open), ...others].map((payout) => payout.id as string);

    const entries = await query<any>(
      `select l.id, l."partnerId" from "CommissionLedger" l left join "PayoutEntry" e on e."ledgerEntryId" = l.id
        where l."tenantId" = $1 and l."createdAt" < $2 and (e."payoutId" is null or e."payoutId" = any($3::text[]))`,
      [tenantId, cycle.endDate, giving],
      client,
    );
    const targets = await resolvePartnerRollupTargets(tenantId, entries.map((entry) => entry.partnerId), client);
    const groups = new Map<string, { partnerId: string; partnerOrganizationId: string | null; entryIds: string[] }>();
    for (const entry of entries) {
      const target = targets.get(entry.partnerId) ?? { partnerId: entry.partnerId as string, partnerOrganizationId: null };
      const key = target.partnerOrganizationId ?? target.partnerId;
      const group = groups.get(key) ?? { partnerId: target.partnerId, partnerOrganizationId: target.partnerOrganizationId, entryIds: [] };
      group.entryIds.push(entry.id);
      groups.set(key, group);
    }

    const now = new Date().toISOString();
    const made: string[] = [];
    for (const { partnerId, partnerOrganizationId, entryIds } of groups.values()) {
      const theirs = own.filter((payout) => payout.partnerId === partnerId || (!!partnerOrganizationId && payout.partnerOrganizationId === partnerOrganizationId));
      if (theirs.some((payout) => !payout.open)) continue;
      let payoutId = (theirs.find((payout) => payout.partnerId === partnerId) ?? theirs[0])?.id as string | undefined;
      if (payoutId) {
        await execute(`update "Payout" set "partnerId" = $1, "partnerOrganizationId" = $2 where "tenantId" = $3 and id = $4`, [partnerId, partnerOrganizationId, tenantId, payoutId], client);
      } else {
        payoutId = randomUUID();
        made.push(payoutId);
        await execute(
          `insert into "Payout" (id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status, "createdAt", "updatedAt")
           values ($1, $2, $3, $4, $5, 0, 'DRAFT', $6, $6)`,
          [payoutId, tenantId, cycleId, partnerId, partnerOrganizationId, now],
          client,
        );
      }
      await execute(
        `insert into "PayoutEntry" ("ledgerEntryId", "tenantId", "payoutId") select unnest($1::text[]), $2, $3
         on conflict ("ledgerEntryId") do update set "payoutId" = excluded."payoutId" where "PayoutEntry"."payoutId" = any($4::text[])`,
        [entryIds, tenantId, payoutId, giving],
        client,
      );
    }

    const touched = [...giving, ...made];
    await execute(
      `update "Payout" p set "totalCommissionAmount" = t.total, "updatedAt" = $3
         from (select x.id, coalesce(sum(${SIGNED_AMOUNT}), 0) as total
                 from unnest($2::text[]) as x(id) left join "PayoutEntry" e on e."payoutId" = x.id left join "CommissionLedger" l on l.id = e."ledgerEntryId"
                group by x.id) t
        where p."tenantId" = $1 and p.id = t.id`,
      [tenantId, touched, now],
      client,
    );
    // Nothing to pay: it goes, and its entries wait for the next cycle. Not when somebody disputed or invoiced it.
    const removed = await query<any>(
      `delete from "Payout" p where p."tenantId" = $1 and p.id = any($2::text[]) and p."totalCommissionAmount" = 0 and p."invoiceId" is null
          and not exists (select 1 from "PayoutDispute" d where d."tenantId" = p."tenantId" and d."payoutId" = p.id)
          and not exists (select 1 from "PartnerInvoice" i where i."tenantId" = p."tenantId" and i."payoutId" = p.id)
       returning *`,
      [tenantId, touched],
      client,
    );
    for (const payout of removed) if (!made.includes(payout.id)) await createAuditLog(user as any, "DELETE", "PAYOUT", payout.id, payout, null, { computedCycleId: cycleId }, client);

    // Small payouts approve themselves, after the end of the cycle like any other.
    if (settings?.approvalMode === "AUTO_BELOW_THRESHOLD" && settings.autoApproveBelowAmount != null) {
      await execute(
        `update "Payout" p set status = 'APPROVED', "approvedAt" = $3, "approvedBy" = $4, "updatedAt" = $3
           from "PayoutCycle" c
          where p."tenantId" = $1 and p."payoutCycleId" = $2 and c.id = p."payoutCycleId" and c."tenantId" = p."tenantId" and c."endDate" <= now()
            and p.status = 'DRAFT' and not p."isHeld" and not ${IN_OPEN_DISPUTE}
            and p."totalCommissionAmount" > 0 and p."totalCommissionAmount" >= $5::numeric and p."totalCommissionAmount" <= $6::numeric`,
        [tenantId, cycleId, now, user.id, settings.minimumPayoutAmount ?? 0, settings.autoApproveBelowAmount],
        client,
      );
    }
    return query<any>(`select ${PAYOUT_LIST_COLUMNS} from "Payout" p where p."tenantId" = $1 and p."payoutCycleId" = $2 order by p."totalCommissionAmount" desc, p.id`, [tenantId, cycleId], client);
  });
}

const PAYOUT_LIST_COLUMNS = `p.id, p."tenantId", p."payoutCycleId", p."partnerId", p."partnerOrganizationId", p."totalCommissionAmount", p.status,
            p."invoiceId", p."approvedAt", p."approvedBy", p."paidAt", p."paidBy", p."paymentReference", p."isHeld",
            p."holdReason", p."heldAt", p."heldBy", p."releasedAt", p."releasedBy", p."createdAt", p."updatedAt"`;

async function withPartnerDetails(user: TenantUser, payouts: any[]) {
  if (!payouts.length) return [];
  const partnerIds = payouts.map((p: any) => p.partnerId);
  const [users, profiles] = await Promise.all([
    query<any>('select id, name, email from "User" where "tenantId" = $1 and id = any($2::text[])', [user.tenantId, partnerIds]),
    query<any>('select "userId", "legalBusinessName" from "PartnerProfile" where "tenantId" = $1 and "userId" = any($2::text[])', [
      user.tenantId,
      partnerIds,
    ]),
  ]);
  const userMap = new Map(users.map((row) => [row.id, row]));
  const profileMap = new Map(profiles.map((row) => [row.userId, row]));

  return payouts.map((payout: any) => ({
    ...payout,
    partner: {
      ...(userMap.get(payout.partnerId) ?? null),
      legalBusinessName: profileMap.get(payout.partnerId)?.legalBusinessName ?? null,
    },
  }));
}

export async function listPayoutsForCycle(user: TenantUser, cycleId: string) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  const payouts = await query<any>(
    `select ${PAYOUT_LIST_COLUMNS}, c."endDate" as "cycleEndDate"
     from "Payout" p
     join "PayoutCycle" c on c.id = p."payoutCycleId" and c."tenantId" = p."tenantId"
     where p."tenantId" = $1 and p."payoutCycleId" = $2
     order by p."totalCommissionAmount" desc`,
    [user.tenantId, cycleId],
  );
  return withPartnerDetails(user, payouts);
}

// The Payouts workspace queues (decision 32), across every cycle: drafts waiting for approval,
// payouts on hold, and approved or invoiced payouts waiting to be paid. Oldest cycle first.
export const PAYOUT_QUEUES = ["to-approve", "on-hold", "to-pay"] as const;
export type PayoutQueue = (typeof PAYOUT_QUEUES)[number];
const PAYOUT_QUEUE_WHERE: Record<PayoutQueue, string> = {
  "to-approve": `p.status = 'DRAFT' and not p."isHeld"`,
  "on-hold": `p."isHeld" and p.status <> 'PAID'`,
  "to-pay": `p.status in ('APPROVED', 'INVOICED') and not p."isHeld"`,
};

export async function listPayoutQueueForTenant(user: TenantUser, queue: PayoutQueue) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  const payouts = await query<any>(
    `select ${PAYOUT_LIST_COLUMNS}, c."cycleLabel", c."endDate" as "cycleEndDate"
     from "Payout" p
     join "PayoutCycle" c on c.id = p."payoutCycleId" and c."tenantId" = p."tenantId"
     where p."tenantId" = $1 and ${PAYOUT_QUEUE_WHERE[queue]}
     order by c."endDate" asc, p."totalCommissionAmount" desc`,
    [user.tenantId],
  );
  return withPartnerDetails(user, payouts);
}

// Every payout across every cycle, one page at a time with the total (Smart Views; Section 8 #4:
// a Payouts tab used to read only the newest cycle and show it as if it were everything).
// Newest cycle first.
export async function listPayoutsPageForTenant(user: TenantUser, page = 1, limit = 100) {
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 100, 1), 500);
  const safePage = Math.max(Math.trunc(page) || 1, 1);
  if (!user.tenantId) return { data: [], meta: { total: 0, page: safePage, limit: safeLimit, last_page: 1 } };
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const [countRow, payouts] = await Promise.all([
    queryOne<{ total: number }>(`select count(*)::int as total from "Payout" p where p."tenantId" = $1`, [user.tenantId]),
    query<any>(
      `select ${PAYOUT_LIST_COLUMNS}, c."cycleLabel", c."endDate" as "cycleEndDate"
       from "Payout" p
       join "PayoutCycle" c on c.id = p."payoutCycleId" and c."tenantId" = p."tenantId"
       where p."tenantId" = $1
       order by c."endDate" desc, p."totalCommissionAmount" desc, p.id
       limit $2 offset $3`,
      [user.tenantId, safeLimit, (safePage - 1) * safeLimit],
    ),
  ]);
  const total = Number(countRow?.total ?? 0);
  return { data: await withPartnerDetails(user, payouts), meta: { total, page: safePage, limit: safeLimit, last_page: Math.max(1, Math.ceil(total / safeLimit)) } };
}

export async function countPayoutQueuesForTenant(user: TenantUser) {
  if (!user.tenantId) return { "to-approve": 0, "on-hold": 0, "to-pay": 0 };
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const row = await queryOne<any>(
    `select count(*) filter (where ${PAYOUT_QUEUE_WHERE["to-approve"]})::int as "toApprove",
            count(*) filter (where ${PAYOUT_QUEUE_WHERE["on-hold"]})::int as "onHold",
            count(*) filter (where ${PAYOUT_QUEUE_WHERE["to-pay"]})::int as "toPay"
     from "Payout" p
     where p."tenantId" = $1`,
    [user.tenantId],
  );
  return { "to-approve": row?.toApprove ?? 0, "on-hold": row?.onHold ?? 0, "to-pay": row?.toPay ?? 0 };
}

export async function listPayoutsForPartner(user: TenantUser, partnerId: string) {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  const settings = await getPartnerPayoutSettingsForTenant(user);
  const visiblePartnerUserIds = await getPayoutVisiblePartnerUserIds(user, settings);
  if (!visiblePartnerUserIds.includes(partnerId)) return [];

  return query<any>(
    `select id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
            "invoiceId", "approvedAt", "approvedBy", "paidAt", "paidBy", "paymentReference", "isHeld",
            "holdReason", "heldAt", "heldBy", "releasedAt", "releasedBy", "createdAt", "updatedAt"
     from "Payout"
     where "tenantId" = $1 and "partnerId" = any($2::text[])
     order by "createdAt" desc`,
    [user.tenantId, visiblePartnerUserIds],
  );
}

// Gap checklist Module 17's "embedded analytics surfaces" sub-item ("partner mini dashboards").
// Deliberately NOT the same function as listPayoutsForPartner above -- that one resolves
// visibility from the CALLER's own PartnerProfile/rollup-target set (self-service or a partner
// manager viewing their own sub-partners), which returns an empty list for a genuine tenant
// admin (an admin has no PartnerProfile of their own to resolve a rollup target from) -- a real
// gap caught by reading that function fully rather than assuming it already covered the admin
// case. This one is gated on tenant-admin/platform-admin status directly instead.
export async function listPayoutsForPartnerAsAdmin(user: TenantUser, partnerId: string) {
  if (!user.tenantId) return [];
  if (!user.isTenantAdmin && !user.isPlatformAdmin) return [];

  return query<any>(
    `select id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
            "invoiceId", "approvedAt", "approvedBy", "paidAt", "paidBy", "paymentReference", "isHeld",
            "holdReason", "heldAt", "heldBy", "releasedAt", "releasedBy", "createdAt", "updatedAt"
     from "Payout"
     where "tenantId" = $1 and "partnerId" = $2
     order by "createdAt" desc`,
    [user.tenantId, partnerId],
  );
}

export async function canCurrentUserAccessPayoutModule(user: TenantUser) {
  // A yes/no answer for navigation and page guards: a disabled Payouts module means "no", not an error.
  // Partner payouts need both modules; checked explicitly because a tenant configured before the
  // Payouts -> Partners dependency rule existed could have Payouts on with Partners off.
  if (!user.isPlatformAdmin && !(await isFeatureEnabledForTenant(user.tenantId, "payoutsEnabled"))) return false;
  if (!user.isPlatformAdmin && !(await isModuleEnabledForTenant(user.tenantId, "PARTNERS"))) return false;
  const settings = await getPartnerPayoutSettingsForTenant(user);
  return canAccessPayoutModule(user, settings);
}

// Shared guard for the partners/me/* self-service payout endpoints -- previously
// each route duplicated `if (!user.isPartner || !(await canCurrentUserAccessPayoutModule(user)))`
// inline; consolidated here so the three call sites can't drift from each other.
export async function requirePartnerPayoutAccess(user: TenantUser) {
  if (!user.isPartner || !(await canCurrentUserAccessPayoutModule(user))) {
    throw new Error("PAYOUTS_NOT_VISIBLE_FOR_USER");
  }
}

const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ["APPROVED"],
  APPROVED: ["INVOICED", "PAID"],
  INVOICED: ["PAID"],
  PAID: [],
};

/** What an approval needs of the payout itself (INT-01), looked at with the payout locked. */
async function assertCanBeApproved(tenantId: string, payoutId: string, minimum: number | string, client: Queryable) {
  const at = await queryOne<any>(
    `select c."endDate", c."endDate" <= now() as ended, p."totalCommissionAmount" > 0 as "toPay", p."totalCommissionAmount" < $3::numeric as "belowMinimum",
            p."totalCommissionAmount" = (select coalesce(sum(${SIGNED_AMOUNT}), 0) from "PayoutEntry" e join "CommissionLedger" l on l.id = e."ledgerEntryId" where e."payoutId" = p.id) as "addsUp"
       from "Payout" p join "PayoutCycle" c on c.id = p."payoutCycleId" and c."tenantId" = p."tenantId"
      where p."tenantId" = $1 and p.id = $2`,
    [tenantId, payoutId, minimum],
    client,
  );
  if (!at) throw new Error("PAYOUT_CYCLE_NOT_FOUND");
  if (!at.ended) throw new UserError("PAYOUT_CYCLE_RUNNING", `This payout can be approved from ${formatTenantDate(at.endDate, await getTenantTimeZone(tenantId, client))}, when its cycle has ended.`);
  // A draft made before the CRM kept which entries a payout holds (0239), for one.
  if (!at.addsUp) throw new UserError("PAYOUT_NOT_ADDING_UP", "This total is out of date. Compute this cycle again, then approve. If the payout has an open dispute, close that first.");
  if (!at.toPay) throw new UserError("PAYOUT_NOTHING_TO_PAY", "There is nothing to pay. It moves on to the next cycle when that is computed.");
  if (at.belowMinimum) throw new UserError("PAYOUT_BELOW_MINIMUM", "This payout is below your minimum amount. It moves on to the next cycle when that is computed.");
}

// F15 fix (WP10): the whole read-check-write sequence now runs inside one DB transaction with
// the Payout row locked via `for update` at the very first read -- a concurrent
// approve/pay/hold/invoice-cancel transition on the SAME payout now genuinely blocks on this
// transaction rather than reading a stale snapshot and both racing to write. Previously each of
// approvePayout/holdPayout/releasePayoutHold/markPayoutPaid read `existing`, validated against
// it, then wrote by tenantId+id with no expected-state predicate at all -- so e.g. a concurrent
// hold and pay could both read isHeld=false, both pass their own check, and both commit, leaving
// a payout simultaneously "held" and "PAID".
async function transitionPayoutStatus(
  user: TenantUser,
  payoutId: string,
  nextStatus: "APPROVED" | "INVOICED" | "PAID",
  extra: Record<string, unknown> = {}
) {
  // Single choke point for approve/invoice/mark-paid -- one guard here covers all three
  // financial-transition entry points named in the impersonation-governance checklist item.
  assertNotImpersonating(user, `payout_${nextStatus.toLowerCase()}`);
  if (!user.tenantId) {
    throw new Error("TENANT_CONTEXT_REQUIRED");
  }
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const settings = await getPartnerPayoutSettingsForTenant(user);

  const result = await withTransaction(user as any, async (client) => {
    const existing = await queryOne<any>(
      `select id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
              "invoiceId", "approvedAt", "approvedBy", "paidAt", "paidBy", "paymentReference", "isHeld",
              "holdReason", "heldAt", "heldBy", "releasedAt", "releasedBy", "createdAt", "updatedAt"
       from "Payout"
       where "tenantId" = $1 and id = $2
       limit 1
       for update`,
      [user.tenantId, payoutId],
      client,
    );
    if (!existing) return null;
    if (!ALLOWED_TRANSITIONS[existing.status]?.includes(nextStatus)) {
      throw new Error(`INVALID_PAYOUT_TRANSITION: ${existing.status} -> ${nextStatus}`);
    }
    if (existing.isHeld) throw new Error("PAYOUT_HELD");

    if (nextStatus === "APPROVED") await assertCanBeApproved(user.tenantId!, payoutId, settings?.minimumPayoutAmount ?? 0, client);
    if (nextStatus === "PAID" && settings?.requireInvoiceBeforePayment !== false) {
      if (!existing.invoiceId) throw new Error("INVOICE_REQUIRED_BEFORE_PAYMENT");
      // The linked invoiceId can point at an invoice that was since cancelled (e.g. a reissue
      // was started but hasn't completed yet) -- re-check its live status rather than trusting
      // that a non-null invoiceId still means "a valid, ISSUED invoice exists". Locked too
      // (`for update`), so a concurrent invoice-cancel on this same invoice blocks on this
      // transaction instead of racing it -- the audit's own explicit "invoice-cancel/pay race".
      const invoice = await queryOne<any>(
        `select status from "PartnerInvoice" where "tenantId" = $1 and id = $2 limit 1 for update`,
        [user.tenantId, existing.invoiceId],
        client,
      );
      if (!invoice || invoice.status !== "ISSUED") throw new Error("INVOICE_REQUIRED_BEFORE_PAYMENT");
    }

    const patch: Record<string, unknown> = { status: nextStatus, updatedAt: new Date().toISOString(), ...extra };
    const columns = Object.keys(patch);
    const values = columns.map((column) => patch[column]);
    const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
    let data: any;
    try {
      data = await queryOne<any>(
        `update "Payout"
         set ${assignments}
         where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2}
         returning id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
                   "invoiceId", "approvedAt", "approvedBy", "paidAt", "paidBy", "paymentReference", "isHeld",
                   "holdReason", "heldAt", "heldBy", "releasedAt", "releasedBy", "createdAt", "updatedAt"`,
        [...values, user.tenantId, payoutId],
        client,
      );
    } catch (error) {
      // F15 fix (WP10): "require ... unique payment references in the appropriate business
      // scope" -- a partial unique index on (tenantId, paymentReference) now rejects a second
      // payout being marked PAID with a reference already recorded for this tenant (e.g. a
      // duplicate provider webhook/callback replaying the same payment), instead of silently
      // recording two payouts against the same real-world payment.
      const pgError = error as { code?: string };
      if (pgError.code === "23505") throw new Error("DUPLICATE_PAYMENT_REFERENCE");
      throw error;
    }
    if (!data) return null;
    await createAuditLog(user as any, "UPDATE", "PAYOUT", data.id, existing, data, { status: { before: existing.status, after: nextStatus } }, client);
    return data;
  });
  return result;
}

export async function approvePayout(user: TenantUser, payoutId: string) {
  return transitionPayoutStatus(user, payoutId, "APPROVED", { approvedAt: new Date().toISOString(), approvedBy: user.id });
}

// F15 fix (WP10): same `for update` row-lock-inside-a-transaction pattern as
// transitionPayoutStatus above -- a concurrent approve/pay transition on this same payout now
// blocks on this transaction instead of racing it (previously a hold and a pay could both read
// isHeld=false and both commit, leaving a payout simultaneously held and PAID).
export async function holdPayout(user: TenantUser, payoutId: string, holdReason: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  if (!holdReason?.trim()) throw new Error("HOLD_REASON_REQUIRED");

  return withTransaction(user as any, async (client) => {
    const existing = await queryOne<any>(
      `select id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
              "invoiceId", "approvedAt", "approvedBy", "paidAt", "paidBy", "paymentReference", "isHeld",
              "holdReason", "heldAt", "heldBy", "releasedAt", "releasedBy", "createdAt", "updatedAt"
       from "Payout"
       where "tenantId" = $1 and id = $2
       limit 1
       for update`,
      [user.tenantId, payoutId],
      client,
    );
    if (!existing) return null;

    const data = await queryOne<any>(
      `update "Payout"
       set "isHeld" = true, "holdReason" = $1, "heldAt" = $2, "heldBy" = $3, "updatedAt" = $2
       where "tenantId" = $4 and id = $5
       returning id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
                 "invoiceId", "approvedAt", "approvedBy", "paidAt", "paidBy", "paymentReference", "isHeld",
                 "holdReason", "heldAt", "heldBy", "releasedAt", "releasedBy", "createdAt", "updatedAt"`,
      [holdReason.trim(), new Date().toISOString(), user.id, user.tenantId, payoutId],
      client,
    );
    if (!data) return null;
    await createAuditLog(user as any, "UPDATE", "PAYOUT", data.id, existing, data, { hold: { before: false, after: true } }, client);
    return data;
  });
}

export async function releasePayoutHold(user: TenantUser, payoutId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });

  return withTransaction(user as any, async (client) => {
    const existing = await queryOne<any>(
      `select id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
              "invoiceId", "approvedAt", "approvedBy", "paidAt", "paidBy", "paymentReference", "isHeld",
              "holdReason", "heldAt", "heldBy", "releasedAt", "releasedBy", "createdAt", "updatedAt"
       from "Payout"
       where "tenantId" = $1 and id = $2
       limit 1
       for update`,
      [user.tenantId, payoutId],
      client,
    );
    if (!existing) return null;

    const data = await queryOne<any>(
      `update "Payout"
       set "isHeld" = false, "releasedAt" = $1, "releasedBy" = $2, "updatedAt" = $1
       where "tenantId" = $3 and id = $4
       returning id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
                 "invoiceId", "approvedAt", "approvedBy", "paidAt", "paidBy", "paymentReference", "isHeld",
                 "holdReason", "heldAt", "heldBy", "releasedAt", "releasedBy", "createdAt", "updatedAt"`,
      [new Date().toISOString(), user.id, user.tenantId, payoutId],
      client,
    );
    if (!data) return null;
    await createAuditLog(user as any, "UPDATE", "PAYOUT", data.id, existing, data, { hold: { before: true, after: false } }, client);
    return data;
  });
}

// One step (INT-03): the payout is locked, the correction is written and belongs to the payout, and the amount is added to
// whatever the total is by then.
export async function createPayoutAdjustment(
  user: TenantUser,
  payoutId: string,
  input: { direction?: "CREDIT" | "DEBIT"; amount?: number; reason?: string | null; notes?: string | null; opportunityId?: string | null }
) {
  const { tenantId } = user;
  if (!tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const amount = Number(input.amount ?? 0);
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("INVALID_ADJUSTMENT_AMOUNT");
  if (amount >= 1e11 || Math.round(amount * 100) / 100 !== amount) throw new UserError("ADJUSTMENT_AMOUNT_NOT_EXACT", "Type an amount with at most two decimals, below 100 billion.");
  if (!reason) throw new Error("ADJUSTMENT_REASON_REQUIRED");

  return withTransaction(user as any, async (client) => {
    const payout = await queryOne<any>(
      `select id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
              "invoiceId", "approvedAt", "approvedBy", "paidAt", "paidBy", "paymentReference", "isHeld",
              "holdReason", "heldAt", "heldBy", "releasedAt", "releasedBy", "createdAt", "updatedAt"
       from "Payout"
       where "tenantId" = $1 and id = $2
       limit 1
       for update`,
      [tenantId, payoutId],
      client,
    );
    if (!payout) return null;
    if (payout.status === "INVOICED" || payout.status === "PAID") throw new Error("PAYOUT_LOCKED_FOR_ADJUSTMENT");
    if (payout.isHeld) throw new Error("PAYOUT_HELD");

    const cycle = await queryOne<any>(`select "startDate" from "PayoutCycle" where "tenantId" = $1 and id = $2 limit 1`, [tenantId, payout.payoutCycleId], client);
    if (!cycle) throw new Error("PAYOUT_CYCLE_NOT_FOUND");

    const direction = input.direction === "DEBIT" ? "DEBIT" : "CREDIT";
    const effectiveAt = new Date(cycle.startDate);
    effectiveAt.setUTCSeconds(effectiveAt.getUTCSeconds() + 1);

    const ledgerEntry = await writeCommissionLedgerEntry(user, {
      partnerId: payout.partnerId,
      opportunityId: input.opportunityId || null,
      entryType: direction === "DEBIT" ? "CORRECTION_DEBIT" : "CORRECTION_CREDIT",
      baseAmount: null,
      commissionAmount: amount,
      calculationSnapshot: {
        source: "PAYOUT_ADJUSTMENT",
        payoutId,
        payoutCycleId: payout.payoutCycleId,
        reason,
        notes: input.notes || null,
        direction,
      },
      triggerEvent: "PAYOUT_ADJUSTMENT",
      createdAt: effectiveAt.toISOString(),
    }, client);
    await execute(`insert into "PayoutEntry" ("ledgerEntryId", "tenantId", "payoutId") values ($1, $2, $3)`, [ledgerEntry.id, tenantId, payout.id], client);

    const updatedPayout = await queryOne<any>(
      `update "Payout"
       set "totalCommissionAmount" = "totalCommissionAmount" + $1::numeric, "updatedAt" = $2
       where "tenantId" = $3 and id = $4
       returning id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
                 "invoiceId", "approvedAt", "approvedBy", "paidAt", "paidBy", "paymentReference", "isHeld",
                 "holdReason", "heldAt", "heldBy", "releasedAt", "releasedBy", "createdAt", "updatedAt"`,
      [direction === "DEBIT" ? -amount : amount, new Date().toISOString(), tenantId, payout.id],
      client,
    );
    if (!updatedPayout) throw new Error("PAYOUT_UPDATE_FAILED");

    await createAuditLog(user as any, "UPDATE", "PAYOUT", payout.id, payout, updatedPayout, {
      adjustment: { direction, amount, reason, ledgerEntryId: ledgerEntry.id },
    }, client);

    return { payout: updatedPayout, ledgerEntry };
  });
}

/** The entries a payout was made from, oldest first: what the breakdown, the statement and the invoice list. They add up to its total. */
export async function listPayoutEntries(tenantId: string, payoutId: string, client?: Queryable) {
  return query<any>(
    `select l.id, l."partnerId", l."entryType", l."baseAmount", l."commissionAmount", l."opportunityId", l."triggerEvent", l."createdAt"
     from "PayoutEntry" e join "CommissionLedger" l on l.id = e."ledgerEntryId"
     where e."tenantId" = $1 and e."payoutId" = $2
     order by l."createdAt" asc, l.id`,
    [tenantId, payoutId],
    client,
  );
}

// Partner-facing "how was this calculated" explainer: the cycle window, every
// commission ledger entry that fed into the total (the "included conversions"), and
// the full hold/release/status/adjustment history from the audit log for this payout.
export async function getPayoutBreakdownForPartner(user: TenantUser, payoutId: string) {
  if (!user.tenantId) return null;
  await assertFeatureEnabled(user.tenantId, "payoutsEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const payout = await queryOne<any>(
    `select id, "tenantId", "payoutCycleId", "partnerId", "partnerOrganizationId", "totalCommissionAmount", status,
            "invoiceId", "isHeld", "holdReason"
     from "Payout"
     where "tenantId" = $1 and id = $2
     limit 1`,
    [user.tenantId, payoutId],
  );
  if (!payout) return null;

  if (!user.isTenantAdmin && !user.isPlatformAdmin) {
    const settings = await getPartnerPayoutSettingsForTenant(user);
    const visibleIds = await getPayoutVisiblePartnerUserIds(user, settings);
    if (!visibleIds.includes(payout.partnerId)) throw new Error("PAYOUT_NOT_VISIBLE_FOR_USER");
  }

  const cycle = await queryOne<any>(
    `select id, "cycleLabel", "startDate", "endDate" from "PayoutCycle" where "tenantId" = $1 and id = $2 limit 1`,
    [user.tenantId, payout.payoutCycleId],
  );
  if (!cycle) throw new Error("PAYOUT_CYCLE_NOT_FOUND");

  const ledgerEntries = await listPayoutEntries(user.tenantId, payoutId);

  const history = await query<any>(
    `select id, action, before, after, diff, metadata, "createdAt"
     from "AuditLog"
     where "tenantId" = $1 and "entityType" = 'PAYOUT' and "entityId" = $2
     order by "createdAt" asc`,
    [user.tenantId, payoutId],
  );

  return { payout, cycle, ledgerEntries, history };
}

// Downloadable statement for a partner -- same breakdown data as the explainer, as a
// plain CSV with friendly headers, for partners who want an offline record.
export async function generatePayoutStatementCsv(user: TenantUser, payoutId: string) {
  const breakdown = await getPayoutBreakdownForPartner(user, payoutId);
  if (!breakdown) return null;

  const lines = [
    `Payout Statement`,
    `Cycle,${escapeCsv(breakdown.cycle.cycleLabel)}`,
    `Status,${escapeCsv(breakdown.payout.status)}`,
    `Total Commission,${breakdown.payout.totalCommissionAmount}`,
    "",
    "Date,Entry Type,Trigger Event,Opportunity,Amount",
    ...breakdown.ledgerEntries.map(
      (entry: any) =>
        `${escapeCsv(entry.createdAt)},${escapeCsv(entry.entryType)},${escapeCsv(entry.triggerEvent ?? "")},${escapeCsv(entry.opportunityId ?? "")},${entry.entryType === "CORRECTION_DEBIT" ? "-" : ""}${entry.commissionAmount}`,
    ),
  ];
  return lines.join("\n");
}

export async function markPayoutPaid(user: TenantUser, payoutId: string, paymentReference: string) {
  if (!paymentReference?.trim()) {
    throw new Error("PAYMENT_REFERENCE_REQUIRED");
  }
  return transitionPayoutStatus(user, payoutId, "PAID", {
    paidAt: new Date().toISOString(),
    paidBy: user.id,
    paymentReference: paymentReference.trim(),
  });
}

// The answers of the routes to what the functions above refuse with a code. The rest are written where they are thrown.
const REFUSED: Record<string, string> = {
  INVALID_PAYOUT_TRANSITION: "This payout has moved on in the meantime. Reload the page to see where it stands.",
  PAYOUT_HELD: "This payout is on hold. Release the hold first.",
  INVALID_ADJUSTMENT_AMOUNT: "Type an amount above zero.",
  ADJUSTMENT_REASON_REQUIRED: "Give a reason for the adjustment.",
  PAYOUT_LOCKED_FOR_ADJUSTMENT: "This payout has an invoice or is paid, so its amount can't be changed.",
  PAYOUT_CYCLE_NOT_FOUND: "The cycle of this payout wasn't found.",
  PAYMENT_REFERENCE_REQUIRED: "Type the payment reference.",
  INVOICE_REQUIRED_BEFORE_PAYMENT: "Generate an invoice before you mark this payout as paid.",
  DUPLICATE_PAYMENT_REFERENCE: "This payment reference is already on another payout.",
};
/** For `onError` of a payout route: the sentence for a refusal, or null when it isn't one. */
export function payoutRefusal(error: unknown) {
  const sentence = error instanceof Error ? REFUSED[error.message.split(":")[0]] : undefined;
  return sentence ? userMessage(sentence) : null;
}
