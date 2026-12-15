import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-L: the history modal service and route (permission filtering, tenant scope,
// sandbox document, unavailable states, BCC and technical details for admins only, no-store) and
// the notification-settings route (Tenant Admin, strict body).

const tx = vi.hoisted(() => ({ rows: [] as any[], events: [] as any[], lastValues: [] as unknown[] }));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_ctx: unknown, fn: (client: unknown) => Promise<unknown>) => fn({
    query: vi.fn(async (sql: string, values: unknown[]) => {
      if (String(sql).includes('from "CommunicationOutbox" o')) {
        tx.lastValues = values;
        return { rows: tx.rows.filter(row => row.tenantId === values[0] && row.id === values[1]) };
      }
      if (String(sql).includes('from "CommunicationMessageEvent"')) return { rows: tx.events };
      return { rows: [] };
    }),
  })),
}));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn(), requireTenantAdmin: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/crm", () => ({ assertRecordVisibleForUser: vi.fn() }));
vi.mock("@/lib/server/comm-sent-snapshots", () => ({ readSentSnapshot: vi.fn() }));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: vi.fn(async () => undefined) }));

import { getMessageHistoryForUser, MessageHistoryError } from "@/lib/server/comm-message-history";
import { SnapshotError } from "@/lib/communication-snapshots/format";
import { GET as historyRoute } from "@/app/api/communications/messages/[messageRef]/history/route";
import { GET as getSettings, PUT as putSettings } from "@/app/api/communications/notification-settings/route";

const row = {
  id: "m1", tenantId: "t1", status: "SENT", deliveryState: "DELIVERED", category: "MARKETING", createdAt: "2026-12-08T10:30:00Z", acceptedAt: "2026-12-08T10:31:00Z",
  entityType: "LEAD", entityId: "lead-1", entryPoint: "INDIVIDUAL", actorKind: "USER", templateId: "tpl-1", providerMessageId: "ses-123", consentPurposeKey: "newsletter",
  consentBasis: "RECORDED_CONSENT", creditReservationId: "res-00001", snapshotId: "snap0000000000000001", contentSha256: "a".repeat(64), needsManualDecision: false, error: null,
  attempts: 1, sendingDomainId: "dom-1", latestEventAt: "2026-12-08T10:32:00Z", latestEventType: "DELIVERY",
};
const token = `pt1.k1.${"T".repeat(48)}`;
const document = {
  subject: "Admissions open", html: `<p>Hello</p><script>alert(1)</script><img src="https://track.test/p.gif"><a href="https://crm.test/preferences/${token}">Preferences</a>`,
  text: `Hello\nhttps://crm.test/preferences/${token}`,
  headers: { from: "Acme <a@acme.test>", to: ["lead@example.test"], cc: [], bcc: ["audit@acme.test"], replyTo: [], listUnsubscribe: "<#unsubscribe-link-removed>", listUnsubscribePost: null },
  compliance: { footerHtml: null, footerText: null },
};
const available = { available: true, snapshotId: "snap0000000000000001", messageRef: "m1", category: "MARKETING", createdAt: "x", expiresAt: "y", sha256: "a", content: document };

const admin = { id: "u-admin", tenantId: "t1", isTenantAdmin: true };
const member = { id: "u-member", tenantId: "t1", isTenantAdmin: false, role: { permissions: { modules: { activities: "read" } } } };
const noActivities = { id: "u-x", tenantId: "t1", isTenantAdmin: false, role: { permissions: { modules: { activities: "none" } } } };

beforeEach(() => {
  tx.rows = [row];
  tx.events = [{ id: "e1", outboxId: "m1", source: "LIFECYCLE", eventType: "QUEUED", bounceType: null, detailCode: null, occurredAt: "2026-12-08T10:30:00Z", isSimulator: false }];
});

