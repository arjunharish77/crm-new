import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The WhatsApp inbox page (owner decision W10, 25 Dec 2026): which lists a person gets, what "waiting for
// a reply" means, how the lists are asked of the database, and that a chat is assigned only by changing
// its lead's owner. The same rules run against a real database in scripts/whatsapp-inbox-smoke.ts.

// No database here: a stand-in transaction answers each statement by what it reads or writes.
type Answer = [RegExp, (params: unknown[]) => unknown[]];
const db = vi.hoisted(() => ({ answers: [] as Array<[RegExp, (params: unknown[]) => unknown[]]>, calls: [] as Array<{ sql: string; params: unknown[] }> }));
const session = vi.hoisted(() => ({ user: null as Record<string, unknown> | null, whatsapp: false, reassign: [] as unknown[][] }));
const run = (sql: string, params: unknown[] = []) => {
  db.calls.push({ sql, params });
  return db.answers.find(([pattern]) => pattern.test(sql))?.[1](params) ?? [];
};
const tx = { query: async (sql: string, params?: unknown[]) => { const rows = run(sql, params); return { rows, rowCount: rows.length }; } };
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_user: unknown, work: (client: typeof tx) => unknown) => work(tx) }));
vi.mock("@/lib/server/phone", async (original) => ({ ...(await original<typeof import("@/lib/server/phone")>()), getTenantPhoneSettings: async () => ({ phoneDisplayFormat: "INTERNATIONAL" }) }));
vi.mock("@/lib/server/distribution-engine", () => ({ reassignRecordOwner: vi.fn(async (...args: unknown[]) => { session.reassign.push(args); return { entityId: "lead-1", previousOwnerId: "u-agent", newOwnerId: "u-other" }; }) }));
vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard", useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: session.user }) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));
vi.mock("@/components/auth/feature-gate", () => ({ useModuleEnabled: () => false, useFeature: () => true }));
vi.mock("@/hooks/use-communications-access", async () => {
  const nav = await import("@/lib/communications-navigation");
  return { useCommunicationsAccess: () => ({ access: nav.NO_COMMUNICATIONS_ACCESS, entitlements: null, loaded: true }) };
});
vi.mock("@/components/whatsapp/chat-provider", () => ({ useWhatsAppChat: () => ({ enabled: session.whatsapp, canSend: true, openLead: () => undefined, openChat: () => undefined, refresh: () => undefined }) }));

import { useNavigationItems } from "@/components/layout/use-navigation-items";
import { titleForPath } from "@/lib/page-titles";
import { chatScopeSql, LIVE_LEAD_SQL } from "@/lib/server/whatsapp/access";
import { addLeadFromChat, assignChat, inboxCounts, inboxScopeSql, listInbox, missingLeadFields, WAITING_SQL } from "@/lib/server/whatsapp/inbox";
import { answerSql, syncWaiting, syncWaitingForWorkspace, WAITING_SINCE_SQL } from "@/lib/server/whatsapp/waiting";
import { defaultInboxView, inboxChatHref, inboxViewOr, inboxViewsFor, INBOX_PATH, isAnswer, isLongWait, latestOnly, leadDraftFromChat, waitedText, waitingSince, type WaitingMessage } from "@/lib/whatsapp/inbox";

const answers = (...list: Answer[]) => { db.answers = list; db.calls = []; };
const asked = (pattern: RegExp) => db.calls.filter((call) => pattern.test(call.sql));
beforeEach(() => { answers(); session.user = null; session.whatsapp = false; session.reassign = []; process.env.JWT_SECRET ??= "unit-test-secret-for-realtime-refs"; });

