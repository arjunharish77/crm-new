import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

describe("activity feed and history cancel stale requests", () => {
  it.each(["src/components/detail-shell/record-activity-feed.tsx", "src/components/governance/record-history.tsx"])("%s aborts the request it replaces", (path) => {
    const text = source(path);
    expect(text).toContain("new AbortController()");
    expect(text).toContain("inFlight.current?.abort()");
    expect(text).toMatch(/signal/);
  });
  it("the History tab offers older changes even when the newest page is empty", () => {
    const text = source("src/components/governance/record-history.tsx");
    expect(text.slice(text.indexOf("No changes yet"), text.indexOf("No changes yet") + 500)).toContain("Load older changes");
  });
});

describe("contextual forms panel", () => {
  it("decides phone questions with the shared rule and shows the required marker", () => {
    const text = source("src/components/forms/contextual-forms-panel.tsx");
    expect(text).not.toContain("mappingKey");
    expect(text).toContain('formFieldKind(field) === "phone"');
    expect(text).toMatch(/\{field\.label\}\{field\.required && " \*"\}<\/Label><PhoneInput/);
  });
});

describe("header Create case dialog", () => {
  it("starts empty each time it opens or the record changes", () => {
    const text = source("src/components/cases/create-case-button.tsx");
    expect(text).toMatch(/setSubject\(""\);\s*setSubjectError\(null\);\s*setDescription\(""\);\s*}, \[open, relatedLeadId, relatedOpportunityId\]\)/);
  });
});
