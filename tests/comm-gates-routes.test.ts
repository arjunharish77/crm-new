import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-A: the gate routes. Super Admin only for the controls (signed-out 401,
// tenant user 403, revoked membership 403), typed confirmation, version check and a PlatformAuditLog
// row in the same transaction for the stop; feature changes through the existing module path with a
// reason; the tenant read is the workspace's own, partners refused, no internal reason returned.

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  requireInternalUser: vi.fn(),
  requireSavedPlatformAdmin: vi.fn(async () => ({ id: "pa-1" })),
  checkRateLimit: vi.fn(async () => ({ allowed: true, resetSeconds: 0 })),
  audit: vi.fn(async () => "audit-1"),
  setTenantModuleStatus: vi.fn(),
  stop: { active: false, version: 3 },
  txStatements: [] as string[],
  snapshot: { stopActive: false, tenantStatus: "ACTIVE", entitlements: {} as Record<string, unknown>, domainsEnabled: false },
}));

vi.mock("@/lib/server/auth", () => ({ requirePlatformAdmin: mocks.requirePlatformAdmin, requireInternalUser: mocks.requireInternalUser }));
vi.mock("@/lib/server/platform-actor", () => ({ requireSavedPlatformAdmin: mocks.requireSavedPlatformAdmin }));
vi.mock("@/lib/server/rate-limit", async (original) => ({ ...(await original<object>()), checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/server/module-entitlements", async (original) => ({ ...(await original<object>()), setTenantModuleStatus: mocks.setTenantModuleStatus }));
vi.mock("@/lib/server/platform-audit", () => ({
  writePlatformAuditRow: mocks.audit,
  withPlatformAdminTransaction: vi.fn(async (actor: { id: string }, _scope: unknown, work: (tx: unknown) => unknown) => {
    if (actor.id === "revoked") throw new Error("FORBIDDEN");
    const tx = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        const text = sql.replace(/\s+/g, " ").trim();
        mocks.txStatements.push(text);
        if (/^select active, version from "CommunicationEmergencyStop"/.test(text)) return { rows: [{ ...mocks.stop }] };
        if (/^update "CommunicationEmergencyStop" set active = true/.test(text)) { mocks.stop = { active: true, version: mocks.stop.version + 1 }; return { rows: [{ version: mocks.stop.version }] }; }
        if (/^update "CommunicationEmergencyStop" set active = false/.test(text)) { mocks.stop = { active: false, version: mocks.stop.version + 1 }; return { rows: [{ version: mocks.stop.version }] }; }
        if (/from "CommunicationEmergencyStop" s left join/.test(text)) return { rows: [{ ...mocks.stop, reason: params[0] ?? "r", startedAt: null, startedByEmail: null, liftedAt: null, liftedByEmail: null, liftReason: null, updatedAt: null }] };
        return { rows: [] };
      }),
    };
    return work(tx);
  }),
}));
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async (sql: string) => (/"stopActive"/.test(sql) ? [mocks.snapshot] : [])),
  queryOne: vi.fn(async () => null),
  queryAsSystem: vi.fn(async (sql: string) => {
    if (/from "CommunicationEmergencyStop" s/.test(sql)) return [{ ...mocks.stop, reason: "secret internal note", startedAt: null, startedByEmail: "ops@example.com", liftedAt: null, liftedByEmail: null, liftReason: null, updatedAt: null }];
    if (/from "Tenant" t left join "CommunicationDomainSettings"/.test(sql)) return [
      { tenantId: "t-1", tenantName: "One", tenantStatus: "ACTIVE", entitlements: null, domainsEnabled: false },
      { tenantId: "t-2", tenantName: "Two", tenantStatus: "ACTIVE", entitlements: { COMMUNICATIONS_EMAIL: { status: "TRIAL", trialEndsAt: "2000-01-01T00:00:00Z", reason: "pilot", updatedAt: null } }, domainsEnabled: true },
    ];
    return [];
  }),
  queryOneAsSystem: vi.fn(async () => null),
}));

import * as gatesRoute from "@/app/api/platform-admin/communications/gates/route";
import { PATCH as featureRoute } from "@/app/api/platform-admin/communications/gates/[tenantId]/route";
import * as stopRoute from "@/app/api/platform-admin/communications/emergency-stop/route";
import { GET as tenantRoute } from "@/app/api/communications/entitlements/route";

const admin = { id: "pa-1", tenantId: null, isPlatformAdmin: true };
const req = (method = "GET", body?: unknown) => new Request("http://localhost/api/x", { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } });
const params = (tenantId: string) => ({ params: Promise.resolve({ tenantId }) });
const stopBody = (over: Record<string, unknown> = {}) => ({ active: true, reason: "SES incident, holding all tenant mail", confirmation: "STOP", expectedVersion: 3, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stop = { active: false, version: 3 };
  mocks.txStatements = [];
  mocks.snapshot = { stopActive: false, tenantStatus: "ACTIVE", entitlements: {}, domainsEnabled: false };
  mocks.requirePlatformAdmin.mockResolvedValue(admin);
});

