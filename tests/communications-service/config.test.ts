import { describe, expect, it } from "vitest";
import { describeConfig, FORBIDDEN_AWS_ENV, loadBaseConfig, loadConfig } from "../../apps/communications/src/config";
import { CommConfigError } from "../../apps/communications/src/errors";
import { COMM_ROLE_SPECS, COMM_ROLES, isCommRole } from "../../apps/communications/src/role";
import { sesEnv } from "./ses/fixtures";

// Communications P1 Task P1-1.2: configuration (non-secret settings only; secrets are files).
const sender = { COMM_ROLE: "sender", COMM_ENV: "development", CRM_INTERNAL_BASE_URL: "http://web:3000" };
const events = { COMM_ROLE: "events", COMM_ENV: "development" };
const provisioner = { COMM_ROLE: "provisioner", COMM_ENV: "development", CRM_INTERNAL_BASE_URL: "http://web:3000" };

function refusal(fn: () => unknown): CommConfigError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CommConfigError);
    return error as CommConfigError;
  }
  throw new Error("expected a CommConfigError");
}

describe("communications config: roles", () => {
  it("requires COMM_ROLE and refuses anything but sender|events|provisioner", () => {
    expect(refusal(() => loadConfig({ COMM_ENV: "development" })).message).toBe("SETTING_REQUIRED: COMM_ROLE");
    expect(COMM_ROLES).toEqual(["sender", "events", "provisioner"]);
    expect(isCommRole("provisioner")).toBe(true);
    for (const role of ["both", "SENDER", "dispatcher", " events2", "Provisioner", "provision", "all"]) {
      expect(refusal(() => loadConfig({ ...events, COMM_ROLE: role })).code).toBe("COMM_ROLE_INVALID");
    }
  });

  it("gives each role its own files, AWS profile, heartbeat and drain default", () => {
    const s = loadConfig(sender, { uid: 10010 });
    const e = loadConfig(events, { uid: 10010 });
    expect(s.spec).toBe(COMM_ROLE_SPECS.sender);
    expect(e.spec).toBe(COMM_ROLE_SPECS.events);
    expect(s.spec.secrets).toEqual(["comm_aws_ses_sender", "comm_database_url", "comm_redis_url", "comm_signing_keys"]);
    expect(e.spec.secrets).toEqual(["comm_aws_sqs_events", "comm_database_url", "comm_redis_url"]);
    expect(e.spec.secrets).not.toContain("comm_signing_keys");
    expect([s.spec.awsProfile, e.spec.awsProfile]).toEqual(["comm-send", "comm-events"]);
    expect([s.spec.heartbeatName, e.spec.heartbeatName]).toEqual(["comm-sender", "comm-events"]);
    expect([s.drainTimeoutMs, e.drainTimeoutMs]).toEqual([45_000, 20_000]);
    expect(s.events).toBeNull();
    expect(e.sender).toBeNull();
    expect(s.provisioner).toBeNull();
    expect(e.provisioner).toBeNull();
  });

  it("P2 provisioner role: own AWS file/profile, signing keys, NO database or Redis file, 30 s drain", () => {
    const spec = COMM_ROLE_SPECS.provisioner;
    expect(spec).toEqual({
      role: "provisioner",
      heartbeatName: "comm-provisioner",
      awsSecret: "comm_aws_provisioner",
      awsProfile: "comm-provision",
      secrets: ["comm_aws_provisioner", "comm_signing_keys"],
      defaultDrainTimeoutMs: 30_000,
    });
    expect(Object.isFrozen(spec)).toBe(true);
    expect(spec.secrets).not.toContain("comm_database_url");
    expect(spec.secrets).not.toContain("comm_redis_url");
    // No other role mounts the provisioner key; the provisioner mounts no other role's key.
    expect(COMM_ROLE_SPECS.sender.secrets).not.toContain("comm_aws_provisioner");
    expect(COMM_ROLE_SPECS.events.secrets).not.toContain("comm_aws_provisioner");
    expect(spec.secrets).not.toContain("comm_aws_ses_sender");
    expect(spec.secrets).not.toContain("comm_aws_sqs_events");
    const p = loadConfig(provisioner, { uid: 10010 });
    expect(p.spec).toBe(spec);
    expect(p.drainTimeoutMs).toBe(30_000);
    expect(p.sender).toBeNull();
    expect(p.events).toBeNull();
    expect(p.provisioner).not.toBeNull();
  });
});

