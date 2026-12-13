import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CallUpdatesTab } from "@/app/dashboard/settings/integrations/phone-system/call-updates-tab";
import { CustomRequestEditor } from "@/app/dashboard/settings/integrations/phone-system/custom-request-editor";
import { HeadersEditor } from "@/app/dashboard/settings/integrations/phone-system/headers-editor";
import { FieldMappingEditor, StatusMappingEditor } from "@/app/dashboard/settings/integrations/phone-system/call-update-mapping-editors";
import {
  addStatusMapping, duplicateFieldNames, effectiveRequestType, HEADER_MASK, insertAtCursor, isHeaderKept, isInsertableToken, maskedHeaderValue, methodPatch,
  removeHeaderRow, resetStatusMappings, restoreHeaderValue, samplePayloadData, setFieldName, setHeaderKey, setHeaderValue, statusRowProblems,
} from "@/app/dashboard/settings/integrations/phone-system/custom-connector-helpers";
import type { PhoneSystemTabProps } from "@/app/dashboard/settings/integrations/phone-system/tab-props";
import { draftFromServer, draftToPayload } from "@/app/dashboard/settings/integrations/phone-system/telephony-draft";
import { DEFAULT_CALL_STATUS_MAPPINGS, DEFAULT_CALL_UPDATE_FIELD_MAP } from "@/lib/telephony-config";

const SECRET = "Bearer sk-live-very-secret-123";
const server = {
  isActive: true,
  callUpdateUrl: "https://crm.example.com/api/integrations/telephony/webhook/u/s/t",
  routingLookupUrl: "https://crm.example.com/api/integrations/telephony/routing/u/s/t",
  config: {
    provider: "custom", clickToCallUrl: "https://api.dialler.example/c2c", clickToCallMethod: "POST", clickToCallRequestType: "JSON",
    clickToCallHeaders: [{ key: "Authorization", value: SECRET }, { key: "X-Account", value: "acct-9" }],
    callDispositionEnabled: true, callDispositionUrl: "https://api.dialler.example/outcome",
    callDispositionHeaders: [{ key: "X-Push-Key", value: "push-secret-456" }],
    hasConnectorApiKey: true, webhookSecret: "whsec_abc",
  },
};
const noop = () => {};

describe("header masking", () => {
  const draft = draftFromServer(server);
  const baseline = draft.clickToCallHeaders;

  it("treats unchanged saved rows as kept and shows only the mask", () => {
    expect(draft.clickToCallHeaders.every((row) => isHeaderKept(row, baseline))).toBe(true);
    expect(maskedHeaderValue(baseline[0], baseline)).toBe(HEADER_MASK);
    const out = renderToStaticMarkup(createElement(HeadersEditor, { label: "Headers", rows: baseline, baseline, onChange: noop }));
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain("acct-9");
    expect(out).toContain(HEADER_MASK);
    expect(out).toContain("Replace");
    expect(out).toContain('aria-label="Header name, row 1"');
  });

  it("sends kept values back unchanged on save", () => {
    const payload = draftToPayload(draft) as { clickToCallHeaders: unknown; callDispositionHeaders: unknown };
    expect(payload.clickToCallHeaders).toEqual(server.config.clickToCallHeaders);
    expect(payload.callDispositionHeaders).toEqual(server.config.callDispositionHeaders);
    // A second load of what was sent gives the same rows, so repeated saves never drift.
    const again = draftFromServer({ ...server, config: { ...server.config, clickToCallHeaders: payload.clickToCallHeaders } });
    expect(again.clickToCallHeaders).toEqual(baseline);
  });

  it("changes only the replaced row, and Keep saved restores it", () => {
    const replaced = setHeaderValue(baseline, 0, "");
    expect(isHeaderKept(replaced[0], baseline)).toBe(false);
    expect(replaced[1]).toEqual(baseline[1]);
    const typed = setHeaderValue(baseline, 0, "Bearer new");
    expect(typed[0].value).toBe("Bearer new");
    expect(restoreHeaderValue(typed, 0, baseline)).toEqual(baseline);
    const out = renderToStaticMarkup(createElement(HeadersEditor, { label: "Headers", rows: typed, baseline, onChange: noop }));
    expect(out).toContain('type="password"');
    expect(out).toContain("Keep saved");
  });

  it("keeps surviving rows intact when another row is removed or renamed", () => {
    expect(removeHeaderRow(baseline, 0)).toEqual([baseline[1]]);
    expect(isHeaderKept(removeHeaderRow(baseline, 0)[0], baseline)).toBe(true);
    expect(isHeaderKept(setHeaderKey(baseline, 1, "X-Other")[1], baseline)).toBe(false);
  });

  it("never leaves the API key or saved header values in the editor markup", () => {
    const out = renderToStaticMarkup(createElement(CustomRequestEditor, { draft, onChange: noop }));
    for (const secret of [SECRET, "acct-9", "push-secret-456"]) expect(out).not.toContain(secret);
    expect(out).toContain("Saved. Leave blank to keep it.");
    expect(out).toContain("Provider call id path");
    expect(out).toContain("After the call: send the outcome");
  });
});

describe("request type rules", () => {
  it("locks the request type to a query string for GET", () => {
    expect(effectiveRequestType("GET", "JSON")).toBe("QUERY");
    expect(effectiveRequestType("POST", "FORM")).toBe("FORM");
    expect(methodPatch("GET", "JSON")).toEqual({ method: "GET", requestType: "QUERY" });
    const get = renderToStaticMarkup(createElement(CustomRequestEditor, { draft: { ...draftFromServer(server), clickToCallMethod: "GET" }, onChange: noop }));
    expect(get).toContain("A GET request has no body, so the fields go in the query string.");
    expect(get).toMatch(/<button[^>]*role="combobox"[^>]*disabled=""/);
  });
});

