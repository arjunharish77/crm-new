import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ListPager, isPrinting, itemsToDraw, pageRange, subscribeToPrinting, usePagedList } from "@/components/common/list-pager";

// A paged card list on paper: every item, no pager (the way tables already print).
const letters = Array.from({ length: 23 }, (_, index) => `item-${index + 1}`);

describe("what a paged list draws", () => {
  it("is its page on screen and everything on paper", () => {
    expect(itemsToDraw(letters, 10, 20, false)).toEqual(letters.slice(10, 20));
    expect(itemsToDraw(letters, 10, 20, true)).toEqual(letters);
    expect(itemsToDraw([], 0, 0, true)).toEqual([]);
  });

  it("hands back a copy, never the list itself", () => {
    expect(itemsToDraw(letters, 0, 10, true)).not.toBe(letters);
  });
});

describe("knowing that the page is being printed", () => {
  // No browser in these tests: a stand-in window that can send the browser's print events.
  function fakeWindow(matches = false) {
    const query = Object.assign(new EventTarget(), { matches });
    const target = new EventTarget();
    const win = Object.assign(target, { matchMedia: (text: string) => { expect(text).toBe("print"); return query; } });
    vi.stubGlobal("window", win);
    return {
      win,
      query,
      media(next: boolean) { query.matches = next; query.dispatchEvent(Object.assign(new Event("change"), { matches: next })); },
    };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("turns on before printing and off after it, telling every list each time", () => {
    const { win } = fakeWindow();
    const told = vi.fn();
    const stop = subscribeToPrinting(told);
    expect(isPrinting()).toBe(false);
    win.dispatchEvent(new Event("beforeprint"));
    expect(isPrinting()).toBe(true);
    expect(told).toHaveBeenCalledTimes(1);
    // A second "beforeprint" (some browsers send two) changes nothing.
    win.dispatchEvent(new Event("beforeprint"));
    expect(told).toHaveBeenCalledTimes(1);
    win.dispatchEvent(new Event("afterprint"));
    expect(isPrinting()).toBe(false);
    expect(told).toHaveBeenCalledTimes(2);
    stop();
  });

  it("follows the print media query too (print preview, saving as PDF)", () => {
    const { media } = fakeWindow();
    const told = vi.fn();
    const stop = subscribeToPrinting(told);
    media(true);
    expect(isPrinting()).toBe(true);
    media(false);
    expect(isPrinting()).toBe(false);
    expect(told).toHaveBeenCalledTimes(2);
    stop();
  });

  it("starts on when the page is already shown as print", () => {
    fakeWindow(true);
    const stop = subscribeToPrinting(() => undefined);
    expect(isPrinting()).toBe(true);
    stop();
    expect(isPrinting()).toBe(false);
  });

  it("stops watching the window when the last list leaves", () => {
    const { win } = fakeWindow();
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = subscribeToPrinting(first);
    const stopSecond = subscribeToPrinting(second);
    stopFirst();
    win.dispatchEvent(new Event("beforeprint"));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    win.dispatchEvent(new Event("afterprint"));
    stopSecond();
    win.dispatchEvent(new Event("beforeprint"));
    expect(isPrinting()).toBe(false);
    expect(second).toHaveBeenCalledTimes(2);
  });
});

describe("on screen nothing changes", () => {
  it("a list drawn on the server shows its first page", () => {
    function Probe() {
      const pages = usePagedList(letters);
      return createElement("p", null, pages.items.join(","));
    }
    expect(renderToStaticMarkup(createElement(Probe))).toBe(`<p>${letters.slice(0, 10).join(",")}</p>`);
  });

  it("the pager is left out of the print", () => {
    const paging = { ...pageRange(37, 10, 0), previous: () => undefined, next: () => undefined };
    expect(renderToStaticMarkup(createElement(ListPager, { paging, label: "Calls" }))).toMatch(/<nav[^>]*class="[^"]*print:hidden/);
  });

  it("the lists that page take their items from the pager, so they print in full", () => {
    for (const [path, uses] of [
      ["src/components/detail-shell/record-communications.tsx", ["messagePages.items.map(", "callPages.items.map("]],
      ["src/components/detail-shell/linked-records.tsx", ["pages.items.map("]],
      ["src/app/dashboard/notifications/page.tsx", ["pages.items.map("]],
    ] as const) {
      const source = readFileSync(path, "utf8");
      for (const use of uses) expect(source, path).toContain(use);
    }
  });
});
