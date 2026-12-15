import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P3 WP-3K: the Super Admin reputation routes. Super Admin only (signed-out 401,
// tenant user 403, revoked membership 403), typed confirmation and a reason for every state action,
// optimistic version, the history row + PlatformAuditLog row + notifications in the same transaction,
// settings validated and audited. Codes only in error bodies.

type Row = Record<string, unknown>;
const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  requireSavedPlatformAdmin: vi.fn(async () => ({ id: "pa-1" })),
  checkRateLimit: vi.fn(async () => ({ allowed: true, resetSeconds: 0 })),
  audit: vi.fn(async () => "audit-1"),
  notifyUser: vi.fn(async () => undefined),
  alert: vi.fn(async () => undefined),
  state: { state: "PAUSED", observedState: "PAUSED", version: 4, warmupStage: 2, warmupStreak: 1, capOverride: null as number | null } as Row,
  settingsVersion: 1,
  statements: [] as string[],
  inTx: false,
}));

vi.mock("@/lib/server/auth", () => ({ requirePlatformAdmin: mocks.requirePlatformAdmin }));
vi.mock("@/lib/server/platform-actor", () => ({ requireSavedPlatformAdmin: mocks.requireSavedPlatformAdmin }));
vi.mock("@/lib/server/rate-limit", async (original) => ({ ...(await original<object>()), checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: mocks.notifyUser }));
vi.mock("@/lib/server/platform-alert-outbox", () => ({ enqueuePlatformAlert: mocks.alert }));

const settingsRow = () => ({
  bounceWarnPpm: 20000, bounceRestrictPpm: 30000, bouncePausePpm: 50000, complaintWarnPpm: 300, complaintRestrictPpm: 500, complaintPausePpm: 1000,
  window7dMinAccepted: 200, window24hMinAccepted: 100, warmupBaseCap: 500, warmupHealthyDays: 2, warmupAccountSharePpm: 300000, warmupMinAcceptedPerDay: 1,
  warmupMaxStage: 20, accountDailyQuota: 50000, version: mocks.settingsVersion,
});

function txQuery(sql: string, params: unknown[] = []) {
  const text = sql.replace(/\s+/g, " ").trim();
  mocks.statements.push(text);
  if (/^select 1 from "Tenant" where id = \$1/.test(text)) return { rows: params[0] === "missing" ? [] : [{ "?column?": 1 }], rowCount: params[0] === "missing" ? 0 : 1 };
  if (/^select 1 from "CommunicationDomain"/.test(text)) return { rows: params[1] === "dom-1" ? [{}] : [], rowCount: params[1] === "dom-1" ? 1 : 0 };
  if (/^select 1 from "CommunicationSendingState"/.test(text)) return { rows: [{}], rowCount: 1 };
  if (/^insert into "CommunicationSendingState"/.test(text)) return { rows: [], rowCount: 0 };
  if (/from "CommunicationSendingState" where .* for update/.test(text)) {
    return { rows: [{ tenantId: params[0], scope: params[1], scopeKey: params[2], reasonCodes: [], stateChangedAt: null, stateChangedBy: null, evaluateFrom: null, warmupLastDay: null, lastEvaluatedAt: null, createdAt: new Date(), updatedAt: new Date(), ...mocks.state }], rowCount: 1 };
  }
  if (/^update "CommunicationSendingState"/.test(text)) return { rows: [{ version: Number(mocks.state.version) + 1 }], rowCount: 1 };
  if (/^insert into "CommunicationSendingStateEvent"/.test(text)) return { rows: [], rowCount: 1 };
  if (/^select u.id from "User" u join "Role"/.test(text)) return { rows: [{ id: "tenant-admin-1" }], rowCount: 1 };
  if (/from "CommunicationReputationSettings" where id = 'singleton' for update/.test(text)) return { rows: [settingsRow()], rowCount: 1 };
  if (/^update "CommunicationReputationSettings"/.test(text)) return { rows: [{ ...settingsRow(), ...Object.fromEntries(Object.keys(settingsRow()).slice(0, 14).map((k, i) => [k, params[i]])), version: mocks.settingsVersion + 1 }], rowCount: 1 };
  return { rows: [], rowCount: 0 };
}

