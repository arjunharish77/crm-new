import { randomUUID } from "crypto";
import { upsertCommunicationTemplateForTenant } from "../../src/lib/server/communications";
import { assertLegacyEmailLaunchAllowed, updateMarketingCampaignStatusForTenant, upsertMarketingCampaignForTenant } from "../../src/lib/server/marketing-communications";
import { CampaignServiceError, createCampaign } from "../../src/lib/server/communication-campaigns";
import { CommGateError } from "../../src/lib/server/comm-gates";
import { createJourneyForTenant } from "../../src/lib/server/marketing-journeys";
import { createAutomationForTenant, updateAutomationForTenant } from "../../src/lib/repositories/automations-postgres";
import { createFormForTenant, updateFormForTenant } from "../../src/lib/repositories/forms-postgres";
import { createCustomReportForTenant, createDashboardWidgetForTenant } from "../../src/lib/repositories/reports-dashboards-postgres";
import { seedDashboardPresetForTenant } from "../../src/lib/server/crm";
import { createSavedViewForTenant } from "../../src/lib/repositories/views-postgres";
import { createLeadListForTenant } from "../../src/lib/repositories/lead-lists-postgres";
import { createAssignmentRuleForTenant, createLeadScoringRuleForTenant, recomputeLeadScoresForTenant } from "../../src/lib/server/admin-modules";
import { COURSES, int, type Rng } from "./data";
import { istAt, sql } from "./db";
import type { SeededLead } from "./leads";
import type { DemoPeople } from "./people";
import type { DemoSetup } from "./setup";

export const SAFE_LIVE_STEP_TYPES: ReadonlySet<string> = new Set(["trigger", "create_task", "notify_user", "update_field"]);
export type DemoAutomation = { name: string; live: boolean; trigger: { type: string; conditions?: unknown[] }; steps: Array<{ type: string; [key: string]: unknown }> };
export const DEMO_AUTOMATIONS: readonly DemoAutomation[] = [
    { name: "Walk-in: call within the hour", live: true, trigger: { type: "LEAD_CREATED", conditions: [{ field: "source", operator: "equals", value: "Walk-in" }] }, steps: [{ type: "create_task", label: "Create task", title: "Call the walk-in student within the hour", priority: "HIGH" }] },
    { name: "Fee paid: welcome email (draft)", live: false, trigger: { type: "STAGE_CHANGED" }, steps: [{ type: "send_email", label: "Send email", channel: "EMAIL", subject: "Welcome to the 2026 batch!", body: "Hi {{lead.name}}, your seat is confirmed." }] },
    { name: "No answer twice: WhatsApp nudge (draft)", live: false, trigger: { type: "DISPOSITION_SELECTED" }, steps: [{ type: "send_email", label: "Send WhatsApp", channel: "WHATSAPP", body: "Hi {{lead.name}}, we tried calling you about your application. Reply with a good time to call." }] },
    { name: "Lost: ask for feedback (draft)", live: false, trigger: { type: "LEAD_UPDATED", conditions: [{ field: "status", operator: "equals", value: "LOST" }] }, steps: [{ type: "create_task", label: "Create task", title: "Ask why the student chose another college", priority: "LOW" }] },
];
export function automationWorkflow(automation: DemoAutomation) {
    const nodes = [{ id: "n0", type: "trigger", position: { x: 0, y: 0 }, data: { type: "trigger", label: automation.trigger.type } },
        ...automation.steps.map((step, index) => ({ id: `n${index + 1}`, type: step.type, position: { x: 0, y: (index + 1) * 140 }, data: { ...step } }))];
    const edges = nodes.slice(1).map((node, index) => ({ id: `e${index}`, source: nodes[index].id, target: node.id }));
    return { nodes, edges };
}

export type RecipientOutcome = { status: "SENT" | "FAILED" | "SUPPRESSED"; event: "OPENED" | "CLICKED" | null };
export function campaignHistoryPlan(count: number, rng: Rng): RecipientOutcome[] {
    return Array.from({ length: count }, () => {
        const roll = rng();
        if (roll < 0.03) return { status: "FAILED" as const, event: null };
        if (roll < 0.06) return { status: "SUPPRESSED" as const, event: null };
        const engagement = rng();
        return { status: "SENT" as const, event: engagement < 0.15 ? "CLICKED" as const : engagement < 0.48 ? "OPENED" as const : null };
    });
}

