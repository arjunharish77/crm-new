/**
 * Which existing automations the stricter automation-engine rules affect, in every workspace.
 *   - blocking: a step with a field automations can't write, an unknown step, or a webhook to an
 *     internal/unsafe address -- runs of these fail from the release on;
 *   - notes: webhook / app-action steps and distribute/commission/points/badge steps, which
 *     never ran before and now do.
 * Read-only unless --deactivate-invalid is given: then every LIVE automation with a blocking
 * problem in its live workflow is switched off, with an audit row. --tenant <id> limits the
 * check (and any switch-off) to one workspace.
 * Run: npx tsx scripts/automation-workflow-audit.ts [--tenant <id>] [--deactivate-invalid]
 */
import { randomUUID } from "crypto";
import { closePool, getPool } from "../src/lib/db/pool";
import { auditAutomationWorkflow, isBlockingProblem } from "../src/lib/server/automation-workflow-audit";

async function main() {
  const deactivate = process.argv.includes("--deactivate-invalid");
  const tenantFlag = process.argv.indexOf("--tenant");
  const onlyTenant = tenantFlag >= 0 ? process.argv[tenantFlag + 1] : null;
  if (tenantFlag >= 0 && !onlyTenant) throw new Error("--tenant needs a workspace id");
  const pool = getPool();
  const { rows } = await pool.query(
    `select a.id, a."tenantId", t.name as "tenantName", a.name, a."isActive", a."publishedVersion", a.workflow, a.draft, a."createdBy"
       from "AutomationV2" a join "Tenant" t on t.id = a."tenantId"
      where a."deletedAt" is null and ($1::text is null or a."tenantId" = $1)
      order by t.name, a.name`,
    [onlyTenant],
  );
  let blocking = 0;
  let notes = 0;
  let switchedOff = 0;
  console.log("workspace | automation | id | on/off | live/draft | step id | step | problem | detail");
  for (const row of rows) {
    for (const [which, workflow] of [["live", row.workflow], ["draft", row.draft?.workflow]] as const) {
      if (!workflow) continue;
      // Checked inside the workspace's own scope so row-level security can't hide its custom fields.
      const client = await pool.connect();
      let problems;
      try {
        await client.query("begin");
        await client.query("select set_config('app.tenant_id', $1, true)", [row.tenantId]);
        problems = await auditAutomationWorkflow(row.tenantId, workflow, client);
      } finally {
        await client.query("rollback").catch(() => undefined);
        client.release();
      }
      for (const problem of problems) {
        console.log([row.tenantName, row.name, row.id, row.isActive ? "ON" : "OFF", which, problem.nodeId, problem.label, problem.kind, problem.detail].join(" | "));
        if (isBlockingProblem(problem)) blocking += 1;
        else notes += 1;
      }
      if (deactivate && which === "live" && row.isActive && problems.some(isBlockingProblem)) {
        const actor = row.createdBy ?? (await pool.query(`select id from "User" where "tenantId" = $1 order by "createdAt" asc limit 1`, [row.tenantId])).rows[0]?.id;
        await pool.query(`update "AutomationV2" set "isActive" = false, "updatedAt" = now() where id = $1 and "tenantId" = $2`, [row.id, row.tenantId]);
        if (actor) {
          await pool.query(
            `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, metadata, "createdAt")
             values ($1, $2, $3, 'DEACTIVATE', 'AUTOMATION', $4, null, null, $5, $6, now())`,
            [randomUUID(), row.tenantId, actor, row.id, { isActive: { before: true, after: false } }, { source: "automation-workflow-audit", reason: "Steps that can no longer run" }],
          );
        }
        switchedOff += 1;
      }
    }
  }
  console.log(`automation-workflow-audit: ${rows.length} automations checked, ${blocking} blocking problems, ${notes} notes${deactivate ? `, ${switchedOff} automations switched off` : ""}`);
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(async () => { await closePool(); process.exit(process.exitCode ?? 0); });