vi.mock("@/lib/server/platform-audit", () => ({
  writePlatformAuditRow: mocks.audit,
  withPlatformAdminTransaction: vi.fn(async (actor: { id: string }, _scope: unknown, work: (tx: unknown) => unknown) => {
    if (actor.id === "revoked") throw new Error("FORBIDDEN");
    mocks.inTx = true;
    try {
      return await work({ query: vi.fn(async (sql: string, params?: unknown[]) => txQuery(sql, params)) });
    } finally {
      mocks.inTx = false;
    }
  }),
}));
vi.mock("@/lib/db/pool", () => ({
  getPool: () => ({
    query: vi.fn(async (sql: string) => {
      const text = sql.replace(/\s+/g, " ");
      if (/from "CommunicationReputationSettings"/.test(text)) return { rows: [settingsRow()] };
      if (/has_table_privilege/.test(text)) return { rows: [{ ok: false }] };
      if (/from "Tenant" where id = \$1/.test(text)) return { rows: [{ id: "t-1", name: "One", status: "ACTIVE" }] };
      return { rows: [] };
    }),
  }),
}));

import * as overviewRoute from "@/app/api/platform-admin/communications/reputation/route";
import * as tenantRoute from "@/app/api/platform-admin/communications/reputation/[tenantId]/route";

const admin = { id: "pa-1", tenantId: null, isPlatformAdmin: true };
const req = (method = "GET", body?: unknown) => new Request("http://localhost/api/x", { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } });
const params = (tenantId: string) => ({ params: Promise.resolve({ tenantId }) });
const restore = (over: Record<string, unknown> = {}) => ({ action: "RESTORE", scope: "TENANT", reason: "Lists cleaned and consent re-checked", confirmation: "RESTORE", expectedVersion: 4, ...over });
const settingsBody = (over: Record<string, unknown> = {}) => {
  const { version: _version, ...values } = settingsRow();
  void _version;
  return { ...values, bounceWarnPpm: 15000, reason: "Tighter warning after review", expectedVersion: 1, ...over };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.statements = [];
  mocks.state = { state: "PAUSED", observedState: "PAUSED", version: 4, warmupStage: 2, warmupStreak: 1, capOverride: null };
  mocks.settingsVersion = 1;
  mocks.requirePlatformAdmin.mockResolvedValue(admin);
});

