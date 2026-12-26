import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const queryOne = vi.fn();
  return { query: vi.fn(), queryOne, queryOneAsSystem: queryOne, execute: vi.fn() };
});
const transport = vi.hoisted(() => ({ sendTelephonyRequest: vi.fn() }));
const modules = vi.hoisted(() => ({ isModuleEnabledForTenant: vi.fn(async (_tenantId: string, _key: string) => true) }));
const logger = vi.hoisted(() => ({ logEvent: vi.fn(), errorDetail: (error: unknown) => ({ message: String(error instanceof Error ? error.message : error) }) }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/module-entitlements", () => modules);
vi.mock("@/lib/server/logger", () => logger);
const notices = vi.hoisted(() => ({ createUserNotification: vi.fn(async (_input: any) => undefined) }));
vi.mock("@/lib/server/notifications", () => notices);
vi.mock("@/lib/server/telephony-transport", () => transport);
vi.mock("@/lib/server/phone", () => ({
  getTenantPhoneSettings: vi.fn(async () => ({ defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" })),
  getTenantPhoneCountry: vi.fn(async () => "IN"),
}));

import { sealSecret } from "@/lib/server/secret-encryption";
import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { buildDispositionRequest, deliverDispositionPush, enqueueDispositionPush } from "@/lib/server/telephony-disposition-push";

const config: Record<string, unknown> = {
  provider: "custom", callDispositionEnabled: true,
  callDispositionUrl: "https://dialer.example.com/dispose", callDispositionMethod: "POST", callDispositionRequestType: "FORM",
  callDispositionTemplate: "callid={{call.providerId}}&disposition=@disposition&ref={{call.id}}&notes={{disposition.notes}}",
  callDispositionHeaders: [{ key: "HTTP_AUTHORIZATION", value: sealSecret("tok-1", { purpose: "telephony.disposition_header", tenantId: "tenant-1" }) }],
};

type Prime = { config?: Record<string, unknown>; isActive?: boolean; callProvider?: string };
// Delivery reads, in order: the settings, the call's provider, the disposition, the call, the user.
function primeDelivery(options: Prime = {}) {
  const disposition = { id: "d-1", outcomeName: "Interested", notes: "call me", callLogId: "log-1", createdBy: "user-1" };
  const call = { id: "log-1", provider: options.callProvider ?? "custom", providerCallId: "MC-9", status: "completed", direction: "OUTBOUND", duration: 95, fromNumber: "+918045000000", toNumber: "+919876543210", leadId: null, opportunityId: null };
  db.queryOne.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes('from "IntegrationSetting"') && text.includes("config")) return { id: "set-1", config: options.config ?? config, isActive: options.isActive ?? true };
    if (text.includes('from "IntegrationSetting"')) return { id: "set-1", webhookToken: null };
    if (text.includes('from "CallDisposition"')) return disposition;
    if (text.includes('select provider from "TelephonyCallLog"')) return { provider: call.provider };
    if (text.includes('from "TelephonyCallLog"')) return call;
    if (text.includes('from "User"')) return { name: "Ravi", email: "r@example.com", phone: "+919000000001" };
    return null;
  });
}

const row = (retryCount = 0) => ({ id: "ob-1", tenantId: "tenant-1", payload: { dispositionId: "d-1", callLogId: "log-1" }, retryCount });
const ok = (status: number, text = "ok") => ({ status, ok: status >= 200 && status < 300, headers: new Headers(), text, truncated: false });
const outboxUpdate = () => {
  const call = db.execute.mock.calls.find(([sql]) => String(sql).startsWith('update "WebhookOutbox"'))!;
  const [status, retryCount, nextRetryAt, httpStatus, responseBody, error, entry] = call[1];
  return { status, retryCount, nextRetryAt, httpStatus, responseBody, error, entry: entry ? JSON.parse(entry) : null };
};
const lastCallMetadataPatch = () => {
  const calls = db.execute.mock.calls.filter(([sql]) => String(sql).includes('update "TelephonyCallLog"'));
  return JSON.parse(calls[calls.length - 1][1][0]);
};

beforeEach(() => {
  db.query.mockReset().mockResolvedValue([]);
  db.queryOne.mockReset();
  db.execute.mockReset().mockResolvedValue(1);
  transport.sendTelephonyRequest.mockReset();
  modules.isModuleEnabledForTenant.mockReset().mockResolvedValue(true);
  logger.logEvent.mockReset();
  notices.createUserNotification.mockClear();
});

describe("enqueueDispositionPush", () => {
  it("queues nothing when the workspace doesn't push", async () => {
    db.queryOne.mockResolvedValueOnce({ config: { ...config, callDispositionEnabled: false }, isActive: true });
    expect(await enqueueDispositionPush("tenant-1", { dispositionId: "d-1", callLogId: "log-1" })).toBeNull();
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("queues nothing for a Plivo call", async () => {
    db.queryOne.mockResolvedValueOnce({ config, isActive: true }).mockResolvedValueOnce({ provider: "plivo" });
    expect(await enqueueDispositionPush("tenant-1", { dispositionId: "d-1", callLogId: "log-1" })).toBeNull();
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("queues only the ids, never the URL or headers", async () => {
    db.queryOne.mockResolvedValueOnce({ config, isActive: true }).mockResolvedValueOnce({ provider: "custom" });
    const id = await enqueueDispositionPush("tenant-1", { dispositionId: "d-1", callLogId: "log-1" });
    expect(id).toBeTruthy();
    const [sql, params] = db.execute.mock.calls.find(([text]) => String(text).includes('insert into "WebhookOutbox"'))!;
    expect(String(sql)).toContain("'TELEPHONY_DISPOSITION'");
    expect(JSON.stringify(params)).not.toContain("dialer.example.com");
    expect(JSON.stringify(params)).not.toContain("tok-1");
    expect(params[2]).toEqual({ dispositionId: "d-1", callLogId: "log-1" });
    expect(lastCallMetadataPatch()).toMatchObject({ status: "QUEUED", attempts: 0 });
  });

  // TR-M12: a failed enqueue is logged and shown on the call, not swallowed.
  it("marks the call FAILED with ENQUEUE_FAILED and logs it when the outbox insert fails", async () => {
    db.queryOne.mockResolvedValueOnce({ config, isActive: true }).mockResolvedValueOnce({ provider: "custom" });
    db.execute.mockImplementation(async (sql: string) => {
      if (String(sql).includes('insert into "WebhookOutbox"')) throw new Error("connection reset");
      return 1;
    });
    expect(await enqueueDispositionPush("tenant-1", { dispositionId: "d-1", callLogId: "log-1" })).toBeNull();
    expect(lastCallMetadataPatch()).toMatchObject({ status: "FAILED", reason: "ENQUEUE_FAILED", attempts: 0 });
    expect(logger.logEvent).toHaveBeenCalledWith("error", "TELEPHONY_DISPOSITION_ENQUEUE_FAILED", expect.objectContaining({ tenantId: "tenant-1", callLogId: "log-1", dispositionId: "d-1" }));
  });

  it("still logs when marking the call also fails, and does not throw", async () => {
    db.queryOne.mockResolvedValueOnce({ config, isActive: true }).mockResolvedValueOnce({ provider: "custom" });
    db.execute.mockRejectedValue(new Error("db down"));
    await expect(enqueueDispositionPush("tenant-1", { dispositionId: "d-1", callLogId: "log-1" })).resolves.toBeNull();
    expect(logger.logEvent).toHaveBeenCalledWith("error", "TELEPHONY_DISPOSITION_ENQUEUE_FAILED", expect.anything());
  });

  it("re-throws inside a caller's transaction after logging, so the caller's rollback is not hidden", async () => {
    const client = { query: vi.fn() } as any;
    db.queryOne.mockResolvedValueOnce({ config, isActive: true }).mockResolvedValueOnce({ provider: "custom" });
    db.execute.mockImplementation(async (sql: string) => {
      if (String(sql).includes('insert into "WebhookOutbox"')) throw new Error("connection reset");
      return 1;
    });
    await expect(enqueueDispositionPush("tenant-1", { dispositionId: "d-1", callLogId: "log-1" }, client)).rejects.toThrow("connection reset");
    expect(logger.logEvent).toHaveBeenCalledWith("error", "TELEPHONY_DISPOSITION_ENQUEUE_FAILED", expect.anything());
  });
});

describe("deliverDispositionPush", () => {
  it("sends the outcome with the provider's call id and the decrypted header", async () => {
    primeDelivery();
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok(200));
    await deliverDispositionPush(row());
    const [url, init, options] = transport.sendTelephonyRequest.mock.calls[0];
    expect(url).toBe("https://dialer.example.com/dispose");
    expect(options).toEqual({ timeoutMs: 15_000, maxResponseBytes: 2048 });
    expect(init.headers).toMatchObject({ HTTP_AUTHORIZATION: "tok-1", "Content-Type": "application/x-www-form-urlencoded" });
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({ callid: "MC-9", disposition: "Interested", ref: "log-1", notes: "call me" });
    expect(outboxUpdate()).toMatchObject({ status: "DELIVERED", httpStatus: 200, retryCount: 1 });
    expect(lastCallMetadataPatch()).toMatchObject({ status: "SENT", attempts: 1, httpStatus: 200 });
  });

  it("retries a failure with back-off", async () => {
    primeDelivery();
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok(500, "boom"));
    const before = Date.now();
    await deliverDispositionPush(row());
    const update = outboxUpdate();
    expect(update).toMatchObject({ status: "PENDING", retryCount: 1, httpStatus: 500, error: "HTTP_500" });
    expect(new Date(update.nextRetryAt).getTime() - before).toBeGreaterThan(55_000);
    expect(new Date(update.nextRetryAt).getTime() - before).toBeLessThan(65_000);
    expect(update.entry).toMatchObject({ status: "FAILED", code: "HTTP_500" });
    expect(lastCallMetadataPatch()).toMatchObject({ status: "QUEUED", attempts: 1 });
  });

  it("gives up after 5 attempts", async () => {
    primeDelivery();
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok(500));
    await deliverDispositionPush(row(4));
    expect(outboxUpdate()).toMatchObject({ status: "FAILED", retryCount: 5 });
    expect(lastCallMetadataPatch()).toMatchObject({ status: "FAILED", attempts: 5 });
  });

  it("tells each admin after the last try, once a day, and not before", async () => {
    primeDelivery();
    db.query.mockResolvedValue([{ id: "admin-1" }]);
    transport.sendTelephonyRequest.mockResolvedValue(ok(500));
    await deliverDispositionPush(row(3));
    expect(notices.createUserNotification).not.toHaveBeenCalled();
    await deliverDispositionPush(row(4));
    expect(notices.createUserNotification).toHaveBeenCalledTimes(1);
    expect(notices.createUserNotification.mock.calls[0][0]).toMatchObject({ userId: "admin-1", message: expect.stringContaining("after 5 tries: it answered with error 500") });
    const answer = db.queryOne.getMockImplementation()!;
    db.queryOne.mockImplementation(async (sql: string) => (String(sql).includes('from "Notification"') ? { id: "n-1" } : answer(sql)));
    await deliverDispositionPush(row(4));
    expect(notices.createUserNotification).toHaveBeenCalledTimes(1);
  });

  it("keeps at most 500 characters of the answer", async () => {
    primeDelivery();
    transport.sendTelephonyRequest.mockResolvedValueOnce(ok(200, "x".repeat(2000)));
    await deliverDispositionPush(row());
    expect(outboxUpdate().responseBody).toHaveLength(500);
  });

  it("treats a redirect as a failure", async () => {
    primeDelivery();
    transport.sendTelephonyRequest.mockResolvedValueOnce({ status: 302, ok: false, headers: new Headers(), text: "", truncated: false });
    await deliverDispositionPush(row());
    expect(outboxUpdate()).toMatchObject({ status: "PENDING", httpStatus: 302, error: "HTTP_302" });
  });

  it("cancels when the settings no longer push", async () => {
    primeDelivery({ config: { ...config, callDispositionEnabled: false } });
    await deliverDispositionPush(row());
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(outboxUpdate()).toMatchObject({ status: "CANCELLED" });
    // The call's badge stops saying "Sending outcome".
    expect(lastCallMetadataPatch()).toMatchObject({ status: "CANCELLED", reason: "PUSH_DISABLED" });
  });

  // TR-M12: the Telephony module switched off after the outcome was queued.
  it("cancels when the Telephony module is off at send time", async () => {
    primeDelivery();
    modules.isModuleEnabledForTenant.mockResolvedValue(false);
    await deliverDispositionPush(row());
    expect(modules.isModuleEnabledForTenant).toHaveBeenCalledWith("tenant-1", "TELEPHONY");
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(outboxUpdate()).toMatchObject({ status: "CANCELLED", error: "MODULE_OFF" });
    expect(lastCallMetadataPatch()).toMatchObject({ status: "CANCELLED", reason: "MODULE_OFF" });
  });

  it("cancels when the call is a Plivo call", async () => {
    primeDelivery({ callProvider: "plivo" });
    await deliverDispositionPush(row());
    expect(transport.sendTelephonyRequest).not.toHaveBeenCalled();
    expect(outboxUpdate()).toMatchObject({ status: "CANCELLED" });
  });

  it("is not retried after the SSRF guard refuses the address", async () => {
    primeDelivery();
    transport.sendTelephonyRequest.mockRejectedValueOnce(new UnsafeDestinationError("blocked"));
    await deliverDispositionPush(row());
    expect(outboxUpdate()).toMatchObject({ status: "FAILED", retryCount: 1, error: "UNSAFE_DESTINATION" });
    expect(lastCallMetadataPatch()).toMatchObject({ status: "FAILED" });
  });

  it("retries a network error", async () => {
    primeDelivery();
    transport.sendTelephonyRequest.mockRejectedValueOnce(new Error("socket hang up"));
    await deliverDispositionPush(row());
    expect(outboxUpdate()).toMatchObject({ status: "PENDING", error: "REQUEST_FAILED" });
  });
});

describe("buildDispositionRequest", () => {
  it("a dry run uses sample values and reads nothing", async () => {
    const request = await buildDispositionRequest("tenant-1", config, "d-x", { dryRun: true });
    expect(db.queryOne).not.toHaveBeenCalled();
    expect(Object.fromEntries(new URLSearchParams(String(request.body)))).toMatchObject({ disposition: "Interested", notes: "Call back tomorrow" });
  });

  it("offers the outcome tokens to the template", async () => {
    primeDelivery();
    const request = await buildDispositionRequest("tenant-1", {
      ...config, callDispositionRequestType: "JSON",
      callDispositionTemplate: '{"s":"{{call.status}}","d":"{{call.direction}}","t":"{{call.duration}}","a":"{{agent.name}}","c":"{{callerId.e164}}"}',
    }, "d-1");
    expect(JSON.parse(String(request.body))).toEqual({ s: "completed", d: "OUTBOUND", t: "95", a: "Ravi", c: "+918045000000" });
  });
});
