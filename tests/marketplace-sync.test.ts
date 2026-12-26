// Keep delivery tests independent of real DNS; destination guard has its own security tests.
vi.mock("node:dns/promises", () => ({ default: { lookup: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]) } }));
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const moduleMocks = vi.hoisted(() => ({ assertModuleEnabled: vi.fn().mockResolvedValue(undefined), isModuleEnabledForTenant: vi.fn().mockResolvedValue(true) }));
const crmMocks = vi.hoisted(() => ({
  getLeadForTenant: vi.fn(),
  getOpportunityForTenant: vi.fn(),
  updateLeadForTenant: vi.fn(),
  updateOpportunityForTenant: vi.fn(),
  listLeadsForTenant: vi.fn(),
  listOpportunitiesForTenantByType: vi.fn(),
}));
const notificationMocks = vi.hoisted(() => ({ createUserNotification: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/module-entitlements", () => moduleMocks);
vi.mock("@/lib/server/crm", () => crmMocks);
// The reader's own records, as a where clause: the tenant, then the sync's own conditions.
const ownRecords = vi.hoisted(() => async () => ({ sql: 'where "tenantId" = $1', values: ["tenant-a"] as unknown[] }));
vi.mock("@/lib/repositories/leads-postgres", async (original) => ({ ...(await original<typeof import("@/lib/repositories/leads-postgres")>()), leadListWhere: vi.fn(ownRecords) }));
vi.mock("@/lib/repositories/opportunities-postgres", async (original) => ({ ...(await original<typeof import("@/lib/repositories/opportunities-postgres")>()), opportunityListWhere: vi.fn(ownRecords) }));
vi.mock("@/lib/server/notifications", () => notificationMocks);

import {
  applyFieldMapping,
  resolveUpdateConflict,
  getOrCreateSyncConfig,
  updateSyncConfig,
  listFieldMappingsForInstall,
  setFieldMappings,
  listSyncRunsForInstall,
  runSyncForInstall,
  processDueAppSyncs,
  dryRunSync,
  prepareIncomingPayload,
  triggerSyncNow,
  loadSyncContext,
} from "@/lib/server/marketplace-sync";
import { encryptSecretAtRest } from "@/lib/server/secret-encryption";

const user = { id: "user-1", tenantId: "tenant-a" };

describe("applyFieldMapping", () => {
  const mappings = [
    { crmField: "name", appField: "full_name" },
    { crmField: "email", appField: "contact_email" },
  ];

  it("renames CRM field names to app field names in the toApp direction", () => {
    const result = applyFieldMapping({ name: "Jane", email: "jane@x.com", status: "NEW" }, mappings, "toApp");
    expect(result).toEqual({ full_name: "Jane", contact_email: "jane@x.com", status: "NEW" });
  });

  it("renames app field names back to CRM field names in the toCrm direction", () => {
    const result = applyFieldMapping({ full_name: "Jane", contact_email: "jane@x.com", status: "NEW" }, mappings, "toCrm");
    expect(result).toEqual({ name: "Jane", email: "jane@x.com", status: "NEW" });
  });

  it("maps phone variants outbound only and never writes them back", () => {
    const mappings = [{ crmField: "phone.countryCodeDigits", appField: "cc" }, { crmField: "phone.national", appField: "mobile" }, { crmField: "phone", appField: "full", phoneFormat: "DASHED" }];
    expect(applyFieldMapping({ phone: "+919876543210" }, mappings, "toApp")).toEqual({ cc: "91", mobile: "9876543210", full: "+91-9876543210" });
    expect(applyFieldMapping({ cc: "1", mobile: "x", full: "+12025550123" }, mappings, "toCrm")).toEqual({ phone: "+12025550123" });
  });

  it("keeps a legacy invalid phone as stored instead of throwing", () => {
    expect(applyFieldMapping({ phone: "12345" }, [{ crmField: "phone.e164", appField: "p" }, { crmField: "phone", appField: "q", phoneFormat: "DASHED" }], "toApp")).toEqual({ p: "12345", q: "12345" });
  });

  it("returns a shallow copy unchanged when there are no mappings", () => {
    const record = { name: "Jane" };
    const result = applyFieldMapping(record, [], "toApp");
    expect(result).toEqual(record);
    expect(result).not.toBe(record);
  });

  it("leaves fields with no matching mapping untouched", () => {
    const result = applyFieldMapping({ unrelated: "value" }, mappings, "toApp");
    expect(result).toEqual({ unrelated: "value" });
  });
});

describe("resolveUpdateConflict", () => {
  it("allows the update when no expectedUpdatedAt is provided", () => {
    expect(resolveUpdateConflict("CRM_WINS", "2026-01-02T00:00:00.000Z", undefined)).toEqual({ allowed: true });
  });

  it("allows the update when expectedUpdatedAt matches the current record", () => {
    expect(resolveUpdateConflict("CRM_WINS", "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z")).toEqual({ allowed: true });
  });

  it("rejects a stale update under CRM_WINS", () => {
    const result = resolveUpdateConflict("CRM_WINS", "2026-01-02T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    expect(result.allowed).toBe(false);
  });

  it("allows a stale update under APP_WINS", () => {
    const result = resolveUpdateConflict("APP_WINS", "2026-01-02T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    expect(result.allowed).toBe(true);
  });

  it("rejects a stale update under NEWEST_WINS (degrades to trusting the CRM's current state)", () => {
    const result = resolveUpdateConflict("NEWEST_WINS", "2026-01-02T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    expect(result.allowed).toBe(false);
  });
});

describe("getOrCreateSyncConfig", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
    moduleMocks.assertModuleEnabled.mockReset().mockResolvedValue(undefined);
    moduleMocks.isModuleEnabledForTenant.mockReset().mockResolvedValue(true);
  });

  it("throws APP_INSTALL_NOT_FOUND when the install doesn't belong to this tenant", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(getOrCreateSyncConfig(user, "install-1")).rejects.toThrow("APP_INSTALL_NOT_FOUND");
  });

  it("returns the existing config without inserting", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "install-1", appId: "app-1" }).mockResolvedValueOnce({ id: "config-1", installId: "install-1" });
    const config = await getOrCreateSyncConfig(user, "install-1");
    expect(config).toEqual({ id: "config-1", installId: "install-1" });
    expect(dbMocks.queryOne).toHaveBeenCalledTimes(2);
  });

  it("creates a default config row when none exists yet", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "install-1", appId: "app-1" })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "config-1", installId: "install-1" });
    const config = await getOrCreateSyncConfig(user, "install-1");
    expect(config).toEqual({ id: "config-1", installId: "install-1" });
    expect(String(dbMocks.queryOne.mock.calls[2][0])).toContain('insert into "TenantAppSyncConfig"');
  });
});

