import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P3 WP-3F: run start re-checks (order and hold reasons), the start transitions of a DUE run
// (started / held / skipped / cancelled / left for a paused campaign), and pause / cancel / resume (park and
// cancel only unclaimed queued messages, release through the claim-safe writer, resume re-checks).
// Everything below the service is a stand-in; the native proof is scripts/comm-campaign-execution-e2e.ts.

const m = vi.hoisted(() => ({
  approval: { ok: true, basis: "NO_POLICY", contentHash: "h" } as { ok: true; basis: string; contentHash: string } | { ok: false; reason: string },
  marketing: true,
  entitlements: {} as Record<string, { status: string }>,
  reputation: null as null | { tenantState: string; domainStates: Record<string, string> },
  allowance: { ok: true, state: "NORMAL", remaining: 100, dailyCap: 500 } as Record<string, unknown>,
  account: { currency: "INR", includedQuotaPerPeriod: 1000, postpaidEnabled: false, postpaidCapCredits: 0 } as Record<string, unknown> | null,
  price: { id: "p1" } as Record<string, unknown> | null,
  calls: [] as string[],
  locked: new Map<string, { status: string }>(),
  written: [] as Array<{ id: string; status: string; errorCode?: string | null }>,
  notified: [] as Array<{ kind: unknown }>,
  transitions: [] as Array<{ action: string }>,
  missed: [] as string[],
}));

vi.mock("@/lib/server/communication-approvals", () => ({
  recheckRunApprovalForRun: vi.fn(async () => { m.calls.push("approval"); return m.approval; }),
  notifyUsers: vi.fn(async (_tx: unknown, _t: string, _ids: string[], message: { data: { kind: unknown } }) => { m.notified.push({ kind: message.data.kind }); }),
}));
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: vi.fn(async () => { m.calls.push("module"); return m.marketing; }) }));
vi.mock("@/lib/server/comm-gates", () => ({
  loadTenantCommunicationGateSnapshot: vi.fn(async () => { m.calls.push("gate"); return { emergencyStop: false, tenantStatus: "ACTIVE", entitlements: m.entitlements, domainsEnabled: false, reputation: m.reputation }; }),
}));
vi.mock("@/lib/server/comm-reputation", () => ({ checkSendingAllowance: vi.fn(async () => { m.calls.push("allowance"); return m.allowance; }) }));
vi.mock("@/lib/server/comm-credits", () => ({
  loadCreditAccount: vi.fn(async () => { m.calls.push("account"); return m.account; }),
  findPriceVersion: vi.fn(async () => { m.calls.push("price"); return m.price; }),
}));
vi.mock("@/lib/server/date-format", () => ({ getTenantTimeZone: vi.fn(async () => "Asia/Kolkata") }));
vi.mock("@/lib/server/comm-rows", () => ({
  lockTenantRow: vi.fn(async (_tx: unknown, id: string) => { const row = m.locked.get(id); return row ? { id, tenantId: "t1", status: row.status, claimId: null, generation: 0, creditReservationId: `r-${id}`, scope: "TENANT" } : null; }),
  writeRow: vi.fn(async (_tx: unknown, row: { id: string }, patch: { status: string; errorCode?: string | null }) => { m.written.push({ id: row.id, ...patch }); return { status: patch.status }; }),
}));
vi.mock("@/lib/server/communication-campaigns", () => ({
  applySystemCampaignTransition: vi.fn(async (_tx: unknown, _t: string, _c: string, action: string) => { m.transitions.push({ action }); return { status: "RUNNING", lockVersion: 2 }; }),
  failMissedOneTimeCampaign: vi.fn(async (_tx: unknown, _t: string, campaignId: string) => { m.missed.push(campaignId); return { status: "FAILED", lockVersion: 3 }; }),
}));
vi.mock("@/lib/server/communication-audience-expansion", () => ({ loadExecutionOwner: vi.fn() }));
vi.mock("@/lib/server/comm-send-intent", () => ({ createSendIntent: vi.fn(), SendIntentError: class extends Error {} }));

