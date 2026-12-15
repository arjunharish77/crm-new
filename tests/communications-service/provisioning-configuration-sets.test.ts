import { describe, expect, it } from "vitest";
import { assertEventsTopic, createProvisioningAdapter, tenantSetNameFor } from "../../apps/communications/src/provisioning/adapter";
import { createSesv2ProvisioningApi } from "../../apps/communications/src/provisioning/ses-client";
import { loadProvisionerSettings } from "../../apps/communications/src/provisioning/settings";
import { runProvisioningJob } from "../../apps/communications/src/provisioning/workload";
import {
  classifyConfigurationSet,
  CONFIGURATION_SET_EVENT_TYPES,
  eventTypesMatch,
  tenantConfigurationSetName,
  tenantProfileForWorkload,
} from "../../packages/communication-contracts/src/configuration-sets";
import {
  detectConfigurationSetDrift,
  ProvisioningClaimedJob,
  ProvisioningReportRequest,
  type ConfigurationSetObservation,
} from "../../packages/communication-contracts/src/provisioning";
import { startSesStandin } from "./ses-standin";

// P2 WP-F (p2-1 task 1.5): the workspace's configuration sets, their event destination and tenant
// association, created once and read on every job, against the loopback SES stand-in through the
// real SDK. Create and read only: never an update, a put-options call or a delete.
const ACCOUNT = "433464105528";
const TOPIC = `arn:aws:sns:ap-south-1:${ACCOUNT}:unnatify-ses-events`;
const CREDS = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const OPAQUE = "abcdefghijkl";
const TX = `unnatify-prod-tenant-${OPAQUE}-tx`;
const MKT = `unnatify-prod-tenant-${OPAQUE}-mkt`;
const job = (kind: ProvisioningClaimedJob["kind"], overrides: Partial<ProvisioningClaimedJob> = {}): ProvisioningClaimedJob => ({
  jobId: "job-1", claimId: "claim_abcdefghijklmnop", claimGeneration: 1, leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(), kind,
  target: { awsAccountId: ACCOUNT, region: "ap-south-1", sesTenantName: `unnatify-prod-tenant-${OPAQUE}`, tenantOpaqueId: OPAQUE, domain: "acme.com", mailFromDomain: "bounce.acme.com", identityArn: null },
  expectVerified: false, repairs: [], ...overrides,
});

type Standin = Awaited<ReturnType<typeof startSesStandin>>;
async function withStandin<T>(work: (standin: Standin, adapter: ReturnType<typeof createProvisioningAdapter>) => Promise<T>, options: { sets?: boolean; attempts?: number } = {}) {
  const standin = await startSesStandin(ACCOUNT);
  try {
    const api = createSesv2ProvisioningApi({ region: "ap-south-1", endpoint: standin.endpoint, commEnv: "test" }, async () => CREDS);
    const adapter = createProvisioningAdapter({ api, expectedAccountId: ACCOUNT, sleep: async () => undefined, random: () => 0, attempts: options.attempts, configurationSets: options.sets === false ? null : { topicArn: TOPIC } });
    return await work(standin, adapter);
  } finally {
    await standin.close();
  }
}
const setRequests = (standin: Standin) => standin.state.requests.filter(r => r.path.startsWith("/v2/email/configuration-sets"));
const byName = (observations: ConfigurationSetObservation[] | null | undefined, name: string) => observations?.find(o => o.name === name);

