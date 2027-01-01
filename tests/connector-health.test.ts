import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ queryOne: vi.fn() }));
const jobQueueMocks = vi.hoisted(() => ({ getQueueByClass: vi.fn() }));
const crmMocks = vi.hoisted(() => ({
  listWebhooksForTenant: vi.fn(),
  getTelephonySettingsForTenant: vi.fn(),
}));
const communicationsMocks = vi.hoisted(() => ({ listCommunicationProvidersForTenant: vi.fn() }));
const storageMocks = vi.hoisted(() => ({
  getFileStorageDriver: vi.fn(),
  storageRoot: vi.fn(() => "/tmp/connector-health-test-storage"),
}));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/job-queue", () => jobQueueMocks);
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/server/communications", () => communicationsMocks);
vi.mock("@/lib/storage/file-storage", () => storageMocks);
const s3Mocks = vi.hoisted(() => ({ probeS3Bucket: vi.fn() }));
vi.mock("@/lib/storage/s3-storage", () => s3Mocks);

import { getConnectorHealthForTenant } from "@/lib/server/connector-health";

const user = { id: "user-1", tenantId: "tenant-a" };
const originalEnv = { ...process.env };

function byKey(checks: any[], key: string) {
  return checks.find((check) => check.key === key);
}

// WP10 (F18): four independent queue classes now (realtime/operational/heavy/ml) instead of the
// original two (realtime/background) -- getQueueByClass(queueClass) is the one function
// connector-health.ts now calls for every queue's health check, so these tests provide a default
// "empty, healthy" queue for every class and override individual classes per test.
function emptyQueueCounts() {
  return { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 };
}

function makeQueue(counts = emptyQueueCounts()) {
  return {
    client: Promise.resolve({ get: vi.fn().mockResolvedValue(null) }),
    getJobCounts: vi.fn().mockResolvedValue(counts),
  };
}

