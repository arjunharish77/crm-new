import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P1-4.7: Super Admin console for platform email. Unit level: auth refusal, typed
// confirmation and reason, audit rows in the same transaction, masking, and the owner-decision
// cancel (QUEUED SES rows of the affected subjects only, payload cleared in the same statement).
// The SQL itself is exercised on PostgreSQL 16 by scripts/platform-comm-console-native-check.ts.

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  requireSavedPlatformAdmin: vi.fn(),
  checkRateLimit: vi.fn(),
  audit: vi.fn(),
  queryAsSystem: vi.fn(),
  listSuppressions: vi.fn(),
  listQuarantine: vi.fn(),
  tx: null as null | { query: ReturnType<typeof vi.fn>; calls: Array<{ sql: string; values: unknown[] }> },
  txAdmin: vi.fn(),
  smtpSetUp: vi.fn(() => true),
}));

vi.mock("@/lib/server/auth", () => ({ requirePlatformAdmin: mocks.requirePlatformAdmin }));
vi.mock("@/lib/server/platform-actor", () => ({ requireSavedPlatformAdmin: mocks.requireSavedPlatformAdmin }));
vi.mock("@/lib/server/rate-limit", async (original) => ({ ...(await original<object>()), checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/db/query", () => ({ queryAsSystem: mocks.queryAsSystem, queryOneAsSystem: vi.fn() }));
vi.mock("@/lib/server/platform-audit", () => ({
  writePlatformAuditRow: mocks.audit,
  withPlatformAdminTransaction: async (actor: { id: string }, scope: unknown, work: (tx: unknown) => Promise<unknown>) => {
    mocks.txAdmin(actor, scope);
    return work(mocks.tx);
  },
}));
vi.mock("@/lib/server/system-email", () => ({ isSystemEmailConfigured: mocks.smtpSetUp }));
vi.mock("@/lib/server/comm-suppression", async (original) => ({ ...(await original<object>()), listPlatformEmailSuppressions: mocks.listSuppressions }));
vi.mock("@/lib/server/comm-projection", () => ({ listQuarantinedProviderEvents: mocks.listQuarantine }));

import {
  cancelIneligibleQueuedSesIntents,
  maskEmailAddress,
  maskSuppressionRow,
  PlatformCommConsoleError,
} from "@/lib/server/platform-comm-console";
import type { PlatformSuppressionRow } from "@/lib/server/comm-suppression";

type Settings = { systemEmailRoute: string; canaryUserIds: string[] };

/** A transaction double: answers by SQL shape and records every statement. */
function fakeTx(state: {
  settings?: Settings;
  users?: Array<{ id: string; tenantId: string | null }>;
  platformAdmins?: string[];
  cancelled?: Array<{ purpose: string }>;
  suppression?: { address: string; reason: string; revokedAt: Date | null } | null;
  activeSuppression?: boolean;
} = {}) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const settings = state.settings ?? { systemEmailRoute: "SES_CANARY", canaryUserIds: ["u-1", "u-2"] };
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values });
    if (sql.includes(`from "PlatformCommunicationSettings"`) && sql.includes("for update")) return { rows: [{ ...settings, canaryUserIds: [...settings.canaryUserIds] }], rowCount: 1 };
    if (sql.startsWith(`update "PlatformMessageIntent"`)) return { rows: state.cancelled ?? [], rowCount: (state.cancelled ?? []).length };
    if (sql.includes(`from "User" where lower(btrim(email))`) || sql.includes(`from "User" where id = $1 and "deletedAt" is null`)) {
      const rows = state.users ?? [];
      return { rows, rowCount: rows.length };
    }
    if (sql.includes(`select "tenantId" from "User"`)) return { rows: [{ tenantId: "t-9" }], rowCount: 1 };
    if (sql.includes(`from "PlatformAdmin" p join "User" u`)) {
      const hit = (state.platformAdmins ?? []).includes(String(values[0]));
      return { rows: hit ? [{}] : [], rowCount: hit ? 1 : 0 };
    }
    if (sql.includes(`from "PlatformEmailSuppression" where "addressHash"`)) return { rows: [], rowCount: state.activeSuppression ? 1 : 0 };
    if (sql.startsWith(`insert into "PlatformEmailSuppression"`)) return { rows: [], rowCount: 1 };
    if (sql.includes(`from "PlatformEmailSuppression" where id = $1`)) return { rows: state.suppression ? [state.suppression] : [], rowCount: state.suppression ? 1 : 0 };
    return { rows: [], rowCount: 1 };
  });
  mocks.tx = { query, calls };
  return mocks.tx;
}

