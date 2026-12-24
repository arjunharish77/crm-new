import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const reports = vi.hoisted(() => ({ getCustomReportForTenant: vi.fn(), executeReportQueryForTenant: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  loadCustomFieldValues: vi.fn(async () => new Map([["lead-1", { parentPhone: "+447911123456", itPhone: "+3906698200" }]])),
}));
vi.mock("@/lib/repositories/reports-dashboards-postgres", () => ({ getCustomReportForTenant: reports.getCustomReportForTenant }));
vi.mock("@/lib/server/reporting-query", () => ({ executeReportQueryForTenant: reports.executeReportQueryForTenant }));
vi.mock("@/lib/server/date-format", async (orig) => ({ ...(await orig<any>()), getTenantTimeZone: vi.fn(async () => "UTC") }));

import { fetchExportRows } from "@/lib/server/exports";
import { exportCustomReportForTenant } from "@/lib/server/crm";

const admin = { id: "u-1", tenantId: "t-1", role: { permissions: { recordAccess: "ALL" } } } as any;

describe("phone parts in the lead export", () => {
  beforeEach(() => {
    db.query.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('from "Lead" l')) return [{ "Lead Name": "Asha", Email: null, Phone: "+919876543210", "Phone Country Code": "91", "Phone National Number": "9876543210", Company: null, __id: "lead-1" }];
      if (sql.includes('"FieldDefinition"')) return [
        { key: "parentPhone", label: "Parent phone", type: "PHONE", entityTypeId: null },
        { key: "itPhone", label: "Office", type: "phone", entityTypeId: null },
      ];
      return [];
    });
  });

  it("selects the stored parts right after Phone", async () => {
    await fetchExportRows(admin, "LEADS", {});
    const sql = String(db.query.mock.calls.find(([text]) => String(text).includes('from "Lead" l'))![0]);
    expect(sql).toMatch(/l\.phone as "Phone", l\."phoneCountryCode" as "Phone Country Code", l\."phoneNational" as "Phone National Number"/);
  });

  it("splits custom Phone fields into the same two columns, in order", async () => {
    const [row] = await fetchExportRows(admin, "LEADS", {});
    const keys = Object.keys(row);
    const at = keys.indexOf("Parent phone");
    expect(keys.slice(at, at + 3)).toEqual(["Parent phone", "Parent phone Country Code", "Parent phone National Number"]);
    expect(row["Parent phone Country Code"]).toBe("44");
    expect(row["Parent phone National Number"]).toBe("7911123456");
  });

  it("keeps a leading zero as text", async () => {
    const [row] = await fetchExportRows(admin, "LEADS", {});
    expect(row["Office National Number"]).toBe("'06698200");
  });

  it("keeps a leading zero of the stored national number as text", async () => {
    db.query.mockImplementation(async (sql: string) => sql.includes('from "Lead" l')
      ? [{ "Lead Name": "Luca", Phone: "+3906698200", "Phone Country Code": "39", "Phone National Number": "06698200", __id: "lead-2" }]
      : []);
    const [row] = await fetchExportRows(admin, "LEADS", {});
    expect(row["Phone National Number"]).toBe("'06698200");
    expect(row["Phone Country Code"]).toBe("39");
  });

  it("hides the parts when the phone is hidden", async () => {
    const rep = { ...admin, role: { permissions: { recordAccess: "ALL", fieldPermissions: { leads: { phone: "hidden", parentPhone: "hidden" } } } } };
    const [row] = await fetchExportRows(rep, "LEADS", {});
    expect([row.Phone, row["Phone Country Code"], row["Phone National Number"]]).toEqual([null, null, null]);
    expect([row["Parent phone"], row["Parent phone Country Code"], row["Parent phone National Number"]]).toEqual([null, null, null]);
  });
});

describe("phone parts in a custom report export", () => {
  it("adds the two columns after each phone column only", async () => {
    reports.getCustomReportForTenant.mockResolvedValue({ currentVersion: 1, module: "LEADS", config: { queryDefinition: { root: "lead", fields: [{}] } } });
    reports.executeReportQueryForTenant.mockResolvedValue({
      columns: [
        { key: "a", label: "Name", object: "lead", field: "name" },
        { key: "b", label: "Lead Phone", object: "lead", field: "phone" },
        { key: "c", label: "Called", object: "telephonyCall", field: "toNumber" },
      ],
      rows: [{ a: "Asha", b: "+919876543210", c: "+3906698200" }],
      meta: { partial: false },
    });
    const csv = await exportCustomReportForTenant(admin, "r-1");
    const [head, line] = csv.split("\n");
    expect(head).toBe('"Name","Lead Phone","Lead Phone Country Code","Lead Phone National Number","Called","Called Country Code","Called National Number"');
    expect(line).toBe(`"Asha","'+919876543210","91","9876543210","'+3906698200","39","'06698200"`);
  });
});