async function finishedCampaignHistory(tenantId: string, campaignId: string, templateId: string, recipients: SeededLead[], createdBy: string, rng: Rng) {
    // Raw SQL: what a finished send leaves behind, as terminal rows the worker never picks up (never QUEUED/SENDING).
    const sentAt = istAt(12, 10, 0);
    for (const [index, outcome] of campaignHistoryPlan(recipients.length, rng).entries()) {
        const lead = recipients[index];
        const outboxId = randomUUID();
        await sql(`insert into "CommunicationOutbox" (id, "tenantId", channel, "templateId", recipient, subject, body, payload, status, attempts, "nextAttemptAt", "sentAt", error, "sourceType", "sourceId", "entityType", "entityId", "createdBy", "createdAt", "updatedAt")
                   values ($1, $2, 'EMAIL', $3, $4, $5, $6, '{}'::jsonb, $7, 1, $8, $9, $10, 'MARKETING_CAMPAIGN', $11, 'LEAD', $12, $13, $8, $8)`,
            [outboxId, tenantId, templateId, lead.email, "Last 30 seats: MBA Aug 2026", "Applications close on 15 July.", outcome.status, sentAt, outcome.status === "SENT" ? sentAt : null, outcome.status === "FAILED" ? "Mailbox unavailable" : null, campaignId, lead.id, createdBy]);
        await sql(`insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "outboxId", metadata, "createdAt", "updatedAt") values ($1, $2, $3, 'LEAD', $4, $5, $6, $7, '{}'::jsonb, $8, $8)`,
            [randomUUID(), tenantId, campaignId, lead.id, lead.email, outcome.status, outboxId, sentAt]);
        if (outcome.event) {
            await sql(`insert into "CommunicationDeliveryEvent" (id, "tenantId", "outboxId", channel, "eventType", "providerMessageId", "providerPayload", "entityType", "entityId", "occurredAt", "createdAt") values ($1, $2, $3, 'EMAIL', $4, null, '{}'::jsonb, 'LEAD', $5, $6, $6)`,
                [randomUUID(), tenantId, outboxId, outcome.event, lead.id, istAt(12 - int(rng, 0, 3), 14, int(rng, 0, 59))]);
        }
    }
}

/**
 * Whether this workspace may still create legacy EMAIL campaigns. Once COMMUNICATIONS_EMAIL_CAMPAIGNS is on (or
 * its email is routed to SES) email campaigns live on the Communications engine (P3 WP-3A, one path per
 * campaign) and the legacy create is refused with LEGACY_EMAIL_CAMPAIGNS_MOVED.
 */
export async function legacyEmailCampaignsAllowed(tenantId: string): Promise<boolean> {
    try {
        await assertLegacyEmailLaunchAllowed(tenantId, "EMAIL");
        return true;
    } catch (error) {
        if (error instanceof Error && error.message === "LEGACY_EMAIL_CAMPAIGNS_MOVED") return false;
        throw error;
    }
}

/**
 * An email campaign DRAFT on the Communications engine (COMM_V1). A draft never sends: it has no frozen
 * version, audience snapshot or run until someone approves and starts it. Returns null when the engine's
 * gates refuse (for example the platform switch is off); the legacy email part is then skipped.
 */
async function engineEmailDraft(actor: any, input: Record<string, unknown>): Promise<{ id: string } | null> {
    try {
        return (await createCampaign(actor, input)).campaign as { id: string };
    } catch (error) {
        if (error instanceof CommGateError || error instanceof CampaignServiceError) return null;
        throw error;
    }
}

