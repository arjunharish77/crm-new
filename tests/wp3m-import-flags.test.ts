import { beforeEach, describe, expect, it, vi } from "vitest";

// P3 WP-3M: the CSV import maps the four do-not-contact flags (leads; opportunities -> the linked lead),
// fails a row with an unaccepted value, skips a cell the importer can't edit, keeps the stricter value when
// a duplicate is merged (Update duplicates), applies the suppressed-address rule to imported leads, and
// keeps every row's outcome for the downloadable report. Same mocking shape as tests/import-governance.test.ts.

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute, jsonbParam: (v: unknown) => v };
});
const leadsRepoMocks = vi.hoisted(() => ({ createLeadForTenant: vi.fn(), createAuditLog: vi.fn().mockResolvedValue(undefined), stripPhoneParts: (p: unknown) => p }));
const authAdminMocks = vi.hoisted(() => ({ getCurrentUserById: vi.fn() }));
const jobQueueMocks = vi.hoisted(() => ({ enqueueImportJob: vi.fn().mockResolvedValue(undefined) }));
const notificationMocks = vi.hoisted(() => ({ createUserNotification: vi.fn().mockResolvedValue(undefined) }));
const oppMocks = vi.hoisted(() => ({ createOpportunityForTenant: vi.fn() }));
// The transaction client: answers the flag / suppression reads by SQL text and records every statement.
const tx = vi.hoisted(() => {
  const state = { leadFlags: { doNotEmail: false, doNotCall: false, doNotSms: false, doNotWhatsapp: false } as Record<string, boolean>, suppressed: false, linkedLeadId: "lead-linked" as string | null, calls: [] as Array<{ sql: string; values: unknown[] }> };
  const client = {
    query: vi.fn(async (sql: string, values: unknown[] = []) => {
      state.calls.push({ sql, values });
      if (sql.includes('select "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead" where "tenantId" = $1 and id = $2 for update')) return { rows: [state.leadFlags] };
      if (sql.includes('from "CommunicationSuppressionEntry"')) return { rows: state.suppressed ? [{ id: "sup-1" }] : [] };
      if (sql.includes('as found')) return { rows: [{ found: false }] };
      if (sql.includes('select id, email, "doNotEmail"')) return { rows: [{ id: "lead-existing", email: "a@pupil.example", doNotEmail: false }] };
      if (sql.includes('select o."leadId"')) return { rows: state.linkedLeadId ? [{ leadId: state.linkedLeadId }] : [] };
      return { rows: [] };
    }),
  };
  return { state, client };
});

vi.mock("@/lib/server/phone", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/server/phone")>(), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn(async (_user: unknown, work: (client: unknown) => unknown) => work(tx.client)) }));
vi.mock("@/lib/repositories/leads-postgres", () => leadsRepoMocks);
vi.mock("@/lib/repositories/opportunities-postgres", () => oppMocks);
vi.mock("@/lib/repositories/auth-admin-postgres", () => authAdminMocks);
vi.mock("@/lib/server/job-queue", () => jobQueueMocks);
vi.mock("@/lib/server/notifications", () => notificationMocks);
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({ loadCustomFieldValues: vi.fn(async () => new Map()), saveCustomFieldValues: vi.fn(async () => undefined) }));

import { previewImportForTenant, processImportJob } from "@/lib/server/crm";
import { buildImportReportCsv } from "@/lib/server/import-report";

const importer = { id: "user-1", tenantId: "tenant-a" };
const readOnlyEmailImporter = { ...importer, permissionTemplates: [{ permissions: { fieldPermissions: { lead: { doNotEmail: "readonly", doNotSms: "hidden" } } } }] };

type Job = { module: "LEAD" | "OPPORTUNITY"; duplicateMode: "SKIP" | "UPDATE" | "CREATE"; rows: Record<string, unknown>[]; fields: Array<{ source: string; target: string }> };
const FIELDS = [{ source: "Name", target: "name" }, { source: "Email", target: "email" }, { source: "No email", target: "doNotEmail" }, { source: "No sms", target: "doNotSms" }, { source: "No call", target: "doNotCall" }];

