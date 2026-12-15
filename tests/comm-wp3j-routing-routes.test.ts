import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P3 WP-3J: the routing-rule routes and service against an in-memory stand-in for the
// tables (the database trigger's version bump and version row are mirrored here; the real trigger is
// proved natively by scripts/comm-routing-rules-smoke.ts). Covers: Tenant Admin only and the WP-A gate;
// ordering and reorder; versioning with expectedVersion; only live SHARED senders that allow every
// category; unknown keys refused; another workspace's ids are 404; one audit row per write; the preview
// runs the real resolver (explicit wins, rule, drifted domain on the rule's sender, default, no rule).

const auth = vi.hoisted(() => ({ requireTenantAdmin: vi.fn(), requireInternalUser: vi.fn() }));
const audit = vi.hoisted(() => ({ rows: [] as any[], writeAuditRow: vi.fn() }));
const gates = vi.hoisted(() => {
  class CommGateError extends Error {
    status = 403;
    constructor(readonly code: string) { super(code); }
  }
  return { CommGateError, assertCommunicationAction: vi.fn(), loadTenantCommunicationGateSnapshot: vi.fn() };
});

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  rules: [] as Row[], versions: [] as Row[], senders: [] as Row[], permissions: [] as Row[], defaults: [] as Row[], domains: [] as Row[],
  users: [] as Row[], roles: [] as Row[], teams: [] as Row[], leads: [] as Row[], statements: [] as string[],
}));
const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();
const CONTENT = ["name", "description", "priority", "categories", "conditions", "senderId", "status"];

function applyRuleUpdate(row: Row, patch: Row, actor: string) {
  if (row.status === "ARCHIVED") throw Object.assign(new Error("ROUTING_RULE_ARCHIVED"), { code: "42501" });
  const changed = CONTENT.some(key => key in patch && JSON.stringify(patch[key]) !== JSON.stringify(row[key]));
  if ("senderId" in patch && patch.senderId !== row.senderId || (patch.status === "ACTIVE" && row.status !== "ACTIVE")) {
    const sender = db.senders.find(s => s.tenantId === row.tenantId && s.id === (patch.senderId ?? row.senderId));
    if (!sender || sender.kind !== "SHARED" || sender.status === "ARCHIVED") throw new Error("ROUTING_SENDER_NOT_SHARED");
  }
  Object.assign(row, patch, { updatedBy: actor });
  if (changed) {
    row.version += 1;
    db.versions.push({ ...row, ruleId: row.id, changedBy: actor, createdAt: new Date().toISOString() });
  }
  return row;
}

