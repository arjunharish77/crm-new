import { createLeadForTenant } from "../../src/lib/repositories/leads-postgres";
import type { LeadSpec } from "./data";
import { istPast, sql } from "./db";
import type { DemoPeople, DemoPersonKey } from "./people";

export const OWNER_SLOTS: readonly DemoPersonKey[] = ["priya", "arjun", "senior"];
export function leadOwnerKey(spec: LeadSpec): DemoPersonKey {
    return spec.source === "Partner" ? "partner" : OWNER_SLOTS[spec.ownerSlot % OWNER_SLOTS.length];
}
export function leadPayload(spec: LeadSpec): Record<string, unknown> {
    return {
        name: spec.name, email: spec.email, phone: spec.phone, source: spec.source, status: spec.statusKey,
        customFields: {
            course_interest: spec.course, city: spec.city, state: spec.state, twelfth_percentage: spec.twelfthPercent,
            budget_inr: spec.budgetInr, preferred_intake: spec.intake, parent_phone: spec.parentPhone, entrance_exam: spec.entranceExam,
        },
    };
}
export function createdAtFor(index: number, daysAgo: number): string {
    return istPast(daysAgo, 9 + ((index * 7) % 11), (index * 13) % 60);
}

export type SeededLead = LeadSpec & { id: string; ownerKey: DemoPersonKey; ownerId: string; createdAt: string };
export async function seedLeads(people: DemoPeople, specs: LeadSpec[]): Promise<SeededLead[]> {
    const admin = people.admin.actor;
    const seeded: SeededLead[] = [];
    for (const [index, spec] of specs.entries()) {
        const lead: any = await createLeadForTenant({ ...admin, bulkCreate: true }, leadPayload(spec));
        const ownerKey = leadOwnerKey(spec);
        const ownerId = people[ownerKey].userId;
        const createdAt = createdAtFor(index, spec.createdDaysAgo);
        // Raw SQL: the create path stamps now() and ignores owners, so owner, creator and dates are set here.
        await sql(`update "Lead" set "ownerId" = $1, "createdBy" = $1, "createdAt" = $2, "updatedAt" = $2 where id = $3 and "tenantId" = $4`, [ownerId, createdAt, lead.id, admin.tenantId]);
        await sql(`insert into "AssignmentLog" (id, "tenantId", "entityType", "entityId", "assignedToId", "assignedById", reason, "assignedAt") values (gen_random_uuid()::text, $1, 'LEAD', $2, $3, $4, $5, $6)`,
            [admin.tenantId, lead.id, ownerId, admin.id, ownerKey === "partner" ? "Partner lead" : "Assigned to counsellor", createdAt]);
        await sql(`update "AuditLog" set "createdAt" = $1 where "tenantId" = $2 and "entityId" = $3 and action = 'CREATE'`, [createdAt, admin.tenantId, lead.id]);
        seeded.push({ ...spec, id: lead.id, ownerKey, ownerId, createdAt });
    }
    return seeded;
}