let finalParams: unknown[] = [];
function runJob(job: Job, options: { duplicateEmails?: string[]; user?: Record<string, unknown> } = {}) {
  dbMocks.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
    const text = String(sql);
    if (text.includes("set status = 'PROCESSING'")) {
      return { id: "job-1", tenantId: "tenant-a", userId: "user-1", module: job.module, filePath: "leads.csv", mapping: { fields: job.fields, duplicateMode: job.duplicateMode, defaultPhoneCountry: "IN" }, rows: job.rows, progress: null, attempts: 1 };
    }
    if (text.includes("set progress = $2")) return { cancelRequested: false };
    if (text.includes('from "Lead"') && text.includes("lower(btrim(email)) = lower(btrim($1))")) return (options.duplicateEmails ?? []).includes(String(params[0])) ? { id: "lead-existing" } : null;
    if (text.includes('from "Opportunity"') && text.includes("title = $2")) return null;
    if (text.includes('select * from "Lead"')) return { id: "lead-existing", email: "a@pupil.example" };
    if (text.includes('update "Lead" set')) return { id: "lead-existing", email: "a@pupil.example" };
    if (text.includes("set status = $1, stats = $2")) {
      finalParams = params;
      return { id: "job-1", status: params[0], stats: params[1] };
    }
    return null;
  });
  // The duplicates of a batch of rows are asked for in one query since 26 Dec 2026 (lib/server/import-duplicates.ts).
  dbMocks.query.mockImplementation(async (sql: string, params: unknown[]) =>
    String(sql).includes('from "Lead" l') ? (params[0] as string[]).map((email, index) => ({ ord: index + 1, key: email.trim().toLowerCase(), id: (options.duplicateEmails ?? []).includes(email) ? "lead-existing" : null })) : []);
  authAdminMocks.getCurrentUserById.mockResolvedValue(options.user ?? importer);
  return processImportJob("job-1");
}
const reportOf = () => finalParams[6] as { entries: Array<[number, string, string | null, string | null, string[] | null]>; processedUntil: number };
const historyRows = () => tx.state.calls.filter(call => call.sql.includes('insert into "LeadContactFlagChange"'));

beforeEach(() => {
  Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
  dbMocks.query.mockResolvedValue([]);
  dbMocks.execute.mockResolvedValue(1);
  leadsRepoMocks.createLeadForTenant.mockReset();
  leadsRepoMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  oppMocks.createOpportunityForTenant.mockReset().mockResolvedValue({ id: "opp-1", leadId: "lead-linked" });
  notificationMocks.createUserNotification.mockReset().mockResolvedValue(undefined);
  tx.state.leadFlags = { doNotEmail: false, doNotCall: false, doNotSms: false, doNotWhatsapp: false };
  tx.state.suppressed = false;
  tx.state.linkedLeadId = "lead-linked";
  tx.state.calls = [];
  tx.client.query.mockClear();
  finalParams = [];
});

