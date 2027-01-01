import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), peekRateLimit: vi.fn(), policy: vi.fn(), writeAuditRow: vi.fn(async (..._args: unknown[]) => "audit-1"), logEvent: vi.fn() }));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: mocks.writeAuditRow }));
vi.mock("@/lib/server/logger", () => ({ logEvent: mocks.logEvent }));
vi.mock("@/lib/db/query", () => ({ query: mocks.query }));
vi.mock("@/lib/server/date-format", () => ({ getTenantTimeZone: vi.fn().mockResolvedValue("Asia/Kolkata") }));
vi.mock("@/lib/server/rate-limit", () => ({ peekRateLimit: mocks.peekRateLimit }));
vi.mock("@/lib/server/security-policy", () => ({ getEffectiveSecurityPolicy: mocks.policy }));

import { describeExportFilters, fieldWords } from "@/lib/export-filter-words";
import {
  ACTIVITY_COUNT_LIMIT, ACTIVITY_MAX_DAYS, DIRECT_DOWNLOADS, EXPORT_MODULE_OPTIONS, FAILED_SIGN_IN_ACTIONS, FAILED_VIEW_ACTIONS, SIGN_IN_CHANGE_ACTIONS, activityPaging, activityRange, countLockouts,
  exportModuleFilter, exportModuleKey, exportModuleLabel, lockoutMoments, lockoutSourceNote, mergeLockouts, signInAuditMatch, signInIncludesSessions, signInKind, signInReasonKey, signInReasonLabel, signInReasonOptions, tallyLockouts,
} from "@/lib/security-activity";
import { recordDirectDownload } from "@/lib/server/download-audit";
import { exportCountSql, exportDownloadsSql, exportListSql, exportSummarySql, getExportSummary, listExportActivity } from "@/lib/server/export-activity";
import {
  LOCKOUT_SCAN_LIMIT, getSignInSummary, listSignInActivity, lockoutFailuresSql, lockoutsSavedSinceSql, savedLockoutsSql, signInCountSql, signInDaysSql, signInListSql, signInTopSql, signedInCountSql,
} from "@/lib/server/sign-in-activity";

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { titleForPath } from "@/lib/page-titles";
import { SETTINGS_PAGES } from "@/lib/settings-pages";

const DAY = 86_400_000;
const NOW = new Date("2026-12-25T10:00:00.000Z");
const RANGE = { from: "2026-11-25T18:30:00.000Z", before: "2026-12-25T18:30:00.000Z" };
const PAGE = { pageSize: 25, offset: 0 };
const count = (text: string, part: string) => text.split(part).length - 1;
const admin = { id: "admin-1", tenantId: "tenant-a", isTenantAdmin: true };

describe("the date range", () => {
  it("is the last 30 days when nothing is asked for", () => {
    expect(activityRange({}, NOW)).toEqual({ from: new Date(NOW.getTime() - 30 * DAY).toISOString(), before: NOW.toISOString() });
  });
  it("keeps what is asked for", () => {
    expect(activityRange(RANGE, NOW)).toEqual(RANGE);
  });
  it("falls back when the dates are wrong or the wrong way round", () => {
    expect(activityRange({ from: "yesterday-ish", before: "nonsense" }, NOW).before).toBe(NOW.toISOString());
    const swapped = activityRange({ from: RANGE.before, before: RANGE.from }, NOW);
    expect(swapped).toEqual({ from: new Date(Date.parse(RANGE.from) - 30 * DAY).toISOString(), before: RANGE.from });
  });
  it("never looks at more than the longest range, keeping the newest part", () => {
    const long = activityRange({ from: "2020-01-01T00:00:00.000Z", before: RANGE.before }, NOW);
    expect(Date.parse(long.before) - Date.parse(long.from)).toBe(ACTIVITY_MAX_DAYS * DAY);
    expect(long.before).toBe(RANGE.before);
  });
  it("pages within the counted part of the list", () => {
    expect(activityPaging({})).toEqual({ page: 1, pageSize: 25, offset: 0 });
    expect(activityPaging({ page: "3", pageSize: "50" })).toEqual({ page: 3, pageSize: 50, offset: 100 });
    expect(activityPaging({ page: -4, pageSize: 100000 })).toEqual({ page: 1, pageSize: 100, offset: 0 });
    expect(activityPaging({ page: 999_999, pageSize: 100 }).page).toBe(ACTIVITY_COUNT_LIMIT / 100);
  });
});

describe("what happened at a sign-in", () => {
  it("names each recorded step, and keeps an unknown failed step as a failed sign-in", () => {
    expect(signInReasonKey("LOGIN_FAILED", "password_compare")).toBe("wrong_password");
    expect(signInReasonKey("LOGIN_FAILED", "network_not_allowed")).toBe("network");
    expect(signInReasonKey("LOGIN_FAILED", "something_new")).toBe("other_failed");
    expect(signInReasonKey("NETWORK_NOT_ALLOWED", "request")).toBe("session_network");
    expect(signInReasonKey("MFA_VERIFICATION_FAILED", null)).toBe("wrong_code");
    expect(signInReasonKey("PASSWORD_RESET_REQUESTED")).toBe("reset_asked");
    expect(signInReasonKey("SIGNED_IN")).toBe("signed_in");
    expect([signInKind("wrong_password"), signInKind("other_failed"), signInKind("signed_in"), signInKind("reset_done")]).toEqual(["failed", "failed", "signed_in", "changes"]);
    expect(signInReasonLabel("signed_in", { newAddress: true })).toBe("Signed in from a new address");
    expect(signInReasonLabel("other_failed")).toBe("Sign-in failed");
    expect(signInReasonLabel("wrong_password")).toBe("Wrong password");
  });
  it("no label shows a stored code", () => {
    for (const view of ["failed", "changes", "all"] as const) for (const option of signInReasonOptions(view)) expect(option.label).not.toMatch(/[A-Z]{2,}_|_/);
  });
  it("matches whole actions for a view and one step for a reason", () => {
    expect(signInAuditMatch("failed")).toEqual({ actions: FAILED_VIEW_ACTIONS, stage: null });
    expect(signInAuditMatch("failed", "wrong_password")).toEqual({ actions: ["LOGIN_FAILED"], stage: "password_compare" });
    expect(signInAuditMatch("changes")?.actions).toEqual(SIGN_IN_CHANGE_ACTIONS);
    expect(signInAuditMatch("signed_in")).toBeNull();
    // A reason from another view finds nothing instead of widening the list.
    expect(signInAuditMatch("failed", "reset_done")).toBeNull();
    expect(signInAuditMatch("all", "reset_done")).toEqual({ actions: ["PASSWORD_RESET_COMPLETED"], stage: null });
    expect(signInAuditMatch("all")?.actions).toEqual([...FAILED_VIEW_ACTIONS, ...SIGN_IN_CHANGE_ACTIONS]);
    expect([signInIncludesSessions("signed_in"), signInIncludesSessions("all"), signInIncludesSessions("failed"), signInIncludesSessions("all", "wrong_password")]).toEqual([true, true, false, false]);
  });
});

