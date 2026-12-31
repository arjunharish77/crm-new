/**
 * Local-only real-database check of the WhatsApp inbox page (owner decision W10, 25 Dec 2026):
 *   - the lists and their counts for a counsellor (own records), a manager with a team, a person whose
 *     reports' leads they see, a workspace admin, someone who sees everything but may only read, and
 *     the admin of another workspace, who sees nothing;
 *   - "waiting for a reply": who is in it, oldest first, since the first message nobody answered; only a
 *     person's reply is an answer (an automation's message leaves the chat waiting), and a reply that fails,
 *     at once or by a later status from Meta, puts the chat back with its original waiting time;
 *   - whether the owner has read the customer's last message; the owner, team and number filters; search;
 *     a hidden phone number and a hidden owner;
 *   - paging without overlap, also for chats at the very same instant;
 *   - assigning a chat: the lead's owner changes through the normal owner change (an optional reason, history,
 *     the approval rule, the limit), and who may not;
 *   - a chat from an unknown number becomes a lead through what the Create lead form sends: a compulsory
 *     field is held, the server fills in the chat's number (also for a person who may not see numbers);
 *   - the lists stay quick with tens of thousands of chats (the query plans are printed).
 * Temporary workspaces, removed afterwards. Run on a DISPOSABLE cluster, once as is and once with
 * ENFORCE_TENANT_RLS=true and a restricted TENANT_DATABASE_URL.
 *   tsx scripts/whatsapp-inbox-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { approvePrivilegedActionRequest } from "../src/lib/server/privileged-actions";
import { getChat, listChats, markChatRead, unreadChats } from "../src/lib/server/whatsapp/conversations";
import { addLeadFromChat, assignChat, chatAssignment, inboxCounts, inboxOptions, listInbox } from "../src/lib/server/whatsapp/inbox";
import { sealSecretJson } from "../src/lib/server/secret-encryption";
import { credentialRef } from "../src/lib/server/secret-locations";
import { inWorkspace } from "../src/lib/server/whatsapp/access";
import { processWebhookEvents, receiveWebhook } from "../src/lib/server/whatsapp/inbound";
import { dispatchMessage, sendChatMessage, storeMessage } from "../src/lib/server/whatsapp/messages";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { loadConversation } from "../src/lib/server/whatsapp/store";
import { syncWaiting, syncWaitingForWorkspace } from "../src/lib/server/whatsapp/waiting";
import { INBOX_VIEWS, waitingSince, type InboxChat, type InboxView } from "../src/lib/whatsapp/inbox";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const VOLUME = Number(process.env.WHATSAPP_INBOX_VOLUME ?? 30000);

// Children before parents, without a hand-kept list: pass over every workspace table until nothing is left.
async function removeWorkspaces(q: (sql: string, args?: unknown[]) => Promise<any[]>, ids: string[]) {
  const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name);
  for (let pass = 0; pass < 6; pass++) {
    for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [ids]).catch(() => undefined);
    if (await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).then(() => true, () => false)) return;
  }
  console.warn("cleanup: the temporary workspaces were not fully removed");
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) {
    assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    if (process.env.GITHUB_ACTIONS !== "true") assert.notEqual(new URL(url).port || "5432", "5432", "A disposable cluster on its own port is required");
  }
  const q = async (sql: string, args: unknown[] = []) => (await getPool().query(sql, args)).rows as any[];
  // Bulk rows and the clean-up use a connection of their own, without the app pool's 30-second limit for one statement.
  const { Pool } = require("pg");
  const bulkPool = new Pool({ connectionString: d.directDatabaseUrl(), max: 1 });
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refused = async (run: () => Promise<unknown>, code: string, label: string) => {
    const error = await run().then(() => null, (caught) => caught);
    equal(error?.code ?? error?.message ?? "NO ERROR", code, label);
  };

  const tenantId = randomUUID(), otherTenantId = randomUUID(), volumeTenantId = randomUUID();
  const tenants = [tenantId, otherTenantId, volumeTenantId];
  // Digits only, unique per run: two modes can run side by side on one database.
  const n = String(Date.now()).slice(-7) + String(process.pid % 1000).padStart(3, "0");
  // No message leaves this machine: sending stops at a stand-in for Meta, which takes a message or refuses it.
  // Made here, not written down: nothing in this file has the shape of a real key.
  const TOKEN = "stand-in access token for the inbox smoke".replace(/ /g, "-"), APP_SECRET = "stand-in app secret for the inbox smoke".replace(/ /g, "-");
  let metaAnswer: "TAKEN" | "REFUSED" = "TAKEN";
  let metaCounter = 0;
  setMetaHttpForTests(async (url, init) => {
    if (!new URL(url).pathname.endsWith("/messages")) throw new Error("no such call in this check");
    const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) });
    return metaAnswer === "TAKEN" ? reply(200, { messages: [{ id: `wamid.inbox.${n}.${++metaCounter}` }], contacts: [{ input: JSON.parse(init.body as string).to }] }) : reply(400, { error: { code: 131026, message: "Message undeliverable" } });
  });

  try {
    // ---- Workspaces, teams, people ----------------------------------------------------------------------
    const objects: Record<string, string> = {};
    const numbers: Record<string, string[]> = {};
    const connections: Record<string, { id: string; accountId: string; phoneIds: string[] }> = {};
    for (const [id, name] of [[tenantId, "Inbox smoke"], [otherTenantId, "Inbox smoke other"], [volumeTenantId, "Inbox smoke volume"]]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, name]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
      for (const object of ["lead", "opportunity", "activity"]) {
        const objectId = randomUUID();
        if (object === "lead") objects[id] = objectId;
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objectId, id, object]);
      }
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_WHATSAPP', 'ENABLED')`, [randomUUID(), id]);
      // Two of our numbers on one connected account, with the stand-in's token and app secret stored as the app stores them.
      const connectionId = randomUUID();
      connections[id] = { id: connectionId, accountId: `acct-${n}-${id.slice(0, 8)}`, phoneIds: [] };
      await q(`insert into public."WhatsAppConnection" (id, "tenantId", provider, name, "accountId", secrets) values ($1, $2, 'META', 'Main account', $3, $4)`,
        [connectionId, id, connections[id].accountId, JSON.stringify(sealSecretJson({ accessToken: TOKEN, appSecret: APP_SECRET, verifyToken: "none" }, { tenantId: id, purpose: "whatsapp.connection", ref: credentialRef("whatsapp.connection", connectionId) }))]);
      numbers[id] = [randomUUID(), randomUUID()];
      for (const [index, numberId] of numbers[id].entries()) {
        connections[id].phoneIds.push(`num-${n}-${numberId.slice(0, 8)}`);
        await q(`insert into public."WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone", "verifiedName", "isDefault") values ($1, $2, $3, $4, $5, $6, $7)`,
          [numberId, id, connectionId, connections[id].phoneIds[index], `+91 80311 2804${index}`, `Smoke School ${index + 1}`, index === 0]);
      }
    }
    const [N1, N2] = numbers[tenantId];
    const team = async (tenant: string, name: string) => {
      const id = randomUUID();
      await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, $3)`, [id, tenant, name]);
      return id;
    };
    const teamA = await team(tenantId, "Admissions"), teamB = await team(tenantId, "Renewals");
    const role = async (tenant: string, name: string, permissions: Record<string, unknown>) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, name, permissions]);
      return { id, permissions };
    };
    let order = 0;
    const person = async (tenant: string, name: string, of: { id: string; permissions: any }, more: { admin?: boolean; teamId?: string; managerId?: string; status?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "teamId", "managerId", "createdAt", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, $7, $8, now() - make_interval(mins => $9), now())`,
        [id, tenant, `inbox.${id.slice(0, 8)}@smoke.invalid`, name, of.id, more.status ?? "ACTIVE", more.teamId ?? null, more.managerId ?? null, 100 - ++order]);
      return { id, name, tenantId: tenant, teamId: more.teamId ?? null, isTenantAdmin: more.admin === true, isPlatformAdmin: false, role: { permissions: of.permissions } } as any;
    };
    const adminRole = await role(tenantId, "Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const managerRole = await role(tenantId, "Manager", { recordAccess: "TEAM", modules: { leads: "write" } });
    const agentRole = await role(tenantId, "Agent", { recordAccess: "OWN", modules: { leads: "write" } });
    const maskedRole = await role(tenantId, "Masked", { recordAccess: "OWN", modules: { leads: "write" }, fieldPermissions: { leads: { phone: "hidden" } } });
    const readerRole = await role(tenantId, "Reader", { recordAccess: "ALL", modules: { leads: "read", opportunities: "read" } });
    const lockedRole = await role(tenantId, "Owner locked", { recordAccess: "OWN", modules: { leads: "write" }, fieldPermissions: { leads: { ownerId: "readonly" } } });
    const blindRole = await role(tenantId, "Owner hidden", { recordAccess: "TEAM", modules: { leads: "write" }, fieldPermissions: { leads: { ownerId: "hidden" } } });
    const admin = await person(tenantId, "Asha Admin", adminRole, { admin: true });
    const meera = await person(tenantId, "Meera Manager", managerRole, { teamId: teamA });
    const nikhil = await person(tenantId, "Nikhil Owner", agentRole, { teamId: teamA });
    const ravi = await person(tenantId, "Ravi Other", agentRole, { teamId: teamA });
    const hari = await person(tenantId, "Hari Head", agentRole);
    const bina = await person(tenantId, "Bina Reports", agentRole, { teamId: teamB, managerId: hari.id });
    const mina = await person(tenantId, "Mina Masked", maskedRole, { teamId: teamB });
    const reena = await person(tenantId, "Reena Reader", readerRole, { teamId: teamB });
    const lokesh = await person(tenantId, "Lokesh Locked", lockedRole, { teamId: teamA });
    const hema = await person(tenantId, "Hema Blind", blindRole, { teamId: teamA });
    const ivan = await person(tenantId, "Ivan Inactive", agentRole, { status: "INACTIVE" });
    const otherAdmin = await person(otherTenantId, "Omar Other", await role(otherTenantId, "Admin", { recordAccess: "ALL", modules: { admin: "full" } }), { admin: true });
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, run);

    // ---- Leads and their chats ----------------------------------------------------------------------------
    // Far apart for neighbouring process ids, so side-by-side runs never share a customer.
    let national = 7000000000 + ((process.pid % 8999) * 100_000) + (Date.now() % 90_000);
    const lead = async (name: string, ownerId: string | null, phone = `+91${++national}`) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, '91', $6, $7, now())`,
        [id, tenantId, objects[tenantId], name, phone, phone.slice(3), ownerId]);
      return { id, phone, name };
    };
    // A message as receiving and sending store it: the customer's message sets the reply time and, a moment
    // later, "arrived" (on the chat and on the message itself); ours only moves the chat's last-message time.
    // Then whether the customer waits is worked out by the app's own function. `agoSeconds` may carry fractions.
    type Step = ["IN" | "OUT", number];
    const plainClient = { query: (sql: string, args?: unknown[]) => getPool().query(sql, args as any[]) } as any;
    const say = async (chatId: string, [direction, agoSeconds]: Step, ours: { source?: string; status?: string } = {}) => {
      const at = `now() - make_interval(secs => $3::double precision)`;
      await q(`insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, status, source, "occurredAt", "createdAt") values ($1, $2, $4, $5, 'TEXT', $6, $7, $8, ${at}, ${at} + interval '400 milliseconds')`,
        [randomUUID(), tenantId, agoSeconds, chatId, direction, direction === "IN" ? "A question" : "An answer", direction === "IN" ? "RECEIVED" : ours.status ?? "SENT", direction === "IN" ? "CUSTOMER" : ours.source ?? "USER"]);
      await q(direction === "IN"
        ? `update public."WhatsAppConversation" set "lastInboundAt" = greatest("lastInboundAt", ${at}), "lastReceivedAt" = ${at} + interval '400 milliseconds', "lastMessageAt" = greatest("lastMessageAt", ${at}) where id = $1 and "tenantId" = $2`
        : `update public."WhatsAppConversation" set "lastMessageAt" = greatest("lastMessageAt", ${at}) where id = $1 and "tenantId" = $2`, [chatId, tenantId, agoSeconds]);
      await syncWaiting(plainClient, tenantId, chatId);
    };
    const chat = async (of: { id: string; phone: string } | null, steps: Array<["IN" | "OUT", number]>, more: { numberId?: string; name?: string; phone?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into public."WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "contactName", "leadId") values ($1, $2, $3, $4, $5, $6)`,
        [id, tenantId, more.numberId ?? N1, more.phone ?? of?.phone ?? `+91${++national}`, more.name ?? null, of?.id ?? null]);
      // Minutes ago, oldest first.
      for (const [direction, minutes] of steps) await say(id, [direction, minutes * 60]);
      return id;
    };
    const anil = await lead("Anil Kumar", nikhil.id), bhavna = await lead("Bhavna Shah", nikhil.id), chirag = await lead("Chirag Mehta", nikhil.id);
    const divya = await lead("Divya Nair", ravi.id), esha = await lead("Esha Roy", ravi.id);
    const farhan = await lead("Farhan Ali", bina.id), gita = await lead("Gita Das", bina.id), sunil = await lead("Shared Sunil", bina.id);
    const harsh = await lead("Harsh Jain", mina.id), indu = await lead("Indu Pal", admin.id), omkar = await lead("Ownerless Omkar", null), lata = await lead("Lata Sen", lokesh.id), ivy = await lead("Ivy Left-behind", ivan.id);
    await q(`insert into "RecordShare" (id, "tenantId", "recordType", "recordId", "sharedUserIds") values ($1, $2, 'LEAD', $3, $4)`, [randomUUID(), tenantId, sunil.id, [ravi.id]]);
    const n1 = await chat(anil, [["IN", 300], ["OUT", 290], ["IN", 120], ["IN", 30]]);   // waiting since 120 minutes ago, not 30
    const n2 = await chat(bhavna, [["IN", 200], ["OUT", 100]]);                           // answered
    const n3 = await chat(chirag, [["OUT", 50]], { numberId: N2 });                       // we wrote; they never have
    const r1 = await chat(divya, [["IN", 500]]);
    const r2 = await chat(esha, [["IN", 80], ["OUT", 70], ["IN", 60]]);
    const b1 = await chat(farhan, [["IN", 20]]);
    const b2 = await chat(gita, [["IN", 40], ["OUT", 10]]);
    const s1 = await chat(sunil, [["IN", 12], ["OUT", 5]]);
    const m1 = await chat(harsh, [["IN", 15]]);
    const a1 = await chat(indu, [["IN", 400], ["OUT", 399]]);
    const o1 = await chat(omkar, [["IN", 45]]);
    const l1 = await chat(lata, [["IN", 25]]);
    const i1 = await chat(ivy, [["IN", 55]]);                                               // its owner no longer works here
    const u1 = await chat(null, [["IN", 35]], { name: "Unknown Uma" });
    const u2 = await chat(null, [["IN", 600]], { name: "Unknown Umesh" });
    const names: Record<string, string> = { [n1]: "n1", [n2]: "n2", [n3]: "n3", [r1]: "r1", [r2]: "r2", [b1]: "b1", [b2]: "b2", [s1]: "s1", [m1]: "m1", [a1]: "a1", [o1]: "o1", [l1]: "l1", [i1]: "i1", [u1]: "u1", [u2]: "u2" };
    const short = (chats: Array<{ id: string }>) => chats.map((row) => names[row.id] ?? row.id).join(" ");

    // Every page of a list, a few rows at a time: nothing twice, nothing missing, the same order as in one go.
    const all = async (user: any, filter: Record<string, unknown>, pageSize = 2): Promise<InboxChat[]> => {
      const rows: InboxChat[] = [];
      let after: string | null = null;
      for (let page = 0; page < 500; page++) {
        const result = await as(user, () => listInbox(user, { ...filter, limit: String(pageSize), ...(after ? { after } : {}) }));
        rows.push(...result.chats);
        assert.equal(result.hasMore, result.next !== null, "a page says where the next one starts");
        if (!result.next) break;
        after = result.next;
      }
      assert.equal(new Set(rows.map((row) => row.id)).size, rows.length, `no chat twice (${JSON.stringify(filter)})`);
      const whole = await as(user, () => listInbox(user, { ...filter, limit: "200" }));
      assert.deepEqual(rows.map((row) => row.id), whole.chats.map((row) => row.id), `paging gives the same list as one request (${JSON.stringify(filter)})`);
      return rows;
    };
    // What a person sees in each list, and that the count beside the list says the same.
    const lists = async (user: any, expected: Partial<Record<InboxView, string>>, label: string) => {
      const counts = await as(user, () => inboxCounts(user, {}));
      for (const view of INBOX_VIEWS) {
        if (!(view in expected)) continue;
        const rows = await all(user, { view });
        equal(short(rows), expected[view], `${label}: ${view}`);
        if (counts[view] !== null) equal(counts[view], rows.length, `${label}: the ${view} count is its list's length`);
      }
      return counts;
    };

    // ---- Who sees what ----------------------------------------------------------------------------------
    let options = await as(nikhil, () => inboxOptions(nikhil));
    equal([options.views, options.defaultView, options.canSend, options.canAssign, options.canAddLead], [["MINE", "WAITING", "UNREAD"], "MINE", true, true, true], "a counsellor gets their own chats, and no team list");
    let counts = await lists(nikhil, { MINE: "n1 n3 n2", WAITING: "n1", UNREAD: "n1 n2", TEAM: "", UNKNOWN: "", ALL: "n1 n3 n2" }, "counsellor");
    equal([counts.UNKNOWN, counts.ALL], [null, null], "no counts for lists a counsellor doesn't get");
    equal(options.owners.map((owner) => owner.name), ["Nikhil Owner"], "the owner filter offers only people whose chats they may open");

    options = await as(ravi, () => inboxOptions(ravi));
    equal(options.views, ["MINE", "TEAM", "WAITING", "UNREAD"], "a lead shared with a counsellor gives them the second list");
    await lists(ravi, { MINE: "r2 r1", TEAM: "s1", WAITING: "r1 r2" }, "counsellor with a shared lead");

    options = await as(meera, () => inboxOptions(meera));
    equal([options.views, options.defaultView], [["MINE", "TEAM", "WAITING", "UNREAD"], "MINE"], "a manager gets My team");
    await lists(meera, { MINE: "", TEAM: "l1 n1 n3 r2 n2 r1", WAITING: "r1 n1 r2 l1", UNREAD: "" }, "manager");
    equal(options.owners.map((owner) => owner.name), ["Lokesh Locked", "Nikhil Owner", "Ravi Other"], "the manager's owner filter: the team's owners");
    equal(options.teams.map((item) => item.name), ["Admissions"], "and its team");

    options = await as(hari, () => inboxOptions(hari));
    equal(options.views, ["MINE", "TEAM", "WAITING", "UNREAD"], "someone with own-records access and people below them gets My team");
    await lists(hari, { MINE: "", TEAM: "s1 b2 b1", WAITING: "b1" }, "reporting line");

    options = await as(admin, () => inboxOptions(admin));
    equal([options.views, options.defaultView], [["MINE", "WAITING", "UNREAD", "UNKNOWN", "ALL"], "ALL"], "an admin opens on All; with no team of their own there is no My team");
    counts = await lists(admin, { MINE: "u1 o1 i1 a1 u2", WAITING: "u2 r1 n1 r2 i1 o1 u1 l1 b1 m1", UNREAD: "u1 o1 i1 a1 u2", UNKNOWN: "u1 u2", ALL: "s1 b2 m1 b1 l1 n1 u1 o1 n3 i1 r2 n2 a1 r1 u2" }, "admin");
    equal(counts.TEAM, 0, "an admin without a team has nobody in My team");
    equal([options.numbers.map((number) => number.id), options.sendFrom.map((number) => number.id)], [[N1, N2], [N1, N2]], "both of our numbers, the default first");

    options = await as(reena, () => inboxOptions(reena));
    equal([options.views, options.defaultView, options.canSend, options.canAssign, options.canAddLead], [["MINE", "TEAM", "WAITING", "UNREAD", "UNKNOWN", "ALL"], "MINE", false, false, false], "someone who sees everything but may only read");
    await lists(reena, { MINE: "", TEAM: "s1 b2 m1 b1", UNKNOWN: "u1 u2" }, "read-only, sees everything");
    equal((await all(reena, { view: "ALL" })).length, 15, "and every chat under All");

    options = await as(otherAdmin, () => inboxOptions(otherAdmin));
    equal([options.owners, options.teams, options.numbers.length], [[], [], 2], "another workspace: its own numbers, nobody else's people");
    counts = await lists(otherAdmin, { MINE: "", WAITING: "", UNREAD: "", UNKNOWN: "", ALL: "" }, "another workspace");
    equal(Object.values(counts), [0, 0, 0, 0, 0, 0], "another workspace counts nothing");
    for (const view of INBOX_VIEWS) for (const filter of [{ owner: nikhil.id }, { team: teamA }, { number: N1 }, { search: "Anil" }]) {
      assert.equal((await as(otherAdmin, () => listInbox(otherAdmin, { view, ...filter }))).chats.length, 0, "another workspace finds nothing with this workspace's ids");
    }
    checks++;

    // ---- Waiting for a reply ------------------------------------------------------------------------------
    const adminAll = await all(admin, { view: "ALL" }, 5);
    // The chat's stored value against the rule as the page's code states it, worked out from the chat's messages.
    const byRule = async () => {
      const messages = await q(`select "conversationId", direction, source, status, "occurredAt", case when direction = 'IN' then "createdAt" end as "arrivedAt" from public."WhatsAppMessage" where "tenantId" = $1`, [tenantId]);
      const rows = await q(`select id, "waitingSince" from public."WhatsAppConversation" where "tenantId" = $1 and exists (select 1 from public."WhatsAppMessage" m where m."conversationId" = "WhatsAppConversation".id)`, [tenantId]);
      return rows.filter((row) => (row.waitingSince?.getTime() ?? null) !== (waitingSince(messages.filter((message) => message.conversationId === row.id))?.getTime() ?? null)).map((row) => names[row.id] ?? row.id);
    };
    equal(await byRule(), [], "the database's rule for waiting is the one the page's code states");
    equal(adminAll.filter((row) => row.waitingSince !== null).length, (await as(admin, () => inboxCounts(admin, {}))).WAITING, "and a row says it waits exactly when it is in the Waiting list");
    const minutesWaited = (row: InboxChat) => Math.round((Date.now() - new Date(row.waitingSince!).getTime()) / 60_000);
    const byName = (rows: InboxChat[]) => Object.fromEntries(rows.map((row) => [names[row.id], row]));
    let seen = byName(adminAll);
    // A minute or two may pass while the check runs.
    const about = (row: InboxChat, minutes: number) => { const waited = minutesWaited(row); return waited >= minutes && waited <= minutes + 3 ? minutes : waited; };
    equal([about(seen.n1, 120), about(seen.r2, 60), about(seen.r1, 500), seen.n2.waitingSince, seen.n3.waitingSince], [120, 60, 500, null, null], "waiting counts from the first message nobody answered");
    const waitingOrder = (await all(admin, { view: "WAITING" }, 4)).map((row) => new Date(row.waitingSince!).getTime());
    ok(waitingOrder.every((at, index) => index === 0 || at >= waitingOrder[index - 1]), "the customer who has waited longest comes first");

    // ---- What a manager sees about the team's chats ------------------------------------------------------------
    seen = byName(await all(meera, { view: "TEAM" }, 10));
    equal([seen.n1.ownerName, seen.n1.ownerId, seen.n1.mine, seen.n1.ownerSeen, seen.n1.unread, seen.n3.ownerSeen, seen.r1.ownerName], ["Nikhil Owner", nikhil.id, false, false, false, null, "Ravi Other"], "owner, not read by the owner yet; never unread for the manager");
    await as(nikhil, () => markChatRead(nikhil, n1));
    seen = byName(await all(meera, { view: "TEAM" }, 10));
    equal([seen.n1.ownerSeen, seen.n1.waitingSince !== null], [true, true], "the owner has read it and the customer still waits");
    await as(meera, () => markChatRead(meera, r1));
    equal(byName(await all(meera, { view: "TEAM" }, 10)).r1.ownerSeen, false, "a manager reading it is not the owner reading it");
    equal((await lists(nikhil, { UNREAD: "n2" }, "after reading")).UNREAD, 1, "the owner's unread list follows");
    equal((await as(nikhil, () => unreadChats(nikhil))).unread, 1, "and it is the number on the chat button");
    equal(byName(adminAll).u1.ownerSeen, false, "a chat nobody owns: not read yet");
    await as(admin, () => markChatRead(admin, u1));
    equal(byName(await all(admin, { view: "UNKNOWN" })).u1.ownerSeen, true, "read by an admin, who looks after it");

    // A real answer through the chat's own sending: the chat stops waiting (the provider is a stand-in that refuses).
    await as(nikhil, () => sendChatMessage(nikhil, n1, { kind: "TEXT", body: "On it", idempotencyKey: randomUUID() }));
    await lists(nikhil, { WAITING: "", MINE: "n1 n3 n2" }, "after answering");
    equal(byName(await all(meera, { view: "TEAM" }, 10)).n1.waitingSince, null, "an answered chat no longer waits");
    await say(n1, ["IN", 0]);
    equal(about(byName(await all(nikhil, { view: "WAITING" })).n1, 0), 0, "the customer writes again: waiting from now");

    // ---- Filters and search --------------------------------------------------------------------------------------
    equal(short(await all(admin, { view: "ALL", owner: nikhil.id })), "n1 n3 n2", "filter by owner");
    equal(short(await all(admin, { view: "ALL", team: teamB })), "s1 b2 m1 b1", "filter by team");
    equal(short(await all(admin, { view: "ALL", number: N2 })), "n3", "filter by our number");
    equal(short(await all(admin, { view: "WAITING", team: teamA })), "r1 r2 l1 n1", "a list and a filter together");
    counts = await as(admin, () => inboxCounts(admin, { team: teamA }));
    equal([counts.ALL, counts.WAITING, counts.UNKNOWN, counts.MINE], [6, 4, 0, 0], "the counts follow the filters");
    equal(short(await all(meera, { view: "TEAM", owner: bina.id })), "", "a filter never reaches past what the person may open");
    equal(short(await all(admin, { view: "ALL", search: "divya" })), "r1", "search by name");
    equal(short(await all(admin, { view: "ALL", search: "unknown u" })), "u1 u2", "search by the customer's WhatsApp name");
    equal(short(await all(admin, { view: "ALL", search: divya.phone.slice(-7) })), "r1", "search by number");
    equal(short(await all(nikhil, { view: "ALL", search: divya.phone.slice(-7) })), "", "never someone else's lead");
    await refused(() => as(admin, () => listInbox(admin, { view: "EVERYTHING" })), "REQUEST_INVALID", "an unknown list is refused");
    await refused(() => as(admin, () => listInbox(admin, { after: "not a place" })), "REQUEST_INVALID", "so is a made-up place to continue from");
    await refused(() => as(admin, () => listInbox(admin, { after: JSON.stringify(["2026-13-45T99:99:99.000000Z", "x"]) })), "REQUEST_INVALID", "and an impossible time");

    // ---- Hidden phone number, hidden owner ------------------------------------------------------------------------
    const [hidden] = await all(mina, { view: "MINE" });
    equal([names[hidden.id], hidden.name, hidden.phone, hidden.phoneHidden], ["m1", "Harsh Jain", null, true], "a hidden phone number stays hidden");
    ok(!JSON.stringify(await as(mina, () => listInbox(mina, {}))).includes(harsh.phone.slice(-8)), "and is nowhere in the answer");
    equal([short(await all(mina, { view: "MINE", search: harsh.phone.slice(-7) })), short(await all(mina, { view: "MINE", search: "harsh" }))], ["", "m1"], "it can't be found by its digits either");
    options = await as(hema, () => inboxOptions(hema));
    equal([options.owners, options.teams, options.ownersHidden, options.canAssign], [[], [], true, false], "someone who may not see owners gets no owner or team filter, and can't assign");
    const blind = await all(hema, { view: "TEAM", owner: ravi.id }, 10);
    equal([short(blind), blind.every((row) => row.ownerName === null && row.ownerId === null)], ["n1 l1 n3 r2 n2 r1", true], "nor owner names, and an owner filter typed by hand does nothing");

    // ---- Paging at the very same instant ----------------------------------------------------------------------------
    const tara = await person(tenantId, "Tara Ties", agentRole);
    const instant = (await q(`select (now() - interval '2 hours')::text as at`))[0].at;
    for (let index = 0; index < 15; index++) {
      const tie = await lead(`Tie ${index}`, tara.id);
      // Nine at one instant, six a microsecond apart: a time cut to milliseconds would lose or repeat some.
      await q(`insert into public."WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "leadId", "lastInboundAt", "lastReceivedAt", "lastMessageAt", "waitingSince")
               values ($1, $2, $3, $4, $5, $6::timestamptz + make_interval(secs => $7::double precision), $6::timestamptz + interval '1 second', $6::timestamptz + make_interval(secs => $7::double precision), $6::timestamptz + make_interval(secs => $7::double precision))`,
        [randomUUID(), tenantId, N1, tie.phone, tie.id, instant, index < 9 ? 0 : (index - 8) / 1_000_000]);
    }
    for (const view of ["MINE", "WAITING", "UNREAD"] as const) {
      for (const size of [1, 4, 7]) assert.equal((await all(tara, { view }, size)).length, 15, `every chat once, ${size} at a time (${view})`);
      checks++;
    }
    equal((await as(tara, () => inboxCounts(tara, {}))).MINE, 15, "and the count agrees");
    equal((await all(admin, { view: "ALL" }, 6)).length, 30, "the admin pages through all of them too");

    // ---- Assigning a chat = changing the lead's owner ---------------------------------------------------------------
    const ownerOf = async (leadId: string) => (await q(`select "ownerId" from "Lead" where id = $1`, [leadId]))[0].ownerId;
    const history = async (leadId: string) => (await q(`select reason, "assignedToId", "assignedById" from "AssignmentLog" where "tenantId" = $1 and "entityId" = $2 order by "assignedAt"`, [tenantId, leadId]));
    await as(ravi, () => markChatRead(ravi, r2));
    await say(r1, ["IN", 1]);
    const { ref: signal, ...whose } = await as(ravi, () => chatAssignment(ravi, r2));
    equal([whose, typeof signal === "string" && signal.length > 10 && !signal.includes(r2)], [{ leadId: esha.id, owner: { id: ravi.id, name: "Ravi Other" }, pending: null }, true], "whose chat it is");
    await refused(() => as(ravi, () => assignChat(ravi, r2, { ownerId: nikhil.id, reason: "x".repeat(501) })), "REQUEST_INVALID", "a reason longer than the history keeps is refused");
    await refused(() => as(ravi, () => assignChat(ravi, r2, { ownerId: ravi.id, reason: "Same person" })), "ALREADY_OWNER", "not to the person who has it");
    await refused(() => as(ravi, () => assignChat(ravi, r2, { ownerId: ivan.id, reason: "Left the company" })), "ASSIGNEE_NOT_FOUND", "not to someone who is switched off");
    await refused(() => as(ravi, () => assignChat(ravi, r2, { ownerId: otherAdmin.id, reason: "Other workspace" })), "ASSIGNEE_NOT_FOUND", "not to another workspace's person");
    await refused(() => as(nikhil, () => assignChat(nikhil, r2, { ownerId: nikhil.id, reason: "Take it" })), "CHAT_NOT_FOUND", "not a chat the person can't open");
    await refused(() => as(otherAdmin, () => assignChat(otherAdmin, r2, { ownerId: otherAdmin.id, reason: "Take it" })), "CHAT_NOT_FOUND", "not from another workspace");
    await refused(() => as(reena, () => assignChat(reena, r2, { ownerId: nikhil.id, reason: "Read only" })), "NOT_ALLOWED", "not by someone who may only read");
    await refused(() => as(lokesh, () => assignChat(lokesh, l1, { ownerId: nikhil.id, reason: "Owner is locked for me" })), "OWNER_CHANGE_DENIED", "not by someone whose role can't change owners");
    await refused(() => as(admin, () => assignChat(admin, u2, { ownerId: nikhil.id, reason: "Not a lead" })), "CHAT_NOT_A_LEAD", "a chat that isn't a lead yet has no owner to change");
    equal([await ownerOf(esha.id), await ownerOf(lata.id), (await history(esha.id)).length], [ravi.id, lokesh.id, 0], "nothing moved, nothing logged");

    equal(await as(ravi, () => assignChat(ravi, r2, { ownerId: nikhil.id, reason: "Nikhil speaks Malayalam" })), { pendingApproval: false, ownerName: "Nikhil Owner", visible: false }, "assigned; it left the counsellor's own chats");
    equal([await ownerOf(esha.id), await history(esha.id)], [nikhil.id, [{ reason: "Nikhil speaks Malayalam", assignedToId: nikhil.id, assignedById: ravi.id }]], "the lead's owner changed, with the reason in its assignment history");
    await lists(ravi, { MINE: "r1" }, "the old owner");
    seen = byName(await all(nikhil, { view: "MINE" }, 10));
    equal([!!seen.r2, seen.r2.unread, seen.r2.mine], [true, false, true], "the new owner has it, and what was read stays read");
    await refused(() => as(ravi, () => getChat(ravi, r2)), "CHAT_NOT_FOUND", "who may open a chat is still the lead's rule");

    // The workspace's approval rule: nothing moves until someone else approves.
    await q(`insert into "SecurityPolicy" (id, "tenantId", "reassignmentApprovalRequired", "createdAt", "updatedAt") values ($1, $2, true, now(), now())`, [randomUUID(), tenantId]);
    equal(await as(meera, () => assignChat(meera, r1, { ownerId: nikhil.id, reason: "Ravi is on leave" })), { pendingApproval: true, ownerName: "Nikhil Owner", visible: true }, "with approval required the chat waits");
    equal([await ownerOf(divya.id), (await history(divya.id)).length], [ravi.id, 0], "and nothing has moved");
    const waitingApproval = await as(ravi, () => chatAssignment(ravi, r1));
    equal([waitingApproval.owner?.id, waitingApproval.pending?.toName, waitingApproval.pending?.byName], [ravi.id, "Nikhil Owner", "Meera Manager"], "the chat says it is waiting for approval");
    await refused(() => as(meera, () => assignChat(meera, r1, { ownerId: lokesh.id, reason: "Changed my mind" })), "ASSIGN_WAITING_APPROVAL", "one request at a time");
    const [request] = await q(`select id from "PrivilegedActionRequest" where "tenantId" = $1 and "targetId" = $2 and status = 'PENDING'`, [tenantId, divya.id]);
    await as(admin, () => approvePrivilegedActionRequest(admin, request.id));
    equal([await ownerOf(divya.id), (await history(divya.id)).map((row) => row.reason), (await as(meera, () => chatAssignment(meera, r1))).pending], [nikhil.id, ["Ravi is on leave"], null], "approved: the owner changes, by the normal path");
    equal((await as(nikhil, () => unreadChats(nikhil))).unread, 3, "a message nobody had read is unread for the new owner");
    // The workspace's limit on owner changes of one record.
    await q(`update "SecurityPolicy" set "reassignmentApprovalRequired" = false, "reassignmentLimitCount" = 1, "reassignmentLimitWindowDays" = 7 where "tenantId" = $1`, [tenantId]);
    await refused(() => as(admin, () => assignChat(admin, r2, { ownerId: ravi.id, reason: "Back again" })), "ASSIGN_LIMIT_REACHED", "the workspace's limit on owner changes holds");
    await q(`delete from "SecurityPolicy" where "tenantId" = $1`, [tenantId]);
    // The reason is optional, as on the lead's own owner change (owner's answer 19): the history says none was given.
    equal(await as(admin, () => assignChat(admin, o1, { ownerId: bina.id })), { pendingApproval: false, ownerName: "Bina Reports", visible: true }, "an admin gives an ownerless lead's chat to someone, without a reason");
    equal([await ownerOf(omkar.id), await history(omkar.id)], [bina.id, [{ reason: "No reason given", assignedToId: bina.id, assignedById: admin.id }]], "assigned, and the assignment history says no reason was given");
    // The approval rule still applies and still records what it needs.
    await q(`insert into "SecurityPolicy" (id, "tenantId", "reassignmentApprovalRequired", "createdAt", "updatedAt") values ($1, $2, true, now(), now())`, [randomUUID(), tenantId]);
    equal(await as(meera, () => assignChat(meera, l1, { ownerId: bina.id, reason: "  " })), { pendingApproval: true, ownerName: "Bina Reports", visible: true }, "with approval required, a request without a reason is still a request");
    const [quiet] = await q(`select id, reason, payload ->> 'reason' as "payloadReason", payload ->> 'newOwnerId' as "newOwnerId", "requestedBy" from "PrivilegedActionRequest" where "tenantId" = $1 and "targetId" = $2 and status = 'PENDING'`, [tenantId, lata.id]);
    equal([quiet.reason, quiet.payloadReason, quiet.newOwnerId, quiet.requestedBy, await ownerOf(lata.id)], ["No reason given", "No reason given", bina.id, meera.id, lokesh.id], "the request records who asked, for whom, and that no reason was given; nothing has moved");
    await as(admin, () => approvePrivilegedActionRequest(admin, quiet.id));
    equal([await ownerOf(lata.id), (await history(lata.id)).map((row) => row.reason)], [bina.id, ["No reason given"]], "approved: the owner changes by the normal path");
    await q(`delete from "SecurityPolicy" where "tenantId" = $1`, [tenantId]);
    equal(short(await all(admin, { view: "MINE" }, 10)), "u1 i1 a1 u2", "and it leaves the admins' own chats");
    equal(await as(admin, () => assignChat(admin, i1, { ownerId: ravi.id, reason: "Ivan left" })), { pendingApproval: false, ownerName: "Ravi Other", visible: true }, "so does the chat of someone who no longer works here");
    equal([short(await all(admin, { view: "MINE" }, 10)), short(await all(ravi, { view: "MINE" }, 10)), (await as(admin, () => inboxCounts(admin, {}))).MINE], ["u1 a1 u2", "i1", 3], "it is its new owner's");

    // ---- A chat from an unknown number becomes a lead ----------------------------------------------------------------
    await refused(() => as(nikhil, () => addLeadFromChat(nikhil, u1, { name: "Uma" })), "CHAT_NOT_FOUND", "a counsellor can't reach chats that aren't leads");
    await refused(() => as(reena, () => addLeadFromChat(reena, u1, { name: "Uma" })), "NOT_ALLOWED", "nor add a lead with a read-only role");
    // The workspace has a compulsory lead field, as the Leads page's form marks it (owner's answer 18: the chat
    // opens that form, and what it sends comes here).
    await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "isRequired", "updatedAt") values ($1, $2, $3, 'course', 'Course', 'TEXT', true, true, true, now())`, [randomUUID(), tenantId, objects[tenantId]]);
    const fieldRefusal = async (user: any, chatId: string, form: Record<string, unknown>) => {
      const error = await as(user, () => addLeadFromChat(user, chatId, form)).then(() => null, (caught) => caught);
      return [error?.name ?? "NO ERROR", error?.fieldErrors ?? null, error?.message ?? null];
    };
    const [unknownPhone] = await q(`select "contactPhone" from public."WhatsAppConversation" where id = $1`, [u1]);
    const leadsWithNumber = async (phone: string) => (await q(`select count(*)::int as count from "Lead" where "tenantId" = $1 and phone = $2`, [tenantId, phone]))[0].count;
    equal(await fieldRefusal(admin, u1, { name: "  ", data: { course: "B.Com" } }), ["FieldRuleError", { name: "Lead Name is required" }, "Lead Name is required"], "a lead needs a name, said beside the field");
    equal(await fieldRefusal(admin, u1, { name: "Uma Verma", email: "", company: "", source: "", data: {} }), ["FieldRuleError", { course: "Course is required" }, "Course is required"], "refused without the compulsory field, said beside that field");
    equal(await fieldRefusal(admin, u1, { name: "", phone: "" }), ["FieldRuleError", { name: "Lead Name is required", course: "Course is required" }, "Fill in the fields marked as required."], "every missing field at once");
    equal([await leadsWithNumber(unknownPhone.contactPhone), (await q(`select "leadId" from public."WhatsAppConversation" where id = $1`, [u1]))[0].leadId], [0, null], "and nothing was made: no lead, the chat as it was");
    await refused(() => as(admin, () => addLeadFromChat(admin, u1, { name: ["Uma"] })), "REQUEST_INVALID", "what isn't the form's shape is refused");
    await refused(() => as(admin, () => addLeadFromChat(admin, n2, { name: "Bhavna again" })), "CHAT_LINKED", "a chat that is a lead already stays with it");
    const twin = await chat(null, [["IN", 3]], { numberId: N2, phone: bhavna.phone, name: "Bhavna other phone" });
    names[twin] = "twin";
    await refused(() => as(admin, () => addLeadFromChat(admin, twin, { name: "Bhavna twin" })), "LEAD_WITH_NUMBER_EXISTS", "no second lead for a number a lead already has");
    // What the form sends: every box, the custom ones under `data`. A phone typed into the request is not used.
    const added = await as(admin, () => addLeadFromChat(admin, u1, { name: " Uma Verma ", email: "uma@smoke.invalid", phone: "+919999900000", company: "", source: "", status: "", data: { course: "B.Com" } }));
    const [made] = await q(`select name, email, phone, "ownerId", source, "createdBy" from "Lead" where id = $1`, [added.leadId]);
    equal(made, { name: "Uma Verma", email: "uma@smoke.invalid", phone: unknownPhone.contactPhone, ownerId: admin.id, source: "WhatsApp", createdBy: admin.id }, "the lead has the chat's number, whatever the form sent, and belongs to the person who added it");
    equal([added.id, added.name, (await q(`select "valueString" from "CustomFieldValue" where "tenantId" = $1 and "recordId" = $2`, [tenantId, added.leadId])).map((row) => row.valueString)], [added.leadId, "Uma Verma", ["B.Com"]], "the answer is the new lead, and its compulsory field is saved");
    equal([(await q(`select "leadId" from public."WhatsAppConversation" where id = $1`, [u1]))[0].leadId, (await as(admin, () => chatAssignment(admin, u1))).owner?.id], [added.leadId, admin.id], "the chat is the lead's now");
    ok((await q(`select 1 from "AuditLog" where "tenantId" = $1 and "entityId" = $2 and action = 'CREATE'`, [tenantId, added.leadId])).length === 1, "adding the lead is in the audit log");
    await refused(() => as(admin, () => addLeadFromChat(admin, u1, { name: "Uma Verma" })), "CHAT_LINKED", "a second click makes no second lead");
    equal(await leadsWithNumber(unknownPhone.contactPhone), 1, "one lead for the number");
    // A person who may not see phone numbers: the form shows none, the server fills in the chat's number, and the answer has none.
    const mohan = await person(tenantId, "Mohan Masked", await role(tenantId, "Masked, sees all", { recordAccess: "ALL", modules: { leads: "write" }, fieldPermissions: { leads: { phone: "hidden" } } }));
    const u3 = await chat(null, [["IN", 2]], { name: "Unknown Usha" });
    names[u3] = "u3";
    const [ushaPhone] = await q(`select "contactPhone" from public."WhatsAppConversation" where id = $1`, [u3]);
    const [ushaRow] = (await as(mohan, () => listInbox(mohan, { view: "UNKNOWN", search: "usha" }))).chats;
    equal([ushaRow.id, ushaRow.phone, ushaRow.phoneHidden], [u3, null, true], "the chat's number is hidden from this person");
    const usha = await as(mohan, () => addLeadFromChat(mohan, u3, { name: "Usha Rao", phone: "", data: { course: "BBA" } }));
    const [ushaLead] = await q(`select phone, "ownerId" from "Lead" where id = $1`, [usha.leadId]);
    equal([ushaLead, (await q(`select "leadId" from public."WhatsAppConversation" where id = $1`, [u3]))[0].leadId], [{ phone: ushaPhone.contactPhone, ownerId: mohan.id }, usha.leadId], "the lead still gets the chat's number, and the chat is linked");
    ok(!JSON.stringify(usha).includes(ushaPhone.contactPhone.slice(-8)), "and the number is nowhere in what the person gets back");
    equal([short(await all(admin, { view: "UNKNOWN" })), (await as(admin, () => inboxCounts(admin, {}))).UNKNOWN], ["twin u2", 2], "Not leads yet follows");
    equal(await as(admin, () => assignChat(admin, u1, { ownerId: meera.id, reason: "Admissions enquiry" })), { pendingApproval: false, ownerName: "Meera Manager", visible: true }, "and the new lead's chat can be assigned");
    equal(short(await all(meera, { view: "MINE" })), "u1", "to its new owner");
    // The corner window still lists the same chats for the same people.
    equal([(await as(nikhil, () => listChats(nikhil, { view: "MINE" }))).chats.length, (await all(nikhil, { view: "MINE" }, 10)).length], [5, 5], "the chat window and the inbox agree on Mine");

    // ---- Only a person's reply is an answer; a reply that fails puts the chat back (owner's answers 1 and 16) ----------
    const wasim = await person(tenantId, "Wasim Waits", agentRole);
    const wanda = await lead("Wanda Waiting", wasim.id);
    const w1 = await chat(wanda, [["IN", 90], ["IN", 40]]);
    names[w1] = "w1";
    // What Wasim's lists say about the chat: how long the customer has waited (null: not waiting), and that the list and its count agree.
    const waited = async (minutes: number | null, label: string) => {
      const row = byName(await all(wasim, { view: "MINE" })).w1;
      const waiting = await all(wasim, { view: "WAITING" });
      const count = (await as(wasim, () => inboxCounts(wasim, {}))).WAITING;
      equal([row.waitingSince === null ? null : about(row, minutes ?? -1), short(waiting), count], [minutes, minutes === null ? "" : "w1", minutes === null ? 0 : 1], label);
    };
    const statusOfMessage = async (id: string) => (await q(`select status, source from public."WhatsAppMessage" where id = $1`, [id]))[0];
    // Meta's later word about a message of ours, signed and received as the webhook route receives it.
    const report = async (messageId: string, state: "failed" | "delivered") => {
      const [message] = await q(`select "providerMessageId" as p from public."WhatsAppMessage" where id = $1`, [messageId]);
      const { id: connectionId, accountId, phoneIds } = connections[tenantId];
      const raw = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: accountId, changes: [{ field: "messages", value: {
        messaging_product: "whatsapp", metadata: { phone_number_id: phoneIds[0] },
        statuses: [{ id: message.p, status: state, timestamp: String(Math.floor(Date.now() / 1000)), biz_opaque_callback_data: messageId, ...(state === "failed" ? { errors: [{ code: 131026 }] } : {}) }],
      } }] }] }));
      const received = await receiveWebhook(connectionId, raw, `sha256=${createHmac("sha256", APP_SECRET).update(raw).digest("hex")}`);
      assert.equal(received.result, "STORED", "Meta's report is taken");
      if (received.result !== "STORED") return;
      await processWebhookEvents({ eventId: received.eventId });
      assert.equal((await q(`select state from public."WhatsAppWebhookEvent" where id = $1`, [received.eventId]))[0].state, "PROCESSED", "and applied");
    };
    const answer = async (text: string) => (await as(wasim, () => sendChatMessage(wasim, w1, { kind: "TEXT", body: text, idempotencyKey: randomUUID() }))).messageId;
    await waited(90, "two messages nobody answered: waiting since the first");

    // An automation's message (stored and sent the way an automation's is) leaves the chat waiting.
    const automatic = await inWorkspace(tenantId, async (tx) => storeMessage(tx, (await loadConversation(tx, tenantId, w1, true))!, { source: "AUTOMATION", sentBy: null, idempotencyKey: `inbox-smoke:${randomUUID()}`, kind: "TEXT", body: "Thanks, we got your message." }));
    await dispatchMessage(tenantId, automatic);
    equal(await statusOfMessage(automatic), { status: "ACCEPTED", source: "AUTOMATION" }, "an automation's message went out");
    await waited(90, "an automation's message is not an answer: the customer still waits, from the same message");
    let wandaRow = byName(await all(admin, { view: "ALL", owner: wasim.id })).w1;
    equal([wandaRow.preview.direction, wandaRow.ownerSeen, wandaRow.waitingSince !== null], ["OUT", false, true], "our message is the newest in the chat, the owner hasn't read the customer's, and the row still says Waiting");

    // A person's reply that Meta refuses at once.
    metaAnswer = "REFUSED";
    const refusedReply = await answer("Sorry for the wait");
    equal((await statusOfMessage(refusedReply)).status, "FAILED", "Meta refused the reply at once");
    await waited(90, "a reply that failed at once is not an answer: waiting again, from the original message");

    // A person's reply that goes out, and is reported as failed later.
    metaAnswer = "TAKEN";
    const lateFailure = await answer("Here is the fee structure");
    equal((await statusOfMessage(lateFailure)).status, "ACCEPTED", "Meta took the second reply");
    await waited(null, "a person's reply takes the chat out of Waiting");
    await report(lateFailure, "failed");
    equal((await statusOfMessage(lateFailure)).status, "FAILED", "Meta later reports it as not delivered");
    await waited(90, "a reply that failed later puts the chat back, with the original waiting time");

    // A reply that does go through takes it out again; a failure of an earlier reply doesn't bring it back.
    const good = await answer("Sent again: here is the fee structure");
    await waited(null, "a second reply that goes through takes it out again");
    const another = await answer("And the brochure");
    await report(good, "failed");
    await waited(null, "an earlier reply failing changes nothing while a later one went through");
    await report(another, "failed");
    await waited(90, "every reply failed: the customer has waited since the first message all along");
    // Meta corrects itself: the message was delivered after all.
    await report(another, "delivered");
    equal((await statusOfMessage(another)).status, "DELIVERED", "a message reported failed and then delivered is delivered");
    await waited(null, "and it is an answer again");

    // The customer writes again: a new wait, from the new message; a campaign's or an automation's message doesn't end it.
    await say(w1, ["IN", 0]);
    await say(w1, ["OUT", 0], { source: "AUTOMATION", status: "DELIVERED" });
    await waited(0, "the customer writes again and an automatic message follows: waiting from the new message");
    equal(await byRule(), [], "after all of it, every chat's stored value is still what the rule says");
    await as(wasim, () => markChatRead(wasim, w1));
    wandaRow = byName(await all(admin, { view: "ALL", owner: wasim.id })).w1;
    equal([wandaRow.ownerSeen, wandaRow.waitingSince !== null], [true, true], "the owner has read it and the customer still waits");

    // ---- Tens of thousands of chats ---------------------------------------------------------------------------------
    if (VOLUME > 0) {
      const [V1] = numbers[volumeTenantId];
      const volumeTeams = [await team(volumeTenantId, "T1"), await team(volumeTenantId, "T2"), await team(volumeTenantId, "T3"), await team(volumeTenantId, "T4"), await team(volumeTenantId, "T5"), await team(volumeTenantId, "T6")];
      const vAdmin = await person(volumeTenantId, "Vol Admin", await role(volumeTenantId, "Admin", { recordAccess: "ALL", modules: { admin: "full" } }), { admin: true });
      const vManager = await person(volumeTenantId, "Vol Manager", await role(volumeTenantId, "Manager", { recordAccess: "TEAM", modules: { leads: "write" } }), { teamId: volumeTeams[0] });
      const vAgentRole = await role(volumeTenantId, "Agent", { recordAccess: "OWN", modules: { leads: "write" } });
      const bulk = async (label: string, sql: string, args: unknown[] = []) => {
        const started = performance.now();
        const rows = (await bulkPool.query(sql, args)).rows as any[];
        if (process.env.WHATSAPP_INBOX_PLANS) console.log(`volume: ${label} took ${Math.round(performance.now() - started)} ms`);
        return rows;
      };
      const agentIds = (await bulk("people", 
        `insert into "User" (id, "tenantId", email, name, password, "roleId", status, "teamId", "createdAt", "updatedAt")
         select gen_random_uuid()::text, $1, 'vol.' || g || '.' || $2 || '@smoke.invalid', 'Volume agent ' || g, 'x', $3, 'ACTIVE', ($4::uuid[])[1 + g % 6], now(), now() from generate_series(1, 60) g returning id, "teamId"`,
        [volumeTenantId, n, vAgentRole.id, volumeTeams]));
      const vAgent = { id: agentIds[0].id, tenantId: volumeTenantId, teamId: agentIds[0].teamId, isTenantAdmin: false, isPlatformAdmin: false, role: { permissions: vAgentRole.permissions } } as any;
      await bulk("leads",
        `insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt")
         select gen_random_uuid()::text, $1, $2, 'Volume lead ' || g, '+9160' || lpad(g::text, 8, '0'), '91', '60' || lpad(g::text, 8, '0'), ($3::text[])[1 + g % 60], now() from generate_series(1, $4::int) g`,
        [volumeTenantId, objects[volumeTenantId], agentIds.map((row) => row.id), VOLUME]);
      // Counted before rows that point to them: with old figures ("no rows") each of the many new rows may read the whole table, for minutes.
      await bulk("analyze leads", `analyze "Lead"`);
      // One chat for each lead, seven seconds apart; every fifth customer is still waiting. And some who aren't leads.
      await bulk("chats",
        `insert into public."WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "leadId", "lastInboundAt", "lastReceivedAt", "lastMessageAt")
         select gen_random_uuid()::text, $1, $2, l.phone, l.id, t.at, t.at + interval '400 milliseconds', case when l.n % 5 = 0 then t.at else t.at + interval '3 minutes' end
           from (select id, phone, row_number() over (order by id) as n from "Lead" where "tenantId" = $1) l cross join lateral (select now() - make_interval(secs => (l.n * 7)::int) as at) t`, [volumeTenantId, V1]);
      await bulk("chats that aren't leads",
        `insert into public."WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "contactName", "lastInboundAt", "lastReceivedAt", "lastMessageAt")
         select gen_random_uuid()::text, $1, $2, '+9161' || lpad(g::text, 8, '0'), 'Unknown ' || g, t.at, t.at + interval '400 milliseconds', t.at
           from generate_series(1, $3::int) g cross join lateral (select now() - make_interval(secs => g * 11) as at) t`, [volumeTenantId, V1, Math.ceil(VOLUME / 30)]);
      await bulk("analyze chats", `analyze public."WhatsAppConversation"`);
      await bulk("messages",
        `insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, status, source, "occurredAt", "createdAt")
         select gen_random_uuid()::text, c."tenantId", c.id, 'IN', 'TEXT', 'A question', 'RECEIVED', 'CUSTOMER', c."lastInboundAt", c."lastReceivedAt" from public."WhatsAppConversation" c where c."tenantId" = $1
         union all
         select gen_random_uuid()::text, c."tenantId", c.id, 'OUT', 'TEXT', 'An answer', 'SENT', 'USER', c."lastMessageAt", c."lastMessageAt" from public."WhatsAppConversation" c where c."tenantId" = $1 and c."lastMessageAt" > c."lastInboundAt"`, [volumeTenantId]);
      // The planner is told about the rows just put in, as it is in a workspace that grew over time.
      for (const table of [`public."WhatsAppConversation"`, `public."WhatsAppMessage"`]) await bulk(`analyze ${table}`, `analyze ${table}`);
      // Who waits, by the app's own rule, for every chat of the workspace in one statement (the text of the
      // migration's own backfill). It reads each chat's own messages, so it must not take long; a limit on the
      // statement keeps a bad plan from hanging the check.
      const syncStarted = performance.now();
      await bulkPool.query(`set statement_timeout = '60s'`);
      await syncWaitingForWorkspace({ query: (sql: string, args?: unknown[]) => bulkPool.query(sql, args) } as any, volumeTenantId);
      await bulkPool.query(`set statement_timeout = 0`);
      const syncMs = Math.round(performance.now() - syncStarted);
      console.log(`volume: working out who waits for every chat of the workspace: ${syncMs} ms`);
      ok(syncMs < 30_000, `who waits is worked out from each chat's own messages (${syncMs} ms for the whole workspace)`);
      for (const table of [`"Lead"`, `"User"`, `public."WhatsAppConversation"`, `public."WhatsAppMessage"`]) await bulk(`analyze ${table}`, `analyze ${table}`);

      // Every statement the lists and counts run is kept, to time it and to read its plan afterwards.
      const pg = require("pg");
      const original = pg.Client.prototype.query;
      const statements: Array<{ text: string; values: unknown[] }> = [];
      pg.Client.prototype.query = function patched(this: unknown, ...args: any[]) {
        const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
        if (typeof text === "string" && /WhatsAppConversation/.test(text) && /^\s*(select|with)\b/i.test(text)) statements.push({ text, values: (typeof args[0] === "string" ? args[1] : args[0]?.values) ?? [] });
        return original.apply(this, args);
      };
      const total = VOLUME + Math.ceil(VOLUME / 30);
      // `judged: false`: only printed, for the chat window's own requests, which this check doesn't own.
      const timed = async (label: string, user: any, run: () => Promise<any>, expectRows: number | null, judged = true) => {
        statements.length = 0;
        const started = performance.now();
        const result = await as(user, run);
        const ms = Math.round(performance.now() - started);
        if (expectRows !== null) assert.equal(result.chats.length, expectRows, `${label}: a full page`);
        const used = new Set<string>();
        let planMs = 0, messageScan = false;
        for (const statement of statements.splice(0)) {
          const plan = (await q(`explain (analyze, costs off, timing off) ${statement.text}`, statement.values)).map((row) => row["QUERY PLAN"] as string);
          for (const line of plan) {
            const index = line.match(/Index (?:Only )?Scan(?: Backward)? using "?([A-Za-z0-9_]+)"?/);
            if (index) used.add(index[1]);
            if (/Bitmap Index Scan on "?([A-Za-z0-9_]+)"?/.test(line)) used.add(line.match(/Bitmap Index Scan on "?([A-Za-z0-9_]+)"?/)![1]);
            if (/Seq Scan on "?WhatsAppMessage"?/.test(line)) messageScan = true;
            if (/Execution Time/.test(line)) planMs += Number(line.match(/([\d.]+) ms/)?.[1] ?? 0);
          }
          if (process.env.WHATSAPP_INBOX_PLANS === "full") console.log(`--- ${label}\n${plan.join("\n")}`);
        }
        console.log(`volume: ${label}: ${ms} ms in all, ${Math.round(planMs)} ms in the database; indexes: ${[...used].sort().join(", ") || "none"}`);
        if (!judged) return result;
        assert.ok(!messageScan, `${label}: messages are reached through their index, never read whole`);
        // Generous: a laptop under other load, or CI. The point is that nothing grows with every message.
        assert.ok(ms < 5000, `${label}: answered in ${ms} ms`);
        checks++;
        return result;
      };
      try {
        const first = await timed("admin, All, first page", vAdmin, () => listInbox(vAdmin, { view: "ALL" }), 30);
        await timed("admin, All, next page", vAdmin, () => listInbox(vAdmin, { view: "ALL", after: first.next }), 30);
        await timed("admin, Waiting for a reply", vAdmin, () => listInbox(vAdmin, { view: "WAITING" }), 30);
        await timed("admin, Not leads yet", vAdmin, () => listInbox(vAdmin, { view: "UNKNOWN" }), 30);
        await timed("admin, search by name", vAdmin, () => listInbox(vAdmin, { view: "ALL", search: "lead 2999" }), null);
        await timed("manager, My team", vManager, () => listInbox(vManager, { view: "TEAM" }), 30);
        await timed("manager, Waiting for a reply", vManager, () => listInbox(vManager, { view: "WAITING" }), 30);
        await timed("counsellor, Mine", vAgent, () => listInbox(vAgent, { view: "MINE" }), 30);
        await timed("counsellor, Unread", vAgent, () => listInbox(vAgent, { view: "UNREAD" }), 30);
        const adminCounts = await timed("admin, counts", vAdmin, () => inboxCounts(vAdmin, {}), null);
        equal([adminCounts.ALL, adminCounts.UNKNOWN, adminCounts.WAITING], [total, Math.ceil(VOLUME / 30), Math.floor(VOLUME / 5) + Math.ceil(VOLUME / 30)], "the admin's counts over the whole workspace");
        const managerCounts = await timed("manager, counts", vManager, () => inboxCounts(vManager, {}), null);
        equal([managerCounts.TEAM, managerCounts.MINE, managerCounts.ALL], [VOLUME / 6, 0, null], "the manager's counts: one team in six");
        const agentCounts = await timed("counsellor, counts", vAgent, () => inboxCounts(vAgent, {}), null);
        equal([agentCounts.MINE, agentCounts.UNREAD, agentCounts.TEAM], [VOLUME / 60, VOLUME / 60, 0], "the counsellor's counts: their own leads");
        await timed("admin, filter choices", vAdmin, () => inboxOptions(vAdmin), null);
        await timed("for comparison, the chat window's list for the admin", vAdmin, () => listChats(vAdmin, { view: "ALL" }), null, false);
        await timed("for comparison, the chat button's number for the admin", vAdmin, () => unreadChats(vAdmin), null, false);
        await timed("for comparison, the chat button's number for a counsellor", vAgent, () => unreadChats(vAgent), null, false);
      } finally {
        pg.Client.prototype.query = original;
      }
    }

    console.log(`WhatsApp inbox smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    setMetaHttpForTests(null);
    await removeWorkspaces(async (sql, args = []) => (await bulkPool.query(sql, args)).rows as any[], tenants);
    await bulkPool.end();
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
