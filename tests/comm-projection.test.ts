import { describe, expect, it } from "vitest";
import { normalizeEmailAddress, recipientHash } from "../apps/communications/src/events/normalize";
import * as sharedRecipientHash from "@comm/contracts/recipient-hash";
import {
  COMM_PROJECTION_MAX_ATTEMPTS,
  correlationTag,
  failureRetryAt,
  isProjectionDue,
  projectionErrorCode,
  unmatchedRetryAt,
  verifyCandidate,
  type ProjectionAttemptCandidate,
  type ProjectionInboxEvent,
} from "@/lib/server/comm-projection";
import { decodeSuppressionCursor, encodeSuppressionCursor, normalizeRecipientForHash, parsePlatformSuppressionQuery, PLATFORM_EMAIL_SUPPRESSION_ADDED, COMM_PROJECTION_AUDIT_JOB } from "@/lib/server/comm-suppression";
import { preparePlatformAuditRow } from "@/lib/server/platform-audit";

// Communications P1 WP-9: the pure parts of the projection (correlation checks, schedules, codes,
// hashing parity with the service, audit registration). Database behaviour is proven on a real
// PostgreSQL 16 in tests/comm-projection-native.test.ts.

const event = (over: Partial<ProjectionInboxEvent> = {}): ProjectionInboxEvent => ({
  id: "inbox-0000000000000001",
  providerAccount: "111122223333",
  providerRegion: "ap-south-1",
  configurationSet: "unnatify-prod-platform-system",
  providerMessageId: "0109019a-msg",
  eventType: "DELIVERY",
  bounceType: null,
  occurredAt: new Date("2026-12-13T10:00:02Z"),
  receivedAt: new Date("2026-12-13T10:00:05Z"),
  recipientHash: "a".repeat(64),
  recipientDomain: "example.com",
  isSimulator: false,
  tags: { crm_scope: "P", crm_attempt: "attempt-000000000001", crm_intent: "intent-1", crm_env: "production" },
  sentAt: new Date("2026-12-13T10:00:00Z"),
  ...over,
});
const candidate = (over: Partial<ProjectionAttemptCandidate> = {}): ProjectionAttemptCandidate => ({
  id: "attempt-000000000001",
  scope: "PLATFORM",
  platformIntentId: "intent-1",
  tenantId: null,
  outboxId: null,
  providerAccount: "111122223333",
  providerRegion: "ap-south-1",
  configurationSet: "unnatify-prod-platform-system",
  resultOutcome: "ACCEPTED",
  resultProviderMessageId: "0109019a-msg",
  ...over,
});

describe("recipient hashing parity with the service inbox writer", () => {
  it.each([
    "Person@Example.com",
    "  person@example.com  ",
    "Some Name <Person@EXAMPLE.com>",
    "user+tag@sub.example.co.in",
    "bounce@simulator.amazonses.com",
    "δοκιμή@παράδειγμα.δοκιμή",
    "x@bücher.example.",
    "o'brien@example.org",
  ])("hashes %s exactly like normalizeEmailAddress + recipientHash", raw => {
    const service = normalizeEmailAddress(raw);
    const crm = normalizeRecipientForHash(raw);
    expect(service).not.toBeNull();
    expect(crm).not.toBeNull();
    expect(crm!.normalized).toBe(service!.normalized);
    expect(crm!.domain).toBe(service!.domain);
    expect(crm!.hash).toBe(recipientHash(service!.normalized));
  });

  it("the service and the CRM use the one contracts implementation (packages/communication-contracts/src/recipient-hash.ts)", () => {
    expect(normalizeEmailAddress).toBe(sharedRecipientHash.normalizeEmailAddress);
    expect(recipientHash).toBe(sharedRecipientHash.recipientHash);
  });

  it.each(["", "no-at-sign", "@example.com", "a@", "a b@example.com", "a@localhost", `${"x".repeat(65)}@example.com`, 42])("refuses %s like the service", raw => {
    expect(normalizeRecipientForHash(raw)).toBeNull();
    expect(normalizeEmailAddress(raw)).toBeNull();
  });
});

