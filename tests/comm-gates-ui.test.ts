import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EmergencyStopPanel, TenantGatesTable, gateErrorText, type EmergencyStop, type TenantGates } from "@/components/communications/gates/platform-gates-console";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// Communications P2 WP-A: the Super Admin controls render the stop state and every workspace's
// feature states (off by default, trial ended, not built) with a labelled Change button per row.
const stop = (over: Partial<EmergencyStop> = {}): EmergencyStop => ({ active: false, reason: null, startedAt: null, startedByEmail: null, liftedAt: null, liftedByEmail: null, liftReason: null, version: 0, updatedAt: null, ...over });
const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element);

describe("emergency stop panel", () => {
  it("running: offers the destructive stop", () => {
    const html = render(createElement(EmergencyStopPanel, { stop: stop(), onChanged: async () => undefined }));
    expect(html).toContain('data-emergency-stop="inactive"');
    expect(html).toContain("Running");
    expect(html).toContain("Stop all workspace communications");
    expect(html).toContain("Platform sign-in and security email is never affected.");
  });
  it("stopped: shows who, when and why, and offers resume", () => {
    const html = render(createElement(EmergencyStopPanel, { stop: stop({ active: true, reason: "SES incident", startedAt: "2026-12-13T10:00:00Z", startedByEmail: "ops@example.com", version: 1 }), onChanged: async () => undefined }));
    expect(html).toContain('data-emergency-stop="active"');
    expect(html).toContain("Stopped");
    expect(html).toContain("ops@example.com");
    expect(html).toContain("SES incident");
    expect(html).toContain("Resume workspace communications");
  });
});

describe("workspace features table", () => {
  it("shows each feature state and a labelled Change button", () => {
    const tenants: TenantGates[] = [{
      tenantId: "t-1", tenantName: "Acme", tenantStatus: "ACTIVE",
      features: {
        COMMUNICATIONS_EMAIL: { state: "TRIAL_EXPIRED", status: "TRIAL", trialEndsAt: "2026-12-01T00:00:00Z", reason: null, updatedAt: null },
        COMMUNICATIONS_EMAIL_CAMPAIGNS: { state: "UNAVAILABLE", status: null, trialEndsAt: null, reason: null, updatedAt: null },
      },
    }];
    const html = render(createElement(TenantGatesTable, { tenants, onEdit: () => undefined }));
    expect(html).toContain("Trial ended");
    expect(html).toContain("Not built");
    expect(html).toContain(">Off<"); // a feature with no row
    expect(html).toContain('aria-label="Change Communications features for Acme"');
    expect(html).toContain('data-tenant-row="t-1"');
  });
  it("maps codes to text, and shows the dependency explanation as given", () => {
    expect(gateErrorText({ body: { code: "CONFIRMATION_MISMATCH" } })).toBe("The confirmation text didn't match.");
    expect(gateErrorText({ body: { code: "MODULE_DEPENDENCY", message: "Bulk email requires Email through Unnatify." } })).toBe("Bulk email requires Email through Unnatify.");
    expect(gateErrorText(new Error("x"))).toBe("Something went wrong. Try again.");
  });
});