// Owner decision 10 (25 Dec 2026): a lockout is saved as its own audit line.
describe("a saved lockout", () => {
  it("is listed with the failed sign-ins, in words, but is not one more failed sign-in", () => {
    expect(signInReasonKey("ACCOUNT_LOCKED")).toBe("locked");
    expect(signInReasonKey("ACCOUNT_LOCKED", null)).toBe("locked");
    expect([signInKind("locked"), signInReasonLabel("locked")]).toEqual(["failed", "Account locked: too many wrong passwords"]);
    expect(FAILED_VIEW_ACTIONS).toContain("ACCOUNT_LOCKED");
    expect(FAILED_SIGN_IN_ACTIONS).not.toContain("ACCOUNT_LOCKED");
    expect(FAILED_VIEW_ACTIONS.filter((action) => action !== "ACCOUNT_LOCKED")).toEqual(FAILED_SIGN_IN_ACTIONS);
    expect(signInReasonOptions("failed").map((option) => option.value)).toContain("locked");
    expect(signInAuditMatch("failed", "locked")).toEqual({ actions: ["ACCOUNT_LOCKED"], stage: null });
  });
  it("is counted from its own line, and worked out only where there is none", () => {
    const at = (minutes: number, seconds = 0) => new Date(Date.parse("2026-12-01T00:00:00Z") + minutes * 60_000 + seconds * 1000).toISOString();
    // u1: three failures and the saved line that followed the third; u2: three failures from before lockouts were saved.
    const workedOut = lockoutMoments([...[0, 1, 2].map((minute) => ({ userId: "u1", at: at(minute) })), ...[5, 6, 7].map((minute) => ({ userId: "u2", at: at(minute) }))], 3, 30);
    expect(workedOut).toEqual([{ userId: "u1", at: at(2) }, { userId: "u2", at: at(7) }]);
    const merged = mergeLockouts([{ userId: "u1", at: at(2, 1) }], workedOut);
    expect(merged).toEqual([{ userId: "u1", at: at(2, 1) }, { userId: "u2", at: at(7) }]);
    const tally = tallyLockouts(merged);
    expect([tally.total, tally.byUser.get("u1"), tally.byUser.get("u2")]).toEqual([2, { count: 1, last: at(2, 1) }, { count: 1, last: at(7) }]);
    // A saved line for someone else, or long after, is another lockout.
    expect(mergeLockouts([{ userId: "u3", at: at(2, 1) }, { userId: "u1", at: at(90) }], workedOut)).toHaveLength(4);
    expect(tallyLockouts([]).total).toBe(0);
  });
  it("the page says from when the figure is exact", () => {
    expect(lockoutSourceNote(null, false)).toMatch(/None has been recorded yet.*worked out from the failed sign-ins/);
    expect(lockoutSourceNote("25 Dec 2026, 9:00 PM", true)).toBe("Each lockout is recorded when it happens, so the figure is exact.");
    expect(lockoutSourceNote("25 Dec 2026, 9:00 PM", false)).toBe("Each lockout is recorded when it happens: the figure is exact from 25 Dec 2026, 9:00 PM. Before that it is worked out from the failed sign-ins and that limit.");
  });
});

describe("lockouts worked out from the failures", () => {
  const at = (minutes: number) => new Date(Date.parse("2026-12-01T00:00:00Z") + minutes * 60_000).toISOString();
  const fails = (userId: string, minutes: number[]) => minutes.map((minute) => ({ userId, at: at(minute) }));
  it("counts an account that reached the limit inside the lockout time", () => {
    const result = countLockouts(fails("u1", [0, 1, 2, 3, 4]), 5, 30);
    expect(result.total).toBe(1);
    expect(result.byUser.get("u1")).toEqual({ count: 1, last: at(4) });
  });
  it("does not count failures spread over more than the lockout time", () => {
    // The count starts again 30 minutes after the first failure.
    expect(countLockouts(fails("u1", [0, 10, 20, 29, 31, 40]), 5, 30).total).toBe(0);
  });
  it("counts each time, per account, whatever order the rows come in", () => {
    const rows = [...fails("u1", [0, 1, 2, 100, 101, 102]), ...fails("u2", [5, 6]), ...fails("u3", [7, 8, 9])].reverse();
    const result = countLockouts(rows, 3, 30);
    expect(result.total).toBe(3);
    expect([result.byUser.get("u1")?.count, result.byUser.get("u2"), result.byUser.get("u3")?.count]).toEqual([2, undefined, 1]);
  });
  it("is nothing when the workspace has no limit", () => {
    expect(countLockouts(fails("u1", [0, 1, 2]), 0, 30).total).toBe(0);
    expect(countLockouts(fails("u1", [0, 1, 2]), 3, 0).total).toBe(0);
  });
});

