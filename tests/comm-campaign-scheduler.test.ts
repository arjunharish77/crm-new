import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P3 WP-3E: the occurrence materialisation job and the calendar read against an in-memory
// stand-in for the tables (the native PG16 run, with real concurrency and both ENFORCE_TENANT_RLS modes,
// is scripts/comm-campaign-schedule-smoke.ts). Covers: DUE within the grace, SKIPPED + author notice
// after it (P3-Q8), late send, superseded occurrences after an outage, idempotent re-materialisation
// (one run per occurrence, no second notice), feature/module off, failure isolation, nothing touching
// recipients / outbox / comm.*, the calendar (rights, input bounds, run + projection merge) and the route.

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  campaigns: [] as Row[],
  versions: [] as Row[],
  runs: [] as Row[],
  statements: [] as string[],
  failInsertFor: null as string | null,
}));
const flags = vi.hoisted(() => ({ keyOn: true, marketingOn: true, tz: "Asia/Kolkata", gateAllowed: { manage: true, approve: true } as Record<string, boolean> }));
const spies = vi.hoisted(() => ({ notify: [] as Row[], audit: [] as Row[], logs: [] as Row[] }));
const session = vi.hoisted(() => ({ user: null as any, error: null as Error | null }));

const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();
const ms = (v: unknown) => (v instanceof Date ? v.getTime() : new Date(String(v)).getTime());

