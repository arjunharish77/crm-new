import { createHash, randomBytes, randomUUID } from "crypto";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { createTenantScopedUser } from "@/lib/server/admin";
import { createAuditLog } from "@/lib/server/crm";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { emailKeyPart } from "@/lib/server/sign-in-input";
import { platformAppBaseUrl, renderPlatformTemplate } from "@/lib/server/platform-email-templates";
import { type PlatformEmailHandoff, type PlatformEmailOutcome, type PlatformIntentProducer } from "@/lib/server/platform-email-dispatch";
// WP-12A: same resolver, but it registers the WP-5 producer first when PLATFORM_INVITATION_EMAIL=intent.
import { invitationProducer } from "@/lib/server/comm-platform-producer";
import { evaluateSeatUsageThresholds, UsageLimitError } from "@/lib/server/usage-limits";
import { withUserManagementContext } from "@/lib/server/user-management-context";

// Communications P1 WP-10: how a new user gets their first password.
// - Temporary password (unchanged path, owner decision 2): the admin types one; the user is marked
//   "mustChangePassword" and must replace it before anything else (auth.ts gate).
// - Invitation (LEDGER Q6 = a, p1-4 P1-4.4): no password is chosen by anyone; the user gets a
//   single-use set-password link valid for 72 hours. Only the SHA-256 hash of the token is stored
//   (same rules as reset links, "PasswordResetToken" purpose INVITE). A resend ends the previous
//   link; an admin can revoke it. The raw token exists only in the rendered email handed to the
//   platform producer (platform-email-dispatch.ts), never in a reply, a log, an audit row or a
//   table. Sending is switched off by default (PLATFORM_INVITATION_EMAIL).

export const INVITATION_HOURS = 72;

export type OnboardingAdmin = {
  id: string;
  tenantId: string | null;
  roleId?: string | null;
  isPlatformAdmin?: boolean;
  name?: string | null;
  tenantName?: string | null;
};

type NewUserInput = {
  name: string;
  email: string;
  phone?: string | null;
  status?: "ACTIVE" | "INACTIVE";
  roleId: string;
  permissionTemplateId?: string;
  teamId?: string;
  managerId?: string;
};

export type InvitationStatus = "PENDING" | "EXPIRED" | "ACCEPTED" | "REVOKED" | "SUPERSEDED";
export type InvitationDelivery = PlatformEmailOutcome["status"];

export type InvitationSummary = { id: string; status: InvitationStatus; expiresAt: string; delivery: InvitationDelivery | null };

export class OnboardingError extends Error {}

type Deps = { producer?: PlatformIntentProducer };
/** Super Admin › People: its own audit row in the same transaction; what it returns joins the workspace's line. */
type ResendDeps = Deps & { audit?: (tx: TransactionClient, details: { invitationId: string; expiresAt: string }) => Promise<Record<string, unknown>> };

function tenantOf(admin: OnboardingAdmin) {
  if (!admin.tenantId) throw new OnboardingError("TENANT_CONTEXT_REQUIRED");
  return admin.tenantId;
}

function hashToken(raw: string) {
  return createHash("sha256").update(raw).digest("hex");
}

// The link carries the token in the fragment: browsers never send it to the server or in a
// Referer, so it can't reach access logs. The page posts it in a request body.
export function invitationLink(rawToken: string) {
  return `${platformAppBaseUrl()}/accept-invitation#token=${rawToken}`;
}

// One restricted tenant transaction with the admin's saved context, shared with the existing user
// writer (createTenantScopedUser joins it through the unit of work, so the user, its token and the
// audit row commit together). Effects queued by the writer run after the commit.
async function withAdminUnit<T>(admin: OnboardingAdmin, work: (unit: CreateUnitOfWork) => Promise<T>): Promise<T> {
  const tenantId = tenantOf(admin);
  return withUserManagementContext(tenantId, { id: admin.id, tenantId, roleId: admin.roleId ?? null }, async (context) => {
    const afterCommit: CreateUnitOfWork["afterCommit"] = [];
    let result: T;
    try {
      result = await withTransaction(context, async (tx) => {
        await tx.query("select set_config('app.tenant_id',$1,true), set_config('app.user_id',$2,true), set_config('app.role_id',$3,true)", [tenantId, admin.id, context.roleId ?? ""]);
        return work({ tx, afterCommit });
      });
    } catch (error) {
      if (error instanceof UsageLimitError) await evaluateSeatUsageThresholds(tenantId).catch(() => undefined);
      throw error;
    }
    for (const effect of afterCommit) await effect().catch(() => undefined);
    return result;
  });
}

