import { beforeEach, describe, expect, it, vi } from "vitest";
import { campaignTransitionAllowed, isCampaignStatus } from "@/lib/communication-campaigns/state-machine";
import { campaignContentHash } from "@/lib/communication-campaigns/version";
import { approvalStatement, policyApprovalGuard } from "./helpers/comm-approval-memory";

// Communications P3 WP-3A: /api/communications/campaigns/** and the campaign service against an
// in-memory stand-in for the tables (the native PG16 run is scripts/comm-campaigns-smoke.ts). Covers:
// rights (Manage / Approve), the feature key, strict bodies, no-store, tenant isolation (another
// workspace's campaign is 404 and never listed; tenantId in a body is refused), versions and hashes, the
// guarded transitions incl. no self-approval and the RUNNING refusal, optimistic concurrency, rollback
// of refused writes, and that nothing touches runs, recipients or the outbox.

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  campaigns: [] as Row[],
  versions: [] as Row[],
  variants: [] as Row[],
  templates: [] as Row[],
  senders: [] as Row[],
  lists: [] as Row[],
  views: [] as Row[],
  gates: {} as Record<string, Row>,
  statements: [] as string[],
  contexts: [] as Array<{ tenantId: string | null }>,
  audit: [] as Row[],
  // WP-3H: approval policies and requests (tests/helpers/comm-approval-memory.ts).
  policies: [] as Row[],
  requests: [] as Row[],
  users: [] as Row[],
  roles: [] as Row[],
  notifications: [] as Row[],
}));
const session = vi.hoisted(() => ({ user: null as any }));

const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();

function value(token: string, p: any[]) {
  const t = token.trim();
  if (/^\$\d+$/.test(t)) return p[Number(t.slice(1)) - 1];
  if (t === "now()") return new Date().toISOString();
  if (/^'.*'$/.test(t)) return t.slice(1, -1);
  if (t === "null") return null;
  throw new Error(`unparsed value ${t}`);
}

// The guard trigger of migration 0186, as far as these tests need it.
function guard(before: Row, after: Row) {
  if (after.status !== before.status && !campaignTransitionAllowed(before.status, after.status)) throw Object.assign(new Error("CAMPAIGN_INVALID_TRANSITION"), { code: "23514" });
  if (before.status === "PENDING_APPROVAL" && after.status === "APPROVED") {
    const author = db.versions.find(v => v.id === after.approvedVersionId)?.createdBy;
    if (!after.approvedBy || [before.createdBy, before.submittedBy, author].includes(after.approvedBy)) throw Object.assign(new Error("CAMPAIGN_SELF_APPROVAL"), { code: "42501" });
  }
  policyApprovalGuard(db, before, after);
  after.lockVersion = before.lockVersion + 1;
}