function run(sql: string, p: any[] = []): { rows: Row[]; rowCount: number } {
  const s = norm(sql);
  db.statements.push(s);
  const out = (rows: Row[]) => ({ rows: rows.map(r => structuredClone(r)), rowCount: rows.length });
  if (s.startsWith("select set_config")) return out([]);
  if (s.startsWith('select c.id, c."tenantId", c.name, c."nextOccurrenceAt"') && s.endsWith("for update skip locked")) {
    return out(db.campaigns.filter(c => c.tenantId === p[0] && c.id === p[1] && c.engine === "COMM_V1" && c.status === "SCHEDULED" && c.nextOccurrenceAt && ms(c.nextOccurrenceAt) <= ms(p[2])));
  }
  if (s.startsWith('select content from "MarketingCampaignVersion"')) return out(db.versions.filter(v => v.tenantId === p[0] && v.campaignId === p[1] && v.id === p[2]));
  if (s.startsWith('insert into "MarketingCampaignRun"')) {
    if (db.failInsertFor === p[2]) throw Object.assign(new Error("boom with payload"), { code: "XX000" });
    if (db.runs.some(r => r.campaignId === p[2] && r.occurrenceKey === p[5])) return out([]);
    const row = { id: p[0], tenantId: p[1], campaignId: p[2], versionId: p[3], kind: p[4], occurrenceKey: p[5], idempotencyKey: p[6], scheduledFor: p[7], status: p[8], statusReason: p[9], executionOwnerId: p[10], releaseAt: p[11], reasons: p[12], finishedAt: p[13] };
    db.runs.push(row);
    return out([{ id: row.id }]);
  }
  if (s.startsWith('update "MarketingCampaign" set "nextOccurrenceAt" = $4')) {
    const target = db.campaigns.find(c => c.tenantId === p[0] && c.id === p[1] && c.status === "SCHEDULED" && c.nextOccurrenceAt && ms(c.nextOccurrenceAt) === ms(p[2]));
    if (!target) return out([]);
    target.nextOccurrenceAt = p[3];
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith('select c.id, c.name, c."nextOccurrenceAt", c."approvedVersionId", v.content')) {
    return out(db.campaigns.filter(c => c.tenantId === p[0] && c.engine === "COMM_V1" && c.status === "SCHEDULED" && c.nextOccurrenceAt && ms(c.nextOccurrenceAt) <= ms(p[1]))
      .map(c => ({ id: c.id, name: c.name, nextOccurrenceAt: c.nextOccurrenceAt, approvedVersionId: c.approvedVersionId, content: db.versions.find(v => v.id === c.approvedVersionId)?.content })));
  }
  if (s.startsWith('select r.id, r."campaignId", c.name')) {
    return out(db.runs.filter(r => r.tenantId === p[0] && ms(r.scheduledFor) >= ms(p[1]) && ms(r.scheduledFor) <= ms(p[2]))
      .map(r => ({ ...r, name: db.campaigns.find(c => c.id === r.campaignId)?.name })));
  }
  // WP-3H: failMissedOneTimeCampaign (SCHEDULED -> FAILED through the guarded transition function).
  if (/^select .* from "MarketingCampaign" c where c\."tenantId" = \$1 and c\.id = \$2 for update$/.test(s)) return out(db.campaigns.filter(c => c.tenantId === p[0] && c.id === p[1]));
  if (/^select id, "versionNumber", .* from "MarketingCampaignVersion" where "tenantId" = \$1 and "campaignId" = \$2 and id = \$3$/.test(s)) return out(db.versions.filter(v => v.tenantId === p[0] && v.campaignId === p[1] && v.id === p[2]));
  if (s.startsWith('update "MarketingCampaign" as c set status = $4')) {
    const target = db.campaigns.find(c => c.tenantId === p[0] && c.id === p[1] && c.lockVersion === p[4] && c.status === p[p.length - 1]);
    if (!target) return out([]);
    const sets = s.slice(s.indexOf("status = $4, ") + 13, s.indexOf(', "updatedBy" = $3')).split(", ");
    for (const set of sets) {
      const [col, tok] = set.split(" = ");
      target[col.replace(/"/g, "")] = p[Number(tok.slice(1)) - 1];
    }
    Object.assign(target, { status: p[3], updatedBy: p[2], lockVersion: target.lockVersion + 1 });
    return out([target]);
  }
  throw new Error(`unexpected statement: ${s.slice(0, 120)}`);
}

const tx = { query: vi.fn(async (sql: string, params?: any[]) => run(sql, params)) };

vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn(async (_ctx: unknown, fn: (t: typeof tx) => unknown) => fn(tx)) }));
vi.mock("@/lib/db/query", async orig => ({
  ...(await orig<typeof import("@/lib/db/query")>()),
  queryAsSystem: vi.fn(async (_sql: string, p: any[]) => db.campaigns
    .filter(c => c.engine === "COMM_V1" && c.status === "SCHEDULED" && c.nextOccurrenceAt && ms(c.nextOccurrenceAt) <= ms(p[0]))
    .sort((a, b) => ms(a.nextOccurrenceAt) - ms(b.nextOccurrenceAt))
    .slice(0, p[1]).map(c => ({ id: c.id, tenantId: c.tenantId }))),
}));
vi.mock("@/lib/server/date-format", async orig => ({ ...(await orig<typeof import("@/lib/server/date-format")>()), getTenantTimeZone: vi.fn(async () => flags.tz) }));
vi.mock("@/lib/server/module-entitlements", async orig => ({ ...(await orig<typeof import("@/lib/server/module-entitlements")>()), isModuleEnabledForTenant: vi.fn(async () => flags.marketingOn) }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: vi.fn(async (input: Row, client: unknown) => { spies.notify.push({ ...input, inTransaction: client === tx }); }) }));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: vi.fn(async (user: Row, row: Row, client: unknown) => { spies.audit.push({ user, row, inTransaction: client === tx }); }) }));
vi.mock("@/lib/server/logger", () => ({ logEvent: vi.fn((level: string, msg: string, fields: Row) => { spies.logs.push({ level, msg, fields }); }) }));
vi.mock("@/lib/server/comm-gates", async orig => ({
  ...(await orig<typeof import("@/lib/server/comm-gates")>()),
  loadTenantCommunicationGateSnapshot: vi.fn(async () => ({})),
  evaluateCommunicationAction: vi.fn((action: string) => (flags.gateAllowed[action.endsWith("manage") ? "manage" : "approve"] ? { allowed: true } : { allowed: false, code: "FORBIDDEN" })),
}));
vi.mock("@/lib/server/communication-campaigns", async orig => ({ ...(await orig<typeof import("@/lib/server/communication-campaigns")>()), isEmailCampaignsKeyOn: vi.fn(async () => flags.keyOn) }));
vi.mock("@/lib/server/auth", () => ({ requireInternalUser: vi.fn(async () => { if (session.error) throw session.error; return session.user; }) }));

