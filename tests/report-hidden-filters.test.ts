import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => db);

import { assertFiltersOpen, builderExportColumns, reportConditionsClosedTo } from "@/lib/server/report-hidden-filters";

// A template keeps its rules under lead, opportunity and activity, or opportunity:<type>.
const viewer = (fieldPermissions: Record<string, Record<string, string>>) => ({ id: "u1", tenantId: "t1", permissionTemplates: [{ permissions: { fieldPermissions } }] }) as any;
const noAmount = viewer({ "opportunity:type-1": { amount: "hidden", fee_plan: "hidden" }, lead: { phone: "hidden", source: "hidden" } });
const report = (over: object) => ({ module: "OPPORTUNITIES", config: { queryDefinition: { root: "opportunity", fields: [], filters: [], ...over } } });

beforeEach(() => db.query.mockReset());

describe("a copy of a report that is narrowed by a hidden field", () => {
  it("is refused for a filter or an order on it", async () => {
    expect(await reportConditionsClosedTo(noAmount, report({ filters: [{ object: "opportunity", field: "amount", operator: "gte", value: 100000 }] }))).toBe(true);
    expect(await reportConditionsClosedTo(noAmount, report({ orderBy: { object: "opportunity", field: "amount", direction: "desc" } }))).toBe(true);
    expect(await reportConditionsClosedTo(noAmount, report({ filters: [{ object: "telephonyCall", field: "toNumber", operator: "contains", value: "98" }] }))).toBe(true);
    expect(await reportConditionsClosedTo(noAmount, { module: "LEADS", config: { filters: { source: "Walk-in" } } })).toBe(true);
  });
  it("is refused for a custom field, which the report names by id", async () => {
    db.query.mockResolvedValue([{ key: "fee_plan", object: "opportunity" }]);
    expect(await reportConditionsClosedTo(noAmount, report({ filters: [{ object: "customField", field: "f1", operator: "equals", value: "EMI" }] }))).toBe(true);
    db.query.mockResolvedValue([{ key: "campus", object: "opportunity" }]);
    expect(await reportConditionsClosedTo(noAmount, report({ filters: [{ object: "customField", field: "f2", operator: "equals", value: "Pune" }] }))).toBe(false);
  });
  it("is allowed otherwise, without a query for somebody with nothing hidden", async () => {
    expect(await reportConditionsClosedTo(noAmount, report({ filters: [{ object: "opportunity", field: "priority", operator: "equals", value: "HIGH" }] }))).toBe(false);
    expect(await reportConditionsClosedTo(noAmount, { module: "LEADS", config: { filters: { source: "" } } })).toBe(false);
    expect(await reportConditionsClosedTo(viewer({}), report({ filters: [{ object: "customField", field: "f1", operator: "equals", value: "x" }] }))).toBe(false);
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe("the rows of a report that is narrowed by a hidden field", () => {
  const amount = { object: "opportunity", field: "amount", operator: "gte", value: 100000 };
  const ofType = (value: string) => ({ object: "opportunity", field: "opportunityTypeId", operator: "equals", value });
  it("are refused with a message", async () => {
    await expect(assertFiltersOpen(noAmount, [amount])).rejects.toMatchObject({ message: "REPORT_USES_HIDDEN_FIELD", userMessage: "This report uses something that your role can't see, so it can't be shown to you." });
    await expect(assertFiltersOpen(noAmount, [amount], "metric")).rejects.toMatchObject({ userMessage: expect.stringContaining("This metric") });
  });
  it("are shown when the field is hidden for another type only", async () => {
    await expect(assertFiltersOpen(noAmount, [amount, ofType("type-2")])).resolves.toBeUndefined();
    await expect(assertFiltersOpen(noAmount, [amount, ofType("type-1")])).rejects.toThrow("REPORT_USES_HIDDEN_FIELD");
  });
  it("are refused for a filter on the owner's or stage's name when the owner or stage is hidden", async () => {
    const noOwner = viewer({ lead: { ownerId: "hidden" }, opportunity: { stageId: "hidden" } });
    for (const object of ["leadOwner", "stage"]) await expect(assertFiltersOpen(noOwner, [{ object, field: "name", operator: "equals", value: "x" }])).rejects.toThrow("REPORT_USES_HIDDEN_FIELD");
    await expect(assertFiltersOpen(noOwner, [{ object: "taskOwner", field: "name", operator: "equals", value: "x" }])).resolves.toBeUndefined();
  });
});

describe("what the file of a built report gives away", () => {
  const names = async (object: string, field: string) => (await builderExportColumns("t1", { fields: [{ object, field }] })).map(({ module, key }) => `${module}.${key}`);
  it("counts the student's details of an opportunity as the lead's, and as the plain file of opportunities names them", async () => {
    expect(await names("opportunity", "leadName")).toEqual(expect.arrayContaining(["LEADS.name", "OPPORTUNITIES.name", "OPPORTUNITIES.leadId"]));
    expect(await names("opportunity", "phone")).toContain("LEADS.phone");
    expect(await names("taskOwner", "name")).toEqual(["TASKS.ownerId"]);
    expect(await names("telephonyCall", "toNumber")).toEqual(["LEADS.phone"]);
  });
  it("counts a custom field by its key and by its name", async () => {
    db.query.mockResolvedValue([{ key: "fee_plan", label: "Fee plan", object: "opportunity" }]);
    expect(await names("customField", "f1")).toEqual(["OPPORTUNITIES.fee_plan", "OPPORTUNITIES.Fee plan"]);
  });
});
