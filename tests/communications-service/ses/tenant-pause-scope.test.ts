import { describe, expect, it } from "vitest";
import { createSesAdapter } from "../../../apps/communications/src/ses/adapter";
import { createTenantSesAdapter, createTenantSesApi, type TenantSesSendRequest } from "../../../apps/communications/src/ses/tenant-adapter";
import { CONFIGURATION_RETRY_MIN_MS } from "../../../apps/communications/src/ses/errors";
import { makeSecretsDir, silentLog } from "../helpers";
import { awsError, fakeApi, request as platformRequest, settingsFor, TEST_ACCOUNT_ID } from "./fixtures";

// Review fix (22 Dec 2026, finding 2): one workspace's SES configuration problem pauses only that
// workspace (held as SES_TENANT_PAUSED), every configuration pause retries itself after a growing wait,
// and the platform adapter (sign-in / reset mail) heals the same way.
const tenantAwsFile = "[comm-send-tenant]\naws_access_key_id = AKIATESTTENANTSEND04\naws_secret_access_key = tenantSendSecretValue0123456789abcdefghi\n";
const workspace = (opaque: string, domain: string) => (overrides: Partial<TenantSesSendRequest> = {}): TenantSesSendRequest => ({
  scope: "TENANT", workload: "transactional", intentRef: "obx_0001", attemptId: `att_${Math.random().toString(36).slice(2, 10)}`,
  to: "success@simulator.amazonses.com", subject: "Hi", text: "Hello.", from: `sales@${domain}`,
  configurationSet: `unnatify-prod-tenant-${opaque}-tx`,
  binding: { tenantOpaqueId: opaque, sesTenantName: `unnatify-prod-tenant-${opaque}`, verifiedDomains: [domain] },
  ...overrides,
});
const A = workspace("abcdefghijkl", "acme.com");
const B = workspace("mnopqrstuvwx", "beta.com");

function setup(options: { accountSendingEnabled?: boolean } = {}) {
  const fake = fakeApi();
  fake.callerAccount = TEST_ACCOUNT_ID;
  const files = makeSecretsDir({ comm_aws_sender_tenant: tenantAwsFile });
  const ses = settingsFor({ COMM_SES_SEND_MODE: "allowlist" });
  const api = createTenantSesApi({ settings: ses, secretsDir: files.dir, env: {}, sdk: () => fake });
  files.cleanup();
  const { log, lines } = silentLog();
  let clock = 1_000_000;
  const adapter = createTenantSesAdapter({
    ses, tenant: { enabled: true }, api, log, now: () => clock,
    account: options.accountSendingEnabled === undefined ? undefined : () => ({ productionAccessEnabled: true, sendingEnabled: options.accountSendingEnabled!, readAt: clock }),
  });
  return { fake, adapter, lines, advance: (ms: number) => { clock += ms; } };
}

describe("tenant sender: one workspace's configuration problem (review fix, finding 2)", () => {
  it("pauses only that workspace; others keep sending; the whole sender stays unpaused", async () => {
    const t = setup();
    t.fake.nextSend.push(async () => { throw awsError("NotFoundException", 404); });
    expect(await t.adapter.send(A())).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_RESOURCE_NOT_FOUND" });
    expect(t.adapter.pausedReason()).toBeNull();
    expect(t.adapter.tenantPauses()).toBe(1);
    const sentBefore = t.fake.sent.length;
    expect(await t.adapter.send(A())).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_TENANT_PAUSED", networkCallMade: false });
    expect(t.fake.sent.length).toBe(sentBefore);
    expect(await t.adapter.send(B())).toMatchObject({ outcome: "ACCEPTED" });
    expect(t.lines.some(line => line.includes("ses_tenant_workspace_paused"))).toBe(true);
  });

  it("retries the workspace after the wait; a success clears its pause, a new failure doubles the wait", async () => {
    const t = setup();
    t.fake.nextSend.push(async () => { throw awsError("MailFromDomainNotVerifiedException", 400); });
    await t.adapter.send(A());
    t.advance(CONFIGURATION_RETRY_MIN_MS - 1000);
    expect(await t.adapter.send(A())).toMatchObject({ errorCode: "SES_TENANT_PAUSED" });
    t.advance(2000);
    t.fake.nextSend.push(async () => { throw awsError("MailFromDomainNotVerifiedException", 400); });
    expect(await t.adapter.send(A())).toMatchObject({ errorCode: "SES_MAIL_FROM_NOT_VERIFIED" });
    const held = await t.adapter.send(A());
    expect(held).toMatchObject({ errorCode: "SES_TENANT_PAUSED" });
    expect((held as { retryAfterSeconds?: number }).retryAfterSeconds).toBeGreaterThan(CONFIGURATION_RETRY_MIN_MS / 1000); // doubled
    t.advance(2 * CONFIGURATION_RETRY_MIN_MS + 1000);
    expect(await t.adapter.send(A())).toMatchObject({ outcome: "ACCEPTED" });
    expect(t.adapter.tenantPauses()).toBe(0);
  });

  it("an account-pause code while GetAccount says SendingEnabled is one workspace's pause; otherwise the whole sender", async () => {
    const one = setup({ accountSendingEnabled: true });
    one.fake.nextSend.push(async () => { throw awsError("SendingPausedException", 400); });
    await one.adapter.send(A());
    expect(one.adapter.pausedReason()).toBeNull();
    expect(await one.adapter.send(B())).toMatchObject({ outcome: "ACCEPTED" });
    const all = setup({ accountSendingEnabled: false });
    all.fake.nextSend.push(async () => { throw awsError("SendingPausedException", 400); });
    await all.adapter.send(A());
    expect(all.adapter.pausedReason()).toBe("SES_SENDING_PAUSED");
  });

  it("a credential/access problem still pauses the whole sender, but retries itself after the wait", async () => {
    const t = setup();
    t.fake.nextSend.push(async () => { throw awsError("AccessDeniedException", 403); });
    await t.adapter.send(A());
    expect(t.adapter.pausedReason()).toBe("SES_ACCESS_DENIED");
    expect(await t.adapter.send(B())).toMatchObject({ errorCode: "SES_SENDER_PAUSED" });
    t.advance(CONFIGURATION_RETRY_MIN_MS + 1000);
    expect(t.adapter.pausedReason()).toBeNull();
    expect(await t.adapter.send(B())).toMatchObject({ outcome: "ACCEPTED" });
    expect(t.lines.some(line => line.includes("ses_tenant_sender_auto_retry"))).toBe(true);
  });
});

describe("platform sender: configuration pauses retry themselves (sign-in and reset mail)", () => {
  it("a credential read failure pauses, then clears after the wait", async () => {
    const fake = fakeApi();
    const { log, lines } = silentLog();
    let clock = 5_000_000;
    const adapter = createSesAdapter({ settings: settingsFor(), api: fake, log, now: () => clock });
    fake.nextSend.push(async () => { throw Object.assign(new Error("Could not load credentials"), { name: "CredentialsProviderError" }); });
    await adapter.send(platformRequest());
    expect(adapter.pausedReason()).toBe("SES_CREDENTIALS_UNAVAILABLE");
    clock += CONFIGURATION_RETRY_MIN_MS + 1000;
    expect(adapter.pausedReason()).toBeNull();
    expect(lines.some(line => line.includes("ses_sender_auto_retry"))).toBe(true);
  });
});
