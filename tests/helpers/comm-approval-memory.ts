// Communications P3 WP-3H: an in-memory stand-in for the approval statements of
// src/lib/server/communication-approvals.ts and the engine inbox query of communication-campaigns.ts,
// including the rules of migration 0193's triggers (request guard and the campaign policy-approval check)
// as far as the route tests need them. The native PG16 run is scripts/comm-approvals-smoke.ts.
//
// Used by tests/comm-approval-routes.test.ts and tests/comm-campaign-routes.test.ts (WP-3A harness).

type Row = Record<string, any>;

export type ApprovalMemory = {
  campaigns: Row[];
  versions: Row[];
  policies: Row[];
  requests: Row[];
  users: Row[];
  roles: Row[];
};

let seq = 0;
const now = () => new Date(Date.UTC(2026, 11, 14, 10, 0, seq++)).toISOString();
const fail = (message: string, code = "23514") => { throw Object.assign(new Error(message), { code }); };
const out = (rows: Row[]) => ({ rows: rows.map(r => structuredClone(r)), rowCount: rows.length });
const json = (value: unknown) => (typeof value === "string" ? JSON.parse(value) : value);

/** 0193 marketing_campaign_policy_approval, called by a harness's campaign UPDATE guard. */
export function policyApprovalGuard(store: ApprovalMemory, before: Row, after: Row) {
  if (after.engine !== "COMM_V1" || before.status !== "PENDING_APPROVAL" || after.status !== "APPROVED" || after.approvalBasis !== "POLICY") return;
  const version = store.versions.find(v => v.id === after.approvedVersionId);
  const approved = store.requests.filter(r => r.campaignId === after.id && r.versionId === after.approvedVersionId && r.contentHash === version?.contentHash && r.status === "APPROVED" && !r.invalidatedAt);
  const levels = Math.max(0, ...approved.map(r => r.levelCount));
  const last = approved.find(r => r.level === r.levelCount)?.decidedBy;
  if (!levels || new Set(approved.map(r => r.level)).size !== levels || last !== after.approvedBy) fail("CAMPAIGN_POLICY_APPROVAL_INCOMPLETE");
}

function requestGuardInsert(store: ApprovalMemory, row: Row) {
  const version = store.versions.find(v => v.tenantId === row.tenantId && v.id === row.versionId);
  const campaign = store.campaigns.find(c => c.tenantId === row.tenantId && c.id === row.campaignId);
  if (campaign?.engine !== "COMM_V1") fail("APPROVAL_REQUEST_ENGINE_ONLY");
  if (version?.campaignId !== row.campaignId || version?.contentHash !== row.contentHash) fail("APPROVAL_REQUEST_HASH_MISMATCH");
  if (row.level > 1 && !store.requests.some(r => r.versionId === row.versionId && r.level === row.level - 1 && r.levelCount === row.levelCount && r.status === "APPROVED" && !r.invalidatedAt)) fail("APPROVAL_REQUEST_LEVEL_ORDER");
  if (store.requests.some(r => r.campaignId === row.campaignId && r.status === "PENDING")) fail("duplicate key CommunicationApprovalRequest_one_pending_key", "23505");
}

function requestGuardDecision(store: ApprovalMemory, row: Row, decidedBy: string, status: string) {
  const version = store.versions.find(v => v.id === row.versionId);
  const campaign = store.campaigns.find(c => c.id === row.campaignId);
  if ([campaign?.createdBy, campaign?.submittedBy, version?.createdBy, row.requestedBy].includes(decidedBy)) fail("APPROVAL_SELF_DECISION", "42501");
  if (campaign?.currentVersionId !== row.versionId || version?.contentHash !== row.contentHash) fail("APPROVAL_REQUEST_HASH_MISMATCH");
  if (status === "APPROVED" && store.requests.some(r => r.id !== row.id && r.versionId === row.versionId && r.status === "APPROVED" && !r.invalidatedAt && r.decidedBy === decidedBy)) fail("APPROVAL_SAME_APPROVER", "42501");
}

