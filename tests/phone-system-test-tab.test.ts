import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TestTab } from "@/app/dashboard/settings/integrations/phone-system/test-tab";
import { draftFromServer } from "@/app/dashboard/settings/integrations/phone-system/telephony-draft";
import {
  addStatusMapping, blockReasonMessage, confirmCallRequest, describeMatch, describeRouteError, describeTestCall, describeUnmapped, formatRequestText,
  previewRequestBody, sampleToSimulatorInput, simulateRequestBody, testCallBody, testCallDisabledReason,
} from "@/app/dashboard/settings/integrations/phone-system/test-tab-helpers";

const draft = { ...draftFromServer({ config: { provider: "custom", clickToCallUrl: "https://x.example.com/call" } }), providerKind: "custom" as const };

describe("request shaping", () => {
  it("preview sends the draft as config and omits a blank lead", () => {
    const body = previewRequestBody(draft, " 9876543210 ", " ");
    expect(body.phoneNumber).toBe("9876543210");
    expect(body).not.toHaveProperty("leadId");
    expect((body.config as Record<string, unknown>).clickToCallUrl).toBe("https://x.example.com/call");
    expect(previewRequestBody(draft, "1", "L1").leadId).toBe("L1");
  });
  it("test call always carries confirm: true and no draft", () => {
    const body = testCallBody("9876543210", "");
    expect(body).toEqual({ phoneNumber: "9876543210", confirm: true });
  });
  it("simulate sends the three draft maps and no apply option", () => {
    const body = simulateRequestBody(draft, "{}", "json");
    expect(Object.keys(body.config).sort()).toEqual(["callStatusMappings", "callUpdateFieldMap", "userAgentMappings"]);
    expect(body).not.toHaveProperty("apply");
  });
});

describe("test call wording", () => {
  it("is disabled with unsaved changes or no number", () => {
    expect(testCallDisabledReason(true, "1")).toMatch(/Save your changes first/);
    expect(testCallDisabledReason(false, " ")).toMatch(/Enter a phone number/);
    expect(testCallDisabledReason(false, "1")).toBeNull();
  });
  it("confirm text names the number and says it really dials", () => {
    expect(confirmCallRequest("9876543210").description).toContain("This will really dial 9876543210");
  });
  it("explains blocked reasons in plain language", () => {
    expect(blockReasonMessage("QUIET_HOURS")).toMatch(/quiet hours/);
    expect(blockReasonMessage("SUPPRESSED")).toMatch(/do-not-call/);
    expect(blockReasonMessage("OPTED_OUT")).toMatch(/opted out/);
    expect(describeTestCall({ blocked: true, blockReason: "QUIET_HOURS" }).tone).toBe("warning");
    expect(describeTestCall({ success: true, executed: true }).tone).toBe("success");
    expect(describeTestCall({ success: false, executed: true }).tone).toBe("error");
  });
  it("words the rate limit and permission errors", () => {
    expect(describeRouteError({ status: 429 })).toMatch(/5 a minute/);
    expect(describeRouteError({ status: 403 })).toMatch(/admins/);
    expect(describeRouteError({ status: 400, originalMessage: "Phone number is not readable" }, "preview")).toBe("Phone number is not readable");
    expect(describeRouteError({ status: 500 }, "simulation")).toMatch(/simulation failed/);
  });
});

describe("preview and simulator formatting", () => {
  it("formats a request with pretty JSON", () => {
    const text = formatRequestText({ url: "https://a/b", method: "POST", headers: { "X-Key": "••••••" }, body: '{"a":1}' });
    expect(text).toBe('POST https://a/b\nX-Key: ••••••\n\n{\n  "a": 1\n}');
  });
  it("turns samples into simulator input", () => {
    expect(sampleToSimulatorInput({ id: "a", title: "", method: "GET", contentType: null, body: null, url: "https://a/b?x=1&y=2", curl: "" })).toEqual({ contentType: "query", payload: "x=1&y=2" });
    expect(sampleToSimulatorInput({ id: "b", title: "", method: "POST", contentType: "application/x-www-form-urlencoded", body: "x=1", url: "", curl: "" })).toEqual({ contentType: "form", payload: "x=1" });
    expect(sampleToSimulatorInput({ id: "c", title: "", method: "POST", contentType: "application/json", body: '{"x":1}', url: "", curl: "" }).contentType).toBe("json");
  });
  it("describes the match and an unmapped status", () => {
    expect(describeMatch({ matchedBy: "new", callLogId: null, currentStatus: null })).toMatch(/new call/);
    expect(describeMatch({ matchedBy: "crm-call-id", callLogId: "c1", currentStatus: "ringing" })).toContain('"ringing"');
    expect(describeUnmapped("CUSTOMER_BUSY")).toContain("CUSTOMER_BUSY");
    expect(describeUnmapped(null)).toBeNull();
  });
  it("adds a status mapping once, lower-cased", () => {
    const rows = addStatusMapping([], "CUSTOMER_BUSY", "busy");
    expect(rows).toEqual([{ provider: "customer_busy", crm: "busy" }]);
    expect(addStatusMapping(rows, "customer_busy", "failed")).toBe(rows);
    expect(addStatusMapping(rows, " ", "failed")).toBe(rows);
  });
});

describe("TestTab markup", () => {
  const props = (kind: "custom" | "plivo", unsaved = false) => ({ draft, onChange: () => {}, providerKind: kind, savedDraft: draft, hasUnsavedChanges: unsaved, tenantId: "t", settings: {} as never });
  it("shows preview, test call and, for custom, the simulator with no record option", () => {
    const out = renderToStaticMarkup(createElement(TestTab, props("custom")));
    expect(out).toContain('data-slot="phone-tab-test"');
    for (const text of ["Preview the request", "Place a test call", "Try a call update"]) expect(out).toContain(text);
    expect(out).not.toMatch(/Also record/i);
  });
  it("hides the simulator for Plivo and disables the call when unsaved", () => {
    const out = renderToStaticMarkup(createElement(TestTab, props("plivo", true)));
    expect(out).not.toContain("Try a call update");
    expect(out).toContain("Save your changes first");
  });
});