function run(sql: string, p: any[] = []): { rows: Row[]; rowCount: number } {
  const s = norm(sql);
  db.statements.push(s);
  const out = (rows: Row[]) => ({ rows: rows.map(r => structuredClone(r)), rowCount: rows.length });
  if (/^select .* from "MarketingCampaign" c where c\."tenantId" = \$1 and c\.id = \$2( for update)?$/.test(s)) return out(db.campaigns.filter(c => c.tenantId === p[0] && c.id === p[1]));
  if (/^select .* from "MarketingCampaign" c where c\."tenantId" = \$1 and c\.engine = 'COMM_V1'/.test(s)) return out(db.campaigns.filter(c => c.tenantId === p[0] && c.engine === "COMM_V1"));
  if (s.startsWith('insert into "MarketingCampaign" as c')) {
    const cols = s.slice(s.indexOf("as c (") + 6, s.indexOf(") values")).split(", ").map(c => c.replace(/"/g, ""));
    const vals = s.slice(s.indexOf("values (") + 8, s.indexOf(") returning")).split(", ");
    const row: Row = { lockVersion: 0, launchState: null, currentVersionId: null, approvedVersionId: null, approvedBy: null, approvedAt: null, approvalBasis: null, submittedBy: null, submittedAt: null, statusReason: null, nextOccurrenceAt: null };
    cols.forEach((c, i) => { row[c] = value(vals[i], p); });
    db.campaigns.push(row);
    return out([row]);
  }
  if (s.startsWith('update "MarketingCampaign" as c set')) {
    const sets = s.slice(s.indexOf(" set ") + 5, s.indexOf(" where ")).split(", ");
    const conds = s.slice(s.indexOf(" where ") + 7, s.indexOf(" returning")).split(" and ");
    const target = db.campaigns.find(c => conds.every(cond => {
      const [col, tok] = cond.split(" = ");
      return c[col.replace(/^c\./, "").replace(/"/g, "")] === value(tok, p);
    }));
    if (!target) return out([]);
    const next = { ...target };
    for (const set of sets) {
      const [col, tok] = set.split(" = ");
      next[col.replace(/"/g, "")] = value(tok, p);
    }
    if (target.engine === "COMM_V1") guard(target, next);
    Object.assign(target, next);
    return out([target]);
  }
  if (/^select id, "versionNumber", .* from "MarketingCampaignVersion" where "tenantId" = \$1 and "campaignId" = \$2 and id = \$3$/.test(s)) return out(db.versions.filter(v => v.tenantId === p[0] && v.campaignId === p[1] && v.id === p[2]));
  if (/^select id, "versionNumber", .* from "MarketingCampaignVersion" where "tenantId" = \$1 and "campaignId" = \$2 order by/.test(s)) return out(db.versions.filter(v => v.tenantId === p[0] && v.campaignId === p[1]).sort((a, b) => b.versionNumber - a.versionNumber));
  if (s.startsWith('select coalesce(max("versionNumber"), 0)::int + 1 as n')) return out([{ n: Math.max(0, ...db.versions.filter(v => v.tenantId === p[0] && v.campaignId === p[1]).map(v => v.versionNumber)) + 1 }]);
  if (s.startsWith('insert into "MarketingCampaignVersion"')) {
    const row = { id: p[0], tenantId: p[1], campaignId: p[2], versionNumber: p[3], schemaVersion: p[4], contentHash: p[5], content: structuredClone(p[6]), createdBy: p[7], createdAt: new Date().toISOString() };
    db.versions.push(row);
    return out([row]);
  }
  if (s.startsWith('insert into "MarketingCampaignVariant"')) {
    db.variants.push({ id: p[0], tenantId: p[1], campaignId: p[2], versionId: p[3], variantKey: p[4], weight: p[5] });
    return out([]);
  }
  if (s.startsWith('select "approvalStatus" from "CommunicationTemplate"')) return out(db.templates.filter(r => r.tenantId === p[0] && r.id === p[1]));
  if (s.startsWith('select 1 from "SenderIdentity"')) return out(db.senders.filter(r => r.tenantId === p[0] && r.id === p[1]));
  if (s.startsWith('select id from "LeadList"')) return out(db.lists.filter(r => r.tenantId === p[0] && r.id === p[1]));
  if (s.startsWith('select id from "CustomReport"')) return out(db.views.filter(r => r.tenantId === p[0] && r.id === p[1]));
  // Whether a person can open a view: the view, then the person's role, teams and groups.
  if (s.startsWith('select module, "isPublic", config, "createdBy" from "CustomReport"')) return out(db.views.filter(r => r.id === p[0] && r.tenantId === p[1]));
  if (/^select ("roleId"|"teamId"::text as "teamId") from "User"/.test(s) || s.startsWith('select "groupId" from "SalesGroupMember"')) return out([]);
  const approval = approvalStatement(db, s, p);
  if (approval) return approval;
  throw new Error(`unexpected SQL: ${s.slice(0, 160)}`);
}

vi.mock("@/lib/db/transaction", () => ({
  withTransaction: async (ctx: { tenantId: string | null }, fn: (tx: unknown) => Promise<unknown>) => {
    db.contexts.push({ tenantId: ctx?.tenantId ?? null });
    const saved = structuredClone({ campaigns: db.campaigns, versions: db.versions, variants: db.variants, policies: db.policies, requests: db.requests, notifications: db.notifications });
    try {
      return await fn({ query: async (sql: string, params: any[]) => run(sql, params) });
    } catch (error) {
      Object.assign(db, saved); // rollback
      throw error;
    }
  },
}));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: vi.fn(async (_user: unknown, row: Row) => { db.audit.push(row); return "audit-id"; }) }));
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: vi.fn(async () => true) }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: vi.fn(async (input: Row) => { db.notifications.push(input); }) }));
vi.mock("@/lib/server/comm-gates", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/server/comm-gates")>();
  return {
    ...actual,
    loadTenantCommunicationGateSnapshot: vi.fn(async (_tx: unknown, tenantId: string) => ({ emergencyStop: false, tenantStatus: "ACTIVE", entitlements: db.gates[tenantId] ?? {}, domainsEnabled: false })),
  };
});
const catalogue = vi.hoisted(() => {
  class TemplateCatalogueError extends Error {
    constructor(readonly code: string) { super(code); }
  }
  return { TemplateCatalogueError, markTemplateVersionUsed: vi.fn(async (_tx: unknown, _tenantId: string, _id: string) => undefined) };
});
vi.mock("@/lib/server/communication-template-catalogue", () => catalogue);
// WP-3D's audience freeze (called by submit in the same transaction); native behaviour in the PG16 smokes.
const audiences = vi.hoisted(() => {
  class AudienceServiceError extends Error {
    constructor(readonly code: string, readonly details: { fields?: string[]; field?: string } = {}) { super(code); }
  }
  return {
    AudienceServiceError,
    refuse: null as null | { code: string; fields?: string[] },
    recordCount: null as number | null,
    calls: [] as Array<{ campaignId: string; versionId: string; purposeKey?: string | null }>,
  };
});
vi.mock("@/lib/server/communication-audiences", () => ({
  AudienceServiceError: audiences.AudienceServiceError,
  freezeAudienceDefinition: vi.fn(async (_tx: unknown, _user: unknown, input: { campaignId: string; versionId: string; purposeKey?: string | null }) => {
    audiences.calls.push(input);
    if (audiences.refuse) throw new audiences.AudienceServiceError(audiences.refuse.code, audiences.refuse.fields ? { fields: audiences.refuse.fields } : {});
    return { definition: { definitionHash: `def-${input.versionId}`, permissionCheck: { recordCountAtFreeze: audiences.recordCount } }, recordCount: audiences.recordCount, created: true, snapshotId: null };
  }),
}));