const TENANT = "t1";
const admin = { id: "u-admin", tenantId: TENANT, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } };
const agent = { id: "u-agent", tenantId: TENANT, isTenantAdmin: false, role: { permissions: { recordAccess: "OWN", modules: { leads: "write" } } } };
const manager = { id: "u-manager", tenantId: TENANT, teamId: "team-a", isTenantAdmin: false, role: { permissions: { recordAccess: "TEAM", modules: { leads: "write" } } } };
const reader = { id: "u-reader", tenantId: TENANT, isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", modules: { leads: "read" } } } };
const partner = { id: "u-partner", tenantId: TENANT, isPartner: true, role: { permissions: { isPartnerRole: true, recordAccess: "OWN", modules: { leads: "write" } } } };
// The gates' row with WhatsApp switched on, for everything a statement isn't answered for by name.
const gate = { present: true, stopActive: false, tenantStatus: "ACTIVE", entitlements: { COMMUNICATIONS_WHATSAPP: { status: "ENABLED" } }, domainsEnabled: false, partnerAccess: true };
const on: Answer = [/./, () => [gate]];
// A list with nothing in it.
const empty: Answer = [/with page as materialized/, () => []];

describe("the lists a person gets", () => {
  it("a counsellor: their own chats, who is waiting, what is unread", () => {
    const person = { isAdmin: false, seesEverything: false, hasOthers: false };
    expect(inboxViewsFor(person)).toEqual(["MINE", "WAITING", "UNREAD"]);
    expect(defaultInboxView(person)).toBe("MINE");
  });
  it("a manager: My team as well", () => {
    expect(inboxViewsFor({ isAdmin: false, seesEverything: false, hasOthers: true })).toEqual(["MINE", "TEAM", "WAITING", "UNREAD"]);
  });
  it("someone who sees every lead: the chats that aren't leads yet, and All", () => {
    const person = { isAdmin: false, seesEverything: true, hasOthers: true };
    expect(inboxViewsFor(person)).toEqual(["MINE", "TEAM", "WAITING", "UNREAD", "UNKNOWN", "ALL"]);
    expect(defaultInboxView(person)).toBe("MINE");
  });
  it("an admin opens on All, as in the chat window; without a team of their own there is no My team", () => {
    const person = { isAdmin: true, seesEverything: true, hasOthers: false };
    expect(inboxViewsFor(person)).toEqual(["MINE", "WAITING", "UNREAD", "UNKNOWN", "ALL"]);
    expect(defaultInboxView(person)).toBe("ALL");
  });
  it("a list from the address that this person doesn't get falls back to their own first list", () => {
    const counsellor = { isAdmin: false, seesEverything: false, hasOthers: false };
    expect([inboxViewOr("ALL", counsellor), inboxViewOr("TEAM", counsellor), inboxViewOr("WAITING", counsellor), inboxViewOr(null, counsellor), inboxViewOr("nonsense", counsellor)]).toEqual(["MINE", "MINE", "WAITING", "MINE", "MINE"]);
  });
  it("has one address, and one for an open chat", () => {
    expect([INBOX_PATH, inboxChatHref("a b")]).toEqual(["/dashboard/communications/whatsapp", "/dashboard/communications/whatsapp?chat=a%20b"]);
  });
});

describe("waiting for a reply", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 25, 10, 0, seconds)).toISOString();
  const theirs = (seconds: number, arrived?: string): WaitingMessage => ({ direction: "IN", source: "CUSTOMER", status: "RECEIVED", occurredAt: at(seconds), arrivedAt: arrived });
  const ours = (seconds: number, source = "USER", status = "SENT"): WaitingMessage => ({ direction: "OUT", source, status, occurredAt: at(seconds) });
  const since = (...messages: WaitingMessage[]) => waitingSince(messages)?.toISOString() ?? null;
  it("the customer wrote and nobody has answered", () => {
    expect(since(theirs(0))).toBe(at(0));
  });
  it("not once a person has answered", () => {
    expect(since(theirs(0), ours(30))).toBeNull();
  });
  it("not a chat only we have written in", () => {
    expect([since(ours(30)), since()]).toEqual([null, null]);
  });
  it("counts from the first message nobody answered, not the last", () => {
    expect(since(theirs(0), ours(10), theirs(20), theirs(50))).toBe(at(20));
  });
  it("an automation's or a campaign's message is not an answer (owner's answer 16)", () => {
    expect(since(theirs(0), ours(30, "AUTOMATION"))).toBe(at(0));
    expect(since(theirs(0), ours(10, "AUTOMATION", "DELIVERED"), theirs(20), ours(30, "AUTOMATION", "READ"))).toBe(at(0));
    // A person answers afterwards: that does count.
    expect(since(theirs(0), ours(10, "AUTOMATION"), ours(20))).toBeNull();
  });
  it("a reply still on its way counts as an answer", () => {
    for (const status of ["QUEUED", "SENDING", "UNKNOWN", "ACCEPTED", "SENT", "DELIVERED", "READ"]) expect(since(theirs(0), ours(30, "USER", status))).toBeNull();
  });
  it("a reply that failed puts the chat back in Waiting, from the same first message (owner's answer 1)", () => {
    expect(since(theirs(0), ours(30, "USER", "FAILED"))).toBe(at(0));
    // The customer wrote again after the reply that failed: still waiting from the first message.
    expect(since(theirs(0), ours(30, "USER", "FAILED"), theirs(40))).toBe(at(0));
    // An earlier reply did go through: waiting from the first message after that one.
    expect(since(theirs(0), ours(5), theirs(10), ours(30, "USER", "FAILED"), theirs(40))).toBe(at(10));
  });
  it("unless a later reply of a person did go through", () => {
    expect(since(theirs(0), ours(30, "USER", "FAILED"), ours(45))).toBeNull();
    expect(since(theirs(0), ours(30, "USER", "FAILED"), ours(45), theirs(50))).toBe(at(50));
  });
  it("a message that reached us after ours was written still waits, whatever its own clock said", () => {
    // WhatsApp's time for it is a whole second (10:00:05); ours was written at 10:00:05.3; theirs arrived at 10:00:05.8.
    const written = new Date(Date.UTC(2026, 11, 25, 10, 0, 5, 300)).toISOString(), arrived = new Date(Date.UTC(2026, 11, 25, 10, 0, 5, 800)).toISOString();
    expect(since(theirs(0, at(1)), { ...ours(0), occurredAt: written }, theirs(5, arrived))).toBe(at(5));
    // One that had reached us before we wrote is answered.
    expect(since(theirs(5, at(5)), { ...ours(0), occurredAt: written })).toBeNull();
  });
  it("says what an answer is in one place", () => {
    expect([isAnswer(ours(0)), isAnswer(ours(0, "AUTOMATION")), isAnswer(ours(0, "USER", "FAILED")), isAnswer(theirs(0))]).toEqual([true, false, false, false]);
    // A test send of a campaign is a check of the campaign, not a reply (owner, 26 Dec 2026).
    expect(isAnswer({ ...ours(0), campaignTest: true })).toBe(false);
    expect(answerSql("m")).toBe(`m.direction = 'OUT' and m.source = 'USER' and m.status <> 'FAILED' and m."templateSnapshot" -> 'campaignTest' is null`);
  });
  it("is the chat's own column in the database, so no list reads messages", () => {
    expect([WAITING_SQL, WAITING_SINCE_SQL]).toEqual([`c."waitingSince" is not null`, `c."waitingSince"`]);
  });
  it("is worked out from the chat's messages with the chat locked first, by the same rule", async () => {
    answers([/for update/, () => [{ "?column?": 1 }]]);
    await syncWaiting(tx as never, TENANT, "c1");
    expect(db.calls.map((call) => call.params)).toEqual([[TENANT, "c1"], [TENANT, "c1"]]);
    expect(db.calls[0].sql).toMatch(/from public\."WhatsAppConversation" c where c\."tenantId" = \$1 and c\.id = \$2 for update/);
    const update = db.calls[1].sql;
    expect(update).toMatch(/update public\."WhatsAppConversation" c set "waitingSince" = v\.since/);
    // The customer's own time of the first message that reached us after the last answer was written.
    expect(update).toContain(`select min(i."occurredAt") filter (where i.direction = 'IN' and i."createdAt" > a.at)`);
    expect(update).toContain(`coalesce(max(s."occurredAt") filter (where ${answerSql("s")}), '-infinity'::timestamptz) as at`);
    // The chat's own messages, found through the chat's row in this workspace.
    expect(update).toContain(`from public."WhatsAppMessage" s where s."tenantId" = x."tenantId" and s."conversationId" = x.id) a`);
    expect(update).toContain(`where i."tenantId" = x."tenantId" and i."conversationId" = x.id)`);
    expect(update).toContain(`from public."WhatsAppConversation" x where x."tenantId" = $1 and x.id = $2) v`);
    // Never a bare min() or max() with the conditions in "where": PostgreSQL may answer that by walking the whole
    // workspace's messages in time order (found 26 Dec 2026: minutes for 31,000 chats).
    expect(update).not.toMatch(/(min|max)\([a-z]\."occurredAt"\) from/);
    expect(update).toContain(`c."waitingSince" is distinct from v.since`);
    // A chat that is gone: nothing is written.
    answers();
    await syncWaiting(tx as never, TENANT, "gone");
    expect(db.calls).toHaveLength(1);
    answers();
    await syncWaitingForWorkspace(tx as never, TENANT);
    expect(db.calls[0].sql).toContain(`from public."WhatsAppConversation" x where x."tenantId" = $1) v`);
    expect(db.calls[0].sql).toBe(update.replace(" and x.id = $2", ""));
    expect(db.calls[0].params).toEqual([TENANT]);
  });
  it("is kept right wherever a message is stored or changes", () => {
    const messages = readFileSync("src/lib/server/whatsapp/messages.ts", "utf8"), inbound = readFileSync("src/lib/server/whatsapp/inbound.ts", "utf8"), store = readFileSync("src/lib/server/whatsapp/store.ts", "utf8");
    // A person's reply stored; any message of a person that fails.
    expect(messages).toContain(`if (input.source === "USER") await syncWaiting(tx, tenantId, conversation.id);`);
    expect(messages).toContain(`if (failed?.source === "USER") await syncWaiting(tx, tenantId, message.conversationId);`);
    // The customer's message, stored with the time it reached us; a status that makes a reply failed, or not failed after all.
    expect(inbound).toMatch(/'RECEIVED', 'CUSTOMER', \$9, clock_timestamp\(\)\)/);
    expect(inbound.match(/await syncWaiting\(tx, tenantId, conversation\.id\);/g)).toHaveLength(2);
    expect(inbound).toContain(`if (message.source === "USER" && (status === "FAILED") !== (message.status === "FAILED"))`);
    // Two chats that turn out to be one customer.
    expect(store).toContain(`await syncWaiting(client, keep.tenantId, keep.id);`);
    // The migration gives the chats that exist their value by the same rule.
    const migration = readFileSync("migrations/0212_whatsapp_settings_waiting_and_reports.sql", "utf8").replace(/\s+/g, " ");
    expect(migration).toContain(`where i."tenantId" = x."tenantId" and i."conversationId" = x.id) as since`);
    expect(migration).toContain(`add column if not exists "waitingSince" timestamptz`);
    expect(migration).toContain(`max(s."occurredAt") filter (where s.direction = 'OUT' and s.source = 'USER' and s.status <> 'FAILED' and s."templateSnapshot" -> 'campaignTest' is null)`);
    expect(migration).toContain(`filter (where ${answerSql("s")})`);
    expect(migration).toContain(`min(i."occurredAt") filter (where i.direction = 'IN' and i."createdAt" > a.at)`);
    expect(migration).not.toMatch(/(min|max)\([a-z]\."occurredAt"\) from/);
  });
  it("says how long, in words", () => {
    const now = Date.UTC(2026, 11, 25, 12);
    const ago = (minutes: number) => waitedText(new Date(now - minutes * 60_000), now);
    expect([ago(0.5), ago(1), ago(59), ago(60), ago(200), ago(24 * 60), ago(53 * 60), waitedText(null, now), waitedText("not a time", now)])
      .toEqual(["under a minute", "1 min", "59 min", "1 h", "3 h 20 min", "1 d", "2 d 5 h", null, null]);
  });
  it("an hour or more stands out", () => {
    const now = Date.UTC(2026, 11, 25, 12);
    expect([isLongWait(new Date(now - 59 * 60_000), now), isLongWait(new Date(now - 60 * 60_000), now), isLongWait(null, now)]).toEqual([false, true, false]);
  });
});

