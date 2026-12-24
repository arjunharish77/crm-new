import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));
const auth = vi.hoisted(() => ({ user: null as any }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: auth.user }) }));

import { callLogNotes } from "@/app/dashboard/settings/integrations/phone-system/call-log-notes";
import { RecentCallsCard } from "@/app/dashboard/settings/integrations/phone-system/recent-calls";

describe("callLogNotes", () => {
  it("names the outcome push state for sent, failed and queued pushes", () => {
    expect(callLogNotes({ dispositionPush: { status: "SENT", attempts: 1 } }).outcomePush).toEqual({ label: "Outcome sent", tone: "success" });
    expect(callLogNotes({ dispositionPush: { status: "FAILED", attempts: 5 } }).outcomePush).toEqual({ label: "Outcome not sent", tone: "danger" });
    expect(callLogNotes({ dispositionPush: { status: "QUEUED", attempts: 0 } }).outcomePush).toEqual({ label: "Sending outcome", tone: "info" });
  });
  it("shows nothing for calls with no push, an unknown push state or no metadata", () => {
    expect(callLogNotes({ source: "custom" })).toEqual({ outcomePush: null, unmappedStatus: null });
    expect(callLogNotes({ dispositionPush: { status: "SOMETHING" } }).outcomePush).toBeNull();
    expect(callLogNotes(null)).toEqual({ outcomePush: null, unmappedStatus: null });
    expect(callLogNotes("not an object")).toEqual({ outcomePush: null, unmappedStatus: null });
  });
  it("reads the status word the status table did not know, and ignores a cleared one", () => {
    expect(callLogNotes({ unmappedStatus: "PARKED" }).unmappedStatus).toBe("PARKED");
    expect(callLogNotes({ unmappedStatus: null, rawStatus: "ANSWER" }).unmappedStatus).toBeNull();
    expect(callLogNotes({ unmappedStatus: "  " }).unmappedStatus).toBeNull();
  });
});

describe("RecentCallsCard", () => {
  const call = (id: string, metadata: unknown) => ({ id, provider: "custom", direction: "OUTBOUND", status: "completed", startedAt: "2026-12-01T10:00:00.000Z", metadata });
  it("adds the outcome badge and the unmapped status word under the call status", () => {
    const out = renderToStaticMarkup(createElement(RecentCallsCard, { callLogs: [call("c1", { dispositionPush: { status: "FAILED" }, unmappedStatus: "PARKED" }), call("c2", { dispositionPush: { status: "SENT" } }), call("c3", null)] }));
    expect(out).toContain("Outcome not sent");
    expect(out).toContain("Outcome sent");
    expect(out).toContain("Unmapped status: PARKED");
    expect(out.match(/Unmapped status/g)).toHaveLength(1);
  });
  it("offers the file only to people whose template allows exporting leads", () => {
    const page = () => renderToStaticMarkup(createElement(RecentCallsCard, { callLogs: [call("c1", null)] }));
    const person = (exports: boolean) => ({ role: { permissions: { modules: { leads: "full" } } }, permissionTemplates: [{ permissions: { actions: { lead: { view: true, export: exports } } } }] });
    auth.user = person(true);
    expect(page()).toContain("Export all calls");
    auth.user = person(false);
    expect(page()).not.toContain("Export all calls");
    auth.user = null;
  });
  it("says so when there are no calls", () => {
    expect(renderToStaticMarkup(createElement(RecentCallsCard, { callLogs: [] }))).toContain("No call logs yet.");
  });
});
