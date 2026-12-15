import { beforeEach, describe, expect, it, vi } from "vitest";

// P2 WP-H: the new consent model's mirrors and legacy check (covered by tests/comm-wph-*.test.ts).
const wph = vi.hoisted(() => ({ mirrorLegacyConsent: vi.fn(async () => null), mirrorLegacySuppression: vi.fn(async () => ({ created: true })), legacyPreferenceBlock: vi.fn(async () => null) }));
vi.mock("@/lib/server/comm-preferences", () => wph);

const db = vi.hoisted(() => ({
  config: null as any,
  outbox: null as any,
  seen: null as any,
  inserts: [] as any[][],
  providerRows: [] as any[],
  outboxLookups: [] as any[][],
  systemWrites: [] as { sql: string; params: any[] }[],
  tokenWrites: [] as any[][],
}));
const queryOneImpl = async (sql: string, params: any[] = []) => {
  if (sql.includes('insert into "CommunicationProviderConfig"')) {
    db.tokenWrites.push(params);
    return { id: params[0], tenantId: params[1], channel: params[2], name: params[4], config: {}, secretConfig: {}, isActive: true, webhookToken: params[10], inserted: true };
  }
  if (sql.includes('update "CommunicationProviderConfig"') && sql.includes('"webhookToken"')) {
    db.tokenWrites.push(params);
    return { id: params[1], tenantId: params[0], channel: "SMS", name: "n", config: {}, secretConfig: {}, isActive: true, webhookToken: params[3] };
  }
  if (sql.includes('from "CommunicationProviderConfig" where id = $1')) return db.config && db.config.id === params[0] ? db.config : null;
  if (sql.includes('from "CommunicationOutbox"') && sql.includes('"providerMessageId" = $2')) {
    db.outboxLookups.push(params);
    return db.outbox;
  }
  if (sql.includes('from "CommunicationDeliveryEvent"') && sql.includes('"eventType" = $3')) return db.seen;
  if (sql.includes('insert into "CommunicationDeliveryEvent"')) {
    db.inserts.push(params);
    return { id: "event-1", tenantId: params[1], outboxId: params[2], channel: params[3], eventType: params[4], providerMessageId: params[5], entityType: params[7], entityId: params[8] };
  }
  return null;
};
vi.mock("@/lib/db/query", () => ({
  query: vi.fn(async (sql: string) => (sql.includes('from "CommunicationProviderConfig"') ? db.providerRows : [])),
  queryOne: vi.fn(queryOneImpl),
  queryOneAsSystem: vi.fn(queryOneImpl),
  queryAsSystem: vi.fn(async () => []),
  execute: vi.fn(async () => 1),
  executeAsSystem: vi.fn(async (sql: string, params: any[] = []) => { db.systemWrites.push({ sql, params }); return 1; }),
  jsonbParam: (v: unknown) => JSON.stringify(v),
}));
// G5 §3.6: the one-time display of a new/replaced webhook URL writes a REVEAL row.
const access = vi.hoisted(() => ({ recordSecretReveal: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/secret-access", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/secret-access")>()), ...access }));
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
const runAutomationsForEvent = vi.fn(async () => []);
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ updateMessageActivityForEvent: vi.fn(async () => undefined), createMessageActivity: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeOutboundUrl: vi.fn(async () => undefined),
  assertSafeSmtpDestination: vi.fn(),
  UnsafeDestinationError: class extends Error {},
}));

const TOKEN = "a".repeat(64);
beforeEach(() => {
  db.config = { id: "provider-1", tenantId: "tenant-1", channel: "WHATSAPP", isActive: true, webhookToken: TOKEN };
  db.outbox = { id: "outbox-1", entityType: "LEAD", entityId: "lead-1" };
  db.seen = null;
  db.inserts = [];
  db.outboxLookups = [];
  db.systemWrites = [];
  db.tokenWrites = [];
  db.providerRows = [];
  runAutomationsForEvent.mockClear();
  access.recordSecretReveal.mockClear();
  process.env.APP_URL = "https://crm.example.com";
});

