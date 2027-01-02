import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recordTicketsPath } from "@/lib/record-page-paths";

// A record's page brings its own record in one answer; the header doesn't ask for it beside that (audit of January 2027, FE-01).
describe("the header on a record's page", () => {
  it("asks for the record only once something that can create is opened, and keeps the answer for its window", () => {
    expect(readFileSync("src/components/layout/header.tsx", "utf8")).toContain("useRecordContext(pathname, createMenuOpen || searchOpen)");
    const hook = readFileSync("src/hooks/use-record-context.ts", "utf8");
    expect(hook).toContain("if (wanted && key && asked !== key) setAsked(key);");
    expect(hook).toContain("if (!record || asked !== key) return;");
  });
  it("the tickets of the record are asked for as its tab does", () => {
    // record-tickets-tab.tsx: the filter, then the order of the list.
    expect(readFileSync("src/components/internal-tickets/record-tickets-tab.tsx", "utf8")).toContain('[FILTERS[record.type]]: record.id, sort: "status", dir: "asc", limit: "200" }');
    expect(recordTicketsPath("LEAD", "l-1")).toBe("/internal-tickets?leadId=l-1&sort=status&dir=asc&limit=200");
    expect(recordTicketsPath("OPPORTUNITY", "o-1")).toBe("/internal-tickets?opportunityId=o-1&sort=status&dir=asc&limit=200");
  });
});
