import { describe, expect, it, vi } from "vitest";
import { buildImportReportCsv, importRowFailureReason, reportEntry } from "@/lib/server/import-report";

const crm = vi.hoisted(() => ({ getImportJobReportForTenant: vi.fn() }));
const auth = vi.hoisted(() => ({ requireTenantAdmin: vi.fn() }));
vi.mock("@/lib/server/crm", () => crm);
vi.mock("@/lib/server/auth", () => auth);

// P3 WP-3M: the downloadable import report lists every row's outcome and reason; every cell is CSV-safe.
const parse = (csv: string) => csv.trimEnd().split("\r\n");

describe("buildImportReportCsv", () => {
  it("one line per row with outcome, record, reason and notes; header first; CRLF", () => {
    const csv = buildImportReportCsv({
      status: "COMPLETED_WITH_ERRORS",
      stats: { total: 4 },
      report: {
        version: 1,
        entries: [
          reportEntry(1, "C", "lead-1", null, ["Do not Email: turned on"]),
          reportEntry(2, "U", "lead-2", "Matched an existing record (Update duplicates).", ["Do not Email: kept on (imports never turn a flag off; use Do not contact)"]),
          reportEntry(3, "S", "lead-3", "Duplicate of an existing lead (Skip duplicates)."),
          reportEntry(4, "F", null, 'Do not SMS: "maybe" is not accepted. Use true/false, yes/no or 1/0.'),
        ],
        gaps: [], processedUntil: 4,
      },
    });
    expect(csv.endsWith("\r\n")).toBe(true);
    expect(parse(csv)).toEqual([
      '"Row","Outcome","Record ID","Reason","Notes"',
      '"1","Created","lead-1","","Do not Email: turned on"',
      '"2","Updated","lead-2","Matched an existing record (Update duplicates).","Do not Email: kept on (imports never turn a flag off; use Do not contact)"',
      '"3","Skipped","lead-3","Duplicate of an existing lead (Skip duplicates).",""',
      '"4","Failed","","Do not SMS: ""maybe"" is not accepted. Use true/false, yes/no or 1/0.",""',
    ]);
  });

  it("neutralises formula injection in every cell (reasons repeat raw cell text)", () => {
    const csv = buildImportReportCsv({
      status: "COMPLETED_WITH_ERRORS",
      stats: { total: 2 },
      report: { version: 1, entries: [reportEntry(1, "F", null, '=HYPERLINK("http://evil.example","x")'), reportEntry(2, "C", "@SUM(A1)", null, ["+cmd|' /C calc'!A0", "-2+3"])], gaps: [], processedUntil: 2 },
    });
    const lines = parse(csv);
    expect(lines[1]).toBe('"1","Failed","","\'=HYPERLINK(""http://evil.example"",""x"")",""');
    expect(lines[2]).toBe('"2","Created","\'@SUM(A1)","","\'+cmd|\' /C calc\'!A0; -2+3"');
    // No unquoted cell anywhere, and no cell starts with a formula character.
    for (const line of lines) for (const cell of line.match(/"(?:[^"]|"")*"/g) ?? []) expect(cell).not.toMatch(/^"[=+\-@\t\r]/);
  });

  it("rows a resumed run couldn't account for, and rows never reached after a cancel, are listed", () => {
    const lines = parse(buildImportReportCsv({
      status: "CANCELLED",
      stats: { total: 5 },
      report: { version: 1, entries: [reportEntry(1, "C", "a", null), reportEntry(3, "C", "c", null)], gaps: [[1, 2]], processedUntil: 3 },
    }));
    expect(lines.slice(1).map(line => line.split('","').slice(0, 2).join("|").replace(/^"/, ""))).toEqual([
      "1|Created", "2|Not recorded", "3|Created", "4|Not processed", "5|Not processed",
    ]);
    expect(lines[2]).toContain("Processed before the import restarted");
    expect(lines[4]).toContain("cancelled before this row");
  });

  it("an import from before row reports were kept lists its failures and marks the rest as not recorded", () => {
    const lines = parse(buildImportReportCsv({ status: "COMPLETED_WITH_ERRORS", stats: { total: 3 }, errors: [{ row: 2, message: "DUPLICATE_RULE_BLOCK: Same email" }], report: null }));
    expect(lines).toHaveLength(4);
    expect(lines[2]).toBe('"2","Failed","","Blocked by the duplicate rule ""Same email"".",""');
    expect(lines[1]).toContain("Not recorded");
  });

  it("failure reasons: stable codes become sentences; the flag reason is shown without its code", () => {
    expect(importRowFailureReason("CONTACT_FLAG_VALUE_INVALID: Do not Email: \"x\" is not accepted.")).toBe('Do not Email: "x" is not accepted.');
    expect(importRowFailureReason("LEAD_STATUS_UNKNOWN")).toContain("Unknown lead status");
    expect(importRowFailureReason("Something else")).toBe("Something else");
    expect(reportEntry(1, "F", null, "x".repeat(900))[3]).toHaveLength(500);
  });
});

describe("GET /api/integrations/csv/jobs/{id}/report", () => {
  it("admins download the CSV (no-store, attachment, nosniff); 404 for another workspace's job; 403 for non-admins", async () => {
    const { GET } = await import("@/app/api/integrations/csv/jobs/[id]/report/route");
    const params = { params: Promise.resolve({ id: "job-12345678-abcd" }) };
    auth.requireTenantAdmin.mockResolvedValue({ id: "u1", tenantId: "t1", isTenantAdmin: true });
    crm.getImportJobReportForTenant.mockResolvedValueOnce({ id: "job-12345678-abcd", module: "LEAD", fileName: "a.csv", csv: '"Row"\r\n' });
    const ok = await GET(new Request("https://x"), params);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ok.headers.get("content-disposition")).toBe('attachment; filename="import-report-lead-job-1234.csv"');
    expect(await ok.text()).toBe('"Row"\r\n');
    expect(crm.getImportJobReportForTenant).toHaveBeenCalledWith({ id: "u1", tenantId: "t1", isTenantAdmin: true }, "job-12345678-abcd");
    crm.getImportJobReportForTenant.mockResolvedValueOnce(null);
    expect((await GET(new Request("https://x"), params)).status).toBe(404);
    auth.requireTenantAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await GET(new Request("https://x"), params)).status).toBe(403);
  });
});