function actorOf(admin: OnboardingAdmin) {
  return { id: admin.id, tenantId: tenantOf(admin), roleId: admin.roleId ?? null, isPlatformAdmin: !!admin.isPlatformAdmin };
}

// ---------------------------------------------------------------------------------------------
// Temporary password (POST /api/users with a password; owner decision 2).
// ---------------------------------------------------------------------------------------------

export async function createUserWithTemporaryPassword(admin: OnboardingAdmin, input: NewUserInput & { password: string }) {
  return withAdminUnit(admin, async (unit) => {
    const created = await createTenantScopedUser(tenantOf(admin), { ...pickUserInput(input), password: input.password, mustChangePassword: true }, actorOf(admin), unit) as { id: string };
    // Never the password; only that a change is now required.
    await createAuditLog(admin as any, "USER_TEMPORARY_PASSWORD_SET", "USER", created.id, null, { mustChangePassword: true }, null, unit.tx);
    return created;
  });
}

function pickUserInput(input: NewUserInput): NewUserInput {
  return {
    name: input.name, email: input.email, phone: input.phone, status: input.status, roleId: input.roleId,
    permissionTemplateId: input.permissionTemplateId, teamId: input.teamId, managerId: input.managerId,
  };
}

// ---------------------------------------------------------------------------------------------
// Invitations.
// ---------------------------------------------------------------------------------------------

async function assertInvitationRate(admin: OnboardingAdmin, email: string) {
  const [byAdmin, byTarget] = await Promise.all([
    checkRateLimit({ key: `invitation:admin:${admin.id}`, limit: 30, windowSeconds: 60 * 60 }),
    checkRateLimit({ key: `invitation:target:${tenantOf(admin)}:${emailKeyPart(email)}`, limit: 5, windowSeconds: 60 * 60 }),
  ]);
  if (!byAdmin.allowed || !byTarget.allowed) throw new OnboardingError("INVITATION_RATE_LIMITED");
}

type IssuedInvitation = { id: string; expiresAt: Date; handoff: PlatformEmailHandoff };

async function issueInvitation(
  tx: TransactionClient,
  admin: OnboardingAdmin,
  target: { id: string; email: string; name: string | null },
  producer: PlatformIntentProducer,
): Promise<IssuedInvitation> {
  const tenantId = tenantOf(admin);
  const rawToken = randomBytes(32).toString("hex");
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + INVITATION_HOURS * 60 * 60 * 1000);
  await tx.query(
    `insert into "PasswordResetToken" (id, "userId", "tenantId", "tokenHash", "expiresAt", "createdBy", "createdAt", purpose)
     values ($1, $2, $3, $4, $5, $6, clock_timestamp(), 'INVITE')`,
    [id, target.id, tenantId, hashToken(rawToken), expiresAt.toISOString(), admin.id],
  );
  const rendered = renderPlatformTemplate("auth.invite", {
    name: target.name, link: invitationLink(rawToken), workspaceName: admin.tenantName ?? null, inviterName: admin.name ?? null, expiresInHours: INVITATION_HOURS,
  });
  const handoff = await producer.enqueue(tx, {
    purpose: "AUTH_INVITE", subjectUserId: target.id, subjectTenantId: tenantId, recipient: target.email.trim().toLowerCase(),
    rendered, expiresAt, idempotencyKey: `invite:${id}`,
  });
  if (handoff.initialStatus) {
    await tx.query(`update "PasswordResetToken" set "deliveryStatus" = $1 where id = $2 and "tenantId" = $3`, [handoff.initialStatus, id, tenantId]);
  }
  return { id, expiresAt, handoff };
}

