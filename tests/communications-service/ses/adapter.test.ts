import { describe, expect, it } from "vitest";
import { createSesAdapter, type SesAdapterOptions } from "../../../apps/communications/src/ses/adapter";
import type { SesAlert } from "../../../apps/communications/src/ses/errors";
import { SES_LIVE_CONFIRMATION } from "../../../apps/communications/src/ses/settings";
import { silentLog } from "../helpers";
import { awsError, fakeApi, netError, request, settingsFor, STAFF } from "./fixtures";

// WP-7 adapter with a recording fake of the SDK binding (no network).
function make(overrides: Record<string, string | undefined> = {}, options: Partial<SesAdapterOptions> = {}) {
  const api = fakeApi();
  const { log, lines } = silentLog();
  const alerts: SesAlert[] = [];
  const adapter = createSesAdapter({ settings: settingsFor(overrides), api, log, onAlert: alert => void alerts.push(alert), ...options });
  return { adapter, api, lines, alerts };
}

describe("SES adapter: request shape", () => {
  it("sends TenantName, ConfigurationSetName, the approved From, UTF-8 simple content and correlation tags", async () => {
    const { adapter, api } = make();
    const result = await adapter.send(request());
    expect(result).toMatchObject({ outcome: "ACCEPTED", providerMessageId: "msg-1", configurationSet: "test-platform-auth", tenantName: "test-platform-tenant", recipientKind: "SIMULATOR" });
    expect(api.sent).toHaveLength(1);
    const input = api.sent[0];
    expect(input.TenantName).toBe("test-platform-tenant");
    expect(input.ConfigurationSetName).toBe("test-platform-auth");
    expect(input.FromEmailAddress).toBe("Unnatify <no-reply@auth.example.test>");
    expect(input.Destination).toEqual({ ToAddresses: ["success@simulator.amazonses.com"] });
    expect(input.Content.Simple.Subject).toEqual({ Data: "Reset your password", Charset: "UTF-8" });
    expect(input.Content.Simple.Body.Text.Charset).toBe("UTF-8");
    expect(input.Content.Simple.Body.Html?.Charset).toBe("UTF-8");
    expect(input.EmailTags).toEqual([
      { Name: "crm_scope", Value: "P" },
      { Name: "crm_intent", Value: "pmi_0001" },
      { Name: "crm_attempt", Value: "att_0001" },
      { Name: "crm_workload", Value: "auth" },
      { Name: "crm_env", Value: "test" },
    ]);
    // no raw MIME, no custom headers, no tracking overrides
    expect(Object.keys(input).sort()).toEqual(["ConfigurationSetName", "Content", "Destination", "EmailTags", "FromEmailAddress", "TenantName"]);
    expect(Object.keys(input.Content)).toEqual(["Simple"]);
  });

  it("tags respect SES limits and never contain an address", async () => {
    const { adapter, api } = make();
    await adapter.send(request());
    for (const tag of api.sent[0].EmailTags) {
      expect(tag.Name).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
      expect(tag.Value).toMatch(/^[A-Za-z0-9_-]{1,256}$/);
    }
    expect(JSON.stringify(api.sent[0].EmailTags)).not.toContain("@");
  });

  it("SYSTEM uses the system configuration set and From; test sends use the test set", async () => {
    const { adapter, api } = make({ COMM_SES_SEND_MODE: "allowlist" });
    await adapter.send(request({ category: "SYSTEM", workload: "transactional" }));
    expect(api.sent[0]).toMatchObject({ ConfigurationSetName: "test-platform-system", FromEmailAddress: "Unnatify <notifications@notify.example.test>" });
    await adapter.send(request({ to: STAFF, test: true }));
    expect(api.sent[1].ConfigurationSetName).toBe("test-platform-test");
  });

  it("adds the configured Reply-To only, and refuses a different one", async () => {
    const { adapter, api } = make({ COMM_SES_REPLY_TO: "support@example.test" });
    await adapter.send(request());
    expect(api.sent[0].ReplyToAddresses).toEqual(["support@example.test"]);
    // Review M-4: a CRM/service Reply-To disagreement is our misconfiguration: held with an alert, not rejected.
    expect(await adapter.send(request({ replyTo: "attacker@example.com" }))).toMatchObject({
      outcome: "TRANSIENT", failureClass: "CONFIGURATION", errorCode: "SES_REPLY_TO_NOT_APPROVED", networkCallMade: false, pauseSending: false,
      retryAfterSeconds: 300, alert: { code: "SES_CONFIGURATION", errorCode: "SES_REPLY_TO_NOT_APPROVED" },
    });
    expect(api.sent).toHaveLength(1);
  });

  it("review M-4: a Reply-To from the CRM while the service has none is held, never sent", async () => {
    const { adapter, api, alerts } = make();
    expect(await adapter.send(request({ replyTo: "support@example.test" }))).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_REPLY_TO_NOT_APPROVED", networkCallMade: false });
    expect(api.sent).toHaveLength(0);
    expect(alerts).toHaveLength(1);
    // Not latched: the next correctly configured message still goes out.
    expect(await adapter.send(request())).toMatchObject({ outcome: "ACCEPTED" });
  });

  it("refuses before any network call: TENANT scope, CR/LF subject, bad tags, wrong From, set mismatch, workload mismatch", async () => {
    const { adapter, api } = make();
    const refusals: Array<[Parameters<typeof request>[0], string]> = [
      [{ scope: "TENANT" }, "DOMAIN_UNVERIFIED"],
      [{ subject: "Hello\r\nBcc: x@y.z" }, "SES_SUBJECT_INVALID"],
      [{ subject: "" }, "SES_SUBJECT_INVALID"],
      [{ text: "" }, "SES_BODY_INVALID"],
      [{ intentRef: "tenant:123" }, "SES_TAG_INVALID"],
      [{ attemptId: "a.b" }, "SES_TAG_INVALID"],
      [{ from: "Unnatify <no-reply@auth.example.test>\r\nBcc: x@y.z" }, "SES_REQUEST_INVALID"],
      [{ workload: "transactional" }, "SES_REQUEST_INVALID"],
    ];
    for (const [overrides, errorCode] of refusals) {
      expect(await adapter.send(request(overrides)), errorCode).toMatchObject({ outcome: "REJECTED", errorCode, networkCallMade: false });
    }
    // Review M-4: From / configuration-set disagreements with the CRM are held (TRANSIENT + hold code), not rejected.
    const holds: Array<[Parameters<typeof request>[0], string]> = [
      [{ from: "ceo@unnatify.example" }, "SES_FROM_NOT_APPROVED"],
      [{ from: "Unnatify <notifications@notify.example.test>" }, "SES_FROM_NOT_APPROVED"],
      [{ configurationSet: "test-platform-system" }, "SES_CONFIGURATION_SET_MISMATCH"],
    ];
    for (const [overrides, errorCode] of holds) {
      expect(await adapter.send(request(overrides)), errorCode).toMatchObject({ outcome: "TRANSIENT", failureClass: "CONFIGURATION", errorCode, networkCallMade: false, pauseSending: false });
    }
    expect(api.sent).toHaveLength(0);
    // the approved From (with or without display name) is accepted
    expect(await adapter.send(request({ from: "Unnatify <no-reply@auth.example.test>" }))).toMatchObject({ outcome: "ACCEPTED" });
  });
});

