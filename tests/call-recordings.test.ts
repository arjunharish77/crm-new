import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const fileMocks = vi.hoisted(() => ({ readPrivateFile: vi.fn(), deletePrivateFile: vi.fn() }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/storage/file-storage", () => fileMocks);

import { listCallRecordingsForTenant, getCallRecordingForTenant, readCallRecordingForTenant, readCallRecordingMediaForTenant, expireCallRecordings } from "@/lib/server/call-recordings";

// Telephony business logic under test; the TELEPHONY module gate itself is covered by
// tests/telephony-module-gate.test.ts.
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
}));


const user = { id: "user-1", tenantId: "tenant-a", role: { permissions: { recordAccess: "OWN" } } };
const answered = { status: "completed", duration: 90 };
const admin = { id: "admin-1", tenantId: "tenant-a", isTenantAdmin: true };

describe("call recording governance", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset();
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
    fileMocks.readPrivateFile.mockReset();
    fileMocks.deletePrivateFile.mockReset().mockResolvedValue(undefined);
  });

  describe("listCallRecordingsForTenant", () => {
    it("returns an empty list when neither leadId nor opportunityId is given", async () => {
      const result = await listCallRecordingsForTenant(user, {});
      expect(result).toEqual([]);
      expect(dbMocks.query).not.toHaveBeenCalled();
    });

    it("throws LEAD_NOT_FOUND when the lead isn't accessible", async () => {
      dbMocks.query.mockResolvedValueOnce([]);
      await expect(listCallRecordingsForTenant(user, { leadId: "lead-1" })).rejects.toThrow("LEAD_NOT_FOUND");
    });

    it("throws OPPORTUNITY_NOT_FOUND when the opportunity isn't accessible", async () => {
      dbMocks.query.mockResolvedValueOnce([]);
      await expect(listCallRecordingsForTenant(user, { opportunityId: "opp-1" })).rejects.toThrow("OPPORTUNITY_NOT_FOUND");
    });

    it("marks a call expired when recordingExpiresAt is in the past", async () => {
      dbMocks.query.mockResolvedValueOnce([{ id: "lead-1" }]);
      dbMocks.query.mockResolvedValueOnce([
        { id: "call-1", ...answered, hasRecording: true, recordingExpiresAt: "2020-01-01T00:00:00.000Z" },
        { id: "call-2", ...answered, hasRecording: true, recordingExpiresAt: "2099-01-01T00:00:00.000Z" },
        { id: "call-3", hasRecording: false, recordingExpiresAt: null },
      ]);

      const result = await listCallRecordingsForTenant(user, { leadId: "lead-1" });

      expect(result.find((c) => c.id === "call-1")!.isExpired).toBe(true);
      expect(result.find((c) => c.id === "call-2")!.isExpired).toBe(false);
      expect(result.find((c) => c.id === "call-3")!.isExpired).toBe(false);
    });

    it("says a call has a recording only when it was answered", async () => {
      dbMocks.query.mockResolvedValueOnce([{ id: "lead-1" }]);
      dbMocks.query.mockResolvedValueOnce([
        { id: "call-1", ...answered, hasRecording: true, recordingExpiresAt: null },
        { id: "call-2", status: "missed", duration: 0, hasRecording: true, recordingExpiresAt: "2020-01-01T00:00:00.000Z" },
        { id: "call-3", status: "completed", duration: 0, hasRecording: true, recordingExpiresAt: null },
      ]);
      const result = await listCallRecordingsForTenant(user, { leadId: "lead-1" });
      expect(result.map((call) => [call.hasRecording, call.isExpired])).toEqual([[true, false], [false, false], [false, false]]);
    });

    it("exposes only a hasRecording boolean, never the raw recordingUrl, in the returned rows", async () => {
      dbMocks.query.mockResolvedValueOnce([{ id: "lead-1" }]);
      dbMocks.query.mockResolvedValueOnce([{ id: "call-1", ...answered, hasRecording: true, recordingExpiresAt: null }]);

      const result = await listCallRecordingsForTenant(user, { leadId: "lead-1" });

      expect(result[0]).not.toHaveProperty("recordingUrl");
      expect(result[0].hasRecording).toBe(true);
      const sql = String(dbMocks.query.mock.calls[1][0]);
      expect(sql).toContain('"recordingUrl" is not null) as "hasRecording"');
    });
  });

  describe("getCallRecordingForTenant", () => {
    it("throws CALL_LOG_NOT_FOUND when the call doesn't exist for this tenant", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(getCallRecordingForTenant(user, "call-1", "PLAY")).rejects.toThrow("CALL_LOG_NOT_FOUND");
    });

    it("throws FORBIDDEN when the user has no admin, agent, or record access", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "call-1", ...answered, recordingUrl: "https://x/rec.mp3", agentId: "someone-else", leadId: "lead-1" });
      dbMocks.query.mockResolvedValueOnce([]);
      await expect(getCallRecordingForTenant(user, "call-1", "PLAY")).rejects.toThrow("FORBIDDEN");
    });

    it("allows a tenant admin regardless of agent/record access", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "call-1", ...answered, recordingUrl: "https://x/rec.mp3", agentId: "someone-else", leadId: null, opportunityId: null });
      const result = await getCallRecordingForTenant(admin, "call-1", "PLAY");
      expect(result.recordingUrl).toBe("/api/telephony/call-recordings/call-1/media?action=PLAY");
    });

    it("allows the agent who was on the call", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "call-1", ...answered, recordingUrl: "https://x/rec.mp3", agentId: user.id, leadId: null, opportunityId: null });
      const result = await getCallRecordingForTenant(user, "call-1", "PLAY");
      expect(result.recordingUrl).toBe("/api/telephony/call-recordings/call-1/media?action=PLAY");
    });

    it("serves a VPS recording only through the tenant-checked media endpoint", async () => {
      const tenantId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const callId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
      const localUser = { id: "agent", tenantId };
      const storageKey = `telephony/${tenantId}/${callId}.mp3`;
      dbMocks.queryOne.mockResolvedValueOnce({ id: callId, ...answered, recordingUrl: `vps://${storageKey}`, agentId: "agent", leadId: null, opportunityId: null });
      const access = await getCallRecordingForTenant(localUser, callId, "PLAY");
      expect(access.recordingUrl).toBe(`/api/telephony/call-recordings/${callId}/media?action=PLAY`);
      dbMocks.queryOne.mockResolvedValueOnce({ id: callId, ...answered, recordingUrl: `vps://${storageKey}`, agentId: "agent", leadId: null, opportunityId: null });
      fileMocks.readPrivateFile.mockResolvedValueOnce(Buffer.from("mp3"));
      expect(await readCallRecordingForTenant(localUser, callId, "DOWNLOAD")).toEqual(Buffer.from("mp3"));
      expect(fileMocks.readPrivateFile).toHaveBeenCalledWith(storageKey);
    });

    it("allows a user with record access to the linked lead", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "call-1", ...answered, recordingUrl: "https://x/rec.mp3", agentId: "someone-else", leadId: "lead-1", opportunityId: null });
      dbMocks.query.mockResolvedValueOnce([{ id: "lead-1" }]);
      const result = await getCallRecordingForTenant(user, "call-1", "PLAY");
      expect(result.recordingUrl).toBe("/api/telephony/call-recordings/call-1/media?action=PLAY");
    });

    it("falls through to opportunity access when lead access fails", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({
        id: "call-1",
        ...answered,
        recordingUrl: "https://x/rec.mp3",
        agentId: "someone-else",
        leadId: "lead-1",
        opportunityId: "opp-1",
      });
      dbMocks.query.mockResolvedValueOnce([]);
      dbMocks.query.mockResolvedValueOnce([{ id: "opp-1" }]);
      const result = await getCallRecordingForTenant(user, "call-1", "PLAY");
      expect(result.recordingUrl).toBe("/api/telephony/call-recordings/call-1/media?action=PLAY");
    });

    it("throws RECORDING_NOT_AVAILABLE when there's no recording", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "call-1", ...answered, recordingUrl: null, agentId: user.id });
      await expect(getCallRecordingForTenant(user, "call-1", "PLAY")).rejects.toThrow("RECORDING_NOT_AVAILABLE");
    });

    it.each([
      ["nobody answered", { status: "no-answer", duration: 0 }],
      ["it was missed", { status: "missed", duration: 34 }],
      ["it was answered without any talk time", { status: "completed", duration: 0 }],
    ])("refuses the recording when %s, even to an admin, and writes no audit entry", async (_name, state) => {
      const call = { id: "call-1", ...state, recordingUrl: "https://x/rec.mp3", agentId: "someone-else", leadId: null, opportunityId: null };
      dbMocks.queryOne.mockResolvedValueOnce(call).mockResolvedValueOnce(call);
      await expect(getCallRecordingForTenant(admin, "call-1", "PLAY")).rejects.toThrow("RECORDING_NOT_AVAILABLE");
      await expect(readCallRecordingMediaForTenant(admin, "call-1", "DOWNLOAD")).rejects.toThrow("RECORDING_NOT_AVAILABLE");
      expect(crmMocks.createAuditLog).not.toHaveBeenCalled();
    });

    it("throws RECORDING_EXPIRED when past recordingExpiresAt", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({
        id: "call-1",
        ...answered,
        recordingUrl: "https://x/rec.mp3",
        agentId: user.id,
        recordingExpiresAt: "2020-01-01T00:00:00.000Z",
      });
      await expect(getCallRecordingForTenant(user, "call-1", "PLAY")).rejects.toThrow("RECORDING_EXPIRED");
    });

    it("writes an audit log entry with the requested action", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "call-1", ...answered, recordingUrl: "https://x/rec.mp3", agentId: user.id });
      await getCallRecordingForTenant(user, "call-1", "DOWNLOAD");
      expect(crmMocks.createAuditLog).toHaveBeenCalledWith(user, "DOWNLOAD", "TELEPHONY_RECORDING", "call-1", null, { action: "DOWNLOAD" }, null);
    });
  });

  describe("expireCallRecordings", () => {
    it("nulls recordingUrl for every due row and reports the count processed", async () => {
      dbMocks.query.mockResolvedValueOnce([{ id: "call-1" }, { id: "call-2" }]);
      dbMocks.execute.mockResolvedValue(1);

      const result = await expireCallRecordings(100);

      expect(result.processed).toBe(2);
      expect(dbMocks.execute).toHaveBeenCalledTimes(2);
      expect(dbMocks.execute.mock.calls[0][1]).toEqual(["call-1"]);
    });

    it("is a no-op when nothing is due", async () => {
      dbMocks.query.mockResolvedValueOnce([]);
      const result = await expireCallRecordings(100);
      expect(result.processed).toBe(0);
      expect(dbMocks.execute).not.toHaveBeenCalled();
    });

    it("deletes expired VPS audio while retaining the call log row", async () => {
      dbMocks.query.mockResolvedValueOnce([{ id: "call-1", ...answered, recordingUrl: "vps://telephony/tenant/call-1.mp3" }]);
      await expireCallRecordings(10);
      expect(fileMocks.deletePrivateFile).toHaveBeenCalledWith("telephony/tenant/call-1.mp3");
      expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('set "recordingUrl" = null'), ["call-1"]);
    });
  });
});
