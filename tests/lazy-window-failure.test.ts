import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { loadOrFallback } from "@/components/common/lazy-window";

// Review 24 Dec 2026: with its code unavailable (offline, or a new release while the tab was open),
// "Email" on a lead replaced the whole lead page with "This page ran into a problem", because the
// editor was loaded with plain next/dynamic. Every late-loaded part now goes through lazyWindow:
// one more try, then a stand-in and a message with Reload. The load never rejects.
const read = (path: string) => readFileSync(path, "utf8");

describe("a part that is downloaded late", () => {
  it("is used when it arrives", async () => {
    await expect(loadOrFallback(async () => "editor", "stand-in", 0)).resolves.toBe("editor");
  });

  it("is tried once more after a dropped connection", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("ChunkLoadError")).mockResolvedValueOnce("editor");
    await expect(loadOrFallback(load, "stand-in", 0)).resolves.toBe("editor");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("gives the stand-in when it can't be fetched, and never rejects", async () => {
    const load = vi.fn().mockRejectedValue(new Error("ChunkLoadError"));
    await expect(loadOrFallback(load, "stand-in", 0)).resolves.toBe("stand-in");
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("the parts that load late", () => {
  it("all go through lazyWindow, none through plain next/dynamic", () => {
    const editor = read("src/components/communications/templates/builder/rich-text-editor-lazy.tsx");
    expect(editor).toContain("lazyWindow(() => load().then((loaded) => loaded.RichTextEditor), { loading: EditorPlaceholder, failed: EditorUnavailable })");
    expect(editor).not.toContain("next/dynamic");
    const drilldown = read("src/components/reports/drilldown.tsx");
    expect(drilldown).toContain('lazyWindow(() => import("./drilldown-dialog")');
    expect(drilldown).not.toContain("next/dynamic");
    // The drill-down shows "Loading…" at once: it doesn't pass `loading: null`.
    expect(drilldown).not.toContain("loading: null");
  });

  it("draws the stand-in beside the message that offers a reload", () => {
    const source = read("src/components/common/lazy-window.tsx");
    expect(source).toContain("<LoadFailed><InPlace /></LoadFailed>");
    expect(source).toContain('action: { label: "Reload", onClick: () => window.location.reload() }');
    expect(source).toContain("loadOrFallback(load, Failed)");
  });
});
