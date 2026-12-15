import { queryOne, type Queryable } from "@/lib/db/query";

// Communications P2 WP-A: the platform emergency stop read, kept in its own small module so the
// enqueue path (communications.ts) and the gate service (comm-gates.ts) share it without an import
// cycle. "CommunicationEmergencyStop" (migration 0179) is readable by every login (SELECT-only
// policy), so the read runs on the caller's own connection or transaction, restricted or not.
//
// The singleton row can't be deleted (trigger), so "no row" happens only before 0179 is applied.
// The deploy order is migration first; a missing table is an error that propagates (fail closed).

export const EMERGENCY_STOP_SQL = `select active from "CommunicationEmergencyStop" where id = 'singleton'`;

/** SQL fragment: true while the stop is active. Embedded in the B10 worker's own statements. */
export const EMERGENCY_STOP_ACTIVE_SQL = `exists (select 1 from "CommunicationEmergencyStop" s where s.id = 'singleton' and s.active)`;

/** The reason code written on tenant messages the stop blocks at enqueue. */
export const EMERGENCY_STOP_REASON = "COMMUNICATIONS_PAUSED";

export async function isCommunicationEmergencyStopActive(client?: Queryable): Promise<boolean> {
  if (client) {
    const result = await client.query<{ active: boolean }>(EMERGENCY_STOP_SQL);
    return result?.rows?.[0]?.active === true;
  }
  return (await queryOne<{ active: boolean }>(EMERGENCY_STOP_SQL))?.active === true;
}