describe("lead import: creates", () => {
  it("passes the row's flags to the lead create (in its transaction); blank cells mean false; the report notes them", async () => {
    leadsRepoMocks.createLeadForTenant.mockImplementation(async (_user, _payload, _key, _unit, options) => {
      // What createLeadForTenant does with options.contactFlags inside its transaction (leads-postgres.ts).
      const { applyFlagIntakeToLead } = await import("@/lib/server/contact-flag-intake");
      await applyFlagIntakeToLead(tx.client as never, "tenant-a", "lead-new", options.contactFlags, { suppressedAddressFlagged: false });
      return { id: "lead-new" };
    });
    await runJob({ module: "LEAD", duplicateMode: "SKIP", fields: FIELDS, rows: [{ Name: "Asha", Email: "asha@pupil.example", "No email": "Yes", "No sms": "", "No call": "0" }] });

    const [, payload, , , options] = leadsRepoMocks.createLeadForTenant.mock.calls[0];
    expect(payload).toEqual({ name: "Asha", email: "asha@pupil.example" }); // flags never reach the generic columns
    expect(options.contactFlags.cells).toEqual({ doNotEmail: { kind: "value", value: true }, doNotCall: { kind: "value", value: false } });
    expect(options.contactFlags.context).toEqual({ source: "BULK", actor: { kind: "USER", userId: "user-1" }, sourceRef: "import:job-1", batchId: "job-1" });
    const history = historyRows();
    expect(history).toHaveLength(1);
    expect(history[0].values[10]).toEqual(["doNotEmail"]);
    expect(reportOf().entries).toEqual([[1, "C", "lead-new", null, ["Do not Email: turned on"]]]);
    expect(finalParams[0]).toBe("COMPLETED");
  });

  it("an unaccepted value fails that row with a clear reason (nothing created); the other rows import", async () => {
    leadsRepoMocks.createLeadForTenant.mockResolvedValue({ id: "lead-ok" });
    await runJob({ module: "LEAD", duplicateMode: "SKIP", fields: FIELDS, rows: [{ Name: "Bad", "No email": "maybe" }, { Name: "Good", "No email": "no" }] });
    expect(leadsRepoMocks.createLeadForTenant).toHaveBeenCalledTimes(1);
    expect(finalParams[0]).toBe("COMPLETED_WITH_ERRORS");
    expect(finalParams[2]).toEqual([{ row: 1, message: 'CONTACT_FLAG_VALUE_INVALID: Do not Email: "maybe" is not accepted. Use true/false, yes/no or 1/0.' }]);
    expect(reportOf().entries[0]).toEqual([1, "F", null, 'Do not Email: "maybe" is not accepted. Use true/false, yes/no or 1/0.', null]);
    expect(reportOf().entries[1][1]).toBe("C");
  });

  it("a flag the importer can't edit is skipped with a reason (even an unaccepted value); the row still imports", async () => {
    leadsRepoMocks.createLeadForTenant.mockImplementation(async (_user, _payload, _key, _unit, options) => {
      const { applyFlagIntakeToLead } = await import("@/lib/server/contact-flag-intake");
      await applyFlagIntakeToLead(tx.client as never, "tenant-a", "lead-new", options.contactFlags);
      return { id: "lead-new" };
    });
    await runJob({ module: "LEAD", duplicateMode: "SKIP", fields: FIELDS, rows: [{ Name: "Asha", "No email": "yes", "No sms": "garbage", "No call": "yes" }] }, { user: readOnlyEmailImporter });
    expect(options()).toMatchObject({ access: { doNotEmail: "readonly", doNotSms: "hidden", doNotCall: "editable" } });
    expect(historyRows()[0].values[10]).toEqual(["doNotCall"]);
    expect(reportOf().entries[0]).toEqual([1, "C", "lead-new", null, [
      "Do not Email: skipped: you don't have permission to edit this field",
      "Do not Call: turned on",
      "Do not SMS: skipped: you don't have permission to edit this field",
    ]]);
    function options() { return leadsRepoMocks.createLeadForTenant.mock.calls[0][4].contactFlags; }
  });

  it("an imported lead whose address is suppressed gets Do not Email automatically (noted in the report)", async () => {
    leadsRepoMocks.createLeadForTenant.mockImplementation(async (_user, _payload, _key, _unit, options) => {
      const { applyFlagIntakeToLead } = await import("@/lib/server/contact-flag-intake");
      tx.state.leadFlags = { ...tx.state.leadFlags, doNotEmail: true }; // set by applySuppressedAddressToLead first
      await applyFlagIntakeToLead(tx.client as never, "tenant-a", "lead-new", options.contactFlags, { suppressedAddressFlagged: true });
      return { id: "lead-new" };
    });
    await runJob({ module: "LEAD", duplicateMode: "SKIP", fields: FIELDS, rows: [{ Name: "Bounced", Email: "b@pupil.example", "No email": "false" }] });
    expect(reportOf().entries[0][4]).toEqual([
      "Do not Email: turned on automatically (the address is on the suppression list)",
      "Do not Email: kept on (imports never turn a flag off; use Do not contact)",
    ]);
    expect(historyRows()).toHaveLength(0); // the intake itself set nothing (the rule did, in leads-postgres)
  });
});

