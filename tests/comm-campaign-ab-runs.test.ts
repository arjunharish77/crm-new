import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P3 WP-3I: follow-up runs in the WP-3F engine (remainder waiting for its winner, the optional
// rule, resends on a finished campaign, no staleness rule), per-run budget families (P3-12), stable variant
// assignment with holdouts, one variant per chunk request, cancelling one follow-up run, sender-variant start
// checks and the follow-up approval recheck. Everything below the service is a stand-in; the native proof is
// scripts/comm-campaign-ab-resend-e2e.ts.

const m = vi.hoisted(() => ({
  approval: { ok: true, basis: "NO_POLICY", contentHash: "h" } as { ok: true; basis: string; contentHash: string } | { ok: false; reason: string },
  reputation: null as null | { tenantState: string; domainStates: Record<string, string> },
  calls: [] as string[],
  notified: [] as Array<{ kind: unknown }>,
  transitions: [] as Array<{ action: string }>,
}));

vi.mock("@/lib/server/communication-approvals", () => ({
  recheckRunApprovalForRun: vi.fn(async () => { m.calls.push("approval"); return m.approval; }),
  listCampaignApprovalRequests: vi.fn(async () => []),
  notifyUsers: vi.fn(async (_tx: unknown, _t: string, _ids: string[], message: { data: { kind: unknown } }) => { m.notified.push({ kind: message.data.kind }); }),
}));
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: vi.fn(async () => true) }));
vi.mock("@/lib/server/comm-gates", () => ({
  loadTenantCommunicationGateSnapshot: vi.fn(async () => ({ emergencyStop: false, tenantStatus: "ACTIVE", entitlements: { COMMUNICATIONS_EMAIL: { status: "ENABLED" }, COMMUNICATIONS_EMAIL_BULK: { status: "ENABLED" }, COMMUNICATIONS_EMAIL_CAMPAIGNS: { status: "ENABLED" } }, domainsEnabled: false, reputation: m.reputation })),
}));
vi.mock("@/lib/server/comm-reputation", () => ({ checkSendingAllowance: vi.fn(async () => ({ ok: true, state: "NORMAL", remaining: 100, dailyCap: 500 })) }));
vi.mock("@/lib/server/comm-credits", () => ({ loadCreditAccount: vi.fn(async () => ({ currency: "INR" })), findPriceVersion: vi.fn(async () => ({ id: "p1" })) }));
vi.mock("@/lib/server/date-format", () => ({ getTenantTimeZone: vi.fn(async () => "Asia/Kolkata") }));
vi.mock("@/lib/server/comm-rows", () => ({ lockTenantRow: vi.fn(async () => null), writeRow: vi.fn() }));
vi.mock("@/lib/server/communication-campaigns", () => ({
  applySystemCampaignTransition: vi.fn(async (_tx: unknown, _t: string, _c: string, action: string) => { m.transitions.push({ action }); return { status: "RUNNING", lockVersion: 2 }; }),
  failMissedOneTimeCampaign: vi.fn(),
}));
vi.mock("@/lib/server/communication-audience-expansion", () => ({ loadExecutionOwner: vi.fn() }));
vi.mock("@/lib/server/comm-send-intent", () => ({ createSendIntent: vi.fn(), SendIntentError: class extends Error {} }));

import { campaignContentHash } from "@/lib/communication-campaigns/version";
import { abBucket, addressHashForBucket, assignBucket } from "@/lib/communication-campaigns/ab-test";
import { cancelRuns, recheckFollowUpApproval, runStartChecks, type VersionFacts } from "@/lib/server/communication-campaign-run-control";
import { chunkIntentRequest, startCampaignRun } from "@/lib/server/communication-campaign-execution";
import { assignVariantsBatch, budgetRootRunId, creditsUsedByRunFamily, ensureRemainderRun, runBudgetRemaining } from "@/lib/server/communication-campaign-followups";

