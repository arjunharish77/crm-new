// Keep delivery tests independent of real DNS; destination guard has its own security tests.
vi.mock("node:dns/promises", () => ({ default: { lookup: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]) } }));
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const safeFetch = vi.hoisted(() => ({ safeOutboundFetch: vi.fn() }));
const notificationMocks = vi.hoisted(() => ({ createUserNotification: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/notifications", () => notificationMocks);
vi.mock("@/lib/server/safe-fetch", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/safe-fetch")>()), safeOutboundFetch: safeFetch.safeOutboundFetch }));
const automationWebhook = vi.hoisted(() => ({ callAutomationWebhook: vi.fn() }));
vi.mock("@/lib/server/automation-webhook", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/automation-webhook")>()),
  callAutomationWebhook: automationWebhook.callAutomationWebhook,
}));
const dispositionPush = vi.hoisted(() => ({ deliverDispositionPush: vi.fn() }));
vi.mock("@/lib/server/telephony-disposition-push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/telephony-disposition-push")>()),
  deliverDispositionPush: dispositionPush.deliverDispositionPush,
}));
const reply = (status: number, text = "") => ({ status, ok: status >= 200 && status < 300, headers: new Headers(), text, truncated: false });

import {
  enqueueAutomationWebhookDelivery,
  enqueueWebhookEvent,
  listWebhookDeliveriesForSubscription,
  processWebhookOutbox,
  sendTestWebhookDelivery,
} from "@/lib/server/webhook-outbox";

// Webhook/integration logic under test; the DATA_PLATFORM module gate itself is covered by
// tests/data-platform-module-gate.test.ts.
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
  isModuleEnabledForTenant: vi.fn(async () => true),
}));


const TENANT_ID = "tenant-a";