describe("auth refusals on every Super Admin gate route", () => {
  const calls = () => [
    () => gatesRoute.GET(req()),
    () => featureRoute(req("PATCH", { featureKey: "COMMUNICATIONS_EMAIL", status: "ENABLED", reason: "pilot customer" }), params("t-1")),
    () => stopRoute.GET(req()),
    () => stopRoute.PUT(req("PUT", stopBody())),
  ];
  it("signed out: 401", async () => {
    mocks.requirePlatformAdmin.mockRejectedValue(new Error("UNAUTHORIZED"));
    for (const call of calls()) expect((await call()).status).toBe(401);
  });
  it("tenant user (not a platform admin): 403, nothing changes", async () => {
    mocks.requirePlatformAdmin.mockRejectedValue(new Error("FORBIDDEN"));
    for (const call of calls()) expect((await call()).status).toBe(403);
    expect(mocks.setTenantModuleStatus).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it("saved membership revoked: 403", async () => {
    mocks.requireSavedPlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await stopRoute.PUT(req("PUT", stopBody()))).status).toBe(403);
    expect(mocks.stop.active).toBe(false);
  });
  it("writes are rate limited", async () => {
    mocks.checkRateLimit.mockResolvedValueOnce({ allowed: false, resetSeconds: 60 });
    const response = await stopRoute.PUT(req("PUT", stopBody()));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
  });
});

