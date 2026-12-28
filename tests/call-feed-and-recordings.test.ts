import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 23 Dec 2026: calls read as one line ("Incoming call · 3 min 20 s") with their status in words; the dialler's own recording link (MCube) plays through the CRM; changes show as a table.

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), queryAsSystem: vi.fn(), executeAsSystem: vi.fn() }));
const fileMocks = vi.hoisted(() => ({ readPrivateFile: vi.fn(), deletePrivateFile: vi.fn() }));
const guardMocks = vi.hoisted(() => ({ resolveSafeOutboundDestination: vi.fn() }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/repositories/leads-postgres", () => ({ getLeadForTenant: vi.fn() }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ getOpportunityForTenant: vi.fn() }));
vi.mock("@/lib/storage/file-storage", () => fileMocks);
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
}));
vi.mock("@/lib/server/outbound-request-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/outbound-request-guard")>()),
  resolveSafeOutboundDestination: guardMocks.resolveSafeOutboundDestination,
}));

import { callStatusLabel, callSummary, dispositionNotes, formatCallDuration } from "@/lib/server/record-feed";
import { readCallRecordingMediaForTenant } from "@/lib/server/call-recordings";
import { safeOutboundFetchBytes } from "@/lib/server/safe-fetch";

const admin = { id: "admin-1", tenantId: "tenant-a", isTenantAdmin: true };

describe("call one-line summary", () => {
  it("formats talk time", () => {
    expect(formatCallDuration(8)).toBe("8 s");
    expect(formatCallDuration(200)).toBe("3 min 20 s");
    expect(formatCallDuration(120)).toBe("2 min");
    expect(formatCallDuration(3900)).toBe("1 h 5 min");
    expect(formatCallDuration(0)).toBeNull();
    expect(formatCallDuration(null)).toBeNull();
  });

  it("reads direction and talk time; unknown parts are left out", () => {
    expect(callSummary({ direction: "OUTBOUND", duration: 91 })).toBe("Outgoing call · 1 min 31 s");
    expect(callSummary({ direction: "INBOUND", duration: 0 })).toBe("Incoming call");
    expect(callSummary({ direction: null, duration: null })).toBe("Call");
  });

  it("says the dialler's status in words", () => {
    expect(["completed", "no-answer", "in progress", "BUSY", "missed"].map(callStatusLabel)).toEqual(["Answered", "No answer", "In progress", "Busy", "Missed"]);
    expect(callStatusLabel("rejected_by-agent")).toBe("Rejected by agent");
    expect(callStatusLabel(null)).toBeNull();
  });

  it("leaves the outcome out of a disposition's notes (it is the entry's outcome)", () => {
    expect(dispositionNotes("Outcome: Follow up > Later\nNotes: Call after exams")).toBe("Notes: Call after exams");
    expect(dispositionNotes("Outcome: Follow up")).toBeNull();
  });
});

describe("recording playback", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
    fileMocks.readPrivateFile.mockReset();
    guardMocks.resolveSafeOutboundDestination.mockReset().mockImplementation(async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 }] }));
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("streams the dialler's public link through the server, with its audio type", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "call-1", status: "completed", duration: 60, recordingUrl: "https://recordings.mcube.com/a/MC-1.wav", agentId: "x", leadId: null, opportunityId: null });
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "application/octet-stream" } }));
    const media = await readCallRecordingMediaForTenant(admin, "call-1", "PLAY");
    expect(media.bytes.length).toBe(3);
    expect(media.contentType).toBe("audio/wav");
    expect(media.extension).toBe("wav");
    expect(guardMocks.resolveSafeOutboundDestination).toHaveBeenCalledWith("https://recordings.mcube.com/a/MC-1.wav");
  });

  it("still plays a recording the CRM stored", async () => {
    const key = "telephony/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222.mp3";
    dbMocks.queryOne.mockResolvedValueOnce({ id: "call-1", status: "completed", duration: 60, recordingUrl: `vps://${key}`, agentId: "x", leadId: null, opportunityId: null });
    fileMocks.readPrivateFile.mockResolvedValueOnce(Buffer.from("mp3"));
    expect(await readCallRecordingMediaForTenant(admin, "call-1", "DOWNLOAD")).toEqual({ bytes: Buffer.from("mp3"), contentType: "audio/mpeg", extension: "mp3" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says so when the dialler doesn't return the recording", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "call-1", status: "completed", duration: 60, recordingUrl: "https://recordings.mcube.com/gone.mp3", agentId: "x", leadId: null, opportunityId: null });
    fetchMock.mockResolvedValueOnce(new Response("not found", { status: 404 }));
    await expect(readCallRecordingMediaForTenant(admin, "call-1", "PLAY")).rejects.toThrow("RECORDING_FETCH_FAILED");
  });

  it("checks every redirect hop with the guard, and refuses an oversized file", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://storage.example.com/rec.mp3" } }))
      .mockResolvedValueOnce(new Response(new Uint8Array(10), { status: 200 }));
    const result = await safeOutboundFetchBytes("https://recordings.mcube.com/r/1", { maxResponseBytes: 100 });
    expect(result.finalUrl).toBe("https://storage.example.com/rec.mp3");
    expect(guardMocks.resolveSafeOutboundDestination.mock.calls.map((call) => call[0])).toEqual(["https://recordings.mcube.com/r/1", "https://storage.example.com/rec.mp3"]);
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(200), { status: 200 }));
    await expect(safeOutboundFetchBytes("https://recordings.mcube.com/r/2", { maxResponseBytes: 100 })).rejects.toThrow("OUTBOUND_RESPONSE_TOO_LARGE");
  });
});

describe("change history as a table", () => {
  it("renders Field | Old value | New value", () => {
    const source = readFileSync("src/components/record-feed/feed-row.tsx", "utf8");
    expect(source).toContain(">Field</th>");
    expect(source).toContain(">Old value</th>");
    expect(source).toContain(">New value</th>");
  });
});
