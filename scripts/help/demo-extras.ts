import { addFirstCalls } from "./demo-first-calls";
import { addHeldContact } from "./demo-held-contact";
import { addSources } from "./demo-sources";
import { randomUUID } from "crypto";
import { createCallCampaignForTenant } from "../../src/lib/server/call-campaigns";
import { createCallScriptForTenant } from "../../src/lib/server/call-scripts";
import { deleteLeadsForTenant } from "../../src/lib/server/crm";
import { createExportRequestForUser } from "../../src/lib/server/exports";
import { createMetricForTenant } from "../../src/lib/server/metrics";
import { createAnnotationForTenant } from "../../src/lib/server/report-annotations";
import { createReportScheduleForTenant } from "../../src/lib/server/report-schedules";
import { refreshTarget } from "../../src/lib/server/targets/refresh";
import { createTarget, setNumbers } from "../../src/lib/server/targets/store";
import { writePrivateFile } from "../../src/lib/storage/file-storage";
import { createVoiceBot } from "../../src/lib/server/voice-bots";
import type { McpCaller } from "../../src/lib/server/mcp/access";
import { runTool } from "../../src/lib/server/mcp/run-tool";
import { setMcpUserAccess, updateMcpWorkspaceSettings } from "../../src/lib/server/mcp/settings";
import { PHONE_REVIEW_REASON } from "../../src/lib/phone-normalization";
import { periodStart, shiftPeriod } from "../../src/lib/targets";
import { startOfWorkspaceDay, workspaceDay } from "../../src/lib/server/reports/period";
import { MCP_DEFAULT_LIMITS } from "../../src/lib/mcp/limits";
import { getCurrentUserById } from "../../src/lib/repositories/auth-admin-postgres";
import { listDedupeMatchRulesForTenant, runDedupeScanForTenant } from "../../src/lib/repositories/dedupe-postgres";
import { createTaskPlaybookForTenant } from "../../src/lib/repositories/task-playbooks-postgres";
import { createSavedViewForTenant } from "../../src/lib/repositories/views-postgres";
import { sql } from "../demo/db";
import type { DemoPeople } from "../demo/people";
import { addPortals } from "./demo-portals";
import { addTickets } from "./demo-tickets";
import { HELP_WORKSPACE, VOICE_BOT_NUMBER, WHATSAPP_NUMBER } from "./demo-names";

const tenantId = HELP_WORKSPACE.id;
type Student = { id: string; name: string; phone: string; ownerId: string };

/** What the usual demo leaves out, because on a real server it could reach somebody: nothing here can. */
export async function addHelpExtras(people: DemoPeople) {
    const steps: Array<[string, () => Promise<void>]> = [
        ["modules", modules], ["API access", apiAccess], ["branding", branding], ["whatsapp", () => whatsApp(people)], ["calling", () => calling(people)], ["recordings", addRecordings],
        ["voice bot", () => voiceBot(people)], ["AI apps", () => aiApps(people)], ["reports", () => reports(people)],
        ["work and records", () => workAndRecords(people)], ["points", () => pointsWaiting(people)],
        ["targets", () => addTargets(people)], ["adverts", adverts], ["blocked numbers", blockedNumbers],
        ["internal tickets", () => addTickets(people)], ["portals", () => addPortals(people)], ["lead sources", () => addSources(people)], ["first calls and bookings", () => addFirstCalls(people)], ["held messages and calls", addHeldContact],
    ];
    for (const [name, run] of steps) {
        try { await run(); } catch (error) { throw new Error(`Extra "${name}" failed: ${error instanceof Error ? error.stack : error}`); }
    }
}

const students = (limit: number, offset = 0) => sql<Student>(
    `select id, name, phone, "ownerId" from "Lead" where "tenantId" = $1 and "deletedAt" is null order by "createdAt" desc limit $2 offset $3`, [tenantId, limit, offset]);

