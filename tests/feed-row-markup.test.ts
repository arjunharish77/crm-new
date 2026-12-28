import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: any) => createElement("a", { href, ...rest }, children) }));

import { FeedRow, type FeedRowModel } from "@/components/record-feed/feed-row";

const row: FeedRowModel = {
  id: "act-1", icon: "Phone", color: "#3b82f6", title: "Call", meta: "Successful", excerpt: "Asked about hostel fees",
  by: { text: "Plivo (call)", href: null, kind: "TELEPHONY", isPerson: false }, at: "2026-12-03T08:30:00.000Z",
  details: [
    { label: "Notes", type: "LONG_TEXT", value: "Asked about hostel fees\nCall back Friday" },
    { label: "Last modified", type: "DATETIME", value: "2026-12-03T09:00:00.000Z", actor: { text: "Automation: Welcome", href: "/dashboard/automations-v2/a1", kind: "AUTOMATION", isPerson: false } },
  ],
  history: [{ id: "h1", at: "2026-12-03T09:00:00.000Z", action: "UPDATE", reason: null, by: { text: "Ravi K", href: null, kind: "USER", isPerson: true }, changes: [{ field: "outcome", label: "Outcome", type: "TEXT", before: "Follow-up needed", after: "Successful" }] }],
};

describe("FeedRow", () => {
  it("is one button that says whether it is open and which region it controls", () => {
    const html = renderToStaticMarkup(createElement(FeedRow, { row, open: false, onToggle: () => undefined }));
    expect(html).toMatch(/<button[^>]*type="button"[^>]*aria-expanded="false"[^>]*aria-controls="feed-row-act-1"/);
    expect(html).toContain("Asked about hostel fees");
    expect(html).not.toContain('id="feed-row-act-1"');
    expect(html).toMatch(/datetime="2026-12-03T08:30:00.000Z"/i);
  });

  it("shows details once when open, with links outside the button", () => {
    const html = renderToStaticMarkup(createElement(FeedRow, { row, open: true, onToggle: () => undefined }));
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('id="feed-row-act-1"');
    const button = html.slice(html.indexOf("<button"), html.indexOf("</button>"));
    expect(button).not.toContain("<a ");
    expect(button).not.toContain("Asked about hostel fees"); // the excerpt hides; the full notes are below
    expect(html.match(/Asked about hostel fees/g)).toHaveLength(1);
    expect(html).toContain('href="/dashboard/automations-v2/a1"');
    expect(html).toContain("Outcome");
    expect(html).toContain("Follow-up needed");
    expect(html).toContain("Ravi K");
  });

  it("puts a line's own button beside the summary button, never inside it", () => {
    const action = createElement("button", { "aria-label": "Play recording" });
    const html = renderToStaticMarkup(createElement(FeedRow, { row: { ...row, action }, open: false, onToggle: () => undefined }));
    expect(html.indexOf("</button>")).toBeLessThan(html.indexOf('aria-label="Play recording"'));
    expect(renderToStaticMarkup(createElement(FeedRow, { row, open: false, onToggle: () => undefined }))).not.toContain("pointer-events-none absolute");
  });

  it("renders two details with the same label without duplicate keys", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const twin = { ...row, details: [{ label: "Notes", type: "TEXT" as const, value: "one" }, { label: "Notes", type: "TEXT" as const, value: "two" }] };
    const html = renderToStaticMarkup(createElement(FeedRow, { row: twin, open: true, onToggle: () => undefined }));
    expect(html).toContain("one");
    expect(html).toContain("two");
    expect(errors.mock.calls.flat().join(" ")).not.toContain("same key");
    errors.mockRestore();
  });
});
