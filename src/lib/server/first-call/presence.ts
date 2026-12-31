import { execute, queryOne } from "@/lib/db/query";
import { isAway } from "@/lib/first-call/people";
import { assertStaff, type Staff } from "./access";
import { loadCallSettings } from "./store";

// Away (owner's decision 16): Online, but the CRM hasn't been used for a while. The page of whoever is Online says about
// once a minute that it is being used, also where no rule is on yet, so a rule that is switched on finds people as they
// are. "Away" is shown only where it matters: a rule or a booking page is on.

export type Presence = { /** Whether being away matters here. */ watched: boolean; awayAfter: number; away: boolean };

export async function presenceOf(tenantId: string, availability: { status?: string | null; lastSeenAt?: Date | string | null; lastStatusChangeAt?: Date | string | null } | null): Promise<Presence> {
  const [{ awayAfter }, used] = await Promise.all([loadCallSettings(tenantId), queryOne<{ on: boolean }>(`select exists (select 1 from "FirstCallRule" where "tenantId" = $1 and "isActive") or exists (select 1 from "BookingPage" where "tenantId" = $1 and "isActive") as on`, [tenantId])]);
  const seen = Math.max(...[availability?.lastSeenAt, availability?.lastStatusChangeAt].map((at) => (at ? new Date(at).getTime() : 0)));
  return { watched: !!used?.on && awayAfter > 0, awayAfter, away: !!used?.on && availability?.status === "ONLINE" && isAway(seen ? new Date(seen) : null, awayAfter) };
}

export async function sawPerson(user: Staff): Promise<Presence & { status: string }> {
  const tenantId = await assertStaff(user);
  // At most two writes a minute, however many windows are open.
  // A platform admin signed in as somebody doesn't make them look present.
  if (!user.isImpersonating) await execute(`update "AgentAvailability" set "lastSeenAt" = now() where "tenantId" = $1 and "userId" = $2 and status = 'ONLINE' and ("lastSeenAt" is null or "lastSeenAt" < now() - interval '30 seconds')`, [tenantId, user.id]);
  const row = await queryOne<{ status: string; lastSeenAt: Date | null; lastStatusChangeAt: Date | null }>(`select status, "lastSeenAt", "lastStatusChangeAt" from "AgentAvailability" where "tenantId" = $1 and "userId" = $2`, [tenantId, user.id]);
  return { status: row?.status ?? "OFFLINE", ...(await presenceOf(tenantId, row)) };
}
