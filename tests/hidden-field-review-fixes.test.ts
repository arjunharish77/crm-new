import { beforeEach, describe, expect, it, vi } from "vitest";

// Release review of 24 Dec 2026 (access and hidden fields): each test here failed before its fix.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", async (original) => ({ ...(await original<any>()), ...db }));

import type { FilterColumnEntry } from "@/lib/query-filters";
import { buildWhere as activityWhere } from "@/lib/repositories/activities-postgres";
import { buildWhere as taskWhere, restoreLeadNameInText } from "@/lib/repositories/tasks-postgres";
import { freeTextFilters, hideFilterColumns } from "@/lib/server/list-filters";
import { hideContactsInText, hideContactsInValue, hideLeadInText, HIDDEN_EMAIL, HIDDEN_NAME, HIDDEN_NUMBER, maskFormAnswers, restoreContactsInText } from "@/lib/server/record-privacy";

const template = (fieldPermissions: object) => ({ id: "u1", tenantId: "t1", role: { permissions: { recordAccess: "ALL" } }, permissionTemplates: [{ permissions: { fieldPermissions } }] }) as any;
const phone = template({ lead: { phone: "hidden" } });
const contacts = template({ lead: { phone: "hidden", email: "hidden", name: "hidden" } });
const everything = { id: "u2", tenantId: "t1", role: { permissions: { recordAccess: "ALL" } } } as any;

beforeEach(() => vi.resetAllMocks());

describe("saving text that has a hidden number in it", () => {
    const stored = "Asked for a call back on +91 98765 43210 after 6pm";
    const seen = hideContactsInText(phone, stored);

    it("never puts the number where the person saving would then read it", () => {
        expect(seen).toBe(`Asked for a call back on ${HIDDEN_NUMBER} after 6pm`);
        for (const edited of [seen.replace(HIDDEN_NUMBER, `${HIDDEN_NUMBER}x`), seen.replace(HIDDEN_NUMBER, `${HIDDEN_NUMBER}@`), seen.replace(HIDDEN_NUMBER, `${HIDDEN_NUMBER}-`), seen.replace(HIDDEN_NUMBER, `ref_${HIDDEN_NUMBER}`)]) {
            const saved = restoreContactsInText(phone, stored, edited);
            // Saved as typed, marker and all: nothing of the number is in it, now or on a later read.
            expect(saved).toBe(edited);
            expect(hideContactsInText(phone, saved)).not.toMatch(/98765/);
        }
    });

    it("still puts it back for an edit elsewhere in the text, and it stays hidden on the next read", () => {
        const saved = restoreContactsInText(phone, stored, `${seen}. Prefers evenings`);
        expect(saved).toBe(`${stored}. Prefers evenings`);
        expect(hideContactsInText(phone, saved)).toBe(`${seen}. Prefers evenings`);
    });

    it("puts two numbers back in the order they were written", () => {
        const two = "Home 9876543210, office 9123456780";
        const shown = hideContactsInText(phone, two);
        expect(restoreContactsInText(phone, two, `${shown} (office is better)`)).toBe(`${two} (office is better)`);
        // One of the two tampered with: the text is kept as typed, and neither number is shown.
        const tampered = shown.replace(`office ${HIDDEN_NUMBER}`, `office ${HIDDEN_NUMBER}x`);
        expect(restoreContactsInText(phone, two, tampered)).toBe(tampered);
    });

    it("keeps the stored number when the person types another number of their own", () => {
        const saved = restoreContactsInText(phone, stored, `${seen}, or 9123456780`);
        expect(saved).toBe(`${stored}, or 9123456780`);
        expect(hideContactsInText(phone, saved)).not.toMatch(/\d{5}/);
    });

    it("does the same for an email address", () => {
        const mail = "Write to asha@mail.example today";
        const shown = hideContactsInText(contacts, mail);
        expect(shown).toBe(`Write to ${HIDDEN_EMAIL} today`);
        expect(restoreContactsInText(contacts, mail, `${shown}!`)).toBe(`${mail}!`);
        expect(hideContactsInText(contacts, restoreContactsInText(contacts, mail, shown.replace(HIDDEN_EMAIL, `x${HIDDEN_EMAIL}`)))).not.toMatch(/asha@/);
    });

    it("a task's hidden lead name goes back only where it stays hidden", () => {
        const title = `Call ${HIDDEN_NAME} about fees`;
        const saved = restoreLeadNameInText(contacts, title, "Asha Rao");
        expect(saved).toBe("Call Asha Rao about fees");
        expect(hideLeadInText(contacts, saved, "Asha Rao")).toBe(title);
        // No name to put back, or nothing hidden in the text: unchanged.
        expect(restoreLeadNameInText(contacts, title, null)).toBe(title);
        expect(restoreLeadNameInText(contacts, "Call about fees", "Asha Rao")).toBe("Call about fees");
        // Typed against an address so that the name would no longer read as the name: kept as typed.
        const odd = `${HIDDEN_NAME}@mail.example`;
        expect(hideLeadInText(contacts, restoreLeadNameInText(contacts, odd, "Asha Rao"), "Asha Rao")).not.toMatch(/Asha/);
    });
});