const SEED = "c".repeat(64);
const AB = { schema: 1, testPercent: 20, metric: "CLICKS", windowHours: 24, winnerRule: "MANUAL", seed: SEED };
const VERSION = {
  category: "MARKETING",
  variants: [{ key: "A", weight: 50, senderIdentityId: "s1", templateId: "tA", subject: "Spring" }, { key: "B", weight: 50, senderIdentityId: "s2", templateId: "tB", subject: "New this spring" }],
  body: "", caps: { maxRecipients: null, budgetCredits: 500 }, schedule: { missedRunPolicy: null }, trackingMode: "ON", utmDefaults: {}, abTest: AB,
};
let version: Record<string, unknown> = VERSION;

type Handler = (sql: string, params: unknown[]) => { rows: any[]; rowCount?: number } | undefined;
function fakeTx(handler: Handler = () => undefined) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  return {
    statements,
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      const custom = handler(sql, params);
      if (custom) return { rowCount: custom.rows.length, ...custom };
      if (/from "MarketingCampaignVersion"/.test(sql)) return { rows: [{ id: "v1", content: version, contentHash: campaignContentHash(version) }], rowCount: 1 };
      if (/from "SenderIdentity"/.test(sql)) return { rows: [{ domainId: params[1] === "s2" ? "d2" : "d1" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }),
  };
}
const events = (t: ReturnType<typeof fakeTx>) => t.statements.filter(s => /insert into "MarketingCampaignRunEvent"/.test(s.sql)).map(s => s.params[4]);

beforeEach(() => {
  version = VERSION;
  Object.assign(m, { approval: { ok: true, basis: "NO_POLICY", contentHash: "h" }, reputation: null, calls: [], notified: [], transitions: [] });
});

describe("start checks with sender variants (spec §14 permits them)", () => {
  it("every variant's sending domain passes the gate; a restricted second domain holds the run", async () => {
    expect(await runStartChecks(fakeTx() as never, { tenantId: "t1", campaignId: "c1", versionId: "v1", now: new Date() })).toEqual({ ok: true, domainId: "d1" });
    m.reputation = { tenantState: "NORMAL", domainStates: { d2: "RESTRICTED" } };
    expect(await runStartChecks(fakeTx() as never, { tenantId: "t1", campaignId: "c1", versionId: "v1", now: new Date() })).toEqual({ ok: false, reason: "DOMAIN_REPUTATION_RESTRICTED" });
  });
});

describe("follow-up approval recheck", () => {
  const campaignTx = (status: string) => fakeTx(sql => (/from "MarketingCampaign" where/.test(sql) ? { rows: [{ status, approvedVersionId: "v1", approvalBasis: "NO_POLICY", approvedBy: null, engine: "COMM_V1" }] } : undefined));
  it("a COMPLETED or PARTIAL campaign still counts as approved for its approved version (same hash checks)", async () => {
    expect(await recheckFollowUpApproval(campaignTx("COMPLETED") as never, { tenantId: "t1", campaignId: "c1", runVersionId: "v1" })).toMatchObject({ ok: true });
    expect(await recheckFollowUpApproval(campaignTx("PARTIAL") as never, { tenantId: "t1", campaignId: "c1", runVersionId: "v1" })).toMatchObject({ ok: true });
    expect(m.calls).toEqual([]);
  });
  it("a tampered version is refused; other states use the WP-3H recheck", async () => {
    const tampered = fakeTx(sql => {
      if (/from "MarketingCampaign" where/.test(sql)) return { rows: [{ status: "COMPLETED", approvedVersionId: "v1", approvalBasis: "NO_POLICY", approvedBy: null, engine: "COMM_V1" }] };
      if (/from "MarketingCampaignVersion"/.test(sql)) return { rows: [{ id: "v1", content: VERSION, contentHash: "0".repeat(64) }] };
      return undefined;
    });
    expect(await recheckFollowUpApproval(tampered as never, { tenantId: "t1", campaignId: "c1", runVersionId: "v1" })).toMatchObject({ ok: false });
    m.approval = { ok: false, reason: "CAMPAIGN_NOT_APPROVED" };
    expect(await recheckFollowUpApproval(campaignTx("CANCELLED") as never, { tenantId: "t1", campaignId: "c1", runVersionId: "v1" })).toEqual({ ok: false, reason: "CAMPAIGN_NOT_APPROVED" });
    expect(m.calls).toEqual(["approval"]);
  });
});

