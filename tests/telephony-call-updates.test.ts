import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), queryOneAsSystem: vi.fn() }));
const webhook = vi.hoisted(() => ({ recordTelephonyCallEvent: vi.fn() }));

vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/telephony-webhook", () => webhook);
vi.mock("@/lib/server/date-format", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/date-format")>()),
  getTenantTimeZone: async () => "Asia/Kolkata",
}));
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneCountry: async () => "IN" }));

import { DEFAULT_CALL_STATUS_MAPPINGS, DEFAULT_CALL_UPDATE_FIELD_MAP } from "@/lib/telephony-config";
import {
  ingestCallUpdate, ingestSignedCallUpdate, normalizeCallUpdate, parseCallUpdateRequest, readPayloadField,
  type NormalizedCallUpdate,
} from "@/lib/server/telephony-call-updates";

const options = {
  fieldMap: { ...DEFAULT_CALL_UPDATE_FIELD_MAP, providerCallId: "callid", from: "callfrom", to: "callto", status: "dialstatus", startedAt: "starttime", recordingUrl: "filename", crmCallId: "refid", agentId: "empid" },
  statusMappings: DEFAULT_CALL_STATUS_MAPPINGS, country: "IN" as const, timeZone: "Asia/Kolkata",
};
const CRM_ID = "6f9619ff-8b86-4011-b42d-00c04fc964ff";

const blank: NormalizedCallUpdate = {
  crmCallId: null, providerCallId: null, direction: null, fromNumber: null, toNumber: null, status: null, rawStatus: null,
  duration: null, ringSeconds: null, recordingUrl: null, agentKey: null, startedAt: null, endedAt: null,
};

