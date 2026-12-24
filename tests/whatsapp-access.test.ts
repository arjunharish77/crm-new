import { beforeEach, describe, expect, it, vi } from "vitest";

// No database here: a stand-in transaction answers each statement by what it reads or writes.
type Answer = [RegExp, (params: unknown[]) => unknown[]];
const db = vi.hoisted(() => ({ answers: [] as Array<[RegExp, (params: unknown[]) => unknown[]]>, calls: [] as Array<{ sql: string; params: unknown[] }>, limit: { allowed: true } }));
const run = (sql: string, params: unknown[] = []) => {
  db.calls.push({ sql, params });
  return db.answers.find(([pattern]) => pattern.test(sql))?.[1](params) ?? [];
};
const tx = { query: async (sql: string, params?: unknown[]) => { const rows = run(sql, params); return { rows, rowCount: rows.length }; } };
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_user: unknown, work: (client: typeof tx) => unknown) => work(tx) }));
vi.mock("@/lib/db/query", async (original) => ({
  ...(await original<typeof import("@/lib/db/query")>()),
  queryAsSystem: async (sql: string, params?: unknown[]) => run(sql, params),
  queryOneAsSystem: async (sql: string, params?: unknown[]) => run(sql, params)[0] ?? null,
  executeAsSystem: async (sql: string, params?: unknown[]) => run(sql, params).length,
  execute: async (sql: string, params?: unknown[]) => run(sql, params).length,
}));
vi.mock("@/lib/server/rate-limit", async (original) => ({ ...(await original<typeof import("@/lib/server/rate-limit")>()), checkRateLimit: vi.fn(async () => ({ ...db.limit, remaining: 0, resetSeconds: 60 })) }));

import { chatScopeSql, mayUseWhatsApp, requireWhatsApp, whatsAppStateOf } from "@/lib/server/whatsapp/access";
import { chatButton, shownText } from "@/lib/server/whatsapp/conversations";
import { sendChatFile, sendChatMessage, sendDueMessages, SENDS_PER_MINUTE } from "@/lib/server/whatsapp/messages";
import { chatRecipients, ensureConversation, type Conversation } from "@/lib/server/whatsapp/store";
import { checkRateLimit } from "@/lib/server/rate-limit";

const answers = (...list: Answer[]) => { db.answers = list; db.calls = []; };
const wrote = (pattern: RegExp) => db.calls.filter((call) => pattern.test(call.sql));
beforeEach(() => { answers(); db.limit = { allowed: true }; vi.mocked(checkRateLimit).mockClear(); process.env.JWT_SECRET ??= "unit-test-secret-for-realtime-refs"; });

const TENANT = "t1";
const admin = { id: "u-admin", tenantId: TENANT, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } };
const agent = { id: "u-agent", tenantId: TENANT, isTenantAdmin: false, role: { permissions: { recordAccess: "OWN", modules: { leads: "write" } } } };
const partner = { id: "u-partner", tenantId: TENANT, isPartner: true, role: { permissions: { isPartnerRole: true, recordAccess: "OWN", modules: { leads: "write" } } } };

describe("when WhatsApp is on", () => {
  const snapshot = (status: string | null, more: Record<string, unknown> = {}) => ({ emergencyStop: false, tenantStatus: "ACTIVE", entitlements: status ? { COMMUNICATIONS_WHATSAPP: { status } } : {}, domainsEnabled: false, ...more }) as never;
  it("follows the workspace's own switch", () => {
    expect([whatsAppStateOf(snapshot("ENABLED")), whatsAppStateOf(snapshot(null)), whatsAppStateOf(snapshot("DISABLED")), whatsAppStateOf(snapshot("SUSPENDED"))]).toEqual(["ON", "OFF", "OFF", "OFF"]);
  });
  it("is paused, not off, by the emergency stop or an inactive workspace, for a workspace that has it", () => {
    expect([whatsAppStateOf(snapshot("ENABLED", { emergencyStop: true })), whatsAppStateOf(snapshot("ENABLED", { tenantStatus: "SUSPENDED" }))]).toEqual(["PAUSED", "PAUSED"]);
  });
  it("stays off during the emergency stop for a workspace that never had it: nobody connects an account then", async () => {
    expect([whatsAppStateOf(snapshot(null, { emergencyStop: true })), whatsAppStateOf(snapshot("DISABLED", { emergencyStop: true })), whatsAppStateOf(snapshot(null, { tenantStatus: "SUSPENDED" }))]).toEqual(["OFF", "OFF", "OFF"]);
    // The row the gates read: the stop is on, and the workspace has no WhatsApp switch.
    answers([/./, () => [{ present: true, stopActive: true, tenantStatus: "ACTIVE", entitlements: {}, domainsEnabled: false }]]);
    await expect(requireWhatsApp(tx as never, admin, "admin")).rejects.toMatchObject({ code: "WHATSAPP_OFF" });
  });
});