describe("communications config: refusals", () => {
  it.each(FORBIDDEN_AWS_ENV.map(name => [name]))("refuses to start when %s is set (even empty)", name => {
    for (const value of ["x", ""]) {
      const error = refusal(() => loadConfig({ ...events, [name]: value }));
      expect(error.code).toBe("AWS_AMBIENT_CREDENTIALS_FORBIDDEN");
      expect(error.setting).toBe(name);
    }
    expect(refusal(() => loadBaseConfig({ ...events, [name]: "x" })).code).toBe("AWS_AMBIENT_CREDENTIALS_FORBIDDEN");
  });

  it("sender: missing CRM_INTERNAL_BASE_URL names the setting, never a value", () => {
    const error = refusal(() => loadConfig({ ...sender, CRM_INTERNAL_BASE_URL: undefined }));
    expect(error.message).toBe("SETTING_REQUIRED: CRM_INTERNAL_BASE_URL");
    const bad = refusal(() => loadConfig({ ...sender, CRM_INTERNAL_BASE_URL: "http://user:hunter2@web:3000" }));
    expect(bad.message).toBe("SETTING_INVALID: CRM_INTERNAL_BASE_URL");
    expect(bad.message).not.toContain("hunter2");
    // events never calls the CRM, so it does not need it
    expect(() => loadConfig(events, { uid: 10010 })).not.toThrow();
  });

  it("refuses a pool above the ceiling of 5", () => {
    expect(refusal(() => loadConfig({ ...events, COMM_DB_POOL_MAX: "50" })).code).toBe("COMM_DB_POOL_MAX_ABOVE_CEILING");
    expect(refusal(() => loadConfig({ ...events, COMM_DB_POOL_MAX: "6" })).code).toBe("COMM_DB_POOL_MAX_ABOVE_CEILING");
    expect(refusal(() => loadConfig({ ...events, COMM_DB_POOL_MAX: "0" })).code).toBe("SETTING_OUT_OF_RANGE");
    expect(loadConfig({ ...events, COMM_DB_POOL_MAX: "5" }).dbPoolMax).toBe(5);
    expect(loadConfig(events).dbPoolMax).toBe(3);
  });

  it("refuses running as root in production, bad booleans and a relative secrets dir", () => {
    expect(refusal(() => loadConfig({ ...events, COMM_ENV: "production" }, { uid: 0 })).code).toBe("COMM_RUNNING_AS_ROOT");
    expect(() => loadConfig({ ...events, COMM_ENV: "production" }, { uid: 10010 })).not.toThrow();
    expect(refusal(() => loadConfig({ ...events, COMM_SERVICE_ENABLED: "yes" })).setting).toBe("COMM_SERVICE_ENABLED");
    expect(refusal(() => loadConfig({ ...events, COMM_SECRETS_DIR: "secrets" })).setting).toBe("COMM_SECRETS_DIR");
    expect(refusal(() => loadConfig({ ...events, COMM_DRAIN_TIMEOUT_MS: "60000" })).setting).toBe("COMM_DRAIN_TIMEOUT_MS");
    expect(refusal(() => loadConfig({ ...sender, COMM_DISPATCH_WORKLOADS: "auth,events" })).setting).toBe("COMM_DISPATCH_WORKLOADS");
  });
});