describe("SES adapter: send-mode guard inside the adapter", () => {
  it("off (default) sends nothing and asks the dispatcher to pause", async () => {
    const { adapter, api } = make({ COMM_SES_SEND_MODE: "off" });
    expect(await adapter.send(request())).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_SEND_MODE_OFF", pauseSending: true, networkCallMade: false });
    expect(api.sent).toHaveLength(0);
    expect(api.identityCalls).toBe(0);
  });

  it("simulator mode holds a real recipient (review M-4: TRANSIENT, hold code, never sent) and logs no address", async () => {
    const { adapter, api, lines } = make();
    const result = await adapter.send(request({ to: "person@example.com" }));
    expect(result).toMatchObject({ outcome: "TRANSIENT", failureClass: "GUARD", errorCode: "SES_RECIPIENT_NOT_ALLOWED", guardReason: "SES_RECIPIENT_NOT_ALLOWED", networkCallMade: false, retryAfterSeconds: 300 });
    expect(api.sent).toHaveLength(0);
    expect(lines.join("\n")).not.toContain("person@example.com");
  });

  it("the test configuration set refuses an external recipient even in live mode", async () => {
    const { adapter, api } = make({ COMM_SES_SEND_MODE: "live", COMM_SES_LIVE_CONFIRM: SES_LIVE_CONFIRMATION });
    await adapter.accountStatus();
    expect(await adapter.send(request({ to: "person@example.com", test: true }))).toMatchObject({ guardReason: "SES_TEST_SET_RECIPIENT_NOT_ALLOWED" });
    expect(api.sent).toHaveLength(0);
  });

  it("live sends to external recipients only after GetAccount shows production access and sending enabled", async () => {
    const { adapter, api } = make({ COMM_SES_SEND_MODE: "live", COMM_SES_LIVE_CONFIRM: SES_LIVE_CONFIRMATION });
    expect(await adapter.send(request({ to: "person@example.com" }))).toMatchObject({ guardReason: "SES_LIVE_BLOCKED" });
    api.account = { ProductionAccessEnabled: false, SendingEnabled: true };
    await adapter.accountStatus();
    expect(await adapter.send(request({ to: "person@example.com" }))).toMatchObject({ guardReason: "SES_LIVE_BLOCKED" });
    api.account = { ProductionAccessEnabled: true, SendingEnabled: true };
    await adapter.accountStatus();
    expect(await adapter.send(request({ to: "person@example.com" }))).toMatchObject({ outcome: "ACCEPTED", recipientKind: "EXTERNAL" });
  });

  it("live settings without the confirmation cannot even build an adapter", () => {
    const settings = { ...settingsFor({ COMM_SES_SEND_MODE: "live", COMM_SES_LIVE_CONFIRM: SES_LIVE_CONFIRMATION }), liveConfirmed: false };
    expect(() => createSesAdapter({ settings, api: fakeApi(), log: silentLog().log })).toThrow(/SES_LIVE_NOT_CONFIRMED/);
  });
});

