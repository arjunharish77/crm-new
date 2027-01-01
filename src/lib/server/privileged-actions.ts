import { randomUUID } from "crypto";
import { cleanSource } from "@/lib/change-source";
import { query, queryOne, execute, queryOneAsSystem, executeAsSystem, type Queryable } from "@/lib/db/query";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";
import { heldRequestIds } from "@/lib/server/approval-messages";
import { createAuditLog } from "@/lib/server/crm";
import { getEffectiveSecurityPolicy } from "@/lib/server/security-policy";
import { impersonateTenantUser, setTenantStatusForPlatformAdmin, updatePermissionTemplateForTenant } from "@/lib/server/admin";
import { decideApiKeyRotationRequest } from "@/lib/server/api-keys";

export type PrivilegedActionType =
  | "TENANT_SUSPEND"
  | "TENANT_UNSUSPEND"
  | "IMPERSONATION_START"
  | "PERMISSION_TEMPLATE_UPDATE"
  | "CONNECTOR_SECRET_UPDATE"
  | "DISTRIBUTION_REASSIGNMENT"
  | "AI_EXTERNAL_SEND"
  | "CASE_MACRO_EXTERNAL_REPLY";

type TenantUser = { id: string; tenantId: string | null; isPlatformAdmin?: boolean };

// Platform-scoped actions have no tenantId of their own (they're platform-admin actions, not
// bound to a single tenant) -- gated by PlatformSecuritySettings instead of a per-tenant
// SecurityPolicy row.
const PLATFORM_ACTIONS = new Set<PrivilegedActionType>(["TENANT_SUSPEND", "TENANT_UNSUSPEND", "IMPERSONATION_START"]);

export type PrivilegedActionRequestRow = {
  id: string;
  tenantId: string | null;
  actionType: PrivilegedActionType;
  targetType: string;
  targetId: string | null;
  payload: Record<string, unknown>;
  reason: string | null;
  status: "PENDING" | "APPROVED" | "REJECTED" | "EXECUTED";
  requestedBy: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  executedAt: string | null;
  createdAt: string;
};

const COLUMNS =
  'id, "tenantId", "actionType", "targetType", "targetId", payload, reason, status, "requestedBy", "decidedBy", "decidedAt", "decisionNote", "executedAt", "createdAt"';

export async function isPrivilegedActionApprovalRequired(actionType: PrivilegedActionType, tenantId: string | null): Promise<boolean> {
  if (PLATFORM_ACTIONS.has(actionType)) {
    const settings = await getPlatformSecuritySettings();
    return settings.privilegedActionApprovalRequired;
  }
  const policy = await getEffectiveSecurityPolicy(tenantId);
  return !!policy.privilegedActionApprovalRequired;
}

// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- a single global (non-tenant) settings row.
export async function getPlatformSecuritySettings() {
  const row = await queryOneAsSystem<{ privilegedActionApprovalRequired: boolean; updatedBy: string | null; updatedAt: string | null }>(
    `select "privilegedActionApprovalRequired", "updatedBy", "updatedAt" from "PlatformSecuritySettings" where id = 'singleton'`,
  );
  return row ?? { privilegedActionApprovalRequired: false, updatedBy: null, updatedAt: null };
}

export async function updatePlatformSecuritySettings(adminUser: TenantUser, privilegedActionApprovalRequired: boolean) {
  // B21: the global switch and its platform audit row (before/after) commit together.
  await withPlatformAdminTransaction(adminUser, {}, async (tx) => {
    const before = await queryOneAsSystem<{ privilegedActionApprovalRequired: boolean }>(
      `select "privilegedActionApprovalRequired" from "PlatformSecuritySettings" where id = 'singleton' for update`, [], tx,
    );
    const now = new Date().toISOString();
    await executeAsSystem(
      `insert into "PlatformSecuritySettings" (id, "privilegedActionApprovalRequired", "updatedBy", "updatedAt")
       values ('singleton', $1, $2, $3)
       on conflict (id) do update set "privilegedActionApprovalRequired" = $1, "updatedBy" = $2, "updatedAt" = $3`,
      [privilegedActionApprovalRequired, adminUser.id, now],
      tx,
    );
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: adminUser.id },
      action: "PLATFORM_SECURITY_SETTINGS_CHANGED",
      target: { type: "PLATFORM_SETTINGS", id: "singleton" },
      before: { privilegedActionApprovalRequired: before?.privilegedActionApprovalRequired ?? false },
      after: { privilegedActionApprovalRequired },
      channel: "HTTP",
    });
  });
}