describe("a late answer never replaces a newer one", () => {
  it("only the newest question's answer is used", () => {
    const order = latestOnly();
    const first = order.begin(), second = order.begin();
    expect([order.isLatest(first), order.isLatest(second)]).toEqual([false, true]);
    order.cancel();
    expect(order.isLatest(second)).toBe(false);
  });
});

describe("who may open a chat is one rule", () => {
  it("every opportunity without the Leads module isn't every chat: the inbox keeps the rule", () => {
    const seller = { ...reader, role: { permissions: { recordAccess: "ALL", modules: { leads: "none", opportunities: "write" } } } };
    expect(inboxScopeSql(seller, [TENANT])).toBe(chatScopeSql(seller, [TENANT]));
    expect(inboxScopeSql(seller, [TENANT])).toContain('from "Opportunity" op');
  });
  it("for a role that sees every lead the rule is always true, so the inbox leaves it out", () => {
    for (const user of [admin, reader]) {
      const values: unknown[] = [TENANT];
      // If chatScopeSql ever says more than this for such a role, inboxScopeSql must stop leaving it out.
      expect(chatScopeSql(user, values)).toBe(`(not ${LIVE_LEAD_SQL} or exists (select 1 from "Lead" l where l.id = c."leadId" and l."tenantId" = $1 and l."deletedAt" is null))`);
      expect(values).toEqual([TENANT]);
      expect(inboxScopeSql(user, [TENANT])).toBeNull();
    }
  });
  it("for everyone else it is chatScopeSql itself", () => {
    const ownAdmin = { ...admin, role: { permissions: { recordAccess: "OWN", modules: { admin: "full" } } } };
    for (const user of [agent, manager, partner, ownAdmin]) {
      const mine: unknown[] = [TENANT], theirs: unknown[] = [TENANT];
      expect(inboxScopeSql(user, mine)).toBe(chatScopeSql(user, theirs));
      expect(mine).toEqual(theirs);
      expect(mine.length).toBeGreaterThan(1);
    }
  });
});

