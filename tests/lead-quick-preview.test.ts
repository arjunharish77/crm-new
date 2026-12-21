import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

describe("lead quick preview", () => {
  it("Edit calls onEdit, and only appears when the page can edit", () => {
    const source = read("src/components/common/record-preview.tsx");
    expect(source).toMatch(/onEdit\?: \(lead/);
    expect(source).toMatch(/onClick=\{\(\) => onEdit\(data\)\}/);
    expect(source).toMatch(/\{onEdit \? \(/);
  });

  it("offers no unbuilt opportunity/activity variants", () => {
    const source = read("src/components/common/record-preview.tsx");
    expect(source).not.toMatch(/'opportunity'|'activity'|"opportunity"|"activity"|RESOURCE_PATHS/);
  });

  it("the Leads list opens its Edit lead dialog from the preview", () => {
    const page = read("src/app/dashboard/leads/page.tsx");
    expect(page).toMatch(/<RecordPreview[^\n]*onEdit=\{canEdit \? \(lead\) => \{ setQuickViewLeadId\(null\); setLeadToEdit\(lead\); \} : undefined\}/);
    expect(page).not.toMatch(/<RecordPreview[^\n]*entityType=/);
  });
});