async function modules() {
    for (const key of ["VOICE_BOT", "MCP", "COMMUNICATIONS_WHATSAPP", "INTERNAL_TICKETS", "PORTALS"]) {
        await sql(`delete from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = $2`, [tenantId, key]);
        await sql(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, $3, 'ENABLED', now())`, [randomUUID(), tenantId, key]);
    }
}

// API keys and user provisioning have nothing to show without it.
async function apiAccess() {
    await sql(`update "TenantFeature" set "apiAccessEnabled" = true where "tenantId" = $1`, [tenantId]);
}

// The sidebar then shows the workspace's own name, not the product's logo.
async function branding() {
    await sql(`insert into "TenantBranding" ("tenantId", "publicKey", "displayName", "updatedAt") values ($1, $2, $3, now()) on conflict ("tenantId") do update set "displayName" = excluded."displayName"`,
        [tenantId, "00000000-0000-4000-8000-00000000be1b", HELP_WORKSPACE.name]);
}

// Where the people who filled in the website form came from.
async function adverts() {
    const from = [
        { tags: { utm_source: "google", utm_medium: "cpc", utm_campaign: "mba-june" }, page: "example.com/mba" },
        { tags: { utm_source: "facebook", utm_campaign: "open-day" }, page: "example.com/open-day" },
        { tags: null, page: "example.com/contact" },
    ];
    const sent = await sql<{ id: string; formId: string; leadId: string; createdAt: Date }>(`select id, "formId", "leadId", "createdAt" from "FormSubmission" where "tenantId" = $1 order by "createdAt" desc, id`, [tenantId]);
    for (const [n, item] of sent.entries()) {
        const { tags, page } = from[n % from.length];
        await sql(`update "FormSubmission" set "utmParams" = $2, referrer = $3, "userAgent" = $4 where id = $1`, [item.id, tags ? JSON.stringify(tags) : null, page, n % 4 ? "phone" : "computer"]);
        if (tags && item.leadId) await sql(`insert into "MarketingAttributionTouch" (id, "tenantId", "recordType", "recordId", source, medium, campaign, channel, "touchType", metadata, "occurredAt") values ($1, $2, 'LEAD', $3, $4, $5, $6, 'FORM_SUBMISSION', 'TOUCH', $7, $8)`,
            [randomUUID(), tenantId, item.leadId, tags.utm_source, "utm_medium" in tags ? tags.utm_medium : null, tags.utm_campaign, JSON.stringify({ formId: item.formId }), item.createdAt]);
    }
}

async function blockedNumbers() {
    const list = [["SMS", "STOP reply", 2], ["SMS", "STOP reply", 9], ["SMS", "Asked by phone not to get any SMS", 16], ["WHATSAPP", "STOP reply", 4], ["WHATSAPP", "MANUAL", 21], ["PHONE", "Asked us not to call again", 6], ["PHONE", "Wrong number", 12]] as const;
    const people = await students(list.length, 60);
    for (const [n, [channel, reason, days]] of list.entries()) {
        await sql(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") values ($1, $2, $3, $4, $5, now() - make_interval(days => $6)) on conflict do nothing`, [randomUUID(), tenantId, channel, people[n].phone.replace(/[^+\d]/g, ""), reason, days]);
    }
}