describe("the list is asked for a page at a time", () => {
  const listSql = () => asked(/with page as materialized/)[0];
  it("newest first, by the index on the chats' last message, and only the page's rows get a preview", async () => {
    answers(empty, on);
    const page = await listInbox(agent, { view: "MINE" });
    expect(page).toMatchObject({ view: "MINE", chats: [], hasMore: false, next: null });
    const { sql, params } = listSql();
    expect(sql).toContain(`order by c."lastMessageAt" desc nulls last, c.id desc limit 31`);
    expect(sql).toMatch(/from page p join public\."WhatsAppConversation" c on c\."tenantId" = \$1 and c\.id = p\.id/);
    expect(params.slice(0, 2)).toEqual([TENANT, agent.id]);
  });
  it("continues after the last row by its exact time and id, never by a rounded time", async () => {
    answers(empty, on);
    await listInbox(agent, { view: "MINE", after: JSON.stringify(["2026-12-25T10:00:05.123456Z", "chat-9"]), limit: "5" });
    const { sql, params } = listSql();
    expect(sql).toMatch(/c\."lastMessageAt" <= \$\d+::timestamptz and \(c\."lastMessageAt", c\.id\) < \(\$\d+::timestamptz, \$\d+\)/);
    // The last one is the reader, for whether they can open each row's lead.
    expect(params.slice(-3)).toEqual(["2026-12-25T10:00:05.123456Z", "chat-9", agent.id]);
    expect(sql).toContain("limit 6");
    expect(sql).toContain(`to_char(p.k at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`);
  });
  it("Waiting for a reply: the customer who has waited longest first", async () => {
    answers(empty, on);
    await listInbox(manager, { view: "WAITING", after: JSON.stringify(["2026-12-25T10:00:05.123456Z", "chat-9"]) });
    const { sql } = listSql();
    expect(sql).toContain(WAITING_SQL);
    expect(sql).toMatch(/and \(c\."waitingSince", c\.id\) > \(\$\d+::timestamptz, \$\d+\) order by c\."waitingSince", c\.id limit 31/);
    // The chat's own column: the list never reads messages to find who waits or to put them in order.
    expect(sql.split("with page as materialized")[1].split(")\n       select")[0]).not.toContain("WhatsAppMessage");
    expect(sql).toContain("order by p.k asc, c.id asc");
  });
  it("refuses a place to continue from that it didn't give", async () => {
    answers(empty, on);
    for (const after of ["x", "[]", JSON.stringify(["2026-12-25 10:00:05", "c"]), JSON.stringify(["2026-12-25T10:00:05.123456Z", ""]), JSON.stringify(["2026-12-25T10:00:05.123456Z'; drop table", "c"])]) {
      await expect(listInbox(agent, { after })).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    }
    expect(asked(/with page as materialized/)).toEqual([]);
  });
  it("My team for a manager is what they may open that isn't their own; for someone who sees everything, their team and the people below them", async () => {
    answers(empty, on);
    await listInbox(manager, { view: "TEAM" });
    expect(listSql().sql).toMatch(/exists \(select 1 from "Lead" t where t\.id = c\."leadId" and t\."tenantId" = \$1 and t\."deletedAt" is null and t\."ownerId" is distinct from \$2\)/);
    answers(empty, on);
    await listInbox({ ...admin, teamId: "team-a" }, { view: "TEAM" });
    const everything = listSql();
    expect(everything.sql).toMatch(/t\."ownerId" is distinct from \$2 and \(t\."ownerId" in \(select m\.id from "User" m where m\."tenantId" = \$1 and m\."teamId"::text = \$3\) or t\."ownerId" in \(with recursive reporting_line/);
    expect(everything.params).toEqual([TENANT, admin.id, "team-a"]);
  });
  it("a partner login has nobody in My team", async () => {
    answers(empty, on);
    await listInbox({ ...partner, role: { permissions: { ...partner.role.permissions, recordAccess: "OWN" } } }, { view: "TEAM" });
    // A partner sees only their own leads, so "not mine" within that is nothing; the hierarchy never applies to them.
    expect(listSql().sql).not.toContain("reporting_line(id) as");
  });
  it("someone who may not see owners can't narrow by owner or team, and gets no owner on a row", async () => {
    const blind = { ...manager, role: { permissions: { ...manager.role.permissions, fieldPermissions: { leads: { ownerId: "hidden" } } } } };
    answers([/with page as materialized/, () => [{ id: "c1", tenantId: TENANT, numberId: "n1", contactPhone: "+919800000001", contactName: "Gita", leadId: "l1", leadName: "Gita Das", ownerName: "Ravi", ownerId: "u-ravi", mine: false, ownerSeen: false, unread: false, waitingSince: new Date("2026-12-25T09:00:00Z"), lastMessageAt: new Date("2026-12-25T09:00:00Z"), lastInboundAt: new Date("2026-12-25T09:00:00Z"), cursorAt: "2026-12-25T09:00:00.000000Z", preview: "Hello", previewKind: "TEXT", previewDirection: "IN", previewStatus: "RECEIVED", numberPhone: "+91 80", numberName: null }]], on);
    const page = await listInbox(blind, { view: "TEAM", owner: "u-ravi", team: "team-a", number: "n1" });
    const { sql, params } = listSql();
    expect(sql).not.toMatch(/f\."ownerId" = \$\d+|fu\."teamId"/);
    expect(params).not.toContain("u-ravi");
    expect(sql).toMatch(/c\."numberId" = \$\d+/);
    expect(page.chats[0]).toMatchObject({ id: "c1", ownerId: null, ownerName: null, mine: false, ownerSeen: false, waitingSince: "2026-12-25T09:00:00.000Z" });
  });
  it("nothing is read while WhatsApp is off for the workspace", async () => {
    answers([/./, () => [{ ...gate, entitlements: {} }]]);
    await expect(listInbox(agent, {})).rejects.toMatchObject({ code: "WHATSAPP_OFF" });
    await expect(inboxCounts(agent, {})).rejects.toMatchObject({ code: "WHATSAPP_OFF" });
    expect(asked(/WhatsAppConversation/)).toEqual([]);
  });
});

describe("the counts beside the lists", () => {
  it("are one pass over the chats, and only for the lists the person can have", async () => {
    answers([/count\(\*\) filter/, () => [{ MINE: 3, TEAM: 0, WAITING: 1, UNREAD: 2 }]], on);
    expect(await inboxCounts(agent, {})).toEqual({ MINE: 3, TEAM: 0, WAITING: 1, UNREAD: 2, UNKNOWN: null, ALL: null });
    const counted = asked(/count\(\*\) filter/);
    expect(counted).toHaveLength(1);
    expect(counted[0].sql).not.toMatch(/as "UNKNOWN"|as "ALL"/);
  });
  it("an admin's Mine also counts the chats nobody active owns, as the chat window's does", async () => {
    answers([/count\(\*\) filter/, () => [{ MINE: 4, TEAM: 0, WAITING: 9, UNREAD: 4, UNKNOWN: 2, ALL: 14 }]], on);
    expect(await inboxCounts(admin, { number: "n2" })).toEqual({ MINE: 4, TEAM: 0, WAITING: 9, UNREAD: 4, UNKNOWN: 2, ALL: 14 });
    const { sql, params } = asked(/count\(\*\) filter/)[0];
    expect(sql).toContain(`(ld."ownerId" = $2 or ld.id is null or not (ow.id is not null and ow."deletedAt" is null and coalesce(ow.status, 'ACTIVE') = 'ACTIVE'))`);
    expect(params).toEqual([TENANT, admin.id, "n2"]);
  });
});

describe("assigning a chat", () => {
  const assignable: Answer[] = [
    [/from public\."WhatsAppConversation" c where c\."tenantId" = \$1 and c\.id = \$2/, () => [{ id: "c1", tenantId: TENANT, numberId: "n1", contactPhone: "+919800000001", contactName: "Gita", leadId: "lead-1" }]],
    [/select id, name from "User" where "tenantId" = \$1 and id = \$2 and "deletedAt" is null and coalesce\(status, 'ACTIVE'\) = 'ACTIVE'/, () => [{ id: "u-other", name: "Ravi Other" }]],
    [/select "ownerId" from "Lead"/, () => [{ ownerId: agent.id }]],
    [/"PrivilegedActionRequest"/, () => []],
    [/select u\.id from "Lead" l join "User" u/, () => [{ id: agent.id }]],
    [/select id from public\."WhatsAppConversation" where "tenantId" = \$1 and "leadId" = \$2/, () => [{ id: "c1" }]],
  ];
  it("needs no reason, as on the lead's own owner change; the history then says that none was given (owner's answer 19)", async () => {
    for (const reason of [undefined, null, "", "   "]) {
      answers(...assignable, on);
      session.reassign = [];
      expect(await assignChat(agent, "c1", reason === undefined ? { ownerId: "u-other" } : { ownerId: "u-other", reason })).toMatchObject({ pendingApproval: false, ownerName: "Ravi Other" });
      expect(session.reassign).toEqual([[agent, "LEAD", "lead-1", { newOwnerId: "u-other", reason: "No reason given" }]]);
    }
    // The same words the lead page's owner change records.
    expect(readFileSync("src/app/api/assignment/reassign/route.ts", "utf8")).toContain(`: "No reason given";`);
  });
  it("still refuses a request that isn't one, before anything is read", async () => {
    answers(on);
    await expect(assignChat(agent, "c1", { reason: "No person chosen" })).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    await expect(assignChat(agent, "c1", { ownerId: "u-other", reason: 7 })).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    await expect(assignChat(agent, "c1", { ownerId: "u-other", reason: "x".repeat(501) })).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    await expect(assignChat(agent, "c1", { ownerId: "u-other", reason: "Fine", more: true })).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    expect(db.calls).toEqual([]);
    expect(session.reassign).toEqual([]);
  });
  it("the window marks the reason optional and sends none when it is left empty", () => {
    const windows = readFileSync("src/components/whatsapp/inbox/inbox-windows.tsx", "utf8");
    expect(windows).toContain(`label="Reason (optional)"`);
    expect(windows).toContain(`<Button disabled={!picked || same} isLoading={saving}`);
    expect(windows).toContain(`reason: reason.trim() || undefined`);
    expect(windows).not.toMatch(/label="Reason" required/);
  });
  it("is never done by a partner login, nor is adding a lead", async () => {
    answers(on);
    await expect(assignChat(partner, "c1", { ownerId: "u-other", reason: "Mine now" })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(addLeadFromChat(partner, "c1", { name: "Gita" })).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(session.reassign).toEqual([]);
  });
  it("goes through the lead's own owner change, with the reason", async () => {
    answers(...assignable, on);
    expect(await assignChat(agent, "c1", { ownerId: "u-other", reason: " Speaks Tamil " })).toEqual({ pendingApproval: false, ownerName: "Ravi Other", visible: true });
    expect(session.reassign).toEqual([[agent, "LEAD", "lead-1", { newOwnerId: "u-other", reason: "Speaks Tamil" }]]);
    // No second kind of ownership: the chat's own row is never written.
    expect(asked(/update public\."WhatsAppConversation"|insert into public\."WhatsAppConversation"/)).toEqual([]);
  });
  it("is in one place in the code", () => {
    const source = readFileSync("src/lib/server/whatsapp/inbox.ts", "utf8");
    expect(source.match(/reassignRecordOwner\(/g)).toHaveLength(1);
    expect(source).toContain(`await assertCanChangeOwner(user as never, "LEAD", [conversation.leadId]);`);
    expect(source).not.toMatch(/update "Lead" set "ownerId"|"assigneeId"|"assignedTo"/);
  });
});

describe("a chat that isn't a lead yet opens the normal Create lead form (owner's answer 18)", () => {
  const chat = { name: "Gita Das", phone: "+91 98000 00001", phoneHidden: false };
  it("starts with the chat's number, the name WhatsApp gave and the source", () => {
    expect(leadDraftFromChat(chat)).toEqual({ initialData: { name: "Gita Das", phone: "+91 98000 00001", source: "WhatsApp" }, fixedPhone: { text: "+91 98000 00001", help: "This chat's WhatsApp number. It is saved with the lead." } });
  });
  it("suggests no name when all we have is a number, a username or our own placeholder", () => {
    for (const name of ["+91 98000 00001", "@gita", "Unknown customer", "Name hidden"]) expect(leadDraftFromChat({ ...chat, name }).initialData.name).toBe("");
  });
  it("a hidden number stays hidden: the form gets words, not digits, and the server fills it in", () => {
    const draft = leadDraftFromChat({ name: "Gita Das", phone: null, phoneHidden: true });
    expect(draft.initialData.phone).toBe("");
    expect(draft.fixedPhone?.text).toBe("Hidden from you");
    expect(JSON.stringify(draft)).not.toMatch(/[0-9]{4}/);
  });
  it("a chat known only by a username has no number: the form's own phone box stays", () => {
    expect(leadDraftFromChat({ name: "@gita", phone: null, phoneHidden: false }).fixedPhone).toBeUndefined();
  });
  it("the window is the leads page's own form, saved through the chat's address", () => {
    const windows = readFileSync("src/components/whatsapp/inbox/inbox-windows.tsx", "utf8");
    expect(windows).toContain(`import { LeadForm } from "@/app/dashboard/leads/lead-form";`);
    expect(windows).toMatch(/<LeadForm\s+initialData=\{draft\.initialData\} fixedPhone=\{draft\.fixedPhone\} saveUrl=\{`\/communications\/whatsapp\/chats\/\$\{chat\.id\}\/lead`\}/);
    expect(windows).toContain("onCancel={onClose}");
    // The form itself only gained two optional settings; without them it is the leads page's form as before.
    const form = readFileSync("src/app/dashboard/leads/lead-form.tsx", "utf8");
    expect(form).toContain("saveUrl={saveUrl}");
    expect(form).toContain("fixedPhone ? (");
  });
  const fields = [
    { key: "name", label: "Lead Name", type: "TEXT", isRequired: true, isCustom: false },
    { key: "phone", label: "Phone", type: "TEXT", isRequired: true, isCustom: false },
    { key: "status", label: "Status", type: "LEAD_STATUS", isRequired: true, isCustom: false },
    { key: "company", label: "Company", type: "TEXT", isRequired: false, isCustom: false },
    { key: "course", label: "Course", type: "SELECT", isRequired: true, isCustom: true },
    { key: "budget", label: "Budget", type: "NUMBER", isRequired: true, isCustom: true },
    { key: "agreed", label: "Agreed", type: "BOOLEAN", isRequired: true, isCustom: true },
    { key: "subjects", label: "Subjects", type: "MULTISELECT", isRequired: true, isCustom: true },
  ];
  it("the server holds the form's compulsory fields too, each with its own message", () => {
    expect(missingLeadFields(fields, { name: "  ", data: { subjects: [] } })).toEqual({ name: "Lead Name is required", course: "Course is required", subjects: "Subjects is required" });
    expect(missingLeadFields(fields, { name: "Gita", data: { course: "B.Com", subjects: ["Maths"] } })).toEqual({});
    // Custom values under either name the form may use; the phone and the status are never asked for here.
    expect(missingLeadFields(fields, { name: "Gita", customFields: { course: "B.Com", subjects: ["Maths"] }, phone: "", status: "" })).toEqual({});
  });
  it("refuses what isn't the form's shape before anything is read", async () => {
    answers(on);
    for (const input of [null, "Gita", ["Gita"], { name: 7 }, { name: "Gita", email: {} }]) await expect(addLeadFromChat(agent, "c1", input)).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    expect(db.calls).toEqual([]);
  });
  it("the server fills in the chat's number, whatever the form sent, under the chat's lock and the lock on the number", () => {
    const source = readFileSync("src/lib/server/whatsapp/inbox.ts", "utf8");
    expect(source).toContain(`phone: conversation.contactPhone ?? form.phone`);
    expect(source).toContain(`const conversation = await requireChat(tx, user, chatId, true);`);
    expect(source).toContain("`whatsapp-add-lead:${tenantId}:${conversation.contactPhone}`");
    expect(source).toContain(`{ tx: tx as never, afterCommit }, { creatorOwns: true }`);
  });
});

describe("where the page is", () => {
  const menu = () => {
    let result: ReturnType<typeof useNavigationItems> | null = null;
    const Probe = () => { result = useNavigationItems(); return null; };
    renderToStaticMarkup(createElement(Probe));
    return result!.items.map((item) => ({ name: item.name, href: item.href }));
  };
  it("in the main menu only for someone who has the chat button", () => {
    session.user = { id: "u1", tenantId: TENANT, role: { permissions: { modules: { leads: "full" } } } };
    expect(menu().map((item) => item.href)).not.toContain(INBOX_PATH);
    session.whatsapp = true;
    expect(menu()).toContainEqual({ name: "WhatsApp inbox", href: INBOX_PATH });
  });
  it("and for a partner login only when the workspace let partners chat", () => {
    session.user = { id: "p1", tenantId: TENANT, isPartner: true, role: { permissions: { isPartnerRole: true } } };
    expect(menu().map((item) => item.href)).not.toContain(INBOX_PATH);
    session.whatsapp = true;
    expect(menu().map((item) => item.href)).toContain(INBOX_PATH);
  });
  it("is named in the browser tab, and the settings page keeps its own name", () => {
    expect(titleForPath(INBOX_PATH)).toBe("WhatsApp inbox · Communications · Unnatify");
    expect(titleForPath("/dashboard/settings/messaging/whatsapp")).not.toContain("inbox");
  });
  it("uses the chat window's own thread and composer, not a copy, and the window links to it", () => {
    const page = readFileSync("src/components/whatsapp/inbox/inbox-page.tsx", "utf8");
    expect(page).toContain(`import { ChatThread } from "@/components/whatsapp/chat-thread";`);
    expect(page).not.toMatch(/ChatComposer|MessageBubble/);
    const corner = readFileSync("src/components/whatsapp/chat-window.tsx", "utf8");
    expect(corner).toContain("<Link href={INBOX_PATH} onClick={onClose}");
    // The corner window still gives the thread its close button; only the page leaves it out.
    expect(corner).toMatch(/<ChatThread key=\{chatId\} chatId=\{chatId\} onBack=\{\(\) => onChat\(null\)\} onChat=\{onChat\} onClose=\{onClose\}/);
  });
});