describe("candidate verification", () => {
  it("accepts a consistent provider-id match and a consistent tag-only match", () => {
    expect(verifyCandidate(event(), candidate(), "PROVIDER_MESSAGE_ID")).toBeNull();
    // Event before the acceptance was recorded / unknown acceptance: the attempt has no provider id.
    expect(verifyCandidate(event(), candidate({ resultOutcome: null, resultProviderMessageId: null }), "ATTEMPT_TAG")).toBeNull();
    expect(verifyCandidate(event(), candidate({ resultOutcome: "UNKNOWN_ACCEPTANCE", resultProviderMessageId: null }), "ATTEMPT_TAG")).toBeNull();
    // Tags are optional lookup keys; their absence is not a mismatch.
    expect(verifyCandidate(event({ tags: {} }), candidate(), "PROVIDER_MESSAGE_ID")).toBeNull();
  });

  it("quarantines a different account, region or configuration set", () => {
    expect(verifyCandidate(event({ providerAccount: "999988887777" }), candidate(), "PROVIDER_MESSAGE_ID")).toBe("PROVIDER_CONTEXT_MISMATCH");
    expect(verifyCandidate(event({ providerRegion: "us-east-1" }), candidate(), "PROVIDER_MESSAGE_ID")).toBe("PROVIDER_CONTEXT_MISMATCH");
    expect(verifyCandidate(event({ configurationSet: "unnatify-prod-platform-test" }), candidate(), "PROVIDER_MESSAGE_ID")).toBe("PROVIDER_CONTEXT_MISMATCH");
    expect(verifyCandidate(event({ configurationSet: null }), candidate(), "PROVIDER_MESSAGE_ID")).toBe("PROVIDER_CONTEXT_MISMATCH");
  });

  it("quarantines tags that disagree with the recorded attempt", () => {
    expect(verifyCandidate(event({ tags: { crm_scope: "T", crm_attempt: "attempt-000000000001" } }), candidate(), "PROVIDER_MESSAGE_ID")).toBe("TAG_MISMATCH");
    expect(verifyCandidate(event({ tags: { crm_scope: "P", crm_attempt: "attempt-other" } }), candidate(), "PROVIDER_MESSAGE_ID")).toBe("TAG_MISMATCH");
    expect(verifyCandidate(event(), candidate({ resultProviderMessageId: "another-message" }), "ATTEMPT_TAG")).toBe("TAG_MISMATCH");
    expect(verifyCandidate(event({ tags: { crm_scope: "P" } }), candidate({ scope: "TENANT", platformIntentId: null, tenantId: "t1", outboxId: "o1" }), "PROVIDER_MESSAGE_ID")).toBe("TAG_MISMATCH");
    // crm_intent (WP-5 intentRef = the bare row id) must name the attempt's own intent / outbox row.
    expect(verifyCandidate(event({ tags: { crm_scope: "P", crm_attempt: "attempt-000000000001", crm_intent: "intent-2" } }), candidate(), "PROVIDER_MESSAGE_ID")).toBe("TAG_MISMATCH");
    expect(verifyCandidate(event({ tags: { crm_scope: "T", crm_intent: "o1" } }), candidate({ scope: "TENANT", platformIntentId: null, tenantId: "t1", outboxId: "o1" }), "PROVIDER_MESSAGE_ID")).toBeNull();
    expect(verifyCandidate(event({ tags: { crm_scope: "T", crm_intent: "intent-1" } }), candidate({ scope: "TENANT", platformIntentId: null, tenantId: "t1", outboxId: "o1" }), "PROVIDER_MESSAGE_ID")).toBe("TAG_MISMATCH");
  });

  it("reads only short string tags", () => {
    expect(correlationTag({ crm_attempt: "a1" }, "crm_attempt")).toBe("a1");
    expect(correlationTag({ crm_attempt: 7 }, "crm_attempt")).toBeNull();
    expect(correlationTag({ crm_attempt: "" }, "crm_attempt")).toBeNull();
    expect(correlationTag({ crm_attempt: "x".repeat(129) }, "crm_attempt")).toBeNull();
    expect(correlationTag(Object.create({ crm_attempt: "inherited" }), "crm_attempt")).toBeNull();
    expect(correlationTag(null, "crm_scope")).toBeNull();
  });
});