function run(sql: string, p: any[] = []): { rowCount: number; rows: Row[] } {
  const s = norm(sql);
  db.statements.push(s);
  const out = (rows: Row[]) => ({ rowCount: rows.length, rows: rows.map(row => ({ ...row })) });
  const live = (tenant: string) => db.rules.filter(r => r.tenantId === tenant && r.status !== "ARCHIVED").sort((a, b) => a.priority - b.priority);
  if (/pg_advisory_xact_lock/.test(s)) return out([]);
  if (/to_regclass\('public."CommunicationRoutingRule"'\)/.test(s)) return out([{ present: true }]);
  // rules
  if (/from "CommunicationRoutingRule" r where r."tenantId" = \$1 and r.channel = 'EMAIL' and r.status <> 'ARCHIVED'/.test(s)) return out(live(p[0]));
  if (/from "CommunicationRoutingRule" r where r."tenantId" = \$1 and r.id = \$2 for update/.test(s)) return out(db.rules.filter(r => r.tenantId === p[0] && r.id === p[1]));
  if (/from "CommunicationRoutingRule" where "tenantId" = \$1 and channel = 'EMAIL' and status = 'ACTIVE'/.test(s)) return out(live(p[0]).filter(r => r.status === "ACTIVE"));
  if (/^select id from "CommunicationRoutingRule" where "tenantId" = \$1 and id = \$2/.test(s)) return out(db.rules.filter(r => r.tenantId === p[0] && r.id === p[1]));
  if (/^insert into "CommunicationRoutingRule"/.test(s)) {
    const sender = db.senders.find(x => x.tenantId === p[1] && x.id === p[7]);
    if (!sender || sender.kind !== "SHARED" || sender.status === "ARCHIVED") throw new Error("ROUTING_SENDER_NOT_SHARED");
    const row = { id: p[0], tenantId: p[1], channel: "EMAIL", name: p[2], description: p[3], priority: p[4], categories: p[5], conditions: JSON.parse(p[6]), senderId: p[7], status: p[8], version: 1, fallbackPolicy: "NONE", createdBy: p[9], updatedBy: p[9], createdAt: new Date(), updatedAt: new Date() };
    db.rules.push(row);
    db.versions.push({ ...row, ruleId: row.id, changedBy: p[9], createdAt: new Date().toISOString() });
    return out([row]);
  }
  if (/^update "CommunicationRoutingRule" set name = \$3/.test(s)) {
    const row = db.rules.find(r => r.tenantId === p[0] && r.id === p[1])!;
    return out([applyRuleUpdate(row, { name: p[2], description: p[3], categories: p[4], conditions: JSON.parse(p[5]), senderId: p[6], status: p[7] }, p[8])]);
  }
  if (/^update "CommunicationRoutingRule" set status = 'ARCHIVED'/.test(s)) {
    const row = db.rules.find(r => r.tenantId === p[0] && r.id === p[1])!;
    return out([applyRuleUpdate(row, { status: "ARCHIVED", priority: null }, p[2])]);
  }
  if (/^update "CommunicationRoutingRule" set priority = \$3/.test(s)) {
    const row = db.rules.find(r => r.tenantId === p[0] && r.id === p[1])!;
    return out([applyRuleUpdate(row, { priority: p[2] }, p[3])]);
  }
  if (/from "CommunicationRoutingRuleVersion"/.test(s)) return out(db.versions.filter(v => v.tenantId === p[0] && v.ruleId === p[1]).sort((a, b) => b.version - a.version));
  // senders (WP-G statements)
  if (/^select id, kind, status, categories from "SenderIdentity"/.test(s)) return out(db.senders.filter(x => x.tenantId === p[0] && x.id === p[1]));
  if (/^select "personalSendersEnabled"/.test(s)) return out([]);
  if (/^select category, "senderId" from "CommunicationSenderDefault"/.test(s)) return out(db.defaults.filter(r => r.tenantId === p[0]));
  if (/^select "senderId" from "CommunicationSenderDefault"/.test(s)) return out(db.defaults.filter(r => r.tenantId === p[0] && r.category === p[1]));
  if (/from "SenderIdentity" s where s."tenantId" = \$1 and s.kind is not null and s.id = any/.test(s)) return out(db.senders.filter(r => r.tenantId === p[0] && p[1].includes(r.id)));
  if (/from "SenderIdentity" s where s."tenantId" = \$1 and s.kind is not null and s.status <> 'ARCHIVED'/.test(s)) return out(db.senders.filter(r => r.tenantId === p[0] && r.status !== "ARCHIVED"));
  if (/from "CommunicationSenderPermission" where "tenantId" = \$1 and "senderId" = any/.test(s)) return out(db.permissions.filter(r => r.tenantId === p[0] && p[1].includes(r.senderId)));
  if (/from "CommunicationDomain" d join "CommunicationSesTenant"/.test(s)) return out(db.domains.filter(d => d.tenantId === p[0]));
  if (/^select address from "CommunicationReplyToAddress"/.test(s)) return out([]);
  if (/^select lower\(email\) as email from "User"/.test(s)) return out([]);
  if (/^select email, "roleId", "teamId"::text/.test(s)) return out(db.users.filter(u => u.id === p[0] && u.tenantId === p[1]));
  if (/^select "teamId"::text as "teamId" from "TeamMember"/.test(s)) return out([]);
  if (/^select u.id, u."roleId", u."teamId"::text as "teamId", t.department/.test(s)) return out(db.users.filter(u => u.tenantId === p[0] && p[1].includes(u.id)).map(u => ({ id: u.id, roleId: u.roleId, teamId: u.teamId, department: u.department ?? null })));
  // preview / list helpers
  if (/^select u.id, r.permissions from "User" u left join "Role" r/.test(s)) return out(db.users.filter(u => u.tenantId === p[0] && u.id === p[1]).map(u => ({ id: u.id, permissions: db.roles.find(r => r.id === u.roleId)?.permissions ?? null })));
  if (/^select \* from "Lead" where "tenantId" = \$1 and id = \$2/.test(s)) return out(db.leads.filter(l => l.tenantId === p[0] && l.id === p[1]));
  if (/^select id, name from "User"/.test(s)) return out(db.users.filter(u => u.tenantId === p[0]).map(u => ({ id: u.id, name: u.name })));
  if (/from "Team"/.test(s)) return out(db.teams.filter(t => t.tenantId === p[0]));
  if (/from "Role" r/.test(s)) return out(db.roles.filter(r => r.tenantId === p[0]));
  if (/from "MarketingCampaign"/.test(s) || /from "AutomationV2"/.test(s)) return out([]);
  throw new Error(`unhandled SQL in test: ${s.slice(0, 160)}`);
}

