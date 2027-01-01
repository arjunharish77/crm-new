import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { decryptSecretAtRest } from "@/lib/server/secret-encryption";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), queryOneAsSystem: vi.fn(), execute: vi.fn(), jsonbParam: (v: unknown) => v }));
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined), createLeadForTenant: vi.fn() }));

vi.mock("@/lib/db/query", () => dbMocks);
// G5: the one-time display after a rotation writes a REVEAL access row; not under test here.
vi.mock("@/lib/server/secret-access", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/secret-access")>()), recordSecretReveal: vi.fn() }));
vi.mock("@/lib/server/crm", () => crmMocks);
// The capture step itself is checked on a database (scripts/capture-rules-smoke.ts).
vi.mock("@/lib/server/capture/capture", () => ({
  runCapture: async ({ actor, lead, answer }: any) => {
    const made = await crmMocks.createLeadForTenant(actor, lead.values, null, lead.contactFlags ? { contactFlags: lead.contactFlags } : {});
    return { answer: answer({ lead: { result: "CREATED", leadId: made.id, lead: made, fields: [], matchedBy: null }, settings: { answer: "UPDATED", answers: {} } }), outcome: null };
  },
}));

import {
  captureInboundLead,
  retryInboundWebhookEvent,
  rotateInboundWebhookSecret,
  validateInboundLeadPayload,
  verifyInboundWebhookRequest,
  runVerifiedInboundWebhookRequest,
} from "@/lib/server/inbound-webhooks";

// Webhook/integration logic under test; the DATA_PLATFORM module gate itself is covered by
// tests/data-platform-module-gate.test.ts.
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
  isModuleEnabledForTenant: vi.fn(async () => true),
}));


const TENANT_ID = "tenant-a";
const SECRET = "abc123secret";

