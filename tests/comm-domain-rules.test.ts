import { describe, expect, it } from "vitest";
import { mailFromDomainFor, normalizeMailFromPrefix, normalizeSendingDomain, parentDomains } from "@/lib/communication-domains/normalize";
import { checkDomainClaim, claimCodeFromDatabaseError, type OwnershipRow } from "@/lib/communication-domains/ownership";
import { buildDnsRecords, dmarcExplanation, MAIL_FROM_MX_HOST, MAIL_FROM_SPF, recordStatus, type DnsAdvisory } from "@/lib/communication-domains/records";
import { decideDkimRestart, decideManualCheck, DKIM_RESTART_MIN_INTERVAL_MS, nextTimedOutCheck, nextVerificationCheck, retryDelayMs, TIMED_OUT_CHECK_INTERVAL_MS, TIMED_OUT_CHECK_PERIOD_MS, VERIFICATION_WINDOW_MS } from "@/lib/communication-domains/schedule";
import { projectReport, type DomainSnapshot } from "@/lib/communication-domains/projection";
import type { ProvisioningObservation } from "@comm/contracts/provisioning";

// P2 domain setup: p2-1 tasks 1.1 (normalization, ownership), 1.6 (schedule, drift, projection) and
// 1.9 (only DKIM CNAMEs plus MX/SPF on the bounce subdomain are ever proposed).

describe("domain normalization", () => {
  it.each([
    [" Acme.COM. ", "acme.com"],
    ["mail.acme.co.in", "mail.acme.co.in"],
    ["bücher.de", "xn--bcher-kva.de"],
  ])("%s -> %s", (input, domain) => {
    const result = normalizeSendingDomain(input);
    expect(result.ok && result.value.domain).toBe(domain);
  });

  it("keeps the Unicode form for display", () => {
    const result = normalizeSendingDomain("bücher.de");
    expect(result.ok && result.value.displayDomain).toBe("bücher.de");
  });

  it.each([
    "", "acme", "http://acme.com", "acme.com/path", "acme.com:25", "user@acme.com", "*.acme.com", "10.0.0.1", "acme..com",
    `${"a".repeat(64)}.com`, `${"a.".repeat(130)}com`, "-acme.com", "acme-.com", 42,
  ])("rejects %s", (input) => {
    expect(normalizeSendingDomain(input)).toMatchObject({ ok: false, code: "DOMAIN_INVALID" });
  });

  it("rejects public suffixes and reserved names", () => {
    for (const suffix of ["co.in", "com.au", "github.io", "co.uk"]) expect(normalizeSendingDomain(suffix)).toMatchObject({ ok: false, code: "DOMAIN_PUBLIC_SUFFIX" });
    // The full Public Suffix List (tldts, owner decision 2026-12-13): suffixes the built-in list never had.
    for (const suffix of ["r2.dev", "edu.pl", "com.ve", "nom.za", "gov.bd", "k12.ca.us"]) {
      expect(normalizeSendingDomain(suffix), suffix).toMatchObject({ ok: false, code: "DOMAIN_PUBLIC_SUFFIX" });
    }
    // A registrable name under a suffix is still allowed (verification needs DNS control).
    for (const domain of ["acme.co.in", "school.edu.pl", "team.github.io", "acme.com", "acme.example-tld", "пример.рф"]) {
      expect(normalizeSendingDomain(domain), domain).toMatchObject({ ok: true });
    }
    for (const reserved of ["example.com", "foo.test", "x.localhost", "mail.amazonses.com"]) expect(normalizeSendingDomain(reserved)).toMatchObject({ ok: false, code: "DOMAIN_RESERVED" });
    expect(normalizeSendingDomain("acme.github.io").ok).toBe(true);
  });

  it("rejects unnatify.com and every subdomain", () => {
    for (const name of ["unnatify.com", "auth.unnatify.com", "x.y.unnatify.com", "UNNATIFY.COM."]) expect(normalizeSendingDomain(name)).toMatchObject({ ok: false, code: "DOMAIN_PLATFORM_RESERVED" });
  });

  it("validates the bounce prefix", () => {
    expect(normalizeMailFromPrefix(undefined)).toBe("bounce");
    expect(normalizeMailFromPrefix("Mailer")).toBe("mailer");
    for (const bad of ["_dmarc", "a.b", "www", "mail", "-x", "x".repeat(41), 5]) expect(normalizeMailFromPrefix(bad)).toBeNull();
    expect(mailFromDomainFor("acme.com", "bounce")).toBe("bounce.acme.com");
    expect(parentDomains("mail.acme.co.in")).toEqual(["acme.co.in", "co.in", "in"]);
  });
});