describe("auth refusals on every reputation route", () => {
  const calls = () => [
    () => overviewRoute.GET(req()),
    () => overviewRoute.PUT(req("PUT", settingsBody())),
    () => tenantRoute.GET(req(), params("t-1")),
    () => tenantRoute.POST(req("POST", restore()), params("t-1")),
  ];
  it("signed out: 401", async () => {
    mocks.requirePlatformAdmin.mockRejectedValue(new Error("UNAUTHORIZED"));
    for (const call of calls()) expect((await call()).status).toBe(401);
  });
  it("tenant user (not a platform admin): 403, nothing written", async () => {
    mocks.requirePlatformAdmin.mockRejectedValue(new Error("FORBIDDEN"));
    for (const call of calls()) expect((await call()).status).toBe(403);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it("revoked saved membership: 403", async () => {
    mocks.requireSavedPlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await tenantRoute.POST(req("POST", restore()), params("t-1"))).status).toBe(403);
    mocks.requirePlatformAdmin.mockResolvedValue({ ...admin, id: "revoked" });
    expect((await tenantRoute.POST(req("POST", restore()), params("t-1"))).status).toBe(403);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it("write rate limit: 429", async () => {
    mocks.checkRateLimit.mockResolvedValueOnce({ allowed: false, resetSeconds: 60 });
    const response = await tenantRoute.POST(req("POST", restore()), params("t-1"));
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("Super Admin actions", () => {
  it("RESTORE: history row, audit row and notifications in the same transaction; cohort restarts", async () => {
    const response = await tenantRoute.POST(req("POST", restore()), params("t-1"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.before).toMatchObject({ state: "PAUSED" });
    expect(body.after).toMatchObject({ state: "NORMAL", observedState: "NORMAL", version: 5 });
    expect(mocks.statements.some(s => /^update "CommunicationSendingState" set state = \$4/.test(s) && /"evaluateFrom" = case when \$7::boolean then now\(\)/.test(s))).toBe(true);
    expect(mocks.statements.some(s => /^insert into "CommunicationSendingStateEvent"/.test(s))).toBe(true);
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    const audit = (mocks.audit.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(audit).toMatchObject({ action: "COMMUNICATION_REPUTATION_RESTORED", actor: { kind: "PLATFORM_ADMIN", userId: "pa-1" }, reason: "Lists cleaned and consent re-checked", target: { tenantId: "t-1", type: "COMMUNICATION_SENDING_STATE" } });
    expect(mocks.notifyUser).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t-1", userId: "tenant-admin-1", title: "Email sending restored" }), expect.anything());
    expect(mocks.alert).toHaveBeenCalledWith("t-1", expect.objectContaining({ kind: "COMMUNICATION_REPUTATION", data: expect.objectContaining({ event: "RESTORED", toState: "NORMAL", enforced: true }) }), expect.anything());
  });

  it("refuses without the typed confirmation, without a reason, on a stale version, and on a no-op", async () => {
    const codes = async (body: Record<string, unknown>, tenant = "t-1") => {
      const response = await tenantRoute.POST(req("POST", body), params(tenant));
      return [response.status, (await response.json()).code];
    };
    expect(await codes(restore({ confirmation: "yes" }))).toEqual([400, "CONFIRMATION_MISMATCH"]);
    expect(await codes(restore({ reason: "ok" }))).toEqual([400, "INVALID_INPUT"]);
    expect(await codes(restore({ extra: true }))).toEqual([400, "INVALID_INPUT"]);
    expect(await codes(restore({ expectedVersion: 3 }))).toEqual([409, "STATE_CHANGED"]);
    expect(await codes(restore(), "missing")).toEqual([404, "TENANT_NOT_FOUND"]);
    expect(await codes(restore({ scope: "DOMAIN", domainId: "dom-x" }))).toEqual([404, "DOMAIN_NOT_FOUND"]);
    expect(await codes(restore({ scope: "DOMAIN" }))).toEqual([400, "INVALID_INPUT"]);
    mocks.state = { ...mocks.state, state: "NORMAL", observedState: "NORMAL" };
    expect(await codes(restore())).toEqual([409, "STATE_UNCHANGED"]);
    mocks.state = { ...mocks.state, state: "PAUSED", observedState: "PAUSED" };
    expect(await codes({ ...restore(), action: "RESTRICT", confirmation: "RESTRICT" })).toEqual([409, "INVALID_TRANSITION"]);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("PAUSE a domain by hand halves its warm-up; WARMUP sets the stage and a fixed cap", async () => {
    mocks.state = { ...mocks.state, state: "NORMAL", observedState: "NORMAL" };
    const paused = await tenantRoute.POST(req("POST", { action: "PAUSE", scope: "DOMAIN", domainId: "dom-1", reason: "Complaint spike on this domain", confirmation: "PAUSE", expectedVersion: 4 }), params("t-1"));
    expect(paused.status).toBe(200);
    expect((await paused.json()).after).toMatchObject({ scope: "DOMAIN", scopeKey: "dom-1", state: "PAUSED", warmupStage: 1 });
    expect((mocks.audit.mock.calls[0] as unknown[])[1]).toMatchObject({ action: "COMMUNICATION_REPUTATION_PAUSED", target: { type: "COMMUNICATION_SENDING_DOMAIN", id: "dom-1" } });
    const warm = await tenantRoute.POST(req("POST", { action: "WARMUP", scope: "TENANT", reason: "Known good sender, faster ramp", expectedVersion: 4, warmupStage: 4, capOverride: 3000 }), params("t-1"));
    expect(warm.status).toBe(200);
    expect((await warm.json()).after).toMatchObject({ warmupStage: 4, capOverride: 3000 });
    expect((mocks.audit.mock.calls[1] as unknown[])[1]).toMatchObject({ action: "COMMUNICATION_REPUTATION_WARMUP_CHANGED" });
  });
});

describe("settings", () => {
  it("validated, versioned and audited", async () => {
    const ok = await overviewRoute.PUT(req("PUT", settingsBody()));
    expect(ok.status).toBe(200);
    expect((await ok.json()).thresholds.bounce.warnPpm).toBe(15000);
    expect((mocks.audit.mock.calls[0] as unknown[])[1]).toMatchObject({ action: "COMMUNICATION_REPUTATION_SETTINGS_CHANGED", target: { type: "COMMUNICATION_REPUTATION_SETTINGS" } });
    const bad = await overviewRoute.PUT(req("PUT", settingsBody({ bounceWarnPpm: 60000 })));
    expect([bad.status, (await bad.json())]).toEqual([400, { code: "SETTINGS_INVALID", detail: "THRESHOLDS_INVALID" }]);
    const stale = await overviewRoute.PUT(req("PUT", settingsBody({ expectedVersion: 0 })));
    expect([stale.status, (await stale.json()).code]).toEqual([409, "SETTINGS_CHANGED"]);
  });
});

describe("reads", () => {
  it("overview and detail answer no-store with the mode (observe by default)", async () => {
    delete process.env.COMM_REPUTATION_ENFORCE;
    const overview = await overviewRoute.GET(req());
    expect(overview.status).toBe(200);
    expect(overview.headers.get("cache-control")).toBe("no-store");
    const body = await overview.json();
    expect(body.mode).toBe("OBSERVE");
    expect(body.account.readable).toBe(false);
    const detail = await tenantRoute.GET(req(), params("t-1"));
    expect(detail.status).toBe(200);
    expect((await detail.json()).tenant).toEqual({ id: "t-1", name: "One", status: "ACTIVE" });
  });
});
