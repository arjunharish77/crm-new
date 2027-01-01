import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_context: unknown, work: (client: unknown) => unknown) => work({ query: async () => ({ rows: [] }) }) }));


// The real outbound guard runs here; only DNS and the socket are replaced.
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
const dnsMocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ default: { lookup: dnsMocks.lookup } }));

const mail = vi.hoisted(() => {
  const sendMail = vi.fn();
  const close = vi.fn();
  return { sendMail, close, createTransport: vi.fn(() => ({ sendMail, close, use: vi.fn() })) };
});
vi.mock("nodemailer", () => ({ default: { createTransport: mail.createTransport } }));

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

const admin = { id: "admin-1", tenantId: "tenant-1" };
const MESSAGE = { id: "outbox-1", tenantId: "tenant-1", channel: "EMAIL", recipient: "lead@example.com", subject: "Hi", body: "Hello", payload: {}, attempts: 0 };

beforeEach(() => {
  queryMock.mockReset();
  queryOneMock.mockReset();
  executeMock.mockReset();
  dnsMocks.lookup.mockReset();
  mail.sendMail.mockReset().mockResolvedValue({ messageId: "<m@example.com>" });
  mail.close.mockReset();
  mail.createTransport.mockClear();
  vi.restoreAllMocks();
});

let providerCounter = 0;
async function runSendWith(config: Record<string, unknown>) {
  const { resetSmtpTransportsForTests } = await import("@/lib/server/smtp-sender");
  resetSmtpTransportsForTests();
  providerCounter += 1;
  queryMock.mockResolvedValueOnce([]).mockResolvedValueOnce([MESSAGE]);
  queryOneMock
    .mockResolvedValueOnce({ id: "outbox-1" }) // claim
    .mockResolvedValueOnce({ id: `provider-${providerCounter}`, channel: "EMAIL", providerType: "SMTP", config, secretConfig: {} })
    .mockResolvedValueOnce({ id: "sender-1", address: "from@example.com" })
    .mockResolvedValueOnce({ id: "outbox-1" }) // lease-guarded write-back
    .mockResolvedValueOnce({ id: "event-1" });
  const { processCommunicationOutbox } = await import("@/lib/server/communications");
  return processCommunicationOutbox(10, new Date());
}

describe("SMTP connector destination guard", () => {
  it.each([
    ["127.0.0.1", 587],
    ["169.254.169.254", 25],
    ["10.0.0.5", 587],
    ["smtp.example.com", 5432],
  ])("refuses to save an SMTP connector for %s:%s", async (host, port) => {
    dnsMocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const { upsertCommunicationProviderForTenant } = await import("@/lib/server/communications");
    await expect(
      upsertCommunicationProviderForTenant(admin, { channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: { host, port } } as any),
    ).rejects.toThrow();
    expect(queryOneMock).not.toHaveBeenCalled();
  });

  it("refuses to save a host that resolves to a private address", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "172.18.0.3", family: 4 }]);
    const { upsertCommunicationProviderForTenant } = await import("@/lib/server/communications");
    await expect(
      upsertCommunicationProviderForTenant(admin, { channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: { host: "postgres", port: 587 } } as any),
    ).rejects.toThrow("disallowed address");
    expect(queryOneMock).not.toHaveBeenCalled();
  });

  it("saves a connector on a public host", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    // P2 WP-N: an EMAIL connector first reads the workspace's email route (no row = LEGACY), then saves.
    queryOneMock.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "p-1", secretConfig: {} });
    const { upsertCommunicationProviderForTenant } = await import("@/lib/server/communications");
    await upsertCommunicationProviderForTenant(admin, { channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: { host: "smtp.example.com", port: 587 } } as any);
    expect(queryOneMock).toHaveBeenCalledTimes(2);
    expect(String(queryOneMock.mock.calls[0][0])).toContain('from "TenantEmailRouting"');
  });

  it("does not connect when a stored connector's host now resolves to an internal address", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
    const result = await runSendWith({ host: "smtp.example.com", port: 587, fromAddress: "from@example.com" });
    expect(mail.createTransport).not.toHaveBeenCalled();
    expect(result.processed[0]).toMatchObject({ id: "outbox-1", status: "FAILED", error: expect.stringContaining("disallowed address") });
  });

  it("does not connect to a loopback literal or a non-mail port at send time", async () => {
    const loopback = await runSendWith({ host: "127.0.0.1", port: 587, fromAddress: "from@example.com" });
    expect(loopback.processed[0]).toMatchObject({ status: "FAILED" });
    queryOneMock.mockReset();
    queryMock.mockReset();
    const wrongPort = await runSendWith({ host: "smtp.example.com", port: 6379, fromAddress: "from@example.com" });
    expect(wrongPort.processed[0]).toMatchObject({ status: "FAILED", error: expect.stringContaining("port") });
    expect(mail.createTransport).not.toHaveBeenCalled();
  });

  it("connects to the address the guard checked and verifies TLS against the host name", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    const result = await runSendWith({ host: "smtp.example.com", port: 587, fromAddress: "from@example.com" });
    expect(result.processed[0]).toMatchObject({ status: "SENT" });
    expect(mail.createTransport).toHaveBeenCalledWith(expect.objectContaining({ host: "93.184.216.34", servername: "smtp.example.com", port: 587 }));
  });
});
