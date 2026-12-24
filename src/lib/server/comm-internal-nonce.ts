import { COMM_NONCE_TTL_SECONDS } from "@comm/contracts/signature";
import { executeAsSystem, type Queryable } from "@/lib/db/query";

// Communications P1 WP-3 (p1-1 Task P1-1.6; G2 §5 and §8): the durable replay store for signed
// service requests, table public."CommServiceNonce" (migration 0172, M-B; primary key
// ("keyId", nonce)). Platform operational table, CRM only (the comm_service role has no right on
// it), so these run *AsSystem: no tenant context exists or applies.
//
// verifyCommRequest calls rememberCommNonce only AFTER the signature is valid, so unauthenticated
// traffic can never add rows. The insert is atomic: the primary key decides between two
// concurrent requests carrying the same nonce, and exactly one of them gets `true`.

/**
 * Records the nonce; false when (keyId, nonce) was already recorded (a replay). Throws on a DB error (callers fail closed).
 *
 * Review M-9: the expiry is stamped with the DATABASE clock, the same clock the purge compares with:
 * at least database now + COMM_NONCE_TTL_SECONDS, so a web container whose clock runs behind can't
 * write a nonce the purge removes while its request could still pass the timestamp check. The
 * caller's value (web clock) can only lengthen it, and never beyond database now + 2 x TTL, so a
 * clock running far ahead can't keep rows forever.
 */
export async function rememberCommNonce(keyId: string, nonce: string, expiresAt: Date, client?: Queryable): Promise<boolean> {
  const inserted = await executeAsSystem(
    `insert into "CommServiceNonce" ("keyId", nonce, "expiresAt")
     values ($1, $2, greatest(now() + make_interval(secs => $4::int), least($3::timestamptz, now() + make_interval(secs => 2 * $4::int))))
     on conflict ("keyId", nonce) do nothing`,
    [keyId, nonce, expiresAt, COMM_NONCE_TTL_SECONDS],
    client,
  );
  return inserted === 1;
}

export const COMM_NONCE_PURGE_MAX_BATCH = 10_000;

/**
 * Deletes at most `limit` expired nonces (oldest first) and returns how many went. Bounded so one
 * statement never holds long locks; the recurring job uses purgeAllExpiredCommNonces below. A nonce older than its expiry can no
 * longer be replayed anyway: the timestamp check (60 s) refuses it before the store is asked.
 */
export async function purgeExpiredCommNonces(limit = 1_000, client?: Queryable): Promise<number> {
  const batch = Math.max(1, Math.min(COMM_NONCE_PURGE_MAX_BATCH, Math.floor(limit)));
  return executeAsSystem(
    // The batch is chosen once, in a materialised step: as `where (…) in (select … limit $1 for update skip
    // locked)` PostgreSQL may run the inner select again for every outer row and delete past the limit.
    `with expired as materialized (
        select "keyId", nonce from "CommServiceNonce"
         where "expiresAt" < now()
         order by "expiresAt"
         limit $1
         for update skip locked)
     delete from "CommServiceNonce" stored using expired
      where stored."keyId" = expired."keyId" and stored.nonce = expired.nonce`,
    [batch],
    client,
  );
}

/**
 * Review I-4 (2026-12-13): one batch per run could not keep up with the sender's signed calls (the
 * idle auth claim loop alone makes ~345 000 a day), so the job loops short batches until a batch
 * comes back smaller than the batch size, bounded by `maxBatches` (default 5 000 x 20 = 100 000 rows
 * per run; the job runs every minute). Each batch is its own statement, so locks stay short.
 */
export async function purgeAllExpiredCommNonces(options: { batch?: number; maxBatches?: number; client?: Queryable } = {}): Promise<{ deleted: number; batches: number; complete: boolean }> {
  const batch = Math.max(1, Math.min(COMM_NONCE_PURGE_MAX_BATCH, Math.floor(options.batch ?? 5_000)));
  const maxBatches = Math.max(1, Math.min(1_000, Math.floor(options.maxBatches ?? 20)));
  let deleted = 0;
  for (let batches = 1; batches <= maxBatches; batches += 1) {
    const removed = await purgeExpiredCommNonces(batch, options.client);
    deleted += removed;
    if (removed < batch) return { deleted, batches, complete: true };
  }
  return { deleted, batches: maxBatches, complete: false };
}