describe("provider webhook per connector", () => {
  it("refuses a wrong token and writes nothing", async () => {
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await expect(recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: "b".repeat(64), payload: { status: "delivered" } }))
      .resolves.toEqual({ ok: false, reason: "INVALID_TOKEN" });
    await expect(recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: "short", payload: {} }))
      .resolves.toEqual({ ok: false, reason: "INVALID_TOKEN" });
    expect(db.inserts).toHaveLength(0);
  });

  it("refuses an unknown connector and a turned-off one", async () => {
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await expect(recordProviderWebhookForConfig({ providerConfigId: "nope", token: TOKEN, payload: {} })).resolves.toEqual({ ok: false, reason: "NOT_FOUND" });
    db.config.isActive = false;
    await expect(recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: TOKEN, payload: {} })).resolves.toEqual({ ok: false, reason: "INACTIVE" });
  });

  it("takes the workspace from the connector and the record from the outbox row, never from the body", async () => {
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    const result = await recordProviderWebhookForConfig({
      providerConfigId: "provider-1",
      token: TOKEN,
      payload: { providerMessageId: "wamid.1", status: "delivered", tenantId: "tenant-2", entityType: "OPPORTUNITY", entityId: "victim" },
    });
    expect(result).toEqual({ ok: true, eventId: "event-1", duplicate: false });
    const [, tenantId, outboxId, channel, eventType, providerMessageId, , entityType, entityId] = db.inserts[0];
    expect({ tenantId, outboxId, channel, eventType, providerMessageId, entityType, entityId }).toEqual({
      tenantId: "tenant-1", outboxId: "outbox-1", channel: "WHATSAPP", eventType: "DELIVERED", providerMessageId: "wamid.1", entityType: "LEAD", entityId: "lead-1",
    });
    expect(runAutomationsForEvent).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1" }), "COMMUNICATION_DELIVERED", "LEAD", "lead-1", expect.anything());
  });

  it("looks the outbox row up only inside the connector's own workspace", async () => {
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await recordProviderWebhookForConfig({
      providerConfigId: "provider-1",
      token: TOKEN,
      payload: { providerMessageId: "wamid.of-another-workspace", status: "delivered", tenantId: "tenant-2" },
    });
    // The lookup is keyed by the connector's tenant, so another workspace's row can't match.
    expect(db.outboxLookups).toEqual([["tenant-1", "wamid.of-another-workspace"]]);
  });

  it("records an event for an unknown message id without a record (no automations fire)", async () => {
    db.outbox = null;
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: TOKEN, payload: { messageId: "unknown", status: "read", entityType: "LEAD", entityId: "victim" } });
    expect(db.inserts[0][2]).toBeNull();
    expect(db.inserts[0][7]).toBeNull();
    expect(runAutomationsForEvent).not.toHaveBeenCalled();
  });

  it("ignores a provider's repeat of an event it already sent", async () => {
    db.seen = { id: "event-0" };
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await expect(recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: TOKEN, payload: { providerMessageId: "wamid.1", status: "delivered" } }))
      .resolves.toEqual({ ok: true, eventId: "event-0", duplicate: true });
    expect(db.inserts).toHaveLength(0);
  });

  it("reads Twilio-style form fields (MessageSid / MessageStatus)", async () => {
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: TOKEN, payload: { MessageSid: "SM123", MessageStatus: "undelivered" } });
    expect(db.inserts[0][4]).toBe("UNDELIVERED");
    expect(db.inserts[0][5]).toBe("SM123");
  });

  it("normalizeWebhookEventType keeps a short UPPER_SNAKE name and replaces anything else", async () => {
    const { normalizeWebhookEventType } = await import("@/lib/server/communications");
    expect(normalizeWebhookEventType("delivered")).toBe("DELIVERED");
    expect(normalizeWebhookEventType("link clicked")).toBe("LINK_CLICKED");
    expect(normalizeWebhookEventType("x'); drop table")).toBe("PROVIDER_EVENT");
    expect(normalizeWebhookEventType("A".repeat(80))).toBe("PROVIDER_EVENT");
    expect(normalizeWebhookEventType(undefined)).toBe("PROVIDER_EVENT");
  });

  it("lists each connector's webhook URL with the token masked, never the token (G5 §3.6)", async () => {
    db.providerRows = [{ id: "provider-1", tenantId: "tenant-1", channel: "WHATSAPP", providerType: "GENERIC_HTTP", name: "BSP", config: {}, secretConfig: { headers: { a: 1 } }, isActive: true, webhookToken: TOKEN }];
    const { listCommunicationProvidersForTenant } = await import("@/lib/server/communications");
    const [row] = await listCommunicationProvidersForTenant({ id: "admin-1", tenantId: "tenant-1" });
    expect(row.webhookUrlMasked).toBe("https://crm.example.com/api/communications/webhooks/provider/provider-1/********");
    expect(row.webhookConfigured).toBe(true);
    expect(row).not.toHaveProperty("webhookUrl");
    expect(JSON.stringify(row)).not.toContain(TOKEN);
    expect(access.recordSecretReveal).not.toHaveBeenCalled();
    expect(row).not.toHaveProperty("webhookToken");
    expect(row.secretConfig).toEqual({ headers: "********" });
  });

  it("accepts a sealed stored token and still refuses a wrong one", async () => {
    const { sealSecret } = await import("@/lib/server/secret-encryption");
    db.config.webhookToken = sealSecret(TOKEN, { purpose: "comm_provider.webhook_token", tenantId: "tenant-1" });
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await expect(recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: TOKEN, payload: {} })).resolves.toMatchObject({ ok: true });
    await expect(recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: "b".repeat(64), payload: {} })).resolves.toEqual({ ok: false, reason: "INVALID_TOKEN" });
  });

  it("stores a new connector's token sealed and shows the usable URL", async () => {
    const { isEncryptedSecret, readStoredSecret } = await import("@/lib/server/secret-encryption");
    const { upsertCommunicationProviderForTenant } = await import("@/lib/server/communications");
    const result = await upsertCommunicationProviderForTenant({ id: "admin-1", tenantId: "tenant-1" } as any, { channel: "SMS", providerType: "GENERIC_HTTP", name: "BSP" } as any);
    const stored = db.tokenWrites[0][10];
    expect(isEncryptedSecret(stored)).toBe(true);
    expect(result.webhookUrl).toMatch(new RegExp(`/provider/[^/]+/${readStoredSecret(stored, { purpose: "comm_provider.webhook_token", tenantId: "tenant-1" })}$`));
    expect(result).not.toHaveProperty("webhookToken");
    expect(result).not.toHaveProperty("inserted");
    expect(access.recordSecretReveal).toHaveBeenCalledWith(expect.objectContaining({ purpose: "comm_provider.webhook_token", field: "webhookToken", reason: "create" }));
  });

  it("rotates to a new sealed token", async () => {
    const { isEncryptedSecret, readStoredSecret } = await import("@/lib/server/secret-encryption");
    const { rotateCommunicationProviderWebhookTokenForTenant } = await import("@/lib/server/communications");
    const result = await rotateCommunicationProviderWebhookTokenForTenant({ id: "admin-1", tenantId: "tenant-1" } as any, "provider-1");
    const stored = db.tokenWrites[0][3];
    expect(isEncryptedSecret(stored)).toBe(true);
    expect(readStoredSecret(stored, { purpose: "comm_provider.webhook_token", tenantId: "tenant-1" })).toMatch(/^[0-9a-f]{64}$/);
    expect(result.webhookUrl).toContain(readStoredSecret(stored, { purpose: "comm_provider.webhook_token", tenantId: "tenant-1" })!);
  });
});