describe("getConnectorHealthForTenant", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
    jobQueueMocks.getQueueByClass.mockReset().mockImplementation(() => makeQueue());
    crmMocks.listWebhooksForTenant.mockReset();
    crmMocks.getTelephonySettingsForTenant.mockReset();
    communicationsMocks.listCommunicationProvidersForTenant.mockReset();
    storageMocks.getFileStorageDriver.mockReset().mockReturnValue("s3");
    process.env = { ...originalEnv };
    delete process.env.REDIS_URL;
    delete process.env.ML_SERVICE_URL;

    dbMocks.queryOne.mockResolvedValue({ ok: 1 });
    crmMocks.listWebhooksForTenant.mockResolvedValue([]);
    crmMocks.getTelephonySettingsForTenant.mockResolvedValue({ config: {}, isActive: false });
    communicationsMocks.listCommunicationProvidersForTenant.mockResolvedValue([]);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("reports database ok when the ping succeeds", async () => {
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "database")).toMatchObject({ status: "ok" });
  });

  it("reports database error when the ping throws", async () => {
    dbMocks.queryOne.mockRejectedValueOnce(new Error("connection refused"));
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "database")).toMatchObject({ status: "error", label: "Database", detail: expect.stringMatching(/^It isn't answering now/) });
  });

  it("reports redis and all four worker queues as not_configured when REDIS_URL is unset", async () => {
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "redis")).toMatchObject({ status: "not_configured" });
    expect(byKey(checks, "worker_queue_realtime")).toMatchObject({ status: "not_configured" });
    expect(byKey(checks, "worker_queue_operational")).toMatchObject({ status: "not_configured" });
    expect(byKey(checks, "worker_queue_heavy")).toMatchObject({ status: "not_configured" });
    expect(byKey(checks, "worker_queue_ml")).toMatchObject({ status: "not_configured" });
    expect(jobQueueMocks.getQueueByClass).not.toHaveBeenCalled();
  });

  it("reports the operational worker queue as degraded when there are failed jobs", async () => {
    process.env.REDIS_URL = "redis://localhost:6379";
    jobQueueMocks.getQueueByClass.mockImplementation((queueClass: string) =>
      queueClass === "operational" ? makeQueue({ waiting: 2, active: 1, completed: 100, failed: 3, delayed: 0 }) : makeQueue(),
    );

    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "redis")).toMatchObject({ status: "ok" });
    expect(byKey(checks, "worker_queue_operational")).toMatchObject({ status: "degraded" });
  });

  // WP10 (F18): all four queue classes are independently reported -- a backlog of failed heavy
  // jobs (imports/exports/reports) must not make the dispatch-critical realtime queue (or the
  // operational/ml queues) LOOK unhealthy, since they're genuinely separate queues/workers with no
  // shared fate.
  it("reports every worker queue class independently -- a failure on one does not degrade the others", async () => {
    process.env.REDIS_URL = "redis://localhost:6379";
    jobQueueMocks.getQueueByClass.mockImplementation((queueClass: string) =>
      queueClass === "heavy" ? makeQueue({ waiting: 50, active: 2, completed: 100, failed: 5, delayed: 0 }) : makeQueue(),
    );

    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "worker_queue_heavy")).toMatchObject({ status: "degraded" });
    expect(byKey(checks, "worker_queue_realtime")).toMatchObject({ status: "ok" });
    expect(byKey(checks, "worker_queue_operational")).toMatchObject({ status: "ok" });
    expect(byKey(checks, "worker_queue_ml")).toMatchObject({ status: "ok" });
  });

  it("reports redis and every worker queue as error when the connection throws", async () => {
    process.env.REDIS_URL = "redis://localhost:6379";
    jobQueueMocks.getQueueByClass.mockImplementation(() => {
      throw new Error("ECONNREFUSED");
    });

    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "redis")).toMatchObject({ status: "error" });
    expect(byKey(checks, "worker_queue_realtime")).toMatchObject({ status: "error" });
    expect(byKey(checks, "worker_queue_operational")).toMatchObject({ status: "error" });
    expect(byKey(checks, "worker_queue_heavy")).toMatchObject({ status: "error" });
    expect(byKey(checks, "worker_queue_ml")).toMatchObject({ status: "error" });
  });

  it("reports ml_service as not_configured when ML_SERVICE_URL is unset", async () => {
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "ml_service")).toMatchObject({ status: "not_configured" });
  });

  it("reports ml_service as not_configured while model scoring is switched off", async () => {
    process.env.ML_SERVICE_URL = "http://localhost:9000";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "ml_service")).toMatchObject({ status: "not_configured", detail: "Switched off for this CRM." });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("reports ml_service as ok when its /health endpoint responds", async () => {
    process.env.ML_SERVICE_URL = "http://localhost:9000";
    process.env.MODEL_SCORING_ENABLED = "true";
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);

    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "ml_service")).toMatchObject({ status: "ok" });
    expect(fetchMock).toHaveBeenCalledWith("http://localhost:9000/health", expect.anything());
    vi.unstubAllGlobals();
  });

  it("probes s3 storage with HeadBucket and says files work, without the bucket", async () => {
    storageMocks.getFileStorageDriver.mockReturnValue("s3");
    s3Mocks.probeS3Bucket.mockResolvedValueOnce({ bucket: "crm-app-files", region: "ap-south-1" });
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "storage")).toMatchObject({ status: "ok", detail: "Files can be saved and opened." });
  });

  it("reports s3 storage as an error when the bucket can't be reached", async () => {
    storageMocks.getFileStorageDriver.mockReturnValue("s3");
    s3Mocks.probeS3Bucket.mockRejectedValueOnce(new Error("S3_STORAGE_NOT_CONFIGURED:FILE_STORAGE_S3_BUCKET"));
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "storage")).toMatchObject({ status: "error", detail: expect.stringMatching(/^It isn't answering now/) });
  });

  it("reports a communication channel as not_configured with no provider row", async () => {
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "channel_email")).toMatchObject({ status: "not_configured" });
  });

  it("reports a communication channel as degraded when configured but inactive", async () => {
    communicationsMocks.listCommunicationProvidersForTenant.mockResolvedValue([
      { channel: "EMAIL", providerType: "SMTP", name: "Primary", isActive: false },
    ]);
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "channel_email")).toMatchObject({ status: "degraded" });
  });

  it("reports a communication channel as ok when an active provider exists", async () => {
    communicationsMocks.listCommunicationProvidersForTenant.mockResolvedValue([
      { channel: "WHATSAPP", providerType: "TWILIO", name: "Primary", isActive: true },
    ]);
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "channel_whatsapp")).toMatchObject({ status: "ok" });
  });

  it("reports webhooks as not_configured with zero subscriptions", async () => {
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "webhooks")).toMatchObject({ status: "not_configured" });
  });

  it("reports webhooks as ok when at least one is active", async () => {
    crmMocks.listWebhooksForTenant.mockResolvedValue([{ id: "wh-1", isActive: true }, { id: "wh-2", isActive: false }]);
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "webhooks")).toMatchObject({ status: "ok", detail: "1 of 2 switched on" });
  });

  it("reports telephony as ok only when configured and active", async () => {
    crmMocks.getTelephonySettingsForTenant.mockResolvedValue({ config: { provider: "twilio" }, isActive: true });
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "telephony")).toMatchObject({ status: "ok" });
  });

  // Owner, 27 Dec 2026: an admin reads which part it is and what to do, never a folder, an address or a setting's name.
  it("says so when a connection is set up but recent calls or messages failed", async () => {
    crmMocks.getTelephonySettingsForTenant.mockResolvedValue({ config: { provider: "plivo" }, isActive: true });
    communicationsMocks.listCommunicationProvidersForTenant.mockResolvedValue([
      { channel: "EMAIL", isActive: true, name: "Mail" }, { channel: "SMS", isActive: true, name: "Texts" }, { channel: "WHATSAPP", isActive: false, name: "Chat" },
    ]);
    crmMocks.listWebhooksForTenant.mockResolvedValue([{ isActive: true }]);
    dbMocks.queryOne.mockImplementation(async (sql: string, args?: unknown[]) => {
      if (sql.includes("TelephonyCallLog")) return { failed: 5, succeeded: 1, refused: 5 };
      if (sql.includes("CommunicationOutbox")) return args?.[1] === "EMAIL" ? { failed: 3, succeeded: 1 } : { failed: 2, succeeded: 0 };
      if (sql.includes("WebhookOutbox")) throw new Error("timeout");
      return { ok: 1 };
    });
    const checks = await getConnectorHealthForTenant(user);
    expect(byKey(checks, "telephony")).toMatchObject({ status: "degraded", detail: "5 of 6 calls could not be started in the last 24 hours. The phone system did not accept the CRM's key: check it in the phone system's settings." });
    expect(byKey(checks, "channel_email")).toMatchObject({ status: "degraded", detail: "3 of 4 messages failed in the last 24 hours." });
    // SVC-01: a provider that never says whether it took a message is trouble too, in its own words.
    dbMocks.queryOne.mockImplementation(async (sql: string, args?: unknown[]) => (sql.includes("CommunicationOutbox") && sql.includes("UNKNOWN_ACCEPTANCE") && args?.[1] === "SMS" ? { failed: 4, succeeded: 1, unclear: 3 } : { ok: 1 }));
    expect(byKey(await getConnectorHealthForTenant(user), "channel_sms")).toMatchObject({ status: "degraded", detail: "4 of 5 messages failed or got no answer in the last 24 hours." });
    // Two failures are too few to say anything; a switched-off channel says that it is off; an unreadable count changes nothing.
    expect(byKey(checks, "channel_sms")).toMatchObject({ status: "ok" });
    expect(byKey(checks, "channel_whatsapp")).toMatchObject({ detail: "Set up, but switched off" });
    expect(byKey(checks, "webhooks")).toMatchObject({ status: "ok" });
  });

  it("never shows a server's folder, address, setting or product name", async () => {
    const technical = /REDIS|BullMQ|_URL|_ENABLED|Postgres|SMTP|S3|bucket|ECONN|\/tmp|\/var|127\.0|Driver|queue/i;
    const words = (checks: any[]) => checks.map((check) => `${check.label} ${check.detail ?? ""}`).join("\n");
    storageMocks.getFileStorageDriver.mockReturnValue("local");
    expect(words(await getConnectorHealthForTenant(user))).not.toMatch(technical);
    process.env.REDIS_URL = "redis://localhost:6379";
    process.env.MODEL_SCORING_ENABLED = "true";
    expect(words(await getConnectorHealthForTenant(user))).not.toMatch(technical);
    process.env.ML_SERVICE_URL = "http://127.0.0.1:1";
    dbMocks.queryOne.mockRejectedValue(new Error("connect ECONNREFUSED 127.0.0.1:5432"));
    jobQueueMocks.getQueueByClass.mockImplementation(() => { throw new Error("connect ECONNREFUSED redis"); });
    storageMocks.getFileStorageDriver.mockReturnValue("s3");
    s3Mocks.probeS3Bucket.mockRejectedValue(new Error("S3_STORAGE_NOT_CONFIGURED:FILE_STORAGE_S3_BUCKET"));
    const checks = await getConnectorHealthForTenant(user);
    expect(checks.filter((check) => check.status === "error")).toHaveLength(8);
    expect(words(checks)).not.toMatch(technical);
    s3Mocks.probeS3Bucket.mockReset();
  });
});
