import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// ATK-02 (audit of January 2027; owner's decision of 13 Dec 2026, confirmed 1 Jan 2027: "Remove it").
// The old website-visit tracker was a public address that took the workspace from the request: anyone who
// knew a workspace id could ask whether an email was a lead there and write text onto that lead's
// timeline. It is gone. Page visits recorded before stay readable.
const root = process.cwd();
const read = (file: string) => readFileSync(join(root, file), "utf8");
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "help" && dir.endsWith("src") ? [] : sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}

describe("the website-visit tracker is removed (ATK-02)", () => {
  it("has no routes", () => {
    expect(existsSync(join(root, "src/app/api/tracking"))).toBe(false);
  });

  it("is not named anywhere in the app's code or its checks", () => {
    const named = [...sourceFiles(join(root, "src")), join(root, "scripts/access-matrix-smoke.ts"), join(root, "tests/no-bare-fetch.test.ts"), join(root, "src/proxy.ts")]
      .filter((file) => /api\/tracking\/|ingestWebsiteVisitForTenant|\^tracking\\\//.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(root.length + 1));
    expect(named).toEqual([]);
  });

  it("keeps what shows the page visits recorded before", () => {
    expect(read("src/lib/repositories/activities-postgres.ts")).toMatch(/PAGE_VISIT: \{ name: "Page Visit"/);
    expect(read("src/lib/change-source.ts")).toMatch(/case "WEBSITE_TRACKING": return "Website tracking";/);
    expect(read("src/components/leads/marketing-touches.tsx")).toMatch(/WEBSITE_VISIT: "Visited the website"/);
  });
});
