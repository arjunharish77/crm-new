import { createLeadStatusForTenant, reorderLeadStatusesForTenant, updateLeadStatusForTenant } from "../../src/lib/repositories/lead-statuses-postgres";
import { createCustomFieldForTenant, createOpportunityTypeConfigForTenant, updateOpportunityTypeConfigForTenant } from "../../src/lib/server/admin-modules";
import { createActivityTypeForTenant, ensureSystemActivityType } from "../../src/lib/server/crm";
import { createCatalogEntityForTenant } from "../../src/lib/repositories/catalog-postgres";
import { createStageForType, updateStage } from "../../src/lib/repositories/stages-postgres";
import { createDispositionGroupForTenant, createDispositionOutcomeForTenant } from "../../src/lib/server/dispositions";
import { createCaseQueueForTenant, createCaseSlaPolicyForTenant, createCaseTypeForTenant, ensureCaseDefaultsForTenant, setCaseQueueMembers } from "../../src/lib/repositories/cases-postgres";
import { COURSES, ENTRANCE_EXAMS, INTAKES, PROGRAM_FEES, PROGRAM_LEVEL, UNIVERSITIES } from "./data";
import { sql } from "./db";
import type { DemoPeople } from "./people";

export const ADMISSIONS_STATUSES: ReadonlyArray<{ key: string; label: string; category: "OPEN" | "CONVERTED" | "LOST"; tone: string; existing: boolean }> = [
    { key: "NEW", label: "New enquiry", category: "OPEN", tone: "info", existing: true },
    { key: "CONTACTED", label: "Contacted", category: "OPEN", tone: "neutral", existing: true },
    { key: "COUNSELLING_SCHEDULED", label: "Counselling scheduled", category: "OPEN", tone: "accent", existing: false },
    { key: "COUNSELLED", label: "Counselled", category: "OPEN", tone: "accent", existing: false },
    { key: "QUALIFIED", label: "Qualified", category: "OPEN", tone: "success", existing: true },
    { key: "APPLICATION_STARTED", label: "Application started", category: "OPEN", tone: "warning", existing: false },
    { key: "CONVERTED", label: "Enrolled", category: "CONVERTED", tone: "success", existing: true },
    { key: "LOST", label: "Not interested", category: "LOST", tone: "danger", existing: true },
];
export const OPPORTUNITY_STAGES: ReadonlyArray<{ name: string; kind: "OPEN" | "WON" | "LOST"; probability: number }> = [
    { name: "Enquiry", kind: "OPEN", probability: 10 },
    { name: "Counselling done", kind: "OPEN", probability: 25 },
    { name: "Application started", kind: "OPEN", probability: 40 },
    { name: "Documents submitted", kind: "OPEN", probability: 60 },
    { name: "Offer issued", kind: "OPEN", probability: 80 },
    { name: "Fee paid", kind: "WON", probability: 100 },
    { name: "Lost", kind: "LOST", probability: 0 },
];
/** What the stages ask: reasons to choose from, a field to fill in first, and how long an opportunity should stay. */
export const WON_REASONS = ["Good placements", "Scholarship offered", "Close to home"] as const;
export const LOST_REASONS = ["Fees too high", "Chose another university", "Not eligible", "Postponed to a later intake"] as const;
const STAGE_RULES: Record<string, { required?: string[]; reasons?: readonly string[]; days?: number }> = {
    Enquiry: { days: 30 }, "Documents submitted": { days: 30 }, "Offer issued": { required: ["amount", "expectedCloseDate"], days: 21 }, "Fee paid": { reasons: WON_REASONS }, Lost: { reasons: LOST_REASONS },
};
export const APPLICATION_STAGES: ReadonlyArray<{ name: string; order: number; isClosed?: boolean; isWon?: boolean; requiresVerifiedDocuments?: boolean; requiresEligibility?: boolean }> = [
    { name: "Application started", order: 1 },
    { name: "Documents submitted", order: 2 },
    { name: "Under review", order: 3, requiresVerifiedDocuments: true },
    { name: "Offer issued", order: 4, requiresEligibility: true },
    { name: "Fee paid", order: 5, isWon: true },
    { name: "Withdrawn", order: 6, isClosed: true },
];
export const CHECKLIST: ReadonlyArray<{ name: string; isRequired: boolean; postgraduateOnly?: boolean }> = [
    { name: "Class 12 marksheet", isRequired: true },
    { name: "Graduation marksheet", isRequired: true, postgraduateOnly: true },
    { name: "ID proof (Aadhaar)", isRequired: true },
    { name: "Passport-size photo", isRequired: true },
    { name: "Entrance exam scorecard", isRequired: false },
];