describe("updateSyncConfig", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
    moduleMocks.assertModuleEnabled.mockReset().mockResolvedValue(undefined);
    moduleMocks.isModuleEnabledForTenant.mockReset().mockResolvedValue(true);
  });

  function mockExistingConfig() {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "install-1", appId: "app-1" }).mockResolvedValueOnce({ id: "config-1" });
  }

  it("rejects an invalid sync direction", async () => {
    mockExistingConfig();
    await expect(updateSyncConfig(user, "install-1", { syncDirection: "SIDEWAYS" })).rejects.toThrow("INVALID_SYNC_DIRECTION");
  });

  it("rejects an invalid conflict resolution strategy", async () => {
    mockExistingConfig();
    await expect(updateSyncConfig(user, "install-1", { conflictResolution: "COIN_FLIP" })).rejects.toThrow("INVALID_CONFLICT_RESOLUTION");
  });

  it("rejects an invalid enabled module", async () => {
    mockExistingConfig();
    await expect(updateSyncConfig(user, "install-1", { enabledModules: ["tasks"] })).rejects.toThrow("INVALID_ENABLED_MODULE");
  });

  it("updates only the provided fields", async () => {
    mockExistingConfig();
    dbMocks.queryOne.mockResolvedValueOnce({ id: "config-1", syncDirection: "APP_TO_CRM" });
    const updated = await updateSyncConfig(user, "install-1", { syncDirection: "APP_TO_CRM" });
    expect((updated as any).syncDirection).toBe("APP_TO_CRM");
  });
});