export async function createPrivilegedActionRequest(requestedBy: TenantUser, input: {
  tenantId: string | null;
  actionType: PrivilegedActionType;
  targetType: string;
  targetId: string | null;
  payload: Record<string, unknown>;
  reason?: string | null;
}) {
  const id = randomUUID();
  const insertRequest = (client?: Queryable) => execute(
    `insert into "PrivilegedActionRequest" (id, "tenantId", "actionType", "targetType", "targetId", payload, reason, status, "requestedBy", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8, $9)`,
    [id, input.tenantId, input.actionType, input.targetType, input.targetId, input.payload, input.reason ?? null, requestedBy.id, new Date().toISOString()],
    client,
  );
  // B21: a platform-scoped request (no workspace) used to lose its audit (null tenant). It is now
  // recorded in the platform audit, in the same transaction as the request.
  if (!input.tenantId && PLATFORM_ACTIONS.has(input.actionType)) {
    await withPlatformAdminTransaction(requestedBy, {}, async (tx) => {
      await insertRequest(tx);
      await writePlatformAuditRow(tx, {
        actor: { kind: "PLATFORM_ADMIN", userId: requestedBy.id }, action: "PRIVILEGED_ACTION_REQUESTED",
        target: { type: "PRIVILEGED_ACTION_REQUEST", id, tenantId: input.targetType === "TENANT" ? input.targetId : null },
        after: { actionType: input.actionType, targetType: input.targetType, targetId: input.targetId, status: "PENDING" },
        reason: input.reason ?? null, channel: "HTTP",
      });
    });
    return { id };
  }
  await insertRequest();
  await createAuditLog(requestedBy as any, "PRIVILEGED_ACTION_REQUESTED", input.targetType, input.targetId ?? id, null, null, {
    actionType: input.actionType,
    requestId: id,
  }).catch(() => undefined);
  return { id };
}

export async function listPrivilegedActionRequests(scope: { tenantId: string | null }, status?: string, keyRotationRequester?: string) {
  const clauses = [scope.tenantId ? '"tenantId" = $1' : '"tenantId" is null'];
  const params: unknown[] = scope.tenantId ? [scope.tenantId] : [];
  if (status) {
    params.push(status);
    clauses.push(`status = $${params.length}`);
  }
  if (keyRotationRequester) {
    params.push(keyRotationRequester);
    clauses.push(`"requestedBy"=$${params.length}`, `"targetType"='API_KEY'`, `"actionType"='CONNECTOR_SECRET_UPDATE'`, `status in ('PENDING','APPROVED')`);
  }
  return query<PrivilegedActionRequestRow>(
    `select ${COLUMNS} from "PrivilegedActionRequest" where ${clauses.join(" and ")} order by "createdAt" desc`,
    params,
  );
}

