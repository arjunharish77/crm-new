import { beforeEach, describe, expect, it, vi } from "vitest";

// P2 WP-H: the new consent model's mirrors and legacy check (covered by tests/comm-wph-*.test.ts).
const wph = vi.hoisted(() => ({ mirrorLegacyConsent: vi.fn(async () => null), mirrorLegacySuppression: vi.fn(async () => ({ created: true })), legacyPreferenceBlock: vi.fn(async () => null) }));
vi.mock("@/lib/server/comm-preferences", () => wph);

vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_context: unknown, work: (client: unknown) => unknown) => work({ query: async () => ({ rows: [] }) }) }));

// Delivery logic under test; the monthly message limit is covered by tests/usage-limits.test.ts.
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));


const queryMock = vi.fn();
const queryOneMock = vi.fn();
const executeMock = vi.fn();

vi.mock("@/lib/db/query", async () => {
  const { communicationWorkerQueryOne } = await import("./helpers/communication-worker-db");
  return ({
  query: queryMock,
  queryOne: communicationWorkerQueryOne(queryMock, queryOneMock),
  execute: executeMock,
  queryAsSystem: queryMock,
  queryOneAsSystem: queryOneMock,
  executeAsSystem: executeMock,
});
});

vi.mock("@/lib/server/crm", () => ({
  createAuditLog: vi.fn(async () => null),
}));

vi.mock("@/lib/repositories/automations-postgres", () => ({
  runAutomationsForEvent: vi.fn(async () => []),
}));

vi.mock("@/lib/server/next-best-action", () => ({
  refreshNextBestActionsForRecord: vi.fn(async () => null),
}));

// F07 fix (WP06): this file's HTTP-connector test uses a fake hostname (provider.example) that
// doesn't resolve via real DNS -- the SSRF guard's own correctness is covered by
// outbound-request-guard.test.ts; here it's mocked out so this unit test stays isolated from
// real network/DNS behavior.
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeOutboundUrl: vi.fn(async () => undefined),
  resolveSafeOutboundDestination: vi.fn(async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] })),
  assertSafeSmtpDestination: vi.fn(async (host: string) => ({ address: "93.184.216.34", servername: host })),
  UnsafeDestinationError: class extends Error {},
}));

