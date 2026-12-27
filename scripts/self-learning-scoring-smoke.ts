/**
 * Local-only real-database check of recomputing the predictive scores of a workspace (the job
 * scoring.recomputeSelfLearning): leads older than the look-back time are scored in batches of their own,
 * each with its calls. The call log keeps the lead as a uuid while a lead's id is text; comparing the two
 * used to stop the whole job for any workspace with such a lead.
 * Temporary tenant, removed afterwards. Run: tsx scripts/self-learning-scoring-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { recomputeSelfLearningScoresForTenant } from "../src/lib/server/self-learning-scoring";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
// The platform switch, on for this process only; no scoring service is called.
process.env.MODEL_SCORING_ENABLED = "true";
delete process.env.ML_SERVICE_URL;

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = async (sql: string, args: unknown[] = []) => (await owner.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Scoring smoke', now())`, [tenantId]);
    const roleId = randomUUID(); const userId = randomUUID(); const objectId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke', '{}', now())`, [roleId, tenantId]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, now())`, [userId, tenantId, `score.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
    const lead = async (id: string, name: string, age: string) => {
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, now() - $6::interval, now())`, [id, tenantId, objectId, name, userId, age]);
      return id;
    };
    const recent = await lead(randomUUID(), "New lead", "2 days");
    const old = await lead(randomUUID(), "Old lead", "12 years");
    const quiet = await lead(randomUUID(), "Old lead without calls", "12 years");
    const imported = await lead(`old-${randomUUID()}`, "Old lead whose id isn't a uuid", "12 years");
    await q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, duration, "agentId", "leadId", "startedAt")
             values ($1, $2, 'smoke', $3, 'OUTBOUND', 'COMPLETED', 240, $4, $5, now() - interval '1 day')`, [randomUUID(), tenantId, randomUUID(), userId, old]);

    const user: any = { id: userId, tenantId, isTenantAdmin: true, isPlatformAdmin: false, role: { permissions: {} } };
    const result: any = await runWithTenantContext({ tenantId, userId, roleId: null }, () => recomputeSelfLearningScoresForTenant(user, { targetModules: ["LEAD"], force: true, triggeredBy: "API" }));
    equal(result.processed, 4, "every lead is scored, the old ones too");
    equal((await q(`select status, error from "ScoringTrainingRun" where "tenantId" = $1`, [tenantId])), [{ status: "COMPLETED", error: null }], "and the run finishes");
    const engagement = new Map((await q(`select "recordId", "callEngagementScore" as score from "RecordScore" where "tenantId" = $1`, [tenantId])).map((row) => [row.recordId, row.score]));
    equal([recent, old, quiet, imported].map((id) => engagement.has(id)), [true, true, true, true], "with a score for each");
    equal([engagement.get(old) != null, engagement.get(quiet) == null, engagement.get(imported) == null], [true, true, true], "the old lead's call counts for it and for no other");
    console.log(`self-learning-scoring-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [[tenantId]]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
    await owner.end();
    await getPool().end().catch(() => undefined);
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => process.exit(process.exitCode ?? 0));