import { onCampaignCancelled, onCampaignPaused, onCampaignResumed, runStartChecks } from "@/lib/server/communication-campaign-run-control";
import { startCampaignRun } from "@/lib/server/communication-campaign-execution";
import { INLINE_CANCEL_LIMIT } from "@/lib/communication-campaigns/execution";

const ON = { status: "ENABLED" };
const ALL_ON = { COMMUNICATIONS_EMAIL: ON, COMMUNICATIONS_EMAIL_BULK: ON, COMMUNICATIONS_EMAIL_CAMPAIGNS: ON };
const VERSION = { variants: [{ key: "A", senderIdentityId: "s1", templateId: null, subject: "Hi" }], body: "Hello", caps: { maxRecipients: null, budgetCredits: null }, schedule: { missedRunPolicy: null }, trackingMode: "ON", utmDefaults: {} };

type Handler = (sql: string, params: unknown[]) => { rows: any[]; rowCount?: number } | undefined;
function fakeTx(handler: Handler = () => undefined) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  return {
    statements,
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      const custom = handler(sql, params);
      if (custom) return { rowCount: custom.rows.length, ...custom };
      if (/from "MarketingCampaignVersion"/.test(sql)) return { rows: [{ content: VERSION }], rowCount: 1 };
      if (/from "SenderIdentity"/.test(sql)) return { rows: [{ domainId: "d1" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }),
  };
}

beforeEach(() => {
  Object.assign(m, {
    approval: { ok: true, basis: "NO_POLICY", contentHash: "h" }, marketing: true, entitlements: { ...ALL_ON }, reputation: null,
    allowance: { ok: true, state: "NORMAL", remaining: 100, dailyCap: 500 }, account: { currency: "INR", includedQuotaPerPeriod: 1000, postpaidEnabled: false, postpaidCapCredits: 0 },
    price: { id: "p1" }, calls: [], locked: new Map(), written: [], notified: [], transitions: [], missed: [],
  });
});

const check = (tx = fakeTx()) => runStartChecks(tx as never, { tenantId: "t1", campaignId: "c1", versionId: "v1", now: new Date() });

describe("run start re-checks (spec §14; WP-3H, WP-A, WP-3K, WP-I)", () => {
  it("all pass: ok with the sender's domain; checked in order", async () => {
    expect(await check()).toEqual({ ok: true, domainId: "d1" });
    expect(m.calls).toEqual(["approval", "module", "gate", "allowance", "account", "price"]);
  });
  it("an invalidated or changed approval holds first (nothing else is read)", async () => {
    m.approval = { ok: false, reason: "APPROVAL_INCOMPLETE" };
    expect(await check()).toEqual({ ok: false, reason: "APPROVAL_INCOMPLETE" });
    expect(m.calls).toEqual(["approval"]);
  });
  it("MARKETING off, campaigns key off, emergency stop, reputation", async () => {
    m.marketing = false;
    expect(await check()).toEqual({ ok: false, reason: "MODULE_DISABLED" });
    m.marketing = true;
    m.entitlements = { COMMUNICATIONS_EMAIL: ON, COMMUNICATIONS_EMAIL_BULK: ON };
    expect(await check()).toEqual({ ok: false, reason: "FEATURE_DISABLED" });
    m.entitlements = { ...ALL_ON };
    m.reputation = { tenantState: "PAUSED", domainStates: {} };
    expect(await check()).toEqual({ ok: false, reason: "REPUTATION_PAUSED" });
    m.reputation = { tenantState: "NORMAL", domainStates: { d1: "RESTRICTED" } };
    expect(await check()).toEqual({ ok: false, reason: "DOMAIN_REPUTATION_RESTRICTED" });
  });
  it("WP-3K allowance: a reputation refusal holds; a full warm-up cap does not (dispatch waits for it)", async () => {
    m.allowance = { ok: false, code: "REPUTATION_RESTRICTED", state: "RESTRICTED", remaining: 0, dailyCap: null, until: "RESTORE_BY_SUPER_ADMIN" };
    expect(await check()).toEqual({ ok: false, reason: "REPUTATION_RESTRICTED" });
    m.allowance = { ok: false, code: "DAILY_CAP_EXCEEDED", state: "NORMAL", remaining: 0, dailyCap: 500, until: "ROLLING_24H" };
    expect(await check()).toEqual({ ok: true, domainId: "d1" });
  });
  it("credits: an account and a price in force (unknown price is never free)", async () => {
    m.price = null;
    expect(await check()).toEqual({ ok: false, reason: "PRICE_NOT_CONFIGURED" });
    m.account = null;
    expect(await check()).toEqual({ ok: false, reason: "CREDIT_ACCOUNT_MISSING" });
  });
});