describe("getMessageHistoryForUser", () => {
  it("admin: events, inert sandbox document, BCC and technical details", async () => {
    const readSnapshot = vi.fn(async () => available) as never;
    const history = await getMessageHistoryForUser(admin, "m1", { readSnapshot, assertRecordVisible: vi.fn() });
    expect(tx.lastValues).toEqual(["t1", "m1"]); // the workspace comes from the viewer
    expect(history.events.map(e => e.label)).toEqual(["Queued"]);
    expect(history.message).toMatchObject({ outcome: "DELIVERED", latest: { type: "DELIVERY", label: "Delivered" }, entity: { type: "LEAD", id: "lead-1" } });
    if (!history.content.available) throw new Error("expected content");
    expect(history.content.bcc).toEqual(["audit@acme.test"]);
    expect(history.content.previewDocument).toContain("Content-Security-Policy");
    expect(history.content.previewDocument).not.toMatch(/<script|track\.test|pt1\.k1/);
    expect(history.content.text).not.toContain(token);
    expect(history.technical).toMatchObject({ providerMessageId: "ses-123", creditReservationId: "res-00001" });
  });

  it("a member who can open the record: content without BCC, no technical details", async () => {
    const visible = vi.fn(async () => undefined);
    const history = await getMessageHistoryForUser(member as never, "m1", { readSnapshot: vi.fn(async () => available) as never, assertRecordVisible: visible });
    expect(visible).toHaveBeenCalledWith(member, "LEAD", "lead-1");
    if (!history.content.available) throw new Error("expected content");
    expect(history.content.bcc).toEqual([]);
    expect(history.technical).toBeNull();
  });

  it("not found when the record isn't visible, the Activities module is off, or the message is another workspace's", async () => {
    const readSnapshot = vi.fn(async () => available) as never;
    await expect(getMessageHistoryForUser(member as never, "m1", { readSnapshot, assertRecordVisible: vi.fn(async () => { throw new Error("RECORD_NOT_FOUND"); }) })).rejects.toBeInstanceOf(MessageHistoryError);
    await expect(getMessageHistoryForUser(noActivities as never, "m1", { readSnapshot, assertRecordVisible: vi.fn() })).rejects.toBeInstanceOf(MessageHistoryError);
    await expect(getMessageHistoryForUser({ ...admin, tenantId: "t2" }, "m1", { readSnapshot, assertRecordVisible: vi.fn() })).rejects.toBeInstanceOf(MessageHistoryError);
    await expect(getMessageHistoryForUser(admin, "../etc", { readSnapshot, assertRecordVisible: vi.fn() })).rejects.toBeInstanceOf(MessageHistoryError);
    expect(readSnapshot).not.toHaveBeenCalled(); // nothing opened, nothing audited, for a refused viewer
  });

  it("a record-less message is admin-only", async () => {
    tx.rows = [{ ...row, entityType: null, entityId: null }];
    await expect(getMessageHistoryForUser(member as never, "m1", { readSnapshot: vi.fn() as never, assertRecordVisible: vi.fn() })).rejects.toBeInstanceOf(MessageHistoryError);
  });

  it("unavailable states are explicit, never a re-render", async () => {
    for (const reason of ["EXPIRED", "PENDING", "INTEGRITY_FAILED", "DECRYPT_FAILED"] as const) {
      const history = await getMessageHistoryForUser(admin, "m1", { readSnapshot: vi.fn(async () => ({ available: false, reason })) as never, assertRecordVisible: vi.fn() });
      expect(history.content).toEqual({ available: false, reason });
    }
    const missing = await getMessageHistoryForUser(admin, "m1", { readSnapshot: vi.fn(async () => { throw new SnapshotError("SNAPSHOT_NOT_FOUND"); }) as never, assertRecordVisible: vi.fn() });
    expect(missing.content).toEqual({ available: false, reason: "MISSING" });
  });
});

describe("routes", () => {
  it("history: 404 (same as missing) with no-store when refused; 401 when signed out", async () => {
    auth.requireCurrentUser.mockResolvedValue({ ...admin, tenantId: "t2" });
    const refused = await historyRoute(new Request("http://localhost/api/communications/messages/m1/history"), { params: Promise.resolve({ messageRef: "m1" }) });
    expect(refused.status).toBe(404);
    expect(refused.headers.get("cache-control")).toBe("no-store");
    auth.requireCurrentUser.mockRejectedValue(new Error("UNAUTHORIZED"));
    expect((await historyRoute(new Request("http://localhost/x"), { params: Promise.resolve({ messageRef: "m1" }) })).status).toBe(401);
  });

  it("notification settings: admins only, strict body, no-store", async () => {
    auth.requireTenantAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await getSettings(new Request("http://localhost/x"))).status).toBe(403);
    auth.requireTenantAdmin.mockResolvedValue(admin);
    const got = await getSettings(new Request("http://localhost/x"));
    expect(got.status).toBe(200);
    expect(got.headers.get("cache-control")).toBe("no-store");
    expect((await got.json()).settings).toMatchObject({ notifySenderOnBounce: true, lowCreditThreshold: 100 });
    const bad = await putSettings(new Request("http://localhost/x", { method: "PUT", body: JSON.stringify({ tenantId: "t2" }) }));
    expect(bad.status).toBe(400);
    const ok = await putSettings(new Request("http://localhost/x", { method: "PUT", body: JSON.stringify({ notifySenderOnBounce: false, lowCreditThreshold: 10 }) }));
    expect(ok.status).toBe(200);
    expect((await ok.json()).settings).toMatchObject({ notifySenderOnBounce: false, lowCreditThreshold: 10 });
  });
});
