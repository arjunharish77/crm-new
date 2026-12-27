import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", async (original) => ({ ...(await original<any>()), ...db }));

import { maskExportRows } from "@/lib/server/exports";
import { mayBeHiddenNumber, searchableText } from "@/lib/server/list-filters";
import { maskFieldsForUser } from "@/lib/server/field-permissions";
import { maskNotificationsForUser } from "@/lib/server/notification-privacy";
import { hideContactsInText, hideContactsInValue, hideLeadInText, HIDDEN_EMAIL, HIDDEN_NAME, HIDDEN_NUMBER, isFieldHidden, maskCaseForUser, maskHistoryValue, maskLinkedColumns, restoreContactsInText } from "@/lib/server/record-privacy";

// "if phone is masked, it should not come anywhere in app or requests" (owner, 23 Dec 2026).
const template = (fieldPermissions: object) => ({ id: "u1", tenantId: "t1", permissionTemplates: [{ permissions: { fieldPermissions } }] }) as any;
const phone = template({ lead: { phone: "hidden" } });
const contacts = template({ lead: { phone: "hidden", email: "hidden", name: "hidden" } });
const byType = template({ "opportunity:mba": { amount: "hidden", title: "hidden" } });
const everything = { id: "u2", tenantId: "t1" } as any;

beforeEach(() => vi.resetAllMocks());

describe("hidden numbers and emails in free text", () => {
    it.each(["+919876543210", "9876543210", "+91 98765 43210", "98765-43210", "098765 43210"])("takes out %s", (number) => {
        expect(hideContactsInText(phone, `Call ${number} at 5`)).toBe(`Call ${HIDDEN_NUMBER} at 5`);
    });
    it("leaves dates, amounts, short numbers and ids alone", () => {
        const text = "Paid 45000 on 2026-12-23, order 12345, budget 5,80,000";
        expect(hideContactsInText(phone, text)).toBe(text);
    });
    it("takes out emails only when email is hidden, and nothing for anyone else", () => {
        const text = "Mail asha@mail.example or 9876543210";
        expect(hideContactsInText(phone, text)).toBe(`Mail asha@mail.example or ${HIDDEN_NUMBER}`);
        expect(hideContactsInText(contacts, text)).toBe(`Mail ${HIDDEN_EMAIL} or ${HIDDEN_NUMBER}`);
        expect(hideContactsInText(everything, text)).toBe(text);
    });
    it("reaches inside nested values", () => {
        expect(JSON.stringify(hideContactsInValue(contacts, { a: [{ to: "asha@mail.example" }], b: "+919876543210" }))).not.toMatch(/asha@|98765/);
    });
    it("puts them back when the person saves the text they saw", () => {
        const stored = "Call +919876543210 or asha@mail.example";
        const seen = hideContactsInText(contacts, stored);
        expect(restoreContactsInText(contacts, stored, `${seen}. Prefers evenings`)).toBe(`${stored}. Prefers evenings`);
    });
});

describe("a lead named after its number", () => {
    // Somebody who writes on WhatsApp without a name.
    it("shows no number to who may not see it, on the lead, in lists and linked to other records", () => {
        const lead = { id: "l1", name: "+919876543210", phone: "+919876543210", email: "asha@mail.example" };
        expect(maskFieldsForUser(phone, "leads", lead)).toMatchObject({ name: HIDDEN_NUMBER, phone: null, email: "asha@mail.example" });
        expect(maskFieldsForUser(phone, "leads", { name: "asha@mail.example" }).name).toBe("asha@mail.example");
        expect(maskLinkedColumns(phone, [{ leadName: "+919876543210" }, { leadName: "Asha 2" }], { lead: { leadName: "name" } })).toEqual([{ leadName: HIDDEN_NUMBER }, { leadName: "Asha 2" }]);
        expect(maskFieldsForUser(everything, "leads", lead).name).toBe("+919876543210");
        expect(maskFieldsForUser(contacts, "leads", lead).name).toBeNull();
    });
    it("does the same for a company and an opportunity's title, in the record, in lists and in files", () => {
        expect(maskFieldsForUser(phone, "leads", { name: "Asha", company: "Shop 9876543210" }).company).toBe(`Shop ${HIDDEN_NUMBER}`);
        expect(maskFieldsForUser(phone, "opportunities", { title: "MBA 9876543210", opportunityTypeId: "t1" }, "t1").title).toBe(`MBA ${HIDDEN_NUMBER}`);
        expect(maskFieldsForUser(everything, "opportunities", { title: "MBA 9876543210" }).title).toBe("MBA 9876543210");
        expect(maskLinkedColumns(phone, [{ opportunityTitle: "MBA 9876543210" }], { opportunity: { opportunityTitle: "title" } })).toEqual([{ opportunityTitle: `MBA ${HIDDEN_NUMBER}` }]);
        expect(maskExportRows(phone, "leads", [{ "Lead Name": "Asha", Company: "Shop 9876543210" }])[0].Company).toBe(`Shop ${HIDDEN_NUMBER}`);
    });
    it("a task about a lead with a number in its name loses the whole name where names are hidden", () => {
        expect(hideLeadInText(contacts, "Call Asha 9876543210 today", "Asha 9876543210")).toBe(`Call ${HIDDEN_NAME} today`);
    });
    it("keeps the number when that person saves the name they see, and takes a new name", () => {
        expect(restoreContactsInText(phone, "+919876543210", HIDDEN_NUMBER)).toBe("+919876543210");
        expect(restoreContactsInText(phone, "+919876543210", "Asha Example")).toBe("Asha Example");
    });
});