describe("configuration-set names and scopes (contracts)", () => {
  it("names both sets from the SES tenant's opaque id and classifies them back", () => {
    expect(tenantConfigurationSetName(OPAQUE, "TX")).toBe(TX);
    expect(tenantConfigurationSetName(OPAQUE, "MKT")).toBe(MKT);
    expect(classifyConfigurationSet(TX)).toEqual({ scope: "TENANT", name: TX, tenantOpaqueId: OPAQUE, profile: "TX" });
    expect(classifyConfigurationSet(MKT)).toMatchObject({ scope: "TENANT", profile: "MKT" });
    expect(classifyConfigurationSet("unnatify-prod-platform-auth")).toEqual({ scope: "PLATFORM", name: "unnatify-prod-platform-auth" });
    for (const unknown of [null, "", "unnatify-prod-tenant-abcdefghijkl", "x".repeat(65), "unnatify-platform", "my-first-configuration-set"]) expect(classifyConfigurationSet(unknown)).toBeNull();
    expect(() => tenantConfigurationSetName("TENANT-ID", "TX")).toThrow("SES_TENANT_OPAQUE_ID_INVALID");
    expect(TX.length).toBeLessThanOrEqual(64);
  });

  it("the seven P1 event types exactly; campaigns use -mkt, interactive/transactional -tx, auth none", () => {
    expect([...CONFIGURATION_SET_EVENT_TYPES].sort()).toEqual(["BOUNCE", "COMPLAINT", "DELIVERY", "DELIVERY_DELAY", "REJECT", "RENDERING_FAILURE", "SEND"]);
    expect(eventTypesMatch([...CONFIGURATION_SET_EVENT_TYPES].reverse())).toBe(true);
    expect(eventTypesMatch([...CONFIGURATION_SET_EVENT_TYPES, "OPEN"])).toBe(false);
    expect(eventTypesMatch(CONFIGURATION_SET_EVENT_TYPES.slice(1))).toBe(false);
    expect([tenantProfileForWorkload("campaign"), tenantProfileForWorkload("transactional"), tenantProfileForWorkload("interactive"), tenantProfileForWorkload("auth")]).toEqual(["MKT", "TX", "TX", null]);
  });

  it("drift: every way a set can differ from the desired state", () => {
    const ok: ConfigurationSetObservation = {
      name: TX, profile: "TX", exists: true, tagsOk: true, sendingEnabled: true, reputationMetricsEnabled: true,
      eventDestination: { present: true, enabled: true, topicMatches: true, eventTypesMatch: true, otherDestinations: 0 }, associationPresent: true, errorCode: null, outcome: "OK",
    };
    expect(detectConfigurationSetDrift(ok)).toEqual([]);
    expect(detectConfigurationSetDrift({ ...ok, exists: false })).toEqual(["CONFIGURATION_SET_MISSING"]);
    expect(detectConfigurationSetDrift({ ...ok, tagsOk: false, sendingEnabled: false, reputationMetricsEnabled: null })).toEqual(["CONFIGURATION_SET_TAGS_CHANGED", "CONFIGURATION_SET_SENDING_DISABLED", "CONFIGURATION_SET_REPUTATION_METRICS_OFF"]);
    expect(detectConfigurationSetDrift({ ...ok, sendingEnabled: null })).toEqual([]); // SES default: enabled
    expect(detectConfigurationSetDrift({ ...ok, eventDestination: { present: false, enabled: false, topicMatches: false, eventTypesMatch: false, otherDestinations: 0 } })).toEqual(["EVENT_DESTINATION_MISSING"]);
    expect(detectConfigurationSetDrift({ ...ok, eventDestination: { present: true, enabled: false, topicMatches: false, eventTypesMatch: false, otherDestinations: 2 } })).toEqual(["EVENT_DESTINATION_DISABLED", "EVENT_DESTINATION_TOPIC_CHANGED", "EVENT_DESTINATION_TYPES_CHANGED", "EVENT_DESTINATION_UNEXPECTED"]);
    expect(detectConfigurationSetDrift({ ...ok, associationPresent: false })).toEqual(["CONFIGURATION_SET_ASSOCIATION_MISSING"]);
  });
});

