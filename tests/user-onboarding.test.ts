import { createHash } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Communications P1 WP-10 (LEDGER Q6): invitation tokens are hashed, single-use, 72-hour, a resend
// ends the previous link, a revoke ends every unused link, and the raw token never appears in a
// reply, an audit row, a database parameter other than through its hash, or a log line. Sending
// goes through the injectable platform producer and is off by default. The same behaviour on real
// PostgreSQL 16 is in scripts/wp10-auth-native-check.ts.
const state = vi.hoisted(() => ({
  queries: [] as Array<{ sql: string; params: unknown[] }>,
  committed: [] as string[],
  answers: [] as Array<{ match: RegExp; rows: unknown[] }>,
  createUser: vi.fn(),
  audit: vi.fn(async () => undefined),
  rate: vi.fn(async () => ({ allowed: true, remaining: 1, resetSeconds: 60 })),
  sendSystemEmail: vi.fn(async () => undefined),
  isSystemEmailConfigured: vi.fn(() => true),
}));

function fakeTx() {
  return {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      state.queries.push({ sql, params });
      const answer = state.answers.find((entry) => entry.match.test(sql));
      return { rows: answer ? answer.rows : [] };
    }),
  };
}

vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_context: unknown, work: (tx: unknown) => unknown) => {
    const result = await work(fakeTx());
    state.committed.push("commit");
    return result;
  }),
}));
vi.mock("@/lib/server/admin", () => ({ createTenantScopedUser: state.createUser }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: state.audit }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: state.rate }));
vi.mock("@/lib/server/system-email", () => ({ sendSystemEmail: state.sendSystemEmail, isSystemEmailConfigured: state.isSystemEmailConfigured }));
vi.mock("@/lib/server/usage-limits", () => ({ evaluateSeatUsageThresholds: vi.fn(async () => undefined), UsageLimitError: class extends Error {} }));

import { createUserWithInvitation, createUserWithTemporaryPassword, INVITATION_HOURS, invitationStatusOf, resendInvitation, revokeInvitation } from "@/lib/server/user-onboarding";
import {
  disabledPlatformProducer, invitationEmailAvailable, invitationProducer, registerPlatformIntentProducer, smtpPlatformProducer,
  type PlatformEmailRequest, type PlatformIntentProducer,
} from "@/lib/server/platform-email-dispatch";

const admin = { id: "admin-1", tenantId: "tenant-1", roleId: "role-admin", name: "Priya Admin", tenantName: "Acme College" };
const input = { name: "Ravi Kumar", email: "Ravi@Example.test", roleId: "role-1" };

function recordingProducer(route: "INTENT" | "SMTP" = "INTENT") {
  const requests: PlatformEmailRequest[] = [];
  const cancelled: string[] = [];
  const producer: PlatformIntentProducer = {
    name: "recording",
    async enqueue(_client, request) {
      requests.push(request);
      return { route, initialStatus: route === "INTENT" ? "QUEUED" : null, afterCommit: async () => ({ status: route === "INTENT" ? "QUEUED" : "SENT" }) };
    },
    async cancel(_client, key) { cancelled.push(key); },
  };
  return { producer, requests, cancelled };
}

