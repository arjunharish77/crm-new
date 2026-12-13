import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_context: unknown, work: (client: unknown) => unknown) => work({ query: async () => ({ rows: [] }) }) }));


vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
const queryMock = vi.fn();
const queryOneMock = vi.fn();
vi.mock("@/lib/db/query", async () => {
  const { communicationWorkerQueryOne } = await import("./helpers/communication-worker-db");
  return ({
  query: queryMock, queryOne: communicationWorkerQueryOne(queryMock, queryOneMock), execute: vi.fn(),
  queryAsSystem: queryMock, queryOneAsSystem: queryOneMock, executeAsSystem: vi.fn(),
});
});
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeOutboundUrl: vi.fn(async () => undefined),
  assertSafeSmtpDestination: vi.fn(),
  UnsafeDestinationError: class extends Error {},
}));
const sendSmtpEmailMock = vi.fn(async () => ({ messageId: "<m1@school.example>" }));
vi.mock("@/lib/server/smtp-sender", () => ({
  sendSmtpEmail: sendSmtpEmailMock,
  isPermanentSendError: () => false,
  PermanentSendError: class extends Error {},
}));

const SMTP_PROVIDER = { id: "smtp-1", channel: "EMAIL", providerType: "SMTP", config: { host: "smtp.example.com", port: 587 }, secretConfig: {} };
const message = (overrides: Record<string, unknown>) => ({
  id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "parent@example.com", subject: "Open day",
  body: "Join us on Saturday.", payload: {}, attempts: 0, entityType: "LEAD", entityId: "lead-1", ...overrides,
});

describe("marketing email unsubscribe", () => {
  const previousAppUrl = process.env.APP_URL;
  beforeEach(() => {
    process.env.APP_URL = "https://crm.example.com";
    queryMock.mockReset();
    queryOneMock.mockReset();
    sendSmtpEmailMock.mockClear();
  });
  afterEach(() => { process.env.APP_URL = previousAppUrl; });

  it("adds List-Unsubscribe, List-Unsubscribe-Post and a footer link to campaign email", async () => {
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([message({ sourceType: "MARKETING_CAMPAIGN", sourceId: "campaign-1" })]);
    queryOneMock
      .mockResolvedValueOnce(null) // getMarketingDeliveryControls -> no throttle/quiet hours
      .mockResolvedValueOnce({ id: "outbox-1" }) // claim
      .mockResolvedValueOnce(SMTP_PROVIDER)
      .mockResolvedValueOnce({ id: "sender-1", address: "admissions@school.example" })
      .mockResolvedValueOnce({ id: "outbox-1" }) // write-back
      .mockResolvedValueOnce({ id: "event-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date("2026-12-03T06:00:00.000Z")); // 11:30 IST, outside quiet hours

    const [, , sent] = sendSmtpEmailMock.mock.calls[0] as any[];
    expect(sent.headers).toEqual({
      "List-Unsubscribe": "<https://crm.example.com/api/public/unsubscribe/outbox-1>",
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(sent.body.startsWith("Join us on Saturday.")).toBe(true);
    expect(sent.body).toContain("Unsubscribe: https://crm.example.com/unsubscribe/outbox-1");
  });

  it("leaves transactional email (report schedules, case replies, AI one-off sends) untouched", async () => {
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([message({ sourceType: "REPORT_SCHEDULE" })]);
    queryOneMock
      .mockResolvedValueOnce({ id: "outbox-1" })
      .mockResolvedValueOnce(SMTP_PROVIDER)
      .mockResolvedValueOnce({ id: "sender-1", address: "admissions@school.example" })
      .mockResolvedValueOnce({ id: "outbox-1" })
      .mockResolvedValueOnce({ id: "event-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date());

    const [, , sent] = sendSmtpEmailMock.mock.calls[0] as any[];
    expect(sent.headers).toBeUndefined();
    expect(sent.body).toBe("Join us on Saturday.");
  });

  it("marketingUnsubscribe returns nothing for SMS/WhatsApp or a message not linked to a record", async () => {
    const { marketingUnsubscribe } = await import("@/lib/server/communications");
    expect(marketingUnsubscribe({ id: "o", channel: "SMS", sourceType: "MARKETING_CAMPAIGN", entityType: "LEAD", entityId: "l" })).toBeNull();
    expect(marketingUnsubscribe({ id: "o", channel: "EMAIL", sourceType: "MARKETING_CAMPAIGN", entityType: "MANUAL", entityId: null })).toBeNull();
    expect(marketingUnsubscribe({ id: "o", channel: "EMAIL", sourceType: "AUTOMATION", entityType: "LEAD", entityId: "l" })?.pageUrl).toBe("https://crm.example.com/unsubscribe/o");
  });
});
