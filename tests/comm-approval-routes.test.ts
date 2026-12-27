import { beforeEach, describe, expect, it, vi } from "vitest";
import { campaignTransitionAllowed } from "@/lib/communication-campaigns/state-machine";
import { approvalStatement, policyApprovalGuard } from "./helpers/comm-approval-memory";

// Communications P3 WP-3H: approval policies (/api/communications/approval-policies/**), policy evaluation
// at submit, approval requests bound to the version hash, multi-level decisions, self-approval refusal at
// every level, invalidation on a material change, the run-time recheck, and engine campaigns in the shared
// approval inbox (/api/approvals, /api/approvals/decide) beside legacy ones. In-memory stand-in for the
// tables (with migration 0186/0193 trigger rules); the native PG16 run is scripts/comm-approvals-smoke.ts.

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  campaigns: [] as Row[],
  versions: [] as Row[],
  variants: [] as Row[],
  policies: [] as Row[],
  requests: [] as Row[],
  users: [] as Row[],
  roles: [] as Row[],
  lists: [] as Row[],
  gates: {} as Record<string, Row>,
  statements: [] as string[],
  audit: [] as Row[],
  notifications: [] as Row[],
}));
const session = vi.hoisted(() => ({ user: null as any }));
const legacy = vi.hoisted(() => ({ updateMarketingCampaignStatusForTenant: vi.fn(async (_u: unknown, id: string, status: string) => ({ id, status })) }));

const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();
function value(token: string, p: any[]) {
  const t = token.trim();
  if (/^\$\d+$/.test(t)) return p[Number(t.slice(1)) - 1];
  if (t === "now()") return new Date().toISOString();
  if (/^'.*'$/.test(t)) return t.slice(1, -1);
  if (t === "null") return null;
  throw new Error(`unparsed value ${t}`);
}

// Migration 0186's guard (as far as needed) plus 0193's policy-approval check.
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
  if (s.startsWith('select coalesce(max("versionNumber"), 0)::int + 1 as n')) return out([{ n: Math.max(0, ...db.versions.filter(v => v.tenantId === p[0] && v.campaignId === p[1]).map(v => v.versionNumber)) + 1 }]);
  if (s.startsWith('insert into "MarketingCampaignVersion"')) {
    const row = { id: p[0], tenantId: p[1], campaignId: p[2], versionNumber: p[3], schemaVersion: p[4], contentHash: p[5], content: structuredClone(p[6]), createdBy: p[7], createdAt: new Date().toISOString() };
    db.versions.push(row);
    return out([row]);
  }
  if (s.startsWith('insert into "MarketingCampaignVariant"')) return out([]);
  if (s.startsWith('select id from "LeadList"')) return out(db.lists.filter(r => r.tenantId === p[0] && r.id === p[1]));
  if (s.startsWith('select 1 from "SenderIdentity"')) return out([{ ok: 1 }]);
  const approval = approvalStatement(db, s, p);
  if (approval) return approval;
  throw new Error(`unexpected SQL: ${s.slice(0, 160)}`);
}

vi.mock("@/lib/db/transaction", () => ({
  withTransaction: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) => {
    const saved = structuredClone({ campaigns: db.campaigns, versions: db.versions, policies: db.policies, requests: db.requests, notifications: db.notifications, audit: db.audit });
    try {
      return await fn({ query: async (sql: string, params: any[]) => run(sql, params) });
    } catch (error) {
      Object.assign(db, saved); // rollback
      throw error;
    }
  },
}));
// Legacy inbox sources read through @/lib/db/query: none pending in these tests.
// Reads on a campaign's own transaction (who can open its list) go to the stand-in above.
vi.mock("@/lib/db/query", () => ({ query: vi.fn(async (sql: string, p: any[], tx?: unknown) => (tx ? run(sql, p).rows : [])), queryOne: vi.fn(async (sql: string, p: any[], tx?: unknown) => (tx ? run(sql, p).rows[0] ?? null : null)), execute: vi.fn(async () => 0) }));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: vi.fn(async (_user: unknown, row: Row) => { db.audit.push(row); return "audit-id"; }) }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: vi.fn(async (input: Row) => { db.notifications.push(input); }) }));
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: vi.fn(async () => true) }));
vi.mock("@/lib/server/comm-gates", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/server/comm-gates")>();
  return { ...actual, loadTenantCommunicationGateSnapshot: vi.fn(async (_tx: unknown, tenantId: string) => ({ emergencyStop: false, tenantStatus: "ACTIVE", entitlements: db.gates[tenantId] ?? {}, domainsEnabled: false })) };
});
vi.mock("@/lib/server/communication-template-catalogue", () => {
  class TemplateCatalogueError extends Error {
    constructor(readonly code: string) { super(code); }
  }
  return { TemplateCatalogueError, markTemplateVersionUsed: vi.fn(async () => undefined), assertTemplateVersionApprovable: vi.fn(async () => undefined) };
});
vi.mock("@/lib/server/marketing-communications", () => legacy);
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

