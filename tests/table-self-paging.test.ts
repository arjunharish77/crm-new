import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ownSelectionOffer, pageAfterRowsChange, positionIds, sameRowIds } from "@/lib/table-paging";

// Review 24 Dec 2026, the tables that page themselves (ui/table's TableBody and ui/data-table's own
// paging). Three faults: a search typed on a later page showed the last page of the answer
// ("26–30 of 30"); Next on the last page dropped the keyboard focus; and a table with tick boxes
// could only ever tick one page.
const read = (path: string) => readFileSync(path, "utf8");
const ids = (from: number, to: number, prefix = "row") => Array.from({ length: to - from + 1 }, (_, index) => `${prefix}-${from + index}`);

describe("the page shown after the rows change", () => {
  const hundred = ids(1, 100);

  it("is the first page for another list: a search typed while on page 4", () => {
    // 30 matches, and they happen to be the first 30 rows: still the first page, not "26–30 of 30".
    expect(pageAfterRowsChange(hundred, ids(1, 30), 3, 25)).toBe(0);
    // Matches from all over the list.
    expect(pageAfterRowsChange(hundred, hundred.filter((_, index) => index % 2 === 0), 3, 25)).toBe(0);
  });

  it("is the first page for another order", () => {
    expect(pageAfterRowsChange(hundred, [...hundred].reverse(), 2, 25)).toBe(0);
  });

  it("is the same page when a row on it, or after it, was edited, added or deleted", () => {
    expect(pageAfterRowsChange(hundred, hundred, 3, 25)).toBe(3);
    expect(pageAfterRowsChange(hundred, hundred.filter((id) => id !== "row-80"), 3, 25)).toBe(3);
    expect(pageAfterRowsChange(hundred, [...hundred, "row-101"], 3, 25)).toBe(3);
  });

  it("is the last page with rows when the page being looked at emptied", () => {
    const seventySix = ids(1, 76);
    expect(pageAfterRowsChange(seventySix, ids(1, 75), 3, 25)).toBe(2);
  });

  it("is the first page when a row before the page changed (a new row on top)", () => {
    expect(pageAfterRowsChange(hundred, ["row-0", ...hundred], 2, 25)).toBe(0);
  });

  it("never moves someone who is on the first page", () => {
    expect(pageAfterRowsChange(hundred, ids(1, 3), 0, 25)).toBe(0);
  });

  it("tells rows without ids apart by position: a shorter list than the page start is another list", () => {
    expect(pageAfterRowsChange(positionIds(100), positionIds(30), 3, 25)).toBe(0);
    expect(pageAfterRowsChange(positionIds(100), positionIds(99), 3, 25)).toBe(3);
    expect(sameRowIds(positionIds(3), ["0", "1", "2"])).toBe(true);
    expect(sameRowIds(["a"], ["b"])).toBe(false);
  });

  it("is what both tables use", () => {
    const table = read("src/components/ui/table.tsx");
    expect(table).toContain("pageAfterRowsChange(shown.current, ids, page, AUTO_PAGE_SIZE)");
    const dataTable = read("src/components/ui/data-table.tsx");
    expect(dataTable).toContain("pageAfterRowsChange(shownRowIds, rowIds, ownPage.pageIndex, ownPage.pageSize)");
    // Sorting in the table itself is another order too.
    expect(dataTable).toContain("if (ownPaging) setOwnPage((current) => (current.pageIndex ? { ...current, pageIndex: 0 } : current));");
  });
});

describe("the pager under a table", () => {
  const table = read("src/components/ui/table.tsx");

  it("keeps the keyboard focus at the first and last page: aria-disabled, never disabled", () => {
    expect(table).toContain("aria-disabled={atFirst || undefined} onClick={atFirst ? undefined : () => setPage(current - 1)}");
    expect(table).toContain("aria-disabled={atLast || undefined} onClick={atLast ? undefined : () => setPage(current + 1)}");
    const pager = table.slice(table.indexOf('data-slot="table-pager"'), table.indexOf("function TableFooter("));
    expect(pager).not.toMatch(/\sdisabled=\{/);
    expect(pager).not.toContain("disabled:pointer-events-none");
  });
});

describe("ticking rows in a table that pages itself", () => {
  const all = ids(1, 60);
  const pageOne = ids(1, 25);

  it("offers every row once a whole page is ticked", () => {
    expect(ownSelectionOffer(pageOne, all, pageOne)).toBe("select-all");
  });

  it("offers nothing while the page is only partly ticked, or when the rows fit on one page", () => {
    expect(ownSelectionOffer(pageOne, all, ids(1, 24))).toBeNull();
    expect(ownSelectionOffer(pageOne, all, [])).toBeNull();
    expect(ownSelectionOffer(pageOne, pageOne, pageOne)).toBeNull();
    expect(ownSelectionOffer([], all, all)).toBeNull();
  });

  it("says when every row is ticked, so the ticks can be cleared", () => {
    expect(ownSelectionOffer(ids(26, 50), all, all)).toBe("all-selected");
  });

  it("is drawn by the table, for its own paging only", () => {
    const dataTable = read("src/components/ui/data-table.tsx");
    expect(dataTable).toContain("ownPaging && enableRowSelection && onRowSelectionIdsChange");
    expect(dataTable).toContain("`Select all ${rowIds.length.toLocaleString()} rows`");
    // Ticks on rows that aren't in this list (another filter) are left alone.
    expect(dataTable).toContain('onRowSelectionIdsChange(ownSelection === "select-all" ? [...others, ...rowIds] : others)');
  });
});
