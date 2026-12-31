import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getSmartViewFields } from "@/components/views/smart-view-fields";

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const HARD_CODED = /"QUALIFIED"|"CONTACTED"|'QUALIFIED'|'CONTACTED'/;

describe("status pickers use the workspace's statuses", () => {
  it.each([
    "src/app/dashboard/lists/page.tsx",
    "src/app/dashboard/views/page.tsx",
    "src/components/views/save-view-dialog.tsx",
    "src/app/dashboard/reports/_components/custom-report-builder.tsx",
  ])("%s", (path) => {
    const source = read(path);
    expect(source).toContain("useLeadStatusOptions(");
    expect(source).not.toMatch(HARD_CODED);
  });

  it("Smart View lead fields take the statuses they're given", () => {
    const fields = getSmartViewFields("LEADS", { leadStatuses: [{ label: "Counselled", value: "COUNSELLED" }] });
    expect(fields.find((field) => field.key === "status")?.options).toEqual([{ label: "Counselled", value: "COUNSELLED" }]);
    expect(read("src/components/views/smart-view-fields.ts")).not.toMatch(HARD_CODED);
  });

  it("dead copies are gone", () => {
    expect(read("src/components/views/view-row-actions.tsx")).not.toContain("LEAD_STATUS_OPTIONS");
    expect(existsSync(join(process.cwd(), "src/components/bulk-actions/bulk-update-status-dialog.tsx"))).toBe(false);
  });
});

describe("rule settings use the workspace's statuses", () => {
  it.each([
    "src/app/dashboard/settings/automation/assignment-rules/rule-builder.tsx",
    "src/app/dashboard/settings/automation/recommended-actions/page.tsx",
    "src/app/dashboard/settings/rewards/gamification/page.tsx",
    "src/app/dashboard/settings/rewards/commission-rules/page.tsx",
  ])("%s", (path) => {
    const source = read(path);
    expect(source).toContain("useLeadStatusOptions(");
    expect(source).not.toMatch(/options: \["NEW"/);
  });

  it("no screen keeps its own list of lead statuses", async () => {
    // The agency page's CONTACTED is one of its columns ("Contacted: yes or no"), no status.
    // spawnSync, not execFileSync: grep exits 1 when nothing matches, which is the passing case.
    const { spawnSync } = await import("node:child_process");
    const result = spawnSync("/usr/bin/grep", ["-rlE", "--exclude=agency-app.tsx", `"(QUALIFIED|CONTACTED)"`, "src/app", "src/components"], { cwd: process.cwd(), encoding: "utf8" });
    expect(result.stdout.trim()).toBe("");
  });
});
