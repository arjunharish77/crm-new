import { describe, expect, it } from "vitest";
import {
  desiredConfigurationSets,
  eventSetOwnership,
  needsConfigurationSetCreation,
  projectConfigurationSet,
  type ConfigurationSetSnapshot,
} from "@/lib/communication-domains/configuration-sets";
import { ProvisioningClaimedJob, ProvisioningReportRequest, type ConfigurationSetObservation } from "@comm/contracts/provisioning";

// P2 WP-F: the CRM projection of configuration-set observations (migration 0184 rows), and the
// helper the event projection will use to check that an event's set belongs to its message.
const OPAQUE = "abcdefghijkl";
const TX = `unnatify-prod-tenant-${OPAQUE}-tx`;
const NOW = new Date("2026-12-14T10:00:00.000Z");
const row = (overrides: Partial<ConfigurationSetSnapshot> = {}): ConfigurationSetSnapshot => ({ profile: "TX", name: TX, state: "PENDING", lastObservedAt: null, readyAt: null, ...overrides });
const ok = (overrides: Partial<ConfigurationSetObservation> = {}): ConfigurationSetObservation => ({
  name: TX, profile: "TX", exists: true, tagsOk: true, sendingEnabled: true, reputationMetricsEnabled: true,
  eventDestination: { present: true, enabled: true, topicMatches: true, eventTypesMatch: true, otherDestinations: 0 }, associationPresent: true, errorCode: null, outcome: "OK", ...overrides,
});
const project = (snapshot: ConfigurationSetSnapshot, observation: ConfigurationSetObservation, observedAt = NOW) => projectConfigurationSet({ row: snapshot, observation, observedAt, now: NOW });

describe("configuration-set rows", () => {
  it("two rows per SES tenant, named from its opaque id; creation is requested while one was never READY", () => {
    expect(desiredConfigurationSets(OPAQUE)).toEqual([{ profile: "TX", name: TX }, { profile: "MKT", name: `unnatify-prod-tenant-${OPAQUE}-mkt` }]);
    expect(needsConfigurationSetCreation([])).toBe(true);
    expect(needsConfigurationSetCreation(["READY"])).toBe(true);
    expect(needsConfigurationSetCreation(["READY", "PENDING"])).toBe(true);
    expect(needsConfigurationSetCreation(["READY", "FAILED"])).toBe(true);
    expect(needsConfigurationSetCreation(["READY", "READY"])).toBe(false);
    // Never re-created automatically after READY, and never adopted when under review.
    expect(needsConfigurationSetCreation(["DRIFTED", "READY"])).toBe(false);
    expect(needsConfigurationSetCreation(["REVIEW_REQUIRED", "READY"])).toBe(false);
  });
});

describe("projection of configuration-set observations", () => {
  it("PENDING -> READY when everything matches (readyAt kept on later reads)", () => {
    const first = project(row(), ok());
    expect(first.patch).toMatchObject({ state: "READY", readyAt: NOW, driftCodes: [], eventDestinationState: "OK", associationPresent: true, lastErrorCode: null });
    const later = project(row({ state: "READY", readyAt: new Date("2026-12-01T00:00:00Z"), lastObservedAt: new Date("2026-12-13T00:00:00Z") }), ok());
    expect(later.patch.readyAt).toEqual(new Date("2026-12-01T00:00:00Z"));
  });

  it("stays PENDING while only missing pieces remain (creation fixes them)", () => {
    const missing = project(row(), ok({ exists: false, tagsOk: false, eventDestination: null, associationPresent: null }));
    expect(missing.patch).toMatchObject({ state: "PENDING", driftCodes: ["CONFIGURATION_SET_MISSING"], eventDestinationState: null });
    const noDestination = project(row(), ok({ eventDestination: { present: false, enabled: false, topicMatches: false, eventTypesMatch: false, otherDestinations: 0 }, associationPresent: false }));
    expect(noDestination.patch).toMatchObject({ state: "PENDING", eventDestinationState: "MISSING" });
  });

  it("READY -> DRIFTED (detection only) and back to READY", () => {
    const drifted = project(row({ state: "READY", readyAt: NOW }), ok({ eventDestination: { present: true, enabled: false, topicMatches: true, eventTypesMatch: true, otherDestinations: 0 } }));
    expect(drifted.patch).toMatchObject({ state: "DRIFTED", driftCodes: ["EVENT_DESTINATION_DISABLED"], eventDestinationState: "MISMATCH" });
    expect(project(row({ state: "READY", readyAt: NOW }), ok({ exists: false })).patch).toMatchObject({ state: "DRIFTED", driftCodes: ["CONFIGURATION_SET_MISSING"] });
    expect(project(row({ state: "DRIFTED", readyAt: NOW }), ok()).patch.state).toBe("READY");
  });

  it("never-ready sets with foreign tags or settings the provisioner may not change go to REVIEW_REQUIRED", () => {
    expect(project(row(), ok({ tagsOk: false, outcome: "REVIEW_REQUIRED", errorCode: "CONFIGURATION_SET_NOT_OURS" })).patch).toMatchObject({ state: "REVIEW_REQUIRED", lastErrorCode: "CONFIGURATION_SET_NOT_OURS" });
    expect(project(row(), ok({ eventDestination: { present: true, enabled: true, topicMatches: false, eventTypesMatch: true, otherDestinations: 0 } })).patch).toMatchObject({ state: "REVIEW_REQUIRED", lastErrorCode: "EVENT_DESTINATION_TOPIC_CHANGED" });
    expect(project(row(), ok({ reputationMetricsEnabled: false })).patch.state).toBe("REVIEW_REQUIRED");
  });

  it("a permanent creation failure is FAILED (retried later); transient or skipped keeps the state", () => {
    expect(project(row(), ok({ exists: false, tagsOk: false, eventDestination: null, associationPresent: null, outcome: "FAILED", errorCode: "SES_ACCESS_DENIED" })).patch).toMatchObject({ state: "FAILED", lastErrorCode: "SES_ACCESS_DENIED" });
    expect(project(row({ state: "READY", readyAt: NOW }), ok({ outcome: "TRANSIENT", errorCode: "SES_THROTTLED" })).patch).toEqual({ state: "READY", lastErrorCode: "SES_THROTTLED" });
    expect(project(row(), ok({ outcome: "SKIPPED", errorCode: "SES_TENANT_NOT_READY" })).patch).toEqual({ state: "PENDING", lastErrorCode: "SES_TENANT_NOT_READY" });
  });

  it("monotonic, and an observation about another set changes nothing", () => {
    const newer = row({ state: "READY", readyAt: NOW, lastObservedAt: NOW });
    expect(project(newer, ok({ exists: false }), new Date(NOW.getTime() - 1000))).toEqual({ stale: true, patch: { state: "READY" } });
    expect(project(row(), ok({ name: "unnatify-prod-tenant-zzzzzzzzzzzz-tx" }))).toEqual({ stale: true, patch: { state: "PENDING" } });
    expect(project(row(), ok({ profile: "MKT" })).stale).toBe(true);
  });
});

