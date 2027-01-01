import { describe, expect, it } from "vitest";
import {
    applySavedMapping, autoMatchColumns, buildSampleCsv, builtInImportFields, checkCsvFileMeta, checkCsvText, customImportFields, dateColumnPreviews, duplicateTargets,
    mappingsToPayload, missingRequiredFields, normalizeHeader, parseWizardModule, projectRows, setColumnMapping, MAX_FILE_BYTES,
    type ImportFieldOption,
} from "@/components/imports/import-mapping";

// Piece 4 (import wizard): the auto-match and mapping rules.
const leadFields = (custom: Parameters<typeof customImportFields>[0] = []) => [...builtInImportFields("LEAD"), ...customImportFields(custom)];

describe("normalizeHeader", () => {
    it("keeps lower-case letters and digits only", () => {
        expect(normalizeHeader("Phone Number")).toBe("phonenumber");
        expect(normalizeHeader("  E-mail_Address ")).toBe("emailaddress");
        expect(normalizeHeader("﻿Name")).toBe("name");
        expect(normalizeHeader("Café Name")).toBe("cafename");
        expect(normalizeHeader("Sales & Marketing")).toBe("salesandmarketing");
        expect(normalizeHeader("")).toBe("");
    });
});

describe("parseWizardModule", () => {
    it("accepts LEAD and OPPORTUNITY only, defaulting to LEAD", () => {
        expect(parseWizardModule("opportunity")).toBe("OPPORTUNITY");
        expect(parseWizardModule("LEAD")).toBe("LEAD");
        expect(parseWizardModule("ACTIVITY")).toBe("LEAD");
        expect(parseWizardModule(undefined)).toBe("LEAD");
    });
});

describe("fields", () => {
    it("built-in fields carry a type and the required flag from the shared import list", () => {
        const fields = builtInImportFields("LEAD");
        expect(fields.find((field) => field.key === "name")).toMatchObject({ required: true, type: "Text", custom: false });
        expect(fields.find((field) => field.key === "email")).toMatchObject({ required: false, type: "Email" });
        expect(fields.find((field) => field.key === "doNotCall")?.type).toBe("Yes/No");
        const opportunity = builtInImportFields("OPPORTUNITY").filter((field) => field.required).map((field) => field.key);
        expect(opportunity).toEqual(["title", "leadId", "opportunityTypeId"]);
    });
    it("custom fields become customFields.<key>, inactive ones are dropped, form-required is only a flag", () => {
        const fields = customImportFields([
            { key: "city", label: "City", fieldType: "TEXT", order: 2 },
            { key: "budget", label: "Budget", type: "NUMBER", required: true, order: 1 },
            { key: "old", label: "Old", isActive: false },
            { key: "plan", label: "Plan", type: "DROPDOWN", entityTypeId: "t-1", order: 3 },
        ]);
        expect(fields.map((field) => field.key)).toEqual(["customFields.budget", "customFields.city", "customFields.plan"]);
        expect(fields[0]).toMatchObject({ type: "Number", required: false, recommended: true, custom: true });
        expect(fields[2].hint).toMatch(/one type/);
        expect(customImportFields(null)).toEqual([]);
    });
});

describe("autoMatchColumns", () => {
    it("matches by key, label and common names", () => {
        const result = autoMatchColumns(["Lead Name", "Phone Number", "E-mail", "Organisation", "Notes"], leadFields());
        expect(result).toEqual({ "Lead Name": "name", "Phone Number": "phone", "E-mail": "email", Organisation: "company", Notes: "" });
    });
    it("matches custom fields by key or label", () => {
        const result = autoMatchColumns(["City", "customFields.budget", "Name"], leadFields([{ key: "city", label: "Town / City" }, { key: "budget", label: "Budget" }]));
        expect(result).toEqual({ City: "customFields.city", "customFields.budget": "customFields.budget", Name: "name" });
    });
    it("never maps one field twice: the stronger match wins, then the earlier column", () => {
        // "Mobile" is a synonym for phone; "Phone" is an exact match, so it wins even though it comes later.
        expect(autoMatchColumns(["Mobile", "Phone"], leadFields())).toEqual({ Mobile: "", Phone: "phone" });
        // Two exact matches: the first column keeps it.
        expect(autoMatchColumns(["email", "Email"], leadFields())).toEqual({ email: "email", Email: "" });
    });
    it("prefers a built-in field over a custom field with the same name", () => {
        const result = autoMatchColumns(["Company"], leadFields([{ key: "company", label: "Company" }]));
        expect(result.Company).toBe("company");
    });
    it("leaves unknown columns unmapped and does not guess ID fields from names", () => {
        const fields = builtInImportFields("OPPORTUNITY");
        const result = autoMatchColumns(["Title", "Stage", "Lead ID", "Type", "Expected Close Date", "Value"], fields);
        expect(result).toEqual({ Title: "title", Stage: "", "Lead ID": "leadId", Type: "", "Expected Close Date": "expectedCloseDate", Value: "amount" });
    });
});

