import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-M: the Super Admin "Email health" screen. Pure rules (heartbeat readiness,
// queue, quota and count tones), the route (Super Admin with a saved membership only, no-store, codes
// only), the service against a fake owner connection (read-only transaction, missing tables reported
// as "not available" rather than zero, no address or free text selected), and the rendering.

const pg = vi.hoisted(() => ({
  statements: [] as string[],
  missing: new Set<string>(),
  commUsable: true,
  released: 0,
  account: { lastPaused: null, lastAccepted: null } as { lastPaused: Date | null; lastAccepted: Date | null },
}));

function answer(text: string, values: unknown[] = []) {
  pg.statements.push(text);
  if (text === "begin read only" || text === "rollback") return { rows: [] };
  if (/^select now\(\) as now/.test(text)) return { rows: [{ now: new Date("2026-12-14T06:00:00Z") }] };
  if (/from unnest\(\$1::text\[\]\) as name/.test(text)) return { rows: (values[0] as string[]).map(name => ({ name, ok: !pg.missing.has(name) })) };
  if (/has_schema_privilege\(current_user, 'comm', 'USAGE'\) from pg_namespace/.test(text)) return { rows: [{ ok: pg.commUsable, installed: true }] };
  if (/from comm.service_heartbeat order by worker/.test(text)) {
    return { rows: [
      { worker: "comm-sender", seenAt: new Date("2026-12-14T05:59:40Z"), queueAgesMs: { interactive: 1200, bogus: "x" }, version: "contract-1" },
      { worker: "comm-events", seenAt: new Date("2026-12-14T05:40:00Z"), queueAgesMs: {}, version: "contract-1" },
    ] };
  }
  if (/from "CommunicationOutbox" where dispatcher = 'COMM_SERVICE' and status = 'QUEUED'/.test(text)) return { rows: [{ count: 3, oldest: new Date("2026-12-14T05:50:00Z") }] };
  if (/count\(\*\)::int as count, min/.test(text)) return { rows: [{ count: 0, oldest: null }] };
  if (/from "CommunicationReputationSettings"/.test(text)) {
    return { rows: [{ bounceWarnPpm: 20000, bounceRestrictPpm: 30000, bouncePausePpm: 50000, complaintWarnPpm: 300, complaintRestrictPpm: 500, complaintPausePpm: 1000, window7dMinAccepted: 200,
      window24hMinAccepted: 100, warmupBaseCap: 500, warmupHealthyDays: 2, warmupAccountSharePpm: 300000, warmupMinAcceptedPerDay: 1, warmupMaxStage: 20, accountDailyQuota: 50000, version: 1 }] };
  }
  if (/has_table_privilege\(current_user, 'comm.attempt'/.test(text)) return { rows: [{ ok: pg.commUsable }] };
  if (/from comm.attempt_result ar join comm.attempt a/.test(text)) return { rows: [{ accepted: 40000, tenantAccepted: 39000, platformAccepted: 1000, paused: 0, ...pg.account }] };
  if (/select worker, "seenAt" from comm.service_heartbeat/.test(text)) return { rows: [] };
  if (/from "CommunicationEventProjection"$/.test(text) || /as retrying/.test(text)) return { rows: [{ quarantined: 2, failed: 1, retrying: 4 }] };
  if (/from "JobDeadLetter"/.test(text)) return { rows: [{ n: 1 }] };
  if (/from "CommunicationOutbox" where dispatcher = 'COMM_SERVICE' and \(status = 'UNKNOWN_ACCEPTANCE'/.test(text)) return { rows: [{ unknown: 5, unknownStuck: 2, oldestUnknown: new Date("2026-12-14T03:00:00Z"), manual: 1 }] };
  if (/from "PlatformMessageIntent" where status = 'UNKNOWN_ACCEPTANCE'/.test(text)) return { rows: [{ unknown: 0, unknownStuck: 0, oldestUnknown: null, manual: 0 }] };
  if (/from "CommunicationCreditReconciliationRun"/.test(text)) return { rows: [{ runDay: "2026-12-13", status: "SUCCEEDED", finishedAt: new Date("2026-12-14T00:10:00Z"), mismatchCount: 0 }] };
  if (/from "Tenant" t/.test(text)) {
    return { rows: [{ tenantId: "t1", tenantName: "Acme", tenantStatus: "ACTIVE", route: "SES_CANARY", reputationState: "WARNED", observedState: "RESTRICTED", domainsAttention: 1,
      domainsVerified: 1, domainsTotal: 2, setsReady: 2, queued: 3, oldestQueued: new Date("2026-12-14T05:50:00Z"), unknown: 5, manual: 1 }] };
  }
  return { rows: [] };
}

vi.mock("@/lib/db/pool", () => ({
  getPool: () => ({
    connect: async () => ({
      query: vi.fn(async (sql: string, values?: unknown[]) => answer(String(sql).replace(/\s+/g, " ").trim(), values)),
      release: () => { pg.released += 1; },
    }),
  }),
}));
const auth = vi.hoisted(() => ({ requirePlatformAdmin: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);
const actor = vi.hoisted(() => ({ requireSavedPlatformAdmin: vi.fn(async () => ({ id: "pa-1" })) }));
vi.mock("@/lib/server/platform-actor", () => actor);

import { countTone, heartbeatStatus, queueAgeTone, quotaTone } from "@/lib/communication-reports/health";
import { getCommunicationsPlatformHealth } from "@/lib/server/comm-platform-health";
import { GET as healthRoute } from "@/app/api/platform-admin/communications/health/route";
import { HealthSummary, TenantHealthTable, formatAge, type PlatformHealthView } from "@/components/communications/health/platform-health-console";

beforeEach(() => {
  pg.statements = [];
  pg.missing = new Set();
  pg.commUsable = true;
  pg.released = 0;
  auth.requirePlatformAdmin.mockReset();
  actor.requireSavedPlatformAdmin.mockReset();
  actor.requireSavedPlatformAdmin.mockResolvedValue({ id: "pa-1" });
});

describe("pure rules", () => {
  const now = new Date("2026-12-14T06:00:00Z");
  it("heartbeat readiness by freshness", () => {
    expect(heartbeatStatus("2026-12-14T05:59:30Z", now)).toBe("FRESH");
    expect(heartbeatStatus("2026-12-14T05:57:00Z", now)).toBe("STALE");
    expect(heartbeatStatus("2026-12-14T05:00:00Z", now)).toBe("DOWN");
    expect(heartbeatStatus(null, now)).toBe("DOWN");
    expect(heartbeatStatus("not a date", now)).toBe("DOWN");
  });
  it("queue, quota and count tones", () => {
    expect(queueAgeTone(null)).toBe("OK");
    expect(queueAgeTone(60_000)).toBe("OK");
    expect(queueAgeTone(10 * 60_000)).toBe("WARN");
    expect(queueAgeTone(60 * 60_000)).toBe("ALERT");
    expect(quotaTone(50)).toBe("OK");
    expect(quotaTone(75)).toBe("WARN");
    expect(quotaTone(95)).toBe("ALERT");
    expect(countTone(0)).toBe("OK");
    expect(countTone(3)).toBe("ALERT");
    expect(formatAge(null)).toBe("—");
    expect(formatAge(45_000)).toBe("45s");
    expect(formatAge(10 * 60_000)).toBe("10 min");
    expect(formatAge(5 * 3_600_000)).toBe("5 h");
  });
});

describe("service", () => {
  it("reads in one read-only transaction and summarises every part", async () => {
    const view = await getCommunicationsPlatformHealth();
    expect(pg.statements[0]).toBe("begin read only");
    expect(pg.statements.at(-1)).toBe("rollback");
    expect(pg.released).toBe(1);
    expect(pg.statements.some(s => /^(insert|update|delete)\b/i.test(s))).toBe(false);
    expect(view.service.readable).toBe(true);
    expect(view.service.heartbeats).toEqual([
      expect.objectContaining({ worker: "comm-sender", status: "FRESH", queueAgesMs: { interactive: 1200 } }),
      expect.objectContaining({ worker: "comm-events", status: "DOWN" }),
    ]);
    expect(view.queues.find(q => q.key === "tenantIntents")).toEqual({ key: "tenantIntents", label: expect.any(String), count: 3, oldestAgeMs: 600_000 });
    expect(view.quota).toMatchObject({ configuredDailyQuota: 50000, accepted24h: 40000, headroom: 10000, usagePercent: 80 });
    expect(view.quarantine).toEqual({ projectionQuarantined: 2, projectionFailed: 1, projectionRetrying: 4, communicationDeadLetters24h: 1, sqsDeadLetterDepth: null });
    expect(view.stuck.tenant).toEqual({ unknownAcceptance: 5, unknownAcceptanceOverAnHour: 2, oldestUnknownAgeMs: 3 * 3_600_000, needsManualDecision: 1 });
    expect(view.reconciliation).toMatchObject({ runDay: "2026-12-13", mismatchCount: 0 });
    expect(view.tenants[0]).toMatchObject({ tenantId: "t1", route: "SES_CANARY", reputation: { state: "WARNED", observedState: "RESTRICTED", domainsNeedingAttention: 1 }, domains: { verified: 1, total: 2 }, queued: 3, unknownAcceptance: 5 });
    expect(view.links.map(l => l.href)).toContain("/platform-admin/communications/reputation");
    // Never an address, a subject, a body or free-text error.
    expect(pg.statements.join("\n")).not.toMatch(/\b(recipient|subject|body|"error")\b/);
  });

  // 22 Dec 2026: the next daily domain check is created a day ahead (nextRunAt in the future); counted by
  // creation time it showed as "waiting, 23 h, Slow" although nothing was late.
  it("domain setup jobs: only due ones count, aged from when they became due", async () => {
    await getCommunicationsPlatformHealth();
    const sql = pg.statements.find(s => s.includes('from "CommunicationProvisioningJob"'))!;
    expect(sql).toContain(`state = 'PENDING' and "nextRunAt" <= now()`);
    expect(sql).toContain(`state = 'CLAIMED' and "leaseExpiresAt" <= now()`);
    expect(sql).not.toContain('"createdAt"');
  });

  // 28 Dec 2026: one that can't leave is put back a few minutes ahead each time, so it never looked late.
  it("sign-in email is aged from when it was made", async () => {
    await getCommunicationsPlatformHealth();
    const sql = pg.statements.find(s => s.includes(`from "PlatformMessageIntent" where route = 'SES' and status = 'QUEUED'`))!;
    expect(sql).toContain('min("createdAt") as oldest');
    expect(sql).not.toContain('"nextAttemptAt"');
  });

  it("the account counts as paused until Amazon accepts an email again", async () => {
    const paused = async (lastPaused: string | null, lastAccepted: string | null) => {
      pg.account = { lastPaused: lastPaused ? new Date(lastPaused) : null, lastAccepted: lastAccepted ? new Date(lastAccepted) : null };
      return (await getCommunicationsPlatformHealth()).quota?.accountPaused;
    };
    expect(await paused("2026-12-14T02:00:00Z", "2026-12-14T01:00:00Z")).toBe(true);
    expect(await paused("2026-12-14T02:00:00Z", null)).toBe(true);
    expect(await paused("2026-12-14T02:00:00Z", "2026-12-14T03:00:00Z")).toBe(false);
    expect(await paused(null, null)).toBe(false);
  });

  it("leaves out the list per workspace when only the totals are judged", async () => {
    const view = await getCommunicationsPlatformHealth({ workspaces: false });
    expect(view.tenants).toEqual([]);
    expect(pg.statements.some(s => s.includes('from "Tenant" t'))).toBe(false);
    expect(view.queues.length).toBeGreaterThan(0);
  });

  it("missing tables or no comm grant: not available (null), never zero", async () => {
    pg.commUsable = false;
    pg.missing = new Set(['public."PlatformMessageIntent"', 'public."CommunicationEventProjection"', 'public."CommunicationReputationSettings"', 'public."JobDeadLetter"', 'public."TenantEmailRouting"', 'public."CommunicationSendingState"']);
    const view = await getCommunicationsPlatformHealth();
    expect(view.service).toEqual({ readable: false, installed: true, heartbeats: null });
    expect(view.signInExpired).toBeNull();
    expect(view.queues.find(q => q.key === "platformIntents")).toMatchObject({ count: null, oldestAgeMs: null });
    expect(view.queues.find(q => q.key === "eventIntake")).toMatchObject({ count: null });
    expect(view.quota).toBeNull();
    expect(view.quarantine.projectionQuarantined).toBeNull();
    expect(view.quarantine.communicationDeadLetters24h).toBeNull();
    expect(view.stuck.platform).toBeNull();
    expect(pg.statements.some(s => s.includes("comm.service_heartbeat order by worker"))).toBe(false);
  });
});

describe("route", () => {
  it("Super Admin with a saved membership only; codes only; no-store", async () => {
    auth.requirePlatformAdmin.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    const signedOut = await healthRoute(new Request("http://x/api/platform-admin/communications/health"));
    expect(signedOut.status).toBe(401);
    expect(await signedOut.json()).toEqual({ code: "UNAUTHORIZED" });
    auth.requirePlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await healthRoute(new Request("http://x/api/platform-admin/communications/health"))).status).toBe(403);
    auth.requirePlatformAdmin.mockResolvedValueOnce({ id: "pa-1", isPlatformAdmin: true });
    actor.requireSavedPlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await healthRoute(new Request("http://x/api/platform-admin/communications/health"))).status).toBe(403);
    auth.requirePlatformAdmin.mockResolvedValueOnce({ id: "pa-1", isPlatformAdmin: true });
    const ok = await healthRoute(new Request("http://x/api/platform-admin/communications/health"));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    expect((await ok.json()).tenants).toHaveLength(1);
  });
});

describe("rendering", () => {
  it("shows readiness, not-available states and the shared-quota note", async () => {
    const view = (await getCommunicationsPlatformHealth()) as unknown as PlatformHealthView;
    const html = renderToStaticMarkup(createElement(HealthSummary, { view }));
    expect(html).toContain("Ready");
    expect(html).toContain("Not reporting");
    expect(html).toContain("80% used");
    expect(html).toContain("Not visible to the CRM");
    const table = renderToStaticMarkup(createElement(TenantHealthTable, { tenants: view.tenants }));
    expect(table).toContain("Trial");
    expect(table).toContain("would be restricted");
    expect(renderToStaticMarkup(createElement(TenantHealthTable, { tenants: [] }))).toContain("No workspace uses Communications email yet.");
  });
});
