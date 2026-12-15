/**
 * Local-only real-database check of the demo workspace seed (Part 2):
 *   - the small seed builds a separate smoke workspace through the app's own functions;
 *   - counts, links and phones are right; the safety audit is clean;
 *   - all six users sign in through the real login route and their session works;
 *   - only the admin is a workspace admin;
 *   - the wipe removes every row of that workspace and nothing else.
 * Run: npx tsx scripts/demo-seed-smoke.ts
 */
import { createRequire } from "module";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { closePool, getPool } from "../src/lib/db/pool";
import { isTenantAdminPermissions } from "../src/lib/tenant-admin";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { DEFAULT_DEMO_PASSWORD, DEMO_WORKSPACE, SMOKE_WORKSPACE } from "./demo/config";
import { auditDemoSafety, buildDemoWorkspace, safetyViolations } from "./demo/build";
import { wipeDemoWorkspace } from "./demo/wipe";
import { legacyEmailCampaignsAllowed } from "./demo/growth";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows;
  const n = async (text: string, params: unknown[] = [SMOKE_WORKSPACE.id]) => Number((await q(text, params))[0].n);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const demoLeadsBefore = await n(`select count(*)::int as n from "Lead" where "tenantId" = $1`, [DEMO_WORKSPACE.id]);
  const otherTenantsBefore = await n(`select count(*)::int as n from "Tenant" where id <> $1`);
  try {
    await wipeDemoWorkspace(d.directDatabaseUrl(), SMOKE_WORKSPACE);
    const { people } = await buildDemoWorkspace(SMOKE_WORKSPACE, { reset: true, confirmProduction: false, size: "small" }, DEFAULT_DEMO_PASSWORD, d.directDatabaseUrl(), () => undefined);
    const t = SMOKE_WORKSPACE.id;

    check(await n(`select count(*)::int as n from "Lead" where "tenantId" = $1`) === 30, "30 leads");
    check(await n(`select count(*)::int as n from "Lead" where "tenantId" = $1 and "ownerId" is null`) === 0, "every lead has an owner");
    check(await n(`select count(*)::int as n from "Lead" where "tenantId" = $1 and phone !~ '^\\+91[6-9][0-9]{9}$'`) === 0, "every lead phone is E.164 +91");
    check(await n(`select count(*)::int as n from "Lead" where "tenantId" = $1 and email not like '%.example'`) === 0, "every lead email is on a reserved domain");
    check(await n(`select count(*)::int as n from "Opportunity" where "tenantId" = $1`) >= 12, "at least 12 opportunities");
    check(await n(`select count(*)::int as n from "Opportunity" where "tenantId" = $1 and title !~ '^University [1-8] – '`) === 0, "every opportunity is named University N – …");
    check(await n(`select count(*)::int as n from "Activity" where "tenantId" = $1`) >= 40, "activities and call activities exist");
    check(await n(`select count(*)::int as n from "Activity" where "tenantId" = $1 and "leadId" is null and "opportunityId" is null`) === 0, "every activity is linked to a record");
    check(await n(`select count(*)::int as n from "Activity" where "tenantId" = $1 and "createdAt" < now() - interval '1 day'`) > 0, "activity history is spread back in time");
    check(await n(`select count(*)::int as n from "TelephonyCallLog" where "tenantId" = $1 and duration > 0`) > 0, "answered calls have durations");
    check(await n(`select count(*)::int as n from "Task" where "tenantId" = $1 and status not in ('COMPLETED', 'CANCELLED') and "dueAt" < now()`) > 0, "there are overdue tasks");
    check(await n(`select count(*)::int as n from "Task" where "tenantId" = $1 and "reminderAt" is not null`) === 0, "no task reminders for the worker");
    check(await n(`select count(*)::int as n from "Application" where "tenantId" = $1`) >= 1, "applications exist");
    check(await n(`select count(*)::int as n from "Case" where "tenantId" = $1`) === 4, "4 cases");
    check(await n(`select count(*)::int as n from "Case" where "tenantId" = $1 and "resolvedAt" is not null and ("requesterEmail" is not null or "requesterPhone" is not null)`) === 0, "resolved cases have no requester contact (no survey email)");
    check(await n(`select count(*)::int as n from "PartnerInvoice" where "tenantId" = $1`) >= 1, "a partner invoice exists");
    check(await n(`select count(*)::int as n from "GamificationPointsLedger" where "tenantId" = $1`) >= 1, "gamification points exist");
    check(await n(`select count(*)::int as n from "MarketingCampaign" where "tenantId" = $1`) === 4, "4 campaigns");
    // Final-gate R3 (P3 rules): with the email campaigns key on, email campaigns are engine (COMM_V1) drafts and
    // there is no legacy EMAIL campaign; nobody approved a campaign they wrote or asked a review for; nothing runs.
    const emailMoved = !(await legacyEmailCampaignsAllowed(t));
    check(await n(`select count(*)::int as n from "MarketingCampaign" where "tenantId" = $1 and engine = 'LEGACY' and channel = 'EMAIL'`) === (emailMoved ? 0 : 2), `legacy email campaigns only while the email campaigns key is off (key ${emailMoved ? "on" : "off"})`);
    check(await n(`select count(*)::int as n from "MarketingCampaign" where "tenantId" = $1 and engine = 'COMM_V1' and status = 'DRAFT' and channel = 'EMAIL'`) === (emailMoved ? 2 : 0), "email campaigns on the Communications engine are drafts");
    check(await n(`select count(*)::int as n from "MarketingCampaign" where "tenantId" = $1 and "approvalBasis" = 'REQUESTED' and "approvedBy" is not null and ("approvedBy" = "createdBy" or "approvedBy" = "submittedBy")`) === 0, "no self-approved campaign (P3-Q3)");
    check(await n(`select count(*)::int as n from "MarketingCampaign" where "tenantId" = $1 and status = 'APPROVED' and "approvalBasis" = 'NO_POLICY'`) === 1, "the approved campaign was approved without a review (P3-Q4)");
    check(await n(`select count(*)::int as n from "MarketingCampaign" where "tenantId" = $1 and status in ('RUNNING', 'SCHEDULED', 'VALIDATING')`) === 0, "no campaign is running, scheduled or validating");
    check(await n(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and status in ('QUEUED', 'SENDING')`) === 0, "nothing queued to send");
    check(await n(`select count(*)::int as n from "User" where "tenantId" = $1 and "mustChangePassword" = true`) === 0, "demo logins are not temporary passwords (presenters share them)");
    check(await n(`select count(*)::int as n from "AssignmentRule" where "tenantId" = $1`) === 3, "3 assignment rules");
    check(await n(`select count(*)::int as n from "LeadScoringRule" where "tenantId" = $1`) === 7, "7 scoring rules");
    check(safetyViolations(await auditDemoSafety(t)).length === 0, "nothing the worker could send");

    for (const key of ["admin", "head", "senior", "priya", "arjun", "partner"] as const) {
      const person = people[key];
      const [row] = await q(`select password, status, "mfaEnabled" from "User" where id = $1`, [person.userId]);
      check(row.status === "ACTIVE" && !row.mfaEnabled && (await bcrypt.compare(DEFAULT_DEMO_PASSWORD, row.password)), `${person.email}: active, no MFA, password matches`);
      const { POST } = await import("../src/app/api/auth/login/route");
      const response: any = await POST(new Request("http://localhost/api/auth/login", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `10.9.0.${checks % 250}`, "user-agent": "demo-seed-smoke" }, body: JSON.stringify({ email: person.email, password: DEFAULT_DEMO_PASSWORD }) }));
      const body = await response.json();
      check(response.status === 200 && body.user?.id === person.userId && !body.passwordExpired && !body.mfaRequired, `${person.email}: signs in through the login route`);
      const token = response.cookies?.get?.("token")?.value;
      // Route handlers called in-process have no cookie store, so the session token from the login cookie is sent as a bearer token.
      const session = { authorization: `Bearer ${token}`, "user-agent": "demo-seed-smoke" };
      const { GET: me } = await import("../src/app/api/auth/me/route");
      const meResponse: any = token ? await me(new Request("http://localhost/api/auth/me", { headers: session })) : null;
      const meBody: any = meResponse ? await meResponse.json() : null;
      check(meResponse?.status === 200 && meBody?.id === person.userId && meBody?.tenantId === t, `${person.email}: the session works (GET /api/auth/me)`);
      if (key === "partner") {
        const { GET: partnerMe } = await import("../src/app/api/partners/me/route");
        const partnerResponse: any = await partnerMe(new Request("http://localhost/api/partners/me", { headers: session }));
        check(partnerResponse.status === 200, `${person.email}: the partner profile route answers (got ${partnerResponse.status} ${partnerResponse.status === 200 ? "" : JSON.stringify(await partnerResponse.clone().json().catch(() => null))})`);
      }
      const [role] = await q(`select r.permissions from "User" u join "Role" r on r.id = u."roleId" where u.id = $1`, [person.userId]);
      check(isTenantAdminPermissions(role?.permissions) === (key === "admin"), `${person.email}: workspace admin only for the admin`);
      const actor: any = await getCurrentUserById(person.userId);
      check(!!actor.isTenantAdmin === (key === "admin"), `${person.email}: the app agrees on admin access`);
    }

    await wipeDemoWorkspace(d.directDatabaseUrl(), SMOKE_WORKSPACE);
    const tables = (await q(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    let left = 0;
    for (const table of tables) left += await n(`select count(*)::int as n from "${table}" where "tenantId"::text = $1`);
    check(left === 0 && (await n(`select count(*)::int as n from "Tenant" where id = $1`)) === 0, "the wipe leaves no row of the smoke workspace");
    check((await n(`select count(*)::int as n from "Tenant" where id <> $1`)) === otherTenantsBefore, "no other workspace was touched");
    check((await n(`select count(*)::int as n from "Lead" where "tenantId" = $1`, [DEMO_WORKSPACE.id])) === demoLeadsBefore, "the demo workspace was not touched");

    console.log(`demo-seed-smoke: ${checks} checks passed`);
  } finally {
    await wipeDemoWorkspace(d.directDatabaseUrl(), SMOKE_WORKSPACE).catch(() => undefined);
  }
}

let exitCode = 0;
main()
  .catch((error) => { console.error(error); exitCode = 1; })
  .finally(async () => {
    try { await closePool(); } catch { /* already closed */ }
    process.exit(exitCode);
  });
