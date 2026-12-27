import { DEMO_SIZES, DemoSafetyError, type DemoArgs, type DemoWorkspace } from "./config";
import { generateLeads, generateOpportunities, makeRng } from "./data";
import { sql } from "./db";
import { createDemoWorkspace, type DemoPeople } from "./people";
import { configureDemoWorkspace } from "./setup";
import { seedLeads } from "./leads";
import { seedOpportunities } from "./opportunities";
import { seedActivity } from "./activity";
import { seedApplications, seedCases, seedKnowledgeBase } from "./service";
import { seedGamification, seedPartnersAndPayouts } from "./partners";
import { seedGrowth } from "./growth";
import { wipeDemoWorkspace } from "./wipe";

export type SafetyCounts = { providers: number; pendingOutbox: number; activeSchedules: number; runningCampaigns: number; activeJourneys: number; webhooks: number; pendingAutomationJobs: number; automationWebhookDeliveries: number; automationEventBacklog: number; voiceBots: number; voiceBotModuleOn: boolean };
export function safetyViolations(counts: SafetyCounts): string[] {
    const problems: string[] = [];
    if (counts.providers) problems.push(`${counts.providers} message provider(s) configured`);
    if (counts.pendingOutbox) problems.push(`${counts.pendingOutbox} queued message(s) in the outbox`);
    if (counts.activeSchedules) problems.push(`${counts.activeSchedules} active report schedule(s)`);
    if (counts.runningCampaigns) problems.push(`${counts.runningCampaigns} running campaign(s)`);
    if (counts.activeJourneys) problems.push(`${counts.activeJourneys} active journey(s)`);
    if (counts.webhooks) problems.push(`${counts.webhooks} webhook subscription(s)`);
    if (counts.pendingAutomationJobs) problems.push(`${counts.pendingAutomationJobs} pending automation job(s)`);
    if (counts.automationWebhookDeliveries) problems.push(`${counts.automationWebhookDeliveries} automation webhook deliver(ies) waiting to send`);
    if (counts.automationEventBacklog) problems.push(`${counts.automationEventBacklog} automation event(s) waiting in the backlog`);
    if (counts.voiceBots) problems.push(`${counts.voiceBots} voice bot(s)`);
    if (counts.voiceBotModuleOn) problems.push("the Voice bots module is on");
    return problems;
}

export function formatCredentials(workspace: DemoWorkspace, people: Array<{ label: string; email: string; name: string }>, password: string, appUrl: string): string {
    const width = Math.max(...people.map((person) => person.label.length)) + 2;
    const emailWidth = Math.max(...people.map((person) => person.email.length)) + 2;
    return [
        `${workspace.name} is ready (workspace ${workspace.id})`,
        `Sign in at ${appUrl.replace(/\/$/, "")}/login with password: ${password}`,
        ...people.map((person) => `  ${person.label.padEnd(width)}${person.email.padEnd(emailWidth)}${person.name}`),
    ].join("\n");
}

const count = async (text: string, params: unknown[]) => Number((await sql(text, params))[0]?.n ?? 0);

// Counts what the worker could act on, using its own eligibility rules (queued or lease-expired outbox rows,
// RUNNING campaigns, ACTIVE journeys, active schedules, and so on).
export async function auditDemoSafety(tenantId: string): Promise<SafetyCounts> {
    const exists = async (table: string) => (await sql(`select 1 from information_schema.tables where table_schema = 'public' and table_name = $1`, [table])).length > 0;
    const safe = async (table: string, where: string) => (await exists(table)) ? count(`select count(*)::int as n from "${table}" where "tenantId" = $1 and ${where}`, [tenantId]) : 0;
    return {
        providers: await safe("CommunicationProviderConfig", "true"),
        pendingOutbox: await safe("CommunicationOutbox", `(status = 'QUEUED' or (status = 'SENDING' and "leaseExpiresAt" is not null and "leaseExpiresAt" <= now()))`),
        activeSchedules: await safe("ReportSchedule", `"isActive" = true`),
        runningCampaigns: await safe("MarketingCampaign", `status = 'RUNNING'`),
        activeJourneys: await safe("MarketingJourney", `status = 'ACTIVE'`),
        webhooks: await safe("WebhookSubscription", "true"),
        pendingAutomationJobs: await safe("AutomationQueue", `status = 'PENDING'`),
        automationWebhookDeliveries: await safe("WebhookOutbox", `"automationId" is not null and status in ('PENDING', 'SENDING')`),
        automationEventBacklog: await safe("AutomationEventBacklog", `status in ('PENDING', 'PROCESSING')`),
        voiceBots: await safe("VoiceBot", "true"),
        voiceBotModuleOn: (await safe("TenantModuleEntitlement", `"moduleKey" = 'VOICE_BOT' and status in ('ENABLED', 'TRIAL')`)) > 0,
    };
}