// WP-3F run control (launch checks, launch run, pause/cancel/resume hooks): proved natively by
// scripts/comm-campaign-execution-e2e.ts; here the campaign service's calls into it are observed.
const runControl = vi.hoisted(() => ({
  startCheck: { ok: false, reason: "FEATURE_DISABLED" } as { ok: true; domainId: string | null } | { ok: false; reason: string },
  calls: [] as Array<{ hook: string; campaignId: string }>,
}));
vi.mock("@/lib/server/communication-campaign-run-control", () => ({
  runStartChecks: vi.fn(async () => runControl.startCheck),
  createLaunchRun: vi.fn(async (_tx: unknown, input: { campaignId: string }) => { runControl.calls.push({ hook: "launch", campaignId: input.campaignId }); return { runId: "run-1", releaseAt: new Date().toISOString() }; }),
  onCampaignPaused: vi.fn(async (_tx: unknown, row: { id: string }) => { runControl.calls.push({ hook: "paused", campaignId: row.id }); return { runs: 0, parked: 0, cancelled: 0 }; }),
  onCampaignCancelled: vi.fn(async (_tx: unknown, row: { id: string }) => { runControl.calls.push({ hook: "cancelled", campaignId: row.id }); return { runs: 0, parked: 0, cancelled: 0 }; }),
  onCampaignResumed: vi.fn(async (_tx: unknown, row: { id: string }) => { runControl.calls.push({ hook: "resumed", campaignId: row.id }); return { runs: 0, parked: 0, cancelled: 0 }; }),
}));

vi.mock("@/lib/server/auth", () => ({
  requireInternalUser: vi.fn(async () => {
    if (!session.user) throw new Error("UNAUTHORIZED");
    if (session.user.isPartner) throw new Error("FORBIDDEN");
    return session.user;
  }),
}));

import * as listRoute from "@/app/api/communications/campaigns/route";
import * as itemRoute from "@/app/api/communications/campaigns/[id]/route";
import * as transitionRoute from "@/app/api/communications/campaigns/[id]/transitions/route";
import * as versionsRoute from "@/app/api/communications/campaigns/[id]/versions/route";
import * as versionRoute from "@/app/api/communications/campaigns/[id]/versions/[versionId]/route";

const ON = { status: "ENABLED" };
const ALL_ON = { COMMUNICATIONS_EMAIL: ON, COMMUNICATIONS_EMAIL_BULK: ON, COMMUNICATIONS_EMAIL_CAMPAIGNS: ON };
const users = {
  adminA: { id: "u-admin-a", tenantId: "t-a", isTenantAdmin: true },
  admin2A: { id: "u-admin2-a", tenantId: "t-a", isTenantAdmin: true },
  managerA: { id: "u-mgr-a", tenantId: "t-a", role: { permissions: { emailCampaignsManage: true } } },
  approverA: { id: "u-apr-a", tenantId: "t-a", role: { permissions: { emailCampaignsApprove: true } } },
  viewerA: { id: "u-view-a", tenantId: "t-a", role: { permissions: { modules: { leads: "full" } } } },
  partnerA: { id: "u-partner-a", tenantId: "t-a", isPartner: true },
  adminB: { id: "u-admin-b", tenantId: "t-b", isTenantAdmin: true },
  adminC: { id: "u-admin-c", tenantId: "t-c", isTenantAdmin: true },
};
const FUTURE = new Date(Date.now() + 7 * 86_400_000).toISOString();

