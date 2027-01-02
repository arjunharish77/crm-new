import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-G (owner decision Q7): the sender routes and service against an in-memory
// stand-in for the tables. Covers: Tenant Admin only and the WP-A gate; shared senders only on
// verified domains; nobody sends as another user (shared address = someone's login email refused,
// personal sender = the session user's own email read on the server, impersonation refused); the
// Reply-To flow (hash only, link only to the hook, single use, expiry); defaults; permission limits;
// another workspace's ids are 404; and one audit row per write.

const auth = vi.hoisted(() => ({ requireTenantAdmin: vi.fn(), requireInternalUser: vi.fn() }));
const audit = vi.hoisted(() => ({ rows: [] as any[], writeAuditRow: vi.fn() }));
const gates = vi.hoisted(() => {
  class CommGateError extends Error {
    status: number;
    constructor(readonly code: string) { super(code); this.status = code === "FEATURE_DISABLED" ? 403 : 403; }
  }
  return { CommGateError, assertCommunicationAction: vi.fn(), loadTenantCommunicationGateSnapshot: vi.fn() };
});

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  domains: [] as Row[],
  senders: [] as Row[],
  permissions: [] as Row[],
  defaults: [] as Row[],
  settings: [] as Row[],
  replyTo: [] as Row[],
  users: [] as Row[],
  teamMembers: [] as Row[],
  roles: [] as Row[],
  teams: [] as Row[],
  statements: [] as string[],
}));

function norm(sql: string) {
  return sql.replace(/\s+/g, " ").trim();
}

