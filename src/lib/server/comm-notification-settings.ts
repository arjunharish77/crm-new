import { withTransaction } from "@/lib/db/transaction";
import { writeAuditRow } from "@/lib/server/audit-write";
import { DEFAULT_NOTIFICATION_SETTINGS, loadNotificationSettings, type NotificationRuleSettings } from "@/lib/server/comm-timeline";

// Communications P2 WP-L (spec §10 notification defaults, D14): the workspace's email notification
// rules. Tenant Admins only (the route checks; checked again here). The workspace always comes from
// the session. Every change is audited. Users can additionally mute the COMMUNICATIONS category for
// themselves (Account › Preferences).

export class NotificationSettingsError extends Error {
  constructor(readonly code: "FORBIDDEN" | "INVALID_REQUEST", readonly detail?: string) {
    super(code);
    this.name = "NotificationSettingsError";
  }
}

type Actor = { id: string; tenantId: string | null; roleId?: string | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null; isImpersonating?: boolean; impersonatedBy?: string | null };

const BOOLEAN_KEYS = ["notifySenderOnBounce", "notifySenderOnComplaint", "notifySenderOnFailure", "lowCreditAlertsEnabled"] as const;
export const LOW_CREDIT_THRESHOLD_MAX = 100_000_000;

function assertAdmin(actor: Actor): asserts actor is Actor & { tenantId: string } {
  if (!actor?.tenantId || !(actor.isTenantAdmin || actor.isPlatformAdmin)) throw new NotificationSettingsError("FORBIDDEN");
}

/** Strict parse of a settings update: only known keys, right types, threshold a whole number in range. */
export function parseNotificationSettingsUpdate(body: unknown): Partial<NotificationRuleSettings> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new NotificationSettingsError("INVALID_REQUEST", "body");
  const input = body as Record<string, unknown>;
  const allowed = new Set<string>([...BOOLEAN_KEYS, "lowCreditThreshold"]);
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new NotificationSettingsError("INVALID_REQUEST", key);
  const out: Partial<NotificationRuleSettings> = {};
  for (const key of BOOLEAN_KEYS) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== "boolean") throw new NotificationSettingsError("INVALID_REQUEST", key);
    out[key] = input[key] as boolean;
  }
  if (input.lowCreditThreshold !== undefined) {
    const value = input.lowCreditThreshold;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > LOW_CREDIT_THRESHOLD_MAX) throw new NotificationSettingsError("INVALID_REQUEST", "lowCreditThreshold");
    out.lowCreditThreshold = value;
  }
  if (!Object.keys(out).length) throw new NotificationSettingsError("INVALID_REQUEST", "empty");
  return out;
}

export async function getNotificationSettingsForTenant(actor: Actor) {
  assertAdmin(actor);
  const tenantId = actor.tenantId;
  return withTransaction({ id: actor.id, tenantId, roleId: actor.roleId ?? null }, async (tx) => ({
    settings: await loadNotificationSettings(tx, tenantId),
    defaults: DEFAULT_NOTIFICATION_SETTINGS,
  }));
}

export async function updateNotificationSettingsForTenant(actor: Actor, body: unknown) {
  assertAdmin(actor);
  const patch = parseNotificationSettingsUpdate(body);
  const tenantId = actor.tenantId;
  return withTransaction({ id: actor.id, tenantId, roleId: actor.roleId ?? null }, async (tx) => {
    const before = await loadNotificationSettings(tx, tenantId);
    const after = { ...before, ...patch };
    await tx.query(
      `insert into "CommunicationNotificationSetting" ("tenantId", "notifySenderOnBounce", "notifySenderOnComplaint", "notifySenderOnFailure", "lowCreditAlertsEnabled", "lowCreditThreshold", "updatedBy", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, now())
       on conflict ("tenantId") do update set "notifySenderOnBounce" = excluded."notifySenderOnBounce", "notifySenderOnComplaint" = excluded."notifySenderOnComplaint",
         "notifySenderOnFailure" = excluded."notifySenderOnFailure", "lowCreditAlertsEnabled" = excluded."lowCreditAlertsEnabled",
         "lowCreditThreshold" = excluded."lowCreditThreshold", "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
      [tenantId, after.notifySenderOnBounce, after.notifySenderOnComplaint, after.notifySenderOnFailure, after.lowCreditAlertsEnabled, after.lowCreditThreshold, actor.id]);
    await writeAuditRow(actor as never, { action: "COMMUNICATION_NOTIFICATION_SETTINGS_UPDATED", entityType: "COMMUNICATION_NOTIFICATION_SETTING", entityId: tenantId, before, after }, tx);
    return { settings: after, defaults: DEFAULT_NOTIFICATION_SETTINGS };
  });
}