describe("follow-up runs start from DUE (remainder, resend)", () => {
  const now = new Date("2026-12-14T10:00:00Z");
  const campaignRow = (status: string) => ({ id: "c1", name: "Spring", status, approvedVersionId: "v1", createdBy: "u1", submittedBy: "u1", recurrence: null, nextOccurrenceAt: null });
  function followTx(run: Record<string, unknown>, campaignStatus: string, extra: Handler = () => undefined) {
    return fakeTx((sql, params) => {
      const custom = extra(sql, params);
      if (custom) return custom;
      if (/from "MarketingCampaignRun" r where/.test(sql)) return { rows: [run] };
      if (/from "MarketingCampaign"\s+where "tenantId" = \$1 and id = \$2 and engine/.test(sql)) return { rows: [campaignRow(campaignStatus)] };
      if (/from "MarketingCampaign" where "tenantId" = \$1 and id = \$2/.test(sql)) return { rows: [{ status: campaignStatus, approvedVersionId: "v1", approvalBasis: "NO_POLICY", approvedBy: null, engine: "COMM_V1" }] };
      return undefined;
    });
  }
  const remainder = (reasons: Record<string, unknown>) => ({ id: "rem1", tenantId: "t1", campaignId: "c1", versionId: "v1", kind: "REMAINDER", parentRunId: "test1", status: "DUE",
    scheduledFor: new Date(now.getTime() - 3 * 86_400_000), releaseAt: new Date(now.getTime() - 60_000), cursor: null,
    reasons: { held: 800, ab: { windowEndsAt: new Date(now.getTime() - 60_000).toISOString(), metric: "CLICKS", windowHours: 24 }, ...reasons } });

  it("a remainder without a winner (author picks): parked, the author asked, nothing materialized", async () => {
    const t = followTx(remainder({}), "RUNNING");
    expect(await startCampaignRun(t as never, "t1", "rem1", now)).toEqual({ kind: "AWAITING_WINNER", reason: null });
    const park = t.statements.find(s => /set "releaseAt" = now\(\) \+ interval '100 years'/.test(s.sql));
    expect(park).toBeTruthy();
    expect(events(t)).toEqual(["AWAITING_WINNER"]);
    expect(m.notified).toEqual([{ kind: "COMM_CAMPAIGN_AB_PICK_WINNER" }]);
    expect(t.statements.some(s => /insert into "MarketingCampaignRecipient"/.test(s.sql))).toBe(false);
    expect(m.calls).toEqual([]);
  });

  it("the optional rule picks the strictly highest click rate at window end, labelled 'not proof', then materializes the held rows", async () => {
    version = { ...VERSION, abTest: { ...AB, winnerRule: "HIGHEST_RATE" } };
    const t = followTx(remainder({}), "RUNNING", sql => {
      if (/group by "variantKey"/.test(sql)) return { rows: [{ key: "A", n: 100 }, { key: "B", n: 100 }] };
      if (/group by o."campaignVariantKey"/.test(sql)) return { rows: [{ key: "A", dispatched: 100, delivered: 100, opens: 30, clicks: 8 }, { key: "B", dispatched: 100, delivered: 100, opens: 30, clicks: 12 }] };
      if (/status = 'HELD' and eligibility = 'ELIGIBLE' and \(\$3::text is null or id > \$3\)/.test(sql)) return { rows: [{ id: "h1" }, { id: "h2" }] };
      if (/select id, "variantKey" from "MarketingCampaignRecipient"/.test(sql)) return { rows: [{ id: "h1", variantKey: null }, { id: "h2", variantKey: null }] };
      if (/insert into "MarketingCampaignRecipient"/.test(sql)) return { rows: [], rowCount: 2 };
      return undefined;
    });
    expect(await startCampaignRun(t as never, "t1", "rem1", now)).toEqual({ kind: "STARTED" });
    const winner = JSON.parse(String(t.statements.find(s => /set reasons = \$3::jsonb/.test(s.sql))!.params[2])).winner;
    expect(winner).toMatchObject({ variantKey: "B", method: "RULE", label: "Selected by rule (highest click rate after 24 hours), not proof that it is better." });
    const insert = t.statements.find(s => /insert into "MarketingCampaignRecipient"/.test(s.sql))!;
    expect(insert.params[4]).toEqual(["B", "B"]);
    expect(events(t)).toEqual(["WINNER_SELECTED", "STARTED", "MATERIALIZED"]);
    const started = t.statements.find(s => /set status = 'EXPANDING', cursor = \$3::jsonb/.test(s.sql))!;
    expect(JSON.parse(String(started.params[2])).phase).toBe("EXPANDED");
    expect(m.transitions).toEqual([]);
  });

  it("a resend of a COMPLETED campaign starts (no staleness rule, no campaign transition) from the parent's non-openers", async () => {
    version = { ...VERSION, abTest: undefined, variants: [VERSION.variants[0]] };
    const run = { id: "rs1", tenantId: "t1", campaignId: "c1", versionId: "v1", kind: "RESEND", parentRunId: "p1", status: "DUE",
      scheduledFor: new Date(now.getTime() - 4 * 86_400_000), releaseAt: new Date(now.getTime() - 4 * 86_400_000), cursor: null, reasons: { basis: "NOT_OPENED" } };
    const t = followTx(run, "COMPLETED", sql => {
      if (/where "tenantId" = \$1 and \(id = \$2 or \("parentRunId" = \$2 and kind = 'RESEND'\)\)/.test(sql)) return { rows: [{ id: "p1" }, { id: "rs1" }] };
      if (/select p.id from "MarketingCampaignRecipient" p/.test(sql)) return { rows: [{ id: "x1" }] };
      if (/select id, "variantKey" from "MarketingCampaignRecipient"/.test(sql)) return { rows: [{ id: "x1", variantKey: "A" }] };
      if (/insert into "MarketingCampaignRecipient"/.test(sql)) return { rows: [], rowCount: 1 };
      return undefined;
    });
    expect(await startCampaignRun(t as never, "t1", "rs1", now)).toEqual({ kind: "STARTED" });
    const source = t.statements.find(s => /select p.id from "MarketingCampaignRecipient" p/.test(s.sql))!;
    expect(source.sql).toMatch(/"deliveryState" = 'DELIVERED'/);
    expect(source.sql).toMatch(/fo."deliveryState" in \('BOUNCED', 'COMPLAINED'\)/);
    expect(source.params[3]).toEqual(["p1", "rs1"]);
    expect(source.params[4]).toEqual(["OPEN", "CLICK"]);
    expect(m.transitions).toEqual([]);
  });

  it("a resend whose campaign was cancelled is cancelled; a remainder needs a RUNNING campaign", async () => {
    const run = { id: "rs1", tenantId: "t1", campaignId: "c1", versionId: "v1", kind: "RESEND", parentRunId: "p1", status: "DUE", scheduledFor: now, releaseAt: now, cursor: null, reasons: { basis: "NOT_OPENED" } };
    expect(await startCampaignRun(followTx(run, "CANCELLED") as never, "t1", "rs1", now)).toEqual({ kind: "CANCELLED", reason: "CAMPAIGN_NOT_STARTABLE" });
    expect(await startCampaignRun(followTx(remainder({ winner: { variantKey: "A" } }), "COMPLETED") as never, "t1", "rem1", now)).toEqual({ kind: "CANCELLED", reason: "CAMPAIGN_NOT_STARTABLE" });
  });

  it("held when the run-start re-checks fail", async () => {
    m.reputation = { tenantState: "PAUSED", domainStates: {} };
    const t = followTx(remainder({ winner: { variantKey: "A" } }), "RUNNING");
    expect(await startCampaignRun(t as never, "t1", "rem1", now)).toEqual({ kind: "HELD", reason: "REPUTATION_PAUSED" });
    expect(m.notified).toEqual([{ kind: "COMM_CAMPAIGN_RUN_HELD" }]);
  });
});

