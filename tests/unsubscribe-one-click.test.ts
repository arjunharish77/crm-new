import { describe, expect, it, vi } from "vitest";

const executeMock = vi.fn(async (..._args: any[]) => 1);
vi.mock("@/lib/db/query", () => ({
  queryOne: vi.fn(async () => ({ id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "parent@example.com", entityType: "LEAD", entityId: "lead-1" })),
  execute: executeMock,
}));
vi.mock("@/lib/server/marketing-journeys", () => ({
  setPreferenceForRecord: vi.fn(async () => undefined),
  cancelPendingJourneyStepsForRecord: vi.fn(async () => undefined),
}));

describe("RFC 8058 one-click unsubscribe", () => {
  it("opts the record out of email when a mail provider posts List-Unsubscribe=One-Click", async () => {
    const { POST } = await import("@/app/api/public/unsubscribe/[outboxId]/route");
    const response = await POST(
      new Request("https://crm.example.com/api/public/unsubscribe/outbox-1", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      }),
      { params: Promise.resolve({ outboxId: "outbox-1" }) },
    );
    expect(response.status).toBe(200);
    const consentInsert = executeMock.mock.calls.find(([sql]) => String(sql).includes('insert into "CommunicationConsent"'));
    expect(consentInsert?.[1]).toEqual(expect.arrayContaining(["tenant-1", "LEAD", "lead-1", "EMAIL"]));
  });

  it("also suppresses the address on that channel so duplicates and opportunities stop too", async () => {
    executeMock.mockClear();
    const { POST } = await import("@/app/api/public/unsubscribe/[outboxId]/route");
    await POST(new Request("https://crm.example.com/api/public/unsubscribe/outbox-1", { method: "POST", body: "{}" }), { params: Promise.resolve({ outboxId: "outbox-1" }) });
    const suppression = executeMock.mock.calls.find(([sql]) => String(sql).includes('insert into "CommunicationSuppression"'));
    expect(suppression?.[1]).toEqual(expect.arrayContaining(["tenant-1", "EMAIL", "parent@example.com"]));
  });
});