const contexts = vi.hoisted(() => [] as Array<{ id: string; tenantId: string }>);
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (context: { id: string; tenantId: string }, work: (tx: any) => Promise<unknown>) => {
    contexts.push(context);
    const saved = JSON.stringify({ ...db, statements: [] });
    try {
      return await work({ query: async (sql: string, params: any[]) => run(sql, params) });
    } catch (error) {
      const restored = JSON.parse(saved);
      for (const key of Object.keys(restored)) if (key !== "statements") (db as any)[key] = restored[key];
      throw error;
    }
  }),
}));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/audit-write", () => audit);
vi.mock("@/lib/server/comm-gates", () => gates);

import { GET as listRoute, POST as createRoute } from "@/app/api/communications/routing-rules/route";
import { PATCH as patchRoute, DELETE as archiveRoute } from "@/app/api/communications/routing-rules/[id]/route";
import { GET as versionsRoute } from "@/app/api/communications/routing-rules/[id]/versions/route";
import { PUT as orderRoute } from "@/app/api/communications/routing-rules/order/route";
import { POST as previewRoute } from "@/app/api/communications/routing-rules/preview/route";
import { setSenderGate } from "@/lib/server/comm-senders";

const T = "tenant-a";
const OTHER = "tenant-b";
const admin = { id: "u-admin", tenantId: T, isTenantAdmin: true, email: "admin@acme.com" };
const req = (method: string, body?: unknown) => new Request("http://localhost/api/communications/routing-rules", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const verified = (id: string, tenantId: string, over: Row = {}) => ({ id, tenantId, domain: "acme.com", displayDomain: "acme.com", state: "VERIFIED", verifiedForSending: true, dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS", associationPresent: true, driftCodes: [], sesTenantState: "ACTIVE", sesTenantSendingStatus: "ENABLED", ...over });
const shared = (id: string, over: Row = {}) => ({ id, tenantId: T, kind: "SHARED", status: "ACTIVE", name: id, address: `${id}@acme.com`, domainId: "dom-a", ownerUserId: null, categories: ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"], replyToAddress: null, ...over });
const ruleBody = (over: Row = {}) => ({ name: "Website leads", categories: ["BUSINESS_COMMUNICATION"], conditions: [{ field: "lead.source", operator: "equals", value: "Website" }], senderId: "admissions", ...over });

beforeEach(() => {
  Object.assign(db, {
    rules: [], versions: [], statements: [],
    senders: [shared("admissions"), shared("sales"), shared("fallback"), shared("tx-only", { categories: ["TRANSACTIONAL"] }), shared("off", { status: "DISABLED" }),
      { ...shared("alice"), kind: "PERSONAL", ownerUserId: "u-alice", address: "alice@acme.com" }, shared("b-sender", { tenantId: OTHER, domainId: "dom-b" })],
    permissions: [{ tenantId: T, senderId: "sales", principalType: "ROLE", principalId: "role-sales" }, { tenantId: T, senderId: "fallback", principalType: "ROLE", principalId: "role-sales" }],
    defaults: [{ tenantId: T, category: "BUSINESS_COMMUNICATION", senderId: "fallback" }],
    domains: [verified("dom-a", T), verified("dom-b", OTHER)],
    users: [
      { id: "u-admin", tenantId: T, email: "admin@acme.com", roleId: "role-admin", teamId: null, name: "Admin" },
      { id: "u-bob", tenantId: T, email: "bob@acme.com", roleId: "role-sales", teamId: "team-n", name: "Bob", department: "Admissions" },
    ],
    roles: [{ id: "role-admin", tenantId: T, name: "Admin", permissions: { modules: { admin: "full" } } }, { id: "role-sales", tenantId: T, name: "Sales", permissions: { modules: {} } }],
    teams: [{ id: "team-n", tenantId: T, name: "North" }],
    leads: [{ id: "lead-1", tenantId: T, source: "Website", ownerId: "u-bob", email: "x@y.z" }, { id: "lead-2", tenantId: T, source: "Referral", ownerId: "u-bob" }],
  });
  audit.rows = [];
  audit.writeAuditRow.mockImplementation(async (actor: Row, row: Row) => { audit.rows.push({ actor, ...row }); });
  auth.requireTenantAdmin.mockResolvedValue(admin);
  contexts.length = 0;
  setSenderGate({
    assertManage: async (user: any) => { if (!user.isTenantAdmin) throw new gates.CommGateError("FORBIDDEN"); },
    assertUse: async () => undefined,
  });
});

const create = async (over: Row = {}) => {
  const response = await createRoute(req("POST", ruleBody(over)));
  return { response, body: await response.json() };
};

describe("routing rules: Tenant Admin only, audited", () => {
  it("non-admins are refused by the route and by the gate; nothing written", async () => {
    auth.requireTenantAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await createRoute(req("POST", ruleBody()))).status).toBe(403);
    auth.requireTenantAdmin.mockResolvedValueOnce({ ...admin, isTenantAdmin: false });
    const refused = await createRoute(req("POST", ruleBody()));
    expect(refused.status).toBe(403);
    expect((await refused.json()).errorCode).toBe("FORBIDDEN");
    expect(db.rules).toEqual([]);
    expect(audit.rows).toEqual([]);
  });

  it("create: version 1 with its version row, placed last, one audit row; the workspace comes from the session", async () => {
    const { response, body } = await create();
    expect(response.status).toBe(201);
    expect(body).toMatchObject({ version: 1, priority: 10, status: "ACTIVE" });
    expect((await create({ name: "Second" })).body.priority).toBe(20);
    expect(db.versions.map(v => [v.ruleId, v.version])).toEqual([[body.id, 1], [db.rules[1].id, 1]]);
    expect(audit.rows.map(r => r.action)).toEqual(["COMMUNICATION_ROUTING_RULE_CREATED", "COMMUNICATION_ROUTING_RULE_CREATED"]);
    expect(audit.rows[0]).toMatchObject({ entityType: "CommunicationRoutingRule", entityId: body.id, after: { senderId: "admissions", version: 1 } });
    expect(contexts.every(c => c.tenantId === T)).toBe(true);
  });

  it("refuses bad input: unknown keys (version, priority, tenant), conditions, categories, channels", async () => {
    for (const extra of [{ version: 9 }, { priority: 1 }, { tenantId: OTHER }, { fallbackPolicy: "CONFIRMED_FAILURE" }]) {
      expect((await create(extra)).body.errorCode, JSON.stringify(extra)).toBe("INVALID_INPUT");
    }
    expect((await create({ conditions: [{ field: "lead.password", operator: "equals", value: "x" }] })).body).toMatchObject({ errorCode: "CONDITIONS_INVALID", detail: "FIELD" });
    expect((await create({ categories: ["AUTHENTICATION"] })).body.errorCode).toBe("CATEGORIES_INVALID");
    expect((await create({ channel: "WHATSAPP" })).body.errorCode).toBe("CHANNEL_NOT_AVAILABLE");
    expect((await create({ name: " " })).body.errorCode).toBe("NAME_INVALID");
    expect(db.rules).toEqual([]);
  });

  it("the sender must be a live SHARED sender of this workspace allowing every category of the rule", async () => {
    expect((await create({ senderId: "alice" })).body.errorCode).toBe("SENDER_NOT_SHARED");
    expect((await create({ senderId: "b-sender" })).body.errorCode).toBe("SENDER_NOT_FOUND");
    expect((await create({ senderId: "tx-only" })).body.errorCode).toBe("SENDER_CATEGORY_NOT_ALLOWED");
    expect((await create({ senderId: "off" })).body.errorCode).toBe("SENDER_INACTIVE");
    expect((await create({ senderId: "off", status: "DISABLED" })).response.status).toBe(201);
  });
});

describe("versioning, ordering, archive", () => {
  it("an update bumps the version (database's), needs the current expectedVersion, and a no-op writes nothing", async () => {
    const { body } = await create();
    const patch = (b: Row) => patchRoute(req("PATCH", b), params(body.id));
    expect((await (await patch({ name: "x" })).json()).errorCode).toBe("INVALID_INPUT");
    const saved = await (await patch({ senderId: "sales", expectedVersion: 1 })).json();
    expect(saved).toMatchObject({ version: 2 });
    expect((await (await patch({ name: "Stale", expectedVersion: 1 })).json()).errorCode).toBe("RULE_CHANGED");
    expect(await (await patch({ expectedVersion: 2 })).json()).toMatchObject({ version: 2 });
    expect(db.versions.filter(v => v.ruleId === body.id).map(v => [v.version, v.senderId])).toEqual([[1, "admissions"], [2, "sales"]]);
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_ROUTING_RULE_UPDATED", before: { senderId: "admissions", version: 1 }, after: { senderId: "sales", version: 2 } });
    expect(audit.rows.filter(r => r.action === "COMMUNICATION_ROUTING_RULE_UPDATED")).toHaveLength(1);
    const history = await (await versionsRoute(req("GET"), params(body.id))).json();
    expect(history.versions.map((v: Row) => v.version)).toEqual([2, 1]);
  });

  it("reorder: every live rule exactly once; moved rules get a new version; audited", async () => {
    const a = (await create({ name: "A" })).body.id;
    const b = (await create({ name: "B" })).body.id;
    const c = (await create({ name: "C" })).body.id;
    expect((await (await orderRoute(req("PUT", { order: [a, b] }))).json()).errorCode).toBe("ORDER_INVALID");
    expect((await (await orderRoute(req("PUT", { order: [a, a, b] }))).json()).errorCode).toBe("ORDER_INVALID");
    const done = await (await orderRoute(req("PUT", { order: [c, a, b] }))).json();
    expect(done.order.map((o: Row) => [o.id, o.priority])).toEqual([[c, 10], [a, 20], [b, 30]]);
    expect(db.rules.find(r => r.id === c)!.version).toBe(2);
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_ROUTING_RULES_REORDERED" });
    const list = await (await listRoute(req("GET"))).json();
    expect(list.rules.map((r: Row) => r.name)).toEqual(["C", "A", "B"]);
  });

  it("archive is final; another workspace's rule is 404", async () => {
    const { body } = await create();
    expect((await archiveRoute(req("DELETE"), params(body.id))).status).toBe(200);
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_ROUTING_RULE_ARCHIVED" });
    expect((await (await patchRoute(req("PATCH", { name: "x", expectedVersion: 2 }), params(body.id))).json()).errorCode).toBe("RULE_ARCHIVED");
    expect((await (await archiveRoute(req("DELETE"), params(body.id))).json()).errorCode).toBe("RULE_ARCHIVED");
    db.rules.push({ id: "rule-b", tenantId: OTHER, channel: "EMAIL", name: "B", priority: 10, status: "ACTIVE", version: 1, categories: ["MARKETING"], conditions: { conditions: [], conditionLogic: "AND" }, senderId: "b-sender" });
    expect((await patchRoute(req("PATCH", { name: "x", expectedVersion: 1 }), params("rule-b"))).status).toBe(404);
    expect((await archiveRoute(req("DELETE"), params("rule-b"))).status).toBe(404);
    expect((await versionsRoute(req("GET"), params("rule-b"))).status).toBe(404);
  });
});

describe("preview: the real resolver on a sample record", () => {
  const preview = async (body: Row) => (await previewRoute(req("POST", body))).json();

  it("first matching rule for a sample lead; default when no rule matches; explicit wins", async () => {
    await create({ senderId: "sales" });
    const bob = { type: "USER", userId: "u-bob" };
    expect(await preview({ category: "BUSINESS_COMMUNICATION", record: { entityType: "LEAD", entityId: "lead-1" }, actor: bob }))
      .toMatchObject({ result: { ok: true, route: "RULE", sender: { id: "sales" } }, decision: { reason: "RULE_MATCHED", ruleVersion: 1 }, trace: [{ matched: true }] });
    expect(await preview({ category: "BUSINESS_COMMUNICATION", record: { entityType: "LEAD", entityId: "lead-2" }, actor: bob }))
      .toMatchObject({ result: { ok: true, route: "DEFAULT", sender: { id: "fallback" } }, decision: { reason: "DEFAULT_NO_MATCH" }, trace: [{ matched: false }] });
    expect(await preview({ category: "BUSINESS_COMMUNICATION", record: { entityType: "LEAD", entityId: "lead-1" }, actor: bob, senderId: "fallback" }))
      .toMatchObject({ result: { ok: true, route: "EXPLICIT", sender: { id: "fallback" } }, decision: { reason: "EXPLICIT_CHOICE" } });
    // A refused explicit choice never falls back.
    expect(await preview({ category: "BUSINESS_COMMUNICATION", record: { entityType: "LEAD", entityId: "lead-1" }, actor: bob, senderId: "admissions" }))
      .toMatchObject({ result: { ok: false, code: "SENDER_NOT_PERMITTED" }, decision: { reason: "EXPLICIT_CHOICE" } });
  });

  it("a rule sender the person can't use, or on a drifted domain, blocks (no default)", async () => {
    await create(); // admissions: Bob has no permission on it
    const bob = { type: "USER", userId: "u-bob" };
    expect(await preview({ category: "BUSINESS_COMMUNICATION", record: { entityType: "LEAD", entityId: "lead-1" }, actor: bob }))
      .toMatchObject({ result: { ok: false, code: "SENDER_REQUIRED", reason: "RULE_SENDER_NOT_PERMITTED" }, decision: { reason: "RULE_MATCHED" } });
    Object.assign(db.domains[0], { state: "DRIFTED", driftCodes: ["DKIM_NOT_SUCCESS"] });
    expect(await preview({ category: "BUSINESS_COMMUNICATION", record: { entityType: "LEAD", entityId: "lead-1" } }))
      .toMatchObject({ result: { ok: false, code: "DOMAIN_UNVERIFIED", reason: "DOMAIN_DRIFTED" } });
  });

  it("no rule and no permitted default: SENDER_REQUIRED with the actionable message; an unsaved draft can be tried", async () => {
    const out = await preview({ category: "TRANSACTIONAL" });
    expect(out).toMatchObject({ result: { ok: false, code: "SENDER_REQUIRED", reason: "NO_DEFAULT" }, decision: { reason: "DEFAULT_NO_RULES" } });
    expect(out.result.message).toMatch(/^Choose a sender/);
    const draft = await preview({ category: "TRANSACTIONAL", draft: { categories: ["TRANSACTIONAL"], conditions: [], senderId: "tx-only" } });
    expect(draft).toMatchObject({ result: { ok: true, route: "RULE", sender: { id: "tx-only" } }, trace: [{ name: "Unsaved rule", matched: true }] });
    expect(db.rules).toEqual([]);
    expect(audit.rows).toEqual([]);
  });

  it("another workspace's record or person is refused", async () => {
    db.leads.push({ id: "lead-b", tenantId: OTHER, source: "Website" });
    expect((await preview({ category: "BUSINESS_COMMUNICATION", record: { entityType: "LEAD", entityId: "lead-b" } })).errorCode).toBe("RECORD_NOT_FOUND");
    expect((await preview({ category: "BUSINESS_COMMUNICATION", actor: { type: "USER", userId: "u-other" } })).errorCode).toBe("ACTOR_NOT_FOUND");
  });
});