// Immediate side effects for existing action types. Impersonation and API-key rotation
// return credentials to the original requester, so those are approved first and completed
// by that requester through their existing domain endpoints instead.
async function executeApprovedAction(row: PrivilegedActionRequestRow, approver: TenantUser) {
  switch (row.actionType) {
    case "DISTRIBUTION_REASSIGNMENT": {
      // Dynamic import: distribution-engine.ts imports createPrivilegedActionRequest from this
      // module (to create the approval request in the first place), so a static import back
      // here would be circular -- matches this session's established pattern for this exact
      // shape of dependency.
      const { executeReassignment } = await import("@/lib/server/distribution-engine");
      const payload = row.payload as { entityType: string; entityId: string; newOwnerId: string; reason: string; tellPreviousOwner?: boolean; changeSource?: unknown };
      await executeReassignment({ id: row.requestedBy, tenantId: row.tenantId, changeSource: cleanSource(payload.changeSource) }, payload.entityType, payload.entityId, payload.newOwnerId, payload.reason, payload.tellPreviousOwner);
      return;
    }
    case "AI_EXTERNAL_SEND": {
      // Piece 2: the record email composer's formatted email (kind RICH_EMAIL) is composed, sanitized
      // and checked again by its own module (same dynamic-import reasoning: it imports this module).
      if ((row.payload as { kind?: unknown })?.kind === "RICH_EMAIL") {
        const { executeApprovedManualEmail } = await import("@/lib/server/manual-email");
        await executeApprovedManualEmail({ id: row.requestedBy, tenantId: row.tenantId }, row.payload);
        return;
      }
      // Same dynamic-import-to-avoid-circularity reasoning as DISTRIBUTION_REASSIGNMENT above --
      // ai-assistant.ts imports createPrivilegedActionRequest from this module.
      const { executeAiDraftSend } = await import("@/lib/server/ai-assistant");
      const payload = row.payload as { entityType: string; entityId: string; channel: "EMAIL" | "WHATSAPP" | "SMS"; recipient: string; subject?: string; body: string; source?: "MANUAL" | "AI" };
      await executeAiDraftSend({ id: row.requestedBy, tenantId: row.tenantId }, payload);
      return;
    }
    case "CASE_MACRO_EXTERNAL_REPLY": {
      // Same dynamic-import reasoning -- case-macros-postgres.ts imports createPrivilegedActionRequest from this module.
      const { executeCaseMacroExternalReply } = await import("@/lib/repositories/case-macros-postgres");
      const payload = row.payload as { caseId: string; channel: "EMAIL" | "WHATSAPP" | "SMS"; recipient: string; subject?: string; body: string };
      await executeCaseMacroExternalReply({ id: row.requestedBy, tenantId: row.tenantId }, payload);
      return;
    }
    case "TENANT_SUSPEND":
    case "TENANT_UNSUSPEND":
      // Logged as the requester's change, with the approver; requests made before a reason was
      // required say so rather than failing the approval.
      if (row.targetId) {
        await setTenantStatusForPlatformAdmin({ id: row.requestedBy }, row.targetId, row.actionType === "TENANT_SUSPEND" ? "SUSPENDED" : "ACTIVE", {
          reason: row.reason?.trim() || (row.actionType === "TENANT_SUSPEND" ? "No reason recorded on the request" : null),
          requestId: row.id,
          approvedBy: approver.id,
        });
      }
      return;
    case "PERMISSION_TEMPLATE_UPDATE":
      if (row.targetId) {
        // In the audit log as the requester's change, with who approved it.
        await updatePermissionTemplateForTenant(row.tenantId as string, row.targetId, row.payload as any, { id: row.requestedBy, tenantId: row.tenantId }, { requestId: row.id, approvedBy: approver.id });
      }
      return;
    case "CONNECTOR_SECRET_UPDATE":
      // API-key approval is deliberately deferred to the original requester's rotation call.
      return;
    case "IMPERSONATION_START":
      return;
  }
}

