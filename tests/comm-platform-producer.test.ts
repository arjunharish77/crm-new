import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Communications P1 WP-12A: the WP-5 PlatformIntentProducer (src/lib/server/comm-platform-producer.ts)
// and the reset / MFA-notice routing. Mapping of every intent result to WP-10's handoff, one send at
// most (no dual send, no fallback), cancel of QUEUED rows only, the owner reader only for restricted
// callers, lazy registration and PLATFORM_AUTH_EMAIL_ROUTE. The same behaviour on real PostgreSQL 16
// in both ENFORCE_TENANT_RLS modes: scripts/comm-platform-producer-check.ts.
const mocks = vi.hoisted(() => ({
  createPlatformMessageIntent: vi.fn(),
  markPlatformIntentSmtpResult: vi.fn(async () => true),
  sendSystemEmail: vi.fn(async () => undefined),
  isSystemEmailConfigured: vi.fn(() => true),
  ownerTx: { query: vi.fn() },
}));

vi.mock("@/lib/server/comm-intents", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/server/comm-intents")>();
  return { ...actual, createPlatformMessageIntent: mocks.createPlatformMessageIntent, markPlatformIntentSmtpResult: mocks.markPlatformIntentSmtpResult };
});
vi.mock("@/lib/server/system-email", () => ({ sendSystemEmail: mocks.sendSystemEmail, isSystemEmailConfigured: mocks.isSystemEmailConfigured, appBaseUrl: () => "https://app.unnatify.test", emailLogoHtml: () => "" }));
vi.mock("@/lib/server/comm-operation-support", () => ({ withPlatformOwnerTransaction: vi.fn(async (work: (tx: unknown) => unknown) => work(mocks.ownerTx)) }));
vi.mock("@/lib/db/pool", () => ({ getPool: () => ({ query: vi.fn(async () => { throw new Error("owner pool must not be used in this test"); }) }) }));

import {
  createCommPlatformIntentProducer, commPlatformIntentProducer, handoffForIntent, invitationEmailAvailable, invitationProducer,
  mfaNoticeKey, MFA_NOTICE_TTL_MS, notifyMfaChangeThroughIntent, passwordResetMayRun, platformAuthEmailRoute,
} from "@/lib/server/comm-platform-producer";
import { disabledPlatformProducer, registerPlatformIntentProducer, type PlatformEmailRequest } from "@/lib/server/platform-email-dispatch";
import { renderPlatformTemplate } from "@/lib/server/platform-email-templates";
import type { Queryable } from "@/lib/db/query";

const LINK_TOKEN = "a".repeat(64);
const RECIPIENT = "ravi@example.test";

function request(over: Partial<PlatformEmailRequest> = {}): PlatformEmailRequest {
  return {
    purpose: "AUTH_INVITE", subjectUserId: "user-1", subjectTenantId: "tenant-1", recipient: RECIPIENT,
    rendered: renderPlatformTemplate("auth.invite", { name: "Ravi", link: `https://app.unnatify.test/accept-invitation#token=${LINK_TOKEN}`, workspaceName: "Acme", inviterName: "Priya", expiresInHours: 72 }),
    expiresAt: new Date(Date.now() + 72 * 3600_000), idempotencyKey: "invite:token-1", ...over,
  };
}
const intent = (over: Record<string, unknown> = {}) => ({ id: "intent-1", route: "SES", status: "QUEUED", duplicate: false, smtp: null, ...over }) as never;
const smtpIntent = (over: Record<string, unknown> = {}) => intent({ route: "SMTP", smtp: { subject: "Subject", html: "<p>body</p>", text: "body" }, ...over });

function client(sees: boolean): Queryable & { queries: Array<{ sql: string; params: unknown[] }> } {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  return {
    queries,
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes("pg_catalog.pg_roles")) return { rows: [{ sees }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }),
  } as unknown as Queryable & { queries: Array<{ sql: string; params: unknown[] }> };
}

let logs: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_URL", "https://app.unnatify.test");
  mocks.isSystemEmailConfigured.mockReturnValue(true);
  mocks.markPlatformIntentSmtpResult.mockResolvedValue(true);
  mocks.sendSystemEmail.mockResolvedValue(undefined);
  logs = [];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ")); });
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  registerPlatformIntentProducer(null);
});

