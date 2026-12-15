import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  COMM_RETRY_CAP_MS,
  commFailure,
  commIntentRef,
  commOperationReply,
  commTransientRetryDelayMs,
  interleaveFairly,
  newCommClaimId,
  parseCommDuration,
  platformCategoryForWorkload,
  readCommOperationSettings,
  scopeOfClaimId,
  tenantCategoriesForWorkload,
  type CommAttemptEvidence,
} from "@/lib/server/comm-operation-support";
import { decideFromEvidence } from "@/lib/server/comm-rows";
import { outcomeReportMatchesEvidence } from "@/lib/server/comm-outcomes";
import {
  createPlatformMessageIntent,
  normalizePlatformRecipient,
  platformAddressHash,
  type CreatePlatformIntentInput,
} from "@/lib/server/comm-intents";
import { SECRET_LOCATIONS, isRegisteredSecretPurpose } from "@/lib/server/secret-locations";

// Communications P1 WP-5 unit tests (pure helpers and the producer with a mocked client). The real
// database behaviour (row locks, two concurrent claimers, fences, crash -> UNKNOWN_ACCEPTANCE,
// idempotent outcome, expiry, suppression, tenant fairness, both ENFORCE_TENANT_RLS modes) is proven
// by scripts/comm-operations-check.ts on a disposable PostgreSQL 16.

const ROOT = join(__dirname, "..");
const WP5_FILES = ["comm-operation-support.ts", "comm-intents.ts", "comm-rows.ts", "comm-claims.ts", "comm-outcomes.ts", "comm-intent-jobs.ts"]
  .map(name => join(ROOT, "src/lib/server", name));

describe("settings: tenant dispatch is OFF by default (no COMM_SERVICE tenant row is claimed in P1)", () => {
  it("defaults", () => {
    const settings = readCommOperationSettings({});
    expect(settings.tenantDispatchEnabled).toBe(false);
    expect(settings.tenantConfigurationSet).toBeNull();
    expect(settings.unknownManualAfterSeconds).toBe(86_400);
    expect(settings.platform).toEqual({
      fromAuth: "Unnatify <no-reply@auth.unnatify.com>",
      fromSystem: "Unnatify <notifications@notify.unnatify.com>",
      configurationSetAuth: "unnatify-prod-platform-auth",
      configurationSetSystem: "unnatify-prod-platform-system",
      configurationSetTest: "unnatify-prod-platform-test",
      replyTo: null,
    });
  });

  it("explicit values and refusals (names only, never values)", () => {
    expect(readCommOperationSettings({ COMM_TENANT_DISPATCH_ENABLED: "true", COMM_TENANT_CONFIGURATION_SET: "set-1" }).tenantDispatchEnabled).toBe(true);
    expect(() => readCommOperationSettings({ COMM_TENANT_DISPATCH_ENABLED: "yes please" })).toThrow("COMM_OPERATION_SETTING_INVALID:COMM_TENANT_DISPATCH_ENABLED");
    expect(() => readCommOperationSettings({ COMM_PLATFORM_CONFIGURATION_SET_AUTH: "bad set!" })).toThrow("COMM_PLATFORM_CONFIGURATION_SET_AUTH");
    expect(parseCommDuration("90m", 1)).toBe(5400);
    expect(parseCommDuration("2d", 1)).toBe(172_800);
    expect(parseCommDuration(undefined, 77)).toBe(77);
    expect(() => parseCommDuration("10s", 1)).toThrow();
    expect(() => parseCommDuration("1y", 1)).toThrow();
  });
});

