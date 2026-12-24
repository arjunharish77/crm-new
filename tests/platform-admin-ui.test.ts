import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { errorWords, jobLabel } from "@/app/platform-admin/jobs/words";
import { reasonText } from "@/components/communications/reputation/platform-reputation-console";

// UI review 23 Dec 2026 (K7, K11, L5): the Super Admin pages read like the rest of the app. Plain
// words in place of stored codes, the shared page header on every page, the shared pick list in place
// of the browser's own, and none of the tall spacing the compact scale replaced.

const ROOT = process.cwd();
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
function pages(dir: string, found: string[] = []): string[] {
  for (const name of readdirSync(join(ROOT, dir))) {
    const path = `${dir}/${name}`;
    if (statSync(join(ROOT, path)).isDirectory()) pages(path, found);
    else if (name.endsWith(".tsx")) found.push(path);
  }
  return found;
}
const PLATFORM_FILES = pages("src/app/platform-admin");

describe("Failed jobs in plain words (K7)", () => {
  it("names a job by what it does, not by its stored name", () => {
    expect(jobLabel("communications.reconcileCredits")).toBe("Communications: reconcile credits");
    expect(jobLabel("cases.processSlaEscalations")).toBe("Cases: process SLA escalations");
    expect(jobLabel("dataQuality.processScheduledScan")).toBe("Data quality: process scheduled scan");
    expect(jobLabel("housekeeping")).toBe("Housekeeping");
    expect(jobLabel("")).toBe("Background job");
    expect(jobLabel(null)).toBe("Background job");
  });

  it("turns an error code into words and keeps the code for support", () => {
    expect(errorWords("CUSTOM_REPORT_NOT_FOUND")).toEqual({ text: "Custom report not found", code: "CUSTOM_REPORT_NOT_FOUND" });
    expect(errorWords("EXPORT_TOO_LARGE: the file would be over 200 MB")).toEqual({ text: "The file would be over 200 MB", code: "EXPORT_TOO_LARGE" });
    expect(errorWords("connect ECONNREFUSED 127.0.0.1:6379")).toEqual({ text: "connect ECONNREFUSED 127.0.0.1:6379", code: null });
    expect(errorWords(null)).toEqual({ text: "No error message was recorded", code: null });
  });

  it("the column picker gets readable names for the right-aligned columns", () => {
    expect(read("src/app/platform-admin/jobs/page.tsx")).toContain('id: "Attempts"');
    expect(read("src/app/platform-admin/jobs/page.tsx")).not.toContain("text-destructive\">{row.original.errorMessage");
    expect(read("src/app/platform-admin/tenants/page.tsx")).toContain('id: "Users"');
  });
});

describe("Email reputation reasons in plain words", () => {
  it("explains a reason code and falls back to readable words", () => {
    expect(reasonText("BOUNCE_PAUSED_7D")).toBe("Bounce rate over the limit that pauses all email (last 7 days)");
    expect(reasonText("COMPLAINT_WARNED_24H")).toBe("Complaint rate over the warning limit (last 24 hours)");
    expect(reasonText("SOMETHING_ELSE")).toBe("Something else");
  });
});

describe("every Super Admin page uses the shared parts (K11)", () => {
  it("starts with the shared page header", () => {
    for (const path of PLATFORM_FILES.filter((file) => file.endsWith("/page.tsx"))) {
      expect(/<PageHeader\b|<RetentionPolicies\b/.test(read(path)), path).toBe(true);
    }
  });

  it("has no browser-native pick list and none of the tall spacing", () => {
    for (const path of PLATFORM_FILES) {
      const source = read(path);
      expect(source, path).not.toMatch(/<select[\s>]/);
      expect(source, path).not.toMatch(/(?<![\w:-])(?:h-10|h-9|p-6|space-y-6|text-2xl)(?![\w-])/);
    }
  });

  it("refuses the page in the shared way, not with a bare sentence", () => {
    for (const path of PLATFORM_FILES) expect(read(path), path).not.toContain("You do not have permission to view this page");
  });
});