// Rows are returned by the SQL that asks for them.
function stubDb(rows: { byId?: unknown; byProviderId?: unknown; byLegacy?: unknown; leads?: unknown[]; records?: Record<string, string[]> }) {
  // The signed endpoint's "is this id one of the workspace's records" check: `records` = tenant -> ids.
  db.queryOneAsSystem.mockImplementation(async (text: string, params: unknown[] = []) => {
    if (!/from "(Lead|Opportunity)" where "tenantId" = \$1 and id::text = \$2/.test(text)) return null;
    return rows.records?.[String(params[0])]?.includes(String(params[1])) ? { id: String(params[1]) } : null;
  });
  db.queryOne.mockImplementation(async (text: string) => {
    if (text.includes("where id = $1")) return rows.byId ?? null;
    if (text.includes('"providerCallId" = $2')) return rows.byProviderId ?? null;
    if (text.includes('"callId" = $3')) return rows.byLegacy ?? null;
    if (text.includes('from "IntegrationSetting"')) return { config: {} };
    return null;
  });
  db.query.mockImplementation(async (text: string, params: unknown[] = []) => {
    // userIdForAgentKey's active-user check (22 Dec 2026): every asked-for user is active here.
    if (text.includes('from "User"') && text.includes("id::text = any($2::text[])")) return (params[1] as string[]).map((id) => ({ id }));
    return rows.leads ?? [];
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  webhook.recordTelephonyCallEvent.mockImplementation(async (_t: string, input: any) => ({ id: "log-1", status: input.status, leadId: input.leadId ?? null, deduped: false }));
  stubDb({});
});

describe("parseCallUpdateRequest", () => {
  it("reads JSON, form and GET query, with query fields under body fields", () => {
    expect(parseCallUpdateRequest({ method: "POST", contentType: "application/json", rawBody: '{"callid":"C1"}', query: new URLSearchParams("x=1") })).toEqual({ x: "1", callid: "C1" });
    expect(parseCallUpdateRequest({ method: "POST", contentType: "application/x-www-form-urlencoded; charset=utf-8", rawBody: "callid=C2&dialstatus=ANSWER", query: new URLSearchParams() })).toEqual({ callid: "C2", dialstatus: "ANSWER" });
    expect(parseCallUpdateRequest({ method: "GET", contentType: "", rawBody: "", query: new URLSearchParams("callid=C3") })).toEqual({ callid: "C3" });
    expect(parseCallUpdateRequest({ method: "POST", contentType: "application/json", rawBody: "[1]", query: new URLSearchParams() })).toBeNull();
  });
  it("reads a JSON body sent without a content type, and a form body sent as text/plain", () => {
    expect(parseCallUpdateRequest({ method: "POST", contentType: "", rawBody: '{"callid":"C4"}', query: new URLSearchParams() })).toEqual({ callid: "C4" });
    expect(parseCallUpdateRequest({ method: "POST", contentType: "text/plain", rawBody: "callid=C5&dialstatus=busy", query: new URLSearchParams() })).toEqual({ callid: "C5", dialstatus: "busy" });
  });
  it("refuses a body that is neither JSON nor a form", () => {
    expect(parseCallUpdateRequest({ method: "POST", contentType: "text/plain", rawBody: "not a call update", query: new URLSearchParams() })).toBeNull();
  });
});

describe("readPayloadField", () => {
  it("falls back to a case-insensitive key and walks dotted paths", () => {
    expect(readPayloadField({ CallID: "A" }, "callid")).toBe("A");
    expect(readPayloadField({ call_id: "B" }, "callId")).toBe("B");
    expect(readPayloadField({ data: { Call: { id: 7 } } }, "data.call.id")).toBe(7);
    expect(readPayloadField({ a: 1 }, "a.b")).toBeUndefined();
  });
});

describe("normalizeCallUpdate", () => {
  it("maps an MCube-style hang-up payload", () => {
    const update = normalizeCallUpdate({ callid: "C1", callfrom: "09876543210", callto: "8045000000", dialstatus: "ANSWER", starttime: "2026-12-08 14:05:00", duration: "00:01:35", filename: "https://rec.example.com/C1.mp3", refid: CRM_ID, empid: "201", direction: "outbound" }, options);
    expect(update).toEqual({
      crmCallId: CRM_ID, providerCallId: "C1", direction: "OUTBOUND",
      fromNumber: "+919876543210", toNumber: "+918045000000", status: "completed", rawStatus: "ANSWER",
      duration: 95, ringSeconds: null, recordingUrl: "https://rec.example.com/C1.mp3", agentKey: "201",
      startedAt: "2026-12-08T08:35:00.000Z", endedAt: null,
    });
  });
  it("reads the ring time under any spelling of its name, and nothing that isn't one", () => {
    const ring = (payload: Record<string, unknown>) => normalizeCallUpdate({ callid: "C1", duration: "40", ...payload }, options);
    expect(ring({ ring_time: "18" })).toMatchObject({ duration: 40, ringSeconds: 18 });
    expect(ring({ RingTime: "00:00:07" }).ringSeconds).toBe(7);
    expect(ring({ ring_time: 0 }).ringSeconds).toBe(0);
    for (const value of ["", "2026-12-28 14:05:00", "1766900000", "-5", null]) expect(ring({ ring_time: value }).ringSeconds).toBeNull();
    const named = { ...options, fieldMap: { ...options.fieldMap, ringTime: "wait.secs" } };
    expect(normalizeCallUpdate({ callid: "C1", wait: { secs: 12 }, ring_time: "99" }, named).ringSeconds).toBe(12);
  });
  it("keeps an unknown status word as raw, with no CRM status", () => {
    expect(normalizeCallUpdate({ dialstatus: "CUSTOMER-HUNGUP" }, options)).toMatchObject({ status: null, rawStatus: "CUSTOMER-HUNGUP" });
  });
  it("maps status words case-insensitively", () => {
    expect(normalizeCallUpdate({ dialstatus: "NoAnswer" }, options).status).toBe("no-answer");
    expect(normalizeCallUpdate({ dialstatus: "BUSY" }, options).status).toBe("busy");
  });
  it("ignores a refid that isn't one of our ids and a recording link that isn't http(s)", () => {
    expect(normalizeCallUpdate({ refid: "abc", filename: "javascript:alert(1)" }, options)).toMatchObject({ crmCallId: null, recordingUrl: null });
  });
  it("reads nested fields by dotted path", () => {
    expect(normalizeCallUpdate({ data: { call: { id: "N1" } } }, { ...options, fieldMap: { ...options.fieldMap, providerCallId: "data.call.id" } }).providerCallId).toBe("N1");
  });
  it.each([["in", "INBOUND"], ["Incoming", "INBOUND"], ["IB", "INBOUND"], ["1", "INBOUND"], ["out", "OUTBOUND"], ["click2call", "OUTBOUND"], ["C2C", "OUTBOUND"], ["2", "OUTBOUND"], ["sideways", null]])("reads direction %s", (word, expected) => {
    expect(normalizeCallUpdate({ direction: word }, options).direction).toBe(expected);
  });
  it.each(["9876543210", "09876543210", "919876543210", "+91 98765-43210"])("reads the number %s as E.164", (value) => {
    expect(normalizeCallUpdate({ callfrom: value }, options).fromNumber).toBe("+919876543210");
  });
  it("keeps the digits of a number it cannot read, and no number", () => {
    expect(normalizeCallUpdate({ callfrom: "12-34" }, options)).toMatchObject({ fromNumber: null, rawFromNumber: "1234" });
  });
  it.each([["95", 95], [95, 95], ["00:01:35", 95], ["1:35", 95], ["-5", null], ["abc", null], [-3, null]])("reads duration %j", (value, expected) => {
    expect(normalizeCallUpdate({ duration: value }, options).duration).toBe(expected);
  });
  it("reads times in ISO, epoch seconds and ms, and workspace wall clock", () => {
    const at = (field: string, value: unknown) => normalizeCallUpdate({ [field]: value }, { ...options, fieldMap: { ...options.fieldMap, endedAt: "e" } });
    expect(at("starttime", "2026-12-08T14:05:00+05:30").startedAt).toBe("2026-12-08T08:35:00.000Z");
    expect(at("starttime", "2026-12-08T08:35:00Z").startedAt).toBe("2026-12-08T08:35:00.000Z");
    expect(at("starttime", "1796718900").startedAt).toBe("2026-12-08T08:35:00.000Z");
    expect(at("starttime", "1796718900000").startedAt).toBe("2026-12-08T08:35:00.000Z");
    expect(at("starttime", "08-12-2026 14:05").startedAt).toBe("2026-12-08T08:35:00.000Z");
    expect(at("starttime", "2026-12-08 14:05:30").startedAt).toBe("2026-12-08T08:35:30.000Z");
    expect(at("starttime", "yesterday").startedAt).toBeNull();
    expect(at("e", "2026-12-08 14:06").endedAt).toBe("2026-12-08T08:36:00.000Z");
  });
});

describe("ingestCallUpdate correlation", () => {
  it("updates the click-to-call row named by the echoed CRM call id", async () => {
    stubDb({ byId: { id: "log-1", provider: "custom", callId: "cc-1", status: "dialing" } });
    const result = await ingestCallUpdate("tenant-1", { ...blank, crmCallId: CRM_ID, providerCallId: "C1", status: "completed", rawStatus: "ANSWER" }, { config: {}, source: "call-update-url" });
    expect(webhook.recordTelephonyCallEvent).toHaveBeenCalledWith("tenant-1", expect.objectContaining({ provider: "custom", callId: "cc-1", providerCallId: "C1", status: "completed" }), undefined);
    expect(result.matchedBy).toBe("crm-call-id");
  });
  it("falls back to the provider call id stored from the click-to-call answer", async () => {
    stubDb({ byProviderId: { id: "log-2", provider: "mcube", callId: "cc-2", status: "ringing" } });
    const result = await ingestCallUpdate("tenant-1", { ...blank, providerCallId: "C2", status: "completed" }, { config: {}, source: "call-update-url" });
    expect(webhook.recordTelephonyCallEvent).toHaveBeenCalledWith("tenant-1", expect.objectContaining({ provider: "mcube", callId: "cc-2" }), undefined);
    expect(result.matchedBy).toBe("provider-call-id");
  });
  it("never touches a Plivo call", async () => {
    await ingestCallUpdate("tenant-1", { ...blank, crmCallId: CRM_ID, providerCallId: "C3" }, { config: {}, legacyCallId: "C3", source: "signed-webhook" });
    const lookups = db.queryOne.mock.calls.map((call) => String(call[0])).filter((text) => text.includes('from "TelephonyCallLog"'));
    expect(lookups).toHaveLength(3);
    for (const text of lookups) expect(text).toContain("provider <> 'plivo'");
  });
  it("creates an inbound call for an unknown id and links the single lead with that number", async () => {
    stubDb({ leads: [{ id: "lead-9", ownerId: "owner-1" }] });
    const result = await ingestCallUpdate("tenant-1", { ...blank, providerCallId: "C9", fromNumber: "+919876543210" }, { config: {}, source: "call-update-url" });
    expect(webhook.recordTelephonyCallEvent).toHaveBeenCalledWith("tenant-1", expect.objectContaining({ provider: "custom", callId: "C9", providerCallId: "C9", direction: "INBOUND", leadId: "lead-9", status: "ringing" }), undefined);
    expect(result).toMatchObject({ matchedBy: "new", leadId: "lead-9" });
  });
  it("leaves two leads sharing the number unlinked", async () => {
    stubDb({ leads: [{ id: "a", ownerId: null }, { id: "b", ownerId: null }] });
    await ingestCallUpdate("tenant-1", { ...blank, providerCallId: "C10", fromNumber: "+919876543210" }, { config: {}, source: "call-update-url" });
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].leadId).toBeUndefined();
  });
  it("does not default a new call to inbound when it echoes a CRM call id", async () => {
    await ingestCallUpdate("tenant-1", { ...blank, crmCallId: CRM_ID, providerCallId: "C11", fromNumber: "+919876543210" }, { config: {}, source: "call-update-url" });
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].direction).toBeUndefined();
    expect(db.query).not.toHaveBeenCalled();
  });
  it("completes a new call that arrives with a duration", async () => {
    await ingestCallUpdate("tenant-1", { ...blank, providerCallId: "C12", duration: 30 }, { config: {}, source: "call-update-url" });
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].status).toBe("completed");
  });
  it("attributes the call to the mapped agent", async () => {
    await ingestCallUpdate("tenant-1", { ...blank, providerCallId: "C13", agentKey: "201" }, { config: { userAgentMappings: [{ userId: "u-201", agentId: "201", phoneNumber: "" }] }, source: "call-update-url" });
    expect(webhook.recordTelephonyCallEvent).toHaveBeenCalledWith("tenant-1", expect.objectContaining({ agentId: "u-201" }), { id: "u-201", tenantId: "tenant-1" });
  });
  it("keeps the current status when the provider's word is unmapped, and reports it", async () => {
    stubDb({ byProviderId: { id: "log-1", provider: "custom", callId: "cc-1", status: "dialing" } });
    const result = await ingestCallUpdate("tenant-1", { ...blank, providerCallId: "C14", rawStatus: "WEIRD" }, { config: {}, source: "call-update-url" });
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].status).toBe("dialing");
    expect(result.unmappedStatus).toBe("WEIRD");
  });
  it("records where the update came from", async () => {
    await ingestCallUpdate("tenant-1", { ...blank, providerCallId: "C15", rawStatus: "WEIRD" }, { config: {}, source: "simulator" });
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].metadata).toMatchObject({ source: "simulator", rawStatus: "WEIRD", unmappedStatus: "WEIRD" });
  });
});