describe("claim ids, references, workloads", () => {
  it("claim ids fit the 0171 check and name their scope", () => {
    for (const scope of ["PLATFORM", "TENANT"] as const) {
      const id = newCommClaimId(scope);
      expect(id).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
      expect(scopeOfClaimId(id)).toBe(scope);
    }
    expect(newCommClaimId("PLATFORM")).not.toBe(newCommClaimId("PLATFORM"));
    expect(scopeOfClaimId("xx_aaaaaaaaaaaaaaaaaaaa")).toBeNull();
    expect(scopeOfClaimId("pc_short")).toBeNull();
  });

  it("intent references are the row id in SES-tag-safe form (WP-7), never a tenant id", () => {
    const id = "2f1c6a52-6f3e-4d55-9a0b-1c2d3e4f5a6b";
    expect(commIntentRef("PLATFORM", id)).toBe(id);
    expect(commIntentRef("PLATFORM", id)).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
    expect(() => commIntentRef("PLATFORM", "has:colon")).toThrow("COMM_INTENT_REF_INVALID");
    expect(() => commIntentRef("TENANT", "has.dot")).toThrow("COMM_INTENT_REF_INVALID");
  });

  it("workload mapping: auth/transactional reach platform intents; events/provisioning are not claimable", () => {
    expect(platformCategoryForWorkload("auth")).toBe("AUTHENTICATION");
    expect(platformCategoryForWorkload("transactional")).toBe("SYSTEM");
    expect(platformCategoryForWorkload("campaign")).toBeNull();
    expect(tenantCategoriesForWorkload("auth")).toEqual([]);
    expect(tenantCategoriesForWorkload("campaign")).toEqual(["MARKETING"]);
  });
});

describe("fairness and backoff", () => {
  it("a tenant with one due row is served next to a tenant with 200", () => {
    const candidates = [
      ...Array.from({ length: 200 }, (_, index) => ({ bucket: "t:A", rank: index + 1, item: `A${index}` })),
      { bucket: "t:B", rank: 1, item: "B0" },
      { bucket: "platform", rank: 1, item: "P0" },
    ];
    const order = interleaveFairly(candidates);
    expect(order.slice(0, 3).sort()).toEqual(["A0", "B0", "P0"]);
    expect(order.slice(0, 10)).toContain("B0");
  });

  it("bounded exponential backoff with jitter; retry-after honoured", () => {
    expect(commTransientRetryDelayMs(1, null, 0.5)).toBe(5_000);
    expect(commTransientRetryDelayMs(2, null, 0.5)).toBe(20_000);
    expect(commTransientRetryDelayMs(1, null, 0)).toBe(4_000);
    expect(commTransientRetryDelayMs(1, null, 0.999999)).toBeLessThanOrEqual(6_000);
    expect(commTransientRetryDelayMs(9, null, 0.5)).toBe(COMM_RETRY_CAP_MS);
    expect(commTransientRetryDelayMs(1, 120, 0.5)).toBe(120_000);
  });
});

const NOW = new Date("2026-12-13T10:00:00Z");
const evidence = (over: Partial<CommAttemptEvidence> = {}): CommAttemptEvidence => ({
  attemptId: "att_1", scope: "PLATFORM", tenantId: null, outboxId: null, platformIntentId: "i1", claimId: "pc_claimclaimclaimclaim1",
  claimGeneration: 1, attemptNumber: 1, outcome: "ACCEPTED", providerMessageId: "0109-m1", errorCode: null, retryAfterSeconds: null, finishedAt: NOW, ...over,
});
const row = (over: Record<string, unknown> = {}) => ({
  status: "SENDING" as const, claimId: "pc_claimclaimclaimclaim1", generation: 1, attempts: 1, expiresAt: new Date(NOW.getTime() + 3600_000),
  providerMessageId: null, dbNow: NOW, ...over,
}) as Parameters<typeof decideFromEvidence>[0];