export async function seedGrowth(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], formSubmissions: number, rng: Rng) {
    const admin = people.admin.actor;
    const tenantId = admin.tenantId;
    const counts = { campaigns: 0, automations: 0, forms: 0, submissions: 0, reports: 0, widgets: 0, views: 0, lists: 0, rules: 0, scoringRules: 0 };

    // Lists (also the campaign and journey audiences).
    const mbaLeads = leads.filter((lead) => lead.course === "MBA");
    const shortlist: any = await createLeadListForTenant(admin, { name: "MBA 2026 shortlist", description: "Students interested in MBA for the Aug 2026 intake", type: "STATIC", leadIds: mbaLeads.map((lead) => lead.id) } as any);
    await createLeadListForTenant(admin, { name: "Walk-ins", description: "Every walk-in enquiry", type: "SMART", filters: [{ field: "source", operator: "equals", value: "Walk-in" }] } as any);
    counts.lists = 2;

    // Campaigns. Nothing here sends: the finished one is history rows only, the rest are drafts, approved or
    // awaiting approval, and none is RUNNING (the safety audit checks it).
    // - Final-gate R3 (P3 WP-3A): with the Communications email campaigns key on, legacy EMAIL campaigns can't be
    //   created any more, so the email campaigns are engine (COMM_V1) drafts and there is no legacy email history.
    //   With the key off, the legacy email campaigns (with the finished send's history) are kept.
    // - Owner decision P3-Q3 / P3-Q4: nobody approves their own campaign, and there is no review unless asked.
    //   The WhatsApp campaign is approved directly (no review requested, recorded as NO_POLICY); the SMS one
    //   asks for a review and waits for another admin.
    const shortlistAudience = { type: "LEAD_LIST", leadListId: shortlist.id };
    if (await legacyEmailCampaignsAllowed(tenantId)) {
        const template: any = await upsertCommunicationTemplateForTenant(admin, { channel: "EMAIL", name: "MBA last seats", subject: "Last 30 seats: MBA Aug 2026", body: "Hi {{lead.name}}, applications for MBA (Aug 2026) close on 15 July. Book a counselling slot: reply to this email." } as any);
        const finished: any = await upsertMarketingCampaignForTenant(admin, { name: "MBA Aug 2026 – last seats", description: "Reminder to the MBA shortlist", channel: "EMAIL", campaignType: "BROADCAST", audienceType: "LEAD_LIST", audienceConfig: { leadListId: shortlist.id }, templateId: template.id, subject: template.subject, body: template.body } as any);
        // History only: approved without a review (P3-Q4, recorded as NO_POLICY like the product does), completed, never queued again.
        await sql(`update "MarketingCampaign" set status = 'COMPLETED', "approvedBy" = $1, "approvedAt" = $2, "approvalBasis" = 'NO_POLICY', "launchState" = '{"done": true}'::jsonb, "createdAt" = $3, "updatedAt" = $2 where id = $4 and "tenantId" = $5`, [admin.id, istAt(12, 9), istAt(15, 11), finished.id, tenantId]);
        await finishedCampaignHistory(tenantId, finished.id, template.id, mbaLeads.slice(0, 200), admin.id, rng);
        counts.campaigns++;
        await upsertMarketingCampaignForTenant(admin, { name: "New enquiry welcome series", channel: "EMAIL", campaignType: "DRIP", audienceType: "LEAD_LIST", audienceConfig: { leadListId: shortlist.id }, steps: [
            { stepOrder: 1, delayMinutes: 0, channel: "EMAIL", subject: "Thanks for your enquiry", body: "Here is our program guide." },
            { stepOrder: 2, delayMinutes: 2 * 24 * 60, channel: "EMAIL", subject: "Meet your counsellor", body: "Book a free counselling session." },
        ] } as any);
        counts.campaigns++;
    } else {
        for (const draft of [
            { name: "MBA Aug 2026 – last seats", description: "Reminder to the MBA shortlist", subject: "Last 30 seats: MBA Aug 2026", body: "Hi {{lead.name}}, applications for MBA (Aug 2026) close on 15 July. Book a counselling slot: reply to this email." },
            { name: "New enquiry welcome email", description: "Programme guide for new enquiries", subject: "Thanks for your enquiry", body: "Hi {{lead.name}}, here is our programme guide. Book a free counselling session any time." },
        ]) {
            if (await engineEmailDraft(admin, { ...draft, audience: shortlistAudience })) counts.campaigns++;
        }
    }
    const webinar: any = await upsertMarketingCampaignForTenant(admin, { name: "Scholarship webinar invite", channel: "WHATSAPP", campaignType: "BROADCAST", audienceType: "LEAD_LIST", audienceConfig: { leadListId: shortlist.id }, body: "Join our scholarship webinar this Saturday at 11 am. Reply YES to get the link." } as any);
    await updateMarketingCampaignStatusForTenant(admin, webinar.id, "APPROVED");
    counts.campaigns++;
    const nudge: any = await upsertMarketingCampaignForTenant(admin, { name: "Document checklist nudge", channel: "SMS", campaignType: "BROADCAST", audienceType: "LEAD_LIST", audienceConfig: { leadListId: shortlist.id }, body: "Unnati: please upload your Class 12 marksheet to complete your application." } as any);
    await updateMarketingCampaignStatusForTenant(admin, nudge.id, "PENDING_APPROVAL");
    counts.campaigns++;

    // Journey: draft only (an active journey would enrol and send on the worker's next tick).
    const journey: any = await createJourneyForTenant(admin, { name: "Enquiry nurture – MBA 2026", description: "Brochure, counselling invite, then a scholarship reminder", targetModule: "LEAD", audienceType: "LEAD_LIST", audienceConfig: { leadListId: shortlist.id }, continuousEnrollment: false } as any);
    await updateAutomationForTenant(admin, journey.automationId, { workflow: automationWorkflow({ name: "journey", live: false, trigger: { type: "MANUAL" }, steps: [
        { type: "send_email", label: "Send brochure", channel: "EMAIL", subject: "Your MBA brochure", body: "Hi {{lead.name}}, here is the MBA brochure." },
        { type: "wait", label: "Wait 2 days", delayMinutes: 2880 },
        { type: "send_email", label: "Counselling invite", channel: "EMAIL", subject: "Book a counselling session", body: "Pick a slot that suits you." },
    ] }) });

    // Automations: created after all records; drafts, plus one safe live one.
    for (const automation of DEMO_AUTOMATIONS) {
        await createAutomationForTenant(admin, { name: automation.name, trigger: automation.trigger, workflow: automationWorkflow(automation), ...(automation.live ? { isActive: true } : { asDraft: true }) });
        counts.automations++;
    }

    // Form + submissions from website leads, inserted for existing leads (a public submit would create leads and fire automations).
    const form: any = await createFormForTenant(admin, { name: "Website enquiry", description: "Enquiry form on the admissions website" });
    const fields = [
        { id: "f-name", type: "text", label: "Full name", required: true, sourceModule: "lead", mapping: "name" },
        { id: "f-email", type: "email", label: "Email", required: true, sourceModule: "lead", mapping: "email" },
        { id: "f-phone", type: "phone", label: "Mobile", required: true, sourceModule: "lead", mapping: "phone" },
        { id: "f-course", type: "select", label: "Course of interest", required: true, options: [...COURSES], sourceModule: "lead", mapping: "lead.course_interest" },
        { id: "f-city", type: "text", label: "City", required: false, sourceModule: "lead", mapping: "lead.city" },
    ];
    await updateFormForTenant(admin, form.id, { fields, config: { fields, submitButtonText: "Send enquiry", successMessage: "Thank you! A counsellor will call you within a day.", duplicateAction: "UPDATE" } });
    counts.forms = 1;
    const webLeads = leads.filter((lead) => lead.source === "Website").slice(0, formSubmissions);
    for (const lead of webLeads) {
        await sql(`insert into "FormSubmission" (id, "tenantId", "formId", "leadId", data, "utmParams", status, "createdAt") values ($1, $2, $3, $4, $5, $6, 'PROCESSED', $7)`,
            [randomUUID(), tenantId, form.id, lead.id, JSON.stringify({ name: lead.name, email: lead.email, phone: lead.phone, course_interest: lead.course, city: lead.city }), JSON.stringify({ utm_source: "google", utm_medium: "cpc", utm_campaign: "admissions-2026" }), lead.createdAt]);
        counts.submissions++;
    }

    // Reports, dashboards, views.
    const leadReport = { name: "Enquiries by source and course", module: "LEAD", chartType: "TABLE", config: { queryDefinition: { root: "lead", savedViewId: null, fields: [{ object: "lead", field: "name" }, { object: "lead", field: "source" }, { object: "lead", field: "status" }, { object: "lead", field: "createdAt" }], filters: [], orderBy: { object: "lead", field: "createdAt", direction: "desc" }, limit: 500 } } };
    const pipelineReport = { name: "Open pipeline by university", module: "OPPORTUNITY", chartType: "TABLE", config: { queryDefinition: { root: "opportunity", savedViewId: null, fields: [{ object: "opportunity", field: "title" }, { object: "opportunity", field: "amount" }, { object: "opportunity", field: "expectedCloseDate" }], filters: [], orderBy: { object: "opportunity", field: "amount", direction: "desc" }, limit: 500 } } };
    for (const report of [leadReport, pipelineReport]) { await createCustomReportForTenant(admin, report as any); counts.reports++; }
    for (const [key, persona] of [["admin", "admin"], ["head", "manager"], ["senior", "rep"], ["priya", "rep"], ["arjun", "rep"], ["partner", "partner"]] as const) await seedDashboardPresetForTenant(people[key].actor, persona);
    for (const widget of [
        { title: "Enquiries by source", type: "BAR", config: { module: "LEADS", groupBy: "source" } },
        { title: "Admissions funnel", type: "FUNNEL", config: { module: "OPPORTUNITIES" } },
        { title: "New enquiries (7 days)", type: "TREND", config: { module: "LEADS" } },
    ]) { await createDashboardWidgetForTenant(people.head.actor, { ...widget, visibility: "TENANT" } as any); counts.widgets++; }
    const condition = (field: string, operator: string, value: unknown) => ({ id: randomUUID(), field, operator, value });
    for (const view of [
        { name: "Ready to apply", module: "LEADS", filters: { logic: "AND", conditions: [condition("status", "in", ["QUALIFIED", "COUNSELLED"])] } },
        { name: "Partner leads", module: "LEADS", filters: { logic: "AND", conditions: [condition("source", "equals", "Partner")] } },
        { name: "Applications in progress", module: "LEADS", filters: { logic: "AND", conditions: [condition("status", "equals", "APPLICATION_STARTED")] } },
    ]) { await createSavedViewForTenant(admin, { ...view, scope: "SHARED" } as any); counts.views++; }

    // Distribution: active from now on, for leads created during the demo.
    const pool = [people.priya.userId, people.arjun.userId, people.senior.userId];
    await createAssignmentRuleForTenant(admin, { name: "Website & lead ads → counsellors", entityType: "LEAD", priority: 1, isActive: true, type: "ROUND_ROBIN", config: { userPool: pool, conditions: [{ field: "source", operator: "in", value: ["Website", "Meta lead ads", "Google Ads", "Shiksha", "CollegeDunia"] }] } });
    await createAssignmentRuleForTenant(admin, { name: "Walk-ins and referrals → Sneha", entityType: "LEAD", priority: 2, isActive: true, type: "ROUND_ROBIN", config: { userPool: [people.senior.userId], conditions: [{ field: "source", operator: "in", value: ["Walk-in", "Referral"] }] } });
    await createAssignmentRuleForTenant(admin, { name: "Everything else", entityType: "LEAD", priority: 9, isActive: true, isDefault: true, type: "ROUND_ROBIN", config: { userPool: pool, conditions: [] } });
    counts.rules = 3;

    // Rule-based scores (model scores stay off: no ScoringSettings row).
    for (const rule of [
        { name: "Walk-in", fieldKey: "source", operator: "EQUALS", value: "Walk-in", scoreChange: 25 },
        { name: "Referral", fieldKey: "source", operator: "EQUALS", value: "Referral", scoreChange: 20 },
        { name: "Has a phone", fieldKey: "phone", operator: "IS_SET", scoreChange: 10 },
        { name: "Has an email", fieldKey: "email", operator: "IS_SET", scoreChange: 5 },
        { name: "Qualified", fieldKey: "status", operator: "EQUALS", value: "QUALIFIED", scoreChange: 20 },
        { name: "Application started", fieldKey: "status", operator: "EQUALS", value: "APPLICATION_STARTED", scoreChange: 30 },
        { name: "Not interested", fieldKey: "status", operator: "EQUALS", value: "LOST", scoreChange: -40 },
    ]) { await createLeadScoringRuleForTenant(admin, { ...rule, isActive: true }); counts.scoringRules++; }
    await recomputeLeadScoresForTenant(admin);
    return counts;
}
