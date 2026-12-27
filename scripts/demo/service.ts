import { randomUUID } from "crypto";
import { createApplication, saveApplicationEligibility, transitionApplication } from "../../src/lib/repositories/applications-postgres";
import { addCommentToCase, createCaseForTenant, updateCaseForTenant } from "../../src/lib/repositories/cases-postgres";
import { createKnowledgeBaseArticleVersion, createKnowledgeBaseCategoryForTenant } from "../../src/lib/repositories/knowledge-base-postgres";
import { int, pick, type Rng } from "./data";
import { istAt, istPast, sql } from "./db";
import type { SeededLead } from "./leads";
import type { SeededOpportunity } from "./opportunities";
import type { DemoPeople } from "./people";
import type { DemoSetup } from "./setup";

export type AppTarget = "Application started" | "Documents submitted" | "Offer issued" | "Fee paid";
export function applicationTarget(opportunityStageIndex: number): AppTarget | null {
    return ({ 2: "Application started", 3: "Documents submitted", 4: "Offer issued", 5: "Fee paid" } as Record<number, AppTarget>)[opportunityStageIndex] ?? null;
}
export function documentStates(target: AppTarget, checklist: Array<{ isRequired: boolean }>, rng: Rng): Array<"MISSING" | "PENDING" | "REJECTED" | "VERIFIED"> {
    return checklist.map((item, index) => {
        if (target === "Offer issued" || target === "Fee paid") return item.isRequired || rng() < 0.5 ? "VERIFIED" : "MISSING";
        if (target === "Documents submitted") return index === 0 ? "PENDING" : item.isRequired ? (rng() < 0.2 ? "REJECTED" : rng() < 0.5 ? "VERIFIED" : "PENDING") : "MISSING";
        return index === 0 ? "PENDING" : "MISSING";
    });
}
export type CaseState = "breached" | "at-risk" | "in-progress" | "resolved";
const CASE_STATES: CaseState[] = ["breached", "at-risk", "in-progress", "resolved"];
export function casePlan(count: number): CaseState[] {
    return Array.from({ length: count }, (_, index) => CASE_STATES[index % CASE_STATES.length]);
}