describe("communications config: defaults and summary", () => {
  it("is dark and strict by default", () => {
    const config = loadConfig({ COMM_ROLE: "events" }, { uid: 10010 });
    expect(config.commEnv).toBe("production");
    expect(config.serviceEnabled).toBe(false);
    expect(config.events?.eventsEnabled).toBe(false);
    expect(config.secretsDir).toBe("/run/secrets");
    expect(config.port).toBe(8080);
    expect(config.awsRegion).toBe("ap-south-1");
    expect(Object.isFrozen(config)).toBe(true);
    const s = loadConfig(sender);
    expect(s.sender?.dispatchWorkloads).toEqual([]);
    // Wiring WP-7: `off` is the default and needs no SES identity settings.
    expect(s.sender?.ses.mode).toBe("off");
    expect(s.sender?.ses.tenantName).toBeNull();
    expect(loadConfig({ ...sender, COMM_SES_SEND_MODE: "off" }).sender?.ses.mode).toBe("off");
  });

  it("COMM_SES_SEND_MODE=live needs the confirmation phrase and is still only a setting (the WP-7 guard authorises sends)", () => {
    expect(refusal(() => loadConfig({ ...sender, ...sesEnv({ COMM_SES_SEND_MODE: "live" }) })).code).toBe("SES_LIVE_NOT_CONFIRMED");
    const config = loadConfig({ ...sender, ...sesEnv({ COMM_SES_SEND_MODE: "live", COMM_SES_LIVE_CONFIRM: "yes-send-to-real-recipients" }) });
    expect(config.sender?.ses).toMatchObject({ mode: "live", liveConfirmed: true });
    expect(Object.keys(config.sender ?? {})).not.toContain("sendAuthorized");
  });

  it("the sender reads SES settings through loadSesSettings (one parser): names the missing setting, refuses a production endpoint", () => {
    expect(refusal(() => loadConfig({ ...sender, COMM_SES_SEND_MODE: "simulator" })).message).toBe("SETTING_REQUIRED: COMM_SES_TENANT_NAME");
    expect(refusal(() => loadConfig({ ...sender, COMM_SES_SEND_MODE: "sandbox" })).message).toBe("SETTING_INVALID: COMM_SES_SEND_MODE");
    expect(loadConfig({ ...sender, ...sesEnv() }).sender?.ses).toMatchObject({ mode: "simulator", tenantName: "test-platform-tenant", testRecipients: ["staff.tester@example.org"] });
    const production = { ...sender, ...sesEnv(), COMM_ENV: "production", COMM_SES_ENDPOINT: "http://127.0.0.1:4566" };
    expect(refusal(() => loadConfig(production, { uid: 10010 })).code).toBe("SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION");
    // The events role ignores the sender's settings entirely.
    expect(loadConfig({ ...events, COMM_SES_SEND_MODE: "nonsense" }).sender).toBeNull();
  });

  it("describeConfig contains no recipient address or URL credential", () => {
    const config = loadConfig({ ...sender, COMM_SES_TEST_RECIPIENTS: "staff.person@unnatividya.com,b@example.org", COMM_DISPATCH_WORKLOADS: "auth" });
    const text = JSON.stringify(describeConfig(config));
    expect(text).not.toContain("staff.person");
    expect(text).not.toContain("@");
    expect(text).toContain('"testRecipientCount":2');
    expect(text).toContain('"mode":"off"');
    expect(text).toContain('"dispatchWorkloads":["auth"]');
  });
});

describe("communications config: events intake settings (WP-8 wiring)", () => {
  const TOPIC = "arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events";
  const QUEUE = "https://sqs.ap-south-1.amazonaws.com/433464105528/unnatify-ses-events-queue";
  const enabled = { ...events, COMM_EVENTS_ENABLED: "true", COMM_SES_EVENTS_TOPIC_ARN: TOPIC, COMM_SES_EVENTS_QUEUE_URL: QUEUE };

  it("disabled (default): the intake settings are not read at all, so a dark deploy needs none", () => {
    const config = loadConfig({ ...events, COMM_SES_EVENTS_TOPIC_ARN: "not-an-arn", COMM_SQS_ENDPOINT: "nonsense" }, { uid: 10010 });
    expect(config.events).toEqual({ eventsEnabled: false, intake: null });
  });

  it("enabled: topic and queue are required and parsed (account and region from the topic)", () => {
    expect(refusal(() => loadConfig({ ...enabled, COMM_SES_EVENTS_TOPIC_ARN: undefined })).message).toBe("SETTING_REQUIRED: COMM_SES_EVENTS_TOPIC_ARN");
    expect(refusal(() => loadConfig({ ...enabled, COMM_SES_EVENTS_QUEUE_URL: undefined })).message).toBe("SETTING_REQUIRED: COMM_SES_EVENTS_QUEUE_URL");
    const config = loadConfig({ ...enabled, COMM_ENV: "production" }, { uid: 10010 });
    expect(config.events?.intake).toEqual({
      topicArn: TOPIC,
      queueUrl: QUEUE,
      account: "433464105528",
      region: "ap-south-1",
      pinnedCertHost: "sns.ap-south-1.amazonaws.com",
      endpoint: null,
    });
    expect(describeConfig(config).events).toEqual({ eventsEnabled: true, intake: { topicArn: TOPIC, queueUrl: QUEUE, customEndpoint: false } });
  });

  it("COMM_SQS_ENDPOINT is refused in production and allowed for a local stand-in otherwise", () => {
    const error = refusal(() => loadConfig({ ...enabled, COMM_ENV: "production", COMM_SQS_ENDPOINT: "http://127.0.0.1:9324" }, { uid: 10010 }));
    expect(error.message).toBe("SETTING_FORBIDDEN_IN_PRODUCTION: COMM_SQS_ENDPOINT");
    expect(loadConfig({ ...enabled, COMM_SQS_ENDPOINT: "http://127.0.0.1:9324" }).events?.intake?.endpoint).toBe("http://127.0.0.1:9324");
  });

  it("a topic in another region than AWS_REGION is refused", () => {
    expect(refusal(() => loadConfig({ ...enabled, COMM_SES_EVENTS_TOPIC_ARN: TOPIC.replace("ap-south-1", "us-east-1") })).code).toBe("SETTING_REGION_MISMATCH");
  });
});

