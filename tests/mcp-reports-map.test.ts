import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { INBUILT_REPORT_OPTIONS } from "@/lib/report-catalog";
import { PRESENTED_REPORTS } from "@/lib/report-presentation";
import { EMAIL_REPORT_KEYS } from "@/lib/communication-reports/datasets";
import { EXPORTABLE_REPORTS } from "@/lib/server/report-export";
import type { McpCaller } from "@/lib/server/mcp/access";
import { LEFT_OUT_REPORTS, MCP_REPORTS, withoutPartnerFigures } from "@/lib/server/mcp/reports";
import { answerTable, columnRule, tableRoom } from "@/lib/server/mcp/table-answer";

const caller = (showContacts: boolean) => ({ kind: "PERSON", tenantId: "t", showContacts, user: { id: "u", tenantId: "t", permissionTemplates: [] } }) as unknown as McpCaller;

describe("the inbuilt reports for AI apps", () => {
  const catalogue = INBUILT_REPORT_OPTIONS.map((option) => option.value);

  it("has every report of the catalogue in the map, or left out with a reason", () => {
    const missing = catalogue.filter((key) => !Object.hasOwn(MCP_REPORTS, key) && !LEFT_OUT_REPORTS[key]?.trim());
    expect(missing).toEqual([]);
  });

  it("has no report in both, and none the catalogue doesn't know", () => {
    expect(Object.keys(MCP_REPORTS).filter((key) => Object.hasOwn(LEFT_OUT_REPORTS, key))).toEqual([]);
    expect([...Object.keys(MCP_REPORTS), ...Object.keys(LEFT_OUT_REPORTS)].filter((key) => !catalogue.includes(key))).toEqual([]);
  });

  it("leaves out every report about partners, commission and payouts", () => {
    expect(catalogue.filter((key) => /partner|payout|commission/.test(key)).every((key) => Object.hasOwn(LEFT_OUT_REPORTS, key))).toBe(true);
  });

  it("offers only reports the CRM can also write to a file, with their own column names", () => {
    const emails: readonly string[] = EMAIL_REPORT_KEYS;
    expect(Object.keys(MCP_REPORTS).filter((key) => !emails.includes(key) && !EXPORTABLE_REPORTS.includes(key))).toEqual([]);
    expect(Object.keys(MCP_REPORTS).filter((key) => !emails.includes(key) && !PRESENTED_REPORTS.includes(key))).toEqual([]);
  });
});

describe("partner and payout figures inside other reports", () => {
  it("are taken out", () => {
    expect(withoutPartnerFigures("executive_scorecard", { sections: [{ key: "payout_exposure" }, { key: "partner_performance" }, { key: "data_quality" }] })).toEqual({ sections: [{ key: "data_quality" }] });
    expect(withoutPartnerFigures("anomaly_detection", { domains: [{ domain: "PAYOUT_AMOUNT" }, { domain: "LEAD_VOLUME" }] })).toEqual({ domains: [{ domain: "LEAD_VOLUME" }] });
    expect(withoutPartnerFigures("forecast", { domains: [{ domain: "PARTNER_PAYOUT_PROJECTION" }, { domain: "TASK_BACKLOG" }] })).toEqual({ domains: [{ domain: "TASK_BACKLOG" }] });
    expect(withoutPartnerFigures("attribution_explorer", { byPartner: [{ partner: "Acme" }], touchPaths: [{ recordId: "1", partner: "Acme" }] })).toEqual({ byPartner: [], touchPaths: [{ recordId: "1", partner: null }] });
  });
});

describe("a table's columns", () => {
  it("follow the hiding rules by key and by label", () => {
    expect(columnRule(caller(false), { label: "Other number", names: ["alternate_mobile"] })).toBe("empty");
    expect(columnRule(caller(false), { label: "Alternate phone", names: ["cf_7"] })).toBe("empty");
    expect(columnRule(caller(true), { label: "Alternate phone", names: ["cf_7"] })).toBe("show");
    expect(columnRule(caller(true), { label: "Aadhaar", names: ["cf_8"] })).toBe("drop");
    expect(columnRule(caller(false), { label: "Emails sent", isFigure: true })).toBe("show");
    expect(columnRule(caller(false), { label: "City" })).toBe("show");
  });

  it("are left out or emptied in every row, and a cut table says so", () => {
    const columns = [{ label: "Name" }, { label: "PAN" }, { label: "Phone" }];
    const rows = [["Asha", "ABCDE", "a number"], ["Ravi", "FGHIJ", "a number"], ["Mina", "KLMNO", "a number"]];
    expect(answerTable(caller(false), columns, rows, tableRoom(), 2)).toEqual({ columns: ["Name", "Phone"], rows: [["Asha", null], ["Ravi", null]], note: "Shows the first 2 of 3 rows; the CRM has them all." });
    expect(answerTable(caller(true), columns, rows, tableRoom(40)).rows).toHaveLength(1);
  });
});
