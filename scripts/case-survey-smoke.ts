/**
 * Local-only real-database check of the question after a solved case (ATK-14, audit of January 2027): answered once, also
 * when many answer at the same moment; a comment of 2,000 characters; closed 30 days after it was sent; limits for a
 * connection (needs REDIS_URL). Through the real route. Temporary workspace, removed afterwards; nothing is sent.
 * Run: npx tsx scripts/case-survey-smoke.ts
 */
import { createRequire } from "module";
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { GET, POST } from "../src/app/api/public/case-surveys/[id]/route";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  assert.ok(process.env.REDIS_URL, "Redis required: requests are counted there");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const tenantId = randomUUID(), net = randomBytes(2).toString("hex");
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Case survey check', now())`, [tenantId]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'SERVICE_DESK', 'ENABLED')`, [randomUUID(), tenantId]);
    const status = randomUUID(), priority = randomUUID(), type = randomUUID(), caseId = randomUUID();
    await q(`insert into "CaseStatus" (id, "tenantId", name, category) values ($1, $2, 'Solved', 'CLOSED')`, [status, tenantId]);
    for (const [table, id] of [["CasePriority", priority], ["CaseType", type]]) await q(`insert into "${table}" (id, "tenantId", name) values ($1, $2, 'Normal')`, [id, tenantId]);
    await q(`insert into "Case" (id, "tenantId", "caseNumber", subject, "typeId", "statusId", "priorityId", "updatedAt") values ($1, $2, 1, 'Hostel room', $3, $4, $5, now())`, [caseId, tenantId, type, status, priority]);
    const survey = async (daysAgo: number) => { const id = randomUUID(); await q(`insert into "CaseSurveyResponse" (id, "tenantId", "caseId", channel, "sentAt") values ($1, $2, $3, 'EMAIL', now() - make_interval(days => $4))`, [id, tenantId, caseId, daysAgo]); return id; };
    let visits = 0;
    const from = () => `2001:db8:${net}:${(visits += 1).toString(16)}::1`;
    const send = async (id: string, body?: unknown, ip = from()) => {
      const response = await (body === undefined ? GET : POST)(new Request("http://local/api/public/case-surveys/x", { headers: { "x-forwarded-for": ip, "x-real-ip": ip }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) }), { params: Promise.resolve({ id }) });
      return { status: response.status, body: await response.json() as any };
    };
    const kept = async (id: string) => (await q(`select score, comment, "respondedAt" is not null as done from "CaseSurveyResponse" where "tenantId" = $1 and id = $2`, [tenantId, id]))[0];

    const first = await survey(2), shown = await send(first);
    equal([shown.status, shown.body.subject, Object.keys(shown.body).sort()], [200, "Hostel room", ["caseNumber", "channel", "id", "respondedAt", "score", "sentAt", "subject"]], "the link shows the case, and nothing of the workspace");
    const long = await send(first, { score: 4, comment: "a".repeat(2001) });
    equal([long.status, long.body.message, (await kept(first)).done], [400, "A comment can have at most 2,000 characters. Please make it shorter.", false], "a longer comment is refused with a sentence, and nothing is kept");
    const many = await Promise.all(Array.from({ length: 12 }, (_, n) => send(first, { score: 1 + (n % 5), comment: `Answer ${n}\u0000` })));
    equal([many.filter((entry) => entry.status === 200).length, many.filter((entry) => entry.status === 409).length], [1, 11], "twelve answers at the same moment count once");
    const winner = many.findIndex((entry) => entry.status === 200);
    equal([await kept(first), Object.keys(many[winner].body).sort()], [{ score: 1 + (winner % 5), comment: `Answer ${winner}`, done: true }, ["respondedAt", "score"]], "the first one stays");
    equal((await send(first)).body.score, 1 + (winner % 5), "and the link says thank you from then on");

    const old = await survey(31), late = await send(old, { score: 5 }), closed = await send(old);
    equal([closed.status, late.status, late.body.message, (await kept(old)).done], [410, 410, "This survey is closed. It could be answered for 30 days after it was sent.", false], "after 30 days it is closed");
    equal((await send(await survey(29))).status, 200, "a day before it isn't");
    for (const id of ["x", `${first}0`, "' or 1=1", "a\u0000"]) equal((await send(id)).status, 404, "not an id");
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1`, [tenantId]);
    equal((await send(await survey(1))).status, 404, "nor with the service desk off");

    const busy = from(), opened = []; for (let n = 0; n < 121; n += 1) opened.push((await send(randomUUID(), undefined, busy)).status);
    equal([opened.filter((entry) => entry === 404).length, opened.at(-1), (await send(randomUUID())).status], [120, 429, 404], "120 a minute for a connection, and others go on");

    console.log(`case-survey-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 8; pass += 1) for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]).catch(() => undefined);
    await direct.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
