import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  definitions: vi.fn(), statuses: vi.fn(), preview: vi.fn(), queue: vi.fn(), duplicates: vi.fn(), query: vi.fn(),
}));
vi.mock("@/lib/server/crm", () => ({ previewImportForTenant: mocks.preview, queueImportForTenant: mocks.queue }));
vi.mock("@/lib/server/mcp/reference", () => ({ readLeadStatuses: mocks.statuses }));
vi.mock("@/lib/server/import-duplicates", () => ({ findDuplicatesForImport: mocks.duplicates }));
vi.mock("@/lib/server/phone", async (original) => ({ ...await original<object>(), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/repositories/custom-field-values-postgres", async (original) => ({ ...await original<object>(), listCustomFieldDefinitions: mocks.definitions, customFieldCheckContext: vi.fn(async () => ({})) }));
vi.mock("@/lib/db/query", () => ({ queryOne: vi.fn(async () => ({ count: 0 })), executeAsSystem: vi.fn(), query: mocks.query, jsonbParam: (value: unknown) => value }));

import { cleanAsked } from "@/lib/server/mcp/activity";
import { checkLeadRows, isConsentName, leadImportFields, mayImportLeads, MAX_ROWS } from "@/lib/server/mcp/imports";
import { importsModule } from "@/mcp/modules/imports";

const user = { id: "u1", tenantId: "t1", isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } }, permissionTemplates: [] } as any;
const field = (key: string, label: string, type = "TEXT", options: unknown = null) => ({ id: key, key, label, type, options });
const PHONE = "98" + "3334" + "4455";

beforeEach(() => {
  mocks.query.mockResolvedValue([]);
  mocks.definitions.mockResolvedValue([field("course", "Course", "DROPDOWN", ["MBA", "BBA"]), field("fees", "Fees", "NUMBER"), field("ok_whatsapp", "WhatsApp consent", "BOOLEAN"), field("pan_no", "PAN number"), field("born", "Date of birth", "DATE"), field("scan", "Scan", "FILE")]);
  mocks.statuses.mockResolvedValue([{ key: "NEW", label: "New", category: "OPEN" }]);
  mocks.preview.mockImplementation(async (_user: unknown, input: { rows: unknown[] }) => ({ total: input.rows.length, wouldCreate: input.rows.length, wouldSkip: 0, wouldFail: 0, failReasons: [] }));
  mocks.duplicates.mockImplementation(async (_user: unknown, _module: string, rows: unknown[]) => rows.map(() => ({ id: null, sameAs: null, touches: [] })));
});

describe("fields a prepared import may fill", () => {
  it("knows what is about consent", () => {
    for (const name of ["doNotEmail", "Do not call", "WhatsApp consent", "Opted in", "opt-out", "marketing_optin", "optOut", "DND", "Unsubscribed", "Subscribed to news",
      "Allowed", "calls_allowed", "Allowed documents", "Permission to call", "CONSENT", "Opt In", "OPT-OUT", "optedin", "Can we call?", "can we contact", "canWeMessage", "OK to call", "okToCall", "OK to be contacted", "May we text you", "subscribe",
      "Don't contact", "Don\u2019t email", "dont call", "DONOTCALL", "do-not-contact", "do_not_disturb", "D.N.D.", "dnc", "NDNC status", "No calls", "never contact", "stop messages", "Email subscription", "WhatsApp ok", "Contact preference", "Agreed to terms", "Happy to be contacted"]) expect(isConsentName(name), name).toBe(true);
    for (const name of ["name", "Subscription plan", "Notes", "Options", "Course", "customFields.donation", "Status", "Phone", "Email", "Alternate phone", "Last contact", "Allowance", "Cancelled on", "Candidate number", "Call time", "Laptop interest", "May intake", "Number of calls", "Donor", "Notice period"]) expect(isConsentName(name), name).toBe(false);
  });

  it("leaves out consent, identity numbers, files, and what the person can't change", async () => {
    const { fields, leftOut } = await leadImportFields(user);
    expect(fields.map((entry) => entry.field)).toEqual(["name", "phone", "email", "company", "source", "status", "customFields.course", "customFields.fees", "customFields.born"]);
    expect(leftOut).toEqual(expect.arrayContaining(["WhatsApp consent", "PAN number"]));
    const limited = { ...user, permissionTemplates: [{ permissions: { fieldPermissions: { lead: { company: "hidden", source: "readonly", fees: "hidden" } } } }] };
    const narrow = await leadImportFields(limited);
    expect(narrow.fields.map((entry) => entry.field)).not.toEqual(expect.arrayContaining(["company"]));
    expect(narrow.fields.some((entry) => ["source", "customFields.fees"].includes(entry.field))).toBe(false);
    expect(JSON.stringify(narrow.leftOut)).not.toMatch(/Fees|Company|Source/);
  });

  it("is for workspace admins", () => {
    expect(mayImportLeads(user)).toBe(true);
    expect(mayImportLeads({ ...user, isTenantAdmin: false })).toBe(false);
    for (const tool of importsModule.tools) expect([tool.adminOnly, tool.callers]).toEqual([true, ["PERSON"]]);
  });
});

describe("checking rows", () => {
  const columns = ["name", "phone", "email", "status", "customFields.course", "customFields.fees", "customFields.born"];

  it("tells problems by row and field, never with the value", async () => {
    const answer = await checkLeadRows(user, { columns, rows: [
      { values: ["Asha Rao", PHONE, "asha@smoke.invalid", "new", "mba", "12000", "2001-02-28"] },
      { values: ["  ", "12345", "asha(at)smoke", "Zorbstatus", "Zorbcourse", "12,000", "2001-02-30"] },
      { values: ["Bina", null] },
    ] });
    expect(answer).toMatchObject({ checked: 3, wouldAdd: 1, haveProblems: 2 });
    expect(answer.problems.map((entry) => [entry.row, entry.field])).toEqual([...columns.map((column) => [2, column]), [3, undefined]]);
    expect(JSON.stringify(answer)).not.toMatch(/Asha|Bina|12345|smoke|Zorb|12,000|2001/);
    // As the import keeps them: the status's key, the choice's own spelling, a number, the full phone.
    expect(mocks.preview.mock.lastCall![1].rows).toEqual([{ name: "Asha Rao", phone: `+91${PHONE}`, email: "asha@smoke.invalid", status: "NEW", "customFields.course": "MBA", "customFields.fees": 12000, "customFields.born": "2001-02-28" }]);
    expect(mocks.preview.mock.lastCall![1].duplicateMode).toBe("SKIP");
  });

  it("names the rows that would be skipped by their number in the list", async () => {
    mocks.duplicates.mockResolvedValue([{ id: "x", sameAs: "a" }, { id: null, sameAs: "b" }, { id: null, sameAs: "b" }]);
    const answer = await checkLeadRows(user, { columns: ["name"], rows: [{ values: ["Asha"] }, { values: [""] }, { values: ["Bina"] }, { values: ["Bina"] }] });
    expect(answer.skippedRows).toEqual([1, 4]);
  });

  it("takes plain numbers and real dates only", async () => {
    mocks.definitions.mockResolvedValue([field("n", "N", "NUMBER"), field("d", "D", "DATE"), field("t", "T", "DATETIME")]);
    const works = async (column: string, value: string | number | boolean) => (await checkLeadRows(user, { columns: ["name", `customFields.${column}`], rows: [{ values: ["Asha", value] }] })).haveProblems === 0;
    for (const value of ["12000", "-5", "12.5", "0", 12.5, -3, " 7 "]) expect(await works("n", value), String(value)).toBe(true);
    for (const value of ["0x1F", "1e3", "0b11", "Infinity", "NaN", "1,200", "12.", ".5", "+5", "5 lakh", "\u0967\u0968", 1e21, true, "9".repeat(400)]) expect(await works("n", value), String(value)).toBe(false);
    for (const value of ["2026-12-31", "2024-02-29"]) expect(await works("d", value), value).toBe(true);
    for (const value of ["2026-12-31T23:30:00Z", "2026-12-31 10:00", "2026-02-29", "2026-13-01", "0000-01-01", "31-12-2026", "2026-1-5", "20261231"]) expect(await works("d", value), value).toBe(false);
    for (const value of ["2026-12-31T15:30", "2026-12-31"]) expect(await works("t", value), value).toBe(true);
    for (const value of ["2026-12-31T25:00", "2026-02-30T10:00", "tomorrow"]) expect(await works("t", value), value).toBe(false);
  });

  it("names every row the CRM would refuse, not a few of them", async () => {
    mocks.preview.mockImplementation(async (_user: unknown, input: { rows: unknown[] }, options: unknown) => {
      expect(options).toEqual({ everyFailure: true });
      return { wouldCreate: 0, wouldSkip: 0, wouldFail: 6, failReasons: [{ reason: "x", count: 6, examples: input.rows.map((_, index) => ({ row: index + 1, message: "x" })) }] };
    });
    const answer = await checkLeadRows(user, { columns: ["name"], rows: Array.from({ length: 6 }, () => ({ values: ["Asha"] })) });
    expect([answer.wouldAdd, answer.haveProblems, answer.problems.map((entry) => entry.row)]).toEqual([0, 6, [1, 2, 3, 4, 5, 6]]);
  });

  it("warns about phones that are there already, and counts what a duplicate rule refuses", async () => {
    const known = `91${PHONE}`;
    const other = "+9198" + "3334" + "4466";
    const rows = [{ values: ["Asha", PHONE] }, { values: ["Bina", other] }, { values: ["Chitra", other] }, { values: ["Devi", null] }];
    mocks.query.mockImplementation(async (sql: string) => (sql.includes('from "Lead" t') ? [{ key: [known] }] : []));
    const warned = await checkLeadRows(user, { columns: ["name", "phone"], rows });
    expect(warned).toMatchObject({ wouldAdd: 4, wouldBeRefused: 0, haveProblems: 0, possibleRepeats: { inTheCrm: [1], earlierInTheList: [3] } });
    mocks.query.mockImplementation(async (sql: string) => (sql.includes('from "Lead" t') ? [{ key: [known] }] : [{ name: "Phone", fields: ["phone"] }]));
    const refused = await checkLeadRows(user, { columns: ["name", "phone"], rows });
    expect(refused).toMatchObject({ wouldAdd: 2, wouldBeRefused: 2, haveProblems: 0, refusedByDuplicateRule: { rows: [1, 3] } });
    expect(refused).not.toHaveProperty("possibleRepeats");
    expect(JSON.stringify([warned, refused])).not.toMatch(/98333|Asha|Bina|Chitra/);
  });

  it("refuses columns an app can't set; a hidden field reads like one that doesn't exist", async () => {
    const hides = { ...user, permissionTemplates: [{ permissions: { fieldPermissions: { lead: { company: "hidden" } } } }] };
    const refusal = async (who: any, names: string[]) => checkLeadRows(who, { columns: names, rows: [{ values: names.map(() => "x") }] }).then(() => "", (error: Error) => error.message);
    expect(await refusal(user, ["name", "doNotCall"])).toMatch(/shouldn't be contacted/);
    expect(await refusal(user, ["name", "customFields.pan_no"])).toMatch(/There is no field/);
    expect((await refusal(hides, ["name", "company"])).replace("company", "X")).toBe((await refusal(hides, ["name", "nosuch"])).replace("nosuch", "X"));
    expect(await refusal(user, ["phone"])).toMatch(/needs the column name/);
    expect(await refusal(user, ["name", "name"])).toMatch(/only once/);
  });

  it("a database failure that quotes a row doesn't get out", async () => {
    mocks.preview.mockRejectedValue(Object.assign(new Error("Failing row contains (Asha Rao)"), { code: "23514" }));
    await expect(checkLeadRows(user, { columns: ["name"], rows: [{ values: ["Asha Rao"] }] })).rejects.toThrow(/^LEAD_IMPORT_CHECK_FAILED: 23514$/);
  });

  it("the log keeps nothing of the rows", () => {
    const rows = [{ values: ["Asha Rao", PHONE, "2001-02-28", 12000, true] }];
    const tool = importsModule.tools.find((entry) => entry.name === "prepare_lead_import")!;
    expect(tool.input.safeParse({ listName: "Fair", columns: ["name", "phone", "customFields.born", "customFields.fees", "x"], rows }).success).toBe(true);
    expect(JSON.stringify(cleanAsked({ listName: "Asha", rows }, tool.choices))).toBe('{"listName":"(typed text)","rows":["(value)"]}');
    expect(tool.input.safeParse({ listName: "Fair", columns: ["name"], rows: Array(MAX_ROWS + 1).fill({ values: ["x"] }) }).success).toBe(false);
    expect(tool.input.safeParse({ listName: "Fair", columns: ["asha@smoke.invalid"], rows }).success).toBe(false);
  });
});