describe("handoffForIntent (intent result -> WP-10 handoff)", () => {
  it("SES route: QUEUED before commit, afterCommit sends nothing", async () => {
    const handoff = handoffForIntent(intent(), request());
    expect(handoff).toMatchObject({ route: "INTENT", initialStatus: "QUEUED" });
    expect(await handoff.afterCommit()).toEqual({ status: "QUEUED" });
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
    expect(mocks.markPlatformIntentSmtpResult).not.toHaveBeenCalled();
  });

  it("new SMTP-routed intent: decided after commit, exactly one SMTP send even if afterCommit runs twice, then the result is recorded", async () => {
    const handoff = handoffForIntent(smtpIntent(), request());
    expect(handoff.initialStatus).toBeNull();
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled(); // nothing before the commit
    const [first, second] = await Promise.all([handoff.afterCommit(), handoff.afterCommit()]);
    expect(first).toEqual({ status: "SENT" });
    expect(second).toEqual({ status: "SENT" });
    expect(mocks.sendSystemEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendSystemEmail).toHaveBeenCalledWith(expect.objectContaining({ to: RECIPIENT, subject: "Subject", text: "body", html: "<p>body</p>" }));
    expect(mocks.markPlatformIntentSmtpResult).toHaveBeenCalledTimes(1);
    expect(mocks.markPlatformIntentSmtpResult).toHaveBeenCalledWith("intent-1", true, undefined, undefined);
  });

  it("SMTP failure: FAILED, recorded once, never retried or handed to another route; the log has no address or content", async () => {
    mocks.sendSystemEmail.mockRejectedValueOnce(new Error(`550 mailbox ${RECIPIENT} unavailable`));
    const handoff = handoffForIntent(smtpIntent(), request());
    expect(await handoff.afterCommit()).toEqual({ status: "FAILED", errorCode: "SMTP_SEND_FAILED" });
    expect(await handoff.afterCommit()).toEqual({ status: "FAILED", errorCode: "SMTP_SEND_FAILED" });
    expect(mocks.sendSystemEmail).toHaveBeenCalledTimes(1);
    expect(mocks.markPlatformIntentSmtpResult).toHaveBeenCalledWith("intent-1", false, undefined, "SMTP_SEND_FAILED");
    const joined = logs.join("\n");
    expect(joined).toContain("PLATFORM_INTENT_SMTP_FAILED");
    expect(joined).not.toContain(RECIPIENT);
    expect(joined).not.toContain("body");
  });

  it("G-3 SMTP-routed intent with no SMTP account: recorded FAILED with SYSTEM_EMAIL_NOT_CONFIGURED, no send, no fallback", async () => {
    mocks.isSystemEmailConfigured.mockReturnValue(false);
    const handoff = handoffForIntent(smtpIntent(), request());
    expect(await handoff.afterCommit()).toEqual({ status: "FAILED", errorCode: "SYSTEM_EMAIL_NOT_CONFIGURED" });
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
    expect(mocks.markPlatformIntentSmtpResult).toHaveBeenCalledWith("intent-1", false, undefined, "SYSTEM_EMAIL_NOT_CONFIGURED");
  });

  it("G-3 SES-routed intent with no SMTP account: QUEUED, the SMTP setting is never consulted", async () => {
    mocks.isSystemEmailConfigured.mockReturnValue(false);
    const handoff = handoffForIntent(intent(), request());
    expect(handoff.initialStatus).toBe("QUEUED");
    expect(await handoff.afterCommit()).toEqual({ status: "QUEUED" });
    expect(mocks.isSystemEmailConfigured).not.toHaveBeenCalled();
    expect(mocks.markPlatformIntentSmtpResult).not.toHaveBeenCalled();
  });

  it("a failure to record the SMTP result keeps the send's outcome and never sends again", async () => {
    mocks.markPlatformIntentSmtpResult.mockRejectedValueOnce(new Error("db down"));
    const handoff = handoffForIntent(smtpIntent(), request());
    expect(await handoff.afterCommit()).toEqual({ status: "SENT" });
    expect(mocks.sendSystemEmail).toHaveBeenCalledTimes(1);
    expect(logs.join("\n")).toContain("PLATFORM_INTENT_SMTP_RESULT_NOT_RECORDED");
  });

  it("suppressed recipient: NOT_SENT with errorCode SUPPRESSED, on either route, and nothing is sent", async () => {
    for (const route of ["SES", "SMTP"]) {
      const handoff = handoffForIntent(intent({ route, status: "SUPPRESSED" }), request());
      expect(handoff.initialStatus).toBe("NOT_SENT");
      expect(await handoff.afterCommit()).toEqual({ status: "NOT_SENT", errorCode: "SUPPRESSED" });
    }
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
  });

  it("duplicate key: reports the stored state and never sends a second time", async () => {
    const cases: Array<[string, string]> = [["QUEUED", "QUEUED"], ["SENDING", "QUEUED"], ["UNKNOWN_ACCEPTANCE", "QUEUED"], ["SENT", "SENT"], ["FAILED", "FAILED"], ["SUPPRESSED", "NOT_SENT"], ["CANCELLED", "NOT_SENT"], ["EXPIRED", "NOT_SENT"]];
    for (const [stored, expected] of cases) {
      for (const route of ["SES", "SMTP"]) {
        const handoff = handoffForIntent(intent({ route, status: stored, duplicate: true }), request());
        expect(handoff.initialStatus).toBe(expected);
        expect((await handoff.afterCommit()).status).toBe(expected);
      }
    }
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
    expect(mocks.markPlatformIntentSmtpResult).not.toHaveBeenCalled();
  });
});