describe("communications connectors", () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryOneMock.mockReset();
    executeMock.mockReset();
    vi.restoreAllMocks();
  });

  it("redacts provider secretConfig on list", async () => {
    queryMock.mockResolvedValueOnce([
      {
        id: "provider-1",
        channel: "EMAIL",
        providerType: "SMTP",
        name: "Primary SMTP",
        config: { host: "smtp.example.com" },
        secretConfig: { username: "u", password: "p" },
      },
    ]);

    const { listCommunicationProvidersForTenant } = await import("@/lib/server/communications");
    const rows = await listCommunicationProvidersForTenant({ id: "admin-1", tenantId: "tenant-1" });

    expect(rows[0].secretConfig).toEqual({ username: "********", password: "********" });
  });

  it("renders personalization tokens", async () => {
    const { renderTemplate } = await import("@/lib/server/communications");
    expect(renderTemplate("Hi {{ lead.name }}, call {{owner}}", { "lead.name": "Anika", owner: "Riya" })).toBe("Hi Anika, call Riya");
  });

  it("queues suppressed messages without sending", async () => {
    queryOneMock
      .mockResolvedValueOnce({ id: "suppression-1" })
      .mockResolvedValueOnce({
        id: "outbox-1",
        tenantId: "tenant-1",
        channel: "SMS",
        recipient: "+919999999999",
        status: "SUPPRESSED",
      })
      .mockResolvedValueOnce({ id: "event-1" });

    const { queueCommunicationForTenant } = await import("@/lib/server/communications");
    const row = await queueCommunicationForTenant(
      { id: "admin-1", tenantId: "tenant-1" },
      { channel: "SMS", recipient: "+91 99999 99999", body: "Hello" },
    );

    expect(row.status).toBe("SUPPRESSED");
    expect(queryOneMock.mock.calls[1][0]).toContain('insert into "CommunicationOutbox"');
    expect(queryOneMock.mock.calls[2][0]).toContain('insert into "CommunicationDeliveryEvent"');
  });

  it("processes queued HTTP connector messages and records sent events", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ providerMessageId: "msg-1" }), { status: 200 }),
    );
    queryMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "outbox-1",
          tenantId: "tenant-1",
          channel: "WHATSAPP",
          recipient: "+919999999999",
          subject: null,
          body: "Hello",
          payload: {},
          attempts: 0,
        },
      ]);
    queryOneMock
      // F14 fix (WP10): the SENDING claim is now an atomic compare-and-swap via queryOne
      // (previously an unconditional `query()` update with no status guard) -- this is its
      // mocked "claim succeeded" result.
      .mockResolvedValueOnce({ id: "outbox-1" })
      .mockResolvedValueOnce({
        id: "provider-1",
        tenantId: "tenant-1",
        channel: "WHATSAPP",
        providerType: "GENERIC_HTTP",
        config: { endpointUrl: "https://provider.example/send", bodyTemplate: { to: "{{recipient}}", text: "{{body}}" } },
        secretConfig: { headers: { Authorization: "Bearer token" } },
      })
      .mockResolvedValueOnce({ id: "sender-1", address: "+911111111111" })
      .mockResolvedValueOnce({ id: "outbox-1" }) // lease-guarded SENT write-back
      .mockResolvedValueOnce({ id: "event-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date("2026-07-18T00:00:00.000Z"));

    expect(result.processed).toEqual([{ id: "outbox-1", status: "SENT" }]);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://provider.example/send",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer token" }),
        body: JSON.stringify({ to: "+919999999999", text: "Hello" }),
      }),
    );
  });

  it("HTTP connector body and header templates use the shared recipient tokens and the connector's phone format", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: "outbox-1", tenantId: "tenant-1", channel: "SMS", recipient: "+919876543210", subject: null, body: "Hello", payload: {}, attempts: 0 },
    ]);
    queryOneMock
      .mockResolvedValueOnce({ id: "outbox-1" })
      .mockResolvedValueOnce({
        id: "provider-1", tenantId: "tenant-1", channel: "SMS", providerType: "GENERIC_HTTP",
        config: {
          endpointUrl: "https://provider.example/send", phoneFormat: "NATIONAL",
          headers: { "X-To": "{{recipient.e164}}\n" },
          bodyTemplate: { to: "{{recipient}}", full: "{{recipient.e164}}", cc: "{{recipient.countryCodeDigits}}", old: "{{recipientE164}}", older: "{{phoneDigits}}" },
        },
        secretConfig: {},
      })
      .mockResolvedValueOnce({ id: "sender-1", address: "+911111111111" })
      .mockResolvedValueOnce({ id: "outbox-1" }) // lease-guarded SENT write-back
      .mockResolvedValueOnce({ id: "event-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date("2026-07-18T00:00:00.000Z"));

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ to: "9876543210", full: "+919876543210", cc: "91", old: "+919876543210", older: "919876543210" });
    expect((init.headers as Record<string, string>)["X-To"]).toBe("+919876543210");
  });

  it("renderTemplate keeps its defaults behaviour and escapes on request", async () => {
    const { renderTemplate } = await import("@/lib/server/communications");
    expect(renderTemplate("{{a}} {{b}} {{c}}", { a: "x", b: "" }, { b: "dflt" })).toBe("x dflt ");
    expect(renderTemplate("{{a}}", { a: "<b>" }, {}, "html")).toBe("&lt;b&gt;");
    expect(renderTemplate("{{constructor}}", {}, {})).toBe("");
  });

  describe("template-backed sends merge lead values", () => {
    const lead = { name: "<b>x</b> & Co", phone: "+919876543210" };
    async function queueWith(channel: "EMAIL" | "SMS") {
      const inserts: any[][] = [];
      queryMock.mockResolvedValue([]);
      queryOneMock.mockImplementation(async (sql: string, params: any[]) => {
        const text = String(sql);
        if (text.includes('from "CommunicationTemplate"')) {
          return { id: "tpl-1", channel, subject: channel === "EMAIL" ? "Hi {{name}}" : null, body: "<p>Dear {{name}}</p> call {{phone}}", tokenDefaults: {}, lockedHeader: null, lockedFooter: null, approvalStatus: "APPROVED" };
        }
        if (text.includes('insert into "CommunicationOutbox"')) { inserts.push(params); return { id: "outbox-1", status: "QUEUED" }; }
        return null;
      });
      const { queueCommunicationForTenant } = await import("@/lib/server/communications");
      await queueCommunicationForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { channel, recipient: channel === "EMAIL" ? "a@x.test" : "+919999999999", templateId: "tpl-1", tokens: { name: lead.name, phone: "+91-9876543210" } },
      );
      return inserts[0]?.filter((value) => typeof value === "string") ?? [];
    }

    it("EMAIL: the body is plain text so values are not escaped; the subject keeps header escaping", async () => {
      const strings = await queueWith("EMAIL");
      expect(strings).toContain("<p>Dear <b>x</b> & Co</p> call +91-9876543210");
      expect(strings).toContain("Hi <b>x</b> & Co");
    });

    it("SMS: values render raw", async () => {
      const strings = await queueWith("SMS");
      expect(strings).toContain("<p>Dear <b>x</b> & Co</p> call +91-9876543210");
    });
  });

  // F14 fix (WP10): processCommunicationOutbox previously set status = 'SENDING' unconditionally
  // by id with no status guard at all -- two overlapping drain ticks that both selected the same
  // due row could BOTH claim and send it (a real double-send, not just a post-crash recovery
  // gap). The claim is now an atomic compare-and-swap (queryOne + a status/lease guard), matching
  // webhook-outbox.ts's own processWebhookOutbox.
  it("skips a message and never calls sendMessage if the atomic claim loses the race to another tick", async () => {
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: "outbox-1",
        tenantId: "tenant-1",
        channel: "WHATSAPP",
        recipient: "+919999999999",
        subject: null,
        body: "Hello",
        payload: {},
        attempts: 0,
      },
    ]);
    queryOneMock.mockResolvedValueOnce(null); // another tick already claimed this row
    const fetchMock = vi.spyOn(globalThis, "fetch");

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date("2026-07-18T00:00:00.000Z"));

    expect(result.processed).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the claim's SQL guards on QUEUED-or-expired-lease and sets a fresh lease alongside the SENDING status", async () => {
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: "outbox-1",
        tenantId: "tenant-1",
        channel: "WHATSAPP",
        recipient: "+919999999999",
        subject: null,
        body: "Hello",
        payload: {},
        attempts: 0,
      },
    ]);
    queryOneMock.mockResolvedValueOnce(null); // claim result is irrelevant here -- inspecting the SQL/params only

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date("2026-07-18T00:00:00.000Z"));

    const [claimSql, claimParams] = queryOneMock.mock.calls[0];
    expect(String(claimSql)).toContain("status = 'QUEUED' and \"nextAttemptAt\" <= $5");
    expect(String(claimSql)).toContain('"leaseExpiresAt" = $2');
    // The lease is measured from the claim time, not from the tick's `now`.
    expect(new Date(claimParams[1]).getTime() - new Date(claimParams[0]).getTime()).toBe(5 * 60 * 1000);
  });

  it("turns pending report email deliveries into email outbox rows", async () => {
    queryMock
      .mockResolvedValueOnce([
        {
          id: "delivery-1",
          tenantId: "tenant-1",
          reportKey: "funnel_conversion_by_stage",
          recipients: ["admin@example.com"],
          subject: "Scheduled report",
          body: { report: { rows: [] } },
          format: "LINK",
        },
      ])
      .mockResolvedValueOnce([{ id: "report-message-1" }])
      .mockResolvedValueOnce([]);
    queryOneMock.mockResolvedValueOnce({ id: "delivery-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date("2026-07-18T00:00:00.000Z"));

    expect(result.processed).toEqual([]);
    expect(queryMock.mock.calls[1][0]).toContain('insert into "CommunicationOutbox"');
    expect(queryOneMock.mock.calls[0][0]).toContain('update "ReportEmailDelivery" set status');
  });

  it("defers marketing campaign messages during quiet hours", async () => {
    queryMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "outbox-quiet",
          tenantId: "tenant-1",
          channel: "EMAIL",
          recipient: "lead@example.com",
          subject: "Admissions update",
          body: "Hello",
          payload: {},
          attempts: 0,
          sourceType: "MARKETING_CAMPAIGN",
          sourceId: "campaign-1",
        },
      ])
      .mockResolvedValueOnce([{ id: "deferred" }]);
    queryOneMock.mockResolvedValueOnce({
      throttlePerMinute: 60,
      quietHours: { enabled: true, start: "21:00", end: "09:00" },
    });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date("2026-07-18T22:15:00.000Z"));

    expect(result.processed[0]).toMatchObject({ id: "outbox-quiet", status: "DEFERRED", reason: "QUIET_HOURS" });
    expect(queryMock.mock.calls[2][0]).toContain('update "CommunicationOutbox"');
    expect(queryMock.mock.calls[2][1][0]).toBe("2026-07-19T03:30:00.000Z");
  });

  // F16 fix (WP10): quiet hours must be resolved against the TENANT's own configured timezone,
  // not the server process's -- this tenant is configured for America/New_York (via
  // TenantConfig.featureFlags.generalSettings.timezone), completely independent of whatever
  // TZ this test process itself happens to run under (this whole suite already passes
  // identically under TZ=UTC/Asia/Kolkata/America/New_York/Pacific/Auckland).
  it("resolves quiet hours against the TENANT's configured timezone, not the process timezone", async () => {
    queryMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "outbox-quiet-ny",
          tenantId: "tenant-ny",
          channel: "EMAIL",
          recipient: "lead@example.com",
          subject: "Admissions update",
          body: "Hello",
          payload: {},
          attempts: 0,
          sourceType: "MARKETING_CAMPAIGN",
          sourceId: "campaign-ny",
        },
      ])
      .mockResolvedValueOnce([{ id: "deferred" }]);
    queryOneMock
      .mockResolvedValueOnce({ throttlePerMinute: 60, quietHours: { enabled: true, start: "21:00", end: "09:00" } })
      .mockResolvedValueOnce({ featureFlags: { generalSettings: { timezone: "America/New_York" } } });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    // 2026-07-19T02:15Z = 2026-07-18T22:15 in America/New_York (EDT, UTC-4) -- 10:15pm NY time,
    // inside the 21:00-09:00 quiet-hours window.
    const result = await processCommunicationOutbox(10, new Date("2026-07-19T02:15:00.000Z"));

    expect(result.processed[0]).toMatchObject({ id: "outbox-quiet-ny", status: "DEFERRED", reason: "QUIET_HOURS" });
    // 09:00 the next NY calendar day = 2026-07-19T09:00 EDT = 2026-07-19T13:00Z.
    expect(queryMock.mock.calls[2][1][0]).toBe("2026-07-19T13:00:00.000Z");
  });

  // F16 fix (WP10): the accept-when criteria explicitly calls out DST boundaries. Using
  // Intl.DateTimeFormat (via zonedWallClockParts/zonedWallClockToUTC) rather than manual UTC-
  // offset arithmetic means this is correct by construction across a DST transition -- this
  // exercises America/New_York's 2026-03-08 spring-forward (2am -> 3am EDT) day directly.
  it("computes the correct quiet-hours exit across a DST spring-forward boundary", async () => {
    queryMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "outbox-quiet-dst",
          tenantId: "tenant-ny",
          channel: "EMAIL",
          recipient: "lead@example.com",
          subject: "Admissions update",
          body: "Hello",
          payload: {},
          attempts: 0,
          sourceType: "MARKETING_CAMPAIGN",
          sourceId: "campaign-ny",
        },
      ])
      .mockResolvedValueOnce([{ id: "deferred" }]);
    queryOneMock
      .mockResolvedValueOnce({ throttlePerMinute: 60, quietHours: { enabled: true, start: "21:00", end: "09:00" } })
      .mockResolvedValueOnce({ featureFlags: { generalSettings: { timezone: "America/New_York" } } });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    // 2026-03-08T05:00Z = 2026-03-08T00:00 EST (still standard time) -- inside quiet hours.
    const result = await processCommunicationOutbox(10, new Date("2026-03-08T05:00:00.000Z"));

    expect(result.processed[0]).toMatchObject({ id: "outbox-quiet-dst", status: "DEFERRED", reason: "QUIET_HOURS" });
    // 09:00 that same NY calendar day, but AFTER the 2am->3am spring-forward, = 09:00 EDT = 13:00Z
    // (not 14:00Z, which is what a naive fixed-offset "EST all day" calculation would produce).
    expect(queryMock.mock.calls[2][1][0]).toBe("2026-03-08T13:00:00.000Z");
  });

  it("defers marketing campaign messages when throttle is exhausted", async () => {
    queryMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "outbox-throttle",
          tenantId: "tenant-1",
          channel: "SMS",
          recipient: "+919999999999",
          subject: null,
          body: "Hello",
          payload: {},
          attempts: 0,
          sourceType: "MARKETING_CAMPAIGN",
          sourceId: "campaign-1",
        },
      ])
      .mockResolvedValueOnce([{ id: "deferred" }]);
    queryOneMock
      .mockResolvedValueOnce({
        throttlePerMinute: 1,
        quietHours: { enabled: false, start: "21:00", end: "09:00" },
      })
      .mockResolvedValueOnce({ count: 1 });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date("2026-07-18T10:00:00.000Z"));

    expect(result.processed[0]).toMatchObject({ id: "outbox-throttle", status: "DEFERRED", reason: "THROTTLE" });
    expect(queryMock.mock.calls[2][1][0]).toBe("2026-07-18T10:01:00.000Z");
  });

  describe("channel fallback (gap checklist Module 8, item 8)", () => {
    it("fires an immediate fallback send when the primary channel is suppressed", async () => {
      queryOneMock
        .mockResolvedValueOnce({ id: "suppression-1" }) // isSuppressed(primary)
        .mockResolvedValueOnce({ id: "outbox-primary", tenantId: "tenant-1", channel: "EMAIL", recipient: "lead@example.com", status: "SUPPRESSED" }) // insert outbox(primary)
        .mockResolvedValueOnce({ id: "event-1" }) // recordDeliveryEvent(primary)
        .mockResolvedValueOnce(null) // isSuppressed(fallback)
        .mockResolvedValueOnce({ id: "outbox-fallback", tenantId: "tenant-1", channel: "SMS", recipient: "+919999999999", status: "QUEUED" }); // insert outbox(fallback)

      const { queueCommunicationForTenant } = await import("@/lib/server/communications");
      const row = await queueCommunicationForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        {
          channel: "EMAIL",
          recipient: "lead@example.com",
          body: "Hello",
          fallback: { channel: "SMS", recipient: "+919999999999", body: "Fallback SMS" },
        },
      );

      expect(row.status).toBe("SUPPRESSED");
      expect(queryOneMock).toHaveBeenCalledTimes(5);
      // Call 4: the fallback's own suppression check, on the fallback channel/recipient.
      expect(queryOneMock.mock.calls[3][1]).toEqual(["tenant-1", "SMS", "+919999999999"]);
      // Call 5: the fallback's own outbox insert -- never carries its own `fallback` (payload
      // only records where it came from), so it can't chain further than one hop.
      const fallbackInsert = queryOneMock.mock.calls[4];
      expect(String(fallbackInsert[0])).toContain('insert into "CommunicationOutbox"');
      expect(fallbackInsert[1][6]).toBe("+919999999999"); // recipient
      expect(fallbackInsert[1][9].fallbackReason).toBe("SUPPRESSED");
    });

    it("does not fire an immediate fallback when immediate=false, but still persists it on payload for the delayed path", async () => {
      queryOneMock
        .mockResolvedValueOnce({ id: "suppression-1" }) // isSuppressed(primary)
        .mockResolvedValueOnce({ id: "outbox-primary", tenantId: "tenant-1", channel: "EMAIL", recipient: "lead@example.com", status: "SUPPRESSED" }) // insert outbox(primary)
        .mockResolvedValueOnce({ id: "event-1" }); // recordDeliveryEvent(primary)

      const { queueCommunicationForTenant } = await import("@/lib/server/communications");
      await queueCommunicationForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        {
          channel: "EMAIL",
          recipient: "lead@example.com",
          body: "Hello",
          fallback: { channel: "SMS", recipient: "+919999999999", body: "Fallback SMS", immediate: false },
        },
      );

      // Only the 3 primary-path calls -- no recursive fallback insert.
      expect(queryOneMock).toHaveBeenCalledTimes(3);
      const primaryInsert = queryOneMock.mock.calls[1];
      expect(primaryInsert[1][9].fallback).toMatchObject({ channel: "SMS", immediate: false });
    });

    it("fires a delayed fallback send once processCommunicationOutbox exhausts retries (FAILED)", async () => {
      queryMock
        .mockResolvedValueOnce([]) // queuePendingReportEmailDeliveries
        .mockResolvedValueOnce([
          {
            id: "outbox-1",
            tenantId: "tenant-1",
            channel: "EMAIL",
            recipient: "lead@example.com",
            subject: null,
            body: "Hello",
            payload: { fallback: { channel: "SMS", recipient: "+919999999999", body: "Sorry we missed you", delayMinutes: 30 } },
            attempts: 4,
          },
        ]);
      queryOneMock
        // F14 fix (WP10): the SENDING claim -- see the identical comment in the "processes queued
        // HTTP connector messages" test above.
        .mockResolvedValueOnce({ id: "outbox-1" })
        .mockResolvedValueOnce(null) // getProviderForMessage -> not configured -> sendMessage throws
        .mockResolvedValueOnce({ id: "outbox-1" }) // lease-guarded FAILED write-back
        .mockResolvedValueOnce({ id: "event-1", entityType: null, entityId: null }) // recordDeliveryEvent(FAILED)
        .mockResolvedValueOnce(null) // isSuppressed(fallback)
        .mockResolvedValueOnce({ id: "outbox-fallback", tenantId: "tenant-1", channel: "SMS", recipient: "+919999999999", status: "QUEUED" }); // insert outbox(fallback)

      const { processCommunicationOutbox } = await import("@/lib/server/communications");
      const result = await processCommunicationOutbox(10, new Date("2026-07-18T10:00:00.000Z"));

      expect(result.processed[0]).toMatchObject({ id: "outbox-1", status: "FAILED" });
      const fallbackInsert = queryOneMock.mock.calls[5];
      expect(String(fallbackInsert[0])).toContain('insert into "CommunicationOutbox"');
      expect(fallbackInsert[1][6]).toBe("+919999999999");
      // nextAttemptAt honors the configured 30-minute delay.
      expect(fallbackInsert[1][11]).toBe("2026-07-18T10:30:00.000Z");
    });
  });

  describe("contact fatigue governance (gap checklist Module 8, item 10)", () => {
    it("blocks a marketing send once the daily per-contact cap is hit", async () => {
      queryOneMock
        .mockResolvedValueOnce(null) // isSuppressed
        // No legacy isOptedOut query for a LEAD: lead opt-outs are the do-not-contact flags now (owner
        // decision 14 Dec 2026), read inside the mocked legacyPreferenceBlock.
        .mockResolvedValueOnce({ exclusionWindows: [] }) // checkExclusionWindow
        .mockResolvedValueOnce({ dailyCapPerContact: 1, weeklyCapPerContact: null, monthlyCapPerContact: null, channelCaps: {} }) // checkFatigueCap settings
        .mockResolvedValueOnce({ id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "lead@example.com", status: "SUPPRESSED" }) // insert outbox
        .mockResolvedValueOnce({ id: "event-1", entityType: "LEAD", entityId: "lead-1" }); // recordDeliveryEvent
      // A lead's counts come from the read both WhatsApp routes share (owner's answer 12): the outbox, then the
      // WhatsApp account. One message today in the outbox: already at the cap.
      queryMock.mockImplementation(async (sql: string) => (String(sql).includes('from "CommunicationOutbox"') && String(sql).includes("group by 1") ? [{ id: "lead-1", day: 1, week: 1, month: 1, channelDay: 1 }] : []));

      const { queueCommunicationForTenant } = await import("@/lib/server/communications");
      const row = await queueCommunicationForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { channel: "EMAIL", recipient: "lead@example.com", body: "Hello", sourceType: "MARKETING_CAMPAIGN", entityType: "LEAD", entityId: "lead-1" },
      );

      expect(row.status).toBe("SUPPRESSED");
      const eventInsert = queryOneMock.mock.calls[4];
      expect(eventInsert[1][6]).toMatchObject({ reason: "DAILY_CAP" });
    });

    it("counts what went out through the workspace's own WhatsApp account towards the same cap (owner's answer 12)", async () => {
      queryOneMock
        .mockResolvedValueOnce(null) // isSuppressed
        .mockResolvedValueOnce({ exclusionWindows: [] }) // checkExclusionWindow
        .mockResolvedValueOnce({ dailyCapPerContact: 1, weeklyCapPerContact: null, monthlyCapPerContact: null, channelCaps: {} }) // checkFatigueCap settings
        .mockResolvedValueOnce({ id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "lead@example.com", status: "SUPPRESSED" }) // insert outbox
        .mockResolvedValueOnce({ id: "event-1", entityType: "LEAD", entityId: "lead-1" }); // recordDeliveryEvent
      // Nothing in the outbox; one template today from a campaign through the WhatsApp account.
      queryMock.mockImplementation(async (sql: string) => (String(sql).includes('public."WhatsAppMessage" m') && String(sql).includes("m.source = 'AUTOMATION'") ? [{ id: "lead-1", day: 1, week: 1, month: 1, channelDay: 0 }] : []));

      const { queueCommunicationForTenant } = await import("@/lib/server/communications");
      const row = await queueCommunicationForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { channel: "EMAIL", recipient: "lead@example.com", body: "Hello", sourceType: "MARKETING_CAMPAIGN", entityType: "LEAD", entityId: "lead-1" },
      );

      expect(row.status).toBe("SUPPRESSED");
      expect(queryOneMock.mock.calls[4][1][6]).toMatchObject({ reason: "DAILY_CAP" });
      const reads = queryMock.mock.calls.filter(([sql]) => String(sql).includes("group by 1"));
      expect(reads).toHaveLength(2);
      // Both reads are for this lead and this message's channel; a person's own chat messages are never counted.
      expect(reads.map(([, params]) => params)).toEqual([["tenant-1", ["lead-1"], "EMAIL"], ["tenant-1", ["lead-1"], "EMAIL"]]);
      expect(String(reads[1][0])).toContain("m.direction = 'OUT' and m.source = 'AUTOMATION' and m.status <> 'FAILED'");
    });

    it("blocks a marketing send during a tenant-wide exclusion window", async () => {
      // MF-01 (21 Dec 2026): "today" is the workspace's date (no zone set -> the default, Asia/Kolkata).
      const { exclusionWindowToday } = await import("@/lib/server/communications");
      const today = exclusionWindowToday("Asia/Kolkata");
      queryOneMock
        .mockResolvedValueOnce(null) // isSuppressed
        // isOptedOut makes no query here: entityType/entityId aren't passed, so it short-circuits.
        .mockResolvedValueOnce({ exclusionWindows: [{ startDate: today, endDate: today, reason: "Admissions blackout" }] }) // checkExclusionWindow
        .mockResolvedValueOnce({ id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "lead@example.com", status: "SUPPRESSED" }) // insert outbox
        .mockResolvedValueOnce({ id: "event-1", entityType: null, entityId: null }); // recordDeliveryEvent

      const { queueCommunicationForTenant } = await import("@/lib/server/communications");
      const row = await queueCommunicationForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { channel: "EMAIL", recipient: "lead@example.com", body: "Hello", sourceType: "AUTOMATION" },
      );

      expect(row.status).toBe("SUPPRESSED");
      // checkFatigueCap must never even be queried once the exclusion window has already blocked the send.
      expect(queryOneMock).toHaveBeenCalledTimes(4);
    });

    it("a no-marketing date runs midnight to midnight in the workspace time zone (MF-01)", async () => {
      const { exclusionWindowToday } = await import("@/lib/server/communications");
      // 20 Dec 19:00 UTC is already 21 Dec 00:30 in India, still 20 Dec in London and New York.
      const at = new Date("2026-12-20T19:00:00Z");
      expect(exclusionWindowToday("Asia/Kolkata", at)).toBe("2026-12-21");
      expect(exclusionWindowToday("Europe/London", at)).toBe("2026-12-20");
      expect(exclusionWindowToday("America/New_York", at)).toBe("2026-12-20");
      const source = (await import("node:fs")).readFileSync("src/lib/server/communications.ts", "utf8");
      expect(source).toContain('left join "TenantConfig" c on c."tenantId" = f."tenantId"');
      expect(source).toContain("exclusionWindowToday(timeZoneFromFeatureFlags(settings?.featureFlags))");
      expect(source).not.toContain('const today = new Date().toISOString().slice(0, 10);\n  const active = windows');
    });

    it("never applies fatigue/exclusion checks to a non-marketing (transactional) send", async () => {
      queryOneMock
        .mockResolvedValueOnce(null) // isSuppressed (no legacy isOptedOut query for a LEAD: the flags decide)
        .mockResolvedValueOnce({ id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "lead@example.com", status: "QUEUED" }); // insert outbox

      const { queueCommunicationForTenant } = await import("@/lib/server/communications");
      const row = await queueCommunicationForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { channel: "EMAIL", recipient: "lead@example.com", body: "Password reset", sourceType: "CASE_REPLY", entityType: "LEAD", entityId: "lead-1" },
      );

      expect(row.status).toBe("QUEUED");
      expect(queryOneMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("template governance (gap checklist Module 8, item 12)", () => {
    it("upsertCommunicationTemplateForTenant always inserts the next version rather than overwriting, and resets to DRAFT", async () => {
      queryOneMock
        .mockResolvedValueOnce({ version: 2 }) // max(version) lookup
        .mockResolvedValueOnce({
          id: "template-3",
          tenantId: "tenant-1",
          channel: "EMAIL",
          name: "Welcome",
          subject: "Hi {{firstName}}",
          body: "Welcome {{firstName}}",
          version: 3,
          locale: "en",
          approvalStatus: "DRAFT",
          declaredTokens: ["firstName"],
        });

      const { upsertCommunicationTemplateForTenant } = await import("@/lib/server/communications");
      const row = await upsertCommunicationTemplateForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { channel: "EMAIL", name: "Welcome", subject: "Hi {{firstName}}", body: "Welcome {{firstName}}" },
      );

      expect(row.version).toBe(3);
      expect(row.approvalStatus).toBe("DRAFT");
      const insertCall = queryOneMock.mock.calls[1];
      expect(insertCall[1][8]).toBe(3); // version param
    });

    it("refuses a plain-text save of a template designed in Communications › Templates (IN-02)", async () => {
      queryOneMock.mockResolvedValueOnce({ version: 4, editorType: "blocks" });
      const { upsertCommunicationTemplateForTenant } = await import("@/lib/server/communications");
      await expect(upsertCommunicationTemplateForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { channel: "EMAIL", name: "Newsletter", body: "plain text" },
      )).rejects.toThrow("TEMPLATE_DESIGNED_IN_BUILDER");
      expect(queryOneMock).toHaveBeenCalledTimes(1); // nothing inserted
      expect(String(queryOneMock.mock.calls[0][0])).toContain('(array_agg("editorType" order by version desc))[1]');
    });

    it("flags tokens used in the body that were not declared", async () => {
      queryOneMock.mockResolvedValueOnce({ version: 0 }).mockResolvedValueOnce({
        id: "template-1",
        subject: null,
        body: "Hi {{firstName}}, your code is {{otp}}",
      });

      const { upsertCommunicationTemplateForTenant } = await import("@/lib/server/communications");
      const row = await upsertCommunicationTemplateForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { channel: "SMS", name: "OTP", body: "Hi {{firstName}}, your code is {{otp}}", declaredTokens: ["firstName"] },
      );

      expect(row.tokenWarnings).toEqual(["otp"]);
    });

    it("setTemplateApprovalStatusForTenant flips approvalStatus and stamps approvedBy/approvedAt only on APPROVED", async () => {
      queryOneMock
        .mockResolvedValueOnce({ approvalStatus: "PENDING_APPROVAL", createdBy: "author-1" }) // current status and author
        .mockResolvedValueOnce({ id: "template-1", approvalStatus: "APPROVED", approvedBy: "admin-1" });

      const { setTemplateApprovalStatusForTenant } = await import("@/lib/server/communications");
      const row = await setTemplateApprovalStatusForTenant({ id: "admin-1", tenantId: "tenant-1" }, "template-1", "APPROVED");

      expect(row.approvalStatus).toBe("APPROVED");
      // Only a version waiting for approval can be approved; the guard is part of the update.
      expect(String(queryOneMock.mock.calls[1][0])).toContain('"approvalStatus" = any($6::text[])');
      expect(queryOneMock.mock.calls[1][1]).toEqual(["APPROVED", "admin-1", expect.any(String), "tenant-1", "template-1", ["PENDING_APPROVAL"]]);
    });

    it("setTemplateApprovalStatusForTenant refuses a status change out of order", async () => {
      queryOneMock
        .mockResolvedValueOnce({ approvalStatus: "DRAFT", createdBy: "author-1" })
        .mockResolvedValueOnce(null); // the guarded update matched nothing
      const { setTemplateApprovalStatusForTenant } = await import("@/lib/server/communications");
      await expect(setTemplateApprovalStatusForTenant({ id: "admin-1", tenantId: "tenant-1" }, "template-1", "APPROVED")).rejects.toThrow("TEMPLATE_APPROVAL_INVALID_TRANSITION");
    });

    it("setTemplateApprovalStatusForTenant refuses self-approval when the workspace requires approval", async () => {
      queryOneMock
        .mockResolvedValueOnce({ approvalStatus: "PENDING_APPROVAL", createdBy: "admin-1" })
        .mockResolvedValueOnce({ requireTemplateApproval: true }); // MessagingSettings
      const { setTemplateApprovalStatusForTenant } = await import("@/lib/server/communications");
      await expect(setTemplateApprovalStatusForTenant({ id: "admin-1", tenantId: "tenant-1" }, "template-1", "APPROVED")).rejects.toThrow("TEMPLATE_SELF_APPROVAL");
    });

    it("renders a locked header/footer around the body and substitutes snippets at send time", async () => {
      queryOneMock
        .mockResolvedValueOnce(null) // isSuppressed
        // isOptedOut makes no query here: entityType/entityId aren't passed.
        .mockResolvedValueOnce({
          id: "template-1",
          channel: "EMAIL",
          subject: "Hi",
          body: "Body {{snippet:legal}}",
          tokenDefaults: {},
          lockedHeader: "-- header --",
          lockedFooter: "-- footer --",
          approvalStatus: "APPROVED",
        }) // getTemplate (approved, so the approval setting isn't read)
        .mockResolvedValueOnce({ id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "lead@example.com", status: "QUEUED", body: "" });
      queryMock.mockResolvedValueOnce([{ key: "legal", body: "Terms apply." }]); // substituteSnippets lookup

      const { queueCommunicationForTenant } = await import("@/lib/server/communications");
      await queueCommunicationForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { channel: "EMAIL", recipient: "lead@example.com", templateId: "template-1" },
      );

      const insertCall = queryOneMock.mock.calls[2];
      const insertedBody = insertCall[1][8];
      expect(insertedBody).toBe("-- header --\nBody Terms apply.\n-- footer --");
    });
  });

  describe("phone suppression and consent", () => {
    it("isPhoneSuppressed returns true when a matching PHONE suppression row exists", async () => {
      queryOneMock.mockResolvedValueOnce({ id: "suppression-1" });
      const { isPhoneSuppressed } = await import("@/lib/server/communications");
      const result = await isPhoneSuppressed("tenant-1", "+919999999999");
      expect(result).toBe(true);
      expect(queryOneMock.mock.calls[0][1]).toEqual(["tenant-1", "+919999999999"]);
    });

    it("isPhoneSuppressed returns false when no row matches", async () => {
      queryOneMock.mockResolvedValueOnce(null);
      const { isPhoneSuppressed } = await import("@/lib/server/communications");
      expect(await isPhoneSuppressed("tenant-1", "+919999999999")).toBe(false);
    });

    it("isPhoneOptedOut returns false without an entity to check", async () => {
      const { isPhoneOptedOut } = await import("@/lib/server/communications");
      expect(await isPhoneOptedOut("tenant-1")).toBe(false);
      expect(queryOneMock).not.toHaveBeenCalled();
    });

    it("isPhoneOptedOut returns true when the entity's PHONE consent status is OPTED_OUT", async () => {
      queryOneMock.mockResolvedValueOnce({ status: "OPTED_OUT" });
      const { isPhoneOptedOut } = await import("@/lib/server/communications");
      expect(await isPhoneOptedOut("tenant-1", "LEAD", "lead-1")).toBe(true);
    });

    it("isPhoneOptedOut returns false when consent status is not OPTED_OUT", async () => {
      queryOneMock.mockResolvedValueOnce({ status: "OPTED_IN" });
      const { isPhoneOptedOut } = await import("@/lib/server/communications");
      expect(await isPhoneOptedOut("tenant-1", "LEAD", "lead-1")).toBe(false);
    });

    it("suppressPhoneNumberForTenant normalizes whitespace and defaults reason to MANUAL", async () => {
      queryOneMock.mockResolvedValueOnce({ id: "suppression-1", tenantId: "tenant-1", channel: "PHONE", address: "+919999999999", reason: "MANUAL" });
      const { suppressPhoneNumberForTenant } = await import("@/lib/server/communications");
      const row = await suppressPhoneNumberForTenant({ id: "admin-1", tenantId: "tenant-1" }, "+91 99999 99999");
      expect(row.address).toBe("+919999999999");
      expect(queryOneMock.mock.calls[0][1][2]).toBe("+919999999999");
      expect(queryOneMock.mock.calls[0][1][3]).toBe("MANUAL");
    });

    it("suppressPhoneNumberForTenant throws when the number is blank", async () => {
      const { suppressPhoneNumberForTenant } = await import("@/lib/server/communications");
      await expect(suppressPhoneNumberForTenant({ id: "admin-1", tenantId: "tenant-1" }, "   ")).rejects.toThrow("RECIPIENT_REQUIRED");
    });

    it("listPhoneSuppressionsForTenant scopes the query to the tenant", async () => {
      queryMock.mockResolvedValueOnce([{ id: "suppression-1" }]);
      const { listPhoneSuppressionsForTenant } = await import("@/lib/server/communications");
      const rows = await listPhoneSuppressionsForTenant({ id: "admin-1", tenantId: "tenant-1" });
      expect(rows).toHaveLength(1);
      expect(queryMock.mock.calls[0][1]).toEqual(["tenant-1"]);
    });

    it("removePhoneSuppressionForTenant scopes the delete to the tenant and PHONE channel", async () => {
      executeMock.mockResolvedValueOnce([{ id: "deferred" }]);
      const { removePhoneSuppressionForTenant } = await import("@/lib/server/communications");
      await removePhoneSuppressionForTenant({ id: "admin-1", tenantId: "tenant-1" }, "suppression-1");
      expect(executeMock.mock.calls[0][1]).toEqual(["suppression-1", "tenant-1"]);
    });
  });

  describe("consent lawful basis and history", () => {
    it("upsertCommunicationConsentForTenant writes lawfulBasis on the consent row and an append-only history row", async () => {
      queryOneMock.mockResolvedValueOnce({
        id: "consent-1",
        tenantId: "tenant-1",
        entityType: "LEAD",
        entityId: "lead-1",
        channel: "EMAIL",
        status: "OPTED_IN",
        source: "MANUAL",
        lawfulBasis: "CONSENT",
      });
      const { upsertCommunicationConsentForTenant } = await import("@/lib/server/communications");

      const row = await upsertCommunicationConsentForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { entityType: "LEAD", entityId: "lead-1", channel: "EMAIL", status: "OPTED_IN", lawfulBasis: "CONSENT" },
      );

      expect(row.lawfulBasis).toBe("CONSENT");
      const upsertParams = queryOneMock.mock.calls[0][1];
      expect(upsertParams).toContain("CONSENT");
      const historyInsertCall = executeMock.mock.calls.find((c: any[]) => String(c[0]).includes('insert into "CommunicationConsentHistory"'));
      expect(historyInsertCall).toBeTruthy();
      expect(historyInsertCall![1]).toEqual(
        expect.arrayContaining(["tenant-1", "LEAD", "lead-1", "EMAIL", "OPTED_IN", "CONSENT", "MANUAL", "admin-1"]),
      );
    });

    it("listConsentHistoryForTenant scopes to tenant+entity and orders newest first", async () => {
      queryMock.mockResolvedValueOnce([{ id: "h1", status: "OPTED_OUT" }]);
      const { listConsentHistoryForTenant } = await import("@/lib/server/communications");
      const rows = await listConsentHistoryForTenant({ id: "admin-1", tenantId: "tenant-1" }, "LEAD", "lead-1");
      expect(rows).toHaveLength(1);
      expect(queryMock.mock.calls[0][1]).toEqual(["tenant-1", "LEAD", "lead-1"]);
    });
  });

  describe("suppression retention", () => {
    it("suppressCommunicationAddressForTenant accepts an optional expiresAt", async () => {
      queryOneMock.mockResolvedValueOnce({ id: "supp-1", tenantId: "tenant-1", channel: "EMAIL", address: "a@x.com", expiresAt: "2026-03-01T00:00:00.000Z" });
      const { suppressCommunicationAddressForTenant } = await import("@/lib/server/communications");
      const row = await suppressCommunicationAddressForTenant(
        { id: "admin-1", tenantId: "tenant-1" },
        { channel: "EMAIL", address: "a@x.com", expiresAt: "2026-03-01T00:00:00.000Z" },
      );
      expect(row.expiresAt).toBe("2026-03-01T00:00:00.000Z");
      expect(queryOneMock.mock.calls[0][1]).toContain("2026-03-01T00:00:00.000Z");
    });

    it("suppressCommunicationAddressForTenant defaults expiresAt to null (permanent)", async () => {
      queryOneMock.mockResolvedValueOnce({ id: "supp-1" });
      const { suppressCommunicationAddressForTenant } = await import("@/lib/server/communications");
      await suppressCommunicationAddressForTenant({ id: "admin-1", tenantId: "tenant-1" }, { channel: "EMAIL", address: "a@x.com" });
      expect(queryOneMock.mock.calls[0][1]).toContain(null);
      // P2 WP-H: an email suppression is mirrored into the tenant suppression list.
      expect(wph.mirrorLegacySuppression).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-1", address: "a@x.com", source: "LEGACY_ADMIN", expiresAt: null }));
    });

    it("processDueSuppressionExpiry deletes only rows past their expiresAt, bounded by limit", async () => {
      executeMock.mockResolvedValueOnce(3);
      const { processDueSuppressionExpiry } = await import("@/lib/server/communications");
      const result = await processDueSuppressionExpiry(50);
      expect(result.processed).toBe(3);
      expect(executeMock.mock.calls[0][1][1]).toBe(50);
    });
  });
});
