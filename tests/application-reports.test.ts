import { describe, expect, it } from "vitest";
import { datasetName, datasetStatus } from "@/lib/report-datasets";
import { applicationNamesOf, fieldRefLabel, formatFieldLabel, ownReportField, rememberApplicationNames, rememberOwnFields } from "@/lib/report-fields";
import { reportFieldType, reportValueOptions } from "@/lib/report-value-options";
import { reportViewConditions } from "@/lib/report-view-source";

// Applications in the report builder: the parts that need no database (the rest: scripts/application-reports-smoke.ts).

const viewer = (applications: unknown, more: object = {}) => ({ id: "u1", tenantId: "t1", role: { permissions: { modules: { applications } } }, ...more }) as any;
const lists = {} as any;

describe("who gets applications in reports", () => {
  it("needs the module and the right to see applications", () => {
    expect(datasetStatus(viewer("full"), "application")).toBe("open");
    expect(datasetStatus(viewer({ read: true }), "application")).toBe("open");
    expect(datasetStatus(viewer({ read: false }), "application")).toBe("denied");
    expect(datasetStatus(viewer(undefined), "application")).toBe("denied");
    expect(datasetStatus(viewer("full", { moduleEntitlements: { PRODUCT_CATALOG: "DISABLED" } }), "application")).toBe("off");
    expect(datasetStatus(viewer("full", { isPartner: true }), "application")).toBe("denied");
    expect(datasetName("application")).toBe("applications");
  });
  it("follows the permission template too", () => {
    expect(datasetStatus(viewer("full", { permissionTemplates: [{ permissions: { actions: { application: { view: false } } } }] }), "application")).toBe("denied");
  });
});

describe("own fields of applications", () => {
  rememberOwnFields([{ id: "own-1", label: "Entrance score", type: "decimal", options: [] }, { id: "own-2", label: "Mode of study", type: "text", options: ["Online", "On campus"] }]);
  it("are shown by their name, never by their id", () => {
    expect(formatFieldLabel("own-1")).toBe("Entrance score");
    expect(fieldRefLabel({ object: "customField", field: "own-1" })).toContain("Entrance score");
    expect(fieldRefLabel({ object: "customField", field: "deleted" })).not.toContain("deleted");
    expect(ownReportField("deleted")).toBeUndefined();
  });
  it("have their own kind and choices", () => {
    expect(reportFieldType("own-1")).toBe("decimal");
    expect(reportValueOptions("customField", "own-2", lists)).toEqual([{ value: "Online", label: "Online" }, { value: "On campus", label: "On campus" }]);
  });
});

describe("choices of the filters", () => {
  it("are plain words, and names of the workspace where there are any", () => {
    expect(reportValueOptions("application", "stageState", lists).map((option) => option.label)).toEqual(["Open", "Won", "Closed"]);
    for (const field of ["eligibility", "cameIn"]) for (const option of reportValueOptions("application", field, lists)) expect(option.label).not.toMatch(/_|^[A-Z]+$/);
    rememberApplicationNames({ stageName: ["Documents pending", "Offer made"] });
    expect(applicationNamesOf("stageName")).toEqual(["Documents pending", "Offer made"]);
    expect(reportValueOptions("application", "stageName", lists).map((option) => option.value)).toEqual(["Documents pending", "Offer made"]);
  });
});

describe("a report about a view", () => {
  it("takes the conditions of the applications tab", () => {
    const config = { tabs: [{ module: "LEADS", filters: { logic: "OR", conditions: [{ field: "status" }] } }, { module: "APPLICATIONS", filters: { logic: "AND", conditions: [{ field: "stageId", operator: "is", value: "s1" }] } }] };
    expect(reportViewConditions("application", config)).toEqual({ logic: "AND", conditions: [{ field: "stageId", operator: "is", value: "s1" }] });
  });
});