describe("fields hidden for one type of record", () => {
    it("counts as hidden when the type isn't known, and only for that type when it is", () => {
        expect(isFieldHidden(byType, "opportunities", "amount")).toBe(true);
        expect(isFieldHidden(byType, "opportunities", "amount", "mba")).toBe(true);
        expect(isFieldHidden(byType, "opportunities", "amount", "btech")).toBe(false);
    });
    it("empties the linked record's columns row by row", () => {
        const rows = [{ opportunityTitle: "A", typeId: "mba", leadName: "Asha" }, { opportunityTitle: "B", typeId: "btech", leadName: "Ravi" }];
        const shown = maskLinkedColumns(byType, rows, { opportunity: { opportunityTitle: "title" }, opportunityType: "typeId", lead: { leadName: "name" } });
        expect(shown.map((row) => [row.opportunityTitle, row.leadName])).toEqual([[null, "Asha"], ["B", "Ravi"]]);
    });
    it("does the same in a file", () => {
        const rows = [{ Opportunity: "A", Amount: 1, Lead: "Asha", __typeId: "mba" }, { Opportunity: "B", Amount: 2, Lead: "Asha", __typeId: "btech" }];
        expect(maskExportRows(byType, "opportunities", rows).map((row) => [row.Opportunity, row.Amount])).toEqual([[null, null], ["B", 2]]);
        expect(maskExportRows(contacts, "opportunities", rows).every((row) => row.Lead === null)).toBe(true);
    });
    it("takes numbers out of the notes column of a file", () => {
        const [row] = maskExportRows(phone, "activities", [{ Notes: "From: +919876543210\nSaid call 9123456780", Lead: "Asha", __typeId: "x" }]);
        expect(String(row.Notes)).not.toMatch(/\d{10}/);
    });
});

describe("cases, history and notifications", () => {
    it("a case's requester follows the lead's rules", () => {
        const shown = maskCaseForUser(contacts, { requesterName: "Asha", requesterEmail: "asha@mail.example", requesterPhone: "+919876543210", subject: "Refund, call 9876543210", description: null })!;
        expect(JSON.stringify(shown)).not.toMatch(/Asha|asha@|98765/);
    });
    it("a case's subject, replies and the reason it was handed over lose the numbers and addresses typed into them", () => {
        const row = { subject: "Refund, call 9876543210", comments: [{ body: "Mail asha@mail.example" }], assignmentLog: [{ assignedToId: "u9", reason: "Wants a call on +91 98765 43210" }] };
        const shown = maskCaseForUser(contacts, row)!;
        expect([shown.subject, shown.comments[0].body, shown.assignmentLog[0]]).toEqual([`Refund, call ${HIDDEN_NUMBER}`, `Mail ${HIDDEN_EMAIL}`, { assignedToId: "u9", reason: `Wants a call on ${HIDDEN_NUMBER}` }]);
        expect(maskCaseForUser(everything, row)).toEqual(row);
    });
    it("a saved change doesn't show a hidden field's old or new value", () => {
        expect(JSON.stringify(maskHistoryValue(contacts, "LEAD", { phone: { from: "+919876543210", to: "+919123456780" }, status: "NEW" }))).not.toMatch(/98765|91234/);
    });
    it("a notification is read without the hidden name and number", async () => {
        db.query.mockResolvedValue([{ id: "l1", name: "Asha Rao" }]);
        const [shown] = await maskNotificationsForUser(contacts, [{ title: "New lead: Asha Rao", message: "Asha Rao (+919876543210) enquired", data: { leadId: "l1", leadName: "Asha Rao" } }]);
        expect(shown.title).toBe(`New lead: ${HIDDEN_NAME}`);
        expect(JSON.stringify(shown)).not.toMatch(/Asha|98765/);
    });
    it("nothing is looked up or changed for someone who sees everything", async () => {
        const rows = [{ title: "New lead: Asha", message: "9876543210", data: { leadId: "l1" } }];
        expect(await maskNotificationsForUser(everything, rows)).toBe(rows);
        expect(db.query).not.toHaveBeenCalled();
    });
});

describe("tasks", () => {
    const title = "Call Asha Rao on 9876543210";
    it("a task's text hides its lead's name and number, in lists and in saved changes", () => {
        expect(hideLeadInText(contacts, title, "Asha Rao")).toBe(`Call ${HIDDEN_NAME} on ${HIDDEN_NUMBER}`);
        expect(hideLeadInText(phone, title, "Asha Rao")).toBe(`Call Asha Rao on ${HIDDEN_NUMBER}`);
        expect(hideLeadInText(everything, title, "Asha Rao")).toBe(title);
        expect(maskHistoryValue(contacts, "TASK", { title }, undefined, "Asha Rao").title).toBe(`Call ${HIDDEN_NAME} on ${HIDDEN_NUMBER}`);
    });
    it("searching can't confirm a hidden email, name or number", () => {
        expect(searchableText(everything, "title", '"Task"."leadId"')).toBe("title");
        expect(searchableText(contacts, "title")).toContain("regexp_replace(title");
        expect(searchableText(contacts, "title", '"Task"."leadId"')).toContain('named.id = "Task"."leadId"');
        expect(mayBeHiddenNumber(phone, "98765")).toBe(true);
        expect(mayBeHiddenNumber(everything, "98765")).toBe(false);
    });
});
