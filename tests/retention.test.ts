import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
vi.mock("@/lib/db/query", () => dbMocks);

import { readFileSync } from "node:fs";
import { AUDIT_LOG_DEFAULT_DAYS, AUDIT_LOG_MIN_DAYS, AUDIT_LOG_TOO_SHORT, auditLogKeptText } from "@/lib/audit-log-period";
import {
  getOrCreateDataRetentionPolicyForTenantId,
  updateDataRetentionPolicyForTenantId,
  enforceDataRetentionForTenant,
  processDueDataRetentionEnforcement,
} from "@/lib/repositories/retention-postgres";

function policyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "policy-1",
    tenantId: "tenant-a",
    leadRetentionDays: 365,
    opportunityRetentionDays: 730,
    activityRetentionDays: 180,
    auditLogRetentionDays: 400,
    deletedRecordsRetentionDays: 30,
    marketplaceAppLogRetentionDays: 90,
    lastEnforcedAt: null,
    ...overrides,
  };
}

describe("data retention policy CRUD", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(0);
  });

  describe("getOrCreateDataRetentionPolicyForTenantId", () => {
    it("returns the existing policy without inserting", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(policyRow());
      const policy = await getOrCreateDataRetentionPolicyForTenantId("tenant-a");
      expect(policy).toEqual(policyRow());
      expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);
    });

    it("creates a policy row with column defaults when none exists", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null).mockResolvedValueOnce(policyRow());
      const policy = await getOrCreateDataRetentionPolicyForTenantId("tenant-a");
      expect(policy).toBeTruthy();
      expect(String(dbMocks.queryOne.mock.calls[1][0])).toContain('insert into "DataRetentionPolicy"');
    });
  });

  describe("updateDataRetentionPolicyForTenantId", () => {
    it("rejects a negative or fractional retention value", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(policyRow()); // ensure-exists call
      await expect(updateDataRetentionPolicyForTenantId("tenant-a", { leadRetentionDays: -1 })).rejects.toThrow("INVALID_LEADRETENTIONDAYS");
      dbMocks.queryOne.mockResolvedValueOnce(policyRow());
      await expect(updateDataRetentionPolicyForTenantId("tenant-a", { leadRetentionDays: 2.5 })).rejects.toThrow("INVALID_LEADRETENTIONDAYS");
    });

    // Decision 2026-10-01: 0 / empty / null switch a clean-up off (stored as NULL).
    it("stores 0 as off", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce(policyRow()) // ensure-exists call
        .mockResolvedValueOnce(policyRow({ leadRetentionDays: null }));
      await updateDataRetentionPolicyForTenantId("tenant-a", { leadRetentionDays: 0 });
      const [sql, params] = dbMocks.queryOne.mock.calls.at(-1)!;
      expect(sql).toContain('"leadRetentionDays" = $2');
      expect(params[1]).toBeNull();
    });

    it("updates only the provided fields", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce(policyRow()) // ensure-exists call
        .mockResolvedValueOnce(policyRow({ leadRetentionDays: 180 }));
      const updated = await updateDataRetentionPolicyForTenantId("tenant-a", { leadRetentionDays: 180 });
      expect((updated as any).leadRetentionDays).toBe(180);
    });

    // Owner, 1 Jan 2027: the audit log is kept at least 365 days, whoever sets it.
    it.each([1, 90, 364, "364"])("refuses an audit log period of %s days", async (days) => {
      dbMocks.queryOne.mockResolvedValueOnce(policyRow());
      await expect(updateDataRetentionPolicyForTenantId("tenant-a", { auditLogRetentionDays: days })).rejects.toThrow("Keep the audit log for at least 365 days.");
      expect(dbMocks.queryOne).toHaveBeenCalledTimes(1); // only the look at the row, no update
    });

    it.each([[365, 365], ["400", 400], [0, null], [null, null], ["", null]])("takes an audit log period of %s", async (days, stored) => {
      dbMocks.queryOne.mockResolvedValueOnce(policyRow()).mockResolvedValueOnce(policyRow());
      await updateDataRetentionPolicyForTenantId("tenant-a", { auditLogRetentionDays: days });
      const [sql, params] = dbMocks.queryOne.mock.calls.at(-1)!;
      expect(sql).toContain('"auditLogRetentionDays" = $2');
      expect(params[1]).toBe(stored);
    });

    it("leaves the other periods without that minimum", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(policyRow()).mockResolvedValueOnce(policyRow());
      await updateDataRetentionPolicyForTenantId("tenant-a", { deletedRecordsRetentionDays: 30, marketplaceAppLogRetentionDays: 7 });
      expect(dbMocks.queryOne.mock.calls.at(-1)![1].slice(1, 3)).toEqual([30, 7]);
    });
  });
});