describe("provisioner settings and topic (WP-F)", () => {
  const base = { commEnv: "production" as const, awsRegion: "ap-south-1" };
  const on = { COMM_TENANT_PROVISIONING_ENABLED: "true", COMM_SES_EXPECTED_ACCOUNT_ID: ACCOUNT, CRM_INTERNAL_BASE_URL: "http://web:3000" };

  it("dark by default: configuration sets off, the topic not even read", () => {
    const settings = loadProvisionerSettings({ ...on, COMM_SES_EVENTS_TOPIC_ARN: "garbage" }, base);
    expect(settings.configurationSetsEnabled).toBe(false);
    expect(settings.eventsTopicArn).toBeNull();
  });

  it("on: the topic is required, must parse, and must be in ap-south-1 and the expected account", () => {
    expect(loadProvisionerSettings({ ...on, COMM_TENANT_CONFIGURATION_SETS_ENABLED: "true", COMM_SES_EVENTS_TOPIC_ARN: TOPIC }, base)).toMatchObject({ configurationSetsEnabled: true, eventsTopicArn: TOPIC });
    expect(() => loadProvisionerSettings({ ...on, COMM_TENANT_CONFIGURATION_SETS_ENABLED: "true" }, base)).toThrow("SETTING_REQUIRED: COMM_SES_EVENTS_TOPIC_ARN");
    expect(() => loadProvisionerSettings({ ...on, COMM_TENANT_CONFIGURATION_SETS_ENABLED: "true", COMM_SES_EVENTS_TOPIC_ARN: "arn:aws:sns:us-east-1:433464105528:t" }, base)).toThrow("SETTING_INVALID: COMM_SES_EVENTS_TOPIC_ARN");
    expect(() => loadProvisionerSettings({ ...on, COMM_TENANT_CONFIGURATION_SETS_ENABLED: "true", COMM_SES_EVENTS_TOPIC_ARN: "arn:aws:sns:ap-south-1:111111111111:unnatify-ses-events" }, base)).toThrow("SETTING_ACCOUNT_MISMATCH: COMM_SES_EVENTS_TOPIC_ARN");
    expect(() => loadProvisionerSettings({ ...on, COMM_TENANT_CONFIGURATION_SETS_ENABLED: "maybe" }, base)).toThrow("SETTING_INVALID: COMM_TENANT_CONFIGURATION_SETS_ENABLED");
  });

  it("the adapter refuses a topic in another account or region, or not SNS", () => {
    expect(() => assertEventsTopic(TOPIC, ACCOUNT)).not.toThrow();
    for (const topic of ["arn:aws:sns:ap-south-1:111111111111:x", "arn:aws:sns:us-east-1:433464105528:x", "arn:aws:sqs:ap-south-1:433464105528:x", ""]) {
      expect(() => assertEventsTopic(topic, ACCOUNT), topic).toThrow("EVENTS_TOPIC_NOT_ALLOWED");
    }
    expect(tenantSetNameFor({ tenantOpaqueId: OPAQUE }, "TX")).toBe(TX);
  });
});