type Line = { from: "IN" | "OUT"; text: string; minutesAgo: number; status?: string; template?: boolean };
const CHATS: Line[][] = [
    [
        { from: "OUT", text: "Hello, thank you for your enquiry about the MBA programme. When is a good time to talk?", minutesAgo: 190, status: "READ", template: true },
        { from: "IN", text: "Hi, after 5 pm today is fine.", minutesAgo: 175 },
        { from: "OUT", text: "Noted. I will call you at 5:15 pm. Here is the fee plan in the meantime.", minutesAgo: 170, status: "READ" },
        { from: "IN", text: "Thank you. Can the fee be paid in two parts?", minutesAgo: 6 },
    ],
    [
        { from: "IN", text: "Is hostel available for first-year students?", minutesAgo: 42 },
        { from: "OUT", text: "Yes, there are rooms for first-year students. Would you like to visit the campus this week?", minutesAgo: 35, status: "DELIVERED" },
    ],
    [{ from: "IN", text: "I have uploaded my marksheet. Please check.", minutesAgo: 68 }],
    [
        { from: "OUT", text: "Reminder: your counselling session is tomorrow at 11 am.", minutesAgo: 300, status: "READ", template: true },
        { from: "IN", text: "Okay, my parents will join too.", minutesAgo: 280 },
        { from: "OUT", text: "That's great. See you tomorrow.", minutesAgo: 278, status: "READ" },
    ],
    [{ from: "OUT", text: "Your application form is ready. Shall I send the link?", minutesAgo: 1500, status: "SENT", template: true }],
    [
        { from: "IN", text: "What is the last date to apply?", minutesAgo: 1700 },
        { from: "OUT", text: "The last date is the 31st of this month.", minutesAgo: 1690, status: "READ" },
    ],
    [{ from: "OUT", text: "Hello, thank you for your enquiry. When is a good time to talk?", minutesAgo: 2900, status: "FAILED", template: true }],
];