export type ProgramRef = { programId: string; programName: string; level: "UNDERGRADUATE" | "POSTGRADUATE"; stageIds: Record<string, string>; checklist: Array<{ id: string; name: string; isRequired: boolean }>; intakeId: string; minEducation: "CLASS_12" | "BACHELORS" };
export type DemoSetup = {
    universities: Array<{ n: number; universityId: string; programs: Record<string, ProgramRef> }>;
    pipelines: Record<number, { typeId: string; programName: string; stageIds: string[] }>;
    activityTypes: { call: string; counselling: string; campusVisit: string; parentMeeting: string; whatsapp: string };
    outcomes: { interested: string; wantsVisit: string; callBack: string; notInterested: string; noAnswer: string; busy: string; wrongNumber: string };
    dispositionGroupId: string;
    cases: { types: Record<"General Inquiry" | "Fee & refunds" | "Documents" | "Hostel & transport" | "Scholarship query", string>; priorities: Record<"Low" | "Medium" | "High" | "Urgent", string>; statuses: Record<"Open" | "In Progress" | "Resolved" | "Closed", string>; queueId: string };
};

async function configureStatuses(admin: any) {
    const existing = await sql<{ id: string; key: string }>(`select id, key from "LeadStatusDefinition" where "tenantId" = $1`, [admin.tenantId]);
    for (const status of ADMISSIONS_STATUSES) {
        const row = existing.find((candidate) => candidate.key === status.key);
        if (row) await updateLeadStatusForTenant(admin, row.id, { label: status.label, tone: status.tone });
        else await createLeadStatusForTenant(admin, { key: status.key, label: status.label, category: status.category, tone: status.tone });
    }
    const all = await sql<{ id: string; key: string }>(`select id, key from "LeadStatusDefinition" where "tenantId" = $1`, [admin.tenantId]);
    await reorderLeadStatusesForTenant(admin, ADMISSIONS_STATUSES.map((status) => all.find((row) => row.key === status.key)!.id));
}

async function configureFields(admin: any) {
    const fields = [
        { key: "course_interest", label: "Course of interest", type: "SELECT", options: [...COURSES] },
        { key: "city", label: "City", type: "TEXT" },
        { key: "state", label: "State", type: "TEXT" },
        { key: "twelfth_percentage", label: "Class 12 %", type: "NUMBER" },
        { key: "budget_inr", label: "Budget (INR)", type: "CURRENCY" },
        { key: "preferred_intake", label: "Preferred intake", type: "SELECT", options: [...INTAKES] },
        { key: "parent_phone", label: "Parent's phone", type: "PHONE" },
        { key: "entrance_exam", label: "Entrance exam", type: "SELECT", options: [...ENTRANCE_EXAMS] },
    ];
    for (const [order, field] of fields.entries()) await createCustomFieldForTenant(admin, { objectType: "LEAD", ...field, order });
    await createCustomFieldForTenant(admin, { objectType: "OPPORTUNITY", key: "scholarship_requested", label: "Scholarship requested", type: "CHECKBOX", order: 0 });
}