// Answers exactly the statements src/lib/server/comm-senders.ts issues (tenant predicate honoured).
function run(sql: string, p: any[] = []): { rowCount: number; rows: Row[] } {
  const s = norm(sql);
  db.statements.push(s);
  const out = (rows: Row[]) => ({ rowCount: rows.length, rows: rows.map(row => ({ ...row })) });
  if (/pg_advisory_xact_lock/.test(s)) return out([]);
  // P3 WP-3J: this stand-in is a database before migration 0201 (no routing rules): the P2 order applies.
  if (/to_regclass\('public."CommunicationRoutingRule"'\)/.test(s)) return out([{ present: false }]);
  if (/from "CommunicationDomain" d join "CommunicationSesTenant"/.test(s)) return out(db.domains.filter(d => d.tenantId === p[0]));
  if (/^select "personalSendersEnabled"/.test(s)) return out(db.settings.filter(r => r.tenantId === p[0]));
  if (/^insert into "CommunicationSenderSettings"/.test(s)) {
    db.settings = db.settings.filter(r => r.tenantId !== p[0]);
    db.settings.push({ tenantId: p[0], personalSendersEnabled: p[1], personalSenderCategories: p[2] });
    return out([]);
  }
  if (/^select category, "senderId" from "CommunicationSenderDefault"/.test(s)) return out(db.defaults.filter(r => r.tenantId === p[0]));
  if (/^select "senderId" from "CommunicationSenderDefault"/.test(s)) return out(db.defaults.filter(r => r.tenantId === p[0] && r.category === p[1]));
  if (/^insert into "CommunicationSenderDefault"/.test(s)) {
    db.defaults = db.defaults.filter(r => !(r.tenantId === p[0] && r.category === p[1]));
    db.defaults.push({ tenantId: p[0], category: p[1], senderId: p[2] });
    return out([]);
  }
  if (/^delete from "CommunicationSenderDefault" where "tenantId" = \$1 and channel/.test(s)) {
    db.defaults = db.defaults.filter(r => !(r.tenantId === p[0] && r.category === p[1]));
    return out([]);
  }
  if (/^delete from "CommunicationSenderDefault" where "tenantId" = \$1 and "senderId" = \$2 and not/.test(s)) {
    const gone = db.defaults.filter(r => r.tenantId === p[0] && r.senderId === p[1] && !p[2].includes(r.category));
    db.defaults = db.defaults.filter(r => !gone.includes(r));
    return out(gone);
  }
  if (/^delete from "CommunicationSenderDefault" where "tenantId" = \$1 and "senderId" = \$2/.test(s)) {
    const gone = db.defaults.filter(r => r.tenantId === p[0] && r.senderId === p[1]);
    db.defaults = db.defaults.filter(r => !gone.includes(r));
    return out(gone);
  }
  if (/from "SenderIdentity" s where s."tenantId" = \$1 and s.id = \$2 and s.kind is not null for update/.test(s)) return out(db.senders.filter(r => r.tenantId === p[0] && r.id === p[1]));
  if (/from "SenderIdentity" s where s."tenantId" = \$1 and s.kind is not null and s.id = any/.test(s)) return out(db.senders.filter(r => r.tenantId === p[0] && p[1].includes(r.id)));
  if (/from "SenderIdentity" s where s."tenantId" = \$1 and s.kind is not null and s.status <> 'ARCHIVED'/.test(s)) return out(db.senders.filter(r => r.tenantId === p[0] && r.status !== "ARCHIVED"));
  if (/^select count\(\*\)::int as count from "SenderIdentity"/.test(s)) return out([{ count: db.senders.filter(r => r.tenantId === p[0] && r.kind === "SHARED" && r.status !== "ARCHIVED").length }]);
  if (/^select 1 from "SenderIdentity" where "tenantId" = \$1 and kind is not null and status <> 'ARCHIVED' and lower\(address\)/.test(s)) {
    return out(db.senders.filter(r => r.tenantId === p[0] && r.status !== "ARCHIVED" && r.address.toLowerCase() === String(p[1]).toLowerCase()));
  }
  if (/^select 1 from "SenderIdentity" where "tenantId" = \$1 and kind = 'PERSONAL' and "ownerUserId" = \$2/.test(s)) return out(db.senders.filter(r => r.tenantId === p[0] && r.kind === "PERSONAL" && r.ownerUserId === p[1] && r.status !== "ARCHIVED"));
  if (/^select id, address from "SenderIdentity" where "tenantId" = \$1 and kind = 'PERSONAL'/.test(s)) return out(db.senders.filter(r => r.tenantId === p[0] && r.kind === "PERSONAL" && r.ownerUserId === p[1] && r.status !== "ARCHIVED"));
  if (/^insert into "SenderIdentity"/.test(s)) {
    const personal = /'PERSONAL'/.test(s);
    db.senders.push(personal
      ? { id: p[0], tenantId: p[1], name: p[2], address: p[3], kind: "PERSONAL", domainId: p[5], ownerUserId: p[4], status: "ACTIVE", categories: p[6], replyToAddress: null }
      : { id: p[0], tenantId: p[1], name: p[2], address: p[3], kind: "SHARED", domainId: p[5], ownerUserId: null, status: "ACTIVE", categories: p[6], replyToAddress: p[7] });
    return out([]);
  }
  if (/^update "SenderIdentity" set name = \$3/.test(s)) {
    const row = db.senders.find(r => r.tenantId === p[0] && r.id === p[1])!;
    Object.assign(row, { name: p[2], categories: p[3], replyToAddress: p[4], status: p[5] });
    return out([]);
  }
  if (/^update "SenderIdentity" set status = 'ARCHIVED'/.test(s)) {
    const row = db.senders.find(r => r.tenantId === p[0] && r.id === p[1])!;
    row.status = "ARCHIVED";
    return out([]);
  }
  if (/^delete from "CommunicationSenderPermission"/.test(s)) {
    db.permissions = db.permissions.filter(r => !(r.tenantId === p[0] && r.senderId === p[1]));
    return out([]);
  }
  if (/^insert into "CommunicationSenderPermission"/.test(s)) {
    db.permissions.push({ tenantId: p[1], senderId: p[2], principalType: p[3], principalId: p[4] });
    return out([]);
  }
  if (/from "CommunicationSenderPermission" where "tenantId" = \$1 and "senderId" = any/.test(s)) return out(db.permissions.filter(r => r.tenantId === p[0] && p[1].includes(r.senderId)));
  if (/from "CommunicationSenderPermission" where "tenantId" = \$1 and "senderId" = \$2/.test(s)) return out(db.permissions.filter(r => r.tenantId === p[0] && r.senderId === p[1]));
  // Review M-7: the rolling-24-hour Reply-To request counts, from the audit rows the mock recorded.
  if (/from "AuditLog" where "tenantId" = \$1 and action = \$2 and "createdAt" > \$5::timestamptz/.test(s)) {
    const rows = audit.rows.filter(r => r.actor?.tenantId === p[0] && r.action === p[1]);
    return out([{ workspace: rows.length, requester: rows.filter(r => r.actor?.id === p[2]).length, address: rows.filter(r => String(r.after?.address ?? "").toLowerCase() === String(p[3]).toLowerCase()).length }]);
  }
  if (/^select address from "CommunicationReplyToAddress" where "tenantId" = \$1 and state = 'CONFIRMED' and lower/.test(s)) {
    return out(db.replyTo.filter(r => r.tenantId === p[0] && r.state === "CONFIRMED" && r.address.toLowerCase() === String(p[1]).toLowerCase()));
  }
  if (/^select address from "CommunicationReplyToAddress" where "tenantId" = \$1 and state = 'CONFIRMED'/.test(s)) return out(db.replyTo.filter(r => r.tenantId === p[0] && r.state === "CONFIRMED"));
  if (/from "CommunicationReplyToAddress" where "tenantId" = \$1 and lower\(address\)/.test(s)) return out(db.replyTo.filter(r => r.tenantId === p[0] && ["PENDING", "CONFIRMED"].includes(r.state) && r.address.toLowerCase() === String(p[1]).toLowerCase()));
  if (/^select count\(\*\)::int as count from "CommunicationReplyToAddress"/.test(s)) return out([{ count: db.replyTo.filter(r => r.tenantId === p[0] && ["PENDING", "CONFIRMED"].includes(r.state)).length }]);
  if (/^insert into "CommunicationReplyToAddress"/.test(s)) {
    db.replyTo.push({ id: p[0], tenantId: p[1], address: p[2], state: "PENDING", tokenHash: p[3], tokenExpiresAt: p[4], requestedBy: p[5], lastRequestedAt: p[6], requestCount: 1 });
    return out([]);
  }
  if (/^update "CommunicationReplyToAddress" set "tokenHash" = \$3/.test(s)) {
    Object.assign(db.replyTo.find(r => r.tenantId === p[0] && r.id === p[1])!, { tokenHash: p[2], tokenExpiresAt: p[3], lastRequestedAt: p[4] });
    return out([]);
  }
  if (/^select id, address, state, "tokenHash"/.test(s)) return out(db.replyTo.filter(r => r.tenantId === p[0] && r.id === p[1]));
  if (/^update "CommunicationReplyToAddress" set state = 'CONFIRMED'/.test(s)) {
    Object.assign(db.replyTo.find(r => r.tenantId === p[0] && r.id === p[1])!, { state: "CONFIRMED", tokenHash: null, tokenExpiresAt: null, confirmedAt: p[2] });
    return out([]);
  }
  if (/^update "CommunicationReplyToAddress" set state = 'EXPIRED'/.test(s)) {
    Object.assign(db.replyTo.find(r => r.tenantId === p[0] && r.id === p[1])!, { state: "EXPIRED", tokenHash: null });
    return out([]);
  }
  if (/^select id, address, state, "tokenExpiresAt"/.test(s)) return out(db.replyTo.filter(r => r.tenantId === p[0] && r.state !== "REVOKED"));
  if (/^select id, address, state from "CommunicationReplyToAddress"/.test(s)) return out(db.replyTo.filter(r => r.tenantId === p[0] && r.id === p[1] && r.state !== "REVOKED"));
  if (/^update "CommunicationReplyToAddress" set state = 'REVOKED'/.test(s)) {
    Object.assign(db.replyTo.find(r => r.tenantId === p[0] && r.id === p[1])!, { state: "REVOKED", tokenHash: null });
    return out([]);
  }
  if (/^select 1 from "User" where "tenantId" = \$1 and "deletedAt" is null and lower\(email\)/.test(s)) return out(db.users.filter(u => u.tenantId === p[0] && u.email.toLowerCase() === String(p[1]).toLowerCase()));
  if (/^select lower\(email\) as email from "User"/.test(s)) return out(db.users.filter(u => u.tenantId === p[0] && p[1].includes(u.email.toLowerCase())).map(u => ({ email: u.email.toLowerCase() })));
  if (/^select email, "roleId", "teamId"::text/.test(s)) return out(db.users.filter(u => u.id === p[0] && u.tenantId === p[1]));
  if (/^select email from "User" where id = \$1 and "tenantId" = \$2/.test(s)) return out(db.users.filter(u => u.id === p[0] && u.tenantId === p[1]));
  if (/^select "teamId"::text as "teamId" from "TeamMember"/.test(s)) return out(db.teamMembers.filter(m => m.tenantId === p[0] && m.userId === p[1]));
  if (/^select id from "Role" where "tenantId" = \$1 and id = any/.test(s)) {
    const ids = new Set([...db.roles.filter(r => r.tenantId === p[0] && p[1].includes(r.id)).map(r => r.id), ...db.users.filter(u => u.tenantId === p[0] && p[1].includes(u.roleId)).map(u => u.roleId)]);
    return out([...ids].map(id => ({ id })));
  }
  if (/^select id::text as id from "Team" where "tenantId" = \$1 and id::text = any/.test(s)) return out(db.teams.filter(t => t.tenantId === p[0] && p[1].includes(t.id)));
  if (/^select id from "User" where "tenantId" = \$1 and "deletedAt" is null and id = any/.test(s)) return out(db.users.filter(u => u.tenantId === p[0] && p[1].includes(u.id)));
  if (/^select id, name from "User"/.test(s)) return out(db.users.filter(u => u.tenantId === p[0] && p[1].includes(u.id)));
  if (/from "Role" r/.test(s)) return out(db.roles.filter(r => r.tenantId === p[0]));
  if (/^select id::text as id, name from "Team"/.test(s)) return out(db.teams.filter(t => t.tenantId === p[0]));
  if (/^select id, name, email from "User"/.test(s)) return out(db.users.filter(u => u.tenantId === p[0]));
  throw new Error(`unhandled SQL in test: ${s.slice(0, 160)}`);
}