describe("decideFromEvidence (outcome / reconcile transitions)", () => {
  it("acceptance is captured from SENDING, QUEUED and UNKNOWN_ACCEPTANCE, even from a superseded claim", () => {
    expect(decideFromEvidence(row(), evidence(), [evidence()])).toMatchObject({ kind: "APPLY", status: "SENT", accepted: true, stale: false });
    expect(decideFromEvidence(row({ status: "UNKNOWN_ACCEPTANCE" }), evidence(), [evidence()])).toMatchObject({ kind: "APPLY", status: "SENT" });
    expect(decideFromEvidence(row({ claimId: "pc_newernewernewernewer2", generation: 2 }), evidence(), [evidence()])).toMatchObject({ kind: "APPLY", status: "SENT", stale: true });
    expect(decideFromEvidence(row({ status: "QUEUED" }), evidence(), [evidence()])).toMatchObject({ kind: "APPLY", status: "SENT" });
  });

  it("an early event already made it SENT: same-id ACCEPTED is a no-op; any other report is a CONFLICT (WP-9)", () => {
    expect(decideFromEvidence(row({ status: "SENT" }), evidence(), [evidence()])).toEqual({ kind: "DUPLICATE", status: "SENT", fillProviderMessageId: "0109-m1" });
    expect(decideFromEvidence(row({ status: "SENT", providerMessageId: "0109-m1" }), evidence(), [evidence()])).toEqual({ kind: "DUPLICATE", status: "SENT", fillProviderMessageId: null });
    expect(decideFromEvidence(row({ status: "SENT", providerMessageId: "0109-other" }), evidence(), [evidence()])).toEqual({ kind: "CONFLICT", status: "SENT" });
    for (const outcome of ["UNKNOWN_ACCEPTANCE", "TRANSIENT", "REJECTED"] as const) {
      const later = evidence({ outcome, providerMessageId: null, errorCode: "SES_X" });
      expect(decideFromEvidence(row({ status: "SENT", providerMessageId: "0109-m1" }), later, [later])).toEqual({ kind: "CONFLICT", status: "SENT" });
    }
    expect(decideFromEvidence(row({ status: "EXPIRED" }), evidence(), [evidence()])).toEqual({ kind: "SETTLED", status: "EXPIRED" });
  });

  it("non-acceptance: stale refused, repeat is a duplicate, UNKNOWN is held, another open attempt -> UNKNOWN", () => {
    const rejected = evidence({ outcome: "REJECTED", providerMessageId: null, errorCode: "SES_MESSAGE_REJECTED" });
    expect(decideFromEvidence(row(), rejected, [rejected])).toMatchObject({ kind: "APPLY", status: "FAILED", errorCode: "SES_MESSAGE_REJECTED" });
    expect(decideFromEvidence(row({ claimId: "pc_newernewernewernewer2", generation: 2 }), rejected, [rejected])).toEqual({ kind: "STALE", status: "SENDING" });
    expect(decideFromEvidence(row({ status: "FAILED" }), rejected, [rejected])).toMatchObject({ kind: "DUPLICATE" });
    expect(decideFromEvidence(row({ status: "UNKNOWN_ACCEPTANCE" }), rejected, [rejected])).toEqual({ kind: "HOLD", status: "UNKNOWN_ACCEPTANCE" });
    const open = evidence({ attemptId: "att_0", claimId: "pc_olderolderolderolder0", outcome: null, providerMessageId: null });
    expect(decideFromEvidence(row(), rejected, [open, rejected])).toMatchObject({ kind: "APPLY", status: "UNKNOWN_ACCEPTANCE", errorCode: "UNKNOWN_ACCEPTANCE_OPEN" });
    const unknown = evidence({ outcome: "UNKNOWN_ACCEPTANCE", providerMessageId: null, errorCode: "SES_TIMEOUT" });
    expect(decideFromEvidence(row(), unknown, [unknown])).toMatchObject({ kind: "APPLY", status: "UNKNOWN_ACCEPTANCE" });
  });

  it("transient: re-queued with backoff, EXPIRED rather than past expiresAt, FAILED after the budget", () => {
    const transient = evidence({ outcome: "TRANSIENT", providerMessageId: null, errorCode: "SES_CONNECTION_RESET", retryAfterSeconds: 30 });
    const queued = decideFromEvidence(row(), transient, [transient], { random: 0.5 });
    expect(queued).toMatchObject({ kind: "APPLY", status: "QUEUED" });
    expect(queued.kind === "APPLY" && queued.retryAt?.getTime()).toBe(NOW.getTime() + 30_000);
    expect(decideFromEvidence(row({ expiresAt: new Date(NOW.getTime() + 10_000) }), transient, [transient])).toMatchObject({ kind: "APPLY", status: "EXPIRED", errorCode: "EXPIRED" });
    expect(decideFromEvidence(row({ attempts: 5 }), transient, [transient])).toMatchObject({ kind: "APPLY", status: "FAILED", errorCode: "ATTEMPTS_EXHAUSTED" });
  });

  it("a pause/configuration TRANSIENT holds (no budget spent) until expiry; SES 5xx as UNKNOWN_ACCEPTANCE is held", () => {
    const paused = evidence({ outcome: "TRANSIENT", providerMessageId: null, errorCode: "SES_ACCESS_DENIED" });
    expect(decideFromEvidence(row({ attempts: 50 }), paused, [paused])).toMatchObject({ kind: "APPLY", status: "QUEUED", hold: true });
    expect(decideFromEvidence(row({ attempts: 50, expiresAt: new Date(NOW.getTime() + 1_000) }), paused, [paused])).toMatchObject({ kind: "APPLY", status: "EXPIRED" });
    // WP-3P F11: SES throttling holds too (no attempt budget spent), still bounded by expiry.
    const throttled = evidence({ outcome: "TRANSIENT", providerMessageId: null, errorCode: "SES_THROTTLED", retryAfterSeconds: 30 });
    expect(decideFromEvidence(row({ attempts: 50 }), throttled, [throttled])).toMatchObject({ kind: "APPLY", status: "QUEUED", hold: true });
    expect(decideFromEvidence(row({ attempts: 50, expiresAt: new Date(NOW.getTime() + 1_000) }), throttled, [throttled])).toMatchObject({ kind: "APPLY", status: "EXPIRED" });
    const fiveHundred = evidence({ outcome: "UNKNOWN_ACCEPTANCE", providerMessageId: null, errorCode: "SES_HTTP_5XX" });
    expect(decideFromEvidence(row(), fiveHundred, [fiveHundred])).toMatchObject({ kind: "APPLY", status: "UNKNOWN_ACCEPTANCE" });
  });

  it("an open attempt is never treated as evidence", () => {
    expect(() => decideFromEvidence(row(), evidence({ outcome: null }), [])).toThrow("COMM_EVIDENCE_OPEN");
  });
});