// WP07 (F04): hybrid PRE_AUTH/CROSS_TENANT_ADMIN, disposition B -- the request's own tenantId
// (or null, for a platform-scoped request) is unknown until this lookup resolves it, and the
// caller can legitimately be either a platform admin (ambient tenantId null) or a tenant admin
// approving a request that belongs to their OWN tenant (the `row.tenantId !== approver.tenantId`
// check right below is the real authorization boundary here, enforced in application code
// regardless of RLS) -- so this lookup-by-id can't depend on ambient tenant context either way.
export async function approvePrivilegedActionRequest(approver: TenantUser, requestId: string) {
  const row = await queryOneAsSystem<PrivilegedActionRequestRow>(
    `select ${COLUMNS} from "PrivilegedActionRequest" where id = $1 and status = 'PENDING'`,
    [requestId],
  );
  if (!row) throw new Error("REQUEST_NOT_PENDING");
  // The actual point of this control: a second, different person has to sign off. Unlike the
  // import/export approval gates (which don't enforce a distinct approver, since those are
  // about a second look on bulk data operations, not preventing one rogue admin from acting
  // unilaterally), self-approval here would make the whole control theater for exactly the
  // actions it exists to guard (a tenant admin approving their own permission-template change,
  // a platform admin approving their own impersonation request).
  if (row.requestedBy === approver.id) throw new Error("CANNOT_APPROVE_OWN_REQUEST");
  if (row.tenantId && row.tenantId !== approver.tenantId) throw new Error("FORBIDDEN");
  // A platform-level request (suspend/unsuspend a workspace, platform impersonation) has no
  // workspace; only another platform admin may decide it (round-2 plan S6).
  if (!row.tenantId && !approver.isPlatformAdmin) throw new Error("FORBIDDEN");

  // Nobody approves a message they may not read (approval-messages.ts). Rejecting it stays possible.
  if ((await heldRequestIds(approver as never, [row])).size) throw new Error("APPROVAL_TEXT_HIDDEN");

  if (row.actionType === "CONNECTOR_SECRET_UPDATE" && row.targetType === "API_KEY" && row.targetId) {
    return decideApiKeyRotationRequest(approver,{id:requestId,targetId:row.targetId},"APPROVED");
  }
  const now = new Date().toISOString();
  if (!row.tenantId) {
    // B21: platform-scoped decision. The approved action runs first (it has its own audited
    // transaction); the status change and the decision's platform audit row then commit together.
    if (row.actionType !== "IMPERSONATION_START") await executeApprovedAction(row, approver);
    const status = row.actionType === "IMPERSONATION_START" ? "APPROVED" : "EXECUTED";
    await withPlatformAdminTransaction(approver, {}, async (tx) => {
      const decided = await executeAsSystem(
        `update "PrivilegedActionRequest" set status = $1, "decidedBy" = $2, "decidedAt" = $3, "executedAt" = case when $1 = 'EXECUTED' then $3::timestamptz else "executedAt" end
         where id = $4 and status = 'PENDING'`,
        [status, approver.id, now, requestId], tx,
      );
      if (!decided) throw new Error("REQUEST_NOT_PENDING");
      await writePlatformAuditRow(tx, {
        actor: { kind: "PLATFORM_ADMIN", userId: approver.id }, action: "PRIVILEGED_ACTION_APPROVED",
        target: { type: "PRIVILEGED_ACTION_REQUEST", id: requestId, tenantId: row.targetType === "TENANT" ? row.targetId : null },
        before: { status: "PENDING" }, after: { actionType: row.actionType, targetType: row.targetType, targetId: row.targetId, status },
        metadata: { requestedBy: row.requestedBy }, channel: "HTTP",
      });
    });
    return { status };
  }
  if (row.actionType === "IMPERSONATION_START") {
    await executeAsSystem(`update "PrivilegedActionRequest" set status = 'APPROVED', "decidedBy" = $1, "decidedAt" = $2 where id = $3`, [approver.id, now, requestId]);
  } else {
    await executeApprovedAction(row, approver);
    await executeAsSystem(
      `update "PrivilegedActionRequest" set status = 'EXECUTED', "decidedBy" = $1, "decidedAt" = $2, "executedAt" = $2 where id = $3`,
      [approver.id, now, requestId],
    );
  }
  await createAuditLog(approver as any, "PRIVILEGED_ACTION_APPROVED", row.targetType, row.targetId ?? requestId, null, null, {
    actionType: row.actionType,
    requestId,
  }).catch(() => undefined);
  return { status: row.actionType === "IMPERSONATION_START" ? "APPROVED" : "EXECUTED" };
}

