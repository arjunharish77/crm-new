import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Review 24 Dec 2026: a plain table shows 25 rows at a time by itself (ui/table). Three kinds of
// table must not, and say so with autoPage={false}:
//   - one the server already pages with more than 25 rows (two pagers, and the inner one skipped rows);
//   - one whose rows are dragged into order (a row can't be dragged to another page, and a new row
//     landed on a hidden page);
//   - one with "Load more" / "Show more" (the rows just loaded landed on a hidden page).
const read = (path: string) => readFileSync(path, "utf8");
const bodies = (source: string) => source.match(/<TableBody[^>]*>/g) ?? [];

describe("tables that don't page themselves", () => {
  it("the platform audit log, which the server pages 25 at a time", () => {
    const page = read("src/app/platform-admin/audit-logs/page.tsx");
    expect(page).toContain("limit: '25'");
    expect(bodies(page)).toEqual(["<TableBody autoPage={false}>"]);
  });

  it.each([
    "src/components/admin/fields-editor.tsx",
    "src/app/dashboard/settings/automation/assignment-rules/page.tsx",
    "src/app/dashboard/settings/data/activity-types/page.tsx",
    "src/app/dashboard/settings/data/opportunity-types/page.tsx",
  ])("%s: rows are dragged into order", (path) => {
    const source = read(path);
    expect(source).toContain("SortableContext");
    expect(bodies(source)).toEqual(["<TableBody autoPage={false}>"]);
  });

  it("no table with rows dragged into order pages itself, wherever it is", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(join(dir, entry.name));
        else if (entry.name.endsWith(".tsx")) files.push(join(dir, entry.name));
      }
    };
    walk("src");
    const reorderable = files.filter((path) => { const source = read(path); return source.includes("SortableContext") && source.includes("<TableBody"); });
    expect(reorderable.length).toBeGreaterThanOrEqual(4);
    for (const path of reorderable) expect(bodies(read(path)).filter((tag) => !tag.includes("autoPage={false}")), path).toEqual([]);
  });

  it("lists that load more rows on request", () => {
    const consoleSource = read("src/components/communications/platform-email-console.tsx");
    const loadMore = consoleSource.split("Load more</Button>").length - 1;
    expect(loadMore).toBe(3);
    expect(bodies(consoleSource).filter((tag) => tag.includes("autoPage={false}"))).toHaveLength(loadMore);
    const suppressions = read("src/components/communications/preferences/suppression-list-panel.tsx");
    expect(suppressions).toContain("Show more</Button>");
    expect(bodies(suppressions)).toEqual(["<TableBody autoPage={false}>"]);
  });
});