describe("signed endpoint", () => {
  it("maps ANSWER on the old JSON shape and matches the lead by phone", async () => {
    stubDb({ leads: [{ id: "lead-1", ownerId: null }] });
    await ingestSignedCallUpdate("tenant-1", { tenantId: "tenant-1", provider: "exotel", callId: "E1", direction: "INBOUND", fromNumber: "9876543210", status: "ANSWER" });
    expect(webhook.recordTelephonyCallEvent).toHaveBeenCalledWith("tenant-1", expect.objectContaining({ provider: "exotel", callId: "E1", status: "completed", leadId: "lead-1", fromNumber: "+919876543210", direction: "INBOUND" }), undefined);
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].metadata).toMatchObject({ source: "signed-webhook" });
  });
  it("keeps an explicit leadId sent by the provider", async () => {
    stubDb({ records: { "tenant-1": ["lead-2"] } });
    await ingestSignedCallUpdate("tenant-1", { provider: "exotel", callId: "E2", direction: "INBOUND", fromNumber: "9876543210", status: "ringing", leadId: "lead-2" });
    // No lead search by phone (findSingleLeadByPhone); the lead-owner fallback's owner lookup may run (22 Dec 2026).
    expect(db.query.mock.calls.some((call) => /limit 2(?!\d)/.test(String(call[0])))).toBe(false);
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].leadId).toBe("lead-2");
  });
  // TR-M14 (old parked minor): the ids in a signed body were stored on the call unchecked.
  it("leaves off a lead or opportunity id that is not one of the workspace's records", async () => {
    stubDb({ records: { "tenant-1": ["lead-2", "opp-2"], "tenant-2": ["lead-other", "opp-other"] } });
    await ingestSignedCallUpdate("tenant-1", { provider: "exotel", callId: "E5", status: "ringing", leadId: "lead-other", opportunityId: "opp-other" });
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].leadId).toBeUndefined();
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].opportunityId).toBeUndefined();

    await ingestSignedCallUpdate("tenant-1", { provider: "exotel", callId: "E6", status: "ringing", leadId: "lead-2", opportunityId: "opp-2" });
    expect(webhook.recordTelephonyCallEvent.mock.calls[1][1]).toMatchObject({ leadId: "lead-2", opportunityId: "opp-2" });
    // Each check names the workspace the signature belongs to.
    for (const call of db.queryOneAsSystem.mock.calls) expect(call[1]?.[0]).toBe("tenant-1");
  });
  it("an unknown lead id falls back to matching the caller by phone, as if none was sent", async () => {
    stubDb({ leads: [{ id: "lead-1", ownerId: null }] });
    await ingestSignedCallUpdate("tenant-1", { provider: "exotel", callId: "E7", direction: "INBOUND", fromNumber: "9876543210", status: "ringing", leadId: "no-such-lead" });
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].leadId).toBe("lead-1");
  });
  it("matches an existing call by the old provider and call id pair", async () => {
    stubDb({ byLegacy: { id: "log-7", provider: "exotel", callId: "E3", status: "ringing" } });
    const result = await ingestSignedCallUpdate("tenant-1", { provider: "exotel", callId: "E3", status: "completed" });
    expect(result.matchedBy).toBe("provider-and-call-id");
  });
  it("keeps a status already in the CRM's own words as sent", async () => {
    await ingestSignedCallUpdate("tenant-1", { provider: "exotel", callId: "E4", status: "answered" });
    expect(webhook.recordTelephonyCallEvent.mock.calls[0][1].status).toBe("answered");
  });
});

// TR-M8: a malformed setting id is the uniform NOT_FOUND, without reaching the uuid column.
describe("secret URL setting id (TR-M8)", () => {
  it("answers NOT_FOUND for a malformed id without a database lookup", async () => {
    const { receiveCallUpdateForSetting } = await import("@/lib/server/telephony-call-updates");
    db.queryOneAsSystem.mockReset();
    const result = await receiveCallUpdateForSetting({ settingId: "not-a-uuid'; drop", token: "t".repeat(64), method: "POST", contentType: "application/json", rawBody: "{}", query: new URLSearchParams() });
    expect(result).toEqual({ ok: false, reason: "NOT_FOUND" });
    expect(db.queryOneAsSystem).not.toHaveBeenCalled();
  });
});