const contexts = vi.hoisted(() => [] as Array<{ id: string; tenantId: string }>);
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (context: { id: string; tenantId: string }, work: (tx: any) => Promise<unknown>) => {
    contexts.push(context);
    const snapshot = JSON.stringify({ ...db, statements: [] });
    try {
      return await work({ query: async (sql: string, params: any[]) => run(sql, params) });
    } catch (error) {
      // Roll back the in-memory tables like a transaction would.
      const saved = JSON.parse(snapshot);
      for (const key of Object.keys(saved)) if (key !== "statements") (db as any)[key] = saved[key];
      throw error;
    }
  }),
}));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/audit-write", () => audit);
vi.mock("@/lib/server/comm-gates", () => gates);
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 10, resetSeconds: 600 })), clientIpFromRequest: () => "203.0.113.9" }));

import { GET as listRoute, POST as createRoute } from "@/app/api/communications/email-senders/route";
import { PATCH as patchRoute, DELETE as archiveRoute } from "@/app/api/communications/email-senders/[id]/route";
import { PUT as defaultsRoute } from "@/app/api/communications/email-senders/defaults/route";
import { PUT as settingsRoute } from "@/app/api/communications/email-senders/settings/route";
import { GET as availableRoute } from "@/app/api/communications/email-senders/available/route";
import { POST as personalCreate, DELETE as personalArchive } from "@/app/api/communications/email-senders/personal/route";
import { POST as replyToRoute } from "@/app/api/communications/email-senders/reply-to/route";
import { DELETE as replyToRevoke } from "@/app/api/communications/email-senders/reply-to/[id]/route";
import { POST as confirmRoute } from "@/app/api/public/communications/reply-to/confirm/route";
import { replyToDailyCapReached, resolveSenderForSendNow, setReplyToConfirmationHook, setSenderGate } from "@/lib/server/comm-senders";
import { SENDER_LIMITS } from "@/lib/communication-senders/constants";
import { hashReplyToToken } from "@/lib/server/comm-reply-to-token";