describe("the sign-in queries", () => {
  it("the failed view reads only this workspace's audit entries, newest first, one page", () => {
    const sql = signInListSql("tenant-a", RANGE, { view: "failed" }, { pageSize: 25, offset: 50 })!;
    expect(sql.values.slice(0, 3)).toEqual(["tenant-a", RANGE.from, RANGE.before]);
    // The list shows the failures and the lockouts they led to; the figures and the chart count failures only.
    expect(sql.values).toContainEqual(FAILED_VIEW_ACTIONS);
    expect(signInTopSql("tenant-a", RANGE).values).toContainEqual(FAILED_SIGN_IN_ACTIONS);
    expect(signInDaysSql("tenant-a", RANGE, "Asia/Kolkata").values).toContainEqual(FAILED_SIGN_IN_ACTIONS);
    expect(sql.values).toContainEqual(["AUTH", "USER"]);
    // The branch takes no more than the page can need; the page itself is cut after that.
    expect(sql.values.slice(-3)).toEqual([expect.any(Array), 25, 50]);
    expect(sql.values).toContain(75);
    expect(sql.text).not.toContain('from "UserSession"');
    expect(sql.text).toMatch(/order by a\."createdAt" desc, a\.id desc limit \$\d+/);
    // Every table read names the workspace: the audit entries, the new-address lookup and both names.
    expect(count(sql.text, '"tenantId" = $1')).toBe(4);
  });
  it("a reason narrows to one step, a person to one account", () => {
    const sql = signInListSql("tenant-a", RANGE, { view: "failed", reason: "wrong_password", userId: "user-9" }, PAGE)!;
    expect(sql.text).toContain("a.diff->>'stage' = $");
    expect(sql.text).toContain('a."entityId" = $');
    expect(sql.values).toEqual(expect.arrayContaining([["LOGIN_FAILED"], "password_compare", "user-9"]));
  });
  it("sign-ins come from sessions, without support staff's own sessions", () => {
    const sql = signInListSql("tenant-a", RANGE, { view: "signed_in", userId: "user-9" }, PAGE)!;
    expect(sql.text).toContain('from "UserSession" s');
    expect(sql.text).toContain('s."isImpersonation" = false');
    expect(sql.text).not.toMatch(/from "AuditLog" a where/);
    expect(sql.values).toContain("user-9");
  });
  it("everything is both, each cut before they are put together", () => {
    const sql = signInListSql("tenant-a", RANGE, { view: "all" }, PAGE)!;
    expect(count(sql.text, " union all ")).toBe(1);
    expect(count(sql.text, '"tenantId" = $1')).toBe(5);
    const counted = signInCountSql("tenant-a", RANGE, { view: "all" })!;
    expect(counted.text).toContain(`limit ${ACTIVITY_COUNT_LIMIT}) c`);
    expect(counted.values).toContain(ACTIVITY_COUNT_LIMIT);
  });
  it("a reason that isn't in the view asks nothing", () => {
    expect(signInListSql("tenant-a", RANGE, { view: "failed", reason: "reset_done" }, PAGE)).toBeNull();
    expect(signInCountSql("tenant-a", RANGE, { view: "failed", reason: "reset_done" })).toBeNull();
  });
  it("the figures stay inside the workspace and the range", () => {
    for (const sql of [signInDaysSql("tenant-a", RANGE, "Asia/Kolkata"), signInTopSql("tenant-a", RANGE), signedInCountSql("tenant-a", RANGE), lockoutFailuresSql("tenant-a", RANGE)]) {
      expect(sql.values.slice(0, 3)).toEqual(["tenant-a", RANGE.from, RANGE.before]);
      expect(sql.text).toMatch(/"tenantId" = \$1/);
      expect(sql.text).toMatch(/"createdAt" >= \$2 and \w+\."createdAt" < \$3/);
    }
    expect(signInDaysSql("tenant-a", RANGE, "Asia/Kolkata").values.at(-1)).toBe("Asia/Kolkata");
    expect(lockoutFailuresSql("tenant-a", RANGE).text).toContain(`limit ${LOCKOUT_SCAN_LIMIT + 1}`);
    expect(lockoutFailuresSql("tenant-a", RANGE).values.at(-1)).toEqual(["password_compare", "missing_password"]);
    // Failures are only read for the time before the workspace's first saved lockout.
    expect(lockoutFailuresSql("tenant-a", RANGE).text).toMatch(/a\."createdAt" < coalesce\(\(select min\(l\."createdAt"\) from "AuditLog" l where l\."tenantId" = \$1 and l\."entityType" = 'AUTH' and l\.action = 'ACCOUNT_LOCKED'\), 'infinity'::timestamptz\)/);
    for (const sql of [savedLockoutsSql("tenant-a", RANGE), lockoutsSavedSinceSql("tenant-a", RANGE)]) {
      expect(sql.values[0]).toBe("tenant-a");
      expect(sql.text).toContain(`"tenantId" = $1`);
      expect(sql.text).toContain(`action = 'ACCOUNT_LOCKED'`);
      expect(sql.text).not.toMatch(/"tenantId" = \$(?!1\b)/);
    }
    expect(savedLockoutsSql("tenant-a", RANGE).values).toEqual(["tenant-a", RANGE.from, RANGE.before]);
    expect(savedLockoutsSql("tenant-a", RANGE).text).toContain(`limit ${LOCKOUT_SCAN_LIMIT + 1}`);
  });
});

