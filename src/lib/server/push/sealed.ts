import { executeAsSystem, queryAsSystem, type Queryable } from "@/lib/db/query";
import { errorDetail, logEvent } from "@/lib/server/logger";
import type { DeviceKeys } from "@/lib/server/push/web-push";
import { openSecretJson, sealSecretJson } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";

// What is sealed of a device, and the end of its alerts when a sign-in ends. Kept apart from devices.ts so that
// sessions.ts, which every request loads, doesn't pull in the rest.

/** `sessionId`: the sign-in it was switched on from, or that came after, so that signing that device out ends its alerts. */
export type Subscription = { endpoint: string; keys: DeviceKeys; sessionId?: string | null };

const context = (tenantId: string, id: string) => ({ purpose: "push.subscription" as const, tenantId, ref: credentialRef("push.subscription", id) });
export const openSubscription = (row: { id: string; tenantId: string; subscription: unknown }) => openSecretJson<Subscription & Record<string, unknown>>(row.subscription, context(row.tenantId, row.id)) as Subscription;
export const sealSubscription = (tenantId: string, id: string, subscription: Subscription) => JSON.stringify(sealSecretJson(subscription, context(tenantId, id)));

/**
 * Sign-ins ended, so their alerts end too: all of a person's, those of one sign-in (and of `deviceId`, which the browser
 * names when it signs out), or those of every other sign-in. Called from sessions.ts and the sign-out, partly before a
 * workspace is known. On its own it never fails: ending the sign-in is what counts.
 */
export async function endAlerts(userId: string, which: { all: true } | { session: string; deviceId?: string | null } | { otherThan: string }, client?: Queryable): Promise<void> {
  try {
    if ("all" in which) { await executeAsSystem(`delete from "PushDevice" where "userId" = $1`, [userId], client); return; }
    const rows = await queryAsSystem<{ id: string; tenantId: string; subscription: unknown }>(`select id, "tenantId", subscription from "PushDevice" where "userId" = $1`, [userId], client);
    const gone = rows.filter((row) => {
      if ("session" in which && row.id === which.deviceId) return true;
      let from: string | null | undefined;
      // One that can't be opened gets no alerts any more either.
      try { from = openSubscription(row).sessionId; } catch { return true; }
      return "session" in which ? from === which.session : from !== which.otherThan;
    });
    if (gone.length) await executeAsSystem(`delete from "PushDevice" where "userId" = $1 and id = any($2::text[])`, [userId, gone.map((row) => row.id)], client);
  } catch (error) {
    // Inside somebody's transaction a failed statement has ended it anyway.
    if (client) throw error;
    logEvent("error", "alerts_not_ended", { error: errorDetail(error) });
  }
}
