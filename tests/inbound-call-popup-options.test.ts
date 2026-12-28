import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InboundCallPopupActions } from "@/providers/inbound-call-popup-provider";
import { isCallToPopUp, readPopupOptions, shouldAutoDismiss } from "@/lib/telephony-popup";

// The repo has no DOM test environment, so the header buttons are rendered to static markup.
const html = (popup: Record<string, unknown>) =>
  renderToStaticMarkup(createElement(InboundCallPopupActions, { popup: readPopupOptions(popup), onDismiss: () => {} }));

describe("inbound call popup options", () => {
  it("shows the close button by default", () => {
    expect(html({})).toContain('aria-label="Dismiss incoming call"');
  });

  it("hides the close button when the workspace asks for it", () => {
    expect(html({ hideClose: true })).not.toContain('aria-label="Dismiss incoming call"');
  });

  it("links to the external popup in a new tab without leaking the opener", () => {
    const out = html({ externalUrl: "https://pop.example.com/?p=1", providerName: "Exotel" });
    expect(out).toContain("Open in Exotel");
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noopener noreferrer"');
    expect(out).toContain('href="https://pop.example.com/?p=1"');
  });

  it("never links to anything but https", () => {
    expect(html({ externalUrl: "javascript:alert(1)", providerName: "Exotel" })).not.toContain("Open in");
  });

  it("closes itself after the call ends only when there is no close button", () => {
    expect(shouldAutoDismiss({ hideClose: true }, { terminal: true })).toBe(true);
    expect(shouldAutoDismiss({ hideClose: true }, { terminal: false })).toBe(false);
    expect(shouldAutoDismiss({ hideClose: true }, null)).toBe(false);
    expect(shouldAutoDismiss({ hideClose: false }, { terminal: true })).toBe(false);
  });

  it("pops up only for an unread call of the last five minutes", () => {
    const now = Date.parse("2026-12-28T10:00:00Z");
    const call = (timestamp: string, more = {}) => isCallToPopUp({ data: { type: "INBOUND_CALL" }, timestamp, ...more }, now);
    expect(call("2026-12-28T09:59:40Z")).toBe(true);
    expect(call("2026-12-28T09:55:00Z")).toBe(true);
    expect(call("2026-12-28T09:54:59Z")).toBe(false);
    expect(call("2026-12-26T09:00:00Z")).toBe(false);
    expect(call("2026-12-28T09:59:40Z", { read: true })).toBe(false);
    expect(isCallToPopUp({ data: { type: "TASK_DUE" }, timestamp: "2026-12-28T09:59:40Z" }, now)).toBe(false);
  });
});
