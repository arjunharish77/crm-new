import { describe, expect, it, vi } from "vitest";

// Only the words are tested here; the database side is in scripts/whatsapp-smoke.ts.
vi.mock("@/lib/db/query", () => ({ query: vi.fn(async () => []) }));
vi.mock("@/lib/server/whatsapp/access", () => ({ inTenant: vi.fn(), requireWhatsApp: vi.fn(), WhatsAppError: class extends Error {} }));
vi.mock("@/lib/server/whatsapp/conversations", () => ({
  toChatMessage: (_user: unknown, row: any) => ({
    id: row.id, providerId: row.providerMessageId, direction: row.direction, kind: row.kind, body: row.body, replyTo: null, status: row.status, error: null, automatic: row.source === "AUTOMATION",
    senderName: row.senderName, at: row.occurredAt, deliveredAt: row.deliveredAt, readAt: row.readAt,
    template: row.templateSnapshot ? { name: row.templateSnapshot.name ?? null, buttons: [] } : null, file: row.media ? { name: row.media.fileName ?? null, type: null, size: null, state: "READY" } : null,
  }),
}));

import { timelineEntry, timelineLine, type TimelineMessage } from "@/lib/server/whatsapp/timeline";

const at = (minute: number) => new Date(`2026-12-25T10:${String(minute).padStart(2, "0")}:00Z`);
const row = (extra: Partial<TimelineMessage> = {}): TimelineMessage => ({
  id: "m1", activityId: "a1", conversationId: "c1", direction: "OUT", kind: "TEXT", body: "Fees are due on Friday.\nPlease confirm.", media: null, templateSnapshot: null, replyToProviderId: null, providerMessageId: "p1",
  status: "READ", errorCode: null, source: "USER", senderName: "Nikhil", occurredAt: at(0), sentAt: at(0), deliveredAt: at(1), readAt: at(5), numberPhone: "+91 80 4500 0000", numberName: "Admissions", leadName: "Priya", ...extra,
});
const user = { id: "u1", tenantId: "t1" };
const labels = (entry: ReturnType<typeof timelineEntry>) => entry.details.map((detail) => detail.label);

describe("the one line of a WhatsApp message on the Activity tab", () => {
  it("is the first line of the text, the template's name, or the kind of file", () => {
    expect(timelineLine({ kind: "TEXT", body: "\n Hello there \nmore", template: null, file: null })).toBe("Hello there");
    expect(timelineLine({ kind: "TEMPLATE", body: "Hello Priya", template: { name: "fee_reminder", buttons: [] }, file: null })).toBe("Template: Fee reminder");
    expect(timelineLine({ kind: "IMAGE", body: null, template: null, file: { name: "receipt.jpg", type: null, size: null, state: "READY" } })).toBe("Photo: receipt.jpg");
    expect(timelineLine({ kind: "DOCUMENT", body: "Signed form", template: null, file: { name: "form.pdf", type: null, size: null, state: "READY" } })).toBe("File: form.pdf · Signed form");
    expect(timelineLine({ kind: "AUDIO", body: null, template: null, file: { name: null, type: null, size: null, state: "READY" } })).toBe("Voice message");
  });
});

describe("a WhatsApp message's entry on the Activity tab", () => {
  it("says how far a sent message got, with the time of each step and who sent it", () => {
    const entry = timelineEntry(user, row(), true);
    expect(entry.outcome).toEqual({ label: "Read", tone: "success" });
    expect(entry.excerpt).toBe("Fees are due on Friday.");
    expect(entry.by).toMatchObject({ text: "Nikhil", isPerson: true });
    expect(labels(entry)).toEqual(["Direction", "Message", "Sent from", "Sent by", "Sent", "Delivered", "Read"]);
    expect(entry.details.find((detail) => detail.label === "Read")).toMatchObject({ type: "DATETIME", value: at(5).toISOString() });
    expect(entry.whatsapp).toMatchObject({ chatId: "c1", message: { id: "m1", at: at(0).toISOString() } });
  });

  it("says when a message was received, from the lead", () => {
    const entry = timelineEntry(user, row({ direction: "IN", status: "RECEIVED", source: "CUSTOMER", senderName: null, sentAt: null, deliveredAt: null, readAt: null, body: "hello" }), true);
    expect([entry.outcome.label, entry.excerpt, entry.by.text]).toEqual(["Received", "hello", "From the lead"]);
    expect(labels(entry)).toEqual(["Direction", "Message", "Received on", "Received"]);
  });

  it("says why a message wasn't delivered, and marks one an automation sent", () => {
    const failed = timelineEntry(user, row({ status: "FAILED", errorCode: "NOT_REACHABLE", deliveredAt: null, readAt: null, source: "AUTOMATION", senderName: null }), true);
    expect(failed.outcome).toEqual({ label: "Not delivered", tone: "danger" });
    expect(failed.by).toMatchObject({ text: "Automation", isPerson: false });
    expect(String(failed.details.find((detail) => detail.label === "Not delivered")?.value)).toMatch(/WhatsApp/);
  });

  it("shows only how far it got to someone who may not read chats", () => {
    const entry = timelineEntry(user, row({ kind: "TEMPLATE", templateSnapshot: { name: "fee_reminder" } }), false);
    expect([entry.outcome.label, entry.excerpt, entry.whatsapp]).toEqual(["Read", null, undefined]);
    expect(labels(entry)).toEqual(["Direction", "Sent from", "Sent by", "Sent", "Delivered", "Read"]);
    expect(JSON.stringify(entry)).not.toContain("Fees are due");
  });
});