const { materializeDueCampaignOccurrences, materializeCampaignOccurrence, getCampaignCalendar } = await import("@/lib/server/communication-campaign-schedule");
const { GET: calendarRoute } = await import("@/app/api/communications/campaigns/calendar/route");

const T = "tenant-a";
function addCampaign(id: string, schedule: Row, nextOccurrenceAt: string, extra: Row = {}) {
  const versionId = `${id}-v1`;
  db.versions.push({ id: versionId, tenantId: extra.tenantId ?? T, campaignId: id, content: { schedule, quietHours: extra.quietHours ?? { enabled: false } } });
  db.campaigns.push({ id, tenantId: T, name: `Campaign ${id}`, engine: "COMM_V1", status: "SCHEDULED", lockVersion: 0, currentVersionId: versionId, nextOccurrenceAt, approvedVersionId: versionId, createdBy: "author-1", submittedBy: "submitter-1", ...extra });
}

beforeEach(() => {
  db.campaigns = []; db.versions = []; db.runs = []; db.statements = []; db.failInsertFor = null;
  spies.notify = []; spies.audit = []; spies.logs = [];
  flags.keyOn = true; flags.marketingOn = true; flags.tz = "Asia/Kolkata"; flags.gateAllowed = { manage: true, approve: true };
  session.user = { id: "user-1", tenantId: T, roleId: "r", isTenantAdmin: true }; session.error = null;
});

