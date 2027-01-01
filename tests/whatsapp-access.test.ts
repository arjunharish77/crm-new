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

import { chatScopeSql, closedLeads, leadOpenSql, mayUseWhatsApp, requireWhatsApp, whatsAppStateOf, writesThroughOpportunity, type ClosedLead, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { addChatSearch, chatButton, chatView, nameInChat, shownText, type ChatListRow } from "@/lib/server/whatsapp/conversations";
import { sendChatFile, sendChatMessage, sendDueMessages, SENDS_PER_MINUTE } from "@/lib/server/whatsapp/messages";
import { chatRecipients, ensureConversation, type Conversation } from "@/lib/server/whatsapp/store";
import { checkRateLimit } from "@/lib/server/rate-limit";

const answers = (...list: Answer[]) => { db.answers = list; db.calls = []; };
const wrote = (pattern: RegExp) => db.calls.filter((call) => pattern.test(call.sql));
beforeEach(() => { answers(); db.limit = { allowed: true }; vi.mocked(checkRateLimit).mockClear(); process.env.JWT_SECRET ??= "unit-test-secret-for-realtime-refs"; });

const TENANT = "t1";
const admin = { id: "u-admin", tenantId: TENANT, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } };
const agent = { id: "u-agent", tenantId: TENANT, isTenantAdmin: false, role: { permissions: { recordAccess: "OWN", modules: { leads: "write" } } } };
const leadsOnly = { ...agent, role: { permissions: { recordAccess: "OWN", modules: { leads: "write", opportunities: "none" } } } };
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