describe("SES adapter: account, region and identity", () => {
  it("verifies the STS account once, then sends", async () => {
    const { adapter, api } = make();
    await adapter.send(request());
    await adapter.send(request({ attemptId: "att_0002" }));
    expect(api.identityCalls).toBe(1);
    expect(api.sent).toHaveLength(2);
  });

  it("an account mismatch never calls SES, pauses the sender and raises an alert", async () => {
    const { adapter, api, alerts } = make();
    api.callerAccount = "999999999999";
    expect(await adapter.send(request())).toMatchObject({ outcome: "TRANSIENT", failureClass: "CONFIGURATION", errorCode: "SES_ACCOUNT_MISMATCH", networkCallMade: false, pauseSending: true, retryAfterSeconds: 300 });
    expect(api.sent).toHaveLength(0);
    expect(alerts).toEqual([{ code: "SES_CONFIGURATION", errorCode: "SES_ACCOUNT_MISMATCH", providerErrorName: null }]);
    expect(adapter.pausedReason()).toBe("SES_ACCOUNT_MISMATCH");
  });

  it("an STS network failure is retryable because SES was never called", async () => {
    const { adapter, api } = make();
    api.callerAccount = () => Promise.reject(netError("ECONNRESET"));
    expect(await adapter.send(request())).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_IDENTITY_UNVERIFIED", networkCallMade: false });
    expect(api.sent).toHaveLength(0);
    expect(adapter.pausedReason()).toBeNull();
  });

  it("a client in another region is refused", async () => {
    const api = fakeApi("us-east-1");
    const adapter = createSesAdapter({ settings: settingsFor(), api, log: silentLog().log, onAlert: () => {} });
    expect(await adapter.send(request())).toMatchObject({ errorCode: "SES_REGION_MISMATCH", networkCallMade: false });
    expect(api.sent).toHaveLength(0);
  });

  it("accountStatus returns the quotas to the caller", async () => {
    const { adapter } = make();
    const result = await adapter.accountStatus();
    expect(result).toMatchObject({ ok: true, status: { productionAccessEnabled: true, sendingEnabled: true, enforcementStatus: "HEALTHY", maxSendRate: 14, max24HourSend: 50_000, sentLast24Hours: 3 } });
    expect(adapter.lastAccountStatus()).toMatchObject({ maxSendRate: 14 });
  });

  it("accountStatus failures are classified and configuration failures alert", async () => {
    const { adapter, api, alerts } = make();
    api.getAccount = () => Promise.reject(awsError("AccessDeniedException", 403));
    expect(await adapter.accountStatus()).toMatchObject({ ok: false, failure: { failureClass: "CONFIGURATION", errorCode: "SES_ACCESS_DENIED" } });
    expect(alerts).toHaveLength(1);
  });
});