describe("enqueue", () => {
  it("passes the rendered template id/version, the token expiry for AUTH_*, and does no network I/O", async () => {
    mocks.createPlatformMessageIntent.mockResolvedValueOnce(intent());
    const tx = client(true);
    const req = request();
    const handoff = await commPlatformIntentProducer.enqueue(tx, req);
    expect(handoff.initialStatus).toBe("QUEUED");
    const [input, passedClient, now, options] = mocks.createPlatformMessageIntent.mock.calls[0];
    expect(passedClient).toBe(tx);
    expect(now).toBeUndefined();
    expect(options).toEqual({ platformReader: undefined });
    expect(input).toMatchObject({
      purpose: "AUTH_INVITE", subjectUserId: "user-1", subjectTenantId: "tenant-1", recipient: RECIPIENT,
      templateId: "auth.invite", templateVersion: 1, expiresAt: req.expiresAt, tokenExpiresAt: req.expiresAt, idempotencyKey: "invite:token-1",
    });
    expect(input.rendered).toEqual({ subject: req.rendered.subject, html: req.rendered.html, text: req.rendered.text });
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
  });

  it("SYSTEM notices carry no token expiry", async () => {
    mocks.createPlatformMessageIntent.mockResolvedValueOnce(intent());
    const rendered = renderPlatformTemplate("system.mfa_change", { name: "Ravi", change: "ENABLED" });
    await commPlatformIntentProducer.enqueue(client(true), request({ purpose: "SYSTEM_SECURITY_NOTICE", rendered, expiresAt: new Date(Date.now() + 3600_000), idempotencyKey: "mfa:user-1:ENABLED:1" }));
    expect(mocks.createPlatformMessageIntent.mock.calls[0][0]).toMatchObject({ purpose: "SYSTEM_SECURITY_NOTICE", templateId: "system.mfa_change", tokenExpiresAt: null });
  });

  it("a restricted caller (cannot see platform rows) gets the owner reader for lookups; the write stays on its client", async () => {
    mocks.createPlatformMessageIntent.mockResolvedValueOnce(intent());
    const ownerReader = { query: vi.fn() };
    const tx = client(false);
    await createCommPlatformIntentProducer({ ownerReader }).enqueue(tx, request());
    const [, passedClient, , options] = mocks.createPlatformMessageIntent.mock.calls[0];
    expect(passedClient).toBe(tx);
    expect(options.platformReader).toBe(ownerReader);
  });

  it("an intent error propagates (the caller's transaction rolls back); nothing is sent by any route", async () => {
    mocks.createPlatformMessageIntent.mockRejectedValueOnce(new Error("IDEMPOTENCY_KEY_REUSED"));
    await expect(commPlatformIntentProducer.enqueue(client(true), request())).rejects.toThrow("IDEMPOTENCY_KEY_REUSED");
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
  });
});

describe("cancel", () => {
  it("one statement: QUEUED only -> CANCELLED with the sealed payload cleared; SENDING and terminal rows are not matched", async () => {
    const tx = client(true);
    await commPlatformIntentProducer.cancel(tx, "invite:token-1");
    expect(tx.queries).toHaveLength(1);
    const { sql, params } = tx.queries[0];
    expect(sql).toMatch(/^\s*update "PlatformMessageIntent"/);
    expect(sql).toContain(`status = 'CANCELLED'`);
    expect(sql).toContain(`"sealedPayload" = null`);
    expect(sql).toMatch(/where "idempotencyKey" = \$1 and status = 'QUEUED'\s*$/);
    expect(sql).not.toContain("SENDING");
    expect(params).toEqual(["invite:token-1"]);
  });

  it("is safe for malformed keys (no query) and for unknown keys (no row matched, no error)", async () => {
    const tx = client(true);
    for (const key of ["", "short", "x".repeat(201), "invite:token 1", "invite:token-1;drop"]) await commPlatformIntentProducer.cancel(tx, key);
    expect(tx.queries).toHaveLength(0);
    await expect(commPlatformIntentProducer.cancel(tx, "invite:never-queued")).resolves.toBeUndefined();
  });
});