function tokenFrom(request: PlatformEmailRequest) {
  const match = request.rendered.text.match(/#token=([a-f0-9]{64})/);
  if (!match) throw new Error("no token in the rendered email");
  return match[1];
}

let logs: string[] = [];
beforeEach(() => {
  state.queries = [];
  state.committed = [];
  state.answers = [];
  vi.clearAllMocks();
  vi.stubEnv("APP_URL", "https://app.unnatify.test");
  state.createUser.mockImplementation(async (_tenant: string, user: { email: string; name: string }) => ({ id: "new-user", email: user.email.toLowerCase(), name: user.name }));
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

describe("createUserWithInvitation", () => {
  it("stores only the SHA-256 of a 32-byte token, valid 72 hours, and never returns or logs the token", async () => {
    const { producer, requests } = recordingProducer();
    const before = Date.now();
    const result = await createUserWithInvitation(admin, input, { producer });

    expect(requests).toHaveLength(1);
    const token = tokenFrom(requests[0]);
    const insert = state.queries.find((q) => q.sql.includes('insert into "PasswordResetToken"'))!;
    expect(insert.sql).toContain("'INVITE'");
    expect(insert.params[3]).toBe(createHash("sha256").update(token).digest("hex"));
    // The raw token is in no database parameter, the reply, an audit row or a log line.
    expect(JSON.stringify(state.queries)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(state.audit.mock.calls)).not.toContain(token);
    expect(logs.join("\n")).not.toContain(token);
    const expires = new Date(String(insert.params[4])).getTime();
    expect(expires - before).toBeGreaterThanOrEqual(INVITATION_HOURS * 3600_000 - 1000);
    expect(expires - before).toBeLessThanOrEqual(INVITATION_HOURS * 3600_000 + 5000);

    expect(requests[0]).toMatchObject({ purpose: "AUTH_INVITE", recipient: "ravi@example.test", subjectUserId: "new-user", subjectTenantId: "tenant-1", idempotencyKey: `invite:${result.invitation.id}` });
    expect(requests[0].rendered).toMatchObject({ templateId: "auth.invite", templateVersion: 1 });
    expect(result.invitation).toMatchObject({ status: "PENDING", delivery: "QUEUED" });
    // The user is created without a password anyone knows, and is not flagged for a forced change.
    const [, created] = state.createUser.mock.calls[0];
    expect(created.mustChangePassword).toBeUndefined();
    expect(created.password).toMatch(/^[a-f0-9]{64}$/);
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({ id: "admin-1" }), "USER_INVITATION_CREATED", "USER", "new-user", null, null, expect.objectContaining({ invitationId: result.invitation.id, route: "INTENT" }), expect.anything());
  });

  it("with sending off (the default), the invitation is stored as NOT_SENT and nothing is sent", async () => {
    expect(invitationProducer()).toBe(disabledPlatformProducer);
    expect(invitationEmailAvailable()).toBe(false);
    const result = await createUserWithInvitation(admin, input);
    expect(result.invitation.delivery).toBe("NOT_SENT");
    expect(state.queries.some((q) => q.sql.includes('set "deliveryStatus"') && q.params[0] === "NOT_SENT")).toBe(true);
    expect(state.sendSystemEmail).not.toHaveBeenCalled();
  });

  it("the SMTP route sends exactly once, after the commit, and records SENT", async () => {
    const order: string[] = [];
    state.sendSystemEmail.mockImplementation(async () => { order.push(`send after ${state.committed.length} commit(s)`); });
    vi.stubEnv("SYSTEM_EMAIL_REPLY_TO", "support@unnatify.com");
    const result = await createUserWithInvitation(admin, input, { producer: smtpPlatformProducer });
    expect(state.sendSystemEmail).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["send after 1 commit(s)"]);
    expect(state.sendSystemEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "ravi@example.test", replyTo: "support@unnatify.com", subject: "You're invited to join Acme College on Unnatify" }));
    expect(result.invitation.delivery).toBe("SENT");
    expect(state.queries.some((q) => q.sql.includes('set "deliveryStatus"') && q.params[0] === "SENT")).toBe(true);
  });

  it("an SMTP failure is recorded as FAILED, logged without the link, and not retried elsewhere", async () => {
    state.sendSystemEmail.mockRejectedValueOnce(new Error("smtp down"));
    const result = await createUserWithInvitation(admin, input, { producer: smtpPlatformProducer });
    expect(result.invitation.delivery).toBe("FAILED");
    expect(state.sendSystemEmail).toHaveBeenCalledTimes(1);
    expect(logs.join("\n")).toContain("PLATFORM_EMAIL_SMTP_FAILED");
    expect(logs.join("\n")).not.toMatch(/token=|accept-invitation/);
  });

  it("is rate limited per admin and per invited address", async () => {
    state.rate.mockResolvedValueOnce({ allowed: true, remaining: 0, resetSeconds: 60 }).mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 60 });
    await expect(createUserWithInvitation(admin, input, { producer: recordingProducer().producer })).rejects.toThrow("INVITATION_RATE_LIMITED");
    expect(state.createUser).not.toHaveBeenCalled();
  });
});

describe("resendInvitation", () => {
  it("ends the previous link (SUPERSEDED), cancels its queued email, then issues a new one", async () => {
    const { producer, requests, cancelled } = recordingProducer();
    state.answers = [
      { match: /from "User" where id = \$1 and "tenantId" = \$2 for update/, rows: [{ id: "u-1", email: "ravi@example.test", name: "Ravi", status: "ACTIVE", deletedAt: null }] },
      { match: /select "usedAt", "invalidatedReason"/, rows: [{ usedAt: null, invalidatedReason: null }] },
      { match: /"invalidatedReason" = \$1, "invalidatedBy" = \$2/, rows: [{ id: "old-invite" }] },
    ];
    const result = await resendInvitation(admin, "u-1", { producer });
    const endIndex = state.queries.findIndex((q) => q.sql.includes('"invalidatedReason" = $1'));
    const insertIndex = state.queries.findIndex((q) => q.sql.includes('insert into "PasswordResetToken"'));
    expect(endIndex).toBeGreaterThan(-1);
    expect(endIndex).toBeLessThan(insertIndex);
    expect(state.queries[endIndex].params.slice(0, 4)).toEqual(["SUPERSEDED", "admin-1", "u-1", "tenant-1"]);
    expect(state.queries[endIndex].sql).toContain('"usedAt" = clock_timestamp()');
    expect(cancelled).toEqual(["invite:old-invite"]);
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({ status: "PENDING", delivery: "QUEUED" });
    expect(state.audit).toHaveBeenCalledWith(expect.anything(), "USER_INVITATION_RESENT", "USER", "u-1", null, null, expect.objectContaining({ previousInvitationIds: ["old-invite"] }), expect.anything());
  });

  it("refuses a user who already set a password, a user never invited, and an inactive user", async () => {
    const lock = { match: /for update/, rows: [{ id: "u-1", email: "a@b.test", name: null, status: "ACTIVE", deletedAt: null }] };
    state.answers = [lock, { match: /select "usedAt", "invalidatedReason"/, rows: [{ usedAt: "2026-12-01", invalidatedReason: null }] }];
    await expect(resendInvitation(admin, "u-1", { producer: recordingProducer().producer })).rejects.toThrow("INVITATION_ALREADY_ACCEPTED");
    state.answers = [lock, { match: /select "usedAt", "invalidatedReason"/, rows: [] }];
    await expect(resendInvitation(admin, "u-1", { producer: recordingProducer().producer })).rejects.toThrow("INVITATION_NOT_FOUND");
    state.answers = [{ match: /for update/, rows: [{ ...lock.rows[0], status: "INACTIVE" }] }];
    await expect(resendInvitation(admin, "u-1", { producer: recordingProducer().producer })).rejects.toThrow("INVITATION_USER_INACTIVE");
    state.answers = [];
    await expect(resendInvitation(admin, "u-other-tenant", { producer: recordingProducer().producer })).rejects.toThrow("USER_NOT_FOUND");
  });
});