describe("a DUE run starts, is held, skipped or cancelled", () => {
  const now = new Date("2026-12-14T10:00:00Z");
  const runRow = (over: Record<string, unknown> = {}) => ({ id: "run1", tenantId: "t1", campaignId: "c1", versionId: "v1", kind: "ONE_TIME", status: "DUE", scheduledFor: new Date(now.getTime() - 60_000), releaseAt: new Date(now.getTime() - 60_000), reasons: {}, ...over });
  const campaignRow = (over: Record<string, unknown> = {}) => ({ id: "c1", name: "Spring", status: "SCHEDULED", approvedVersionId: "v1", createdBy: "u1", submittedBy: "u1", recurrence: null, nextOccurrenceAt: null, ...over });
  const tx = (run: Record<string, unknown> | null, campaign: Record<string, unknown> | null) => fakeTx(sql => {
    if (/from "MarketingCampaignRun" r where/.test(sql)) return { rows: run ? [run] : [] };
    if (/from "MarketingCampaign"\s+where/.test(sql)) return { rows: campaign ? [campaign] : [] };
    return undefined;
  });
  const runUpdates = (t: ReturnType<typeof fakeTx>) => t.statements.filter(s => /^update "MarketingCampaignRun"/.test(s.sql));
  const events = (t: ReturnType<typeof fakeTx>) => t.statements.filter(s => /insert into "MarketingCampaignRunEvent"/.test(s.sql)).map(s => s.params[4]);

  it("started: the campaign moves to RUNNING (occurrence_started) and the run to PENDING", async () => {
    const t = tx(runRow(), campaignRow());
    expect(await startCampaignRun(t as never, "t1", "run1", now)).toEqual({ kind: "STARTED" });
    expect(m.transitions).toEqual([{ action: "occurrence_started" }]);
    expect(runUpdates(t).at(-1)!.sql).toMatch(/status = 'PENDING'/);
    expect(events(t)).toEqual(["STARTED"]);
  });
  it("a launch run of a RUNNING campaign starts without another campaign transition", async () => {
    const t = tx(runRow({ reasons: { launchedBy: "u1" } }), campaignRow({ status: "RUNNING" }));
    expect((await startCampaignRun(t as never, "t1", "run1", now)).kind).toBe("STARTED");
    expect(m.transitions).toEqual([]);
  });
  it("held with the first failing check's reason; people notified; the campaign stays as it is", async () => {
    m.approval = { ok: false, reason: "APPROVAL_INCOMPLETE" };
    const t = tx(runRow(), campaignRow());
    expect(await startCampaignRun(t as never, "t1", "run1", now)).toEqual({ kind: "HELD", reason: "APPROVAL_INCOMPLETE" });
    expect(runUpdates(t)[0].sql).toMatch(/status = 'HELD'/);
    expect(runUpdates(t)[0].params).toContain("APPROVAL_INCOMPLETE");
    expect(m.notified).toEqual([{ kind: "COMM_CAMPAIGN_RUN_HELD" }]);
    expect(m.transitions).toEqual([]);
  });
  it("stale (Q8): skipped; a one-time campaign with nothing left fails OCCURRENCE_MISSED", async () => {
    const t = tx(runRow({ scheduledFor: new Date(now.getTime() - 31 * 60_000) }), campaignRow());
    expect(await startCampaignRun(t as never, "t1", "run1", now)).toEqual({ kind: "SKIPPED", reason: "MISSED_AFTER_GRACE" });
    expect(m.missed).toEqual(["c1"]);
    expect(m.calls).toEqual([]);
  });
  it("a run delayed by quiet hours counts its grace from the end of quiet hours", async () => {
    const t = tx(runRow({ scheduledFor: new Date(now.getTime() - 9 * 3600_000), releaseAt: new Date(now.getTime() - 60_000), reasons: { quietHoursDeferred: true } }), campaignRow());
    expect((await startCampaignRun(t as never, "t1", "run1", now)).kind).toBe("STARTED");
  });
  it("a paused campaign's run waits (stays DUE); a cancelled or finished campaign's run is cancelled", async () => {
    expect(await startCampaignRun(tx(runRow(), campaignRow({ status: "PAUSED" })) as never, "t1", "run1", now)).toEqual({ kind: "NOT_CLAIMED", reason: "CAMPAIGN_PAUSED" });
    const t = tx(runRow(), campaignRow({ status: "COMPLETED" }));
    expect(await startCampaignRun(t as never, "t1", "run1", now)).toEqual({ kind: "CANCELLED", reason: "CAMPAIGN_NOT_STARTABLE" });
    expect(await startCampaignRun(tx(null, campaignRow()) as never, "t1", "run1", now)).toEqual({ kind: "NOT_CLAIMED" });
  });
});

