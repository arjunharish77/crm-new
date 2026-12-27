/**
 * Local-only real-database check for public form submissions: assignment runs on
 * the submission's own transaction, automations after commit.
 *   - a form lead gets an owner from a round-robin rule, and the assignment log names that owner;
 *   - a LEAD_CREATED "create task" automation creates its task, owned by the assigned rep, and its
 *     run is recorded as COMPLETED (it used to wait on the uncommitted lead until the 30 s timeout);
 *   - the form's own task gets the assigned rep as owner;
 *   - a second submission goes to the other rep; the rule's cursor and assignment log count match
 *     the assignments that really happened;
 *   - a submission that fails at its last write leaves nothing behind (no lead, assignment log,
 *     tasks or automation runs) and the cursor does not move.
 * Temporary tenant, removed afterwards. Platform-admin actor so module checks pass.
 * Run: npx tsx scripts/form-submit-side-effects-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import pg from "pg";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { createFormForTenant, getFormSubmissionsForTenant, submitPublicForm, updateFormForTenant } from "../src/lib/repositories/forms-postgres";
import { listAttributionTouchesForRecord } from "../src/lib/server/marketing-journeys";
import { createAutomationForTenant } from "../src/lib/repositories/automations-postgres";
import { createAssignmentRuleForTenant } from "../src/lib/server/admin-modules";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };

  const tenantId = randomUUID();
  const roleId = randomUUID();
  const adminId = randomUUID();
  const repA = randomUUID();
  const repB = randomUUID();
  // A workspace admin. The fixture used to claim isPlatformAdmin with no PlatformAdmin row, which the
  // checked audit writer (Communications B04-A) correctly refuses.
  const admin = { id: adminId, tenantId, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } };
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Form submit smoke', now())`, [tenantId]);
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke admin', '{"recordAccess":"ALL","modules":{"admin":"full"}}', now())`, [roleId, tenantId]);
    for (const [id, label] of [[adminId, "admin"], [repA, "rep-a"], [repB, "rep-b"]]) {
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenantId, `form.${label}.${id.slice(0, 6)}@smoke.invalid`, `Smoke ${label}`, roleId]);
    }

    // Highest priority so any rule seeded for a new workspace can't win.
    const rule: any = await createAssignmentRuleForTenant(admin as any, {
      name: "Form round robin",
      entityType: "LEAD",
      type: "ROUND_ROBIN",
      priority: 1000,
      isDefault: true,
      config: { userPool: [repA, repB] },
    });
    await createAutomationForTenant(admin as any, {
      name: "New form lead follow-up",
      trigger: { type: "LEAD_CREATED" },
      isActive: true,
      workflow: {
        nodes: [
          { id: "t", type: "custom", data: { type: "trigger", label: "Start" } },
          { id: "task", type: "custom", data: { type: "create_task", label: "Task", title: "Call the new applicant" } },
        ],
        edges: [{ id: "e1", source: "t", target: "task" }],
      },
    });
    const form: any = await createFormForTenant(admin as any, { name: "Smoke admissions" });
    await updateFormForTenant(admin as any, form.id, {
      config: {
        fields: [
          { id: "name", type: "TEXT", label: "Name", mapping: "lead.name" },
          { id: "email", type: "EMAIL", label: "Email", mapping: "lead.email" },
          { id: "followup", type: "TEXT", label: "Follow-up", mapping: "task.title", sourceModule: "task" },
          { id: "due", type: "DATE", label: "When", mapping: "task.dueAt", sourceModule: "task" },
          { id: "remind", type: "TEXT", label: "Remind", mapping: "task.reminderAt", sourceModule: "task" },
        ],
      },
    });

    const submit = async (n: number) => {
      const started = Date.now();
      const result: any = await submitPublicForm(form.id, {
        "lead.name": `Applicant ${n}`,
        "lead.email": `applicant${n}.${tenantId.slice(0, 6)}@smoke.invalid`,
        "task.title": `Form follow-up ${n}`,
        "task.dueAt": "2027-03-05",
        "task.reminderAt": "2027-03-05T10:00",
        _metadata: { url: "https://crm.example/f/form", referrer: "https://www.college.example/mba?email=someone@smoke.invalid&utm_campaign=june&gclid=click-1" },
      }, { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Mobile/15E148" });
      return { result, ms: Date.now() - started };
    };
    const ownerOf = async (leadId: string) => (await q(`select "ownerId" from "Lead" where id = $1`, [leadId])).rows[0]?.ownerId ?? null;

    const first = await submit(1);
    check(first.ms < 10_000, `the first submission finished in ${first.ms} ms (no wait on an uncommitted lead)`);
    const owner1 = await ownerOf(first.result.leadId);
    check(owner1 === repA || owner1 === repB, "the form lead was assigned to a rep in the round-robin pool");
    const log1 = (await q(`select "assignedToId" from "AssignmentLog" where "tenantId" = $1 and "entityId" = $2`, [tenantId, first.result.leadId])).rows;
    check(log1.length === 1 && log1[0].assignedToId === owner1, "exactly one assignment log row, naming the lead's real owner");
    const autoTask = (await q(`select "ownerId" from "Task" where "tenantId" = $1 and "leadId" = $2 and title = 'Call the new applicant'`, [tenantId, first.result.leadId])).rows;
    check(autoTask.length === 1 && autoTask[0].ownerId === owner1, "the LEAD_CREATED automation created its task, owned by the assigned rep");
    const runs = (await q(
      `select e.status from "AutomationExecution" e join "AutomationV2" a on a.id = e."automationId"
       where e."tenantId" = $1 and e."entityId" = $2 and a.name = 'New form lead follow-up'`,
      [tenantId, first.result.leadId],
    )).rows;
    check(runs.length === 1 && runs[0].status === "COMPLETED", "the automation run is recorded as COMPLETED, not FAILED");
    // 27 Dec 2026: the answers are the workspace's time (India here), whatever zone the server runs in.
    const when = (await q(`select to_char("dueAt" at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as due, to_char("reminderAt" at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as remind from "Task" where "tenantId" = $1 and title = 'Form follow-up 1'`, [tenantId])).rows[0];
    check(when.due === "2027-03-05 18:29" && when.remind === "2027-03-05 04:30", `a day alone is due by its end, a time is the workspace's: ${JSON.stringify(when)}`);
    const formTask = (await q(`select "ownerId" from "Task" where "tenantId" = $1 and "leadId" = $2 and title = 'Form follow-up 1'`, [tenantId, first.result.leadId])).rows;
    check(formTask.length === 1 && formTask[0].ownerId === owner1, "the form's own task is owned by the rep assigned in the same transaction");

    // The visit: the kind of device and the page, nothing that identifies the person (owner, 23 Dec 2026).
    const kept = (await q(`select "userAgent", referrer, "ipAddress", data::text as data from "FormSubmission" where "leadId" = $1`, [first.result.leadId])).rows;
    check(kept.length === 1 && kept[0].userAgent === "phone" && kept[0].referrer === "college.example/mba" && kept[0].ipAddress === null, "the submission keeps the kind of device and the page without its search part");
    const touches = await listAttributionTouchesForRecord(admin as any, "LEAD", first.result.leadId);
    check(touches.length === 1 && touches[0].source === "google" && touches[0].medium === "cpc" && touches[0].campaign === "june" && touches[0].formName === "Smoke admissions" && touches[0].first === true, "the advert is in the lead's marketing history, with the form's name, as the first one");
    const listed = (await getFormSubmissionsForTenant(admin as any, form.id, 20, 0)).submissions.find((item: any) => item.leadId === first.result.leadId);
    check(listed?.cameFrom === "google · cpc · june" && listed?.page === "college.example/mba" && !JSON.stringify(listed).includes("click-1"), "and in the form's submissions, without the click's own id");
    check(!/_metadata|someone@smoke|click-1/.test(kept[0].data), "and the page's own details aren't kept with the answers");

    const second = await submit(2);
    check(second.ms < 10_000, `the second submission finished in ${second.ms} ms`);
    const owner2 = await ownerOf(second.result.leadId);
    check((owner2 === repA || owner2 === repB) && owner2 !== owner1, "the second form lead went to the other rep");
    const cursor = Number((await q(`select "roundRobinCursor" from "AssignmentRule" where id = $1`, [rule.id])).rows[0].roundRobinCursor);
    check(cursor === 1, "the rule's cursor moved exactly twice from its start (-1 -> 0 -> 1)");
    const logCount = Number((await q(`select count(*) from "AssignmentLog" where "tenantId" = $1 and "ruleId" = $2`, [tenantId, rule.id])).rows[0].count);
    check(logCount === 2, "two assignment log rows for two form leads (none for an assignment that didn't land)");

    // A submission failing at its very last write rolls back everything, assignment included.
    const direct = new pg.Client({ connectionString: d.directDatabaseUrl() });
    await direct.connect();
    const failEmail = `failing.${tenantId.slice(0, 6)}@smoke.invalid`;
    try {
      await direct.query(`create or replace function form_smoke_fail() returns trigger language plpgsql as $$ begin raise exception 'form smoke: forced failure'; end $$`);
      await direct.query(`create trigger form_smoke_fail before insert on "FormSubmission" for each row when (new."tenantId" = '${tenantId}') execute function form_smoke_fail()`);
      let failed = false;
      await submitPublicForm(form.id, { "lead.name": "Failing applicant", "lead.email": failEmail, "task.title": "Never created" }).catch(() => { failed = true; });
      check(failed, "the submission that hit a database error was rejected");
    } finally {
      await direct.query(`drop trigger if exists form_smoke_fail on "FormSubmission"`);
      await direct.query(`drop function if exists form_smoke_fail()`);
      await direct.end();
    }
    check(Number((await q(`select count(*) from "Lead" where "tenantId" = $1 and email = $2`, [tenantId, failEmail])).rows[0].count) === 0, "the failed submission left no lead");
    check(Number((await q(`select count(*) from "Task" where "tenantId" = $1 and title = 'Never created'`, [tenantId])).rows[0].count) === 0, "the failed submission left no task");
    const afterFail = {
      logs: Number((await q(`select count(*) from "AssignmentLog" where "tenantId" = $1`, [tenantId])).rows[0].count),
      runs: Number((await q(`select count(*) from "AutomationExecution" where "tenantId" = $1`, [tenantId])).rows[0].count),
      cursor: Number((await q(`select "roundRobinCursor" from "AssignmentRule" where id = $1`, [rule.id])).rows[0].roundRobinCursor),
    };
    check(afterFail.logs === 2 && afterFail.cursor === 1, "the failed submission wrote no assignment log and did not move the cursor");
    check(afterFail.runs === 2, "no automation ran for the rolled-back lead (two runs, one per committed lead)");

    console.log(`form-submit-side-effects-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 4; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