// Owner decision, 27 Dec 2026: an opportunity has the student's name, phone and email as its own, so it opens their chat.
describe("chats through an opportunity", () => {
  const role = (modules: Record<string, string>, recordAccess = "OWN", more: Record<string, unknown> = {}) => ({ ...agent, role: { permissions: { recordAccess, modules, ...more } } });
  const seller = role({ leads: "none", opportunities: "write" });
  const scopeOf = (user: WhatsAppUser, need?: "write") => { const values: unknown[] = [TENANT]; return { sql: chatScopeSql(user, values, need).replace(/\s+/g, " "), values }; };

  it("Opportunities is enough to use WhatsApp, at its own level, and never the admin's", () => {
    const viewer = role({ leads: "none", opportunities: "read" }), nobody = role({ leads: "none", opportunities: "none" });
    expect((["read", "write", "admin"] as const).map((need) => mayUseWhatsApp(seller, need))).toEqual([true, true, false]);
    expect((["read", "write"] as const).map((need) => mayUseWhatsApp(viewer, need))).toEqual([true, false]);
    expect(mayUseWhatsApp(nobody, "read")).toBe(false);
    // A partner login keeps to its leads: Opportunities opens nothing for it.
    const partnerSeller = { ...partner, role: { permissions: { isPartnerRole: true, modules: { leads: "none", opportunities: "write" } } } };
    expect(mayUseWhatsApp(partnerSeller, "read", true)).toBe(false);
    expect(chatScopeSql(partnerSeller, [TENANT])).toBe("false");
    expect(chatScopeSql(partner, [TENANT])).not.toContain("Opportunity");
  });
  it("the scope has the lead's rule, the opportunity's rule, or both, as the role says", () => {
    const only = scopeOf(seller);
    expect(only.sql).toMatch(/^exists \(select 1 from "Opportunity" op join "Lead" ol on ol\.id = op\."leadId" and ol\."tenantId" = \$1 and ol\."deletedAt" is null where op\."leadId" = c\."leadId" and op\."tenantId" = \$1 and op\."deletedAt" is null and op\."mergedIntoId" is null and \(op\."ownerId" = \$2/);
    expect(only.sql).not.toContain('from "Lead" l where');
    expect(only.values).toEqual([TENANT, agent.id]);
    const both = scopeOf(role({ leads: "write", opportunities: "write" }));
    expect(both.sql).toMatch(/^\(exists \(select 1 from "Lead" l where .* or exists \(select 1 from "Opportunity" op/);
    expect(scopeOf(leadsOnly).sql).not.toContain("Opportunity");
    expect(scopeOf(role({ leads: "none", opportunities: "none" })).sql).toBe("false");
    // Every opportunity, but no Leads: chats that aren't a lead's stay closed.
    expect(scopeOf(role({ leads: "none", opportunities: "read" }, "ALL")).sql).not.toContain("not exists");
  });
  it("sending asks for the module that may be edited: a lead someone may only look at doesn't open it", () => {
    const mixed = role({ leads: "read", opportunities: "write" });
    expect(scopeOf(mixed).sql).toContain('from "Lead" l where');
    expect(scopeOf(mixed, "write").sql).not.toContain('from "Lead" l where');
    expect(scopeOf(mixed, "write").sql).toContain('from "Opportunity" op');
    expect(scopeOf(role({ leads: "read", opportunities: "read" }, "ALL"), "write").sql).toBe("false");
  });
  it("someone who sees every lead is never asked about opportunities", async () => {
    expect([leadOpenSql(admin, [TENANT]), scopeOf(admin).values]).toEqual(["true", [TENANT]]);
    answers();
    expect((await closedLeads(tx as never, admin, [{ leadId: "l1", leadOpen: true }])).size + db.calls.length).toBe(0);
    expect(leadOpenSql(seller, [TENANT])).toBe("false");
  });

  const closed: ClosedLead = { opportunityId: "o1", title: "MBA admission", typeId: null, opportunityIds: new Set(["o1"]) };
  const row = { id: "c1", leadId: "l1", leadName: "Asha Rao", ownerName: "Nikhil Owner", contactName: "asha_r", contactUsername: null, contactPhone: "+911234567890", numberId: "n1", numberPhone: "+91 80311 49050", numberName: null, lastMessageAt: null, lastInboundAt: null, unread: false, preview: "hello", previewKind: "TEXT", previewDirection: "IN", previewStatus: "RECEIVED", previewSnapshot: null, previewSource: "USER", previewOpportunityTypeId: null, leadOpen: false } as unknown as ChatListRow;

  it("the chat links to the opportunity changed last, and one of none they can open links nowhere", async () => {
    answers([/from "Opportunity" op/, () => [{ id: "o2", leadId: "l1", title: "MBA", typeId: "t" }, { id: "o1", leadId: "l1", title: "BBA", typeId: null }]]);
    const found = await closedLeads(tx as never, seller, [{ leadId: "l1", leadOpen: false }, { leadId: "l2", leadOpen: false }, { leadId: "l3", leadOpen: true }, { leadId: null, leadOpen: false }]);
    expect([...found.keys()]).toEqual(["l1", "l2"]);
    expect(found.get("l1")).toEqual({ opportunityId: "o2", title: "MBA", typeId: "t", opportunityIds: new Set(["o2", "o1"]) });
    expect(found.get("l2")).toMatchObject({ opportunityId: null, title: null });
    expect(db.calls[0].sql).toContain('order by op."updatedAt" desc');
  });
  it("shows the student's name and phone with the opportunity, never the owner; an open lead is shown as before", () => {
    const view = chatView(seller, row, false, undefined, new Map([["l1", closed]]));
    expect(view).toMatchObject({ name: "Asha Rao", ownerName: null, leadClosed: true, opportunityId: "o1", opportunityTitle: "MBA admission", leadId: "l1", phoneHidden: false });
    expect(view.phone).toBeTruthy();
    expect(JSON.stringify(view)).not.toMatch(/Nikhil/);
    expect(chatView(agent, row, false, undefined, new Map())).toMatchObject({ name: "Asha Rao", ownerName: "Nikhil Owner" });
    expect(chatView(agent, row, false, undefined, new Map())).not.toHaveProperty("leadClosed");
    // A hidden number stays hidden, also when it was typed into the title.
    const noPhone = role({ leads: "none", opportunities: "write" }, "OWN", { fieldPermissions: { leads: { phone: "hidden" } } });
    expect(JSON.stringify(chatView(noPhone, row, true, undefined, new Map([["l1", { ...closed, title: "+91 12345 67890" }]])))).not.toMatch(/12345/);
  });
  it("a hidden name or title is left out, as on the opportunity itself", () => {
    const seen = (fieldPermissions: Record<string, unknown>) => chatView(role({ leads: "none", opportunities: "write" }, "OWN", { fieldPermissions }), row, false, undefined, new Map([["l1", closed]]));
    expect(seen({ opportunities: { title: "hidden" } })).toMatchObject({ name: "Asha Rao", opportunityTitle: null });
    expect(JSON.stringify(seen({ leads: { name: "hidden" } }))).not.toMatch(/Asha|asha/);
  });
  it("a search finds the student by name, unless names are hidden", () => {
    const search = (user: WhatsAppUser) => { const where: string[] = [], values: unknown[] = [TENANT]; addChatSearch(where, values, user, "Asha"); return where[0].replace(/\s+/g, " "); };
    for (const user of [seller, agent, admin]) expect(search(user)).toMatch(/^\(ld\.name ilike \$2 or c\."contactName"/);
    expect(search(role({ leads: "none", opportunities: "write" }, "OWN", { fieldPermissions: { leads: { name: "hidden" } } }))).toBe("false");
  });
  it("starting from an opportunity asks for that opportunity, of that lead, that they may edit", async () => {
    answers([/from "Opportunity" op/, () => [{}]]);
    expect(await writesThroughOpportunity(tx as never, seller, "l1", "o1")).toBe(true);
    expect(db.calls[0].params).toEqual([TENANT, "l1", agent.id, "o1"]);
    expect(await writesThroughOpportunity(tx as never, role({ leads: "read", opportunities: "read" }), "l1", "o1")).toBe(false);
    expect(await writesThroughOpportunity(tx as never, partner as never, "l1", "o1")).toBe(false);
  });
});

describe("a chat whose lead was deleted", () => {
  it("is shown to the people who look after unknown numbers, not hidden with its lead", () => {
    const forAdmin = chatScopeSql(admin, [TENANT]);
    // The lead being there is what counts, not the chat still pointing at one.
    expect(forAdmin).toContain(`not exists (select 1 from "Lead" x where x.id = c."leadId" and x."tenantId" = $1 and x."deletedAt" is null)`);
    expect(forAdmin).not.toContain(`c."leadId" is null`);
    const values: unknown[] = [TENANT];
    const forAgent = chatScopeSql(leadsOnly, values);
    expect(forAgent.startsWith("exists (") && forAgent.includes(`l."deletedAt" is null`) && !forAgent.includes("not exists (select 1 from \"Lead\" x")).toBe(true);
    expect(values).toEqual([TENANT, agent.id]);
  });

  const chat = (leadId: string | null): Conversation => ({ id: "c1", tenantId: TENANT, numberId: "n1", contactUserId: null, contactPhone: "+919800000001", contactName: "Gita", contactUsername: null, leadId, optedOutAt: null, lastInboundAt: null, lastMessageAt: null });
  const contact = { userId: null, phone: "+919800000001", name: "Gita", username: null };
  const found = (leadId: string | null, live: boolean, leadsWithNumber: string[]): Answer[] => [
    [/update public\."WhatsAppConversation" c set "contactUserId"/, () => [chat(leadId)]],
    [/from public\."WhatsAppConversation" c where c\."tenantId" = \$1 and c\."numberId" = \$2\s+and \(c\."contactUserId" = \$3/, () => [chat(leadId)]],
    [/select 1 from "Lead" where "tenantId" = \$1 and id = \$2 and "deletedAt" is null/, () => (live ? [{}] : [])],
    // A lead merged into another no longer has the number (audit Jan 2027, INT-07): the look-up names both conditions.
    [/select id from "Lead" where "tenantId" = \$1 and "deletedAt" is null and "mergedIntoId" is null and regexp_replace/, () => leadsWithNumber.map((id) => ({ id }))],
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

describe("a chat's name", () => {
  const reader = (fields: object) => ({ id: "u1", tenantId: "t1", permissionTemplates: [{ permissions: { fieldPermissions: { lead: fields } } }] }) as never;
  it("doesn't show the number a nameless customer was saved under to somebody who may not see numbers", () => {
    expect(nameInChat(reader({ phone: "hidden" }), "+91 98765 43210")).toBeNull();
    expect(nameInChat(reader({ phone: "hidden" }), "Demo Student")).toBe("Demo Student");
    expect(nameInChat(reader({}), "+91 98765 43210")).toBe("+91 98765 43210");
  });
});