const T = "tenant-a", OTHER = "tenant-b";
const admin = { id: "u-admin", tenantId: T, email: "admin@acme.com", isTenantAdmin: true };
const bob = { id: "u-bob", tenantId: T, email: "bob@acme.com", isTenantAdmin: false };
const alice = { id: "u-alice", tenantId: T, email: "alice@acme.com", isTenantAdmin: false };
const req = (method = "GET", body?: unknown, url = "http://localhost/api/communications/email-senders") =>
  new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const domain = (over: Row = {}) => ({
  id: "dom-acme-0001", tenantId: T, domain: "acme.com", displayDomain: "acme.com", state: "VERIFIED", verifiedForSending: true, dkimStatus: "SUCCESS",
  mailFromStatus: "SUCCESS", associationPresent: true, driftCodes: [], sesTenantState: "ACTIVE", sesTenantSendingStatus: "ENABLED", ...over,
});
const hooked: any[] = [];
const allowGate = { assertManage: vi.fn(async () => undefined), assertUse: vi.fn(async () => undefined) };

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(db, { domains: [domain(), domain({ id: "dom-beta-0001", domain: "beta.com", displayDomain: "beta.com", state: "AWAITING_DNS", verifiedForSending: false, dkimStatus: "PENDING" }), domain({ id: "dom-other-001", tenantId: OTHER, domain: "other.com", displayDomain: "other.com" })],
    senders: [], permissions: [], defaults: [], settings: [], replyTo: [], teamMembers: [], statements: [],
    roles: [{ id: "role-sales", tenantId: T, name: "Sales" }],
    teams: [{ id: "team-1111", tenantId: T, name: "North" }],
    users: [
      { id: "u-admin", tenantId: T, email: "admin@acme.com", name: "Admin", roleId: "role-admin", teamId: null, status: "ACTIVE" },
      { id: "u-bob", tenantId: T, email: "bob@acme.com", name: "Bob", roleId: "role-sales", teamId: null, status: "ACTIVE" },
      { id: "u-alice", tenantId: T, email: "alice@acme.com", name: "Alice", roleId: "role-other", teamId: null, status: "ACTIVE" },
      { id: "u-other", tenantId: OTHER, email: "x@other.com", name: "X", roleId: "r", teamId: null, status: "ACTIVE" },
    ] });
  contexts.length = 0;
  audit.rows = [];
  audit.writeAuditRow.mockImplementation(async (actor: any, row: any) => { audit.rows.push({ actor, ...row }); return "audit"; });
  hooked.length = 0;
  setReplyToConfirmationHook(async message => { hooked.push(message); return "QUEUED"; });
  setSenderGate(allowGate);
  allowGate.assertManage.mockResolvedValue(undefined);
  allowGate.assertUse.mockResolvedValue(undefined);
  auth.requireTenantAdmin.mockResolvedValue(admin);
  auth.requireInternalUser.mockResolvedValue(bob);
});