describe("outcome report must equal the recorded evidence", () => {
  const report = { contractVersion: 1 as const, claimId: "pc_claimclaimclaimclaim1", generation: 1, attemptId: "att_1", outcome: "ACCEPTED" as const };
  it("matches and mismatches", () => {
    expect(outcomeReportMatchesEvidence(report, evidence())).toBe(true);
    expect(outcomeReportMatchesEvidence({ ...report, providerMessageId: "0109-m1" }, evidence())).toBe(true);
    expect(outcomeReportMatchesEvidence({ ...report, providerMessageId: "other" }, evidence())).toBe(false);
    expect(outcomeReportMatchesEvidence({ ...report, generation: 2 }, evidence())).toBe(false);
    expect(outcomeReportMatchesEvidence({ ...report, outcome: "REJECTED" }, evidence())).toBe(false);
    expect(outcomeReportMatchesEvidence(report, evidence({ outcome: null }))).toBe(false);
  });
});

describe("route replies", () => {
  it("success passes through; failures are a code-only JSON body with the mapped status", async () => {
    expect(commOperationReply({ ok: true, value: { contractVersion: 1, claims: [] } })).toEqual({ contractVersion: 1, claims: [] });
    const reply = commOperationReply(commFailure("CLAIM_SUPERSEDED")) as Response;
    expect(reply.status).toBe(409);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    expect(await reply.json()).toEqual({ error: "CLAIM_SUPERSEDED" });
    expect((commOperationReply(commFailure("OUTCOME_EVIDENCE_MISSING")) as Response).status).toBe(422);
  });
});

