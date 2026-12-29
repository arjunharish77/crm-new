/**
 * Local-only real-database check of the bulk actions for internal tickets (docs/crm/modules/internal-tickets.md): each ticket
 * keeps its own rules, a ticket somebody can't open is never named, a repeated request changes nothing twice, and a
 * person gets one alert for many tickets, never about one they can't open. Temporary workspaces, removed afterwards. Also with row security on.
 * Run: npx tsx scripts/internal-tickets-bulk-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { categoryConfigSchema } from "../src/lib/internal-tickets/category";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { assignChoicesForMany, cancelTicket, removeTicketFollower } from "../src/lib/server/internal-tickets/actions";
import { changeManyTickets, followersOfMany } from "../src/lib/server/internal-tickets/bulk";
import { saveTicketCategory } from "../src/lib/server/internal-tickets/categories";
import { listTickets, ticketIds } from "../src/lib/server/internal-tickets/list";
import { sendTicketMessage } from "../src/lib/server/internal-tickets/messages";
import { raiseTicket } from "../src/lib/server/internal-tickets/raise";
import { fetchTableExport } from "../src/lib/server/table-exports";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const doc = (text: string, mention?: { id: string; name: string }) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }, ...(mention ? [{ type: "mention", attrs: { id: mention.id, label: mention.name } }] : [])] }] });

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
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `itb.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  const { tenantId, userId: adminId } = await workspace("Tickets bulk");
  const other = await workspace("Tickets bulk other");
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    for (const id of [tenantId, other.tenantId]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'INTERNAL_TICKETS', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), id]);
    const roles: Record<string, string> = {};
    for (const [name, level] of [["Agent", "write"], ["Lead agent", "full"], ["Closed", "none"]]) {
      roles[name] = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "createdAt", "updatedAt") values ($1,$2,$3,$4,now(),now())`, [roles[name], tenantId, name, JSON.stringify({ modules: { leads: "full", internalTickets: level }, recordAccess: "OWN" })]);
    }
    const ids: Record<string, string> = { admin: adminId };
    for (const [key, name, role] of [["raiser", "Ravi Raiser", "Agent"], ["kiran", "Kiran", "Agent"], ["anil", "Anil", "Lead agent"], ["bina", "Bina", "Agent"], ["omar", "Omar Outsider", "Lead agent"], ["closed", "Charu Closed", "Closed"]]) {
      ids[key] = randomUUID();
      await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, "updatedAt") values ($1,$2,$3,$4,$5,'x',now())`, [ids[key], tenantId, roles[role], `${key}.${ids[key].slice(0, 8)}@smoke.invalid`, name]);
    }
    const as = <T>(key: string, work: (user: any) => Promise<T>, workspaceId = tenantId, userId = ids[key]): Promise<T> => runWithTenantContext({ tenantId: workspaceId, userId, roleId: null }, async () => work(await getCurrentUserById(userId)));
    const config = (value: object = {}) => categoryConfigSchema.parse({ sharing: { method: "NONE" }, ...value });
    const team = ["anil", "bina"].map((key) => ({ kind: "USER", targetId: ids[key] }));
    const category = (name: string, input: object = {}) => as("admin", (user) => saveTicketCategory(user, null, { name, config: config(), targets: team, ...input } as any));
    const fees = await category("Fees"), hr = await category("HR", { visibility: "PRIVATE", namedUserIds: [ids.anil] });
    const quiet = await category("Quiet", { config: config({ teamNotes: false }) });
    const raise = (categoryId: string, subject = "Receipt is wrong", key = "raiser") => as(key, (user) => raiseTicket(user, { categoryId, subject, body: doc("Please look") }));
    const bulk = (key: string, list: Array<{ id: string }>, action: string, values: object = {}, runKey: string = randomUUID()) => as(key, (user) => changeManyTickets(user, { ids: list.map((entry) => entry.id), runKey, action, ...values }));
    const answer = async (...args: Parameters<typeof bulk>) => { const { changed, same, refused: no } = await bulk(...args); return [changed, same, ...no.map((item) => item.reason)]; };
    const row = async (ticket: { id: string }) => (await q(`select * from "InternalTicket" where id = $1`, [ticket.id]))[0];
    const alerts = async (key: string) => { const found = await q(`select title, message, data ->> 'type' as type, data ->> 'tab' as tab from "Notification" where "userId" = $1 and category = 'TICKETS' order by "createdAt", id`, [ids[key]]); await q(`delete from "Notification" where "userId" = $1`, [ids[key]]); return found.map((entry) => [entry.title, entry.message, ...(entry.tab ? [entry.tab] : [])]); };
    const forget = async () => { for (const key of Object.keys(ids)) await alerts(key); };
    const chat = (ticket: { id: string }, event: string) => q(`select body from "InternalTicketMessage" where "ticketId" = $1 and kind = 'EVENT' and body ->> 'event' = $2`, [ticket.id, event]);

    const tickets: Array<{ id: string; number: number }> = [];
    for (let index = 0; index < 5; index++) tickets.push(await raise(fees.id));
    const secret = await raise(hr.id, "Salary slip of March");
    const list = (items: Array<{ number: number }>) => items.map((item) => `IT-${item.number}`);
    await forget();

    // ---- Who may
    const NOT_THEIRS = "This ticket doesn't exist, or you don't have access to it.";
    const TEAM_ONLY = "Only the team that handles it can do this.";
    for (const [action, values] of [["take", {}], ["wait", {}], ["carryOn", {}], ["resolve", { note: "Done" }], ["reopen", { reason: "No" }], ["cancel", {}], ["priority", { priority: "HIGH" }], ["note", { body: doc("Hello") }], ["addFollower", { userId: ids.kiran }], ["removeFollower", { userId: ids.kiran }], ["assign", { kind: "USER", targetId: ids.kiran, reason: "x" }]] as const) {
      const tried = await bulk("omar", [tickets[0], secret, { id: randomUUID() }], action, values);
      equal([tried.changed, tried.same, tried.refused.map((item) => [item.label, item.reason])], [0, 0, [[null, NOT_THEIRS], [null, NOT_THEIRS], [null, NOT_THEIRS]]], `${action}: tickets somebody can't open look like ones that aren't there`);
    }
    equal((await bulk("admin", [secret], "priority", { priority: "HIGH" })).refused, [{ id: secret.id, label: null, reason: NOT_THEIRS }], "an admin who isn't named doesn't meet a private ticket here either");
    await refused(as("closed", (user) => changeManyTickets(user, { ids: [tickets[0].id], runKey: randomUUID(), action: "take" })), /ACCESS_DENIED/, "a role without the module");
    await refused(as("other", (user) => changeManyTickets(user, { ids: [tickets[0].id], runKey: "x", action: "take" }), other.tenantId, other.userId), /Choose the tickets/, "a request that isn't whole");
    equal((await as("other", (user) => changeManyTickets(user, { ids: [tickets[0].id], runKey: randomUUID(), action: "take" }), other.tenantId, other.userId)).refused[0], { id: tickets[0].id, label: null, reason: NOT_THEIRS }, "another workspace's admin");
    await refused(bulk("bina", tickets, "assign", { kind: "USER", targetId: ids.kiran, reason: "x" }), /role doesn't let you assign/, "assigning needs the level for it");
    await refused(as("bina", (user) => assignChoicesForMany(user)), /role doesn't let you assign/, "and so does the list of people");
    await refused(bulk("anil", tickets, "assign", { kind: "USER", targetId: other.userId, reason: "x" }), /Choose the person or team again/, "nobody of another workspace");
    await refused(bulk("anil", tickets, "assign", { kind: "USER", targetId: ids.closed, reason: "x" }), /Choose the person or team again/, "nobody the module is closed to");
    await refused(bulk("anil", tickets, "assign", { kind: "USER", targetId: ids.bina, reason: " " }), /Write why/, "a reason is needed");
    await refused(bulk("anil", tickets, "decide", { approve: true }), /what to do with them/, "nothing is approved in bulk");
    equal((await as("anil", (user) => assignChoicesForMany(user))).people.map((person) => person.name), ["Anil", "Bina", "Demo Admin", "Kiran", "Omar Outsider", "Ravi Raiser"], "whom many can go to");
    equal([await answer("raiser", tickets.slice(0, 1), "priority", { priority: "HIGH" }), await answer("raiser", tickets.slice(0, 1), "note", { body: doc("x") })], [[0, 0, "You raised it, so its team does this."], [0, 0, "You raised it, so its team does this."]], "the raiser isn't its team");
    equal(await q(`select id from "Notification" where "tenantId" = $1 and category = 'TICKETS'`, [tenantId]), [], "nothing was told to anyone");

    // ---- Taking and assigning
    equal(await answer("bina", tickets.slice(0, 2), "take"), [2, 0], "taken");
    equal(await answer("anil", [...tickets.slice(0, 3)], "take"), [1, 0, "Somebody is already handling it.", "Somebody is already handling it."], "nobody's ticket is taken away in bulk");
    equal(await answer("bina", tickets.slice(0, 2), "take"), [0, 2], "already hers");
    equal(await alerts("raiser"), [["Your tickets were assigned", list(tickets.slice(0, 2)).join(" and "), "raised"], ["Anil is handling your ticket", `IT-${tickets[2].number}: Receipt is wrong`]], "the raiser: one alert for each press, and one ticket reads like one");
    const runKey = randomUUID();
    const given = { kind: "USER", targetId: ids.kiran, reason: "Kiran knows these" };
    equal(await answer("anil", tickets.slice(0, 3), "assign", given, runKey), [3, 0], "assigned");
    equal(await answer("anil", tickets, "assign", given, runKey), [2, 3], "the rest of the same run");
    equal(await alerts("kiran"), [["Anil assigned 5 tickets to you", `${list(tickets.slice(0, 3)).join(", ")} and 2 more`, "assigned"]], "one alert for the whole run");
    equal(await alerts("raiser"), [["Your tickets were assigned", `${list(tickets.slice(0, 3)).join(", ")} and 2 more`, "raised"]], "also for the raiser, without the reason");
    equal(await alerts("bina"), [["Anil assigned 2 of your tickets to someone else", list(tickets.slice(0, 2)).join(" and "), "all"]], "and for whoever had them");
    equal((await answer("anil", [tickets[0]], "assign", { kind: "USER", targetId: ids.raiser, reason: "x" })), [0, 0, "A ticket can't be assigned to the person it was raised by or for."], "each ticket's own rules hold");
    equal(await answer("anil", tickets, "assign", { kind: "CATEGORY", reason: "Back to the team" }), [5, 0], "back to their own team");
    equal(await answer("anil", tickets, "assign", { kind: "CATEGORY", reason: "Back to the team" }), [0, 5], "the same request again does nothing");
    equal(await alerts("bina"), [["5 tickets are waiting in your team", `${list(tickets.slice(0, 3)).join(", ")} and 2 more`, "team"]], "the team hears once");
    await bulk("anil", tickets.slice(0, 1), "assign", { kind: "USER", targetId: ids.bina, reason: "Same words" });
    equal([await answer("anil", tickets.slice(0, 1), "assign", { kind: "CATEGORY", reason: "Same words" }), (await row(tickets[0])).handlerId], [[1, 0], null], "to a person and then to the team, in the same words");
    await bulk("bina", tickets.slice(0, 1), "take");
    equal([await answer("anil", tickets.slice(0, 1), "assign", { kind: "CATEGORY", reason: "Same words" }), (await row(tickets[0])).handlerId], [[1, 0], null], "and again after somebody took it");
    await forget();

    // ---- What happens meanwhile
    const fresh = await raise(fees.id, "Fee card is missing");
    await as("raiser", (user) => sendTicketMessage(user, fresh.id, { body: doc("Any news?") }));
    const isNew = async (key: string) => (await as(key, (user) => listTickets(user, { tab: "all" }))).items.find((item) => item.id === fresh.id)!.unread;
    await as("anil", (user) => sendTicketMessage(user, tickets[1].id, { kind: "NOTE", body: doc("Read") }));
    equal(await answer("bina", [fresh], "take"), [1, 0], "taken from the list");
    await answer("bina", [fresh], "priority", { priority: "HIGH" }), await answer("bina", [fresh], "note", { body: doc("Mine") });
    equal(await isNew("bina"), true, "a message nobody opened stays new after changes from the list");
    equal(await answer("anil", [fresh], "assign", { kind: "USER", targetId: ids.kiran, reason: "x", openFor: 60_000 }), [0, 0, "Somebody took or assigned it while you were choosing. Look at it again first."], "taken by somebody while the window was open");
    equal([(await row(fresh)).handlerId, await answer("anil", [fresh], "assign", { kind: "USER", targetId: ids.kiran, reason: "x", openFor: 0 })], [ids.bina, [1, 0]], "stays with them, until it's looked at again");
    const together = randomUUID();
    const two = await Promise.all([1, 2].map(() => answer("anil", tickets, "assign", { kind: "CATEGORY", reason: "Pressed twice" }, together)));
    equal(two.sort(), [[0, 5], [5, 0]], "two presses at the same moment are one change");
    const file = async (key: string, chosen: string[], params = {}) => ((await as(key, (user) => fetchTableExport(user, { reportKind: "TABLE", table: "INTERNAL_TICKETS", params, selectedIds: chosen }, "Asia/Kolkata"))).rows as any[]).map((entry) => entry.Number).sort();
    equal([await file("bina", [tickets[0].id, fresh.id, secret.id], { priority: "LOW" }), await file("omar", [tickets[0].id])], [list([tickets[0], fresh]).sort(), []], "a file of the ticked ones holds those, and only what somebody can open");
    await answer("anil", [fresh], "assign", { kind: "CATEGORY", reason: "Back" });
    await as("raiser", (user) => cancelTicket(user, fresh.id, {}));
    await forget();

    // ---- A private ticket among others
    equal(await answer("anil", [secret, tickets[0]], "assign", { kind: "USER", targetId: ids.omar, reason: "About his salary" }), [2, 0], "with a private one");
    const told = JSON.stringify([await alerts("omar"), await alerts("raiser"), await alerts("bina")]);
    equal([/Salary|salary|About/.test(told), /IT-/.test(told)], [false, true], "its subject and the reason are in no alert");
    equal(await answer("anil", [secret], "addFollower", { userId: ids.kiran }), [0, 0, "It's private, so it has no followers."], "no followers on a private one");
    await answer("omar", [tickets[0]], "assign", { kind: "CATEGORY", reason: "Not mine" });
    await forget();

    // ---- Priority, waiting, carrying on
    await answer("bina", tickets.slice(0, 3), "take");
    await forget();
    equal([await answer("anil", tickets, "priority", { priority: "HIGH" }), await answer("bina", tickets, "priority", { priority: "HIGH" })], [[5, 0], [0, 5]], "priority");
    equal(await alerts("bina"), [["Anil changed the priority of 3 of your tickets", list(tickets.slice(0, 3)).join(", ").replace(/, ([^,]*)$/, " and $1"), "assigned"]], "whoever handles them hears once, and not of a change that changed nothing");
    equal([await answer("bina", tickets.slice(0, 2), "wait"), await answer("bina", tickets, "carryOn"), await answer("bina", tickets, "carryOn")], [[2, 0], [2, 3], [0, 5]], "waiting and carrying on");
    equal(await alerts("raiser"), [["Bina is waiting for your answers", list(tickets.slice(0, 2)).join(" and "), "raised"]], "the raiser is asked once");

    // ---- Team notes
    const silent = await raise(quiet.id);
    await forget();
    await answer("anil", tickets, "note", { body: doc("First") });
    const noteKey = randomUUID();
    equal(await answer("bina", [...tickets, silent], "note", { body: doc("Asked the bank ", { id: ids.raiser, name: "Ravi Raiser" }) }, noteKey), [5, 0, "Team notes are off in Quiet."], "a note on each, where notes are on");
    equal(await answer("bina", tickets, "note", { body: doc("Asked the bank ", { id: ids.raiser, name: "Ravi Raiser" }) }, noteKey), [0, 5], "sent twice, written once");
    equal(await alerts("raiser"), [], "whoever raised them hears nothing of a note, also when mentioned in it");
    equal((await alerts("anil")).map(([title]) => title), ["Bina wrote a team note in 5 tickets"], "the team hears once");
    await refused(bulk("bina", tickets, "note", { body: doc("  ") }), /Write a message first/, "an empty note");

    // ---- Followers
    equal([await answer("bina", tickets.slice(0, 3), "addFollower", { userId: ids.kiran }), await answer("bina", tickets, "addFollower", { userId: ids.kiran })], [[3, 0], [2, 3]], "a follower");
    equal((await alerts("kiran")).map(([title, , tab]) => [title, tab]), [["Bina added you to 3 tickets", "following"], ["Bina added you to 2 tickets", "following"]], "is told once for each press");
    equal(await as("bina", (user) => followersOfMany(user, { ids: [...tickets, secret].map((entry) => entry.id) })), [{ id: ids.kiran, name: "Kiran" }], "who follows them");
    equal(await as("omar", (user) => followersOfMany(user, { ids: tickets.map((entry) => entry.id) })), [], "not for somebody who can't open them");
    equal((await as("kiran", (user) => listTickets(user, { tab: "following" }))).total, 5, "a follower reads them");
    await forget();
    const ends = tickets.slice(0, 2);
    await answer("bina", ends, "resolve", { note: "Done" }), await answer("raiser", ends, "reopen", { reason: "Not yet" });
    equal((await alerts("kiran")).map(([title, , tab]) => [title, tab]), [["Bina resolved 2 tickets you follow", "following"], ["Ravi Raiser reopened 2 tickets you follow", "following"]], "a follower hears once how it ended, and that it started again");
    equal([await answer("raiser", tickets, "removeFollower", { userId: ids.kiran }), await answer("raiser", tickets, "removeFollower", { userId: ids.kiran })], [[5, 0], [0, 5]], "taken off");
    equal([(await as("kiran", (user) => listTickets(user, {}))).total, (await chat(tickets[0], "FOLLOWER_REMOVED")).map((entry) => entry.body.names)], [0, [["Kiran"]]], "they can't open them any more, and the chat says so");
    await refused(as("kiran", (user) => removeTicketFollower(user, tickets[0].id, { userId: ids.kiran })), /doesn't exist/, "nor change them");

    // ---- Resolved, reopened, cancelled
    await forget();
    equal(await answer("bina", tickets, "resolve", { note: "Receipts sent again" }), [5, 0], "resolved");
    equal([await answer("bina", tickets, "resolve", { note: "Again" }), (await row(tickets[0])).resolutionNote, (await row(tickets[0])).handlerId === ids.bina], [[0, 5], "Receipts sent again", true], "once, by whoever did it");
    equal(await alerts("raiser"), [["Bina marked 5 of your tickets resolved", `${list(tickets.slice(0, 3)).join(", ")} and 2 more`, "raised"]], "the raiser hears once");
    equal([await answer("bina", tickets.slice(0, 1), "priority", { priority: "LOW" }), await answer("bina", tickets.slice(0, 1), "reopen", { reason: "x" })], [[0, 0, "It's already resolved."], [0, 0, "Only the person who raised it can reopen it."]], "why not");
    equal(await answer("raiser", tickets.slice(0, 4), "reopen", { reason: "Still wrong" }), [4, 0], "reopened");
    equal(await alerts("bina"), [["Ravi Raiser reopened 4 tickets", `${list(tickets.slice(0, 3)).join(", ")} and 1 more`, "assigned"]], "whoever handles them hears once");
    equal(await answer("raiser", tickets, "cancel"), [4, 0, "It's already resolved."], "cancelled");
    equal([await answer("raiser", tickets.slice(0, 4), "cancel"), await answer("bina", tickets.slice(0, 1), "cancel")], [[0, 4], [0, 1]], "once");
    equal(await answer("bina", tickets.slice(0, 1), "addFollower", { userId: ids.kiran }), [0, 0, "It's already cancelled."], "nothing more on a cancelled one");

    // ---- Select all matching
    for (const [key, filters] of [["raiser", { tab: "raised" }], ["anil", { tab: "team" }], ["admin", {}], ["omar", {}], ["bina", { state: "closed" }]] as const) {
      const found = await as(key, async (user) => { const all = await ticketIds(user, filters, 1000); return [all.truncated, (await listTickets(user, { ...filters, limit: 200 })).items.map((item) => item.id).sort().join() === [...all.ids].sort().join()]; });
      equal(found, [false, true], `the ids are the list's own rows for ${key}`);
    }
    equal(await as("raiser", (user) => ticketIds(user, {}, 2)).then((found) => [found.ids.length, found.truncated, found.cap]), [2, true, 2], "past the limit it says so");
    const sides = async (key: string) => new Set((await as(key, (user) => listTickets(user, {}))).items.map((item) => item.handling));
    equal([[...(await sides("raiser"))], [...(await sides("admin"))]], [[false], [true]], "the list says on which side somebody is");

    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'INTERNAL_TICKETS'`, [tenantId]);
    await refused(bulk("admin", tickets, "take"), /MODULE_DISABLED/, "with the module off nothing changes");
    console.log(`internal-tickets-bulk-smoke: ${checks} checks passed`);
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