async function configureCatalog(admin: any) {
    const universities: DemoSetup["universities"] = [];
    for (const spec of UNIVERSITIES) {
        const university = await createCatalogEntityForTenant(admin, "universities", { name: spec.name, city: spec.city, country: "India", code: `U${spec.n}`, order: spec.n });
        const programs: Record<string, ProgramRef> = {};
        for (const [order, programName] of spec.programs.entries()) {
            const level = PROGRAM_LEVEL[programName];
            const months = level === "POSTGRADUATE" ? 24 : programName === "B.Tech CSE" ? 48 : 36;
            const program = await createCatalogEntityForTenant(admin, "programs", { parentId: university.id, name: programName, level, durationMonths: months, order });
            await createCatalogEntityForTenant(admin, "courses", { parentId: program.id, name: `${programName} (full time)`, code: `${spec.n}-${order}` });
            const intake = await createCatalogEntityForTenant(admin, "intakes", { parentId: program.id, name: "Aug 2026", startDate: "2026-08-01", endDate: level === "POSTGRADUATE" ? "2028-06-30" : "2029-06-30", applicationDeadline: "2026-07-15", capacity: 120 });
            if (programName === "MBA") await createCatalogEntityForTenant(admin, "intakes", { parentId: program.id, name: "Jan 2027", startDate: "2027-01-10", applicationDeadline: "2026-12-20", capacity: 60 });
            await createCatalogEntityForTenant(admin, "fee-plans", { parentId: program.id, intakeId: intake.id, name: "Standard", currency: "INR", applicationFee: 1500, admissionFee: 25000, tuitionFeeTotal: PROGRAM_FEES[programName] });
            await createCatalogEntityForTenant(admin, "scholarship-rules", { parentId: program.id, name: "Merit scholarship (90%+)", discountType: "PERCENTAGE", discountValue: 25 });
            const minEducation = level === "POSTGRADUATE" ? "BACHELORS" : "CLASS_12";
            await createCatalogEntityForTenant(admin, "eligibility-rules", { parentId: program.id, name: `${programName} eligibility`, minEducationLevel: minEducation, minPercentage: level === "POSTGRADUATE" ? 50 : 60 });
            const stageIds: Record<string, string> = {};
            for (const stage of APPLICATION_STAGES) stageIds[stage.name] = (await createCatalogEntityForTenant(admin, "application-stages", { parentId: program.id, ...stage, slaDays: 7 })).id;
            const checklist: ProgramRef["checklist"] = [];
            for (const [itemOrder, item] of CHECKLIST.entries()) {
                if ("postgraduateOnly" in item && item.postgraduateOnly && level !== "POSTGRADUATE") continue;
                const row = await createCatalogEntityForTenant(admin, "application-checklists", { parentId: program.id, name: item.name, isRequired: item.isRequired, order: itemOrder });
                checklist.push({ id: row.id, name: item.name, isRequired: item.isRequired });
            }
            programs[programName] = { programId: program.id, programName, level, stageIds, checklist, intakeId: intake.id, minEducation };
        }
        universities.push({ n: spec.n, universityId: university.id, programs });
    }
    return universities;
}

async function configurePipelines(admin: any, universities: DemoSetup["universities"]) {
    const pipelines: DemoSetup["pipelines"] = {};
    const standard = await sql<{ id: string }>(`select id from "OpportunityType" where "tenantId" = $1`, [admin.tenantId]);
    for (const spec of UNIVERSITIES) {
        const program = universities.find((university) => university.n === spec.n)!.programs[spec.flagship];
        const type = await createOpportunityTypeConfigForTenant(admin, { name: `${spec.name} – ${spec.flagship}`, description: `${spec.flagship} admissions at ${spec.name}, ${spec.city}`, programId: program.programId, order: spec.n });
        // New/Won/Lost were added by the type; rename them, then add the open stages in between.
        const seeded = await sql<{ id: string; name: string }>(`select id, name from "StageDefinition" where "opportunityTypeId" = $1`, [type.id]);
        const rename = { New: "Enquiry", Won: "Fee paid", Lost: "Lost" } as Record<string, string>;
        for (const stage of seeded) if (rename[stage.name] && rename[stage.name] !== stage.name) await updateStage(admin, type.id, stage.id, { name: rename[stage.name] });
        for (const stage of OPPORTUNITY_STAGES.slice(1, 5)) await createStageForType(admin, type.id, { name: stage.name, kind: "OPEN", probability: stage.probability });
        await updateStage(admin, type.id, seeded.find((stage) => stage.name === "New")!.id, { probability: 10 });
        const stages = await sql<{ id: string; name: string }>(`select id, name from "StageDefinition" where "opportunityTypeId" = $1`, [type.id]);
        for (const stage of stages) if (STAGE_RULES[stage.name]) await updateStage(admin, type.id, stage.id, { rules: STAGE_RULES[stage.name] });
        pipelines[spec.n] = { typeId: type.id, programName: spec.flagship, stageIds: OPPORTUNITY_STAGES.map((stage) => stages.find((row) => row.name === stage.name)!.id) };
    }
    for (const row of standard) await updateOpportunityTypeConfigForTenant(admin, row.id, { isActive: false });
    return pipelines;
}

