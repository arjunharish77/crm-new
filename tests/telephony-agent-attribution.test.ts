import { beforeEach, describe, expect, it, vi } from "vitest";

// Who an inbound dialler call is attributed to (22 Dec 2026, UNext / MCUBE review). The database
// behaviour, with MCUBE's exact payloads, is scripts/telephony-mcube-agent-smoke.ts.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), queryOneAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneCountry: async () => "IN" }));
vi.mock("@/lib/server/telephony-webhook", () => ({ recordTelephonyCallEvent: vi.fn() }));

import { AGENT_FIELD_ALIASES, agentKeyFromPayload, cleanAgentKey } from "@/lib/server/telephony-agents";
import { attributeCallUpdate, normalizeCallUpdate } from "@/lib/server/telephony-call-updates";
import { DEFAULT_CALL_STATUS_MAPPINGS, DEFAULT_CALL_UPDATE_FIELD_MAP } from "@/lib/telephony-config";

beforeEach(() => {
  vi.clearAllMocks();
  db.query.mockResolvedValue([]);
  db.queryOne.mockResolvedValue(null);
});

describe("the agent key in a dialler payload", () => {
  it("junk values are no agent; SIP addresses keep their user part", () => {
    for (const junk of ["", "  ", "0", "null", "NULL", "undefined", "NA", "n/a", "-", null, undefined, {}]) expect(cleanAgentKey(junk)).toBeNull();
    expect(cleanAgentKey(" 7537849369 ")).toBe("7537849369");
    expect(cleanAgentKey(7537849369)).toBe("7537849369");
    expect(cleanAgentKey("sip:201@pbx.example")).toBe("201");
    expect(cleanAgentKey("sips:agent7;transport=tls")).toBe("agent7");
  });

  it("reads the configured field first, then the names diallers use (MCUBE: emp_phone)", () => {
    const payload: Record<string, unknown> = { emp_phone: "7537849369", agentPhone: "9811100000" };
    const read = (field: string) => payload[field];
    expect(agentKeyFromPayload(read, "agentId")).toBe("7537849369");
    expect(agentKeyFromPayload((field) => ({ ...payload, agentId: "201" } as Record<string, unknown>)[field], "agentId")).toBe("201");
    expect(agentKeyFromPayload((field) => ({ agentId: "null", agentPhone: "9811100000" } as Record<string, unknown>)[field], "agentId")).toBe("9811100000");
    expect(agentKeyFromPayload(() => undefined, "agentId")).toBeNull();
    expect(AGENT_FIELD_ALIASES[0]).toBe("emp_phone");
  });

  it("MCUBE's hang-up payload, with the default field names, carries the agent", () => {
    const hangup = {
      startedAt: "2026-12-22 12:48:41", callId: "70379347681797923921", emp_phone: "7537849369", to: "8031128040", from: "7037934768",
      status: "CANCEL", direction: "inbound", endedAt: "2026-12-22 12:48:55", duration: "", refid: "", clicktocalldid: "8031128040",
    };
    const normalized = normalizeCallUpdate(hangup, { fieldMap: DEFAULT_CALL_UPDATE_FIELD_MAP, statusMappings: DEFAULT_CALL_STATUS_MAPPINGS, country: "IN", timeZone: "Asia/Kolkata" });
    expect(normalized.agentKey).toBe("7537849369");
    expect(normalized.fromNumber).toBe("+917037934768");
    const ringing = { startedAt: "2026-12-22 12:48:41", callId: "70379347681797923921", to: "8031128040", from: "7037934768", dialstatus: "ringing", direction: "inbound" };
    expect(normalizeCallUpdate(ringing, { fieldMap: DEFAULT_CALL_UPDATE_FIELD_MAP, statusMappings: DEFAULT_CALL_STATUS_MAPPINGS, country: "IN", timeZone: "Asia/Kolkata" }).agentKey).toBeNull();
  });
});

describe("attribution precedence", () => {
  const row = (agentId: string | null, agentSource: string | null) => ({ id: "log", provider: "custom", callId: "c", status: "ringing", agentId, agentSource, direction: "INBOUND", leadId: "lead-1", fromNumber: "+917037934768" });
  const ownerLookup = () => db.query.mockImplementation(async (text: string) => (text.includes('from "Lead" l') ? [{ leadId: "lead-1", ownerId: "owner-1", ownerActive: true, ownerName: "Owner", ownerPhone: "+917537849369" }] : []));

  it("an outbound call with no agent named is nobody (no lead-owner guess)", async () => {
    ownerLookup();
    expect(await attributeCallUpdate("t", {}, { agentKey: null, row: null, direction: "OUTBOUND", fromNumber: "+917037934768", leadId: null })).toEqual({ userId: null, source: null });
  });

  it("inbound with no agent named: the caller's lead owner", async () => {
    ownerLookup();
    expect(await attributeCallUpdate("t", {}, { agentKey: null, row: null, direction: "INBOUND", fromNumber: "+917037934768", leadId: null })).toEqual({ userId: "owner-1", source: "lead-owner" });
  });

  it("never replaces an agent the dialler named; may refresh an earlier lead-owner guess", async () => {
    ownerLookup();
    expect(await attributeCallUpdate("t", {}, { agentKey: null, row: row("agent-9", "dialler"), direction: null, fromNumber: null, leadId: null })).toEqual({ userId: null, source: null });
    expect(await attributeCallUpdate("t", {}, { agentKey: null, row: row("agent-9", null), direction: null, fromNumber: null, leadId: null })).toEqual({ userId: null, source: null });
    expect(await attributeCallUpdate("t", {}, { agentKey: null, row: row("owner-1", "lead-owner"), direction: null, fromNumber: null, leadId: null })).toEqual({ userId: "owner-1", source: "lead-owner" });
  });

  it("an inactive owner, or several owners, is nobody", async () => {
    db.query.mockImplementation(async () => [{ leadId: "lead-1", ownerId: "owner-1", ownerActive: false, ownerName: "Owner", ownerPhone: null }]);
    expect((await attributeCallUpdate("t", {}, { agentKey: null, row: null, direction: "INBOUND", fromNumber: "+917037934768", leadId: null })).userId).toBeNull();
    db.query.mockImplementation(async () => [
      { leadId: "a", ownerId: "owner-1", ownerActive: true, ownerName: "A", ownerPhone: null },
      { leadId: "b", ownerId: "owner-2", ownerActive: true, ownerName: "B", ownerPhone: null },
    ]);
    expect((await attributeCallUpdate("t", {}, { agentKey: null, row: null, direction: "INBOUND", fromNumber: "+917037934768", leadId: null })).userId).toBeNull();
  });
});
