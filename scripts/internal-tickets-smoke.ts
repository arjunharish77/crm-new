/**
 * Local-only real-database check of internal tickets (docs/crm/modules/internal-tickets.md): who can open what, in every
 * place that shows a ticket; private tickets; team notes; sharing out; approval; deadlines; resolved, reopened, closed.
 * Two temporary workspaces, removed afterwards. Works with row security on too (ENFORCE_TENANT_RLS=true).
 * Run: npx tsx scripts/internal-tickets-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { categoryConfigSchema } from "../src/lib/internal-tickets/category";
import type { TicketRights } from "../src/lib/internal-tickets/types";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import * as actions from "../src/lib/server/internal-tickets/actions";
import { deleteTicketCategory, peopleToChoose, raiseCategories, readTicketSettings, saveTicketCategory, saveTicketWorkingHours } from "../src/lib/server/internal-tickets/categories";
import { downloadTicketFile, removeUnsentFile, uploadTicketFile } from "../src/lib/server/internal-tickets/files";
import { sweepInternalTickets } from "../src/lib/server/internal-tickets/jobs";
import { listTickets, readTicketDetail, ticketFilterChoices, ticketSummary } from "../src/lib/server/internal-tickets/list";
import { deleteTicketMessage, earlierVersions, editTicketMessage, markWriting, readTicket, readTicketMessages, sendTicketMessage, whoIsWriting } from "../src/lib/server/internal-tickets/messages";
import { raiseTicket, sendTicketAgain, startingAnswers } from "../src/lib/server/internal-tickets/raise";
import { ticketErrorResponse } from "../src/lib/server/internal-tickets/errors";
import { deletePrivateFile } from "../src/lib/storage/file-storage";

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
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `it.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  const { tenantId, userId: adminId } = await workspace("Internal tickets");
  const other = await workspace("Internal tickets other");
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  const stored: string[] = [];
  try {
    for (const id of [tenantId, other.tenantId]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'INTERNAL_TICKETS', 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), id]);
    const roles: Record<string, string> = {};
    const role = async (name: string, permissions: object) => { const id = randomUUID(); roles[name] = id; await q(`insert into "Role" (id, "tenantId", name, permissions, "createdAt", "updatedAt") values ($1,$2,$3,$4,now(),now())`, [id, tenantId, name, JSON.stringify(permissions)]); };
    const modules = { leads: "full", opportunities: "full", activities: "full" };
    await role("Agent", { modules: { ...modules, internalTickets: "write" }, recordAccess: "OWN" });
    await role("Lead agent", { modules: { ...modules, internalTickets: "full" }, recordAccess: "OWN" });
    await role("Answers only", { modules: { ...modules, internalTickets: "read" }, recordAccess: "OWN" });
    await role("Closed", { modules: { ...modules, internalTickets: "none" }, recordAccess: "OWN" });
    const adminRole = (await q(`select "roleId" from "User" where id = $1`, [adminId]))[0].roleId as string;
    const ids: Record<string, string> = { admin: adminId };
    const person = async (key: string, name: string, roleId: string, managerId: string | null = null) => {
      ids[key] = randomUUID();
      await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, "managerId", "updatedAt") values ($1,$2,$3,$4,$5,'x',$6,now())`, [ids[key], tenantId, roleId, `${key}.${ids[key].slice(0, 8)}@smoke.invalid`, name, managerId]);
    };
    await person("boss", "Meera Boss", roles.Agent);
    await person("raiser", "Ravi Raiser", roles.Agent, ids.boss);
    await person("colleague", "Kiran Colleague", roles.Agent);
    await person("head", "Hema Head", roles["Lead agent"]);
    await person("anil", "Anil", roles["Lead agent"], ids.head);
    await person("bina", "Bina", roles.Agent, ids.head);
    await person("outsider", "Omar Outsider", roles.Agent);
    await person("reader", "Rita Reader", roles["Answers only"]);
    await person("closed", "Charu Closed", roles.Closed);
    await person("admin2", "Asha Admin", adminRole);
    const users = new Map<string, any>();
    const as = async <T>(key: string, work: (user: any) => Promise<T>): Promise<T> => {
      const [{ roleId }] = await q(`select "roleId" from "User" where id = $1`, [ids[key]]);
      return runWithTenantContext({ tenantId, userId: ids[key], roleId }, async () => {
        if (!users.has(key)) users.set(key, await getCurrentUserById(ids[key]));
        return work(users.get(key));
      });
    };
    const forget = () => users.clear();
    const NOT_THEIRS = /doesn't exist, or you don't have access/;
    const setTicket = (id: string, sql: string, args: unknown[] = []) => q(`update "InternalTicket" set ${sql} where id = $1`, [id, ...args]);
    const alerts = async (key: string, ticketId: string) => (await q(`select title, message from "Notification" where "userId" = $1 and data ->> 'ticketId' = $2 order by "createdAt", id`, [ids[key], ticketId]));
    const can = async (key: string, ticketId: string, right: keyof TicketRights) => (await as(key, (user) => readTicketDetail(user, ticketId))).can[right];
    /** Every place somebody could meet a ticket gives the same answer. */
    const meets = async (key: string, ticketId: string): Promise<string> => as(key, async (user) => {
      const detail = await readTicketDetail(user, ticketId).then(() => true, () => false);
      const messages = await readTicketMessages(user, ticketId).then(() => true, () => false);
      const list = (await listTickets(user, { limit: 200 })).items.some((item) => item.id === ticketId);
      const writing = await whoIsWriting(user, ticketId).then(() => true, () => false);
      const [{ number }] = await q(`select number from "InternalTicket" where id = $1`, [ticketId]);
      const search = (await listTickets(user, { q: `IT-${number}` })).total === 1;
      const answers = [detail, messages, list, writing, search];
      assert.ok(answers.every((entry) => entry === detail), `${key} meets the ticket in some places only: ${answers}`);
      return detail ? "yes" : "no";
    });
    const who = async (ticketId: string) => { const out: string[] = []; for (const key of ["admin", "admin2", "raiser", "boss", "colleague", "head", "anil", "bina", "outsider", "reader"]) if ((await meets(key, ticketId)) === "yes") out.push(key); return out.join(" "); };

    // ---- Starting categories and settings
    const start = await as("admin", (user) => readTicketSettings(user));
    equal(start.categories.map((category) => category.name), ["Fees and accounts", "Documents", "IT problem", "Other"], "a workspace starts with four categories");
    await refused(as("raiser", (user) => readTicketSettings(user)), /FORBIDDEN/, "only admins open the settings");
    await refused(as("closed", (user) => listTickets(user)), /ACCESS_DENIED/, "a role without the module can't list");
    await refused(as("reader", (user) => raiseTicket(user, { categoryId: start.categories[0].id, subject: "x", body: doc("x") })), /doesn't let you raise/, "Answer only can't raise");
    const config = (value: object = {}) => categoryConfigSchema.parse(value);
    const category = (name: string, input: object = {}) => as("admin", (user) => saveTicketCategory(user, null, { name, config: config(), targets: [{ kind: "USER", targetId: ids.anil }, { kind: "USER", targetId: ids.bina }], ...input } as any));
    await as("admin", (user) => saveTicketWorkingHours(user, { workingDays: [0, 1, 2, 3, 4, 5, 6], dayStart: "00:00", dayEnd: "23:59", holidays: [] }));
    const fees = await category("Fee corrections", { config: config({ deadlines: { firstReplyMinutes: 60, solveMinutes: 480, workingHours: false } }) });

    // ---- Raising and sharing out
    const raise = (key: string, categoryId: string, extra: object = {}) => as(key, (user) => raiseTicket(user, { categoryId, subject: "Fee receipt is wrong", body: doc("The amount is wrong"), ...extra }));
    const requestKey = randomUUID();
    const one = await raise("raiser", fees.id, { requestKey });
    equal((await raise("raiser", fees.id, { requestKey })).id, one.id, "pressing twice makes one ticket");
    const both = await Promise.all(["a", "b"].map(async () => raise("raiser", fees.id, { requestKey: `twice-${one.id}` })));
    equal(both[0].id, both[1].id, "two presses at once make one ticket");
    equal(one.number, 1001, "numbers start at IT-1001");
    const handlers = async (...tickets: string[]) => (await q(`select t."handlerId", u.name from "InternalTicket" t left join "User" u on u.id = t."handlerId" where t.id = any($1::text[]) order by t.number`, [tickets])).map((row) => row.name);
    equal(await handlers(one.id, both[0].id), ["Anil", "Bina"], "people take turns");
    equal((await alerts("anil", one.id)).length, 1, "its handler is told");
    equal(await who(one.id), "admin admin2 raiser boss head anil bina", "People involved: raiser, their manager, handler, their manager, the team and admins");
    equal(await q(`select id from "Notification" where "userId" = $1`, [ids.outsider]), [], "nobody else is told");
    const others = await runWithTenantContext({ tenantId: other.tenantId, userId: other.userId, roleId: null }, async () => { const user: any = await getCurrentUserById(other.userId); return { list: (await listTickets(user)).total, open: await readTicketDetail(user, one.id).then(() => "open", (error) => error.message) }; });
    equal([others.list, NOT_THEIRS.test(others.open)], [0, true], "another workspace never sees it");

    // ---- Team notes
    const say = (key: string, ticketId: string, text: string, extra: object = {}) => as(key, (user) => sendTicketMessage(user, ticketId, { body: doc(text), ...extra }));
    const noteFile = await as("anil", (user) => uploadTicketFile(user, { filename: "note.txt", base64: Buffer.from("team only").toString("base64") }));
    await refused(as("bina", (user) => downloadTicketFile(user, noteFile.id)), /doesn't exist/, "a file not sent yet is only its owner's");
    await as("raiser", (user) => readTicket(user, one.id));
    const activity = async () => (await q(`select "lastActivityAt" from "InternalTicket" where id = $1`, [one.id]))[0].lastActivityAt.toISOString();
    const activityBefore = await activity();
    const note = await say("anil", one.id, "The student called twice", { kind: "NOTE", fileIds: [noteFile.id] });
    equal(await activity(), activityBefore, "a team note doesn't move the ticket up for the raiser");
    const texts = async (key: string) => (await as(key, (user) => readTicketMessages(user, one.id))).items.map((message) => `${message.kind}:${message.body ? JSON.stringify(message.body).match(/"text":"([^"]*)"/)?.[1] ?? "" : message.event?.event ?? ""}`);
    equal((await texts("raiser")).some((entry) => entry.startsWith("NOTE")), false, "the raiser never gets a team note");
    equal((await texts("boss")).some((entry) => entry.startsWith("NOTE")), false, "nor does the raiser's manager");
    for (const key of ["anil", "bina", "head", "admin"]) equal((await texts(key)).some((entry) => entry === "NOTE:The student called twice"), true, `${key} sees the team note`);
    for (const key of ["raiser", "boss", "outsider"]) await refused(as(key, (user) => downloadTicketFile(user, noteFile.id)), /doesn't exist/, `${key} can't open a team note's file`);
    equal((await as("bina", (user) => downloadTicketFile(user, noteFile.id))).content.toString(), "team only", "the team can");
    equal((await as("raiser", (user) => ticketSummary(user))).unread, 0, "a team note isn't counted as unread for the raiser");
    equal((await alerts("raiser", one.id)).length, 0, "nor announced");
    await refused(say("raiser", one.id, "x", { kind: "NOTE" }), /can't write a team note/, "the raiser can't write one");
    await refused(as("raiser", (user) => editTicketMessage(user, one.id, note.id, { body: doc("x") })), /isn't there/, "nor reach one by its id");
    await as("anil", (user) => markWriting(user, one.id, { writing: true, note: true }));
    equal((await as("raiser", (user) => whoIsWriting(user, one.id))).people, [], "nor see that one is being written");
    equal((await as("bina", (user) => whoIsWriting(user, one.id))).people.map((entry: any) => entry.name), ["Anil"], "the team sees who is writing");
    await refused(as("anil", (user) => sendTicketMessage(user, one.id, { kind: "NOTE", body: doc("Look ", { id: ids.raiser, name: "x" }) })), /can't see team notes/, "the raiser can't be mentioned in one");

    // ---- Messages, mentions, editing
    const reply = await say("anil", one.id, "Checking now");
    equal((await as("raiser", (user) => readTicketDetail(user, one.id))).status, "IN_PROGRESS", "the first reply starts the work");
    equal((await alerts("raiser", one.id)).map((row) => row.title), ["Anil wrote in a ticket"], "the raiser is told of a reply");
    equal((await as("raiser", (user) => ticketSummary(user))).unread, 1, "and has it as unread");
    await as("raiser", (user) => readTicket(user, one.id));
    equal((await as("raiser", (user) => ticketSummary(user))).unread, 0, "until they open it");
    await refused(as("raiser", (user) => sendTicketMessage(user, one.id, { body: doc("Ask ", { id: ids.outsider, name: "Somebody" }) })), /Omar Outsider can't open this ticket/, "mentioning someone who can't open it asks first");
    equal(await meets("outsider", one.id), "no", "and doesn't let them in");
    await as("raiser", (user) => sendTicketMessage(user, one.id, { body: doc("Ask ", { id: ids.outsider, name: "Somebody" }), mentions: "SKIP" }));
    equal([await meets("outsider", one.id), (await alerts("outsider", one.id)).length], ["no", 0], "sent without telling them");
    await as("raiser", (user) => sendTicketMessage(user, one.id, { body: doc("Ask ", { id: ids.outsider, name: "Somebody" }), mentions: "ADD" }));
    equal([await meets("outsider", one.id), (await alerts("outsider", one.id)).map((row) => row.title)], ["yes", ["Ravi Raiser mentioned you"]], "or added as a follower");
    equal((await as("outsider", (user) => readTicketMessages(user, one.id))).items.some((message) => message.kind === "NOTE"), false, "a follower sees no team notes");
    await as("outsider", (user) => actions.unfollowTicket(user, one.id));
    equal(await meets("outsider", one.id), "no", "and is out again after unfollowing");
    await refused(as("bina", (user) => editTicketMessage(user, one.id, reply.id, { body: doc("x") })), /15 minutes/, "nobody edits another's message");
    await as("anil", (user) => editTicketMessage(user, one.id, reply.id, { body: doc("Checking today") }));
    equal((await as("admin", (user) => earlierVersions(user, one.id, reply.id))).map((entry) => JSON.stringify(entry.body).includes("Checking now")), [true], "an admin sees how it was");
    await refused(as("raiser", (user) => earlierVersions(user, one.id, reply.id)), /FORBIDDEN/, "nobody else does");
    await q(`update "InternalTicketMessage" set "createdAt" = "createdAt" - interval '16 minutes' where id = $1`, [reply.id]);
    await refused(as("anil", (user) => deleteTicketMessage(user, one.id, reply.id)), /15 minutes/, "after 15 minutes it stays");
    await as("anil", (user) => deleteTicketMessage(user, one.id, note.id));
    await refused(as("bina", (user) => downloadTicketFile(user, noteFile.id)), /doesn't exist/, "a deleted message's file goes with it");

    // ---- Assigning
    equal([await can("bina", one.id, "reassign"), await can("anil", one.id, "reassign"), await can("raiser", one.id, "reassign")], [false, true, false], "assigning needs the permission and the handling side");
    await refused(as("anil", (user) => actions.reassignTicket(user, one.id, { kind: "USER", id: ids.raiser, reason: "Yours" })), /raised by or for/, "never to the raiser");
    await refused(as("anil", (user) => actions.reassignTicket(user, one.id, { kind: "USER", id: ids.closed, reason: "Yours" })), /Choose the person again/, "nor to someone without the module");
    await refused(as("anil", (user) => actions.reassignTicket(user, one.id, { kind: "USER", id: ids.bina, reason: "Yours", expectedHandlerId: ids.bina })), /in the meantime/, "two people at once don't undo each other");
    const dueBefore = (await as("raiser", (user) => readTicketDetail(user, one.id))).solveDueAt;
    await as("anil", (user) => actions.reassignTicket(user, one.id, { kind: "USER", id: ids.colleague, reason: "He is difficult", expectedHandlerId: ids.anil }));
    equal((await as("raiser", (user) => readTicketDetail(user, one.id))).solveDueAt, dueBefore, "the deadline doesn't start again");
    const passed = async (key: string) => (await as(key, (user) => readTicketMessages(user, one.id))).items.find((message) => message.event?.event === "REASSIGNED")?.event?.reason;
    equal([await passed("colleague"), await passed("raiser")], ["He is difficult", undefined], "the reason stays with the people who handle it");
    equal((await alerts("raiser", one.id)).some((row) => row.message.includes("difficult")), false, "also in the alert");

    // ---- Waiting, resolved, reopened, closed
    await as("colleague", (user) => actions.waitForRaiser(user, one.id));
    const waiting = await as("raiser", (user) => readTicketDetail(user, one.id));
    equal([waiting.status, waiting.solveDueAt, (waiting.solveMinutesLeft ?? 0) > 400], ["WAITING_RAISER", null, true], "waiting stops the deadline");
    await setTicket(one.id, `"waitingSince" = now() - interval '2 hours'`);
    await say("raiser", one.id, "Here it is");
    const [resumed] = await q(`select status, "waitedSeconds", "solveDueAt" from "InternalTicket" where id = $1`, [one.id]);
    equal([resumed.status, resumed.waitedSeconds >= 7200, resumed.solveDueAt > new Date()], ["IN_PROGRESS", true, true], "an answer starts it again and the wait isn't counted");
    await refused(as("colleague", (user) => actions.resolveTicket(user, one.id, { note: " " })), /what was done/, "resolving needs a note");
    await as("colleague", (user) => actions.resolveTicket(user, one.id, { note: "Corrected the receipt" }));
    equal([await can("raiser", one.id, "confirm"), await can("colleague", one.id, "confirm"), await can("boss", one.id, "confirm"), await can("admin", one.id, "confirm")], [true, false, false, false], "only the raiser confirms");
    await as("raiser", (user) => actions.reopenTicket(user, one.id, { reason: "Still wrong" }));
    equal((await as("raiser", (user) => readTicketDetail(user, one.id))).handler?.name, "Kiran Colleague", "it goes back to the same person");
    await as("colleague", (user) => actions.resolveTicket(user, one.id, { note: "Again" }));
    await q(`update "User" set "isAvailableForAssignment" = false where id = $1`, [ids.colleague]);
    await as("boss", (user) => actions.reopenTicket(user, one.id, { reason: "Still not right" }));
    const third = await as("raiser", (user) => readTicketDetail(user, one.id));
    equal([["Anil", "Bina"].includes(third.handler?.name ?? ""), third.reopenCount], [true, 2], "shared out again when that person is away; their manager may reopen too");
    equal((await alerts("head", one.id)).some((row) => row.title === "A ticket was reopened 2 times"), true, "the handler's manager hears of the second reopening");
    const now = third.handler!.name.toLowerCase();
    await as(now, (user) => actions.resolveTicket(user, one.id, { note: "Fixed" }));
    await setTicket(one.id, `"closeAt" = now() - interval '1 minute'`);
    await sweepInternalTickets();
    const closed = await as("raiser", (user) => readTicketDetail(user, one.id));
    equal([closed.status, closed.closedByItself, closed.can.reopen, closed.can.followUp, closed.can.reply], ["CLOSED", true, true, false, false], "it closes by itself, can be reopened for a while, and nothing can be written");
    await refused(say("raiser", one.id, "x"), /closed/, "also not through the address");
    await setTicket(one.id, `"reopenUntil" = now() - interval '1 minute'`);
    await refused(as("raiser", (user) => actions.reopenTicket(user, one.id, { reason: "x" })), /follow-up/, "too late to reopen");
    const followUp = await raise("raiser", fees.id, { followUpOfId: one.id });
    equal((await as("raiser", (user) => readTicketDetail(user, followUp.id))).followUpOf?.code, "IT-1001", "a follow-up is linked");
    await refused(raise("outsider", fees.id, { followUpOfId: one.id }), NOT_THEIRS, "nobody follows up a ticket they can't open");

    // ---- Private
    const secret = await category("Salary", { visibility: "PRIVATE", namedUserIds: [ids.head], targets: [{ kind: "USER", targetId: ids.anil }] });
    const hidden = await raise("raiser", secret.id, { subject: "My salary slip" });
    equal(await who(hidden.id), "raiser head anil", "private: raiser, handler and the named person; no manager, team or admin");
    equal((await alerts("anil", hidden.id)).map((row) => row.message), [`IT-${hidden.number}`], "its alert gives only the number");
    equal((await as("admin", (user) => ticketFilterChoices(user))).categories.some((entry) => entry.name === "Salary"), false, "an unnamed admin doesn't learn of it from the filters");
    await refused(as("raiser", (user) => sendTicketMessage(user, hidden.id, { body: doc("Ask ", { id: ids.admin, name: "x" }), mentions: "ADD" })), /private ticket/, "nobody is added to a private ticket");
    await refused(as("raiser", (user) => actions.addTicketFollowers(user, hidden.id, { userIds: [ids.colleague] })), /can't add followers/, "nor as a follower");
    await q(`insert into "InternalTicketFollower" ("ticketId", "userId", "tenantId") values ($1,$2,$3)`, [hidden.id, ids.colleague, tenantId]);
    equal(await meets("colleague", hidden.id), "no", "even a stored follower stays out");
    const secretMessage = await say("anil", hidden.id, "Checking");
    await as("anil", (user) => editTicketMessage(user, hidden.id, secretMessage.id, { body: doc("Checking it") }));
    await refused(as("head", (user) => earlierVersions(user, hidden.id, secretMessage.id)), /FORBIDDEN/, "a named person who isn't an admin doesn't see originals");
    // Made stricter: the tickets it has go along. More open: they don't.
    const strict = async (visibility: string, named: string[] = []) => as("admin", (user) => saveTicketCategory(user, fees.id, { name: "Fee corrections", visibility, namedUserIds: named, config: fees.config, targets: fees.targets.map(({ kind, targetId, weight }) => ({ kind, targetId, weight })) }));
    await strict("PRIVATE", [ids.bina]);
    equal([await meets("admin", followUp.id), await meets("bina", followUp.id)], ["no", "yes"], "a category made private takes its tickets along");
    await strict("EVERYONE");
    equal(await meets("outsider", followUp.id), "no", "one made more open doesn't open the old ones");
    const open = await raise("raiser", fees.id);
    equal([await meets("outsider", open.id), await can("outsider", open.id, "reply"), await can("outsider", open.id, "note")], ["yes", false, false], "open to everyone: read, but follow first to write");
    await as("outsider", (user) => actions.followTicket(user, open.id));
    equal(await can("outsider", open.id, "reply"), true, "then write");
    await strict("PEOPLE");

    // ---- Approval
    const asked = await category("Refunds", { config: config({ approval: { mode: "MANAGER" }, raiserChooses: true }) });
    equal((await as("raiser", (user) => peopleToChoose(user, asked.id))).map((entry) => entry.name), ["Anil", "Bina"], "the raiser may choose from the team");
    await refused(raise("raiser", asked.id, { handlerId: ids.outsider }), /doesn't work on this category/, "and from nobody else");
    await refused(raise("raiser", fees.id, { handlerId: ids.anil }), /CRM decides/, "and only where the category allows it");
    const refund = await raise("raiser", asked.id, { handlerId: ids.bina });
    equal(await who(refund.id), "admin admin2 raiser boss", "before the yes its team doesn't see it");
    equal((await as("raiser", (user) => readTicketDetail(user, refund.id))).approval?.approvers.map((entry) => entry.name), ["Meera Boss"], "the raiser's manager is asked");
    await refused(as("raiser", (user) => actions.decideTicket(user, refund.id, { approve: true })), /approval/, "nobody approves their own");
    await refused(as("admin", (user) => actions.decideTicket(user, refund.id, { approve: true })), /approval/, "nor somebody who wasn't asked");
    await as("boss", (user) => actions.decideTicket(user, refund.id, { approve: false, reason: "Which student?" }));
    await as("raiser", (user) => sendTicketAgain(user, refund.id, { subject: "Refund for A101" }));
    await as("boss", (user) => actions.decideTicket(user, refund.id, { approve: true }));
    const approved = await as("bina", (user) => readTicketDetail(user, refund.id));
    equal([approved.status, approved.handler?.name, approved.subject], ["OPEN", "Bina", "Refund for A101"], "after the yes it goes to the person chosen");
    const forBoss = await raise("boss", asked.id);
    equal((await as("boss", (user) => readTicketDetail(user, forBoss.id))).approval?.approvers.some((entry) => entry.id === ids.boss), false, "with no manager, admins are asked");
    await as("admin", (user) => actions.changeApprovers(user, forBoss.id, { userIds: [ids.head] }));
    await refused(as("admin", (user) => actions.changeApprovers(user, forBoss.id, { userIds: [ids.boss] })), /own ticket/, "never the raiser");
    await as("head", (user) => actions.decideTicket(user, forBoss.id, { approve: true }));
    const adminOwn = await raise("admin", asked.id);
    equal((await as("admin", (user) => readTicketDetail(user, adminOwn.id))).approval?.approvers.map((entry) => entry.name), ["Asha Admin"], "an admin's own ticket goes to another admin");
    equal([await can("admin", adminOwn.id, "changeApprover"), await can("admin", adminOwn.id, "decide")], [false, false], "who can't pick or be their own approver");

    // ---- Deadlines, once a minute
    const late = await raise("raiser", fees.id);
    const lateHandler = (await as("raiser", (user) => readTicketDetail(user, late.id))).handler!.name.toLowerCase();
    await setTicket(late.id, `"openedAt" = now() - interval '7 hours 30 minutes', "solveDueAt" = now() + interval '30 minutes', "firstReplyDueAt" = now() - interval '1 minute'`);
    const count = async (key: string, title: string) => (await alerts(key, late.id)).filter((row) => row.title === title).length;
    await Promise.all([sweepInternalTickets(), sweepInternalTickets()]);
    equal([await count(lateHandler, "A ticket is due soon"), await count(lateHandler, "A first reply is late"), await count("head", "A first reply is late in your team")], [1, 1, 1], "one warning and one alert each, also with two runs at once");
    await setTicket(late.id, `"solveDueAt" = now() - interval '1 minute'`);
    await sweepInternalTickets(); await sweepInternalTickets();
    equal([await count(lateHandler, "A ticket is late"), await count("head", "A ticket is late in your team"), await count("raiser", "A ticket is late")], [1, 1, 0], "a missed deadline is told once, and not to the raiser");
    equal((await as("raiser", (user) => readTicketMessages(user, late.id))).items.some((message) => message.event?.event === "SOLVE_MISSED"), false, "nor in the raiser's chat");
    equal((await as("raiser", (user) => listTickets(user, { late: true }))).items.map((item) => item.id), [late.id], "the late filter finds it");
    await as(lateHandler, (user) => actions.setTicketPriority(user, late.id, { priority: "URGENT" }));

    // ---- Away, gone, nobody
    await q(`update "User" set "isAvailableForAssignment" = false where id = any($1::text[])`, [[ids.anil, ids.bina]]);
    const nobody = await raise("raiser", fees.id);
    equal((await as("raiser", (user) => readTicketDetail(user, nobody.id))).handler, null, "with everyone away it waits");
    equal((await alerts("bina", nobody.id)).map((row) => row.title), ["A ticket is waiting in your team"], "and the team is told");
    await sweepInternalTickets();
    equal((await q(`select count(*)::int as n from "InternalTicketMessage" where "ticketId" = $1 and body ->> 'event' = 'NOBODY_FREE'`, [nobody.id]))[0].n, 1, "said once, not every minute");
    await q(`update "User" set "isAvailableForAssignment" = true where id = $1`, [ids.bina]);
    await sweepInternalTickets();
    equal((await as("raiser", (user) => readTicketDetail(user, nobody.id))).handler?.name, "Bina", "given out when somebody is back");
    await q(`update "User" set "isAvailableForAssignment" = true where id = $1`, [ids.anil]);
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [ids.bina]);
    await sweepInternalTickets();
    equal((await as("raiser", (user) => readTicketDetail(user, nobody.id))).handler?.name, "Anil", "and given out again when its handler leaves");

    // ---- Somebody whose account was deleted no longer stands in the way of saving
    await person("gone", "Gita Gone", roles.Agent);
    const left = await category("Left behind", { visibility: "PRIVATE", targets: [{ kind: "USER", targetId: ids.gone }, { kind: "USER", targetId: ids.bina }], namedUserIds: [ids.gone, ids.head] });
    await q(`update "User" set "deletedAt" = now() where id = $1`, [ids.gone]);
    const shown = (await as("admin", (user) => readTicketSettings(user))).categories.find((entry) => entry.id === left.id)!;
    equal([shown.targets.map((entry) => entry.name), shown.named.map((entry) => entry.name)], [["Bina"], ["Hema Head"]], "a deleted person is left out of the settings");
    equal((await as("admin", (user) => saveTicketCategory(user, left.id, { name: shown.name, visibility: shown.visibility, config: shown.config, isActive: false, targets: shown.targets.map(({ name: _name, ...entry }) => entry), namedUserIds: shown.named.map((entry) => entry.id), approverIds: [] }))).isActive, false, "and the category can still be saved");
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [ids.bina]);

    // ---- Links, the lead card, and questions
    const lead = randomUUID();
    const leadObject = (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = 'lead'`, [tenantId]))[0].id;
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, email, status, "ownerId", "updatedAt") values ($1,$2,$4,'Asha Verma','+911234567890','asha@example.com','NEW',$3,now())`, [lead, tenantId, ids.raiser, leadObject]);
    const about = await category("Letters", { config: config({ leadCardFields: ["name", "phone"], questions: [{ id: "q1", label: "Student's phone", type: "TEXT", required: true, leadField: "phone" }, { id: "q2", label: "Kind", type: "CHOICE", options: ["Bonafide", "Transfer"], required: true }, { id: "q3", label: "Scan", type: "FILE" }] }), targets: [{ kind: "USER", targetId: ids.anil }] });
    equal(await as("raiser", (user) => startingAnswers(user, about.id, "LEAD", lead)), { q1: "+911234567890" }, "a question starts with the lead's detail");
    await refused(as("outsider", (user) => startingAnswers(user, about.id, "LEAD", lead)), /can't open/, "only for someone who can open the lead");
    await refused(raise("outsider", about.id, { linkType: "LEAD", linkId: lead, answers: { q1: "1", q2: "Bonafide" } }), /can't open/, "nobody links a lead they can't open");
    await refused(raise("raiser", about.id, { answers: { q1: "x", q2: "Other" } }), /marked questions/, "answers are checked");
    const scan = await as("raiser", (user) => uploadTicketFile(user, { filename: "scan.pdf", base64: Buffer.from("%PDF-1.4 demo").toString("base64") }));
    await refused(raise("outsider", about.id, { answers: { q1: "1", q2: "Bonafide", q3: [scan.id] } }), /no longer there/, "nobody attaches another's file");
    const linked = await raise("raiser", about.id, { linkType: "LEAD", linkId: lead, answers: { q1: "+911234567890", q2: "Bonafide", q3: [scan.id] } });
    const seen = await as("anil", (user) => readTicketDetail(user, linked.id));
    equal([seen.link?.canOpen, seen.link?.id, seen.link?.label, seen.leadCard], [false, "", null, [{ label: "Name", value: "Asha Verma" }, { label: "Phone", value: "+911234567890" }]], "the handler who can't open the lead sees the card only");
    equal(seen.answers.map((answer) => [answer.value, answer.files.length]), [["+911234567890", 0], ["Bonafide", 0], [null, 1]], "and the answers");
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "isActive", "updatedAt") values ($1,$2,'No phones',$3,true,now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { phone: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [ids.anil, template]);
    forget();
    const masked = await as("anil", (user) => readTicketDetail(user, linked.id));
    await say("raiser", linked.id, "Call them on +91 1234567890 please");
    const chat = JSON.stringify(await as("anil", (user) => readTicketMessages(user, linked.id)));
    equal([JSON.stringify(masked).includes("1234567890"), masked.answers[0].hidden, chat.includes("1234567890")], [false, true, false], "with phones hidden by a permission template there is none anywhere");
    equal((await as("anil", (user) => listTickets(user, { categoryId: about.id, answers: { q1: "123456" } }))).total, 0, "nor can one be found by searching the answers");
    equal((await as("admin", (user) => listTickets(user, { categoryId: about.id, answers: { q2: "Bonafide" } }))).total, 1, "a dropdown answer works as a filter");
    equal([(await as("raiser", (user) => listTickets(user, { leadId: lead }))).total, (await as("anil", (user) => listTickets(user, { leadId: lead }))).total], [1, 0], "a lead's tab lists its tickets, for people who can open the lead");
    // Merged into another lead: the ticket shows there.
    const kept = randomUUID();
    await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "updatedAt") values ($1,$2,$4,'Asha V','NEW',$3,now())`, [kept, tenantId, ids.raiser, leadObject]);
    await q(`update "Lead" set "mergedIntoId" = $2, "deletedAt" = now() where id = $1`, [lead, kept]);
    const merged = await as("raiser", (user) => listTickets(user, { leadId: kept }));
    equal([merged.total, merged.items[0]?.link?.id, merged.items[0]?.link?.label], [1, kept, "Asha V"], "after a merge it shows on the lead that was kept");

    // ---- Raised for a colleague; the raiser is also an admin or in the team
    const forKiran = await raise("raiser", fees.id, { raisedForId: ids.colleague });
    equal([await can("colleague", forKiran.id, "cancel"), await can("raiser", forKiran.id, "cancel")], [true, true], "both can act for a ticket raised for a colleague");
    const byAnil = await raise("anil", fees.id);
    equal((await as("anil", (user) => readTicketDetail(user, byAnil.id))).handler?.name, "Bina", "somebody of the team doesn't get their own ticket");
    await say("bina", byAnil.id, "He always forgets", { kind: "NOTE" });
    equal((await as("anil", (user) => readTicketMessages(user, byAnil.id))).items.some((message) => message.kind === "NOTE"), false, "and sees no team notes on it, though in the team");
    const byAdmin = await raise("admin", fees.id);
    await as("head", async () => undefined);
    const adminHandler = (await as("admin", (user) => readTicketDetail(user, byAdmin.id))).handler!.name.toLowerCase();
    await say(adminHandler, byAdmin.id, "Not again", { kind: "NOTE" });
    equal((await as("admin", (user) => readTicketMessages(user, byAdmin.id))).items.some((message) => message.kind === "NOTE"), false, "nor does an admin on their own");
    await as("raiser", (user) => actions.cancelTicket(user, forKiran.id, { reason: "Found it" }));
    equal((await as("raiser", (user) => readTicketDetail(user, forKiran.id))).status, "CANCELLED", "cancelled");

    // ---- Categories
    await refused(as("admin", (user) => deleteTicketCategory(user, fees.id)), /can't be deleted/, "a category with tickets can't be deleted");
    await refused(category("fee corrections"), /already a category/, "two can't have one name");
    equal((await as("raiser", (user) => raiseCategories(user))).some((entry) => entry.name === "Letters"), true, "the raise window lists the categories");
    const spare = await as("raiser", (user) => uploadTicketFile(user, { filename: "spare.txt", base64: Buffer.from("x").toString("base64") }));
    await refused(as("admin", (user) => removeUnsentFile(user, spare.id)), /doesn't exist/, "nobody removes another's file");
    await q(`update "InternalTicketFile" set "createdAt" = now() - interval '2 days' where id = $1`, [spare.id]);
    await sweepInternalTickets();
    equal((await q(`select id from "InternalTicketFile" where id = $1`, [spare.id])).length, 0, "a file never sent goes after a day");

    // ---- Who is told, and what they learn from it (access review, 29 Dec 2026)
    {
    const back = () => q(`update "User" set "isAvailableForAssignment" = true, status = 'ACTIVE' where "tenantId" = $1`, [tenantId]);
    await back();
    const support = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1,$2,'Support')`, [support, tenantId]);
    await q(`update "User" set "teamId" = $2 where id = any($1::text[])`, [[ids.raiser, ids.colleague], support]);
    forget();
    const plain = async (name: string, input: object = {}) => category(name, { targets: [{ kind: "USER", targetId: ids.head }], ...input });
    const direct1 = await plain("Direct");
    const passed = await raise("raiser", direct1.id);
    await q(`update "User" set "isAvailableForAssignment" = false where id = $1`, [ids.colleague]);
    await as("head", (user) => actions.reassignTicket(user, passed.id, { kind: "TEAM", id: support, reason: "They keep asking" }));
    await setTicket(passed.id, `"openedAt" = now() - interval '9 hours', "solveMinutes" = 480, "solveDueAt" = now() - interval '1 minute'`);
    await sweepInternalTickets();
    equal((await alerts("colleague", passed.id)).map((row) => row.title), ["A ticket is waiting in your team", "A ticket is late"], "the team it was assigned to is told why, and that it is late");
    equal([(await alerts("raiser", passed.id)).map((row) => row.title), JSON.stringify(await alerts("raiser", passed.id)).includes("keep asking")], [["Your ticket was assigned"], false], "the raiser isn't, though in that team");
    await back();
    const followed = await raise("raiser", direct1.id);
    await as("admin", (user) => actions.addTicketFollowers(user, followed.id, { userIds: [ids.outsider, ids.reader] }));
    const before = (await alerts("outsider", followed.id)).length;
    await q(`update "User" set "roleId" = $2 where id = $1`, [ids.outsider, roles.Closed]);
    await say("raiser", followed.id, "One more thing");
    equal([(await alerts("outsider", followed.id)).length - before, (await alerts("reader", followed.id)).at(-1)?.title], [0, "Ravi Raiser wrote in a ticket"], "a follower whose role no longer has the module isn't told; the others are");
    const heard = async (key: string) => { const found = (await alerts(key, followed.id)).map((entry) => entry.title); await q(`delete from "Notification" where "userId" = $1 and data ->> 'ticketId' = $2`, [ids[key], followed.id]); return found; };
    await as("admin", (user) => actions.reassignTicket(user, followed.id, { kind: "USER", id: ids.colleague, reason: "Please" }));
    await heard("colleague"), await heard("reader"), await heard("raiser"), await heard("outsider");
    await as("admin", (user) => actions.setTicketPriority(user, followed.id, { priority: "URGENT" })); await as("admin", (user) => actions.setTicketPriority(user, followed.id, { priority: "URGENT" }));
    equal([await heard("colleague"), await heard("reader"), await heard("raiser")], [["Demo Admin changed the priority to Urgent"], [], []], "a new priority is told once, to whoever handles it");
    await as("colleague", (user) => actions.setTicketPriority(user, followed.id, { priority: "HIGH" }));
    equal(await heard("colleague"), [], "never to the one who changed it");
    await as("colleague", (user) => actions.resolveTicket(user, followed.id, { note: "Done" }));
    await as("raiser", (user) => actions.reopenTicket(user, followed.id, { reason: "Not yet" }));
    await as("colleague", (user) => actions.resolveTicket(user, followed.id, { note: "Done now" }));
    await as("raiser", (user) => actions.confirmTicket(user, followed.id));
    equal([await heard("reader"), await heard("outsider")], [["Kiran Colleague resolved a ticket you follow", "Ravi Raiser reopened a ticket you follow", "Kiran Colleague resolved a ticket you follow", "A ticket you follow was closed"], []], "a follower hears how it ended, unless their role no longer has the module");
    equal(await heard("raiser"), ["Kiran Colleague marked your ticket resolved", "Kiran Colleague marked your ticket resolved"], "the raiser keeps their own words");
    const [byItself, dropped] = [await raise("raiser", direct1.id), await raise("raiser", direct1.id)];
    for (const ticket of [byItself, dropped]) await as("admin", (user) => actions.addTicketFollowers(user, ticket.id, { userIds: [ids.reader] }));
    await as("admin", (user) => actions.resolveTicket(user, byItself.id, { note: "Done" }));
    await setTicket(byItself.id, `"closeAt" = now() - interval '1 minute'`);
    await sweepInternalTickets();
    await as("raiser", (user) => actions.cancelTicket(user, dropped.id, { reason: "Found it" }));
    equal([(await alerts("reader", byItself.id)).at(-1)?.title, (await alerts("reader", dropped.id)).at(-1)?.title], ["A ticket you follow was closed", "Ravi Raiser cancelled a ticket you follow"], "also when it closes by itself or is cancelled");
    await q(`update "User" set "roleId" = $2 where id = $1`, [ids.outsider, roles.Agent]);
    forget();

    // ---- Leads behind other records
    const newLead = async (name: string, owner: string, more: { mergedInto?: string } = {}) => { const id = randomUUID(); await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, status, "ownerId", "mergedIntoId", "deletedAt", "updatedAt") values ($1,$2,$3,$4,'+911234567899','NEW',$5,$6,$7,now())`, [id, tenantId, leadObject, name, ids[owner], more.mergedInto ?? null, more.mergedInto ? new Date() : null]); return id; };
    const closedLead = await newLead("Closed Lead", "colleague");
    const mergedAway = await newLead("Was mine", "raiser", { mergedInto: closedLead });
    const cards = await plain("Cards", { config: config({ leadCardFields: ["name"] }) });
    await refused(raise("raiser", cards.id, { linkType: "LEAD", linkId: mergedAway }), /can't open/, "a merged lead counts as the one that was kept");
    await refused(as("raiser", (user) => startingAnswers(user, about.id, "LEAD", mergedAway)), /can't open/, "also for what the questions start with");
    const dealType = randomUUID();
    const dealObject = (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = 'opportunity'`, [tenantId]))[0]?.id ?? leadObject;
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1,$2,$3,'Course',now())`, [dealType, tenantId, dealObject]);
    const stage = randomUUID();
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", probability, "isClosed", "isWon", "updatedAt") values ($1,$2,$3,'New',1,10,false,false,now())`, [stage, tenantId, dealType]);
    const deal = async (leadId: string) => { const id = randomUUID(); await q(`insert into "Opportunity" (id, "tenantId", "objectId", title, "leadId", "opportunityTypeId", "stageId", "ownerId", "updatedAt") values ($1,$2,$3,'A course',$4,$5,$6,$7,now())`, [id, tenantId, dealObject, leadId, dealType, stage, ids.raiser]); return id; };
    const overClosed = await raise("raiser", cards.id, { linkType: "OPPORTUNITY", linkId: await deal(closedLead) });
    const overOwn = await raise("raiser", cards.id, { linkType: "OPPORTUNITY", linkId: await deal(kept) });
    const card = async (key: string, ticketId: string) => (await as(key, (user) => readTicketDetail(user, ticketId))).leadCard.map((row) => row.value);
    equal([await card("raiser", overClosed.id), await card("head", overClosed.id), await card("head", overOwn.id)], [[], [], ["Asha V"]], "the lead behind an opportunity is only shown when the raiser could open it, and never to the raiser");

    // ---- Deadlines keep the time already used
    const timed = await raise("raiser", (await plain("Timed", { config: config({ deadlines: { firstReplyMinutes: null, solveMinutes: 480, workingHours: false } }) })).id);
    await setTicket(timed.id, `"openedAt" = now() - interval '5 hours', "solveDueAt" = now() + interval '3 hours'`);
    const minutesLeft = async () => Math.round((new Date((await as("head", (user) => readTicketDetail(user, timed.id))).solveDueAt!).getTime() - Date.now()) / 60_000);
    await as("head", (user) => actions.setTicketPriority(user, timed.id, { priority: "URGENT" }));
    equal(await minutesLeft(), 15, "a higher priority leaves at least 15 minutes");
    await as("head", (user) => actions.setTicketPriority(user, timed.id, { priority: "NORMAL" }));
    equal(await minutesLeft(), 180, "and back again gives no extra time");
    await as("head", (user) => actions.waitForRaiser(user, timed.id));
    await as("head", (user) => actions.setTicketPriority(user, timed.id, { priority: "URGENT" }));
    await as("head", (user) => actions.setTicketPriority(user, timed.id, { priority: "NORMAL" }));
    await as("head", (user) => actions.carryOnTicket(user, timed.id));
    equal(await minutesLeft(), 180, "the same while it waits for the raiser");

    // ---- Many tickets nobody can take don't hold up the others
    const stuck = await plain("Stuck", { targets: [{ kind: "USER", targetId: ids.colleague }] });
    const moving = await plain("Moving", { targets: [{ kind: "USER", targetId: ids.head }] });
    await q(`update "User" set "isAvailableForAssignment" = false where id = any($1::text[])`, [[ids.colleague, ids.head]]);
    await q(`insert into "InternalTicket" (id, "tenantId", "number", "categoryId", subject, visibility, "raiserId", "openedAt", "createdAt") select gen_random_uuid()::text, $1, 50000 + n, $2, 'Waiting', 'PEOPLE', $3, now(), now() - interval '30 days' from generate_series(1, 210) n`, [tenantId, stuck.id, ids.raiser]);
    const mover = await raise("raiser", moving.id);
    await q(`update "User" set "isAvailableForAssignment" = true where id = $1`, [ids.head]);
    await sweepInternalTickets();
    equal(await handlers(mover.id), ["Hema Head"], "a team with 210 tickets and nobody there doesn't hold up another's");
    await q(`delete from "InternalTicket" where "categoryId" = $1`, [stuck.id]);
    await back();

    // ---- Changed while someone is raising; who may be chosen; assigned to one's own team
    const racing = await plain("Racing");
    await q("begin");
    await q(`update "InternalTicketCategory" set visibility = 'PRIVATE' where id = $1`, [racing.id]);
    const late1 = raise("raiser", racing.id).then(() => "raised", (error) => error.message);
    await new Promise((done) => setTimeout(done, 400));
    await q("commit");
    equal(/changed this category just now/.test(await late1), true, "a category made private at that moment gets no open ticket");
    const choosing = await plain("Choosing", { config: config({ raiserChooses: true, approval: { mode: "MANAGER" } }), targets: [{ kind: "USER", targetId: ids.head }, { kind: "USER", targetId: ids.bina }] });
    await refused(raise("raiser", choosing.id, { handlerId: ids.bina, raisedForId: ids.bina }), /doesn't work on this category/, "nobody handles a ticket raised for them");
    const again = await raise("raiser", choosing.id, { handlerId: ids.bina });
    await as("boss", (user) => actions.decideTicket(user, again.id, { approve: false, reason: "Which one?" }));
    await as("admin", (user) => saveTicketCategory(user, choosing.id, { name: "Choosing", config: config({ raiserChooses: true }), targets: choosing.targets.map(({ kind, targetId, weight }) => ({ kind, targetId, weight })) } as any));
    await as("raiser", (user) => sendTicketAgain(user, again.id, { subject: "This one" }));
    equal(await handlers(again.id), ["Bina"], "sent again without an approval, it goes to the person chosen");
    for (const [from, to] of [["Bina", "Hema Head"], ["Hema Head", "Bina"]]) {
      await as("admin", (user) => actions.reassignTicket(user, again.id, { kind: "CATEGORY", reason: `Not for ${from}` }));
      equal(await handlers(again.id), [to], "assigned to the team, it doesn't come straight back");
    }
    await q(`update "User" set "isAvailableForAssignment" = false where id = $1`, [ids.head]);
    await as("admin", (user) => actions.reassignTicket(user, again.id, { kind: "CATEGORY", reason: "Not for Bina" }));
    await sweepInternalTickets();
    equal(await handlers(again.id), [null], "nor a minute later; it waits for the colleague");
    await back();
    await sweepInternalTickets();
    equal(await handlers(again.id), ["Hema Head"], "who gets it when back");

    // ---- Roles and templates decide who still works on tickets, as when signing in
    const levels = async (level: string) => { const id = randomUUID(); await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "isActive", "updatedAt") values ($1,$2,$3,$4,true,now())`, [id, tenantId, `Tickets ${level}`, JSON.stringify({ modules: { internalTickets: level } })]); return id; };
    const [shut, opened] = [await levels("none"), await levels("write")];
    const works = async (key: string, templateId: string | null) => {
      const ticket = await raise("raiser", direct1.id);
      await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [ids[key], templateId]);
      forget();
      await setTicket(ticket.id, `"handlerId" = $2`, [ids[key]]);
      await sweepInternalTickets();
      const stays = (await q(`select "handlerId" from "InternalTicket" where id = $1`, [ticket.id]))[0].handlerId === ids[key];
      equal(stays, await as(key, (user) => listTickets(user).then(() => true, () => false)), `${key}: still its handler exactly when the module is open to them`);
      return stays;
    };
    equal([await works("admin2", shut), await works("closed", opened), await works("closed", null), await works("colleague", shut), await works("colleague", null)], [true, true, false, false, true], "an admin is never shut out, a template can open what the role closes, and close what it opens");

    // ---- Numbers typed as an answer; a question that used to start from a hidden detail
    const numbers = await plain("Numbers", { config: config({ questions: [{ id: "n1", label: "Reference", type: "NUMBER", required: true }] }), targets: [{ kind: "USER", targetId: ids.anil }] });
    const numbered = await raise("raiser", numbers.id, { answers: { n1: 1234567890 } });
    equal([JSON.stringify(await as("anil", (user) => readTicketDetail(user, numbered.id))).includes("1234567890"), (await as("anil", (user) => listTickets(user, { categoryId: numbers.id, answers: { n1: 1234567890 } }))).total, (await as("admin", (user) => listTickets(user, { categoryId: numbers.id, answers: { n1: 1234567890 } }))).total], [false, 0, 1], "a phone number typed as a number is hidden too");
    await setTicket(linked.id, `answers = answers || '{"q1":"front desk"}'::jsonb`);
    await as("admin", (user) => saveTicketCategory(user, about.id, { name: "Letters", config: { ...about.config, questions: about.config.questions.map((entry) => ({ ...entry, leadField: null })) }, targets: about.targets.map(({ kind, targetId, weight }) => ({ kind, targetId, weight })) } as any));
    equal([(await as("anil", (user) => listTickets(user, { categoryId: about.id, answers: { q1: "front" } }))).total, (await as("admin", (user) => listTickets(user, { categoryId: about.id, answers: { q1: "front" } }))).total], [0, 1], "an old answer from a hidden detail can't be found, though the question changed since");

    // ---- Text the database can't hold is refused, not a fault
    const zero = await raise("raiser", fees.id, { subject: `Zero${String.fromCharCode(0)}` }).then(() => null, (error) => ticketErrorResponse(error, "x").status);
    equal(zero, 400, "a zero character is refused");
    await raise("raiser", fees.id, { body: { type: "doc", content: 5 } }).then(() => { throw new Error("raised"); }, (error) => equal(error.message, "Write what you need.", "a message that isn't a list of lines counts as empty"));

    // ---- The second review: each was a real fault once
    {
      const holds = async (ticketId: string) => (await q(`select "handlerId" from "InternalTicket" where id = $1`, [ticketId]))[0].handlerId as string | null;
      const read = (key: string, ticketId: string) => as(key, (user) => readTicketDetail(user, ticketId));
      const chatOf = async (key: string, ticketId: string) => JSON.stringify((await as(key, (user) => readTicketMessages(user, ticketId))).items);

      // Whoever raised it never becomes its handler later on, so what was noted about them stays with the team.
      const pair = await plain("Pair", { targets: [{ kind: "USER", targetId: ids.raiser }, { kind: "USER", targetId: ids.head }] });
      const own = await raise("raiser", pair.id);
      await say("head", own.id, "Look into Ravi first", { kind: "NOTE" });
      await q(`update "User" set status = 'INACTIVE' where id = $1`, [ids.head]);
      await sweepInternalTickets();
      equal([await holds(own.id), (await chatOf("raiser", own.id)).includes("Look into")], [null, false], "its handler left: it waits, and the raiser reads no team note");
      equal((await alerts("admin2", own.id)).map((alert) => alert.title), ["A ticket is waiting in your team"], "an admin hears that nobody else is in the team");
      await back();
      const alone = await raise("raiser", (await plain("Alone", { targets: [{ kind: "USER", targetId: ids.raiser }] })).id);
      equal(await holds(alone.id), ids.raiser, "somebody who is the whole team keeps a ticket they raise");

      // Numbers: the handler's own words, and a ticket two people wrote.
      await as("admin", (user) => saveTicketCategory(user, pair.id, { name: "Pair", config: pair.config, targets: [{ kind: "USER", targetId: ids.head, weight: 1 }] } as any));
      const byHidden = await raise("anil", pair.id);
      await as("head", (user) => actions.resolveTicket(user, byHidden.id, { note: "Called them on 1234567890" }));
      equal([(await read("anil", byHidden.id)).resolution?.note, (await read("head", byHidden.id)).resolution?.note], ["Called them on [number hidden]", "Called them on 1234567890"], "a raiser who may not see numbers doesn't see one in what was done");
      const both = await plain("Both", { config: config({ approval: { mode: "PEOPLE" }, questions: [{ id: "p", label: "Phone", type: "TEXT", required: true, leadField: "phone" }, { id: "w", label: "Other", type: "TEXT" }, { id: "n", label: "Number", type: "NUMBER" }] }), approverIds: [ids.boss] });
      const refuse = (ticketId: string) => as("boss", (user) => actions.decideTicket(user, ticketId, { approve: false, reason: "Say more" }));
      const storedAs = async (ticketId: string) => { const [row] = await q(`select subject, answers from "InternalTicket" where id = $1`, [ticketId]); return [row.subject, row.answers]; };
      const written = { p: "1234567890", w: "or 1234567891", n: 1234567892 };
      const forAnil = await raise("raiser", both.id, { raisedForId: ids.anil, subject: "Call 1234567890", answers: written });
      await refuse(forAnil.id);
      const shown = await read("anil", forAnil.id);
      equal(shown.answers.map((answer) => [answer.hidden, answer.value]), [[true, null], [false, "or [number hidden]"], [false, "[number hidden]"]], "the colleague it is for sees no number in it");
      await as("anil", (user) => sendTicketAgain(user, forAnil.id, { subject: `${shown.subject} today`, answers: Object.fromEntries(shown.answers.map((answer) => [answer.questionId, answer.value])) }));
      equal(await storedAs(forAnil.id), ["Call 1234567890 today", written], "sent again by them, the numbers they can't see stay as they were");
      equal([(await read("anil", forAnil.id)).subject, (await read("raiser", forAnil.id)).subject], ["Call [number hidden] today", "Call 1234567890 today"], "and stay hidden from them");
      const byAnil2 = await raise("anil", both.id, { raisedForId: ids.raiser, subject: "Mine", answers: { p: "x", w: "y" } });
      await refuse(byAnil2.id);
      await as("raiser", (user) => sendTicketAgain(user, byAnil2.id, { subject: "Call 1234567890", answers: { p: "1234567890", w: "y" } }));
      const theirs = await read("anil", byAnil2.id);
      equal([theirs.subject, theirs.answers[0].value, (await as("anil", (user) => listTickets(user, { q: `IT-${theirs.number}` }))).items[0].subject], ["Call [number hidden]", null, "Call [number hidden]"], "what a colleague wrote into one's own ticket isn't one's own words");
      const bold = await raise("raiser", (await plain("Bold", { targets: [{ kind: "USER", targetId: ids.anil }] })).id, { body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "on 12345" }, { type: "text", text: "67890", marks: [{ type: "bold" }] }] }] } });
      equal([/67890|12345/.test(await chatOf("anil", bold.id)), (await chatOf("raiser", bold.id)).includes("67890")], [false, true], "a number half in bold is hidden too");

      // Many people waiting where nobody is there.
      const dead = await plain("Dead"), lively = await plain("Lively", { targets: [{ kind: "USER", targetId: ids.bina }] });
      await q(`update "User" set "isAvailableForAssignment" = false where id = any($1::text[])`, [[ids.head, ids.bina]]);
      await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, "updatedAt") select 'many-' || n || $1, $1, $2, 'many' || n || '.' || $1 || '@smoke.invalid', 'Many ' || n, 'x', now() from generate_series(1, 210) n`, [tenantId, roles.Agent]);
      await q(`insert into "InternalTicket" (id, "tenantId", "number", "categoryId", subject, visibility, "raiserId", "openedAt", "createdAt") select gen_random_uuid()::text, $1, 60000 + n, $2, 'Waiting', 'PEOPLE', 'many-' || n || $1, now(), now() - interval '30 days' from generate_series(1, 210) n`, [tenantId, dead.id]);
      const live = await raise("raiser", lively.id);
      await q(`update "User" set "isAvailableForAssignment" = true where id = $1`, [ids.bina]);
      await sweepInternalTickets();
      equal(await holds(live.id), ids.bina, "210 people waiting where nobody is there don't hold up another team");
      await q(`delete from "InternalTicket" where "categoryId" = $1`, [dead.id]);
      await back();

      // Everyone asked to approve a private ticket has left.
      const secret = await plain("Secret", { visibility: "PRIVATE", namedUserIds: [ids.reader], approverIds: [ids.boss], config: config({ approval: { mode: "PEOPLE" } }) });
      const unnamed = await plain("Secret too", { visibility: "PRIVATE", approverIds: [ids.boss], config: config({ approval: { mode: "PEOPLE" } }) });
      const [asked1, asked2] = [await raise("raiser", secret.id), await raise("raiser", unnamed.id)];
      await q(`update "User" set status = 'INACTIVE' where id = $1`, [ids.boss]);
      for (const ticket of [asked1, asked2]) await setTicket(ticket.id, `"approvalAskedAt" = now() - interval '3 days'`);
      await sweepInternalTickets();
      const titles = async (key: string, ticketId: string) => (await alerts(key, ticketId)).map((alert) => alert.title);
      equal([await titles("reader", asked1.id), await titles("raiser", asked1.id), await titles("raiser", asked2.id), await titles("admin2", asked2.id)],
        [["Nobody is left to approve a ticket. Choose someone"], [], ["Nobody can approve your ticket right now. Ask an admin"], []], "the named people hear it, else the raiser, never an admin who isn't named");
      await back();

      // Waiting for the raiser stops the first reply's time as well.
      const pausing = await raise("raiser", (await plain("Pausing", { config: config({ deadlines: { firstReplyMinutes: 60, solveMinutes: 600, workingHours: false } }) })).id);
      await as("head", (user) => actions.waitForRaiser(user, pausing.id));
      equal((await read("head", pausing.id)).firstReplyDueAt, null, "no first reply is due while it waits for the raiser");
      await setTicket(pausing.id, `"firstReplyDueAt" = now() - interval '1 hour', "waitingSince" = now() - interval '100 minutes'`);
      await say("raiser", pausing.id, "Here it is");
      await sweepInternalTickets();
      const [resumed] = await q(`select "firstReplyMissedAt" as missed, round(extract(epoch from "firstReplyDueAt" - now()) / 60)::int as left from "InternalTicket" where id = $1`, [pausing.id]);
      equal(resumed, { missed: null, left: 40 }, "the 40 minutes that were left start again with the answer");

      // "Still wrong" after "resolved": the three days start again.
      await as("head", (user) => actions.resolveTicket(user, pausing.id, { note: "Done" }));
      await setTicket(pausing.id, `"closeAt" = now() + interval '1 minute'`);
      await say("head", pausing.id, "Tell me if not");
      const closesIn = async () => Math.round((new Date((await read("head", pausing.id)).resolution!.closesAt!).getTime() - Date.now()) / 3_600_000);
      equal(await closesIn(), 0, "the handler's own message changes nothing");
      await say("raiser", pausing.id, "It is still wrong");
      equal(await closesIn(), 72, "the raiser's starts the days until it closes again");

      // The number on the menu: found through the mention, gone with it, and nothing for people it isn't about.
      const unread = async (key: string) => (await as(key, (user) => ticketSummary(user))).unread;
      const openTo = await raise("raiser", (await plain("Open to all", { visibility: "EVERYONE" })).id);
      const before = await unread("outsider");
      await say("raiser", openTo.id, "Anyone?");
      equal(await unread("outsider"), before, "a ticket that isn't about them doesn't count");
      const mention = await as("raiser", (user) => sendTicketMessage(user, openTo.id, { body: doc("Maybe ", { id: ids.outsider, name: "Omar Outsider" }) }));
      equal([await unread("outsider"), (await as("outsider", (user) => listTickets(user, { unread: true }))).items.some((item) => item.id === openTo.id)], [before + 1, true], "a mention does");
      await as("raiser", (user) => deleteTicketMessage(user, openTo.id, mention.id));
      equal(await unread("outsider"), before, "until it is deleted");

      // A category made private while people take its tickets.
      const rush = await plain("Rush", { config: config({ sharing: { method: "NONE" } }), targets: ["head", "anil", "bina"].map((key) => ({ kind: "USER", targetId: ids[key] })) });
      const waiting = [await raise("raiser", rush.id), await raise("raiser", rush.id), await raise("raiser", rush.id)];
      const done = await Promise.allSettled([
        as("admin", (user) => saveTicketCategory(user, rush.id, { name: "Rush", visibility: "PRIVATE", namedUserIds: [ids.head, ids.anil, ids.bina], config: rush.config, targets: rush.targets.map(({ kind, targetId, weight }) => ({ kind, targetId, weight })) } as any)),
        ...["head", "anil", "bina"].map((key, index) => as(key, (user) => actions.takeTicket(user, waiting[index].id, {}))),
      ]);
      equal(done.filter((entry) => entry.status === "rejected" && (entry.reason as { code?: string }).code).map((entry) => String((entry as PromiseRejectedResult).reason.message)), [], "nobody's change is lost to a lock");

      // Odd input.
      const half = String.fromCharCode(0xd83d);
      equal((await as("raiser", (user) => listTickets(user, { page: 1e300 }))).items, [], "a page far past the end is empty");
      const cut = await raise("raiser", pair.id, { subject: `Cut${half}` });
      await as("raiser", (user) => actions.cancelTicket(user, cut.id, { reason: `No${half}` }));
      equal([(await read("raiser", cut.id)).subject, (await chatOf("raiser", cut.id)).includes('"reason":"No"')], ["Cut", true], "half of an emoji is left out");
    }
    }

    // ---- Module off
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'INTERNAL_TICKETS'`, [tenantId]);
    await refused(as("admin", (user) => listTickets(user)), /MODULE_DISABLED/, "with the module off nothing opens");
    console.log(`internal-tickets-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    stored.push(...(await q(`select "storageKey" from "FileObject" where "tenantId" = any($1::text[])`, [[tenantId, other.tenantId]])).map((row) => row.storageKey));
    for (const key of stored) await deletePrivateFile(key).catch(() => undefined);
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
