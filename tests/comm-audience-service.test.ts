import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AudienceCandidate } from "@/lib/communication-audiences/dedupe";

// Communications P3 WP-3D: the audience service and jobs against an in-memory stand-in for the tables (the
// native PG16 run is scripts/comm-audiences-smoke.ts). Covers: field-permission refusal at freeze, preview
// and run time; snapshot vs dynamic (Q9) incl. recurring forced dynamic; chunk bounds; lease fencing; the
// approved-cap hold (never truncated); owner and purpose holds; masked previews; the routes' gates.

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  runs: [] as Row[],
  campaigns: [] as Row[],
  definitions: [] as Row[],
  snapshots: [] as Row[],
  members: [] as Row[],
  recipients: [] as Row[],
  exclusions: [] as Row[],
  versions: [] as Row[],
  audit: [] as Row[],
  statements: [] as string[],
  contexts: [] as Array<{ id: string; tenantId: string | null }>,
  beforeChunk: null as null | (() => void),
}));
const fixture = vi.hoisted(() => ({
  leads: [] as Array<{ id: string; email: string | null; at: string }>,
  reads: [] as Array<{ afterId: string | null; limit: number }>,
  blocked: new Map<string, string>(),
  users: new Map<string, Row>(),
  purposes: [] as Row[],
  gateAllowed: true,
  resolved: null as Row | null,
  personalisation: [] as Row[],
  count: 0,
}));

const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();
const now = () => Date.now();