function req(method: string, body?: unknown) {
  return new Request("http://localhost/api/communications/campaigns", { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
}
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
async function as(user: Row | null, call: () => Promise<Response>) {
  session.user = user;
  const response = await call();
  return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() };
}
const create = (user: Row, body: Row | string) => as(user, () => listRoute.POST(req("POST", body)));
const transition = (user: Row, id: string, body: Row) => as(user, () => transitionRoute.POST(req("POST", body), params({ id })));
const patch = (user: Row, id: string, body: Row) => as(user, () => itemRoute.PATCH(req("PATCH", body), params({ id })));
const get = (user: Row, id: string) => as(user, () => itemRoute.GET(req("GET"), params({ id })));

const READY = { name: "Spring intake", subject: "Apply now", body: "Hello", audience: { type: "LEAD_LIST", leadListId: "list-a" }, senderIdentityId: "sender-a" };

beforeEach(() => {
  Object.assign(db, { campaigns: [], versions: [], variants: [], statements: [], contexts: [], audit: [], policies: [], requests: [], notifications: [] });
  const people = (Object.values(users) as Row[]).filter(u => u.tenantId === "t-a" && !u.isPartner);
  db.users = people.map(u => ({ id: u.id, tenantId: u.tenantId, roleId: u.id }));
  db.roles = people.map(u => ({ id: u.id, tenantId: u.tenantId, permissions: u.isTenantAdmin ? { modules: { admin: "full" } } : u.role?.permissions ?? {} }));
  db.templates = [{ tenantId: "t-a", id: "tpl-a", approvalStatus: "APPROVED" }, { tenantId: "t-a", id: "tpl-draft", approvalStatus: "DRAFT" }, { tenantId: "t-b", id: "tpl-b", approvalStatus: "APPROVED" }];
  db.senders = [{ tenantId: "t-a", id: "sender-a" }, { tenantId: "t-b", id: "sender-b" }];
  db.lists = [{ tenantId: "t-a", id: "list-a" }, { tenantId: "t-b", id: "list-b" }];
  db.views = [
    { tenantId: "t-a", id: "view-a", module: "LEADS", isPublic: true, config: { scope: "TENANT_DEFAULT" }, createdBy: "someone" },
    { tenantId: "t-a", id: "view-private", module: "LEADS", isPublic: false, config: { scope: "PRIVATE" }, createdBy: users.managerA.id },
  ];
  db.gates = { "t-a": { ...ALL_ON }, "t-b": { ...ALL_ON }, "t-c": { COMMUNICATIONS_EMAIL: ON, COMMUNICATIONS_EMAIL_BULK: ON } };
  session.user = null;
  catalogue.markTemplateVersionUsed.mockClear();
});

describe("access", () => {
  it("signed out 401, partner 403, campaigns key off 403 FEATURE_DISABLED; every answer is no-store", async () => {
    const out = await as(null, () => listRoute.GET(req("GET")));
    expect(out.status).toBe(401);
    expect(out.cache).toBe("no-store");
    expect((await as(users.partnerA, () => listRoute.GET(req("GET")))).status).toBe(403);
    const off = await as(users.adminC, () => listRoute.GET(req("GET")));
    expect(off).toMatchObject({ status: 403, cache: "no-store", body: { errorCode: "FEATURE_DISABLED" } });
  });

  it("Manage creates and edits; Approve alone may read but not create; no right at all is refused", async () => {
    const created = await create(users.managerA, READY);
    expect(created).toMatchObject({ status: 201, cache: "no-store", body: { campaign: { status: "DRAFT", engine: "COMM_V1", channel: "EMAIL", category: "MARKETING", lockVersion: 0, rights: { manage: true, approve: false } } } });
    expect((await create(users.approverA, READY)).body).toMatchObject({ errorCode: "FORBIDDEN" });
    expect((await as(users.approverA, () => listRoute.GET(req("GET")))).status).toBe(200);
    expect((await as(users.viewerA, () => listRoute.GET(req("GET")))).body).toMatchObject({ errorCode: "FORBIDDEN" });
  });

  it("bodies are strict: unknown fields (tenantId, engine, status, approvedBy) and external recipients are refused", async () => {
    for (const extra of [{ tenantId: "t-b" }, { engine: "LEGACY" }, { status: "APPROVED" }, { approvedBy: "u-admin-a" }, { channel: "SMS" }, { category: "TRANSACTIONAL" }]) {
      expect((await create(users.adminA, { ...READY, ...extra })).status, JSON.stringify(extra)).toBe(400);
    }
    expect((await create(users.adminA, { ...READY, audience: { type: "MANUAL", recipients: ["x@example.com"] } })).status).toBe(400);
    expect((await create(users.adminA, "not json")).status).toBe(400);
    expect((await create(users.adminA, { ...READY, scheduleTimezone: "Mars/Olympus" })).status).toBe(400);
    expect(db.campaigns).toHaveLength(0);
  });

  it("references must be the workspace's own (another workspace's list, sender or template is refused)", async () => {
    for (const ref of [{ audience: { type: "LEAD_LIST", leadListId: "list-b" } }, { senderIdentityId: "sender-b" }, { templateId: "tpl-b" }]) {
      const out = await create(users.adminA, { ...READY, ...ref });
      expect(out).toMatchObject({ status: 400, body: { errorCode: "REFERENCE_NOT_FOUND" } });
    }
  });
});

describe("what a campaign may use: views, lists and templates its people can open", () => {
  const privateView = { audience: { type: "SAVED_VIEW", savedViewId: "view-private", module: "LEADS" } };
  const submit = (user: Row, id: string, lock = 0) => transition(user, id, { action: "submit", expectedLockVersion: lock });

  it("somebody else's private view is refused on save, for admins too, in plain words; its owner may use it", async () => {
    expect(await create(users.adminA, { ...READY, ...privateView })).toMatchObject({ status: 400, body: { errorCode: "REFERENCE_NOT_FOUND", errors: ["AUDIENCE_VIEW_NOT_OPEN"], message: "You can't open the chosen view. Choose another one." } });
    expect(db.campaigns).toHaveLength(0);
    expect((await create(users.managerA, { ...READY, ...privateView })).status).toBe(201);
    expect((await create(users.adminA, { ...READY, audience: { type: "SAVED_VIEW", savedViewId: "view-a", module: "LEADS" } })).status).toBe(201);
  });

  it("a person without the leads right can't choose a list", async () => {
    const noLeads = { ...users.managerA, role: { permissions: { ...users.managerA.role.permissions, modules: { leads: "none" } } } };
    expect((await create(noLeads, READY)).body).toMatchObject({ errors: ["AUDIENCE_LIST_NOT_OPEN"], message: "You can't open the chosen list. Choose another one." });
  });

  it("a colleague may rename and send the owner's campaign; once the owner loses the view too, it isn't submitted or launched", async () => {
    const { campaign } = (await create(users.managerA, { ...READY, ...privateView })).body;
    const renamed = await patch(users.adminA, campaign.id, { expectedLockVersion: 0, name: "Renamed", ...privateView });
    expect(renamed.status).toBe(200);
    const approved = await submit(users.adminA, campaign.id, renamed.body.campaign.lockVersion);
    expect(approved.body.campaign).toMatchObject({ status: "APPROVED" });

    db.views[1].createdBy = "someone-else";
    const launched = await transition(users.managerA, campaign.id, { action: "launch", expectedLockVersion: approved.body.campaign.lockVersion });
    expect(launched).toMatchObject({ status: 422, body: { errorCode: "VALIDATION_FAILED", errors: ["AUDIENCE_VIEW_NOT_OPEN"], message: "You can't open the chosen view. Choose another one." } });
    expect(db.campaigns[0].status).toBe("APPROVED");

    const other = (await create(users.managerA, { ...READY })).body.campaign;
    Object.assign(db.campaigns[1], { audienceType: "SAVED_VIEW", audienceConfig: { savedViewId: "view-private", module: "LEADS" } });
    expect((await submit(users.managerA, other.id)).body).toMatchObject({ errorCode: "VALIDATION_FAILED", errors: ["AUDIENCE_VIEW_NOT_OPEN"] });
  });

  it("a template that isn't approved is refused on save (A/B versions too); a campaign that already has one can be renamed, not submitted or launched", async () => {
    const words = "The chosen template isn't approved yet. Get it approved, or choose another one.";
    expect(await create(users.adminA, { ...READY, templateId: "tpl-draft" })).toMatchObject({ status: 400, body: { errors: ["TEMPLATE_NOT_APPROVED"], message: words } });
    const { campaign } = (await create(users.adminA, { ...READY, templateId: "tpl-a" })).body;
    expect((await patch(users.adminA, campaign.id, { expectedLockVersion: 0, templateId: "tpl-draft" })).body).toMatchObject({ errors: ["TEMPLATE_NOT_APPROVED"] });

    db.campaigns[0].templateId = "tpl-draft";
    const renamed = await patch(users.adminA, campaign.id, { expectedLockVersion: 0, name: "Older campaign", templateId: "tpl-draft" });
    expect(renamed.status).toBe(200);
    const lock = renamed.body.campaign.lockVersion;
    expect((await submit(users.adminA, campaign.id, lock)).body).toMatchObject({ errorCode: "VALIDATION_FAILED", errors: ["TEMPLATE_NOT_APPROVED"], message: words });

    db.templates[1].approvalStatus = "APPROVED";
    const approved = (await submit(users.adminA, campaign.id, lock)).body.campaign;
    db.templates[1].approvalStatus = "DRAFT";
    expect((await transition(users.adminA, campaign.id, { action: "launch", expectedLockVersion: approved.lockVersion })).body).toMatchObject({ errors: ["TEMPLATE_NOT_APPROVED"], message: words });
  });
});

describe("tenant isolation", () => {
  it("another workspace's campaign is 404 everywhere and is never listed; every transaction runs in the session's workspace", async () => {
    const { body } = await create(users.adminA, READY);
    const id = body.campaign.id;
    expect((await get(users.adminB, id)).status).toBe(404);
    expect((await patch(users.adminB, id, { expectedLockVersion: 0, name: "Hijack" })).status).toBe(404);
    expect((await transition(users.adminB, id, { action: "submit", expectedLockVersion: 0 })).status).toBe(404);
    expect((await as(users.adminB, () => versionsRoute.GET(req("GET"), params({ id })))).status).toBe(404);
    expect((await as(users.adminB, () => listRoute.GET(req("GET")))).body.campaigns).toEqual([]);
    expect((await as(users.adminA, () => listRoute.GET(req("GET")))).body.campaigns.map((c: Row) => c.id)).toEqual([id]);
    expect(db.campaigns[0]).toMatchObject({ name: "Spring intake", status: "DRAFT" });
    for (const ctx of db.contexts) expect(["t-a", "t-b"]).toContain(ctx.tenantId);
    // Every campaign statement names the workspace as $1.
    for (const s of db.statements.filter(x => x.includes('"MarketingCampaign"') && !x.startsWith("insert"))) expect(s).toMatch(/"tenantId" = \$1/);
  });

  it("a legacy campaign id is refused on the engine routes (one path per campaign)", async () => {
    db.campaigns.push({ id: "legacy-1", tenantId: "t-a", engine: "LEGACY", status: "DRAFT", lockVersion: 0 });
    expect((await get(users.adminA, "legacy-1")).body).toMatchObject({ errorCode: "CAMPAIGN_ENGINE_MISMATCH" });
    expect((await transition(users.adminA, "legacy-1", { action: "cancel", expectedLockVersion: 0 })).status).toBe(409);
  });
});

describe("submit, versions and approvals", () => {
  async function ready(user: Row = users.managerA, extra: Row = {}) {
    return (await create(user, { ...READY, ...extra })).body.campaign;
  }

  it("no approvals by default (P3-Q4): submit freezes version 1 and approves with basis NO_POLICY", async () => {
    const c = await ready();
    const out = await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: 0 });
    expect(out).toMatchObject({ status: 200, cache: "no-store", body: { campaign: { status: "APPROVED", approvalBasis: "NO_POLICY", approvedBy: null, lockVersion: 2, submittedBy: users.managerA.id }, version: { versionNumber: 1 } } });
    expect(out.body.campaign.approvedVersionId).toBe(out.body.version.id);
    const version = db.versions[0];
    expect(version.contentHash).toBe(campaignContentHash(version.content));
    expect(db.variants).toMatchObject([{ versionId: version.id, variantKey: "A", weight: 100 }]);
    const detail = await as(users.managerA, () => versionRoute.GET(req("GET"), params({ id: c.id, versionId: version.id })));
    expect(detail.body.version).toMatchObject({ versionNumber: 1, contentHash: version.contentHash, content: { variants: [{ subject: "Apply now", senderIdentityId: "sender-a" }] } });
    expect(db.audit.map(a => a.action)).toEqual(["COMM_CAMPAIGN_CREATED", "COMM_CAMPAIGN_VERSION_FROZEN", "COMM_CAMPAIGN_TRANSITION", "COMM_CAMPAIGN_TRANSITION"]);
    expect(db.audit.slice(2).map(a => a.diff.action)).toEqual(["submit", "validation_passed"]);
  });

  it("a requested review: author and submitter can't approve or reject (admins included); another approver can", async () => {
    const c = await ready(users.adminA);
    const pending = await transition(users.admin2A, c.id, { action: "submit", expectedLockVersion: 0, requestApproval: true });
    expect(pending.body.campaign).toMatchObject({ status: "PENDING_APPROVAL", approvalBasis: "REQUESTED", submittedBy: users.admin2A.id });
    const lock = pending.body.campaign.lockVersion;
    // adminA wrote it, admin2A submitted it: both hold the Approve right as admins, both are refused.
    for (const self of [users.adminA, users.admin2A]) {
      expect((await transition(self, c.id, { action: "approve", expectedLockVersion: lock })).body).toMatchObject({ errorCode: "SELF_APPROVAL_FORBIDDEN" });
      expect((await transition(self, c.id, { action: "reject", expectedLockVersion: lock, reason: "no" })).status).toBe(403);
    }
    // Manage alone is not Approve.
    expect((await transition(users.managerA, c.id, { action: "approve", expectedLockVersion: lock })).body).toMatchObject({ errorCode: "FORBIDDEN" });
    expect((await transition(users.approverA, c.id, { action: "reject", expectedLockVersion: lock })).body).toMatchObject({ errorCode: "REASON_REQUIRED" });
    const approved = await transition(users.approverA, c.id, { action: "approve", expectedLockVersion: lock });
    expect(approved.body.campaign).toMatchObject({ status: "APPROVED", approvedBy: users.approverA.id, approvedVersionId: db.versions[0].id });
  });

  it("reject needs a reason, then reopen goes back to DRAFT", async () => {
    const c = await ready();
    const pending = (await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: 0, requestApproval: true })).body.campaign;
    const rejected = await transition(users.approverA, c.id, { action: "reject", expectedLockVersion: pending.lockVersion, reason: "Wrong list" });
    expect(rejected.body.campaign).toMatchObject({ status: "REJECTED", statusReason: "Wrong list", approvedVersionId: null });
    const reopened = await transition(users.managerA, c.id, { action: "reopen", expectedLockVersion: rejected.body.campaign.lockVersion });
    expect(reopened.body.campaign).toMatchObject({ status: "DRAFT", approvalBasis: null });
  });

  it("freezing a version marks its template version used (WP-3B), once, in the submit transaction", async () => {
    const c = await ready(users.managerA, { templateId: "tpl-a", body: "" });
    const first = (await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: 0 })).body.campaign;
    expect(catalogue.markTemplateVersionUsed).toHaveBeenCalledTimes(1);
    expect(catalogue.markTemplateVersionUsed.mock.calls[0].slice(1)).toEqual(["t-a", "tpl-a"]);
    // An unchanged resubmit reuses the version and doesn't mark again.
    const reopened = (await transition(users.managerA, c.id, { action: "reopen", expectedLockVersion: first.lockVersion })).body.campaign;
    await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: reopened.lockVersion });
    expect(catalogue.markTemplateVersionUsed).toHaveBeenCalledTimes(1);
    // A template that vanished meanwhile: the submit is refused and rolled back.
    const d = await ready(users.managerA, { templateId: "tpl-a", body: "" });
    catalogue.markTemplateVersionUsed.mockRejectedValueOnce(new catalogue.TemplateCatalogueError("TEMPLATE_NOT_FOUND"));
    expect((await transition(users.managerA, d.id, { action: "submit", expectedLockVersion: 0 })).body).toMatchObject({ errorCode: "REFERENCE_NOT_FOUND", errors: ["TEMPLATE_NOT_FOUND"] });
    expect(db.campaigns.find(row => row.id === d.id)).toMatchObject({ status: "DRAFT", lockVersion: 0 });
    expect(db.versions.filter(v => v.campaignId === d.id)).toHaveLength(0);
  });

  it("validation failures list what's missing and write nothing (no version, no state change)", async () => {
    const c = (await create(users.managerA, { name: "Empty" })).body.campaign;
    const out = await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: 0 });
    expect(out).toMatchObject({ status: 422, body: { errorCode: "VALIDATION_FAILED", errors: expect.arrayContaining(["SUBJECT_REQUIRED", "CONTENT_REQUIRED", "AUDIENCE_REQUIRED"]) } });
    expect(db.versions).toHaveLength(0);
    expect(db.campaigns[0]).toMatchObject({ status: "DRAFT", lockVersion: 0 });
    const dynamic = (await create(users.managerA, { ...READY, audiencePolicy: "DYNAMIC" })).body.campaign;
    expect((await transition(users.managerA, dynamic.id, { action: "submit", expectedLockVersion: 0 })).body.errors).toContain("MAX_RECIPIENTS_REQUIRED_FOR_DYNAMIC");
  });

  it("a material edit of an approved campaign drops the approval (back to DRAFT); name-only edits don't; an unchanged resubmit reuses the version", async () => {
    const c = await ready();
    let current = (await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: 0 })).body.campaign;
    const renamed = await patch(users.managerA, c.id, { expectedLockVersion: current.lockVersion, name: "Renamed" });
    expect(renamed.body).toMatchObject({ approvalReset: false, campaign: { status: "APPROVED", name: "Renamed" } });
    current = renamed.body.campaign;
    const edited = await patch(users.managerA, c.id, { expectedLockVersion: current.lockVersion, subject: "Apply today" });
    expect(edited.body).toMatchObject({ approvalReset: true, campaign: { status: "DRAFT", approvedVersionId: null, subject: "Apply today" } });
    const resubmitted = (await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: edited.body.campaign.lockVersion })).body;
    expect(resubmitted.version.versionNumber).toBe(2);
    // A third submit with identical content reuses version 2.
    const reopened = (await transition(users.managerA, c.id, { action: "reopen", expectedLockVersion: resubmitted.campaign.lockVersion })).body.campaign;
    const again = (await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: reopened.lockVersion })).body;
    expect(again.version.id).toBe(resubmitted.version.id);
    expect(db.versions.map(v => v.versionNumber)).toEqual([1, 2]);
    expect((await as(users.managerA, () => versionsRoute.GET(req("GET"), params({ id: c.id })))).body.versions.map((v: Row) => v.versionNumber)).toEqual([2, 1]);
  });

  it("a stale lockVersion is CAMPAIGN_VERSION_CONFLICT and changes nothing", async () => {
    const c = await ready();
    expect((await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: 5 })).body).toMatchObject({ errorCode: "CAMPAIGN_VERSION_CONFLICT" });
    expect((await patch(users.managerA, c.id, { expectedLockVersion: 9, name: "x" })).status).toBe(409);
    expect(db.campaigns[0]).toMatchObject({ status: "DRAFT", lockVersion: 0, name: "Spring intake" });
  });
});

