import { createHash, randomUUID } from "crypto";
import { withTransaction } from "@/lib/db/transaction";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { UserError } from "@/lib/user-error";

// The `once` of route(): a request that is sent again with the same Idempotency-Key gets the first answer, and the work
// is done one time. Same table, same rule for a key and same answers as the lead create (leads-postgres.ts), which
// keeps its own: it writes the key in the transaction of the lead. Here the key is claimed before the work and the
// answer is kept after it, so a server that stops in between leaves a claim; after five minutes it may be taken over.
// The work can then happen a second time: where that is worse than an error, write the key in the work's own transaction.

// An answer is kept as this person was allowed to see it then. When their role or its field permissions have changed since,
// it may show what is hidden from them by now: then only what a screen needs to go on is given back, never the record.
// Kept for a day (housekeeping.ts); the browser asks for ten minutes at most (lib/press-key.ts).

type Caller = { id: string; tenantId: string; roleId?: string | null; role?: unknown; permissionTemplates?: unknown; isTenantAdmin?: unknown; isPartner?: unknown };
type Kept = { state: "WORKING" } | { state: "DONE"; status: number; body: unknown; rights?: string };

function rightsOf(user: Caller): string {
  const role = user.role && typeof user.role === "object" ? (user.role as { permissions?: unknown }).permissions : user.role;
  const templates = Array.isArray(user.permissionTemplates) ? user.permissionTemplates.map((template) => template?.permissions ?? null) : [];
  return createHash("sha256").update(JSON.stringify([role ?? null, templates, !!user.isTenantAdmin, !!user.isPartner])).digest("hex");
}

/** Ids and outcomes of our own, and nothing somebody typed. */
const NEVER_HIDDEN = ["id", "caseNumber", "callLogId", "requestId", "messageRef", "success", "executed", "blocked", "blockReason", "pendingApproval", "viewerCanOpen"];
const withoutRecord = (body: unknown) => (body && typeof body === "object" && !Array.isArray(body) ? Object.fromEntries(Object.entries(body).filter(([name]) => NEVER_HIDDEN.includes(name))) : null);

/** `name`: fixed per route. A key belongs to the person who sent it: nobody else can ask for the answer with it. */
export async function answerOnce(request: Request, user: Caller, name: string, input: Record<string, unknown>, work: () => Promise<Response>): Promise<Response> {
  const key = request.headers.get("idempotency-key");
  if (key === null) return work();
  const [{ validIdempotencyKey }, { hashIdempotentRequestBody }] = await Promise.all([import("@/lib/server/create-records"), import("@/lib/repositories/leads-postgres")]);
  if (!validIdempotencyKey(key)) return Response.json({ message: "Invalid Idempotency-Key (maximum 200 printable characters)" }, { status: 400 });
  const hash = hashIdempotentRequestBody(input), id = randomUUID(), where = [user.tenantId, `route:${name}:${user.id}`, key];

  const person = { id: user.id, tenantId: user.tenantId, roleId: user.roleId ?? null };
  const earlier = await withTransaction(person, async (tx) => {
    const claimed = await tx.query(
      `insert into "RequestIdempotencyKey" as k (id, "tenantId", source, "idempotencyKey", "requestHash", "entityType", "entityId", "responseSnapshot", "createdAt")
       values ($1, $2, $3, $4, $5, 'ROUTE', $6, $7::jsonb, now())
       on conflict ("tenantId", source, "idempotencyKey") do update
         set id = excluded.id, "requestHash" = excluded."requestHash", "responseSnapshot" = excluded."responseSnapshot", "createdAt" = excluded."createdAt"
         where k."responseSnapshot"->>'state' = 'WORKING' and k."createdAt" < now() - interval '5 minutes'
       returning id`,
      [id, ...where, hash, user.id, JSON.stringify({ state: "WORKING" } satisfies Kept)],
    );
    if (claimed.rows.length) return null;
    const row = (await tx.query(`select "requestHash", "responseSnapshot" from "RequestIdempotencyKey" where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3`, where)).rows[0] as { requestHash: string; responseSnapshot: Kept } | undefined;
    // Gone again in between: the first try has just failed and freed it.
    return row ?? { requestHash: hash, responseSnapshot: { state: "WORKING" } as Kept };
  });
  if (earlier) {
    if (earlier.requestHash !== hash) throw new Error("IDEMPOTENCY_KEY_CONFLICT");
    if (earlier.responseSnapshot.state !== "DONE") throw new UserError("STILL_WORKING", "This is still being worked on. Wait a moment, then try again.", 409);
    const { body, status, rights } = earlier.responseSnapshot;
    return Response.json(rights === rightsOf(user) ? body : withoutRecord(body), { status });
  }

  // Only ever this request's own claim ($4): another may have taken it over.
  const settle = async (kept: Kept | null) => {
    try {
      await withTransaction(person, (tx) => (kept
        ? tx.query(`update "RequestIdempotencyKey" set "responseSnapshot" = $5::jsonb where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3 and id = $4`, [...where, id, JSON.stringify(kept)])
        : tx.query(`delete from "RequestIdempotencyKey" where "tenantId" = $1 and source = $2 and "idempotencyKey" = $3 and id = $4`, [...where, id])));
    } catch (error) { logEvent("error", "IDEMPOTENCY_KEY_NOT_KEPT", { name, error: errorDetail(error) }); }
  };
  let answer: Response;
  try { answer = await work(); } catch (error) { await settle(null); throw error; }
  const isJson = (answer.headers.get("content-type") ?? "").includes("json");
  await settle(answer.ok && isJson ? { state: "DONE", status: answer.status, body: await answer.clone().json(), rights: rightsOf(user) } : null);
  return answer;
}