function tx(): any {
  return {
    query: async (sql: string, p: any[] = []) => {
      const s = norm(sql);
      db.statements.push(s);
      const out = (rows: Row[]) => ({ rows: rows.map(row => structuredClone(row)), rowCount: rows.length });
      if (s.startsWith('update "MarketingCampaignRun" r set "leaseOwner" = $3')) {
        const run = db.runs.find(r => r.tenantId === p[0] && r.id === p[1]);
        const campaign = run && db.campaigns.find(c => c.id === run.campaignId);
        if (!run || !campaign || campaign.status !== "RUNNING" || !["PENDING", "EXPANDING"].includes(run.status) || ["EXPANDED", "HELD"].includes(run.cursor?.phase)) return out([]);
        if (run.leaseUntil && run.leaseUntil > now() && run.leaseOwner !== p[2]) return out([]);
        if (!(run.leaseOwner === p[2] && run.leaseUntil > now())) run.generation += 1;
        Object.assign(run, { leaseOwner: p[2], leaseUntil: now() + p[3], status: "EXPANDING" });
        return out([{ id: run.id, campaignId: run.campaignId, versionId: run.versionId, executionOwnerId: run.executionOwnerId, generation: run.generation, cursor: run.cursor }]);
      }
      if (s.startsWith('select id, "versionId", "createdBy", definition from "MarketingCampaignAudienceDefinition"')) {
        return out(db.definitions.filter(d => d.tenantId === p[0] && (s.includes('"versionId" = $2') ? d.versionId === p[1] : d.id === p[1])));
      }
      if (s.startsWith('select id, status from "MarketingCampaignAudienceSnapshot"')) return out(db.snapshots.filter(x => x.tenantId === p[0] && x.versionId === p[1]));
      if (s.startsWith('select "entityId" from "MarketingCampaignAudienceSnapshotMember"')) {
        fixture.reads.push({ afterId: p[2], limit: p[3] });
        return out(db.members.filter(m => m.snapshotId === p[1] && (p[2] === null || m.entityId > p[2])).sort((a, b) => (a.entityId < b.entityId ? -1 : 1)).slice(0, p[3]));
      }
      if (s.startsWith('select generation, "leaseOwner", ("leaseUntil" > now()) as live, status, cursor from "MarketingCampaignRun"')) {
        db.beforeChunk?.();
        const run = db.runs.find(r => r.tenantId === p[0] && r.id === p[1]);
        return out(run ? [{ generation: run.generation, leaseOwner: run.leaseOwner, live: run.leaseUntil > now(), status: run.status, cursor: run.cursor }] : []);
      }
      if (s.startsWith('select id, "normalizedAddress", "entityType", "entityId", eligibility, metadata from "MarketingCampaignRecipient"')) {
        return out(db.recipients.filter(r => r.runId === p[1] && p[2].includes(r.normalizedAddress)));
      }
      if (s.startsWith('insert into "MarketingCampaignAudienceExclusion"')) {
        let n = 0;
        p[3].forEach((type: string, i: number) => {
          if (db.exclusions.some(x => x.runId === p[2] && x.entityType === type && x.entityId === p[4][i])) return;
          db.exclusions.push({ tenantId: p[0], campaignId: p[1], runId: p[2], entityType: type, entityId: p[4][i], reason: p[5][i], addressHash: p[6][i] });
          n += 1;
        });
        return { rows: [], rowCount: n };
      }
      if (s.startsWith('insert into "MarketingCampaignRecipient"')) {
        let n = 0;
        p[3].forEach((type: string, i: number) => {
          if (db.recipients.some(r => r.runId === p[2] && r.normalizedAddress === p[5][i])) return;
          db.recipients.push({ id: `r${db.recipients.length + 1}`, tenantId: p[0], campaignId: p[1], runId: p[2], entityType: type, entityId: p[4][i], normalizedAddress: p[5][i], status: p[6][i], eligibility: p[7][i], exclusionReason: p[8][i], metadata: JSON.parse(p[9][i]), recipientId: p[10][i] });
          n += 1;
        });
        return { rows: [], rowCount: n };
      }
      if (s.startsWith('update "MarketingCampaignRecipient" r set')) {
        p[2].forEach((id: string, i: number) => {
          const row = db.recipients.find(r => r.id === id && r.runId === p[1]);
          Object.assign(row!, { entityType: p[3][i], entityId: p[4][i], status: p[5][i], eligibility: p[6][i], exclusionReason: p[7][i], metadata: JSON.parse(p[8][i]) });
        });
        return { rows: [], rowCount: p[2].length };
      }
      if (s.startsWith('select eligibility, "exclusionReason", count(*)::int as n from "MarketingCampaignRecipient"')) {
        const groups = new Map<string, Row>();
        for (const r of db.recipients.filter(r => r.runId === p[1])) {
          const key = `${r.eligibility}|${r.exclusionReason}`;
          groups.set(key, { eligibility: r.eligibility, exclusionReason: r.exclusionReason, n: (groups.get(key)?.n ?? 0) + 1 });
        }
        return out([...groups.values()]);
      }
      if (s.startsWith('select reason, count(*)::int as n from "MarketingCampaignAudienceExclusion"')) {
        const groups = new Map<string, number>();
        for (const x of db.exclusions.filter(x => x.runId === p[1])) groups.set(x.reason, (groups.get(x.reason) ?? 0) + 1);
        return out([...groups].map(([reason, n]) => ({ reason, n })));
      }
      if (s.startsWith('update "MarketingCampaignRun" set')) {
        const run = db.runs.find(r => r.tenantId === p[0] && r.id === p[1] && r.generation === p[2] && (!s.includes('"leaseOwner" = $4') || r.leaseOwner === p[3]));
        if (!run) return { rows: [], rowCount: 0 };
        if (s.includes("status = 'HELD', \"statusReason\" = 'AUDIENCE_CAP_EXCEEDED'")) Object.assign(run, { status: "HELD", statusReason: "AUDIENCE_CAP_EXCEEDED", cursor: JSON.parse(p[3]), leaseOwner: null, leaseUntil: null });
        else if (s.includes("status = 'HELD', \"statusReason\" = $5")) Object.assign(run, { status: "HELD", statusReason: p[4], cursor: JSON.parse(p[5]), leaseOwner: null, leaseUntil: null });
        else if (s.includes("counts = $5::jsonb")) Object.assign(run, { cursor: JSON.parse(p[3]), counts: JSON.parse(p[4]), reasons: JSON.parse(p[5]), leaseOwner: null, leaseUntil: null });
        else if (s.includes('cursor = $4::jsonb, "leaseUntil"')) Object.assign(run, { cursor: JSON.parse(p[3]), leaseUntil: now() + p[4] });
        else if (s.includes('set "leaseOwner" = null, "leaseUntil" = null')) Object.assign(run, { leaseOwner: null, leaseUntil: null });
        else throw new Error(`unhandled run update ${s}`);
        return { rows: [], rowCount: 1 };
      }
      // Freeze
      if (s.startsWith('select id, content from "MarketingCampaignVersion"')) return out(db.versions.filter(v => v.tenantId === p[0] && v.campaignId === p[1] && v.id === p[2]));
      if (s.startsWith('select id, "campaignId", "versionId", policy')) return out(db.definitions.filter(d => d.tenantId === p[0] && d.versionId === p[1]));
      if (s.startsWith('select id from "MarketingCampaignAudienceSnapshot"')) return out(db.snapshots.filter(x => x.tenantId === p[0] && x.versionId === p[1]));
      if (s.startsWith('insert into "MarketingCampaignAudienceDefinition"')) {
        const row = { id: p[0], tenantId: p[1], campaignId: p[2], versionId: p[3], policy: p[7], policyForced: p[8], purposeKey: p[9], maxRecipients: p[10], definition: JSON.parse(p[11]), definitionHash: p[12], permissionCheck: JSON.parse(p[13]), createdBy: p[14], createdAt: new Date().toISOString() };
        db.definitions.push(row);
        return out([row]);
      }
      if (s.startsWith('insert into "MarketingCampaignAudienceSnapshot"')) {
        const row = { id: p[0], tenantId: p[1], campaignId: p[2], versionId: p[3], definitionId: p[4], recordModule: p[5], status: "PENDING" };
        db.snapshots.push(row);
        return out([{ id: row.id }]);
      }
      throw new Error(`unhandled SQL: ${s}`);
    },
  };
}