describe("communications config: provisioner settings (P2 wiring)", () => {
  const enabled = { ...provisioner, COMM_TENANT_PROVISIONING_ENABLED: "true", COMM_SES_EXPECTED_ACCOUNT_ID: "433464105528" };

  it("dark by default: provisioning disabled, no account or CRM URL needed", () => {
    const config = loadConfig({ COMM_ROLE: "provisioner" }, { uid: 10010 });
    expect(config.serviceEnabled).toBe(false);
    expect(config.provisioner).toMatchObject({ enabled: false, region: "ap-south-1", expectedAccountId: null, crmInternalBaseUrl: null, batchSize: 5, pollIntervalMs: 30_000, callsPerSecond: 1, endpoint: null });
    expect(Object.isFrozen(config.provisioner)).toBe(true);
  });

  it("enabled: reads loadProvisionerSettings (account and CRM URL required, names the setting)", () => {
    expect(refusal(() => loadConfig({ ...enabled, COMM_SES_EXPECTED_ACCOUNT_ID: undefined })).message).toBe("SETTING_REQUIRED: COMM_SES_EXPECTED_ACCOUNT_ID");
    expect(refusal(() => loadConfig({ ...enabled, CRM_INTERNAL_BASE_URL: undefined })).message).toBe("SETTING_REQUIRED: CRM_INTERNAL_BASE_URL");
    expect(refusal(() => loadConfig({ ...enabled, COMM_TENANT_PROVISIONING_ENABLED: "yes" })).setting).toBe("COMM_TENANT_PROVISIONING_ENABLED");
    expect(refusal(() => loadConfig({ ...enabled, AWS_REGION: "us-east-1" })).code).toBe("PROVISION_REGION_NOT_ALLOWED");
    expect(refusal(() => loadConfig({ ...enabled, COMM_ENV: "production", COMM_SES_PROVISION_ENDPOINT: "http://127.0.0.1:4566" }, { uid: 10010 })).code).toBe("SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION");
    const config = loadConfig({ ...enabled, COMM_ENV: "production" }, { uid: 10010 });
    expect(config.provisioner).toMatchObject({ enabled: true, expectedAccountId: "433464105528", crmInternalBaseUrl: "http://web:3000" });
  });

  it("sender and events never read the provisioner settings, whatever they say", () => {
    for (const env of [sender, events]) {
      const config = loadConfig({ ...env, COMM_TENANT_PROVISIONING_ENABLED: "true", COMM_PROVISION_BATCH_SIZE: "nonsense" }, { uid: 10010 });
      expect(config.provisioner).toBeNull();
      expect(describeConfig(config).provisioner).toBeNull();
    }
  });

  it("the provisioner ignores the sender and events settings", () => {
    const config = loadConfig({ ...provisioner, COMM_SES_SEND_MODE: "nonsense", COMM_DISPATCH_WORKLOADS: "nope", COMM_EVENTS_ENABLED: "maybe" }, { uid: 10010 });
    expect(config.sender).toBeNull();
    expect(config.events).toBeNull();
  });

  it("describeConfig carries describeProvisionerSettings: flags and origins only", () => {
    const config = loadConfig(enabled, { uid: 10010 });
    const summary = describeConfig(config);
    expect(summary.provisioner).toEqual({
      enabled: true,
      region: "ap-south-1",
      accountConfigured: true,
      crmInternalOrigin: "http://web:3000",
      batchSize: 5,
      pollIntervalMs: 30_000,
      callsPerSecond: 1,
      customEndpoint: false,
      configurationSetsEnabled: false,
    });
    expect(summary.files).toEqual(["comm_aws_provisioner", "comm_signing_keys"]);
    expect(summary.awsProfile).toBe("comm-provision");
    expect(JSON.stringify(summary)).not.toContain("433464105528");
  });
});