describe("provider events that must stop future sends", () => {
  const send = async (payload: Record<string, unknown>, channel = "WHATSAPP", recipient = "+919876543210") => {
    db.config.channel = channel;
    db.outbox = { id: "outbox-1", entityType: "LEAD", entityId: "lead-1", recipient };
    const { recordProviderWebhookForConfig } = await import("@/lib/server/communications");
    await recordProviderWebhookForConfig({ providerConfigId: "provider-1", token: TOKEN, payload: { providerMessageId: "m1", ...payload } });
    return db.systemWrites.filter((w) => w.sql.includes('"CommunicationSuppression"'));
  };

  it.each(["STOP", "unsubscribed", "complained", "spam_complaint", "hard_bounce", "OPTED_OUT"])("suppresses the recipient on %s", async (eventType) => {
    const writes = await send({ eventType });
    expect(writes).toHaveLength(1);
    expect(writes[0].params).toEqual(expect.arrayContaining(["tenant-1", "WHATSAPP", "+919876543210"]));
  });

  it("normalises an email address and uses the connector's channel", async () => {
    const writes = await send({ eventType: "unsubscribed" }, "EMAIL", "  Ravi@Example.COM ");
    expect(writes[0].params).toEqual(expect.arrayContaining(["tenant-1", "EMAIL", "ravi@example.com"]));
  });

  it("suppresses a BOUNCED event only when the provider says it is permanent", async () => {
    expect(await send({ eventType: "bounced", bounceType: "Permanent" }, "EMAIL", "a@b.com")).toHaveLength(1);
    db.systemWrites = [];
    expect(await send({ eventType: "bounced", bounceType: "Transient" }, "EMAIL", "a@b.com")).toHaveLength(0);
    expect(await send({ eventType: "soft_bounce" }, "EMAIL", "a@b.com")).toHaveLength(0);
    expect(await send({ eventType: "bounced" }, "EMAIL", "a@b.com")).toHaveLength(0);
    // P2 WP-H: the permanent bounce is mirrored into the tenant suppression list as well.
    expect(wph.mirrorLegacySuppression).toHaveBeenCalledWith(expect.objectContaining({ address: "a@b.com", legacyReason: "PROVIDER_BOUNCED", source: "LEGACY_PROVIDER_EVENT" }));
  });

  it("does nothing for ordinary delivery events", async () => {
    expect(await send({ eventType: "delivered" })).toHaveLength(0);
    expect(await send({ eventType: "read" })).toHaveLength(0);
  });
});