const ADMIN = { id: "admin-1", isPlatformAdmin: true, tenantId: null };

function req(path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`http://localhost/api/platform-admin/communications${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}

const routes = {
  root: () => import("@/app/api/platform-admin/communications/route"),
  canary: () => import("@/app/api/platform-admin/communications/canary/route"),
  messages: () => import("@/app/api/platform-admin/communications/messages/route"),
  quarantine: () => import("@/app/api/platform-admin/communications/quarantine/route"),
  suppressions: () => import("@/app/api/platform-admin/communications/suppressions/route"),
  revoke: () => import("@/app/api/platform-admin/communications/suppressions/revoke/route"),
  reveal: () => import("@/app/api/platform-admin/communications/suppressions/reveal/route"),
};

const suppressionRow = (over: Partial<PlatformSuppressionRow> = {}): PlatformSuppressionRow => ({
  id: "s-1", address: "alice.smith@example.org", reason: "HARD_BOUNCE", createdAt: "2026-12-13T10:00:00.000000Z", createdBy: null,
  revokedAt: null, revokedBy: null, revokeReason: null, source: null, cursor: "c", ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requirePlatformAdmin.mockResolvedValue(ADMIN);
  mocks.requireSavedPlatformAdmin.mockResolvedValue({ id: "admin-1" });
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 10, resetSeconds: 600 });
  mocks.audit.mockResolvedValue("audit-id");
  mocks.queryAsSystem.mockResolvedValue([]);
  mocks.listSuppressions.mockResolvedValue({ rows: [suppressionRow()], nextCursor: null });
  mocks.listQuarantine.mockResolvedValue([]);
  fakeTx();
});

describe("masking", () => {
  it("keeps the first character and the domain only", () => {
    expect(maskEmailAddress("Alice.Smith@Example.org")).toBe("a***@example.org");
    expect(maskEmailAddress("x@y.co")).toBe("x***@y.co");
    for (const bad of ["", "no-at-sign", "@example.org", "a@", "a@b@c", null, 42]) expect(maskEmailAddress(bad)).toBe("***");
  });

  it("drops the address field from a suppression row", () => {
    const masked = maskSuppressionRow(suppressionRow());
    expect(masked).not.toHaveProperty("address");
    expect(masked.addressMasked).toBe("a***@example.org");
    expect(JSON.stringify(masked)).not.toContain("alice.smith");
  });
});

describe("authorization (every route, every method)", () => {
  const calls: Array<[keyof typeof routes, string, unknown?]> = [
    ["root", "GET"], ["root", "PATCH", { route: "SMTP", expectedRoute: "SES", confirmation: "SMTP", reason: "rollback test" }],
    ["canary", "POST", { email: "a@b.co", reason: "staff test" }], ["canary", "DELETE", { userId: "u-1", reason: "done testing" }],
    ["messages", "GET"], ["quarantine", "GET"], ["suppressions", "GET"], ["suppressions", "POST", { address: "a@b.co", reason: "asked us" }],
    ["revoke", "POST", { id: "s-1", reason: "fixed mailbox" }], ["reveal", "POST", { id: "s-1", reason: "support ticket" }],
  ];

  it.each(calls)("%s %s refuses a workspace user (403) and a signed-out caller (401) before any work", async (name, method, body) => {
    const mod = await routes[name]() as Record<string, (request: Request) => Promise<Response>>;
    mocks.requirePlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    const forbidden = await mod[method](req("", method, body));
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ code: "FORBIDDEN" });
    expect(forbidden.headers.get("cache-control")).toBe("no-store");
    mocks.requirePlatformAdmin.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await mod[method](req("", method, body))).status).toBe(401);
    // A platform admin whose saved membership was revoked is refused too.
    mocks.requireSavedPlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await mod[method](req("", method, body))).status).toBe(403);
    expect(mocks.txAdmin).not.toHaveBeenCalled();
    expect(mocks.queryAsSystem).not.toHaveBeenCalled();
    expect(mocks.listSuppressions).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("applies the per-admin write limit (429 with Retry-After, nothing written)", async () => {
    mocks.checkRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 42 });
    const { PATCH } = await routes.root();
    const response = await PATCH(req("", "PATCH", { route: "SMTP", expectedRoute: "SES", confirmation: "SMTP", reason: "rollback test" }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("42");
    expect(await response.json()).toEqual({ code: "RATE_LIMITED" });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({ key: "platform-comm-console:admin-1", limit: 30, windowSeconds: 600 });
    expect(mocks.txAdmin).not.toHaveBeenCalled();
  });
});

describe("route change", () => {
  it("requires a reason, the typed confirmation and strict input", async () => {
    const { PATCH } = await routes.root();
    const cases: Array<[unknown, string]> = [
      [{ route: "SMTP", expectedRoute: "SES", confirmation: "SMTP" }, "INVALID_INPUT"],
      [{ route: "SMTP", expectedRoute: "SES", confirmation: "SMTP", reason: "  " }, "INVALID_INPUT"],
      [{ route: "SMTP", expectedRoute: "SES", confirmation: "SMTP", reason: "ok" }, "INVALID_INPUT"],
      [{ route: "SMTP", expectedRoute: "SES", confirmation: "smtp", reason: "rollback test" }, "CONFIRMATION_MISMATCH"],
      [{ route: "SMTP", expectedRoute: "SES", confirmation: "", reason: "rollback test" }, "CONFIRMATION_MISMATCH"],
      [{ route: "LIVE", expectedRoute: "SES", confirmation: "LIVE", reason: "rollback test" }, "INVALID_INPUT"],
      [{ route: "SMTP", expectedRoute: "SES", confirmation: "SMTP", reason: "rollback test", extra: 1 }, "INVALID_INPUT"],
      ["not json", "INVALID_INPUT"],
    ];
    for (const [body, code] of cases) {
      const response = await PATCH(req("", "PATCH", body));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code });
    }
    expect(mocks.txAdmin).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("switches back to SMTP: settings, cancel of every QUEUED SES row and both audit rows in one transaction", async () => {
    const tx = fakeTx({ settings: { systemEmailRoute: "SES", canaryUserIds: ["u-1"] }, cancelled: [{ purpose: "AUTH_PASSWORD_RESET" }, { purpose: "AUTH_PASSWORD_RESET" }, { purpose: "AUTH_INVITE" }] });
    const { PATCH } = await routes.root();
    const response = await PATCH(req("", "PATCH", { route: "SMTP", expectedRoute: "SES", confirmation: "SMTP", reason: "SES incident rollback" }, { "x-request-id": "req-7" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ route: "SMTP", previousRoute: "SES", cancelledQueuedSesIntents: 3 });
    expect(mocks.txAdmin).toHaveBeenCalledWith(ADMIN, {});

    const update = tx.calls.find(call => call.sql.startsWith(`update "PlatformCommunicationSettings"`));
    expect(update?.values).toEqual(["SMTP", "admin-1"]);
    const cancel = tx.calls.filter(call => call.sql.startsWith(`update "PlatformMessageIntent"`));
    expect(cancel).toHaveLength(1);
    // Same statement: CANCELLED + payload cleared, only QUEUED SES rows, every subject (null).
    expect(cancel[0].sql).toContain(`set status = 'CANCELLED', "sealedPayload" = null`);
    expect(cancel[0].sql).toContain(`where i.status = 'QUEUED' and i.route = 'SES'`);
    expect(cancel[0].sql).not.toMatch(/SENDING|UNKNOWN_ACCEPTANCE/);
    expect(cancel[0].values).toEqual(["SMTP", ["u-1"], null, "ROUTE_CHANGED"]);

    expect(mocks.audit).toHaveBeenCalledTimes(2);
    for (const [client] of mocks.audit.mock.calls) expect(client).toBe(tx);
    const [, changed] = mocks.audit.mock.calls[0];
    expect(changed).toMatchObject({
      actor: { kind: "PLATFORM_ADMIN", userId: "admin-1" }, action: "PLATFORM_EMAIL_ROUTE_CHANGED", channel: "HTTP",
      target: { type: "PLATFORM_COMMUNICATION_SETTINGS", id: "singleton" }, reason: "SES incident rollback",
      before: { systemEmailRoute: "SES" }, after: { systemEmailRoute: "SMTP" }, requestId: "req-7",
      metadata: { cancelledQueuedSesIntents: 3 },
    });
    const [, cancelledRow] = mocks.audit.mock.calls[1];
    expect(cancelledRow).toMatchObject({
      action: "PLATFORM_EMAIL_INTENTS_CANCELLED", reason: "SES incident rollback",
      metadata: { cause: "ROUTE_CHANGED", cancelled: 3, byPurpose: { AUTH_PASSWORD_RESET: 2, AUTH_INVITE: 1 } },
    });
  });

  it("writes no cancel audit row when nothing was cancelled, and refuses stale or unchanged routes", async () => {
    fakeTx({ settings: { systemEmailRoute: "SMTP", canaryUserIds: [] }, cancelled: [] });
    const { PATCH } = await routes.root();
    expect((await PATCH(req("", "PATCH", { route: "SES_CANARY", expectedRoute: "SMTP", confirmation: "SES_CANARY", reason: "start staff canary" }))).status).toBe(200);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit.mock.calls[0][1].action).toBe("PLATFORM_EMAIL_ROUTE_CHANGED");

    mocks.audit.mockClear();
    const stale = await PATCH(req("", "PATCH", { route: "SMTP", expectedRoute: "SES", confirmation: "SMTP", reason: "rollback test" }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ code: "SETTINGS_CHANGED" });
    const same = await PATCH(req("", "PATCH", { route: "SMTP", expectedRoute: "SMTP", confirmation: "SMTP", reason: "rollback test" }));
    expect(await same.json()).toEqual({ code: "ROUTE_UNCHANGED" });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("without the platform's SMTP account, refuses SMTP and the trial but always allows SES", async () => {
    const { PATCH } = await routes.root();
    mocks.smtpSetUp.mockReturnValue(false);
    try {
      for (const route of ["SMTP", "SES_CANARY"]) {
        const tx = fakeTx({ settings: { systemEmailRoute: "SES", canaryUserIds: [] } });
        const refused = await PATCH(req("", "PATCH", { route, expectedRoute: "SES", confirmation: route, reason: "rollback test" }));
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ code: "SMTP_NOT_SET_UP" });
        expect(tx.calls).toEqual([]);
      }
      expect(mocks.audit).not.toHaveBeenCalled();
      fakeTx({ settings: { systemEmailRoute: "SMTP", canaryUserIds: [] } });
      expect((await PATCH(req("", "PATCH", { route: "SES", expectedRoute: "SMTP", confirmation: "SES", reason: "SES only" }))).status).toBe(200);
    } finally {
      mocks.smtpSetUp.mockReturnValue(true);
    }
  });

  it("a failed audit fails the request (the transaction rolls back) and logs no address", async () => {
    mocks.audit.mockRejectedValueOnce(Object.assign(new Error('duplicate key (address)=(alice@example.org)'), { code: "23505" }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { PATCH } = await routes.root();
    fakeTx({ settings: { systemEmailRoute: "SES", canaryUserIds: [] } });
    const failed = await PATCH(req("", "PATCH", { route: "SMTP", expectedRoute: "SES", confirmation: "SMTP", reason: "rollback test" }));
    expect(failed.status).toBe(500);
    const body = await failed.json();
    expect(body).toEqual({ code: "INTERNAL_ERROR" });
    const logged = errors.mock.calls.map(args => args.join(" ")).join("\n");
    expect(logged).toContain("platform_comm_console_failed");
    expect(logged).toContain("23505");
    expect(logged).not.toContain("alice@example.org");
    errors.mockRestore();
  });
});

describe("the cancel (owner decision: cancel, never move)", () => {
  it("one statement over QUEUED SES rows, limited to the given subjects, eligibility as isPlatformCanarySubject", async () => {
    const tx = fakeTx({ cancelled: [{ purpose: "SYSTEM_SECURITY_NOTICE" }] });
    const result = await cancelIneligibleQueuedSesIntents(tx as never, { systemEmailRoute: "SES_CANARY", canaryUserIds: ["u-2"] }, ["u-1"]);
    expect(result).toEqual({ total: 1, byPurpose: { SYSTEM_SECURITY_NOTICE: 1 } });
    expect(tx.calls).toHaveLength(1);
    const [{ sql, values }] = tx.calls;
    expect(sql).toMatch(/^update "PlatformMessageIntent" i\s+set status = 'CANCELLED', "sealedPayload" = null/);
    expect(sql).toContain(`i.status = 'QUEUED' and i.route = 'SES'`);
    expect(sql).toContain(`i."subjectUserId" = any($3::text[])`);
    expect(sql).toContain(`p."isActive" = true and u."deletedAt" is null`);
    expect(values).toEqual(["SES_CANARY", ["u-2"], ["u-1"], "ROUTE_CHANGED"]);
  });

  it("removing a canary user cancels only that user's rows and audits the count", async () => {
    const tx = fakeTx({ settings: { systemEmailRoute: "SES_CANARY", canaryUserIds: ["u-1", "u-2"] }, cancelled: [{ purpose: "AUTH_PASSWORD_RESET" }] });
    const { DELETE } = await routes.canary();
    const response = await DELETE(req("/canary", "DELETE", { userId: "u-1", reason: "canary finished" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ userId: "u-1", canaryUserCount: 1, cancelledQueuedSesIntents: 1 });
    const cancel = tx.calls.find(call => call.sql.startsWith(`update "PlatformMessageIntent"`));
    expect(cancel?.values).toEqual(["SES_CANARY", ["u-2"], ["u-1"], "ROUTE_CHANGED"]);
    expect(mocks.audit.mock.calls.map(([, entry]) => entry.action)).toEqual(["PLATFORM_EMAIL_CANARY_USER_REMOVED", "PLATFORM_EMAIL_INTENTS_CANCELLED"]);
    expect(mocks.audit.mock.calls[0][1]).toMatchObject({
      target: { type: "USER", id: "u-1", tenantId: "t-9" }, reason: "canary finished",
      before: { canaryUserIds: ["u-1", "u-2"] }, after: { canaryUserIds: ["u-2"] },
    });
    expect(mocks.audit.mock.calls[1][1]).toMatchObject({ target: { id: "u-1" }, metadata: { cause: "CANARY_USER_REMOVED", cancelled: 1 } });
  });

  it("refuses removing a user who isn't listed (nothing cancelled, nothing audited)", async () => {
    const tx = fakeTx({ settings: { systemEmailRoute: "SES_CANARY", canaryUserIds: ["u-2"] } });
    const { DELETE } = await routes.canary();
    const response = await DELETE(req("/canary", "DELETE", { userId: "u-1", reason: "canary finished" }));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: "CANARY_NOT_LISTED" });
    expect(tx.calls.some(call => call.sql.startsWith(`update`))).toBe(false);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe("canary add", () => {
  it("adds by email with a reason; refuses platform admins, duplicates, unknown users and a full list", async () => {
    const tx = fakeTx({ settings: { systemEmailRoute: "SES_CANARY", canaryUserIds: ["u-2"] }, users: [{ id: "u-5", tenantId: "t-1" }] });
    const { POST } = await routes.canary();
    const ok = await POST(req("/canary", "POST", { email: "Staff@Example.org", reason: "staff canary" }));
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual({ userId: "u-5", canaryUserCount: 2 });
    expect(tx.calls.find(call => call.sql.includes("lower(btrim(email))"))?.values).toEqual(["staff@example.org"]);
    expect(mocks.audit.mock.calls[0][1]).toMatchObject({ action: "PLATFORM_EMAIL_CANARY_USER_ADDED", target: { type: "USER", id: "u-5", tenantId: "t-1" }, after: { canaryUserIds: ["u-2", "u-5"] } });
    expect(JSON.stringify(mocks.audit.mock.calls.map(([, entry]) => entry))).not.toContain("example.org");

    expect((await POST(req("/canary", "POST", { email: "a@b.co" }))).status).toBe(400);
    expect((await POST(req("/canary", "POST", { email: "a@b.co", userId: "u-5", reason: "both given" }))).status).toBe(400);
    fakeTx({ users: [{ id: "admin-9", tenantId: null }], platformAdmins: ["admin-9"] });
    expect(await (await POST(req("/canary", "POST", { userId: "admin-9", reason: "staff canary" }))).json()).toEqual({ code: "CANARY_ALREADY_INCLUDED" });
    fakeTx({ users: [{ id: "u-1", tenantId: null }] });
    expect(await (await POST(req("/canary", "POST", { userId: "u-1", reason: "staff canary" }))).json()).toEqual({ code: "CANARY_ALREADY_INCLUDED" });
    fakeTx({ users: [] });
    expect(await (await POST(req("/canary", "POST", { email: "nobody@b.co", reason: "staff canary" }))).json()).toEqual({ code: "USER_NOT_FOUND" });
    fakeTx({ users: [{ id: "u-new", tenantId: null }], settings: { systemEmailRoute: "SMTP", canaryUserIds: Array.from({ length: 200 }, (_, i) => `c-${i}`) } });
    expect(await (await POST(req("/canary", "POST", { userId: "u-new", reason: "staff canary" }))).json()).toEqual({ code: "CANARY_LIMIT_REACHED" });
  });
});

describe("messages and quarantine (read only)", () => {
  it("validates the query and never selects the payload, subject or full address", async () => {
    mocks.queryAsSystem.mockImplementation(async (sql: string) => {
      if (sql.includes("group by status, route, category")) return [{ status: "SENT", route: "SES", category: "AUTHENTICATION", n: "4" }, { status: "QUEUED", route: "SMTP", category: "SYSTEM", n: "1" }];
      if (sql.includes(`where "needsManualDecision" = true`) && sql.includes("count(*)")) return [{ n: "2" }];
      return [{ id: "i-1", purpose: "AUTH_PASSWORD_RESET", category: "AUTHENTICATION", route: "SES", status: "UNKNOWN_ACCEPTANCE", attempts: 1, recipientMasked: "a***@example.org",
        subjectUserId: "u-1", templateId: "auth.password_reset", templateVersion: 1, errorCode: "UNKNOWN_ACCEPTANCE_OPEN", deliveryState: "NONE", latestEventType: null,
        needsManualDecision: true, createdAt: "2026-12-13T10:00:00.000000Z", updatedAt: new Date(), expiresAt: new Date(), acceptedAt: null }];
    });
    const { GET } = await routes.messages();
    const response = await GET(req("/messages?window=7d&manual=true&limit=10"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.overview).toMatchObject({ window: "7d", total: 5, byStatus: { SENT: 4, QUEUED: 1 }, byRoute: { SES: 4, SMTP: 1 }, byCategory: { AUTHENTICATION: 4, SYSTEM: 1 }, needsManualDecision: 2 });
    expect(body.rows[0]).toMatchObject({ recipientMasked: "a***@example.org", needsManualDecision: true });
    expect(body.rows[0]).not.toHaveProperty("recipient");
    const listSql = mocks.queryAsSystem.mock.calls.map(([sql]) => sql as string).find(sql => sql.includes("order by \"createdAt\" desc"))!;
    expect(listSql).not.toMatch(/sealedPayload|subject\b|html|"text"/i);
    expect(listSql).toContain(`left(recipient, 1) || '***@' || split_part(recipient, '@', 2)`);
    expect(listSql).not.toMatch(/(?:select|,)\s*recipient\s*(?:,|from)/);
    expect(listSql).toContain(`"needsManualDecision" = true`);

    for (const bad of ["?window=30d", "?limit=500", "?status=NOPE", "?cursor=bad", "?unknown=1"]) {
      const refused = await GET(req(`/messages${bad}`));
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ code: "INVALID_INPUT" });
    }
  });

  it("lists quarantined events with reason codes via listQuarantinedProviderEvents", async () => {
    mocks.listQuarantine.mockResolvedValueOnce([{ inboxId: "in-1", status: "QUARANTINED", reason: "UNMATCHED", updatedAt: "2026-12-13T10:00:00.000Z", recipientDomain: "example.org" }]);
    const { GET } = await routes.quarantine();
    const response = await GET(req("/quarantine?includeRetrying=true&limit=1"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.rows[0]).toMatchObject({ reason: "UNMATCHED" });
    expect(body.nextCursor).toEqual(expect.any(String));
    expect(mocks.listQuarantine).toHaveBeenCalledWith({ limit: 1, includeRetrying: true });
    await GET(req(`/quarantine?cursor=${body.nextCursor}`));
    expect(mocks.listQuarantine).toHaveBeenLastCalledWith({ limit: 50, includeRetrying: false, before: { updatedAt: "2026-12-13T10:00:00.000Z", inboxId: "in-1" } });
    expect((await GET(req("/quarantine?limit=0"))).status).toBe(400);
  });
});

describe("suppressions", () => {
  it("lists masked by default (the full address never leaves the route)", async () => {
    const { GET } = await routes.suppressions();
    const response = await GET(req("/suppressions?state=ALL&reason=HARD_BOUNCE"));
    expect(response.status).toBe(200);
    const text = await response.clone().text();
    expect(text).not.toContain("alice.smith");
    expect((await response.json()).rows[0]).toMatchObject({ id: "s-1", addressMasked: "a***@example.org" });
    expect(mocks.listSuppressions).toHaveBeenCalledWith({ state: "ALL", reason: "HARD_BOUNCE", limit: 50 }, undefined);
    expect((await GET(req("/suppressions?address=not-an-address"))).status).toBe(400);
  });

  it("manual add: reason required, MANUAL row with createdBy, audit with domain only, same transaction", async () => {
    const tx = fakeTx();
    const { POST } = await routes.suppressions();
    expect((await POST(req("/suppressions", "POST", { address: "Bob@Example.org" }))).status).toBe(400);
    const response = await POST(req("/suppressions", "POST", { address: "Bob@Example.org", reason: "user asked to stop" }));
    expect(response.status).toBe(201);
    expect((await response.json()).addressMasked).toBe("b***@example.org");
    const insert = tx.calls.find(call => call.sql.startsWith(`insert into "PlatformEmailSuppression"`))!;
    expect(insert.sql).toContain(`'MANUAL'`);
    expect(insert.values.slice(2)).toEqual(["bob@example.org", "admin-1"]);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit.mock.calls[0][0]).toBe(tx);
    expect(mocks.audit.mock.calls[0][1]).toMatchObject({ action: "PLATFORM_EMAIL_SUPPRESSION_MANUAL_ADDED", reason: "user asked to stop", metadata: { reason: "MANUAL", recipientDomain: "example.org" } });
    expect(JSON.stringify(mocks.audit.mock.calls[0][1])).not.toContain("bob@");

    fakeTx({ activeSuppression: true });
    expect(await (await POST(req("/suppressions", "POST", { address: "bob@example.org", reason: "user asked to stop" }))).json()).toEqual({ code: "ALREADY_SUPPRESSED" });
  });

  it("revoke: reason required, a recorded update audited in the same transaction", async () => {
    const tx = fakeTx({ suppression: { address: "carol@example.net", reason: "COMPLAINT", revokedAt: null } });
    const { POST } = await routes.revoke();
    for (const body of [{ id: "s-1" }, { id: "s-1", reason: "" }, { id: "s-1", reason: "no" }, { id: "s 1", reason: "mailbox fixed" }]) {
      expect((await POST(req("/suppressions/revoke", "POST", body))).status).toBe(400);
    }
    expect(tx.calls).toHaveLength(0);
    const response = await POST(req("/suppressions/revoke", "POST", { id: "s-1", reason: "mailbox fixed" }));
    expect(response.status).toBe(200);
    const update = tx.calls.find(call => call.sql.startsWith(`update "PlatformEmailSuppression"`))!;
    expect(update.values).toEqual(["s-1", "admin-1", "mailbox fixed"]);
    expect(tx.calls.some(call => /delete/i.test(call.sql))).toBe(false);
    expect(mocks.audit.mock.calls[0][0]).toBe(tx);
    expect(mocks.audit.mock.calls[0][1]).toMatchObject({ action: "PLATFORM_EMAIL_SUPPRESSION_REVOKED", reason: "mailbox fixed", metadata: { reason: "COMPLAINT", recipientDomain: "example.net" } });
    expect(JSON.stringify(mocks.audit.mock.calls.map(([, entry]) => entry))).not.toContain("carol");

    fakeTx({ suppression: { address: "carol@example.net", reason: "COMPLAINT", revokedAt: new Date() } });
    expect(await (await POST(req("/suppressions/revoke", "POST", { id: "s-1", reason: "mailbox fixed" }))).json()).toEqual({ code: "ALREADY_REVOKED" });
    fakeTx({ suppression: null });
    expect(await (await POST(req("/suppressions/revoke", "POST", { id: "s-1", reason: "mailbox fixed" }))).json()).toEqual({ code: "SUPPRESSION_NOT_FOUND" });
  });

  it("reveal: one row, reason required, audited (domain only) before the address is returned", async () => {
    const order: string[] = [];
    mocks.audit.mockImplementationOnce(async () => { order.push("audit"); return "a"; });
    fakeTx({ suppression: { address: "dave@example.com", reason: "MANUAL", revokedAt: null } });
    const { POST } = await routes.reveal();
    expect((await POST(req("/suppressions/reveal", "POST", { id: "s-1" }))).status).toBe(400);
    const response = await POST(req("/suppressions/reveal", "POST", { id: "s-1", reason: "support ticket 42" }));
    order.push("response");
    expect(await response.json()).toEqual({ id: "s-1", address: "dave@example.com" });
    expect(order).toEqual(["audit", "response"]);
    expect(mocks.audit.mock.calls[0][1]).toMatchObject({ action: "PLATFORM_EMAIL_SUPPRESSION_REVEALED", metadata: { recipientDomain: "example.com" } });
    expect(JSON.stringify(mocks.audit.mock.calls[0][1])).not.toContain("dave@");
  });
});

describe("errors are codes only", () => {
  it("PlatformCommConsoleError carries a fixed status", () => {
    expect(new PlatformCommConsoleError("INVALID_INPUT").status).toBe(400);
    expect(new PlatformCommConsoleError("SETTINGS_CHANGED").status).toBe(409);
    expect(new PlatformCommConsoleError("SUPPRESSION_NOT_FOUND").status).toBe(404);
  });
});