describe("ownership registry rules", () => {
  const rows: OwnershipRow[] = [
    { domain: "unnatify.com", scope: "PLATFORM", tenantId: null },
    { domain: "acme.com", scope: "TENANT", tenantId: "tenant-a" },
  ];
  it("refuses exact and parent/child overlaps with another workspace, without naming it", () => {
    expect(checkDomainClaim({ domain: "acme.com", tenantId: "tenant-b", rows })).toBe("DOMAIN_OWNED_ELSEWHERE");
    expect(checkDomainClaim({ domain: "mail.acme.com", tenantId: "tenant-b", rows })).toBe("DOMAIN_OVERLAP_ELSEWHERE");
    expect(checkDomainClaim({ domain: "mail.acme.com", tenantId: "tenant-b", rows: [{ domain: "mail.acme.com", scope: "TENANT", tenantId: "tenant-a" }] })).toBe("DOMAIN_OWNED_ELSEWHERE");
    expect(checkDomainClaim({ domain: "acme.com", tenantId: "tenant-b", rows: [{ domain: "mail.acme.com", scope: "TENANT", tenantId: "tenant-a" }] })).toBe("DOMAIN_OVERLAP_ELSEWHERE");
  });
  it("lets the same workspace hold a parent and its child; a Super Admin exception allows an overlap", () => {
    expect(checkDomainClaim({ domain: "mail.acme.com", tenantId: "tenant-a", rows })).toBe("OK");
    expect(checkDomainClaim({ domain: "acme.com", tenantId: "tenant-a", rows })).toBe("DOMAIN_ALREADY_ADDED");
    expect(checkDomainClaim({ domain: "mail.acme.com", tenantId: "tenant-b", rows, exception: true })).toBe("OK");
  });
  it("never allows a name at or under a platform row, even with an exception", () => {
    expect(checkDomainClaim({ domain: "unnatify.com", tenantId: "tenant-b", rows, exception: true })).toBe("DOMAIN_PLATFORM_RESERVED");
    expect(checkDomainClaim({ domain: "x.unnatify.com", tenantId: "tenant-b", rows })).toBe("DOMAIN_PLATFORM_RESERVED");
  });
  it("maps the database trigger's errors to the same codes", () => {
    expect(claimCodeFromDatabaseError(new Error("DOMAIN_OVERLAP_ELSEWHERE"))).toBe("DOMAIN_OVERLAP_ELSEWHERE");
    expect(claimCodeFromDatabaseError(new Error("something else"))).toBeNull();
  });
});

