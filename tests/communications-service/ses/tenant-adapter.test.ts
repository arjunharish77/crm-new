import { describe, expect, it } from "vitest";
import { createSesAdapter } from "../../../apps/communications/src/ses/adapter";
import { createTenantSesAdapter, createTenantSesApi, isTenantSesApi, type TenantSesSendRequest } from "../../../apps/communications/src/ses/tenant-adapter";
import { checkTenantSenderCredentialsFile, tenantSenderCredentialsTarget } from "../../../apps/communications/src/ses/tenant-credentials";
import { loadTenantSendSettings } from "../../../apps/communications/src/ses/tenant-settings";
import { loadConfig } from "../../../apps/communications/src/config";
import { makeSecretsDir, senderAwsFile, silentLog } from "../helpers";
import { awsError, fakeApi, request as platformRequest, settingsFor, STAFF, TEST_ACCOUNT_ID } from "./fixtures";

// P2 WP-F (E9, approval A3): the tenant-business adapter. A tenant send needs the tenant credential,
// the workspace's own configuration set and one of its verified From domains; it is dark by default.
const OPAQUE = "abcdefghijkl";
const TX = `unnatify-prod-tenant-${OPAQUE}-tx`;
const MKT = `unnatify-prod-tenant-${OPAQUE}-mkt`;
const TENANT_KEY = "AKIATESTTENANTSEND04";
const TENANT_SECRET = "tenantSendSecretValue0123456789abcdefghi";
const tenantAwsFile = `[comm-send-tenant]\naws_access_key_id = ${TENANT_KEY}\naws_secret_access_key = ${TENANT_SECRET}\n`;

const tenantRequest = (overrides: Partial<TenantSesSendRequest> = {}): TenantSesSendRequest => ({
  scope: "TENANT",
  workload: "transactional",
  intentRef: "obx_0001",
  attemptId: "att_0001",
  to: "success@simulator.amazonses.com",
  subject: "Your quote",
  text: "Here is your quote.",
  from: "sales@acme.com",
  fromName: "Acme Sales",
  configurationSet: TX,
  binding: { tenantOpaqueId: OPAQUE, sesTenantName: `unnatify-prod-tenant-${OPAQUE}`, verifiedDomains: ["acme.com"] },
  ...overrides,
});

function setup(options: { enabled?: boolean; mode?: string } = {}) {
  const fake = fakeApi();
  fake.callerAccount = TEST_ACCOUNT_ID;
  const files = makeSecretsDir({ comm_aws_sender_tenant: tenantAwsFile });
  const ses = settingsFor({ COMM_SES_SEND_MODE: options.mode ?? "allowlist" });
  let built: unknown = null;
  const api = createTenantSesApi({ settings: ses, secretsDir: files.dir, env: {}, sdk: credentials => ((built = credentials), fake) });
  files.cleanup();
  const { log, lines } = silentLog();
  const adapter = createTenantSesAdapter({ ses, tenant: { enabled: options.enabled ?? true }, api, log });
  return { fake, adapter, lines, api, built };
}

describe("tenant send settings and credential (dark by default)", () => {
  it("COMM_TENANT_SEND_ENABLED defaults to false and only accepts a boolean", () => {
    expect(loadTenantSendSettings({})).toEqual({ enabled: false });
    expect(loadTenantSendSettings({ COMM_TENANT_SEND_ENABLED: "true" })).toEqual({ enabled: true });
    expect(() => loadTenantSendSettings({ COMM_TENANT_SEND_ENABLED: "yes" })).toThrow("SETTING_INVALID: COMM_TENANT_SEND_ENABLED");
  });

  it("the sender's config carries it (off by default); the role spec does not require the tenant file", () => {
    const { dir, cleanup } = makeSecretsDir({});
    try {
      const config = loadConfig({ COMM_ROLE: "sender", COMM_ENV: "test", COMM_SECRETS_DIR: dir, CRM_INTERNAL_BASE_URL: "http://web:3000" }, { uid: 10010 });
      expect(config.sender?.tenantSend).toEqual({ enabled: false });
      expect(config.spec.secrets).not.toContain("comm_aws_sender_tenant");
    } finally {
      cleanup();
    }
  });

  it("the tenant credential is its own file and profile; the platform sender's file is refused", () => {
    expect(tenantSenderCredentialsTarget("/run/secrets")).toEqual({ filepath: "/run/secrets/comm_aws_sender_tenant", profile: "comm-send-tenant" });
    const ok = makeSecretsDir({ comm_aws_sender_tenant: tenantAwsFile });
    const platform = makeSecretsDir({ comm_aws_sender_tenant: senderAwsFile });
    const none = makeSecretsDir({});
    try {
      expect(checkTenantSenderCredentialsFile({ secretsDir: ok.dir, strictPermissions: true })).toEqual({ ok: true });
      expect(checkTenantSenderCredentialsFile({ secretsDir: platform.dir, strictPermissions: true })).toEqual({ ok: false, code: "AWS_PROFILE_MISSING" });
      expect(checkTenantSenderCredentialsFile({ secretsDir: none.dir, strictPermissions: true })).toEqual({ ok: false, code: "SECRET_FILE_MISSING" });
      expect(() => createTenantSesApi({ settings: settingsFor(), secretsDir: none.dir, env: {}, sdk: () => fakeApi() })).toThrow("SECRET_FILE_MISSING: comm_aws_sender_tenant");
      expect(() => createTenantSesApi({ settings: settingsFor(), secretsDir: ok.dir, env: { AWS_ACCESS_KEY_ID: "x" }, sdk: () => fakeApi() })).toThrow();
    } finally {
      ok.cleanup();
      platform.cleanup();
      none.cleanup();
    }
  });

  it("only an API built from the tenant credential is accepted (never the platform sender's API)", () => {
    const { log } = silentLog();
    expect(() => createTenantSesAdapter({ ses: settingsFor(), tenant: { enabled: true }, api: fakeApi(), log })).toThrow("TENANT_CREDENTIAL_REQUIRED");
    const { api, built } = setup();
    expect(isTenantSesApi(api)).toBe(true);
    expect(typeof built).toBe("function"); // the tenant file's fromIni provider was handed to the SDK factory
    expect(isTenantSesApi({ ...api })).toBe(false);
  });
});

