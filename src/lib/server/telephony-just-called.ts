import { createHash, randomUUID } from "crypto";
import { execute, queryOne } from "@/lib/db/query";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { UserError } from "@/lib/user-error";

// INT-19 (audit of January 2027): a person who calls the same number again within 10 seconds of their last call is stopped,
// whichever window, dialler or program the second press comes from. One row per person and number, claimed before the
// call is logged or dialled, so two presses at the same moment make one call. A call the phone system refused doesn't
// count: its row goes, and they can try again at once. Calls the CRM starts by itself don't come here.
// The rows are removed by the nightly clean-up (housekeeping.ts).

const SOURCE = "call";
/** A call still being started holds the number; longer than any phone system is waited for, in case the server stopped. */
const STARTING = "1 minute";

type Caller = { id: string; tenantId?: string | null };
export type CallClaim = { placed: () => Promise<void>; refused: () => Promise<void> };

/** Throws CALL_JUST_PLACED when this person's last call to this number (E.164) was less than 10 seconds ago. */
export async function claimCall(user: Caller, phoneNumber: string): Promise<CallClaim> {
  const id = randomUUID(), number = createHash("sha256").update(`${user.tenantId}:${phoneNumber}`).digest("hex");
  const stopped = await queryOne<{ state: string | null }>(
    `with claimed as (
       insert into "RequestIdempotencyKey" as k (id, "tenantId", source, "idempotencyKey", "requestHash", "entityType", "entityId", "responseSnapshot", "createdAt")
       values ($1, $2, $3, $4, '', 'CALL', $5, '{"state":"STARTING"}'::jsonb, now())
       on conflict ("tenantId", source, "idempotencyKey") do update
         set id = excluded.id, "responseSnapshot" = excluded."responseSnapshot", "createdAt" = excluded."createdAt"
         where k."createdAt" < now() - case when k."responseSnapshot"->>'state' = 'STARTING' then interval '${STARTING}' else interval '10 seconds' end
       returning id)
     select (select k."responseSnapshot"->>'state' from "RequestIdempotencyKey" k where k."tenantId" = $2 and k.source = $3 and k."idempotencyKey" = $4) as state
      where not exists (select 1 from claimed)`,
    [id, user.tenantId, `${SOURCE}:${user.id}`, number, user.id],
  );
  if (stopped) throw new UserError("CALL_JUST_PLACED", stopped.state === "PLACED" ? "You called this number a moment ago. Wait 10 seconds, then try again." : "A call to this number is being started. Wait a minute, then try again.", 409);

  // Only ever this call's own row. The call itself never fails because of it.
  const settle = async (sql: string) => {
    try { await execute(sql, [user.tenantId, id]); } catch (error) { logEvent("error", "CALL_CLAIM_NOT_SETTLED", { error: errorDetail(error) }); }
  };
  return {
    placed: () => settle(`update "RequestIdempotencyKey" set "responseSnapshot" = '{"state":"PLACED"}'::jsonb, "createdAt" = now() where "tenantId" = $1 and id = $2`),
    refused: () => settle(`delete from "RequestIdempotencyKey" where "tenantId" = $1 and id = $2`),
  };
}

/** No connection was made, so nothing can be ringing. */
const NEVER_REACHED = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"];
/** The answer of something in front of the phone system, which doesn't say what the phone system did. */
const notItsOwnAnswer = (status: number) => status === 502 || status === 504;

/** Whether an answer without success says that no call was made. */
export const refusedByStatus = (status: number) => !notItsOwnAnswer(status);

/** Whether this error says that no call was made. A time-out or a lost answer doesn't: somebody's phone may be ringing. */
export function refusedByError(error: unknown): boolean {
  const { name, message, code, cause, beforeSending } = (error ?? {}) as { name?: string; message?: string; code?: unknown; cause?: { code?: unknown }; beforeSending?: boolean };
  const answered = /^PLIVO_CALL_FAILED:(\d+)$/.exec(message ?? "");
  // 2xx without a call id: taken, and nobody knows what came of it.
  if (answered) return Number(answered[1]) >= 300 && refusedByStatus(Number(answered[1]));
  return /^PLIVO_[A-Z_]+$/.test(message ?? "") || name === "UnsafeDestinationError" || beforeSending === true || NEVER_REACHED.includes(String(code ?? cause?.code ?? ""));
}