describe("DNS records (p2-1 §1.9)", () => {
  const records = buildDnsRecords({ domain: "acme.com", mailFromDomain: "bounce.acme.com", dkimTokens: ["tok1".padEnd(32, "a"), "tok2".padEnd(32, "b"), "tok3".padEnd(32, "c")], dkimSigningHostedZone: "dkim.amazonses.com" });
  it("proposes only three DKIM CNAMEs and one MX + one SPF TXT on the bounce subdomain", () => {
    expect(records.map(r => `${r.type} ${r.name}`)).toEqual([
      `CNAME ${"tok1".padEnd(32, "a")}._domainkey.acme.com`, `CNAME ${"tok2".padEnd(32, "b")}._domainkey.acme.com`, `CNAME ${"tok3".padEnd(32, "c")}._domainkey.acme.com`,
      "MX bounce.acme.com", "TXT bounce.acme.com",
    ]);
    expect(records[0].value).toBe(`${"tok1".padEnd(32, "a")}.dkim.amazonses.com`);
    expect(records[0].relativeName).toBe(`${"tok1".padEnd(32, "a")}._domainkey`);
    expect(records[3]).toMatchObject({ value: MAIL_FROM_MX_HOST, priority: 10, relativeName: "bounce" });
    expect(records[4].value).toBe(MAIL_FROM_SPF);
  });
  it("never touches the apex MX, apex SPF or DMARC", () => {
    expect(records.some(r => r.name === "acme.com" || r.name.startsWith("_dmarc."))).toBe(false);
    expect(records.filter(r => r.value.includes("include:amazonses.com")).map(r => r.name)).toEqual(["bounce.acme.com"]);
  });
  it("uses the signing zone SES returned, not an assumed one", () => {
    expect(buildDnsRecords({ domain: "acme.com", mailFromDomain: "bounce.acme.com", dkimTokens: ["t".repeat(32)], dkimSigningHostedZone: "dkim.example-ses.com" })[0].value).toBe(`${"t".repeat(32)}.dkim.example-ses.com`);
  });
  it("record status: SES is authoritative, the advisory lookup fills the gap", () => {
    const advisory: DnsAdvisory = { checkedAt: "", hints: [], dmarc: null, records: [{ key: "dkim-1", status: "FOUND" }, { key: "dkim-2", status: "DIFFERENT" }, { key: "mail-from-mx", status: "NOT_FOUND" }] };
    expect(recordStatus(records[0], { dkimStatus: "SUCCESS" }, null)).toBe("CONFIRMED");
    expect(recordStatus(records[0], { dkimStatus: "PENDING" }, advisory)).toBe("FOUND");
    expect(recordStatus(records[1], { dkimStatus: "PENDING" }, advisory)).toBe("DIFFERENT");
    expect(recordStatus(records[2], { dkimStatus: "PENDING" }, advisory)).toBe("UNKNOWN");
    expect(recordStatus(records[3], { mailFromStatus: "PENDING" }, advisory)).toBe("NOT_FOUND");
    expect(recordStatus(records[3], { mailFromStatus: "SUCCESS" }, advisory)).toBe("CONFIRMED");
  });
  it("explains DMARC without asking for a change: strict SPF still passes through DKIM", () => {
    const text = dmarcExplanation({ found: true, policy: "reject", aspf: "s", adkim: null });
    expect(text).toContain("p=reject");
    expect(text).toContain("DKIM still does");
    expect(text).toContain("Keep your DMARC record as it is");
    expect(dmarcExplanation(null)).toContain("no DMARC record");
  });
});

describe("verification schedule", () => {
  const start = new Date("2026-12-13T10:00:00Z");
  const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
  it("checks at 2, 5, 10, 15 and 30 minutes, then hourly, until the SES window ends", () => {
    const times = [0, 1, 2, 3, 4, 5, 6].map(n => nextVerificationCheck({ checksDone: n, verificationStartedAt: start, now: start })!.getTime());
    expect(times.map(t => (t - start.getTime()) / 60_000)).toEqual([2, 5, 10, 15, 30, 90, 150]);
    expect(nextVerificationCheck({ checksDone: 80, verificationStartedAt: start, now: new Date(start.getTime() + VERIFICATION_WINDOW_MS) })).toBeNull();
  });
  it("a late check never schedules in the past", () => {
    expect(nextVerificationCheck({ checksDone: 0, verificationStartedAt: start, now: at(60) })!.getTime()).toBe(at(61).getTime());
  });
  it("Check now: once a minute per domain and 20 an hour per workspace", () => {
    expect(decideManualCheck({ lastManualCheckAt: at(0), tenantChecksLastHour: 0, now: at(0.5) })).toMatchObject({ allowed: false, code: "CHECK_TOO_SOON", retryAfterSeconds: 30 });
    expect(decideManualCheck({ lastManualCheckAt: at(0), tenantChecksLastHour: 0, now: at(1) })).toEqual({ allowed: true });
    expect(decideManualCheck({ lastManualCheckAt: null, tenantChecksLastHour: 20, oldestTenantCheckInHour: at(0), now: at(30) })).toMatchObject({ allowed: false, code: "CHECK_LIMIT_REACHED", retryAfterSeconds: 1800 });
  });
  it("retry delays grow, are jittered and capped", () => {
    expect(retryDelayMs(1, () => 0)).toBe(15_000);
    expect(retryDelayMs(1, () => 1)).toBe(30_000);
    expect(retryDelayMs(20, () => 1)).toBe(30 * 60_000);
    expect(retryDelayMs(1, () => 0, 120)).toBe(120_000);
  });
});

