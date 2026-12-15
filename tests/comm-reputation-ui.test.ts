import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ScopeControls, SendingStateBadge, SharedAccountNotice, reputationErrorText, type StateView } from "@/components/communications/reputation/platform-reputation-console";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// Communications P3 WP-3K: the Super Admin reputation view states the shared-account limit and the
// mode, shows the enforced and observe-only states, and offers only the actions that apply.
const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element);
const view = (over: Partial<StateView> = {}): StateView => ({
  scope: "TENANT", scopeKey: "TENANT", state: "NORMAL", observedState: "NORMAL", reasonCodes: [], stateChangedAt: null, evaluateFrom: null, lastEvaluatedAt: null,
  warmup: { stage: 1, streak: 0, lastDay: null, capOverride: null, dailyCap: 1000, warmupCap: 1000, shareCap: 15000, capSource: "WARMUP", usedLast24h: 120 }, version: 3, ...over,
});

describe("reputation console", () => {
  it("always states the shared SES account and the mode", () => {
    const observe = render(createElement(SharedAccountNotice, { mode: "OBSERVE" }));
    expect(observe).toContain("All workspaces share one Amazon SES account.");
    expect(observe).toContain("they do not isolate the account");
    expect(observe).toContain("Observe only");
    expect(render(createElement(SharedAccountNotice, { mode: "ENFORCE" }))).toContain("Enforcing");
  });

  it("shows the enforced state and what observe-only would do", () => {
    const html = render(createElement(SendingStateBadge, { state: "NORMAL", observed: "PAUSED" }));
    expect(html).toContain("Normal");
    expect(html).toContain("Would be: All email paused");
  });

  it("offers restore only when something is raised, and never pause twice", () => {
    const normal = render(createElement(ScopeControls, { label: "Whole workspace", view: view(), scope: "TENANT", onAction: async () => undefined }));
    expect(normal).not.toContain(">Restore<");
    expect(normal).toContain("Pause marketing");
    expect(normal).toContain("Daily marketing cap 1,000 (warm-up stage 1), used 120");
    const paused = render(createElement(ScopeControls, { label: "Whole workspace", view: view({ state: "PAUSED", observedState: "PAUSED", reasonCodes: ["BOUNCE_PAUSED_7D"] }), scope: "TENANT", onAction: async () => undefined }));
    expect(paused).toContain(">Restore<");
    expect(paused).not.toContain("Pause all email<");
    expect(paused).toContain("BOUNCE_PAUSED_7D");
  });

  it("maps codes to texts", () => {
    expect(reputationErrorText({ body: { code: "STATE_CHANGED" } })).toMatch(/Reload/);
    expect(reputationErrorText({ body: { code: "UNKNOWN" } })).toBe("Something went wrong. Try again.");
  });
});
