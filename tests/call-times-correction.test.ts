import { describe, expect, it } from "vitest";
import { planCorrection, readCorrectionFile, type StoredCall } from "@/lib/server/call-times-correction";
import { plivoRingSeconds } from "@/lib/server/plivo";

const names = { callId: "Call ID", duration: "Answered Time", ring: "Ring Time" };
const call = (id: string, extra: Partial<StoredCall> = {}): StoredCall => ({ id, callId: `crm-${id}`, providerCallId: `MC-${id}`, status: "completed", duration: 50, ringSeconds: null, activityId: null, ...extra });

describe("reading the phone system's list", () => {
  it("finds the columns by name and reads seconds and clock times", () => {
    const file = readCorrectionFile('\uFEFFring_time,Name,call_id,answered-time\r\n20,"Sample, One",MC-1,30\r\n00:00:05,x,MC-2,00:01:10\r\n,x,MC-3,0\r\n\r\n', names);
    expect(file.rows.map(({ callId, duration, ring }) => [callId, duration, ring])).toEqual([["MC-1", 30, 20], ["MC-2", 70, 5], ["MC-3", 0, null]]);
    expect(file.unreadable).toEqual([]);
  });
  it("leaves out what isn't certain and says why", () => {
    const file = readCorrectionFile("Call ID,Answered Time,Ring Time\n,30,5\nMC-1,abc,5\nMC-2,30,soon\nMC-3,,\n1.23E+15,30,5\nMC-4,30,5\nMC-4,31,5\nMC-4,30,5\nMC-5,30,5\nMC-5,30,5\n", names);
    expect(file.rows.map((row) => row.callId)).toEqual(["MC-5"]);
    expect(file.unreadable.map((entry) => entry.line).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  });
  it("refuses a file without the named column", () => {
    expect(() => readCorrectionFile("id,Answered Time,Ring Time\n1,2,3", names)).toThrow('No column named "Call ID"');
    expect(() => readCorrectionFile("Call ID,call_id,Answered Time,Ring Time\n1,1,2,3", names)).toThrow("More than one column");
  });
});

describe("what the file would change", () => {
  const row = (callId: string, duration: number | null, ring: number | null) => ({ line: 2, callId, duration, ring });
  it("matches by either call ID and sorts out the rest", () => {
    const calls = [call("1"), call("2", { duration: 30, ringSeconds: 20 }), call("3"), call("4", { providerCallId: "MC-same" }), call("5", { providerCallId: "MC-same" }), call("6", { duration: 20 }), call("7", { status: "no-answer", duration: 25 })];
    const plan = planCorrection([row("MC-1", 30, 20), row("MC-2", 30, 20), row("crm-3", 0, 50), row("MC-same", 1, 1), row("MC-6", 45, 5), row("MC-7", 0, 25), row("MC-9", 1, 1)], calls);
    expect(plan.changes.map((change) => [change.id, change.after])).toEqual([["1", { duration: 30, ring: 20 }], ["3", { duration: 0, ring: 50 }], ["7", { duration: 0, ring: 25 }]]);
    expect(plan).toMatchObject({ same: 1, notFound: ["MC-9"], unclear: ["MC-same"], longer: ["MC-6"], noLongerConnected: 1, talkBefore: 100, talkAfter: 30 });
    expect(planCorrection([row("MC-6", 45, 5)], calls, { allowLonger: true }).changes).toHaveLength(1);
  });
  it("keeps a figure the file doesn't have, and corrects a call once", () => {
    expect(planCorrection([row("MC-1", null, 9)], [call("1")]).changes[0].after).toEqual({ duration: 50, ring: 9 });
    const twice = planCorrection([row("MC-1", 30, 9), row("crm-1", 20, 9)], [call("1")]);
    expect([twice.changes.length, twice.unclear]).toEqual([1, ["crm-1"]]);
  });
});

describe("ring time of a Plivo call", () => {
  const now = Date.parse("2026-12-28T10:00:30Z");
  const row = (extra: Record<string, unknown> = {}) => ({ id: "1", status: "ringing", direction: "OUTBOUND", fromNumber: null, toNumber: null, leadId: null, opportunityId: null, agentId: null, startedAt: "2026-12-28T10:00:00Z", metadata: { agentAnsweredAt: "2026-12-28T10:00:12Z" }, ...extra });
  const answer = new URLSearchParams({ DialAction: "answer" });
  it("starts when the other side was dialled", () => {
    expect(plivoRingSeconds("dial", answer, row(), now)).toBe(18);
    expect(plivoRingSeconds("dial", answer, row({ direction: "INBOUND", metadata: {} }), now)).toBe(30);
    expect(plivoRingSeconds("dial-status", new URLSearchParams({ DialStatus: "no-answer" }), row(), now)).toBe(18);
  });
  it("is empty when it isn't known or already kept", () => {
    expect(plivoRingSeconds("dial", answer, null, now)).toBeNull();
    expect(plivoRingSeconds("dial", answer, row({ metadata: {} }), now)).toBeNull();
    expect(plivoRingSeconds("dial", answer, row({ metadata: { agentAnsweredAt: "2026-12-28T10:00:12Z", answeredAt: "2026-12-28T10:00:20Z" } }), now)).toBeNull();
    expect(plivoRingSeconds("dial", answer, row({ metadata: { agentAnsweredAt: "2026-12-28T10:00:12Z", voiceBotCallId: "b" } }), now)).toBeNull();
    expect(plivoRingSeconds("dial-status", new URLSearchParams({ DialStatus: "completed" }), row(), now)).toBeNull();
    expect(plivoRingSeconds("hangup", new URLSearchParams(), row(), now)).toBeNull();
  });
});
