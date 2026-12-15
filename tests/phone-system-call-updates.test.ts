import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CallUpdatesTab } from "@/app/dashboard/settings/integrations/phone-system/call-updates-tab";
import { CustomRequestEditor } from "@/app/dashboard/settings/integrations/phone-system/custom-request-editor";
import { HeadersEditor } from "@/app/dashboard/settings/integrations/phone-system/headers-editor";
import { FieldMappingEditor, StatusMappingEditor } from "@/app/dashboard/settings/integrations/phone-system/call-update-mapping-editors";
import {
  addStatusMapping, canRestoreHeader, duplicateFieldNames, effectiveRequestType, HEADER_MASK, insertAtCursor, isHeaderKept, isInsertableToken, maskedHeaderValue, methodPatch,
  removeHeaderRow, resetStatusMappings, restoreHeaderValue, samplePayloadData, setFieldName, setHeaderKey, setHeaderValue, statusRowProblems,
} from "@/app/dashboard/settings/integrations/phone-system/custom-connector-helpers";
import type { PhoneSystemTabProps } from "@/app/dashboard/settings/integrations/phone-system/tab-props";
import { draftFromServer, draftToPayload, validateTelephonyDraft } from "@/app/dashboard/settings/integrations/phone-system/telephony-draft";
import { DEFAULT_CALL_STATUS_MAPPINGS, DEFAULT_CALL_UPDATE_FIELD_MAP, TELEPHONY_SECRET_KEPT } from "@/lib/telephony-config";

const SECRET = "Bearer sk-live-very-secret-123";
// What GET /api/integrations/telephony sends since G5 Q4: header names with the kept marker, and
// the signing secret only as { configured, lastChangedAt }.
const server = {
  isActive: true,
  // Masked by the server since G5 review fix 7: the token never reaches the browser.
  callUpdateUrl: "https://crm.example.com/api/integrations/telephony/webhook/u/s/********",
  routingLookupUrl: "https://crm.example.com/api/integrations/telephony/routing/u/s/********",
  callUpdateToken: { configured: true },
  config: {
    provider: "custom", clickToCallUrl: "https://api.dialler.example/c2c", clickToCallMethod: "POST", clickToCallRequestType: "JSON",
    clickToCallHeaders: [{ key: "Authorization", value: TELEPHONY_SECRET_KEPT, configured: true }, { key: "X-Account", value: TELEPHONY_SECRET_KEPT, configured: true }],
    callDispositionEnabled: true, callDispositionUrl: "https://api.dialler.example/outcome",
    callDispositionHeaders: [{ key: "X-Push-Key", value: TELEPHONY_SECRET_KEPT, configured: true }],
    hasConnectorApiKey: true,
    webhookSecret: { configured: true, lastChangedAt: "2026-12-01T10:00:00.000Z" },
    previousWebhookSecret: { configured: false, expiresAt: null },
  },
};
const noop = () => {};

