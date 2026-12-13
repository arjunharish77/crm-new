import { createHash } from "node:crypto";
import { query, queryOne, queryAsSystem, type Queryable } from "@/lib/db/query";
import { withClient } from "@/lib/db/pool";
import { withTransaction } from "@/lib/db/transaction";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { createPlatformAdminNotification } from "@/lib/server/notifications";
import { InvalidPlatformAlertError, parsePlatformAlert, PLATFORM_ALERT_EVENT, PLATFORM_ALERT_MAX_BYTES, PLATFORM_ALERT_VERSION, type PlatformAlertPayload } from "@/lib/server/platform-alert-contract";

const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 25;
const RECIPIENT_PAGE = 100;
const STALE_SECONDS = 300;
type Candidate = { id: string; tenantId: string };
type Claim = Candidate & { retryCount: number; payload: unknown; payloadHash: string; status: string };

// Internal CRM producer only. A caller-owned transaction plus its verified source/tenant is
// mandatory. Future communications credentials must NOT get general INSERT on this table.
export async function enqueuePlatformAlert(tenantId: string, payload: PlatformAlertPayload, client: Queryable) {
  const clean = parsePlatformAlert(payload);
  const scope = await queryOne<{ tenantId: string | null }>(`select nullif(current_setting('app.tenant_id', true), '') as "tenantId"`, [], client);
  if (!tenantId || (scope?.tenantId && scope.tenantId !== tenantId)) throw new Error("FORBIDDEN");
  if (process.env.ENFORCE_TENANT_RLS === "true" && scope?.tenantId !== tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const id = clean.source.occurrenceId;
  await query(
    `insert into "DomainEventOutbox" (id,"tenantId","eventType","eventVersion",payload,"idempotencyKey")
     values ($1,$2,$3,$4,$5,$6) on conflict ("tenantId","idempotencyKey") do nothing`,
    [id, tenantId, PLATFORM_ALERT_EVENT, PLATFORM_ALERT_VERSION, clean, `${clean.kind}:${id}`], client,
  );
}

// Deterministic UUID-compatible delivery identity, independent of mutable event content.
function notificationId(eventId: string, userId: string) {
  const bytes = createHash("sha256").update(JSON.stringify([PLATFORM_ALERT_EVENT, eventId, userId])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Fixed CRM-only metadata discovery; never returns broadcast content. Interleave each tenant's
// FIFO positions and prefer least-recently-attempted tenants. No general event consumer/ack.
export const PLATFORM_ALERT_DISCOVERY_SQL = `with due as (
       select id,"tenantId","createdAt",row_number() over (partition by "tenantId" order by "createdAt",id) as position
       from "DomainEventOutbox" where "eventType" = '${PLATFORM_ALERT_EVENT}' and "eventVersion" = 1
         and ((status = 'PENDING' and ("nextRetryAt" is null or "nextRetryAt" <= now()))
           or (status = 'PROCESSING' and "updatedAt" < now() - interval '${STALE_SECONDS} seconds'))
     ) select d.id,d."tenantId" from due d
       left join lateral (
         select "updatedAt" from "DomainEventOutbox" h
         where h."tenantId"=d."tenantId" and h."eventType"='${PLATFORM_ALERT_EVENT}' and h."eventVersion"=1 and h."retryCount">0
         order by h."updatedAt" desc limit 1
       ) served on true
     order by d.position,served."updatedAt" asc nulls first,d."createdAt",d.id limit $1`;
async function discover(limit: number) {
  return queryAsSystem<Candidate>(PLATFORM_ALERT_DISCOVERY_SQL, [limit]);
}

async function claim(candidate: Candidate) {
  return withTransaction({ id: "", tenantId: candidate.tenantId }, tx => queryOne<Claim>(
    `with due as (
       select id from "DomainEventOutbox" where id=$1 and "tenantId"=$2 and "eventType"=$3 and "eventVersion"=$4
         and ((status='PENDING' and ("nextRetryAt" is null or "nextRetryAt"<=now()))
           or (status='PROCESSING' and "updatedAt"<now()-interval '${STALE_SECONDS} seconds'))
       for update skip locked
     ) update "DomainEventOutbox" e set
       status=case when e."retryCount">=$5 then 'FAILED' else 'PROCESSING' end,
       "retryCount"=case when e."retryCount">=$5 then e."retryCount" else e."retryCount"+1 end,
       error=case when e."retryCount">=$5 then 'PLATFORM_ALERT_ATTEMPTS_EXHAUSTED' else null end,
       "updatedAt"=clock_timestamp(),"nextRetryAt"=null
     from due where e.id=due.id
     returning e.id,e."tenantId",e.status,e."retryCount",md5(e.payload::text) as "payloadHash",
       case when octet_length(e.payload::text)<=$6 then e.payload else null end as payload`,
    [candidate.id, candidate.tenantId, PLATFORM_ALERT_EVENT, PLATFORM_ALERT_VERSION, MAX_ATTEMPTS, PLATFORM_ALERT_MAX_BYTES], tx,
  ));
}

// Only private claims from the fixed discovery/tenant claim path reach this bridge. The owner
// transaction locks one exact purpose/version/generation/hash; it cannot mutate CRM records.
// Notification inserts + acknowledgement share this connection and commit, including retries.
async function deliver(claimed: Claim): Promise<boolean> {
  if (parsePlatformAlert(claimed.payload).source.occurrenceId !== claimed.id) throw new InvalidPlatformAlertError();
  return withClient(async client => {
    await client.query("begin");
    try {
      const event = await queryOne<{ payload: unknown }>(
        `select case when octet_length(payload::text)<=$7 then payload else null end as payload
         from "DomainEventOutbox" where id=$1 and "tenantId"=$2 and "eventType"=$3 and "eventVersion"=$4
           and status='PROCESSING' and "retryCount"=$5 and md5(payload::text)=$6 for update`,
        [claimed.id, claimed.tenantId, PLATFORM_ALERT_EVENT, PLATFORM_ALERT_VERSION, claimed.retryCount, claimed.payloadHash, PLATFORM_ALERT_MAX_BYTES], client,
      );
      if (!event) { await client.query("rollback"); return false; }
      const payload = parsePlatformAlert(event.payload);
      if (payload.source.occurrenceId !== claimed.id) throw new InvalidPlatformAlertError();
      let cursor = "";
      let eligible = 0;
      for (;;) {
        const recipients = await query<{ userId: string }>(
          `select p."userId" from "PlatformAdmin" p join "User" u on u.id=p."userId"
           where p."isActive"=true and u."tenantId" is null and u.status='ACTIVE' and u."deletedAt" is null and p."userId">$1
           order by p."userId" limit ${RECIPIENT_PAGE}`, [cursor], client,
        );
        for (const { userId } of recipients) {
          const id = notificationId(claimed.id, userId);
          await createPlatformAdminNotification({ userId, title: payload.title, message: payload.message,
            category: payload.category, data: { ...payload.data, tenantId: claimed.tenantId } }, client, id);
          const saved = await queryOne<{ userId: string; tenantId: string | null }>(
            `select "userId","tenantId" from "Notification" where id=$1`, [id], client,
          );
          // A duplicate is safe only for this exact platform recipient; never overwrite or
          // acknowledge an identifier preoccupied by some other tenant/user.
          if (saved && (saved.userId !== userId || saved.tenantId !== null)) throw new Error("PLATFORM_ALERT_NOTIFICATION_CONFLICT");
          eligible++;
        }
        if (recipients.length < RECIPIENT_PAGE) break;
        cursor = recipients[recipients.length - 1].userId;
      }
      const acknowledged = await client.query(
        `update "DomainEventOutbox" set status='PROCESSED',"processedAt"=clock_timestamp(),"updatedAt"=clock_timestamp(),"nextRetryAt"=null,error=$6
         where id=$1 and "tenantId"=$2 and "eventType"=$3 and "eventVersion"=$4 and status='PROCESSING' and "retryCount"=$5`,
        [claimed.id, claimed.tenantId, PLATFORM_ALERT_EVENT, PLATFORM_ALERT_VERSION, claimed.retryCount, eligible ? null : "NO_ELIGIBLE_PLATFORM_RECIPIENTS"],
      );
      if (acknowledged.rowCount !== 1) throw new Error("PLATFORM_ALERT_ACK_FAILED");
      assertCommitted(await client.query("commit"));
      return true;
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  });
}

async function recordFailure(claimed: Claim, invalid: boolean) {
  const terminal = invalid || claimed.retryCount >= MAX_ATTEMPTS;
  const delayMs = Math.round(Math.min(120_000, 1000 * 4 ** (claimed.retryCount - 1)) * (0.8 + Math.random() * 0.4));
  const row = await withTransaction({ id: "", tenantId: claimed.tenantId }, tx => queryOne<{ id: string }>(
    `update "DomainEventOutbox" set status=$6,error=$7,"updatedAt"=clock_timestamp(),
       "nextRetryAt"=case when $8::boolean then null else clock_timestamp()+($9::int * interval '1 millisecond') end
     where id=$1 and "tenantId"=$2 and "eventType"=$3 and "eventVersion"=$4 and status='PROCESSING' and "retryCount"=$5 returning id`,
    [claimed.id, claimed.tenantId, PLATFORM_ALERT_EVENT, PLATFORM_ALERT_VERSION, claimed.retryCount, terminal ? "FAILED" : "PENDING",
      invalid ? "INVALID_PLATFORM_ALERT" : "PLATFORM_ALERT_DELIVERY_FAILED", terminal, delayMs], tx,
  ));
  return row ? (terminal ? "failed" : "retried") : "stale";
}

// Sole public consumer API: no tenant/event IDs or arbitrary jobs supplied by an HTTP caller.
// Event bodies and database errors are never returned/logged. Durable DB state owns retries.
export async function processPlatformAlerts(limit = BATCH_SIZE) {
  if (!Number.isInteger(limit) || limit < 1 || limit > BATCH_SIZE) throw new Error("PLATFORM_ALERT_BATCH_INVALID");
  const result = { processed: 0, retried: 0, failed: 0, stale: 0 };
  let candidates: Candidate[];
  try { candidates = await discover(limit); } catch { throw new Error("PLATFORM_ALERT_DISCOVERY_FAILED"); }
  for (const candidate of candidates) {
    let claimed: Claim | null;
    try { claimed = await claim(candidate); } catch { throw new Error("PLATFORM_ALERT_CLAIM_FAILED"); }
    if (!claimed) { result.stale++; continue; }
    if (claimed.status === "FAILED") { result.failed++; continue; }
    try { result[await deliver(claimed) ? "processed" : "stale"]++; }
    catch (error) {
      try { result[await recordFailure(claimed, error instanceof InvalidPlatformAlertError)]++; }
      catch { throw new Error("PLATFORM_ALERT_RETRY_PERSIST_FAILED"); }
    }
  }
  return result;
}
