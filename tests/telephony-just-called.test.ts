import { beforeEach, describe, expect, it, vi } from "vitest";

// INT-19 (audit of January 2027): the same person and the same number within 10 seconds is one call. With a real
// database and presses at the same moment: scripts/second-press-smoke.ts.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const transport = vi.hoisted(() => ({ sendTelephonyRequest: vi.fn() }));
const webhook = vi.hoisted(() => ({ recordTelephonyCallEvent: vi.fn(), checkTelephonyComplianceForCall: vi.fn() }));
const plivo = vi.hoisted(() => ({ startPlivoCall: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/phone", async (original) => ({ ...(await original<typeof import("@/lib/server/phone")>()), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/repositories/leads-postgres", () => ({ getLeadForTenant: vi.fn(async (_user: unknown, id: string) => ({ id })), createAuditLog: vi.fn(async () => undefined) }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ getOpportunityForTenant: vi.fn() }));
vi.mock("@/lib/server/telephony-webhook", () => webhook);
vi.mock("@/lib/server/telephony-transport", () => transport);
vi.mock("@/lib/server/plivo", async (original) => ({ ...(await original<typeof import("@/lib/server/plivo")>()), ...plivo }));
vi.mock("@/lib/server/module-entitlements", async (original) => ({ ...(await original<typeof import("@/lib/server/module-entitlements")>()), assertTenantModule: vi.fn(async () => undefined) }));

import { buildClickToCallPayloadForTenant } from "@/lib/server/telephony-click-to-call";

const rep = { id: "user-1", tenantId: "tenant-a" };
const custom = { provider: "custom", clickToCallUrl: "https://d.example.com/call" };
const viaPlivo = { provider: "plivo", defaultAgentNumber: "+919999999999", outboundCallerId: "7777777777" };
let justCalled: false | "PLACED" | "STARTING" = false, config: Record<string, unknown> = custom;
const call = (input: Record<string, unknown> = {}, options = {}) => buildClickToCallPayloadForTenant(rep, { phoneNumber: "9876543210", leadId: "lead-1", ...input }, options);
const claims = () => db.queryOne.mock.calls.filter(([sql]) => sql.includes('"RequestIdempotencyKey"'));
const settled = () => db.execute.mock.calls.filter(([sql]) => sql.includes('"RequestIdempotencyKey"')).map(([sql]) => (sql.startsWith("delete") ? "refused" : "placed"));
const answer = (text: string, status = 200) => ({ status, ok: status < 400, headers: new Headers(), text, truncated: false });

beforeEach(() => {
  justCalled = false; config = custom;
  db.query.mockReset().mockResolvedValue([]);
  db.execute.mockReset();
  db.queryOne.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes('"RequestIdempotencyKey"')) return justCalled ? { state: justCalled } : null;
    return sql.includes('"IntegrationSetting"') ? { id: "setting-1", isActive: true, config, webhookToken: null } : null;
  });
  webhook.recordTelephonyCallEvent.mockReset().mockResolvedValue({ id: "log-1" });
  webhook.checkTelephonyComplianceForCall.mockReset().mockResolvedValue({ allowed: true });
  transport.sendTelephonyRequest.mockReset().mockResolvedValue(answer("success"));
  plivo.startPlivoCall.mockReset().mockResolvedValue({ requestUuid: "r-1", fromNumber: "+917777777777" });
});

describe("the same number again within 10 seconds", () => {
  it.each([["the custom connector", custom], ["Plivo", viaPlivo]])("is stopped with a sentence, and neither logged nor dialled: %s", async (_name, settings) => {
    justCalled = "PLACED"; config = settings;
    await expect(call()).rejects.toMatchObject({ name: "UserError", code: "CALL_JUST_PLACED", status: 409, message: "You called this number a moment ago. Wait 10 seconds, then try again." });
    expect([webhook.recordTelephonyCallEvent, transport.sendTelephonyRequest, plivo.startPlivoCall].map((mock) => mock.mock.calls.length)).toEqual([0, 0, 0]);
  });

  it("says so when the first call is still being started", async () => {
    justCalled = "STARTING";
    await expect(call()).rejects.toMatchObject({ code: "CALL_JUST_PLACED", message: "A call to this number is being started. Wait a minute, then try again." });
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
  });

  it("is about this person and this number, however the number is written", async () => {
    await call(); await call({ phoneNumber: "+91 98765 43210" }); await call({ phoneNumber: "9876543211" });
    const [first, again, other] = claims().map(([, values]) => values as string[]);
    expect(first.slice(1, 3)).toEqual(["tenant-a", "call:user-1"]);
    expect([again[3] === first[3], other[3] === first[3]]).toEqual([true, false]);
    expect(JSON.stringify(first)).not.toContain("9876543210");
  });

  it("counts from the moment the call was placed", async () => {
    await call();
    config = viaPlivo; await call();
    expect(settled()).toEqual(["placed", "placed"]);
  });

  it.each([
    ["an answer without success", () => transport.sendTelephonyRequest.mockResolvedValue(answer("busy"))],
    ["an error answer", () => transport.sendTelephonyRequest.mockResolvedValue(answer("nope", 500))],
    ["nobody there", () => transport.sendTelephonyRequest.mockRejectedValue(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }))],
    ["an address that couldn't be looked up in time", () => transport.sendTelephonyRequest.mockRejectedValue(Object.assign(new Error("timed out"), { beforeSending: true }))],
    ["a call that couldn't be logged", () => webhook.recordTelephonyCallEvent.mockRejectedValue(new Error("db down"))],
    ["Plivo's refusal", () => { config = viaPlivo; plivo.startPlivoCall.mockRejectedValue(new Error("PLIVO_CALL_FAILED:400")); }],
    ["no phone for the person", () => { config = { ...viaPlivo, defaultAgentNumber: "" }; }],
  ])("may be tried at once after %s", async (_name, prepare) => {
    prepare();
    await expect(call()).resolves.toMatchObject({ success: false });
    expect(settled()).toEqual(["refused"]);
  });

  it.each([
    ["a time-out", () => transport.sendTelephonyRequest.mockRejectedValue(new Error("The request took longer than 10 seconds"))],
    ["an answer that isn't the phone system's", () => transport.sendTelephonyRequest.mockResolvedValue(answer("gateway", 504))],
    ["a time-out at Plivo", () => { config = viaPlivo; plivo.startPlivoCall.mockRejectedValue(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })); }],
    ["a call placed without an id", () => { config = viaPlivo; plivo.startPlivoCall.mockRejectedValue(new Error("PLIVO_CALL_FAILED:201")); }],
  ])("still waits after %s: the phone may be ringing", async (_name, prepare) => {
    prepare();
    await expect(call()).resolves.toMatchObject({ success: false });
    expect(settled()).toEqual(["placed"]);
  });

  it("isn't asked when nothing is dialled, nor for a call the CRM starts by itself", async () => {
    await call({ execute: false });
    webhook.checkTelephonyComplianceForCall.mockResolvedValueOnce({ allowed: false, reason: "QUIET_HOURS" }); await call();
    config = {}; await call();
    config = custom; await call({}, { automatic: true });
    expect([claims().length, settled().length]).toEqual([0, 0]);
    expect(transport.sendTelephonyRequest).toHaveBeenCalledTimes(1);
  });
});
