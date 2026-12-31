/**
 * Local-only real-database check of the API an outside system uses (/api/v1, API reference in the help centre),
 * through the routes themselves with a real key:
 *   - find a lead by email or phone however it is written; opportunities of one lead; page after page;
 *   - `updatedSince` gives what changed, oldest change first, and refuses what isn't a time;
 *   - a status of the workspace's own is accepted by name, an unknown one refused, for a lead alone and with its opportunity;
 *   - custom fields come back with the names the reference explains;
 *   - the same Idempotency-Key gives the first record back, other data is refused, somebody who is a lead already is found, with the answer the workspace chose;
 *   - a key without the right is refused, and another workspace's records never appear.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/api-lists-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { updateTenantFeatureFlags } from "../src/lib/repositories/auth-admin-postgres";
import { createApiKeyForTenant } from "../src/lib/repositories/api-keys-postgres";
import { createLeadStatusForTenant, seedDefaultLeadStatuses } from "../src/lib/repositories/lead-statuses-postgres";
import * as leadsRoute from "../src/app/api/v1/leads/route";
import * as opportunitiesRoute from "../src/app/api/v1/opportunities/route";
import * as typesRoute from "../src/app/api/v1/opportunity-types/route";
import * as bothRoute from "../src/app/api/v1/leads-with-opportunity/route";

const d = createRequire(import.meta.url)("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, what: string) => { assert.ok(value, what); checks += 1; };
  const same = (actual: unknown, expected: unknown, what: string) => { assert.deepEqual(actual, expected, what); checks += 1; };
  const made = [randomUUID(), randomUUID()];

  // A workspace with one opportunity type of two stages, a lead status of its own, a custom field and a key.
  async function workspace(tenantId: string) {
    await q('insert into "Tenant" (id,name,"updatedAt") values ($1,$2,now())', [tenantId, "Api lists"]);
    const [leadObject, oppObject, type, first, second, role, user] = Array.from({ length: 7 }, () => randomUUID());
    for (const [id, name] of [[leadObject, "lead"], [oppObject, "opportunity"]]) await q('insert into "ObjectDefinition" (id,"tenantId",name,label,"updatedAt") values ($1,$2,$3,$3,now())', [id, tenantId, name]);
    await q('insert into "OpportunityType" (id,"tenantId","objectId",name,"updatedAt") values ($1,$2,$3,$4,now())', [type, tenantId, oppObject, "MBA"]);
    for (const [id, name, order] of [[first, "New", 0], [second, "Applied", 1]]) await q('insert into "StageDefinition" (id,"tenantId","opportunityTypeId",name,"order","updatedAt") values ($1,$2,$3,$4,$5,now())', [id, tenantId, type, name, order]);
    await q('insert into "FieldDefinition" (id,"tenantId","objectId",key,label,type,"isCustom","updatedAt") values ($1,$2,$3,$4,$5,$6,true,now())', [randomUUID(), tenantId, leadObject, "preferred_city", "Preferred city", "TEXT"]);
    await q('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,$4,now())', [role, tenantId, "Tenant Admin", { modules: { admin: "full" }, recordAccess: "ALL" }]);
    await q('insert into "User" (id,"tenantId",email,name,password,status,"roleId","updatedAt") values ($1,$2,$3,$4,$5,$6,$7,now())', [user, tenantId, `${user}@example.invalid`, "Api lists", randomUUID(), "ACTIVE", role]);
    await seedDefaultLeadStatuses(tenantId);
    await createLeadStatusForTenant({ id: user, tenantId } as any, { label: "Visited campus", tone: "info", category: "OPEN" });
    await updateTenantFeatureFlags(tenantId, { apiAccessEnabled: true, opportunityEnabled: true });
    const keyWith = async (permissions: Record<string, any>) => {
      const key = await createApiKeyForTenant({ id: user, tenantId } as any, { name: `Check ${randomUUID()}`, permissions, rateLimitPerMinute: 500 } as any);
      return `Bearer ${key.id}.${key.secret}`;
    };
    return { tenantId, type, first, second, keyWith, full: await keyWith({ leads: "full", opportunities: "full" }) };
  }
  type Handler = (request: Request) => Promise<Response>;
  const call = async (handler: Handler, method: string, address: string, authorization: string, body?: unknown, retryKey?: string) => {
    const response = await handler(new Request(`http://localhost/api/v1/${address}`, { method, headers: { authorization, "content-type": "application/json", ...(retryKey ? { "Idempotency-Key": retryKey } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    return { status: response.status, body: await response.json() as any };
  };

  try {
    const [a, b] = [await workspace(made[0]!), await workspace(made[1]!)];
    const leads = (query: string, key = a.full) => call(leadsRoute.GET, "GET", `leads${query}`, key);
    const addLead = (body: unknown, retryKey?: string, key = a.full) => call(leadsRoute.POST, "POST", "leads", key, body, retryKey);
    const opportunities = (query: string, key = a.full) => call(opportunitiesRoute.GET, "GET", `opportunities${query}`, key);
    const ids = (answer: { body: any }) => answer.body.data.map((row: any) => row.id);

    // A status of the workspace's own.
    const one = await addLead({ name: "Demo Student 1", email: "Demo.Student1@example.com", phone: "+91 12345 67890", customFields: { preferred_city: "Pune", nobody_knows: "x" } }, "enquiry-1");
    same(one.status, 201, `a lead is added: ${JSON.stringify(one.body)}`);
    check((await addLead({ name: "Wrong", status: "No such status" })).status === 400, "an unknown status is refused");
    same((await addLead({ name: "By name", status: "Visited campus" })).body.status, "VISITED_CAMPUS", "a status of the workspace's own is accepted by its name");

    // The same request again, and other data under the same key.
    same((await addLead({ name: "Demo Student 1", email: "Demo.Student1@example.com", phone: "+91 12345 67890", customFields: { preferred_city: "Pune", nobody_knows: "x" } }, "enquiry-1")).body.id, one.body.id, "the same request gives the first lead back");
    same((await addLead({ name: "Somebody else" }, "enquiry-1")).status, 409, "the same key with other data is refused");
    same((await addLead({ name: "Demo", unknown: 1 })).status, 400, "an unknown field is refused");

    // Finding.
    same(ids(await leads("?email=demo.student1@EXAMPLE.com")), [one.body.id], "found by email");
    same(ids(await leads(`?phone=${encodeURIComponent("+91 12345-67890")}`)), [one.body.id], "found by phone");
    same(ids(await leads("?phone=+911234567890")), [one.body.id], "a plus sign that wasn't encoded");
    same(ids(await leads("?email=nobody@example.com")), [], "nobody has this email");
    same((await leads("?phone=abc")).status, 400, "a phone number that isn't one is refused");
    const found = (await leads("?email=demo.student1@example.com")).body.data[0];
    same([found.customFields, found.customFieldLabels], [{ preferred_city: "Pune" }, { preferred_city: "Preferred city" }], "custom fields with their names; an unknown one is left out");

    // Both together, then the opportunities of one lead.
    const both = { lead: { name: "Demo Student 2", email: "demo.student2@example.com" }, opportunity: { title: "MBA 2027", opportunityTypeId: a.type } };
    const together = await call(bothRoute.POST, "POST", "leads-with-opportunity", a.full, both, "both-1");
    same(together.status, 201, `a lead and its opportunity are added: ${JSON.stringify(together.body)}`);
    same(together.body.opportunity.stageId, a.first, "without a stage it starts in the first one");
    same((await call(bothRoute.POST, "POST", "leads-with-opportunity", a.full, both)).status, 400, "both together need an Idempotency-Key");
    same((await call(bothRoute.POST, "POST", "leads-with-opportunity", a.full, { ...both, lead: { name: "X", status: "No such status" } }, "both-2")).status, 400, "an unknown status is refused here too");
    const second = await call(opportunitiesRoute.POST, "POST", "opportunities", a.full, { title: "PGDM", leadId: one.body.id, opportunityTypeId: a.type, stageId: a.second, amount: 1000, expectedCloseDate: "2027-06-30", priority: "HIGH" }, "opp-1");
    same(second.status, 201, `an opportunity is added: ${JSON.stringify(second.body)}`);
    same((await call(opportunitiesRoute.POST, "POST", "opportunities", a.full, { title: "Other", leadId: one.body.id, opportunityTypeId: a.type }, "opp-1")).status, 409, "the same key with other data is refused for an opportunity");
    same((await call(opportunitiesRoute.POST, "POST", "opportunities", a.full, { title: "Other", leadId: one.body.id, opportunityTypeId: "missing" })).status, 400, "an unknown type is refused");
    same(ids(await opportunities(`?leadId=${one.body.id}`)), [second.body.id], "the opportunities of one lead");
    same((await opportunities("")).body.meta.total, 2, "all opportunities");

    // Page after page.
    const total = (await leads("")).body.meta.total;
    const pages = [await leads("?limit=1&page=1"), await leads("?limit=1&page=2")];
    check(ids(pages[0]!)[0] !== ids(pages[1]!)[0] && pages[0]!.body.meta.last_page === total, "one page after the other");
    const oppPages = [await opportunities("?limit=1&page=1"), await opportunities("?limit=1&page=2")];
    check(ids(oppPages[0]!)[0] !== ids(oppPages[1]!)[0] && oppPages[0]!.body.meta.last_page === 2, "opportunities page after page");

    // What changed.
    await q('update "Lead" set "updatedAt"=now() - interval \'3 days\' where "tenantId"=$1', [a.tenantId]);
    await q('update "Lead" set "updatedAt"=now() - interval \'2 hours\' where id=$1', [together.body.lead.id]);
    await q('update "Lead" set "updatedAt"=now() - interval \'1 hour\' where id=$1', [one.body.id]);
    const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
    same(ids(await leads(`?updatedSince=${dayAgo}`)), [together.body.lead.id, one.body.id], "what changed, the oldest change first");
    same(ids(await leads(`?updatedSince=${dayAgo}&email=demo.student1@example.com`)), [one.body.id], "together with an email");
    same((await leads("?updatedSince=yesterday")).status, 400, "a time that isn't one is refused");

    // Types and stages.
    const types = await call(typesRoute.GET, "GET", "opportunity-types", a.full);
    same(types.body.map((type: any) => [type.id, type.stages.map((stage: any) => stage.id)]), [[a.type, [a.first, a.second]]], "the types with their stages");

    // A duplicate rule.
    await q('insert into "DuplicateRule" (id,"tenantId",entity,name,fields,action) values ($1,$2,$3,$4,$5,$6)', [randomUUID(), a.tenantId, "Lead", "Same email", ["email"], "BLOCK"]);
    const twice = await addLead({ name: "Twice", email: "demo.student1@example.com" });
    same([twice.status, twice.body.id, twice.body.capture.matchedBy], [200, one.body.id, "the duplicate rule \"Same email\""], "somebody who is a lead already isn't made twice, and the answer names the rule");
    await q('insert into "CaptureSetting" ("tenantId",settings) values ($1,$2)', [a.tenantId, JSON.stringify({ answer: "EXISTS_ERROR" })]);
    const refused = await addLead({ name: "Twice", email: "demo.student1@example.com" });
    check(refused.status === 409 && /already exists/.test(refused.body.message), `with the answer “already exists, as an error” it is a 409: ${JSON.stringify(refused.body)}`);

    // What a key may do, and whose records it sees.
    const reader = await a.keyWith({ leads: { read: true } });
    same([(await leads("", reader)).status, (await addLead({ name: "No" }, undefined, reader)).status, (await opportunities("", reader)).status], [200, 403, 403], "a read-only key");
    same((await leads("", "Bearer nobody.nothing")).status, 401, "a wrong key");
    same((await leads("", b.full)).body.meta.total, 0, "another workspace sees none of these leads");
    same((await opportunities(`?leadId=${one.body.id}`, b.full)).body.meta.total, 0, "nor by the id of a lead");
    console.log(JSON.stringify({ status: "passed", checks }));
  } finally {
    // Only these generated workspaces. Repeated passes handle the order of linked tables.
    const tables = (await q(`select table_name from information_schema.columns where table_schema='public' and column_name='tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 8; pass += 1) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"=any($1::text[])`, [made]).catch(() => undefined);
    await q('delete from "Tenant" where id=any($1::text[])', [made]);
    await pool.end();
  }
}
// Imported server modules can keep background handles open; exit explicitly.
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => process.exit(process.exitCode ?? 0));
