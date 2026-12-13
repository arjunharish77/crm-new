import { describe, expect, it } from "vitest";
import { callbackNumber, isMissedCallStatus, isTerminalCallStatus, mergeDispositionWithCall, pickDispositionGroup, suggestDispositionOutcome } from "@/lib/telephony-call-status";

describe("call status (C3)", () => {
  it("knows when a call has ended", () => {
    for (const status of ["completed", "missed", "no-answer", "busy", "failed", "voicemail"]) expect(isTerminalCallStatus(status)).toBe(true);
    for (const status of ["dialing", "ringing", "answered", "in-progress", "not-attempted", null]) expect(isTerminalCallStatus(status)).toBe(false);
    expect(isMissedCallStatus("no-answer")).toBe(true);
    expect(isMissedCallStatus("completed")).toBe(false);
  });
  it("calls back the other party", () => {
    expect(callbackNumber({ direction: "INBOUND", fromNumber: "+919812345678", toNumber: "+918000000000" })).toBe("+919812345678");
    expect(callbackNumber({ direction: "OUTBOUND", fromNumber: "+918000000000", toNumber: "+919812345678" })).toBe("+919812345678");
    expect(callbackNumber({ direction: "INBOUND" })).toBeNull();
  });
});

describe("Log outcome prefill (C3)", () => {
  const outcomes = [
    { id: "o1", name: "Interested", parentOutcomeId: null },
    { id: "o2", name: "No answer", parentOutcomeId: null },
    { id: "o3", name: "Busy", parentOutcomeId: null },
    { id: "o4", name: "Not reachable", parentOutcomeId: "o2" },
    { id: "o5", name: "Voicemail", parentOutcomeId: null, isActive: false },
  ];
  it("uses the campaign's group, else the only active group", () => {
    expect(pickDispositionGroup([{ id: "g1" }, { id: "g2" }], "g2")).toBe("g2");
    expect(pickDispositionGroup([{ id: "g1" }, { id: "g2", isActive: false }])).toBe("g1");
    expect(pickDispositionGroup([{ id: "g1" }, { id: "g2" }])).toBe("");
  });
  it("suggests the matching top-level outcome for unanswered calls only", () => {
    expect(suggestDispositionOutcome(outcomes, "no-answer")).toBe("o2");
    expect(suggestDispositionOutcome(outcomes, "busy")).toBe("o3");
    expect(suggestDispositionOutcome(outcomes, "voicemail")).toBe("");
    expect(suggestDispositionOutcome(outcomes, "completed")).toBe("");
    expect(suggestDispositionOutcome(outcomes, null)).toBe("");
  });
  it("an outcome logged for a call takes the call's records unless given", () => {
    const call = { id: "c1", leadId: "l1", opportunityId: "op1", activityId: "a1" };
    expect(mergeDispositionWithCall({ dispositionOutcomeId: "o1" } as any, call)).toEqual({ dispositionOutcomeId: "o1", leadId: "l1", opportunityId: "op1", activityId: "a1" });
    expect(mergeDispositionWithCall({ leadId: "l9" }, { id: "c2", leadId: null, opportunityId: null, activityId: null })).toEqual({ leadId: "l9", opportunityId: null, activityId: null });
  });
});