describe("pause, cancel and resume (spec §14: pending work only)", () => {
  const ids = (n: number, prefix = "o") => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
  function controlTx(parked: string[], runs: Array<{ id: string; pausedFrom?: string; versionId?: string }>) {
    return fakeTx(sql => {
      if (/^update "MarketingCampaignRun" set status = 'PAUSED'/.test(sql)) return { rows: runs.map(r => ({ id: r.id, pausedFrom: "DISPATCHING" })) };
      if (/from "MarketingCampaignRun"\s+where "tenantId" = \$1 and "campaignId" = \$2 and status in \('DUE', 'PENDING', 'EXPANDING', 'DISPATCHING', 'PAUSED', 'HELD'\)/.test(sql)) return { rows: runs.map(r => ({ id: r.id, from: "DISPATCHING" })) };
      if (/from "MarketingCampaignRun" where "tenantId" = \$1 and "campaignId" = \$2 and status = 'PAUSED'/.test(sql)) return { rows: runs.map(r => ({ id: r.id, versionId: r.versionId ?? "v1", pausedFrom: r.pausedFrom ?? "DISPATCHING" })) };
      if (/^update "CommunicationOutbox" set "nextAttemptAt"/.test(sql)) return { rows: parked.map(id => ({ id })) };
      return undefined;
    });
  }

  it("pause: runs PAUSED (remembering where), queued messages parked, unclaimed ones cancelled through the claim-safe writer (credits released), their recipients READY", async () => {
    const parked = ids(5);
    for (const id of parked) m.locked.set(id, { status: "QUEUED" });
    m.locked.set("o2", { status: "SENDING" }); // claimed meanwhile: never touched
    m.locked.delete("o4"); // locked by a claim in progress (skip locked): not cancelled here
    const t = controlTx(parked, [{ id: "run1" }]);
    const summary = await onCampaignPaused(t as never, { tenantId: "t1", id: "c1" }, { actorId: "u1" });
    expect(summary).toEqual({ runs: 1, parked: 5, cancelled: 3 });
    expect(m.written).toEqual(["o0", "o1", "o3"].map(id => ({ id, status: "CANCELLED", errorCode: "CAMPAIGN_PAUSED", clearLease: true })));
    const reset = t.statements.find(s => /^update "MarketingCampaignRecipient" set status = 'READY'/.test(s.sql))!;
    expect(reset.params[1]).toEqual(["o0", "o1", "o3"]);
    expect(t.statements.some(s => /insert into "MarketingCampaignRunEvent"/.test(s.sql) && s.params[4] === "PAUSED")).toBe(true);
  });

  it("pause cancels at most INLINE_CANCEL_LIMIT in the person's transaction; the rest stay parked for the release job", async () => {
    const parked = ids(INLINE_CANCEL_LIMIT + 50);
    for (const id of parked) m.locked.set(id, { status: "QUEUED" });
    const summary = await onCampaignPaused(controlTx(parked, [{ id: "run1" }]) as never, { tenantId: "t1", id: "c1" }, { actorId: "u1" });
    expect(summary).toEqual({ runs: 1, parked: INLINE_CANCEL_LIMIT + 50, cancelled: INLINE_CANCEL_LIMIT });
  });

  it("cancel: runs CANCELLED, queued messages cancelled (CAMPAIGN_CANCELLED), every undispatched recipient CANCELLED, open chunks closed", async () => {
    const parked = ids(2);
    for (const id of parked) m.locked.set(id, { status: "QUEUED" });
    const t = controlTx(parked, [{ id: "run1" }]);
    expect(await onCampaignCancelled(t as never, { tenantId: "t1", id: "c1" }, { actorId: "u1", reason: "wrong list" })).toEqual({ runs: 1, parked: 2, cancelled: 2 });
    expect(m.written.map(w => w.errorCode)).toEqual(["CAMPAIGN_CANCELLED", "CAMPAIGN_CANCELLED"]);
    // WP-3I: the same statement serves the whole campaign (DUE runs left to the 0190 trigger) and one follow-up run.
    const listing = t.statements.find(s => /status in \('DUE', 'PENDING'/.test(s.sql))!;
    expect(listing.params[2]).toBeNull();
    expect(listing.sql).toMatch(/\$3::text\[\] is not null or status <> 'DUE'/);
    expect(t.statements.some(s => /set status = 'CANCELLED', "statusReason" = \$3/.test(s.sql) && s.params[2] === "CAMPAIGN_CANCELLED")).toBe(true);
    expect(t.statements.some(s => /"MarketingCampaignRecipient" set status = 'CANCELLED'[\s\S]*status in \('READY', 'PENDING'\)/.test(s.sql))).toBe(true);
    expect(t.statements.some(s => /"MarketingCampaignDispatchChunk" set status = 'CANCELLED'/.test(s.sql))).toBe(true);
  });

  it("resume: each paused run is re-checked (WP-3H) and continues where it was, or is held", async () => {
    const t = controlTx([], [{ id: "run1", pausedFrom: "DISPATCHING" }, { id: "run2", pausedFrom: "EXPANDING" }]);
    expect(await onCampaignResumed(t as never, { tenantId: "t1", id: "c1" }, { actorId: "u1", now: new Date() })).toEqual({ runs: 2, parked: 0, cancelled: 0, held: 0 });
    const updates = t.statements.filter(s => /^update "MarketingCampaignRun" set status = \$3/.test(s.sql)).map(s => s.params[2]);
    expect(updates).toEqual(["DISPATCHING", "EXPANDING"]);
    m.approval = { ok: false, reason: "APPROVAL_HASH_MISMATCH" };
    const held = controlTx([], [{ id: "run1" }]);
    expect((await onCampaignResumed(held as never, { tenantId: "t1", id: "c1" }, { actorId: "u1", now: new Date() })).held).toBe(1);
    expect(held.statements.find(s => /^update "MarketingCampaignRun" set status = \$3/.test(s.sql))!.params.slice(2, 4)).toEqual(["HELD", "APPROVAL_HASH_MISMATCH"]);
  });
});