// WP07 (F04): same hybrid PRE_AUTH/CROSS_TENANT_ADMIN disposition as approvePrivilegedActionRequest above.
export async function rejectPrivilegedActionRequest(approver: TenantUser, requestId: string, decisionNote?: string | null) {
  const row = await queryOneAsSystem<PrivilegedActionRequestRow>(
    `select ${COLUMNS} from "PrivilegedActionRequest" where id = $1 and status = 'PENDING'`,
    [requestId],
  );
  if (!row) throw new Error("REQUEST_NOT_PENDING");
  if (row.requestedBy === approver.id) throw new Error("CANNOT_APPROVE_OWN_REQUEST");
  if (row.tenantId && row.tenantId !== approver.tenantId) throw new Error("FORBIDDEN");
  // A platform-level request (suspend/unsuspend a workspace, platform impersonation) has no
  // workspace; only another platform admin may decide it (round-2 plan S6).
  if (!row.tenantId && !approver.isPlatformAdmin) throw new Error("FORBIDDEN");

  if (row.actionType === "CONNECTOR_SECRET_UPDATE" && row.targetType === "API_KEY" && row.targetId) {
    await decideApiKeyRotationRequest(approver,{id:requestId,targetId:row.targetId},"REJECTED",decisionNote);
    return;
  }
  if (!row.tenantId) {
    // B21: the platform-scoped rejection and its platform audit row commit together.
    await withPlatformAdminTransaction(approver, {}, async (tx) => {
      const decided = await executeAsSystem(
        `update "PrivilegedActionRequest" set status = 'REJECTED', "decidedBy" = $1, "decidedAt" = $2, "decisionNote" = $3 where id = $4 and status = 'PENDING'`,
        [approver.id, new Date().toISOString(), decisionNote ?? null, requestId], tx,
      );
      if (!decided) throw new Error("REQUEST_NOT_PENDING");
      await writePlatformAuditRow(tx, {
        actor: { kind: "PLATFORM_ADMIN", userId: approver.id }, action: "PRIVILEGED_ACTION_REJECTED",
        target: { type: "PRIVILEGED_ACTION_REQUEST", id: requestId, tenantId: row.targetType === "TENANT" ? row.targetId : null },
        before: { status: "PENDING" }, after: { actionType: row.actionType, targetType: row.targetType, targetId: row.targetId, status: "REJECTED" },
        reason: decisionNote ?? null, metadata: { requestedBy: row.requestedBy }, channel: "HTTP",
      });
    });
    return;
  }
  await executeAsSystem(
    `update "PrivilegedActionRequest" set status = 'REJECTED', "decidedBy" = $1, "decidedAt" = $2, "decisionNote" = $3 where id = $4`,
    [approver.id, new Date().toISOString(), decisionNote ?? null, requestId],
  );
  await createAuditLog(approver as any, "PRIVILEGED_ACTION_REJECTED", row.targetType, row.targetId ?? requestId, null, null, {
    actionType: row.actionType,
    requestId,
  }).catch(() => undefined);
}

// The requester comes back for their own approved impersonation request once someone else has
// approved it -- this is what actually creates the session/token, scoped to the requester's own
// browser rather than the approver's.
// WP07 (F04): CROSS_TENANT_ADMIN, disposition B -- the requester here is always the platform
// admin who originally asked to impersonate a user in a DIFFERENT tenant; the admin's own
// ambient context (typically null tenantId) could never legitimately scope this lookup or the
// impersonation target it resolves.
// `from`: the claiming request's address and browser, kept on the support session and its audit row.
export async function claimApprovedImpersonation(requester: TenantUser, requestId: string, from: { ipAddress?: string | null; userAgent?: string | null } = {}) {
  const row = await queryOneAsSystem<PrivilegedActionRequestRow>(
    `select ${COLUMNS} from "PrivilegedActionRequest" where id = $1 and status = 'APPROVED' and "actionType" = 'IMPERSONATION_START'`,
    [requestId],
  );
  if (!row) throw new Error("REQUEST_NOT_APPROVED");
  if (row.requestedBy !== requester.id) throw new Error("FORBIDDEN");

  const payload = row.payload as { tenantId: string; userId: string; reason: string };
  // With the requester's own session: leaving the visit goes back to it (audit Jan 2027, AUTH-03).
  const result = await impersonateTenantUser(requester.id, payload.tenantId, payload.userId, payload.reason, { sessionId: (requester as { sessionId?: string | null }).sessionId ?? null, ...from });
  await executeAsSystem(`update "PrivilegedActionRequest" set status = 'EXECUTED', "executedAt" = $1 where id = $2`, [new Date().toISOString(), requestId]);
  return result;
}