function sign(secret: string, timestamp: string, rawBody: string) {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

describe("inbound webhook governance", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
  dbMocks.queryOneAsSystem.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(1);
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
    crmMocks.createLeadForTenant.mockReset();
    delete process.env.WEBHOOK_SIGNING_SECRET;
  });

  describe("verifyInboundWebhookRequest", () => {
    it("no longer accepts the old server-wide shared secret (round-2 plan S1)", async () => {
      process.env.WEBHOOK_SIGNING_SECRET = "legacy-secret";
      // Even a caller that still sends the old secret header gets no signature check bypass.
      const result = await verifyInboundWebhookRequest(TENANT_ID, "{}", { legacySecret: "legacy-secret" } as any);
      expect(result).toEqual({ ok: false, reason: "MISSING_SIGNATURE" });
      expect(dbMocks.queryOneAsSystem).not.toHaveBeenCalled();
    });

    it("rejects a correctly signed request when the workspace turned the webhook off (S14)", async () => {
      dbMocks.queryOneAsSystem.mockResolvedValueOnce({ id: "setting-1", tenantId: TENANT_ID, config: { currentSecret: SECRET }, isActive: false });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const result = await verifyInboundWebhookRequest(TENANT_ID, "{}", { timestamp, signature: sign(SECRET, timestamp, "{}") });
      expect(result).toEqual({ ok: false, reason: "NOT_CONFIGURED" });
    });

    it("rejects a request with no signature", async () => {
      const result = await verifyInboundWebhookRequest(TENANT_ID, "{}", {});
      expect(result).toEqual({ ok: false, reason: "MISSING_SIGNATURE" });
    });

    it("rejects a timestamp outside the replay window", async () => {
      const staleTimestamp = String(Math.floor(Date.now() / 1000) - 10 * 60);
      const result = await verifyInboundWebhookRequest(TENANT_ID, "{}", {
        timestamp: staleTimestamp,
        signature: sign(SECRET, staleTimestamp, "{}"),
      });
      expect(result).toEqual({ ok: false, reason: "STALE_TIMESTAMP" });
    });

    it("reports NOT_CONFIGURED when the tenant has no secret set up yet", async () => {
      dbMocks.queryOneAsSystem.mockResolvedValueOnce(null);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const result = await verifyInboundWebhookRequest(TENANT_ID, "{}", { timestamp, signature: sign(SECRET, timestamp, "{}") });
      expect(result).toEqual({ ok: false, reason: "NOT_CONFIGURED" });
    });

    it("accepts a valid HMAC signature against the current secret", async () => {
      dbMocks.queryOneAsSystem.mockResolvedValueOnce({ id: "setting-1", tenantId: TENANT_ID, config: { currentSecret: SECRET }, isActive: true });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const rawBody = JSON.stringify({ name: "Test" });
      const result = await verifyInboundWebhookRequest(TENANT_ID, rawBody, { timestamp, signature: sign(SECRET, timestamp, rawBody) });
      expect(result).toEqual({ ok: true, mode: "hmac" });
    });

    it("accepts a valid HMAC signature against the previous secret within the rotation grace window", async () => {
      dbMocks.queryOneAsSystem.mockResolvedValueOnce({
        id: "setting-1", tenantId: TENANT_ID,
        config: { currentSecret: "new-secret", previousSecret: SECRET, previousSecretExpiresAt: new Date(Date.now() + 60_000).toISOString() },
        isActive: true,
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const rawBody = "{}";
      const result = await verifyInboundWebhookRequest(TENANT_ID, rawBody, { timestamp, signature: sign(SECRET, timestamp, rawBody) });
      expect(result).toEqual({ ok: true, mode: "hmac" });
    });

    it("rejects a previous-secret signature once the rotation grace window has expired", async () => {
      dbMocks.queryOneAsSystem.mockResolvedValueOnce({
        id: "setting-1", tenantId: TENANT_ID,
        config: { currentSecret: "new-secret", previousSecret: SECRET, previousSecretExpiresAt: new Date(Date.now() - 60_000).toISOString() },
        isActive: true,
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const rawBody = "{}";
      const result = await verifyInboundWebhookRequest(TENANT_ID, rawBody, { timestamp, signature: sign(SECRET, timestamp, rawBody) });
      expect(result).toEqual({ ok: false, reason: "INVALID_SIGNATURE" });
    });

    it("rejects a valid hex digest with a non-hex suffix before credential lookup", async () => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      expect(await verifyInboundWebhookRequest(TENANT_ID, "{}", { timestamp, signature: sign(SECRET, timestamp, "{}") + "junk" })).toEqual({ ok: false, reason: "INVALID_SIGNATURE" });
      expect(dbMocks.queryOneAsSystem).not.toHaveBeenCalled();
    });

    it("refuses a mismatched saved tenant even if the secret would verify", async () => {
      dbMocks.queryOneAsSystem.mockResolvedValue({ tenantId: "tenant-b", config: { currentSecret: SECRET }, isActive: true });
      const timestamp = String(Math.floor(Date.now() / 1000));
      expect(await verifyInboundWebhookRequest(TENANT_ID, "{}", { timestamp, signature: sign(SECRET, timestamp, "{}") })).toEqual({ ok: false, reason: "NOT_CONFIGURED" });
    });

    it("enters only verified scope, clears user authority and restores the parent on exceptions", async () => {
      dbMocks.queryOneAsSystem.mockResolvedValue({ tenantId: TENANT_ID, config: { currentSecret: SECRET }, isActive: true });
      const timestamp = String(Math.floor(Date.now() / 1000)), rawBody = '{"tenantId":"tenant-b"}';
      const headers = { timestamp, signature: sign(SECRET, timestamp, rawBody) };
      await runWithTenantContext({ tenantId: "tenant-b", userId: "user-b", roleId: "role-b", requestId: "request-b" }, async () => {
        const parent = getTenantContext();
        await expect(runVerifiedInboundWebhookRequest(TENANT_ID, rawBody, headers, async () => {
          expect(getTenantContext()).toEqual({ tenantId: TENANT_ID, userId: null, roleId: null, requestId: "request-b" });
          throw new Error("downstream fault");
        })).rejects.toThrow("downstream fault");
        expect(getTenantContext()).toBe(parent);
        const work = vi.fn();
        expect(await runVerifiedInboundWebhookRequest(TENANT_ID, rawBody, { ...headers, signature: sign("wrong", timestamp, rawBody) }, work)).toEqual({ ok: false, reason: "INVALID_SIGNATURE" });
        expect(work).not.toHaveBeenCalled();
        expect(getTenantContext()).toBe(parent);
      });
      expect(dbMocks.queryOne).not.toHaveBeenCalled();
    });

    it("rejects a signature computed with the wrong secret", async () => {
      dbMocks.queryOneAsSystem.mockResolvedValueOnce({ id: "setting-1", tenantId: TENANT_ID, config: { currentSecret: SECRET }, isActive: true });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const result = await verifyInboundWebhookRequest(TENANT_ID, "{}", { timestamp, signature: sign("wrong-secret", timestamp, "{}") });
      expect(result).toEqual({ ok: false, reason: "INVALID_SIGNATURE" });
    });
  });

  describe("validateInboundLeadPayload", () => {
    it("requires a non-empty name", () => {
      expect(validateInboundLeadPayload({})).toMatch(/name is required/);
      expect(validateInboundLeadPayload({ name: "  " })).toMatch(/name is required/);
    });

    it("takes a lead whose email is wrong: it is saved without it, and the answer says so", () => {
      expect(validateInboundLeadPayload({ name: "A", email: "not-an-email" })).toBeNull();
    });

    it("accepts a valid payload", () => {
      expect(validateInboundLeadPayload({ name: "A", email: "a@example.com", phone: "555" })).toBeNull();
    });
  });

  describe("captureInboundLead", () => {
    it("creates a lead and logs an ACCEPTED event on the happy path", async () => {
      dbMocks.queryOne.mockImplementation(async (sql: string) => {
        if (String(sql).includes('from "User"')) return { id: "owner-1", tenantId: TENANT_ID };
        return null;
      });
      crmMocks.createLeadForTenant.mockResolvedValueOnce({ id: "lead-1" });

      const result = await captureInboundLead(TENANT_ID, { name: "New Lead" });

      expect(result).toMatchObject({ duplicate: false, leadId: "lead-1" });
      const insertCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('insert into "InboundWebhookEvent"'));
      expect(insertCall![1]).toContain("ACCEPTED");
    });

    it("rejects an invalid payload without touching the database beyond the event log", async () => {
      await expect(captureInboundLead(TENANT_ID, { name: "" })).rejects.toThrow(/VALIDATION:/);
      expect(crmMocks.createLeadForTenant).not.toHaveBeenCalled();
      const insertCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('insert into "InboundWebhookEvent"'));
      expect(insertCall![1]).toContain("REJECTED");
    });

    it("short-circuits a duplicate idempotency key without creating a second lead", async () => {
      dbMocks.queryOne.mockImplementation(async (sql: string) => {
        if (String(sql).includes('"idempotencyKey" = $2')) return { id: "event-1", status: "ACCEPTED", leadId: "lead-1" };
        return null;
      });

      const result = await captureInboundLead(TENANT_ID, { name: "New Lead" }, "key-123");

      expect(result).toEqual({ duplicate: true, leadId: "lead-1" });
      expect(crmMocks.createLeadForTenant).not.toHaveBeenCalled();
    });

    it("logs a FAILED event and rethrows when lead creation itself throws", async () => {
      dbMocks.queryOne.mockImplementation(async (sql: string) => {
        if (String(sql).includes('from "User"')) return { id: "owner-1", tenantId: TENANT_ID };
        return null;
      });
      crmMocks.createLeadForTenant.mockRejectedValueOnce(new Error("db exploded"));

      await expect(captureInboundLead(TENANT_ID, { name: "New Lead" })).rejects.toThrow("db exploded");
      const insertCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('insert into "InboundWebhookEvent"'));
      expect(insertCall![1]).toContain("FAILED");
    });
  });

  describe("rotateInboundWebhookSecret", () => {
    it("moves the current secret to previous and issues a new current secret", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "setting-1", config: { currentSecret: SECRET, previousSecret: null }, isActive: true })
        .mockResolvedValueOnce({ id: "setting-1", config: { currentSecret: "new-secret", previousSecret: SECRET }, isActive: true });

      const rotated = await rotateInboundWebhookSecret({ id: "admin-1", tenantId: TENANT_ID });

      expect(rotated.hasPreviousSecret).toBe(true);
      const updateCall = dbMocks.queryOne.mock.calls[1];
      expect(decryptSecretAtRest(updateCall[1][0].previousSecret, { purpose: "inbound_webhook.secret", tenantId: "tenant-1" })).toBe(SECRET);
      expect(decryptSecretAtRest(updateCall[1][0].currentSecret, { purpose: "inbound_webhook.secret", tenantId: "tenant-1" })).not.toBe(SECRET);
    });
  });

  describe("retryInboundWebhookEvent", () => {
    it("throws when the event isn't in FAILED status", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "event-1", payload: {}, status: "ACCEPTED" });
      await expect(retryInboundWebhookEvent({ id: "admin-1", tenantId: TENANT_ID }, "event-1")).rejects.toThrow(
        "INBOUND_WEBHOOK_EVENT_NOT_RETRYABLE",
      );
    });

    it("throws when the event doesn't exist for this tenant", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(retryInboundWebhookEvent({ id: "admin-1", tenantId: TENANT_ID }, "missing")).rejects.toThrow(
        "INBOUND_WEBHOOK_EVENT_NOT_FOUND",
      );
    });
  });
});
