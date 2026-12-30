import { describe, expect, it } from "vitest";
import { APPEND_ONLY_LEDGERS, GOES_WITH_WORKSPACE, nullifyStatements, quoteIdent } from "../scripts/demo/wipe";

describe("demo wipe planning", () => {
  it("quotes only plain identifiers", () => {
    expect(quoteIdent("Lead")).toBe('"Lead"');
    expect(() => quoteIdent('Lead"; drop table "User')).toThrow(/Unsafe identifier/);
  });
  it("nulls nullable links between tenant tables, scoped to the workspace", () => {
    const tenant = new Set(["Lead", "Opportunity", "User", "Task"]);
    const statements = nullifyStatements([
      { table: "Lead", column: "ownerId", nullable: true, refTable: "User" },
      { table: "Lead", column: "mergedIntoId", nullable: true, refTable: "Lead" },
      { table: "Opportunity", column: "leadId", nullable: false, refTable: "Lead" },
      { table: "Task", column: "tenantId", nullable: true, refTable: "Tenant" },
      { table: "Lead", column: "objectId", nullable: true, refTable: "PlatformThing" },
    ], tenant);
    expect(statements).toEqual([
      'update "Lead" set "ownerId" = null where "tenantId"::text = $1 and "ownerId" is not null',
      'update "Lead" set "mergedIntoId" = null where "tenantId"::text = $1 and "mergedIntoId" is not null',
    ]);
  });
  it("lets only the portals' own rows go with the workspace", () => {
    expect(["PortalReceipt", "PortalPaymentLedger", "Lead", "Portal", "PortableThing"].filter((table) => GOES_WITH_WORKSPACE.test(table))).toEqual(["PortalReceipt", "PortalPaymentLedger", "Portal"]);
  });
  it("knows both append-only ledgers", () => {
    expect(APPEND_ONLY_LEDGERS).toEqual([
      { table: "CommissionLedger", trigger: "commission_ledger_no_update" },
      { table: "GamificationPointsLedger", trigger: "gamification_points_ledger_no_update" },
    ]);
  });
});