vi.mock("@/lib/db/transaction", () => ({
  withTransaction: async (context: any, work: (client: any) => Promise<unknown>) => {
    db.contexts.push(context);
    return work(tx());
  },
}));
vi.mock("@/lib/db/query", () => ({ queryAsSystem: async () => [] }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ getCurrentUserById: async (id: string) => fixture.users.get(id) ?? null }));
vi.mock("@/lib/server/comm-preferences", () => ({ loadEffectivePurposes: async () => fixture.purposes }));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: async (_user: unknown, row: Row) => { db.audit.push(row); } }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: async () => true }));
vi.mock("@/lib/server/comm-gates", () => {
  class CommGateError extends Error {
    status = 403;
    constructor(readonly code: string) { super(code); }
  }
  return {
    CommGateError,
    loadTenantCommunicationGateSnapshot: async () => ({}),
    evaluateCommunicationAction: () => (fixture.gateAllowed ? { allowed: true } : { allowed: false, code: "FEATURE_DISABLED" }),
  };
});
vi.mock("@/lib/server/communication-audience-records", async () => {
  const { normalizeEmailAddress, recipientHash } = await import("@comm/contracts/recipient-hash");
  const { fieldPermissionMap } = await import("@/lib/server/field-permissions");
  class AudienceSourceError extends Error {
    constructor(readonly code: string, readonly field?: string) { super(code); }
  }
  const candidate = (id: string): AudienceCandidate => {
    const lead = fixture.leads.find(item => item.id === id);
    return { entityType: "LEAD", entityId: id, leadId: id, email: lead?.email ?? null, activityAt: lead?.at ?? null, visible: !!lead };
  };
  return {
    AudienceSourceError,
    fieldAccessFor: (user: any) => ({ leads: fieldPermissionMap(user, "leads"), opportunities: fieldPermissionMap(user, "opportunities") }),
    normalizeAddress: (raw: unknown) => {
      const parsed = normalizeEmailAddress(raw);
      return parsed ? { normalized: parsed.normalized, hash: recipientHash(parsed.normalized) } : null;
    },
    readLiveIds: async (_user: unknown, _resolved: unknown, afterId: string | null, limit: number) => {
      fixture.reads.push({ afterId, limit });
      const ids = fixture.leads.map(lead => lead.id).filter(id => afterId === null || id > afterId).slice(0, limit);
      return { ids, leads: new Map(ids.map(id => [id, { email: fixture.leads.find(l => l.id === id)!.email, updatedAt: fixture.leads.find(l => l.id === id)!.at }])) };
    },
    hydrateCandidates: async (_tx: unknown, _user: unknown, _module: string, ids: string[]) => ids.map(candidate),
    loadAddressEligibility: async (_tx: unknown, _tenant: string, _purpose: string, groups: Array<{ hash: string }>) =>
      new Map(groups.map(group => {
        const code = fixture.blocked.get(group.hash);
        return [group.hash, { decision: code ? { allowed: false, code } : { allowed: true }, recipientId: null }];
      })),
    sourceStillExists: async () => true,
    opportunityLeads: async () => new Map(),
    resolveSource: async () => fixture.resolved,
    personalisationFields: async () => fixture.personalisation,
    countAudienceRecords: async () => fixture.count,
    resolveCampaignPurpose: async (_tx: unknown, _tenant: string, key: string | null) => fixture.purposes.find(p => (key ? p.key === key : p.category === "MARKETING") && p.isActive) ?? null,
  };
});
vi.mock("@/lib/server/auth", () => ({ requireInternalUser: async () => session.user }));
const session = vi.hoisted(() => ({ user: null as any }));

