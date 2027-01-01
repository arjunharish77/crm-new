/**
 * Local-only real-database check of two owner decisions of 25 Dec 2026.
 *
 * Decision 8: who may log the outcome of a call-campaign member. Each person signs in for real and
 * calls the real route (POST /api/call-dispositions):
 *   - the agent the member is with: yes; another agent: 403 with a plain sentence, and nothing is written;
 *   - that agent's manager, and the manager's manager: yes; somebody else's manager: 403;
 *   - a workspace admin: yes; another workspace's admin, and an id that doesn't exist: 404; signed out: 401;
 *   - a member nobody has taken: whoever may take calls from the campaign (the next-call rule);
 *   - a member that another agent took over after its retry time: the first agent is refused.
 *
 * Decision 9: the AI assistant's spend limits, counted strictly (src/lib/server/ai-spend.ts):
 *   - a failed request that used tokens is counted; one that used nothing is released; one nobody can
 *     know about keeps the amount set aside;
 *   - the day and the month are the workspace's own (a request a second before its midnight and a
 *     second after), not UTC's;
 *   - requests at the same moment can't go over the limit together;
 *   - the figure admins see is what the limit counts; another workspace's spend is never counted.
 *   - (26 Dec 2026) "Test connection" is a request like the others, through its real route: counted, refused
 *     by a used-up limit in words that can't be mistaken for a broken connection, and shown as a test.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/owner-answers-smoke.ts
 */
import { createRequire } from "module";
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getAiUsageDashboard } from "../src/lib/server/ai-assistant";
import { AI_SPEND_IN_PROGRESS, AiSpendBlockedError, aiSpendWindows, failedRequestCost, readAiSpend, reserveAiSpend, settleAiSpend, type AiSpendReservation } from "../src/lib/server/ai-spend";
import { signAuthToken } from "../src/lib/server/auth";
import { CAMPAIGN_MEMBER_MESSAGES, getNextCampaignCallForAgent, recordCallCampaignAttemptOutcome } from "../src/lib/server/call-campaigns";
import { refreshTenantModuleHealth } from "../src/lib/server/module-health";
import { createUserSession } from "../src/lib/server/sessions";
import { POST as aiTestRoute } from "../src/app/api/ai/settings/test/route";
import { POST as dispositionRoute } from "../src/app/api/call-dispositions/route";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

// Sessions are signed with the server's secret; a run without one makes its own for this process.
process.env.JWT_SECRET ||= randomBytes(32).toString("hex");