// After the commit: one send at most (SMTP route), then the result is recorded. A failure here
// never undoes the invitation; the admin sees FAILED and can resend.
async function completeDelivery(admin: OnboardingAdmin, issued: IssuedInvitation): Promise<InvitationDelivery> {
  const outcome = await issued.handoff.afterCommit().catch((): PlatformEmailOutcome => ({ status: "FAILED", errorCode: "PLATFORM_EMAIL_HANDOFF_FAILED" }));
  if (outcome.status !== issued.handoff.initialStatus) {
    const tenantId = tenantOf(admin);
    await withUserManagementContext(tenantId, actorOf(admin), (context) => withTransaction(context, (tx) =>
      tx.query(`update "PasswordResetToken" set "deliveryStatus" = $1 where id = $2 and "tenantId" = $3 and purpose = 'INVITE'`, [outcome.status, issued.id, tenantId]),
    )).catch(() => undefined);
  }
  return outcome.status;
}

function summary(issued: IssuedInvitation, delivery: InvitationDelivery): InvitationSummary {
  return { id: issued.id, status: "PENDING", expiresAt: issued.expiresAt.toISOString(), delivery };
}

export async function createUserWithInvitation(admin: OnboardingAdmin, input: NewUserInput, deps: Deps = {}) {
  await assertInvitationRate(admin, input.email);
  const producer = deps.producer ?? invitationProducer();
  const { user, issued } = await withAdminUnit(admin, async (unit) => {
    // A random password nobody is told keeps "User".password NOT NULL without a usable credential
    // (the SCIM convention); the invitation sets the first real one.
    const created = await createTenantScopedUser(tenantOf(admin), { ...pickUserInput(input), password: randomBytes(32).toString("hex") }, actorOf(admin), unit) as { id: string; email: string; name: string };
    const issuedNow = await issueInvitation(unit.tx, admin, { id: created.id, email: created.email ?? input.email, name: created.name ?? input.name }, producer);
    await createAuditLog(admin as any, "USER_INVITATION_CREATED", "USER", created.id, null, null, { invitationId: issuedNow.id, expiresAt: issuedNow.expiresAt.toISOString(), route: issuedNow.handoff.route }, unit.tx);
    return { user: created, issued: issuedNow };
  });
  const delivery = await completeDelivery(admin, issued);
  return { user, invitation: summary(issued, delivery) };
}

type LockedTarget = { id: string; email: string; name: string | null; status: string | null; deletedAt: string | null };

async function lockInvitationTarget(tx: TransactionClient, tenantId: string, userId: string) {
  const target = (await tx.query<LockedTarget>(
    `select id, email, name, status, "deletedAt" from "User" where id = $1 and "tenantId" = $2 for update`, [userId, tenantId],
  )).rows[0];
  if (!target || target.deletedAt) throw new OnboardingError("USER_NOT_FOUND");
  return target;
}

// Ends every unused invitation of the user (expired ones included) and stops any queued email.
async function endOpenInvitations(tx: TransactionClient, admin: OnboardingAdmin, userId: string, reason: "SUPERSEDED" | "REVOKED", producer: PlatformIntentProducer) {
  const ended = (await tx.query<{ id: string }>(
    `update "PasswordResetToken" set "usedAt" = clock_timestamp(), "invalidatedReason" = $1, "invalidatedBy" = $2
     where "userId" = $3 and "tenantId" = $4 and purpose = 'INVITE' and "usedAt" is null returning id`,
    [reason, admin.id, userId, tenantOf(admin)],
  )).rows.map((row) => row.id);
  for (const id of ended) await producer.cancel(tx, `invite:${id}`);
  return ended;
}

export async function resendInvitation(admin: OnboardingAdmin, userId: string, deps: ResendDeps = {}) {
  const tenantId = tenantOf(admin);
  const producer = deps.producer ?? invitationProducer();
  const issued = await withAdminUnit(admin, async ({ tx }) => {
    const target = await lockInvitationTarget(tx, tenantId, userId);
    if (target.status !== "ACTIVE") throw new OnboardingError("INVITATION_USER_INACTIVE");
    const history = (await tx.query<{ usedAt: string | null; invalidatedReason: string | null }>(
      `select "usedAt", "invalidatedReason" from "PasswordResetToken" where "userId" = $1 and "tenantId" = $2 and purpose = 'INVITE'`, [userId, tenantId],
    )).rows;
    if (!history.length) throw new OnboardingError("INVITATION_NOT_FOUND");
    if (history.some((row) => row.usedAt && !row.invalidatedReason)) throw new OnboardingError("INVITATION_ALREADY_ACCEPTED");
    await assertInvitationRate(admin, target.email);
    const previous = await endOpenInvitations(tx, admin, userId, "SUPERSEDED", producer);
    const issuedNow = await issueInvitation(tx, admin, target, producer);
    const extra = await deps.audit?.(tx, { invitationId: issuedNow.id, expiresAt: issuedNow.expiresAt.toISOString() });
    await createAuditLog(admin as any, "USER_INVITATION_RESENT", "USER", userId, null, null, {
      invitationId: issuedNow.id, previousInvitationIds: previous, expiresAt: issuedNow.expiresAt.toISOString(), route: issuedNow.handoff.route, ...extra,
    }, tx);
    return issuedNow;
  });
  const delivery = await completeDelivery(admin, issued);
  return summary(issued, delivery);
}