export async function seedApplications(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], count: number, rng: Rng): Promise<number> {
    const tenantId = people.admin.actor.tenantId;
    const head = people.head.actor;
    const reviewerId = people.head.userId;
    const candidates = opportunities.filter((opportunity) => applicationTarget(opportunity.stageIndex)).slice(0, count);
    for (const [index, opportunity] of candidates.entries()) {
        const lead = leads.find((candidate) => candidate.id === opportunity.leadId)!;
        const target = applicationTarget(opportunity.stageIndex)!;
        const pipeline = setup.pipelines[opportunity.universityN];
        const program = setup.universities.find((university) => university.n === opportunity.universityN)!.programs[pipeline.programName];
        const creator = lead.ownerKey === "partner" ? head : people[lead.ownerKey].actor;
        const { record } = await createApplication(creator, { leadId: lead.id, programId: program.programId, stageId: program.stageIds["Application started"], intakeId: program.intakeId, opportunityId: opportunity.id, requestKey: randomUUID() });
        const applicationId = record.id as string;
        const startedDaysAgo = Math.max(1, Math.min(lead.createdDaysAgo, int(rng, 10, 45)));

        // Raw (c): checklist documents without a real file (as the document smoke does).
        const states = documentStates(target, program.checklist, rng);
        for (const [itemIndex, item] of program.checklist.entries()) {
            const state = states[itemIndex];
            if (state === "MISSING") continue;
            await sql(`insert into "ApplicationDocument" (id, "tenantId", "applicationId", "checklistItemId", name, "uploadStatus", "fileStoragePath", "verificationStatus", "reviewerId", "verifiedAt", "rejectionReason", "createdAt", "updatedAt")
                       values ($1, $2, $3, $4, $5, 'UPLOADED', 'demo/no-file', $6, $7, $8, $9, $10, $10)`,
                [randomUUID(), tenantId, applicationId, item.id, `${item.name}.pdf`, state === "PENDING" ? "PENDING" : state, state === "VERIFIED" ? reviewerId : null, state === "VERIFIED" ? istAt(Math.max(1, startedDaysAgo - 3), 12) : null, state === "REJECTED" ? "Scan is blurred; please upload a clearer copy" : null, istAt(Math.max(1, startedDaysAgo - 1), 15)]);
        }
        const meets = target === "Offer issued" || target === "Fee paid";
        await saveApplicationEligibility(creator, applicationId, { version: 0, facts: { educationLevel: program.minEducation, percentage: meets ? Math.max(lead.twelfthPercent, 72) : lead.twelfthPercent, entranceExams: lead.entranceExam === "None" ? [] : [lead.entranceExam], examInformationProvided: true, notes: "" } });

        let current = program.stageIds["Application started"];
        const move = async (stageName: string, reason: string) => {
            await transitionApplication(head, applicationId, { expectedStageId: current, stageId: program.stageIds[stageName], reason });
            current = program.stageIds[stageName];
        };
        if (target !== "Application started") await move("Documents submitted", "All documents received from the student");
        if (meets) { await move("Under review", "Documents verified"); await move("Offer issued", "Eligibility met; offer letter issued"); }
        if (target === "Fee paid") await move("Fee paid", "First-semester fee received");

        // Raw (a): spread the application's history over its weeks.
        await sql(`update "Application" set "createdAt" = $1, "updatedAt" = $1 where id = $2`, [istPast(startedDaysAgo, 11, index % 60), applicationId]);
        const history = await sql<{ id: string }>(`select id from "ApplicationStageHistory" where "applicationId" = $1 order by "changedAt", id`, [applicationId]);
        for (const [step, row] of history.entries()) await sql(`update "ApplicationStageHistory" set "changedAt" = $1 where id = $2`, [istAt(Math.max(1, startedDaysAgo - step * 4), 12, step * 7), row.id]);
    }
    return candidates.length;
}

const CASE_SUBJECTS: Array<[string, keyof DemoSetup["cases"]["types"]]> = [
    ["Fee receipt not received after payment", "Fee & refunds"], ["Refund of application fee", "Fee & refunds"], ["Aadhaar copy rejected; how to re-upload?", "Documents"],
    ["Offer letter has a spelling mistake in the name", "Documents"], ["Hostel room allocation for first year", "Hostel & transport"], ["Bus route from Whitefield to campus", "Hostel & transport"],
    ["Status of merit scholarship application", "Scholarship query"], ["Can I switch from BBA to B.Com (Hons)?", "General Inquiry"],
];

