import { describe, expect, it } from "vitest";
import {
  AUTOMATION_STEP_WRITABLE_FIELDS,
  AutomationFieldNotWritableError,
  assertEngineWritableColumn,
  isStepWritableStandardField,
  normalizeAutomationField,
  quoteIdent,
} from "@/lib/server/automation-writable-fields";

describe("automation writable fields", () => {
  it("lets steps set the fields the record forms and imports allow", () => {
    expect(AUTOMATION_STEP_WRITABLE_FIELDS.Lead).toEqual(["name", "email", "phone", "company", "source", "status", "ownerId"]);
    expect(isStepWritableStandardField("Lead", "score")).toBe(false); // scores come from rules only
    expect(isStepWritableStandardField("Opportunity", "stageId")).toBe(true);
    expect(isStepWritableStandardField("Activity", "outcome")).toBe(true);
  });

  it("never lets a step set system columns", () => {
    for (const column of ["id", "tenantId", "deletedAt", "mergedIntoId", "createdBy", "objectId", "updatedAt", "tags", "phoneCountryCode", "phoneNational"]) {
      expect(isStepWritableStandardField("Lead", column)).toBe(false);
    }
    expect(isStepWritableStandardField("Activity", "typeId")).toBe(false);
  });

  it("lets the engine write its own columns but nothing else", () => {
    expect(() => assertEngineWritableColumn("Lead", "tags")).not.toThrow();
    expect(() => assertEngineWritableColumn("Task", "completedBy")).not.toThrow();
    expect(() => assertEngineWritableColumn("Lead", "tenantId")).toThrow(AutomationFieldNotWritableError);
    expect(() => assertEngineWritableColumn("Lead", 'status" = (select 1), "name')).toThrow("AUTOMATION_FIELD_NOT_WRITABLE:Lead.status\" = (select 1), \"name");
  });

  it("strips the record prefix the builder uses", () => {
    expect(normalizeAutomationField("lead.status")).toBe("status");
    expect(normalizeAutomationField("opportunity.amount")).toBe("amount");
    expect(normalizeAutomationField("activity.notes")).toBe("notes");
    expect(normalizeAutomationField("  intake_term ")).toBe("intake_term");
  });

  it("quotes identifiers so a double quote can't end the name", () => {
    expect(quoteIdent("ownerId")).toBe('"ownerId"');
    expect(quoteIdent('a"b')).toBe('"a""b"');
  });
});