async function createSupport(extra: Row = {}) {
  const response = await createRoute(req("POST", { name: "Acme Support", localPart: "support", domainId: "dom-acme-0001", categories: ["TRANSACTIONAL", "BUSINESS_COMMUNICATION"], permissions: [{ type: "ROLE", id: "role-sales" }], ...extra }));
  return { response, body: await response.json() };
}

describe("authorization and the WP-A gate", () => {
  it("non-admins get 403, signed-out 401; the gate's refusal keeps its code", async () => {
    auth.requireTenantAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await listRoute(req())).status).toBe(403);
    auth.requireTenantAdmin.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await listRoute(req())).status).toBe(401);
    allowGate.assertManage.mockRejectedValueOnce(new gates.CommGateError("FEATURE_DISABLED"));
    const refused = await createSupport();
    expect(refused.response.status).toBe(403);
    expect(refused.body.errorCode).toBe("FEATURE_DISABLED");
    expect(db.senders).toHaveLength(0);
    expect(audit.rows).toHaveLength(0);
  });

  it("every transaction is scoped to the session's workspace, never the body's", async () => {
    await createSupport({ tenantId: OTHER });
    expect(contexts.every(c => c.tenantId === T)).toBe(true);
    expect(db.senders[0].tenantId).toBe(T);
  });
});

describe("shared senders", () => {
  it("are created only on a VERIFIED domain of this workspace, audited", async () => {
    const { response, body } = await createSupport();
    expect(response.status).toBe(201);
    expect(body).toMatchObject({ address: "support@acme.com" });
    expect(db.permissions).toEqual([expect.objectContaining({ senderId: body.id, principalType: "ROLE", principalId: "role-sales" })]);
    expect(audit.rows).toEqual([expect.objectContaining({ action: "COMMUNICATION_SENDER_CREATED", entityId: body.id, after: expect.objectContaining({ address: "support@acme.com", domain: "acme.com" }) })]);

    const unverified = await createSupport({ localPart: "hi", domainId: "dom-beta-0001" });
    expect(unverified.response.status).toBe(409);
    expect(unverified.body.errorCode).toBe("DOMAIN_NOT_VERIFIED");
    db.domains[0].state = "DRIFTED";
    db.domains[0].driftCodes = ["DKIM_NOT_SUCCESS"];
    expect((await createSupport({ localPart: "hello" })).body.errorCode).toBe("DOMAIN_NOT_VERIFIED");
    expect((await createSupport({ localPart: "x", domainId: "dom-other-001" })).body.errorCode).toBe("DOMAIN_NOT_FOUND");
    expect(audit.rows).toHaveLength(1);
  });

  it("can't use a workspace user's login email (nobody sends as another user), or a taken address", async () => {
    const asAlice = await createSupport({ localPart: "Alice" });
    expect(asAlice.response.status).toBe(409);
    expect(asAlice.body.errorCode).toBe("SENDER_ADDRESS_BELONGS_TO_USER");
    await createSupport();
    expect((await createSupport({ localPart: "SUPPORT" })).body.errorCode).toBe("SENDER_ADDRESS_TAKEN");
  });

  it("validates name, local part, categories, principals and the Reply-To", async () => {
    expect((await createSupport({ name: "Acme\r\nBcc: x" })).body.errorCode).toBe("NAME_INVALID");
    expect((await createSupport({ name: "ceo@bank.com" })).body.errorCode).toBe("NAME_INVALID");
    expect((await createSupport({ localPart: "a@evil.com" })).body.errorCode).toBe("ADDRESS_INVALID");
    expect((await createSupport({ categories: [] })).body.errorCode).toBe("CATEGORIES_INVALID");
    expect((await createSupport({ categories: ["AUTHENTICATION"] })).body.errorCode).toBe("CATEGORIES_INVALID");
    expect((await createSupport({ permissions: [{ type: "USER", id: "u-other" }] })).body.errorCode).toBe("PRINCIPAL_NOT_FOUND");
    expect((await createSupport({ permissions: [{ type: "AUTOMATION", id: "CRON" }] })).body.errorCode).toBe("INVALID_INPUT");
    expect((await createSupport({ permissions: Array.from({ length: 201 }, (_, i) => ({ type: "USER", id: `u${i}` })) })).body.errorCode).toBe("PERMISSION_LIMIT");
    expect((await createSupport({ replyToAddress: "team@gmail.com" })).body.errorCode).toBe("REPLY_TO_UNCONFIRMED");
    expect((await createSupport({ replyToAddress: "sales@acme.com" })).response.status).toBe(201);
  });

  it("update, disable and archive are audited with before/after; another workspace's id is 404", async () => {
    const { body } = await createSupport();
    const patched = await patchRoute(req("PATCH", { name: "Acme Help", categories: ["TRANSACTIONAL"], permissions: [{ type: "TEAM", id: "team-1111" }], status: "DISABLED" }), params(body.id));
    expect(patched.status).toBe(200);
    expect(db.senders[0]).toMatchObject({ name: "Acme Help", categories: ["TRANSACTIONAL"], status: "DISABLED" });
    expect(db.permissions).toEqual([expect.objectContaining({ principalType: "TEAM", principalId: "team-1111" })]);
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_SENDER_UPDATED", before: expect.objectContaining({ name: "Acme Support", status: "ACTIVE" }), after: expect.objectContaining({ name: "Acme Help", status: "DISABLED" }) });
    expect((await archiveRoute(req("DELETE"), params(body.id))).status).toBe(200);
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_SENDER_ARCHIVED" });
    expect((await (await patchRoute(req("PATCH", { name: "Again" }), params(body.id))).json()).errorCode).toBe("SENDER_ARCHIVED");
    db.senders.push({ id: "s-other-00001", tenantId: OTHER, kind: "SHARED", status: "ACTIVE", name: "X", address: "x@other.com", domainId: "dom-other-001", categories: ["TRANSACTIONAL"], replyToAddress: null });
    expect((await patchRoute(req("PATCH", { name: "Mine now" }), params("s-other-00001"))).status).toBe(404);
    expect((await archiveRoute(req("DELETE"), params("s-other-00001"))).status).toBe(404);
  });
});

