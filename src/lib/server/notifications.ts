import { backgroundStep } from "@/lib/server/background-step";
import { randomUUID } from "crypto";
import { execute, executeAsSystem, type Queryable } from "@/lib/db/query";
import { getTenantContext } from "@/lib/db/tenant-context";
import { sendPush } from "@/lib/server/push/send";
import { withUserManagementContext, type UserManagementActor } from "@/lib/server/user-management-context";

// Gap checklist Module 10's "user workspace personalization" item, "notification preferences"
// sub-item -- a real category per notification (User.preferences.notifications.mutedCategories
// checks against this), not just a display-layer filter. "SECURITY" is a deliberate, hard floor:
// it is never muteable, regardless of saved preferences, since these are
// compliance-relevant alerts (password policy, abuse detection) a user must not be able to
// silence for themselves.
export type NotificationCategory =
  | "TASKS"
  | "MENTIONS"
  | "REASSIGNMENT"
  | "VIEWS"
  | "INTEGRATIONS"
  | "MARKETING"
  | "REPORTS"
  | "CALLS"
  | "CASES"
  | "TICKETS"
  | "APPLICATIONS"
  // What people send, ask and pay on a portal.
  | "PORTALS"
  // A lead came in again (lib/server/capture).
  | "CAPTURES"
  | "NBA"
  // A target was reached.
  | "TARGETS"
  // Communications P2 WP-L: bounces, complaints and failures of a user's own emails; low credits.
  | "COMMUNICATIONS"
  | "SECURITY";

export type UserNotificationInput = {
  tenantId: string | null;
  userId: string;
  title: string;
  message: string;
  data?: Record<string, unknown>;
  category?: NotificationCategory;
  /** Work that can run twice gives its news an id of its own, so that it is told once. */
  deliveryId?: string;
};

// Recipient ownership and preference checks are part of the INSERT, including on the owner
// pool. A supplied transaction uses its own SQL scope, never a second pooled connection.
// SECURITY bypasses mute preferences, not recipient ownership/activity checks.
const recipientFilter = `u.id = $3 and u."tenantId" is not distinct from $2::text
  and u."deletedAt" is null and u.status = 'ACTIVE'
  and ($7::text is null or $7 = 'SECURITY' or not coalesce(
    (u.preferences -> 'notifications' -> 'mutedCategories') @> jsonb_build_array($7::text), false))`;

function valuesFor(input: UserNotificationInput, id: string = randomUUID()) {
  return [id, input.tenantId, input.userId, input.title, input.message,
    input.data ?? {}, input.category ?? null, new Date().toISOString()];
}

export async function createUserNotification(input: UserNotificationInput, client?: Queryable) {
  if (input.tenantId === null) return createPlatformAdminNotification(input, client);
  if (!input.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const context = getTenantContext();
  if (!client && context?.tenantId && context.tenantId !== input.tenantId) throw new Error("FORBIDDEN");
  if (!client && process.env.ENFORCE_TENANT_RLS === "true" && context?.tenantId !== input.tenantId) {
    throw new Error("TENANT_CONTEXT_REQUIRED");
  }
  const insert = () => execute(
    `insert into "Notification" (id, "tenantId", "userId", title, message, data, category, "isRead", "createdAt", "readAt")
     select $1, $2, $3, $4, $5, $6, $7, false, $8, null from "User" u
     where ${recipientFilter}
       and (nullif(current_setting('app.tenant_id', true), '') = $2
         or ($9::boolean = false and nullif(current_setting('app.tenant_id', true), '') is null)) on conflict (id) do nothing`,
    [...valuesFor(input, input.deliveryId), process.env.ENFORCE_TENANT_RLS === "true"], client,
  );
  // Inside somebody's transaction nothing goes to a phone or browser: it isn't committed yet, and may never be.
  if (client) await insert();
  else if (await backgroundStep("notification", insert, { category: input.category ?? null })) alertDevices(input.tenantId, input);
}

// To the person's phones and browsers, where they switched "My other CRM notifications" on. Only the title: the text can
// name people, and it shows on a locked screen. Calls, new leads to call and bookings have alerts of their own. Not waited for.
function alertDevices(tenantId: string, input: UserNotificationInput) {
  if (["INBOUND_CALL", "FIRST_CALL", "BOOKING"].includes(String(input.data?.type))) return;
  void sendPush(tenantId, input.userId, { kind: "OTHER", title: input.title, link: "/dashboard/notifications" });
}

// Internal CRM platform-alert destination, not an arbitrary system-pool notification writer.
// Only active null-tenant platform-admin recipients qualify. Existing callers discover those
// recipients through their established admin/job paths. Never expose this as a public send API
// or pass request-body content unchecked. With a client it joins THAT transaction; a restricted
// tenant client cannot write null-tenant rows. Dispatch platform fan-out after tenant commit.
export async function createPlatformAdminNotification(input: Omit<UserNotificationInput, "tenantId">, client?: Queryable, deliveryId?: string) {
  await executeAsSystem(
    `insert into "Notification" (id, "tenantId", "userId", title, message, data, category, "isRead", "createdAt", "readAt")
     select $1, $2, $3, $4, $5, $6, $7, false, $8, null from "User" u
     where ${recipientFilter}
       and exists (select 1 from "PlatformAdmin" p where p."userId" = u.id and p."isActive" = true) on conflict (id) do nothing`,
    valuesFor({ ...input, tenantId: null }, deliveryId), client,
  );
}

// For an authenticated/resolved real actor before ambient scope exists (e.g. sign-in alerts).
// The actor must come from existing authentication/job resolution, never request body. Ordinary
// tenant callers should use createUserNotification; worker transactions should pass their client.
export async function createUserNotificationForActor(actor: UserManagementActor, input: UserNotificationInput) {
  if (input.tenantId === null) {
    if (actor.id !== input.userId || actor.tenantId !== null) throw new Error("FORBIDDEN");
    return createPlatformAdminNotification(input);
  }
  return withUserManagementContext(input.tenantId, actor, () => createUserNotification(input));
}