/** Handles one normalised statement, or returns null when it isn't an approval statement. */
export function approvalStatement(store: ApprovalMemory, s: string, p: any[]): { rows: Row[]; rowCount: number } | null {
  // ---- policies
  if (s.startsWith('insert into "CommunicationApprovalPolicy"')) {
    const row = { id: p[0], tenantId: p[1], name: p[2], enabled: p[3], priority: p[4], conditions: json(p[5]), levels: json(p[6]), version: 1, archivedAt: null, createdBy: p[7], updatedBy: p[7], createdAt: now(), updatedAt: now() };
    store.policies.push(row);
    return out([row]);
  }
  if (/^select .* from "CommunicationApprovalPolicy" where "tenantId" = \$1 and id = \$2 for update$/.test(s)) return out(store.policies.filter(r => r.tenantId === p[0] && r.id === p[1]));
  if (/^select .* from "CommunicationApprovalPolicy" where "tenantId" = \$1 and enabled = true/.test(s)) return out(store.policies.filter(r => r.tenantId === p[0] && r.enabled && !r.archivedAt));
  if (/^select .* from "CommunicationApprovalPolicy" where "tenantId" = \$1 order by/.test(s)) return out(store.policies.filter(r => r.tenantId === p[0]));
  if (s.startsWith('update "CommunicationApprovalPolicy" set enabled = false, "archivedAt" = now()')) {
    const row = store.policies.find(r => r.tenantId === p[0] && r.id === p[1] && r.version === p[3] && !r.archivedAt);
    if (!row) return out([]);
    Object.assign(row, { enabled: false, archivedAt: now(), updatedBy: p[2], version: row.version + 1 });
    return out([row]);
  }
  if (s.startsWith('update "CommunicationApprovalPolicy" set')) {
    const row = store.policies.find(r => r.tenantId === p[0] && r.id === p[1] && r.version === p[3] && !r.archivedAt);
    if (!row) return out([]);
    const sets = s.slice(s.indexOf(" set ") + 5, s.indexOf(', "updatedBy" = $3')).split(", ");
    for (const set of sets) {
      const [col, tok] = set.split(" = ");
      const key = col.replace(/"/g, "");
      const value = p[Number(tok.slice(1)) - 1];
      row[key] = key === "conditions" || key === "levels" ? json(value) : value;
    }
    Object.assign(row, { updatedBy: p[2], version: row.version + 1 });
    return out([row]);
  }
  if (s.startsWith('select id from "Role" where "tenantId" = $1 and id = any')) return out(store.roles.filter(r => r.tenantId === p[0] && p[1].includes(r.id)));
  if (s.startsWith('select id from "User" where "tenantId" = $1 and id = any')) return out(store.users.filter(r => r.tenantId === p[0] && p[1].includes(r.id) && (r.status ?? "ACTIVE") === "ACTIVE"));

  // ---- requests
  if (s.startsWith('insert into "CommunicationApprovalRequest"')) {
    const row = {
      id: p[0], tenantId: p[1], campaignId: p[2], versionId: p[3], contentHash: p[4], basis: p[5], policyId: p[6], policyVersion: p[7], policySnapshot: json(p[8]),
      level: p[9], levelCount: p[10], approverRule: json(p[11]), status: "PENDING", requestedBy: p[12], decidedBy: null, decidedAt: null, reason: null,
      invalidatedAt: null, invalidationReason: null, createdAt: now(), updatedAt: now(),
    };
    requestGuardInsert(store, row);
    store.requests.push(row);
    return out([row]);
  }
  if (/^select .* from "CommunicationApprovalRequest" where "tenantId" = \$1 and "campaignId" = \$2 and status = 'PENDING' for update$/.test(s)) {
    return out(store.requests.filter(r => r.tenantId === p[0] && r.campaignId === p[1] && r.status === "PENDING"));
  }
  if (/^select .* from "CommunicationApprovalRequest" where "tenantId" = \$1 and "campaignId" = \$2 order by/.test(s)) return out(store.requests.filter(r => r.tenantId === p[0] && r.campaignId === p[1]));
  if (s.startsWith('select "campaignId" from "CommunicationApprovalRequest" where "tenantId" = $1 and id = $2')) return out(store.requests.filter(r => r.tenantId === p[0] && r.id === p[1]));
  if (s.startsWith('select "decidedBy" from "CommunicationApprovalRequest"')) {
    return out(store.requests.filter(r => r.tenantId === p[0] && r.versionId === p[1] && r.level < p[2] && r.status === "APPROVED" && !r.invalidatedAt));
  }
  if (s.startsWith('update "CommunicationApprovalRequest" set status = $3, "decidedBy" = $4')) {
    const row = store.requests.find(r => r.tenantId === p[0] && r.id === p[1] && r.status === "PENDING");
    if (!row) return out([]);
    requestGuardDecision(store, row, p[3], p[2]);
    if (p[2] === "REJECTED" && !String(p[4] ?? "").trim()) fail("CommunicationApprovalRequest_reject_reason");
    Object.assign(row, { status: p[2], decidedBy: p[3], decidedAt: now(), reason: p[4], updatedAt: now() });
    return out([row]);
  }
  if (s.startsWith(`update "CommunicationApprovalRequest" set status = 'CANCELLED'`)) {
    const rows = store.requests.filter(r => r.tenantId === p[0] && r.campaignId === p[1] && r.status === "PENDING");
    for (const row of rows) Object.assign(row, { status: "CANCELLED", reason: p[2], updatedAt: now() });
    return out(rows);
  }
  if (s.startsWith('update "CommunicationApprovalRequest" set "invalidatedAt" = now()')) {
    const rows = store.requests.filter(r => r.tenantId === p[0] && r.campaignId === p[1] && r.status === "APPROVED" && !r.invalidatedAt);
    for (const row of rows) Object.assign(row, { invalidatedAt: now(), invalidationReason: p[2], updatedAt: now() });
    return out(rows);
  }
  // The engine inbox query (communication-campaigns.ts listCampaignApprovalInbox).
  if (s.startsWith('select r.id, r."campaignId", r."versionId", r."contentHash", r.status, r.level')) {
    const rows = store.requests.filter(r => r.tenantId === p[0] && r.status === "PENDING").flatMap(r => {
      const c = store.campaigns.find(x => x.tenantId === r.tenantId && x.id === r.campaignId);
      const v = store.versions.find(x => x.tenantId === r.tenantId && x.id === r.versionId);
      if (!c || !v || c.status !== "PENDING_APPROVAL" || c.engine !== "COMM_V1") return [];
      const u = store.users.find(x => x.id === r.requestedBy);
      return [{ ...r, policyName: r.policySnapshot?.name ?? null, campaignName: c.name, createdBy: c.createdBy, submittedBy: c.submittedBy, currentVersionId: c.currentVersionId,
        versionHash: v.contentHash, versionAuthor: v.createdBy, versionNumber: v.versionNumber, requestedByName: u?.name ?? null, requestedByEmail: u?.email ?? null }];
    });
    return out(rows);
  }
  // approverCandidates: active users with their role permissions and templates.
  if (s.startsWith('select u.id, u."roleId", r.permissions as "rolePermissions"')) {
    return out(store.users.filter(u => u.tenantId === p[0] && (u.status ?? "ACTIVE") === "ACTIVE").map(u => ({
      id: u.id, roleId: u.roleId ?? null, rolePermissions: store.roles.find(r => r.id === u.roleId)?.permissions ?? null, templates: [],
    })));
  }
  // isEngineCampaignApprovalTarget.
  if (s.startsWith(`select 1 from "MarketingCampaign" where "tenantId" = $1 and id = $2 and engine = 'COMM_V1'`)) return out(store.campaigns.filter(c => c.tenantId === p[0] && c.id === p[1] && c.engine === "COMM_V1"));
  // recheckRunApprovalForRun.
  if (s.startsWith('select status, "approvedVersionId", "approvalBasis", "approvedBy", engine from "MarketingCampaign"')) return out(store.campaigns.filter(c => c.tenantId === p[0] && c.id === p[1]));
  if (s.startsWith('select id, "contentHash", content from "MarketingCampaignVersion"')) return out(store.versions.filter(v => v.tenantId === p[0] && v.campaignId === p[1] && p[2].includes(v.id)));
  return null;
}
