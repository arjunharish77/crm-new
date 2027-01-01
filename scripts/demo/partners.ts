import { randomUUID } from "crypto";
import { createCommissionRuleForTenant, writeCommissionLedgerEntry } from "../../src/lib/server/commission";
import { approvePayout, computePayoutsForCycle, generateNextPayoutCycle, markPayoutPaid, upsertPartnerPayoutSettingsForTenant } from "../../src/lib/server/payouts";
import { formatTenantDate } from "../../src/lib/server/date-format";
import { generatePartnerInvoiceForPayout } from "../../src/lib/server/partner-invoices";
import { createGamificationRuleForTenant, upsertGamificationSettingsForTenant } from "../../src/lib/server/gamification";
import { createBadgeForTenant, evaluateBadgesForEvent } from "../../src/lib/server/badges";
import { UNIVERSITIES } from "./data";
import { istAt, sql } from "./db";
import type { SeededLead } from "./leads";
import { seedOpportunities, type SeededOpportunity } from "./opportunities";
import type { DemoPeople } from "./people";
import type { DemoSetup } from "./setup";

export const COMMISSION_PERCENT = 8;
export type LedgerPlanItem = { opportunityId: string; baseAmount: number; commission: number; daysAgo: number };
export function partnerLedgerPlan(won: Array<{ id: string; amountInr: number; closedDaysAgo: number | null }>): LedgerPlanItem[] {
    return won.map((opportunity, index) => ({
        opportunityId: opportunity.id,
        baseAmount: opportunity.amountInr,
        commission: Math.round(opportunity.amountInr * COMMISSION_PERCENT) / 100,
        // First half earned in the past cycle (31–59 days ago), the rest in the current one.
        daysAgo: index < Math.max(1, Math.floor(won.length / 2)) ? 35 + (index % 20) : Math.min(29, opportunity.closedDaysAgo ?? 3),
    }));
}
export function pointsFor(systemKey: string | null): { points: number; triggerEvent: string } {
    return systemKey === "CALL" ? { points: 2, triggerEvent: "CALL_COMPLETED" } : { points: 5, triggerEvent: "ACTIVITY_CREATED" };
}

