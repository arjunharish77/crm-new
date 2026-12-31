import { createHash, randomUUID } from "node:crypto";
import { execute, executeAsSystem, query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { MOST_ALERT_DEVICES, type AlertKind } from "@/lib/alerts/kinds";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { openSubscription, sealSubscription, type Subscription } from "@/lib/server/push/sealed";
import { pushAddress } from "@/lib/server/push/services";
import { areDeviceKeys } from "@/lib/server/push/web-push";

// The browsers and phones where somebody switched alerts on. The address and the keys are sealed and never leave the
// server again (sealed.ts); a device is found by the hash of its address.

export type DeviceShown = { id: string; name: string; kinds: AlertKind[]; createdAt: Date; lastSentAt: Date | null };
type Person = AuditWriter & { tenantId: string; sessionId?: string | null };
/** A refusal in words for the person. */
export class AlertsError extends Error {}

const hashOf = (endpoint: string) => createHash("sha256").update(endpoint).digest("hex");

export const listDevices = (tenantId: string, userId: string) => query<DeviceShown>(
  `select id, name, kinds, "createdAt", "lastSentAt" from "PushDevice" where "tenantId" = $1 and "userId" = $2 order by "createdAt" desc, id`, [tenantId, userId]);

/**
 * Switches alerts on for the browser that asks, or saves what changed about it. `oldEndpoint`: the browser got a new
 * address by itself (public/push-sw.js); what was chosen stays.
 */
export async function saveDevice(user: Person, input: { endpoint: string; keys: { p256dh: string; auth: string }; kinds?: AlertKind[]; oldEndpoint?: string | null; name: string }): Promise<string> {
  const address = pushAddress(input.endpoint);
  if (!address || !areDeviceKeys(input.keys)) throw new AlertsError("This browser's alerts can't be used by the CRM. Try another browser.");
  const hash = hashOf(input.endpoint), subscription: Subscription = { endpoint: input.endpoint, keys: { p256dh: input.keys.p256dh, auth: input.keys.auth }, sessionId: user.sessionId ?? null };
  // Somebody else used this browser before, maybe in another workspace: it is this person's now.
  await executeAsSystem(`delete from "PushDevice" where "endpointHash" = $1 and ("userId" <> $2 or "tenantId" <> $3)`, [hash, user.id, user.tenantId]);
  return withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`push-devices:${user.id}`]);
    const all = await query<{ id: string; endpointHash: string; kinds: AlertKind[] }>(`select id, "endpointHash", kinds from "PushDevice" where "tenantId" = $1 and "userId" = $2`, [user.tenantId, user.id], tx);
    const same = all.find((row) => row.endpointHash === hash), old = input.oldEndpoint ? all.find((row) => row.endpointHash === hashOf(input.oldEndpoint!)) : undefined;
    const kept = same ?? old, kinds = input.kinds ?? kept?.kinds;
    if (!kinds?.length) throw new AlertsError("Choose at least one kind of alert.");
    if (same && old && same.id !== old.id) await execute(`delete from "PushDevice" where "tenantId" = $1 and id = $2`, [user.tenantId, old.id], tx);
    if (!kept && all.length >= MOST_ALERT_DEVICES) throw new AlertsError(`You have alerts on ${MOST_ALERT_DEVICES} devices already. Remove one first.`);
    const id = kept?.id ?? randomUUID(), sealed = sealSubscription(user.tenantId, id, subscription), name = input.name.slice(0, 80);
    if (kept) await execute(`update "PushDevice" set "endpointHash" = $3, subscription = $4::jsonb, name = $5, kinds = $6, failures = 0, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [user.tenantId, id, hash, sealed, name, kinds], tx);
    else await execute(`insert into "PushDevice" (id, "tenantId", "userId", "endpointHash", subscription, name, kinds) values ($1, $2, $3, $4, $5::jsonb, $6, $7)`, [id, user.tenantId, user.id, hash, sealed, name, kinds], tx);
    await writeAuditRow(user, { action: kept ? "UPDATE" : "CREATE", entityType: "ALERT_DEVICE", entityId: id, before: kept ? { kinds: kept.kinds } : null, after: { name, kinds } }, tx);
    return id;
  });
}

export async function changeKinds(user: Person, id: string, kinds: AlertKind[]): Promise<boolean> {
  return withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const before = await queryOne<{ name: string; kinds: AlertKind[] }>(`select name, kinds from "PushDevice" where "tenantId" = $1 and "userId" = $2 and id = $3 for update`, [user.tenantId, user.id, id], tx);
    if (!before) return false;
    await execute(`update "PushDevice" set kinds = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [user.tenantId, id, kinds], tx);
    await writeAuditRow(user, { action: "UPDATE", entityType: "ALERT_DEVICE", entityId: id, before: { kinds: before.kinds }, after: { name: before.name, kinds } }, tx);
    return true;
  });
}

export async function removeDevice(user: Person, id: string): Promise<boolean> {
  return withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const gone = await queryOne<{ name: string }>(`delete from "PushDevice" where "tenantId" = $1 and "userId" = $2 and id = $3 returning name`, [user.tenantId, user.id, id], tx);
    if (gone) await writeAuditRow(user, { action: "DELETE", entityType: "ALERT_DEVICE", entityId: id, before: { name: gone.name } }, tx);
    return !!gone;
  });
}

/** The person signed in again on this device: its alerts belong to the new sign-in from now on. */
export async function followSignIn(user: Person, id: string): Promise<boolean> {
  const row = await queryOne<{ id: string; tenantId: string; subscription: unknown }>(`select id, "tenantId", subscription from "PushDevice" where "tenantId" = $1 and "userId" = $2 and id = $3`, [user.tenantId, user.id, id]);
  if (!row) return false;
  const sealed = sealSubscription(user.tenantId, id, { ...openSubscription(row), sessionId: user.sessionId ?? null });
  return (await execute(`update "PushDevice" set subscription = $3::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [user.tenantId, id, sealed])) > 0;
}
