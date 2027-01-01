import { z } from "zod";
import { queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { sendMfaResetNotice } from "@/lib/server/mfa";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { withPlatformAdminTransaction, writePlatformAuditRow, writePlatformTenantCopy } from "@/lib/server/platform-audit";
import type { PlatformIntentProducer } from "@/lib/server/platform-email-dispatch";
import { revokeAllSessionsForUser } from "@/lib/server/sessions";
import { endSignInLocks } from "@/lib/server/sign-in-locks";
import { resendInvitation } from "@/lib/server/user-onboarding";

// Super Admin › People: the two things that let somebody in again without entering their workspace
// (owner, 28 Dec 2026): send their invitation again, and reset their two-factor sign-in. Both need a
// reason, are written to the platform audit log and to the workspace's own audit log in the same
// transaction as the change, and never show a link, a code or a password to the Super Admin.
//
// Never for a platform admin (yourself included) or an account without a workspace: turning off a
// platform account's second step needs that person's own code. Only "Unlock" is for anybody (owner's answer 6,
// January 2027): it gives nobody access, it ends a wait after wrong passwords or codes.

export type PeopleActionCode = "PERSON_NOT_FOUND" | "PERSON_IS_PLATFORM_ADMIN" | "WORKSPACE_SUSPENDED" | "TWO_FACTOR_NOT_ON" | "REASON_REQUIRED";
export class PeopleActionError extends Error {
  constructor(readonly code: PeopleActionCode) {
    super(code);
    this.name = "PeopleActionError";
  }
}

export const peopleActionSchema = z.object({
  action: z.enum(["RESEND_INVITATION", "RESET_TWO_FACTOR", "UNLOCK"]),
  reason: z.string().trim().min(5).max(500),
}).strict();

type Admin = { id: string };
type Context = { requestId?: string | null; sourceIp?: string | null };
type Person = { id: string; tenantId: string; workspaceName: string | null; workspaceStatus: string | null; mfaEnabled: boolean };

async function personFor(userId: string, client?: Queryable, lock = false): Promise<Person> {
  const row = await queryOneAsSystem<Person & { platformAdmin: boolean }>(
    `select u.id, u."tenantId", u."mfaEnabled", t.name as "workspaceName", t.status as "workspaceStatus",
            exists (select 1 from "PlatformAdmin" p where p."userId" = u.id and p."isActive" = true) as "platformAdmin"
     from "User" u join "Tenant" t on t.id = u."tenantId"
     where u.id = $1 and u."deletedAt" is null${lock ? " for update of u" : ""}`,
    [userId],
    ...(client ? [client] as const : []),
  );
  if (!row) throw new PeopleActionError("PERSON_NOT_FOUND");
  if (row.platformAdmin) throw new PeopleActionError("PERSON_IS_PLATFORM_ADMIN");
  return row;
}

function reasonOf(value: string) {
  const reason = value.trim();
  if (!reason) throw new PeopleActionError("REASON_REQUIRED");
  return reason;
}

/** A new 72-hour link by email; the earlier one stops working. The same rules and limits as the workspace's own button. */
export async function resendInvitationAsPlatformAdmin(admin: Admin, userId: string, rawReason: string, context: Context = {}, deps: { producer?: PlatformIntentProducer } = {}) {
  const reason = reasonOf(rawReason);
  await requireSavedPlatformAdmin(admin);
  const person = await personFor(userId);
  if (person.workspaceStatus === "SUSPENDED") throw new PeopleActionError("WORKSPACE_SUSPENDED");
  // No inviter name: the email says "You've been invited to join <workspace>", not that the Super Admin did it.
  const actor = { id: admin.id, tenantId: person.tenantId, isPlatformAdmin: true, name: null, tenantName: person.workspaceName };
  return resendInvitation(actor, userId, {
    ...deps,
    audit: async (tx, details) => {
      const platformAuditId = await writePlatformAuditRow(tx, {
        actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, action: "USER_INVITATION_RESENT_BY_PLATFORM",
        target: { type: "USER", id: userId, tenantId: person.tenantId },
        after: { invitationId: details.invitationId, expiresAt: details.expiresAt },
        reason, channel: "HTTP", ...context,
      });
      return { reason, platformAuditId };
    },
  });
}

/** The person signs in with their password alone and sets two-factor up again. They are signed out everywhere and told by email. */
export async function resetTwoFactorAsPlatformAdmin(admin: Admin, userId: string, rawReason: string, context: Context = {}) {
  const reason = reasonOf(rawReason);
  const account = await personFor(userId), { tenantId } = account;
  await withPlatformAdminTransaction(admin, { tenantId }, async (tx) => {
    const person = await personFor(userId, tx, true);
    if (person.tenantId !== tenantId) throw new PeopleActionError("PERSON_NOT_FOUND");
    if (!person.mfaEnabled) throw new PeopleActionError("TWO_FACTOR_NOT_ON");
    await tx.query(`update "User" set "mfaEnabled" = false, "mfaSecret" = null, "mfaEnrolledAt" = null, "mfaLastTotpStep" = null where id = $1`, [userId]);
    await tx.query(`delete from "MfaBackupCode" where "userId" = $1`, [userId]);
    await tx.query(`delete from "TrustedDevice" where "userId" = $1`, [userId]);
    await revokeAllSessionsForUser(userId, "MFA_RESET_BY_ADMIN", tx);
    const platformAuditId = await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, action: "USER_TWO_FACTOR_RESET_BY_PLATFORM",
      target: { type: "USER", id: userId, tenantId }, before: { twoFactor: true }, after: { twoFactor: false },
      reason, channel: "HTTP", ...context,
    });
    await writePlatformTenantCopy(tx, admin.id, tenantId, {
      action: "MFA_ADMIN_RESET", entityType: "USER", entityId: userId, diff: { resetBy: admin.id, reason }, extraMetadata: { platformAuditId },
    });
  });
  await endSignInLocks(account.id);
  sendMfaResetNotice(userId);
}

/** Ends every sign-in lock and wait of this person, at every place. */
export async function unlockAsPlatformAdmin(admin: Admin, userId: string, rawReason: string, context: Context = {}) {
  const reason = reasonOf(rawReason);
  await requireSavedPlatformAdmin(admin);
  const person = await queryOneAsSystem<{ id: string; tenantId: string | null }>(`select id, "tenantId" from "User" where id = $1 and "deletedAt" is null`, [userId]);
  if (!person) throw new PeopleActionError("PERSON_NOT_FOUND");
  const { tenantId } = person;
  // Written down first: an unlock that couldn't be doesn't happen.
  await withPlatformAdminTransaction(admin, { tenantId }, async (tx) => {
    const platformAuditId = await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, action: "USER_UNLOCKED_BY_PLATFORM",
      target: { type: "USER", id: userId, tenantId }, reason, channel: "HTTP", ...context,
    });
    if (tenantId) await writePlatformTenantCopy(tx, admin.id, tenantId, {
      action: "ACCOUNT_UNLOCKED", entityType: "USER", entityId: userId, diff: { unlockedBy: admin.id, reason }, extraMetadata: { platformAuditId },
    });
  });
  await endSignInLocks(person.id);
}