describe("mapping edits and checks", () => {
    const fields = leadFields();
    it("setColumnMapping moves a field instead of mapping it twice", () => {
        const next = setColumnMapping({ A: "email", B: "" }, "B", "email");
        expect(next).toEqual({ A: "", B: "email" });
        expect(setColumnMapping({ A: "email" }, "A", "")).toEqual({ A: "" });
    });
    it("reports missing required fields and duplicate targets", () => {
        expect(missingRequiredFields({ A: "email" }, fields).map((field) => field.key)).toEqual(["name"]);
        expect(missingRequiredFields({ A: "name" }, fields)).toEqual([]);
        expect(duplicateTargets({ A: "email", B: "email", C: "name" })).toEqual(["email"]);
        expect(duplicateTargets({ A: "email", B: "" })).toEqual([]);
    });
    it("applies a saved mapping to this file only", () => {
        const { mappings, applied, ignored } = applySavedMapping(
            [{ source: "Full name", target: "name" }, { source: "Gone", target: "email" }, { source: "Mail", target: "nope" }, { source: "Mail2", target: "name" }],
            ["Full name", "Mail", "Mail2"], fields);
        expect(mappings).toEqual({ "Full name": "name", Mail: "", Mail2: "" });
        expect(applied).toBe(1);
        expect(ignored).toBe(3);
    });
    it("sends mapped columns only, in column order, and keeps every row", () => {
        const headers = ["Name", "Skip me", "Email"];
        const mappings = { Name: "name", "Skip me": "", Email: "email" };
        expect(mappingsToPayload(headers, mappings)).toEqual([{ source: "Name", target: "name" }, { source: "Email", target: "email" }]);
        expect(projectRows([{ Name: "A", "Skip me": "x", Email: "a@x.io" }, { Name: "", "Skip me": "y", Email: "" }], headers, mappings))
            .toEqual([{ Name: "A", Email: "a@x.io" }, { Name: "", Email: "" }]);
    });
});

describe("file checks", () => {
    it("rejects spreadsheets, other files, empty and oversized files", () => {
        expect(checkCsvFileMeta("leads.xlsx", 10)).toMatch(/Save it as CSV/);
        expect(checkCsvFileMeta("leads.pdf", 10)).toMatch(/\.csv/);
        expect(checkCsvFileMeta("leads.csv", 0)).toMatch(/empty/);
        expect(checkCsvFileMeta("leads.csv", MAX_FILE_BYTES + 1)).toMatch(/split/);
        expect(checkCsvFileMeta("Leads.CSV", 100)).toBeNull();
    });
    it("needs a header row with distinct names and at least one data row", () => {
        expect(checkCsvText("a.csv", "  \n")).toEqual({ ok: false, error: "This file is empty." });
        expect(checkCsvText("a.csv", "Name,Email\n")).toMatchObject({ ok: false, error: expect.stringMatching(/no data rows/) });
        expect(checkCsvText("a.csv", "Name,,Email\nA,b,c\n")).toMatchObject({ ok: false, error: expect.stringMatching(/Column 2 has no name/) });
        expect(checkCsvText("a.csv", "Name,Name\nA,B\n")).toMatchObject({ ok: false, error: expect.stringMatching(/both named "Name"/) });
        const ok = checkCsvText("a.csv", "﻿Name,Email\r\nAsha,\"a@x.io\"\r\n\r\nRavi,r@x.io\r\n");
        expect(ok).toEqual({ ok: true, file: { fileName: "a.csv", headers: ["Name", "Email"], rows: [{ Name: "Asha", Email: "a@x.io" }, { Name: "Ravi", Email: "r@x.io" }], lines: [2, 4] } });
    });
});