describe("event set ownership (for the CRM event projection)", () => {
  it("a tenant message's events must come from that workspace's own set; platform from a platform set", () => {
    expect(eventSetOwnership(TX, { scope: "TENANT", sesTenantOpaqueId: OPAQUE })).toBe("OWN_TENANT");
    expect(eventSetOwnership(TX, { scope: "TENANT", sesTenantOpaqueId: "zzzzzzzzzzzz" })).toBe("OTHER_TENANT");
    expect(eventSetOwnership(TX, { scope: "TENANT", sesTenantOpaqueId: null })).toBe("OTHER_TENANT");
    expect(eventSetOwnership(TX, { scope: "PLATFORM" })).toBe("SCOPE_MISMATCH");
    expect(eventSetOwnership("unnatify-prod-platform-auth", { scope: "TENANT", sesTenantOpaqueId: OPAQUE })).toBe("SCOPE_MISMATCH");
    expect(eventSetOwnership("unnatify-prod-platform-auth", { scope: "PLATFORM" })).toBe("PLATFORM");
    expect(eventSetOwnership("someone-else", { scope: "PLATFORM" })).toBe("UNKNOWN_SET");
    expect(eventSetOwnership(null, { scope: "PLATFORM" })).toBe("NO_SET");
  });
});

describe("contract compatibility", () => {
  const job = { jobId: "j1", claimId: "claim_abcdefghijklmnop", claimGeneration: 1, leaseExpiresAt: NOW.toISOString(), kind: "CHECK", target: { awsAccountId: "433464105528", region: "ap-south-1", sesTenantName: `unnatify-prod-tenant-${OPAQUE}`, tenantOpaqueId: OPAQUE, domain: "acme.com", mailFromDomain: "bounce.acme.com", identityArn: null }, expectVerified: false, repairs: [] };
  const report = { contractVersion: 1, jobId: "j1", claimId: "claim_abcdefghijklmnop", claimGeneration: 1, outcome: "SUCCEEDED", observedAt: NOW.toISOString(), observation: { sesTenant: null, identity: null, association: null, steps: [], driftCodes: [] } };
  it("claims and reports from before WP-F still parse; the new fields are optional and strict", () => {
    expect(ProvisioningClaimedJob.safeParse(job).success).toBe(true);
    expect(ProvisioningClaimedJob.safeParse({ ...job, ensureConfigurationSets: true }).success).toBe(true);
    expect(ProvisioningReportRequest.safeParse(report).success).toBe(true);
    expect(ProvisioningReportRequest.safeParse({ ...report, observation: { ...report.observation, configurationSets: null } }).success).toBe(true);
    expect(ProvisioningReportRequest.safeParse({ ...report, observation: { ...report.observation, configurationSets: [ok()] } }).success).toBe(true);
    // A set name of another shape (e.g. a platform set) is refused by the schema.
    expect(ProvisioningReportRequest.safeParse({ ...report, observation: { ...report.observation, configurationSets: [ok({ name: "unnatify-prod-platform-auth" })] } }).success).toBe(false);
    expect(ProvisioningReportRequest.safeParse({ ...report, observation: { ...report.observation, configurationSets: [{ ...ok(), tenantId: "t1" }] } }).success).toBe(false);
  });
});