describe("lead import: duplicates follow the existing rules", () => {
  it("Skip duplicates: the row is skipped; its flags are not applied, and the report says so", async () => {
    await runJob({ module: "LEAD", duplicateMode: "SKIP", fields: FIELDS, rows: [{ Name: "A", Email: "a@pupil.example", "No email": "yes" }] }, { duplicateEmails: ["a@pupil.example"] });
    expect(leadsRepoMocks.createLeadForTenant).not.toHaveBeenCalled();
    expect(historyRows()).toHaveLength(0);
    expect(reportOf().entries[0]).toEqual([1, "S", "lead-existing", "Duplicate of an existing lead (Skip duplicates).", ["Its do-not-contact values were not applied (the row was skipped)"]]);
  });

  it("Update duplicates: merge keeps the stricter value (true wins; false never clears); history + audit diff", async () => {
    tx.state.leadFlags = { doNotEmail: true, doNotCall: false, doNotSms: false, doNotWhatsapp: false };
    await runJob({ module: "LEAD", duplicateMode: "UPDATE", fields: FIELDS, rows: [{ Name: "A", Email: "a@pupil.example", "No email": "no", "No sms": "1" }] }, { duplicateEmails: ["a@pupil.example"] });
    const history = historyRows();
    expect(history).toHaveLength(1);
    expect(history[0].values.slice(0, 8)).toEqual(["tenant-a", "BULK", "USER", "user-1", null, null, "import:job-1", "job-1"]);
    expect(history[0].values[10]).toEqual(["doNotSms"]);
    const flagUpdate = tx.state.calls.find(call => call.sql.startsWith('update "Lead" set "doNotSms" = true'));
    expect(flagUpdate).toBeTruthy();
    expect(tx.state.calls.some(call => call.sql.includes('"doNotEmail" = false'))).toBe(false);
    const audit = leadsRepoMocks.createAuditLog.mock.calls.find(call => call[1] === "UPDATE" && call[2] === "LEAD");
    expect(audit?.[6]).toMatchObject({ doNotSms: { before: false, after: true } });
    expect(reportOf().entries[0]).toEqual([1, "U", "lead-existing", "Matched an existing record (Update duplicates).", ["Do not Email: kept on (imports never turn a flag off; use Do not contact)", "Do not SMS: turned on"]]);
  });

  it("Update duplicates on a suppressed address: the matched lead gets Do not Email (suppressed-address rule)", async () => {
    tx.state.suppressed = true;
    await runJob({ module: "LEAD", duplicateMode: "UPDATE", fields: FIELDS, rows: [{ Name: "A", Email: "a@pupil.example" }] }, { duplicateEmails: ["a@pupil.example"] });
    const history = historyRows();
    expect(history).toHaveLength(1);
    expect(history[0].values[1]).toBe("SUPPRESSED_ADDRESS");
    expect(reportOf().entries[0][4]).toEqual(["Do not Email: turned on automatically (the address is on the suppression list)"]);
  });
});