describe("reading sign-in activity", () => {
  beforeEach(() => { mocks.query.mockReset(); mocks.peekRateLimit.mockReset(); mocks.policy.mockReset().mockResolvedValue({ maxLoginAttempts: 3, lockoutDurationMinutes: 30 }); });

  it("needs a workspace", async () => {
    await expect(listSignInActivity({ id: "p", tenantId: null }, RANGE, { view: "failed" })).rejects.toThrow("TENANT_REQUIRED");
    await expect(getSignInSummary({ id: "p", tenantId: null }, RANGE)).rejects.toThrow("TENANT_REQUIRED");
  });

  it("turns rows into words-ready entries", async () => {
    mocks.query.mockImplementation(async (text: string) => (text.startsWith("select count") ? [{ count: 2 }] : [
      { id: "a:1", at: "2026-12-24T05:00:00Z", action: "LOGIN_FAILED", accountId: "u1", actorId: "u1", stage: "password_compare", ip: "203.0.113.9", userAgent: null, support: false, accountName: "Asha Rao", accountEmail: "asha@example.invalid", actorName: "Asha Rao", actorEmail: "asha@example.invalid", newAddress: false },
      { id: "a:2", at: "2026-12-23T05:00:00Z", action: "PASSWORD_RESET_TOKEN_ISSUED", accountId: "u2", actorId: "admin-1", stage: null, ip: null, userAgent: null, support: false, accountName: null, accountEmail: null, actorName: "Admin", actorEmail: "admin@example.invalid", newAddress: false },
    ]));
    const page = await listSignInActivity(admin, RANGE, { view: "all" }, { page: 1, pageSize: 25 });
    expect(page.total).toBe(2);
    expect(page.totalIsCapped).toBe(false);
    expect(page.data[0]).toMatchObject({ kind: "failed", reason: "wrong_password", account: { id: "u1", name: "Asha Rao", email: "asha@example.invalid" }, by: null, ip: "203.0.113.9" });
    expect(page.data[1]).toMatchObject({ kind: "changes", reason: "reset_link_made", account: { id: "u2", name: "A removed account" }, by: { id: "admin-1", name: "Admin" } });
  });

  it("asks nothing when the view and the reason don't go together", async () => {
    const page = await listSignInActivity(admin, RANGE, { view: "signed_in", reason: "wrong_password" });
    expect(page).toMatchObject({ data: [], total: 0 });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("works out lockouts with the workspace's own limit and reads who is locked now", async () => {
    mocks.query.mockImplementation(async (text: string) => {
      if (text.includes("generate_series")) return [{ day: "2026-12-24", failed: 4, signedIn: 2 }];
      if (text.includes('"failedTotal"')) return [{ accountId: "u1", failed: 4, lastFailedAt: "2026-12-24T05:03:00Z", addresses: 2, name: "Asha Rao", email: "asha@example.invalid", failedTotal: 4, repeated: 1 }];
      // The lockouts of the last half hour, each with its place and limit; only the live counts say which still hold.
      if (text.includes("make_interval")) return ["u1", "u2"].map((userId) => ({ userId, action: "ACCOUNT_LOCKED", ip: "203.0.113.9", attempts: "3", minutes: "30" }));
      if (text.startsWith("select id, name, email")) return [{ id: "u1", name: "Asha Rao", email: "asha@example.invalid" }];
      if (text.includes("a.diff->>'stage' = any")) return ["05:03", "05:02", "05:01", "04:00"].map((time) => ({ userId: "u1", at: `2026-12-24T${time}:00Z` }));
      // No lockout has been saved yet in this workspace: the figure is worked out, as before.
      if (text.includes('as "coversRange"')) return [{ since: null, coversRange: false }];
      if (text.includes("action = 'ACCOUNT_LOCKED'")) return [];
      return [{ count: 2 }];
    });
    mocks.peekRateLimit.mockImplementation(async ({ key, limit }: { key: string; limit: number }) => key.startsWith("sign-in-locks-ended:") ? { allowed: true, remaining: limit, resetSeconds: 1 } : (key.includes(":u1:") ? { allowed: false, remaining: 0, resetSeconds: 700 } : { allowed: true, remaining: 2, resetSeconds: 1800 }));
    const summary = await getSignInSummary(admin, RANGE);
    expect(summary.totals).toEqual({ failed: 4, repeated: 1, signedIn: 2, lockouts: 1, lockoutsCapped: false, lockedNow: 1 });
    expect(summary.lockout).toEqual({ maxAttempts: 3, minutes: 30, repeatedFrom: 3, savedSince: null, savedForWholeRange: false });
    expect(summary.lockedNow).toEqual([{ id: "u1", name: "Asha Rao", email: "asha@example.invalid", minutesLeft: 12 }]);
    expect(summary.top[0]).toMatchObject({ id: "u1", failed: 4, addresses: 2, lockouts: 1 });
    expect(summary.days).toEqual([{ day: "2026-12-24", failed: 4, signedIn: 2 }]);
    // The counter read is the one the sign-in route counts on, with the workspace's limit.
    expect(mocks.peekRateLimit).toHaveBeenCalledWith({ key: "login-lockout:user:u1:0:203.0.113.9", limit: 3, windowSeconds: 1800 });
  });

  it("counts saved lockouts as they are, and adds the worked-out ones from before the first saved line", async () => {
    mocks.query.mockImplementation(async (text: string) => {
      if (text.includes("generate_series")) return [];
      if (text.includes('"failedTotal"')) return [{ accountId: "u1", failed: 6, lastFailedAt: "2026-12-24T05:03:00Z", addresses: 1, name: "Asha Rao", email: "asha@example.invalid", failedTotal: 9, repeated: 2 }];
      if (text.includes("make_interval")) return [];
      // u2's three failures are from before lockouts were saved; u1's three led to the saved line below.
      if (text.includes("a.diff->>'stage' = any")) return [...["03:02", "03:01", "03:00"].map((time) => ({ userId: "u2", at: `2026-12-20T${time}:00Z` })), ...["05:03", "05:02", "05:01"].map((time) => ({ userId: "u1", at: `2026-12-24T${time}:00Z` }))];
      if (text.includes('as "coversRange"')) return [{ since: "2026-12-24T05:03:00.400Z", coversRange: false }];
      if (text.includes("action = 'ACCOUNT_LOCKED'")) return [{ userId: "u1", at: "2026-12-25T09:00:00Z" }, { userId: "u1", at: "2026-12-24T05:03:00.400Z" }];
      return [{ count: 0 }];
    });
    const summary = await getSignInSummary(admin, RANGE);
    // Two saved for u1 (the worked-out one of 05:03 is that same lockout) and one worked out for u2.
    expect(summary.totals.lockouts).toBe(3);
    expect(summary.top[0]).toMatchObject({ id: "u1", lockouts: 2 });
    expect(summary.lockout).toMatchObject({ savedSince: "2026-12-24T05:03:00.400Z", savedForWholeRange: false });
  });

  it("is all zeros for a workspace where nothing failed", async () => {
    mocks.query.mockImplementation(async (text: string) => (text.includes("count(*)::int as count") ? [{ count: 0 }] : []));
    const summary = await getSignInSummary(admin, RANGE);
    expect(summary.totals).toEqual({ failed: 0, repeated: 0, signedIn: 0, lockouts: 0, lockoutsCapped: false, lockedNow: 0 });
    expect(summary.top).toEqual([]);
    expect(mocks.peekRateLimit).not.toHaveBeenCalled();
  });
});

describe("what was exported", () => {
  it("has one key for each kind, lists exported as a table included", () => {
    expect(exportModuleKey("LEADS", {})).toBe("LEADS");
    expect(exportModuleKey("REPORTS", { reportKind: "TABLE", table: "CASES" })).toBe("TABLE:CASES");
    expect(exportModuleKey("REPORTS", { reportKind: "INBUILT" })).toBe("REPORTS");
    expect([exportModuleLabel("LEADS"), exportModuleLabel("TABLE:CASES"), exportModuleLabel("PRIVACY"), exportModuleLabel("EMAIL_ANALYTICS")]).toEqual(["Leads", "Cases", "One person's data (privacy request)", "Email campaign figures"]);
    // A download at once is told apart by the record type and action it is saved under. Owner decision 10
    // (25 Dec 2026) added the five that left no audit line before.
    expect(Object.fromEntries(Object.entries(DIRECT_DOWNLOADS).map(([key, kind]) => [key, `${kind.action} ${kind.entityType} ${kind.format}`]))).toEqual({
      EMAIL_ANALYTICS: "EXPORT COMMUNICATION_ANALYTICS CSV", DASHBOARD_PDF: "EXPORT DASHBOARD_TAB PDF", PAYOUT_STATEMENT: "DOWNLOAD PAYOUT CSV",
      PARTNER_INVOICE: "DOWNLOAD PARTNER_INVOICE PDF", IMPORT_REPORT: "DOWNLOAD IMPORT_JOB CSV", APP_DELIVERIES: "EXPORT MARKETPLACE_APP CSV", MCP_ACTIVITY: "EXPORT MCP_ACTIVITY CSV",
    });
    expect(["DASHBOARD_PDF", "PAYOUT_STATEMENT", "PARTNER_INVOICE", "IMPORT_REPORT", "APP_DELIVERIES"].map(exportModuleLabel)).toEqual(["Dashboards (PDF)", "Payout statements", "Partner invoices", "Import reports", "App delivery logs"]);
    // No two kinds share a record type and action, or one download would be counted as two kinds.
    expect(new Set(Object.values(DIRECT_DOWNLOADS).map((kind) => `${kind.entityType}:${kind.action}`)).size).toBe(Object.keys(DIRECT_DOWNLOADS).length);
    // Owner decision 11 (25 Dec 2026): a downloaded call recording is not on this page.
    expect(JSON.stringify(DIRECT_DOWNLOADS)).not.toContain("TELEPHONY_RECORDING");
    expect(EXPORT_MODULE_OPTIONS.some((option) => /recording/i.test(option.label) || option.value === "CALL_RECORDINGS")).toBe(false);
    expect(Object.keys(DIRECT_DOWNLOADS).every((key) => EXPORT_MODULE_OPTIONS.some((option) => option.value === key))).toBe(true);
    for (const option of EXPORT_MODULE_OPTIONS) expect(option.label, option.value).not.toMatch(/[A-Z]{2,}_|_|:/);
    expect(new Set(EXPORT_MODULE_OPTIONS.map((option) => option.value)).size).toBe(EXPORT_MODULE_OPTIONS.length);
  });
  it("a choice of the What filter says which source to read", () => {
    expect(exportModuleFilter("")).toEqual({ source: null });
    expect(exportModuleFilter("PRIVACY")).toEqual({ source: "privacy" });
    expect(exportModuleFilter("EMAIL_ANALYTICS")).toEqual({ source: "direct", moduleName: "EMAIL_ANALYTICS" });
    expect(exportModuleFilter("PAYOUT_STATEMENT")).toEqual({ source: "direct", moduleName: "PAYOUT_STATEMENT" });
    // An old address that still asks for call recordings finds nothing (and never an object's built-in name).
    expect(exportModuleFilter("CALL_RECORDINGS")).toEqual({ source: "export", moduleName: "CALL_RECORDINGS", table: undefined });
    expect(exportModuleFilter("toString").source).toBe("export");
    expect(exportModuleFilter("LEADS")).toEqual({ source: "export", moduleName: "LEADS", table: undefined });
    expect(exportModuleFilter("REPORTS")).toEqual({ source: "export", moduleName: "REPORTS", table: null });
    expect(exportModuleFilter("TABLE:CASES")).toEqual({ source: "export", moduleName: "REPORTS", table: "CASES" });
  });
});

describe("an export's filters in words", () => {
  it("writes conditions with their field and value, dates apart", () => {
    expect(describeExportFilters("LEADS", { conditions: [{ field: "lastActivityAt", operator: "not_in_last_days", value: 7 }] })).toEqual([{ text: "Last activity at isn't in the last 7 days" }]);
    const parts = describeExportFilters("LEADS", { logic: "AND", conditions: [
      { field: "status", operator: "equals", value: "Converted" },
      { field: "createdAt", operator: "gte", value: "2026-12-01T18:30:00.000Z" },
      { field: "source", operator: "in", value: ["Website", "Referral", "Walk-in", "Fair", "Other"] },
    ] });
    expect(parts).toEqual([
      { text: "Status is Converted" },
      { text: "Created at is on or after", date: "2026-12-01T18:30:00.000Z" },
      { text: "Source is one of Website, Referral, Walk-in and 2 more" },
    ]);
  });
  it("never shows an id, and counts chosen records", () => {
    const id = "3f2b9c1e-1111-4222-8333-944455556666";
    const parts = describeExportFilters("LEADS", { selectedIds: [id, id.replace("3", "4")], conditions: [{ field: "ownerId", operator: "equals", value: id }, { field: "stageId", operator: "in", value: [id] }] });
    expect(parts).toEqual([{ text: "2 chosen records" }, { text: "Owner is a chosen value" }, { text: "Stage is one of 1 chosen value" }]);
    expect(JSON.stringify(parts)).not.toContain(id.slice(0, 8));
  });
  it("leaves out the value of a field the viewer may not see", () => {
    const parts = describeExportFilters("LEADS", { q: "98450", conditions: [{ field: "phone", operator: "contains", value: "98450" }] }, { isHidden: (field) => field === "phone" });
    expect(parts).toEqual([{ text: "A search" }, { text: "Phone contains a hidden value" }]);
    expect(JSON.stringify(parts)).not.toContain("98450");
  });
  it("names a report, a saved report and a list's own choices", () => {
    expect(describeExportFilters("REPORTS", { reportKind: "INBUILT", reportKey: "data_quality", reportFilters: { from: "2026-12-01", to: "2026-12-25" } }))
      .toEqual([{ text: "Report: Data quality" }, { text: "From", date: "2026-12-01" }, { text: "To", date: "2026-12-25" }]);
    expect(describeExportFilters("REPORTS", { reportKind: "CUSTOM", customReportId: "x" }, { reportName: "Monthly intake" })).toEqual([{ text: "Saved report: Monthly intake" }]);
    expect(describeExportFilters("REPORTS", { reportKind: "CUSTOM", customReportId: "x" })).toEqual([{ text: "Saved report: one that has been deleted" }]);
    expect(describeExportFilters("REPORTS", { reportKind: "TABLE", table: "CASES", params: { status: "OPEN", q: "refund" } })).toEqual([{ text: "Status is OPEN" }, { text: "Search: “refund”" }]);
  });
  it("reads filters saved as groups or as text, keeps 'any of' on one line, and stops at six", () => {
    expect(describeExportFilters("LEADS", { urlFilters: JSON.stringify([{ logic: "OR", conditions: [{ field: "city", value: "Pune" }, { field: "city", value: "Mysuru" }] }]) })).toEqual([{ text: "Any of: City is Pune; City is Mysuru" }]);
    const many = describeExportFilters("LEADS", { conditions: Array.from({ length: 9 }, (_, index) => ({ field: `field${index}`, operator: "equals", value: index })) });
    expect(many).toHaveLength(7);
    expect(many.at(-1)).toEqual({ text: "and 3 more" });
    expect(describeExportFilters("AUDIT_LOGS", { flagged: true, legalHold: true })).toEqual([{ text: "Unusual entries only" }, { text: "On legal hold only" }]);
    expect(describeExportFilters("LEADS", null)).toEqual([]);
    expect(fieldWords("opportunityTypeId")).toBe("Opportunity type");
  });
});

describe("the export queries", () => {
  it("read all three sources, each inside the workspace and the range", () => {
    const sql = exportListSql("tenant-a", RANGE, {}, { pageSize: 25, offset: 25 });
    expect(sql.values.slice(0, 4)).toEqual(["tenant-a", RANGE.from, RANGE.before, 50]);
    expect(sql.values.slice(-2)).toEqual([25, 25]);
    expect(count(sql.text, " union all ")).toBe(2);
    for (const table of ['"ExportRequest" er', '"PrivacyRequest" p', '"AuditLog" a']) expect(sql.text).toContain(`from ${table} where`);
    // 3 sources, the names (2), approval, deliveries, schedules, the saved report, downloads and the "by support" line.
    expect(count(sql.text, '"tenantId" = $1')).toBe(11);
    expect(sql.text).not.toMatch(/"tenantId" = \$(?!1\b)/);
  });
  it("a person and a kind narrow the sources", () => {
    const leads = exportListSql("tenant-a", RANGE, { userId: "user-9", module: "LEADS" }, PAGE);
    expect(count(leads.text, " union all ")).toBe(0);
    expect(leads.text).toContain('er."moduleName" = $');
    expect(leads.values).toEqual(expect.arrayContaining(["user-9", "LEADS"]));
    const privacy = exportListSql("tenant-a", RANGE, { userId: "user-9", module: "PRIVACY" }, PAGE);
    expect(privacy.text).toContain('p."requestedBy" = $');
    expect(privacy.text).not.toContain('from "ExportRequest" er where');
    const cases = exportListSql("tenant-a", RANGE, { module: "TABLE:CASES" }, PAGE);
    expect(cases.text).toContain("er.filters->>'table' = $");
    expect(cases.values).toEqual(expect.arrayContaining(["REPORTS", "CASES"]));
    expect(exportListSql("tenant-a", RANGE, { module: "REPORTS" }, PAGE).text).toContain("coalesce(er.filters->>'reportKind', '') <> 'TABLE'");
    const figures = exportCountSql("tenant-a", RANGE, { module: "EMAIL_ANALYTICS" });
    expect(figures.values).toContainEqual(["COMMUNICATION_ANALYTICS"]);
    expect(figures.text).toContain(`(a."entityType" = 'COMMUNICATION_ANALYTICS' and a.action = 'EXPORT')`);
    expect(figures.text).toContain(`and ((a."entityType" = 'COMMUNICATION_ANALYTICS' and a.action = 'EXPORT')) and`);
    const statements = exportCountSql("tenant-a", RANGE, { module: "PAYOUT_STATEMENT" });
    expect(statements.values).toContainEqual(["PAYOUT"]);
    expect(statements.text).toContain(`((a."entityType" = 'PAYOUT' and a.action = 'DOWNLOAD'))`);
    expect(statements.text).toContain(`and ((a."entityType" = 'PAYOUT' and a.action = 'DOWNLOAD')) and`);
    // Without a choice every kind is read, each with its own action (a change to a payout is never matched).
    const all = exportCountSql("tenant-a", RANGE, {});
    for (const kind of Object.values(DIRECT_DOWNLOADS)) expect(all.text).toContain(`(a."entityType" = '${kind.entityType}' and a.action = '${kind.action}')`);
    expect(all.values).toContainEqual(Object.values(DIRECT_DOWNLOADS).map((kind) => kind.entityType));
    // Call recordings are not read at all (owner decision 11), in the list, the count or the figures.
    for (const sql of [all, exportListSql("tenant-a", RANGE, {}, PAGE), exportSummarySql("tenant-a", RANGE), exportCountSql("tenant-a", RANGE, { module: "CALL_RECORDINGS" })]) {
      expect(sql.text).not.toContain("TELEPHONY_RECORDING");
      expect(JSON.stringify(sql.values)).not.toContain("TELEPHONY_RECORDING");
    }
    // Each line is named by its record type AND action, so the page tells a statement from a payout that changed.
    expect(exportListSql("tenant-a", RANGE, {}, PAGE).text).toContain(`when (a."entityType" = 'PAYOUT' and a.action = 'DOWNLOAD') then 'PAYOUT_STATEMENT'`);
  });
  it("the figures stay inside the workspace and the range", () => {
    for (const sql of [exportSummarySql("tenant-a", RANGE), exportDownloadsSql("tenant-a", RANGE)]) {
      expect(sql.values.slice(0, 3)).toEqual(["tenant-a", RANGE.from, RANGE.before]);
      expect(sql.text).not.toMatch(/"tenantId" = \$(?!1\b)/);
    }
    expect(count(exportSummarySql("tenant-a", RANGE).text, '"tenantId" = $1')).toBe(4);
    expect(exportSummarySql("tenant-a", RANGE).values[3]).toEqual(["COMMUNICATION_ANALYTICS", "DASHBOARD_TAB", "PAYOUT", "PARTNER_INVOICE", "IMPORT_JOB", "MARKETPLACE_APP", "MCP_ACTIVITY"]);
  });
});

describe("reading export activity", () => {
  beforeEach(() => { mocks.query.mockReset(); });
  const row = (extra: Record<string, unknown>) => ({
    source: "export", id: "e1", at: "2026-12-24T05:00:00Z", userId: "u1", moduleName: "LEADS", format: "CSV", status: "COMPLETED", rows: 120, filters: {}, metadata: {}, expiresAt: null,
    userName: "Asha Rao", userEmail: "asha@example.invalid", decision: null, decidedAt: null, approverName: null, approverEmail: null, downloads: 0, linkDownloads: 0, lastDownloadAt: null, scheduled: false, reportName: null, bySupport: false, ...extra,
  });

  it("says who approved, how often the file was downloaded and what was asked for", async () => {
    mocks.query.mockImplementation(async (text: string) => (text.startsWith("select count") ? [{ count: 4 }] : [
      row({ metadata: { sensitiveColumns: ["phone", "dateOfBirth"] }, decision: "QUEUED", decidedAt: "2026-12-24T05:10:00Z", approverName: "Admin", downloads: 2, linkDownloads: 1, lastDownloadAt: "2026-12-24T06:00:00Z", filters: { selectedIds: ["a", "b", "c"] } }),
      row({ id: "e2", status: "PENDING_APPROVAL", rows: 0, metadata: { sensitiveColumns: ["phone"] }, moduleName: "REPORTS", filters: { reportKind: "TABLE", table: "CASES" }, scheduled: true }),
      row({ source: "privacy", id: "p1", moduleName: "PRIVACY", format: "JSON", rows: null, downloads: 1, lastDownloadAt: "2026-12-24T07:00:00Z", userName: null, userEmail: null }),
      row({ source: "direct", id: "a1", moduleName: "EMAIL_ANALYTICS", status: "DOWNLOADED", rows: 40, metadata: { from: "2026-12-01", to: "2026-12-24", support: true } }),
      row({ source: "direct", id: "a2", moduleName: "PARTNER_INVOICE", format: "PDF", status: "DOWNLOADED", rows: null, metadata: { from: null, to: null, support: false, viaSignedUrl: true } }),
      row({ source: "direct", id: "a3", moduleName: "PAYOUT_STATEMENT", format: "CSV", status: "DOWNLOADED", rows: 12, metadata: { from: null, to: null, support: false, viaSignedUrl: false } }),
    ]));
    const page = await listExportActivity(admin, RANGE, {});
    expect(page.total).toBe(4);
    expect(page.data[0]).toMatchObject({
      id: "export:e1", what: "Leads", module: "LEADS", rows: 120, user: { id: "u1", name: "Asha Rao" }, filters: [{ text: "3 chosen records" }],
      approval: { needed: true, fields: ["Phone", "Date of birth"], decision: "approved", by: "Admin", at: "2026-12-24T05:10:00Z" }, downloads: 2, linkDownloads: 1,
    });
    // Nothing is known about the rows of a file that was never made.
    expect(page.data[1]).toMatchObject({ what: "Cases", module: "TABLE:CASES", scheduled: true, rows: null, approval: { needed: true, decision: null, by: null } });
    expect(page.data[2]).toMatchObject({ id: "privacy:p1", what: "One person's data (privacy request)", rows: null, filters: [{ text: "Everything held about one person" }], downloads: 1, user: { name: "Someone outside this workspace" } });
    expect(page.data[3]).toMatchObject({ what: "Email campaign figures", status: "DOWNLOADED", rows: 40, downloads: 1, support: true, lastDownloadAt: "2026-12-24T05:00:00Z", filters: [{ text: "From", date: "2026-12-01" }, { text: "To", date: "2026-12-24" }] });
    // A download at once never says whose invoice or statement it was; a link that needs no sign-in is marked.
    expect(page.data[4]).toMatchObject({ id: "direct:a2", what: "Partner invoices", module: "PARTNER_INVOICE", format: "PDF", status: "DOWNLOADED", rows: null, downloads: 1, linkDownloads: 1, support: false, filters: [{ text: "One partner invoice" }] });
    expect(page.data[5]).toMatchObject({ id: "direct:a3", what: "Payout statements", module: "PAYOUT_STATEMENT", rows: 12, downloads: 1, linkDownloads: 0, filters: [{ text: "One payout's statement" }] });
  });

  it("hides the value of a filter on a field the admin's own role hides", async () => {
    mocks.query.mockImplementation(async (text: string) => (text.startsWith("select count") ? [{ count: 1 }] : [row({ filters: { conditions: [{ field: "phone", operator: "contains", value: "98450" }] } })]));
    const limited = { ...admin, role: { permissions: { fieldPermissions: { leads: { phone: "hidden" } } } } };
    const page = await listExportActivity(limited, RANGE, {});
    expect(JSON.stringify(page.data[0].filters)).not.toContain("98450");
  });

  it("adds up the range by person and by kind", async () => {
    mocks.query.mockImplementation(async (text: string) => (text.includes("as downloads") ? [{ downloads: 3, links: 1 }] : [
      { kind: "total", key: null, exports: 5, rows: 1040, sensitive: 2, waiting: 1, people: 2, last: "2026-12-24T05:00:00Z", name: null, email: null },
      { kind: "person", key: "u2", exports: 1, rows: 40, sensitive: 0, waiting: 0, people: 0, last: "2026-12-20T05:00:00Z", name: null, email: "ravi@example.invalid" },
      { kind: "person", key: "u1", exports: 4, rows: 1000, sensitive: 2, waiting: 0, people: 0, last: "2026-12-24T05:00:00Z", name: "Asha Rao", email: "asha@example.invalid" },
      { kind: "module", key: "EMAIL_ANALYTICS", exports: 1, rows: 40, sensitive: 0, waiting: 0, people: 0, last: "2026-12-20T05:00:00Z", name: null, email: null },
      { kind: "module", key: "LEADS", exports: 4, rows: 1000, sensitive: 2, waiting: 0, people: 0, last: "2026-12-24T05:00:00Z", name: null, email: null },
    ]));
    const summary = await getExportSummary(admin, RANGE);
    expect(summary.totals).toEqual({ exports: 5, rows: 1040, people: 2, needingApproval: 2, waiting: 1, downloads: 3, linkDownloads: 1 });
    expect(summary.byPerson.map((person) => [person.name, person.exports])).toEqual([["Asha Rao", 4], ["ravi@example.invalid", 1]]);
    expect(summary.byModule.map((entry) => [entry.what, entry.exports, entry.rows])).toEqual([["Leads", 4, 1000], ["Email campaign figures", 1, 40]]);
    expect(summary.morePeople).toBe(0);
  });
});

// Owner decision 10 (25 Dec 2026): the downloads that left no audit line.
describe("the audit line of a download that is sent at once", () => {
  beforeEach(() => { mocks.writeAuditRow.mockClear(); mocks.logEvent.mockClear(); });
  const user = { id: "u1", tenantId: "tenant-a" };

  it("is saved under the record type and action the page reads, with the rows when they are known", async () => {
    await recordDirectDownload(user, "PAYOUT_STATEMENT", "payout-1", { rows: 12 });
    await recordDirectDownload(user, "DASHBOARD_PDF", "tab-1");
    await recordDirectDownload(user, "PARTNER_INVOICE", "invoice-1", { viaSignedUrl: true });
    expect(mocks.writeAuditRow.mock.calls.map((call) => call[1])).toEqual([
      { action: "DOWNLOAD", entityType: "PAYOUT", entityId: "payout-1", after: undefined, extraMetadata: { download: "PAYOUT_STATEMENT", format: "CSV", rows: 12 } },
      { action: "EXPORT", entityType: "DASHBOARD_TAB", entityId: "tab-1", after: undefined, extraMetadata: { download: "DASHBOARD_PDF", format: "PDF" } },
      { action: "DOWNLOAD", entityType: "PARTNER_INVOICE", entityId: "invoice-1", after: { viaSignedUrl: true }, extraMetadata: { download: "PARTNER_INVOICE", format: "PDF" } },
    ]);
    expect(mocks.writeAuditRow.mock.calls[0][0]).toBe(user);
  });

  it("never stops the download: a line that can't be written is logged", async () => {
    mocks.writeAuditRow.mockRejectedValueOnce(new Error("AUDIT_ACTOR_SCOPE_INVALID"));
    await expect(recordDirectDownload(user, "IMPORT_REPORT", "job-1")).resolves.toBeUndefined();
    expect(mocks.logEvent).toHaveBeenCalledWith("error", "DOWNLOAD_AUDIT_FAILED", expect.objectContaining({ tenantId: "tenant-a", kind: "IMPORT_REPORT" }));
  });

  it.each([
    ["dashboard-tabs/[id]/export/pdf", "DASHBOARD_PDF"],
    ["payouts/[id]/statement", "PAYOUT_STATEMENT"],
    ["partner-invoices/[id]/pdf", "PARTNER_INVOICE"],
    ["integrations/csv/jobs/[id]/report", "IMPORT_REPORT"],
    ["marketplace/apps/[id]/deliveries/export", "APP_DELIVERIES"],
  ])("/api/%s writes it once the file exists and the person may have it", (route, kind) => {
    const source = readFileSync(join(process.cwd(), "src/app/api", route, "route.ts"), "utf8");
    expect(source.match(/recordDirectDownload\(/g)).toHaveLength(1);
    expect(source).toContain(`await recordDirectDownload(user, "${kind}", `);
    // After the sign-in check, the lookup and every refusal; before the file is answered.
    const at = source.indexOf("await recordDirectDownload(");
    expect(at).toBeGreaterThan(source.search(/await require(CurrentUser|TenantAdmin)\(request\)|guard: requireCurrentUser/));
    const body = source.slice(0, source.indexOf("} catch"));
    for (const refusal of body.matchAll(/return forbidden\(/g)) expect(refusal.index!).toBeLessThan(at);
    if (body.includes("status: 404")) expect(body.indexOf("status: 404")).toBeLessThan(at);
    expect(at).toBeLessThan(source.search(/return new (NextResponse|Response)\(/));
    // Still only the handler is exported.
    expect(source.match(/export (?:async )?(?:function|const) (\w+)/g)).toEqual([source.includes("= route(") ? "export const GET" : "export async function GET"]);
  });

  it("the partner invoice link that needs no sign-in is recorded for the invoice's partner", () => {
    const source = readFileSync(join(process.cwd(), "src/lib/server/partner-invoices.ts"), "utf8");
    expect(source).toMatch(/recordDirectDownload\(\{ id: partnerId, tenantId \}, "PARTNER_INVOICE", invoice\.id, \{ viaSignedUrl: true \}\)/);
  });

  it("a call recording's download is still written to the audit log (only the page leaves it out)", () => {
    const source = readFileSync(join(process.cwd(), "src/lib/server/call-recordings.ts"), "utf8");
    expect(source).toContain(`await createAuditLog(user, action, "TELEPHONY_RECORDING", callLogId, null, { action }, null)`);
  });
});

describe("the two pages and their routes", () => {
  const ROUTES = ["sign-in-activity", "sign-in-activity/summary", "export-activity", "export-activity/summary"];
  it("are in the Security & compliance menu, with their own tab titles", () => {
    const pages = SETTINGS_PAGES.filter((page) => /\/security\/(sign-in|export)-activity$/.test(page.href));
    expect(pages.map((page) => [page.title, page.group, page.gate])).toEqual([["Sign-in activity", "security", undefined], ["Export activity", "security", undefined]]);
    expect(titleForPath("/dashboard/settings/security/sign-in-activity")).toBe("Sign-in activity · Settings · Unnatify");
    expect(titleForPath("/dashboard/settings/security/export-activity")).toBe("Export activity · Settings · Unnatify");
  });
  it.each(ROUTES)("/api/settings/security/%s is read-only and for workspace admins", (route) => {
    const source = readFileSync(join(process.cwd(), "src/app/api/settings/security", route, "route.ts"), "utf8");
    // Only GET, checked the way the neighbouring security routes are (and scripts/access-matrix-smoke.ts reads it).
    expect(source.match(/export (?:async )?(?:function|const) (\w+)/g)).toEqual(["export async function GET"]);
    expect(source).toMatch(/const user = await requireTenantAdmin\(request\);\s+if \(!user\.tenantId\) return forbidden\(/);
    expect(source).not.toMatch(/requireCurrentUser\(/);
    expect(source).toContain('"Cache-Control": "no-store"');
  });
  it("the screens ask only those routes and change nothing", () => {
    for (const page of ["sign-in-activity", "export-activity"]) {
      const source = readFileSync(join(process.cwd(), "src/app/dashboard/settings/security", page, "page.tsx"), "utf8");
      expect(source).toContain(`/settings/security/${page}/summary?`);
      expect(source).not.toMatch(/method:\s*"(POST|PUT|PATCH|DELETE)"/);
    }
  });
});