describe("registration and settings", () => {
  it("PLATFORM_INVITATION_EMAIL=intent registers the WP-5 producer lazily; other modes do not", () => {
    vi.stubEnv("PLATFORM_INVITATION_EMAIL", "off");
    expect(invitationProducer()).toBe(disabledPlatformProducer);
    expect(invitationEmailAvailable()).toBe(false);
    vi.stubEnv("PLATFORM_INVITATION_EMAIL", "intent");
    expect(invitationProducer()).toBe(commPlatformIntentProducer);
    expect(invitationEmailAvailable()).toBe(true);
  });

  it("G-3 forgot-password gating: smtp mode needs the SMTP account; intent mode always runs", () => {
    mocks.isSystemEmailConfigured.mockReturnValue(false);
    expect(passwordResetMayRun()).toBe(false);
    vi.stubEnv("PLATFORM_AUTH_EMAIL_ROUTE", "intent");
    expect(passwordResetMayRun()).toBe(true);
    mocks.isSystemEmailConfigured.mockReturnValue(true);
    vi.stubEnv("PLATFORM_AUTH_EMAIL_ROUTE", "smtp");
    expect(passwordResetMayRun()).toBe(true);
  });

  it("PLATFORM_AUTH_EMAIL_ROUTE defaults to smtp (today's path); only 'intent' switches", () => {
    expect(platformAuthEmailRoute()).toBe("smtp");
    for (const [value, expected] of [["smtp", "smtp"], ["intent", "intent"], [" INTENT ", "intent"], ["ses", "smtp"], ["on", "smtp"]]) {
      vi.stubEnv("PLATFORM_AUTH_EMAIL_ROUTE", value);
      expect(platformAuthEmailRoute()).toBe(expected);
    }
  });

  it("MFA notice key and expiry are stable within a minute and live at most 24 hours", () => {
    const base = Date.UTC(2026, 11, 13, 10, 15, 0);
    const a = mfaNoticeKey("user-1", "ENABLED", base + 1_000);
    const b = mfaNoticeKey("user-1", "ENABLED", base + 59_000);
    const c = mfaNoticeKey("user-1", "ENABLED", base + 61_000);
    expect(a).toEqual(b);
    expect(c.idempotencyKey).not.toBe(a.idempotencyKey);
    expect(mfaNoticeKey("user-1", "DISABLED", base).idempotencyKey).not.toBe(a.idempotencyKey);
    expect(a.idempotencyKey).toMatch(/^mfa:user-1:ENABLED:\d+$/);
    expect(a.expiresAt.getTime()).toBe(base + MFA_NOTICE_TTL_MS);
    expect(a.expiresAt.getTime() - (base + 59_000)).toBeLessThanOrEqual(MFA_NOTICE_TTL_MS);
  });

  it("notifyMfaChangeThroughIntent: one SYSTEM intent in an owner transaction; a missing user sends nothing", async () => {
    const enqueue = vi.fn(async () => ({ route: "INTENT" as const, initialStatus: "QUEUED" as const, afterCommit: async () => ({ status: "QUEUED" as const }) }));
    const producer = { name: "recording", enqueue, cancel: vi.fn() };
    mocks.ownerTx.query.mockResolvedValueOnce({ rows: [{ id: "user-1", tenantId: null, email: " Admin@Platform.test ", name: "Admin" }] });
    expect(await notifyMfaChangeThroughIntent("user-1", "DISABLED", producer)).toEqual({ status: "QUEUED" });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [, req] = enqueue.mock.calls[0] as unknown as [unknown, PlatformEmailRequest];
    expect(req).toMatchObject({ purpose: "SYSTEM_SECURITY_NOTICE", subjectUserId: "user-1", subjectTenantId: null, recipient: "admin@platform.test" });
    expect(req.rendered.templateId).toBe("system.mfa_change");
    expect(req.idempotencyKey).toMatch(/^mfa:user-1:DISABLED:\d+$/);
    mocks.ownerTx.query.mockResolvedValueOnce({ rows: [] });
    expect(await notifyMfaChangeThroughIntent("gone", "DISABLED", producer)).toBeNull();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(mocks.sendSystemEmail).not.toHaveBeenCalled();
  });
});
