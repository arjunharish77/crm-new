import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
const contacts = vi.hoisted(() => ({
  getRecordContactAddresses: vi.fn(),
  recipientMatchesRecord: (_c: string, recipient: string, known: { emails: string[] }) => known.emails.includes(recipient.trim().toLowerCase()),
}));
vi.mock("@/lib/server/record-contacts", () => contacts);
const { queueCommunicationForTenant, createPrivilegedActionRequest } = vi.hoisted(() => ({
  queueCommunicationForTenant: vi.fn(async (..._args: unknown[]) => ({ id: "outbox-1", status: "QUEUED" })),
  createPrivilegedActionRequest: vi.fn(async (..._args: unknown[]) => ({ id: "request-1" })),
}));
vi.mock("@/lib/server/communications", () => ({ queueCommunicationForTenant }));
vi.mock("@/lib/server/privileged-actions", () => ({ createPrivilegedActionRequest }));

import { sendManualRecordMessage } from "@/lib/server/manual-messages";

const rep = { id: "rep-1", tenantId: "tenant-1" };
const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };
const body = { channel: "EMAIL", recipient: "parent@example.com", body: "Hello", entityType: "LEAD", entityId: "lead-1" };

describe("one-off record messages", () => {
  beforeEach(() => {
    db.queryOne.mockReset().mockResolvedValue(null); // no AI settings row -> approval off
    contacts.getRecordContactAddresses.mockReset().mockResolvedValue({ emails: ["parent@example.com"], phones: [] });
    queueCommunicationForTenant.mockClear();
    createPrivilegedActionRequest.mockClear();
  });

  it("queues only the allowed fields, as a MANUAL send about the record", async () => {
    await sendManualRecordMessage(rep, {
      ...body,
      sourceType: "MARKETING_CAMPAIGN", providerConfigId: "other", scheduledAt: "2030-01-01", fallback: { channel: "SMS" }, deliveryControls: {},
    });
    expect(queueCommunicationForTenant).toHaveBeenCalledWith(rep, {
      channel: "EMAIL", recipient: "parent@example.com", subject: null, body: "Hello",
      sourceType: "MANUAL", sourceId: "lead-1", entityType: "LEAD", entityId: "lead-1", expandSnippets: true,
    });
  });

  it("requires a lead or opportunity", async () => {
    await expect(sendManualRecordMessage(rep, { ...body, entityType: undefined })).rejects.toThrow("MESSAGE_RECORD_REQUIRED");
    await expect(sendManualRecordMessage(rep, { ...body, entityType: "CASE" })).rejects.toThrow("MESSAGE_RECORD_REQUIRED");
    expect(queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  it("refuses a record the user can't open and a recipient that isn't on the record", async () => {
    contacts.getRecordContactAddresses.mockRejectedValueOnce(new Error("RECORD_NOT_FOUND"));
    await expect(sendManualRecordMessage(rep, body)).rejects.toThrow("RECORD_NOT_FOUND");
    await expect(sendManualRecordMessage(rep, { ...body, recipient: "stranger@example.com" })).rejects.toThrow("RECIPIENT_NOT_ON_RECORD");
    expect(queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  it("sends a non-admin's message for approval when the workspace requires it", async () => {
    db.queryOne.mockResolvedValue({ approvalRequiredForExternalSends: true });
    const outcome = await sendManualRecordMessage(rep, body);
    expect(outcome).toEqual({ pendingApproval: true, requestId: "request-1" });
    expect(createPrivilegedActionRequest).toHaveBeenCalledWith(rep, expect.objectContaining({
      tenantId: "tenant-1", actionType: "AI_EXTERNAL_SEND", targetType: "LEAD", targetId: "lead-1",
      payload: expect.objectContaining({ source: "MANUAL", recipient: "parent@example.com", body: "Hello" }),
    }));
    expect(queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  it("lets a workspace admin (an approver) send directly", async () => {
    db.queryOne.mockResolvedValue({ approvalRequiredForExternalSends: true });
    await sendManualRecordMessage(admin, body);
    expect(createPrivilegedActionRequest).not.toHaveBeenCalled();
    expect(queueCommunicationForTenant).toHaveBeenCalledTimes(1);
  });
});
