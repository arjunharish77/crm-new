import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { pagePattern, readPageSpeed } from "@/lib/page-speed";

describe("the speed of a page, as its browser saw it", () => {
  it("names the page without its ids, names or tokens", () => {
    expect(pagePattern("/dashboard/leads/6f9b3c1a-1111-4222-8333-444455556666")).toBe("/dashboard/leads/[id]");
    expect(pagePattern("/dashboard/leads?search=Somebody")).toBe("/dashboard/leads");
    expect(pagePattern("/dashboard/reports/standard/CALLS_BY_AGENT")).toBe("/dashboard/reports/standard/[id]");
    expect(pagePattern("/dashboard/automations-v2/new")).toBe("/dashboard/automations-v2/new");
  });

  it("keeps plain numbers in range and nothing else", () => {
    expect(readPageSpeed({ page: "/dashboard/leads/42", lcp: 1234.6, cls: 0.12345, inp: -1, fcp: "fast", calls: 5, name: "Somebody", phone: true }))
      .toEqual({ page: "/dashboard/leads/[id]", lcp: 1235, cls: 0.123, calls: 5, phone: true });
  });

  it("takes nothing that isn't a page of the CRM or has no figure", () => {
    for (const body of [null, [], "x", { page: "/f/some-form", lcp: 1 }, { page: "/dashboard" }, { lcp: 5 }, { page: "/dashboardx", lcp: 1 }]) expect(readPageSpeed(body)).toBeNull();
  });

  it("is summed up per page from the log", () => {
    const line = (page: string, lcp: number) => `web-1  | ${JSON.stringify({ ts: "2027-01-02T00:00:00Z", level: "info", msg: "page.speed", page, lcp, calls: 4 })}`;
    const input = [line("/dashboard/leads", 400), line("/dashboard/leads", 800), line("/dashboard/leads", 600), line("/dashboard/leads", 9000), "something else", line("/dashboard/tasks", 300)].join("\n");
    const out = execFileSync(process.execPath, ["scripts/page-speed-report.js"], { input, encoding: "utf8" });
    expect(out).toMatch(/\/dashboard\/leads\s+4\s+-\s+800\s/);
    expect(out).toMatch(/\/dashboard\/tasks\s+1\s+-\s+300\s/);
  });
});
