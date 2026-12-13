/**
 * One-time: recompute every workspace's lead scores from its scoring rules, so no lead keeps a
 * score written by the model (self-learning used to overwrite Lead.score). Safe to re-run.
 * Run: npx tsx scripts/recompute-rule-scores.ts
 */
import dotenv from "dotenv";

dotenv.config({ path: ".env.local", override: false });
dotenv.config({ path: ".env", override: false });
dotenv.config({ path: "../.env", override: false });

async function main() {
  const { getPool, closePool } = await import("../src/lib/db/pool");
  const { runWithTenantContext } = await import("../src/lib/db/tenant-context");
  const { recomputeLeadScoresForTenant } = await import("../src/lib/server/admin-modules");
  const tenants = (await getPool().query(`select id from "Tenant" order by id`)).rows as Array<{ id: string }>;
  let leads = 0;
  let changed = 0;
  for (const tenant of tenants) {
    const result = await runWithTenantContext({ tenantId: tenant.id, userId: null, roleId: null }, () =>
      recomputeLeadScoresForTenant({ id: "system", tenantId: tenant.id }),
    );
    leads += result.count;
    changed += result.changed;
  }
  console.log(JSON.stringify({ status: "done", tenants: tenants.length, leads, changed }));
  await closePool();
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