describe("partner logins", () => {
  // The gate's row with WhatsApp switched on for the workspace, then the workspace's own choice for partners.
  const gate = { present: true, stopActive: false, tenantStatus: "ACTIVE", entitlements: { COMMUNICATIONS_WHATSAPP: { status: "ENABLED" } }, domainsEnabled: false };
  const workspace = (partnerAccess: boolean | null): Answer[] => [
    [/"WhatsAppSettings"/, () => (partnerAccess === null ? [] : [{ partnerAccess }])],
    [/./, () => [gate]],
  ];

  it("don't get WhatsApp unless the workspace turned it on (owner, 24 Dec 2026: an option, off by default)", async () => {
    expect([mayUseWhatsApp(partner, "read"), mayUseWhatsApp(partner, "write"), mayUseWhatsApp({ ...agent, role: partner.role }, "read"), mayUseWhatsApp(agent, "write"), mayUseWhatsApp(agent, "admin"), mayUseWhatsApp(admin, "admin")]).toEqual([false, false, false, true, false, true]);
    // Never set, and set to off: refused either way.
    answers(...workspace(null));
    await expect(requireWhatsApp(tx as never, partner, "read")).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    answers(...workspace(false));
    await expect(requireWhatsApp(tx as never, partner, "write")).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  });
  it("get chats and sending, never the admin level, once the workspace turned it on", async () => {
    expect([mayUseWhatsApp(partner, "read", true), mayUseWhatsApp(partner, "write", true), mayUseWhatsApp(partner, "admin", true)]).toEqual([true, true, false]);
    answers(...workspace(true));
    expect(await requireWhatsApp(tx as never, partner, "read")).toBe(TENANT);
    expect(await requireWhatsApp(tx as never, partner, "write")).toBe(TENANT);
    // The admin level is refused before the database is asked.
    answers(...workspace(true));
    await expect(requireWhatsApp(tx as never, partner, "admin")).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(db.calls).toEqual([]);
    // A partner without Leads access gets nothing from the switch.
    answers(...workspace(true));
    await expect(requireWhatsApp(tx as never, { ...partner, role: { permissions: { isPartnerRole: true, modules: { leads: "none" } } } }, "read")).rejects.toMatchObject({ code: "NOT_ALLOWED" });
  });
  it("keep to their own leads when it is on: the chat scope is the lead's, and unlinked chats stay with admins", () => {
    const values: unknown[] = [TENANT];
    const scope = chatScopeSql(partner, values);
    expect(scope).toMatch(/^exists \(select 1 from "Lead" l where/);
    expect(scope).not.toContain("not exists");
    expect(values).toContain(partner.id);
  });
  it("the staff's own access never reads the partner switch", async () => {
    answers(...workspace(false));
    expect(await requireWhatsApp(tx as never, agent, "write")).toBe(TENANT);
    expect(wrote(/"WhatsAppSettings"/)).toEqual([]);
  });
  it("see no chat button and no count, without an error, while it is off", async () => {
    answers(...workspace(false));
    expect(await chatButton(partner)).toEqual({ enabled: false });
  });
});

describe("a chat whose lead was deleted", () => {
  it("is shown to the people who look after unknown numbers, not hidden with its lead", () => {
    const forAdmin = chatScopeSql(admin, [TENANT]);
    // The lead being there is what counts, not the chat still pointing at one.
    expect(forAdmin).toContain(`not exists (select 1 from "Lead" x where x.id = c."leadId" and x."tenantId" = $1 and x."deletedAt" is null)`);
    expect(forAdmin).not.toContain(`c."leadId" is null`);
    const values: unknown[] = [TENANT];
    const forAgent = chatScopeSql(agent, values);
    expect(forAgent.startsWith("exists (") && forAgent.includes(`l."deletedAt" is null`) && !forAgent.includes("not exists (select 1 from \"Lead\" x")).toBe(true);
    expect(values).toEqual([TENANT, agent.id]);
  });

  const chat = (leadId: string | null): Conversation => ({ id: "c1", tenantId: TENANT, numberId: "n1", contactUserId: null, contactPhone: "+919800000001", contactName: "Gita", contactUsername: null, leadId, optedOutAt: null, lastInboundAt: null, lastMessageAt: null });
  const contact = { userId: null, phone: "+919800000001", name: "Gita", username: null };
  const found = (leadId: string | null, live: boolean, leadsWithNumber: string[]): Answer[] => [
    [/update public\."WhatsAppConversation" c set "contactUserId"/, () => [chat(leadId)]],
    [/from public\."WhatsAppConversation" c where c\."tenantId" = \$1 and c\."numberId" = \$2\s+and \(c\."contactUserId" = \$3/, () => [chat(leadId)]],
    [/select 1 from "Lead" where "tenantId" = \$1 and id = \$2 and "deletedAt" is null/, () => (live ? [{}] : [])],
    [/select id from "Lead" where "tenantId" = \$1 and "deletedAt" is null and regexp_replace/, () => leadsWithNumber.map((id) => ({ id }))],
  ];
  const unlinked = /update public\."WhatsAppConversation" set "leadId" = null/;

  it("goes back to the unknown numbers when the customer writes again", async () => {
    answers(...found("deleted-lead", false, []));
    expect((await ensureConversation(tx as never, TENANT, "n1", contact)).leadId).toBeNull();
    expect(wrote(unlinked).map((call) => call.params)).toEqual([[TENANT, "c1"]]);
  });
  it("or to the one lead that has the number now", async () => {
    answers(...found("deleted-lead", false, ["new-lead"]));
    expect((await ensureConversation(tx as never, TENANT, "n1", contact)).leadId).toBe("new-lead");
  });
  it("while a chat whose lead is there stays on it", async () => {
    answers(...found("lead-1", true, ["lead-2"]));
    expect((await ensureConversation(tx as never, TENANT, "n1", contact)).leadId).toBe("lead-1");
    expect(wrote(unlinked)).toEqual([]);
  });
  it("is nobody's own: the notice goes to the admins, not to the deleted lead's owner", async () => {
    answers([/from "Lead" l join "User" u on u\.id = l\."ownerId"/, () => [{ id: "owner" }]], [/from "User" u join "Role" r/, () => [{ id: "u-admin" }]]);
    await chatRecipients(tx as never, TENANT, "lead-1");
    expect(wrote(/from "Lead" l join "User" u/)[0].sql).toContain(`l."deletedAt" is null`);
  });
});

describe("message text for someone who may not see lead names", () => {
  const hidden = { id: "u1", tenantId: TENANT, role: { permissions: { fieldPermissions: { leads: { name: "hidden" } } } } };
  it("has neither the lead's whole name nor the first name a template greets them by", () => {
    const shown = shownText(hidden, "Hi Asha, Asha Rao's fee is due. Ashan and ASHA are other words.", "Asha Rao");
    expect(shown).toBe("Hi [name hidden], [name hidden]'s fee is due. Ashan and ASHA are other words.");
    expect(shownText(hidden, "नमस्ते आशा, आशाजी नहीं", "आशा राव")).toBe("नमस्ते [name hidden], आशाजी नहीं");
  });
  it("is left as it is for everyone else, and when there is no lead", () => {
    expect(shownText(agent, "Hi Asha", "Asha Rao")).toBe("Hi Asha");
    expect([shownText(hidden, "Hi Asha", null), shownText(hidden, null, "Asha Rao"), shownText(hidden, "Hi A", "A B")]).toEqual(["Hi Asha", null, "Hi A"]);
  });
});

describe("sending", () => {
  it("is limited for each person at a rate normal chatting never reaches, before anything is stored", async () => {
    db.limit = { allowed: false };
    await expect(sendChatMessage(agent, "c1", { kind: "TEXT", body: "Hi", idempotencyKey: "aaaaaaaaaaaa" })).rejects.toMatchObject({ code: "SENDING_TOO_FAST", status: 429 });
    const form = new FormData();
    form.set("file", new File([new Uint8Array([1])], "a.pdf")); form.set("caption", ""); form.set("idempotencyKey", "aaaaaaaaaaaa");
    await expect(sendChatFile(agent, "c1", form)).rejects.toMatchObject({ code: "SENDING_TOO_FAST" });
    expect(db.calls).toEqual([]);
    expect(vi.mocked(checkRateLimit).mock.calls.map(([options]) => options)).toEqual([{ key: "whatsapp-send:u-agent", limit: SENDS_PER_MINUTE, windowSeconds: 60 }, { key: "whatsapp-send:u-agent", limit: SENDS_PER_MINUTE, windowSeconds: 60 }]);
    expect(SENDS_PER_MINUTE).toBeGreaterThanOrEqual(60);
  });

  it("tells an open chat when a send was closed as not confirmed", async () => {
    answers(
      [/set status = 'UNKNOWN', "errorCode" = 'NO_ANSWER'/, () => [{ tenantId: TENANT, conversationId: "c1" }, { tenantId: TENANT, conversationId: "c1" }]],
      [/select c\."id", c\."tenantId"/, () => [{ id: "c1", tenantId: TENANT, numberId: "n1", leadId: null }]],
    );
    expect(await sendDueMessages()).toEqual({ sent: 0, unconfirmed: 2 });
    const told = wrote(/pg_notify/).map((call) => JSON.parse(String(call.params[1])));
    // Once for the chat, however many of its messages were closed.
    expect(told.filter((item) => item.e === "WHATSAPP" && item.i === "c1")).toHaveLength(1);
    expect(told.some((item) => item.i === "inbox")).toBe(true);
  });
});