import { expandRunChunk } from "@/lib/server/communication-audience-expansion";
import { freezeAudienceDefinition, previewAudience, AudienceServiceError } from "@/lib/server/communication-audiences";
import { POST as previewRoute } from "@/app/api/communications/audiences/preview/route";
import { recipientHash } from "@comm/contracts/recipient-hash";

const T = "tenant-a";
const owner = { id: "u-owner", tenantId: T, status: "ACTIVE", deletedAt: null, isTenantAdmin: true, role: { permissions: {} }, permissionTemplates: [] };
const definitionFor = (extra: Row = {}) => ({
  schemaVersion: 1, source: { type: "FILTER", filters: [] }, module: "LEAD", filters: [], staticListId: null, policy: "DYNAMIC", policyForced: false,
  purposeKey: "newsletter", maxRecipients: null, fields: [{ module: "leads", key: "email", use: "address" }, { module: "leads", key: "source", use: "filter" }], ...extra,
});

function setup(options: { leads?: number; definition?: Row; snapshot?: Row | null } = {}) {
  db.runs = [{ id: "run1", tenantId: T, campaignId: "c1", versionId: "v1", executionOwnerId: owner.id, status: "PENDING", cursor: null, generation: 0, leaseOwner: null, leaseUntil: null }];
  db.campaigns = [{ id: "c1", tenantId: T, status: "RUNNING" }];
  db.definitions = [{ id: "d1", tenantId: T, versionId: "v1", createdBy: owner.id, definition: definitionFor(options.definition) }];
  db.snapshots = options.snapshot ? [{ tenantId: T, versionId: "v1", ...options.snapshot }] : [];
  db.members = []; db.recipients = []; db.exclusions = []; db.audit = []; db.statements = []; db.contexts = []; db.beforeChunk = null;
  fixture.reads = []; fixture.blocked = new Map();
  fixture.users = new Map([[owner.id, structuredClone(owner)]]);
  fixture.purposes = [{ key: "newsletter", category: "MARKETING", consentMode: "OPT_IN", isActive: true, sortOrder: 1 }];
  // ids l000..; every 7th has no email; addresses repeat every 10 (duplicates); activity increases with id.
  fixture.leads = Array.from({ length: options.leads ?? 23 }, (_, i) => ({
    id: `l${String(i).padStart(3, "0")}`, email: i % 7 === 3 ? null : `person${i % 10}@example.com`, at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  }));
}

async function expandAll(chunkSize: number) {
  const results = [];
  for (let i = 0; i < 1000; i += 1) {
    const result = await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1", chunkSize });
    results.push(result);
    if (result.state !== "EXPANDING") break;
  }
  return results;
}

beforeEach(() => setup());