const ZONE = "America/Los_Angeles";

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const near = (actual: number, expected: number, label: string) => { assert.ok(Math.abs(actual - expected) < 1e-9, `${label} (got ${actual}, wanted ${expected})`); checks++; };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;

  try {
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Owner answers smoke', now())`, [id]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { generalSettings: { timezone: ZONE } }]);
    }
    const role = async (tenant: string, name: string, permissions: Record<string, unknown>) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, name, permissions]);
      return { id, permissions };
    };
    const person = async (tenant: string, name: string, userRole: { id: string; permissions: Record<string, unknown> }, extra: Record<string, unknown> = {}) => {
      const id = randomUUID();
      const all: Record<string, unknown> = { id, tenantId: tenant, email: `${name.toLowerCase().replace(/[^a-z]+/g, ".")}.${id.slice(0, 8)}@smoke.invalid`, name, password: "x", roleId: userRole.id, status: "ACTIVE", updatedAt: new Date().toISOString(), ...extra };
      const columns = Object.keys(all);
      await q(`insert into "User" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(all));
      return { id, tenantId: tenant, name, role: { permissions: userRole.permissions }, isTenantAdmin: (userRole.permissions.modules as any)?.admin === "full" } as any;
    };
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, run);

    // Everyone here sees every record ("ALL"), so a refusal can only come from the campaign rule.
    const adminRole = await role(tenantId, "Admin", { modules: { admin: "full" }, recordAccess: "ALL" });
    const agentRole = await role(tenantId, "Agent", { recordAccess: "ALL" });
    const ownRole = await role(tenantId, "Own records", { recordAccess: "OWN" });
    const otherAdminRole = await role(otherTenantId, "Admin", { modules: { admin: "full" }, recordAccess: "ALL" });
    const teamId = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name, "updatedAt") values ($1, $2, 'Smoke team', now())`, [teamId, tenantId]);

    const admin = await person(tenantId, "Admin", adminRole);
    const topManager = await person(tenantId, "Top manager", agentRole);
    const manager = await person(tenantId, "Manager", agentRole, { managerId: topManager.id });
    const agent = await person(tenantId, "Agent", agentRole, { managerId: manager.id });
    const otherManager = await person(tenantId, "Other manager", agentRole);
    const otherAgent = await person(tenantId, "Other agent", agentRole, { managerId: otherManager.id });
    const teamAgent = await person(tenantId, "Team agent", ownRole, { teamId });
    const outsider = await person(tenantId, "Outsider", ownRole);
    const stranger = await person(otherTenantId, "Stranger", otherAdminRole);

    const objects = new Map<string, string>();
    for (const tenant of tenants) for (const name of ["lead", "opportunity", "activity"]) {
      const id = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [id, tenant, name]);
      objects.set(`${tenant}:${name}`, id);
    }
    const lead = async (name: string, ownerId: string) => {
      const id = randomUUID();
      // No phone on purpose: taking the next call then needs no compliance or quiet-hours answer.
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "updatedAt") values ($1, $2, $3, $4, 'NEW', $5, now())`, [id, tenantId, objects.get(`${tenantId}:lead`), name, ownerId]);
      return id;
    };
    const groupId = randomUUID(); const outcomeId = randomUUID();
    await q(`insert into "DispositionGroup" (id, "tenantId", name, "isActive", "createdAt", "updatedAt") values ($1, $2, 'Smoke outcomes', true, now(), now())`, [groupId, tenantId]);
    await q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", name, "isActive", "createdAt", "updatedAt") values ($1, $2, $3, 'Spoke to them', true, now(), now())`, [outcomeId, tenantId, groupId]);

    const campaign = async (name: string, assignedTeamId: string | null, retryDelayMinutes = 60) => {
      const id = randomUUID();
      await q(`insert into "CallCampaign" (id, "tenantId", name, module, "audienceType", status, "assignedTeamId", "retryPolicy") values ($1, $2, $3, 'LEAD', 'MANUAL', 'ACTIVE', $4, $5)`, [id, tenantId, name, assignedTeamId, { maxAttempts: 3, retryDelayMinutes }]);
      return id;
    };
    const member = async (campaignId: string, leadId: string, assignedTo: string | null) => {
      const id = randomUUID();
      await q(`insert into "CallCampaignMember" (id, "tenantId", "campaignId", "leadId", status, attempts, "assignedTo", "lastAttemptAt", "nextEligibleAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, tenantId, campaignId, leadId, assignedTo ? "QUEUED" : "PENDING", assignedTo ? 1 : 0, assignedTo, assignedTo ? new Date().toISOString() : null, assignedTo ? new Date(Date.now() + 3_600_000).toISOString() : null]);
      return id;
    };
    const memberRow = async (id: string) => (await q(`select status, "assignedTo" from "CallCampaignMember" where id = $1`, [id])).rows[0];
    const outcomes = async () => Number((await q(`select count(*)::int as n from "CallDisposition" where "tenantId" = $1`, [tenantId])).rows[0].n);
    const activities = async () => Number((await q(`select count(*)::int as n from "Activity" where "tenantId" = $1`, [tenantId])).rows[0].n);

    const tokens = new Map<string, string>();
    for (const one of [admin, topManager, manager, agent, otherManager, otherAgent, teamAgent, outsider, stranger]) {
      const session = await createUserSession({ userId: one.id, tenantId: one.tenantId, userAgent: "owner-answers-smoke", ipAddress: "127.0.0.1" });
      tokens.set(one.id, await signAuthToken({ sub: one.id, tenantId: one.tenantId, sid: session.id } as any, { expiresIn: "1h" }));
    }
    // Each call in a request context of its own, as the server gives every request.
    const logOutcome = (who: { id: string } | null, body: Record<string, unknown>, token = who ? tokens.get(who.id)! : "not-a-session") =>
      runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: null, requestScoped: true } as any, async () => {
        const response = await dispositionRoute(new Request("http://localhost/api/call-dispositions", {
          method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-forwarded-for": "127.0.0.1" }, body: JSON.stringify({ dispositionOutcomeId: outcomeId, ...body }),
        }));
        return { status: response.status, body: await response.json().catch(() => null) };
      });

    // ---- Decision 8: a campaign member's outcome ----------------------------------------------------------------------
    const open = await campaign("Open campaign", null);
    const teamOnly = await campaign("Team campaign", teamId);
    const leads = { a: await lead("Asha", agent.id), b: await lead("Bala", agent.id), c: await lead("Chitra", agent.id), d: await lead("Dev", agent.id), e: await lead("Esha", agent.id), f: await lead("Farid", agent.id) };
    const withAgent = { a: await member(open, leads.a, agent.id), b: await member(open, leads.b, agent.id), c: await member(open, leads.c, agent.id), d: await member(open, leads.d, agent.id), e: await member(open, leads.e, agent.id) };

    // Another agent, who can open the lead and could log an outcome for it any other way.
    const [outcomesBefore, activitiesBefore] = [await outcomes(), await activities()];
    const refused = await logOutcome(otherAgent, { leadId: leads.a, campaignMemberId: withAgent.a });
    equal([refused.status, refused.body?.message, refused.body?.code], [403, CAMPAIGN_MEMBER_MESSAGES.CALL_CAMPAIGN_MEMBER_FORBIDDEN, "USER_MESSAGE"], "another agent is refused with a plain sentence");
    equal([await outcomes(), await activities(), await memberRow(withAgent.a)], [outcomesBefore, activitiesBefore, { status: "QUEUED", assignedTo: agent.id }], "and nothing was written: no outcome, no activity, the member as it was");
    equal((await logOutcome(otherAgent, { leadId: leads.a })).status, 200, "the same person can still log an ordinary outcome for that lead");
    equal((await logOutcome(otherManager, { leadId: leads.a, campaignMemberId: withAgent.a })).status, 403, "somebody else's manager is refused");
    await assert.rejects(() => as(otherAgent, () => recordCallCampaignAttemptOutcome(otherAgent, withAgent.a, { disposed: true })), (error: any) => error?.message === "CALL_CAMPAIGN_MEMBER_FORBIDDEN"); checks++;
    equal(await memberRow(withAgent.a), { status: "QUEUED", assignedTo: agent.id }, "the member writer itself refuses too");

    // An outcome about another record can't close the campaign call (27 Dec 2026).
    const otherLead = await logOutcome(agent, { leadId: leads.b, campaignMemberId: withAgent.a });
    equal([otherLead.status, otherLead.body?.message, otherLead.body?.code], [400, CAMPAIGN_MEMBER_MESSAGES.CALL_CAMPAIGN_MEMBER_OTHER_RECORD, "USER_MESSAGE"], "an outcome that names another lead than the campaign member's is refused");
    equal([await outcomes(), await memberRow(withAgent.a)], [outcomesBefore + 1, { status: "QUEUED", assignedTo: agent.id }], "nothing is saved on the other lead, and the campaign call stays open");

    // The agent, the managers above them, an admin.
    equal([(await logOutcome(agent, { leadId: leads.a, campaignMemberId: withAgent.a })).status, (await memberRow(withAgent.a)).status], [200, "COMPLETED"], "the agent the member is with logs its outcome");
    equal([(await logOutcome(manager, { leadId: leads.b, campaignMemberId: withAgent.b })).status, (await memberRow(withAgent.b)).status], [200, "COMPLETED"], "so does the agent's manager");
    equal([(await logOutcome(topManager, { leadId: leads.c, campaignMemberId: withAgent.c })).status, (await memberRow(withAgent.c)).status], [200, "COMPLETED"], "and the manager's manager");
    equal([(await logOutcome(admin, { leadId: leads.d, campaignMemberId: withAgent.d })).status, (await memberRow(withAgent.d)).status], [200, "COMPLETED"], "and a workspace admin");
    const unnamed = await logOutcome(agent, { campaignMemberId: withAgent.e });
    equal([unnamed.status, unnamed.body?.leadId], [200, leads.e], "an agent never needs a manager for their own member, and an outcome that names no record is the member's lead's");

    // Another workspace, an id nobody has, nobody signed in.
    const foreign = await logOutcome(stranger, { campaignMemberId: withAgent.e, dispositionOutcomeId: outcomeId });
    equal([foreign.status, foreign.body?.message], [404, CAMPAIGN_MEMBER_MESSAGES.CALL_CAMPAIGN_MEMBER_NOT_FOUND], "another workspace's admin gets 404 for this workspace's member");
    equal((await logOutcome(admin, { leadId: leads.e, campaignMemberId: randomUUID() })).status, 404, "an id that doesn't exist is 404, for an admin too");
    equal((await logOutcome(null, { leadId: leads.e, campaignMemberId: withAgent.e })).status, 401, "signed out is 401");

    // A member nobody has taken yet: the rule of "Get next call".
    const untakenOpen = await member(open, leads.f, null);
    equal([(await logOutcome(otherAgent, { leadId: leads.f, campaignMemberId: untakenOpen })).status, (await memberRow(untakenOpen)).status], [200, "COMPLETED"], "a member nobody has taken, in a campaign with no team: anyone with calling, as before");
    const [teamLead, outsiderLead] = [await lead("Gita", teamAgent.id), await lead("Hari", outsider.id)];
    const [untakenTeam, untakenOutside] = [await member(teamOnly, teamLead, null), await member(teamOnly, outsiderLead, null)];
    equal([(await logOutcome(outsider, { leadId: outsiderLead, campaignMemberId: untakenOutside })).status, (await memberRow(untakenOutside)).status], [403, "PENDING"], "in a team's campaign, someone outside the team is refused, as they are for the next call");
    await assert.rejects(() => as(outsider, () => getNextCampaignCallForAgent(outsider, teamOnly)), (error: any) => error?.message === "FORBIDDEN"); checks++;
    equal((await logOutcome(teamAgent, { leadId: teamLead, campaignMemberId: untakenTeam })).status, 200, "a member of the team is not");

    // The real flow, and a member that someone else took over after its retry time.
    const flow = await campaign("Flow campaign", null, 0);
    const flowLead = await lead("Indu", agent.id);
    const flowMember = await member(flow, flowLead, null);
    const taken = await as(agent, () => getNextCampaignCallForAgent(agent, flow));
    equal([taken?.member?.id, (await memberRow(flowMember)).assignedTo], [flowMember, agent.id], "Get next call gives the member to the agent who asked");
    await q(`update "CallCampaignMember" set "nextEligibleAt" = now() - interval '1 minute' where id = $1`, [flowMember]);
    const retaken = await as(otherAgent, () => getNextCampaignCallForAgent(otherAgent, flow));
    equal([retaken?.member?.id, (await memberRow(flowMember)).assignedTo], [flowMember, otherAgent.id], "after its retry time another agent can take it");
    equal((await logOutcome(agent, { leadId: flowLead, campaignMemberId: flowMember })).status, 403, "the first agent is then refused: it is with someone else");
    equal([(await logOutcome(otherAgent, { leadId: flowLead, campaignMemberId: flowMember })).status, (await memberRow(flowMember)).status], [200, "COMPLETED"], "and the agent who has it now logs the outcome");

    // ---- Decision 9: AI spend limits ----------------------------------------------------------------------------------
    const clearUsage = () => q(`delete from "AiUsageLog" where "tenantId" = any($1::text[])`, [tenants]);
    const usageRow = async (id: string) => (await q(`select status, "errorMessage", "tokensIn", "tokensOut", "estimatedCostUsd"::float8 as cost, "latencyMs" from "AiUsageLog" where id = $1`, [id])).rows[0];
    const request = (expectedUsd: number, limits: { day?: number | null; month?: number | null } = {}, who: any = agent) => ({
      tenantId: who.tenantId, userId: who.id, module: "summarize_record", promptTemplateKey: "summarize_record", entityType: "LEAD", entityId: leads.a,
      expectedUsd, dailyLimitUsd: limits.day ?? null, monthlyLimitUsd: limits.month ?? null,
    });
    const reserve = (expectedUsd: number, limits: { day?: number | null; month?: number | null }, now = new Date(), who: any = agent) => as(who, () => reserveAiSpend(request(expectedUsd, limits, who), now));
    const tryReserve = (expectedUsd: number, limits: { day?: number | null; month?: number | null }, now = new Date(), who: any = agent): Promise<AiSpendReservation | AiSpendBlockedError> =>
      reserve(expectedUsd, limits, now, who).catch((error) => { if (error instanceof AiSpendBlockedError) return error; throw error; });
    const settle = (reservation: AiSpendReservation, outcome: Parameters<typeof settleAiSpend>[1]) => as(agent, () => settleAiSpend(reservation, outcome));
    const spend = (now = new Date(), tenant = tenantId) => as({ tenantId: tenant, id: tenant === tenantId ? agent.id : stranger.id }, () => readAiSpend(tenant, aiSpendWindows(now, ZONE)));
    const price = (tokensIn: number, tokensOut: number) => (tokensIn * 2 + tokensOut * 10) / 1_000_000;
    const windows = aiSpendWindows(new Date(), ZONE);
    check(windows.dayStart.getUTCHours() === 7 || windows.dayStart.getUTCHours() === 8, "the workspace's midnight (Los Angeles) is not UTC's");

    // (a) what a failed request costs
    await clearUsage();
    const used = await reserve(0.3, { day: 1 });
    equal(await usageRow(used.id), { status: "FAILED", errorMessage: AI_SPEND_IN_PROGRESS, tokensIn: null, tokensOut: null, cost: 0.3, latencyMs: null }, "before the provider is called the row holds the amount set aside");
    equal(await spend(), { day: { settledUsd: 0, inFlightUsd: 0.3 }, month: { settledUsd: 0, inFlightUsd: 0.3 } }, "and the limit counts it as running");
    await settle(used, { status: "FAILED", ...failedRequestCost({ tokensIn: 20_000, tokensOut: 8_000 }, used.reservedUsd, price), latencyMs: 1234, errorMessage: "The AI provider reached the output token limit [AI_PROVIDER_OUTPUT_LIMIT]" });
    const usedRow = await usageRow(used.id);
    equal([usedRow.status, usedRow.tokensIn, usedRow.tokensOut, usedRow.latencyMs], ["FAILED", 20_000, 8_000, 1234], "a request that failed after using tokens keeps its tokens");
    near(usedRow.cost, 0.12, "and its real cost");
    near((await spend()).day.settledUsd, 0.12, "which the limit counts (it counted nothing for a failed request before)");
    const unused = await reserve(0.3, { day: 1 });
    await settle(unused, { status: "FAILED", ...failedRequestCost("NONE", unused.reservedUsd, price), latencyMs: 5, errorMessage: "The AI provider can't be reached." });
    equal([(await usageRow(unused.id)).cost, (await usageRow(unused.id)).status], [null, "FAILED"], "a failure that never reached the provider gives the amount back");
    const unknown = await reserve(0.3, { day: 1 });
    await settle(unknown, { status: "FAILED", ...failedRequestCost("UNKNOWN", unknown.reservedUsd, price), latencyMs: 30_000, errorMessage: "The AI provider took too long to answer. Try again." });
    equal([(await usageRow(unknown.id)).cost, (await usageRow(unknown.id)).errorMessage], [0.3, "The AI provider took too long to answer. Try again."], "a timeout keeps the amount set aside: nobody can know what it cost");
    const worked = await reserve(0.3, { day: 1 });
    await settle(worked, { status: "SUCCESS", tokensIn: 1000, tokensOut: 500, costUsd: price(1000, 500), latencyMs: 800 });
    equal(await usageRow(worked.id), { status: "SUCCESS", errorMessage: null, tokensIn: 1000, tokensOut: 500, cost: 0.007, latencyMs: 800 }, "a request that worked is settled to its real cost");
    const total = await spend();
    near(total.day.settledUsd, 0.12 + 0.3 + 0.007, "today's figure: the failed request with tokens, the timeout and the success");
    equal(total.day.inFlightUsd, 0, "nothing is left running");

    // The figure an admin sees is that same figure.
    await q(`insert into "AiProviderSettings" ("tenantId", enabled, "providerMode", "dailySpendLimitUsd", "monthlySpendLimitUsd", "allowedModules", "updatedAt") values ($1, false, 'DISABLED', 1, 20, '["LEAD"]', now())
             on conflict ("tenantId") do update set "dailySpendLimitUsd" = 1, "monthlySpendLimitUsd" = 20`, [tenantId]);
    const running = await reserve(0.25, { day: 1 });
    const refusedNow = await tryReserve(0.4, { day: 1 });
    check(refusedNow instanceof AiSpendBlockedError && refusedNow.decision.reason === "NOT_ENOUGH_LEFT" && refusedNow.decision.busy, "0.427 settled + 0.25 running + 0.4 would pass 1.00: refused, and told it is because of a request still running");
    check(/Try again in a moment/.test((refusedNow as Error).message), "with a sentence that says to try again");
    const dashboard: any = await as(admin, () => getAiUsageDashboard(admin));
    near(dashboard.budget.spendToday, 0.427 + 0.25, "Usage and cost shows what the limit counts: settled and running");
    near(dashboard.budget.reservedNow, 0.25, "with the part that is set aside");
    equal([dashboard.budget.refusedToday, dashboard.budget.dailyAlert, dashboard.budget.monthlyAlert, dashboard.budget.timeZone], [1, true, false, ZONE], "and says a request was refused, though spend is under the limit");
    equal([Number(dashboard.totals.failures), dashboard.recent.filter((row: any) => row.status === "IN_PROGRESS").length], [3, 1], "a request still running is shown as running, not as a failure");
    near((await spend(new Date(), otherTenantId)).day.settledUsd, 0, "another workspace's limit counts none of this");
    // (Not in the first quarter of an hour of the workspace's day: moving the row back would put it in yesterday.)
    if (Date.now() - windows.dayStart.getTime() > 15 * 60_000) {
      await q(`update "AiUsageLog" set "createdAt" = now() - interval '11 minutes' where id = $1`, [running.id]);
      const later: any = await as(admin, () => getAiUsageDashboard(admin));
      equal([Number(later.totals.failures), later.recent.filter((row: any) => row.status === "IN_PROGRESS").length], [3, 0], "a request that never came back stops showing as running");
      near(later.budget.spendToday, 0.427 + 0.25, "and its amount stays counted");
    }

    // (b) the workspace's own day: a second before its midnight and a second after
    await clearUsage();
    const midnight = windows.dayStart;
    const at = (seconds: number) => new Date(midnight.getTime() + seconds * 1000);
    const lateSpend = await reserve(0.9, { day: 1 }, at(-2));
    await settle(lateSpend, { status: "SUCCESS", tokensIn: 1, tokensOut: 1, costUsd: 0.9, latencyMs: 1 });
    const beforeMidnight = await tryReserve(0.2, { day: 1 }, at(-1));
    check(beforeMidnight instanceof AiSpendBlockedError && beforeMidnight.decision.window === "DAY", "a second before the workspace's midnight, yesterday's spend still counts");
    const afterMidnight = await tryReserve(0.2, { day: 1 }, at(1));
    check(!(afterMidnight instanceof Error), "a second after it, the day is new (in UTC both moments are the same day)");
    near((await spend(at(1))).day.inFlightUsd, 0.2, "and holds only the new request");
    near((await spend(at(-1))).day.settledUsd, 0.9, "while the day before holds the old one");
    equal((await q(`select "errorMessage" from "AiUsageLog" where "tenantId" = $1 and status = 'BLOCKED_BUDGET'`, [tenantId])).rows.map((row: any) => row.errorMessage), ["AI_BUDGET_DAY_NOT_ENOUGH_LEFT"], "the refusal is recorded with the limit that refused it");
    // The month turns at the workspace's midnight as well.
    await clearUsage();
    const monthStart = windows.monthStart;
    const lastMonth = await reserve(5, {}, new Date(monthStart.getTime() - 2000));
    await settle(lastMonth, { status: "SUCCESS", tokensIn: 1, tokensOut: 1, costUsd: 5, latencyMs: 1 });
    const endOfMonth = await tryReserve(0.5, { month: 1 }, new Date(monthStart.getTime() - 1000));
    check(endOfMonth instanceof AiSpendBlockedError && endOfMonth.decision.window === "MONTH" && endOfMonth.decision.reason === "REACHED", "a second before the month ends, the month's limit is used up");
    check(!((await tryReserve(0.5, { month: 1 }, new Date(monthStart.getTime() + 1000))) instanceof Error), "a second into the new month it is not");

    // (c) requests at the same moment
    await clearUsage();
    const together = await Promise.all(Array.from({ length: 8 }, () => tryReserve(0.3, { day: 1 })));
    const started = together.filter((one): one is AiSpendReservation => !(one instanceof Error));
    equal([started.length, together.length - started.length], [3, 5], "eight requests of 0.30 at once against a limit of 1.00: three start, five are refused");
    near((await spend()).day.inFlightUsd, 0.9, "what is set aside never passes the limit");
    check(together.filter((one) => one instanceof AiSpendBlockedError).every((one) => (one as AiSpendBlockedError).decision.busy), "the refused ones are told others are running");
    equal(Number((await q(`select count(*)::int as n from "AiUsageLog" where "tenantId" = $1 and status = 'BLOCKED_BUDGET'`, [tenantId])).rows[0].n), 5, "each refusal is in the usage log");
    for (const one of started) await settle(one, { status: "SUCCESS", tokensIn: 100, tokensOut: 50, costUsd: 0.05, latencyMs: 10 });
    near((await spend()).day.settledUsd, 0.15, "settled to what they really cost");
    check(!((await tryReserve(0.3, { day: 1 })) instanceof Error), "the room they gave back can be used again");
    // No limit: nothing is refused, however many at once.
    await clearUsage();
    const free = await Promise.all(Array.from({ length: 6 }, () => tryReserve(50, {})));
    equal(free.filter((one) => one instanceof Error).length, 0, "a workspace with no limit refuses nothing");
    // The other workspace's requests neither wait for nor count against this one.
    const strangerRequest = await tryReserve(0.9, { day: 1 }, new Date(), stranger);
    check(!(strangerRequest instanceof Error), "another workspace has its own limit");

    // (d) "Test connection" (owner's answer of 26 Dec 2026), through the real route. The provider's address is this
    // laptop's, which the outbound guard never calls: the test fails before anything leaves, as with an address that is down.
    await clearUsage();
    await q(`update "AiProviderSettings" set enabled = true, "providerMode" = 'SELF_HOSTED', "endpointUrl" = 'http://127.0.0.1:9/v1', model = 'gpt-4o-mini', "dailySpendLimitUsd" = 1, "monthlySpendLimitUsd" = 20 where "tenantId" = $1`, [tenantId]);
    const testConnection = (who: { id: string }) => runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: null, requestScoped: true } as any, async () => {
      const response = await aiTestRoute(new Request("http://localhost/api/ai/settings/test", { method: "POST", headers: { authorization: `Bearer ${tokens.get(who.id)}`, "x-forwarded-for": "127.0.0.1" } }));
      return { status: response.status, body: await response.json().catch(() => null) };
    });
    const testRows = async () => (await q(`select "userId", module, status, "errorMessage", "estimatedCostUsd"::float8 as cost from "AiUsageLog" where "tenantId" = $1 order by "createdAt", id`, [tenantId])).rows;
    equal([(await testConnection(agent)).status, (await testRows()).length], [403, 0], "only a workspace admin can test the connection, and a refused person leaves no row");
    const unreachable = await testConnection(admin);
    equal([unreachable.status, unreachable.body], [200, { ok: false, message: "The AI provider can't be reached." }], "a provider that can't be reached is a failed test");
    equal(await testRows(), [{ userId: admin.id, module: "CONNECTION_TEST", status: "FAILED", errorMessage: "The AI provider can't be reached.", cost: null }], "it has its row in the usage log, as a test, and gave back what was set aside");
    // Today's limit is used up.
    const spent = await reserve(1, {});
    await settle(spent, { status: "SUCCESS", tokensIn: 1, tokensOut: 1, costUsd: 1, latencyMs: 1 });
    const stopped = await testConnection(admin);
    equal([stopped.status, stopped.body], [200, { ok: false, blocked: true, message: "The connection wasn't tested: this workspace's AI spend limit for today is used up. It starts again at midnight, or raise it under Limits on this page." }], "a used-up limit refuses the test, and says that nothing was tested");
    const lastRow = (await testRows()).at(-1);
    equal([lastRow.module, lastRow.status, lastRow.errorMessage, lastRow.cost], ["CONNECTION_TEST", "BLOCKED_BUDGET", "AI_BUDGET_DAY_REACHED", null], "the refusal is in the usage log too");
    // A little is left, but not a test's worst case.
    await q(`update "AiProviderSettings" set "dailySpendLimitUsd" = 1.0000001 where "tenantId" = $1`, [tenantId]);
    equal((await testConnection(admin)).body, { ok: false, blocked: true, message: "The connection wasn't tested: what is left of this workspace's AI spend limit for today doesn't cover a test. It starts again at midnight, or raise it under Limits on this page." }, "nor can a test go past the limit");
    // Usage and cost shows them; a limit raised lets the next test through.
    const withTests: any = await as(admin, () => getAiUsageDashboard(admin));
    equal([withTests.recent.filter((row: any) => row.module === "CONNECTION_TEST").map((row: any) => row.status), withTests.budget.refusedToday], [["BLOCKED_BUDGET", "BLOCKED_BUDGET", "FAILED"], 2], "Usage and cost lists the tests, newest first, and counts the refused ones");
    await q(`update "AiProviderSettings" set "dailySpendLimitUsd" = 2 where "tenantId" = $1`, [tenantId]);
    equal((await testConnection(admin)).body.message, "The AI provider can't be reached.", "once the limit is raised the test is tried again");
    // No monthly limit ever set: the standard 25 dollars count, and every admin is told once (SVC-13, 1 Jan 2027).
    await clearUsage();
    await q(`update "AiProviderSettings" set "dailySpendLimitUsd" = null, "monthlySpendLimitUsd" = null where "tenantId" = $1`, [tenantId]);
    const spendAlerts = async () => (await q(`select "userId", title from "Notification" where "tenantId" = $1 and title like 'The AI assistant%' order by "createdAt", id`, [tenantId])).rows;
    const mostOfIt = await reserve(24, {});
    await settle(mostOfIt, { status: "SUCCESS", tokensIn: 1, tokensOut: 1, costUsd: 24, latencyMs: 1 });
    equal([(await testConnection(admin)).body.message, await spendAlerts()], ["The AI provider can't be reached.", []], "24 dollars without a set limit: the test is still tried");
    const restOfIt = await reserve(1, {});
    await settle(restOfIt, { status: "SUCCESS", tokensIn: 1, tokensOut: 1, costUsd: 1, latencyMs: 1 });
    const atStandard = [await testConnection(admin), await testConnection(admin)];
    equal(atStandard.map((answer) => answer.body.blocked), [true, true], "25 dollars without a set limit: refused");
    equal(await spendAlerts(), [{ userId: admin.id, title: "The AI assistant has reached this month's limit of $25.00" }], "the admins, and nobody else, are told once");
    equal(((await as(admin, () => getAiUsageDashboard(admin))) as any).budget.monthlySpendLimitUsd, 25, "Usage and cost shows the standard limit");
    await q(`update "AiProviderSettings" set "monthlySpendLimitUsd" = 40 where "tenantId" = $1`, [tenantId]);
    equal((await testConnection(admin)).body.message, "The AI provider can't be reached.", "an admin's own figure counts instead");
    // Nothing set up: nothing to send, nothing to count.
    const rowsBefore = (await testRows()).length;
    await q(`update "AiProviderSettings" set enabled = false where "tenantId" = $1`, [tenantId]);
    equal([(await testConnection(admin)).body.ok, (await testRows()).length], [false, rowsBefore], "with the assistant off a test sends nothing and leaves no row");

    // Trying out a wrong key doesn't make the module read as failing for everyone (Settings › Workspace › Modules); people's requests failing still does.
    await q(`update "AiProviderSettings" set enabled = true where "tenantId" = $1`, [tenantId]);
    const aiHealth = async () => JSON.stringify((await as(admin, () => refreshTenantModuleHealth(tenantId))).find((row: any) => row.moduleKey === "AI_COPILOT") ?? null);
    const failedRows = (module: string) => q(`insert into "AiUsageLog" (id, "tenantId", "userId", module, status, "errorMessage", "createdAt") select gen_random_uuid()::text, $1, $2, $3, 'FAILED', 'AI provider returned 401', now() from generate_series(1, 5)`, [tenantId, admin.id, module]);
    await clearUsage();
    await failedRows("CONNECTION_TEST");
    check(!(await aiHealth()).includes("AI requests"), "five failed connection tests don't mark the AI module as failing");
    await failedRows("summarize_record");
    check((await aiHealth()).includes("AI requests"), "five failed requests of people's do");

    console.log(`owner-answers-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((r: any) => r.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