export async function revokeInvitation(admin: OnboardingAdmin, userId: string, deps: Deps = {}) {
  const tenantId = tenantOf(admin);
  const producer = deps.producer ?? invitationProducer();
  return withAdminUnit(admin, async ({ tx }) => {
    await lockInvitationTarget(tx, tenantId, userId);
    const ended = await endOpenInvitations(tx, admin, userId, "REVOKED", producer);
    if (!ended.length) throw new OnboardingError("INVITATION_NOT_PENDING");
    await createAuditLog(admin as any, "USER_INVITATION_REVOKED", "USER", userId, null, null, { invitationIds: ended }, tx);
    return { revoked: ended.length };
  });
}

export function invitationStatusOf(row: { expiresAt: string | Date; usedAt: string | Date | null; invalidatedReason: string | null }, now = Date.now()): InvitationStatus {
  if (row.invalidatedReason === "REVOKED") return "REVOKED";
  if (row.invalidatedReason === "SUPERSEDED") return "SUPERSEDED";
  if (row.usedAt) return "ACCEPTED";
  return new Date(row.expiresAt).getTime() > now ? "PENDING" : "EXPIRED";
}

export type UserAccessStatus = {
  userId: string;
  mustChangePassword: boolean;
  mustChangePasswordSetAt: string | null;
  invitation: (InvitationSummary & { invitedAt: string }) | null;
};

// Admin view (Settings › Users): a pending required change and the latest invitation per user.
// Only users with something to show are returned.
export async function listUserAccessStatus(admin: OnboardingAdmin): Promise<UserAccessStatus[]> {
  const tenantId = tenantOf(admin);
  const rows = await withUserManagementContext(tenantId, actorOf(admin), (context) => withTransaction(context, async (tx) => (await tx.query<{
    userId: string; mustChangePassword: boolean; mustChangePasswordSetAt: string | null;
    invitationId: string | null; invitedAt: string | null; expiresAt: string | null; usedAt: string | null; invalidatedReason: string | null; deliveryStatus: InvitationDelivery | null;
  }>(
    `select u.id as "userId", u."mustChangePassword", u."mustChangePasswordSetAt",
            i.id as "invitationId", i."createdAt" as "invitedAt", i."expiresAt", i."usedAt", i."invalidatedReason", i."deliveryStatus"
     from "User" u
     left join lateral (
       select t.id, t."createdAt", t."expiresAt", t."usedAt", t."invalidatedReason", t."deliveryStatus"
       from "PasswordResetToken" t
       where t."userId" = u.id and t."tenantId" = u."tenantId" and t.purpose = 'INVITE'
       order by t."createdAt" desc, t.id desc limit 1
     ) i on true
     where u."tenantId" = $1 and u."deletedAt" is null and (u."mustChangePassword" or i.id is not null)`,
    [tenantId],
  )).rows));
  return rows.map((row) => ({
    userId: row.userId,
    mustChangePassword: row.mustChangePassword === true,
    mustChangePasswordSetAt: row.mustChangePasswordSetAt ? new Date(row.mustChangePasswordSetAt).toISOString() : null,
    invitation: row.invitationId && row.expiresAt && row.invitedAt ? {
      id: row.invitationId,
      status: invitationStatusOf({ expiresAt: row.expiresAt, usedAt: row.usedAt, invalidatedReason: row.invalidatedReason }),
      expiresAt: new Date(row.expiresAt).toISOString(),
      invitedAt: new Date(row.invitedAt).toISOString(),
      delivery: row.deliveryStatus,
    } : null,
  }));
}