describe("SES adapter: failures from SendEmail", () => {
  it("throttling is retryable and does not pause", async () => {
    const { adapter, api } = make();
    api.nextSend.push(() => Promise.reject(awsError("TooManyRequestsException", 429)));
    expect(await adapter.send(request())).toMatchObject({ outcome: "TRANSIENT", failureClass: "RETRYABLE", retryable: true, networkCallMade: true, pauseSending: false });
    expect(adapter.pausedReason()).toBeNull();
  });

  it("a modelled SES 5xx is UNKNOWN_ACCEPTANCE: not retryable and no pause", async () => {
    const { adapter, api } = make();
    api.nextSend.push(() => Promise.reject(awsError("InternalServiceErrorException", 500)));
    expect(await adapter.send(request())).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", failureClass: "UNKNOWN_ACCEPTANCE", errorCode: "SES_SERVICE_ERROR", retryable: false, networkCallMade: true, pauseSending: false });
    expect(adapter.pausedReason()).toBeNull();
  });

  it("MessageRejected is permanent", async () => {
    const { adapter, api } = make();
    api.nextSend.push(() => Promise.reject(awsError("MessageRejected", 400)));
    expect(await adapter.send(request())).toMatchObject({ outcome: "REJECTED", failureClass: "PERMANENT", errorCode: "SES_MESSAGE_REJECTED", retryable: false });
  });

  it("AccessDenied pauses the adapter: later sends are refused without any network call until resume()", async () => {
    const { adapter, api, alerts } = make();
    api.nextSend.push(() => Promise.reject(awsError("AccessDeniedException", 403)));
    expect(await adapter.send(request())).toMatchObject({ outcome: "TRANSIENT", failureClass: "CONFIGURATION", pauseSending: true, alert: { code: "SES_CONFIGURATION" } });
    expect(alerts).toHaveLength(1);
    expect(await adapter.send(request({ attemptId: "att_0002" }))).toMatchObject({ outcome: "TRANSIENT", failureClass: "PAUSED", errorCode: "SES_SENDER_PAUSED", networkCallMade: false });
    expect(api.sent).toHaveLength(1);
    adapter.resume();
    expect(await adapter.send(request({ attemptId: "att_0003" }))).toMatchObject({ outcome: "ACCEPTED" });
  });

  it("SendingPaused holds the message (TRANSIENT), pauses and alerts as an account-level failure", async () => {
    const { adapter, api, alerts } = make();
    api.nextSend.push(() => Promise.reject(awsError("SendingPausedException", 400)));
    expect(await adapter.send(request())).toMatchObject({
      outcome: "TRANSIENT",
      failureClass: "ACCOUNT_PAUSED",
      errorCode: "SES_SENDING_PAUSED",
      retryable: true,
      retryAfterSeconds: 20,
      pauseSending: true,
    });
    expect(alerts[0].code).toBe("SES_ACCOUNT_PAUSED");
    expect(adapter.pausedReason()).toBe("SES_SENDING_PAUSED");
    // Later sends are held locally with no network call until resume(); an account pause holds them only 20 s
    // (WP-3P F7: the sender resumes itself when GetAccount reports SendingEnabled again).
    expect(await adapter.send(request({ attemptId: "att_0002" }))).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_SENDER_PAUSED", networkCallMade: false, retryAfterSeconds: 20 });
    expect(api.sent).toHaveLength(1);
  });

  it("WP-3P F7: a configuration latch keeps the 300 s hold for locally refused sends", async () => {
    const { adapter, api } = make();
    api.nextSend.push(() => Promise.reject(awsError("AccessDeniedException", 403)));
    await adapter.send(request());
    expect(await adapter.send(request({ attemptId: "att_0002" }))).toMatchObject({ errorCode: "SES_SENDER_PAUSED", networkCallMade: false, retryAfterSeconds: 300 });
  });

  it("AccountSuspended is held (TRANSIENT) with its own code, never REJECTED", async () => {
    const { adapter, api, alerts } = make();
    api.nextSend.push(() => Promise.reject(awsError("AccountSuspendedException", 400)));
    expect(await adapter.send(request())).toMatchObject({ outcome: "TRANSIENT", failureClass: "ACCOUNT_PAUSED", errorCode: "SES_ACCOUNT_SUSPENDED", pauseSending: true });
    expect(alerts).toEqual([{ code: "SES_ACCOUNT_PAUSED", errorCode: "SES_ACCOUNT_SUSPENDED", providerErrorName: "AccountSuspendedException" }]);
  });

  it("a hang past the deadline is UNKNOWN_ACCEPTANCE (aborted, never retryable, no second call)", async () => {
    const { adapter, api } = make({}, { callDeadlineMs: 50 });
    let aborted = false;
    api.nextSend.push((_input, signal) => new Promise(() => signal.addEventListener("abort", () => (aborted = true))));
    expect(await adapter.send(request())).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", failureClass: "UNKNOWN_ACCEPTANCE", retryable: false, networkCallMade: true });
    expect(aborted).toBe(true);
    expect(api.sent).toHaveLength(1);
  });

  it("a connection reset after sending is UNKNOWN_ACCEPTANCE", async () => {
    const { adapter, api } = make();
    api.nextSend.push(() => Promise.reject(Object.assign(new Error("read ECONNRESET"), { name: "TimeoutError", code: "ECONNRESET" })));
    expect(await adapter.send(request())).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_CONNECTION_RESET" });
  });

  it("a 2xx without a MessageId is UNKNOWN_ACCEPTANCE", async () => {
    const { adapter, api } = make();
    api.nextSend.push(() => Promise.resolve({}));
    expect(await adapter.send(request())).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_ACCEPTED_WITHOUT_MESSAGE_ID" });
  });

  it("connection refused is retryable", async () => {
    const { adapter, api } = make();
    api.nextSend.push(() => Promise.reject(netError("ECONNREFUSED")));
    expect(await adapter.send(request())).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_NETWORK_UNREACHABLE" });
  });

  it("logs carry codes and refs, never recipients, subjects or bodies", async () => {
    const { adapter, api, lines } = make({ COMM_SES_SEND_MODE: "allowlist" });
    await adapter.send(request({ to: STAFF }));
    api.nextSend.push(() => Promise.reject(awsError("MessageRejected", 400, { message: `rejected ${STAFF}` })));
    await adapter.send(request({ to: STAFF, attemptId: "att_0002" }));
    const text = lines.join("\n");
    expect(text).not.toContain(STAFF);
    expect(text).not.toContain("Reset your password");
    expect(text).toContain("ses_send_accepted");
    expect(text).toContain("SES_MESSAGE_REJECTED");
  });
});