describe("token insertion", () => {
  it("inserts at the cursor, over a selection, or at the end", () => {
    expect(insertAtCursor("ab", "{{x}}", 1, 1)).toEqual({ text: "a{{x}}b", cursor: 6 });
    expect(insertAtCursor("abcd", "X", 1, 3)).toEqual({ text: "aXd", cursor: 2 });
    expect(insertAtCursor("ab", "X", null, null)).toEqual({ text: "abX", cursor: 3 });
  });
  it("does not offer the custom-field pattern for insertion", () => {
    expect(isInsertableToken("{{lead.phone.national}}")).toBe(true);
    expect(isInsertableToken("{{lead.<field key>}} / {{opportunity.<field key>}}")).toBe(false);
  });
});

describe("field mapping", () => {
  it("edits one field and flags names two fields share, ignoring case", () => {
    const map = setFieldName(DEFAULT_CALL_UPDATE_FIELD_MAP, "providerCallId", "callid");
    expect(map.providerCallId).toBe("callid");
    expect(duplicateFieldNames(map).size).toBe(0);
    const same = setFieldName(setFieldName(map, "from", "Num"), "to", "num");
    expect([...duplicateFieldNames(same)].sort()).toEqual(["from", "to"]);
    // A blank name reads the default, which can also collide.
    expect(duplicateFieldNames(setFieldName(map, "status", "direction")).has("direction")).toBe(true);
    expect(duplicateFieldNames(setFieldName(map, "from", "")).size).toBe(0);
  });
  it("labels every field input", () => {
    const out = renderToStaticMarkup(createElement(FieldMappingEditor, { map: DEFAULT_CALL_UPDATE_FIELD_MAP, onChange: noop }));
    expect(out).toContain("Provider call id");
    expect(out).toContain('for="call-update-field-recordingUrl"');
    expect(out).toContain('placeholder="callId"');
  });
});

describe("status mapping", () => {
  it("adds a row, resets to the standard list, and warns on a repeated word ignoring case", () => {
    const rows = addStatusMapping(DEFAULT_CALL_STATUS_MAPPINGS);
    expect(rows).toHaveLength(DEFAULT_CALL_STATUS_MAPPINGS.length + 1);
    expect(resetStatusMappings()).toEqual(DEFAULT_CALL_STATUS_MAPPINGS);
    const dupes = statusRowProblems([{ provider: "NoAnswer", crm: "no-answer" }, { provider: "busy", crm: "busy" }, { provider: " noanswer ", crm: "missed" }]);
    expect([...dupes.keys()]).toEqual([2]);
    expect(dupes.get(2)).toContain("row 1");
  });
  it("renders labelled rows with Add status and Reset", () => {
    const out = renderToStaticMarkup(createElement(StatusMappingEditor, { rows: [{ provider: "noanswer", crm: "no-answer" }], onChange: noop }));
    expect(out).toContain('aria-label="Dialler word, row 1"');
    expect(out).toContain("Add status");
    expect(out).toContain("Reset to the standard list");
    expect(out).toContain("Matched without regard to case");
  });
});

describe("samples and the tab", () => {
  it("passes a route sample to the shared sample block with its content type", () => {
    const data = samplePayloadData({ id: "secret-json", title: "t", method: "POST", contentType: "application/json", body: "{}", url: "https://x/y", curl: "curl x" });
    expect(data).toEqual({ method: "POST", url: "https://x/y", headers: { "Content-Type": "application/json" }, body: "{}", curl: "curl x" });
    expect(samplePayloadData({ id: "secret-get", title: "t", method: "GET", contentType: null, body: null, url: "u", curl: "c" }).headers).toEqual({});
  });

  const tabProps = (draft = draftFromServer(server)): PhoneSystemTabProps => ({
    draft, onChange: noop, providerKind: "custom", savedDraft: draft, hasUnsavedChanges: false, tenantId: "tenant-1",
    settings: { copyToClipboard: noop, handleRotateCallUpdateUrl: noop, handleRotateTelephonySecret: noop, rotatingTelephonySecret: false, showTelephonySecret: false, setShowTelephonySecret: noop } as never,
  });

  it("shows the secret URL, mapping editors and the signed-secret block, with the secret hidden", () => {
    const out = renderToStaticMarkup(createElement(CallUpdatesTab, tabProps()));
    expect(out).toContain("https://crm.example.com/api/integrations/telephony/webhook/u/s/t");
    expect(out).toContain("Inbound routing lookup URL");
    expect(out).toContain("https://crm.example.com/api/integrations/telephony/routing/u/s/t");
    expect(out).toContain("Get a new URL");
    expect(out).toContain("Field names");
    expect(out).toContain("Status words");
    expect(out).toContain("Signed JSON endpoint (advanced)");
    expect(out).toContain("Rotate secret");
    expect(out).toMatch(/<input[^>]*id="phone-webhook-signing-secret"[^>]*type="password"|<input[^>]*type="password"[^>]*id="phone-webhook-signing-secret"/);
  });
  it("asks the admin to save first when there is no URL yet", () => {
    const out = renderToStaticMarkup(createElement(CallUpdatesTab, tabProps({ ...draftFromServer(server), callUpdateUrl: null, routingLookupUrl: null })));
    expect(out).toContain("Save the phone system once");
    expect(out).not.toContain("/routing/u/");
    expect(out).not.toContain("Get a new URL");
  });
});