describe("header masking (write-only values, G5 Q4)", () => {
  const draft = draftFromServer(server);
  const rows = draft.clickToCallHeaders;

  it("holds saved rows as the kept marker and shows only the mask", () => {
    expect(rows).toEqual([{ key: "Authorization", value: TELEPHONY_SECRET_KEPT, savedKey: "Authorization" }, { key: "X-Account", value: TELEPHONY_SECRET_KEPT, savedKey: "X-Account" }]);
    expect(rows.every((row) => isHeaderKept(row))).toBe(true);
    expect(maskedHeaderValue(rows[0])).toBe(HEADER_MASK);
    const out = renderToStaticMarkup(createElement(HeadersEditor, { label: "Headers", rows, onChange: noop }));
    expect(out).toContain(HEADER_MASK);
    expect(out).not.toContain(TELEPHONY_SECRET_KEPT);
    expect(out).toContain("Replace");
    expect(out).toContain('aria-label="Header name, row 1"');
  });

  it("even a real value from an older server answer never reaches the form, and is kept", () => {
    const old = draftFromServer({ ...server, config: { ...server.config, clickToCallHeaders: [{ key: "Authorization", value: SECRET }, { key: "X-Empty", value: "" }] } });
    expect(JSON.stringify(old)).not.toContain(SECRET);
    expect(old.clickToCallHeaders).toEqual([{ key: "Authorization", value: TELEPHONY_SECRET_KEPT, savedKey: "Authorization" }, { key: "X-Empty", value: "" }]);
  });

  it("sends kept rows back as the marker with the saved name, so the server keeps them", () => {
    const payload = draftToPayload(draft) as { clickToCallHeaders: unknown; callDispositionHeaders: unknown };
    expect(payload.clickToCallHeaders).toEqual([{ key: "Authorization", value: TELEPHONY_SECRET_KEPT, savedKey: "Authorization" }, { key: "X-Account", value: TELEPHONY_SECRET_KEPT, savedKey: "X-Account" }]);
    expect(payload.callDispositionHeaders).toEqual([{ key: "X-Push-Key", value: TELEPHONY_SECRET_KEPT, savedKey: "X-Push-Key" }]);
  });

  it("changes only the replaced row, and Keep saved restores it", () => {
    const replaced = setHeaderValue(rows, 0, "");
    expect(isHeaderKept(replaced[0])).toBe(false);
    expect(replaced[1]).toEqual(rows[1]);
    const typed = setHeaderValue(rows, 0, "Bearer new");
    expect(typed[0].value).toBe("Bearer new");
    expect(canRestoreHeader(typed, 0)).toBe(true);
    expect(restoreHeaderValue(typed, 0)).toEqual(rows);
    expect((draftToPayload({ ...draft, clickToCallHeaders: typed }) as { clickToCallHeaders: unknown }).clickToCallHeaders).toEqual([{ key: "Authorization", value: "Bearer new" }, { key: "X-Account", value: TELEPHONY_SECRET_KEPT, savedKey: "X-Account" }]);
    const out = renderToStaticMarkup(createElement(HeadersEditor, { label: "Headers", rows: typed, onChange: noop }));
    expect(out).toContain('type="password"');
    expect(out).toContain("Keep saved");
  });

  it("keeps surviving rows intact when another row is removed, and a renamed row keeps its saved value", () => {
    expect(removeHeaderRow(rows, 0)).toEqual([rows[1]]);
    expect(isHeaderKept(removeHeaderRow(rows, 0)[0])).toBe(true);
    const renamed = setHeaderKey(rows, 1, "X-Other");
    expect(isHeaderKept(renamed[1])).toBe(true);
    expect((draftToPayload({ ...draft, clickToCallHeaders: renamed }) as { clickToCallHeaders: unknown[] }).clickToCallHeaders[1]).toEqual({ key: "X-Other", value: TELEPHONY_SECRET_KEPT, savedKey: "X-Account" });
    // A new row never has anything to restore.
    expect(canRestoreHeader([{ key: "New", value: "x" }], 0)).toBe(false);
  });

  it("refuses the marker typed as a real value in a new row", () => {
    const problems = validateTelephonyDraft({ ...draft, clickToCallHeaders: [...rows, { key: "X-New", value: TELEPHONY_SECRET_KEPT }] });
    expect(problems.join(" ")).toContain("Click-to-call header, row 3");
    expect(validateTelephonyDraft(draft).join(" ")).not.toContain("header, row");
  });

  it("never leaves the API key or saved header values in the editor markup", () => {
    const out = renderToStaticMarkup(createElement(CustomRequestEditor, { draft, onChange: noop }));
    expect(out).not.toContain(TELEPHONY_SECRET_KEPT);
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
    settings: { copyToClipboard: noop, handleRotateCallUpdateUrl: async () => null, handleRevealCallUpdateUrls: async () => null, handleRotateTelephonySecret: async () => null, handleRevealTelephonySecret: async () => null, rotatingTelephonySecret: false } as never,
  });

  it("shows the secret URL, mapping editors and the signed-secret block, with no secret in the page", () => {
    const out = renderToStaticMarkup(createElement(CallUpdatesTab, tabProps()));
    expect(out).toContain("https://crm.example.com/api/integrations/telephony/webhook/u/s/********");
    expect(out).toContain('aria-label="call-update URL (private token hidden)"');
    expect(out).toContain('aria-label="routing lookup URL (private token hidden)"');
    expect(out).toContain("Reveal is for admins only and is recorded in the audit log.");
    expect(out).toContain("They show YOUR_TOKEN in place of your private token");
    // No copy button for a masked URL: copying it would be useless.
    expect(out).not.toContain("Hide call-update URL");
    expect(out).toContain("Inbound routing lookup URL");
    expect(out).toContain("https://crm.example.com/api/integrations/telephony/routing/u/s/********");
    expect(out).toContain("Get a new URL");
    expect(out).toContain("Field names");
    expect(out).toContain("Status words");
    expect(out).toContain("Signed JSON endpoint (advanced)");
    expect(out).toContain("Rotate secret");
    expect(out).toContain(">Reveal<");
    expect(out).toContain("Last changed");
    expect(out).toContain("Reveal is for admins only and is recorded in the audit log.");
    expect(out).toMatch(/<input[^>]*id="phone-webhook-signing-secret"[^>]*type="password"|<input[^>]*type="password"[^>]*id="phone-webhook-signing-secret"/);
    // The masked box holds bullets, never a secret or the kept marker.
    expect(out).toMatch(new RegExp(`id="phone-webhook-signing-secret"[^>]*value="${HEADER_MASK}"|value="${HEADER_MASK}"[^>]*id="phone-webhook-signing-secret"`));
    // The marker appears only as the masked token at the end of the two private URLs.
    expect(out.split(TELEPHONY_SECRET_KEPT).length - 1).toBe(out.split("/u/s/********").length - 1);
    expect(out).not.toContain("Copy signing secret");
  });
  it("offers Create secret, not Reveal, when there is no secret yet", () => {
    const out = renderToStaticMarkup(createElement(CallUpdatesTab, tabProps(draftFromServer({ ...server, config: { ...server.config, webhookSecret: { configured: false, lastChangedAt: null } } }))));
    expect(out).toContain("Create secret");
    expect(out).toContain("No secret created yet.");
    expect(out).not.toContain("Webhook signing secret (saved, hidden)");
  });
  it("asks the admin to save first when there is no URL yet", () => {
    const out = renderToStaticMarkup(createElement(CallUpdatesTab, tabProps({ ...draftFromServer(server), callUpdateUrl: null, routingLookupUrl: null })));
    expect(out).toContain("Save the phone system once");
    expect(out).not.toContain("/routing/u/");
    expect(out).not.toContain("Get a new URL");
  });
});