export async function seedPartnersAndPayouts(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], target: number) {
    const admin = people.admin.actor;
    const partnerId = people.partner.userId;
    // Partner-sourced students with a paid fee: reuse D7's, add won ones on partner leads up to `target`.
    let won = opportunities.filter((opportunity) => opportunity.ownerKey === "partner" && opportunity.stageIndex === 5);
    // Partner leads without an opportunity first; a partner lead may get a second one if needed.
    const hasOpportunity = (leadId: string) => opportunities.some((opportunity) => opportunity.leadId === leadId);
    const partnerLeads = leads.map((lead, index) => ({ lead, index })).filter(({ lead }) => lead.ownerKey === "partner")
        .sort((a, b) => Number(hasOpportunity(a.lead.id)) - Number(hasOpportunity(b.lead.id)));
    const wanted = Math.max(1, target) - won.length;
    const extraSpecs = Array.from({ length: Math.max(0, wanted) }, (_, n) => partnerLeads[n % Math.max(1, partnerLeads.length)]).filter((item): item is { lead: SeededLead; index: number } => !!item).map(({ lead, index }, n) => {
        const university = UNIVERSITIES[(n + 2) % UNIVERSITIES.length];
        return { leadIndex: index, universityN: university.n, title: `${university.name} – ${university.flagship} 2026`, stageIndex: 5, amountInr: [1_250_000, 600_000, 1_600_000, 450_000, 300_000, 520_000][n % 6], closeInDays: -(3 + n * 4), createdDaysAgo: Math.min(lead.createdDaysAgo, 50) };
    });
    if (extraSpecs.length) won = won.concat(await seedOpportunities(people, setup, leads, extraSpecs));

    const rule: any = await createCommissionRuleForTenant(admin, { name: `EduBridge ${COMMISSION_PERCENT}% on fee paid`, ruleType: "PERCENTAGE", value: COMMISSION_PERCENT, partnerId, priority: 1, isActive: true } as any);
    const plan = partnerLedgerPlan(won);
    for (const item of plan) {
        await writeCommissionLedgerEntry(admin, { partnerId, entryType: "EARNED", commissionAmount: item.commission, opportunityId: item.opportunityId, commissionRuleId: rule.id, baseAmount: item.baseAmount, triggerEvent: "STAGE_CHANGED", calculationSnapshot: { percent: COMMISSION_PERCENT }, createdAt: istAt(item.daysAgo, 13) } as any);
    }

    await upsertPartnerPayoutSettingsForTenant(admin, {
        cycleFrequency: "MONTHLY", cycleAnchorDay: 1, defaultHsnSacCode: "998599",
        companyLegalName: "Unnati Demo University", companyGstin: "29AAACU1234B1Z2", companyAddress: { line1: "Electronic City Phase 1", city: "Bengaluru", state: "Karnataka", pincode: "560100" }, companyState: "Karnataka",
        gstRatePercent: 18, minimumPayoutAmount: 1000, approvalMode: "MANUAL", requireInvoiceBeforePayment: true, allowPartnerSelfInvoice: true,
    } as any);
    // A cycle that is paid already, 60 to 30 days ago.
    const start = istAt(60, 0), end = istAt(30, 0);
    const label = `${formatTenantDate(start, "Asia/Kolkata")} to ${formatTenantDate(new Date(new Date(end).getTime() - 1), "Asia/Kolkata")}`;
    const [past] = await sql<{ id: string }>(`insert into "PayoutCycle" (id, "tenantId", "cycleLabel", "startDate", "endDate", status, "generatedAt", "createdBy", "createdAt") values ($1, $2, $3, $4, $5, 'OPEN', $5, $6, $5) returning id`, [randomUUID(), admin.tenantId, label, start, end, admin.id]);
    await computePayoutsForCycle(admin, past.id);
    let invoices = 0;
    for (const payout of await sql<{ id: string }>(`select id from "Payout" where "payoutCycleId" = $1`, [past.id])) {
        await approvePayout(admin, payout.id);
        await generatePartnerInvoiceForPayout(admin, payout.id);
        await markPayoutPaid(admin, payout.id, `UTR${String(Date.now()).slice(-10)}`);
        // The app stamps these with now(); the cycle closed a month ago, so date them just after it (never in the future).
        const after = (days: number) => new Date(Math.min(Date.now(), new Date(end).getTime() + days * 86_400_000)).toISOString();
        const [approvedAt, invoicedAt, paidAt] = [after(3), after(4), after(7)];
        const [invoice] = await sql<{ id: string }>(`select "invoiceId" as id from "Payout" where "tenantId" = $1 and id = $2`, [admin.tenantId, payout.id]);
        await sql(`update "Payout" set "createdAt" = $1, "approvedAt" = $2, "paidAt" = $3, "updatedAt" = $3 where "tenantId" = $4 and id = $5`, [end, approvedAt, paidAt, admin.tenantId, payout.id]);
        await sql(`update "PartnerInvoice" set "invoiceDate" = $1, "generatedAt" = $1, "createdAt" = $1 where "tenantId" = $2 and id = $3`, [invoicedAt, admin.tenantId, invoice.id]);
        // Audit rows for the payout in order: approved, then paid; the invoice row is the issue.
        const payoutAudit = await sql<{ id: string }>(`select id from "AuditLog" where "tenantId" = $1 and "entityId" = $2 order by "createdAt"`, [admin.tenantId, payout.id]);
        for (const [index, row] of payoutAudit.entries()) await sql(`update "AuditLog" set "createdAt" = $1 where "tenantId" = $2 and id = $3`, [index === 0 ? approvedAt : paidAt, admin.tenantId, row.id]);
        await sql(`update "AuditLog" set "createdAt" = $1 where "tenantId" = $2 and "entityId" = $3`, [invoicedAt, admin.tenantId, invoice.id]);
        invoices++;
    }
    await sql(`update "PayoutCycle" set status = 'CLOSED' where id = $1`, [past.id]);
    // Then up to today: one that has ended, whose payouts can be approved, and the one that runs, with a preview.
    for (let end = 0; end <= Date.now();) {
        const cycle: any = await generateNextPayoutCycle(admin);
        await computePayoutsForCycle(admin, cycle.id);
        end = new Date(cycle.endDate).getTime();
    }
    const payouts = Number((await sql(`select count(*)::int as n from "Payout" where "tenantId" = $1`, [admin.tenantId]))[0].n);
    return { partnerOpportunities: won.length, ledgerEntries: plan.length, payouts, invoices };
}