describe("opportunity import: flags go to the linked lead", () => {
  const OPP_FIELDS = [{ source: "Title", target: "title" }, { source: "Lead", target: "leadId" }, { source: "Type", target: "opportunityTypeId" }, { source: "No email", target: "doNotEmail" }];

  it("applies the row's flags to the opportunity's linked lead (history through the opportunity)", async () => {
    await runJob({ module: "OPPORTUNITY", duplicateMode: "SKIP", fields: OPP_FIELDS, rows: [{ Title: "MBA", Lead: "lead-linked", Type: "t1", "No email": "yes" }] });
    expect(oppMocks.createOpportunityForTenant.mock.calls[0][1]).toEqual({ title: "MBA", leadId: "lead-linked", opportunityTypeId: "t1" });
    const history = historyRows();
    expect(history).toHaveLength(1);
    expect(history[0].values.slice(4, 7)).toEqual(["OPPORTUNITY", "opp-1", "import:job-1"]);
    expect(history[0].values[9]).toEqual(["lead-linked"]);
    expect(reportOf().entries[0]).toEqual([1, "C", "opp-1", null, ["Linked lead's Do not Email: turned on"]]);
  });

  it("no linked lead: the opportunity imports and the report says the flags were not applied", async () => {
    tx.state.linkedLeadId = null;
    await runJob({ module: "OPPORTUNITY", duplicateMode: "SKIP", fields: OPP_FIELDS, rows: [{ Title: "MBA", Lead: "gone", Type: "t1", "No email": "yes" }] });
    expect(historyRows()).toHaveLength(0);
    expect(reportOf().entries[0][4]).toEqual(["Do-not-contact values were not applied: the opportunity has no linked lead"]);
  });

  it("an unaccepted value fails the opportunity row too", async () => {
    await runJob({ module: "OPPORTUNITY", duplicateMode: "SKIP", fields: OPP_FIELDS, rows: [{ Title: "MBA", Lead: "lead-linked", Type: "t1", "No email": "sometimes" }] });
    expect(oppMocks.createOpportunityForTenant).not.toHaveBeenCalled();
    expect(reportOf().entries[0][1]).toBe("F");
  });
});

describe("the stored report", () => {
  it("is written with the final status (param 7) and becomes a CSV with every row", async () => {
    leadsRepoMocks.createLeadForTenant.mockResolvedValue({ id: "lead-x" });
    await runJob({ module: "LEAD", duplicateMode: "SKIP", fields: FIELDS, rows: [{ Name: "=cmd()", "No email": "=1+1" }, { Name: "B" }] });
    expect(String(dbMocks.queryOne.mock.calls.find(call => String(call[0]).includes("set status = $1, stats = $2"))![0])).toContain("report = $7");
    expect(reportOf().processedUntil).toBe(2);
    const csv = buildImportReportCsv({ status: String(finalParams[0]), stats: finalParams[1] as { total: number }, report: finalParams[6] });
    const lines = csv.trimEnd().split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe('"1","Failed","","Do not Email: ""=1+1"" is not accepted. Use true/false, yes/no or 1/0.",""');
    expect(lines[2]).toBe('"2","Created","lead-x","",""');
  });

  it("every progress save adds the outcomes since the last one to the report (INT-21)", async () => {
    leadsRepoMocks.createLeadForTenant.mockResolvedValue({ id: "lead-x" });
    await runJob({ module: "LEAD", duplicateMode: "CREATE", fields: FIELDS, rows: Array.from({ length: 30 }, (_, i) => ({ Name: `N${i}` })) });
    const checkpoints = dbMocks.queryOne.mock.calls.filter(call => String(call[0]).includes("set progress = $2"));
    expect(checkpoints).toHaveLength(2);
    expect(checkpoints.map(call => (call[1][4] as unknown[][]).map(entry => entry[0]))).toEqual([[], Array.from({ length: 25 }, (_, i) => i + 1)]);
    for (const call of checkpoints) {
      expect(call[1][1]).not.toHaveProperty("report");
      expect(String(call[0])).toContain("coalesce(progress->'report', '[]'::jsonb) || $5::jsonb");
    }
    expect(reportOf().entries).toHaveLength(30);
  });
});

describe("preview", () => {
  it("counts an unaccepted flag value as a failing row and lists the cells that will be skipped", async () => {
    dbMocks.queryOne.mockResolvedValue(null);
    const preview = await previewImportForTenant(readOnlyEmailImporter as never, {
      module: "LEAD", duplicateMode: "SKIP", mappings: FIELDS,
      rows: [{ Name: "A", "No call": "perhaps" }, { Name: "B", "No email": "yes" }, { Name: "C", "No call": "yes" }],
    });
    expect(preview).toMatchObject({ total: 3, wouldCreate: 2, wouldFail: 1, flagCellsSkipped: 1 });
    expect(preview.sampleErrors).toEqual([{ row: 1, message: 'Do not Call: "perhaps" is not accepted. Use true/false, yes/no or 1/0.' }]);
    expect(preview.sampleWarnings).toEqual([{ row: 2, message: "Do not Email: skipped: you don't have permission to edit this field" }]);
  });
});
