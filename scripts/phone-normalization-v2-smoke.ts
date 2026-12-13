/** Local-only check of the phone normaliser (0149-phone-v2) in both modes. Temporary tenants. */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { getPool } from "../src/lib/db/pool";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const { runPhoneNormalization } = require("./normalize-phone-data.js");

const VERSION = "0149-phone-v2";
const BULK = 1005; // crosses the 1,000-row page boundary in both modes

async function main() {
  for (const value of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(value).hostname), "Local database required");
  delete process.env.REDIS_URL;
  delete process.env.PHONE_NORMALIZE_MODE;
  const pool = getPool();
  // The normaliser alters a trigger, so it runs as the migration (owner) role, as in a deploy.
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 1 });
  const q = (sql: string, values: unknown[] = []) => pool.query(sql, values);
  const created: string[] = [];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label?: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const stateRows = async () => (await q('select count(*)::int n from "PhoneNormalizationState" where version = $1', [VERSION])).rows[0].n;
  try {
    const stateBefore = await stateRows();
    for (const mode of ["single", "batch"] as const) {
      const tenants = [randomUUID(), randomUUID()];
      created.push(...tenants);
      const objects: string[] = [], users: string[] = [];
      for (const [index, tenantId] of tenants.entries()) {
        const roleId = randomUUID(), userId = randomUUID(), objectId = randomUUID();
        await q('insert into "Tenant" (id,name,"updatedAt") values ($1,$2,now())', [tenantId, `Phone v2 ${mode}`]);
        await q('insert into "TenantConfig" (id,"tenantId","featureFlags") values ($1,$2,$3)', [randomUUID(), tenantId, { generalSettings: { defaultPhoneCountry: index ? "US" : "IN" } }]);
        await q('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,$4,now())', [roleId, tenantId, "Tenant Admin", { recordAccess: "ALL" }]);
        await q('insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,$2,$3,$4,$5,$6,now())', [userId, tenantId, `${userId}@smoke.invalid`, "Phone admin", "not-a-real-password", roleId]);
        await q('insert into "ObjectDefinition" (id,"tenantId",name,label,"updatedAt") values ($1,$2,$3,$4,now())', [objectId, tenantId, "lead", "Lead"]);
        objects.push(objectId); users.push(userId);
      }
      const [IN, US] = tenants;
      // Legacy data written straight into the tables, bypassing the app on purpose.
      const lead = async (tenant: number, phone: string) => {
        const id = randomUUID();
        await q('insert into "Lead" (id,"tenantId","objectId",name,phone,"updatedAt") values ($1,$2,$3,$4,$5,now())', [id, tenants[tenant], objects[tenant], `Lead ${phone}`, phone]);
        return id;
      };
      const a = await lead(0, "+91-9876543210"), b = await lead(0, "98765 43211"), c = await lead(0, "12"), dl = await lead(1, "2025550123"), e = await lead(0, "919876543210");
      await q(`insert into "Lead" (id,"tenantId","objectId",name,phone,"updatedAt") select gen_random_uuid()::text, $1, $2, 'Bulk ' || n, '+91-97' || lpad(n::text, 8, '0'), now() from generate_series(1, ${BULK}) n`, [IN, objects[0]]);
      const user = randomUUID();
      await q('insert into "User" (id,"tenantId",email,name,password,"roleId",phone,"updatedAt") select $1,$2,$3,$4,$5,"roleId",$6,now() from "User" where id = $7', [user, IN, `${user}@smoke.invalid`, "Phone user", "not-a-real-password", "+91-9000000001", users[0]]);
      const field = randomUUID(), customValue = randomUUID();
      await q('insert into "FieldDefinition" (id,"tenantId","objectId",key,label,type,"isCustom","updatedAt") values ($1,$2,$3,$4,$5,$6,true,now())', [field, IN, objects[0], "alt_phone", "Alternate phone", "PHONE"]);
      await q('insert into "CustomFieldValue" (id,"tenantId","fieldDefinitionId","recordId","valueString","updatedAt") values ($1,$2,$3,$4,$5,now())', [customValue, IN, field, a, "09876543212"]);
      const [type, status, priority, case1, case2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      await q(`insert into "CaseType" (id,"tenantId",name,"updatedAt") values ($1,$2,'Smoke',now())`, [type, IN]);
      await q(`insert into "CaseStatus" (id,"tenantId",name,category,"updatedAt") values ($1,$2,'Open','OPEN',now())`, [status, IN]);
      await q(`insert into "CasePriority" (id,"tenantId",name,"updatedAt") values ($1,$2,'Normal',now())`, [priority, IN]);
      for (const [index, [id, phone]] of [[case1, "+91 98765 43213"], [case2, "56161"]].entries()) {
        await q('insert into "Case" (id,"tenantId","caseNumber",subject,"typeId","statusId","priorityId","requesterPhone","updatedAt") values ($1,$2,$3,$4,$5,$6,$7,$8,now())', [id, IN, index + 1, "Smoke", type, status, priority, phone]);
      }
      const report = randomUUID();
      await q('insert into "CustomReport" (id,"tenantId",name,module,config,"createdBy","updatedAt") values ($1,$2,$3,$4,$5,$6,now())', [report, IN, "Phone report", "LEADS", { filters: [{ field: "phone", operator: "equals", value: "+91-9876543210" }] }, users[0]]);
      // Two spellings of one opt-out: the dashed one would collide, so both rows stay as they are.
      const [supDashed, supE164, supRaw] = [randomUUID(), randomUUID(), randomUUID()];
      await q('insert into "CommunicationSuppression" (id,"tenantId",channel,address) values ($1,$2,$3,$4), ($5,$2,$3,$6), ($7,$2,$8,$4)', [supDashed, IN, "PHONE", "+91-9876543210", supE164, "+919876543210", supRaw, "SMS"]);
      const callLog = randomUUID();
      await q('insert into "TelephonyCallLog" (id,"tenantId","callId","fromNumber","toNumber") values ($1,$2,$3,$4,$5)', [callLog, US, `smoke-${callLog}`, "(202) 555-0124", "+12025550125"]);
      // Added after the seed so the seed itself isn't blocked: e has the same digits as a.
      await q('insert into "DuplicateRule" (id,"tenantId",entity,name,fields,action) values ($1,$2,$3,$4,$5,$6)', [randomUUID(), IN, "Lead", "Phone unique", ["phone"], "BLOCK"]);

      const run = async () => {
        const client = await owner.connect();
        try { return await runPhoneNormalization(client, { tenantIds: tenants, mode }); } finally { client.release(); }
      };
      const stats = await run();
      equal(stats.mode, mode, "mode");
      // a, b, d, e, bulk; user; custom value; case; SMS suppression; call log
      equal(stats.converted, 4 + BULK + 1 + 1 + 1 + 1 + 1, "converted");
      equal(stats.invalid, 2, "invalid (lead c, case 2)");
      equal(stats.filtersUpdated, 1, "filters");
      const parts = async (table: string, id: string) => (await q(`select phone, "phoneCountryCode" c, "phoneNational" n from "${table}" where id = $1`, [id])).rows[0];
      equal(await parts("Lead", a), { phone: "+919876543210", c: "91", n: "9876543210" }, "lead a");
      equal(await parts("Lead", b), { phone: "+919876543211", c: "91", n: "9876543211" }, "lead b");
      equal(await parts("Lead", c), { phone: "12", c: null, n: null }, "lead c");
      equal(Boolean((await q('select "phoneReviewReason" r from "Lead" where id = $1', [c])).rows[0].r), true, "lead c review");
      equal(await parts("Lead", dl), { phone: "+12025550123", c: "1", n: "2025550123" }, "lead d");
      equal(await parts("Lead", e), { phone: "+919876543210", c: "91", n: "9876543210" }, "lead e kept despite BLOCK");
      equal(await parts("User", user), { phone: "+919000000001", c: "91", n: "9000000001" }, "user");
      equal((await q('select "valueString" v from "CustomFieldValue" where id = $1', [customValue])).rows[0].v, "+919876543212", "custom value");
      equal((await q('select "requesterPhone" p from "Case" where id = $1', [case1])).rows[0].p, "+919876543213", "case");
      equal((await q('select "requesterPhone" p from "Case" where id = $1', [case2])).rows[0].p, "56161", "case 2");
      equal((await q('select config from "CustomReport" where id = $1', [report])).rows[0].config.filters[0].value, "+919876543210", "report filter");
      equal((await q('select id, address from "CommunicationSuppression" where "tenantId" = $1 order by address, channel', [IN])).rows, [
        { id: supDashed, address: "+91-9876543210" }, { id: supE164, address: "+919876543210" }, { id: supRaw, address: "+919876543210" },
      ], "suppressions");
      equal((await q('select "fromNumber" f, "toNumber" t from "TelephonyCallLog" where id = $1', [callLog])).rows[0], { f: "+12025550124", t: "+12025550125" }, "call log");
      equal((await q(`select count(*)::int n from "Lead" where "tenantId" = $1 and name like 'Bulk %' and ("phoneCountryCode" is null or phone like '+%-%')`, [IN])).rows[0].n, 0, "bulk converted");
      const backups = (await q(`select "tableName" t, "recordId" r, original, normalized, error is not null failed from "PhoneNormalizationBackup" where version = $1 and "tenantId" = any($2)`, [VERSION, tenants])).rows;
      const backupOf = (t: string, r: string) => backups.find(row => row.t === t && row.r === r);
      equal(backupOf("Lead", a), { t: "Lead", r: a, original: "+91-9876543210", normalized: "+919876543210", failed: false }, "backup a");
      equal(backupOf("Lead", b)?.original, "98765 43211", "backup b");
      equal(backupOf("Lead", c)?.failed, true, "backup c");
      equal(backupOf("User", user)?.original, "+91-9000000001", "backup user");
      equal(backupOf("CustomFieldValue", customValue)?.original, "09876543212", "backup custom value");
      equal(backupOf("Case", case1)?.original, "+91 98765 43213", "backup case");
      equal(backupOf("Case", case2), undefined, "no backup for an invalid case phone");
      equal(JSON.parse(backupOf("CustomReport", report)?.original).filters[0].value, "+91-9876543210", "backup report");
      equal((await q(`select tgenabled from pg_trigger where tgname = 'lead_duplicate_rules'`)).rows[0].tgenabled, "O", "trigger re-enabled");

      const again = await run();
      equal([again.converted, again.filtersUpdated, again.invalid], [0, 0, 2], "second run is a no-op");
      equal((await q(`select count(*)::int n from "Lead" where "tenantId" = any($1) and phone ~ '^\\+[1-9][0-9]{6,14}$' and "phoneReviewReason" is null and "phoneCountryCode" is null`, [tenants])).rows[0].n, 0, "completeness");
      equal((await q(`select tgenabled from pg_trigger where tgname = 'lead_duplicate_rules'`)).rows[0].tgenabled, "O", "trigger still enabled");
    }
    equal(await stateRows(), stateBefore, "no completion row for a tenant-scoped run");
    console.log(`Phone normalization v2 smoke passed (${checks} checks).`);
  } finally {
    for (const tenantId of created) {
      const tables = (await q(`select distinct table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map(row => row.table_name as string);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) continue;
        await q(`delete from "${table}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
      }
      await q('delete from "Tenant" where id = $1', [tenantId]);
    }
    await pool.end();
    await owner.end();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