export async function seedGamification(people: DemoPeople) {
    const admin = people.admin.actor;
    await upsertGamificationSettingsForTenant(admin, {
        participantConfig: { mode: "ALL" },
        redemptionCatalog: [
            { key: "amazon-voucher-500", name: "Amazon voucher ₹500", pointsCost: 500, rewardType: "THIRD_PARTY_REWARD", monetaryAmount: 500, thirdPartyProvider: "Amazon", isActive: true },
            { key: "extra-day-off", name: "Extra day off", pointsCost: 1500, rewardType: "INTERNAL_PERK", isActive: true },
        ],
    } as any);
    const rules: Record<string, string> = {};
    for (const [name, triggerEventType, pointsAwarded] of [["Call logged", "CALL_COMPLETED", 2], ["Counselling or visit logged", "ACTIVITY_CREATED", 5], ["Fee paid", "STAGE_CHANGED", 25]] as const) {
        rules[triggerEventType] = (await createGamificationRuleForTenant(admin, { name, triggerEventType, pointsAwarded, audienceScope: "ALL", isActive: true } as any)).id;
    }
    // Points earned over the last 30 days, dated at insert (the ledger is append-only; the writer stamps now()).
    const touches = await sql<{ id: string; createdBy: string; createdAt: string; systemKey: string | null }>(
        `select a.id, a."createdBy", a."createdAt", t."systemKey" from "Activity" a join "ActivityType" t on t.id = a."typeId"
         where a."tenantId" = $1 and a."createdAt" > now() - interval '30 days' and a."createdBy" = any($2::text[])`,
        [admin.tenantId, [people.priya.userId, people.arjun.userId, people.senior.userId, people.head.userId]]);
    const wins = await sql<{ id: string; ownerId: string; closedAt: string }>(`select o.id, o."ownerId", o."closedAt" from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" where o."tenantId" = $1 and s."isWon" and o."closedAt" > now() - interval '30 days'`, [admin.tenantId]);
    const rows = [
        ...touches.map((touch) => ({ userId: touch.createdBy, ...pointsFor(touch.systemKey), sourceEntityType: "ACTIVITY", sourceEntityId: touch.id, createdAt: touch.createdAt })),
        ...wins.map((win) => ({ userId: win.ownerId, points: 25, triggerEvent: "STAGE_CHANGED", sourceEntityType: "OPPORTUNITY", sourceEntityId: win.id, createdAt: win.closedAt })),
    ];
    for (const row of rows) {
        await sql(`insert into "GamificationPointsLedger" (id, "tenantId", "userId", "gamificationRuleId", points, "entryType", "sourceEntityType", "sourceEntityId", "triggerEvent", "redemptionId", "createdBy", "createdAt") values ($1, $2, $3, $4, $5, 'EARNED', $6, $7, $8, null, $9, $10)`,
            [randomUUID(), admin.tenantId, row.userId, rules[row.triggerEvent] ?? null, row.points, row.sourceEntityType, row.sourceEntityId, row.triggerEvent, admin.id, row.createdAt]);
    }
    await createBadgeForTenant(admin, { name: "Call champion", description: "25 calls logged", criteriaRules: { eventType: "CALL_COMPLETED", threshold: 25 }, iconEmoji: "📞", audienceScope: "ALL" } as any);
    await createBadgeForTenant(admin, { name: "Counselling star", description: "10 counselling sessions or visits", criteriaRules: { eventType: "ACTIVITY_CREATED", threshold: 10 }, iconEmoji: "🎓", audienceScope: "ALL" } as any);
    await createBadgeForTenant(admin, { name: "Closer", description: "3 students paid their fee", criteriaRules: { eventType: "STAGE_CHANGED", threshold: 3 }, iconEmoji: "🏆", audienceScope: "ALL" } as any);
    for (const key of ["priya", "arjun", "senior", "head", "partner"] as const) {
        for (const eventType of ["CALL_COMPLETED", "ACTIVITY_CREATED", "STAGE_CHANGED"]) await evaluateBadgesForEvent(admin, people[key].userId, key === "partner", eventType);
    }
    const badges = Number((await sql(`select count(*)::int as n from "UserBadge" where "tenantId" = $1`, [admin.tenantId]))[0].n);
    return { ledgerEntries: rows.length, badges };
}