describe("per-run budget (P3-12)", () => {
  it("a run's budget family is its root run and every follow-up below it", async () => {
    const t = fakeTx(sql => {
      if (/with recursive up as/.test(sql)) return { rows: [{ id: "root1" }] };
      if (/with recursive fam as/.test(sql)) return { rows: [{ used: "120" }] };
      return undefined;
    });
    expect(await budgetRootRunId(t as never, "t1", "rs1")).toBe("root1");
    expect(await creditsUsedByRunFamily(t as never, "t1", "root1")).toBe(120);
    expect(await runBudgetRemaining(t as never, "t1", "rs1", 500)).toBe(380);
    expect(await runBudgetRemaining(t as never, "t1", "rs1", null)).toBeNull();
    const family = t.statements.find(s => /with recursive fam as/.test(s.sql))!;
    // Per run, never per version: the family is walked by parentRunId from the root.
    expect(family.sql).toMatch(/r."parentRunId" = fam.id/);
    expect(family.sql).not.toMatch(/"versionId"/);
  });
  it("the execution engine no longer sums the whole version", async () => {
    const { readFileSync } = await import("fs");
    const text = readFileSync(`${process.cwd()}/src/lib/server/communication-campaign-execution.ts`, "utf8");
    expect(text).not.toMatch(/creditsUsedByVersion/);
    expect(text).toMatch(/runBudgetRemaining\(tx, tenantId, runId, facts.budgetCredits\)/);
  });
});