describe("schedules and codes", () => {
  const received = new Date("2026-12-13T10:00:00Z");
  const day = 24 * 60 * 60 * 1000;

  it("retries unmatched events with growing delays, never past the window, then stops", () => {
    const first = unmatchedRetryAt(received, 1, received, day)!;
    expect(first.getTime() - received.getTime()).toBe(15_000);
    const later = unmatchedRetryAt(received, 20, new Date(received.getTime() + 3_600_000), day)!;
    expect(later.getTime() - received.getTime()).toBe(2 * 3_600_000);
    const nearEnd = new Date(received.getTime() + day - 1_000);
    expect(unmatchedRetryAt(received, 30, nearEnd, day)!.getTime()).toBe(received.getTime() + day);
    expect(unmatchedRetryAt(received, 31, new Date(received.getTime() + day), day)).toBeNull();
    expect(unmatchedRetryAt(received, 1, received, 0)).toBeNull();
  });

  it("backs off failures and stops after the attempt budget", () => {
    const now = new Date("2026-12-13T12:00:00Z");
    expect(failureRetryAt(1, now)!.getTime() - now.getTime()).toBe(5_000);
    expect(failureRetryAt(3, now)!.getTime() - now.getTime()).toBe(20_000);
    expect(failureRetryAt(40, now)!.getTime() - now.getTime()).toBe(600_000);
    expect(failureRetryAt(COMM_PROJECTION_MAX_ATTEMPTS, now)).toBeNull();
  });

  it("treats final rows as never due", () => {
    const now = new Date("2026-12-13T12:00:00Z");
    const past = new Date(now.getTime() - 1);
    const future = new Date(now.getTime() + 1);
    expect(isProjectionDue({ status: "PENDING", attempts: 0, leaseExpiresAt: null }, now)).toBe(true);
    expect(isProjectionDue({ status: "PENDING", attempts: 0, leaseExpiresAt: future }, now)).toBe(false);
    expect(isProjectionDue({ status: "FAILED", attempts: 1, leaseExpiresAt: past }, now)).toBe(true);
    expect(isProjectionDue({ status: "FAILED", attempts: 50, leaseExpiresAt: null }, now)).toBe(false);
    expect(isProjectionDue({ status: "QUARANTINED", attempts: 1, leaseExpiresAt: past }, now)).toBe(true);
    expect(isProjectionDue({ status: "QUARANTINED", attempts: 1, leaseExpiresAt: null }, now)).toBe(false);
    expect(isProjectionDue({ status: "PROJECTED", attempts: 1, leaseExpiresAt: past }, now)).toBe(false);
    expect(isProjectionDue({ status: "IGNORED_SIMULATOR", attempts: 1, leaseExpiresAt: null }, now)).toBe(false);
  });

  it("maps errors to stable codes that fit the column format", () => {
    const cases: Array<[unknown, string]> = [
      [{ code: "55P03" }, "LOCK_TIMEOUT"],
      [{ code: "57014" }, "STATEMENT_TIMEOUT"],
      [{ code: "40P01" }, "DEADLOCK"],
      [{ code: "23505" }, "CONSTRAINT_VIOLATION"],
      [Object.assign(new Error("x"), { name: "PlatformAuditError" }), "AUDIT_WRITE_FAILED"],
      [new Error("COMM_PROJECTION_FENCE_LOST"), "FENCE_LOST"],
      [new Error("person@example.com broke"), "PROJECTION_ERROR"],
      [null, "PROJECTION_ERROR"],
    ];
    for (const [error, code] of cases) {
      expect(projectionErrorCode(error)).toBe(code);
      expect(code).toMatch(/^[A-Z][A-Z0-9_]{1,63}$/);
    }
  });
});

describe("platform audit registration", () => {
  it("accepts the suppression row from the projection job, workspace-free, with no address", () => {
    const row = preparePlatformAuditRow({
      actor: { kind: "SYSTEM", job: COMM_PROJECTION_AUDIT_JOB },
      action: PLATFORM_EMAIL_SUPPRESSION_ADDED,
      target: { type: "PLATFORM_EMAIL_SUPPRESSION", id: "s1" },
      channel: "JOB",
      metadata: { reason: "HARD_BOUNCE", recipientDomain: "example.com", sourceInboxId: "i1", platformIntentId: "p1", eventType: "BOUNCE", bounceType: "PERMANENT" },
    });
    expect(row.actorLabel).toBe("communications-projection");
    expect(row.targetTenantId).toBeNull();
    expect(JSON.stringify(row.metadata)).not.toContain("@");
    expect(() => preparePlatformAuditRow({ actor: { kind: "SYSTEM", job: COMM_PROJECTION_AUDIT_JOB }, action: PLATFORM_EMAIL_SUPPRESSION_ADDED, target: { type: "PLATFORM_EMAIL_SUPPRESSION", id: "s1", tenantId: "t1" }, channel: "JOB" })).toThrow("PLATFORM_AUDIT_TENANT_FORBIDDEN");
    expect(() => preparePlatformAuditRow({ actor: { kind: "SYSTEM", job: "someone-else" }, action: PLATFORM_EMAIL_SUPPRESSION_ADDED, target: { type: "PLATFORM_EMAIL_SUPPRESSION" }, channel: "JOB" })).toThrow("PLATFORM_AUDIT_ACTOR_NOT_ALLOWED");
  });
});

describe("admin suppression query", () => {
  it("parses filters and refuses bad values", () => {
    expect(parsePlatformSuppressionQuery(new URLSearchParams())).toEqual({ state: "ACTIVE", limit: 50 });
    expect(parsePlatformSuppressionQuery(new URLSearchParams("state=all&reason=complaint&domain=Example.COM&limit=10&address=A@Example.com"))).toEqual({
      state: "ALL", reason: "COMPLAINT", domain: "example.com", limit: 10, address: "A@Example.com",
    });
    for (const bad of ["state=deleted", "reason=SOFT", "limit=0", "limit=101", "address=nope", "domain=bad_domain!", "cursor=%%%"]) {
      expect(() => parsePlatformSuppressionQuery(new URLSearchParams(bad))).toThrow(/PLATFORM_SUPPRESSION_QUERY_INVALID/);
    }
  });

  it("round-trips the keyset cursor with microseconds", () => {
    const cursor = encodeSuppressionCursor("2026-12-13T10:00:00.123456Z", "row-1");
    expect(decodeSuppressionCursor(cursor)).toEqual({ createdAt: "2026-12-13T10:00:00.123456Z", id: "row-1" });
    expect(() => decodeSuppressionCursor(Buffer.from(JSON.stringify(["yesterday", "row-1"])).toString("base64url"))).toThrow();
  });
});