describe("revokeInvitation", () => {
  it("marks every unused invitation REVOKED and cancels queued emails", async () => {
    const { producer, cancelled } = recordingProducer();
    state.answers = [
      { match: /for update/, rows: [{ id: "u-1", email: "a@b.test", name: null, status: "ACTIVE", deletedAt: null }] },
      { match: /"invalidatedReason" = \$1/, rows: [{ id: "inv-1" }] },
    ];
    await expect(revokeInvitation(admin, "u-1", { producer })).resolves.toEqual({ revoked: 1 });
    expect(state.queries.find((q) => q.sql.includes('"invalidatedReason" = $1'))!.params[0]).toBe("REVOKED");
    expect(cancelled).toEqual(["invite:inv-1"]);
    expect(state.audit).toHaveBeenCalledWith(expect.anything(), "USER_INVITATION_REVOKED", "USER", "u-1", null, null, { invitationIds: ["inv-1"] }, expect.anything());
  });

  it("refuses when there is nothing open to revoke", async () => {
    state.answers = [{ match: /for update/, rows: [{ id: "u-1", email: "a@b.test", name: null, status: "ACTIVE", deletedAt: null }] }];
    await expect(revokeInvitation(admin, "u-1", { producer: recordingProducer().producer })).rejects.toThrow("INVITATION_NOT_PENDING");
  });
});

describe("temporary password (owner decision 2)", () => {
  it("creates the user flagged mustChangePassword and audits it in the same transaction, without the password", async () => {
    await createUserWithTemporaryPassword(admin, { ...input, password: "Temp-Pass-2026!" });
    const [tenant, created, actor, unit] = state.createUser.mock.calls[0];
    expect(tenant).toBe("tenant-1");
    expect(created).toMatchObject({ mustChangePassword: true, password: "Temp-Pass-2026!" });
    expect(actor).toMatchObject({ id: "admin-1", tenantId: "tenant-1" });
    const auditCall = state.audit.mock.calls[0] as unknown[];
    expect(auditCall[1]).toBe("USER_TEMPORARY_PASSWORD_SET");
    expect(auditCall[7]).toBe((unit as { tx: unknown }).tx);
    expect(JSON.stringify(state.audit.mock.calls)).not.toContain("Temp-Pass-2026!");
  });
});

describe("status and flag", () => {
  it("derives the status from the stored row", () => {
    const future = new Date(Date.now() + 1000).toISOString();
    const past = new Date(Date.now() - 1000).toISOString();
    expect(invitationStatusOf({ expiresAt: future, usedAt: null, invalidatedReason: null })).toBe("PENDING");
    expect(invitationStatusOf({ expiresAt: past, usedAt: null, invalidatedReason: null })).toBe("EXPIRED");
    expect(invitationStatusOf({ expiresAt: future, usedAt: past, invalidatedReason: null })).toBe("ACCEPTED");
    expect(invitationStatusOf({ expiresAt: future, usedAt: past, invalidatedReason: "REVOKED" })).toBe("REVOKED");
    expect(invitationStatusOf({ expiresAt: future, usedAt: past, invalidatedReason: "SUPERSEDED" })).toBe("SUPERSEDED");
  });

  it("PLATFORM_INVITATION_EMAIL picks the producer; intent without a registered producer stays off", () => {
    vi.stubEnv("PLATFORM_INVITATION_EMAIL", "smtp");
    expect(invitationProducer()).toBe(smtpPlatformProducer);
    state.isSystemEmailConfigured.mockReturnValueOnce(false);
    expect(invitationProducer()).toBe(disabledPlatformProducer);
    vi.stubEnv("PLATFORM_INVITATION_EMAIL", "intent");
    expect(invitationProducer()).toBe(disabledPlatformProducer);
    const { producer } = recordingProducer();
    registerPlatformIntentProducer(producer);
    expect(invitationProducer()).toBe(producer);
    vi.stubEnv("PLATFORM_INVITATION_EMAIL", "yes please");
    expect(invitationProducer()).toBe(disabledPlatformProducer);
  });
});