export async function seedCases(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], count: number, rng: Rng): Promise<number> {
    const head = people.head.actor;
    const advanced = leads.filter((lead) => ["COUNSELLED", "QUALIFIED", "APPLICATION_STARTED", "CONVERTED"].includes(lead.statusKey));
    const { statuses, priorities, types, queueId } = setup.cases;
    for (const [index, state] of casePlan(count).entries()) {
        const lead = advanced[index % advanced.length];
        const opportunity = opportunities.find((candidate) => candidate.leadId === lead.id);
        const [subject, type] = CASE_SUBJECTS[index % CASE_SUBJECTS.length];
        const priority = state === "breached" ? pick(rng, ["High", "Urgent"] as const) : pick(rng, ["Low", "Medium", "Medium", "High"] as const);
        // P5 fills the requester (name, email, phone) from the lead.
        const created: any = await createCaseForTenant(head, { subject, description: `${subject}${/[.?!]$/.test(subject) ? "" : "."} Raised by ${lead.name} over the phone.`, typeId: types[type], priorityId: priorities[priority], queueId, relatedLeadId: lead.id, relatedOpportunityId: opportunity?.id ?? null });
        const responseMinutes = priority === "Urgent" ? 30 : 60;
        const resolutionMinutes = priority === "Urgent" ? 240 : 1440;
        // Breached: well past due. At risk: answered, with the resolution due in about 40 minutes.
        // The rest are inside their SLA (a resolved case was resolved half-way through it).
        const ageMinutes = state === "breached" ? int(rng, 30, 72) * 60 : state === "at-risk" ? resolutionMinutes - 40 : state === "in-progress" ? int(rng, 120, 1200) : int(rng, 14, 120) * 60;
        const createdAt = new Date(Date.now() - ageMinutes * 60_000);
        const due = (minutes: number) => new Date(createdAt.getTime() + minutes * 60_000).toISOString();
        // Resolved cases lose their requester contacts before they are resolved, so the worker's
        // survey job never finds anyone to write to, not even between the two steps.
        if (state === "resolved") await sql(`update "Case" set "requesterEmail" = null, "requesterPhone" = null where id = $1`, [created.id]);
        if (state !== "breached") {
            await addCommentToCase(head, created.id, { body: "Thanks for writing in. We are checking with the accounts team and will update you shortly.", isInternal: false });
            await addCommentToCase(head, created.id, { body: "Accounts confirmed the payment on the gateway report.", isInternal: true });
            await updateCaseForTenant(head, created.id, { statusId: state === "resolved" ? statuses.Resolved : statuses["In Progress"], resolutionNotes: state === "resolved" ? "Receipt re-sent and confirmed with the student." : null });
        }
        // Raw (a): the SLA timeline for this case's state.
        await sql(`update "Case" set "createdAt" = $1, "updatedAt" = $1, "firstResponseDueAt" = $2, "resolutionDueAt" = $3,
                   "firstRespondedAt" = case when $4 then $5::timestamptz else null end,
                   "resolvedAt" = case when $6 then $7::timestamptz else null end, "closedAt" = case when $6 then $7::timestamptz else null end,
                   "requesterEmail" = case when $6 then null else "requesterEmail" end, "requesterPhone" = case when $6 then null else "requesterPhone" end
                   where id = $8`,
            [createdAt.toISOString(), due(responseMinutes), due(resolutionMinutes), state !== "breached", due(responseMinutes / 2), state === "resolved", due(resolutionMinutes / 2), created.id]);
        await sql(`update "CaseComment" set "createdAt" = $1 where "caseId" = $2`, [due(responseMinutes / 2), created.id]);
    }
    return count;
}

const ARTICLES: Array<[string, string, string]> = [
    ["Admissions", "How to apply: step by step", "1. Register on the portal.\n2. Choose your program and intake.\n3. Upload your Class 12 marksheet, ID proof and photo.\n4. Pay the application fee of ₹1,500.\n\nYou will hear from your counsellor within two working days."],
    ["Admissions", "Eligibility for MBA programs", "A bachelor's degree with at least 50% marks, and a CAT, MAT or CMAT score. Final-year students may apply provisionally."],
    ["Fees & scholarships", "Fee instalment plans", "Tuition can be paid in two instalments per year. Education-loan letters are issued within 3 working days of the offer."],
    ["Fees & scholarships", "Merit scholarship rules", "Students with 90% or more in Class 12 receive a 25% tuition waiver for the first year, renewed on a CGPA of 8 or more."],
    ["Documents", "Accepted documents and formats", "PDF, PNG or JPEG up to 5 MB. Aadhaar or passport as ID proof. Scans must be clear and in colour."],
    ["Documents", "Why was my document rejected?", "The most common reasons are blurred scans, cropped edges and name mismatches. Upload a clear copy from the application page."],
];
export async function seedKnowledgeBase(people: DemoPeople): Promise<number> {
    const admin = people.admin.actor;
    const categories: Record<string, string> = {};
    for (const [order, name] of ["Admissions", "Fees & scholarships", "Documents"].entries()) categories[name] = (await createKnowledgeBaseCategoryForTenant(admin, { name, order })).id;
    for (const [category, title, body] of ARTICLES) await createKnowledgeBaseArticleVersion(admin, { title, body, categoryId: categories[category], visibility: category === "Documents" ? "EXTERNAL" : "INTERNAL" });
    return ARTICLES.length;
}