describe("platform intent producer (mocked client)", () => {
  type Call = { sql: string; params: unknown[] };
  function client(options: { route?: string; canary?: string[]; suppressed?: boolean; existing?: { id: string; route: string; status: string; requestHash: string } | null } = {}) {
    const calls: Call[] = [];
    const query = vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (/from "PlatformMessageIntent" where "idempotencyKey"/.test(sql)) return { rows: options.existing ? [options.existing] : [], rowCount: options.existing ? 1 : 0 };
      if (/PlatformCommunicationSettings/.test(sql)) return { rows: [{ systemEmailRoute: options.route ?? "SMTP", canaryUserIds: options.canary ?? [] }], rowCount: 1 };
      if (/PlatformAdmin/.test(sql)) return { rows: [], rowCount: 0 };
      if (/PlatformEmailSuppression/.test(sql)) return { rows: options.suppressed ? [{}] : [], rowCount: options.suppressed ? 1 : 0 };
      if (/insert into "PlatformMessageIntent"/.test(sql)) return { rows: [{ id: params[0] }], rowCount: 1 };
      throw new Error(`unexpected SQL ${sql}`);
    });
    return { client: { query } as never, calls };
  }
  const now = new Date("2026-12-13T10:00:00Z");
  const input = (over: Partial<CreatePlatformIntentInput> = {}): CreatePlatformIntentInput => ({
    purpose: "AUTH_PASSWORD_RESET", subjectUserId: "user-1", subjectTenantId: "tenant-1", recipient: "  Person@Example.COM ",
    rendered: { subject: "Reset your password", html: "<a href='https://app/reset?t=SECRET-TOKEN-123'>x</a>", text: "SECRET-TOKEN-123" },
    templateId: "auth.password_reset", templateVersion: 1, expiresAt: new Date(now.getTime() + 3600_000),
    tokenExpiresAt: new Date(now.getTime() + 3600_000), idempotencyKey: "reset:token-0001", ...over,
  });

  it("SMTP by default: nothing sealed, the rendered email returned for the post-commit send", async () => {
    const { client: c, calls } = client();
    const result = await createPlatformMessageIntent(input(), c, now);
    expect(result).toMatchObject({ route: "SMTP", status: "QUEUED", duplicate: false });
    expect(result.smtp?.text).toBe("SECRET-TOKEN-123");
    const insert = calls.find(call => call.sql.includes("insert into"))!;
    expect(insert.params[5]).toBe("person@example.com");
    expect(insert.params[9]).toBeNull();
  });

  it("SES: the payload is ciphertext; no SQL parameter carries the subject, body or link", async () => {
    const { client: c, calls } = client({ route: "SES" });
    const result = await createPlatformMessageIntent(input(), c, now);
    expect(result).toMatchObject({ route: "SES", smtp: null });
    const insert = calls.find(call => call.sql.includes("insert into"))!;
    expect(String(insert.params[9])).toMatch(/^v[12]:/);
    for (const call of calls) for (const param of call.params) {
      expect(String(param)).not.toContain("SECRET-TOKEN-123");
      expect(String(param)).not.toContain("Reset your password");
    }
  });

  it("canary: SES only for allowlisted (or platform admin) subjects", async () => {
    expect((await createPlatformMessageIntent(input(), client({ route: "SES_CANARY", canary: ["user-1"] }).client, now)).route).toBe("SES");
    expect((await createPlatformMessageIntent(input(), client({ route: "SES_CANARY", canary: ["someone-else"] }).client, now)).route).toBe("SMTP");
  });

  it("suppressed recipient: SUPPRESSED, no payload, nothing to send", async () => {
    const { client: c, calls } = client({ route: "SES", suppressed: true });
    const result = await createPlatformMessageIntent(input(), c, now);
    expect(result).toMatchObject({ status: "SUPPRESSED", smtp: null });
    expect(calls.find(call => call.sql.includes("insert into"))!.params[9]).toBeNull();
    expect(calls.find(call => call.sql.includes("PlatformEmailSuppression"))!.params[0]).toBe(platformAddressHash("person@example.com"));
  });

  it("expiry: in the future, never after the token's expiry (auth), at most 24 h (system)", async () => {
    const c = client().client;
    await expect(createPlatformMessageIntent(input({ expiresAt: new Date(now.getTime() - 1) }), c, now)).rejects.toThrow("PLATFORM_INTENT_EXPIRY_INVALID");
    await expect(createPlatformMessageIntent(input({ tokenExpiresAt: new Date(now.getTime() + 60_000) }), c, now)).rejects.toThrow("PLATFORM_INTENT_EXPIRY_INVALID");
    await expect(createPlatformMessageIntent(input({ tokenExpiresAt: null }), c, now)).rejects.toThrow("PLATFORM_INTENT_EXPIRY_INVALID");
    await expect(createPlatformMessageIntent(input({ purpose: "SYSTEM_SECURITY_NOTICE", templateId: "system.notice", tokenExpiresAt: null, expiresAt: new Date(now.getTime() + 25 * 3600_000) }), c, now))
      .rejects.toThrow("PLATFORM_INTENT_EXPIRY_INVALID");
    await expect(createPlatformMessageIntent(input({ purpose: "SYSTEM_SECURITY_NOTICE", templateId: "system.notice", tokenExpiresAt: null }), c, now)).resolves.toMatchObject({ status: "QUEUED" });
  });

  it("idempotency: same key + same request returns the existing intent and no SMTP content; different request refused", async () => {
    const first = client();
    await createPlatformMessageIntent(input(), first.client, now);
    const requestHash = first.calls.find(call => call.sql.includes("insert into"))!.params[13] as string;
    const repeat = await createPlatformMessageIntent(input(), client({ existing: { id: "i-1", route: "SMTP", status: "QUEUED", requestHash } }).client, now);
    expect(repeat).toEqual({ id: "i-1", route: "SMTP", status: "QUEUED", duplicate: true, smtp: null });
    await expect(createPlatformMessageIntent(input({ rendered: { subject: "Other", html: "x", text: "x" } }), client({ existing: { id: "i-1", route: "SMTP", status: "QUEUED", requestHash } }).client, now))
      .rejects.toThrow("IDEMPOTENCY_KEY_REUSED");
  });

  it("invalid input is refused before any SQL", async () => {
    const { client: c, calls } = client();
    await expect(createPlatformMessageIntent(input({ recipient: "a@b@c" }), c, now)).rejects.toThrow("PLATFORM_INTENT_INVALID");
    await expect(createPlatformMessageIntent(input({ rendered: { subject: "a\r\nBcc: x", html: "", text: "" } }), c, now)).rejects.toThrow("PLATFORM_INTENT_INVALID");
    await expect(createPlatformMessageIntent(input({ idempotencyKey: "short" }), c, now)).rejects.toThrow("PLATFORM_INTENT_INVALID");
    expect(calls).toEqual([]);
    expect(normalizePlatformRecipient("Name <a@b.c>")).toBeNull();
  });
});