vi.mock("@/lib/server/payouts", () => ({ approvePayout: vi.fn() }));
vi.mock("@/lib/server/communications", () => ({ setTemplateApprovalStatusForTenant: vi.fn() }));
vi.mock("@/lib/server/exports", () => ({ approveExportRequest: vi.fn(), rejectExportRequest: vi.fn() }));
vi.mock("@/lib/server/self-learning-scoring", () => ({ promoteScoringModelVersion: vi.fn() }));
vi.mock("@/lib/server/partner-change-requests", () => ({ approvePartnerChangeRequest: vi.fn(), rejectPartnerChangeRequest: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({
  requireInternalUser: vi.fn(async () => {
    if (!session.user) throw new Error("UNAUTHORIZED");
    if (session.user.isPartner) throw new Error("FORBIDDEN");
    return session.user;
  }),
  requireTenantAdmin: vi.fn(async () => {
    if (!session.user) throw new Error("UNAUTHORIZED");
    if (!session.user.isTenantAdmin) throw new Error("FORBIDDEN");
    return session.user;
  }),
}));

import * as campaignsRoute from "@/app/api/communications/campaigns/route";
import * as itemRoute from "@/app/api/communications/campaigns/[id]/route";
import * as transitionRoute from "@/app/api/communications/campaigns/[id]/transitions/route";
import * as policiesRoute from "@/app/api/communications/approval-policies/route";
import * as policyRoute from "@/app/api/communications/approval-policies/[id]/route";
import * as inboxRoute from "@/app/api/approvals/route";
import * as decideRoute from "@/app/api/approvals/decide/route";
import { recheckRunApprovalForRun } from "@/lib/server/communication-approvals";

const ON = { status: "ENABLED" };
const ALL_ON = { COMMUNICATIONS_EMAIL: ON, COMMUNICATIONS_EMAIL_BULK: ON, COMMUNICATIONS_EMAIL_CAMPAIGNS: ON };
const ADMIN_PERMS = { modules: { admin: "full" } };
const users = {
  author: { id: "u-author", tenantId: "t-a", roleId: "r-admin", isTenantAdmin: true, role: { permissions: ADMIN_PERMS } },
  admin2: { id: "u-admin2", tenantId: "t-a", roleId: "r-admin", isTenantAdmin: true, role: { permissions: ADMIN_PERMS } },
  manager: { id: "u-mgr", tenantId: "t-a", roleId: "r-mgr", role: { permissions: { emailCampaignsManage: true } } },
  approver: { id: "u-apr", tenantId: "t-a", roleId: "r-apr", role: { permissions: { emailCampaignsApprove: true } } },
  cfo: { id: "u-cfo", tenantId: "t-a", roleId: "r-apr", role: { permissions: { emailCampaignsApprove: true } } },
  viewer: { id: "u-view", tenantId: "t-a", roleId: "r-view", role: { permissions: { modules: { leads: "full" } } } },
  adminB: { id: "u-admin-b", tenantId: "t-b", roleId: "r-admin-b", isTenantAdmin: true, role: { permissions: ADMIN_PERMS } },
};

function req(method: string, body?: unknown) {
  return new Request("http://localhost/api/x", { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const params = <T extends Record<string, string>>(v: T) => ({ params: Promise.resolve(v) });
async function as(user: Row | null, call: () => Promise<Response>) {
  session.user = user;
  const response = await call();
  return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json() };
}
const createPolicy = (user: Row, body: Row) => as(user, () => policiesRoute.POST(req("POST", body)));
const createCampaign = (user: Row, body: Row) => as(user, () => campaignsRoute.POST(req("POST", body)));
const transition = (user: Row, id: string, body: Row) => as(user, () => transitionRoute.POST(req("POST", body), params({ id })));
const patch = (user: Row, id: string, body: Row) => as(user, () => itemRoute.PATCH(req("PATCH", body), params({ id })));
const inbox = (user: Row) => as(user, () => inboxRoute.GET(req("GET")));
const decide = (user: Row, body: Row) => as(user, () => decideRoute.POST(req("POST", body)));

const READY = { name: "Spring intake", subject: "Apply now", body: "Hello", audience: { type: "LEAD_LIST", leadListId: "list-a" }, maxRecipients: 5000 };
const ONE_LEVEL = [{ approvers: { kind: "ANY_APPROVER" } }];
const TWO_LEVELS = [{ approvers: { kind: "ANY_APPROVER" } }, { approvers: { kind: "USERS", userIds: ["u-cfo", "u-admin2"] } }];

beforeEach(() => {
  Object.assign(db, { campaigns: [], versions: [], variants: [], policies: [], requests: [], statements: [], audit: [], notifications: [] });
  db.lists = [{ tenantId: "t-a", id: "list-a" }];
  db.gates = { "t-a": { ...ALL_ON }, "t-b": { ...ALL_ON } };
  db.roles = [
    { id: "r-admin", tenantId: "t-a", permissions: ADMIN_PERMS }, { id: "r-mgr", tenantId: "t-a", permissions: { emailCampaignsManage: true } },
    { id: "r-apr", tenantId: "t-a", permissions: { emailCampaignsApprove: true } }, { id: "r-view", tenantId: "t-a", permissions: { modules: { leads: "full" } } },
    { id: "r-admin-b", tenantId: "t-b", permissions: ADMIN_PERMS },
  ];
  db.users = Object.values(users).map(u => ({ id: u.id, tenantId: u.tenantId, roleId: u.roleId, name: u.id, email: `${u.id}@test.invalid` }));
  session.user = null;
  legacy.updateMarketingCampaignStatusForTenant.mockClear();
  Object.assign(audiences, { refuse: null, recordCount: null, calls: [] });
});

async function enabledPolicy(levels: Row[] = ONE_LEVEL, conditions: Row = { purposes: ["MARKETING"], minRecipients: 1000 }) {
  const created = await createPolicy(users.author, { name: "Large sends", enabled: true, conditions, levels });
  expect(created.status).toBe(201);
  return created.body.policy;
}
async function submitted(by: Row = users.manager, extra: Row = {}) {
  const c = (await createCampaign(by, { ...READY, ...extra })).body.campaign;
  return (await transition(by, c.id, { action: "submit", expectedLockVersion: 0 })).body;
}

describe("approval policies (off by default, admin only, audited)", () => {
  it("only workspace admins list or change rules; a new rule is OFF unless enabled; strict bodies; no-store", async () => {
    expect((await as(users.approver, () => policiesRoute.GET(req("GET")))).status).toBe(403);
    expect((await createPolicy(users.manager, { name: "x", levels: ONE_LEVEL })).status).toBe(403);
    const created = await createPolicy(users.author, { name: "All campaigns", levels: ONE_LEVEL });
    expect(created).toMatchObject({ status: 201, cache: "no-store", body: { policy: { enabled: false, version: 1, conditions: {}, levels: ONE_LEVEL } } });
    expect((await createPolicy(users.author, { name: "x", levels: ONE_LEVEL, tenantId: "t-b" })).body).toMatchObject({ errorCode: "INVALID_INPUT" });
    expect((await createPolicy(users.author, { name: "x", levels: [] })).status).toBe(400);
    expect((await as(users.author, () => policiesRoute.GET(req("GET")))).body.policies).toHaveLength(1);
    expect((await as(users.adminB, () => policiesRoute.GET(req("GET")))).body.policies).toEqual([]);
    expect(db.audit.map(a => a.action)).toEqual(["COMM_APPROVAL_POLICY_CREATED"]);
  });

  it("approvers named by a rule must be this workspace's roles or users", async () => {
    const out = await createPolicy(users.author, { name: "x", levels: [{ approvers: { kind: "USERS", userIds: ["u-admin-b"] } }] });
    expect(out).toMatchObject({ status: 400, body: { errorCode: "APPROVER_NOT_FOUND", errors: ["USER_NOT_FOUND"] } });
    expect((await createPolicy(users.author, { name: "x", levels: [{ approvers: { kind: "ROLES", roleIds: ["r-admin-b"] } }] })).body.errors).toEqual(["ROLE_NOT_FOUND"]);
  });

  it("changes need the current version, bump it and are audited with before/after; archived rules are final", async () => {
    const policy = (await createPolicy(users.author, { name: "x", levels: ONE_LEVEL })).body.policy;
    const enabled = await as(users.author, () => policyRoute.PATCH(req("PATCH", { expectedVersion: 1, enabled: true }), params({ id: policy.id })));
    expect(enabled.body.policy).toMatchObject({ enabled: true, version: 2 });
    expect((await as(users.author, () => policyRoute.PATCH(req("PATCH", { expectedVersion: 1, enabled: false }), params({ id: policy.id })))).body).toMatchObject({ errorCode: "POLICY_VERSION_CONFLICT" });
    const archived = await as(users.author, () => policyRoute.DELETE(req("DELETE", { expectedVersion: 2 }), params({ id: policy.id })));
    expect(archived.body.policy).toMatchObject({ enabled: false, version: 3 });
    expect(archived.body.policy.archivedAt).toBeTruthy();
    expect((await as(users.author, () => policyRoute.PATCH(req("PATCH", { expectedVersion: 3, enabled: true }), params({ id: policy.id })))).body).toMatchObject({ errorCode: "POLICY_ARCHIVED" });
    expect((await as(users.adminB, () => policyRoute.PATCH(req("PATCH", { expectedVersion: 3, name: "y" }), params({ id: policy.id })))).status).toBe(404);
    const audit = db.audit.filter(a => a.entityType === "COMMUNICATION_APPROVAL_POLICY");
    expect(audit.map(a => a.action)).toEqual(["COMM_APPROVAL_POLICY_CREATED", "COMM_APPROVAL_POLICY_UPDATED", "COMM_APPROVAL_POLICY_ARCHIVED"]);
    expect(audit[1]).toMatchObject({ before: { enabled: false }, after: { enabled: true } });
  });
});

describe("evaluation at submit", () => {
  it("no policy (or only a disabled one): straight to APPROVED with basis NO_POLICY, no request, the evaluation recorded", async () => {
    await createPolicy(users.author, { name: "Off", levels: ONE_LEVEL });
    const out = await submitted();
    expect(out.campaign).toMatchObject({ status: "APPROVED", approvalBasis: "NO_POLICY" });
    expect(out.approval).toBeUndefined();
    expect(db.requests).toHaveLength(0);
    const passed = db.audit.find(a => a.diff?.action === "validation_passed");
    expect(passed?.diff).toMatchObject({ approvalPolicy: null, enabledPolicies: 0, reviewRequested: false });
  });

  it("a matching enabled policy: PENDING_APPROVAL with a request bound to the version hash and policy version; approvers notified", async () => {
    const policy = await enabledPolicy();
    const out = await submitted();
    expect(out.campaign).toMatchObject({ status: "PENDING_APPROVAL", approvalBasis: "POLICY", approvedVersionId: null });
    const version = db.versions[0];
    expect(out.approval).toMatchObject({ basis: "POLICY", policyId: policy.id, policyVersion: policy.version, level: 1, levelCount: 1, status: "PENDING", versionId: version.id, contentHash: version.contentHash });
    expect(db.audit.map(a => a.action)).toContain("COMM_CAMPAIGN_APPROVAL_REQUESTED");
    // Approve-right holders, never the submitter.
    expect(db.notifications.map(n => n.userId).sort()).toEqual(["u-admin2", "u-apr", "u-author", "u-cfo"]);
    expect(db.notifications[0]).toMatchObject({ tenantId: "t-a", category: "MARKETING", data: { kind: "COMM_CAMPAIGN_APPROVAL_REQUESTED" } });
  });

  it("a campaign below the policy's recipient count is approved without review", async () => {
    await enabledPolicy();
    expect((await submitted(users.manager, { maxRecipients: 999 })).campaign).toMatchObject({ status: "APPROVED", approvalBasis: "NO_POLICY" });
  });
});

describe("deciding: levels and self-approval", () => {
  it("one level: the author and submitter are refused (admins included); another approver approves", async () => {
    await enabledPolicy();
    const c = (await createCampaign(users.author, READY)).body.campaign;
    const pending = (await transition(users.admin2, c.id, { action: "submit", expectedLockVersion: 0 })).body.campaign;
    for (const self of [users.author, users.admin2]) {
      expect((await transition(self, c.id, { action: "approve", expectedLockVersion: pending.lockVersion })).body).toMatchObject({ errorCode: "SELF_APPROVAL_FORBIDDEN" });
    }
    const approved = await transition(users.approver, c.id, { action: "approve", expectedLockVersion: pending.lockVersion });
    expect(approved.body.campaign).toMatchObject({ status: "APPROVED", approvalBasis: "POLICY", approvedBy: "u-apr" });
    expect(approved.body.approval).toMatchObject({ status: "APPROVED", decidedBy: "u-apr" });
    expect(db.notifications.filter(n => n.data.kind === "COMM_CAMPAIGN_APPROVED").map(n => n.userId).sort()).toEqual(["u-admin2", "u-author"]);
  });

  it("two levels: level 1 keeps the campaign pending; the same person can't approve level 2; level 2's rule names its approvers; then APPROVED", async () => {
    await enabledPolicy(TWO_LEVELS);
    const { campaign } = await submitted();
    const lock = campaign.lockVersion;
    const first = await transition(users.approver, campaign.id, { action: "approve", expectedLockVersion: lock });
    expect(first.body.campaign).toMatchObject({ status: "PENDING_APPROVAL", lockVersion: lock });
    expect(first.body.approval).toMatchObject({ level: 2, levelCount: 2, status: "PENDING", approverRule: { kind: "USERS" } });
    // Level 2 notified only its named approvers (minus anyone excluded).
    expect(db.notifications.filter(n => n.data.approvalRequestId === first.body.approval.id).map(n => n.userId).sort()).toEqual(["u-admin2", "u-cfo"]);
    expect((await transition(users.approver, campaign.id, { action: "approve", expectedLockVersion: lock })).body).toMatchObject({ errorCode: "NOT_DESIGNATED_APPROVER" });
    expect((await transition(users.manager, campaign.id, { action: "approve", expectedLockVersion: lock })).body).toMatchObject({ errorCode: "FORBIDDEN" });
    // The submitter is refused at level 2 too, even if named.
    const done = await transition(users.cfo, campaign.id, { action: "approve", expectedLockVersion: lock });
    expect(done.body.campaign).toMatchObject({ status: "APPROVED", approvedBy: "u-cfo" });
    expect(db.requests.map(r => [r.level, r.status, r.decidedBy])).toEqual([[1, "APPROVED", "u-apr"], [2, "APPROVED", "u-cfo"]]);
    expect(db.audit.filter(a => a.action === "COMM_CAMPAIGN_APPROVAL_DECIDED").map(a => a.diff.final)).toEqual([false, true]);
  });

  it("self-approval is refused at level 2 as well (the submitter named as a level-2 approver)", async () => {
    await enabledPolicy([{ approvers: { kind: "ANY_APPROVER" } }, { approvers: { kind: "USERS", userIds: ["u-admin2"] } }]);
    const c = (await createCampaign(users.author, READY)).body.campaign;
    const pending = (await transition(users.admin2, c.id, { action: "submit", expectedLockVersion: 0 })).body.campaign;
    await transition(users.approver, c.id, { action: "approve", expectedLockVersion: pending.lockVersion });
    expect((await transition(users.admin2, c.id, { action: "approve", expectedLockVersion: pending.lockVersion })).body).toMatchObject({ errorCode: "SELF_APPROVAL_FORBIDDEN" });
    expect(db.campaigns[0].status).toBe("PENDING_APPROVAL");
  });

  it("the database refuses a policy approval without its levels (0193 mirror) and a self-decision on a request", async () => {
    await enabledPolicy();
    const { campaign } = await submitted();
    const row = db.campaigns[0];
    expect(() => policyApprovalGuard(db, row, { ...row, status: "APPROVED", approvedBy: "u-apr", approvedVersionId: row.currentVersionId })).toThrow("CAMPAIGN_POLICY_APPROVAL_INCOMPLETE");
    expect(() => run(`update "CommunicationApprovalRequest" set status = $3, "decidedBy" = $4, "decidedAt" = now(), reason = $5, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'PENDING' returning id`, ["t-a", db.requests[0].id, "APPROVED", "u-mgr", null])).toThrow("APPROVAL_SELF_DECISION");
    expect(campaign.status).toBe("PENDING_APPROVAL");
  });

  it("reject needs a reason; the campaign is REJECTED and the author told", async () => {
    await enabledPolicy();
    const { campaign } = await submitted();
    expect((await transition(users.approver, campaign.id, { action: "reject", expectedLockVersion: campaign.lockVersion })).body).toMatchObject({ errorCode: "REASON_REQUIRED" });
    const rejected = await transition(users.approver, campaign.id, { action: "reject", expectedLockVersion: campaign.lockVersion, reason: "Wrong list" });
    expect(rejected.body.campaign).toMatchObject({ status: "REJECTED", statusReason: "Wrong list" });
    expect(db.requests[0]).toMatchObject({ status: "REJECTED", reason: "Wrong list", decidedBy: "u-apr" });
    expect(db.notifications.find(n => n.data.kind === "COMM_CAMPAIGN_REJECTED")).toMatchObject({ userId: "u-mgr" });
  });
});

describe("invalidation and the run-time recheck", () => {
  const tx = { query: async (sql: string, p: any[]) => run(sql, p) };

  it("a material change after approval invalidates it; resubmission needs a new approval of the new hash; the old hash never passes the recheck", async () => {
    await enabledPolicy();
    const { campaign } = await submitted();
    const approved = (await transition(users.approver, campaign.id, { action: "approve", expectedLockVersion: campaign.lockVersion })).body.campaign;
    const v1 = db.versions[0];
    expect(await recheckRunApprovalForRun(tx as never, { tenantId: "t-a", campaignId: campaign.id, runVersionId: v1.id })).toEqual({ ok: true, basis: "POLICY", contentHash: v1.contentHash });

    // Schedule change = material.
    const edited = await patch(users.manager, campaign.id, { expectedLockVersion: approved.lockVersion, scheduledAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(edited.body).toMatchObject({ approvalReset: true, campaign: { status: "DRAFT", approvedVersionId: null } });
    expect(db.requests[0]).toMatchObject({ status: "APPROVED", invalidationReason: "MATERIAL_CHANGE" });
    expect(db.audit.find(a => a.action === "COMM_CAMPAIGN_APPROVAL_INVALIDATED")).toBeTruthy();
    expect(db.notifications.find(n => n.data.kind === "COMM_CAMPAIGN_APPROVAL_INVALIDATED")).toMatchObject({ userId: "u-apr" });
    expect(await recheckRunApprovalForRun(tx as never, { tenantId: "t-a", campaignId: campaign.id, runVersionId: v1.id })).toEqual({ ok: false, reason: "CAMPAIGN_NOT_APPROVED" });

    const again = (await transition(users.manager, campaign.id, { action: "submit", expectedLockVersion: edited.body.campaign.lockVersion })).body;
    expect(again.campaign).toMatchObject({ status: "PENDING_APPROVAL" });
    expect(again.version.versionNumber).toBe(2);
    expect(again.approval).toMatchObject({ versionId: again.version.id, level: 1, status: "PENDING" });
    const final = (await transition(users.approver, campaign.id, { action: "approve", expectedLockVersion: again.campaign.lockVersion })).body.campaign;
    expect(final.status).toBe("APPROVED");
    // A run of the old version is refused; the new one passes.
    expect(await recheckRunApprovalForRun(tx as never, { tenantId: "t-a", campaignId: campaign.id, runVersionId: v1.id })).toEqual({ ok: false, reason: "RUN_VERSION_NOT_APPROVED" });
    expect((await recheckRunApprovalForRun(tx as never, { tenantId: "t-a", campaignId: campaign.id, runVersionId: again.version.id })).ok).toBe(true);
  });

  it("an audience change while pending cancels the open level; withdraw cancels too", async () => {
    await enabledPolicy();
    db.lists.push({ tenantId: "t-a", id: "list-b" });
    const { campaign } = await submitted();
    const edited = await patch(users.manager, campaign.id, { expectedLockVersion: campaign.lockVersion, audience: { type: "LEAD_LIST", leadListId: "list-b" } });
    expect(edited.body.campaign.status).toBe("DRAFT");
    expect(db.requests[0]).toMatchObject({ status: "CANCELLED", reason: "MATERIAL_CHANGE" });
    const again = (await transition(users.manager, campaign.id, { action: "submit", expectedLockVersion: edited.body.campaign.lockVersion })).body.campaign;
    await transition(users.manager, campaign.id, { action: "withdraw", expectedLockVersion: again.lockVersion });
    expect(db.requests.map(r => r.status)).toEqual(["CANCELLED", "CANCELLED"]);
  });

  it("a requested review (no policy) also opens a one-level request", async () => {
    const c = (await createCampaign(users.manager, READY)).body.campaign;
    const out = (await transition(users.manager, c.id, { action: "submit", expectedLockVersion: 0, requestApproval: true })).body;
    expect(out.campaign).toMatchObject({ status: "PENDING_APPROVAL", approvalBasis: "REQUESTED" });
    expect(out.approval).toMatchObject({ basis: "REQUESTED", policyId: null, level: 1, levelCount: 1, approverRule: { kind: "ANY_APPROVER" } });
  });
});

describe("the shared approval inbox", () => {
  it("lists engine levels for approvers who may decide them (not for the author); non-admin approvers see only these", async () => {
    await enabledPolicy();
    const { campaign, approval } = await submitted();
    const forApprover = await inbox(users.approver);
    expect(forApprover.status).toBe(200);
    expect(forApprover.body).toEqual([expect.objectContaining({ entityType: "CAMPAIGN", entityId: approval.id, title: 'Email campaign "Spring intake"', canReject: true })]);
    expect(forApprover.body[0].summary).toMatch(/^Version 1 \([0-9a-f]{12}\): approval rule "Large sends"$/);
    expect((await inbox(users.author)).body.map((i: Row) => i.entityId)).toEqual([approval.id]); // an admin who isn't the submitter
    expect((await inbox(users.manager)).status).toBe(403); // submitter without Approve: no inbox
    expect((await inbox(users.viewer)).status).toBe(403);
    expect((await inbox(users.adminB)).body).toEqual([]);
    expect(campaign.status).toBe("PENDING_APPROVAL");
  });

  it("decide works for engine levels (by request id, bound to the version) and still for legacy campaigns", async () => {
    await enabledPolicy();
    const { campaign, approval } = await submitted();
    expect((await decide(users.manager, { entityType: "CAMPAIGN", entityId: approval.id, decision: "APPROVE" })).status).toBe(403);
    expect((await decide(users.approver, { entityType: "CAMPAIGN", entityId: approval.id, decision: "REJECT" })).body).toMatchObject({ errorCode: "REASON_REQUIRED" });
    const done = await decide(users.approver, { entityType: "CAMPAIGN", entityId: approval.id, decision: "APPROVE" });
    expect(done).toMatchObject({ status: 200, body: { campaign: { id: campaign.id, status: "APPROVED", approvedBy: "u-apr" } } });
    expect((await decide(users.approver, { entityType: "CAMPAIGN", entityId: approval.id, decision: "APPROVE" })).body).toMatchObject({ errorCode: "INVALID_TRANSITION" }); // already decided
    // A legacy id goes to the legacy path (admins only), unchanged.
    expect((await decide(users.author, { entityType: "CAMPAIGN", entityId: "legacy-1", decision: "APPROVE" })).status).toBe(200);
    expect(legacy.updateMarketingCampaignStatusForTenant).toHaveBeenCalledWith(users.author, "legacy-1", "APPROVED");
    expect((await decide(users.approver, { entityType: "CAMPAIGN", entityId: "legacy-1", decision: "APPROVE" })).status).toBe(403);
  });

  it("an inbox decision on a level whose campaign was resubmitted meanwhile is refused as stale", async () => {
    await enabledPolicy();
    const { campaign, approval } = await submitted();
    const edited = await patch(users.manager, campaign.id, { expectedLockVersion: campaign.lockVersion, subject: "Apply today" });
    await transition(users.manager, campaign.id, { action: "submit", expectedLockVersion: edited.body.campaign.lockVersion });
    const stale = await decide(users.approver, { entityType: "CAMPAIGN", entityId: approval.id, decision: "APPROVE" });
    expect(stale).toMatchObject({ status: 409, cache: "no-store", body: { errorCode: "APPROVAL_STALE" } });
    expect(db.campaigns[0].status).toBe("PENDING_APPROVAL");
  });

  it("the author can't approve through the inbox either", async () => {
    await enabledPolicy();
    const c = (await createCampaign(users.author, READY)).body.campaign;
    const out = (await transition(users.author, c.id, { action: "submit", expectedLockVersion: 0 })).body;
    expect((await inbox(users.author)).body).toEqual([]);
    expect((await decide(users.author, { entityType: "CAMPAIGN", entityId: out.approval.id, decision: "APPROVE" })).body).toMatchObject({ errorCode: "SELF_APPROVAL_FORBIDDEN" });
  });
});

// Coordinator item (WP-3D report §7): submit freezes the audience definition in the same transaction.
describe("submit freezes the audience (WP-3D)", () => {
  it("the definition hash comes back from submit; the freeze gets the new version and the campaign's purpose", async () => {
    const c = (await createCampaign(users.manager, { ...READY, purposeKey: "promo" })).body.campaign;
    expect(c.purposeKey).toBe("promo");
    const out = (await transition(users.manager, c.id, { action: "submit", expectedLockVersion: 0 })).body;
    expect(out.audience).toEqual({ definitionHash: `def-${out.version.id}`, recordCount: null });
    expect(audiences.calls).toEqual([{ campaignId: c.id, versionId: out.version.id, purposeKey: "promo" }]);
    expect(db.versions[0].content.purposeKey).toBe("promo");
  });

  it("refused with FIELD_NOT_PERMITTED when the author can't see a filter field; nothing is written", async () => {
    const c = (await createCampaign(users.manager, { ...READY, audience: { type: "FILTER", filters: [{ conditions: [{ field: "source", operator: "equals", value: "web" }] }] } })).body.campaign;
    expect(c.audience).toEqual({ type: "FILTER", filters: [{ conditions: [{ field: "source", operator: "equals", value: "web" }] }] });
    audiences.refuse = { code: "FIELD_NOT_PERMITTED", fields: ["leads.source"] };
    const out = await transition(users.manager, c.id, { action: "submit", expectedLockVersion: 0 });
    expect(out).toMatchObject({ status: 422, cache: "no-store", body: { errorCode: "VALIDATION_FAILED", errors: ["FIELD_NOT_PERMITTED"], fields: ["leads.source"] } });
    expect(db.versions).toHaveLength(0);
    expect(db.campaigns[0]).toMatchObject({ status: "DRAFT", lockVersion: 0 });
  });

  it("the frozen record count feeds the policy's recipient condition (estimate above the cap)", async () => {
    await enabledPolicy(ONE_LEVEL, { minRecipients: 1000 });
    audiences.recordCount = 1500;
    expect((await submitted(users.manager, { maxRecipients: 10 })).campaign).toMatchObject({ status: "PENDING_APPROVAL", approvalBasis: "POLICY" });
    audiences.recordCount = 5;
    expect((await submitted(users.manager, { maxRecipients: 10 })).campaign).toMatchObject({ status: "APPROVED", approvalBasis: "NO_POLICY" });
  });

  it("accepts WP-3D's sources: FILTER, OPPORTUNITY and a saved view's OPPORTUNITIES tab; refuses junk filters", async () => {
    for (const audience of [
      { type: "OPPORTUNITY", filters: [] },
      { type: "FILTER", filters: [{ conditions: [{ field: "status", operator: "equals", value: "NEW" }] }] },
    ]) {
      const out = await createCampaign(users.manager, { ...READY, audience });
      expect(out.status, JSON.stringify(audience)).toBe(201);
      expect(out.body.campaign.audience).toEqual(audience);
    }
    expect((await createCampaign(users.manager, { ...READY, audience: { type: "FILTER", filters: "everyone" } })).status).toBe(400);
    expect((await createCampaign(users.manager, { ...READY, purposeKey: "Not A Key" })).status).toBe(400);
  });
});