describe("defaults and settings", () => {
  it("a default is a live shared sender allowed for that category; removing the category drops it", async () => {
    const { body } = await createSupport();
    expect((await defaultsRoute(req("PUT", { category: "BUSINESS_COMMUNICATION", senderId: body.id }))).status).toBe(200);
    expect(db.defaults).toEqual([{ tenantId: T, category: "BUSINESS_COMMUNICATION", senderId: body.id }]);
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_SENDER_DEFAULT_CHANGED", after: { senderId: body.id } });
    expect((await (await defaultsRoute(req("PUT", { category: "MARKETING", senderId: body.id }))).json()).errorCode).toBe("DEFAULT_CATEGORY_NOT_ALLOWED");
    await patchRoute(req("PATCH", { categories: ["TRANSACTIONAL"] }), params(body.id));
    expect(db.defaults).toEqual([]);
    expect(audit.rows.at(-1).after.defaultsRemoved).toEqual(["BUSINESS_COMMUNICATION"]);
  });

  it("the personal-sender switch is audited", async () => {
    expect((await settingsRoute(req("PUT", { personalSendersEnabled: true }))).status).toBe(200);
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_SENDER_SETTINGS_CHANGED", before: { personalSendersEnabled: false }, after: { personalSendersEnabled: true } });
    expect((await settingsRoute(req("PUT", { personalSendersEnabled: "yes" }))).status).toBe(400);
  });
});

describe("personal senders", () => {
  it("are the session user's own login email, read on the server; the request can't choose another address", async () => {
    db.settings.push({ tenantId: T, personalSendersEnabled: true, personalSenderCategories: ["BUSINESS_COMMUNICATION"] });
    auth.requireInternalUser.mockResolvedValue(alice);
    const response = await personalCreate(req("POST", { name: "Alice", address: "ceo@acme.com", ownerUserId: "u-bob" }));
    expect(response.status).toBe(201);
    expect(db.senders[0]).toMatchObject({ kind: "PERSONAL", address: "alice@acme.com", ownerUserId: "u-alice", categories: ["BUSINESS_COMMUNICATION"] });
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_PERSONAL_SENDER_CREATED" });
    expect((await (await personalCreate(req("POST", { name: "Alice" }))).json()).errorCode).toBe("PERSONAL_SENDER_EXISTS");
    expect((await personalArchive(req("DELETE"))).status).toBe(200);
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_PERSONAL_SENDER_ARCHIVED" });
  });

  it("impersonation refused; switch off refused; a login email on an unverified domain refused", async () => {
    auth.requireInternalUser.mockResolvedValue({ ...alice, isImpersonating: true, impersonatedBy: "u-support" });
    expect((await (await personalCreate(req("POST", { name: "Alice" }))).json()).errorCode).toBe("IMPERSONATION_NOT_ALLOWED");
    auth.requireInternalUser.mockResolvedValue(alice);
    expect((await (await personalCreate(req("POST", { name: "Alice" }))).json()).errorCode).toBe("PERSONAL_SENDERS_DISABLED");
    db.settings.push({ tenantId: T, personalSendersEnabled: true, personalSenderCategories: ["BUSINESS_COMMUNICATION"] });
    db.users.find(u => u.id === "u-alice")!.email = "alice@beta.com";
    expect((await (await personalCreate(req("POST", { name: "Alice" }))).json()).errorCode).toBe("PERSONAL_DOMAIN_NOT_VERIFIED");
    expect(db.senders).toHaveLength(0);
  });
});