describe("listFieldMappingsForInstall / setFieldMappings", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
    dbMocks.query.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(0);
    moduleMocks.assertModuleEnabled.mockReset().mockResolvedValue(undefined);
    moduleMocks.isModuleEnabledForTenant.mockReset().mockResolvedValue(true);
  });

  it("rejects a crmField that isn't a real mappable column for the module", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "install-1", appId: "app-1" });
    await expect(setFieldMappings(user, "install-1", "leads", [{ crmField: "notARealField", appField: "x" }])).rejects.toThrow("INVALID_CRM_FIELD:notARealField");
  });

  it("accepts a phone variant field for leads and refuses an unknown one", async () => {
    dbMocks.queryOne.mockResolvedValue({ id: "install-1", appId: "app-1" });
    dbMocks.query.mockResolvedValue([]);
    await expect(setFieldMappings(user, "install-1", "leads", [{ crmField: "phone.e164", appField: "p" }])).resolves.toEqual([]);
    await expect(setFieldMappings(user, "install-1", "leads", [{ crmField: "phone.fax", appField: "p" }])).rejects.toThrow("INVALID_CRM_FIELD:phone.fax");
  });

  it("rejects a mapping with a blank appField", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "install-1", appId: "app-1" });
    await expect(setFieldMappings(user, "install-1", "leads", [{ crmField: "name", appField: "  " }])).rejects.toThrow("APP_FIELD_REQUIRED");
  });

  it("replaces all mappings for the module (delete then insert)", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "install-1", appId: "app-1" }).mockResolvedValueOnce({ id: "install-1", appId: "app-1" });
    dbMocks.query.mockResolvedValueOnce([{ id: "m1", module: "leads", crmField: "name", appField: "full_name" }]);
    const result = await setFieldMappings(user, "install-1", "leads", [{ crmField: "name", appField: "full_name" }]);
    expect(result).toEqual([{ id: "m1", module: "leads", crmField: "name", appField: "full_name" }]);
    const deleteCall = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes("delete from"));
    expect(deleteCall?.[1]).toEqual(["install-1", "leads"]);
    const insertCall = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes("insert into"));
    expect(insertCall?.[1]).toEqual(expect.arrayContaining(["tenant-a", "install-1", "leads", "name", "full_name"]));
  });
});

describe("listSyncRunsForInstall / triggerSyncNow", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
    dbMocks.query.mockReset();
    moduleMocks.assertModuleEnabled.mockReset().mockResolvedValue(undefined);
    moduleMocks.isModuleEnabledForTenant.mockReset().mockResolvedValue(true);
  });

  it("listSyncRunsForInstall throws APP_INSTALL_NOT_FOUND for another tenant's install", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(listSyncRunsForInstall(user, "install-1")).rejects.toThrow("APP_INSTALL_NOT_FOUND");
  });

  it("listSyncRunsForInstall scopes the query to the install", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "install-1", appId: "app-1" });
    dbMocks.query.mockResolvedValueOnce([{ id: "run-1" }]);
    const runs = await listSyncRunsForInstall(user, "install-1");
    expect(runs).toHaveLength(1);
    expect(dbMocks.query.mock.calls[0][1]).toEqual(["install-1", 50]);
  });
});

