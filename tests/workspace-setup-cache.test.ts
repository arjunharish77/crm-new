import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// BE-104 (January 2027 audit): the time zone, the phone country and the status list of a workspace were read from the
// database at every use. They decide no access, so they are kept for at most 30 seconds.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ ...db, jsonbParam: (value: unknown) => JSON.stringify(value) }));
const tx = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn(async (_user: unknown, work: (client: unknown) => unknown) => work(tx)) }));

import { runWithTenantContext } from "@/lib/db/tenant-context";
import { updateGeneralSettingsForTenant } from "@/lib/repositories/admin-modules-postgres";
import { listLeadStatusesForTenant, reorderLeadStatusesForTenant, resolveLeadStatusForWrite, updateLeadStatusForTenant } from "@/lib/repositories/lead-statuses-postgres";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { getTenantPhoneCountry, getTenantPhoneSettings } from "@/lib/server/phone";
import { forgetWorkspaceSetup, WORKSPACE_SETUP_KEPT_MS, workspaceSetup } from "@/lib/server/workspace-setup-cache";

const zoneRow = (timezone: string) => ({ featureFlags: { generalSettings: { timezone } } });
const status = (key: string, label = key) => ({ id: key, key, label, tone: "info", category: "OPEN", order: 1, isActive: true });
const user = { id: "u", tenantId: "a" };

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of [db.query, db.queryOne, db.execute, tx.query]) mock.mockReset();
  db.query.mockResolvedValue([]);
  tx.query.mockResolvedValue({ rows: [] });
});
afterEach(() => { vi.useRealTimers(); delete process.env.ENFORCE_TENANT_RLS; });

describe("settings of a workspace that decide no access", () => {
  it("are read once and then kept for at most 30 seconds, for each workspace apart", async () => {
    expect(WORKSPACE_SETUP_KEPT_MS).toBeLessThanOrEqual(30_000);
    db.queryOne.mockImplementation(async (_sql: string, [id]: string[]) => zoneRow(id === "a" ? "Asia/Kolkata" : "Europe/London"));
    for (let i = 0; i < 5; i++) expect(await getTenantTimeZone("a")).toBe("Asia/Kolkata");
    expect(db.queryOne).toHaveBeenCalledTimes(1);
    expect(await getTenantTimeZone("b")).toBe("Europe/London");
    expect(db.queryOne).toHaveBeenCalledTimes(2);
    db.queryOne.mockResolvedValue(zoneRow("Asia/Dubai"));
    vi.advanceTimersByTime(WORKSPACE_SETUP_KEPT_MS);
    expect(await getTenantTimeZone("a")).toBe("Asia/Dubai");
  });

  it("cover the phone country and the way numbers are shown", async () => {
    db.queryOne.mockResolvedValue({ country: "US", displayFormat: "DASHED" });
    for (let i = 0; i < 3; i++) {
      expect(await getTenantPhoneCountry("a")).toBe("US");
      expect(await getTenantPhoneSettings("a")).toEqual({ defaultPhoneCountry: "US", phoneDisplayFormat: "DASHED" });
    }
    expect(db.queryOne).toHaveBeenCalledTimes(2);
  });

  it("are never taken from the kept ones inside a transaction, nor kept from one", async () => {
    db.queryOne.mockResolvedValue(zoneRow("Asia/Kolkata"));
    await getTenantTimeZone("a");
    db.queryOne.mockResolvedValue(zoneRow("Asia/Dubai"));
    expect(await getTenantTimeZone("a", tx as never)).toBe("Asia/Dubai");
    expect(await getTenantTimeZone("a")).toBe("Asia/Kolkata");
    forgetWorkspaceSetup("a");
    await getTenantTimeZone("a", tx as never);
    db.queryOne.mockResolvedValue(zoneRow("Europe/London"));
    expect(await getTenantTimeZone("a")).toBe("Europe/London");
  });

  it("are read again right after a save in General settings", async () => {
    db.queryOne.mockResolvedValue(zoneRow("Asia/Kolkata"));
    await getTenantTimeZone("a");
    tx.query.mockImplementation(async () => { db.queryOne.mockResolvedValue(zoneRow("Asia/Dubai")); return { rows: [] }; });
    await updateGeneralSettingsForTenant(user as never, { timezone: "Asia/Dubai" });
    expect(await getTenantTimeZone("a")).toBe("Asia/Dubai");
  });

  it("don't keep an answer that was read before a save and came after it", async () => {
    let answer!: (row: unknown) => void;
    db.queryOne.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const slow = getTenantTimeZone("a");
    forgetWorkspaceSetup("a");
    answer(zoneRow("Asia/Kolkata"));
    await slow;
    db.queryOne.mockResolvedValue(zoneRow("Asia/Dubai"));
    expect(await getTenantTimeZone("a")).toBe("Asia/Dubai");
  });

  it("don't keep that nothing is saved yet, nor a failure", async () => {
    db.queryOne.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("down")).mockResolvedValue(zoneRow("Asia/Dubai"));
    expect(await getTenantTimeZone("a")).toBe("Asia/Kolkata");
    await expect(getTenantTimeZone("a")).rejects.toThrow("down");
    expect(await getTenantTimeZone("a")).toBe("Asia/Dubai");
  });

  // With row security on, a read for another workspace finds nothing: that must not become this workspace's answer.
  it("with row security on, are kept and used only for the workspace that is at work", async () => {
    process.env.ENFORCE_TENANT_RLS = "true";
    const load = vi.fn(async () => "saved");
    const as = (tenantId: string | null) => runWithTenantContext({ tenantId, userId: null, roleId: null }, () => workspaceSetup("a", "zone", load));
    await as("b"); await as(null); await as("b");
    expect(load).toHaveBeenCalledTimes(3);
    await as("a"); await as("a");
    expect(load).toHaveBeenCalledTimes(4);
  });
});

describe("the status list", () => {
  it("is read once for names, as a copy each time", async () => {
    db.query.mockResolvedValue([status("NEW", "New")]);
    const first = await listLeadStatusesForTenant(user, { includeInactive: true });
    first[0].label = "changed by the caller";
    first.pop();
    expect(await listLeadStatusesForTenant(user, { includeInactive: true })).toEqual([status("NEW", "New")]);
    expect(db.query).toHaveBeenCalledTimes(1);
    await listLeadStatusesForTenant(user); // only the active ones: another list
    expect(db.query).toHaveBeenCalledTimes(2);
  });

  it("is always read for the numbers of leads, and for what may be saved on a lead", async () => {
    db.query.mockResolvedValue([status("NEW")]);
    for (let i = 0; i < 2; i++) await listLeadStatusesForTenant(user, { includeInactive: true, withCounts: true });
    for (let i = 0; i < 2; i++) await resolveLeadStatusForWrite("a", "NEW");
    expect(db.query).toHaveBeenCalledTimes(4);
  });

  it("is read again after a status was changed or moved", async () => {
    db.query.mockResolvedValue([{ id: "NEW" }]);
    db.queryOne.mockResolvedValue(status("NEW"));
    await listLeadStatusesForTenant(user);
    await updateLeadStatusForTenant(user, "NEW", { tone: "warning" });
    await listLeadStatusesForTenant(user);
    expect(db.query).toHaveBeenCalledTimes(2);
    await reorderLeadStatusesForTenant(user, ["NEW"]);
    db.query.mockClear();
    await listLeadStatusesForTenant(user);
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});