describe("tenant adapter rules", () => {
  it("dark: COMM_TENANT_SEND_ENABLED=false holds every tenant send before any network call", async () => {
    const { adapter, fake } = setup({ enabled: false });
    const result = await adapter.send(tenantRequest());
    expect(result).toMatchObject({ outcome: "TRANSIENT", errorCode: "TENANT_SEND_DISABLED", networkCallMade: false });
    expect(fake.sent).toHaveLength(0);
    expect(fake.identityCalls).toBe(0);
  });

  it("send mode off still holds tenant sends", async () => {
    const { adapter, fake } = setup({ mode: "off" });
    expect(await adapter.send(tenantRequest())).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_SEND_MODE_OFF", networkCallMade: false });
    expect(fake.sent).toHaveLength(0);
  });

  it("sends with the workspace's SES tenant, its own set and its verified From; tags carry no address or CRM id", async () => {
    const { adapter, fake } = setup();
    const result = await adapter.send(tenantRequest({ replyTo: "help@acme.com" }));
    expect(result).toMatchObject({ outcome: "ACCEPTED", configurationSet: TX, tenantName: `unnatify-prod-tenant-${OPAQUE}`, recipientKind: "SIMULATOR" });
    expect(fake.sent[0]).toMatchObject({
      FromEmailAddress: "Acme Sales <sales@acme.com>",
      ReplyToAddresses: ["help@acme.com"],
      ConfigurationSetName: TX,
      TenantName: `unnatify-prod-tenant-${OPAQUE}`,
      EmailTags: [{ Name: "crm_scope", Value: "T" }, { Name: "crm_intent", Value: "obx_0001" }, { Name: "crm_attempt", Value: "att_0001" }, { Name: "crm_workload", Value: "transactional" }, { Name: "crm_env", Value: "test" }],
    });
    expect(JSON.stringify(fake.sent[0].EmailTags)).not.toMatch(/@/);
    // Campaigns use the marketing set.
    expect(await adapter.send(tenantRequest({ workload: "campaign", configurationSet: MKT }))).toMatchObject({ outcome: "ACCEPTED", configurationSet: MKT });
  });

  it("only the workspace's OWN set: another workspace's, a platform set, the wrong profile or an unknown name is refused", async () => {
    const { adapter, fake } = setup();
    for (const set of ["unnatify-prod-tenant-zzzzzzzzzzzz-tx", "unnatify-prod-platform-system", MKT, "unnatify-prod-tenant-abcdefghijkl", "anything"]) {
      expect(await adapter.send(tenantRequest({ configurationSet: set })), set).toMatchObject({ outcome: "REJECTED", errorCode: "TENANT_CONFIGURATION_SET_NOT_OWN", networkCallMade: false });
    }
    expect(fake.sent).toHaveLength(0);
  });

  it("only from a verified domain of the workspace, exactly; never a platform domain", async () => {
    const { adapter, fake } = setup();
    expect(await adapter.send(tenantRequest({ from: "sales@other.com" }))).toMatchObject({ outcome: "REJECTED", errorCode: "DOMAIN_UNVERIFIED" });
    expect(await adapter.send(tenantRequest({ from: "sales@mail.acme.com" }))).toMatchObject({ outcome: "REJECTED", errorCode: "DOMAIN_UNVERIFIED" });
    expect(await adapter.send(tenantRequest({ from: "no-reply@auth.unnatify.com", binding: { ...tenantRequest().binding, verifiedDomains: ["auth.unnatify.com"] } }))).toMatchObject({ outcome: "REJECTED", errorCode: "TENANT_FROM_PLATFORM_DOMAIN" });
    expect(await adapter.send(tenantRequest({ binding: { ...tenantRequest().binding, verifiedDomains: [] } }))).toMatchObject({ outcome: "REJECTED", errorCode: "DOMAIN_UNVERIFIED" });
    expect(await adapter.send(tenantRequest({ from: "sales@acme.com\r\nBcc: x@y.z" }))).toMatchObject({ outcome: "REJECTED", errorCode: "SES_FROM_INVALID" });
    expect(await adapter.send(tenantRequest({ fromName: "Evil\r\nBcc: x" }))).toMatchObject({ outcome: "REJECTED", errorCode: "SES_FROM_NAME_INVALID" });
    expect(await adapter.send(tenantRequest({ replyTo: "support@unnatify.com" }))).toMatchObject({ outcome: "REJECTED", errorCode: "TENANT_REPLY_TO_NOT_ALLOWED" });
    expect(fake.sent).toHaveLength(0);
  });

  it("refuses platform scope, a forged binding and the platform tenant name", async () => {
    const { adapter, fake } = setup();
    expect(await adapter.send({ ...tenantRequest(), scope: "PLATFORM" } as unknown as TenantSesSendRequest)).toMatchObject({ outcome: "REJECTED", errorCode: "TENANT_SCOPE_REQUIRED" });
    expect(await adapter.send(tenantRequest({ binding: { ...tenantRequest().binding, sesTenantName: "unnatify-platform" } }))).toMatchObject({ outcome: "REJECTED", errorCode: "TENANT_BINDING_INVALID" });
    expect(await adapter.send(tenantRequest({ binding: { ...tenantRequest().binding, sesTenantName: "unnatify-prod-tenant-zzzzzzzzzzzz" } }))).toMatchObject({ outcome: "REJECTED", errorCode: "TENANT_BINDING_INVALID" });
    expect(await adapter.send(tenantRequest({ binding: { ...tenantRequest().binding, tenantOpaqueId: "tenant_1" } }))).toMatchObject({ outcome: "REJECTED", errorCode: "TENANT_BINDING_INVALID" });
    expect(await adapter.send(tenantRequest({ workload: "auth" as never }))).toMatchObject({ outcome: "REJECTED", errorCode: "SES_REQUEST_INVALID" });
    expect(fake.sent).toHaveLength(0);
  });

  it("the P1 send-mode guard applies: allowlist holds an external recipient, allows staff", async () => {
    const { adapter, fake } = setup({ mode: "allowlist" });
    expect(await adapter.send(tenantRequest({ to: "customer@example.com" }))).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_RECIPIENT_NOT_ALLOWED", networkCallMade: false });
    expect(await adapter.send(tenantRequest({ to: STAFF }))).toMatchObject({ outcome: "ACCEPTED", recipientKind: "STAFF" });
    expect(fake.sent).toHaveLength(1);
  });

  it("account mismatch on the tenant credential pauses tenant sending; SES errors are classified like platform sends", async () => {
    const mismatch = setup();
    mismatch.fake.callerAccount = "999999999999";
    expect(await mismatch.adapter.send(tenantRequest())).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_ACCOUNT_MISMATCH", networkCallMade: false, pauseSending: true });
    expect(mismatch.adapter.pausedReason()).toBe("SES_ACCOUNT_MISMATCH");
    const denied = setup();
    denied.fake.nextSend.push(async () => { throw awsError("AccessDeniedException", 403); });
    const result = await denied.adapter.send(tenantRequest());
    expect(result.outcome).not.toBe("ACCEPTED");
    expect(result).toMatchObject({ networkCallMade: true, configurationSet: TX });
  });
});

describe("platform adapter unchanged", () => {
  it("still refuses TENANT scope before any network call", async () => {
    const fake = fakeApi();
    const { log } = silentLog();
    const adapter = createSesAdapter({ settings: settingsFor(), api: fake, log });
    expect(await adapter.send(platformRequest({ scope: "TENANT" }))).toMatchObject({ outcome: "REJECTED", errorCode: "DOMAIN_UNVERIFIED", networkCallMade: false });
    expect(fake.sent).toHaveLength(0);
  });
});