describe("run expansion: dynamic audience in bounded chunks", () => {
  it("expands in chunks of at most chunkSize, dedupes per address and records every reason; records = rows + exclusions", async () => {
    const results = await expandAll(5);
    expect(results.at(-1)!.state).toBe("EXPANDED");
    expect(fixture.reads.every(read => read.limit === 5)).toBe(true);
    expect(fixture.reads).toHaveLength(Math.ceil(23 / 5));
    const run = db.runs[0];
    expect(run.cursor.phase).toBe("EXPANDED");
    expect(run.status).toBe("EXPANDING");
    expect(run.leaseOwner).toBeNull();
    // 10 distinct addresses minus those only on no-email records; one row per address.
    const addresses = new Set(fixture.leads.filter(l => l.email).map(l => l.email));
    expect(db.recipients).toHaveLength(addresses.size);
    expect(run.counts.records).toBe(23);
    expect(run.counts.recipients + db.exclusions.length).toBe(23);
    expect(run.reasons.NO_EMAIL).toBe(fixture.leads.filter(l => !l.email).length);
    expect(run.reasons.DUPLICATE_ADDRESS).toBe(fixture.leads.filter(l => l.email).length - addresses.size);
    // The most recent record (highest id here) is linked to each address.
    for (const row of db.recipients) {
      const latest = fixture.leads.filter(l => l.email === row.normalizedAddress).at(-1)!;
      expect(row.entityId).toBe(latest.id);
    }
    // Nothing outside the audience tables is written: no outbox, no send intent, no credits.
    expect(db.statements.some(s => /CommunicationOutbox|comm\.|CreditReservation|CommunicationCredit/.test(s))).toBe(false);
  });

  it("re-checks consent and suppression per address with stable reasons", async () => {
    fixture.blocked.set(recipientHash("person1@example.com"), "SUPPRESSED");
    fixture.blocked.set(recipientHash("person2@example.com"), "OPTED_OUT");
    fixture.blocked.set(recipientHash("person4@example.com"), "CONSENT_REQUIRED");
    await expandAll(4);
    const run = db.runs[0];
    expect(run.reasons).toMatchObject({ SUPPRESSED: 1, OPTED_OUT: 1, CONSENT_REQUIRED: 1 });
    expect(db.recipients.find(r => r.normalizedAddress === "person1@example.com")).toMatchObject({ eligibility: "EXCLUDED", status: "EXCLUDED", exclusionReason: "SUPPRESSED" });
    expect(run.counts.eligible).toBe(db.recipients.filter(r => r.eligibility === "ELIGIBLE").length);
  });

  it("never reads more than 1,000 records per chunk, whatever is asked", async () => {
    setup({ leads: 3 });
    await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1", chunkSize: 50_000 });
    expect(fixture.reads[0].limit).toBe(1000);
  });

  it("holds the run above the approved cap instead of truncating it (dynamic recheck)", async () => {
    setup({ leads: 40, definition: { maxRecipients: 3 } });
    const results = await expandAll(5);
    expect(results.at(-1)).toEqual({ state: "HELD", reason: "AUDIENCE_CAP_EXCEEDED" });
    expect(db.runs[0]).toMatchObject({ status: "HELD", statusReason: "AUDIENCE_CAP_EXCEEDED" });
    expect(db.runs[0].cursor.approvedCap).toBe(3);
    // It stopped at the first chunk that crossed the cap; a held run is never claimed again.
    expect(fixture.reads).toHaveLength(1);
    expect(await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w2" })).toEqual({ state: "NOT_CLAIMED" });
  });

  it("a worker whose lease was taken over writes nothing (generation fence)", async () => {
    db.beforeChunk = () => { db.runs[0].generation += 1; db.runs[0].leaseOwner = "w2"; };
    const result = await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1", chunkSize: 5 });
    expect(result).toEqual({ state: "LEASE_LOST" });
    expect(db.recipients).toHaveLength(0);
    expect(db.exclusions).toHaveLength(0);
  });

  it("another worker can't claim a live lease", async () => {
    await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1", chunkSize: 5 });
    expect(await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w2", chunkSize: 5 })).toEqual({ state: "NOT_CLAIMED" });
  });

  it("only expands runs of a RUNNING campaign", async () => {
    db.campaigns[0].status = "PAUSED";
    expect(await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1" })).toEqual({ state: "NOT_CLAIMED" });
  });
});

describe("run expansion holds", () => {
  it("an inactive or right-less execution owner holds the run", async () => {
    fixture.users.get(owner.id)!.status = "DEACTIVATED";
    expect(await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1" })).toEqual({ state: "HELD", reason: "OWNER_INACTIVE" });
    setup();
    fixture.users.set(owner.id, { ...owner, isTenantAdmin: false, role: { permissions: {} } });
    expect(await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1" })).toEqual({ state: "HELD", reason: "OWNER_FORBIDDEN" });
  });

  it("an owner who can no longer read a filter field holds the run (refused, never ignored)", async () => {
    fixture.users.set(owner.id, { ...owner, role: { permissions: { fieldPermissions: { leads: { source: "hidden" } } } } });
    expect(await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1" })).toEqual({ state: "HELD", reason: "FIELD_NOT_PERMITTED" });
    expect(fixture.reads).toHaveLength(0);
  });

  it("an inactive consent purpose holds the run", async () => {
    fixture.purposes[0].isActive = false;
    expect(await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1" })).toEqual({ state: "HELD", reason: "PURPOSE_UNAVAILABLE" });
  });

  it("a version without a frozen definition holds the run", async () => {
    db.definitions = [];
    expect(await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1" })).toEqual({ state: "HELD", reason: "AUDIENCE_DEFINITION_MISSING" });
  });
});

describe("snapshot vs dynamic (Q9)", () => {
  it("snapshot mode waits for a READY snapshot without reading anything, then reads only the frozen members", async () => {
    setup({ definition: { policy: "SNAPSHOT" }, snapshot: { id: "s1", status: "BUILDING" } });
    expect(await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1" })).toEqual({ state: "WAITING", reason: "SNAPSHOT_NOT_READY" });
    expect(db.runs[0].leaseOwner).toBeNull();
    expect(fixture.reads).toHaveLength(0);
    db.snapshots[0].status = "READY";
    // The snapshot froze 4 of the leads; later leads are not in it.
    db.members = fixture.leads.slice(0, 4).map(lead => ({ snapshotId: "s1", entityId: lead.id }));
    const results = await expandAll(3);
    expect(results.at(-1)!.state).toBe("EXPANDED");
    expect(db.runs[0].counts.records).toBe(4);
    expect(db.statements.filter(s => s.startsWith('select "entityId" from "MarketingCampaignAudienceSnapshotMember"')).length).toBeGreaterThan(0);
  });

  it("a FAILED snapshot holds the run", async () => {
    setup({ definition: { policy: "SNAPSHOT" }, snapshot: { id: "s1", status: "FAILED" } });
    expect(await expandRunChunk({ tenantId: T, runId: "run1", leaseOwner: "w1" })).toEqual({ state: "HELD", reason: "SNAPSHOT_FAILED" });
  });
});

describe("freezing the definition (submit)", () => {
  const author = { id: "u-author", tenantId: T, isTenantAdmin: false, role: { permissions: { emailCampaignsManage: true } }, permissionTemplates: [] };
  const version = (content: Row) => ({ id: "v1", tenantId: T, campaignId: "c1", content });

  beforeEach(() => {
    db.definitions = []; db.snapshots = []; db.audit = [];
    fixture.resolved = { module: "LEAD", filters: [{ conditions: [{ field: "customFields.salary", operator: "gt", value: 1 }] }], staticListId: null };
    fixture.personalisation = [];
    fixture.count = 12;
  });

  it("refuses a filter field the author can't see and writes nothing", async () => {
    db.versions = [version({ audience: { type: "FILTER", config: { filters: [] }, policy: "SNAPSHOT" }, caps: {}, schedule: {} })];
    const hidden = { ...author, role: { permissions: { emailCampaignsManage: true, fieldPermissions: { leads: { salary: "hidden" } } } } };
    await expect(freezeAudienceDefinition(tx(), hidden, { campaignId: "c1", versionId: "v1" })).rejects.toMatchObject({ code: "FIELD_NOT_PERMITTED", details: { fields: ["leads.salary"] } });
    expect(db.definitions).toHaveLength(0);
  });

  it("refuses a personalisation field the author can't see", async () => {
    db.versions = [version({ audience: { type: "FILTER", config: { filters: [] } }, caps: {}, schedule: {}, variants: [{ templateId: "t1" }] })];
    fixture.personalisation = [{ module: "opportunities", key: "amount" }];
    const hidden = { ...author, permissionTemplates: [{ permissions: { fieldPermissions: { opportunity: { amount: "hidden" } } } }] };
    await expect(freezeAudienceDefinition(tx(), hidden, { campaignId: "c1", versionId: "v1" })).rejects.toMatchObject({ code: "FIELD_NOT_PERMITTED", details: { fields: ["opportunities.amount"] } });
  });

  it("freezes a one-time SNAPSHOT definition (and queues its snapshot) once per version", async () => {
    db.versions = [version({ audience: { type: "FILTER", config: { filters: [] }, policy: "SNAPSHOT" }, caps: { maxRecipients: 50 }, schedule: {} })];
    const first = await freezeAudienceDefinition(tx(), author, { campaignId: "c1", versionId: "v1" });
    expect(first).toMatchObject({ created: true, recordCount: 12 });
    expect(first.definition).toMatchObject({ policy: "SNAPSHOT", purposeKey: "newsletter", maxRecipients: 50 });
    expect(first.definition.definitionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(db.snapshots).toHaveLength(1);
    expect(db.audit.map(row => row.action)).toEqual(["COMM_CAMPAIGN_AUDIENCE_FROZEN"]);
    const again = await freezeAudienceDefinition(tx(), author, { campaignId: "c1", versionId: "v1" });
    expect(again.created).toBe(false);
    expect(db.definitions).toHaveLength(1);
  });

  it("a recurring campaign is always DYNAMIC (no snapshot), recorded as forced", async () => {
    db.versions = [version({ audience: { type: "FILTER", config: { filters: [] }, policy: "SNAPSHOT" }, caps: { maxRecipients: 50 }, schedule: { recurrence: { freq: "WEEKLY" } } })];
    const result = await freezeAudienceDefinition(tx(), author, { campaignId: "c1", versionId: "v1" });
    expect(result.definition).toMatchObject({ policy: "DYNAMIC", policyForced: true });
    expect(db.snapshots).toHaveLength(0);
  });

  it("refuses MANUAL / external audiences (Q16)", async () => {
    db.versions = [version({ audience: { type: "MANUAL", config: { recipients: ["x@y.example"] } } })];
    await expect(freezeAudienceDefinition(tx(), author, { campaignId: "c1", versionId: "v1" })).rejects.toMatchObject({ code: "AUDIENCE_REQUIRED" });
  });
});

describe("preview / count API", () => {
  const user = { id: "u-author", tenantId: T, isTenantAdmin: true, role: { permissions: {} }, permissionTemplates: [] };
  beforeEach(() => {
    setup({ leads: 12 });
    fixture.gateAllowed = true;
    fixture.resolved = { module: "LEAD", filters: [], staticListId: null };
    fixture.personalisation = [];
    fixture.count = 12;
  });

  it("returns the exact total, a bounded breakdown and masked samples only", async () => {
    fixture.blocked.set(recipientHash("person1@example.com"), "OPTED_OUT");
    const preview = await previewAudience(user, { source: { type: "FILTER", filters: [] } });
    expect(preview.totalRecords).toBe(12);
    expect(preview.sample.records).toBe(12);
    expect(preview.sample.complete).toBe(true);
    expect(preview.sample.byReason.OPTED_OUT).toBe(1);
    expect(preview.sample.byReason.NO_EMAIL).toBe(fixture.leads.filter(l => !l.email).length);
    expect(preview.samples.length).toBeLessThanOrEqual(5);
    const json = JSON.stringify(preview);
    for (const lead of fixture.leads) if (lead.email) expect(json).not.toContain(lead.email);
    expect(preview.samples.find(sample => sample.address)!.address).toMatch(/^p\*+@e\*\*\*\.com$/);
    expect(fixture.reads[0].limit).toBe(200);
  });

  it("refuses unknown fields, MANUAL sources and hidden fields", async () => {
    await expect(previewAudience(user, { source: { type: "FILTER", filters: [] }, tenantId: "other" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(previewAudience(user, { source: { type: "MANUAL", recipients: [] } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const hidden = { ...user, isTenantAdmin: false, role: { permissions: { emailCampaignsManage: true, fieldPermissions: { leads: { email: "hidden" } } } } };
    await expect(previewAudience(hidden, { source: { type: "FILTER", filters: [] } })).rejects.toMatchObject({ code: "FIELD_NOT_PERMITTED", details: { fields: ["leads.email"] } });
  });

  it("the route maps gates, refusals and success, always no-store", async () => {
    const call = (body: unknown) => previewRoute(new Request("http://localhost/api/communications/audiences/preview", { method: "POST", body: JSON.stringify(body) }));
    session.user = user;
    const ok = await call({ source: { type: "FILTER", filters: [] } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    const bad = await call({ source: { type: "FILTER", filters: [] }, extra: 1 });
    expect(bad.status).toBe(400);
    expect(bad.headers.get("Cache-Control")).toBe("no-store");
    fixture.gateAllowed = false;
    const gated = await call({ source: { type: "FILTER", filters: [] } });
    expect(gated.status).toBe(403);
    expect((await gated.json()).errorCode).toBe("FEATURE_DISABLED");
    fixture.gateAllowed = true;
    session.user = { ...user, isTenantAdmin: false, role: { permissions: { emailCampaignsManage: true, fieldPermissions: { leads: { source: "hidden" } } } } };
    fixture.resolved = { module: "LEAD", filters: [{ conditions: [{ field: "source", operator: "equals", value: "web" }] }], staticListId: null };
    const refused = await call({ source: { type: "FILTER", filters: [{ conditions: [{ field: "source", operator: "equals", value: "web" }] }] } });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ errorCode: "FIELD_NOT_PERMITTED", fields: ["leads.source"] });
    expect(AudienceServiceError).toBeDefined();
  });
});