describe("outbound webhook governance", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(1);
    notificationMocks.createUserNotification.mockReset().mockResolvedValue(undefined);
    safeFetch.safeOutboundFetch.mockReset();
  });

  describe("enqueueWebhookEvent", () => {
    it("inserts one WebhookOutbox row per active subscription listening for the event", async () => {
      dbMocks.query.mockResolvedValueOnce([{ id: "sub-1" }, { id: "sub-2" }]);

      await enqueueWebhookEvent(TENANT_ID, "LEAD_CREATED", { id: "lead-1" });

      expect(dbMocks.execute).toHaveBeenCalledTimes(2);
      expect(dbMocks.execute.mock.calls[0][0]).toContain('insert into "WebhookOutbox"');
      expect(dbMocks.execute.mock.calls[0][1][2]).toBe("sub-1");
      expect(dbMocks.execute.mock.calls[1][1][2]).toBe("sub-2");
    });

    it("does nothing when no active subscription is listening for the event", async () => {
      dbMocks.query.mockResolvedValueOnce([]);
      await enqueueWebhookEvent(TENANT_ID, "LEAD_CREATED", {});
      expect(dbMocks.execute).not.toHaveBeenCalled();
    });

    it("does nothing when tenantId is null", async () => {
      await enqueueWebhookEvent(null, "LEAD_CREATED", {});
      expect(dbMocks.query).not.toHaveBeenCalled();
    });
  });

  describe("processWebhookOutbox", () => {
    function mockClaimedRow(overrides: Partial<Record<string, unknown>> = {}) {
      dbMocks.query.mockResolvedValueOnce([{ id: "outbox-1" }]);
      dbMocks.queryOne.mockImplementationOnce(async () => ({
        id: "outbox-1",
        tenantId: TENANT_ID,
        subscriptionId: "sub-1",
        eventType: "LEAD_CREATED",
        eventVersion: 1,
        payload: { id: "lead-1" },
        retryCount: 0,
        ...overrides,
      }));
    }

    it("marks a delivery DELIVERED on a successful response", async () => {
      mockClaimedRow();
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: "s3cret", isActive: true });
      safeFetch.safeOutboundFetch.mockResolvedValue(reply(200, "ok"));

      const result = await processWebhookOutbox(5);

      expect(result.processed).toBe(1);
      const updateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes("status = 'DELIVERED'"));
      expect(updateCall).toBeTruthy();
    });

    it("applies the subscription phone format before signing and sending", async () => {
      mockClaimedRow({ payload: { id: "lead-1", phone: "+91-9876543210" } });
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: "s3cret", isActive: true, phoneFormat: "DIGITS" });
      const fetchMock = safeFetch.safeOutboundFetch.mockResolvedValue(reply(200, "ok"));
      await processWebhookOutbox(5);
      const request = fetchMock.mock.calls[0][1];
      expect(JSON.parse(request.body).data.phone).toBe("919876543210");
      const { createHmac } = await import("node:crypto");
      expect(request.headers["x-webhook-signature"]).toBe(createHmac("sha256", "s3cret").update(`${request.headers["x-webhook-timestamp"]}.${request.body}`).digest("hex"));
    });

    it("adds phoneFormats siblings next to a valid phone and signs that exact body", async () => {
      mockClaimedRow({ payload: { phone: "+919876543210", notes: "+91\u2026", other: { phone: "12345" } } });
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: "s3cret", isActive: true, phoneFormat: "E164" });
      const fetchMock = safeFetch.safeOutboundFetch.mockResolvedValue(reply(200, "ok"));
      await processWebhookOutbox(5);
      const request = fetchMock.mock.calls[0][1];
      expect(JSON.parse(request.body).data).toEqual({
        phone: "+919876543210",
        phoneFormats: { e164: "+919876543210", dashed: "+91-9876543210", digits: "919876543210", national: "9876543210", countryCode: "+91", countryCodeDigits: "91", nationalDial: "09876543210" },
        notes: "+91\u2026",
        other: { phone: "12345" },
      });
      const { createHmac } = await import("node:crypto");
      expect(request.headers["x-webhook-signature"]).toBe(createHmac("sha256", "s3cret").update(`${request.headers["x-webhook-timestamp"]}.${request.body}`).digest("hex"));
    });

    it("defaults a subscription without a phone format to E.164", async () => {
      mockClaimedRow({ payload: { phone: "+91-9876543210" } });
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: "s3cret", isActive: true });
      const fetchMock = safeFetch.safeOutboundFetch.mockResolvedValue(reply(200, "ok"));
      await processWebhookOutbox(5);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body).data.phone).toBe("+919876543210");
    });

    it("signs the request with HMAC when the subscription has a secret", async () => {
      mockClaimedRow();
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: "s3cret", isActive: true });
      const fetchMock = safeFetch.safeOutboundFetch.mockResolvedValue(reply(200, "ok"));

      await processWebhookOutbox(5);

      const [, options] = fetchMock.mock.calls[0];
      expect(options.headers["x-webhook-signature"]).toBeTruthy();
      expect(options.headers["x-webhook-timestamp"]).toBeTruthy();
    });

    it("signs with the opened secret when the stored one is sealed", async () => {
      const { sealSecret } = await import("@/lib/server/secret-encryption");
      const { createHmac } = await import("crypto");
      mockClaimedRow();
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: sealSecret("s3cret", { purpose: "webhook_subscription.secret", tenantId: "tenant-1" }), isActive: true });
      const fetchMock = safeFetch.safeOutboundFetch.mockResolvedValue(reply(200, "ok"));
      await processWebhookOutbox(5);
      const [, options] = fetchMock.mock.calls[0];
      const expected = createHmac("sha256", "s3cret").update(`${options.headers["x-webhook-timestamp"]}.${options.body}`).digest("hex");
      expect(options.headers["x-webhook-signature"]).toBe(expected);
    });

    it("schedules a retry with backoff when delivery fails and attempts remain", async () => {
      mockClaimedRow({ retryCount: 1 });
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: null, isActive: true });
      safeFetch.safeOutboundFetch.mockResolvedValue(reply(500, "server error"));

      await processWebhookOutbox(5);

      const updateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes("status = 'PENDING'"));
      expect(updateCall).toBeTruthy();
      expect(updateCall![1][0]).toBe(2); // retryCount incremented
      expect(notificationMocks.createUserNotification).not.toHaveBeenCalled();
    });

    it("marks the delivery terminally FAILED and notifies once retries are exhausted", async () => {
      mockClaimedRow({ retryCount: 4 }); // next attempt would be #5, the MAX_ATTEMPTS
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: null, isActive: true });
      dbMocks.queryOne.mockResolvedValueOnce({ id: "owner-1" }); // tenant owner lookup for the notification
      safeFetch.safeOutboundFetch.mockRejectedValue(new Error("ECONNREFUSED"));

      await processWebhookOutbox(5);

      const updateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes("status = 'FAILED'"));
      expect(updateCall).toBeTruthy();
      expect(notificationMocks.createUserNotification).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: TENANT_ID, userId: "owner-1", title: "Webhook delivery failing" }),
      );
    });

    it("cancels a delivery whose subscription was paused or deleted before it ran", async () => {
      mockClaimedRow();
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: null, isActive: false });
      const fetchMock = safeFetch.safeOutboundFetch;

      await processWebhookOutbox(5);

      expect(fetchMock).not.toHaveBeenCalled();
      const updateCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes("status = 'CANCELLED'"));
      expect(updateCall).toBeTruthy();
    });

    it("does not process a row that another worker tick already claimed", async () => {
      dbMocks.query.mockResolvedValueOnce([{ id: "outbox-1" }]);
      dbMocks.queryOne.mockResolvedValueOnce(null); // atomic claim failed
      const fetchMock = safeFetch.safeOutboundFetch;

      const result = await processWebhookOutbox(5);

      expect(result.processed).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    // F14 fix (WP10): a row claimed into SENDING previously had no expiry at all, so a worker
    // crash between the claim and deliverOne's final status update left it stuck in SENDING
    // forever with no recovery path. The due-row query must now also select an abandoned SENDING
    // row (lease expired), and the claim itself must accept reclaiming it.
    it("selects a SENDING row whose lease has expired, alongside PENDING-and-due rows", async () => {
      mockClaimedRow();
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: null, isActive: true });
      safeFetch.safeOutboundFetch.mockResolvedValue(reply(200, "ok"));

      await processWebhookOutbox(5);

      const dueSql = String(dbMocks.query.mock.calls[0][0]);
      expect(dueSql).toContain("w.status = 'SENDING' and w.\"leaseExpiresAt\" is not null and w.\"leaseExpiresAt\" <= $1");
    });

    it("the claim itself accepts either a due PENDING row or a SENDING row with an expired lease, setting a fresh lease", async () => {
      mockClaimedRow();
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: null, isActive: true });
      safeFetch.safeOutboundFetch.mockResolvedValue(reply(200, "ok"));

      await processWebhookOutbox(5);

      const claimSql = String(dbMocks.queryOne.mock.calls[0][0]);
      expect(claimSql).toContain("status = 'PENDING' or (status = 'SENDING' and \"leaseExpiresAt\" is not null and \"leaseExpiresAt\" <= $2)");
      expect(claimSql).toContain('"leaseExpiresAt" = $1');
    });

    it("clears the lease on every terminal/retry status transition, not just on a fresh claim", async () => {
      mockClaimedRow({ retryCount: 1 });
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: null, isActive: true });
      safeFetch.safeOutboundFetch.mockResolvedValue(reply(500, "server error"));

      await processWebhookOutbox(5);

      const retryUpdate = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes("status = 'PENDING'"));
      expect(String(retryUpdate![0])).toContain('"leaseExpiresAt" = null');
    });
  });

  describe("automation webhook steps sent in the background", () => {
    const attempt = (ok: boolean, status: number | null, code: string | null) => ({ ok, status, code, at: "2026-12-03T10:00:00.000Z", durationMs: 12 });
    const claimAutomationRow = (overrides: Record<string, unknown> = {}) => {
      dbMocks.query.mockResolvedValueOnce([{ id: "delivery-1" }]);
      dbMocks.queryOne.mockImplementationOnce(async () => ({
        id: "delivery-1", tenantId: TENANT_ID, subscriptionId: null, eventType: "AUTOMATION_WEBHOOK", eventVersion: 1,
        payload: { entityType: "LEAD", entityId: "lead-1", record: { id: "lead-1" } }, retryCount: 0,
        automationId: "automation-1", automationExecutionId: "run-1", automationNodeId: "w", targetUrl: "https://hooks.example.com/in", httpMethod: "POST",
        ...overrides,
      }));
    };
    const outboxUpdate = (status: string) => dbMocks.execute.mock.calls.find((call) => String(call[0]).startsWith(`update "WebhookOutbox" set status = '${status}'`));

    beforeEach(() => automationWebhook.callAutomationWebhook.mockReset());

    it("queues a delivery on the caller's transaction, pointing back at the run and the step", async () => {
      const client = { query: vi.fn() };
      const id = await enqueueAutomationWebhookDelivery(
        { tenantId: TENANT_ID, automationId: "automation-1", executionId: "run-1", nodeId: "w", url: "https://hooks.example.com/in", method: "POST", payload: { entityType: "LEAD" } },
        client as any,
      );
      const [sql, params, usedClient] = dbMocks.execute.mock.calls[0];
      expect(String(sql)).toContain('insert into "WebhookOutbox"');
      expect(String(sql)).toContain("'AUTOMATION_WEBHOOK'");
      expect(params).toEqual([id, TENANT_ID, { entityType: "LEAD" }, expect.any(String), "automation-1", "run-1", "w", "https://hooks.example.com/in", "POST"]);
      expect(usedClient).toBe(client);
    });

    it("delivers with the delivery id as x-webhook-id, logs the attempt, and never looks up a subscription", async () => {
      claimAutomationRow();
      automationWebhook.callAutomationWebhook.mockResolvedValueOnce(attempt(true, 200, null));
      expect(await processWebhookOutbox(5)).toEqual({ processed: 1 });
      expect(automationWebhook.callAutomationWebhook).toHaveBeenCalledWith({
        url: "https://hooks.example.com/in", method: "POST",
        body: JSON.stringify({ entityType: "LEAD", entityId: "lead-1", record: { id: "lead-1" } }), deliveryId: "delivery-1",
      });
      expect(dbMocks.queryOne.mock.calls.some((call) => String(call[0]).includes('from "WebhookSubscription"'))).toBe(false);
      expect(JSON.parse(outboxUpdate("DELIVERED")![1][2])).toEqual({ attempt: 1, at: "2026-12-03T10:00:00.000Z", durationMs: 12, httpStatus: 200, result: "DELIVERED" });
    });

    it("a retry after a lost lease carries the same delivery id", async () => {
      for (const retryCount of [0, 1]) {
        claimAutomationRow({ retryCount });
        automationWebhook.callAutomationWebhook.mockResolvedValueOnce(attempt(false, 503, "AUTOMATION_WEBHOOK_HTTP_503"));
        await processWebhookOutbox(5);
      }
      expect(automationWebhook.callAutomationWebhook.mock.calls.map((call) => call[0].deliveryId)).toEqual(["delivery-1", "delivery-1"]);
    });

    it("retries with back-off: after try 1 in 1 minute, after try 4 in 40 minutes", async () => {
      for (const [retryCount, minutes] of [[0, 1], [3, 40]] as const) {
        dbMocks.execute.mockClear();
        claimAutomationRow({ retryCount });
        automationWebhook.callAutomationWebhook.mockResolvedValueOnce(attempt(false, 503, "AUTOMATION_WEBHOOK_HTTP_503"));
        const before = Date.now();
        await processWebhookOutbox(5);
        const retry = outboxUpdate("PENDING")!;
        expect(retry[1][0]).toBe(retryCount + 1);
        const delayMs = new Date(retry[1][1]).getTime() - before;
        expect(delayMs).toBeGreaterThanOrEqual(minutes * 60_000 - 1000);
        expect(delayMs).toBeLessThanOrEqual(minutes * 60_000 + 1000);
        expect(JSON.parse(retry[1][4])).toMatchObject({ attempt: retryCount + 1, httpStatus: 503, result: "AUTOMATION_WEBHOOK_HTTP_503" });
      }
      expect(notificationMocks.createUserNotification).not.toHaveBeenCalled();
    });

    it("after the fifth failed try: FAILED, the run's history says so, and every workspace admin is notified", async () => {
      claimAutomationRow({ retryCount: 4 });
      automationWebhook.callAutomationWebhook.mockResolvedValueOnce(attempt(false, null, "AUTOMATION_WEBHOOK_TIMEOUT"));
      dbMocks.queryOne.mockResolvedValueOnce({ name: "Send enquiries to ERP" });
      dbMocks.query.mockResolvedValueOnce([{ id: "admin-1" }, { id: "admin-2" }]);
      await processWebhookOutbox(5);
      expect(outboxUpdate("FAILED")![1][0]).toBe(5);
      const runUpdate = dbMocks.execute.mock.calls.find((call) => String(call[0]).startsWith('update "AutomationExecution"'));
      expect(runUpdate![1]).toEqual(["AUTOMATION_WEBHOOK_DELIVERY_FAILED:5:AUTOMATION_WEBHOOK_TIMEOUT", "run-1", TENANT_ID]);
      const adminQuery = dbMocks.query.mock.calls.find((call) => String(call[0]).includes('join "Role" r'));
      expect(String(adminQuery![0])).toContain("'admin' = 'full'");
      expect(notificationMocks.createUserNotification).toHaveBeenCalledTimes(2);
      expect(notificationMocks.createUserNotification).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT_ID, userId: "admin-1", title: "Automation webhook not delivered", category: "INTEGRATIONS",
        data: { type: "automations.webhookDeliveryFailed", automationId: "automation-1", executionId: "run-1", deliveryId: "delivery-1" },
      }));
      expect(notificationMocks.createUserNotification.mock.calls[0][0].message).toBe(
        "\"Send enquiries to ERP\" couldn't send a webhook to hooks.example.com after 5 tries. The webhook didn't answer within 10 seconds. The automation's run history lists each try.",
      );
    });

    it("a refused address fails at once (waiting won't make it allowed)", async () => {
      claimAutomationRow();
      automationWebhook.callAutomationWebhook.mockResolvedValueOnce(attempt(false, null, "AUTOMATION_WEBHOOK_UNSAFE_URL"));
      dbMocks.queryOne.mockResolvedValueOnce({ name: "Hook" });
      dbMocks.query.mockResolvedValueOnce([]);
      await processWebhookOutbox(5);
      expect(outboxUpdate("FAILED")![1][0]).toBe(1);
      expect(outboxUpdate("PENDING")).toBeUndefined();
    });

    it("is cancelled, not sent, when the workspace switched Automations off", async () => {
      const entitlements = await import("@/lib/server/module-entitlements");
      vi.mocked(entitlements.isModuleEnabledForTenant).mockResolvedValueOnce(false);
      claimAutomationRow();
      await processWebhookOutbox(5);
      expect(automationWebhook.callAutomationWebhook).not.toHaveBeenCalled();
      expect(outboxUpdate("CANCELLED")).toBeDefined();
    });
  });

  describe("call outcomes for the dialler", () => {
    it("hands a TELEPHONY_DISPOSITION row to the outcome push, not to a subscription or automation delivery", async () => {
      dispositionPush.deliverDispositionPush.mockReset().mockResolvedValue(undefined);
      automationWebhook.callAutomationWebhook.mockReset();
      dbMocks.query.mockResolvedValueOnce([{ id: "ob-1" }]);
      const row = {
        id: "ob-1", tenantId: TENANT_ID, subscriptionId: null, eventType: "TELEPHONY_DISPOSITION", eventVersion: 1,
        payload: { dispositionId: "d-1", callLogId: "log-1" }, retryCount: 0, targetUrl: null,
      };
      dbMocks.queryOne.mockImplementationOnce(async () => row);
      expect(await processWebhookOutbox(5)).toEqual({ processed: 1 });
      expect(dispositionPush.deliverDispositionPush).toHaveBeenCalledWith(row);
      expect(automationWebhook.callAutomationWebhook).not.toHaveBeenCalled();
      expect(safeFetch.safeOutboundFetch).not.toHaveBeenCalled();
      expect(dbMocks.queryOne.mock.calls.some((call) => String(call[0]).includes('from "WebhookSubscription"'))).toBe(false);
    });
  });

  describe("delivery goes through safeOutboundFetch", () => {
    it("a subscription delivery passes its timeout and size cap, and a refused address is a failed attempt", async () => {
      dbMocks.query.mockResolvedValueOnce([{ id: "outbox-1" }]);
      dbMocks.queryOne.mockImplementationOnce(async () => ({ id: "outbox-1", tenantId: TENANT_ID, subscriptionId: "sub-1", eventType: "LEAD_CREATED", eventVersion: 1, payload: { id: "lead-1" }, retryCount: 0 }));
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "http://127.0.0.1/hook", secret: null, isActive: true });
      const { UnsafeDestinationError } = await import("@/lib/server/outbound-request-guard");
      safeFetch.safeOutboundFetch.mockRejectedValueOnce(new UnsafeDestinationError("blocked"));
      await processWebhookOutbox(5);
      expect(safeFetch.safeOutboundFetch.mock.calls[0][2]).toEqual({ timeoutMs: 15_000, maxResponseBytes: 2048 });
      const retry = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes("status = 'PENDING'"));
      expect(retry![1][4]).toBeTruthy();
    });
  });

  describe("listWebhookDeliveriesForSubscription", () => {
    it("scopes the query to the subscription and the requesting tenant", async () => {
      dbMocks.query.mockResolvedValueOnce([{ id: "outbox-1", status: "DELIVERED" }]);
      const deliveries = await listWebhookDeliveriesForSubscription({ id: "user-1", tenantId: TENANT_ID }, "sub-1", 10);
      expect(deliveries).toHaveLength(1);
      expect(dbMocks.query.mock.calls[0][1]).toEqual(["sub-1", TENANT_ID, 10]);
    });
  });

  describe("sendTestWebhookDelivery", () => {
    it("throws when the subscription doesn't belong to this tenant", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(sendTestWebhookDelivery({ id: "user-1", tenantId: TENANT_ID }, "sub-1")).rejects.toThrow(
        "WEBHOOK_SUBSCRIPTION_NOT_FOUND",
      );
    });

    it("sends a real signed request and returns the live response without writing to WebhookOutbox", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: "s3cret", events: ["LEAD_CREATED"] });
      safeFetch.safeOutboundFetch.mockResolvedValue(reply(200, "received"));

      const result = await sendTestWebhookDelivery({ id: "user-1", tenantId: TENANT_ID }, "sub-1");

      expect(result.httpStatus).toBe(200);
      expect(result.error).toBeNull();
      expect(result.request.headers["x-webhook-signature"]).toBeTruthy();
      expect(dbMocks.execute).not.toHaveBeenCalled();
    });
  });
});