describe("variant assignment and chunks", () => {
  it("assigns stable buckets after eligibility: test rows keep READY with their variant, the rest are HELD", async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ id: `r${i}`, normalizedAddress: `p${i}@example.org` }));
    const t = fakeTx(sql => (/order by id limit \$3 for update/.test(sql) ? { rows } : undefined));
    expect(await assignVariantsBatch(t as never, { tenantId: "t1", id: "run1" }, AB as never, ["A", "B"], 1000)).toEqual({ done: true, assigned: 50 });
    const update = t.statements.find(s => /set bucket = x.bucket, "variantKey" = x.vk, status = x.status/.test(s.sql))!;
    const [ids, buckets, keys, statuses] = update.params.slice(2) as [string[], number[], Array<string | null>, string[]];
    ids.forEach((id, i) => {
      const expected = assignBucket(abBucket({ runId: "run1", addressHash: addressHashForBucket(`p${i}@example.org`), seed: SEED }), { variantKeys: ["A", "B"], testPercent: 20 });
      expect(buckets[i]).toBe(abBucket({ runId: "run1", addressHash: addressHashForBucket(`p${i}@example.org`), seed: SEED }));
      expect([keys[i], statuses[i]]).toEqual(expected.phase === "TEST" ? [expected.variantKey, "READY"] : [null, "HELD"]);
    });
    expect(t.statements[0].sql).toMatch(/status = 'READY' and eligibility = 'ELIGIBLE' and "variantKey" is null/);
  });
  it("a full batch is not done (bounded; the next turn continues)", async () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({ id: `r${i}`, normalizedAddress: `q${i}@example.org` }));
    expect(await assignVariantsBatch(fakeTx(sql => (/for update/.test(sql) ? { rows } : undefined)) as never, { tenantId: "t1", id: "run1" }, AB as never, ["A", "B"], 3)).toEqual({ done: false, assigned: 3 });
  });
  it("one variant per chunk request: its template, subject and sender, and the variant on the campaign field", () => {
    const facts = { versionId: "v1", content: VERSION, senderIdentityId: "s1", templateId: "tA", subject: "Spring", body: "", trackingMode: "ON", utm: {}, maxRecipients: null, budgetCredits: null,
      quietHours: null, missedRunPolicy: null, recurring: false, variants: [{ key: "A", senderIdentityId: "s1", templateId: "tA", subject: "Spring" }, { key: "B", senderIdentityId: "s2", templateId: null, subject: "New this spring" }], abTest: AB } as unknown as VersionFacts;
    const recipients = [{ entityType: "LEAD" as const, entityId: "l1", normalizedAddress: "a@example.org" }];
    expect(chunkIntentRequest({ runId: "r1", facts, purposeKey: null, idempotencyKey: "cr:r1:2", recipients, variantKey: "B" })).toMatchObject({ senderId: "s2", subject: "New this spring", campaign: { runId: "r1", variantKey: "B" } });
    expect(chunkIntentRequest({ runId: "r1", facts, purposeKey: null, idempotencyKey: "cr:r1:1", recipients, variantKey: "A" })).toMatchObject({ senderId: "s1", templateId: "tA", campaign: { variantKey: "A" } });
  });
  it("the remainder run: one per test run, released at the end of the window; none without held rows or for a full split", async () => {
    const now = new Date("2026-12-14T10:00:00Z");
    const facts = { abTest: AB, variants: [] } as unknown as VersionFacts;
    const run = { tenantId: "t1", id: "test1", campaignId: "c1", versionId: "v1", executionOwnerId: "u1" };
    const t = fakeTx(sql => {
      if (/status = 'HELD' and eligibility = 'ELIGIBLE'/.test(sql)) return { rows: [{ n: 800 }] };
      if (/insert into "MarketingCampaignRun"/.test(sql)) return { rows: [{ id: "rem1" }] };
      return undefined;
    });
    const created = await ensureRemainderRun(t as never, run, facts, now);
    expect(created).toMatchObject({ held: 800, windowEndsAt: "2026-12-15T10:00:00.000Z" });
    const insert = t.statements.find(s => /insert into "MarketingCampaignRun"/.test(s.sql))!;
    expect(insert.sql).toMatch(/'REMAINDER'/);
    expect(insert.params[5]).toBe("remainder:test1");
    expect(insert.params[8]).toBe("2026-12-15T10:00:00.000Z");
    expect(events(t)).toEqual(["AWAITING_WINNER"]);
    expect(await ensureRemainderRun(fakeTx(sql => (/status = 'HELD'/.test(sql) ? { rows: [{ n: 0 }] } : undefined)) as never, run, facts, now)).toBeNull();
    expect(await ensureRemainderRun(fakeTx() as never, run, { abTest: { ...AB, testPercent: 100 }, variants: [] } as unknown as VersionFacts, now)).toBeNull();
  });
});

describe("cancelling one follow-up run", () => {
  it("only the ids given, DUE included, with reason RUN_CANCELLED", async () => {
    const t = fakeTx(sql => (/status in \('DUE', 'PENDING'/.test(sql) ? { rows: [{ id: "rs1", from: "DUE" }] } : undefined));
    expect(await cancelRuns(t as never, { tenantId: "t1", id: "c1" }, ["rs1"], { actorId: "u1" })).toEqual({ runs: 1, parked: 0, cancelled: 0 });
    const listing = t.statements.find(s => /status in \('DUE', 'PENDING'/.test(s.sql))!;
    expect(listing.params[2]).toEqual(["rs1"]);
    expect(t.statements.some(s => /set status = 'CANCELLED', "statusReason" = \$3/.test(s.sql) && s.params[2] === "RUN_CANCELLED")).toBe(true);
    expect(events(t)).toEqual(["CANCELLED"]);
  });
});