describe("how long the audit log is kept", () => {
  it("is 400 days from the start and never under 365, in the code and in migration 0236", () => {
    expect([AUDIT_LOG_DEFAULT_DAYS, AUDIT_LOG_MIN_DAYS]).toEqual([400, 365]);
    expect(AUDIT_LOG_TOO_SHORT).toBe("Keep the audit log for at least 365 days.");
    const sql = readFileSync("migrations/0236_audit_log_period.sql", "utf8");
    expect(sql).toContain(`alter column "auditLogRetentionDays" set default ${AUDIT_LOG_DEFAULT_DAYS}`);
    expect(sql).toContain(`set "auditLogRetentionDays" = ${AUDIT_LOG_DEFAULT_DAYS} where "auditLogRetentionDays" < ${AUDIT_LOG_MIN_DAYS}`);
    expect(sql).toContain(`check ("auditLogRetentionDays" is null or "auditLogRetentionDays" >= ${AUDIT_LOG_MIN_DAYS})`);
  });

  it("is said in one line", () => {
    expect(auditLogKeptText(400)).toBe("Kept for 400 days.");
    expect(auditLogKeptText(null)).toBe("Kept with no end date.");
  });
});

describe("enforceDataRetentionForTenant", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(0);
  });

  it("returns all-zero counts when the tenant has no policy configured", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    const result = await enforceDataRetentionForTenant("tenant-a");
    expect(result).toEqual({ leadsAnonymized: 0, opportunitiesAnonymized: 0, activitiesAnonymized: 0, auditLogsDeleted: 0, fieldDefinitionsPurged: 0, marketplaceAppLogsPurged: 0 });
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("anonymizes Leads/Opportunities/Activities past their cutoff and hard-deletes aged AuditLog/FieldDefinition/marketplace-app-log rows", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(policyRow());
    dbMocks.execute
      .mockResolvedValueOnce(3) // leads
      .mockResolvedValueOnce(2) // opportunities
      .mockResolvedValueOnce(5) // activities
      .mockResolvedValueOnce(10) // audit logs
      .mockResolvedValueOnce(1) // field definitions
      .mockResolvedValueOnce(4) // marketplace app delivery logs
      .mockResolvedValueOnce(0); // lastEnforcedAt stamp

    const result = await enforceDataRetentionForTenant("tenant-a");

    expect(result).toEqual({
      leadsAnonymized: 3,
      opportunitiesAnonymized: 2,
      activitiesAnonymized: 5,
      auditLogsDeleted: 10,
      fieldDefinitionsPurged: 1,
      marketplaceAppLogsPurged: 4,
    });

    const leadCall = dbMocks.execute.mock.calls[0];
    expect(String(leadCall[0])).toContain("[Retained data purged]");
    expect(String(leadCall[0])).toContain('"mergedIntoId" is null');

    // Clearing notes marks the activity as last changed by the retention policy and audits only
    // that the field was cleared; the audit row never holds the erased text.
    const activityCall = dbMocks.execute.mock.calls[2];
    const activitySql = String(activityCall[0]);
    expect(activitySql).toContain('"updatedSource" = \'{"kind":"RETENTION"}\'');
    expect(activitySql).toContain('insert into "AuditLog"');
    expect(activitySql).toContain('"cleared":true');
    expect(activitySql).toMatch(/insert into "AuditLog"[\s\S]*null, null,/);
    // Only ids come out of the update, so no notes text can reach the audit insert.
    expect(activitySql).toContain('returning a.id, a."tenantId", a."createdBy"');

    const auditCall = dbMocks.execute.mock.calls[3];
    expect(String(auditCall[0])).toContain('delete from "AuditLog"');
    expect(String(auditCall[0])).toContain('"legalHold" = false'); // retention exceptions: a held row survives the purge

    const marketplaceLogCall = dbMocks.execute.mock.calls[5];
    expect(String(marketplaceLogCall[0])).toContain('delete from "TenantAppDelivery"');
    expect(String(marketplaceLogCall[0])).toContain("status = 'UNINSTALLED'");

    const stampCall = dbMocks.execute.mock.calls[6];
    expect(String(stampCall[0])).toContain('"lastEnforcedAt"');
  });
});

describe("processDueDataRetentionEnforcement", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(0);
  });

  it("enforces retention once per tenant that has a policy row", async () => {
    dbMocks.query.mockResolvedValueOnce([{ tenantId: "tenant-a" }, { tenantId: "tenant-b" }]);
    dbMocks.queryOne.mockResolvedValueOnce(policyRow({ tenantId: "tenant-a" })).mockResolvedValueOnce(policyRow({ tenantId: "tenant-b" }));

    const result = await processDueDataRetentionEnforcement(25);

    expect(result.processed).toHaveLength(2);
    expect(result.processed[0].tenantId).toBe("tenant-a");
    expect(result.processed[1].tenantId).toBe("tenant-b");
  });
});