async function whatsApp(people: DemoPeople) {
    const connectionId = randomUUID(), numberId = randomUUID();
    await sql(`insert into "WhatsAppConnection" (id, "tenantId", provider, name, "accountId", secrets, health, "checkedAt", "webhookVerifiedAt", "lastWebhookAt", "templatesSyncedAt", "createdBy")
               values ($1, $2, 'META', 'Main account', '100000000000001', '{}', 'OK', now(), now(), now(), now(), $3)`, [connectionId, tenantId, people.admin.userId]);
    await sql(`insert into "WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone", "verifiedName", quality, "isDefault") values ($1, $2, $3, '200000000000001', $4, $5, 'GREEN', true)`,
        [numberId, tenantId, connectionId, WHATSAPP_NUMBER, HELP_WORKSPACE.name]);
    const templates: Array<[string, string, string, unknown[], Record<string, unknown>]> = [
        ["welcome_enquiry", "UTILITY", "APPROVED", [{ type: "BODY", text: "Hello {{1}}, thank you for your enquiry about {{2}}. When is a good time to talk?" }], { "body.1": { source: "lead.name", fallback: "there" }, "body.2": { source: "", fallback: "our courses" } }],
        ["counselling_reminder", "UTILITY", "APPROVED", [{ type: "BODY", text: "Reminder: your counselling session is on {{1}}." }, { type: "FOOTER", text: "Reply here to change the time." }], {}],
        ["fee_reminder", "UTILITY", "APPROVED", [{ type: "HEADER", format: "TEXT", text: "Fee reminder" }, { type: "BODY", text: "Hi {{1}}, your fee of {{2}} is due." }], { "body.1": { source: "lead.name", fallback: "there" } }],
        ["open_day_invite", "MARKETING", "PENDING", [{ type: "BODY", text: "You are invited to our open day. Would you like to join?" }, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Yes" }, { type: "QUICK_REPLY", text: "Maybe later" }] }], {}],
    ];
    const templateIds: string[] = [];
    for (const [index, [name, category, status, components, variables]] of templates.entries()) {
        const id = randomUUID();
        templateIds.push(id);
        await sql(`insert into "WhatsAppTemplate" (id, "tenantId", "connectionId", source, "externalId", name, language, category, status, components, variables, "legacyBlanks", "syncedAt") values ($1, $2, $3, 'SYNCED', $4, $5, 'en', $6, $7, $8::jsonb, $9::jsonb, false, now())`,
            [id, tenantId, connectionId, `30000000000000${index}`, name, category, status, JSON.stringify(components), JSON.stringify(variables)]);
    }
    const leads = await students(CHATS.length);
    for (const [index, lines] of CHATS.entries()) {
        const lead = leads[index]!, conversationId = randomUUID();
        const lastIn = [...lines].reverse().find((line) => line.from === "IN");
        const waiting = lines.at(-1)!.from === "IN";
        const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
        await sql(`insert into "WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "contactName", "leadId", "lastInboundAt", "lastReceivedAt", "lastMessageAt", "waitingSince", "createdAt") values ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10)`,
            [conversationId, tenantId, numberId, lead.phone, lead.name, lead.id, lastIn ? ago(lastIn.minutesAgo) : null, ago(lines.at(-1)!.minutesAgo), waiting ? ago(lines.at(-1)!.minutesAgo) : null, ago(lines[0]!.minutesAgo)]);
        for (const line of lines) {
            const at = ago(line.minutesAgo), status = line.from === "IN" ? "RECEIVED" : line.status ?? "SENT";
            await sql(
                `insert into "WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, "templateId", "templateSnapshot", status, "errorCode", source, "sentBy", "occurredAt", "createdAt", "sentAt", "deliveredAt", "readAt")
                 values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $13, $14, $15, $16)`,
                [randomUUID(), tenantId, conversationId, line.from, line.template ? "TEMPLATE" : "TEXT", line.text, line.template ? templateIds[0] : null, line.template ? JSON.stringify({ name: "welcome_enquiry", language: "en" }) : null,
                    status, status === "FAILED" ? "RECIPIENT_UNAVAILABLE" : null, line.from === "IN" ? "CUSTOMER" : "USER", line.from === "IN" ? null : lead.ownerId, at,
                    line.from === "OUT" && status !== "FAILED" ? at : null, ["DELIVERED", "READ"].includes(status) ? at : null, status === "READ" ? at : null]);
        }
    }
}

async function calling(people: DemoPeople) {
    const admin = await getCurrentUserById(people.admin.userId) as any;
    const script: any = await createCallScriptForTenant(admin, {
        name: "First call to a new enquiry",
        content: "Hello, am I speaking with the student?\n\nI am calling from the admissions team about your enquiry.\n\n1. Ask which course they want and for which intake.\n2. Ask about their last exam and percentage.\n3. Offer a counselling session and agree a time.",
        objectionHandling: [{ objection: "The fee is too high", response: "Explain the instalment plan and the merit scholarship." }, { objection: "I am still comparing colleges", response: "Offer a campus visit, and ask what matters most to them." }],
        complianceLines: ["This call may be recorded."],
    });
    const teamId = people.teamId;
    for (const [name, description, status, offset] of [["New enquiries: first call", "Call every new enquiry within a day", "ACTIVE", 0], ["Document follow-up", "Students with documents still to send", "PAUSED", 40]] as const) {
        const campaign: any = await createCallCampaignForTenant(admin, { name, description, audienceType: "MANUAL", callScriptId: script.id, assignedTeamId: teamId });
        await sql(`update "CallCampaign" set status = $2 where id = $1`, [campaign.id, status]);
        for (const [n, lead] of (await students(14, offset)).entries()) {
            await sql(`insert into "CallCampaignMember" (id, "tenantId", "campaignId", "leadId", status, attempts, "lastAttemptAt") values ($1, $2, $3, $4, $5, $6, $7)`,
                [randomUUID(), tenantId, campaign.id, lead.id, n < 4 ? "COMPLETED" : "PENDING", n < 4 ? 1 : 0, n < 4 ? new Date(Date.now() - n * 3_600_000).toISOString() : null]);
        }
    }
    const states: Array<[string, string]> = [[people.senior.userId, "ONLINE"], [people.priya.userId, "ONLINE"], [people.arjun.userId, "BREAK"], [people.head.userId, "OFFLINE"]];
    for (const [userId, status] of states) {
        await sql(`delete from "AgentAvailability" where "tenantId" = $1 and "userId" = $2`, [tenantId, userId]);
        await sql(`insert into "AgentAvailability" (id, "tenantId", "userId", status, "dailyCallCap", "lastStatusChangeAt") values ($1, $2, $3, $4, 80, now())`, [randomUUID(), tenantId, userId, status]);
    }
}

/** A silent recording on every answered call of one to five minutes. The files go where FILE_STORAGE_ROOT points. */
export async function addRecordings() {
    const calls = await sql<{ id: string; duration: number }>(`select id, duration from "TelephonyCallLog" where "tenantId" = $1 and status = 'completed' and duration between 60 and 300`, [tenantId]);
    if (!calls.length) throw new Error("No answered call of one to five minutes.");
    for (const call of calls) {
        const key = `telephony/${tenantId}/${call.id}.mp3`;
        await writePrivateFile(key, silence(call.duration));
        await sql(`update "TelephonyCallLog" set "recordingUrl" = $2 where id = $1`, [call.id, `vps://${key}`]);
    }
}

// Browsers go by what is in the file (WAV, one byte per sample), not by its name.
function silence(seconds: number) {
    const rate = 8000, size = rate * seconds, file = Buffer.alloc(44 + size, 128);
    file.write("RIFF", 0); file.writeUInt32LE(36 + size, 4); file.write("WAVEfmt ", 8); file.writeUInt32LE(16, 16);
    file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22); file.writeUInt32LE(rate, 24); file.writeUInt32LE(rate, 28);
    file.writeUInt16LE(1, 32); file.writeUInt16LE(8, 34); file.write("data", 36); file.writeUInt32LE(size, 40);
    return file;
}

async function voiceBot(people: DemoPeople) {
    const admin = await getCurrentUserById(people.admin.userId) as any;
    const bot: any = await createVoiceBot(admin, {
        name: "Admissions assistant",
        config: {
            description: "Calls new enquiries and books a counselling session.", languages: ["en", "hi"], startLanguage: "en",
            persona: "A friendly member of the admissions team. Speaks slowly and clearly.", goal: "Find out which course the student wants and book a counselling session.",
            rules: "Never promise a seat or a discount. If the student asks for a person, pass the call on.",
            openingLine: "Hello, I am calling from Demo Institute about your enquiry. Is this a good time to talk?", closingLine: "Thank you for your time. Goodbye.",
        },
    });
    await sql(`update "VoiceBot" set status = 'LIVE' where id = $1`, [bot.id]);
    await createVoiceBot(admin, { name: "Fee reminder", config: { description: "Reminds students about a fee that is due.", languages: ["en"], startLanguage: "en" } });
    await sql(`insert into "VoiceBotNumber" (id, "tenantId", number, mode, "botId", "updatedBy") values ($1, $2, $3, 'BOT', $4, $5)`, [randomUUID(), tenantId, VOICE_BOT_NUMBER, bot.id, admin.id]);
    await sql(`insert into "VoiceBotHoliday" (id, "tenantId", date, label) values ($1, $2, '2027-01-26', 'Republic Day')`, [randomUUID(), tenantId]);
    const outcomes: Array<[string, string | null, string | null, number]> = [
        ["COMPLETED", "Counselling booked", "The student wants the MBA programme for the next intake and asked for a session on Saturday morning.", 142],
        ["COMPLETED", "Call back later", "The student was busy and asked for a call in the evening.", 38], ["NO_ANSWER", null, null, 0],
        ["COMPLETED", "Not interested", "The student has already joined another college.", 51], ["BUSY", null, null, 0],
    ];
    for (const [n, lead] of (await students(outcomes.length, 20)).entries()) {
        const [status, outcome, summary, seconds] = outcomes[n]!;
        const at = new Date(Date.now() - (n * 47 + 20) * 60_000);
        await sql(`insert into "VoiceBotCall" (id, "tenantId", "botId", trigger, status, "leadId", phone, "fromNumber", "dialedAt", "answeredAt", "endedAt", "durationSeconds", outcome, summary, "createdAt", "processedAt") values ($1, $2, $3, 'BULK', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $8, $10)`,
            [randomUUID(), tenantId, bot.id, status, lead.id, lead.phone, VOICE_BOT_NUMBER, at.toISOString(), seconds ? at.toISOString() : null, new Date(at.getTime() + seconds * 1000).toISOString(), seconds, outcome, summary]);
    }
}

async function aiApps(people: DemoPeople) {
    const admin = await getCurrentUserById(people.admin.userId) as any;
    await updateMcpWorkspaceSettings(admin, { acceptNotice: true, changesEnabled: true, showContacts: false, allowedAppIds: ["claude", "chatgpt"] });
    const everyone = [people.admin, people.head, people.senior, people.priya];
    await setMcpUserAccess(admin, { userIds: [people.admin.userId, people.senior.userId], level: "CHANGE" });
    await setMcpUserAccess(admin, { userIds: [people.head.userId, people.priya.userId], level: "READ" });
    const callers = new Map<string, McpCaller>();
    for (const [n, person] of everyone.entries()) {
        const connectionId = randomUUID();
        await sql(`insert into "McpConnection" (id, "tenantId", "userId", "appId", resource, "lastUsedAt", "expiresAt", "createdAt") values ($1, $2, $3, 'claude', 'crm', now() - make_interval(hours => $4), now() + interval '60 days', now() - make_interval(days => $5))`,
            [connectionId, tenantId, person.userId, n * 5, n + 2]);
        const user = await getCurrentUserById(person.userId) as any;
        callers.set(person.key, {
            kind: "PERSON", tenantId, user: { ...user, tenantId, changeSource: { kind: "AI_APP", id: "claude", label: "Claude" } }, connectionId, agentId: null, appId: "claude", appName: "Claude",
            canChange: true, showContacts: false, limits: MCP_DEFAULT_LIMITS.PERSON, tools: null, who: `person:${person.userId}`, confirmerUserId: person.userId,
        } as McpCaller);
    }
    const run = async (key: string, tool: string, args: Record<string, unknown>) => {
        const answer = await runTool(callers.get(key)!, tool, args);
        if (!answer.ok) throw new Error(`${tool}: ${JSON.stringify(answer).slice(0, 400)}`);
    };
    const mine = (await sql<Student>(`select id, name, phone, "ownerId" from "Lead" where "tenantId" = $1 and "ownerId" = $2 order by "createdAt" desc limit 3`, [tenantId, people.senior.userId])).map((lead) => lead.id);
    await run("admin", "my_day", {});
    await run("senior", "create_task", { title: "Send the fee plan", leadId: mine[0], owner: "me" });
    await run("admin", "change_owner", { recordType: "lead", recordIds: mine, newOwner: people.priya.userId, reason: "Demo Counsellor 1 is on leave this week" });
}

async function reports(people: DemoPeople) {
    const admin = await getCurrentUserById(people.admin.userId) as any;
    await createMetricForTenant(admin, { name: "New leads", description: "Every new enquiry", root: "lead", aggregation: "COUNT", visibility: "TENANT" } as any);
    await createMetricForTenant(admin, { name: "Leads by source", description: "Where enquiries come from", root: "lead", aggregation: "COUNT", groupBy: { object: "lead", field: "source" }, visibility: "TENANT" } as any);
    const schedule: any = await createReportScheduleForTenant(admin, { reportKey: "funnel_conversion_by_stage", recipients: [admin.email], format: "PDF", frequency: "WEEKLY", dayOfWeek: 1, isActive: true }).catch((error) => { console.log(`(no report schedule: ${error instanceof Error ? error.message : error})`); return null; });
    if (schedule) await sql(`update "ReportSchedule" set "nextRunAt" = now() + interval '3 days' where id = $1`, [schedule.id]);
    await createExportRequestForUser(admin, { moduleName: "LEADS", exportType: "CSV", filters: {} }).catch((error) => console.log(`(no export: ${error instanceof Error ? error.message : error})`));
}

// More points than the review limit: they wait in Approvals and on the person's My points.
async function pointsWaiting(people: DemoPeople) {
    await sql(`insert into "GamificationPointsReview" (id, "tenantId", "userId", "ruleName", points, "triggerEvent", status, "createdAt") values ($1, $2, $3, 'Ten students joined', 1500, 'STAGE_CHANGED', 'PENDING', now() - interval '2 hours')`,
        [randomUUID(), tenantId, people.priya.userId]);
}

/** One of each thing whose screen would otherwise be empty in a picture. */
async function workAndRecords(people: DemoPeople) {
    const admin = await getCurrentUserById(people.admin.userId) as any;
    const condition = (field: string, operator: string, value: unknown) => ({ id: randomUUID(), field, operator, value });
    const tab = (name: string, module: string, conditions: unknown[]) => ({ id: randomUUID(), name, module, filters: { logic: "AND", conditions } });
    const tabs = [
        tab("New enquiries", "LEADS", [condition("status", "equals", "NEW")]),
        tab("Ready to apply", "LEADS", [condition("status", "in", ["QUALIFIED", "COUNSELLED"])]),
        tab("Open opportunities", "OPPORTUNITIES", []),
        tab("My tasks", "TASKS", []),
    ];
    await createSavedViewForTenant(admin, { name: "Daily work", module: "LEADS", filters: tabs[0]!.filters, tabs, scope: "SHARED" } as any);

    // One opportunity still without an amount and a closing date, so the next stage asks for them.
    await sql(`update "Opportunity" set amount = null, "expectedCloseDate" = null where id = (select o.id from "Opportunity" o join "StageDefinition" s on s.id = o."stageId"
                where o."tenantId" = $1 and o."ownerId" = $2 and s.name in ('Application started', 'Documents submitted') order by o."createdAt", o.id limit 1)`, [tenantId, people.priya.userId]);

    await sql(`update "Task" set "queueId" = $2, "queuedAt" = now() - make_interval(mins => 35), "claimedBy" = null, "claimedAt" = null
                where "tenantId" = $1 and id in (select id from "Task" where "tenantId" = $1 and status <> 'COMPLETED' and "dueAt" > now() order by "dueAt" limit 4)`, [tenantId, people.teamId]);
    await createTaskPlaybookForTenant(admin, {
        name: "New application", description: "What to do after a student applies", targetModule: "BOTH",
        items: [{ title: "Check the documents", dueInDays: 1, priority: "HIGH" }, { title: "Send the fee plan", dueInDays: 2 }, { title: "Call about the offer letter", dueInDays: 5 }],
    } as any);
    for (const [label, category, daysAgo] of [["Website campaign started", "CAMPAIGN", 40], ["MBA intake opened", "LAUNCH", 25]] as const)
        await createAnnotationForTenant(admin, { label, category, occurredAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString() } as any);
    // Written straight to the table: saving through the CRM looks the address up on the internet first.
    await sql(`insert into "WebhookSubscription" (id, "tenantId", url, events, "isActive", "rateLimitPerMinute", "createdAt", "updatedAt") values ($1, $2, 'https://accounts.example.com/crm', $3, true, 60, now(), now())`,
        [randomUUID(), tenantId, JSON.stringify(["LEAD_CREATED", "STAGE_CHANGED"])]);

    // The oldest leads, which no other picture shows: two pairs with the same number, one number to check, two deleted.
    const old = await sql<Student>(`select id, name, phone, "ownerId" from "Lead" where "tenantId" = $1 and "deletedAt" is null and "mergedIntoId" is null
                                      and not exists (select 1 from "Opportunity" o where o."leadId" = "Lead".id) order by "createdAt" limit 7`, [tenantId]);
    if (old.length < 7) throw new Error("Not enough leads without an opportunity.");
    for (const [first, second] of [[0, 1], [2, 3]] as const) await sql(`update "Lead" set phone = $2, "phoneNational" = (select "phoneNational" from "Lead" where id = $3) where id = $1`, [old[second]!.id, old[first]!.phone, old[first]!.id]);
    await listDedupeMatchRulesForTenant(admin); // makes the usual rules: same email, same phone
    await runDedupeScanForTenant(admin, "LEAD");
    await sql(`update "Lead" set phone = '12345', "phoneCountryCode" = null, "phoneNational" = null, "phoneReviewReason" = $2 where id = $1`, [old[4]!.id, PHONE_REVIEW_REASON]);
    const deleted = await deleteLeadsForTenant(admin, [old[5]!.id, old[6]!.id]);
    if (deleted.deleted !== 2) throw new Error(`Leads not deleted: ${JSON.stringify(deleted)}`);
}

/** Four targets with two months behind them. On a real server a target can't start in the past; here it is moved back. */
export async function addTargets(people: DemoPeople) {
    const admin = await getCurrentUserById(people.admin.userId) as any;
    const month = periodStart(workspaceDay(new Date(), "Asia/Kolkata"), "MONTH");
    const from = shiftPeriod(month, "MONTH", -2);
    // The demo's opportunities were all written just now; what was won is noted on the day it was won.
    await sql(`delete from "RecordHistory" where "tenantId" = $1 and "recordType" = 'OPPORTUNITY'`, [tenantId]);
    await sql(`insert into "RecordHistory" ("tenantId", "recordType", "recordId", state, "previousState", "ownerId", "previousOwnerId", at)
        select o."tenantId", 'OPPORTUNITY', o.id, o."stageId", null, o."ownerId", o."ownerId", o."closedAt" from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" and s."isWon" where o."tenantId" = $1 and o."closedAt" is not null`, [tenantId]);
    const badges = await sql<{ id: string; name: string }>(`select id, name from "Badge" where "tenantId" = $1`, [tenantId]);
    const badge = (name: string) => badges.find((item) => item.name === name)?.id ?? null;
    const ready = (metric: string) => ({ kind: "READY", metric, credit: "THEN" });
    const number = (periodType: "WEEK" | "MONTH", amount: number | null, scope = "TEAM_EACH", subjectId = people.teamId) => ({ periodType, scope, subjectId, repeats: true, periodStart: periodType === "MONTH" ? month : periodStart(workspaceDay(new Date(), "Asia/Kolkata"), "WEEK"), amount });
    const headless = number("MONTH", null, "PERSON", people.head.userId); // the manager has no number of their own
    const wanted = [
        {
            input: { name: "Calls connected", note: "Answered calls only", weekly: true, monthly: true, monthlyRewards: true, onLeaderboard: true, definition: ready("CALLS_CONNECTED"), steps: [{ periodType: "MONTH", percent: 100, points: 200, badgeId: badge("Call champion") }, { periodType: "MONTH", percent: 120, points: 100 }] },
            numbers: [number("WEEK", 15), number("MONTH", 50), number("MONTH", 60, "PERSON", people.senior.userId), number("MONTH", 10, "PERSON", people.head.userId), number("WEEK", 3, "PERSON", people.head.userId)],
        },
        {
            input: { name: "Fees won", note: null, weekly: false, monthly: true, monthlyRewards: true, onLeaderboard: true, definition: ready("WON_VALUE"), steps: [{ periodType: "MONTH", percent: 100, points: 500, badgeId: badge("Closer") }] },
            numbers: [number("MONTH", 8_000_000), number("MONTH", 25_000_000, "TEAM"), headless],
        },
        { input: { name: "New opportunities", note: null, weekly: false, monthly: true, definition: ready("OPPORTUNITIES_CREATED") }, numbers: [number("MONTH", 20), headless] },
        { input: { name: "Follow-ups done", note: "Tasks completed", weekly: true, monthly: false, definition: ready("TASKS_COMPLETED") }, numbers: [number("WEEK", 5)] },
    ];
    for (const { input, numbers } of wanted) {
        const { id } = await createTarget(admin, { ...input, startsOn: month });
        await setNumbers(admin, id, numbers);
        await sql(`update "TargetNumber" set "periodStart" = case "periodType" when 'WEEK' then date_trunc('week', $2::date)::date else $2::date end where "targetId" = $1`, [id, from]);
        await sql(`update "Target" set "startsOn" = $2::date where id = $1`, [id, from]);
        await sql(`update "TargetDefinition" set "createdAt" = $2 where "targetId" = $1`, [id, startOfWorkspaceDay(from, "Asia/Kolkata")]);
        await refreshTarget(tenantId, id);
    }
}
