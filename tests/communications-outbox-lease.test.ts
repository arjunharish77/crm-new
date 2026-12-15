import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_context: unknown, work: (client: unknown) => unknown) => work({ query: async () => ({ rows: [] }) }) }));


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
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeOutboundUrl: vi.fn(async () => undefined),
  resolveSafeOutboundDestination: vi.fn(async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] })),
  assertSafeSmtpDestination: vi.fn(async (host: string) => ({ address: "93.184.216.34", servername: host })),
  UnsafeDestinationError: class extends Error {},
}));

const MESSAGE = {
  id: "outbox-1",
  tenantId: "tenant-1",
  channel: "WHATSAPP",
  recipient: "+919999999999",
  subject: null,
  body: "Hello",
  payload: {},
  attempts: 0,
};
const PROVIDER = {
  id: "provider-1",
  channel: "WHATSAPP",
  providerType: "GENERIC_HTTP",
  config: { endpointUrl: "https://provider.example/send", bodyTemplate: { to: "{{recipient}}", text: "{{body}}", ref: "{{outboxId}}" } },
  secretConfig: {},
};

function primeHappyPath(writeBack: unknown) {
  queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([MESSAGE]);
  queryOneMock
    .mockResolvedValueOnce({ id: "outbox-1" }) // claim
    .mockResolvedValueOnce(PROVIDER) // getProviderForMessage
    .mockResolvedValueOnce({ id: "sender-1", address: "+911111111111" }) // getSenderForMessage
    .mockResolvedValueOnce(writeBack) // lease-guarded SENT write-back
    .mockResolvedValueOnce({ id: "event-1" }); // recordDeliveryEvent insert
}

describe("communication outbox leases", () => {
  beforeEach(() => {
    queryMock.mockReset();
    queryOneMock.mockReset();
    executeMock.mockReset();
    vi.restoreAllMocks();
  });

  it("takes each message's lease from the clock at claim time, not from the tick's start", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ providerMessageId: "p-1" }), { status: 200 }));
    primeHappyPath({ id: "outbox-1" });
    const tickStart = new Date(Date.now() - 10 * 60_000); // a tick that started 10 minutes ago
    const before = Date.now();

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, tickStart);

    const [, claimParams] = queryOneMock.mock.calls[0];
    const lease = new Date(claimParams[1]).getTime();
    expect(lease).toBeGreaterThanOrEqual(before + 5 * 60_000);
    expect(new Date(claimParams[0]).getTime()).toBeGreaterThanOrEqual(before);
  });

  it("bounds the provider HTTP call with a timeout and passes the outbox id as a token", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    primeHappyPath({ id: "outbox-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date());

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init.body))).toEqual({ to: "+919999999999", text: "Hello", ref: "outbox-1" });
  });

  it("guards the SENT write-back with the lease this run took", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    primeHappyPath({ id: "outbox-1" });

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date());

    const [, claimParams] = queryOneMock.mock.calls[0];
    const [writeSql, writeParams] = queryOneMock.mock.calls[3];
    expect(String(writeSql)).toContain("status = 'SENDING' and \"leaseExpiresAt\" = $3::timestamptz");
    expect(writeParams[2]).toBe(claimParams[1]);
  });

  it("records nothing more when another run took the message over meanwhile", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    primeHappyPath(null); // the guarded write-back matched no row

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date());

    expect(result.processed).toEqual([{ id: "outbox-1", status: "LEASE_LOST" }]);
    const eventInserts = queryOneMock.mock.calls.filter(([sql]) => String(sql).includes('insert into "CommunicationDeliveryEvent"'));
    expect(eventInserts).toHaveLength(0);
  });

  it("guards the failure write-back with the lease too", async () => {
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([MESSAGE]);
    queryOneMock
      .mockResolvedValueOnce({ id: "outbox-1" }) // claim
      .mockResolvedValueOnce(null) // no provider -> COMMUNICATION_PROVIDER_NOT_CONFIGURED
      .mockResolvedValueOnce(null); // failure write-back lost the lease

    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date());

    const [failSql] = queryOneMock.mock.calls[2];
    expect(String(failSql)).toContain("status = 'SENDING' and \"leaseExpiresAt\" = $6::timestamptz");
    expect(result.processed).toEqual([{ id: "outbox-1", status: "LEASE_LOST" }]);
  });

  it("fails a message at once (no retries) when the send error is permanent", async () => {
    const { PermanentSendError } = await import("@/lib/server/smtp-sender");
    queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...MESSAGE, channel: "EMAIL", recipient: "bad", attempts: 0 }]);
    queryOneMock
      .mockResolvedValueOnce({ id: "outbox-1" }) // claim
      .mockResolvedValueOnce({ id: "smtp-1", channel: "EMAIL", providerType: "SMTP", config: { host: "smtp.example.com", port: 587 }, secretConfig: {} })
      .mockResolvedValueOnce({ id: "sender-1", address: "admissions@school.example" })
      .mockResolvedValueOnce({ id: "outbox-1" }) // failure write-back
      .mockResolvedValueOnce({ id: "event-1" });
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    const result = await processCommunicationOutbox(10, new Date());
    expect(result.processed[0]).toMatchObject({ id: "outbox-1", status: "FAILED", error: "INVALID_RECIPIENT" });
    expect(queryOneMock.mock.calls[3][1][0]).toBe("FAILED");
    expect(PermanentSendError).toBeTypeOf("function");
  });
  it("only discovers and re-reads LEGACY rows, so rows owned by the Communications service are never sent here (P1, migration 0171)", async () => {
    queryMock.mockResolvedValue([]);
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date());
    const discovery = queryMock.mock.calls.map(call => String(call[0])).find(sql => sql.includes('from "CommunicationOutbox" o') && sql.includes("join \"Tenant\""));
    expect(discovery).toBeDefined();
    expect(discovery).toContain("o.dispatcher = 'LEGACY'");
    const source = (await import("node:fs")).readFileSync("src/lib/server/communications.ts", "utf8");
    // Every insert into the outbox from this module states its dispatcher explicitly.
    const inserts = source.split('insert into "CommunicationOutbox"').slice(1).map(rest => rest.slice(0, rest.indexOf("returning")));
    expect(inserts.length).toBeGreaterThan(0);
    for (const insert of inserts) expect(insert).toContain("'LEGACY'");
    expect(source).toContain(`o."tenantId" = $2 and o.dispatcher = 'LEGACY'`);
  });
});
