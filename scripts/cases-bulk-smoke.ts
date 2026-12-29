/**
 * Local-only real-database check of the bulk actions for cases (docs/crm/modules/service-desk.md): only cases the person
 * can open are changed or named, what is refused never stops the rest, a repeated request changes nothing twice, and
 * whoever gets or loses several cases has one alert. Temporary workspaces, removed afterwards. Also with row security on.
 * Run: npx tsx scripts/cases-bulk-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { caseIdsForTenant, createCaseForTenant, createCaseTypeForTenant, getCaseForTenant, listCaseCreateOptions, listCasesForTenant } from "../src/lib/repositories/cases-postgres";
import { fetchTableExport } from "../src/lib/server/table-exports";
import { changeManyCases, ratingRequestsFor } from "../src/lib/server/cases-bulk";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const { Client } = require("pg");
  const direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => { assert.match(String(error?.message), pattern, label); return true; }, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `cb.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  const { tenantId, userId: adminId } = await workspace("Cases bulk");
  const other = await workspace("Cases bulk other");
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "createdAt", "updatedAt") values ($1,$2,'Agent',$3,now(),now())`, [roleId, tenantId, JSON.stringify({ modules: { leads: "full" }, recordAccess: "OWN" })]);
    const ids: Record<string, string> = { admin: adminId };
    for (const [key, name] of [["asha", "Asha Agent"], ["bina", "Bina Agent"], ["left", "Lata Left"]]) {
      ids[key] = randomUUID();
      await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, status, "updatedAt") values ($1,$2,$3,$4,$5,'x',$6,now())`, [ids[key], tenantId, roleId, `${key}.${ids[key].slice(0, 8)}@smoke.invalid`, name, key === "left" ? "INACTIVE" : "ACTIVE"]);
    }
    const as = <T>(key: string, work: (user: any) => Promise<T>, workspaceId = tenantId, userId = ids[key]): Promise<T> => runWithTenantContext({ tenantId: workspaceId, userId, roleId: null }, async () => work(await getCurrentUserById(userId)));
    const bulk = (key: string, body: object) => as(key, (user) => changeManyCases(user, { runKey: randomUUID(), ...body }));
    const make = (input: object) => as("admin", (user) => createCaseForTenant(user, { subject: "Fee receipt", ...input } as any));
    const read = (id: string) => q(`select * from "Case" where id = $1`, [id]).then((rows) => rows[0]);
    const alerts = (key: string) => q(`select title, message, data ->> 'event' as event from "Notification" where "userId" = $1 and category = 'CASES' order by "createdAt", id`, [ids[key]]);
    await as("admin", async (user) => { await listCaseCreateOptions(user); await createCaseTypeForTenant(user, { name: "Refund", order: 99 }); });
    const options = await as("admin", (user) => listCaseCreateOptions(user));
    const open = options.statuses.filter((status) => !status.isClosedStatus), closed = options.statuses.find((status) => status.isClosedStatus)!;
    await as("other", (user) => listCaseCreateOptions(user), other.tenantId, other.userId);
    const queueId = randomUUID(), foreignQueue = randomUUID();
    await q(`insert into "CaseQueue" (id, "tenantId", name, "updatedAt") values ($1,$2,'Fees',now()), ($3,$4,'Foreign',now())`, [queueId, tenantId, foreignQueue, other.tenantId]);

    const mine: any[] = [], theirs: any[] = [];
    for (let index = 0; index < 5; index++) mine.push(await make({ ownerId: ids.asha, requesterEmail: index < 2 ? `demo.student${index}@example.com` : null }));
    for (let index = 0; index < 2; index++) theirs.push(await make({ ownerId: ids.bina }));
    const foreign: any = await as("other", (user) => createCaseForTenant(user, { subject: "Foreign" } as any), other.tenantId, other.userId);
    const code = (record: any) => `#${record.caseNumber}`;
    const mineIds = mine.map((record) => record.id);

    // ---- Who may
    const NOT_THEIRS = "This case doesn't exist, or you don't have access to it.";
    const outside = [theirs[0].id, foreign.id, randomUUID()];
    const tried = await bulk("asha", { ids: [...outside, mine[0].id], action: "priority", priorityId: options.priorities.at(-1)!.id });
    equal([tried.changed, tried.refused], [1, outside.map((id) => ({ id, label: null, reason: NOT_THEIRS }))], "a case of somebody else, of another workspace and one that isn't there look the same, and aren't named");
    equal([(await read(theirs[0].id)).priorityId === theirs[0].priorityId, (await read(foreign.id)).priorityId === foreign.priorityId], [true, true], "and stay as they are");
    for (const body of [{ action: "assign", ownerId: ids.asha, reason: "Mine now" }, { action: "take" }, { action: "status", statusId: closed.id }, { action: "queue", queueId: null }, { action: "type", typeId: options.types[0].id }, { action: "note", body: "Hello" }, { action: "pause" }, { action: "resume" }])
      equal((await bulk("asha", { ids: outside, ...body })).refused.length, 3, `${body.action} is refused for cases they can't open`);
    equal(await q(`select id from "CaseComment" where "caseId" = any($1::text[])`, [outside]), [], "no note was written on them");
    equal(await as("asha", (user) => ratingRequestsFor(user, { ids: [...mineIds, ...outside] })), { count: 2 }, "rating requests are counted among the cases they can open");

    // ---- What was chosen must be this workspace's
    await refused(bulk("asha", { ids: mineIds, action: "queue", queueId: foreignQueue }), /Choose the queue again/, "another workspace's queue");
    await refused(bulk("asha", { ids: mineIds, action: "assign", ownerId: other.userId, reason: "x" }), /Choose the person again/, "another workspace's person");
    await refused(bulk("asha", { ids: mineIds, action: "assign", ownerId: ids.left, reason: "x" }), /Choose the person again/, "somebody who has left");
    await refused(bulk("asha", { ids: mineIds, action: "assign", ownerId: ids.bina, reason: "  " }), /Write why/, "a reason is needed");
    await refused(bulk("asha", { ids: mineIds, action: "status", statusId: randomUUID() }), /Choose the status again/, "a status that isn't there");
    await refused(bulk("asha", { ids: mineIds, action: "delete" }), /what to do with them/, "there is no bulk delete");
    await refused(bulk("asha", { ids: Array.from({ length: 101 }, () => randomUUID()), action: "take" }), /Choose the cases/, "up to 100 in one request");
    await refused(bulk("asha", { ids: ["' or 1=1 --"], action: "take" }), /Choose the cases/, "an id is an id");

    // ---- Changes
    const answer = async (key: string, body: object) => { const { changed, same, refused: no } = await bulk(key, body); return [changed, same, no.length]; };
    equal(await answer("asha", { ids: [...mineIds, mineIds[0]], action: "status", statusId: open[1].id }), [5, 0, 0], "the same case twice is one case");
    equal(await answer("asha", { ids: mineIds, action: "status", statusId: open[1].id }), [0, 5, 0], "already so");
    equal(await answer("asha", { ids: mineIds, action: "queue", queueId }), [5, 0, 0], "queue");
    equal(await answer("asha", { ids: mineIds, action: "queue", queueId: null }), [5, 0, 0], "no queue");
    equal(await answer("asha", { ids: mineIds, action: "type", typeId: options.types.at(-1)!.id }), [5, 0, 0], "type");
    equal(await answer("asha", { ids: mineIds, action: "note", body: "Fees team is checking" }), [5, 0, 0], "note");
    equal(await answer("asha", { ids: mineIds, action: "note", body: "Fees team is checking" }), [0, 5, 0], "sent twice, written once");
    const twice = { ids: mineIds.slice(3, 4), action: "note", body: "Pressed twice", runKey: randomUUID() };
    equal((await Promise.all([answer("asha", twice), answer("asha", twice)])).sort(), [[0, 1, 0], [1, 0, 0]], "two presses at the same moment are one note");
    const page = await as("asha", (user) => getCaseForTenant(user, mineIds[0]));
    equal([page.comments.length, page.comments[0].isInternal, page.comments[0].authorId, page.firstRespondedAt], [1, true, ids.asha, null], "it is an internal note, and no first reply");
    equal(await q(`select id from "CommunicationOutbox" where "tenantId" = $1`, [tenantId]), [], "nothing is sent to anyone");

    await q(`update "Case" set "resolutionDueAt" = now() + interval '1 day', "firstResponseDueAt" = null where id = any($1::text[])`, [mineIds.slice(0, 3)]);
    await q(`update "Case" set "resolutionDueAt" = null, "firstResponseDueAt" = null where id = any($1::text[])`, [mineIds.slice(3)]);
    equal(await answer("asha", { ids: [mineIds[2]], action: "status", statusId: closed.id }), [1, 0, 0], "one is closed");
    const paused = await bulk("asha", { ids: mineIds, action: "pause" });
    equal([paused.changed, paused.refused.map((item) => [item.label, item.reason])], [2, [[code(mine[2]), "It's closed, so its deadline has stopped already."], [code(mine[3]), "It has no deadline."], [code(mine[4]), "It has no deadline."]]], "pausing says why not");
    equal([await answer("asha", { ids: mineIds.slice(0, 2), action: "pause" }), await answer("asha", { ids: mineIds, action: "resume" })], [[0, 2, 0], [2, 3, 0]], "paused once; resuming leaves the others");
    equal(await as("asha", (user) => ratingRequestsFor(user, { ids: mineIds })), { count: 2 }, "only open cases with somebody to ask");
    await answer("asha", { ids: [mineIds[0]], action: "status", statusId: closed.id });
    equal(await as("asha", (user) => ratingRequestsFor(user, { ids: mineIds })), { count: 1 }, "a closed one asked already");

    const inFile = async (key: string, chosen: string[], params = {}) => ((await as(key, (user) => fetchTableExport(user, { reportKind: "TABLE", table: "CASES", params, selectedIds: chosen }, "Asia/Kolkata"))).rows as any[]).map((entry) => entry.Case).sort();
    equal(await inFile("asha", [mineIds[0], mineIds[1], ...outside], { state: "open" }), [code(mine[0]), code(mine[1])].sort(), "a file of the ticked ones holds those, and only what somebody can open");

    // ---- Owners and their alerts
    equal([await alerts("asha"), await alerts("bina")], [[], []], "no alerts so far");
    const runKey = randomUUID();
    equal(await answer("admin", { runKey, ids: mineIds.slice(0, 2), action: "assign", ownerId: ids.bina, reason: "Asha is on leave" }), [2, 0, 0], "assigned");
    equal(await alerts("bina"), [{ title: "Demo Admin assigned 2 cases to you", message: `${code(mine[0])} and ${code(mine[1])}. Reason: Asha is on leave`, event: "CASES_GIVEN" }], "the new owner has one alert for both");
    equal((await alerts("asha")).map((alert) => alert.message), [`${code(mine[0])} and ${code(mine[1])} were reassigned to Bina Agent. Reason: Asha is on leave`], "and the one who had them too");
    equal(await answer("admin", { runKey, ids: mineIds, action: "assign", ownerId: ids.bina, reason: "Asha is on leave" }), [3, 2, 0], "the next part of the same run");
    equal(await alerts("bina"), [{ title: "Demo Admin assigned 5 cases to you", message: `${code(mine[0])}, ${code(mine[1])}, ${code(mine[2])} and 2 more. Reason: Asha is on leave`, event: "CASES_GIVEN" }], "adds to the same alert");
    equal((await q(`select reason, "assignedById" from "CaseAssignmentLog" where "caseId" = $1 order by "assignedAt" desc limit 1`, [mineIds[4]]))[0], { reason: "Asha is on leave", assignedById: adminId }, "with the reason in each case's history");
    equal(await answer("asha", { ids: mineIds, action: "take" }), [0, 0, 5], "once given away they aren't theirs to change");
    equal(await answer("bina", { ids: mineIds, action: "take" }), [0, 5, 0], "already hers");
    equal(await answer("admin", { ids: [mineIds[0]], action: "take" }), [1, 0, 0], "an admin takes one");
    equal((await alerts("bina")).at(-1), { title: "Case reassigned", message: `${code(mine[0])} was reassigned to Demo Admin.`, event: "CASES_REASSIGNED" }, "one case reads like one");
    // Another person's run with the same key never adds to it.
    await bulk("admin", { runKey: "same-key-1", ids: [mineIds[0]], action: "assign", ownerId: ids.asha, reason: "x" });
    await bulk("bina", { runKey: "same-key-1", ids: [mineIds[1]], action: "assign", ownerId: ids.asha, reason: "y" });
    equal((await alerts("asha")).filter((alert) => alert.event === "CASES_GIVEN").map((alert) => alert.title), ["Demo Admin assigned a case to you", "Bina Agent assigned a case to you"], "two people, two alerts");

    // ---- Select all matching
    const matching = (key: string, filters: object, most = 1000) => as(key, async (user) => { const all = await caseIdsForTenant(user, filters, most); return { ...all, same: (await listCasesForTenant(user, { ...filters, limit: 200 })).data.map((row: any) => row.id).sort().join() === [...all.ids].sort().join() }; });
    for (const [key, filters] of [["admin", {}], ["asha", {}], ["bina", { state: "open" }], ["admin", { statusId: open[1].id }], ["admin", { q: code(mine[3]) }]] as const) { const found = await matching(key, filters); equal([found.same, found.truncated], [true, false], `the ids are the list's own rows for ${key}`); }
    const few = await matching("admin", {}, 3);
    equal([few.ids.length, few.truncated, few.cap], [3, true, 3], "past the limit it says so");

    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'SERVICE_DESK', 'DISABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenantId]);
    await refused(bulk("admin", { ids: mineIds, action: "take" }), /MODULE_DISABLED/, "with the module off nothing changes");
    await refused(as("admin", (user) => ratingRequestsFor(user, { ids: mineIds })), /MODULE_DISABLED/, "nor is anything counted");
    console.log(`cases-bulk-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (const id of [tenantId, other.tenantId]) {
      for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [id]).catch(() => undefined);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
    await direct.end();
    void pool;
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