describe("schedule, pause, cancel, and no sending", () => {
  it("schedule -> pause -> resume (SCHEDULED) -> cancel; launch is refused when the start checks fail and writes nothing itself", async () => {
    runControl.startCheck = { ok: false, reason: "FEATURE_DISABLED" };
    runControl.calls.length = 0;
    const c = (await create(users.managerA, { ...READY, scheduledAt: FUTURE, scheduleTimezone: "Asia/Kolkata" })).body.campaign;
    const approved = (await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: 0 })).body.campaign;
    const launch = await transition(users.managerA, c.id, { action: "launch", expectedLockVersion: approved.lockVersion });
    expect(launch).toMatchObject({ status: 422, body: { errorCode: "VALIDATION_FAILED", errors: ["FEATURE_DISABLED"] } });
    expect(db.campaigns[0].status).toBe("APPROVED");
    const scheduled = (await transition(users.managerA, c.id, { action: "schedule", expectedLockVersion: approved.lockVersion })).body.campaign;
    expect(scheduled).toMatchObject({ status: "SCHEDULED", nextOccurrenceAt: new Date(FUTURE).toISOString() });
    expect((await transition(users.managerA, c.id, { action: "launch", expectedLockVersion: scheduled.lockVersion })).body.errorCode).toBe("VALIDATION_FAILED");
    expect(runControl.calls.filter(call => call.hook === "launch")).toHaveLength(0);
    const paused = (await transition(users.managerA, c.id, { action: "pause", expectedLockVersion: scheduled.lockVersion })).body.campaign;
    expect(paused).toMatchObject({ status: "PAUSED", nextOccurrenceAt: null });
    const resumed = (await transition(users.managerA, c.id, { action: "resume", expectedLockVersion: paused.lockVersion })).body.campaign;
    expect(resumed.status).toBe("SCHEDULED");
    const cancelled = await as(users.managerA, () => itemRoute.DELETE(req("DELETE", { expectedLockVersion: resumed.lockVersion, reason: "Event moved" }), params({ id: c.id })));
    expect(cancelled.body.campaign).toMatchObject({ status: "CANCELLED", statusReason: "Event moved" });
    expect((await transition(users.managerA, c.id, { action: "reopen", expectedLockVersion: cancelled.body.campaign.lockVersion })).body.errorCode).toBe("INVALID_TRANSITION");
    // Runs and messages are touched only through the run-control hooks (pause, cancel), never by SQL here.
    expect(db.statements.some(s => /MarketingCampaignRun|MarketingCampaignRecipient|CommunicationOutbox|PlatformMessageIntent|comm\./.test(s))).toBe(false);
    expect(runControl.calls.map(call => call.hook)).toEqual(["paused", "cancelled"]);
    expect(db.campaigns.every(row => isCampaignStatus(row.status) && row.status !== "RUNNING")).toBe(true);
  });

  it("WP-3F: launch passes the start checks -> RUNNING with one launch run; pause and resume into RUNNING call the run hooks", async () => {
    runControl.startCheck = { ok: true, domainId: null };
    runControl.calls.length = 0;
    const c = (await create(users.managerA, READY)).body.campaign;
    const approved = (await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: 0 })).body.campaign;
    const running = (await transition(users.managerA, c.id, { action: "launch", expectedLockVersion: approved.lockVersion })).body.campaign;
    expect(running).toMatchObject({ status: "RUNNING", nextOccurrenceAt: null });
    const paused = (await transition(users.managerA, c.id, { action: "pause", expectedLockVersion: running.lockVersion })).body.campaign;
    expect(paused.status).toBe("PAUSED");
    const resumed = (await transition(users.managerA, c.id, { action: "resume", expectedLockVersion: paused.lockVersion })).body.campaign;
    expect(resumed.status).toBe("RUNNING");
    expect(runControl.calls).toEqual([{ hook: "launch", campaignId: c.id }, { hook: "paused", campaignId: c.id }, { hook: "resumed", campaignId: c.id }]);
    runControl.startCheck = { ok: false, reason: "FEATURE_DISABLED" };
  });

  it("an unknown action or extra transition field is refused", async () => {
    const c = (await create(users.managerA, READY)).body.campaign;
    expect((await transition(users.managerA, c.id, { action: "send_now", expectedLockVersion: 0 })).status).toBe(400);
    expect((await transition(users.managerA, c.id, { action: "submit", expectedLockVersion: 0, status: "APPROVED" })).status).toBe(400);
    expect((await transition(users.managerA, c.id, { action: "submit" })).status).toBe(400);
  });
});