describe("users see only the senders they may use; WP-J resolution re-checks at call time", () => {
  it("lists only permitted senders and defaults", async () => {
    const { body } = await createSupport();
    await createSupport({ localPart: "vip", permissions: [{ type: "USER", id: "u-admin" }] });
    await defaultsRoute(req("PUT", { category: "TRANSACTIONAL", senderId: body.id }));
    const asBob = await (await availableRoute(req("GET", undefined, "http://localhost/api/communications/email-senders/available"))).json();
    expect(asBob.senders.map((s: any) => s.address)).toEqual(["support@acme.com"]);
    expect(asBob.defaults.TRANSACTIONAL).toBe(body.id);
    auth.requireInternalUser.mockResolvedValue(alice);
    const asAlice = await (await availableRoute(req("GET", undefined, "http://localhost/api/communications/email-senders/available"))).json();
    expect(asAlice.senders).toEqual([]);
    expect(asAlice.defaults.TRANSACTIONAL).toBeNull();
  });

  it("resolveSenderForSendNow: explicit, default, no rule, role removed, and a domain that drifted after setup", async () => {
    const { body } = await createSupport();
    const tx = { query: async (sql: string, p: any[]) => run(sql, p) };
    const send = (over: Row = {}) => resolveSenderForSendNow(tx as any, { tenantId: T, channel: "EMAIL", category: "TRANSACTIONAL", actor: { kind: "USER", userId: "u-bob" }, ...over });
    expect(await send({ requestedSenderId: body.id })).toMatchObject({ ok: true, sender: { fromAddress: "support@acme.com", route: "EXPLICIT" } });
    expect(await send()).toMatchObject({ ok: false, code: "SENDER_REQUIRED", reason: "NO_DEFAULT" });
    await defaultsRoute(req("PUT", { category: "TRANSACTIONAL", senderId: body.id }));
    expect(await send()).toMatchObject({ ok: true, sender: { route: "DEFAULT" } });
    db.users.find(u => u.id === "u-bob")!.roleId = "role-other";
    expect(await send({ requestedSenderId: body.id })).toMatchObject({ ok: false, code: "SENDER_NOT_PERMITTED" });
    db.users.find(u => u.id === "u-bob")!.roleId = "role-sales";
    Object.assign(db.domains[0], { state: "DRIFTED", driftCodes: ["ASSOCIATION_MISSING"] });
    expect(await send({ requestedSenderId: body.id })).toMatchObject({ ok: false, code: "DOMAIN_UNVERIFIED", reason: "DOMAIN_DRIFTED" });
    db.domains.shift();
    expect(await send({ requestedSenderId: body.id })).toMatchObject({ ok: false, code: "DOMAIN_UNVERIFIED", reason: "DOMAIN_MISSING" });
    expect(await send({ requestedSenderId: body.id, tenantId: OTHER })).toMatchObject({ ok: false });
    expect(await send({ actor: { kind: "USER", userId: "u-gone" } })).toMatchObject({ ok: false, code: "SENDER_NOT_PERMITTED", reason: "USER_INACTIVE" });
  });
});

