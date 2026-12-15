import { beforeEach, describe, expect, it, vi } from "vitest";

// P2 domain setup (p2-1 task 1.7, owner decision Q4): route authorization. Tenant Admin only, and only
// when the Super Admin has turned the feature on; the workspace comes from the session, never the
// body; another workspace's id is 404; the Super Admin list is GET only; every write is audited.

const auth = vi.hoisted(() => ({ requireTenantAdmin: vi.fn(), requirePlatformAdmin: vi.fn() }));
const db = vi.hoisted(() => ({
  settings: null as null | { enabled: boolean; domainLimit: number },
  domains: [] as any[],
  used: 0,
  ownership: [] as any[],
  executed: [] as string[],
}));
const audit = vi.hoisted(() => ({ writeAuditRow: vi.fn(async () => "audit-1") }));
const platform = vi.hoisted(() => ({
  withPlatformAdminTransaction: vi.fn(async (_actor: any, _scope: any, work: any) => work({ query: vi.fn(async (sql: string) => (/from "Tenant"/.test(sql) ? { rowCount: 1, rows: [{ id: "tenant-b" }] } : { rowCount: 1, rows: [] })) })),
  writePlatformAuditRow: vi.fn(async () => "p-1"),
  writePlatformTenantCopy: vi.fn(async () => "c-1"),
}));

function answer(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, " ");
  if (/from "CommunicationDomainSettings"/.test(text)) return db.settings ? [db.settings] : [];
  if (/count\(\*\)::int as count from "CommunicationDomain"/.test(text)) return [{ count: db.used }];
  if (/from "CommunicationDomainOwnership"/.test(text)) return db.ownership;
  if (/from "CommunicationSesTenant"/.test(text) && /^select/.test(text.trim())) return [];
  if (/insert into "CommunicationSesTenant"/.test(text)) return [{ id: "ses-1", sesTenantName: params[5] }];
  if (/from "CommunicationDomain" d where d."tenantId" = \$1 and d.id = \$2/.test(text)) return db.domains.filter(d => d.tenantId === params[0] && d.id === params[1]);
  if (/from "CommunicationDomain" d where d."tenantId" = \$1/.test(text)) return db.domains.filter(d => d.tenantId === params[0]);
  if (/from "CommunicationDomainCheck"/.test(text)) return [];
  return [];
}

vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/audit-write", () => audit);
vi.mock("@/lib/server/platform-audit", () => platform);
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async (sql: string, params: any[] = [], client?: any) => (client ? (await client.query(sql, params)).rows : answer(sql, params))),
  queryOne: vi.fn(async (sql: string, params: any[] = [], client?: any) => (client ? (await client.query(sql, params)).rows[0] : answer(sql, params)[0]) ?? null),
  queryAsSystem: vi.fn(async () => []),
}));
vi.mock("@/lib/db/pool", () => ({
  getPool: () => ({
    connect: async () => ({
      query: vi.fn(async (sql: string, params: any[] = []) => {
        db.executed.push(sql.replace(/\s+/g, " ").trim());
        if (/insert into "CommunicationDomain" \(/.test(sql)) {
          db.domains.push({ id: params[0], tenantId: params[1], domain: params[5], displayDomain: params[6], mailFromDomain: params[7], state: "REQUESTED", dkimTokens: [], driftCodes: [], verifiedForSending: false, createdAt: new Date() });
        }
        if (/^\s*commit/.test(sql)) return { rowCount: 0, rows: [], command: "COMMIT" };
        return { rowCount: 1, rows: answer(sql, params) };
      }),
      release: vi.fn(),
    }),
  }),
}));

import { GET as listRoute, POST as addRoute } from "@/app/api/communications/domains/route";
import { GET as settingsRoute } from "@/app/api/communications/domains/settings/route";
import { GET as detailRoute } from "@/app/api/communications/domains/[id]/route";
import * as platformList from "@/app/api/platform-admin/communications/domains/route";
import { PUT as platformSettings } from "@/app/api/platform-admin/communications/domains/settings/route";

const admin = { id: "user-a", tenantId: "tenant-a", isTenantAdmin: true };
const req = (method = "GET", body?: unknown) => new Request("http://localhost/api/communications/domains", { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  db.settings = null;
  db.domains = [];
  db.used = 0;
  db.ownership = [];
  db.executed = [];
  auth.requireTenantAdmin.mockResolvedValue(admin);
  auth.requirePlatformAdmin.mockResolvedValue({ id: "platform-1", tenantId: null, isPlatformAdmin: true });
});

describe("Tenant Admin routes", () => {
  it("non-admins are refused by requireTenantAdmin (403), signed-out users 401", async () => {
    auth.requireTenantAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await listRoute(req())).status).toBe(403);
    auth.requireTenantAdmin.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await listRoute(req())).status).toBe(401);
  });

  it("with the feature off (no settings row) every domain route answers FEATURE_DISABLED", async () => {
    for (const response of [await listRoute(req()), await addRoute(req("POST", { domain: "acme.com" })), await detailRoute(req(), params("11111111-1111-1111-1111-111111111111"))]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ errorCode: "FEATURE_DISABLED" });
    }
    expect(db.executed.some(sql => sql.startsWith("insert"))).toBe(false);
  });

  it("the settings probe says only 'off' while disabled", async () => {
    expect(await (await settingsRoute(req())).json()).toEqual({ enabled: false });
    db.settings = { enabled: true, domainLimit: 3 };
    db.used = 1;
    expect(await (await settingsRoute(req())).json()).toEqual({ enabled: true, domainLimit: 3, used: 1 });
  });

  it("the default limit is 3 and adding past it is QUOTA_EXCEEDED", async () => {
    db.settings = { enabled: true, domainLimit: 3 };
    db.used = 3;
    const response = await addRoute(req("POST", { domain: "acme.com" }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ errorCode: "QUOTA_EXCEEDED" });
  });

  it("invalid and reserved domains are refused before any write", async () => {
    db.settings = { enabled: true, domainLimit: 3 };
    for (const [domain, code] of [["http://acme.com", "DOMAIN_INVALID"], ["co.in", "DOMAIN_PUBLIC_SUFFIX"], ["auth.unnatify.com", "DOMAIN_PLATFORM_RESERVED"]]) {
      const response = await addRoute(req("POST", { domain }));
      expect(await response.json()).toMatchObject({ errorCode: code });
    }
    expect(db.executed).toEqual([]);
  });

  it("a domain owned by another workspace is refused without naming it", async () => {
    db.settings = { enabled: true, domainLimit: 3 };
    db.ownership = [{ domain: "acme.com", scope: "TENANT", tenantId: "tenant-b" }];
    const response = await addRoute(req("POST", { domain: "mail.acme.com" }));
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body.errorCode).toBe("DOMAIN_OVERLAP_ELSEWHERE");
    expect(JSON.stringify(body)).not.toContain("tenant-b");
  });

  it("adds a domain for the SESSION's workspace (a body tenantId is ignored), queues provisioning and audits", async () => {
    db.settings = { enabled: true, domainLimit: 3 };
    const response = await addRoute(req("POST", { domain: "Acme.com", tenantId: "tenant-b" }));
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toMatchObject({ domain: "acme.com", mailFromDomain: "bounce.acme.com", state: "REQUESTED", sendingAvailable: false, recordsReady: false });
    expect(db.domains[0].tenantId).toBe("tenant-a");
    expect(db.executed.some(sql => sql.includes('insert into "CommunicationProvisioningJob"') && sql.includes("'PROVISION'"))).toBe(true);
    expect(db.executed.some(sql => sql.includes('insert into "CommunicationDomainOwnership"'))).toBe(true);
    expect(db.executed.some(sql => /SenderIdentity/.test(sql))).toBe(false);
    expect(audit.writeAuditRow).toHaveBeenCalledWith(admin, expect.objectContaining({ action: "COMMUNICATION_DOMAIN_ADDED", entityType: "CommunicationDomain", after: expect.objectContaining({ domain: "acme.com" }) }), expect.anything());
  });

  it("another workspace's domain id is 404", async () => {
    db.settings = { enabled: true, domainLimit: 3 };
    db.domains = [{ id: "22222222-2222-2222-2222-222222222222", tenantId: "tenant-b", domain: "b.com", displayDomain: "b.com", mailFromDomain: "bounce.b.com", state: "AWAITING_DNS", dkimTokens: [], driftCodes: [] }];
    const response = await detailRoute(req(), params("22222222-2222-2222-2222-222222222222"));
    expect(response.status).toBe(404);
  });
});

describe("Super Admin routes", () => {
  it("the domain list is GET only (read only)", async () => {
    expect(Object.keys(platformList).sort()).toEqual(["GET"]);
    expect((await platformList.GET(req())).status).toBe(200);
    auth.requirePlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await platformList.GET(req())).status).toBe(403);
  });

  it("turning the feature on is audited to PlatformAuditLog and the workspace's log; the limit keeps its default of 3", async () => {
    const response = await platformSettings(new Request("http://localhost/x", { method: "PUT", body: JSON.stringify({ tenantId: "tenant-b", enabled: true }) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ tenantId: "tenant-b", enabled: true, domainLimit: 3 });
    expect(platform.writePlatformAuditRow).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "COMMUNICATION_EMAIL_DOMAINS_CHANGED", target: { type: "TENANT", id: "tenant-b", tenantId: "tenant-b" }, after: { enabled: true, domainLimit: 3 } }), expect.anything());
    expect(platform.writePlatformTenantCopy).toHaveBeenCalled();
  });

  it("rejects a bad limit and non-platform admins", async () => {
    const bad = await platformSettings(new Request("http://localhost/x", { method: "PUT", body: JSON.stringify({ tenantId: "tenant-b", enabled: true, domainLimit: 51 }) }));
    expect(await bad.json()).toMatchObject({ errorCode: "INVALID_SETTINGS" });
    auth.requirePlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await platformSettings(new Request("http://localhost/x", { method: "PUT", body: "{}" }))).status).toBe(403);
  });
});
