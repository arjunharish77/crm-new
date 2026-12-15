import { describe, expect, it, vi } from "vitest";
import { createCallBudget, createProvisioningAdapter, expectedTags, refuseUnsafeTarget, tagsMatch } from "../../apps/communications/src/provisioning/adapter";
import { backoffMs, mapSesError, ProvisioningStepError } from "../../apps/communications/src/provisioning/errors";
import type { SesIdentityView, SesProvisioningApi, SesTag, SesTenantView } from "../../apps/communications/src/provisioning/ses-client";
import type { ProvisioningTarget } from "../../packages/communication-contracts/src/provisioning";

// P2 domain setup, p2-1 task 1.4: the create/read-only SES steps against an injected API.
const ACCOUNT = "433464105528";
const target = (overrides: Partial<ProvisioningTarget> = {}): ProvisioningTarget => ({
  awsAccountId: ACCOUNT, region: "ap-south-1", sesTenantName: "unnatify-prod-tenant-abcdefghijkl", tenantOpaqueId: "abcdefghijkl",
  domain: "acme.com", mailFromDomain: "bounce.acme.com", identityArn: null, ...overrides,
});
const awsError = (name: string, status?: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

function fakeApi() {
  const tenants = new Map<string, SesTenantView>();
  const identities = new Map<string, SesIdentityView>();
  const associations = new Map<string, Set<string>>();
  const calls: string[] = [];
  const api: SesProvisioningApi = {
    getTenant: vi.fn(async (name: string) => { calls.push(`getTenant:${name}`); return tenants.get(name) ?? null; }),
    createTenant: vi.fn(async (name: string, tags: readonly SesTag[]) => {
      calls.push(`createTenant:${name}`);
      if (tenants.has(name)) throw awsError("AlreadyExistsException", 400);
      const tenant = { name, arn: `arn:aws:ses:ap-south-1:${ACCOUNT}:tenant/${name}/id1`, sendingStatus: "ENABLED", tags: [...tags] };
      tenants.set(name, tenant);
      return tenant;
    }),
    getEmailIdentity: vi.fn(async (domain: string) => { calls.push(`getIdentity:${domain}`); return identities.get(domain) ?? null; }),
    createEmailIdentity: vi.fn(async (domain: string, tags: readonly SesTag[]) => {
      calls.push(`createIdentity:${domain}`);
      if (identities.has(domain)) throw awsError("AlreadyExistsException", 400);
      identities.set(domain, { verifiedForSending: false, dkimStatus: "PENDING", dkimTokens: ["a".repeat(32), "b".repeat(32), "c".repeat(32)], signingHostedZone: "dkim.amazonses.com", signingKeyLength: "RSA_2048_BIT", mailFromDomain: null, mailFromStatus: null, behaviorOnMxFailure: null, tags: [...tags] });
    }),
    putMailFrom: vi.fn(async (domain: string, mailFrom: string) => {
      calls.push(`putMailFrom:${domain}`);
      const identity = identities.get(domain)!;
      identities.set(domain, { ...identity, mailFromDomain: mailFrom, mailFromStatus: "PENDING", behaviorOnMxFailure: "USE_DEFAULT_VALUE" });
    }),
    createTenantResourceAssociation: vi.fn(async (tenant: string, arn: string) => {
      calls.push(`associate:${tenant}`);
      const set = associations.get(tenant) ?? new Set();
      if (set.has(arn)) throw awsError("AlreadyExistsException", 400);
      set.add(arn);
      associations.set(tenant, set);
    }),
    listTenantResourceArns: vi.fn(async (tenant: string) => { calls.push(`list:${tenant}`); return [...(associations.get(tenant) ?? [])]; }),
    // DKIM restart (PutEmailIdentityDkimAttributes, SigningEnabled=true): back to PENDING.
    restartDkimVerification: vi.fn(async (domain: string) => {
      calls.push(`restartDkim:${domain}`);
      const identity = identities.get(domain);
      if (!identity) throw awsError("NotFoundException", 404);
      identities.set(domain, { ...identity, dkimStatus: "PENDING", verifiedForSending: false });
    }),
    // WP-F configuration-set calls (covered in provisioning-configuration-sets.test.ts).
    getConfigurationSet: vi.fn(async (name: string) => { calls.push(`getSet:${name}`); return null; }),
    createConfigurationSet: vi.fn(async (name: string) => { calls.push(`createSet:${name}`); }),
    getConfigurationSetEventDestinations: vi.fn(async (name: string) => { calls.push(`getDestinations:${name}`); return null; }),
    createConfigurationSetEventDestination: vi.fn(async (name: string) => { calls.push(`createDestination:${name}`); }),
  };
  return { api, tenants, identities, associations, calls };
}

const adapterFor = (api: SesProvisioningApi, extra: Partial<Parameters<typeof createProvisioningAdapter>[0]> = {}) =>
  createProvisioningAdapter({ api, expectedAccountId: ACCOUNT, sleep: async () => undefined, random: () => 0, ...extra });

describe("provisioning adapter: idempotent ensure steps", () => {
  it("creates the tenant, identity, MAIL FROM and association once, and reuses everything on repeat", async () => {
    const fake = fakeApi();
    const adapter = adapterFor(fake.api);
    const t = target();
    const first = await adapter.ensureTenant(t);
    expect(first.step.result).toBe("CREATED");
    const identity = await adapter.ensureIdentity(t);
    expect(identity.step.result).toBe("CREATED");
    expect((await adapter.ensureMailFrom(t, identity.identity)).result).toBe("UPDATED");
    const arn = adapter.identityArn(t);
    expect(arn).toBe(`arn:aws:ses:ap-south-1:${ACCOUNT}:identity/acme.com`);
    expect((await adapter.ensureAssociation(t, arn)).result).toBe("CREATED");

    // Repeat (a crash between create and report): read first, reuse, nothing created twice.
    expect((await adapter.ensureTenant(t)).step.result).toBe("REUSED");
    const again = await adapter.ensureIdentity(t);
    expect(again.step.result).toBe("REUSED");
    expect((await adapter.ensureMailFrom(t, again.identity)).result).toBe("SKIPPED");
    expect((await adapter.ensureAssociation(t, arn)).result).toBe("REUSED");
    expect(fake.api.createTenant).toHaveBeenCalledTimes(1);
    expect(fake.api.createEmailIdentity).toHaveBeenCalledTimes(1);
    expect(fake.api.putMailFrom).toHaveBeenCalledTimes(1);
    expect(fake.api.createTenantResourceAssociation).toHaveBeenCalledTimes(1);
  });

  it("creates the identity with our tags only: never a CRM tenant id, slug or address", async () => {
    const fake = fakeApi();
    await adapterFor(fake.api).ensureIdentity(target());
    const tags = (fake.api.createEmailIdentity as any).mock.calls[0][1] as SesTag[];
    expect(tags).toEqual(expectedTags(target()));
    expect(JSON.stringify(tags)).not.toMatch(/@|tenant-1|acme/);
  });

  it("an existing identity without our tags is never adopted: REVIEW_REQUIRED and nothing changed", async () => {
    const fake = fakeApi();
    fake.identities.set("acme.com", { verifiedForSending: true, dkimStatus: "SUCCESS", dkimTokens: [], signingHostedZone: null, signingKeyLength: null, mailFromDomain: null, mailFromStatus: null, behaviorOnMxFailure: null, tags: [] });
    await expect(adapterFor(fake.api).ensureIdentity(target())).rejects.toMatchObject({ code: "IDENTITY_NOT_OURS", outcome: "REVIEW_REQUIRED" });
    expect(fake.api.createEmailIdentity).not.toHaveBeenCalled();
    expect(fake.api.putMailFrom).not.toHaveBeenCalled();
  });

  it("another workspace's tagged identity (different CrmTenant) is also refused", async () => {
    const fake = fakeApi();
    await adapterFor(fake.api).ensureIdentity(target({ tenantOpaqueId: "zzzzzzzzzzzz", sesTenantName: "unnatify-prod-tenant-zzzzzzzzzzzz" }));
    await expect(adapterFor(fake.api).ensureIdentity(target())).rejects.toMatchObject({ code: "IDENTITY_NOT_OURS" });
  });

  it("an SES tenant with foreign tags is REVIEW_REQUIRED; a create race re-reads and verifies tags", async () => {
    const fake = fakeApi();
    fake.tenants.set(target().sesTenantName, { name: target().sesTenantName, arn: `arn:aws:ses:ap-south-1:${ACCOUNT}:tenant/x/1`, sendingStatus: "ENABLED", tags: [{ key: "Project", value: "Other" }] });
    await expect(adapterFor(fake.api).ensureTenant(target())).rejects.toMatchObject({ code: "SES_TENANT_NOT_OURS", outcome: "REVIEW_REQUIRED" });

    const raced = fakeApi();
    let first = true;
    (raced.api.getTenant as any).mockImplementation(async (name: string) => {
      if (first) { first = false; return null; }
      return { name, arn: `arn:aws:ses:ap-south-1:${ACCOUNT}:tenant/${name}/1`, sendingStatus: "ENABLED", tags: expectedTags(target()) };
    });
    (raced.api.createTenant as any).mockRejectedValueOnce(awsError("AlreadyExistsException", 400));
    expect((await adapterFor(raced.api).ensureTenant(target())).step.result).toBe("REUSED");
  });

  it("'already associated' counts only after the list confirms it", async () => {
    const fake = fakeApi();
    const t = target();
    (fake.api.createTenantResourceAssociation as any).mockRejectedValueOnce(awsError("AlreadyExistsException", 400));
    await expect(adapterFor(fake.api).ensureAssociation(t, adapterFor(fake.api).identityArn(t))).rejects.toMatchObject({ code: "ASSOCIATION_NOT_CONFIRMED", outcome: "TRANSIENT" });
  });

  it("refuses an ARN from another account", async () => {
    const fake = fakeApi();
    (fake.api.createTenant as any).mockResolvedValueOnce({ name: target().sesTenantName, arn: "arn:aws:ses:ap-south-1:111111111111:tenant/x/1", sendingStatus: "ENABLED", tags: expectedTags(target()) });
    await expect(adapterFor(fake.api).ensureTenant(target())).rejects.toMatchObject({ code: "ACCOUNT_MISMATCH", outcome: "FAILED" });
  });
});

describe("provisioning adapter: refusals before any call", () => {
  it.each([
    ["another region", { region: "us-east-1" as never }, "REGION_NOT_ALLOWED"],
    ["another account", { awsAccountId: "111111111111" }, "ACCOUNT_MISMATCH"],
    ["the platform tenant", { sesTenantName: "unnatify-platform" }, "PLATFORM_RESOURCE_REFUSED"],
    ["a platform configuration-set style name", { sesTenantName: "unnatify-prod-platform-auth" }, "PLATFORM_RESOURCE_REFUSED"],
    ["a name outside the tenant pattern", { sesTenantName: "other-tenant" }, "PLATFORM_RESOURCE_REFUSED"],
    ["the platform domain", { domain: "unnatify.com", mailFromDomain: "bounce.unnatify.com" }, "PLATFORM_DOMAIN_REFUSED"],
    ["a platform subdomain", { domain: "auth.unnatify.com", mailFromDomain: "bounce.auth.unnatify.com" }, "PLATFORM_DOMAIN_REFUSED"],
    ["a MAIL FROM outside the domain", { mailFromDomain: "bounce.other.com" }, "MAIL_FROM_OUTSIDE_DOMAIN"],
    ["an identity ARN in another account", { identityArn: "arn:aws:ses:ap-south-1:111111111111:identity/acme.com" }, "ACCOUNT_MISMATCH"],
  ])("%s", (_label, overrides, code) => {
    expect(() => refuseUnsafeTarget(target(overrides), ACCOUNT)).toThrow(code);
  });

  it("the adapter's refuse() runs before the workload makes any call (checked in the workload tests too)", () => {
    const fake = fakeApi();
    expect(() => adapterFor(fake.api).refuse(target({ domain: "notify.unnatify.com", mailFromDomain: "bounce.notify.unnatify.com" }))).toThrow(ProvisioningStepError);
    expect(fake.calls).toEqual([]);
  });
});

describe("error mapping, retries and the call budget", () => {
  it.each([
    ["TooManyRequestsException", undefined, "TRANSIENT", "SES_THROTTLED"],
    ["ThrottlingException", undefined, "TRANSIENT", "SES_THROTTLED"],
    ["SomethingNew", 503, "TRANSIENT", "SES_UNAVAILABLE"],
    ["AccessDeniedException", 403, "PERMANENT", "SES_ACCESS_DENIED"],
    ["BadRequestException", 400, "PERMANENT", "SES_BAD_REQUEST"],
    ["LimitExceededException", 400, "PERMANENT", "SES_QUOTA_EXCEEDED"],
    ["CredentialsProviderError", undefined, "PERMANENT", "CREDENTIALS_UNAVAILABLE"],
    ["NotFoundException", 404, "NOT_FOUND", "SES_NOT_FOUND"],
    ["AlreadyExistsException", 400, "ALREADY_EXISTS", "SES_ALREADY_EXISTS"],
  ])("%s -> %s %s", (name, status, kind, code) => {
    expect(mapSesError(awsError(name, status))).toEqual({ kind, code });
  });

  it("network errors are transient; the provider's message is never used", () => {
    expect(mapSesError(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1 account 433464105528"), { code: "ECONNREFUSED" }))).toEqual({ kind: "TRANSIENT", code: "SES_NETWORK_ERROR" });
  });

  it("throttling is retried with backoff, then reported TRANSIENT; AccessDenied is permanent at once", async () => {
    const fake = fakeApi();
    const sleep = vi.fn(async () => undefined);
    (fake.api.getTenant as any).mockRejectedValue(awsError("TooManyRequestsException", 429));
    await expect(adapterFor(fake.api, { sleep, attempts: 3 }).ensureTenant(target())).rejects.toMatchObject({ code: "SES_THROTTLED", outcome: "TRANSIENT" });
    expect(fake.api.getTenant).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);

    const denied = fakeApi();
    (denied.api.getTenant as any).mockRejectedValue(awsError("AccessDeniedException", 403));
    await expect(adapterFor(denied.api).ensureTenant(target())).rejects.toMatchObject({ code: "SES_ACCESS_DENIED", outcome: "FAILED" });
    expect(denied.api.getTenant).toHaveBeenCalledTimes(1);
  });

  it("backoff is bounded and jittered", () => {
    expect(backoffMs(0, () => 1)).toBe(500);
    expect(backoffMs(10, () => 1)).toBe(8000);
    expect(backoffMs(3, () => 0)).toBe(0);
  });

  it("the call budget spaces calls at the configured rate", async () => {
    let now = 1_000;
    const waits: number[] = [];
    const budget = createCallBudget(1, () => now, async ms => { waits.push(ms); now += ms; });
    await budget.take();
    await budget.take();
    await budget.take();
    expect(waits).toEqual([1000, 1000]);
  });

  it("tag matching needs every expected tag with the same value", () => {
    const tags = expectedTags(target());
    expect(tagsMatch([...tags, { key: "Extra", value: "x" }], tags)).toBe(true);
    expect(tagsMatch(tags.slice(1), tags)).toBe(false);
  });
});

describe("DKIM verification restart (owner approval 14 Dec 2026, G-W6)", () => {
  const TOKENS = ["a".repeat(32), "b".repeat(32), "c".repeat(32)];
  const allFound = { resolveCname: vi.fn(async (name: string) => [`${name.split(".")[0]}.dkim.amazonses.com`]) };
  async function provisioned(status: string) {
    const fake = fakeApi();
    const adapter = adapterFor(fake.api, { dkimResolver: allFound });
    await adapter.ensureTenant(target());
    await adapter.ensureIdentity(target());
    fake.identities.set("acme.com", { ...fake.identities.get("acme.com")!, dkimStatus: status });
    return { fake, adapter };
  }

  it.each(["FAILED", "TEMPORARY_FAILURE"])("restarts on %s when the Tenant Admin asked (REQUESTED), without deleting anything", async status => {
    const { fake, adapter } = await provisioned(status);
    expect(await adapter.restartDkimIfNeeded(target(), "REQUESTED")).toEqual({ step: "RESTART_DKIM", result: "UPDATED" });
    expect(fake.api.restartDkimVerification).toHaveBeenCalledWith("acme.com");
    expect(fake.identities.get("acme.com")!.dkimStatus).toBe("PENDING");
    expect(fake.calls.some(call => /delete|create/i.test(call) && !/createTenant|createIdentity/.test(call))).toBe(false);
  });

  it.each([["PENDING", "DKIM_NOT_FAILED"], ["SUCCESS", "DKIM_ALREADY_VERIFIED"], ["NOT_STARTED", "DKIM_NOT_FAILED"]])("never restarts while DKIM is %s", async (status, code) => {
    const { fake, adapter } = await provisioned(status);
    expect(await adapter.restartDkimIfNeeded(target(), "REQUESTED")).toEqual({ step: "RESTART_DKIM", result: "SKIPPED", code });
    expect(await adapter.restartDkimIfNeeded(target(), "IF_DKIM_RECORDS_FOUND")).toEqual({ step: "RESTART_DKIM", result: "SKIPPED", code });
    expect(fake.api.restartDkimVerification).not.toHaveBeenCalled();
  });

  it("never touches an identity without our tags, or a missing one", async () => {
    const { fake, adapter } = await provisioned("FAILED");
    fake.identities.set("acme.com", { ...fake.identities.get("acme.com")!, tags: [{ key: "CrmTenant", value: "someoneelse1" }] });
    expect(await adapter.restartDkimIfNeeded(target(), "REQUESTED")).toMatchObject({ result: "SKIPPED", code: "IDENTITY_NOT_OURS" });
    fake.identities.delete("acme.com");
    expect(await adapter.restartDkimIfNeeded(target(), "REQUESTED")).toMatchObject({ result: "SKIPPED", code: "IDENTITY_MISSING" });
    expect(fake.api.restartDkimVerification).not.toHaveBeenCalled();
  });

  it("a scheduled restart (IF_DKIM_RECORDS_FOUND) needs every DKIM CNAME to resolve to SES's value", async () => {
    const lookups: string[] = [];
    const partial = { resolveCname: vi.fn(async (name: string) => { lookups.push(name); if (name.startsWith("c")) throw Object.assign(new Error("nx"), { code: "ENOTFOUND" }); return [`${name.split(".")[0]}.dkim.amazonses.com.`]; }) };
    const { fake } = await provisioned("FAILED");
    const notYet = adapterFor(fake.api, { dkimResolver: partial });
    expect(await notYet.restartDkimIfNeeded(target(), "IF_DKIM_RECORDS_FOUND")).toEqual({ step: "RESTART_DKIM", result: "SKIPPED", code: "DKIM_RECORDS_NOT_FOUND" });
    expect(lookups.sort()).toEqual(TOKENS.map(token => `${token}._domainkey.acme.com`).sort());
    const broken = adapterFor(fake.api, { dkimResolver: { resolveCname: async () => { throw Object.assign(new Error("servfail"), { code: "ESERVFAIL" }); } } });
    expect(await broken.restartDkimIfNeeded(target(), "IF_DKIM_RECORDS_FOUND")).toMatchObject({ result: "SKIPPED", code: "DKIM_DNS_LOOKUP_FAILED" });
    const wrong = adapterFor(fake.api, { dkimResolver: { resolveCname: async () => ["elsewhere.example.net"] } });
    expect(await wrong.restartDkimIfNeeded(target(), "IF_DKIM_RECORDS_FOUND")).toMatchObject({ result: "SKIPPED", code: "DKIM_RECORDS_NOT_FOUND" });
    expect(fake.api.restartDkimVerification).not.toHaveBeenCalled();
    const ready = adapterFor(fake.api, { dkimResolver: allFound });
    expect(await ready.restartDkimIfNeeded(target(), "IF_DKIM_RECORDS_FOUND")).toEqual({ step: "RESTART_DKIM", result: "UPDATED" });
    expect(fake.api.restartDkimVerification).toHaveBeenCalledTimes(1);
  });

  it("AccessDenied on the restart (A2 not amended) is a permanent step failure, never retried", async () => {
    const { fake, adapter } = await provisioned("FAILED");
    (fake.api.restartDkimVerification as ReturnType<typeof vi.fn>).mockRejectedValueOnce(awsError("AccessDeniedException", 403));
    await expect(adapter.restartDkimIfNeeded(target(), "REQUESTED")).rejects.toMatchObject({ outcome: "FAILED" });
    expect(fake.api.restartDkimVerification).toHaveBeenCalledTimes(1);
  });
});