describe("runSyncForInstall", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.execute.mockReset().mockResolvedValue(0);
    crmMocks.listLeadsForTenant.mockReset();
    crmMocks.listOpportunitiesForTenantByType.mockReset();
    notificationMocks.createUserNotification.mockReset().mockResolvedValue(undefined);
    vi.unstubAllGlobals();
  });

  it("skips when no sync config exists for the install", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    const result = await runSyncForInstall("install-1");
    expect(result).toEqual({ skipped: true });
  });

  it("skips when syncDirection is APP_TO_CRM (nothing for the CRM to push)", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ installId: "install-1", syncDirection: "APP_TO_CRM" });
    const result = await runSyncForInstall("install-1");
    expect(result).toEqual({ skipped: true });
  });

  it("marks the config FAILED when the app has no webhookUrl configured", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ installId: "install-1", syncDirection: "CRM_TO_APP", enabledModules: ["leads"] })
      .mockResolvedValueOnce({ tenantId: "tenant-a", appId: "app-1" })
      .mockResolvedValueOnce({ webhookUrl: null, name: "Test App" });

    const result = await runSyncForInstall("install-1");
    expect(result).toEqual({ skipped: true });
    const updateCall = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes("TenantAppSyncConfig"));
    expect(String(updateCall?.[0])).toContain("'FAILED'");
  });

  // The database as the sync reads it: the config with its place, the install, the app, and the changes in order.
  type Change = { id: string; at: string };
  function prime(options: { config?: Record<string, unknown>; changes?: Change[]; signingSecret?: string | null; grants?: Array<{ moduleKey: string; scope: string }> }) {
    const changes = options.changes ?? [];
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('from "TenantAppSyncConfig" c join "TenantAppInstall"')) return { installId: "install-1", syncDirection: "CRM_TO_APP", enabledModules: ["leads"], syncedThrough: "2026-01-01T00:00:00.000000Z", connectedAt: "2025-06-01T00:00:00.000000Z", readAt: "2026-02-01T00:00:00.000000Z", lastSyncStatus: "OK", ...options.config };
      if (text.includes('from "TenantAppInstall" where id = $1')) return { id: "install-1", tenantId: "tenant-a", appId: "app-1", recordAccess: "ALL", ownerUserId: null, fieldPermissions: null };
      if (text.includes('from "MarketplaceApp"')) return { webhookUrl: "https://example.com/sync", name: "Test App" };
      if (text.includes('from "TenantAppSecret"')) return { signingSecret: options.signingSecret ?? null };
      if (text.includes('from "User"')) return { id: "owner-1" };
      return null;
    });
    dbMocks.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
      const text = String(sql);
      if (text.includes('from "TenantAppPermissionGrant"')) return options.grants ?? [{ moduleKey: "leads", scope: "read" }];
      if (!text.includes('from "Lead"')) return [];
      const [, since, until, afterAt, afterId] = values as string[];
      return changes.filter((change) => change.at > since && change.at <= until && (!afterAt || change.at > afterAt || (change.at === afterAt && change.id > afterId))).slice(0, 200);
    });
    crmMocks.listLeadsForTenant.mockImplementation(async (_user: unknown, _page: number, _limit: number, _filters: unknown, only: { extraWhere: { values: [string[]] } }) => ({ data: only.extraWhere.values[0].map((id) => ({ id, name: `Lead ${id}` })) }));
    const bodies: Array<{ records: Array<{ id: string }> }> = [];
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => { bodies.push(JSON.parse(init.body)); return { ok: true }; });
    vi.stubGlobal("fetch", fetchMock);
    const saved = () => dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('update "TenantAppSyncConfig"'))!;
    return { bodies, fetchMock, saved };
  }
  const at = (second: number, micros = "000000") => `2026-01-05T00:00:${String(second).padStart(2, "0")}.${micros}Z`;

  it("sends the records changed since the app had everything, signed, and moves its place to now", async () => {
    const app = prime({ changes: [{ id: "lead-1", at: "2025-12-01T00:00:00.000000Z" }, { id: "lead-2", at: at(1) }], signingSecret: encryptSecretAtRest("sign-1", { purpose: "marketplace.signing_secret", tenantId: "tenant-1" }) });

    const result = await runSyncForInstall("install-1");

    expect(result).toMatchObject({ recordsSynced: 1, status: "SUCCESS", more: false });
    const [url, options] = app.fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(url).toBe("https://example.com/sync");
    expect(app.bodies[0].records.map((record) => record.id)).toEqual(["lead-2"]);
    expect(options.headers["x-app-signature"]).toBeTruthy();
    expect(app.saved()[1]).toEqual(["2026-02-01T00:00:00.000000Z", null, "install-1"]);
    const runInsert = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('insert into "TenantAppSyncRun"'));
    expect(runInsert?.[1]).toEqual(expect.arrayContaining(["tenant-a", "install-1", "SUCCESS", 1]));
  });

  it("a newly connected app gets what changed since it was connected", async () => {
    const app = prime({ config: { syncedThrough: null, connectedAt: at(2) }, changes: [{ id: "before", at: at(1) }, { id: "after", at: at(3) }] });
    await runSyncForInstall("install-1");
    expect(app.bodies.flatMap((body) => body.records.map((record) => record.id))).toEqual(["after"]);
  });

  it("sends nothing of a part of the CRM the app was not allowed to read, and reads as the app does", async () => {
    const app = prime({ grants: [{ moduleKey: "opportunities", scope: "write" }], changes: [{ id: "lead-1", at: at(1) }] });
    expect(await runSyncForInstall("install-1")).toMatchObject({ recordsSynced: 0, status: "SUCCESS" });
    expect(app.fetchMock).not.toHaveBeenCalled();

    const allowed = prime({ changes: [{ id: "lead-1", at: at(1) }] });
    dbMocks.queryOne.mockImplementation(((previous) => async (sql: string, values?: unknown[]) => String(sql).includes('from "TenantAppInstall" where id = $1')
      ? { id: "install-1", tenantId: "tenant-a", appId: "app-1", recordAccess: "OWN", ownerUserId: "rep-1", fieldPermissions: { leads: { email: "hidden" } } } : previous(sql, values))(dbMocks.queryOne.getMockImplementation()!));
    await runSyncForInstall("install-1");
    expect(allowed.fetchMock).toHaveBeenCalledTimes(1);
    expect(crmMocks.listLeadsForTenant.mock.calls.at(-1)![0]).toMatchObject({ recordScopeActorId: "rep-1", role: { permissions: { recordAccess: "OWN", fieldPermissions: { leads: { email: "hidden" } } } } });
  });

  it("sends every change, 200 at a time, and stops at 1,000 with more to send", async () => {
    const changes = Array.from({ length: 1300 }, (_, index) => ({ id: `lead-${String(index).padStart(4, "0")}`, at: `2026-01-05T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000000Z` }));
    const app = prime({ changes });

    const result = await runSyncForInstall("install-1");

    expect(result).toMatchObject({ recordsSynced: 1000, status: "SUCCESS", more: true });
    expect(app.bodies.map((body) => body.records.length)).toEqual([200, 200, 200, 200, 200]);
    expect(app.bodies.flatMap((body) => body.records.map((record) => record.id))).toEqual(changes.slice(0, 1000).map((change) => change.id));
    // Its place is the last record sent, and the row says there is more.
    expect(app.saved()[1]).toEqual([changes[999].at, "MORE_TO_SEND", "install-1"]);
  });

  it("at the limit, still sends the records changed at the same moment as the last one", async () => {
    const changes = [...Array.from({ length: 1150 }, (_, index) => ({ id: `bulk-${String(index).padStart(4, "0")}`, at: at(5, "123456") })), { id: "later", at: at(6) }];
    const app = prime({ changes });

    const result = await runSyncForInstall("install-1");

    expect(result).toMatchObject({ recordsSynced: 1150, more: true });
    expect(app.saved()[1]).toEqual([at(5, "123456"), "MORE_TO_SEND", "install-1"]);
  });

  it("a run that fails leaves the place where it was, and tells once", async () => {
    const app = prime({ config: { notifyOnFailure: true }, changes: [{ id: "lead-1", at: at(1) }] });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }));

    const result = await runSyncForInstall("install-1");

    expect(result.status).toBe("FAILED");
    expect(String(app.saved()[0])).not.toContain('"lastSyncedAt"');
    expect(app.saved()[1]).toEqual(["HTTP 500", "install-1"]);
    expect(notificationMocks.createUserNotification).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-a", userId: "owner-1", title: "App sync failed" }));
  });
});

