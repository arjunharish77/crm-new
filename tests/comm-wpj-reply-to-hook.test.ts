import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-J: WP-G's Reply-To confirmation link is delivered as a PLATFORM system message
// (one PlatformMessageIntent, purpose SYSTEM_SECURITY_NOTICE), never as a tenant send (whose sealed
// snapshot the workspace's admins could open and use to confirm a mailbox they don't own).

const intents = vi.hoisted(() => ({ createPlatformMessageIntent: vi.fn(), PLATFORM_SYSTEM_MAX_TTL_MS: 24 * 3600_000 }));
const producer = vi.hoisted(() => ({ handoffForIntent: vi.fn() }));
const senders = vi.hoisted(() => ({ setReplyToConfirmationHook: vi.fn() }));
vi.mock("@/lib/server/comm-intents", () => intents);
vi.mock("@/lib/server/comm-platform-producer", () => producer);
vi.mock("@/lib/server/comm-senders", () => senders);
vi.mock("@/lib/server/platform-email-templates", () => ({
  platformAppBaseUrl: () => "https://app.example.test",
  escapeHtml: (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
}));
vi.mock("@/lib/server/comm-operation-support", () => ({ withPlatformOwnerTransaction: vi.fn() }));

import { createReplyToConfirmationHook, renderReplyToConfirmation, REPLY_TO_CONFIRM_TEMPLATE_ID } from "@/lib/server/comm-reply-to-confirmation";

const url = "https://app.example.test/reply-to/confirm#token=rt1.k1.abc";
const expiresAt = new Date(Date.now() + 72 * 3600_000);

describe("Reply-To confirmation hook", () => {
  beforeEach(() => {
    intents.createPlatformMessageIntent.mockReset().mockResolvedValue({ id: "pmi_1", route: "SES", status: "QUEUED", duplicate: false, smtp: null });
    producer.handoffForIntent.mockReset().mockReturnValue({ route: "INTENT", initialStatus: "QUEUED", afterCommit: async () => ({ status: "QUEUED" }) });
  });

  it("is registered on import", () => {
    expect(senders.setReplyToConfirmationHook).toHaveBeenCalledWith(expect.any(Function));
  });

  it("renders a plain notice with the link on the app's own host; workspace names can't inject", () => {
    const rendered = renderReplyToConfirmation({ workspaceName: "Acme {{x}}\r\n<script>", confirmUrl: url, expiresAt });
    expect(rendered.text).toContain(url);
    expect(rendered.text).not.toMatch(/\{\{|\r/);
    expect(rendered.html).not.toContain("<script>");
    expect(() => renderReplyToConfirmation({ workspaceName: "A", confirmUrl: "https://evil.test/reply-to/confirm#token=x", expiresAt })).toThrow("REPLY_TO_CONFIRM_LINK_INVALID");
  });

  it("writes one platform SYSTEM intent for the requesting admin (expiry within the SYSTEM limit) and reports QUEUED", async () => {
    const query = vi.fn(async () => ({ rows: [{ requestedBy: "admin_1", workspaceName: "Acme" }], rowCount: 1 }));
    const hook = createReplyToConfirmationHook({ ownerTransaction: async work => work({ query } as never) });
    expect(await hook({ tenantId: "t1", replyToId: "r1", address: "office@gmail.example", confirmUrl: url, expiresAt })).toBe("QUEUED");
    const input = (intents.createPlatformMessageIntent.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(input).toMatchObject({ purpose: "SYSTEM_SECURITY_NOTICE", subjectUserId: "admin_1", subjectTenantId: "t1", recipient: "office@gmail.example", templateId: REPLY_TO_CONFIRM_TEMPLATE_ID, tokenExpiresAt: null });
    expect(input.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);
    expect(input.idempotencyKey).toMatch(/^reply-to:r1:/);
    expect((query.mock.calls[0] as unknown as [string])[0]).toMatch(/state = 'PENDING'/);
  });

  it("no PENDING row (revoked meanwhile): nothing is written; suppressed or failed: NOT_SENT", async () => {
    const empty = createReplyToConfirmationHook({ ownerTransaction: async work => work({ query: async () => ({ rows: [], rowCount: 0 }) } as never) });
    expect(await empty({ tenantId: "t1", replyToId: "r1", address: "a@b.example", confirmUrl: url, expiresAt })).toBe("NOT_SENT");
    expect(intents.createPlatformMessageIntent).not.toHaveBeenCalled();
    producer.handoffForIntent.mockReturnValueOnce({ route: "INTENT", initialStatus: "NOT_SENT", afterCommit: async () => ({ status: "NOT_SENT" }) });
    const hook = createReplyToConfirmationHook({ ownerTransaction: async work => work({ query: async () => ({ rows: [{ requestedBy: "a", workspaceName: null }], rowCount: 1 }) } as never) });
    expect(await hook({ tenantId: "t1", replyToId: "r2", address: "a@b.example", confirmUrl: url, expiresAt })).toBe("NOT_SENT");
    producer.handoffForIntent.mockReturnValueOnce({ route: "INTENT", initialStatus: null, afterCommit: async () => ({ status: "SENT" }) });
    expect(await hook({ tenantId: "t1", replyToId: "r3", address: "a@b.example", confirmUrl: url, expiresAt })).toBe("QUEUED");
  });
});
