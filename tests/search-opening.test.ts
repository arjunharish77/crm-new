import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SEARCH_PRELOAD_AT_MOST_MS, SearchOpening, SearchOpeningContext, whenIdle } from "@/components/layout/search-opening";
import { focusAfterText } from "@/components/search/global-search";
import { resolveShortcutMatch } from "@/lib/keyboard-shortcuts";

// Review 24 Dec 2026: Ctrl/Cmd+K in the first seconds of a page (search not yet downloaded) showed a
// "Loading…" pill and nothing else, so the letters typed next went to the page: "c" opened the Create
// menu, and on Leads "a" selected every lead. Search is now fetched when the browser is idle, and
// while it is on its way a stand-in holds the same focused field and keeps what is typed.
const read = (path: string) => readFileSync(path, "utf8");
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("fetching search after a page loads", () => {
  it("waits for the browser to be idle, with a limit", () => {
    const requestIdleCallback = vi.fn(() => 7);
    const cancelIdleCallback = vi.fn();
    vi.stubGlobal("window", { requestIdleCallback, cancelIdleCallback });
    const work = vi.fn();
    const stop = whenIdle(work);
    expect(requestIdleCallback).toHaveBeenCalledWith(work, { timeout: SEARCH_PRELOAD_AT_MOST_MS });
    expect(SEARCH_PRELOAD_AT_MOST_MS).toBeLessThanOrEqual(2000);
    stop();
    expect(cancelIdleCallback).toHaveBeenCalledWith(7);
  });

  it("falls back to a short timer where the browser has no idle callback", () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    const work = vi.fn();
    whenIdle(work);
    expect(work).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("is what the header does, in place of the old 3 second wait", () => {
    const header = read("src/components/layout/header.tsx");
    expect(header).toContain("React.useEffect(() => whenIdle(() => preload(loadGlobalSearch)), []);");
    expect(header).not.toContain("3000");
  });
});

describe("typing right after Ctrl/Cmd+K", () => {
  it("lands in a field: the stand-in is search's own loading state and has the search field", () => {
    const header = read("src/components/layout/header.tsx");
    expect(header).toContain("lazyWindow(loadGlobalSearch, { loading: SearchOpening })");
    const standIn = read("src/components/layout/search-opening.tsx");
    expect(standIn).toMatch(/<input\s+autoFocus\s+aria-label="Search records, pages and commands"/);
    expect(standIn).toContain("onChange={(event) => state.onText(event.target.value)}");
    // A real, modal window: it takes the focus and nothing behind it can be reached.
    expect(standIn).toContain("<Dialog open onOpenChange");
  });

  it("never reaches a single-key page shortcut while a field has the focus", () => {
    const shortcuts = [{ id: "create", combo: { key: "c" }, description: "", group: "Global", handler: () => undefined }, { id: "select-all", combo: { key: "a" }, description: "", group: "Leads", handler: () => undefined }];
    const key = (value: string) => ({ key: value, metaKey: false, ctrlKey: false, shiftKey: false }) as KeyboardEvent;
    expect(resolveShortcutMatch(shortcuts, key("c"), false)?.id).toBe("create");
    expect(resolveShortcutMatch(shortcuts, key("c"), true)).toBeNull();
    expect(resolveShortcutMatch(shortcuts, key("a"), true)).toBeNull();
  });

  it("is handed to search when it arrives", () => {
    const header = read("src/components/layout/header.tsx");
    expect(header).toContain("initialQuery={typedAhead}");
    expect(header).toContain("onText: setTypedAhead");
    const search = read("src/components/search/global-search.tsx");
    expect(search).toContain("const [query, setQuery] = useState(initialQuery);");
  });

  // Found in the browser check: the window's usual focus selects the field's text, so the letter typed
  // after the hand-over replaced what had been typed before it ("priya" arrived as "riya").
  it("carries on after the handed-over text: the cursor goes to its end, nothing is selected", () => {
    const field = { value: "pr", focus: vi.fn(), setSelectionRange: vi.fn() };
    focusAfterText(field);
    expect(field.focus).toHaveBeenCalledTimes(1);
    expect(field.setSelectionRange).toHaveBeenCalledWith(2, 2);
    const search = read("src/components/search/global-search.tsx");
    expect(search).toContain('const typedAheadPending = useRef(initialQuery !== "");');
    expect(search).toMatch(/onOpenAutoFocus=\{\(event\) => \{[\s\S]*?if \(!typedAheadPending\.current\) return;[\s\S]*?event\.preventDefault\(\);\s*focusAfterText\(field\);/);
  });

  it("draws nothing once search has been closed, even if its code is still on the way", () => {
    const closed = { open: false, text: "ca", onText: () => undefined, onClose: () => undefined };
    expect(renderToStaticMarkup(createElement(SearchOpeningContext.Provider, { value: closed }, createElement(SearchOpening)))).toBe("");
    expect(renderToStaticMarkup(createElement(SearchOpening))).toBe("");
  });
});
