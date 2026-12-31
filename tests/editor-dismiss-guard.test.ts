import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDismissGuard } from "@/hooks/use-editor-dismiss-guard";

// Review 24 Dec 2026 (blocker): the Disposition window is opened by ActiveCallProvider, which sat
// outside DialogsProvider. Its close guard had no dialog to ask through and answered "not yet" for
// ever, so a filled-in window could not be closed by Cancel, Escape, X or a click outside.

afterEach(() => { vi.unstubAllGlobals(); });

describe("the close guard of an editor", () => {
  it("lets a clean editor close and holds one that is saving", () => {
    expect(createDismissGuard(() => ({ dirty: false, pending: false }))(() => undefined)).toBe(true);
    expect(createDismissGuard(() => ({ dirty: true, pending: true }))(() => undefined)).toBe(false);
  });

  it("asks in the app's dialog, and closes through `retry` after Discard", async () => {
    let answer: (discard: boolean) => void = () => undefined;
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    const onDiscard = vi.fn();
    const guard = createDismissGuard(() => ({ dirty: true, pending: false, onDiscard, confirm }));
    let closed = false;
    const retry = () => { if (guard(retry)) closed = true; };
    retry();
    expect(closed).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    // A second Escape while the question is open doesn't ask twice.
    retry();
    expect(confirm).toHaveBeenCalledTimes(1);
    answer(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(closed).toBe(true);
  });

  it("stays open on Keep editing and can be asked again", async () => {
    const confirm = vi.fn(async () => false);
    const guard = createDismissGuard(() => ({ dirty: true, pending: false, confirm }));
    expect(guard(() => undefined)).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(guard(() => undefined)).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);
  });

  it("never traps the person where there is no app dialog: the browser's own question is used", () => {
    const onDiscard = vi.fn();
    const guard = createDismissGuard(() => ({ dirty: true, pending: false, onDiscard }));
    const browserConfirm = vi.fn(() => false);
    vi.stubGlobal("window", { confirm: browserConfirm });
    expect(guard(() => undefined)).toBe(false);
    expect(browserConfirm).toHaveBeenCalledWith("Discard your unsaved changes?");
    expect(onDiscard).not.toHaveBeenCalled();
    browserConfirm.mockReturnValue(true);
    expect(guard(() => undefined)).toBe(true);
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it("closes where nothing at all can ask", () => {
    vi.stubGlobal("window", {});
    expect(createDismissGuard(() => ({ dirty: true, pending: false }))(() => undefined)).toBe(true);
  });
});

describe("the root layout", () => {
  // The CRM's own part: the page of an agency before it has its own, without calls.
  const source = readFileSync("src/providers/app-providers.tsx", "utf8"), layout = source.slice(source.indexOf("<ColorThemeProvider>"));

  it("puts DialogsProvider above every provider that opens a window", () => {
    const dialogs = layout.indexOf("<DialogsProvider>");
    expect(dialogs).toBeGreaterThan(-1);
    for (const opener of ["<ActiveCallProvider>", "<InboundCallPopupGate>", "{children}"]) {
      expect(layout.indexOf(opener)).toBeGreaterThan(dialogs);
      expect(layout.indexOf(opener)).toBeLessThan(layout.indexOf("</DialogsProvider>"));
    }
  });
});
