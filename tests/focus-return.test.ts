import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { focusReturnTargets, returnFocus } from "@/components/common/focus-return";

// Review 24 Dec 2026: after Create › Task › Add task the keyboard focus was on <body>: the window was
// opened by a menu item, which no longer exists when the window closes. It now goes to the menu's button.
const element = (connected = true) => ({ isConnected: connected, focus: vi.fn() });

describe("where the focus goes when a window closes", () => {
  it("is the control that opened it", () => {
    const button = element();
    const targets = focusReturnTargets(button, () => null);
    expect(returnFocus(targets)).toBe(true);
    expect(button.focus).toHaveBeenCalledTimes(1);
  });

  it("is the menu's button when a menu item opened it and the item is gone", () => {
    const menuButton = element();
    const byId = vi.fn((id: string) => (id === "radix-trigger-1" ? menuButton : null));
    const item = { ...element(), closest: (selector: string) => (selector === '[role="menu"]' ? { getAttribute: (name: string) => (name === "aria-labelledby" ? "radix-trigger-1" : null) } : null) };
    const targets = focusReturnTargets(item, byId);
    // The menu closes: its item leaves the page.
    item.isConnected = false;
    expect(returnFocus(targets)).toBe(true);
    expect(item.focus).not.toHaveBeenCalled();
    expect(menuButton.focus).toHaveBeenCalledTimes(1);
  });

  it("stays with the item's own control while it is still on the page", () => {
    const menuButton = element();
    const item = { ...element(), closest: () => ({ getAttribute: () => "t" }) };
    expect(returnFocus(focusReturnTargets(item, () => menuButton))).toBe(true);
    expect(item.focus).toHaveBeenCalledTimes(1);
    expect(menuButton.focus).not.toHaveBeenCalled();
  });

  it("is left to the window's own default when nothing that opened it is left", () => {
    expect(returnFocus(focusReturnTargets(element(false), () => null))).toBe(false);
    expect(returnFocus(focusReturnTargets(null, () => null))).toBe(false);
  });

  it("is what the app's window and side panel do", () => {
    for (const path of ["src/components/common/standard-dialog.tsx", "src/components/common/standard-sheet.tsx"]) {
      const source = readFileSync(path, "utf8");
      expect(source).toContain("openers.current = currentFocusReturnTargets();");
      expect(source).toContain("if (returnFocus(openers.current)) event.preventDefault();");
    }
  });
});
