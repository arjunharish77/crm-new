import { createOpportunityForTenant } from "../../src/lib/repositories/opportunities-postgres";
import { PROGRAM_FEES, type OpportunitySpec } from "./data";
import { istPast, sql } from "./db";
import type { SeededLead } from "./leads";
import type { DemoPeople, DemoPersonKey } from "./people";
import { LOST_REASONS, WON_REASONS, type DemoSetup } from "./setup";

export function stagePath(stageIndex: number): number[] {
    if (stageIndex === 6) return [0, 1, 6];
    return Array.from({ length: stageIndex + 1 }, (_, index) => index);
}
export function stageTimeline(createdDaysAgo: number, steps: number): number[] {
    if (steps <= 1) return [createdDaysAgo];
    const span = Math.floor(createdDaysAgo * 0.9);
    return Array.from({ length: steps }, (_, index) => createdDaysAgo - Math.round((span * index) / (steps - 1)));
}
const dateOnly = (daysFromNow: number) => { const date = new Date(); date.setUTCDate(date.getUTCDate() + daysFromNow); return date.toISOString().slice(0, 10); };

export type SeededOpportunity = OpportunitySpec & { id: string; leadId: string; ownerKey: DemoPersonKey; ownerId: string; typeId: string; stageId: string; closedDaysAgo: number | null };
export async function seedOpportunities(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], specs: OpportunitySpec[]): Promise<SeededOpportunity[]> {
    const admin = people.admin.actor;
    const seeded: SeededOpportunity[] = [];
    for (const [index, spec] of specs.entries()) {
        const lead = leads[spec.leadIndex];
        const pipeline = setup.pipelines[spec.universityN];
        const opportunity: any = await createOpportunityForTenant(admin, {
            leadId: lead.id, opportunityTypeId: pipeline.typeId, stageId: pipeline.stageIds[0], title: spec.title,
            amount: spec.amountInr, expectedCloseDate: dateOnly(spec.closeInDays), priority: spec.amountInr >= 1_000_000 ? "HIGH" : "MEDIUM",
            customFields: { scholarship_requested: spec.amountInr < PROGRAM_FEES[pipeline.programName] },
        });
        const path = stagePath(spec.stageIndex);
        const days = stageTimeline(spec.createdDaysAgo, path.length);
        const at = (step: number) => istPast(days[step], 10 + ((index + step) % 8), (index * 11) % 60);
        const finalStageId = pipeline.stageIds[path[path.length - 1]];
        const closed = spec.stageIndex >= 5;
        const changedBy = lead.ownerKey === "partner" ? admin.id : lead.ownerId;
        // Raw SQL: the create path ignores owners and stamps now(), so owner, final stage and dated history are set here.
        await sql(`update "Opportunity" set "ownerId" = $1, "stageId" = $2, "createdAt" = $3, "updatedAt" = $4 where id = $5 and "tenantId" = $6`, [lead.ownerId, finalStageId, at(0), at(path.length - 1), opportunity.id, admin.tenantId]);
        await sql(`update "Opportunity" set "closedAt" = $1 where id = $2 and "tenantId" = $3`, [closed ? at(path.length - 1) : null, opportunity.id, admin.tenantId]);
        await sql(`delete from "OpportunityStageHistory" where "opportunityId" = $1 and "tenantId" = $2`, [opportunity.id, admin.tenantId]);
        for (let step = 0; step < path.length; step++) {
            await sql(`insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById", "changedAt", reason) values (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7)`,
                [admin.tenantId, opportunity.id, step === 0 ? null : pipeline.stageIds[path[step - 1]], pipeline.stageIds[path[step]], changedBy, at(step), path[step] === 6 ? LOST_REASONS[[0, 1, 0, 2, 0, 1, 3][index % 7]] : path[step] === 5 ? WON_REASONS[[0, 1, 0, 2][index % 4]] : null]);
        }
        await sql(`insert into "AssignmentLog" (id, "tenantId", "entityType", "entityId", "assignedToId", "assignedById", reason, "assignedAt") values (gen_random_uuid()::text, $1, 'OPPORTUNITY', $2, $3, $4, 'Lead owner', $5)`, [admin.tenantId, opportunity.id, lead.ownerId, admin.id, at(0)]);
        await sql(`update "AuditLog" set "createdAt" = $1 where "tenantId" = $2 and "entityId" = $3 and action = 'CREATE'`, [at(0), admin.tenantId, opportunity.id]);
        seeded.push({ ...spec, id: opportunity.id, leadId: lead.id, ownerKey: lead.ownerKey, ownerId: lead.ownerId, typeId: pipeline.typeId, stageId: finalStageId, closedDaysAgo: closed ? days[path.length - 1] : null });
    }
    return seeded;
}
