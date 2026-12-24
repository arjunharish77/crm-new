import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("next/link", () => ({ default: ({ href, children }: any) => createElement("a", { href }, children) }));

import { ListPager, pageRange, usePagedList } from "@/components/common/list-pager";
import { LinkedRecordsPanel } from "@/components/detail-shell/linked-records";

describe("page maths for lists drawn as cards", () => {
  it("counts a page from 1 for the reader and from 0 for the slice", () => {
    expect(pageRange(37, 10, 0)).toMatchObject({ page: 0, pages: 4, start: 0, end: 10, first: 1, last: 10, total: 37, hasPrevious: false, hasNext: true });
    expect(pageRange(37, 10, 1)).toMatchObject({ start: 10, end: 20, first: 11, last: 20, hasPrevious: true, hasNext: true });
  });
  it("ends the last page at the end of the list", () => {
    expect(pageRange(37, 10, 3)).toMatchObject({ page: 3, start: 30, end: 37, first: 31, last: 37, hasPrevious: true, hasNext: false });
    expect(pageRange(20, 10, 1)).toMatchObject({ pages: 2, first: 11, last: 20, hasNext: false });
  });
  it("is one page when everything fits, and when there is nothing", () => {
    expect(pageRange(10, 10, 0)).toMatchObject({ pages: 1, first: 1, last: 10, hasPrevious: false, hasNext: false });
    expect(pageRange(0, 10, 0)).toMatchObject({ pages: 1, start: 0, end: 0, first: 0, last: 0, total: 0, hasNext: false });
  });
  it("goes back to the first page when the list got shorter than the page it was on", () => {
    expect(pageRange(12, 10, 3)).toMatchObject({ page: 0, first: 1, last: 10, hasNext: true });
    expect(pageRange(5, 10, 1)).toMatchObject({ page: 0, pages: 1, first: 1, last: 5 });
    // A list that is still long enough keeps its page across a refresh.
    expect(pageRange(12, 10, 1)).toMatchObject({ page: 1, first: 11, last: 12 });
  });
  it("never divides by a bad page size or lands on a bad page", () => {
    expect(pageRange(5, 0, 0)).toMatchObject({ pageSize: 1, pages: 5 });
    expect(pageRange(30, 10, -1).page).toBe(0);
    expect(pageRange(30, 10, 1.5).page).toBe(0);
    expect(pageRange(30, 10, Number.NaN).page).toBe(0);
  });
});

describe("usePagedList", () => {
  const letters = Array.from({ length: 23 }, (_, index) => `item-${index + 1}`);
  function Probe({ size }: { size?: number }) {
    const pages = usePagedList(letters, size);
    return createElement("p", null, `${pages.items.join(",")}|${pages.first}-${pages.last}/${pages.total}|${pages.pages}`);
  }
  it("starts on the first page, ten at a time unless told otherwise", () => {
    expect(renderToStaticMarkup(createElement(Probe, {}))).toBe(`<p>${letters.slice(0, 10).join(",")}|1-10/23|3</p>`);
    expect(renderToStaticMarkup(createElement(Probe, { size: 25 }))).toBe(`<p>${letters.join(",")}|1-23/23|1</p>`);
  });
});

describe("ListPager", () => {
  const paging = (total: number, page = 0) => ({ ...pageRange(total, 10, page), previous: () => undefined, next: () => undefined });
  const render = (props: object) => renderToStaticMarkup(createElement(ListPager, { label: "Calls", ...props } as any));

  it("shows nothing when everything fits on one page", () => {
    expect(render({ paging: paging(10) })).toBe("");
    expect(render({ paging: paging(0) })).toBe("");
  });
  it("says where you are and offers Previous and Next", () => {
    const html = render({ paging: paging(37) });
    expect(html).toContain('<nav aria-label="Calls pages"');
    expect(html).toContain('aria-live="polite">1–10 of 37</span>');
    expect(html).toContain(">Previous</button>");
    expect(html).toContain(">Next</button>");
    // On the first page Previous is marked as unavailable but stays reachable by keyboard.
    expect(html).toMatch(/aria-label="Previous page"[^>]*aria-disabled="true"|aria-disabled="true"[^>]*aria-label="Previous page"/);
    expect(html).not.toMatch(/<button[^>]* disabled=""/);
    expect(html).toContain('data-size="sm"');
  });
  it("marks Next as unavailable on the last page", () => {
    const html = render({ paging: paging(37, 3) });
    expect(html).toContain("31–37 of 37");
    const next = html.slice(html.indexOf(">Previous</button>"));
    expect(next).toContain('aria-disabled="true"');
  });
  it("offers the next part of a list the server sends in parts, on the last page only", () => {
    const more = { label: "Load older notifications", onLoad: () => undefined };
    const last = render({ paging: paging(50, 4), more });
    expect(last).toContain("41–50 of 50 so far");
    expect(last).toContain(">Load older notifications</button>");
    expect(last).not.toContain(">Next</button>");
    expect(render({ paging: paging(50, 0), more })).toContain(">Next</button>");
    // With nothing shown yet there is still a way to fetch more.
    const empty = render({ paging: paging(0), more });
    expect(empty).toContain(">Load older notifications</button>");
    expect(empty).not.toContain(">Previous</button>");
  });
});

describe("related records on a lead or opportunity", () => {
  const linked = (count: number, partial = false) => ({
    rows: Array.from({ length: count }, (_, index) => ({ id: `c${index}`, href: `/dashboard/cases/c${index}`, title: `Case ${index + 1}`, detail: "Open", at: null })),
    loading: false, failed: false, denied: false, partial, reload: () => undefined,
  });
  const panel = (count: number, partial = false) => renderToStaticMarkup(createElement(LinkedRecordsPanel, { linked: linked(count, partial), noun: "case", nouns: "Cases", createLabel: "Create case" }));

  it("looks as before when the list fits on a page", () => {
    const html = panel(10);
    expect(html.match(/<li>/g)).toHaveLength(10);
    expect(html).not.toContain("<nav");
  });
  it("shows ten at a time when there are more, and keeps the note about the newest ones", () => {
    const html = panel(23, true);
    expect(html.match(/<li>/g)).toHaveLength(10);
    expect(html).toContain("1–10 of 23");
    expect(html).toContain('<nav aria-label="Cases pages"');
    expect(html).toContain("Only the newest cases are shown");
  });
});