describe("source guards", () => {
  it("the sealed payload purpose is registered, platform-scoped and never revealed", () => {
    expect(isRegisteredSecretPurpose("platform_message.payload")).toBe(true);
    expect(SECRET_LOCATIONS.find(entry => entry.purpose === "platform_message.payload")).toMatchObject({
      table: "PlatformMessageIntent", columns: ["sealedPayload"], tenantColumn: null, reveal: "never",
    });
  });

  it("WP-5 modules never log (no payload, recipient or token can reach a log line) and never write a COMM_SERVICE row", () => {
    for (const file of WP5_FILES) {
      const text = readFileSync(file, "utf8");
      expect([file, /console\.|logEvent\(|reportWarning\(/.test(text)]).toEqual([file, false]);
      expect([file, /insert\s+into\s+"CommunicationOutbox"/i.test(text)]).toEqual([file, false]);
      expect([file, /dispatcher\s*=\s*'COMM_SERVICE'\s*,/.test(text) || /set\s+dispatcher/i.test(text)]).toEqual([file, false]);
      expect([file, /from\s+["'][^"']*(system-email|nodemailer)["']|sendSystemEmail\(/.test(text)]).toEqual([file, false]);
    }
  });

  it("claims lock with FOR NO KEY UPDATE (compatible with the service's FK key-share), never plain FOR UPDATE", () => {
    for (const file of WP5_FILES) {
      const text = readFileSync(file, "utf8");
      // SQL is lower case in these files; comments may mention "FOR UPDATE" in capitals.
      expect([file, /\bfor update\b/.test(text.replace(/for no key update/g, ""))]).toEqual([file, false]);
    }
  });
});