describe("processDueAppSyncs", () => {
  it("runs every due sync config", async () => {
    dbMocks.query.mockReset().mockResolvedValueOnce([{ installId: "install-1" }, { installId: "install-2" }]);
    dbMocks.queryOne.mockReset().mockResolvedValue(null); // each runSyncForInstall call short-circuits (no config found on 2nd lookup)
    const result = await processDueAppSyncs(25);
    expect(result.processed).toBe(2);
  });
});

describe("dryRunSync", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
    dbMocks.query.mockReset().mockResolvedValue([]);
    moduleMocks.assertModuleEnabled.mockReset().mockResolvedValue(undefined);
    moduleMocks.isModuleEnabledForTenant.mockReset().mockResolvedValue(true);
    crmMocks.listLeadsForTenant.mockReset();
    dbMocks.execute.mockReset();
  });

  it("throws SYNC_CONFIG_NOT_FOUND when sync was never configured", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "install-1", appId: "app-1" }).mockResolvedValueOnce(null);
    await expect(dryRunSync(user, "install-1")).rejects.toThrow("SYNC_CONFIG_NOT_FOUND");
  });

  it("computes a preview without ever calling execute (no delivery, no run row written)", async () => {
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('from "TenantAppInstall" where "tenantId"')) return { id: "install-1", appId: "app-1" };
      if (text.includes('from "TenantAppInstall" where id = $1')) return { id: "install-1", tenantId: "tenant-a", appId: "app-1", recordAccess: "ALL", ownerUserId: null, fieldPermissions: null };
      if (text.includes('from "TenantAppSyncConfig" c join')) return { syncDirection: "CRM_TO_APP", enabledModules: ["leads", "opportunities"], syncedThrough: null, connectedAt: "2026-01-01T00:00:00.000000Z", readAt: "2026-02-01T00:00:00.000000Z" };
      return null;
    });
    dbMocks.query.mockImplementation(async (sql: string) => (String(sql).includes('from "TenantAppPermissionGrant"') ? [{ moduleKey: "leads", scope: "read" }] : []));
    crmMocks.listLeadsForTenant.mockResolvedValueOnce({ data: [{ id: "lead-1", name: "Jane" }], meta: { total: 3 } });

    const result = await dryRunSync(user, "install-1");

    // Counted as the app reads, for the changes since it was connected; nothing of a part it may not read.
    expect(crmMocks.listLeadsForTenant.mock.calls[0][4]).toEqual({ extraWhere: { sql: expect.stringContaining('"updatedAt" > $1'), values: ["2026-01-01T00:00:00.000000Z", "2026-02-01T00:00:00.000000Z"] } });
    expect(result.preview).toEqual({ leads: { count: 3, sample: { id: "lead-1", name: "Jane" } }, opportunities: { count: 0, sample: null } });
    expect(crmMocks.listOpportunitiesForTenantByType).not.toHaveBeenCalled();
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });
});