describe("emergency stop", () => {
  it("starts with a typed confirmation and a reason; audited in the same transaction", async () => {
    const response = await stopRoute.PUT(req("PUT", stopBody()));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(mocks.stop).toEqual({ active: true, version: 4 });
    expect(mocks.audit).toHaveBeenCalledTimes(1);
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      action: "COMMUNICATION_EMERGENCY_STOP_STARTED", actor: { kind: "PLATFORM_ADMIN", userId: "pa-1" },
      before: { active: false, version: 3 }, after: { active: true, version: 4 }, reason: "SES incident, holding all tenant mail", channel: "HTTP",
    }), expect.objectContaining({ authorityClient: expect.anything() }));
    expect(mocks.txStatements.findIndex(s => s.includes("for update"))).toBeLessThan(mocks.txStatements.findIndex(s => s.startsWith("update")));
  });

  it("lifts with RESUME; audited as LIFTED", async () => {
    mocks.stop = { active: true, version: 4 };
    const response = await stopRoute.PUT(req("PUT", stopBody({ active: false, confirmation: "RESUME", expectedVersion: 4, reason: "SES recovered" })));
    expect(response.status).toBe(200);
    expect(mocks.stop.active).toBe(false);
    expect(mocks.audit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "COMMUNICATION_EMERGENCY_STOP_LIFTED", reason: "SES recovered" }), expect.anything());
  });

  it("refuses a wrong confirmation, a short reason, extra fields, a stale version and a no-op", async () => {
    expect(await (await stopRoute.PUT(req("PUT", stopBody({ confirmation: "stop" })))).json()).toEqual({ code: "CONFIRMATION_MISMATCH" });
    expect((await stopRoute.PUT(req("PUT", stopBody({ reason: "x" })))).status).toBe(400);
    expect((await stopRoute.PUT(req("PUT", { ...stopBody(), tenantId: "t-1" }))).status).toBe(400);
    expect(await (await stopRoute.PUT(req("PUT", stopBody({ expectedVersion: 2 })))).json()).toEqual({ code: "SETTINGS_CHANGED" });
    mocks.stop = { active: true, version: 3 };
    expect(await (await stopRoute.PUT(req("PUT", stopBody()))).json()).toEqual({ code: "STOP_UNCHANGED" });
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe("per-workspace features", () => {
  it("lists every workspace: no row = off; an ended trial shows as ended", async () => {
    const body = await (await gatesRoute.GET(req())).json();
    expect(body.tenants[0].features.COMMUNICATIONS_EMAIL.state).toBe("OFF");
    expect(body.tenants[1].features.COMMUNICATIONS_EMAIL.state).toBe("TRIAL_EXPIRED");
    expect(body.tenants[1].features.COMMUNICATIONS_EMAIL_DOMAINS.state).toBe("ON");
    expect(body.tenants[0].features.COMMUNICATIONS_EMAIL_CAMPAIGNS.state).toBe("OFF"); // built since P3 WP-3A, default off
  });

  it("changes go through the existing module path with the reason", async () => {
    mocks.setTenantModuleStatus.mockResolvedValue({ moduleKey: "COMMUNICATIONS_EMAIL", status: "ENABLED", trialEndsAt: null });
    const response = await featureRoute(req("PATCH", { featureKey: "COMMUNICATIONS_EMAIL", status: "ENABLED", reason: "pilot customer" }), params("t-1"));
    expect(response.status).toBe(200);
    expect(mocks.setTenantModuleStatus).toHaveBeenCalledWith(expect.objectContaining({ id: "pa-1", isPlatformAdmin: true }), "t-1", "COMMUNICATIONS_EMAIL", "ENABLED", "pilot customer", { trialEndsAt: null });
  });

  it("refuses a missing reason, a non-Communications key and the domain key (set on its own page)", async () => {
    for (const body of [
      { featureKey: "COMMUNICATIONS_EMAIL", status: "ENABLED" },
      { featureKey: "MARKETING", status: "DISABLED", reason: "not mine to change" },
      { featureKey: "COMMUNICATIONS_EMAIL_DOMAINS", status: "ENABLED", reason: "use the domains page" },
    ]) expect((await featureRoute(req("PATCH", body), params("t-1"))).status).toBe(400);
    expect(mocks.setTenantModuleStatus).not.toHaveBeenCalled();
  });

  it("maps the module errors: unbuilt, dependency, unknown workspace", async () => {
    mocks.setTenantModuleStatus.mockRejectedValueOnce(new Error("MODULE_NOT_AVAILABLE"));
    expect(await (await featureRoute(req("PATCH", { featureKey: "COMMUNICATIONS_EMAIL_CAMPAIGNS", status: "ENABLED", reason: "too early" }), params("t-1"))).json()).toEqual({ code: "FEATURE_UNAVAILABLE" });
    const { ModuleDependencyError } = await import("@/lib/server/module-entitlements");
    mocks.setTenantModuleStatus.mockRejectedValueOnce(new ModuleDependencyError("Bulk email requires Email through Unnatify. Enable Email through Unnatify first."));
    const dep = await featureRoute(req("PATCH", { featureKey: "COMMUNICATIONS_EMAIL_BULK", status: "ENABLED", reason: "pilot customer" }), params("t-1"));
    expect(dep.status).toBe(409);
    expect(await dep.json()).toEqual({ code: "MODULE_DEPENDENCY", message: "Bulk email requires Email through Unnatify. Enable Email through Unnatify first." });
    mocks.setTenantModuleStatus.mockRejectedValueOnce(new Error("TENANT_NOT_FOUND"));
    expect((await featureRoute(req("PATCH", { featureKey: "COMMUNICATIONS_EMAIL", status: "DISABLED", reason: "pilot ended" }), params("nope"))).status).toBe(404);
  });
});

describe("tenant read", () => {
  it("own workspace only (session), defaults off, paused flag without the internal reason", async () => {
    mocks.requireInternalUser.mockResolvedValue({ id: "u-1", tenantId: "t-1", isTenantAdmin: true });
    mocks.snapshot.stopActive = true;
    const response = await tenantRoute(req());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.paused).toBe(true);
    expect(body.features.find((f: { key: string }) => f.key === "COMMUNICATIONS_EMAIL").state).toBe("OFF");
    expect(body.actions["communication.send"]).toEqual({ allowed: false, code: "COMMUNICATIONS_PAUSED" });
    expect(body.actions["communication.consent.manage"]).toEqual({ allowed: true });
    expect(body.actions).not.toHaveProperty(["platform.communication.pause"]);
    expect(JSON.stringify(body)).not.toMatch(/secret internal note|ops@example.com/);
  });
  it("reports campaign actions from the role's campaign rights for non-admins (P3 WP-3A)", async () => {
    const on = { status: "ENABLED", trialEndsAt: null };
    mocks.snapshot.entitlements = { COMMUNICATIONS_EMAIL: on, COMMUNICATIONS_EMAIL_BULK: on, COMMUNICATIONS_EMAIL_CAMPAIGNS: on };
    const read = async (user: Record<string, unknown>) => {
      mocks.requireInternalUser.mockResolvedValueOnce({ id: "u-2", tenantId: "t-1", isTenantAdmin: false, ...user });
      return (await (await tenantRoute(req())).json()).actions;
    };
    const manager = await read({ role: { permissions: { modules: {}, emailCampaignsManage: true } } });
    expect(manager["communication.campaign.manage"]).toEqual({ allowed: true });
    expect(manager["communication.campaign.approve"]).toEqual({ allowed: false, code: "FORBIDDEN" });
    const approver = await read({ role: { permissions: {} }, permissionTemplates: [{ permissions: { emailCampaignsApprove: true } }] });
    expect(approver["communication.campaign.approve"]).toEqual({ allowed: true });
    expect(approver["communication.campaign.manage"]).toEqual({ allowed: false, code: "FORBIDDEN" });
    const none = await read({ role: { permissions: { modules: { leads: "full" } } } });
    expect(none["communication.campaign.manage"]).toEqual({ allowed: false, code: "FORBIDDEN" });
    // A string "true" is not a grant.
    expect((await read({ role: { permissions: { emailCampaignsManage: "true" } } }))["communication.campaign.manage"]).toEqual({ allowed: false, code: "FORBIDDEN" });
  });

  it("partners and signed-out callers are refused; no workspace is 400", async () => {
    mocks.requireInternalUser.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await tenantRoute(req())).status).toBe(403);
    mocks.requireInternalUser.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await tenantRoute(req())).status).toBe(401);
    mocks.requireInternalUser.mockResolvedValueOnce({ id: "pa-1", tenantId: null, isPlatformAdmin: true });
    expect((await tenantRoute(req())).status).toBe(400);
  });
});