export type DemoBuildResult = { people: DemoPeople; counts: Record<string, number> };
export async function buildDemoWorkspace(workspace: DemoWorkspace, args: DemoArgs, password: string, directUrl: string, log: (line: string) => void): Promise<DemoBuildResult> {
    const existing = (await sql(`select name from "Tenant" where id = $1`, [workspace.id]))[0];
    if (existing && !args.reset) throw new Error(`${workspace.name} already exists. Run "npm run demo:reset" to rebuild it.`);
    // The wipe uses its own connection; the app pool is idle (no open transaction) here.
    if (existing) await wipeDemoWorkspace(directUrl, workspace, log);

    const size = DEMO_SIZES[args.size];
    const rng = makeRng(2026);
    log("Workspace and people…");
    const people = await createDemoWorkspace(workspace, password);
    log("Admissions setup (statuses, fields, catalog, pipelines, dispositions, service desk)…");
    const setup = await configureDemoWorkspace(people);
    log(`${size.leads} leads…`);
    const generated = generateLeads(size.leads, rng, 3);
    const leadSpecs = workspace.leads?.(generated) ?? generated;
    const leads = await seedLeads(people, leadSpecs);
    log(`${size.opportunities} opportunities…`);
    const opportunities = await seedOpportunities(people, setup, leads, generateOpportunities(leadSpecs, size.opportunities, rng));
    log(`${size.activities} calls, activities and notes, plus tasks…`);
    const activity = await seedActivity(people, setup, leads, opportunities, size.activities, rng);
    log("Applications, cases, knowledge base…");
    const applications = await seedApplications(people, setup, leads, opportunities, size.applications, rng);
    const cases = await seedCases(people, setup, leads, opportunities, size.cases, rng);
    const articles = await seedKnowledgeBase(people);
    log("Partner, commissions, payouts, gamification…");
    const partners = await seedPartnersAndPayouts(people, setup, leads, opportunities, size.partnerOpportunities);
    const gamification = await seedGamification(people);

    // Scoring in the growth step stamps "now" on most leads; keep the history dates the records were given.
    const stamps = await sql<{ id: string; updatedAt: Date }>(`select id::text as id, "updatedAt" from "Lead" where "tenantId" = $1`, [workspace.id]);
    log("Campaigns, journey, automations, forms, reports, dashboards, views, rules…");
    const growth = await seedGrowth(people, setup, leads, size.formSubmissions, rng);
    await sql(
        `update "Lead" l set "updatedAt" = s.stamp from unnest($2::text[], $3::timestamptz[]) as s(id, stamp) where l."tenantId" = $1 and l.id::text = s.id`,
        [workspace.id, stamps.map((row) => row.id), stamps.map((row) => row.updatedAt.toISOString())],
    );

    const problems = safetyViolations(await auditDemoSafety(workspace.id));
    if (problems.length) throw new DemoSafetyError(`Demo safety check failed:\n  - ${problems.join("\n  - ")}\nNothing was reported as ready. Fix the cause and run "npm run demo:reset".`);
    const tableCount = (table: string) => count(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [workspace.id]);
    return {
        people,
        counts: {
            leads: await tableCount("Lead"), opportunities: await tableCount("Opportunity"), activities: await tableCount("Activity"),
            calls: activity.calls, tasks: await tableCount("Task"), notes: activity.notes, applications, cases, articles,
            payouts: partners.payouts, invoices: partners.invoices, gamificationPoints: gamification.ledgerEntries, badges: gamification.badges, ...growth,
        },
    };
}