describe("prepareIncomingPayload", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
    dbMocks.query.mockReset();
  });

  it("returns the body unchanged when no sync config/mapping exists", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    dbMocks.query.mockResolvedValueOnce([]);
    const result = await prepareIncomingPayload("install-1", "leads", { name: "Jane" });
    expect(result).toEqual({ name: "Jane" });
  });

  it("fills in defaultOwnerId when the incoming payload doesn't specify one", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ defaultOwnerId: "user-42" });
    dbMocks.query.mockResolvedValueOnce([]);
    const result = await prepareIncomingPayload("install-1", "leads", { name: "Jane" });
    expect(result.ownerId).toBe("user-42");
  });

  it("does not override an ownerId the app already specified", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ defaultOwnerId: "user-42" });
    dbMocks.query.mockResolvedValueOnce([]);
    const result = await prepareIncomingPayload("install-1", "leads", { name: "Jane", ownerId: "user-1" });
    expect(result.ownerId).toBe("user-1");
  });

  it("applies field mapping before checking for an owner", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    dbMocks.query.mockResolvedValueOnce([{ crmField: "name", appField: "full_name" }]);
    const result = await prepareIncomingPayload("install-1", "leads", { full_name: "Jane" });
    expect(result).toEqual({ name: "Jane" });
  });
});

describe("loadSyncContext", () => {
  it("returns null config and empty mappings when never configured", async () => {
    dbMocks.queryOne.mockReset().mockResolvedValueOnce(null);
    dbMocks.query.mockReset().mockResolvedValueOnce([]);
    const { config, mappings } = await loadSyncContext("install-1", "leads");
    expect(config).toBeNull();
    expect(mappings).toEqual([]);
  });
});
