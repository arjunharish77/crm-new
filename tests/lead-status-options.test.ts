import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { leadStatusOptionLabel, leadStatusOptions } from "@/lib/lead-status-options";

const STATUSES = [
  { key: "NEW", label: "New", isActive: true, order: 10 },
  { key: "COUNSELLED", label: "Counselled", isActive: true, order: 20 },
  { key: "QUALIFIED", label: "Qualified", isActive: false, order: 30 },
  { key: "LOST", label: "Lost", isActive: true, order: 50 },
];
const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

describe("lead status options", () => {
  it("offers the workspace's active statuses by label, in order; the key is the value", () => {
    expect(leadStatusOptions(STATUSES)).toEqual([
      { value: "NEW", label: "New" },
      { value: "COUNSELLED", label: "Counselled" },
      { value: "LOST", label: "Lost" },
    ]);
  });

  it("adds an archived status only when the saved config still uses it, marked (archived)", () => {
    const savedRule = { conditions: [{ field: "status", operator: "equals", value: ["QUALIFIED"] }] };
    expect(leadStatusOptions(STATUSES, savedRule)).toContainEqual({ value: "QUALIFIED", label: "Qualified (archived)" });
    expect(leadStatusOptions(STATUSES, { conditions: [] }).map((option) => option.value)).not.toContain("QUALIFIED");
  });

  it("labels any stored value", () => {
    expect(leadStatusOptionLabel(STATUSES, "COUNSELLED")).toBe("Counselled");
    expect(leadStatusOptionLabel(STATUSES, "QUALIFIED")).toBe("Qualified (archived)");
    expect(leadStatusOptionLabel(STATUSES, "CONTACTED")).toBe("CONTACTED (not a status in this workspace)");
  });

  it("the form builder and the CRM placement rules use the workspace's statuses", () => {
    for (const path of ["src/components/forms/form-editor.tsx", "src/components/forms/crm-placement-editor.tsx"]) {
      const source = read(path);
      expect(source, path).toContain("useLeadStatusOptions(");
      expect(source, path).not.toMatch(/"QUALIFIED"|"CONTACTED"/);
    }
  });
});