describe("sample CSV", () => {
    it("lists every field and auto-matches back onto the same fields", () => {
        const fields: ImportFieldOption[] = leadFields([{ key: "city", label: "City" }]);
        const csv = buildSampleCsv(fields);
        const parsed = checkCsvText("sample.csv", csv);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.file.headers).toEqual(fields.map((field) => field.key));
        expect(parsed.file.rows[0].name).toBe("Demo Student 1");
        const matched = autoMatchColumns(parsed.file.headers, fields);
        expect(Object.values(matched)).toEqual(fields.map((field) => field.key));
    });
});

// Audit of January 2027, INT-17: the preview shows how each date column will be read, by the reader the server uses.
describe("dateColumnPreviews", () => {
    const fields = [...builtInImportFields("OPPORTUNITY"), ...customImportFields([{ key: "dob", label: "Date of birth", type: "DATE" }, { key: "visit", label: "Campus visit", fieldType: "DATETIME" }, { key: "city", label: "City", type: "TEXT" }])];
    const headers = ["Title", "Born", "Visit", "Close", "City", "Unused"];
    const mappings = { Title: "title", Born: "customFields.dob", Visit: "customFields.visit", Close: "expectedCloseDate", City: "customFields.city", Unused: "" };
    const row = (Born: string, Visit = "", Close = "", City = "05/01/2004") => ({ Title: "x", Born, Visit, Close, City, Unused: "05/01/2004" });

    it("shows the first values of every column mapped to a date, as they will be read", () => {
        const rows = [row("05/01/2004", "05/01/2027, 09:15 PM", "2027-03-31"), row("25/01/2004", "", "31/03/2027"), row("05/01/2004"), row(""), row("5 Jan 2004"), row("12/11/2003")];
        expect(dateColumnPreviews(rows, headers, mappings, fields)).toEqual([
            { header: "Born", label: "Date of birth", samples: [{ typed: "05/01/2004", read: "5 Jan 2004" }, { typed: "25/01/2004", read: "25 Jan 2004" }, { typed: "5 Jan 2004", read: "5 Jan 2004" }], refused: 0 },
            { header: "Visit", label: "Campus visit", samples: [{ typed: "05/01/2027, 09:15 PM", read: "5 Jan 2027, 21:15" }], refused: 0 },
            { header: "Close", label: "Expected close date", samples: [{ typed: "2027-03-31", read: "31 Mar 2027" }, { typed: "31/03/2027", read: "31 Mar 2027" }], refused: 0 },
        ]);
    });
    it("marks and counts the values that will be refused, and always shows one of them", () => {
        const rows = [row("05/01/2004"), row("06/01/2004"), row("07/01/2004"), row("13/25/2004"), row("05/01/04"), row(" 13/25/2004 ")];
        expect(dateColumnPreviews(rows, headers, mappings, fields)).toEqual([
            { header: "Born", label: "Date of birth", samples: [{ typed: "05/01/2004", read: "5 Jan 2004" }, { typed: "06/01/2004", read: "6 Jan 2004" }, { typed: "07/01/2004", read: "7 Jan 2004" }, { typed: "13/25/2004", read: null }], refused: 3 },
        ]);
        expect(dateColumnPreviews([row("soon"), row("05/01/2004")], headers, mappings, fields)[0]).toEqual({ header: "Born", label: "Date of birth", samples: [{ typed: "soon", read: null }, { typed: "05/01/2004", read: "5 Jan 2004" }], refused: 1 });
    });
    it("leaves out a date column without values, and columns that aren't dates", () => {
        expect(dateColumnPreviews([row(""), row("  ")], headers, mappings, fields)).toEqual([]);
        expect(dateColumnPreviews([row("05/01/2004")], headers, { ...mappings, Born: "" }, fields)).toEqual([]);
        expect(dateColumnPreviews([row("05/01/2004")], headers, mappings, null)).toEqual([]);
    });
});
