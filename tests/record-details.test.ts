import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));

import {
  DEFAULT_DETAIL_KEYS,
  MAX_DETAIL_FIELDS,
  mergeRecordLayout,
  normalizeDetailKeys,
  readRecordLayout,
} from "@/lib/record-details";
import { leadDetailValues, opportunityDetailValues, recordDetailRows } from "@/components/records/record-details";

// Lead Details / Opportunity Details and the Disposition form's read-only fields (owner decisions, 22 Dec 2026).
describe("which fields can be chosen", () => {
  it("keeps known standard fields and well-formed custom fields, in order, once each", () => {
    expect(normalizeDetailKeys("LEAD", ["company", "custom:course_interest", "company", "nope", "custom:", "custom:bad key", 7, " source "], { allowPageOnly: true }))
      .toEqual(["company", "custom:course_interest", "source"]);
  });

  it("keeps facts only the record page knows off the Disposition form", () => {
    expect(normalizeDetailKeys("LEAD", ["openValue", "status"], { allowPageOnly: false })).toEqual(["status"]);
    expect(normalizeDetailKeys("LEAD", ["openValue", "status"], { allowPageOnly: true })).toEqual(["openValue", "status"]);
  });

  it("knows lead and opportunity fields apart", () => {
    expect(normalizeDetailKeys("OPPORTUNITY", ["amount", "company", "stage"], { allowPageOnly: true })).toEqual(["amount", "stage"]);
  });

  it(`stops at ${MAX_DETAIL_FIELDS} fields`, () => {
    const many = Array.from({ length: 40 }, (_, i) => `custom:field_${i}`);
    expect(normalizeDetailKeys("LEAD", many, { allowPageOnly: true })).toHaveLength(MAX_DETAIL_FIELDS);
  });
});

describe("the stored setting", () => {
  it("a workspace that never saved one shows today's facts and nothing on the Disposition form", () => {
    expect(readRecordLayout(undefined)).toEqual({ leadDetails: DEFAULT_DETAIL_KEYS.LEAD, opportunityDetails: DEFAULT_DETAIL_KEYS.OPPORTUNITY, dispositionLead: [], dispositionOpportunity: [] });
    expect(DEFAULT_DETAIL_KEYS.LEAD).toEqual(["score", "lastActivityAt", "openValue", "company", "source", "createdAt"]);
    expect(DEFAULT_DETAIL_KEYS.OPPORTUNITY).toEqual(["amount", "expectedCloseDate", "probability", "score", "priority", "type", "createdAt"]);
  });

  it("an empty saved list stays empty (an admin may show nothing)", () => {
    expect(readRecordLayout({ leadDetails: [] }).leadDetails).toEqual([]);
  });

  it("a save changes only the lists it names", () => {
    const current = readRecordLayout({ leadDetails: ["company"], dispositionLead: ["status"] });
    expect(mergeRecordLayout(current, { opportunityDetails: ["stage"] })).toEqual({ leadDetails: ["company"], opportunityDetails: ["stage"], dispositionLead: ["status"], dispositionOpportunity: [] });
    expect(mergeRecordLayout(current, null)).toEqual(current);
  });
});

describe("what the Details box shows", () => {
  const customFields = [
    { id: "f1", key: "course_interest", label: "Course interested in", type: "TEXT" },
    { id: "f2", key: "old_field", label: "Old field", type: "TEXT", isActive: false },
    { id: "f3", key: "mba_only", label: "MBA only", type: "TEXT", entityTypeId: "type-mba" },
  ];

  it("the chosen fields in the chosen order, custom fields by their label", () => {
    const rows = recordDetailRows({ objectType: "LEAD", keys: ["custom:course_interest", "company", "source"], values: { company: "Acme", source: null }, customValues: { course_interest: "MBA" }, customFields });
    expect(rows.map((row) => [row.label, row.value])).toEqual([["Course interested in", "MBA"], ["Company", "Acme"], ["Source", null]]);
  });

  it("leaves out custom fields that were deleted, switched off, or belong to another opportunity type", () => {
    const keys = ["custom:gone", "custom:old_field", "custom:mba_only", "amount"];
    expect(recordDetailRows({ objectType: "OPPORTUNITY", keys, values: { amount: "₹10" }, customFields, typeId: "type-bba" }).map((row) => row.label)).toEqual(["Value"]);
    expect(recordDetailRows({ objectType: "OPPORTUNITY", keys, values: { amount: "₹10" }, customFields, typeId: "type-mba" }).map((row) => row.label)).toEqual(["MBA only", "Value"]);
  });

  it("a field the person may not see reads Hidden, never its value", () => {
    const lead = { id: "l1", name: "Asha", status: "NEW", createdAt: "2026-12-22T10:00:00Z", updatedAt: "2026-12-22T10:00:00Z", company: null, companyHidden: true, email: null, emailHidden: true, phone: null, phoneHidden: true } as any;
    const values = leadDetailValues(lead, { statusLabel: () => "New" });
    expect(values.company).toBe("Hidden");
    expect(values.email).toBe("Hidden");
    expect(values.phone).toBe("Hidden");
    expect(values.status).toBe("New");
    expect(values.openValue).toBeNull();
  });

  it("opportunity values: the page's probability and stage win; overdue close dates say so", () => {
    const opportunity = { id: "o1", title: "MBA 2027", amount: 1000, expectedCloseDate: "2026-12-01", priority: "HIGH", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", stage: { name: "applied", label: "Applied", probability: 40 }, opportunityType: { name: "Admission" }, tags: [] } as any;
    const values = opportunityDetailValues(opportunity, { probability: 60, closeOverdue: true });
    expect(values.probability).toBe("60%");
    expect(values.stage).toBe("Applied");
    expect(values.type).toBe("Admission");
    expect(JSON.stringify((values.expectedCloseDate as any).props.children)).toContain("Overdue");
    expect(opportunityDetailValues(opportunity).probability).toBe("40%");
  });
});
