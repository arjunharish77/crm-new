import { describe, expect, it } from "vitest";
import {
  DEFAULT_CALL_STATUS_MAPPINGS, DEFAULT_CALL_UPDATE_FIELD_MAP, mapProviderStatus, normalizeCallUpdateFieldMap,
  normalizeStatusMappings, normalizeTeamTelephony, normalizeUserAgentMappings, telephonyProviderKind, telephonyRequestType,
} from "@/lib/telephony-config";

describe("telephony config model", () => {
  it("reads the provider kind, treating any old free-text provider as the custom connector", () => {
    expect(telephonyProviderKind("plivo")).toBe("plivo");
    expect(telephonyProviderKind("Plivo")).toBe("plivo");
    expect(telephonyProviderKind("exotel")).toBe("custom");
    expect(telephonyProviderKind("custom")).toBe("custom");
    expect(telephonyProviderKind("")).toBeNull();
    expect(telephonyProviderKind(undefined)).toBeNull();
  });

  it("maps provider status words case-insensitively, after trimming", () => {
    const mappings = normalizeStatusMappings(undefined);
    expect(mappings).toEqual(DEFAULT_CALL_STATUS_MAPPINGS);
    expect(mapProviderStatus("ANSWER", mappings)).toBe("completed");
    expect(mapProviderStatus(" noanswer ", mappings)).toBe("no-answer");
    expect(mapProviderStatus("Busy", mappings)).toBe("busy");
    expect(mapProviderStatus("completed", mappings)).toBe("completed");
    expect(mapProviderStatus("SOMETHING-NEW", mappings)).toBeNull();
    expect(mapProviderStatus("", mappings)).toBeNull();
  });

  it("lets a workspace mapping win over a CRM status of the same name", () => {
    const mappings = normalizeStatusMappings([{ provider: "completed", crm: "missed" }]);
    expect(mapProviderStatus("COMPLETED", mappings)).toBe("missed");
  });

  it("reads the old object form and its display-word values", () => {
    expect(normalizeStatusMappings({ answered: "Answered", missed: "Missed", failed: "Failed" })).toEqual([
      { provider: "answered", crm: "answered" }, { provider: "missed", crm: "missed" }, { provider: "failed", crm: "failed" },
    ]);
  });

  it("drops mapping rows with an unknown CRM status or an empty provider word, and de-duplicates case-insensitively", () => {
    expect(normalizeStatusMappings([{ provider: "X", crm: "nope" }, { provider: "", crm: "busy" }, { provider: "busy", crm: "busy" }, { provider: "BUSY", crm: "failed" }]))
      .toEqual([{ provider: "busy", crm: "busy" }]);
  });

  it("reads both old user-agent mapping shapes into one", () => {
    expect(normalizeUserAgentMappings([
      { userId: "u1", phoneNumber: "+919876543210" },
      { userId: "u2", extension: "201" },
      { userId: "u3", agentId: "A-7", phoneNumber: "" },
      { phoneNumber: "+911111111111" },
      "junk",
    ])).toEqual([
      { userId: "u1", phoneNumber: "+919876543210", agentId: "" },
      { userId: "u2", phoneNumber: "", agentId: "201" },
      { userId: "u3", phoneNumber: "", agentId: "A-7" },
    ]);
  });

  it("fills missing call-update field names with the defaults", () => {
    expect(normalizeCallUpdateFieldMap({ status: "Status", from: " " })).toEqual({ ...DEFAULT_CALL_UPDATE_FIELD_MAP, status: "Status" });
  });

  it("keeps only team rows with a team id", () => {
    expect(normalizeTeamTelephony([{ teamId: "t1", callerId: "+918000000001" }, { callerId: "x" }])).toEqual([
      { teamId: "t1", callerId: "+918000000001", inboundNumber: "", agentPanelUrl: "" },
    ]);
  });

  it("reads the request type, including the old URLENCODED", () => {
    expect(telephonyRequestType("urlencoded")).toBe("FORM");
    expect(telephonyRequestType("QUERY")).toBe("QUERY");
    expect(telephonyRequestType(undefined)).toBe("JSON");
  });
});
