/** Local-only integration check of the duplicate scan, with one very large group. Temporary tenant. */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { Client } from "pg";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { dismissDedupeMatchForTenant, listDedupeMatchesForTenant, runDedupeScanForTenant } from "../src/lib/repositories/dedupe-postgres";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const value of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(value).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, values: unknown[] = []) => pool.query(sql, values);
  const tenantId = randomUUID(), objectId = randomUUID(), admin = { id: randomUUID(), tenantId };
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, what: string) => { assert.deepEqual(actual, expected, what); checks++; };
  const rules = async (types: string[]) => {
    await q('delete from "DedupeMatchRule" where "tenantId" = $1', [tenantId]);
    for (const type of types) await q(`insert into "DedupeMatchRule" (id,"tenantId","entityType","ruleType",threshold,"isActive","updatedAt") values ($1,$2,'LEAD',$3,0.85,true,now())`, [randomUUID(), tenantId, type]);
  };
  const lead = async (name: string, more: { email?: string; phone?: string; company?: string } = {}) => {
    const id = randomUUID();
    await q('insert into "Lead" (id,"tenantId",name,email,phone,company,"objectId","updatedAt") values ($1,$2,$3,$4,$5,$6,$7,now())', [id, tenantId, name, more.email ?? null, more.phone ?? null, more.company ?? null, objectId]);
    return id;
  };
  const waiting = async () => (await listDedupeMatchesForTenant({ ...admin, isTenantAdmin: true } as any, "LEAD")).map((match: any) => [...match.recordIds].sort());
  try {
    await q('insert into "Tenant" (id,name,"updatedAt") values ($1,$2,now())', [tenantId, "Duplicate scan check"]);
    await q('insert into "ObjectDefinition" (id,"tenantId",name,label,"updatedAt") values ($1,$2,$3,$3,now())', [objectId, tenantId, "lead"]);
    const a = await lead("Email one", { email: "Same@example.com" }), b = await lead("Email two", { email: " same@example.com" });
    const c = await lead("Phone one", { phone: "+911234567890" }), e = await lead("Phone two", { phone: "+91 12345 67890" });
    await rules(["EXACT_EMAIL", "EXACT_PHONE"]);
    equal(await runDedupeScanForTenant(admin, "LEAD", 1), { candidatesFound: 1, more: true }, "stops at the limit and says there is more");
    equal(await runDedupeScanForTenant(admin, "LEAD", 1), { candidatesFound: 1, more: false }, "the next scan goes on with the rest");
    equal((await waiting()).sort(), [[a, b].sort(), [c, e].sort()].sort(), "same email and same phone are found");
    const [match] = await listDedupeMatchesForTenant(admin, "LEAD") as any[];
    await dismissDedupeMatchForTenant(admin, match.id);
    equal(await runDedupeScanForTenant(admin, "LEAD"), { candidatesFound: 0, more: false }, "what is waiting or dismissed isn't new");

    await rules(["FUZZY_NAME"]);
    const f = await lead("Demo Studentson", { company: "Example College" }), g = await lead("Demo Studentsen", { company: " example college" });
    await lead("Somebody Else", { company: "Example College" });
    await lead("Demo Filler", { company: "NA" }); await lead("Demo Filler", { company: "n/a" }); await lead("Demo Filler", { company: "NA" });
    equal(await runDedupeScanForTenant(admin, "LEAD"), { candidatesFound: 1, more: false }, "almost the same name in one company, and no company isn't a company");
    assert.ok((await waiting()).some((ids: string[]) => ids.join() === [f, g].sort().join())); checks++;

    // 40,000 leads of one school: every pair would be 800 million comparisons.
    await q(`insert into "Lead" (id,"tenantId","objectId",name,company,"updatedAt") select gen_random_uuid()::text, $1, $2, substr(md5(n::text), 1, 12) || ' ' || substr(md5('x' || n), 1, 8), 'One Big School', now() from generate_series(1, 40000) n`, [tenantId, objectId]);
    // Counted, as the database does by itself after a while: with old figures the scan and the clean-up below may read every lead again and again. Only the owner of the tables can ask.
    const owner = new Client({ connectionString: d.directDatabaseUrl() });
    await owner.connect();
    try { await owner.query('analyze "Lead"'); } finally { await owner.end(); }
    const twins = [await lead("Zz Bigschool Twin", { company: "One Big School" }), await lead("Zz Bigschool Twinn", { company: "One Big School" })].sort();
    let longest = 0, last = performance.now();
    const ticker = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
    const started = performance.now();
    const big = await runDedupeScanForTenant(admin, "LEAD");
    const took = performance.now() - started;
    clearInterval(ticker);
    equal(big, { candidatesFound: 1, more: false }, "the twins are found among 40,000");
    assert.ok((await waiting()).some((ids: string[]) => ids.join() === twins.join())); checks++;
    assert.ok(took < 15_000, `took ${Math.round(took)} ms`); checks++;
    assert.ok(longest < 1_000, `others waited ${Math.round(longest)} ms`); checks++;
    // Stopped part-way, the next scans go on from there instead of starting over.
    await q('delete from "DedupeMatch" where "tenantId" = $1', [tenantId]);
    let from = 0, rounds = 0, found = 0, forward = true;
    for (let more = true; more && rounds < 200; rounds++) {
      const part = await runDedupeScanForTenant(admin, "LEAD", 500, { from, ms: 300 });
      found += part.candidatesFound; more = part.more;
      if (part.next !== undefined) { if (part.next < from) forward = false; from = part.next; }
    }
    equal([found, forward, rounds > 1 && rounds < 200], [2, true, true], `short scans together find everything once (${rounds} scans)`);
    console.log(`Duplicate scan check passed (${checks} checks; 40,000 leads in ${Math.round(took)} ms, longest pause ${Math.round(longest)} ms)`);
  } finally {
    for (const table of ["DedupeMatch", "DedupeMatchRule"]) await q(`delete from "${table}" where "tenantId" = $1`, [tenantId]);
    // In parts: all 40,000 at once can run into the time limit on a busy computer.
    while ((await q('delete from "Lead" where id in (select id from "Lead" where "tenantId" = $1 limit 5000)', [tenantId])).rowCount);
    const tables = (await q(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row: any) => row.table_name as string);
    for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q('delete from "Tenant" where id = $1', [tenantId]);
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
