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
const authMocks = vi.hoisted(() => ({ requireInternalUser: vi.fn() }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/safe-fetch", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/safe-fetch")>()), safeOutboundFetch: safeFetch.safeOutboundFetch }));
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  isModuleEnabledForTenant: vi.fn(async () => true),
}));
vi.mock("@/lib/server/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/rate-limit")>()),
  checkRateLimitWithAlert: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("@/lib/server/entitlements", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/entitlements")>()), assertFeatureEnabled: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/auth", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/auth")>()), requireInternalUser: authMocks.requireInternalUser }));

import { createHmac } from "node:crypto";
import { WEBHOOK_EVENT_TYPES, processWebhookOutbox } from "@/lib/server/webhook-outbox";
import { SAMPLE_SECRET_PLACEHOLDER, WEBHOOK_SAMPLE_RECORDS, subscriptionWebhookSamples } from "@/lib/server/webhook-samples";
import { POST as automationSample } from "@/app/api/automations/webhook-sample/route";
import { buildAutomationWebhookPayload } from "@/lib/repositories/automations-postgres";
import { LEAD_COLUMNS } from "@/lib/repositories/leads-postgres";
import { CASE_COLUMNS } from "@/lib/repositories/cases-postgres";

async function captureDeliveredBody(eventType: string, payload: unknown, phoneFormat: string) {
  dbMocks.query.mockResolvedValueOnce([{ id: "outbox-1" }]);
  dbMocks.queryOne.mockImplementationOnce(async () => ({ id: "outbox-1", tenantId: "tenant-1", subscriptionId: "sub-1", eventType, eventVersion: 1, payload, retryCount: 0 }));
  dbMocks.queryOne.mockResolvedValueOnce({ id: "sub-1", url: "https://example.com/hook", secret: null, isActive: true, phoneFormat });
  safeFetch.safeOutboundFetch.mockResolvedValue({ status: 200, ok: true, headers: new Headers(), text: "", truncated: false });
  await processWebhookOutbox(5);
  return safeFetch.safeOutboundFetch.mock.calls[0][1].body as string;
}

describe("webhook sample payloads", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset().mockResolvedValue(null);
    dbMocks.execute.mockReset().mockResolvedValue(1);
    safeFetch.safeOutboundFetch.mockReset();
    authMocks.requireInternalUser.mockReset().mockResolvedValue({ id: "user-1", tenantId: "tenant-1", isTenantAdmin: true });
  });

  it("has a sample for every event type", async () => {
    const samples = await subscriptionWebhookSamples("tenant-1", "E164");
    expect(samples.map((sample) => sample.eventType).sort()).toEqual([...WEBHOOK_EVENT_TYPES].sort());
  });

  it("sends exactly the sample body for the sample record", async () => {
    const delivered = await captureDeliveredBody("LEAD_CREATED", WEBHOOK_SAMPLE_RECORDS.LEAD_CREATED, "E164");
    const sample = (await subscriptionWebhookSamples("tenant-1", "E164")).find((item) => item.eventType === "LEAD_CREATED")!;
    expect(delivered).toBe(sample.body);
  });

  it("formats phones in the chosen format and adds phoneFormats", async () => {
    const body = JSON.parse((await subscriptionWebhookSamples("tenant-1", "NATIONAL")).find((item) => item.eventType === "LEAD_CREATED")!.body);
    expect(body.data.phone).toBe("9876543210");
    expect(body.data.phoneFormats.e164).toBe("+919876543210");
  });

  it("carries every column the producers select, so a new column is noticed", () => {
    const keys = (columns: string) => columns.split(",").map((part) => part.trim().replace(/^"|"$/g, ""));
    for (const key of keys(LEAD_COLUMNS)) expect(WEBHOOK_SAMPLE_RECORDS.LEAD_CREATED).toHaveProperty(key);
    for (const key of keys(CASE_COLUMNS)) expect(WEBHOOK_SAMPLE_RECORDS.CASE_CREATED).toHaveProperty(key);
    expect(WEBHOOK_SAMPLE_RECORDS.STAGE_CHANGED).toHaveProperty("toStageName");
  });

  it("shows signing headers and a curl that signs with openssl, never a real secret", async () => {
    const sample = (await subscriptionWebhookSamples("tenant-1", "E164"))[0];
    expect(sample.headers["x-webhook-signature"]).toBe(createHmac("sha256", SAMPLE_SECRET_PLACEHOLDER).update(`${sample.headers["x-webhook-timestamp"]}.${sample.body}`).digest("hex"));
    expect(sample.headers["x-webhook-event"]).toBe(sample.eventType);
    expect(sample.curl).toContain("openssl dgst -sha256 -hmac 'YOUR_WEBHOOK_SECRET'");
    expect(sample.curl).toContain('-H "x-webhook-signature: $SIG"');
    expect(sample.curl).toContain('-H "x-webhook-timestamp: $TS"');
  });

  describe("automation webhook step sample", () => {
    const call = (body: unknown) => automationSample(new Request("http://localhost/api/automations/webhook-sample", { method: "POST", body: JSON.stringify(body) }));

    it("builds the body with the step's own payload builder and headers", async () => {
      const response = await call({ url: "https://example.com/hook", method: "POST", phoneFormat: "E164", entityType: "LEAD" });
      const sample = await response.json();
      const record = WEBHOOK_SAMPLE_RECORDS.LEAD_CREATED;
      const expected = await buildAutomationWebhookPayload({ id: "user-1", tenantId: "tenant-1" }, "LEAD", String(record.id), record, { phoneFormat: "E164" });
      expect(sample.body).toBe(JSON.stringify(expected));
      expect(sample.method).toBe("POST");
      expect(sample.headers["x-webhook-event"]).toBe("AUTOMATION_WEBHOOK");
      expect(sample.headers["content-type"]).toBe("application/json");
      expect(JSON.parse(sample.body).record.phone).toBe("+919876543210");
      expect(sample.curl).toContain("curl -X POST 'https://example.com/hook'");
    });

    it("has no body for a GET step", async () => {
      const sample = await (await call({ url: "https://example.com/hook", method: "GET" })).json();
      expect(sample.body).toBeNull();
      expect(sample.headers["content-type"]).toBeUndefined();
    });

    it("refuses an unknown phone format", async () => {
      expect((await call({ method: "POST", phoneFormat: "BOGUS" })).status).toBe(400);
    });
  });
});