describe("projection of provisioner reports", () => {
  const now = new Date("2026-12-13T10:00:00Z");
  const domain = (overrides: Partial<DomainSnapshot> = {}): DomainSnapshot => ({ state: "PROVISIONING", mailFromDomain: "bounce.acme.com", verificationStartedAt: null, verifiedAt: null, lastObservedAt: null, checkCount: 0, ...overrides });
  const identity = (overrides: Partial<NonNullable<ProvisioningObservation["identity"]>> = {}): NonNullable<ProvisioningObservation["identity"]> => ({
    exists: true, arn: "arn:aws:ses:ap-south-1:433464105528:identity/acme.com", verifiedForSending: false, dkimStatus: "PENDING", dkimTokens: ["a".repeat(32)], signingHostedZone: "dkim.amazonses.com",
    signingKeyLength: "RSA_2048_BIT", mailFromDomain: "bounce.acme.com", mailFromStatus: "PENDING", behaviorOnMxFailure: "USE_DEFAULT_VALUE", tagsOk: true, ...overrides,
  });
  const observation = (overrides: Partial<ProvisioningObservation> = {}): ProvisioningObservation => ({ sesTenant: null, identity: identity(), association: { present: true }, steps: [], driftCodes: [], ...overrides });

  it("a successful provision waits for DNS and schedules the first check at 2 minutes", () => {
    const result = projectReport({ domain: domain(), kind: "PROVISION", outcome: "SUCCEEDED", observedAt: now, observation: observation(), now });
    expect(result.patch).toMatchObject({ state: "AWAITING_DNS", dkimTokens: ["a".repeat(32)], verificationStartedAt: now, checkCount: 0 });
    expect(result.scheduleCheckAt!.getTime() - now.getTime()).toBe(2 * 60_000);
  });

  it("VERIFIED needs DKIM and MAIL FROM SUCCESS, verified-for-sending, our tags and a confirmed association", () => {
    const verified = observation({ identity: identity({ dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS", verifiedForSending: true }) });
    const awaiting = domain({ state: "AWAITING_DNS", verificationStartedAt: now });
    expect(projectReport({ domain: awaiting, kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: verified, now }).patch.state).toBe("VERIFIED");
    expect(projectReport({ domain: awaiting, kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: { ...verified, association: null }, now }).patch.state).toBe("AWAITING_DNS");
    expect(projectReport({ domain: awaiting, kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: { ...verified, identity: identity({ dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS", verifiedForSending: true, tagsOk: false }) }, now }).patch.state).toBe("AWAITING_DNS");
    const result = projectReport({ domain: awaiting, kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: verified, now });
    expect(result.patch.verifiedAt).toEqual(now);
    expect(result.scheduleCheckAt!.getTime() - now.getTime()).toBe(24 * 3_600_000);
  });

  it("a verified domain that loses a record drifts, with the drift codes", () => {
    const result = projectReport({ domain: domain({ state: "VERIFIED", verifiedAt: now, verificationStartedAt: now }), kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation({ identity: identity({ dkimStatus: "SUCCESS", mailFromStatus: "FAILED", verifiedForSending: true }), association: { present: false } }), now });
    expect(result.patch.state).toBe("DRIFTED");
    expect(result.patch.driftCodes).toEqual(["MAIL_FROM_NOT_SUCCESS", "ASSOCIATION_MISSING"]);
    expect(result.scheduleCheckAt!.getTime() - now.getTime()).toBe(3_600_000);
  });

  it("times out after the SES window or when SES reports DKIM FAILED", () => {
    const old = new Date(now.getTime() - VERIFICATION_WINDOW_MS - 1);
    expect(projectReport({ domain: domain({ state: "AWAITING_DNS", verificationStartedAt: old }), kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation(), now }).patch.state).toBe("VERIFICATION_TIMED_OUT");
    expect(projectReport({ domain: domain({ state: "AWAITING_DNS", verificationStartedAt: now }), kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation({ identity: identity({ dkimStatus: "FAILED" }) }), now }).patch.state).toBe("VERIFICATION_TIMED_OUT");
  });

  it("is monotonic: an older observation changes nothing but keeps the schedule", () => {
    const current = domain({ state: "VERIFIED", verifiedAt: now, lastObservedAt: now, verificationStartedAt: now });
    const result = projectReport({ domain: current, kind: "CHECK", outcome: "SUCCEEDED", observedAt: new Date(now.getTime() - 1000), observation: observation({ identity: null }), now });
    expect(result.stale).toBe(true);
    expect(result.patch).toEqual({ state: "VERIFIED", nextCheckAt: result.scheduleCheckAt });
  });

  it("permanent failures and review states never schedule more checks; removal stops everything", () => {
    expect(projectReport({ domain: domain(), kind: "PROVISION", outcome: "FAILED", errorCode: "SES_ACCESS_DENIED", observedAt: now, observation: observation(), now }).patch).toMatchObject({ state: "FAILED", lastErrorCode: "SES_ACCESS_DENIED", nextCheckAt: null });
    expect(projectReport({ domain: domain(), kind: "PROVISION", outcome: "REVIEW_REQUIRED", errorCode: "IDENTITY_NOT_OURS", observedAt: now, observation: observation(), now }).patch.state).toBe("REVIEW_REQUIRED");
    expect(projectReport({ domain: domain({ state: "REMOVAL_REQUESTED" }), kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation(), now })).toMatchObject({ patch: { state: "REMOVAL_REQUESTED" }, scheduleCheckAt: null });
  });
});

describe("DKIM verification restart rules (owner approval 14 Dec 2026, G-W6)", () => {
  const now = new Date("2026-12-20T10:00:00Z");
  const HOUR = 3_600_000;
  const started = new Date(now.getTime() - VERIFICATION_WINDOW_MS - HOUR);
  const timedOut = (overrides: Partial<DomainSnapshot> = {}): DomainSnapshot => ({ state: "VERIFICATION_TIMED_OUT", mailFromDomain: "bounce.acme.com", verificationStartedAt: started, verifiedAt: null, lastObservedAt: null, checkCount: 80, ...overrides });
  const identity = (overrides: Partial<NonNullable<ProvisioningObservation["identity"]>> = {}): NonNullable<ProvisioningObservation["identity"]> => ({
    exists: true, arn: "arn:aws:ses:ap-south-1:433464105528:identity/acme.com", verifiedForSending: false, dkimStatus: "FAILED", dkimTokens: ["a".repeat(32)], signingHostedZone: "dkim.amazonses.com",
    signingKeyLength: "RSA_2048_BIT", mailFromDomain: "bounce.acme.com", mailFromStatus: "PENDING", behaviorOnMxFailure: "USE_DEFAULT_VALUE", tagsOk: true, ...overrides,
  });
  const observation = (overrides: Partial<NonNullable<ProvisioningObservation["identity"]>> = {}): ProvisioningObservation => ({ sesTenant: null, identity: identity(overrides), association: { present: true }, steps: [], driftCodes: [] });

  it("at most one restart per domain every 6 hours", () => {
    expect(DKIM_RESTART_MIN_INTERVAL_MS).toBe(6 * HOUR);
    expect(decideDkimRestart({ lastRestartAt: null, now })).toEqual({ allowed: true });
    expect(decideDkimRestart({ lastRestartAt: new Date(now.getTime() - 6 * HOUR), now })).toEqual({ allowed: true });
    expect(decideDkimRestart({ lastRestartAt: new Date(now.getTime() - 5 * HOUR), now })).toEqual({ allowed: false, code: "DKIM_RESTART_TOO_SOON", retryAfterSeconds: 3600, nextAllowedAt: new Date(now.getTime() + HOUR) });
  });

  it("a timed-out domain keeps a read-only check every 6 hours for 7 days after the SES window", () => {
    expect(nextTimedOutCheck({ verificationStartedAt: started, now })!.getTime() - now.getTime()).toBe(TIMED_OUT_CHECK_INTERVAL_MS);
    const late = new Date(started.getTime() + VERIFICATION_WINDOW_MS + TIMED_OUT_CHECK_PERIOD_MS - HOUR);
    expect(nextTimedOutCheck({ verificationStartedAt: started, now: late })).toBeNull();
    expect(nextTimedOutCheck({ verificationStartedAt: null, now })).toBeNull();
    // The CHECK that times a domain out schedules the first of them (it used to schedule nothing).
    const awaiting: DomainSnapshot = { ...timedOut(), state: "AWAITING_DNS" };
    const result = projectReport({ domain: awaiting, kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation({ dkimStatus: "PENDING" }), now });
    expect(result.patch.state).toBe("VERIFICATION_TIMED_OUT");
    expect(result.scheduleCheckAt!.getTime() - now.getTime()).toBe(6 * HOUR);
    const failedEarly = projectReport({ domain: { ...awaiting, verificationStartedAt: now, checkCount: 3 }, kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation(), now });
    expect(failedEarly.patch.state).toBe("VERIFICATION_TIMED_OUT");
    expect(failedEarly.scheduleCheckAt).not.toBeNull();
  });

  it("a scheduled check without a restart leaves the domain timed out", () => {
    const result = projectReport({ domain: timedOut(), kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation(), now, dkimRestart: { performed: false, tenantRequested: false } });
    expect(result.patch.state).toBe("VERIFICATION_TIMED_OUT");
    expect(result.patch.verificationStartedAt).toBeUndefined();
  });

  it("a performed restart moves the domain back to waiting for DNS with a fresh window and the 2-minute schedule", () => {
    for (const dkimStatus of ["PENDING", "FAILED"] as const) {
      const result = projectReport({ domain: timedOut(), kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation({ dkimStatus }), now, dkimRestart: { performed: true, tenantRequested: false } });
      expect(result.patch).toMatchObject({ state: "AWAITING_DNS", verificationStartedAt: now, checkCount: 0, driftCodes: [] });
      expect(result.scheduleCheckAt!.getTime() - now.getTime()).toBe(2 * 60_000);
    }
  });

  it("a Tenant Admin's request finding SES already checking (PENDING) also restarts the window; FAILED without a restart does not", () => {
    expect(projectReport({ domain: timedOut(), kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation({ dkimStatus: "PENDING" }), now, dkimRestart: { performed: false, tenantRequested: true } }).patch.state).toBe("AWAITING_DNS");
    expect(projectReport({ domain: timedOut(), kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation(), now, dkimRestart: { performed: false, tenantRequested: true } }).patch.state).toBe("VERIFICATION_TIMED_OUT");
    // Never for an identity without our tags, and never outside VERIFICATION_TIMED_OUT.
    expect(projectReport({ domain: timedOut(), kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation({ tagsOk: false }), now, dkimRestart: { performed: true, tenantRequested: true } }).patch.state).toBe("VERIFICATION_TIMED_OUT");
    const verified = projectReport({ domain: { ...timedOut(), state: "VERIFIED", verifiedAt: now }, kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation({ dkimStatus: "PENDING" }), now, dkimRestart: { performed: true, tenantRequested: true } });
    expect(verified.patch.state).toBe("DRIFTED");
  });

  it("SES confirming everything after a restart goes straight to VERIFIED", () => {
    const result = projectReport({ domain: timedOut(), kind: "CHECK", outcome: "SUCCEEDED", observedAt: now, observation: observation({ dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS", verifiedForSending: true }), now, dkimRestart: { performed: false, tenantRequested: true } });
    expect(result.patch.state).toBe("VERIFIED");
  });

  it("a failed restart call (e.g. AccessDenied) keeps the domain timed out and the scheduled checks going", () => {
    const result = projectReport({ domain: timedOut(), kind: "CHECK", outcome: "FAILED", errorCode: "SES_ACCESS_DENIED", observedAt: now, observation: observation(), now, dkimRestart: { performed: false, tenantRequested: true } });
    expect(result.patch).toMatchObject({ state: "VERIFICATION_TIMED_OUT", lastErrorCode: "SES_ACCESS_DENIED" });
    expect(result.scheduleCheckAt!.getTime() - now.getTime()).toBe(6 * HOUR);
  });
});