export async function configureDemoWorkspace(people: DemoPeople): Promise<DemoSetup> {
    const admin = people.admin.actor;
    await configureStatuses(admin);
    await configureFields(admin);
    const activityTypes = {
        call: await ensureSystemActivityType(admin, "CALL"),
        counselling: (await createActivityTypeForTenant(admin, { name: "Counselling session", icon: "graduation-cap", color: "#2563eb", defaultOutcome: "SUCCESS" })).id,
        campusVisit: (await createActivityTypeForTenant(admin, { name: "Campus visit", icon: "building", color: "#16a34a" })).id,
        parentMeeting: (await createActivityTypeForTenant(admin, { name: "Parent meeting", icon: "users", color: "#9333ea" })).id,
        whatsapp: (await createActivityTypeForTenant(admin, { name: "WhatsApp follow-up", icon: "message-circle", color: "#22c55e" })).id,
    };
    const universities = await configureCatalog(admin);
    const pipelines = await configurePipelines(admin, universities);

    const group = await createDispositionGroupForTenant(admin, { name: "Admissions calls", order: 1 });
    const outcome = (name: string, extra: Record<string, unknown> = {}) => createDispositionOutcomeForTenant(admin, group.id, { name, ...extra }).then((row: any) => row.id as string);
    // "Interested" is an answer on its own; "Wants a campus visit" is an optional detail. Since the 16 Dec
    // disposition rules a sub-outcome is required by default when an outcome has one, which refused the
    // demo's plain "Interested" calls (DISPOSITION_SUB_OUTCOME_REQUIRED, fixed 22 Dec 2026).
    const interested = await outcome("Interested", { order: 1, subOutcomeRequired: false });
    const outcomes = {
        interested,
        wantsVisit: await outcome("Wants a campus visit", { parentOutcomeId: interested }),
        callBack: await outcome("Call back later", { order: 2, requiredFields: ["callbackAt"] }),
        notInterested: await outcome("Not interested", { order: 3, requiredFields: ["reasonLost"] }),
        noAnswer: await outcome("No answer", { order: 4 }),
        busy: await outcome("Busy", { order: 5 }),
        wrongNumber: await outcome("Wrong number", { order: 6 }),
    };

    await ensureCaseDefaultsForTenant(admin.tenantId);
    for (const name of ["Fee & refunds", "Documents", "Hostel & transport", "Scholarship query"]) await createCaseTypeForTenant(admin, { name });
    const queue = await createCaseQueueForTenant(admin, { name: "Student support", description: "Questions from applicants and parents" });
    await setCaseQueueMembers(admin, queue.id, [people.head.userId, people.senior.userId]);
    const named = async (table: string) => Object.fromEntries((await sql<{ id: string; name: string }>(`select id, name from "${table}" where "tenantId" = $1`, [admin.tenantId])).map((row) => [row.name, row.id]));
    const priorities = await named("CasePriority");
    await createCaseSlaPolicyForTenant(admin, { name: "Urgent: 30 min / 4 h", casePriorityId: priorities.Urgent, firstResponseMinutes: 30, resolutionMinutes: 240, isActive: true });
    return {
        universities, pipelines, activityTypes, outcomes, dispositionGroupId: group.id,
        cases: { types: (await named("CaseType")) as any, priorities: priorities as any, statuses: (await named("CaseStatus")) as any, queueId: queue.id },
    };
}