describe("occurrence materialisation (P3-Q8)", () => {
  it("one-time within the grace: one DUE run, keys from the occurrence, schedule ends, no notice", async () => {
    addCampaign("c1", { scheduledAt: "2027-01-10T03:30:00.000Z", timezone: "Asia/Kolkata" }, "2027-01-10T03:30:00.000Z");
    const result = await materializeDueCampaignOccurrences({ now: new Date("2027-01-10T03:45:00Z") });
    expect(result).toMatchObject({ examined: 1, due: 1, skipped: 0, notified: 0, failed: 0 });
    expect(db.runs).toHaveLength(1);
    expect(db.runs[0]).toMatchObject({
      kind: "ONE_TIME", status: "DUE", statusReason: "ON_TIME", versionId: "c1-v1", executionOwnerId: "submitter-1",
      occurrenceKey: "2027-01-10T03:30:00.000Z", idempotencyKey: "occ:c1:2027-01-10T03:30:00.000Z",
      scheduledFor: "2027-01-10T03:30:00.000Z", releaseAt: "2027-01-10T03:45:00.000Z", finishedAt: null,
    });
    expect(db.runs[0].reasons).toMatchObject({ lateByMs: 15 * 60_000, graceMinutes: 30, lateSendWindowMinutes: null, supersededOccurrences: 0, timezone: "Asia/Kolkata", localDateTime: "2027-01-10T09:00" });
    expect(db.campaigns[0].nextOccurrenceAt).toBeNull();
    expect(db.campaigns[0].status).toBe("SCHEDULED"); // never RUNNING: execution is WP-3F
    expect(spies.notify).toEqual([]);
    expect(spies.audit.map(a => [a.row.action, a.user.id, a.user.changeSource.kind, a.inTransaction])).toEqual([["COMM_CAMPAIGN_OCCURRENCE_DUE", "author-1", "CAMPAIGN", true]]);
    // Running again finds nothing due.
    expect(await materializeDueCampaignOccurrences({ now: new Date("2027-01-10T03:46:00Z") })).toMatchObject({ examined: 0 });
  });

  it("idempotent: re-materialising the same occurrence creates no second run and no second notice", async () => {
    addCampaign("c1", { scheduledAt: "2027-01-10T03:30:00.000Z" }, "2027-01-10T03:30:00.000Z");
    const now = new Date("2027-01-10T05:00:00Z");
    await materializeDueCampaignOccurrences({ now });
    expect(spies.notify).toHaveLength(1);
    // A restart that lost the advance (and, in the same transaction, WP-3H's SCHEDULED -> FAILED).
    Object.assign(db.campaigns[0], { nextOccurrenceAt: "2027-01-10T03:30:00.000Z", status: "SCHEDULED" });
    const again = await materializeDueCampaignOccurrences({ now });
    expect(again).toMatchObject({ examined: 1, alreadyMaterialised: 1, skipped: 0, notified: 0 });
    expect(db.runs).toHaveLength(1);
    expect(spies.notify).toHaveLength(1);
    expect(spies.audit.filter(a => a.row.action === "COMM_CAMPAIGN_OCCURRENCE_SKIPPED")).toHaveLength(1);
    expect(db.campaigns[0].nextOccurrenceAt).toBeNull();
  });

  it("after the 30-minute grace: SKIPPED with a reason, the author is notified in the same transaction", async () => {
    addCampaign("c1", { scheduledAt: "2027-01-10T03:30:00.000Z", timezone: "Europe/London" }, "2027-01-10T03:30:00.000Z");
    const result = await materializeDueCampaignOccurrences({ now: new Date("2027-01-10T04:00:01Z") });
    expect(result).toMatchObject({ skipped: 1, due: 0, notified: 1 });
    expect(db.runs[0]).toMatchObject({ status: "SKIPPED", statusReason: "MISSED_AFTER_GRACE", releaseAt: null, finishedAt: "2027-01-10T04:00:01.000Z" });
    expect(spies.notify).toEqual([{
      tenantId: T, userId: "author-1", category: "MARKETING", title: "Scheduled campaign run skipped", inTransaction: true,
      message: "\"Campaign c1\" was due at 2027-01-10 03:30 (Europe/London). It couldn't start within 30 minutes, so it was skipped and nothing was sent. Turn on late sending if this campaign may start later.",
      data: { entityType: "MARKETING_CAMPAIGN", entityId: "c1", runId: db.runs[0].id, occurrenceAt: "2027-01-10T03:30:00.000Z", reason: "MISSED_AFTER_GRACE" },
    }]);
    expect(spies.audit[0].row.action).toBe("COMM_CAMPAIGN_OCCURRENCE_SKIPPED");
    // WP-3H (coordinator ruling): the one-time campaign's only occurrence is gone, so it ends FAILED
    // with OCCURRENCE_MISSED through the guarded transition (system actor, audited).
    expect(db.campaigns[0]).toMatchObject({ status: "FAILED", statusReason: "OCCURRENCE_MISSED", nextOccurrenceAt: null, lockVersion: 1 });
    expect(spies.audit[1].row).toMatchObject({ action: "COMM_CAMPAIGN_TRANSITION", before: { status: "SCHEDULED" }, after: { status: "FAILED" }, diff: { action: "occurrence_missed", actor: "SYSTEM", runReason: "MISSED_AFTER_GRACE" } });
  });

  it("WP-3H: a recurring campaign's skipped occurrence leaves it SCHEDULED; a DUE one-time run leaves it SCHEDULED", async () => {
    addCampaign("c1", { recurrence: { freq: "DAILY", time: "09:00", startDate: "2027-01-01" }, timezone: "Asia/Kolkata" }, "2027-01-09T03:30:00.000Z");
    addCampaign("c2", { scheduledAt: "2027-01-10T03:30:00.000Z" }, "2027-01-10T03:30:00.000Z");
    await materializeDueCampaignOccurrences({ now: new Date("2027-01-10T03:40:00Z") });
    expect(db.campaigns.map(c => [c.id, c.status])).toEqual([["c1", "SCHEDULED"], ["c2", "SCHEDULED"]]);
  });

  it("late send (opt-in) starts up to 24 h late, then skips", async () => {
    addCampaign("c1", { scheduledAt: "2027-01-10T03:30:00.000Z", missedRunPolicy: { lateSend: true, lateSendMaxMinutes: 600 } }, "2027-01-10T03:30:00.000Z");
    addCampaign("c2", { scheduledAt: "2027-01-10T03:30:00.000Z", missedRunPolicy: { lateSend: true } }, "2027-01-10T03:30:00.000Z");
    await materializeDueCampaignOccurrences({ now: new Date("2027-01-10T15:00:00Z") }); // 11.5 h late
    expect(db.runs.map(r => [r.campaignId, r.status, r.statusReason, r.reasons.lateSendWindowMinutes])).toEqual([
      ["c1", "SKIPPED", "MISSED_AFTER_LATE_SEND_WINDOW", 600],
      ["c2", "DUE", "LATE_SEND", 1440],
    ]);
  });

  it("recurring after an outage: the latest occurrence only, earlier ones counted as superseded, next advanced", async () => {
    addCampaign("c1", { recurrence: { freq: "DAILY", time: "09:00", startDate: "2027-01-01" }, timezone: "Asia/Kolkata" }, "2027-01-05T03:30:00.000Z");
    const result = await materializeDueCampaignOccurrences({ now: new Date("2027-01-09T03:40:00Z") });
    expect(result).toMatchObject({ due: 1, superseded: 4 });
    expect(db.runs).toHaveLength(1);
    expect(db.runs[0]).toMatchObject({ kind: "RECURRING", occurrenceKey: "2027-01-09T03:30:00.000Z", status: "DUE" });
    expect(db.campaigns[0].nextOccurrenceAt).toBe("2027-01-10T03:30:00.000Z");
  });

  it("feature key or MARKETING off at the occurrence: SKIPPED (never run later) and the author told", async () => {
    addCampaign("c1", { scheduledAt: "2027-01-10T03:30:00.000Z" }, "2027-01-10T03:30:00.000Z");
    flags.keyOn = false;
    await materializeDueCampaignOccurrences({ now: new Date("2027-01-10T03:31:00Z") });
    expect(db.runs[0]).toMatchObject({ status: "SKIPPED", statusReason: "FEATURE_DISABLED" });
    expect(spies.notify[0].message).toContain("Email campaigns were turned off");
    addCampaign("c2", { scheduledAt: "2027-01-10T03:30:00.000Z" }, "2027-01-10T03:30:00.000Z");
    flags.keyOn = true; flags.marketingOn = false;
    await materializeDueCampaignOccurrences({ now: new Date("2027-01-10T03:32:00Z") });
    expect(db.runs[1]).toMatchObject({ campaignId: "c2", status: "SKIPPED", statusReason: "MODULE_DISABLED" });
  });

  it("an unreadable approved schedule stops the campaign's schedule safely (SKIPPED, told)", async () => {
    addCampaign("c1", { scheduledAt: "2027-01-10T03:30:00.000Z", recurrence: { freq: "HOURLY" } }, "2027-01-10T03:30:00.000Z");
    await materializeDueCampaignOccurrences({ now: new Date("2027-01-10T03:31:00Z") });
    expect(db.runs[0]).toMatchObject({ status: "SKIPPED", statusReason: "SCHEDULE_INVALID" });
    expect(db.campaigns[0].nextOccurrenceAt).toBeNull();
    expect(spies.notify).toHaveLength(1);
  });

  it("a campaign that is no longer SCHEDULED (or locked by another scheduler) is not claimed", async () => {
    addCampaign("c1", { scheduledAt: "2027-01-10T03:30:00.000Z" }, "2027-01-10T03:30:00.000Z", { status: "PAUSED" });
    expect(await materializeCampaignOccurrence(tx as never, T, "c1", new Date("2027-01-10T03:31:00Z"))).toEqual({ kind: "NOT_CLAIMED" });
    expect(db.runs).toEqual([]);
  });

  it("one failing campaign doesn't stop the others; the log carries ids and the error class only", async () => {
    addCampaign("c1", { scheduledAt: "2027-01-10T03:30:00.000Z" }, "2027-01-10T03:30:00.000Z");
    addCampaign("c2", { scheduledAt: "2027-01-10T03:31:00.000Z" }, "2027-01-10T03:31:00.000Z");
    db.failInsertFor = "c1";
    const result = await materializeDueCampaignOccurrences({ now: new Date("2027-01-10T03:35:00Z") });
    expect(result).toMatchObject({ examined: 2, failed: 1, due: 1 });
    expect(spies.logs).toEqual([{ level: "warn", msg: "comm_campaign_schedule.failed", fields: { tenantId: T, campaignId: "c1", errorName: "Error", errorCode: "XX000" } }]);
    expect(JSON.stringify(spies.logs)).not.toContain("payload");
  });

  it("writes nothing but runs, nextOccurrenceAt and (WP-3H) the missed one-time campaign's FAILED transition: no recipients, outbox, intents or comm.* rows", async () => {
    addCampaign("c1", { recurrence: { freq: "DAILY", time: "09:00", startDate: "2027-01-01" } }, "2027-01-05T03:30:00.000Z");
    addCampaign("c2", { scheduledAt: "2027-01-10T03:30:00.000Z" }, "2027-01-10T03:30:00.000Z");
    await materializeDueCampaignOccurrences({ now: new Date("2027-01-10T05:00:00Z") });
    const writes = db.statements.filter(s => /^(insert|update|delete)/.test(s));
    expect(writes.every(s => s.startsWith('insert into "MarketingCampaignRun"') || s.startsWith('update "MarketingCampaign" set "nextOccurrenceAt"')
      || (s.startsWith('update "MarketingCampaign" as c set status = $4') && db.campaigns.find(c => c.id === "c2")?.status === "FAILED"))).toBe(true);
    expect(db.statements.some(s => /CommunicationOutbox|MarketingCampaignRecipient|comm\.|status = 'RUNNING'/.test(s))).toBe(false);
    // Every campaign statement is scoped to the workspace ($1).
    expect(db.statements.filter(s => s.includes('"MarketingCampaign"') && !s.startsWith("select set_config")).every(s => /"tenantId" = \$1/.test(s))).toBe(true);
  });
});