describe("numbers the mask used to miss", () => {
    it.each(["ph-9876543210", "Mob-98765 43210", "no-9876543210", "https://wa.me/919876543210", "send?phone=919876543210"])("takes the number out of %s", (text) => {
        expect(hideContactsInText(phone, text)).not.toMatch(/\d{5}/);
    });
    it("leaves ids, order numbers and other links whole", () => {
        for (const text of ["550e8400-e29b-41d4-a716-446655440000", "12345678-1234-4123-8123-123456789012", "INV-1234567890", "https://crm.example/leads/1234567890123", "ref=1234567890"]) {
            expect(hideContactsInText(phone, text)).toBe(text);
        }
        expect(hideContactsInValue(phone, { entityId: "0a1b2c3d-0000-4000-8000-446655440000" })).toEqual({ entityId: "0a1b2c3d-0000-4000-8000-446655440000" });
    });
});

describe("filters can't test a hidden value", () => {
    const columns = new Map<string, FilterColumnEntry>([
        ["phone", { column: "phone", kind: "text" }],
        ["customFields.parent_phone", { column: "customFields.parent_phone", kind: "text", expression: "(select 1)" }],
        ["customFields.income", { column: "customFields.income", kind: "number", expression: "(select 2)" }],
        ["customFields.city", { column: "customFields.city", kind: "text", expression: "(select 3)" }],
    ]);

    it("a hidden custom field is hidden in filters too", () => {
        const shown = hideFilterColumns(template({ lead: { parent_phone: "hidden", income: "hidden" } }), "leads", columns);
        expect(shown.get("customFields.parent_phone")?.hidden).toBe(true);
        expect(shown.get("customFields.income")?.hidden).toBe(true);
        expect(shown.get("customFields.city")?.hidden).toBeUndefined();
        expect(shown.get("phone")?.hidden).toBeUndefined();
    });

    it("an activity's notes can't be filtered for digits by someone who may not see phone numbers", () => {
        for (const operator of ["contains", "equals", "starts_with", "ends_with", "not_contains"]) {
            const where = activityWhere(phone, [{ logic: "AND", conditions: [{ field: "notes", operator, value: "+9198765" }] }] as any);
            expect(where.sql).toMatch(/ and false$/);
            expect(where.values).not.toContain("%+9198765%");
        }
        // Words still work, and so does everything for someone who sees phone numbers.
        expect(activityWhere(phone, [{ field: "notes", operator: "contains", value: "fees" }] as any).sql).toMatch(/regexp_replace\("notes", .* ilike \$2/);
        const open = activityWhere(everything, [{ field: "notes", operator: "contains", value: "+9198765" }] as any);
        expect(open.sql).toContain('"notes" ilike');
        expect(open.values).toContain("%+9198765%");
    });

    it("an activity's notes are compared without hidden email addresses", () => {
        expect(activityWhere(contacts, [{ field: "notes", operator: "contains", value: "asha" }] as any).sql).toContain('regexp_replace("notes"');
        // Typed with its "@" it can only be meant to find an address.
        expect(activityWhere(contacts, [{ field: "notes", operator: "contains", value: "asha@mail" }] as any).sql).toMatch(/ and false$/);
        expect(activityWhere(everything, [{ field: "notes", operator: "contains", value: "asha@mail" }] as any).sql).toContain('"notes" ilike');
    });

    it("a task's title follows the same rules, and its lead's hidden name is left out of the comparison", () => {
        expect(taskWhere(phone, { groups: [{ field: "title", operator: "contains", value: "98765" }] }).sql).toMatch(/ and false$/);
        const named = taskWhere(contacts, { groups: [{ field: "title", operator: "contains", value: "Asha" }] });
        expect(named.sql).toContain('named.id = "Task"."leadId"');
        // The name goes first: with a number in it, it wouldn't be found once that number is taken out.
        expect(named.sql).toContain('regexp_replace(regexp_replace(replace("title"');
        const open = taskWhere(everything, { groups: [{ field: "title", operator: "contains", value: "98765" }] });
        expect(open.sql).toContain('"title" ilike');
        expect(open.sql).not.toContain("false");
    });

    it("a blocked condition narrows an OR group like any hidden field, and other fields are untouched", () => {
        const { columns: shown, groups } = freeTextFilters(phone, new Map<string, FilterColumnEntry>([["title", { column: "title", kind: "text" }], ["status", { column: "status", kind: "select" }]]), [
            { logic: "OR", conditions: [{ field: "title", operator: "contains", value: "9876543" }, { field: "status", operator: "equals", value: "OPEN" }, { field: "title", operator: "is_empty" }] },
        ], { title: {} });
        const [first, second, third] = groups[0].conditions;
        expect(shown.get(first.field)).toMatchObject({ hidden: true });
        expect(second).toEqual({ field: "status", operator: "equals", value: "OPEN" });
        expect(third.field).toBe("title");
    });
});

describe("form submissions", () => {
    const data = {
        "lead.name": "Asha Rao", "lead.phone": "+919876543210", "opportunity.amount": 750000, Comments: "Call 9876543210",
        _modules: {
            lead: { name: "Asha Rao", company: "Acme Ltd", phone: "+919876543210", email: "asha@mail.example", source: "Fair", customFields: { parent_phone: "+919123456780", city: "Pune" } },
            opportunity: { opportunityTypeId: "mba", amount: 750000, title: "MBA 2027" },
            activity: { typeId: "visit", notes: "Met at the fair", outcome: "Interested" },
            task: { title: "Call back 9876543210" },
        },
        leadId: "l1",
    };
    const fieldOf = (key: string) => (key.startsWith("lead.") ? key.slice(5) : null);

    it("the answers kept by record follow the lead's field rules", () => {
        const viewer = template({ lead: { name: "hidden", company: "hidden", phone: "hidden", parent_phone: "hidden" } });
        const shown = maskFormAnswers(viewer, data, fieldOf) as any;
        expect(shown._modules.lead).toEqual({ name: null, company: null, phone: null, email: "asha@mail.example", source: "Fair", customFields: { parent_phone: null, city: "Pune" } });
        expect(shown._modules.task.title).toBe(`Call back ${HIDDEN_NUMBER}`);
        expect(JSON.stringify(shown)).not.toMatch(/Asha|Acme|98765|91234/);
    });

    it("and the opportunity's and activity's, by their type", () => {
        const viewer = template({ "opportunity:mba": { amount: "hidden" }, "activity:visit": { notes: "hidden" } });
        const shown = maskFormAnswers(viewer, data, fieldOf) as any;
        expect(shown["opportunity.amount"]).toBeNull();
        expect(shown._modules.opportunity).toEqual({ opportunityTypeId: "mba", amount: null, title: "MBA 2027" });
        expect(shown._modules.activity).toEqual({ typeId: "visit", notes: null, outcome: "Interested" });
        expect(shown._modules.lead).toEqual(data._modules.lead);
        // Another type's rule doesn't apply to this submission.
        expect((maskFormAnswers(template({ "opportunity:btech": { amount: "hidden" } }), data, fieldOf) as any)._modules.opportunity.amount).toBe(750000);
    });

    it("an answer whose custom field isn't known is left out when any lead field is hidden", () => {
        const shown = maskFormAnswers(template({ lead: { parent_phone: "hidden" } }), { _modules: { lead: { customFields: "+919123456780" } } }, fieldOf) as any;
        expect(shown._modules.lead.customFields).toBeNull();
    });

    it("nothing changes for someone who sees every field", () => {
        expect(maskFormAnswers(everything, data, fieldOf)).toBe(data);
    });
});