describe("configuration sets against the SES stand-in (real SDK, no AWS)", () => {
  it("PROVISION with ensure: both sets created with reputation metrics and sending on, our tags, one destination with the seven types, associated", async () => {
    await withStandin(async standin => {
      const adapter = createProvisioningAdapter({
        api: createSesv2ProvisioningApi({ region: "ap-south-1", endpoint: standin.endpoint, commEnv: "test" }, async () => CREDS),
        expectedAccountId: ACCOUNT, sleep: async () => undefined, configurationSets: { topicArn: TOPIC },
      });
      const report = await runProvisioningJob(job("PROVISION", { ensureConfigurationSets: true }), adapter);
      expect(ProvisioningReportRequest.safeParse(report).success).toBe(true);
      expect(report.outcome).toBe("SUCCEEDED");
      const sets = report.observation.configurationSets!;
      expect(sets.map(s => [s.name, s.outcome, detectConfigurationSetDrift(s)])).toEqual([[TX, "OK", []], [MKT, "OK", []]]);
      expect(report.observation.steps.map(s => `${s.step}:${s.result}`)).toEqual([
        "ENSURE_TENANT:CREATED", "ENSURE_IDENTITY:CREATED", "ENSURE_MAIL_FROM:UPDATED", "ENSURE_ASSOCIATION:CREATED", "READ_IDENTITY:REUSED",
        "ENSURE_CONFIGURATION_SET:CREATED", "ENSURE_EVENT_DESTINATION:CREATED", "ENSURE_CONFIGURATION_SET_ASSOCIATION:CREATED",
        "ENSURE_CONFIGURATION_SET:CREATED", "ENSURE_EVENT_DESTINATION:CREATED", "ENSURE_CONFIGURATION_SET_ASSOCIATION:CREATED",
      ]);

      const creates = standin.state.requests.filter(r => r.method === "POST" && r.path === "/v2/email/configuration-sets").map(r => r.body);
      expect(creates.map(b => b.ConfigurationSetName)).toEqual([TX, MKT]);
      for (const body of creates) {
        expect(body).toEqual({
          ConfigurationSetName: expect.any(String),
          ReputationOptions: { ReputationMetricsEnabled: true },
          SendingOptions: { SendingEnabled: true },
          Tags: expect.arrayContaining([{ Key: "Project", Value: "Unnatify" }, { Key: "Environment", Value: "prod" }, { Key: "ManagedBy", Value: "communications" }, { Key: "CrmTenant", Value: OPAQUE }]),
        });
        expect(body).not.toHaveProperty("TrackingOptions"); // no open/click tracking
      }
      const destinations = standin.state.requests.filter(r => r.method === "POST" && r.path.endsWith("/event-destinations"));
      expect(destinations.map(r => r.path)).toEqual([`/v2/email/configuration-sets/${TX}/event-destinations`, `/v2/email/configuration-sets/${MKT}/event-destinations`]);
      for (const { body } of destinations) {
        expect(body).toEqual({ EventDestinationName: "crm-email-events", EventDestination: { Enabled: true, MatchingEventTypes: [...CONFIGURATION_SET_EVENT_TYPES], SnsDestination: { TopicArn: TOPIC } } });
      }
      const associations = standin.state.requests.filter(r => r.method === "POST" && r.path === "/v2/email/tenants/resources").map(r => r.body.ResourceArn);
      expect(associations).toEqual([`arn:aws:ses:ap-south-1:${ACCOUNT}:identity/acme.com`, `arn:aws:ses:ap-south-1:${ACCOUNT}:configuration-set/${TX}`, `arn:aws:ses:ap-south-1:${ACCOUNT}:configuration-set/${MKT}`]);
      for (const request of standin.state.requests) expect(request.authorization).toMatch(/\/ap-south-1\/ses\/aws4_request/);
      // Create and read only: never DELETE, PUT (options), update, or any platform set.
      expect(standin.state.requests.some(r => r.method === "DELETE" || r.method === "PUT" && r.path.includes("configuration-sets") || /platform/.test(r.path) || /outbound-emails/.test(r.path))).toBe(false);
    });
  });

  it("interrupted and repeated: nothing is created twice", async () => {
    await withStandin(async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION", { ensureConfigurationSets: true }), adapter);
      const before = standin.state.requests.filter(r => r.method === "POST").length;
      const again = await runProvisioningJob(job("PROVISION", { claimGeneration: 2, ensureConfigurationSets: true }), adapter);
      expect(again.observation.steps.slice(5).map(s => s.result)).toEqual(["REUSED", "REUSED", "REUSED", "REUSED", "REUSED", "REUSED"]);
      const posts = standin.state.requests.filter(r => r.method === "POST").slice(before).map(r => r.path);
      // Only the read-style POSTs (GetTenant, ListTenantResources) repeat; no create.
      expect(posts.every(path => path === "/v2/email/tenants/get" || path === "/v2/email/tenants/resources/list")).toBe(true);
      expect(standin.state.configurationSets.size).toBe(2);
      expect([...standin.state.configurationSets.values()].map(set => set.destinations.length)).toEqual([1, 1]);
    });
  });

  it("CHECK without ensure only reads: a missing set is reported, never created", async () => {
    await withStandin(async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION"), adapter); // ensure not requested
      expect(setRequests(standin).every(r => r.method === "GET")).toBe(true);
      const check = await runProvisioningJob(job("CHECK"), adapter);
      expect(check.outcome).toBe("SUCCEEDED");
      expect(check.observation.configurationSets?.map(s => [s.exists, detectConfigurationSetDrift(s)])).toEqual([[false, ["CONFIGURATION_SET_MISSING"]], [false, ["CONFIGURATION_SET_MISSING"]]]);
      expect(check.observation.steps.slice(-2).map(s => `${s.step}:${s.result}:${s.code}`)).toEqual(["READ_CONFIGURATION_SET:FAILED:CONFIGURATION_SET_MISSING", "READ_CONFIGURATION_SET:FAILED:CONFIGURATION_SET_MISSING"]);
      expect(standin.state.configurationSets.size).toBe(0);
      expect(standin.state.requests.some(r => r.method === "POST" && r.path.startsWith("/v2/email/configuration-sets"))).toBe(false);
    });
  });

  it("drift detection covers the set and its destination: destination removed/retargeted/extra, sending off, association gone, set deleted", async () => {
    await withStandin(async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION", { ensureConfigurationSets: true }), adapter);
      const tx = standin.state.configurationSets.get(TX)!;
      const mkt = standin.state.configurationSets.get(MKT)!;
      tx.destinations[0].SnsDestination = { TopicArn: `arn:aws:sns:ap-south-1:${ACCOUNT}:elsewhere` };
      tx.destinations[0].MatchingEventTypes.push("OPEN");
      tx.destinations.push({ Name: "copy", Enabled: true, MatchingEventTypes: ["SEND"] });
      mkt.destinations = [];
      mkt.SendingOptions.SendingEnabled = false;
      standin.state.associations.get(`unnatify-prod-tenant-${OPAQUE}`)!.delete(`arn:aws:ses:ap-south-1:${ACCOUNT}:configuration-set/${MKT}`);
      const check = await runProvisioningJob(job("CHECK", { expectVerified: true }), adapter);
      expect(detectConfigurationSetDrift(byName(check.observation.configurationSets, TX)!)).toEqual(["EVENT_DESTINATION_TOPIC_CHANGED", "EVENT_DESTINATION_TYPES_CHANGED", "EVENT_DESTINATION_UNEXPECTED"]);
      expect(detectConfigurationSetDrift(byName(check.observation.configurationSets, MKT)!)).toEqual(["CONFIGURATION_SET_SENDING_DISABLED", "EVENT_DESTINATION_MISSING", "CONFIGURATION_SET_ASSOCIATION_MISSING"]);
      // Detection only: nothing was re-created, updated or deleted.
      expect(mkt.destinations).toHaveLength(0);
      expect(standin.state.requests.some(r => r.method !== "GET" && r.path.startsWith("/v2/email/configuration-sets") && r.body?.EventDestinationName === undefined && r.path !== "/v2/email/configuration-sets")).toBe(false);
      standin.state.configurationSets.delete(MKT);
      const after = await runProvisioningJob(job("CHECK", { expectVerified: true }), adapter);
      expect(detectConfigurationSetDrift(byName(after.observation.configurationSets, MKT)!)).toEqual(["CONFIGURATION_SET_MISSING"]);
      expect(standin.state.configurationSets.has(MKT)).toBe(false);
    });
  });

  it("a set that exists without our tags is never adopted: REVIEW_REQUIRED, no destination or association created; the domain job still succeeds", async () => {
    await withStandin(async (standin, adapter) => {
      standin.state.configurationSets.set(TX, { Tags: [{ Key: "Owner", Value: "someone" }], SendingOptions: { SendingEnabled: true }, ReputationOptions: { ReputationMetricsEnabled: true }, destinations: [] });
      const report = await runProvisioningJob(job("PROVISION", { ensureConfigurationSets: true }), adapter);
      expect(report.outcome).toBe("SUCCEEDED");
      expect(byName(report.observation.configurationSets, TX)).toMatchObject({ exists: true, tagsOk: false, outcome: "REVIEW_REQUIRED", errorCode: "CONFIGURATION_SET_NOT_OURS", associationPresent: false });
      expect(standin.state.configurationSets.get(TX)!.destinations).toHaveLength(0);
      expect(standin.state.associations.get(`unnatify-prod-tenant-${OPAQUE}`)!.has(`arn:aws:ses:ap-south-1:${ACCOUNT}:configuration-set/${TX}`)).toBe(false);
      expect(byName(report.observation.configurationSets, MKT)).toMatchObject({ outcome: "OK", exists: true });
    });
  });

  it("AccessDenied on a create fails only that set (FAILED with a stable code); the domain and the other set are unaffected", async () => {
    await withStandin(async (standin, adapter) => {
      standin.state.failures.push({ op: "CreateConfigurationSet", status: 403, type: "AccessDeniedException" });
      const report = await runProvisioningJob(job("PROVISION", { ensureConfigurationSets: true }), adapter);
      expect(report.outcome).toBe("SUCCEEDED");
      expect(report.observation.identity?.exists).toBe(true);
      expect(byName(report.observation.configurationSets, TX)).toMatchObject({ outcome: "FAILED", errorCode: "SES_ACCESS_DENIED", exists: false });
      expect(byName(report.observation.configurationSets, MKT)).toMatchObject({ outcome: "OK", exists: true });
      expect(JSON.stringify(report)).not.toContain("forced failure"); // provider text never leaves
    });
  });

  it("throttling is retried; when it persists the set is TRANSIENT and nothing else changes", async () => {
    await withStandin(async (standin, adapter) => {
      standin.state.failures.push({ op: "GetConfigurationSet", status: 429, type: "TooManyRequestsException" });
      const report = await runProvisioningJob(job("PROVISION", { ensureConfigurationSets: true }), adapter);
      expect(byName(report.observation.configurationSets, TX)).toMatchObject({ outcome: "OK", exists: true });
    }, { attempts: 3 });
    await withStandin(async (standin, adapter) => {
      for (let i = 0; i < 2; i++) standin.state.failures.push({ op: "GetConfigurationSet", status: 429, type: "TooManyRequestsException" });
      const report = await runProvisioningJob(job("PROVISION", { ensureConfigurationSets: true }), adapter);
      expect(report.outcome).toBe("SUCCEEDED");
      expect(byName(report.observation.configurationSets, TX)).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_THROTTLED" });
    }, { attempts: 2 });
  });

  it("with configuration sets disabled (the default), no configuration-set call at all, even when the CRM asks", async () => {
    await withStandin(async (standin, adapter) => {
      const report = await runProvisioningJob(job("PROVISION", { ensureConfigurationSets: true }), adapter);
      expect(report.observation.configurationSets).toBeNull();
      expect(setRequests(standin)).toHaveLength(0);
      expect(report.observation.steps).toHaveLength(5);
    }, { sets: false });
  });

  it("CHECK with ensure but a SES tenant that is not ours (or missing) creates nothing", async () => {
    await withStandin(async (standin, adapter) => {
      await runProvisioningJob(job("PROVISION"), adapter);
      standin.state.tenants.get(`unnatify-prod-tenant-${OPAQUE}`)!.Tags = [{ Key: "Owner", Value: "someone" }];
      const report = await runProvisioningJob(job("CHECK", { ensureConfigurationSets: true }), adapter);
      expect(report.observation.configurationSets?.map(s => [s.outcome, s.errorCode])).toEqual([["SKIPPED", "SES_TENANT_NOT_READY"], ["SKIPPED", "SES_TENANT_NOT_READY"]]);
      expect(standin.state.configurationSets.size).toBe(0);
    });
  });
});