describe("Reply-To confirmation", () => {
  it("stores only the hash, sends the link only to the hook, confirms once by POST, and is audited", async () => {
    const response = await replyToRoute(req("POST", { address: "Team@Gmail.com" }));
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body).toMatchObject({ state: "PENDING", address: "Team@gmail.com", delivery: "QUEUED" });
    expect(JSON.stringify(body)).not.toMatch(/rt1\./);
    expect(hooked).toHaveLength(1);
    const token = new URL(hooked[0].confirmUrl).hash.replace("#token=", "");
    expect(hooked[0].confirmUrl).toMatch(/\/reply-to\/confirm#token=rt1\./);
    expect(db.replyTo[0].tokenHash).toBe(hashReplyToToken(token));
    expect(JSON.stringify(db.replyTo)).not.toContain(token);
    expect(JSON.stringify(audit.rows)).not.toContain(token);
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_REPLY_TO_REQUESTED" });

    // A resend within a minute is refused.
    expect((await replyToRoute(req("POST", { address: "team@gmail.com" }))).status).toBe(429);

    const confirmed = await confirmRoute(req("POST", { token }, "http://localhost/api/public/communications/reply-to/confirm"));
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ confirmed: true, address: "Team@gmail.com" });
    expect(db.replyTo[0]).toMatchObject({ state: "CONFIRMED", tokenHash: null });
    expect(contexts.at(-1)).toEqual({ id: "", tenantId: T });
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_REPLY_TO_CONFIRMED", actor: { id: "u-admin", tenantId: T }, extraMetadata: { confirmedVia: "EMAIL_LINK" } });

    // Single use.
    expect((await (await confirmRoute(req("POST", { token }))).json()).errorCode).toBe("REPLY_TO_LINK_INVALID");
    // Now usable as a Reply-To; revoking blocks senders that use it.
    expect((await createSupport({ replyToAddress: "team@gmail.com" })).response.status).toBe(201);
    expect((await replyToRevoke(req("DELETE"), params(db.replyTo[0].id))).status).toBe(200);
    expect(audit.rows.at(-1)).toMatchObject({ action: "COMMUNICATION_REPLY_TO_REVOKED" });
    const tx = { query: async (sql: string, p: any[]) => run(sql, p) };
    expect(await resolveSenderForSendNow(tx as any, { tenantId: T, channel: "EMAIL", category: "TRANSACTIONAL", requestedSenderId: db.senders[0].id, actor: { kind: "USER", userId: "u-bob" } }))
      .toMatchObject({ ok: false, code: "REPLY_TO_UNVERIFIED" });
  });

  it("review M-7: confirmation emails are capped per mailbox, per requester and per workspace (rolling 24 h)", async () => {
    const accepted = async (address: string) => (await replyToRoute(req("POST", { address }))).status;
    // Per target mailbox: 5 requests a day (each past the one-a-minute resend rule).
    for (let i = 0; i < SENDER_LIMITS.replyToRequestsPerAddressPerDay; i += 1) {
      audit.rows.push({ actor: { id: "u-admin", tenantId: T }, action: "COMMUNICATION_REPLY_TO_REQUESTED", after: { address: "loop@gmail.com" } });
    }
    const capped = await replyToRoute(req("POST", { address: "loop@gmail.com" }));
    expect(capped.status).toBe(429);
    expect((await capped.json()).errorCode).toBe("REPLY_TO_DAILY_LIMIT_REACHED");
    expect(hooked).toHaveLength(0);
    // Per requester: 10 a day across mailboxes (request, revoke, request a new address doesn't reset it).
    audit.rows = [];
    for (let i = 0; i < SENDER_LIMITS.replyToRequestsPerRequesterPerDay; i += 1) {
      audit.rows.push({ actor: { id: "u-admin", tenantId: T }, action: "COMMUNICATION_REPLY_TO_REQUESTED", after: { address: `m${i}@gmail.com` } });
    }
    expect(await accepted("fresh@gmail.com")).toBe(429);
    // Per workspace: 20 a day whoever asks.
    audit.rows = [];
    for (let i = 0; i < SENDER_LIMITS.replyToRequestsPerTenantPerDay; i += 1) {
      audit.rows.push({ actor: { id: `u-${i}`, tenantId: T }, action: "COMMUNICATION_REPLY_TO_REQUESTED", after: { address: `w${i}@gmail.com` } });
    }
    expect(await accepted("fresh@gmail.com")).toBe(429);
    expect(hooked).toHaveLength(0);
    // Under the caps the request goes through.
    audit.rows = [];
    expect(await accepted("fresh@gmail.com")).toBe(202);
    expect(replyToDailyCapReached({ workspace: 19, requester: 9, address: 4 })).toBeNull();
    expect(replyToDailyCapReached({ workspace: 20, requester: 0, address: 0 })).toBe("WORKSPACE");
  });

  it("a forged or tampered token, or one past the stored expiry, does not confirm", async () => {
    await replyToRoute(req("POST", { address: "team@gmail.com" }));
    const token = new URL(hooked[0].confirmUrl).hash.replace("#token=", "");
    expect((await (await confirmRoute(req("POST", { token: token.slice(0, -10) + "x".repeat(10) }))).json()).errorCode).toBe("REPLY_TO_LINK_INVALID");
    expect((await (await confirmRoute(req("POST", { token: "garbage" }))).json()).errorCode).toBe("REPLY_TO_LINK_INVALID");
    db.replyTo[0].tokenExpiresAt = new Date(Date.now() - 1000).toISOString();
    const expired = await confirmRoute(req("POST", { token }));
    expect(expired.status).toBe(410);
    expect(db.replyTo[0]).toMatchObject({ state: "EXPIRED", tokenHash: null });
  });

  it("an address on a verified domain needs no confirmation", async () => {
    expect(await (await replyToRoute(req("POST", { address: "sales@acme.com" }))).json()).toEqual({ state: "VERIFIED_DOMAIN", address: "sales@acme.com" });
    expect(hooked).toHaveLength(0);
    expect(db.replyTo).toHaveLength(0);
  });
});