describe("calendar", () => {
  it("merges materialised runs with projected occurrences, in time order, with both zones and DST/quiet-hours flags", async () => {
    addCampaign("c1", { recurrence: { freq: "DAILY", time: "02:30", startDate: "2027-03-01" }, timezone: "America/New_York" }, "2027-03-13T07:30:00.000Z", { quietHours: { enabled: true, start: "21:00", end: "09:00" } });
    db.runs.push({ id: "run-1", tenantId: T, campaignId: "c1", kind: "RECURRING", status: "DUE", statusReason: "ON_TIME", occurrenceKey: "2027-03-12T07:30:00.000Z", scheduledFor: "2027-03-12T07:30:00.000Z", releaseAt: "2027-03-12T07:31:00.000Z", reasons: { timezone: "America/New_York", dstAdjustment: "NONE" } });
    const result = await getCampaignCalendar(session.user, { from: "2027-03-12T00:00:00Z", to: "2027-03-15T00:00:00Z" }, new Date("2027-03-12T08:00:00Z"));
    expect(result.timeZone).toBe("Asia/Kolkata");
    expect(result.truncated).toBe(false);
    expect(result.occurrences.map(o => [o.source, o.occurrenceAt, o.scheduleLocalDateTime, o.workspaceLocalDateTime, o.dstAdjustment, o.runStatus])).toEqual([
      ["RUN", "2027-03-12T07:30:00.000Z", "2027-03-12T02:30", "2027-03-12T13:00", "NONE", "DUE"],
      ["SCHEDULED", "2027-03-13T07:30:00.000Z", "2027-03-13T02:30", "2027-03-13T13:00", "NONE", null],
      ["SCHEDULED", "2027-03-14T07:00:00.000Z", "2027-03-14T03:00", "2027-03-14T12:30", "GAP_NEXT_VALID_MINUTE", null],
    ]);
    // Quiet hours in the workspace zone (IST): 13:00 IST is outside 21:00-09:00.
    expect(result.occurrences.every(o => o.quietHoursReleaseAt === null)).toBe(true);
  });

  it("shows when quiet hours hold a start back (projected and materialised)", async () => {
    addCampaign("c1", { recurrence: { freq: "DAILY", time: "22:00", startDate: "2027-01-01" }, timezone: "Asia/Kolkata" }, "2027-01-11T16:30:00.000Z", { quietHours: { enabled: true, start: "21:00", end: "09:00" } });
    db.runs.push({ id: "run-1", tenantId: T, campaignId: "c1", kind: "RECURRING", status: "DUE", statusReason: "ON_TIME", occurrenceKey: "2027-01-10T16:30:00.000Z", scheduledFor: "2027-01-10T16:30:00.000Z", releaseAt: "2027-01-11T03:30:00.000Z", reasons: { timezone: "Asia/Kolkata", quietHoursDeferred: true } });
    const result = await getCampaignCalendar(session.user, { from: "2027-01-10T00:00:00Z", to: "2027-01-12T00:00:00Z" }, new Date("2027-01-10T00:00:00Z"));
    expect(result.occurrences.map(o => [o.source, o.occurrenceAt, o.quietHoursReleaseAt])).toEqual([
      ["RUN", "2027-01-10T16:30:00.000Z", "2027-01-11T03:30:00.000Z"],
      ["SCHEDULED", "2027-01-11T16:30:00.000Z", "2027-01-12T03:30:00.000Z"],
    ]);
  });

  it("rights: either campaign right reads; none is refused; bounds on the window", async () => {
    flags.gateAllowed = { manage: false, approve: true };
    await expect(getCampaignCalendar(session.user, {})).resolves.toMatchObject({ occurrences: [] });
    flags.gateAllowed = { manage: false, approve: false };
    await expect(getCampaignCalendar(session.user, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    flags.gateAllowed = { manage: true, approve: true };
    flags.marketingOn = false;
    await expect(getCampaignCalendar(session.user, {})).rejects.toMatchObject({ code: "MODULE_DISABLED" });
    for (const query of [{ from: "yesterday" }, { from: "2027-01-01" }, { from: "2027-01-10T00:00:00Z", to: "2027-01-09T00:00:00Z" }, { from: "2027-01-01T00:00:00Z", to: "2027-04-03T00:00:01Z" }]) {
      await expect(getCampaignCalendar(session.user, query)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    await expect(getCampaignCalendar({ id: "u", tenantId: null } as never, {})).rejects.toMatchObject({ code: "TENANT_CONTEXT_REQUIRED" });
  });

  it("route: params passed through, errors mapped, always no-store", async () => {
    const ok = await calendarRoute(new Request("http://x/api/communications/campaigns/calendar?from=2027-01-01T00:00:00Z&to=2027-01-02T00:00:00Z"));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(await ok.json()).toMatchObject({ from: "2027-01-01T00:00:00.000Z", to: "2027-01-02T00:00:00.000Z", graceMinutes: 30 });
    const bad = await calendarRoute(new Request("http://x/api/communications/campaigns/calendar?from=nope"));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ errorCode: "INVALID_INPUT", field: "from" });
    flags.gateAllowed = { manage: false, approve: false };
    const forbidden = await calendarRoute(new Request("http://x/api/communications/campaigns/calendar"));
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("cache-control")).toBe("no-store");
    session.error = new Error("UNAUTHORIZED");
    const anon = await calendarRoute(new Request("http://x/api/communications/campaigns/calendar"));
    expect(anon.status).toBe(401);
    expect(anon.headers.get("cache-control")).toBe("no-store");
  });
});
