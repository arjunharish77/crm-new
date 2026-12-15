import { describe, expect, it, vi } from "vitest";

// P2 WP-H: the new consent model's mirrors and legacy check (covered by tests/comm-wph-*.test.ts).
const wph = vi.hoisted(() => ({ mirrorLegacyConsent: vi.fn(async () => null), mirrorLegacySuppression: vi.fn(async () => ({ created: true })), legacyPreferenceBlock: vi.fn(async () => null) }));
vi.mock("@/lib/server/comm-preferences", () => wph);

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
    // P2 WP-H: the old link lands in the new consent model too (record opt-out + address suppression).
    expect(wph.mirrorLegacyConsent).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1", entityType: "LEAD", entityId: "lead-1", channel: "EMAIL", status: "OPTED_OUT", source: "LEGACY_LINK" }));
    expect(wph.mirrorLegacySuppression).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1", address: "parent@example.com", source: "LEGACY_LINK" }));
  });

  it("also suppresses the address on that channel so duplicates and opportunities stop too", async () => {
    executeMock.mockClear();
    const { POST } = await import("@/app/api/public/unsubscribe/[outboxId]/route");
    await POST(new Request("https://crm.example.com/api/public/unsubscribe/outbox-1", { method: "POST", body: "{}" }), { params: Promise.resolve({ outboxId: "outbox-1" }) });
    const suppression = executeMock.mock.calls.find(([sql]) => String(sql).includes('insert into "CommunicationSuppression"'));
    expect(suppression?.[1]).toEqual(expect.arrayContaining(["tenant-1", "EMAIL", "parent@example.com"]));
  });
});
